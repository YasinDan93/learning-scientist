import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync,
  symlinkSync, unlinkSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { LEARNING_SCIENTIST_VERSION, runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";

const posix = process.platform !== "win32";
const repo = resolve(import.meta.dir, "../..");
const npmRoot = existsSync(join(repo, "npm", "build-packages.mjs")) ? repo : join(repo, "docs/learning-scientist/oss/root");
// Only the POSIX tests need the real node binary; Windows runs the packaging test alone.
const nodeBin = posix ? realpathSync(Bun.which("node")!) : "";

let tmp = "";
let bundle = "";
beforeAll(() => {
  tmp = realpathSync(mkdtempSync(join(tmpdir(), "ls080-")));
  bundle = join(tmp, "dist", "cli.mjs");
  const built = spawnSync(process.execPath, ["build", "--target=node", join(repo, "src/learning-scientist/cli/node-entry.ts"), "--outfile", bundle], { encoding: "utf8" });
  if (built.status !== 0) throw new Error(built.stderr);
}, 60_000);
const outside: string[] = [];
afterAll(() => {
  for (const dir of [tmp, ...outside]) rmSync(dir, { recursive: true, force: true });
});

function world(name: string, root = join(tmp, name)) {
  const home = join(root, "ho me's");
  const ws = join(root, "ws");
  const pathDir = join(root, "path");
  for (const d of [home, ws, pathDir]) mkdirSync(d, { recursive: true });
  const link = join(pathDir, "node");
  symlinkSync(nodeBin, link);
  const lsHome = join(home, ".learning-scientist");
  const env = { HOME: home, PATH: `${pathDir}:/usr/bin:/bin` };
  const stable = join(lsHome, "bin", "learning-scientist");
  const selfInstall = (from = bundle) =>
    spawnSync(nodeBin, [from, "self-install"], { env: { ...env, LEARNING_SCIENTIST_UPDATE_CONFIRMED: "1" }, encoding: "utf8" });
  return { root, home, ws, pathDir, link, lsHome, env, stable, selfInstall };
}
const firstLine = (s: string) => s.split("\n")[0];
const expected = `learning-scientist ${LEARNING_SCIENTIST_VERSION}`;

describe.if(posix)("0.8.0 JS distribution", () => {
  test("1 bundle runs under node with one version line and clean stderr", () => {
    const r = spawnSync(nodeBin, ["--disable-warning=ExperimentalWarning", bundle, "--version"], { encoding: "utf8", env: { HOME: tmp, PATH: "/usr/bin:/bin" } });
    expect(r.status).toBe(0);
    expect(r.stderr).toBe("");
    expect(firstLine(r.stdout)).toBe(expected);
    expect(r.stdout.split("\n").filter((l) => l === expected).length).toBe(1);
  });

  test("2 self-install writes a launcher and its own copy of the bundle", () => {
    const w = world("two");
    const copy = join(w.root, "global-cli.mjs");
    writeFileSync(copy, readFileSync(bundle));
    const r = w.selfInstall(copy);
    expect(r.stderr).toBe("");
    expect(r.status).toBe(0);
    unlinkSync(copy);
    const text = readFileSync(w.stable, "utf8");
    expect(text.startsWith("#!/bin/sh\n")).toBe(true);
    expect(text).toContain("--disable-warning=ExperimentalWarning");
    expect(text).toContain(w.link);
    expect(statSync(w.stable).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(w.lsHome, "bin", "cli.mjs")).equals(readFileSync(bundle))).toBe(true);
    const v = spawnSync(w.stable, ["--version"], { env: w.env, encoding: "utf8" });
    expect(firstLine(v.stdout)).toBe(expected);
    expect(v.stderr).toBe("");
    expect(w.selfInstall().stdout).toContain("(unchanged)");
  }, 30_000);

  test("3 an older binary at the stable path is replaced", () => {
    const w = world("three");
    mkdirSync(dirname(w.stable), { recursive: true, mode: 0o700 });
    writeFileSync(w.stable, "#!/bin/sh\necho 'learning-scientist 0.7.1'\n");
    chmodSync(w.stable, 0o755);
    const r = w.selfInstall();
    expect(r.status).toBe(0);
    expect(r.stdout).toContain("Previous version: 0.7.1");
    expect(firstLine(spawnSync(w.stable, ["--version"], { env: w.env, encoding: "utf8" }).stdout)).toBe(expected);
  }, 30_000);

  test("4 a symlinked stable path is refused and left alone", () => {
    const w = world("four");
    mkdirSync(dirname(w.stable), { recursive: true, mode: 0o700 });
    const target = join(w.root, "elsewhere");
    writeFileSync(target, "keep");
    symlinkSync(target, w.stable);
    expect(w.selfInstall().status).not.toBe(0);
    expect(readFileSync(target, "utf8")).toBe("keep");
  }, 30_000);

  test("5 node moved: PATH fallback; no node: hooks stay silent", () => {
    const w = world("five");
    expect(w.selfInstall().status).toBe(0);
    unlinkSync(w.link);
    const other = join(w.root, "other");
    mkdirSync(other);
    symlinkSync(nodeBin, join(other, "node"));
    const moved = spawnSync(w.stable, ["--version"], { env: { HOME: w.home, PATH: `${other}:/usr/bin:/bin` }, encoding: "utf8" });
    expect(firstLine(moved.stdout)).toBe(expected);
    const none = { HOME: w.home, PATH: w.pathDir };
    const hook = spawnSync(w.stable, ["hook", "claude-code"], { env: none, input: "{}", encoding: "utf8" });
    expect([hook.status, hook.stdout, hook.stderr]).toEqual([0, "", ""]);
    const agy = spawnSync(w.stable, ["hook", "agy"], { env: none, input: "{}", encoding: "utf8" });
    expect([agy.status, agy.stdout]).toEqual([0, "{}"]);
    const plain = spawnSync(w.stable, ["--version"], { env: none, encoding: "utf8" });
    expect(plain.status).toBe(127);
    expect(plain.stderr).toContain("22.18");
  }, 30_000);

  test("6 the launcher serves MCP over stdio", () => {
    // The spawned server rejects configs under temp directories (/tmp on Linux), so this one lives in the checkout.
    const outsideTemp = realpathSync(mkdtempSync(join(repo, ".ls080-mcp-")));
    outside.push(outsideTemp);
    const w = world("six", outsideTemp);
    expect(w.selfInstall().status).toBe(0);
    const applied = runLearningScientistCli({
      argv: ["install", "--host", "mcp", "--workspace", w.ws, "--principal", "owner", "--apply"],
      env: w.env, forbiddenRoots: [join(w.root, "forbidden")], confirm: () => "yes",
    });
    expect(applied.exitCode).toBe(0);
    const line = JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } } });
    const r = spawnSync(w.stable, ["mcp", "--config", join(w.lsHome, "config", "mcp.json"), "--workspace", w.ws], { env: w.env, input: `${line}\n`, encoding: "utf8", timeout: 15_000 });
    expect(r.stdout).toContain('"serverInfo"');
    expect(r.stderr).toBe("");
  }, 30_000);
});

