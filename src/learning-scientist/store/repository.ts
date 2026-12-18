import { contentHash, normalizeTag } from "../core/content-hash.ts";
import type { RevisionTrustEvaluation } from "../core/proof-tiers.ts";
import { isTrustTier, isValidValidityTrustTierPair, type TrustTier } from "../core/trust-tier.ts";
import {
  isArtifactSourceKind,
  isNoteKind,
  isNoteValidity,
  type CommitReceiptRecord,
  type ConflictRecord,
  type ConsolidationRawTransition,
  type ConsolidationRunRecord,
  type CoverageGap,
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
  type NoteCorrectionRecord,
  type NoteKind,
  type NoteLinkRecord,
  type NoteRevisionRecord,
  type RecentCorrectionSummary,
  type NoteValidity,
  type PendingIntent,
  type PendingReplayStub,
  type RawItemRecord,
  type RawPointerStatus,
  type RawSourceTrust,
  type RecallLevel,
  type RecallLifecycleRecord,
  type ReplayLocator,
  type ScopedClaimKey,
  type SnapshotRecord,
  type SourceKind,
  type StreamEpochRecord,
  type WorkspaceAnchor,
  type WorkspaceCoordinates,
} from "./types.ts";

export interface GrantValidationInput {
  readonly grantId: string;
  readonly principal: string;
  readonly projectNamespace: string;
  readonly requiredPurpose: GrantPurpose;
  readonly expectedGeneration?: number;
  readonly destination?: string;
  readonly nowMs: number;
}

export type GrantValidationResult =
  | { readonly ok: true; readonly grant: GrantRecord }
  | {
      readonly ok: false;
      readonly status: "denied" | "revoked";
      readonly reason:
        | "grant_missing"
        | "grant_revoked"
        | "grant_expired"
        | "principal_mismatch"
        | "project_mismatch"
        | "purpose_denied"
        | "destination_mismatch"
        | "generation_mismatch";
    };

export interface SourceGrantDeliveryContext {
  readonly projectNamespace?: string;
  readonly requiredPurposes?: readonly GrantPurpose[];
  readonly destination?: string;
  readonly sourceKind?: SourceKind;
  readonly callerAllowedSourceKinds?: readonly SourceKind[];
  readonly callerAllowedPathPrefixes?: readonly string[];
  readonly boundPaths?: readonly string[];
}

/** Lightweight artifact-binding metadata for path-prefix & per-worktree applicability without reading full evidence bodies (N01 / C10). */
export interface RevisionArtifactBinding {
  readonly edgeId: string;
  readonly sourceKind: SourceKind;
  readonly outcome: "observed" | "gap";
  readonly boundObjectId: string | null;
  readonly boundObjectVersion: string | null;
  readonly contentIdentity: string | null;
  readonly worktreeId: string | null;
  readonly exactLocator: string | null;
  readonly dependencyInvalidated: boolean;
  readonly invalidationReason: string | null;
}

/** Lightweight authorization metadata queried BEFORE incrementing any content read metrics (P1-R3-3 / N01). */
export interface RevisionAuthMeta {
  readonly revisionId: string;
  readonly scope: DurableScope;
  readonly projectNamespace: string;
  readonly claimKey: string;
  readonly sourceKind: SourceKind;
  readonly sourceRef: string;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly hasEntryMeta?: boolean;
  readonly artifactBindings: readonly RevisionArtifactBinding[];
}

/** Lightweight revision index header loaded into ReadViewHandle without eagerly hydrating detail/evidence (N01). */
export interface RevisionIndexEntry {
  readonly revisionId: string;
  readonly scope: DurableScope;
  readonly projectNamespace: string;
  readonly claimKey: string;
  readonly kind: NoteKind;
  readonly validity: NoteValidity;
  readonly trustTier: TrustTier;
  readonly label: string;
  readonly tags: readonly string[];
  readonly applicability: string;
  readonly sourceKind: SourceKind;
  readonly sourceRef: string;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly createdAt: number;
  readonly hasEntryMeta?: boolean;
  readonly artifactBindings: readonly RevisionArtifactBinding[];
}

/** Immutable snapshot-pinned read lease (C02 & GC safety). */
export interface ReadViewHandle {
  readonly pinId: string;
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly snapshotRevision: number;
  readonly contiguousCursor: number;
  readonly lastIngestedSeq: number;
  readonly cacheGeneration: number;
  readonly workspaceAnchor: WorkspaceAnchor | null;
  readonly revisionIndex: readonly RevisionIndexEntry[];
  readonly lifecycles: ReadonlyMap<string, RecallLifecycleRecord>;
  readonly openConflicts: readonly ConflictRecord[];
  readonly replayStubs: readonly PendingReplayStub[];
  readonly ingestedMeta: readonly IngestedEventMeta[];
  readonly coverageGaps: readonly CoverageGap[];
}

