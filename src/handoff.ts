/**
 * Music handed over from BitTorrented: copied here, checked, indexed, and
 * made into a station: a private draft, or (`publish`) one on the air.
 *
 * BitTorrented keeps its own collections and downloads; Nixamp keeps what it
 * was handed. A handoff names the files a person chose, each with a link that
 * opens that one file for a short while and nothing else. Nixamp copies each
 * file into its own imports folder, so a station plays from a copy on this
 * machine and does not depend on anybody still seeding it. A file is "ready"
 * only once the copy has the size it was said to have and ffprobe can read
 * it; until then it is pending, and a station never plays it.
 *
 * With `publish`, the station is public and listed from the start and goes on
 * the air with the first file that is ready; the rest join its rotation as
 * they land. Nobody has to open this server for that, and a restart in the
 * middle carries on both the copying and the broadcast.
 *
 * Asking twice with the same idempotency key is one handoff and one station.
 * Removing the item in BitTorrented does not touch the copy here; deleting the
 * handoff here removes the copies it made (and only those), which is the one
 * place a Nixamp action deletes files, so it is said wherever it is offered.
 */
import { createHash, randomBytes } from "node:crypto";
import { createWriteStream, mkdirSync, readFileSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, extname, join, sep } from "node:path";
import { pipeline } from "node:stream/promises";
import type { Channels } from "./channels.ts";
import { LibraryError, shown, type LibraryIndex, type Probed } from "./library-index.ts";
import { playable } from "./playlist.ts";
import type { StationRunner } from "./station-runner.ts";
import { channelOf, declaredRights, type Rights, type StationStore } from "./stations.ts";

export type FileState = "pending" | "downloading" | "ready" | "failed" | "expired" | "unsupported";

export interface HandoffFile {
  fileId: string;
  name: string;
  size: number;
  mediaType: string;
  /** Whether BitTorrented said the download was complete when it handed it over. */
  complete: boolean;
  state: FileState;
  error: string;
  attempts: number;
  /** Where the copy is (or will be). Shown to the owner only. */
  path: string;
  bytes: number;
  sha256: string;
  /** The grant; kept until the copy is made, never shown. */
  url: string;
  expiresAt: number;
  /** Tries that failed for a reason that is not about to pass by itself. */
  strikes?: number;
  /** When it first could not be reached (a 503, a dropped connection), 0 once it could. */
  unreachableSince?: number;
  /** Not tried again before this. */
  retryAt?: number;
  tags: { title?: string; artist?: string; album?: string; track?: number };
}

export interface Handoff {
  id: string;
  version: 1;
  provider: "bittorrented";
  idempotencyKey: string;
  owner: string;
  name: string;
  source: { torrentId: string; infohash: string; collectionId: string };
  stationId: string;
  files: HandoffFile[];
  /** To be on the air without anybody doing anything more. */
  publish?: boolean;
  /** It was put on the air; from then on, on or off is the owner's. */
  started?: boolean;
  createdAt: number;
  updatedAt: number;
}

export const MAX_FILES = 500;
export const MAX_FILE_BYTES = 4 * 1024 ** 3;
const MAX_ATTEMPTS = 3;
const MAX_REDIRECTS = 3;
/** A source that is busy or unreachable is waited on for this long before the file fails. */
export const UNREACHABLE_MS = 10 * 60_000;
/** A download that sends nothing for this long is a dropped connection. */
const STALL_MS = 120_000;
/** A station that could not be started (the server's limit, say) is tried again this often. */
const START_RETRY_MS = 30_000;
/** Answers that mean "not now" rather than "no". */
const BUSY = new Set([408, 425, 429, 502, 503, 504, 520, 521, 522, 523, 524]);

/** 2 s, doubling, at most a minute. */
export function backoffMs(failures: number): number {
  return Math.min(60_000, 2_000 * 2 ** Math.max(0, failures - 1));
}

/** The source could not be reached just now, which is not the file's fault. */
class Unreachable extends Error {
  constructor(message: string, readonly waitMs = 0) {
    super(message);
  }
}

