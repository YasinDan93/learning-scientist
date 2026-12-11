// r11 O1.8 internal boundary tests (Handoff §4.8).
// Offline, zero model calls, zero network access, never runs real hosts, never touches real home dirs.
// Self-contained so all tests pass both in the main repo and in the exported OSS package.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import {
  AGY_VERSION_MATRIX_REVISION,
  assessAgyVersion,
  SUPPORTED_AGY_VERSIONS,
} from "../../src/learning-scientist/host/agy/version-matrix.ts";
import {
  assessClaudeCodeVersion,
  CLAUDE_CODE_VERSION_MATRIX_REVISION,
  SUPPORTED_CLAUDE_CODE_VERSIONS,
} from "../../src/learning-scientist/host/claude-code/version-matrix.ts";
import {
  assessCodexVersion,
  CODEX_VERSION_MATRIX_REVISION,
  SUPPORTED_CODEX_CLI_VERSIONS,
} from "../../src/learning-scientist/host/codex/version-matrix.ts";
import { removeDirWithRetry } from "./helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const LS_DIR = join(REPO_ROOT, "src/learning-scientist");
const SQLITE_CASE = join(import.meta.dir, "r11-o18-sqlite.case.ts");
const MCP_RACE_CASE = join(import.meta.dir, "r11-o18-mcp-race.case.ts");
const NOW_MS = Date.UTC(2026, 11, 20, 8, 0, 0);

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
  readonly ft: string;
  readonly ls: string;
  readonly cc: string;
  readonly codexHome: string;
  readonly agyData: string;
  readonly bin: string;
  readonly env: Record<string, string>;
}

function makeSandbox(tag: string): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `o18-int-${tag}-`)));
  createdDirs.push(root);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const ft = join(root, "ft");
  const ls = join(root, "ls-home");
  const cc = join(root, "claude-cfg");
  const codexHome = join(root, "codex-home");
  const agyData = join(root, "agy-data");
  for (const d of [home, ws, ft, cc, codexHome, agyData]) {
    mkdirSync(d, { recursive: true });
  }
  const bin = join(root, "learning-scientist");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  return {
    root,
    home,
    ws,
    ft,
    ls,
    cc,
    codexHome,
    agyData,
    bin,
    env: {
      HOME: home,
      CLAUDE_CONFIG_DIR: cc,
      CODEX_HOME: codexHome,
      LEARNING_SCIENTIST_HOME: ls,
    },
  };
}

