// r11 O1.11 internal tests (handoff §3.6).
// Verifies InMemoryScientistRepository and SqliteScientistRepository parity across R-1, R-2, R-3,
// R-4, and R-5 (including disputed confirmed entries, erased confirmed entries, multi-proposal
// rejection, cross-stream fallback, and read-only recovery without DB mutation).
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { InMemoryScientistRepository } from "../../src/learning-scientist/store/memory-repository.ts";
import type { ScientistRepository } from "../../src/learning-scientist/store/repository.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type EventDisposition,
  type GrantRecord,
  type NoteRevisionRecord,
  type RecallLifecycleRecord,
  type WorkspaceCoordinates,
} from "../../src/learning-scientist/store/types.ts";
import { removeDirWithRetry } from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 10, 14, 0, 0);
const NS = "proj-o111-parity";
const GRANT_ID = `grant-${NS}`;
const PRINCIPAL = "owner";

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    removeDirWithRetry(tempDirs.pop()!);
  }
});

interface RepoHarness {
  readonly kind: "memory" | "sqlite";
  readonly repo: ScientistRepository;
  readonly coords: WorkspaceCoordinates;
  readonly close: () => void;
}

function makeHarness(kind: "memory" | "sqlite", tag: string): RepoHarness {
  const coords: WorkspaceCoordinates = {
    projectNamespace: NS,
    worktreeId: "wt-main",
    taskStreamId: "stream-main",
    workspaceEpochId: "epoch-1",
  };
  let repo: ScientistRepository;
  let close = (): void => {};
  if (kind === "memory") {
    repo = new InMemoryScientistRepository();
  } else {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), `o111-int-${tag}-`)));
    tempDirs.push(dir);
    const sqlRepo = new SqliteScientistRepository({ dbPath: join(dir, "notebook.sqlite") });
    repo = sqlRepo;
    close = () => sqlRepo.close();
  }

  const grant: GrantRecord = {
    grantId: GRANT_ID,
    principal: PRINCIPAL,
    projectNamespace: NS,
    sourceBounds: {
      allowedSourceKinds: ["chat", "code", "document", "local_witness", "tool_result"],
    },
    purposes: ["compile", "inspect", "ingest", "settle", "correct", "host_compose", "host_supplement"],
    destination: "mcp-host",
    generation: 1,
    state: "active",
    updatedAt: NOW,
  };
  repo.putGrant(grant);
  repo.ensureStreamEpoch({ coords, workspaceAnchor: null, nowMs: NOW });
  return { kind, repo, coords, close };
}

let seqCounter = 0;

function publishRevision(
  repo: ScientistRepository,
  coords: WorkspaceCoordinates,
  opts: {
    readonly revisionId: string;
    readonly claimKey: string;
    readonly summary: string;
    readonly validity: NoteRevisionRecord["validity"];
    readonly supersededTargetRevisionId?: string | null;
    readonly exposure?: RecallLifecycleRecord["exposure"];
    readonly createdAt: number;
  },
): void {
  const n = ++seqCounter;
  const eventId = `evt-${opts.revisionId}-${n}`;
  const commitId = `commit-${opts.revisionId}-${n}`;
  const payloadDigest = syncCanonicalSha256({ eventId, rev: opts.revisionId, summary: opts.summary });

  const claimed = repo.claimIngestSequence({
    coords,
    principal: PRINCIPAL,
    grantId: GRANT_ID,
    eventId,
    intent: opts.supersededTargetRevisionId ? "replace" : "observe",
    authority: opts.validity === "proposed" ? "quoted_data" : "authorized_user",
    sourceKind: "chat",
    payloadDigest,
    nowMs: opts.createdAt,
  });
  expect(claimed.status).toBe("claimed");
  if (claimed.status !== "claimed") {
    throw new Error(`unexpected claim status: ${claimed.status}`);
  }

  const rev: NoteRevisionRecord = {
    revisionId: opts.revisionId,
    parentRevisionId: null,
    supersededTargetRevisionId: opts.supersededTargetRevisionId ?? null,
    scope: "project",
    projectNamespace: coords.projectNamespace,
    claimKey: opts.claimKey,
    kind: "decision",
    effectiveContent: {
      label: opts.revisionId,
      summary: opts.summary,
      conditions: "Within this project.",
      detail: opts.summary,
      tags: ["session", "policy"],
    },
    applicability: "Within this project.",
    validity: opts.validity,
    trustTier: opts.validity === "proposed" ? "proposal" : "confirmed",
    provenance: {
      sourceKind: "chat",
      sourceRef: `test://${eventId}`,
      observedAt: opts.createdAt,
      originatingTaskId: `task-${n}`,
    },
    grantId: GRANT_ID,
    grantGeneration: 1,
    createdAt: opts.createdAt,
  };

  const lc: RecallLifecycleRecord = {
    revisionId: opts.revisionId,
    projectNamespace: coords.projectNamespace,
    scope: "project",
    exposure: opts.exposure ?? "detail",
    retentionState: "active",
    dependencyInvalidated: false,
    invalidationReason: null,
    erasureMarker: null,
    updatedAt: opts.createdAt,
  };

  const dispositions: EventDisposition[] = [
    {
      eventId,
      sequence: claimed.sequence,
      kind: "published_revision",
      publishedRevisionId: opts.revisionId,
    },
  ];
  const stream = repo.getStreamEpoch(coords)!;
  const commitDigest = syncCanonicalSha256({ commitId, dispositions, newRevisions: [rev] });
  const settled = repo.commitSettlement({
    schemaVersion: PROTOCOL_SCHEMA_VERSION,
    coords,
    principal: PRINCIPAL,
    grantId: GRANT_ID,
    expectedGrantGeneration: 1,
    expectedSnapshotRevision: stream.snapshotRevision,
    commitId,
    writerId: "o111-test",
    dispositions,
    payloadDigest: commitDigest,
    eventPayloadDigests: { [eventId]: payloadDigest },
    newRevisions: [rev],
    newLifecycles: [lc],
    newEvidenceEdges: [],
    nowMs: opts.createdAt,
  });
  expect(settled.status).toBe("published");
}