export type ClaimValidationOutcome =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: "backpressure_overflow";
      readonly reason: string;
      readonly currentBytes: number;
      readonly maxBytes: number;
    }
  | {
      readonly ok: false;
      readonly status: "conflict";
      readonly reason: "event_id_payload_mismatch" | "sequence_already_claimed";
    };

export interface ClaimIngestSequenceInput {
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly grantId: string;
  readonly eventId: string;
  readonly requestedSequence?: number;
  readonly intent: PendingIntent;
  readonly authority: EventAuthority;
  readonly sourceKind: SourceKind;
  readonly payloadDigest: string;
  readonly scopedClaimKey?: ScopedClaimKey | null;
  readonly baseRevisionId?: string | null;
  readonly replayLocator?: ReplayLocator | null;
  readonly boundObjectId?: string | null;
  readonly nowMs: number;
  /** Runs synchronously inside the write lock using exact claimed sequence & grantGeneration BEFORE persisting! */
  readonly validateClaimed?: (claimed: {
    readonly sequence: number;
    readonly grantGeneration: number;
  }) => ClaimValidationOutcome;
}

export type ClaimIngestSequenceResult =
  | { readonly status: "claimed"; readonly sequence: number; readonly grantGeneration: number }
  | { readonly status: "duplicate"; readonly sequence: number; readonly grantGeneration: number; readonly state: IngestedEventMeta["state"] }
  | { readonly status: "already_committed"; readonly sequence: number; readonly commitId: string }
  | {
      readonly status: "backpressure_overflow";
      readonly reason: string;
      readonly currentBytes: number;
      readonly maxBytes: number;
    }
  | {
      readonly status: "conflict";
      readonly reason:
        | "event_id_payload_mismatch"
        | "sequence_already_claimed"
        | "stream_epoch_not_active"
        | "busy_exhausted";
    }
  | { readonly status: "denied" | "revoked"; readonly reason: string };

export interface RepositoryReadMetrics {
  readonly cueReads: number;
  readonly summaryReads: number;
  readonly detailReads: number;
  readonly evidenceReads: number;
}

export interface RevisionProjection {
  readonly revisionId: string;
  readonly scope: DurableScope;
  readonly projectNamespace: string;
  readonly claimKey: string;
  readonly kind: NoteKind;
  readonly validity: NoteValidity;
  readonly trustTier?: TrustTier;
  readonly sourceKind: SourceKind;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly level: RecallLevel;
  readonly label: string;
  readonly summary?: string;
  readonly conditions?: string;
  readonly detail?: string;
  readonly applicability?: string;
  readonly exceptionText?: string | null;
  readonly counterexample?: string | null;
  readonly nextCheck?: string | null;
  readonly provenance?: NoteRevisionRecord["provenance"];
  readonly evidence?: readonly EvidenceEdgeRecord[];
  readonly hasEntryMeta?: boolean;
  readonly bodyRead: boolean;
}

export type RecordDeliveryResult =
  | { readonly status: "recorded"; readonly packetId: string }
  | { readonly status: "already_recorded"; readonly packetId: string }
  | { readonly status: "conflict"; readonly reason: "delivery_id_payload_mismatch" };

export type MarkTurnExpiredResult =
  | { readonly ok: true; readonly updatedCount: number }
  | { readonly ok: false; readonly reason: "busy_exhausted" };

export interface EraseRevisionResult {
  readonly erased: boolean;
  readonly logicallyInvalidated: boolean;
  readonly physicalCleanupCompleted: boolean;
  readonly cacheGeneration: number;
}

export interface SettlementCommitRequest {
  readonly schemaVersion: number;
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly grantId: string;
  readonly expectedGrantGeneration: number;
  readonly expectedSnapshotRevision: number;
  readonly commitId: string;
  readonly writerId: string;
  readonly payloadDigest: string;
  readonly dispositions: readonly EventDisposition[];
  readonly eventPayloadDigests: Readonly<Record<string, string>>;
  readonly newRevisions: readonly NoteRevisionRecord[];
  readonly newLifecycles: readonly RecallLifecycleRecord[];
  readonly newEvidenceEdges: readonly EvidenceEdgeRecord[];
  readonly workspaceAnchor?: WorkspaceAnchor | null;
  readonly localProbe?: LocalProbeRecord | null;
  readonly alignToHead?: boolean;
  readonly nowMs: number;
}

