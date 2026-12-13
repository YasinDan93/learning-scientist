import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { computeRawItemIdentity } from "../../src/learning-scientist/consolidation/raw-ledger.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { checkWorkspaceRelativePointer } from "../../src/learning-scientist/session/consolidation.ts";
import { InMemoryScientistRepository } from "../../src/learning-scientist/store/memory-repository.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";
import { makeGrant, makeLifecycle, makeRevision, removeDirWithRetry } from "./helpers.ts";

const TEST_COORDS = {
  projectNamespace: "proj-n3-parity",
  worktreeId: "wt-1",
  taskStreamId: "stream-1",
  workspaceEpochId: "epoch-1",
} as const;

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) {
    removeDirWithRetry(dirs.pop()!);
  }
});

const GOOD_DETAIL =
  "Rule: always run schema migrations inside a transaction with a verified pre-migration backup. Method: copy main db and WAL/SHM files at mode 0600, run DDL inside BEGIN IMMEDIATE, verify row counts before renaming. Example: backup notebook.sqlite.pre-v4 before recreating note_revisions.";

function makeSandbox() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "n3-int-")));
  dirs.push(root);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const ls = join(root, "lsh");
  const bin = join(root, "b");
  mkdirSync(home, { recursive: true });
  mkdirSync(ws, { recursive: true });
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  const env = { HOME: home, USERPROFILE: home, LEARNING_SCIENTIST_HOME: ls };
  let clk = Date.UTC(2026, 11, 30, 8);
  const cli = (argv: string[]) =>
    runLearningScientistCli({
      argv,
      env,
      forbiddenRoots: [],
      now: () => (clk += 60_000),
      confirm: () => "yes",
    });
  const inst = cli([
    "install",
    "--host",
    "mcp",
    "--workspace",
    ws,
    "--principal",
    "owner",
    "--bin",
    bin,
    "--apply",
  ]);
  expect(inst.exitCode).toBe(0);
  const configPath = JSON.parse(inst.stdout).mcpConfigPath as string;
  const cfg = JSON.parse(readFileSync(configPath, "utf8"));
  cfg.workspaces[0].consolidation = {
    softThresholdBytes: 1024,
    rawPendingThreshold: 3,
    maxPackageBytes: 8192,
  };
  writeFileSync(configPath, JSON.stringify(cfg));

  let nbDir = "";
  const remember = (key: string, summary: string, tags: string) => {
    const r = cli([
      "remember",
      "--workspace",
      ws,
      "--principal",
      "owner",
      "--key",
      key,
      "--summary",
      summary,
      "--tags",
      tags,
      "--apply",
    ]);
    expect(r.exitCode, r.stdout).toBe(0);
    const j = JSON.parse(r.stdout);
    nbDir = j.notebookDir as string;
    return j.revisionId as string;
  };

  const client = () => {
    const server = createLearningMcpServer({
      configPath,
      workspace: ws,
      env,
      forbiddenRoots: [],
      now: () => (clk += 1000),
    });
    let id = 0;
    const rpc = (method: string, params: unknown) =>
      JSON.parse(
        server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }))!,
      );
    rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "int", version: "1" },
    });
    const call = (name: string, args: Record<string, unknown>) =>
      rpc("tools/call", { name, arguments: args }).result as {
        content: { type: string; text: string }[];
        structuredContent: Record<string, any>;
        isError: boolean;
      };
    return { call, raw: rpc };
  };

  const advanceMs = (ms: number) => {
    clk += ms;
  };
  return { root, ws, ls, env, configPath, remember, client, nbDir: () => nbDir, advanceMs };
}

