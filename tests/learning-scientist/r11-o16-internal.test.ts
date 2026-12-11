// r11 O1.6 internal boundary tests (Handoff §4.8).
// Offline, zero model calls, zero network access, never runs real hosts, never touches real home dirs.
// Self-contained so all tests pass both in the main repo and in the exported OSS package.
// All assertions after removing/modifying -wal/-shm run in fresh Bun and Node child processes.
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
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { externalWorkspaceDir } from "../../src/learning-scientist/session/storage-locator.ts";
import { removeDirWithRetry } from "./helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const LS_DIR = join(REPO_ROOT, "src/learning-scientist");
const RACE_CASE = join(import.meta.dir, "r11-o16-race.case.ts");
const NOW_MS = Date.UTC(2026, 11, 14, 9, 0, 0);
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
  readonly ccDir: string;
  readonly codexHome: string;
  readonly env: Record<string, string>;
}

function makeSandbox(tag: string): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `o16-int-${tag}-`)));
  createdDirs.push(root);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const fakeTmp = join(root, "forbidden-tmp");
  const lsHome = join(root, "ls-home");
  const ccDir = join(root, "claude-cfg");
  const codexHome = join(root, "codex-home");
  for (const d of [home, ws, fakeTmp, ccDir, codexHome, join(lsHome, "bin")]) {
    mkdirSync(d, { recursive: true });
  }
  const bin = join(lsHome, "bin", process.platform === "win32" ? "learning-scientist.exe" : "learning-scientist");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") {
    chmodSync(bin, 0o755);
  }
  return {
    root,
    home,
    ws,
    lsHome,
    fakeTmp,
    ccDir,
    codexHome,
    env: {
      HOME: home,
      USERPROFILE: home,
      CLAUDE_CONFIG_DIR: ccDir,
      CODEX_HOME: codexHome,
      LEARNING_SCIENTIST_HOME: lsHome,
    },
  };
}

