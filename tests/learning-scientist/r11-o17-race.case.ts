// r11 O1.7 internal race/injection helper. Run ONLY by r11-o17-internal.test.ts in an isolated
// `bun test` child process because it mocks cli/host-config.ts process-wide.
// Never collected directly by `bun run test` (filename ends in .case.ts).
// Offline, zero model calls, zero network, never touches real home dirs.

import { expect, mock, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const LS = process.env.O17_INT_LS!;
const ROOT = realpathSync(process.env.O17_INT_ROOT!);
const HC = join(LS, "cli/host-config.ts");
const real = { ...(await import(HC)) };
const CC_VER = "2.1.340";
const NOW_MS = Date.UTC(2026, 11, 16, 8, 0, 0);

let onFirstMerge: (() => void) | null = null;
let onFirstRemove: (() => void) | null = null;
let secondMergeError: string | null = null;
let secondRemoveError: string | null = null;
let mergeCount = 0;
let removeCount = 0;

function resetHooks(): void {
  onFirstMerge = null;
  onFirstRemove = null;
  secondMergeError = null;
  secondRemoveError = null;
  mergeCount = 0;
  removeCount = 0;
}

mock.module(HC, () => ({
  ...real,
  mergeHostConfig: (input: unknown) => {
    mergeCount += 1;
    if (mergeCount === 2 && secondMergeError !== null) {
      return { ok: false, error: secondMergeError };
    }
    const res = real.mergeHostConfig(input);
    if (mergeCount === 1 && onFirstMerge !== null) {
      const fn = onFirstMerge;
      onFirstMerge = null;
      fn();
    }
    return res;
  },
  removeHostConfig: (input: unknown) => {
    removeCount += 1;
    if (removeCount === 2 && secondRemoveError !== null) {
      return { ok: false, error: secondRemoveError };
    }
    const res = real.removeHostConfig(input);
    if (removeCount === 1 && onFirstRemove !== null) {
      const fn = onFirstRemove;
      onFirstRemove = null;
      fn();
    }
    return res;
  },
}));

const { runLearningScientistCli } = await import(join(LS, "cli/main.ts"));
const loc = await import(join(LS, "session/storage-locator.ts"));

function mkCase(tag: string) {
  const root = join(ROOT, tag);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const ft = join(root, "ft");
  const ls = join(root, "ls");
  const cc = join(root, "cc");
  for (const d of [home, ws, ft, cc, join(ls, "bin")]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(ls, "bin", "learning-scientist"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(ls, "bin", "learning-scientist"), 0o755);
  const mkBin = (name: string) => {
    const p = join(root, name);
    writeFileSync(p, "#!/bin/sh\nexit 0\n");
    chmodSync(p, 0o755);
    return p;
  };
  const env = { HOME: home, CLAUDE_CONFIG_DIR: cc, LEARNING_SCIENTIST_HOME: ls };
  const run = (argv: string[]) =>
    runLearningScientistCli({
      argv,
      env,
      forbiddenRoots: [ft],
      now: () => NOW_MS,
      confirm: () => null,
    });
  const ns = loc.workspaceProjectNamespace(realpathSync(ws));
  const hookCfg = join(ls, "config", `claude-code-${ns}.json`);
  const rec = join(ls, "config", "installed", `claude-code-${ns}.json`);
  const mcp = join(ls, "config", "mcp.json");
  const lock = join(ls, "config", "install.lock");
  const settings = join(cc, "settings.json");
  return { root, ws, ls, cc, mkBin, run, hookCfg, rec, mcp, lock, settings };
}

test("W-1 ownership changed before lock (record rolled back) is recomputed for both uninstall and install", () => {
  // 1. Uninstall: pre-lock record names bin-new while settings has bin-old; record rolls back to bin-old before lock.
  {
    resetHooks();
    const c = mkCase("own-uninstall");
    const binOld = c.mkBin("bin-old");
    expect(
      c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--bin", binOld, "--apply"]).exitCode,
    ).toBe(0);
    const oldRecText = readFileSync(c.rec, "utf8");
    const staleRecText = oldRecText.split("bin-old").join("bin-new");
    writeFileSync(c.rec, staleRecText);

    resetHooks();
    onFirstRemove = () => writeFileSync(c.rec, oldRecText);
    const u = c.run(["uninstall", "--host", "claude-code", "--workspace", c.ws, "--apply"]);
    const out = JSON.parse(u.stdout) as { hostConfigChange: string; removedFiles: string[] };
    expect([u.exitCode, out.hostConfigChange, out.removedFiles, removeCount]).toEqual([0, "removed", [c.hookCfg], 2]);
    expect([readFileSync(c.settings, "utf8").includes("bin-old"), existsSync(c.hookCfg), existsSync(c.rec), existsSync(c.lock)]).toEqual([
      false,
      false,
      false,
      false,
    ]);
  }

  // 2. Install: pre-lock record names bin-new while settings has bin-old; record rolls back to bin-old before lock.
  {
    resetHooks();
    const c = mkCase("own-install");
    const binOld = c.mkBin("bin-old");
    const binOther = c.mkBin("bin-other");
    expect(
      c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--bin", binOld, "--apply"]).exitCode,
    ).toBe(0);
    const oldRecText = readFileSync(c.rec, "utf8");
    const staleRecText = oldRecText.split("bin-old").join("bin-new");
    writeFileSync(c.rec, staleRecText);

    resetHooks();
    onFirstMerge = () => writeFileSync(c.rec, oldRecText);
    const r = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--bin", binOther, "--apply"]);
    const out = JSON.parse(r.stdout) as { hostConfigChange: string };
    expect([r.exitCode, out.hostConfigChange, mergeCount]).toEqual([0, "updated", 2]);
    const settingsText = readFileSync(c.settings, "utf8");
    expect([settingsText.includes("bin-old"), settingsText.includes("bin-other"), existsSync(c.lock)]).toEqual([false, true, false]);
  }
});

test("W-1 uninstall removedFiles matches actual disk state when hook config appears or disappears before lock", () => {
  // 1. Hook config appears after pre-lock planning and before lock acquisition.
  {
    resetHooks();
    const c = mkCase("hook-appears");
    const binA = c.mkBin("bin-a");
    expect(
      c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--bin", binA, "--apply"]).exitCode,
    ).toBe(0);
    const savedHookCfg = readFileSync(c.hookCfg, "utf8");
    rmSync(c.hookCfg);

    resetHooks();
    onFirstRemove = () => writeFileSync(c.hookCfg, savedHookCfg);
    const u = c.run(["uninstall", "--host", "claude-code", "--workspace", c.ws, "--apply"]);
    const out = JSON.parse(u.stdout) as { hostConfigChange: string; removedFiles: string[] };
    expect([u.exitCode, out.hostConfigChange, out.removedFiles, existsSync(c.hookCfg), existsSync(c.lock)]).toEqual([
      0,
      "removed",
      [c.hookCfg],
      false,
      false,
    ]);
  }

  // 2. Hook config disappears after pre-lock planning and before lock acquisition.
  {
    resetHooks();
    const c = mkCase("hook-disappears");
    const binA = c.mkBin("bin-a");
    expect(
      c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--bin", binA, "--apply"]).exitCode,
    ).toBe(0);

    resetHooks();
    onFirstRemove = () => rmSync(c.hookCfg, { force: true });
    const u = c.run(["uninstall", "--host", "claude-code", "--workspace", c.ws, "--apply"]);
    const out = JSON.parse(u.stdout) as { hostConfigChange: string; removedFiles: string[] };
    expect([u.exitCode, out.hostConfigChange, out.removedFiles, existsSync(c.hookCfg), existsSync(c.lock)]).toEqual([
      0,
      "removed",
      [],
      false,
      false,
    ]);
  }
});

test("W-1 post-lock plan error writes nothing and releases lock (install conflict, uninstall conflict, hook config becomes dir)", () => {
  // 1. Install: post-lock mergeHostConfig returns host_config_conflict -> zero files written, lock released.
  {
    resetHooks();
    const c = mkCase("err-install-conflict");
    writeFileSync(c.settings, '{"keep":true}\n');
    secondMergeError = "host_config_conflict";
    const r = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]);
    expect([r.exitCode, JSON.parse(r.stdout).error, mergeCount]).toEqual([2, "host_config_conflict", 2]);
    expect([readFileSync(c.settings, "utf8"), existsSync(c.hookCfg), existsSync(c.mcp), existsSync(c.rec), existsSync(c.lock)]).toEqual([
      '{"keep":true}\n',
      false,
      false,
      false,
      false,
    ]);
  }

  // 2. Uninstall: post-lock removeHostConfig returns host_config_conflict -> zero files deleted/changed, lock released.
  {
    resetHooks();
    const c = mkCase("err-uninstall-conflict");
    const binA = c.mkBin("bin-a");
    expect(
      c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--bin", binA, "--apply"]).exitCode,
    ).toBe(0);
    const beforeSettings = readFileSync(c.settings, "utf8");
    const beforeHookCfg = readFileSync(c.hookCfg, "utf8");
    const beforeRec = readFileSync(c.rec, "utf8");

    resetHooks();
    secondRemoveError = "host_config_conflict";
    const u = c.run(["uninstall", "--host", "claude-code", "--workspace", c.ws, "--apply"]);
    expect([u.exitCode, JSON.parse(u.stdout).error, removeCount]).toEqual([2, "host_config_conflict", 2]);
    expect([readFileSync(c.settings, "utf8"), readFileSync(c.hookCfg, "utf8"), readFileSync(c.rec, "utf8"), existsSync(c.lock)]).toEqual([
      beforeSettings,
      beforeHookCfg,
      beforeRec,
      false,
    ]);
  }

  // 3. Uninstall: hook config turns into a directory before lock -> write_failed, host config & record untouched, lock released.
  {
    resetHooks();
    const c = mkCase("err-uninstall-hookdir");
    const binA = c.mkBin("bin-a");
    expect(
      c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--bin", binA, "--apply"]).exitCode,
    ).toBe(0);
    const beforeSettings = readFileSync(c.settings, "utf8");
    const beforeRec = readFileSync(c.rec, "utf8");

    resetHooks();
    onFirstRemove = () => {
      rmSync(c.hookCfg, { force: true });
      mkdirSync(c.hookCfg);
    };
    const u = c.run(["uninstall", "--host", "claude-code", "--workspace", c.ws, "--apply"]);
    expect([u.exitCode, JSON.parse(u.stdout).error]).toEqual([2, "write_failed"]);
    expect([readFileSync(c.settings, "utf8"), readFileSync(c.rec, "utf8"), existsSync(c.lock)]).toEqual([
      beforeSettings,
      beforeRec,
      false,
    ]);
  }
});
