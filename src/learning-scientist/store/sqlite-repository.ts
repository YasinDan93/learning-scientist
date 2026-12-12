import { openSqliteDatabase, type SqliteDatabaseLike } from "./sqlite-compat.ts";
import { chmodSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonicalJson } from "../../shared/canonical-json.ts";
import {
  ENTRY_TRUST_HEADER_PREFIX,
  MEMORY_ENTRY_META_PREFIX,
  parseEntryTrustHeader,
  projectEntryTrustHeaderFromDetail,
} from "../core/entry-taxonomy.ts";
import {
  evaluateRevisionTrust as evaluateRevisionTrustCore,
  evaluateRevisionTrustFromMetadata,
  type LightweightArtifactEdgeMeta,
  type PersistedEntryVerdict,
  type PersistedTrustStateSnapshot,
  type PersistedTrustedDecision,
  type RevisionTrustEvaluation,
  type ScopedExecutionReceipt,
} from "../core/proof-tiers.ts";
import {
  validateSupersessionActiveHead,
  validateSupersessionPreConflict,
} from "../core/supersession.ts";
import {
  checkSourceGrantForDelivery,
  extractBoundPathsFromArtifactBindings,
  isPathWithinAllowedPrefixes,
  validateGrantRecord,
  type ClaimIngestSequenceInput,
  type ClaimIngestSequenceResult,
  type EraseRevisionResult,
  type GrantValidationInput,
  type GrantValidationResult,
  type InvalidateEvidenceInput,
  type InvalidateEvidenceResult,
  type MarkTurnExpiredResult,
  type ReadViewHandle,
  type RecordDeliveryResult,
  type RepositoryReadMetrics,
  type RevertNoteRequest,
  type RevertNoteResult,
  type RevisionArtifactBinding,
  type RevisionAuthMeta,
  type RevisionIndexEntry,
  type RevisionProjection,
  type ScientistRepository,
  type SettlementCommitRequest,
  type SettlementCommitResult,
  type SourceGrantDeliveryContext,
} from "./repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  coordinatesKey,
  isArtifactSourceKind,
  syncCanonicalSha256,
  validateArtifactEvidence,
  validateCoordinates,
  type CommitReceiptRecord,
  type ConflictProposal,
  type ConflictRecord,
  type DeliveryReceiptRecord,
  type DurableScope,
  type EventAuthority,
  type EventDisposition,
  type EvidenceEdgeRecord,
  type ExposureState,
  type GrantPurpose,
  type GrantRecord,
  type IngestedEventMeta,
  type LocalProbeRecord,
  type NoteEffectiveContent,
  type NoteProvenance,
  type NoteRevisionRecord,
  type PendingReplayStub,
  type RecallLevel,
  type RecallLifecycleRecord,
  type ReplayLocator,
  type ScopedClaimKey,
  type SnapshotRecord,
  type SourceBounds,
  type SourceKind,
  type StreamEpochRecord,
  type UsageMeasurement,
  type WorkspaceAnchor,
  type WorkspaceCoordinates,
} from "./types.ts";

export const CURRENT_SQLITE_SCHEMA_VERSION = 3 as const;

export interface SqliteRepositoryOptions {
  /** Absolute or relative path to the SQLite database file (protected 0o700 dir, 0o600 file). */
  readonly dbPath: string;
  /** SQLite busy_timeout pragma in ms (default: 250). */
  readonly busyTimeoutMs?: number;
  /** Bounded application-level retry attempts when BEGIN IMMEDIATE encounters SQLITE_BUSY/LOCKED (default: 5). */
  readonly maxBusyRetries?: number;
  /** Synchronous sleep backoff between busy retries in ms (default: 15). */
  readonly retryBackoffMs?: number;
  /** Optional instrumentation callback fired before each busy retry. */
  readonly onBusyRetry?: (attempt: number, error: unknown) => void;
  /** Optional provider for persisted Phase 1b trust state (defaults to sibling `m2-state.json` for disk DBs). */
  readonly trustStateProvider?: () => PersistedTrustStateSnapshot;
  /** Open existing file strictly read-only without directory creation, schema migration, or chmod. */
  readonly readOnly?: boolean;
}

class SqliteBusyExhaustedError extends Error {
  readonly attempts: number;

  constructor(attempts: number, cause: unknown) {
    super(`sqlite.busy_exhausted:${attempts}`, { cause });
    this.attempts = attempts;
  }
}

const SLEEP_BUFFER = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_BUFFER, 0, 0, ms);
}

function isSqliteBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { code?: unknown; errno?: unknown }).code;
  const errno = (error as { errno?: unknown }).errno;
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || errno === 5 || errno === 6) {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return /SQLITE_BUSY|SQLITE_LOCKED|database is locked|database table is locked/i.test(message);
}

/**
 * M1-only versioned SQLite schema (v2, cleanly migrates v1 DBs on open; C11):
 * - Contains ONLY M1 required + Conditional in M1 columns across the 6 logical records.
 * - Strictly excludes M2 (verification_mode, calibration, decay, friction, qualified_use),
 *   M3 (verifier job queues, cost accounting, retrospective judgments), and M5 (team membership/sharing).
 * - `ingested_events` persists ONLY minimized M1 event coordination metadata (ZERO raw conversation text!).
 * - `UNIQUE(project_namespace, worktree_id, task_stream_id, workspace_epoch_id, sequence)` enforces
 *   atomic cross-connection unique sequence allocation inside BEGIN IMMEDIATE!
 */
const M1_SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS schema_migrations (
  version INTEGER PRIMARY KEY,
  applied_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS project_meta (
  project_namespace TEXT PRIMARY KEY,
  cache_generation INTEGER NOT NULL DEFAULT 0,
  physical_cleanup_pending INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS grants (
  grant_id TEXT PRIMARY KEY,
  principal TEXT NOT NULL,
  project_namespace TEXT NOT NULL,
  source_bounds_json TEXT NOT NULL,
  purposes_json TEXT NOT NULL,
  destination TEXT NOT NULL,
  generation INTEGER NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('active', 'revoked')),
  expires_at INTEGER,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS stream_epochs (
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('active', 'parked', 'closed')),
  snapshot_revision INTEGER NOT NULL DEFAULT 0,
  contiguous_cursor INTEGER NOT NULL DEFAULT 0,
  last_ingested_seq INTEGER NOT NULL DEFAULT 0,
  cache_generation INTEGER NOT NULL DEFAULT 0,
  workspace_anchor_json TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id)
);

CREATE TABLE IF NOT EXISTS note_revisions (
  revision_id TEXT PRIMARY KEY,
  parent_revision_id TEXT,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'personal', 'team')),
  project_namespace TEXT NOT NULL,
  claim_key TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('pattern', 'mistake', 'question', 'decision')),
  effective_content_json TEXT NOT NULL,
  applicability TEXT NOT NULL,
  validity TEXT NOT NULL CHECK (validity IN ('proposed', 'supported_in_context', 'disputed', 'superseded')),
  provenance_json TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  superseded_target_revision_id TEXT,
  counterexample TEXT,
  exception_text TEXT,
  next_check TEXT,
  author TEXT,
  strategy TEXT
);

CREATE INDEX IF NOT EXISTS idx_note_revisions_project_claim
  ON note_revisions (project_namespace, scope, claim_key);

CREATE TABLE IF NOT EXISTS evidence_edges (
  edge_id TEXT PRIMARY KEY,
  project_namespace TEXT NOT NULL,
  originating_task_id TEXT NOT NULL,
  observation_id TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('chat', 'code', 'document', 'local_witness', 'tool_result')),
  grant_id TEXT NOT NULL,
  grant_generation INTEGER NOT NULL,
  target_revision_id TEXT NOT NULL,
  outcome TEXT NOT NULL CHECK (outcome IN ('observed', 'gap')),
  outcome_detail TEXT NOT NULL,
  bound_object_id TEXT,
  bound_object_version TEXT,
  created_at INTEGER NOT NULL,
  worktree_id TEXT,
  exact_locator TEXT,
  content_identity TEXT,
  dated_receipt TEXT,
  dependency_invalidated INTEGER NOT NULL DEFAULT 0,
  invalidation_reason TEXT
);

CREATE INDEX IF NOT EXISTS idx_evidence_edges_target
  ON evidence_edges (project_namespace, target_revision_id);

CREATE TABLE IF NOT EXISTS note_lifecycle (
  revision_id TEXT PRIMARY KEY,
  project_namespace TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'personal', 'team')),
  exposure TEXT NOT NULL CHECK (exposure IN ('detail', 'summary', 'cue', 'archived')),
  retention_state TEXT NOT NULL CHECK (retention_state IN ('active', 'revoked', 'invalidated', 'erased')),
  dependency_invalidated INTEGER NOT NULL DEFAULT 0,
  invalidation_reason TEXT,
  erasure_marker TEXT,
  updated_at INTEGER NOT NULL,
  mandatory INTEGER NOT NULL DEFAULT 0,
  mandatory_scope TEXT NOT NULL DEFAULT 'all_tasks' CHECK (mandatory_scope IN ('all_tasks', 'matching_tags_only')),
  pinned INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS snapshots (
  schema_version INTEGER NOT NULL CHECK (schema_version = 1),
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  snapshot_revision INTEGER NOT NULL,
  contiguous_cursor INTEGER NOT NULL,
  revision_set_json TEXT NOT NULL,
  dependency_set_json TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_generation INTEGER NOT NULL,
  workspace_anchor_json TEXT,
  local_probe_json TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, snapshot_revision)
);

CREATE TABLE IF NOT EXISTS commit_receipts (
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  published_snapshot_revision INTEGER NOT NULL,
  published_cursor INTEGER NOT NULL,
  dispositions_json TEXT NOT NULL,
  event_ids_json TEXT NOT NULL,
  grant_id TEXT NOT NULL,
  grant_generation INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, commit_id)
);

CREATE TABLE IF NOT EXISTS committed_events (
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  commit_id TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, event_id)
);