export type SettlementCommitResult =
  | {
      readonly status: "published";
      readonly receipt: CommitReceiptRecord;
      readonly snapshot: SnapshotRecord;
    }
  | {
      readonly status: "already_applied";
      readonly receipt: CommitReceiptRecord;
    }
  | {
      readonly status: "conflict";
      readonly reason:
        | "stale_snapshot"
        | "non_contiguous_prefix"
        | "claimed_event_identity_mismatch"
        | "missing_published_target_revision"
        | "missing_inherited_open_question_target"
        | "invalid_inherited_open_question_target_type"
        | "inherited_open_question_superseded"
        | "inherited_open_question_inactive"
        | "missing_recorded_conflict_target"
        | "recorded_conflict_not_open"
        | "recorded_conflict_empty_proposals"
        | "idempotency_payload_mismatch"
        | "event_id_payload_mismatch"
        | "competing_replacement"
        | "stream_epoch_mismatch"
        | "cannot_resurrect_erased_revision"
        | "supersession_target_not_active_head"
        | "busy_exhausted";
      readonly currentSnapshotRevision?: number;
      readonly currentCursor?: number;
      readonly conflict?: ConflictRecord;
    }
  | {
      readonly status: "revoked" | "denied" | "unsupported";
      readonly reason: string;
    };

export interface RevertNoteRequest {
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly grantId: string;
  readonly expectedGrantGeneration: number;
  readonly targetRevisionId: string;
  readonly replacementRevision: NoteRevisionRecord;
  readonly replacementLifecycle: RecallLifecycleRecord;
  readonly evidenceEdges?: readonly EvidenceEdgeRecord[];
  readonly commitId: string;
  readonly nowMs: number;
}

export type RevertNoteResult =
  | {
      readonly status: "reverted" | "already_applied";
      readonly newRevision: NoteRevisionRecord;
      readonly snapshot: SnapshotRecord;
      readonly cacheGeneration: number;
    }
  | {
      readonly status: "revoked" | "denied" | "conflict" | "unavailable";
      readonly reason: string;
    };

export interface InvalidateEvidenceInput {
  readonly projectNamespace: string;
  readonly worktreeId?: string | null;
  readonly staleCommitOrVersion?: string | null;
  readonly reason: string;
  readonly preservedContentHashes?: Readonly<Record<string, string>>;
  readonly dirtyArtifactHashes?: Readonly<Record<string, string>>;
  readonly nowMs: number;
}

export interface InvalidateEvidenceResult {
  readonly invalidatedRevisionIds: readonly string[];
  readonly preservedRevisionIds: readonly string[];
  readonly cacheGeneration: number;
}

export interface UpsertRawItemInput {
  readonly rawId: string;
  readonly projectNamespace: string;
  readonly sourceKind: string;
  readonly sourceTrust: RawSourceTrust;
  readonly contentHash: string;
  readonly evidencePointer: string;
  readonly pointerStatus: RawPointerStatus;
  readonly pointerCheckedAt: number | null;
  readonly tags: readonly string[];
  readonly maxOpenItems: number;
  readonly nowMs: number;
}

export type UpsertRawItemResult =
  | { readonly status: "ok"; readonly item: RawItemRecord; readonly deduplicated: boolean }
  | { readonly status: "ledger_full" };

export interface UpdateRawPointerInput {
  readonly rawId: string;
  readonly pointerStatus: RawPointerStatus;
  readonly pointerCheckedAt: number;
}

export interface RecordConsolidationRunInput {
  readonly run: ConsolidationRunRecord;
  readonly links: readonly NoteLinkRecord[];
  readonly rawTransitions: readonly ConsolidationRawTransition[];
  readonly nowMs: number;
}

export type RecordConsolidationRunResult =
  | { readonly status: "recorded"; readonly run: ConsolidationRunRecord }
  | { readonly status: "already_recorded"; readonly run: ConsolidationRunRecord };

export interface RawGuardExpectation {
  readonly rawId: string;
  readonly status: RawItemRecord["status"];
}

export interface BeginConsolidationRunInput {
  readonly run: ConsolidationRunRecord;
  readonly links: readonly NoteLinkRecord[];
  readonly rawTransitions: readonly ConsolidationRawTransition[];
  readonly guardRaw?: readonly RawGuardExpectation[];
  readonly nowMs: number;
}

export type BeginConsolidationRunResult =
  | { readonly status: "begun"; readonly run: ConsolidationRunRecord }
  | { readonly status: "already_recorded"; readonly run: ConsolidationRunRecord }
  | { readonly status: "raw_changed" };

export type FinalizeConsolidationRunResult =
  | { readonly status: "finalized"; readonly run: ConsolidationRunRecord }
  | { readonly status: "not_found" }
  | { readonly status: "not_pending"; readonly run: ConsolidationRunRecord };

