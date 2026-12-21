// 0.5.0 frozen acceptance tests (design group, 0 model calls). Spec: docs/learning-scientist/product/r11-050-spec.md
import { afterAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, cpSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LEARNING_SCIENTIST_VERSION, runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { SERVER_VERSION } from "../../src/learning-scientist/mcp/server.ts";

const REPO = resolve(import.meta.dir, "../..");
const pick = (...p: string[]) => p.map((x) => join(REPO, x)).find(existsSync) ?? join(REPO, p[0]!);
const NPM = pick("docs/learning-scientist/oss/root/npm", "npm");
const posix = process.platform !== "win32";
const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

// Writes each tool's registration the way the real tool stores it.
const ENTRY_JS = `
const fs = require("fs"), path = require("path");
const [op, host, ...rest] = process.argv.slice(2);
const env = process.env, NAME = "learning-scientist";
const file = host === "claude" ? path.join(env.CLAUDE_CONFIG_DIR, ".claude.json")
  : host === "agy" ? path.join(env.HOME, ".gemini", "config", "mcp_config.json")
  : path.join(env.FAKE_STATE, host + ".entry.json");
const load = () => { try { return JSON.parse(fs.readFileSync(file, "utf8")); } catch { return null; } };
const doc = load() || {};
const slot = () => host === "claude" ? (((doc.projects ||= {})[process.cwd()] ||= {}).mcpServers ||= {}) : (doc.mcpServers ||= {});
if (op === "get") { const e = slot()[NAME]; if (!e) process.exit(1);
  console.log(JSON.stringify({ name: NAME, enabled: e.disabled !== true, transport: { type: "stdio", command: e.command, args: e.args, env: e.env || null } })); process.exit(0); }
if (op === "add") { const i = rest.indexOf("--"), vars = {};
  rest.slice(0, i).forEach((a, k, all) => { if (all[k - 1] === "-e" || all[k - 1] === "--env") { const at = a.indexOf("="); vars[a.slice(0, at)] = a.slice(at + 1); } });
  slot()[NAME] = { type: "stdio", command: rest[i + 1], args: rest.slice(i + 2), env: vars }; }
else delete slot()[NAME];
const empty = host === "claude" ? Object.values(doc.projects || {}).every((p) => !Object.keys(p.mcpServers || {}).length) : !Object.keys(doc.mcpServers || {}).length;
if (op === "remove" && empty) fs.rmSync(file, { force: true });
else { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, JSON.stringify(doc)); }
`;
const FAKE = `#!/bin/sh
name=$(basename "$0")
echo "$name $*" >> "$FAKE_STATE/log"
case "$1" in
  --version) cat "$FAKE_STATE/$name.version"; exit 0;;
esac
case "$1 $2" in
  "mcp list") if [ -f "$FAKE_STATE/$name.listfails" ]; then exit 1; fi; cat "$FAKE_STATE/$name.mcp" 2>/dev/null; exit 0;;
  "mcp get") if [ -f "$FAKE_STATE/$name.listfails" ]; then exit 1; fi; exec "$FAKE_RUNTIME" "$FAKE_STATE/entry.js" get "$name";;
  "mcp remove") if [ -f "$FAKE_STATE/$name.removefails" ]; then exit 1; fi
    rm -f "$FAKE_STATE/$name.mcp"; "$FAKE_RUNTIME" "$FAKE_STATE/entry.js" remove "$name" "$@"
    if [ "$name" = codex ]; then awk '/^\\[mcp_servers\\.learning-scientist/{s=1;next} /^\\[|^# /{s=0} !s' "$CODEX_HOME/config.toml" > "$CODEX_HOME/config.tmp" && mv "$CODEX_HOME/config.tmp" "$CODEX_HOME/config.toml"; fi; exit 0;;
  "mcp add")
    # the real agy rejects any flag placed after the server name
    if [ "$name" = agy ] && [ "$3" = learning-scientist ] && [ "$4" = --env ]; then echo "flags must come before name" >&2; exit 2; fi
    if [ -f "$FAKE_STATE/$name.addfails" ]; then exit 1; fi
    echo "learning-scientist: $*" > "$FAKE_STATE/$name.mcp"; "$FAKE_RUNTIME" "$FAKE_STATE/entry.js" add "$name" "$@"
    if [ "$name" = codex ]; then
      f="$CODEX_HOME/config.toml"; touch "$f"
      awk '/^# <<< learning-scientist/ && !d {print "[mcp_servers.learning-scientist]"; print "command = \\"x\\""; d=1} {print} END{if(!d){print "[mcp_servers.learning-scientist]"; print "command = \\"x\\""}}' "$f" > "$f.tmp" && mv "$f.tmp" "$f"
    fi; exit 0;;
esac
exit 0
`;
const NPM_FAKE = `#!/bin/sh
echo "npm $*" >> "$FAKE_STATE/log"
case "$1" in
  install) exit $(cat "$FAKE_STATE/npm.status");;
  prefix) echo "$FAKE_STATE/prefix"; exit 0;;
esac
exit 0
`;
const script = (path: string, body: string) => { writeFileSync(path, body); chmodSync(path, 0o755); };

function makeEnv(hosts: readonly string[] = ["claude", "codex", "agy", "opencode"]) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r050-")));
  dirs.push(base);
  const [home, ws, bin, state, codexHome, claudeDir] = ["home", "ws", "bin", "state", "codex", "claude"].map((d) => join(base, d)) as [string, string, string, string, string, string];
  for (const d of [home, ws, bin, join(state, "prefix", "bin"), codexHome, claudeDir, join(base, "sandbox-tmp")]) mkdirSync(d, { recursive: true });
  const versions: Record<string, string> = { claude: "2.1.353 (Claude Code)", codex: "codex-cli 0.179.0", agy: "2.39.0", opencode: "1.2.3" };
  for (const h of hosts) { script(join(bin, h), FAKE); writeFileSync(join(state, `${h}.version`), versions[h]! + "\n"); }
  script(join(bin, "npm"), NPM_FAKE);
  writeFileSync(join(state, "npm.status"), "0");
  script(join(state, "prefix", "bin", "learning-scientist"), `#!/bin/sh\n[ "$1" = --version ] && { echo "learning-scientist 9.9.9"; exit 0; }\necho "launcher $*" >> "$FAKE_STATE/log"\nmkdir -p "$LEARNING_SCIENTIST_HOME/bin" && cp "$0" "$LEARNING_SCIENTIST_HOME/bin/learning-scientist"\n`);
  writeFileSync(join(state, "log"), "");
  const selfPath = join(base, "self-v1");
  script(selfPath, `#!/bin/sh\necho learning-scientist ${LEARNING_SCIENTIST_VERSION}\n# build one\n`);
  if (hosts.includes("agy")) mkdirSync(join(home, ".gemini", "antigravity-cli"), { recursive: true });
  const lsHome = join(home, ".learning-scientist");
  const env: Record<string, string> = { HOME: home, PATH: `${bin}:/usr/bin:/bin`, LEARNING_SCIENTIST_HOME: lsHome, CODEX_HOME: codexHome, CLAUDE_CONFIG_DIR: claudeDir, FAKE_STATE: state, FAKE_RUNTIME: process.execPath };
  writeFileSync(join(state, "entry.js"), ENTRY_JS);
  return { base, home, ws, bin, state, codexHome, claudeDir, lsHome, env, selfPath, stable: join(lsHome, "bin", "learning-scientist") };
}
type Env = ReturnType<typeof makeEnv>;
const answers = (no: readonly string[] = [], rule = "") => (prompt: string) => (/First rule/.test(prompt) ? rule : /Tags/.test(prompt) ? "release" : no.some((n) => prompt.includes(n)) ? "n" : "yes");
function cli(e: Env, argv: string[], extra: { confirm?: (p: string) => string; selfPath?: string; env?: Record<string, string> } = {}) {
  return runLearningScientistCli({ argv, env: { ...e.env, ...extra.env }, selfPath: extra.selfPath ?? e.selfPath, forbiddenRoots: [join(e.base, "sandbox-tmp")], ...(extra.confirm ? { confirm: extra.confirm } : {}) } as Parameters<typeof runLearningScientistCli>[0]);
}
const log = (e: Env) => readFileSync(join(e.state, "log"), "utf8").split("\n").filter(Boolean);
function snapshot(...roots: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => { if (!existsSync(d)) return; for (const f of readdirSync(d, { withFileTypes: true })) { const p = join(d, f.name); if (f.isDirectory()) walk(p); else if (!/\/logs\/|\.sqlite|\.lock$|\.bak|backup/.test(p)) out[p] = readFileSync(p, "utf8"); } };
  roots.forEach(walk);
  return out;
}
const configs = (e: Env) => snapshot(e.home, e.ws, e.codexHome, e.claudeDir);
const read = (p: string) => (existsSync(p) ? readFileSync(p, "utf8") : "");
const changed = (e: Env) => log(e).filter((l) => / mcp (add|remove)|^npm install/.test(l));

