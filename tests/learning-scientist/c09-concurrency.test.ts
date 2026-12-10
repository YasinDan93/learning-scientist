import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type EventDisposition,
} from "../../src/learning-scientist/store/types.ts";
import {
  createTempSqliteFixture,
  initGitStream,
  makeEvidence,
  makeGrant,
  makeLifecycle,
  makeRevision,
  seedPublishedNote,
  type TempSqliteFixture,
} from "./helpers.ts";

describe("C09 / C03 / A05: atomic SQLite WAL CAS, idempotency, lock contention, competing replacements, revocation & monotonic revert", () => {
  const fixtures: TempSqliteFixture[] = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()!.cleanup();
  });

  test("idempotent retry on lost post-commit receipt returns original receipt; mutated payload with same ID yields conflict", () => {
    let clock = 20_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);

    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-main", "main", "commit-c09-1", clock);

    const ing = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-1",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Use order + line as key.",
      observedAt: (clock += 10),
    });
    expect(ing.status).toBe("accepted");
    if (ing.status !== "accepted") throw new Error("unexpected");

    const rev = makeRevision({
      revisionId: "rev-dedupe-1",
      claimKey: "dedupe-key",
      label: "Order + line dedupe",
      summary: "Group by order + line.",
      conditions: "Batch imports.",
      detail: "Prevents collapsing multiple lines per order.",
      tags: ["import"],
      createdAt: (clock += 10),
    });
    const lc = makeLifecycle({ revisionId: rev.revisionId, updatedAt: clock });
    const edge = makeEvidence({
      edgeId: "edge-1",
      observationId: "obs-1",
      targetRevisionId: rev.revisionId,
      outcomeDetail: "User stated grouping decision.",
      createdAt: clock,
    });
    const dispositions: EventDisposition[] = [
      { eventId: "evt-1", sequence: 1, kind: "published_revision", publishedRevisionId: rev.revisionId },
    ];
    const payloadDigest = syncCanonicalSha256({
      commitId: "commit-idemp-1",
      dispositions,
      newRevisions: [rev],
      newEvidenceEdges: [edge],
    });

    const first = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 0,
      commitId: "commit-idemp-1",
      writerId: "writer-A",
      payloadDigest,
      dispositions,
      eventPayloadDigests: { "evt-1": ing.event.payloadDigest },
      newRevisions: [rev],
      newLifecycles: [lc],
      newEvidenceEdges: [edge],
      nowMs: clock,
    });
    expect(first.status).toBe("published");
    if (first.status !== "published") throw new Error("unexpected");

    // Simulate lost post-commit receipt: exact same commitId + payloadDigest retried with stale expectedSnapshotRevision=0!
    const retrySame = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 0,
      commitId: "commit-idemp-1",
      writerId: "writer-A",
      payloadDigest,
      dispositions,
      eventPayloadDigests: { "evt-1": ing.event.payloadDigest },
      newRevisions: [rev],
      newLifecycles: [lc],
      newEvidenceEdges: [edge],
      nowMs: (clock += 10),
    });
    expect(retrySame.status).toBe("already_applied");
    if (retrySame.status !== "already_applied") throw new Error("unexpected");
    expect(retrySame.receipt.publishedSnapshotRevision).toBe(1);
    expect(retrySame.receipt.publishedCursor).toBe(1);
    expect(fx.repo.getEvidenceForRevision(rev.revisionId)).toHaveLength(1);

    // Same commitId with altered payload -> typed conflict, zero mutation!
    const retryTamperedCommit = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 1,
      commitId: "commit-idemp-1",
      writerId: "writer-A",
      payloadDigest: "sha256:tampered-different-digest",
      dispositions,
      eventPayloadDigests: { "evt-1": ing.event.payloadDigest },
      newRevisions: [rev],
      newLifecycles: [lc],
      newEvidenceEdges: [edge],
      nowMs: (clock += 10),
    });
    expect(retryTamperedCommit.status).toBe("conflict");
    if (retryTamperedCommit.status === "conflict") {
      expect(retryTamperedCommit.reason).toBe("idempotency_payload_mismatch");
    }

    // New commitId reusing already-committed eventId with a DIFFERENT event payload digest -> conflict (C03)!
    const retryTamperedEvent = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 1,
      commitId: "commit-new-tampered-event",
      writerId: "writer-A",
      payloadDigest: "sha256:another-commit-digest",
      dispositions,
      eventPayloadDigests: { "evt-1": "sha256:mutated-event-content" },
      newRevisions: [],
      newLifecycles: [],
      newEvidenceEdges: [],
      nowMs: (clock += 10),
    });
    expect(retryTamperedEvent.status).toBe("conflict");
    if (retryTamperedEvent.status === "conflict") {
      expect(retryTamperedEvent.reason).toBe("event_id_payload_mismatch");
    }
  });

  test("out-of-order event arrival never skips a sequence hole (C03)", () => {
    let clock = 21_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-main", "main", "commit-c03", clock);

    // Deliver sequence 2 BEFORE sequence 1!
    const e2 = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-seq-2",
      sequence: 2,
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Untested batch conjecture.",
    });
    expect(e2.status).toBe("accepted");
    if (e2.status !== "accepted") throw new Error("unexpected");

    const skipAttempt = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 0,
      commitId: "commit-skip-hole",
      writerId: "writer-1",
      payloadDigest: syncCanonicalSha256({ seq: 2 }),
      dispositions: [{ eventId: "evt-seq-2", sequence: 2, kind: "absorbed_transient" }],
      eventPayloadDigests: { "evt-seq-2": e2.event.payloadDigest },
      newRevisions: [],
      newLifecycles: [],
      newEvidenceEdges: [],
      nowMs: (clock += 10),
    });
    expect(skipAttempt.status).toBe("conflict");
    if (skipAttempt.status === "conflict") {
      expect(skipAttempt.reason).toBe("non_contiguous_prefix");
    }
    expect(fx.repo.getStreamEpoch(coords)?.contiguousCursor).toBe(0);

    // Now seq 1 arrives -> both 1 and 2 settle contiguously!
    const e1 = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-seq-1",
      sequence: 1,
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Base decision.",
    });
    expect(e1.status).toBe("accepted");
    if (e1.status !== "accepted") throw new Error("unexpected");

    const contiguous = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 0,
      commitId: "commit-1-2",
      writerId: "writer-1",
      payloadDigest: syncCanonicalSha256({ seq: [1, 2] }),
      dispositions: [
        { eventId: "evt-seq-1", sequence: 1, kind: "absorbed_transient" },
        { eventId: "evt-seq-2", sequence: 2, kind: "absorbed_transient" },
      ],
      eventPayloadDigests: {
        "evt-seq-1": e1.event.payloadDigest,
        "evt-seq-2": e2.event.payloadDigest,
      },
      newRevisions: [],
      newLifecycles: [],
      newEvidenceEdges: [],
      nowMs: (clock += 10),
    });
    expect(contiguous.status).toBe("published");
    expect(fx.repo.getStreamEpoch(coords)?.contiguousCursor).toBe(2);
  });

  test("concurrent independent writers resolve via bounded CAS retry; competing replacements preserve both proposals and escalate only when blocking", () => {
    let clock = 22_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-main", "main", "commit-c09-2", clock);

    // Seed base revision rev-base-0 at snapshotRevision 1, cursor 1.
    const baseRev = makeRevision({
      revisionId: "rev-base-0",
      claimKey: "group-strategy",
      label: "Group by order",
      summary: "Group by order.",
      conditions: "Default import.",
      detail: "Initial rule.",
      tags: ["import"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-base",
      commitId: "commit-base",
      revision: baseRev,
      lifecycle: makeLifecycle({ revisionId: baseRev.revisionId }),
      nowMs: clock,
    });

    // Ingest two independent observations at seq 2 and seq 3.
    const obsA = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-indep-2",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Independent logging rule.",
    });
    const obsB = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-indep-3",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Independent retry policy.",
    });
    expect(obsA.status).toBe("accepted");
    expect(obsB.status).toBe("accepted");
    if (obsA.status !== "accepted" || obsB.status !== "accepted") throw new Error("unexpected");

    // Writer 2 starts from stale snapshotRevision 1 while Writer 1 commits seq 2 first inside attempt 0!
    let writer1Committed = false;
    const writer2Result = fx.kernel.settleWithRetry({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      maxRetries: 3,
      buildProposal: (stream, attempt) => {
        if (attempt === 0 && !writer1Committed) {
          writer1Committed = true;
          // Interleave Writer 1 committing seq 2 before Writer 2's first attempt commits!
          const revA = makeRevision({
            revisionId: "rev-log-1",
            claimKey: "logging-format",
            label: "Structured logs",
            summary: "Emit JSON logs.",
            conditions: "CLI runs.",
            detail: "Machine readable.",
            tags: ["ops"],
            createdAt: (clock += 10),
          });
          const dispA: EventDisposition[] = [
            { eventId: "evt-indep-2", sequence: 2, kind: "published_revision", publishedRevisionId: revA.revisionId },
          ];
          const w1 = fx.kernel.settle({
            schemaVersion: PROTOCOL_SCHEMA_VERSION,
            coords,
            principal: grant.principal,
            grantId: grant.grantId,
            expectedGrantGeneration: grant.generation,
            expectedSnapshotRevision: stream.snapshotRevision, // 1
            commitId: "commit-w1",
            writerId: "writer-1",
            payloadDigest: syncCanonicalSha256({ commitId: "commit-w1", dispA }),
            dispositions: dispA,
            eventPayloadDigests: { "evt-indep-2": obsA.event.payloadDigest },
            newRevisions: [revA],
            newLifecycles: [makeLifecycle({ revisionId: revA.revisionId })],
            newEvidenceEdges: [],
            nowMs: clock,
          });
          expect(w1.status).toBe("published");
        }

        // Writer 2 proposes for the next uncovered independent event (seq 3 on retry!).
        const nextSeq = stream.contiguousCursor + 1;
        const revB = makeRevision({
          revisionId: `rev-retry-policy-${attempt}`,
          claimKey: "retry-policy",
          label: "Bounded retries",
          summary: "Cap retries at 3.",
          conditions: "Transient IO.",
          detail: "Avoid infinite loops.",
          tags: ["ops"],
          createdAt: (clock += 10),
        });
        return {
          commitId: `commit-w2-attempt-${attempt}`,
          writerId: "writer-2",
          dispositions: [
            {
              eventId: nextSeq === 2 ? "evt-indep-2" : "evt-indep-3",
              sequence: nextSeq,
              kind: "published_revision",
              publishedRevisionId: revB.revisionId,
            },
          ],
          eventPayloadDigests: {
            "evt-indep-2": obsA.event.payloadDigest,
            "evt-indep-3": obsB.event.payloadDigest,
          },
          newRevisions: [revB],
          newLifecycles: [makeLifecycle({ revisionId: revB.revisionId })],
          newEvidenceEdges: [],
        };
      },
    });

    expect(writer2Result.status).toBe("published");
    expect(writer2Result.attempts).toBe(2);
    expect(fx.repo.getStreamEpoch(coords)?.contiguousCursor).toBe(3);

    // --- Now test TWO writers replacing the SAME base claim (rev-base-0) with conflicting decisions ---
    const rep1 = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-comp-4",
      intent: "replace",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Group by order + line.",
      scopedClaimKey: { scope: "project", claimKey: "group-strategy" },
      baseRevisionId: "rev-base-0",
    });
    const rep2 = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-comp-5",
      intent: "replace",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Group by customer + date.",
      scopedClaimKey: { scope: "project", claimKey: "group-strategy" },
      baseRevisionId: "rev-base-0",
    });
    expect(rep1.status).toBe("accepted");
    expect(rep2.status).toBe("accepted");
    if (rep1.status !== "accepted" || rep2.status !== "accepted") throw new Error("unexpected");

    const baseSnapRev = fx.repo.getStreamEpoch(coords)!.snapshotRevision;

    const revDecisionA = makeRevision({
      revisionId: "rev-group-A",
      parentRevisionId: "rev-base-0",
      supersededTargetRevisionId: "rev-base-0",
      claimKey: "group-strategy",
      label: "Group by order + line",
      summary: "Group by order + line.",
      conditions: "Batch imports.",
      detail: "Writer A decision.",
      tags: ["import"],
      author: "writer-A",
      createdAt: (clock += 10),
    });
    const commitA = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: baseSnapRev,
      commitId: "commit-replace-A",
      writerId: "writer-A",
      payloadDigest: syncCanonicalSha256({ revDecisionA }),
      dispositions: [{ eventId: "evt-comp-4", sequence: 4, kind: "published_revision", publishedRevisionId: revDecisionA.revisionId }],
      eventPayloadDigests: { "evt-comp-4": rep1.event.payloadDigest },
      newRevisions: [revDecisionA],
      newLifecycles: [makeLifecycle({ revisionId: revDecisionA.revisionId })],
      newEvidenceEdges: [],
      nowMs: clock,
    });
    expect(commitA.status).toBe("published");

    // Writer B attempts to replace the SAME base revision rev-base-0 with a contradicting decision!
    const revDecisionB = makeRevision({
      revisionId: "rev-group-B",
      parentRevisionId: "rev-base-0",
      supersededTargetRevisionId: "rev-base-0",
      claimKey: "group-strategy",
      label: "Group by customer + date",
      summary: "Group by customer + date.",
      conditions: "Batch imports.",
      detail: "Writer B decision.",
      tags: ["import"],
      author: "writer-B",
      createdAt: (clock += 10),
    });
    const commitB = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: baseSnapRev, // Stale base shared with Writer A!
      commitId: "commit-replace-B",
      writerId: "writer-B",
      payloadDigest: syncCanonicalSha256({ revDecisionB }),
      dispositions: [{ eventId: "evt-comp-5", sequence: 5, kind: "published_revision", publishedRevisionId: revDecisionB.revisionId }],
      eventPayloadDigests: { "evt-comp-5": rep2.event.payloadDigest },
      newRevisions: [revDecisionB],
      newLifecycles: [makeLifecycle({ revisionId: revDecisionB.revisionId })],
      newEvidenceEdges: [],
      nowMs: clock,
    });
    expect(commitB.status).toBe("conflict");
    if (commitB.status !== "conflict") throw new Error("unexpected");
    expect(commitB.reason).toBe("competing_replacement");
    expect(commitB.conflict?.proposals).toHaveLength(2);
    expect(commitB.conflict?.proposals.map((p) => p.proposedRevision.revisionId)).toEqual([
      "rev-group-A",
      "rev-group-B",
    ]);

    // Unrelated turn (tags: ["ops"]) does NOT get interrupted by the import conflict!
    const unrelatedCompile = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Check log formatting.",
      tags: ["ops"],
      budgetBytes: 8_000,
    });
    expect(unrelatedCompile.status).toBe("ready");
    if (unrelatedCompile.status !== "ready") throw new Error("unexpected");
    expect(unrelatedCompile.payload.blockingConflicts).toEqual([]);

    // Related turn (tags: ["import"]) DOES escalate the conflict with both preserved proposals!
    const blockingCompile = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "How should we group the batch import?",
      tags: ["import"],
      budgetBytes: 8_000,
    });
    expect(blockingCompile.status).toBe("ready");
    if (blockingCompile.status !== "ready") throw new Error("unexpected");
    expect(blockingCompile.payload.blockingConflicts).toHaveLength(1);
    expect(blockingCompile.payload.blockingConflicts[0]?.proposals).toHaveLength(2);
  });

  test("revocation between failed CAS and retry halts with zero publication/disclosure; retry exhaustion preserves pending", () => {
    let clock = 23_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-main", "main", "commit-c09-3", clock);

    // Seed a durable note whose monotonic revertNote commits legitimately advance snapshotRevision
    // without touching evt-rev-1's claimed sequence slot (respecting P1-R2-2 strict event identity).
    let activeSeedRevId = "rev-retry-seed-0";
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-retry-seed-0",
      commitId: "commit-retry-seed-0",
      revision: makeRevision({
        revisionId: activeSeedRevId,
        claimKey: "retry-interleave-key",
        label: "Seed note",
        summary: "Seed note for snapshot advancement.",
        conditions: "Test.",
        detail: "Detail.",
        tags: ["retry"],
        createdAt: (clock += 10),
      }),
      lifecycle: makeLifecycle({ revisionId: activeSeedRevId }),
      nowMs: clock,
    });

    const ing = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-rev-1",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Observation before revocation.",
    });
    expect(ing.status).toBe("accepted");
    if (ing.status !== "accepted") throw new Error("unexpected");

    const advanceSnapshotLegitimately = (tag: string) => {
      const nextRevId = `rev-interleave-${tag}`;
      const revRes = fx.kernel.revertNote({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        targetRevisionId: activeSeedRevId,
        replacementRevision: makeRevision({
          revisionId: nextRevId,
          parentRevisionId: activeSeedRevId,
          supersededTargetRevisionId: activeSeedRevId,
          claimKey: "retry-interleave-key",
          label: `Interleaved ${tag}`,
          summary: `Snapshot advance ${tag}.`,
          conditions: "Test.",
          detail: "Detail.",
          tags: ["retry"],
          createdAt: (clock += 10),
        }),
        replacementLifecycle: makeLifecycle({ revisionId: nextRevId, updatedAt: clock }),
        commitId: `commit-interleave-${tag}`,
        nowMs: clock,
      });
      expect(revRes.status).toBe("reverted");
      activeSeedRevId = nextRevId;
    };

    // First test retry exhaustion while leaving pending intact:
    // Interleave a legitimate snapshot advancement on every attempt so CAS fails until budget is exhausted!
    const exhausted = fx.kernel.settleWithRetry({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      maxRetries: 2,
      buildProposal: (_stream, attempt) => {
        advanceSnapshotLegitimately(`exhaust-${attempt}`);
        return {
          commitId: `retry-attempt-${attempt}`,
          writerId: "retry-writer",
          dispositions: [{ eventId: "evt-rev-1", sequence: ing.event.sequence, kind: "absorbed_transient" }],
          eventPayloadDigests: { "evt-rev-1": ing.event.payloadDigest },
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
        };
      },
    });
    expect(exhausted.status).toBe("conflict");
    if (exhausted.status === "conflict") {
      expect(exhausted.reason).toBe("retry_budget_exhausted");
      expect(exhausted.attempts).toBe(3);
    }
    // Pending work was NOT dropped by failed retries!
    expect(fx.kernel.pendingBuffer.list(coords)).toHaveLength(1);

    // Now test revocation BETWEEN failed CAS (attempt 0) and retry (attempt 1)!
    let revokedDuringRetry = false;
    const revResult = fx.kernel.settleWithRetry({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      maxRetries: 3,
      buildProposal: (_stream, attempt) => {
        if (attempt === 0) {
          // Force CAS conflict on attempt 0, then revoke grant before attempt 1!
          advanceSnapshotLegitimately("pre-revoke");
          fx.kernel.revokeGrant(grant.grantId, (clock += 10));
          revokedDuringRetry = true;
        }
        return {
          commitId: `post-revoke-attempt-${attempt}`,
          writerId: "late-writer",
          dispositions: [{ eventId: "evt-rev-1", sequence: ing.event.sequence, kind: "absorbed_transient" }],
          eventPayloadDigests: { "evt-rev-1": ing.event.payloadDigest },
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
        };
      },
    });

    expect(revokedDuringRetry).toBe(true);
    expect(revResult.status).toBe("revoked");
    // Negative control check: a broken writer that ignores revocation would have published commit "post-revoke-attempt-0" or "-1"!
    expect(fx.repo.getCommitReceipt(coords, "post-revoke-attempt-0")).toBeNull();
    expect(fx.repo.getCommitReceipt(coords, "post-revoke-attempt-1")).toBeNull();
    // Subsequent compile under revoked grant yields revoked with zero disclosure!
    const afterRevokeCompile = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Read anything?",
      tags: ["import"],
      budgetBytes: 8_000,
    });
    expect(afterRevokeCompile.status).toBe("revoked");
  });

  test("real dual-connection SQLite WAL lock contention exercises bounded busy retries and post-contention commit", () => {
    let clock = 24_000;
    let busyRetriesObserved = 0;
    let lockConn: Database | null = null;

    const fx = createTempSqliteFixture({
      busyTimeoutMs: 5,
      maxBusyRetries: 3,
      retryBackoffMs: 5,
      onBusyRetry: (attempt) => {
        busyRetriesObserved = attempt;
        // On retry attempt 2, release the external SQLite write lock so the transaction succeeds after contention!
        if (attempt === 2 && lockConn && lockConn.inTransaction) {
          lockConn.exec("COMMIT;");
        }
      },
      now: () => (clock += 10),
    });
    fixtures.push(fx);

    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-main", "main", "commit-wal-lock", clock);

    const ing = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-wal-1",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Survives real SQLITE_BUSY contention.",
    });
    expect(ing.status).toBe("accepted");
    if (ing.status !== "accepted") throw new Error("unexpected");

    // Hold a REAL write lock via a second SQLite connection on the exact same WAL database file!
    lockConn = new Database(fx.dbPath);
    try {
      lockConn.exec("BEGIN IMMEDIATE;");

      const settled = fx.kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 0,
        commitId: "commit-after-busy",
        writerId: "writer-busy",
        payloadDigest: syncCanonicalSha256({ id: "commit-after-busy" }),
        dispositions: [{ eventId: "evt-wal-1", sequence: 1, kind: "absorbed_transient" }],
        eventPayloadDigests: { "evt-wal-1": ing.event.payloadDigest },
        newRevisions: [],
        newLifecycles: [],
        newEvidenceEdges: [],
        nowMs: (clock += 10),
      });

      expect(busyRetriesObserved).toBeGreaterThanOrEqual(2);
      expect(settled.status).toBe("published");
      expect(fx.repo.getStreamEpoch(coords)?.contiguousCursor).toBe(1);

      // Now hold the lock continuously across ALL retries -> verify explicit busy_exhausted!
      const ing2 = fx.kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-wal-2",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Must remain in pending if SQLite lock never releases.",
      });
      expect(ing2.status).toBe("accepted");
      if (ing2.status !== "accepted") throw new Error("unexpected");

      // Prevent hook from releasing lock this time:
      const persistentLock = lockConn;
      lockConn = null;
      persistentLock.exec("BEGIN IMMEDIATE;");
      try {
        const blocked = fx.kernel.settle({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords,
          principal: grant.principal,
          grantId: grant.grantId,
          expectedGrantGeneration: grant.generation,
          expectedSnapshotRevision: 1,
          commitId: "commit-busy-exhaust",
          writerId: "writer-busy",
          payloadDigest: syncCanonicalSha256({ id: "commit-busy-exhaust" }),
          dispositions: [{ eventId: "evt-wal-2", sequence: 2, kind: "absorbed_transient" }],
          eventPayloadDigests: { "evt-wal-2": ing2.event.payloadDigest },
          newRevisions: [],
          newLifecycles: [],
          newEvidenceEdges: [],
          nowMs: (clock += 10),
        });
        expect(blocked.status).toBe("conflict");
        if (blocked.status === "conflict") {
          expect(blocked.reason).toBe("busy_exhausted");
        }
        // Pending event was NOT dropped when SQLite lock retries exhausted!
        expect(fx.kernel.pendingBuffer.list(coords).map((e) => e.eventId)).toEqual(["evt-wal-2"]);
      } finally {
        if (persistentLock.inTransaction) persistentLock.exec("ROLLBACK;");
        persistentLock.close();
      }
    } finally {
      if (lockConn) {
        if (lockConn.inTransaction) lockConn.exec("ROLLBACK;");
        lockConn.close();
      }
    }
  });

  test("reverting a note publishes a new immutable revision, bumps cacheGeneration, and keeps stream cursor monotonic (A05 + C09)", () => {
    let clock = 25_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-main", "main", "commit-a05", clock);

    const rev1 = makeRevision({
      revisionId: "rev-orig-1",
      claimKey: "cache-policy",
      label: "Aggressive caching",
      summary: "Cache everything indefinitely.",
      conditions: "Prototype.",
      detail: "Caused stale reads.",
      tags: ["cache"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-1",
      commitId: "commit-1",
      revision: rev1,
      lifecycle: makeLifecycle({ revisionId: rev1.revisionId }),
      nowMs: clock,
    });
    const beforeCacheGen = fx.repo.getCacheGeneration(grant.projectNamespace);
    const cursorBeforeRevert = fx.repo.getStreamEpoch(coords)!.contiguousCursor;
    expect(cursorBeforeRevert).toBe(1);

    const revertedRev = makeRevision({
      revisionId: "rev-reverted-2",
      parentRevisionId: rev1.revisionId,
      supersededTargetRevisionId: rev1.revisionId,
      claimKey: "cache-policy",
      label: "Generation-bound caching",
      summary: "Evict derived caches synchronously on revocation.",
      conditions: "Production.",
      detail: "Reverted aggressive indefinite caching.",
      tags: ["cache"],
      createdAt: (clock += 10),
    });

    const reverted = fx.kernel.revertNote({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      targetRevisionId: rev1.revisionId,
      replacementRevision: revertedRev,
      replacementLifecycle: makeLifecycle({ revisionId: revertedRev.revisionId }),
      commitId: "commit-revert-1",
      nowMs: clock,
    });
    expect(reverted.status).toBe("reverted");
    if (reverted.status !== "reverted") throw new Error("unexpected");
    expect(reverted.cacheGeneration).toBeGreaterThan(beforeCacheGen);
    // Monotonic cursor invariant: cursor NEVER decrements on revert!
    expect(reverted.snapshot.contiguousCursor).toBe(cursorBeforeRevert);
    expect(reverted.snapshot.snapshotRevision).toBe(2);

    // Original revision remains immutable & inspectable in history, while lifecycle marks it invalidated.
    expect(fx.repo.getRevision(rev1.revisionId)?.effectiveContent.summary).toBe(
      "Cache everything indefinitely.",
    );
    expect(fx.repo.getLifecycle(rev1.revisionId)?.retentionState).toBe("invalidated");

    // Active compile serves ONLY the reverted revision.
    const compiled = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "What is our cache policy?",
      tags: ["cache"],
      budgetBytes: 8_000,
    });
    expect(compiled.status).toBe("ready");
    if (compiled.status !== "ready") throw new Error("unexpected");
    expect(compiled.payload.history.map((h) => h.revisionId)).toEqual([revertedRev.revisionId]);
  });
});
