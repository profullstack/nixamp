/**
 * How an agent, a store or a person finds every way into nixamp from nixamp.com
 * alone: /llms.txt names the MCP servers, the API and the desktop downloads;
 * /openapi.json describes the API; /api/v1/health says it is up; /download is
 * the desktop app, and /download/<target> sends the browser straight to that
 * installer on the latest release.
 *
 * Only nixamp.com answers these (the server where accounts live). A home
 * server is somebody's own machine and has no business advertising itself.
 */
import type { IncomingMessage, ServerResponse } from "node:http";

export const RELEASES = "https://github.com/profullstack/nixamp/releases";

/** Each installer release.yml builds, by the address /download/<target> gives it. */
export const DESKTOP_TARGETS: ReadonlyArray<{ target: string; label: string; suffix: string }> = [
  { target: "mac-arm64", label: "macOS (Apple silicon)", suffix: "-mac-arm64.dmg" },
  { target: "mac-x64", label: "macOS (Intel)", suffix: "-mac-x64.dmg" },
  { target: "win-x64", label: "Windows (x64)", suffix: "-win-x64.exe" },
  { target: "win-arm64", label: "Windows (ARM)", suffix: "-win-arm64.exe" },
  { target: "linux-x64", label: "Linux AppImage (x86_64)", suffix: "-linux-x86_64.AppImage" },
  { target: "linux-arm64", label: "Linux AppImage (arm64)", suffix: "-linux-arm64.AppImage" },
  { target: "deb-amd64", label: "Debian/Ubuntu .deb (amd64)", suffix: "-linux-amd64.deb" },
  { target: "deb-arm64", label: "Debian/Ubuntu .deb (arm64)", suffix: "-linux-arm64.deb" },
];

export const DISCOVERY_PATHS = new Set(["/.well-known/x402", "/.well-known/x402.json", "/llms.txt", "/openapi.json", "/api/v1/health", "/download", "/robots.txt", "/sitemap.xml", "/sitemaps/static.xml"]);
export const isDiscoveryPath = (path: string): boolean => DISCOVERY_PATHS.has(path) || /^\/download\/[a-z0-9-]{1,20}$/.test(path);

export interface ReleaseAsset { name: string; browser_download_url: string }
export interface Release { tag_name: string; assets: ReleaseAsset[] }

/** nixamp.com's public pages, the ones a crawler should find without a key. */
export const SITEMAP_PAGES: ReadonlyArray<{ path: string; changefreq: string; priority: string }> = [
  { path: "/", changefreq: "weekly", priority: "1.0" },
  { path: "/music", changefreq: "daily", priority: "0.9" },
  { path: "/radio", changefreq: "daily", priority: "0.8" },
  { path: "/guide", changefreq: "hourly", priority: "0.8" },
  { path: "/vod", changefreq: "daily", priority: "0.6" },
  { path: "/download", changefreq: "weekly", priority: "0.7" },
  { path: "/directory", changefreq: "daily", priority: "0.6" },
];

export function robotsTxt(site: string): string {
  return `User-agent: *
Allow: /
Disallow: /api/
Disallow: /mcp
Disallow: /reset-password
Allow: /api/v1/health

Sitemap: ${site}/sitemap.xml
`;
}

