import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createServer as createHttp, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Channels } from "../src/channels.ts";
import { backoffMs, Importer, type ImporterDeps } from "../src/handoff.ts";
import { LibraryIndex, probeItem } from "../src/library-index.ts";
import { MusicHub, serverId } from "../src/music-hub.ts";
import { emptySnapshot } from "../src/protocol.ts";
import { createServer, pullChannel, type Engine } from "../src/server.ts";
import { StationRunner } from "../src/station-runner.ts";
import { StationStore, channelOf } from "../src/stations.ts";

const available = spawnSync("ffmpeg", ["-version"]).status === 0 && spawnSync("ffprobe", ["-version"]).status === 0;
const BASE = "/api/v1/integrations/bittorrented/handoffs";
const PUBLIC = "https://home.example.com:4321";
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (what: () => boolean | Promise<boolean>, ms = 15_000): Promise<void> => {
  const deadline = Date.now() + ms;
  while (!(await what())) {
    if (Date.now() > deadline) throw new Error(`never: ${what.toString()}`);
    await wait(30);
  }
};

interface View {
  id: string; status: string; stationId: string; counts: Record<string, number>; bytes: { done: number; total: number };
  files: Array<{ fileId: string; name: string; state: string; done: number; size: number; reason?: string; attempts: number; retryAt?: number }>;
  station: { id: string; name: string; state: string; public: boolean; reason?: string; page: string; sleeping?: boolean };
}

