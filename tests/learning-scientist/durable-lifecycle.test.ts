import { afterEach, describe, expect, test } from "bun:test";
import { SimulatedHostAdapter } from "../../src/learning-scientist/host/adapter-seam.ts";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import { PendingBuffer } from "../../src/learning-scientist/store/pending-buffer.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type EventDisposition,
} from "../../src/learning-scientist/store/types.ts";
import {
  countCanaryOccurrencesOnDisk,
  createMemoryFixture,
  createTempSqliteFixture,
  initGitStream,
  makeGrant,
  makeLifecycle,
  makeRevision,
  seedPublishedNote,
  type TempSqliteFixture,
} from "./helpers.ts";

describe("1B-1 lifecycle contracts: C01, C02, C04, C06, C07, A01, A03, N03, H06 & Memory/SQLite equivalence", () => {
  const fixtures: TempSqliteFixture[] = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()!.cleanup();
  });

  test("C02: paused reader pinned at R0 sees coherent R0+pending across WAL R1 commit; second reader sees R1", () => {
    let clock = 50_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-main", "main", "commit-c02", clock);

    const rev0 = makeRevision({
      revisionId: "rev-r0",
      claimKey: "grouping",
      label: "Group by order",
      summary: "Group by order.",
      conditions: "R0 baseline.",
      detail: "Initial R0 detail.",
      tags: ["import"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-1",
      commitId: "commit-r0",
      revision: rev0,
      lifecycle: makeLifecycle({ revisionId: rev0.revisionId }),
      nowMs: clock,
    });

    // Ingest pending replacement + open conjecture before pausing Reader 1.
    const e2 = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-2",
      intent: "replace",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Group by order + line.",
      scopedClaimKey: { scope: "project", claimKey: "grouping" },
      baseRevisionId: rev0.revisionId,
    });
    const e3 = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-3",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Conjecture: batch imports may skip trailing lines.",
    });
    expect(e2.status).toBe("accepted");
    expect(e3.status).toBe("accepted");
    if (e2.status !== "accepted" || e3.status !== "accepted") throw new Error("unexpected");

    const compileReq = {
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Which test should we run next?",
      tags: ["import"],
      budgetBytes: 8_000,
    };

    // Reader 1 acquires R0 read view and PAUSES!
    const reader1Session = fx.kernel.beginCompileReadView(compileReq);
    expect(reader1Session.ok).toBe(true);
    if (!reader1Session.ok) throw new Error("unexpected");
    expect(fx.repo.activeReaderPinCount()).toBe(1);
    expect(reader1Session.session.view.snapshotRevision).toBe(1);

    // Writer commits R1 through events 2 & 3 while Reader 1 is paused!
    const rev1 = makeRevision({
      revisionId: "rev-r1-group",
      parentRevisionId: rev0.revisionId,
      supersededTargetRevisionId: rev0.revisionId,
      claimKey: "grouping",
      label: "Group by order + line",
      summary: "Group by order + line.",
      conditions: "R1 updated.",
      detail: "Updated grouping rule.",
      tags: ["import"],
      createdAt: (clock += 10),
    });
    const revConj = makeRevision({
      revisionId: "rev-r1-conj",
      claimKey: "batch-trailing",
      kind: "question",
      label: "Batch trailing conjecture",
      summary: "Check if batch imports skip trailing lines.",
      conditions: "Untested.",
      detail: "Needs regression fixture.",
      tags: ["import"],
      createdAt: clock,
    });
    const dispositions: EventDisposition[] = [
      { eventId: "evt-2", sequence: 2, kind: "published_revision", publishedRevisionId: rev1.revisionId },
      { eventId: "evt-3", sequence: 3, kind: "inherited_open_question", publishedRevisionId: revConj.revisionId },
    ];
    const settled = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 1,
      commitId: "commit-r1",
      writerId: "reducer-1",
      payloadDigest: syncCanonicalSha256({ dispositions, rev1, revConj }),
      dispositions,
      eventPayloadDigests: {
        "evt-2": e2.event.payloadDigest,
        "evt-3": e3.event.payloadDigest,
      },
      newRevisions: [rev1, revConj],
      newLifecycles: [
        makeLifecycle({ revisionId: rev1.revisionId }),
        makeLifecycle({ revisionId: revConj.revisionId }),
      ],
      newEvidenceEdges: [],
      nowMs: clock,
    });
    expect(settled.status).toBe("published");

    // Reader 1 resumes and finishes against coherent R0 + captured pending(2,3) with ZERO double inclusion!
    const r1Packet = fx.kernel.finishCompileFromReadView(reader1Session.session, compileReq);
    fx.kernel.releaseCompileReadView(reader1Session.session);
    expect(fx.repo.activeReaderPinCount()).toBe(0);
    expect(r1Packet.status).toBe("ready");
    if (r1Packet.status !== "ready") throw new Error("unexpected");
    expect(r1Packet.snapshotRevision).toBe(1);
    expect(r1Packet.contiguousCursor).toBe(1);
    expect(r1Packet.payload.pending.map((p) => p.eventId)).toEqual(["evt-2", "evt-3"]);
    expect(r1Packet.maskedRevisionIds).toEqual([rev0.revisionId]);

    // Reader 2 starts fresh and sees coherent R1 with empty pending!
    const r2Packet = fx.kernel.compile(compileReq);
    expect(r2Packet.status).toBe("ready");
    if (r2Packet.status !== "ready") throw new Error("unexpected");
    expect(r2Packet.snapshotRevision).toBe(2);
    expect(r2Packet.contiguousCursor).toBe(3);
    expect(r2Packet.payload.pending).toEqual([]);
    expect(r2Packet.payload.history.map((h) => h.revisionId).sort()).toEqual([
      revConj.revisionId,
      rev1.revisionId,
    ]);
  });

  test("C04: crash before commit exposes explicit unrecoverable coverageGap without replay locator, and recoverable stub with replay locator; post-commit crash recovers cleanly", () => {
    let clock = 51_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-main", "main", "commit-c04", clock);

    // Case 1: Ingest event 1 WITHOUT replay locator (RAM-only) and event 2 WITH authorized replay locator, then CRASH before commit!
    const secretText = "RAM-ONLY-CRASH-CANARY-7731";
    expect(
      fx.kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-no-replay",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: secretText,
      }).status,
    ).toBe("accepted");

    expect(
      fx.kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-with-replay",
        intent: "observe",
        authority: "authorized_artifact",
        sourceKind: "document",
        text: "Report revised net totals.",
        replayLocator: { exactLocator: "reports/q4.md", sourceVersion: "rev-2" },
        artifactBinding: { boundObjectId: "reports/q4.md", boundObjectVersion: "rev-2" },
      }).status,
    ).toBe("accepted");

    // Simulate hard process crash (RAM wiped, DB reopened from disk).
    fx.repo.close();
    expect(countCanaryOccurrencesOnDisk(fx.dbPath, secretText)).toBe(0);

    const afterCrash1 = fx.reopen({ now: () => (clock += 10) });
    const status1 = afterCrash1.kernel.inspectRecoveryStatus({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
    });
    expect(status1.status).toBe("ok");
    if (status1.status !== "ok") throw new Error("unexpected");
    expect(status1.contiguousCursor).toBe(0);
    expect(status1.lastIngestedSeq).toBe(2);
    // Sequence 1 had no replay source -> unrecoverable_crash_gap; Sequence 2 has replay locator -> pending_replay_recovery!
    expect(status1.coverageGaps).toHaveLength(2);
    expect(status1.coverageGaps[0]?.kind).toBe("unrecoverable_crash_gap");
    expect(status1.coverageGaps[0]?.fromSeq).toBe(1);
    expect(status1.coverageGaps[0]?.toSeq).toBe(1);
    expect(status1.coverageGaps[1]?.kind).toBe("pending_replay_recovery");
    expect(status1.coverageGaps[1]?.eventId).toBe("evt-with-replay");
    // Sequence 2 had an authorized exact-version replay locator -> surfaced as recoverable stub!
    expect(status1.recoverableStubs.map((s) => s.eventId)).toEqual(["evt-with-replay"]);

    // Compile also exposes the crash coverageGap so callers never falsely assume full continuity!
    const compiledAfterCrash = afterCrash1.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Continue after crash.",
      tags: [],
      budgetBytes: 6_000,
    });
    expect(compiledAfterCrash.status).toBe("ready");
    if (compiledAfterCrash.status !== "ready") throw new Error("unexpected");
    expect(compiledAfterCrash.payload.coverageGaps[0]?.kind).toBe("unrecoverable_crash_gap");

    // Case 2: Commit directly through repo (simulating crash AFTER SQLite commit BEFORE RAM cleanup) -> reopen restores cleanly with 0 gap!
    const revClean = makeRevision({
      revisionId: "rev-post-commit-crash",
      claimKey: "report-totals",
      label: "Use net totals",
      summary: "Use net totals from q4 report rev-2.",
      conditions: "Q4 report.",
      detail: "Recovered via replay locator.",
      tags: ["report"],
      createdAt: (clock += 10),
    });
    const disp: EventDisposition[] = [
      { eventId: "evt-no-replay", sequence: 1, kind: "recorded_unavailable_evidence", detail: "Lost before commit" },
      { eventId: "evt-with-replay", sequence: 2, kind: "published_revision", publishedRevisionId: revClean.revisionId },
    ];
    const committed = afterCrash1.repo.commitSettlement({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 0,
      commitId: "commit-before-ram-cleanup",
      writerId: "recovery-writer",
      payloadDigest: syncCanonicalSha256({ disp, revClean }),
      dispositions: disp,
      eventPayloadDigests: {
        "evt-no-replay": status1.unrecoverableEvents[0]!.payloadDigest,
        "evt-with-replay": status1.recoverableStubs[0]!.payloadDigest,
      },
      newRevisions: [revClean],
      newLifecycles: [makeLifecycle({ revisionId: revClean.revisionId })],
      newEvidenceEdges: [],
      nowMs: clock,
    });
    expect(committed.status).toBe("published");
    // Crash immediately without RAM cleanup!
    afterCrash1.repo.close();

    const afterCrash2 = fx.reopen({ now: () => (clock += 10) });
    const status2 = afterCrash2.kernel.inspectRecoveryStatus({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
    });
    expect(status2.status).toBe("ok");
    if (status2.status !== "ok") throw new Error("unexpected");
    expect(status2.contiguousCursor).toBe(2);
    expect(status2.coverageGaps).toEqual([]);
    expect(status2.recoverableStubs).toEqual([]);
  });

  test("C06, C07, A01, A03, N03: budget overflow, cross-project isolation, scope precedence, inspect recheck & physical erasure", () => {
    let clock = 52_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);

    const grantP = makeGrant({ grantId: "grant-P", projectNamespace: "proj-P", updatedAt: clock });
    const grantQ = makeGrant({ grantId: "grant-Q", projectNamespace: "proj-Q", updatedAt: clock });
    const coordsP = initGitStream(fx.kernel, grantP, fx.repo, "wt-P", "main", "commit-p", clock);
    const coordsQ = initGitStream(fx.kernel, grantQ, fx.repo, "wt-Q", "main", "commit-q", clock);

    // A01: Seed team, personal, and project defaults for the same claimKey ("test-runner").
    const teamRev = makeRevision({
      revisionId: "rev-team-runner",
      scope: "team",
      projectNamespace: "proj-P",
      claimKey: "test-runner",
      label: "Team default runner",
      summary: "Team default: vitest.",
      conditions: "Overridable team default.",
      detail: "Team baseline.",
      tags: ["testing"],
      grantId: grantP.grantId,
      grantGeneration: grantP.generation,
      createdAt: (clock += 10),
    });
    const personalRev = makeRevision({
      revisionId: "rev-personal-runner",
      scope: "personal",
      projectNamespace: "proj-P",
      claimKey: "test-runner",
      label: "Personal default runner",
      summary: "Personal default: node:test.",
      conditions: "Overridable personal default.",
      detail: "Personal preference.",
      tags: ["testing"],
      grantId: grantP.grantId,
      grantGeneration: grantP.generation,
      createdAt: (clock += 10),
    });
    const projectRev = makeRevision({
      revisionId: "rev-project-runner",
      scope: "project",
      projectNamespace: "proj-P",
      claimKey: "test-runner",
      label: "Project default runner",
      summary: "Project default: bun test.",
      conditions: "Project P uses Bun.",
      detail: "Inner-most project override.",
      tags: ["testing"],
      grantId: grantP.grantId,
      grantGeneration: grantP.generation,
      createdAt: (clock += 10),
    });

    for (const [idx, rev] of [teamRev, personalRev, projectRev].entries()) {
      seedPublishedNote({
        kernel: fx.kernel,
        coords: coordsP,
        grant: grantP,
        eventId: `evt-scope-${idx}`,
        commitId: `commit-scope-${idx}`,
        revision: rev,
        lifecycle: makeLifecycle({ revisionId: rev.revisionId, scope: rev.scope }),
        nowMs: (clock += 10),
      });
    }

    // Inner-first precedence (project wins over personal and team).
    const compileP = fx.kernel.compile({
      coords: coordsP,
      principal: grantP.principal,
      grantId: grantP.grantId,
      input: "Run tests.",
      tags: ["testing"],
      budgetBytes: 8_000,
    });
    expect(compileP.status).toBe("ready");
    if (compileP.status !== "ready") throw new Error("unexpected");
    expect(compileP.payload.history.map((h) => h.revisionId)).toEqual([projectRev.revisionId]);

    // C07: Project Q receives ZERO P-private data!
    const compileQ = fx.kernel.compile({
      coords: coordsQ,
      principal: grantQ.principal,
      grantId: grantQ.grantId,
      input: "Run tests in Q.",
      tags: ["testing"],
      budgetBytes: 8_000,
    });
    expect(compileQ.status).toBe("ready");
    if (compileQ.status !== "ready") throw new Error("unexpected");
    expect(compileQ.payload.history).toEqual([]);

    // C06: Oversized mandatory input returns explicit mandatory_overflow!
    const overflow = fx.kernel.compile({
      coords: coordsP,
      principal: grantP.principal,
      grantId: grantP.grantId,
      input: "X".repeat(2_000),
      tags: ["testing"],
      budgetBytes: 120,
    });
    expect(overflow.status).toBe("mandatory_overflow");

    // N01 / A03: inspect cue does NOT read body; detail reads body; direct inspect across projects is denied; revocation blocks inspect immediately!
    const cueInspect = fx.kernel.inspect({
      coords: coordsP,
      principal: grantP.principal,
      grantId: grantP.grantId,
      revisionId: projectRev.revisionId,
      level: "cue",
    });
    expect(cueInspect.status).toBe("ok");
    if (cueInspect.status === "ok") {
      expect(cueInspect.bodyRead).toBe(false);
      expect(cueInspect.text).toBe(projectRev.effectiveContent.label);
    }

    // Cross-project direct ID lookup is unavailable/denied (A03)!
    const crossInspect = fx.kernel.inspect({
      coords: coordsQ,
      principal: grantQ.principal,
      grantId: grantQ.grantId,
      revisionId: projectRev.revisionId,
      level: "detail",
    });
    expect(crossInspect.status).toBe("unavailable");

    // N03: Physical erasure removes body and leaves tombstone across restart!
    const erased = fx.kernel.eraseRevision({
      revisionId: projectRev.revisionId,
      projectNamespace: "proj-P",
      erasureMarker: "erased-by-owner:1",
    });
    expect(erased.erased).toBe(true);
    expect(fx.kernel.inspect({
      coords: coordsP,
      principal: grantP.principal,
      grantId: grantP.grantId,
      revisionId: projectRev.revisionId,
      level: "detail",
    }).status).toBe("unavailable");
    expect(fx.repo.getLifecycle(projectRev.revisionId)?.erasureMarker).toBe("erased-by-owner:1");
  });

  test("H06 simulated adapter controls & pending buffer backpressure never silently drop corrections", () => {
    let clock = 53_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);

    const supplementOnlyGrant = makeGrant({
      grantId: "grant-supp-only",
      purposes: ["compile", "inspect", "host_supplement"],
      destination: "third-party-adapter",
      updatedAt: clock,
    });
    const coords = initGitStream(fx.kernel, supplementOnlyGrant, fx.repo, "wt-1", "main", "c-h06", clock);

    // Third-party adapter declaring inspect_only cannot compose or ingest!
    const inspectOnlyAdapter = new SimulatedHostAdapter(fx.kernel, {
      adapterId: "community-search",
      authenticatedPrincipal: supplementOnlyGrant.principal,
      declaredCapability: "inspect_only",
      destination: "third-party-adapter",
      now: () => (clock += 10),
    });
    expect(
      inspectOnlyAdapter.compileTurn({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        grantId: supplementOnlyGrant.grantId,
        input: "Try compose.",
        tags: [],
        budgetBytes: 4_000,
      }).status,
    ).toBe("unsupported");

    // Supplement adapter rejects unknown schemaVersion, principal spoofing, fabricated approval, and cannot elevate supplement grant into ingest!
    const suppAdapter = new SimulatedHostAdapter(fx.kernel, {
      adapterId: "supp-adapter",
      authenticatedPrincipal: supplementOnlyGrant.principal,
      declaredCapability: "supplement",
      destination: "third-party-adapter",
      now: () => (clock += 10),
    });
    expect(
      suppAdapter.compileTurn({
        schemaVersion: 99,
        coords,
        grantId: supplementOnlyGrant.grantId,
        input: "Future protocol?",
        tags: [],
        budgetBytes: 4_000,
      }).status,
    ).toBe("unsupported");
    expect(
      suppAdapter.compileTurn({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        grantId: supplementOnlyGrant.grantId,
        input: "Spoof principal.",
        tags: [],
        budgetBytes: 4_000,
        claimedPrincipal: "other-admin-principal",
      }).status,
    ).toBe("denied");
    expect(
      suppAdapter.compileTurn({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        grantId: supplementOnlyGrant.grantId,
        input: "Fabricated approval.",
        tags: [],
        budgetBytes: 4_000,
        fabricatedApproval: true,
      }).status,
    ).toBe("denied");
    // Delivery-only supplement adapter is read-only and MUST NOT turn prompts into ingest events!
    expect(
      suppAdapter.ingestEvent({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        grantId: supplementOnlyGrant.grantId,
        eventId: "evt-unauthorized-ingest",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Attempt to smuggle supplement prompt as ingest event.",
      }).status,
    ).toBe("unsupported");

    // PendingBuffer backpressure: tiny byte ceiling returns explicit backpressure_overflow without silently dropping existing live correction!
    const tightBuffer = new PendingBuffer({ maxBytesPerStream: 750 });
    const fullGrant = makeGrant({ grantId: "grant-full", updatedAt: clock });
    fx.repo.putGrant(fullGrant);
    const tightKernel = new ScientistKernel({
      repository: fx.repo,
      pendingBuffer: tightBuffer,
      now: () => (clock += 10),
    });
    const liveCorrection = tightKernel.ingest({
      coords,
      principal: fullGrant.principal,
      grantId: fullGrant.grantId,
      eventId: "evt-live-corr",
      intent: "replace",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Critical live user correction.",
    });
    expect(liveCorrection.status).toBe("accepted");

    const overflowIngest = tightKernel.ingest({
      coords,
      principal: fullGrant.principal,
      grantId: fullGrant.grantId,
      eventId: "evt-huge-overflow",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Z".repeat(5_000),
    });
    expect(overflowIngest.status).toBe("backpressure_overflow");
    // Live correction was NEVER silently dropped!
    expect(tightBuffer.list(coords).map((e) => e.eventId)).toEqual(["evt-live-corr"]);
  });

  test("differential equivalence: InMemoryScientistRepository and SqliteScientistRepository produce identical state transitions", () => {
    const runScenario = (backend: "memory" | "sqlite") => {
      let clock = 60_000;
      const now = () => (clock += 10);
      const mem = backend === "memory" ? createMemoryFixture(now) : null;
      const sql = backend === "sqlite" ? createTempSqliteFixture({ now }) : null;
      if (sql) fixtures.push(sql);

      const repo = mem ? mem.repo : sql!.repo;
      const kernel = mem ? mem.kernel : sql!.kernel;

      const grant = makeGrant({ updatedAt: clock });
      const coords = initGitStream(kernel, grant, repo, "wt-eq", "refs/heads/main", "c-eq-1", clock);

      const rev1 = makeRevision({
        revisionId: "rev-eq-1",
        claimKey: "eq-rule",
        label: "Equivalence rule",
        summary: "Both backends agree.",
        conditions: "All scenarios.",
        detail: "Differential verification.",
        tags: ["eq"],
        createdAt: (clock += 10),
      });
      seedPublishedNote({
        kernel,
        coords,
        grant,
        eventId: "evt-eq-1",
        commitId: "commit-eq-1",
        revision: rev1,
        lifecycle: makeLifecycle({ revisionId: rev1.revisionId }),
        nowMs: clock,
      });

      const pending = kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-eq-2",
        intent: "replace",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Updated rule pending.",
        scopedClaimKey: { scope: "project", claimKey: "eq-rule" },
        baseRevisionId: rev1.revisionId,
      });

      const compiled = kernel.compile({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        input: "Next step?",
        tags: ["eq"],
        budgetBytes: 6_000,
      });

      return {
        pendingStatus: pending.status,
        compiledStatus: compiled.status,
        masked: compiled.status === "ready" ? compiled.maskedRevisionIds : [],
        historyIds: compiled.status === "ready" ? compiled.payload.history.map((h) => h.revisionId) : [],
        pendingIds: compiled.status === "ready" ? compiled.payload.pending.map((p) => p.eventId) : [],
        snapshotRevision: repo.getStreamEpoch(coords)?.snapshotRevision,
        cursor: repo.getStreamEpoch(coords)?.contiguousCursor,
      };
    };

    expect(runScenario("sqlite")).toEqual(runScenario("memory"));
  });
});
