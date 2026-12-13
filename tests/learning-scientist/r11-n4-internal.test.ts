// r11 N4 internal tests: SQLite/InMemory repository parity, authority boundary matrix,
// cross-scope confirmed > auto > proposal precedence, rate-limit boundary, protected chain
// inheritance & cycle safety, review --text, and Node strip-types compatibility.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import {
  computeCrossScriptFlags,
  snapshotActiveRateRules,
} from "../../src/learning-scientist/session/cross-script-review.ts";
import { runLearningSolve } from "../../src/learning-scientist/session/solve.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import {
  isIndependentConflictWithPrior,
  isRestatementOfPrior,
  openWorkspaceKernel,
} from "../../src/learning-scientist/session/workspace-store.ts";
import { InMemoryScientistRepository } from "../../src/learning-scientist/store/memory-repository.ts";
import type { ScientistRepository } from "../../src/learning-scientist/store/repository.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type GrantRecord,
  type NoteRevisionRecord,
  type RecallLifecycleRecord,
  type WorkspaceCoordinates,
} from "../../src/learning-scientist/store/types.ts";

const cleanupDirs: string[] = [];
function makeTmpDir(prefix: string): string {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  cleanupDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    rmSync(dir, { recursive: true, force: true });
  }
});

function makeCoords(ns = "proj-n4-internal"): WorkspaceCoordinates {
  return {
    projectNamespace: ns,
    worktreeId: "wt-main",
    taskStreamId: "stream-1",
    workspaceEpochId: "epoch-1",
  };
}

function makeGrant(ns = "proj-n4-internal"): GrantRecord {
  return {
    grantId: "grant-n4",
    principal: "owner",
    projectNamespace: ns,
    sourceBounds: { allowedSourceKinds: ["chat", "code", "document", "tool_result", "local_witness"] },
    purposes: ["ingest", "settle", "compile", "inspect", "correct", "host_compose"],
    destination: "local-test",
    state: "active",
    generation: 1,
    updatedAt: 1_000,
  };
}

function makeRev(overrides: Partial<NoteRevisionRecord> & { revisionId: string }): NoteRevisionRecord {
  return {
    parentRevisionId: null,
    supersededTargetRevisionId: null,
    scope: "project",
    projectNamespace: "proj-n4-internal",
    claimKey: "key.default",
    kind: "decision",
    effectiveContent: {
      label: "Default label",
      summary: "Default summary",
      conditions: "Always.",
      detail: "Default detail body.",
      tags: ["deploy"],
    },
    applicability: "Always.",
    validity: "supported_in_context",
    trustTier: "confirmed",
    provenance: {
      sourceKind: "chat",
      sourceRef: "test://1",
      observedAt: 1_000,
      originatingTaskId: "task-1",
    },
    grantId: "grant-n4",
    grantGeneration: 1,
    createdAt: 1_000,
    author: "owner",
    ...overrides,
  };
}

function makeLc(
  revisionId: string,
  overrides: Partial<RecallLifecycleRecord> = {},
): RecallLifecycleRecord {
  return {
    revisionId,
    projectNamespace: "proj-n4-internal",
    scope: "project",
    exposure: "detail",
    retentionState: "active",
    dependencyInvalidated: false,
    invalidationReason: null,
    erasureMarker: null,
    mandatory: false,
    updatedAt: 1_000,
    ...overrides,
  };
}

