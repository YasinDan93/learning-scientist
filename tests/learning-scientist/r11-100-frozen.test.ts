// 0.10.0 frozen acceptance tests (design group, 0 model calls). Spec: docs/learning-scientist/product/r11-100-spec.md
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const posix = process.platform !== "win32";
const VERSIONS: Record<string, string> = { claude: "2.1.358 (Claude Code)", codex: "codex-cli 0.180.0-alpha.5.1", opencode: "opencode v2.6.7" };

function world(versions: Record<string, string> = VERSIONS) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r100-")));
  dirs.push(base);
  const home = join(base, "home"), ws = join(base, "alpha"), fake = join(base, "sandbox-tmp"), codexHome = join(base, "codex-home");
  const tools = join(base, "tools"), apps = join(base, "apps");
  for (const d of [home, ws, fake, codexHome, tools, apps]) mkdirSync(d, { recursive: true });
  const exe = (path: string, body: string) => { writeFileSync(path, `#!/bin/sh\n${body}\n`); chmodSync(path, 0o755); };
  for (const [name, line] of Object.entries(versions)) exe(join(tools, name), `echo "${line}"`);
  const bin = join(base, "ls-bin");
  exe(bin, "exit 0");
  const lsHome = join(home, ".learning-scientist");
  const env: Record<string, string> = { HOME: home, PATH: `${tools}:/usr/bin:/bin`, LEARNING_SCIENTIST_HOME: lsHome, CODEX_HOME: codexHome, LEARNING_SCIENTIST_APP_DIR: apps };
  const raw = (argv: string[], extra: Record<string, unknown> = {}) =>
    runLearningScientistCli({ argv, env, forbiddenRoots: [fake], ...extra } as Parameters<typeof runLearningScientistCli>[0]);
  const setup = (args: string[] = [], extra: Record<string, unknown> = {}) => {
    const r = raw(["setup", "--workspace", ws, "--bin", bin, ...args], extra);
    let out: any = null;
    try { out = JSON.parse(r.stdout); } catch {}
    return { ...r, out };
  };
  const files = () => [home, ws, codexHome].flatMap((d) => (readdirSync(d, { recursive: true }) as string[]).map((f) => join(d, f))).sort();
  const plugin = join(ws, ".opencode", "plugins", "learning-scientist.js");
  return { base, home, ws, tools, apps, bin, lsHome, env, exe, raw, setup, files, plugin };
}
const hostsOf = (list: any[]) => list.map((x) => x.host).sort();

// The shipped program runs on Node, whose path functions differ from Bun's.
// Same entry and test-only forbiddenRoots as w.raw (the fixture may live in /tmp).
const nodeSetup = (w: any) => {
  const main = join(import.meta.dir, "../../src/learning-scientist/cli/main.ts");
  const script = join(w.base, "node-setup.mjs");
  writeFileSync(script, `const { runLearningScientistCli } = await import(${JSON.stringify(main)});
const r = runLearningScientistCli({ argv: ${JSON.stringify(["setup", "--workspace", w.ws, "--bin", w.bin, "--host", "opencode"])}, env: process.env, forbiddenRoots: ${JSON.stringify([join(w.base, "forbidden")])} });
process.stdout.write(r.stdout);
process.exitCode = r.exitCode;
`);
  const r = Bun.spawnSync([Bun.which("node")!, script], { env: w.env as Record<string, string>, cwd: w.base });
  return { exitCode: r.exitCode, out: JSON.parse(r.stdout.toString()) };
};

