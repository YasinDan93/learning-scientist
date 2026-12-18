import { withInjectionDefaultLevelScope } from "../../src/learning-scientist/core/text-prefetch.ts";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { tokenizeContent } from "../../src/learning-scientist/extraction/legacy-rate-extractor.ts";
import { MAX_RECALL_TAGS, recallTagsForPrompt } from "../../src/learning-scientist/extraction/recall-tags.ts";
import { createCodexHookRuntime } from "../../src/learning-scientist/host/codex/hook-runtime.ts";
import {
  openWorkspaceKernel,
  runKernelBackedHostTurn,
  runLearningCapture,
  runLearningSolve,
} from "../../src/learning-scientist/host/learning-session.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { loadM2Sidecar } from "../../src/learning-scientist/session/sidecar.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { removeDirWithRetry } from "./helpers.ts";

const V = { matrixRevision: "r11-2b1-internal", status: "supported", version: "x" } as const;
const P = "local-workspace-user";
const dirs: string[] = [];
let seq = 0;

afterEach(() => {
  while (dirs.length > 0) {
    removeDirWithRetry(dirs.pop()!);
  }
});

function mkWorkspace(tag: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), `r11-2b1-int-${tag}-`)));
  dirs.push(dir);
  return dir;
}

function captureUser(workspace: string, text: string): void {
  runLearningCapture({
    workspace,
    messages: [{ eventId: `int-m-${++seq}`, role: "user", text }],
  });
}

