import { createHash } from "node:crypto";
import { canonicalJson } from "../../shared/canonical-json.ts";
import { isTrustTier, type TrustTier } from "../core/trust-tier.ts";

export { isTrustTier, type TrustTier };

export const PROTOCOL_SCHEMA_VERSION = 1 as const;

export type GrantPurpose =
  | "compile"
  | "inspect"
  | "ingest"
  | "settle"
  | "correct"
  | "host_compose"
  | "host_supplement";

export type SourceKind =
  | "chat"
  | "code"
  | "document"
  | "local_witness"
  | "tool_result";

export type DurableScope = "project" | "personal" | "team";
export const NOTE_KINDS = ["pattern", "mistake", "question", "decision", "abstract"] as const;
export type NoteKind = (typeof NOTE_KINDS)[number];
export const NOTE_VALIDITIES = ["proposed", "supported_in_context", "disputed", "superseded"] as const;
export type NoteValidity = (typeof NOTE_VALIDITIES)[number];

const NOTE_KIND_SET: ReadonlySet<string> = new Set<string>(NOTE_KINDS);
const NOTE_VALIDITY_SET: ReadonlySet<string> = new Set<string>(NOTE_VALIDITIES);

export function isNoteKind(value: unknown): value is NoteKind {
  return typeof value === "string" && NOTE_KIND_SET.has(value);
}

export function isNoteValidity(value: unknown): value is NoteValidity {
  return typeof value === "string" && NOTE_VALIDITY_SET.has(value);
}
export type RecallLevel = "cue" | "summary" | "detail";
export type ExposureState = "detail" | "summary" | "cue" | "archived";
export type RetentionState = "active" | "revoked" | "invalidated" | "erased";
export type PendingIntent = "observe" | "replace" | "objection" | "turn_exception";
export type EventAuthority = "authorized_user" | "authorized_artifact" | "quoted_data";
export type HostCapabilityMode = "compose" | "supplement" | "inspect_only";
export type ObservedVisibility = "assembled" | "delivered" | "model_visible" | "acted_on";

export type GitAncestryRelation =
  | "same"
  | "fast_forward"
  | "amend"
  | "rewind"
  | "diverged"
  | "unknown";

export type EventDispositionKind =
  | "published_revision"
  | "inherited_open_question"
  | "absorbed_transient"
  | "discarded_noise"
  | "recorded_unavailable_evidence"
  | "recorded_conflict";

/** Symmetric 4-coordinate binding enforced across compile, ingest, and settle (C10). */
export interface WorkspaceCoordinates {
  readonly projectNamespace: string;
  readonly worktreeId: string;
  readonly taskStreamId: string;
  readonly workspaceEpochId: string;
}

export interface ScopedClaimKey {
  readonly scope: DurableScope;
  readonly claimKey: string;
}

export interface SourceBounds {
  readonly allowedSourceKinds: readonly SourceKind[];
  readonly allowedPathPrefixes?: readonly string[];
}

/** Logical Record 1: Grant / membership (M1 required + Conditional in M1 only). */
export interface GrantRecord {
  readonly grantId: string;
  readonly principal: string;
  readonly projectNamespace: string;
  readonly sourceBounds: SourceBounds;
  readonly purposes: readonly GrantPurpose[];
  readonly destination: string;
  readonly generation: number;
  readonly state: "active" | "revoked";
  readonly expiresAt?: number | null;
  readonly updatedAt: number;
}

export interface ReplayLocator {
  readonly exactLocator: string;
  readonly sourceVersion: string;
}

export interface ArtifactBinding {
  readonly boundObjectId: string;
  readonly boundObjectVersion: string;
  readonly contentIdentity?: string | null;
}

/** Logical Record 2: Pending event — raw text stays strictly in scoped RAM. */
export interface PendingEventRecord {
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly eventId: string;
  readonly sequence: number;
  readonly intent: PendingIntent;
  readonly authority: EventAuthority;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly sourceKind: SourceKind;
  readonly observedAt: number;
  readonly payloadDigest: string;
  readonly text: string;
  // Conditional in M1:
  readonly scopedClaimKey?: ScopedClaimKey | null;
  readonly baseRevisionId?: string | null;
  readonly candidateClaimKeys?: readonly string[];
  readonly tags?: readonly string[];
  readonly turnId?: string | null;
  readonly replayLocator?: ReplayLocator | null;
  readonly artifactBinding?: ArtifactBinding | null;
}

