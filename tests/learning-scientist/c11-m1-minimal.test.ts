import { afterEach, describe, expect, test } from "bun:test";
import { SimulatedHostAdapter } from "../../src/learning-scientist/host/adapter-seam.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  readVerificationMode,
  syncCanonicalSha256,
  type EventDisposition,
} from "../../src/learning-scientist/store/types.ts";
import {
  countCanaryOccurrencesOnDisk,
  createTempSqliteFixture,
  initGitStream,
  makeEvidence,
  makeGrant,
  makeLifecycle,
  makeRevision,
  type TempSqliteFixture,
} from "./helpers.ts";

/**
 * Negative control (roadmap 1B-1): a faulty M1 reader that requires future M2/M3/M5 fields
 * crashes or rejects valid minimal M1 records.
 */
function faultyFutureRequiringReader(record: Record<string, unknown>): string {
  if (typeof record["verificationMode"] !== "string" || typeof record["qualifiedUseCount"] !== "number") {
    throw new Error("missing_future_milestone_fields");
  }
  return record["verificationMode"];
}

const FORBIDDEN_FUTURE_COLUMNS = [
  "verification_mode",
  "qualified_use",
  "qualified_use_count",
  "decay_score",
  "friction_count",
  "confirmation_count",
  "calibration_key",
  "lineage_id",
  "retrospective_judgments",
  "verification_job_id",
  "cost_accounting",
  "team_membership_id",
  "sharing_rights",
  "raw_pending_text",
];

const FORBIDDEN_FUTURE_TABLES = [
  "calibration_receipts",
  "verification_jobs",
  "cost_ledger",
  "team_memberships",
  "raw_pending_events",
];

