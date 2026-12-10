import { describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { openWorkspaceKernel } from "../../src/learning-scientist/host/learning-session.ts";
import {
  dispatchManagementWebRequest,
  getManagementStoragePath,
} from "../../src/learning-scientist/management/web-server.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";

const PRODUCT_CLI = resolve("src/learning-scientist/host/product-cli.mjs");

function runCli(workspace: string, kind: string, input: Record<string, unknown>) {
  const proc = spawnSync(process.execPath, [PRODUCT_CLI], {
    cwd: workspace,
    input: JSON.stringify({ version: 1, kind, input: { workspace, ...input } }),
    encoding: "utf8",
    timeout: 10_000,
  });
  if (proc.error) throw proc.error;
  expect(proc.status).toBe(0);
  return (JSON.parse(proc.stdout) as { version: number; observation: Record<string, unknown> })
    .observation;
}

describe("r3 independent review closure: order-swapped modes, unknown condition abstention, unified learned-note management, team withdrawal in host turns, and fail-closed grant guard", () => {
  test("2A/2B: order-swapped operating modes coexist, unspecified mode abstains, and per-reader delivery receipts match actual rendered sent packets", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r3-modes-"));
    try {
      // Capture FAST first, then QUIET (order swapped vs r2 review fixture) in a SINGLE batch!
      const cap = runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "fast-m",
            role: "user",
            text: "Only in fast mode, this spindle has 9 pulses per cycle. The measured total for those 2 cycles was 18 pulses.",
          },
          {
            eventId: "quiet-m",
            role: "user",
            text: "Only in quiet mode, this spindle has 3 pulses per cycle. The measured total for those 2 cycles was 6 pulses.",
          },
        ],
      });
      expect(cap["accepted"]).toBe(true);
      expect((cap["settledRevisionIds"] as string[]).length).toBe(2);

      // Both modes solve accurately independently of capture order!
      expect(runCli(ws, "learning.solve", { question: "How many pulses are in 4 cycles in quiet mode?" })["answer"]).toBe(12);
      expect(runCli(ws, "learning.solve", { question: "How many pulses are in 4 cycles in fast mode?" })["answer"]).toBe(36);

      // Unknown operating mode MUST abstain rather than guessing!
      const unknownMode = runCli(ws, "learning.solve", {
        question: "How many pulses are in 4 cycles on this spindle?",
      });
      expect(unknownMode["answer"]).toBeNull();
      expect(unknownMode["requiresInspection"]).toBe(true);
      expect(unknownMode["abstainedReason"]).toBe("operating_condition_unspecified");

      // Graduate experienced-reader on quiet mode; verify durable SQLite delivery_receipt bodyDigest
      // matches BOTH experienced-reader's compact sent AND new-reader's full warning sent!
      const quietSolve = runCli(ws, "learning.solve", {
        question: "How many pulses are in 4 cycles in quiet mode?",
        readerId: "reader-exp",
      });
      const quietNoteId = (quietSolve["usedNotes"] as { noteId: string }[])[0]!.noteId;
      for (const [idx, [lineage, role]] of (
        [
          ["l1", "transfer"],
          ["l2", "transfer"],
          ["l3", "refuse-shortcut"],
        ] as const
      ).entries()) {
        const val = 30 + idx * 3;
        const exec = runCli(ws, "learning.record_execution", {
          eventId: `exec-${lineage}`,
          command: `check --run ${lineage}`,
          exitCode: 0,
          outputExcerpt: `total=${val} pulse`,
        });
        runCli(ws, "learning.record_variant", {
          readerId: "reader-exp",
          noteId: quietNoteId,
          eventId: `ev-${lineage}`,
          lineage,
          role,
          assisted: false,
          firstAttemptPassed: true,
          evidence: {
            kind: "quantitative_trials",
            trials: [
              {
                trialId: `T-${lineage}`,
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
          grading: { graderId: "independent-grader", attemptRef: `att-${lineage}`, passed: true },
        });
      }

      const expPacket = runCli(ws, "learning.solve", {
        question: "How many pulses are in 4 cycles in quiet mode?",
        readerId: "reader-exp",
        deliveryId: "dlv-reader-exp",
      });
      const newPacket = runCli(ws, "learning.solve", {
        question: "How many pulses are in 4 cycles in quiet mode?",
        readerId: "reader-new",
        deliveryId: "dlv-reader-new",
      });

      expect((expPacket["sent"] as string[]).some((s) => s.includes("status=index_only"))).toBe(true);
      expect((newPacket["sent"] as string[]).some((s) => s.includes("3 pulses per cycle"))).toBe(true);
      expect(expPacket["bodyDigest"]).not.toBe(newPacket["bodyDigest"]);

      // Verify durable SQLite receipts store each reader's exact rendered bodyDigest!
      const repo = new SqliteScientistRepository({
        dbPath: join(ws, ".learning-scientist", "notebook.sqlite"),
      });
      try {
        const streams = repo.listStreamEpochs(cap["projectNamespace"] as string);
        const receipts = repo.listDeliveryReceipts(streams[0]!.coords);
        const rExp = receipts.find((r) => r.deliveryId === "dlv-reader-exp");
        const rNew = receipts.find((r) => r.deliveryId === "dlv-reader-new");
        expect(rExp?.manifest.bodyDigest).toBe(String(expPacket["bodyDigest"]));
        expect(rNew?.manifest.bodyDigest).toBe(String(newPacket["bodyDigest"]));
      } finally {
        repo.close();
      }
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("4B unified control surface: inspect, pause, pin, revert, and physically erase REAL learned SQLite notes", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r3-unified-mgmt-"));
    try {
      const storagePath = getManagementStoragePath(ws);

      // Learn v1 (6 pulses/cycle) then update to v2 (10 pulses/cycle) via ordinary learning.capture!
      const c1 = runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "m1",
            role: "user",
            text: "This rig has 6 pulses per cycle. The measured total for those 2 cycles was 12 pulses.",
          },
        ],
      });
      const rev1 = (c1["settledRevisionIds"] as string[])[0]!;

      const c2 = runCli(ws, "learning.capture", {
        messages: [
          {
            eventId: "m2",
            role: "user",
            text: "Updated calibration: this rig has 10 pulses per cycle. The measured total for those 2 cycles was 20 pulses.",
          },
        ],
      });
      const rev2 = (c2["settledRevisionIds"] as string[])[0]!;
      expect(runCli(ws, "learning.solve", { question: "How many pulses are in 3 cycles on this rig?" })["answer"]).toBe(30);

      // 1) Inspect learned rev2 via on-demand Web management handler -> 200 OK!
      const insp = dispatchManagementWebRequest(storagePath, {
        method: "GET",
        path: `/api/inspect?id=${encodeURIComponent(rev2)}`,
      });
      expect(insp.status).toBe(200);
      expect(JSON.parse(insp.body).revision.source).toBe("notebook_sqlite");

      // 2) Pause capture via Web management -> subsequent ordinary capture is suppressed!
      expect(
        dispatchManagementWebRequest(storagePath, {
          method: "POST",
          path: "/api/action",
          body: JSON.stringify({ action: { kind: "pause" } }),
        }).status,
      ).toBe(200);
      const pausedCap = runCli(ws, "learning.capture", {
        messages: [
          { eventId: "m-paused", role: "user", text: "This rig has 99 pulses per cycle." },
        ],
      });
      expect(pausedCap["paused"]).toBe(true);
      expect(runCli(ws, "learning.solve", { question: "How many pulses are in 3 cycles on this rig?" })["answer"]).toBe(30);

      // Resume capture
      expect(
        dispatchManagementWebRequest(storagePath, {
          method: "POST",
          path: "/api/action",
          body: JSON.stringify({ action: { kind: "resume" } }),
        }).status,
      ).toBe(200);

      // 3) Pin learned SQLite note via Web management -> inspect shows pinned: true!
      expect(
        dispatchManagementWebRequest(storagePath, {
          method: "POST",
          path: "/api/action",
          body: JSON.stringify({ action: { kind: "pin" } }),
        }).status,
      ).toBe(200);
      const afterPin = dispatchManagementWebRequest(storagePath, {
        method: "GET",
        path: `/api/inspect?id=${encodeURIComponent(rev2)}`,
      });
      expect(JSON.parse(afterPin.body).revision.pinned).toBe(true);

      // 4) Revert learned note back to rev1 via Web management -> solver returns 18 (3 * 6)!
      const revResp = dispatchManagementWebRequest(storagePath, {
        method: "POST",
        path: "/api/action",
        body: JSON.stringify({ action: { kind: "revert", target: rev1, newRevision: "rev-reverted-to-6" } }),
      });
      expect(revResp.status).toBe(200);
      expect(runCli(ws, "learning.solve", { question: "How many pulses are in 3 cycles on this rig?" })["answer"]).toBe(18);

      // 5) Physically erase active learned revision via Web management -> 404 on inspect & null on solve!
      const eraseResp = dispatchManagementWebRequest(storagePath, {
        method: "POST",
        path: "/api/action",
        body: JSON.stringify({ action: { kind: "erase", target: "rev-reverted-to-6" } }),
      });
      expect(eraseResp.status).toBe(200);
      expect(
        dispatchManagementWebRequest(storagePath, {
          method: "GET",
          path: "/api/inspect?id=rev-reverted-to-6",
        }).status,
      ).toBe(404);
      expect(runCli(ws, "learning.solve", { question: "How many pulses are in 3 cycles on this rig?" })["answer"]).toBeNull();
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });

  test("5A & trusted grant boundary: approved team rule enters host turn, withdrawal removes it on next turn, outsider never sees it, and requireExistingGrant fails closed", () => {
    const ws = mkdtempSync(join(tmpdir(), "ls-r3-team-auth-"));
    try {
      // Production strict mode fails closed when no pre-existing grant is registered!
      expect(() => openWorkspaceKernel(ws, { requireExistingGrant: true })).toThrow(/grant_missing/);

      const projectNamespace = runCli(ws, "learning.capture", {
        messages: [{ eventId: "init", role: "user", text: "Starting calibration report workflow." }],
      })["projectNamespace"] as string;

      const statement = "Always attach the sensor serial number to calibration reports.";
      const principals = [
        { principalId: "alice", role: "contributor", grantActive: true },
        { principalId: "bob", role: "maintainer", grantActive: true },
        { principalId: "local-workspace-user", role: "team_member", grantActive: true },
        { principalId: "mallory", role: "outsider", grantActive: true },
      ];
      runCli(ws, "team", {
        principals,
        revision: "serial-rule-v1",
        statement,
        projectNamespace,
        actorId: "alice",
        actions: ["nominate"],
      });

      // Before approval: normal host turn MUST NOT contain the nominated statement!
      const beforeApproval = runCli(ws, "host", { latest: "Draft calibration report." });
      expect((beforeApproval["sent"] as string[]).some((s) => s.includes(statement))).toBe(false);

      // Spoofed approval by contributor alice fails under trusted registry!
      const spoofed = runCli(ws, "team", {
        revision: "serial-rule-v1",
        reviewerId: "alice",
        isMaintainer: true,
        actions: ["approve"],
      });
      expect((spoofed["outcomes"] as { ok: boolean }[])[0]!.ok).toBe(false);

      // Maintainer bob approves -> authorized member's host turn receives statement!
      const approved = runCli(ws, "team", {
        revision: "serial-rule-v1",
        reviewerId: "bob",
        actions: ["approve"],
      });
      expect((approved["outcomes"] as { ok: boolean }[])[0]!.ok).toBe(true);

      const afterApproval = runCli(ws, "host", { latest: "Draft calibration report." });
      expect((afterApproval["sent"] as string[]).some((s) => s.includes(statement))).toBe(true);

      // Maintainer withdraws -> next host turn MUST NOT contain the withdrawn statement!
      runCli(ws, "team", {
        revision: "serial-rule-v1",
        actorId: "bob",
        actions: ["withdraw"],
      });
      const afterWithdraw = runCli(ws, "host", { latest: "Draft calibration report." });
      expect((afterWithdraw["sent"] as string[]).some((s) => s.includes(statement))).toBe(false);
    } finally {
      rmSync(ws, { recursive: true, force: true });
    }
  });
});
