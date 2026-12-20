import { randomUUID } from "node:crypto";
import { normalizeTag } from "./core/content-hash.ts";
import {
  deduplicateAcrossBlocks,
  formatDetailForModel,
  stripRawEntryMetaMarkers,
} from "./core/entry-taxonomy.ts";
import {
  renderSanitizedBodyWithVerifiedWitness,
  sanitizeLegacyWitnessLinesOnly,
  type ProofTier,
  type RevisionTrustEvaluation,
} from "./core/proof-tiers.ts";
import {
  buildTagCatalogue,
  renderTagCatalogueWithShown,
  tagPathEligible,
  type TagCatalogueEntry,
} from "./core/tag-catalogue.ts";
import {
  currentTextPrefetchScope,
  getInjectionDefaultLevel,
  rankNotesByBm25,
  tokenizeForPrefetch,
  type Bm25Doc,
  type InjectionDefaultLevel,
  type PrefetchNoteSource,
  type TextPrefetchCompileTelemetry,
  type TextPrefetchConfig,
} from "./core/text-prefetch.ts";
import { trustTierPrecedence, type TrustTier } from "./core/trust-tier.ts";
import {
  CONSOLIDATION_MAX_RELATED_NOTES,
  truncateRelatedSummary,
  type ConsolidationRelatedNote,
} from "./consolidation/package.ts";
import { PendingBuffer, type PendingBufferOptions } from "./store/pending-buffer.ts";
import {
  evaluateWorktreeArtifactApplicability,
  extractBoundPathsFromArtifactBindings,
  type EraseRevisionResult,
  type ReadViewHandle,
  type RevertNoteRequest,
  type RevertNoteResult,
  type RevisionIndexEntry,
  type RevisionProjection,
  type ScientistRepository,
  type SettlementCommitRequest,
  type SettlementCommitResult,
  type SourceGrantDeliveryContext,
} from "./store/repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  coordinatesKey,
  isArtifactSourceKind,
  isNonBlank,
  scopedClaimKeyString,
  syncCanonicalSha256,
  validateCoordinates,
  type ArtifactBinding,
  type CommitReceiptRecord,
  type ConflictRecord,
  type CoverageGap,
  type DurableScope,
  type EventAuthority,
  type EventDisposition,
  type EvidenceEdgeRecord,
  type GrantPurpose,
  type IngestedEventMeta,
  type LocalProbeRecord,
  type NoteKind,
  type NoteLinkKind,
  type NoteRevisionRecord,
  type NoteValidity,
  type PendingEventRecord,
  type PendingIntent,
  type PendingReplayStub,
  type RecallLevel,
  type RecallLifecycleRecord,
  type ReplayLocator,
  type ScopedClaimKey,
  type SnapshotRecord,
  type SourceKind,
  type StreamEpochRecord,
  type WorkspaceAnchor,
  type WorkspaceCoordinates,
  type WorkspaceObservation,
} from "./store/types.ts";
import {
  planWorkspaceTransition,
  type WorkspaceTransitionAction,
} from "./store/workspace-epoch.ts";

export interface ScientistKernelOptions {
  readonly repository: ScientistRepository;
  readonly pendingBuffer?: PendingBuffer;
  readonly pendingOptions?: PendingBufferOptions;
  readonly now?: () => number;
}

export interface IngestRequest {
  readonly schemaVersion?: number;
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly grantId: string;
  readonly eventId: string;
  readonly sequence?: number;
  readonly intent: PendingIntent;
  readonly authority: EventAuthority;
  readonly sourceKind: SourceKind;
  readonly text: string;
  readonly observedAt?: number;
  readonly scopedClaimKey?: ScopedClaimKey | null;
  readonly baseRevisionId?: string | null;
  readonly candidateClaimKeys?: readonly string[];
  readonly tags?: readonly string[];
  readonly turnId?: string | null;
  readonly replayLocator?: ReplayLocator | null;
  readonly artifactBinding?: ArtifactBinding | null;
}

export type IngestResult =
  | { readonly status: "accepted"; readonly event: PendingEventRecord; readonly compacted: boolean }
  | { readonly status: "duplicate"; readonly event: PendingEventRecord; readonly alreadyCommitted?: boolean }
  | { readonly status: "conflict"; readonly reason: string }
  | { readonly status: "backpressure_overflow"; readonly reason: string; readonly currentBytes: number; readonly maxBytes: number }
  | { readonly status: "denied" | "revoked" | "unsupported"; readonly reason: string };

export interface ReplayRecoveredEventRequest {
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly grantId: string;
  readonly eventId: string;
  readonly text: string;
  readonly replayLocator: ReplayLocator;
  readonly scopedClaimKey?: ScopedClaimKey | null;
  readonly baseRevisionId?: string | null;
  readonly turnId?: string | null;
  readonly tags?: readonly string[];
  readonly candidateClaimKeys?: readonly string[];
  readonly artifactBinding?: ArtifactBinding | null;
  readonly nowMs?: number;
}

export type ReplayRecoveredEventResult =
  | { readonly status: "replayed"; readonly event: PendingEventRecord }
  | { readonly status: "conflict" | "denied" | "revoked" | "unavailable" | "backpressure_overflow"; readonly reason: string };

export interface ExplicitReadRequest {
  readonly claimKey: string;
  readonly scope?: DurableScope;
  readonly level: RecallLevel;
}

export interface ExplicitReadOutcome {
  readonly claimKey: string;
  readonly revisionId: string | null;
  readonly status: "delivered" | "limited" | "unavailable";
}

export interface CompileRequest {
  readonly schemaVersion?: number;
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly grantId: string;
  readonly destination?: string;
  readonly requiredPurposes?: readonly GrantPurpose[];
  readonly allowedScopes?: readonly DurableScope[];
  readonly turnId?: string;
  readonly input: string;
  readonly tags: readonly string[];
  readonly claimKeys?: readonly string[];
  readonly budgetBytes: number;
  readonly read?: ExplicitReadRequest;
  readonly reads?: readonly ExplicitReadRequest[];
  readonly softOptionalBudgetBytes?: number;
  readonly softTagTableMaxBytes?: number;
  readonly includeTagCatalogue?: boolean;
  readonly compactRender?: boolean;
  readonly explicitOnly?: boolean;
  readonly textPrefetch?: TextPrefetchConfig;
  readonly nowMs?: number;
}

export interface CompiledNoteSegment {
  readonly revisionId: string;
  readonly scope: DurableScope;
  readonly claimKey: string;
  readonly kind: NoteKind;
  readonly validity: NoteValidity;
  readonly proofTier?: ProofTier;
  readonly createdAt?: number;
  readonly variantOf?: string;
  readonly conflictsWith?: readonly string[];
  readonly level: RecallLevel;
  readonly text: string;
  readonly exceptionText?: string | null;
  readonly sourceRef?: string;
  readonly mandatory: boolean;
  readonly pinned: boolean;
  readonly dependencyInvalidated: boolean;
  readonly invalidationReason?: string | null;
  readonly requiresInspectionBeforeAction: boolean;
  readonly unresolvedForTurn?: boolean;
  readonly disputedByEventIds?: readonly string[];
}

export interface CompiledUnresolvedObjection {
  readonly eventId: string;
  readonly text: string;
  readonly matchingRevisionIds: readonly string[];
}

export interface CompiledPacketPayload {
  readonly schemaVersion: 1;
  readonly packetId: string;
  readonly coords: WorkspaceCoordinates;
  readonly snapshotRevision: number;
  readonly contiguousCursor: number;
  readonly recoveryRequired: boolean;
  readonly mandatory: readonly CompiledNoteSegment[];
  readonly history: readonly CompiledNoteSegment[];
  readonly pending: readonly {
    readonly eventId: string;
    readonly sequence: number;
    readonly intent: PendingIntent;
    readonly authority: EventAuthority;
    readonly text: string;
    readonly scopedClaimKey?: ScopedClaimKey | null;
    readonly baseRevisionId?: string | null;
    readonly turnId?: string | null;
  }[];
  readonly unresolvedObjections: readonly CompiledUnresolvedObjection[];
  readonly blockingConflicts: readonly ConflictRecord[];
  readonly coverageGaps: readonly CoverageGap[];
  readonly input: string;
}

export interface CompileReadSession {
  readonly view: ReadViewHandle;
  readonly capturedPendingTail: readonly PendingEventRecord[];
  readonly capturedAt: number;
}

export type CompileReadSessionResult =
  | { readonly ok: true; readonly session: CompileReadSession }
  | { readonly ok: false; readonly status: "denied" | "revoked" | "unavailable" | "unsupported"; readonly reason: string };

export type CompileResult =
  | {
      readonly status: "ready";
      readonly packetId: string;
      readonly snapshotRevision: number;
      readonly contiguousCursor: number;
      readonly recoveryRequired: boolean;
      readonly byteLength: number;
      readonly omittedCount: number;
      readonly omittedClaimKeys?: readonly string[];
      readonly maskedRevisionIds: readonly string[];
      readonly readStatus?: "delivered" | "limited" | "unavailable";
      readonly readRevisionId?: string | null;
      readonly readOutcomes?: readonly ExplicitReadOutcome[];
      readonly focusedDecisions: readonly { readonly scope: DurableScope; readonly claimKey: string; readonly revisionId: string }[];
      readonly body: string;
      readonly payload: CompiledPacketPayload;
      readonly tagCatalogue?: readonly TagCatalogueEntry[];
      readonly textPrefetch?: TextPrefetchCompileTelemetry;
    }
  | {
      readonly status: "mandatory_overflow";
      readonly packetId: string;
      readonly requiredBytes: number;
      readonly budgetBytes: number;
    }
  | {
      readonly status: "denied" | "revoked" | "unavailable" | "unsupported";
      readonly reason: string;
    };

export interface ListTagCatalogueRequest {
  readonly schemaVersion?: number;
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly grantId: string;
  readonly destination?: string;
  readonly requiredPurposes?: readonly GrantPurpose[];
  readonly allowedScopes?: readonly DurableScope[];
  readonly nowMs?: number;
}

export type ListTagCatalogueResult =
  | {
      readonly status: "ok";
      readonly snapshotRevision: number;
      readonly tagCatalogue: readonly TagCatalogueEntry[];
    }
  | {
      readonly status: "denied" | "revoked" | "unavailable" | "unsupported";
      readonly reason: string;
    };

export interface ReadConsolidationViewRequest {
  readonly schemaVersion?: number;
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly grantId: string;
  readonly destination?: string;
  readonly requiredPurposes?: readonly GrantPurpose[];
  readonly allowedScopes?: readonly DurableScope[];
  readonly clusterTags?: readonly string[];
  readonly includeTagCatalogue?: boolean;
  readonly includeVerificationData?: boolean;
  readonly excludeSourceRef?: string;
  readonly nowMs?: number;
}

export type ReadConsolidationViewResult =
  | {
      readonly status: "ok";
      readonly snapshotRevision: number;
      readonly dynamicBytes: number;
      readonly tagCatalogue: readonly TagCatalogueEntry[];
      readonly relatedNotes: readonly ConsolidationRelatedNote[];
      readonly visibleRevisionIds: ReadonlySet<string>;
      readonly visibleClaimKeys: ReadonlySet<string>;
      readonly targetRevisionsById: ReadonlyMap<string, NoteRevisionRecord>;
      readonly protectedFieldsByRevisionId: ReadonlyMap<string, readonly string[]>;
    }
  | {
      readonly status: "denied" | "revoked" | "unavailable" | "unsupported";
      readonly reason: string;
    };

export interface InspectRequest {
  readonly schemaVersion?: number;
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly grantId: string;
  readonly destination?: string;
  readonly requiredPurposes?: readonly GrantPurpose[];
  readonly revisionId: string;
  readonly level: RecallLevel;
  readonly allowedScopes?: readonly DurableScope[];
  readonly nowMs?: number;
}

export type InspectResult =
  | {
      readonly status: "ok";
      readonly revisionId: string;
      readonly scope: DurableScope;
      readonly claimKey: string;
      readonly validity: NoteValidity;
      readonly proofTier?: ProofTier;
      readonly demoted?: boolean;
      readonly historical?: boolean;
      readonly statusLabel?: "historical" | "current";
      readonly level: RecallLevel;
      readonly text: string;
      readonly exceptionText?: string | null;
      readonly applicability?: string;
      readonly provenance?: NoteRevisionRecord["provenance"];
      readonly evidence?: readonly EvidenceEdgeRecord[];
      readonly dependencyInvalidated: boolean;
      readonly invalidationReason: string | null;
      readonly requiresInspectionBeforeAction: boolean;
      readonly bodyRead: boolean;
    }
  | { readonly status: "denied" | "revoked" | "unavailable" | "unsupported"; readonly reason: string };

export interface ObserveWorkspaceRequest {
  readonly projectNamespace: string;
  readonly principal: string;
  readonly grantId: string;
  readonly observation: WorkspaceObservation;
  readonly nowMs?: number;
}

export type ObserveWorkspaceResult =
  | {
      readonly status: "ok";
      readonly action: WorkspaceTransitionAction;
      readonly coords: WorkspaceCoordinates;
      readonly parkedCoords: WorkspaceCoordinates | null;
      readonly workspaceAnchor: WorkspaceAnchor;
      readonly invalidatedRevisionIds: readonly string[];
      readonly preservedRevisionIds: readonly string[];
      readonly attributionGap: string | null;
      readonly reason: string;
    }
  | { readonly status: "denied" | "revoked"; readonly reason: string };

export interface SettleProposal {
  readonly commitId: string;
  readonly writerId: string;
  readonly dispositions: readonly EventDisposition[];
  readonly eventPayloadDigests: Readonly<Record<string, string>>;
  readonly newRevisions: readonly NoteRevisionRecord[];
  readonly newLifecycles: readonly RecallLifecycleRecord[];
  readonly newEvidenceEdges: readonly EvidenceEdgeRecord[];
  readonly workspaceAnchor?: WorkspaceAnchor | null;
  readonly localProbe?: LocalProbeRecord | null;
}

export interface SettleWithRetryRequest {
  readonly schemaVersion?: number;
  readonly coords: WorkspaceCoordinates;
  readonly principal: string;
  readonly grantId: string;
  readonly expectedGrantGeneration: number;
  readonly maxRetries?: number;
  readonly buildProposal: (stream: StreamEpochRecord, attempt: number) => SettleProposal | null;
  readonly nowMs?: number;
}

export type SettleWithRetryResult =
  | { readonly status: "published"; readonly receipt: CommitReceiptRecord; readonly snapshot: SnapshotRecord; readonly attempts: number }
  | { readonly status: "already_applied"; readonly receipt: CommitReceiptRecord; readonly attempts: number }
  | { readonly status: "noop"; readonly reason: string; readonly attempts: number }
  | {
      readonly status: "conflict";
      readonly reason:
        | Extract<SettlementCommitResult, { readonly status: "conflict" }>["reason"]
        | "retry_budget_exhausted";
      readonly attempts: number;
      readonly currentSnapshotRevision?: number;
      readonly currentCursor?: number;
      readonly conflict?: ConflictRecord;
    }
  | { readonly status: "revoked" | "denied" | "unsupported"; readonly reason: string; readonly attempts: number };

export interface EndTurnResult {
  readonly status: "ok" | "conflict";
  readonly reason?: string;
  readonly clearedExceptions: number;
  readonly clearedUnresolvedMarkers: number;
  readonly expiredEventIds: readonly string[];
}

const SCOPE_PRECEDENCE: Readonly<Record<DurableScope, number>> = {
  project: 3,
  personal: 2,
  team: 1,
};

const RECALL_LEVEL_RANK: Readonly<Record<RecallLevel, number>> = {
  cue: 0,
  summary: 1,
  detail: 2,
};

function defaultLevelFromExposure(exposure: RecallLifecycleRecord["exposure"]): RecallLevel | null {
  switch (exposure) {
    case "detail":
      return "detail";
    case "summary":
      return "summary";
    case "cue":
      return "cue";
    case "archived":
      return null;
  }
}

function capLevelByInjectionDefault(
  level: RecallLevel | null,
  cap: InjectionDefaultLevel | null,
): RecallLevel | null {
  if (level === null || cap === null) {
    return level;
  }
  return RECALL_LEVEL_RANK[level] > RECALL_LEVEL_RANK[cap] ? cap : level;
}

function validityBanner(validity: NoteValidity, trustTier?: TrustTier): string | null {
  switch (validity) {
    case "disputed":
      return "[DISPUTED]";
    case "proposed":
      return trustTier === "auto" ? "[AUTO / NOT USER-CONFIRMED]" : "[PROPOSED / UNVERIFIED]";
    case "superseded":
      return "[SUPERSEDED / HISTORICAL]";
    case "supported_in_context":
      return trustTier === "auto" ? "[AUTO / NOT USER-CONFIRMED]" : null;
  }
}

export function formatUtcDateYmd(ms: number): string | null {
  if (typeof ms !== "number" || !Number.isFinite(ms)) return null;
  const d = new Date(ms);
  const t = d.getTime();
  if (!Number.isFinite(t)) return null;
  const y = String(d.getUTCFullYear()).padStart(4, "0");
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

const HEX_UPPER = "0123456789ABCDEF";
const UTF8_FATAL_DECODER = new TextDecoder("utf-8", { fatal: true });

function needsHeaderFieldPercentEncoding(code: number): boolean {
  return (
    code <= 0x1f ||
    code === 0x25 || // %
    code === 0x2c || // ,
    code === 0x5b || // [
    code === 0x5d || // ]
    code === 0x7c || // |
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x2028 ||
    code === 0x2029
  );
}

export function encodeHeaderFieldValue(value: string): string {
  let firstSpecial = -1;
  for (let i = 0; i < value.length; i += 1) {
    if (needsHeaderFieldPercentEncoding(value.charCodeAt(i))) {
      firstSpecial = i;
      break;
    }
  }
  if (firstSpecial === -1) {
    return value;
  }
  let out = value.slice(0, firstSpecial);
  for (let i = firstSpecial; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!needsHeaderFieldPercentEncoding(code)) {
      out += value[i]!;
      continue;
    }
    if (code <= 0x7f) {
      out += `%${HEX_UPPER[(code >> 4) & 0xf]}${HEX_UPPER[code & 0xf]}`;
    } else {
      const bytes = Buffer.from(value[i]!, "utf8");
      for (let b = 0; b < bytes.length; b += 1) {
        const byte = bytes[b]!;
        out += `%${HEX_UPPER[(byte >> 4) & 0xf]}${HEX_UPPER[byte & 0xf]}`;
      }
    }
  }
  return out;
}

function parseHexDigit(code: number): number {
  if (code >= 0x30 && code <= 0x39) return code - 0x30;
  if (code >= 0x41 && code <= 0x46) return code - 0x41 + 10;
  if (code >= 0x61 && code <= 0x66) return code - 0x61 + 10;
  return -1;
}

export function decodeHeaderFieldValue(value: string): string | null {
  if (!value.includes("%")) {
    return value;
  }
  let out = "";
  let i = 0;
  while (i < value.length) {
    if (value.charCodeAt(i) !== 0x25) {
      let nextPct = value.indexOf("%", i);
      if (nextPct === -1) nextPct = value.length;
      out += value.slice(i, nextPct);
      i = nextPct;
      continue;
    }
    const bytes: number[] = [];
    while (i < value.length && value.charCodeAt(i) === 0x25) {
      if (i + 2 >= value.length) return null;
      const hi = parseHexDigit(value.charCodeAt(i + 1));
      const lo = parseHexDigit(value.charCodeAt(i + 2));
      if (hi < 0 || lo < 0) return null;
      bytes.push((hi << 4) | lo);
      i += 3;
    }
    try {
      out += UTF8_FATAL_DECODER.decode(Uint8Array.from(bytes));
    } catch {
      return null;
    }
  }
  return out;
}

function needsHeaderClaimRevisionRef(claimKey: string): boolean {
  if (claimKey.startsWith("rev:")) {
    return true;
  }
  for (let i = 0; i < claimKey.length; i += 1) {
    const code = claimKey.charCodeAt(i);
    if (
      code <= 0x1f ||
      code === 0x2c || // ,
      code === 0x5b || // [
      code === 0x5d || // ]
      code === 0x7c || // |
      (code >= 0x7f && code <= 0x9f) ||
      code === 0x2028 ||
      code === 0x2029
    ) {
      return true;
    }
  }
  return false;
}

