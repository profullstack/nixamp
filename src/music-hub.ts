/**
 * nixamp.com/music: every AI label's catalogue in one place.
 *
 * The music lives on the servers that make it (server1 and any other nixamp
 * with a label); nixamp.com is where people listen, browse, follow and buy.
 * This gathers each server's /api/v1/label and its public stations, gives
 * every server a short opaque id (so no page or link names the machine), and
 * hands covers, portraits and words through itself.
 *
 * Stations their owners handed over to be broadcast (handoff.ts) are here too,
 * as members' stations: under this site's addresses only, played through it,
 * because the machine behind one is somebody's home.
 *
 *   GET /api/v1/music                         the merged catalogue
 *   GET /api/v1/music/station/<server>/<id>   one public, listed station, as it is now
 *   GET /api/v1/music/station/<server>/<id>/<stream|state|events|now|art|lyrics|clock|listen.m3u>
 *   GET /api/v1/music/torrents?artist=|genre=|station=   the music on a page as torrents (music-torrents.ts)
 *   GET /api/v1/music/file/<server>/<path>    a cover, portrait, profile, words or music video, through nixamp.com
 *   POST /api/v1/music/released               a server says an album or song landed: its followers hear
 */
import { createHash } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { memberProfile, musicPage, renderMusicPage, stationPage, torrentSection } from "./music-seo.ts";
import type { MusicTorrents, TorrentOffer, TorrentSubject } from "./music-torrents.ts";
import { relayStation } from "./station-relay.ts";
import { readMember } from "./label-profiles.ts";
import { fileName, genreSlug, songBase } from "./ai-label.ts";

/** A server's opaque id: the first 10 hex of the SHA-256 of its https origin. Both sides can work it out. */
export function serverId(base: string): string {
  return createHash("sha256").update(base.replace(/\/+$/, "")).digest("hex").slice(0, 10);
}

/** The followable id of an artist, as /follow and live.streaming's /radio use it. */
export function artistFollowId(name: string): string {
  const slug = name.split(/\s*;\s*/)[0]!.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, 60) || "artist";
  return `artist:${slug}`;
}

interface LabelArtist { key: string; name: string; genre: string; bio: string; members?: Array<{ slug: string; name: string; role: string; bio: string }>; albums: Array<{ key: string; title: string; year: number; concept: string; cover: boolean; complete: boolean; songs: Array<{ n: number; title: string; seconds: number; lyrics?: string; video?: boolean }> }> }
interface LabelView { holder: string; genres: Array<{ genre: string; station: string; artists: LabelArtist[] }> }
interface GuideStation { id: string; name: string; page: string; state: string; kind?: string; description?: string; group?: string; member?: boolean; artist?: string; nowPlaying: { title: string; artist: string } | null }

export interface HubStation { server: string; id: string; name: string; state: string; listen: string; token: string; nowPlaying: { title: string; artist: string } | null }
/** A public station under this site's own addresses: `listen` is a path here and there is no token. */
export interface HubMemberStation extends HubStation { artist: string; description: string; page: string; member: boolean }
export interface HubArtist extends LabelArtist { server: string; follow: string }
export interface HubCatalogue {
  holders: string[];
  genres: Array<{ genre: string; stations: HubStation[]; artists: HubArtist[] }>;
  /** Every AI station on the servers, by genre or not (lo-fi, the bands...). */
  stations: HubStation[];
  /** Stations members broadcast from their own servers, by artist. Only those on the air. */
  members?: HubMemberStation[];
}

export interface MusicHubOptions {
  /** The servers whose labels are gathered: the directory and the guide's peers. */
  peers: () => string[];
  fetcher?: typeof fetch;
  now?: () => number;
  /**
   * Label servers that moved, old https origin to new (a box gone, its label adopted
   * on another): /music addresses under the old origin's id go to the new one's.
   */
  moved?: Record<string, string>;
  /**
   * Mirrors of a label server's folder, by its https origin: a static copy of the
   * label root (genre/artist/year-album/...) such as a c0mpute hosting site,
   * https://gateway.c0mpute.com/s/<site id>. Files are read there first and from
   * the server itself when the mirror does not have them (yet).
   */
  mirrors?: Record<string, string>;
}

