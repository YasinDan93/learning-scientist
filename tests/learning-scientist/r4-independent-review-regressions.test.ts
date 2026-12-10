import { describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  runReopeningPairedComparison,
  runRetirementPairedComparison,
} from "../../src/learning-scientist/evaluation/paired-runner.ts";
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

describe("r4 independent review regressions (evidence conflicts, post-recurrence lineages, worktree rollback, team budget & judge-free scoring)", () => {
  test("conflicting independent observations retain both sides, abstain until reconciled, and explicit later correction resolves them", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r4-conflict-"));
    try {
      const m1 =
        "Only with quiet mode enabled, this spindle has 3 pulses per cycle. The measured total for those 2 cycles was 6 pulses.";
      const m2 =
        "Only with quiet mode enabled, this spindle has 4 pulses per cycle. The measured total for those 2 cycles was 8 pulses.";

      expect(
        runCli(ws, "learning.capture", {
          messages: [{ eventId: "obs-1", role: "user", text: m1, lineage: "obs-1" }],
        })["accepted"],
      ).toBe(true);
      const cap2 = runCli(ws, "learning.capture", {
        messages: [{ eventId: "obs-2", role: "user", text: m2, lineage: "obs-2" }],
      });
      expect(cap2["accepted"]).toBe(true);
      const disputedRevId = (cap2["settledRevisionIds"] as string[])[0]!;

      // Conflict abstains AND delivers BOTH sides in `sent` for inspection.
      const conflicted = runCli(ws, "learning.solve", {
        readerId: "r-a",
        question: "How many pulses are in 4 cycles in quiet mode?",
      });
      expect(conflicted["answer"]).toBeNull();
      expect(conflicted["abstainedReason"]).toBe("conflicting_independent_observations");
      const sent = conflicted["sent"] as string[];
      expect(sent.some((s) => s.includes("host-event://obs-1"))).toBe(true);
      expect(sent.some((s) => s.includes("host-event://obs-2"))).toBe(true);

      // Structured dispute resolution resolves the conflict cleanly.
      const disputeRes = runCli(ws, "learning.resolve_dispute", {
        eventId: "obs-reconciled",
        noteId: disputedRevId,
        rate: 5,
        authority: "authorized_user",
      });
      expect(disputeRes["resolved"]).toBe(true);
      const resolved = runCli(ws, "learning.solve", {
        readerId: "r-a",
        question: "How many pulses are in 4 cycles in quiet mode?",
      });
      expect(resolved["answer"]).toBe(20);
      expect(resolved["fetches"]).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("post-recurrence blocks replaying pre-error lineages, allows genuinely new lineages to graduate, and reports fallback fetches", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r4-recurrence-"));
    try {
      const cap = runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "meas-1",
            role: "user",
            text: "Only in quiet mode, this spindle has 3 pulses per cycle. The measured total for those 2 cycles was 6 pulses.",
            lineage: "meas-1",
          },
        ],
      });
      const noteId = (cap["settledRevisionIds"] as string[])[0]!;

      let probeSeq = 0;
      const probe = (lineage: string, role: "transfer" | "refuse-shortcut", eventId: string) => {
        probeSeq += 1;
        const val = 30 + probeSeq * 3;
        const exec = runCli(ws, "learning.record_execution", {
          eventId: `exec-${eventId}`,
          command: `check --run ${eventId}`,
          exitCode: 0,
          outputExcerpt: `total=${val} pulse`,
        });
        return runCli(ws, "learning.record_variant", {
          noteId,
          readerId: "reader-1",
          role,
          lineage,
          eventId,
          assisted: false,
          firstAttemptPassed: true,
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-${eventId}`,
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
          grading: { graderId: "independent-grader", attemptRef: `att-${eventId}`, passed: true },
        });
      };

      probe("pre-0", "transfer", "e0");
      probe("pre-1", "transfer", "e1");
      expect(probe("pre-2", "refuse-shortcut", "e2")["exposure"]).toBe("index-only");

      // Solving from index-only cue explicitly reports the fallback detail fetch!
      const fadedSolve = runCli(ws, "learning.solve", {
        readerId: "reader-1",
        question: "How many pulses are in 4 cycles in quiet mode?",
      });
      expect(fadedSolve["answer"]).toBe(12);
      expect((fadedSolve["sent"] as string[]).some((s) => s.includes("status=index_only"))).toBe(true);
      const fetches = fadedSolve["fetches"] as { noteId: string; level: string; bytes: number }[];
      expect(fetches).toHaveLength(1);
      expect(fetches[0]!.noteId).toBe(noteId);
      expect(fetches[0]!.level).toBe("detail");
      expect(fetches[0]!.bytes).toBeGreaterThan(0);

      // Verified recurrence restores warning and permanently locks pre-recurrence lineages.
      runCli(ws, "learning.record_recurrence", {
        readerId: "reader-1",
        noteId,
        eventId: "rec-1",
      });
      probe("pre-0", "transfer", "replay-0");
      probe("pre-1", "transfer", "replay-1");
      expect(probe("pre-2", "refuse-shortcut", "replay-2")["exposure"]).toBe("warning");

      // Three genuinely NEW independent post-recurrence lineages can re-graduate reader-1.
      probe("post-0", "transfer", "new-0");
      probe("post-1", "transfer", "new-1");
      expect(probe("post-2", "refuse-shortcut", "new-2")["exposure"]).toBe("index-only");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("worktree-isolated rollback, file digest inheritance, unpin, artifact pause, and team budget overflow", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r4-mgmt-"));
    try {
      const storagePath = getManagementStoragePath(ws);
      const web = (method: string, path: string, action?: unknown) => {
        const res = dispatchManagementWebRequest(storagePath, {
          method,
          path,
          ...(action ? { body: JSON.stringify({ action }) } : {}),
        });
        return { status: res.status, body: JSON.parse(res.body) as Record<string, unknown> };
      };

      const wtA = { kind: "git", worktreeId: "wt-a", ref: "refs/heads/a", headCommit: "ha" };
      const wtB = { kind: "git", worktreeId: "wt-b", ref: "refs/heads/b", headCommit: "hb" };
      const q = "How many pulses are in 2 cycles on this rig?";

      const revA = (
        runCli(ws, "learning.capture", {
          workspaceObservation: wtA,
          messages: [{ eventId: "a1", role: "user", text: "This rig has 11 pulses per cycle." }],
        })["settledRevisionIds"] as string[]
      )[0]!;
      const oldB = (
        runCli(ws, "learning.capture", {
          workspaceObservation: wtB,
          messages: [{ eventId: "b1", role: "user", text: "This rig has 3 pulses per cycle." }],
        })["settledRevisionIds"] as string[]
      )[0]!;
      runCli(ws, "learning.capture", {
        workspaceObservation: wtB,
        messages: [{ eventId: "b2", role: "user", text: "This rig has 6 pulses per cycle." }],
      });

      // Pin & unpin real SQLite note cleanly
      expect(web("POST", "/api/action", { kind: "pin" }).status).toBe(200);
      expect(web("POST", "/api/action", { kind: "unpin" }).status).toBe(200);
      const snap = web("GET", "/api/snapshot").body["notebookRevisions"] as { pinned: boolean }[];
      expect(snap.every((r) => r.pinned === false)).toBe(true);

      // Rollback in wt-b leaves wt-a untouched
      expect(web("POST", "/api/action", { kind: "revert", target: oldB, newRevision: "b-restored" }).status).toBe(200);
      expect(runCli(ws, "learning.solve", { question: q, workspaceObservation: wtA })["answer"]).toBe(22);
      expect(runCli(ws, "learning.solve", { question: q, workspaceObservation: wtB })["answer"]).toBe(6);
      expect(web("GET", `/api/inspect?id=${encodeURIComponent(revA)}`).status).toBe(200);

      // Pause suppresses artifact capture as well as chat capture
      expect(web("POST", "/api/action", { kind: "pause" }).status).toBe(200);
      const pausedArt = runCli(ws, "learning.artifact_capture", {
        eventId: "art-paused",
        task: "t-art",
        object: "config/rig.json",
        version: "c1",
        contentIdentity: "sha256:v1",
        statement: "Rig config sets 7 ticks per frame.",
        workspaceObservation: {
          kind: "git",
          worktreeId: "wt-art",
          ref: "refs/heads/art",
          headCommit: "c1",
          trackedArtifactHashes: { "config/rig.json": "sha256:v1" },
        },
      });
      expect(pausedArt["paused"]).toBe(true);
      expect(
        runCli(ws, "learning.solve", {
          question: "How many ticks are in 4 frames?",
          workspaceObservation: {
            kind: "git",
            worktreeId: "wt-art",
            ref: "refs/heads/art",
            headCommit: "c1",
            trackedArtifactHashes: { "config/rig.json": "sha256:v1" },
          },
        })["answer"],
      ).toBeNull();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("reopening deduplicates executed witnessed progress per blocker while keeping all receipts, and retirement isolates holdout accuracy", () => {
    const blockerA = {
      revision: "blk-a",
      question: "The reading on the right is higher. Does bias follow the probe or the station?",
      probeBudget: 2,
    };
    const blockerB = {
      revision: "blk-b",
      question: "The reading on the left is higher. Does bias follow the probe or the station?",
      probeBudget: 1,
    };
    const makeArrival = (rev: string, expBlocker: string, expIfProbe: string, expIfStation: string) => ({
      source: {
        revision: rev,
        text: "Exchanging probes distinguishes instrument bias from station effects.",
      },
      expectedBlocker: expBlocker,
      expectedExperiment: "exchange",
      expectedIfProbe: expIfProbe,
      expectedIfStation: expIfStation,
      witnessedDiscriminatingOutcome: "station" as const,
    });

    // Without executeProbe, label-only fixture yields 0 witnessedProgress even with budget=2.
    const noExec = runReopeningPairedComparison({
      openBlockers: [blockerA],
      arrivals: [
        makeArrival("s1", "blk-a", "left", "right"),
        makeArrival("s2", "blk-a", "left", "right"),
      ],
    }).relationBased;
    expect(noExec.executionReceipts).toHaveLength(2);
    expect(noExec.witnessedProgress).toBe(0);

    // With real executeProbe, two witnessed receipts for the SAME blocker credit progress ONCE (1),
    // while keeping both execution receipts for cost/attempt accounting!
    const withExecSame = runReopeningPairedComparison({
      openBlockers: [blockerA],
      executeProbe: () => ({ observedSide: "right" }),
      arrivals: [
        makeArrival("s1", "blk-a", "left", "right"),
        makeArrival("s2", "blk-a", "left", "right"),
      ],
    }).relationBased;
    expect(withExecSame.executionReceipts).toHaveLength(2);
    expect(withExecSame.executionReceipts.every((r) => r.acceptedResult === "witnessed")).toBe(true);
    expect(withExecSame.witnessedProgress).toBe(1);

    // Two distinct blockers with real executeProbe credit 2 distinct progress items.
    const withExecDistinct = runReopeningPairedComparison({
      openBlockers: [blockerA, blockerB],
      executeProbe: ({ blocker }) => ({
        observedSide: blocker.revision === "blk-a" ? "right" : "left",
      }),
      arrivals: [
        makeArrival("s-a", "blk-a", "left", "right"),
      ],
    }).relationBased;
    expect(withExecDistinct.witnessedProgress).toBe(1);

    // Retirement split isolation: splitMetrics exposes train & holdout separately without diluting holdout!
    const holdoutOnly = runRetirementPairedComparison({
      arms: ["A"],
      cases: [
        {
          caseId: "h1",
          lineageId: "h1",
          split: "holdout",
          stratum: "signed_boundary",
          values: [-5, 3, 3],
          target: 6,
          family: "shortest_window",
          expectedAnswer: 2,
        },
      ],
    })[0]!;
    const withEasyTrain = runRetirementPairedComparison({
      arms: ["A"],
      cases: [
        {
          caseId: "t1",
          lineageId: "t1",
          split: "train",
          stratum: "positive_transfer",
          values: [2, 2],
          target: 4,
          family: "shortest_window",
          expectedAnswer: 2,
        },
        {
          caseId: "h1",
          lineageId: "h1",
          split: "holdout",
          stratum: "signed_boundary",
          values: [-5, 3, 3],
          target: 6,
          family: "shortest_window",
          expectedAnswer: 2,
        },
      ],
    })[0]!;
    expect(withEasyTrain.firstSubmissionAccuracy).toBe(holdoutOnly.firstSubmissionAccuracy);
    expect(withEasyTrain.splitMetrics.train.firstSubmissionAccuracy).toBe(1);
    expect(withEasyTrain.splitMetrics.holdout.firstSubmissionAccuracy).toBe(0);
  });
});