const install = (e: Env, host: string, version: string, more: string[] = []) => (host === "agy" && mkdirSync(join(e.home, ".gemini", "antigravity"), { recursive: true }), cli(e, ["install", "--host", host, "--workspace", e.ws, "--principal", "owner", "--host-version", version, "--bin", existsSync(e.stable) ? e.stable : process.execPath, "--apply", ...more]));
const ok = (r: ReturnType<typeof cli>) => (r.exitCode === 0 ? "ok" : r.stdout + r.stderr);
const uninstall = (e: Env, host: string) => cli(e, ["uninstall", "--host", host, "--workspace", e.ws, "--apply"]);
const HOSTS = [["claude-code", "2.1.353"], ["codex", "0.179.0"], ["agy", "2.39.0"]] as const;
const projectFiles = (dir: string): string[] => readdirSync(dir, { withFileTypes: true }).flatMap((d) => d.isDirectory() ? (d.name === "installed" ? [] : projectFiles(join(dir, d.name))) : /-proj-[^/]*\.json$/.test(d.name) ? [join(dir, d.name)] : []);
const configFile = (e: Env, host: string) => (host === "codex" ? join(e.codexHome, "config.toml") : host === "claude-code" ? join(e.claudeDir, "settings.json") : join(e.ws, ".agents", "hooks.json"));