describe("r11 N3 internal verification", () => {
  test("N3-INT-01 SQLite and InMemory repositories match on raw ledger, corrections, summaries, and recordConsolidationRun", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "n3-repo-")));
    dirs.push(root);
    const sqliteRepo = new SqliteScientistRepository({ dbPath: join(root, "nb.sqlite") });
    const memRepo = new InMemoryScientistRepository();
    const repos = [sqliteRepo, memRepo] as const;

    try {
      const now = Date.UTC(2026, 11, 30, 9);
      const ns = TEST_COORDS.projectNamespace;
      const grant = makeGrant({ projectNamespace: ns, updatedAt: now });
      for (const repo of repos) {
        repo.putGrant(grant);
        repo.ensureStreamEpoch({ coords: TEST_COORDS, workspaceAnchor: null, nowMs: now });
        const rev = makeRevision({
          revisionId: "rev-base-1",
          projectNamespace: ns,
          claimKey: "base.key",
          label: "Base",
          summary: "Base summary text.",
          conditions: "Always.",
          detail: "Base detail text.",
          tags: ["alpha"],
          grantId: grant.grantId,
          grantGeneration: grant.generation,
          createdAt: now,
        });
        const lc = makeLifecycle({ revisionId: "rev-base-1", projectNamespace: ns, updatedAt: now });
        repo.claimIngestSequence({
          coords: TEST_COORDS,
          principal: grant.principal,
          grantId: grant.grantId,
          eventId: "ev-base-1",
          intent: "observe",
          authority: "authorized_user",
          sourceKind: "chat",
          payloadDigest: "sha256:base1",
          nowMs: now,
        });
        const settled = repo.commitSettlement({
          schemaVersion: 1,
          coords: TEST_COORDS,
          principal: grant.principal,
          grantId: grant.grantId,
          expectedGrantGeneration: grant.generation,
          expectedSnapshotRevision: 0,
          commitId: "commit-base-1",
          writerId: "test",
          payloadDigest: "sha256:c1",
          dispositions: [
            { eventId: "ev-base-1", sequence: 1, kind: "published_revision", publishedRevisionId: "rev-base-1" },
          ],
          eventPayloadDigests: { "ev-base-1": "sha256:base1" },
          newRevisions: [rev],
          newLifecycles: [lc],
          newEvidenceEdges: [],
          nowMs: now,
        });
        expect(settled.status).toBe("published");
      }

      const id1 = computeRawItemIdentity("user_statement", "hello raw");
      const r1Sql = sqliteRepo.upsertRawItem({
        rawId: id1.rawId,
        projectNamespace: ns,
        sourceKind: "mcp:user_statement",
        sourceTrust: "user",
        contentHash: id1.contentHash,
        evidencePointer: "docs/a.md",
        pointerStatus: "unchecked",
        pointerCheckedAt: null,
        tags: ["Beta"],
        maxOpenItems: 2,
        nowMs: now,
      });
      const r1Mem = memRepo.upsertRawItem({
        rawId: id1.rawId,
        projectNamespace: ns,
        sourceKind: "mcp:user_statement",
        sourceTrust: "user",
        contentHash: id1.contentHash,
        evidencePointer: "docs/a.md",
        pointerStatus: "unchecked",
        pointerCheckedAt: null,
        tags: ["Beta"],
        maxOpenItems: 2,
        nowMs: now,
      });
      expect(r1Sql).toEqual(r1Mem);

      // Deduplicating with lower trust downgrades trust; re-adding with higher trust never promotes back!
      const r2Sql = sqliteRepo.upsertRawItem({
        rawId: id1.rawId,
        projectNamespace: ns,
        sourceKind: "mcp:user_statement",
        sourceTrust: "external",
        contentHash: id1.contentHash,
        evidencePointer: "",
        pointerStatus: "not_applicable",
        pointerCheckedAt: null,
        tags: ["alpha"],
        maxOpenItems: 2,
        nowMs: now + 100,
      });
      const r2Mem = memRepo.upsertRawItem({
        rawId: id1.rawId,
        projectNamespace: ns,
        sourceKind: "mcp:user_statement",
        sourceTrust: "external",
        contentHash: id1.contentHash,
        evidencePointer: "",
        pointerStatus: "not_applicable",
        pointerCheckedAt: null,
        tags: ["alpha"],
        maxOpenItems: 2,
        nowMs: now + 100,
      });
      expect(r2Sql).toEqual(r2Mem);
      expect(r2Sql.status === "ok" && r2Sql.item.sourceTrust).toBe("external");
      expect(r2Sql.status === "ok" && r2Sql.item.tags).toEqual(["alpha", "beta"]);

      const r3Sql = sqliteRepo.upsertRawItem({
        rawId: id1.rawId,
        projectNamespace: ns,
        sourceKind: "mcp:user_statement",
        sourceTrust: "user",
        contentHash: id1.contentHash,
        evidencePointer: "",
        pointerStatus: "not_applicable",
        pointerCheckedAt: null,
        tags: ["gamma"],
        maxOpenItems: 2,
        nowMs: now + 200,
      });
      const r3Mem = memRepo.upsertRawItem({
        rawId: id1.rawId,
        projectNamespace: ns,
        sourceKind: "mcp:user_statement",
        sourceTrust: "user",
        contentHash: id1.contentHash,
        evidencePointer: "",
        pointerStatus: "not_applicable",
        pointerCheckedAt: null,
        tags: ["gamma"],
        maxOpenItems: 2,
        nowMs: now + 200,
      });
      expect(r3Sql).toEqual(r3Mem);
      expect(r3Sql.status === "ok" && r3Sql.item.sourceTrust).toBe("external");

      // Pointer update parity & summaries parity
      for (const repo of repos) {
        repo.updateRawItemPointers(ns, [
          { rawId: id1.rawId, pointerStatus: "reachable", pointerCheckedAt: now + 300 },
        ]);
      }
      expect(sqliteRepo.listOpenRawItems(ns)).toEqual(memRepo.listOpenRawItems(ns));
      expect(sqliteRepo.getRevisionSummaries(["rev-base-1"]).get("rev-base-1")).toBe("Base summary text.");
      expect(memRepo.getRevisionSummaries(["rev-base-1"]).get("rev-base-1")).toBe("Base summary text.");

      // recordConsolidationRun parity + idempotent replay
      const runInput = {
        run: {
          runId: "run-00000000000000000000000000000001",
          projectNamespace: ns,
          inputPackageHash: "sha256:pkg1",
          aiOutputHash: "sha256:out1",
          verificationJson: JSON.stringify({ results: [] }),
          writesJson: JSON.stringify({
            revisionIds: [],
            linkIds: ["link-1"],
            rawTransitions: [{ rawId: id1.rawId, from: "new" as const, to: "consolidated" as const }],
          }),
          createdAt: now + 400,
          revertedAt: null,
        },
        links: [
          {
            linkId: "link-1",
            sourceRevisionId: "rev-child-1",
            targetRevisionId: "rev-base-1",
            kind: "derived_from" as const,
            createdAt: now + 400,
            createdBy: "consolidation",
          },
        ],
        rawTransitions: [{ rawId: id1.rawId, from: "new" as const, to: "consolidated" as const }],
        nowMs: now + 400,
      };
      expect(sqliteRepo.recordConsolidationRun(runInput).status).toBe("recorded");
      expect(memRepo.recordConsolidationRun(runInput).status).toBe("recorded");
      expect(sqliteRepo.recordConsolidationRun(runInput).status).toBe("already_recorded");
      expect(memRepo.recordConsolidationRun(runInput).status).toBe("already_recorded");
      expect(sqliteRepo.countOpenRawItems(ns)).toBe(0);
      expect(memRepo.countOpenRawItems(ns)).toBe(0);
      expect(sqliteRepo.getConsolidationRun(ns, runInput.run.runId)).toEqual(
        memRepo.getConsolidationRun(ns, runInput.run.runId),
      );

      // beginConsolidationRun / listPendingConsolidationRuns / finalizeConsolidationRun parity (N6 §3)
      const id2 = computeRawItemIdentity("user_statement", "second raw item for atomic begin");
      for (const repo of repos) {
        expect(
          repo.upsertRawItem({
            rawId: id2.rawId,
            projectNamespace: ns,
            sourceKind: "mcp:user_statement",
            sourceTrust: "user",
            contentHash: id2.contentHash,
            evidencePointer: "",
            pointerStatus: "not_applicable",
            pointerCheckedAt: null,
            tags: ["alpha"],
            maxOpenItems: 10,
            nowMs: now + 450,
          }).status,
        ).toBe("ok");
      }
      const pendingWrites = JSON.stringify({
        revisionIds: [],
        linkIds: [],
        rawTransitions: [{ rawId: id2.rawId, from: "new" as const, to: "consolidated" as const }],
        pendingPlan: {
          commitId: "commit-cons-p2",
          settlePayloadDigest: "sha256:p2",
          events: [],
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
          nowMs: now + 460,
        },
      });
      const finalWrites = JSON.stringify({
        revisionIds: [],
        linkIds: [],
        rawTransitions: [{ rawId: id2.rawId, from: "new" as const, to: "consolidated" as const }],
      });
      const beginInput = {
        run: {
          runId: "run-00000000000000000000000000000002",
          projectNamespace: ns,
          inputPackageHash: "sha256:pkg2",
          aiOutputHash: "sha256:out2",
          verificationJson: JSON.stringify({ results: [] }),
          writesJson: pendingWrites,
          createdAt: now + 460,
          revertedAt: null,
        },
        links: [],
        rawTransitions: [{ rawId: id2.rawId, from: "new" as const, to: "consolidated" as const }],
        nowMs: now + 460,
      };
      expect(sqliteRepo.beginConsolidationRun(beginInput).status).toBe("begun");
      expect(memRepo.beginConsolidationRun(beginInput).status).toBe("begun");
      expect(sqliteRepo.beginConsolidationRun(beginInput).status).toBe("already_recorded");
      expect(memRepo.beginConsolidationRun(beginInput).status).toBe("already_recorded");
      // Competing run claiming the same already-consolidated raw item returns raw_changed
      const competeInput = {
        ...beginInput,
        run: { ...beginInput.run, runId: "run-00000000000000000000000000000003" },
      };
      expect(sqliteRepo.beginConsolidationRun(competeInput).status).toBe("raw_changed");
      expect(memRepo.beginConsolidationRun(competeInput).status).toBe("raw_changed");
      expect(sqliteRepo.listPendingConsolidationRuns(ns)).toEqual(
        memRepo.listPendingConsolidationRuns(ns),
      );
      expect(sqliteRepo.listPendingConsolidationRuns(ns).length).toBe(1);
      expect(
        sqliteRepo.finalizeConsolidationRun(ns, beginInput.run.runId, finalWrites).status,
      ).toBe("finalized");
      expect(
        memRepo.finalizeConsolidationRun(ns, beginInput.run.runId, finalWrites).status,
      ).toBe("finalized");
      expect(sqliteRepo.listPendingConsolidationRuns(ns)).toEqual([]);
      expect(memRepo.listPendingConsolidationRuns(ns)).toEqual([]);
      expect(sqliteRepo.getConsolidationRun(ns, beginInput.run.runId)).toEqual(
        memRepo.getConsolidationRun(ns, beginInput.run.runId),
      );
      // N6.2 / N6.3 §2 strictness parity: no abort method; repeat finalize returns not_pending;
      // finalize with pendingPlan or non-JSON-object throws; begin without full pendingPlan throws;
      // guardRaw mismatch returns raw_changed; revert restores raw items cleanly.
      expect(typeof (sqliteRepo as unknown as Record<string, unknown>).abortPendingConsolidationRun).toBe("undefined");
      expect(typeof (memRepo as unknown as Record<string, unknown>).abortPendingConsolidationRun).toBe("undefined");
      expect(
        sqliteRepo.finalizeConsolidationRun(ns, beginInput.run.runId, finalWrites).status,
      ).toBe("not_pending");
      expect(
        memRepo.finalizeConsolidationRun(ns, beginInput.run.runId, finalWrites).status,
      ).toBe("not_pending");
      for (const badFinal of [pendingWrites, "not json", "[]", "null", "42"]) {
        expect(() =>
          sqliteRepo.finalizeConsolidationRun(ns, beginInput.run.runId, badFinal),
        ).toThrow();
        expect(() =>
          memRepo.finalizeConsolidationRun(ns, beginInput.run.runId, badFinal),
        ).toThrow();
      }
      const halfPlanWrites = JSON.stringify({
        revisionIds: [],
        linkIds: [],
        rawTransitions: [],
        pendingPlan: { commitId: "commit-half", events: [] },
      });
      for (const badBegin of ["{}", halfPlanWrites]) {
        expect(() =>
          sqliteRepo.beginConsolidationRun({
            ...beginInput,
            run: { ...beginInput.run, runId: "run-bad-no-plan", writesJson: badBegin },
          }),
        ).toThrow();
        expect(() =>
          memRepo.beginConsolidationRun({
            ...beginInput,
            run: { ...beginInput.run, runId: "run-bad-no-plan", writesJson: badBegin },
          }),
        ).toThrow();
      }

      const id3 = computeRawItemIdentity("user_statement", "third raw item for guard and revert parity");
      for (const repo of repos) {
        expect(
          repo.upsertRawItem({
            rawId: id3.rawId,
            projectNamespace: ns,
            sourceKind: "mcp:user_statement",
            sourceTrust: "user",
            contentHash: id3.contentHash,
            evidencePointer: "",
            pointerStatus: "not_applicable",
            pointerCheckedAt: null,
            tags: ["alpha"],
            maxOpenItems: 10,
            nowMs: now + 470,
          }).status,
        ).toBe("ok");
      }
      const pendingRun3Writes = JSON.stringify({
        revisionIds: ["rev-unpub-3"],
        linkIds: ["link-pending-3"],
        rawTransitions: [{ rawId: id3.rawId, from: "new" as const, to: "consolidated" as const }],
        pendingPlan: {
          commitId: "commit-cons-p3",
          settlePayloadDigest: "sha256:p3",
          events: [],
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
          nowMs: now + 480,
        },
      });
      const pendingRun3Input = {
        run: {
          runId: "run-00000000000000000000000000000004",
          projectNamespace: ns,
          inputPackageHash: "sha256:pkg3",
          aiOutputHash: "sha256:out3",
          verificationJson: JSON.stringify({ results: [] }),
          writesJson: pendingRun3Writes,
          createdAt: now + 480,
          revertedAt: null,
        },
        links: [
          {
            linkId: "link-pending-3",
            sourceRevisionId: "rev-unpub-3",
            targetRevisionId: "rev-base-1",
            kind: "derived_from" as const,
            createdAt: now + 480,
            createdBy: "consolidation",
          },
        ],
        rawTransitions: [{ rawId: id3.rawId, from: "new" as const, to: "consolidated" as const }],
        guardRaw: [{ rawId: id3.rawId, status: "new" as const }],
        nowMs: now + 480,
      };
      // guardRaw mismatch refuses
      const badGuardInput = {
        ...pendingRun3Input,
        guardRaw: [{ rawId: id3.rawId, status: "consolidated" as const }],
      };
      expect(sqliteRepo.beginConsolidationRun(badGuardInput).status).toBe("raw_changed");
      expect(memRepo.beginConsolidationRun(badGuardInput).status).toBe("raw_changed");
      expect(sqliteRepo.beginConsolidationRun(pendingRun3Input).status).toBe("begun");
      expect(memRepo.beginConsolidationRun(pendingRun3Input).status).toBe("begun");
      expect(sqliteRepo.listPendingConsolidationRuns(ns)).toEqual(
        memRepo.listPendingConsolidationRuns(ns),
      );
      expect(
        sqliteRepo.markConsolidationRunReverted({
          projectNamespace: ns,
          runId: pendingRun3Input.run.runId,
          revertedAt: now + 490,
          restoreRawIds: [id3.rawId],
          nowMs: now + 490,
        }),
      ).toEqual(
        memRepo.markConsolidationRunReverted({
          projectNamespace: ns,
          runId: pendingRun3Input.run.runId,
          revertedAt: now + 490,
          restoreRawIds: [id3.rawId],
          nowMs: now + 490,
        }),
      );
      expect(sqliteRepo.listPendingConsolidationRuns(ns)).toEqual([]);
      expect(memRepo.listPendingConsolidationRuns(ns)).toEqual([]);
      expect(sqliteRepo.listOpenRawItems(ns).map((r) => r.rawId)).toEqual([id3.rawId]);
      expect(memRepo.listOpenRawItems(ns).map((r) => r.rawId)).toEqual([id3.rawId]);

      // Erase cleans up links in memory repository too
      memRepo.putNoteCorrection({
        correctionId: "corr-1",
        revisionId: "rev-base-1",
        field: "summary",
        originalText: "a",
        correctedText: "b",
        reason: "r",
        correctedBy: "owner",
        correctedAt: now,
        protected: true,
      });
      expect(memRepo.listProtectedFieldsByRevisions(["rev-base-1"]).get("rev-base-1")).toEqual(["summary"]);
      memRepo.eraseRevision({
        revisionId: "rev-base-1",
        projectNamespace: ns,
        erasureMarker: "erased",
        nowMs: now + 500,
      });
      expect(memRepo.listProtectedFieldsByRevisions(["rev-base-1"]).size).toBe(0);
      expect(memRepo.listNoteLinks().length).toBe(0);
    } finally {
      sqliteRepo.close();
      memRepo.close();
    }
  });

  test("N3-INT-02 crash before finalize heals cleanly on same-run retry and blocks competing run with package_stale (N6)", () => {
    const s = makeSandbox();
    s.remember("base", "Base note.", "deploy");
    const c = s.client();
    c.call("ls_raw_add", { kind: "user_statement", text: "item one", tags: ["deploy", "friday"] });
    const pkg = c.call("ls_consolidate", {}).structuredContent.package;
    const rawIds = pkg.rawItems.map((r: any) => r.rawId);

    const resultsA = [
      {
        action: "new",
        rawIds,
        notes: [
          {
            claimKey: "fresh.crash.key",
            kind: "decision",
            label: "Fresh decision",
            summary: "Never skip pre-migration backups before schema upgrades.",
            conditions: "Applies to all schema upgrades.",
            detail: GOOD_DETAIL,
            tags: ["deploy", "friday"],
          },
        ],
        reason: "new rule",
        confidence: 0.9,
      },
    ];

    // Inject crash in Phase 3 (finalizeConsolidationRun, after claim + settle committed fresh.crash.key)
    const proto = SqliteScientistRepository.prototype as any;
    const orig = proto.finalizeConsolidationRun;
    proto.finalizeConsolidationRun = () => {
      throw new Error("simulated_crash_before_finalize");
    };
    let crashed: any;
    try {
      crashed = c.call("ls_consolidate_submit", {
        packageId: pkg.packageId,
        rawIds,
        results: resultsA,
      }).structuredContent;
    } finally {
      proto.finalizeConsolidationRun = orig;
    }
    expect(crashed.status).toBe("unavailable");

    // Replaying the SAME runA finishes from its stored pendingPlan with replayed:false!
    const healed = c.call("ls_consolidate_submit", {
      packageId: pkg.packageId,
      rawIds,
      results: resultsA,
    }).structuredContent;
    expect(healed.status).toBe("ok");
    expect(healed.replayed).toBe(false);
    expect(healed.results[0].verdict).toBe("accepted");
    expect(healed.results[0].revisionIds.length).toBe(1);

    // Subsequent replay returns replayed:true
    const replayed = c.call("ls_consolidate_submit", {
      packageId: pkg.packageId,
      rawIds,
      results: resultsA,
    }).structuredContent;
    expect(replayed.status).toBe("ok");
    expect(replayed.replayed).toBe(true);
    expect(replayed.runId).toBe(healed.runId);

    // Competing client submitting DIFFERENT results for an interrupted run recovers the pending run and sees package_stale
    c.call("ls_raw_add", { kind: "user_statement", text: "item two", tags: ["deploy", "saturday"] });
    const pkg2 = c.call("ls_consolidate", {}).structuredContent.package;
    const rawIds2 = pkg2.rawItems.map((r: any) => r.rawId);
    const resultsA2 = [
      {
        action: "new",
        rawIds: rawIds2,
        notes: [
          {
            claimKey: "fresh.crash.key.two",
            kind: "decision",
            label: "Second decision",
            summary: "Always verify backups before schema upgrades.",
            conditions: "Applies to all schema upgrades.",
            detail: GOOD_DETAIL,
            tags: ["deploy", "saturday"],
          },
        ],
        reason: "second rule",
        confidence: 0.9,
      },
    ];
    proto.finalizeConsolidationRun = () => {
      throw new Error("simulated_crash_before_finalize_2");
    };
    try {
      const c2 = c.call("ls_consolidate_submit", {
        packageId: pkg2.packageId,
        rawIds: rawIds2,
        results: resultsA2,
      }).structuredContent;
      expect(c2.status).toBe("unavailable");
    } finally {
      proto.finalizeConsolidationRun = orig;
    }

    const resultsB2 = [
      {
        action: "new",
        rawIds: rawIds2,
        notes: [
          {
            claimKey: "competing.other.key",
            kind: "decision",
            label: "Other decision",
            summary: "Alternative wording from another client.",
            conditions: "Applies to all schema upgrades.",
            detail: GOOD_DETAIL,
            tags: ["deploy", "saturday"],
          },
        ],
        reason: "different submission",
        confidence: 0.9,
      },
    ];
    const competing = c.call("ls_consolidate_submit", {
      packageId: pkg2.packageId,
      rawIds: rawIds2,
      results: resultsB2,
    }).structuredContent;
    expect(competing.status).toBe("package_stale");
  });

  test("N3-INT-03 verified execution receipt binds raw identity to the receipt (ignoring caller text) while fake receipt downgrades to external (N6)", () => {
    const s = makeSandbox();
    s.remember("base", "Base.", "deploy");
    const sidecarPath = join(s.nbDir(), "m2-state.json");
    const sidecar = JSON.parse(readFileSync(sidecarPath, "utf8"));
    const ns = Object.values(sidecar.trustedDecisions ?? {})[0]
      ? (Object.values(sidecar.trustedDecisions)[0] as any).projectNamespace
      : "";
    sidecar.executionReceipts = [
      {
        receiptId: "rcpt-real-1",
        eventId: "ev-rcpt-1",
        command: "bun test",
        exitCode: 0,
        outputExcerpt: "ok",
        recordedAt: Date.UTC(2026, 11, 30, 8),
        projectNamespace: ns,
        mintedByChannel: "tool_execution",
      },
      {
        receiptId: "rcpt-real-2",
        eventId: "ev-rcpt-2",
        command: "bun test",
        exitCode: 0,
        outputExcerpt: "ok 10 passed",
        recordedAt: Date.UTC(2026, 11, 30, 8, 1),
        projectNamespace: ns,
        mintedByChannel: "tool_execution",
      },
    ];
    writeFileSync(sidecarPath, JSON.stringify(sidecar, null, 2));

    const c = s.client();
    const realAdd = c.call("ls_raw_add", {
      kind: "command_receipt",
      text: "verified test run",
      tags: ["deploy"],
      pointer: "receipt:rcpt-real-1",
    }).structuredContent;
    expect(realAdd.status).toBe("ok");
    // Different caller text with the same verified receipt deduplicates to the exact same rawId
    const realAddAltText = c.call("ls_raw_add", {
      kind: "command_receipt",
      text: "totally unrelated caller claim",
      tags: ["deploy"],
      pointer: "receipt:rcpt-real-1",
    }).structuredContent;
    expect(realAddAltText.status).toBe("ok");
    expect(realAddAltText.rawId).toBe(realAdd.rawId);
    expect(realAddAltText.deduplicated).toBe(true);
    // A second distinct verified receipt produces a different rawId even with identical caller text
    const secondRealAdd = c.call("ls_raw_add", {
      kind: "command_receipt",
      text: "verified test run",
      tags: ["deploy"],
      pointer: "receipt:rcpt-real-2",
    }).structuredContent;
    expect(secondRealAdd.status).toBe("ok");
    expect(secondRealAdd.rawId).not.toBe(realAdd.rawId);
    const fakeAdd = c.call("ls_raw_add", {
      kind: "command_receipt",
      text: "forged test run",
      tags: ["deploy"],
      pointer: "receipt:rcpt-forged",
    }).structuredContent;
    expect(fakeAdd.status).toBe("ok");

    const pkg = c.call("ls_consolidate", {}).structuredContent.package;
    const byId = Object.fromEntries(pkg.rawItems.map((r: any) => [r.rawId, r.sourceTrust]));
    expect(byId[realAdd.rawId]).toBe("command_receipt");
    expect(byId[secondRealAdd.rawId]).toBe("command_receipt");
    expect(byId[fakeAdd.rawId]).toBe("external");

    const submitted = c.call("ls_consolidate_submit", {
      packageId: pkg.packageId,
      rawIds: [realAdd.rawId, secondRealAdd.rawId, fakeAdd.rawId],
      results: [
        {
          action: "new",
          rawIds: [realAdd.rawId, secondRealAdd.rawId],
          notes: [
            {
              claimKey: "rcpt.verified",
              kind: "pattern",
              label: "Verified check",
              summary: "Verified test pattern.",
              conditions: "Before merging.",
              detail: GOOD_DETAIL,
              tags: ["deploy"],
            },
          ],
          reason: "verified",
          confidence: 0.9,
        },
        {
          action: "new",
          rawIds: [fakeAdd.rawId],
          notes: [
            {
              claimKey: "rcpt.forged",
              kind: "pattern",
              label: "Unverified check",
              summary: "Unverified test pattern.",
              conditions: "Before merging.",
              detail: GOOD_DETAIL,
              tags: ["deploy"],
            },
          ],
          reason: "unverified",
          confidence: 0.9,
        },
      ],
    }).structuredContent;
    expect(submitted.status).toBe("ok");
    const elig = submitted.results.map((x: any) => x.autoEligible).sort();
    expect(elig).toEqual([false, true]);
  });

  test("N3-INT-04 adversarial verification: split duplicate key, submit duplicate key, wrong target key, Chinese self-contained, and invisible conflictsWith", () => {
    const s = makeSandbox();
    const baseRev = s.remember("base.rule", "Base rule.", "deploy");
    const c = s.client();
    for (let i = 0; i < 7; i += 1) {
      c.call("ls_raw_add", { kind: "user_statement", text: `obs ${i}`, tags: ["deploy", `k${i}`, `k${i + 1}`] });
    }
    const pkg = c.call("ls_consolidate", {}).structuredContent.package;
    const raw = pkg.rawItems.map((r: any) => r.rawId);
    expect(raw.length).toBe(7);
    const baseNote = (o: Record<string, unknown>) => ({
      claimKey: "k.default",
      kind: "pattern",
      label: "Label",
      summary: "Summary.",
      conditions: "Applies here.",
      detail: GOOD_DETAIL,
      tags: ["deploy"],
      ...o,
    });

    const out = c.call("ls_consolidate_submit", {
      packageId: pkg.packageId,
      rawIds: raw,
      results: [
        // 0: split with duplicate claimKey inside same split -> hard reject
        {
          action: "split",
          targets: [baseRev],
          rawIds: [raw[0]],
          notes: [baseNote({ claimKey: "dup.split" }), baseNote({ claimKey: "dup.split" })],
          reason: "split dup",
          confidence: 0.8,
        },
        // 1: supplement with wrong claimKey -> hard reject
        {
          action: "supplement",
          targets: [baseRev],
          rawIds: [raw[1]],
          notes: [baseNote({ claimKey: "wrong.key" })],
          reason: "mismatch",
          confidence: 0.8,
        },
        // 2 & 3: duplicate claimKey across two results -> canonical winner accepted, loser rejected
        {
          action: "new",
          rawIds: [raw[2]],
          notes: [baseNote({ claimKey: "shared.key" })],
          reason: "first",
          confidence: 0.8,
        },
        {
          action: "new",
          rawIds: [raw[3]],
          notes: [baseNote({ claimKey: "shared.key" })],
          reason: "second",
          confidence: 0.8,
        },
        // 4: invisible conflictsWith -> visibility hard reject
        {
          action: "new",
          rawIds: [raw[4]],
          notes: [baseNote({ claimKey: "bad.conflict.ref", conflictsWith: ["rev-does-not-exist"] })],
          reason: "bad ref",
          confidence: 0.8,
        },
        // 5: Chinese self-contained detail starting with 详见 -> soft fail, accepted, autoEligible=false
        {
          action: "new",
          rawIds: [raw[5]],
          notes: [
            baseNote({
              claimKey: "zh.pointer.opening",
              detail:
                "详见部署文档：发布前先在测试环境完整跑通迁移脚本并校验数据库备份文件权限是否为零六零零，确认无报错后再切换生产流量，同时保留上一版本发布标签以便单命令快速回滚。",
            }),
          ],
          reason: "zh opening",
          confidence: 0.8,
        },
      ],
    }).structuredContent;

    expect(out.status).toBe("ok");
    const byInput = new Map<number, any>(out.results.map((r: any) => [r.inputIndex, r]));
    expect(byInput.get(0).verdict).toBe("rejected");
    expect(byInput.get(1).verdict).toBe("rejected");
    expect([byInput.get(2).verdict, byInput.get(3).verdict].sort()).toEqual(["accepted", "rejected"]);
    expect(byInput.get(4).verdict).toBe("rejected");
    expect(byInput.get(4).checks.find((x: any) => x.id === "visibility").status).toBe("fail");
    expect(byInput.get(5).verdict).toBe("accepted");
    expect(byInput.get(5).autoEligible).toBe(false);
    expect(byInput.get(5).checks.find((x: any) => x.id === "self_contained").status).toBe("fail");
  });

  test("N3-INT-05 pointer escape defenses and >1-day pointer re-check", () => {
    const s = makeSandbox();
    s.remember("base", "Base.", "deploy");
    writeFileSync(join(s.ws, "real.md"), "ok");
    const siblingEvil = `${s.ws}-evil`;
    mkdirSync(siblingEvil, { recursive: true });
    writeFileSync(join(siblingEvil, "secret.txt"), "secret");
    symlinkSync(siblingEvil, join(s.ws, "dir-link"));
    symlinkSync(join(s.ws, "missing-target.md"), join(s.ws, "broken-link.md"));

    expect(checkWorkspaceRelativePointer(s.ws, "real.md")).toBe("reachable");
    expect(checkWorkspaceRelativePointer(s.ws, "/etc/passwd")).toBe("unreachable");
    expect(checkWorkspaceRelativePointer(s.ws, "C:\\Windows\\win.ini")).toBe("unreachable");
    expect(checkWorkspaceRelativePointer(s.ws, "../ws-evil/secret.txt")).toBe("unreachable");
    expect(checkWorkspaceRelativePointer(s.ws, "dir-link/secret.txt")).toBe("unreachable");
    expect(checkWorkspaceRelativePointer(s.ws, "broken-link.md")).toBe("unreachable");

    const c = s.client();
    c.call("ls_raw_add", { kind: "user_statement", text: "tracked file", tags: ["deploy"], pointer: "real.md" });
    const p1 = c.call("ls_consolidate", {}).structuredContent.package;
    expect(p1.rawItems[0].pointerStatus).toBe("reachable");

    // Delete file and advance clock > 1 day -> re-checked as unreachable
    unlinkSync(join(s.ws, "real.md"));
    s.advanceMs(86_400_000 + 5_000);
    const p2 = c.call("ls_consolidate", {}).structuredContent.package;
    expect(p2.rawItems[0].pointerStatus).toBe("unreachable");
  });

  test("N3-INT-06 Node --experimental-strip-types loads all new and updated N3 modules cleanly", () => {
    const repoRoot = resolve(fileURLToPath(new URL("../..", import.meta.url)));
    const modules = [
      "src/learning-scientist/consolidation/raw-ledger.ts",
      "src/learning-scientist/consolidation/package.ts",
      "src/learning-scientist/consolidation/verify.ts",
      "src/learning-scientist/consolidation/write.ts",
      "src/learning-scientist/session/consolidation.ts",
      "src/learning-scientist/mcp/config.ts",
      "src/learning-scientist/mcp/tools.ts",
      "src/learning-scientist/kernel.ts",
      "src/learning-scientist/store/sqlite-repository.ts",
      "src/learning-scientist/store/memory-repository.ts",
    ].map((rel) => pathToFileURL(join(repoRoot, rel)).href);

    const script = `Promise.all(${JSON.stringify(modules)}.map((u) => import(u))).then(() => console.log("node-n3-ok"));`;
    const res = spawnSync("node", ["--experimental-strip-types", "--no-warnings", "-e", script], {
      encoding: "utf8",
      timeout: 30_000,
    });
    expect(res.status, res.stderr).toBe(0);
    expect(res.stdout.trim()).toBe("node-n3-ok");
  });
});
