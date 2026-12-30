/**
 * The label's music as torrents, and the offer to pay people who seed it.
 *
 * bittorrented.com keeps both: a public list with one torrent per album and one
 * per artist's whole catalogue, and a page where a seeder signs up. This reads
 * the list (kept ten minutes, and a day when it stops answering) and picks what
 * belongs on a /music page: an artist's, an album's, a genre's or a station's.
 *
 *   GET /api/v1/music/torrents?artist=<server>/<key>[&album=<key>] | genre=<slug> | station=<server>/<id> | all=1
 *   GET /api/v1/music/torrents/<infohash>/files   what is inside one, read from its .torrent file
 */
import { createHash } from "node:crypto";
import type { HubCatalogue, HubMemberStation } from "./music-hub.ts";

export const TORRENTS_FEED = "https://bittorrented.com/api/public/free-music";

export interface MusicTorrent {
  infohash: string;
  name: string;
  kind: "album" | "discography";
  artist: string;
  album: string;
  songs: number;
  sizeBytes: number;
  magnet: string;
}
/** What one page shows. `seedUrl` is "" while seeding is not paid. */
export interface TorrentOffer { subject: string; radio: boolean; seedUrl: string; torrents: MusicTorrent[] }

const same = (text: string): string => text.normalize("NFKC").toLowerCase().replace(/\s+/g, " ").trim();
const slug = (text: string): string => text.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

interface Feed { seedUrl: string; torrents: MusicTorrent[] }

/** The feed as this page may use it: anything malformed is left out, never passed on. */
export function readFeed(body: unknown, base = TORRENTS_FEED): Feed {
  const feed = (body ?? {}) as { paidSeeding?: { open?: unknown; url?: unknown }; torrents?: unknown };
  let seedUrl = "";
  if (feed.paidSeeding?.open === true && typeof feed.paidSeeding.url === "string") {
    try {
      const url = new URL(feed.paidSeeding.url, base);
      if (url.origin === new URL(base).origin) seedUrl = url.href;
    } catch { /* no offer */ }
  }
  const torrents: MusicTorrent[] = [];
  for (const one of Array.isArray(feed.torrents) ? feed.torrents as Array<Record<string, unknown>> : []) {
    const infohash = String(one?.["infohash"] ?? "").toLowerCase();
    const magnet = String(one?.["magnet"] ?? "");
    const kind = one?.["kind"];
    if (!/^[a-f0-9]{40}$/.test(infohash) || !magnet.toLowerCase().startsWith(`magnet:?xt=urn:btih:${infohash}`) || magnet.length > 2000) continue;
    if ((kind !== "album" && kind !== "discography") || typeof one["artist"] !== "string" || !one["artist"]) continue;
    torrents.push({
      infohash, magnet, kind, artist: one["artist"], name: String(one["name"] ?? one["artist"]).slice(0, 200), album: String(one["album"] ?? "").slice(0, 200),
      songs: Number(one["songs"]) || 0, sizeBytes: Number(one["sizeBytes"]) || 0,
    });
  }
  return { seedUrl, torrents };
}

export type TorrentSubject = { artist: string; album?: string } | { genre: string } | { station: HubMemberStation } | { all: true };

/** The torrents for a page, or null when it has none. */
export function offerFor(feed: Feed, catalogue: HubCatalogue, subject: TorrentSubject): TorrentOffer | null {
  const artists = catalogue.genres.flatMap((one) => one.artists);
  const make = (name: string, radio: boolean, torrents: MusicTorrent[]): TorrentOffer | null =>
    torrents.length ? { subject: name, radio, seedUrl: feed.seedUrl, torrents } : null;
  const by = (name: string): MusicTorrent[] => feed.torrents.filter((one) => same(one.artist) === same(name))
    .sort((a, b) => Number(b.kind === "discography") - Number(a.kind === "discography") || a.name.localeCompare(b.name));
  const ofGenre = (genre: HubCatalogue["genres"][number], radio: boolean): TorrentOffer | null =>
    make(`${genre.genre} artists`, radio, genre.artists.flatMap((one) => by(one.name).filter((each) => each.kind === "discography")));

  // The front page: the offer alone, no list of three hundred.
  if ("all" in subject) return feed.seedUrl && feed.torrents.length ? { subject: "our AI artists", radio: false, seedUrl: feed.seedUrl, torrents: [] } : null;
  if ("artist" in subject) {
    const all = by(subject.artist);
    if (!subject.album) return make(subject.artist, false, all);
    const wanted = same(subject.album);
    return make(subject.artist, false, [...all.filter((one) => one.kind === "album" && same(one.album) === wanted), ...all.filter((one) => one.kind === "discography")]);
  }
  if ("genre" in subject) {
    const genre = catalogue.genres.find((one) => slug(one.genre) === subject.genre);
    return genre ? ofGenre(genre, false) : null;
  }
  const { station } = subject;
  const genre = catalogue.genres.find((one) => one.stations.some((each) => each.server === station.server && each.id === station.id));
  if (genre) return ofGenre(genre, true);
  // Anybody can name a station after one of our artists. Only the label's own servers count.
  if (!artists.some((one) => one.server === station.server)) return null;
  for (const name of [station.artist, station.name, station.name.replace(/\s+radio$/i, "")]) {
    const torrents = name ? by(name) : [];
    if (torrents.length) return make(torrents[0]!.artist, true, torrents);
  }
  return null;
}

