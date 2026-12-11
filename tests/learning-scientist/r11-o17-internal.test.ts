// r11 O1.7 internal boundary tests (Handoff §4.8).
// Offline, zero model calls, zero network access, never runs real hosts, never touches real home dirs.
// Self-contained so all tests pass both in the main repo and in the exported OSS package.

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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { removeDirWithRetry } from "./helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const LS_DIR = join(REPO_ROOT, "src/learning-scientist");
const RACE_CASE = join(import.meta.dir, "r11-o17-race.case.ts");
const NOW_MS = Date.UTC(2026, 11, 16, 8, 0, 0);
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
  const root = realpathSync(mkdtempSync(join(tmpdir(), `o17-int-${tag}-`)));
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
    codexHome,
    env: {
      HOME: home,
      CLAUDE_CONFIG_DIR: ccDir,
      CODEX_HOME: codexHome,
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

function runCli(sb: Sandbox, argv: readonly string[]) {
  return runLearningScientistCli({
    argv,
    env: sb.env,
    forbiddenRoots: [sb.fakeTmp],
    now: () => NOW_MS,
    confirm: () => null,
  });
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

describe.skipIf(process.platform === "win32")("r11 O1.7 internal tests", () => {
  test("O17-INT-01 W-1 isolated injection child verifies post-lock ownership replanning, dynamic hook-config removedFiles, and post-lock plan errors", () => {
    const sb = makeSandbox("01-race");
    const r = spawnSync("bun", ["test", RACE_CASE], {
      cwd: REPO_ROOT,
      encoding: "utf8",
      env: {
        HOME: sb.home,
        PATH: process.env.PATH ?? "",
        O17_INT_LS: LS_DIR,
        O17_INT_ROOT: sb.root,
      },
    });
    const out = r.stdout + r.stderr;
    expect([r.status, out.includes(" 3 pass"), out.includes(" 0 fail")]).toEqual([0, true, true]);
  });

  test("O17-INT-02 W-1 dry runs never acquire the lock and write zero files across all three hosts", () => {
    const sb = makeSandbox("02-dry");
    const agyData = join(sb.root, "agy-data");
    mkdirSync(agyData);
    const snapBefore = snapshotTree(sb.root);

    const dryRuns: ReadonlyArray<readonly string[]> = [
      ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_VER],
      ["install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", AGY_VER, "--agy-data-dir", agyData],
      ["install", "--host", "codex", "--workspace", sb.ws, "--principal", "owner", "--host-version", CODEX_VER],
      ["uninstall", "--host", "claude-code", "--workspace", sb.ws],
      ["uninstall", "--host", "agy", "--workspace", sb.ws],
      ["uninstall", "--host", "codex", "--workspace", sb.ws],
    ];
    for (const argv of dryRuns) {
      const r = runCli(sb, argv);
      expect([argv[0], argv[2], r.exitCode, JSON.parse(r.stdout).applied]).toEqual([argv[0], argv[2], 0, false]);
    }
    expect(snapshotTree(sb.root)).toEqual(snapBefore);

    // Even when install.lock is held, dry runs still succeed and leave the lock untouched.
    const cfgDir = join(sb.lsHome, "config");
    mkdirSync(cfgDir, { recursive: true });
    const lockPath = join(cfgDir, "install.lock");
    writeFileSync(lockPath, '{"schemaVersion":1,"pid":1,"token":"held"}\n', { mode: 0o600 });
    const snapHeld = snapshotTree(sb.root);
    for (const argv of dryRuns) {
      expect(runCli(sb, argv).exitCode).toBe(0);
    }
    expect(snapshotTree(sb.root)).toEqual(snapHeld);
  });

  test("O17-INT-03 W-1 ordinary reinstall and uninstall cycles work cleanly for both AGY and Codex", () => {
    // AGY: install with bin1 -> dry-run & apply reinstall with bin2 -> doctor -> dry-run & apply uninstall.
    {
      const sb = makeSandbox("03-agy");
      const agyData = join(sb.root, "agy-data");
      mkdirSync(agyData);
      const bin1 = makeCustomBin(sb, "agy-bin-1");
      const bin2 = makeCustomBin(sb, "agy-bin-2");
      const hooksJson = join(sb.ws, ".agents", "hooks.json");
      const lockPath = join(sb.lsHome, "config", "install.lock");

      const i1 = runCli(sb, ["install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", AGY_VER, "--agy-data-dir", agyData, "--bin", bin1, "--apply"]);
      expect([i1.exitCode, JSON.parse(i1.stdout).hostConfigChange, existsSync(lockPath)]).toEqual([0, "added", false]);

      const i2Dry = runCli(sb, ["install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", AGY_VER, "--agy-data-dir", agyData, "--bin", bin2]);
      const i2 = runCli(sb, ["install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", AGY_VER, "--agy-data-dir", agyData, "--bin", bin2, "--apply"]);
      expect([i2Dry.exitCode, JSON.parse(i2Dry.stdout).hostConfigChange, i2.exitCode, JSON.parse(i2.stdout).hostConfigChange, existsSync(lockPath)]).toEqual([
        0,
        "updated",
        0,
        "updated",
        false,
      ]);
      const hooksText = readFileSync(hooksJson, "utf8");
      expect([hooksText.includes("agy-bin-1"), hooksText.includes("agy-bin-2")]).toEqual([false, true]);

      const doc = runCli(sb, ["doctor", "--host", "agy", "--workspace", sb.ws]);
      expect([doc.exitCode, JSON.parse(doc.stdout).entries[0].registered]).toEqual([0, true]);

      const uDry = runCli(sb, ["uninstall", "--host", "agy", "--workspace", sb.ws]);
      const u = runCli(sb, ["uninstall", "--host", "agy", "--workspace", sb.ws, "--apply"]);
      expect([
        uDry.exitCode,
        JSON.parse(uDry.stdout).hostConfigChange,
        u.exitCode,
        JSON.parse(u.stdout).hostConfigChange,
        JSON.parse(u.stdout).removedFiles,
        existsSync(lockPath),
      ]).toEqual([0, "removed", 0, "removed", JSON.parse(uDry.stdout).removedFiles, false]);
      expect(readFileSync(hooksJson, "utf8").includes("agy-bin-2")).toBe(false);
    }

    // Codex: install with bin1 -> dry-run & apply reinstall with bin2 -> doctor -> dry-run & apply uninstall.
    {
      const sb = makeSandbox("03-codex");
      const bin1 = makeCustomBin(sb, "codex-bin-1");
      const bin2 = makeCustomBin(sb, "codex-bin-2");
      const codexToml = join(sb.codexHome, "config.toml");
      const lockPath = join(sb.lsHome, "config", "install.lock");

      const i1 = runCli(sb, ["install", "--host", "codex", "--workspace", sb.ws, "--principal", "owner", "--host-version", CODEX_VER, "--bin", bin1, "--apply"]);
      expect([i1.exitCode, JSON.parse(i1.stdout).hostConfigChange, existsSync(lockPath)]).toEqual([0, "added", false]);

      const i2Dry = runCli(sb, ["install", "--host", "codex", "--workspace", sb.ws, "--principal", "owner", "--host-version", CODEX_VER, "--bin", bin2]);
      const i2 = runCli(sb, ["install", "--host", "codex", "--workspace", sb.ws, "--principal", "owner", "--host-version", CODEX_VER, "--bin", bin2, "--apply"]);
      expect([i2Dry.exitCode, JSON.parse(i2Dry.stdout).hostConfigChange, i2.exitCode, JSON.parse(i2.stdout).hostConfigChange, existsSync(lockPath)]).toEqual([
        0,
        "updated",
        0,
        "updated",
        false,
      ]);
      const tomlText = readFileSync(codexToml, "utf8");
      expect([tomlText.includes("codex-bin-1"), tomlText.includes("codex-bin-2")]).toEqual([false, true]);

      const doc = runCli(sb, ["doctor", "--host", "codex", "--workspace", sb.ws]);
      expect([doc.exitCode, JSON.parse(doc.stdout).entries[0].registered]).toEqual([0, true]);

      const uDry = runCli(sb, ["uninstall", "--host", "codex", "--workspace", sb.ws]);
      const u = runCli(sb, ["uninstall", "--host", "codex", "--workspace", sb.ws, "--apply"]);
      expect([
        uDry.exitCode,
        JSON.parse(uDry.stdout).hostConfigChange,
        u.exitCode,
        JSON.parse(u.stdout).hostConfigChange,
        JSON.parse(u.stdout).removedFiles,
        existsSync(lockPath),
      ]).toEqual([0, "removed", 0, "removed", JSON.parse(uDry.stdout).removedFiles, false]);
      expect(readFileSync(codexToml, "utf8").includes("codex-bin-2")).toBe(false);
    }
  });
});