/** The house pattern: a sitemap index at /sitemap.xml, chunks under /sitemaps/. */
export function sitemapIndex(site: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<sitemapindex xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
  <sitemap><loc>${site}/sitemaps/static.xml</loc></sitemap>
</sitemapindex>
`;
}

export function staticSitemap(site: string): string {
  const urls = SITEMAP_PAGES.map((one) => `  <url><loc>${site}${one.path}</loc><changefreq>${one.changefreq}</changefreq><priority>${one.priority}</priority></url>`).join("\n");
  return `<?xml version="1.0" encoding="UTF-8"?>
<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">
${urls}
</urlset>
`;
}

/** The installer for `target` among a release's files, or null when that build is missing. */
export function desktopAsset(release: Release | null, target: string): string | null {
  const spec = DESKTOP_TARGETS.find((one) => one.target === target);
  if (!spec || !release) return null;
  return release.assets.find((asset) => asset.name.startsWith("nixamp-") && asset.name.endsWith(spec.suffix))?.browser_download_url ?? null;
}

/** How far back a desktop build is looked for: pages of ten releases. */
const RELEASE_PAGES = 3;

const newestFirst = (a: string, b: string): number => {
  const [x, y] = [a, b].map((tag) => tag.slice(1).split(".").map(Number)) as [number[], number[]];
  return y[0]! - x[0]! || y[1]! - x[1]! || y[2]! - x[2]!;
};

/**
 * The desktop installers to hand out: for each platform, the one on the newest
 * release that really has it. A release can be the CLI's alone (0.83.0 was),
 * and a link made from its version would be a 404. `tag_name` is the newest
 * release any of them came from.
 *
 * Read from where github.com/.../releases/latest redirects, a HEAD for each
 * file and, only when one is missing, the releases feed; asked at most every
 * ten minutes. Not the REST API: its 60 an hour unauthenticated are shared by
 * every site on the box, and ran out. A failed ask keeps the last answer; with
 * none, the downloads fall back to the releases page.
 */
export function latestRelease(fetcher: typeof fetch = fetch, now: () => number = Date.now): () => Promise<Release | null> {
  let kept: { at: number; release: Release | null } = { at: -Infinity, release: null };
  let asking: Promise<Release | null> | null = null;
  const ask = (url: string, method: "HEAD" | "GET"): Promise<Response> =>
    fetcher(url, { method, redirect: "manual", headers: { "user-agent": "nixamp.com" }, signal: AbortSignal.timeout(8_000) });
  const look = async (): Promise<Release> => {
    const response = await ask(`${RELEASES}/latest`, "HEAD");
    const latest = /\/releases\/tag\/(v\d+\.\d+\.\d+)$/.exec(response.headers.get("location") ?? "")?.[1];
    if (!latest) throw new Error(`no release tag (HTTP ${response.status})`);
    const found = new Map<string, ReleaseAsset>();
    let newest = "";
    const search = async (tag: string): Promise<boolean> => {
      await Promise.all(DESKTOP_TARGETS.filter((one) => !found.has(one.target)).map(async (one) => {
        const name = `nixamp-${tag.slice(1)}${one.suffix}`;
        const url = `${RELEASES}/download/${tag}/${name}`;
        // A file that is there redirects to where it is stored.
        const { status } = await ask(url, "HEAD");
        if (status === 200 || (status >= 300 && status < 400)) found.set(one.target, { name, browser_download_url: url });
        else if (status !== 404) throw new Error(`HTTP ${status} for ${name}`);
      }));
      if (!newest && found.size > 0) newest = tag;
      return found.size === DESKTOP_TARGETS.length;
    };
    const release = (): Release => ({ tag_name: newest || latest, assets: DESKTOP_TARGETS.map((one) => found.get(one.target)).filter((one): one is ReleaseAsset => one !== undefined) });
    if (await search(latest)) return release();
    let after = "";
    for (let page = 0; page < RELEASE_PAGES; page++) {
      const feed = await (await ask(`${RELEASES}.atom${after ? `?after=${after}` : ""}`, "GET")).text();
      const tags = [...new Set([...feed.matchAll(/\/releases\/tag\/(v\d+\.\d+\.\d+)"/g)].map((one) => one[1]!))].sort(newestFirst);
      if (tags.length === 0) break;
      for (const tag of tags) if (tag !== latest && newestFirst(tag, latest) > 0 && await search(tag)) return release();
      after = tags[tags.length - 1]!;
    }
    return release();
  };
  return async () => {
    if (now() - kept.at < 10 * 60_000) return kept.release;
    asking ??= look().catch(() => kept.release).then((release) => {
      kept = { at: now(), release };
      asking = null;
      return release;
    });
    return asking;
  };
}

/**
 * /.well-known/x402: what a machine buyer can pay for here, by convention
 * (`version` + `resources`, the shape x402 directories crawl). The crawl day
 * pass is the one fixed resource; a ticketed live show sells at its own
 * /live/<slug>/tickets, so those are described rather than listed. An unpaid
 * request to any resource answers 402 with the offer, which is the real price.
 */
export function x402Document(site: string): Record<string, unknown> {
  return {
    version: 1,
    name: "nixamp",
    description: "Open source live radio, TV and film. Machine buyers pay over x402 v2 (USDC on Base, Polygon or Ethereum).",
    resources: [`${site}/crawl`],
    items: [
      { resource: `${site}/crawl`, method: "GET", description: "Crawl day pass: 24 hours of crawl access to nixamp.com for $1. People, verified search crawlers and AI chat fetchers are never charged." },
      { resource: `${site}/live/{slug}/tickets`, method: "GET", description: "A ticket to a ticketed live show; the show's price and minutes come back in the 402." },
    ],
    mcp: {
      public: `${site}/mcp/public`,
      authenticated: `${site}/mcp`,
      note: "/mcp/public answers initialize with no account. /mcp answers 401 with a WWW-Authenticate pointing at the OAuth resource metadata, by design: that is how an MCP client learns to sign in.",
    },
    oauth: `${site}/.well-known/oauth-protected-resource`,
    llms: `${site}/llms.txt`,
    openapi: `${site}/openapi.json`,
  };
}

export function llmsTxt(site: string): string {
  const desktop = DESKTOP_TARGETS.map((one) => `- ${one.label}: ${site}/download/${one.target}`).join("\n");
  return `# nixamp

> Broadcast live radio, television and film from your own machine. Open source streaming you run yourself: a terminal player, a web app (PWA) and a desktop app on one engine. Listen free, go live in one command, monetize with x402.

## Web app (PWA)
- ${site}/ : the player and remote, installable
- ${site}/music : AI music, live and on demand, installable on its own
- ${site}/night : Movie Night, a shared queue, weekly pick, ratings and numbers for 2-8 friends (CLI: nixamp night; MCP: night_* tools)

## CLI
- Install: curl -fsSL ${site}/install.sh | sh
- Windows: irm ${site}/install.ps1 | iex
- npm: npx -y nixamp

## MCP
- Public, no account (stations, what is on, share a track): ${site}/mcp/public
- Signed in (watch parties, rooms, transcripts, music, your stations): ${site}/mcp , a nixamp token as the bearer (\`nixamp token create\`) or OAuth
- Local over stdio: npx -y nixamp mcp

## x402
- What a machine can pay for: ${site}/.well-known/x402
- Crawl day pass ($1, 24 h): ${site}/crawl

## API
- OpenAPI: ${site}/openapi.json
- Base: ${site}/api/v1
- GET /api/v1/health
- GET /api/v1/music : the AI label's catalogue, every genre station, artist and album
- GET /api/v1/stations : public stations
- GET /api/v1/guide/rooms : live rooms
- GET /api/v1/guide/vods : films and shows on demand
- GET /api/directory : every nixamp server that is broadcasting
- GET /api/v1/auth/me : who the bearer token is
- GET /api/v1/night/cinemas : your movie night groups; GET /api/v1/night/cinemas/{id} : one, every tab (signed in)
- POST /api/v1/auth/device/code : sign a CLI or agent in from a browser

## Desktop app
Downloads: ${site}/download
${desktop}
Every release: ${RELEASES}
`;
}

const ok = { description: "OK", content: { "application/json": { schema: { type: "object" } } } };
const signedIn = { description: "Not signed in", content: { "application/json": { schema: { $ref: "#/components/schemas/Error" } } } };
const route = (summary: string, tags: string[], auth = false) => ({
  summary,
  tags,
  ...(auth ? { security: [{ bearer: [] }], responses: { 200: ok, 401: signedIn } } : { responses: { 200: ok } }),
});

/** The API as OpenAPI 3.1: what an agent can call on nixamp.com, and which calls want a token. */
export function openapiDocument(site: string, version: string): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: {
      title: "nixamp",
      version,
      description: "Live radio, television and film from your own machine. Public routes answer anybody; the rest want a nixamp token as the bearer (`nixamp token create`).",
      license: { name: "MIT", identifier: "MIT" },
    },
    servers: [{ url: site }],
    externalDocs: { description: "llms.txt: MCP, CLI, desktop and API in one place", url: `${site}/llms.txt` },
    components: {
      securitySchemes: { bearer: { type: "http", scheme: "bearer", description: "A nixamp token (`nixamp token create`) or an OAuth access token." } },
      schemas: { Error: { type: "object", properties: { error: { type: "string" } }, required: ["error"] } },
    },
    paths: {
      "/api/v1/health": { get: route("Is nixamp.com up, and which version", ["meta"]) },
      "/api/directory": { get: route("Every nixamp server that is broadcasting", ["stations"]) },
      "/api/v1/stations": { get: route("Public stations", ["stations"]) },
      "/api/v1/guide/rooms": { get: route("Live rooms on the guide", ["stations"]) },
      "/api/v1/guide/vods": { get: route("Films and shows on demand", ["stations"]) },
      "/api/v1/opendirs": { get: route("Open directories nixamp has indexed", ["stations"]) },
      "/api/v1/music": { get: route("The AI label's catalogue: genre stations, artists, albums", ["music"]) },
      "/api/v1/auth/providers": { get: route("How you can sign in", ["auth"]) },
      "/api/v1/auth/device/code": { post: route("Start a device sign-in (CLI or agent); a person approves it in a browser", ["auth"]) },
      "/api/v1/auth/device/token": { post: route("Collect the token once the device sign-in is approved", ["auth"]) },
      "/api/v1/auth/me": { get: route("Who the bearer is", ["auth"], true) },
      "/api/v1/auth/tokens": { get: route("Your tokens", ["auth"], true), post: route("Make a token", ["auth"], true) },
      "/api/v1/follows": { get: route("Who you follow", ["social"], true) },
      "/api/v1/favorites": { get: route("Your favourite stations", ["social"], true) },
      "/api/v1/servers": { get: route("Your nixamp servers", ["servers"], true) },
      "/api/v1/night/search": { get: route("Films and shows to queue for movie night (nichedb)", ["night"], true) },
      "/api/v1/night/cinemas": { get: route("Your movie night groups", ["night"], true), post: route("Start a movie night group", ["night"], true) },
      "/api/v1/night/cinemas/{id}": { get: route("A movie night group: tonight, queue, vault, nights, numbers", ["night"], true), patch: route("Change its night or jot a note on the pick", ["night"], true), delete: route("Delete it (owner)", ["night"], true) },
      "/api/v1/night/cinemas/{id}/titles": { post: route("Add a title to the shared queue", ["night"], true) },
      "/api/v1/night/cinemas/{id}/pick": { post: route("Pin a queued title for movie night", ["night"], true) },
      "/api/v1/night/cinemas/{id}/votes": { post: route("Yes or no on a queued title", ["night"], true) },
      "/api/v1/night/cinemas/{id}/nights": { post: route("Log a movie night", ["night"], true) },
      "/api/v1/night/cinemas/{id}/numbers": { get: route("Hours, streaks, genres, ratings, year in review", ["night"], true) },
      "/api/v1/night/join": { post: route("Join a movie night group with its invite code", ["night"], true) },
      "/mcp/public": { post: route("MCP (streamable HTTP, JSON-RPC): the public station tools", ["mcp"]) },
      "/mcp": { post: route("MCP (streamable HTTP, JSON-RPC): every tool, as the bearer", ["mcp"], true) },
    },
  };
}