export interface ImporterDeps {
  index: LibraryIndex;
  stations: StationStore;
  /** The folder copies go into: a managed library source. */
  root: string;
  probe: (path: string) => Promise<Probed>;
  /** "" when this address may be fetched, else why not (destinations.ts). */
  guard: (url: string) => Promise<string>;
  fetcher?: typeof fetch;
  /** Plain http, for tests on loopback only. */
  allowHttp?: boolean;
  now?: () => number;
  log?: (line: string) => void;
  /** What puts stations on the air, and what is really going out. Without them nothing can be published. */
  runner?: StationRunner;
  channels?: Pick<Channels, "has" | "flowing">;
  /** "" when this station may be started now, else why not (the server's limit). */
  mayStart?: (stationId: string) => string;
  /** The station's page on nixamp.com, "" while nixamp.com cannot reach this server. */
  page?: (stationId: string) => string;
  /** Shorter waits, for tests. */
  backoff?: (failures: number) => number;
  unreachableMs?: number;
  stallMs?: number;
  startRetryMs?: number;
}

export type BroadcastState = "waiting" | "starting" | "on-air" | "stopped" | "error";

function safeName(name: string, at: number): string {
  const base = name.split(/[\\/]/).pop() ?? "";
  const cleaned = base.replace(/[\u0000-\u001f\u007f<>:"|?*]/g, "_").replace(/^\.+/, "").trim().slice(0, 180);
  return `${String(at + 1).padStart(3, "0")} ${cleaned || "file"}`;
}

export class Importer {
  private handoffs = new Map<string, Handoff>();
  private running = new Set<string>();
  private sourceId = "";
  /** Bytes of the files arriving now; never written down. */
  private arriving = new WeakMap<HandoffFile, number>();
  private aborts = new Map<string, AbortController>();
  /** Workers waiting for a file's next try, by handoff. */
  private sleepers = new Map<string, Set<() => void>>();
  private starting = new Set<string>();
  /** Why a station that should be on could not be started. */
  private trouble = new Map<string, string>();
  private startTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private scanning: Promise<void> = Promise.resolve();
  private queuedScan: Promise<void> | null = null;

  constructor(private readonly file: string, private readonly deps: ImporterDeps) {
    try {
      const parsed = JSON.parse(readFileSync(file, "utf8")) as { handoffs?: Handoff[] };
      for (const one of parsed.handoffs ?? []) if (one?.id) this.handoffs.set(one.id, one);
    } catch {
      // Nothing yet.
    }
  }

  private now(): number {
    return this.deps.now?.() ?? Date.now();
  }

  private save(): void {
    mkdirSync(dirname(this.file), { recursive: true });
    const temporary = `${this.file}.${process.pid}.tmp`;
    writeFileSync(temporary, JSON.stringify({ version: 1, handoffs: [...this.handoffs.values()] }), { mode: 0o600 });
    renameSync(temporary, this.file);
  }

  private source(): string {
    if (this.sourceId && this.deps.index.source(this.sourceId)) return this.sourceId;
    mkdirSync(this.deps.root, { recursive: true });
    this.sourceId = this.deps.index.addManagedSource(this.deps.root).id;
    return this.sourceId;
  }

  list(owner: string | null): Handoff[] {
    return [...this.handoffs.values()].filter((one) => owner === null || one.owner === owner).sort((a, b) => b.createdAt - a.createdAt);
  }

  get(id: string): Handoff | undefined {
    return this.handoffs.get(id);
  }

  /** What a handoff looks like to its owner: no grant, no key, no path. */
  view(handoff: Handoff): Record<string, unknown> {
    const counts: Record<string, number> = {};
    for (const file of handoff.files) counts[file.state] = (counts[file.state] ?? 0) + 1;
    const done = (file: HandoffFile): number => (file.state === "ready" ? file.size : file.state === "downloading" ? Math.min(file.size, this.arriving.get(file) ?? 0) : 0);
    return {
      id: handoff.id,
      version: handoff.version,
      provider: handoff.provider,
      idempotencyKey: handoff.idempotencyKey,
      name: handoff.name,
      source: handoff.source,
      stationId: handoff.stationId,
      status: counts["pending"] || counts["downloading"] ? "importing" : (counts["ready"] ?? 0) === handoff.files.length ? "ready" : counts["ready"] ? "partial" : "failed",
      counts,
      publish: handoff.publish === true,
      bytes: { done: handoff.files.reduce((sum, file) => sum + done(file), 0), total: handoff.files.reduce((sum, file) => sum + file.size, 0) },
      files: handoff.files.map((file) => {
        const { url: _url, path: _path, strikes: _strikes, unreachableSince: _since, retryAt, ...told } = file;
        const error = this.clean(file.error);
        return {
          ...told,
          error,
          done: done(file),
          ...(file.state === "failed" || file.state === "expired" || file.state === "unsupported" ? { reason: error || file.state } : {}),
          ...(file.state === "pending" && retryAt ? { retryAt } : {}),
        };
      }),
      station: this.stationView(handoff),
      createdAt: handoff.createdAt,
      updatedAt: handoff.updatedAt,
    };
  }

  /** Words for somebody else: no address (it may be a grant) and no path of this machine. */
  private clean(text: string): string {
    return text.replace(/https?:\/\/\S+/gi, "the link").split(this.deps.root + sep).join("").split(this.deps.root).join("").slice(0, 500);
  }

  private stationView(handoff: Handoff): Record<string, unknown> {
    const station = this.deps.stations.get(handoff.stationId);
    if (!station) return { id: handoff.stationId, name: handoff.name, state: "error", public: false, reason: "this station was deleted on the Nixamp server", page: "" };
    const { state, reason, sleeping } = this.broadcast(handoff);
    const open = station.visibility === "public" && station.listed;
    return {
      id: station.id,
      name: station.name,
      state,
      public: open,
      ...(state === "error" ? { reason: this.clean(reason) } : {}),
      ...(sleeping ? { sleeping: true } : {}),
      page: open ? this.deps.page?.(station.id) ?? "" : "",
    };
  }

  /** Whether listeners get sound, from the player itself; what was asked for only when nothing plays. */
  private broadcast(handoff: Handoff): { state: BroadcastState; reason: string; sleeping: boolean } {
    const say = (state: BroadcastState, reason = "", sleeping = false) => ({ state, reason, sleeping });
    const { runner, channels, stations } = this.deps;
    const station = stations.get(handoff.stationId)!;
    if (station.desired === "running" && runner) {
      const observed = runner.observed(station.id);
      // Asleep with nobody listening: it plays for whoever comes, as long as there is something to play.
      if (runner.isSleeping(station.id)) {
        return runner.playable(station).length > 0 ? say("on-air", "", true) : say("error", "none of this station's files are there any more");
      }
      if (channels?.has(channelOf(station.id))) return say(channels.flowing(channelOf(station.id)) ? "on-air" : "starting");
      if (observed === "offline") return say("error", runner.error(station.id) || "the station went off the air; it is being tried again");
      return say("starting");
    }
    if (!handoff.publish || handoff.started) return say("stopped");
    const trouble = this.trouble.get(handoff.id);
    if (trouble) return say("error", trouble);
    if (handoff.files.some((one) => one.state === "ready")) return say("starting");
    if (handoff.files.some((one) => one.state === "pending" || one.state === "downloading")) return say("waiting");
    return say("error", `none of the files could be copied: ${handoff.files.find((one) => one.error)?.error || "no reason was given"}`);
  }

  /** A handoff, or the one this key already made. `created` says which. */
  create(input: Record<string, unknown>, owner: string): { handoff: Handoff; created: boolean } {
    if (input["version"] !== 1) throw new LibraryError("unsupported_version", "this server understands handoff version 1");
    const key = typeof input["idempotencyKey"] === "string" ? input["idempotencyKey"].trim().slice(0, 200) : "";
    if (!key) throw new LibraryError("idempotency_key_required", "a handoff needs an idempotencyKey, so a retry is not a second one");
    const again = [...this.handoffs.values()].find((one) => one.idempotencyKey === key && one.owner === owner);
    const publish = input["publish"] === true;
    const rights = publish && typeof input["rights"] === "object" && input["rights"] !== null
      ? declaredRights(input["rights"] as Record<string, unknown>, owner, this.now()) : null;
    if (publish && !this.deps.runner) throw new LibraryError("cannot_publish", "this server cannot put stations on the air", 409);
    if (again) {
      if (publish) this.publish(again, rights);
      return { handoff: again, created: false };
    }
    const files = input["files"];
    if (!Array.isArray(files) || files.length === 0) throw new LibraryError("files_required", "choose at least one file");
    if (files.length > MAX_FILES) throw new LibraryError("too_many_files", `at most ${MAX_FILES} files in one handoff`);
    const id = randomBytes(8).toString("hex");
    const folder = join(this.deps.root, id);
    const now = this.now();
    const seen = new Set<string>();
    const accepted: HandoffFile[] = files.map((raw, at) => {
      const one = (raw ?? {}) as Record<string, unknown>;
      const fileId = typeof one["fileId"] === "string" ? one["fileId"].slice(0, 200) : "";
      const name = typeof one["name"] === "string" ? one["name"] : "";
      const size = Number(one["size"]);
      const url = typeof one["url"] === "string" ? one["url"] : "";
      const mediaType = typeof one["mediaType"] === "string" ? one["mediaType"].slice(0, 100) : "";
      if (!fileId || seen.has(fileId)) throw new LibraryError("invalid_file", `file ${at + 1} needs a fileId of its own`);
      seen.add(fileId);
      if (!name) throw new LibraryError("invalid_file", `file ${at + 1} needs a name`);
      if (!Number.isInteger(size) || size <= 0 || size > MAX_FILE_BYTES) throw new LibraryError("invalid_file", `file ${at + 1} needs a size in bytes, up to 4 GiB`);
      if (!(mediaType.startsWith("audio/") || playable(name))) throw new LibraryError("not_audio", `${name} is not a file a station can play`);
      let parsed: URL;
      try {
        parsed = new URL(url);
      } catch {
        throw new LibraryError("invalid_file", `file ${at + 1} needs a url to fetch it from`);
      }
      if (parsed.protocol !== "https:" && !(this.deps.allowHttp && parsed.protocol === "http:")) {
        throw new LibraryError("insecure_url", "files are fetched over https only");
      }
      const tags = (one["metadata"] ?? {}) as Record<string, unknown>;
      return {
        fileId, name, size, mediaType,
        complete: one["complete"] === true,
        state: "pending", error: "", attempts: 0,
        path: join(folder, safeName(name, at) + (extname(name) ? "" : ".mp3")),
        bytes: 0, sha256: "",
        url,
        expiresAt: Number.isFinite(Number(one["expiresAt"])) ? Number(one["expiresAt"]) : 0,
        tags: {
          ...(typeof tags["title"] === "string" ? { title: tags["title"].slice(0, 300) } : {}),
          ...(typeof tags["artist"] === "string" ? { artist: tags["artist"].slice(0, 300) } : {}),
          ...(typeof tags["album"] === "string" ? { album: tags["album"].slice(0, 300) } : {}),
          ...(Number.isInteger(tags["track"]) ? { track: tags["track"] as number } : {}),
        },
      };
    });
    const sourceInput = (input["source"] ?? {}) as Record<string, unknown>;
    const name = (typeof input["name"] === "string" && input["name"].trim() ? input["name"].trim() : "From BitTorrented").slice(0, 120);
    this.source();
    // The draft, private and stopped, with every file it will have: a file
    // that is not copied yet is simply not there, and a station plays what is.
    const station = this.deps.stations.create({ name }, accepted.map((one) => one.path), owner, now, `handoff:${key}`);
    const handoff: Handoff = {
      id, version: 1, provider: "bittorrented", idempotencyKey: key, owner, name,
      source: {
        torrentId: String(sourceInput["torrentId"] ?? "").slice(0, 200),
        infohash: String(sourceInput["infohash"] ?? "").slice(0, 80),
        collectionId: String(sourceInput["collectionId"] ?? "").slice(0, 200),
      },
      stationId: station.id,
      files: accepted,
      createdAt: now,
      updatedAt: now,
    };
    this.handoffs.set(id, handoff);
    if (publish) this.publish(handoff, rights);
    else this.save();
    void this.run(id);
    return { handoff, created: true };
  }

  /**
   * Public, listed, and on the air as soon as there is something to play.
   * Asked again it does nothing to a station that is on; one that was left
   * unpublished, was stopped or was deleted is put back.
   */
  private publish(handoff: Handoff, rights: Rights | null): void {
    const now = this.now();
    let station = this.deps.stations.get(handoff.stationId);
    if (!station) {
      station = this.deps.stations.create({ name: handoff.name }, handoff.files.map((one) => one.path), handoff.owner, now, `handoff:${handoff.idempotencyKey}`);
      handoff.stationId = station.id;
    }
    if (station.visibility !== "public" || !station.listed || station.handoff !== handoff.id || rights) {
      this.deps.stations.publishHandoff(station.id, handoff.id, handoff.owner, rights, now);
    }
    this.credit(handoff);
    handoff.publish = true;
    if (station.desired !== "running" || this.deps.runner?.observed(station.id) === "offline") handoff.started = false;
    handoff.updatedAt = now;
    this.save();
    void this.tend(handoff);
  }

  /** Put it on the air if it should be and is not yet: once a file is ready, and again later if it could not be. */
  private async tend(handoff: Handoff): Promise<void> {
    const { runner } = this.deps;
    const id = handoff.id;
    if (!runner || !handoff.publish || handoff.started || this.starting.has(id) || this.handoffs.get(id) !== handoff) return;
    if (!handoff.files.some((one) => one.state === "ready") || !this.deps.stations.get(handoff.stationId)) return;
    clearTimeout(this.startTimers.get(id));
    this.startTimers.delete(id);
    this.starting.add(id);
    let trouble = this.deps.mayStart?.(handoff.stationId) ?? "";
    if (!trouble) {
      try {
        await runner.start(handoff.stationId);
        handoff.started = true;
        this.deps.log?.(`  Station "${handoff.name}" is on the air from a handoff.`);
      } catch (error) {
        trouble = error instanceof Error ? error.message : String(error);
      }
    }
    this.starting.delete(id);
    if (this.handoffs.get(id) !== handoff) return;
    if (!trouble) {
      this.trouble.delete(id);
      handoff.updatedAt = this.now();
      this.save();
      return;
    }
    this.trouble.set(id, trouble);
    const timer = setTimeout(() => void this.tend(handoff), this.deps.startRetryMs ?? START_RETRY_MS);
    timer.unref?.();
    this.startTimers.set(id, timer);
  }

  /** Who the music is by, when most of it is by somebody: how nixamp.com/music lists it. */
  private credit(handoff: Handoff): void {
    const counts = new Map<string, number>();
    let known = 0;
    for (const file of handoff.files) {
      const item = file.state === "ready" ? this.deps.index.itemAt(file.path) : undefined;
      const artist = ((item ? shown(item).artist : "") || file.tags.artist || "").trim();
      if (!artist) continue;
      known += 1;
      counts.set(artist, (counts.get(artist) ?? 0) + 1);
    }
    const [name, count] = [...counts].sort((a, b) => b[1] - a[1])[0] ?? ["", 0];
    this.deps.stations.setCredit(handoff.stationId, count * 2 > known ? name : known ? "Various artists" : "");
  }

  /** New links for files whose links ran out, and another try for the failed ones. */
  retry(id: string, input: Record<string, unknown>): Handoff {
    const handoff = this.handoffs.get(id);
    if (!handoff) throw new LibraryError("not_found", "no such handoff", 404);
    const fresh = Array.isArray(input["files"]) ? (input["files"] as Array<Record<string, unknown>>) : [];
    for (const file of handoff.files) {
      const update = fresh.find((one) => one["fileId"] === file.fileId);
      // A file already here needs no link, and keeping one would only be a grant lying about.
      if (update && typeof update["url"] === "string" && file.state !== "ready") {
        const parsed = new URL(update["url"]);
        if (parsed.protocol !== "https:" && !(this.deps.allowHttp && parsed.protocol === "http:")) throw new LibraryError("insecure_url", "files are fetched over https only");
        file.url = update["url"];
        file.expiresAt = Number(update["expiresAt"] ?? 0) || 0;
      }
      if (file.state === "failed" || file.state === "expired") {
        file.state = "pending";
        file.error = "";
        file.attempts = 0;
      }
      if (file.state === "pending") this.rested(file);
    }
    handoff.updatedAt = this.now();
    this.save();
    this.wake(id);
    void this.run(id);
    void this.tend(handoff);
    return handoff;
  }

  /** The copies this handoff made, removed; a station it put on the air goes off it. */
  remove(id: string): number {
    const handoff = this.handoffs.get(id);
    if (!handoff) throw new LibraryError("not_found", "no such handoff", 404);
    const removed = handoff.files.filter((one) => one.state === "ready").length;
    this.handoffs.delete(id);
    this.aborts.get(id)?.abort();
    this.aborts.delete(id);
    clearTimeout(this.startTimers.get(id));
    this.startTimers.delete(id);
    this.trouble.delete(id);
    this.wake(id);
    this.takeOff(handoff);
    rmSync(join(this.deps.root, id), { recursive: true, force: true });
    this.save();
    void this.rescan(false);
    return removed;
  }

  /** Off the air and off the lists; gone altogether unless its owner added music of their own to it. */
  private takeOff(handoff: Handoff): void {
    const { runner, stations } = this.deps;
    const station = stations.get(handoff.stationId);
    if (!station || !runner || station.handoff !== handoff.id) return;
    const ours = new Set(handoff.files.map((one) => one.path));
    const others = station.items.filter((one) => !ours.has(one));
    if (others.length === 0) {
      runner.remove(station.id);
      return;
    }
    runner.stop(station.id);
    stations.setAccess(station.id, { visibility: "private" }, handoff.owner, this.now());
    runner.revoke(station.id);
    stations.update(station.id, {}, others, this.now());
  }

  /** Every handoff that was part-way when the server stopped, carried on. */
  resume(): void {
    for (const handoff of this.handoffs.values()) {
      for (const file of handoff.files) {
        if (file.state !== "downloading") continue;
        // Cut off by us, not by them: that was not a try.
        file.state = "pending";
        file.attempts = Math.max(0, file.attempts - 1);
      }
      if (handoff.files.some((one) => one.state === "pending")) void this.run(handoff.id);
      void this.tend(handoff);
    }
  }

  private rested(file: HandoffFile): void {
    file.strikes = 0;
    file.unreachableSince = 0;
    file.retryAt = 0;
  }

  /** The workers of a handoff look again now. */
  private wake(id: string): void {
    for (const one of [...(this.sleepers.get(id) ?? [])]) one();
  }

  private rest(id: string, ms: number): Promise<void> {
    return new Promise((done) => {
      const set = this.sleepers.get(id) ?? new Set();
      this.sleepers.set(id, set);
      const up = (): void => {
        clearTimeout(timer);
        set.delete(up);
        if (set.size === 0) this.sleepers.delete(id);
        done();
      };
      const timer = setTimeout(up, Math.min(ms, 60_000));
      timer.unref?.();
      set.add(up);
    });
  }

  /** Read what was copied into the index: one scan at a time, and one more for whatever landed during it. */
  private rescan(quiet: boolean): Promise<void> {
    if (this.queuedScan && quiet) return this.queuedScan;
    const next = this.scanning.then(async () => {
      if (this.queuedScan === next) this.queuedScan = null;
      try {
        const source = this.source();
        // One somebody else started: it may have walked past what just landed.
        while (this.deps.index.running(source)) await new Promise((done) => setTimeout(done, 50));
        await this.deps.index.scan(source, this.deps.probe, { quiet }).done;
      } catch (error) {
        this.deps.log?.(`  Imports could not be indexed: ${error instanceof Error ? error.message : String(error)}`);
      }
    });
    this.scanning = next;
    if (quiet) this.queuedScan = next;
    return next;
  }

  private async run(id: string): Promise<void> {
    if (this.running.has(id)) return;
    const handoff = this.handoffs.get(id);
    if (!handoff) return;
    this.running.add(id);
    const abort = new AbortController();
    this.aborts.set(id, abort);
    const here = (): boolean => this.handoffs.get(id) === handoff;
    try {
      const worker = async (): Promise<void> => {
        while (here()) {
          const pending = handoff.files.filter((one) => one.state === "pending");
          if (pending.length === 0) return;
          const now = this.now();
          const file = pending.find((one) => (one.retryAt ?? 0) <= now);
          if (!file) {
            await this.rest(id, Math.max(1, Math.min(...pending.map((one) => one.retryAt ?? 0)) - now));
            continue;
          }
          await this.copy(handoff, file, abort.signal);
          if (!here()) return;
          handoff.updatedAt = this.now();
          this.save();
          if (file.state === "ready" && handoff.publish) {
            this.credit(handoff);
            void this.tend(handoff);
          }
        }
      };
      await Promise.all([worker(), worker()]);
      // Whatever keeps up with the library (auto stations) hears of it all once.
      if (here()) await this.rescan(false);
    } catch (error) {
      this.deps.log?.(`  A handoff stopped: ${error instanceof Error ? error.message : String(error)}`);
    } finally {
      this.running.delete(id);
      if (this.aborts.get(id) === abort) this.aborts.delete(id);
    }
    // Asked for again (retry) while the last of it was being read.
    if (here() && handoff.files.some((one) => one.state === "pending")) void this.run(id);
  }

  private async copy(handoff: Handoff, file: HandoffFile, signal: AbortSignal): Promise<void> {
    if (file.expiresAt && file.expiresAt <= this.now()) {
      file.state = "expired";
      file.error = "the link to this file ran out before it was copied; ask BitTorrented for a new one";
      return;
    }
    file.state = "downloading";
    file.attempts += 1;
    this.arriving.set(file, 0);
    const part = `${file.path}.part`;
    try {
      const hash = await this.fetchInto(file, part, signal);
      if (hash === null) return;
      // Asked what it is before it is put where a station would play it.
      const found = await this.deps.probe(part);
      if (signal.aborted) throw new Error("the handoff was deleted");
      if (found.state !== "ready") {
        rmSync(part, { force: true });
        file.state = found.state === "unsupported" ? "unsupported" : "failed";
        file.error = found.state === "unsupported" ? "there is nothing in it a station can play" : found.error || "it could not be read after copying";
        return;
      }
      renameSync(part, file.path);
      await this.rescan(true);
      if (signal.aborted) return;
      const item = this.deps.index.itemAt(file.path);
      if (item) {
        // What BitTorrented knew, where the file itself says nothing.
        const patch: Record<string, unknown> = {};
        if (!item.title && file.tags.title) patch["title"] = file.tags.title;
        if (!item.artist && file.tags.artist) patch["artist"] = file.tags.artist;
        if (!item.album && file.tags.album) patch["album"] = file.tags.album;
        if (Object.keys(patch).length) this.deps.index.correct(item.id, patch);
      }
      file.bytes = file.size;
      file.sha256 = hash;
      file.state = "ready";
      file.error = "";
      this.rested(file);
      // The grant has done its job.
      file.url = "";
    } catch (error) {
      if (signal.aborted) {
        rmSync(join(this.deps.root, handoff.id), { recursive: true, force: true });
        return;
      }
      rmSync(part, { force: true });
      this.failed(file, error);
    } finally {
      this.arriving.delete(file);
    }
  }

  /** Tried again after a wait: three times when the answer was no, for ten minutes when there was none. */
  private failed(file: HandoffFile, error: unknown): void {
    const now = this.now();
    file.error = this.clean(error instanceof Error ? error.message : String(error));
    let wait = (this.deps.backoff ?? backoffMs)(file.attempts);
    let over: boolean;
    if (error instanceof Unreachable) {
      file.unreachableSince ||= now;
      over = file.attempts >= MAX_ATTEMPTS && now - file.unreachableSince >= (this.deps.unreachableMs ?? UNREACHABLE_MS);
      wait = Math.max(wait, Math.min(error.waitMs, 60_000));
    } else {
      file.unreachableSince = 0;
      file.strikes = (file.strikes ?? 0) + 1;
      over = file.strikes >= MAX_ATTEMPTS;
    }
    file.state = over ? "failed" : "pending";
    file.retryAt = over ? 0 : now + wait;
  }

  /** The file's bytes into `part`; their SHA-256, or null when the grant is no longer good (the file says so). */
  private async fetchInto(file: HandoffFile, part: string, signal: AbortSignal): Promise<string | null> {
    const send = this.deps.fetcher ?? fetch;
    const stall = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const alive = (): void => {
      clearTimeout(timer);
      timer = setTimeout(() => stall.abort(), this.deps.stallMs ?? STALL_MS);
      timer.unref?.();
    };
    const either = AbortSignal.any([signal, stall.signal]);
    const dropped = (error: unknown): Unreachable => new Unreachable(stall.signal.aborted
      ? "BitTorrented stopped sending the file"
      : `the connection to BitTorrented failed (${error instanceof Error ? error.message : String(error)})`);
    try {
      let at = file.url;
      let response: Response | null = null;
      for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        const refused = await this.deps.guard(at);
        if (refused) throw /does not resolve/.test(refused) ? new Unreachable(refused) : new Error(refused);
        alive();
        response = await send(at, { redirect: "manual", signal: either, headers: { "user-agent": "nixamp-handoff" } }).catch((error: unknown) => { throw dropped(error); });
        const location = response.headers.get("location");
        if (response.status >= 300 && response.status < 400 && location) {
          await response.body?.cancel().catch(() => undefined);
          at = new URL(location, at).toString();
          continue;
        }
        break;
      }
      if (!response) throw new Unreachable("no answer");
      const { status, body } = response;
      if (!response.ok || !body) {
        await body?.cancel().catch(() => undefined);
        if ([401, 403, 410].includes(status)) {
          file.state = "expired";
          file.error = `BitTorrented no longer lets this file be fetched (HTTP ${status}); ask for a new link`;
          return null;
        }
        if (BUSY.has(status)) throw new Unreachable(`HTTP ${status}`, (Number(response.headers.get("retry-after")) || 0) * 1000);
        throw new Error(`HTTP ${status}`);
      }
      const declared = Number(response.headers.get("content-length") ?? "0");
      if (declared && declared !== file.size) {
        await body.cancel().catch(() => undefined);
        throw new Error(`the file is ${declared} bytes, not the ${file.size} it was said to be`);
      }
      if (signal.aborted) throw new Error("the handoff was deleted");
      mkdirSync(dirname(file.path), { recursive: true });
      const hash = createHash("sha256");
      const reader = body.getReader();
      let bytes = 0;
      const arriving = this.arriving;
      const chunks = async function* (): AsyncGenerator<Uint8Array> {
        try {
          for (;;) {
            const { done, value } = await reader.read().catch((error: unknown) => { throw dropped(error); });
            if (done) return;
            alive();
            bytes += value.length;
            if (bytes > file.size) throw new Error(`more than the ${file.size} bytes it was said to be`);
            hash.update(value);
            arriving.set(file, bytes);
            yield value;
          }
        } finally {
          await reader.cancel().catch(() => undefined);
        }
      };
      await pipeline(chunks(), createWriteStream(part, { mode: 0o640 }));
      if (bytes !== file.size) throw new Error(`incomplete: ${bytes} of ${file.size} bytes`);
      return hash.digest("hex");
    } finally {
      clearTimeout(timer);
    }
  }

  /** The bytes a ready copy takes on disk, for the owner's view. */
  static sizeOn(path: string): number {
    try {
      return statSync(path).size;
    } catch {
      return 0;
    }
  }
}
