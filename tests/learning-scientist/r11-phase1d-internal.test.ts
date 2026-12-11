// Self-written tests for r11 Phase 1d (narrow) handoff gate #7 & boundary hardening.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  openWorkspaceKernel,
  runKernelBackedHostTurn,
} from "../../src/learning-scientist/host/learning-session.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import {
  demoteCautionedOptionalNotes,
  listExperienceCautionsFromSidecar,
  renderExperienceStateLines,
  type ExperienceCaution,
} from "../../src/learning-scientist/session/experience-recall.ts";
import { loadM2Sidecar } from "../../src/learning-scientist/session/sidecar.ts";
import { removeDirWithRetry } from "./helpers.ts";

const cleanupDirs: string[] = [];
function makeWs(tag: string): string {
  const dir = mkdtempSync(join(tmpdir(), `p1d-int-${tag}-`));
  cleanupDirs.push(dir);
  return dir;
}
afterEach(() => {
  while (cleanupDirs.length > 0) {
    removeDirWithRetry(cleanupDirs.pop()!);
  }
});

const makeCaps = (workspace: string) =>
  createTrustedHostCapabilities({ workspace, authenticatedPrincipal: "owner" });
type Caps = ReturnType<typeof makeCaps>;

let trialSeq = 0;
function recordFeedback(
  c: Caps,
  expRevId: string,
  cls: string,
  inst: string,
  result: "success" | "failure",
): string {
  trialSeq += 1;
  const open = c.toolExecution.openExperienceTrial({
    eventId: `int-tr-${trialSeq}`,
    experienceRevisionId: expRevId,
    problemClassId: cls,
    problemInstanceId: inst,
    prediction: "expected outcome",
  });
  expect(open.accepted).toBe(true);
  const fb = c.userTurn.recordTrialFeedback({
    eventId: `int-fb-${trialSeq}`,
    trialId: open.trialId!,
    result,
    keyPoints: `${result}-note-${trialSeq}`,
  });
  expect(fb.accepted).toBe(true);
  return open.trialId!;
}

const headOf = (entry: string): string => entry.split("\n")[0]!;
const revOf = (header: string): string | null => {
  const idx = header.indexOf("rev=");
  if (idx < 0) return null;
  return header.slice(idx + 4).split(" ")[0]!.split("|")[0]!.trim();
};
const stateMarkers = (sent: readonly string[] | undefined): string[] =>
  (sent ?? []).filter((line) => line.startsWith("experience-state "));

