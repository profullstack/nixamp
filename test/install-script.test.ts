/** scripts/install.sh, run for real against a stand-in for GitHub: which version each kind of install gets. */
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const linux = process.platform === "linux" && (process.arch === "x64" || process.arch === "arm64");
const arch = process.arch;
const NODE = execFileSync("node", ["-p", "process.execPath"], { encoding: "utf8" }).trim();

function github(releases: Array<{ version: string; desktop: boolean }>) {
  const top = mkdtempSync(join(tmpdir(), "nixamp-install-"));
  const files = join(top, "files");
  mkdirSync(join(top, "bin"));
  for (const { version, desktop } of releases) {
    const at = join(files, `v${version}`);
    const cli = join(top, `cli-${version}`, "bin");
    mkdirSync(at, { recursive: true });
    mkdirSync(cli, { recursive: true });
    writeFileSync(join(cli, "nixamp.mjs"), `console.log("${version}")`);
    execFileSync("tar", ["-czf", join(at, `nixamp-cli-${version}.tar.gz`), "-C", top, `cli-${version}`]);
    if (!desktop) continue;
    const app = join(top, `app-${version}`, "resources", "cli", "bin");
    mkdirSync(app, { recursive: true });
    // What the app was packed with is not what should run; "Electron" is this node.
    writeFileSync(join(app, "nixamp.mjs"), `console.log("bundled ${version}")`);
    writeFileSync(join(top, `app-${version}`, "nixamp"), `#!/bin/sh\nexec "${NODE}" "$@"\n`, { mode: 0o755 });
    execFileSync("tar", ["-czf", join(at, `nixamp-${version}-linux-${arch}.tar.gz`), "-C", top, `app-${version}`]);
  }
  const names = releases.flatMap(({ version, desktop }) => [`nixamp-cli-${version}.tar.gz`, ...(desktop ? [`nixamp-${version}-linux-${arch}.tar.gz`] : [])].map((name) => ({ version, name })));
  writeFileSync(join(top, "latest.json"), JSON.stringify({ tag_name: `v${releases[0]!.version}` }, null, 2));
  writeFileSync(join(top, "list.json"), JSON.stringify(names.map(({ version, name }) => ({ browser_download_url: `https://github.com/profullstack/nixamp/releases/download/v${version}/${name}` }))));
  // An older nixamp.com has no such page; the API then answers.
  const site = (): void => writeFileSync(join(top, "versions.txt"), `mac-arm64 9.9.9\nlinux-${arch} ${releases.find((one) => one.desktop)!.version}\n`);
  writeFileSync(join(top, "bin", "curl"), `#!/bin/sh
out=""; url=""
while [ $# -gt 0 ]; do case "$1" in -o) out="$2"; shift ;; -*) ;; *) url="$1" ;; esac; shift; done
case "$url" in
  *api.github.com*/releases/latest) file="${top}/latest.json" ;;
  *api.github.com*/releases\\?*) [ -z "$NO_API" ] && file="${top}/list.json" || file="" ;;
  *nixamp.com/download/versions) file="${top}/versions.txt" ;;
  *github.com*/releases/download/*) file="${files}/\${url##*/releases/download/}" ;;
  *) file="" ;;
esac
[ -f "$file" ] || exit 22
if [ -n "$out" ]; then cp "$file" "$out"; else cat "$file"; fi
`);
  chmodSync(join(top, "bin", "curl"), 0o755);
  const home = join(top, "home");
  mkdirSync(home);
  const run = (args: string[], env: Record<string, string> = {}) => {
    const done = spawnSync("sh", ["scripts/install.sh", "--no-firewall", ...args], { encoding: "utf8", env: { PATH: `${join(top, "bin")}:${process.env["PATH"]}`, HOME: home, ...env } });
    const manifest = join(home, ".local", "share", "nixamp", "manifest.json");
    return { code: done.status, said: done.stdout + done.stderr, manifest: existsSync(manifest) ? JSON.parse(readFileSync(manifest, "utf8")) as { version: string; desktop: boolean; method: string } : null };
  };
  const version = () => execFileSync(join(home, ".local", "bin", "nixamp"), { encoding: "utf8" }).trim();
  return { run, home, version, site, remove: () => rmSync(top, { recursive: true, force: true }), lose: (version: string) => rmSync(join(files, `v${version}`, `nixamp-${version}-linux-${arch}.tar.gz`)) };
}

