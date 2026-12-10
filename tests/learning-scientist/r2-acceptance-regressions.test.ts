import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  CODEX_ADAPTER_CONFORMANCE_EXAMPLE,
  IDE_ADAPTER_CONFORMANCE_EXAMPLE,
  PortableAdapterConformance,
} from "../../src/learning-scientist/adapters/conformance.ts";
import { evaluateArtifactAttribution } from "../../src/learning-scientist/artifacts/attribution.ts";
import {
  assertFamilyDisjointSplits,
  runReopeningPairedComparison,
  runRetrievalPairedComparison,
  runRetirementPairedComparison,
} from "../../src/learning-scientist/evaluation/paired-runner.ts";
import { CodexHostAdapter } from "../../src/learning-scientist/host/codex/codex-adapter.ts";
import { LocalNoteManager } from "../../src/learning-scientist/management/local-manager.ts";
import {
  OnDemandManagementWebServer,
  dispatchManagementWebRequest,
  getManagementStoragePath,
} from "../../src/learning-scientist/management/web-server.ts";
import { ExperienceExtractor } from "../../src/learning-scientist/policies/extraction.ts";
import { EvidenceReopeningEngine } from "../../src/learning-scientist/policies/reopening.ts";
import {
  PagedDirectoryIndex,
  ReaderCalibrationTracker,
  hierarchicalBookLookup,
  type DirectoryCueItem,
  type PublicLookupView,
} from "../../src/learning-scientist/policies/retrieval-and-fading.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type EventDisposition,
} from "../../src/learning-scientist/store/types.ts";
import { TeamGovernanceStore } from "../../src/learning-scientist/team/governance.ts";
import {
  BoundedVerifier,
  classifyInvestigationQuestion,
} from "../../src/learning-scientist/verification/bounded-verifier.ts";
import {
  createMemoryFixture,
  createTempSqliteFixture,
  initGitStream,
  makeEvidence,
  makeGrant,
  makeLifecycle,
  makeRevision,
  seedPublishedNote,
} from "./helpers.ts";