function commitOne(
  kernel: ScientistKernel,
  coords: WorkspaceCoordinates,
  eventId: string,
  rev: NoteRevisionRecord,
  lc: RecallLifecycleRecord,
  nowMs: number,
): void {
  const ing = kernel.ingest({
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    coords,
    principal: "owner",
    grantId: "grant-n4",
    eventId,
    intent: rev.supersededTargetRevisionId ? "replace" : "observe",
    authority: "authorized_user",
    sourceKind: "chat",
    text: rev.effectiveContent.summary,
    observedAt: nowMs,
    tags: rev.effectiveContent.tags,
  });
  expect(ing.status).toBe("accepted");
  if (ing.status !== "accepted") throw new Error("ingest failed");
  const stream = kernel.repository.getStreamEpoch(coords)!;
  const disp = [
    {
      eventId,
      sequence: ing.event.sequence,
      kind: "published_revision" as const,
      publishedRevisionId: rev.revisionId,
    },
  ];
  const commitId = `commit-${eventId}`;
  const res = kernel.settle({
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    coords,
    principal: "owner",
    grantId: "grant-n4",
    expectedGrantGeneration: 1,
    expectedSnapshotRevision: stream.snapshotRevision,
    commitId,
    writerId: "test-writer",
    dispositions: disp,
    payloadDigest: syncCanonicalSha256({ commitId, disp, rev }),
    eventPayloadDigests: { [eventId]: ing.event.payloadDigest },
    newRevisions: [rev],
    newLifecycles: [lc],
    newEvidenceEdges: [],
    alignToHead: true,
    nowMs,
  });
  expect(res.status).toBe("published");
}

