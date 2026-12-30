import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import {
  DESKTOP_TARGETS, RELEASES, desktopAsset, handleDiscovery, isDiscoveryPath, latestRelease, llmsTxt, openapiDocument, x402Document, type Release,
} from "../src/discovery.ts";

const SITE = "https://nixamp.com";
const release: Release = {
  tag_name: "v0.63.3",
  assets: [
    "nixamp-0.63.3-linux-amd64.deb", "nixamp-0.63.3-linux-arm64.AppImage", "nixamp-0.63.3-linux-arm64.deb", "nixamp-0.63.3-linux-x64.tar.gz",
    "nixamp-0.63.3-linux-x86_64.AppImage", "nixamp-0.63.3-mac-arm64.dmg", "nixamp-0.63.3-mac-arm64.zip", "nixamp-0.63.3-mac-x64.dmg",
    "nixamp-0.63.3-win-arm64.exe", "nixamp-0.63.3-win-x64.exe", "nixamp-0.63.3-win-x64.zip", "nixamp-cli-0.63.3.tar.gz",
  ].map((name) => ({ name, browser_download_url: `${RELEASES}/download/v0.63.3/${name}` })),
};

test("every desktop target finds its installer on a real release, and only that one", () => {
  const found = DESKTOP_TARGETS.map((one) => desktopAsset(release, one.target)?.split("/").pop());
  assert.deepEqual(found, [
    "nixamp-0.63.3-mac-arm64.dmg", "nixamp-0.63.3-mac-x64.dmg", "nixamp-0.63.3-win-x64.exe", "nixamp-0.63.3-win-arm64.exe",
    "nixamp-0.63.3-linux-x86_64.AppImage", "nixamp-0.63.3-linux-arm64.AppImage", "nixamp-0.63.3-linux-amd64.deb", "nixamp-0.63.3-linux-arm64.deb",
  ]);
  assert.equal(desktopAsset(release, "beos"), null);
  assert.equal(desktopAsset(null, "mac-arm64"), null);
  assert.equal(desktopAsset({ tag_name: "v1", assets: [] }, "mac-arm64"), null);
});