export interface ListConsolidationRunsOptions {
  readonly limit?: number;
  readonly sinceMs?: number;
}

export interface MarkConsolidationRunRevertedInput {
  readonly projectNamespace: string;
  readonly runId: string;
  readonly revertedAt: number;
  readonly restoreRawIds: readonly string[];
  readonly nowMs: number;
}

export interface MarkConsolidationRunRevertedResult {
  readonly status: "reverted" | "already_reverted" | "not_found";
  readonly restoredRawIds: readonly string[];
}

/**
 * Storage-agnostic transactional contract shared by InMemoryScientistRepository
 * (synthetic benchmarks & reference equivalence) and SqliteScientistRepository
 * (real local SQLite WAL durable storage).
 */
export interface ScientistRepository {
  readonly backendKind: "memory" | "sqlite";

  // --- Grant management & live authority checks ---
  putGrant(grant: GrantRecord): void;
  getGrant(grantId: string): GrantRecord | null;
  revokeGrant(grantId: string, nowMs: number): { readonly revoked: boolean; readonly cacheGeneration: number };
  validateGrant(input: GrantValidationInput): GrantValidationResult;
  isSourceGrantActive(
    grantId: string,
    expectedGeneration: number,
    nowMs: number,
    deliveryContext?: SourceGrantDeliveryContext,
  ): boolean;

  // --- Stream & workspace epoch coordination (C10) ---
  ensureStreamEpoch(input: {
    readonly coords: WorkspaceCoordinates;
    readonly workspaceAnchor: WorkspaceAnchor | null;
    readonly status?: "active" | "parked" | "closed";
    readonly nowMs: number;
  }): StreamEpochRecord;
  getStreamEpoch(coords: WorkspaceCoordinates): StreamEpochRecord | null;
  listStreamEpochs(projectNamespace: string, worktreeId?: string): readonly StreamEpochRecord[];
  updateStreamEpochStatus(
    coords: WorkspaceCoordinates,
    status: "active" | "parked" | "closed",
    workspaceAnchor: WorkspaceAnchor | null,
    nowMs: number,
  ): StreamEpochRecord | null;
  claimIngestSequence(input: ClaimIngestSequenceInput): ClaimIngestSequenceResult;
  releaseUncommittedIngestClaim(coords: WorkspaceCoordinates, eventId: string, sequence: number): boolean;
  markTurnEventsExpired(
    coords: WorkspaceCoordinates,
    eventIds: readonly string[],
    nowMs: number,
  ): MarkTurnExpiredResult;
  listIngestedMeta(coords: WorkspaceCoordinates): readonly IngestedEventMeta[];
  listReplayStubs(coords: WorkspaceCoordinates): readonly PendingReplayStub[];

  // --- Snapshot-pinned read views & GC reader pins (C02) ---
  acquireReadView(input: {
    readonly coords: WorkspaceCoordinates;
    readonly principal: string;
    readonly grantId: string;
    readonly requiredPurpose: GrantPurpose;
    readonly requiredDeliveryPurposes?: readonly GrantPurpose[];
    readonly destination?: string;
    readonly allowedScopes?: readonly DurableScope[];
    readonly excludeSourceRef?: string;
    readonly nowMs: number;
  }): { readonly ok: true; readonly view: ReadViewHandle } | { readonly ok: false; readonly status: "denied" | "revoked" | "unavailable"; readonly reason: string };
  releaseReadView(pinId: string): void;
  activeReaderPinCount(): number;

  // --- Atomic CAS publication & idempotency (C09 / C03 / C11) ---
  commitSettlement(request: SettlementCommitRequest): SettlementCommitResult;
  getLatestSnapshot(coords: WorkspaceCoordinates): SnapshotRecord | null;
  getCommitReceipt(coords: WorkspaceCoordinates, commitId: string): CommitReceiptRecord | null;

  // --- Inspection, correction, revert, erasure & cache invalidation (A03 / A05 / N01 / N03) ---
  getRevision(revisionId: string): NoteRevisionRecord | null;
  isRevisionSuperseded?(projectNamespace: string, revisionId: string): boolean;
  evaluateRevisionTrust?(
    revisionId: string,
    coords: WorkspaceCoordinates,
    nowMs: number,
    options?: { readonly includeDetailBody?: boolean },
  ): RevisionTrustEvaluation | null;
  getRevisionAuthMeta(revisionId: string): RevisionAuthMeta | null;
  getRevisionProjection(
    revisionId: string,
    level: RecallLevel,
    nowMs: number,
    deliveryContext?: SourceGrantDeliveryContext,
  ): RevisionProjection | null;
  getReadMetrics(): RepositoryReadMetrics;
  getLifecycle(revisionId: string): RecallLifecycleRecord | null;
  getEvidenceForRevision(revisionId: string): readonly EvidenceEdgeRecord[];
  updateExposure(revisionId: string, exposure: ExposureState, nowMs: number): boolean;
  revertNote(request: RevertNoteRequest): RevertNoteResult;
  eraseRevision(input: {
    readonly revisionId: string;
    readonly projectNamespace: string;
    readonly erasureMarker: string;
    readonly nowMs: number;
  }): EraseRevisionResult;
  flushPendingPhysicalCleanup(): { readonly completed: boolean };
  invalidateArtifactDependencies(input: InvalidateEvidenceInput): InvalidateEvidenceResult;
  getCacheGeneration(projectNamespace: string): number;

