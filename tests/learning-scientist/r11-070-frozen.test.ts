// 0.7.0 frozen acceptance tests (design group, 0 model calls). Spec: docs/learning-scientist/product/r11-070-spec.md
import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { runClaudeHookEntry } from "../../src/learning-scientist/host/claude-code/hook-entry.ts";
import { loadM2Sidecar } from "../../src/learning-scientist/session/sidecar.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));
const posix = process.platform !== "win32";
const main = join(import.meta.dir, "../../src/learning-scientist/cli/main.ts");
const HEADLINE = "Check the page count before release.";

function world(opts: { notes?: boolean } = {}) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r070-")));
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
  const install = (apply = true) => raw(["install", "--host", "opencode", "--workspace", ws, "--principal", "owner", "--host-version", "1.19.5", "--bin", bin, ...(apply ? ["--apply"] : [])]);
  const uninstall = () => raw(["uninstall", "--host", "opencode", "--workspace", ws, "--apply"]);
  const receipts = () => withLearningStorage({ root: lsHome, forbiddenRoots: [fake] }, () => loadM2Sidecar(ws).executionReceipts ?? []);
  return { base, codexHome, home, ws, fake, lsHome, env, raw, cli, bin, plugin, install, uninstall, receipts };
}
type World = ReturnType<typeof world>;

async function load(w: World) {
  const mod = await import(w.plugin + "?v=" + Math.random());
  return mod.default({ directory: w.ws, worktree: w.ws });
}
let turn = 0;
async function prompt(hooks: any, text: string, sessionID = "ses_070a") {
  turn += 1;
  const messageID = `msg_070${turn}`;
  const output = { message: { id: messageID, sessionID, role: "user" }, parts: [{ id: `prt_u${turn}`, sessionID, messageID, type: "text", text }] as any[] };
  await hooks["chat.message"]({ sessionID }, output);
  return { messageID, added: output.parts.slice(1) };
}
const bash = (hooks: any, callID: string, metadata: Record<string, unknown>, extra: Record<string, unknown> = {}, tool = "bash", sessionID = "ses_070a") =>
  hooks["tool.execute.after"]({ tool, sessionID, callID, args: { command: "bun test", ...extra } }, { title: "bun test", output: "1 pass\n", metadata: { output: "1 pass\n", ...metadata } });

describe("0.7.0 OpenCode install", () => {
  test("1 preview writes nothing", () => {
    const w = world();
    const r = w.install(false);
    expect(r.exitCode).toBe(posix ? 0 : 2);
    expect(existsSync(join(w.ws, ".opencode"))).toBe(false);
  });
  test.if(posix)("2 apply writes one owned plugin and is idempotent", () => {
    const w = world();
    expect(w.install().exitCode).toBe(0);
    const text = readFileSync(w.plugin, "utf8");
    expect(text.split("\n")[0]).toContain("learning-scientist");
    expect(text).toContain(JSON.stringify(w.bin));
    expect(readdirSync(join(w.ws, ".opencode", "plugins"))).toEqual(["learning-scientist.js"]);
    expect(w.install().exitCode).toBe(0);
    expect(readFileSync(w.plugin, "utf8")).toBe(text);
    expect(w.raw(["doctor", "--host", "opencode", "--workspace", w.ws]).exitCode).toBe(0);
  });
  test.if(posix)("3 a foreign file is never overwritten or removed", () => {
    const w = world();
    mkdirSync(join(w.ws, ".opencode", "plugins"), { recursive: true });
    writeFileSync(w.plugin, "export default async () => ({});\n");
    expect(w.install().exitCode).not.toBe(0);
    w.uninstall();
    expect(readFileSync(w.plugin, "utf8")).toBe("export default async () => ({});\n");
  });
  test.if(posix)("4 uninstall removes only ours", () => {
    const w = world();
    const other = join(w.ws, ".opencode", "plugins", "other.js");
    mkdirSync(join(w.ws, ".opencode", "plugins"), { recursive: true });
    writeFileSync(other, "// mine\n");
    expect(w.install().exitCode).toBe(0);
    expect(w.uninstall().exitCode).toBe(0);
    expect(existsSync(w.plugin)).toBe(false);
    expect(readFileSync(other, "utf8")).toBe("// mine\n");
  });
});

