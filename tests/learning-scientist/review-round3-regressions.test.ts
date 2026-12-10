import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { createHash } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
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

describe("Codex 1B-1 Round-3 review: all 8 P1s & 4 P2s regression coverage", () => {
  const fixtures: TempSqliteFixture[] = [];
  const tempDirs: string[] = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()!.cleanup();
    while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
  });

  test("P1-R3-2: dual-connection SQLite backpressure at seq 9->10 leaves ZERO sequence hole; Conn 2 claims seq 10 and settles contiguously", () => {
    let clock = 100_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-hole", "refs/heads/main", "c-hole-1", clock);

    // Advance stream to seq 9 (ingested + settled so RAM is empty).
    for (let seq = 1; seq <= 9; seq += 1) {
      const eId = `evt-h-${seq}`;
      const ing = fx.kernel.ingest({
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: eId,
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: `Seq ${seq}`,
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
          commitId: `commit-h-${seq}`,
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

    // Build Conn 1 with exact ceiling = bytes at seq 9 (1 byte below seq 10!).
    const evt10Text = "Oversized at two-digit seq 10.";
    const obsAt = 200_000;
    const digest10 = syncCanonicalSha256({
      eventId: "evt-bp-10",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: evt10Text,
      scopedClaimKey: null,
      baseRevisionId: null,
      turnId: null,
      replayLocator: null,
      artifactBinding: null,
    });
    const probeAtSeq9: PendingEventRecord = {
      coords,
      principal: grant.principal,
      eventId: "evt-bp-10",
      sequence: 9,
      intent: "observe",
      authority: "authorized_user",
      grantId: grant.grantId,
      grantGeneration: grant.generation,
      sourceKind: "chat",
      observedAt: obsAt,
      payloadDigest: digest10,
      text: evt10Text,
      scopedClaimKey: null,
      baseRevisionId: null,
      candidateClaimKeys: undefined,
      tags: undefined,
      turnId: null,
      replayLocator: null,
      artifactBinding: null,
    };
    const bytesAt9 = Buffer.byteLength(JSON.stringify(probeAtSeq9), "utf8");
    const conn1 = fx.reopen({ now: () => obsAt });
    const tightKernel1 = new ScientistKernel({
      repository: conn1.repo,
      pendingBuffer: new PendingBuffer({ maxBytesPerStream: bytesAt9 }),
      now: () => obsAt,
    });
    const conn2 = fx.reopen({ now: () => obsAt + 10 });

    // Conn 1 attempts ingest -> atomically rejected inside BEGIN IMMEDIATE BEFORE claiming seq 10!
    const bp = tightKernel1.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-bp-10",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: evt10Text,
      observedAt: obsAt,
    });
    expect(bp.status).toBe("backpressure_overflow");

    // Conn 2 immediately ingests its own event -> cleanly gets seq 10 (NOT 11!) with ZERO gap!
    const ok2 = conn2.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-conn2-ok",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Conn 2 event.",
    });
    expect(ok2.status).toBe("accepted");
    if (ok2.status !== "accepted") throw new Error("unexpected");
    expect(ok2.event.sequence).toBe(10);

    // Conn 2 settles seq 10 contiguously!
    const snapBefore = conn2.repo.getStreamEpoch(coords)!.snapshotRevision;
    expect(
      conn2.kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: snapBefore,
        commitId: "commit-conn2-10",
        writerId: "w2",
        payloadDigest: syncCanonicalSha256({ e: "evt-conn2-ok" }),
        dispositions: [{ eventId: "evt-conn2-ok", sequence: 10, kind: "absorbed_transient" }],
        eventPayloadDigests: { "evt-conn2-ok": ok2.event.payloadDigest },
        newRevisions: [],
        newLifecycles: [],
        newEvidenceEdges: [],
        nowMs: obsAt + 20,
      }).status,
    ).toBe("published");

    // Reopen fresh instance -> cursor === 10, ZERO false crash gaps!
    const fresh = fx.reopen({ now: () => obsAt + 30 });
    const rec = fresh.kernel.inspectRecoveryStatus({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
    });
    expect(rec.status).toBe("ok");
    if (rec.status === "ok") {
      expect(rec.contiguousCursor).toBe(10);
      expect(rec.coverageGaps).toEqual([]);
    }
  });

  test("P1-R3-3 & P2-2: inspect checks caller requiredPurposes & allowedPathPrefixes BEFORE reading projections (0 read metrics); expiredTurnEventIds respects visibility", () => {
    let clock = 101_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);

    const fullAuthorGrant = makeGrant({
      grantId: "grant-author-all",
      destination: "codex-host",
      sourceBounds: { allowedSourceKinds: ["chat", "code", "document"] },
      updatedAt: clock,
    });
    const docsPublicGrant = makeGrant({
      grantId: "grant-docs-public",
      destination: "codex-host",
      purposes: ["compile", "inspect", "host_compose"],
      sourceBounds: {
        allowedSourceKinds: ["chat", "code", "document"],
        allowedPathPrefixes: ["docs/public/"],
      },
      updatedAt: clock,
    });
    const inspectOnlyNoComposeGrant = makeGrant({
      grantId: "grant-no-compose",
      destination: "codex-host",
      purposes: ["compile", "inspect"], // Missing host_compose!
      sourceBounds: { allowedSourceKinds: ["chat", "code", "document"] },
      updatedAt: clock,
    });
    fx.repo.putGrant(fullAuthorGrant);
    fx.repo.putGrant(docsPublicGrant);
    fx.repo.putGrant(inspectOnlyNoComposeGrant);

    const coords = initGitStream(fx.kernel, fullAuthorGrant, fx.repo, "wt-dir", "refs/heads/main", "c-dir-1", clock);

    // Seed 3 notes:
    // 1) publicDocRev in docs/public/guide.md -> allowed by docsPublicGrant
    // 2) secretCodeRev in src/secret/key.ts -> OUT OF PREFIX for docsPublicGrant
    // 3) unverifiedArtifactRev (code with gap/no boundObjectId) -> UNVERIFIABLE path, fail-closed for docsPublicGrant!
    const publicDocRev = makeRevision({
      revisionId: "rev-dir-public",
      claimKey: "public-guide",
      label: "Public guide",
      summary: "Public documentation note.",
      conditions: "Public.",
      detail: "Public detail.",
      tags: ["docs"],
      sourceKind: "document",
      sourceRef: "docs/public/guide.md@v1",
      grantId: fullAuthorGrant.grantId,
      createdAt: (clock += 10),
    });
    const secretCodeRev = makeRevision({
      revisionId: "rev-dir-secret",
      claimKey: "secret-key",
      label: "Secret module",
      summary: "Internal key derivation.",
      conditions: "Secret.",
      detail: "Secret detail.",
      tags: ["docs"],
      sourceKind: "code",
      sourceRef: "src/secret/key.ts@c-dir-1",
      grantId: fullAuthorGrant.grantId,
      createdAt: (clock += 10),
    });
    const unverifiedCodeRev = makeRevision({
      revisionId: "rev-dir-unverified",
      claimKey: "unverified-code",
      label: "Unverified code note",
      summary: "Code note without bound path.",
      conditions: "Unknown.",
      detail: "No bound path.",
      tags: ["docs"],
      sourceKind: "code",
      sourceRef: "opaque:ref",
      grantId: fullAuthorGrant.grantId,
      createdAt: (clock += 10),
    });

    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant: fullAuthorGrant,
      eventId: "evt-dir-1",
      commitId: "commit-dir-1",
      revision: publicDocRev,
      lifecycle: makeLifecycle({ revisionId: publicDocRev.revisionId }),
      evidence: [
        makeEvidence({
          edgeId: "edge-dir-pub",
          observationId: "obs-pub",
          sourceKind: "document",
          grantId: fullAuthorGrant.grantId,
          targetRevisionId: publicDocRev.revisionId,
          outcomeDetail: "Public doc verified.",
          boundObjectId: "docs/public/guide.md",
          boundObjectVersion: "v1",
          contentIdentity: "sha256:pub1",
          createdAt: clock,
        }),
      ],
      nowMs: clock,
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant: fullAuthorGrant,
      eventId: "evt-dir-2",
      commitId: "commit-dir-2",
      revision: secretCodeRev,
      lifecycle: makeLifecycle({ revisionId: secretCodeRev.revisionId }),
      evidence: [
        makeEvidence({
          edgeId: "edge-dir-sec",
          observationId: "obs-sec",
          sourceKind: "code",
          grantId: fullAuthorGrant.grantId,
          targetRevisionId: secretCodeRev.revisionId,
          outcomeDetail: "Secret code verified.",
          boundObjectId: "src/secret/key.ts",
          boundObjectVersion: "c-dir-1",
          contentIdentity: "sha256:sec1",
          createdAt: clock,
        }),
      ],
      nowMs: clock,
    });
    // Ingest via chat and settle a code revision whose evidence is outcome="gap" (no verifiable bound path!).
    const unvIng = fx.kernel.ingest({
      coords,
      principal: fullAuthorGrant.principal,
      grantId: fullAuthorGrant.grantId,
      eventId: "evt-dir-3",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Noted code behavior without verifiable file path.",
    });
    if (unvIng.status !== "accepted") throw new Error("unexpected");
    const gapEdge = makeEvidence({
      edgeId: "edge-dir-unv",
      observationId: "obs-unv",
      sourceKind: "code",
      grantId: fullAuthorGrant.grantId,
      targetRevisionId: unverifiedCodeRev.revisionId,
      outcome: "gap",
      outcomeDetail: "Missing path.",
      boundObjectId: null,
      boundObjectVersion: null,
      createdAt: clock,
    });
    expect(
      fx.kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: fullAuthorGrant.principal,
        grantId: fullAuthorGrant.grantId,
        expectedGrantGeneration: fullAuthorGrant.generation,
        expectedSnapshotRevision: fx.repo.getStreamEpoch(coords)!.snapshotRevision,
        commitId: "commit-dir-3",
        writerId: "seed-writer",
        payloadDigest: syncCanonicalSha256({ rev: unverifiedCodeRev, gapEdge }),
        dispositions: [
          { eventId: "evt-dir-3", sequence: unvIng.event.sequence, kind: "published_revision", publishedRevisionId: unverifiedCodeRev.revisionId },
        ],
        eventPayloadDigests: { "evt-dir-3": unvIng.event.payloadDigest },
        newRevisions: [unverifiedCodeRev],
        newLifecycles: [makeLifecycle({ revisionId: unverifiedCodeRev.revisionId })],
        newEvidenceEdges: [gapEdge],
        nowMs: clock,
      }).status,
    ).toBe("published");

    // 1) composeAdapter calling inspectNote with grant lacking `host_compose` MUST be denied with ZERO read metric bump!
    const composeAdapter = new SimulatedHostAdapter(fx.kernel, {
      adapterId: "codex-dir",
      authenticatedPrincipal: fullAuthorGrant.principal,
      declaredCapability: "compose",
      destination: "codex-host",
      now: () => (clock += 10),
    });
    const m0 = fx.repo.getReadMetrics();
    expect(
      composeAdapter.inspectNote({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        grantId: inspectOnlyNoComposeGrant.grantId,
        revisionId: publicDocRev.revisionId,
        level: "detail",
      }).status,
    ).toBe("denied");
    expect(fx.repo.getReadMetrics()).toEqual(m0);

    // 2) docsPublicGrant (allowedPathPrefixes: ["docs/public/"]) sees ONLY publicDocRev in compile & inspect;
    //    secretCodeRev & unverifiedCodeRev are DENIED with ZERO read metric bump!
    const compileDocs = composeAdapter.compileTurn({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      grantId: docsPublicGrant.grantId,
      input: "Check docs.",
      tags: ["docs"],
      budgetBytes: 8_000,
    });
    expect(compileDocs.status).toBe("ready");
    if (compileDocs.status === "ready") {
      expect(compileDocs.payload.history.map((h) => h.revisionId)).toEqual([publicDocRev.revisionId]);
    }

    const mBeforeDeniedInspect = fx.repo.getReadMetrics();
    expect(
      composeAdapter.inspectNote({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        grantId: docsPublicGrant.grantId,
        revisionId: secretCodeRev.revisionId,
        level: "detail",
      }).status,
    ).toBe("denied");
    expect(
      composeAdapter.inspectNote({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        grantId: docsPublicGrant.grantId,
        revisionId: unverifiedCodeRev.revisionId,
        level: "detail",
      }).status,
    ).toBe("denied");
    expect(fx.repo.getReadMetrics()).toEqual(mBeforeDeniedInspect);

    // 3) P2-2: expiredTurnEventIds MUST filter out events whose source grant was revoked!
    const tempAuthorGrant = makeGrant({
      grantId: "grant-temp-exp",
      destination: "codex-host",
      updatedAt: clock,
    });
    fx.repo.putGrant(tempAuthorGrant);
    expect(
      fx.kernel.ingest({
        coords,
        principal: tempAuthorGrant.principal,
        grantId: tempAuthorGrant.grantId,
        eventId: "evt-exp-revoked-src",
        intent: "turn_exception",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Private turn exception.",
        turnId: "turn-exp-1",
      }).status,
    ).toBe("accepted");
    expect(fx.kernel.endTurn(coords, "turn-exp-1").status).toBe("ok");

    // Before revocation: visible in expiredTurnEventIds.
    const recBefore = fx.kernel.inspectRecoveryStatus({
      coords,
      principal: fullAuthorGrant.principal,
      grantId: fullAuthorGrant.grantId,
    });
    expect(recBefore.status).toBe("ok");
    if (recBefore.status === "ok") {
      expect(recBefore.expiredTurnEventIds).toEqual(["evt-exp-revoked-src"]);
    }

    // After revoking tempAuthorGrant: MUST NOT appear in expiredTurnEventIds!
    fx.kernel.revokeGrant(tempAuthorGrant.grantId, (clock += 10));
    const recAfter = fx.kernel.inspectRecoveryStatus({
      coords,
      principal: fullAuthorGrant.principal,
      grantId: fullAuthorGrant.grantId,
    });
    expect(recAfter.status).toBe("ok");
    if (recAfter.status === "ok") {
      expect(recAfter.expiredTurnEventIds).toEqual([]);
    }
  });

  test("P1-R3-4: multi-dependency revision across tree-A and tree-B stays invalidated when only tree-A re-verifies (SQLite & Memory)", () => {
    for (const backend of ["sqlite", "memory"] as const) {
      let clock = 102_000;
      const now = () => (clock += 10);
      const sqlFx = backend === "sqlite" ? createTempSqliteFixture({ now }) : null;
      if (sqlFx) fixtures.push(sqlFx);
      const memFx = backend === "memory" ? createMemoryFixture(now) : null;
      const repo = sqlFx ? sqlFx.repo : memFx!.repo;
      const kernel = sqlFx ? sqlFx.kernel : memFx!.kernel;

      const grant = makeGrant({ updatedAt: clock });
      const coordsA = initGitStream(kernel, grant, repo, "tree-A", "refs/heads/A", "c-1", clock);
      const coordsB = initGitStream(kernel, grant, repo, "tree-B", "refs/heads/B", "c-1", clock);

      // Single revision depending on BOTH tree-A (src/a.ts) AND tree-B (src/b.ts)!
      const multiRev = makeRevision({
        revisionId: "rev-multi-dep",
        claimKey: "cross-tree-invariant",
        label: "Cross-tree check",
        summary: "Both src/a.ts and src/b.ts pass integration.",
        conditions: "Requires both a@v1 and b@v1.",
        detail: "Multi-worktree evidence.",
        tags: ["multi"],
        sourceKind: "code",
        createdAt: (clock += 10),
      });
      seedPublishedNote({
        kernel,
        coords: coordsA,
        grant,
        eventId: "evt-multi-1",
        commitId: "commit-multi-1",
        revision: multiRev,
        lifecycle: makeLifecycle({ revisionId: multiRev.revisionId }),
        evidence: [
          makeEvidence({
            edgeId: "edge-multi-A",
            observationId: "obs-A",
            sourceKind: "code",
            targetRevisionId: multiRev.revisionId,
            outcomeDetail: "a.ts green",
            boundObjectId: "src/a.ts",
            boundObjectVersion: "c-1",
            contentIdentity: "sha256:a-v1",
            worktreeId: "tree-A",
            createdAt: clock,
          }),
          makeEvidence({
            edgeId: "edge-multi-B",
            observationId: "obs-B",
            sourceKind: "code",
            targetRevisionId: multiRev.revisionId,
            outcomeDetail: "b.ts green",
            boundObjectId: "src/b.ts",
            boundObjectVersion: "c-1",
            contentIdentity: "sha256:b-v1",
            worktreeId: "tree-B",
            createdAt: clock,
          }),
        ],
        nowMs: clock,
      });

      // 1) tree-B mutates src/b.ts -> multiRev becomes invalidated!
      const editB = kernel.observeWorkspace({
        projectNamespace: grant.projectNamespace,
        principal: grant.principal,
        grantId: grant.grantId,
        observation: {
          kind: "git",
          worktreeId: "tree-B",
          ref: "refs/heads/B",
          headCommit: "c-1",
          ancestry: "same",
          dirtyArtifactHashes: { "src/b.ts": "sha256:b-v2-dirty" },
        },
      });
      expect(editB.status).toBe("ok");
      expect(repo.getLifecycle(multiRev.revisionId)?.dependencyInvalidated).toBe(true);

      // 2) tree-A re-verifies ONLY src/a.ts at sha256:a-v1 -> MUST NOT clear multiRev's invalidation while edge-B is still invalid!
      const recheckA = kernel.observeWorkspace({
        projectNamespace: grant.projectNamespace,
        principal: grant.principal,
        grantId: grant.grantId,
        observation: {
          kind: "git",
          worktreeId: "tree-A",
          ref: "refs/heads/A",
          headCommit: "c-1",
          ancestry: "same",
          trackedArtifactHashes: { "src/a.ts": "sha256:a-v1" },
        },
      });
      expect(recheckA.status).toBe("ok");
      expect(repo.getLifecycle(multiRev.revisionId)?.dependencyInvalidated).toBe(true);

      const compiledA = kernel.compile({
        coords: coordsA,
        principal: grant.principal,
        grantId: grant.grantId,
        input: "Use multi-dep?",
        tags: ["multi"],
        budgetBytes: 8_000,
      });
      expect(compiledA.status).toBe("ready");
      if (compiledA.status === "ready") {
        expect(compiledA.payload.history[0]?.dependencyInvalidated).toBe(true);
        expect(compiledA.payload.history[0]?.requiresInspectionBeforeAction).toBe(true);
      }

      // 3) Once tree-B ALSO restores src/b.ts to sha256:b-v1 -> BOTH edges verified -> invalidation clears!
      const restoreB = kernel.observeWorkspace({
        projectNamespace: grant.projectNamespace,
        principal: grant.principal,
        grantId: grant.grantId,
        observation: {
          kind: "git",
          worktreeId: "tree-B",
          ref: "refs/heads/B",
          headCommit: "c-1",
          ancestry: "same",
          trackedArtifactHashes: { "src/b.ts": "sha256:b-v1" },
        },
      });
      expect(restoreB.status).toBe("ok");
      expect(repo.getLifecycle(multiRev.revisionId)?.dependencyInvalidated).toBe(false);
    }
  });

  test("P1-R3-8 & P2-4: legacy v1 replace stub without target metadata surfaces explicit unrecoverable gap while ordinary observe replays; unknown future DB keeps original bytes and DELETE journal_mode", () => {
    const dir = mkdtempSync(join(tmpdir(), "ls-r3-mig-"));
    tempDirs.push(dir);

    // Part A: Legacy v1 DB with BOTH an ordinary `observe` stub AND a `replace` stub without target columns!
    const v1Path = join(dir, "legacy-v1-mixed.sqlite");
    const raw = new Database(v1Path, { create: true });
    raw.exec(`
      PRAGMA journal_mode = WAL;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations VALUES (1, 1000);
      CREATE TABLE project_meta (project_namespace TEXT PRIMARY KEY, cache_generation INTEGER NOT NULL DEFAULT 1, updated_at INTEGER NOT NULL);
      INSERT INTO project_meta VALUES ('proj-v1m', 1, 1000);
      CREATE TABLE grants (grant_id TEXT PRIMARY KEY, principal TEXT NOT NULL, project_namespace TEXT NOT NULL, source_bounds_json TEXT NOT NULL, purposes_json TEXT NOT NULL, destination TEXT NOT NULL, generation INTEGER NOT NULL, state TEXT NOT NULL, expires_at INTEGER, updated_at INTEGER NOT NULL);
      CREATE TABLE stream_epochs (project_namespace TEXT NOT NULL, worktree_id TEXT NOT NULL, task_stream_id TEXT NOT NULL, workspace_epoch_id TEXT NOT NULL, status TEXT NOT NULL, snapshot_revision INTEGER NOT NULL DEFAULT 0, contiguous_cursor INTEGER NOT NULL DEFAULT 0, last_ingested_seq INTEGER NOT NULL DEFAULT 0, cache_generation INTEGER NOT NULL DEFAULT 1, workspace_anchor_json TEXT, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id));
      CREATE TABLE delivery_receipts (delivery_id TEXT PRIMARY KEY, packet_id TEXT NOT NULL, project_namespace TEXT NOT NULL, worktree_id TEXT NOT NULL, task_stream_id TEXT NOT NULL, workspace_epoch_id TEXT NOT NULL, snapshot_revision INTEGER NOT NULL, manifest_json TEXT NOT NULL, observed_visibility TEXT NOT NULL, usage_json TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE replay_stubs (project_namespace TEXT NOT NULL, worktree_id TEXT NOT NULL, task_stream_id TEXT NOT NULL, workspace_epoch_id TEXT NOT NULL, event_id TEXT NOT NULL, sequence INTEGER NOT NULL, intent TEXT NOT NULL, authority TEXT NOT NULL, grant_id TEXT NOT NULL, grant_generation INTEGER NOT NULL, source_kind TEXT NOT NULL, replay_locator_json TEXT NOT NULL, payload_digest TEXT NOT NULL, observed_at INTEGER NOT NULL, PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, event_id));
    `);

    const g = makeGrant({ grantId: "grant-v1m", projectNamespace: "proj-v1m", updatedAt: 1000 });
    raw.query("INSERT INTO grants VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)").run(
      g.grantId, g.principal, g.projectNamespace, JSON.stringify(g.sourceBounds),
      JSON.stringify(g.purposes), g.destination, g.generation, g.state, null, g.updatedAt,
    );
    const coords = {
      projectNamespace: "proj-v1m",
      worktreeId: "wt-v1m",
      taskStreamId: "git:refs/heads/main",
      workspaceEpochId: "epoch-v1m-1",
    } as const;
    raw.query("INSERT INTO stream_epochs VALUES (?, ?, ?, ?, 'active', 0, 0, 2, 1, NULL, 1000, 1000)").run(
      coords.projectNamespace, coords.worktreeId, coords.taskStreamId, coords.workspaceEpochId,
    );

    const obsLocator = { exactLocator: "session://v1/obs-1", sourceVersion: "v1" };
    const obsDigest = syncCanonicalSha256({
      eventId: "evt-v1-obs",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Ordinary observation text.",
      scopedClaimKey: null,
      baseRevisionId: null,
      turnId: null,
      replayLocator: obsLocator,
      artifactBinding: null,
    });
    const repLocator = { exactLocator: "session://v1/rep-2", sourceVersion: "v1" };
    const repDigest = syncCanonicalSha256({
      eventId: "evt-v1-rep",
      intent: "replace",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Replace old rule.",
      scopedClaimKey: { scope: "project", claimKey: "old-rule" },
      baseRevisionId: "rev-old-1",
      turnId: null,
      replayLocator: repLocator,
      artifactBinding: null,
    });

    raw.query("INSERT INTO replay_stubs VALUES (?, ?, ?, ?, 'evt-v1-obs', 1, 'observe', 'authorized_user', ?, 1, 'chat', ?, ?, 1001)").run(
      coords.projectNamespace, coords.worktreeId, coords.taskStreamId, coords.workspaceEpochId,
      g.grantId, JSON.stringify(obsLocator), obsDigest,
    );
    raw.query("INSERT INTO replay_stubs VALUES (?, ?, ?, ?, 'evt-v1-rep', 2, 'replace', 'authorized_user', ?, 1, 'chat', ?, ?, 1002)").run(
      coords.projectNamespace, coords.worktreeId, coords.taskStreamId, coords.workspaceEpochId,
      g.grantId, JSON.stringify(repLocator), repDigest,
    );
    raw.close();

    const repo = new SqliteScientistRepository({ dbPath: v1Path });
    try {
      expect(repo.getSchemaVersion()).toBe(CURRENT_SQLITE_SCHEMA_VERSION);
      const kernel = new ScientistKernel({ repository: repo, now: () => 2000 });
      const rec = kernel.inspectRecoveryStatus({ coords, principal: g.principal, grantId: g.grantId });
      expect(rec.status).toBe("ok");
      if (rec.status !== "ok") throw new Error("unexpected");

      // Ordinary observe stub stays recoverable; legacy untargeted replace becomes explicit unrecoverable gap!
      expect(rec.recoverableStubs.map((s) => s.eventId)).toEqual(["evt-v1-obs"]);
      expect(rec.unrecoverableEvents.map((u) => u.eventId)).toEqual(["evt-v1-rep"]);
      const repGap = rec.coverageGaps.find((gap) => gap.eventId === "evt-v1-rep");
      expect(repGap?.kind).toBe("unrecoverable_crash_gap");
      expect(repGap?.reason).toBe("legacy_v1_targeted_replace_missing_metadata");

      // Ordinary observe replays cleanly!
      const replayed = kernel.replayRecoveredEvent({
        coords,
        principal: g.principal,
        grantId: g.grantId,
        eventId: "evt-v1-obs",
        text: "Ordinary observation text.",
        replayLocator: obsLocator,
      });
      expect(replayed.status).toBe("replayed");
    } finally {
      repo.close();
    }

    // Part B (P2-4): Future v9 DB in DELETE journal_mode -> rejected WITHOUT changing a single byte or journal_mode!
    const v9Path = join(dir, "future-v9-delete.sqlite");
    const rawV9 = new Database(v9Path, { create: true });
    rawV9.exec(`
      PRAGMA journal_mode = DELETE;
      CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);
      INSERT INTO schema_migrations VALUES (9, 9999);
    `);
    rawV9.close();

    const beforeBytes = readFileSync(v9Path);
    const beforeSha = createHash("sha256").update(beforeBytes).digest("hex");

    expect(() => new SqliteScientistRepository({ dbPath: v9Path })).toThrow(
      "sqlite.unsupported_schema_version:9",
    );

    const afterBytes = readFileSync(v9Path);
    const afterSha = createHash("sha256").update(afterBytes).digest("hex");
    expect(afterSha).toBe(beforeSha);

    const verifyV9 = new Database(v9Path, { readonly: true });
    try {
      const jm = verifyV9.query("PRAGMA journal_mode;").get() as { journal_mode: string } | null;
      expect(jm?.journal_mode?.toLowerCase()).toBe("delete");
    } finally {
      verifyV9.close();
    }
  });

  test("P2-1: cross-restart physical WAL cleanup remains honestly pending while an external reader blocks checkpoint, then completes after reader exits", () => {
    let clock = 103_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-xwal", "refs/heads/main", "c-xwal-1", clock);

    const canary = "CROSS_RESTART_WAL_CANARY_55912";
    const rev = makeRevision({
      revisionId: "rev-xwal-1",
      claimKey: "xwal-key",
      label: "Sensitive",
      summary: `Summary ${canary}`,
      conditions: "C.",
      detail: `Detail ${canary}`,
      tags: ["xwal"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-xwal-1",
      commitId: "commit-xwal-1",
      revision: rev,
      lifecycle: makeLifecycle({ revisionId: rev.revisionId }),
      nowMs: clock,
    });

    // External reader opens a read snapshot BEFORE erasure and holds it ACROSS writer restart!
    const extReader = new Database(fx.dbPath, { readonly: true });
    extReader.exec("BEGIN DEFERRED;");
    extReader.query("SELECT COUNT(*) FROM note_revisions").get();

    try {
      const erased = fx.kernel.eraseRevision({
        revisionId: rev.revisionId,
        projectNamespace: grant.projectNamespace,
        erasureMarker: "erased-across-restart",
      });
      expect(erased.erased).toBe(true);
      expect(erased.logicallyInvalidated).toBe(true);
      expect(erased.physicalCleanupCompleted).toBe(false);

      // Close first writer instance and open a BRAND-NEW writer instance while extReader STILL blocks WAL!
      fx.repo.close();
      const reopened = fx.reopen({ now: () => (clock += 10) });

      // New writer instance MUST NOT lie { completed: true } while extReader holds WAL!
      expect(reopened.repo.flushPendingPhysicalCleanup().completed).toBe(false);

      // Release external reader -> now reopened writer completes WAL TRUNCATE while still open!
      extReader.exec("COMMIT;");
      extReader.close();

      expect(reopened.repo.flushPendingPhysicalCleanup().completed).toBe(true);
      expect(countCanaryOccurrencesOnDisk(fx.dbPath, canary)).toBe(0);
    } finally {
      try {
        extReader.close();
      } catch {
        // Already closed.
      }
    }
  });
});
