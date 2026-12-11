// r11 O1.4 internal boundary tests (Handoff §4.9).
// Offline, zero model calls, zero network access, never runs real hosts, never touches real home dirs.
// Self-contained so all tests pass both in the main repo and in the exported OSS package.
// Symlink assertions detect environment support and explicitly skip with notice if disallowed.

import { Database } from "bun:sqlite";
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
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import * as hostConfigMod from "../../src/learning-scientist/cli/host-config.ts";
import {
  findRegisteredHostCommand,
  mergeHostConfig,
  removeHostConfig,
} from "../../src/learning-scientist/cli/host-config.ts";
import { knownOwnedHookCommands } from "../../src/learning-scientist/cli/install.ts";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import type { ConfirmFn } from "../../src/learning-scientist/cli/memory.ts";
import { runClaudeHookEntry } from "../../src/learning-scientist/host/claude-code/hook-entry.ts";
import { executeValidatedToolCall } from "../../src/learning-scientist/mcp/tools.ts";
import { proposeEntry } from "../../src/learning-scientist/session/proposals.ts";
import {
  externalWorkspaceDir,
  withLearningStorage,
} from "../../src/learning-scientist/session/storage-locator.ts";
import {
  openAuthorizedWorkspaceKernelReadOnly,
  openWorkspaceKernel,
  workspaceNotebookSchemaOutdated,
} from "../../src/learning-scientist/session/workspace-store.ts";
import { CURRENT_SQLITE_SCHEMA_VERSION } from "../../src/learning-scientist/store/sqlite-repository.ts";
import { removeDirWithRetry } from "./helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const LS_DIR = join(REPO_ROOT, "src/learning-scientist");
const NOW_MS = Date.UTC(2026, 11, 10, 12, 0, 0);
const CC_VER = "2.1.340";
const AGY_VER = "1.4.10";
const CODEX_VER = "0.174.0-alpha.17";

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
  readonly env: Record<string, string>;
}

function makeSandbox(tag: string, opts?: { readonly customLsHome?: boolean }): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `o14-int-${tag}-`)));
  createdDirs.push(root);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const fakeTmp = join(root, "forbidden-tmp");
  const lsHome = opts?.customLsHome ? join(root, "custom-ls-home") : join(home, ".learning-scientist");
  mkdirSync(join(lsHome, "bin"), { recursive: true });
  mkdirSync(ws, { recursive: true });
  mkdirSync(fakeTmp, { recursive: true });
  const bin = join(lsHome, "bin", "learning-scientist");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  const env: Record<string, string> = {
    HOME: home,
    CLAUDE_CONFIG_DIR: join(home, ".claude"),
    ...(opts?.customLsHome ? { LEARNING_SCIENTIST_HOME: lsHome } : {}),
  };
  return { root, home, ws, lsHome, fakeTmp, env };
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

function runCli(
  sb: Sandbox,
  argv: readonly string[],
  opts?: { readonly confirm?: ConfirmFn; readonly extraEnv?: Record<string, string>; readonly nowMs?: number },
) {
  return runLearningScientistCli({
    argv,
    env: { ...sb.env, ...(opts?.extraEnv ?? {}) },
    forbiddenRoots: [sb.fakeTmp],
    now: () => opts?.nowMs ?? NOW_MS,
    ...(opts?.confirm !== undefined ? { confirm: opts.confirm } : {}),
  });
}