describe.if(posix)("0.7.0 OpenCode runtime", () => {
  test("5 a prompt gets one synthetic part with the matching note", async () => {
    const w = world();
    expect(w.install().exitCode).toBe(0);
    const hooks = await load(w);
    const r = await prompt(hooks, "prepare the release");
    expect(r.added.length).toBe(1);
    const part = r.added[0];
    expect(part).toMatchObject({ type: "text", synthetic: true, sessionID: "ses_070a", messageID: r.messageID });
    expect(part.id.startsWith("prt_")).toBe(true);
    expect(part.text).toContain(HEADLINE);
  }, 30000);
  test("6 a blank workspace adds nothing and creates no notebook", async () => {
    const w = world({ notes: false });
    w.install();
    if (!existsSync(w.plugin)) return;
    const before = existsSync(join(w.lsHome, "workspaces")) ? readdirSync(join(w.lsHome, "workspaces")) : [];
    const r = await prompt(await load(w), "prepare the release");
    expect(r.added).toEqual([]);
    expect(existsSync(join(w.lsHome, "workspaces")) ? readdirSync(join(w.lsHome, "workspaces")) : []).toEqual(before);
  }, 30000);
  test("7 the user's recall budget applies", async () => {
    const w = world();
    for (let i = 0; i < 12; i++) {
      w.cli(["remember", "--workspace", w.ws, "--principal", "owner", "--key", `rule.long${i}`, "--summary", `Release step ${i}: ${"confirm the signed artifact and its checksum. ".repeat(5)}done.`, "--tags", "release", "--apply"]);
    }
    expect(w.install().exitCode).toBe(0);
    const hooks = await load(w);
    const wide = await prompt(hooks, "prepare the release", "ses_wide");
    expect(Buffer.byteLength(wide.added[0].text, "utf8")).toBeGreaterThan(2000);
    writeFileSync(join(w.lsHome, "ui-settings.json"), JSON.stringify({ schemaVersion: 1, recallBudgetBytes: 2000 }));
    const narrow = await prompt(hooks, "prepare the release", "ses_narrow");
    expect(narrow.added.length).toBe(1);
    expect(Buffer.byteLength(narrow.added[0].text, "utf8")).toBeLessThanOrEqual(2000);
  }, 60000);
  test("8 bash results become receipts only with a real exit code", async () => {
    const w = world();
    expect(w.install().exitCode).toBe(0);
    const hooks = await load(w);
    await bash(hooks, "call_noturn", { exit: 0 }, {}, "bash", "ses_unknown");
    await prompt(hooks, "prepare the release");
    await bash(hooks, "call_noexit", {});
    await bash(hooks, "call_read", { exit: 0 }, {}, "read");
    await bash(hooks, "call_outside", { exit: 0 }, { workdir: w.home });
    expect(w.receipts().length).toBe(0);
    await bash(hooks, "call_ok", { exit: 3 });
    const got = w.receipts();
    expect(got.length).toBe(1);
    expect(got[0]).toMatchObject({ command: "bun test", exitCode: 3 });
    await bash(hooks, "call_ok", { exit: 3 });
    expect(w.receipts().length).toBe(1);
  }, 60000);
  test("8b one call is one receipt, whatever turn it is redelivered in", async () => {
    const w = world();
    expect(w.install().exitCode).toBe(0);
    const hooks = await load(w);
    await prompt(hooks, "prepare the release");
    await bash(hooks, "call_1", { exit: 3 });
    await prompt(hooks, "and check the release again");
    await bash(hooks, "call_1", { exit: 3 });
    expect(w.receipts().length).toBe(1);
    const output = { message: { sessionID: "ses_070a", role: "user" }, parts: [{ type: "text", text: "no id" }] };
    await hooks["chat.message"]({ sessionID: "ses_070a" }, output);
    await bash(hooks, "call_2", { exit: 0 });
    expect(w.receipts().length).toBe(1);
    const restarted = await load(w);
    await prompt(restarted, "prepare the release");
    await bash(restarted, "call_1", { exit: 3 });
    expect(w.receipts().length).toBe(1);
  }, 60000);
  test("9 a missing binary never throws", async () => {
    const w = world();
    expect(w.install().exitCode).toBe(0);
    rmSync(w.bin);
    const hooks = await load(w);
    const r = await prompt(hooks, "prepare the release");
    expect(r.added).toEqual([]);
    await bash(hooks, "call_x", { exit: 0 });
  }, 30000);
  test("10 the hook command is quiet on junk", () => {
    const w = world();
    expect(w.install().exitCode).toBe(0);
    for (const stdinText of ["", "not json", "[]", "{}"]) {
      const r = w.raw(["hook", "opencode", "--config", "/nonexistent.json"], { stdinText });
      expect(r.exitCode).toBe(0);
      expect(r.stdout).toBe("");
      expect(r.stderr).toBe("");
    }
  });
});

