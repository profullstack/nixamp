import assert from "node:assert/strict";
import { createServer as createHttp } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { Directory } from "../src/directory.ts";
import { Publisher } from "../src/publish.ts";
import { knock, Reach, RECHECK_MS, RETRY_MS } from "../src/reach.ts";
import { createServer } from "../src/server.ts";
import type { Engine } from "../src/engine.ts";

const URL_A = "https://a.example:4321/view/secret-key";

function reach(answers: boolean[]) {
  const asked: string[] = [];
  let now = 1_000_000;
  const one = new Reach({
    now: () => now,
    knock: async (url) => {
      asked.push(url.origin);
      return answers.length > 1 ? answers.shift()! : answers[0]!;
    },
  });
  return { one, asked, wait: (ms: number) => { now += ms; } };
}
const settle = (): Promise<void> => new Promise((done) => setTimeout(done, 5));

test("a server that answers is listed, and asked again only now and then", async () => {
  const { one, asked, wait } = reach([true]);
  assert.equal(await one.listable(URL_A), true);
  wait(RECHECK_MS - 1);
  assert.equal(await one.listable(URL_A), true);
  assert.equal(asked.length, 1);
  wait(1);
  await one.listable(URL_A);
  assert.equal(asked.length, 2);
  assert.ok(!asked.join().includes("secret-key"));
});

test("a server that never answered is not listed, and is once it does", async () => {
  const { one, wait } = reach([false, true]);
  assert.equal(await one.listable(URL_A), false);
  assert.equal(await one.listable(URL_A), false);
  wait(RETRY_MS);
  assert.equal(await one.listable(URL_A), true);
});

test("a listed server survives one miss and goes on the second", async () => {
  const { one, wait } = reach([true, false, false]);
  assert.equal(await one.listable(URL_A), true);
  wait(RECHECK_MS);
  assert.equal(await one.listable(URL_A), true);
  await settle();
  assert.equal(await one.listable(URL_A), true, "one miss");
  wait(RETRY_MS);
  await one.listable(URL_A);
  await settle();
  assert.equal(await one.listable(URL_A), false, "two misses");
});

test("it never connects to a private address or a name that does not resolve", async () => {
  let hits = 0;
  const inside = createHttp((_request, response) => { hits += 1; response.end(); });
  await new Promise<void>((done) => inside.listen(0, "127.0.0.1", done));
  const { port } = inside.address() as AddressInfo;
  try {
    for (const host of ["127.0.0.1", "localhost", "[::1]"]) assert.equal(await knock(new URL(`http://${host}:${port}/`)), false);
    assert.equal(await knock(new URL("https://nothing-here.invalid/")), false);
    assert.equal(hits, 0);
  } finally {
    inside.close();
  }
});

test("the directory refuses an address nobody can open, and tells the publisher why once", async () => {
  const directory = new Directory();
  let open = false;
  const server = createServer({ on: () => {}, off: () => {} } as unknown as Engine, {
    web: null,
    media: false,
    version: "test",
    directory,
    reach: { listable: async () => open },
    accounts: { whoIs: async () => ({ id: "me", email: "me@example.com" }) } as unknown as Parameters<typeof createServer>[1]["accounts"],
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const { port } = server.address() as AddressInfo;
  const said: string[] = [];
  const publisher = new Publisher({
    directory: `http://127.0.0.1:${port}`,
    token: "t",
    name: "home box",
    url: URL_A,
    tracks: () => 0,
    nowPlaying: () => "",
    onUnreachable: (reason) => said.push(reason),
  });
  try {
    assert.equal(await publisher.announce(), null);
    assert.equal(await publisher.announce(), null);
    assert.equal(directory.list().length, 0);
    assert.equal(said.length, 1);
    assert.match(said[0]!, /could not open that address/);
    open = true;
    assert.equal((await publisher.announce())?.name, "home box");
    assert.equal(directory.list().length, 1);
  } finally {
    await publisher.stop();
    await new Promise<void>((done) => server.close(() => done()));
  }
});