export interface TorrentFile { path: string; bytes: number }

/** The files a .torrent names, or null when it is not the torrent asked for. */
export function torrentFiles(bytes: Uint8Array, infohash: string): TorrentFile[] | null {
  const data = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let at = 0, info: [number, number] | null = null;
  const until = (mark: string): string => {
    const end = data.indexOf(mark, at);
    if (end < 0 || end - at > 20) throw new Error("not a torrent");
    const text = data.toString("latin1", at, end);
    at = end + 1;
    return text;
  };
  const value = (depth: number): unknown => {
    const kind = String.fromCharCode(data[at] ?? 0);
    if (depth > 12) throw new Error("not a torrent");
    if (kind === "i") { at++; return Number(until("e")); }
    if (kind === "l") { at++; const list: unknown[] = []; while (data[at] !== 0x65) list.push(value(depth + 1)); at++; return list; }
    if (kind === "d") {
      at++;
      const map = new Map<string, unknown>();
      while (data[at] !== 0x65) {
        const key = String(value(depth + 1)), start = at;
        map.set(key, value(depth + 1));
        if (depth === 0 && key === "info") info = [start, at];
      }
      at++;
      return map;
    }
    if (!/\d/.test(kind)) throw new Error("not a torrent");
    const length = Number(until(":"));
    if (!Number.isInteger(length) || at + length > data.length) throw new Error("not a torrent");
    at += length;
    return data.toString("utf8", at - length, at);
  };
  try {
    const root = value(0);
    const held = info as [number, number] | null;
    if (!(root instanceof Map) || !held || createHash("sha1").update(data.subarray(...held)).digest("hex") !== infohash) return null;
    const about = root.get("info") as Map<string, unknown>;
    const files = about.get("files");
    if (!Array.isArray(files)) return [{ path: String(about.get("name")), bytes: Number(about.get("length")) || 0 }];
    return files.filter((one): one is Map<string, unknown> => one instanceof Map && !String(one.get("attr") ?? "").includes("p")).map((one) => ({
      path: ((one.get("path") as unknown[] | undefined) ?? []).map(String).join("/"), bytes: Number(one.get("length")) || 0,
    }));
  } catch {
    return null;
  }
}

const FRESH_MS = 10 * 60_000;
const STALE_MS = 24 * 60 * 60_000;

export class MusicTorrents {
  private held: { at: number; feed: Feed } | null = null;
  private asked = 0;
  private asking: Promise<void> | null = null;

  constructor(private readonly options: { fetcher?: typeof fetch; now?: () => number; url?: string } = {}) {}

  private now(): number { return this.options.now?.() ?? Date.now(); }

  /** The feed. Only the first ask waits for it, and never longer than 2.5 s: a page must not hang on another site. */
  async feed(): Promise<Feed | null> {
    const now = this.now();
    if ((!this.held || now - this.held.at >= FRESH_MS) && !this.asking && now - this.asked >= 30_000) {
      this.asked = now;
      const url = this.options.url ?? TORRENTS_FEED;
      this.asking = (this.options.fetcher ?? fetch)(url, { signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } })
        .then(async (answer) => {
          if (!answer.ok) return;
          const feed = readFeed(await answer.json(), url);
          if (feed.torrents.length) this.held = { at: this.now(), feed };
        })
        .catch(() => undefined)
        .finally(() => { this.asking = null; });
    }
    if (!this.held && this.asking) {
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([this.asking, new Promise<void>((resolve) => { timer = setTimeout(resolve, 2_500); })]);
      clearTimeout(timer);
    }
    return this.held && this.now() - this.held.at < STALE_MS ? this.held.feed : null;
  }

  private lists = new Map<string, Promise<TorrentFile[] | null>>();

  /** What is inside one of the listed torrents. Kept for good: an infohash never changes what it names. */
  async files(infohash: string): Promise<TorrentFile[] | null> {
    const feed = await this.feed();
    if (!feed?.torrents.some((one) => one.infohash === infohash)) return null;
    const held = this.lists.get(infohash);
    if (held) return held;
    const url = new URL(`/free-music/torrent/${infohash}.torrent`, this.options.url ?? TORRENTS_FEED).href;
    const asked = (this.options.fetcher ?? fetch)(url, { signal: AbortSignal.timeout(10_000) })
      .then(async (answer) => (answer.ok ? torrentFiles(new Uint8Array(await answer.arrayBuffer()), infohash) : null))
      .catch(() => null);
    this.lists.set(infohash, asked);
    void asked.then((files) => { if (!files) this.lists.delete(infohash); });
    return asked;
  }

  async offer(catalogue: HubCatalogue, subject: TorrentSubject): Promise<TorrentOffer | null> {
    const feed = await this.feed();
    return feed ? offerFor(feed, catalogue, subject) : null;
  }
}

export function sizeText(bytes: number): string {
  return bytes >= 1024 ** 3 ? `${(bytes / 1024 ** 3).toFixed(1)} GiB` : `${Math.max(1, Math.round(bytes / 1024 ** 2))} MiB`;
}