describe("0.7.0 Grok Build", () => {
  function claude(w: World, env: Record<string, string>, extra: Record<string, unknown>, id: string) {
    const cfg = join(w.base, "claude-hook.json");
    writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, workspace: w.ws, authenticatedPrincipal: "owner", claudeCodeVersion: "2.1.340" }));
    return runClaudeHookEntry({
      argv: ["--config", cfg],
      forbiddenRoots: [w.fake],
      env: { ...w.env, ...env },
      stdinText: JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "s070", prompt_id: id, cwd: w.ws, prompt: "prepare the release", transcript_path: join(w.base, "t.jsonl"), permission_mode: "default", ...extra }),
    });
  }
  test("11 the Claude hook stays silent only when Grok is running it", () => {
    const w = world();
    const grok = claude(w, { GROK_HOOK_EVENT: "user_prompt_submit" }, { hookEventName: "user_prompt_submit" }, "p1");
    expect(grok.stdout).toBe("");
    expect(grok.deliveryId).toBeNull();
    expect(grok.reason).toBe("foreign_host");
    for (const [env, extra, id] of [[{ GROK_HOOK_EVENT: "user_prompt_submit" }, {}, "p2"], [{}, { hookEventName: "x" }, "p3"], [{}, {}, "p4"]] as const) {
      expect(claude(w, env, extra, id).stdout).toContain(HEADLINE);
    }
  });
  test("12 mcp install offers a pasteable Grok config", () => {
    const w = world();
    const r = w.cli(["install", "--host", "mcp", "--workspace", w.ws, "--principal", "owner", "--bin", w.bin]);
    const toml = JSON.parse(r.stdout).clientConfigs.grok.toml as string;
    const parsed = Bun.TOML.parse(toml) as any;
    const server = parsed.mcp_servers["learning-scientist"];
    expect(server.command).toBe(w.bin);
    expect(server.args[0]).toBe("mcp");
  });
});

describe.if(posix)("0.7.0 Codex managed block", () => {
  const setup = () => {
    const w = world();
    const codex = (cmd: "install" | "uninstall") =>
      w.raw([cmd, "--host", "codex", "--workspace", w.ws, ...(cmd === "install" ? ["--principal", "owner", "--bin", w.bin, "--host-version", "0.179.0"] : []), "--apply"]);
    expect(codex("install").exitCode).toBe(0);
    return { w, codex, file: join(w.codexHome, "config.toml") };
  };
  test("16 tables Codex or the user wrote inside the block are kept, not treated as a conflict", () => {
    const { codex, file } = setup();
    const tables = [
      '[hooks.state]', '',
      '[hooks.state."/home/u/.codex/config.toml:user_prompt_submit:0:0"]', 'trusted_hash = "sha256:abc"', 'enabled = true', '',
      '[projects."/home/u/git-hooks"]', 'trust_level = "trusted"', '',
      '[mcp_servers.hooks-helper]', 'command = "helper"', 'args = ["--x"]', '',
    ].join("\n");
    const text = readFileSync(file, "utf8");
    const end = text.indexOf("# <<< learning-scientist");
    writeFileSync(file, text.slice(0, end) + tables + text.slice(end));
    const want = (Bun.TOML.parse(readFileSync(file, "utf8")) as any);
    for (const cmd of ["install", "install", "uninstall"] as const) {
      expect(codex(cmd).exitCode).toBe(0);
      const got = Bun.TOML.parse(readFileSync(file, "utf8")) as any;
      expect(got.hooks.state).toEqual(want.hooks.state);
      expect(got.projects).toEqual(want.projects);
      expect(got.mcp_servers).toEqual(want.mcp_servers);
    }
  });
});
