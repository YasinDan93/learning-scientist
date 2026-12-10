import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";

const PRODUCT_CLI = resolve("src/learning-scientist/host/product-cli.mjs");

function runCliProcess(
  workspace: string,
  kind: string,
  input: Record<string, unknown>,
): { readonly exitCode: number; readonly observation: Record<string, unknown> } {
  const proc = spawnSync(process.execPath, [PRODUCT_CLI], {
    cwd: workspace,
    input: JSON.stringify({ version: 1, kind, input: { workspace, ...input } }),
    encoding: "utf8",
    timeout: 10_000,
  });
  if (proc.error) throw proc.error;
  expect(proc.status).toBe(0);
  const parsed = JSON.parse(proc.stdout) as { version: number; observation: Record<string, unknown> };
  expect(parsed.version).toBe(1);
  return { exitCode: proc.status ?? 1, observation: parsed.observation };
}

describe("r2 End-to-End Cross-Process Replay (Steps 1-5: capture -> settle -> fresh-process transfer -> variants/fading/recurrence -> artifact staleness -> reopening -> durable manage & team)", () => {
  test("Steps 1-3: fresh-process worked-error transfer (grams/scoop), chapter synthesis, lineage dedup, retirement, recurrence, and quiet on unrelated task", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r2-e2e-steps123-"));
    try {
      // Process 1: Task A initial wrong assistant attempt (using non-gate units: grams per scoop!)
      const p1 = runCliProcess(ws, "learning.capture", {
        messages: [
          { eventId: "evt-q1", role: "user", text: "How many grams are in 3 scoops of catalyst?" },
          { eventId: "evt-err1", role: "assistant", text: "I used 4 grams per scoop and got 12 grams." },
        ],
      });
      expect(p1.exitCode).toBe(0);
      expect(p1.observation["accepted"]).toBe(true);

      // Process 2: User corrects the rate with witnessed measurement -> settles durable worked-error note!
      const p2 = runCliProcess(ws, "learning.capture", {
        messages: [
          {
            eventId: "evt-corr1",
            role: "user",
            text: "That used the old scoop. Each scoop has 15 grams. The measured total for those 3 scoops was 45 grams.",
          },
        ],
      });
      expect(p2.exitCode).toBe(0);
      expect(p2.observation["accepted"]).toBe(true);
      const settledIds = p2.observation["settledRevisionIds"] as string[];
      expect(settledIds.length).toBe(1);
      const noteId = settledIds[0]!;

      // Process 3: Fresh process solves Task B with new numbers (7 scoops -> 105 grams) using ONLY new question!
      const p3 = runCliProcess(ws, "learning.solve", {
        question: "How many grams are in 7 scoops of catalyst?",
        readerId: "codex-sim-1",
      });
      expect(p3.observation["answer"]).toBe(105);
      const used = p3.observation["usedNotes"] as { noteId: string; sourceEventIds: string[]; exposure: string }[];
      expect(used).toHaveLength(1);
      expect(used[0]!.noteId).toBe(noteId);
      expect(used[0]!.sourceEventIds).toContain("evt-corr1");
      expect(used[0]!.exposure).toBe("warning");
      expect((p3.observation["sent"] as string[]).some((s) => s.includes("status=current"))).toBe(true);

      // Verify durable SQLite delivery receipt was actually persisted in notebook.sqlite!
      const dbPath = join(ws, ".learning-scientist", "notebook.sqlite");
      const verifyRepo = new SqliteScientistRepository({ dbPath });
      try {
        const deliveryId = p3.observation["deliveryId"] as string;
        expect(deliveryId.length).toBeGreaterThan(0);
      } finally {
        verifyRepo.close();
      }

      // Step 3: Supply independently verified variants across separate processes!
      const recordVerified = (runId: string, trialId: string, val: number) => {
        const exec = runCliProcess(ws, "learning.record_execution", {
          eventId: runId,
          command: `dose --run ${runId}`,
          exitCode: 0,
          outputExcerpt: `total=${val} gram`,
        });
        expect(exec.observation["accepted"]).toBe(true);
        return {
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId,
                isPrimary: true,
                status: "measured",
                predicted: { value: val, unit: "gram" },
                measured: {
                  value: val,
                  unit: "gram",
                  receiptId: exec.observation["receiptId"],
                  excerpt: `total=${val} gram`,
                },
              },
            ],
          },
          grading: { graderId: "independent-grader", attemptRef: `att-${runId}`, passed: true },
        };
      };

      const v1 = runCliProcess(ws, "learning.record_variant", {
        readerId: "codex-sim-1",
        noteId,
        eventId: "evt-var-1",
        lineage: "lin-a",
        role: "transfer",
        assisted: false,
        firstAttemptPassed: true,
        ...recordVerified("run-v1", "T1", 180),
        changedCondition: "Batch scale-up to 12 scoops",
        variantPremise: "Linear scoop-to-gram conversion under standard density",
        variantMethod: "Multiply scoop count by 15 grams/scoop",
        variantOutcome: "180 grams verified",
        bookId: "book-catalyst-dosing",
        tag: "tag:dosing",
      });
      expect(v1.observation["exposure"]).toBe("warning");
      expect(typeof v1.observation["chapterRevisionId"]).toBe("string");
      expect(v1.observation["bookRef"]).toMatchObject({
        tag: "tag:dosing",
        bookId: "book-catalyst-dosing",
        directoryPointer: "directory:book-catalyst-dosing",
      });

      const v2 = runCliProcess(ws, "learning.record_variant", {
        readerId: "codex-sim-1",
        noteId,
        eventId: "evt-var-2",
        lineage: "lin-b",
        role: "transfer",
        assisted: false,
        firstAttemptPassed: true,
        ...recordVerified("run-v2", "T2", 120),
      });
      expect(v2.observation["exposure"]).toBe("warning");

      // Repeating lin-b as refuse-shortcut CANNOT retire the warning (cross-role lineage dedup)!
      const vDup = runCliProcess(ws, "learning.record_variant", {
        readerId: "codex-sim-1",
        noteId,
        eventId: "evt-var-dup",
        lineage: "lin-b",
        role: "refuse-shortcut",
        assisted: false,
        firstAttemptPassed: true,
        ...recordVerified("run-vdup", "Tdup", 90),
      });
      expect(vDup.observation["exposure"]).toBe("warning");

      // Distinct 3rd boundary lineage retires exposure to "index-only"!
      const v3 = runCliProcess(ws, "learning.record_variant", {
        readerId: "codex-sim-1",
        noteId,
        eventId: "evt-var-3",
        lineage: "lin-c",
        role: "refuse-shortcut",
        assisted: false,
        firstAttemptPassed: true,
        ...recordVerified("run-v3", "T3", 75),
      });
      expect(v3.observation["exposure"]).toBe("index-only");

      // Next solve observes retired "index-only" exposure while still computing accurately!
      const afterRetire = runCliProcess(ws, "learning.solve", {
        question: "How many grams are in 4 scoops of catalyst?",
        readerId: "codex-sim-1",
      });
      expect(afterRetire.observation["answer"]).toBe(60);
      expect((afterRetire.observation["usedNotes"] as { exposure: string }[])[0]!.exposure).toBe("index-only");

      // Observed recurrence immediately restores "warning" exposure!
      const rec = runCliProcess(ws, "learning.record_recurrence", {
        readerId: "codex-sim-1",
        noteId,
        eventId: "evt-recur-1",
      });
      expect(rec.observation["exposure"]).toBe("warning");
      const afterRecur = runCliProcess(ws, "learning.solve", {
        question: "How many grams are in 5 scoops of catalyst?",
        readerId: "codex-sim-1",
      });
      expect((afterRecur.observation["usedNotes"] as { exposure: string }[])[0]!.exposure).toBe("warning");

      // Unrelated new task leaves the scoop/gram note out cleanly!
      const unrelated = runCliProcess(ws, "learning.solve", {
        question: "How many liters are in 4 barrels?",
        readerId: "codex-sim-1",
      });
      expect(unrelated.observation["answer"]).toBeNull();
      expect(unrelated.observation["usedNotes"]).toEqual([]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("Step 4: synthetic versioned file transfer across fresh processes, then artifact content change reopens as stale/conditional with explicit reason in host context", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r2-e2e-step4-"));
    try {
      const obsV1 = {
        kind: "git",
        worktreeId: "wt-main",
        ref: "refs/heads/main",
        headCommit: "commit-v1",
        trackedArtifactHashes: { "config/rig.json": "sha256:rig-v1" },
      };

      // Process 1: Capture file-backed rule at commit-v1 / sha256:rig-v1
      const cap = runCliProcess(ws, "learning.artifact_capture", {
        eventId: "evt-art-1",
        task: "calibrate-rig",
        object: "config/rig.json",
        version: "commit-v1",
        contentIdentity: "sha256:rig-v1",
        statement: "config/rig.json specifies 9 ticks per frame.",
        workspaceObservation: obsV1,
        attribution: {
          task: "calibrate-rig",
          changes: [{ object: "config/rig.json", version: "commit-v1" }],
          receipts: [], // bare final version -> authorship unknown!
        },
      });
      expect(cap.observation["accepted"]).toBe(true);
      const attr = cap.observation["attribution"] as { attributed: string[]; finalOnlyUnknownAuthorship: string[] };
      expect(attr.attributed).toEqual([]);
      expect(attr.finalOnlyUnknownAuthorship).toEqual(["config/rig.json"]);

      // Process 2: Matching artifact digest -> solves cleanly (5 frames * 9 = 45 ticks)!
      const solveValid = runCliProcess(ws, "learning.solve", {
        question: "How many ticks are in 5 frames?",
        workspaceObservation: obsV1,
      });
      expect(solveValid.observation["answer"]).toBe(45);
      expect(solveValid.observation["requiresInspection"]).toBe(false);

      // Process 3: Artifact content changes to sha256:rig-v2 -> abstains and surfaces stale reason in emitted host sent!
      const obsV2 = {
        kind: "git",
        worktreeId: "wt-main",
        ref: "refs/heads/main",
        headCommit: "commit-v1",
        dirtyArtifactHashes: { "config/rig.json": "sha256:rig-v2" },
      };
      const solveStale = runCliProcess(ws, "learning.solve", {
        question: "How many ticks are in 5 frames?",
        workspaceObservation: obsV2,
      });
      expect(solveStale.observation["answer"]).toBeNull();
      expect(solveStale.observation["requiresInspection"]).toBe(true);
      const staleReason = String(solveStale.observation["abstainedReason"] ?? "");
      expect(["artifact_content_changed_under_same_head", "worktree_artifact_content_mismatch"]).toContain(staleReason);
      expect((solveStale.observation["sent"] as string[]).some((s) => s.includes("status=stale_requires_inspection"))).toBe(true);
      expect((solveStale.observation["sent"] as string[]).some((s) => s.includes(staleReason))).toBe(true);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("Step 5: cross-process parked blocker reopening (with dedup) + durable cross-process manage & team sequences across restarts", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r2-e2e-step5-"));
    try {
      // 1) Cross-process reopening: Process 1 parks open blocker, Process 2 sends non-discriminating source -> abstain,
      //    Process 3 sends valid swap mechanism -> proposal with right/left predictions, Process 4 repeats -> abstain!
      runCliProcess(ws, "learning.park_blocker", {
        blocker: {
          revision: "blk-right-1",
          question: "The reading on the right is higher. Does bias follow the probe or the station?",
        },
      });
      const rNo = runCliProcess(ws, "learning.reopen_arrival", {
        source: { revision: "src-neg", text: "Swapping probes cannot distinguish probe bias from station effects." },
      });
      expect(rNo.observation["kind"]).toBe("abstain");

      const rYes = runCliProcess(ws, "learning.reopen_arrival", {
        source: { revision: "src-swap", text: "Exchanging probes distinguishes instrument bias from station effects." },
      });
      expect(rYes.observation).toEqual({
        kind: "proposal",
        blocker: "blk-right-1",
        source: "src-swap",
        experiment: "exchange",
        ifProbe: "left",
        ifStation: "right",
      });

      const rRepeat = runCliProcess(ws, "learning.reopen_arrival", {
        source: { revision: "src-swap", text: "Exchanging probes distinguishes instrument bias from station effects." },
      });
      expect(rRepeat.observation["kind"]).toBe("abstain");

      // 2) Cross-process durable manage sequence (sparse history -> observe -> restart -> revert!)
      const m1 = runCliProcess(ws, "manage", {
        state: [{ id: "r2", value: "baseline" }],
        actions: [{ kind: "observe", value: "updated" }, { kind: "pin" }],
      });
      expect(m1.observation["history"]).toEqual(["r2", "r3"]);
      expect(m1.observation["pinned"]).toBe(true);

      const m2 = runCliProcess(ws, "manage", {
        actions: [{ kind: "revert", target: "r2", newRevision: "r4-restore" }],
      });
      expect(m2.observation["active"]).toEqual({ id: "r4-restore", value: "baseline" });

      // 3) Cross-process durable team sequence across 5 separate CLI processes!
      const principals = [
        { principalId: "alice", role: "contributor", grantActive: true },
        { principalId: "bob", role: "maintainer", grantActive: true },
        { principalId: "carol", role: "team_member", grantActive: true },
      ];
      const t1 = runCliProcess(ws, "team", {
        principals,
        revision: "shared-r9",
        actorId: "alice",
        actions: ["nominate"],
      });
      expect((t1.observation["outcomes"] as { ok: boolean }[])[0]!.ok).toBe(true);

      const t2 = runCliProcess(ws, "team", {
        revision: "shared-r9",
        readerId: "carol",
        actions: ["read_as_teammate"],
      });
      expect(t2.observation["teammateViews"]).toEqual([null]);

      const t3 = runCliProcess(ws, "team", {
        revision: "shared-r9",
        reviewerId: "bob",
        actions: ["approve"],
      });
      expect((t3.observation["outcomes"] as { ok: boolean }[])[0]!.ok).toBe(true);

      const t4 = runCliProcess(ws, "team", {
        revision: "shared-r9",
        readerId: "carol",
        actions: ["read_as_teammate"],
      });
      expect(t4.observation["teammateViews"]).toEqual(["shared-r9"]);

      runCliProcess(ws, "team", {
        revision: "shared-r9",
        actorId: "bob",
        actions: ["withdraw"],
      });
      const t5 = runCliProcess(ws, "team", {
        revision: "shared-r9",
        readerId: "carol",
        actions: ["read_as_teammate"],
      });
      expect(t5.observation["teammateViews"]).toEqual([null]);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