/** Disk-safe exact-version replay pointer (contains zero raw conversation text). */
export interface PendingReplayStub {
  readonly coords: WorkspaceCoordinates;
  readonly eventId: string;
  readonly sequence: number;
  readonly intent: PendingIntent;
  readonly authority: EventAuthority;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly sourceKind: SourceKind;
  readonly replayLocator: ReplayLocator;
  readonly payloadDigest: string;
  readonly observedAt: number;
  readonly scopedClaimKey?: ScopedClaimKey | null;
  readonly baseRevisionId?: string | null;
}

/** Minimized durable event-claim metadata (ZERO raw conversation text; strictly M1 fields). */
export interface IngestedEventMeta {
  readonly coords: WorkspaceCoordinates;
  readonly eventId: string;
  readonly sequence: number;
  readonly intent: PendingIntent;
  readonly authority: EventAuthority;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly sourceKind: SourceKind;
  readonly payloadDigest: string;
  readonly state: "pending" | "expired_turn" | "settled" | "rejected_backpressure";
  readonly scopedClaimKey?: ScopedClaimKey | null;
  readonly baseRevisionId?: string | null;
  readonly replayLocator?: ReplayLocator | null;
  readonly boundObjectId?: string | null;
  readonly observedAt: number;
}

export interface CoverageGap {
  readonly kind:
    | "unrecoverable_crash_gap"
    | "pending_replay_recovery"
    | "missing_workspace_attribution"
    | "unverified_evidence";
  readonly coords: WorkspaceCoordinates;
  readonly fromSeq?: number;
  readonly toSeq?: number;
  readonly eventId?: string;
  readonly payloadDigest?: string;
  readonly replayLocator?: ReplayLocator | null;
  readonly maskedRevisionId?: string | null;
  readonly reason: string;
}

export interface NoteEffectiveContent {
  readonly label: string;
  readonly summary: string;
  readonly conditions: string;
  readonly detail: string;
  readonly tags: readonly string[];
}

export interface NoteProvenance {
  readonly sourceKind: SourceKind;
  readonly sourceRef: string;
  readonly observedAt: number;
  readonly originatingTaskId: string;
}

/** Logical Record 3: Note revision (M1 required + Conditional in M1 only; immutable). */
export interface NoteRevisionRecord {
  readonly revisionId: string;
  readonly parentRevisionId: string | null;
  readonly scope: DurableScope;
  readonly projectNamespace: string;
  readonly claimKey: string;
  readonly kind: NoteKind;
  readonly effectiveContent: NoteEffectiveContent;
  readonly applicability: string;
  readonly validity: NoteValidity;
  readonly provenance: NoteProvenance;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly createdAt: number;
  // Conditional in M1:
  readonly supersededTargetRevisionId?: string | null;
  readonly counterexample?: string | null;
  readonly exceptionText?: string | null;
  readonly nextCheck?: string | null;
  readonly author?: string | null;
  readonly strategy?: string | null;
  // Schema v4 fields:
  readonly trustTier: TrustTier;
  readonly level?: number;
  readonly lang?: string | null;
  readonly contentHash?: string;
}

/** Logical Record 4: Evidence edge (M1 required + Conditional in M1 only). */
export interface EvidenceEdgeRecord {
  readonly edgeId: string;
  readonly projectNamespace: string;
  readonly originatingTaskId: string;
  readonly observationId: string;
  readonly sourceKind: SourceKind;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly targetRevisionId: string;
  readonly outcome: "observed" | "gap";
  readonly outcomeDetail: string;
  readonly boundObjectId: string | null;
  readonly boundObjectVersion: string | null;
  readonly createdAt: number;
  // Conditional in M1:
  readonly worktreeId?: string | null;
  readonly exactLocator?: string | null;
  readonly contentIdentity?: string | null;
  readonly datedReceipt?: string | null;
  readonly dependencyInvalidated?: boolean;
  readonly invalidationReason?: string | null;
}

/** Logical Record 5: Recall / lifecycle (M1 required + Conditional in M1 only; no M2 stats). */
export interface RecallLifecycleRecord {
  readonly revisionId: string;
  readonly projectNamespace: string;
  readonly scope: DurableScope;
  readonly exposure: ExposureState;
  readonly retentionState: RetentionState;
  readonly dependencyInvalidated: boolean;
  readonly invalidationReason: string | null;
  readonly erasureMarker: string | null;
  readonly updatedAt: number;
  // Conditional in M1:
  readonly mandatory?: boolean;
  readonly mandatoryScope?: "all_tasks" | "matching_tags_only";
  readonly pinned?: boolean;
}

