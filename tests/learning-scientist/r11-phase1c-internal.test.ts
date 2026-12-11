// Phase 1c self-written internal & resilience tests (handoff gate #7 + spec edge cases).
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  deriveExperienceState,
  type ExperienceTrialV1,
} from "../../src/learning-scientist/core/experience-trials.ts";
import {
  openWorkspaceKernel,
  runKernelBackedHostTurn,
  runLearningCapture,
  runParkBlocker,
  runRecordVariant,
  runReopenArrival,
} from "../../src/learning-scientist/host/learning-session.ts";
import {
  createTrustedHostCapabilities,
  inspectEntryWithTrust,
} from "../../src/learning-scientist/host/trusted-intake.ts";
import {
  evaluateExecutionGate,
  inspectDecision,
  inspectExperience,
  readCheckpoint,
} from "../../src/learning-scientist/session/phase1c-ledger.ts";
import { learningDir, m2SidecarPath } from "../../src/learning-scientist/session/sidecar.ts";
import { removeDirWithRetry } from "./helpers.ts";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = join(ROOT, "src/learning-scientist/host/product-cli.mjs");
const DAY = 24 * 60 * 60 * 1000;

const dirs: string[] = [];
function ws(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `p1c-int-${tag}-`));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) removeDirWithRetry(dirs.pop()!);
});

function cli(w: string, kind: string, input: Record<string, unknown>): unknown {
  const out = execFileSync(process.execPath, [CLI], {
    cwd: w,
    input: JSON.stringify({ version: 1, kind, input: { workspace: w, ...input } }),
    encoding: "utf8",
    timeout: 120_000,
  });
  return JSON.parse(out).observation;
}

function caps(w: string, extra: Record<string, unknown> = {}) {
  return createTrustedHostCapabilities({ workspace: w, authenticatedPrincipal: "owner", ...extra });
}

function evidence(receiptId: string, predicted: number, measured: number, excerpt: string) {
  return {
    kind: "quantitative_trials" as const,
    trials: [
      {
        trialId: "T1",
        isPrimary: true,
        status: "measured" as const,
        predicted: { value: predicted, unit: "ms" },
        measured: { value: measured, unit: "ms", receiptId, excerpt },
      },
    ],
  };
}

function mint(c: ReturnType<typeof caps>, eventId: string, output: string) {
  const r = c.toolExecution.mintExecutionReceipt({
    eventId,
    command: `run ${eventId}`,
    exitCode: 0,
    outputExcerpt: output,
  });
  expect(r.accepted).toBe(true);
  return r.receiptId!;
}

function userRule(c: ReturnType<typeof caps>, eventId: string, claimKey: string, summary: string, tags: string[] = []) {
  const r = c.userTurn.recordUserDecision({ eventId, claimKey, summary, conditions: "Within project.", tags });
  expect(r.accepted).toBe(true);
  return r.revisionId!;
}

function workedError(c: ReturnType<typeof caps>, eventId: string, claimKey: string) {
  const r = c.userTurn.confirmWorkedError({
    eventId,
    claimKey,
    summary: "Forgot locale key.",
    conditions: "Multi-locale builds.",
    workedError: {
      wrongJudgment: "Keyed cache by path only.",
      rootCause: "Output depends on locale.",
      checkCriterion: "Two locales yield two cache keys.",
    },
  });
  expect(r.accepted).toBe(true);
  return r.revisionId!;
}