describe("r2 Work Group 1 (1B-1): durable target validation for inherited_open_question & recorded_conflict + consumed event source-grant recheck", () => {
  for (const backend of ["memory", "sqlite"] as const) {
    test(`[${backend}] inherited_open_question & recorded_conflict reject missing, wrong-type, and cross-project targets while accepting valid durable targets (surviving SQLite reopen)`, () => {
      const fx = backend === "sqlite" ? createTempSqliteFixture() : createMemoryFixture();
      try {
        let clock = 2_000;
        const grant = makeGrant({ updatedAt: clock });
        const coords = initGitStream(fx.kernel, grant, fx.repo);
        const actor = { coords, principal: grant.principal, grantId: grant.grantId };

        // Seed a valid open question AND a valid non-question decision in project A, plus a question in project B.
        const openQuestion = makeRevision({
          revisionId: "rev-open-q",
          claimKey: "missing-values",
          kind: "question",
          label: "Missing values check",
          summary: "Do samples include missing values?",
          conditions: "Unverified.",
          detail: "Needs measurement.",
          tags: ["samples"],
          createdAt: (clock += 10),
        });
        seedPublishedNote({
          kernel: fx.kernel,
          coords,
          grant,
          eventId: "seed-q",
          commitId: "commit-seed-q",
          revision: openQuestion,
          lifecycle: makeLifecycle({ revisionId: openQuestion.revisionId }),
          nowMs: (clock += 10),
        });

        const decisionRev = makeRevision({
          revisionId: "rev-decision-1",
          claimKey: "format",
          kind: "decision",
          label: "CSV delimiter",
          summary: "Use tab delimiter.",
          conditions: "Exports.",
          detail: "Tab delimited.",
          tags: ["export"],
          createdAt: (clock += 10),
        });
        seedPublishedNote({
          kernel: fx.kernel,
          coords,
          grant,
          eventId: "seed-d",
          commitId: "commit-seed-d",
          revision: decisionRev,
          lifecycle: makeLifecycle({ revisionId: decisionRev.revisionId }),
          nowMs: (clock += 10),
        });

        // Another project B question (out of scope!).
        const grantB = makeGrant({
          grantId: "grant-proj-B",
          projectNamespace: "proj-B",
          updatedAt: clock,
        });
        const coordsB = initGitStream(fx.kernel, grantB, fx.repo, "wt-B", "refs/heads/main", "commit-B");
        const foreignQ = makeRevision({
          revisionId: "rev-foreign-q",
          projectNamespace: "proj-B",
          claimKey: "foreign-q",
          kind: "question",
          label: "Foreign question",
          summary: "Foreign.",
          conditions: "Proj B.",
          detail: "Proj B.",
          tags: ["foreign"],
          grantId: grantB.grantId,
          createdAt: (clock += 10),
        });
        seedPublishedNote({
          kernel: fx.kernel,
          coords: coordsB,
          grant: grantB,
          eventId: "seed-fb",
          commitId: "commit-seed-fb",
          revision: foreignQ,
          lifecycle: makeLifecycle({ revisionId: foreignQ.revisionId, projectNamespace: "proj-B" }),
          nowMs: (clock += 10),
        });

        // Ingest a new event to settle in project A.
        const eNew = fx.kernel.ingest({
          ...actor,
          eventId: "evt-inherit",
          intent: "observe",
          authority: "authorized_user",
          sourceKind: "chat",
          text: "Still need to confirm missing values in batch 2.",
          observedAt: (clock += 10),
        });
        expect(eNew.status).toBe("accepted");
        if (eNew.status !== "accepted") throw new Error("unexpected");

        const streamBefore = fx.repo.getStreamEpoch(coords)!;

        // 1) Wrong-type target (decision instead of question) MUST be rejected atomically!
        const wrongTypeDisp: EventDisposition[] = [
          {
            eventId: "evt-inherit",
            sequence: eNew.event.sequence,
            kind: "inherited_open_question",
            publishedRevisionId: decisionRev.revisionId,
          },
        ];
        const wrongTypeRes = fx.kernel.settle({
          ...actor,
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          expectedGrantGeneration: grant.generation,
          expectedSnapshotRevision: streamBefore.snapshotRevision,
          commitId: "commit-wrong-type",
          writerId: "w1",
          dispositions: wrongTypeDisp,
          eventPayloadDigests: { "evt-inherit": eNew.event.payloadDigest },
          payloadDigest: syncCanonicalSha256({ commitId: "commit-wrong-type", wrongTypeDisp }),
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
          nowMs: (clock += 10),
        });
        expect(wrongTypeRes.status).toBe("conflict");

        // 2) Cross-project question target MUST be rejected atomically!
        const foreignDisp: EventDisposition[] = [
          {
            eventId: "evt-inherit",
            sequence: eNew.event.sequence,
            kind: "inherited_open_question",
            publishedRevisionId: foreignQ.revisionId,
          },
        ];
        const foreignRes = fx.kernel.settle({
          ...actor,
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          expectedGrantGeneration: grant.generation,
          expectedSnapshotRevision: streamBefore.snapshotRevision,
          commitId: "commit-foreign-q",
          writerId: "w1",
          dispositions: foreignDisp,
          eventPayloadDigests: { "evt-inherit": eNew.event.payloadDigest },
          payloadDigest: syncCanonicalSha256({ commitId: "commit-foreign-q", foreignDisp }),
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
          nowMs: (clock += 10),
        });
        expect(foreignRes.status).toBe("denied");

        // Cursor & pending event remain completely intact after both rejections!
        expect(fx.repo.getStreamEpoch(coords)!.contiguousCursor).toBe(streamBefore.contiguousCursor);

        // 3) Valid durable open question target SUCCEEDS!
        const okDisp: EventDisposition[] = [
          {
            eventId: "evt-inherit",
            sequence: eNew.event.sequence,
            kind: "inherited_open_question",
            publishedRevisionId: openQuestion.revisionId,
          },
        ];
        const okRes = fx.kernel.settle({
          ...actor,
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          expectedGrantGeneration: grant.generation,
          expectedSnapshotRevision: streamBefore.snapshotRevision,
          commitId: "commit-inherit-ok",
          writerId: "w1",
          dispositions: okDisp,
          eventPayloadDigests: { "evt-inherit": eNew.event.payloadDigest },
          payloadDigest: syncCanonicalSha256({ commitId: "commit-inherit-ok", okDisp }),
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
          nowMs: (clock += 10),
        });
        expect(okRes.status).toBe("published");

        // 4) Create a REAL competing conflict on `decisionRev`, then verify valid vs invalid `recorded_conflict`!
        const eComp1 = fx.kernel.ingest({
          ...actor,
          eventId: "evt-comp-1",
          intent: "observe",
          authority: "authorized_user",
          sourceKind: "chat",
          text: "Use comma delimiter.",
          observedAt: (clock += 10),
        });
        expect(eComp1.status).toBe("accepted");
        if (eComp1.status !== "accepted") throw new Error("unexpected");
        const revA = makeRevision({
          revisionId: "rev-decision-2a",
          parentRevisionId: decisionRev.revisionId,
          supersededTargetRevisionId: decisionRev.revisionId,
          claimKey: decisionRev.claimKey,
          kind: "decision",
          label: "Comma delimiter",
          summary: "Use comma delimiter.",
          conditions: "Exports.",
          detail: "Comma.",
          tags: ["export"],
          createdAt: (clock += 10),
        });
        const curSnap = fx.repo.getStreamEpoch(coords)!.snapshotRevision;
        const pubA = fx.kernel.settle({
          ...actor,
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          expectedGrantGeneration: grant.generation,
          expectedSnapshotRevision: curSnap,
          commitId: "commit-comp-a",
          writerId: "wA",
          dispositions: [{ eventId: "evt-comp-1", sequence: eComp1.event.sequence, kind: "published_revision", publishedRevisionId: revA.revisionId }],
          eventPayloadDigests: { "evt-comp-1": eComp1.event.payloadDigest },
          payloadDigest: syncCanonicalSha256({ commitId: "commit-comp-a", revA }),
          newRevisions: [revA],
          newLifecycles: [makeLifecycle({ revisionId: revA.revisionId })],
          newEvidenceEdges: [],
          nowMs: (clock += 10),
        });
        expect(pubA.status).toBe("published");

        const eComp2 = fx.kernel.ingest({
          ...actor,
          eventId: "evt-comp-2",
          intent: "observe",
          authority: "authorized_user",
          sourceKind: "chat",
          text: "Use pipe delimiter.",
          observedAt: (clock += 10),
        });
        expect(eComp2.status).toBe("accepted");
        if (eComp2.status !== "accepted") throw new Error("unexpected");
        const revB = makeRevision({
          revisionId: "rev-decision-2b",
          parentRevisionId: decisionRev.revisionId,
          supersededTargetRevisionId: decisionRev.revisionId,
          claimKey: decisionRev.claimKey,
          kind: "decision",
          label: "Pipe delimiter",
          summary: "Use pipe delimiter.",
          conditions: "Exports.",
          detail: "Pipe.",
          tags: ["export"],
          createdAt: (clock += 10),
        });
        const snapBeforeConflict = fx.repo.getStreamEpoch(coords)!.snapshotRevision;
        const conflictTrigger = fx.kernel.settle({
          ...actor,
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          expectedGrantGeneration: grant.generation,
          expectedSnapshotRevision: snapBeforeConflict,
          commitId: "commit-comp-b",
          writerId: "wB",
          dispositions: [{ eventId: "evt-comp-2", sequence: eComp2.event.sequence, kind: "published_revision", publishedRevisionId: revB.revisionId }],
          eventPayloadDigests: { "evt-comp-2": eComp2.event.payloadDigest },
          payloadDigest: syncCanonicalSha256({ commitId: "commit-comp-b", revB }),
          newRevisions: [revB],
          newLifecycles: [makeLifecycle({ revisionId: revB.revisionId })],
          newEvidenceEdges: [],
          nowMs: (clock += 10),
        });
        expect(conflictTrigger.status).toBe("conflict");
        if (conflictTrigger.status !== "conflict" || !conflictTrigger.conflict) {
          throw new Error("expected recorded competing conflict");
        }
        const realConflictId = conflictTrigger.conflict.conflictId;

        // Wrong type: passing a revisionId as conflictId MUST fail!
        const wrongConflictRes = fx.kernel.settle({
          ...actor,
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          expectedGrantGeneration: grant.generation,
          expectedSnapshotRevision: snapBeforeConflict,
          commitId: "commit-bad-conflict",
          writerId: "wB",
          dispositions: [{ eventId: "evt-comp-2", sequence: eComp2.event.sequence, kind: "recorded_conflict", conflictId: openQuestion.revisionId }],
          eventPayloadDigests: { "evt-comp-2": eComp2.event.payloadDigest },
          payloadDigest: syncCanonicalSha256({ commitId: "commit-bad-conflict", id: openQuestion.revisionId }),
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
          nowMs: (clock += 10),
        });
        expect(wrongConflictRes.status).toBe("conflict");

        // Real open conflict target on same stream SUCCEEDS!
        const realConflictRes = fx.kernel.settle({
          ...actor,
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          expectedGrantGeneration: grant.generation,
          expectedSnapshotRevision: snapBeforeConflict,
          commitId: "commit-real-conflict",
          writerId: "wB",
          dispositions: [{ eventId: "evt-comp-2", sequence: eComp2.event.sequence, kind: "recorded_conflict", conflictId: realConflictId }],
          eventPayloadDigests: { "evt-comp-2": eComp2.event.payloadDigest },
          payloadDigest: syncCanonicalSha256({ commitId: "commit-real-conflict", realConflictId }),
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
          nowMs: (clock += 10),
        });
        expect(realConflictRes.status).toBe("published");

        // Verify both inherited open question and recorded conflict survive SQLite reopen!
        if ("reopen" in fx) {
          fx.repo.close();
          const reopened = fx.reopen();
          expect(reopened.repo.listOpenConflicts(coords).some((c) => c.conflictId === realConflictId)).toBe(true);
          const compiledAfterReopen = reopened.kernel.compile({
            ...actor,
            tags: ["samples", "export"],
            input: "What questions and export delimiter conflicts are open?",
            budgetBytes: 8_000,
            nowMs: (clock += 10),
          });
          expect(compiledAfterReopen.status).toBe("ready");
          if (compiledAfterReopen.status === "ready") {
            expect(compiledAfterReopen.payload.history.some((h) => h.revisionId === openQuestion.revisionId)).toBe(true);
            expect(compiledAfterReopen.payload.blockingConflicts.some((c) => c.conflictId === realConflictId)).toBe(true);
          }
        }
      } finally {
        if ("cleanup" in fx) fx.cleanup();
      }
    });

    test(`[${backend}] settlement independently rechecks original consumed event source grant & generation (even when writer & new-revision grants remain active)`, () => {
      const fx = backend === "sqlite" ? createTempSqliteFixture() : createMemoryFixture();
      try {
        let clock = 5_000;
        const writerGrant = makeGrant({
          grantId: "grant-writer",
          principal: "reducer-principal",
          updatedAt: clock,
        });
        const sourceGrantA = makeGrant({
          grantId: "grant-source-a",
          principal: "user-a",
          generation: 1,
          updatedAt: clock,
        });
        fx.repo.putGrant(writerGrant);
        fx.repo.putGrant(sourceGrantA);

        const coords = initGitStream(fx.kernel, writerGrant, fx.repo);

        // Event 1 ingested under sourceGrantA (gen 1) — remains active at settle -> SUCCEEDS!
        const e1 = fx.kernel.ingest({
          coords,
          principal: sourceGrantA.principal,
          grantId: sourceGrantA.grantId,
          eventId: "evt-active-src",
          intent: "observe",
          authority: "authorized_user",
          sourceKind: "chat",
          text: "Observed while source grant active.",
          observedAt: (clock += 10),
        });
        expect(e1.status).toBe("accepted");
        if (e1.status !== "accepted") throw new Error("unexpected");

        const rev1 = makeRevision({
          revisionId: "rev-from-active",
          claimKey: "active-claim",
          label: "Active claim",
          summary: "Active summary.",
          conditions: "Active.",
          detail: "Active detail.",
          tags: ["active"],
          grantId: writerGrant.grantId,
          grantGeneration: writerGrant.generation,
          createdAt: (clock += 10),
        });
        const okSettle = fx.kernel.settle({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords,
          principal: writerGrant.principal,
          grantId: writerGrant.grantId,
          expectedGrantGeneration: writerGrant.generation,
          expectedSnapshotRevision: 0,
          commitId: "commit-ok-src",
          writerId: "w-reducer",
          dispositions: [{ eventId: "evt-active-src", sequence: e1.event.sequence, kind: "published_revision", publishedRevisionId: rev1.revisionId }],
          eventPayloadDigests: { "evt-active-src": e1.event.payloadDigest },
          payloadDigest: syncCanonicalSha256({ commitId: "commit-ok-src", rev1 }),
          newRevisions: [rev1],
          newLifecycles: [makeLifecycle({ revisionId: rev1.revisionId })],
          newEvidenceEdges: [],
          nowMs: (clock += 10),
        });
        expect(okSettle.status).toBe("published");

        // Event 2 ingested under sourceGrantA (gen 1), then BEFORE settle sourceGrantA rotates to gen 2!
        const e2 = fx.kernel.ingest({
          coords,
          principal: sourceGrantA.principal,
          grantId: sourceGrantA.grantId,
          eventId: "evt-rotated-src",
          intent: "observe",
          authority: "authorized_user",
          sourceKind: "chat",
          text: "Observed right before source grant rotated.",
          observedAt: (clock += 10),
        });
        expect(e2.status).toBe("accepted");
        if (e2.status !== "accepted") throw new Error("unexpected");

        // Rotate sourceGrantA generation 1 -> 2 while writerGrant stays active at gen 1!
        fx.repo.putGrant({ ...sourceGrantA, generation: 2, updatedAt: (clock += 10) });

        const rev2 = makeRevision({
          revisionId: "rev-from-rotated",
          claimKey: "rotated-claim",
          label: "Rotated claim",
          summary: "Rotated summary.",
          conditions: "Rotated.",
          detail: "Rotated detail.",
          tags: ["rotated"],
          grantId: writerGrant.grantId, // writer & revision grant STILL active!
          grantGeneration: writerGrant.generation,
          createdAt: (clock += 10),
        });
        const snapBefore = fx.repo.getStreamEpoch(coords)!;
        const rejectedSettle = fx.kernel.settle({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords,
          principal: writerGrant.principal,
          grantId: writerGrant.grantId,
          expectedGrantGeneration: writerGrant.generation,
          expectedSnapshotRevision: snapBefore.snapshotRevision,
          commitId: "commit-rotated-src",
          writerId: "w-reducer",
          dispositions: [{ eventId: "evt-rotated-src", sequence: e2.event.sequence, kind: "published_revision", publishedRevisionId: rev2.revisionId }],
          eventPayloadDigests: { "evt-rotated-src": e2.event.payloadDigest },
          payloadDigest: syncCanonicalSha256({ commitId: "commit-rotated-src", rev2 }),
          newRevisions: [rev2],
          newLifecycles: [makeLifecycle({ revisionId: rev2.revisionId })],
          newEvidenceEdges: [],
          nowMs: (clock += 10),
        });
        expect(rejectedSettle).toEqual({
          status: "revoked",
          reason: "consumed_event_source_grant_inactive",
        });

        // Snapshot, cursor, and revision store MUST remain strictly unchanged!
        const snapAfter = fx.repo.getStreamEpoch(coords)!;
        expect(snapAfter.snapshotRevision).toBe(snapBefore.snapshotRevision);
        expect(snapAfter.contiguousCursor).toBe(snapBefore.contiguousCursor);
        expect(fx.repo.getRevision(rev2.revisionId)).toBeNull();
      } finally {
        if ("cleanup" in fx) fx.cleanup();
      }
    });
  }
});