describe("r11 2b.1 internal verification", () => {
  test("Gate 7.1: English prompt hook delivery is byte-for-byte identical before and after recall-tags change", () => {
    const w = mkWorkspace("en-parity");
    captureUser(w, "Only in turbo mode, this meter emits 4 ticks per turn.");
    const prompt = "How many ticks are in 5 turns when turbo mode is enabled?";

    const legacyTags = Array.from(new Set(tokenizeContent(prompt)));
    const newTags = recallTagsForPrompt(prompt);
    expect(newTags).toEqual(legacyTags);

    // Long English prompt (> 64 unique tokens, zero Han chars) must start with legacy tags and stay uncapped.
    const longEn = Array.from({ length: 80 }, (_, idx) => `token_${idx}_word`).join(" ");
    const longEnLegacy = Array.from(new Set(tokenizeContent(longEn)));
    const longEnTags = recallTagsForPrompt(longEn);
    expect(longEnTags.slice(0, longEnLegacy.length)).toEqual(longEnLegacy);
    expect(longEnTags.length).toBeGreaterThan(MAX_RECALL_TAGS);

    // Compare host-turn packet compiled with legacy tags vs hook runtime emission using recallTagsForPrompt.
    // R1 (design group): hook delivery runs inside the summary-default injection scope; the baseline must too.
    const baselineTurn = withInjectionDefaultLevelScope("summary", () =>
      runKernelBackedHostTurn({
        workspace: w,
        latest: prompt,
        tags: legacyTags,
        turnId: "codex:sess1:turnA",
        deliveryId: "dlv-baseline-en",
        budgetBytes: 2400 + Buffer.byteLength(prompt, "utf8") + 1,
        principal: P,
        nowMs: 1_700_000_000_000,
      }),
    );
    expect(baselineTurn.status).toBe("ready");
    const rawSent = baselineTurn.sent ?? [];
    const expectedContext = (
      rawSent.length > 0 && rawSent[rawSent.length - 1] === prompt ? rawSent.slice(0, -1) : [...rawSent]
    )
      .join("\n")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .join("\n");

    const runtime = createCodexHookRuntime({
      workspace: w,
      authenticatedPrincipal: P,
      versionAssessment: V,
      now: () => 1_700_000_000_000,
    });
    const res = runtime.onUserPromptSubmit(
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: "sess1",
        turn_id: "turnB",
        cwd: w,
        prompt,
      }),
    );
    expect(res.reason).toBe("injected");
    const actualContext = JSON.parse(res.emission.stdout).hookSpecificOutput.additionalContext;
    expect(actualContext).toBe(expectedContext);
  });

  test("Gate 7.2: claim-level clearance prevents restatement re-inheritance, isolates other claims, and leaves notebook unchanged", () => {
    const w = mkWorkspace("claim-clear");
    // English claim + independent Chinese claim.
    captureUser(w, "Only in turbo mode, this meter emits 4 ticks per turn.");
    captureUser(w, "在正常模式下，每个批次有6个样本。");

    // Cross-script messages flag each other's opposite-script claim.
    captureUser(w, "实测：在涡轮模式下每个轮次有9个刻度。");
    captureUser(w, "Observed: 8 widgets per frame on this rig.");

    const beforeFlags = loadM2Sidecar(w).crossScriptReviews ?? {};
    const enRevIds = Object.entries(beforeFlags)
      .filter(([, f]) => f.claimKey === "rate:tick_per_turn@turbo_mode")
      .map(([id]) => id);
    const zhRevIds = Object.entries(beforeFlags)
      .filter(([, f]) => f.claimKey === "rate:样本_per_批次@正常模式")
      .map(([id]) => id);
    const nonEnFlagIds = Object.entries(beforeFlags)
      .filter(([, f]) => f.claimKey !== "rate:tick_per_turn@turbo_mode")
      .map(([id]) => id)
      .sort();
    expect(enRevIds.length).toBe(1);
    expect(zhRevIds.length).toBe(1);
    expect(nonEnFlagIds.length).toBeGreaterThanOrEqual(1);

    // Restate English rule -> inherits flag onto second revision.
    captureUser(w, "Only in turbo mode, this meter emits 4 ticks per turn.");
    const enFlaggedBefore = Object.entries(loadM2Sidecar(w).crossScriptReviews ?? {})
      .filter(([, f]) => f.claimKey === "rate:tick_per_turn@turbo_mode")
      .map(([id]) => id)
      .sort();
    expect(enFlaggedBefore.length).toBe(2);

    // Snapshot notebook revision set before clearance (C-6: must not change).
    const snapshotRevs = (wsDir: string): string[] => {
      const h = openWorkspaceKernel(wsDir, { requireExistingGrant: true });
      try {
        return [...(h.repo.getLatestSnapshot(h.coords)?.revisionSet ?? [])].sort();
      } finally {
        h.close();
      }
    };
    const revsBefore = snapshotRevs(w);

    // Clear via hook runtime's exposed userTurn handle using trimmed whitespace around fields.
    const runtime = createCodexHookRuntime({
      workspace: w,
      authenticatedPrincipal: P,
      versionAssessment: V,
    });
    const cleared = runtime.userTurn.clearCrossScriptReview({
      eventId: "  clr-en-claim  ",
      revisionId: `  ${enFlaggedBefore[0]!}  `,
      note: "  verified locally  ",
    });
    expect(cleared).toEqual({
      accepted: true,
      reason: "cleared",
      claimKey: "rate:tick_per_turn@turbo_mode",
      clearedRevisionIds: enFlaggedBefore,
    });

    // Trimmed idempotency matches exact trimmed payload.
    const replay = runtime.userTurn.clearCrossScriptReview({
      eventId: "clr-en-claim",
      revisionId: enFlaggedBefore[0]!,
      note: "verified locally",
    });
    expect(replay).toEqual({ ...cleared, reason: "already_committed" });

    // Notebook revisions untouched (C-6).
    expect(snapshotRevs(w)).toEqual(revsBefore);

    // Chinese claim(s) remain flagged while English claim is clean and answers again.
    const remainingFlags = loadM2Sidecar(w).crossScriptReviews ?? {};
    expect(Object.keys(remainingFlags).sort()).toEqual(nonEnFlagIds);
    expect(runLearningSolve({ workspace: w, question: "How many ticks are in 3 turns when turbo mode is enabled?" }).answer).toBe(12);
    expect(runLearningSolve({ workspace: w, question: "正常模式下2个批次有多少个样本？" }).abstainedReason).toBe("cross_script_review");

    // Host delivery for English rule no longer emits review-needed.
    const hookRes = runtime.onUserPromptSubmit(
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: "s-clear",
        turn_id: "t1",
        cwd: w,
        prompt: "How many ticks are in 3 turns when turbo mode is enabled?",
      }),
    );
    expect(hookRes.reason).toBe("injected");
    const ctx = JSON.parse(hookRes.emission.stdout).hookSpecificOutput.additionalContext as string;
    expect(ctx.includes("review-needed")).toBe(false);

    // Restating the English rule after clearance does NOT re-inherit any flag.
    captureUser(w, "Only in turbo mode, this meter emits 4 ticks per turn.");
    const afterRestateFlags = loadM2Sidecar(w).crossScriptReviews ?? {};
    expect(Object.keys(afterRestateFlags).sort()).toEqual(nonEnFlagIds);
    expect(runLearningSolve({ workspace: w, question: "How many ticks are in 3 turns when turbo mode is enabled?" }).answer).toBe(12);
  });

  test("Gate 7.3: blank workspace clearance creates zero files (local and external storage) and unavailable storage fails closed", () => {
    const w = mkWorkspace("blank-local");
    const r1 = createTrustedHostCapabilities({ workspace: w, authenticatedPrincipal: P }).userTurn.clearCrossScriptReview({
      eventId: "clr-blank-1",
      revisionId: "rev-missing",
    });
    expect(r1).toEqual({
      accepted: false,
      reason: "review_not_found",
      claimKey: null,
      clearedRevisionIds: [],
    });
    expect(readdirSync(w)).toEqual([]);

    // Also verify zero files under M-a external storage root and workspace_unavailable on forbidden root.
    const extBase = mkWorkspace("blank-ext");
    const extRoot = join(extBase, "storage");
    const wExt = join(extBase, "proj");
    mkdirSync(wExt, { recursive: true });
    withLearningStorage({ root: extRoot, forbiddenRoots: [] }, () => {
      const r2 = createTrustedHostCapabilities({ workspace: wExt, authenticatedPrincipal: P }).userTurn.clearCrossScriptReview({
        eventId: "clr-blank-2",
        revisionId: "rev-missing",
      });
      expect(r2.reason).toBe("review_not_found");
    });
    expect(readdirSync(wExt)).toEqual([]);
    expect(existsSync(extRoot)).toBe(false);

    const blockedRoot = join(extBase, "blocked");
    mkdirSync(blockedRoot, { recursive: true });
    const blockedWs = join(blockedRoot, "sub");
    mkdirSync(join(blockedWs, ".learning-scientist"), { recursive: true });
    writeFileSync(join(blockedWs, ".learning-scientist", "MIGRATED.json"), JSON.stringify({ schemaVersion: 1 }));
    withLearningStorage({ root: join(blockedRoot, "inside"), forbiddenRoots: [blockedRoot] }, () => {
      const r3 = createTrustedHostCapabilities({ workspace: blockedWs, authenticatedPrincipal: P }).userTurn.clearCrossScriptReview({
        eventId: "clr-unavail",
        revisionId: "rev-missing",
      });
      expect(r3.reason).toBe("workspace_unavailable");
    });
    expect(existsSync(join(blockedWs, ".learning-scientist", "notebook.sqlite"))).toBe(false);
  });

  test("Gate 7.4: brand verification rejects wrong/forged handles, all 9 forbidden keys, and revoked+wrong-principal order", () => {
    const w = mkWorkspace("brand-auth");
    captureUser(w, "Only in turbo mode, this meter emits 4 ticks per turn.");
    captureUser(w, "实测：在涡轮模式下每个轮次有9个刻度。");
    const rev = Object.keys(loadM2Sidecar(w).crossScriptReviews ?? {})[0]!;
    expect(typeof rev).toBe("string");

    const caps = createTrustedHostCapabilities({ workspace: w, authenticatedPrincipal: P });
    const fn = caps.userTurn.clearCrossScriptReview;

    // Wrong handles and forged plain objects must all fail with untrusted_capability_handle.
    expect(fn.call(caps.toolExecution as any, { eventId: "b1", revisionId: rev }).reason).toBe("untrusted_capability_handle");
    expect(fn.call(caps.artifactObserver as any, { eventId: "b2", revisionId: rev }).reason).toBe("untrusted_capability_handle");
    expect(fn.call({} as any, { eventId: "b3", revisionId: rev }).reason).toBe("untrusted_capability_handle");
    expect(fn.call(undefined as any, { eventId: "b4", revisionId: rev }).reason).toBe("untrusted_capability_handle");

    // Every forbidden caller-asserted field in C-2 is rejected with exact reason.
    const forbiddenKeys = [
      "authority",
      "channel",
      "proofTier",
      "verdict",
      "claimedPrincipal",
      "trustedDecision",
      "principal",
      "claimKey",
      "clearedRevisionIds",
    ] as const;
    for (const key of forbiddenKeys) {
      const res = caps.userTurn.clearCrossScriptReview({
        eventId: `forb-${key}`,
        revisionId: rev,
        [key]: "forged",
      } as any);
      expect(res.accepted).toBe(false);
      expect(res.reason).toBe(`caller_cannot_assert_${key}`);
    }

    // Revoke grant: wrong principal returns principal_mismatch, right principal returns grant_revoked (C-3).
    const h = openWorkspaceKernel(w, { requireExistingGrant: true });
    try {
      h.repo.revokeGrant(h.grant.grantId, Date.now());
    } finally {
      h.close();
    }
    const otherCaps = createTrustedHostCapabilities({ workspace: w, authenticatedPrincipal: "other-user" });
    expect(otherCaps.userTurn.clearCrossScriptReview({ eventId: "rev-other", revisionId: rev }).reason).toBe("principal_mismatch");
    expect(caps.userTurn.clearCrossScriptReview({ eventId: "rev-self", revisionId: rev }).reason).toBe("grant_revoked");
    // Flag remains intact after all rejected calls.
    expect(Object.keys(loadM2Sidecar(w).crossScriptReviews ?? {})).toEqual([rev]);
    // Ensure real workspace path exists.
    expect(existsSync(join(w, ".learning-scientist"))).toBe(true);
  });
});