  // --- Delivery receipts & conflicts ---
  recordDeliveryReceipt(receipt: DeliveryReceiptRecord): RecordDeliveryResult;
  listDeliveryReceipts(coords: WorkspaceCoordinates): readonly DeliveryReceiptRecord[];
  listOpenConflicts(coords: WorkspaceCoordinates): readonly ConflictRecord[];

  // --- Raw ledger, consolidation runs, links & protected corrections (r11 N3 / N4) ---
  upsertRawItem(input: UpsertRawItemInput): UpsertRawItemResult;
  countOpenRawItems(projectNamespace: string): number;
  listOpenRawItems(projectNamespace: string): readonly RawItemRecord[];
  getRawItemsByIds(projectNamespace: string, rawIds: readonly string[]): readonly RawItemRecord[];
  updateRawItemPointers(projectNamespace: string, updates: readonly UpdateRawPointerInput[]): void;
  fadeExpiredRawItems(projectNamespace: string, cutoffMs: number, nowMs: number): number;
  recordCorrection(correction: NoteCorrectionRecord): void;
  listCorrections(revisionId: string): readonly NoteCorrectionRecord[];
  listRecentCorrections(projectNamespace: string, limit: number): readonly RecentCorrectionSummary[];
  listProtectedFieldsByRevisions(revisionIds: readonly string[]): ReadonlyMap<string, readonly string[]>;
  listLinksBySourceRevisions(revisionIds: readonly string[]): ReadonlyMap<string, readonly NoteLinkRecord[]>;
  listSupersedingRevisions(projectNamespace: string, targetRevisionId: string): readonly NoteRevisionRecord[];
  getRevisionSummaries(revisionIds: readonly string[]): ReadonlyMap<string, string>;
  getRevisionConditions?(revisionIds: readonly string[]): ReadonlyMap<string, string>;
  /** Read-only single-column lookup of `superseded_target_revision_id` without reading revision bodies (R1.3-2 / N01). */
  getSupersededTargetRevisionIds?(revisionIds: readonly string[]): ReadonlyMap<string, string>;
  getConsolidationRun(projectNamespace: string, runId: string): ConsolidationRunRecord | null;
  listConsolidationRuns(
    projectNamespace: string,
    options?: ListConsolidationRunsOptions,
  ): readonly ConsolidationRunRecord[];
  recordConsolidationRun(input: RecordConsolidationRunInput): RecordConsolidationRunResult;
  beginConsolidationRun(input: BeginConsolidationRunInput): BeginConsolidationRunResult;
  finalizeConsolidationRun(
    projectNamespace: string,
    runId: string,
    writesJson: string,
  ): FinalizeConsolidationRunResult;
  listPendingConsolidationRuns(projectNamespace: string): readonly ConsolidationRunRecord[];
  markConsolidationRunReverted(
    input: MarkConsolidationRunRevertedInput,
  ): MarkConsolidationRunRevertedResult;

  // --- Lifecycle ---
  close(): void;
}

export function hasPendingConsolidationPlan(writesJson: string): boolean {
  try {
    const parsed = JSON.parse(writesJson) as { pendingPlan?: unknown };
    if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
      return false;
    }
    const pp = parsed.pendingPlan as Record<string, unknown> | undefined;
    return (
      typeof pp === "object" &&
      pp !== null &&
      !Array.isArray(pp) &&
      typeof pp.commitId === "string" &&
      typeof pp.settlePayloadDigest === "string" &&
      Array.isArray(pp.events) &&
      Array.isArray(pp.newRevisions) &&
      Array.isArray(pp.newLifecycles) &&
      Array.isArray(pp.newEvidenceEdges) &&
      typeof pp.nowMs === "number" &&
      Number.isFinite(pp.nowMs)
    );
  } catch {
    return false;
  }
}

export function hasAnyPendingPlanKey(writesJson: string): boolean {
  try {
    const parsed = JSON.parse(writesJson) as { pendingPlan?: unknown };
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      "pendingPlan" in parsed
    );
  } catch {
    return false;
  }
}