describe.if(posix)("0.10.0 setup", () => {
  test("1 preview reports what it found and writes nothing", () => {
    const w = world();
    const r = w.setup();
    expect(r.exitCode).toBe(0);
    expect(r.out).toMatchObject({ action: "setup", applied: false, principal: "owner", principalSource: "default" });
    expect(hostsOf(r.out.detected)).toEqual(["claude-code", "codex", "opencode"]);
    expect(r.out.detected.find((d: any) => d.host === "codex").version).toBe("0.180.0-alpha.5.1");
    expect(r.out.detected.find((d: any) => d.host === "opencode").version).toBe("2.6.7");
    expect(r.out.skipped).toContainEqual({ host: "agy", reason: "not_found" });
    expect(hostsOf(r.out.steps)).toEqual(["claude-code", "codex", "mcp", "opencode"]);
    expect(r.out.clientConfigs.opencodeV2).toBeDefined();
    expect(r.out.nextSteps.join("\n")).toContain("--apply");
    expect(w.files()).toEqual([]);
  }, 30000);
  test("2 apply installs every detected host, doctor passes, and rerunning is unchanged", () => {
    const w = world();
    const r = w.setup(["--apply"]);
    expect(r.exitCode).toBe(0);
    expect(r.out.applied).toBe(true);
    for (const step of r.out.steps) expect(step.ok).toBe(true);
    expect(readFileSync(w.plugin, "utf8")).toContain('id: "learning-scientist"');
    for (const host of ["claude-code", "codex", "opencode"]) expect(w.raw(["doctor", "--host", host, "--workspace", w.ws]).exitCode).toBe(0);
    expect(r.out.nextSteps.join("\n")).toContain("remember");
    const before = readFileSync(w.plugin, "utf8");
    const again = w.setup(["--apply"]);
    expect(again.exitCode).toBe(0);
    expect(again.out.principalSource).toBe("existing");
    expect(readFileSync(w.plugin, "utf8")).toBe(before);
    for (const step of again.out.steps.filter((s: any) => s.hostConfigChange)) expect(step.hostConfigChange).toBe("unchanged");
  }, 60000);
  test("3 an existing principal is reused", () => {
    const w = world();
    expect(w.raw(["install", "--host", "mcp", "--workspace", w.ws, "--principal", "alice", "--bin", w.bin, "--apply"]).exitCode).toBe(0);
    const r = w.setup();
    expect(r.out).toMatchObject({ principal: "alice", principalSource: "existing" });
    expect(w.setup(["--principal", "bob"]).out.principalSource).toBe("flag");
  }, 30000);
  test("4 unsupported and unreadable versions are skipped; naming them makes it an error", () => {
    const w = world({ claude: "1.0.0 (Claude Code)", codex: "nonsense", opencode: "opencode v2.6.7" });
    const r = w.setup();
    expect(r.exitCode).toBe(0);
    expect(r.out.skipped).toContainEqual({ host: "claude-code", reason: "host_version_unsupported" });
    expect(r.out.skipped).toContainEqual({ host: "codex", reason: "version_unreadable" });
    expect(hostsOf(r.out.steps)).toEqual(["mcp", "opencode"]);
    const named = w.setup(["--host", "claude-code", "--apply"]);
    expect(named.exitCode).not.toBe(0);
    expect(existsSync(join(w.home, ".claude"))).toBe(false);
  }, 30000);
  test("5 --host limits the hosts, and a foreign plugin file skips only that host", () => {
    const w = world();
    expect(hostsOf(w.setup(["--host", "opencode,claude-code"]).out.steps)).toEqual(["claude-code", "mcp", "opencode"]);
    mkdirSync(join(w.ws, ".opencode", "plugins"), { recursive: true });
    writeFileSync(w.plugin, "// mine\n");
    const r = w.setup(["--apply"]);
    expect(r.exitCode).toBe(0);
    expect(r.out.skipped.map((s: any) => s.host)).toContain("opencode");
    expect(readFileSync(w.plugin, "utf8")).toBe("// mine\n");
    expect(existsSync(join(w.home, ".claude", "settings.json"))).toBe(true);
  }, 30000);
  test("6 app bundles are found when PATH has nothing; workspace executables are never run", () => {
    const w = world({});
    const oc = join(w.apps, "OpenCode.app", "Contents", "Resources");
    mkdirSync(oc, { recursive: true });
    w.exe(join(oc, "opencode-cli"), 'echo "opencode v2.6.7"');
    const ran = join(w.base, "ran");
    w.exe(join(w.ws, "claude"), `touch "${ran}"; echo "2.1.358"`);
    w.env.PATH = `${w.ws}:.:/usr/bin:/bin`;
    const r = w.setup();
    expect(existsSync(ran)).toBe(false);
    if (process.platform === "darwin") expect(hostsOf(r.out.detected)).toEqual(["opencode"]);
    expect(r.out.skipped).toContainEqual({ host: "claude-code", reason: "not_found" });
  }, 30000);
  test("7 an agy that cannot be installed does not break the others", () => {
    const w = world({ ...VERSIONS, agy: "1.6.4" });
    const r = w.setup(["--apply"]);
    expect(r.exitCode).toBe(0);
    const agy = r.out.steps.find((s: any) => s.host === "agy") ?? r.out.skipped.find((s: any) => s.host === "agy");
    expect(agy).toBeDefined();
    expect(existsSync(w.plugin)).toBe(true);
  }, 60000);
  test("12 without a runnable program, apply writes nothing and says what to do first", () => {
    const w = world();
    const run = (...args: string[]) => w.raw(["setup", "--workspace", w.ws, ...args]);
    const preview = run();
    expect(preview.exitCode).toBe(0);
    expect(JSON.parse(preview.stdout).nextSteps[0]).toContain("self-install");
    const r = run("--apply");
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("binary_missing");
    expect(r.stdout + r.stderr).toContain("self-install");
    expect(w.files()).toEqual([]);
  }, 30000);
  test("13 the version probe never reaches an interpreter inside the workspace", () => {
    const w = world({});
    const ran = join(w.base, "ran"), inside = join(w.ws, "bin"), alias = join(w.base, "alias");
    mkdirSync(inside);
    symlinkSync(inside, alias);
    w.exe(join(inside, "fakeinterp"), `touch "${ran}"; echo "1.19.5"`);
    w.exe(join(w.tools, "fakeinterp"), 'echo "opencode v2.6.7"');
    writeFileSync(join(w.tools, "opencode"), "#!/usr/bin/env fakeinterp\n");
    chmodSync(join(w.tools, "opencode"), 0o755);
    for (const first of [inside, alias]) {
      w.env.PATH = `${first}:${w.tools}:/usr/bin:/bin`;
      const r = w.setup(["--host", "opencode"]);
      expect(r.out.detected.map((d: any) => d.version)).toEqual(["2.6.7"]);
    }
    rmSync(join(w.tools, "fakeinterp"));
    symlinkSync(join(inside, "fakeinterp"), join(w.tools, "fakeinterp"));
    w.env.PATH = `${w.tools}:/usr/bin:/bin`;
    const r = w.setup(["--host", "opencode"]);
    expect(r.out.detected).toEqual([]);
    expect(r.out.skipped.map((x: any) => x.host)).toEqual(["opencode"]);
    expect(existsSync(ran)).toBe(false);
  }, 30000);
  test("14 a missing Codex home is found at preview time and does not stop the others", () => {
    const w = world();
    w.env.CODEX_HOME = join(w.base, "no-codex-home");
    expect(w.setup().out.skipped).toContainEqual({ host: "codex", reason: "codex_home_missing" });
    const r = w.setup(["--apply"]);
    expect(r.exitCode).toBe(0);
    expect(hostsOf(r.out.steps)).toEqual(["claude-code", "mcp", "opencode"]);
    expect(existsSync(w.plugin)).toBe(true);
  }, 30000);
  test("15 suggested commands keep every argument byte for byte", () => {
    const w = world();
    const principal = "O'Neil-$USER `x` \"q\"";
    const steps: string[] = w.setup(["--principal", principal]).out.nextSteps.filter((s: string) => s.startsWith("learning-scientist ") && s.includes("--principal"));
    expect(steps.length).toBeGreaterThanOrEqual(2);
    for (const step of steps) {
      const out = Bun.spawnSync(["/bin/sh", "-c", `printf '%s\\n' ${step.slice("learning-scientist ".length)}`], { env: { USER: "expanded", PATH: "/usr/bin:/bin" } }).stdout.toString().split("\n");
      expect(out[out.indexOf("--principal") + 1]).toBe(principal);
    }
  }, 30000);
  test("16 a bad --bin is told to fix --bin, not to self-install", () => {
    const w = world();
    const r = w.raw(["setup", "--workspace", w.ws, "--bin", join(w.base, "nope"), "--apply"]);
    expect(r.exitCode).not.toBe(0);
    const first = JSON.parse(r.stdout).nextSteps[0];
    expect(first).toContain("--bin");
    expect(first).not.toContain("self-install");
  }, 30000);
  test("17 a PATH entry is judged by what the system resolves, not by string folding", () => {
    const w = world({});
    const ran = join(w.base, "ran"), seen = join(w.base, "seen"), other = join(w.base, "other");
    mkdirSync(join(w.ws, "sub"));
    mkdirSync(join(w.ws, "bin"));
    mkdirSync(join(other, "bin"), { recursive: true });
    symlinkSync(join(w.ws, "sub"), join(other, "link"));
    w.exe(join(w.ws, "bin", "fakeinterp"), `touch "${ran}"; echo "1.19.5"`);
    w.exe(join(w.tools, "opencode"), `IFS=:; for d in $PATH; do (cd -P "$d" && pwd -P); done > "${seen}"; echo "opencode v2.6.7"`);
    w.env.PATH = `${other}/link/../bin:${w.tools}:/usr/bin:/bin`;
    const r = nodeSetup(w);
    expect(r.out.detected.map((d: any) => d.version)).toEqual(["2.6.7"]);
    const ws = realpathSync(w.ws);
    // pwd -P reports what the system resolves; Bun's realpath folds ".." first.
    for (const real of readFileSync(seen, "utf8").trim().split("\n")) {
      expect(real === ws || real.startsWith(ws + "/")).toBe(false);
    }
    expect(existsSync(ran)).toBe(false);
  }, 30000);
  test("18 a shebang path is judged by what the system resolves", () => {
    const w = world({});
    const ran = join(w.base, "ran"), other = join(w.base, "other");
    mkdirSync(join(w.ws, "sub"));
    mkdirSync(join(w.ws, "bin"));
    mkdirSync(join(other, "bin"), { recursive: true });
    symlinkSync(join(w.ws, "sub"), join(other, "link"));
    w.exe(join(w.ws, "bin", "interp"), `touch "${ran}"; echo "1.19.5"`);
    w.exe(join(other, "bin", "interp"), 'echo "2.6.7"');
    for (const line of [`#!${other}/link/../bin/interp`, `#!/usr/bin/env ${other}/link/../bin/interp`]) {
      writeFileSync(join(w.tools, "opencode"), line + "\n");
      chmodSync(join(w.tools, "opencode"), 0o755);
      const r = nodeSetup(w);
      expect(r.out.skipped).toContainEqual({ host: "opencode", reason: "interpreter_untrusted" });
    }
    expect(existsSync(ran)).toBe(false);
  }, 30000);
  test("19 another spelling of the workspace is still the workspace", () => {
    const w = world({});
    const ran = join(w.base, "ran");
    mkdirSync(join(w.ws, "bin"));
    w.exe(join(w.ws, "bin", "opencode"), `touch "${ran}"; echo "1.19.5"`);
    const upper = join(w.ws, "BIN");
    if (!existsSync(upper)) return; // case-sensitive file system
    w.env.PATH = `${join(w.base, "WS_PLACEHOLDER")}:${upper}:/usr/bin:/bin`.replace(join(w.base, "WS_PLACEHOLDER"), w.ws.toUpperCase() + "/bin");
    w.setup(["--host", "opencode"]);
    expect(existsSync(ran)).toBe(false);
  }, 30000);
  test("20 an install reached through a symlinked directory still works", () => {
    const w = world({ opencode: "opencode v2.6.7" });
    const alias = join(w.base, "tools-alias");
    symlinkSync(w.tools, alias);
    w.env.PATH = `${alias}:/usr/bin:/bin`;
    expect(w.setup(["--host", "opencode"]).out.detected.map((d: any) => d.version)).toEqual(["2.6.7"]);
  }, 30000);
  test("8 on Windows only MCP is set up", () => {
    const w = world();
    const r = w.setup([], { platform: "win32" });
    expect(hostsOf(r.out.steps)).toEqual(["mcp"]);
    expect(r.out.skipped).toContainEqual({ host: "opencode", reason: "hooks_unsupported_on_windows" });
  }, 30000);
});