function runRepoParityChecks(createRepo: () => ScientistRepository): void {
  const repo = createRepo();
  try {
    const coords = makeCoords();
    repo.putGrant(makeGrant());
    repo.ensureStreamEpoch({ coords, workspaceAnchor: null, nowMs: 1_000 });
    const kernel = new ScientistKernel({ repository: repo, now: () => 1_000 });

    // 1. mandatory_requires_confirmed_tier on both backends (isolated stream so rollback leaves main stream clean)
    const badStreamCoords = { ...coords, taskStreamId: "stream-bad-mand" };
    repo.ensureStreamEpoch({ coords: badStreamCoords, workspaceAnchor: null, nowMs: 1_000 });
    const badAuto = makeRev({
      revisionId: "rev-auto-mand",
      claimKey: "mand.auto",
      validity: "supported_in_context",
      trustTier: "auto",
    });
    expect(() =>
      commitOne(kernel, badStreamCoords, "ev-bad-mand", badAuto, makeLc("rev-auto-mand", { mandatory: true }), 1_100),
    ).toThrow(/mandatory_requires_confirmed_tier/);

    // 2. Chain-walking listProtectedFieldsByRevisions + override with protected=false
    const r0 = makeRev({ revisionId: "rev-chain-0", claimKey: "chain.k", createdAt: 1_200, trustTier: "auto" });
    const r1 = makeRev({
      revisionId: "rev-chain-1",
      parentRevisionId: "rev-chain-0",
      supersededTargetRevisionId: "rev-chain-0",
      claimKey: "chain.k",
      createdAt: 1_300,
      trustTier: "confirmed",
    });
    const r2 = makeRev({
      revisionId: "rev-chain-2",
      parentRevisionId: "rev-chain-1",
      supersededTargetRevisionId: "rev-chain-1",
      claimKey: "chain.k",
      createdAt: 1_400,
      trustTier: "confirmed",
    });
    commitOne(kernel, coords, "ev-c0", r0, makeLc("rev-chain-0"), 1_200);
    commitOne(kernel, coords, "ev-c1", r1, makeLc("rev-chain-1"), 1_300);
    commitOne(kernel, coords, "ev-c2", r2, makeLc("rev-chain-2"), 1_400);

    repo.recordCorrection({
      correctionId: "corr-1",
      revisionId: "rev-chain-1",
      field: "summary",
      originalText: "a",
      correctedText: "b",
      reason: "r1",
      correctedBy: "owner",
      correctedAt: 1_300,
      protected: true,
    });
    repo.recordCorrection({
      correctionId: "corr-2",
      revisionId: "rev-chain-2",
      field: "conditions",
      originalText: "c",
      correctedText: "d",
      reason: "r2",
      correctedBy: "owner",
      correctedAt: 1_400,
      protected: true,
    });
    // Idempotent duplicate correctionId
    repo.recordCorrection({
      correctionId: "corr-2",
      revisionId: "rev-chain-2",
      field: "conditions",
      originalText: "c",
      correctedText: "d",
      reason: "r2",
      correctedBy: "owner",
      correctedAt: 1_400,
      protected: true,
    });
    expect(repo.listCorrections("rev-chain-2").length).toBe(1);
    expect(repo.listProtectedFieldsByRevisions(["rev-chain-2"]).get("rev-chain-2")).toEqual([
      "conditions",
      "summary",
    ]);
    expect(repo.listSupersedingRevisions("proj-n4-internal", "rev-chain-0").map((r) => r.revisionId)).toEqual([
      "rev-chain-1",
    ]);

    // 3. Cross-scope confirmed > auto > proposal precedence (even when auto has higher scope & newer timestamp)
    const teamConf = makeRev({
      revisionId: "rev-prec-team-conf",
      scope: "team",
      claimKey: "prec.key",
      createdAt: 1_000,
      trustTier: "confirmed",
      effectiveContent: {
        label: "Team confirmed",
        summary: "Confirmed team rule wins.",
        conditions: "Always.",
        detail: "Confirmed team detail.",
        tags: ["prec"],
      },
    });
    const projAuto = makeRev({
      revisionId: "rev-prec-proj-auto",
      scope: "project",
      claimKey: "prec.key",
      createdAt: 5_000,
      trustTier: "auto",
      effectiveContent: {
        label: "Proj auto",
        summary: "Auto project rule loses.",
        conditions: "Always.",
        detail: "Auto project detail.",
        tags: ["prec"],
      },
    });
    commitOne(kernel, coords, "ev-prec-1", teamConf, makeLc("rev-prec-team-conf", { scope: "team" }), 1_500);
    commitOne(kernel, coords, "ev-prec-2", projAuto, makeLc("rev-prec-proj-auto", { scope: "project" }), 5_000);

    const compiled = kernel.compile({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: "owner",
      grantId: "grant-n4",
      input: "check prec",
      tags: ["prec"],
      budgetBytes: 8_192,
      nowMs: 6_000,
    });
    expect(compiled.status).toBe("ready");
    if (compiled.status === "ready") {
      const hit = compiled.payload.history.find((s) => s.claimKey === "prec.key");
      expect(hit?.revisionId).toBe("rev-prec-team-conf");
      expect(hit?.text).not.toContain("[AUTO / NOT USER-CONFIRMED]");
    }

    // 4. Auto note alone carries banner + requiresInspectionBeforeAction=true, and beats proposal on same key
    const autoSolo = makeRev({
      revisionId: "rev-auto-solo",
      claimKey: "auto.solo",
      createdAt: 2_000,
      trustTier: "auto",
      effectiveContent: {
        label: "Auto solo",
        summary: "Auto solo summary.",
        conditions: "Always.",
        detail: "Auto solo detail.",
        tags: ["solo"],
      },
    });
    const propSolo = makeRev({
      revisionId: "rev-prop-solo",
      claimKey: "auto.solo",
      createdAt: 9_000,
      validity: "proposed",
      trustTier: "proposal",
      effectiveContent: {
        label: "Prop solo",
        summary: "Proposal solo summary.",
        conditions: "Always.",
        detail: "Proposal solo detail.",
        tags: ["solo"],
      },
    });
    commitOne(kernel, coords, "ev-solo-1", autoSolo, makeLc("rev-auto-solo"), 2_000);
    commitOne(kernel, coords, "ev-solo-2", propSolo, makeLc("rev-prop-solo"), 9_000);

    const compiledSolo = kernel.compile({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: "owner",
      grantId: "grant-n4",
      input: "check solo",
      tags: ["solo"],
      budgetBytes: 8_192,
      nowMs: 10_000,
    });
    expect(compiledSolo.status).toBe("ready");
    if (compiledSolo.status === "ready") {
      const hit = compiledSolo.payload.history.find((s) => s.claimKey === "auto.solo");
      expect(hit?.revisionId).toBe("rev-auto-solo");
      expect(hit?.requiresInspectionBeforeAction).toBe(true);
      expect(hit?.text).toContain("[AUTO / NOT USER-CONFIRMED]");
      expect(hit?.text).not.toContain("[PROPOSED");
    }

    // 5. Raw fade, revival, ledger_full on revival, run listing, links, and undo shared raw protection
    const u1 = repo.upsertRawItem({
      rawId: "raw-1",
      projectNamespace: "proj-n4-internal",
      sourceKind: "chat",
      sourceTrust: "user",
      contentHash: "sha256:h1",
      evidencePointer: "",
      pointerStatus: "not_applicable",
      pointerCheckedAt: null,
      tags: ["alpha"],
      maxOpenItems: 10,
      nowMs: 1_000,
    });
    const u2 = repo.upsertRawItem({
      rawId: "raw-2",
      projectNamespace: "proj-n4-internal",
      sourceKind: "chat",
      sourceTrust: "user",
      contentHash: "sha256:h2",
      evidencePointer: "",
      pointerStatus: "not_applicable",
      pointerCheckedAt: null,
      tags: ["alpha"],
      maxOpenItems: 10,
      nowMs: 5_000,
    });
    expect(u1.status).toBe("ok");
    expect(u2.status).toBe("ok");
    expect(repo.fadeExpiredRawItems("proj-n4-internal", 3_000, 10_000)).toBe(1);
    expect(repo.countOpenRawItems("proj-n4-internal")).toBe(1);

    // Reviving raw-1 when maxOpenItems=1 hits ledger_full
    const fullRevive = repo.upsertRawItem({
      rawId: "raw-1",
      projectNamespace: "proj-n4-internal",
      sourceKind: "chat",
      sourceTrust: "user",
      contentHash: "sha256:h1",
      evidencePointer: "",
      pointerStatus: "not_applicable",
      pointerCheckedAt: null,
      tags: ["beta"],
      maxOpenItems: 1,
      nowMs: 11_000,
    });
    expect(fullRevive.status).toBe("ledger_full");

    // Reviving raw-1 with capacity succeeds and merges tags
    const revived = repo.upsertRawItem({
      rawId: "raw-1",
      projectNamespace: "proj-n4-internal",
      sourceKind: "chat",
      sourceTrust: "user",
      contentHash: "sha256:h1",
      evidencePointer: "",
      pointerStatus: "not_applicable",
      pointerCheckedAt: null,
      tags: ["beta"],
      maxOpenItems: 10,
      nowMs: 11_000,
    });
    expect(revived.status).toBe("ok");
    if (revived.status === "ok") {
      expect(revived.deduplicated).toBe(true);
      expect(revived.item.status).toBe("new");
      expect(revived.item.tags).toEqual(["alpha", "beta"]);
    }

    // Runs, links, and undo preserving raw items consumed by another active run
    repo.recordConsolidationRun({
      run: {
        runId: "run-a",
        projectNamespace: "proj-n4-internal",
        inputPackageHash: "pkg-a",
        aiOutputHash: "sha256:oa",
        verificationJson: JSON.stringify({ results: [] }),
        writesJson: JSON.stringify({
          revisionIds: ["rev-auto-solo"],
          linkIds: ["link-1"],
          rawTransitions: [
            { rawId: "raw-1", from: "new", to: "consolidated" },
            { rawId: "raw-2", from: "new", to: "consolidated" },
          ],
          tiers: { "rev-auto-solo": "auto" },
          autoWritten: 1,
        }),
        createdAt: 20_000,
        revertedAt: null,
      },
      links: [
        {
          linkId: "link-1",
          sourceRevisionId: "rev-auto-solo",
          targetRevisionId: "rev-chain-2",
          kind: "conflicts_with",
          createdAt: 20_000,
          createdBy: "consolidation",
        },
      ],
      rawTransitions: [
        { rawId: "raw-1", from: "new", to: "consolidated" },
        { rawId: "raw-2", from: "new", to: "consolidated" },
      ],
      nowMs: 20_000,
    });
    repo.recordConsolidationRun({
      run: {
        runId: "run-b",
        projectNamespace: "proj-n4-internal",
        inputPackageHash: "pkg-b",
        aiOutputHash: "sha256:ob",
        verificationJson: JSON.stringify({ results: [] }),
        writesJson: JSON.stringify({
          revisionIds: [],
          linkIds: [],
          rawTransitions: [{ rawId: "raw-2", from: "new", to: "consolidated" }],
          tiers: {},
          autoWritten: 0,
        }),
        createdAt: 25_000,
        revertedAt: null,
      },
      links: [],
      rawTransitions: [{ rawId: "raw-2", from: "new", to: "consolidated" }],
      nowMs: 25_000,
    });

    expect(repo.listLinksBySourceRevisions(["rev-auto-solo"]).get("rev-auto-solo")?.length).toBe(1);
    expect(repo.listConsolidationRuns("proj-n4-internal", { limit: 1 }).map((r) => r.runId)).toEqual([
      "run-b",
    ]);
    expect(repo.listConsolidationRuns("proj-n4-internal", { sinceMs: 20_000 }).map((r) => r.runId)).toEqual([
      "run-b",
    ]);

    const revRes = repo.markConsolidationRunReverted({
      projectNamespace: "proj-n4-internal",
      runId: "run-a",
      revertedAt: 30_000,
      restoreRawIds: ["raw-1", "raw-2"],
      nowMs: 30_000,
    });
    expect(revRes.status).toBe("reverted");
    // raw-2 is still consumed by active run-b, so only raw-1 is restored!
    expect(revRes.restoredRawIds).toEqual(["raw-1"]);
    const rawMap = new Map(
      repo.getRawItemsByIds("proj-n4-internal", ["raw-1", "raw-2"]).map((r) => [r.rawId, r.status]),
    );
    expect(rawMap.get("raw-1")).toBe("new");
    expect(rawMap.get("raw-2")).toBe("consolidated");

    const revAgain = repo.markConsolidationRunReverted({
      projectNamespace: "proj-n4-internal",
      runId: "run-a",
      revertedAt: 31_000,
      restoreRawIds: ["raw-1"],
      nowMs: 31_000,
    });
    expect(revAgain.status).toBe("already_reverted");
  } finally {
    repo.close();
  }
}