describe("C11 / C05: M1 minimal field cut, SQLite schema purity, restart/double-settle, unknown usage & zero raw canary on disk", () => {
  const fixtures: TempSqliteFixture[] = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()!.cleanup();
  });

  test("SQLite schema enforces strict M1 field boundary with zero M2/M3/M5 tables or columns", () => {
    const fx = createTempSqliteFixture();
    fixtures.push(fx);

    expect(fx.repo.getJournalMode()).toBe("wal");
    const schema = fx.repo.inspectSchemaColumns();
    const tableNames = Object.keys(schema);

    for (const forbiddenTable of FORBIDDEN_FUTURE_TABLES) {
      expect(tableNames).not.toContain(forbiddenTable);
    }
    for (const [table, columns] of Object.entries(schema)) {
      for (const forbiddenCol of FORBIDDEN_FUTURE_COLUMNS) {
        expect(columns, `table ${table} must not contain later-milestone column ${forbiddenCol}`).not.toContain(
          forbiddenCol,
        );
      }
    }
  });

  test("minimal M1 record set survives restart, authorizes, compiles, settles twice with one commitId (advancing cursor once), and keeps raw canary off disk", () => {
    let clock = 40_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);

    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-m1", "refs/heads/main", "commit-m1-0", clock);

    // Close DB and reopen fresh instance from disk (restart!).
    fx.repo.close();
    const reopened = fx.reopen({ now: () => (clock += 10) });

    // Compile on reopened instance before settlement:
    const adapter = new SimulatedHostAdapter(reopened.kernel, {
      adapterId: "codex-m1",
      authenticatedPrincipal: grant.principal,
      declaredCapability: "compose",
      destination: grant.destination,
      now: () => (clock += 10),
    });

    const preCompile = adapter.compileTurn({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      grantId: grant.grantId,
      input: "Start M1 minimal flow.",
      tags: ["m1"],
      budgetBytes: 6_000,
      // Omit usage -> MUST stay explicitly "unknown" (never 0)!
    });
    expect(preCompile.status).toBe("ready");
    const receipts = reopened.repo.listDeliveryReceipts(coords);
    expect(receipts).toHaveLength(1);
    expect(receipts[0]?.usage).toBe("unknown");

    // Ingest transient raw canary + essential observation (C05 / C11).
    const rawCanary = "CANARY-RAW-PENDING-DO-NOT-PERSIST-88412";
    const ingested = reopened.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-m1-1",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: `${rawCanary} :: minimal essential decision: group by order+line.`,
      observedAt: (clock += 10),
    });
    expect(ingested.status).toBe("accepted");
    if (ingested.status !== "accepted") throw new Error("unexpected");

    // Minimal M1 NoteRevision with ZERO future fields (no verificationMode, no calibration stats, no retrospective judgments).
    const minimalRev = makeRevision({
      revisionId: "rev-m1-minimal-1",
      claimKey: "m1-minimal-rule",
      label: "Order+line grouping",
      summary: "Group by order+line.",
      conditions: "Batch imports.",
      detail: "Minimal M1 record without later-milestone fields.",
      tags: ["m1"],
      createdAt: (clock += 10),
    });
    const minimalLc = makeLifecycle({ revisionId: minimalRev.revisionId, updatedAt: clock });
    const minimalEdge = makeEvidence({
      edgeId: "edge-m1-1",
      observationId: "obs-m1-1",
      sourceKind: "chat",
      targetRevisionId: minimalRev.revisionId,
      outcomeDetail: "Minimized observation recorded with scoped ref.",
      createdAt: clock,
    });
    const dispositions: EventDisposition[] = [
      { eventId: "evt-m1-1", sequence: 1, kind: "published_revision", publishedRevisionId: minimalRev.revisionId },
    ];
    const payloadDigest = syncCanonicalSha256({
      commitId: "commit-m1-once",
      dispositions,
      newRevisions: [minimalRev],
      newEvidenceEdges: [minimalEdge],
    });

    // Settle TWICE with the EXACT SAME commitId -> cursor advances strictly ONCE!
    const settle1 = reopened.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 0,
      commitId: "commit-m1-once",
      writerId: "m1-writer",
      payloadDigest,
      dispositions,
      eventPayloadDigests: { "evt-m1-1": ingested.event.payloadDigest },
      newRevisions: [minimalRev],
      newLifecycles: [minimalLc],
      newEvidenceEdges: [minimalEdge],
      nowMs: clock,
    });
    expect(settle1.status).toBe("published");

    const settle2 = reopened.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 0,
      commitId: "commit-m1-once",
      writerId: "m1-writer",
      payloadDigest,
      dispositions,
      eventPayloadDigests: { "evt-m1-1": ingested.event.payloadDigest },
      newRevisions: [minimalRev],
      newLifecycles: [minimalLc],
      newEvidenceEdges: [minimalEdge],
      nowMs: (clock += 10),
    });
    expect(settle2.status).toBe("already_applied");
    expect(reopened.repo.getStreamEpoch(coords)?.contiguousCursor).toBe(1);
    expect(reopened.repo.getStreamEpoch(coords)?.snapshotRevision).toBe(1);

    // Compile again after double settlement:
    const postCompile = reopened.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Verify settled M1 note.",
      tags: ["m1"],
      budgetBytes: 6_000,
    });
    expect(postCompile.status).toBe("ready");
    if (postCompile.status !== "ready") throw new Error("unexpected");
    expect(postCompile.payload.pending).toEqual([]);
    expect(postCompile.payload.history.map((h) => h.revisionId)).toEqual([minimalRev.revisionId]);

    // Future reader compatibility: absent verificationMode reads cleanly as "unassessed".
    const storedRev = reopened.repo.getRevision(minimalRev.revisionId) as unknown as Record<string, unknown>;
    expect(readVerificationMode(storedRev)).toBe("unassessed");
    // Negative control: future-field-requiring reader fails on valid M1 record!
    expect(() => faultyFutureRequiringReader(storedRev)).toThrow("missing_future_milestone_fields");

    // Inspect raw SQLite files on disk (.db, -wal, -shm): raw transient canary appears ZERO times (C05 / C11)!
    reopened.repo.close();
    expect(countCanaryOccurrencesOnDisk(fx.dbPath, rawCanary)).toBe(0);
  });

  test("missing grant denies access and unversioned artifact claim is rejected on both ingest and settle", () => {
    let clock = 41_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);

    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-m1", "refs/heads/main", "commit-m1-2", clock);

    // Missing grant denies compile, ingest, and inspect!
    expect(
      fx.kernel.compile({
        coords,
        principal: grant.principal,
        grantId: "non-existent-grant",
        input: "Try reading without grant.",
        tags: ["m1"],
        budgetBytes: 4_000,
      }).status,
    ).toBe("denied");

    // Unversioned artifact claim rejected at ingest!
    const badIngest = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-unversioned-code",
      intent: "observe",
      authority: "authorized_artifact",
      sourceKind: "code",
      text: "Claiming code behavior without bound object version.",
      artifactBinding: { boundObjectId: "src/app.ts", boundObjectVersion: "   " },
    });
    expect(badIngest.status).toBe("denied");
    if (badIngest.status === "denied") {
      expect(badIngest.reason).toBe("unversioned_artifact_claim");
    }

    // Unversioned artifact evidence edge rejected at settle!
    const validChat = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-chat-ok",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Try settling an unversioned artifact evidence edge.",
    });
    expect(validChat.status).toBe("accepted");
    if (validChat.status !== "accepted") throw new Error("unexpected");

    const rev = makeRevision({
      revisionId: "rev-bad-artifact",
      claimKey: "artifact-claim",
      label: "Unversioned artifact",
      summary: "Claims code passes.",
      conditions: "Unknown version.",
      detail: "Missing version binding.",
      tags: ["code"],
      sourceKind: "code",
    });
    const unversionedEdge = makeEvidence({
      edgeId: "edge-unversioned",
      observationId: "obs-unversioned",
      sourceKind: "code",
      targetRevisionId: rev.revisionId,
      outcome: "observed",
      outcomeDetail: "No version captured.",
      boundObjectId: "src/app.ts",
      boundObjectVersion: null,
    });

    const badSettle = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 0,
      commitId: "commit-bad-artifact",
      writerId: "writer-1",
      payloadDigest: syncCanonicalSha256({ rev, unversionedEdge }),
      dispositions: [{ eventId: "evt-chat-ok", sequence: 1, kind: "published_revision", publishedRevisionId: rev.revisionId }],
      eventPayloadDigests: { "evt-chat-ok": validChat.event.payloadDigest },
      newRevisions: [rev],
      newLifecycles: [makeLifecycle({ revisionId: rev.revisionId })],
      newEvidenceEdges: [unversionedEdge],
      nowMs: (clock += 10),
    });
    expect(badSettle.status).toBe("denied");
    if (badSettle.status === "denied") {
      expect(badSettle.reason).toBe("unversioned_artifact_claim");
    }
    expect(fx.repo.getRevision(rev.revisionId)).toBeNull();
  });
});
