// r11 O1.3 internal boundary tests (Handoff §4.9).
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
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  findRegisteredHostCommand,
  mergeHostConfig,
  removeHostConfig,
} from "../../src/learning-scientist/cli/host-config.ts";
import { hostConfigUnchangedSince } from "../../src/learning-scientist/cli/install.ts";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import type { ConfirmFn } from "../../src/learning-scientist/cli/memory.ts";
import { runOssExport } from "../../src/learning-scientist/release/export.ts";
import { proposeEntry } from "../../src/learning-scientist/session/proposals.ts";
import {
  externalWorkspaceDir,
  withLearningStorage,
} from "../../src/learning-scientist/session/storage-locator.ts";
import { migrateWorkspaceStorage } from "../../src/learning-scientist/session/storage-migration.ts";
import { openSqliteDatabase } from "../../src/learning-scientist/store/sqlite-compat.ts";
import { removeDirWithRetry } from "./helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const LS_DIR = join(REPO_ROOT, "src/learning-scientist");
const NOW_MS = Date.UTC(2026, 11, 10, 12, 0, 0);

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

function makeSandbox(tag: string, wsSubdir = "ws"): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `o13-int-${tag}-`)));
  createdDirs.push(root);
  const home = join(root, "home");
  const ws = join(root, wsSubdir);
  const fakeTmp = join(root, "forbidden-tmp");
  const lsHome = join(home, ".learning-scientist");
  mkdirSync(join(lsHome, "bin"), { recursive: true });
  mkdirSync(ws, { recursive: true });
  mkdirSync(fakeTmp, { recursive: true });
  const bin = join(lsHome, "bin", "learning-scientist");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  return {
    root,
    home,
    ws,
    lsHome,
    fakeTmp,
    env: {
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      LEARNING_SCIENTIST_HOME: lsHome,
    },
  };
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

function makeConfirmer(answer: string | null): ConfirmFn & { readonly prompts: string[] } {
  const prompts: string[] = [];
  const fn = ((prompt: string) => {
    prompts.push(prompt);
    return answer;
  }) as ConfirmFn & { readonly prompts: string[] };
  (fn as { prompts: string[] }).prompts = prompts;
  return fn;
}

function shaFile(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function snapshotTree(rootDir: string, ignoreShm = false): Record<string, string> {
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
        out[childRel] =
          ignoreShm && name.endsWith("-shm")
            ? "shm-present"
            : `${(st.mode & 0o777).toString(8)}:${shaFile(full)}`;
      }
    }
  };
  walk("");
  return out;
}

function dropSideFilesInChild(dir: string): void {
  const db = join(dir, "notebook.sqlite");
  const code =
    `const { Database } = require("bun:sqlite"); const { rmSync } = require("node:fs");` +
    `const d = new Database(${JSON.stringify(db)}); d.exec("PRAGMA wal_checkpoint(TRUNCATE);"); d.close();` +
    `for (const s of ["-wal", "-shm"]) rmSync(${JSON.stringify(db)} + s, { force: true });`;
  const r = spawnSync("bun", ["-e", code], { encoding: "utf8" });
  expect([r.status, existsSync(`${db}-wal`), existsSync(`${db}-shm`)]).toEqual([0, false, false]);
}

