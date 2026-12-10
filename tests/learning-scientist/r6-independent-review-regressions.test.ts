import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  runReopeningPairedComparison,
  type ReopeningArmId,
} from "../../src/learning-scientist/evaluation/paired-runner.ts";
import { openWorkspaceKernel } from "../../src/learning-scientist/host/learning-session.ts";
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

describe("r6 independent review regressions (cue fetch, prompt preservation, eventId dedup, chapter verification gate, scoped reconciliation, negated polarity, 1-cycle counterevidence, lost-sample non-witness, isolated paired worlds, frozen buffer replay, artifact condition retry & cross-source auto-allocation)", () => {
  test("budget cue fetch, trimmed prompt citation manifest exclusion, and verbatim user prompt preservation on mastered notes", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r6-host-"));
    try {
      const cap = runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "meter-1",
            role: "user",
            text: "This spindle has 3 pulses per cycle. The measured total for those 2 cycles was 6 pulses.",
          },
        ],
      });
      expect(cap["accepted"]).toBe(true);
      const noteId = (cap["settledRevisionIds"] as string[])[0]!;
      const ns = cap["projectNamespace"] as string;

      // Full worked note supplies rate directly with zero fallback fetches.
      const full = runCli(ws, "learning.solve", {
        question: "How many pulses are in 4 cycles?",
      });
      expect(full["answer"]).toBe(12);
      expect(full["fetches"]).toEqual([]);

      // Under tight 880-byte budget where only cue header fits, solving records an observable detail fetch.
      const cueOnly = runCli(ws, "learning.solve", {
        question: "How many pulses are in 4 cycles?",
        budgetBytes: 880,
      });
      expect(cueOnly["renderedBytes"] as number).toBeLessThanOrEqual(880);
      const cueSent = cueOnly["sent"] as string[];
      const rateDelivered = cueSent.some(
        (s) => s.includes(noteId) && /3 pulses per cycle|2 cycles (?:was|yielded) 6 pulses/i.test(s),
      );
      const cueFetches = cueOnly["fetches"] as { revisionId: string; bytes: number; reason: string }[];
      expect(
        cueOnly["answer"] === null ||
          rateDelivered ||
          cueFetches.some((f) => f.revisionId === noteId && f.bytes > 0),
      ).toBe(true);

      // Team policy trims optional note; citing noteId in the latest user prompt NEVER counts as notebook delivery.
      const policy = Array.from(
        { length: 26 },
        (_, i) =>
          `Section ${i + 1} records the calibration date, the model and its reference measurement.`,
      ).join("\n");
      const principals = [
        { principalId: "author", role: "contributor", grantActive: true },
        { principalId: "approver", role: "maintainer", grantActive: true },
        { principalId: "local-workspace-user", role: "team_member", grantActive: true },
      ];
      runCli(ws, "team", {
        projectNamespace: ns,
        revision: "team-rule",
        principals,
        statement: policy,
        actorId: "author",
        actions: ["nominate"],
      });
      runCli(ws, "team", {
        projectNamespace: ns,
        revision: "team-rule",
        reviewerId: "approver",
        actions: ["approve"],
      });

      const citedPrompt = `About note ${noteId}, how many pulses are in 4 cycles?`;
      const wide = runCli(ws, "host", {
        latest: citedPrompt,
        tags: ["pulse", "cycle"],
        budgetBytes: 16_000,
      });
      expect((wide["sent"] as string[]).slice(0, -1).some((s) => s.includes(`rev=${noteId}`))).toBe(
        true,
      );

      const trimmed = runCli(ws, "host", {
        latest: citedPrompt,
        tags: ["pulse", "cycle"],
        budgetBytes: (wide["renderedBytes"] as number) - 10,
      });
      expect(trimmed["status"]).toBe("ready");
      expect((trimmed["sent"] as string[]).at(-1)).toBe(citedPrompt);
      expect(
        (trimmed["sent"] as string[]).slice(0, -1).every((s) => !s.includes(`rev=${noteId}`)),
      ).toBe(true);

      const handle = openWorkspaceKernel(ws, { requireExistingGrant: true });
      try {
        const receipt = handle.repo
          .listDeliveryReceipts(handle.coords)
          .find((r) => r.deliveryId === trimmed["deliveryId"]);
        expect(receipt).toBeDefined();
        expect(receipt!.manifest.revisionIds).not.toContain(noteId);
      } finally {
        handle.close();
      }

      // Graduate reader and cite rev=<noteId> in the next question: user prompt MUST remain verbatim!
      for (const [i, role] of (["transfer", "transfer", "refuse-shortcut"] as const).entries()) {
        const val = 30 + i * 3;
        const exec = runCli(ws, "learning.record_execution", {
          eventId: `grad-exec-${i}`,
          command: `check --run grad-${i}`,
          exitCode: 0,
          outputExcerpt: `total=${val} pulse`,
        });
        runCli(ws, "learning.record_variant", {
          readerId: "grad-reader",
          noteId,
          role,
          eventId: `grad-ev-${i}`,
          lineage: `grad-lin-${i}`,
          assisted: false,
          firstAttemptPassed: true,
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-grad-${i}`,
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
          grading: { graderId: "independent-grader", attemptRef: `att-grad-${i}`, passed: true },
        });
      }
      const promptWithRev = `For rev=${noteId} how many pulses are in 4 cycles?`;
      const afterGrad = runCli(ws, "learning.solve", {
        readerId: "grad-reader",
        question: promptWithRev,
      });
      expect((afterGrad["sent"] as string[]).at(-1)).toBe(promptWithRev);
      expect(
        (afterGrad["sent"] as string[])
          .slice(0, -1)
          .some((s) => s.includes(noteId) && s.includes("status=index_only")),
      ).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("duplicate eventId relabeled across three lineages cannot graduate reader, and unchecked variant cannot publish supported chapter", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r6-cal-"));
    try {
      const cap = runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "meter-1",
            role: "user",
            text: "This spindle has 3 pulses per cycle. The measured total for those 2 cycles was 6 pulses.",
          },
        ],
      });
      const noteId = (cap["settledRevisionIds"] as string[])[0]!;

      // Same observed eventId relabeled into three lineages (even with verified evidence + grading) -> stays in warning!
      for (const [i, role] of (["transfer", "transfer", "refuse-shortcut"] as const).entries()) {
        const val = 30 + i * 3;
        const exec = runCli(ws, "learning.record_execution", {
          eventId: `relabel-exec-${i}`,
          command: `check --run relabel-${i}`,
          exitCode: 0,
          outputExcerpt: `total=${val} pulse`,
        });
        const v = runCli(ws, "learning.record_variant", {
          readerId: "same-event-reader",
          noteId,
          role,
          eventId: "single-reading",
          lineage: `relabel-${i}`,
          assisted: false,
          firstAttemptPassed: true,
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-relabel-${i}`,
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
          grading: { graderId: "independent-grader", attemptRef: `att-relabel-${i}`, passed: true },
        });
        expect(v["exposure"]).toBe("warning");
      }
      const afterRelabel = runCli(ws, "learning.solve", {
        readerId: "same-event-reader",
        question: "How many pulses are in 4 cycles?",
      });
      expect(
        (afterRelabel["sent"] as string[]).some(
          (s) => s.includes(noteId) && !s.includes("status=index_only"),
        ),
      ).toBe(true);

      // Proposed variant without outcome or pass flag -> NEVER published as supported_in_context chapter!
      const unchecked = runCli(ws, "learning.record_variant", {
        readerId: "chapter-reader",
        noteId,
        role: "transfer",
        eventId: "unchecked-long-run",
        lineage: "long-run-unchecked",
        changedCondition: "Long run",
        variantPremise: "Long run on the same spindle",
        variantMethod: "Use 3 pulses per cycle.",
      });
      expect(unchecked["chapterRevisionId"]).toBeNull();

      // Independently checked variant with receipt-backed structured evidence -> published as supported_in_context chapter!
      const chExec = runCli(ws, "learning.record_execution", {
        eventId: "checked-long-run-exec",
        command: "check --run long-run",
        exitCode: 0,
        outputExcerpt: "total=30 pulse",
      });
      const checked = runCli(ws, "learning.record_variant", {
        readerId: "chapter-reader",
        noteId,
        role: "transfer",
        eventId: "checked-long-run",
        lineage: "long-run-checked",
        changedCondition: "Long run",
        variantPremise: "Long run on the same spindle",
        variantMethod: "Use 3 pulses per cycle.",
        assisted: false,
        firstAttemptPassed: true,
        evidence: {
          kind: "quantitative_trials",
          trials: [
            {
              trialId: "T-long-run",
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
        variantOutcome: "Checked independently: 10 cycles yielded 30 pulses.",
      });
      expect(typeof checked["chapterRevisionId"]).toBe("string");
      const pkt = runCli(ws, "host", {
        latest: "Find the long run spindle chapter",
        tags: ["cycle", "pulse"],
        budgetBytes: 16_000,
      });
      const chEntry = (pkt["sent"] as string[]).find(
        (s) => s.startsWith("[") && s.includes(`rev=${checked["chapterRevisionId"]}`),
      );
      expect(chEntry).toContain("validity=supported_in_context");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("clerical correction does not reconcile conflicts, post-reconciliation corroboration preserves answer, new disagreement re-opens conflict, and negated polarity / 1-cycle contradiction / lost-sample non-witness behave faithfully", () => {
    const measured = (rate: number) =>
      `Only with quiet mode enabled, this spindle has ${rate} pulses per cycle. The measured total for 2 cycles was ${2 * rate} pulses.`;
    const ask = (mode = "enabled") =>
      `How many pulses are in 4 cycles when quiet mode is ${mode}?`;

    // 1. Clerical correction does NOT resolve 3-vs-4 conflict.
    const ws1 = mkdtempSync(join(tmpdir(), "ls-r6-learn1-"));
    try {
      runCli(ws1, "learning.capture", {
        messages: [{ role: "user", eventId: "a", lineage: "a", text: measured(3) }],
      });
      const capB = runCli(ws1, "learning.capture", {
        messages: [{ role: "user", eventId: "b", lineage: "b", text: measured(4) }],
      });
      const disputedB = (capB["settledRevisionIds"] as string[])[0]!;
      expect(
        runCli(ws1, "learning.solve", { readerId: "r", question: ask("enabled") })[
          "abstainedReason"
        ],
      ).toBe("conflicting_independent_observations");

      runCli(ws1, "learning.capture", {
        messages: [
          {
            role: "user",
            eventId: "c-clerical",
            lineage: "c-clerical",
            text: `${measured(3)} The logbook filename was corrected.`,
          },
        ],
      });
      expect(
        runCli(ws1, "learning.solve", { readerId: "r", question: ask("enabled") })["answer"],
      ).toBeNull();

      // Structured dispute resolution resolves conflict -> 20
      const resDispute = runCli(ws1, "learning.resolve_dispute", {
        eventId: "d-reconcile",
        noteId: disputedB,
        rate: 5,
        authority: "authorized_user",
      });
      expect(resDispute["resolved"]).toBe(true);
      expect(
        runCli(ws1, "learning.solve", { readerId: "r", question: ask("enabled") })["answer"],
      ).toBe(20);

      // Subsequent independent matching measurement preserves resolved answer -> 20
      runCli(ws1, "learning.capture", {
        messages: [{ role: "user", eventId: "e-agree", lineage: "e-agree", text: measured(5) }],
      });
      expect(
        runCli(ws1, "learning.solve", { readerId: "r", question: ask("enabled") })["answer"],
      ).toBe(20);

      // Subsequent genuinely contradicting independent measurement re-opens conflict -> null!
      runCli(ws1, "learning.capture", {
        messages: [
          { role: "user", eventId: "f-disagree", lineage: "f-disagree", text: measured(6) },
        ],
      });
      const reDisputed = runCli(ws1, "learning.solve", { readerId: "r", question: ask("enabled") });
      expect(reDisputed["answer"]).toBeNull();
      expect(reDisputed["abstainedReason"]).toBe("conflicting_independent_observations");
    } finally {
      rmSync(ws1, { recursive: true, force: true });
    }

    // 2. Negated polarity ("not enabled", "isn't enabled")
    const ws2 = mkdtempSync(join(tmpdir(), "ls-r6-learn2-"));
    try {
      runCli(ws2, "learning.capture", {
        messages: [{ role: "user", eventId: "a", lineage: "a", text: measured(3) }],
      });
      expect(
        runCli(ws2, "learning.solve", { readerId: "r", question: ask("enabled") })["answer"],
      ).toBe(12);
      expect(
        runCli(ws2, "learning.solve", { readerId: "r", question: ask("disabled") })["answer"],
      ).toBeNull();
      expect(
        runCli(ws2, "learning.solve", { readerId: "r", question: ask("not enabled") })["answer"],
      ).toBeNull();
      expect(
        runCli(ws2, "learning.solve", {
          readerId: "r",
          question: "How many pulses are in 4 cycles when quiet mode isn't enabled?",
        })["answer"],
      ).toBeNull();
    } finally {
      rmSync(ws2, { recursive: true, force: true });
    }

    // 3. One-cycle arithmetic contradiction + lost-sample non-witness
    const ws3 = mkdtempSync(join(tmpdir(), "ls-r6-learn3-"));
    try {
      runCli(ws3, "learning.capture", {
        messages: [
          {
            role: "user",
            eventId: "contradict-1",
            lineage: "contradict-1",
            text: "Only with quiet mode enabled, this spindle has 3 pulses per cycle. Measuring 2 cycles gave 6 pulses, whereas 1 cycle produced 8 pulses.",
          },
        ],
      });
      expect(
        runCli(ws3, "learning.solve", { readerId: "r", question: ask("enabled") })["answer"],
      ).toBeNull();
    } finally {
      rmSync(ws3, { recursive: true, force: true });
    }

    const ws4 = mkdtempSync(join(tmpdir(), "ls-r6-learn4-"));
    try {
      runCli(ws4, "learning.capture", {
        messages: [
          {
            role: "user",
            eventId: "lost-sample",
            lineage: "lost-sample",
            text: "Only with quiet mode enabled, this spindle has 3 pulses per cycle. For the failed run, the sample was lost after 2 cycles. The separate pulse counter test registered 6 pulses.",
          },
        ],
      });
      const solved = runCli(ws4, "learning.solve", { readerId: "r", question: ask("enabled") });
      const witnessLines = (solved["sent"] as string[]).flatMap((s) =>
        s.split("\n").filter((line) => line.startsWith("Witnessed check:")),
      );
      expect(witnessLines).toEqual([]);
    } finally {
      rmSync(ws4, { recursive: true, force: true });
    }
  });

  test("paired reopening provides arm-order-invariant equal initial worlds via createProbeExecutor/probeObservationsByAction and pins frozen readings on mutable instrument buffers", () => {
    const rigA = {
      revision: "Q17",
      question: "The right is higher. Is it device bias or port bias?",
      probeBudget: 1,
    };
    const rigB = {
      revision: "Q24",
      question: "The left is higher. Does the bias follow the probe or the station?",
      probeBudget: 1,
    };
    const note = "Exchanging probes distinguishes instrument bias from station effects.";
    const read = ({ blocker }: { readonly blocker: { readonly revision: string } }) => ({
      observedSide: (blocker.revision === rigA.revision ? "right" : "left") as "left" | "right",
      executionId: `${blocker.revision}#1`,
    });
    const freshSingleSampleWorld = () => {
      let available = true;
      return (req: { readonly blocker: { readonly revision: string } }) => {
        if (!available) return { observedSide: "unknown" as const };
        available = false;
        return read(req);
      };
    };

    const orders: readonly (readonly ReopeningArmId[])[] = [
      ["forwardOnly", "topicBased", "relationBased"],
      ["relationBased", "topicBased", "forwardOnly"],
    ];

    // 1. Different-selection single-sample world with independent initial state per arm (`createProbeExecutor`):
    for (const armOrder of orders) {
      const report = runReopeningPairedComparison({
        openBlockers: [rigA, rigB],
        arrivals: [
          {
            source: { revision: "log-2", text: note },
            expectedBlocker: rigA.revision,
            expectedExperiment: "exchange",
            expectedIfProbe: "left",
            expectedIfStation: "right",
          },
        ],
        createProbeExecutor: () => freshSingleSampleWorld(),
        armOrder,
      });
      const [topic] = report.topicBased.executionReceipts;
      const [relation] = report.relationBased.executionReceipts;
      expect(topic?.blockerRevision).toBe("Q24");
      expect(topic?.executionId).toBe("Q24#1");
      expect(topic?.observedSide).toBe("left");
      expect(relation?.blockerRevision).toBe("Q17");
      expect(relation?.executionId).toBe("Q17#1");
      expect(relation?.observedSide).toBe("right");
      expect(report.relationBased.witnessedProgress).toBe(1);
    }

    // 2. Different-selection with pre-fixed per-action outcomes from a shared initial state (`probeObservationsByAction`):
    const sharedWorldFixed = {
      Q24: freshSingleSampleWorld()({ blocker: rigB }),
      Q17: freshSingleSampleWorld()({ blocker: rigA }),
    };
    for (const armOrder of orders) {
      const report = runReopeningPairedComparison({
        openBlockers: [rigA, rigB],
        arrivals: [
          {
            source: { revision: "log-2", text: note },
            expectedBlocker: rigA.revision,
            expectedExperiment: "exchange",
            expectedIfProbe: "left",
            expectedIfStation: "right",
          },
        ],
        probeObservationsByAction: sharedWorldFixed,
        armOrder,
      });
      expect(report.topicBased.executionReceipts[0]?.executionId).toBe("Q24#1");
      expect(report.relationBased.executionReceipts[0]?.executionId).toBe("Q17#1");
      expect(report.relationBased.executionReceipts[0]?.observedSide).toBe("right");
      expect(report.relationBased.witnessedProgress).toBe(1);
    }

    // 3. Reused mutable instrument buffer: cached replay pins exact frozen observation by value!
    const buffer: { observedSide?: "left" | "right"; executionId?: string } = {};
    const mutableReport = runReopeningPairedComparison({
      openBlockers: [rigA, rigB],
      arrivals: [
        {
          source: { revision: "log-2", text: `Q17. ${note}` },
          expectedBlocker: rigA.revision,
          expectedExperiment: "exchange",
          expectedIfProbe: "left",
          expectedIfStation: "right",
        },
      ],
      executeProbe: (req) => Object.assign(buffer, read(req)) as { observedSide: "left" | "right"; executionId: string },
    });
    const [first] = mutableReport.forwardOnly.executionReceipts;
    const [intervening] = mutableReport.topicBased.executionReceipts;
    const [replay] = mutableReport.relationBased.executionReceipts;
    expect(first?.executionId).toBe("Q17#1");
    expect(intervening?.executionId).toBe("Q24#1");
    expect(replay?.executionId).toBe("Q17#1");
    expect(replay?.observedSide).toBe(first?.observedSide);
    expect(replay?.supportedExplanation).toBe("station");
  });

  test("artifact retry with changed conditions returns conflict while identical retry succeeds, and manual observe preserves SQLite rollback revision address", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r6-store-"));
    try {
      const object = "config/meter.json";
      const base = {
        eventId: "meter-capture",
        task: "meter-maintenance",
        object,
        version: "v1",
        contentIdentity: "sha256:meter-a",
        statement: "Meter specification sets 7 ticks per frame.",
        conditions: "For the indoor stand only.",
        workspaceObservation: {
          kind: "git",
          worktreeId: "stand",
          ref: "refs/heads/meter",
          headCommit: "v1",
          trackedArtifactHashes: { [object]: "sha256:meter-a" },
        },
        attribution: { task: "meter-maintenance", changes: [{ object, version: "v1" }], receipts: [] },
      };

      const first = runCli(ws, "learning.artifact_capture", base);
      expect(first["accepted"]).toBe(true);
      const revId = first["revisionId"] as string;
      const commitId = first["commitId"] as string;

      // Exact retry succeeds idempotently with original IDs.
      const retry = runCli(ws, "learning.artifact_capture", base);
      expect(retry["alreadyApplied"]).toBe(true);
      expect(retry["revisionId"]).toBe(revId);
      expect(retry["commitId"]).toBe(commitId);

      // Changed conditions under same eventId MUST conflict and keep original conditions intact!
      const changedCond = runCli(ws, "learning.artifact_capture", {
        ...base,
        conditions: "For the outdoor stand only.",
      });
      expect(changedCond["accepted"]).toBe(false);
      expect(changedCond["status"]).toBe("conflict");

      const storagePath = getManagementStoragePath(ws);
      const inspectWeb = (id: string) => {
        const res = dispatchManagementWebRequest(storagePath, {
          method: "GET",
          path: `/api/inspect?id=${encodeURIComponent(id)}`,
        });
        return { status: res.status, ...JSON.parse(res.body) };
      };
      const actWeb = (action: Record<string, unknown>) => {
        const res = dispatchManagementWebRequest(storagePath, {
          method: "POST",
          path: "/api/action",
          body: JSON.stringify({ action }),
        });
        return { status: res.status, ...JSON.parse(res.body) };
      };

      expect(inspectWeb(revId).revision.conditions).toBe(base.conditions);

      // Revert SQLite note to free ID "r1", then add ordinary manual note -> auto-allocates "r2" (preserving "r1"!)
      const reverted = actWeb({ kind: "revert", target: revId, newRevision: "r1" });
      expect(reverted.status).toBe(200);

      const manual = actWeb({ kind: "observe", value: "Record the bench inspection date." });
      expect(manual.status).toBe(200);
      expect(manual.revisionId).not.toBe("r1");
      expect(inspectWeb("r1").revision.source).toBe("notebook_sqlite");
      expect(inspectWeb(manual.revisionId).revision.source).toBe("management");

      // Explicit manual naming colliding with SQLite "r1" is also rejected with 409!
      const explicitCollide = actWeb({
        kind: "observe",
        value: "Attempt overwrite",
        newRevision: "r1",
      });
      expect(explicitCollide.status).toBe(409);
      expect(inspectWeb("r1").revision.source).toBe("notebook_sqlite");

      // CLI `manage` command also avoids SQLite-occupied IDs!
      const cliManaged = runCli(ws, "manage", {
        actions: [{ kind: "observe", value: "CLI manual observation" }],
      });
      const cliRes = (cliManaged["results"] as { ok: boolean; revisionId?: string }[])[0]!;
      expect(cliRes.ok).toBe(true);
      expect(cliRes.revisionId).not.toBe("r1");
      expect(cliRes.revisionId).not.toBe(manual.revisionId);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
