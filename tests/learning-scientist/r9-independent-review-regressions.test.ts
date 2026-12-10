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
  runKernelBackedHostTurn,
  runLearningSolve,
} from "../../src/learning-scientist/host/learning-session.ts";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import {
  dispatchManagementWebRequest,
  getManagementStoragePath,
} from "../../src/learning-scientist/management/web-server.ts";
import { openSqliteDatabase } from "../../src/learning-scientist/store/sqlite-compat.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";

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

describe("r9 independent review regressions (structured delivery identity for unbalanced/arbitrary reader names, metadata-only chapter checks skipping unrelated notes, same-spindle second meter, aborted-and-replaced trial preservation, per-quantity predicted vs measured tagging, scoped reconciliation & never-reconciled negation, chronological FIFO interval pairing, coordinated pending primary+separate tests, multiline legacy chapter reopen, per-arrival shared replay vs divergent non-conclusive comparability, and unified post-disambiguation store erase routing)", () => {
  test("reader names with unbalanced brackets or delimiters reopen delivered index via structured identity, and unrelated prompts skip getRevision on unrelated notes", () => {
    for (const readerId of ["测温组 (0, 10] °C", "测温组 [0, 10] °C", "lab (0, 10] | rev=fake"]) {
      const ws = mkdtempSync(join(tmpdir(), "ls-r9-reader-"));
      try {
        const noteId = (
          runCli(ws, "learning.capture", {
            messages: [
              {
                eventId: "spindle-bench",
                role: "user",
                text: "This spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.",
              },
            ],
          })["settledRevisionIds"] as string[]
        )[0]!;

        for (const [i, role] of (["transfer", "transfer", "refuse-shortcut"] as const).entries()) {
          const val = 30 + i * 3;
          const exec = runCli(ws, "learning.record_execution", {
            eventId: `exec-${i}`,
            command: `check --run ${i}`,
            exitCode: 0,
            outputExcerpt: `total=${val} pulse`,
          });
          runCli(ws, "learning.record_variant", {
            readerId,
            noteId,
            role,
            eventId: `ev-${i}`,
            lineage: `lin-${i}`,
            assisted: false,
            firstAttemptPassed: true,
            evidence: {
              kind: "quantitative_trials",
              trials: [
                {
                  trialId: `T-${i}`,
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
            grading: { graderId: "independent-grader", attemptRef: `att-${i}`, passed: true },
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
            workspace: ws,
            readerId,
            question: "How many pulses are in 4 cycles?",
          });
          expect(solved.answer).toBe(12);
          expect(
            solved.sent.some(
              (s) => s.startsWith("[status=index_only") && s.includes(readerId) && s.includes(`rev=${noteId}`),
            ),
          ).toBe(true);
          expect(actualReads.map((r) => r.revisionId)).toEqual([noteId]);
          expect(solved.fetches.map(({ revisionId, bytes }) => ({ revisionId, bytes }))).toEqual(
            actualReads,
          );
          const h = openWorkspaceKernel(ws, { requireExistingGrant: true });
          try {
            const dlv = h.repo
              .listDeliveryReceipts(h.coords)
              .find((r) => r.deliveryId === solved.deliveryId);
            expect(dlv?.manifest.revisionIds).toEqual([noteId]);
          } finally {
            h.close();
          }
        } finally {
          ScientistKernel.prototype.inspect = origInspect;
        }
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    }

    // Unrelated query ("Summarize rainfall.") must load 0 unrelated full note bodies in BOTH host and learning.solve
    // (both with 0 chapters AND even when an unrelated chapter exists in the notebook!).
    const wsClean = mkdtempSync(join(tmpdir(), "ls-r9-nolookup-"));
    try {
      const n1 = (
        runCli(wsClean, "learning.capture", {
          messages: [
            {
              eventId: "spindle-bench",
              role: "user",
              text: "This spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.",
            },
          ],
        })["settledRevisionIds"] as string[]
      )[0]!;
      const n2 = (
        runCli(wsClean, "learning.capture", {
          messages: [
            {
              eventId: "coil-bench",
              role: "user",
              text: "This coil has 5 turns per layer. The measured total for 2 layers was 10 turns.",
            },
          ],
        })["settledRevisionIds"] as string[]
      )[0]!;
      const unrelated = new Set([n1, n2]);

      const checkZeroReads = () => {
        for (const entry of ["host", "solve"] as const) {
          const loaded: string[] = [];
          const origGetRev = SqliteScientistRepository.prototype.getRevision;
          SqliteScientistRepository.prototype.getRevision = function patchedGetRevision(revId) {
            const row = origGetRev.call(this, revId);
            if (row && unrelated.has(revId) && row.effectiveContent.detail) {
              loaded.push(revId);
            }
            return row;
          };
          try {
            const prompt = "Summarize rainfall.";
            const res =
              entry === "host"
                ? runKernelBackedHostTurn({ workspace: wsClean, latest: prompt, tags: ["rainfall"] })
                : runLearningSolve({ workspace: wsClean, question: prompt, readerId: "weather-reader" });
            expect(res.sent).toEqual([prompt]);
            expect(loaded).toEqual([]);
          } finally {
            SqliteScientistRepository.prototype.getRevision = origGetRev;
          }
        }
      };

      // Case A: zero chapters in notebook
      checkZeroReads();

      // Case B: unrelated chapter exists for n1 -> unrelated reader asking rainfall STILL loads 0 unrelated notes!
      const chExec = runCli(wsClean, "learning.record_execution", {
        eventId: "spindle-ch-1-exec",
        command: "check --run ch1",
        exitCode: 0,
        outputExcerpt: "total=30 pulse",
      });
      runCli(wsClean, "learning.record_variant", {
        noteId: n1,
        readerId: "spindle-reader",
        role: "transfer",
        eventId: "spindle-ch-1",
        lineage: "spindle-lin-1",
        assisted: false,
        firstAttemptPassed: true,
        evidence: {
          kind: "quantitative_trials",
          trials: [
            {
              trialId: "T-ch1",
              isPrimary: true,
              status: "measured",
              predicted: { value: 30, unit: "pulse" },
              measured: {
                value: 30,
                unit: "pulse",
                receiptId: chExec["receiptId"],
                excerpt: "total=30 pulse",
              },
            },
          ],
        },
        changedCondition: "Long run",
        variantPremise: "Ten cycles",
        variantMethod: "Multiply by 3.",
        variantOutcome: "For 10 cycles we predicted 30 pulses and measured 30 pulses.",
      });
      checkZeroReads();
    } finally {
      rmSync(wsClean, { recursive: true, force: true });
    }
  });

  test("second meter on same spindle contradicts, aborted-and-replaced trial keeps replacement, measured input + predicted output makes no witness, and reconciliation scopes separate tests and never-reconciled negations", () => {
    const nominal = (n: number) => `Only with quiet mode enabled, this spindle has ${n} pulses per cycle.`;
    const report = (n: number) => `${nominal(n)} The measured total for 2 cycles was ${2 * n} pulses.`;
    const question = "How many pulses are in 4 cycles when quiet mode is enabled?";

    // 1. Second meter on THIS spindle contradicts (null), while another spindle in subject position preserves 12.
    const ws1 = mkdtempSync(join(tmpdir(), "ls-r9-l1-"));
    try {
      runCli(ws1, "learning.capture", {
        messages: [
          {
            eventId: "m1",
            lineage: "bench-m1",
            role: "user",
            text: `${report(3)} Using a second meter on this spindle with quiet mode enabled, we measured 8 pulses over 2 cycles.`,
          },
        ],
      });
      expect(runCli(ws1, "learning.solve", { question })["answer"]).toBeNull();
    } finally {
      rmSync(ws1, { recursive: true, force: true });
    }

    const ws1b = mkdtempSync(join(tmpdir(), "ls-r9-l1b-"));
    try {
      runCli(ws1b, "learning.capture", {
        messages: [
          {
            eventId: "m1b",
            lineage: "bench-m1b",
            role: "user",
            text: `${report(3)} Another spindle with quiet mode enabled produced 8 pulses over 2 cycles.`,
          },
        ],
      });
      expect(runCli(ws1b, "learning.solve", { question })["answer"]).toBe(12);
    } finally {
      rmSync(ws1b, { recursive: true, force: true });
    }

    // 2. Aborting T7 and replacing with T8 keeps T8's measurement!
    const ws2 = mkdtempSync(join(tmpdir(), "ls-r9-l2-"));
    try {
      runCli(ws2, "learning.capture", {
        messages: [
          {
            eventId: "m2",
            lineage: "bench-m2",
            role: "user",
            text: `${report(3)} Trial T7 was aborted and replaced by trial T8. In trial T8 we measured 8 pulses over 2 cycles.`,
          },
        ],
      });
      expect(runCli(ws2, "learning.solve", { question })["answer"]).toBeNull();
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }

    // 3. Measuring input + predicting output generates ZERO witnessed checks!
    const ws3 = mkdtempSync(join(tmpdir(), "ls-r9-l3-"));
    try {
      runCli(ws3, "learning.capture", {
        messages: [
          {
            eventId: "m3",
            lineage: "bench-m3",
            role: "user",
            text: `${nominal(3)} In trial T7 we measured 2 cycles and predicted 6 pulses.`,
          },
        ],
      });
      const res = runCli(ws3, "learning.solve", { question });
      const witnesses = (res["sent"] as string[]).flatMap((s) =>
        s.split("\n").filter((l) => l.startsWith("Witnessed check:")),
      );
      expect(witnesses).toEqual([]);
    } finally {
      rmSync(ws3, { recursive: true, force: true });
    }

    // 4. Structured resolve_dispute settles the target dispute to 20;
    //    saying readings were "never reconciled" (or any text-only reconciliation) preserves the dispute (null)!
    const ws4 = mkdtempSync(join(tmpdir(), "ls-r9-l4-"));
    try {
      runCli(ws4, "learning.capture", { messages: [{ eventId: "a", lineage: "la", role: "user", text: report(3) }] });
      const capB = runCli(ws4, "learning.capture", { messages: [{ eventId: "b", lineage: "lb", role: "user", text: report(4) }] });
      const disputedB = (capB["settledRevisionIds"] as string[])[0]!;
      const resolved = runCli(ws4, "learning.resolve_dispute", {
        eventId: "arb",
        noteId: disputedB,
        rate: 5,
        authority: "authorized_user",
      });
      expect(resolved["resolved"]).toBe(true);
      expect(runCli(ws4, "learning.solve", { question })["answer"]).toBe(20);
    } finally {
      rmSync(ws4, { recursive: true, force: true });
    }

    const ws5 = mkdtempSync(join(tmpdir(), "ls-r9-l5-"));
    try {
      runCli(ws5, "learning.capture", { messages: [{ eventId: "a", lineage: "la", role: "user", text: report(3) }] });
      runCli(ws5, "learning.capture", { messages: [{ eventId: "b", lineage: "lb", role: "user", text: report(4) }] });
      runCli(ws5, "learning.capture", {
        messages: [
          {
            eventId: "ind",
            lineage: "lind",
            role: "user",
            text: `The conflicting readings were never reconciled. ${report(5)}`,
          },
        ],
      });
      expect(runCli(ws5, "learning.solve", { question })["answer"]).toBeNull();
    } finally {
      rmSync(ws5, { recursive: true, force: true });
    }
  });

  test("variant chapter pairing supports two matching intervals, rejects earlier mismatch + later match and primary+separate pending, and downgrades multiline legacy misses on reopen", () => {
    const baseText = "Only with quiet mode enabled, this spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.";
    const question = "How many pulses are in 4 cycles when quiet mode is enabled?";

    const ws = mkdtempSync(join(tmpdir(), "ls-r9-ch-"));
    try {
      const noteId = (
        runCli(ws, "learning.capture", {
          messages: [{ eventId: "base", lineage: "bench-base", role: "user", text: baseText }],
        })["settledRevisionIds"] as string[]
      )[0]!;

      // 1. Two matching receipt-backed intervals -> supported_in_context!
      const twoExec = runCli(ws, "learning.record_execution", {
        eventId: "two-ok-exec",
        command: "check --run two-ok",
        exitCode: 0,
        outputExcerpt: "t1=30 pulse\nt2=60 pulse",
      });
      const twoOk = runCli(ws, "learning.record_variant", {
        noteId,
        readerId: "r-ch",
        role: "transfer",
        eventId: "ev-two-ok",
        lineage: "lin-two-ok",
        assisted: false,
        firstAttemptPassed: true,
        evidence: {
          kind: "quantitative_trials",
          trials: [
            {
              trialId: "T1",
              isPrimary: true,
              status: "measured",
              predicted: { value: 30, unit: "pulse" },
              measured: {
                value: 30,
                unit: "pulse",
                receiptId: twoExec["receiptId"],
                excerpt: "t1=30 pulse",
              },
            },
            {
              trialId: "T2",
              isPrimary: true,
              status: "measured",
              predicted: { value: 60, unit: "pulse" },
              measured: {
                value: 60,
                unit: "pulse",
                receiptId: twoExec["receiptId"],
                excerpt: "t2=60 pulse",
              },
            },
          ],
        },
        changedCondition: "Two intervals",
        variantPremise: "10 and 20 cycles",
        variantMethod: "Multiply by 3.",
        variantOutcome:
          "For 10 cycles we predicted 30 pulses and measured 30 pulses, and for 20 cycles we predicted 60 pulses and measured 60 pulses.",
      });
      expect(typeof twoOk["chapterRevisionId"]).toBe("string");
      expect(twoOk["refuted"]).toBe(false);

      // 2. Earlier mismatch + later matching interval -> refuted, NOT supported_in_context!
      const earlyMiss = runCli(ws, "learning.record_variant", {
        noteId,
        readerId: "r-ch",
        role: "transfer",
        eventId: "ev-early-miss",
        lineage: "lin-early-miss",
        assisted: false,
        firstAttemptPassed: true,
        changedCondition: "Mixed intervals",
        variantPremise: "10 and 20 cycles",
        variantMethod: "Multiply by 3.",
        variantOutcome:
          "For 10 cycles we predicted 30 pulses. The counter measured 27 pulses. For 20 cycles we predicted 60 pulses and measured 60 pulses.",
      });
      expect(earlyMiss["refuted"]).toBe(true);

      // 3. Primary mismatch + separate pending test in the same sentence -> STILL refuted!
      const missAndSep = runCli(ws, "learning.record_variant", {
        noteId,
        readerId: "r-ch",
        role: "transfer",
        eventId: "ev-miss-sep",
        lineage: "lin-miss-sep",
        assisted: false,
        firstAttemptPassed: true,
        changedCondition: "Mismatch plus separate pending",
        variantPremise: "10 cycles",
        variantMethod: "Multiply by 3.",
        variantOutcome:
          "For 10 cycles we predicted 30 pulses and measured 27 pulses and a separate thermal test is pending.",
      });
      expect(missAndSep["refuted"]).toBe(true);

      // 4. Primary measurement pending + separate thermal test pending (both coordinated clauses & coordinated subject) -> unqualified!
      for (const [idx, outcome] of [
        "We predicted 30 pulses. The primary pulse measurement is pending and a separate thermal test is also pending.",
        "We predicted 30 pulses. Both the primary pulse measurement and a separate thermal test are pending.",
      ].entries()) {
        const pend = runCli(ws, "learning.record_variant", {
          noteId,
          readerId: "r-ch",
          role: "transfer",
          eventId: `ev-pend-${idx}`,
          lineage: `lin-pend-${idx}`,
          assisted: false,
          firstAttemptPassed: true,
          changedCondition: `Pending ${idx}`,
          variantPremise: "10 cycles",
          variantMethod: "Multiply by 3.",
          variantOutcome: outcome,
        });
        expect(pend["chapterRevisionId"]).toBeNull();
      }

      const solved = runCli(ws, "learning.solve", { readerId: "r-ch", question, budgetBytes: 64_000 });
      const firstLines = (solved["sent"] as string[]).map((s) => s.split("\n")[0]!);
      expect(
        firstLines.find((l) => l.includes(`rev=${twoOk["chapterRevisionId"]}`)),
      ).toContain("validity=supported_in_context");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }

    // 5. Simulated legacy r7 chapter containing a multiline numeric miss loses qualification on reopen!
    const wsLegacy = mkdtempSync(join(tmpdir(), "ls-r9-legacy-ml-"));
    try {
      const noteId = (
        runCli(wsLegacy, "learning.capture", {
          messages: [{ eventId: "base", lineage: "bench-base", role: "user", text: baseText }],
        })["settledRevisionIds"] as string[]
      )[0]!;
      const makeR7Exec = (id: string, val: number, unit: string) => {
        const exec = runCli(wsLegacy, "learning.record_execution", {
          eventId: `r7-exec-${id}`,
          command: `check --run ${id}`,
          exitCode: 0,
          outputExcerpt: `total=${val} ${unit}`,
        });
        return {
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-${id}`,
                isPrimary: true,
                status: "measured",
                predicted: { value: val, unit },
                measured: {
                  value: val,
                  unit,
                  receiptId: exec["receiptId"],
                  excerpt: `total=${val} ${unit}`,
                },
              },
            ],
          },
          grading: { graderId: "independent-grader", attemptRef: `att-${id}`, passed: true },
        };
      };
      const ch0 = runCli(wsLegacy, "learning.record_variant", {
        noteId,
        readerId: "r7-reader",
        role: "transfer",
        eventId: "ev-0",
        lineage: "lin-0",
        assisted: false,
        firstAttemptPassed: true,
        ...makeR7Exec("0", 30, "pulse"),
        changedCondition: "Long run",
        variantPremise: "10 cycles",
        variantMethod: "Multiply by 3.",
        variantOutcome: "For 10 cycles we predicted 30 pulses and measured 30 pulses.",
      });
      const ch0Id = ch0["chapterRevisionId"] as string;
      runCli(wsLegacy, "learning.record_variant", {
        noteId,
        readerId: "r7-reader",
        role: "transfer",
        eventId: "ev-1",
        lineage: "lin-1",
        assisted: false,
        firstAttemptPassed: true,
        ...makeR7Exec("1", 7, "cycle"),
        changedCondition: "Inverse",
        variantPremise: "21 pulses",
        variantMethod: "Divide by 3.",
        variantOutcome: "Predicted 7 cycles and measured 7 cycles.",
      });
      runCli(wsLegacy, "learning.record_variant", {
        noteId,
        readerId: "r7-reader",
        role: "refuse-shortcut",
        eventId: "ev-2",
        lineage: "lin-2",
        assisted: false,
        firstAttemptPassed: true,
        ...makeR7Exec("2", 20, "pulse"),
        changedCondition: "Disabled mode",
        variantPremise: "Outside quiet mode",
        variantMethod: "Withhold.",
        variantOutcome: "Correctly withheld the enabled-only conversion.",
      });

      // Rewrite ch0's persisted SQLite Outcome to a multiline numeric miss and strip sidecar variantOutcome.
      const db = openSqliteDatabase(join(wsLegacy, ".learning-scientist", "notebook.sqlite"));
      try {
        const row = db
          .query("SELECT effective_content_json FROM note_revisions WHERE revision_id = ?")
          .get(ch0Id) as { effective_content_json: string };
        const eff = JSON.parse(row.effective_content_json) as { detail: string };
        eff.detail = eff.detail.replace(
          /^Outcome:.*$/m,
          "Outcome: For 10 cycles we predicted 30 pulses.\nThe counter measured 27 pulses.",
        );
        db.query("UPDATE note_revisions SET effective_content_json = ? WHERE revision_id = ?").run(
          JSON.stringify(eff),
          ch0Id,
        );
      } finally {
        db.close();
      }
      const sidecarPath = join(wsLegacy, ".learning-scientist", "m2-state.json");
      const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8")) as {
        calibrationProbes: Record<string, unknown>[];
      };
      for (const probe of sidecar.calibrationProbes) delete probe["variantOutcome"];
      writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2));

      const reopened = runCli(wsLegacy, "learning.solve", {
        readerId: "r7-reader",
        question,
        budgetBytes: 64_000,
      });
      expect(reopened["answer"]).toBe(12);
      const used = (reopened["usedNotes"] as { noteId: string; exposure: string }[]).find(
        (u) => u.noteId === noteId,
      );
      expect(used?.exposure).toBe("warning");
      const chHeader = (reopened["sent"] as string[])
        .map((s) => s.split("\n")[0]!)
        .find((l) => l.includes(`rev=${ch0Id}`));
      expect(chHeader).toBeDefined();
      expect(chHeader!).not.toContain("validity=supported_in_context");
    } finally {
      rmSync(wsLegacy, { recursive: true, force: true });
    }
  });

  test("paired reopening preserves identical multi-arrival shared replays (with unknown noon + archived afternoon) and flags divergent two-aliquot clean/inconclusive shared callbacks as incomparable in both orders", () => {
    const optical = {
      revision: "Q17",
      question: "The right is higher. Is it device bias or port bias?",
      probeBudget: 3,
    };
    const balance = {
      revision: "Q24",
      question: "The left is higher. Does the bias follow the probe or the station?",
      probeBudget: 3,
    };
    const benchNote = "Exchanging probes distinguishes instrument bias from station effects.";
    const opticalNote = "Q17. Exchanging probes distinguishes device bias from port bias.";
    const balancedNote = `Q24. ${benchNote}`;
    const orders: readonly (readonly ReopeningArmId[])[] = [
      ["forwardOnly", "topicBased", "relationBased"],
      ["relationBased", "topicBased", "forwardOnly"],
    ];
    const readSchedule = (req: { proposal: { source: string } }) => ({
      observedSide: (req.proposal.source === "noon" ? "unknown" : "right") as "unknown" | "right",
      executionId: req.proposal.source,
    });
    const archivedAfternoon = [optical, balance].map((b) => ({
      blocker: b.revision,
      experiment: "exchange",
      source: "afternoon",
      result: { observedSide: "left" as const, executionId: `archive-${b.revision}` },
    }));

    // 1. Identical morning + noon shared actions (noon=unknown) + archived afternoon -> comparable [2, 2, 1] in BOTH orders!
    for (const armOrder of orders) {
      const report = runReopeningPairedComparison({
        openBlockers: [optical, balance],
        armOrder,
        arrivals: [
          { source: { revision: "morning", text: opticalNote }, expectedBlocker: "Q17", expectedExperiment: "exchange" },
          { source: { revision: "noon", text: opticalNote }, expectedBlocker: "Q17", expectedExperiment: "exchange" },
          { source: { revision: "afternoon", text: balancedNote }, expectedBlocker: "Q24", expectedExperiment: "exchange" },
        ],
        probeObservations: archivedAfternoon,
        executeProbe: readSchedule,
      });
      expect(report.comparability.comparable).toBe(true);
      expect(report.comparability.isolatedByArm).toBe(false);
      expect([
        report.forwardOnly.witnessedProgress,
        report.topicBased.witnessedProgress,
        report.relationBased.witnessedProgress,
      ]).toEqual([2, 2, 1]);
    }

    // 2. Divergent split arrival on shared 2-aliquot callback (right then inconclusive) -> incomparable [0, 0, 0] in BOTH orders while preserving honest raw receipts!
    const splitReports = orders.map((armOrder) => {
      let reads = 0;
      return runReopeningPairedComparison({
        openBlockers: [optical, balance],
        armOrder,
        arrivals: [
          { source: { revision: "morning", text: benchNote }, expectedBlocker: "Q17", expectedExperiment: "exchange" },
        ],
        executeProbe: () => {
          reads += 1;
          return {
            observedSide: reads === 1 ? "right" : "inconclusive",
            executionId: `aliquot-${reads}`,
          };
        },
      });
    });
    expect(splitReports[0]!.relationBased.executionReceipts[0]?.executionId).toBe("aliquot-2");
    expect(splitReports[0]!.relationBased.executionReceipts[0]?.acceptedResult).toBe("inconclusive");
    expect(splitReports[1]!.relationBased.executionReceipts[0]?.executionId).toBe("aliquot-1");
    expect(splitReports[1]!.relationBased.executionReceipts[0]?.acceptedResult).toBe("witnessed");
    for (const rep of splitReports) {
      expect(rep.comparability.comparable).toBe(false);
      expect(rep.comparability.status).toBe("incomparable_shared_executor");
      expect([
        rep.forwardOnly.witnessedProgress,
        rep.topicBased.witnessedProgress,
        rep.relationBased.witnessedProgress,
      ]).toEqual([0, 0, 0]);
    }
  });

  test("after erasing either side of a colliding legacy ID, unqualified erase acts on the sole remaining visible revision and second erase fails closed", () => {
    for (const firstSource of ["management", "notebook_sqlite"] as const) {
      const ws = mkdtempSync(join(tmpdir(), "ls-r9-store-"));
      try {
        const first = runCli(ws, "learning.artifact_capture", {
          eventId: "drawer-scan",
          task: "organize",
          object: "bench/labels.txt",
          version: "v1",
          contentIdentity: "sha256:green",
          statement: "Only the outer drawer has a green label.",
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
            revisions: [{ id: "r1", value: "The second drawer opens from the left." }],
            historyIds: ["r1"],
            activeId: "r1",
            pinned: false,
            paused: false,
            ordinaryCaptures: 1,
            coChangeReceipts: [],
          }),
        );

        // Erase first side explicitly -> other side becomes the sole visible r1.
        expect(
          web("POST", "/api/action", { kind: "erase", target: "r1", source: firstSource }).status,
        ).toBe(200);
        expect(web("GET", `/api/inspect?id=r1&source=${firstSource}`).status).toBe(404);
        expect(web("GET", "/api/inspect?id=r1").status).toBe(200);

        // Unqualified erase MUST erase the sole remaining visible copy!
        expect(web("POST", "/api/action", { kind: "erase", target: "r1" }).status).toBe(200);
        expect(web("GET", "/api/inspect?id=r1").status).toBe(404);

        // Erasing an already-erased ID MUST fail closed with 409!
        expect(web("POST", "/api/action", { kind: "erase", target: "r1" }).status).toBe(409);
      } finally {
        rmSync(ws, { recursive: true, force: true });
      }
    }
  });
});
