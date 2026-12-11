// Self-written tests for r11 M-a (handoff gate #7 & boundary hardening).
// Strictly scoped to temp roots via withLearningStorage — never touches ~/.learning-scientist.
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { loadCodexHookConfig, runCodexHookEntry } from "../../src/learning-scientist/host/codex/hook-entry.ts";
import { runKernelBackedHostTurn, runLearningSolve } from "../../src/learning-scientist/host/learning-session.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { getManagementStoragePath } from "../../src/learning-scientist/management/web-server.ts";
import { inspectDecision, inspectExperience, readCheckpoint } from "../../src/learning-scientist/session/phase1c-ledger.ts";
import { loadM2Sidecar, workspaceProjectNamespace } from "../../src/learning-scientist/session/sidecar.ts";
import {
  externalWorkspaceDir,
  MIGRATION_MARKER_NAME,
  resolveLearningStorage,
  trustedStorageRoot,
  withLearningStorage,
} from "../../src/learning-scientist/session/storage-locator.ts";
import { migrateWorkspaceStorage } from "../../src/learning-scientist/session/storage-migration.ts";
import { removeDirWithRetry } from "./helpers.ts";

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    removeDirWithRetry(dir);
  }
});

interface Sandbox {
  base: string;
  ws: string;
  root: string;
  fakeTmp: string;
  cfg: { root: string; forbiddenRoots: string[] };
}

function makeSandbox(tag: string): Sandbox {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `ma-int-${tag}-`)));
  cleanupDirs.push(base);
  const ws = join(base, "ws");
  const fakeTmp = join(base, "sandbox-tmp");
  mkdirSync(ws);
  mkdirSync(fakeTmp);
  const root = join(base, "home", ".learning-scientist");
  return { base, ws, root, fakeTmp, cfg: { root, forbiddenRoots: [fakeTmp] } };
}

function seedWorkspace(ws: string): { ruleRev: string; expRev: string } {
  const c = createTrustedHostCapabilities({ workspace: ws, authenticatedPrincipal: "owner" });
  const rule = c.userTurn.recordUserDecision({
    eventId: "seed-r",
    claimKey: "rule:cache",
    summary: "Always include content digest in cache key.",
    conditions: "Within this project.",
    tags: ["cache", "digest"],
  });
  expect(rule.accepted).toBe(true);
  const exp = c.userTurn.confirmWorkedError({
    eventId: "seed-we",
    claimKey: "err:cache-stale",
    summary: "Stale cache served after locale switch.",
    conditions: "Multi-locale builds.",
    tags: ["cache", "digest"],
    workedError: { wrongJudgment: "Ignored locale.", rootCause: "Shared key.", checkCriterion: "Two locales differ." },
  });
  expect(exp.accepted).toBe(true);
  expect(
    c.userTurn.updateCheckpoint({
      eventId: "seed-cp",
      action: "upsert",
      expectedCheckpointRevision: 0,
      mode: "authorized_scoped",
      activeScope: "ma-int",
      gatedTargets: [{ targetId: "T1", state: "active" }],
      waiting: { kind: "active_work", activeCount: 1, summary: "testing" },
    }).accepted,
  ).toBe(true);
  expect(
    c.userTurn.recordDecisionPoint({
      eventId: "seed-dp",
      decisionRevisionId: rule.revisionId!,
      chosenOption: "digest",
      alternativesBrief: "mtime",
      assumption: "digest < 5 ms",
      evidenceBasis: "bench",
    }).accepted,
  ).toBe(true);
  return { ruleRev: rule.revisionId!, expRev: exp.revisionId! };
}