const escape = (text: string): string => text.replace(/[&<>"']/g, (one) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[one]!);

const STYLE = "body{margin:0;background:#080c09;color:#d8e6da;font:16px/1.5 system-ui,sans-serif}main{max-width:640px;margin:0 auto;padding:32px 16px}h1{font-size:28px;margin:0 0 4px}a{color:#7ee787}ul{padding:0;list-style:none}li{margin:10px 0}li a{display:block;padding:12px 14px;border:1px solid #1f2b22;border-radius:8px;text-decoration:none}li a:hover{border-color:#7ee787}code{background:#111a13;padding:2px 6px;border-radius:4px}.by{color:#8aa08e;margin:0 0 24px}";

export function downloadPage(site: string, release: Release | null): string {
  const tag = release?.tag_name ? ` ${escape(release.tag_name)}` : "";
  const items = DESKTOP_TARGETS.map((one) => `<li><a href="/download/${one.target}">${escape(one.label)}</a></li>`).join("");
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Download the desktop app · nixamp</title><meta name="description" content="nixamp for macOS, Windows and Linux: the player, the radio console and a nixamp server in one app.">
<link rel="canonical" href="${escape(site)}/download"><link rel="icon" href="/favicon.png" type="image/png"><style>${STYLE}</style></head>
<body><main><h1>nixamp for your desktop</h1><p class="by">The player, the radio console and a nixamp server in one app${tag}.</p>
<ul>${items}</ul>
<p>Or in a terminal: <code>curl -fsSL ${escape(site)}/install.sh | sh</code></p>
<p><a href="/">Open the web app</a> · <a href="${RELEASES}">Every release</a> · <a href="/llms.txt">For agents</a></p></main></body></html>`;
}

export interface DiscoveryContext {
  site: string;
  version: string;
  release: () => Promise<Release | null>;
  json: (response: ServerResponse, code: number, body: unknown) => void;
}

function send(response: ServerResponse, code: number, type: string, body: string, method: string, extra: Record<string, string> = {}): void {
  response.writeHead(code, { "content-type": type, "content-length": Buffer.byteLength(body), "cache-control": "public, max-age=300", "access-control-allow-origin": "*", ...extra });
  response.end(method === "HEAD" ? undefined : body);
}

/** Answers a discovery path; false when `path` is not one, so the caller carries on. */
export async function handleDiscovery(request: IncomingMessage, response: ServerResponse, path: string, ctx: DiscoveryContext): Promise<boolean> {
  if (!isDiscoveryPath(path)) return false;
  const method = request.method ?? "GET";
  if (method !== "GET" && method !== "HEAD") {
    response.writeHead(405, { allow: "GET, HEAD" });
    response.end();
    return true;
  }
  const site = ctx.site.replace(/\/+$/, "");
  if (path === "/api/v1/health") {
    ctx.json(response, 200, { ok: true, name: "nixamp", version: ctx.version });
    return true;
  }
  if (path === "/llms.txt") {
    send(response, 200, "text/plain; charset=utf-8", llmsTxt(site), method);
    return true;
  }
  if (path === "/.well-known/x402" || path === "/.well-known/x402.json") {
    send(response, 200, "application/json; charset=utf-8", JSON.stringify(x402Document(site), null, 2), method);
    return true;
  }
  if (path === "/robots.txt") {
    send(response, 200, "text/plain; charset=utf-8", robotsTxt(site), method);
    return true;
  }
  if (path === "/sitemap.xml") {
    send(response, 200, "application/xml; charset=utf-8", sitemapIndex(site), method);
    return true;
  }
  if (path === "/sitemaps/static.xml") {
    send(response, 200, "application/xml; charset=utf-8", staticSitemap(site), method);
    return true;
  }
  if (path === "/openapi.json") {
    send(response, 200, "application/json; charset=utf-8", JSON.stringify(openapiDocument(site, ctx.version), null, 2), method);
    return true;
  }
  if (path === "/download") {
    send(response, 200, "text/html; charset=utf-8", downloadPage(site, await ctx.release()), method, { "content-security-policy": `default-src 'none'; style-src 'unsafe-inline'; img-src 'self'; base-uri 'none'; frame-ancestors 'none'` });
    return true;
  }
  const target = path.slice("/download/".length);
  // For the installers: which version has a desktop build for each platform, one a line.
  if (target === "versions") {
    const release = await ctx.release();
    const lines = DESKTOP_TARGETS.map((one) => [one.target, /\/download\/v(\d+\.\d+\.\d+)\//.exec(desktopAsset(release, one.target) ?? "")?.[1]]).filter(([, version]) => version);
    send(response, 200, "text/plain; charset=utf-8", lines.map((one) => `${one.join(" ")}\n`).join(""), method);
    return true;
  }
  if (!DESKTOP_TARGETS.some((one) => one.target === target)) {
    ctx.json(response, 404, { error: `no such download; one of ${DESKTOP_TARGETS.map((one) => one.target).join(", ")}` });
    return true;
  }
  // Short-lived: the next release moves it.
  response.writeHead(302, { location: desktopAsset(await ctx.release(), target) ?? `${RELEASES}/latest`, "cache-control": "public, max-age=300" });
  response.end();
  return true;
}
