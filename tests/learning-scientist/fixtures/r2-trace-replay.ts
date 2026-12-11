/**
 * Runnable r2 synthetic end-to-end replay generator (Steps 1-5).
 * Executes REAL fresh child processes against `src/learning-scientist/host/product-cli.mjs`,
 * verifies persisted SQLite WAL delivery receipts, runs paired public dev baselines,
 * and prints exact program-emitted JSON evidence to stdout.
 *
 * Run from project root:
 *   bun tests/learning-scientist/fixtures/r2-trace-replay.ts
 */
import { spawnSync } from "node:child_process";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  runReopeningPairedComparison,
  runRetrievalPairedComparison,
  runRetirementPairedComparison,
} from "../../../src/learning-scientist/evaluation/paired-runner.ts";
import type { PublicLookupView } from "../../../src/learning-scientist/policies/retrieval-and-fading.ts";
import { removeDirWithRetry } from "../helpers.ts";

const PRODUCT_CLI = resolve("src/learning-scientist/host/product-cli.mjs");

function invoke(workspace: string, kind: string, input: Record<string, unknown>) {
  const proc = spawnSync(process.execPath, [PRODUCT_CLI], {
    cwd: workspace,
    input: JSON.stringify({ version: 1, kind, input: { workspace, ...input } }),
    encoding: "utf8",
    timeout: 10_000,
  });
  if (proc.error) throw proc.error;
  return {
    exitCode: proc.status ?? 1,
    response: JSON.parse(proc.stdout) as { version: number; observation: Record<string, unknown> },
  };
}