/** A stand-in for BitTorrented: each path answers as the test says, now. */
async function source() {
  const routes = new Map<string, (response: ServerResponse, hit: number) => void>();
  const hits = new Map<string, number>();
  const server = createHttp((request, response) => {
    const path = request.url ?? "";
    hits.set(path, (hits.get(path) ?? 0) + 1);
    const route = routes.get(path);
    if (!route) { response.writeHead(404); response.end(); return; }
    route(response, hits.get(path)!);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, routes, hits,
    whole: (path: string, body: Buffer) => routes.set(path, (response) => { response.writeHead(200, { "content-length": body.length }); response.end(body); }),
    /** Half now, the rest when released. */
    held: (path: string, body: Buffer) => {
      let release: () => void = () => undefined;
      const go = new Promise<void>((done) => { release = done; });
      routes.set(path, (response) => {
        response.writeHead(200, { "content-length": body.length });
        response.write(body.subarray(0, body.length >> 1));
        void go.then(() => response.end(body.subarray(body.length >> 1)));
      });
      return () => release();
    },
    close: () => { server.closeAllConnections(); return new Promise<void>((done) => server.close(() => done())); },
  };
}

/** One nixamp on a state folder; made again on the same folder, it is that server restarted. */
async function nixamp(top: string, more: Partial<ImporterDeps> & { idle?: number; pages?: boolean; owner?: boolean } = {}) {
  const index = new LibraryIndex(LibraryIndex.fileFor(top, 1));
  const stations = new StationStore(StationStore.fileFor(top, 1));
  let runner: StationRunner | null = null;
  const channels = new Channels({ ffmpeg: ["ffmpeg"], ffprobe: ["ffprobe"], onEnd: (info) => runner?.onChannelEnd(info) });
  runner = new StationRunner({
    store: stations, channels, roots: () => index.roots(), idleSeconds: () => more.idle ?? 0,
    pull: async (id, name, files, known) => Boolean(await pullChannel(channels, ["ffprobe"], id, name, files[0]!, [], "", { playlist: files, live: true, rotation: known.rotation, audioBitrate: known.audioBitrate })),
  });
  const musicPage = (id?: string): string => (more.pages === false ? "" : `https://nixamp.com/music${id ? `/station/${serverId(PUBLIC)}/${id}` : ""}`);
  const { idle: _idle, pages: _pages, owner: _owner, ...deps } = more;
  const importer = new Importer(join(top, "handoffs.json"), {
    index, stations, root: join(top, "imports"), runner, channels, allowHttp: true, guard: async () => "", backoff: () => 30, startRetryMs: 100, page: musicPage,
    probe: (path) => probeItem({ ffmpeg: ["ffmpeg"], ffprobe: ["ffprobe"], play: null } as never, path), ...deps,
  });
  runner.restore();
  importer.resume();
  const engine = { snapshot: () => ({ ...emptySnapshot(), root: top }), command: () => undefined, subscribe: () => () => undefined, trackPath: () => undefined } as unknown as Engine;
  const server = createServer(engine, { web: null, media: true, version: "test", key: "ctl", listenKey: "lst", channels, stations: { store: stations, runner, publicBase: () => PUBLIC, musicPage }, importer,
    ...(more.owner ? { owner: { check: async (_key: boolean, token: string) => ({ allowed: token === "owner-session", as: "owner" }), accountFor: async () => "owner" } as never } : {}) });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const send = async (method: string, path: string, body?: unknown) => {
    const answer = await fetch(`${base}${path}`, { method, headers: { "content-type": "application/json", "x-nixamp-key": "ctl" }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    return { status: answer.status, body: await answer.json() as Record<string, any> };
  };
  return {
    index, stations, channels, runner, importer, base, send,
    view: async (id: string): Promise<View> => (await send("GET", `${BASE}/${id}`)).body["handoff"] as View,
    guide: async () => ((await (await fetch(`${base}/api/v1/stations/guide?local=1`)).json()) as { stations: Array<Record<string, any>> }).stations,
    stop: async () => {
      runner!.close();
      channels.stopAll();
      index.flush();
      server.closeAllConnections();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}

function songs(top: string, count: number, seconds = 2): Buffer[] {
  return Array.from({ length: count }, (_, at) => {
    const file = join(top, `tone-${at}.mp3`);
    execFileSync("ffmpeg", ["-hide_banner", "-loglevel", "error", "-y", "-f", "lavfi", "-i", `sine=frequency=${300 + at * 200}:duration=${seconds}`, "-metadata", `title=Tone ${at + 1}`, "-metadata", "artist=The Tones", "-c:a", "libmp3lame", "-b:a", "128k", file]);
    return readFileSync(file);
  });
}

const request = (base: string, files: Array<[string, number]>, more: Record<string, unknown> = {}) => ({
  version: 1, idempotencyKey: "bt:me:1", name: "Late Night", source: { torrentId: "t" }, publish: true,
  files: files.map(([id, size]) => ({ fileId: id, name: `${id}.mp3`, size, mediaType: "audio/mpeg", complete: true, url: `${base}/${id}`, expiresAt: Date.now() + 3_600_000, metadata: { artist: "The Tones" } })),
  ...more,
});

const scene = (name: string, run: (top: string, bt: Awaited<ReturnType<typeof source>>) => Promise<void>, needsFfmpeg = true) =>
  test(name, { skip: needsFfmpeg && !available, timeout: 60_000 }, async () => {
    const top = mkdtempSync(join(tmpdir(), "nixamp-publish-"));
    const bt = await source();
    try { await run(top, bt); } finally { await bt.close(); rmSync(top, { recursive: true, force: true }); }
  });

scene("publish: waiting, then on the air with the first file while the second is still arriving; it joins without a restart; delete takes it off", async (top, bt) => {
  const [one, two] = songs(top, 2) as [Buffer, Buffer];
  const releaseOne = bt.held("/one", one);
  const releaseTwo = bt.held("/two", two);
  const box = await nixamp(top);
  try {
    const made = await box.send("POST", BASE, request(bt.base, [["one", one.length], ["two", two.length]]));
    assert.equal(made.status, 201, JSON.stringify(made.body));
    const first = made.body["handoff"] as View;
    assert.deepEqual([first.station.state, first.station.public, first.station.id, first.station.name], ["waiting", true, first.stationId, "Late Night"]);
    assert.equal(first.station.page, `https://nixamp.com/music/station/${serverId(PUBLIC)}/${first.stationId}`);
    assert.equal(first.bytes.total, one.length + two.length);

    // Bytes move while a file is still downloading, and nothing is on yet.
    await until(async () => (await box.view(first.id)).bytes.done >= (one.length >> 1) + (two.length >> 1));
    const half = await box.view(first.id);
    assert.deepEqual(half.files.map((file) => [file.state, file.done, file.reason]), [["downloading", one.length >> 1, undefined], ["downloading", two.length >> 1, undefined]]);
    assert.equal(half.station.state, "waiting");
    assert.ok(!readFileSync(join(top, "handoffs.json"), "utf8").includes(`"bytes":${one.length >> 1}`), "progress is never written down");

    releaseOne();
    await until(async () => (await box.view(first.id)).station.state === "on-air");
    const playing = await box.view(first.id);
    assert.deepEqual(playing.files.map((file) => file.state), ["ready", "downloading"], "on the air with the first file alone");
    assert.equal(playing.status, "importing");
    const channel = channelOf(first.stationId);
    assert.ok(box.channels.flowing(channel));
    const startedAt = box.channels.info(channel)!.startedAt;

    // What a listener gets is sound.
    const listed = (await box.guide())[0]!;
    assert.deepEqual([listed["member"], listed["artist"], listed["group"]], [true, "The Tones", "radio"]);
    const token = new URL(listed["page"]).searchParams.get("t")!;
    const stream = await fetch(`${box.base}/api/v1/stations/${first.stationId}/stream?t=${encodeURIComponent(token)}`);
    assert.equal(stream.headers.get("content-type"), "audio/mpeg");
    const reader = stream.body!.getReader();
    let heard = 0;
    while (heard < 8_000) heard += (await reader.read()).value!.length;

    releaseTwo();
    await until(async () => (await box.view(first.id)).status === "ready");
    const second = box.stations.get(first.stationId)!.items[1]!;
    await until(() => { const info = box.channels.info(channel); return info?.playlist?.[info.playlistAt ?? 0] === second; }, 20_000);
    assert.equal(box.channels.info(channel)!.startedAt, startedAt, "the same broadcast, not a new one");
    assert.equal(box.channels.info(channel)!.redials ?? 0, 0);
    assert.ok((await reader.read()).value!.length > 0, "the listener never left");
    const done = await box.view(first.id);
    assert.deepEqual(done.bytes, { done: one.length + two.length, total: one.length + two.length });

    // Nothing that opens anything is ever answered.
    const told = JSON.stringify(done);
    for (const secret of [token, "ctl", bt.base, top]) assert.ok(!told.includes(secret), secret);

    assert.equal((await box.send("DELETE", `${BASE}/${first.id}`)).status, 200);
    assert.equal(box.channels.has(channel), false);
    assert.equal(box.stations.get(first.stationId), undefined);
    assert.deepEqual(await box.guide(), []);
    assert.equal(existsSync(join(top, "imports", first.id)), false);
    assert.equal((await box.send("GET", `${BASE}/${first.id}`)).status, 404);
  } finally {
    await box.stop();
  }
});

scene("a restart in the middle: the copying goes on, the station is back on the air, and one with nothing yet still starts", async (top, bt) => {
  const [one, two] = songs(top, 2) as [Buffer, Buffer];
  bt.whole("/one", one);
  bt.held("/two", two);
  bt.held("/three", two);
  let box = await nixamp(top);
  const a = (await box.send("POST", BASE, request(bt.base, [["one", one.length], ["two", two.length]]))).body["handoff"] as View;
  const b = (await box.send("POST", BASE, request(bt.base, [["three", two.length]], { idempotencyKey: "bt:me:2", name: "Later" }))).body["handoff"] as View;
  await until(async () => (await box.view(a.id)).station.state === "on-air" && (await box.view(b.id)).bytes.done > 0);
  assert.equal((await box.view(b.id)).station.state, "waiting");
  await box.stop();

  // Back up, and this time the source sends everything.
  bt.whole("/two", two);
  bt.whole("/three", two);
  box = await nixamp(top);
  try {
    await until(async () => (await box.view(a.id)).station.state === "on-air" && (await box.view(b.id)).station.state === "on-air");
    await until(async () => (await box.view(a.id)).status === "ready" && (await box.view(b.id)).status === "ready");
    assert.equal(box.stations.list().length, 2);
    assert.ok(box.channels.flowing(channelOf(a.stationId)) && box.channels.flowing(channelOf(b.stationId)));
    assert.deepEqual((await box.view(a.id)).files.map((file) => file.attempts), [1, 1], "a restart is not a failed try");
  } finally {
    await box.stop();
  }
});

scene("an older draft asked for again with publish is the same station, now public and on; its owner's stop holds until asked again", async (top, bt) => {
  const [one] = songs(top, 1) as [Buffer];
  bt.whole("/one", one);
  const box = await nixamp(top);
  try {
    const { publish: _publish, ...older } = request(bt.base, [["one", one.length]]);
    const draft = (await box.send("POST", BASE, older)).body["handoff"] as View;
    await until(async () => (await box.view(draft.id)).status === "ready");
    const quiet = await box.view(draft.id);
    assert.deepEqual([quiet.station.state, quiet.station.public, quiet.station.page], ["stopped", false, ""]);
    assert.deepEqual(await box.guide(), [], "a private station is on no list");

    const again = await box.send("POST", BASE, { ...older, publish: true });
    assert.equal(again.status, 200);
    assert.deepEqual([again.body["created"], again.body["handoff"].id, again.body["handoff"].stationId], [false, draft.id, draft.stationId]);
    await until(async () => (await box.view(draft.id)).station.state === "on-air");
    assert.equal((await box.guide()).length, 1);
    assert.deepEqual(box.stations.get(draft.stationId)!.rights!.basis, "undeclared", "no basis is made up");
    const startedAt = box.channels.info(channelOf(draft.stationId))!.startedAt;
    await box.send("POST", BASE, { ...older, publish: true });
    await wait(200);
    assert.equal(box.channels.info(channelOf(draft.stationId))!.startedAt, startedAt, "asked again while on: nothing restarts");

    await box.send("POST", `/api/v1/stations/${draft.stationId}/stop`);
    await wait(300);
    assert.equal((await box.view(draft.id)).station.state, "stopped");
    // Private again forgets it, and "undeclared" does not count as a basis.
    await box.send("POST", `/api/v1/stations/${draft.stationId}/access`, { visibility: "private" });
    assert.deepEqual(await box.guide(), []);
    assert.equal((await box.send("POST", `/api/v1/stations/${draft.stationId}/access`, { visibility: "public" })).body["code"], "rights_required");
    // A basis that is given is kept as given.
    await box.send("POST", BASE, { ...older, publish: true, rights: { basis: "permission", note: "from the band" } });
    await until(async () => (await box.view(draft.id)).station.state === "on-air");
    assert.equal(box.stations.get(draft.stationId)!.rights!.basis, "permission");
    assert.equal((await box.send("POST", BASE, { ...older, publish: true, rights: { basis: "mine" } })).body["code"], "invalid_rights_basis");
  } finally {
    await box.stop();
  }
});

scene("retry works on a published station: all links ran out, new ones put it on the air", async (top, bt) => {
  const [one] = songs(top, 1) as [Buffer];
  bt.routes.set("/one", (response) => { response.writeHead(410); response.end(); });
  bt.whole("/fresh", one);
  const box = await nixamp(top);
  try {
    const made = (await box.send("POST", BASE, request(bt.base, [["one", one.length]]))).body["handoff"] as View;
    await until(async () => (await box.view(made.id)).status === "failed");
    const failed = await box.view(made.id);
    assert.equal(failed.files[0]!.state, "expired");
    assert.match(failed.files[0]!.reason!, /new link/);
    assert.equal(failed.station.state, "error");
    assert.match(failed.station.reason!, /none of the files could be copied/);
    const retried = await box.send("POST", `${BASE}/${made.id}/retry`, { files: [{ fileId: "one", url: `${bt.base}/fresh`, expiresAt: Date.now() + 60_000 }] });
    assert.equal(retried.body["handoff"].station.state, "waiting");
    await until(async () => (await box.view(made.id)).station.state === "on-air");
  } finally {
    await box.stop();
  }
});

scene("a server at its limit says so, and the station starts by itself when there is room; nobody listening is still on the air", async (top, bt) => {
  const [one] = songs(top, 1) as [Buffer];
  bt.whole("/one", one);
  let full = true;
  const box = await nixamp(top, { mayStart: () => (full ? "this server runs at most 1 stations at once; stop one first" : "") });
  try {
    const made = (await box.send("POST", BASE, request(bt.base, [["one", one.length]]))).body["handoff"] as View;
    await until(async () => (await box.view(made.id)).station.state === "error");
    assert.match((await box.view(made.id)).station.reason!, /at most 1 stations/);
    full = false;
    await until(async () => (await box.view(made.id)).station.state === "on-air");
    box.runner.sleep(made.stationId);
    const asleep = (await box.view(made.id)).station;
    assert.deepEqual([asleep.state, asleep.sleeping], ["on-air", true]);
  } finally {
    await box.stop();
  }
});

test("waits between tries double, up to a minute", () => {
  assert.deepEqual([1, 2, 3, 6, 40].map(backoffMs), [2_000, 4_000, 8_000, 60_000, 60_000]);
});

scene("a 503 or a dropped connection is waited out for ten minutes; a plain no is three tries", async (top, bt) => {
  let now = 1_000_000;
  const body = Buffer.alloc(500, 7);
  bt.routes.set("/busy", (response) => { response.writeHead(503); response.end(); });
  bt.routes.set("/drops", (response, hit) => {
    if (hit < 6) { response.writeHead(200, { "content-length": body.length }); response.write(body.subarray(0, 100)); setTimeout(() => response.destroy(), 10); return; }
    response.writeHead(200, { "content-length": body.length }); response.end(body);
  });
  const probe = async () => ({ state: "ready", error: "", duration: 3, codec: "mp3", bitrate: 1, sampleRate: 1, channels: 1, video: false, hasArt: false, tags: {} }) as const;
  const box = await nixamp(top, { now: () => now, backoff: () => 0, probe, mayStart: () => "not in this test" });
  try {
    const made = (await box.send("POST", BASE, request(bt.base, [["busy", 500], ["drops", 500], ["missing", 500]], { files: request(bt.base, [["busy", 500], ["drops", 500], ["missing", 500]]).files.map((one) => ({ ...one, expiresAt: 0 })) }))).body["handoff"] as View;
    const file = async (id: string) => (await box.view(made.id)).files.find((one) => one.fileId === id)!;
    await until(async () => (await file("drops")).state === "ready" && (await file("missing")).state === "failed");
    assert.equal(bt.hits.get("/missing"), 3);
    assert.equal(bt.hits.get("/drops"), 6, "more than three dropped connections did not fail it");
    now += 9 * 60_000;
    const before = bt.hits.get("/busy")!;
    await until(() => bt.hits.get("/busy")! > before + 3);
    assert.notEqual((await file("busy")).state, "failed", "nine minutes in it is still being tried");
    now += 61_000;
    await until(async () => (await file("busy")).state === "failed");
    assert.equal((await file("busy")).reason, "HTTP 503");
  } finally {
    await box.stop();
  }
}, false);

scene("a handoff deleted while a file is arriving leaves nothing behind", async (top, bt) => {
  bt.held("/one", Buffer.alloc(4000, 1));
  const box = await nixamp(top);
  try {
    const made = (await box.send("POST", BASE, request(bt.base, [["one", 4000]]))).body["handoff"] as View;
    await until(async () => (await box.view(made.id)).bytes.done > 0);
    await box.send("DELETE", `${BASE}/${made.id}`);
    await wait(200);
    assert.equal(existsSync(join(top, "imports", made.id)), false);
    assert.deepEqual(box.stations.list(), []);
  } finally {
    await box.stop();
  }
}, false);

scene("/radio on the server's own address sends listeners to nixamp.com/music; the owner, streams, keys, frames and other names stay", async (top) => {
  const box = await nixamp(top, { owner: true });
  try {
    const file = join(top, "x.mp3");
    const open = box.stations.create({ name: "Garage Tapes" }, [file], "owner");
    box.stations.setAccess(open.id, { visibility: "public", listed: true, rights: { basis: "owned" } }, "owner");
    const tv = box.stations.create({ name: "Film Club", video: true }, [file], "owner");
    box.stations.setAccess(tv.id, { visibility: "public", listed: true, rights: { basis: "owned" } }, "owner");
    const hidden = box.stations.create({ name: "Hidden" }, [file], "owner");
    const get = async (path: string, headers: Record<string, string> = {}) => {
      const answer = await fetch(`${box.base}${path}`, { redirect: "manual", headers: { "x-forwarded-host": "home.example.com:4321", ...headers } });
      await answer.body?.cancel();
      return answer.status === 302 ? answer.headers.get("location") : answer.status;
    };
    const page = `https://nixamp.com/music/station/${serverId(PUBLIC)}/${open.id}`;
    // Listeners, by name, by id, by the bare page; a viewer's cookie is a listener too.
    assert.equal(await get("/radio"), "https://nixamp.com/music");
    assert.equal(await get("/radio/"), "https://nixamp.com/music");
    assert.equal(await get("/radio/garage-tapes"), page);
    assert.equal(await get(`/radio/${open.id}`), page);
    assert.equal(await get("/radio", { cookie: "nixamp_key=lst" }), "https://nixamp.com/music");
    // An old link to something gone, or private: the same answer, which names neither.
    assert.equal(await get("/radio/long-gone"), "https://nixamp.com/music");
    assert.equal(await get(`/radio/${hidden.id}`), "https://nixamp.com/music");
    // The owner: by key, by session.
    assert.equal(await get("/radio", { "x-nixamp-key": "ctl" }), 200);
    assert.equal(await get("/radio", { cookie: "nixamp_session=owner-session" }), 200);
    // Sound, calls, view links, frames, and pages with no place on /music.
    assert.equal(await get("/radio/garage-tapes/state"), 200);
    assert.equal(await get("/radio/garage-tapes/stream"), 503, "answered here (it is off), never redirected");
    assert.equal(await get("/api/v1/stations/guide"), 200);
    assert.equal(await get("/view/lst"), "/");
    assert.equal(await get("/radio?k=lst"), 200);
    assert.equal(await get("/radio/garage-tapes", { "sec-fetch-dest": "iframe" }), 200);
    assert.equal(await get("/radio/film-club"), 200, "TV has a picture /music would not show");
    assert.equal(await get("/radio/artist/nobody"), 404);
    // Another name for this machine (live.streaming) is a site of its own; so is nixamp.com.
    assert.equal(await get("/radio", { "x-forwarded-host": "live.streaming" }), 200);
    assert.notEqual(await get("/radio", { "x-forwarded-host": "nixamp.com" }), "https://nixamp.com/music");
  } finally {
    await box.stop();
  }
  // nixamp.com cannot reach this server: its own page is all there is.
  const alone = await nixamp(top, { pages: false });
  try {
    const answer = await fetch(`${alone.base}/radio`, { redirect: "manual", headers: { "x-forwarded-host": "home.example.com" } });
    await answer.body?.cancel();
    assert.equal(answer.status, 200);
  } finally {
    await alone.stop();
  }
}, false);

scene("nixamp.com/music: a broadcast station has a page and plays through nixamp.com, a private one is nowhere, and neither names the server", async (top, bt) => {
  const [one] = songs(top, 1) as [Buffer];
  bt.whole("/one", one);
  const box = await nixamp(top);
  // nixamp.com's side: the server is at PUBLIC, which here is the box.
  const through = ((url: string, init?: RequestInit) => fetch(String(url).replace(PUBLIC, box.base), init)) as typeof fetch;
  let clock = 0;
  const hub = new MusicHub({ peers: () => [PUBLIC], fetcher: through, now: () => clock });
  const engine = { snapshot: () => emptySnapshot(), command: () => undefined, subscribe: () => () => undefined, trackPath: () => undefined } as unknown as Engine;
  const shell = mkdtempSync(join(tmpdir(), "nixamp-shell-"));
  execFileSync("cp", ["web/music.html", join(shell, "music.html")]);
  const site = createServer(engine, { web: shell, media: false, version: "test", key: null, music: { hub, released: async () => ({ status: 404, body: {} }) } });
  await new Promise<void>((done) => site.listen(0, "127.0.0.1", done));
  const at = `http://127.0.0.1:${(site.address() as AddressInfo).port}`;
  try {
    const secret = box.stations.create({ name: "Secret Demos" }, [join(top, "tone-0.mp3")], "owner");
    const made = (await box.send("POST", BASE, request(bt.base, [["one", one.length]]))).body["handoff"] as View;
    await until(async () => (await box.view(made.id)).station.state === "on-air");
    const token = box.stations.get(made.stationId)!.listenToken;
    const clean = (text: string, what: string) => { for (const no of [PUBLIC, "home.example.com", token, encodeURIComponent(token), "Secret Demos", secret.id]) assert.ok(!text.includes(no), `${what} says ${no}`); };

    const text = await (await fetch(`${at}/api/v1/music`)).text();
    clean(text, "the catalogue");
    const catalogue = JSON.parse(text) as { stations: unknown[]; members: Array<Record<string, unknown>> };
    assert.deepEqual(catalogue.stations, []);
    assert.deepEqual(catalogue.members.map((each) => [each["name"], each["artist"], each["page"], each["token"]]), [["Late Night", "The Tones", new URL(made.station.page).pathname, ""]]);

    // The page the handoff names opens that station; the home page links to it.
    const page = await fetch(`${at}${new URL(made.station.page).pathname}`);
    const html = await page.text();
    assert.equal(page.status, 200);
    assert.match(html, /<h1>Late Night<\/h1>/);
    assert.match(html, /<title>Late Night · The Tones · nixamp music<\/title>/);
    clean(html, "the page");
    const home = await (await fetch(`${at}/music`)).text();
    clean(home, "the front page");

    // Sound, and everything said about it, through nixamp.com.
    const listen = `${at}/api/v1/music/station/${serverId(PUBLIC)}/${made.stationId}`;
    for (const what of ["", "/state", "/now", "/listen.m3u"]) {
      const answer = await fetch(`${listen}${what}`);
      assert.equal(answer.status, 200, what);
      clean(await answer.text(), what || "the station");
    }
    const stop = new AbortController();
    const stream = await fetch(`${listen}/stream`, { signal: stop.signal });
    assert.equal(stream.headers.get("content-type"), "audio/mpeg");
    const reader = stream.body!.getReader();
    let heard = 0;
    while (heard < 8_000) heard += (await reader.read()).value!.length;
    assert.equal((await fetch(`${listen}/stream`, { method: "POST" })).status, 405);

    // Private stations are not there to be found, whatever is asked.
    for (const path of [`/music/station/${serverId(PUBLIC)}/${secret.id}`, `/api/v1/music/station/${serverId(PUBLIC)}/${secret.id}`, `/api/v1/music/station/${serverId(PUBLIC)}/${secret.id}/stream`]) {
      const answer = await fetch(`${at}${path}`);
      assert.equal(answer.status, 404, path);
      clean((await answer.text()).replaceAll(path, ""), path);
    }
    // Made private, it is gone from here too, and whoever was listening is let go.
    await box.send("POST", `/api/v1/stations/${made.stationId}/access`, { visibility: "private" });
    clock += 61_000;
    assert.deepEqual((await (await fetch(`${at}/api/v1/music`)).json() as { members: unknown[] }).members, []);
    assert.equal((await fetch(listen)).status, 404);
    await until(async () => { try { return (await reader.read()).done; } catch { return true; } });
    stop.abort();
  } finally {
    site.closeAllConnections();
    await new Promise<void>((done) => site.close(() => done()));
    rmSync(shell, { recursive: true, force: true });
    await box.stop();
  }
});