describe("0.8.0 npm packages", () => {
  test("7 main package carries the JS; only Windows stays a platform package", () => {
    const bins = join(tmp, "bins");
    const out = join(tmp, "pkg");
    mkdirSync(bins);
    writeFileSync(join(bins, `learning-scientist-${LEARNING_SCIENTIST_VERSION}-windows-x64.exe`), "exe");
    const r = spawnSync("node", [join(npmRoot, "npm/build-packages.mjs"), "--binaries", bins, "--js", bundle, "--out", out], { encoding: "utf8" });
    expect(r.status).toBe(0);
    const main = JSON.parse(readFileSync(join(out, "learning-scientist", "package.json"), "utf8"));
    expect(main.optionalDependencies).toEqual({ "learning-scientist-windows-x64": LEARNING_SCIENTIST_VERSION });
    expect(main.engines).toEqual({ node: ">=22.18" });
    expect(main.files).toContain("dist/cli.mjs");
    expect(main.scripts).toBeUndefined();
    expect(main.dependencies).toBeUndefined();
    expect(existsSync(join(out, "learning-scientist-darwin-arm64"))).toBe(false);
    const v = spawnSync("node", [join(out, "learning-scientist", "bin", "learning-scientist.cjs"), "--version"], { encoding: "utf8" });
    if (posix) {
      expect(v.status).toBe(0);
      expect(v.stderr).toBe("");
      expect(firstLine(v.stdout)).toBe(expected);
    }
  }, 30_000);
});