describe("r11 O1.8 internal tests", () => {
  test.skipIf(process.platform === "win32")("O18-INT-01 N-1 & N-2 Bun sqlite spy verifies writable/non-immutable object options, zero plain-path retry on failure, and Node idle read path", () => {
    const sb = makeSandbox("01-sqlite");
    const r = spawnSync("bun", ["test", SQLITE_CASE], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        HOME: sb.home,
        PATH: process.env.PATH ?? "",
        O18_INT_LS: LS_DIR,
        O18_INT_ROOT: sb.root,
      },
    });
    const out = r.stdout + r.stderr;
    expect([r.status, out.includes(" 2 pass"), out.includes(" 0 fail")]).toEqual([0, true, true]);

    // Verify Node path opens idle immutable DB cleanly via node:sqlite without creating side files or modifying flags.
    const nodeDb = join(sb.root, "node-idle.sqlite");
    const script = [
      `const { existsSync, rmSync } = await import("node:fs");`,
      `const { openSqliteDatabase } = await import(${JSON.stringify(join(LS_DIR, "store/sqlite-compat.ts"))});`,
      `const rw = openSqliteDatabase(${JSON.stringify(nodeDb)}, { create: true, readwrite: true });`,
      `rw.exec("PRAGMA journal_mode = WAL; CREATE TABLE k (v TEXT); INSERT INTO k VALUES ('ok');");`,
      `rw.close();`,
      `rmSync(${JSON.stringify(`${nodeDb}-wal`)}, { force: true });`,
      `rmSync(${JSON.stringify(`${nodeDb}-shm`)}, { force: true });`,
      `const ro = openSqliteDatabase(${JSON.stringify(nodeDb)}, { readonly: true, create: false, snapshotWhenIdle: true });`,
      `const row = ro.query("SELECT v FROM k").get();`,
      `let writeFailed = false;`,
      `try { ro.exec("INSERT INTO k VALUES ('no');"); } catch { writeFailed = true; }`,
      `ro.close();`,
      `process.stdout.write(JSON.stringify({ v: row && row.v, writeFailed, wal: existsSync(${JSON.stringify(`${nodeDb}-wal`)}), shm: existsSync(${JSON.stringify(`${nodeDb}-shm`)}) }));`,
    ].join(" ");
    const nr = spawnSync("node", ["--experimental-strip-types", "--input-type=module", "-e", script], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: { HOME: sb.home, PATH: process.env.PATH ?? "" },
    });
    expect(nr.status).toBe(0);
    expect(JSON.parse(nr.stdout)).toEqual({ v: "ok", writeFailed: true, wal: false, shm: false });
  });

  test("O18-INT-02 N-3 install --host mcp post-lock replanning, binary_missing note, unquoted single-quote paths, and unsupported mcp subcommands", () => {
    const sb = makeSandbox("02-mcp");
    const r = spawnSync("bun", ["test", MCP_RACE_CASE], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        HOME: sb.home,
        PATH: process.env.PATH ?? "",
        O18_INT_LS: LS_DIR,
        O18_INT_ROOT: sb.root,
      },
    });
    const out = r.stdout + r.stderr;
    expect([r.status, out.includes(" 1 pass"), out.includes(" 0 fail")]).toEqual([0, true, true]);

    // Dry run with missing bin succeeds with notes: ["binary_missing"] and accepts single-quote paths (no path_unquotable).
    const quotedWs = join(sb.root, "owner's project");
    mkdirSync(quotedWs);
    const missingBin = join(sb.root, "o'tool", "learning-scientist");
    const dry = runLearningScientistCli({
      argv: ["install", "--host", "mcp", "--workspace", quotedWs, "--principal", "owner", "--bin", missingBin],
      env: sb.env,
      forbiddenRoots: [sb.ft],
      now: () => NOW_MS,
    });
    expect(dry.exitCode).toBe(0);
    const dryJson = JSON.parse(dry.stdout) as { notes: string[]; workspace: string; applied: boolean };
    expect([dryJson.applied, dryJson.notes, dryJson.workspace]).toEqual([false, ["binary_missing"], quotedWs]);

    // uninstall --host mcp and doctor --host mcp are usage errors.
    for (const argv of [
      ["uninstall", "--host", "mcp", "--workspace", sb.ws],
      ["doctor", "--host", "mcp", "--workspace", sb.ws],
    ]) {
      const u = runLearningScientistCli({ argv, env: sb.env, forbiddenRoots: [sb.ft], now: () => NOW_MS });
      expect([argv[0], u.exitCode, u.stdout, u.stderr.startsWith("usage: learning-scientist")]).toEqual([
        argv[0],
        2,
        "",
        true,
      ]);
    }
  });

  test("O18-INT-03 N-4 on win32 uninstall works for both AGY and Codex and hook refusal precedes other validation", () => {
    const sb = makeSandbox("03-win32");

    // On win32, hook install fails with hooks_unsupported_on_windows BEFORE workspace/version validation.
    const earlyRefuse = runLearningScientistCli({
      argv: [
        "install",
        "--host",
        "claude-code",
        "--workspace",
        join(sb.root, "does-not-exist"),
        "--principal",
        "",
        "--host-version",
        "0.0.1",
        "--apply",
      ],
      env: sb.env,
      forbiddenRoots: [sb.ft],
      now: () => NOW_MS,
      platform: "win32",
    });
    expect([earlyRefuse.exitCode, JSON.parse(earlyRefuse.stdout).error, earlyRefuse.stderr.includes("install --host mcp")]).toEqual([
      2,
      "hooks_unsupported_on_windows",
      true,
    ]);

    // Install AGY and Codex on linux, then uninstall both cleanly on win32.
    const agyInst = runLearningScientistCli({
      argv: [
        "install",
        "--host",
        "agy",
        "--workspace",
        sb.ws,
        "--principal",
        "owner",
        "--host-version",
        "1.5.0",
        "--agy-data-dir",
        sb.agyData,
        "--bin",
        sb.bin,
        "--apply",
      ],
      env: sb.env,
      forbiddenRoots: [sb.ft],
      now: () => NOW_MS,
      platform: "linux",
    });
    expect(agyInst.exitCode).toBe(0);
    const agyUn = runLearningScientistCli({
      argv: ["uninstall", "--host", "agy", "--workspace", sb.ws, "--apply"],
      env: sb.env,
      forbiddenRoots: [sb.ft],
      now: () => NOW_MS,
      platform: "win32",
    });
    expect([agyUn.exitCode, JSON.parse(agyUn.stdout).hostConfigChange]).toEqual([0, "removed"]);
    expect(readFileSync(join(sb.ws, ".agents", "hooks.json"), "utf8").includes("hook agy")).toBe(false);

    const cxInst = runLearningScientistCli({
      argv: [
        "install",
        "--host",
        "codex",
        "--workspace",
        sb.ws,
        "--principal",
        "owner",
        "--host-version",
        "0.174.1-alpha.2",
        "--bin",
        sb.bin,
        "--apply",
      ],
      env: sb.env,
      forbiddenRoots: [sb.ft],
      now: () => NOW_MS,
      platform: "linux",
    });
    expect(cxInst.exitCode).toBe(0);
    const cxUn = runLearningScientistCli({
      argv: ["uninstall", "--host", "codex", "--workspace", sb.ws, "--apply"],
      env: sb.env,
      forbiddenRoots: [sb.ft],
      now: () => NOW_MS,
      platform: "win32",
    });
    expect([cxUn.exitCode, JSON.parse(cxUn.stdout).hostConfigChange]).toEqual([0, "removed"]);
    expect(readFileSync(join(sb.codexHome, "config.toml"), "utf8").includes("learning-scientist")).toBe(false);
    expect(existsSync(join(sb.ls, "config", "install.lock"))).toBe(false);
  });

  test("O18-INT-04 N-5 strict version range boundaries across Claude Code, AGY, and Codex CLI", () => {
    expect([
      CLAUDE_CODE_VERSION_MATRIX_REVISION,
      AGY_VERSION_MATRIX_REVISION,
      CODEX_VERSION_MATRIX_REVISION,
    ]).toEqual([
      "claude-code-matrix-2026-12-10-v2",
      "agy-matrix-2026-12-10-v2",
      "codex-cli-matrix-2026-12-10-v2",
    ]);
    expect([
      [...SUPPORTED_CLAUDE_CODE_VERSIONS],
      [...SUPPORTED_AGY_VERSIONS],
      [...SUPPORTED_CODEX_CLI_VERSIONS],
    ]).toEqual([["2.1.340"], ["1.4.10", "2.39.0"], ["0.174.0-alpha.17"]]);

    const ccYes = ["2.1.340", "2.1.341", "2.2.0", "2.999.0", "2.100.99999"];
    const ccNo = [
      "2.1.339",
      "2.1.0",
      "2.0.999",
      "3.0.0",
      "02.1.340",
      "2.01.340",
      "2.1.0340",
      "2.2.00",
      "2.1.340-alpha.1",
      "2.1.340+1",
      "+2.1.340",
      "-2.1.340",
      "2.1.340\n",
      "2.1.340\r",
      "",
    ];
    for (const v of ccYes) expect([v, assessClaudeCodeVersion(v).status]).toEqual([v, "supported"]);
    for (const v of ccNo) expect([v, assessClaudeCodeVersion(v).status]).toEqual([v, "unsupported"]);

    const agyYes = ["1.4.10", "1.4.11", "1.5.0", "1.99.99", "2.39.0", "2.39.1", "2.40.0", "2.999.0"];
    const agyNo = [
      "1.4.9",
      "1.4.0",
      "1.3.99",
      "1.4.010",
      "2.0.0",
      "2.38.999",
      "2.39.00",
      "3.0.0",
      "1.4.10-alpha.1",
      "2.39.0-beta.1",
      "01.4.10",
      "02.39.0",
      "",
    ];
    for (const v of agyYes) expect([v, assessAgyVersion(v).status]).toEqual([v, "supported"]);
    for (const v of agyNo) expect([v, assessAgyVersion(v).status]).toEqual([v, "unsupported"]);

    const cxYes = [
      "0.174.0-alpha.17",
      "0.174.0-alpha.18",
      "0.174.0-alpha.100",
      "0.174.0",
      "0.174.1-alpha.0",
      "0.174.1-alpha.1",
      "0.174.1",
      "0.174.99",
    ];
    const cxNo = [
      "0.174.0-alpha.16",
      "0.174.0-alpha.0",
      "0.174.0-alpha.017",
      "0.174.0-alpha.17.1",
      "0.174.0-alpha.17-extra",
      "0.174.0-ALPHA.17",
      "0.174.0-beta.17",
      "0.174.0-",
      "0.173.99",
      "0.175.0-alpha.0",
      "0.175.0",
      "00.174.0",
      "0.0174.0",
      "0.174.00",
      "1.174.0",
      "",
    ];
    for (const v of cxYes) expect([v, assessCodexVersion(v).status]).toEqual([v, "supported"]);
    for (const v of cxNo) expect([v, assessCodexVersion(v).status]).toEqual([v, "unsupported"]);
  });
});