const later = [{ version: "0.83.0", desktop: false }, { version: "0.82.1", desktop: true }, { version: "0.9.0", desktop: true }];

test("a CLI install gets the latest release, whatever it lacks", { skip: !linux }, () => {
  const box = github(later);
  try {
    const { code, manifest, said } = box.run([]);
    assert.equal(code, 0, said);
    assert.deepEqual([manifest?.version, manifest?.desktop], ["0.83.0", false]);
  } finally { box.remove(); }
});

test("a machine with a desktop gets the newest app there is with the latest CLI in it; updating it keeps the app", { skip: !linux }, () => {
  const box = github(later);
  try {
    const fresh = box.run([], { DISPLAY: ":0" });
    assert.equal(fresh.code, 0, fresh.said);
    assert.deepEqual([fresh.manifest?.version, fresh.manifest?.desktop, fresh.manifest?.method], ["0.83.0", true, "linux-app"]);
    assert.match(fresh.said, /desktop app \(0\.82\.1\)/);
    assert.equal(box.version(), "0.83.0", "the CLI in the app is the latest, not the one it was packed with");
    // What `nixamp update` runs for a desktop install (manage.ts), no session needed.
    const updated = box.run(["--desktop"]);
    assert.equal(updated.code, 0, updated.said);
    assert.deepEqual([updated.manifest?.version, updated.manifest?.desktop], ["0.83.0", true]);
    // The build cannot be had: the app that is there stays, and the update says it failed.
    box.lose("0.82.1");
    const lost = box.run(["--desktop"]);
    assert.notEqual(lost.code, 0);
    assert.match(lost.said, /nothing was changed/);
    assert.deepEqual([lost.manifest?.version, lost.manifest?.desktop], ["0.83.0", true]);
    assert.ok(existsSync(join(box.home, ".local/share/nixamp/app/resources/cli/bin/nixamp.mjs")));
    assert.match(readFileSync(join(box.home, ".local/bin/nixamp"), "utf8"), /ELECTRON_RUN_AS_NODE/);
    assert.equal(box.version(), "0.83.0");
  } finally { box.remove(); }
});

test("nixamp.com says which version has the app, so GitHub's hourly limit does not stop an update", { skip: !linux }, () => {
  const box = github(later);
  try {
    const refused = box.run(["--desktop"], { NO_API: "1" });
    assert.notEqual(refused.code, 0, "neither answers: the latest has no app, and that is said");
    assert.equal(refused.manifest, null);
    box.site();
    const { code, said, manifest } = box.run(["--desktop"], { NO_API: "1" });
    assert.equal(code, 0, said);
    assert.deepEqual([manifest?.version, manifest?.desktop, box.version()], ["0.83.0", true, "0.83.0"]);
  } finally { box.remove(); }
});

test("once the latest has its desktop build, that is what everybody gets", { skip: !linux }, () => {
  const box = github([{ version: "0.84.0", desktop: true }, ...later]);
  try {
    assert.equal(box.run(["--desktop"]).manifest?.version, "0.84.0");
    assert.equal(box.version(), "0.84.0");
    assert.equal(box.run(["--cli-only"]).manifest?.version, "0.84.0");
    assert.equal(box.run(["--cli-only", "--version", "0.83.0"]).manifest?.version, "0.83.0", "a named version is that version");
  } finally { box.remove(); }
});