export function assertValidFinalizedWritesJson(writesJson: string): void {
  let parsed: unknown;
  try {
    parsed = JSON.parse(writesJson);
  } catch {
    throw new Error("consolidation.finalize_requires_json_object");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error("consolidation.finalize_requires_json_object");
  }
  if ((parsed as { pendingPlan?: unknown }).pendingPlan !== undefined) {
    throw new Error("consolidation.finalize_must_clear_pending_plan");
  }
}

const RAW_SOURCE_TRUST_RANK: Readonly<Record<RawSourceTrust, number>> = {
  external: 0,
  imported: 0,
  command_receipt: 1,
  user: 2,
};

export function selectLowerRawSourceTrust(a: RawSourceTrust, b: RawSourceTrust): RawSourceTrust {
  return RAW_SOURCE_TRUST_RANK[a] <= RAW_SOURCE_TRUST_RANK[b] ? a : b;
}

export function mergeNormalizedRawTags(
  a: readonly string[],
  b: readonly string[],
): string[] {
  const unique = new Set<string>();
  for (const t of a) {
    const norm = normalizeTag(t);
    if (norm !== null) unique.add(norm);
  }
  for (const t of b) {
    const norm = normalizeTag(t);
    if (norm !== null) unique.add(norm);
  }
  return [...unique].sort();
}

export function validateGrantRecord(
  grant: GrantRecord | null,
  input: GrantValidationInput,
): GrantValidationResult {
  if (!grant) {
    return { ok: false, status: "denied", reason: "grant_missing" };
  }
  if (grant.state === "revoked") {
    return { ok: false, status: "revoked", reason: "grant_revoked" };
  }
  if (grant.expiresAt !== undefined && grant.expiresAt !== null && grant.expiresAt <= input.nowMs) {
    return { ok: false, status: "revoked", reason: "grant_expired" };
  }
  if (grant.principal !== input.principal) {
    return { ok: false, status: "denied", reason: "principal_mismatch" };
  }
  if (grant.projectNamespace !== input.projectNamespace) {
    return { ok: false, status: "denied", reason: "project_mismatch" };
  }
  if (
    input.expectedGeneration !== undefined &&
    grant.generation !== input.expectedGeneration
  ) {
    return { ok: false, status: "revoked", reason: "generation_mismatch" };
  }
  if (!grant.purposes.includes(input.requiredPurpose)) {
    return { ok: false, status: "denied", reason: "purpose_denied" };
  }
  if (input.destination !== undefined && grant.destination !== input.destination) {
    return { ok: false, status: "denied", reason: "destination_mismatch" };
  }
  return { ok: true, grant: structuredClone(grant) };
}

function normalizeBoundPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return null;
  const normalized = trimmed.replaceAll("\\", "/").replace(/^\.\//, "");
  if (/(^|\/)\.\.(\/|$)/.test(normalized)) return null;
  return normalized;
}

export function isPathWithinAllowedPrefixes(
  pathValue: string,
  allowedPathPrefixes: readonly string[],
): boolean {
  if (allowedPathPrefixes.length === 0) return false;
  const normPath = normalizeBoundPath(pathValue);
  if (!normPath) return false;
  for (const rawPrefix of allowedPathPrefixes) {
    const normPrefix = normalizeBoundPath(rawPrefix);
    if (!normPrefix) continue;
    if (normPrefix === "/" || normPrefix === ".") return true;
    const cleanPrefix = normPrefix.endsWith("/") ? normPrefix.slice(0, -1) : normPrefix;
    if (normPath === cleanPrefix || normPath.startsWith(`${cleanPrefix}/`)) {
      return true;
    }
  }
  return false;
}

export function extractBoundPathsFromArtifactBindings(
  bindings: readonly RevisionArtifactBinding[],
  sourceKind?: SourceKind,
  sourceRef?: string | null,
): string[] {
  const out = new Set<string>();
  for (const b of bindings) {
    if (b.boundObjectId && b.boundObjectId.trim().length > 0) {
      out.add(b.boundObjectId.trim());
    }
    if (b.exactLocator && b.exactLocator.trim().length > 0 && !b.exactLocator.includes("://")) {
      out.add(b.exactLocator.trim());
    }
  }
  if (
    out.size === 0 &&
    sourceKind !== undefined &&
    isArtifactSourceKind(sourceKind) &&
    sourceRef &&
    sourceRef.trim().length > 0 &&
    !sourceRef.includes("://")
  ) {
    const withoutVersion = sourceRef.split("@")[0]?.trim();
    if (withoutVersion && withoutVersion.length > 0 && !withoutVersion.includes(":")) {
      out.add(withoutVersion);
    }
  }
  return [...out];
}