export function formatHeaderClaimRef(claimKey: string, revisionId: string): string {
  return needsHeaderClaimRevisionRef(claimKey) ? `rev:${revisionId}` : claimKey;
}

export function formatCompiledNoteSegmentHeader(segment: CompiledNoteSegment): string {
  const statusTag = segment.dependencyInvalidated
    ? "stale_requires_inspection"
    : segment.validity === "disputed" || segment.validity === "proposed" || segment.unresolvedForTurn
      ? "conditional"
      : segment.requiresInspectionBeforeAction
        ? "stale_requires_inspection"
        : "current";
  const headerParts = [
    `status=${statusTag}`,
    `validity=${segment.validity}`,
    `level=${segment.level}`,
    `rev=${segment.revisionId}`,
    `scope=${encodeHeaderFieldValue(segment.scope)}`,
    `claim=${formatHeaderClaimRef(segment.claimKey, segment.revisionId)}`,
  ];
  if (segment.createdAt !== undefined) {
    const dateStr = formatUtcDateYmd(segment.createdAt);
    if (dateStr !== null) headerParts.push(`date=${dateStr}`);
  }
  if (segment.mandatory) headerParts.push("mandatory=true");
  if (segment.pinned) headerParts.push("pinned=true");
  if (segment.requiresInspectionBeforeAction) headerParts.push("requires_inspection=true");
  if (segment.invalidationReason) {
    headerParts.push(`invalidation=${encodeHeaderFieldValue(segment.invalidationReason)}`);
  }
  if (segment.sourceRef && segment.level === "detail") {
    headerParts.push(`evidence=${encodeHeaderFieldValue(segment.sourceRef)}`);
  }
  if (segment.disputedByEventIds && segment.disputedByEventIds.length > 0) {
    headerParts.push(
      `disputed_by=${segment.disputedByEventIds.map(encodeHeaderFieldValue).join(",")}`,
    );
  }
  if (segment.proofTier !== undefined) {
    headerParts.push(`proof=${segment.proofTier}`);
  }
  if (segment.variantOf) {
    headerParts.push(`variant_of=${segment.variantOf}`);
  }
  if (segment.conflictsWith && segment.conflictsWith.length > 0) {
    headerParts.push(`conflicts_with=${segment.conflictsWith.join(",")}`);
  }
  return `[${headerParts.join(" | ")}]`;
}

export const COMPACT_RECALL_DEFAULTS_LINE =
  "Defaults unless marked: status=current, validity=supported_in_context, level=summary, scope=project, proof=user_decided.";

export function compactRenderedNoteHeaderLine(firstLine: string): string {
  if (!firstLine.startsWith("[status=") || !firstLine.endsWith("]")) {
    return firstLine;
  }
  const inner = firstLine.slice(1, -1);
  const rawParts = inner.split(" | ");
  let claimVal: string | null = null;
  let revPart: string | null = null;
  let datePart: string | null = null;
  let hasProof = false;
  const extraParts: string[] = [];
  for (let i = 0; i < rawParts.length; i += 1) {
    const part = rawParts[i]!.trim();
    if (part.length === 0) continue;
    const eqIdx = part.indexOf("=");
    if (eqIdx <= 0) {
      extraParts.push(part);
      continue;
    }
    const key = part.slice(0, eqIdx);
    const val = part.slice(eqIdx + 1);
    if (key === "claim") {
      if (claimVal === null) claimVal = val;
    } else if (key === "rev") {
      if (revPart === null) revPart = part;
    } else if (key === "date") {
      if (datePart === null) datePart = part;
    } else if (key === "status" && val === "current") {
      continue;
    } else if (key === "validity" && val === "supported_in_context") {
      continue;
    } else if (key === "level" && val === "summary") {
      continue;
    } else if (key === "scope" && val === "project") {
      continue;
    } else if (key === "proof") {
      hasProof = true;
      if (val !== "user_decided") {
        extraParts.push(part);
      }
    } else {
      extraParts.push(part);
    }
  }
  if (!hasProof) {
    extraParts.push("proof=unrecorded");
  }
  const out: string[] = [];
  if (claimVal !== null) out.push(claimVal);
  if (revPart !== null) out.push(revPart);
  if (datePart !== null) out.push(datePart);
  for (let i = 0; i < extraParts.length; i += 1) {
    out.push(extraParts[i]!);
  }
  return out.length > 0 ? `[${out.join(" | ")}]` : firstLine;
}

export function formatCompactNoteSegmentHeader(segment: CompiledNoteSegment): string {
  return compactRenderedNoteHeaderLine(formatCompiledNoteSegmentHeader(segment));
}

interface SegmentRenderMeta {
  readonly createdAt?: number;
  readonly variantOf?: string;
  readonly conflictsWith?: readonly string[];
}

function renderFromProjection(
  proj: RevisionProjection,
  lc: RecallLifecycleRecord,
  disputedByEventIds: readonly string[],
  trust: RevisionTrustEvaluation | null,
  meta?: SegmentRenderMeta,
): CompiledNoteSegment {
  const unresolvedFields =
    disputedByEventIds.length > 0
      ? { unresolvedForTurn: true, disputedByEventIds }
      : {};
  const invalidationFields = lc.dependencyInvalidated
    ? { dependencyInvalidated: true, invalidationReason: lc.invalidationReason }
    : { dependencyInvalidated: false };

  const effectiveValidity: NoteValidity =
    trust && !trust.isLegacyRecord ? trust.effectiveValidity : proj.validity;
  const proofFields =
    trust && !trust.isLegacyRecord ? { proofTier: trust.proofTier } : {};
  const metaFields = {
    ...(meta?.createdAt !== undefined ? { createdAt: meta.createdAt } : {}),
    ...(meta?.variantOf ? { variantOf: meta.variantOf } : {}),
    ...(meta?.conflictsWith && meta.conflictsWith.length > 0
      ? { conflictsWith: meta.conflictsWith }
      : {}),
  };

  const banner = validityBanner(effectiveValidity, proj.trustTier);
  const requiresInspectionBeforeAction =
    proj.level === "cue" ||
    proj.trustTier === "auto" ||
    effectiveValidity !== "supported_in_context" ||
    lc.dependencyInvalidated ||
    disputedByEventIds.length > 0;

  if (proj.level === "cue") {
    const safeLabel = sanitizeLegacyWitnessLinesOnly(stripRawEntryMetaMarkers(proj.label));
    const labelText = banner ? `${banner} ${safeLabel}` : safeLabel;
    return {
      revisionId: proj.revisionId,
      scope: proj.scope,
      claimKey: proj.claimKey,
      kind: proj.kind,
      validity: effectiveValidity,
      ...proofFields,
      ...metaFields,
      level: "cue",
      text: labelText,
      mandatory: Boolean(lc.mandatory),
      pinned: Boolean(lc.pinned),
      requiresInspectionBeforeAction: true,
      ...invalidationFields,
      ...unresolvedFields,
    };
  }

  const safeSummary = sanitizeLegacyWitnessLinesOnly(stripRawEntryMetaMarkers(proj.summary ?? ""));
  const safeConditions = sanitizeLegacyWitnessLinesOnly(stripRawEntryMetaMarkers(proj.conditions ?? ""));
  const summaryLine = banner ? `${banner} ${safeSummary}` : safeSummary;
  const parts: string[] = [summaryLine];
  if (safeConditions.trim().length > 0) {
    parts.push(safeConditions);
  }
  if (
    typeof proj.applicability === "string" &&
    proj.applicability.trim().length > 0 &&
    proj.applicability.trim() !== (proj.conditions ?? "").trim()
  ) {
    const safeApp = sanitizeLegacyWitnessLinesOnly(stripRawEntryMetaMarkers(proj.applicability)).trim();
    if (safeApp.length > 0 && safeApp !== safeConditions.trim()) {
      parts.push(`Applicability: ${safeApp}`);
    }
  }
  if (proj.exceptionText) {
    const safeExc = sanitizeLegacyWitnessLinesOnly(stripRawEntryMetaMarkers(proj.exceptionText)).trim();
    if (safeExc.length > 0) {
      parts.push(`Exception: ${safeExc}`);
    }
  }
  if (proj.level === "detail") {
    if (proj.detail) {
      const visibleDetail = formatDetailForModel(proj.detail);
      const renderedDetailBody =
        trust && !trust.isLegacyRecord
          ? renderSanitizedBodyWithVerifiedWitness(visibleDetail, trust)
          : sanitizeLegacyWitnessLinesOnly(visibleDetail);
      if (renderedDetailBody.trim().length > 0) {
        parts.push(renderedDetailBody);
      }
    }
    if (proj.counterexample) {
      const safeCe = sanitizeLegacyWitnessLinesOnly(stripRawEntryMetaMarkers(proj.counterexample)).trim();
      if (safeCe.length > 0) {
        parts.push(`Counterexample: ${safeCe}`);
      }
    }
    if (proj.nextCheck) {
      const safeNc = sanitizeLegacyWitnessLinesOnly(stripRawEntryMetaMarkers(proj.nextCheck)).trim();
      if (safeNc.length > 0) {
        parts.push(`Next check: ${safeNc}`);
      }
    }
  }

  return {
    revisionId: proj.revisionId,
    scope: proj.scope,
    claimKey: proj.claimKey,
    kind: proj.kind,
    validity: effectiveValidity,
    ...proofFields,
    ...metaFields,
    level: proj.level,
    text: deduplicateAcrossBlocks(parts),
    ...(proj.exceptionText ? { exceptionText: proj.exceptionText } : {}),
    ...(proj.provenance ? { sourceRef: proj.provenance.sourceRef } : {}),
    mandatory: Boolean(lc.mandatory),
    pinned: Boolean(lc.pinned),
    requiresInspectionBeforeAction,
    ...invalidationFields,
    ...unresolvedFields,
  };
}

function estimateRenderedSegmentBytes(segment: CompiledNoteSegment, compactRender = false): number {
  const header = compactRender
    ? formatCompactNoteSegmentHeader(segment)
    : formatCompiledNoteSegmentHeader(segment);
  const headerBytes = Buffer.byteLength(header, "utf8");
  if (segment.text.trim().length === 0) {
    return headerBytes;
  }
  return headerBytes + 1 + Buffer.byteLength(segment.text, "utf8");
}

function tokenize(text: string): Set<string> {
  return new Set(
    text
      .toLowerCase()
      .split(/[^a-z0-9_\u4e00-\u9fff]+/u)
      .filter((tok) => tok.length >= 2),
  );
}

function matchesObjection(
  event: PendingEventRecord,
  entry: RevisionIndexEntry,
): boolean {
  if (event.candidateClaimKeys && event.candidateClaimKeys.length > 0) {
    return event.candidateClaimKeys.includes(entry.claimKey);
  }
  if (event.tags && event.tags.length > 0) {
    const revTags = new Set<string>();
    for (const rawTag of entry.tags) {
      const norm = normalizeTag(rawTag);
      if (norm !== null) revTags.add(norm);
    }
    if (
      event.tags.some((t) => {
        const norm = normalizeTag(t);
        return norm !== null && revTags.has(norm);
      })
    ) {
      return true;
    }
  }
  const eventTokens = tokenize(event.text);
  const revTokens = tokenize(`${entry.claimKey} ${entry.label} ${entry.tags.join(" ")}`);
  for (const tok of revTokens) {
    if (eventTokens.has(tok)) return true;
  }
  return false;
}

export function computeIngestPayloadDigest(input: {
  readonly eventId: string;
  readonly intent: PendingIntent;
  readonly authority: EventAuthority;
  readonly sourceKind: SourceKind;
  readonly text: string;
  readonly scopedClaimKey?: ScopedClaimKey | null;
  readonly baseRevisionId?: string | null;
  readonly turnId?: string | null;
  readonly replayLocator?: ReplayLocator | null;
  readonly artifactBinding?: ArtifactBinding | null;
}): string {
  return syncCanonicalSha256({
    eventId: input.eventId,
    intent: input.intent,
    authority: input.authority,
    sourceKind: input.sourceKind,
    text: input.text,
    scopedClaimKey: input.scopedClaimKey ?? null,
    baseRevisionId: input.baseRevisionId ?? null,
    turnId: input.turnId ?? null,
    replayLocator: input.replayLocator ?? null,
    artifactBinding: input.artifactBinding ?? null,
  });
}

function hasInstructionMaskingAuthority(
  authority: EventAuthority,
  sourceKind: SourceKind,
): boolean {
  return authority === "authorized_user" && sourceKind === "chat";
}

/**
 * Learning Scientist 1B-1 core state machine.
 */
export class ScientistKernel {
  readonly repository: ScientistRepository;
  readonly pendingBuffer: PendingBuffer;
  private readonly now: () => number;
  private readonly activeCoordsByProjectWorktree = new Map<string, WorkspaceCoordinates>();
  private readonly attributionGapByCoords = new Map<string, string>();

  constructor(options: ScientistKernelOptions) {
    this.repository = options.repository;
    this.pendingBuffer = options.pendingBuffer ?? new PendingBuffer(options.pendingOptions);
    this.now = options.now ?? (() => Date.now());
  }

  /**
   * Pure observational workspace transition (C10 / P1-9 / P1-R2-7).
   * Binds artifact dependency checks strictly to the observed `worktreeId`.
   */
  observeWorkspace(request: ObserveWorkspaceRequest): ObserveWorkspaceResult {
    const nowMs = request.nowMs ?? this.now();
    const grantCheck = this.repository.validateGrant({
      grantId: request.grantId,
      principal: request.principal,
      projectNamespace: request.projectNamespace,
      requiredPurpose: "compile",
      nowMs,
    });
    if (!grantCheck.ok) {
      return { status: grantCheck.status, reason: grantCheck.reason };
    }

    const pwKey = `${request.projectNamespace}\u0000${request.observation.worktreeId}`;
    const existingStreams = this.repository.listStreamEpochs(
      request.projectNamespace,
      request.observation.worktreeId,
    );

    let current: StreamEpochRecord | null = null;
    const trackedCoords = this.activeCoordsByProjectWorktree.get(pwKey);
    if (trackedCoords) {
      current = this.repository.getStreamEpoch(trackedCoords);
    }
    if (!current) {
      current = existingStreams.find((s) => s.status === "active") ?? null;
    }

    const plan = planWorkspaceTransition({
      projectNamespace: request.projectNamespace,
      current,
      existingStreams,
      observation: request.observation,
      grantStillValidForParked: () => {
        const live = this.repository.validateGrant({
          grantId: request.grantId,
          principal: request.principal,
          projectNamespace: request.projectNamespace,
          requiredPurpose: "compile",
          nowMs,
        });
        return live.ok;
      },
    });

    if (plan.parkedCoords) {
      this.repository.updateStreamEpochStatus(plan.parkedCoords, "parked", null, nowMs);
      this.pendingBuffer.park(plan.parkedCoords, nowMs);
    }

    this.repository.ensureStreamEpoch({
      coords: plan.targetCoords,
      workspaceAnchor: plan.workspaceAnchor,
      status: "active",
      nowMs,
    });
    this.repository.updateStreamEpochStatus(
      plan.targetCoords,
      "active",
      plan.workspaceAnchor,
      nowMs,
    );

    if (plan.action === "restored_parked_stream") {
      this.pendingBuffer.restore(plan.targetCoords, nowMs);
    }

    this.activeCoordsByProjectWorktree.set(pwKey, plan.targetCoords);

    const invalidated = new Set<string>();
    const preserved = new Set<string>();
    const hasContentObservation =
      Object.keys(plan.preservedContentHashes).length > 0 ||
      Object.keys(plan.dirtyArtifactHashes).length > 0;

    if (plan.invalidateArtifactVersions.length > 0) {
      for (const staleVersion of plan.invalidateArtifactVersions) {
        const res = this.repository.invalidateArtifactDependencies({
          projectNamespace: request.projectNamespace,
          worktreeId: request.observation.worktreeId,
          staleCommitOrVersion: staleVersion,
          reason: plan.reason,
          preservedContentHashes: plan.preservedContentHashes,
          dirtyArtifactHashes: plan.dirtyArtifactHashes,
          nowMs,
        });
        for (const id of res.invalidatedRevisionIds) invalidated.add(id);
        for (const id of res.preservedRevisionIds) preserved.add(id);
      }
    } else if (hasContentObservation) {
      const res = this.repository.invalidateArtifactDependencies({
        projectNamespace: request.projectNamespace,
        worktreeId: request.observation.worktreeId,
        staleCommitOrVersion: null,
        reason: plan.reason,
        preservedContentHashes: plan.preservedContentHashes,
        dirtyArtifactHashes: plan.dirtyArtifactHashes,
        nowMs,
      });
      for (const id of res.invalidatedRevisionIds) invalidated.add(id);
      for (const id of res.preservedRevisionIds) preserved.add(id);
    }

    const targetKey = coordinatesKey(plan.targetCoords);
    if (plan.attributionGap) {
      this.attributionGapByCoords.set(targetKey, plan.attributionGap);
    } else {
      this.attributionGapByCoords.delete(targetKey);
    }

    return {
      status: "ok",
      action: plan.action,
      coords: plan.targetCoords,
      parkedCoords: plan.parkedCoords,
      workspaceAnchor: plan.workspaceAnchor,
      invalidatedRevisionIds: [...invalidated],
      preservedRevisionIds: [...preserved],
      attributionGap: plan.attributionGap,
      reason: plan.reason,
    };
  }

