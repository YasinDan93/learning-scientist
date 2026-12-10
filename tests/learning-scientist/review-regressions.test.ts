import { Database } from "bun:sqlite";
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
  makeEvidence,
  makeGrant,
  makeLifecycle,
  makeRevision,
  seedPublishedNote,
  type TempSqliteFixture,
} from "./helpers.ts";

describe("Codex 1B-1 review P1 counterexamples & adversarial regressions", () => {
  const fixtures: TempSqliteFixture[] = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()!.cleanup();
  });

  test("P1-1: two real SQLite connections allocate strictly distinct sequences; write-lock failure leaves RAM & disk clean so retry persists", () => {
    let clock = 70_000;
    const fx = createTempSqliteFixture({
      busyTimeoutMs: 5,
      maxBusyRetries: 2,
      retryBackoffMs: 5,
      now: () => (clock += 10),
    });
    fixtures.push(fx);

    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-dual", "refs/heads/main", "commit-p1-1", clock);

    // Open a SECOND real SQLite connection + ScientistKernel pointing at the exact same WAL file!
    const conn2 = fx.reopen({
      busyTimeoutMs: 5,
      maxBusyRetries: 2,
      retryBackoffMs: 5,
      now: () => (clock += 10),
    });

    // Interleaved ingest across two distinct connections -> MUST yield strictly distinct sequences 1 and 2!
    const r1 = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-conn-1",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Event from connection 1.",
    });
    const r2 = conn2.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-conn-2",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Event from connection 2.",
    });
    expect(r1.status).toBe("accepted");
    expect(r2.status).toBe("accepted");
    if (r1.status !== "accepted" || r2.status !== "accepted") throw new Error("unexpected");
    expect(r1.event.sequence).toBe(1);
    expect(r2.event.sequence).toBe(2);
    expect(fx.repo.getStreamEpoch(coords)?.lastIngestedSeq).toBe(2);

    // Now hold a REAL write lock from a third connection while ingesting event 3!
    const locker = new Database(fx.dbPath);
    try {
      locker.exec("BEGIN IMMEDIATE;");
      const blocked = fx.kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-locked-3",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Must NOT leak into RAM when SQLite write lock fails.",
      });
      expect(blocked.status).toBe("conflict");
      if (blocked.status === "conflict") {
        expect(blocked.reason).toBe("busy_exhausted");
      }
      // Critical P1-1 assertion: failed durable ingest MUST NOT enter RAM buffer or bump disk watermark!
      expect(fx.kernel.pendingBuffer.list(coords).map((e) => e.eventId)).not.toContain("evt-locked-3");
      expect(fx.repo.getStreamEpoch(coords)?.lastIngestedSeq).toBe(2);

      // Release write lock -> retrying exact same event MUST succeed as accepted (NOT false duplicate!) and persist seq 3!
      locker.exec("COMMIT;");

      const retried = fx.kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-locked-3",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Must NOT leak into RAM when SQLite write lock fails.",
      });
      expect(retried.status).toBe("accepted");
      if (retried.status !== "accepted") throw new Error("unexpected");
      expect(retried.event.sequence).toBe(3);
      expect(fx.repo.getStreamEpoch(coords)?.lastIngestedSeq).toBe(3);
    } finally {
      if (locker.inTransaction) locker.exec("ROLLBACK;");
      locker.close();
    }
  });

  test("P1-2: already-settled re-ingest & repeated revertNote retries are strictly idempotent and identical on SQLite and Memory", () => {
    const runIdempotencyCheck = (backend: "memory" | "sqlite") => {
      let clock = 71_000;
      const now = () => (clock += 10);
      const mem = backend === "memory" ? createMemoryFixture(now) : null;
      const sql = backend === "sqlite" ? createTempSqliteFixture({ now }) : null;
      if (sql) fixtures.push(sql);

      const repo = mem ? mem.repo : sql!.repo;
      const kernel = mem ? mem.kernel : sql!.kernel;
      const grant = makeGrant({ updatedAt: clock });
      const coords = initGitStream(kernel, grant, repo, "wt-idemp", "refs/heads/main", "c-idemp", clock);

      const rev1 = makeRevision({
        revisionId: "rev-idemp-1",
        claimKey: "idemp-rule",
        label: "Initial rule",
        summary: "Initial summary.",
        conditions: "Default.",
        detail: "Detail 1.",
        tags: ["idemp"],
        createdAt: (clock += 10),
      });
      seedPublishedNote({
        kernel,
        coords,
        grant,
        eventId: "evt-settled-1",
        commitId: "commit-settled-1",
        revision: rev1,
        lifecycle: makeLifecycle({ revisionId: rev1.revisionId }),
        text: "Initial summary.",
        nowMs: clock,
      });

      // 1) Re-ingest already-settled event with identical payload -> duplicate (alreadyCommitted=true), NO new sequence!
      const reingestSame = kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-settled-1",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Initial summary.",
        observedAt: (clock += 10),
      });
      expect(reingestSame.status).toBe("duplicate");
      if (reingestSame.status === "duplicate") {
        expect(reingestSame.alreadyCommitted).toBe(true);
        expect(reingestSame.event.sequence).toBe(1);
      }
      expect(repo.getStreamEpoch(coords)?.lastIngestedSeq).toBe(1);
      expect(kernel.pendingBuffer.list(coords)).toEqual([]);

      // 2) Re-ingest already-settled event with DIFFERENT payload -> typed conflict!
      const reingestMutated = kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-settled-1",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Mutated content for old event ID!",
        observedAt: (clock += 10),
      });
      expect(reingestMutated.status).toBe("conflict");

      // 3) Revert note, then retry the EXACT SAME revertNote (lost receipt!) -> already_applied with NO duplicate snapshot bump!
      const rev2 = makeRevision({
        revisionId: "rev-idemp-2",
        parentRevisionId: rev1.revisionId,
        supersededTargetRevisionId: rev1.revisionId,
        claimKey: "idemp-rule",
        label: "Reverted rule",
        summary: "Reverted summary.",
        conditions: "Default.",
        detail: "Detail 2.",
        tags: ["idemp"],
        createdAt: (clock += 10),
      });
      const lc2 = makeLifecycle({ revisionId: rev2.revisionId, updatedAt: clock });

      const revert1 = kernel.revertNote({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        targetRevisionId: rev1.revisionId,
        replacementRevision: rev2,
        replacementLifecycle: lc2,
        commitId: "commit-revert-idemp",
        nowMs: clock,
      });
      expect(revert1.status).toBe("reverted");

      const revertRetrySame = kernel.revertNote({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        targetRevisionId: rev1.revisionId,
        replacementRevision: rev2,
        replacementLifecycle: lc2,
        commitId: "commit-revert-idemp",
        nowMs: (clock += 10),
      });
      expect(revertRetrySame.status).toBe("already_applied");

      // Same revert commitId with changed payload -> typed conflict!
      const revertRetryTampered = kernel.revertNote({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        targetRevisionId: rev1.revisionId,
        replacementRevision: { ...rev2, effectiveContent: { ...rev2.effectiveContent, summary: "TAMPERED" } },
        replacementLifecycle: lc2,
        commitId: "commit-revert-idemp",
        nowMs: (clock += 10),
      });
      expect(revertRetryTampered.status).toBe("conflict");

      return {
        reingestSameStatus: reingestSame.status,
        reingestMutatedStatus: reingestMutated.status,
        revert1Status: revert1.status,
        revertRetrySameStatus: revertRetrySame.status,
        revertRetryTamperedStatus: revertRetryTampered.status,
        snapshotRevision: repo.getStreamEpoch(coords)?.snapshotRevision,
        cursor: repo.getStreamEpoch(coords)?.contiguousCursor,
      };
    };

    const sqlResult = runIdempotencyCheck("sqlite");
    const memResult = runIdempotencyCheck("memory");
    expect(sqlResult).toEqual(memResult);
    expect(sqlResult.snapshotRevision).toBe(2);
    expect(sqlResult.cursor).toBe(1);
  });

  test("P1-3: restart with un-replayed targeted correction keeps old decision masked & reports pending_replay_recovery; normal endTurn causes zero false crash gaps", () => {
    let clock = 72_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-rec", "refs/heads/main", "c-rec", clock);

    const oldRev = makeRevision({
      revisionId: "rev-old-grouping",
      claimKey: "import-grouping",
      label: "Group by order",
      summary: "Group by order only.",
      conditions: "Legacy.",
      detail: "Old rule.",
      tags: ["import"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-seed-old",
      commitId: "commit-seed-old",
      revision: oldRev,
      lifecycle: makeLifecycle({ revisionId: oldRev.revisionId }),
      nowMs: clock,
    });

    // 1) Normal turn_exception followed by clean endTurn MUST NOT create a fake crash gap, and cursor can advance!
    expect(
      fx.kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-turn-exc",
        intent: "turn_exception",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Skip grouping only for turn-1.",
        scopedClaimKey: { scope: "project", claimKey: "import-grouping" },
        turnId: "turn-1",
      }).status,
    ).toBe("accepted");
    fx.kernel.endTurn(coords, "turn-1");

    const afterCleanTurn = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      turnId: "turn-2",
      input: "Normal next turn.",
      tags: ["import"],
      budgetBytes: 8_000,
    });
    expect(afterCleanTurn.status).toBe("ready");
    if (afterCleanTurn.status !== "ready") throw new Error("unexpected");
    expect(afterCleanTurn.payload.coverageGaps).toEqual([]);
    expect(afterCleanTurn.recoveryRequired).toBe(false);

    // Advance contiguous cursor cleanly across the expired turn exception using listExpiredTurnDispositions!
    const expired = fx.kernel.listExpiredTurnDispositions(coords);
    expect(expired.dispositions.map((d) => d.eventId)).toEqual(["evt-turn-exc"]);
    const settleExpired = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 1,
      commitId: "commit-expired-turn",
      writerId: "turn-cleaner",
      payloadDigest: syncCanonicalSha256({ expired: expired.dispositions }),
      dispositions: expired.dispositions,
      eventPayloadDigests: expired.eventPayloadDigests,
      newRevisions: [],
      newLifecycles: [],
      newEvidenceEdges: [],
      nowMs: (clock += 10),
    });
    expect(settleExpired.status).toBe("published");
    expect(fx.repo.getStreamEpoch(coords)?.contiguousCursor).toBe(2);

    // 2) Now ingest a targeted replacement WITH an authorized replayLocator -> masks oldRev before restart!
    const replacementText = "Use order_id + line_number for all batch imports.";
    const replayLocator = { exactLocator: "session://turn-3/user-msg-1", sourceVersion: "v1" };
    const repIngest = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-replayable-replace",
      intent: "replace",
      authority: "authorized_user",
      sourceKind: "chat",
      text: replacementText,
      scopedClaimKey: { scope: "project", claimKey: "import-grouping" },
      baseRevisionId: oldRev.revisionId,
      replayLocator,
    });
    expect(repIngest.status).toBe("accepted");

    // Restart process (close DB, wipe RAM, reopen from disk)!
    fx.repo.close();
    expect(countCanaryOccurrencesOnDisk(fx.dbPath, replacementText)).toBe(0);
    const restarted = fx.reopen({ now: () => (clock += 10) });

    // BEFORE replay completes: compile MUST STILL KEEP oldRev MASKED and surface pending_replay_recovery!
    const beforeReplay = restarted.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      turnId: "turn-4",
      input: "Which grouping key should we use?",
      tags: ["import"],
      budgetBytes: 8_000,
    });
    expect(beforeReplay.status).toBe("ready");
    if (beforeReplay.status !== "ready") throw new Error("unexpected");
    expect(beforeReplay.recoveryRequired).toBe(true);
    expect(beforeReplay.maskedRevisionIds).toEqual([oldRev.revisionId]);
    expect(beforeReplay.payload.history).toEqual([]); // Superseded old decision NEVER resurrects!
    expect(beforeReplay.payload.coverageGaps).toHaveLength(1);
    expect(beforeReplay.payload.coverageGaps[0]?.kind).toBe("pending_replay_recovery");
    expect(beforeReplay.payload.coverageGaps[0]?.eventId).toBe("evt-replayable-replace");
    expect(beforeReplay.payload.coverageGaps[0]?.maskedRevisionId).toBe(oldRev.revisionId);

    // Tampered replay text MUST be rejected by canonical digest check!
    expect(
      restarted.kernel.replayRecoveredEvent({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-replayable-replace",
        text: "TAMPERED DIFFERENT INSTRUCTION",
        replayLocator,
      }).status,
    ).toBe("conflict");

    // Verified authorized replay restores full replacement into RAM -> recoveryRequired clears, old decision stays masked!
    const replayed = restarted.kernel.replayRecoveredEvent({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-replayable-replace",
      text: replacementText,
      replayLocator,
    });
    expect(replayed.status).toBe("replayed");

    const afterReplay = restarted.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      turnId: "turn-4",
      input: "Which grouping key should we use?",
      tags: ["import"],
      budgetBytes: 8_000,
    });
    expect(afterReplay.status).toBe("ready");
    if (afterReplay.status !== "ready") throw new Error("unexpected");
    expect(afterReplay.recoveryRequired).toBe(false);
    expect(afterReplay.payload.coverageGaps).toEqual([]);
    expect(afterReplay.maskedRevisionIds).toEqual([oldRev.revisionId]);
    expect(afterReplay.payload.history).toEqual([]);
    expect(afterReplay.payload.pending.map((p) => p.text)).toEqual([replacementText]);
  });

  test("P1-4: same-name host adapter succeeds cleanly after SQLite restart with globally unique delivery IDs and idempotent retry handling", () => {
    let clock = 73_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-dlv", "refs/heads/main", "c-dlv", clock);

    const adapterProcess1 = new SimulatedHostAdapter(fx.kernel, {
      adapterId: "codex-cli",
      authenticatedPrincipal: grant.principal,
      declaredCapability: "compose",
      destination: grant.destination,
      now: () => (clock += 10),
    });

    const firstTurn = adapterProcess1.compileTurn({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      grantId: grant.grantId,
      input: "Turn 1 before restart.",
      tags: [],
      budgetBytes: 6_000,
    });
    expect(firstTurn.status).toBe("ready");
    if (firstTurn.status !== "ready") throw new Error("unexpected");
    const firstDeliveryId = firstTurn.deliveryId;
    expect(firstDeliveryId).toBeTruthy();

    // Restart process and instantiate NEW SimulatedHostAdapter with the EXACT SAME adapterId!
    fx.repo.close();
    const reopened = fx.reopen({ now: () => (clock += 10) });
    const adapterProcess2 = new SimulatedHostAdapter(reopened.kernel, {
      adapterId: "codex-cli",
      authenticatedPrincipal: grant.principal,
      declaredCapability: "compose",
      destination: grant.destination,
      now: () => (clock += 10),
    });

    const secondTurn = adapterProcess2.compileTurn({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      grantId: grant.grantId,
      input: "Turn 2 after restart.",
      tags: [],
      budgetBytes: 6_000,
    });
    expect(secondTurn.status).toBe("ready");
    if (secondTurn.status !== "ready") throw new Error("unexpected");
    expect(secondTurn.deliveryId).toBeTruthy();
    expect(secondTurn.deliveryId).not.toBe(firstDeliveryId);

    // Both receipts persisted and traceable!
    const allReceipts = reopened.repo.listDeliveryReceipts(coords);
    expect(allReceipts).toHaveLength(2);
    expect(allReceipts.map((r) => r.deliveryId)).toEqual([firstDeliveryId!, secondTurn.deliveryId!]);

    // Explicit idempotency key retry vs mutated conflict:
    const explicit1 = adapterProcess2.compileTurn({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      grantId: grant.grantId,
      deliveryId: "req-idemp-99",
      input: "Idempotent turn.",
      tags: [],
      budgetBytes: 6_000,
    });
    expect(explicit1.status).toBe("ready");
    const explicit2 = adapterProcess2.compileTurn({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      grantId: grant.grantId,
      deliveryId: "req-idemp-99",
      input: "Idempotent turn.",
      tags: [],
      budgetBytes: 6_000,
    });
    expect(explicit2.status).toBe("ready");
    if (explicit2.status === "ready") {
      expect(explicit2.deliveryReceiptStatus).toBe("already_recorded");
    }
    const explicitConflict = adapterProcess2.compileTurn({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      grantId: grant.grantId,
      deliveryId: "req-idemp-99",
      input: "Idempotent turn.",
      tags: [],
      budgetBytes: 6_000,
      observedVisibility: "acted_on",
    });
    expect(explicitConflict.status).toBe("conflict");
  });

  test("P1-5: revoking source grant blocks sibling project grant reads AND strips in-flight paused read views; erasing while paused strips revision", () => {
    let clock = 74_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);

    const authorGrant = makeGrant({ grantId: "grant-author-1", updatedAt: clock });
    const readerGrant = makeGrant({ grantId: "grant-reader-2", updatedAt: clock });
    fx.repo.putGrant(authorGrant);
    fx.repo.putGrant(readerGrant);

    const coords = initGitStream(fx.kernel, authorGrant, fx.repo, "wt-rev", "refs/heads/main", "c-rev", clock);

    const revAuthor1 = makeRevision({
      revisionId: "rev-from-g1",
      claimKey: "secret-heuristic",
      label: "Authored by G1",
      summary: "Private finding authored under grant G1.",
      conditions: "Scoped.",
      detail: "Sensitive detail.",
      tags: ["sec"],
      grantId: authorGrant.grantId,
      grantGeneration: authorGrant.generation,
      createdAt: (clock += 10),
    });
    const revReader2 = makeRevision({
      revisionId: "rev-from-g2",
      claimKey: "public-heuristic",
      label: "Authored by G2",
      summary: "Finding authored under grant G2.",
      conditions: "Scoped.",
      detail: "Still authorized.",
      tags: ["sec"],
      grantId: readerGrant.grantId,
      grantGeneration: readerGrant.generation,
      createdAt: (clock += 10),
    });

    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant: authorGrant,
      eventId: "evt-g1",
      commitId: "commit-g1",
      revision: revAuthor1,
      lifecycle: makeLifecycle({ revisionId: revAuthor1.revisionId }),
      nowMs: clock,
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant: readerGrant,
      eventId: "evt-g2",
      commitId: "commit-g2",
      revision: revReader2,
      lifecycle: makeLifecycle({ revisionId: revReader2.revisionId }),
      nowMs: (clock += 10),
    });

    // Pause an in-flight read view acquired by readerGrant (seeing BOTH rev-from-g1 and rev-from-g2)!
    const readReq = {
      coords,
      principal: readerGrant.principal,
      grantId: readerGrant.grantId,
      input: "Check findings.",
      tags: ["sec"],
      budgetBytes: 8_000,
    };
    const paused = fx.kernel.beginCompileReadView(readReq);
    expect(paused.ok).toBe(true);
    if (!paused.ok) throw new Error("unexpected");
    expect(paused.session.view.revisionIndex).toHaveLength(2);

    // Mismatched principal trying to finish someone else's ReadViewHandle is DENIED!
    expect(
      fx.kernel.finishCompileFromReadView(paused.session, {
        ...readReq,
        principal: "impostor-principal",
      }).status,
    ).toBe("denied");

    // Revoke authorGrant WHILE readerGrant's read view is paused in flight!
    fx.kernel.revokeGrant(authorGrant.grantId, (clock += 10));

    // Finishing the paused read view MUST strip rev-from-g1 while keeping rev-from-g2!
    const finished = fx.kernel.finishCompileFromReadView(paused.session, readReq);
    fx.kernel.releaseCompileReadView(paused.session);
    expect(finished.status).toBe("ready");
    if (finished.status !== "ready") throw new Error("unexpected");
    expect(finished.payload.history.map((h) => h.revisionId)).toEqual([revReader2.revisionId]);

    // Sibling active readerGrant calling inspect() on G1's revision MUST ALSO get revoked!
    const siblingInspect = fx.kernel.inspect({
      coords,
      principal: readerGrant.principal,
      grantId: readerGrant.grantId,
      revisionId: revAuthor1.revisionId,
      level: "detail",
    });
    expect(siblingInspect.status).toBe("revoked");

    // Pause a second read view and ERASE rev-from-g2 while paused -> stripped before output!
    const paused2 = fx.kernel.beginCompileReadView(readReq);
    expect(paused2.ok).toBe(true);
    if (!paused2.ok) throw new Error("unexpected");
    fx.kernel.eraseRevision({
      revisionId: revReader2.revisionId,
      projectNamespace: authorGrant.projectNamespace,
      erasureMarker: "erased-in-flight",
    });
    const finished2 = fx.kernel.finishCompileFromReadView(paused2.session, readReq);
    fx.kernel.releaseCompileReadView(paused2.session);
    expect(finished2.status).toBe("ready");
    if (finished2.status !== "ready") throw new Error("unexpected");
    expect(finished2.payload.history).toEqual([]);
  });

  test("P1-6: physical erasure scrubs conflict copies from disk AND blocks late resurrection via tombstone", () => {
    let clock = 75_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-erase", "refs/heads/main", "c-erase", clock);

    const baseRev = makeRevision({
      revisionId: "rev-base-e",
      claimKey: "erase-target",
      label: "Base",
      summary: "Base summary.",
      conditions: "Base.",
      detail: "Base detail.",
      tags: ["erasure"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-e-1",
      commitId: "commit-e-1",
      revision: baseRev,
      lifecycle: makeLifecycle({ revisionId: baseRev.revisionId }),
      nowMs: clock,
    });

    const e2 = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-e-2",
      intent: "replace",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Writer A replacement.",
      scopedClaimKey: { scope: "project", claimKey: "erase-target" },
      baseRevisionId: baseRev.revisionId,
    });
    const e3 = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-e-3",
      intent: "replace",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Writer B conflicting replacement.",
      scopedClaimKey: { scope: "project", claimKey: "erase-target" },
      baseRevisionId: baseRev.revisionId,
    });
    if (e2.status !== "accepted" || e3.status !== "accepted") throw new Error("unexpected");

    const revA = makeRevision({
      revisionId: "rev-conflict-A",
      parentRevisionId: baseRev.revisionId,
      supersededTargetRevisionId: baseRev.revisionId,
      claimKey: "erase-target",
      label: "Option A",
      summary: "Keep Option A.",
      conditions: "C.",
      detail: "Option A detail.",
      tags: ["erasure"],
      createdAt: (clock += 10),
    });
    expect(
      fx.kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 1,
        commitId: "commit-conf-A",
        writerId: "writer-A",
        payloadDigest: syncCanonicalSha256({ revA }),
        dispositions: [{ eventId: "evt-e-2", sequence: 2, kind: "published_revision", publishedRevisionId: revA.revisionId }],
        eventPayloadDigests: { "evt-e-2": e2.event.payloadDigest },
        newRevisions: [revA],
        newLifecycles: [makeLifecycle({ revisionId: revA.revisionId })],
        newEvidenceEdges: [],
        nowMs: clock,
      }).status,
    ).toBe("published");

    // Competing Writer B creates a conflict row containing SECRET_CONFLICT_CANARY_4411!
    const secretCanary = "SECRET_CONFLICT_CANARY_4411";
    const revB = makeRevision({
      revisionId: "rev-conflict-B",
      parentRevisionId: baseRev.revisionId,
      supersededTargetRevisionId: baseRev.revisionId,
      claimKey: "erase-target",
      label: "Option B",
      summary: `Proposal B with ${secretCanary}`,
      conditions: "C.",
      detail: `Detailed secret ${secretCanary}`,
      tags: ["erasure"],
      createdAt: (clock += 10),
    });
    const conflictRes = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 1,
      commitId: "commit-conf-B",
      writerId: "writer-B",
      payloadDigest: syncCanonicalSha256({ revB }),
      dispositions: [{ eventId: "evt-e-3", sequence: 3, kind: "published_revision", publishedRevisionId: revB.revisionId }],
      eventPayloadDigests: { "evt-e-3": e3.event.payloadDigest },
      newRevisions: [revB],
      newLifecycles: [makeLifecycle({ revisionId: revB.revisionId })],
      newEvidenceEdges: [],
      nowMs: clock,
    });
    expect(conflictRes.status).toBe("conflict");
    expect(fx.repo.listOpenConflicts(coords)).toHaveLength(1);

    // Erase rev-conflict-B -> MUST scrub conflict proposal copy from SQLite & zero WAL/pages!
    const erased = fx.kernel.eraseRevision({
      revisionId: revB.revisionId,
      projectNamespace: grant.projectNamespace,
      erasureMarker: "erased-conflict-copy",
    });
    expect(erased.erased).toBe(true);
    expect(fx.repo.listOpenConflicts(coords)).toEqual([]);

    // Late settlement trying to resurrect erased rev-conflict-B MUST be blocked by tombstone!
    const resurrectAttempt = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 2,
      commitId: "commit-resurrect-B",
      writerId: "late-writer",
      payloadDigest: syncCanonicalSha256({ resurrect: revB.revisionId }),
      dispositions: [{ eventId: "evt-e-3", sequence: 3, kind: "published_revision", publishedRevisionId: revB.revisionId }],
      eventPayloadDigests: { "evt-e-3": e3.event.payloadDigest },
      newRevisions: [revB],
      newLifecycles: [makeLifecycle({ revisionId: revB.revisionId })],
      newEvidenceEdges: [],
      nowMs: (clock += 10),
    });
    expect(resurrectAttempt.status).toBe("conflict");
    if (resurrectAttempt.status === "conflict") {
      expect(resurrectAttempt.reason).toBe("cannot_resurrect_erased_revision");
    }
    expect(fx.repo.getLifecycle(revB.revisionId)?.retentionState).toBe("erased");
    expect(fx.repo.getLifecycle(revB.revisionId)?.erasureMarker).toBe("erased-conflict-copy");

    // Close DB and scan disk bytes for the erased conflict canary -> MUST BE 0!
    fx.repo.close();
    expect(countCanaryOccurrencesOnDisk(fx.dbPath, secretCanary)).toBe(0);
  });

  test("P1-7: under the SAME full grant, inspect_only/supplement/compose enforce distinct actions and files NEVER trigger replacement masking", () => {
    let clock = 76_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const fullGrant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, fullGrant, fx.repo, "wt-cap", "refs/heads/main", "c-cap", clock);

    const rev = makeRevision({
      revisionId: "rev-cap-1",
      claimKey: "build-tool",
      label: "Use Bun",
      summary: "Use Bun for local tasks.",
      conditions: "Default.",
      detail: "Fast runtime.",
      tags: ["build"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant: fullGrant,
      eventId: "evt-cap-1",
      commitId: "commit-cap-1",
      revision: rev,
      lifecycle: makeLifecycle({ revisionId: rev.revisionId }),
      nowMs: clock,
    });

    const makeAdapter = (mode: "inspect_only" | "supplement" | "compose") =>
      new SimulatedHostAdapter(fx.kernel, {
        adapterId: `adapter-${mode}`,
        authenticatedPrincipal: fullGrant.principal,
        declaredCapability: mode,
        destination: fullGrant.destination,
        now: () => (clock += 10),
      });

    const inspectAdapter = makeAdapter("inspect_only");
    const suppAdapter = makeAdapter("supplement");
    const composeAdapter = makeAdapter("compose");

    // 1) inspect_only: inspect ok; compile & ingest unsupported.
    expect(inspectAdapter.inspectNote({ schemaVersion: 1, coords, grantId: fullGrant.grantId, revisionId: rev.revisionId, level: "cue" }).status).toBe("ok");
    expect(inspectAdapter.compileTurn({ schemaVersion: 1, coords, grantId: fullGrant.grantId, input: "q", tags: ["build"], budgetBytes: 4_000 }).status).toBe("unsupported");
    expect(inspectAdapter.ingestEvent({ schemaVersion: 1, coords, grantId: fullGrant.grantId, eventId: "e-io", intent: "observe", sourceKind: "chat", text: "x" }).status).toBe("unsupported");

    // 2) supplement: compile & inspect ok; ingest MUST be unsupported even though fullGrant has "ingest"!
    expect(suppAdapter.compileTurn({ schemaVersion: 1, coords, grantId: fullGrant.grantId, input: "q", tags: ["build"], budgetBytes: 4_000 }).status).toBe("ready");
    expect(suppAdapter.inspectNote({ schemaVersion: 1, coords, grantId: fullGrant.grantId, revisionId: rev.revisionId, level: "cue" }).status).toBe("ok");
    expect(suppAdapter.ingestEvent({ schemaVersion: 1, coords, grantId: fullGrant.grantId, eventId: "e-supp", intent: "observe", sourceKind: "chat", text: "x" }).status).toBe("unsupported");

    // 3) compose: compile ok, THEN authorized file (document) attempting intent="replace" MUST be DENIED!
    expect(composeAdapter.compileTurn({ schemaVersion: 1, coords, grantId: fullGrant.grantId, input: "q", tags: ["build"], budgetBytes: 4_000 }).status).toBe("ready");
    const fileReplace = composeAdapter.ingestEvent({
      schemaVersion: 1,
      coords,
      grantId: fullGrant.grantId,
      eventId: "evt-file-replace",
      intent: "replace",
      channel: "artifact_evidence",
      authority: "authorized_artifact",
      sourceKind: "document",
      text: "README says switch build tool to Make.",
      focusedClaimKey: "build-tool",
      artifactBinding: { boundObjectId: "docs/README.md", boundObjectVersion: "v1" },
    });
    expect(fileReplace.status).toBe("denied");

    // Spoofing authorized_user on a document source MUST also be DENIED!
    const spoofedFile = composeAdapter.ingestEvent({
      schemaVersion: 1,
      coords,
      grantId: fullGrant.grantId,
      eventId: "evt-file-spoof",
      intent: "replace",
      authority: "authorized_user",
      sourceKind: "document",
      text: "Spoofed user authority from file.",
      focusedClaimKey: "build-tool",
      artifactBinding: { boundObjectId: "docs/README.md", boundObjectVersion: "v1" },
    });
    expect(spoofedFile.status).toBe("denied");
  });

  test("P1-8: long binding replacement with critical tail value is NEVER truncated under backpressure; prior state remains intact", () => {
    let clock = 77_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-bp", "refs/heads/main", "c-bp", clock);

    const oldRev = makeRevision({
      revisionId: "rev-bp-old",
      claimKey: "dedupe-key",
      label: "Old dedupe",
      summary: "Old dedupe by order only.",
      conditions: "Default.",
      detail: "Old.",
      tags: ["bp"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-bp-seed",
      commitId: "commit-bp-seed",
      revision: oldRev,
      lifecycle: makeLifecycle({ revisionId: oldRev.revisionId }),
      nowMs: clock,
    });

    const tightKernel = new ScientistKernel({
      repository: fx.repo,
      pendingBuffer: new PendingBuffer({ maxBytesPerStream: 600 }),
      now: () => (clock += 10),
    });

    const criticalTail = "CRITICAL_NEW_RULE=order_id+line_no+tenant_id";
    const longReplacementText = `${"Context details explaining why previous deduplication failed on multi-tenant batch imports. ".repeat(5)}${criticalTail}`;

    const res = tightKernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-long-replace",
      intent: "replace",
      authority: "authorized_user",
      sourceKind: "chat",
      text: longReplacementText,
      scopedClaimKey: { scope: "project", claimKey: "dedupe-key" },
      baseRevisionId: oldRev.revisionId,
    });
    // MUST return explicit backpressure_overflow — NEVER truncate the tail and mask oldRev!
    expect(res.status).toBe("backpressure_overflow");
    expect(tightKernel.pendingBuffer.list(coords)).toEqual([]);
    expect(fx.repo.getStreamEpoch(coords)?.lastIngestedSeq).toBe(1);

    const compiled = tightKernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Check dedupe key.",
      tags: ["bp"],
      budgetBytes: 8_000,
    });
    expect(compiled.status).toBe("ready");
    if (compiled.status !== "ready") throw new Error("unexpected");
    expect(compiled.maskedRevisionIds).toEqual([]);
    expect(compiled.payload.history.map((h) => h.revisionId)).toEqual([oldRev.revisionId]);
  });

  test("P1-9: editing a tested file under the SAME Git HEAD invalidates its artifact claim while preserving unchanged files", () => {
    let clock = 78_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-same", "refs/heads/main", "commit-same-head", clock);

    const editedRev = makeRevision({
      revisionId: "rev-same-edited",
      claimKey: "edited-file-test",
      label: "Edited file green",
      summary: "src/calc.ts passed unit test.",
      conditions: "At sha256:calc-v1.",
      detail: "Tested prior to local edit.",
      tags: ["calc"],
      sourceKind: "code",
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-same-1",
      commitId: "commit-same-1",
      revision: editedRev,
      lifecycle: makeLifecycle({ revisionId: editedRev.revisionId }),
      evidence: [
        makeEvidence({
          edgeId: "edge-calc-1",
          observationId: "obs-calc-1",
          sourceKind: "code",
          targetRevisionId: editedRev.revisionId,
          outcomeDetail: "Green at sha256:calc-v1.",
          boundObjectId: "src/calc.ts",
          boundObjectVersion: "commit-same-head",
          contentIdentity: "sha256:calc-v1",
          createdAt: clock,
        }),
      ],
      nowMs: clock,
    });

    const stableRev = makeRevision({
      revisionId: "rev-same-stable",
      claimKey: "stable-file-test",
      label: "Stable file green",
      summary: "src/stable.ts passed unit test.",
      conditions: "At sha256:stable-v1.",
      detail: "Untouched file.",
      tags: ["calc"],
      sourceKind: "code",
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-same-2",
      commitId: "commit-same-2",
      revision: stableRev,
      lifecycle: makeLifecycle({ revisionId: stableRev.revisionId }),
      evidence: [
        makeEvidence({
          edgeId: "edge-stable-1",
          observationId: "obs-stable-1",
          sourceKind: "code",
          targetRevisionId: stableRev.revisionId,
          outcomeDetail: "Green at sha256:stable-v1.",
          boundObjectId: "src/stable.ts",
          boundObjectVersion: "commit-same-head",
          contentIdentity: "sha256:stable-v1",
          createdAt: clock,
        }),
      ],
      nowMs: clock,
    });

    // Observe the EXACT SAME Git ref and HEAD commit, with src/calc.ts edited in working tree!
    const obs = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-same",
        ref: "refs/heads/main",
        headCommit: "commit-same-head",
        ancestry: "same",
        dirtyArtifactHashes: { "src/calc.ts": "sha256:calc-v2-edited" },
        trackedArtifactHashes: { "src/stable.ts": "sha256:stable-v1" },
      },
    });
    expect(obs.status).toBe("ok");
    if (obs.status !== "ok") throw new Error("unexpected");
    expect(obs.action).toBe("continued");
    expect(obs.invalidatedRevisionIds).toEqual([editedRev.revisionId]);
    expect(obs.preservedRevisionIds).toEqual([stableRev.revisionId]);
    expect(fx.repo.getLifecycle(editedRev.revisionId)?.dependencyInvalidated).toBe(true);
    expect(fx.repo.getLifecycle(stableRev.revisionId)?.dependencyInvalidated).toBe(false);
  });

  test("P1-10 & P1-11 & N01: untagged project-wide mandatory rule always packs; disputed validity & exception render in summary; SQLite cue/summary read zero detail/evidence", () => {
    let clock = 79_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-rend", "refs/heads/main", "c-rend", clock);

    // P1-10: Untagged project-wide mandatory constraint!
    const untaggedMandatory = makeRevision({
      revisionId: "rev-mandatory-global",
      scope: "project",
      claimKey: "no-destructive-sql",
      label: "No destructive SQL without backup",
      summary: "Never run DROP TABLE or unguarded DELETE in production.",
      conditions: "All tasks in this repository.",
      detail: "Mandatory project safety rule.",
      tags: [], // Untagged!
      applicability: "project-wide",
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-r-1",
      commitId: "commit-r-1",
      revision: untaggedMandatory,
      lifecycle: makeLifecycle({ revisionId: untaggedMandatory.revisionId, mandatory: true }),
      nowMs: clock,
    });

    // P1-11: Disputed note with explicit exceptionText!
    const disputedNote = makeRevision({
      revisionId: "rev-disputed-1",
      claimKey: "batch-timeout",
      label: "Batch timeout limit",
      summary: "Use 30s timeout for batch imports.",
      conditions: "Default HTTP client.",
      detail: "Long detail with benchmarks.",
      tags: ["import"],
      validity: "disputed",
      exceptionText: "Except nightly backfill jobs which allow 180s.",
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-r-2",
      commitId: "commit-r-2",
      revision: disputedNote,
      lifecycle: makeLifecycle({ revisionId: disputedNote.revisionId, exposure: "summary" }),
      nowMs: clock,
    });

    // Compile with unrelated/specific tag ["import"] -> untagged project-wide mandatory rule MUST STILL BE INCLUDED!
    const compiled = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Configure import timeout.",
      tags: ["import"],
      budgetBytes: 8_000,
    });
    expect(compiled.status).toBe("ready");
    if (compiled.status !== "ready") throw new Error("unexpected");
    expect(compiled.payload.mandatory.map((m) => m.revisionId)).toEqual([untaggedMandatory.revisionId]);

    // Disputed note in summary MUST carry validity="disputed", [DISPUTED] banner, exceptionText, and requiresInspectionBeforeAction=true!
    const seg = compiled.payload.history.find((h) => h.revisionId === disputedNote.revisionId);
    expect(seg).toBeDefined();
    expect(seg?.validity).toBe("disputed");
    expect(seg?.text).toContain("[DISPUTED]");
    expect(seg?.text).toContain("Exception: Except nightly backfill jobs which allow 180s.");
    expect(seg?.exceptionText).toBe("Except nightly backfill jobs which allow 180s.");
    expect(seg?.requiresInspectionBeforeAction).toBe(true);

    // Budget tight enough to degrade disputedNote to cue -> requiresInspectionBeforeAction MUST stay true!
    const bareBody = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Configure import timeout.",
      tags: [],
      budgetBytes: 8_000,
    });
    if (bareBody.status !== "ready") throw new Error("unexpected");
    const cueBudget = bareBody.byteLength + 340;
    const cueCompiled = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Configure import timeout.",
      tags: ["import"],
      budgetBytes: cueBudget,
    });
    expect(cueCompiled.status).toBe("ready");
    if (cueCompiled.status !== "ready") throw new Error("unexpected");
    const cueSeg = cueCompiled.payload.history.find((h) => h.revisionId === disputedNote.revisionId);
    expect(cueSeg?.level).toBe("cue");
    expect(cueSeg?.requiresInspectionBeforeAction).toBe(true);

    // Budget too small for mandatory rule -> explicit mandatory_overflow!
    expect(
      fx.kernel.compile({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        input: "Configure import timeout.",
        tags: ["import"],
        budgetBytes: 100,
      }).status,
    ).toBe("mandatory_overflow");

    // N01 Storage Read-Depth Metering: cue & summary inspect MUST record 0 detailReads and 0 evidenceReads!
    const m0 = fx.repo.getReadMetrics();
    const cueInsp = fx.kernel.inspect({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      revisionId: disputedNote.revisionId,
      level: "cue",
    });
    expect(cueInsp.status).toBe("ok");
    if (cueInsp.status === "ok") {
      expect(cueInsp.bodyRead).toBe(false);
      expect(cueInsp.requiresInspectionBeforeAction).toBe(true);
    }
    const sumInsp = fx.kernel.inspect({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      revisionId: disputedNote.revisionId,
      level: "summary",
    });
    expect(sumInsp.status).toBe("ok");
    if (sumInsp.status === "ok") {
      expect(sumInsp.bodyRead).toBe(false);
      expect(sumInsp.text).toContain("[DISPUTED]");
      expect(sumInsp.text).toContain("Exception: Except nightly backfill jobs which allow 180s.");
    }
    const mAfterSummary = fx.repo.getReadMetrics();
    expect(mAfterSummary.cueReads - m0.cueReads).toBe(1);
    expect(mAfterSummary.summaryReads - m0.summaryReads).toBe(1);
    expect(mAfterSummary.detailReads - m0.detailReads).toBe(0);
    expect(mAfterSummary.evidenceReads - m0.evidenceReads).toBe(0);

    const detInsp = fx.kernel.inspect({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      revisionId: disputedNote.revisionId,
      level: "detail",
    });
    expect(detInsp.status).toBe("ok");
    if (detInsp.status === "ok") {
      expect(detInsp.bodyRead).toBe(true);
      expect(detInsp.evidence).toHaveLength(1);
    }
    const mAfterDetail = fx.repo.getReadMetrics();
    expect(mAfterDetail.detailReads - m0.detailReads).toBe(1);
    expect(mAfterDetail.evidenceReads - m0.evidenceReads).toBe(1);
  });

  test("Codex golden review walkthrough: two writers interleave -> write-lock failure -> retry -> re-batch idempotency -> close & reopen process", () => {
    let clock = 80_000;
    const fx = createTempSqliteFixture({
      busyTimeoutMs: 5,
      maxBusyRetries: 2,
      retryBackoffMs: 5,
      now: () => (clock += 10),
    });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-gold", "refs/heads/main", "c-gold", clock);

    const oldDecision = makeRevision({
      revisionId: "rev-gold-old",
      claimKey: "gold-key",
      label: "Old grouping",
      summary: "Old grouping by order only.",
      conditions: "Legacy.",
      detail: "Legacy detail.",
      tags: ["import"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-gold-1",
      commitId: "commit-gold-1",
      revision: oldDecision,
      lifecycle: makeLifecycle({ revisionId: oldDecision.revisionId }),
      nowMs: clock,
    });

    // Step 1: Two separate connections interleave ingest on the same stream -> unique seqs 2 and 3.
    const conn2 = fx.reopen({ busyTimeoutMs: 5, maxBusyRetries: 2, retryBackoffMs: 5, now: () => (clock += 10) });
    const obsA = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-gold-obs-a",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Writer A observation.",
    });
    const obsB = conn2.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-gold-obs-b",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Writer B observation.",
    });
    expect(obsA.status).toBe("accepted");
    expect(obsB.status).toBe("accepted");
    if (obsA.status !== "accepted" || obsB.status !== "accepted") throw new Error("unexpected");
    expect([obsA.event.sequence, obsB.event.sequence]).toEqual([2, 3]);

    // Settle seq 2 and seq 3 in two separate commits, then verify re-batched retry across both returns already_applied!
    expect(
      fx.kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 1,
        commitId: "commit-gold-2",
        writerId: "wA",
        payloadDigest: syncCanonicalSha256({ seq: 2 }),
        dispositions: [{ eventId: "evt-gold-obs-a", sequence: 2, kind: "absorbed_transient" }],
        eventPayloadDigests: { "evt-gold-obs-a": obsA.event.payloadDigest },
        newRevisions: [],
        newLifecycles: [],
        newEvidenceEdges: [],
        nowMs: (clock += 10),
      }).status,
    ).toBe("published");
    expect(
      conn2.kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 2,
        commitId: "commit-gold-3",
        writerId: "wB",
        payloadDigest: syncCanonicalSha256({ seq: 3 }),
        dispositions: [{ eventId: "evt-gold-obs-b", sequence: 3, kind: "absorbed_transient" }],
        eventPayloadDigests: { "evt-gold-obs-b": obsB.event.payloadDigest },
        newRevisions: [],
        newLifecycles: [],
        newEvidenceEdges: [],
        nowMs: (clock += 10),
      }).status,
    ).toBe("published");

    // Re-batched retry covering [seq 2, seq 3] under a new commitId -> already_applied (zero double effect)!
    const rebatched = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 1,
      commitId: "commit-gold-rebatched-2-3",
      writerId: "wRetry",
      payloadDigest: syncCanonicalSha256({ seq: [2, 3] }),
      dispositions: [
        { eventId: "evt-gold-obs-a", sequence: 2, kind: "absorbed_transient" },
        { eventId: "evt-gold-obs-b", sequence: 3, kind: "absorbed_transient" },
      ],
      eventPayloadDigests: {
        "evt-gold-obs-a": obsA.event.payloadDigest,
        "evt-gold-obs-b": obsB.event.payloadDigest,
      },
      newRevisions: [],
      newLifecycles: [],
      newEvidenceEdges: [],
      nowMs: (clock += 10),
    });
    expect(rebatched.status).toBe("already_applied");
    expect(fx.repo.getStreamEpoch(coords)?.contiguousCursor).toBe(3);

    // Step 2: Write-lock failure during targeted replacement -> RAM & disk stay clean; retry after unlock succeeds strictly once!
    const correctionText = "Golden correction: deduplicate by order_id + line_number.";
    const locator = { exactLocator: "session://gold/msg-4", sourceVersion: "v1" };
    const locker = new Database(fx.dbPath);
    try {
      locker.exec("BEGIN IMMEDIATE;");
      const lockedFail = fx.kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-gold-corr",
        intent: "replace",
        authority: "authorized_user",
        sourceKind: "chat",
        text: correctionText,
        scopedClaimKey: { scope: "project", claimKey: "gold-key" },
        baseRevisionId: oldDecision.revisionId,
        replayLocator: locator,
      });
      expect(lockedFail.status).toBe("conflict");
      expect(fx.kernel.pendingBuffer.list(coords)).toEqual([]);
      locker.exec("COMMIT;");
    } finally {
      if (locker.inTransaction) locker.exec("ROLLBACK;");
      locker.close();
    }

    // Retry after unlock -> accepted strictly once at seq 4!
    const retryOk = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-gold-corr",
      intent: "replace",
      authority: "authorized_user",
      sourceKind: "chat",
      text: correctionText,
      scopedClaimKey: { scope: "project", claimKey: "gold-key" },
      baseRevisionId: oldDecision.revisionId,
      replayLocator: locator,
    });
    expect(retryOk.status).toBe("accepted");
    if (retryOk.status !== "accepted") throw new Error("unexpected");
    expect(retryOk.event.sequence).toBe(4);

    // Step 3: Close both connections & reopen in a fresh process -> old decision stays masked & recovery is explicit; after replay correction applies strictly once!
    conn2.repo.close();
    fx.repo.close();
    const fresh = fx.reopen({ now: () => (clock += 10) });

    const preReplay = fresh.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Continue in new window.",
      tags: ["import"],
      budgetBytes: 8_000,
    });
    expect(preReplay.status).toBe("ready");
    if (preReplay.status !== "ready") throw new Error("unexpected");
    expect(preReplay.recoveryRequired).toBe(true);
    expect(preReplay.maskedRevisionIds).toEqual([oldDecision.revisionId]);
    expect(preReplay.payload.history).toEqual([]);
    expect(preReplay.payload.coverageGaps[0]?.kind).toBe("pending_replay_recovery");

    expect(
      fresh.kernel.replayRecoveredEvent({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-gold-corr",
        text: correctionText,
        replayLocator: locator,
      }).status,
    ).toBe("replayed");

    const postReplay = fresh.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Continue after recovery.",
      tags: ["import"],
      budgetBytes: 8_000,
    });
    expect(postReplay.status).toBe("ready");
    if (postReplay.status !== "ready") throw new Error("unexpected");
    expect(postReplay.recoveryRequired).toBe(false);
    expect(postReplay.maskedRevisionIds).toEqual([oldDecision.revisionId]);
    expect(postReplay.payload.pending).toHaveLength(1);
    expect(postReplay.payload.pending[0]?.text).toBe(correctionText);
  });
});
