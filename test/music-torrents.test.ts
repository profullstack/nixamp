import assert from "node:assert/strict";
import { test } from "node:test";
import { createHash } from "node:crypto";
import { MusicTorrents, offerFor, readFeed, torrentFiles } from "../src/music-torrents.ts";
import { renderMusicPage, stationPage, torrentSection } from "../src/music-seo.ts";
import type { HubCatalogue, HubMemberStation } from "../src/music-hub.ts";

const hash = (n: number): string => String(n).padStart(40, "a");
const torrent = (n: number, artist: string, kind: string, album: string | null = null): Record<string, unknown> => ({
  infohash: hash(n), name: `${artist} - ${album ?? "Discography 2026"}`, kind, artist, album, songs: 12, sizeBytes: 60_000_000, magnet: `magnet:?xt=urn:btih:${hash(n)}&dn=x`,
});
const body = { paidSeeding: { open: true, url: "/free-music/seed" }, torrents: [
  torrent(1, "Þrøngva", "album", "When the Ravens Lied"), torrent(2, "Þrøngva", "discography"), torrent(3, "Ifeoma Sky", "discography"),
  { ...torrent(4, "Bad", "album", "x"), magnet: "javascript:alert(1)" }, { ...torrent(5, "Bad", "album", "x"), infohash: "zz" },
] };
const S = "aaaaaaaaaa";
const artist = (name: string): never => ({ server: S, key: "bbbbbbbbbb", name, genre: "G", bio: "", follow: "", albums: [] }) as never;
const station = (over: Partial<HubMemberStation>): HubMemberStation => ({ server: S, id: "cccccccccc", name: "Radio", state: "live", listen: "", token: "", nowPlaying: null, artist: "", description: "", page: "/p", member: true, ...over });
const catalogue = { holders: [], stations: [], genres: [{ genre: "Viking Hip-Hop/Metal", stations: [station({ id: "gggggggggg" })], artists: [artist("Þrøngva"), artist("Ifeoma Sky")] }] } as unknown as HubCatalogue;

test("the feed keeps only real magnets and its own site's offer", () => {
  const feed = readFeed(body);
  assert.deepEqual(feed.torrents.map((one) => one.infohash), [hash(1), hash(2), hash(3)]);
  assert.equal(feed.seedUrl, "https://bittorrented.com/free-music/seed");
  assert.equal(readFeed({ ...body, paidSeeding: { open: false, url: "/x" } }).seedUrl, "");
  assert.equal(readFeed({ ...body, paidSeeding: { open: true, url: "https://elsewhere.example/" } }).seedUrl, "");
  assert.deepEqual(readFeed(null), { seedUrl: "", torrents: [] });
});

test("an artist, album, genre and station each get their own torrents", () => {
  const feed = readFeed(body);
  const hashes = (subject: Parameters<typeof offerFor>[2]): string[] | undefined => offerFor(feed, catalogue, subject)?.torrents.map((one) => one.infohash);
  assert.deepEqual(hashes({ artist: "Þrøngva" }), [hash(2), hash(1)]);
  assert.deepEqual(hashes({ artist: "Þrøngva", album: "When the Ravens Lied" }), [hash(1), hash(2)]);
  assert.deepEqual(hashes({ genre: "viking-hip-hop-metal" }), [hash(2), hash(3)]);
  assert.deepEqual(hashes({ station: station({ id: "gggggggggg" }) }), [hash(2), hash(3)]);
  assert.deepEqual(hashes({ station: station({ artist: "Þrøngva" }) }), [hash(2), hash(1)]);
  assert.deepEqual(hashes({ station: station({ name: "Þrøngva Radio" }) }), [hash(2), hash(1)]);
  assert.deepEqual(hashes({ all: true }), []);
  assert.equal(offerFor(feed, catalogue, { genre: "viking-hip-hop-metal" })?.subject, "Viking Hip-Hop/Metal artists");
  assert.equal(hashes({ station: station({ artist: "Somebody else" }) }), undefined);
  assert.equal(hashes({ station: station({ server: "dddddddddd", artist: "Þrøngva" }) }), undefined, "a stranger's station named after our artist");
});

test("the page shows magnet and infohash, and speaks of money only while seeding is paid", () => {
  const offer = offerFor(readFeed(body), catalogue, { station: station({ artist: "Þrøngva" }) })!;
  const html = torrentSection(offer);
  assert.match(html, /Earn cash seeding Þrøngva/);
  assert.match(html, /href="magnet:\?xt=urn:btih:a+2&amp;dn=x"/);
  assert.ok(html.includes(`<code>${hash(2)}</code>`));
  assert.doesNotMatch(torrentSection({ ...offer, seedUrl: "" }), /cash|USDC/);
  assert.equal(torrentSection(null), "");
  const page = stationPage(station({ name: "Costs $1 or $2" }), "https://nixamp.com");
  assert.match(renderMusicPage('<head></head><main id="view"></main>', page, "https://nixamp.com/p"), /<h1>Costs \$1 or \$2<\/h1>/);
});

test("the feed is kept while its site is down, for a day, and never asked in a burst", async () => {
  let now = 1_000_000, calls = 0, up = true;
  const torrents = new MusicTorrents({ now: () => now, fetcher: (async () => { calls++; return up ? Response.json(body) : new Response("", { status: 503 }); }) as unknown as typeof fetch });
  assert.equal((await torrents.offer(catalogue, { artist: "Ifeoma Sky" }))?.torrents.length, 1);
  await torrents.feed();
  assert.equal(calls, 1);
  up = false; now += 11 * 60_000;
  assert.ok(await torrents.feed());
  await torrents.feed();
  assert.equal(calls, 2);
  now += 25 * 60 * 60_000;
  assert.equal(await torrents.feed(), null);
});

test("a torrent's files are read from the torrent itself, once, and only for a listed one", async () => {
  const str = (text: string): string => `${Buffer.byteLength(text)}:${text}`;
  const info = `d5:filesld6:lengthi5e4:pathl${str("2026 - Þing")}${str("001. Song.mp3")}eed6:lengthi7e4:pathl${str("cover.jpg")}eee4:name${str("Band")}e`;
  const bytes = Buffer.from(`d8:announce3:abc4:info${info}e`);
  const infohash = createHash("sha1").update(info).digest("hex");
  const files = [{ path: "2026 - Þing/001. Song.mp3", bytes: 5 }, { path: "cover.jpg", bytes: 7 }];
  assert.deepEqual(torrentFiles(bytes, infohash), files);
  assert.equal(torrentFiles(bytes, hash(1)), null, "another torrent's bytes");
  for (const bad of ["", "d", "l", "d4:info", "i99999999999999999999999999", "9999:x", "<html>"]) assert.equal(torrentFiles(Buffer.from(bad), infohash), null, bad);
  const asked: string[] = [];
  const listed = { ...body, torrents: [{ ...torrent(1, "Þrøngva", "album", "x"), infohash, magnet: `magnet:?xt=urn:btih:${infohash}` }] };
  const torrents = new MusicTorrents({ fetcher: (async (url: string) => { asked.push(url); return url.endsWith(".torrent") ? new Response(bytes) : Response.json(listed); }) as unknown as typeof fetch });
  assert.deepEqual(await torrents.files(infohash), files);
  assert.deepEqual(await torrents.files(infohash), files);
  assert.equal(await torrents.files(hash(9)), null);
  assert.deepEqual(asked.slice(1), [`https://bittorrented.com/free-music/torrent/${infohash}.torrent`]);
});