describe("r11 N4 internal tests", () => {
  test("SQLite and InMemory repositories have full N4 method and precedence parity", () => {
    const dir = makeTmpDir("ls-n4-parity-");
    runRepoParityChecks(() => new InMemoryScientistRepository());
    runRepoParityChecks(() => new SqliteScientistRepository({ dbPath: join(dir, "nb.sqlite") }));
  });

  test("authority boundary matrix: auto notes never qualify in solve, cross-script-review, or workspace-store rate checks", () => {
    const dir = makeTmpDir("ls-n4-auth-");
    const ws = join(dir, "ws");
    const home = join(dir, "home");
    const env = { HOME: home, LEARNING_SCIENTIST_HOME: join(home, ".learning-scientist") };

    // Authorize workspace
    const rem = runLearningScientistCli({
      argv: [
        "remember",
        "--workspace",
        ws,
        "--principal",
        "owner",
        "--key",
        "seed.key",
        "--summary",
        "Seed rule.",
        "--tags",
        "seed",
        "--apply",
      ],
      env,
      forbiddenRoots: [],
      confirm: () => "yes",
    });
    // Workspace must exist first
    expect(rem.exitCode).not.toBe(0);

    const wsReal = makeTmpDir("ls-n4-auth-ws-");
    const lsHome = join(home, ".learning-scientist");
    withLearningStorage({ root: lsHome, forbiddenRoots: [] }, () => {
      const remOk = runLearningScientistCli({
        argv: [
          "remember",
          "--workspace",
          wsReal,
          "--principal",
          "owner",
          "--key",
          "seed.key",
          "--summary",
          "Seed rule.",
          "--tags",
          "seed",
          "--apply",
        ],
        env,
        forbiddenRoots: [],
        confirm: () => "yes",
      });
      expect(remOk.exitCode).toBe(0);

      // Write an auto rate rule into the workspace notebook
      const handle = openWorkspaceKernel(wsReal, { principal: "owner", requireExistingGrant: true });
      try {
        const autoRateRev: NoteRevisionRecord = {
          revisionId: "rev-auto-rate-1",
          parentRevisionId: null,
          supersededTargetRevisionId: null,
          scope: "project",
          projectNamespace: handle.projectNamespace,
          claimKey: "rate:widgets->tokens",
          kind: "pattern",
          effectiveContent: {
            label: "Auto widget rate",
            summary: "1 widget equals 5 tokens.",
            conditions: "Always.",
            detail: "Structured rule: 1 widget = 5 tokens.\nrate:widgets->tokens = 5",
            tags: ["widget", "token", "rate"],
          },
          applicability: "Always.",
          validity: "supported_in_context",
          trustTier: "auto",
          provenance: {
            sourceKind: "chat",
            sourceRef: "consolidation-run://run-test",
            observedAt: 2_000,
            originatingTaskId: "consolidation-run-test",
          },
          grantId: handle.grant.grantId,
          grantGeneration: handle.grant.generation,
          createdAt: 2_000,
          author: "consolidation",
        };
        const ing = handle.kernel.ingest({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords: handle.coords,
          principal: "owner",
          grantId: handle.grant.grantId,
          eventId: "ev-auto-rate",
          intent: "observe",
          authority: "quoted_data",
          sourceKind: "chat",
          text: autoRateRev.effectiveContent.summary,
          observedAt: 2_000,
          tags: ["widget", "token"],
        });
        expect(ing.status).toBe("accepted");
        if (ing.status === "accepted") {
          const stream = handle.repo.getStreamEpoch(handle.coords)!;
          const disp = [
            {
              eventId: "ev-auto-rate",
              sequence: ing.event.sequence,
              kind: "published_revision" as const,
              publishedRevisionId: "rev-auto-rate-1",
            },
          ];
          const settled = handle.kernel.settle({
            schemaVersion: PROTOCOL_SCHEMA_VERSION,
            coords: handle.coords,
            principal: "owner",
            grantId: handle.grant.grantId,
            expectedGrantGeneration: handle.grant.generation,
            expectedSnapshotRevision: stream.snapshotRevision,
            commitId: "commit-auto-rate",
            writerId: "consolidation",
            dispositions: disp,
            payloadDigest: syncCanonicalSha256({ disp, autoRateRev }),
            eventPayloadDigests: { "ev-auto-rate": ing.event.payloadDigest },
            newRevisions: [autoRateRev],
            newLifecycles: [
              makeLc("rev-auto-rate-1", { projectNamespace: handle.projectNamespace }),
            ],
            newEvidenceEdges: [],
            alignToHead: true,
            nowMs: 2_000,
          });
          expect(settled.status).toBe("published");
        }

        // Cross-script-review ignores auto revisions
        const activeRates = snapshotActiveRateRules(handle.repo, handle.coords);
        expect(activeRates.some((r) => r.revisionId === "rev-auto-rate-1")).toBe(false);
        expect(computeCrossScriptFlags(activeRates, [], 3_000)).toEqual({});

        // workspace-store restatement & conflict checks require confirmed tier
        const rateSample = {
          inputUnit: "widget",
          outputUnit: "token",
          rate: 5,
          condition: null,
          isHypothesis: false,
          hasArithmeticContradiction: false,
          contradictoryCheck: null,
          isExplicitCorrection: false,
        };
        const msgSample = {
          eventId: "m1",
          role: "user" as const,
          text: "1 widget = 5 tokens",
          lineage: "lin-1",
        };
        const priorRule = {
          format: "worked_rule_v1" as const,
          ruleKind: "linear_rate" as const,
          problem: "convert widgets to tokens",
          conditions: "Always.",
          conditionKey: null,
          wrongJudgment: null,
          errorCause: null,
          checkedExample: null,
          method: "multiply by 5",
          inputUnit: "widget",
          outputUnit: "token",
          rate: 5,
          sourceEventIds: ["ev-auto-rate"],
          lineages: ["lin-1"],
        };
        expect(isRestatementOfPrior(msgSample, rateSample, autoRateRev, priorRule)).toBe(false);
        expect(
          isIndependentConflictWithPrior(
            { ...msgSample, lineage: "lin-2" },
            { ...rateSample, rate: 7 },
            autoRateRev,
            priorRule,
          ),
        ).toBe(false);
      } finally {
        handle.close();
      }

      // Solver abstains on auto-only rate rule
      const solved = runLearningSolve({
        workspace: wsReal,
        principal: "owner",
        question: "How many tokens for 4 widgets?",
      });
      expect(solved.answer).toBeNull();
    });
  });

  test("review --text output, principal mismatch, exact 60m rolling rate boundary, and held replay idempotency", () => {
    const dir = makeTmpDir("ls-n4-e2e-");
    const ws = makeTmpDir("ls-n4-e2e-ws-");
    const home = join(dir, "ls-home");
    mkdirSync(home, { recursive: true });
    const cfgPath = join(dir, "mcp.json");
    let clock = 1_750_000_000_000;
    const env = { HOME: dir, LEARNING_SCIENTIST_HOME: home };

    const cli = (argv: string[]) =>
      runLearningScientistCli({
        argv,
        env,
        forbiddenRoots: [],
        now: () => clock,
        confirm: () => "yes",
      });

    expect(
      cli([
        "remember",
        "--workspace",
        ws,
        "--principal",
        "owner",
        "--key",
        "base.rule",
        "--summary",
        "Base deploy rule.",
        "--tags",
        "deploy",
        "--apply",
      ]).exitCode,
    ).toBe(0);

    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        storageRoot: home,
        workspaces: [
          {
            path: ws,
            authenticatedPrincipal: "owner",
            consolidation: {
              softThresholdBytes: 32768,
              rawPendingThreshold: 20,
              maxPackageBytes: 16384,
              rawRetentionDays: 30,
            },
            autoWrite: { enabled: true, maxPerHour: 1, maxPerRun: 1 },
          },
        ],
      }),
    );

    const server = createLearningMcpServer({
      configPath: cfgPath,
      workspace: ws,
      env,
      forbiddenRoots: [],
      now: () => clock,
    });
    server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }));
    server.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    let nextId = 2;
    const call = (name: string, args: Record<string, unknown>) =>
      (
        JSON.parse(
          server.handleLine(
            JSON.stringify({
              jsonrpc: "2.0",
              id: nextId++,
              method: "tools/call",
              params: { name, arguments: args },
            }),
          )!,
        ) as { result: { structuredContent: Record<string, any> } }
      ).result.structuredContent;

    const detail =
      "Rule: always verify schema versions before running migrations. Method: inspect sqlite schema_migrations and keep a backup before applying any change. Example: copy notebook.sqlite prior to upgrading.";

    // Wave 1 at t=0 consumes the 1/hour quota
    call("ls_raw_add", { kind: "user_statement", text: "raw secret one", tags: ["deploy"] });
    const p1 = call("ls_consolidate", {}).package;
    const r1 = call("ls_consolidate_submit", {
      packageId: p1.packageId,
      rawIds: p1.rawItems.map((x: any) => x.rawId),
      results: [
        {
          action: "new",
          rawIds: p1.rawItems.map((x: any) => x.rawId),
          notes: [
            {
              claimKey: "n4.rate.1",
              kind: "decision",
              label: "Verify migrations",
              summary: "Always verify schema versions before running migrations.",
              conditions: "Applies to all database migrations.",
              detail,
              tags: ["deploy"],
            },
          ],
          reason: "confirmed pattern",
          confidence: 0.9,
        },
      ],
    });
    expect(r1.results[0].tier).toBe("auto");

    // 59m59s later: still inside rolling 60m window -> rate_limited
    clock += 60 * 60_000 - 1_000;
    call("ls_raw_add", { kind: "user_statement", text: "raw secret two", tags: ["deploy"] });
    const p2 = call("ls_consolidate", {}).package;
    const r2 = call("ls_consolidate_submit", {
      packageId: p2.packageId,
      rawIds: p2.rawItems.map((x: any) => x.rawId),
      results: [
        {
          action: "new",
          rawIds: p2.rawItems.map((x: any) => x.rawId),
          notes: [
            {
              claimKey: "n4.rate.2",
              kind: "decision",
              label: "Verify backups",
              summary: "Always create a backup before upgrading.",
              conditions: "Applies to all upgrades.",
              detail,
              tags: ["deploy"],
            },
          ],
          reason: "confirmed pattern",
          confidence: 0.9,
        },
      ],
    });
    expect(r2.results[0].tier).toBe("proposal");
    expect(r2.results[0].autoDemoted).toBe("rate_limited");

    // 2 seconds later (total 60m01s from wave 1): budget resets -> auto succeeds
    clock += 2_000;
    call("ls_raw_add", { kind: "user_statement", text: "raw secret three", tags: ["deploy"] });
    const p3 = call("ls_consolidate", {}).package;
    const r3 = call("ls_consolidate_submit", {
      packageId: p3.packageId,
      rawIds: p3.rawItems.map((x: any) => x.rawId),
      results: [
        {
          action: "new",
          rawIds: p3.rawItems.map((x: any) => x.rawId),
          notes: [
            {
              claimKey: "n4.rate.3",
              kind: "decision",
              label: "Verify rollback",
              summary: "Always test rollback paths before releasing.",
              conditions: "Applies to all releases.",
              detail,
              tags: ["deploy"],
            },
          ],
          reason: "confirmed pattern",
          confidence: 0.9,
        },
      ],
    });
    expect(r3.results[0].tier).toBe("auto");

    // Review --text is deterministic and never leaks raw text; wrong --principal is refused
    const txt1 = cli(["review", "--workspace", ws, "--text"]);
    const txt2 = cli(["review", "--workspace", ws, "--text"]);
    expect(txt1.exitCode).toBe(0);
    expect(txt1.stdout).toBe(txt2.stdout);
    expect(txt1.stdout).toContain("autoNotes:");
    expect(txt1.stdout).not.toContain("raw secret");
    expect(cli(["review", "--workspace", ws, "--principal", "intruder"]).exitCode).not.toBe(0);

    // Correcting label and detail + held replay idempotency
    const autoId = r1.results[0].revisionIds[0] as string;
    const corr1 = cli([
      "review",
      "correct",
      "--workspace",
      ws,
      "--principal",
      "owner",
      "--id",
      autoId,
      "--field",
      "label",
      "--text",
      "Always verify migrations first",
      "--reason",
      "clearer label",
      "--apply",
    ]);
    expect(corr1.exitCode).toBe(0);
    const corrId1 = JSON.parse(corr1.stdout).revisionId as string;

    call("ls_raw_add", { kind: "user_statement", text: "raw secret four", tags: ["deploy"] });
    const p4 = call("ls_consolidate", {}).package;
    const heldArgs = {
      packageId: p4.packageId,
      rawIds: p4.rawItems.map((x: any) => x.rawId),
      results: [
        {
          action: "revise",
          targets: [corrId1],
          rawIds: p4.rawItems.map((x: any) => x.rawId),
          notes: [
            {
              claimKey: "n4.rate.1",
              kind: "decision",
              label: "Different label",
              summary: "Always verify schema versions before running migrations.",
              conditions: "Applies to all database migrations.",
              detail,
              tags: ["deploy"],
            },
          ],
          reason: "try revise protected",
          confidence: 0.8,
        },
      ],
    };
    const h1 = call("ls_consolidate_submit", heldArgs);
    const h2 = call("ls_consolidate_submit", heldArgs);
    expect(h1.results[0].verdict).toBe("held");
    expect(h2.replayed).toBe(true);
    expect(h2.results).toEqual(h1.results);
  });

  test("Node --experimental-strip-types loads cli/review.ts cleanly", () => {
    const res = spawnSync(
      "node",
      [
        "--experimental-strip-types",
        "-e",
        'import("./src/learning-scientist/cli/review.ts").then((m) => { if (typeof m.runReviewSummaryCommand !== "function") process.exit(1); })',
      ],
      { cwd: join(import.meta.dir, "../.."), encoding: "utf8" },
    );
    expect(res.status, res.stderr).toBe(0);
  });
});
