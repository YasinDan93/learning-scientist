// R1 frozen-acceptance fixture (design group). Deterministic 12-note notebook written the way
// consolidation writes notes (exposure="detail", long detail bodies, MEMORY_ENTRY_META_JSON line).
// Implementers must not edit this file.

import { appendMemoryEntryMeta, type MemoryEntryMetaV1 } from "../../src/learning-scientist/core/entry-taxonomy.ts";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import { InMemoryScientistRepository } from "../../src/learning-scientist/store/memory-repository.ts";
import type {
  NoteRevisionRecord,
  RecallLifecycleRecord,
  WorkspaceCoordinates,
} from "../../src/learning-scientist/store/types.ts";

export interface R1Note {
  readonly claimKey: string;
  readonly label: string;
  readonly summary: string;
  readonly conditions: string;
  readonly applicability?: string;
  readonly tags: readonly string[];
  /** Unique token that appears ONLY in the detail body (never in summary/conditions/label/tags). */
  readonly detailToken: string;
  readonly meta?: MemoryEntryMetaV1;
  readonly validity?: NoteRevisionRecord["validity"];
  readonly trustTier?: NoteRevisionRecord["trustTier"];
  readonly mandatory?: boolean;
  readonly pinned?: boolean;
  readonly dependencyInvalidated?: boolean;
}

const FILLER =
  "Rationale: the earlier approach silently dropped records when the upstream returned partial pages, so the check must compare counts before and after. " +
  "Steps: read the source page size, compare with the stored cursor, and only then advance. Counter-case: when the cursor is reset by the provider, restart from the last verified checkpoint instead of trusting the stored value. " +
  "Minimal example: a batch of 40 rows returning 37 must be retried once and then reported, never advanced. Boundary: does not apply to append-only logs where order is the only guarantee.";

