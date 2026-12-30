import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

process.env.PROFULLSTACK_FOOTER_OFFLINE = "1";
const { withUniversalFooter } = await import("../src/universal-footer.ts");
const { bundledTemplate } = await import("@profullstack/footer");

const versions = (page: string) => [...page.matchAll(/data-pfs-footer="([^"]+)"/g)].map((m) => m[1]);

test("the app shell's baked footer is replaced by the current one, inside its embed wrapper", () => {
  const shell = readFileSync(new URL("../web/index.html", import.meta.url), "utf8").replace(/data-pfs-footer="[^"]+"/, 'data-pfs-footer="0.8.0"');
  expect(versions(shell)).toEqual(["0.8.0"]);
  const page = withUniversalFooter(shell);
  expect(versions(page)).toEqual([bundledTemplate.version]);
  expect(page).toContain("<div data-profullstack-footer ");
  expect(page).toContain("/src/embed.js");
  expect(page).toContain("rssamplifier.com/ring/profullstack");
  expect(page.trimEnd().endsWith("</html>")).toBe(true);
});

test("a page without a footer gets one before </body>, once", () => {
  const page = withUniversalFooter("<html><body><p>hi</p></body></html>");
  expect(versions(page)).toEqual([bundledTemplate.version]);
  expect(versions(withUniversalFooter(page))).toHaveLength(1);
  expect(page.endsWith("</body></html>")).toBe(true);
});