function checkPrefixesForDelivery(
  allowedPathPrefixes: readonly string[] | undefined,
  sourceKind: SourceKind | undefined,
  boundPaths: readonly string[] | undefined,
): boolean {
  if (allowedPathPrefixes === undefined) return true;
  if (allowedPathPrefixes.length === 0) return false;
  const paths = (boundPaths ?? []).filter((p) => p.trim().length > 0);
  if (paths.length === 0) {
    // Fail closed when a directory restriction applies and an artifact source has no verifiable bound path!
    if (sourceKind !== undefined && isArtifactSourceKind(sourceKind)) {
      return false;
    }
    return true;
  }
  for (const p of paths) {
    if (!isPathWithinAllowedPrefixes(p, allowedPathPrefixes)) {
      return false;
    }
  }
  return true;
}

/**
 * Shared live source-grant check with full destination/purpose/sourceKind/pathPrefix intersection (P1-R2-4 & P1-R3-3).
 * Ensures a local-only or directory-restricted grant never leaks content outside the caller ∩ source boundary.
 */
export function checkSourceGrantForDelivery(
  grant: GrantRecord | null,
  expectedGeneration: number,
  nowMs: number,
  deliveryContext?: SourceGrantDeliveryContext,
): boolean {
  if (!grant) return false;
  if (grant.state !== "active") return false;
  if (grant.generation !== expectedGeneration) return false;
  if (
    deliveryContext?.projectNamespace !== undefined &&
    grant.projectNamespace !== deliveryContext.projectNamespace
  ) {
    return false;
  }
  if (grant.expiresAt !== undefined && grant.expiresAt !== null && grant.expiresAt <= nowMs) {
    return false;
  }
  if (deliveryContext?.destination !== undefined && grant.destination !== deliveryContext.destination) {
    return false;
  }
  if (deliveryContext?.requiredPurposes) {
    for (const purpose of deliveryContext.requiredPurposes) {
      if (!grant.purposes.includes(purpose)) return false;
    }
  }
  if (deliveryContext?.sourceKind !== undefined) {
    if (!grant.sourceBounds.allowedSourceKinds.includes(deliveryContext.sourceKind)) {
      return false;
    }
    if (
      deliveryContext.callerAllowedSourceKinds !== undefined &&
      !deliveryContext.callerAllowedSourceKinds.includes(deliveryContext.sourceKind)
    ) {
      return false;
    }
  }
  if (
    !checkPrefixesForDelivery(
      grant.sourceBounds.allowedPathPrefixes,
      deliveryContext?.sourceKind,
      deliveryContext?.boundPaths,
    )
  ) {
    return false;
  }
  if (
    !checkPrefixesForDelivery(
      deliveryContext?.callerAllowedPathPrefixes,
      deliveryContext?.sourceKind,
      deliveryContext?.boundPaths,
    )
  ) {
    return false;
  }
  return true;
}

/**
 * Evaluates per-worktree artifact applicability for a revision against the current stream's workspace anchor (P1-R3-4 / C10).
 * - Preserves validated results in the worktree where they were verified;
 * - Keeps `requiresInspectionBeforeAction` / invalidation active in another worktree when content differs or is unchecked;
 * - Keeps multi-dependency revisions invalidated if ANY artifact edge remains invalidated!
 */