describe.if(posix)("0.5.0 program placement", () => {
  test("23. self-install writes only for a person, and never through a link", () => {
    const e = makeEnv(["claude"]);
    const run = (extra: Parameters<typeof cli>[2]) => cli(e, ["self-install"], extra);
    const refused: NonNullable<Parameters<typeof cli>[2]>[] = [{}, { confirm: answers(), env: { CLAUDECODE: "1" } }, { env: { CLAUDECODE: "1", LEARNING_SCIENTIST_UPDATE_CONFIRMED: "1" } }, { confirm: () => "n" }];
    for (const extra of refused) {
      run(extra);
      expect(existsSync(e.stable)).toBe(false);
    }
    expect(run({ env: { LEARNING_SCIENTIST_UPDATE_CONFIRMED: "1" } }).exitCode).toBe(0);
    expect(read(e.stable)).toBe(read(e.selfPath));
    const other = makeEnv(["claude"]);
    const outside = join(other.base, "outside");
    mkdirSync(outside);
    mkdirSync(other.lsHome);
    symlinkSync(outside, join(other.lsHome, "bin"));
    writeFileSync(join(outside, "learning-scientist"), `#!/bin/sh\necho learning-scientist ${LEARNING_SCIENTIST_VERSION}\n# build one\n`, { mode: 0o600 });
    const r = cli(other, ["self-install"], { confirm: answers() });
    expect(r.exitCode).not.toBe(0);
    expect(statSync(join(outside, "learning-scientist")).mode & 0o777).toBe(0o600);
  });

  test("9. upgrading replaces only the program", () => {
    const e = makeEnv(["claude", "codex", "agy"]);
    expect(cli(e, ["self-install"], { confirm: answers() }).exitCode).toBe(0);
    for (const [host, v] of HOSTS) expect(ok(install(e, host, v))).toBe("ok");
    const settings = () => { const c = configs(e) as Record<string, string>; delete c[e.stable]; return c; };
    const before = settings();
    const next = join(e.base, "self-v2");
    script(next, `#!/bin/sh\necho learning-scientist ${LEARNING_SCIENTIST_VERSION}\n# build two\n`);
    expect(cli(e, ["self-install"], { confirm: answers(), selfPath: next }).exitCode).toBe(0);
    expect(read(e.stable)).toBe(read(next));
    expect(settings()).toEqual(before);
  });

  test("47. setup is not part of this release", () => {
    const e = makeEnv(["claude"]);
    const before = configs(e);
    expect(cli(e, ["setup", "--workspace", e.ws], { confirm: answers() }).exitCode).not.toBe(0);
    expect(configs(e)).toEqual(before);
    expect(cli(e, ["--help"]).stdout).not.toContain("setup");
    for (const doc of [join(NPM, "learning-scientist", "README.md"), pick("docs/learning-scientist/oss/root/README.md", "README.md"), pick("docs/learning-scientist/oss/root/release-notes/v0.5.0.md", "release-notes/v0.5.0.md")]) {
      expect(readFileSync(doc, "utf8")).not.toMatch(/learning-scientist setup|`setup`|setup --remove/);
    }
  });
});