function createFakeRepo(root: string, extraReadmeText = "Apache-2.0\n"): string {
  const repo = join(root, "fake-repo");
  const files: Record<string, string> = {
    "src/learning-scientist/cli/main.ts": "export const v = 1;\n",
    "src/adapter-contract/contracts.ts": "export {};\n",
    "src/adapter-contract/hook-emission.ts": "export {};\n",
    "src/adapter-contract/parse-user-prompt-submit.ts": "export {};\n",
    "src/adapters/claude-code/user-prompt-submit.ts": "export {};\n",
    "src/adapters/codex/user-prompt-submit.ts": "export {};\n",
    "src/domain/delivery-snapshot.ts": "export {};\n",
    "src/domain/ids.ts": "export {};\n",
    "src/shared/canonical-json.ts": "export {};\n",
    "tests/learning-scientist/sample.test.ts": "export {};\n",
    "docs/learning-scientist/oss/root/LICENSE": "Apache License\n",
    "docs/learning-scientist/oss/root/NOTICE": "Notice\n",
    "docs/learning-scientist/oss/root/README.md": extraReadmeText,
    "docs/learning-scientist/oss/root/README.zh-CN.md": extraReadmeText,
    "docs/learning-scientist/oss/root/README.zh-TW.md": extraReadmeText,
    "docs/learning-scientist/oss/root/SECURITY.md": "Security\n",
    "docs/learning-scientist/oss/root/CHANGELOG.md": "Changelog\n",
    "docs/learning-scientist/oss/root/package.json": '{"name":"learning-scientist","version":"0.1.0"}\n',
    "docs/learning-scientist/oss/root/tsconfig.json": "{}\n",
    "docs/learning-scientist/oss/root/.gitignore": "node_modules/\n",
    "docs/learning-scientist/oss/templates/mcp/rules.md": "# rules\n",
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repo, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return repo;
}

describe("r11 O1.3 internal tests", () => {
  test.skipIf(process.platform === "win32")("O13-INT-01 A-1 AGY conflict shapes, non-array-only group, reinstall after uninstall, repeat uninstall, and entry order", () => {
    const marker = " hook agy --config /tmp/ls/config/agy-proj-1234.json";
    const cmds = [
      `/tmp/ls/bin/learning-scientist${marker} --event PreInvocation`,
      `/tmp/ls/bin/learning-scientist${marker} --event Stop`,
    ];

    // Group not an object (null, array, string, number, boolean) -> conflict on BOTH install and uninstall.
    for (const badGroup of [null, [], "str", 42, true]) {
      const raw = `${JSON.stringify({ "learning-scientist": badGroup })}\n`;
      expect(mergeHostConfig({ host: "agy", rawText: raw, ns: "proj-1234", commands: cmds, marker })).toEqual({
        ok: false,
        error: "host_config_conflict",
      });
      expect(removeHostConfig({ host: "agy", rawText: raw, ns: "proj-1234", marker })).toEqual({
        ok: false,
        error: "host_config_conflict",
      });
    }

    // Event list not an array -> conflict on install.
    for (const badEventGroup of [
      { PreInvocation: "str" },
      { PreInvocation: {} },
      { PreInvocation: null },
      { Stop: 123 },
      { Stop: { type: "command", command: "/x" } },
    ]) {
      const raw = `${JSON.stringify({ "learning-scientist": badEventGroup })}\n`;
      expect(mergeHostConfig({ host: "agy", rawText: raw, ns: "proj-1234", commands: cmds, marker })).toEqual({
        ok: false,
        error: "host_config_conflict",
      });
    }

    // Group containing ONLY non-array keys: install adds ours and preserves non-array keys; uninstall leaves non-array keys; repeat uninstall is unchanged.
    const nonArrayRaw = `${JSON.stringify({ "learning-scientist": { note: "keep", version: 2 } }, null, 2)}\n`;
    const mNon = mergeHostConfig({ host: "agy", rawText: nonArrayRaw, ns: "proj-1234", commands: cmds, marker });
    expect(mNon.ok && mNon.change).toBe("added");
    if (!mNon.ok) return;
    expect(JSON.parse(mNon.nextText!)["learning-scientist"]).toEqual({
      PreInvocation: [{ type: "command", command: cmds[0], timeout: 20 }],
      Stop: [{ type: "command", command: cmds[1], timeout: 20 }],
      note: "keep",
      version: 2,
    });
    const rNon1 = removeHostConfig({ host: "agy", rawText: mNon.nextText, ns: "proj-1234", marker, ownedCommands: cmds });
    expect(rNon1.ok && rNon1.change).toBe("removed");
    if (!rNon1.ok) return;
    expect(JSON.parse(rNon1.nextText!)["learning-scientist"]).toEqual({ note: "keep", version: 2 });
    const rNon2 = removeHostConfig({ host: "agy", rawText: rNon1.nextText, ns: "proj-1234", marker, ownedCommands: cmds });
    expect(rNon2).toEqual({ ok: true, nextText: rNon1.nextText, change: "unchanged" });

    // Full cycle: user entries in PreInvocation & Stop -> uninstall -> reinstall (user first, ours last, change=added) -> reinstall (unchanged) -> uninstall twice.
    const uPre = { type: "command", command: "/usr/local/bin/user-pre" };
    const uStop = { type: "command", command: "/usr/local/bin/user-stop" };
    const startRaw = `${JSON.stringify(
      {
        "learning-scientist": {
          PreInvocation: [uPre, { type: "command", command: cmds[0], timeout: 20 }],
          Stop: [{ type: "command", command: cmds[1], timeout: 20 }, uStop],
        },
      },
      null,
      2,
    )}\n`;
    const u1 = removeHostConfig({ host: "agy", rawText: startRaw, ns: "proj-1234", marker, ownedCommands: cmds });
    expect(u1.ok && u1.change).toBe("removed");
    if (!u1.ok) return;
    expect(JSON.parse(u1.nextText!)["learning-scientist"]).toEqual({ PreInvocation: [uPre], Stop: [uStop] });

    const re1 = mergeHostConfig({ host: "agy", rawText: u1.nextText, ns: "proj-1234", commands: cmds, marker });
    expect(re1.ok && re1.change).toBe("added");
    if (!re1.ok) return;
    expect(JSON.parse(re1.nextText!)["learning-scientist"]).toEqual({
      PreInvocation: [uPre, { type: "command", command: cmds[0], timeout: 20 }],
      Stop: [uStop, { type: "command", command: cmds[1], timeout: 20 }],
    });
    const re2 = mergeHostConfig({ host: "agy", rawText: re1.nextText, ns: "proj-1234", commands: cmds, marker });
    expect(re2.ok && re2.change).toBe("unchanged");
  });

  test.skipIf(process.platform === "win32")("O13-INT-02 O-1 verbatim exact-match ownership across merge, remove, and findRegisteredHostCommand", () => {
    const ccMarker = " hook claude-code --config /Users/me/.learning-scientist/config/claude-code-proj-1.json";
    const ccOwned = `/Users/me/.learning-scientist/bin/learning-scientist${ccMarker}`;
    const ccOwnedAlt = `LEARNING_SCIENTIST_HOME='/Users/me/my home' '/Users/me/my home/bin/learning-scientist'${ccMarker}`;

    const agyMarker = " hook agy --config '/Users/me/my home/config/agy-proj-1.json'";
    const agyOwnedPre = `/usr/local/bin/learning-scientist${agyMarker} --event PreInvocation`;
    const agyOwnedStop = `/usr/local/bin/learning-scientist${agyMarker} --event Stop`;

    // Non-owned look-alikes must NOT be claimed by merge, remove, or findRegisteredHostCommand.
    const ccLookAlikes: unknown[] = [
      null,
      123,
      `echo${ccMarker}`,
      `/bin/echo${ccMarker}`,
      `/usr/bin/env${ccMarker}`,
      `${ccOwned} --extra`,
      `sh -c "true${ccMarker}"`,
      `relative/learning-scientist${ccMarker}`,
      `learning-scientist${ccMarker}`,
      `/usr/bin/learning-scientist${ccMarker}.bak`,
      `"/Users/me/.learning-scientist/bin/learning-scientist"${ccMarker}`,
      ` ${ccOwned}`,
      `${ccOwned} `,
      `FOO=bar ${ccOwned}`,
    ];
    const ccFakeEntries = ccLookAlikes.map((command) => ({ type: "command", command }));
    const fakeCcJson = `${JSON.stringify({ hooks: { UserPromptSubmit: [{ hooks: ccFakeEntries }] } }, null, 2)}\n`;
    expect(findRegisteredHostCommand("claude-code", fakeCcJson, ccMarker, [ccOwned, ccOwnedAlt])).toBeNull();
    const rmFakeCc = removeHostConfig({
      host: "claude-code",
      rawText: fakeCcJson,
      ns: "proj-1",
      marker: ccMarker,
      ownedCommands: [ccOwned, ccOwnedAlt],
    });
    expect(rmFakeCc).toEqual({ ok: true, nextText: fakeCcJson, change: "unchanged" });

    // Exact match succeeds for findRegisteredHostCommand and removeHostConfig, while preserving look-alikes.
    const mixedCcJson = `${JSON.stringify(
      { hooks: { UserPromptSubmit: [{ hooks: [ccFakeEntries[3], { type: "command", command: ccOwnedAlt, timeout: 10 }, ccFakeEntries[5]] }] } },
      null,
      2,
    )}\n`;
    expect(findRegisteredHostCommand("claude-code", mixedCcJson, ccMarker, [ccOwned, ccOwnedAlt])).toBe(ccOwnedAlt);
    const mergedCc = mergeHostConfig({
      host: "claude-code",
      rawText: mixedCcJson,
      ns: "proj-1",
      commands: [ccOwned],
      marker: ccMarker,
      ownedCommands: [ccOwnedAlt],
    });
    expect(mergedCc.ok && mergedCc.change).toBe("updated");
    if (mergedCc.ok) {
      const parsed = JSON.parse(mergedCc.nextText!) as Record<string, any>;
      expect(parsed.hooks.UserPromptSubmit).toEqual([
        { hooks: [ccFakeEntries[3], ccFakeEntries[5]] },
        { hooks: [{ type: "command", command: ccOwned, timeout: 10 }] },
      ]);
      const rmMerged = removeHostConfig({
        host: "claude-code",
        rawText: mergedCc.nextText,
        ns: "proj-1",
        marker: ccMarker,
        ownedCommands: [ccOwned],
      });
      expect(rmMerged.ok && rmMerged.change).toBe("removed");
      if (rmMerged.ok) {
        expect(JSON.parse(rmMerged.nextText!).hooks.UserPromptSubmit).toEqual([
          { hooks: [ccFakeEntries[3], ccFakeEntries[5]] },
        ]);
      }
    }

    // AGY: exact match only; look-alikes ignored and preserved.
    const agyLookAlikes = [
      { type: "command", command: `sh -c "x${agyMarker}"` },
      { type: "command", command: `/bin/echo${agyMarker} --event PreInvocation` },
      { type: "command", command: `${agyOwnedPre} --extra` },
    ];
    const fakeAgyJson = `${JSON.stringify({ "learning-scientist": { PreInvocation: agyLookAlikes } }, null, 2)}\n`;
    expect(findRegisteredHostCommand("agy", fakeAgyJson, agyMarker, [agyOwnedPre, agyOwnedStop])).toBeNull();
    expect(
      removeHostConfig({
        host: "agy",
        rawText: fakeAgyJson,
        ns: "proj-1",
        marker: agyMarker,
        ownedCommands: [agyOwnedPre, agyOwnedStop],
      }),
    ).toEqual({ ok: true, nextText: fakeAgyJson, change: "unchanged" });

    const withAgy = mergeHostConfig({
      host: "agy",
      rawText: fakeAgyJson,
      ns: "proj-1",
      commands: [agyOwnedPre, agyOwnedStop],
      marker: agyMarker,
      ownedCommands: [agyOwnedPre, agyOwnedStop],
    });
    expect(withAgy.ok && withAgy.change).toBe("added");
    if (withAgy.ok) {
      expect(findRegisteredHostCommand("agy", withAgy.nextText!, agyMarker, [agyOwnedPre, agyOwnedStop])).toBe(agyOwnedPre);
      const rmAgy = removeHostConfig({
        host: "agy",
        rawText: withAgy.nextText,
        ns: "proj-1",
        marker: agyMarker,
        ownedCommands: [agyOwnedPre, agyOwnedStop],
      });
      expect(rmAgy.ok && rmAgy.change).toBe("removed");
      if (rmAgy.ok) {
        expect(JSON.parse(rmAgy.nextText!)["learning-scientist"]).toEqual({ PreInvocation: agyLookAlikes });
      }
    }
  });

  test("O13-INT-03 A-3 hostConfigUnchangedSince covers absent, created, matching, modified, dir, and symlink cases", () => {
    const sb = makeSandbox("03");
    const cfg = join(sb.root, "settings.json");

    expect(hostConfigUnchangedSince(cfg, null)).toBe(true);
    expect(hostConfigUnchangedSince(cfg, "{}\n")).toBe(false);

    writeFileSync(cfg, "{}\n");
    expect(hostConfigUnchangedSince(cfg, null)).toBe(false);
    expect(hostConfigUnchangedSince(cfg, "{}\n")).toBe(true);
    expect(hostConfigUnchangedSince(cfg, "{ }\n")).toBe(false);
    rmSync(cfg);

    mkdirSync(cfg);
    expect(hostConfigUnchangedSince(cfg, null)).toBe(false);
    expect(hostConfigUnchangedSince(cfg, "{}\n")).toBe(false);
    rmSync(cfg, { recursive: true, force: true });

    const realTarget = join(sb.root, "real-settings.json");
    writeFileSync(realTarget, "{}\n");
    if (tryCreateSymlink(realTarget, cfg)) {
      expect(hostConfigUnchangedSince(cfg, "{}\n")).toBe(false);
      expect(hostConfigUnchangedSince(cfg, null)).toBe(false);
    }
  });

  test.skipIf(process.platform === "win32")("O13-INT-04 S-6 migrate refuses marker write through outside/inside symlink or file and succeeds when dir is absent", () => {
    // 1) Regular file at .learning-scientist -> refused / unexpected_entry, untouched.
    const sbFile = makeSandbox("04-file");
    expect(
      runCli(
        sbFile,
        ["remember", "--workspace", sbFile.ws, "--principal", "owner", "--key", "k1", "--summary", "Rule.", "--apply"],
        { confirm: makeConfirmer("yes") },
      ).exitCode,
    ).toBe(0);
    const legacyFile = join(sbFile.ws, ".learning-scientist");
    rmSync(legacyFile, { recursive: true, force: true });
    writeFileSync(legacyFile, "plain-content");
    const rFile = withLearningStorage({ root: sbFile.lsHome, forbiddenRoots: [sbFile.fakeTmp] }, () =>
      migrateWorkspaceStorage({ workspace: sbFile.ws, nowMs: NOW_MS }),
    );
    expect([rFile.status, rFile.reason, readFileSync(legacyFile, "utf8")]).toEqual(["refused", "unexpected_entry", "plain-content"]);

    // 2) Missing .learning-scientist dir -> creates dir and MIGRATED.json, returns already_external.
    rmSync(legacyFile);
    const rMissing = withLearningStorage({ root: sbFile.lsHome, forbiddenRoots: [sbFile.fakeTmp] }, () =>
      migrateWorkspaceStorage({ workspace: sbFile.ws, nowMs: NOW_MS }),
    );
    expect([rMissing.status, existsSync(join(legacyFile, "MIGRATED.json"))]).toEqual(["already_external", true]);

    // 3) Symlink pointing outside and inside workspace -> refused / unexpected_entry, zero writes to target.
    for (const kind of ["outside", "inside"] as const) {
      const sbSym = makeSandbox(`04-${kind}`);
      expect(
        runCli(
          sbSym,
          ["remember", "--workspace", sbSym.ws, "--principal", "owner", "--key", "k1", "--summary", "Rule.", "--apply"],
          { confirm: makeConfirmer("yes") },
        ).exitCode,
      ).toBe(0);
      const legacy = join(sbSym.ws, ".learning-scientist");
      rmSync(legacy, { recursive: true, force: true });
      const targetDir = kind === "outside" ? join(sbSym.root, "outside-dir") : join(sbSym.ws, "inside-dir");
      mkdirSync(targetDir);
      if (tryCreateSymlink(targetDir, legacy)) {
        const rSym = withLearningStorage({ root: sbSym.lsHome, forbiddenRoots: [sbSym.fakeTmp] }, () =>
          migrateWorkspaceStorage({ workspace: sbSym.ws, nowMs: NOW_MS }),
        );
        expect([kind, rSym.status, rSym.reason, readdirSync(targetDir)]).toEqual([kind, "refused", "unexpected_entry", []]);
      }
    }
  });

  test.skipIf(process.platform === "win32")("O13-INT-05 S-7 Bun and Node subprocesses read/write idle notebooks in special-char paths and avoid immutable when -journal exists", () => {
    // Workspace directory with space, #, ?, % to verify RFC 8089 file URI encoding in both runtimes.
    const sb = makeSandbox("05", "ws #1? 50% dir");
    expect(
      runCli(
        sb,
        ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "s7.rule", "--summary", "Handle idle WAL.", "--apply"],
        { confirm: makeConfirmer("yes") },
      ).exitCode,
    ).toBe(0);
    withLearningStorage({ root: sb.lsHome, forbiddenRoots: [sb.fakeTmp] }, () => {
      const p = proposeEntry({ workspace: sb.ws, eventId: "p-s7", claimKey: "s7.prop", summary: "Proposal." });
      expect(p.accepted).toBe(true);
    });
    expect(
      runCli(sb, ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", "2.1.340", "--apply"]).exitCode,
    ).toBe(0);

    const nbDir = externalWorkspaceDir(sb.lsHome, sb.ws);
    const runChild = (runtime: "bun" | "node", argv: string[], answer: string | null = null) => {
      const script = join(sb.root, `child-${runtime}.mjs`);
      writeFileSync(
        script,
        `const m = await import(${JSON.stringify(join(LS_DIR, "cli/main.ts"))});\n` +
          `const r = m.runLearningScientistCli({ argv: JSON.parse(process.argv[2]), env: ${JSON.stringify(sb.env)}, ` +
          `forbiddenRoots: [${JSON.stringify(sb.fakeTmp)}], now: () => ${NOW_MS}, confirm: () => JSON.parse(process.argv[3]) });\n` +
          `process.stdout.write(JSON.stringify(r));\n`,
      );
      const args = runtime === "node" ? ["--experimental-strip-types", "--no-warnings", script] : [script];
      const p = spawnSync(runtime, [...args, JSON.stringify(argv), JSON.stringify(answer)], {
        encoding: "utf8",
        env: { HOME: sb.home, PATH: process.env.PATH ?? "" },
      });
      expect([runtime, p.status, p.stderr]).toEqual([runtime, 0, ""]);
      const parsed = JSON.parse(p.stdout) as { exitCode: number; stdout: string };
      return { exitCode: parsed.exitCode, body: JSON.parse(parsed.stdout) as Record<string, any> };
    };

    for (const runtime of ["bun", "node"] as const) {
      dropSideFilesInChild(nbDir);
      const before = snapshotTree(nbDir, false);
      const list = runChild(runtime, ["proposals", "list", "--workspace", sb.ws]);
      expect([runtime, list.exitCode, list.body.status, list.body.proposals.length]).toEqual([runtime, 0, "ok", 1]);
      const doc = runChild(runtime, ["doctor", "--host", "claude-code", "--workspace", sb.ws]);
      expect([runtime, doc.body.entries[0].authorization]).toEqual([runtime, "ok"]);
      const declined = runChild(
        runtime,
        ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", `k.${runtime}.no`, "--summary", "Declined.", "--apply"],
        "no",
      );
      expect([runtime, declined.body.error]).toEqual([runtime, "confirmation_declined"]);
      // Zero files created in notebook dir during reads.
      expect([runtime, snapshotTree(nbDir, false)]).toEqual([runtime, before]);
      // Confirmed write succeeds.
      const applied = runChild(
        runtime,
        ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", `k.${runtime}.yes`, "--summary", "Applied.", "--apply"],
        "yes",
      );
      expect([runtime, applied.exitCode, applied.body.applied]).toEqual([runtime, 0, true]);
    }

    // Verify -journal presence disables immutable mode: with a second writer holding an exclusive lock
    // (producing an active -journal file in DELETE mode), a non-immutable read-only connection encounters SQLITE_BUSY.
    const jDbPath = join(sb.root, "journal-check.sqlite");
    const initDb = new Database(jDbPath, { create: true });
    initDb.exec("PRAGMA journal_mode = DELETE; CREATE TABLE items (id INTEGER PRIMARY KEY); INSERT INTO items VALUES (1);");
    initDb.close();
    const locker = new Database(jDbPath);
    locker.exec("BEGIN EXCLUSIVE; INSERT INTO items VALUES (2);");
    expect(existsSync(`${jDbPath}-journal`)).toBe(true);
    try {
      const ro = openSqliteDatabase(jDbPath, { readonly: true, create: false, snapshotWhenIdle: true });
      try {
        ro.exec("PRAGMA busy_timeout = 0;");
        expect(() => ro.query("SELECT COUNT(*) AS c FROM items").get()).toThrow();
      } finally {
        ro.close();
      }
    } finally {
      locker.exec("ROLLBACK;");
      locker.close();
    }
  });

  test.skipIf(process.platform === "win32")("O13-INT-06 S-8 reports schema v1/v2 as notebook_schema_outdated (doctor: schema_outdated) and v0/v4+ as unavailable", () => {
    for (const ver of [1, 2, 0, 4] as const) {
      const sb = makeSandbox(`06-v${ver}`);
      expect(
        runCli(
          sb,
          ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k1", "--summary", "Rule.", "--apply"],
          { confirm: makeConfirmer("yes") },
        ).exitCode,
      ).toBe(0);
      expect(
        runCli(sb, ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", "2.1.340", "--apply"]).exitCode,
      ).toBe(0);

      const dir = externalWorkspaceDir(sb.lsHome, sb.ws);
      const db = new Database(join(dir, "notebook.sqlite"));
      db.exec("DELETE FROM schema_migrations;");
      if (ver > 0) {
        db.exec(`INSERT INTO schema_migrations (version, applied_at) VALUES (${ver}, 1);`);
      }
      db.close();
      dropSideFilesInChild(dir);
      const before = snapshotTree(dir, false);

      const expectedErr = ver === 1 || ver === 2 ? "notebook_schema_outdated" : "storage_unavailable";
      const expectedDoctor = ver === 1 || ver === 2 ? "schema_outdated" : "unavailable";

      const cmds: Array<[string, string[]]> = [
        ["list", ["proposals", "list", "--workspace", sb.ws]],
        ["remember-dry", ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k2", "--summary", "S."]],
        ["remember-apply", ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k2", "--summary", "S.", "--apply"]],
        ["revoke", ["revoke", "--workspace", sb.ws, "--principal", "owner", "--apply"]],
        ["confirm", ["proposals", "confirm", "--workspace", sb.ws, "--principal", "owner", "--id", "rev-1", "--apply"]],
        ["reject", ["proposals", "reject", "--workspace", sb.ws, "--principal", "owner", "--id", "rev-1", "--reason", "No.", "--apply"]],
      ];
      for (const [label, argv] of cmds) {
        const c = makeConfirmer("yes");
        const r = runCli(sb, argv, { confirm: c });
        expect([ver, label, r.exitCode, JSON.parse(r.stdout).error, c.prompts.length]).toEqual([ver, label, 1, expectedErr, 0]);
      }

      const doc = runCli(sb, ["doctor", "--host", "claude-code", "--workspace", sb.ws]);
      expect([ver, doc.exitCode, JSON.parse(doc.stdout).entries[0].authorization]).toEqual([ver, 1, expectedDoctor]);
      expect([ver, snapshotTree(dir, false)]).toEqual([ver, before]);
    }
  });

  test("O13-INT-07 E-2 preserves pre-existing empty export dir (clearing dotfiles and preserving mode) while deleting newly created dir", () => {
    const sb = makeSandbox("07");
    const fakeRepo = createFakeRepo(sb.root, "Apache-2.0 sentinelterm\n");

    // 1) Pre-existing empty dir with custom mode 0o750 -> kept, emptied (including .gitignore), mode preserved.
    const existingOut = join(sb.root, "caller-created");
    mkdirSync(existingOut, { mode: 0o750 });
    chmodSync(existingOut, 0o750);
    const rExisting = runOssExport(fakeRepo, existingOut, { privateTerms: ["sentinelterm"] });
    expect([rExisting.ok, (rExisting as { reason?: string }).reason]).toEqual([false, "leak_scan_failed"]);
    expect(lstatSync(existingOut).isDirectory()).toBe(true);
    expect(readdirSync(existingOut)).toEqual([]);
    if (process.platform !== "win32") {
      expect(lstatSync(existingOut).mode & 0o777).toBe(0o750);
    }
    // Subsequent clean export into the same directory succeeds.
    expect(runOssExport(fakeRepo, existingOut).ok).toBe(true);
    expect(existsSync(join(existingOut, ".gitignore"))).toBe(true);

    // 2) Newly created dir -> deleted completely on leak_scan_failed.
    const newOut = join(sb.root, "export-created");
    const rNew = runOssExport(fakeRepo, newOut, { privateTerms: ["sentinelterm"] });
    expect([rNew.ok, (rNew as { reason?: string }).reason]).toEqual([false, "leak_scan_failed"]);
    expect(existsSync(newOut)).toBe(false);
  });
});
