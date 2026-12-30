import { footerHtml, footerHtmlSync } from "@profullstack/footer";

const OPTIONS = {
  site: "https://nixamp.com/",
  since: 2026,
  tagline: "MIT License",
  links: [
    { label: "Code", href: "https://github.com/profullstack/nixamp" },
    { label: "r/nixamp", href: "https://www.reddit.com/r/nixamp" },
    { label: "Privacy", href: "/privacy" },
    { label: "Terms", href: "/terms" },
  ],
  builtIndieHref: "https://built.indie.pit.world/for?site=https://nixamp.com/",
  pwamartHref: "https://pwamart.com/for?site=https://nixamp.com/",
};

const REFRESH_MS = 15 * 60 * 1000;
let html = footerHtmlSync(OPTIONS);
let fetchedAt = 0;
let inflight: Promise<void> | null = null;

function refresh(): Promise<void> {
  inflight ??= footerHtml(OPTIONS)
    .then((value) => {
      html = value;
      fetchedAt = Date.now();
    })
    .catch(() => {
      fetchedAt = Date.now() - REFRESH_MS + 60_000;
    })
    .finally(() => {
      inflight = null;
    });
  return inflight;
}

/**
 * The copy baked into web/index.html, inside its embed.js wrapper. It is what a local install shows
 * until the script runs; on nixamp.com it is swapped for the refreshed one, or the app shell would
 * carry whatever version was last baked.
 */
const BAKED = /(<div data-profullstack-footer[^>]*>)\s*<footer class="pfs-footer"[\s\S]*?<\/footer>/;

/** Put the current shared footer on a Nixamp page: over the app shell's baked copy, or before </body>. */
export function withUniversalFooter(page: string): string {
  if (Date.now() - fetchedAt > REFRESH_MS) void refresh();
  if (BAKED.test(page)) return page.replace(BAKED, (_, wrapper: string) => wrapper + html);
  if (page.includes("data-pfs-footer=")) return page;
  const at = page.lastIndexOf("</body>");
  return at < 0 ? page : page.slice(0, at) + html + page.slice(at);
}
