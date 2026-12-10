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
  runKernelBackedHostTurn,
  runLearningSolve,
} from "../../src/learning-scientist/host/learning-session.ts";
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

describe("r10 independent review regressions (named-trial receipt-order invariance, distinct-trial single-quantity separation, same-sentence this-vs-other spindle isolation, temporal abort exclusion, separate-calibration reconciliation guard, coordinated-subject pending detection & legacy reopen, calibrated-reader unrelated-chapter zero reads, cross-source retired ID reservation, strict Option A divergent shared-executor incomparability & per-arrival preserved prerecorded progress)", () => {
  test("learning attribution isolates distinct trials, preserves same-spindle contradiction beside another spindle, spares finished trials in abort clauses, and blocks separate-calibration adjudication", () => {
    const nominal = (n: number) => `Only with quiet mode enabled, this spindle has ${n} pulses per cycle.`;
    const report = (n: number) => `${nominal(n)} The measured total for 2 cycles was ${2 * n} pulses.`;
    const question = "How many pulses are in 4 cycles when quiet mode is enabled?";

    // 1. Two explicitly named trials each measuring one quantity must NOT form a witness.
    const ws1 = mkdtempSync(join(tmpdir(), "ls-r10-l1-"));
    try {
      runCli(ws1, "learning.capture", {
        messages: [
          {
            eventId: "e1",
            lineage: "lin-1",
            role: "user",
            text: `${nominal(3)} In trial T7 we measured 2 cycles, and in trial T8 we measured 6 pulses.`,
          },
        ],
      });
      const res = runCli(ws1, "learning.solve", { question });
      const witnesses = (res["sent"] as string[]).flatMap((s) =>
        s.split("\n").filter((l) => l.startsWith("Witnessed check:")),
      );
      expect(witnesses).toEqual([]);
    } finally {
      rmSync(ws1, { recursive: true, force: true });
    }

    // 2. Contradiction on THIS spindle in same sentence as ANOTHER spindle still blocks answer (null).
    const ws2 = mkdtempSync(join(tmpdir(), "ls-r10-l2-"));
    try {
      runCli(ws2, "learning.capture", {
        messages: [
          {
            eventId: "e2",
            lineage: "lin-2",
            role: "user",
            text: `${report(3)} This spindle measured 8 pulses over 2 cycles while another spindle measured 6 pulses over 2 cycles.`,
          },
        ],
      });
      expect(runCli(ws2, "learning.solve", { question })["answer"]).toBeNull();
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }

    // 3. Temporal abort report ("Trial T7 was aborted after trial T8 completed") spares T8!
    const ws3 = mkdtempSync(join(tmpdir(), "ls-r10-l3-"));
    try {
      runCli(ws3, "learning.capture", {
        messages: [
          {
            eventId: "e3",
            lineage: "lin-3",
            role: "user",
            text: `${report(3)} Trial T7 was aborted after trial T8 completed. In trial T8 we measured 8 pulses over 2 cycles.`,
          },
        ],
      });
      expect(runCli(ws3, "learning.solve", { question })["answer"]).toBeNull();
    } finally {
      rmSync(ws3, { recursive: true, force: true });
    }

    // 4. Unresolved pulse readings stay disputed when only a separate thermal calibration was reconciled.
    const ws4 = mkdtempSync(join(tmpdir(), "ls-r10-l4-"));
    try {
      runCli(ws4, "learning.capture", { messages: [{ eventId: "a", lineage: "la", role: "user", text: report(3) }] });
      runCli(ws4, "learning.capture", { messages: [{ eventId: "b", lineage: "lb", role: "user", text: report(4) }] });
      runCli(ws4, "learning.capture", {
        messages: [
          {
            eventId: "c",
            lineage: "lc",
            role: "user",
            text: `The conflicting pulse readings remain unresolved. Only the separate thermal calibration was reconciled. ${report(5)}`,
          },
        ],
      });
      expect(runCli(ws4, "learning.solve", { question })["answer"]).toBeNull();
    } finally {
      rmSync(ws4, { recursive: true, force: true });
    }
  });

  test("named-trial variant pairing is receipt-order invariant (supports reversed matches, disputes reversed mismatches, keeps reminder visible) and rejects coordinated-subject pending outcomes on both new and legacy notebooks", () => {
    const report3 =
      "Only with quiet mode enabled, this spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.";
    const question = "How many pulses are in 4 cycles when quiet mode is enabled?";
    const predictions =
      "For trial T1 at 10 cycles we predicted 30 pulses. For trial T2 at 20 cycles we predicted 60 pulses. ";
    const reverseCorrect = `${predictions}In trial T2 we measured 60 pulses. In trial T1 we measured 30 pulses.`;
    const reverseWrong = `${predictions}In trial T2 we measured 30 pulses. In trial T1 we measured 60 pulses.`;
    const bothPending =
      "We predicted 30 pulses. The pulse measurement and a separate endurance test are both pending.";
    const twoSeparatePending =
      "For 10 cycles we predicted 30 pulses and measured 30 pulses. A separate thermal test and a separate endurance test are both pending.";

    // 1. Reversed correct named trials -> supported_in_context; two separate pending follow-ups -> still supported_in_context!
    const wsOk = mkdtempSync(join(tmpdir(), "ls-r10-ch-ok-"));
    try {
      const noteId = (
        runCli(wsOk, "learning.capture", {
          messages: [{ eventId: "base", lineage: "b0", role: "user", text: report3 }],
        })["settledRevisionIds"] as string[]
      )[0]!;
      const execOk = runCli(wsOk, "learning.record_execution", {
        eventId: "exec-rev-ok",
        command: "check --run rev-ok",
        exitCode: 0,
        outputExcerpt: "t2=60 pulse\nt1=30 pulse",
      });
      const revOk = runCli(wsOk, "learning.record_variant", {
        noteId,
        readerId: "r-ok",
        role: "transfer",
        eventId: "ev-rev-ok",
        lineage: "lin-rev-ok",
        assisted: false,
        firstAttemptPassed: true,
        evidence: {
          kind: "quantitative_trials",
          trials: [
            {
              trialId: "T2",
              isPrimary: true,
              status: "measured",
              predicted: { value: 60, unit: "pulse" },
              measured: {
                value: 60,
                unit: "pulse",
                receiptId: execOk["receiptId"],
                excerpt: "t2=60 pulse",
              },
            },
            {
              trialId: "T1",
              isPrimary: true,
              status: "measured",
              predicted: { value: 30, unit: "pulse" },
              measured: {
                value: 30,
                unit: "pulse",
                receiptId: execOk["receiptId"],
                excerpt: "t1=30 pulse",
              },
            },
          ],
        },
        changedCondition: "Two intervals reversed",
        variantPremise: "T1 and T2",
        variantMethod: "Multiply by 3.",
        variantOutcome: reverseCorrect,
      });
      const execSep = runCli(wsOk, "learning.record_execution", {
        eventId: "exec-sep-two",
        command: "check --run sep-two",
        exitCode: 0,
        outputExcerpt: "total=30 pulse",
      });
      const sepTwo = runCli(wsOk, "learning.record_variant", {
        noteId,
        readerId: "r-ok",
        role: "transfer",
        eventId: "ev-sep-two",
        lineage: "lin-sep-two",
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
                receiptId: execSep["receiptId"],
                excerpt: "total=30 pulse",
              },
            },
            { trialId: "F-thermal", isPrimary: false, status: "pending" },
            { trialId: "F-endurance", isPrimary: false, status: "pending" },
          ],
        },
        changedCondition: "Ten cycles with two follow-ups",
        variantPremise: "10 cycles",
        variantMethod: "Multiply by 3.",
        variantOutcome: twoSeparatePending,
      });
      const solved = runCli(wsOk, "learning.solve", { readerId: "r-ok", question, budgetBytes: 64_000 });
      const headers = (solved["sent"] as string[]).map((s) => s.split("\n")[0]!);
      expect(headers.find((h) => h.includes(`rev=${revOk["chapterRevisionId"]} `))).toContain(
        "validity=supported_in_context",
      );
      expect(headers.find((h) => h.includes(`rev=${sepTwo["chapterRevisionId"]} `))).toContain(
        "validity=supported_in_context",
      );
    } finally {
      rmSync(wsOk, { recursive: true, force: true });
    }

    // 2. Reversed WRONG named trials -> disputed AND prevents mastery retirement even after 2 valid exercises!
    const wsWrong = mkdtempSync(join(tmpdir(), "ls-r10-ch-wrong-"));
    try {
      const noteId = (
        runCli(wsWrong, "learning.capture", {
          messages: [{ eventId: "base", lineage: "b0", role: "user", text: report3 }],
        })["settledRevisionIds"] as string[]
      )[0]!;
      const bad = runCli(wsWrong, "learning.record_variant", {
        noteId,
        readerId: "r-wrong",
        role: "transfer",
        eventId: "ev-0",
        lineage: "lin-0",
        assisted: false,
        firstAttemptPassed: true,
        changedCondition: "Reversed wrong",
        variantPremise: "T1 and T2",
        variantMethod: "Multiply by 3.",
        variantOutcome: reverseWrong,
      });
      expect(bad["refuted"]).toBe(true);
      const wExec1 = runCli(wsWrong, "learning.record_execution", {
        eventId: "w-exec-1",
        command: "check --run w1",
        exitCode: 0,
        outputExcerpt: "total=7 cycle",
      });
      runCli(wsWrong, "learning.record_variant", {
        noteId,
        readerId: "r-wrong",
        role: "transfer",
        eventId: "ev-1",
        lineage: "lin-1",
        assisted: false,
        firstAttemptPassed: true,
        evidence: {
          kind: "quantitative_trials",
          trials: [
            {
              trialId: "T-w1",
              isPrimary: true,
              status: "measured",
              predicted: { value: 7, unit: "cycle" },
              measured: {
                value: 7,
                unit: "cycle",
                receiptId: wExec1["receiptId"],
                excerpt: "total=7 cycle",
              },
            },
          ],
        },
        grading: { graderId: "independent-grader", attemptRef: "att-w1", passed: true },
        changedCondition: "Inverse",
        variantPremise: "21 pulses",
        variantMethod: "Divide by 3.",
        variantOutcome: "Predicted 7 cycles and measured 7 cycles.",
      });
      const wExec2 = runCli(wsWrong, "learning.record_execution", {
        eventId: "w-exec-2",
        command: "check --run w2",
        exitCode: 0,
        outputExcerpt: "total=20 pulse",
      });
      runCli(wsWrong, "learning.record_variant", {
        noteId,
        readerId: "r-wrong",
        role: "refuse-shortcut",
        eventId: "ev-2",
        lineage: "lin-2",
        assisted: false,
        firstAttemptPassed: true,
        evidence: {
          kind: "quantitative_trials",
          trials: [
            {
              trialId: "T-w2",
              isPrimary: true,
              status: "measured",
              predicted: { value: 20, unit: "pulse" },
              measured: {
                value: 20,
                unit: "pulse",
                receiptId: wExec2["receiptId"],
                excerpt: "total=20 pulse",
              },
            },
          ],
        },
        grading: { graderId: "independent-grader", attemptRef: "att-w2", passed: true },
        changedCondition: "Disabled",
        variantPremise: "Outside quiet mode",
        variantMethod: "Withhold.",
        variantOutcome: "Correctly withheld the enabled-only conversion.",
      });
      const solved = runCli(wsWrong, "learning.solve", { readerId: "r-wrong", question, budgetBytes: 64_000 });
      const used = (solved["usedNotes"] as { noteId: string; exposure: string }[]).find(
        (u) => u.noteId === noteId,
      );
      expect(used?.exposure).toBe("warning");
      if (typeof bad["chapterRevisionId"] === "string") {
        const hdr = (solved["sent"] as string[])
          .map((s) => s.split("\n")[0]!)
          .find((h) => h.includes(`rev=${bad["chapterRevisionId"]} `));
        expect(hdr).toContain("validity=disputed");
      }
    } finally {
      rmSync(wsWrong, { recursive: true, force: true });
    }

    // 3. Coordinated-subject pending ("The pulse measurement and a separate endurance test are both pending."):
    //    blocked on new write AND disqualified on reopen of legacy persisted chapter!
    const wsPend = mkdtempSync(join(tmpdir(), "ls-r10-ch-pend-"));
    try {
      const noteId = (
        runCli(wsPend, "learning.capture", {
          messages: [{ eventId: "base", lineage: "b0", role: "user", text: report3 }],
        })["settledRevisionIds"] as string[]
      )[0]!;
      const newPend = runCli(wsPend, "learning.record_variant", {
        noteId,
        readerId: "r-new",
        role: "transfer",
        eventId: "ev-pend-new",
        lineage: "lin-pend-new",
        assisted: false,
        firstAttemptPassed: true,
        changedCondition: "Long run",
        variantPremise: "10 cycles",
        variantMethod: "Multiply by 3.",
        variantOutcome: bothPending,
      });
      expect(newPend["chapterRevisionId"]).toBeNull();

      // Simulate legacy r8 persisted chapter with that exact pending outcome.
      const makePendExec = (id: string, val: number, unit: string) => {
        const exec = runCli(wsPend, "learning.record_execution", {
          eventId: `pend-leg-exec-${id}`,
          command: `check --run leg-${id}`,
          exitCode: 0,
          outputExcerpt: `total=${val} ${unit}`,
        });
        return {
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-leg-${id}`,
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
          grading: { graderId: "independent-grader", attemptRef: `att-leg-${id}`, passed: true },
        };
      };
      const ch0 = runCli(wsPend, "learning.record_variant", {
        noteId,
        readerId: "r-legacy",
        role: "transfer",
        eventId: "leg-0",
        lineage: "leg-lin-0",
        assisted: false,
        firstAttemptPassed: true,
        ...makePendExec("0", 30, "pulse"),
        changedCondition: "Long run",
        variantPremise: "10 cycles",
        variantMethod: "Multiply by 3.",
        variantOutcome: "For 10 cycles we predicted 30 pulses and measured 30 pulses.",
      });
      const ch0Id = ch0["chapterRevisionId"] as string;
      runCli(wsPend, "learning.record_variant", {
        noteId,
        readerId: "r-legacy",
        role: "transfer",
        eventId: "leg-1",
        lineage: "leg-lin-1",
        assisted: false,
        firstAttemptPassed: true,
        ...makePendExec("1", 7, "cycle"),
        changedCondition: "Inverse",
        variantPremise: "21 pulses",
        variantMethod: "Divide by 3.",
        variantOutcome: "Predicted 7 cycles and measured 7 cycles.",
      });
      runCli(wsPend, "learning.record_variant", {
        noteId,
        readerId: "r-legacy",
        role: "refuse-shortcut",
        eventId: "leg-2",
        lineage: "leg-lin-2",
        assisted: false,
        firstAttemptPassed: true,
        ...makePendExec("2", 20, "pulse"),
        changedCondition: "Disabled",
        variantPremise: "Outside quiet mode",
        variantMethod: "Withhold.",
        variantOutcome: "Correctly withheld the enabled-only conversion.",
      });
      const db = openSqliteDatabase(join(wsPend, ".learning-scientist", "notebook.sqlite"));
      try {
        const row = db
          .query("SELECT effective_content_json FROM note_revisions WHERE revision_id = ?")
          .get(ch0Id) as { effective_content_json: string };
        const eff = JSON.parse(row.effective_content_json) as { detail: string };
        eff.detail = eff.detail.replace(/^Outcome:.*$/m, `Outcome: ${bothPending}`);
        db.query("UPDATE note_revisions SET effective_content_json = ? WHERE revision_id = ?").run(
          JSON.stringify(eff),
          ch0Id,
        );
      } finally {
        db.close();
      }
      const sidecarPath = join(wsPend, ".learning-scientist", "m2-state.json");
      const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8")) as {
        calibrationProbes: Record<string, unknown>[];
      };
      for (const probe of sidecar.calibrationProbes) delete probe["variantOutcome"];
      writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2));

      const reopened = runCli(wsPend, "learning.solve", {
        readerId: "r-legacy",
        question,
        budgetBytes: 64_000,
      });
      const used = (reopened["usedNotes"] as { noteId: string; exposure: string }[]).find(
        (u) => u.noteId === noteId,
      );
      expect(used?.exposure).toBe("warning");
      const chHdr = (reopened["sent"] as string[])
        .map((s) => s.split("\n")[0]!)
        .find((h) => h.includes(`rev=${ch0Id} `));
      expect(chHdr).toBeDefined();
      expect(chHdr!).not.toContain("validity=supported_in_context");
    } finally {
      rmSync(wsPend, { recursive: true, force: true });
    }
  });

  test("calibrated reader asking weather loads zero unrelated chapters from another book, and retired IDs stay reserved across management and SQLite on cross-source revert", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r10-hoststore-"));
    try {
      const reader = "lab (0, 8] / night";
      const spindle = (
        runCli(ws, "learning.capture", {
          messages: [
            {
              eventId: "spindle",
              role: "user",
              text: "This spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.",
            },
          ],
        })["settledRevisionIds"] as string[]
      )[0]!;
      const coil = (
        runCli(ws, "learning.capture", {
          messages: [
            {
              eventId: "coil",
              role: "user",
              text: "This coil has 5 turns per layer. The measured total for 2 layers was 10 turns.",
            },
          ],
        })["settledRevisionIds"] as string[]
      )[0]!;
      for (const [i, role] of (["transfer", "transfer", "refuse-shortcut"] as const).entries()) {
        const val = 30 + i * 3;
        const exec = runCli(ws, "learning.record_execution", {
          eventId: `sp-exec-${i}`,
          command: `check --run sp-${i}`,
          exitCode: 0,
          outputExcerpt: `total=${val} pulse`,
        });
        runCli(ws, "learning.record_variant", {
          readerId: reader,
          noteId: spindle,
          role,
          eventId: `sp-${i}`,
          lineage: `sp-lin-${i}`,
          assisted: false,
          firstAttemptPassed: true,
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-sp-${i}`,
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
          grading: { graderId: "independent-grader", attemptRef: `att-sp-${i}`, passed: true },
        });
      }
      const coilChapters = new Set<string>();
      for (const [inp, out] of [
        [6, 30],
        [8, 40],
        [10, 50],
      ] as const) {
        const exec = runCli(ws, "learning.record_execution", {
          eventId: `coil-exec-${inp}`,
          command: `check --run coil-${inp}`,
          exitCode: 0,
          outputExcerpt: `total=${out} turn`,
        });
        const res = runCli(ws, "learning.record_variant", {
          readerId: "coil-reader",
          noteId: coil,
          role: "transfer",
          eventId: `coil-${inp}`,
          lineage: `coil-lin-${inp}`,
          assisted: false,
          firstAttemptPassed: true,
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-coil-${inp}`,
                isPrimary: true,
                status: "measured",
                predicted: { value: out, unit: "turn" },
                measured: {
                  value: out,
                  unit: "turn",
                  receiptId: exec["receiptId"],
                  excerpt: `total=${out} turn`,
                },
              },
            ],
          },
          changedCondition: `${inp} layers`,
          variantPremise: `Wind ${inp} layers.`,
          variantMethod: "Multiply by 5.",
          variantOutcome: `For ${inp} layers we predicted ${out} turns and measured ${out} turns.`,
        });
        expect(typeof res["chapterRevisionId"]).toBe("string");
        coilChapters.add(res["chapterRevisionId"] as string);
      }

      const loadedCoilChapters: string[] = [];
      const origGetRev = SqliteScientistRepository.prototype.getRevision;
      SqliteScientistRepository.prototype.getRevision = function patchedGetRev(id) {
        const row = origGetRev.call(this, id);
        if (coilChapters.has(id) && row?.effectiveContent.detail) {
          loadedCoilChapters.push(id);
        }
        return row;
      };
      try {
        // 1. Weather question by calibrated reader, unseen reader, and host -> 0 coil chapters loaded!
        const weather = "Summarize rainfall.";
        expect(runKernelBackedHostTurn({ workspace: ws, latest: weather, tags: ["rainfall"] }).sent).toEqual([
          weather,
        ]);
        expect(runLearningSolve({ workspace: ws, readerId: "new observer", question: weather }).sent).toEqual([
          weather,
        ]);
        expect(runLearningSolve({ workspace: ws, readerId: reader, question: weather }).sent).toEqual([
          weather,
        ]);
        // 2. Spindle question by calibrated reader ALSO loads 0 coil chapters!
        const spindleAns = runLearningSolve({
          workspace: ws,
          readerId: reader,
          question: "How many pulses are in 4 cycles?",
        });
        expect(spindleAns.answer).toBe(12);
        expect(loadedCoilChapters).toEqual([]);
      } finally {
        SqliteScientistRepository.prototype.getRevision = origGetRev;
      }

      // 3. Cross-source retired ID reservation: erasing manual r1 leaves r1 reserved so restoring SQLite into r1 returns 409!
      const storagePath = getManagementStoragePath(ws);
      const web = (method: string, path: string, action?: Record<string, unknown>) => {
        const res = dispatchManagementWebRequest(storagePath, {
          method,
          path,
          ...(action ? { body: JSON.stringify({ action }) } : {}),
        });
        return { status: res.status, ...JSON.parse(res.body) };
      };
      const manualObs = web("POST", "/api/action", {
        kind: "observe",
        value: "Use the blue tray for the next run.",
      });
      expect(manualObs.ok).toBe(true);
      const manualId = manualObs.revisionId as string;

      expect(web("POST", "/api/action", { kind: "erase", target: manualId }).ok).toBe(true);
      expect(web("GET", `/api/inspect?id=${encodeURIComponent(manualId)}`).status).toBe(404);
      const badRestore = web("POST", "/api/action", {
        kind: "revert",
        target: spindle,
        newRevision: manualId,
      });
      expect(badRestore.ok).toBe(false);
      expect(badRestore.status).toBe(409);
      expect(web("GET", `/api/inspect?id=${encodeURIComponent(manualId)}`).status).toBe(404);

      const goodRestore = web("POST", "/api/action", {
        kind: "revert",
        target: spindle,
        newRevision: "drawer-v2",
      });
      expect(goodRestore.ok).toBe(true);
      expect(web("GET", "/api/inspect?id=drawer-v2").status).toBe(200);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("paired reopening Option A flags nondestructive+consuming single-specimen shared callback as incomparable in both arm orders and preserves earlier independent prerecorded witnesses", () => {
    const optical = {
      revision: "Q17",
      question: "The right is higher. Is it device bias or port bias?",
      probeBudget: 4,
    };
    const balance = {
      revision: "Q24",
      question: "The left is higher. Does the bias follow the probe or the station?",
      probeBudget: 4,
    };
    const directional = "Exchanging probes distinguishes instrument bias from station effects.";
    const opticalNote = "Q17. Exchanging probes distinguishes device bias from port bias.";
    const common = {
      source: { revision: "initial", text: opticalNote },
      expectedBlocker: "Q17",
      expectedExperiment: "exchange",
    };
    const split = {
      source: { revision: "followup", text: directional },
      expectedBlocker: "Q17",
      expectedExperiment: "exchange",
    };
    const archive = [
      {
        blocker: "Q17",
        experiment: "exchange",
        source: "initial",
        result: { observedSide: "right" as const, executionId: "sealed-initial" },
      },
    ];
    const orders: readonly (readonly ReopeningArmId[])[] = [
      ["forwardOnly", "topicBased", "relationBased"],
      ["relationBased", "topicBased", "forwardOnly"],
    ];

    // 1. Nondestructive Q17 + consuming Q24 on shared executeProbe -> incomparable [0, 0, 0] in BOTH arm orders!
    const singleSpecimen = () => {
      let fresh = true;
      return (req: { blocker: { revision: string } }) => {
        if (!fresh) return { observedSide: "unknown" as const, executionId: "empty-holder" };
        if (req.blocker.revision === "Q24") fresh = false;
        return {
          observedSide: (req.blocker.revision === "Q17" ? "right" : "left") as "right" | "left",
          executionId: req.blocker.revision,
        };
      };
    };
    for (const armOrder of orders) {
      const r = runReopeningPairedComparison({
        openBlockers: [optical, balance],
        armOrder,
        arrivals: [split],
        executeProbe: singleSpecimen(),
      });
      expect(r.comparability.comparable).toBe(false);
      expect(r.comparability.status).toBe("incomparable_shared_executor");
      expect([
        r.forwardOnly.witnessedProgress,
        r.topicBased.witnessedProgress,
        r.relationBased.witnessedProgress,
      ]).toEqual([0, 0, 0]);
    }

    // 2. Explicit `sharedExecutorRepeatable: true` opt-in still allows genuinely repeatable shared callbacks to certify comparability!
    for (const armOrder of orders) {
      const r = runReopeningPairedComparison({
        openBlockers: [optical, balance],
        armOrder,
        arrivals: [split],
        sharedExecutorRepeatable: true,
        executeProbe: (req) => ({
          observedSide: req.blocker.revision === "Q17" ? "right" : "left",
          executionId: `${req.blocker.revision}#pure`,
        }),
      });
      expect(r.comparability.comparable).toBe(true);
      expect([
        r.forwardOnly.witnessedProgress,
        r.topicBased.witnessedProgress,
        r.relationBased.witnessedProgress,
      ]).toEqual([0, 0, 1]);
    }

    // 3. Earlier independent prerecorded archive [1, 1, 1] survives a later contested shared arrival in BOTH orders!
    for (const armOrder of orders) {
      let count = 0;
      const r = runReopeningPairedComparison({
        openBlockers: [optical, balance],
        armOrder,
        arrivals: [common, split],
        probeObservations: archive,
        executeProbe: () => {
          count += 1;
          return count === 1
            ? { observedSide: "right", executionId: "clear-aliquot" }
            : { observedSide: "inconclusive", executionId: "cloudy-aliquot" };
        },
      });
      expect(r.comparability.comparable).toBe(false);
      expect([
        r.forwardOnly.witnessedProgress,
        r.topicBased.witnessedProgress,
        r.relationBased.witnessedProgress,
      ]).toEqual([1, 1, 1]);
    }
  });
});
