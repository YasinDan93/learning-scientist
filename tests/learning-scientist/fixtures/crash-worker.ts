import { SimulatedHostAdapter } from "../../../src/learning-scientist/host/adapter-seam.ts";
import { ScientistKernel } from "../../../src/learning-scientist/kernel.ts";
import { SqliteScientistRepository } from "../../../src/learning-scientist/store/sqlite-repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type GrantRecord,
  type NoteRevisionRecord,
  type RecallLifecycleRecord,
} from "../../../src/learning-scientist/store/types.ts";

/**
 * Real child-process crash worker (C04):
 * Opens a file-backed SQLite WAL database in an isolated OS process, publishes a base decision,
 * delivers Turn 1 through SimulatedHostAdapter("codex-cli"), ingests a replayable targeted
 * correction plus a RAM-only observation, prints coordinates/metadata as JSON, and exits
 * abruptly with code 137 BEFORE closing SQLite or settling pending work!
 */
const dbPath = Bun.argv[2];
const rawCanary = Bun.argv[3];
const replacementText = Bun.argv[4];
if (!dbPath || !rawCanary || !replacementText) {
  process.exit(2);
}

const repo = new SqliteScientistRepository({ dbPath });
const kernel = new ScientistKernel({ repository: repo });

const grant: GrantRecord = {
  grantId: "grant-subproc-1",
  principal: "local-owner",
  projectNamespace: "proj-subproc",
  sourceBounds: { allowedSourceKinds: ["chat", "code", "document", "local_witness", "tool_result"] },
  purposes: ["compile", "inspect", "ingest", "settle", "correct", "host_compose", "host_supplement"],
  destination: "codex-local",
  generation: 1,
  state: "active",
  expiresAt: null,
  updatedAt: 100_000,
};
repo.putGrant(grant);

const obs = kernel.observeWorkspace({
  projectNamespace: grant.projectNamespace,
  principal: grant.principal,
  grantId: grant.grantId,
  observation: {
    kind: "git",
    worktreeId: "wt-subproc",
    ref: "refs/heads/main",
    headCommit: "commit-subproc-1",
  },
  nowMs: 100_010,
});
if (obs.status !== "ok") process.exit(3);
const coords = obs.coords;

// Publish base decision at seq 1.
const seedIngest = kernel.ingest({
  coords,
  principal: grant.principal,
  grantId: grant.grantId,
  eventId: "evt-sub-1",
  intent: "observe",
  authority: "authorized_user",
  sourceKind: "chat",
  text: "Base rule: group by order.",
  observedAt: 100_020,
});
if (seedIngest.status !== "accepted") process.exit(4);

const baseRev: NoteRevisionRecord = {
  revisionId: "rev-sub-base",
  parentRevisionId: null,
  supersededTargetRevisionId: null,
  scope: "project",
  projectNamespace: grant.projectNamespace,
  claimKey: "subproc-grouping",
  kind: "decision",
  effectiveContent: {
    label: "Base grouping",
    summary: "Group by order only.",
    conditions: "Legacy.",
    detail: "Old baseline.",
    tags: ["import"],
  },
  applicability: "project-default",
  validity: "supported_in_context",
  trustTier: "confirmed",
  provenance: {
    sourceKind: "chat",
    sourceRef: "chat:sub-1",
    observedAt: 100_020,
    originatingTaskId: "task-sub",
  },
  grantId: grant.grantId,
  grantGeneration: grant.generation,
  createdAt: 100_020,
};
const baseLc: RecallLifecycleRecord = {
  revisionId: baseRev.revisionId,
  projectNamespace: grant.projectNamespace,
  scope: "project",
  exposure: "summary",
  retentionState: "active",
  dependencyInvalidated: false,
  invalidationReason: null,
  erasureMarker: null,
  updatedAt: 100_020,
  mandatory: false,
  pinned: false,
};
const dispositions = [
  { eventId: "evt-sub-1", sequence: 1, kind: "published_revision" as const, publishedRevisionId: baseRev.revisionId },
];
const settled = kernel.settle({
  schemaVersion: PROTOCOL_SCHEMA_VERSION,
  coords,
  principal: grant.principal,
  grantId: grant.grantId,
  expectedGrantGeneration: grant.generation,
  expectedSnapshotRevision: 0,
  commitId: "commit-sub-base",
  writerId: "subproc-writer",
  payloadDigest: syncCanonicalSha256({ dispositions, baseRev }),
  dispositions,
  eventPayloadDigests: { "evt-sub-1": seedIngest.event.payloadDigest },
  newRevisions: [baseRev],
  newLifecycles: [baseLc],
  newEvidenceEdges: [],
  nowMs: 100_030,
});
if (settled.status !== "published") process.exit(5);

// Compile & deliver Turn 1 through SimulatedHostAdapter("codex-cli").
const adapter = new SimulatedHostAdapter(kernel, {
  adapterId: "codex-cli",
  authenticatedPrincipal: grant.principal,
  declaredCapability: "compose",
  destination: grant.destination,
  now: () => 100_040,
});
const turn1 = adapter.compileTurn({
  schemaVersion: PROTOCOL_SCHEMA_VERSION,
  coords,
  grantId: grant.grantId,
  input: "Check grouping.",
  tags: ["import"],
  budgetBytes: 8_000,
});
if (turn1.status !== "ready") process.exit(6);

// Ingest seq 2 (RAM-only raw canary without replay locator) and seq 3 (replayable targeted replacement).
const ramOnly = kernel.ingest({
  coords,
  principal: grant.principal,
  grantId: grant.grantId,
  eventId: "evt-sub-ram-only",
  intent: "observe",
  authority: "authorized_user",
  sourceKind: "chat",
  text: rawCanary,
  observedAt: 100_050,
});
const replayable = kernel.ingest({
  coords,
  principal: grant.principal,
  grantId: grant.grantId,
  eventId: "evt-sub-replace",
  intent: "replace",
  authority: "authorized_user",
  sourceKind: "chat",
  text: replacementText,
  scopedClaimKey: { scope: "project", claimKey: "subproc-grouping" },
  baseRevisionId: baseRev.revisionId,
  replayLocator: { exactLocator: "session://sub/msg-3", sourceVersion: "v1" },
  observedAt: 100_060,
});
if (ramOnly.status !== "accepted" || replayable.status !== "accepted") process.exit(7);

process.stdout.write(
  JSON.stringify({
    coords,
    firstDeliveryId: turn1.deliveryId,
    baseRevisionId: baseRev.revisionId,
  }),
);

// Simulate abrupt process crash BEFORE closing SQLite or settling pending events!
process.exit(137);