function shaFile(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function snapshotTree(rootDir: string): Record<string, string> {
  const out: Record<string, string> = {};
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

function authorizeWorkspace(sb: Sandbox): string {
  const r = runCli(
    sb,
    [
      "remember",
      "--workspace",
      sb.ws,
      "--principal",
      "owner",
      "--key",
      "deploy.checklist",
      "--summary",
      "Run lint and unit tests before tagging a release.",
      "--apply",
    ],
    { confirm: () => "yes" },
  );
  expect(r.exitCode).toBe(0);
  return externalWorkspaceDir(sb.lsHome, realpathSync(sb.ws));
}

function dropSideFilesInChild(dir: string): void {
  const db = join(dir, "notebook.sqlite");
  const code =
    `const { Database } = require("bun:sqlite"); const { rmSync } = require("node:fs");` +
    `const d = new Database(${JSON.stringify(db)}); d.exec("PRAGMA wal_checkpoint(TRUNCATE);"); d.close();` +
    `for (const s of ["-wal", "-shm", "-journal"]) rmSync(${JSON.stringify(db)} + s, { force: true });`;
  const r = spawnSync("bun", ["-e", code], { encoding: "utf8" });
  expect([r.status, existsSync(`${db}-wal`), existsSync(`${db}-shm`), existsSync(`${db}-journal`)]).toEqual([
    0,
    false,
    false,
    false,
  ]);
}

function createWalFramesInChild(dir: string, removeShm: boolean): void {
  const db = join(dir, "notebook.sqlite");
  const code =
    `const { Database } = require("bun:sqlite"); const fs = require("node:fs");` +
    `const p = ${JSON.stringify(db)};` +
    `const d = new Database(p); d.exec("PRAGMA journal_mode = WAL; PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0;");` +
    `d.exec("UPDATE schema_migrations SET applied_at = applied_at + 1 WHERE version = 3;");` +
    `const wal = fs.readFileSync(p + "-wal"); const shm = fs.existsSync(p + "-shm") ? fs.readFileSync(p + "-shm") : null; d.close();` +
    `fs.writeFileSync(p + "-wal", wal);` +
    (removeShm
      ? `fs.rmSync(p + "-shm", { force: true });`
      : `if (shm) fs.writeFileSync(p + "-shm", shm);`);
  const r = spawnSync("bun", ["-e", code], { encoding: "utf8" });
  expect([r.status, lstatSync(`${db}-wal`).size > 0, existsSync(`${db}-shm`)]).toEqual([0, true, !removeShm]);
}

describe.skipIf(process.platform === "win32")("r11 O1.4 internal tests", () => {
  test("O14-INT-01 O-1 look-alike entries across all Claude Code events, flat group, and AGY events; order preserved around ours", () => {
    expect("isOwnHookCommand" in hostConfigMod).toBe(false);

    const ccMarker = " hook claude-code --config /tmp/ls/config/claude-code-proj-1111.json";
    const ccCmd = `/tmp/ls/bin/learning-scientist${ccMarker}`;
    const ccLookUpsA = { type: "command", command: `/bin/echo${ccMarker}` };
    const ccLookUpsB = { type: "command", command: `${ccCmd} --extra` };
    const ccLookFlatA = { type: "command", command: `/usr/bin/env${ccMarker}` };
    const ccLookFlatB = { type: "command", command: `sh -c "true${ccMarker}"` };
    const ccLookPtuA = { type: "command", command: `/bin/echo before${ccMarker}` };
    const ccLookPtuB = { type: "command", command: `${ccCmd} --audit` };
    const ccLookFailA = { type: "command", command: `/usr/bin/printf${ccMarker}` };
    const ccLookFailB = { type: "command", command: ` ${ccCmd}` };

    const rawClaude = `${JSON.stringify(
      {
        hooks: {
          UserPromptSubmit: [
            { hooks: [ccLookUpsA, { type: "command", command: ccCmd, timeout: 10 }, ccLookUpsB] },
            ccLookFlatA,
            { type: "command", command: ccCmd, timeout: 10 },
            ccLookFlatB,
          ],
          PostToolUse: [
            { matcher: "Bash", hooks: [ccLookPtuA, { type: "command", command: ccCmd, timeout: 10 }, ccLookPtuB] },
          ],
          PostToolUseFailure: [
            { matcher: "Bash", hooks: [ccLookFailA, { type: "command", command: ccCmd, timeout: 10 }, ccLookFailB] },
          ],
        },
      },
      null,
      2,
    )}\n`;

    // Reinstall replaces only exact owned entries and preserves all look-alikes in exact relative order.
    const mergedCc = mergeHostConfig({
      host: "claude-code",
      rawText: rawClaude,
      ns: "proj-1111",
      commands: [ccCmd],
      marker: ccMarker,
      ownedCommands: [ccCmd],
    });
    expect(mergedCc.ok && mergedCc.change).toBe("updated");
    if (!mergedCc.ok) return;
    const docCc = JSON.parse(mergedCc.nextText!) as Record<string, any>;
    expect(docCc.hooks.UserPromptSubmit).toEqual([
      { hooks: [ccLookUpsA, ccLookUpsB] },
      ccLookFlatA,
      ccLookFlatB,
      { hooks: [{ type: "command", command: ccCmd, timeout: 10 }] },
    ]);
    expect(docCc.hooks.PostToolUse).toEqual([
      { matcher: "Bash", hooks: [ccLookPtuA, ccLookPtuB] },
      { matcher: "Bash", hooks: [{ type: "command", command: ccCmd, timeout: 10 }] },
    ]);
    expect(docCc.hooks.PostToolUseFailure).toEqual([
      { matcher: "Bash", hooks: [ccLookFailA, ccLookFailB] },
      { matcher: "Bash", hooks: [{ type: "command", command: ccCmd, timeout: 10 }] },
    ]);

    // Uninstall removes only exact owned command; all look-alikes stay in order; doctor ignores them.
    const rmCc = removeHostConfig({
      host: "claude-code",
      rawText: mergedCc.nextText,
      ns: "proj-1111",
      marker: ccMarker,
      ownedCommands: [ccCmd],
    });
    expect(rmCc.ok && rmCc.change).toBe("removed");
    if (!rmCc.ok) return;
    expect(JSON.parse(rmCc.nextText!).hooks).toEqual({
      UserPromptSubmit: [{ hooks: [ccLookUpsA, ccLookUpsB] }, ccLookFlatA, ccLookFlatB],
      PostToolUse: [{ matcher: "Bash", hooks: [ccLookPtuA, ccLookPtuB] }],
      PostToolUseFailure: [{ matcher: "Bash", hooks: [ccLookFailA, ccLookFailB] }],
    });
    expect(findRegisteredHostCommand("claude-code", rmCc.nextText!, ccMarker, [ccCmd])).toBeNull();

    // AGY: PreInvocation and Stop look-alikes surrounding our entries stay in exact order.
    const agyMarker = " hook agy --config /tmp/ls/config/agy-proj-1111.json";
    const agyPre = `/tmp/ls/bin/learning-scientist${agyMarker} --event PreInvocation`;
    const agyStop = `/tmp/ls/bin/learning-scientist${agyMarker} --event Stop`;
    const lookPreA = { type: "command", command: `/bin/echo${agyMarker} --event PreInvocation` };
    const lookPreB = { type: "command", command: `${agyPre} --extra` };
    const lookStopA = { type: "command", command: `/usr/bin/env${agyMarker} --event Stop` };
    const lookStopB = { type: "command", command: `${agyStop} --extra` };

    const rawAgy = `${JSON.stringify(
      {
        "learning-scientist": {
          PreInvocation: [lookPreA, { type: "command", command: agyPre, timeout: 20 }, lookPreB],
          Stop: [lookStopA, { type: "command", command: agyStop, timeout: 20 }, lookStopB],
        },
      },
      null,
      2,
    )}\n`;

    const mergedAgy = mergeHostConfig({
      host: "agy",
      rawText: rawAgy,
      ns: "proj-1111",
      commands: [agyPre, agyStop],
      marker: agyMarker,
      ownedCommands: [agyPre, agyStop],
    });
    expect(mergedAgy.ok && mergedAgy.change).toBe("updated");
    if (!mergedAgy.ok) return;
    expect(JSON.parse(mergedAgy.nextText!)["learning-scientist"]).toEqual({
      PreInvocation: [lookPreA, lookPreB, { type: "command", command: agyPre, timeout: 20 }],
      Stop: [lookStopA, lookStopB, { type: "command", command: agyStop, timeout: 20 }],
    });

    const rmAgy = removeHostConfig({
      host: "agy",
      rawText: mergedAgy.nextText,
      ns: "proj-1111",
      marker: agyMarker,
      ownedCommands: [agyPre, agyStop],
    });
    expect(rmAgy.ok && rmAgy.change).toBe("removed");
    if (!rmAgy.ok) return;
    expect(JSON.parse(rmAgy.nextText!)["learning-scientist"]).toEqual({
      PreInvocation: [lookPreA, lookPreB],
      Stop: [lookStopA, lookStopB],
    });
    expect(findRegisteredHostCommand("agy", rmAgy.nextText!, agyMarker, [agyPre, agyStop])).toBeNull();
  });

  test("O14-INT-02 O-2 install record permissions/content, dry-run/Codex skip, and malformed/dir/symlink handling", () => {
    const sb = makeSandbox("02");
    const installedDir = join(sb.lsHome, "config", "installed");

    // Dry-run does not create installed dir or record.
    const dry = runCli(sb, [
      "install",
      "--host",
      "claude-code",
      "--workspace",
      sb.ws,
      "--principal",
      "owner",
      "--host-version",
      CC_VER,
    ]);
    expect(dry.exitCode).toBe(0);
    expect(existsSync(installedDir)).toBe(false);

    // Codex --apply writes NO install record.
    const codexHome = join(sb.home, ".codex");
    mkdirSync(codexHome, { recursive: true });
    const codexApply = runCli(
      sb,
      [
        "install",
        "--host",
        "codex",
        "--workspace",
        sb.ws,
        "--principal",
        "owner",
        "--host-version",
        CODEX_VER,
        "--apply",
      ],
      { extraEnv: { CODEX_HOME: codexHome } },
    );
    expect(codexApply.exitCode).toBe(0);
    expect(existsSync(installedDir)).toBe(false);

    // Claude Code --apply creates 0700 installed/ dir and 0600 record with exact JSON.
    const ccApply = runCli(sb, [
      "install",
      "--host",
      "claude-code",
      "--workspace",
      sb.ws,
      "--principal",
      "owner",
      "--host-version",
      CC_VER,
      "--apply",
    ]);
    expect(ccApply.exitCode).toBe(0);
    const ccOut = JSON.parse(ccApply.stdout) as { hookConfigPath: string; hookCommands: string[] };
    const recPath = join(installedDir, basename(ccOut.hookConfigPath));
    expect(existsSync(recPath)).toBe(true);
    if (process.platform !== "win32") {
      expect(lstatSync(installedDir).mode & 0o777).toBe(0o700);
      expect(lstatSync(recPath).mode & 0o777).toBe(0o600);
    }
    const rawRec = readFileSync(recPath, "utf8");
    expect(rawRec).toBe(
      `${JSON.stringify({ schemaVersion: 1, host: "claude-code", commands: ccOut.hookCommands }, null, 2)}\n`,
    );

    // Corrupted JSON, wrong schemaVersion, non-array commands, and directory at record path are treated as empty on read.
    const defaultOnly = knownOwnedHookCommands({
      host: "claude-code",
      lsHome: sb.lsHome,
      hookConfigPath: ccOut.hookConfigPath,
      env: sb.env,
    });
    for (const badContent of ["{not-json", '{"schemaVersion":2,"commands":["/x"]}', '{"schemaVersion":1,"commands":"bad"}']) {
      writeFileSync(recPath, badContent);
      expect(
        knownOwnedHookCommands({
          host: "claude-code",
          lsHome: sb.lsHome,
          hookConfigPath: ccOut.hookConfigPath,
          env: sb.env,
        }),
      ).toEqual(defaultOnly);
    }

    // Directory at record path: ignored on read, never crashes uninstall.
    rmSync(recPath, { force: true });
    mkdirSync(recPath);
    expect(
      knownOwnedHookCommands({
        host: "claude-code",
        lsHome: sb.lsHome,
        hookConfigPath: ccOut.hookConfigPath,
        env: sb.env,
      }),
    ).toEqual(defaultOnly);
    rmSync(recPath, { recursive: true, force: true });

    // Symlink record: ignored on read and NOT deleted or followed by uninstall.
    const externalTarget = join(sb.root, "external-record-target.json");
    const externalContent = `${JSON.stringify({ schemaVersion: 1, host: "claude-code", commands: ["/custom/from-symlink"] })}\n`;
    writeFileSync(externalTarget, externalContent);
    if (tryCreateSymlink(externalTarget, recPath)) {
      const owned = knownOwnedHookCommands({
        host: "claude-code",
        lsHome: sb.lsHome,
        hookConfigPath: ccOut.hookConfigPath,
        env: sb.env,
      });
      expect(owned).not.toContain("/custom/from-symlink");

      const un = runCli(sb, ["uninstall", "--host", "claude-code", "--workspace", sb.ws, "--apply"]);
      expect(un.exitCode).toBe(0);
      expect(lstatSync(recPath).isSymbolicLink()).toBe(true);
      expect(readFileSync(externalTarget, "utf8")).toBe(externalContent);

      // Symlinked installed/ dir also ignored on read.
      rmSync(installedDir, { recursive: true, force: true });
      const outsideDir = join(sb.root, "outside-installed");
      mkdirSync(outsideDir);
      writeFileSync(join(outsideDir, basename(ccOut.hookConfigPath)), externalContent);
      if (tryCreateSymlink(outsideDir, installedDir)) {
        const ownedFromLinkDir = knownOwnedHookCommands({
          host: "claude-code",
          lsHome: sb.lsHome,
          hookConfigPath: ccOut.hookConfigPath,
          env: sb.env,
        });
        expect(ownedFromLinkDir).not.toContain("/custom/from-symlink");
      }
    }
  });

  test("O14-INT-03 O-3 switching --bin replaces old entry via record; missing record uninstalls default bin; LEARNING_SCIENTIST_HOME prefix", () => {
    // Part A: Switch --bin from binA to binB (Claude Code & AGY).
    const sb = makeSandbox("03-bin");
    const binA = join(sb.root, "bin-a", "ls-tool");
    const binB = join(sb.root, "bin-b", "ls-tool");
    for (const p of [binA, binB]) {
      mkdirSync(join(p, ".."), { recursive: true });
      writeFileSync(p, "#!/bin/sh\nexit 0\n");
      chmodSync(p, 0o755);
    }

    const rA = runCli(sb, [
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
    expect(rA.exitCode).toBe(0);
    const outA = JSON.parse(rA.stdout) as { hookConfigPath: string; hookCommands: string[] };
    const rB = runCli(sb, [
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
    expect(rB.exitCode).toBe(0);
    const outB = JSON.parse(rB.stdout) as { hookCommands: string[] };
    const settings = JSON.parse(readFileSync(join(sb.home, ".claude", "settings.json"), "utf8")) as Record<string, any>;
    const upsCmds = (settings.hooks.UserPromptSubmit as any[]).flatMap((g) => g.hooks.map((h: any) => h.command));
    expect(upsCmds).toEqual(outB.hookCommands);
    expect(upsCmds).not.toContain(outA.hookCommands[0]);

    const docB = runCli(sb, ["doctor", "--host", "claude-code", "--workspace", sb.ws]);
    expect(docB.exitCode).toBe(0);
    expect([JSON.parse(docB.stdout).entries[0].registered, JSON.parse(docB.stdout).entries[0].binary]).toEqual([true, "ok"]);

    // Part B: Deleting install record on a default-binary install still allows doctor + clean uninstall.
    const sbDef = makeSandbox("03-default");
    const rDef = runCli(sbDef, [
      "install",
      "--host",
      "claude-code",
      "--workspace",
      sbDef.ws,
      "--principal",
      "owner",
      "--host-version",
      CC_VER,
      "--apply",
    ]);
    expect(rDef.exitCode).toBe(0);
    const defHookCfg = (JSON.parse(rDef.stdout) as { hookConfigPath: string }).hookConfigPath;
    const defRec = join(sbDef.lsHome, "config", "installed", basename(defHookCfg));
    expect(existsSync(defRec)).toBe(true);
    unlinkSync(defRec);

    const docNoRec = runCli(sbDef, ["doctor", "--host", "claude-code", "--workspace", sbDef.ws]);
    expect([JSON.parse(docNoRec.stdout).entries[0].registered, JSON.parse(docNoRec.stdout).entries[0].binary]).toEqual([true, "ok"]);
    const unNoRec = runCli(sbDef, ["uninstall", "--host", "claude-code", "--workspace", sbDef.ws, "--apply"]);
    expect([unNoRec.exitCode, JSON.parse(unNoRec.stdout).hostConfigChange]).toEqual([0, "removed"]);
    expect(JSON.parse(readFileSync(join(sbDef.home, ".claude", "settings.json"), "utf8")).hooks).toBeUndefined();

    // Part C: Custom LEARNING_SCIENTIST_HOME adds prefix consistently across knownOwnedHookCommands, install, doctor, uninstall.
    const sbEnv = makeSandbox("03-env", { customLsHome: true });
    const rEnv = runCli(sbEnv, [
      "install",
      "--host",
      "claude-code",
      "--workspace",
      sbEnv.ws,
      "--principal",
      "owner",
      "--host-version",
      CC_VER,
      "--apply",
    ]);
    expect(rEnv.exitCode).toBe(0);
    const envOut = JSON.parse(rEnv.stdout) as { hookConfigPath: string; hookCommands: string[] };
    expect(envOut.hookCommands[0]!.startsWith("LEARNING_SCIENTIST_HOME=")).toBe(true);
    // Even after deleting install record, knownOwnedHookCommands generates the LEARNING_SCIENTIST_HOME-prefixed default command.
    unlinkSync(join(sbEnv.lsHome, "config", "installed", basename(envOut.hookConfigPath)));
    const known = knownOwnedHookCommands({
      host: "claude-code",
      lsHome: sbEnv.lsHome,
      hookConfigPath: envOut.hookConfigPath,
      env: sbEnv.env,
    });
    expect(known).toEqual(envOut.hookCommands);
    const docEnv = runCli(sbEnv, ["doctor", "--host", "claude-code", "--workspace", sbEnv.ws]);
    expect([JSON.parse(docEnv.stdout).entries[0].registered, JSON.parse(docEnv.stdout).entries[0].binary]).toEqual([true, "ok"]);
    const unEnv = runCli(sbEnv, ["uninstall", "--host", "claude-code", "--workspace", sbEnv.ws, "--apply"]);
    expect([unEnv.exitCode, JSON.parse(unEnv.stdout).hostConfigChange]).toEqual([0, "removed"]);
  });

  test("O14-INT-04 O-4 first-install and existing-install races roll back content and exact file modes in isolated child", () => {
    const sb = makeSandbox("04");
    const raceScript = join(sb.root, "race-runner.ts");
    writeFileSync(
      raceScript,
      `
import { expect, mock } from "bun:test";
import { chmodSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LS = process.env.O14_LS!;
const ROOT = process.env.O14_ROOT!;
const FS_WRITE = join(LS, "cli/fs-write.ts");
const real = { ...(await import(FS_WRITE)) };

let arm: { hostConfig: string; edit: string } | null = null;
mock.module(FS_WRITE, () => ({
  ...real,
  atomicWriteFile: (p: string, content: string, mode: number) => {
    real.atomicWriteFile(p, content, mode);
    const name = p.slice(p.lastIndexOf("/") + 1);
    if (arm !== null && p.includes("/config/") && !p.includes("/config/installed/") && name.includes("-proj-")) {
      const a = arm;
      arm = null;
      writeFileSync(a.hostConfig, a.edit);
    }
  },
}));

const { runLearningScientistCli } = await import(join(LS, "cli/main.ts"));

function mk(tag: string) {
  const root = join(ROOT, tag);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const fakeTmp = join(root, "fake-tmp");
  const lsHome = join(home, ".learning-scientist");
  mkdirSync(join(lsHome, "bin"), { recursive: true });
  mkdirSync(ws, { recursive: true });
  mkdirSync(fakeTmp, { recursive: true });
  const bin = join(lsHome, "bin", "learning-scientist");
  writeFileSync(bin, "#!/bin/sh\\nexit 0\\n");
  chmodSync(bin, 0o755);
  const env = { HOME: home, CLAUDE_CONFIG_DIR: join(home, ".claude") };
  const run = (argv: string[]) =>
    runLearningScientistCli({ argv, env, forbiddenRoots: [fakeTmp], now: () => Date.UTC(2026, 11, 10, 12) });
  return { root, home, ws, lsHome, run };
}

// Case 1: First install race (claude-code): zero leftover hook config, mcp.json, backup, or install record.
{
  const s = mk("first");
  const claudeDir = join(s.home, ".claude");
  mkdirSync(claudeDir, { recursive: true });
  const settings = join(claudeDir, "settings.json");
  writeFileSync(settings, "{}\\n");
  arm = { hostConfig: settings, edit: '{"theme":"solarized"}\\n' };
  const r = s.run(["install", "--host", "claude-code", "--workspace", s.ws, "--principal", "owner", "--host-version", "${CC_VER}", "--apply"]);
  expect([r.exitCode, JSON.parse(r.stdout).error]).toEqual([2, "host_config_changed"]);
  expect(arm).toBeNull();
  const cfgDir = join(s.lsHome, "config");
  const cfgEntries = existsSync(cfgDir) ? readdirSync(cfgDir) : [];
  expect(cfgEntries).toEqual([]);
  expect(readdirSync(claudeDir)).toEqual(["settings.json"]);
  expect(readFileSync(settings, "utf8")).toBe('{"theme":"solarized"}\\n');
}

// Case 2: Reinstall race where host entries must be re-added (agy) and prior hook config & mcp.json have 0640 modes.
{
  const s = mk("reinstall");
  const d1 = join(s.root, "agy-1");
  const d2 = join(s.root, "agy-2");
  mkdirSync(d1);
  mkdirSync(d2);
  const first = s.run(["install", "--host", "agy", "--workspace", s.ws, "--principal", "owner", "--host-version", "${AGY_VER}", "--agy-data-dir", d1, "--apply"]);
  expect(first.exitCode).toBe(0);
  const cfgPath = JSON.parse(first.stdout).hookConfigPath as string;
  const mcpPath = join(s.lsHome, "config", "mcp.json");
  const ws2 = join(s.root, "ws-extra");
  mkdirSync(ws2);
  // Seed mcp.json with a second workspace, then force custom mode 0640 on both hook config and mcp.json.
  const mcpDoc = JSON.parse(readFileSync(mcpPath, "utf8"));
  // Replace mcp.json without s.ws so mcpPlan.changed === true on reinstall, and chmod both files to 0640.
  const priorMcpText = JSON.stringify({ schemaVersion: 1, workspaces: [{ path: ws2, authenticatedPrincipal: "owner" }] }, null, 2) + "\\n";
  writeFileSync(mcpPath, priorMcpText);
  if (process.platform !== "win32") {
    chmodSync(cfgPath, 0o640);
    chmodSync(mcpPath, 0o640);
  }
  const priorCfgText = readFileSync(cfgPath, "utf8");
  const hooksPath = join(s.ws, ".agents", "hooks.json");
  // Remove our entries from hooks.json so reinstall must write host config.
  writeFileSync(hooksPath, '{"other":{}}\\n');
  const edited = '{"other":{},"concurrent":true}\\n';
  arm = { hostConfig: hooksPath, edit: edited };

  const r = s.run(["install", "--host", "agy", "--workspace", s.ws, "--principal", "owner", "--host-version", "${AGY_VER}", "--agy-data-dir", d2, "--apply"]);
  expect([r.exitCode, JSON.parse(r.stdout).error]).toEqual([2, "host_config_changed"]);
  expect(arm).toBeNull();
  expect(readFileSync(cfgPath, "utf8")).toBe(priorCfgText);
  expect(readFileSync(mcpPath, "utf8")).toBe(priorMcpText);
  expect(readFileSync(hooksPath, "utf8")).toBe(edited);
  expect(readdirSync(join(s.ws, ".agents"))).toEqual(["hooks.json"]);
  if (process.platform !== "win32") {
    expect(lstatSync(cfgPath).mode & 0o777).toBe(0o640);
    expect(lstatSync(mcpPath).mode & 0o777).toBe(0o640);
  }
}

process.stdout.write("RACE_OK");
`,
    );

    const p = spawnSync("bun", [raceScript], {
      encoding: "utf8",
      env: { ...process.env, O14_LS: LS_DIR, O14_ROOT: join(sb.root, "cases") },
    });
    expect({ status: p.status, stdout: p.stdout, stderr: p.stderr }).toEqual({
      status: 0,
      stdout: "RACE_OK",
      stderr: "",
    });
  });

  test("O14-INT-05 O-5 Bun and Node child processes: 0-byte -wal, non-empty -wal without -shm, -wal+-shm, and -journal present", () => {
    const sb = makeSandbox("05");
    const nbDir = authorizeWorkspace(sb);
    withLearningStorage({ root: sb.lsHome, forbiddenRoots: [sb.fakeTmp] }, () => {
      const p = proposeEntry({
        workspace: realpathSync(sb.ws),
        eventId: "o14-int05-prop-1",
        claimKey: "cache.ttl",
        summary: "Keep cache TTL under 60s.",
      });
      expect(p.accepted).toBe(true);
    });
    expect(
      runCli(sb, [
        "install",
        "--host",
        "claude-code",
        "--workspace",
        sb.ws,
        "--principal",
        "owner",
        "--host-version",
        CC_VER,
        "--apply",
      ]).exitCode,
    ).toBe(0);

    const runInRuntime = (runtime: "bun" | "node", argv: readonly string[], answer: string | null = null) => {
      const script = join(sb.root, `o5-${runtime}.mjs`);
      writeFileSync(
        script,
        `const m = await import(${JSON.stringify(join(LS_DIR, "cli/main.ts"))});\n` +
          `let prompted = false;\n` +
          `const r = m.runLearningScientistCli({\n` +
          `  argv: JSON.parse(process.argv[2]),\n` +
          `  env: ${JSON.stringify(sb.env)},\n` +
          `  forbiddenRoots: [${JSON.stringify(sb.fakeTmp)}],\n` +
          `  now: () => ${NOW_MS},\n` +
          `  confirm: () => { prompted = true; return JSON.parse(process.argv[3]); },\n` +
          `});\n` +
          `process.stdout.write(JSON.stringify({ exitCode: r.exitCode, out: JSON.parse(r.stdout), prompted }));\n`,
      );
      const args = runtime === "node" ? ["--experimental-strip-types", "--no-warnings", script] : [script];
      const p = spawnSync(runtime, [...args, JSON.stringify(argv), JSON.stringify(answer)], {
        encoding: "utf8",
        env: { HOME: sb.home, PATH: process.env.PATH ?? "" },
      });
      expect([runtime, p.status, p.stderr]).toEqual([runtime, 0, ""]);
      return JSON.parse(p.stdout) as { exitCode: number; out: Record<string, any>; prompted: boolean };
    };

    const dbPath = join(nbDir, "notebook.sqlite");

    for (const runtime of ["bun", "node"] as const) {
      // 1. Empty 0-byte -wal without -shm: reads cleanly and creates/modifies zero files.
      dropSideFilesInChild(nbDir);
      writeFileSync(`${dbPath}-wal`, "");
      const snapEmpty = snapshotTree(nbDir);
      const listEmpty = runInRuntime(runtime, ["proposals", "list", "--workspace", sb.ws]);
      expect([runtime, listEmpty.exitCode, listEmpty.out.status, listEmpty.out.proposals.length]).toEqual([
        runtime,
        0,
        "ok",
        1,
      ]);
      const docEmpty = runInRuntime(runtime, ["doctor", "--host", "claude-code", "--workspace", sb.ws]);
      expect([runtime, docEmpty.out.entries[0].authorization]).toEqual([runtime, "ok"]);
      expect([runtime, snapshotTree(nbDir)]).toEqual([runtime, snapEmpty]);

      // 2. Non-empty -wal with frames and NO -shm: fails with notebook_wal_index_missing (no prompt) & doctor wal_index_missing; 0 files written.
      createWalFramesInChild(nbDir, true);
      const snapNoShm = snapshotTree(nbDir);
      const listBad = runInRuntime(runtime, ["proposals", "list", "--workspace", sb.ws]);
      expect([runtime, listBad.exitCode, listBad.out]).toEqual([
        runtime,
        1,
        { action: "proposals.list", error: "notebook_wal_index_missing" },
      ]);
      const remBad = runInRuntime(
        runtime,
        [
          "remember",
          "--workspace",
          sb.ws,
          "--principal",
          "owner",
          "--key",
          `k.${runtime}`,
          "--summary",
          "Should fail before prompt.",
          "--apply",
        ],
        "yes",
      );
      expect([runtime, remBad.exitCode, remBad.out.error, remBad.prompted]).toEqual([
        runtime,
        1,
        "notebook_wal_index_missing",
        false,
      ]);
      const docBad = runInRuntime(runtime, ["doctor", "--host", "claude-code", "--workspace", sb.ws]);
      expect([runtime, docBad.out.entries[0].authorization]).toEqual([runtime, "wal_index_missing"]);
      expect([runtime, snapshotTree(nbDir)]).toEqual([runtime, snapNoShm]);

      // 3. Normal -wal AND -shm both present: reads cleanly.
      createWalFramesInChild(nbDir, false);
      const listBoth = runInRuntime(runtime, ["proposals", "list", "--workspace", sb.ws]);
      expect([runtime, listBoth.exitCode, listBoth.out.status, listBoth.out.proposals.length]).toEqual([
        runtime,
        0,
        "ok",
        1,
      ]);
      const docBoth = runInRuntime(runtime, ["doctor", "--host", "claude-code", "--workspace", sb.ws]);
      expect([runtime, docBoth.out.entries[0].authorization]).toEqual([runtime, "ok"]);

      // 4. -journal present: disables immutable mode in BOTH Bun and Node child processes.
      // With a DELETE-mode DB holding an exclusive transaction (producing an active -journal file),
      // a non-immutable read-only connection encounters SQLITE_BUSY rather than reading via ?immutable=1.
      const jDbPath = join(sb.root, `journal-${runtime}.sqlite`);
      const initDb = new Database(jDbPath, { create: true });
      initDb.exec("PRAGMA journal_mode = DELETE; CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1);");
      initDb.close();
      const locker = new Database(jDbPath);
      locker.exec("BEGIN EXCLUSIVE; INSERT INTO items VALUES (2);");
      expect(existsSync(`${jDbPath}-journal`)).toBe(true);
      try {
        const jScript = join(sb.root, `o5-journal-${runtime}.mjs`);
        writeFileSync(
          jScript,
          `const { openSqliteDatabase } = await import(${JSON.stringify(join(LS_DIR, "store/sqlite-compat.ts"))});\n` +
            `const ro = openSqliteDatabase(${JSON.stringify(jDbPath)}, { readonly: true, create: false, snapshotWhenIdle: true });\n` +
            `try {\n` +
            `  ro.exec("PRAGMA busy_timeout = 0;");\n` +
            `  ro.query("SELECT COUNT(*) AS c FROM items").get();\n` +
            `  process.stdout.write("READ_UNEXPECTED");\n` +
            `} catch {\n` +
            `  process.stdout.write("LOCKED_OK");\n` +
            `} finally {\n` +
            `  ro.close();\n` +
            `}\n`,
        );
        const jArgs = runtime === "node" ? ["--experimental-strip-types", "--no-warnings", jScript] : [jScript];
        const jp = spawnSync(runtime, jArgs, {
          encoding: "utf8",
          env: { HOME: sb.home, PATH: process.env.PATH ?? "" },
        });
        expect([runtime, jp.status, jp.stdout, jp.stderr]).toEqual([runtime, 0, "LOCKED_OK", ""]);
      } finally {
        locker.exec("ROLLBACK;");
        locker.close();
      }
    }
  });

  test("O14-INT-06 O-6 schema gate across versions 1/2/current/higher, both openers, Claude Code hook, and MCP", () => {
    const sb = makeSandbox("06", { customLsHome: true });
    const nbDir = authorizeWorkspace(sb);
    const nbPath = join(nbDir, "notebook.sqlite");
    const realWs = realpathSync(sb.ws);

    // Helper: create standalone SQLite DB with given schema_migrations rows.
    const makeVersionDb = (name: string, versions: number[] | null): string => {
      const p = join(sb.root, `${name}.sqlite`);
      const d = new Database(p);
      if (versions !== null) {
        d.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);");
        for (const v of versions) {
          d.exec(`INSERT INTO schema_migrations (version, applied_at) VALUES (${v}, ${NOW_MS});`);
        }
      }
      d.close();
      return p;
    };

    expect(workspaceNotebookSchemaOutdated(makeVersionDb("v1", [1]))).toBe(true);
    expect(workspaceNotebookSchemaOutdated(makeVersionDb("v2", [1, 2]))).toBe(true);
    expect(workspaceNotebookSchemaOutdated(makeVersionDb("vcur", [1, 2, CURRENT_SQLITE_SCHEMA_VERSION]))).toBe(false);
    expect(
      workspaceNotebookSchemaOutdated(makeVersionDb("vhi", [1, 2, CURRENT_SQLITE_SCHEMA_VERSION, CURRENT_SQLITE_SCHEMA_VERSION + 1])),
    ).toBe(false);
    expect(workspaceNotebookSchemaOutdated(makeVersionDb("vempty", []))).toBe(false);
    expect(workspaceNotebookSchemaOutdated(makeVersionDb("vnotable", null))).toBe(false);

    // Downgrade the authorized workspace notebook to v2 and then v1; verify both openers refuse without upgrading.
    for (const targetVer of [2, 1] as const) {
      const d = new Database(nbPath);
      d.exec(`DELETE FROM schema_migrations WHERE version > ${targetVer};`);
      d.close();

      const ro = withLearningStorage({ root: sb.lsHome, forbiddenRoots: [sb.fakeTmp] }, () =>
        openAuthorizedWorkspaceKernelReadOnly(realWs, { nowMs: NOW_MS }),
      );
      expect(ro.status === "unavailable" && ro.reason).toBe("notebook_schema_outdated");

      expect(() =>
        withLearningStorage({ root: sb.lsHome, forbiddenRoots: [sb.fakeTmp] }, () =>
          openWorkspaceKernel(realWs, { principal: "owner", requireExistingGrant: true }),
        ),
      ).toThrow("notebook_schema_outdated");

      const check = new Database(nbPath, { readonly: true });
      const row = check.query("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
      check.close();
      expect(row.v).toBe(targetVer);
    }

    // Re-seed notebook at v2 for real in-process Claude Code hook and MCP tool checks.
    const setV2 = new Database(nbPath);
    setV2.exec("DELETE FROM schema_migrations WHERE version > 2;");
    setV2.exec("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (2, 1);");
    setV2.close();

    // Real in-process Claude Code hook (with LEARNING_SCIENTIST_HOME set in env): injects nothing and keeps v2.
    const installRes = runCli(sb, [
      "install",
      "--host",
      "claude-code",
      "--workspace",
      sb.ws,
      "--principal",
      "owner",
      "--host-version",
      CC_VER,
      "--apply",
    ]);
    expect(installRes.exitCode).toBe(0);
    const hookConfigPath = (JSON.parse(installRes.stdout) as { hookConfigPath: string }).hookConfigPath;

    const hookRes = runClaudeHookEntry({
      argv: ["--config", hookConfigPath],
      stdinText: JSON.stringify({
        session_id: "sess-o14-06",
        transcript_path: join(sb.home, ".claude", "projects", "ws", "sess-o14-06.jsonl"),
        cwd: realWs,
        prompt_id: "prompt-o14-06",
        permission_mode: "default",
        hook_event_name: "UserPromptSubmit",
        prompt: "What is our deploy checklist?",
      }),
      env: { ...sb.env, LEARNING_SCIENTIST_HOME: sb.lsHome },
      forbiddenRoots: [sb.fakeTmp],
      now: () => NOW_MS,
    });
    expect(hookRes.exitCode).toBe(0);
    expect(hookRes.stdout).toBe("");
    expect(hookRes.stderr).toBe("");
    expect(hookRes.reason).toBe("unavailable:notebook_schema_outdated");
    const hookCfgDoc = JSON.parse(readFileSync(hookConfigPath, "utf8")) as { auditLog: string };
    const auditLines = readFileSync(hookCfgDoc.auditLog, "utf8").trim().split("\n");
    const lastAudit = JSON.parse(auditLines[auditLines.length - 1]!) as { reason: string };
    expect(lastAudit.reason).toBe("unavailable:notebook_schema_outdated");

    // Real in-process MCP tool calls (with storageRoot & LEARNING_SCIENTIST_HOME set): refuse with unavailable:notebook_schema_outdated.
    const mcpBinding = { path: realWs, realPath: realWs, authenticatedPrincipal: "owner" };
    const mcpCtx = {
      config: { schemaVersion: 1 as const, storageRoot: sb.lsHome, workspaces: [mcpBinding] },
      binding: mcpBinding,
      forbiddenRoots: [sb.fakeTmp],
      env: { ...sb.env, LEARNING_SCIENTIST_HOME: sb.lsHome },
      now: () => NOW_MS,
    };
    const recallRes = executeValidatedToolCall({ name: "ls_recall", args: { query: "deploy checklist" } }, mcpCtx);
    expect(recallRes.structuredContent.status).toBe("unavailable:notebook_schema_outdated");
    expect(recallRes.content[0].text).toBe("");

    const statusRes = executeValidatedToolCall({ name: "ls_status", args: {} }, mcpCtx);
    expect(statusRes.structuredContent.status).toBe("unavailable:notebook_schema_outdated");

    // Verify notebook remained strictly at schema version 2 after hook and MCP calls.
    const verifyDb = new Database(nbPath, { readonly: true });
    const verRow = verifyDb.query("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number };
    verifyDb.close();
    expect(verRow.v).toBe(2);
  });
});