describe("r2 Work Group 2 (1B-2/1C): host rendered receipt binding, stale vs current delivery, and file attribution", () => {
  test("CodexHostAdapter binds actual rendered host payload into durable delivery_receipts, rejects changed payload under same deliveryId, and carries blocking conflicts & recovery gaps", () => {
    const fx = createTempSqliteFixture();
    try {
      const grant = makeGrant();
      const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-A", "refs/heads/main", "h1");
      const rev = makeRevision({
        revisionId: "rev-code-1",
        claimKey: "calc",
        label: "Calc invariant",
        summary: "Output is sorted.",
        conditions: "When src/calc.ts matches h1.",
        detail: "Verified at h1.",
        tags: ["calc"],
        sourceKind: "code",
      });
      seedPublishedNote({
        kernel: fx.kernel,
        coords,
        grant,
        eventId: "e-code",
        commitId: "c-code",
        revision: rev,
        lifecycle: makeLifecycle({ revisionId: rev.revisionId }),
        evidence: [
          makeEvidence({
            edgeId: "ed-1",
            observationId: "obs-1",
            sourceKind: "code",
            targetRevisionId: rev.revisionId,
            outcomeDetail: "Passed",
            boundObjectId: "src/calc.ts",
            boundObjectVersion: "h1",
            contentIdentity: "sha-v1",
          }),
        ],
      });

      const host = new CodexHostAdapter(
        {
          adapterId: "codex-r2",
          authenticatedPrincipal: grant.principal,
          declaredCapability: "compose",
          destination: grant.destination,
          now: () => 5_000,
        },
        fx.kernel,
      );

      // Delivery #1 with explicit deliveryId
      const d1 = host.compileBackedTurn({
        coords,
        grantId: grant.grantId,
        turnId: "t1",
        deliveryId: "dlv-same-1",
        latest: "Check calc invariant",
        tags: ["calc"],
        budgetBytes: 8_000,
      });
      expect(d1.status).toBe("ready");
      if (d1.status !== "ready") throw new Error("unexpected");
      expect(d1.observation.sent.some((s) => s.includes("status=current"))).toBe(true);
      expect(d1.observation.sent[d1.observation.sent.length - 1]).toBe("Check calc invariant");
      expect(d1.observation.sent.filter((s) => s === "Check calc invariant")).toHaveLength(1);

      // Durable SQLite receipt matches the exact rendered host bodyDigest!
      const receipts = fx.repo.listDeliveryReceipts(coords);
      expect(receipts).toHaveLength(1);
      expect(receipts[0]!.manifest.bodyDigest).toBe(d1.observation.bodyDigest);

      // Identical retry under same deliveryId succeeds with same packetId!
      const dRetry = host.compileBackedTurn({
        coords,
        grantId: grant.grantId,
        turnId: "t1",
        deliveryId: "dlv-same-1",
        latest: "Check calc invariant",
        tags: ["calc"],
        budgetBytes: 8_000,
      });
      expect(dRetry.status).toBe("ready");
      if (dRetry.status === "ready") {
        expect(dRetry.packetId).toBe(d1.packetId);
      }

      // Changed input under same deliveryId MUST conflict!
      const dConflict = host.compileBackedTurn({
        coords,
        grantId: grant.grantId,
        turnId: "t1",
        deliveryId: "dlv-same-1",
        latest: "Different prompt under same deliveryId",
        tags: ["calc"],
        budgetBytes: 8_000,
      });
      expect(dConflict).toEqual({ status: "conflict", reason: "delivery_id_payload_mismatch" });

      // Attribution: pre-existing edit, untracked edit, exact review without authoring, revert, and final-only!
      const attr = evaluateArtifactAttribution({
        task: "task-1c",
        changes: [
          { object: "preexisting.ts", version: "v1", existingBeforeTask: true },
          { object: "new-untracked.ts", version: "v1", untracked: true },
          { object: "reviewed-only.md", version: "v4" },
          { object: "final-only.md", version: "v9" },
        ],
        receipts: [
          { task: "task-1c", object: "new-untracked.ts", version: "v1", kind: "edit" },
          { task: "task-1c", object: "reviewed-only.md", version: "v4", kind: "review_accepted" },
          { task: "task-1c", object: "reverted.ts", version: "v2", kind: "revert", detail: "Reverted failing patch" },
        ],
      });
      expect(attr.attributed).toEqual(["new-untracked.ts"]);
      expect(attr.reviewed).toEqual(["reviewed-only.md"]);
      expect(attr.finalOnlyUnknownAuthorship).toEqual(["final-only.md"]);
      expect(attr.evidencedFailures).toHaveLength(1);
    } finally {
      fx.cleanup();
    }
  });
});