test("llms.txt names the public MCP, the stdio MCP, the API and a Desktop section a store can read", () => {
  const text = llmsTxt(SITE);
  assert.match(text, /https:\/\/nixamp\.com\/mcp\/public/);
  assert.match(text, /npx -y nixamp mcp/);
  assert.match(text, /https:\/\/nixamp\.com\/openapi\.json/);
  assert.match(text, /^- GET \/api\/v1\/health$/m);
  assert.match(text, /curl -fsSL https:\/\/nixamp\.com\/install\.sh \| sh/);
  // pwamart reads the section under a "Desktop" heading: a Downloads: page, then one line per platform.
  const desktop = text.split(/^## Desktop app$/m)[1]!.split(/^## /m)[0]!;
  assert.match(desktop, /^Downloads: https:\/\/nixamp\.com\/download$/m);
  for (const one of DESKTOP_TARGETS) assert.ok(desktop.includes(`- ${one.label}: ${SITE}/download/${one.target}`), one.target);
});

test("/.well-known/x402 lists the crawl pass as a resource and points at both MCP endpoints (issue #409)", () => {
  const doc = x402Document(SITE) as { version: number; resources: string[]; mcp: { public: string; authenticated: string } };
  assert.equal(doc.version, 1);
  assert.deepEqual(doc.resources, [`${SITE}/crawl`]);
  assert.equal(doc.mcp.public, `${SITE}/mcp/public`);
  assert.equal(doc.mcp.authenticated, `${SITE}/mcp`);
  assert.match(llmsTxt(SITE), /\/\.well-known\/x402$/m);
});

test("the OpenAPI document is 3.1, points at the site, and marks the signed-in routes", () => {
  const doc = openapiDocument(SITE, "9.9.9") as { openapi: string; info: { version: string }; servers: { url: string }[]; paths: Record<string, Record<string, { security?: unknown }>> };
  assert.equal(doc.openapi, "3.1.0");
  assert.equal(doc.info.version, "9.9.9");
  assert.deepEqual(doc.servers, [{ url: SITE }]);
  assert.equal(doc.paths["/api/v1/health"]!["get"]!.security, undefined);
  assert.deepEqual(doc.paths["/api/v1/auth/me"]!["get"]!.security, [{ bearer: [] }]);
  assert.ok(doc.paths["/mcp/public"]!["post"]);
});

test("the latest release is read from github.com's redirect, not the rate-limited API, and a failed ask keeps the last answer", async () => {
  let now = 0;
  let calls = 0;
  let fail = false;
  const asked: string[] = [];
  const fetcher = (async (url: string | URL) => {
    calls += 1;
    asked.push(String(url));
    if (fail) throw new Error("offline");
    if (String(url).includes("/download/")) return new Response(null, { status: 302, headers: { location: "https://objects.example/x" } });
    return new Response(null, { status: 302, headers: { location: "https://github.com/profullstack/nixamp/releases/tag/v0.65.1" } });
  }) as unknown as typeof fetch;
  const latest = latestRelease(fetcher, () => now);
  const first = await latest();
  assert.equal(first?.tag_name, "v0.65.1");
  assert.equal(desktopAsset(first, "mac-arm64"), `${RELEASES}/download/v0.65.1/nixamp-0.65.1-mac-arm64.dmg`);
  assert.equal(desktopAsset(first, "linux-x64"), `${RELEASES}/download/v0.65.1/nixamp-0.65.1-linux-x86_64.AppImage`);
  assert.equal(asked[0], `${RELEASES}/latest`);
  assert.equal(calls, 1 + DESKTOP_TARGETS.length, "one look at each file, and no feed when they are all there");
  assert.ok(!asked.some((one) => one.includes("api.github.com")));
  now = 60_000;
  await latest();
  assert.equal(calls, 1 + DESKTOP_TARGETS.length);
  fail = true;
  now = 11 * 60_000;
  assert.equal((await latest())?.tag_name, "v0.65.1");
  assert.equal(calls, 2 + DESKTOP_TARGETS.length);
});

test("a release without desktop files does not take the downloads with it: each platform gets the newest build there is", async () => {
  const has: Record<string, (suffix: string) => boolean> = {
    "v0.83.0": () => false, "v0.82.1": (suffix) => !suffix.includes("win"), "v0.82.0": () => true, "v0.9.9": () => true,
  };
  const fetcher = (async (url: string | URL) => {
    const at = String(url);
    if (at.endsWith("/latest")) return new Response(null, { status: 302, headers: { location: `${RELEASES}/tag/v0.83.0` } });
    if (at.includes(".atom")) return new Response(["v0.9.9", "v0.83.0", "v0.82.0", "v0.82.1", "nightly"].map((tag) => `<link href="${RELEASES}/tag/${tag}"/>`).join(""));
    const [, tag, name] = /\/download\/(v[^/]+)\/(.+)$/.exec(at)!;
    return new Response(null, { status: has[tag!]!(name!) ? 302 : 404 });
  }) as unknown as typeof fetch;
  const release = await latestRelease(fetcher)();
  assert.equal(release?.tag_name, "v0.82.1");
  assert.equal(desktopAsset(release, "mac-arm64"), `${RELEASES}/download/v0.82.1/nixamp-0.82.1-mac-arm64.dmg`);
  assert.equal(desktopAsset(release, "win-x64"), `${RELEASES}/download/v0.82.0/nixamp-0.82.0-win-x64.exe`);
  assert.equal(release?.assets.length, DESKTOP_TARGETS.length);
});

test("the routes: text, JSON, the download page, a redirect per platform, and nothing else", async () => {
  let known: Release | null = release;
  const server = createServer((request, response) => {
    const path = new URL(request.url ?? "/", "http://x").pathname;
    void handleDiscovery(request, response, path, {
      site: `${SITE}/`, version: "1.2.3", release: async () => known,
      json: (res, code, body) => { res.writeHead(code, { "content-type": "application/json" }); res.end(JSON.stringify(body)); },
    }).then((handled) => { if (!handled) { response.writeHead(418); response.end(); } });
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  try {
    const llms = await fetch(`${base}/llms.txt`);
    assert.match(llms.headers.get("content-type") ?? "", /^text\/plain/);
    assert.match(await llms.text(), /^# nixamp/);

    const robots = await fetch(`${base}/robots.txt`);
    assert.match(robots.headers.get("content-type") ?? "", /^text\/plain/);
    assert.match(await robots.text(), new RegExp(`Sitemap: ${SITE}/sitemap.xml`));
    const index = await fetch(`${base}/sitemap.xml`);
    assert.match(index.headers.get("content-type") ?? "", /^application\/xml/);
    assert.ok((await index.text()).includes(`<sitemapindex`));
    const pages = await (await fetch(`${base}/sitemaps/static.xml`)).text();
    assert.ok(pages.includes(`<loc>${SITE}/</loc>`));
    assert.ok(pages.includes(`<loc>${SITE}/music</loc>`));

    for (const wellKnown of ["/.well-known/x402", "/.well-known/x402.json"]) {
      const x402 = await fetch(`${base}${wellKnown}`);
      assert.equal(x402.status, 200);
      assert.match(x402.headers.get("content-type") ?? "", /^application\/json/);
      assert.equal(x402.headers.get("access-control-allow-origin"), "*");
      assert.deepEqual((await x402.json() as { resources: string[] }).resources, [`${SITE}/crawl`]);
    }

    const spec = await fetch(`${base}/openapi.json`);
    assert.equal((await spec.json() as { info: { version: string } }).info.version, "1.2.3");

    assert.deepEqual(await (await fetch(`${base}/api/v1/health`)).json(), { ok: true, name: "nixamp", version: "1.2.3" });

    const page = await (await fetch(`${base}/download`)).text();
    assert.match(page, /v0\.63\.3/);
    for (const one of DESKTOP_TARGETS) assert.ok(page.includes(`href="/download/${one.target}"`));

    const mac = await fetch(`${base}/download/mac-arm64`, { redirect: "manual" });
    assert.equal(mac.status, 302);
    assert.equal(mac.headers.get("location"), `${RELEASES}/download/v0.63.3/nixamp-0.63.3-mac-arm64.dmg`);

    // What the installers read, one platform a line.
    const versions = await (await fetch(`${base}/download/versions`)).text();
    assert.ok(versions.includes("linux-x64 0.63.3\n") && versions.includes("win-arm64 0.63.3\n"), versions);

    // GitHub unreachable: the releases page, never a dead link.
    known = null;
    assert.equal((await fetch(`${base}/download/win-x64`, { redirect: "manual" })).headers.get("location"), `${RELEASES}/latest`);

    assert.equal((await fetch(`${base}/download/beos`)).status, 404);
    assert.equal((await fetch(`${base}/llms.txt`, { method: "POST" })).status, 405);
    assert.equal((await fetch(`${base}/somewhere-else`)).status, 418);
    assert.equal(isDiscoveryPath("/download/../etc"), false);
  } finally {
    server.close();
  }
});