describe.if(posix)("0.10.0 OpenCode leftovers", () => {
  const install = (w: ReturnType<typeof world>, version: string | null) =>
    w.raw(["install", "--host", "opencode", "--workspace", w.ws, "--principal", "owner", "--bin", w.bin, ...(version ? ["--host-version", version] : []), "--apply"]);
  test("9 a redelivered old prompt is not repeated after more than 1024 messages", async () => {
    const w = world();
    expect(install(w, "2.6.7").exitCode).toBe(0);
    w.exe(w.bin, `IN=$(cat)\ncase "$IN" in *keepme*) printf '{"text":"KEEP"}';; esac`);
    const plugin = (await import(w.plugin + "?v=" + Math.random())).default;
    const hooks: Record<string, any> = {};
    await plugin.setup({ location: { directory: w.ws }, session: { hook: async (n: string, f: any) => { hooks[n] = f; } }, tool: { hook: async () => {} } });
    const ask = (messageID: string, text: string) => hooks.prompt({ sessionID: "s", messageID, prompt: { text, files: [] } });
    await ask("first", "keepme");
    for (let i = 0; i < 1100; i++) await ask(`m${i}`, "x");
    await ask("first", "keepme");
    const event = { sessionID: "s", system: [] as any[], messages: [] };
    await hooks.context(event);
    expect(event.system.map((p) => p.text)).toEqual(["KEEP"]);
  }, 120000);
  test("10 an unreadable version is rejected on input and ignored when stored", () => {
    const w = world();
    expect(install(w, "OpenCode 1.19.5").exitCode).not.toBe(0);
    expect(existsSync(w.plugin)).toBe(false);
    expect(install(w, "1.19.5").exitCode).toBe(0);
    const dir = join(w.lsHome, "config");
    const file = join(dir, readdirSync(dir).find((f) => f.startsWith("opencode-"))!);
    writeFileSync(file, readFileSync(file, "utf8").replace("1.19.5", "OpenCode 1.19.5"));
    const before = readFileSync(w.plugin, "utf8");
    const d = w.raw(["doctor", "--host", "opencode", "--workspace", w.ws]);
    expect(d.stdout).not.toContain("opencode_plugin_api_mismatch");
    expect(install(w, null).exitCode).toBe(0);
    expect(readFileSync(w.plugin, "utf8")).toBe(before);
  }, 30000);
  test("11 version is 0.10.0", () => {
    expect(world({}).raw(["--version"]).stdout).toContain("0.10.0");
  });
});
