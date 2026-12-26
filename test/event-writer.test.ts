import { test } from "node:test";
import assert from "node:assert/strict";
import { EventWriter, EventWriterError } from "../src/event-writer.ts";
import { createServer, EmptyEngine } from "../src/server.ts";
import type { Accounts } from "../src/accounts.ts";
import type { LiveEvents } from "../src/live-events.ts";

const input = {title: "Pair programming", description: "Learn with my agent fleet", topic: "Coding"};
const draft = {title: "Pair Programming with an Agent Fleet", description: "Learn how to manage software projects with a fleet of agents.", topic: "Software development"};
const errorStatus = (status: number) => (error: unknown) => error instanceof EventWriterError && error.status === status;

function c0mputeFetch(answers: string[], seen: string[] = []): typeof fetch {
  return (async (url: string | URL | Request) => {
    const href = String(url);
    seen.push(href);
    if (href.endsWith("/api/chat")) return Response.json({jobId: "j1", source: "p2p", model: "m"});
    if (href.includes("/api/chat/stream/")) {
      const text = answers.shift() ?? "";
      return new Response(`event: done\ndata: ${JSON.stringify({text})}\n\n`);
    }
    return new Response("{}", {status: 500});
  }) as typeof fetch;
}

const good = (times = 1): string[] => Array.from({length: times}, () => JSON.stringify(draft));

test("the writer asks c0mpute only, sends only form context, and reads a wrapped answer", async () => {
  const seen: string[] = [], bodies: string[] = [];
  const inner = c0mputeFetch([`<think>{"title": "x"}</think>Here it is: ${JSON.stringify(draft)}`], seen);
  const writer = new EventWriter({c0mputeKey: "k", fetch: (async (url: string, init?: RequestInit) => { bodies.push(String(init?.body ?? "")); return inner(url, init); }) as typeof fetch});
  assert.deepEqual(await writer.draft("host", {...input, timezone: "America/Los_Angeles", secret: "private", broadcastUrl: "https://private.example"}), {provider: "c0mpute", draft});
  assert.ok(seen.every(url => url.startsWith("https://infernetprotocol.com/")));
  assert.match(bodies[0]!, /America\/Los_Angeles/);
  assert.doesNotMatch(bodies.join(""), /private/);
});

test("an unusable answer or a network that is down is a clear failure, never a paid model", async () => {
  await assert.rejects(new EventWriter({c0mputeKey: "k", fetch: c0mputeFetch(["no json", "still no json"])}).draft("host", input), errorStatus(503));
  const hosts: string[] = [];
  const down = new EventWriter({c0mputeKey: "k", fetch: (async (url: string) => { hosts.push(new URL(url).host); return new Response("{}", {status: 503}); }) as typeof fetch});
  await assert.rejects(down.draft("host", input), errorStatus(503));
  assert.deepEqual([...new Set(hosts)], ["infernetprotocol.com"]);
});

test("invalid inputs cannot invoke a provider and provider errors do not leak", async () => {
  let calls = 0;
  const writer = new EventWriter({c0mputeKey: "k", fetch: async () => { calls++; return new Response("sk-secret sensitive details", {status: 500}); }});
  for (const value of [{}, {title: "x".repeat(161)}, {title: 12}, []]) await assert.rejects(writer.draft("host", value));
  await assert.rejects(writer.draft("", input), errorStatus(401));
  assert.equal(calls, 0);
  await assert.rejects(writer.draft("host", input), error => errorStatus(503)(error) && !String(error).includes("sk-secret"));
});

test("draft requests are bounded per account and missing providers fail clearly", async () => {
  await assert.rejects(new EventWriter({}).draft("host", input), errorStatus(503));
  const writer = new EventWriter({c0mputeKey: "k", fetch: c0mputeFetch(good(7))});
  for (let n = 0; n < 6; n++) await writer.draft("host", input);
  await assert.rejects(writer.draft("host", input), error => errorStatus(429)(error) && (error as EventWriterError).retryAfter! > 0);
  assert.equal((await writer.draft("other-host", input)).provider, "c0mpute");
});

test("cancellation stops the draft and releases account concurrency", async () => {
  let calls = 0;
  const again = c0mputeFetch(good());
  let started!: () => void;
  const ready = new Promise<void>(resolve => { started = resolve; });
  const writer = new EventWriter({c0mputeKey: "k", fetch: async (url, init) => {
    calls++;
    if (calls > 1) return again(url, init);
    started();
    return await new Promise<Response>((_, reject) => init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason), {once: true}));
  }});
  const controller = new AbortController();
  const pending = writer.draft("host", input, controller.signal);
  await ready;
  await assert.rejects(writer.draft("host", input), errorStatus(429));
  controller.abort();
  await assert.rejects(pending, errorStatus(499));
  assert.equal(calls, 1);
  await writer.draft("host", input);
  assert.equal(calls, 3);
});

test("HTTP writer requires sign-in, validates input, and cannot mutate events", async () => {
  let calls = 0;
  const answer = c0mputeFetch(good());
  const writer = new EventWriter({c0mputeKey: "k", fetch: (async (url: string, init?: RequestInit) => { calls++; return answer(url, init); }) as typeof fetch});
  const server = createServer(new EmptyEngine(), {
    web: null, media: false, version: "test", load: async () => [],
    accounts: {whoIs: async (token: string) => token === "host" ? {id: "host", email: "test@example.com"} : null} as Accounts,
    events: new Proxy({}, {get: () => { throw new Error("Writer must never access the event store"); }}) as LiveEvents,
    eventWriter: writer,
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  const url = `http://127.0.0.1:${(server.address() as {port: number}).port}/api/v1/events/ai-draft`;
  const post = (value: unknown, token = "host") => fetch(url, {method: "POST", headers: {authorization: `Bearer ${token}`, "content-type": "application/json"}, body: JSON.stringify(value)});
  try {
    assert.equal((await post(input, "anonymous")).status, 401);
    assert.equal((await fetch(url)).status, 405);
    assert.equal((await post({})).status, 422);
    assert.equal((await post({description: "a".repeat(13000)})).status, 413);
    assert.equal(calls, 0);
    const response = await post(input);
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), {draft, provider: "c0mpute"});
    assert.equal(calls, 2);
  } finally {
    server.closeAllConnections();
    await new Promise<void>(resolve => server.close(() => resolve()));
  }
});