describe.if(posix)("0.5.0 round 12: only a working program of this version is put in place", () => {
  test("48. running from source, or from anything else, leaves the old program alone", () => {
    const e = makeEnv([]);
    expect(cli(e, ["self-install"], { confirm: answers() }).exitCode).toBe(0);
    const old = read(e.stable);
    const wrong = join(e.base, "wrong");
    for (const body of ["#!/bin/sh\necho v25.9.0\n", "#!/bin/sh\necho learning-scientist 0.4.1\n", "#!/bin/sh\nexit 1\n", "not a program\n"]) {
      script(wrong, body);
      const r = cli(e, ["self-install"], { confirm: answers(), selfPath: wrong });
      expect(r.exitCode).not.toBe(0);
      expect(read(e.stable)).toBe(old);
    }
    const main = join(REPO, "src/learning-scientist/cli/main.ts");
    for (const runtime of [process.execPath, Bun.which("node")].filter(Boolean) as string[]) {
      const r = spawnSync(runtime, [main, "self-install"], { env: { ...e.env, LEARNING_SCIENTIST_UPDATE_CONFIRMED: "1" }, encoding: "utf8", timeout: 60_000 });
      expect(r.status).not.toBe(0);
      expect(read(e.stable)).toBe(old);
    }
  }, 90_000);

  test("49. the launcher refuses a platform package of another version", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "r050l-")));
    dirs.push(base);
    const node = Bun.which("node") ?? process.execPath;
    const here = `learning-scientist-${process.platform}-${process.arch}`;
    cpSync(join(NPM, "learning-scientist"), join(base, "node_modules", "learning-scientist"), { recursive: true });
    const pkg = join(base, "node_modules", here);
    mkdirSync(join(pkg, "bin"), { recursive: true });
    script(join(pkg, "bin", "learning-scientist"), "#!/bin/sh\necho ran\n");
    const run = () => spawnSync(node, [join(base, "node_modules", "learning-scientist", "bin", "learning-scientist.cjs")], { encoding: "utf8" });
    for (const [version, fine] of [[LEARNING_SCIENTIST_VERSION, true], ["0.4.1", false]] as const) {
      writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: here, version }));
      const r = run();
      expect(r.status === 0).toBe(fine);
      expect(r.stdout.includes("ran")).toBe(fine);
    }
  });
});