describe("r11 Phase 1d self-written tests (handoff gate #7 & boundary hardening)", () => {
  test("Gate 7.1 & 7.2: focus/pair_retired keep exact note header & body intact across worked_error and principle_with_boundary; superseding revision does not inherit old trials", () => {
    const w = makeWs("headers-and-principle");
    const c = makeCaps(w);

    const ruleRes = c.userTurn.recordUserDecision({
      eventId: "r-int-1",
      claimKey: "rule:cache-base",
      summary: "Always include toolchain version in cache key.",
      conditions: "Within this project.",
      tags: ["cache", "toolchain"],
    });
    expect(ruleRes.accepted).toBe(true);

    const weRes = c.userTurn.confirmWorkedError({
      eventId: "we-int-1",
      claimKey: "err:cache-locale",
      summary: "Worked error body: omitted locale from cache key.",
      conditions: "Multi-locale builds.",
      tags: ["cache", "toolchain"],
      workedError: {
        wrongJudgment: "Assumed path alone was unique.",
        rootCause: "Localized assets share paths.",
        checkCriterion: "Verify distinct keys per locale.",
      },
    });
    expect(weRes.accepted).toBe(true);
    const weRev = weRes.revisionId!;

    const prRes = c.userTurn.approvePrinciple({
      eventId: "pr-int-1",
      claimKey: "prin:cache-keying",
      summary: "Principle body: key artifacts by every build input.",
      conditions: "All build pipelines.",
      tags: ["cache", "toolchain"],
      promoteToUserDecided: true,
      principle: {
        clue: "build-cache-key",
        abstraction: "Hash all inputs.",
        carryConditions: "Deterministic builds.",
        failureBoundary: "Dynamic timestamped inputs.",
      },
    });
    expect(prRes.accepted).toBe(true);
    const prRev = prRes.revisionId!;

    const before = runKernelBackedHostTurn({
      workspace: w,
      latest: "How should we build cache toolchain keys?",
      tags: ["cache", "toolchain"],
      turnId: "t-before",
    });
    expect(before.status).toBe("ready");
    const weBefore = before.sent!.find((e) => revOf(headOf(e)) === weRev)!;
    const prBefore = before.sent!.find((e) => revOf(headOf(e)) === prRev)!;
    expect(weBefore).toBeDefined();
    expect(prBefore).toBeDefined();

    // Put worked_error into focus and principle_with_boundary into pair_retired.
    recordFeedback(c, weRev, "locale-class", "i1", "failure");
    recordFeedback(c, prRev, "dynamic-class", "i1", "failure");
    recordFeedback(c, prRev, "dynamic-class", "i2", "failure");

    const after = runKernelBackedHostTurn({
      workspace: w,
      latest: "How should we build cache toolchain keys?",
      tags: ["cache", "toolchain"],
      turnId: "t-after",
    });
    expect(after.status).toBe("ready");

    // Exact note header & body preserved byte-for-byte for both focus and pair_retired (option A).
    const weAfter = after.sent!.find((e) => revOf(headOf(e)) === weRev)!;
    const prAfter = after.sent!.find((e) => revOf(headOf(e)) === prRev)!;
    expect(weAfter).toBe(weBefore);
    expect(prAfter).toBe(prBefore);
    expect(prAfter).toContain("Principle body: key artifacts by every build input.");

    // Order among optional notes: plain rule -> focus worked_error -> pair_retired principle.
    const noteOrder = after.sent!.filter((e) => e.startsWith("[")).map((e) => revOf(headOf(e)));
    expect(noteOrder).toEqual([ruleRes.revisionId!, weRev, prRev]);

    // Superseding a rule/experience with a new revision must NOT inherit trials from the old revision (RC-2).
    const prV2 = c.userTurn.approvePrinciple({
      eventId: "pr-int-2",
      claimKey: "prin:cache-keying",
      summary: "Principle v2: exclude volatile timestamps from cache key.",
      conditions: "All build pipelines.",
      tags: ["cache", "toolchain"],
      promoteToUserDecided: true,
      principle: {
        clue: "build-cache-key",
        abstraction: "Normalize inputs before hashing.",
        carryConditions: "Deterministic builds.",
        failureBoundary: "External network fetches.",
      },
    });
    expect(prV2.accepted).toBe(true);
    expect(prV2.revisionId).not.toBe(prRev);

    const afterV2 = runKernelBackedHostTurn({
      workspace: w,
      latest: "How should we build cache toolchain keys?",
      tags: ["cache", "toolchain"],
      turnId: "t-v2",
    });
    expect(afterV2.status).toBe("ready");
    const markersV2 = stateMarkers(afterV2.sent);
    expect(markersV2.some((m) => m.includes(prV2.revisionId!))).toBe(false);
    expect(markersV2).toEqual([`experience-state rev=${weRev} state=focus classes=locale-class`]);
  });

  test("Gate 7.3: budget sweep with checkpoint + decision-outcome + focus/retired maintains all four invariants and fails closed on mandatory overflow", () => {
    const w = makeWs("budget-sweep");
    const c = makeCaps(w);

    const r = c.userTurn.recordUserDecision({
      eventId: "r-b1",
      claimKey: "rule:cache-budget",
      summary: "Use content hash for build cache.",
      conditions: "Within this project.",
      tags: ["cache", "budget"],
    });
    const exp = c.userTurn.confirmWorkedError({
      eventId: "we-b1",
      claimKey: "err:cache-budget",
      summary: "Forgot locale salt in cache key.",
      conditions: "Within this project.",
      tags: ["cache", "budget"],
      workedError: {
        wrongJudgment: "Skipped locale salt.",
        rootCause: "Cross-locale cache collisions.",
        checkCriterion: "Distinct hashes per locale.",
      },
    });
    expect(r.accepted && exp.accepted).toBe(true);

    // Add checkpoint and refuted decision alongside focus experience.
    expect(
      c.userTurn.updateCheckpoint({
        eventId: "cp-b1",
        action: "upsert",
        expectedCheckpointRevision: 0,
        mode: "authorized_scoped",
        activeScope: "1d-budget",
        gatedTargets: [{ targetId: "T1", state: "active" }],
        waiting: { kind: "active_work", activeCount: 1, summary: "sweep" },
      }).accepted,
    ).toBe(true);
    c.userTurn.recordDecisionPoint({
      eventId: "dp-b1",
      decisionRevisionId: r.revisionId!,
      chosenOption: "content hash",
      alternativesBrief: "mtime",
      assumption: "hash < 5 ms",
      evidenceBasis: "estimate",
    });
    const rc = c.toolExecution.mintExecutionReceipt({
      eventId: "rc-b1",
      command: "bench",
      exitCode: 0,
      outputExcerpt: "hash_ms=30 ms",
    });
    expect(
      c.toolExecution.linkDecisionOutcome({
        eventId: "lo-b1",
        decisionId: "decision-dp-b1",
        evidence: {
          kind: "quantitative_trials",
          trials: [
            {
              trialId: "T1",
              isPrimary: true,
              status: "measured",
              predicted: { value: 4, unit: "ms" },
              measured: { value: 30, unit: "ms", receiptId: rc.receiptId!, excerpt: "hash_ms=30 ms" },
            },
          ],
        },
      }).outcome,
    ).toBe("refuted");

    recordFeedback(c, exp.revisionId!, "cls-a", "i1", "failure");
    recordFeedback(c, exp.revisionId!, "cls-b", "i1", "failure");
    recordFeedback(c, exp.revisionId!, "cls-b", "i2", "failure");

    const full = runKernelBackedHostTurn({
      workspace: w,
      latest: "cache budget?",
      tags: ["cache", "budget"],
      turnId: "sweep-full",
    });
    expect(full.status).toBe("ready");
    const fullBytes = Buffer.byteLength(full.sent!.join("\n"), "utf8");
    let sawDeliveredWithMarkers = false;
    let sawDroppedWithoutMarkers = false;
    let sawCapacityExceeded = false;

    for (let budget = fullBytes; budget >= 30; budget -= 17) {
      const turn = runKernelBackedHostTurn({
        workspace: w,
        latest: "cache budget?",
        tags: ["cache", "budget"],
        turnId: `sweep-${budget}`,
        budgetBytes: budget,
      });
      if (turn.status !== "ready") {
        expect(turn.sent ?? []).toEqual([]);
        if (turn.status === "capacity_exceeded") sawCapacityExceeded = true;
        continue;
      }
      const sent = turn.sent!;
      expect(Buffer.byteLength(sent.join("\n"), "utf8")).toBeLessThanOrEqual(budget);
      const hasExp = sent.some((s) => s.startsWith("[") && revOf(headOf(s)) === exp.revisionId!);
      const expMarkers = stateMarkers(sent);
      if (hasExp) {
        expect(expMarkers).toEqual([
          `experience-state rev=${exp.revisionId!} state=focus classes=cls-a`,
          `experience-state rev=${exp.revisionId!} state=retired classes=cls-b`,
        ]);
        sawDeliveredWithMarkers = true;
      } else {
        expect(expMarkers).toEqual([]);
        sawDroppedWithoutMarkers = true;
      }
    }
    expect(sawDeliveredWithMarkers).toBe(true);
    expect(sawDroppedWithoutMarkers).toBe(true);
    expect(sawCapacityExceeded).toBe(true);
  });

  test("Gate 7.4: disputed trials, open trials, erasure, cross-namespace trials, and direct helper normalization/stability", () => {
    const w = makeWs("dispute-and-erase");
    const c = makeCaps(w);

    const exp = c.userTurn.confirmWorkedError({
      eventId: "we-d1",
      claimKey: "err:dispute-test",
      summary: "Cache dispute canary CANARY-1D-INT.",
      conditions: "Within this project.",
      tags: ["cache", "dispute"],
      workedError: {
        wrongJudgment: "Ignored branch.",
        rootCause: "Shared cache across branches.",
        checkCriterion: "Separate keys per branch.",
      },
    });
    expect(exp.accepted).toBe(true);
    const expRev = exp.revisionId!;

    // Open unsettled trial -> no marker.
    const openOnly = c.toolExecution.openExperienceTrial({
      eventId: "tr-open-only",
      experienceRevisionId: expRev,
      problemClassId: "open-cls",
      problemInstanceId: "i0",
      prediction: "p",
    });
    expect(openOnly.accepted).toBe(true);
    expect(
      stateMarkers(
        runKernelBackedHostTurn({ workspace: w, latest: "cache dispute?", tags: ["cache", "dispute"], turnId: "d0" })
          .sent,
      ),
    ).toEqual([]);

    // Failed trial -> focus marker appears.
    const failTrialId = recordFeedback(c, expRev, "dispute-cls", "i1", "failure");
    expect(
      stateMarkers(
        runKernelBackedHostTurn({ workspace: w, latest: "cache dispute?", tags: ["cache", "dispute"], turnId: "d1" })
          .sent,
      ),
    ).toEqual([`experience-state rev=${expRev} state=focus classes=dispute-cls`]);

    // Contradictory feedback marks trial disputed -> focus marker disappears.
    const contra = c.userTurn.recordTrialFeedback({
      eventId: "fb-contra",
      trialId: failTrialId,
      result: "success",
      keyPoints: "actually worked",
    });
    expect(contra.accepted).toBe(true);
    expect(contra.disputed).toBe(true);
    expect(
      stateMarkers(
        runKernelBackedHostTurn({ workspace: w, latest: "cache dispute?", tags: ["cache", "dispute"], turnId: "d2" })
          .sent,
      ),
    ).toEqual([]);

    // Re-enter focus, then erase revision -> marker and canary body both vanish.
    recordFeedback(c, expRev, "erase-cls", "i2", "failure");
    expect(
      stateMarkers(
        runKernelBackedHostTurn({ workspace: w, latest: "cache dispute?", tags: ["cache", "dispute"], turnId: "d3" })
          .sent,
      ),
    ).toEqual([`experience-state rev=${expRev} state=focus classes=erase-cls`]);

    const h = openWorkspaceKernel(w, { requireExistingGrant: true });
    try {
      // Cross-namespace check on listExperienceCautionsFromSidecar before erasure.
      const sidecar = loadM2Sidecar(w);
      expect(
        listExperienceCautionsFromSidecar(sidecar, h.repo, "other-namespace", [expRev, expRev], Date.now()),
      ).toEqual([]);
      expect(
        listExperienceCautionsFromSidecar(sidecar, h.repo, h.projectNamespace, [expRev, expRev], Date.now()).length,
      ).toBe(1);

      expect(
        h.repo.eraseRevision({
          revisionId: expRev,
          projectNamespace: h.projectNamespace,
          erasureMarker: "int-erase",
          nowMs: Date.now(),
        }).erased,
      ).toBe(true);
    } finally {
      h.close();
    }

    const afterErase = runKernelBackedHostTurn({
      workspace: w,
      latest: "cache dispute?",
      tags: ["cache", "dispute"],
      turnId: "d4",
    });
    expect(stateMarkers(afterErase.sent)).toEqual([]);
    expect(JSON.stringify(afterErase.sent)).not.toContain("CANARY-1D-INT");

    // Direct helper checks: renderExperienceStateLines code-unit order + URI encoding + empty filtering.
    const unsortedCautions: ExperienceCaution[] = [
      {
        revisionId: "rev-z",
        focusClasses: [" a ", "a", "", "   ", "B=1,2\n3"],
        retiredClasses: [],
        rank: 1,
      },
      {
        revisionId: "rev-B",
        focusClasses: [],
        retiredClasses: ["z", "A"],
        rank: 2,
      },
    ];
    expect(renderExperienceStateLines(unsortedCautions)).toEqual([
      "experience-state rev=rev-B state=retired classes=A,z",
      "experience-state rev=rev-z state=focus classes=B%3D1%2C2%0A3,a",
    ]);

    // Direct helper check: demoteCautionedOptionalNotes stability within each rank & mandatory immobility.
    const mkNote = (rev: string, mandatory = false) =>
      ({ text: rev, meta: { kind: "note", revisionId: rev, mandatory } }) as any;
    const entries = [
      mkNote("m-ret", true),
      mkNote("r1"),
      mkNote("f1"),
      mkNote("p1"),
      mkNote("r2"),
      mkNote("f2"),
      mkNote("p2"),
    ];
    const demoted = demoteCautionedOptionalNotes(
      entries,
      new Map([
        ["m-ret", 2],
        ["r1", 2],
        ["r2", 2],
        ["f1", 1],
        ["f2", 1],
      ]),
    );
    expect(demoted.map((e: any) => e.text)).toEqual(["m-ret", "p1", "p2", "f1", "f2", "r1", "r2"]);
  });
});
