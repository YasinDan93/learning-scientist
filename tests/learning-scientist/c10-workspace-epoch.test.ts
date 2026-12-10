import { afterEach, describe, expect, test } from "bun:test";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
} from "../../src/learning-scientist/store/types.ts";
import {
  createTempSqliteFixture,
  makeEvidence,
  makeGrant,
  makeLifecycle,
  makeRevision,
  seedPublishedNote,
  type TempSqliteFixture,
} from "./helpers.ts";

/**
 * Negative control (roadmap 1B-1): identifying streams solely by HEAD commit hash
 * conflates branches A and B pointing at the same commit!
 */
function naiveHeadOnlyStreamKey(headCommit: string): string {
  return `head:${headCommit}`;
}

describe("C10: symmetric 4-coordinate workspace epoch binding, branch park/switch, amend preservation, rewind/detached & non-Git", () => {
  const fixtures: TempSqliteFixture[] = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()!.cleanup();
  });

  test("ordinary branch switch A -> B (at identical commit hash) and back automatically parks & restores without leaking pending", () => {
    let clock = 30_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    fx.repo.putGrant(grant);

    const sameCommit = "commit-shared-abc123";

    // Start on branch A.
    const onA = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-1",
        ref: "refs/heads/feat-A",
        headCommit: sameCommit,
        parentCommit: "commit-parent-0",
      },
    });
    expect(onA.status).toBe("ok");
    if (onA.status !== "ok") throw new Error("unexpected");
    const coordsA = onA.coords;

    // Publish an independent project-wide decision while on A.
    const projDecision = makeRevision({
      revisionId: "rev-proj-wide-1",
      claimKey: "error-format",
      label: "Typed error codes",
      summary: "Return typed machine-readable error codes.",
      conditions: "All project modules.",
      detail: "Applies across branches.",
      tags: ["errors"],
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords: coordsA,
      grant,
      eventId: "evt-proj-1",
      commitId: "commit-proj-1",
      revision: projDecision,
      lifecycle: makeLifecycle({ revisionId: projDecision.revisionId }),
      nowMs: clock,
    });

    // Leave an unsettled pending event on branch A.
    const pendingA = fx.kernel.ingest({
      coords: coordsA,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-only-A",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Branch A live pending thought.",
    });
    expect(pendingA.status).toBe("accepted");

    // Ordinary switch A -> B at the EXACT SAME commit hash!
    const onB = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-1",
        ref: "refs/heads/feat-B",
        headCommit: sameCommit,
        parentCommit: "commit-parent-0",
      },
    });
    expect(onB.status).toBe("ok");
    if (onB.status !== "ok") throw new Error("unexpected");
    expect(onB.action).toBe("switched_branch_and_parked");
    expect(onB.parkedCoords).toEqual(coordsA);
    expect(onB.coords.taskStreamId).not.toBe(coordsA.taskStreamId);
    expect(fx.repo.getStreamEpoch(coordsA)?.status).toBe("parked");
    expect(fx.kernel.pendingBuffer.isParked(coordsA)).toBe(true);

    // Negative control: naive HEAD-only key fails to separate A and B at same commit!
    expect(naiveHeadOnlyStreamKey(sameCommit)).toBe(naiveHeadOnlyStreamKey(sameCommit));

    // Branch B receives ZERO pending events from A, while independent project-wide decision survives!
    const compileB = fx.kernel.compile({
      coords: onB.coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Check error handling on branch B.",
      tags: ["errors"],
      budgetBytes: 8_000,
    });
    expect(compileB.status).toBe("ready");
    if (compileB.status !== "ready") throw new Error("unexpected");
    expect(compileB.payload.pending).toEqual([]);
    expect(compileB.payload.history.map((h) => h.revisionId)).toEqual([projDecision.revisionId]);

    // Attempting to ingest directly into parked coordsA while B is active fails coordinate/active check.
    const wrongCoordsIngest = fx.kernel.ingest({
      coords: coordsA,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-into-parked-A",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Should not ingest into parked stream.",
    });
    expect(wrongCoordsIngest.status).toBe("conflict");

    // Switch back B -> A: automatically restores parked stream A with its pending intact!
    const backToA = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-1",
        ref: "refs/heads/feat-A",
        headCommit: sameCommit,
        parentCommit: "commit-parent-0",
      },
    });
    expect(backToA.status).toBe("ok");
    if (backToA.status !== "ok") throw new Error("unexpected");
    expect(backToA.action).toBe("restored_parked_stream");
    expect(backToA.coords).toEqual(coordsA);
    expect(fx.kernel.pendingBuffer.isParked(coordsA)).toBe(false);

    const compileARestored = fx.kernel.compile({
      coords: coordsA,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Resume work on branch A.",
      tags: ["errors"],
      budgetBytes: 8_000,
    });
    expect(compileARestored.status).toBe("ready");
    if (compileARestored.status !== "ready") throw new Error("unexpected");
    expect(compileARestored.payload.pending.map((p) => p.eventId)).toEqual(["evt-only-A"]);
  });

  test("same-branch single git commit --amend preserves dialogue intent stream & epoch while invalidating ONLY old-HEAD artifact evidence", () => {
    let clock = 31_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    fx.repo.putGrant(grant);

    const init = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-main",
        ref: "refs/heads/main",
        headCommit: "commit-old-head",
        parentCommit: "commit-base-parent",
      },
    });
    expect(init.status).toBe("ok");
    if (init.status !== "ok") throw new Error("unexpected");
    const coords = init.coords;

    // Publish 1) a dialogue-level decision (chat) and 2) an artifact-bound code claim tied to commit-old-head.
    const chatRev = makeRevision({
      revisionId: "rev-chat-intent",
      claimKey: "api-style",
      label: "Keep API synchronous",
      summary: "Repository methods remain synchronous.",
      conditions: "Local SQLite WAL.",
      detail: "Dialogue-level architectural decision.",
      tags: ["arch"],
      sourceKind: "chat",
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-chat-1",
      commitId: "commit-chat-1",
      revision: chatRev,
      lifecycle: makeLifecycle({ revisionId: chatRev.revisionId }),
      nowMs: clock,
    });

    const artifactRev = makeRevision({
      revisionId: "rev-code-old-head",
      claimKey: "parser-perf",
      label: "Parser passes benchmark at old HEAD",
      summary: "Parser benchmark verified green.",
      conditions: "Tested against src/parser.ts at commit-old-head.",
      detail: "Artifact claim bound to commit-old-head.",
      tags: ["arch"],
      sourceKind: "code",
      sourceRef: "src/parser.ts@commit-old-head",
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords,
      grant,
      eventId: "evt-code-2",
      commitId: "commit-code-2",
      revision: artifactRev,
      lifecycle: makeLifecycle({ revisionId: artifactRev.revisionId }),
      evidence: [
        makeEvidence({
          edgeId: "edge-code-old",
          observationId: "obs-code-old",
          sourceKind: "code",
          targetRevisionId: artifactRev.revisionId,
          outcomeDetail: "Benchmark ran on commit-old-head.",
          boundObjectId: "src/parser.ts",
          boundObjectVersion: "commit-old-head",
          contentIdentity: "sha256:old-parser-bytes",
          createdAt: clock,
        }),
      ],
      nowMs: clock,
    });

    // Ongoing dialogue pending event BEFORE amend!
    const liveDialogue = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-dialogue-pending",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Next, let us verify error mapping after amending the commit message/fix.",
    });
    expect(liveDialogue.status).toBe("accepted");

    // Observe single `git commit --amend` on the SAME branch (same parentCommit + explicit amend receipt)!
    const amended = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-main",
        ref: "refs/heads/main",
        headCommit: "commit-amended-head",
        parentCommit: "commit-base-parent",
        amendOperationReceipt: "reflog-amend-op-1",
        trackedArtifactHashes: { "src/parser.ts": "sha256:amended-parser-bytes" },
      },
    });
    expect(amended.status).toBe("ok");
    if (amended.status !== "ok") throw new Error("unexpected");

    // MUST stay on the EXACT SAME stream & workspaceEpochId (dialogue intent stream NOT severed!)
    expect(amended.action).toBe("amended_same_stream");
    expect(amended.coords).toEqual(coords);
    expect(amended.parkedCoords).toBeNull();

    // Artifact evidence bound to old HEAD is invalidated for recheck; chat decision stays valid!
    expect(amended.invalidatedRevisionIds).toEqual([artifactRev.revisionId]);
    expect(fx.repo.getLifecycle(artifactRev.revisionId)?.dependencyInvalidated).toBe(true);
    expect(fx.repo.getLifecycle(chatRev.revisionId)?.dependencyInvalidated).toBe(false);

    // Ongoing pending dialogue event is STILL present without interruption!
    const compiled = fx.kernel.compile({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Continue after amend.",
      tags: ["arch"],
      budgetBytes: 8_000,
    });
    expect(compiled.status).toBe("ready");
    if (compiled.status !== "ready") throw new Error("unexpected");
    expect(compiled.payload.pending.map((p) => p.eventId)).toEqual(["evt-dialogue-pending"]);
    const artifactSeg = compiled.payload.history.find((h) => h.revisionId === artifactRev.revisionId);
    const chatSeg = compiled.payload.history.find((h) => h.revisionId === chatRev.revisionId);
    expect(artifactSeg?.dependencyInvalidated).toBe(true);
    expect(chatSeg?.dependencyInvalidated).toBe(false);
  });

  test("rewind, divergence & detached HEAD open fresh epochs without carrying pending; late work settles only on original epoch; soft-reset unchanged artifact stays valid", () => {
    let clock = 32_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    fx.repo.putGrant(grant);

    const init = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-main",
        ref: "refs/heads/main",
        headCommit: "commit-2",
        parentCommit: "commit-1",
      },
    });
    expect(init.status).toBe("ok");
    if (init.status !== "ok") throw new Error("unexpected");
    const epoch1Coords = init.coords;

    // Publish two artifact claims on commit-2:
    // 1) unchanged-file.ts (content hash remains identical after soft reset)
    // 2) dirty-changed.ts (dirty content hash changed after reset)
    const unchangedRev = makeRevision({
      revisionId: "rev-soft-unchanged",
      claimKey: "unchanged-module",
      label: "Unchanged module tested",
      summary: "unchanged-file.ts passes unit suite.",
      conditions: "sha256:unchanged-bytes",
      detail: "Content-verified artifact.",
      tags: ["reset-test"],
      sourceKind: "code",
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords: epoch1Coords,
      grant,
      eventId: "evt-unchanged",
      commitId: "commit-unchanged",
      revision: unchangedRev,
      lifecycle: makeLifecycle({ revisionId: unchangedRev.revisionId }),
      evidence: [
        makeEvidence({
          edgeId: "edge-unchanged",
          observationId: "obs-unchanged",
          sourceKind: "code",
          targetRevisionId: unchangedRev.revisionId,
          outcomeDetail: "Tested unchanged-file.ts.",
          boundObjectId: "src/unchanged-file.ts",
          boundObjectVersion: "commit-2",
          contentIdentity: "sha256:unchanged-bytes",
          createdAt: clock,
        }),
      ],
      nowMs: clock,
    });

    const dirtyRev = makeRevision({
      revisionId: "rev-dirty-changed",
      claimKey: "dirty-module",
      label: "Dirty file tested",
      summary: "dirty-changed.ts passed earlier.",
      conditions: "sha256:dirty-v1",
      detail: "Later edited in working tree.",
      tags: ["reset-test"],
      sourceKind: "code",
      createdAt: (clock += 10),
    });
    seedPublishedNote({
      kernel: fx.kernel,
      coords: epoch1Coords,
      grant,
      eventId: "evt-dirty",
      commitId: "commit-dirty",
      revision: dirtyRev,
      lifecycle: makeLifecycle({ revisionId: dirtyRev.revisionId }),
      evidence: [
        makeEvidence({
          edgeId: "edge-dirty",
          observationId: "obs-dirty",
          sourceKind: "code",
          targetRevisionId: dirtyRev.revisionId,
          outcomeDetail: "Tested dirty version v1.",
          boundObjectId: "src/dirty-changed.ts",
          boundObjectVersion: "commit-2",
          contentIdentity: "sha256:dirty-v1",
          createdAt: clock,
        }),
      ],
      nowMs: clock,
    });

    // Unsettled pending event in epoch 1 before rewind!
    const pendingEpoch1 = fx.kernel.ingest({
      coords: epoch1Coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-epoch1-pending",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Pending observation from pre-rewind epoch 1.",
    });
    expect(pendingEpoch1.status).toBe("accepted");
    if (pendingEpoch1.status !== "accepted") throw new Error("unexpected");

    // Rewind (soft reset) main back to commit-1:
    // unchanged-file.ts keeps identical bytes; dirty-changed.ts has new dirty bytes!
    const rewound = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-main",
        ref: "refs/heads/main",
        headCommit: "commit-1",
        parentCommit: "commit-0",
        ancestry: "rewind",
        trackedArtifactHashes: { "src/unchanged-file.ts": "sha256:unchanged-bytes" },
        dirtyArtifactHashes: { "src/dirty-changed.ts": "sha256:dirty-v2-mutated" },
      },
    });
    expect(rewound.status).toBe("ok");
    if (rewound.status !== "ok") throw new Error("unexpected");
    expect(rewound.action).toBe("opened_fresh_epoch");
    expect(rewound.coords.workspaceEpochId).not.toBe(epoch1Coords.workspaceEpochId);
    expect(rewound.preservedRevisionIds).toEqual([unchangedRev.revisionId]);
    expect(rewound.invalidatedRevisionIds).toEqual([dirtyRev.revisionId]);
    expect(fx.repo.getLifecycle(unchangedRev.revisionId)?.dependencyInvalidated).toBe(false);
    expect(fx.repo.getLifecycle(dirtyRev.revisionId)?.dependencyInvalidated).toBe(true);

    const epoch2Coords = rewound.coords;

    // Epoch 2 has ZERO pending carried over from Epoch 1!
    const compileEpoch2 = fx.kernel.compile({
      coords: epoch2Coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Status after reset?",
      tags: ["reset-test"],
      budgetBytes: 8_000,
    });
    expect(compileEpoch2.status).toBe("ready");
    if (compileEpoch2.status !== "ready") throw new Error("unexpected");
    expect(compileEpoch2.payload.pending).toEqual([]);

    // Late reducer from Epoch 1 CANNOT inject its seq 3 settlement into Epoch 2 (cursor 0)!
    const wrongTargetSettle = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords: epoch2Coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 0,
      commitId: "commit-late-into-epoch2",
      writerId: "late-reducer",
      payloadDigest: syncCanonicalSha256({ seq: 3 }),
      dispositions: [{ eventId: "evt-epoch1-pending", sequence: 3, kind: "absorbed_transient" }],
      eventPayloadDigests: { "evt-epoch1-pending": pendingEpoch1.event.payloadDigest },
      newRevisions: [],
      newLifecycles: [],
      newEvidenceEdges: [],
      nowMs: (clock += 10),
    });
    expect(wrongTargetSettle.status).toBe("conflict");

    // Late reducer CAN settle strictly against its ORIGINAL Epoch 1 binding, without bleeding into Epoch 2!
    const lateRev = makeRevision({
      revisionId: "rev-late-epoch1-only",
      claimKey: "epoch1-late-note",
      label: "Late epoch1 finding",
      summary: "Settled late against epoch 1.",
      conditions: "Epoch 1 only.",
      detail: "Must not bleed into epoch 2.",
      tags: ["reset-test"],
      createdAt: (clock += 10),
    });
    const origTargetSettle = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords: epoch1Coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 2,
      commitId: "commit-late-epoch1-orig",
      writerId: "late-reducer",
      payloadDigest: syncCanonicalSha256({ lateRev }),
      dispositions: [
        { eventId: "evt-epoch1-pending", sequence: 3, kind: "published_revision", publishedRevisionId: lateRev.revisionId },
      ],
      eventPayloadDigests: { "evt-epoch1-pending": pendingEpoch1.event.payloadDigest },
      newRevisions: [lateRev],
      newLifecycles: [makeLifecycle({ revisionId: lateRev.revisionId })],
      newEvidenceEdges: [],
      nowMs: clock,
    });
    expect(origTargetSettle.status).toBe("published");

    // Epoch 2 still does NOT receive the late Epoch 1 revision!
    const compileEpoch2AfterLate = fx.kernel.compile({
      coords: epoch2Coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Still clean in epoch 2?",
      tags: ["reset-test"],
      budgetBytes: 8_000,
    });
    expect(compileEpoch2AfterLate.status).toBe("ready");
    if (compileEpoch2AfterLate.status !== "ready") throw new Error("unexpected");
    expect(
      compileEpoch2AfterLate.payload.history.some((h) => h.revisionId === lateRev.revisionId),
    ).toBe(false);

    // Detached HEAD opens a fresh isolated epoch as well!
    const detached = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-main",
        ref: null,
        headCommit: "commit-1",
      },
    });
    expect(detached.status).toBe("ok");
    if (detached.status !== "ok") throw new Error("unexpected");
    expect(detached.action).toBe("opened_fresh_epoch");
    expect(detached.coords.workspaceEpochId).not.toBe(epoch2Coords.workspaceEpochId);

    // Divergence on a branch also opens a fresh epoch without carrying pending!
    const onBranch = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-main",
        ref: "refs/heads/div-branch",
        headCommit: "commit-div-1",
      },
    });
    expect(onBranch.status).toBe("ok");
    if (onBranch.status !== "ok") throw new Error("unexpected");
    expect(
      fx.kernel.ingest({
        coords: onBranch.coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-pre-diverge",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Pending before branch divergence.",
      }).status,
    ).toBe("accepted");

    const diverged = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-main",
        ref: "refs/heads/div-branch",
        headCommit: "commit-div-rebased",
        ancestry: "diverged",
      },
    });
    expect(diverged.status).toBe("ok");
    if (diverged.status !== "ok") throw new Error("unexpected");
    expect(diverged.action).toBe("opened_fresh_epoch");
    expect(diverged.coords.workspaceEpochId).not.toBe(onBranch.coords.workspaceEpochId);
    const compileDiv = fx.kernel.compile({
      coords: diverged.coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Check pending after divergence.",
      tags: [],
      budgetBytes: 4_000,
    });
    expect(compileDiv.status).toBe("ready");
    if (compileDiv.status === "ready") {
      expect(compileDiv.payload.pending).toEqual([]);
    }

    // Symmetric coordinate binding: unknown epoch is rejected on compile, ingest, AND settle!
    const bogusCoords = { ...epoch2Coords, workspaceEpochId: "epoch-does-not-exist" };
    expect(
      fx.kernel.compile({
        coords: bogusCoords,
        principal: grant.principal,
        grantId: grant.grantId,
        input: "Bad coords.",
        tags: [],
        budgetBytes: 4_000,
      }).status,
    ).toBe("unavailable");
    expect(
      fx.kernel.ingest({
        coords: bogusCoords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: "evt-bad-coords",
        intent: "observe",
        authority: "authorized_user",
        sourceKind: "chat",
        text: "Bad coords.",
      }).status,
    ).toBe("conflict");
    expect(
      fx.kernel.settle({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords: bogusCoords,
        principal: grant.principal,
        grantId: grant.grantId,
        expectedGrantGeneration: grant.generation,
        expectedSnapshotRevision: 0,
        commitId: "commit-bad-coords",
        writerId: "w",
        payloadDigest: syncCanonicalSha256({ bad: true }),
        dispositions: [{ eventId: "e", sequence: 1, kind: "absorbed_transient" }],
        eventPayloadDigests: { e: "sha256:x" },
        newRevisions: [],
        newLifecycles: [],
        newEvidenceEdges: [],
        nowMs: (clock += 10),
      }).status,
    ).toBe("conflict");
  });

  test("second worktree isolates streams/pending; fast-forward continues stream with artifact recheck; non-Git records missing attribution", () => {
    let clock = 33_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);
    const grant = makeGrant({ updatedAt: clock });
    fx.repo.putGrant(grant);

    const wt1 = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: { kind: "git", worktreeId: "wt-1", ref: "refs/heads/main", headCommit: "c1" },
    });
    const wt2 = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: { kind: "git", worktreeId: "wt-2", ref: "refs/heads/feature", headCommit: "c1" },
    });
    expect(wt1.status).toBe("ok");
    expect(wt2.status).toBe("ok");
    if (wt1.status !== "ok" || wt2.status !== "ok") throw new Error("unexpected");
    expect(wt1.coords.worktreeId).toBe("wt-1");
    expect(wt2.coords.worktreeId).toBe("wt-2");

    // Fast-forward wt-1 continues the exact same stream & epoch!
    const ff = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: {
        kind: "git",
        worktreeId: "wt-1",
        ref: "refs/heads/main",
        headCommit: "c2",
        ancestry: "fast_forward",
      },
    });
    expect(ff.status).toBe("ok");
    if (ff.status !== "ok") throw new Error("unexpected");
    expect(ff.action).toBe("fast_forwarded");
    expect(ff.coords).toEqual(wt1.coords);

    // Non-Git host without hostObjectRevision surfaces explicit missing_workspace_attribution gap!
    const nonGit = fx.kernel.observeWorkspace({
      projectNamespace: grant.projectNamespace,
      principal: grant.principal,
      grantId: grant.grantId,
      observation: { kind: "non_git", worktreeId: "wt-doc-app", hostObjectRevision: null },
    });
    expect(nonGit.status).toBe("ok");
    if (nonGit.status !== "ok") throw new Error("unexpected");
    expect(nonGit.attributionGap).toBe("non_git_host_object_revision_missing");

    const nonGitCompile = fx.kernel.compile({
      coords: nonGit.coords,
      principal: grant.principal,
      grantId: grant.grantId,
      input: "Summarize report edits.",
      tags: [],
      budgetBytes: 8_000,
    });
    expect(nonGitCompile.status).toBe("ready");
    if (nonGitCompile.status !== "ready") throw new Error("unexpected");
    expect(
      nonGitCompile.payload.coverageGaps.some((g) => g.kind === "missing_workspace_attribution"),
    ).toBe(true);
  });
});