export const R1_NOTES: readonly R1Note[] = [
  {
    claimKey: "r1.rule.pagination",
    label: "Pagination cursor rule",
    summary: "Never advance a pagination cursor before the returned count matches the requested page size.",
    conditions: "Applies to sync jobs reading paged upstream APIs; not to append-only logs.",
    tags: ["pagination", "sync", "cursor"],
    detailToken: "DTOKEN-PAGINATION-7Q1",
    meta: { schemaVersion: 1, entryKind: "decision_or_rule", requestDigest: "sha256:" + "a".repeat(64) },
  },
  {
    claimKey: "r1.err.timezone",
    label: "Timezone midnight worked error",
    summary: "Daily rollups were wrong because midnight was computed in server local time instead of the tenant timezone.",
    conditions: "Applies to any per-day aggregation for tenants in more than one timezone.",
    tags: ["timezone", "rollup", "worked-error"],
    detailToken: "DTOKEN-TIMEZONE-4K9",
    meta: {
      schemaVersion: 1,
      entryKind: "worked_error",
      workedError: {
        wrongJudgment: "Assumed server midnight equals tenant midnight.",
        rootCause: "Date truncation used the process timezone.",
        checkCriterion: "Aggregate a tenant at UTC+9 and confirm the first bucket starts at their local midnight.",
      },
      requestDigest: "sha256:" + "b".repeat(64),
    },
  },
  {
    claimKey: "r1.principle.retry",
    label: "Retry budget principle",
    summary: "Retry only idempotent calls and cap total retry time by the caller deadline, not by attempt count.",
    conditions: "Applies to network calls with a caller deadline; not to fire-and-forget jobs.",
    tags: ["retry", "deadline", "idempotent"],
    detailToken: "DTOKEN-RETRY-2M8",
    meta: {
      schemaVersion: 1,
      entryKind: "principle_with_boundary",
      principle: {
        clue: "Retries that outlive the caller waste capacity.",
        abstraction: "Bound retries by time budget.",
        carryConditions: "Call is idempotent and has a deadline.",
        failureBoundary: "Streaming uploads cannot be replayed.",
      },
      requestDigest: "sha256:" + "c".repeat(64),
    },
  },
  {
    claimKey: "r1.legacy.config",
    label: "Config loader note",
    summary: "The config loader merges files in lexical order, so later files override earlier ones.",
    conditions: "Applies to the shared config loader only.",
    tags: ["config", "loader"],
    detailToken: "DTOKEN-CONFIG-9X3",
  },
  {
    claimKey: "r1.proposal.cache",
    label: "Cache invalidation proposal",
    summary: "Possibly invalidate the cache on schema change rather than on deploy.",
    conditions: "Unverified; applies to the read-through cache.",
    tags: ["cache", "schema"],
    detailToken: "DTOKEN-CACHE-5B2",
    validity: "proposed",
    trustTier: "proposal",
  },
  {
    claimKey: "r1.auto.logging",
    label: "Logging format auto note",
    summary: "Structured logs use one JSON object per line with a ts field in UTC.",
    conditions: "Applies to services using the shared logger.",
    tags: ["logging", "format"],
    detailToken: "DTOKEN-LOGGING-1Z6",
    trustTier: "auto",
  },
  {
    claimKey: "r1.mandatory.secrets",
    label: "Secrets handling rule",
    summary: "Never print secrets or tokens in logs, test output, or error messages.",
    conditions: "Applies to the whole repository.",
    tags: ["secrets", "logging"],
    detailToken: "DTOKEN-SECRETS-8W4",
    mandatory: true,
    pinned: true,
  },
  {
    claimKey: "r1.invalidated.queue",
    label: "Queue ordering note",
    summary: "The queue guarantees ordering per partition key only.",
    conditions: "Applies to the v1 queue; superseded by the v2 migration.",
    tags: ["queue", "ordering"],
    detailToken: "DTOKEN-QUEUE-3H7",
    dependencyInvalidated: true,
  },
  {
    claimKey: "r1.zh.limit",
    label: "限流规则",
    summary: "对外接口限流必须按租户计数，不能按实例计数，否则扩容后限额会成倍放大。",
    conditions: "适用于多实例部署的对外接口；单机内部脚本不适用。",
    tags: ["限流", "租户"],
    detailToken: "DTOKEN-ZHLIMIT-6R2",
  },
  {
    claimKey: "r1.filler.a",
    label: "Batch size note",
    summary: "Keep batch size under 500 rows when writing to the reporting database.",
    conditions: "Applies to the reporting database only.",
    tags: ["batch", "reporting"],
    detailToken: "DTOKEN-BATCH-0A1",
  },
  {
    claimKey: "r1.filler.b",
    label: "Feature flag cleanup",
    summary: "Remove a feature flag in the same change that deletes its last reader.",
    conditions: "Applies to flags owned by this repository.",
    tags: ["flags", "cleanup"],
    detailToken: "DTOKEN-FLAGS-0B2",
  },
  {
    claimKey: "r1.conditions.only",
    label: "Disk quota note",
    summary: "Check free space before unpacking large archives.",
    conditions: "Applies when the staging volume is a quarantine mount with a hard quota.",
    applicability: "Staging volumes.",
    tags: ["disk"],
    detailToken: "DTOKEN-QUOTA-0C3",
  },
];

