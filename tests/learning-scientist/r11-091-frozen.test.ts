// 0.9.1 frozen acceptance tests (design group, 0 model calls). Spec: docs/learning-scientist/product/r11-091-spec.md
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { loadM2Sidecar } from "../../src/learning-scientist/session/sidecar.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const posix = process.platform !== "win32";
const main = join(import.meta.dir, "../../src/learning-scientist/cli/main.ts");
const HEADLINE = "Check the page count before release.";

function world(opts: { notes?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r091-")));
  dirs.push(base);
  const home = join(base, "home dir"), ws = join(base, "alpha"), fake = join(base, "sandbox-tmp");
  const codexHome = join(base, "codex-home");
  for (const d of [home, ws, fake, codexHome]) mkdirSync(d, { recursive: true });
  const lsHome = join(home, ".learning-scientist");
  const env: Record<string, string> = { HOME: home, PATH: "/usr/bin:/bin", LEARNING_SCIENTIST_HOME: lsHome, CODEX_HOME: codexHome };
  const raw = (argv: string[], extra: Record<string, unknown> = {}) =>
    runLearningScientistCli({ argv, env, forbiddenRoots: [fake], confirm: () => "yes", ...extra } as Parameters<typeof runLearningScientistCli>[0]);
  const cli = (argv: string[], extra: Record<string, unknown> = {}) => {
    const r = raw(argv, extra);
    expect(r.exitCode).toBe(0);
    return r;
  };
  // A real executable the plugin can spawn: runs the CLI with this test's isolated roots.
  const runner = join(base, "runner.ts");
  writeFileSync(runner, `import { readFileSync } from "node:fs";
import { runLearningScientistCli } from ${JSON.stringify(main)};
let stdinText = ""; try { stdinText = readFileSync(0, "utf8"); } catch {}
const r = runLearningScientistCli({ argv: process.argv.slice(2), stdinText, env: ${JSON.stringify(env)}, forbiddenRoots: [${JSON.stringify(fake)}] });
process.stdout.write(r.stdout); process.exit(r.exitCode);
`);
  const bin = join(base, "ls bin");
  writeFileSync(bin, `#!/bin/sh\nexec "${process.execPath}" "${runner}" "$@"\n`);
  chmodSync(bin, 0o755);
  if (opts.notes !== false) {
    cli(["remember", "--workspace", ws, "--principal", "owner", "--key", "rule.release", "--summary", HEADLINE, "--tags", "release", "--apply"]);
  }
  const plugin = join(ws, ".opencode", "plugins", "learning-scientist.js");
  const install = (version: string | null = "2.6.7") => raw(["install", "--host", "opencode", "--workspace", ws, "--principal", "owner", ...(version ? ["--host-version", version] : []), "--bin", bin, "--apply"]);
  const doctor = () => raw(["doctor", "--host", "opencode", "--workspace", ws]);
  const uninstall = () => raw(["uninstall", "--host", "opencode", "--workspace", ws, "--apply"]);
  const receipts = () => withLearningStorage({ root: lsHome, forbiddenRoots: [fake] }, () => loadM2Sidecar(ws).executionReceipts ?? []);
  return { base, codexHome, home, ws, fake, lsHome, env, raw, cli, bin, plugin, doctor, install, uninstall, receipts };
}
type World = ReturnType<typeof world>;

const load = async (w: World) => (await import(w.plugin + "?v=" + Math.random())).default;
async function boot(w: World) {
  const plugin = await load(w);
  const session: Record<string, any> = {}, tool: Record<string, any> = {};
  await plugin.setup({
    location: { directory: w.ws },
    session: { hook: async (name: string, fn: any) => { session[name] = fn; } },
    tool: { hook: async (name: string, fn: any) => { tool[name] = fn; } },
  });
  return { session, after: tool["execute.after"] };
}
type Host = Awaited<ReturnType<typeof boot>>;
let turn = 0;
const prompt = (h: Host, text: string, sessionID = "ses_091a") =>
  h.session.prompt({ sessionID, messageID: `msg_091${++turn}`, prompt: { text, files: [] }, delivery: "steer" });
async function context(h: Host, sessionID = "ses_091a"): Promise<string[]> {
  const event = { sessionID, system: [] as any[], messages: [] };
  await h.session.context(event);
  for (const part of event.system) expect(part.type).toBe("text");
  return event.system.map((p) => p.text as string);
}
function shell(h: Host, id: string, output: Record<string, unknown>, more: Record<string, any> = {}) {
  const { input, sessionID = "ses_091a", tool = "shell", status = "completed", metadata } = more;
  return h.after({ tool, sessionID, messageID: "msg_assistant", id, input: { command: "bun test", ...input }, status,
    result: { output: { output: "1 pass\n", ...output }, metadata: { status, ...metadata } } });
}
const installed = (version: string | null = "2.6.7", opts: { notes?: boolean } = {}) => {
  const w = world(opts);
  expect(w.install(version).exitCode).toBe(0);
  return w;
};

describe.if(posix)("0.9.1 which plugin is written", () => {
  test("1 without a version, and for 2.x, the default export is a v2 definition", async () => {
    for (const version of [null, "2.6.7", "3.0.0"]) {
      const plugin = await load(installed(version));
      expect(typeof plugin).toBe("object");
      expect(plugin.id).toBe("learning-scientist");
      expect(typeof plugin.setup).toBe("function");
    }
  }, 60000);
  test("2 1.x still gets the function export; reinstalling switches shape and is idempotent", async () => {
    const w = installed("1.19.5");
    expect(typeof (await load(w))).toBe("function");
    expect(w.install("2.6.7").exitCode).toBe(0);
    const text = readFileSync(w.plugin, "utf8");
    expect(text.split("\n")[0]).toContain("learning-scientist");
    expect(text).toContain(`const BIN = ${JSON.stringify(w.bin)};`);
    expect(typeof (await load(w))).toBe("object");
    expect(w.install("2.6.7").exitCode).toBe(0);
    expect(readFileSync(w.plugin, "utf8")).toBe(text);
    expect(readdirSync(join(w.ws, ".opencode", "plugins"))).toEqual(["learning-scientist.js"]);
    expect(w.uninstall().exitCode).toBe(0);
    expect(existsSync(w.plugin)).toBe(false);
  }, 60000);
});

describe.if(posix)("0.9.1 v2 runtime", () => {
  test("3 a matching note is in the system context on every model call", async () => {
    const h = await boot(installed());
    expect(await context(h)).toEqual([]);
    await prompt(h, "prepare the release");
    for (let call = 0; call < 3; call++) {
      const got = await context(h);
      expect(got.length).toBe(1);
      expect(got[0]).toContain(HEADLINE);
    }
    expect(await context(h, "ses_other")).toEqual([]);
  }, 60000);
  test("4 the note stays on later turns of the same session", async () => {
    const h = await boot(installed());
    await prompt(h, "prepare the release");
    await prompt(h, "thanks");
    expect((await context(h)).join("\n")).toContain(HEADLINE);
  }, 60000);
  test("5 a blank workspace adds nothing", async () => {
    const h = await boot(installed("2.6.7", { notes: false }));
    await prompt(h, "prepare the release");
    expect(await context(h)).toEqual([]);
  }, 30000);
  test("6 only finished shell calls with a real exit code become receipts", async () => {
    const w = installed();
    const h = await boot(w);
    await shell(h, "c_noturn", { exitCode: 0 }, { sessionID: "ses_unknown" });
    await prompt(h, "prepare the release");
    await shell(h, "c_noexit", {});
    await shell(h, "c_error", { exitCode: 1 }, { status: "error" });
    await shell(h, "c_read", { exitCode: 0 }, { tool: "read" });
    await shell(h, "c_outside", { exitCode: 0 }, { input: { workdir: w.home } });
    await shell(h, "c_background", { exitCode: 0, shellID: "sh_1" });
    await shell(h, "c_signal", { exitCode: 0, signal: "SIGKILL" });
    await shell(h, "c_conflict", { exitCode: 0 }, { metadata: { exit: 1 } });
    expect(w.receipts().length).toBe(0);
    await shell(h, "c_fail", { exitCode: 1 }, { metadata: { exit: 1 } });
    expect(w.receipts().length).toBe(1);
    expect(w.receipts()[0]).toMatchObject({ command: "bun test", exitCode: 1 });
    await shell(h, "c_fail", { exitCode: 1 }, { metadata: { exit: 1 } });
    expect(w.receipts().length).toBe(1);
    await shell(h, "c_meta", {}, { tool: "bash", metadata: { exit: 0 } });
    expect(w.receipts().length).toBe(2);
  }, 90000);
  test("7 a missing binary or odd events never throw", async () => {
    const w = installed();
    rmSync(w.bin);
    const h = await boot(w);
    await prompt(h, "prepare the release");
    expect(await context(h)).toEqual([]);
    await shell(h, "c_x", { exitCode: 0 });
    for (const bad of [undefined, null, {}, { sessionID: 1 }]) {
      await h.session.prompt(bad);
      await h.session.context(bad);
      await h.after(bad);
    }
  }, 30000);
});

describe.if(posix)("0.9.1 doctor, MCP, version", () => {
  test("8 doctor passes a matching install and fails a mismatched one", () => {
    expect(installed("2.6.7").doctor().exitCode).toBe(0);
    const w = installed("1.19.5");
    expect(w.doctor().exitCode).toBe(0);
    const dir = join(w.lsHome, "config");
    const file = join(dir, readdirSync(dir).find((f) => f.startsWith("opencode-"))!);
    writeFileSync(file, readFileSync(file, "utf8").replace("1.19.5", "2.6.7"));
    const r = w.doctor();
    expect(r.exitCode).not.toBe(0);
    expect(r.stdout + r.stderr).toContain("opencode_plugin_api_mismatch");
  }, 60000);
  test("9 mcp install offers both OpenCode config shapes", () => {
    const w = world();
    const r = w.cli(["install", "--host", "mcp", "--workspace", w.ws, "--principal", "owner", "--bin", w.bin]);
    const { opencode, opencodeV2 } = JSON.parse(r.stdout).clientConfigs;
    const v2 = opencodeV2.mcp.servers["learning-scientist"];
    expect(v2.type).toBe("local");
    expect(v2.command).toEqual(opencode.mcp["learning-scientist"].command);
  }, 30000);
  test("10 version is current", () => {
    const w = world({ notes: false });
    expect(w.cli(["--version"]).stdout).toContain("0.10.0");
  });
});

describe.if(posix)("0.9.1 review round 1", () => {
  const undeclare = (w: World) => {
    const dir = join(w.lsHome, "config");
    const file = join(dir, readdirSync(dir).find((f) => f.startsWith("opencode-"))!);
    const config = JSON.parse(readFileSync(file, "utf8"));
    delete config.opencodeVersion;
    writeFileSync(file, JSON.stringify(config));
  };
  test("11 a 0.9.0 install without a declared version is neither failed nor rewritten", async () => {
    const w = installed("1.19.5");
    undeclare(w);
    const before = readFileSync(w.plugin, "utf8");
    const d = w.doctor();
    expect(d.exitCode).toBe(0);
    expect(d.stdout + d.stderr).toContain("opencode_host_version_undeclared");
    expect(d.stdout + d.stderr).not.toContain("opencode_plugin_api_mismatch");
    const again = w.install(null);
    expect(again.exitCode).toBe(0);
    expect(again.stdout).toContain("opencode_host_version_undeclared");
    expect(readFileSync(w.plugin, "utf8")).toBe(before);
    expect(w.install("2.6.7").exitCode).toBe(0);
    expect(typeof (await load(w))).toBe("object");
    expect(w.doctor().exitCode).toBe(0);
  }, 60000);
  test("12 flags on the event itself and a null exit code are not receipts", async () => {
    const w = installed();
    const h = await boot(w);
    await prompt(h, "prepare the release");
    const flags: Record<string, unknown>[] = [{ shellID: "s" }, { shellId: "s" }, { signal: "SIGTERM" }, { timedOut: true }, { timeout: true }, { killed: true }, { aborted: true }];
    for (const [i, flag] of flags.entries()) {
      await h.after({ tool: "shell", sessionID: "ses_091a", id: `f${i}`, input: { command: "bun test" }, status: "completed",
        result: { output: { exitCode: 0 }, metadata: { exit: 0 } }, ...flag });
    }
    await shell(h, "f_null", { exitCode: null }, { metadata: { exit: 0 } });
    expect(w.receipts().length).toBe(0);
  }, 90000);
  const slowBin = (w: World) => {
    const go = join(w.base, "go");
    writeFileSync(w.bin, `#!/bin/sh\nIN=$(cat)\ncase "$IN" in *slowpoke*) while [ ! -f "${go}" ]; do sleep 0.05; done; T=slow;; *quick*) T=fast;; *) exit 0;; esac\nprintf '{"text":"%s"}' "$T"\n`);
    chmodSync(w.bin, 0o755);
    return () => writeFileSync(go, "");
  };
  const ask = (h: Host, sessionID: string, messageID: string, text: string) =>
    h.session.prompt({ sessionID, messageID, prompt: { text, files: [] }, delivery: "steer" });
  test("13 notes follow prompt order and a redelivered prompt is not repeated", async () => {
    const w = installed();
    const release = slowBin(w);
    const h = await boot(w);
    const first = ask(h, "s", "m1", "slowpoke");
    await ask(h, "s", "m2", "quick");
    release();
    await first;
    await ask(h, "s", "m2", "quick");
    expect(await context(h, "s")).toEqual(["slow", "fast"]);
  }, 60000);
  test("14 a result for an evicted session is dropped", async () => {
    const w = installed();
    const release = slowBin(w);
    const h = await boot(w);
    const late = ask(h, "old", "m1", "slowpoke");
    const others = Array.from({ length: 256 }, (_, i) => ask(h, `n${i}`, `x${i}`, "nothing"));
    await Promise.all(others);
    release();
    await late;
    expect(await context(h, "old")).toEqual([]);
  }, 90000);
  test("15 the READMEs tell 0.9.0 users on 2.x to declare the version", () => {
    for (const name of ["README.md", "README.zh-CN.md", "README.zh-TW.md"]) {
      const oss = join(import.meta.dir, "../../docs/learning-scientist/oss/root", name);
      expect(readFileSync(existsSync(oss) ? oss : join(import.meta.dir, "../..", name), "utf8")).toContain("--host-version 2.");
    }
  });
});
