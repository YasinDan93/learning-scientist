import { describe, expect, test } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runReopeningPairedComparison } from "../../src/learning-scientist/evaluation/paired-runner.ts";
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

describe("r5 independent review regressions (packet manifest alignment, strict calibration, condition polarity, 3-run conflict, concordant pairs, file retry, cross-source revert & paired reopening)", () => {
  test("budget-trimmed team packet aligns persisted SQLite manifest and prevents silent use of omitted notes", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r5-packet-"));
    try {
      const cap = runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "m1",
            role: "user",
            text: "This rig has 6 pulses per cycle. The measured total for those 2 cycles was 12 pulses.",
          },
        ],
      });
      const revId = (cap["settledRevisionIds"] as string[])[0]!;
      const ns = cap["projectNamespace"] as string;
      const principals = [
        { principalId: "author", role: "contributor", grantActive: true },
        { principalId: "reviewer", role: "maintainer", grantActive: true },
        { principalId: "local-workspace-user", role: "team_member", grantActive: true },
      ];
      const statement = Array.from(
        { length: 24 },
        (_, i) => `Section ${i + 1} records calibration date, model number, and reference reading.`,
      ).join("\n");
      runCli(ws, "team", {
        projectNamespace: ns,
        revision: "team-r1",
        principals,
        statement,
        actorId: "author",
        actions: ["nominate"],
      });
      runCli(ws, "team", {
        projectNamespace: ns,
        revision: "team-r1",
        reviewerId: "reviewer",
        actions: ["approve"],
      });

      const q = "How many pulses are in 2 cycles on this rig?";
      const wide = runCli(ws, "learning.solve", { question: q });
      expect(wide["answer"]).toBe(12);
      const tightBudget = (wide["renderedBytes"] as number) - 10;

      // Tight budget trims the optional notebook note so team rule + question fit:
      // solver MUST NOT answer silently from the trimmed-out note!
      const tightSolve = runCli(ws, "learning.solve", { question: q, budgetBytes: tightBudget });
      expect(tightSolve["renderedBytes"] as number).toBeLessThanOrEqual(tightBudget);
      expect(tightSolve["answer"]).toBeNull();
      expect(tightSolve["usedNotes"]).toEqual([]);
      expect(tightSolve["fetches"]).toEqual([]);
      expect(tightSolve["abstainedReason"]).toBe("omitted_by_budget");

      // Host delivery receipt persisted in SQLite MUST match the trimmed `sent` array!
      const hostRes = runCli(ws, "host", {
        latest: q,
        tags: ["pulse", "cycle"],
        budgetBytes: tightBudget,
      });
      expect(hostRes["status"]).toBe("ready");
      expect(hostRes["renderedBytes"] as number).toBeLessThanOrEqual(tightBudget);
      const sent = hostRes["sent"] as string[];
      expect(sent.some((s) => s.includes(revId))).toBe(false);

      const handle = openWorkspaceKernel(ws, { requireExistingGrant: true });
      try {
        const receipt = handle.repo
          .listDeliveryReceipts(handle.coords)
          .find((r) => r.deliveryId === hostRes["deliveryId"]);
        expect(receipt).toBeDefined();
        expect(receipt!.manifest.revisionIds.includes(revId)).toBe(false);
        expect(receipt!.manifest.omittedCount).toBeGreaterThanOrEqual(1);
      } finally {
        handle.close();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("strict calibration keeps missing outcome, unknown assistance, and previously assisted lineages in warning", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r5-calib-"));
    try {
      const cap = runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "obs-1",
            role: "user",
            text: "This spindle has 3 pulses per cycle. The measured total for those 2 cycles was 6 pulses.",
          },
        ],
      });
      const noteId = (cap["settledRevisionIds"] as string[])[0]!;

      const verifiedArgs = (runId: string, val: number) => {
        const exec = runCli(ws, "learning.record_execution", {
          eventId: runId,
          command: `check --run ${runId}`,
          exitCode: 0,
          outputExcerpt: `total=${val} pulse`,
        });
        return {
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-${runId}`,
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
          grading: { graderId: "independent-grader", attemptRef: `att-${runId}`, passed: true },
        };
      };

      // Reader A: missing firstAttemptPassed/evidence/grading -> stays warning
      for (const [i, [lineage, role]] of [
        ["a1", "transfer"],
        ["a2", "transfer"],
        ["a3", "refuse-shortcut"],
      ].entries()) {
        expect(
          runCli(ws, "learning.record_variant", {
            noteId,
            readerId: "reader-missing-outcome",
            eventId: `mo-${i}`,
            lineage,
            role,
            assisted: false,
          })["exposure"],
        ).toBe("warning");
      }

      // Reader B: missing assisted (even with verified evidence + grading) -> stays warning
      for (const [i, [lineage, role]] of [
        ["b1", "transfer"],
        ["b2", "transfer"],
        ["b3", "refuse-shortcut"],
      ].entries()) {
        expect(
          runCli(ws, "learning.record_variant", {
            noteId,
            readerId: "reader-missing-assisted",
            eventId: `ma-${i}`,
            lineage,
            role,
            firstAttemptPassed: true,
            ...verifiedArgs(`ma-${i}`, 30 + i * 3),
          })["exposure"],
        ).toBe("warning");
      }

      // Reader C: first encounter on c1 is assisted, then c1 retried unassisted + c2 + c3 -> stays warning!
      runCli(ws, "learning.record_variant", {
        noteId,
        readerId: "reader-seen-assisted",
        eventId: "c1-assisted",
        lineage: "c1",
        role: "transfer",
        assisted: true,
        firstAttemptPassed: true,
        ...verifiedArgs("c1-assisted", 30),
      });
      for (const [i, [lineage, role]] of [
        ["c1", "transfer"],
        ["c2", "transfer"],
        ["c3", "refuse-shortcut"],
      ].entries()) {
        expect(
          runCli(ws, "learning.record_variant", {
            noteId,
            readerId: "reader-seen-assisted",
            eventId: `c-unassisted-${i}`,
            lineage,
            role,
            assisted: false,
            firstAttemptPassed: true,
            ...verifiedArgs(`c-unassisted-${i}`, 33 + i * 3),
          })["exposure"],
        ).toBe("warning");
      }
      // One MORE genuinely unseen unassisted transfer (c4) completes 2 unseen transfers + 1 unseen boundary -> index-only!
      expect(
        runCli(ws, "learning.record_variant", {
          noteId,
          readerId: "reader-seen-assisted",
          eventId: "c4-unassisted",
          lineage: "c4",
          role: "transfer",
          assisted: false,
          firstAttemptPassed: true,
          ...verifiedArgs("c4-unassisted", 45),
        })["exposure"],
      ).toBe("index-only");
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("condition polarity (enabled vs disabled), 3-run conflict retention, and concordant vs contradictory multi-pair checks", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r5-learning-"));
    try {
      // Polarity + concordant multi-pair in one sentence
      runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "two-pairs",
            lineage: "two-pairs",
            role: "user",
            text: "Only with quiet mode enabled, this spindle has 3 pulses per cycle. The measured totals were 2 cycles yielding 6 pulses and 4 cycles yielding 12 pulses.",
          },
        ],
      });
      expect(
        runCli(ws, "learning.solve", {
          readerId: "r",
          question: "How many pulses are in 4 cycles with quiet mode enabled?",
        })["answer"],
      ).toBe(12);
      expect(
        runCli(ws, "learning.solve", {
          readerId: "r",
          question: "How many pulses are in 4 cycles with quiet mode disabled?",
        })["answer"],
      ).toBeNull();
      expect(
        runCli(ws, "learning.solve", {
          readerId: "r",
          question: "How many pulses are in 4 cycles without quiet mode?",
        })["answer"],
      ).toBeNull();

      // One concordant + one truly contradictory pair in one sentence MUST still abstain!
      const wsBad = mkdtempSync(join(tmpdir(), "ls-r5-badpair-"));
      try {
        runCli(wsBad, "learning.capture", {
          messages: [
            {
              eventId: "mixed-pairs",
              lineage: "mixed-pairs",
              role: "user",
              text: "Only in quiet mode, this spindle has 3 pulses per cycle. The measured totals were 2 cycles yielding 6 pulses and 4 cycles yielding 15 pulses.",
            },
          ],
        });
        expect(
          runCli(wsBad, "learning.solve", {
            readerId: "r",
            question: "How many pulses are in 4 cycles in quiet mode?",
          })["answer"],
        ).toBeNull();
      } finally {
        rmSync(wsBad, { recursive: true, force: true });
      }

      // 3-run conflict: bench-a (3), bench-b (4), bench-c (3) stays disputed until explicit reconciliation!
      runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "bench-b",
            lineage: "bench-b",
            role: "user",
            text: "Only with quiet mode enabled, this spindle has 4 pulses per cycle. The measured total for those 2 cycles was 8 pulses.",
          },
        ],
      });
      runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "bench-c",
            lineage: "bench-c",
            role: "user",
            text: "Only with quiet mode enabled, this spindle has 3 pulses per cycle. The measured total for those 2 cycles was 6 pulses.",
          },
        ],
      });
      expect(
        runCli(ws, "learning.solve", {
          readerId: "r",
          question: "How many pulses are in 4 cycles with quiet mode enabled?",
        })["answer"],
      ).toBeNull();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("idempotent file capture retry acknowledges original revision while changed-payload same-ID reports conflict, and revert blocks cross-source ID collision", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r5-store-"));
    try {
      const obs = {
        kind: "git",
        worktreeId: "wt-m",
        ref: "refs/heads/m",
        headCommit: "h1",
        trackedArtifactHashes: { "config/meter.json": "sha256:m1" },
      };
      const baseArtifact = {
        eventId: "evt-meter-1",
        task: "cal",
        object: "config/meter.json",
        version: "h1",
        contentIdentity: "sha256:m1",
        statement: "Meter specification sets 7 ticks per frame.",
        workspaceObservation: obs,
        attribution: { task: "cal", changes: [{ object: "config/meter.json", version: "h1" }], receipts: [] },
      };
      const callRaw = (kind: string, input: Record<string, unknown>) => {
        const proc = spawnSync(process.execPath, [PRODUCT_CLI], {
          cwd: ws,
          encoding: "utf8",
          timeout: 10_000,
          input: JSON.stringify({ version: 1, kind, input: { workspace: ws, ...input } }),
        });
        return { exit: proc.status, obs: JSON.parse(proc.stdout).observation as Record<string, unknown> };
      };

      const first = callRaw("learning.artifact_capture", baseArtifact);
      expect(first.exit).toBe(0);
      expect(first.obs["accepted"]).toBe(true);

      // Identical retry acknowledges original revision & commitId
      const retry = callRaw("learning.artifact_capture", baseArtifact);
      expect(retry.exit).toBe(0);
      expect(retry.obs["accepted"]).toBe(true);
      expect(retry.obs["alreadyApplied"]).toBe(true);
      expect(retry.obs["revisionId"]).toBe(first.obs["revisionId"]);
      expect(retry.obs["commitId"]).toBe(first.obs["commitId"]);

      // Changed statement under SAME eventId reports conflict cleanly
      const conflict = callRaw("learning.artifact_capture", {
        ...baseArtifact,
        statement: "Meter specification sets 9 ticks per frame.",
      });
      expect(conflict.exit).toBe(0);
      expect(conflict.obs["accepted"]).toBe(false);
      expect(conflict.obs["status"]).toBe("conflict");
      expect(conflict.obs["reason"]).toBe("event_id_payload_mismatch");

      // Cross-source revert ID collision rejected with 409, while original notes remain inspectable
      const storagePath = getManagementStoragePath(ws);
      const post = (action: unknown) =>
        dispatchManagementWebRequest(storagePath, {
          method: "POST",
          path: "/api/action",
          body: JSON.stringify({ action }),
        });
      const managed = post({ kind: "observe", value: "Managed note v1" });
      expect(managed.status).toBe(200);
      const managedId = (JSON.parse(managed.body) as { snapshot: { active: { id: string } } }).snapshot.active.id;
      const collide = post({ kind: "revert", target: first.obs["revisionId"], newRevision: managedId });
      expect(collide.status).toBe(409);
      const inspectOrig = dispatchManagementWebRequest(storagePath, {
        method: "GET",
        path: `/api/inspect?id=${encodeURIComponent(first.obs["revisionId"] as string)}`,
      });
      expect(inspectOrig.status).toBe(200);
      const okRevert = post({ kind: "revert", target: first.obs["revisionId"], newRevision: "free-r2" });
      expect(okRevert.status).toBe(200);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("paired reopening replays identical single-sample observations equally across arms and exports distinguishable receipts", () => {
    const blocker = {
      revision: "blk-1",
      question: "The reading on the right is higher. Does bias follow the probe or the station?",
      probeBudget: 1,
    };
    const arrival = {
      source: {
        revision: "src-1",
        text: "Exchanging probes distinguishes instrument bias from station effects.",
      },
      expectedBlocker: "blk-1",
      expectedExperiment: "exchange",
      expectedIfProbe: "left",
      expectedIfStation: "right",
    };

    let sampleBudget = 1;
    const singleSampleReport = runReopeningPairedComparison({
      openBlockers: [blocker],
      arrivals: [arrival],
      executeProbe: () =>
        sampleBudget-- > 0
          ? { observedSide: "left", executionId: "obs-left-1" }
          : { observedSide: "unknown" },
    });
    expect(singleSampleReport.topicBased.witnessedProgress).toBe(1);
    expect(singleSampleReport.relationBased.witnessedProgress).toBe(1);
    expect(singleSampleReport.relationBased.executionReceipts[0]).toMatchObject({
      job: "exchange:src-1",
      observedSide: "left",
      executionId: "obs-left-1",
      predictedIfProbe: "left",
      predictedIfStation: "right",
      supportedExplanation: "probe",
    });

    const rightReport = runReopeningPairedComparison({
      openBlockers: [blocker],
      arrivals: [arrival],
      executeProbe: () => ({ observedSide: "right", executionId: "obs-right-1" }),
    });
    expect(rightReport.relationBased.executionReceipts[0]).toMatchObject({
      observedSide: "right",
      executionId: "obs-right-1",
      supportedExplanation: "station",
    });
  });
});
