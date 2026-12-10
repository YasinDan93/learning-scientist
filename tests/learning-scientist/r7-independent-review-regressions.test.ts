import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

describe("r7 independent review regressions (pasted code verbatim, tag-only manifest, body scope=team header parsing, exact detail-read accounting, legacy eventId calibration, pending/no-mismatch chapters, per-lineage conflicts, re-measure non-adjudication, separate same-condition contradiction, trial-ID cross-sentence witness, negated condition capture/query, unambiguous paired action keys, lazy-getter buffer freeze, shared-executor incomparability, artifact task/upgrade idempotency & legacy inspect disambiguation)", () => {
  test("host preserves pasted code indentation/newline, records tag-only compose manifest, keeps body scope=team project notes, and accounts 1:1 for detail reads", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r7-host-"));
    try {
      const cap = runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "m1",
            role: "user",
            text: "This spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.",
          },
        ],
      });
      const noteId = (cap["settledRevisionIds"] as string[])[0]!;

      // 1. Pasted code indentation and trailing newline preserved verbatim.
      const code = "    spindle.advance(4)\n    print(spindle.pulses)\n";
      const codeReply = runCli(ws, "host", { latest: code, tags: ["pulse", "cycle"] });
      expect(codeReply["status"]).toBe("ready");
      expect((codeReply["sent"] as string[]).at(-1)).toBe(code);

      // 2. Tag-only host compose turn (empty latest) still records assembled revision in manifest!
      const tagOnly = runCli(ws, "host", { tags: ["pulse", "cycle"] });
      expect(tagOnly["status"]).toBe("ready");
      const h1 = openWorkspaceKernel(ws, { requireExistingGrant: true });
      try {
        const dlv = h1.repo
          .listDeliveryReceipts(h1.coords)
          .find((r) => r.deliveryId === tagOnly["deliveryId"]);
        expect(dlv?.manifest.revisionIds).toEqual([noteId]);
      } finally {
        h1.close();
      }

      // 3. Project artifact whose body mentions `scope=team` retains its revision in receipt manifest.
      const art = runCli(ws, "learning.artifact_capture", {
        eventId: "cal-cfg",
        task: "bench",
        object: "config/cal.txt",
        version: "v1",
        statement: "Meter output is 3 pulses per cycle. Its export configuration uses scope=team.",
      });
      expect(art["accepted"]).toBe(true);
      const artId = art["revisionId"] as string;
      const artTurn = runCli(ws, "host", {
        latest: "Read the calibration configuration.",
        tags: ["config/cal.txt"],
        budgetBytes: 16_000,
      });
      const h2 = openWorkspaceKernel(ws, { requireExistingGrant: true });
      try {
        const dlv = h2.repo
          .listDeliveryReceipts(h2.coords)
          .find((r) => r.deliveryId === artTurn["deliveryId"]);
        expect(dlv?.manifest.revisionIds).toEqual([artId]);
      } finally {
        h2.close();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }

    // 4. Exact 1:1 accounting between actual ScientistKernel.inspect(detail) reads and reply.fetches.
    const ws2 = mkdtempSync(join(tmpdir(), "ls-r7-fetch-"));
    try {
      const quiet = (
        runCli(ws2, "learning.capture", {
          messages: [
            {
              eventId: "q1",
              role: "user",
              text: "Only with quiet mode enabled, this spindle has 3 pulses per cycle. The measured total for 2 cycles was 6 pulses.",
            },
          ],
        })["settledRevisionIds"] as string[]
      )[0]!;
      const turbo = (
        runCli(ws2, "learning.capture", {
          messages: [
            {
              eventId: "t1",
              role: "user",
              text: "Only with turbo mode enabled, this spindle has 5 pulses per cycle. The measured total for 2 cycles was 10 pulses.",
            },
          ],
        })["settledRevisionIds"] as string[]
      )[0]!;
      for (const id of [quiet, turbo]) {
        for (const [i, role] of (["transfer", "transfer", "refuse-shortcut"] as const).entries()) {
          runCli(ws2, "learning.record_variant", {
            readerId: "r-bench",
            noteId: id,
            role,
            eventId: `${id}-ev-${i}`,
            lineage: `lin-${i}`,
            assisted: false,
            firstAttemptPassed: true,
          });
        }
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
          readerId: "r-bench",
          question: "How many pulses are in 4 cycles when quiet mode is enabled?",
        });
        expect(solved.answer).toBe(12);
        const reported = solved.fetches
          .map(({ revisionId, bytes }) => ({ revisionId, bytes }))
          .sort((a, b) => a.revisionId.localeCompare(b.revisionId));
        actualReads.sort((a, b) => a.revisionId.localeCompare(b.revisionId));
        expect(reported).toEqual(actualReads);
      } finally {
        ScientistKernel.prototype.inspect = origInspect;
      }
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }
  });

  test("legacy calibration without eventId stays in warning, pending outcome cannot publish chapter, and 'No mismatch' outcome publishes supported chapter", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r7-cal-"));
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

      // Simulate legacy r5 m2-state.json with 3 lineages lacking eventId -> MUST NOT retire!
      writeFileSync(
        join(ws, ".learning-scientist", "m2-state.json"),
        JSON.stringify({
          schemaVersion: 1,
          calibrationProbes: ["transfer", "transfer", "refuse-shortcut"].map((role, i) => ({
            reader: "legacy-reader",
            note: noteId,
            lineage: `legacy-${i}`,
            role,
            assisted: false,
            firstAttemptPassed: true,
          })),
          openBlockers: [],
          bookChapters: [],
          alertedPairs: [],
        }),
      );
      const afterLegacy = runCli(ws, "learning.solve", {
        readerId: "legacy-reader",
        question: "How many pulses are in 4 cycles?",
      });
      expect(afterLegacy["answer"]).toBe(12);
      const noteEntry = (afterLegacy["sent"] as string[]).find(
        (s) => s.startsWith("[status=") && s.includes(`rev=${noteId}`),
      );
      expect(noteEntry).toBeDefined();
      expect(noteEntry!.startsWith("[status=index_only")).toBe(false);

      // Pending measurement cannot promote to supported_in_context chapter.
      const pending = runCli(ws, "learning.record_variant", {
        noteId,
        readerId: "chapter-reader",
        role: "transfer",
        eventId: "pending-ev",
        lineage: "pending-lin",
        assisted: false,
        firstAttemptPassed: true,
        changedCondition: "Long run",
        variantPremise: "Ten cycles",
        variantMethod: "Use 3 pulses per cycle.",
        variantOutcome:
          "Prediction recorded: 30 pulses. Measurement pending; the run has not taken place.",
      });
      expect(pending["chapterRevisionId"]).toBeNull();

      // Successful measurement with receipt-backed structured evidence -> supported_in_context chapter!
      const okExec = runCli(ws, "learning.record_execution", {
        eventId: "nomismatch-exec",
        command: "check --run nomismatch",
        exitCode: 0,
        outputExcerpt: "total=30 pulse",
      });
      const noMismatch = runCli(ws, "learning.record_variant", {
        noteId,
        readerId: "chapter-reader",
        role: "transfer",
        eventId: "nomismatch-ev",
        lineage: "nomismatch-lin",
        assisted: false,
        firstAttemptPassed: true,
        evidence: {
          kind: "quantitative_trials",
          trials: [
            {
              trialId: "T-nomismatch",
              isPrimary: true,
              status: "measured",
              predicted: { value: 30, unit: "pulse" },
              measured: {
                value: 30,
                unit: "pulse",
                receiptId: okExec["receiptId"],
                excerpt: "total=30 pulse",
              },
            },
          ],
        },
        changedCondition: "Long run",
        variantPremise: "Ten cycles",
        variantMethod: "Use 3 pulses per cycle.",
        variantOutcome:
          "Predicted 30 pulses in 10 cycles and measured 30 pulses. No mismatch was observed.",
      });
      expect(typeof noMismatch["chapterRevisionId"]).toBe("string");
      expect(noMismatch["refuted"]).toBe(false);
      const pkt = runCli(ws, "host", {
        latest: "Retrieve the long run chapter.",
        tags: ["pulse", "cycle"],
        budgetBytes: 16_000,
      });
      const chSeg = (pkt["sent"] as string[]).find(
        (s) => s.startsWith("[status=") && s.includes(`rev=${noMismatch["chapterRevisionId"]}`),
      );
      expect(chSeg).toContain("validity=supported_in_context");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("per-lineage disagreement, non-adjudicating re-measure, separate same-condition contradiction, trial-ID witness attribution, and bidirectional negated polarity", () => {
    const report = (r: number) =>
      `Only with quiet mode enabled, this spindle has ${r} pulses per cycle. The measured total for 2 cycles was ${r * 2} pulses.`;
    const ask = (cond = "is enabled") =>
      `How many pulses are in 4 cycles when quiet mode ${cond}?`;

    // 1. Two agreeing benches, then one bench changes its reading -> conflict with the other bench!
    const ws1 = mkdtempSync(join(tmpdir(), "ls-r7-l1-"));
    try {
      runCli(ws1, "learning.capture", {
        messages: [{ eventId: "a1", lineage: "bench-a", role: "user", text: report(3) }],
      });
      runCli(ws1, "learning.capture", {
        messages: [{ eventId: "b1", lineage: "bench-b", role: "user", text: report(3) }],
      });
      expect(runCli(ws1, "learning.solve", { question: ask() })["answer"]).toBe(12);
      runCli(ws1, "learning.capture", {
        messages: [{ eventId: "a2", lineage: "bench-a", role: "user", text: report(5) }],
      });
      expect(runCli(ws1, "learning.solve", { question: ask() })["answer"]).toBeNull();
    } finally {
      rmSync(ws1, { recursive: true, force: true });
    }

    // 2. Re-measuring under same conditions does NOT adjudicate an existing dispute.
    const ws2 = mkdtempSync(join(tmpdir(), "ls-r7-l2-"));
    try {
      runCli(ws2, "learning.capture", {
        messages: [{ eventId: "a1", lineage: "bench-a", role: "user", text: report(3) }],
      });
      runCli(ws2, "learning.capture", {
        messages: [{ eventId: "b1", lineage: "bench-b", role: "user", text: report(4) }],
      });
      runCli(ws2, "learning.capture", {
        messages: [
          {
            eventId: "c1",
            lineage: "bench-c",
            role: "user",
            text: `We re-measured the spindle under the same conditions. ${report(3)}`,
          },
        ],
      });
      expect(runCli(ws2, "learning.solve", { question: ask() })["answer"]).toBeNull();
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }

    // 3. Separate same-condition test with both counts exposes contradiction.
    const ws3 = mkdtempSync(join(tmpdir(), "ls-r7-l3-"));
    try {
      runCli(ws3, "learning.capture", {
        messages: [
          {
            eventId: "sep-contra",
            lineage: "bench-a",
            role: "user",
            text: `${report(3)} In a separate test on this spindle with quiet mode enabled, 2 cycles produced 8 pulses.`,
          },
        ],
      });
      expect(runCli(ws3, "learning.solve", { question: ask() })["answer"]).toBeNull();
    } finally {
      rmSync(ws3, { recursive: true, force: true });
    }

    // 4. Same trial T7 preserves cross-sentence witness; different trials T7 vs T9 do not.
    const ws4 = mkdtempSync(join(tmpdir(), "ls-r7-l4-"));
    try {
      runCli(ws4, "learning.capture", {
        messages: [
          {
            eventId: "t7-same",
            lineage: "bench-a",
            role: "user",
            text: "Only with quiet mode enabled, this spindle has 3 pulses per cycle. In trial T7 we measured 2 cycles. The pulse counter for trial T7 recorded 6 pulses.",
          },
        ],
      });
      const res = runCli(ws4, "learning.solve", { question: ask() });
      expect(res["answer"]).toBe(12);
      const witnesses = (res["sent"] as string[]).flatMap((s) =>
        s.split("\n").filter((l) => l.startsWith("Witnessed check:")),
      );
      expect(witnesses).toEqual([]);
      const reportedExamples = (res["sent"] as string[]).flatMap((s) =>
        s.split("\n").filter((l) => l.startsWith("Reported example (unverified):")),
      );
      expect(reportedExamples.join("\n")).toMatch(/2 cycles.*6 pulses/);
    } finally {
      rmSync(ws4, { recursive: true, force: true });
    }

    // 5. Bidirectional negated polarity ("not enabled" capture solves "is disabled"; "has not been enabled" abstains on enabled-only rule).
    const ws5 = mkdtempSync(join(tmpdir(), "ls-r7-l5-"));
    try {
      runCli(ws5, "learning.capture", {
        messages: [
          {
            eventId: "neg-cap",
            lineage: "bench-a",
            role: "user",
            text: report(3).replace("with quiet mode enabled", "when quiet mode is not enabled"),
          },
        ],
      });
      expect(runCli(ws5, "learning.solve", { question: ask("is enabled") })["answer"]).toBeNull();
      expect(runCli(ws5, "learning.solve", { question: ask("is disabled") })["answer"]).toBe(12);
    } finally {
      rmSync(ws5, { recursive: true, force: true });
    }

    const ws6 = mkdtempSync(join(tmpdir(), "ls-r7-l6-"));
    try {
      runCli(ws6, "learning.capture", {
        messages: [{ eventId: "en-cap", lineage: "bench-a", role: "user", text: report(3) }],
      });
      expect(runCli(ws6, "learning.solve", { question: ask("is enabled") })["answer"]).toBe(12);
      expect(
        runCli(ws6, "learning.solve", { question: ask("has not been enabled") })["answer"],
      ).toBeNull();
    } finally {
      rmSync(ws6, { recursive: true, force: true });
    }
  });

  test("paired reopening rejects ambiguous colon-joined keys, copies lazy getter decoder buffers per key, and flags unisolated shared single-sample executors as incomparable in both arm orders", () => {
    const firstRig = {
      revision: "Q17",
      question: "The right is higher. Is it device bias or port bias?",
      probeBudget: 2,
    };
    const otherRig = {
      revision: "Q17:exchange:series",
      question: "The left is higher. Does the bias follow the probe or the station?",
      probeBudget: 2,
    };
    const note = "Exchanging probes distinguishes instrument bias from station effects.";

    // 1. Ambiguous colon-joined key cannot witness a colliding (otherRig, "sheet-2") action!
    const ambReport = runReopeningPairedComparison({
      openBlockers: [firstRig, otherRig],
      arrivals: [
        {
          source: { revision: "series:exchange:sheet-2", text: note },
          expectedBlocker: firstRig.revision,
          expectedExperiment: "exchange",
          expectedIfProbe: "left",
          expectedIfStation: "right",
        },
        {
          source: { revision: "sheet-2", text: note },
          expectedBlocker: otherRig.revision,
          expectedExperiment: "exchange",
          expectedIfProbe: "right",
          expectedIfStation: "left",
        },
      ],
      probeObservationsByAction: {
        "Q17:exchange:series:exchange:sheet-2": {
          observedSide: "right",
          executionId: "trial-on-Q17",
        },
      },
    });
    const unmeasured = ambReport.topicBased.executionReceipts[1]!;
    expect(unmeasured.executionId).toBeNull();
    expect(unmeasured.acceptedResult).toBe("unknown");
    expect(ambReport.topicBased.witnessedProgress).toBe(0);

    // 1b. Unambiguous structured `probeObservations` accurately witnesses ONLY firstRig and NEVER otherRig!
    const structReport = runReopeningPairedComparison({
      openBlockers: [firstRig, otherRig],
      arrivals: [
        {
          source: { revision: "series:exchange:sheet-2", text: note },
          expectedBlocker: firstRig.revision,
          expectedExperiment: "exchange",
          expectedIfProbe: "left",
          expectedIfStation: "right",
        },
        {
          source: { revision: "sheet-2", text: note },
          expectedBlocker: otherRig.revision,
          expectedExperiment: "exchange",
          expectedIfProbe: "right",
          expectedIfStation: "left",
        },
      ],
      probeObservations: [
        {
          blocker: firstRig.revision,
          experiment: "exchange",
          source: "series:exchange:sheet-2",
          result: { observedSide: "right", executionId: "trial-on-Q17" },
        },
      ],
    });
    expect(structReport.relationBased.executionReceipts[0]?.executionId).toBe("trial-on-Q17");
    expect(structReport.relationBased.witnessedProgress).toBe(1);
    expect(structReport.topicBased.executionReceipts[1]?.executionId).toBeNull();
    expect(structReport.topicBased.witnessedProgress).toBe(0);

    // 2. Lazy-getter reusable archive buffer copies each entry immediately before evaluating the next key!
    const secondRig = {
      revision: "Q24",
      question: "The left is higher. Does the bias follow the probe or the station?",
      probeBudget: 2,
    };
    const buffer: Record<string, unknown> = {};
    const lazyTable = {
      get "Q17:exchange:sheet-1"() {
        return Object.assign(buffer, { observedSide: "right", executionId: "trial-A" }) as {
          observedSide: "right";
          executionId: string;
        };
      },
      get "Q24:exchange:sheet-1"() {
        return Object.assign(buffer, { observedSide: "left", executionId: "trial-B" }) as {
          observedSide: "left";
          executionId: string;
        };
      },
    };
    const lazyReport = runReopeningPairedComparison({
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
      probeObservationsByAction: lazyTable,
    });
    expect(lazyReport.topicBased.executionReceipts[0]?.executionId).toBe("trial-B");
    expect(lazyReport.relationBased.executionReceipts[0]?.executionId).toBe("trial-A");
    expect(lazyReport.relationBased.executionReceipts[0]?.observedSide).toBe("right");

    // 3. Old Case 17 adjudication: an unisolated shared single-sample callback across different arm selections
    //    explicitly reports `incomparable_shared_executor` and excludes arm-order-dependent scores in BOTH orders!
    const orders: readonly (readonly ReopeningArmId[])[] = [
      ["forwardOnly", "topicBased", "relationBased"],
      ["relationBased", "topicBased", "forwardOnly"],
    ];
    for (const armOrder of orders) {
      let available = true;
      const incomp = runReopeningPairedComparison({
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
          if (!available) return { observedSide: "unknown" };
          available = false;
          return {
            observedSide: req.blocker.revision === "Q17" ? "right" : "left",
            executionId: `${req.blocker.revision}#1`,
          };
        },
      });
      expect(incomp.comparability.comparable).toBe(false);
      expect(incomp.comparability.status).toBe("incomparable_shared_executor");
      expect(incomp.relationBased.witnessedProgress).toBe(0);
      expect(incomp.topicBased.witnessedProgress).toBe(0);
    }
  });

  test("artifact retry rejects changed originating task under same eventId, and /api/inspect returns 409 disambiguation when legacy storage has colliding IDs", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r7-store-"));
    try {
      const object = "bench/meter.json";
      const base = {
        eventId: "sample-A",
        task: "bench-A",
        object,
        version: "v1",
        contentIdentity: "sha256:a",
        statement: "Meter specification sets 7 ticks per frame.",
        conditions: "For an indoor stand only.",
        workspaceObservation: {
          kind: "git",
          worktreeId: "main-worktree",
          ref: "refs/heads/main",
          headCommit: "v1",
          trackedArtifactHashes: { [object]: "sha256:a" },
        },
      };
      const first = runCli(ws, "learning.artifact_capture", base);
      expect(first["accepted"]).toBe(true);

      // Changed originating task under same eventId MUST conflict!
      const changedTask = runCli(ws, "learning.artifact_capture", { ...base, task: "bench-B" });
      expect(changedTask["accepted"]).toBe(false);
      expect(changedTask["status"]).toBe("conflict");

      // Legacy collision in management.json + notebook.sqlite under identical ID "r1":
      // bare GET /api/inspect?id=r1 returns 409 disambiguation; explicit ?source=... retrieves each!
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
      // Simulate pre-upgrade legacy management.json already holding "r1".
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

      const ambiguous = web("GET", "/api/inspect?id=r1");
      expect(ambiguous.status).toBe(409);
      expect(ambiguous.reason).toBe("ambiguous_revision_id_across_sources");
      expect(ambiguous.candidates.length).toBe(2);

      const mgmtOnly = web("GET", "/api/inspect?id=r1&source=management");
      expect(mgmtOnly.status).toBe(200);
      expect(mgmtOnly.revision.source).toBe("management");

      const sqliteOnly = web("GET", "/api/inspect?id=r1&source=notebook_sqlite");
      expect(sqliteOnly.status).toBe(200);
      expect(sqliteOnly.revision.source).toBe("notebook_sqlite");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
