import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  runReopeningPairedComparison,
  type ReopeningArmId,
} from "../../src/learning-scientist/evaluation/paired-runner.ts";
import {
  openWorkspaceKernel,
  runLearningSolve,
} from "../../src/learning-scientist/host/learning-session.ts";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import {
  dispatchManagementWebRequest,
  getManagementStoragePath,
} from "../../src/learning-scientist/management/web-server.ts";
import { openSqliteDatabase } from "../../src/learning-scientist/store/sqlite-compat.ts";

const PRODUCT_CLI = resolve(import.meta.dir, "../../src/learning-scientist/host/product-cli.mjs");

function runCli(
  workspace: string,
  kind: string,
  input: Record<string, unknown>,
): Record<string, unknown> {
  const out = execFileSync(process.execPath, [PRODUCT_CLI], {
    cwd: workspace,
    input: JSON.stringify({ version: 1, kind, input: { workspace, ...input } }),
    encoding: "utf8",
    timeout: 10_000,
  });
  return JSON.parse(out).observation as Record<string, unknown>;
}

describe("r8 independent review regressions (bracketed reader header parsing, single-turn detail-read cache, unrelated-object & prediction-only & aborted-trial exclusion, temporal before/until polarity inversion, negated reconciliation preservation, clause-scoped pending & numeric-mismatch chapter gating, legacy r6 pending-chapter reopen downgrade, arm-order-invariant shared-executor comparability, serialized 3-tuple action key isolation, and ambiguous legacy write 409 disambiguation)", () => {
  test("bracketed readerId (calibration[bot]) reopens index-only notes with exact manifest & fetches, and multi-pattern questions read detail once per revision", () => {
    // 1. Reader name containing brackets ("calibration[bot]") must not truncate [status=...|rev=...|...] header.
    const ws = mkdtempSync(join(tmpdir(), "ls-r8-host-bracket-"));
    try {
      const noteId = (
        runCli(ws, "learning.capture", {
          messages: [
            {
              eventId: "m1",
              role: "user",
              text: "This spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.",
            },
          ],
        })["settledRevisionIds"] as string[]
      )[0]!;

      for (const [i, role] of (["transfer", "transfer", "refuse-shortcut"] as const).entries()) {
        const val = 30 + i * 3;
        const exec = runCli(ws, "learning.record_execution", {
          eventId: `cal-exec-${i}`,
          command: `check --run cal-${i}`,
          exitCode: 0,
          outputExcerpt: `total=${val} pulse`,
        });
        runCli(ws, "learning.record_variant", {
          readerId: "calibration[bot]",
          noteId,
          role,
          eventId: `cal-ev-${i}`,
          lineage: `cal-lin-${i}`,
          assisted: false,
          firstAttemptPassed: true,
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-cal-${i}`,
                isPrimary: true,
                status: "measured",
                predicted: { value: val, unit: "pulse" },
                measured: {
                  value: val,
                  unit: "pulse",
                  receiptId: exec["receiptId"],
                  excerpt: `total=${val} pulse`,
                },
              },
            ],
          },
          grading: { graderId: "independent-grader", attemptRef: `att-cal-${i}`, passed: true },
        });
      }

      const solved = runCli(ws, "learning.solve", {
        readerId: "calibration[bot]",
        question: "How many pulses are in 4 cycles?",
      });
      expect(solved["answer"]).toBe(12);
      const fetches = solved["fetches"] as { revisionId: string; bytes: number }[];
      expect(fetches.map((f) => f.revisionId)).toEqual([noteId]);
      expect(fetches[0]!.bytes).toBeGreaterThan(0);

      const h = openWorkspaceKernel(ws, { requireExistingGrant: true });
      try {
        const dlv = h.repo
          .listDeliveryReceipts(h.coords)
          .find((r) => r.deliveryId === solved["deliveryId"]);
        expect(dlv?.manifest.revisionIds).toEqual([noteId]);
      } finally {
        h.close();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }

    // 2. Question matching both linear-rate and shortest-window patterns performs only ONE real detail read per revision
    //    and reports exact 1:1 bytes in fetches (even when abstaining).
    const ws2 = mkdtempSync(join(tmpdir(), "ls-r8-host-cache-"));
    try {
      const noteId = (
        runCli(ws2, "learning.capture", {
          messages: [
            {
              eventId: "w1",
              role: "user",
              text: "This spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.",
            },
          ],
        })["settledRevisionIds"] as string[]
      )[0]!;
      for (const [i, role] of (["transfer", "transfer", "refuse-shortcut"] as const).entries()) {
        const val = 30 + i * 3;
        const exec = runCli(ws2, "learning.record_execution", {
          eventId: `win-exec-${i}`,
          command: `check --run win-${i}`,
          exitCode: 0,
          outputExcerpt: `total=${val} pulse`,
        });
        runCli(ws2, "learning.record_variant", {
          readerId: "window-bot",
          noteId,
          role,
          eventId: `win-ev-${i}`,
          lineage: `win-lin-${i}`,
          assisted: false,
          firstAttemptPassed: true,
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-win-${i}`,
                isPrimary: true,
                status: "measured",
                predicted: { value: val, unit: "pulse" },
                measured: {
                  value: val,
                  unit: "pulse",
                  receiptId: exec["receiptId"],
                  excerpt: `total=${val} pulse`,
                },
              },
            ],
          },
          grading: { graderId: "independent-grader", attemptRef: `att-win-${i}`, passed: true },
        });
      }

      const actualReads: { revisionId: string; bytes: number }[] = [];
      const origInspect = ScientistKernel.prototype.inspect;
      ScientistKernel.prototype.inspect = function patchedInspect(request) {
        const res = origInspect.call(this, request);
        if (res.status === "ok" && res.level === "detail") {
          actualReads.push({
            revisionId: res.revisionId,
            bytes: Buffer.byteLength(res.text, "utf8"),
          });
        }
        return res;
      };
      try {
        const solved = runLearningSolve({
          workspace: ws2,
          readerId: "window-bot",
          question:
            "How many pulses are in the shortest contiguous window of [2, -1, 2] reaching target 3 across 1 window?",
        });
        expect(solved.answer).toBeNull();
        expect(actualReads.length).toBe(1);
        expect(solved.fetches.map(({ revisionId, bytes }) => ({ revisionId, bytes }))).toEqual(
          actualReads,
        );
      } finally {
        ScientistKernel.prototype.inspect = origInspect;
      }
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }
  });

  test("excludes unrelated objects, prediction-only trials, and aborted trials from witnesses; distinguishes temporal before/until polarity and negated reconciliations", () => {
    const base =
      "Only with quiet mode enabled, this spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.";
    const ask = (cond = "is enabled") =>
      `How many pulses are in 4 cycles when quiet mode ${cond}?`;

    // 1. Unrelated test on another spindle does NOT contradict this spindle.
    const ws1 = mkdtempSync(join(tmpdir(), "ls-r8-l-other-"));
    try {
      runCli(ws1, "learning.capture", {
        messages: [
          {
            eventId: "u1",
            lineage: "bench-a",
            role: "user",
            text: `${base} In an unrelated test on another spindle with quiet mode enabled, 2 cycles produced 8 pulses.`,
          },
        ],
      });
      expect(runCli(ws1, "learning.solve", { question: ask() })["answer"]).toBe(12);
    } finally {
      rmSync(ws1, { recursive: true, force: true });
    }

    // 2. Prediction-only trial T7 does NOT produce a witnessed check.
    const ws2 = mkdtempSync(join(tmpdir(), "ls-r8-l-pred-"));
    try {
      runCli(ws2, "learning.capture", {
        messages: [
          {
            eventId: "p1",
            lineage: "bench-a",
            role: "user",
            text: "Only with quiet mode enabled, this spindle has 3 pulses per cycle. In trial T7 we scheduled 2 cycles. Trial T7 was expected to produce 6 pulses.",
          },
        ],
      });
      const res = runCli(ws2, "learning.solve", { question: ask() });
      const witnesses = (res["sent"] as string[]).flatMap((s) =>
        s.split("\n").filter((l) => l.startsWith("Witnessed check:")),
      );
      expect(witnesses).toEqual([]);
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }

    // 3. Aborted/discarded trial T7 between input and output does NOT produce a witnessed check.
    const ws3 = mkdtempSync(join(tmpdir(), "ls-r8-l-abort-"));
    try {
      runCli(ws3, "learning.capture", {
        messages: [
          {
            eventId: "ab1",
            lineage: "bench-a",
            role: "user",
            text: "Only with quiet mode enabled, this spindle has 3 pulses per cycle. In trial T7 we ran 2 cycles. Trial T7 was aborted and discarded midway. The stale pulse counter for trial T7 read 6 pulses.",
          },
        ],
      });
      const res = runCli(ws3, "learning.solve", { question: ask() });
      const witnesses = (res["sent"] as string[]).flatMap((s) =>
        s.split("\n").filter((l) => l.startsWith("Witnessed check:")),
      );
      expect(witnesses).toEqual([]);
    } finally {
      rmSync(ws3, { recursive: true, force: true });
    }

    // 4. Temporal polarity inversion: "immediately before quiet mode is disabled" means quiet mode is STILL ENABLED!
    const ws4 = mkdtempSync(join(tmpdir(), "ls-r8-l-temporal-"));
    try {
      runCli(ws4, "learning.capture", {
        messages: [
          {
            eventId: "dis1",
            lineage: "bench-a",
            role: "user",
            text: "Only when quiet mode is disabled, this spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.",
          },
        ],
      });
      expect(
        runCli(ws4, "learning.solve", {
          question: "How many pulses are in 4 cycles immediately before quiet mode is disabled?",
        })["answer"],
      ).toBeNull();
      expect(
        runCli(ws4, "learning.solve", {
          question: "How many pulses are in 4 cycles before quiet mode is enabled?",
        })["answer"],
      ).toBe(12);
    } finally {
      rmSync(ws4, { recursive: true, force: true });
    }

    // 5. Negated reconciliation ("have not been reconciled") must NOT resolve an active conflict!
    const ws5 = mkdtempSync(join(tmpdir(), "ls-r8-l-negrec-"));
    try {
      runCli(ws5, "learning.capture", {
        messages: [{ eventId: "a1", lineage: "bench-a", role: "user", text: base }],
      });
      runCli(ws5, "learning.capture", {
        messages: [
          {
            eventId: "b1",
            lineage: "bench-b",
            role: "user",
            text: "Only with quiet mode enabled, this spindle has 4 pulses per cycle. The measured total for 2 cycles was 8 pulses.",
          },
        ],
      });
      runCli(ws5, "learning.capture", {
        messages: [
          {
            eventId: "c1",
            lineage: "bench-c",
            role: "user",
            text: "The conflicting readings have not been reconciled. Only with quiet mode enabled, this spindle has 5 pulses per cycle. The measured total for 2 cycles was 10 pulses.",
          },
        ],
      });
      expect(runCli(ws5, "learning.solve", { question: ask() })["answer"]).toBeNull();
    } finally {
      rmSync(ws5, { recursive: true, force: true });
    }
  });

  test("variant chapter promotion allows separate pending follow-up tests, rejects predicted-vs-measured numeric mismatches, and downgrades legacy r6 pending chapters on reopen", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r8-chapter-"));
    try {
      const noteId = (
        runCli(ws, "learning.capture", {
          messages: [
            {
              eventId: "base",
              role: "user",
              text: "This spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.",
            },
          ],
        })["settledRevisionIds"] as string[]
      )[0]!;

      // 1. Matching variant + separate follow-up endurance/thermal test pending -> publishes supported_in_context chapter!
      const sepExec = runCli(ws, "learning.record_execution", {
        eventId: "sep-exec",
        command: "check --run sep",
        exitCode: 0,
        outputExcerpt: "total=30 pulse",
      });
      const sepPending = runCli(ws, "learning.record_variant", {
        noteId,
        readerId: "ch-reader",
        role: "transfer",
        eventId: "sep-ev",
        lineage: "sep-lin",
        assisted: false,
        firstAttemptPassed: true,
        evidence: {
          kind: "quantitative_trials",
          trials: [
            {
              trialId: "T-sep",
              isPrimary: true,
              status: "measured",
              predicted: { value: 30, unit: "pulse" },
              measured: {
                value: 30,
                unit: "pulse",
                receiptId: sepExec["receiptId"],
                excerpt: "total=30 pulse",
              },
            },
            { trialId: "F-endurance", isPrimary: false, status: "pending" },
          ],
        },
        changedCondition: "Long run",
        variantPremise: "Ten cycles",
        variantMethod: "Use 3 pulses per cycle.",
        variantOutcome:
          "Predicted 30 pulses in 10 cycles and measured 30 pulses. A separate 24-hour endurance test is pending.",
      });
      expect(typeof sepPending["chapterRevisionId"]).toBe("string");
      expect(sepPending["refuted"]).toBe(false);

      // 2. Matching variant + separate warm-up sentence with different count -> still publishes supported_in_context!
      const warmupExec = runCli(ws, "learning.record_execution", {
        eventId: "warmup-exec",
        command: "check --run warmup",
        exitCode: 0,
        outputExcerpt: "total=30 pulse",
      });
      const sepWarmup = runCli(ws, "learning.record_variant", {
        noteId,
        readerId: "ch-reader",
        role: "transfer",
        eventId: "warmup-ev",
        lineage: "warmup-lin",
        assisted: false,
        firstAttemptPassed: true,
        evidence: {
          kind: "quantitative_trials",
          trials: [
            {
              trialId: "T-warmup",
              isPrimary: true,
              status: "measured",
              predicted: { value: 30, unit: "pulse" },
              measured: {
                value: 30,
                unit: "pulse",
                receiptId: warmupExec["receiptId"],
                excerpt: "total=30 pulse",
              },
            },
          ],
        },
        changedCondition: "Ten cycles after warm-up",
        variantPremise: "Ten cycles",
        variantMethod: "Use 3 pulses per cycle.",
        variantOutcome:
          "Predicted 30 pulses in 10 cycles and measured 30 pulses. A separate warm-up check measured 6 pulses in 2 cycles.",
      });
      expect(typeof sepWarmup["chapterRevisionId"]).toBe("string");
      expect(sepWarmup["refuted"]).toBe(false);

      // 3. Numeric predicted-vs-measured mismatch ("Predicted 30 ... measured 27") -> refuted, NOT supported_in_context!
      const mismatch = runCli(ws, "learning.record_variant", {
        noteId,
        readerId: "ch-reader",
        role: "transfer",
        eventId: "mis-ev",
        lineage: "mis-lin",
        assisted: false,
        firstAttemptPassed: true,
        changedCondition: "Ten cycles under load",
        variantPremise: "Ten cycles under load",
        variantMethod: "Use 3 pulses per cycle.",
        variantOutcome: "Predicted 30 pulses in 10 cycles and measured 27 pulses.",
      });
      expect(mismatch["refuted"]).toBe(true);
      const pkt = runCli(ws, "host", {
        latest: "Check all long run chapters.",
        tags: ["pulse", "cycle"],
        budgetBytes: 16_000,
      });
      const sepSeg = (pkt["sent"] as string[]).find(
        (s) => s.startsWith("[status=") && s.includes(`rev=${sepPending["chapterRevisionId"]}`),
      );
      expect(sepSeg).toContain("validity=supported_in_context");
      if (typeof mismatch["chapterRevisionId"] === "string") {
        const misSeg = (pkt["sent"] as string[]).find(
          (s) => s.startsWith("[status=") && s.includes(`rev=${mismatch["chapterRevisionId"]}`),
        );
        expect(misSeg).not.toContain("validity=supported_in_context");
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }

    // 4. Legacy sealed r6 workspace with a persisted supported_in_context chapter whose Outcome is pending:
    //    reopen must keep the original reminder out of index_only AND downgrade the chapter's rendered validity!
    const wsLegacy = mkdtempSync(join(tmpdir(), "ls-r8-legacy-r6-"));
    try {
      const noteId = (
        runCli(wsLegacy, "learning.capture", {
          messages: [
            {
              eventId: "base",
              role: "user",
              text: "This spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.",
            },
          ],
        })["settledRevisionIds"] as string[]
      )[0]!;

      const makeLegExec = (id: string, val: number) => {
        const exec = runCli(wsLegacy, "learning.record_execution", {
          eventId: `leg-exec-${id}`,
          command: `check --run ${id}`,
          exitCode: 0,
          outputExcerpt: `total=${val} pulse`,
        });
        return {
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-${id}`,
                isPrimary: true,
                status: "measured",
                predicted: { value: val, unit: "pulse" },
                measured: {
                  value: val,
                  unit: "pulse",
                  receiptId: exec["receiptId"],
                  excerpt: `total=${val} pulse`,
                },
              },
            ],
          },
          grading: { graderId: "independent-grader", attemptRef: `att-${id}`, passed: true },
        };
      };

      const ch1 = runCli(wsLegacy, "learning.record_variant", {
        noteId,
        readerId: "r6-reader",
        role: "transfer",
        eventId: "r6-ev-1",
        lineage: "r6-lin-1",
        assisted: false,
        firstAttemptPassed: true,
        ...makeLegExec("1", 18),
        changedCondition: "Six cycles",
        variantPremise: "Six cycles",
        variantMethod: "Use 3 pulses per cycle.",
        variantOutcome: "Predicted 18 pulses and measured 18 pulses.",
      });
      const chPendingId = ch1["chapterRevisionId"] as string;
      expect(typeof chPendingId).toBe("string");

      runCli(wsLegacy, "learning.record_variant", {
        noteId,
        readerId: "r6-reader",
        role: "transfer",
        eventId: "r6-ev-2",
        lineage: "r6-lin-2",
        assisted: false,
        firstAttemptPassed: true,
        ...makeLegExec("2", 24),
        changedCondition: "Eight cycles",
        variantPremise: "Eight cycles",
        variantMethod: "Use 3 pulses per cycle.",
        variantOutcome: "Predicted 24 pulses and measured 24 pulses.",
      });
      runCli(wsLegacy, "learning.record_variant", {
        noteId,
        readerId: "r6-reader",
        role: "refuse-shortcut",
        eventId: "r6-ev-3",
        lineage: "r6-lin-3",
        assisted: false,
        firstAttemptPassed: true,
        ...makeLegExec("3", 20),
        changedCondition: "Different spindle",
        variantPremise: "Unverified spindle",
        variantMethod: "Abstain without measurement.",
        variantOutcome: "Refused shortcut and observed no leak.",
      });

      // Mutate persisted SQLite chapter ch1 + sidecar to match what sealed r6 actually wrote for a pending variant.
      const db = openSqliteDatabase(join(wsLegacy, ".learning-scientist", "notebook.sqlite"));
      try {
        const row = db
          .query("SELECT effective_content_json FROM note_revisions WHERE revision_id = ?")
          .get(chPendingId) as { effective_content_json: string };
        const eff = JSON.parse(row.effective_content_json) as { detail: string };
        const updatedDetail = eff.detail.replace(
          /^Outcome:.*$/m,
          "Outcome: Prediction recorded: 18 pulses. Measurement pending; the run has not taken place.",
        );
        expect(updatedDetail).not.toBe(eff.detail);
        eff.detail = updatedDetail;
        db.query("UPDATE note_revisions SET effective_content_json = ? WHERE revision_id = ?").run(
          JSON.stringify(eff),
          chPendingId,
        );
      } finally {
        db.close();
      }
      const sidecarPath = join(wsLegacy, ".learning-scientist", "m2-state.json");
      const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8")) as {
        calibrationProbes: Record<string, unknown>[];
      };
      for (const probe of sidecar.calibrationProbes) {
        delete probe["variantOutcome"];
      }
      writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2));

      // Reopen on r8: original note MUST NOT retire to index_only, and pending chapter MUST NOT render supported_in_context!
      const reopened = runCli(wsLegacy, "learning.solve", {
        readerId: "r6-reader",
        question: "How many pulses are in 4 cycles?",
      });
      expect(reopened["answer"]).toBe(12);
      const noteSeg = (reopened["sent"] as string[]).find(
        (s) => s.startsWith("[status=") && s.includes(`rev=${noteId}`),
      );
      expect(noteSeg).toBeDefined();
      expect(noteSeg!.startsWith("[status=index_only")).toBe(false);

      const hostPkt = runCli(wsLegacy, "host", {
        latest: "Show the six-cycle chapter.",
        tags: ["pulse", "cycle"],
        budgetBytes: 16_000,
      });
      const pendingChSeg = (hostPkt["sent"] as string[]).find(
        (s) => s.startsWith("[status=") && s.includes(`rev=${chPendingId}`),
      );
      expect(pendingChSeg).toBeDefined();
      expect(pendingChSeg).not.toContain("validity=supported_in_context");
    } finally {
      rmSync(wsLegacy, { recursive: true, force: true });
    }
  });

  test("paired reopening stays arm-order invariant for shared callbacks (including failed executionId and hybrid prerecorded fallback) and isolates serialized 3-tuple action keys", () => {
    const firstRig = {
      revision: "Q17",
      question: "The right is higher. Is it device bias or port bias?",
      probeBudget: 2,
    };
    const secondRig = {
      revision: "Q24",
      question: "The left is higher. Does the bias follow the probe or the station?",
      probeBudget: 2,
    };
    const note = "Exchanging probes distinguishes instrument bias from station effects.";
    const orders: readonly (readonly ReopeningArmId[])[] = [
      ["forwardOnly", "topicBased", "relationBased"],
      ["relationBased", "topicBased", "forwardOnly"],
    ];

    // 1. Pure callback where Q17 always returns "right" and Q24 always returns "unknown" -> SAME comparability & scores in both arm orders!
    const pureRuns = orders.map((armOrder) =>
      runReopeningPairedComparison({
        openBlockers: [firstRig, secondRig],
        arrivals: [
          {
            source: { revision: "sheet-1", text: note },
            expectedBlocker: firstRig.revision,
            expectedExperiment: "exchange",
            expectedIfProbe: "left",
            expectedIfStation: "right",
          },
        ],
        armOrder,
        executeProbe: (req) =>
          req.blocker.revision === "Q17"
            ? { observedSide: "right", executionId: "Q17#1" }
            : { observedSide: "unknown" },
      }),
    );
    expect(pureRuns[0]!.comparability.comparable).toBe(pureRuns[1]!.comparability.comparable);
    expect(pureRuns[0]!.comparability.status).toBe(pureRuns[1]!.comparability.status);
    expect(pureRuns[0]!.relationBased.witnessedProgress).toBe(
      pureRuns[1]!.relationBased.witnessedProgress,
    );
    expect(pureRuns[0]!.topicBased.witnessedProgress).toBe(
      pureRuns[1]!.topicBased.witnessedProgress,
    );

    // 2. Single-sample callback returning an attempt executionId on unknown -> STILL incomparable in both orders!
    for (const armOrder of orders) {
      let available = true;
      const run = runReopeningPairedComparison({
        openBlockers: [firstRig, secondRig],
        arrivals: [
          {
            source: { revision: "sheet-1", text: note },
            expectedBlocker: firstRig.revision,
            expectedExperiment: "exchange",
            expectedIfProbe: "left",
            expectedIfStation: "right",
          },
        ],
        armOrder,
        executeProbe: (req) => {
          if (!available) {
            return { observedSide: "unknown", executionId: `empty-at-${req.blocker.revision}` };
          }
          available = false;
          return {
            observedSide: req.blocker.revision === "Q17" ? "right" : "left",
            executionId: `${req.blocker.revision}#1`,
          };
        },
      });
      expect(run.comparability.comparable).toBe(false);
      expect(run.comparability.status).toBe("incomparable_shared_executor");
      expect(run.relationBased.witnessedProgress).toBe(0);
      expect(run.topicBased.witnessedProgress).toBe(0);
    }

    // 3. Hybrid prerecorded table (sheet-1) + shared single-sample fallback (sheet-2) -> isolatedByArm: false & incomparable in BOTH orders!
    for (const armOrder of orders) {
      let available = true;
      const run = runReopeningPairedComparison({
        openBlockers: [firstRig, secondRig],
        arrivals: [
          {
            source: { revision: "sheet-1", text: note },
            expectedBlocker: firstRig.revision,
            expectedExperiment: "exchange",
            expectedIfProbe: "left",
            expectedIfStation: "right",
          },
          {
            source: { revision: "sheet-2", text: note },
            expectedBlocker: firstRig.revision,
            expectedExperiment: "exchange",
            expectedIfProbe: "left",
            expectedIfStation: "right",
          },
        ],
        armOrder,
        probeObservations: [
          {
            blocker: "Q17",
            experiment: "exchange",
            source: "sheet-1",
            result: { observedSide: "right", executionId: "pre-Q17" },
          },
          {
            blocker: "Q24",
            experiment: "exchange",
            source: "sheet-1",
            result: { observedSide: "left", executionId: "pre-Q24" },
          },
        ],
        executeProbe: (req) => {
          if (!available) return { observedSide: "unknown" };
          available = false;
          return {
            observedSide: req.blocker.revision === "Q17" ? "right" : "left",
            executionId: `live-${req.blocker.revision}`,
          };
        },
      });
      expect(run.comparability.isolatedByArm).toBe(false);
      expect(run.comparability.comparable).toBe(false);
      expect(run.comparability.status).toBe("incomparable_shared_executor");
      // Per r9-methods/4: independently prerecorded sheet-1 witness (Q17 -> 1 for relationBased) is
      // preserved, while the later contested shared fallback on sheet-2 contributes 0 in BOTH orders!
      expect(run.relationBased.witnessedProgress).toBe(1);
      expect(run.topicBased.witnessedProgress).toBe(0);
    }

    // 4. Serialized JSON 3-tuple action key in probeObservationsByAction cannot become a different rig's blocker default!
    const tupleBlockerId = JSON.stringify(["Q17", "exchange", "sheet-1"]);
    const tupleRig = {
      revision: tupleBlockerId,
      question: "The left is higher. Does the bias follow the probe or the station?",
      probeBudget: 2,
    };
    const tupleRun = runReopeningPairedComparison({
      openBlockers: [firstRig, tupleRig],
      arrivals: [
        {
          source: { revision: "sheet-1", text: note },
          expectedBlocker: firstRig.revision,
          expectedExperiment: "exchange",
          expectedIfProbe: "left",
          expectedIfStation: "right",
        },
      ],
      probeObservationsByAction: {
        [tupleBlockerId]: { observedSide: "right", executionId: "trial-Q17-only" },
      },
    });
    expect(tupleRun.relationBased.executionReceipts[0]?.executionId).toBe("trial-Q17-only");
    expect(tupleRun.relationBased.witnessedProgress).toBe(1);
    expect(tupleRun.topicBased.executionReceipts[0]?.executionId).toBeNull();
    expect(tupleRun.topicBased.executionReceipts[0]?.acceptedResult).toBe("unknown");
    expect(tupleRun.topicBased.witnessedProgress).toBe(0);
  });

  test("ambiguous legacy colliding r1 returns 409 on both revert and erase while keeping both originals intact, and succeeds with explicit source", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r8-store-"));
    try {
      const first = runCli(ws, "learning.artifact_capture", {
        eventId: "sample-A",
        task: "bench-A",
        object: "bench/meter.json",
        version: "v1",
        contentIdentity: "sha256:a",
        statement: "Meter specification sets 7 ticks per frame.",
      });
      expect(first["accepted"]).toBe(true);

      const storagePath = getManagementStoragePath(ws);
      const web = (method: string, path: string, action?: Record<string, unknown>) => {
        const res = dispatchManagementWebRequest(storagePath, {
          method,
          path,
          ...(action ? { body: JSON.stringify({ action }) } : {}),
        });
        return { status: res.status, ...JSON.parse(res.body) };
      };

      // Put "r1" into notebook.sqlite via management revert, then write a colliding manual "r1" into management.json.
      expect(
        web("POST", "/api/action", {
          kind: "revert",
          target: first["revisionId"] as string,
          newRevision: "r1",
        }).status,
      ).toBe(200);
      writeFileSync(
        storagePath,
        JSON.stringify({
          schemaVersion: 1,
          revisions: [{ id: "r1", value: "Legacy manual note." }],
          historyIds: ["r1"],
          activeId: "r1",
          pinned: false,
          paused: false,
          ordinaryCaptures: 1,
          coChangeReceipts: [],
        }),
      );

      // Ambiguous revert without source -> 409, both copies preserved!
      const ambRevert = web("POST", "/api/action", { kind: "revert", target: "r1" });
      expect(ambRevert.status).toBe(409);
      expect(ambRevert.reason).toBe("ambiguous_revision_id_across_sources");
      expect(ambRevert.candidates.length).toBe(2);

      // Ambiguous erase without source -> 409, both copies and active still intact!
      const ambErase = web("POST", "/api/action", { kind: "erase", target: "r1" });
      expect(ambErase.status).toBe(409);
      expect(ambErase.reason).toBe("ambiguous_revision_id_across_sources");
      expect(ambErase.candidates.length).toBe(2);

      expect(web("GET", "/api/inspect?id=r1&source=management").status).toBe(200);
      expect(web("GET", "/api/inspect?id=r1&source=notebook_sqlite").status).toBe(200);
      expect(web("GET", "/api/snapshot").snapshot.active.id).toBe("r1");

      // Explicit source erase removes ONLY the targeted manual copy and leaves notebook_sqlite copy intact!
      const explicitErase = web("POST", "/api/action", {
        kind: "erase",
        target: "r1",
        source: "management",
      });
      expect(explicitErase.status).toBe(200);
      expect(web("GET", "/api/inspect?id=r1&source=management").status).toBe(404);
      expect(web("GET", "/api/inspect?id=r1&source=notebook_sqlite").status).toBe(200);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