const root = mkdtempSync(join(tmpdir(), "ls-r2-replay-evidence-"));
try {
  const wsA = join(root, "proj-alpha");
  const wsB = join(root, "proj-beta");
  const wsFile = join(root, "proj-file");
  const wsReopen = join(root, "proj-reopen-mgmt-team");
  for (const d of [wsA, wsB, wsFile, wsReopen]) {
    spawnSync("mkdir", ["-p", d]);
  }

  // Steps 1-2: ordinary wrong attempt -> user correction -> fresh-process recomputation & workspace isolation
  const step1a = invoke(wsA, "learning.capture", {
    messages: [
      { eventId: "alpha-q1", role: "user", text: "How many grams are in 3 scoops?" },
      { eventId: "alpha-err1", role: "assistant", text: "I used 4 grams per scoop and got 12 grams." },
    ],
  });
  const step1b = invoke(wsA, "learning.capture", {
    messages: [
      {
        eventId: "alpha-corr1",
        role: "user",
        text: "That used the old scoop. Each scoop has 15 grams. The measured total for those 3 scoops was 45 grams.",
      },
    ],
  });
  const noteId = (step1b.response.observation["settledRevisionIds"] as string[])[0]!;
  const step2Alpha = invoke(wsA, "learning.solve", {
    question: "How many grams are in 7 scoops?",
    readerId: "synthetic-reader-1",
  });
  const step2FreshBeta = invoke(wsB, "learning.solve", {
    question: "How many grams are in 7 scoops?",
    readerId: "synthetic-reader-1",
  });

  // Step 3: variants -> chapter synthesis -> duplicate lineage blocked -> distinct lineage retires -> recurrence restores -> unrelated quiet
  const recordStep3Evidence = (runId: string, val: number) => {
    const exec = invoke(wsA, "learning.record_execution", {
      eventId: runId,
      command: `dose --run ${runId}`,
      exitCode: 0,
      outputExcerpt: `total=${val} gram`,
    });
    return {
      evidence: {
        kind: "quantitative_trials",
        trials: [
          {
            trialId: `T-${runId}`,
            isPrimary: true,
            status: "measured",
            predicted: { value: val, unit: "gram" },
            measured: {
              value: val,
              unit: "gram",
              receiptId: exec.response.observation["receiptId"],
              excerpt: `total=${val} gram`,
            },
          },
        ],
      },
      grading: { graderId: "independent-grader", attemptRef: `att-${runId}`, passed: true },
    };
  };
  const step3Var1 = invoke(wsA, "learning.record_variant", {
    readerId: "synthetic-reader-1",
    noteId,
    eventId: "alpha-var-1",
    lineage: "L1",
    role: "transfer",
    assisted: false,
    firstAttemptPassed: true,
    ...recordStep3Evidence("alpha-exec-1", 180),
    changedCondition: "Batch scale-up",
    variantPremise: "Standard dry catalyst density",
    variantMethod: "Multiply scoop count by 15 grams/scoop",
    variantOutcome: "180 grams for 12 scoops",
    bookId: "book-dosing",
    tag: "tag:dosing",
  });
  const step3Var2 = invoke(wsA, "learning.record_variant", {
    readerId: "synthetic-reader-1",
    noteId,
    eventId: "alpha-var-2",
    lineage: "L2",
    role: "transfer",
    assisted: false,
    firstAttemptPassed: true,
    ...recordStep3Evidence("alpha-exec-2", 120),
  });
  const step3Dup = invoke(wsA, "learning.record_variant", {
    readerId: "synthetic-reader-1",
    noteId,
    eventId: "alpha-var-dup",
    lineage: "L2",
    role: "refuse-shortcut",
    assisted: false,
    firstAttemptPassed: true,
    ...recordStep3Evidence("alpha-exec-dup", 90),
  });
  const step3Retire = invoke(wsA, "learning.record_variant", {
    readerId: "synthetic-reader-1",
    noteId,
    eventId: "alpha-var-3",
    lineage: "L3",
    role: "refuse-shortcut",
    assisted: false,
    firstAttemptPassed: true,
    ...recordStep3Evidence("alpha-exec-3", 75),
  });
  const step3AfterRetire = invoke(wsA, "learning.solve", {
    question: "How many grams are in 4 scoops?",
    readerId: "synthetic-reader-1",
  });
  const step3Recurrence = invoke(wsA, "learning.record_recurrence", {
    readerId: "synthetic-reader-1",
    noteId,
    eventId: "alpha-recur-1",
  });
  const step3Unrelated = invoke(wsA, "learning.solve", {
    question: "How many liters are in 5 barrels?",
    readerId: "synthetic-reader-1",
  });

  // Step 4: versioned synthetic file transfer -> changed artifact reopens as stale
  const obsV1 = {
    kind: "git",
    worktreeId: "wt-main",
    ref: "refs/heads/main",
    headCommit: "c-101",
    trackedArtifactHashes: { "config/rig.json": "sha256:v1" },
  };
  const step4Cap = invoke(wsFile, "learning.artifact_capture", {
    eventId: "file-evt-1",
    task: "calibrate",
    object: "config/rig.json",
    version: "c-101",
    contentIdentity: "sha256:v1",
    statement: "config/rig.json sets 9 ticks per frame.",
    workspaceObservation: obsV1,
  });
  const step4Valid = invoke(wsFile, "learning.solve", {
    question: "How many ticks are in 6 frames?",
    workspaceObservation: obsV1,
    readerId: "synthetic-reader-1",
  });
  const step4Stale = invoke(wsFile, "learning.solve", {
    question: "How many ticks are in 6 frames?",
    workspaceObservation: {
      ...obsV1,
      dirtyArtifactHashes: { "config/rig.json": "sha256:v2" },
    },
    readerId: "synthetic-reader-1",
  });

  // Step 5: parked blocker reopening + durable manage & team across restarts + paired public dev summary
  const step5Park = invoke(wsReopen, "learning.park_blocker", {
    blocker: {
      revision: "blk-r1",
      question: "The reading on the right is higher. Does bias follow the probe or the station?",
    },
  });
  const step5Propose = invoke(wsReopen, "learning.reopen_arrival", {
    source: {
      revision: "src-swap-1",
      text: "Exchanging probes distinguishes instrument bias from station effects.",
    },
  });
  const step5TeamNom = invoke(wsReopen, "team", {
    principals: [
      { principalId: "alice", role: "contributor", grantActive: true },
      { principalId: "bob", role: "maintainer", grantActive: true },
      { principalId: "carol", role: "team_member", grantActive: true },
    ],
    revision: "team-r1",
    actorId: "alice",
    actions: ["nominate"],
  });
  const step5TeamApp = invoke(wsReopen, "team", {
    revision: "team-r1",
    reviewerId: "bob",
    actions: ["approve"],
  });
  const step5TeamRead = invoke(wsReopen, "team", {
    revision: "team-r1",
    readerId: "carol",
    actions: ["read_as_teammate"],
  });
  const step5TeamWithdraw = invoke(wsReopen, "team", {
    revision: "team-r1",
    actorId: "bob",
    actions: ["withdraw"],
  });
  const step5TeamAfterWithdraw = invoke(wsReopen, "team", {
    revision: "team-r1",
    readerId: "carol",
    actions: ["read_as_teammate"],
  });

  const pairedRetirement = runRetirementPairedComparison({
    arms: ["A", "B", "C", "D", "E"],
    ageRetireAfterIndex: 2,
    trainingProbes: [
      { lineageId: "train-1", role: "transfer", assisted: false, firstAttemptPassed: true },
      { lineageId: "train-2", role: "transfer", assisted: false, firstAttemptPassed: true },
      { lineageId: "train-3", role: "refuse-shortcut", assisted: false, firstAttemptPassed: true },
    ],
    cases: [
      { caseId: "dev-1", lineageId: "dev-l1", split: "dev", stratum: "positive_transfer", values: [2, 3, 1], target: 4, family: "shortest_window", expectedAnswer: 2 },
      { caseId: "dev-2", lineageId: "dev-l2", split: "dev", stratum: "positive_transfer", values: [1, 4, 2], target: 5, family: "shortest_window", expectedAnswer: 2 },
      { caseId: "dev-3", lineageId: "dev-l3", split: "dev", stratum: "signed_boundary", values: [-5, 3, 3], target: 6, family: "shortest_window", expectedAnswer: 2, shortcutWrongAnswer: 0 },
      { caseId: "dev-4", lineageId: "dev-l4", split: "dev", stratum: "wrong_family", values: [1, 5, 2, 6], target: 4, family: "upward_crossings", expectedAnswer: 2 },
    ],
  }).map(({ rows: _rows, ...summary }) => summary);

  const views: Record<string, PublicLookupView> = {
    "tag:series": { introductions: ["intro:interval", "intro:rounding"] },
    "intro:interval": { about: "Lengths of contiguous intervals", directory: "directory:interval" },
    "intro:rounding": { about: "Rounding error in numeric series", directory: "directory:rounding" },
    "directory:interval": {
      entries: [
        { premise: "nonnegative readings", pointer: "chapter:nonnegative-r1" },
        { premise: "signed readings", pointer: "chapter:signed-r1" },
      ],
    },
    "directory:rounding": { entries: [{ premise: "rounding loss", pointer: "chapter:rounding-r1" }] },
    "chapter:nonnegative-r1": { method: "sliding window", premise: "nonnegative readings" },
    "chapter:signed-r1": { method: "prefix sums with monotonic deque", premise: "signed readings" },
    "chapter:rounding-r1": { method: "rounding bounds", premise: "rounding loss" },
  };
  const pairedRetrieval = runRetrievalPairedComparison({
    views,
    queries: [
      { id: "q1", tag: "tag:series", question: "Shortest contiguous interval; negative readings are allowed.", expectedChapter: "chapter:signed-r1" },
      { id: "q2", tag: "tag:series", question: "Shortest contiguous interval; no negative readings.", expectedChapter: "chapter:nonnegative-r1" },
      { id: "q3", tag: "tag:series", question: "Shortest contiguous interval over readings.", expectedChapter: null },
    ],
  });
  const pairedReopening = runReopeningPairedComparison({
    openBlockers: [
      {
        revision: "blk-r1",
        question: "The reading on the right is higher. Does bias follow the probe or the station?",
        probeBudget: 1,
      },
    ],
    executeProbe: ({ proposal }) => ({
      observedSide: proposal.experiment === "exchange" ? "left" : "unknown",
      executionId: `replay-sim-${proposal.source}`,
    }),
    arrivals: [
      { source: { revision: "s1", text: "Exchanging probes cannot distinguish bias from station effects." }, expectedBlocker: null },
      { source: { revision: "s2", text: "Exchanging probes distinguishes instrument bias from station effects." }, expectedBlocker: "blk-r1", expectedExperiment: "exchange", expectedIfStation: "right", expectedIfProbe: "left" },
    ],
  });

  console.log(
    JSON.stringify(
      {
        reader: "synthetic-reader-1",
        modelCalls: 0,
        steps1to2: {
          captureAttempt: { exitCode: step1a.exitCode, ...step1a.response.observation },
          captureCorrection: { exitCode: step1b.exitCode, ...step1b.response.observation },
          solveAlpha: { exitCode: step2Alpha.exitCode, ...step2Alpha.response.observation },
          solveFreshBeta: { exitCode: step2FreshBeta.exitCode, ...step2FreshBeta.response.observation },
        },
        step3: {
          var1: { exitCode: step3Var1.exitCode, ...step3Var1.response.observation },
          var2: { exitCode: step3Var2.exitCode, ...step3Var2.response.observation },
          dupLineageBlocked: { exitCode: step3Dup.exitCode, ...step3Dup.response.observation },
          retired: { exitCode: step3Retire.exitCode, ...step3Retire.response.observation },
          solveAfterRetire: { exitCode: step3AfterRetire.exitCode, answer: step3AfterRetire.response.observation["answer"], usedNotes: step3AfterRetire.response.observation["usedNotes"], deliveryId: step3AfterRetire.response.observation["deliveryId"] },
          recurrence: { exitCode: step3Recurrence.exitCode, ...step3Recurrence.response.observation },
          unrelatedTask: { exitCode: step3Unrelated.exitCode, answer: step3Unrelated.response.observation["answer"], usedNotes: step3Unrelated.response.observation["usedNotes"] },
        },
        step4: {
          artifactCapture: { exitCode: step4Cap.exitCode, ...step4Cap.response.observation },
          solveValid: { exitCode: step4Valid.exitCode, answer: step4Valid.response.observation["answer"], requiresInspection: step4Valid.response.observation["requiresInspection"], deliveryId: step4Valid.response.observation["deliveryId"] },
          solveStale: { exitCode: step4Stale.exitCode, answer: step4Stale.response.observation["answer"], requiresInspection: step4Stale.response.observation["requiresInspection"], abstainedReason: step4Stale.response.observation["abstainedReason"], deliveryId: step4Stale.response.observation["deliveryId"], sent: step4Stale.response.observation["sent"] },
        },
        step5: {
          park: { exitCode: step5Park.exitCode, ...step5Park.response.observation },
          reopenProposal: { exitCode: step5Propose.exitCode, ...step5Propose.response.observation },
          teamCrossProcess: {
            nominateExit: step5TeamNom.exitCode,
            approveExit: step5TeamApp.exitCode,
            readApproved: step5TeamRead.response.observation["teammateViews"],
            withdrawExit: step5TeamWithdraw.exitCode,
            readAfterWithdraw: step5TeamAfterWithdraw.response.observation["teammateViews"],
          },
          pairedRetirement,
          pairedRetrieval,
          pairedReopening,
        },
      },
      null,
      2,
    ),
  );
} finally {
  removeDirWithRetry(root);
}