CREATE TABLE IF NOT EXISTS delivery_receipts (
  delivery_id TEXT PRIMARY KEY,
  packet_id TEXT NOT NULL,
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  snapshot_revision INTEGER NOT NULL,
  manifest_json TEXT NOT NULL,
  observed_visibility TEXT NOT NULL CHECK (observed_visibility IN ('assembled', 'delivered', 'model_visible', 'acted_on')),
  usage_json TEXT NOT NULL,
  payload_digest TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS conflicts (
  conflict_id TEXT PRIMARY KEY,
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  scope TEXT NOT NULL CHECK (scope IN ('project', 'personal', 'team')),
  claim_key TEXT NOT NULL,
  base_revision_id TEXT NOT NULL,
  proposals_json TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('open', 'resolved')),
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS ingested_events (
  project_namespace TEXT NOT NULL,
  worktree_id TEXT NOT NULL,
  task_stream_id TEXT NOT NULL,
  workspace_epoch_id TEXT NOT NULL,
  event_id TEXT NOT NULL,
  sequence INTEGER NOT NULL,
  intent TEXT NOT NULL CHECK (intent IN ('observe', 'replace', 'objection', 'turn_exception')),
  authority TEXT NOT NULL CHECK (authority IN ('authorized_user', 'authorized_artifact', 'quoted_data')),
  grant_id TEXT NOT NULL,
  grant_generation INTEGER NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('chat', 'code', 'document', 'local_witness', 'tool_result')),
  payload_digest TEXT NOT NULL,
  state TEXT NOT NULL CHECK (state IN ('pending', 'expired_turn', 'settled')),
  scoped_claim_key_json TEXT,
  base_revision_id TEXT,
  replay_locator_json TEXT,
  bound_object_id TEXT,
  observed_at INTEGER NOT NULL,
  PRIMARY KEY (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, event_id),
  UNIQUE (project_namespace, worktree_id, task_stream_id, workspace_epoch_id, sequence)
);
`;

interface GrantRow {
  grant_id: string;
  principal: string;
  project_namespace: string;
  source_bounds_json: string;
  purposes_json: string;
  destination: string;
  generation: number;
  state: "active" | "revoked";
  expires_at: number | null;
  updated_at: number;
}

interface StreamEpochRow {
  project_namespace: string;
  worktree_id: string;
  task_stream_id: string;
  workspace_epoch_id: string;
  status: "active" | "parked" | "closed";
  snapshot_revision: number;
  contiguous_cursor: number;
  last_ingested_seq: number;
  cache_generation: number;
  workspace_anchor_json: string | null;
  updated_at: number;
}

interface NoteRevisionRow {
  revision_id: string;
  parent_revision_id: string | null;
  scope: DurableScope;
  project_namespace: string;
  claim_key: string;
  kind: NoteRevisionRecord["kind"];
  effective_content_json: string;
  applicability: string;
  validity: NoteRevisionRecord["validity"];
  provenance_json: string;
  grant_id: string;
  grant_generation: number;
  created_at: number;
  superseded_target_revision_id: string | null;
  counterexample: string | null;
  exception_text: string | null;
  next_check: string | null;
  author: string | null;
  strategy: string | null;
}

interface RevisionIndexRow {
  revision_id: string;
  scope: DurableScope;
  project_namespace: string;
  claim_key: string;
  kind: NoteRevisionRecord["kind"];
  validity: NoteRevisionRecord["validity"];
  applicability: string;
  grant_id: string;
  grant_generation: number;
  created_at: number;
  superseded_target_revision_id: string | null;
  label: string;
  tags_json: string;
  source_kind: NoteRevisionRecord["provenance"]["sourceKind"];
  source_ref: string;
  has_entry_meta: number;
}

interface EvidenceEdgeRow {
  edge_id: string;
  project_namespace: string;
  originating_task_id: string;
  observation_id: string;
  source_kind: EvidenceEdgeRecord["sourceKind"];
  grant_id: string;
  grant_generation: number;
  target_revision_id: string;
  outcome: "observed" | "gap";
  outcome_detail: string;
  bound_object_id: string | null;
  bound_object_version: string | null;
  created_at: number;
  worktree_id: string | null;
  exact_locator: string | null;
  content_identity: string | null;
  dated_receipt: string | null;
  dependency_invalidated?: number;
  invalidation_reason?: string | null;
}

interface LifecycleRow {
  revision_id: string;
  project_namespace: string;
  scope: DurableScope;
  exposure: ExposureState;
  retention_state: RecallLifecycleRecord["retentionState"];
  dependency_invalidated: number;
  invalidation_reason: string | null;
  erasure_marker: string | null;
  updated_at: number;
  mandatory: number;
  mandatory_scope: "all_tasks" | "matching_tags_only";
  pinned: number;
}

interface SnapshotRow {
  schema_version: 1;
  project_namespace: string;
  worktree_id: string;
  task_stream_id: string;
  workspace_epoch_id: string;
  snapshot_revision: number;
  contiguous_cursor: number;
  revision_set_json: string;
  dependency_set_json: string;
  commit_id: string;
  grant_id: string;
  grant_generation: number;
  workspace_anchor_json: string | null;
  local_probe_json: string | null;
  created_at: number;
}

interface CommitReceiptRow {
  project_namespace: string;
  worktree_id: string;
  task_stream_id: string;
  workspace_epoch_id: string;
  commit_id: string;
  payload_digest: string;
  published_snapshot_revision: number;
  published_cursor: number;
  dispositions_json: string;
  event_ids_json: string;
  grant_id: string;
  grant_generation: number;
  created_at: number;
}

interface DeliveryReceiptRow {
  delivery_id: string;
  packet_id: string;
  project_namespace: string;
  worktree_id: string;
  task_stream_id: string;
  workspace_epoch_id: string;
  snapshot_revision: number;
  manifest_json: string;
  observed_visibility: DeliveryReceiptRecord["observedVisibility"];
  usage_json: string;
  payload_digest?: string;
  created_at: number;
}

interface ConflictRow {
  conflict_id: string;
  project_namespace: string;
  worktree_id: string;
  task_stream_id: string;
  workspace_epoch_id: string;
  scope: DurableScope;
  claim_key: string;
  base_revision_id: string;
  proposals_json: string;
  status: "open" | "resolved";
  created_at: number;
}

interface IngestedEventRow {
  project_namespace: string;
  worktree_id: string;
  task_stream_id: string;
  workspace_epoch_id: string;
  event_id: string;
  sequence: number;
  intent: IngestedEventMeta["intent"];
  authority: IngestedEventMeta["authority"];
  grant_id: string;
  grant_generation: number;
  source_kind: IngestedEventMeta["sourceKind"];
  payload_digest: string;
  state: IngestedEventMeta["state"];
  scoped_claim_key_json: string | null;
  base_revision_id: string | null;
  replay_locator_json: string | null;
  bound_object_id?: string | null;
  observed_at: number;
}

interface LegacyReplayStubRow {
  project_namespace: string;
  worktree_id: string;
  task_stream_id: string;
  workspace_epoch_id: string;
  event_id: string;
  sequence: number;
  intent: IngestedEventMeta["intent"];
  authority: IngestedEventMeta["authority"];
  grant_id: string;
  grant_generation: number;
  source_kind: IngestedEventMeta["sourceKind"];
  replay_locator_json: string;
  payload_digest: string;
  scoped_claim_key_json?: string | null;
  base_revision_id?: string | null;
  observed_at: number;
}

function mapGrantRow(row: GrantRow): GrantRecord {
  return {
    grantId: row.grant_id,
    principal: row.principal,
    projectNamespace: row.project_namespace,
    sourceBounds: JSON.parse(row.source_bounds_json) as SourceBounds,
    purposes: JSON.parse(row.purposes_json) as GrantPurpose[],
    destination: row.destination,
    generation: row.generation,
    state: row.state,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  };
}

function mapStreamRow(row: StreamEpochRow): StreamEpochRecord {
  return {
    coords: {
      projectNamespace: row.project_namespace,
      worktreeId: row.worktree_id,
      taskStreamId: row.task_stream_id,
      workspaceEpochId: row.workspace_epoch_id,
    },
    status: row.status,
    snapshotRevision: row.snapshot_revision,
    contiguousCursor: row.contiguous_cursor,
    lastIngestedSeq: row.last_ingested_seq,
    cacheGeneration: row.cache_generation,
    workspaceAnchor: row.workspace_anchor_json
      ? (JSON.parse(row.workspace_anchor_json) as WorkspaceAnchor)
      : null,
    updatedAt: row.updated_at,
  };
}

function mapRevisionRow(row: NoteRevisionRow): NoteRevisionRecord {
  return {
    revisionId: row.revision_id,
    parentRevisionId: row.parent_revision_id,
    scope: row.scope,
    projectNamespace: row.project_namespace,
    claimKey: row.claim_key,
    kind: row.kind,
    effectiveContent: JSON.parse(row.effective_content_json) as NoteEffectiveContent,
    applicability: row.applicability,
    validity: row.validity,
    provenance: JSON.parse(row.provenance_json) as NoteProvenance,
    grantId: row.grant_id,
    grantGeneration: row.grant_generation,
    createdAt: row.created_at,
    supersededTargetRevisionId: row.superseded_target_revision_id,
    counterexample: row.counterexample,
    exceptionText: row.exception_text,
    nextCheck: row.next_check,
    author: row.author,
    strategy: row.strategy,
  };
}

function mapRevisionIndexRow(
  row: RevisionIndexRow,
  artifactBindings: readonly RevisionArtifactBinding[],
): RevisionIndexEntry {
  return {
    revisionId: row.revision_id,
    scope: row.scope,
    projectNamespace: row.project_namespace,
    claimKey: row.claim_key,
    kind: row.kind,
    validity: row.validity,
    label: row.label,
    tags: JSON.parse(row.tags_json) as string[],
    applicability: row.applicability,
    sourceKind: row.source_kind,
    sourceRef: row.source_ref ?? "",
    grantId: row.grant_id,
    grantGeneration: row.grant_generation,
    createdAt: row.created_at,
    hasEntryMeta: row.has_entry_meta === 1,
    artifactBindings,
  };
}

function mapEvidenceRow(row: EvidenceEdgeRow): EvidenceEdgeRecord {
  return {
    edgeId: row.edge_id,
    projectNamespace: row.project_namespace,
    originatingTaskId: row.originating_task_id,
    observationId: row.observation_id,
    sourceKind: row.source_kind,
    grantId: row.grant_id,
    grantGeneration: row.grant_generation,
    targetRevisionId: row.target_revision_id,
    outcome: row.outcome,
    outcomeDetail: row.outcome_detail,
    boundObjectId: row.bound_object_id,
    boundObjectVersion: row.bound_object_version,
    createdAt: row.created_at,
    worktreeId: row.worktree_id ?? null,
    exactLocator: row.exact_locator,
    contentIdentity: row.content_identity,
    datedReceipt: row.dated_receipt,
    dependencyInvalidated: row.dependency_invalidated === 1,
    invalidationReason: row.invalidation_reason ?? null,
  };
}

function mapLifecycleRow(row: LifecycleRow): RecallLifecycleRecord {
  return {
    revisionId: row.revision_id,
    projectNamespace: row.project_namespace,
    scope: row.scope,
    exposure: row.exposure,
    retentionState: row.retention_state,
    dependencyInvalidated: row.dependency_invalidated === 1,
    invalidationReason: row.invalidation_reason,
    erasureMarker: row.erasure_marker,
    updatedAt: row.updated_at,
    mandatory: row.mandatory === 1,
    mandatoryScope: row.mandatory_scope ?? "all_tasks",
    pinned: row.pinned === 1,
  };
}

function mapSnapshotRow(row: SnapshotRow): SnapshotRecord {
  return {
    schemaVersion: 1,
    coords: {
      projectNamespace: row.project_namespace,
      worktreeId: row.worktree_id,
      taskStreamId: row.task_stream_id,
      workspaceEpochId: row.workspace_epoch_id,
    },
    snapshotRevision: row.snapshot_revision,
    contiguousCursor: row.contiguous_cursor,
    revisionSet: JSON.parse(row.revision_set_json) as string[],
    dependencySet: JSON.parse(row.dependency_set_json) as string[],
    commitId: row.commit_id,
    grantId: row.grant_id,
    grantGeneration: row.grant_generation,
    workspaceAnchor: row.workspace_anchor_json
      ? (JSON.parse(row.workspace_anchor_json) as WorkspaceAnchor)
      : null,
    localProbe: row.local_probe_json
      ? (JSON.parse(row.local_probe_json) as LocalProbeRecord)
      : null,
    createdAt: row.created_at,
  };
}

function mapReceiptRow(row: CommitReceiptRow): CommitReceiptRecord {
  return {
    coords: {
      projectNamespace: row.project_namespace,
      worktreeId: row.worktree_id,
      taskStreamId: row.task_stream_id,
      workspaceEpochId: row.workspace_epoch_id,
    },
    commitId: row.commit_id,
    payloadDigest: row.payload_digest,
    publishedSnapshotRevision: row.published_snapshot_revision,
    publishedCursor: row.published_cursor,
    dispositions: JSON.parse(row.dispositions_json) as EventDisposition[],
    eventIds: JSON.parse(row.event_ids_json) as string[],
    grantId: row.grant_id,
    grantGeneration: row.grant_generation,
    createdAt: row.created_at,
  };
}

function mapDeliveryRow(row: DeliveryReceiptRow): DeliveryReceiptRecord {
  return {
    deliveryId: row.delivery_id,
    packetId: row.packet_id,
    coords: {
      projectNamespace: row.project_namespace,
      worktreeId: row.worktree_id,
      taskStreamId: row.task_stream_id,
      workspaceEpochId: row.workspace_epoch_id,
    },
    snapshotRevision: row.snapshot_revision,
    manifest: JSON.parse(row.manifest_json) as DeliveryReceiptRecord["manifest"],
    observedVisibility: row.observed_visibility,
    usage: JSON.parse(row.usage_json) as UsageMeasurement,
    createdAt: row.created_at,
  };
}

function mapConflictRow(row: ConflictRow): ConflictRecord {
  return {
    conflictId: row.conflict_id,
    coords: {
      projectNamespace: row.project_namespace,
      worktreeId: row.worktree_id,
      taskStreamId: row.task_stream_id,
      workspaceEpochId: row.workspace_epoch_id,
    },
    scope: row.scope,
    claimKey: row.claim_key,
    baseRevisionId: row.base_revision_id,
    proposals: JSON.parse(row.proposals_json) as ConflictProposal[],
    status: row.status,
    createdAt: row.created_at,
  };
}

function mapIngestedEventRow(row: IngestedEventRow): IngestedEventMeta {
  return {
    coords: {
      projectNamespace: row.project_namespace,
      worktreeId: row.worktree_id,
      taskStreamId: row.task_stream_id,
      workspaceEpochId: row.workspace_epoch_id,
    },
    eventId: row.event_id,
    sequence: row.sequence,
    intent: row.intent,
    authority: row.authority,
    grantId: row.grant_id,
    grantGeneration: row.grant_generation,
    sourceKind: row.source_kind,
    payloadDigest: row.payload_digest,
    state: row.state,
    scopedClaimKey: row.scoped_claim_key_json
      ? (JSON.parse(row.scoped_claim_key_json) as ScopedClaimKey)
      : null,
    baseRevisionId: row.base_revision_id,
    replayLocator: row.replay_locator_json
      ? (JSON.parse(row.replay_locator_json) as ReplayLocator)
      : null,
    boundObjectId: row.bound_object_id ?? null,
    observedAt: row.observed_at,
  };
}

function computeDeliveryPayloadDigest(receipt: DeliveryReceiptRecord): string {
  return syncCanonicalSha256({
    coords: receipt.coords,
    snapshotRevision: receipt.snapshotRevision,
    manifest: receipt.manifest,
    observedVisibility: receipt.observedVisibility,
    usage: receipt.usage,
  });
}

/**
 * Local durable SQLite WAL implementation of ScientistRepository using real `bun:sqlite`.
 */
export class SqliteScientistRepository implements ScientistRepository {
  readonly backendKind = "sqlite" as const;
  readonly dbPath: string;

  private readonly db: SqliteDatabaseLike;
  private readonly maxBusyRetries: number;
  private readonly retryBackoffMs: number;
  private readonly onBusyRetry?: (attempt: number, error: unknown) => void;
  private readonly trustStateProvider?: () => PersistedTrustStateSnapshot;
  private readonly inMemoryExecutionReceipts: ScopedExecutionReceipt[] = [];
  private readonly inMemoryEntryVerdicts: Record<string, PersistedEntryVerdict> = {};
  private readonly inMemoryTrustedDecisions: Record<string, PersistedTrustedDecision> = {};
  private readonly readerPins = new Map<string, { readonly coordsKey: string; readonly snapshotRevision: number }>();
  private nextPinSeq = 1;
  private closed = false;
  private pendingPhysicalCleanup = false;
  private cueReads = 0;
  private summaryReads = 0;
  private detailReads = 0;
  private evidenceReads = 0;

  constructor(options: SqliteRepositoryOptions) {
    this.maxBusyRetries = options.maxBusyRetries ?? 5;
    this.retryBackoffMs = options.retryBackoffMs ?? 15;
    this.onBusyRetry = options.onBusyRetry;
    this.trustStateProvider = options.trustStateProvider;
    const busyTimeoutMs = options.busyTimeoutMs ?? 250;
    const normalizedBusyTimeoutMs = Math.max(0, Math.floor(busyTimeoutMs));

    if (options.readOnly === true) {
      if (options.dbPath === ":memory:") {
        throw new Error("sqlite.read_only_requires_file");
      }
      this.dbPath = resolve(options.dbPath);
      this.db = openSqliteDatabase(this.dbPath, {
        readonly: true,
        create: false,
        snapshotWhenIdle: true,
      });
      try {
        this.db.exec(`PRAGMA busy_timeout = ${normalizedBusyTimeoutMs};`);
        const hasMigrations =
          this.db
            .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
            .get() !== null;
        let version = 0;
        if (hasMigrations) {
          const maxRow = this.db
            .query("SELECT MAX(version) AS v FROM schema_migrations")
            .get() as { v: number | null } | null;
          version = maxRow?.v ?? 0;
        }
        if (version !== CURRENT_SQLITE_SCHEMA_VERSION) {
          throw new Error(`sqlite.read_only_schema_mismatch:${version}`);
        }
      } catch (error) {
        this.closed = true;
        try {
          this.db.close();
        } catch {
          // Ignore close error on failed read-only init.
        }
        throw error;
      }
      return;
    }

    if (options.dbPath === ":memory:") {
      this.dbPath = ":memory:";
    } else {
      this.dbPath = resolve(options.dbPath);
      mkdirSync(dirname(this.dbPath), { recursive: true, mode: 0o700 });

      // P2-4: Probe existing database version strictly READONLY BEFORE opening RW or toggling WAL,
      // guaranteeing unknown future DB files keep identical bytes and original journal_mode!
      if (existsSync(this.dbPath)) {
        const probe = openSqliteDatabase(this.dbPath, {
          readonly: true,
          snapshotWhenIdle: true,
        });
        try {
          probe.exec(`PRAGMA busy_timeout = ${normalizedBusyTimeoutMs};`);
          const hasMigrations =
            probe
              .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
              .get() !== null;
          if (hasMigrations) {
            const maxRow = probe
              .query("SELECT MAX(version) AS v FROM schema_migrations")
              .get() as { v: number | null } | null;
            const version = maxRow?.v ?? 0;
            if (version > CURRENT_SQLITE_SCHEMA_VERSION) {
              throw new Error(`sqlite.unsupported_schema_version:${version}`);
            }
          }
        } finally {
          probe.close();
        }
      }
    }

    this.db = openSqliteDatabase(this.dbPath, { create: true });

    try {
      this.db.exec(`PRAGMA busy_timeout = ${normalizedBusyTimeoutMs};`);
      this.db.exec("PRAGMA foreign_keys = ON;");
      this.db.exec("PRAGMA secure_delete = ON;");
      this.db.exec("PRAGMA journal_mode = WAL;");
      this.db.exec("PRAGMA synchronous = FULL;");

      this.runImmediateWriteTx(() => {
        this.initializeAndMigrateSchemaInTx();
      });
    } catch (error) {
      this.closed = true;
      try {
        this.db.close();
      } catch {
        // Ignore close error on failed init.
      }
      throw error;
    }

    this.hardenFilePermissions();
  }

  /**
   * P1-R2-5 & P1-R3-8: Versioned schema bootstrap & v1/v2 -> v3 migration.
   * - Refuses unknown future schema versions via readonly probe before mutating bytes or journal mode.
   * - Migrates legacy v1/v2 columns cleanly and handles legacy `replay_stubs`:
   *   - Ordinary `observe`/non-replace stubs retain their replay locator cleanly;
   *   - Legacy `replace` stubs preserve `scoped_claim_key_json` & `base_revision_id` if present,
   *     or clear `replay_locator_json` when v1 lacked those columns so recovery reports an explicit
   *     unrecoverable gap instead of failing with a broken payload digest mismatch!
   */
  private initializeAndMigrateSchemaInTx(): void {
    const hasMigrationsTable =
      this.db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
        .get() !== null;

    let currentVersion = 0;
    if (hasMigrationsTable) {
      const maxRow = this.db
        .query("SELECT MAX(version) AS v FROM schema_migrations")
        .get() as { v: number | null } | null;
      currentVersion = maxRow?.v ?? 0;
    }

    if (currentVersion > CURRENT_SQLITE_SCHEMA_VERSION) {
      throw new Error(`sqlite.unsupported_schema_version:${currentVersion}`);
    }

    // Create any missing base/v3 tables.
    this.db.exec(M1_SCHEMA_SQL);

    // Upgrade legacy v1/v2 columns & tables in place if present.
    const hasColumn = (table: string, col: string): boolean => {
      const cols = this.db
        .query(`PRAGMA table_info("${table.replaceAll('"', '""')}")`)
        .all() as { name: string }[];
      return cols.some((c) => c.name === col);
    };

    if (!hasColumn("project_meta", "physical_cleanup_pending")) {
      this.db.exec(
        "ALTER TABLE project_meta ADD COLUMN physical_cleanup_pending INTEGER NOT NULL DEFAULT 0;",
      );
    }

    if (!hasColumn("delivery_receipts", "payload_digest")) {
      this.db.exec("ALTER TABLE delivery_receipts ADD COLUMN payload_digest TEXT NOT NULL DEFAULT '';");
      const existingReceipts = this.db
        .query("SELECT * FROM delivery_receipts")
        .all() as DeliveryReceiptRow[];
      const updateStmt = this.db.query(
        "UPDATE delivery_receipts SET payload_digest = ? WHERE delivery_id = ?",
      );
      for (const row of existingReceipts) {
        const mapped = mapDeliveryRow(row);
        updateStmt.run(computeDeliveryPayloadDigest(mapped), mapped.deliveryId);
      }
    }

    if (!hasColumn("evidence_edges", "worktree_id")) {
      this.db.exec("ALTER TABLE evidence_edges ADD COLUMN worktree_id TEXT;");
    }
    if (!hasColumn("evidence_edges", "dependency_invalidated")) {
      this.db.exec(
        "ALTER TABLE evidence_edges ADD COLUMN dependency_invalidated INTEGER NOT NULL DEFAULT 0;",
      );
    }
    if (!hasColumn("evidence_edges", "invalidation_reason")) {
      this.db.exec("ALTER TABLE evidence_edges ADD COLUMN invalidation_reason TEXT;");
    }

    if (!hasColumn("note_lifecycle", "mandatory_scope")) {
      this.db.exec(
        "ALTER TABLE note_lifecycle ADD COLUMN mandatory_scope TEXT NOT NULL DEFAULT 'all_tasks';",
      );
    }

    if (!hasColumn("ingested_events", "bound_object_id")) {
      this.db.exec("ALTER TABLE ingested_events ADD COLUMN bound_object_id TEXT;");
    }

    const hasLegacyReplayStubs =
      this.db
        .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'replay_stubs'")
        .get() !== null;
    if (hasLegacyReplayStubs) {
      const legacyRows = this.db
        .query("SELECT * FROM replay_stubs ORDER BY sequence ASC")
        .all() as LegacyReplayStubRow[];
      const insertStmt = this.db.query(
        `INSERT OR IGNORE INTO ingested_events (
          project_namespace, worktree_id, task_stream_id, workspace_epoch_id,
          event_id, sequence, intent, authority, grant_id, grant_generation,
          source_kind, payload_digest, state, scoped_claim_key_json,
          base_revision_id, replay_locator_json, bound_object_id, observed_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, NULL, ?)`,
      );
      for (const row of legacyRows) {
        const scopedClaimKeyJson = row.scoped_claim_key_json ?? null;
        const baseRevisionId = row.base_revision_id ?? null;
        // P1-R3-8: A legacy v1 `replace` stub without target metadata (scoped_claim_key_json/base_revision_id)
        // cannot be safely replayed or verified against its original digest -> clear replay_locator_json so
        // recovery reports an explicit unrecoverable gap instead of a misleading recoverable stub!
        const canRecoverStub =
          row.intent !== "replace" || (scopedClaimKeyJson !== null && baseRevisionId !== null);
        insertStmt.run(
          row.project_namespace,
          row.worktree_id,
          row.task_stream_id,
          row.workspace_epoch_id,
          row.event_id,
          row.sequence,
          row.intent,
          row.authority,
          row.grant_id,
          row.grant_generation,
          row.source_kind,
          row.payload_digest,
          scopedClaimKeyJson,
          baseRevisionId,
          canRecoverStub ? row.replay_locator_json : null,
          row.observed_at,
        );
      }
      this.db.exec("DROP TABLE replay_stubs;");
    }

    // Truly one-time C11-compliant upgrade backfill guarded by transactional `PRAGMA user_version = 1`:
    // populates compact non-body `strategy` trust headers for pre-header Phase 1b rows written by
    // earlier Phase 1b candidates (c16c094 / 3e1ef79), while keeping true legacy rows at `strategy = NULL`.
    // Subsequent opens read ONLY `PRAGMA user_version` (= 1) and NEVER scan `note_revisions` bodies!
    const userVersionRow = this.db.query("PRAGMA user_version;").get() as
      | { user_version: number }
      | null;
    const currentUserVersion = userVersionRow?.user_version ?? 0;
    if (currentUserVersion < 1) {
      const hasAnyRevisions =
        currentVersion > 0 ||
        this.db.query("SELECT 1 FROM note_revisions LIMIT 1").get() !== null;
      if (hasAnyRevisions) {
        const missingHeaderRows = this.db
          .query(
            `SELECT revision_id, effective_content_json
             FROM note_revisions
             WHERE strategy IS NULL
               AND instr(effective_content_json, 'MEMORY_ENTRY_META_JSON:') > 0`,
          )
          .all() as { revision_id: string; effective_content_json: string }[];
        if (missingHeaderRows.length > 0) {
          const updateStrategyStmt = this.db.query(
            "UPDATE note_revisions SET strategy = ? WHERE revision_id = ? AND strategy IS NULL",
          );
          for (const row of missingHeaderRows) {
            let projected: string | null = null;
            try {
              const parsed = JSON.parse(row.effective_content_json) as { readonly detail?: unknown };
              if (typeof parsed.detail === "string") {
                projected = projectEntryTrustHeaderFromDetail(parsed.detail);
              }
            } catch {
              projected = `${ENTRY_TRUST_HEADER_PREFIX}${JSON.stringify({
                malformed: true,
                reason: "corrupted_effective_content_json",
              })}`;
            }
            if (projected !== null) {
              updateStrategyStmt.run(projected, row.revision_id);
            }
          }
        }
      }
      this.db.exec("PRAGMA user_version = 1;");
    }

    const nowMs = Date.now();
    for (let v = Math.max(1, currentVersion + 1); v <= CURRENT_SQLITE_SCHEMA_VERSION; v += 1) {
      this.db
        .query("INSERT OR IGNORE INTO schema_migrations (version, applied_at) VALUES (?, ?)")
        .run(v, nowMs);
    }
  }

  getSchemaVersion(): number {
    const row = this.db
      .query("SELECT MAX(version) AS v FROM schema_migrations")
      .get() as { v: number | null } | null;
    return row?.v ?? 0;
  }

  private hardenFilePermissions(): void {
    if (this.dbPath === ":memory:") return;
    for (const file of [this.dbPath, `${this.dbPath}-wal`, `${this.dbPath}-shm`]) {
      if (!existsSync(file)) continue;
      try {
        chmodSync(file, 0o600);
      } catch {
        // Non-POSIX filesystems may ignore chmod.
      }
    }
  }

  getJournalMode(): string {
    const row = this.db.query("PRAGMA journal_mode;").get() as { journal_mode: string };
    return row.journal_mode.toLowerCase();
  }

  inspectSchemaColumns(): Readonly<Record<string, readonly string[]>> {
    const tables = this.db
      .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
      .all() as { name: string }[];
    const result: Record<string, string[]> = {};
    for (const { name } of tables) {
      const cols = this.db
        .query(`PRAGMA table_info("${name.replaceAll('"', '""')}")`)
        .all() as { name: string }[];
      result[name] = cols.map((c) => c.name);
    }
    return result;
  }

  putGrant(grant: GrantRecord): void {
    this.runImmediateWriteTx(() => {
      this.db
        .query(
          `INSERT INTO grants (
            grant_id, principal, project_namespace, source_bounds_json, purposes_json,
            destination, generation, state, expires_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
          ON CONFLICT(grant_id) DO UPDATE SET
            principal = excluded.principal,
            project_namespace = excluded.project_namespace,
            source_bounds_json = excluded.source_bounds_json,
            purposes_json = excluded.purposes_json,
            destination = excluded.destination,
            generation = excluded.generation,
            state = excluded.state,
            expires_at = excluded.expires_at,
            updated_at = excluded.updated_at`,
        )
        .run(
          grant.grantId,
          grant.principal,
          grant.projectNamespace,
          JSON.stringify(grant.sourceBounds),
          JSON.stringify(grant.purposes),
          grant.destination,
          grant.generation,
          grant.state,
          grant.expiresAt ?? null,
          grant.updatedAt,
        );
    });
  }

  getGrant(grantId: string): GrantRecord | null {
    const row = this.db
      .query("SELECT * FROM grants WHERE grant_id = ?")
      .get(grantId) as GrantRow | null;
    return row ? mapGrantRow(row) : null;
  }

  revokeGrant(
    grantId: string,
    nowMs: number,
  ): { readonly revoked: boolean; readonly cacheGeneration: number } {
    return this.runImmediateWriteTx(() => {
      const existing = this.getGrant(grantId);
      if (!existing) return { revoked: false, cacheGeneration: 0 };
      this.db
        .query(
          `UPDATE grants
           SET state = 'revoked', generation = generation + 1, updated_at = ?
           WHERE grant_id = ?`,
        )
        .run(nowMs, grantId);
      const cacheGeneration = this.bumpCacheGenerationInTx(existing.projectNamespace, nowMs);
      return { revoked: true, cacheGeneration };
    });
  }

  validateGrant(input: GrantValidationInput): GrantValidationResult {
    return validateGrantRecord(this.getGrant(input.grantId), input);
  }

  isSourceGrantActive(
    grantId: string,
    expectedGeneration: number,
    nowMs: number,
    deliveryContext?: SourceGrantDeliveryContext,
  ): boolean {
    return checkSourceGrantForDelivery(
      this.getGrant(grantId),
      expectedGeneration,
      nowMs,
      deliveryContext,
    );
  }

  ensureStreamEpoch(input: {
    readonly coords: WorkspaceCoordinates;
    readonly workspaceAnchor: WorkspaceAnchor | null;
    readonly status?: "active" | "parked" | "closed";
    readonly nowMs: number;
  }): StreamEpochRecord {
    if (!validateCoordinates(input.coords)) {
      throw new Error("repository.invalid_coordinates");
    }
    return this.runImmediateWriteTx(() => {
      const existing = this.getStreamEpoch(input.coords);
      if (existing) return existing;
      const cacheGen = this.getCacheGeneration(input.coords.projectNamespace);
      this.db
        .query(
          `INSERT INTO stream_epochs (
            project_namespace, worktree_id, task_stream_id, workspace_epoch_id,
            status, snapshot_revision, contiguous_cursor, last_ingested_seq,
            cache_generation, workspace_anchor_json, updated_at
          ) VALUES (?, ?, ?, ?, ?, 0, 0, 0, ?, ?, ?)`,
        )
        .run(
          input.coords.projectNamespace,
          input.coords.worktreeId,
          input.coords.taskStreamId,
          input.coords.workspaceEpochId,
          input.status ?? "active",
          cacheGen,
          input.workspaceAnchor ? JSON.stringify(input.workspaceAnchor) : null,
          input.nowMs,
        );
      return this.getStreamEpoch(input.coords)!;
    });
  }

  getStreamEpoch(coords: WorkspaceCoordinates): StreamEpochRecord | null {
    const row = this.db
      .query(
        `SELECT * FROM stream_epochs
         WHERE project_namespace = ? AND worktree_id = ?
           AND task_stream_id = ? AND workspace_epoch_id = ?`,
      )
      .get(
        coords.projectNamespace,
        coords.worktreeId,
        coords.taskStreamId,
        coords.workspaceEpochId,
      ) as StreamEpochRow | null;
    return row ? mapStreamRow(row) : null;
  }

  listStreamEpochs(projectNamespace: string, worktreeId?: string): readonly StreamEpochRecord[] {
    const rows =
      worktreeId !== undefined
        ? (this.db
            .query(
              `SELECT * FROM stream_epochs
               WHERE project_namespace = ? AND worktree_id = ?
               ORDER BY updated_at ASC`,
            )
            .all(projectNamespace, worktreeId) as StreamEpochRow[])
        : (this.db
            .query(
              `SELECT * FROM stream_epochs
               WHERE project_namespace = ?
               ORDER BY updated_at ASC`,
            )
            .all(projectNamespace) as StreamEpochRow[]);
    return rows.map(mapStreamRow);
  }

  updateStreamEpochStatus(
    coords: WorkspaceCoordinates,
    status: "active" | "parked" | "closed",
    workspaceAnchor: WorkspaceAnchor | null,
    nowMs: number,
  ): StreamEpochRecord | null {
    return this.runImmediateWriteTx(() => {
      const existing = this.getStreamEpoch(coords);
      if (!existing) return null;
      const anchor = workspaceAnchor !== null ? workspaceAnchor : existing.workspaceAnchor;
      this.db
        .query(
          `UPDATE stream_epochs
           SET status = ?, workspace_anchor_json = ?, updated_at = ?
           WHERE project_namespace = ? AND worktree_id = ?
             AND task_stream_id = ? AND workspace_epoch_id = ?`,
        )
        .run(
          status,
          anchor ? JSON.stringify(anchor) : null,
          nowMs,
          coords.projectNamespace,
          coords.worktreeId,
          coords.taskStreamId,
          coords.workspaceEpochId,
        );
      return this.getStreamEpoch(coords);
    });
  }

  claimIngestSequence(input: ClaimIngestSequenceInput): ClaimIngestSequenceResult {
    if (!validateCoordinates(input.coords)) {
      return { status: "denied", reason: "invalid_coordinates" };
    }
    try {
      return this.runImmediateWriteTx((): ClaimIngestSequenceResult => {
        const grantCheck = this.validateGrant({
          grantId: input.grantId,
          principal: input.principal,
          projectNamespace: input.coords.projectNamespace,
          requiredPurpose: "ingest",
          nowMs: input.nowMs,
        });
        if (!grantCheck.ok) {
          return { status: grantCheck.status, reason: grantCheck.reason };
        }
        if (!grantCheck.grant.sourceBounds.allowedSourceKinds.includes(input.sourceKind)) {
          return { status: "denied", reason: "source_kind_out_of_bounds" };
        }
        const allowedPrefixes = grantCheck.grant.sourceBounds.allowedPathPrefixes;
        if (allowedPrefixes !== undefined) {
          const candidatePaths = [
            input.boundObjectId,
            input.replayLocator?.exactLocator && !input.replayLocator.exactLocator.includes("://")
              ? input.replayLocator.exactLocator
              : null,
          ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
          if (candidatePaths.length === 0 && isArtifactSourceKind(input.sourceKind)) {
            return { status: "denied", reason: "source_path_out_of_bounds" };
          }
          for (const path of candidatePaths) {
            if (!isPathWithinAllowedPrefixes(path, allowedPrefixes)) {
              return { status: "denied", reason: "source_path_out_of_bounds" };
            }
          }
        }

        const stream = this.getStreamEpoch(input.coords);
        if (!stream || stream.status !== "active") {
          return { status: "conflict", reason: "stream_epoch_not_active" };
        }

        const committed = this.db
          .query(
            `SELECT commit_id, payload_digest, sequence FROM committed_events
             WHERE project_namespace = ? AND worktree_id = ?
               AND task_stream_id = ? AND workspace_epoch_id = ?
               AND event_id = ?`,
          )
          .get(
            input.coords.projectNamespace,
            input.coords.worktreeId,
            input.coords.taskStreamId,
            input.coords.workspaceEpochId,
            input.eventId,
          ) as { commit_id: string; payload_digest: string; sequence: number } | null;

        if (committed) {
          if (committed.payload_digest === input.payloadDigest) {
            return {
              status: "already_committed",
              sequence: committed.sequence,
              commitId: committed.commit_id,
            };
          }
          return { status: "conflict", reason: "event_id_payload_mismatch" };
        }

        const existingRow = this.db
          .query(
            `SELECT * FROM ingested_events
             WHERE project_namespace = ? AND worktree_id = ?
               AND task_stream_id = ? AND workspace_epoch_id = ?
               AND event_id = ?`,
          )
          .get(
            input.coords.projectNamespace,
            input.coords.worktreeId,
            input.coords.taskStreamId,
            input.coords.workspaceEpochId,
            input.eventId,
          ) as IngestedEventRow | null;

        if (existingRow) {
          if (existingRow.payload_digest === input.payloadDigest) {
            return {
              status: "duplicate",
              sequence: existingRow.sequence,
              grantGeneration: existingRow.grant_generation,
              state: existingRow.state,
            };
          }
          return { status: "conflict", reason: "event_id_payload_mismatch" };
        }

        const sequence =
          input.requestedSequence !== undefined
            ? input.requestedSequence
            : Math.max(stream.contiguousCursor, stream.lastIngestedSeq) + 1;

        if (!Number.isSafeInteger(sequence) || sequence <= stream.contiguousCursor) {
          return { status: "conflict", reason: "sequence_already_claimed" };
        }

        const seqTaken = this.db
          .query(
            `SELECT event_id FROM ingested_events
             WHERE project_namespace = ? AND worktree_id = ?
               AND task_stream_id = ? AND workspace_epoch_id = ?
               AND sequence = ?`,
          )
          .get(
            input.coords.projectNamespace,
            input.coords.worktreeId,
            input.coords.taskStreamId,
            input.coords.workspaceEpochId,
            sequence,
          ) as { event_id: string } | null;

        if (seqTaken) {
          return { status: "conflict", reason: "sequence_already_claimed" };
        }

        // P1-R3-2: Validate RAM backpressure/acceptance INSIDE BEGIN IMMEDIATE using the EXACT claimed
        // sequence & grantGeneration BEFORE persisting any row or advancing last_ingested_seq!
        // Prevents dual-connection sequence holes (no rejected slot can ever leave a missing seq before seq+1)!
        if (input.validateClaimed) {
          const check = input.validateClaimed({
            sequence,
            grantGeneration: grantCheck.grant.generation,
          });
          if (!check.ok) {
            if (check.status === "backpressure_overflow") {
              return {
                status: "backpressure_overflow",
                reason: check.reason,
                currentBytes: check.currentBytes,
                maxBytes: check.maxBytes,
              };
            }
            return { status: "conflict", reason: check.reason };
          }
        }

        this.db
          .query(
            `INSERT INTO ingested_events (
              project_namespace, worktree_id, task_stream_id, workspace_epoch_id,
              event_id, sequence, intent, authority, grant_id, grant_generation,
              source_kind, payload_digest, state, scoped_claim_key_json,
              base_revision_id, replay_locator_json, bound_object_id, observed_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?, ?, ?)`,
          )
          .run(
            input.coords.projectNamespace,
            input.coords.worktreeId,
            input.coords.taskStreamId,
            input.coords.workspaceEpochId,
            input.eventId,
            sequence,
            input.intent,
            input.authority,
            input.grantId,
            grantCheck.grant.generation,
            input.sourceKind,
            input.payloadDigest,
            input.scopedClaimKey ? JSON.stringify(input.scopedClaimKey) : null,
            input.baseRevisionId ?? null,
            input.replayLocator ? JSON.stringify(input.replayLocator) : null,
            input.boundObjectId ?? null,
            input.nowMs,
          );

        this.db
          .query(
            `UPDATE stream_epochs
             SET last_ingested_seq = MAX(last_ingested_seq, ?), updated_at = ?
             WHERE project_namespace = ? AND worktree_id = ?
               AND task_stream_id = ? AND workspace_epoch_id = ?`,
          )
          .run(
            sequence,
            input.nowMs,
            input.coords.projectNamespace,
            input.coords.worktreeId,
            input.coords.taskStreamId,
            input.coords.workspaceEpochId,
          );

        return {
          status: "claimed",
          sequence,
          grantGeneration: grantCheck.grant.generation,
        };
      });
    } catch (error) {
      if (error instanceof SqliteBusyExhaustedError) {
        return { status: "conflict", reason: "busy_exhausted" };
      }
      throw error;
    }
  }

  /** P1-R2-3 & P1-R3-2: Compensating release that never leaves a bare sequence hole if a higher seq exists! */
  releaseUncommittedIngestClaim(
    coords: WorkspaceCoordinates,
    eventId: string,
    sequence: number,
  ): boolean {
    return this.runImmediateWriteTx(() => {
      const higherRow = this.db
        .query(
          `SELECT MAX(sequence) AS max_other FROM ingested_events
           WHERE project_namespace = ? AND worktree_id = ?
             AND task_stream_id = ? AND workspace_epoch_id = ?
             AND event_id != ?`,
        )
        .get(
          coords.projectNamespace,
          coords.worktreeId,
          coords.taskStreamId,
          coords.workspaceEpochId,
          eventId,
        ) as { max_other: number | null } | null;

      if ((higherRow?.max_other ?? 0) > sequence) {
        const updated = this.db
          .query(
            `UPDATE ingested_events
             SET state = 'expired_turn', replay_locator_json = NULL
             WHERE project_namespace = ? AND worktree_id = ?
               AND task_stream_id = ? AND workspace_epoch_id = ?
               AND event_id = ? AND sequence = ? AND state = 'pending'`,
          )
          .run(
            coords.projectNamespace,
            coords.worktreeId,
            coords.taskStreamId,
            coords.workspaceEpochId,
            eventId,
            sequence,
          );
        return Number(updated.changes) > 0;
      }

      const deleted = this.db
        .query(
          `DELETE FROM ingested_events
           WHERE project_namespace = ? AND worktree_id = ?
             AND task_stream_id = ? AND workspace_epoch_id = ?
             AND event_id = ? AND sequence = ? AND state = 'pending'`,
        )
        .run(
          coords.projectNamespace,
          coords.worktreeId,
          coords.taskStreamId,
          coords.workspaceEpochId,
          eventId,
          sequence,
        );
      if (Number(deleted.changes) === 0) return false;

      const stream = this.getStreamEpoch(coords);
      if (!stream) return true;

      const nextWatermark = Math.max(stream.contiguousCursor, higherRow?.max_other ?? 0);
      this.db
        .query(
          `UPDATE stream_epochs
           SET last_ingested_seq = ?
           WHERE project_namespace = ? AND worktree_id = ?
             AND task_stream_id = ? AND workspace_epoch_id = ?`,
        )
        .run(
          nextWatermark,
          coords.projectNamespace,
          coords.worktreeId,
          coords.taskStreamId,
          coords.workspaceEpochId,
        );
      return true;
    });
  }

  markTurnEventsExpired(
    coords: WorkspaceCoordinates,
    eventIds: readonly string[],
    nowMs: number,
  ): MarkTurnExpiredResult {
    if (eventIds.length === 0) return { ok: true, updatedCount: 0 };
    try {
      const updatedCount = this.runImmediateWriteTx(() => {
        let count = 0;
        const stmt = this.db.query(
          `UPDATE ingested_events
           SET state = 'expired_turn', observed_at = ?
           WHERE project_namespace = ? AND worktree_id = ?
             AND task_stream_id = ? AND workspace_epoch_id = ?
             AND event_id = ? AND state = 'pending'`,
        );
        for (const eventId of eventIds) {
          const res = stmt.run(
            nowMs,
            coords.projectNamespace,
            coords.worktreeId,
            coords.taskStreamId,
            coords.workspaceEpochId,
            eventId,
          );
          count += Number(res.changes);
        }
        return count;
      });
      return { ok: true, updatedCount };
    } catch (error) {
      if (error instanceof SqliteBusyExhaustedError) {
        return { ok: false, reason: "busy_exhausted" };
      }
      throw error;
    }
  }

  listIngestedMeta(coords: WorkspaceCoordinates): readonly IngestedEventMeta[] {
    const rows = this.db
      .query(
        `SELECT * FROM ingested_events
         WHERE project_namespace = ? AND worktree_id = ?
           AND task_stream_id = ? AND workspace_epoch_id = ?
         ORDER BY sequence ASC`,
      )
      .all(
        coords.projectNamespace,
        coords.worktreeId,
        coords.taskStreamId,
        coords.workspaceEpochId,
      ) as IngestedEventRow[];
    return rows.map(mapIngestedEventRow);
  }

  listReplayStubs(coords: WorkspaceCoordinates): readonly PendingReplayStub[] {
    const stubs: PendingReplayStub[] = [];
    for (const meta of this.listIngestedMeta(coords)) {
      if (meta.state === "pending" && meta.replayLocator) {
        stubs.push({
          coords: meta.coords,
          eventId: meta.eventId,
          sequence: meta.sequence,
          intent: meta.intent,
          authority: meta.authority,
          grantId: meta.grantId,
          grantGeneration: meta.grantGeneration,
          sourceKind: meta.sourceKind,
          replayLocator: meta.replayLocator,
          payloadDigest: meta.payloadDigest,
          observedAt: meta.observedAt,
          scopedClaimKey: meta.scopedClaimKey,
          baseRevisionId: meta.baseRevisionId,
        });
      }
    }
    return stubs;
  }

  /**
   * Snapshot-consistent lightweight read view (C02 / N01 / P1-R2-4):
   * Loads ONLY index metadata (label, tags, scope, claimKey, validity, grantId) without
   * eagerly reading `detail` or `evidence_edges` for unrelated notes!
   */
  acquireReadView(input: {
    readonly coords: WorkspaceCoordinates;
    readonly principal: string;
    readonly grantId: string;
    readonly requiredPurpose: GrantPurpose;
    readonly requiredDeliveryPurposes?: readonly GrantPurpose[];
    readonly destination?: string;
    readonly allowedScopes?: readonly DurableScope[];
    readonly nowMs: number;
  }):
    | { readonly ok: true; readonly view: ReadViewHandle }
    | { readonly ok: false; readonly status: "denied" | "revoked" | "unavailable"; readonly reason: string } {
    this.db.exec("BEGIN DEFERRED;");
    try {
      const grantCheck = this.validateGrant({
        grantId: input.grantId,
        principal: input.principal,
        projectNamespace: input.coords.projectNamespace,
        requiredPurpose: input.requiredPurpose,
        destination: input.destination,
        nowMs: input.nowMs,
      });
      if (!grantCheck.ok) {
        this.db.exec("ROLLBACK;");
        return { ok: false, status: grantCheck.status, reason: grantCheck.reason };
      }
      for (const extraPurpose of input.requiredDeliveryPurposes ?? []) {
        const extraCheck = this.validateGrant({
          grantId: input.grantId,
          principal: input.principal,
          projectNamespace: input.coords.projectNamespace,
          requiredPurpose: extraPurpose,
          destination: input.destination,
          nowMs: input.nowMs,
        });
        if (!extraCheck.ok) {
          this.db.exec("ROLLBACK;");
          return { ok: false, status: extraCheck.status, reason: extraCheck.reason };
        }
      }

      const stream = this.getStreamEpoch(input.coords);
      if (!stream) {
        this.db.exec("ROLLBACK;");
        return { ok: false, status: "unavailable", reason: "stream_epoch_not_found" };
      }

      const allowedScopes = new Set<DurableScope>(input.allowedScopes ?? ["project", "personal", "team"]);
      const latestSnapshot = this.getLatestSnapshot(input.coords);
      const deliveryContext: SourceGrantDeliveryContext = {
        destination: input.destination ?? grantCheck.grant.destination,
        requiredPurposes: Array.from(
          new Set<GrantPurpose>([input.requiredPurpose, ...(input.requiredDeliveryPurposes ?? [])]),
        ),
        callerAllowedSourceKinds: grantCheck.grant.sourceBounds.allowedSourceKinds,
        callerAllowedPathPrefixes: grantCheck.grant.sourceBounds.allowedPathPrefixes,
      };

      const indexRows = this.db
        .query(
          `SELECT revision_id, scope, project_namespace, claim_key, kind, validity,
                  applicability, grant_id, grant_generation, created_at,
                  superseded_target_revision_id,
                  json_extract(effective_content_json, '$.label') AS label,
                  json_extract(effective_content_json, '$.tags') AS tags_json,
                  json_extract(provenance_json, '$.sourceKind') AS source_kind,
                  json_extract(provenance_json, '$.sourceRef') AS source_ref,
                  CASE WHEN strategy IS NOT NULL AND substr(strategy, 1, 25) = 'MEMORY_ENTRY_HEADER_JSON:' THEN 1 ELSE 0 END AS has_entry_meta
           FROM note_revisions
           WHERE project_namespace = ?
           ORDER BY created_at ASC`,
        )
        .all(input.coords.projectNamespace) as RevisionIndexRow[];

      // Lightweight binding index (no outcome_detail / no full evidence hydration -> zero evidenceReads increment!)
      const bindingRows = this.db
        .query(
          `SELECT edge_id, target_revision_id, source_kind, outcome,
                  bound_object_id, bound_object_version, content_identity,
                  worktree_id, exact_locator, dependency_invalidated, invalidation_reason
           FROM evidence_edges
           WHERE project_namespace = ?`,
        )
        .all(input.coords.projectNamespace) as {
        edge_id: string;
        target_revision_id: string;
        source_kind: SourceKind;
        outcome: "observed" | "gap";
        bound_object_id: string | null;
        bound_object_version: string | null;
        content_identity: string | null;
        worktree_id: string | null;
        exact_locator: string | null;
        dependency_invalidated: number;
        invalidation_reason: string | null;
      }[];
      const bindingsByRev = new Map<string, RevisionArtifactBinding[]>();
      for (const b of bindingRows) {
        const list = bindingsByRev.get(b.target_revision_id) ?? [];
        list.push({
          edgeId: b.edge_id,
          sourceKind: b.source_kind,
          outcome: b.outcome,
          boundObjectId: b.bound_object_id,
          boundObjectVersion: b.bound_object_version,
          contentIdentity: b.content_identity,
          worktreeId: b.worktree_id,
          exactLocator: b.exact_locator,
          dependencyInvalidated: b.dependency_invalidated === 1,
          invalidationReason: b.invalidation_reason,
        });
        bindingsByRev.set(b.target_revision_id, list);
      }

      const indexById = new Map<string, RevisionIndexRow>();
      const supersededIds = new Set<string>();
      for (const row of indexRows) {
        indexById.set(row.revision_id, row);
        if (row.superseded_target_revision_id) {
          supersededIds.add(row.superseded_target_revision_id);
        }
      }

      const canReadIndex = (row: RevisionIndexRow, lc: RecallLifecycleRecord): boolean => {
        if (!allowedScopes.has(row.scope)) return false;
        if (lc.retentionState === "revoked" || lc.retentionState === "erased") return false;
        const bindings = bindingsByRev.get(row.revision_id) ?? [];
        const boundPaths = extractBoundPathsFromArtifactBindings(
          bindings,
          row.source_kind,
          row.source_ref,
        );
        if (
          !this.isSourceGrantActive(row.grant_id, row.grant_generation, input.nowMs, {
            ...deliveryContext,
            sourceKind: row.source_kind,
            boundPaths,
          })
        ) {
          return false;
        }
        return true;
      };

      const isProposalRejection = (row: RevisionIndexRow): boolean =>
        row.validity === "superseded" &&
        row.superseded_target_revision_id !== null &&
        indexById.get(row.superseded_target_revision_id)?.validity === "proposed";

      const activeByScopeKey = new Map<string, RevisionIndexRow>();
      const fromSnapshotKeys = new Set<string>();
      for (const revId of latestSnapshot?.revisionSet ?? []) {
        const row = indexById.get(revId);
        const lc = this.getLifecycle(revId);
        if (!row || !lc || !canReadIndex(row, lc)) continue;
        if (isProposalRejection(row)) continue;
        const sk = `${row.scope}\u0000${row.claim_key}`;
        const existing = activeByScopeKey.get(sk);
        if (existing && existing.validity !== "proposed" && row.validity === "proposed") {
          continue;
        }
        activeByScopeKey.set(sk, row);
        fromSnapshotKeys.add(sk);
      }

      const lateParkedOnlyRevisionIds = new Set<string>();
      const parkedStreamRows = this.db
        .query(
          `SELECT * FROM stream_epochs
           WHERE project_namespace = ? AND status = 'parked'`,
        )
        .all(input.coords.projectNamespace) as StreamEpochRow[];
      const thisCoordsKey = coordinatesKey(input.coords);
      for (const pRow of parkedStreamRows) {
        const pStream = mapStreamRow(pRow);
        if (coordinatesKey(pStream.coords) === thisCoordsKey) continue;
        const lateSnapRows = this.db
          .query(
            `SELECT revision_set_json FROM snapshots
             WHERE project_namespace = ? AND worktree_id = ?
               AND task_stream_id = ? AND workspace_epoch_id = ?
               AND created_at > ?`,
          )
          .all(
            pStream.coords.projectNamespace,
            pStream.coords.worktreeId,
            pStream.coords.taskStreamId,
            pStream.coords.workspaceEpochId,
            pStream.updatedAt,
          ) as { revision_set_json: string }[];
        for (const snapRow of lateSnapRows) {
          for (const revId of JSON.parse(snapRow.revision_set_json) as string[]) {
            const idxRow = indexById.get(revId);
            if (idxRow && idxRow.created_at > pStream.updatedAt) {
              lateParkedOnlyRevisionIds.add(revId);
            }
          }
        }
      }

      for (const row of indexRows) {
        if (supersededIds.has(row.revision_id)) continue;
        if (lateParkedOnlyRevisionIds.has(row.revision_id)) continue;
        if (isProposalRejection(row)) continue;
        const lc = this.getLifecycle(row.revision_id);
        if (!lc || !canReadIndex(row, lc)) continue;
        const sk = `${row.scope}\u0000${row.claim_key}`;
        const existing = activeByScopeKey.get(sk);
        if (!existing) {
          activeByScopeKey.set(sk, row);
          continue;
        }
        if (existing.validity === "proposed" && row.validity !== "proposed") {
          activeByScopeKey.set(sk, row);
          fromSnapshotKeys.delete(sk);
          continue;
        }
        if (row.validity === "proposed" && existing.validity !== "proposed") {
          continue;
        }
        if (!fromSnapshotKeys.has(sk)) {
          activeByScopeKey.set(sk, row);
        }
      }

      const revisionIndex: RevisionIndexEntry[] = [];
      const lifecycles = new Map<string, RecallLifecycleRecord>();
      for (const row of activeByScopeKey.values()) {
        revisionIndex.push(mapRevisionIndexRow(row, bindingsByRev.get(row.revision_id) ?? []));
        lifecycles.set(row.revision_id, this.getLifecycle(row.revision_id)!);
      }

      const openConflicts = this.listOpenConflicts(input.coords)
        .map((conflict) => ({
          ...conflict,
          proposals: conflict.proposals.filter((prop) => {
            const propLc = this.getLifecycle(prop.proposedRevision.revisionId);
            if (propLc && (propLc.retentionState === "erased" || propLc.retentionState === "revoked")) {
              return false;
            }
            return this.isSourceGrantActive(
              prop.proposedRevision.grantId,
              prop.proposedRevision.grantGeneration,
              input.nowMs,
              { ...deliveryContext, sourceKind: prop.proposedRevision.provenance.sourceKind },
            );
          }),
        }))
        .filter((conflict) => conflict.proposals.length >= 2);

      const ingestedMeta = this.listIngestedMeta(input.coords);
      const replayStubs = this.listReplayStubs(input.coords);
      const cacheGeneration = this.getCacheGeneration(input.coords.projectNamespace);

      this.db.exec("COMMIT;");

      const pinId = `pin-${this.nextPinSeq++}`;
      this.readerPins.set(pinId, {
        coordsKey: coordinatesKey(input.coords),
        snapshotRevision: stream.snapshotRevision,
      });

      return {
        ok: true,
        view: {
          pinId,
          coords: stream.coords,
          principal: input.principal,
          grantId: grantCheck.grant.grantId,
          grantGeneration: grantCheck.grant.generation,
          snapshotRevision: stream.snapshotRevision,
          contiguousCursor: stream.contiguousCursor,
          lastIngestedSeq: stream.lastIngestedSeq,
          cacheGeneration,
          workspaceAnchor: stream.workspaceAnchor,
          revisionIndex,
          lifecycles,
          openConflicts,
          replayStubs,
          ingestedMeta,
          coverageGaps: [],
        },
      };
    } catch (error) {
      if (this.db.inTransaction) this.db.exec("ROLLBACK;");
      throw error;
    }
  }

  releaseReadView(pinId: string): void {
    this.readerPins.delete(pinId);
    // Secondary-2: Automatically flush deferred physical WAL cleanup once the last in-flight reader finishes!
    if (this.readerPins.size === 0 && this.pendingPhysicalCleanup) {
      this.flushPendingPhysicalCleanup();
    }
  }

  activeReaderPinCount(): number {
    return this.readerPins.size;
  }

  commitSettlement(request: SettlementCommitRequest): SettlementCommitResult {
    if (request.schemaVersion !== PROTOCOL_SCHEMA_VERSION) {
      return { status: "unsupported", reason: "unsupported_schema_version" };
    }
    if (!validateCoordinates(request.coords)) {
      return { status: "denied", reason: "invalid_coordinates" };
    }

    try {
      return this.runImmediateWriteTx((): SettlementCommitResult => {
        // 1. Live grant check FIRST inside write lock.
        const grantCheck = this.validateGrant({
          grantId: request.grantId,
          principal: request.principal,
          projectNamespace: request.coords.projectNamespace,
          requiredPurpose: "settle",
          expectedGeneration: request.expectedGrantGeneration,
          nowMs: request.nowMs,
        });
        if (!grantCheck.ok) {
          return { status: grantCheck.status, reason: grantCheck.reason };
        }

        const stream = this.getStreamEpoch(request.coords);
        if (!stream || stream.status === "closed") {
          return { status: "conflict", reason: "stream_epoch_mismatch" };
        }

        // 2. Idempotency check by commitId.
        const existingReceipt = this.getCommitReceipt(request.coords, request.commitId);
        if (existingReceipt) {
          if (existingReceipt.payloadDigest === request.payloadDigest) {
            if (request.alignToHead === true) {
              const checkDisps =
                request.dispositions.length > 0 ? request.dispositions : existingReceipt.dispositions;
              for (const disp of checkDisps) {
                const prior = this.db
                  .query(
                    `SELECT payload_digest FROM committed_events
                     WHERE project_namespace = ? AND worktree_id = ?
                       AND task_stream_id = ? AND workspace_epoch_id = ?
                       AND event_id = ?`,
                  )
                  .get(
                    request.coords.projectNamespace,
                    request.coords.worktreeId,
                    request.coords.taskStreamId,
                    request.coords.workspaceEpochId,
                    disp.eventId,
                  ) as { payload_digest: string } | null;
                const hasIncomingDigest = Object.prototype.hasOwnProperty.call(
                  request.eventPayloadDigests,
                  disp.eventId,
                );
                const incomingDigest = hasIncomingDigest
                  ? request.eventPayloadDigests[disp.eventId]
                  : undefined;
                if (
                  !prior ||
                  typeof incomingDigest !== "string" ||
                  incomingDigest.length === 0 ||
                  prior.payload_digest !== incomingDigest
                ) {
                  return {
                    status: "conflict",
                    reason: "event_id_payload_mismatch",
                    currentSnapshotRevision: stream.snapshotRevision,
                    currentCursor: stream.contiguousCursor,
                  };
                }
              }
            }
            return { status: "already_applied", receipt: existingReceipt };
          }
          return {
            status: "conflict",
            reason: "idempotency_payload_mismatch",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }

        // 3. Per-event ID idempotency / re-batching check.
        if (request.dispositions.length === 0) {
          return {
            status: "conflict",
            reason: "non_contiguous_prefix",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }

        let committedCount = 0;
        const priorCommitIdByEvent = new Map<string, string>();
        const priorCommitIds = new Set<string>();
        for (const disp of request.dispositions) {
          const prior = this.db
            .query(
              `SELECT commit_id, payload_digest FROM committed_events
               WHERE project_namespace = ? AND worktree_id = ?
                 AND task_stream_id = ? AND workspace_epoch_id = ?
                 AND event_id = ?`,
            )
            .get(
              request.coords.projectNamespace,
              request.coords.worktreeId,
              request.coords.taskStreamId,
              request.coords.workspaceEpochId,
              disp.eventId,
            ) as { commit_id: string; payload_digest: string } | null;

          const hasIncomingDigest = Object.prototype.hasOwnProperty.call(
            request.eventPayloadDigests,
            disp.eventId,
          );
          const incomingDigest = hasIncomingDigest
            ? request.eventPayloadDigests[disp.eventId]
            : undefined;
          if (prior) {
            const digestMismatch =
              request.alignToHead === true
                ? typeof incomingDigest !== "string" ||
                  incomingDigest.length === 0 ||
                  prior.payload_digest !== incomingDigest
                : incomingDigest !== undefined && prior.payload_digest !== incomingDigest;
            if (digestMismatch) {
              return {
                status: "conflict",
                reason: "event_id_payload_mismatch",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            committedCount += 1;
            priorCommitIdByEvent.set(disp.eventId, prior.commit_id);
            priorCommitIds.add(prior.commit_id);
          }
        }

        if (committedCount === request.dispositions.length) {
          const receiptsByCommit = new Map<string, CommitReceiptRecord>();
          let allDispositionsEquivalent = true;
          let latestCoveringReceipt: CommitReceiptRecord | null = null;

          for (const priorCid of priorCommitIds) {
            const priorReceipt = this.getCommitReceipt(request.coords, priorCid);
            if (!priorReceipt) {
              allDispositionsEquivalent = false;
              break;
            }
            receiptsByCommit.set(priorCid, priorReceipt);
            if (
              !latestCoveringReceipt ||
              priorReceipt.publishedSnapshotRevision > latestCoveringReceipt.publishedSnapshotRevision
            ) {
              latestCoveringReceipt = priorReceipt;
            }
          }

          if (allDispositionsEquivalent && latestCoveringReceipt) {
            for (const disp of request.dispositions) {
              const priorCid = priorCommitIdByEvent.get(disp.eventId)!;
              const priorReceipt = receiptsByCommit.get(priorCid);
              const priorDisp = priorReceipt?.dispositions.find((d) => d.eventId === disp.eventId);
              if (
                !priorDisp ||
                (!request.alignToHead && priorDisp.sequence !== disp.sequence) ||
                priorDisp.kind !== disp.kind ||
                (priorDisp.publishedRevisionId ?? null) !== (disp.publishedRevisionId ?? null)
              ) {
                allDispositionsEquivalent = false;
                break;
              }
            }
          }

          if (allDispositionsEquivalent && latestCoveringReceipt) {
            return { status: "already_applied", receipt: latestCoveringReceipt };
          }
          if (stream.snapshotRevision !== request.expectedSnapshotRevision) {
            return {
              status: "conflict",
              reason: "stale_snapshot",
              currentSnapshotRevision: stream.snapshotRevision,
              currentCursor: stream.contiguousCursor,
            };
          }
          return {
            status: "conflict",
            reason: "event_id_payload_mismatch",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }

        // 4. Validate source grants, source bounds & artifact version bindings.
        for (const rev of request.newRevisions) {
          if (
            !this.isSourceGrantActive(rev.grantId, rev.grantGeneration, request.nowMs, {
              projectNamespace: request.coords.projectNamespace,
            })
          ) {
            return { status: "revoked", reason: "revision_source_grant_inactive" };
          }
        }
        for (const edge of request.newEvidenceEdges) {
          if (
            !this.isSourceGrantActive(edge.grantId, edge.grantGeneration, request.nowMs, {
              projectNamespace: request.coords.projectNamespace,
              sourceKind: edge.sourceKind,
            })
          ) {
            return { status: "revoked", reason: "evidence_source_grant_inactive" };
          }
          if (!grantCheck.grant.sourceBounds.allowedSourceKinds.includes(edge.sourceKind)) {
            return { status: "denied", reason: "source_kind_out_of_bounds" };
          }
          if (!validateArtifactEvidence(edge)) {
            return { status: "denied", reason: "unversioned_artifact_claim" };
          }
        }

        // 5. Tombstone anti-resurrection check.
        for (const rev of request.newRevisions) {
          const existingLc = this.getLifecycle(rev.revisionId);
          if (existingLc?.retentionState === "erased") {
            return {
              status: "conflict",
              reason: "cannot_resurrect_erased_revision",
              currentSnapshotRevision: stream.snapshotRevision,
              currentCursor: stream.contiguousCursor,
            };
          }
        }

        // 5a. Optional single-writer head alignment (r11 O1.15 R-1):
        // Within the same IMMEDIATE transaction, renumber uncommitted events after contiguousCursor
        // so this request's events sit at contiguousCursor + 1..k while all other uncommitted events
        // remain preserved behind them in original relative order, and adopt current snapshotRevision.
        // A savepoint guarantees that any rejected settle leaves `ingested_events` untouched.
        let alignSavepointActive = false;
        const rollbackAlignSavepoint = (): void => {
          if (!alignSavepointActive) return;
          alignSavepointActive = false;
          if (this.db.inTransaction) {
            this.db.exec("ROLLBACK TO SAVEPOINT ls_align_head; RELEASE SAVEPOINT ls_align_head;");
          }
        };
        const releaseAlignSavepoint = (): void => {
          if (!alignSavepointActive) return;
          alignSavepointActive = false;
          this.db.exec("RELEASE SAVEPOINT ls_align_head;");
        };

        try {
        let effectiveDispositions: readonly EventDisposition[] = request.dispositions;
        let effectiveExpectedSnapshotRevision = request.expectedSnapshotRevision;
        if (request.alignToHead === true && committedCount === 0) {
          effectiveExpectedSnapshotRevision = stream.snapshotRevision;
          const requestedEventIdSet = new Set<string>();
          let hasDuplicateEventId = false;
          for (const disp of request.dispositions) {
            if (requestedEventIdSet.has(disp.eventId)) {
              hasDuplicateEventId = true;
              break;
            }
            requestedEventIdSet.add(disp.eventId);
          }
          if (!hasDuplicateEventId) {
            const unsettledRows = this.db
              .query(
                `SELECT event_id, sequence
                 FROM ingested_events
                 WHERE project_namespace = ? AND worktree_id = ?
                   AND task_stream_id = ? AND workspace_epoch_id = ?
                   AND sequence > ?
                 ORDER BY sequence ASC`,
              )
              .all(
                request.coords.projectNamespace,
                request.coords.worktreeId,
                request.coords.taskStreamId,
                request.coords.workspaceEpochId,
                stream.contiguousCursor,
              ) as Array<{ event_id: string; sequence: number }>;

            const unsettledById = new Map<string, number>();
            for (const row of unsettledRows) {
              unsettledById.set(row.event_id, row.sequence);
            }
            const allRequestedUnsettled = request.dispositions.every((d) => unsettledById.has(d.eventId));
            if (allRequestedUnsettled) {
              const requestedInOrder = [...request.dispositions]
                .sort((a, b) => a.sequence - b.sequence)
                .map((d) => d.eventId);
              const otherEventIds = unsettledRows
                .filter((row) => !requestedEventIdSet.has(row.event_id))
                .map((row) => row.event_id);
              const desiredOrder = [...requestedInOrder, ...otherEventIds];

              const targetSeqByEventId = new Map<string, number>();
              let needsDbRenumber = false;
              for (let i = 0; i < desiredOrder.length; i += 1) {
                const eventId = desiredOrder[i]!;
                const targetSeq = stream.contiguousCursor + 1 + i;
                targetSeqByEventId.set(eventId, targetSeq);
                if (unsettledById.get(eventId) !== targetSeq) {
                  needsDbRenumber = true;
                }
              }

              if (needsDbRenumber) {
                const maxSeqRow = this.db
                  .query(
                    `SELECT MAX(sequence) AS max_seq
                     FROM ingested_events
                     WHERE project_namespace = ? AND worktree_id = ?
                       AND task_stream_id = ? AND workspace_epoch_id = ?`,
                  )
                  .get(
                    request.coords.projectNamespace,
                    request.coords.worktreeId,
                    request.coords.taskStreamId,
                    request.coords.workspaceEpochId,
                  ) as { max_seq: number | null } | null;
                const tempBase =
                  Math.max(stream.contiguousCursor, stream.lastIngestedSeq, maxSeqRow?.max_seq ?? 0) + 1;
                this.db.exec("SAVEPOINT ls_align_head;");
                alignSavepointActive = true;
                const updateSeqStmt = this.db.query(
                  `UPDATE ingested_events
                   SET sequence = ?
                   WHERE project_namespace = ? AND worktree_id = ?
                     AND task_stream_id = ? AND workspace_epoch_id = ?
                     AND event_id = ?`,
                );
                // Two-phase renumber avoids UNIQUE (stream, sequence) collisions.
                for (let i = 0; i < desiredOrder.length; i += 1) {
                  updateSeqStmt.run(
                    tempBase + i,
                    request.coords.projectNamespace,
                    request.coords.worktreeId,
                    request.coords.taskStreamId,
                    request.coords.workspaceEpochId,
                    desiredOrder[i]!,
                  );
                }
                for (let i = 0; i < desiredOrder.length; i += 1) {
                  updateSeqStmt.run(
                    stream.contiguousCursor + 1 + i,
                    request.coords.projectNamespace,
                    request.coords.worktreeId,
                    request.coords.taskStreamId,
                    request.coords.workspaceEpochId,
                    desiredOrder[i]!,
                  );
                }
              }

              effectiveDispositions = request.dispositions.map((disp) => ({
                ...disp,
                sequence: targetSeqByEventId.get(disp.eventId)!,
              }));
            }
          }
        }

        // 5b. Phase 1b pre-conflict supersession validation (batch uniqueness, target ownership,
        // full originating event identity/sequence/payloadDigest/source-grant, entry-kind scope,
        // pre-written verification proofs, and acyclicity) — rejects BEFORE any ConflictRecord write!
        const preCheck = validateSupersessionPreConflict({
          coords: request.coords,
          projectNamespace: request.coords.projectNamespace,
          newRevisions: request.newRevisions,
          newEvidenceEdges: request.newEvidenceEdges,
          dispositions: effectiveDispositions,
          eventPayloadDigests: request.eventPayloadDigests,
          lookupRevision: (id) => this.getRevision(id),
          lookupLifecycle: (id) => this.getLifecycle(id),
          lookupEvidenceForRevision: (id) => this.getEvidenceForRevision(id),
          lookupIngestedEventById: (eventId) => {
            const row = this.db
              .query(
                `SELECT * FROM ingested_events
                 WHERE project_namespace = ? AND worktree_id = ?
                   AND task_stream_id = ? AND workspace_epoch_id = ?
                   AND event_id = ?`,
              )
              .get(
                request.coords.projectNamespace,
                request.coords.worktreeId,
                request.coords.taskStreamId,
                request.coords.workspaceEpochId,
                eventId,
              ) as IngestedEventRow | null;
            return row ? mapIngestedEventRow(row) : null;
          },
          lookupIngestedEventBySequence: (sequence) => {
            const row = this.db
              .query(
                `SELECT * FROM ingested_events
                 WHERE project_namespace = ? AND worktree_id = ?
                   AND task_stream_id = ? AND workspace_epoch_id = ?
                   AND sequence = ?`,
              )
              .get(
                request.coords.projectNamespace,
                request.coords.worktreeId,
                request.coords.taskStreamId,
                request.coords.workspaceEpochId,
                sequence,
              ) as IngestedEventRow | null;
            return row ? mapIngestedEventRow(row) : null;
          },
          isEventSourceGrantActive: (ev) =>
            this.isSourceGrantActive(ev.grantId, ev.grantGeneration, request.nowMs, {
              projectNamespace: request.coords.projectNamespace,
              sourceKind: ev.sourceKind,
              boundPaths: ev.boundObjectId ? [ev.boundObjectId] : undefined,
            }),
          isGrantActive: (gid, gen) =>
            this.isSourceGrantActive(gid, gen, request.nowMs, {
              projectNamespace: request.coords.projectNamespace,
            }),
          loadTrustState: () => this.loadPersistedTrustState(),
        });
        if (!preCheck.ok) {
          if (preCheck.status === "conflict") {
            return {
              status: "conflict",
              reason: preCheck.reason,
              currentSnapshotRevision: stream.snapshotRevision,
              currentCursor: stream.contiguousCursor,
            };
          }
          if (preCheck.status === "revoked") {
            return { status: "revoked", reason: preCheck.reason };
          }
          return { status: "denied", reason: preCheck.reason };
        }

        // 6. Competing replacement detection (C09 — preserved for legitimate authorized writers).
        for (const incoming of request.newRevisions) {
          const baseRevId = incoming.supersededTargetRevisionId ?? incoming.parentRevisionId;
          if (!baseRevId) continue;
          const competing = this.findCompetingReplacementInTx(
            request.coords.projectNamespace,
            incoming.scope,
            incoming.claimKey,
            baseRevId,
            incoming,
          );
          if (competing) {
            rollbackAlignSavepoint();
            const conflict = this.recordCompetingConflictInTx(
              request.coords,
              incoming,
              competing,
              baseRevId,
              request.writerId,
              request.commitId,
              effectiveDispositions[0]!.eventId,
              request.nowMs,
            );
            return {
              status: "conflict",
              reason: "competing_replacement",
              conflict,
              currentSnapshotRevision: stream.snapshotRevision,
              currentCursor: stream.contiguousCursor,
            };
          }
        }

        // 6b. Phase 1b active-head supersession check (strictly AFTER Step 6 inside TX):
        // preserves C09 ConflictRecord when a stale authorized writer targets an old ancestor while
        // a conflicting active head exists for the same (scope, claimKey).
        if (request.newRevisions.some((r) => Boolean(r.supersededTargetRevisionId))) {
          const currentActiveIds = this.collectActiveHeadIdsInTx(request.coords);
          const headCheck = validateSupersessionActiveHead({
            newRevisions: request.newRevisions,
            activeRevisionIds: currentActiveIds,
            findActiveHeadForScopeClaim: (scope, claimKey) =>
              this.findActiveHeadForScopeClaimInTx(
                request.coords.projectNamespace,
                scope,
                claimKey,
                currentActiveIds,
              ),
          });
          if (!headCheck.ok) {
            if (headCheck.kind === "competing_with_active_head") {
              rollbackAlignSavepoint();
              const conflict = this.recordCompetingConflictInTx(
                request.coords,
                headCheck.incoming,
                headCheck.activeHead,
                headCheck.targetRevisionId,
                request.writerId,
                request.commitId,
                effectiveDispositions[0]!.eventId,
                request.nowMs,
              );
              return {
                status: "conflict",
                reason: "competing_replacement",
                conflict,
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            return {
              status: "conflict",
              reason: headCheck.reason,
              currentSnapshotRevision: stream.snapshotRevision,
              currentCursor: stream.contiguousCursor,
            };
          }
        }

        // 7. Compare-and-swap check on snapshot_revision.
        if (stream.snapshotRevision !== effectiveExpectedSnapshotRevision) {
          return {
            status: "conflict",
            reason: "stale_snapshot",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }

        // 8. Strictly contiguous prefix starting at contiguousCursor + 1.
        if (committedCount > 0) {
          return {
            status: "conflict",
            reason: "non_contiguous_prefix",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }

        const sorted = [...effectiveDispositions].sort((a, b) => a.sequence - b.sequence);
        let expectedSeq = stream.contiguousCursor + 1;
        for (const disp of sorted) {
          if (disp.sequence !== expectedSeq) {
            return {
              status: "conflict",
              reason: "non_contiguous_prefix",
              currentSnapshotRevision: stream.snapshotRevision,
              currentCursor: stream.contiguousCursor,
            };
          }
          expectedSeq += 1;
        }

        // 9. P1-R2-2 & R2-1B-1: Verify every disposition matches claimed (stream, sequence, eventId, payloadDigest)
        // AND independently recheck the original event's source grant + generation + bounds at commit time!
        for (const disp of sorted) {
          const claimedAtSeq = this.db
            .query(
              `SELECT event_id, sequence, payload_digest, grant_id, grant_generation, source_kind, bound_object_id
               FROM ingested_events
               WHERE project_namespace = ? AND worktree_id = ?
                 AND task_stream_id = ? AND workspace_epoch_id = ?
                 AND sequence = ?`,
            )
            .get(
              request.coords.projectNamespace,
              request.coords.worktreeId,
              request.coords.taskStreamId,
              request.coords.workspaceEpochId,
              disp.sequence,
            ) as {
            event_id: string;
            sequence: number;
            payload_digest: string;
            grant_id: string;
            grant_generation: number;
            source_kind: SourceKind;
            bound_object_id: string | null;
          } | null;

          const claimedById = this.db
            .query(
              `SELECT event_id, sequence, payload_digest, grant_id, grant_generation, source_kind, bound_object_id
               FROM ingested_events
               WHERE project_namespace = ? AND worktree_id = ?
                 AND task_stream_id = ? AND workspace_epoch_id = ?
                 AND event_id = ?`,
            )
            .get(
              request.coords.projectNamespace,
              request.coords.worktreeId,
              request.coords.taskStreamId,
              request.coords.workspaceEpochId,
              disp.eventId,
            ) as {
            event_id: string;
            sequence: number;
            payload_digest: string;
            grant_id: string;
            grant_generation: number;
            source_kind: SourceKind;
            bound_object_id: string | null;
          } | null;

          const incomingDigest = request.eventPayloadDigests[disp.eventId];

          if (claimedAtSeq) {
            if (claimedAtSeq.event_id !== disp.eventId) {
              return {
                status: "conflict",
                reason: "claimed_event_identity_mismatch",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            if (incomingDigest === undefined || claimedAtSeq.payload_digest !== incomingDigest) {
              return {
                status: "conflict",
                reason: "event_id_payload_mismatch",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            if (
              !this.isSourceGrantActive(
                claimedAtSeq.grant_id,
                claimedAtSeq.grant_generation,
                request.nowMs,
                {
                  projectNamespace: request.coords.projectNamespace,
                  sourceKind: claimedAtSeq.source_kind,
                  boundPaths: claimedAtSeq.bound_object_id
                    ? [claimedAtSeq.bound_object_id]
                    : undefined,
                },
              )
            ) {
              return {
                status: "revoked",
                reason: "consumed_event_source_grant_inactive",
              };
            }
          } else {
            // Only legacy migrated v1 unrecoverable gaps without an ingested_events row may close
            // via recorded_unavailable_evidence at or below lastIngestedSeq!
            const isLegacyUnrecordedGap =
              disp.sequence <= stream.lastIngestedSeq &&
              disp.kind === "recorded_unavailable_evidence" &&
              !claimedById;
            if (!isLegacyUnrecordedGap) {
              return {
                status: "conflict",
                reason: "claimed_event_identity_mismatch",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
          }

          if (claimedById) {
            if (claimedById.sequence !== disp.sequence) {
              return {
                status: "conflict",
                reason: "claimed_event_identity_mismatch",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            if (incomingDigest === undefined || claimedById.payload_digest !== incomingDigest) {
              return {
                status: "conflict",
                reason: "event_id_payload_mismatch",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
          }
        }

        const lifecycleByRev = new Map<string, RecallLifecycleRecord>();
        for (const lc of request.newLifecycles) {
          if (lc.projectNamespace !== request.coords.projectNamespace) {
            return { status: "denied", reason: "project_mismatch" };
          }
          lifecycleByRev.set(lc.revisionId, lc);
        }
        const newRevisionsById = new Map<string, NoteRevisionRecord>();
        const supersededInTx = new Set<string>();
        for (const rev of request.newRevisions) {
          if (rev.projectNamespace !== request.coords.projectNamespace) {
            return { status: "denied", reason: "project_mismatch" };
          }
          if (this.getRevision(rev.revisionId)) {
            return { status: "conflict", reason: "idempotency_payload_mismatch" };
          }
          if (!lifecycleByRev.has(rev.revisionId)) {
            return { status: "denied", reason: "missing_lifecycle_record" };
          }
          newRevisionsById.set(rev.revisionId, rev);
          if (rev.supersededTargetRevisionId) {
            supersededInTx.add(rev.supersededTargetRevisionId);
          }
        }

        // P1-R3-1 & R2-1B-1: Validate durable target resolution for published_revision,
        // inherited_open_question, AND recorded_conflict atomically in the same transaction!
        const inheritedQuestionIds = new Set<string>();
        for (const disp of sorted) {
          if (disp.kind === "published_revision") {
            if (
              typeof disp.publishedRevisionId !== "string" ||
              disp.publishedRevisionId.trim().length === 0 ||
              (typeof disp.conflictId === "string" && disp.conflictId.trim().length > 0) ||
              !newRevisionsById.has(disp.publishedRevisionId)
            ) {
              return {
                status: "conflict",
                reason: "missing_published_target_revision",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
          } else if (disp.kind === "inherited_open_question") {
            if (
              typeof disp.publishedRevisionId !== "string" ||
              disp.publishedRevisionId.trim().length === 0 ||
              (typeof disp.conflictId === "string" && disp.conflictId.trim().length > 0)
            ) {
              return {
                status: "conflict",
                reason: "missing_inherited_open_question_target",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            const targetRev =
              newRevisionsById.get(disp.publishedRevisionId) ??
              this.getRevision(disp.publishedRevisionId);
            if (!targetRev) {
              return {
                status: "conflict",
                reason: "missing_inherited_open_question_target",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            if (targetRev.projectNamespace !== request.coords.projectNamespace) {
              return { status: "denied", reason: "inherited_open_question_out_of_scope" };
            }
            if (targetRev.kind !== "question") {
              return {
                status: "conflict",
                reason: "invalid_inherited_open_question_target_type",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            if (targetRev.validity === "superseded" || supersededInTx.has(targetRev.revisionId)) {
              return {
                status: "conflict",
                reason: "inherited_open_question_superseded",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            // Cross-transaction check: reject if an earlier active revision in this project already superseded targetRev!
            if (!newRevisionsById.has(targetRev.revisionId)) {
              const priorSuperseder = this.db
                .query(
                  `SELECT r.revision_id
                   FROM note_revisions r
                   JOIN note_lifecycle l ON l.revision_id = r.revision_id
                   WHERE r.project_namespace = ?
                     AND r.superseded_target_revision_id = ?
                     AND l.retention_state = 'active'
                   LIMIT 1`,
                )
                .get(request.coords.projectNamespace, targetRev.revisionId) as {
                revision_id: string;
              } | null;
              if (priorSuperseder) {
                return {
                  status: "conflict",
                  reason: "inherited_open_question_superseded",
                  currentSnapshotRevision: stream.snapshotRevision,
                  currentCursor: stream.contiguousCursor,
                };
              }
            }
            const targetLc =
              lifecycleByRev.get(targetRev.revisionId) ?? this.getLifecycle(targetRev.revisionId);
            if (!targetLc || targetLc.retentionState !== "active") {
              return {
                status: "conflict",
                reason: "inherited_open_question_inactive",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            if (
              !this.isSourceGrantActive(targetRev.grantId, targetRev.grantGeneration, request.nowMs, {
                projectNamespace: request.coords.projectNamespace,
              })
            ) {
              return { status: "revoked", reason: "inherited_open_question_source_grant_inactive" };
            }
            inheritedQuestionIds.add(targetRev.revisionId);
          } else if (disp.kind === "recorded_conflict") {
            if (
              typeof disp.conflictId !== "string" ||
              disp.conflictId.trim().length === 0 ||
              (typeof disp.publishedRevisionId === "string" &&
                disp.publishedRevisionId.trim().length > 0)
            ) {
              return {
                status: "conflict",
                reason: "missing_recorded_conflict_target",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            const conflictRow = this.db
              .query("SELECT * FROM conflicts WHERE conflict_id = ?")
              .get(disp.conflictId) as ConflictRow | null;
            if (!conflictRow) {
              return {
                status: "conflict",
                reason: "missing_recorded_conflict_target",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            const conflict = mapConflictRow(conflictRow);
            if (
              conflict.coords.projectNamespace !== request.coords.projectNamespace ||
              coordinatesKey(conflict.coords) !== coordinatesKey(request.coords)
            ) {
              return { status: "denied", reason: "recorded_conflict_out_of_scope" };
            }
            if (conflict.status !== "open") {
              return {
                status: "conflict",
                reason: "recorded_conflict_not_open",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            if (conflict.proposals.length === 0) {
              return {
                status: "conflict",
                reason: "recorded_conflict_empty_proposals",
                currentSnapshotRevision: stream.snapshotRevision,
                currentCursor: stream.contiguousCursor,
              };
            }
            const hasActiveProposalGrant = conflict.proposals.some((proposal) =>
              this.isSourceGrantActive(
                proposal.proposedRevision.grantId,
                proposal.proposedRevision.grantGeneration,
                request.nowMs,
                { projectNamespace: request.coords.projectNamespace },
              ),
            );
            if (!hasActiveProposalGrant) {
              return { status: "revoked", reason: "recorded_conflict_source_grant_inactive" };
            }
          }
        }

        const settleAllowedPrefixes = grantCheck.grant.sourceBounds.allowedPathPrefixes;
        if (settleAllowedPrefixes !== undefined) {
          for (const edge of request.newEvidenceEdges) {
            const edgePaths = [
              edge.boundObjectId,
              edge.exactLocator && !edge.exactLocator.includes("://") ? edge.exactLocator : null,
            ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
            if (edgePaths.length === 0 && isArtifactSourceKind(edge.sourceKind)) {
              return { status: "denied", reason: "source_path_out_of_bounds" };
            }
            for (const p of edgePaths) {
              if (!isPathWithinAllowedPrefixes(p, settleAllowedPrefixes)) {
                return { status: "denied", reason: "source_path_out_of_bounds" };
              }
            }
          }
        }

        // 10. Atomic single-transaction publication.
        const prevSnapshot = this.getLatestSnapshot(request.coords);
        const activeSet = new Set<string>(prevSnapshot?.revisionSet ?? []);
        const depSet = new Set<string>(prevSnapshot?.dependencySet ?? []);

        for (const rev of request.newRevisions) {
          this.insertRevisionInTx(rev);
          this.upsertLifecycleInTx(lifecycleByRev.get(rev.revisionId)!);
          if (rev.supersededTargetRevisionId) {
            activeSet.delete(rev.supersededTargetRevisionId);
          }
          activeSet.add(rev.revisionId);
        }
        for (const qid of inheritedQuestionIds) {
          activeSet.add(qid);
        }

        for (const edge of request.newEvidenceEdges) {
          const boundEdge: EvidenceEdgeRecord =
            isArtifactSourceKind(edge.sourceKind) && edge.worktreeId === undefined
              ? { ...edge, worktreeId: request.coords.worktreeId }
              : edge;
          this.insertEvidenceInTx(boundEdge);
          depSet.add(boundEdge.edgeId);
        }

        const nextRevision = stream.snapshotRevision + 1;
        const nextCursor = sorted[sorted.length - 1]!.sequence;
        const nextAnchor =
          request.workspaceAnchor !== undefined ? request.workspaceAnchor : stream.workspaceAnchor;
        const nextUpdatedAt = stream.status === "parked" ? stream.updatedAt : request.nowMs;

        this.db
          .query(
            `UPDATE stream_epochs
             SET snapshot_revision = ?, contiguous_cursor = ?,
                 last_ingested_seq = MAX(last_ingested_seq, ?),
                 workspace_anchor_json = ?, updated_at = ?
             WHERE project_namespace = ? AND worktree_id = ?
               AND task_stream_id = ? AND workspace_epoch_id = ?`,
          )
          .run(
            nextRevision,
            nextCursor,
            nextCursor,
            nextAnchor ? JSON.stringify(nextAnchor) : null,
            nextUpdatedAt,
            request.coords.projectNamespace,
            request.coords.worktreeId,
            request.coords.taskStreamId,
            request.coords.workspaceEpochId,
          );

        const snapshot: SnapshotRecord = {
          schemaVersion: 1,
          coords: request.coords,
          snapshotRevision: nextRevision,
          contiguousCursor: nextCursor,
          revisionSet: [...activeSet],
          dependencySet: [...depSet],
          commitId: request.commitId,
          grantId: request.grantId,
          grantGeneration: grantCheck.grant.generation,
          workspaceAnchor: nextAnchor,
          localProbe: request.localProbe ?? null,
          createdAt: request.nowMs,
        };
        this.insertSnapshotInTx(snapshot);

        const receipt: CommitReceiptRecord = {
          coords: request.coords,
          commitId: request.commitId,
          payloadDigest: request.payloadDigest,
          publishedSnapshotRevision: nextRevision,
          publishedCursor: nextCursor,
          dispositions: sorted,
          eventIds: sorted.map((d) => d.eventId),
          grantId: request.grantId,
          grantGeneration: grantCheck.grant.generation,
          createdAt: request.nowMs,
        };
        this.insertCommitReceiptInTx(receipt);

        for (const disp of sorted) {
          this.db
            .query(
              `INSERT INTO committed_events (
                project_namespace, worktree_id, task_stream_id, workspace_epoch_id,
                event_id, commit_id, payload_digest, sequence, created_at
              ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
            )
            .run(
              request.coords.projectNamespace,
              request.coords.worktreeId,
              request.coords.taskStreamId,
              request.coords.workspaceEpochId,
              disp.eventId,
              request.commitId,
              request.eventPayloadDigests[disp.eventId] ?? request.payloadDigest,
              disp.sequence,
              request.nowMs,
            );

          this.db
            .query(
              `UPDATE ingested_events
               SET state = 'settled'
               WHERE project_namespace = ? AND worktree_id = ?
                 AND task_stream_id = ? AND workspace_epoch_id = ?
                 AND event_id = ? AND sequence = ?`,
            )
            .run(
              request.coords.projectNamespace,
              request.coords.worktreeId,
              request.coords.taskStreamId,
              request.coords.workspaceEpochId,
              disp.eventId,
              disp.sequence,
            );
        }

        releaseAlignSavepoint();
        return { status: "published", receipt, snapshot };
        } finally {
          rollbackAlignSavepoint();
        }
      });
    } catch (error) {
      if (error instanceof SqliteBusyExhaustedError) {
        return { status: "conflict", reason: "busy_exhausted" };
      }
      throw error;
    }
  }

  getLatestSnapshot(coords: WorkspaceCoordinates): SnapshotRecord | null {
    const row = this.db
      .query(
        `SELECT * FROM snapshots
         WHERE project_namespace = ? AND worktree_id = ?
           AND task_stream_id = ? AND workspace_epoch_id = ?
         ORDER BY snapshot_revision DESC
         LIMIT 1`,
      )
      .get(
        coords.projectNamespace,
        coords.worktreeId,
        coords.taskStreamId,
        coords.workspaceEpochId,
      ) as SnapshotRow | null;
    return row ? mapSnapshotRow(row) : null;
  }

  getCommitReceipt(coords: WorkspaceCoordinates, commitId: string): CommitReceiptRecord | null {
    const row = this.db
      .query(
        `SELECT * FROM commit_receipts
         WHERE project_namespace = ? AND worktree_id = ?
           AND task_stream_id = ? AND workspace_epoch_id = ?
           AND commit_id = ?`,
      )
      .get(
        coords.projectNamespace,
        coords.worktreeId,
        coords.taskStreamId,
        coords.workspaceEpochId,
        commitId,
      ) as CommitReceiptRow | null;
    return row ? mapReceiptRow(row) : null;
  }

  getRevision(revisionId: string): NoteRevisionRecord | null {
    const row = this.db
      .query("SELECT * FROM note_revisions WHERE revision_id = ?")
      .get(revisionId) as NoteRevisionRow | null;
    return row ? mapRevisionRow(row) : null;
  }

  /**
   * Registers pre-written trust records for `:memory:` SQLite repositories (disk-backed
   * repositories always read their authoritative sibling `m2-state.json`).
   */
  recordPrewrittenExecutionReceipt(receipt: ScopedExecutionReceipt): void {
    this.inMemoryExecutionReceipts.push(structuredClone(receipt));
  }

  recordPrewrittenEntryVerdict(verdict: PersistedEntryVerdict): void {
    this.inMemoryEntryVerdicts[verdict.revisionId] = structuredClone(verdict);
  }

  recordPrewrittenTrustedDecision(decision: PersistedTrustedDecision): void {
    this.inMemoryTrustedDecisions[decision.revisionId] = structuredClone(decision);
  }

  private loadPersistedTrustState(): PersistedTrustStateSnapshot {
    if (this.trustStateProvider) {
      return this.trustStateProvider();
    }
    if (this.dbPath === ":memory:") {
      return {
        executionReceipts: this.inMemoryExecutionReceipts,
        entryVerdicts: this.inMemoryEntryVerdicts,
        trustedDecisions: this.inMemoryTrustedDecisions,
      };
    }
    const sidecarPath = join(dirname(this.dbPath), "m2-state.json");
    if (!existsSync(sidecarPath)) {
      return { executionReceipts: [], entryVerdicts: {}, trustedDecisions: {} };
    }
    try {
      const raw = JSON.parse(readFileSync(sidecarPath, "utf8")) as unknown;
      if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
        return { executionReceipts: [], entryVerdicts: {}, trustedDecisions: {} };
      }
      const obj = raw as Record<string, unknown>;
      if (obj["schemaVersion"] !== 1 && obj["schemaVersion"] !== 2) {
        return { executionReceipts: [], entryVerdicts: {}, trustedDecisions: {} };
      }
      return {
        executionReceipts: Array.isArray(obj["executionReceipts"])
          ? (obj["executionReceipts"] as ScopedExecutionReceipt[])
          : [],
        entryVerdicts:
          typeof obj["entryVerdicts"] === "object" &&
          obj["entryVerdicts"] !== null &&
          !Array.isArray(obj["entryVerdicts"])
            ? (obj["entryVerdicts"] as Record<string, PersistedEntryVerdict>)
            : {},
        trustedDecisions:
          typeof obj["trustedDecisions"] === "object" &&
          obj["trustedDecisions"] !== null &&
          !Array.isArray(obj["trustedDecisions"])
            ? (obj["trustedDecisions"] as Record<string, PersistedTrustedDecision>)
            : {},
      };
    } catch {
      return { executionReceipts: [], entryVerdicts: {}, trustedDecisions: {} };
    }
  }

  /**
   * Evaluates Phase 1b trust for `revisionId`:
   * - Default (`includeDetailBody !== true`, used by cue & summary inspect/compile): TRUE N01
   *   zero-body / zero-full-evidence SQL projection reading ONLY non-body header columns (`strategy`)
   *   and narrow artifact binding columns (NEVER `SELECT *`, NEVER `effective_content_json` / `$.detail`,
   *   NEVER `outcome_detail` or `dated_receipt`).
   * - `includeDetailBody === true` (used on authorized `detail` requests): cross-checks both
   *   `strategy` header and `effectiveContent.detail` metadata against full evidence edges.
   */
  evaluateRevisionTrust(
    revisionId: string,
    coords: WorkspaceCoordinates,
    nowMs: number,
    options?: { readonly includeDetailBody?: boolean },
  ): RevisionTrustEvaluation | null {
    if (options?.includeDetailBody) {
      const row = this.db
        .query("SELECT * FROM note_revisions WHERE revision_id = ?")
        .get(revisionId) as NoteRevisionRow | null;
      if (!row) return null;
      const rev = mapRevisionRow(row);
      const edgeRows = this.db
        .query("SELECT * FROM evidence_edges WHERE target_revision_id = ? ORDER BY created_at ASC")
        .all(revisionId) as EvidenceEdgeRow[];
      const edges = edgeRows.map(mapEvidenceRow);
      const hasPhase1bMarker =
        (rev.strategy?.startsWith(ENTRY_TRUST_HEADER_PREFIX) ?? false) ||
        rev.effectiveContent.detail.includes(MEMORY_ENTRY_META_PREFIX);
      const trustState = hasPhase1bMarker
        ? this.loadPersistedTrustState()
        : { executionReceipts: [], entryVerdicts: {}, trustedDecisions: {} };
      return evaluateRevisionTrustCore({
        revision: rev,
        coords,
        executionReceipts: trustState.executionReceipts,
        entryVerdicts: trustState.entryVerdicts,
        trustedDecisions: trustState.trustedDecisions,
        evidenceEdges: edges,
        isGrantActive: (gid, gen) =>
          this.isSourceGrantActive(gid, gen, nowMs, {
            projectNamespace: coords.projectNamespace,
          }),
      });
    }

    // Strict N01 metadata-only SQL projection: zero `effective_content_json`, zero `$.detail`, zero `SELECT *`.
    const metaRow = this.db
      .query(
        `SELECT revision_id, project_namespace, claim_key, kind, validity,
                grant_id, grant_generation, author, strategy,
                json_extract(provenance_json, '$.sourceKind') AS source_kind
         FROM note_revisions
         WHERE revision_id = ?`,
      )
      .get(revisionId) as {
      revision_id: string;
      project_namespace: string;
      claim_key: string;
      kind: NoteRevisionRecord["kind"];
      validity: NoteRevisionRecord["validity"];
      grant_id: string;
      grant_generation: number;
      author: string | null;
      strategy: string | null;
      source_kind: SourceKind;
    } | null;
    if (!metaRow) return null;

    const parsedHeader = parseEntryTrustHeader(metaRow.strategy);
    const needsArtifactEdges =
      isArtifactSourceKind(metaRow.source_kind) &&
      (parsedHeader.kind === "absent" ||
        (parsedHeader.kind === "valid" &&
          (parsedHeader.header.entryKind === "verified_fact" ||
            parsedHeader.header.entryKind === "worked_error")));

    const artifactEdges: LightweightArtifactEdgeMeta[] = needsArtifactEdges
      ? (
          this.db
            .query(
              `SELECT target_revision_id, project_namespace, source_kind, outcome,
                      bound_object_id, bound_object_version,
                      grant_id, grant_generation, dependency_invalidated
               FROM evidence_edges
               WHERE target_revision_id = ?`,
            )
            .all(revisionId) as {
            target_revision_id: string;
            project_namespace: string;
            source_kind: SourceKind;
            outcome: "observed" | "gap";
            bound_object_id: string | null;
            bound_object_version: string | null;
            grant_id: string;
            grant_generation: number;
            dependency_invalidated: number;
          }[]
        ).map((e) => ({
          targetRevisionId: e.target_revision_id,
          projectNamespace: e.project_namespace,
          sourceKind: e.source_kind,
          outcome: e.outcome,
          boundObjectId: e.bound_object_id,
          boundObjectVersion: e.bound_object_version,
          grantId: e.grant_id,
          grantGeneration: e.grant_generation,
          dependencyInvalidated: e.dependency_invalidated === 1,
        }))
      : [];

    const trustState =
      parsedHeader.kind !== "absent"
        ? this.loadPersistedTrustState()
        : { executionReceipts: [], entryVerdicts: {}, trustedDecisions: {} };

    return evaluateRevisionTrustFromMetadata({
      meta: {
        revisionId: metaRow.revision_id,
        projectNamespace: metaRow.project_namespace,
        claimKey: metaRow.claim_key,
        kind: metaRow.kind,
        validity: metaRow.validity,
        sourceKind: metaRow.source_kind,
        grantId: metaRow.grant_id,
        grantGeneration: metaRow.grant_generation,
        author: metaRow.author,
        parsedHeader,
      },
      coords,
      executionReceipts: trustState.executionReceipts,
      entryVerdicts: trustState.entryVerdicts,
      trustedDecisions: trustState.trustedDecisions,
      artifactEdges,
      isGrantActive: (gid, gen) =>
        this.isSourceGrantActive(gid, gen, nowMs, {
          projectNamespace: coords.projectNamespace,
        }),
    });
  }

  isRevisionSuperseded(projectNamespace: string, revisionId: string): boolean {
    const row = this.db
      .query(
        `SELECT 1 AS hit FROM note_revisions
         WHERE project_namespace = ? AND superseded_target_revision_id = ?
         LIMIT 1`,
      )
      .get(projectNamespace, revisionId) as { hit: number } | null;
    return row !== null;
  }

  private collectActiveHeadIdsInTx(coords: WorkspaceCoordinates): Set<string> {
    const active = new Set<string>();
    const prevSnap = this.getLatestSnapshot(coords);
    for (const id of prevSnap?.revisionSet ?? []) {
      active.add(id);
    }
    // Include active unsuperseded project-scoped heads from latest snapshots of sibling streams
    const latestSnaps = this.db
      .query(
        `SELECT s.revision_set_json
         FROM snapshots s
         INNER JOIN (
           SELECT worktree_id, task_stream_id, workspace_epoch_id, MAX(snapshot_revision) AS max_rev
           FROM snapshots
           WHERE project_namespace = ?
           GROUP BY worktree_id, task_stream_id, workspace_epoch_id
         ) latest
         ON s.project_namespace = ?
            AND s.worktree_id = latest.worktree_id
            AND s.task_stream_id = latest.task_stream_id
            AND s.workspace_epoch_id = latest.workspace_epoch_id
            AND s.snapshot_revision = latest.max_rev`,
      )
      .all(coords.projectNamespace, coords.projectNamespace) as { revision_set_json: string }[];
    for (const snap of latestSnaps) {
      for (const id of JSON.parse(snap.revision_set_json) as string[]) {
        active.add(id);
      }
    }
    // Exclude any revision explicitly superseded in this project
    const supersededRows = this.db
      .query(
        `SELECT DISTINCT superseded_target_revision_id AS sid
         FROM note_revisions
         WHERE project_namespace = ? AND superseded_target_revision_id IS NOT NULL`,
      )
      .all(coords.projectNamespace) as { sid: string }[];
    for (const row of supersededRows) {
      active.delete(row.sid);
    }
    return active;
  }

  private findActiveHeadForScopeClaimInTx(
    projectNamespace: string,
    scope: DurableScope,
    claimKey: string,
    activeIds: ReadonlySet<string>,
  ): NoteRevisionRecord | null {
    const rows = this.db
      .query(
        `SELECT * FROM note_revisions
         WHERE project_namespace = ? AND scope = ? AND claim_key = ?
         ORDER BY created_at DESC`,
      )
      .all(projectNamespace, scope, claimKey) as NoteRevisionRow[];
    for (const row of rows) {
      if (activeIds.has(row.revision_id)) {
        return mapRevisionRow(row);
      }
    }
    return null;
  }

  listActiveRevisionIds(): readonly string[] {
    const rows = this.db
      .query(
        `SELECT revision_id FROM note_lifecycle
         WHERE retention_state = 'active'
         ORDER BY updated_at DESC`,
      )
      .all() as { revision_id: string }[];
    return rows.map((r) => r.revision_id);
  }

  /**
   * Metadata-only active revision lookup filtered by `claim_key` prefix so callers (e.g. legacy
   * chapter qualification checks) never load unrelated note bodies via `getRevision()`.
   */
  listActiveRevisionIdsByClaimPrefix(prefix: string): readonly string[] {
    const rows = this.db
      .query(
        `SELECT r.revision_id
         FROM note_revisions r
         INNER JOIN note_lifecycle l ON l.revision_id = r.revision_id
         WHERE l.retention_state = 'active'
           AND substr(r.claim_key, 1, ?) = ?
         ORDER BY l.updated_at DESC`,
      )
      .all(prefix.length, prefix) as { revision_id: string }[];
    return rows.map((r) => r.revision_id);
  }

  /**
   * Metadata-only lookup of active chapter revision IDs belonging to a specific set of parent
   * note revision IDs or source claim keys, so unrelated books/chapters are NEVER loaded via `getRevision()`.
   */
  listActiveChapterIdsForNotes(
    parentRevisionIds: readonly string[],
    sourceClaimKeys: readonly string[],
  ): readonly string[] {
    if (parentRevisionIds.length === 0 && sourceClaimKeys.length === 0) return [];
    const ids = new Set<string>();
    if (parentRevisionIds.length > 0) {
      const placeholders = parentRevisionIds.map(() => "?").join(", ");
      const byParent = this.db
        .query(
          `SELECT r.revision_id
           FROM note_revisions r
           INNER JOIN note_lifecycle l ON l.revision_id = r.revision_id
           WHERE l.retention_state = 'active'
             AND substr(r.claim_key, 1, 8) = 'chapter:'
             AND r.parent_revision_id IN (${placeholders})`,
        )
        .all(...parentRevisionIds) as { revision_id: string }[];
      for (const row of byParent) ids.add(row.revision_id);
    }
    for (const claimKey of sourceClaimKeys) {
      const prefix = `chapter:${claimKey}:`;
      for (const revId of this.listActiveRevisionIdsByClaimPrefix(prefix)) {
        ids.add(revId);
      }
    }
    return [...ids];
  }

  listAllRevisionIds(): readonly string[] {
    const rows = this.db
      .query(
        `SELECT revision_id FROM note_revisions
         UNION
         SELECT revision_id FROM note_lifecycle`,
      )
      .all() as { revision_id: string }[];
    return rows.map((r) => r.revision_id);
  }

  /**
   * Resolves the exact stream coordinates (worktree / task stream / workspace epoch) that owns
   * `revisionId`, by scanning historical and active snapshots in `projectNamespace` (preferring
   * active streams), with fallback to artifact evidence `worktree_id`.
   */
  findStreamCoordsForRevision(
    projectNamespace: string,
    revisionId: string,
  ): WorkspaceCoordinates | null {
    const snapRows = this.db
      .query(
        `SELECT s.project_namespace, s.worktree_id, s.task_stream_id, s.workspace_epoch_id,
                s.revision_set_json, e.status AS epoch_status
         FROM snapshots s
         LEFT JOIN stream_epochs e
           ON e.project_namespace = s.project_namespace
          AND e.worktree_id = s.worktree_id
          AND e.task_stream_id = s.task_stream_id
          AND e.workspace_epoch_id = s.workspace_epoch_id
         WHERE s.project_namespace = ?
         ORDER BY CASE WHEN e.status = 'active' THEN 0 ELSE 1 END,
                  s.created_at DESC, s.snapshot_revision DESC`,
      )
      .all(projectNamespace) as {
      project_namespace: string;
      worktree_id: string;
      task_stream_id: string;
      workspace_epoch_id: string;
      revision_set_json: string;
      epoch_status: string | null;
    }[];

    for (const row of snapRows) {
      let revSet: string[];
      try {
        revSet = JSON.parse(row.revision_set_json) as string[];
      } catch {
        continue;
      }
      if (revSet.includes(revisionId)) {
        return {
          projectNamespace: row.project_namespace,
          worktreeId: row.worktree_id,
          taskStreamId: row.task_stream_id,
          workspaceEpochId: row.workspace_epoch_id,
        };
      }
    }

    const edgeRow = this.db
      .query(
        `SELECT worktree_id FROM evidence_edges
         WHERE project_namespace = ? AND target_revision_id = ? AND worktree_id IS NOT NULL
         ORDER BY created_at DESC LIMIT 1`,
      )
      .get(projectNamespace, revisionId) as { worktree_id: string } | null;
    if (edgeRow) {
      const matchingStream = this.listStreamEpochs(projectNamespace).find(
        (s) => s.coords.worktreeId === edgeRow.worktree_id && s.status !== "closed",
      );
      if (matchingStream) {
        return matchingStream.coords;
      }
    }
    return null;
  }

  /**
   * Looks up the previously committed `(commitId, revisionId)` published for `eventId` on `coords`,
   * enabling idempotent retry acknowledgment after a lost reply without regenerating a conflicting commit.
   */
  findCommittedPublishedRevisionForEvent(
    coords: WorkspaceCoordinates,
    eventId: string,
  ): { readonly commitId: string; readonly revisionId: string } | null {
    const rows = this.db
      .query(
        `SELECT commit_id, dispositions_json
         FROM commit_receipts
         WHERE project_namespace = ? AND worktree_id = ?
           AND task_stream_id = ? AND workspace_epoch_id = ?
         ORDER BY created_at DESC`,
      )
      .all(
        coords.projectNamespace,
        coords.worktreeId,
        coords.taskStreamId,
        coords.workspaceEpochId,
      ) as { commit_id: string; dispositions_json: string }[];

    for (const row of rows) {
      let disps: EventDisposition[];
      try {
        disps = JSON.parse(row.dispositions_json) as EventDisposition[];
      } catch {
        continue;
      }
      const match = disps.find(
        (d) =>
          d.eventId === eventId &&
          d.kind === "published_revision" &&
          typeof d.publishedRevisionId === "string" &&
          d.publishedRevisionId.length > 0,
      );
      if (match?.publishedRevisionId) {
        return { commitId: row.commit_id, revisionId: match.publishedRevisionId };
      }
    }
    return null;
  }

  getCommittedEventRecord(
    coords: WorkspaceCoordinates,
    eventId: string,
  ): {
    readonly eventId: string;
    readonly commitId: string;
    readonly payloadDigest: string;
    readonly sequence: number;
    readonly publishedRevisionId: string | null;
  } | null {
    const row = this.db
      .query(
        `SELECT event_id, commit_id, payload_digest, sequence
         FROM committed_events
         WHERE project_namespace = ? AND worktree_id = ?
           AND task_stream_id = ? AND workspace_epoch_id = ?
           AND event_id = ?`,
      )
      .get(
        coords.projectNamespace,
        coords.worktreeId,
        coords.taskStreamId,
        coords.workspaceEpochId,
        eventId,
      ) as {
      event_id: string;
      commit_id: string;
      payload_digest: string;
      sequence: number;
    } | null;
    if (!row) return null;
    const receipt = this.getCommitReceipt(coords, row.commit_id);
    const match = receipt?.dispositions.find(
      (d) =>
        d.eventId === eventId &&
        d.kind === "published_revision" &&
        typeof d.publishedRevisionId === "string" &&
        d.publishedRevisionId.length > 0,
    );
    return {
      eventId: row.event_id,
      commitId: row.commit_id,
      payloadDigest: row.payload_digest,
      sequence: row.sequence,
      publishedRevisionId: match?.publishedRevisionId ?? null,
    };
  }

  getRevisionAuthMeta(revisionId: string): RevisionAuthMeta | null {
    const row = this.db
      .query(
        `SELECT revision_id, scope, project_namespace, claim_key, grant_id, grant_generation,
                json_extract(provenance_json, '$.sourceKind') AS source_kind,
                json_extract(provenance_json, '$.sourceRef') AS source_ref,
                CASE WHEN strategy IS NOT NULL AND substr(strategy, 1, 25) = 'MEMORY_ENTRY_HEADER_JSON:' THEN 1 ELSE 0 END AS has_entry_meta
         FROM note_revisions WHERE revision_id = ?`,
      )
      .get(revisionId) as {
      revision_id: string;
      scope: DurableScope;
      project_namespace: string;
      claim_key: string;
      grant_id: string;
      grant_generation: number;
      source_kind: SourceKind;
      source_ref: string;
      has_entry_meta: number;
    } | null;
    if (!row) return null;

    const bindingRows = this.db
      .query(
        `SELECT edge_id, source_kind, outcome, bound_object_id, bound_object_version,
                content_identity, worktree_id, exact_locator,
                dependency_invalidated, invalidation_reason
         FROM evidence_edges WHERE target_revision_id = ?`,
      )
      .all(revisionId) as {
      edge_id: string;
      source_kind: SourceKind;
      outcome: "observed" | "gap";
      bound_object_id: string | null;
      bound_object_version: string | null;
      content_identity: string | null;
      worktree_id: string | null;
      exact_locator: string | null;
      dependency_invalidated: number;
      invalidation_reason: string | null;
    }[];

    return {
      revisionId: row.revision_id,
      scope: row.scope,
      projectNamespace: row.project_namespace,
      claimKey: row.claim_key,
      sourceKind: row.source_kind,
      sourceRef: row.source_ref ?? "",
      grantId: row.grant_id,
      grantGeneration: row.grant_generation,
      hasEntryMeta: row.has_entry_meta === 1,
      artifactBindings: bindingRows.map((b) => ({
        edgeId: b.edge_id,
        sourceKind: b.source_kind,
        outcome: b.outcome,
        boundObjectId: b.bound_object_id,
        boundObjectVersion: b.bound_object_version,
        contentIdentity: b.content_identity,
        worktreeId: b.worktree_id,
        exactLocator: b.exact_locator,
        dependencyInvalidated: b.dependency_invalidated === 1,
        invalidationReason: b.invalidation_reason,
      })),
    };
  }

  getRevisionProjection(
    revisionId: string,
    level: RecallLevel,
    nowMs: number,
    deliveryContext?: SourceGrantDeliveryContext,
  ): RevisionProjection | null {
    if (level === "cue") {
      this.cueReads += 1;
      const row = this.db
        .query(
          `SELECT revision_id, scope, project_namespace, claim_key, kind, validity,
                  grant_id, grant_generation,
                  json_extract(effective_content_json, '$.label') AS label,
                  json_extract(provenance_json, '$.sourceKind') AS source_kind,
                  CASE WHEN strategy IS NOT NULL AND substr(strategy, 1, 25) = 'MEMORY_ENTRY_HEADER_JSON:' THEN 1 ELSE 0 END AS has_entry_meta
           FROM note_revisions WHERE revision_id = ?`,
        )
        .get(revisionId) as {
        revision_id: string;
        scope: DurableScope;
        project_namespace: string;
        claim_key: string;
        kind: NoteRevisionRecord["kind"];
        validity: NoteRevisionRecord["validity"];
        grant_id: string;
        grant_generation: number;
        label: string;
        source_kind: SourceKind;
        has_entry_meta: number;
      } | null;
      if (!row) return null;
      return {
        revisionId: row.revision_id,
        scope: row.scope,
        projectNamespace: row.project_namespace,
        claimKey: row.claim_key,
        kind: row.kind,
        validity: row.validity,
        sourceKind: row.source_kind,
        grantId: row.grant_id,
        grantGeneration: row.grant_generation,
        level: "cue",
        label: row.label,
        hasEntryMeta: row.has_entry_meta === 1,
        bodyRead: false,
      };
    }

    if (level === "summary") {
      this.summaryReads += 1;
      const row = this.db
        .query(
          `SELECT revision_id, scope, project_namespace, claim_key, kind, validity,
                  applicability, exception_text, provenance_json, grant_id, grant_generation,
                  json_extract(effective_content_json, '$.label') AS label,
                  json_extract(effective_content_json, '$.summary') AS summary,
                  json_extract(effective_content_json, '$.conditions') AS conditions,
                  CASE WHEN strategy IS NOT NULL AND substr(strategy, 1, 25) = 'MEMORY_ENTRY_HEADER_JSON:' THEN 1 ELSE 0 END AS has_entry_meta
           FROM note_revisions WHERE revision_id = ?`,
        )
        .get(revisionId) as {
        revision_id: string;
        scope: DurableScope;
        project_namespace: string;
        claim_key: string;
        kind: NoteRevisionRecord["kind"];
        validity: NoteRevisionRecord["validity"];
        applicability: string;
        exception_text: string | null;
        provenance_json: string;
        grant_id: string;
        grant_generation: number;
        label: string;
        summary: string;
        conditions: string;
        has_entry_meta: number;
      } | null;
      if (!row) return null;
      const provenance = JSON.parse(row.provenance_json) as NoteProvenance;
      return {
        revisionId: row.revision_id,
        scope: row.scope,
        projectNamespace: row.project_namespace,
        claimKey: row.claim_key,
        kind: row.kind,
        validity: row.validity,
        sourceKind: provenance.sourceKind,
        grantId: row.grant_id,
        grantGeneration: row.grant_generation,
        level: "summary",
        label: row.label,
        summary: row.summary,
        conditions: row.conditions,
        applicability: row.applicability,
        exceptionText: row.exception_text,
        provenance,
        hasEntryMeta: row.has_entry_meta === 1,
        bodyRead: false,
      };
    }

    this.detailReads += 1;
    const rev = this.getRevision(revisionId);
    if (!rev) return null;
    this.evidenceReads += 1;
    const activeEvidence = this.getEvidenceForRevision(revisionId).filter((edge) =>
      this.isSourceGrantActive(edge.grantId, edge.grantGeneration, nowMs, {
        ...deliveryContext,
        sourceKind: edge.sourceKind,
        boundPaths: [
          edge.boundObjectId,
          edge.exactLocator && !edge.exactLocator.includes("://") ? edge.exactLocator : null,
        ].filter((p): p is string => typeof p === "string" && p.trim().length > 0),
      }),
    );
    return {
      revisionId: rev.revisionId,
      scope: rev.scope,
      projectNamespace: rev.projectNamespace,
      claimKey: rev.claimKey,
      kind: rev.kind,
      validity: rev.validity,
      sourceKind: rev.provenance.sourceKind,
      grantId: rev.grantId,
      grantGeneration: rev.grantGeneration,
      level: "detail",
      label: rev.effectiveContent.label,
      summary: rev.effectiveContent.summary,
      conditions: rev.effectiveContent.conditions,
      detail: rev.effectiveContent.detail,
      applicability: rev.applicability,
      exceptionText: rev.exceptionText ?? null,
      counterexample: rev.counterexample ?? null,
      nextCheck: rev.nextCheck ?? null,
      provenance: rev.provenance,
      evidence: activeEvidence,
      hasEntryMeta:
        (rev.strategy?.startsWith(ENTRY_TRUST_HEADER_PREFIX) ?? false) ||
        rev.effectiveContent.detail.includes(MEMORY_ENTRY_META_PREFIX),
      bodyRead: true,
    };
  }

  getReadMetrics(): RepositoryReadMetrics {
    return {
      cueReads: this.cueReads,
      summaryReads: this.summaryReads,
      detailReads: this.detailReads,
      evidenceReads: this.evidenceReads,
    };
  }

  getLifecycle(revisionId: string): RecallLifecycleRecord | null {
    const row = this.db
      .query("SELECT * FROM note_lifecycle WHERE revision_id = ?")
      .get(revisionId) as LifecycleRow | null;
    return row ? mapLifecycleRow(row) : null;
  }

  getEvidenceForRevision(revisionId: string): readonly EvidenceEdgeRecord[] {
    const rows = this.db
      .query("SELECT * FROM evidence_edges WHERE target_revision_id = ? ORDER BY created_at ASC")
      .all(revisionId) as EvidenceEdgeRow[];
    return rows.map(mapEvidenceRow);
  }

  updateExposure(revisionId: string, exposure: ExposureState, nowMs: number): boolean {
    return this.runImmediateWriteTx(() => {
      const lc = this.getLifecycle(revisionId);
      if (!lc || lc.retentionState === "erased" || lc.retentionState === "revoked") return false;
      this.db
        .query("UPDATE note_lifecycle SET exposure = ?, updated_at = ? WHERE revision_id = ?")
        .run(exposure, nowMs, revisionId);
      this.bumpCacheGenerationInTx(lc.projectNamespace, nowMs);
      return true;
    });
  }

  setPinned(revisionId: string, pinned: boolean, nowMs: number): boolean {
    return this.runImmediateWriteTx(() => {
      const lc = this.getLifecycle(revisionId);
      if (!lc || lc.retentionState === "erased" || lc.retentionState === "revoked") return false;
      this.db
        .query("UPDATE note_lifecycle SET pinned = ?, updated_at = ? WHERE revision_id = ?")
        .run(pinned ? 1 : 0, nowMs, revisionId);
      this.bumpCacheGenerationInTx(lc.projectNamespace, nowMs);
      return true;
    });
  }

  revertNote(request: RevertNoteRequest): RevertNoteResult {
    return this.runImmediateWriteTx((): RevertNoteResult => {
      const grantCheck = this.validateGrant({
        grantId: request.grantId,
        principal: request.principal,
        projectNamespace: request.coords.projectNamespace,
        requiredPurpose: "correct",
        expectedGeneration: request.expectedGrantGeneration,
        nowMs: request.nowMs,
      });
      if (!grantCheck.ok) {
        return { status: grantCheck.status, reason: grantCheck.reason };
      }

      const stream = this.getStreamEpoch(request.coords);
      if (!stream || stream.status === "closed") {
        return { status: "conflict", reason: "stream_epoch_mismatch" };
      }

      const payloadDigest = syncCanonicalSha256({
        op: "revert",
        targetRevisionId: request.targetRevisionId,
        replacementRevision: request.replacementRevision,
        replacementLifecycle: request.replacementLifecycle,
        evidenceEdges: request.evidenceEdges ?? [],
      });
      const existingReceipt = this.getCommitReceipt(request.coords, request.commitId);
      if (existingReceipt) {
        if (existingReceipt.payloadDigest === payloadDigest) {
          const existingRev = this.getRevision(request.replacementRevision.revisionId);
          const existingSnapRow = this.db
            .query(
              `SELECT * FROM snapshots
               WHERE project_namespace = ? AND worktree_id = ?
                 AND task_stream_id = ? AND workspace_epoch_id = ?
                 AND snapshot_revision = ?`,
            )
            .get(
              request.coords.projectNamespace,
              request.coords.worktreeId,
              request.coords.taskStreamId,
              request.coords.workspaceEpochId,
              existingReceipt.publishedSnapshotRevision,
            ) as SnapshotRow | null;
          if (existingRev && existingSnapRow) {
            return {
              status: "already_applied",
              newRevision: existingRev,
              snapshot: mapSnapshotRow(existingSnapRow),
              cacheGeneration: this.getCacheGeneration(request.coords.projectNamespace),
            };
          }
        }
        return { status: "conflict", reason: "idempotency_payload_mismatch" };
      }

      const replLcExisting = this.getLifecycle(request.replacementRevision.revisionId);
      if (replLcExisting?.retentionState === "erased") {
        return { status: "conflict", reason: "cannot_resurrect_erased_revision" };
      }
      if (this.getRevision(request.replacementRevision.revisionId)) {
        return { status: "conflict", reason: "revision_id_conflict" };
      }

      const target = this.getRevision(request.targetRevisionId);
      const targetLc = this.getLifecycle(request.targetRevisionId);
      if (!target || !targetLc || target.projectNamespace !== request.coords.projectNamespace) {
        return { status: "unavailable", reason: "target_revision_not_found" };
      }
      if (targetLc.retentionState === "erased" || targetLc.retentionState === "revoked") {
        return { status: "conflict", reason: "cannot_revive_revoked_or_erased_revision" };
      }

      for (const edge of request.evidenceEdges ?? []) {
        if (!validateArtifactEvidence(edge)) {
          return { status: "denied", reason: "unversioned_artifact_claim" };
        }
      }

      this.insertRevisionInTx(request.replacementRevision);
      this.upsertLifecycleInTx(request.replacementLifecycle);
      this.db
        .query(
          `UPDATE note_lifecycle
           SET retention_state = 'invalidated', dependency_invalidated = 1,
               invalidation_reason = ?, updated_at = ?
           WHERE revision_id = ? AND project_namespace = ?`,
        )
        .run(
          `reverted_by:${request.replacementRevision.revisionId}`,
          request.nowMs,
          request.targetRevisionId,
          request.coords.projectNamespace,
        );

      const prevSnapshot = this.getLatestSnapshot(request.coords);
      const activeSet = new Set<string>(prevSnapshot?.revisionSet ?? []);
      const depSet = new Set<string>(prevSnapshot?.dependencySet ?? []);
      activeSet.delete(request.targetRevisionId);
      activeSet.add(request.replacementRevision.revisionId);

      for (const edge of request.evidenceEdges ?? []) {
        const boundEdge: EvidenceEdgeRecord =
          isArtifactSourceKind(edge.sourceKind) && edge.worktreeId === undefined
            ? { ...edge, worktreeId: request.coords.worktreeId }
            : edge;
        this.insertEvidenceInTx(boundEdge);
        depSet.add(boundEdge.edgeId);
      }

      const nextRevision = stream.snapshotRevision + 1;
      const cacheGeneration = this.bumpCacheGenerationInTx(request.coords.projectNamespace, request.nowMs);

      this.db
        .query(
          `UPDATE stream_epochs
           SET snapshot_revision = ?, cache_generation = ?, updated_at = ?
           WHERE project_namespace = ? AND worktree_id = ?
             AND task_stream_id = ? AND workspace_epoch_id = ?`,
        )
        .run(
          nextRevision,
          cacheGeneration,
          request.nowMs,
          request.coords.projectNamespace,
          request.coords.worktreeId,
          request.coords.taskStreamId,
          request.coords.workspaceEpochId,
        );

      const snapshot: SnapshotRecord = {
        schemaVersion: 1,
        coords: request.coords,
        snapshotRevision: nextRevision,
        contiguousCursor: stream.contiguousCursor,
        revisionSet: [...activeSet],
        dependencySet: [...depSet],
        commitId: request.commitId,
        grantId: request.grantId,
        grantGeneration: grantCheck.grant.generation,
        workspaceAnchor: stream.workspaceAnchor,
        localProbe: null,
        createdAt: request.nowMs,
      };
      this.insertSnapshotInTx(snapshot);

      this.insertCommitReceiptInTx({
        coords: request.coords,
        commitId: request.commitId,
        payloadDigest,
        publishedSnapshotRevision: nextRevision,
        publishedCursor: stream.contiguousCursor,
        dispositions: [],
        eventIds: [],
        grantId: request.grantId,
        grantGeneration: grantCheck.grant.generation,
        createdAt: request.nowMs,
      });

      return {
        status: "reverted",
        newRevision: request.replacementRevision,
        snapshot,
        cacheGeneration,
      };
    });
  }

  /**
   * P1-R2-1 & Secondary-2:
   * - Strictly verifies project ownership BEFORE deleting or scrubbing anything!
   * - Qualifies every DELETE/UPDATE with `AND project_namespace = ?`;
   * - Reports logical invalidation and physical WAL cleanup completion separately,
   *   and schedules deferred WAL checkpoint upon release of in-flight reader pins!
   */
  eraseRevision(input: {
    readonly revisionId: string;
    readonly projectNamespace: string;
    readonly erasureMarker: string;
    readonly nowMs: number;
  }): EraseRevisionResult {
    const logical = this.runImmediateWriteTx(() => {
      const rev = this.getRevision(input.revisionId);
      const lc = this.getLifecycle(input.revisionId);

      // Ownership check FIRST: never touch another project's revision, evidence, lifecycle, or conflicts!
      if (
        (rev && rev.projectNamespace !== input.projectNamespace) ||
        (lc && lc.projectNamespace !== input.projectNamespace)
      ) {
        return {
          erased: false,
          cacheGeneration: this.getCacheGeneration(input.projectNamespace),
        };
      }

      const existsInConflicts = this.hasRevisionInProjectConflictsInTx(
        input.projectNamespace,
        input.revisionId,
      );
      if (!rev && !lc && !existsInConflicts) {
        return {
          erased: false,
          cacheGeneration: this.getCacheGeneration(input.projectNamespace),
        };
      }

      this.db
        .query("DELETE FROM evidence_edges WHERE target_revision_id = ? AND project_namespace = ?")
        .run(input.revisionId, input.projectNamespace);
      this.db
        .query("DELETE FROM note_revisions WHERE revision_id = ? AND project_namespace = ?")
        .run(input.revisionId, input.projectNamespace);
      this.scrubErasedRevisionFromConflictsInTx(input.projectNamespace, input.revisionId);

      if (lc) {
        this.db
          .query(
            `UPDATE note_lifecycle
             SET retention_state = 'erased', pinned = 0, mandatory = 0,
                 erasure_marker = ?, updated_at = ?
             WHERE revision_id = ? AND project_namespace = ?`,
          )
          .run(input.erasureMarker, input.nowMs, input.revisionId, input.projectNamespace);
      } else {
        this.db
          .query(
            `INSERT INTO note_lifecycle (
              revision_id, project_namespace, scope, exposure, retention_state,
              dependency_invalidated, invalidation_reason, erasure_marker, updated_at,
              mandatory, mandatory_scope, pinned
            ) VALUES (?, ?, 'project', 'archived', 'erased', 1, 'erased', ?, ?, 0, 'all_tasks', 0)
            ON CONFLICT(revision_id) DO UPDATE SET
              retention_state = 'erased', pinned = 0, mandatory = 0,
              erasure_marker = excluded.erasure_marker, updated_at = excluded.updated_at
            WHERE note_lifecycle.project_namespace = excluded.project_namespace`,
          )
          .run(input.revisionId, input.projectNamespace, input.erasureMarker, input.nowMs);
      }

      const cacheGeneration = this.bumpCacheGenerationInTx(input.projectNamespace, input.nowMs);
      this.db
        .query("UPDATE project_meta SET physical_cleanup_pending = 1 WHERE project_namespace = ?")
        .run(input.projectNamespace);
      return { erased: true, cacheGeneration };
    });

    if (!logical.erased) {
      return {
        erased: false,
        logicallyInvalidated: false,
        physicalCleanupCompleted: false,
        cacheGeneration: logical.cacheGeneration,
      };
    }

    this.pendingPhysicalCleanup = true;
    const cleanup =
      this.readerPins.size === 0 ? this.flushPendingPhysicalCleanup() : { completed: false };

    return {
      erased: true,
      logicallyInvalidated: true,
      physicalCleanupCompleted: cleanup.completed,
      cacheGeneration: logical.cacheGeneration,
    };
  }

  private hasPersistentPhysicalCleanupPending(): boolean {
    const row = this.db
      .query("SELECT COUNT(*) AS cnt FROM project_meta WHERE physical_cleanup_pending = 1")
      .get() as { cnt: number } | null;
    return (row?.cnt ?? 0) > 0;
  }

  flushPendingPhysicalCleanup(): { readonly completed: boolean } {
    const persistentPending = this.hasPersistentPhysicalCleanupPending();
    if (!this.pendingPhysicalCleanup && !persistentPending) {
      return { completed: true };
    }
    if (this.readerPins.size > 0) return { completed: false };
    try {
      const row = this.db
        .query("PRAGMA wal_checkpoint(TRUNCATE);")
        .get() as { busy: number; log: number; checkpointed: number } | null;
      if (row && row.busy === 0) {
        if (persistentPending) {
          this.runImmediateWriteTx(() => {
            this.db.exec(
              "UPDATE project_meta SET physical_cleanup_pending = 0 WHERE physical_cleanup_pending = 1;",
            );
          });
          const finalCkpt = this.db
            .query("PRAGMA wal_checkpoint(TRUNCATE);")
            .get() as { busy: number; log: number; checkpointed: number } | null;
          if (!finalCkpt || finalCkpt.busy !== 0) {
            this.pendingPhysicalCleanup = true;
            return { completed: false };
          }
        }
        this.pendingPhysicalCleanup = false;
        return { completed: true };
      }
      return { completed: false };
    } catch {
      return { completed: false };
    }
  }

  /**
   * P1-R2-7 & P1-R3-4: Tracks per-edge invalidation across worktrees; verifying one worktree's edge
   * NEVER clears another worktree's still-invalidated edge on a multi-dependency revision!
   */
  invalidateArtifactDependencies(input: InvalidateEvidenceInput): InvalidateEvidenceResult {
    return this.runImmediateWriteTx(() => {
      const edges = this.db
        .query("SELECT * FROM evidence_edges WHERE project_namespace = ?")
        .all(input.projectNamespace) as EvidenceEdgeRow[];

      const allArtifactEdgesByRevision = new Map<string, EvidenceEdgeRecord[]>();
      for (const row of edges) {
        const edge = mapEvidenceRow(row);
        if (!isArtifactSourceKind(edge.sourceKind)) continue;
        const list = allArtifactEdgesByRevision.get(edge.targetRevisionId) ?? [];
        list.push(edge);
        allArtifactEdgesByRevision.set(edge.targetRevisionId, list);
      }

      const invalidated = new Set<string>();
      const preserved = new Set<string>();
      let mutated = false;

      const updateEdgeStmt = this.db.query(
        `UPDATE evidence_edges
         SET dependency_invalidated = ?, invalidation_reason = ?
         WHERE edge_id = ? AND project_namespace = ?`,
      );

      for (const [revId, allEdges] of allArtifactEdgesByRevision.entries()) {
        const lc = this.getLifecycle(revId);
        if (!lc || lc.retentionState !== "active") continue;

        let relevantCount = 0;
        let revInvalidatedInThisWorktree = false;
        let verifiedEdgeCount = 0;
        let latestReason = input.reason;
        let remainingInvalidReason: string | null = null;

        for (const edge of allEdges) {
          const isRelevant =
            edge.worktreeId == null ||
            input.worktreeId == null ||
            edge.worktreeId === input.worktreeId;

          let edgeInvalidated = Boolean(edge.dependencyInvalidated);
          let edgeReason: string | null = edge.invalidationReason ?? null;

          if (isRelevant) {
            relevantCount += 1;
            const observedHash =
              edge.boundObjectId && input.preservedContentHashes
                ? input.preservedContentHashes[edge.boundObjectId]
                : undefined;
            const isDirtyObject =
              edge.boundObjectId && input.dirtyArtifactHashes
                ? Object.prototype.hasOwnProperty.call(input.dirtyArtifactHashes, edge.boundObjectId)
                : false;

            if (observedHash !== undefined && edge.contentIdentity) {
              if (observedHash !== edge.contentIdentity) {
                edgeInvalidated = true;
                edgeReason = input.staleCommitOrVersion
                  ? input.reason
                  : "artifact_content_changed_under_same_head";
                revInvalidatedInThisWorktree = true;
                latestReason = edgeReason;
              } else if (this.isSourceGrantActive(edge.grantId, edge.grantGeneration, input.nowMs)) {
                edgeInvalidated = false;
                edgeReason = null;
                verifiedEdgeCount += 1;
              }
            } else if (isDirtyObject && !edge.contentIdentity) {
              edgeInvalidated = true;
              edgeReason = "artifact_dirty_relative_to_tested_commit";
              revInvalidatedInThisWorktree = true;
              latestReason = edgeReason;
            } else if (
              input.staleCommitOrVersion &&
              edge.boundObjectVersion === input.staleCommitOrVersion
            ) {
              edgeInvalidated = true;
              edgeReason = input.reason;
              revInvalidatedInThisWorktree = true;
              latestReason = edgeReason;
            }

            if (
              edgeInvalidated !== Boolean(edge.dependencyInvalidated) ||
              edgeReason !== (edge.invalidationReason ?? null)
            ) {
              updateEdgeStmt.run(
                edgeInvalidated ? 1 : 0,
                edgeReason,
                edge.edgeId,
                input.projectNamespace,
              );
              mutated = true;
            }
          }

          if (edgeInvalidated && remainingInvalidReason === null) {
            remainingInvalidReason = edgeReason ?? "dependency_invalidated";
          }
        }

        if (relevantCount === 0) continue;

        if (revInvalidatedInThisWorktree || remainingInvalidReason !== null) {
          const nextReason = revInvalidatedInThisWorktree
            ? latestReason
            : (remainingInvalidReason ?? lc.invalidationReason ?? latestReason);
          if (!lc.dependencyInvalidated || lc.invalidationReason !== nextReason) {
            this.db
              .query(
                `UPDATE note_lifecycle
                 SET dependency_invalidated = 1, invalidation_reason = ?, updated_at = ?
                 WHERE revision_id = ? AND project_namespace = ?`,
              )
              .run(nextReason, input.nowMs, revId, input.projectNamespace);
            mutated = true;
          }
          if (revInvalidatedInThisWorktree) {
            invalidated.add(revId);
          }
        } else if (verifiedEdgeCount === relevantCount && verifiedEdgeCount > 0) {
          if (lc.dependencyInvalidated) {
            this.db
              .query(
                `UPDATE note_lifecycle
                 SET dependency_invalidated = 0, invalidation_reason = NULL, updated_at = ?
                 WHERE revision_id = ? AND project_namespace = ?`,
              )
              .run(input.nowMs, revId, input.projectNamespace);
            mutated = true;
          }
          preserved.add(revId);
        }
      }

      const cacheGeneration = mutated
        ? this.bumpCacheGenerationInTx(input.projectNamespace, input.nowMs)
        : this.getCacheGeneration(input.projectNamespace);
      return {
        invalidatedRevisionIds: [...invalidated],
        preservedRevisionIds: [...preserved],
        cacheGeneration,
      };
    });
  }

  getCacheGeneration(projectNamespace: string): number {
    const row = this.db
      .query("SELECT cache_generation FROM project_meta WHERE project_namespace = ?")
      .get(projectNamespace) as { cache_generation: number } | null;
    return row?.cache_generation ?? 0;
  }

  recordDeliveryReceipt(receipt: DeliveryReceiptRecord): RecordDeliveryResult {
    const digest = computeDeliveryPayloadDigest(receipt);

    return this.runImmediateWriteTx((): RecordDeliveryResult => {
      const existing = this.db
        .query("SELECT packet_id, payload_digest FROM delivery_receipts WHERE delivery_id = ?")
        .get(receipt.deliveryId) as { packet_id: string; payload_digest: string } | null;

      if (existing) {
        if (existing.payload_digest === digest) {
          return { status: "already_recorded", packetId: existing.packet_id };
        }
        return { status: "conflict", reason: "delivery_id_payload_mismatch" };
      }

      this.db
        .query(
          `INSERT INTO delivery_receipts (
            delivery_id, packet_id, project_namespace, worktree_id, task_stream_id,
            workspace_epoch_id, snapshot_revision, manifest_json, observed_visibility,
            usage_json, payload_digest, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          receipt.deliveryId,
          receipt.packetId,
          receipt.coords.projectNamespace,
          receipt.coords.worktreeId,
          receipt.coords.taskStreamId,
          receipt.coords.workspaceEpochId,
          receipt.snapshotRevision,
          JSON.stringify(receipt.manifest),
          receipt.observedVisibility,
          JSON.stringify(receipt.usage),
          digest,
          receipt.createdAt,
        );
      return { status: "recorded", packetId: receipt.packetId };
    });
  }

  listDeliveryReceipts(coords: WorkspaceCoordinates): readonly DeliveryReceiptRecord[] {
    const rows = this.db
      .query(
        `SELECT * FROM delivery_receipts
         WHERE project_namespace = ? AND worktree_id = ?
           AND task_stream_id = ? AND workspace_epoch_id = ?
         ORDER BY created_at ASC`,
      )
      .all(
        coords.projectNamespace,
        coords.worktreeId,
        coords.taskStreamId,
        coords.workspaceEpochId,
      ) as DeliveryReceiptRow[];
    return rows.map(mapDeliveryRow);
  }

  listOpenConflicts(coords: WorkspaceCoordinates): readonly ConflictRecord[] {
    const rows = this.db
      .query(
        `SELECT * FROM conflicts
         WHERE project_namespace = ? AND worktree_id = ?
           AND task_stream_id = ? AND workspace_epoch_id = ?
           AND status = 'open'
         ORDER BY created_at ASC`,
      )
      .all(
        coords.projectNamespace,
        coords.worktreeId,
        coords.taskStreamId,
        coords.workspaceEpochId,
      ) as ConflictRow[];
    return rows.map(mapConflictRow);
  }

  close(): void {
    if (this.closed) return;
    this.readerPins.clear();
    if (this.pendingPhysicalCleanup || this.hasPersistentPhysicalCleanupPending()) {
      this.flushPendingPhysicalCleanup();
    }
    this.closed = true;
    this.db.close();
  }

  private runImmediateWriteTx<T>(fn: () => T): T {
    let lastError: unknown;
    for (let attempt = 0; attempt <= this.maxBusyRetries; attempt += 1) {
      try {
        this.db.exec("BEGIN IMMEDIATE;");
        try {
          const result = fn();
          this.db.exec("COMMIT;");
          return result;
        } catch (innerError) {
          if (this.db.inTransaction) {
            try {
              this.db.exec("ROLLBACK;");
            } catch {
              // Ignore secondary rollback errors.
            }
          }
          throw innerError;
        }
      } catch (error) {
        if (!isSqliteBusyError(error)) {
          throw error;
        }
        lastError = error;
        if (attempt < this.maxBusyRetries) {
          this.onBusyRetry?.(attempt + 1, error);
          sleepSyncMs(this.retryBackoffMs);
          continue;
        }
        throw new SqliteBusyExhaustedError(attempt + 1, lastError);
      }
    }
    throw new SqliteBusyExhaustedError(this.maxBusyRetries + 1, lastError);
  }

  private bumpCacheGenerationInTx(projectNamespace: string, nowMs: number): number {
    const next = this.getCacheGeneration(projectNamespace) + 1;
    this.db
      .query(
        `INSERT INTO project_meta (project_namespace, cache_generation, updated_at)
         VALUES (?, ?, ?)
         ON CONFLICT(project_namespace) DO UPDATE SET
           cache_generation = excluded.cache_generation,
           updated_at = excluded.updated_at`,
      )
      .run(projectNamespace, next, nowMs);
    this.db
      .query("UPDATE stream_epochs SET cache_generation = ? WHERE project_namespace = ?")
      .run(next, projectNamespace);
    return next;
  }

  private hasRevisionInProjectConflictsInTx(projectNamespace: string, revisionId: string): boolean {
    const rows = this.db
      .query("SELECT * FROM conflicts WHERE project_namespace = ?")
      .all(projectNamespace) as ConflictRow[];
    for (const row of rows) {
      const conflict = mapConflictRow(row);
      if (
        conflict.baseRevisionId === revisionId ||
        conflict.proposals.some((p) => p.proposedRevision.revisionId === revisionId)
      ) {
        return true;
      }
    }
    return false;
  }

  private scrubErasedRevisionFromConflictsInTx(projectNamespace: string, revisionId: string): boolean {
    const rows = this.db
      .query("SELECT * FROM conflicts WHERE project_namespace = ?")
      .all(projectNamespace) as ConflictRow[];
    let touched = false;
    for (const row of rows) {
      const conflict = mapConflictRow(row);
      const filteredProposals = conflict.proposals.filter(
        (p) => p.proposedRevision.revisionId !== revisionId,
      );
      if (
        filteredProposals.length !== conflict.proposals.length ||
        conflict.baseRevisionId === revisionId
      ) {
        touched = true;
        if (filteredProposals.length >= 2 && conflict.baseRevisionId !== revisionId) {
          this.db
            .query("UPDATE conflicts SET proposals_json = ? WHERE conflict_id = ? AND project_namespace = ?")
            .run(JSON.stringify(filteredProposals), conflict.conflictId, projectNamespace);
        } else {
          this.db
            .query("DELETE FROM conflicts WHERE conflict_id = ? AND project_namespace = ?")
            .run(conflict.conflictId, projectNamespace);
        }
      }
    }
    return touched;
  }

  private insertRevisionInTx(rev: NoteRevisionRecord): void {
    const projectedStrategy =
      rev.strategy ?? projectEntryTrustHeaderFromDetail(rev.effectiveContent.detail);
    this.db
      .query(
        `INSERT INTO note_revisions (
          revision_id, parent_revision_id, scope, project_namespace, claim_key, kind,
          effective_content_json, applicability, validity, provenance_json,
          grant_id, grant_generation, created_at,
          superseded_target_revision_id, counterexample, exception_text, next_check, author, strategy
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rev.revisionId,
        rev.parentRevisionId,
        rev.scope,
        rev.projectNamespace,
        rev.claimKey,
        rev.kind,
        JSON.stringify(rev.effectiveContent),
        rev.applicability,
        rev.validity,
        JSON.stringify(rev.provenance),
        rev.grantId,
        rev.grantGeneration,
        rev.createdAt,
        rev.supersededTargetRevisionId ?? null,
        rev.counterexample ?? null,
        rev.exceptionText ?? null,
        rev.nextCheck ?? null,
        rev.author ?? null,
        projectedStrategy,
      );
  }

  private upsertLifecycleInTx(lc: RecallLifecycleRecord): void {
    const existing = this.getLifecycle(lc.revisionId);
    if (existing?.retentionState === "erased") {
      throw new Error("lifecycle.cannot_overwrite_erased_tombstone");
    }
    this.db
      .query(
        `INSERT INTO note_lifecycle (
          revision_id, project_namespace, scope, exposure, retention_state,
          dependency_invalidated, invalidation_reason, erasure_marker, updated_at,
          mandatory, mandatory_scope, pinned
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(revision_id) DO UPDATE SET
          exposure = excluded.exposure,
          retention_state = excluded.retention_state,
          dependency_invalidated = excluded.dependency_invalidated,
          invalidation_reason = excluded.invalidation_reason,
          erasure_marker = excluded.erasure_marker,
          updated_at = excluded.updated_at,
          mandatory = excluded.mandatory,
          mandatory_scope = excluded.mandatory_scope,
          pinned = excluded.pinned
        WHERE note_lifecycle.retention_state != 'erased'`,
      )
      .run(
        lc.revisionId,
        lc.projectNamespace,
        lc.scope,
        lc.exposure,
        lc.retentionState,
        lc.dependencyInvalidated ? 1 : 0,
        lc.invalidationReason,
        lc.erasureMarker,
        lc.updatedAt,
        lc.mandatory ? 1 : 0,
        lc.mandatoryScope ?? "all_tasks",
        lc.pinned ? 1 : 0,
      );
  }

  private insertEvidenceInTx(edge: EvidenceEdgeRecord): void {
    this.db
      .query(
        `INSERT INTO evidence_edges (
          edge_id, project_namespace, originating_task_id, observation_id, source_kind,
          grant_id, grant_generation, target_revision_id, outcome, outcome_detail,
          bound_object_id, bound_object_version, created_at, worktree_id,
          exact_locator, content_identity, dated_receipt,
          dependency_invalidated, invalidation_reason
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        edge.edgeId,
        edge.projectNamespace,
        edge.originatingTaskId,
        edge.observationId,
        edge.sourceKind,
        edge.grantId,
        edge.grantGeneration,
        edge.targetRevisionId,
        edge.outcome,
        edge.outcomeDetail,
        edge.boundObjectId,
        edge.boundObjectVersion,
        edge.createdAt,
        edge.worktreeId ?? null,
        edge.exactLocator ?? null,
        edge.contentIdentity ?? null,
        edge.datedReceipt ?? null,
        edge.dependencyInvalidated ? 1 : 0,
        edge.invalidationReason ?? null,
      );
  }

  private insertSnapshotInTx(snapshot: SnapshotRecord): void {
    this.db
      .query(
        `INSERT INTO snapshots (
          schema_version, project_namespace, worktree_id, task_stream_id, workspace_epoch_id,
          snapshot_revision, contiguous_cursor, revision_set_json, dependency_set_json,
          commit_id, grant_id, grant_generation, workspace_anchor_json, local_probe_json, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        snapshot.schemaVersion,
        snapshot.coords.projectNamespace,
        snapshot.coords.worktreeId,
        snapshot.coords.taskStreamId,
        snapshot.coords.workspaceEpochId,
        snapshot.snapshotRevision,
        snapshot.contiguousCursor,
        JSON.stringify(snapshot.revisionSet),
        JSON.stringify(snapshot.dependencySet),
        snapshot.commitId,
        snapshot.grantId,
        snapshot.grantGeneration,
        snapshot.workspaceAnchor ? JSON.stringify(snapshot.workspaceAnchor) : null,
        snapshot.localProbe ? JSON.stringify(snapshot.localProbe) : null,
        snapshot.createdAt,
      );
  }

  private insertCommitReceiptInTx(receipt: CommitReceiptRecord): void {
    this.db
      .query(
        `INSERT INTO commit_receipts (
          project_namespace, worktree_id, task_stream_id, workspace_epoch_id,
          commit_id, payload_digest, published_snapshot_revision, published_cursor,
          dispositions_json, event_ids_json, grant_id, grant_generation, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        receipt.coords.projectNamespace,
        receipt.coords.worktreeId,
        receipt.coords.taskStreamId,
        receipt.coords.workspaceEpochId,
        receipt.commitId,
        receipt.payloadDigest,
        receipt.publishedSnapshotRevision,
        receipt.publishedCursor,
        JSON.stringify(receipt.dispositions),
        JSON.stringify(receipt.eventIds),
        receipt.grantId,
        receipt.grantGeneration,
        receipt.createdAt,
      );
  }

  private findCompetingReplacementInTx(
    projectNamespace: string,
    scope: DurableScope,
    claimKey: string,
    baseRevisionId: string,
    incoming: NoteRevisionRecord,
  ): NoteRevisionRecord | null {
    const rows = this.db
      .query(
        `SELECT * FROM note_revisions
         WHERE project_namespace = ? AND scope = ? AND claim_key = ?
           AND (superseded_target_revision_id = ? OR parent_revision_id = ?)`,
      )
      .all(projectNamespace, scope, claimKey, baseRevisionId, baseRevisionId) as NoteRevisionRow[];

    const incomingContent = canonicalJson(incoming.effectiveContent);
    for (const row of rows) {
      const existing = mapRevisionRow(row);
      if (existing.revisionId === incoming.revisionId) continue;
      if (canonicalJson(existing.effectiveContent) !== incomingContent) {
        return existing;
      }
    }
    return null;
  }

  private recordCompetingConflictInTx(
    coords: WorkspaceCoordinates,
    incoming: NoteRevisionRecord,
    existing: NoteRevisionRecord,
    baseRevisionId: string,
    writerId: string,
    commitId: string,
    eventId: string,
    nowMs: number,
  ): ConflictRecord {
    const existingRow = this.db
      .query(
        `SELECT * FROM conflicts
         WHERE project_namespace = ? AND worktree_id = ?
           AND task_stream_id = ? AND workspace_epoch_id = ?
           AND scope = ? AND claim_key = ? AND base_revision_id = ?
           AND status = 'open'
         LIMIT 1`,
      )
      .get(
        coords.projectNamespace,
        coords.worktreeId,
        coords.taskStreamId,
        coords.workspaceEpochId,
        incoming.scope,
        incoming.claimKey,
        baseRevisionId,
      ) as ConflictRow | null;

    const incomingProposal: ConflictProposal = {
      writerId,
      commitId,
      eventId,
      proposedRevision: incoming,
      recordedAt: nowMs,
    };

    if (existingRow) {
      const mapped = mapConflictRow(existingRow);
      const updatedProposals = [...mapped.proposals, incomingProposal];
      this.db
        .query("UPDATE conflicts SET proposals_json = ? WHERE conflict_id = ?")
        .run(JSON.stringify(updatedProposals), mapped.conflictId);
      return { ...mapped, proposals: updatedProposals };
    }

    const conflictId = `conflict-${syncCanonicalSha256({
      coords,
      scope: incoming.scope,
      claimKey: incoming.claimKey,
      baseRevisionId,
      nowMs,
    }).slice("sha256:".length, "sha256:".length + 16)}`;

    const proposals: ConflictProposal[] = [
      {
        writerId: existing.author ?? "prior_writer",
        commitId: "published",
        eventId: existing.revisionId,
        proposedRevision: existing,
        recordedAt: existing.createdAt,
      },
      incomingProposal,
    ];

    this.db
      .query(
        `INSERT INTO conflicts (
          conflict_id, project_namespace, worktree_id, task_stream_id, workspace_epoch_id,
          scope, claim_key, base_revision_id, proposals_json, status, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'open', ?)`,
      )
      .run(
        conflictId,
        coords.projectNamespace,
        coords.worktreeId,
        coords.taskStreamId,
        coords.workspaceEpochId,
        incoming.scope,
        incoming.claimKey,
        baseRevisionId,
        JSON.stringify(proposals),
        nowMs,
      );

    return {
      conflictId,
      coords,
      scope: incoming.scope,
      claimKey: incoming.claimKey,
      baseRevisionId,
      proposals,
      status: "open",
      createdAt: nowMs,
    };
  }
}
