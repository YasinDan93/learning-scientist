// r11 O1.5 internal boundary tests (Handoff §4.8).
// Offline, zero model calls, zero network access, never runs real hosts, never touches real home dirs.
// Self-contained so all tests pass both in the main repo and in the exported OSS package.
// All assertions after deleting/modifying -wal/-shm run in fresh Bun and Node child processes.
// Symlink and read-only directory assertions detect environment support and explicitly skip with notice if disallowed.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { externalWorkspaceDir } from "../../src/learning-scientist/session/storage-locator.ts";
import { workspaceProjectNamespace } from "../../src/learning-scientist/session/sidecar.ts";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "../../src/learning-scientist/store/sqlite-repository.ts";
import { removeDirWithRetry } from "./helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const LS_DIR = join(REPO_ROOT, "src/learning-scientist");
const NOW_MS = Date.UTC(2026, 11, 12, 9, 0, 0);
const CC_VER = "2.1.340";
const AGY_VER = "1.4.10";

const createdDirs: string[] = [];
afterEach(() => {
  while (createdDirs.length > 0) {
    const d = createdDirs.pop()!;

    removeDirWithRetry(d);
  }
});

interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly ws: string;
  readonly lsHome: string;
  readonly fakeTmp: string;
  readonly ccDir: string;
  readonly env: Record<string, string>;
}

function makeSandbox(tag: string): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `o15-int-${tag}-`)));
  createdDirs.push(root);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const fakeTmp = join(root, "forbidden-tmp");
  const lsHome = join(root, "ls-home");
  const ccDir = join(root, "claude-cfg");
  for (const d of [home, ws, fakeTmp, ccDir, join(lsHome, "bin")]) {
    mkdirSync(d, { recursive: true });
  }
  const bin = join(lsHome, "bin", "learning-scientist");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  return {
    root,
    home,
    ws,
    lsHome,
    fakeTmp,
    ccDir,
    env: {
      HOME: home,
      CLAUDE_CONFIG_DIR: ccDir,
      LEARNING_SCIENTIST_HOME: lsHome,
    },
  };
}

function makeCustomBin(sb: Sandbox, name: string): string {
  const p = join(sb.root, name);
  writeFileSync(p, "#!/bin/sh\nexit 0\n");
  chmodSync(p, 0o755);
  return p;
}

function runCli(sb: Sandbox, argv: readonly string[], answer: string | null = null) {
  return runLearningScientistCli({
    argv,
    env: sb.env,
    forbiddenRoots: [sb.fakeTmp],
    now: () => NOW_MS,
    confirm: () => answer,
  });
}

function tryCreateSymlink(target: string, linkPath: string): boolean {
  try {
    symlinkSync(target, linkPath);
    return true;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "EPERM" || code === "EACCES" || code === "ENOTSUP" || code === "ENOSYS") {
      console.warn(`[SKIP] symlink creation not permitted in this environment (${String(code)}): ${linkPath}`);
      return false;
    }
    throw err;
  }
}

function canEnforceReadOnlyDir(probeParent: string): boolean {
  if (process.platform === "win32") {
    console.warn("[SKIP] POSIX 0500 read-only directory enforcement not available on win32");
    return false;
  }
  const dir = join(probeParent, "_ro-probe");
  mkdirSync(dir, { recursive: true });
  chmodSync(dir, 0o500);
  try {
    writeFileSync(join(dir, "x"), "1");
    console.warn("[SKIP] read-only directory (0500) is still writable in this environment (e.g. running as root)");
    return false;
  } catch {
    return true;
  } finally {
    chmodSync(dir, 0o700);
    removeDirWithRetry(dir);
  }
}