/** NIXAMP_MUSIC_MOVED: "https://old:4321>https://new:4321", several separated by commas. */
export function parseMoved(text: string | undefined): Record<string, string> {
  const moved: Record<string, string> = {};
  for (const pair of (text ?? "").split(",")) {
    const [from, to] = pair.split(">").map((one) => one.trim().replace(/\/+$/, ""));
    if (from && to && /^https?:\/\//.test(from) && /^https?:\/\//.test(to) && from !== to) moved[from] = to;
  }
  return moved;
}

/** NIXAMP_MUSIC_MIRRORS: "<server origin> > <mirror base>" pairs, comma separated (same shape as NIXAMP_MUSIC_MOVED). */
export const parseMirrors = parseMoved;

/** How long a server's last catalogue stands in for it while it does not answer. */
export const STALE_MS = 30 * 60_000;

export class MusicHub {
  private cache: { at: number; value: Promise<HubCatalogue> } | null = null;
  private bases = new Map<string, string>();
  /** Each server's last good answers: one slow reply (a busy box) must not empty /music. */
  private lastGood = new Map<string, { label?: { at: number; value: LabelView }; guide?: { at: number; value: { stations?: GuideStation[] } } }>();

  /** One server's guide, asked again for a station's own page: a few seconds, not a minute. */
  private guides = new Map<string, { at: number; value: Promise<{ stations?: GuideStation[] } | null> }>();

  constructor(private readonly options: MusicHubOptions) {}

  /** How a server is asked, for whatever is passed on from one. */
  get fetcher(): typeof fetch {
    return this.options.fetcher ?? fetch;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /** The https origin behind an opaque id, among the servers known now. */
  resolve(id: string): string {
    if (!/^[a-f0-9]{10}$/.test(id)) return "";
    if (!this.bases.has(id)) for (const base of this.peers()) this.bases.set(serverId(base), base);
    return this.bases.get(id) ?? "";
  }

  /** The servers to gather, less any that moved (the same label would be listed twice). */
  private peers(): string[] {
    const moved = this.options.moved ?? {};
    return this.options.peers().filter((base) => !moved[base.replace(/\/+$/, "")]);
  }

  /**
   * Where a label file (`<artist key>/...` as /api/v1/label serves it) sits on the
   * server's mirror, or "" when the server has none or the catalogue does not know
   * the artist, album or song. Paths follow the label's own folder names
   * (ai-label.ts): <genre>/<artist>/<year>-<album>/<NNN. Title>.<ext>.
   */
  async mirrorUrl(id: string, file: string): Promise<string> {
    const base = this.resolve(id);
    const mirror = base ? this.options.mirrors?.[base.replace(/\/+$/, "")] : undefined;
    if (!mirror) return "";
    const catalogue = await this.catalogue().catch(() => null);
    const [artistKey, second, third] = file.split("/");
    const artist = catalogue?.genres.flatMap((one) => one.artists).find((one) => one.server === id && one.key === artistKey);
    if (!artist) return "";
    const parts = [genreSlug(artist.genre), fileName(artist.name)];
    if (second === "artist.md") parts.push("artist.md");
    else if (second === "members" && third) parts.push("members", third);
    else {
      const album = artist.albums.find((one) => one.key === second);
      if (!album || !third) return "";
      parts.push(`${album.year}-${fileName(album.title)}`);
      const song = /^(\d{1,3})\.(txt|mp4)$/.exec(third);
      if (third === "cover.jpg") parts.push("cover.jpg");
      else if (song) {
        const one = album.songs.find((each) => each.n === Number(song[1]));
        if (!one) return "";
        parts.push(`${songBase(one)}${song[2] === "txt" ? ".lyrics.txt" : ".mp4"}`);
      } else return "";
    }
    return `${mirror.replace(/\/+$/, "")}/${parts.map(encodeURIComponent).join("/")}`;
  }

  /** The id a moved server goes by now, or "" when this id never moved. */
  movedTo(id: string): string {
    for (const [from, to] of Object.entries(this.options.moved ?? {})) if (serverId(from) === id) return serverId(to);
    return "";
  }

  /** The catalogue, gathered at most once a minute (a slow or gone server is left out, not waited on). */
  catalogue(): Promise<HubCatalogue> {
    if (this.cache && this.now() - this.cache.at < 60_000) return this.cache.value;
    const value = this.gather().catch((error: unknown) => { this.cache = null; throw error; });
    const entry = { at: this.now(), value };
    this.cache = entry;
    // Nothing yet (nixamp.com just restarted and no server has said hello): ask again in 10 s, not a minute.
    void value.then((one) => { if (one.genres.length === 0 && this.cache === entry) entry.at = this.now() - 50_000; }).catch(() => undefined);
    return value;
  }

  private async read<T>(url: string): Promise<T | null> {
    try {
      const response = await (this.options.fetcher ?? fetch)(url, { signal: AbortSignal.timeout(6_000), headers: { accept: "application/json" } });
      return response.ok ? await response.json() as T : null;
    } catch {
      return null;
    }
  }

  /** A guide's station under this site's addresses, or null for one that is not that server's own. */
  private member(base: string, one: GuideStation): { view: HubMemberStation; token: string } | null {
    let page: URL;
    try { page = new URL(one.page); } catch { return null; }
    const token = page.searchParams.get("t") ?? "";
    if (page.origin !== base || !token || !/^[a-z0-9]{10}$/.test(String(one.id)) || one.kind === "video") return null;
    const server = serverId(base);
    const now = one.nowPlaying;
    return {
      token,
      view: {
        server, id: one.id, name: String(one.name).slice(0, 120), state: String(one.state), listen: `/api/v1/music/station/${server}/${one.id}`, token: "",
        nowPlaying: now ? { title: String(now.title ?? "").slice(0, 200), artist: String(now.artist ?? "").slice(0, 200) } : null,
        artist: String(one.artist ?? "").slice(0, 120), description: String(one.description ?? "").slice(0, 500), page: `/music/station/${server}/${one.id}`, member: one.member === true,
      },
    };
  }

  /**
   * One station of a server, asked of that server now (kept 5 s): public and
   * listed there, or it is not here. `reached` says whether the server
   * answered, so "gone" and "cannot say" are told apart.
   */
  async station(server: string, id: string): Promise<{ reached: boolean; origin: string; token: string; station: HubMemberStation | null }> {
    const base = this.resolve(server);
    const none = { origin: base, token: "", station: null };
    if (!base) return { reached: false, ...none };
    let held = this.guides.get(base);
    if (!held || this.now() - held.at >= 5_000) {
      held = { at: this.now(), value: this.read<{ stations?: GuideStation[] }>(`${base}/api/v1/stations/guide?local=1`) };
      this.guides.set(base, held);
    }
    const guide = await held.value;
    if (!guide) return { reached: false, ...none };
    const one = (guide.stations ?? []).find((each) => each.id === id);
    const found = one ? this.member(base, one) : null;
    return { reached: true, origin: base, token: found?.token ?? "", station: found?.view ?? null };
  }

  private async gather(): Promise<HubCatalogue> {
    const peers = [...new Set(this.peers())];
    const holders = new Set<string>();
    const genres = new Map<string, { genre: string; stations: HubStation[]; artists: HubArtist[] }>();
    const stations: HubStation[] = [];
    const members: HubMemberStation[] = [];
    await Promise.all(peers.map(async (base) => {
      const id = serverId(base);
      this.bases.set(id, base);
      const [freshLabel, freshGuide] = await Promise.all([
        this.read<LabelView>(`${base}/api/v1/label`),
        this.read<{ stations?: GuideStation[] }>(`${base}/api/v1/stations/guide?local=1`),
      ]);
      // A server that timed out (6 s) keeps what it said last, for up to STALE_MS.
      const kept = this.lastGood.get(base) ?? {};
      const now = this.now();
      if (freshLabel) kept.label = { at: now, value: freshLabel };
      if (freshGuide) kept.guide = { at: now, value: freshGuide };
      this.lastGood.set(base, kept);
      const label = freshLabel ?? (kept.label && now - kept.label.at < STALE_MS ? kept.label.value : null);
      const guide = freshGuide ?? (kept.guide && now - kept.guide.at < STALE_MS ? kept.guide.value : null);
      // A station is heard through its own server; the page's token is its listen key.
      const byId = new Map<string, HubStation>();
      for (const one of guide?.stations ?? []) {
        if (one.member === true && ["live", "starting", "recovering"].includes(one.state)) {
          const made = this.member(base, one);
          if (made) members.push(made.view);
        }
        if (one.member === true || (one.group && one.group !== "ai")) continue;
        let page: URL;
        try { page = new URL(one.page); } catch { continue; }
        if (page.origin !== base) continue;
        const station: HubStation = { server: id, id: one.id, name: one.name, state: one.state, listen: `${base}/api/v1/stations/${one.id}`, token: page.searchParams.get("t") ?? "", nowPlaying: one.nowPlaying };
        byId.set(one.id, station);
        stations.push(station);
      }
      if (!label) return;
      holders.add(label.holder);
      for (const genre of label.genres) {
        const slot = genres.get(genre.genre) ?? { genre: genre.genre, stations: [], artists: [] };
        const station = byId.get(genre.station);
        if (station) slot.stations.push(station);
        for (const artist of genre.artists) slot.artists.push({ ...artist, server: id, follow: artistFollowId(artist.name) });
        genres.set(genre.genre, slot);
      }
    }));
    return {
      holders: [...holders],
      genres: [...genres.values()].sort((a, b) => a.genre.localeCompare(b.genre)),
      stations: stations.sort((a, b) => a.name.localeCompare(b.name)),
      members: members.sort((a, b) => a.artist.localeCompare(b.artist) || a.name.localeCompare(b.name)),
    };
  }
}

const FILE = /^\/api\/v1\/music\/file\/([a-f0-9]{10})\/([a-f0-9]{10}\/(?:[a-f0-9]{8}\/(?:\d{1,3}\.(?:txt|mp4)|cover\.jpg)|artist\.md|members\/[a-z0-9-]{1,40}\.(?:md|jpg)))$/;

const TORRENT_FILES = /^\/api\/v1\/music\/torrents\/([a-f0-9]{40})\/files$/;

/** A station under this site's address: itself, or one of the things its own link opens. */
const STATION = /^\/api\/v1\/music\/station\/([a-f0-9]{10})\/([a-z0-9]{10})(?:\/(stream|state|events|now|art|lyrics|clock|listen\.m3u))?$/;
const STATION_PAGE = /^\/music\/station\/([a-f0-9]{10})\/([a-z0-9]{10})\/?$/;

const slugOf = (text: string, max: number): string => text.normalize("NFKD").toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "").slice(0, max);

/**
 * live.streaming's /radio/artist/<slug> and /radio/album/<slug> addresses, on
 * nixamp.com: the /music page they name (radio-slug.ts's slugs), or "" when
 * the catalogue has no such artist or album.
 */
export async function musicPageFor(hub: MusicHub, path: string): Promise<string> {
  const match = /^\/radio\/(artist|album)\/([a-z0-9-]{1,100})\/?$/.exec(path);
  if (!match) return "";
  const catalogue = await hub.catalogue();
  const artists = catalogue.genres.flatMap((one) => one.artists);
  if (match[1] === "artist") {
    const artist = artists.find((one) => one.follow === `artist:${match[2]}`);
    return artist ? `/music/artist/${artist.server}/${artist.key}` : "";
  }
  for (const artist of artists) {
    const album = artist.albums.find((one) => slugOf(`${artist.follow.slice(7)} ${one.title}`, 90) === match[2]);
    if (album) return `/music/album/${artist.server}/${artist.key}/${album.key}`;
  }
  return "";
}

/** A band member's OpenProfile as JSON (music-seo.ts memberProfile), read from their page on the server that holds it. */
const MEMBER_JSON = /^\/api\/v1\/music\/member\/([a-f0-9]{10})\/([a-f0-9]{10})\/([a-z0-9-]{1,40})\.json$/;

export function isMusicPath(path: string): boolean {
  return path === "/music" || path.startsWith("/music/") || path === "/api/v1/music" || path === "/api/v1/music/torrents" || TORRENT_FILES.test(path) || FILE.test(path) || MEMBER_JSON.test(path) || STATION.test(path) || path === "/api/v1/music/released" || path === "/api/v1/music/veo";
}

export interface MusicRoutesContext {
  hub: MusicHub;
  json: (response: ServerResponse, status: number, body: unknown) => void;
  readBody: (request: IncomingMessage) => Promise<string>;
  /** The page shell (web/music.html), or null when the web build is absent. */
  page: () => string | null;
  /** This site's public origin, for canonical and og: addresses (https://nixamp.com). */
  site?: string;
  /** The label's music as torrents, with the offer to pay seeders. Absent: pages go without. */
  torrents?: MusicTorrents;
  /** A server says something of its label landed; null when nobody may say so. */
  released?: (request: IncomingMessage, body: Record<string, unknown>) => Promise<{ status: number; body: unknown }>;
  /** Veo shots for a label server's videos: the month's spend (GET), a clip (POST); answers bytes or JSON. */
  veo?: (request: IncomingMessage) => Promise<{ status: number; body: unknown; video?: Buffer }>;
}

/** What a torrents question or a /music page is about, or null when it is about none of the music. */
async function torrentSubject(hub: MusicHub, catalogue: HubCatalogue, ask: { artist?: string; album?: string; genre?: string; station?: string; all?: boolean }): Promise<TorrentSubject | null> {
  if (ask.artist) {
    const [server, key] = ask.artist.split("/");
    const artist = catalogue.genres.flatMap((one) => one.artists).find((one) => one.server === server && one.key === key);
    if (!artist) return null;
    if (!ask.album) return { artist: artist.name };
    const album = artist.albums.find((one) => one.key === ask.album);
    return album ? { artist: artist.name, album: album.title } : null;
  }
  if (ask.all) return { all: true };
  if (ask.genre) return { genre: ask.genre };
  const at = /^([a-f0-9]{10})\/([a-z0-9]{10})$/.exec(ask.station ?? "");
  const station = at ? (await hub.station(at[1]!, at[2]!)).station : null;
  return station ? { station } : null;
}

async function torrentOffer(ctx: MusicRoutesContext, ask: Parameters<typeof torrentSubject>[2]): Promise<TorrentOffer | null> {
  if (!ctx.torrents) return null;
  const catalogue = await ctx.hub.catalogue();
  const subject = await torrentSubject(ctx.hub, catalogue, ask);
  return subject ? ctx.torrents.offer(catalogue, subject) : null;
}

/** For a page being written: whatever is known in 3 s, else the page goes out without it. */
function torrentsSoon(ctx: MusicRoutesContext, ask: Parameters<typeof torrentSubject>[2]): Promise<TorrentOffer | null> {
  return Promise.race([
    torrentOffer(ctx, ask).catch(() => null),
    new Promise<null>((done) => setTimeout(() => done(null), 3_000).unref?.()),
  ]);
}

export async function handleMusicRoutes(request: IncomingMessage, response: ServerResponse, path: string, ctx: MusicRoutesContext): Promise<boolean> {
  if (!isMusicPath(path)) return false;
  const method = request.method ?? "GET";
  if (path === "/api/v1/music/released") {
    if (method !== "POST" || !ctx.released) { ctx.json(response, 405, { error: "not like that" }); return true; }
    let body: Record<string, unknown> = {};
    try { body = JSON.parse(await ctx.readBody(request)) as Record<string, unknown>; } catch { ctx.json(response, 400, { error: "the body is not JSON" }); return true; }
    const answer = await ctx.released(request, body);
    ctx.json(response, answer.status, answer.body);
    return true;
  }
  if (path === "/api/v1/music/veo") {
    if (!ctx.veo) { ctx.json(response, 404, { error: "Veo is not set up here" }); return true; }
    const answer = await ctx.veo(request);
    if (answer.video) {
      response.writeHead(200, { "content-type": "video/mp4", "content-length": String(answer.video.length), "cache-control": "no-store" });
      response.end(answer.video);
    } else ctx.json(response, answer.status, answer.body);
    return true;
  }
  if (method !== "GET" && method !== "HEAD") { ctx.json(response, 405, { error: "not like that" }); return true; }
  // A label that moved to another server: its old addresses (shared links, search results) go to the new ones.
  const old = /^(\/music\/(?:artist|album|member)\/|\/api\/v1\/music\/(?:file|member)\/)([a-f0-9]{10})(\/.*)$/.exec(path);
  const now = old ? ctx.hub.movedTo?.(old[2]!) ?? "" : "";
  if (old && now) {
    const query = (request.url ?? "").includes("?") ? (request.url ?? "").slice((request.url ?? "").indexOf("?")) : "";
    response.writeHead(301, { location: `${old[1]}${now}${old[3]}${query}`, "cache-control": "public, max-age=86400" });
    response.end();
    return true;
  }
  if (path === "/api/v1/music") {
    ctx.json(response, 200, await ctx.hub.catalogue());
    return true;
  }
  const inside = TORRENT_FILES.exec(path);
  if (inside) {
    const files = await ctx.torrents?.files(inside[1]!) ?? null;
    if (files) response.setHeader("cache-control", "public, max-age=86400");
    ctx.json(response, files ? 200 : 404, files ? { files } : { error: "no file list for that" });
    return true;
  }
  if (path === "/api/v1/music/torrents") {
    const query = new URL(request.url ?? "/", "http://localhost").searchParams;
    const offer = await torrentOffer(ctx, { artist: query.get("artist") ?? "", album: query.get("album") ?? "", genre: query.get("genre") ?? "", station: query.get("station") ?? "", all: query.get("all") === "1" }).catch(() => null);
    if (offer) response.setHeader("cache-control", "public, max-age=300");
    ctx.json(response, offer ? 200 : 404, offer ?? { error: "no torrents of that" });
    return true;
  }
  const played = STATION.exec(path);
  if (played) {
    const [, server, id, what] = played as unknown as [string, string, string, string | undefined];
    const { reached, origin, token, station } = await ctx.hub.station(server, id);
    if (!station) {
      ctx.json(response, reached || !origin ? 404 : 502, reached || !origin
        ? { error: "no such station", code: "not_found" }
        : { error: "that station's server did not answer", code: "upstream" });
    } else if (!what) {
      response.setHeader("cache-control", "no-store");
      ctx.json(response, 200, { station });
    } else if (what === "listen.m3u") {
      response.writeHead(200, { "content-type": "audio/x-mpegurl; charset=utf-8", "content-disposition": `inline; filename="${id}.m3u"`, "cache-control": "no-store" });
      response.end(method === "HEAD" ? undefined : `#EXTM3U\n#EXTINF:-1,${station.name.replace(/[\r\n]/g, " ")}\n${(ctx.site ?? "https://nixamp.com").replace(/\/+$/, "")}${station.listen}/stream\n`);
    } else {
      const search = (request.url ?? "").includes("?") ? (request.url ?? "").slice((request.url ?? "").indexOf("?")) : "";
      await relayStation(request, response, { origin, id, token }, what, search, { to: `${station.listen}/`, json: ctx.json, fetcher: ctx.hub.fetcher });
    }
    return true;
  }
  const person = MEMBER_JSON.exec(path);
  if (person) {
    const [, server, artistKey, slug] = person as unknown as [string, string, string, string];
    const base = ctx.hub.resolve(server);
    if (!base) { ctx.json(response, 404, { error: "no such server" }); return true; }
    try {
      const upstream = await fetch(`${base}/api/v1/label/${artistKey}/members/${slug}.md`, { signal: AbortSignal.timeout(10_000) });
      const member = upstream.ok ? readMember(await upstream.text(), slug) : null;
      if (!member) { ctx.json(response, 404, { error: "no such person" }); return true; }
      const catalogue = await ctx.hub.catalogue().catch(() => null);
      const band = catalogue?.genres.flatMap((one) => one.artists).find((one) => one.server === server && one.key === artistKey)?.name ?? "";
      const profile = memberProfile(member, { site: (ctx.site ?? "https://nixamp.com").replace(/\/+$/, ""), server, artist: artistKey, band, holder: catalogue?.holders[0] ?? "Profullstack, Inc." });
      response.writeHead(200, { "content-type": "application/json; charset=utf-8", "cache-control": "public, max-age=300", "access-control-allow-origin": "*" });
      response.end(method === "HEAD" ? undefined : JSON.stringify(profile, null, 2));
    } catch {
      if (!response.headersSent) ctx.json(response, 502, { error: "the server holding it did not answer" });
    }
    return true;
  }
  const file = FILE.exec(path);
  if (file) {
    const base = ctx.hub.resolve(file[1]!);
    if (!base) { ctx.json(response, 404, { error: "no such server" }); return true; }
    try {
      // A video is asked for in byte ranges (that is how a player seeks); passed on both ways.
      const range = typeof request.headers.range === "string" ? request.headers.range : "";
      const ask = (url: string, ms: number): Promise<Response> => fetch(url, { signal: AbortSignal.timeout(ms), ...(range ? { headers: { range } } : {}) });
      // The server's mirror (a c0mpute hosting site) first; the server itself when the
      // mirror is slow, down or has not got the file yet (an album that just landed).
      const mirrored = await ctx.hub.mirrorUrl(file[1]!, file[2]!).catch(() => "");
      let upstream: Response | null = null;
      if (mirrored) {
        upstream = await ask(mirrored, 8_000).catch(() => null);
        if (upstream && !(upstream.ok && upstream.body)) { await upstream.body?.cancel().catch(() => undefined); upstream = null; }
      }
      const fromMirror = upstream !== null;
      upstream ??= await ask(`${base}/api/v1/label/${file[2]}`, 15_000);
      if (!upstream.ok || !upstream.body) { ctx.json(response, upstream.status === 404 ? 404 : upstream.status === 416 ? 416 : 502, { error: "not there" }); return true; }
      const pass = (name: string): Record<string, string> => (upstream.headers.get(name) ? { [name]: upstream.headers.get(name)! } : {});
      response.writeHead(upstream.status === 206 ? 206 : 200, {
        "content-type": upstream.headers.get("content-type") ?? "application/octet-stream",
        "cache-control": "public, max-age=3600",
        "x-nixamp-source": fromMirror ? "mirror" : "server",
        ...pass("content-length"), ...pass("content-range"), ...pass("accept-ranges"),
      });
      if (method === "HEAD") { response.end(); return true; }
      const reader = upstream.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!response.write(value)) await new Promise((resolve) => response.once("drain", resolve));
      }
      response.end();
    } catch {
      if (!response.headersSent) ctx.json(response, 502, { error: "the server holding it did not answer" });
      else response.destroy();
    }
    return true;
  }
  // /music and everything under it is the app; it reads /api/v1/music. Its head and a
  // plain summary are written here, per page (music-seo.ts), for crawlers and link
  // previews; a catalogue that is slow or gone leaves the shell as it is.
  const shell = ctx.page();
  if (!shell) { ctx.json(response, 404, { error: "the music app is not built here" }); return true; }
  const site = (ctx.site ?? "https://nixamp.com").replace(/\/+$/, "");
  const at = STATION_PAGE.exec(path);
  if (at) {
    // Asked of its server now, so a station made a second ago has its page. No answer in time is not "no such station".
    const seen = await Promise.race([
      ctx.hub.station(at[1]!, at[2]!),
      new Promise<null>((done) => setTimeout(() => done(null), 3_000).unref?.()),
    ]).catch(() => null);
    const view = seen?.reached ? stationPage(seen.station, site) : null;
    if (view && seen?.station) view.body += torrentSection(await torrentsSoon(ctx, { station: `${at[1]}/${at[2]}` }));
    response.writeHead(view?.status ?? 200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
    response.end(method === "HEAD" ? undefined : view ? renderMusicPage(shell, view, `${site}${path.replace(/\/+$/, "")}`) : shell);
    return true;
  }
  const catalogue = await Promise.race([
    ctx.hub.catalogue().catch(() => null),
    new Promise<null>((done) => setTimeout(() => done(null), 2_000).unref?.()),
  ]);
  // An empty catalogue (nixamp.com just restarted, no server has said hello yet) or
  // one without the server a page names is not knowing, not "no such page": the
  // shell as it is, never a 404 a crawler would drop the page for.
  const servers = new Set(catalogue?.genres.flatMap((one) => one.artists.map((artist) => artist.server)) ?? []);
  const named = /^\/music\/(?:artist|album|member)\/([a-f0-9]{10})\//.exec(path)?.[1];
  const known = servers.size > 0 && (!named || servers.has(named));
  const view = catalogue && known ? musicPage(path, catalogue, site) : null;
  const [kind, one = "", two = "", three = ""] = path.split("/").slice(2);
  if (view?.status === 200 && (kind === "artist" || kind === "album")) view.body += torrentSection(await torrentsSoon(ctx, { artist: `${one}/${two}`, album: kind === "album" ? three : "" }));
  if (view?.status === 200 && !kind) view.body += torrentSection(await torrentsSoon(ctx, { all: true }));
  if (view?.status === 200 && kind === "genre") view.body += torrentSection(await torrentsSoon(ctx, { genre: one }));
  const html = view ? renderMusicPage(shell, view, `${site}${path.replace(/\/+$/, "") || "/music"}`) : shell;
  response.writeHead(view?.status ?? 200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
  response.end(method === "HEAD" ? undefined : html);
  return true;
}
