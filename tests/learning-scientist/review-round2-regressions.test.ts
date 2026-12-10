import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SimulatedHostAdapter } from "../../src/learning-scientist/host/adapter-seam.ts";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import { PendingBuffer } from "../../src/learning-scientist/store/pending-buffer.ts";
import {
  CURRENT_SQLITE_SCHEMA_VERSION,
  SqliteScientistRepository,
} from "../../src/learning-scientist/store/sqlite-repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type PendingEventRecord,
} from "../../src/learning-scientist/store/types.ts";
import {
  countCanaryOccurrencesOnDisk,
  createMemoryFixture,
  createTempSqliteFixture,
  initGitStream,
  makeEvidence,
  makeGrant,
  makeLifecycle,
  makeRevision,
  seedPublishedNote,
  type TempSqliteFixture,
} from "./helpers.ts";

describe("Codex 1B-1 Round-2 review: all 7 P1 counterexamples & 3 secondary findings", () => {
  const fixtures: TempSqliteFixture[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()!.cleanup();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  test("P1-R2-1: cross-project erasure refuses deleting or scrubbing another project's revisions, evidence, or conflicts (SQLite & Memory)", () => {
    for (const backend of ["sqlite", "memory"] as const) {
      let clock = 90_000;
      const now = () => (clock += 10);
      const sqlFx = backend === "sqlite" ? createTempSqliteFixture({ now }) : null;
      if (sqlFx) fixtures.push(sqlFx);
      const memFx = backend === "memory" ? createMemoryFixture(now) : null;
      const repo = sqlFx ? sqlFx.repo : memFx!.repo;
      const kernel = sqlFx ? sqlFx.kernel : memFx!.kernel;

      const grantP = makeGrant({ grantId: "grant-P", projectNamespace: "proj-P", updatedAt: clock });
      const grantQ = makeGrant({ grantId: "grant-Q", projectNamespace: "proj-Q", updatedAt: clock });
      const coordsP = initGitStream(kernel, grantP, repo, "wt-P", "refs/heads/main", "c-p-1", clock);
      const coordsQ = initGitStream(kernel, grantQ, repo, "wt-Q", "refs/heads/main", "c-q-1", clock);

      // Seed base revisions & competing replacement conflicts in BOTH proj-P and proj-Q.
      const baseP = makeRevision({
        revisionId: "rev-base-P",
        projectNamespace: "proj-P",
        claimKey: "shared-key",
        label: "Base P",
        summary: "Project P rule.",
        conditions: "P.",
        detail: "Detail P.",
        tags: ["sec"],
        grantId: grantP.grantId,
        createdAt: (clock += 10),
      });
      const baseQ = makeRevision({
        revisionId: "rev-base-Q",
        projectNamespace: "proj-Q",
        claimKey: "shared-key",
        label: "Base Q",
        summary: "Project Q rule.",
        conditions: "Q.",
        detail: "Detail Q.",
        tags: ["sec"],
        grantId: grantQ.grantId,
        createdAt: (clock += 10),
      });
      seedPublishedNote({
        kernel,
        coords: coordsP,
        grant: grantP,
        eventId: "evt-p-1",
        commitId: "commit-p-1",
        revision: baseP,
        lifecycle: makeLifecycle({ revisionId: baseP.revisionId, projectNamespace: "proj-P" }),
        nowMs: clock,
      });
      seedPublishedNote({
        kernel,
        coords: coordsQ,
        grant: grantQ,
        eventId: "evt-q-1",
        commitId: "commit-q-1",
        revision: baseQ,
        lifecycle: makeLifecycle({ revisionId: baseQ.revisionId, projectNamespace: "proj-Q" }),
        nowMs: clock,
      });

      // Create an open competing replacement conflict in proj-Q (rev-q-A published, rev-q-B in conflicts).
      const eQ2 = kernel.ingest({
        coords: coordsQ,
        principal: grantQ.principal,
        grantId: grantQ.grantId,
        eventId: "evt-q-2",
        intent: "replace",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Q option A.",
        scopedClaimKey: { scope: "project", claimKey: "shared-key" },
        baseRevisionId: baseQ.revisionId,
      });
      const eQ3 = kernel.ingest({
        coords: coordsQ,
        principal: grantQ.principal,
        grantId: grantQ.grantId,
        eventId: "evt-q-3",
        intent: "replace",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Q option B.",
        scopedClaimKey: { scope: "project", claimKey: "shared-key" },
        baseRevisionId: baseQ.revisionId,
      });
      if (eQ2.status !== "accepted" || eQ3.status !== "accepted") throw new Error("unexpected");

      const revQA = makeRevision({
        revisionId: "rev-q-A",
        parentRevisionId: baseQ.revisionId,
        supersededTargetRevisionId: baseQ.revisionId,
        projectNamespace: "proj-Q",
        claimKey: "shared-key",
        label: "Q Option A",
        summary: "Q Option A summary.",
        conditions: "Q.",
        detail: "Q A.",
        tags: ["sec"],
        grantId: grantQ.grantId,
        createdAt: (clock += 10),
      });
      expect(
        kernel.settle({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords: coordsQ,
          principal: grantQ.principal,
          grantId: grantQ.grantId,
          expectedGrantGeneration: grantQ.generation,
          expectedSnapshotRevision: 1,
          commitId: "commit-q-A",
          writerId: "wQ1",
          payloadDigest: syncCanonicalSha256({ revQA }),
          dispositions: [{ eventId: "evt-q-2", sequence: 2, kind: "published_revision", publishedRevisionId: revQA.revisionId }],
          eventPayloadDigests: { "evt-q-2": eQ2.event.payloadDigest },
          newRevisions: [revQA],
          newLifecycles: [makeLifecycle({ revisionId: revQA.revisionId, projectNamespace: "proj-Q" })],
          newEvidenceEdges: [
            makeEvidence({
              edgeId: "edge-q-A",
              projectNamespace: "proj-Q",
              observationId: "obs-q-A",
              grantId: grantQ.grantId,
              targetRevisionId: revQA.revisionId,
              outcomeDetail: "Evidence for Q Option A.",
              createdAt: clock,
            }),
          ],
          nowMs: clock,
        }).status,
      ).toBe("published");

      const revQB = makeRevision({
        revisionId: "rev-q-B",
        parentRevisionId: baseQ.revisionId,
        supersededTargetRevisionId: baseQ.revisionId,
        projectNamespace: "proj-Q",
        claimKey: "shared-key",
        label: "Q Option B",
        summary: "Q Option B conflict candidate.",
        conditions: "Q.",
        detail: "Q B secret.",
        tags: ["sec"],
        grantId: grantQ.grantId,
        createdAt: (clock += 10),
      });
      expect(
        kernel.settle({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords: coordsQ,
          principal: grantQ.principal,
          grantId: grantQ.grantId,
          expectedGrantGeneration: grantQ.generation,
          expectedSnapshotRevision: 1,
          commitId: "commit-q-B",
          writerId: "wQ2",
          payloadDigest: syncCanonicalSha256({ revQB }),
          dispositions: [{ eventId: "evt-q-3", sequence: 3, kind: "published_revision", publishedRevisionId: revQB.revisionId }],
          eventPayloadDigests: { "evt-q-3": eQ3.event.payloadDigest },
          newRevisions: [revQB],
          newLifecycles: [makeLifecycle({ revisionId: revQB.revisionId, projectNamespace: "proj-Q" })],
          newEvidenceEdges: [],
          nowMs: clock,
        }).status,
      ).toBe("conflict");
      expect(repo.listOpenConflicts(coordsQ)).toHaveLength(1);

      // Cross-project erasure: proj-P attempts to erase proj-Q's published revision AND conflict candidate!
      const badErasePublished = kernel.eraseRevision({
        revisionId: revQA.revisionId,
        projectNamespace: "proj-P",
        erasureMarker: "illegal-cross-project-1",
      });
      expect(badErasePublished.erased).toBe(false);
      expect(badErasePublished.logicallyInvalidated).toBe(false);
      expect(badErasePublished.physicalCleanupCompleted).toBe(false);

      const badEraseConflict = kernel.eraseRevision({
        revisionId: revQB.revisionId,
        projectNamespace: "proj-P",
        erasureMarker: "illegal-cross-project-2",
      });
      expect(badEraseConflict.erased).toBe(false);
      expect(badEraseConflict.logicallyInvalidated).toBe(false);

      // Both proj-Q and proj-P data MUST remain 100% intact!
      expect(repo.getRevision(revQA.revisionId)?.effectiveContent.summary).toBe("Q Option A summary.");
      expect(repo.getLifecycle(revQA.revisionId)?.retentionState).toBe("active");
      expect(repo.getEvidenceForRevision(revQA.revisionId)).toHaveLength(1);
      expect(repo.listOpenConflicts(coordsQ)).toHaveLength(1);
      expect(repo.listOpenConflicts(coordsQ)[0]?.proposals).toHaveLength(2);
      expect(repo.getRevision(baseP.revisionId)?.effectiveContent.summary).toBe("Project P rule.");
      expect(repo.getLifecycle(baseP.revisionId)?.retentionState).toBe("active");

      // Legitimate owner proj-Q erasing rev-q-B succeeds while leaving proj-P untouched.
      const goodErase = kernel.eraseRevision({
        revisionId: revQB.revisionId,
        projectNamespace: "proj-Q",
        erasureMarker: "owner-erased-q-B",
      });
      expect(goodErase.erased).toBe(true);
      expect(goodErase.logicallyInvalidated).toBe(true);
      expect(repo.listOpenConflicts(coordsQ)).toEqual([]);
      expect(repo.getRevision(baseP.revisionId)).not.toBeNull();
    }
  });

  test("P1-R2-2: settlement verifies claimed (stream, sequence, eventId, payloadDigest); mismatched event/seq returns conflict leaving cursor/notes/pending untouched (SQLite & Memory)", () => {
    for (const backend of ["sqlite", "memory"] as const) {
      let clock = 91_000;
      const now = () => (clock += 10);
      const sqlFx = backend === "sqlite" ? createTempSqliteFixture({ now }) : null;
      if (sqlFx) fixtures.push(sqlFx);
      const memFx = backend === "memory" ? createMemoryFixture(now) : null;
      const repo = sqlFx ? sqlFx.repo : memFx!.repo;
      const kernel = sqlFx ? sqlFx.kernel : memFx!.kernel;

      const grant = makeGrant({ updatedAt: clock });
      const coords = initGitStream(kernel, grant, repo, "wt-id", "refs/heads/main", "c-id-1", clock);

      // Ingest ordinary Event A (seq 1) and Event B (seq 2).
      const ingA = kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-A",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Event A real content.",
      });
      const ingB = kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-B",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Event B real content.",
      });
      if (ingA.status !== "accepted" || ingB.status !== "accepted") throw new Error("unexpected");
      expect(ingA.event.sequence).toBe(1);
      expect(ingB.event.sequence).toBe(2);

      // Exact Codex counterexample: reducer pairs Event B's identity & digest to sequence 1!
      const badRev = makeRevision({
        revisionId: "rev-spoofed-seq1",
        claimKey: "spoof-claim",
        label: "Spoofed",
        summary: "Should never publish.",
        conditions: "Never.",
        detail: "Never.",
        tags: ["spoof"],
        createdAt: (clock += 10),
      });
      const mismatchedPair = kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 0,
        commitId: "commit-bad-pair",
        writerId: "buggy-reducer",
        payloadDigest: syncCanonicalSha256({ bad: 1 }),
        dispositions: [{ eventId: "evt-B", sequence: 1, kind: "published_revision", publishedRevisionId: badRev.revisionId }],
        eventPayloadDigests: { "evt-B": ingB.event.payloadDigest },
        newRevisions: [badRev],
        newLifecycles: [makeLifecycle({ revisionId: badRev.revisionId })],
        newEvidenceEdges: [],
        nowMs: clock,
      });
      expect(mismatchedPair.status).toBe("conflict");
      if (mismatchedPair.status === "conflict") {
        expect(mismatchedPair.reason).toBe("claimed_event_identity_mismatch");
      }

      // Cursor, notes, ingested_events state, AND RAM pending MUST remain completely untouched!
      expect(repo.getStreamEpoch(coords)?.contiguousCursor).toBe(0);
      expect(repo.getStreamEpoch(coords)?.snapshotRevision).toBe(0);
      expect(repo.getRevision(badRev.revisionId)).toBeNull();
      expect(repo.listIngestedMeta(coords).find((m) => m.eventId === "evt-A")?.state).toBe("pending");
      expect(kernel.pendingBuffer.list(coords).map((e) => e.eventId)).toEqual(["evt-A", "evt-B"]);

      // Tampered payloadDigest for Event A at seq 1 -> event_id_payload_mismatch!
      const badDigest = kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 0,
        commitId: "commit-bad-digest",
        writerId: "buggy-reducer",
        payloadDigest: syncCanonicalSha256({ bad: 2 }),
        dispositions: [{ eventId: "evt-A", sequence: 1, kind: "absorbed_transient" }],
        eventPayloadDigests: { "evt-A": "sha256:tampered" },
        newRevisions: [],
        newLifecycles: [],
        newEvidenceEdges: [],
        nowMs: (clock += 10),
      });
      expect(badDigest.status).toBe("conflict");
      if (badDigest.status === "conflict") {
        expect(badDigest.reason).toBe("event_id_payload_mismatch");
      }

      // Omitted eventPayloadDigests for Event A -> event_id_payload_mismatch!
      const missingDigest = kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 0,
        commitId: "commit-missing-digest",
        writerId: "buggy-reducer",
        payloadDigest: syncCanonicalSha256({ bad: 3 }),
        dispositions: [{ eventId: "evt-A", sequence: 1, kind: "absorbed_transient" }],
        eventPayloadDigests: {},
        newRevisions: [],
        newLifecycles: [],
        newEvidenceEdges: [],
        nowMs: (clock += 10),
      });
      expect(missingDigest.status).toBe("conflict");
      if (missingDigest.status === "conflict") {
        expect(missingDigest.reason).toBe("event_id_payload_mismatch");
      }

      // Legitimate contiguous settlement matching exact claimed (seq, eventId, digest) succeeds!
      const validSettle = kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 0,
        commitId: "commit-valid-ab",
        writerId: "valid-reducer",
        payloadDigest: syncCanonicalSha256({ ok: ["evt-A", "evt-B"] }),
        dispositions: [
          { eventId: "evt-A", sequence: 1, kind: "absorbed_transient" },
          { eventId: "evt-B", sequence: 2, kind: "absorbed_transient" },
        ],
        eventPayloadDigests: {
          "evt-A": ingA.event.payloadDigest,
          "evt-B": ingB.event.payloadDigest,
        },
        newRevisions: [],
        newLifecycles: [],
        newEvidenceEdges: [],
        nowMs: (clock += 10),
      });
      expect(validSettle.status).toBe("published");
      expect(repo.getStreamEpoch(coords)?.contiguousCursor).toBe(2);
      expect(kernel.pendingBuffer.list(coords)).toEqual([]);

      // Attempting to settle an invented unclaimed seq 3 beyond lastIngestedSeq=2 is ALSO rejected!
      const unclaimedSeq3 = kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 1,
        commitId: "commit-unclaimed-3",
        writerId: "spoof-writer",
        payloadDigest: syncCanonicalSha256({ bad: 4 }),
        dispositions: [{ eventId: "evt-never-ingested", sequence: 3, kind: "absorbed_transient" }],
        eventPayloadDigests: { "evt-never-ingested": syncCanonicalSha256({ x: 3 }) },
        newRevisions: [],
        newLifecycles: [],
        newEvidenceEdges: [],
        nowMs: (clock += 10),
      });
      expect(unclaimedSeq3.status).toBe("conflict");
      if (unclaimedSeq3.status === "conflict") {
        expect(unclaimedSeq3.reason).toBe("claimed_event_identity_mismatch");
      }
      expect(repo.getStreamEpoch(coords)?.contiguousCursor).toBe(2);
    }
  });

  test("P1-R2-3: locked endTurn preserves RAM until unlock/retry (zero false crash gap); seq 9->10 1-byte backpressure keeps durable watermark at 9", () => {
    let clock = 92_000;
    const fx = createTempSqliteFixture({
      busyTimeoutMs: 5,
      maxBusyRetries: 2,
      retryBackoffMs: 5,
      now: () => (clock += 10),
    });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-ord", "refs/heads/main", "c-ord-1", clock);

    // Part A: Hold real SQLite write lock during kernel.endTurn()!
    const exc = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-turn-exc-1",
      intent: "turn_exception",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Skip cache only for this turn.",
      scopedClaimKey: { scope: "project", claimKey: "cache-rule" },
      turnId: "turn-locked-1",
    });
    expect(exc.status).toBe("accepted");

    const locker = new Database(fx.dbPath);
    locker.exec("BEGIN IMMEDIATE;");
    let lockedEndTurn;
    try {
      lockedEndTurn = fx.kernel.endTurn(coords, "turn-locked-1");
    } finally {
      locker.exec("COMMIT;");
      locker.close();
    }

    // Disk failed FIRST -> conflict returned, RAM STILL holds the exception, DB STILL pending!
    expect(lockedEndTurn.status).toBe("conflict");
    if (lockedEndTurn.status === "conflict") {
      expect(lockedEndTurn.reason).toBe("busy_exhausted");
    }
    expect(fx.kernel.pendingBuffer.list(coords).map((e) => e.eventId)).toEqual(["evt-turn-exc-1"]);
    expect(fx.repo.listIngestedMeta(coords)[0]?.state).toBe("pending");

    // Retry endTurn after unlock -> succeeds, clears RAM exception, marks expired_turn in DB!
    const retriedEndTurn = fx.kernel.endTurn(coords, "turn-locked-1");
    expect(retriedEndTurn.status).toBe("ok");
    expect(retriedEndTurn.clearedExceptions).toBe(1);
    expect(fx.kernel.pendingBuffer.list(coords)).toEqual([]);
    expect(fx.repo.listIngestedMeta(coords)[0]?.state).toBe("expired_turn");

    // Next turn compile reports ZERO false crash gaps!
    const nextTurnCompile = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      turnId: "turn-locked-2",
      input: "Next turn check.",
      tags: [],
      budgetBytes: 6_000,
    });
    expect(nextTurnCompile.status).toBe("ready");
    if (nextTurnCompile.status === "ready") {
      expect(nextTurnCompile.payload.coverageGaps).toEqual([]);
    }

    // Settle expired turn disposition -> contiguousCursor advances cleanly to 1!
    const expDisps = fx.kernel.listExpiredTurnDispositions(coords);
    expect(expDisps.dispositions).toHaveLength(1);
    expect(
      fx.kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 0,
        commitId: "commit-exp-1",
        writerId: "w-exp",
        payloadDigest: syncCanonicalSha256(expDisps),
        dispositions: expDisps.dispositions,
        eventPayloadDigests: expDisps.eventPayloadDigests,
        newRevisions: [],
        newLifecycles: [],
        newEvidenceEdges: [],
        nowMs: (clock += 10),
      }).status,
    ).toBe("published");
    expect(fx.repo.getStreamEpoch(coords)?.contiguousCursor).toBe(1);

    // Part B: Exact 1-byte seq 9 -> 10 boundary backpressure!
    // Advance stream to seq 9 (ingested + settled so RAM buffer is empty).
    for (let seq = 2; seq <= 9; seq += 1) {
      const eId = `evt-pad-${seq}`;
      const ing = fx.kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: eId,
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: `Pad ${seq}`,
      });
      if (ing.status !== "accepted") throw new Error("unexpected");
      const snap = fx.repo.getStreamEpoch(coords)!.snapshotRevision;
      expect(
        fx.kernel.settle({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords,
          principal: grant.principal,
          grantId: grant.grantId,
          expectedGrantGeneration: grant.generation,
          expectedSnapshotRevision: snap,
          commitId: `commit-pad-${seq}`,
          writerId: "w-pad",
          payloadDigest: syncCanonicalSha256({ eId }),
          dispositions: [{ eventId: eId, sequence: seq, kind: "absorbed_transient" }],
          eventPayloadDigests: { [eId]: ing.event.payloadDigest },
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
          nowMs: (clock += 10),
        }).status,
      ).toBe("published");
    }
    expect(fx.repo.getStreamEpoch(coords)?.lastIngestedSeq).toBe(9);

    // Compute exact serialized byte size of event 10 if its sequence were 9 (1 digit) vs 10 (2 digits)!
    const evt10Id = "evt-boundary-10";
    const evt10Text = "Exact boundary payload.";
    const observedAt10 = 999_999;
    const payloadDigest10 = syncCanonicalSha256({
      eventId: evt10Id,
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: evt10Text,
      scopedClaimKey: null,
      baseRevisionId: null,
      turnId: null,
      artifactBinding: null,
    });
    const dummyAtSeq9: PendingEventRecord = {
      coords,
      principal: grant.principal,
      eventId: evt10Id,
      sequence: 9,
      intent: "observe",
      authority: "authorized_user",
      grantId: grant.grantId,
      grantGeneration: grant.generation,
      sourceKind: "chat",
      observedAt: observedAt10,
      payloadDigest: payloadDigest10,
      text: evt10Text,
      scopedClaimKey: null,
      baseRevisionId: null,
      candidateClaimKeys: undefined,
      tags: undefined,
      turnId: null,
      replayLocator: null,
      artifactBinding: null,
    };
    const exactBytesAtSeq9 = Buffer.byteLength(JSON.stringify(dummyAtSeq9), "utf8");
    const exactBytesAtSeq10 = Buffer.byteLength(
      JSON.stringify({ ...dummyAtSeq9, sequence: 10 }),
      "utf8",
    );
    expect(exactBytesAtSeq10).toBe(exactBytesAtSeq9 + 1);

    // Configure PendingBuffer with ceiling = exactBytesAtSeq9:
    // A naive precheck using placeholder seq=0 would pass, then fail on seq=10 leaving lastIngestedSeq=10!
    const exactKernel = new ScientistKernel({
      repository: fx.repo,
      pendingBuffer: new PendingBuffer({ maxBytesPerStream: exactBytesAtSeq9 }),
      now: () => observedAt10,
    });
    const bpRes = exactKernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: evt10Id,
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: evt10Text,
      observedAt: observedAt10,
    });
    expect(bpRes.status).toBe("backpressure_overflow");
    // Durable watermark MUST stay at 9 (NEVER jumped to 10!) and no row for evt-boundary-10 exists!
    expect(fx.repo.getStreamEpoch(coords)?.lastIngestedSeq).toBe(9);
    expect(fx.repo.listIngestedMeta(coords).some((m) => m.eventId === evt10Id)).toBe(false);
    expect(exactKernel.pendingBuffer.list(coords)).toEqual([]);

    // Sanity proof of exact 1-byte tightness: adding +1 byte ceiling lets seq 10 succeed cleanly!
    const fitKernel = new ScientistKernel({
      repository: fx.repo,
      pendingBuffer: new PendingBuffer({ maxBytesPerStream: exactBytesAtSeq10 }),
      now: () => observedAt10,
    });
    const fitRes = fitKernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: evt10Id,
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: evt10Text,
      observedAt: observedAt10,
    });
    expect(fitRes.status).toBe("accepted");
    if (fitRes.status === "accepted") {
      expect(fitRes.event.sequence).toBe(10);
    }
    expect(fx.repo.getStreamEpoch(coords)?.lastIngestedSeq).toBe(10);
  });

  test("P1-R2-4: paused read view strips revoked recovery locator & mask; source/caller destination+purpose+sourceKind intersection blocks local-only & unauthorized sources", () => {
    let clock = 93_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);

    const readerGrant = makeGrant({
      grantId: "grant-reader",
      destination: "codex-host",
      sourceBounds: { allowedSourceKinds: ["chat", "document"] }, // Intentionally excludes "code"!
      updatedAt: clock,
    });
    const authorGrant = makeGrant({
      grantId: "grant-author",
      destination: "codex-host",
      sourceBounds: { allowedSourceKinds: ["chat", "code", "document"] },
      updatedAt: clock,
    });
    const localOnlyGrant = makeGrant({
      grantId: "grant-local-only",
      destination: "local-analysis-only",
      purposes: ["compile", "inspect", "ingest", "settle"], // NO host_compose / host_supplement!
      sourceBounds: { allowedSourceKinds: ["chat", "code", "document"] },
      updatedAt: clock,
    });
    fx.repo.putGrant(readerGrant);
    fx.repo.putGrant(authorGrant);
    fx.repo.putGrant(localOnlyGrant);

    const coords = initGitStream(fx.kernel, readerGrant, fx.repo, "wt-sec", "refs/heads/main", "c-sec-1", clock);

    // Seed 3 notes:
    // 1) revBase (readerGrant, chat, codex-host) -> visible to codex-host
    // 2) revCode (authorGrant, code, codex-host) -> excluded from readerGrant (caller sourceBounds excludes "code"!)
    // 3) revLocal (localOnlyGrant, chat, local-analysis-only) -> excluded from codex-host (destination & purpose mismatch!)
    const revBase = makeRevision({
      revisionId: "rev-sec-base",
      claimKey: "routing-rule",
      label: "Use v1 router",
      summary: "Route traffic through v1.",
      conditions: "Default.",
      detail: "v1 router detail.",
      tags: ["routing"],
      sourceKind: "chat",
      grantId: readerGrant.grantId,
      createdAt: (clock += 10),
    });
    const revCode = makeRevision({
      revisionId: "rev-sec-code",
      claimKey: "code-rule",
      label: "Code-derived rule",
      summary: "Derived from source code.",
      conditions: "Code.",
      detail: "Code detail.",
      tags: ["routing"],
      sourceKind: "code",
      grantId: authorGrant.grantId,
      createdAt: (clock += 10),
    });
    const revLocal = makeRevision({
      revisionId: "rev-sec-local",
      claimKey: "local-analysis-note",
      label: "Local-only finding",
      summary: "Private local analysis note not for host delivery.",
      conditions: "Local analysis only.",
      detail: "Private local detail.",
      tags: ["routing"],
      sourceKind: "chat",
      grantId: localOnlyGrant.grantId,
      createdAt: (clock += 10),
    });

    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant: readerGrant,
      eventId: "evt-sec-1",
      commitId: "commit-sec-1",
      revision: revBase,
      lifecycle: makeLifecycle({ revisionId: revBase.revisionId }),
      nowMs: clock,
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant: authorGrant,
      eventId: "evt-sec-2",
      commitId: "commit-sec-2",
      revision: revCode,
      lifecycle: makeLifecycle({ revisionId: revCode.revisionId }),
      evidence: [
        makeEvidence({
          edgeId: "edge-sec-code",
          observationId: "obs-sec-code",
          sourceKind: "code",
          grantId: authorGrant.grantId,
          targetRevisionId: revCode.revisionId,
          outcomeDetail: "Observed in src/router.ts",
          boundObjectId: "src/router.ts",
          boundObjectVersion: "c-sec-1",
          contentIdentity: "sha256:r1",
          createdAt: clock,
        }),
      ],
      nowMs: clock,
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant: localOnlyGrant,
      eventId: "evt-sec-3",
      commitId: "commit-sec-3",
      revision: revLocal,
      lifecycle: makeLifecycle({ revisionId: revLocal.revisionId }),
      nowMs: clock,
    });

    // Ingest a replayable targeted replacement under authorGrant AND a replayable event under localOnlyGrant,
    // then simulate restart so both sit in ingested_events awaiting recovery.
    expect(
      fx.kernel.ingest({
        coords,
        principal: authorGrant.principal,
        grantId: authorGrant.grantId,
        eventId: "evt-sec-replace",
        intent: "replace",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Switch routing to v2.",
        scopedClaimKey: { scope: "project", claimKey: "routing-rule" },
        baseRevisionId: revBase.revisionId,
        replayLocator: { exactLocator: "chat://author-secret/msg-4", sourceVersion: "v1" },
      }).status,
    ).toBe("accepted");
    expect(
      fx.kernel.ingest({
        coords,
        principal: localOnlyGrant.principal,
        grantId: localOnlyGrant.grantId,
        eventId: "evt-local-replay",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Local-only pending note.",
        replayLocator: { exactLocator: "local://private-analysis/msg-5", sourceVersion: "v1" },
      }).status,
    ).toBe("accepted");

    fx.repo.close();
    const reopened = fx.reopen({ now: () => (clock += 10) });

    // 1) Pause read view BEFORE revoking authorGrant: view sees pending replay stub from authorGrant!
    const compileReq = {
      coords,
      principal: readerGrant.principal,
      grantId: readerGrant.grantId,
      destination: "codex-host",
      requiredPurposes: ["host_compose"] as const,
      input: "Check routing.",
      tags: ["routing"],
      budgetBytes: 8_000,
    };
    const paused = reopened.kernel.beginCompileReadView(compileReq);
    expect(paused.ok).toBe(true);
    if (!paused.ok) throw new Error("unexpected");

    // Revoke authorGrant WHILE the read view is paused in flight!
    reopened.kernel.revokeGrant(authorGrant.grantId, (clock += 10));

    // Finish paused compile -> MUST NOT leak authorGrant's replayLocator, MUST NOT leak localOnlyGrant's replayLocator,
    // MUST NOT apply revoked authorGrant's mask, and MUST exclude revLocal & revCode!
    const finished = reopened.kernel.finishCompileFromReadView(paused.session, compileReq);
    reopened.kernel.releaseCompileReadView(paused.session);
    expect(finished.status).toBe("ready");
    if (finished.status !== "ready") throw new Error("unexpected");
    expect(finished.maskedRevisionIds).toEqual([]);
    expect(finished.payload.coverageGaps).toEqual([]);
    expect(finished.payload.history.map((h) => h.revisionId)).toEqual([revBase.revisionId]);

    // 2) Host adapter negative controls for local-only & caller-excluded sourceKind across compile AND inspect(cue/summary/detail)!
    const hostAdapter = new SimulatedHostAdapter(reopened.kernel, {
      adapterId: "codex-sim-sec",
      authenticatedPrincipal: readerGrant.principal,
      declaredCapability: "compose",
      destination: "codex-host",
      now: () => (clock += 10),
    });
    const hostTurn = hostAdapter.compileTurn({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      grantId: readerGrant.grantId,
      input: "Check routing via host adapter.",
      tags: ["routing"],
      budgetBytes: 8_000,
    });
    expect(hostTurn.status).toBe("ready");
    if (hostTurn.status !== "ready") throw new Error("unexpected");
    expect(hostTurn.payload.history.map((h) => h.revisionId)).toEqual([revBase.revisionId]);
    expect(hostTurn.payload.coverageGaps).toEqual([]);

    for (const level of ["cue", "summary", "detail"] as const) {
      expect(
        hostAdapter.inspectNote({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords,
          grantId: readerGrant.grantId,
          revisionId: revLocal.revisionId,
          level,
        }).status,
      ).toBe("denied");
      expect(
        hostAdapter.inspectNote({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords,
          grantId: readerGrant.grantId,
          revisionId: revCode.revisionId,
          level,
        }).status,
      ).toBe("revoked");
      expect(
        hostAdapter.inspectNote({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords,
          grantId: readerGrant.grantId,
          revisionId: revBase.revisionId,
          level,
        }).status,
      ).toBe("ok");
    }

    // Also test ACTIVE grant whose sourceKind is excluded by caller's sourceBounds ("code" note under active grant)!
    const activeCodeGrant = makeGrant({
      grantId: "grant-active-code",
      destination: "codex-host",
      sourceBounds: { allowedSourceKinds: ["code"] },
      updatedAt: (clock += 10),
    });
    reopened.repo.putGrant(activeCodeGrant);
    const revActiveCode = makeRevision({
      revisionId: "rev-active-code-only",
      claimKey: "active-code-rule",
      label: "Active code note",
      summary: "Code note under active grant.",
      conditions: "Code.",
      detail: "Code detail.",
      tags: ["routing"],
      sourceKind: "code",
      grantId: activeCodeGrant.grantId,
      createdAt: (clock += 10),
    });
    // Settle on a clean second worktree stream so cursor starts at 0.
    const coords2 = initGitStream(reopened.kernel, activeCodeGrant, reopened.repo, "wt-sec-2", "refs/heads/main", "c-sec-2", clock);
    seedPublishedNote({
      kernel: reopened.kernel,
      coords: coords2,
      grant: activeCodeGrant,
      eventId: "evt-ac-1",
      commitId: "commit-ac-1",
      revision: revActiveCode,
      lifecycle: makeLifecycle({ revisionId: revActiveCode.revisionId }),
      evidence: [
        makeEvidence({
          edgeId: "edge-ac-1",
          observationId: "obs-ac-1",
          sourceKind: "code",
          grantId: activeCodeGrant.grantId,
          targetRevisionId: revActiveCode.revisionId,
          outcomeDetail: "Code evidence.",
          boundObjectId: "src/x.ts",
          boundObjectVersion: "c-sec-2",
          contentIdentity: "sha256:x1",
          createdAt: clock,
        }),
      ],
      nowMs: clock,
    });
    // readerGrant (allowedSourceKinds: ["chat", "document"]) MUST be denied inspecting active "code" note at ALL levels!
    for (const level of ["cue", "summary", "detail"] as const) {
      expect(
        hostAdapter.inspectNote({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords: coords2,
          grantId: readerGrant.grantId,
          revisionId: revActiveCode.revisionId,
          level,
        }).status,
      ).toBe("denied");
    }

    // Meanwhile, localOnlyGrant CAN still inspect & compile its own local note locally!
    const localCompile = reopened.kernel.compile({
      coords,
      principal: localOnlyGrant.principal,
      grantId: localOnlyGrant.grantId,
      destination: "local-analysis-only",
      input: "Local analysis.",
      tags: ["routing"],
      budgetBytes: 8_000,
    });
    expect(localCompile.status).toBe("ready");
    if (localCompile.status === "ready") {
      expect(localCompile.payload.history.map((h) => h.revisionId)).toEqual([revLocal.revisionId]);
      expect(localCompile.payload.coverageGaps.map((g) => g.eventId)).toEqual(["evt-local-replay"]);
    }
  });

  test("P1-R2-5: legacy Round-1 v1 SQLite DB migrates cleanly to v2 (backfilling delivery_receipts.payload_digest & replay_stubs -> ingested_events), and future schema version is refused untouched", () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-migration-"));
    tempDirs.push(dir);

    // Part A: Build an exact Round-1 v1 SQLite database on disk!
    const v1Path = join(dir, "legacy-v1.sqlite");
    const rawV1 = new Database(v1Path, { create: true });
    rawV1.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (1, 1000);

      CREATE TABLE project_meta (
        project_namespace TEXT PRIMARY KEY,
        cache_generation INTEGER NOT NULL DEFAULT 1,
        updated_at INTEGER NOT NULL
      );
      INSERT INTO project_meta VALUES ('proj-v1', 1, 1000);

      CREATE TABLE grants (
        grant_id TEXT PRIMARY KEY,
        principal TEXT NOT NULL,
        project_namespace TEXT NOT NULL,
        source_bounds_json TEXT NOT NULL,
        purposes_json TEXT NOT NULL,
        destination TEXT NOT NULL,
        generation INTEGER NOT NULL,
        state TEXT NOT NULL,
        expires_at INTEGER,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE stream_epochs (
        project_namespace TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        task_stream_id TEXT NOT NULL,
        workspace_epoch_id TEXT NOT NULL,
        status TEXT NOT NULL,
        snapshot_revision INTEGER NOT NULL DEFAULT 0,
        contiguous_cursor INTEGER NOT NULL DEFAULT 0,
        last_ingested_seq INTEGER NOT NULL DEFAULT 0,
        cache_generation INTEGER NOT NULL DEFAULT 1,
        workspace_anchor_json TEXT,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id)
      );

      CREATE TABLE note_revisions (
        revision_id TEXT PRIMARY KEY,
        parent_revision_id TEXT,
        superseded_target_revision_id TEXT,
        scope TEXT NOT NULL,
        project_namespace TEXT NOT NULL,
        claim_key TEXT NOT NULL,
        kind TEXT NOT NULL,
        effective_content_json TEXT NOT NULL,
        applicability TEXT NOT NULL,
        validity TEXT NOT NULL,
        provenance_json TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        grant_generation INTEGER NOT NULL,
        counterexample TEXT,
        exception_text TEXT,
        next_check TEXT,
        author TEXT,
        strategy TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE evidence_edges (
        edge_id TEXT PRIMARY KEY,
        project_namespace TEXT NOT NULL,
        originating_task_id TEXT NOT NULL,
        observation_id TEXT NOT NULL,
        source_kind TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        grant_generation INTEGER NOT NULL,
        target_revision_id TEXT NOT NULL,
        outcome TEXT NOT NULL,
        outcome_detail TEXT NOT NULL,
        bound_object_id TEXT,
        bound_object_version TEXT,
        content_identity TEXT,
        exact_locator TEXT,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE note_lifecycle (
        revision_id TEXT PRIMARY KEY,
        project_namespace TEXT NOT NULL,
        scope TEXT NOT NULL,
        exposure TEXT NOT NULL,
        retention_state TEXT NOT NULL,
        dependency_invalidated INTEGER NOT NULL DEFAULT 0,
        invalidation_reason TEXT,
        erasure_marker TEXT,
        updated_at INTEGER NOT NULL,
        mandatory INTEGER NOT NULL DEFAULT 0,
        pinned INTEGER NOT NULL DEFAULT 0
      );

      CREATE TABLE delivery_receipts (
        delivery_id TEXT PRIMARY KEY,
        packet_id TEXT NOT NULL,
        project_namespace TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        task_stream_id TEXT NOT NULL,
        workspace_epoch_id TEXT NOT NULL,
        snapshot_revision INTEGER NOT NULL,
        manifest_json TEXT NOT NULL,
        observed_visibility TEXT NOT NULL,
        usage_json TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE replay_stubs (
        project_namespace TEXT NOT NULL,
        worktree_id TEXT NOT NULL,
        task_stream_id TEXT NOT NULL,
        workspace_epoch_id TEXT NOT NULL,
        event_id TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        intent TEXT NOT NULL,
        authority TEXT NOT NULL,
        grant_id TEXT NOT NULL,
        grant_generation INTEGER NOT NULL,
        source_kind TEXT NOT NULL,
        replay_locator_json TEXT NOT NULL,
        payload_digest TEXT NOT NULL,
        observed_at INTEGER NOT NULL,
        PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, event_id)
      );
    `);

    const v1Grant = makeGrant({
      grantId: "grant-v1",
      projectNamespace: "proj-v1",
      destination: "local-codex-sim",
      updatedAt: 1_000,
    });
    rawV1
      .query(
        `INSERT INTO grants VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        v1Grant.grantId,
        v1Grant.principal,
        v1Grant.projectNamespace,
        JSON.stringify(v1Grant.sourceBounds),
        JSON.stringify(v1Grant.purposes),
        v1Grant.destination,
        v1Grant.generation,
        v1Grant.state,
        null,
        v1Grant.updatedAt,
      );

    const v1Coords = {
      projectNamespace: "proj-v1",
      worktreeId: "wt-v1",
      taskStreamId: "git:refs/heads/main",
      workspaceEpochId: "epoch-v1-1",
    } as const;
    rawV1
      .query(
        `INSERT INTO stream_epochs VALUES (?, ?, ?, ?, 'active', 0, 0, 1, 1, NULL, 1000, 1000)`,
      )
      .run(v1Coords.projectNamespace, v1Coords.worktreeId, v1Coords.taskStreamId, v1Coords.workspaceEpochId);

    // Insert historical v1 delivery receipt (WITHOUT payload_digest column!)
    rawV1
      .query(
        `INSERT INTO delivery_receipts VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'assembled', '"unknown"', 1000)`,
      )
      .run(
        "dlv-legacy-1",
        "pkt-legacy-1",
        v1Coords.projectNamespace,
        v1Coords.worktreeId,
        v1Coords.taskStreamId,
        v1Coords.workspaceEpochId,
        JSON.stringify({ revisionIds: [], pendingEventIds: [], mode: "compose", omittedCount: 0 }),
      );

    // Insert legacy replay stub awaiting recovery!
    const legacyDigest = syncCanonicalSha256({ legacy: "stub-1" });
    rawV1
      .query(
        `INSERT INTO replay_stubs VALUES (?, ?, ?, ?, 'evt-legacy-stub', 1, 'observe', 'authorized_user', ?, 1, 'chat', ?, ?, 1050)`,
      )
      .run(
        v1Coords.projectNamespace,
        v1Coords.worktreeId,
        v1Coords.taskStreamId,
        v1Coords.workspaceEpochId,
        v1Grant.grantId,
        JSON.stringify({ exactLocator: "session://legacy/msg-1", sourceVersion: "v1" }),
        legacyDigest,
      );
    rawV1.close();

    // Open legacy v1 DB with current SqliteScientistRepository -> auto-migrates to v2!
    const repo = new SqliteScientistRepository({ dbPath: v1Path });
    try {
      expect(repo.getSchemaVersion()).toBe(CURRENT_SQLITE_SCHEMA_VERSION);
      const cols = repo.inspectSchemaColumns();
      expect(cols["delivery_receipts"]).toContain("payload_digest");
      expect(cols["evidence_edges"]).toContain("worktree_id");
      expect(cols["note_lifecycle"]).toContain("mandatory_scope");
      expect(cols["ingested_events"]).toBeDefined();
      expect(cols["replay_stubs"]).toBeUndefined();

      // Historical delivery receipt preserved!
      const receiptsBefore = repo.listDeliveryReceipts(v1Coords);
      expect(receiptsBefore).toHaveLength(1);
      expect(receiptsBefore[0]?.deliveryId).toBe("dlv-legacy-1");
      expect(receiptsBefore[0]?.packetId).toBe("pkt-legacy-1");

      // Legacy replay stub migrated into ingested_events and visible to recovery & compile!
      const kernel = new ScientistKernel({ repository: repo, now: () => 2_000 });
      const recovery = kernel.inspectRecoveryStatus({
        coords: v1Coords,
        principal: v1Grant.principal,
        grantId: v1Grant.grantId,
      });
      expect(recovery.status).toBe("ok");
      if (recovery.status !== "ok") throw new Error("unexpected");
      expect(recovery.recoverableStubs.map((s) => s.eventId)).toEqual(["evt-legacy-stub"]);
      expect(recovery.coverageGaps[0]?.kind).toBe("pending_replay_recovery");
      expect(recovery.coverageGaps[0]?.replayLocator?.exactLocator).toBe("session://legacy/msg-1");

      // First host adapter compileTurn on migrated DB succeeds cleanly (NO "no such column: payload_digest"!)
      const adapter = new SimulatedHostAdapter(kernel, {
        adapterId: "codex-after-v1-upgrade",
        authenticatedPrincipal: v1Grant.principal,
        declaredCapability: "compose",
        destination: v1Grant.destination,
        now: () => 2_100,
      });
      const turnRes = adapter.compileTurn({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords: v1Coords,
        grantId: v1Grant.grantId,
        input: "Continue after v1 -> v2 upgrade.",
        tags: [],
        budgetBytes: 6_000,
      });
      expect(turnRes.status).toBe("ready");
      expect(repo.listDeliveryReceipts(v1Coords)).toHaveLength(2);
    } finally {
      repo.close();
    }

    // Reopen migrated DB cleanly -> still v2, receipts intact!
    const reopened = new SqliteScientistRepository({ dbPath: v1Path });
    try {
      expect(reopened.getSchemaVersion()).toBe(CURRENT_SQLITE_SCHEMA_VERSION);
      expect(reopened.listDeliveryReceipts(v1Coords)).toHaveLength(2);
    } finally {
      reopened.close();
    }

    // Part B: Unsupported future schema version (v99) MUST throw explicitly and leave DB untouched!
    const v99Path = join(dir, "future-v99.sqlite");
    const rawV99 = new Database(v99Path, { create: true });
    rawV99.exec(`
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations (version, applied_at) VALUES (99, 9999);
      CREATE TABLE future_marker (id TEXT PRIMARY KEY);
      INSERT INTO future_marker (id) VALUES ('intact-v99-row');
    `);
    rawV99.close();

    expect(() => new SqliteScientistRepository({ dbPath: v99Path })).toThrow(
      "sqlite.unsupported_schema_version:99",
    );

    const verifyV99 = new Database(v99Path, { readonly: true });
    try {
      const marker = verifyV99.query("SELECT id FROM future_marker").get() as { id: string } | null;
      const ver = verifyV99.query("SELECT MAX(version) AS v FROM schema_migrations").get() as { v: number } | null;
      expect(marker?.id).toBe("intact-v99-row");
      expect(ver?.v).toBe(99);
    } finally {
      verifyV99.close();
    }
  });

  test("P1-R2-6: language-agnostic structured mandatoryScope packs Chinese, English, tagged, and untagged project-wide mandatory rules identically", () => {
    let clock = 94_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-mand", "refs/heads/main", "c-mand-1", clock);

    const revZh = makeRevision({
      revisionId: "rev-mand-zh",
      claimKey: "policy-zh",
      label: "中文全项目强制规则",
      summary: "禁止在未备份的情况下执行破坏性迁移。",
      conditions: "任何任务均须遵守。",
      detail: "中文详细说明。",
      tags: ["安全", "合规"],
      applicability: "整个项目，所有任务均需遵守",
      createdAt: (clock += 10),
    });
    const revEn = makeRevision({
      revisionId: "rev-mand-en",
      claimKey: "policy-en",
      label: "English mandatory rule",
      summary: "Never execute destructive migrations without backup.",
      conditions: "Applies to every task.",
      detail: "English detail.",
      tags: ["security", "compliance"],
      applicability: "Entire repository, every workflow",
      createdAt: (clock += 10),
    });
    const revUntagged = makeRevision({
      revisionId: "rev-mand-untagged",
      claimKey: "policy-untagged",
      label: "Untagged mandatory rule",
      summary: "Always emit structured error codes.",
      conditions: "All modules.",
      detail: "Untagged detail.",
      tags: [],
      applicability: "default",
      createdAt: (clock += 10),
    });
    const revTagScoped = makeRevision({
      revisionId: "rev-mand-payments-only",
      claimKey: "policy-payments",
      label: "Payments-only mandatory rule",
      summary: "Use idempotency keys on all payment charges.",
      conditions: "Payments domain only.",
      detail: "Payments detail.",
      tags: ["payments"],
      applicability: "payments module",
      createdAt: (clock += 10),
    });

    for (const [idx, item] of [
      { rev: revZh, scope: undefined },
      { rev: revEn, scope: undefined },
      { rev: revUntagged, scope: undefined },
      { rev: revTagScoped, scope: "matching_tags_only" as const },
    ].entries()) {
      seedPublishedNote({
        kernel: fx.kernel,
        coords,
        grant,
        eventId: `evt-mand-${idx + 1}`,
        commitId: `commit-mand-${idx + 1}`,
        revision: item.rev,
        lifecycle: makeLifecycle({
          revisionId: item.rev.revisionId,
          mandatory: true,
          mandatoryScope: item.scope,
        }),
        nowMs: (clock += 10),
      });
    }

    // Prompt with completely unrelated tag ["import"]:
    // Chinese, English, and untagged mandatory rules MUST ALL pack identically; payments-only stays out!
    const unrelatedCompile = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Optimize CSV batch import parser.",
      tags: ["import"],
      budgetBytes: 10_000,
    });
    expect(unrelatedCompile.status).toBe("ready");
    if (unrelatedCompile.status !== "ready") throw new Error("unexpected");
    const packedIds = unrelatedCompile.payload.mandatory.map((m) => m.revisionId).sort();
    expect(packedIds).toEqual([revEn.revisionId, revUntagged.revisionId, revZh.revisionId].sort());

    // Prompt with ["payments"] tag packs the tag-scoped mandatory rule as well!
    const paymentsCompile = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Implement stripe checkout charge.",
      tags: ["payments"],
      budgetBytes: 10_000,
    });
    expect(paymentsCompile.status).toBe("ready");
    if (paymentsCompile.status !== "ready") throw new Error("unexpected");
    expect(paymentsCompile.payload.mandatory.map((m) => m.revisionId)).toContain(revTagScoped.revisionId);
  });

  test("P1-R2-7: worktree B edit never invalidates worktree A evidence; hash restoration clears dependencyInvalidated in next packet; same parentCommit without amend receipt opens fresh epoch", () => {
    for (const backend of ["sqlite", "memory"] as const) {
      let clock = 95_000;
      const now = () => (clock += 10);
      const sqlFx = backend === "sqlite" ? createTempSqliteFixture({ now }) : null;
      if (sqlFx) fixtures.push(sqlFx);
      const memFx = backend === "memory" ? createMemoryFixture(now) : null;
      const repo = sqlFx ? sqlFx.repo : memFx!.repo;
      const kernel = sqlFx ? sqlFx.kernel : memFx!.kernel;

      const grant = makeGrant({ updatedAt: clock });
      const coordsA = initGitStream(kernel, grant, repo, "wt-A", "refs/heads/feat-A", "commit-shared-1", clock);
      const coordsB = initGitStream(kernel, grant, repo, "wt-B", "refs/heads/feat-B", "commit-shared-1", clock);

      // Seed artifact evidence on wt-A (WITHOUT explicitly setting edge.worktreeId -> auto-bound to wt-A!).
      const revA = makeRevision({
        revisionId: "rev-wtA-calc",
        claimKey: "calc-unit-test",
        label: "calc.ts green on wt-A",
        summary: "src/calc.ts passes all unit tests.",
        conditions: "At sha256:calc-v1 on wt-A.",
        detail: "Tested on wt-A.",
        tags: ["calc"],
        sourceKind: "code",
        createdAt: (clock += 10),
      });
      seedPublishedNote({
        kernel,
        coords: coordsA,
        grant,
        eventId: "evt-wtA-1",
        commitId: "commit-wtA-1",
        revision: revA,
        lifecycle: makeLifecycle({ revisionId: revA.revisionId }),
        evidence: [
          makeEvidence({
            edgeId: "edge-wtA-calc",
            observationId: "obs-wtA-calc",
            sourceKind: "code",
            targetRevisionId: revA.revisionId,
            outcomeDetail: "Green at sha256:calc-v1.",
            boundObjectId: "src/calc.ts",
            boundObjectVersion: "commit-shared-1",
            contentIdentity: "sha256:calc-v1",
            createdAt: clock,
          }),
        ],
        nowMs: clock,
      });

      // 1) Worktree B edits the SAME path src/calc.ts -> MUST NOT invalidate worktree A's revA!
      const obsB = kernel.observeWorkspace({
        projectNamespace: grant.projectNamespace,
        principal: grant.principal,
        grantId: grant.grantId,
        observation: {
          kind: "git",
          worktreeId: "wt-B",
          ref: "refs/heads/feat-B",
          headCommit: "commit-shared-1",
          ancestry: "same",
          dirtyArtifactHashes: { "src/calc.ts": "sha256:calc-edited-on-B" },
        },
      });
      expect(obsB.status).toBe("ok");
      if (obsB.status !== "ok") throw new Error("unexpected");
      expect(obsB.invalidatedRevisionIds).toEqual([]);
      expect(repo.getLifecycle(revA.revisionId)?.dependencyInvalidated).toBe(false);

      // 2) Worktree A edits src/calc.ts -> invalidates revA!
      const obsAEdit = kernel.observeWorkspace({
        projectNamespace: grant.projectNamespace,
        principal: grant.principal,
        grantId: grant.grantId,
        observation: {
          kind: "git",
          worktreeId: "wt-A",
          ref: "refs/heads/feat-A",
          headCommit: "commit-shared-1",
          ancestry: "same",
          dirtyArtifactHashes: { "src/calc.ts": "sha256:calc-edited-on-A" },
        },
      });
      expect(obsAEdit.status).toBe("ok");
      if (obsAEdit.status !== "ok") throw new Error("unexpected");
      expect(obsAEdit.invalidatedRevisionIds).toEqual([revA.revisionId]);
      const compiledInvalid = kernel.compile({
        coords: coordsA,
        principal: grant.principal,
        grantId: grant.grantId,
        input: "Check calc.",
        tags: ["calc"],
        budgetBytes: 6_000,
      });
      expect(compiledInvalid.status).toBe("ready");
      if (compiledInvalid.status === "ready") {
        expect(compiledInvalid.payload.history[0]?.dependencyInvalidated).toBe(true);
      }

      // 3) Worktree A restores src/calc.ts to original sha256:calc-v1 -> observation reports preserved AND next packet agrees (dependencyInvalidated === false)!
      const obsARestore = kernel.observeWorkspace({
        projectNamespace: grant.projectNamespace,
        principal: grant.principal,
        grantId: grant.grantId,
        observation: {
          kind: "git",
          worktreeId: "wt-A",
          ref: "refs/heads/feat-A",
          headCommit: "commit-shared-1",
          ancestry: "same",
          trackedArtifactHashes: { "src/calc.ts": "sha256:calc-v1" },
        },
      });
      expect(obsARestore.status).toBe("ok");
      if (obsARestore.status !== "ok") throw new Error("unexpected");
      expect(obsARestore.preservedRevisionIds).toEqual([revA.revisionId]);
      expect(repo.getLifecycle(revA.revisionId)?.dependencyInvalidated).toBe(false);

      const compiledRestored = kernel.compile({
        coords: coordsA,
        principal: grant.principal,
        grantId: grant.grantId,
        input: "Check calc after restore.",
        tags: ["calc"],
        budgetBytes: 6_000,
      });
      expect(compiledRestored.status).toBe("ready");
      if (compiledRestored.status === "ready") {
        expect(compiledRestored.payload.history[0]?.dependencyInvalidated).toBe(false);
      }

      // 4) Two different commits sharing parentCommit WITHOUT ancestry="amend" or amendOperationReceipt ->
      //    MUST open a fresh epoch and NEVER carry over pending!
      expect(
        kernel.ingest({
          coords: coordsB,
          principal: grant.principal,
          grantId: grant.grantId,
          eventId: "evt-before-ambiguous-rewrite",
          intent: "observe",
          authority: "authorized_user",
          sourceKind: "chat",
          text: "Pending event before ambiguous sibling commit.",
        }).status,
      ).toBe("accepted");

      const ambiguousSibling = kernel.observeWorkspace({
        projectNamespace: grant.projectNamespace,
        principal: grant.principal,
        grantId: grant.grantId,
        observation: {
          kind: "git",
          worktreeId: "wt-B",
          ref: "refs/heads/feat-B",
          headCommit: "commit-diverged-sibling",
          parentCommit: "commit-0000", // Matches initial parentCommit, but NO amendOperationReceipt / ancestry="amend"!
        },
      });
      expect(ambiguousSibling.status).toBe("ok");
      if (ambiguousSibling.status !== "ok") throw new Error("unexpected");
      expect(ambiguousSibling.action).toBe("opened_fresh_epoch");
      expect(ambiguousSibling.coords.workspaceEpochId).not.toBe(coordsB.workspaceEpochId);

      const compiledNewEpoch = kernel.compile({
        coords: ambiguousSibling.coords,
        principal: grant.principal,
        grantId: grant.grantId,
        input: "After sibling commit.",
        tags: [],
        budgetBytes: 6_000,
      });
      expect(compiledNewEpoch.status).toBe("ready");
      if (compiledNewEpoch.status === "ready") {
        expect(compiledNewEpoch.payload.pending).toEqual([]);
      }
    }
  });

  test("Secondary-1: delivery receipt binds 1:1 to packetId across idempotent retries and rejects prompt-text changes under the same deliveryId", () => {
    for (const backend of ["sqlite", "memory"] as const) {
      let clock = 96_000;
      const now = () => (clock += 10);
      const sqlFx = backend === "sqlite" ? createTempSqliteFixture({ now }) : null;
      if (sqlFx) fixtures.push(sqlFx);
      const memFx = backend === "memory" ? createMemoryFixture(now) : null;
      const repo = sqlFx ? sqlFx.repo : memFx!.repo;
      const kernel = sqlFx ? sqlFx.kernel : memFx!.kernel;

      const grant = makeGrant({ updatedAt: clock });
      const coords = initGitStream(kernel, grant, repo, "wt-dlv", "refs/heads/main", "c-dlv-1", clock);
      const adapter = new SimulatedHostAdapter(kernel, {
        adapterId: "codex-dlv-trace",
        authenticatedPrincipal: grant.principal,
        declaredCapability: "compose",
        destination: grant.destination,
        now,
      });

      // 1) First request ("估算 A") records receipt with exact packetId.
      const first = adapter.compileTurn({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        grantId: grant.grantId,
        deliveryId: "dlv-explicit-99",
        input: "估算 A",
        tags: [],
        budgetBytes: 6_000,
      });
      expect(first.status).toBe("ready");
      if (first.status !== "ready") throw new Error("unexpected");
      expect(first.deliveryReceiptStatus).toBe("recorded");

      const receipts = repo.listDeliveryReceipts(coords);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]?.deliveryId).toBe("dlv-explicit-99");
      expect(receipts[0]?.packetId).toBe(first.packetId);
      expect(JSON.parse(first.body).packetId).toBe(first.packetId);

      // 2) Exact retry ("估算 A") returns already_recorded with the EXACT SAME persisted packetId!
      const retrySame = adapter.compileTurn({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        grantId: grant.grantId,
        deliveryId: "dlv-explicit-99",
        input: "估算 A",
        tags: [],
        budgetBytes: 6_000,
      });
      expect(retrySame.status).toBe("ready");
      if (retrySame.status !== "ready") throw new Error("unexpected");
      expect(retrySame.deliveryReceiptStatus).toBe("already_recorded");
      expect(retrySame.packetId).toBe(first.packetId);
      expect(retrySame.payload.packetId).toBe(first.packetId);
      expect(JSON.parse(retrySame.body).packetId).toBe(first.packetId);

      // 3) Reusing the same deliveryId for a DIFFERENT prompt ("估算 B") MUST return conflict!
      const changedPrompt = adapter.compileTurn({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        grantId: grant.grantId,
        deliveryId: "dlv-explicit-99",
        input: "估算 B",
        tags: [],
        budgetBytes: 6_000,
      });
      expect(changedPrompt.status).toBe("conflict");
      if (changedPrompt.status === "conflict") {
        expect(changedPrompt.reason).toBe("delivery_id_payload_mismatch");
      }
      expect(repo.listDeliveryReceipts(coords)).toHaveLength(1);
    }
  });

  test("Secondary-2: eraseRevision reports logical vs physical cleanup honestly and executes deferred WAL truncation when in-flight readers finish while DB remains OPEN", () => {
    let clock = 97_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-wal", "refs/heads/main", "c-wal-1", clock);

    const canary1 = "LIVE_OPEN_ERASE_CANARY_PIN_48192";
    const rev1 = makeRevision({
      revisionId: "rev-wal-1",
      claimKey: "wal-canary-1",
      label: "Sensitive 1",
      summary: `Sensitive summary ${canary1}`,
      conditions: "C.",
      detail: `Sensitive detail ${canary1}`,
      tags: ["wal"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-wal-1",
      commitId: "commit-wal-1",
      revision: rev1,
      lifecycle: makeLifecycle({ revisionId: rev1.revisionId }),
      nowMs: clock,
    });

    // Pin an in-flight read view so physical WAL truncation MUST defer!
    const pinned = fx.kernel.beginCompileReadView({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Pinned reader.",
      tags: ["wal"],
      budgetBytes: 6_000,
    });
    expect(pinned.ok).toBe(true);
    if (!pinned.ok) throw new Error("unexpected");

    const eraseWhilePinned = fx.kernel.eraseRevision({
      revisionId: rev1.revisionId,
      projectNamespace: grant.projectNamespace,
      erasureMarker: "erased-under-pin",
    });
    expect(eraseWhilePinned.erased).toBe(true);
    expect(eraseWhilePinned.logicallyInvalidated).toBe(true);
    // Honest reporting: physical WAL cleanup did NOT complete yet because a reader is pinned!
    expect(eraseWhilePinned.physicalCleanupCompleted).toBe(false);

    // Release the last pinned reader WHILE DB IS STILL OPEN -> triggers automatic deferred WAL TRUNCATE!
    fx.kernel.releaseCompileReadView(pinned.session);
    expect(fx.repo.flushPendingPhysicalCleanup().completed).toBe(true);
    // Scan raw .db / -wal / -shm files WHILE DB IS STILL OPEN -> MUST BE 0!
    expect(countCanaryOccurrencesOnDisk(fx.dbPath, canary1)).toBe(0);

    // Part B: Cross-connection SQLite read snapshot blocks PRAGMA wal_checkpoint(TRUNCATE) (busy=1)!
    const canary2 = "CROSS_CONN_BUSY_CANARY_77431";
    const rev2 = makeRevision({
      revisionId: "rev-wal-2",
      claimKey: "wal-canary-2",
      label: "Sensitive 2",
      summary: `Sensitive summary ${canary2}`,
      conditions: "C.",
      detail: `Sensitive detail ${canary2}`,
      tags: ["wal"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-wal-2",
      commitId: "commit-wal-2",
      revision: rev2,
      lifecycle: makeLifecycle({ revisionId: rev2.revisionId }),
      nowMs: clock,
    });

    // Open a 2nd SQLite connection and hold an active read transaction so TRUNCATE checkpoint reports busy=1!
    const readerConn = new Database(fx.dbPath, { readonly: true });
    readerConn.exec("BEGIN DEFERRED;");
    readerConn.query("SELECT COUNT(*) FROM note_revisions").get();

    let eraseUnderCrossReader;
    try {
      eraseUnderCrossReader = fx.kernel.eraseRevision({
        revisionId: rev2.revisionId,
        projectNamespace: grant.projectNamespace,
        erasureMarker: "erased-under-cross-reader",
      });
      expect(eraseUnderCrossReader.erased).toBe(true);
      expect(eraseUnderCrossReader.logicallyInvalidated).toBe(true);
      expect(eraseUnderCrossReader.physicalCleanupCompleted).toBe(false);
    } finally {
      readerConn.exec("COMMIT;");
    }

    // Once external reader ends its read transaction (BOTH connections still open!), flush succeeds & clears disk!
    expect(fx.repo.flushPendingPhysicalCleanup().completed).toBe(true);
    expect(countCanaryOccurrencesOnDisk(fx.dbPath, canary2)).toBe(0);
    readerConn.close();
  });

  test("Secondary-3: compile avoids hydrating unrelated notes/detail/evidence AND honors explicit detail read on mandatory notes under budget", () => {
    let clock = 98_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-lazy", "refs/heads/main", "c-lazy-1", clock);

    // Seed 4 completely unrelated notes with heavy detail bodies.
    for (let i = 1; i <= 4; i += 1) {
      const unrelated = makeRevision({
        revisionId: `rev-unrelated-${i}`,
        claimKey: `unrelated-key-${i}`,
        label: `Unrelated ${i}`,
        summary: `Unrelated summary ${i}.`,
        conditions: "Only unrelated tasks.",
        detail: `Heavy unrelated detail body ${i}: ${"X".repeat(300)}`,
        tags: ["unrelated"],
        createdAt: (clock += 10),
      });
      seedPublishedNote({
        kernel: fx.kernel,
        coords,
        grant,
        eventId: `evt-unrel-${i}`,
        commitId: `commit-unrel-${i}`,
        revision: unrelated,
        lifecycle: makeLifecycle({ revisionId: unrelated.revisionId, exposure: "summary" }),
        nowMs: clock,
      });
    }

    // Seed 1 cue-level matching note.
    const cueTarget = makeRevision({
      revisionId: "rev-cue-target",
      claimKey: "cue-target-key",
      label: "Cue target label",
      summary: "Cue target summary.",
      conditions: "Target tasks.",
      detail: "Heavy cue target detail that should NOT be read when exposure=cue.",
      tags: ["target"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-cue-t",
      commitId: "commit-cue-t",
      revision: cueTarget,
      lifecycle: makeLifecycle({ revisionId: cueTarget.revisionId, exposure: "cue" }),
      nowMs: clock,
    });

    // Seed 1 mandatory summary-level note with rich detail!
    const mandatoryDetailBody = "FULL_MANDATORY_CHECKLIST_DETAIL_88421";
    const mandatoryNote = makeRevision({
      revisionId: "rev-mand-detail",
      claimKey: "mandatory-checklist",
      label: "Mandatory safety checklist",
      summary: "Always run pre-flight validation.",
      conditions: "All tasks.",
      detail: mandatoryDetailBody,
      tags: ["safety"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-mand-d",
      commitId: "commit-mand-d",
      revision: mandatoryNote,
      lifecycle: makeLifecycle({ revisionId: mandatoryNote.revisionId, mandatory: true, exposure: "summary" }),
      nowMs: clock,
    });

    // 1) Compile matching ONLY cueTarget (+ mandatoryNote):
    //    MUST NOT read detail or evidence, and MUST NOT hydrate any of the 4 unrelated notes!
    const m0 = fx.repo.getReadMetrics();
    const cueOnlyCompile = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Run target check.",
      tags: ["target"],
      budgetBytes: 8_000,
    });
    expect(cueOnlyCompile.status).toBe("ready");
    if (cueOnlyCompile.status !== "ready") throw new Error("unexpected");
    expect(cueOnlyCompile.payload.mandatory.map((m) => m.revisionId)).toEqual([mandatoryNote.revisionId]);
    expect(cueOnlyCompile.payload.mandatory[0]?.level).toBe("summary");
    expect(cueOnlyCompile.payload.history.map((h) => h.revisionId)).toEqual([cueTarget.revisionId]);
    expect(cueOnlyCompile.payload.history[0]?.level).toBe("cue");

    const m1 = fx.repo.getReadMetrics();
    expect(m1.cueReads - m0.cueReads).toBe(1);
    expect(m1.summaryReads - m0.summaryReads).toBe(1);
    expect(m1.detailReads - m0.detailReads).toBe(0);
    expect(m1.evidenceReads - m0.evidenceReads).toBe(0);

    // 2) Explicitly request level="detail" on the MANDATORY note under generous budget ->
    //    MUST upgrade mandatory segment to "detail" and report readStatus="delivered"!
    const detailOnMandatory = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Inspect full mandatory safety checklist.",
      tags: ["target"],
      read: { claimKey: mandatoryNote.claimKey, level: "detail" },
      budgetBytes: 8_000,
    });
    expect(detailOnMandatory.status).toBe("ready");
    if (detailOnMandatory.status !== "ready") throw new Error("unexpected");
    expect(detailOnMandatory.readStatus).toBe("delivered");
    expect(detailOnMandatory.payload.mandatory).toHaveLength(1);
    expect(detailOnMandatory.payload.mandatory[0]?.level).toBe("detail");
    expect(detailOnMandatory.payload.mandatory[0]?.text).toContain(mandatoryDetailBody);

    const m2 = fx.repo.getReadMetrics();
    expect(m2.detailReads - m1.detailReads).toBe(1);
    expect(m2.evidenceReads - m1.evidenceReads).toBe(1);

    // 3) Tight budget that fits mandatory summary + input, but NOT mandatory detail ->
    //    MUST keep mandatory at summary safely and report readStatus="limited"!
    const summaryOnlyBaseline = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Inspect full mandatory safety checklist.",
      tags: [],
      budgetBytes: 8_000,
    });
    if (summaryOnlyBaseline.status !== "ready") throw new Error("unexpected");
    const tightBudget = summaryOnlyBaseline.byteLength + 10;
    const limitedMandatory = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Inspect full mandatory safety checklist.",
      tags: [],
      read: { claimKey: mandatoryNote.claimKey, level: "detail" },
      budgetBytes: tightBudget,
    });
    expect(limitedMandatory.status).toBe("ready");
    if (limitedMandatory.status !== "ready") throw new Error("unexpected");
    expect(limitedMandatory.readStatus).toBe("limited");
    expect(limitedMandatory.payload.mandatory[0]?.level).toBe("summary");
    expect(limitedMandatory.byteLength).toBeLessThanOrEqual(tightBudget);
  });
});