function shaFile(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function snapshotTree(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {};
  if (!existsSync(rootDir)) return out;
  const walk = (rel: string) => {
    const abs = rel.length > 0 ? join(rootDir, rel) : rootDir;
    for (const name of readdirSync(abs).sort()) {
      const childRel = rel.length > 0 ? `${rel}/${name}` : name;
      const full = join(abs, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) out[childRel] = "link";
      else if (st.isDirectory()) {
        out[childRel] = "dir";
        walk(childRel);
      } else {
        out[childRel] = `${(st.mode & 0o777).toString(8)}:${shaFile(full)}`;
      }
    }
  };
  walk("");
  return out;
}

function runNodeOrBunScript(runtime: "bun" | "node", scriptPath: string, extraEnv: Record<string, string> = {}) {
  const args = runtime === "node" ? ["--experimental-strip-types", "--no-warnings", scriptPath] : [scriptPath];
  return spawnSync(runtime, args, {
    encoding: "utf8",
    env: { PATH: process.env.PATH ?? "", ...extraEnv },
  });
}

function prepareWalFramesInChild(dbPath: string, opts: { readonly setVersion?: number; readonly removeShm: boolean }) {
  const verSql =
    opts.setVersion !== undefined
      ? `d.exec("DELETE FROM schema_migrations;");` +
        Array.from({ length: opts.setVersion }, (_, i) => i + 1)
          .map((v) => `d.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (${v}, ${NOW_MS});");`)
          .join("")
      : "";
  const code =
    `const { Database } = require("bun:sqlite"); const fs = require("node:fs"); const p = ${JSON.stringify(dbPath)};` +
    `const d = new Database(p); ${verSql}` +
    `d.exec("PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0;");` +
    `d.exec("UPDATE schema_migrations SET applied_at = applied_at + 1 WHERE version = 1;");` +
    `const wal = fs.readFileSync(p + "-wal"); const shm = fs.existsSync(p + "-shm") ? fs.readFileSync(p + "-shm") : null; d.close();` +
    `fs.writeFileSync(p + "-wal", wal);` +
    (opts.removeShm
      ? `fs.rmSync(p + "-shm", { force: true });`
      : `if (shm) fs.writeFileSync(p + "-shm", shm);`);
  const r = spawnSync("bun", ["-e", code], { encoding: "utf8" });
  expect([r.status, r.stderr, lstatSync(`${dbPath}-wal`).size > 0, existsSync(`${dbPath}-shm`)]).toEqual([
    0,
    "",
    true,
    !opts.removeShm,
  ]);
}

function dropSideFilesAndZeroWalInChild(dbPath: string) {
  const code =
    `const { Database } = require("bun:sqlite"); const fs = require("node:fs"); const p = ${JSON.stringify(dbPath)};` +
    `const d = new Database(p); d.exec("PRAGMA wal_checkpoint(TRUNCATE);"); d.close();` +
    `for (const s of ["-wal", "-shm", "-journal"]) fs.rmSync(p + s, { force: true });` +
    `fs.writeFileSync(p + "-wal", "");`;
  const r = spawnSync("bun", ["-e", code], { encoding: "utf8" });
  expect([r.status, r.stderr, lstatSync(`${dbPath}-wal`).size, existsSync(`${dbPath}-shm`)]).toEqual([
    0,
    "",
    0,
    false,
  ]);
}

describe.skipIf(process.platform === "win32")("r11 O1.5 internal tests", () => {
  test("O15-INT-01 V-1 Step 4 install-record failures (dir symlink/file, record dir/symlink, record write failure) on first install and reinstall", () => {
    const canRo = canEnforceReadOnlyDir(makeSandbox("01-probe").root);

    // 1. installed/ dir is a symlink (first install + reinstall)
    for (const mode of ["first", "reinstall"] as const) {
      const sb = makeSandbox(`01-dirlink-${mode}`);
      const binA = makeCustomBin(sb, "bin-a");
      const binB = makeCustomBin(sb, "bin-b");
      const settings = join(sb.ccDir, "settings.json");
      writeFileSync(settings, '{\n  "theme": "light"\n}\n');
      const cfgDir = join(sb.lsHome, "config");
      const installedDir = join(cfgDir, "installed");
      const outside = join(sb.root, "outside-installed");
      mkdirSync(outside, { recursive: true });

      let priorCfg: string | null = null;
      let priorMcp: string | null = null;
      let hookCfgPath = join(cfgDir, `claude-code-${workspaceProjectNamespace(realpathSync(sb.ws))}.json`);
      const mcpPath = join(cfgDir, "mcp.json");

      if (mode === "reinstall") {
        const first = runCli(sb, [
          "install",
          "--host",
          "claude-code",
          "--workspace",
          sb.ws,
          "--principal",
          "owner",
          "--host-version",
          CC_VER,
          "--bin",
          binA,
          "--apply",
        ]);
        expect(first.exitCode).toBe(0);
        hookCfgPath = JSON.parse(first.stdout).hookConfigPath as string;
        // Replace mcp.json without sb.ws so reinstall triggers mcp.json update, and set custom mode 0640.
        const wsOther = join(sb.root, "other-ws");
        mkdirSync(wsOther);
        writeFileSync(mcpPath, `${JSON.stringify({ schemaVersion: 1, workspaces: [{ path: wsOther, authenticatedPrincipal: "owner" }] }, null, 2)}\n`);
        if (process.platform !== "win32") {
          chmodSync(hookCfgPath, 0o640);
          chmodSync(mcpPath, 0o640);
        }
        priorCfg = readFileSync(hookCfgPath, "utf8");
        priorMcp = readFileSync(mcpPath, "utf8");
        rmSync(installedDir, { recursive: true, force: true });
      } else {
        mkdirSync(cfgDir, { recursive: true });
      }

      if (tryCreateSymlink(outside, installedDir)) {
        const beforeHost = readFileSync(settings, "utf8");
        const r = runCli(sb, [
          "install",
          "--host",
          "claude-code",
          "--workspace",
          sb.ws,
          "--principal",
          "owner",
          "--host-version",
          CC_VER,
          "--bin",
          binB,
          "--apply",
        ]);
        expect([mode, r.exitCode, JSON.parse(r.stdout).error]).toEqual([mode, 2, "write_failed"]);
        expect(readFileSync(settings, "utf8")).toBe(beforeHost);
        expect(readdirSync(outside)).toEqual([]);
        if (mode === "first") {
          expect(existsSync(hookCfgPath)).toBe(false);
          expect(existsSync(mcpPath)).toBe(false);
        } else {
          expect(readFileSync(hookCfgPath, "utf8")).toBe(priorCfg!);
          expect(readFileSync(mcpPath, "utf8")).toBe(priorMcp!);
          if (process.platform !== "win32") {
            expect(lstatSync(hookCfgPath).mode & 0o777).toBe(0o640);
            expect(lstatSync(mcpPath).mode & 0o777).toBe(0o640);
          }
        }
      }
    }

    // 2. installed/ path is a regular file (first install + reinstall)
    for (const mode of ["first", "reinstall"] as const) {
      const sb = makeSandbox(`01-dirfile-${mode}`);
      const binA = makeCustomBin(sb, "bin-a");
      const binB = makeCustomBin(sb, "bin-b");
      const settings = join(sb.ccDir, "settings.json");
      writeFileSync(settings, "{}\n");
      const cfgDir = join(sb.lsHome, "config");
      const installedPath = join(cfgDir, "installed");
      let hookCfgPath = join(cfgDir, `claude-code-${workspaceProjectNamespace(realpathSync(sb.ws))}.json`);
      const mcpPath = join(cfgDir, "mcp.json");
      let priorCfg: string | null = null;
      let priorMcp: string | null = null;

      if (mode === "reinstall") {
        const first = runCli(sb, [
          "install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_VER, "--bin", binA, "--apply",
        ]);
        expect(first.exitCode).toBe(0);
        hookCfgPath = JSON.parse(first.stdout).hookConfigPath as string;
        rmSync(installedPath, { recursive: true, force: true });
        if (process.platform !== "win32") {
          chmodSync(hookCfgPath, 0o640);
          chmodSync(mcpPath, 0o640);
        }
        priorCfg = readFileSync(hookCfgPath, "utf8");
        priorMcp = readFileSync(mcpPath, "utf8");
      } else {
        mkdirSync(cfgDir, { recursive: true });
      }
      writeFileSync(installedPath, "blocking-file\n");
      const beforeHost = readFileSync(settings, "utf8");
      const r = runCli(sb, [
        "install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_VER, "--bin", binB, "--apply",
      ]);
      expect([mode, r.exitCode, JSON.parse(r.stdout).error]).toEqual([mode, 2, "write_failed"]);
      expect(readFileSync(settings, "utf8")).toBe(beforeHost);
      expect(readFileSync(installedPath, "utf8")).toBe("blocking-file\n");
      if (mode === "first") {
        expect([existsSync(hookCfgPath), existsSync(mcpPath)]).toEqual([false, false]);
      } else {
        expect([readFileSync(hookCfgPath, "utf8"), readFileSync(mcpPath, "utf8")]).toEqual([priorCfg!, priorMcp!]);
      }
    }

    // 3. Record file itself is a directory or symlink (first install + reinstall, Claude Code & AGY)
    for (const kind of ["dir", "symlink"] as const) {
      for (const mode of ["first", "reinstall"] as const) {
        const sb = makeSandbox(`01-rec-${kind}-${mode}`);
        const binA = makeCustomBin(sb, "bin-a");
        const binB = makeCustomBin(sb, "bin-b");
        const agyData = join(sb.root, "agy-data");
        mkdirSync(agyData);
        const cfgDir = join(sb.lsHome, "config");
        const nsFile = `agy-${workspaceProjectNamespace(realpathSync(sb.ws))}.json`;
        const hookCfgPath = join(cfgDir, nsFile);
        const mcpPath = join(cfgDir, "mcp.json");
        const recPath = join(cfgDir, "installed", nsFile);
        const hooksJson = join(sb.ws, ".agents", "hooks.json");

        let priorCfg: string | null = null;
        let priorMcp: string | null = null;
        if (mode === "reinstall") {
          const first = runCli(sb, [
            "install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", AGY_VER, "--agy-data-dir", agyData, "--bin", binA, "--apply",
          ]);
          expect(first.exitCode).toBe(0);
          const otherWs = join(sb.root, "other");
          mkdirSync(otherWs);
          writeFileSync(mcpPath, `${JSON.stringify({ schemaVersion: 1, workspaces: [{ path: otherWs, authenticatedPrincipal: "owner" }] }, null, 2)}\n`);
          if (process.platform !== "win32") {
            chmodSync(hookCfgPath, 0o640);
            chmodSync(mcpPath, 0o640);
          }
          priorCfg = readFileSync(hookCfgPath, "utf8");
          priorMcp = readFileSync(mcpPath, "utf8");
          rmSync(recPath, { force: true });
        } else {
          mkdirSync(join(cfgDir, "installed"), { recursive: true });
        }

        const extTarget = join(sb.root, "ext-rec-target.json");
        if (kind === "dir") {
          mkdirSync(recPath, { recursive: true });
        } else {
          writeFileSync(extTarget, '{"keep":true}\n');
          if (!tryCreateSymlink(extTarget, recPath)) continue;
        }

        const beforeHooks = existsSync(hooksJson) ? readFileSync(hooksJson, "utf8") : null;
        const r = runCli(sb, [
          "install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", AGY_VER, "--agy-data-dir", agyData, "--bin", binB, "--apply",
        ]);
        expect([kind, mode, r.exitCode, JSON.parse(r.stdout).error]).toEqual([kind, mode, 2, "write_failed"]);
        expect(existsSync(hooksJson) ? readFileSync(hooksJson, "utf8") : null).toBe(beforeHooks);
        if (kind === "symlink") {
          expect(readFileSync(extTarget, "utf8")).toBe('{"keep":true}\n');
        }
        if (mode === "first") {
          expect([existsSync(hookCfgPath), existsSync(mcpPath)]).toEqual([false, false]);
        } else {
          expect([readFileSync(hookCfgPath, "utf8"), readFileSync(mcpPath, "utf8")]).toEqual([priorCfg!, priorMcp!]);
          if (process.platform !== "win32") {
            expect(lstatSync(hookCfgPath).mode & 0o777).toBe(0o640);
            expect(lstatSync(mcpPath).mode & 0o777).toBe(0o640);
          }
        }
      }
    }

    // 4. Record write failure via read-only installed/ dir (0500) on first install and reinstall.
    if (canRo) {
      for (const mode of ["first", "reinstall"] as const) {
        const sb = makeSandbox(`01-recro-${mode}`);
        const binA = makeCustomBin(sb, "bin-a");
        const binB = makeCustomBin(sb, "bin-b");
        const settings = join(sb.ccDir, "settings.json");
        writeFileSync(settings, '{\n  "k": 1\n}\n');
        const cfgDir = join(sb.lsHome, "config");
        const installedDir = join(cfgDir, "installed");
        const nsFile = `claude-code-${workspaceProjectNamespace(realpathSync(sb.ws))}.json`;
        const hookCfgPath = join(cfgDir, nsFile);
        const mcpPath = join(cfgDir, "mcp.json");
        const recPath = join(installedDir, nsFile);

        let beforeCfgSnap: Record<string, string> = {};
        if (mode === "reinstall") {
          expect(
            runCli(sb, [
              "install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_VER, "--bin", binA, "--apply",
            ]).exitCode,
          ).toBe(0);
          const otherWs = join(sb.root, "other");
          mkdirSync(otherWs);
          writeFileSync(mcpPath, `${JSON.stringify({ schemaVersion: 1, workspaces: [{ path: otherWs, authenticatedPrincipal: "owner" }] }, null, 2)}\n`);
          chmodSync(hookCfgPath, 0o640);
          chmodSync(mcpPath, 0o640);
          chmodSync(recPath, 0o640);
          beforeCfgSnap = snapshotTree(cfgDir);
        } else {
          mkdirSync(installedDir, { recursive: true });
        }

        const beforeHost = readFileSync(settings, "utf8");
        chmodSync(installedDir, 0o500);
        let r: ReturnType<typeof runCli>;
        try {
          r = runCli(sb, [
            "install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_VER, "--bin", binB, "--apply",
          ]);
        } finally {
          chmodSync(installedDir, 0o700);
        }
        expect([mode, r.exitCode, JSON.parse(r.stdout).error]).toEqual([mode, 2, "write_failed"]);
        expect(readFileSync(settings, "utf8")).toBe(beforeHost);
        if (mode === "first") {
          expect([existsSync(hookCfgPath), existsSync(mcpPath), existsSync(recPath)]).toEqual([false, false, false]);
        } else {
          expect(snapshotTree(cfgDir)).toEqual(beforeCfgSnap);
        }
      }
    }
  });

  test("O15-INT-02 V-1 Step 5 failures (host_config_changed race & host-config write failure) roll back record, newly created installed/, mcp.json, and hook config with exact modes", () => {
    const sb = makeSandbox("02");
    const script = join(sb.root, "v1-step5-child.ts");
    writeFileSync(
      script,
      `
import { expect, mock } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";

const LS = process.env.O15_LS!;
const ROOT = process.env.O15_ROOT!;
const FS_WRITE = join(LS, "cli/fs-write.ts");
const real = { ...(await import(FS_WRITE)) };

let onHookWrite: (() => void) | null = null;
let failOnPath: string | null = null;

mock.module(FS_WRITE, () => ({
  ...real,
  atomicWriteFile: (p: string, content: string, mode: number) => {
    if (failOnPath !== null && p === failOnPath) {
      throw new Error("simulated_host_write_error");
    }
    real.atomicWriteFile(p, content, mode);
    if (onHookWrite !== null && p.includes("/config/") && !p.includes("/config/installed/") && basename(p).includes("-proj-")) {
      const fn = onHookWrite;
      onHookWrite = null;
      fn();
    }
  },
}));

const { runLearningScientistCli } = await import(join(LS, "cli/main.ts"));

function mkCase(tag: string) {
  const root = join(ROOT, tag);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const ft = join(root, "ft");
  const ls = join(root, "ls");
  const cc = join(root, "cc");
  for (const d of [home, ws, ft, cc, join(ls, "bin")]) mkdirSync(d, { recursive: true });
  writeFileSync(join(ls, "bin", "learning-scientist"), "#!/bin/sh\\nexit 0\\n");
  chmodSync(join(ls, "bin", "learning-scientist"), 0o755);
  const env = { HOME: home, CLAUDE_CONFIG_DIR: cc, LEARNING_SCIENTIST_HOME: ls };
  const mkBin = (name: string) => {
    const p = join(root, name);
    writeFileSync(p, "#!/bin/sh\\nexit 0\\n");
    chmodSync(p, 0o755);
    return p;
  };
  const run = (argv: string[]) =>
    runLearningScientistCli({ argv, env, forbiddenRoots: [ft], now: () => ${NOW_MS} });
  return { root, home, ws, ls, cc, mkBin, run };
}

// Case A: First install + Step 5 host_config_changed -> config/ completely empty (installed/ removed!), host keeps edit.
{
  const c = mkCase("first-race");
  const settings = join(c.cc, "settings.json");
  writeFileSync(settings, "{}\\n");
  onHookWrite = () => writeFileSync(settings, '{"race":"a"}\\n');
  const r = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", "${CC_VER}", "--apply"]);
  expect([r.exitCode, JSON.parse(r.stdout).error]).toEqual([2, "host_config_changed"]);
  expect(readdirSync(join(c.ls, "config"))).toEqual([]);
  expect(readFileSync(settings, "utf8")).toBe('{"race":"a"}\\n');
  expect(readdirSync(c.cc)).toEqual(["settings.json"]);
}

// Case B: Reinstall (hookCfg, mcp.json, record all 0640) + Step 5 host_config_changed -> all 3 restored with 0640 mode!
{
  const c = mkCase("reinstall-race");
  const binA = c.mkBin("bin-a");
  const binB = c.mkBin("bin-b");
  const settings = join(c.cc, "settings.json");
  writeFileSync(settings, "{}\\n");
  const r1 = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", "${CC_VER}", "--bin", binA, "--apply"]);
  expect(r1.exitCode).toBe(0);
  const hookCfg = JSON.parse(r1.stdout).hookConfigPath as string;
  const mcpPath = join(c.ls, "config", "mcp.json");
  const recPath = join(c.ls, "config", "installed", basename(hookCfg));
  const otherWs = join(c.root, "other");
  mkdirSync(otherWs);
  writeFileSync(mcpPath, JSON.stringify({ schemaVersion: 1, workspaces: [{ path: otherWs, authenticatedPrincipal: "owner" }] }, null, 2) + "\\n");
  if (process.platform !== "win32") {
    chmodSync(hookCfg, 0o640);
    chmodSync(mcpPath, 0o640);
    chmodSync(recPath, 0o640);
  }
  const before = { hook: readFileSync(hookCfg, "utf8"), mcp: readFileSync(mcpPath, "utf8"), rec: readFileSync(recPath, "utf8") };
  onHookWrite = () => writeFileSync(settings, '{"race":"b"}\\n');
  const r2 = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", "${CC_VER}", "--bin", binB, "--apply"]);
  expect([r2.exitCode, JSON.parse(r2.stdout).error]).toEqual([2, "host_config_changed"]);
  expect({ hook: readFileSync(hookCfg, "utf8"), mcp: readFileSync(mcpPath, "utf8"), rec: readFileSync(recPath, "utf8") }).toEqual(before);
  if (process.platform !== "win32") {
    expect(lstatSync(hookCfg).mode & 0o777).toBe(0o640);
    expect(lstatSync(mcpPath).mode & 0o777).toBe(0o640);
    expect(lstatSync(recPath).mode & 0o777).toBe(0o640);
  }
  expect(readFileSync(settings, "utf8")).toBe('{"race":"b"}\\n');
}

// Case C: First install + simulated host-config write failure -> config/ completely empty (installed/ removed!), host untouched.
{
  const c = mkCase("first-host-fail");
  const settings = join(c.cc, "settings.json");
  writeFileSync(settings, '{"orig":1}\\n');
  failOnPath = settings;
  const r = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", "${CC_VER}", "--apply"]);
  failOnPath = null;
  expect([r.exitCode, JSON.parse(r.stdout).error]).toEqual([2, "write_failed"]);
  expect(readdirSync(join(c.ls, "config"))).toEqual([]);
  expect(readFileSync(settings, "utf8")).toBe('{"orig":1}\\n');
}

// Case D: Reinstall (hookCfg, mcp.json, record all 0640) + simulated host-config write failure -> all 3 restored with exact 0640 mode!
{
  const c = mkCase("reinstall-host-fail");
  const binA = c.mkBin("bin-a");
  const binB = c.mkBin("bin-b");
  const settings = join(c.cc, "settings.json");
  writeFileSync(settings, "{}\\n");
  const r1 = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", "${CC_VER}", "--bin", binA, "--apply"]);
  expect(r1.exitCode).toBe(0);
  const hookCfg = JSON.parse(r1.stdout).hookConfigPath as string;
  const mcpPath = join(c.ls, "config", "mcp.json");
  const recPath = join(c.ls, "config", "installed", basename(hookCfg));
  const otherWs = join(c.root, "other");
  mkdirSync(otherWs);
  writeFileSync(mcpPath, JSON.stringify({ schemaVersion: 1, workspaces: [{ path: otherWs, authenticatedPrincipal: "owner" }] }, null, 2) + "\\n");
  if (process.platform !== "win32") {
    chmodSync(hookCfg, 0o640);
    chmodSync(mcpPath, 0o640);
    chmodSync(recPath, 0o640);
  }
  const before = { hook: readFileSync(hookCfg, "utf8"), mcp: readFileSync(mcpPath, "utf8"), rec: readFileSync(recPath, "utf8"), settings: readFileSync(settings, "utf8") };
  failOnPath = settings;
  const r2 = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", "${CC_VER}", "--bin", binB, "--apply"]);
  failOnPath = null;
  expect([r2.exitCode, JSON.parse(r2.stdout).error]).toEqual([2, "write_failed"]);
  expect({ hook: readFileSync(hookCfg, "utf8"), mcp: readFileSync(mcpPath, "utf8"), rec: readFileSync(recPath, "utf8"), settings: readFileSync(settings, "utf8") }).toEqual(before);
  if (process.platform !== "win32") {
    expect(lstatSync(hookCfg).mode & 0o777).toBe(0o640);
    expect(lstatSync(mcpPath).mode & 0o777).toBe(0o640);
    expect(lstatSync(recPath).mode & 0o777).toBe(0o640);
  }
}

// Case E: Pre-existing installed/ dir with workspace-1's record survives when workspace-2's first install fails at Step 5.
{
  const c = mkCase("shared-installed-dir");
  const ws2 = join(c.root, "ws-2");
  mkdirSync(ws2);
  const settings = join(c.cc, "settings.json");
  writeFileSync(settings, "{}\\n");
  const r1 = c.run(["install", "--host", "claude-code", "--workspace", c.ws, "--principal", "owner", "--host-version", "${CC_VER}", "--apply"]);
  expect(r1.exitCode).toBe(0);
  const rec1 = join(c.ls, "config", "installed", basename(JSON.parse(r1.stdout).hookConfigPath));
  const rec1Before = readFileSync(rec1, "utf8");
  failOnPath = settings;
  const r2 = c.run(["install", "--host", "claude-code", "--workspace", ws2, "--principal", "owner", "--host-version", "${CC_VER}", "--apply"]);
  failOnPath = null;
  expect([r2.exitCode, JSON.parse(r2.stdout).error]).toEqual([2, "write_failed"]);
  expect(readdirSync(join(c.ls, "config", "installed"))).toEqual([basename(rec1)]);
  expect(readFileSync(rec1, "utf8")).toBe(rec1Before);
}

process.stdout.write("STEP5_ROLLBACK_OK");
`,
    );

    const p = spawnSync("bun", [script], {
      encoding: "utf8",
      env: { ...process.env, O15_LS: LS_DIR, O15_ROOT: join(sb.root, "cases") },
    });
    expect({ status: p.status, stdout: p.stdout, stderr: p.stderr }).toEqual({
      status: 0,
      stdout: "STEP5_ROLLBACK_OK",
      stderr: "",
    });
  });

  test("O15-INT-03 W-2 Bun and Node fresh child processes report walFramesWithoutIndex=true and schema gate false without writing any file", () => {
    const sb = makeSandbox("03");
    const versions = [1, 2, CURRENT_SQLITE_SCHEMA_VERSION, CURRENT_SQLITE_SCHEMA_VERSION + 1] as const;

    for (const runtime of ["bun", "node"] as const) {
      for (const ver of versions) {
        const dir = join(sb.root, `${runtime}-v${ver}`);
        mkdirSync(dir, { recursive: true });
        const dbPath = join(dir, "notebook.sqlite");
        const seedCode =
          `const { Database } = require("bun:sqlite"); const d = new Database(${JSON.stringify(dbPath)});` +
          `d.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);");` +
          `d.close();`;
        const sr = spawnSync("bun", ["-e", seedCode], { encoding: "utf8" });
        expect([sr.status, sr.stderr]).toEqual([0, ""]);

        prepareWalFramesInChild(dbPath, { setVersion: ver, removeShm: true });
        const before = snapshotTree(dir);

        const checkScript = join(sb.root, `check-${runtime}-v${ver}.mjs`);
        writeFileSync(
          checkScript,
          `const compat = await import(${JSON.stringify(join(LS_DIR, "store/sqlite-compat.ts"))});\n` +
            `const wsStore = await import(${JSON.stringify(join(LS_DIR, "session/workspace-store.ts"))});\n` +
            `const missing = compat.walFramesWithoutIndex(${JSON.stringify(dbPath)});\n` +
            `const outdated = wsStore.workspaceNotebookSchemaOutdated(${JSON.stringify(dbPath)});\n` +
            `process.stdout.write(JSON.stringify({ missing, outdated }));\n`,
        );

        const p = runNodeOrBunScript(runtime, checkScript, { HOME: sb.home });
        expect([runtime, ver, p.status, p.stderr]).toEqual([runtime, ver, 0, ""]);
        const res = JSON.parse(p.stdout) as { missing: boolean; outdated: boolean };
        expect([runtime, ver, res.missing, res.outdated]).toEqual([runtime, ver, true, false]);
        expect([runtime, ver, snapshotTree(dir)]).toEqual([runtime, ver, before]);
      }
    }
  });

  test("O15-INT-04 W-2 both workspace openers refuse missing WAL index with notebook_wal_index_missing in Bun and Node without writing", () => {
    for (const runtime of ["bun", "node"] as const) {
      for (const opener of ["authorized_ro", "workspace_kernel"] as const) {
        const sb = makeSandbox(`04-${runtime}-${opener}`);
        const rem = runCli(
          sb,
          [
            "remember",
            "--workspace",
            sb.ws,
            "--principal",
            "owner",
            "--key",
            "deploy.rule",
            "--summary",
            "Always run release checks.",
            "--apply",
          ],
          "yes",
        );
        expect(rem.exitCode).toBe(0);
        const nbDir = externalWorkspaceDir(sb.lsHome, realpathSync(sb.ws));
        const dbPath = join(nbDir, "notebook.sqlite");

        prepareWalFramesInChild(dbPath, { removeShm: true });
        const before = snapshotTree(nbDir);

        const openScript = join(sb.root, `opener-refuse-${runtime}-${opener}.mjs`);
        if (opener === "authorized_ro") {
          writeFileSync(
            openScript,
            `const loc = await import(${JSON.stringify(join(LS_DIR, "session/storage-locator.ts"))});\n` +
              `const wsStore = await import(${JSON.stringify(join(LS_DIR, "session/workspace-store.ts"))});\n` +
              `const r = loc.withLearningStorage({ root: ${JSON.stringify(sb.lsHome)}, forbiddenRoots: [${JSON.stringify(sb.fakeTmp)}] }, () => wsStore.openAuthorizedWorkspaceKernelReadOnly(${JSON.stringify(realpathSync(sb.ws))}, { nowMs: ${NOW_MS} }));\n` +
              `process.stdout.write(JSON.stringify({ status: r.status, reason: r.status === "unavailable" ? r.reason : null }));\n`,
          );
        } else {
          writeFileSync(
            openScript,
            `const loc = await import(${JSON.stringify(join(LS_DIR, "session/storage-locator.ts"))});\n` +
              `const wsStore = await import(${JSON.stringify(join(LS_DIR, "session/workspace-store.ts"))});\n` +
              `let out;\n` +
              `try {\n` +
              `  loc.withLearningStorage({ root: ${JSON.stringify(sb.lsHome)}, forbiddenRoots: [${JSON.stringify(sb.fakeTmp)}] }, () => wsStore.openWorkspaceKernel(${JSON.stringify(realpathSync(sb.ws))}, { principal: "owner", requireExistingGrant: true }).close());\n` +
              `  out = { status: "opened", reason: null };\n` +
              `} catch (err) {\n` +
              `  out = { status: "threw", reason: err instanceof Error ? err.message : String(err) };\n` +
              `}\n` +
              `process.stdout.write(JSON.stringify(out));\n`,
          );
        }

        const res = runNodeOrBunScript(runtime, openScript, { HOME: sb.home });
        expect([runtime, opener, res.status, res.stderr]).toEqual([runtime, opener, 0, ""]);
        const expected =
          opener === "authorized_ro"
            ? { status: "unavailable", reason: "notebook_wal_index_missing" }
            : { status: "threw", reason: "notebook_wal_index_missing" };
        expect([runtime, opener, JSON.parse(res.stdout)]).toEqual([runtime, opener, expected]);
        expect([runtime, opener, snapshotTree(nbDir)]).toEqual([runtime, opener, before]);
      }

      // Control: 0-byte -wal without -shm is NOT treated as walFramesWithoutIndex.
      const sbZero = makeSandbox(`04-zero-${runtime}`);
      expect(
        runCli(
          sbZero,
          [
            "remember",
            "--workspace",
            sbZero.ws,
            "--principal",
            "owner",
            "--key",
            "zero.rule",
            "--summary",
            "Zero-byte WAL check.",
            "--apply",
          ],
          "yes",
        ).exitCode,
      ).toBe(0);
      const zeroDir = externalWorkspaceDir(sbZero.lsHome, realpathSync(sbZero.ws));
      const zeroDb = join(zeroDir, "notebook.sqlite");
      dropSideFilesAndZeroWalInChild(zeroDb);
      const snapZero = snapshotTree(zeroDir);
      const zeroScript = join(sbZero.root, `zero-${runtime}.mjs`);
      writeFileSync(
        zeroScript,
        `const compat = await import(${JSON.stringify(join(LS_DIR, "store/sqlite-compat.ts"))});\n` +
          `process.stdout.write(JSON.stringify({ missing: compat.walFramesWithoutIndex(${JSON.stringify(zeroDb)}) }));\n`,
      );
      const zr = runNodeOrBunScript(runtime, zeroScript, { HOME: sbZero.home });
      expect([runtime, zr.status, zr.stderr, JSON.parse(zr.stdout)]).toEqual([runtime, 0, "", { missing: false }]);
      expect([runtime, snapshotTree(zeroDir)]).toEqual([runtime, snapZero]);
    }
  });
});