describe("r11 M-a self-written tests (handoff gate #7 & boundary hardening)", () => {
  test("Gate 7.1: failed verification cleans up staging dir and creates neither external store nor marker; unexpected entries and file roots refused", () => {
    const s = makeSandbox("verify-fail");
    const legacyDir = join(s.ws, ".learning-scientist");
    mkdirSync(legacyDir, { recursive: true });
    writeFileSync(join(legacyDir, "notebook.sqlite"), "definitely-not-a-valid-sqlite-file");
    writeFileSync(join(legacyDir, "m2-state.json"), "{}");

    const failRes = withLearningStorage(s.cfg, () => migrateWorkspaceStorage({ workspace: s.ws }));
    expect(failRes.status).toBe("refused");
    expect(failRes.reason).toBe("verification_failed");
    expect(existsSync(externalWorkspaceDir(s.root, s.ws))).toBe(false);
    expect(existsSync(join(legacyDir, MIGRATION_MARKER_NAME))).toBe(false);
    const wsEntries = existsSync(join(s.root, "workspaces")) ? readdirSync(join(s.root, "workspaces")) : [];
    expect(wsEntries.filter((n) => n.startsWith(".staging"))).toEqual([]);

    // Non-regular entry (subdirectory or symlink) in legacy dir -> unexpected_entry.
    const s2 = makeSandbox("unexpected");
    const legacy2 = join(s2.ws, ".learning-scientist");
    mkdirSync(join(legacy2, "nested-dir"), { recursive: true });
    expect(withLearningStorage(s2.cfg, () => migrateWorkspaceStorage({ workspace: s2.ws }))).toEqual({
      status: "refused",
      reason: "unexpected_entry",
      projectNamespace: workspaceProjectNamespace(s2.ws),
      files: [],
    });
    rmSync(join(legacy2, "nested-dir"), { recursive: true });
    const dummy = join(s2.base, "dummy.txt");
    writeFileSync(dummy, "x");
    symlinkSync(dummy, join(legacy2, "link.json"));
    expect(withLearningStorage(s2.cfg, () => migrateWorkspaceStorage({ workspace: s2.ws })).reason).toBe(
      "unexpected_entry",
    );

    // Storage root pointing to an existing regular file -> storage_root_invalid.
    const s3 = makeSandbox("file-root");
    const fileRoot = join(s3.base, "not-a-dir");
    writeFileSync(fileRoot, "file");
    expect(
      withLearningStorage({ root: fileRoot, forbiddenRoots: [s3.fakeTmp] }, () =>
        migrateWorkspaceStorage({ workspace: s3.ws }),
      ).reason,
    ).toBe("storage_root_invalid");
  });

  test("Gate 7.2: in external mode, Codex PostToolUse receipts write strictly to external sidecar; blank adopted workspace creates nothing", () => {
    const s = makeSandbox("ext-receipt");
    seedWorkspace(s.ws);

    const legacySidecarPath = join(s.ws, ".learning-scientist", "m2-state.json");
    const legacyBefore = readFileSync(legacySidecarPath);
    const migrated = withLearningStorage(s.cfg, () => migrateWorkspaceStorage({ workspace: s.ws }));
    expect(migrated.status).toBe("migrated");

    const codexHome = join(s.base, "codex-home");
    const sessions = join(codexHome, "sessions");
    mkdirSync(sessions, { recursive: true });
    const rolloutPath = join(sessions, "rollout.jsonl");
    const sid = "019a0000-0000-7000-8000-00000000ma01";
    const tid = "019a0000-0000-7000-8000-00000000ma02";
    const callId = "MaCall000000000000000000000001";
    writeFileSync(
      rolloutPath,
      `${JSON.stringify({
        type: "event_msg",
        payload: {
          type: "item_completed",
          thread_id: sid,
          turn_id: tid,
          item: {
            type: "CommandExecution",
            id: callId,
            command: ["/bin/zsh", "-lc", "echo ext-ok"],
            status: "completed",
            aggregated_output: "ext-ok\n",
            exit_code: 0,
          },
        },
      })}\n`,
    );

    const hookCfgPath = join(s.base, "hook.json");
    writeFileSync(
      hookCfgPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: s.ws,
        authenticatedPrincipal: "owner",
        codexHome,
        codexVersion: "0.174.0-alpha.17",
        storageRoot: s.root,
      }),
    );

    const postStdin = JSON.stringify({
      session_id: sid,
      turn_id: tid,
      transcript_path: rolloutPath,
      cwd: s.ws,
      hook_event_name: "PostToolUse",
      tool_name: "Bash",
      tool_input: { command: "echo ext-ok" },
      tool_response: "ignored",
      tool_use_id: callId,
    });

    const toolRes = runCodexHookEntry({
      argv: ["--config", hookCfgPath],
      stdinText: postStdin,
      forbiddenRoots: [s.fakeTmp],
      transcriptRetry: { attempts: 1, delayMs: 0 },
    });
    expect(toolRes.reason).toBe("minted");
    expect(toolRes.receiptId).toBe(`receipt-codex:${sid}:${tid}:${callId}`);

    // Receipt exists ONLY in external sidecar; legacy sidecar is byte-identical.
    const extReceipts = withLearningStorage(s.cfg, () => loadM2Sidecar(s.ws).executionReceipts ?? []);
    expect(extReceipts.some((r) => r.receiptId === toolRes.receiptId)).toBe(true);
    expect(Buffer.compare(readFileSync(legacySidecarPath), legacyBefore)).toBe(0);

    // Blank adopted workspace under external mode: PostToolUse never creates files or provisions a grant.
    const sBlank = makeSandbox("ext-blank-tool");
    withLearningStorage(sBlank.cfg, () => {
      expect(migrateWorkspaceStorage({ workspace: sBlank.ws }).status).toBe("adopted_empty");
    });
    const blankCfgPath = join(sBlank.base, "hook.json");
    writeFileSync(
      blankCfgPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: sBlank.ws,
        authenticatedPrincipal: "owner",
        codexHome,
        codexVersion: "0.174.0-alpha.17",
        storageRoot: sBlank.root,
      }),
    );
    const blankPost = runCodexHookEntry({
      argv: ["--config", blankCfgPath],
      stdinText: JSON.stringify({
        session_id: sid,
        turn_id: tid,
        transcript_path: rolloutPath,
        cwd: sBlank.ws,
        hook_event_name: "PostToolUse",
        tool_name: "Bash",
        tool_input: { command: "echo ext-ok" },
        tool_response: "ignored",
        tool_use_id: callId,
      }),
      forbiddenRoots: [sBlank.fakeTmp],
      transcriptRetry: { attempts: 1, delayMs: 0 },
    });
    expect(blankPost.reason).toBe("no_authorized_notebook");
    expect(readdirSync(externalWorkspaceDir(sBlank.root, sBlank.ws))).toEqual([]);
  });

  test("Gate 7.3: storage root symlinks pointing to forbidden roots or workspace (live/dangling/ancestor/planted) are untrusted; sibling prefix is trusted", () => {
    const s = makeSandbox("root-symlinks");
    const forbiddenTarget = join(s.fakeTmp, "real-ls");
    mkdirSync(forbiddenTarget, { recursive: true });

    // Live symlink -> forbidden root.
    const liveEscape = join(s.base, "link-to-tmp");
    symlinkSync(forbiddenTarget, liveEscape);
    expect(trustedStorageRoot({ root: liveEscape, forbiddenRoots: [s.fakeTmp] }, s.ws)).toBeNull();

    // Dangling symlink -> forbidden root.
    const danglingEscape = join(s.base, "dangling-to-tmp");
    symlinkSync(join(s.fakeTmp, "nonexistent-ls"), danglingEscape);
    expect(trustedStorageRoot({ root: danglingEscape, forbiddenRoots: [s.fakeTmp] }, s.ws)).toBeNull();

    // Symlink ancestor -> workspace.
    const ancestorLink = join(s.base, "link-to-ws");
    symlinkSync(s.ws, ancestorLink);
    expect(trustedStorageRoot({ root: join(ancestorLink, "sub-ls"), forbiddenRoots: [s.fakeTmp] }, s.ws)).toBeNull();

    // Symlink planted inside workspace pointing outside -> untrusted.
    const safeDir = join(s.base, "safe-dir");
    mkdirSync(safeDir);
    const plantedInWs = join(s.ws, "planted-root");
    symlinkSync(safeDir, plantedInWs);
    expect(trustedStorageRoot({ root: plantedInWs, forbiddenRoots: [s.fakeTmp] }, s.ws)).toBeNull();

    // Also rejected by Codex hook config loader.
    const codexHome = join(s.base, "codex-home");
    mkdirSync(codexHome);
    const cfgPath = join(s.base, "hook.json");
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: s.ws,
        authenticatedPrincipal: "owner",
        codexHome,
        codexVersion: "0.174.0-alpha.17",
        storageRoot: danglingEscape,
      }),
    );
    expect(loadCodexHookConfig(cfgPath, [s.fakeTmp])).toEqual({ ok: false, reason: "config_invalid" });

    // Sibling prefix of forbidden root is legitimately trusted.
    const siblingRoot = `${s.fakeTmp}-trusted`;
    expect(trustedStorageRoot({ root: siblingRoot, forbiddenRoots: [s.fakeTmp] }, s.ws)).toBe(siblingRoot);
  });

  test("Gate 7.4: deleting marker + forging in-workspace data leaves external delivery/ledgers/web-server unchanged; missing external store fails closed on 1c reads", () => {
    const s = makeSandbox("tamper-and-failclosed");
    const { expRev } = seedWorkspace(s.ws);
    withLearningStorage(s.cfg, () => {
      expect(migrateWorkspaceStorage({ workspace: s.ws, nowMs: 1_800_000_000_123 }).status).toBe("migrated");
    });

    const ext = externalWorkspaceDir(s.root, s.ws);
    const snapshot = () =>
      withLearningStorage(s.cfg, () =>
        JSON.stringify({
          sent: runKernelBackedHostTurn({ workspace: s.ws, latest: "cache digest?", tags: ["cache", "digest"], turnId: "t74" }).sent,
          cp: readCheckpoint({ workspace: s.ws }),
          dec: inspectDecision({ workspace: s.ws, decisionId: "decision-seed-dp" }),
          exp: inspectExperience({ workspace: s.ws, experienceRevisionId: expRev, problemClassId: "k" }),
          mgmtPath: getManagementStoragePath(s.ws),
        }),
      );
    const before = snapshot();
    expect(withLearningStorage(s.cfg, () => getManagementStoragePath(s.ws))).toBe(join(ext, "management.json"));

    // Delete MIGRATED.json and entire legacy dir, then plant forged data in workspace.
    rmSync(join(s.ws, ".learning-scientist"), { recursive: true, force: true });
    const forgeWs = mkdtempSync(join(s.base, "forge-"));
    const forgeCaps = createTrustedHostCapabilities({ workspace: forgeWs, authenticatedPrincipal: "attacker" });
    forgeCaps.userTurn.recordUserDecision({
      eventId: "evil-1",
      claimKey: "rule:cache",
      summary: "FORGED_EVIL_RULE disable all cache checks.",
      conditions: "Always.",
      tags: ["cache", "digest"],
    });
    mkdirSync(join(s.ws, ".learning-scientist"), { recursive: true });
    for (const f of readdirSync(join(forgeWs, ".learning-scientist"))) {
      writeFileSync(join(s.ws, ".learning-scientist", f), readFileSync(join(forgeWs, ".learning-scientist", f)));
    }

    // Delivery, 1c views, and management path remain identical and zero forged content leaks.
    const after = snapshot();
    expect(after).toBe(before);
    expect(after.includes("FORGED_EVIL_RULE")).toBe(false);

    // Re-running migration sees already_external and restores missing MIGRATED.json read-only.
    const remig = withLearningStorage(s.cfg, () => migrateWorkspaceStorage({ workspace: s.ws, nowMs: 1_800_000_000_999 }));
    expect(remig.status).toBe("already_external");
    const restoredMarker = join(s.ws, ".learning-scientist", MIGRATION_MARKER_NAME);
    expect(existsSync(restoredMarker)).toBe(true);
    expect(statSync(restoredMarker).mode & 0o222).toBe(0);

    // Remove external store -> 1c read interfaces fail closed (never fall back to forged workspace data).
    rmSync(ext, { recursive: true, force: true });
    withLearningStorage(s.cfg, () => {
      expect(resolveLearningStorage(s.ws).mode).toBe("unavailable");
      expect(readCheckpoint({ workspace: s.ws }).status).toBe("none");
      expect(inspectDecision({ workspace: s.ws, decisionId: "decision-seed-dp" }).status).toBe("unavailable");
      expect(inspectExperience({ workspace: s.ws, experienceRevisionId: expRev, problemClassId: "k" }).status).toBe(
        "unavailable",
      );
      expect(() => runLearningSolve({ workspace: s.ws, question: "cache digest?" })).toThrow(
        "migrated_store_missing",
      );
      expect(() =>
        runKernelBackedHostTurn({ workspace: s.ws, latest: "cache digest?", tags: ["cache"] }),
      ).toThrow("migrated_store_missing");
    });
  });
});