describe.if(posix)("0.5.0 install never damages what is already there", () => {
  const GBK = Buffer.from("d6d0cec40d0a", "hex");

  test("32. undecodable tool configs are left byte for byte", () => {
    for (const [host, v] of HOSTS) {
      const e = makeEnv([]);
      const file = configFile(e, host);
      mkdirSync(join(file, ".."), { recursive: true });
      const content = host === "codex" ? Buffer.concat([Buffer.from("# "), GBK]) : Buffer.concat([Buffer.from('{"model":"'), GBK.subarray(0, 4), Buffer.from('"}\n')]);
      writeFileSync(file, content);
      const r = install(e, host, v);
      expect(r.exitCode).not.toBe(0);
      expect(r.stdout + r.stderr).toContain("not valid UTF-8");
      expect(readFileSync(file).equals(content)).toBe(true);
      writeFileSync(file, host === "codex" ? "# ok\n" : "{}\n");
      expect(ok(install(e, host, v))).toBe("ok");
    }
  }, 60_000);

  test("36. JSON that would change is refused; equal spellings are fine", () => {
    for (const content of ['{"a":1,"a":2}\n', '{"n":12345678901234567890}\n', '{"n":9007199254740990.5}\n', '{"n":1e-400}\n']) {
      const e = makeEnv([]);
      const settings = join(e.claudeDir, "settings.json");
      writeFileSync(settings, content);
      expect(install(e, "claude-code", "2.1.353").exitCode).not.toBe(0);
      expect(read(settings)).toBe(content);
    }
    const e = makeEnv([]);
    const settings = join(e.claudeDir, "settings.json");
    writeFileSync(settings, '{"a":1.0,"b":1e0,"c":0.1,"__proto__":{"k":1},"10":1,"2":2}\n');
    expect(install(e, "claude-code", "2.1.353").exitCode).toBe(0);
    expect(uninstall(e, "claude-code").exitCode).toBe(0);
    expect(read(settings)).toContain("__proto__");
  }, 60_000);

  test("39. installing again keeps what you changed in the project config", () => {
    for (const [host, v] of HOSTS) {
      const e = makeEnv(["claude", "codex", "agy"]);
      expect(ok(install(e, host, v))).toBe("ok");
      const file = projectFiles(join(e.lsHome, "config"))[0]!;
      const fresh = JSON.parse(read(file));
      expect([fresh.tagTable, fresh.textPrefetch, "contextBudgetBytes" in fresh]).toEqual([true, true, false]);
      writeFileSync(file, `${JSON.stringify({ ...fresh, contextBudgetBytes: 0, tagTable: false, textPrefetch: false })}\n`);
      expect(ok(install(e, host, v))).toBe("ok");
      const now = JSON.parse(read(file));
      expect([now.contextBudgetBytes, now.tagTable, now.textPrefetch]).toEqual([0, false, false]);
      writeFileSync(file, "{broken\n");
      const before = configs(e);
      expect(install(e, host, v).exitCode).not.toBe(0);
      expect(configs(e)).toEqual(before);
    }
  }, 90_000);

  test("40. adding a project never alters other numbers in mcp.json", () => {
    const e = makeEnv(["codex"]);
    expect(install(e, "codex", "0.179.0").exitCode).toBe(0);
    const file = join(e.lsHome, "config", "mcp.json");
    const edited = read(file).replace('"authenticatedPrincipal"', '"contextBudgetBytes": 8192.0000000000001, "authenticatedPrincipal"');
    writeFileSync(file, edited);
    const other = join(e.base, "other-ws");
    mkdirSync(other, { recursive: true });
    for (const host of ["codex", "mcp"]) {
      const r = cli(e, ["install", "--host", host, "--workspace", other, "--principal", "owner", ...(host === "codex" ? ["--host-version", "0.179.0"] : []), "--bin", process.execPath, "--apply"]);
      expect(r.exitCode).not.toBe(0);
      expect(read(file)).toBe(edited);
    }
  }, 60_000);

  test("42. installing again keeps the AGY data folder", () => {
    const e = makeEnv(["agy"]);
    const mine = join(e.home, ".gemini", "my-agy");
    mkdirSync(mine, { recursive: true });
    const dataDir = () => JSON.parse(read(projectFiles(join(e.lsHome, "config"))[0]!)).agyDataDir as string;
    expect(install(e, "agy", "2.39.0", ["--agy-data-dir", mine]).exitCode).toBe(0);
    const before = dataDir();
    expect(install(e, "agy", "2.39.0").exitCode).toBe(0);
    expect(dataDir()).toBe(before);
    expect(install(e, "agy", "2.39.0", ["--agy-data-dir", join(e.home, ".gemini", "antigravity-cli")]).exitCode).toBe(0);
    expect(dataDir()).toEndWith("antigravity-cli");
  }, 60_000);
});

describe.if(posix)("0.5.0 update", () => {
  test("12. asks first, installs, then lets the new version place itself", () => {
    const e = makeEnv();
    cli(e, ["update"]);
    cli(e, ["update"], { confirm: answers(), env: { CLAUDECODE: "1" } });
    expect(changed(e)).toEqual([]);
    expect(cli(e, ["update"], { confirm: answers() }).exitCode).toBe(0);
    const l = log(e);
    const i = l.indexOf("npm install -g learning-scientist@latest");
    expect(i).toBeGreaterThanOrEqual(0);
    expect(l.indexOf("launcher self-install")).toBeGreaterThan(i);
  });

  test("13. a failed download leaves the old program", () => {
    const e = makeEnv();
    cli(e, ["self-install"], { confirm: answers() });
    writeFileSync(join(e.state, "npm.status"), "1");
    expect(cli(e, ["update"], { confirm: answers() }).exitCode).not.toBe(0);
    expect(read(e.stable)).toBe(read(e.selfPath));
    expect(log(e)).not.toContain("launcher self-install");
  });
});