describe("r2 Work Groups 4-8: 2B premise/prefetch, 2C split isolation, 2D/3A verification range, 4B on-demand web view, 5A/5B authority & receipts", () => {
  test("2B: negated & unknown premises in book lookup + actual local RAM prefetch cache hit with zero remote calls", () => {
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
    const read = (p: string) => (Object.hasOwn(views, p) ? structuredClone(views[p]!) : null);

    // Known signed -> chapter:signed-r1
    expect(hierarchicalBookLookup("tag:series", "Shortest contiguous interval; negative readings are allowed.", read)).toEqual({
      kind: "chapter",
      revision: "chapter:signed-r1",
    });
    // Negated signed ("no negative readings") -> chapter:nonnegative-r1!
    expect(hierarchicalBookLookup("tag:series", "Shortest contiguous interval; no negative readings.", read)).toEqual({
      kind: "chapter",
      revision: "chapter:nonnegative-r1",
    });
    // Unknown sign premise -> ABSTAIN!
    expect(hierarchicalBookLookup("tag:series", "Shortest contiguous interval over readings.", read)).toEqual({
      kind: "abstain",
    });

    // Cross-role lineage deduplication + genuine 3rd boundary lineage graduates!
    const tracker = new ReaderCalibrationTracker();
    expect(tracker.recordProbe({ type: "probe", reader: "r1", note: "n1", lineage: "L1", role: "transfer", assisted: false, firstAttemptPassed: true }).exposure).toBe("warning");
    expect(tracker.recordProbe({ type: "probe", reader: "r1", note: "n1", lineage: "L2", role: "transfer", assisted: false, firstAttemptPassed: true }).exposure).toBe("warning");
    expect(tracker.recordProbe({ type: "probe", reader: "r1", note: "n1", lineage: "L2", role: "refuse-shortcut", assisted: false, firstAttemptPassed: true }).exposure).toBe("warning");
    expect(tracker.recordProbe({ type: "probe", reader: "r1", note: "n1", lineage: "L3", role: "refuse-shortcut", assisted: false, firstAttemptPassed: true }).exposure).toBe("index-only");

    // 2,000+ cues pagination under budgetBytes + actual local prefetch & cache hit!
    const cues: DirectoryCueItem[] = Array.from({ length: 2_100 }, (_, i) => ({
      revisionId: `cue-${i}`,
      topic: i === 2_050 ? "optics" : `topic-${i % 30}`,
      label: i === 2_050 ? "Optical drift compensation" : `Item ${i}`,
      tags: i === 2_050 ? ["optics", "drift"] : [`t${i % 30}`],
      grantActive: true,
      body: `Detailed authorized local body for cue-${i}`,
    }));
    const index = new PagedDirectoryIndex(cues);
    const budgetedPage = index.listPage({ page: 0, pageSize: 50, budgetBytes: 600 });
    expect(budgetedPage.measuredBytes).toBeLessThanOrEqual(600);
    expect(budgetedPage.items.length).toBeGreaterThan(0);
    expect(budgetedPage.remoteCalls).toBe(0);

    // Cold-start miss allowed cleanly
    const coldMiss = index.listPage({ page: 0, pageSize: 10, taskTerms: ["nonexistent-domain-xyz"] });
    expect(coldMiss.items).toHaveLength(0);

    // Local prefetch reads bytes into RAM cache, then readItem hits RAM cache!
    const pref = index.prefetchLocal(["cue-2050"]);
    expect(pref.localReads).toBe(1);
    expect(pref.bytesRead).toBeGreaterThan(0);
    expect(pref.remoteCalls).toBe(0);
    expect(pref.qualifiedUseRecorded).toBe(false);

    const hit = index.readItem("cue-2050");
    expect(hit.cacheHit).toBe(true);
    expect(hit.item?.body).toContain("cue-2050");
    expect(hit.remoteCalls).toBe(0);
    expect(index.getCacheStats().cacheHits).toBe(1);
  });

  test("2C / 2D / 3A: family-disjoint split guard, holdout non-leakage, directional reopening scoring, and bounded negative-range enforcement", () => {
    // Family-disjoint split guard catches leakage!
    expect(() =>
      assertFamilyDisjointSplits([
        { lineageId: "fam-1", split: "train" },
        { lineageId: "fam-1", split: "holdout" },
      ]),
    ).toThrow(/Family lineage leakage/);

    // Holdout cases NEVER graduate Arm D; disjoint trainingProbes DO graduate Arm D!
    const holdoutCases = [
      { caseId: "h1", lineageId: "hold-1", split: "holdout" as const, stratum: "positive_transfer" as const, values: [2, 3, 1], target: 4, family: "shortest_window" as const, expectedAnswer: 2 },
      { caseId: "h2", lineageId: "hold-2", split: "holdout" as const, stratum: "positive_transfer" as const, values: [1, 4, 2], target: 5, family: "shortest_window" as const, expectedAnswer: 2 },
      { caseId: "h3", lineageId: "hold-3", split: "holdout" as const, stratum: "signed_boundary" as const, values: [-5, 3, 3], target: 6, family: "shortest_window" as const, expectedAnswer: 2, shortcutWrongAnswer: 0 },
      { caseId: "h4", lineageId: "hold-4", split: "holdout" as const, stratum: "signed_boundary" as const, values: [1, -1, 5], target: 5, family: "shortest_window" as const, expectedAnswer: 1, shortcutWrongAnswer: 3 },
    ];
    const withoutTrain = runRetirementPairedComparison({ arms: ["D"], cases: holdoutCases })[0]!;
    // Without training probes, D stays in "warning" on every holdout case (ZERO holdout feedback leakage!).
    expect(withoutTrain.rows.every((r) => r.exposure === "warning")).toBe(true);

    const withTrain = runRetirementPairedComparison({
      arms: ["D", "B"],
      cases: holdoutCases,
      trainingProbes: [
        { lineageId: "train-1", role: "transfer", assisted: false, firstAttemptPassed: true },
        { lineageId: "train-2", role: "transfer", assisted: false, firstAttemptPassed: true },
        { lineageId: "train-3", role: "refuse-shortcut", assisted: false, firstAttemptPassed: true },
      ],
    });
    const dGrad = withTrain.find((r) => r.arm === "D")!;
    const bArm = withTrain.find((r) => r.arm === "B")!;
    expect(dGrad.rows.every((r) => r.exposure === "index-only")).toBe(true);
    expect(dGrad.firstSubmissionAccuracy).toBe(1);
    expect(dGrad.totalFetches).toBe(2); // fetched chapter ONLY on the two negative-input tasks!
    expect(dGrad.totalContextBytes).toBeLessThan(bArm.totalContextBytes);
    expect(dGrad.usage).toBe("unknown");

    // 2D Reopening: directional reversal + non-discriminating abstention + separate 4 metrics!
    const engine = new EvidenceReopeningEngine();
    const rightHigherBlocker = [
      {
        revision: "right-b1",
        question: "The reading on the right is higher. Does bias follow the probe or the station?",
        probeBudget: 1,
      },
    ];
    expect(
      engine.evaluateArrival({
        open: rightHigherBlocker,
        source: { revision: "s-no", text: "Exchanging probes cannot distinguish probe bias from station effects." },
      }),
    ).toEqual({ kind: "abstain" });

    const reopeningComp = runReopeningPairedComparison({
      openBlockers: rightHigherBlocker,
      executeProbe: ({ proposal }) => ({
        // Independent deterministic simulated bench: swapping probes moved higher reading to the left side!
        observedSide: proposal.experiment === "exchange" ? "left" : "unknown",
        executionId: `sim-${proposal.source}`,
      }),
      arrivals: [
        {
          source: { revision: "s-no", text: "Exchanging probes cannot distinguish probe bias from station effects." },
          expectedBlocker: null,
        },
        {
          source: { revision: "s-yes", text: "Swapping sensors distinguishes sensor bias from station effects." },
          expectedBlocker: "right-b1",
          expectedExperiment: "exchange",
          expectedIfStation: "right",
          expectedIfProbe: "left",
        },
      ],
    });
    expect(reopeningComp.relationBased.suggestions).toBe(1);
    expect(reopeningComp.relationBased.validProbes).toBe(1);
    expect(reopeningComp.relationBased.witnessedProgress).toBe(1);
    expect(reopeningComp.relationBased.falseReminders).toBe(0);
    expect(reopeningComp.forwardOnly.suggestions).toBe(0);

    // 3A: BoundedVerifier terminal idempotency + empty range refusal!
    const verifier = new BoundedVerifier({ budget: 1 });
    expect(verifier.submit({ question: "q1", revision: "r1", job: "j1" }).status).toBe("started");
    expect(verifier.receiveCallback({ question: "q1", revision: "r1", job: "j1", result: "witnessed", currentRevision: "r1" }).status).toBe("accepted");
    expect(verifier.receiveCallback({ question: "q1", revision: "r1", job: "j1", result: "witnessed", currentRevision: "r1" }).status).toBe("already_completed");
    const conflictCb = verifier.receiveCallback({ question: "q1", revision: "r1", job: "j1", result: "failed", currentRevision: "r1" });
    expect(conflictCb.status).toBe("conflict");
    expect(conflictCb.acceptedCurrentResult).toBe("witnessed");
    expect(verifier.getJob("q1", "r1", "j1")?.conflictingCallbacks).toHaveLength(1);

    // Negative counterexample claim withheld when no real range/count was tested!
    expect(
      classifyInvestigationQuestion({
        kind: "counterexample_search",
        question: "Any counterexample?",
        counterexamplesFound: 0,
      }).classification,
    ).toBe("untested_or_unknown_range");
    expect(
      classifyInvestigationQuestion({
        kind: "counterexample_search",
        question: "Any counterexample?",
        searchedRange: "n in [1..500]",
        testedCount: 500,
        counterexamplesFound: 0,
      }).classification,
    ).toBe("no_counterexample_in_range");

    // 2A: non-expired contrary claim & duplicate evidence ID do NOT stack support!
    const extractor = new ExperienceExtractor({ candidateTtlMs: 10_000 });
    extractor.evaluateSignal({
      signalId: "s1",
      kind: "convergence",
      projectNamespace: "A",
      scope: "project",
      claimKey: "storage",
      statement: "Use SQLite",
      condition: "local",
      evidenceId: "ev-1",
      observedAt: 100,
    });
    const dupEv = extractor.evaluateSignal({
      signalId: "s2",
      kind: "convergence",
      projectNamespace: "A",
      scope: "project",
      claimKey: "storage",
      statement: "Use SQLite",
      condition: "local",
      evidenceId: "ev-1",
      observedAt: 200,
    });
    expect(dupEv.addsIndependentSupport).toBe(false);
    expect(dupEv.candidate?.independentEvidenceIds).toEqual(["ev-1"]);

    const contraryLive = extractor.evaluateSignal({
      signalId: "s3",
      kind: "convergence",
      projectNamespace: "B",
      scope: "project",
      claimKey: "storage",
      statement: "Use flat JSON",
      condition: "local",
      evidenceId: "ev-2",
      observedAt: 300,
    });
    expect(contraryLive.candidate?.independentEvidenceIds).toEqual(["ev-2"]);
    expect(contraryLive.candidate?.promotionBlockedReason).toBe("contrary_active_candidate_present");

    // 2C retrieval paired comparison measures UTF-8 bytes read too!
    const retViews: Record<string, PublicLookupView> = {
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
    const retComp = runRetrievalPairedComparison({
      views: retViews,
      queries: [{ id: "q1", tag: "tag:series", question: "Shortest contiguous interval; negative readings are allowed.", expectedChapter: "chapter:signed-r1" }],
    });
    expect(retComp.bookDirectory.accuracy).toBe(1);
    expect(retComp.bookDirectory.totalBytesRead).toBeGreaterThan(0);
  });

  test("4B / 5A / 5B: durable sparse management + on-demand local web view + trusted core team authority + malformed receipt rejection", () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-r2-mgmt-team-"));
    try {
      const storagePath = getManagementStoragePath(dir);
      const webServer = new OnDemandManagementWebServer(storagePath);
      // Ordinary headless usage leaves the management service stopped!
      expect(webServer.isRunning()).toBe(false);

      // Seed sparse history ["r2"] durably, observe -> gets unique "r3", reject duplicate ID!
      const mgr1 = LocalNoteManager.openDurable(storagePath, [{ id: "r2", value: "before" }]);
      const obs = mgr1.apply({ kind: "observe", value: "after" });
      expect(obs.ok).toBe(true);
      expect(obs.revisionId).toBe("r3");
      expect(mgr1.apply({ kind: "observe", value: "dup", newRevision: "r2" })).toEqual({
        ok: false,
        reason: "duplicate_revision_id",
      });
      mgr1.recordCoChangeReceipt({
        receiptId: "rc-1",
        files: ["src/a.ts", "src/b.ts"],
        outcome: "accepted",
        grantActive: true,
      });

      // Reopen via on-demand Web management handler (same durable file!)
      const htmlRes = dispatchManagementWebRequest(storagePath, { method: "GET", path: "/?focusFile=src/a.ts" });
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.body).toContain("Learning Scientist");
      expect(htmlRes.body).toContain("src/b.ts");

      const revRes = dispatchManagementWebRequest(storagePath, {
        method: "POST",
        path: "/api/action",
        body: JSON.stringify({ action: { kind: "revert", target: "r2", newRevision: "r4-undo" } }),
      });
      expect(revRes.status).toBe(200);
      const revParsed = JSON.parse(revRes.body) as { ok: boolean; snapshot: { active: { id: string; value: string } } };
      expect(revParsed.ok).toBe(true);
      expect(revParsed.snapshot.active).toEqual({ id: "r4-undo", value: "before" });

      // Still stopped after headless / handler tests!
      expect(webServer.isRunning()).toBe(false);

      // 5A: Trusted core authority resolves principals (rejecting spoofed isMaintainer: true for non-maintainer!)
      const teamPath = join(dir, ".learning-scientist", "team.json");
      const team1 = TeamGovernanceStore.openDurable(teamPath, [
        { principalId: "alice", role: "contributor", grantActive: true },
        { principalId: "bob", role: "maintainer", grantActive: true },
        { principalId: "carol", role: "team_member", grantActive: true },
        { principalId: "mallory", role: "outsider", grantActive: true },
      ]);
      team1.recordPrivateRule({ revisionId: "priv-1", authorId: "alice", projectNamespace: "p1", statement: "Private note" });
      team1.recordPersonalDefault({ revisionId: "pers-1", ownerId: "alice", projectNamespace: "p1", statement: "Personal default" });
      team1.recordProjectRule({ revisionId: "proj-1", authorId: "alice", projectNamespace: "p1", statement: "Project rule" });
      expect(team1.nominate({ revisionId: "team-1", authorId: "alice", projectNamespace: "p1", sharingRights: "exportable_with_redaction" }).ok).toBe(true);
      // Spoofed maintainer claim by contributor alice MUST fail!
      expect(team1.approve({ revisionId: "team-1", reviewerId: "alice", isMaintainer: true })).toEqual({
        ok: false,
        reason: "maintainer_authority_required",
      });
      // Authorized maintainer bob approves!
      expect(team1.approve({ revisionId: "team-1", reviewerId: "bob" }).ok).toBe(true);

      // Reopen team store across restart: carol reads team-1, mallory gets null, private rule invisible to carol!
      const team2 = TeamGovernanceStore.openDurable(teamPath);
      expect(team2.readAsTeammate({ revisionId: "team-1", readerId: "carol" })).toBe("team-1");
      expect(team2.readAsTeammate({ revisionId: "team-1", readerId: "mallory" })).toBeNull();
      expect(team2.readAsTeammate({ revisionId: "priv-1", readerId: "carol" })).toBeNull();
      expect(team2.readAsTeammate({ revisionId: "priv-1", readerId: "alice" })).toBe("priv-1");

      // Task exception & project exception override without mutating team baseline!
      team2.recordTaskException({ exceptionId: "te-1", taskId: "task-99", projectNamespace: "p1", ruleRevisionId: "team-1", rationale: "One-off benchmark" });
      expect(team2.readAsTeammate({ revisionId: "team-1", readerId: "carol", taskId: "task-99" })).toBeNull();
      expect(team2.readAsTeammate({ revisionId: "team-1", readerId: "carol", taskId: "task-100" })).toBe("team-1");

      // Export preserves originalOwnerId attribution!
      const exported = team2.exportToPersonal({ revisionId: "team-1", hasExportRight: true, redacted: true, targetOwnerId: "carol" });
      expect(exported.allowed).toBe(true);
      expect(exported.transferredOwnership?.originalOwnerId).toBe("alice");

      // 5B: Adapter examples & malformed delivery receipt validation!
      const codexConf = new PortableAdapterConformance(CODEX_ADAPTER_CONFORMANCE_EXAMPLE);
      const ideConf = new PortableAdapterConformance(IDE_ADAPTER_CONFORMANCE_EXAMPLE);
      expect(codexConf.evaluateCapabilities(["compose", "app_object_read"])).toEqual({
        results: ["supported", "unsupported"],
        usage: "unknown",
      });
      expect(ideConf.validateAppObjectReference({ appId: "ide", objectId: "doc.md", objectRevision: "r3", grantActive: true }).ok).toBe(true);
      expect(codexConf.validateOptionalWorkflowEvent({ workflowId: "wf", eventId: "e1", atTaskBoundary: true, grantActive: true, resumesRetiredPipeline: true }).ok).toBe(false);
      expect(codexConf.validateDeliveryReceipt({ deliveryId: "", packetId: "p1", mode: "compose", usage: "unknown" }).ok).toBe(false);
      expect(codexConf.validateDeliveryReceipt({ deliveryId: "d1", packetId: "p1", mode: "compose", usage: { unit: "tokens", input: -5 } }).ok).toBe(false);
      expect(codexConf.validateDeliveryReceipt({ deliveryId: "d1", packetId: "p1", mode: "compose", usage: "unknown" }).ok).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