export interface WorkspaceAnchor {
  readonly kind: "git" | "non_git";
  readonly worktreeId: string;
  readonly ref: string | null;
  readonly headCommit: string | null;
  readonly parentCommit?: string | null;
  readonly hostObjectRevision?: string | null;
  readonly trackedArtifactHashes?: Readonly<Record<string, string>>;
  readonly dirtyArtifactHashes?: Readonly<Record<string, string>>;
  readonly untrackedArtifactHashes?: Readonly<Record<string, string>>;
  readonly attributionStatus: "verified" | "missing_attribution";
}

export type WorkspaceObservation =
  | {
      readonly kind: "git";
      readonly worktreeId: string;
      readonly ref: string | null;
      readonly headCommit: string;
      readonly parentCommit?: string | null;
      readonly ancestry?: GitAncestryRelation;
      /** Explicit operation receipt certifying single same-branch `git commit --amend` (prevents conflating history divergence). */
      readonly amendOperationReceipt?: string | null;
      readonly dirtyArtifactHashes?: Readonly<Record<string, string>>;
      readonly untrackedArtifactHashes?: Readonly<Record<string, string>>;
      readonly trackedArtifactHashes?: Readonly<Record<string, string>>;
    }
  | {
      readonly kind: "non_git";
      readonly worktreeId: string;
      readonly hostObjectRevision?: string | null;
      readonly artifactHashes?: Readonly<Record<string, string>>;
    };

export interface StreamEpochRecord {
  readonly coords: WorkspaceCoordinates;
  readonly status: "active" | "parked" | "closed";
  readonly snapshotRevision: number;
  readonly contiguousCursor: number;
  readonly lastIngestedSeq: number;
  readonly cacheGeneration: number;
  readonly workspaceAnchor: WorkspaceAnchor | null;
  readonly updatedAt: number;
}

export interface EventDisposition {
  readonly eventId: string;
  readonly sequence: number;
  readonly kind: EventDispositionKind;
  readonly publishedRevisionId?: string | null;
  readonly conflictId?: string | null;
  readonly detail?: string | null;
}

export interface LocalProbeRecord {
  readonly probeId: string;
  readonly questionRevisionId: string;
  readonly prediction: string;
  readonly outcome: "witnessed" | "inconclusive" | "failed";
  readonly observedDetail: string;
  readonly observedAt: number;
}

/** Logical Record 6a: Immutable Snapshot (M1 required + Conditional in M1 only). */
export interface SnapshotRecord {
  readonly schemaVersion: 1;
  readonly coords: WorkspaceCoordinates;
  readonly snapshotRevision: number;
  readonly contiguousCursor: number;
  readonly revisionSet: readonly string[];
  readonly dependencySet: readonly string[];
  readonly commitId: string;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly workspaceAnchor?: WorkspaceAnchor | null;
  readonly localProbe?: LocalProbeRecord | null;
  readonly createdAt: number;
}

/** Logical Record 6b: Idempotency Commit Receipt. */
export interface CommitReceiptRecord {
  readonly coords: WorkspaceCoordinates;
  readonly commitId: string;
  readonly payloadDigest: string;
  readonly publishedSnapshotRevision: number;
  readonly publishedCursor: number;
  readonly dispositions: readonly EventDisposition[];
  readonly eventIds: readonly string[];
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly createdAt: number;
}

export type UsageMeasurement =
  | "unknown"
  | {
      readonly unit: "utf8_bytes" | "tokens";
      readonly input: number;
      readonly output?: number;
    };

export interface FocusedDecisionRef {
  readonly scope: DurableScope;
  readonly claimKey: string;
  readonly revisionId: string;
}

/** Logical Record 6c: Delivery Receipt. */
export interface DeliveryReceiptRecord {
  readonly deliveryId: string;
  readonly packetId: string;
  readonly coords: WorkspaceCoordinates;
  readonly snapshotRevision: number;
  readonly manifest: {
    readonly revisionIds: readonly string[];
    readonly pendingEventIds: readonly string[];
    readonly mode: HostCapabilityMode;
    readonly omittedCount: number;
    readonly inputDigest?: string;
    readonly bodyDigest?: string;
    readonly focusedDecisions?: readonly FocusedDecisionRef[];
  };
  readonly observedVisibility: ObservedVisibility;
  readonly usage: UsageMeasurement;
  readonly createdAt: number;
}

export interface ConflictProposal {
  readonly writerId: string;
  readonly commitId: string;
  readonly eventId: string;
  readonly proposedRevision: NoteRevisionRecord;
  readonly recordedAt: number;
}