export function evaluateWorktreeArtifactApplicability(
  coords: WorkspaceCoordinates,
  workspaceAnchor: WorkspaceAnchor | null,
  lifecycleInvalidated: boolean,
  lifecycleReason: string | null,
  artifactBindings: readonly RevisionArtifactBinding[],
): { readonly dependencyInvalidated: boolean; readonly invalidationReason: string | null } {
  if (lifecycleInvalidated) {
    return {
      dependencyInvalidated: true,
      invalidationReason: lifecycleReason ?? "dependency_invalidated",
    };
  }

  const observedHashes: Record<string, string> = {
    ...(workspaceAnchor?.trackedArtifactHashes ?? {}),
    ...(workspaceAnchor?.dirtyArtifactHashes ?? {}),
    ...(workspaceAnchor?.untrackedArtifactHashes ?? {}),
  };
  const dirtyKeys = new Set<string>([
    ...Object.keys(workspaceAnchor?.dirtyArtifactHashes ?? {}),
    ...Object.keys(workspaceAnchor?.untrackedArtifactHashes ?? {}),
  ]);

  const currentVersion =
    workspaceAnchor?.kind === "git"
      ? workspaceAnchor.headCommit
      : (workspaceAnchor?.hostObjectRevision ?? null);

  for (const edge of artifactBindings) {
    if (!isArtifactSourceKind(edge.sourceKind) || edge.outcome !== "observed") continue;
    if (edge.dependencyInvalidated) {
      return {
        dependencyInvalidated: true,
        invalidationReason: edge.invalidationReason ?? "dependency_invalidated",
      };
    }

    const obsHash = edge.boundObjectId ? observedHashes[edge.boundObjectId] : undefined;
    const hasOriginalDigest =
      typeof edge.contentIdentity === "string" && edge.contentIdentity.trim().length > 0;
    const versionMatches =
      edge.boundObjectVersion !== null &&
      currentVersion !== null &&
      edge.boundObjectVersion === currentVersion;
    const versionDiffers =
      edge.boundObjectVersion !== null &&
      currentVersion !== null &&
      edge.boundObjectVersion !== currentVersion;

    if (hasOriginalDigest) {
      if (obsHash !== undefined) {
        if (obsHash !== edge.contentIdentity) {
          return {
            dependencyInvalidated: true,
            invalidationReason: "worktree_artifact_content_mismatch",
          };
        }
        // Proven identical content fingerprint across commits/worktrees.
        continue;
      }
      if (versionDiffers) {
        return {
          dependencyInvalidated: true,
          invalidationReason: "artifact_commit_version_changed_without_current_digest",
        };
      }
      if (edge.worktreeId !== null && edge.worktreeId !== coords.worktreeId) {
        return {
          dependencyInvalidated: true,
          invalidationReason: "unverified_in_current_worktree",
        };
      }
      continue;
    }

    // No comparable original content fingerprint: must verify commit/version match and cleanliness.
    if (edge.boundObjectId && dirtyKeys.has(edge.boundObjectId)) {
      return {
        dependencyInvalidated: true,
        invalidationReason: "artifact_dirty_relative_to_tested_commit",
      };
    }
    if (versionDiffers) {
      return {
        dependencyInvalidated: true,
        invalidationReason: "artifact_version_changed_without_comparable_digest",
      };
    }
    if (!versionMatches && edge.worktreeId !== null && edge.worktreeId !== coords.worktreeId) {
      return {
        dependencyInvalidated: true,
        invalidationReason: "unverified_in_current_worktree",
      };
    }
    if (edge.worktreeId !== null && edge.worktreeId !== coords.worktreeId && obsHash === undefined) {
      return {
        dependencyInvalidated: true,
        invalidationReason: "unverified_in_current_worktree",
      };
    }
  }

  return { dependencyInvalidated: false, invalidationReason: null };
}

export interface NormalizedRevisionStorageFields {
  readonly level: number;
  readonly lang: string | null;
  readonly contentHash: string;
}

/**
 * Validates NoteRevisionRecord v4 write invariants and computes its repository-owned contentHash.
 * Throws on any invalid kind, validity, trustTier, (validity, trustTier) pair, level, or lang.
 */
export function validateAndNormalizeRevisionForStorage(
  rev: NoteRevisionRecord,
): NormalizedRevisionStorageFields {
  if (!isNoteKind(rev.kind)) {
    throw new Error(`revision.invalid_kind:${String(rev.kind)}`);
  }
  if (!isNoteValidity(rev.validity)) {
    throw new Error(`revision.invalid_validity:${String(rev.validity)}`);
  }
  if (!isTrustTier(rev.trustTier)) {
    throw new Error(`revision.invalid_trust_tier:${String(rev.trustTier)}`);
  }
  if (!isValidValidityTrustTierPair(rev.validity, rev.trustTier)) {
    throw new Error(
      `revision.invalid_validity_trust_tier_pair:${rev.validity}:${rev.trustTier}`,
    );
  }
  const level = rev.level === undefined ? 0 : rev.level;
  if (typeof level !== "number" || !Number.isInteger(level) || level < 0) {
    throw new Error(`revision.invalid_level:${String(rev.level)}`);
  }
  const lang = rev.lang === undefined ? null : rev.lang;
  if (lang !== null && typeof lang !== "string") {
    throw new Error("revision.invalid_lang");
  }
  const computedHash = contentHash({
    kind: rev.kind,
    claimKey: rev.claimKey,
    label: rev.effectiveContent.label,
    summary: rev.effectiveContent.summary,
    conditions: rev.effectiveContent.conditions,
    detail: rev.effectiveContent.detail,
    tags: rev.effectiveContent.tags,
    applicability: rev.applicability,
    counterexample: rev.counterexample ?? null,
    exceptionText: rev.exceptionText ?? null,
    nextCheck: rev.nextCheck ?? null,
    level,
    evidencePointer: rev.provenance.sourceRef,
  });
  return { level, lang, contentHash: computedHash };
}