  /**
   * Atomically claim event identity + unique sequence inside durable storage FIRST,
   * using exact projected sequence/generation for RAM preflight and rolling back any
   * uncommitted claim if concurrent rollover causes RAM backpressure (P1-1 / P1-R2-3).
   */
  ingest(request: IngestRequest): IngestResult {
    const schemaVersion = request.schemaVersion ?? PROTOCOL_SCHEMA_VERSION;
    if (schemaVersion !== PROTOCOL_SCHEMA_VERSION) {
      return { status: "unsupported", reason: "unsupported_schema_version" };
    }
    if (!validateCoordinates(request.coords)) {
      return { status: "denied", reason: "invalid_coordinates" };
    }

    if (
      (request.intent === "replace" || request.intent === "turn_exception") &&
      !hasInstructionMaskingAuthority(request.authority, request.sourceKind)
    ) {
      return {
        status: "denied",
        reason:
          request.authority === "quoted_data"
            ? "quoted_data_has_no_instruction_authority"
            : "artifact_cannot_exercise_replacement_authority",
      };
    }

    // P1-R3-7: Turn-scoped exceptions MUST bind to an explicit non-blank turnId so they expire cleanly at endTurn!
    if (request.intent === "turn_exception" && !isNonBlank(request.turnId)) {
      return { status: "denied", reason: "turn_exception_requires_turn_id" };
    }

    if (
      isArtifactSourceKind(request.sourceKind) &&
      (!request.artifactBinding ||
        !isNonBlank(request.artifactBinding.boundObjectId) ||
        !isNonBlank(request.artifactBinding.boundObjectVersion))
    ) {
      return { status: "denied", reason: "unversioned_artifact_claim" };
    }

    const ramLoadedAt = this.now();
    const nowMs = request.observedAt ?? ramLoadedAt;
    const payloadDigest = computeIngestPayloadDigest(request);

    const previewEvent: PendingEventRecord = {
      coords: request.coords,
      principal: request.principal,
      eventId: request.eventId,
      sequence: request.sequence ?? 0,
      intent: request.intent,
      authority: request.authority,
      grantId: request.grantId,
      grantGeneration: 1,
      sourceKind: request.sourceKind,
      observedAt: nowMs,
      payloadDigest,
      text: request.text,
      scopedClaimKey: request.scopedClaimKey ?? null,
      baseRevisionId: request.baseRevisionId ?? null,
      candidateClaimKeys: request.candidateClaimKeys ? [...request.candidateClaimKeys] : undefined,
      tags: request.tags ? [...request.tags] : undefined,
      turnId: request.turnId ?? null,
      replayLocator: request.replayLocator ?? null,
      artifactBinding: request.artifactBinding ?? null,
    };

    // P1-R3-2: Evaluate RAM backpressure atomically INSIDE claimIngestSequence's write lock
    // using the EXACT claimed sequence & grantGeneration BEFORE persisting any row!
    const claimed = this.repository.claimIngestSequence({
      coords: request.coords,
      principal: request.principal,
      grantId: request.grantId,
      eventId: request.eventId,
      requestedSequence: request.sequence,
      intent: request.intent,
      authority: request.authority,
      sourceKind: request.sourceKind,
      payloadDigest,
      scopedClaimKey: request.scopedClaimKey ?? null,
      baseRevisionId: request.baseRevisionId ?? null,
      replayLocator: request.replayLocator ?? null,
      boundObjectId: request.artifactBinding?.boundObjectId ?? null,
      nowMs,
      validateClaimed: ({ sequence, grantGeneration }) => {
        this.syncPendingSequences(request.coords);
        const pre = this.pendingBuffer.canAccept(
          { ...previewEvent, sequence, grantGeneration },
          ramLoadedAt,
        );
        if (pre.ok) return { ok: true };
        if (pre.status === "conflict") {
          return { ok: false, status: "conflict", reason: pre.reason };
        }
        return {
          ok: false,
          status: "backpressure_overflow",
          reason: pre.reason,
          currentBytes: pre.currentBytes,
          maxBytes: pre.maxBytes,
        };
      },
    });

    if (claimed.status === "already_committed") {
      this.syncPendingSequences(request.coords);
      return {
        status: "duplicate",
        alreadyCommitted: true,
        event: {
          ...previewEvent,
          sequence: claimed.sequence,
        },
      };
    }

    if (claimed.status === "backpressure_overflow") {
      return claimed;
    }

    if (claimed.status !== "claimed" && claimed.status !== "duplicate") {
      return claimed;
    }

    const finalEvent: PendingEventRecord = {
      ...previewEvent,
      sequence: claimed.sequence,
      grantGeneration: claimed.grantGeneration,
    };

    if (claimed.status === "duplicate") {
      const metas = this.repository.listIngestedMeta(request.coords);
      this.syncPendingSequences(request.coords, metas);
      const latestMeta = metas.find((m) => m.eventId === request.eventId);
      const existingRam = this.pendingBuffer
        .list(request.coords, ramLoadedAt)
        .find((e) => e.eventId === request.eventId);
      if (latestMeta?.state === "settled") {
        return {
          status: "duplicate",
          alreadyCommitted: true,
          event: { ...finalEvent, sequence: latestMeta.sequence },
        };
      }
      const effectiveFinalEvent =
        latestMeta && latestMeta.sequence !== finalEvent.sequence
          ? { ...finalEvent, sequence: latestMeta.sequence }
          : finalEvent;
      const isPending = latestMeta ? latestMeta.state === "pending" : claimed.state === "pending";
      if (isPending && !existingRam) {
        const reload = this.pendingBuffer.push(effectiveFinalEvent, ramLoadedAt);
        if (reload.status === "backpressure_overflow") {
          return reload;
        }
      }
      return {
        status: "duplicate",
        event: existingRam ?? effectiveFinalEvent,
      };
    }

    const pushed = this.pendingBuffer.push(finalEvent, ramLoadedAt);
    if (pushed.status === "backpressure_overflow") {
      // P1-R2-3: Roll back uncommitted durable claim so rejected ingest NEVER elevates disk watermark!
      this.repository.releaseUncommittedIngestClaim(
        request.coords,
        finalEvent.eventId,
        finalEvent.sequence,
      );
      return pushed;
    }
    if (pushed.status === "conflict") {
      this.repository.releaseUncommittedIngestClaim(
        request.coords,
        finalEvent.eventId,
        finalEvent.sequence,
      );
      return pushed;
    }
    if (pushed.status === "duplicate") {
      return { status: "duplicate", event: pushed.existing };
    }

    return {
      status: "accepted",
      event: finalEvent,
      compacted: pushed.compacted,
    };
  }