export interface ConflictRecord {
  readonly conflictId: string;
  readonly coords: WorkspaceCoordinates;
  readonly scope: DurableScope;
  readonly claimKey: string;
  readonly baseRevisionId: string;
  readonly proposals: readonly ConflictProposal[];
  readonly status: "open" | "resolved";
  readonly createdAt: number;
}

export type RawItemStatus = "new" | "clustered" | "consolidated" | "faded";
export type RawPointerStatus = "unchecked" | "reachable" | "unreachable" | "not_applicable";
export type RawSourceTrust = "user" | "command_receipt" | "external" | "imported";

export interface RawItemRecord {
  readonly rawId: string;
  readonly projectNamespace: string;
  readonly sourceKind: string;
  readonly sourceTrust: RawSourceTrust;
  readonly contentHash: string;
  readonly evidencePointer: string;
  readonly pointerStatus: RawPointerStatus;
  readonly pointerCheckedAt: number | null;
  readonly tags: readonly string[];
  readonly status: RawItemStatus;
  readonly createdAt: number;
  readonly lastSeenAt: number;
}

export type NoteLinkKind = "derived_from" | "supersedes" | "merged_from" | "conflicts_with";

export interface NoteLinkRecord {
  readonly linkId: string;
  readonly sourceRevisionId: string;
  readonly targetRevisionId: string;
  readonly kind: NoteLinkKind;
  readonly createdAt: number;
  readonly createdBy: string;
}

export interface NoteCorrectionRecord {
  readonly correctionId: string;
  readonly revisionId: string;
  readonly field: string;
  readonly originalText: string;
  readonly correctedText: string;
  readonly reason: string;
  readonly correctedBy: string;
  readonly correctedAt: number;
  readonly protected: boolean;
}

export interface RecentCorrectionSummary {
  readonly correctionId: string;
  readonly revisionId: string;
  readonly claimKey: string;
  readonly field: string;
  readonly correctedText: string;
  readonly reason: string;
  readonly correctedAt: number;
}

export interface ConsolidationRawTransition {
  readonly rawId: string;
  readonly from: RawItemStatus;
  readonly to: RawItemStatus;
}

export interface ConsolidationWritesRecord {
  readonly revisionIds: readonly string[];
  readonly linkIds: readonly string[];
  readonly rawTransitions: readonly ConsolidationRawTransition[];
  readonly tiers?: Readonly<Record<string, "auto" | "proposal">>;
  readonly autoWritten?: number;
}

export interface ConsolidationRunRecord {
  readonly runId: string;
  readonly projectNamespace: string;
  readonly inputPackageHash: string;
  readonly aiOutputHash: string | null;
  readonly verificationJson: string;
  readonly writesJson: string;
  readonly createdAt: number;
  readonly revertedAt: number | null;
}

/** C11 future-reader compatibility helper: absent M2 verificationMode reads as "unassessed". */
export function readVerificationMode(
  record: Readonly<Record<string, unknown>>,
): "unassessed" | string {
  const value = record["verificationMode"];
  return typeof value === "string" && value.trim().length > 0 ? value : "unassessed";
}

export function isArtifactSourceKind(sourceKind: SourceKind): boolean {
  return sourceKind === "code" || sourceKind === "document";
}

export function isNonBlank(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function validateCoordinates(coords: WorkspaceCoordinates): boolean {
  return (
    isNonBlank(coords.projectNamespace) &&
    isNonBlank(coords.worktreeId) &&
    isNonBlank(coords.taskStreamId) &&
    isNonBlank(coords.workspaceEpochId)
  );
}

export function coordinatesKey(coords: WorkspaceCoordinates): string {
  return [
    coords.projectNamespace,
    coords.worktreeId,
    coords.taskStreamId,
    coords.workspaceEpochId,
  ].join("\u0000");
}

export function scopedClaimKeyString(key: ScopedClaimKey): string {
  return `${key.scope}\u0000${key.claimKey}`;
}

export function syncCanonicalSha256(value: unknown): string {
  const serialized = canonicalJson(value);
  const hex = createHash("sha256").update(serialized, "utf8").digest("hex");
  return `sha256:${hex}`;
}

export function validateArtifactEvidence(edge: EvidenceEdgeRecord): boolean {
  if (!isArtifactSourceKind(edge.sourceKind)) return true;
  if (edge.outcome === "gap") return true;
  return isNonBlank(edge.boundObjectId) && isNonBlank(edge.boundObjectVersion);
}
