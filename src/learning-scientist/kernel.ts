import { randomUUID } from "node:crypto";
import { normalizeTag } from "./core/content-hash.ts";
import {
  renderSanitizedBodyWithVerifiedWitness,
  sanitizeLegacyWitnessLinesOnly,
  type ProofTier,
  type RevisionTrustEvaluation,
} from "./core/proof-tiers.ts";
import {
  buildTagCatalogue,
  tagPathEligible,
  type TagCatalogueEntry,
} from "./core/tag-catalogue.ts";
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
  readonly read?: { readonly claimKey: string; readonly scope?: DurableScope; readonly level: RecallLevel };
  readonly includeTagCatalogue?: boolean;
  readonly nowMs?: number;
}

export interface CompiledNoteSegment {
  readonly revisionId: string;
  readonly scope: DurableScope;
  readonly claimKey: string;
  readonly kind: NoteKind;
  readonly validity: NoteValidity;
  readonly proofTier?: ProofTier;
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
      readonly maskedRevisionIds: readonly string[];
      readonly readStatus?: "delivered" | "limited" | "unavailable";
      readonly readRevisionId?: string | null;
      readonly focusedDecisions: readonly { readonly scope: DurableScope; readonly claimKey: string; readonly revisionId: string }[];
      readonly body: string;
      readonly payload: CompiledPacketPayload;
      readonly tagCatalogue?: readonly TagCatalogueEntry[];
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

function renderFromProjection(
  proj: RevisionProjection,
  lc: RecallLifecycleRecord,
  disputedByEventIds: readonly string[],
  trust: RevisionTrustEvaluation | null,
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

  const banner = validityBanner(effectiveValidity, proj.trustTier);
  const requiresInspectionBeforeAction =
    proj.level === "cue" ||
    proj.trustTier === "auto" ||
    effectiveValidity !== "supported_in_context" ||
    lc.dependencyInvalidated ||
    disputedByEventIds.length > 0;

  if (proj.level === "cue") {
    const safeLabel = sanitizeLegacyWitnessLinesOnly(proj.label);
    const labelText = banner ? `${banner} ${safeLabel}` : safeLabel;
    return {
      revisionId: proj.revisionId,
      scope: proj.scope,
      claimKey: proj.claimKey,
      kind: proj.kind,
      validity: effectiveValidity,
      ...proofFields,
      level: "cue",
      text: labelText,
      mandatory: Boolean(lc.mandatory),
      pinned: Boolean(lc.pinned),
      requiresInspectionBeforeAction: true,
      ...invalidationFields,
      ...unresolvedFields,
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
  if (proj.level === "detail") {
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
  }

  return {
    revisionId: proj.revisionId,
    scope: proj.scope,
    claimKey: proj.claimKey,
    kind: proj.kind,
    validity: effectiveValidity,
    ...proofFields,
    level: proj.level,
    text: parts.join("\n"),
    ...(proj.exceptionText ? { exceptionText: proj.exceptionText } : {}),
    ...(proj.provenance ? { sourceRef: proj.provenance.sourceRef } : {}),
    mandatory: Boolean(lc.mandatory),
    pinned: Boolean(lc.pinned),
    requiresInspectionBeforeAction,
    ...invalidationFields,
    ...unresolvedFields,
  };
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
    if (request.read) requestClaimKeys.add(request.read.claimKey);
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
      for (const prop of conflict.proposals) {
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
    const mandatoryCandidates: {
      readonly entry: RevisionIndexEntry;
      readonly lc: RecallLifecycleRecord;
      readonly explicit: boolean;
    }[] = [];
    const optionalCandidates: {
      readonly entry: RevisionIndexEntry;
      readonly lc: RecallLifecycleRecord;
      readonly explicit: boolean;
      readonly disputed: boolean;
      readonly tagMatches: number;
    }[] = [];
    const catalogueSources: RevisionIndexEntry[] = [];

    for (const entry of visibleEntries) {
      const lc = liveLifecycles.get(entry.revisionId)!;
      const disputed = (disputedByRevision.get(entry.revisionId)?.length ?? 0) > 0;
      const eligibleForTagPath = tagPathEligible(entry, lc, disputed);
      if (request.includeTagCatalogue === true && eligibleForTagPath) {
        catalogueSources.push(entry);
      }
      const explicit =
        request.read !== undefined &&
        request.read.claimKey === entry.claimKey &&
        (request.read.scope === undefined || request.read.scope === entry.scope);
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
          mandatoryCandidates.push({ entry, lc, explicit });
        }
        continue;
      }

      if (explicit || (eligibleForTagPath && (disputed || tagMatches > 0 || claimKeyMatched || lc.pinned))) {
        optionalCandidates.push({ entry, lc, explicit, disputed, tagMatches });
      }
    }

    optionalCandidates.sort(
      (a, b) =>
        Number(b.explicit) - Number(a.explicit) ||
        Number(b.disputed) - Number(a.disputed) ||
        Number(Boolean(b.lc.pinned)) - Number(Boolean(a.lc.pinned)) ||
        b.tagMatches - a.tagMatches ||
        (a.entry.claimKey < b.entry.claimKey ? -1 : a.entry.claimKey > b.entry.claimKey ? 1 : 0),
    );

    const recoveryRequired = coverageGaps.some(
      (g) => g.kind === "pending_replay_recovery" || g.kind === "unrecoverable_crash_gap",
    );

    const levelCascade: readonly RecallLevel[] = ["detail", "summary", "cue"];
    let readStatus: "delivered" | "limited" | "unavailable" = "unavailable";
    let readRevisionId: string | null = null;

    // Lazy projection & Phase 1b trust cache per compile invocation.
    // Strictly separates metadata-only checks (cue/summary: zero body/full-evidence reads per N01)
    // from detail checks (where detail body is already authorized and loaded).
    const trustCache = new Map<string, RevisionTrustEvaluation | null>();
    const hydrate = (entry: RevisionIndexEntry, lc: RecallLifecycleRecord, level: RecallLevel): CompiledNoteSegment | null => {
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
      return renderFromProjection(proj, lc, disputedByRevision.get(entry.revisionId) ?? [], trust);
    };

    // Hydrate mandatory notes at their baseline level first; if one is explicitly read (e.g. detail), upgrade it under budget!
    const mandatorySegments: CompiledNoteSegment[] = [];
    const mandatoryExplicitIndex: { index: number; entry: RevisionIndexEntry; lc: RecallLifecycleRecord; preferred: RecallLevel }[] = [];

    for (const cand of mandatoryCandidates) {
      const baselineLevel = defaultLevelFromExposure(cand.lc.exposure) ?? "summary";
      const seg = hydrate(cand.entry, cand.lc, baselineLevel);
      if (!seg) continue;
      if (cand.explicit && request.read) {
        readStatus = "limited";
        readRevisionId = seg.revisionId;
        if (request.read.level === baselineLevel) {
          readStatus = "delivered";
        } else {
          mandatoryExplicitIndex.push({
            index: mandatorySegments.length,
            entry: cand.entry,
            lc: cand.lc,
            preferred: request.read.level,
          });
        }
      }
      mandatorySegments.push(seg);
    }

    // 5. Pack under strict UTF-8 byte budget (C06).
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

    const encode = () => JSON.stringify(buildPayload());
    const mandatoryBody = encode();
    const mandatoryBytes = Buffer.byteLength(mandatoryBody, "utf8");
    if (mandatoryBytes > request.budgetBytes) {
      return {
        status: "mandatory_overflow",
        packetId,
        requiredBytes: mandatoryBytes,
        budgetBytes: request.budgetBytes,
      };
    }

    // Secondary-3: Upgrade explicitly requested mandatory note (e.g. read: { claimKey, level: "detail" }) when budget permits!
    for (const upgrade of mandatoryExplicitIndex) {
      const original = mandatorySegments[upgrade.index]!;
      const origRank = levelCascade.indexOf(original.level);
      const prefRank = levelCascade.indexOf(upgrade.preferred);
      if (prefRank >= origRank) {
        readStatus = "delivered";
        continue;
      }
      for (const level of levelCascade.slice(prefRank, origRank)) {
        const candidateSeg = hydrate(upgrade.entry, upgrade.lc, level);
        if (!candidateSeg) continue;
        mandatorySegments[upgrade.index] = candidateSeg;
        if (Buffer.byteLength(encode(), "utf8") <= request.budgetBytes) {
          if (level === upgrade.preferred) {
            readStatus = "delivered";
          }
          break;
        }
        mandatorySegments[upgrade.index] = original;
      }
    }

    let omittedCount = 0;
    for (const candidate of optionalCandidates) {
      const preferred: RecallLevel = candidate.explicit
        ? request.read!.level
        : (defaultLevelFromExposure(candidate.lc.exposure) ?? "cue");
      if (candidate.explicit) readStatus = "limited";

      let placed = false;
      const candidateLevels: readonly RecallLevel[] = levelCascade.slice(
        levelCascade.indexOf(preferred),
      );
      for (const level of candidateLevels) {
        const segment = hydrate(candidate.entry, candidate.lc, level);
        if (!segment) continue;
        historySegments.push(segment);
        if (Buffer.byteLength(encode(), "utf8") <= request.budgetBytes) {
          placed = true;
          if (candidate.explicit) {
            readRevisionId = segment.revisionId;
            if (level === preferred) {
              readStatus = "delivered";
            }
          }
          break;
        }
        historySegments.pop();
      }
      if (!placed) {
        omittedCount += 1;
      }
    }

    const finalPayload = buildPayload();
    const finalBody = JSON.stringify(finalPayload);
    const focusedDecisions = [...mandatorySegments, ...historySegments].map((seg) => ({
      scope: seg.scope,
      claimKey: seg.claimKey,
      revisionId: seg.revisionId,
    }));

    return {
      status: "ready",
      packetId,
      snapshotRevision: view.snapshotRevision,
      contiguousCursor: view.contiguousCursor,
      recoveryRequired,
      byteLength: Buffer.byteLength(finalBody, "utf8"),
      omittedCount,
      maskedRevisionIds: [...maskedRevisionIds],
      ...(request.read ? { readStatus, readRevisionId } : {}),
      focusedDecisions,
      body: finalBody,
      payload: finalPayload,
      ...(request.includeTagCatalogue === true
        ? { tagCatalogue: buildTagCatalogue(catalogueSources) }
        : {}),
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