  replayRecoveredEvent(request: ReplayRecoveredEventRequest): ReplayRecoveredEventResult {
    const nowMs = request.nowMs ?? this.now();
    const grantCheck = this.repository.validateGrant({
      grantId: request.grantId,
      principal: request.principal,
      projectNamespace: request.coords.projectNamespace,
      requiredPurpose: "ingest",
      nowMs,
    });
    if (!grantCheck.ok) {
      return { status: grantCheck.status, reason: grantCheck.reason };
    }

    const metas = this.repository.listIngestedMeta(request.coords);
    const meta = metas.find((m) => m.eventId === request.eventId);
    if (!meta || meta.state !== "pending") {
      return { status: "unavailable", reason: "replay_event_not_pending" };
    }
    if (
      !meta.replayLocator ||
      meta.replayLocator.exactLocator !== request.replayLocator.exactLocator ||
      meta.replayLocator.sourceVersion !== request.replayLocator.sourceVersion
    ) {
      return { status: "conflict", reason: "replay_locator_mismatch" };
    }
    const boundPaths = [
      meta.boundObjectId,
      request.artifactBinding?.boundObjectId,
      !request.replayLocator.exactLocator.includes("://") ? request.replayLocator.exactLocator : null,
    ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
    if (!this.repository.isSourceGrantActive(meta.grantId, meta.grantGeneration, nowMs)) {
      return { status: "revoked", reason: "replay_source_grant_revoked" };
    }
    if (
      !this.repository.isSourceGrantActive(meta.grantId, meta.grantGeneration, nowMs, {
        destination: grantCheck.grant.destination,
        requiredPurposes: ["ingest"],
        sourceKind: meta.sourceKind,
        callerAllowedSourceKinds: grantCheck.grant.sourceBounds.allowedSourceKinds,
        callerAllowedPathPrefixes: grantCheck.grant.sourceBounds.allowedPathPrefixes,
        boundPaths,
      })
    ) {
      return { status: "denied", reason: "replay_source_out_of_bounds" };
    }

    const effectiveScopedClaimKey = meta.scopedClaimKey ?? request.scopedClaimKey ?? null;
    const effectiveBaseRevisionId = meta.baseRevisionId ?? request.baseRevisionId ?? null;

    const digest = computeIngestPayloadDigest({
      eventId: meta.eventId,
      intent: meta.intent,
      authority: meta.authority,
      sourceKind: meta.sourceKind,
      text: request.text,
      scopedClaimKey: effectiveScopedClaimKey,
      baseRevisionId: effectiveBaseRevisionId,
      turnId: request.turnId ?? null,
      replayLocator: request.replayLocator,
      artifactBinding: request.artifactBinding ?? null,
    });
    if (digest !== meta.payloadDigest) {
      return { status: "conflict", reason: "replay_payload_digest_mismatch" };
    }

    const recovered: PendingEventRecord = {
      coords: meta.coords,
      principal: request.principal,
      eventId: meta.eventId,
      sequence: meta.sequence,
      intent: meta.intent,
      authority: meta.authority,
      grantId: meta.grantId,
      grantGeneration: meta.grantGeneration,
      sourceKind: meta.sourceKind,
      observedAt: meta.observedAt,
      payloadDigest: meta.payloadDigest,
      text: request.text,
      scopedClaimKey: effectiveScopedClaimKey,
      baseRevisionId: effectiveBaseRevisionId,
      candidateClaimKeys: request.candidateClaimKeys ? [...request.candidateClaimKeys] : undefined,
      tags: request.tags ? [...request.tags] : undefined,
      turnId: request.turnId ?? null,
      replayLocator: meta.replayLocator,
      artifactBinding: request.artifactBinding ?? null,
    };

    this.syncPendingSequences(request.coords, metas);
    const push = this.pendingBuffer.push(recovered, nowMs);
    if (push.status === "backpressure_overflow") {
      return { status: "backpressure_overflow", reason: push.reason };
    }
    if (push.status === "conflict") {
      return { status: "conflict", reason: push.reason };
    }

    return {
      status: "replayed",
      event: push.status === "duplicate" ? push.existing : recovered,
    };
  }

  /**
   * Step 1 of snapshot-consistent compile (C02): acquires a lightweight pinned index view
   * and captures the matching pending tail at that exact snapshot boundary.
   */
  beginCompileReadView(request: CompileRequest): CompileReadSessionResult {
    const schemaVersion = request.schemaVersion ?? PROTOCOL_SCHEMA_VERSION;
    if (schemaVersion !== PROTOCOL_SCHEMA_VERSION) {
      return { ok: false, status: "unsupported", reason: "unsupported_schema_version" };
    }
    if (!validateCoordinates(request.coords)) {
      return { ok: false, status: "denied", reason: "invalid_coordinates" };
    }

    const nowMs = request.nowMs ?? this.now();
    for (const purpose of request.requiredPurposes ?? []) {
      const check = this.repository.validateGrant({
        grantId: request.grantId,
        principal: request.principal,
        projectNamespace: request.coords.projectNamespace,
        requiredPurpose: purpose,
        destination: request.destination,
        nowMs,
      });
      if (!check.ok) {
        return { ok: false, status: check.status, reason: check.reason };
      }
    }

    const acquired = this.repository.acquireReadView({
      coords: request.coords,
      principal: request.principal,
      grantId: request.grantId,
      requiredPurpose: "compile",
      requiredDeliveryPurposes: request.requiredPurposes,
      destination: request.destination,
      allowedScopes: request.allowedScopes,
      nowMs,
    });
    if (!acquired.ok) {
      return acquired;
    }

    const { view } = acquired;
    this.syncPendingSequences(request.coords, view.ingestedMeta);
    const capturedPendingTail = this.pendingBuffer.snapshotTail(
      request.coords,
      view.contiguousCursor,
      nowMs,
    );

    return {
      ok: true,
      session: {
        view,
        capturedPendingTail,
        capturedAt: nowMs,
      },
    };
  }

  /**
   * Step 2 of snapshot-consistent compile (C02 / P1-R2-4 / P1-R2-6 / Secondary-3):
   * - Revalidates session binding, caller grant/generation/purposes, AND per-source delivery intersection;
   * - Recomputes recovery gaps & pending recovery masks LIVE (never disclosing revoked replay locators or masks);
   * - Hydrates ONLY selected notes lazily at their rendered projection level;
   * - Supports explicit `read` (e.g. detail) on BOTH mandatory and optional notes!
   */
  finishCompileFromReadView(
    session: CompileReadSession,
    request: CompileRequest,
  ): CompileResult {
    if (!Number.isSafeInteger(request.budgetBytes) || request.budgetBytes < 0) {
      throw new RangeError("compile.budget_bytes");
    }

    const { view, capturedPendingTail } = session;

    if (
      request.principal !== view.principal ||
      request.grantId !== view.grantId ||
      coordinatesKey(request.coords) !== coordinatesKey(view.coords)
    ) {
      return { status: "denied", reason: "read_view_binding_mismatch" };
    }

    const nowMs = request.nowMs ?? this.now();
    const liveGrant = this.repository.validateGrant({
      grantId: request.grantId,
      principal: request.principal,
      projectNamespace: request.coords.projectNamespace,
      requiredPurpose: "compile",
      expectedGeneration: view.grantGeneration,
      destination: request.destination,
      nowMs,
    });
    if (!liveGrant.ok) {
      return { status: liveGrant.status, reason: liveGrant.reason };
    }
    for (const purpose of request.requiredPurposes ?? []) {
      const purposeCheck = this.repository.validateGrant({
        grantId: request.grantId,
        principal: request.principal,
        projectNamespace: request.coords.projectNamespace,
        requiredPurpose: purpose,
        expectedGeneration: view.grantGeneration,
        destination: request.destination,
        nowMs,
      });
      if (!purposeCheck.ok) {
        return { status: purposeCheck.status, reason: purposeCheck.reason };
      }
    }

    // Unified delivery permission intersection across caller grant AND source grant (P1-R2-4 & P1-R3-3):
    // applies identically to revisions, pending, recovery masks, replay locators, and conflicts!
    const deliveryContext: SourceGrantDeliveryContext = {
      destination: request.destination ?? liveGrant.grant.destination,
      requiredPurposes: Array.from(
        new Set<GrantPurpose>(["compile", ...(request.requiredPurposes ?? [])]),
      ),
      callerAllowedSourceKinds: liveGrant.grant.sourceBounds.allowedSourceKinds,
      callerAllowedPathPrefixes: liveGrant.grant.sourceBounds.allowedPathPrefixes,
    };

    const packetId = `pkt-${randomUUID()}`;

    // Revalidate pinned index entries against live source-grant delivery intersection, directory bounds,
    // erasure, AND per-worktree artifact applicability (P1-R3-3 / P1-R3-4)!
    const {
      liveLifecycles,
      coverageGaps,
      maskedRevisionIds,
      disputedByRevision,
      unresolvedObjections,
      activePending,
      visibleEntries,
    } = this.collectVisibleEntriesInSession(session, {
      coords: request.coords,
      turnId: request.turnId,
      deliveryContext,
      nowMs,
      recordTurnUnresolved: true,
    });

    // 3. C09 + P1-R2-4: Filter open conflicts against live delivery permissions & erasure.
    const requestTags = new Set<string>();
    for (const rawTag of request.tags) {
      const norm = normalizeTag(rawTag);
      if (norm !== null) {
        requestTags.add(norm);
      }
    }
    const requestClaimKeys = new Set(request.claimKeys ?? []);
    const requestReadRevisionIds = new Set<string>();
    const recordReadSelector = (rawKey: string): void => {
      if (rawKey.startsWith("rev:")) {
        const revId = rawKey.slice(4);
        if (revId.length > 0) requestReadRevisionIds.add(revId);
      } else {
        requestClaimKeys.add(rawKey);
      }
    };
    if (request.read) recordReadSelector(request.read.claimKey);
    if (request.reads) {
      for (const r of request.reads) recordReadSelector(r.claimKey);
    }
    const inputTokens = tokenize(request.input);

    const liveConflicts = view.openConflicts
      .map((conflict) => ({
        ...conflict,
        proposals: conflict.proposals.filter((prop) => {
          const propLc = this.repository.getLifecycle(prop.proposedRevision.revisionId);
          if (propLc && (propLc.retentionState === "erased" || propLc.retentionState === "revoked")) {
            return false;
          }
          return this.repository.isSourceGrantActive(
            prop.proposedRevision.grantId,
            prop.proposedRevision.grantGeneration,
            nowMs,
            { ...deliveryContext, sourceKind: prop.proposedRevision.provenance.sourceKind },
          );
        }),
      }))
      .filter((conflict) => conflict.proposals.length >= 2);

    const blockingConflicts = liveConflicts.filter((conflict) => {
      if (requestClaimKeys.has(conflict.claimKey)) return true;
      if (requestReadRevisionIds.has(conflict.baseRevisionId)) return true;
      for (const prop of conflict.proposals) {
        if (requestReadRevisionIds.has(prop.proposedRevision.revisionId)) return true;
        if (
          prop.proposedRevision.effectiveContent.tags.some((t) => {
            const norm = normalizeTag(t);
            return norm !== null && requestTags.has(norm);
          })
        ) {
          return true;
        }
      }
      if (inputTokens.has(conflict.claimKey.toLowerCase())) return true;
      return false;
    });

    // 4. Separate mandatory notes from optional candidate notes using structured scope (P1-R2-6).
    const activePrefetchScope = currentTextPrefetchScope();
    const textPrefetchCfg: TextPrefetchConfig | undefined =
      request.textPrefetch !== undefined ? request.textPrefetch : activePrefetchScope?.config;

    const explicitReads: ExplicitReadRequest[] = [];
    const explicitReadOrder = new Map<string, number>();
    const pushExplicitRead = (req: ExplicitReadRequest): void => {
      if (!explicitReadOrder.has(req.claimKey)) {
        explicitReadOrder.set(req.claimKey, explicitReads.length);
        explicitReads.push(req);
      }
    };
    if (request.read !== undefined) {
      pushExplicitRead(request.read);
    }
    if (request.reads !== undefined) {
      for (let i = 0; i < request.reads.length; i += 1) {
        pushExplicitRead(request.reads[i]!);
      }
    }
    interface MatchedExplicitRequest {
      readonly order: number;
      readonly level: RecallLevel;
    }
    const matchExplicitReads = (
      entry: RevisionIndexEntry,
    ): {
      readonly primaryOrder: number;
      readonly level: RecallLevel;
      readonly matches: readonly MatchedExplicitRequest[];
    } | null => {
      const matches: MatchedExplicitRequest[] = [];
      let bestLevel: RecallLevel | null = null;
      for (let order = 0; order < explicitReads.length; order += 1) {
        const req = explicitReads[order]!;
        if (req.scope !== undefined && req.scope !== entry.scope) continue;
        const matched = req.claimKey.startsWith("rev:")
          ? entry.revisionId === req.claimKey.slice(4)
          : entry.claimKey === req.claimKey;
        if (!matched) continue;
        matches.push({ order, level: req.level });
        if (bestLevel === null || RECALL_LEVEL_RANK[req.level] > RECALL_LEVEL_RANK[bestLevel]) {
          bestLevel = req.level;
        }
      }
      if (matches.length === 0 || bestLevel === null) return null;
      return { primaryOrder: matches[0]!.order, level: bestLevel, matches };
    };

    const mandatoryCandidates: {
      readonly entry: RevisionIndexEntry;
      readonly lc: RecallLifecycleRecord;
      readonly explicit: boolean;
      readonly explicitOrder: number;
      readonly explicitLevel: RecallLevel | null;
      readonly explicitMatches: readonly MatchedExplicitRequest[];
    }[] = [];
    const optionalCandidates: {
      readonly entry: RevisionIndexEntry;
      readonly lc: RecallLifecycleRecord;
      readonly explicit: boolean;
      readonly explicitOrder: number;
      readonly explicitLevel: RecallLevel | null;
      readonly explicitMatches: readonly MatchedExplicitRequest[];
      readonly disputed: boolean;
      readonly tagMatches: number;
      readonly textScore: number;
      readonly isTextOnly: boolean;
    }[] = [];
    const textPrefetchPool: {
      readonly entry: RevisionIndexEntry;
      readonly lc: RecallLifecycleRecord;
    }[] = [];
    const catalogueSources: RevisionIndexEntry[] = [];

    for (const entry of visibleEntries) {
      const lc = liveLifecycles.get(entry.revisionId)!;
      const disputed = (disputedByRevision.get(entry.revisionId)?.length ?? 0) > 0;
      const eligibleForTagPath = tagPathEligible(entry, lc, disputed);
      if (request.includeTagCatalogue === true && eligibleForTagPath) {
        catalogueSources.push(entry);
      }
      const matchedExplicit = matchExplicitReads(entry);
      const explicit = matchedExplicit !== null;
      const explicitOrder = matchedExplicit !== null ? matchedExplicit.primaryOrder : Number.POSITIVE_INFINITY;
      const explicitLevel = matchedExplicit !== null ? matchedExplicit.level : null;
      const explicitMatches = matchedExplicit !== null ? matchedExplicit.matches : [];
      let tagMatches = 0;
      if (requestTags.size > 0) {
        for (const rawTag of entry.tags) {
          const norm = normalizeTag(rawTag);
          if (norm !== null && requestTags.has(norm)) {
            tagMatches += 1;
          }
        }
      }
      const claimKeyMatched = requestClaimKeys.has(entry.claimKey);

      if (lc.mandatory) {
        // P1-R2-6 & P2-3: Language-agnostic structured mandatoryScope!
        // - "all_tasks" ALWAYS packs regardless of current prompt tags or prose language.
        // - "matching_tags_only" packs ONLY when tags/claimKey/explicit read match (NEVER widened by empty tags!).
        const mandatoryScope = lc.mandatoryScope ?? "all_tasks";
        if (
          mandatoryScope === "all_tasks" ||
          explicit ||
          (eligibleForTagPath && (tagMatches > 0 || claimKeyMatched))
        ) {
          mandatoryCandidates.push({
            entry,
            lc,
            explicit,
            explicitOrder,
            explicitLevel,
            explicitMatches,
          });
        }
        continue;
      }

      if (
        explicit ||
        (request.explicitOnly !== true &&
          eligibleForTagPath &&
          (disputed || tagMatches > 0 || claimKeyMatched || lc.pinned))
      ) {
        optionalCandidates.push({
          entry,
          lc,
          explicit,
          explicitOrder,
          explicitLevel,
          explicitMatches,
          disputed,
          tagMatches,
          textScore: 0,
          isTextOnly: false,
        });
      } else if (
        request.explicitOnly !== true &&
        textPrefetchCfg !== undefined &&
        eligibleForTagPath &&
        defaultLevelFromExposure(lc.exposure) !== null
      ) {
        textPrefetchPool.push({ entry, lc });
      }
    }

    const prefetchMaxNotes =
      textPrefetchCfg !== undefined && Number.isFinite(textPrefetchCfg.maxNotes)
        ? Math.max(0, Math.floor(textPrefetchCfg.maxNotes))
        : 0;
    const prefetchMaxBytes =
      textPrefetchCfg !== undefined && Number.isFinite(textPrefetchCfg.maxBytes)
        ? Math.max(0, Math.floor(textPrefetchCfg.maxBytes))
        : 0;
    const prefetchMinRelativeScore =
      textPrefetchCfg !== undefined && Number.isFinite(textPrefetchCfg.minRelativeScore)
        ? Math.max(0, textPrefetchCfg.minRelativeScore)
        : 0;

    let prefetchQueryTokenSet: Set<string> | null = null;
    if (textPrefetchCfg !== undefined) {
      const qToks = tokenizeForPrefetch(request.input);
      if (qToks.length > 0) {
        prefetchQueryTokenSet = new Set(qToks);
      }
      if (
        prefetchQueryTokenSet !== null &&
        prefetchMaxNotes > 0 &&
        prefetchMaxBytes > 0 &&
        textPrefetchPool.length > 0
      ) {
        // Only fetch summaries for notes whose exposure allows summary ("summary" | "detail").
        // Notes at "cue" exposure MUST be scored strictly on tags + label without reading summary.
        const summaryIdsForPrefetch: string[] = [];
        for (let i = 0; i < textPrefetchPool.length; i += 1) {
          const item = textPrefetchPool[i]!;
          if (item.lc.exposure === "summary" || item.lc.exposure === "detail") {
            summaryIdsForPrefetch.push(item.entry.revisionId);
          }
        }
        const summariesById =
          summaryIdsForPrefetch.length > 0
            ? this.repository.getRevisionSummaries(summaryIdsForPrefetch)
            : new Map<string, string>();
        const conditionsById =
          summaryIdsForPrefetch.length > 0 && this.repository.getRevisionConditions
            ? this.repository.getRevisionConditions(summaryIdsForPrefetch)
            : new Map<string, string>();

        const poolByClaimKey = new Map<
          string,
          { readonly entry: RevisionIndexEntry; readonly lc: RecallLifecycleRecord }
        >();
        const bm25Docs: Bm25Doc[] = [];
        for (let i = 0; i < textPrefetchPool.length; i += 1) {
          const item = textPrefetchPool[i]!;
          poolByClaimKey.set(item.entry.claimKey, item);
          const tagText = item.entry.tags.join(" ");
          let docText: string;
          if (item.lc.exposure === "cue") {
            docText = `${tagText} ${item.entry.label}`;
          } else {
            const summary = summariesById.get(item.entry.revisionId) ?? "";
            const labelPart =
              item.entry.label.length > 0 && !summary.includes(item.entry.label)
                ? item.entry.label
                : "";
            const appPart = item.entry.applicability ?? "";
            const rawCond = conditionsById.get(item.entry.revisionId) ?? "";
            const condPart =
              rawCond.trim().length > 0 && rawCond.trim() !== appPart.trim() ? rawCond : "";
            docText = `${tagText} ${labelPart} ${summary} ${appPart} ${condPart}`;
          }
          bm25Docs.push({ id: item.entry.claimKey, text: docText });
        }

        const ranked = rankNotesByBm25(request.input, bm25Docs);
        if (ranked.length > 0) {
          const topScore = ranked[0]!.score;
          const threshold = topScore * prefetchMinRelativeScore;
          let addedToCandidates = 0;
          for (let i = 0; i < ranked.length && addedToCandidates < prefetchMaxNotes; i += 1) {
            const hit = ranked[i]!;
            if (hit.score < threshold) {
              break;
            }
            const matched = poolByClaimKey.get(hit.id);
            if (!matched) continue;
            optionalCandidates.push({
              entry: matched.entry,
              lc: matched.lc,
              explicit: false,
              explicitOrder: Number.POSITIVE_INFINITY,
              explicitLevel: null,
              explicitMatches: [],
              disputed: false,
              tagMatches: 0,
              textScore: hit.score,
              isTextOnly: true,
            });
            addedToCandidates += 1;
          }
        }
      }
    }

    optionalCandidates.sort(
      (a, b) =>
        Number(b.explicit) - Number(a.explicit) ||
        (a.explicit && b.explicit ? a.explicitOrder - b.explicitOrder : 0) ||
        Number(b.disputed) - Number(a.disputed) ||
        Number(Boolean(b.lc.pinned)) - Number(Boolean(a.lc.pinned)) ||
        b.tagMatches - a.tagMatches ||
        b.textScore - a.textScore ||
        (a.entry.claimKey < b.entry.claimKey ? -1 : a.entry.claimKey > b.entry.claimKey ? 1 : 0),
    );

    const recoveryRequired = coverageGaps.some(
      (g) => g.kind === "pending_replay_recovery" || g.kind === "unrecoverable_crash_gap",
    );

    const levelCascade: readonly RecallLevel[] = ["detail", "summary", "cue"];
    const injectionDefaultCap = getInjectionDefaultLevel();
    const explicitOutcomes: {
      readonly claimKey: string;
      revisionId: string | null;
      status: "delivered" | "limited" | "unavailable";
    }[] = explicitReads.map((req) => ({
      claimKey: req.claimKey,
      revisionId: null,
      status: "unavailable",
    }));
    const recordExplicitOutcome = (
      order: number,
      status: "delivered" | "limited",
      revisionId: string | null,
    ): void => {
      const slot = explicitOutcomes[order];
      if (!slot) return;
      if (slot.status === "delivered") return;
      if (status === "delivered") {
        slot.status = "delivered";
        slot.revisionId = revisionId;
      } else if (slot.status === "unavailable") {
        slot.status = "limited";
        slot.revisionId = revisionId;
      } else if (slot.revisionId === null && revisionId !== null) {
        slot.revisionId = revisionId;
      }
    };

    // Lazy projection & Phase 1b trust cache per compile invocation.
    // Strictly separates metadata-only checks (cue/summary: zero body/full-evidence reads per N01)
    // from detail checks (where detail body is already authorized and loaded).
    const trustCache = new Map<string, RevisionTrustEvaluation | null>();
    const hydrate = (
      entry: RevisionIndexEntry,
      lc: RecallLifecycleRecord,
      level: RecallLevel,
      relationMeta?: { readonly variantOf?: string; readonly conflictsWith?: readonly string[] },
    ): CompiledNoteSegment | null => {
      const proj = this.repository.getRevisionProjection(entry.revisionId, level, nowMs, deliveryContext);
      if (!proj) return null;
      let trust: RevisionTrustEvaluation | null = null;
      const includeDetailBody = level === "detail";
      if (entry.hasEntryMeta || proj.hasEntryMeta || entry.trustTier === "auto" || proj.trustTier === "auto") {
        const cacheKey = `${entry.revisionId}\u0000${includeDetailBody ? "detail" : "meta"}`;
        if (trustCache.has(cacheKey)) {
          trust = trustCache.get(cacheKey) ?? null;
        } else {
          trust =
            this.repository.evaluateRevisionTrust?.(entry.revisionId, view.coords, nowMs, {
              includeDetailBody,
            }) ?? null;
          trustCache.set(cacheKey, trust);
        }
      }
      return renderFromProjection(proj, lc, disputedByRevision.get(entry.revisionId) ?? [], trust, {
        createdAt: entry.createdAt,
        ...(relationMeta?.variantOf ? { variantOf: relationMeta.variantOf } : {}),
        ...(relationMeta?.conflictsWith ? { conflictsWith: relationMeta.conflictsWith } : {}),
      });
    };

    // R1.3-2: One-tree link folding, ordering, and relation annotations at kernel packing time.
    const explicitOptionalByOrder = new Map<number, (typeof optionalCandidates)[number][]>();
    const rawNonExplicitOptional: (typeof optionalCandidates)[number][] = [];
    for (const candidate of optionalCandidates) {
      if (candidate.explicit) {
        const list = explicitOptionalByOrder.get(candidate.explicitOrder) ?? [];
        list.push(candidate);
        explicitOptionalByOrder.set(candidate.explicitOrder, list);
      } else {
        rawNonExplicitOptional.push(candidate);
      }
    }

    const orderedExplicitOptional: (typeof optionalCandidates)[number][] = [];
    for (let order = 0; order < explicitReads.length; order += 1) {
      const list = explicitOptionalByOrder.get(order);
      if (list) {
        for (const cand of list) orderedExplicitOptional.push(cand);
      }
    }

    interface TreeNodeInfo {
      readonly entry: RevisionIndexEntry;
      readonly lc: RecallLifecycleRecord;
      readonly mandatory: boolean;
      readonly explicit: boolean;
      readonly baseRank: number;
    }

    const allNodesByRevId = new Map<string, TreeNodeInfo>();
    let nextBaseRank = 0;
    for (const cand of mandatoryCandidates) {
      if (!allNodesByRevId.has(cand.entry.revisionId)) {
        allNodesByRevId.set(cand.entry.revisionId, {
          entry: cand.entry,
          lc: cand.lc,
          mandatory: true,
          explicit: cand.explicit,
          baseRank: nextBaseRank,
        });
        nextBaseRank += 1;
      }
    }
    for (const cand of orderedExplicitOptional) {
      if (!allNodesByRevId.has(cand.entry.revisionId)) {
        allNodesByRevId.set(cand.entry.revisionId, {
          entry: cand.entry,
          lc: cand.lc,
          mandatory: false,
          explicit: true,
          baseRank: nextBaseRank,
        });
        nextBaseRank += 1;
      }
    }
    for (const cand of rawNonExplicitOptional) {
      if (!allNodesByRevId.has(cand.entry.revisionId)) {
        allNodesByRevId.set(cand.entry.revisionId, {
          entry: cand.entry,
          lc: cand.lc,
          mandatory: false,
          explicit: false,
          baseRank: nextBaseRank,
        });
        nextBaseRank += 1;
      }
    }

    const allCandidateRevIds = [...allNodesByRevId.keys()];
    const supersededTargetOf = new Map<string, string>();
    if (allCandidateRevIds.length > 0 && this.repository.getSupersededTargetRevisionIds) {
      const queried = new Set<string>(allCandidateRevIds);
      let frontier = allCandidateRevIds;
      for (let depth = 0; depth < 32 && frontier.length > 0; depth += 1) {
        const found = this.repository.getSupersededTargetRevisionIds(frontier);
        const nextFrontier: string[] = [];
        for (const [revId, targetId] of found.entries()) {
          supersededTargetOf.set(revId, targetId);
          if (!queried.has(targetId)) {
            queried.add(targetId);
            nextFrontier.push(targetId);
          }
        }
        frontier = nextFrontier;
      }
    }

    const ownedSourceIdsByRevId = new Map<string, readonly string[]>();
    const allOwnedSourceIdSet = new Set<string>();
    for (const revId of allCandidateRevIds) {
      const chain: string[] = [];
      const visited = new Set<string>();
      let cursor: string | undefined = revId;
      for (let depth = 0; depth <= 32 && cursor !== undefined && !visited.has(cursor); depth += 1) {
        visited.add(cursor);
        chain.push(cursor);
        allOwnedSourceIdSet.add(cursor);
        cursor = supersededTargetOf.get(cursor);
      }
      ownedSourceIdsByRevId.set(revId, chain);
    }

    interface EffectiveNoteLink {
      readonly sourceRevId: string;
      readonly targetRevId: string;
      readonly kind: NoteLinkKind;
    }

    const effectiveLinks: EffectiveNoteLink[] = [];
    if (allOwnedSourceIdSet.size > 0) {
      const rawLinksBySource = this.repository.listLinksBySourceRevisions([...allOwnedSourceIdSet]);
      if (rawLinksBySource.size > 0) {
        const seenLinkKey = new Set<string>();
        for (const sourceRevId of allCandidateRevIds) {
          const ownedIds = ownedSourceIdsByRevId.get(sourceRevId) ?? [sourceRevId];
          for (const ownedId of ownedIds) {
            const links = rawLinksBySource.get(ownedId);
            if (!links) continue;
            for (const link of links) {
              const targetRevId = link.targetRevisionId;
              if (targetRevId === sourceRevId || !allNodesByRevId.has(targetRevId)) {
                continue;
              }
              const dedupKey = `${sourceRevId}\u0000${targetRevId}\u0000${link.kind}`;
              if (!seenLinkKey.has(dedupKey)) {
                seenLinkKey.add(dedupKey);
                effectiveLinks.push({ sourceRevId, targetRevId, kind: link.kind });
              }
            }
          }
        }
      }
    }

    const isConfirmedForLinks = (revId: string): boolean => {
      const node = allNodesByRevId.get(revId);
      if (!node) return false;
      if (node.lc.dependencyInvalidated) {
        return false;
      }
      if (node.entry.trustTier !== "confirmed" || node.entry.validity !== "supported_in_context") {
        return false;
      }
      if ((disputedByRevision.get(revId)?.length ?? 0) > 0) {
        return false;
      }
      if (node.entry.hasEntryMeta) {
        const cacheKey = `${revId}\u0000meta`;
        let trust: RevisionTrustEvaluation | null;
        if (trustCache.has(cacheKey)) {
          trust = trustCache.get(cacheKey) ?? null;
        } else {
          trust =
            this.repository.evaluateRevisionTrust?.(revId, view.coords, nowMs, {
              includeDetailBody: false,
            }) ?? null;
          trustCache.set(cacheKey, trust);
        }
        if (trust && !trust.isLegacyRecord && trust.effectiveValidity !== "supported_in_context") {
          return false;
        }
      }
      return true;
    };

    const foldedRevIds = new Set<string>();
    const directFoldTargets = new Map<string, string[]>();
    const foldedBySources = new Map<string, string[]>();
    const variantParentByRevId = new Map<string, string>();
    const fallbackVariantParentsByRevId = new Map<string, string[]>();
    const allConflictNeighborsByRevId = new Map<string, Set<string>>();
    const rawNonExplicitByRevId = new Map<string, (typeof optionalCandidates)[number]>();
    for (const cand of rawNonExplicitOptional) {
      rawNonExplicitByRevId.set(cand.entry.revisionId, cand);
    }
    let nonExplicitOptionalCandidates: (typeof optionalCandidates)[number][] = rawNonExplicitOptional;

    if (effectiveLinks.length > 0) {
      const confirmedCache = new Map<string, boolean>();
      const isConfirmed = (revId: string): boolean => {
        const cached = confirmedCache.get(revId);
        if (cached !== undefined) return cached;
        const val = isConfirmedForLinks(revId);
        confirmedCache.set(revId, val);
        return val;
      };

      const effectiveRank = new Map<string, number>();
      for (const [revId, node] of allNodesByRevId.entries()) {
        effectiveRank.set(revId, node.baseRank);
      }
      const compareNodes = (a: string, b: string): number => {
        const rankDiff = (effectiveRank.get(a) ?? 0) - (effectiveRank.get(b) ?? 0);
        if (rankDiff !== 0) return rankDiff;
        return (allNodesByRevId.get(a)?.baseRank ?? 0) - (allNodesByRevId.get(b)?.baseRank ?? 0);
      };

      // Step 1: Confirmed supersedes / merged_from folding (cycle-safe; never folds mandatory or explicit).
      const foldOut = new Map<string, string[]>();
      const foldOutSeen = new Map<string, Set<string>>();
      for (const link of effectiveLinks) {
        if (
          (link.kind === "supersedes" || link.kind === "merged_from") &&
          isConfirmed(link.sourceRevId)
        ) {
          let seenSet = foldOutSeen.get(link.sourceRevId);
          if (!seenSet) {
            seenSet = new Set<string>();
            foldOutSeen.set(link.sourceRevId, seenSet);
          }
          if (!seenSet.has(link.targetRevId)) {
            seenSet.add(link.targetRevId);
            const list = foldOut.get(link.sourceRevId) ?? [];
            list.push(link.targetRevId);
            foldOut.set(link.sourceRevId, list);
          }
        }
      }

      const inFoldCycle = new Set<string>();
      for (const startId of foldOut.keys()) {
        const queue: string[] = [...(foldOut.get(startId) ?? [])];
        const seen = new Set<string>();
        while (queue.length > 0) {
          const curr = queue.shift()!;
          if (curr === startId) {
            inFoldCycle.add(startId);
            break;
          }
          if (seen.has(curr)) continue;
          seen.add(curr);
          const nexts = foldOut.get(curr);
          if (nexts) {
            for (const nxt of nexts) {
              if (!seen.has(nxt)) queue.push(nxt);
            }
          }
        }
      }

      for (const [sourceRevId, targets] of foldOut.entries()) {
        for (const targetRevId of targets) {
          if (inFoldCycle.has(targetRevId)) continue;
          const targetNode = allNodesByRevId.get(targetRevId);
          if (!targetNode || targetNode.mandatory || targetNode.explicit) continue;
          foldedRevIds.add(targetRevId);
          const dTargets = directFoldTargets.get(sourceRevId) ?? [];
          dTargets.push(targetRevId);
          directFoldTargets.set(sourceRevId, dTargets);
          const fSources = foldedBySources.get(targetRevId) ?? [];
          fSources.push(sourceRevId);
          foldedBySources.set(targetRevId, fSources);
        }
      }

      // Inherit best rank upward along non-cycle fold edges (including multi-hop chains A -> B -> C).
      for (let pass = 0; pass < allCandidateRevIds.length; pass += 1) {
        let changed = false;
        for (const [sourceRevId, targets] of foldOut.entries()) {
          let curRank = effectiveRank.get(sourceRevId)!;
          for (const targetRevId of targets) {
            if (!foldedRevIds.has(targetRevId)) continue;
            const targetRank = effectiveRank.get(targetRevId)!;
            if (targetRank < curRank) {
              curRank = targetRank;
              effectiveRank.set(sourceRevId, curRank);
              changed = true;
            }
          }
        }
        if (!changed) break;
      }

      // Step 2: Confirmed derived_from rank inheritance (surviving pairs).
      const confirmedDerivedLinks = effectiveLinks.filter(
        (l) =>
          l.kind === "derived_from" &&
          !foldedRevIds.has(l.sourceRevId) &&
          !foldedRevIds.has(l.targetRevId) &&
          isConfirmed(l.sourceRevId),
      );
      for (let pass = 0; pass < allCandidateRevIds.length; pass += 1) {
        let changed = false;
        for (const l of confirmedDerivedLinks) {
          const srcRank = effectiveRank.get(l.sourceRevId)!;
          const tgtRank = effectiveRank.get(l.targetRevId)!;
          if (tgtRank < srcRank) {
            effectiveRank.set(l.sourceRevId, tgtRank);
            changed = true;
          }
        }
        if (!changed) break;
      }

      for (const targets of directFoldTargets.values()) {
        targets.sort(compareNodes);
      }

      // Step 3: Collect candidate variant attachments (confirmed derived_from + unconfirmed links).
      const candidateAttachments: { readonly parentRevId: string; readonly childRevId: string }[] = [];
      for (const l of confirmedDerivedLinks) {
        candidateAttachments.push({ parentRevId: l.sourceRevId, childRevId: l.targetRevId });
      }
      const unconfirmedTargetsBySource = new Map<string, Set<string>>();
      const fallbackVariantSets = new Map<string, Set<string>>();
      const addFallbackVariantParent = (childRevId: string, parentRevId: string): void => {
        if (childRevId === parentRevId) return;
        let set = fallbackVariantSets.get(childRevId);
        if (!set) {
          set = new Set<string>();
          fallbackVariantSets.set(childRevId, set);
        }
        set.add(parentRevId);
      };
      for (const l of effectiveLinks) {
        if (l.kind === "derived_from" && isConfirmed(l.sourceRevId)) {
          if (foldedRevIds.has(l.sourceRevId) || foldedRevIds.has(l.targetRevId)) {
            addFallbackVariantParent(l.targetRevId, l.sourceRevId);
          }
        } else if (
          (l.kind === "supersedes" || l.kind === "merged_from" || l.kind === "derived_from") &&
          !isConfirmed(l.sourceRevId)
        ) {
          if (!foldedRevIds.has(l.sourceRevId) && !foldedRevIds.has(l.targetRevId)) {
            const set = unconfirmedTargetsBySource.get(l.sourceRevId) ?? new Set<string>();
            set.add(l.targetRevId);
            unconfirmedTargetsBySource.set(l.sourceRevId, set);
          } else {
            addFallbackVariantParent(l.sourceRevId, l.targetRevId);
          }
        }
      }
      for (const [sourceRevId, targetSet] of unconfirmedTargetsBySource.entries()) {
        const sortedTargets = [...targetSet].sort(compareNodes);
        if (sortedTargets.length > 0) {
          candidateAttachments.push({ parentRevId: sortedTargets[0]!, childRevId: sourceRevId });
          for (let i = 1; i < sortedTargets.length; i += 1) {
            addFallbackVariantParent(sourceRevId, sortedTargets[i]!);
          }
        }
      }
      for (const [childRevId, parentSet] of fallbackVariantSets.entries()) {
        fallbackVariantParentsByRevId.set(childRevId, [...parentSet].sort(compareNodes));
      }

      const isMovable = (revId: string): boolean => {
        const node = allNodesByRevId.get(revId);
        return node !== undefined && !node.mandatory && !node.explicit;
      };
      const parentOf = new Map<string, string>();
      const movableVariantParentByRevId = new Map<string, string>();
      const wouldCreateTreeCycle = (parentRevId: string, childRevId: string): boolean => {
        let cursor: string | undefined = parentRevId;
        const seen = new Set<string>();
        while (cursor !== undefined && !seen.has(cursor)) {
          if (cursor === childRevId) return true;
          seen.add(cursor);
          cursor = parentOf.get(cursor);
        }
        return false;
      };
      const wouldCreateVariantCycle = (parentRevId: string, childRevId: string): boolean => {
        let cursor: string | undefined = parentRevId;
        const seen = new Set<string>();
        while (cursor !== undefined && !seen.has(cursor)) {
          if (cursor === childRevId) return true;
          seen.add(cursor);
          cursor = variantParentByRevId.get(cursor);
        }
        return false;
      };

      candidateAttachments.sort(
        (a, b) =>
          compareNodes(a.parentRevId, b.parentRevId) ||
          compareNodes(a.childRevId, b.childRevId),
      );
      for (const att of candidateAttachments) {
        if (variantParentByRevId.has(att.childRevId)) continue;
        if (wouldCreateVariantCycle(att.parentRevId, att.childRevId)) continue;
        if (isMovable(att.childRevId)) {
          if (wouldCreateTreeCycle(att.parentRevId, att.childRevId)) continue;
          variantParentByRevId.set(att.childRevId, att.parentRevId);
          movableVariantParentByRevId.set(att.childRevId, att.parentRevId);
          parentOf.set(att.childRevId, att.parentRevId);
        } else {
          variantParentByRevId.set(att.childRevId, att.parentRevId);
        }
      }

      // Step 4: conflicts_with adjacency pairs (surviving pairs for layout) and full undirected conflict set.
      const conflictPairs: { readonly firstRevId: string; readonly secondRevId: string }[] = [];
      const seenConflictPair = new Set<string>();
      for (const l of effectiveLinks) {
        if (l.kind === "conflicts_with") {
          let srcSet = allConflictNeighborsByRevId.get(l.sourceRevId);
          if (!srcSet) {
            srcSet = new Set<string>();
            allConflictNeighborsByRevId.set(l.sourceRevId, srcSet);
          }
          srcSet.add(l.targetRevId);
          let tgtSet = allConflictNeighborsByRevId.get(l.targetRevId);
          if (!tgtSet) {
            tgtSet = new Set<string>();
            allConflictNeighborsByRevId.set(l.targetRevId, tgtSet);
          }
          tgtSet.add(l.sourceRevId);

          if (!foldedRevIds.has(l.sourceRevId) && !foldedRevIds.has(l.targetRevId)) {
            const [firstRevId, secondRevId] =
              compareNodes(l.sourceRevId, l.targetRevId) <= 0
                ? [l.sourceRevId, l.targetRevId]
                : [l.targetRevId, l.sourceRevId];
            const pairKey = `${firstRevId}\u0000${secondRevId}`;
            if (!seenConflictPair.has(pairKey)) {
              seenConflictPair.add(pairKey);
              conflictPairs.push({ firstRevId, secondRevId });
            }
          }
        }
      }
      conflictPairs.sort(
        (a, b) =>
          compareNodes(a.firstRevId, b.firstRevId) ||
          compareNodes(a.secondRevId, b.secondRevId),
      );

      const conflictTreeParentByRevId = new Map<string, string>();
      for (const pair of conflictPairs) {
        if (!isMovable(pair.secondRevId)) continue;
        if (parentOf.has(pair.secondRevId)) continue;
        if (wouldCreateTreeCycle(pair.firstRevId, pair.secondRevId)) continue;
        conflictTreeParentByRevId.set(pair.secondRevId, pair.firstRevId);
        parentOf.set(pair.secondRevId, pair.firstRevId);
      }

      // Step 5: Build DFS pre-order for surviving non-explicit optional candidates.
      const nonExplicitByRevId = new Map<string, (typeof optionalCandidates)[number]>();
      for (const cand of rawNonExplicitOptional) {
        if (!foldedRevIds.has(cand.entry.revisionId)) {
          nonExplicitByRevId.set(cand.entry.revisionId, cand);
        }
      }

      const conflictChildrenOf = new Map<string, string[]>();
      const variantChildrenOf = new Map<string, string[]>();
      for (const [childRevId, pRevId] of conflictTreeParentByRevId.entries()) {
        const list = conflictChildrenOf.get(pRevId) ?? [];
        list.push(childRevId);
        conflictChildrenOf.set(pRevId, list);
      }
      for (const [childRevId, pRevId] of movableVariantParentByRevId.entries()) {
        const list = variantChildrenOf.get(pRevId) ?? [];
        list.push(childRevId);
        variantChildrenOf.set(pRevId, list);
      }
      for (const list of conflictChildrenOf.values()) list.sort(compareNodes);
      for (const list of variantChildrenOf.values()) list.sort(compareNodes);

      const emitted = new Set<string>();
      const orderedNonExplicit: (typeof optionalCandidates)[number][] = [];
      const emitSubtree = (revId: string): void => {
        if (emitted.has(revId)) return;
        emitted.add(revId);
        const cand = nonExplicitByRevId.get(revId);
        if (cand !== undefined) {
          orderedNonExplicit.push(cand);
        }
        const cChildren = conflictChildrenOf.get(revId);
        if (cChildren) {
          for (const ch of cChildren) emitSubtree(ch);
        }
        const vChildren = variantChildrenOf.get(revId);
        if (vChildren) {
          for (const ch of vChildren) emitSubtree(ch);
        }
      };

      // Emit children attached to mandatory or explicit anchors first, then root non-explicit trees.
      for (const cand of mandatoryCandidates) {
        const revId = cand.entry.revisionId;
        for (const ch of conflictChildrenOf.get(revId) ?? []) emitSubtree(ch);
        for (const ch of variantChildrenOf.get(revId) ?? []) emitSubtree(ch);
      }
      for (const cand of orderedExplicitOptional) {
        const revId = cand.entry.revisionId;
        for (const ch of conflictChildrenOf.get(revId) ?? []) emitSubtree(ch);
        for (const ch of variantChildrenOf.get(revId) ?? []) emitSubtree(ch);
      }

      const rootNonExplicitIds = [...nonExplicitByRevId.keys()]
        .filter((revId) => !parentOf.has(revId))
        .sort(compareNodes);
      for (const rootId of rootNonExplicitIds) {
        emitSubtree(rootId);
      }
      for (const revId of [...nonExplicitByRevId.keys()].sort(compareNodes)) {
        emitSubtree(revId);
      }
      nonExplicitOptionalCandidates = orderedNonExplicit;
    }

    const placedRevIds = new Set<string>();
    const placedOrder = new Map<string, number>();
    const placedVariantParentRevId = new Map<string, string>();
    let nextPlacedOrder = 0;
    const markPlaced = (revId: string): void => {
      if (!placedRevIds.has(revId)) {
        placedRevIds.add(revId);
        placedOrder.set(revId, nextPlacedOrder);
        nextPlacedOrder += 1;
      }
    };

    const resolveVariantParentRevId = (
      revId: string,
      activeVariantParents?: ReadonlyMap<string, string>,
    ): string | undefined => {
      const createsActiveCycle = (pRevId: string): boolean => {
        if (!activeVariantParents) return false;
        let cur: string | undefined = pRevId;
        const seen = new Set<string>();
        while (cur !== undefined && !seen.has(cur)) {
          if (cur === revId) return true;
          seen.add(cur);
          cur = activeVariantParents.get(cur);
        }
        return false;
      };
      const primary = variantParentByRevId.get(revId);
      if (primary !== undefined && placedRevIds.has(primary) && !createsActiveCycle(primary)) {
        return primary;
      }
      const fallbacks = fallbackVariantParentsByRevId.get(revId);
      if (fallbacks) {
        for (const pRevId of fallbacks) {
          if (placedRevIds.has(pRevId) && !createsActiveCycle(pRevId)) {
            return pRevId;
          }
        }
      }
      return undefined;
    };

    const relationMetaFor = (
      revId: string,
      options?: { readonly deferVariantOf?: boolean },
    ): {
      readonly variantOf?: string;
      readonly variantParentRevId?: string;
      readonly conflictsWith?: readonly string[];
    } => {
      let variantOf: string | undefined;
      let variantParentRevId: string | undefined;
      if (!options?.deferVariantOf) {
        const vpRevId = resolveVariantParentRevId(revId, placedVariantParentRevId);
        if (vpRevId !== undefined) {
          const claimKey = allNodesByRevId.get(vpRevId)?.entry.claimKey;
          if (claimKey) {
            variantOf = formatHeaderClaimRef(claimKey, vpRevId);
            variantParentRevId = vpRevId;
          }
        }
      }
      const neighborSet = allConflictNeighborsByRevId.get(revId);
      let conflictsWith: string[] | undefined;
      if (neighborSet && neighborSet.size > 0) {
        const earlierPlaced: { readonly order: number; readonly ref: string }[] = [];
        for (const partnerRevId of neighborSet) {
          const pOrder = placedOrder.get(partnerRevId);
          if (pOrder !== undefined) {
            const claimKey = allNodesByRevId.get(partnerRevId)?.entry.claimKey;
            if (claimKey) {
              earlierPlaced.push({
                order: pOrder,
                ref: formatHeaderClaimRef(claimKey, partnerRevId),
              });
            }
          }
        }
        if (earlierPlaced.length > 0) {
          earlierPlaced.sort((a, b) => a.order - b.order);
          conflictsWith = earlierPlaced.map((x) => x.ref);
        }
      }
      return {
        ...(variantOf ? { variantOf, variantParentRevId } : {}),
        ...(conflictsWith && conflictsWith.length > 0 ? { conflictsWith } : {}),
      };
    };

    const failedFoldSources = new Set<string>();
    const failedMandatoryFoldSources: string[] = [];
    const deferredFoldFallbackSources: string[] = [];

    // Hydrate mandatory notes at their baseline level first; if any are explicitly read (e.g. detail), upgrade them in request order under budget!
    const mandatorySegments: CompiledNoteSegment[] = [];
    const mandatoryExplicitByOrder = new Map<
      number,
      {
        index: number;
        entry: RevisionIndexEntry;
        lc: RecallLifecycleRecord;
        preferred: RecallLevel;
        explicitMatches: readonly MatchedExplicitRequest[];
      }[]
    >();

    for (const cand of mandatoryCandidates) {
      const baselineLevel =
        capLevelByInjectionDefault(defaultLevelFromExposure(cand.lc.exposure), injectionDefaultCap) ??
        capLevelByInjectionDefault("summary", injectionDefaultCap) ??
        "summary";
      const seg = hydrate(
        cand.entry,
        cand.lc,
        baselineLevel,
        relationMetaFor(cand.entry.revisionId, { deferVariantOf: true }),
      );
      if (!seg) {
        failedFoldSources.add(cand.entry.revisionId);
        failedMandatoryFoldSources.push(cand.entry.revisionId);
        continue;
      }
      markPlaced(seg.revisionId);
      if (cand.explicit && cand.explicitLevel !== null) {
        let needsUpgrade = false;
        for (const m of cand.explicitMatches) {
          if (RECALL_LEVEL_RANK[baselineLevel] >= RECALL_LEVEL_RANK[m.level]) {
            recordExplicitOutcome(m.order, "delivered", seg.revisionId);
          } else {
            recordExplicitOutcome(m.order, "limited", seg.revisionId);
            needsUpgrade = true;
          }
        }
        if (needsUpgrade) {
          const list = mandatoryExplicitByOrder.get(cand.explicitOrder) ?? [];
          list.push({
            index: mandatorySegments.length,
            entry: cand.entry,
            lc: cand.lc,
            preferred: cand.explicitLevel,
            explicitMatches: cand.explicitMatches,
          });
          mandatoryExplicitByOrder.set(cand.explicitOrder, list);
        }
      }
      mandatorySegments.push(seg);
    }

    // 5. Pack under strict UTF-8 byte budget (C06) with post-encoding byte accounting (R1.3.1-4).
    const historySegments: CompiledNoteSegment[] = [];
    const serializedPending = activePending.map((e) => ({
      eventId: e.eventId,
      sequence: e.sequence,
      intent: e.intent,
      authority: e.authority,
      text: e.text,
      ...(e.scopedClaimKey ? { scopedClaimKey: e.scopedClaimKey } : {}),
      ...(e.baseRevisionId ? { baseRevisionId: e.baseRevisionId } : {}),
      ...(e.turnId ? { turnId: e.turnId } : {}),
    }));

    const buildPayload = (): CompiledPacketPayload => ({
      schemaVersion: 1,
      packetId,
      coords: view.coords,
      snapshotRevision: view.snapshotRevision,
      contiguousCursor: view.contiguousCursor,
      recoveryRequired,
      mandatory: mandatorySegments,
      history: historySegments,
      pending: serializedPending,
      unresolvedObjections,
      blockingConflicts,
      coverageGaps,
      input: request.input,
    });

    const compactRender = request.compactRender === true;
    const hasPromptInput = request.input.trim().length > 0;
    const promptRenderedOverhead = hasPromptInput
      ? Buffer.byteLength(request.input, "utf8") + 1
      : 0;
    let nonNoteRenderedOverhead = 0;
    if (compactRender) {
      const nonNoteLines: string[] = [];
      if (recoveryRequired || coverageGaps.length > 0) {
        for (const gap of coverageGaps) {
          const seqSpan =
            gap.fromSeq !== undefined
              ? `${gap.fromSeq}${gap.toSeq !== undefined && gap.toSeq !== gap.fromSeq ? `..${gap.toSeq}` : ""}`
              : "unknown";
          nonNoteLines.push(
            `[recovery_gap | kind=${gap.kind} | seq=${seqSpan} | reason=${gap.reason}${gap.eventId ? ` | event=${gap.eventId}` : ""}]`,
          );
        }
      }
      for (const conflict of blockingConflicts) {
        const proposalIds = conflict.proposals.map((p) => p.proposedRevision.revisionId).join(",");
        nonNoteLines.push(
          `[blocking_conflict | id=${conflict.conflictId} | scope=${encodeHeaderFieldValue(conflict.scope)} | claim=${formatHeaderClaimRef(conflict.claimKey, conflict.baseRevisionId)} | base=${conflict.baseRevisionId} | proposals=${proposalIds}]`,
        );
      }
      for (const obj of unresolvedObjections) {
        nonNoteLines.push(
          `[unresolved_objection | event=${obj.eventId} | targets=${obj.matchingRevisionIds.join(",")}]\n${obj.text}`,
        );
      }
      for (const p of serializedPending) {
        if (p.intent === "observe" && !p.turnId) {
          nonNoteLines.push(p.text);
        } else {
          nonNoteLines.push(
            `[pending | intent=${p.intent} | seq=${p.sequence} | event=${p.eventId}${p.turnId ? ` | turn=${p.turnId}` : ""}]\n${p.text}`,
          );
        }
      }
      if (nonNoteLines.length > 0) {
        nonNoteRenderedOverhead = Buffer.byteLength(nonNoteLines.join("\n"), "utf8") + 1;
      }
    }

    let usedRenderedNoteBytes = 0;
    for (let i = 0; i < mandatorySegments.length; i += 1) {
      const segBytes = estimateRenderedSegmentBytes(mandatorySegments[i]!, compactRender);
      usedRenderedNoteBytes = i === 0 ? segBytes : usedRenderedNoteBytes + 1 + segBytes;
    }

    const encode = () => JSON.stringify(buildPayload());
    const mandatoryBody = encode();
    const mandatoryRenderedBytes =
      mandatorySegments.length > 0
        ? usedRenderedNoteBytes + nonNoteRenderedOverhead + promptRenderedOverhead
        : nonNoteRenderedOverhead > 0
          ? nonNoteRenderedOverhead - 1 + promptRenderedOverhead
          : hasPromptInput
            ? Buffer.byteLength(request.input, "utf8")
            : 0;
    const mandatoryBytes = compactRender
      ? mandatoryRenderedBytes
      : Math.max(Buffer.byteLength(mandatoryBody, "utf8"), mandatoryRenderedBytes);
    if (mandatoryBytes > request.budgetBytes) {
      return {
        status: "mandatory_overflow",
        packetId,
        requiredBytes: mandatoryBytes,
        budgetBytes: request.budgetBytes,
      };
    }

    const tagCatalogue =
      request.includeTagCatalogue === true ? buildTagCatalogue(catalogueSources) : undefined;
    const softOptionalCap =
      typeof request.softOptionalBudgetBytes === "number" &&
      Number.isFinite(request.softOptionalBudgetBytes)
        ? Math.max(0, Math.floor(request.softOptionalBudgetBytes))
        : null;
    let softTagTableReserve = 0;
    if (
      softOptionalCap !== null &&
      typeof request.softTagTableMaxBytes === "number" &&
      Number.isFinite(request.softTagTableMaxBytes) &&
      request.softTagTableMaxBytes > 0 &&
      tagCatalogue !== undefined &&
      tagCatalogue.length > 0
    ) {
      const renderedTable = renderTagCatalogueWithShown(
        tagCatalogue,
        Math.floor(request.softTagTableMaxBytes),
      );
      if (renderedTable.text.length > 0 && renderedTable.shownEntries.length > 0) {
        softTagTableReserve = Buffer.byteLength(renderedTable.text, "utf8") + 2;
      }
    }

    let omittedCount = 0;
    const omittedCandidateRefs: { readonly revId: string; readonly claimRef: string }[] = [];
    const seenOmittedRevIds = new Set<string>();
    let textPrefetchUsedBytes = 0;
    let textPrefetchAddedCount = 0;
    let textPrefetchStoppedByBudget = false;
    const textOnlyRevisionIds: string[] = [];
    const textOnlyClaimKeys: string[] = [];
    const placedTagMatchedCandidates: {
      readonly entry: RevisionIndexEntry;
      readonly lc: RecallLifecycleRecord;
    }[] = [];

    const allFoldReplacersFailed = (targetRevId: string): boolean => {
      const sources = foldedBySources.get(targetRevId);
      if (!sources || sources.length === 0) return false;
      for (let i = 0; i < sources.length; i += 1) {
        if (!failedFoldSources.has(sources[i]!)) {
          return false;
        }
      }
      return true;
    };

    const packOptionalCandidate = (
      candidate: (typeof optionalCandidates)[number],
      isFallback = false,
      deferFoldFallback = false,
    ): void => {
      const revId = candidate.entry.revisionId;
      if (placedRevIds.has(revId) || failedFoldSources.has(revId)) {
        return;
      }

      const blockedByTextPrefetchCap =
        candidate.isTextOnly &&
        ((!isFallback && textPrefetchStoppedByBudget) || textPrefetchAddedCount >= prefetchMaxNotes);

      const preferred: RecallLevel =
        candidate.explicit && candidate.explicitLevel !== null
          ? candidate.explicitLevel
          : (capLevelByInjectionDefault(defaultLevelFromExposure(candidate.lc.exposure), injectionDefaultCap) ?? "cue");
      if (candidate.explicit) {
        for (const m of candidate.explicitMatches) {
          recordExplicitOutcome(m.order, "limited", null);
        }
      }

      let placed = false;
      let hitTextPrefetchByteLimit = false;
      if (!blockedByTextPrefetchCap) {
        const candidateLevels: readonly RecallLevel[] = levelCascade.slice(
          levelCascade.indexOf(preferred),
        );
        const totalPlacedSoFar = mandatorySegments.length + historySegments.length;
        const effectiveSoftLimit =
          softOptionalCap === null
            ? null
            : totalPlacedSoFar === 0
              ? softOptionalCap
              : Math.max(0, softOptionalCap - softTagTableReserve);
        const relMeta = relationMetaFor(revId, { deferVariantOf: candidate.explicit });
        for (const level of candidateLevels) {
          const segment = hydrate(candidate.entry, candidate.lc, level, relMeta);
          if (!segment) continue;
          const segRenderedBytes = estimateRenderedSegmentBytes(segment, compactRender);
          const projectedRenderedBytes =
            totalPlacedSoFar === 0 ? segRenderedBytes : usedRenderedNoteBytes + 1 + segRenderedBytes;
          if (
            effectiveSoftLimit !== null &&
            projectedRenderedBytes + nonNoteRenderedOverhead > effectiveSoftLimit
          ) {
            continue;
          }
          if (
            projectedRenderedBytes + nonNoteRenderedOverhead + promptRenderedOverhead >
            request.budgetBytes
          ) {
            continue;
          }
          const segTextBytes = candidate.isTextOnly ? Buffer.byteLength(segment.text, "utf8") : 0;
          if (candidate.isTextOnly && textPrefetchUsedBytes + segTextBytes > prefetchMaxBytes) {
            if (level === "detail") {
              continue;
            }
            hitTextPrefetchByteLimit = true;
            break;
          }
          historySegments.push(segment);
          if (compactRender || Buffer.byteLength(encode(), "utf8") <= request.budgetBytes) {
            placed = true;
            markPlaced(segment.revisionId);
            if (relMeta.variantParentRevId !== undefined) {
              placedVariantParentRevId.set(segment.revisionId, relMeta.variantParentRevId);
            }
            usedRenderedNoteBytes = projectedRenderedBytes;
            if (candidate.explicit) {
              for (const m of candidate.explicitMatches) {
                recordExplicitOutcome(
                  m.order,
                  RECALL_LEVEL_RANK[level] >= RECALL_LEVEL_RANK[m.level] ? "delivered" : "limited",
                  segment.revisionId,
                );
              }
            }
            if (candidate.isTextOnly) {
              textPrefetchUsedBytes += segTextBytes;
              textPrefetchAddedCount += 1;
              textOnlyRevisionIds.push(segment.revisionId);
              textOnlyClaimKeys.push(segment.claimKey);
            } else if (textPrefetchCfg !== undefined && candidate.tagMatches > 0) {
              placedTagMatchedCandidates.push({ entry: candidate.entry, lc: candidate.lc });
            }
            break;
          }
          historySegments.pop();
        }
      }

      if (!placed) {
        omittedCount += 1;
        if (!seenOmittedRevIds.has(revId)) {
          seenOmittedRevIds.add(revId);
          omittedCandidateRefs.push({
            revId,
            claimRef: formatHeaderClaimRef(candidate.entry.claimKey, revId),
          });
        }
        failedFoldSources.add(revId);
        let fallbackPlacedTextOnly = false;
        if (deferFoldFallback) {
          deferredFoldFallbackSources.push(revId);
        } else {
          const targets = directFoldTargets.get(revId);
          if (targets && targets.length > 0) {
            for (let i = 0; i < targets.length; i += 1) {
              const targetRevId = targets[i]!;
              if (placedRevIds.has(targetRevId) || failedFoldSources.has(targetRevId)) {
                continue;
              }
              if (!allFoldReplacersFailed(targetRevId)) {
                continue;
              }
              const targetCand = rawNonExplicitByRevId.get(targetRevId);
              if (!targetCand) continue;
              const prevTextCount = textPrefetchAddedCount;
              packOptionalCandidate(targetCand, true);
              if (textPrefetchAddedCount > prevTextCount) {
                fallbackPlacedTextOnly = true;
              }
            }
          }
        }
        if (hitTextPrefetchByteLimit && !fallbackPlacedTextOnly) {
          textPrefetchStoppedByBudget = true;
        }
      }
    };

    // Secondary-3 & R1.2-1: Process all explicit reads (mandatory upgrades + optional reads) in unified request order!
    for (let order = 0; order < explicitReads.length; order += 1) {
      const mandatoryUpgrades = mandatoryExplicitByOrder.get(order);
      if (mandatoryUpgrades) {
        for (const upgrade of mandatoryUpgrades) {
          const original = mandatorySegments[upgrade.index]!;
          const origRank = levelCascade.indexOf(original.level);
          const prefRank = levelCascade.indexOf(upgrade.preferred);
          if (prefRank >= origRank) {
            for (const m of upgrade.explicitMatches) {
              if (RECALL_LEVEL_RANK[original.level] >= RECALL_LEVEL_RANK[m.level]) {
                recordExplicitOutcome(m.order, "delivered", original.revisionId);
              }
            }
            continue;
          }
          const upgradeRelMeta = {
            ...(original.variantOf ? { variantOf: original.variantOf } : {}),
            ...(original.conflictsWith && original.conflictsWith.length > 0
              ? { conflictsWith: original.conflictsWith }
              : {}),
          };
          for (const level of levelCascade.slice(prefRank, origRank)) {
            const candidateSeg = hydrate(upgrade.entry, upgrade.lc, level, upgradeRelMeta);
            if (!candidateSeg) continue;
            const projectedRenderedBytes =
              usedRenderedNoteBytes +
              estimateRenderedSegmentBytes(candidateSeg, compactRender) -
              estimateRenderedSegmentBytes(original, compactRender);
            if (
              projectedRenderedBytes + nonNoteRenderedOverhead + promptRenderedOverhead >
              request.budgetBytes
            ) {
              continue;
            }
            mandatorySegments[upgrade.index] = candidateSeg;
            if (compactRender || Buffer.byteLength(encode(), "utf8") <= request.budgetBytes) {
              usedRenderedNoteBytes = projectedRenderedBytes;
              for (const m of upgrade.explicitMatches) {
                if (RECALL_LEVEL_RANK[level] >= RECALL_LEVEL_RANK[m.level]) {
                  recordExplicitOutcome(m.order, "delivered", candidateSeg.revisionId);
                }
              }
              break;
            }
            mandatorySegments[upgrade.index] = original;
          }
        }
      }
      const optionalForOrder = explicitOptionalByOrder.get(order);
      if (optionalForOrder) {
        for (const candidate of optionalForOrder) {
          packOptionalCandidate(candidate, false, true);
        }
      }
    }

    for (const failedRevId of [...failedMandatoryFoldSources, ...deferredFoldFallbackSources]) {
      const targets = directFoldTargets.get(failedRevId);
      if (!targets) continue;
      for (const targetRevId of targets) {
        if (placedRevIds.has(targetRevId) || failedFoldSources.has(targetRevId)) continue;
        if (!allFoldReplacersFailed(targetRevId)) continue;
        const targetCand = rawNonExplicitByRevId.get(targetRevId);
        if (targetCand) packOptionalCandidate(targetCand, true);
      }
    }

    for (const candidate of nonExplicitOptionalCandidates) {
      packOptionalCandidate(candidate);
    }

    // R1.3.1-6: Attach variant_of to already-placed segments whose owner/parent note was delivered
    // (preserving explicit positions; omitting annotation if adding it would exceed budget).
    const tryAttachPostPackVariantOf = (
      segments: CompiledNoteSegment[],
      isMandatoryList: boolean,
    ): void => {
      for (let i = 0; i < segments.length; i += 1) {
        const seg = segments[i]!;
        if (seg.variantOf) continue;
        const vpRevId = resolveVariantParentRevId(seg.revisionId, placedVariantParentRevId);
        if (vpRevId === undefined) continue;
        const parentClaimKey = allNodesByRevId.get(vpRevId)?.entry.claimKey;
        if (!parentClaimKey) continue;
        const annotated: CompiledNoteSegment = {
          ...seg,
          variantOf: formatHeaderClaimRef(parentClaimKey, vpRevId),
        };
        const deltaRendered =
          estimateRenderedSegmentBytes(annotated, compactRender) -
          estimateRenderedSegmentBytes(seg, compactRender);
        const projectedRenderedBytes = usedRenderedNoteBytes + deltaRendered;
        if (
          projectedRenderedBytes + nonNoteRenderedOverhead + promptRenderedOverhead >
          request.budgetBytes
        ) {
          continue;
        }
        if (!isMandatoryList && softOptionalCap !== null) {
          const softLimit =
            mandatorySegments.length + historySegments.length <= 1
              ? softOptionalCap
              : Math.max(0, softOptionalCap - softTagTableReserve);
          if (projectedRenderedBytes + nonNoteRenderedOverhead > softLimit) {
            continue;
          }
        }
        segments[i] = annotated;
        if (compactRender || Buffer.byteLength(encode(), "utf8") <= request.budgetBytes) {
          usedRenderedNoteBytes = projectedRenderedBytes;
          placedVariantParentRevId.set(seg.revisionId, vpRevId);
        } else {
          segments[i] = seg;
        }
      }
    };
    tryAttachPostPackVariantOf(mandatorySegments, true);
    tryAttachPostPackVariantOf(historySegments, false);

    let textPrefetchTelemetry: TextPrefetchCompileTelemetry | undefined;
    if (textPrefetchCfg !== undefined) {
      const noteSources: Record<string, PrefetchNoteSource> = {};
      for (let i = 0; i < textOnlyClaimKeys.length; i += 1) {
        noteSources[textOnlyClaimKeys[i]!] = "text";
      }
      if (placedTagMatchedCandidates.length > 0) {
        const tagSummaryIds: string[] = [];
        if (prefetchQueryTokenSet !== null) {
          for (let i = 0; i < placedTagMatchedCandidates.length; i += 1) {
            const item = placedTagMatchedCandidates[i]!;
            if (item.lc.exposure === "summary" || item.lc.exposure === "detail") {
              tagSummaryIds.push(item.entry.revisionId);
            }
          }
        }
        const tagSummaries =
          tagSummaryIds.length > 0
            ? this.repository.getRevisionSummaries(tagSummaryIds)
            : new Map<string, string>();
        const tagConditions =
          tagSummaryIds.length > 0 && this.repository.getRevisionConditions
            ? this.repository.getRevisionConditions(tagSummaryIds)
            : new Map<string, string>();
        for (let i = 0; i < placedTagMatchedCandidates.length; i += 1) {
          const item = placedTagMatchedCandidates[i]!;
          let textMatched = false;
          if (prefetchQueryTokenSet !== null) {
            const tagText = item.entry.tags.join(" ");
            let docText: string;
            if (item.lc.exposure === "cue") {
              docText = `${tagText} ${item.entry.label}`;
            } else {
              const summary = tagSummaries.get(item.entry.revisionId) ?? "";
              const labelPart =
                item.entry.label.length > 0 && !summary.includes(item.entry.label)
                  ? item.entry.label
                  : "";
              const appPart = item.entry.applicability ?? "";
              const rawCond = tagConditions.get(item.entry.revisionId) ?? "";
              const condPart =
                rawCond.trim().length > 0 && rawCond.trim() !== appPart.trim() ? rawCond : "";
              docText = `${tagText} ${labelPart} ${summary} ${appPart} ${condPart}`;
            }
            const docTokens = tokenizeForPrefetch(docText);
            for (let t = 0; t < docTokens.length; t += 1) {
              if (prefetchQueryTokenSet.has(docTokens[t]!)) {
                textMatched = true;
                break;
              }
            }
          }
          noteSources[item.entry.claimKey] = textMatched ? "both" : "tag";
        }
      }
      textPrefetchTelemetry = {
        noteSources,
        textOnlyRevisionIds,
        textOnlyClaimKeys,
        textOnlyAddedCount: textPrefetchAddedCount,
        textOnlyAddedBytes: textPrefetchUsedBytes,
      };
      if (activePrefetchScope !== null) {
        activePrefetchScope.telemetry = textPrefetchTelemetry;
      }
    }

    const finalPayload = buildPayload();
    const finalBody = JSON.stringify(finalPayload);
    const focusedDecisions = [...mandatorySegments, ...historySegments].map((seg) => ({
      scope: seg.scope,
      claimKey: seg.claimKey,
      revisionId: seg.revisionId,
    }));

    const omittedClaimKeys: string[] = [];
    const seenOmittedClaimRefs = new Set<string>();
    for (let i = 0; i < omittedCandidateRefs.length; i += 1) {
      const item = omittedCandidateRefs[i]!;
      if (placedRevIds.has(item.revId) || seenOmittedClaimRefs.has(item.claimRef)) {
        continue;
      }
      seenOmittedClaimRefs.add(item.claimRef);
      omittedClaimKeys.push(item.claimRef);
    }

    return {
      status: "ready",
      packetId,
      snapshotRevision: view.snapshotRevision,
      contiguousCursor: view.contiguousCursor,
      recoveryRequired,
      byteLength: Buffer.byteLength(finalBody, "utf8"),
      omittedCount,
      ...(omittedClaimKeys.length > 0 ? { omittedClaimKeys } : {}),
      maskedRevisionIds: [...maskedRevisionIds],
      ...(request.read
        ? {
            readStatus: explicitOutcomes[0]!.status,
            readRevisionId: explicitOutcomes[0]!.revisionId,
          }
        : {}),
      ...(request.reads !== undefined
        ? {
            readOutcomes: explicitOutcomes.map((o) => ({
              claimKey: o.claimKey,
              revisionId: o.revisionId,
              status: o.status,
            })),
          }
        : {}),
      focusedDecisions,
      body: finalBody,
      payload: finalPayload,
      ...(tagCatalogue !== undefined ? { tagCatalogue } : {}),
      ...(textPrefetchTelemetry !== undefined ? { textPrefetch: textPrefetchTelemetry } : {}),
    };
  }

  private collectVisibleEntriesInSession(
    session: CompileReadSession,
    params: {
      readonly coords: WorkspaceCoordinates;
      readonly turnId?: string;
      readonly deliveryContext: SourceGrantDeliveryContext;
      readonly nowMs: number;
      readonly recordTurnUnresolved: boolean;
    },
  ): {
    readonly liveLifecycles: Map<string, RecallLifecycleRecord>;
    readonly coverageGaps: CoverageGap[];
    readonly maskedRevisionIds: Set<string>;
    readonly disputedByRevision: Map<string, string[]>;
    readonly unresolvedObjections: CompiledUnresolvedObjection[];
    readonly activePending: PendingEventRecord[];
    readonly visibleEntries: RevisionIndexEntry[];
  } {
    const { view, capturedPendingTail } = session;
    const { coords, turnId, deliveryContext, nowMs, recordTurnUnresolved } = params;

    const liveEntries: RevisionIndexEntry[] = [];
    const liveLifecycles = new Map<string, RecallLifecycleRecord>();
    for (const entry of view.revisionIndex) {
      const boundPaths = extractBoundPathsFromArtifactBindings(
        entry.artifactBindings,
        entry.sourceKind,
        entry.sourceRef,
      );
      if (
        !this.repository.isSourceGrantActive(entry.grantId, entry.grantGeneration, nowMs, {
          ...deliveryContext,
          sourceKind: entry.sourceKind,
          boundPaths,
        })
      ) {
        continue;
      }
      const currentLc = this.repository.getLifecycle(entry.revisionId);
      if (
        !currentLc ||
        currentLc.retentionState === "erased" ||
        currentLc.retentionState === "revoked"
      ) {
        continue;
      }
      const baseLc = view.lifecycles.get(entry.revisionId) ?? currentLc;
      const worktreeApp = evaluateWorktreeArtifactApplicability(
        coords,
        view.workspaceAnchor,
        baseLc.dependencyInvalidated,
        baseLc.invalidationReason,
        entry.artifactBindings,
      );
      liveEntries.push(entry);
      liveLifecycles.set(entry.revisionId, {
        ...baseLc,
        dependencyInvalidated: worktreeApp.dependencyInvalidated,
        invalidationReason: worktreeApp.invalidationReason,
      });
    }

    const effectiveEntries: RevisionIndexEntry[] = [];
    const byClaimKey = new Map<string, RevisionIndexEntry[]>();
    for (const entry of liveEntries) {
      const list = byClaimKey.get(entry.claimKey) ?? [];
      list.push(entry);
      byClaimKey.set(entry.claimKey, list);
    }

    for (const group of byClaimKey.values()) {
      const mandatoryOnes = group.filter((r) => liveLifecycles.get(r.revisionId)?.mandatory);
      const nonMandatory = group.filter((r) => !liveLifecycles.get(r.revisionId)?.mandatory);
      for (const m of mandatoryOnes) effectiveEntries.push(m);
      if (nonMandatory.length > 0) {
        nonMandatory.sort(
          (a, b) =>
            trustTierPrecedence(b.trustTier) - trustTierPrecedence(a.trustTier) ||
            SCOPE_PRECEDENCE[b.scope] - SCOPE_PRECEDENCE[a.scope] ||
            b.createdAt - a.createdAt,
        );
        effectiveEntries.push(nonMandatory[0]!);
      }
    }

    const livePendingTail = capturedPendingTail.filter((event) => {
      const boundPaths = [
        event.artifactBinding?.boundObjectId,
        event.replayLocator?.exactLocator && !event.replayLocator.exactLocator.includes("://")
          ? event.replayLocator.exactLocator
          : null,
      ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
      return this.repository.isSourceGrantActive(event.grantId, event.grantGeneration, nowMs, {
        ...deliveryContext,
        sourceKind: event.sourceKind,
        boundPaths,
      });
    });
    const { coverageGaps, pendingRecoveryMasks } = this.analyzeCoverageAndRecovery(
      view,
      livePendingTail,
      nowMs,
      deliveryContext,
    );

    const maskedRevisionIds = new Set<string>();
    const disputedByRevision = new Map<string, string[]>();
    const unresolvedObjections: CompiledUnresolvedObjection[] = [];
    const activePending: PendingEventRecord[] = [];

    for (const mask of pendingRecoveryMasks) {
      const targetScopeKey = scopedClaimKeyString(mask.scopedClaimKey);
      for (const entry of effectiveEntries) {
        const lc = liveLifecycles.get(entry.revisionId);
        if (lc?.mandatory) continue;
        const revScopeKey = scopedClaimKeyString({ scope: entry.scope, claimKey: entry.claimKey });
        if (revScopeKey === targetScopeKey && entry.revisionId === mask.baseRevisionId) {
          maskedRevisionIds.add(entry.revisionId);
        }
      }
    }

    for (const event of livePendingTail) {
      if (
        event.intent === "turn_exception" &&
        (!event.turnId || !turnId || event.turnId !== turnId)
      ) {
        continue;
      }
      if (
        event.intent === "objection" &&
        event.turnId &&
        turnId &&
        event.turnId !== turnId
      ) {
        continue;
      }

      activePending.push(event);

      if (event.intent === "replace") {
        if (
          hasInstructionMaskingAuthority(event.authority, event.sourceKind) &&
          event.scopedClaimKey &&
          event.baseRevisionId
        ) {
          const targetScopeKey = scopedClaimKeyString(event.scopedClaimKey);
          for (const entry of effectiveEntries) {
            const lc = liveLifecycles.get(entry.revisionId);
            if (lc?.mandatory) continue;
            const revScopeKey = scopedClaimKeyString({ scope: entry.scope, claimKey: entry.claimKey });
            if (revScopeKey === targetScopeKey && entry.revisionId === event.baseRevisionId) {
              maskedRevisionIds.add(entry.revisionId);
            }
          }
        }
        continue;
      }

      if (event.intent === "turn_exception") {
        if (
          hasInstructionMaskingAuthority(event.authority, event.sourceKind) &&
          event.turnId &&
          turnId &&
          event.turnId === turnId &&
          event.scopedClaimKey
        ) {
          const targetScopeKey = scopedClaimKeyString(event.scopedClaimKey);
          for (const entry of effectiveEntries) {
            const lc = liveLifecycles.get(entry.revisionId);
            if (lc?.mandatory) continue;
            const revScopeKey = scopedClaimKeyString({ scope: entry.scope, claimKey: entry.claimKey });
            if (revScopeKey === targetScopeKey) {
              maskedRevisionIds.add(entry.revisionId);
            }
          }
        }
        continue;
      }

      if (event.intent === "objection" && event.authority !== "quoted_data") {
        const matches = effectiveEntries
          .filter((entry) => !maskedRevisionIds.has(entry.revisionId) && matchesObjection(event, entry))
          .map((entry) => entry.revisionId);
        if (matches.length > 0) {
          for (const revId of matches) {
            const list = disputedByRevision.get(revId) ?? [];
            list.push(event.eventId);
            disputedByRevision.set(revId, list);
          }
          unresolvedObjections.push({
            eventId: event.eventId,
            text: event.text,
            matchingRevisionIds: matches,
          });
          if (recordTurnUnresolved && turnId) {
            this.pendingBuffer.recordTurnUnresolved(coords, {
              turnId,
              eventId: event.eventId,
              objectionText: event.text,
              candidateRevisionIds: matches,
              createdAt: nowMs,
            });
          }
        }
      }
    }

    const visibleEntries = effectiveEntries.filter(
      (entry) => !maskedRevisionIds.has(entry.revisionId),
    );
    return {
      liveLifecycles,
      coverageGaps,
      maskedRevisionIds,
      disputedByRevision,
      unresolvedObjections,
      activePending,
      visibleEntries,
    };
  }

  releaseCompileReadView(session: CompileReadSession): void {
    this.repository.releaseReadView(session.view.pinId);
  }

  compile(request: CompileRequest): CompileResult {
    const acquired = this.beginCompileReadView(request);
    if (!acquired.ok) {
      return { status: acquired.status, reason: acquired.reason };
    }
    try {
      return this.finishCompileFromReadView(acquired.session, request);
    } finally {
      this.releaseCompileReadView(acquired.session);
    }
  }

  listTagCatalogue(request: ListTagCatalogueRequest): ListTagCatalogueResult {
    const acquired = this.beginCompileReadView({
      ...request,
      input: "",
      tags: [],
      budgetBytes: 0,
    });
    if (!acquired.ok) {
      return { status: acquired.status, reason: acquired.reason };
    }
    try {
      const { view } = acquired.session;
      const nowMs = request.nowMs ?? this.now();
      const liveGrant = this.repository.validateGrant({
        grantId: request.grantId,
        principal: request.principal,
        projectNamespace: request.coords.projectNamespace,
        requiredPurpose: "compile",
        expectedGeneration: view.grantGeneration,
        destination: request.destination,
        nowMs,
      });
      if (!liveGrant.ok) {
        return { status: liveGrant.status, reason: liveGrant.reason };
      }
      for (const purpose of request.requiredPurposes ?? []) {
        const purposeCheck = this.repository.validateGrant({
          grantId: request.grantId,
          principal: request.principal,
          projectNamespace: request.coords.projectNamespace,
          requiredPurpose: purpose,
          expectedGeneration: view.grantGeneration,
          destination: request.destination,
          nowMs,
        });
        if (!purposeCheck.ok) {
          return { status: purposeCheck.status, reason: purposeCheck.reason };
        }
      }
      const deliveryContext: SourceGrantDeliveryContext = {
        destination: request.destination ?? liveGrant.grant.destination,
        requiredPurposes: Array.from(
          new Set<GrantPurpose>(["compile", ...(request.requiredPurposes ?? [])]),
        ),
        callerAllowedSourceKinds: liveGrant.grant.sourceBounds.allowedSourceKinds,
        callerAllowedPathPrefixes: liveGrant.grant.sourceBounds.allowedPathPrefixes,
      };
      const { liveLifecycles, disputedByRevision, visibleEntries } =
        this.collectVisibleEntriesInSession(acquired.session, {
          coords: request.coords,
          deliveryContext,
          nowMs,
          recordTurnUnresolved: false,
        });
      const eligible = visibleEntries.filter((entry) => {
        const lc = liveLifecycles.get(entry.revisionId)!;
        const disputed = (disputedByRevision.get(entry.revisionId)?.length ?? 0) > 0;
        return tagPathEligible(entry, lc, disputed);
      });
      return {
        status: "ok",
        snapshotRevision: view.snapshotRevision,
        tagCatalogue: buildTagCatalogue(eligible),
      };
    } finally {
      this.releaseCompileReadView(acquired.session);
    }
  }

  /**
   * Single-read-view consolidation reader (r11 N3 §2.5, §4, §7):
   * Reads tagCatalogue, relatedNotes (with protectedFields), dynamicBytes, and verification sets
   * from ONE snapshot-pinned read view using the shared visibility and eligibility predicates.
   */
  readConsolidationView(request: ReadConsolidationViewRequest): ReadConsolidationViewResult {
    const schemaVersion = request.schemaVersion ?? PROTOCOL_SCHEMA_VERSION;
    if (schemaVersion !== PROTOCOL_SCHEMA_VERSION) {
      return { status: "unsupported", reason: "unsupported_schema_version" };
    }
    if (!validateCoordinates(request.coords)) {
      return { status: "denied", reason: "invalid_coordinates" };
    }
    const nowMs = request.nowMs ?? this.now();
    for (const purpose of request.requiredPurposes ?? []) {
      const check = this.repository.validateGrant({
        grantId: request.grantId,
        principal: request.principal,
        projectNamespace: request.coords.projectNamespace,
        requiredPurpose: purpose,
        destination: request.destination,
        nowMs,
      });
      if (!check.ok) {
        return { status: check.status, reason: check.reason };
      }
    }

    const acquired = this.repository.acquireReadView({
      coords: request.coords,
      principal: request.principal,
      grantId: request.grantId,
      requiredPurpose: "compile",
      requiredDeliveryPurposes: request.requiredPurposes,
      destination: request.destination,
      allowedScopes: request.allowedScopes,
      excludeSourceRef: request.excludeSourceRef,
      nowMs,
    });
    if (!acquired.ok) {
      return { status: acquired.status, reason: acquired.reason };
    }

    const { view } = acquired;
    this.syncPendingSequences(request.coords, view.ingestedMeta);
    const capturedPendingTail = this.pendingBuffer.snapshotTail(
      request.coords,
      view.contiguousCursor,
      nowMs,
    );
    const session: CompileReadSession = {
      view,
      capturedPendingTail,
      capturedAt: nowMs,
    };

    try {
      const liveGrant = this.repository.validateGrant({
        grantId: request.grantId,
        principal: request.principal,
        projectNamespace: request.coords.projectNamespace,
        requiredPurpose: "compile",
        expectedGeneration: view.grantGeneration,
        destination: request.destination,
        nowMs,
      });
      if (!liveGrant.ok) {
        return { status: liveGrant.status, reason: liveGrant.reason };
      }
      for (const purpose of request.requiredPurposes ?? []) {
        const purposeCheck = this.repository.validateGrant({
          grantId: request.grantId,
          principal: request.principal,
          projectNamespace: request.coords.projectNamespace,
          requiredPurpose: purpose,
          expectedGeneration: view.grantGeneration,
          destination: request.destination,
          nowMs,
        });
        if (!purposeCheck.ok) {
          return { status: purposeCheck.status, reason: purposeCheck.reason };
        }
      }

      const deliveryContext: SourceGrantDeliveryContext = {
        destination: request.destination ?? liveGrant.grant.destination,
        requiredPurposes: Array.from(
          new Set<GrantPurpose>(["compile", ...(request.requiredPurposes ?? [])]),
        ),
        callerAllowedSourceKinds: liveGrant.grant.sourceBounds.allowedSourceKinds,
        callerAllowedPathPrefixes: liveGrant.grant.sourceBounds.allowedPathPrefixes,
      };

      const { liveLifecycles, disputedByRevision, visibleEntries } =
        this.collectVisibleEntriesInSession(session, {
          coords: request.coords,
          deliveryContext,
          nowMs,
          recordTurnUnresolved: false,
        });

      const includeCatalogue = request.includeTagCatalogue !== false;
      const catalogueSources: RevisionIndexEntry[] = [];
      const dynamicEntries: RevisionIndexEntry[] = [];
      const relatedEligible: RevisionIndexEntry[] = [];
      const visibleRevisionIds = new Set<string>();
      const visibleClaimKeys = new Set<string>();

      for (const entry of visibleEntries) {
        visibleRevisionIds.add(entry.revisionId);
        visibleClaimKeys.add(entry.claimKey);
        const lc = liveLifecycles.get(entry.revisionId)!;
        const disputed = (disputedByRevision.get(entry.revisionId)?.length ?? 0) > 0;
        if (includeCatalogue && tagPathEligible(entry, lc, disputed)) {
          catalogueSources.push(entry);
        }

        // §4 & §7 qualification: visible, non-mandatory, non-archived, non-disputed, non-superseded,
        // and either (confirmed|auto + supported_in_context) or open proposal (proposal + proposed).
        const qualifiesForConsolidation =
          !lc.mandatory &&
          lc.exposure !== "archived" &&
          !disputed &&
          entry.validity !== "disputed" &&
          entry.validity !== "superseded" &&
          (((entry.trustTier === "confirmed" || entry.trustTier === "auto") &&
            entry.validity === "supported_in_context") ||
            (entry.trustTier === "proposal" && entry.validity === "proposed"));

        if (qualifiesForConsolidation) {
          relatedEligible.push(entry);
          if (entry.trustTier === "proposal" || entry.trustTier === "auto") {
            dynamicEntries.push(entry);
          }
        }
      }

      const clusterTagSet = new Set<string>();
      for (const rawTag of request.clusterTags ?? []) {
        const norm = normalizeTag(rawTag);
        if (norm !== null) clusterTagSet.add(norm);
      }

      const scoredRelated: {
        readonly entry: RevisionIndexEntry;
        readonly normalizedTags: string[];
        readonly overlap: number;
      }[] = [];
      if (clusterTagSet.size > 0) {
        for (const entry of relatedEligible) {
          const uniqueTags = new Set<string>();
          for (const rawTag of entry.tags) {
            const norm = normalizeTag(rawTag);
            if (norm !== null) uniqueTags.add(norm);
          }
          const normalizedTags = [...uniqueTags].sort();
          let overlap = 0;
          for (const t of normalizedTags) {
            if (clusterTagSet.has(t)) overlap += 1;
          }
          if (overlap > 0) {
            scoredRelated.push({ entry, normalizedTags, overlap });
          }
        }
        scoredRelated.sort(
          (a, b) =>
            b.overlap - a.overlap ||
            b.entry.createdAt - a.entry.createdAt ||
            (a.entry.revisionId < b.entry.revisionId
              ? -1
              : a.entry.revisionId > b.entry.revisionId
                ? 1
                : 0),
        );
      }
      const topRelated = scoredRelated.slice(0, CONSOLIDATION_MAX_RELATED_NOTES);

      const summaryIdsNeeded = new Set<string>();
      for (const e of dynamicEntries) summaryIdsNeeded.add(e.revisionId);
      for (const r of topRelated) summaryIdsNeeded.add(r.entry.revisionId);
      const summariesById = this.repository.getRevisionSummaries([...summaryIdsNeeded]);

      let dynamicBytes = 0;
      for (const entry of dynamicEntries) {
        const summary = summariesById.get(entry.revisionId) ?? "";
        dynamicBytes +=
          Buffer.byteLength(entry.label, "utf8") + Buffer.byteLength(summary, "utf8");
      }

      const relatedIds = topRelated.map((r) => r.entry.revisionId);
      const protectedFieldsByRevisionId =
        this.repository.listProtectedFieldsByRevisions(relatedIds);

      const relatedNotes: ConsolidationRelatedNote[] = topRelated.map(
        ({ entry, normalizedTags }) => ({
          revisionId: entry.revisionId,
          claimKey: entry.claimKey,
          kind: entry.kind,
          trustTier: entry.trustTier,
          label: entry.label,
          summary: truncateRelatedSummary(summariesById.get(entry.revisionId) ?? ""),
          tags: normalizedTags,
          protectedFields: protectedFieldsByRevisionId.get(entry.revisionId) ?? [],
        }),
      );

      const targetRevisionsById = new Map<string, NoteRevisionRecord>();
      if (request.includeVerificationData === true) {
        for (const revId of relatedIds) {
          const full = this.repository.getRevision(revId);
          if (full) {
            targetRevisionsById.set(revId, full);
          }
        }
      }

      return {
        status: "ok",
        snapshotRevision: view.snapshotRevision,
        dynamicBytes,
        tagCatalogue: includeCatalogue ? buildTagCatalogue(catalogueSources) : [],
        relatedNotes,
        visibleRevisionIds,
        visibleClaimKeys,
        targetRevisionsById,
        protectedFieldsByRevisionId,
      };
    } finally {
      this.releaseCompileReadView(session);
    }
  }

  inspect(request: InspectRequest): InspectResult {
    const schemaVersion = request.schemaVersion ?? PROTOCOL_SCHEMA_VERSION;
    if (schemaVersion !== PROTOCOL_SCHEMA_VERSION) {
      return { status: "unsupported", reason: "unsupported_schema_version" };
    }
    const nowMs = request.nowMs ?? this.now();
    const grantCheck = this.repository.validateGrant({
      grantId: request.grantId,
      principal: request.principal,
      projectNamespace: request.coords.projectNamespace,
      requiredPurpose: "inspect",
      destination: request.destination,
      nowMs,
    });
    if (!grantCheck.ok) {
      return { status: grantCheck.status, reason: grantCheck.reason };
    }
    // P1-R3-3: Enforce ALL caller requiredPurposes (e.g. host_compose / host_supplement) on caller grant too!
    for (const extraPurpose of request.requiredPurposes ?? []) {
      const purposeCheck = this.repository.validateGrant({
        grantId: request.grantId,
        principal: request.principal,
        projectNamespace: request.coords.projectNamespace,
        requiredPurpose: extraPurpose,
        destination: request.destination,
        nowMs,
      });
      if (!purposeCheck.ok) {
        return { status: purposeCheck.status, reason: purposeCheck.reason };
      }
    }

    const lc = this.repository.getLifecycle(request.revisionId);
    if (
      !lc ||
      lc.projectNamespace !== request.coords.projectNamespace ||
      lc.retentionState === "erased" ||
      lc.retentionState === "revoked"
    ) {
      return { status: "unavailable", reason: "revision_unavailable_or_erased" };
    }

    if (request.allowedScopes && !request.allowedScopes.includes(lc.scope)) {
      return { status: "denied", reason: "scope_not_authorized" };
    }

    // P1-R3-3: Verify source grant & directory bounds via lightweight auth metadata BEFORE reading any projection
    // so denied/revoked inspect calls record ZERO cueReads / summaryReads / detailReads / evidenceReads!
    const authMeta = this.repository.getRevisionAuthMeta(request.revisionId);
    if (!authMeta || authMeta.projectNamespace !== request.coords.projectNamespace) {
      return { status: "unavailable", reason: "revision_not_found" };
    }

    const deliveryContext: SourceGrantDeliveryContext = {
      destination: request.destination ?? grantCheck.grant.destination,
      requiredPurposes: Array.from(
        new Set<GrantPurpose>(["inspect", ...(request.requiredPurposes ?? [])]),
      ),
      callerAllowedSourceKinds: grantCheck.grant.sourceBounds.allowedSourceKinds,
      callerAllowedPathPrefixes: grantCheck.grant.sourceBounds.allowedPathPrefixes,
    };
    const boundPaths = extractBoundPathsFromArtifactBindings(
      authMeta.artifactBindings,
      authMeta.sourceKind,
      authMeta.sourceRef,
    );

    if (!this.repository.isSourceGrantActive(authMeta.grantId, authMeta.grantGeneration, nowMs)) {
      return { status: "revoked", reason: "source_grant_revoked" };
    }
    if (
      !this.repository.isSourceGrantActive(authMeta.grantId, authMeta.grantGeneration, nowMs, {
        ...deliveryContext,
        sourceKind: authMeta.sourceKind,
        boundPaths,
      })
    ) {
      return { status: "denied", reason: "source_delivery_policy_denied" };
    }

    const proj = this.repository.getRevisionProjection(
      request.revisionId,
      request.level,
      nowMs,
      deliveryContext,
    );
    if (!proj || proj.projectNamespace !== request.coords.projectNamespace) {
      return { status: "unavailable", reason: "revision_not_found" };
    }

    // P1-R3-4: Apply the exact same per-worktree artifact applicability check as compile()!
    const currentStream = this.repository.getStreamEpoch(request.coords);
    const worktreeApp = evaluateWorktreeArtifactApplicability(
      request.coords,
      currentStream?.workspaceAnchor ?? null,
      lc.dependencyInvalidated,
      lc.invalidationReason,
      authMeta.artifactBindings,
    );

    const isHistorical =
      proj.validity === "superseded" ||
      (this.repository.isRevisionSuperseded?.(request.coords.projectNamespace, request.revisionId) ??
        false);
    const trust =
      proj.hasEntryMeta || authMeta.hasEntryMeta || proj.trustTier === "auto"
        ? (this.repository.evaluateRevisionTrust?.(request.revisionId, request.coords, nowMs, {
            includeDetailBody: request.level === "detail",
          }) ?? null)
        : null;
    const effectiveValidity: NoteValidity = isHistorical
      ? "superseded"
      : trust && !trust.isLegacyRecord
        ? trust.effectiveValidity
        : proj.validity;
    const proofFields =
      trust && !trust.isLegacyRecord
        ? {
            proofTier: trust.proofTier,
            ...(trust.demoted ? { demoted: true } : {}),
          }
        : {};
    const banner = validityBanner(effectiveValidity, proj.trustTier);
    const requiresInspectionBeforeAction =
      request.level === "cue" ||
      proj.trustTier === "auto" ||
      effectiveValidity !== "supported_in_context" ||
      worktreeApp.dependencyInvalidated;

    if (request.level === "cue") {
      const safeLabel = sanitizeLegacyWitnessLinesOnly(proj.label);
      return {
        status: "ok",
        revisionId: proj.revisionId,
        scope: proj.scope,
        claimKey: proj.claimKey,
        validity: effectiveValidity,
        ...proofFields,
        ...(isHistorical ? { historical: true, statusLabel: "historical" as const } : {}),
        level: "cue",
        text: banner ? `${banner} ${safeLabel}` : safeLabel,
        dependencyInvalidated: worktreeApp.dependencyInvalidated,
        invalidationReason: worktreeApp.invalidationReason,
        requiresInspectionBeforeAction: true,
        bodyRead: proj.bodyRead,
      };
    }

    const safeSummary = sanitizeLegacyWitnessLinesOnly(proj.summary ?? "");
    const safeConditions = sanitizeLegacyWitnessLinesOnly(proj.conditions ?? "");
    const summaryLine = banner ? `${banner} ${safeSummary}` : safeSummary;
    const parts = [summaryLine, safeConditions];
    if (
      typeof proj.applicability === "string" &&
      proj.applicability.trim().length > 0 &&
      proj.applicability.trim() !== (proj.conditions ?? "").trim()
    ) {
      parts.push(`Applicability: ${sanitizeLegacyWitnessLinesOnly(proj.applicability)}`);
    }
    if (proj.exceptionText) {
      parts.push(`Exception: ${sanitizeLegacyWitnessLinesOnly(proj.exceptionText)}`);
    }

    if (request.level === "summary") {
      return {
        status: "ok",
        revisionId: proj.revisionId,
        scope: proj.scope,
        claimKey: proj.claimKey,
        validity: effectiveValidity,
        ...proofFields,
        ...(isHistorical ? { historical: true, statusLabel: "historical" as const } : {}),
        level: "summary",
        text: parts.join("\n"),
        exceptionText: proj.exceptionText ? sanitizeLegacyWitnessLinesOnly(proj.exceptionText) : null,
        applicability: proj.applicability ? sanitizeLegacyWitnessLinesOnly(proj.applicability) : undefined,
        dependencyInvalidated: worktreeApp.dependencyInvalidated,
        invalidationReason: worktreeApp.invalidationReason,
        requiresInspectionBeforeAction,
        bodyRead: proj.bodyRead,
      };
    }

    if (proj.detail) {
      parts.push(
        trust && !trust.isLegacyRecord
          ? renderSanitizedBodyWithVerifiedWitness(proj.detail, trust)
          : sanitizeLegacyWitnessLinesOnly(proj.detail),
      );
    }
    if (proj.counterexample) {
      parts.push(`Counterexample: ${sanitizeLegacyWitnessLinesOnly(proj.counterexample)}`);
    }
    if (proj.nextCheck) {
      parts.push(`Next check: ${sanitizeLegacyWitnessLinesOnly(proj.nextCheck)}`);
    }

    return {
      status: "ok",
      revisionId: proj.revisionId,
      scope: proj.scope,
      claimKey: proj.claimKey,
      validity: effectiveValidity,
      ...proofFields,
      ...(isHistorical ? { historical: true, statusLabel: "historical" as const } : {}),
      level: "detail",
      text: parts.join("\n"),
      exceptionText: proj.exceptionText ?? null,
      applicability: proj.applicability,
      provenance: proj.provenance,
      evidence: proj.evidence,
      dependencyInvalidated: worktreeApp.dependencyInvalidated,
      invalidationReason: worktreeApp.invalidationReason,
      requiresInspectionBeforeAction,
      bodyRead: proj.bodyRead,
    };
  }

  settle(request: SettlementCommitRequest): SettlementCommitResult {
    const result = this.repository.commitSettlement(request);
    if (result.status === "published" || result.status === "already_applied") {
      this.pendingBuffer.releaseByEventIds(
        request.coords,
        request.dispositions.map((d) => d.eventId),
      );
    }
    return result;
  }

  settleWithRetry(request: SettleWithRetryRequest): SettleWithRetryResult {
    const schemaVersion = request.schemaVersion ?? PROTOCOL_SCHEMA_VERSION;
    if (schemaVersion !== PROTOCOL_SCHEMA_VERSION) {
      return { status: "unsupported", reason: "unsupported_schema_version", attempts: 0 };
    }
    const maxRetries = request.maxRetries ?? 3;

    let lastSnapshotRev: number | undefined;
    let lastCursor: number | undefined;

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      const nowMs = request.nowMs ?? this.now();

      const grantCheck = this.repository.validateGrant({
        grantId: request.grantId,
        principal: request.principal,
        projectNamespace: request.coords.projectNamespace,
        requiredPurpose: "settle",
        expectedGeneration: request.expectedGrantGeneration,
        nowMs,
      });
      if (!grantCheck.ok) {
        return {
          status: grantCheck.status,
          reason: grantCheck.reason,
          attempts: attempt + 1,
        };
      }

      const stream = this.repository.getStreamEpoch(request.coords);
      if (!stream || stream.status === "closed") {
        return {
          status: "conflict",
          reason: "stream_epoch_mismatch",
          attempts: attempt + 1,
        };
      }
      lastSnapshotRev = stream.snapshotRevision;
      lastCursor = stream.contiguousCursor;

      this.syncPendingSequences(request.coords);

      const proposal = request.buildProposal(stream, attempt);
      if (!proposal) {
        return {
          status: "noop",
          reason: "no_uncovered_events",
          attempts: attempt + 1,
        };
      }

      const payloadDigest = syncCanonicalSha256({
        commitId: proposal.commitId,
        dispositions: proposal.dispositions,
        newRevisions: proposal.newRevisions,
        newEvidenceEdges: proposal.newEvidenceEdges,
      });

      const commitResult = this.settle({
        schemaVersion,
        coords: request.coords,
        principal: request.principal,
        grantId: request.grantId,
        expectedGrantGeneration: request.expectedGrantGeneration,
        expectedSnapshotRevision: stream.snapshotRevision,
        commitId: proposal.commitId,
        writerId: proposal.writerId,
        payloadDigest,
        dispositions: proposal.dispositions,
        eventPayloadDigests: proposal.eventPayloadDigests,
        newRevisions: proposal.newRevisions,
        newLifecycles: proposal.newLifecycles,
        newEvidenceEdges: proposal.newEvidenceEdges,
        workspaceAnchor: proposal.workspaceAnchor,
        localProbe: proposal.localProbe,
        nowMs,
      });

      if (commitResult.status === "published") {
        return {
          status: "published",
          receipt: commitResult.receipt,
          snapshot: commitResult.snapshot,
          attempts: attempt + 1,
        };
      }
      if (commitResult.status === "already_applied") {
        return {
          status: "already_applied",
          receipt: commitResult.receipt,
          attempts: attempt + 1,
        };
      }
      if (commitResult.status !== "conflict") {
        return {
          status: commitResult.status,
          reason: commitResult.reason,
          attempts: attempt + 1,
        };
      }

      lastSnapshotRev = commitResult.currentSnapshotRevision ?? lastSnapshotRev;
      lastCursor = commitResult.currentCursor ?? lastCursor;

      if (
        commitResult.reason !== "stale_snapshot" &&
        commitResult.reason !== "busy_exhausted"
      ) {
        return {
          status: "conflict",
          reason: commitResult.reason,
          attempts: attempt + 1,
          currentSnapshotRevision: lastSnapshotRev,
          currentCursor: lastCursor,
          conflict: commitResult.conflict,
        };
      }
    }

    return {
      status: "conflict",
      reason: "retry_budget_exhausted",
      attempts: maxRetries + 1,
      currentSnapshotRevision: lastSnapshotRev,
      currentCursor: lastCursor,
    };
  }

  /**
   * P1-R2-3 Disk-first end-of-turn cleanup:
   * 1) Peek expirable turn eventIds from RAM (zero mutation);
   * 2) Persist `'expired_turn'` in SQLite FIRST; if locked (`busy_exhausted`),
   *    return typed conflict with RAM untouched so retrying after unlock succeeds cleanly!
   * 3) Only AFTER disk succeeds, remove turn events & markers from RAM.
   */
  endTurn(coords: WorkspaceCoordinates, turnId: string, nowMs?: number): EndTurnResult {
    const expirableEventIds = this.pendingBuffer.peekTurnExpirableEventIds(coords, turnId);
    if (expirableEventIds.length > 0) {
      const persisted = this.repository.markTurnEventsExpired(
        coords,
        expirableEventIds,
        nowMs ?? this.now(),
      );
      if (!persisted.ok) {
        return {
          status: "conflict",
          reason: persisted.reason,
          clearedExceptions: 0,
          clearedUnresolvedMarkers: 0,
          expiredEventIds: [],
        };
      }
    }

    const cleared = this.pendingBuffer.endTurn(coords, turnId);
    return {
      status: "ok",
      clearedExceptions: cleared.clearedExceptions,
      clearedUnresolvedMarkers: cleared.clearedUnresolvedMarkers,
      expiredEventIds: cleared.expiredEventIds,
    };
  }

  listExpiredTurnDispositions(coords: WorkspaceCoordinates): {
    readonly dispositions: readonly EventDisposition[];
    readonly eventPayloadDigests: Readonly<Record<string, string>>;
  } {
    const stream = this.repository.getStreamEpoch(coords);
    if (!stream) return { dispositions: [], eventPayloadDigests: {} };
    const metas = this.repository.listIngestedMeta(coords);
    const dispositions: EventDisposition[] = [];
    const eventPayloadDigests: Record<string, string> = {};
    for (const meta of metas) {
      if (meta.sequence <= stream.contiguousCursor) continue;
      if (meta.state !== "expired_turn") continue;
      dispositions.push({
        eventId: meta.eventId,
        sequence: meta.sequence,
        kind: "absorbed_transient",
        detail: "turn_scoped_event_expired_normally",
      });
      eventPayloadDigests[meta.eventId] = meta.payloadDigest;
    }
    return { dispositions, eventPayloadDigests };
  }

  revokeGrant(grantId: string, nowMs?: number): {
    readonly revoked: boolean;
    readonly cacheGeneration: number;
    readonly purgedPendingCount: number;
  } {
    const ts = nowMs ?? this.now();
    const res = this.repository.revokeGrant(grantId, ts);
    const purgedPendingCount = this.pendingBuffer.purgeGrant(grantId);
    return {
      revoked: res.revoked,
      cacheGeneration: res.cacheGeneration,
      purgedPendingCount,
    };
  }

  revertNote(request: RevertNoteRequest): RevertNoteResult {
    return this.repository.revertNote(request);
  }

  eraseRevision(input: {
    readonly revisionId: string;
    readonly projectNamespace: string;
    readonly erasureMarker: string;
    readonly nowMs?: number;
  }): EraseRevisionResult {
    return this.repository.eraseRevision({
      revisionId: input.revisionId,
      projectNamespace: input.projectNamespace,
      erasureMarker: input.erasureMarker,
      nowMs: input.nowMs ?? this.now(),
    });
  }

  inspectRecoveryStatus(input: {
    readonly coords: WorkspaceCoordinates;
    readonly principal: string;
    readonly grantId: string;
    readonly destination?: string;
    readonly requiredPurposes?: readonly GrantPurpose[];
    readonly nowMs?: number;
  }):
    | {
        readonly status: "ok";
        readonly contiguousCursor: number;
        readonly lastIngestedSeq: number;
        readonly recoverableStubs: readonly PendingReplayStub[];
        readonly unrecoverableEvents: readonly {
          readonly eventId: string;
          readonly sequence: number;
          readonly payloadDigest: string;
        }[];
        readonly expiredTurnEventIds: readonly string[];
        readonly coverageGaps: readonly CoverageGap[];
      }
    | { readonly status: "denied" | "revoked" | "unavailable"; readonly reason: string } {
    const nowMs = input.nowMs ?? this.now();
    const callerGrant = this.repository.validateGrant({
      grantId: input.grantId,
      principal: input.principal,
      projectNamespace: input.coords.projectNamespace,
      requiredPurpose: "compile",
      destination: input.destination,
      nowMs,
    });
    if (!callerGrant.ok) return callerGrant;
    for (const extraPurpose of input.requiredPurposes ?? []) {
      const extraCheck = this.repository.validateGrant({
        grantId: input.grantId,
        principal: input.principal,
        projectNamespace: input.coords.projectNamespace,
        requiredPurpose: extraPurpose,
        destination: input.destination,
        nowMs,
      });
      if (!extraCheck.ok) return extraCheck;
    }

    const deliveryContext: SourceGrantDeliveryContext = {
      destination: input.destination ?? callerGrant.grant.destination,
      requiredPurposes: Array.from(
        new Set<GrantPurpose>(["compile", ...(input.requiredPurposes ?? [])]),
      ),
      callerAllowedSourceKinds: callerGrant.grant.sourceBounds.allowedSourceKinds,
      callerAllowedPathPrefixes: callerGrant.grant.sourceBounds.allowedPathPrefixes,
    };
    const acquired = this.repository.acquireReadView({
      coords: input.coords,
      principal: input.principal,
      grantId: input.grantId,
      requiredPurpose: "compile",
      requiredDeliveryPurposes: input.requiredPurposes,
      destination: deliveryContext.destination,
      nowMs,
    });
    if (!acquired.ok) return acquired;

    try {
      const { view } = acquired;
      this.syncPendingSequences(input.coords, view.ingestedMeta);
      const pendingTail = this.pendingBuffer.snapshotTail(input.coords, view.contiguousCursor, nowMs);
      const inRamSeqs = new Set(pendingTail.map((e) => e.sequence));

      const metaBoundPaths = (m: {
        readonly boundObjectId?: string | null;
        readonly replayLocator?: ReplayLocator | null;
      }): string[] =>
        [
          m.boundObjectId,
          m.replayLocator?.exactLocator && !m.replayLocator.exactLocator.includes("://")
            ? m.replayLocator.exactLocator
            : null,
        ].filter((p): p is string => typeof p === "string" && p.trim().length > 0);

      const metaByEventId = new Map<string, IngestedEventMeta>();
      for (const m of view.ingestedMeta) {
        metaByEventId.set(m.eventId, m);
      }

      const recoverableStubs = view.replayStubs.filter((stub) => {
        if (stub.sequence <= view.contiguousCursor) return false;
        if (inRamSeqs.has(stub.sequence)) return false;
        const m = metaByEventId.get(stub.eventId);
        return this.repository.isSourceGrantActive(stub.grantId, stub.grantGeneration, nowMs, {
          ...deliveryContext,
          sourceKind: stub.sourceKind,
          boundPaths: metaBoundPaths({
            boundObjectId: m?.boundObjectId ?? null,
            replayLocator: stub.replayLocator,
          }),
        });
      });

      const unrecoverableEvents = view.ingestedMeta
        .filter((m) => {
          if (m.sequence <= view.contiguousCursor) return false;
          if (inRamSeqs.has(m.sequence)) return false;
          if (m.state !== "pending" || m.replayLocator) return false;
          return this.repository.isSourceGrantActive(m.grantId, m.grantGeneration, nowMs, {
            ...deliveryContext,
            sourceKind: m.sourceKind,
            boundPaths: metaBoundPaths(m),
          });
        })
        .map((m) => ({
          eventId: m.eventId,
          sequence: m.sequence,
          payloadDigest: m.payloadDigest,
        }));

      // P2-2: Apply identical visibility & source-grant intersection filter to expiredTurnEventIds!
      const expiredTurnEventIds = view.ingestedMeta
        .filter((m) => {
          if (m.sequence <= view.contiguousCursor || m.state !== "expired_turn") return false;
          return this.repository.isSourceGrantActive(m.grantId, m.grantGeneration, nowMs, {
            ...deliveryContext,
            sourceKind: m.sourceKind,
            boundPaths: metaBoundPaths(m),
          });
        })
        .map((m) => m.eventId);

      const { coverageGaps } = this.analyzeCoverageAndRecovery(
        view,
        pendingTail,
        nowMs,
        deliveryContext,
      );

      return {
        status: "ok",
        contiguousCursor: view.contiguousCursor,
        lastIngestedSeq: view.lastIngestedSeq,
        recoverableStubs,
        unrecoverableEvents,
        expiredTurnEventIds,
        coverageGaps,
      };
    } finally {
      this.repository.releaseReadView(acquired.view.pinId);
    }
  }

  private syncPendingSequences(
    coords: WorkspaceCoordinates,
    metas?: readonly IngestedEventMeta[],
  ): void {
    if (!this.pendingBuffer.hasEntries(coords)) {
      return;
    }
    const effectiveMetas = metas ?? this.repository.listIngestedMeta(coords);
    const pendingSeqByEventId = new Map<string, number>();
    const nonPendingEventIds = new Set<string>();
    for (const meta of effectiveMetas) {
      if (meta.state === "pending") {
        pendingSeqByEventId.set(meta.eventId, meta.sequence);
      } else {
        nonPendingEventIds.add(meta.eventId);
      }
    }
    this.pendingBuffer.reconcileSequences(coords, pendingSeqByEventId, nonPendingEventIds);
  }

  private analyzeCoverageAndRecovery(
    view: ReadViewHandle,
    pendingTail: readonly PendingEventRecord[],
    nowMs: number,
    deliveryContext?: SourceGrantDeliveryContext,
  ): {
    readonly coverageGaps: CoverageGap[];
    readonly pendingRecoveryMasks: {
      readonly eventId: string;
      readonly scopedClaimKey: ScopedClaimKey;
      readonly baseRevisionId: string;
    }[];
  } {
    const gaps: CoverageGap[] = [];
    const pendingRecoveryMasks: {
      readonly eventId: string;
      readonly scopedClaimKey: ScopedClaimKey;
      readonly baseRevisionId: string;
    }[] = [];

    if (view.lastIngestedSeq > view.contiguousCursor) {
      const coveredInRam = new Set(pendingTail.map((e) => e.sequence));
      const metaBySeq = new Map<number, IngestedEventMeta>();
      for (const meta of view.ingestedMeta) {
        metaBySeq.set(meta.sequence, meta);
      }

      let missingStart: number | null = null;
      let missingEnd: number | null = null;

      const flushUnrecoverable = () => {
        if (missingStart !== null && missingEnd !== null) {
          const singleMeta = missingStart === missingEnd ? metaBySeq.get(missingStart) : undefined;
          const isLegacyUntargetedReplace =
            singleMeta?.intent === "replace" &&
            !singleMeta.replayLocator &&
            singleMeta.scopedClaimKey == null &&
            singleMeta.baseRevisionId == null;
          gaps.push({
            kind: "unrecoverable_crash_gap",
            coords: view.coords,
            fromSeq: missingStart,
            toSeq: missingEnd,
            ...(singleMeta
              ? { eventId: singleMeta.eventId, payloadDigest: singleMeta.payloadDigest }
              : {}),
            reason: isLegacyUntargetedReplace
              ? "legacy_v1_targeted_replace_missing_metadata"
              : "ram_pending_lost_without_replay_source",
          });
          missingStart = null;
          missingEnd = null;
        }
      };

      for (let seq = view.contiguousCursor + 1; seq <= view.lastIngestedSeq; seq += 1) {
        if (coveredInRam.has(seq)) {
          flushUnrecoverable();
          continue;
        }

        const meta = metaBySeq.get(seq);
        if (meta && (meta.state === "expired_turn" || meta.state === "rejected_backpressure")) {
          flushUnrecoverable();
          continue;
        }

        // P1-R2-4 & P1-R3-3: Live check of source grant + delivery & directory-prefix intersection!
        const metaPaths = meta
          ? [
              meta.boundObjectId,
              meta.replayLocator?.exactLocator && !meta.replayLocator.exactLocator.includes("://")
                ? meta.replayLocator.exactLocator
                : null,
            ].filter((p): p is string => typeof p === "string" && p.trim().length > 0)
          : [];
        const sourceAllowedForDelivery =
          meta !== undefined &&
          this.repository.isSourceGrantActive(meta.grantId, meta.grantGeneration, nowMs, {
            ...deliveryContext,
            sourceKind: meta.sourceKind,
            boundPaths: metaPaths,
          });

        if (meta && !sourceAllowedForDelivery) {
          // Revoked or destination-excluded event: do NOT leak replay locator or apply mask!
          flushUnrecoverable();
          continue;
        }

        const hasTargetedMask =
          meta !== undefined &&
          sourceAllowedForDelivery &&
          meta.intent === "replace" &&
          hasInstructionMaskingAuthority(meta.authority, meta.sourceKind) &&
          meta.scopedClaimKey != null &&
          meta.baseRevisionId != null;

        if (meta && meta.state === "pending" && meta.replayLocator && sourceAllowedForDelivery) {
          flushUnrecoverable();
          if (hasTargetedMask) {
            pendingRecoveryMasks.push({
              eventId: meta.eventId,
              scopedClaimKey: meta.scopedClaimKey!,
              baseRevisionId: meta.baseRevisionId!,
            });
          }
          gaps.push({
            kind: "pending_replay_recovery",
            coords: view.coords,
            fromSeq: seq,
            toSeq: seq,
            eventId: meta.eventId,
            payloadDigest: meta.payloadDigest,
            replayLocator: meta.replayLocator,
            maskedRevisionId: hasTargetedMask ? meta.baseRevisionId : null,
            reason: hasTargetedMask
              ? "targeted_replacement_awaiting_authorized_replay"
              : "pending_event_awaiting_authorized_replay",
          });
          continue;
        }

        // Unrecoverable crash gap (live authorized event lost from RAM without replay source).
        if (hasTargetedMask && meta) {
          pendingRecoveryMasks.push({
            eventId: meta.eventId,
            scopedClaimKey: meta.scopedClaimKey!,
            baseRevisionId: meta.baseRevisionId!,
          });
        }
        if (missingStart === null) missingStart = seq;
        missingEnd = seq;
      }

      flushUnrecoverable();
    }

    const attrGap =
      this.attributionGapByCoords.get(coordinatesKey(view.coords)) ??
      (view.workspaceAnchor?.attributionStatus === "missing_attribution"
        ? "missing_workspace_attribution"
        : null);
    if (attrGap) {
      gaps.push({
        kind: "missing_workspace_attribution",
        coords: view.coords,
        reason: attrGap,
      });
    }

    return { coverageGaps: gaps, pendingRecoveryMasks };
  }
}