function readWinnerByKey(
  repo: ScientistRepository,
  coords: WorkspaceCoordinates,
  nowMs: number,
): Record<string, { readonly revisionId: string; readonly validity: NoteRevisionRecord["validity"] }> {
  const res = repo.acquireReadView({
    coords,
    principal: PRINCIPAL,
    grantId: GRANT_ID,
    requiredPurpose: "host_compose",
    nowMs,
  });
  expect(res.ok).toBe(true);
  if (!res.ok) throw new Error(`acquireReadView failed: ${res.reason}`);
  try {
    const out: Record<
      string,
      { readonly revisionId: string; readonly validity: NoteRevisionRecord["validity"] }
    > = {};
    for (const entry of res.view.revisionIndex) {
      out[entry.claimKey] = { revisionId: entry.revisionId, validity: entry.validity };
    }
    return out;
  } finally {
    repo.releaseReadView(res.view.pinId);
  }
}

describe("r11 O1.11 memory vs SQLite repository parity", () => {
  test("O111-INT-01 R-1/R-4/R-6: open proposals never displace readable confirmed (supported or disputed) entries; erased confirmed allows proposal; confirmation replaces old decision", () => {
    const results: Array<Record<string, unknown>> = [];
    for (const kind of ["memory", "sqlite"] as const) {
      const h = makeHarness(kind, "01");
      try {
        // 1. Supported confirmed decision + open proposal -> confirmed wins.
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-d1",
          claimKey: "k.supported",
          summary: "Confirmed rule 14d.",
          validity: "supported_in_context",
          createdAt: NOW + 1,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-p1",
          claimKey: "k.supported",
          summary: "Unverified proposal 30d.",
          validity: "proposed",
          createdAt: NOW + 2,
        });

        // 2. Disputed confirmed entry (validity !== "proposed") + open proposal -> disputed wins.
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-disp",
          claimKey: "k.disputed",
          summary: "Disputed rule.",
          validity: "disputed",
          createdAt: NOW + 3,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-p-disp",
          claimKey: "k.disputed",
          summary: "Proposal on disputed key.",
          validity: "proposed",
          createdAt: NOW + 4,
        });

        // 3. Erased confirmed entry + open proposal -> proposal wins (confirmed is no longer readable).
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-erased",
          claimKey: "k.erased",
          summary: "Old erased decision.",
          validity: "supported_in_context",
          createdAt: NOW + 5,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-p-erased",
          claimKey: "k.erased",
          summary: "Open proposal after erasure.",
          validity: "proposed",
          createdAt: NOW + 6,
        });
        const erased = h.repo.eraseRevision({
          revisionId: "rev-erased",
          projectNamespace: NS,
          erasureMarker: "user_erased",
          nowMs: NOW + 7,
        });
        expect(erased.erased).toBe(true);

        const beforeConfirm = readWinnerByKey(h.repo, h.coords, NOW + 8);
        expect(beforeConfirm).toEqual({
          "k.supported": { revisionId: "rev-d1", validity: "supported_in_context" },
          "k.disputed": { revisionId: "rev-disp", validity: "disputed" },
          "k.erased": { revisionId: "rev-p-erased", validity: "proposed" },
        });

        // 4. Confirming rev-p1 (superseding rev-p1 with supported_in_context) replaces rev-d1.
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-c1",
          claimKey: "k.supported",
          summary: "Confirmed 30d.",
          validity: "supported_in_context",
          supersededTargetRevisionId: "rev-p1",
          createdAt: NOW + 9,
        });
        const afterConfirm = readWinnerByKey(h.repo, h.coords, NOW + 10);
        expect(afterConfirm["k.supported"]).toEqual({
          revisionId: "rev-c1",
          validity: "supported_in_context",
        });

        results.push({ beforeConfirm, afterConfirm });
      } finally {
        h.close();
      }
    }
    expect(results[0]).toEqual(results[1]);
  });

  test("O111-INT-02 R-2/R-3/R-6: proposal rejection records never displace confirmed decisions or other open proposals, and leave rejected-only keys empty", () => {
    const results: Array<Record<string, unknown>> = [];
    for (const kind of ["memory", "sqlite"] as const) {
      const h = makeHarness(kind, "02");
      try {
        // 1. Confirmed decision + proposal + rejection record -> confirmed decision remains.
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-dec",
          claimKey: "k.dec-reject",
          summary: "Keep 14 days.",
          validity: "supported_in_context",
          createdAt: NOW + 1,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-prop-a",
          claimKey: "k.dec-reject",
          summary: "Maybe 30 days.",
          validity: "proposed",
          createdAt: NOW + 2,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-rej-a",
          claimKey: "k.dec-reject",
          summary: "Rejected proposal.",
          validity: "superseded",
          supersededTargetRevisionId: "rev-prop-a",
          exposure: "archived",
          createdAt: NOW + 3,
        });

        // 2. Two proposals without a decision; rejecting P1 keeps P2 visible.
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-p1",
          claimKey: "k.two-props-rej-first",
          summary: "Proposal 1.",
          validity: "proposed",
          createdAt: NOW + 4,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-p2",
          claimKey: "k.two-props-rej-first",
          summary: "Proposal 2.",
          validity: "proposed",
          createdAt: NOW + 5,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-rej-p1",
          claimKey: "k.two-props-rej-first",
          summary: "Rejected P1.",
          validity: "superseded",
          supersededTargetRevisionId: "rev-p1",
          exposure: "archived",
          createdAt: NOW + 6,
        });

        // 3. Two proposals without a decision; rejecting P2 keeps P1 visible.
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-q1",
          claimKey: "k.two-props-rej-second",
          summary: "Proposal Q1.",
          validity: "proposed",
          createdAt: NOW + 7,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-q2",
          claimKey: "k.two-props-rej-second",
          summary: "Proposal Q2.",
          validity: "proposed",
          createdAt: NOW + 8,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-rej-q2",
          claimKey: "k.two-props-rej-second",
          summary: "Rejected Q2.",
          validity: "superseded",
          supersededTargetRevisionId: "rev-q2",
          exposure: "archived",
          createdAt: NOW + 9,
        });

        // 4. Single proposal rejected with no decision -> key absent from recall.
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-only-prop",
          claimKey: "k.only-rejected",
          summary: "Lone proposal.",
          validity: "proposed",
          createdAt: NOW + 10,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-rej-only",
          claimKey: "k.only-rejected",
          summary: "Rejected lone proposal.",
          validity: "superseded",
          supersededTargetRevisionId: "rev-only-prop",
          exposure: "archived",
          createdAt: NOW + 11,
        });

        const winners = readWinnerByKey(h.repo, h.coords, NOW + 12);
        expect(winners).toEqual({
          "k.dec-reject": { revisionId: "rev-dec", validity: "supported_in_context" },
          "k.two-props-rej-first": { revisionId: "rev-p2", validity: "proposed" },
          "k.two-props-rej-second": { revisionId: "rev-q1", validity: "proposed" },
        });
        expect("k.only-rejected" in winners).toBe(false);
        results.push(winners);
      } finally {
        h.close();
      }
    }
    expect(results[0]).toEqual(results[1]);
  });

  test("O111-INT-03 R-1/R-2/R-3/R-6: cross-stream fallback preserves confirmed precedence and newest confirmed revision identically", () => {
    const results: Array<Record<string, unknown>> = [];
    for (const kind of ["memory", "sqlite"] as const) {
      const h = makeHarness(kind, "03");
      try {
        // Stream A writes D1, D2, open P1, and rejected P2/R2 on k.cross, plus standalone proposal on k.prop-only.
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-a-d1",
          claimKey: "k.cross",
          summary: "7 days.",
          validity: "supported_in_context",
          createdAt: NOW + 1,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-a-d2",
          claimKey: "k.cross",
          summary: "14 days.",
          validity: "supported_in_context",
          createdAt: NOW + 2,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-a-p1",
          claimKey: "k.cross",
          summary: "Maybe 30 days.",
          validity: "proposed",
          createdAt: NOW + 3,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-a-p2",
          claimKey: "k.cross",
          summary: "Maybe 60 days.",
          validity: "proposed",
          createdAt: NOW + 4,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-a-r2",
          claimKey: "k.cross",
          summary: "Rejected 60 days.",
          validity: "superseded",
          supersededTargetRevisionId: "rev-a-p2",
          exposure: "archived",
          createdAt: NOW + 5,
        });
        publishRevision(h.repo, h.coords, {
          revisionId: "rev-a-solo-prop",
          claimKey: "k.prop-only",
          summary: "Unverified standalone idea.",
          validity: "proposed",
          createdAt: NOW + 6,
        });

        // Fresh Stream B with no snapshot yet sees D2 on k.cross and solo proposal on k.prop-only.
        const coordsB: WorkspaceCoordinates = {
          projectNamespace: NS,
          worktreeId: "wt-branch-b",
          taskStreamId: "stream-b",
          workspaceEpochId: "epoch-2",
        };
        h.repo.ensureStreamEpoch({ coords: coordsB, workspaceAnchor: null, nowMs: NOW + 7 });
        const fromEmptyB = readWinnerByKey(h.repo, coordsB, NOW + 8);
        expect(fromEmptyB).toEqual({
          "k.cross": { revisionId: "rev-a-d2", validity: "supported_in_context" },
          "k.prop-only": { revisionId: "rev-a-solo-prop", validity: "proposed" },
        });

        // Even if Stream B publishes its own open proposal on k.cross, Stream A's confirmed D2 still wins.
        publishRevision(h.repo, coordsB, {
          revisionId: "rev-b-prop",
          claimKey: "k.cross",
          summary: "Stream B unverified proposal.",
          validity: "proposed",
          createdAt: NOW + 9,
        });
        const fromProposedB = readWinnerByKey(h.repo, coordsB, NOW + 10);
        expect(fromProposedB).toEqual({
          "k.cross": { revisionId: "rev-a-d2", validity: "supported_in_context" },
          "k.prop-only": { revisionId: "rev-a-solo-prop", validity: "proposed" },
        });

        results.push({ fromEmptyB, fromProposedB });
      } finally {
        h.close();
      }
    }
    expect(results[0]).toEqual(results[1]);
  });

  test("O111-INT-04 R-5: read-time recovery leaves stored SQLite revisions and snapshots untouched", () => {
    const h = makeHarness("sqlite", "04");
    try {
      publishRevision(h.repo, h.coords, {
        revisionId: "rev-d1",
        claimKey: "k.recover",
        summary: "Confirmed rule.",
        validity: "supported_in_context",
        createdAt: NOW + 1,
      });
      publishRevision(h.repo, h.coords, {
        revisionId: "rev-p1",
        claimKey: "k.recover",
        summary: "Rejected proposal.",
        validity: "proposed",
        createdAt: NOW + 2,
      });
      publishRevision(h.repo, h.coords, {
        revisionId: "rev-r1",
        claimKey: "k.recover",
        summary: "Rejection archive.",
        validity: "superseded",
        supersededTargetRevisionId: "rev-p1",
        exposure: "archived",
        createdAt: NOW + 3,
      });

      const snapBefore = h.repo.getLatestSnapshot(h.coords);
      const revBefore = ["rev-d1", "rev-p1", "rev-r1"].map((id) => h.repo.getRevision(id));

      const winners = readWinnerByKey(h.repo, h.coords, NOW + 4);
      expect(winners).toEqual({
        "k.recover": { revisionId: "rev-d1", validity: "supported_in_context" },
      });

      // Stored snapshot and revisions remain byte-for-byte identical.
      expect(h.repo.getLatestSnapshot(h.coords)).toEqual(snapBefore);
      expect(["rev-d1", "rev-p1", "rev-r1"].map((id) => h.repo.getRevision(id))).toEqual(revBefore);
    } finally {
      h.close();
    }
  });
});
