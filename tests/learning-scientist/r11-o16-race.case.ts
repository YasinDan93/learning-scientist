// r11 O1.6 internal race/injection helper. Run ONLY by r11-o16-internal.test.ts in an isolated
// `bun test` child process because it mocks cli/fs-write.ts process-wide.
// Never collected directly by `bun run test` (filename ends in .case.ts).
// Offline, zero model calls, zero network, never touches real home dirs.

import { expect, mock, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";

const LS = process.env.O16_INT_LS!;
const ROOT = realpathSync(process.env.O16_INT_ROOT!);
const FS_WRITE = join(LS, "cli/fs-write.ts");
const real = { ...(await import(FS_WRITE)) };
const CC_VER = "2.1.340";
const CODEX_VER = "0.174.0-alpha.17";
const NOW_MS = Date.UTC(2026, 11, 14, 9, 0, 0);

let arm: { match: (p: string) => boolean; before: () => void; fail: boolean } | null = null;
mock.module(FS_WRITE, () => ({
  ...real,
  atomicWriteFile: (p: string, content: string, mode: number) => {
    if (arm !== null && arm.match(p)) {
      const a = arm;
      arm = null;
      a.before();
      if (a.fail) {
        throw new Error("injected_write_failure");
      }
    }
    real.atomicWriteFile(p, content, mode);
  },
}));

const { runLearningScientistCli } = await import(join(LS, "cli/main.ts"));
const loc = await import(join(LS, "session/storage-locator.ts"));

function trySymlink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP" || code === "ENOSYS") {
      console.warn(`[SKIP] symlink creation not permitted (${String(code)}): ${linkPath}`);
      return false;
    }
    throw err;
  }
}

function mkCase(tag: string) {
  const root = join(ROOT, tag);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const ft = join(root, "ft");
  const ls = join(root, "ls");
  const cc = join(root, "cc");
  const codexHome = join(root, "codex");
  for (const d of [home, ws, ft, cc, codexHome, join(ls, "bin")]) {
    mkdirSync(d, { recursive: true });
  }
  writeFileSync(join(ls, "bin", "learning-scientist"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(ls, "bin", "learning-scientist"), 0o755);
  const env = {
    HOME: home,
    CLAUDE_CONFIG_DIR: cc,
    CODEX_HOME: codexHome,
    LEARNING_SCIENTIST_HOME: ls,
  };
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
  const codexToml = join(codexHome, "config.toml");
  return { root, ws, ls, cc, codexHome, run, hookCfg, rec, mcp, lock, settings, codexToml };
}

test("rollback preserves foreign-modified install record, hook config, and mcp.json (one case each)", () => {
  // 1. Foreign-modified install record is preserved while hook config & mcp.json roll back.
  {
    const c = mkCase("rb-rec");
    const foreign = '{"schemaVersion":1,"host":"claude-code","commands":["foreign-rec"]}\n';
    arm = { match: (p) => p === c.settings, fail: true, before: () => writeFileSync(c.rec, foreign) };
    const r = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]);
    expect([r.exitCode, JSON.parse(r.stdout).error]).toEqual([2, "write_failed"]);
    expect([readFileSync(c.rec, "utf8"), existsSync(c.hookCfg), existsSync(c.mcp), existsSync(c.lock)]).toEqual([foreign, false, false, false]);
  }

  // 2. Foreign-modified hook config is preserved while install record, installed/ dir, and mcp.json roll back.
  {
    const c = mkCase("rb-hook");
    const foreign = '{"foreign":"hook-config"}\n';
    arm = { match: (p) => p === c.settings, fail: true, before: () => writeFileSync(c.hookCfg, foreign) };
    const r = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]);
    expect([r.exitCode, JSON.parse(r.stdout).error]).toEqual([2, "write_failed"]);
    expect([readFileSync(c.hookCfg, "utf8"), existsSync(c.rec), existsSync(join(c.ls, "config", "installed")), existsSync(c.mcp), existsSync(c.lock)]).toEqual([foreign, false, false, false, false]);
  }

  // 3. Foreign-modified mcp.json is preserved while install record, installed/ dir, and hook config roll back.
  {
    const c = mkCase("rb-mcp");
    const foreign = '{"schemaVersion":1,"workspaces":[{"path":"/other","authenticatedPrincipal":"other"}]}\n';
    arm = { match: (p) => p === c.settings, fail: true, before: () => writeFileSync(c.mcp, foreign) };
    const r = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]);
    expect([r.exitCode, JSON.parse(r.stdout).error]).toEqual([2, "write_failed"]);
    expect([readFileSync(c.mcp, "utf8"), existsSync(c.rec), existsSync(join(c.ls, "config", "installed")), existsSync(c.hookCfg), existsSync(c.lock)]).toEqual([foreign, false, false, false, false]);
  }
});