describe.if(posix)("0.5.0 update only reports success it can check", () => {
  test("50. a new launcher that cannot say its version is a failure", () => {
    for (const answer of ["exit 1", "echo garbage; exit 0"]) {
      const e = makeEnv([]);
      expect(cli(e, ["self-install"], { confirm: answers() }).exitCode).toBe(0);
      script(join(e.state, "prefix", "bin", "learning-scientist"), `#!/bin/sh\n[ "$1" = --version ] && { ${answer}; }\necho "launcher $*" >> "$FAKE_STATE/log"\n`);
      const r = cli(e, ["update"], { confirm: answers() });
      expect(r.exitCode).not.toBe(0);
      expect(r.stdout).not.toContain("Update complete");
    }
  });
});

describe("0.5.0 npm packages", () => {
  const platforms = ["darwin-arm64", "darwin-x64", "linux-arm64", "linux-x64", "windows-x64"];
  const node = Bun.which("node") ?? process.execPath;
  const json = (p: string) => JSON.parse(readFileSync(p, "utf8"));

  test("14. five platform packages and a launcher, no install scripts", () => {
    const base = realpathSync(mkdtempSync(join(tmpdir(), "r050p-")));
    dirs.push(base);
    const bins = join(base, "bins"), out = join(base, "out");
    mkdirSync(bins);
    for (const p of platforms) script(join(bins, `learning-scientist-${LEARNING_SCIENTIST_VERSION}-${p}${p.startsWith("windows") ? ".exe" : ""}`), `#!/bin/sh\necho "${p} $*"\nexit 7\n`);
    const built = spawnSync(node, [join(NPM, "build-packages.mjs"), "--binaries", bins, "--out", out], { encoding: "utf8" });
    expect(built.status).toBe(0);
    const main = json(join(out, "learning-scientist", "package.json"));
    expect(main.version).toBe(LEARNING_SCIENTIST_VERSION);
    expect(main.scripts).toBeUndefined();
    expect(main.optionalDependencies).toEqual(Object.fromEntries(platforms.map((p) => [`learning-scientist-${p}`, LEARNING_SCIENTIST_VERSION])));
    for (const p of platforms) {
      const pkg = json(join(out, `learning-scientist-${p}`, "package.json"));
      const [os, cpu] = p.split("-") as [string, string];
      expect(pkg.version).toBe(LEARNING_SCIENTIST_VERSION);
      expect(pkg.scripts).toBeUndefined();
      expect(pkg.os).toEqual([os === "windows" ? "win32" : os]);
      expect(pkg.cpu).toEqual([cpu]);
      expect(existsSync(join(out, `learning-scientist-${p}`, "bin", os === "windows" ? "learning-scientist.exe" : "learning-scientist"))).toBe(true);
    }
    if (!posix) return;
    const mods = join(out, "learning-scientist", "node_modules");
    mkdirSync(mods, { recursive: true });
    const here = `learning-scientist-${process.platform}-${process.arch}`;
    spawnSync("cp", ["-R", join(out, here), join(mods, here)]);
    const run = spawnSync(node, [join(out, "learning-scientist", "bin", "learning-scientist.cjs"), "a b", "--flag"], { encoding: "utf8" });
    expect(run.status).toBe(7);
    expect(run.stdout.trim()).toBe(`${process.platform}-${process.arch} a b --flag`);
  });

  test("15. the release workflow does not publish to npm", () => {
    const wf = readFileSync(pick("docs/learning-scientist/oss/root/.github/workflows/release.yml", ".github/workflows/release.yml"), "utf8");
    expect(wf).not.toContain("npm publish");
    expect(wf).not.toContain("NPM_TOKEN");
  });

  test("16. version", () => {
    expect(LEARNING_SCIENTIST_VERSION).toBe("0.7.1");
    expect(SERVER_VERSION).toBe("0.7.1");
  });
});