describe("Phase 1c internal resilience & handoff gate #7", () => {
  test("Gate 7.1: legacy sidecar writers (capture, variant, blocker, reopen) preserve all 5 Phase 1c keys", () => {
    const w = ws("legacy-preserve");
    const c = caps(w);

    // Seed all 5 Phase 1c keys: checkpoints, decisionLedger, experienceTrials, consumedReceipts, phase1cEvents.
    const cp = c.userTurn.updateCheckpoint({
      eventId: "cp-legacy-1",
      action: "upsert",
      expectedCheckpointRevision: 0,
      mode: "authorized_scoped",
      activeScope: "preserve test",
      gatedTargets: [{ targetId: "M1", state: "paused" }],
      waiting: { kind: "active_work", activeCount: 1, summary: "working" },
    });
    expect(cp.accepted).toBe(true);

    const rule = userRule(c, "rule-leg-1", "rule:leg", "Keep sidecar keys intact.");
    const dp = c.userTurn.recordDecisionPoint({
      eventId: "dp-leg-1",
      decisionRevisionId: rule,
      chosenOption: "m2-state",
      alternativesBrief: "separate file",
      assumption: "legacy writers preserve unknown keys",
      evidenceBasis: "sidecar audit",
    });
    expect(dp.accepted).toBe(true);

    const rc = mint(c, "rc-leg-1", "ok=1 ms");
    const lo = c.toolExecution.linkDecisionOutcome({
      eventId: "lo-leg-1",
      decisionId: dp.decisionId!,
      evidence: evidence(rc, 1, 1, "ok=1 ms"),
    });
    expect(lo.accepted).toBe(true);

    const exp = workedError(c, "we-leg-1", "err:leg");
    const tr = c.toolExecution.openExperienceTrial({
      eventId: "tr-leg-1",
      experienceRevisionId: exp,
      problemClassId: "sidecar-merge",
      problemInstanceId: "inst-1",
      prediction: "keys stay intact",
    });
    expect(tr.accepted).toBe(true);

    // Now invoke legacy writers (capture, blocker, reopen arrival, record_variant)!
    runLearningCapture({
      workspace: w,
      principal: "owner",
      messages: [
        { eventId: "cap-leg-1", role: "user", text: "Measured 3 widgets per batch; verified 2 batches = 6 widgets." },
      ],
    });
    runParkBlocker({
      workspace: w,
      blocker: {
        revision: rule,
        question: "Does swapping probe and station separate drift?",
      },
    });
    runReopenArrival({
      workspace: w,
      source: {
        revision: "src-1",
        text: "Exchanging the probe between stations distinguishes probe bias from station offset.",
      },
    });
    runRecordVariant({
      workspace: w,
      readerId: "reader-a",
      noteId: rule,
      eventId: "var-leg-1",
      lineage: "lin-1",
      role: "transfer",
      assisted: false,
      firstAttemptPassed: true,
      variantPremise: "p",
      variantMethod: "m",
      variantOutcome: "o",
    });

    // Verify ALL 5 Phase 1c keys survived completely intact!
    const raw = JSON.parse(readFileSync(m2SidecarPath(w), "utf8")) as Record<string, unknown>;
    expect(Object.keys((raw["checkpoints"] ?? {}) as object).length).toBe(1);
    expect(Object.keys((raw["decisionLedger"] ?? {}) as object)).toContain(dp.decisionId!);
    expect(Object.keys((raw["experienceTrials"] ?? {}) as object)).toContain(tr.trialId!);
    expect(Object.keys((raw["consumedReceipts"] ?? {}) as object)).toContain(rc);
    expect(Object.keys((raw["phase1cEvents"] ?? {}) as object).length).toBeGreaterThanOrEqual(4);

    expect(readCheckpoint({ workspace: w }).status).toBe("active");
    expect(inspectDecision({ workspace: w, decisionId: dp.decisionId! }).outcome).toBe("confirmed");
    expect(inspectExperience({ workspace: w, experienceRevisionId: exp, problemClassId: "sidecar-merge" }).trialIds).toEqual([
      tr.trialId!,
    ]);
  });

  test("Gate 7.2: interrupted worked_error spawn recovers cleanly on same-event retry (receipt and user review)", () => {
    const w = ws("spawn-retry");
    const c = caps(w);

    // Case A: Receipt-driven refutation interrupted before spawn.
    const ruleA = userRule(c, "rule-sr-a", "rule:sr-a", "Rule A");
    const dpA = c.userTurn.recordDecisionPoint({
      eventId: "dp-sr-a",
      decisionRevisionId: ruleA,
      chosenOption: "opt-A-secret",
      alternativesBrief: "alt-A-secret",
      assumption: "assume-A-secret",
      evidenceBasis: "basis-A-secret",
    });
    const rcA = mint(c, "rc-sr-a", "val=99 ms");

    expect(() =>
      c.toolExecution.linkDecisionOutcome({
        eventId: "lo-sr-a",
        decisionId: dpA.decisionId!,
        evidence: evidence(rcA, 1, 99, "val=99 ms"),
        beforeSpawnHook: () => {
          throw new Error("simulated_crash_before_spawn");
        },
      }),
    ).toThrow("simulated_crash_before_spawn");

    // Verify Stage 1 persisted spawnPending and consumed receipt once, while spawnedErrorRevisionId is still null.
    const midSidecar = JSON.parse(readFileSync(m2SidecarPath(w), "utf8")) as {
      decisionLedger: Record<string, { spawnPending: unknown; spawnedErrorRevisionId: string | null }>;
      consumedReceipts: Record<string, { consumer: string; eventId: string }>;
    };
    expect(midSidecar.decisionLedger[dpA.decisionId!]!.spawnPending).not.toBeNull();
    expect(midSidecar.decisionLedger[dpA.decisionId!]!.spawnedErrorRevisionId).toBeNull();
    expect(midSidecar.consumedReceipts[rcA]).toEqual({ consumer: dpA.decisionId!, eventId: "lo-sr-a" });

    // Retry with SAME eventId completes the spawn!
    const retriedA = c.toolExecution.linkDecisionOutcome({
      eventId: "lo-sr-a",
      decisionId: dpA.decisionId!,
      evidence: evidence(rcA, 1, 99, "val=99 ms"),
    });
    expect(retriedA.accepted).toBe(true);
    expect(retriedA.outcome).toBe("refuted");
    expect(retriedA.spawnedErrorRevisionId).toBeTruthy();

    // Verify spawned worked_error is proposed/unverified AND contains zero ledger free text (C05 / DL-6).
    const spA = inspectEntryWithTrust({ workspace: w, revisionId: retriedA.spawnedErrorRevisionId! });
    expect(spA.status).toBe("ok");
    expect(spA.trust?.entryKind).toBe("worked_error");
    expect(spA.trust?.proofTier).toBe("unverified");
    expect(spA.trust?.effectiveValidity).toBe("proposed");
    expect(spA.renderedDetail).not.toContain("opt-A-secret");
    expect(spA.renderedDetail).not.toContain("alt-A-secret");
    expect(spA.renderedDetail).not.toContain("assume-A-secret");
    expect(spA.renderedDetail).not.toContain("basis-A-secret");

    // Third call with SAME eventId returns already_committed with same spawnedErrorRevisionId.
    const replayA = c.toolExecution.linkDecisionOutcome({
      eventId: "lo-sr-a",
      decisionId: dpA.decisionId!,
      evidence: evidence(rcA, 1, 99, "val=99 ms"),
    });
    expect(replayA.accepted).toBe(true);
    expect(replayA.reason).toBe("already_committed");
    expect(replayA.spawnedErrorRevisionId).toBe(retriedA.spawnedErrorRevisionId);

    // Case B: User-review refutation interrupted before spawn.
    const ruleB = userRule(c, "rule-sr-b", "rule:sr-b", "Rule B");
    const dpB = c.userTurn.recordDecisionPoint({
      eventId: "dp-sr-b",
      decisionRevisionId: ruleB,
      chosenOption: "opt-B-secret",
      alternativesBrief: "alt-B-secret",
      assumption: "assume-B-secret",
      evidenceBasis: "basis-B-secret",
    });

    expect(() =>
      c.userTurn.reviewDecisionOutcome({
        eventId: "rv-sr-b",
        decisionId: dpB.decisionId!,
        outcome: "refuted",
        failedAssumption: "real-world timeout observed",
        beforeSpawnHook: () => {
          throw new Error("simulated_crash_before_user_spawn");
        },
      }),
    ).toThrow("simulated_crash_before_user_spawn");

    const retriedB = c.userTurn.reviewDecisionOutcome({
      eventId: "rv-sr-b",
      decisionId: dpB.decisionId!,
      outcome: "refuted",
      failedAssumption: "real-world timeout observed",
    });
    expect(retriedB.accepted).toBe(true);
    expect(retriedB.outcome).toBe("refuted");
    expect(retriedB.spawnedErrorRevisionId).toBeTruthy();

    const spB = inspectEntryWithTrust({ workspace: w, revisionId: retriedB.spawnedErrorRevisionId! });
    expect(spB.trust?.entryKind).toBe("worked_error");
    expect(spB.trust?.proofTier).toBe("user_decided");
    expect(spB.renderedDetail).toContain("real-world timeout observed");
    expect(spB.renderedDetail).not.toContain("opt-B-secret");
    expect(spB.renderedDetail).not.toContain("assume-B-secret");

    const replayB = c.userTurn.reviewDecisionOutcome({
      eventId: "rv-sr-b",
      decisionId: dpB.decisionId!,
      outcome: "refuted",
      failedAssumption: "real-world timeout observed",
    });
    expect(replayB.accepted).toBe(true);
    expect(replayB.reason).toBe("already_committed");
    expect(replayB.spawnedErrorRevisionId).toBe(retriedB.spawnedErrorRevisionId);
  });

  test("Gate 7.3: already_committed replay does not re-consume receipts; shared consumedReceipts spans decision & trial ledgers", () => {
    const w = ws("receipt-boundary");
    const c = caps(w);

    const rule = userRule(c, "rule-rb", "rule:rb", "Rule RB");
    const dp = c.userTurn.recordDecisionPoint({
      eventId: "dp-rb",
      decisionRevisionId: rule,
      chosenOption: "a",
      alternativesBrief: "b",
      assumption: "c",
      evidenceBasis: "d",
    });
    const exp = workedError(c, "we-rb", "err:rb");
    const tr = c.toolExecution.openExperienceTrial({
      eventId: "tr-rb",
      experienceRevisionId: exp,
      problemClassId: "cls-rb",
      problemInstanceId: "i1",
      prediction: "p",
    });

    const rc1 = mint(c, "rc-rb-1", "v=5 ms");
    const linked = c.toolExecution.linkDecisionOutcome({
      eventId: "lo-rb-1",
      decisionId: dp.decisionId!,
      evidence: evidence(rc1, 5, 5, "v=5 ms"),
    });
    expect(linked.accepted).toBe(true);

    const beforeStateRev = (JSON.parse(readFileSync(m2SidecarPath(w), "utf8")) as { stateRevision: number })
      .stateRevision;
    // Replaying same eventId returns already_committed and does not touch disk or re-consume rc1.
    const replay = c.toolExecution.linkDecisionOutcome({
      eventId: "lo-rb-1",
      decisionId: dp.decisionId!,
      evidence: evidence(rc1, 5, 5, "v=5 ms"),
    });
    expect(replay.accepted).toBe(true);
    expect(replay.reason).toBe("already_committed");
    const afterStateRev = (JSON.parse(readFileSync(m2SidecarPath(w), "utf8")) as { stateRevision: number })
      .stateRevision;
    expect(afterStateRev).toBe(beforeStateRev);

    // rc1 already consumed by decision ledger CANNOT be reused by experience trial ledger!
    const crossReuse = c.toolExecution.recordTrialOutcome({
      eventId: "to-rb-cross",
      trialId: tr.trialId!,
      evidence: evidence(rc1, 5, 5, "v=5 ms"),
      keyPoints: "reused receipt",
    });
    expect(crossReuse.accepted).toBe(false);
    expect(crossReuse.reason).toBe("receipt_already_consumed");

    // Record valid outcome on trial with rc2, replay it (already_committed), then verify rejected same-outcome does NOT consume rc3.
    const rc2 = mint(c, "rc-rb-2", "v=5 ms");
    const to1 = c.toolExecution.recordTrialOutcome({
      eventId: "to-rb-1",
      trialId: tr.trialId!,
      evidence: evidence(rc2, 5, 5, "v=5 ms"),
      keyPoints: "worked cleanly",
    });
    expect(to1.accepted).toBe(true);

    const toReplay = c.toolExecution.recordTrialOutcome({
      eventId: "to-rb-1",
      trialId: tr.trialId!,
      evidence: evidence(rc2, 5, 5, "v=5 ms"),
      keyPoints: "worked cleanly",
    });
    expect(toReplay.accepted).toBe(true);
    expect(toReplay.reason).toBe("already_committed");

    const rc3 = mint(c, "rc-rb-3", "v=5 ms");
    const dupOutcome = c.toolExecution.recordTrialOutcome({
      eventId: "to-rb-dup",
      trialId: tr.trialId!,
      evidence: evidence(rc3, 5, 5, "v=5 ms"),
      keyPoints: "duplicate success",
    });
    expect(dupOutcome.accepted).toBe(false);
    expect(dupOutcome.reason).toBe("outcome_already_recorded");

    // Verify rc3 was NOT consumed by the rejected request!
    const sc = JSON.parse(readFileSync(m2SidecarPath(w), "utf8")) as {
      consumedReceipts: Record<string, unknown>;
    };
    expect(sc.consumedReceipts[rc3]).toBeUndefined();
  });

  test("Read functions never auto-provision a grant or create files on an empty workspace", () => {
    const w = ws("no-grant-read");
    expect(readCheckpoint({ workspace: w })).toEqual({ status: "none", checkpointRevision: 0, checkpoint: null });
    expect(evaluateExecutionGate({ workspace: w, targetId: "M1" })).toEqual({
      allowed: true,
      reason: "no_checkpoint",
    });
    expect(inspectDecision({ workspace: w, decisionId: "decision-x" })).toEqual({
      status: "unavailable",
      decisionId: "decision-x",
    });
    expect(inspectExperience({ workspace: w, experienceRevisionId: "rev-x", problemClassId: "cls" })).toEqual({
      status: "unavailable",
      state: null,
      successPoints: [],
      failurePoints: [],
      independentSuccessInstanceIds: [],
      trialIds: [],
      shadowMode: true,
    });
    expect(cli(w, "learning.checkpoint_status", {})).toEqual({
      status: "none",
      checkpointRevision: 0,
      checkpoint: null,
    });
    expect(existsSync(learningDir(w))).toBe(false);

    // Subsequent trusted write by principal "owner" succeeds without principal_mismatch!
    const c = caps(w);
    const up = c.userTurn.updateCheckpoint({
      eventId: "cp-first",
      action: "upsert",
      expectedCheckpointRevision: 0,
      mode: "paused",
      activeScope: "fresh workspace",
      gatedTargets: [],
      waiting: { kind: "blocked_0_active", activeCount: 0, summary: "paused" },
    });
    expect(up.accepted).toBe(true);
  });

  test("CP-3/CP-8/CP-9/HT-1/HT-3: control-char rejection, 4096B cap, tamper fail-closed, stale mode=unknown, capacity_exceeded", () => {
    const w = ws("cp-hardening");
    const t0 = 1_950_000_000_000;
    const c = caps(w, { now: () => t0 });

    const baseUpsert = {
      eventId: "cp-bad",
      action: "upsert" as const,
      expectedCheckpointRevision: 0,
      mode: "authorized_scoped" as const,
      activeScope: "normal scope",
      gatedTargets: [{ targetId: "M1", state: "active" as const }],
      waiting: { kind: "active_work" as const, activeCount: 1, summary: "ok" },
    };

    // Control characters / line breaks rejected across all checkpoint text fields
    expect(c.userTurn.updateCheckpoint({ ...baseUpsert, eventId: "b1", activeScope: "line1\nline2" }).reason).toBe(
      "invalid_checkpoint",
    );
    expect(
      c.userTurn.updateCheckpoint({
        ...baseUpsert,
        eventId: "b2",
        waiting: { kind: "active_work", activeCount: 1, summary: "bad\u2028sep" },
      }).reason,
    ).toBe("invalid_checkpoint");
    expect(
      c.userTurn.updateCheckpoint({
        ...baseUpsert,
        eventId: "b3",
        gatedTargets: [{ targetId: "M1\nFAKE:active", state: "active" }],
      }).reason,
    ).toBe("invalid_checkpoint");

    // Serialized checkpoint > 4096 bytes returns checkpoint_too_large
    const hugeTargets = Array.from({ length: 16 }, (_, i) => ({
      targetId: `T${String(i).padStart(2, "0")}-${"x".repeat(58)}`,
      state: "gated_until_prerequisite" as const,
      blockedUntil: "y".repeat(126),
    }));
    const tooLarge = c.userTurn.updateCheckpoint({
      ...baseUpsert,
      eventId: "b-size",
      activeScope: "s".repeat(250),
      gatedTargets: hugeTargets,
      waiting: {
        kind: "waiting_for_receipt",
        expectedSource: "e".repeat(250),
        wakeEvent: "w".repeat(250),
        activeCount: 0,
        summary: "m".repeat(250),
      },
    });
    expect(tooLarge.accepted).toBe(false);
    expect(tooLarge.reason).toBe("checkpoint_too_large");

    // Valid upsert with 1-day TTL
    const ok = c.userTurn.updateCheckpoint({ ...baseUpsert, eventId: "cp-ok", ttlMs: DAY });
    expect(ok.accepted).toBe(true);

    // HT-3: budget too small for mandatory checkpoint line returns capacity_exceeded with empty sent
    const overflow = runKernelBackedHostTurn({
      workspace: w,
      latest: "hi",
      tags: [],
      budgetBytes: 30,
      nowMs: t0 + 1000,
    });
    expect(overflow.status).toBe("capacity_exceeded");
    expect(overflow.sent).toEqual([]);

    // CP-8: tool observe does NOT refresh updatedAt/ttlMs, and fails on expired checkpoint
    const cLater = caps(w, { now: () => t0 + DAY - 1000 });
    const obs = cLater.toolExecution.observeCheckpointWaiting({
      eventId: "obs-ok",
      expectedCheckpointRevision: 1,
      waiting: { kind: "waiting_for_receipt", activeCount: 3, summary: "missing wake" },
    });
    expect(obs.accepted).toBe(true);
    expect(obs.downgradedToBlocked).toBe(true);
    expect(obs.checkpoint?.updatedAt).toBe(t0);
    expect(obs.checkpoint?.ttlMs).toBe(DAY);

    // After expiry (t0 + DAY + 1), tool observe fails with checkpoint_not_active, and host turn emits mode=unknown!
    const cExpired = caps(w, { now: () => t0 + DAY + 1 });
    const obsExp = cExpired.toolExecution.observeCheckpointWaiting({
      eventId: "obs-exp",
      expectedCheckpointRevision: 2,
      waiting: { kind: "active_work", activeCount: 1, summary: "too late" },
    });
    expect(obsExp.accepted).toBe(false);
    expect(obsExp.reason).toBe("checkpoint_not_active");

    const staleHt = runKernelBackedHostTurn({
      workspace: w,
      latest: "status?",
      tags: [],
      nowMs: t0 + DAY + 1,
    });
    expect(staleHt.sent?.[0]).toContain("checkpoint ");
    expect(staleHt.sent?.[0]).toContain("status=stale");
    expect(staleHt.sent?.[0]).toContain("mode=unknown");
    expect(staleHt.sent?.[0]).not.toContain("authorized_scoped");

    // CP-9: tampered streamKey on disk fails closed to { status: "stale", checkpoint: null }
    const raw = JSON.parse(readFileSync(m2SidecarPath(w), "utf8")) as {
      checkpoints: Record<string, { revision: number; checkpoint: Record<string, unknown> }>;
    };
    const key = Object.keys(raw.checkpoints)[0]!;
    raw.checkpoints[key]!.checkpoint["streamKey"] = "tampered-stream";
    writeFileSync(m2SidecarPath(w), JSON.stringify(raw, null, 2), "utf8");

    const tampered = readCheckpoint({ workspace: w, nowMs: t0 + 1000 });
    expect(tampered.status).toBe("stale");
    expect(tampered.checkpoint).toBeNull();
    expect(evaluateExecutionGate({ workspace: w, targetId: "M1", nowMs: t0 + 1000 })).toEqual({
      allowed: false,
      reason: "stale_checkpoint",
    });
  });

  test("EX-6/EX-7/EX-9 & DL-8: 8-point cap, in-flight trial cannot revive retired pair, erasure hides experience and host decision-outcome", () => {
    // Pure EX-6 8-point deduplication & sliding window cap
    const manyTrials: ExperienceTrialV1[] = Array.from({ length: 12 }, (_, i) => ({
      trialId: `tm-${i}`,
      experienceRevisionId: "exp-cap",
      problemClassId: "cls-cap",
      problemInstanceId: `inst-${i}`,
      openedSeq: i * 2 + 1,
      prediction: "p",
      outcome: {
        result: "success",
        source: "execution_receipt",
        keyPoints: i === 11 ? "pt-0" : `pt-${i}`, // duplicate pt-0 refreshed to latest
        recordedSeq: i * 2 + 2,
      },
      disputed: false,
    }));
    const derived = deriveExperienceState(manyTrials, "exp-cap", "cls-cap");
    expect(derived.state).toBe("summarizable");
    expect(derived.successPoints.length).toBe(8);
    expect(derived.successPoints[7]).toBe("pt-0");
    expect(derived.successPoints[0]).toBe("pt-4");

    // EX-7 & EX-9: in-flight trial opened before retirement cannot revive retired pair; erasing experience hides all data
    const w = ws("ex-retire-erase");
    const c = caps(w);
    const exp = workedError(c, "we-ex", "err:ex");

    const tInFlight = c.toolExecution.openExperienceTrial({
      eventId: "tr-inflight",
      experienceRevisionId: exp,
      problemClassId: "cls-ret",
      problemInstanceId: "i-inflight",
      prediction: "p",
    }).trialId!;
    const tFail1 = c.toolExecution.openExperienceTrial({
      eventId: "tr-f1",
      experienceRevisionId: exp,
      problemClassId: "cls-ret",
      problemInstanceId: "i-f1",
      prediction: "p",
    }).trialId!;
    const tFail2 = c.toolExecution.openExperienceTrial({
      eventId: "tr-f2",
      experienceRevisionId: exp,
      problemClassId: "cls-ret",
      problemInstanceId: "i-f2",
      prediction: "p",
    }).trialId!;

    c.userTurn.recordTrialFeedback({ eventId: "fb-f1", trialId: tFail1, result: "failure", keyPoints: "SECRET-FAIL-1" });
    c.userTurn.recordTrialFeedback({ eventId: "fb-f2", trialId: tFail2, result: "failure", keyPoints: "SECRET-FAIL-2" });
    expect(inspectExperience({ workspace: w, experienceRevisionId: exp, problemClassId: "cls-ret" }).state).toBe(
      "pair_retired",
    );

    // Late success on already-opened in-flight trial does NOT revive pair_retired!
    const lateOk = c.userTurn.recordTrialFeedback({
      eventId: "fb-inflight",
      trialId: tInFlight,
      result: "success",
      keyPoints: "late success",
    });
    expect(lateOk.accepted).toBe(true);
    expect(inspectExperience({ workspace: w, experienceRevisionId: exp, problemClassId: "cls-ret" }).state).toBe(
      "pair_retired",
    );

    // Erasing experience revision makes inspectExperience unavailable with zero leaked points/trialIds
    // and rejects further trial opens/outcomes.
    const rule = userRule(c, "rule-erase-ht", "rule:erase-ht", "Erase test rule", ["eraseht"]);
    const dp = c.userTurn.recordDecisionPoint({
      eventId: "dp-erase-ht",
      decisionRevisionId: rule,
      chosenOption: "a",
      alternativesBrief: "b",
      assumption: "c",
      evidenceBasis: "d",
    });
    c.userTurn.reviewDecisionOutcome({
      eventId: "rv-erase-ht",
      decisionId: dp.decisionId!,
      outcome: "refuted",
    });
    const htBefore = runKernelBackedHostTurn({ workspace: w, latest: "eraseht?", tags: ["eraseht"] });
    expect((htBefore.sent ?? []).some((s) => s.startsWith("decision-outcome "))).toBe(true);

    const h = openWorkspaceKernel(w, { requireExistingGrant: true });
    try {
      h.repo.eraseRevision({ revisionId: exp, projectNamespace: h.projectNamespace, erasureMarker: "e1", nowMs: Date.now() });
      h.repo.eraseRevision({ revisionId: rule, projectNamespace: h.projectNamespace, erasureMarker: "e2", nowMs: Date.now() });
    } finally {
      h.close();
    }

    const expAfter = inspectExperience({ workspace: w, experienceRevisionId: exp, problemClassId: "cls-ret" });
    expect(expAfter.status).toBe("unavailable");
    expect(expAfter.failurePoints).toEqual([]);
    expect(expAfter.trialIds).toEqual([]);
    expect(JSON.stringify(expAfter)).not.toContain("SECRET-FAIL");

    const openAfterErase = c.toolExecution.openExperienceTrial({
      eventId: "tr-after-erase",
      experienceRevisionId: exp,
      problemClassId: "cls-other",
      problemInstanceId: "i-x",
      prediction: "p",
    });
    expect(openAfterErase.accepted).toBe(false);
    expect(openAfterErase.reason).toBe("experience_not_eligible");

    // DL-8: host-turn no longer emits decision-outcome line for erased rule!
    const htAfter = runKernelBackedHostTurn({ workspace: w, latest: "eraseht?", tags: ["eraseht"] });
    expect((htAfter.sent ?? []).some((s) => s.startsWith("decision-outcome "))).toBe(false);
  });

  test("Gate 7.1b: true cross-process concurrency between legacy sidecar writers and Phase 1c writers preserves all keys and CAS", async () => {
    const w = ws("concurrent-procs");
    const c = caps(w);
    const rule = userRule(c, "rule-cc", "rule:cc", "Concurrent rule");
    const exp = workedError(c, "we-cc", "err:cc");
    expect(
      c.userTurn.updateCheckpoint({
        eventId: "cp-cc-0",
        action: "upsert",
        expectedCheckpointRevision: 0,
        mode: "authorized_scoped",
        activeScope: "concurrent scope",
        gatedTargets: [{ targetId: "M1", state: "active" }],
        waiting: { kind: "active_work", activeCount: 1, summary: "init" },
      }).accepted,
    ).toBe(true);
    const dp = c.userTurn.recordDecisionPoint({
      eventId: "dp-cc",
      decisionRevisionId: rule,
      chosenOption: "locked sidecar",
      alternativesBrief: "unlocked file",
      assumption: "cross-process lock serializes merges",
      evidenceBasis: "kernel mutex",
    });
    expect(dp.accepted).toBe(true);

    const runAsyncCli = (kind: string, input: Record<string, unknown>) =>
      new Promise<void>((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [CLI], { cwd: w, stdio: ["pipe", "pipe", "pipe"] });
        let stderr = "";
        child.stderr.on("data", (chunk) => {
          stderr += String(chunk);
        });
        child.on("error", rejectPromise);
        child.on("close", (code) => {
          if (code === 0) resolvePromise();
          else rejectPromise(new Error(`CLI ${kind} exited ${code}: ${stderr}`));
        });
        child.stdin.write(JSON.stringify({ version: 1, kind, input: { workspace: w, ...input } }));
        child.stdin.end();
      });

    // Launch legacy CLI sidecar writers concurrently with in-process Phase 1c writes!
    const cliJobs = [
      runAsyncCli("learning.park_blocker", {
        blocker: { revision: "blk-cc-1", question: "Concurrent blocker 1" },
      }),
      runAsyncCli("learning.park_blocker", {
        blocker: { revision: "blk-cc-2", question: "Concurrent blocker 2" },
      }),
      runAsyncCli("learning.record_variant", {
        readerId: "r-cc",
        noteId: rule,
        eventId: "var-cc-1",
        lineage: "lin-cc-1",
        role: "transfer",
        assisted: false,
        firstAttemptPassed: true,
        variantPremise: "p",
        variantMethod: "m",
        variantOutcome: "o",
      }),
    ];

    const t1 = c.toolExecution.openExperienceTrial({
      eventId: "tr-cc-1",
      experienceRevisionId: exp,
      problemClassId: "conc-cls",
      problemInstanceId: "i1",
      prediction: "no dropped keys",
    });
    const rc = mint(c, "rc-cc-1", "ms=2 ms");
    const lo = c.toolExecution.linkDecisionOutcome({
      eventId: "lo-cc-1",
      decisionId: dp.decisionId!,
      evidence: evidence(rc, 2, 2, "ms=2 ms"),
    });
    await Promise.all(cliJobs);

    expect(t1.accepted).toBe(true);
    expect(lo.accepted).toBe(true);

    const raw = JSON.parse(readFileSync(m2SidecarPath(w), "utf8")) as {
      openBlockers: { revision: string }[];
      calibrationProbes: { eventId?: string }[];
      checkpoints?: Record<string, unknown>;
      decisionLedger?: Record<string, unknown>;
      experienceTrials?: Record<string, unknown>;
      consumedReceipts?: Record<string, unknown>;
      phase1cEvents?: Record<string, unknown>;
    };
    expect(raw.openBlockers.map((b) => b.revision).sort()).toEqual(["blk-cc-1", "blk-cc-2"]);
    expect(raw.calibrationProbes.some((p) => p.eventId === "var-cc-1")).toBe(true);
    expect(Object.keys(raw.checkpoints ?? {}).length).toBe(1);
    expect(Object.keys(raw.decisionLedger ?? {})).toContain(dp.decisionId!);
    expect(Object.keys(raw.experienceTrials ?? {})).toContain(t1.trialId!);
    expect(Object.keys(raw.consumedReceipts ?? {})).toContain(rc);
    expect(Object.keys(raw.phase1cEvents ?? {}).length).toBeGreaterThanOrEqual(4);
  });

  test("DL-1/DL-5/EX-2 & grant revocation: superseded rule rejected, cross-stream rejected, revoked grant fails closed", () => {
    const w = ws("scope-and-revoke");
    const c = caps(w);
    const v1 = userRule(c, "rule-v1", "rule:chain", "Old rule v1");
    const sup = c.userTurn.supersedeUserRule({
      eventId: "rule-v2",
      claimKey: "rule:chain",
      targetRevisionId: v1,
      summary: "New rule v2",
      conditions: "Within project.",
    });
    expect(sup.accepted).toBe(true);

    // DL-1: superseded v1 cannot accept a new decision point; active v2 can.
    expect(
      c.userTurn.recordDecisionPoint({
        eventId: "dp-old-v1",
        decisionRevisionId: v1,
        chosenOption: "a",
        alternativesBrief: "b",
        assumption: "c",
        evidenceBasis: "d",
      }).reason,
    ).toBe("decision_target_not_trusted");

    const dp = c.userTurn.recordDecisionPoint({
      eventId: "dp-new-v2",
      decisionRevisionId: sup.revisionId!,
      chosenOption: "a",
      alternativesBrief: "b",
      assumption: "c",
      evidenceBasis: "d",
    });
    expect(dp.accepted).toBe(true);

    const exp = workedError(c, "we-sc", "err:sc");
    const tr = c.toolExecution.openExperienceTrial({
      eventId: "tr-sc",
      experienceRevisionId: exp,
      problemClassId: "cls-sc",
      problemInstanceId: "i1",
      prediction: "p",
    });
    expect(tr.accepted).toBe(true);

    // DL-5 & EX-2: cross-stream outcome/feedback calls rejected with decision_not_found / trial_not_found.
    const obsB = { kind: "git" as const, worktreeId: "wt-other", ref: "other", headCommit: "c-other" };
    const b = caps(w, { workspaceObservation: obsB });
    expect(
      b.userTurn.reviewDecisionOutcome({
        eventId: "rv-other",
        decisionId: dp.decisionId!,
        outcome: "confirmed",
      }).reason,
    ).toBe("decision_not_found");
    expect(
      b.userTurn.recordTrialFeedback({
        eventId: "fb-other",
        trialId: tr.trialId!,
        result: "success",
        keyPoints: "cross stream",
      }).reason,
    ).toBe("trial_not_found");

    // Revoke workspace grant -> all Phase 1c writes fail closed with grant_revoked, reads return unavailable/none!
    const h = openWorkspaceKernel(w, { requireExistingGrant: true });
    try {
      h.repo.putGrant({ ...h.grant, state: "revoked", updatedAt: Date.now() });
    } finally {
      h.close();
    }

    expect(
      c.userTurn.updateCheckpoint({
        eventId: "cp-revoked",
        action: "upsert",
        expectedCheckpointRevision: 0,
        mode: "paused",
        activeScope: "revoked",
        gatedTargets: [],
        waiting: { kind: "blocked_0_active", activeCount: 0, summary: "revoked" },
      }).reason,
    ).toBe("grant_revoked");
    expect(
      c.userTurn.reviewDecisionOutcome({
        eventId: "rv-revoked",
        decisionId: dp.decisionId!,
        outcome: "confirmed",
      }).reason,
    ).toBe("grant_revoked");
    expect(
      c.toolExecution.openExperienceTrial({
        eventId: "tr-revoked",
        experienceRevisionId: exp,
        problemClassId: "cls-sc",
        problemInstanceId: "i2",
        prediction: "p",
      }).reason,
    ).toBe("grant_revoked");
    expect(inspectDecision({ workspace: w, decisionId: dp.decisionId! }).status).toBe("unavailable");
    expect(inspectExperience({ workspace: w, experienceRevisionId: exp, problemClassId: "cls-sc" }).status).toBe(
      "unavailable",
    );
  });
});