test("releaseInstallLock never removes a lock replaced by another token, directory, or symlink", () => {
  // 1. Replaced with a different token (both on install success and on install failure).
  for (const fail of [false, true] as const) {
    const c = mkCase(`foreign-token-${fail}`);
    const foreignLock = '{"schemaVersion":1,"pid":999999,"token":"other-holder-token"}\n';
    arm = {
      match: (p) => p === c.settings,
      fail,
      before: () => {
        rmSync(c.lock, { force: true });
        writeFileSync(c.lock, foreignLock, { mode: 0o600 });
      },
    };
    const r = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]);
    expect(r.exitCode).toBe(fail ? 2 : 0);
    expect([existsSync(c.lock), readFileSync(c.lock, "utf8")]).toEqual([true, foreignLock]);
  }

  // 2. Replaced with a directory.
  {
    const c = mkCase("foreign-dir");
    arm = {
      match: (p) => p === c.settings,
      fail: false,
      before: () => {
        rmSync(c.lock, { force: true });
        mkdirSync(c.lock);
      },
    };
    expect(c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]).exitCode).toBe(0);
    expect(lstatSync(c.lock).isDirectory()).toBe(true);
  }

  // 3. Replaced with a symlink.
  {
    const c = mkCase("foreign-link");
    const ext = join(c.root, "ext-lock-target");
    writeFileSync(ext, "do-not-delete\n");
    let linked = false;
    arm = {
      match: (p) => p === c.settings,
      fail: false,
      before: () => {
        rmSync(c.lock, { force: true });
        linked = trySymlink(ext, c.lock);
      },
    };
    expect(c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]).exitCode).toBe(0);
    if (linked) {
      expect([lstatSync(c.lock).isSymbolicLink(), readFileSync(ext, "utf8")]).toEqual([true, "do-not-delete\n"]);
    }
  }
});

test("lock mode is strictly 0600 even under umask 000, and Codex holds the lock during apply", () => {
  // 1. umask 000 -> lock mode is still 0600 with valid JSON payload {schemaVersion:1, pid, token}.
  if (process.platform !== "win32") {
    const c = mkCase("umask000");
    const prevMask = process.umask(0o000);
    const obs: { mode: number; doc: Record<string, unknown> | null } = { mode: -1, doc: null };
    try {
      arm = {
        match: (p) => p === c.hookCfg,
        fail: false,
        before: () => {
          obs.mode = lstatSync(c.lock).mode & 0o777;
          obs.doc = JSON.parse(readFileSync(c.lock, "utf8")) as Record<string, unknown>;
        },
      };
      const r = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]);
      expect(r.exitCode).toBe(0);
    } finally {
      process.umask(prevMask);
    }
    expect(obs.mode).toBe(0o600);
    expect(obs.doc?.schemaVersion).toBe(1);
    expect(typeof obs.doc?.pid).toBe("number");
    expect(typeof obs.doc?.token === "string" && (obs.doc.token as string).length > 0).toBe(true);
    expect(existsSync(c.lock)).toBe(false);
  }

  // 2. Codex install --apply holds install.lock, blocking overlapping Codex install & uninstall, then releases it.
  {
    const c = mkCase("codex-lock");
    const overlaps: { inst: Record<string, unknown> | null; un: Record<string, unknown> | null } = {
      inst: null,
      un: null,
    };
    arm = {
      match: (p) => p === c.codexToml,
      fail: false,
      before: () => {
        expect(existsSync(c.lock)).toBe(true);
        const r1 = c.run(["install", "--host", "codex", "--workspace", c.ws, "--principal", "owner", "--host-version", CODEX_VER, "--apply"]);
        const r2 = c.run(["uninstall", "--host", "codex", "--workspace", c.ws, "--apply"]);
        overlaps.inst = { code: r1.exitCode, out: JSON.parse(r1.stdout) };
        overlaps.un = { code: r2.exitCode, out: JSON.parse(r2.stdout) };
      },
    };
    const r = c.run(["install", "--host", "codex", "--workspace", c.ws, "--principal", "owner", "--host-version", CODEX_VER, "--apply"]);
    expect(r.exitCode).toBe(0);
    expect(overlaps.inst).toEqual({ code: 2, out: { action: "install", error: "install_in_progress", lockPath: c.lock } });
    expect(overlaps.un).toEqual({ code: 2, out: { action: "uninstall", error: "install_in_progress", lockPath: c.lock } });
    expect(existsSync(c.lock)).toBe(false);
    expect(readdirSync(join(c.ls, "config")).includes("install.lock")).toBe(false);
  }
});