export function makeR1Fixture(notes: readonly R1Note[] = R1_NOTES) {
  const nowBase = Date.UTC(2026, 11, 30, 10, 0, 0);
  let clock = nowBase;
  const repo = new InMemoryScientistRepository();
  const kernel = new ScientistKernel({ repository: repo, now: () => (clock += 1000) });
  const coords: WorkspaceCoordinates = {
    projectNamespace: "proj-r1-frozen",
    worktreeId: "wt-main",
    taskStreamId: "stream-main",
    workspaceEpochId: "epoch-1",
  };
  const grant = {
    grantId: "grant-r1-1",
    principal: "owner",
    projectNamespace: coords.projectNamespace,
    generation: 1,
    state: "active" as const,
    destination: "local_host",
    purposes: ["compile", "inspect", "ingest", "settle", "host_compose", "host_supplement"] as const,
    sourceBounds: {
      allowedSourceKinds: ["chat", "code", "document", "local_witness", "tool_result"] as const,
    },
    expiresAt: nowBase + 3600_000,
    updatedAt: nowBase,
  };
  repo.putGrant(grant);
  repo.ensureStreamEpoch({ coords, workspaceAnchor: null, status: "active", nowMs: nowBase });

  const revisionIds = new Map<string, string>();
  notes.forEach((n, i) => {
    const seq = i + 1;
    const revisionId = `rev-r1-${seq}`;
    revisionIds.set(n.claimKey, revisionId);
    let detail = `${n.summary}\n${n.detailToken}. ${FILLER}`;
    if (n.meta) detail = appendMemoryEntryMeta(detail, n.meta);
    const rev: NoteRevisionRecord = {
      revisionId,
      parentRevisionId: null,
      supersededTargetRevisionId: null,
      scope: "project",
      projectNamespace: coords.projectNamespace,
      claimKey: n.claimKey,
      kind: "pattern",
      effectiveContent: {
        label: n.label,
        summary: n.summary,
        conditions: n.conditions,
        detail,
        tags: [...n.tags],
      },
      applicability: n.applicability ?? n.conditions,
      validity: n.validity ?? "supported_in_context",
      trustTier: n.trustTier ?? "confirmed",
      provenance: {
        sourceKind: "chat",
        sourceRef: `user-turn://frozen-r1-${seq}`,
        observedAt: nowBase + seq * 1000,
        originatingTaskId: "task-r1-frozen",
      },
      grantId: grant.grantId,
      grantGeneration: grant.generation,
      createdAt: nowBase + seq * 1000,
    };
    const lc: RecallLifecycleRecord = {
      revisionId,
      scope: "project",
      projectNamespace: coords.projectNamespace,
      exposure: "detail",
      retentionState: "active",
      mandatory: n.mandatory ?? false,
      ...(n.mandatory ? { mandatoryScope: "all_tasks" as const } : {}),
      pinned: n.pinned ?? false,
      dependencyInvalidated: n.dependencyInvalidated ?? false,
      invalidationReason: n.dependencyInvalidated ? "superseded_by_v2_migration" : null,
      erasureMarker: null,
      updatedAt: nowBase + seq * 1000,
    };
    const eventId = `ev-r1-${seq}`;
    const evDigest = `sha256:ev-r1-${seq}`;
    const claimRes = repo.claimIngestSequence({
      coords,
      principal: "owner",
      grantId: grant.grantId,
      eventId,
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      payloadDigest: evDigest,
      nowMs: nowBase + seq * 1000,
    });
    if (claimRes.status !== "claimed") throw new Error(`fixture claim failed: ${claimRes.status}`);
    const stream = repo.getStreamEpoch(coords)!;
    const commitRes = repo.commitSettlement({
      schemaVersion: 1,
      commitId: `cmt-r1-${seq}`,
      writerId: "r1-fixture",
      coords,
      expectedSnapshotRevision: stream.snapshotRevision,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      principal: "owner",
      payloadDigest: `sha256:r1-fixture-${seq}`,
      dispositions: [{ eventId, sequence: claimRes.sequence, kind: "published_revision", publishedRevisionId: revisionId }],
      eventPayloadDigests: { [eventId]: evDigest },
      newRevisions: [rev],
      newLifecycles: [lc],
      newEvidenceEdges: [],
      nowMs: nowBase + seq * 1000,
    });
    if (commitRes.status !== "published") throw new Error(`fixture commit failed: ${commitRes.status}`);
  });

  return { repo, kernel, coords, grant, revisionIds, now: () => clock };
}