function runCli(
  sb: Sandbox,
  argv: readonly string[],
  opts?: { readonly env?: Record<string, string>; readonly answer?: string | null; readonly platform?: string },
) {
  return runLearningScientistCli({
    argv,
    env: opts?.env ?? sb.env,
    forbiddenRoots: [sb.fakeTmp],
    now: () => NOW_MS,
    confirm: () => opts?.answer ?? null,
    ...(opts?.platform !== undefined ? { platform: opts.platform } : {}),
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
    console.warn("[SKIP] read-only directory (0500) is still writable in this environment");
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
      if (st.isSymbolicLink()) out[childRel] = `link:${readlinkSync(full)}`;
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

function runFresh(sb: Sandbox, runtime: "bun" | "node", body: string, arg = ""): Record<string, any> {
  const script = join(sb.root, `fresh-${runtime}-${Math.random().toString(36).slice(2)}.mjs`);
  writeFileSync(
    script,
    `import { join } from "node:path";\nimport { pathToFileURL } from "node:url";\nconst LS = ${JSON.stringify(LS_DIR)};\nconst imp = (rel) => import(pathToFileURL(join(LS, rel)).href);\nconst env = ${JSON.stringify(sb.env)};\nconst ft = ${JSON.stringify(sb.fakeTmp)};\n${body}\n`,
  );
  const args = runtime === "node" ? ["--experimental-strip-types", "--no-warnings", script] : [script];
  const childEnv: Record<string, string | undefined> = {
    ...process.env,
    HOME: sb.home,
    USERPROFILE: sb.home,
  };
  delete childEnv.LEARNING_SCIENTIST_HOME;
  const exe = runtime === "bun" ? process.execPath : "node";
  const p = spawnSync(exe, [...args, arg], {
    encoding: "utf8",
    env: childEnv,
  });
  expect([runtime, p.status, p.stderr]).toEqual([runtime, 0, ""]);
  return JSON.parse(p.stdout) as Record<string, any>;
}

function splitDbStateInChild(dbPath: string, preSql: string, walSql: string): void {
  const r = spawnSync(
    process.execPath,
    [
      "-e",
      `const { Database } = require("bun:sqlite"); const fs = require("node:fs"); const p = ${JSON.stringify(dbPath)};` +
        `const d = new Database(p); d.exec(${JSON.stringify(preSql)});` +
        `d.exec("PRAGMA wal_checkpoint(TRUNCATE); PRAGMA wal_autocheckpoint = 0;");` +
        `d.exec(${JSON.stringify(walSql)});` +
        `const w = fs.readFileSync(p + "-wal"); d.close(); fs.writeFileSync(p + "-wal", w); fs.rmSync(p + "-shm", { force: true });`,
    ],
    { encoding: "utf8" },
  );
  expect([r.status, r.stderr, lstatSync(`${dbPath}-wal`).size > 0, existsSync(`${dbPath}-shm`)]).toEqual([
    0,
    "",
    true,
    false,
  ]);
}

describe("r11 O1.6 internal tests", () => {
  test.skipIf(process.platform === "win32")("O16-INT-01 W-1 held lock shapes (file, dir, dangling/live symlink) block Claude Code, AGY, and Codex install & uninstall with exact conflict output and zero writes", () => {
    const shapes = ["file", "dir", "dangling-link", "live-link"] as const;
    for (const shape of shapes) {
      const sb = makeSandbox(`01-${shape}`);
      const agyData = join(sb.root, "agy-data");
      mkdirSync(agyData);
      const cfgDir = join(sb.lsHome, "config");
      mkdirSync(cfgDir, { recursive: true });
      const lockPath = join(cfgDir, "install.lock");
      const extTarget = join(sb.root, "external-lock-target");

      if (shape === "file") {
        writeFileSync(lockPath, '{"schemaVersion":1,"pid":123,"token":"held"}\n', { mode: 0o600 });
      } else if (shape === "dir") {
        mkdirSync(lockPath);
      } else if (shape === "dangling-link") {
        if (!tryCreateSymlink(extTarget, lockPath)) continue;
      } else {
        writeFileSync(extTarget, "external-keep\n");
        if (!tryCreateSymlink(extTarget, lockPath)) continue;
      }

      const before = snapshotTree(sb.root);
      const cases: Array<["install" | "uninstall", readonly string[]]> = [
        ["install", ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]],
        ["install", ["install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", AGY_VER, "--agy-data-dir", agyData, "--apply"]],
        ["install", ["install", "--host", "codex", "--workspace", sb.ws, "--principal", "owner", "--host-version", CODEX_VER, "--apply"]],
        ["uninstall", ["uninstall", "--host", "claude-code", "--workspace", sb.ws, "--apply"]],
        ["uninstall", ["uninstall", "--host", "agy", "--workspace", sb.ws, "--apply"]],
        ["uninstall", ["uninstall", "--host", "codex", "--workspace", sb.ws, "--apply"]],
      ];

      for (const [action, argv] of cases) {
        const r = runCli(sb, argv);
        const out = JSON.parse(r.stdout) as Record<string, unknown>;
        expect([shape, action, r.exitCode, out]).toEqual([
          shape,
          action,
          2,
          { action, error: "install_in_progress", lockPath },
        ]);
        expect(r.stderr.includes(lockPath)).toBe(true);
        expect(r.stderr.trim().includes("\n")).toBe(false);
        expect(snapshotTree(sb.root)).toEqual(before);
      }
    }
  });

  test.skipIf(process.platform === "win32")("O16-INT-02 W-1 dry-run & validation errors never touch lock; never-installed uninstall leaves no dirs; lock removed after success & failure", () => {
    const canRo = canEnforceReadOnlyDir(makeSandbox("02-probe").root);

    // 1. Dry-run and validation errors write nothing (and succeed/fail without touching lock even when lock exists).
    const sb = makeSandbox("02-val");
    const agyData = join(sb.root, "agy-data");
    mkdirSync(agyData);
    const snap0 = snapshotTree(sb.root);
    expect(runCli(sb, ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_VER]).exitCode).toBe(0);
    expect(runCli(sb, ["install", "--host", "codex", "--workspace", sb.ws, "--principal", "owner", "--host-version", CODEX_VER]).exitCode).toBe(0);
    expect(runCli(sb, ["uninstall", "--host", "claude-code", "--workspace", sb.ws]).exitCode).toBe(0);
    expect(runCli(sb, ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", "0.0.0", "--apply"]).exitCode).toBe(2);
    expect(runCli(sb, ["install", "--host", "codex", "--workspace", sb.ws, "--principal", "owner", "--host-version", "0.0.0", "--apply"]).exitCode).toBe(2);
    expect(snapshotTree(sb.root)).toEqual(snap0);

    // 2. Never-installed uninstall --apply across all three hosts creates zero leftover dirs (missing root & missing config/).
    for (const host of ["claude-code", "agy", "codex"] as const) {
      const sbFresh = makeSandbox(`02-un-${host}`);
      const neverRoot = join(sbFresh.root, "never-existed-root");
      const rMissing = runCli(sbFresh, ["uninstall", "--host", host, "--workspace", sbFresh.ws, "--apply"], {
        env: { ...sbFresh.env, LEARNING_SCIENTIST_HOME: neverRoot },
      });
      expect([host, rMissing.exitCode, existsSync(neverRoot)]).toEqual([host, 0, false]);

      const beforeExistingRoot = snapshotTree(sbFresh.root);
      const rNoCfg = runCli(sbFresh, ["uninstall", "--host", host, "--workspace", sbFresh.ws, "--apply"]);
      expect([host, rNoCfg.exitCode, snapshotTree(sbFresh.root)]).toEqual([host, 0, beforeExistingRoot]);
    }

    // 3. Success and failure paths leave no lock behind (install success, uninstall success, record-dir failure, read-only host dir failure).
    const sbLife = makeSandbox("02-life");
    const lockPath = join(sbLife.lsHome, "config", "install.lock");
    expect(runCli(sbLife, ["install", "--host", "claude-code", "--workspace", sbLife.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]).exitCode).toBe(0);
    expect(existsSync(lockPath)).toBe(false);
    expect(runCli(sbLife, ["uninstall", "--host", "claude-code", "--workspace", sbLife.ws, "--apply"]).exitCode).toBe(0);
    expect(existsSync(lockPath)).toBe(false);

    if (canRo) {
      const sbRo = makeSandbox("02-ro");
      writeFileSync(join(sbRo.ccDir, "settings.json"), "{}\n");
      chmodSync(sbRo.ccDir, 0o500);
      try {
        const r = runCli(sbRo, ["install", "--host", "claude-code", "--workspace", sbRo.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]);
        expect([r.exitCode, JSON.parse(r.stdout).error]).toEqual([2, "write_failed"]);
      } finally {
        chmodSync(sbRo.ccDir, 0o700);
      }
      expect(existsSync(join(sbRo.lsHome, "config", "install.lock"))).toBe(false);
      expect(readdirSync(join(sbRo.lsHome, "config"))).toEqual([]);
    }
  });

  test.skipIf(process.platform === "win32")("O16-INT-03 W-1 isolated race child covers content-guarded rollback (record, hook config, mcp.json), foreign lock preservation, umask 000 0600, and Codex lock", () => {
    const sb = makeSandbox("03-race");
    const r = spawnSync("bun", ["test", RACE_CASE], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        HOME: sb.home,
        PATH: process.env.PATH ?? "",
        O16_INT_LS: LS_DIR,
        O16_INT_ROOT: sb.root,
      },
    });
    const out = r.stdout + r.stderr;
    expect([r.status, out.includes(" 3 pass"), out.includes(" 0 fail")]).toEqual([0, true, true]);
  });

  test("O16-INT-04 W-2 Bun and Node child processes refuse all 3 mismatched main/WAL version combos across hooks, MCP, openers, and CLI with zero writes; 0-byte -wal unaffected", () => {
    const combos: Array<[string, string, string]> = [
      ["main-v3-wal-v2", "SELECT 1;", "DELETE FROM schema_migrations WHERE version = 3;"],
      ["main-v3-wal-v9", "SELECT 1;", "INSERT INTO schema_migrations (version, applied_at) VALUES (9, 1);"],
      ["main-v2-wal-v3", "DELETE FROM schema_migrations WHERE version = 3;", "INSERT INTO schema_migrations (version, applied_at) VALUES (3, 1);"],
    ];

    for (const [label, preSql, walSql] of combos) {
      const sb = makeSandbox(`04-${label}`);
      const rem = runCli(
        sb,
        ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "release.rule", "--summary", "Run full checks before release.", "--tags", "release,checks", "--apply"],
        { answer: "yes" },
      );
      expect(rem.exitCode).toBe(0);
      const inst = runCli(
        sb,
        ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"],
        process.platform === "win32" ? { platform: "linux" } : undefined,
      );
      expect(inst.exitCode).toBe(0);
      const hookCfg = JSON.parse(inst.stdout).hookConfigPath as string;
      const auditLog = JSON.parse(inst.stdout).hookConfig.auditLog as string;
      const nbDir = externalWorkspaceDir(sb.lsHome, realpathSync(sb.ws));
      const dbPath = join(nbDir, "notebook.sqlite");

      splitDbStateInChild(dbPath, preSql, walSql);
      const before = snapshotTree(nbDir);
      const realWs = realpathSync(sb.ws);

      for (const [idx, rt] of (["bun", "node"] as const).entries()) {
        // 1. walFramesWithoutIndex & workspaceNotebookSchemaOutdated
        const probe = runFresh(
          sb,
          rt,
          `const c = await imp("store/sqlite-compat.ts");` +
            `const w = await imp("session/workspace-store.ts");` +
            `process.stdout.write(JSON.stringify({ missing: c.walFramesWithoutIndex(${JSON.stringify(dbPath)}), outdated: w.workspaceNotebookSchemaOutdated(${JSON.stringify(dbPath)}) }));`,
        );
        expect([label, rt, probe]).toEqual([label, rt, { missing: true, outdated: false }]);

        // 2. Both workspace openers
        const openers = runFresh(
          sb,
          rt,
          `const loc = await imp("session/storage-locator.ts");` +
            `const w = await imp("session/workspace-store.ts");` +
            `const ro = loc.withLearningStorage({ root: env.LEARNING_SCIENTIST_HOME, forbiddenRoots: [ft] }, () => w.openAuthorizedWorkspaceKernelReadOnly(${JSON.stringify(realWs)}, { nowMs: ${NOW_MS} }));` +
            `let kw = "opened";` +
            `try { loc.withLearningStorage({ root: env.LEARNING_SCIENTIST_HOME, forbiddenRoots: [ft] }, () => w.openWorkspaceKernel(${JSON.stringify(realWs)}, { principal: "owner", requireExistingGrant: true }).close()); } catch (e) { kw = String(e && e.message); }` +
            `process.stdout.write(JSON.stringify({ roStatus: ro.status, roReason: ro.status === "unavailable" ? ro.reason : null, kw }));`,
        );
        expect([label, rt, openers]).toEqual([
          label,
          rt,
          { roStatus: "unavailable", roReason: "notebook_wal_index_missing", kw: "notebook_wal_index_missing" },
        ]);

        // 3. Claude Code hook
        const promptPayload = JSON.stringify({
          session_id: `sess-${label}-${rt}`,
          transcript_path: join(sb.ccDir, "projects", "ws", "sess.jsonl"),
          cwd: realWs,
          prompt_id: `prompt-${label}-${rt}-${idx}`,
          permission_mode: "default",
          hook_event_name: "UserPromptSubmit",
          prompt: "What are the release checks?",
        });
        const hk = runFresh(
          sb,
          rt,
          `const m = await imp("cli/main.ts");` +
            `const r = m.runLearningScientistCli({ argv: ["hook", "claude-code", "--config", ${JSON.stringify(hookCfg)}], stdinText: process.argv[2], env, forbiddenRoots: [ft], now: () => ${NOW_MS} });` +
            `process.stdout.write(JSON.stringify({ exitCode: r.exitCode, stdout: r.stdout, stderr: r.stderr }));`,
          promptPayload,
        );
        const lastAudit = JSON.parse(readFileSync(auditLog, "utf8").trim().split("\n").pop()!) as { reason: string };
        expect([label, rt, hk, lastAudit.reason]).toEqual([
          label,
          rt,
          { exitCode: 0, stdout: "", stderr: "" },
          "unavailable:notebook_wal_index_missing",
        ]);

        // 4. MCP ls_recall & ls_status
        const mcp = runFresh(
          sb,
          rt,
          `const t = await imp("mcp/tools.ts");` +
            `const b = { path: ${JSON.stringify(realWs)}, realPath: ${JSON.stringify(realWs)}, authenticatedPrincipal: "owner" };` +
            `const ctx = { config: { schemaVersion: 1, storageRoot: env.LEARNING_SCIENTIST_HOME, workspaces: [b] }, binding: b, forbiddenRoots: [ft], env, now: () => ${NOW_MS} };` +
            `const r1 = t.executeValidatedToolCall({ name: "ls_recall", args: { query: "release checks" } }, ctx);` +
            `const r2 = t.executeValidatedToolCall({ name: "ls_status", args: {} }, ctx);` +
            `process.stdout.write(JSON.stringify({ recall: r1.structuredContent.status, text: r1.content[0].text, status: r2.structuredContent.status }));`,
        );
        expect([label, rt, mcp]).toEqual([
          label,
          rt,
          { recall: "unavailable:notebook_wal_index_missing", text: "", status: "unavailable:notebook_wal_index_missing" },
        ]);

        // 5. CLI proposals list & doctor
        const cliRes = runFresh(
          sb,
          rt,
          `const m = await imp("cli/main.ts");` +
            `const pl = m.runLearningScientistCli({ argv: ["proposals", "list", "--workspace", ${JSON.stringify(sb.ws)}], env, forbiddenRoots: [ft], now: () => ${NOW_MS} });` +
            `const doc = m.runLearningScientistCli({ argv: ["doctor", "--host", "claude-code", "--workspace", ${JSON.stringify(sb.ws)}], env, forbiddenRoots: [ft], now: () => ${NOW_MS} });` +
            `process.stdout.write(JSON.stringify({ plCode: pl.exitCode, plErr: JSON.parse(pl.stdout).error, docAuth: JSON.parse(doc.stdout).entries[0].authorization }));`,
        );
        expect([label, rt, cliRes]).toEqual([
          label,
          rt,
          { plCode: 1, plErr: "notebook_wal_index_missing", docAuth: "wal_index_missing" },
        ]);

        // Zero files created or modified in notebook directory!
        expect([label, rt, snapshotTree(nbDir)]).toEqual([label, rt, before]);
      }
    }

    // Control: 0-byte -wal without -shm is unaffected in both Bun and Node (CLI, hook, MCP all succeed).
    const sbZero = makeSandbox("04-zero-wal");
    expect(
      runCli(
        sbZero,
        ["remember", "--workspace", sbZero.ws, "--principal", "owner", "--key", "release.rule", "--summary", "Run full checks before release.", "--tags", "release,checks", "--apply"],
        { answer: "yes" },
      ).exitCode,
    ).toBe(0);
    const instZ = runCli(
      sbZero,
      ["install", "--host", "claude-code", "--workspace", sbZero.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"],
      process.platform === "win32" ? { platform: "linux" } : undefined,
    );
    expect(instZ.exitCode).toBe(0);
    const hookCfgZ = JSON.parse(instZ.stdout).hookConfigPath as string;
    const nbDirZ = externalWorkspaceDir(sbZero.lsHome, realpathSync(sbZero.ws));
    const dbPathZ = join(nbDirZ, "notebook.sqlite");
    const realWsZ = realpathSync(sbZero.ws);

    for (const [idx, rt] of (["bun", "node"] as const).entries()) {
      const prepZ = spawnSync(
        process.execPath,
        [
          "-e",
          `const { Database } = require("bun:sqlite"); const fs = require("node:fs"); const p = ${JSON.stringify(dbPathZ)};` +
            `const d = new Database(p); d.exec("PRAGMA wal_checkpoint(TRUNCATE);"); d.close();` +
            `fs.rmSync(p + "-shm", { force: true }); fs.writeFileSync(p + "-wal", "");`,
        ],
        { encoding: "utf8" },
      );
      expect(prepZ.status).toBe(0);
      const snapZ = snapshotTree(nbDirZ);
      const plZ = runFresh(
        sbZero,
        rt,
        `const m = await imp("cli/main.ts");` +
          `const r = m.runLearningScientistCli({ argv: ["proposals", "list", "--workspace", ${JSON.stringify(sbZero.ws)}], env, forbiddenRoots: [ft], now: () => ${NOW_MS} });` +
          `process.stdout.write(JSON.stringify({ exitCode: r.exitCode, status: JSON.parse(r.stdout).status }));`,
      );
      expect([rt, plZ, snapshotTree(nbDirZ)]).toEqual([rt, { exitCode: 0, status: "ok" }, snapZ]);

      const hkZ = runFresh(
        sbZero,
        rt,
        `const m = await imp("cli/main.ts");` +
          `const r = m.runLearningScientistCli({ argv: ["hook", "claude-code", "--config", ${JSON.stringify(hookCfgZ)}], stdinText: process.argv[2], env, forbiddenRoots: [ft], now: () => ${NOW_MS} });` +
          `process.stdout.write(JSON.stringify({ exitCode: r.exitCode, hasRule: r.stdout.includes("Run full checks before release.") }));`,
        JSON.stringify({
          session_id: `sess-zero-${rt}`,
          transcript_path: join(sbZero.ccDir, "projects", "ws", "sess.jsonl"),
          cwd: realWsZ,
          prompt_id: `prompt-zero-${rt}-${idx}`,
          permission_mode: "default",
          hook_event_name: "UserPromptSubmit",
          prompt: "What are the release checks?",
        }),
      );
      expect([rt, hkZ]).toEqual([rt, { exitCode: 0, hasRule: true }]);
    }
  }, 60_000);

  test.skipIf(process.platform === "win32")("O16-INT-05 W-1 §1.6 storage root or config/ as symlink to directory works for install --apply and uninstall --apply while lock file still refuses symlinks", () => {
    for (const kind of ["linked-ls-home", "linked-config-dir"] as const) {
      const sb = makeSandbox(`05-${kind}`);
      const agyData = join(sb.root, "agy-data");
      mkdirSync(agyData);

      let effLsHome = sb.lsHome;
      let effEnv = sb.env;
      if (kind === "linked-ls-home") {
        const realStore = join(sb.root, "real-ls-store");
        mkdirSync(join(realStore, "bin"), { recursive: true });
        const realBin = join(realStore, "bin", "learning-scientist");
        writeFileSync(realBin, "#!/bin/sh\nexit 0\n");
        chmodSync(realBin, 0o755);
        effLsHome = join(sb.root, "ls-home-link");
        if (!tryCreateSymlink(realStore, effLsHome)) continue;
        effEnv = { ...sb.env, LEARNING_SCIENTIST_HOME: effLsHome };

        // Never-installed uninstall --apply via linked storage root creates no leftover config/ and preserves the link.
        const preUn = runCli(sb, ["uninstall", "--host", "claude-code", "--workspace", sb.ws, "--apply"], { env: effEnv });
        expect([kind, preUn.exitCode, existsSync(join(realStore, "config")), lstatSync(effLsHome).isSymbolicLink()]).toEqual([
          kind,
          0,
          false,
          true,
        ]);
      } else {
        const realCfg = join(sb.root, "real-config-dir");
        mkdirSync(realCfg, { recursive: true });
        const cfgLink = join(sb.lsHome, "config");
        if (!tryCreateSymlink(realCfg, cfgLink)) continue;

        // Never-installed uninstall --apply via linked config/ preserves the link and leaves no lock.
        const preUn = runCli(sb, ["uninstall", "--host", "claude-code", "--workspace", sb.ws, "--apply"], { env: effEnv });
        expect([kind, preUn.exitCode, lstatSync(cfgLink).isSymbolicLink(), existsSync(join(cfgLink, "install.lock"))]).toEqual([
          kind,
          0,
          true,
          false,
        ]);
      }

      const lockPath = join(effLsHome, "config", "install.lock");

      // Install, doctor, and uninstall succeed for Claude Code, AGY, and Codex through the symlinked dir.
      for (const host of ["claude-code", "agy", "codex"] as const) {
        const installArgv =
          host === "claude-code"
            ? ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]
            : host === "agy"
              ? ["install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", AGY_VER, "--agy-data-dir", agyData, "--apply"]
              : ["install", "--host", "codex", "--workspace", sb.ws, "--principal", "owner", "--host-version", CODEX_VER, "--apply"];

        const inst = runCli(sb, installArgv, { env: effEnv });
        expect([kind, host, inst.exitCode, existsSync(lockPath)]).toEqual([kind, host, 0, false]);

        const doc = runCli(sb, ["doctor", "--host", host, "--workspace", sb.ws], { env: effEnv });
        expect([kind, host, doc.exitCode, JSON.parse(doc.stdout).entries[0].registered]).toEqual([kind, host, 0, true]);

        const un = runCli(sb, ["uninstall", "--host", host, "--workspace", sb.ws, "--apply"], { env: effEnv });
        expect([kind, host, un.exitCode, JSON.parse(un.stdout).hostConfigChange, existsSync(lockPath)]).toEqual([
          kind,
          host,
          0,
          "removed",
          false,
        ]);
      }

      // Even under a linked storage root / config dir, a symlink at install.lock itself is still refused as install_in_progress and untouched.
      const lockTarget = join(sb.root, "ext-lock-target");
      writeFileSync(lockTarget, "keep-lock-target\n");
      if (tryCreateSymlink(lockTarget, lockPath)) {
        const blockedInst = runCli(
          sb,
          ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"],
          { env: effEnv },
        );
        expect([kind, blockedInst.exitCode, JSON.parse(blockedInst.stdout).error]).toEqual([kind, 2, "install_in_progress"]);
        const blockedUn = runCli(sb, ["uninstall", "--host", "claude-code", "--workspace", sb.ws, "--apply"], { env: effEnv });
        expect([kind, blockedUn.exitCode, JSON.parse(blockedUn.stdout).error]).toEqual([kind, 2, "install_in_progress"]);
        expect([kind, lstatSync(lockPath).isSymbolicLink(), readFileSync(lockTarget, "utf8")]).toEqual([
          kind,
          true,
          "keep-lock-target\n",
        ]);
      }
    }

    // Dangling symlink or regular file at config/ still fails closed with write_failed.
    for (const badKind of ["dangling-link", "regular-file"] as const) {
      const sb = makeSandbox(`05-badcfg-${badKind}`);
      const cfgPath = join(sb.lsHome, "config");
      if (badKind === "dangling-link") {
        if (!tryCreateSymlink(join(sb.root, "does-not-exist"), cfgPath)) continue;
      } else {
        writeFileSync(cfgPath, "not-a-dir\n");
      }
      const rInst = runCli(sb, ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_VER, "--apply"]);
      expect([badKind, rInst.exitCode, JSON.parse(rInst.stdout).error]).toEqual([
        badKind,
        2,
        badKind === "regular-file" ? "mcp_config_not_regular" : "write_failed",
      ]);
      const rUn = runCli(sb, ["uninstall", "--host", "claude-code", "--workspace", sb.ws, "--apply"]);
      expect([badKind, rUn.exitCode, JSON.parse(rUn.stdout).error]).toEqual([badKind, 2, "write_failed"]);
    }
  });
});
