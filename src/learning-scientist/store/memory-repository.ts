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
import { trustTierPrecedence } from "../core/trust-tier.ts";
import {
  validateSupersessionActiveHead,
  validateSupersessionPreConflict,
} from "../core/supersession.ts";
import {
  assertValidFinalizedWritesJson,
  checkSourceGrantForDelivery,
  extractBoundPathsFromArtifactBindings,
  hasPendingConsolidationPlan,
  isPathWithinAllowedPrefixes,
  mergeNormalizedRawTags,
  selectLowerRawSourceTrust,
  validateAndNormalizeRevisionForStorage,
  validateGrantRecord,
  type BeginConsolidationRunInput,
  type BeginConsolidationRunResult,
  type ClaimIngestSequenceInput,
  type ClaimIngestSequenceResult,
  type EraseRevisionResult,
  type FinalizeConsolidationRunResult,
  type GrantValidationInput,
  type GrantValidationResult,
  type InvalidateEvidenceInput,
  type InvalidateEvidenceResult,
  type ListConsolidationRunsOptions,
  type MarkConsolidationRunRevertedInput,
  type MarkConsolidationRunRevertedResult,
  type MarkTurnExpiredResult,
  type ReadViewHandle,
  type RecordConsolidationRunInput,
  type RecordConsolidationRunResult,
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
  type UpdateRawPointerInput,
  type UpsertRawItemInput,
  type UpsertRawItemResult,
} from "./repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  coordinatesKey,
  isArtifactSourceKind,
  syncCanonicalSha256,
  validateArtifactEvidence,
  validateCoordinates,
  type CommitReceiptRecord,
  type ConflictRecord,
  type ConsolidationRunRecord,
  type DeliveryReceiptRecord,
  type DurableScope,
  type EvidenceEdgeRecord,
  type ExposureState,
  type GrantPurpose,
  type GrantRecord,
  type IngestedEventMeta,
  type NoteCorrectionRecord,
  type NoteLinkRecord,
  type NoteRevisionRecord,
  type PendingReplayStub,
  type RawItemRecord,
  type RecallLevel,
  type RecallLifecycleRecord,
  type RecentCorrectionSummary,
  type SnapshotRecord,
  type StreamEpochRecord,
  type WorkspaceAnchor,
  type WorkspaceCoordinates,
} from "./types.ts";

interface CommittedEventEntry {
  readonly eventId: string;
  readonly commitId: string;
  readonly payloadDigest: string;
  readonly sequence: number;
}

export interface InMemoryRepositoryOptions {
  readonly trustStateProvider?: () => PersistedTrustStateSnapshot;
}

/**
 * In-process reference implementation of ScientistRepository.
 * Mirrors SqliteScientistRepository transactional, idempotency, source-grant,
 * project-scoped erasure, claimed-event identity, worktree evidence, and CAS semantics.
 */
export class InMemoryScientistRepository implements ScientistRepository {
  readonly backendKind = "memory" as const;

  private readonly trustStateProvider?: () => PersistedTrustStateSnapshot;
  private readonly inMemoryExecutionReceipts: ScopedExecutionReceipt[] = [];
  private readonly inMemoryEntryVerdicts: Record<string, PersistedEntryVerdict> = {};
  private readonly inMemoryTrustedDecisions: Record<string, PersistedTrustedDecision> = {};
  private readonly grants = new Map<string, GrantRecord>();
  private readonly cacheGenerationByProject = new Map<string, number>();
  private readonly streams = new Map<string, StreamEpochRecord>();
  private readonly revisions = new Map<string, NoteRevisionRecord>();
  private readonly lifecycles = new Map<string, RecallLifecycleRecord>();
  private readonly evidenceByRevision = new Map<string, EvidenceEdgeRecord[]>();
  private readonly snapshotsByStream = new Map<string, SnapshotRecord[]>();
  private readonly receiptsByStreamCommit = new Map<string, CommitReceiptRecord>();
  private readonly committedEventsByStream = new Map<string, Map<string, CommittedEventEntry>>();
  private readonly ingestedMetaByStream = new Map<string, Map<string, IngestedEventMeta>>();
  private readonly deliveryReceiptsById = new Map<string, { readonly receipt: DeliveryReceiptRecord; readonly digest: string }>();
  private readonly deliveryReceiptIdsByStream = new Map<string, string[]>();
  private readonly conflictsByStream = new Map<string, ConflictRecord[]>();
  private readonly rawItemsById = new Map<string, RawItemRecord>();
  private readonly rawIdByNamespaceHash = new Map<string, string>();
  private readonly noteLinksByUniqueKey = new Map<string, NoteLinkRecord>();
  private readonly noteCorrectionsByRevision = new Map<string, NoteCorrectionRecord[]>();
  private readonly consolidationRunsByKey = new Map<string, ConsolidationRunRecord>();
  private readonly readerPins = new Map<string, { readonly coordsKey: string; readonly snapshotRevision: number }>();
  private nextPinSeq = 1;
  private cueReads = 0;
  private summaryReads = 0;
  private detailReads = 0;
  private evidenceReads = 0;

  constructor(options?: InMemoryRepositoryOptions) {
    this.trustStateProvider = options?.trustStateProvider;
  }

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
    return {
      executionReceipts: this.inMemoryExecutionReceipts,
      entryVerdicts: this.inMemoryEntryVerdicts,
      trustedDecisions: this.inMemoryTrustedDecisions,
    };
  }

  putGrant(grant: GrantRecord): void {
    this.grants.set(grant.grantId, structuredClone(grant));
  }

  getGrant(grantId: string): GrantRecord | null {
    const grant = this.grants.get(grantId);
    return grant ? structuredClone(grant) : null;
  }

  revokeGrant(grantId: string, nowMs: number): { readonly revoked: boolean; readonly cacheGeneration: number } {
    const grant = this.grants.get(grantId);
    if (!grant) return { revoked: false, cacheGeneration: 0 };
    const updated: GrantRecord = {
      ...grant,
      state: "revoked",
      generation: grant.generation + 1,
      updatedAt: nowMs,
    };
    this.grants.set(grantId, updated);
    const cacheGeneration = this.bumpCacheGeneration(grant.projectNamespace);
    return { revoked: true, cacheGeneration };
  }

  validateGrant(input: GrantValidationInput): GrantValidationResult {
    return validateGrantRecord(this.grants.get(input.grantId) ?? null, input);
  }

  isSourceGrantActive(
    grantId: string,
    expectedGeneration: number,
    nowMs: number,
    deliveryContext?: SourceGrantDeliveryContext,
  ): boolean {
    return checkSourceGrantForDelivery(
      this.grants.get(grantId) ?? null,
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
    const key = coordinatesKey(input.coords);
    const existing = this.streams.get(key);
    if (existing) return structuredClone(existing);

    const record: StreamEpochRecord = {
      coords: structuredClone(input.coords),
      status: input.status ?? "active",
      snapshotRevision: 0,
      contiguousCursor: 0,
      lastIngestedSeq: 0,
      cacheGeneration: this.getCacheGeneration(input.coords.projectNamespace),
      workspaceAnchor: structuredClone(input.workspaceAnchor),
      updatedAt: input.nowMs,
    };
    this.streams.set(key, record);
    return structuredClone(record);
  }

  getStreamEpoch(coords: WorkspaceCoordinates): StreamEpochRecord | null {
    const record = this.streams.get(coordinatesKey(coords));
    return record ? structuredClone(record) : null;
  }

  listStreamEpochs(projectNamespace: string, worktreeId?: string): readonly StreamEpochRecord[] {
    const result: StreamEpochRecord[] = [];
    for (const stream of this.streams.values()) {
      if (stream.coords.projectNamespace !== projectNamespace) continue;
      if (worktreeId !== undefined && stream.coords.worktreeId !== worktreeId) continue;
      result.push(structuredClone(stream));
    }
    return result;
  }

  updateStreamEpochStatus(
    coords: WorkspaceCoordinates,
    status: "active" | "parked" | "closed",
    workspaceAnchor: WorkspaceAnchor | null,
    nowMs: number,
  ): StreamEpochRecord | null {
    const key = coordinatesKey(coords);
    const existing = this.streams.get(key);
    if (!existing) return null;
    const updated: StreamEpochRecord = {
      ...existing,
      status,
      workspaceAnchor: workspaceAnchor !== null ? structuredClone(workspaceAnchor) : existing.workspaceAnchor,
      updatedAt: nowMs,
    };
    this.streams.set(key, updated);
    return structuredClone(updated);
  }

  claimIngestSequence(input: ClaimIngestSequenceInput): ClaimIngestSequenceResult {
    if (!validateCoordinates(input.coords)) {
      return { status: "denied", reason: "invalid_coordinates" };
    }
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

    const sKey = coordinatesKey(input.coords);
    const stream = this.streams.get(sKey);
    if (!stream || stream.status !== "active") {
      return { status: "conflict", reason: "stream_epoch_not_active" };
    }

    const committedEvents = this.committedEventsByStream.get(sKey);
    const alreadyCommitted = committedEvents?.get(input.eventId);
    if (alreadyCommitted) {
      if (alreadyCommitted.payloadDigest === input.payloadDigest) {
        return {
          status: "already_committed",
          sequence: alreadyCommitted.sequence,
          commitId: alreadyCommitted.commitId,
        };
      }
      return { status: "conflict", reason: "event_id_payload_mismatch" };
    }

    let metaMap = this.ingestedMetaByStream.get(sKey);
    if (!metaMap) {
      metaMap = new Map();
      this.ingestedMetaByStream.set(sKey, metaMap);
    }
    const existingMeta = metaMap.get(input.eventId);
    if (existingMeta) {
      if (existingMeta.payloadDigest === input.payloadDigest) {
        return {
          status: "duplicate",
          sequence: existingMeta.sequence,
          grantGeneration: existingMeta.grantGeneration,
          state: existingMeta.state,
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
    for (const item of metaMap.values()) {
      if (item.sequence === sequence) {
        return { status: "conflict", reason: "sequence_already_claimed" };
      }
    }

    // P1-R3-2: Validate backpressure/acceptance using EXACT claimed sequence BEFORE persisting!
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

    const meta: IngestedEventMeta = {
      coords: structuredClone(input.coords),
      eventId: input.eventId,
      sequence,
      intent: input.intent,
      authority: input.authority,
      grantId: input.grantId,
      grantGeneration: grantCheck.grant.generation,
      sourceKind: input.sourceKind,
      payloadDigest: input.payloadDigest,
      state: "pending",
      scopedClaimKey: input.scopedClaimKey ? structuredClone(input.scopedClaimKey) : null,
      baseRevisionId: input.baseRevisionId ?? null,
      replayLocator: input.replayLocator ? structuredClone(input.replayLocator) : null,
      boundObjectId: input.boundObjectId ?? null,
      observedAt: input.nowMs,
    };
    metaMap.set(input.eventId, meta);

    this.streams.set(sKey, {
      ...stream,
      lastIngestedSeq: Math.max(stream.lastIngestedSeq, sequence),
      updatedAt: input.nowMs,
    });

    return {
      status: "claimed",
      sequence,
      grantGeneration: grantCheck.grant.generation,
    };
  }

  releaseUncommittedIngestClaim(
    coords: WorkspaceCoordinates,
    eventId: string,
    sequence: number,
  ): boolean {
    const sKey = coordinatesKey(coords);
    const metaMap = this.ingestedMetaByStream.get(sKey);
    const stream = this.streams.get(sKey);
    if (!metaMap || !stream) return false;
    const existing = metaMap.get(eventId);
    if (!existing || existing.state !== "pending" || existing.sequence !== sequence) {
      return false;
    }
    let maxOtherSeq = stream.contiguousCursor;
    for (const [id, item] of metaMap.entries()) {
      if (id !== eventId && item.sequence > maxOtherSeq) {
        maxOtherSeq = item.sequence;
      }
    }
    if (maxOtherSeq > sequence) {
      // Never leave a bare missing hole if a higher sequence already exists!
      metaMap.set(eventId, { ...existing, state: "rejected_backpressure", replayLocator: null });
      return true;
    }
    metaMap.delete(eventId);
    this.streams.set(sKey, { ...stream, lastIngestedSeq: maxOtherSeq });
    return true;
  }

  markTurnEventsExpired(
    coords: WorkspaceCoordinates,
    eventIds: readonly string[],
    nowMs: number,
  ): MarkTurnExpiredResult {
    if (eventIds.length === 0) return { ok: true, updatedCount: 0 };
    const sKey = coordinatesKey(coords);
    const metaMap = this.ingestedMetaByStream.get(sKey);
    if (!metaMap) return { ok: true, updatedCount: 0 };
    let updatedCount = 0;
    for (const eventId of eventIds) {
      const existing = metaMap.get(eventId);
      if (existing && existing.state === "pending") {
        metaMap.set(eventId, { ...existing, state: "expired_turn", observedAt: nowMs });
        updatedCount += 1;
      }
    }
    return { ok: true, updatedCount };
  }

  listIngestedMeta(coords: WorkspaceCoordinates): readonly IngestedEventMeta[] {
    const metaMap = this.ingestedMetaByStream.get(coordinatesKey(coords));
    if (!metaMap) return [];
    return [...metaMap.values()]
      .sort((a, b) => a.sequence - b.sequence)
      .map((item) => structuredClone(item));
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
  }):
    | { readonly ok: true; readonly view: ReadViewHandle }
    | { readonly ok: false; readonly status: "denied" | "revoked" | "unavailable"; readonly reason: string } {
    const grantCheck = this.validateGrant({
      grantId: input.grantId,
      principal: input.principal,
      projectNamespace: input.coords.projectNamespace,
      requiredPurpose: input.requiredPurpose,
      destination: input.destination,
      nowMs: input.nowMs,
    });
    if (!grantCheck.ok) {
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
        return { ok: false, status: extraCheck.status, reason: extraCheck.reason };
      }
    }

    const key = coordinatesKey(input.coords);
    const stream = this.streams.get(key);
    if (!stream) {
      return { ok: false, status: "unavailable", reason: "stream_epoch_not_found" };
    }

    const allowedScopes = new Set<DurableScope>(input.allowedScopes ?? ["project", "personal", "team"]);
    const latestSnapshot = this.getLatestSnapshot(input.coords);
    const activeByScopeKey = new Map<string, NoteRevisionRecord>();

    const deliveryContext: SourceGrantDeliveryContext = {
      destination: input.destination ?? grantCheck.grant.destination,
      requiredPurposes: Array.from(
        new Set<GrantPurpose>([input.requiredPurpose, ...(input.requiredDeliveryPurposes ?? [])]),
      ),
      callerAllowedSourceKinds: grantCheck.grant.sourceBounds.allowedSourceKinds,
      callerAllowedPathPrefixes: grantCheck.grant.sourceBounds.allowedPathPrefixes,
    };

    const getArtifactBindingsFor = (revId: string): RevisionArtifactBinding[] =>
      (this.evidenceByRevision.get(revId) ?? []).map((e) => ({
        edgeId: e.edgeId,
        sourceKind: e.sourceKind,
        outcome: e.outcome,
        boundObjectId: e.boundObjectId,
        boundObjectVersion: e.boundObjectVersion,
        contentIdentity: e.contentIdentity ?? null,
        worktreeId: e.worktreeId ?? null,
        exactLocator: e.exactLocator ?? null,
        dependencyInvalidated: Boolean(e.dependencyInvalidated),
        invalidationReason: e.invalidationReason ?? null,
      }));

    const canReadRevision = (rev: NoteRevisionRecord, lc: RecallLifecycleRecord): boolean => {
      if (!allowedScopes.has(rev.scope)) return false;
      if (lc.retentionState === "revoked" || lc.retentionState === "erased") return false;
      const bindings = getArtifactBindingsFor(rev.revisionId);
      const boundPaths = extractBoundPathsFromArtifactBindings(
        bindings,
        rev.provenance.sourceKind,
        rev.provenance.sourceRef,
      );
      if (
        !this.isSourceGrantActive(rev.grantId, rev.grantGeneration, input.nowMs, {
          ...deliveryContext,
          sourceKind: rev.provenance.sourceKind,
          boundPaths,
        })
      ) {
        return false;
      }
      return true;
    };

    const isProposalRejection = (rev: NoteRevisionRecord): boolean => {
      if (rev.validity !== "superseded" || !rev.supersededTargetRevisionId) {
        return false;
      }
      const target = this.revisions.get(rev.supersededTargetRevisionId);
      return (
        target !== undefined &&
        target.projectNamespace === input.coords.projectNamespace &&
        (target.validity === "proposed" || target.trustTier === "auto")
      );
    };

    const fromSnapshotKeys = new Set<string>();
    for (const revId of latestSnapshot?.revisionSet ?? []) {
      const rev = this.revisions.get(revId);
      const lc = this.lifecycles.get(revId);
      if (!rev || !lc || !canReadRevision(rev, lc)) continue;
      if (input.excludeSourceRef !== undefined && rev.provenance.sourceRef === input.excludeSourceRef) {
        continue;
      }
      if (isProposalRejection(rev)) continue;
      const sk = `${rev.scope}\u0000${rev.claimKey}`;
      const existing = activeByScopeKey.get(sk);
      if (existing && trustTierPrecedence(rev.trustTier) < trustTierPrecedence(existing.trustTier)) {
        continue;
      }
      activeByScopeKey.set(sk, rev);
      fromSnapshotKeys.add(sk);
    }

    const supersededIds = new Set<string>();
    for (const rev of this.revisions.values()) {
      if (
        rev.projectNamespace === input.coords.projectNamespace &&
        rev.supersededTargetRevisionId &&
        (input.excludeSourceRef === undefined || rev.provenance.sourceRef !== input.excludeSourceRef)
      ) {
        supersededIds.add(rev.supersededTargetRevisionId);
      }
    }

    const lateParkedOnlyRevisionIds = new Set<string>();
    for (const [otherKey, otherStream] of this.streams.entries()) {
      if (otherKey === key) continue;
      if (otherStream.coords.projectNamespace !== input.coords.projectNamespace) continue;
      if (otherStream.status !== "parked") continue;
      const otherSnaps = this.snapshotsByStream.get(otherKey) ?? [];
      for (const snap of otherSnaps) {
        if (snap.createdAt > otherStream.updatedAt) {
          for (const revId of snap.revisionSet) {
            const rev = this.revisions.get(revId);
            if (rev && rev.createdAt > otherStream.updatedAt) {
              lateParkedOnlyRevisionIds.add(revId);
            }
          }
        }
      }
    }

    const projectRevisions: NoteRevisionRecord[] = [];
    for (const rev of this.revisions.values()) {
      if (
        rev.projectNamespace === input.coords.projectNamespace &&
        (input.excludeSourceRef === undefined || rev.provenance.sourceRef !== input.excludeSourceRef)
      ) {
        projectRevisions.push(rev);
      }
    }
    projectRevisions.sort((a, b) => a.createdAt - b.createdAt);

    for (const rev of projectRevisions) {
      if (supersededIds.has(rev.revisionId)) continue;
      if (lateParkedOnlyRevisionIds.has(rev.revisionId)) continue;
      if (isProposalRejection(rev)) continue;
      const lc = this.lifecycles.get(rev.revisionId);
      if (!lc || !canReadRevision(rev, lc)) continue;
      const sk = `${rev.scope}\u0000${rev.claimKey}`;
      const existing = activeByScopeKey.get(sk);
      if (!existing) {
        activeByScopeKey.set(sk, rev);
        continue;
      }
      const existingRank = trustTierPrecedence(existing.trustTier);
      const revRank = trustTierPrecedence(rev.trustTier);
      if (revRank > existingRank) {
        activeByScopeKey.set(sk, rev);
        fromSnapshotKeys.delete(sk);
        continue;
      }
      if (revRank < existingRank) {
        continue;
      }
      if (!fromSnapshotKeys.has(sk)) {
        activeByScopeKey.set(sk, rev);
      }
    }

    // Lightweight index header ONLY (no eager detail/evidence hydration!).
    const revisionIndex: RevisionIndexEntry[] = [];
    const lifecycles = new Map<string, RecallLifecycleRecord>();
    for (const rev of activeByScopeKey.values()) {
      const lc = this.lifecycles.get(rev.revisionId)!;
      revisionIndex.push({
        revisionId: rev.revisionId,
        scope: rev.scope,
        projectNamespace: rev.projectNamespace,
        claimKey: rev.claimKey,
        kind: rev.kind,
        validity: rev.validity,
        trustTier: rev.trustTier,
        label: rev.effectiveContent.label,
        tags: [...rev.effectiveContent.tags],
        applicability: rev.applicability,
        sourceKind: rev.provenance.sourceKind,
        sourceRef: rev.provenance.sourceRef,
        grantId: rev.grantId,
        grantGeneration: rev.grantGeneration,
        createdAt: rev.createdAt,
        hasEntryMeta: Boolean(rev.strategy?.startsWith(ENTRY_TRUST_HEADER_PREFIX)),
        artifactBindings: getArtifactBindingsFor(rev.revisionId),
      });
      lifecycles.set(rev.revisionId, structuredClone(lc));
    }

    const openConflicts = this.listOpenConflicts(input.coords)
      .map((conflict) => ({
        ...conflict,
        proposals: conflict.proposals.filter((prop) => {
          const propLc = this.lifecycles.get(prop.proposedRevision.revisionId);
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

    const pinId = `pin-${this.nextPinSeq++}`;
    this.readerPins.set(pinId, { coordsKey: key, snapshotRevision: stream.snapshotRevision });

    const view: ReadViewHandle = {
      pinId,
      coords: structuredClone(stream.coords),
      principal: input.principal,
      grantId: grantCheck.grant.grantId,
      grantGeneration: grantCheck.grant.generation,
      snapshotRevision: stream.snapshotRevision,
      contiguousCursor: stream.contiguousCursor,
      lastIngestedSeq: stream.lastIngestedSeq,
      cacheGeneration: this.getCacheGeneration(input.coords.projectNamespace),
      workspaceAnchor: structuredClone(stream.workspaceAnchor),
      revisionIndex,
      lifecycles,
      openConflicts,
      replayStubs: this.listReplayStubs(input.coords),
      ingestedMeta: this.listIngestedMeta(input.coords),
      coverageGaps: [],
    };
    return { ok: true, view };
  }

  releaseReadView(pinId: string): void {
    this.readerPins.delete(pinId);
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

    // 1. Live grant check FIRST.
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

    const sKey = coordinatesKey(request.coords);
    const stream = this.streams.get(sKey);
    if (!stream || stream.status === "closed") {
      return { status: "conflict", reason: "stream_epoch_mismatch" };
    }

    // 2. Idempotency check by commitId.
    const receiptKey = `${sKey}\u0000${request.commitId}`;
    const existingReceipt = this.receiptsByStreamCommit.get(receiptKey);
    if (existingReceipt) {
      if (existingReceipt.payloadDigest === request.payloadDigest) {
        return { status: "already_applied", receipt: structuredClone(existingReceipt) };
      }
      return {
        status: "conflict",
        reason: "idempotency_payload_mismatch",
        currentSnapshotRevision: stream.snapshotRevision,
        currentCursor: stream.contiguousCursor,
      };
    }

    // 3. Per-event ID idempotency / content-tamper check across restarts & re-batching.
    const committedEvents = this.committedEventsByStream.get(sKey) ?? new Map<string, CommittedEventEntry>();
    if (request.dispositions.length === 0) {
      return {
        status: "conflict",
        reason: "non_contiguous_prefix",
        currentSnapshotRevision: stream.snapshotRevision,
        currentCursor: stream.contiguousCursor,
      };
    }

    let committedCount = 0;
    const priorCommitIds = new Set<string>();
    for (const disp of request.dispositions) {
      const prior = committedEvents.get(disp.eventId);
      const incomingDigest = request.eventPayloadDigests[disp.eventId];
      if (prior) {
        if (incomingDigest !== undefined && prior.payloadDigest !== incomingDigest) {
          return {
            status: "conflict",
            reason: "event_id_payload_mismatch",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }
        committedCount += 1;
        priorCommitIds.add(prior.commitId);
      }
    }

    if (committedCount === request.dispositions.length) {
      let allDispositionsEquivalent = true;
      let latestCoveringReceipt: CommitReceiptRecord | null = null;

      for (const priorCid of priorCommitIds) {
        const priorReceipt = this.receiptsByStreamCommit.get(`${sKey}\u0000${priorCid}`);
        if (!priorReceipt) {
          allDispositionsEquivalent = false;
          break;
        }
        if (
          !latestCoveringReceipt ||
          priorReceipt.publishedSnapshotRevision > latestCoveringReceipt.publishedSnapshotRevision
        ) {
          latestCoveringReceipt = priorReceipt;
        }
      }

      if (allDispositionsEquivalent && latestCoveringReceipt) {
        for (const disp of request.dispositions) {
          const priorEntry = committedEvents.get(disp.eventId)!;
          const priorReceipt = this.receiptsByStreamCommit.get(`${sKey}\u0000${priorEntry.commitId}`);
          const priorDisp = priorReceipt?.dispositions.find((d) => d.eventId === disp.eventId);
          if (
            !priorDisp ||
            priorDisp.sequence !== disp.sequence ||
            priorDisp.kind !== disp.kind ||
            (priorDisp.publishedRevisionId ?? null) !== (disp.publishedRevisionId ?? null)
          ) {
            allDispositionsEquivalent = false;
            break;
          }
        }
      }

      if (allDispositionsEquivalent && latestCoveringReceipt) {
        return { status: "already_applied", receipt: structuredClone(latestCoveringReceipt) };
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
      const existingLc = this.lifecycles.get(rev.revisionId);
      if (existingLc?.retentionState === "erased") {
        return {
          status: "conflict",
          reason: "cannot_resurrect_erased_revision",
          currentSnapshotRevision: stream.snapshotRevision,
          currentCursor: stream.contiguousCursor,
        };
      }
    }

    // 5b. Phase 1b pre-conflict supersession validation — validates full originating event identity,
    // sequence, payloadDigest, active source grant/bounds, entry-kind scope, and pre-written proofs
    // BEFORE Step 6 can record any ConflictRecord!
    const preMetaMap = this.ingestedMetaByStream.get(sKey);
    const preMetaBySeq = new Map<number, IngestedEventMeta>();
    if (preMetaMap) {
      for (const item of preMetaMap.values()) {
        preMetaBySeq.set(item.sequence, item);
      }
    }
    const preCheck = validateSupersessionPreConflict({
      coords: request.coords,
      projectNamespace: request.coords.projectNamespace,
      newRevisions: request.newRevisions,
      newEvidenceEdges: request.newEvidenceEdges,
      dispositions: request.dispositions,
      eventPayloadDigests: request.eventPayloadDigests,
      lookupRevision: (id) => this.revisions.get(id) ?? null,
      lookupLifecycle: (id) => this.lifecycles.get(id) ?? null,
      lookupEvidenceForRevision: (id) => this.evidenceByRevision.get(id) ?? [],
      lookupIngestedEventById: (eventId) => preMetaMap?.get(eventId) ?? null,
      lookupIngestedEventBySequence: (sequence) => preMetaBySeq.get(sequence) ?? null,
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
      const competing = this.findCompetingReplacement(
        request.coords.projectNamespace,
        incoming.scope,
        incoming.claimKey,
        baseRevId,
        incoming,
      );
      if (competing) {
        const conflict = this.recordCompetingConflict(
          request.coords,
          incoming,
          competing,
          baseRevId,
          request.writerId,
          request.commitId,
          request.dispositions[0]!.eventId,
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

    // 6b. Phase 1b active-head supersession check (strictly AFTER Step 6 inside commit).
    if (request.newRevisions.some((r) => Boolean(r.supersededTargetRevisionId))) {
      const currentActiveIds = this.collectActiveHeadIds(request.coords);
      const headCheck = validateSupersessionActiveHead({
        newRevisions: request.newRevisions,
        activeRevisionIds: currentActiveIds,
        findActiveHeadForScopeClaim: (scope, claimKey) =>
          this.findActiveHeadForScopeClaim(
            request.coords.projectNamespace,
            scope,
            claimKey,
            currentActiveIds,
          ),
      });
      if (!headCheck.ok) {
        if (headCheck.kind === "competing_with_active_head") {
          const conflict = this.recordCompetingConflict(
            request.coords,
            headCheck.incoming,
            headCheck.activeHead,
            headCheck.targetRevisionId,
            request.writerId,
            request.commitId,
            request.dispositions[0]!.eventId,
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

    // 7. Compare-and-swap on snapshotRevision.
    if (stream.snapshotRevision !== request.expectedSnapshotRevision) {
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

    const sorted = [...request.dispositions].sort((a, b) => a.sequence - b.sequence);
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
    const metaMap = this.ingestedMetaByStream.get(sKey);
    const metaBySeq = new Map<number, IngestedEventMeta>();
    if (metaMap) {
      for (const item of metaMap.values()) {
        metaBySeq.set(item.sequence, item);
      }
    }
    for (const disp of sorted) {
      const claimedAtSeq = metaBySeq.get(disp.sequence);
      const claimedById = metaMap?.get(disp.eventId);
      const incomingDigest = request.eventPayloadDigests[disp.eventId];

      if (claimedAtSeq) {
        if (claimedAtSeq.eventId !== disp.eventId) {
          return {
            status: "conflict",
            reason: "claimed_event_identity_mismatch",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }
        if (incomingDigest === undefined || claimedAtSeq.payloadDigest !== incomingDigest) {
          return {
            status: "conflict",
            reason: "event_id_payload_mismatch",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }
        if (
          !this.isSourceGrantActive(
            claimedAtSeq.grantId,
            claimedAtSeq.grantGeneration,
            request.nowMs,
            {
              projectNamespace: request.coords.projectNamespace,
              sourceKind: claimedAtSeq.sourceKind,
              boundPaths: claimedAtSeq.boundObjectId ? [claimedAtSeq.boundObjectId] : undefined,
            },
          )
        ) {
          return { status: "revoked", reason: "consumed_event_source_grant_inactive" };
        }
      } else {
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
        if (incomingDigest === undefined || claimedById.payloadDigest !== incomingDigest) {
          return {
            status: "conflict",
            reason: "event_id_payload_mismatch",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }
      }
    }

    // 10. Validate lifecycle mapping, project ownership, path bounds & durable targets (P1-R3-1 & R2-1B-1).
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
      if (this.revisions.has(rev.revisionId)) {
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
          this.revisions.get(disp.publishedRevisionId) ??
          null;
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
          let alreadySuperseded = false;
          for (const existingRev of this.revisions.values()) {
            if (
              existingRev.projectNamespace === request.coords.projectNamespace &&
              existingRev.supersededTargetRevisionId === targetRev.revisionId &&
              this.lifecycles.get(existingRev.revisionId)?.retentionState === "active"
            ) {
              alreadySuperseded = true;
              break;
            }
          }
          if (alreadySuperseded) {
            return {
              status: "conflict",
              reason: "inherited_open_question_superseded",
              currentSnapshotRevision: stream.snapshotRevision,
              currentCursor: stream.contiguousCursor,
            };
          }
        }
        const targetLc =
          lifecycleByRev.get(targetRev.revisionId) ??
          this.lifecycles.get(targetRev.revisionId) ??
          null;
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
        let foundConflict: ConflictRecord | null = null;
        for (const list of this.conflictsByStream.values()) {
          const hit = list.find((c) => c.conflictId === disp.conflictId);
          if (hit) {
            foundConflict = hit;
            break;
          }
        }
        if (!foundConflict) {
          return {
            status: "conflict",
            reason: "missing_recorded_conflict_target",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }
        if (
          foundConflict.coords.projectNamespace !== request.coords.projectNamespace ||
          coordinatesKey(foundConflict.coords) !== coordinatesKey(request.coords)
        ) {
          return { status: "denied", reason: "recorded_conflict_out_of_scope" };
        }
        if (foundConflict.status !== "open") {
          return {
            status: "conflict",
            reason: "recorded_conflict_not_open",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }
        if (foundConflict.proposals.length === 0) {
          return {
            status: "conflict",
            reason: "recorded_conflict_empty_proposals",
            currentSnapshotRevision: stream.snapshotRevision,
            currentCursor: stream.contiguousCursor,
          };
        }
        const hasActiveProposalGrant = foundConflict.proposals.some((proposal) =>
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

    // 10b. Validate ALL incoming revisions atomically BEFORE mutating any in-memory maps.
    const preparedRevisions: NoteRevisionRecord[] = [];
    for (const rev of request.newRevisions) {
      const normalized = validateAndNormalizeRevisionForStorage(rev);
      const projectedStrategy =
        rev.strategy ?? projectEntryTrustHeaderFromDetail(rev.effectiveContent.detail);
      const cloned = structuredClone(rev);
      preparedRevisions.push({
        ...cloned,
        ...(projectedStrategy !== null && rev.strategy === undefined ? { strategy: projectedStrategy } : {}),
        level: normalized.level,
        lang: normalized.lang,
        contentHash: normalized.contentHash,
      });
    }

    for (const storedRev of preparedRevisions) {
      const lc = lifecycleByRev.get(storedRev.revisionId)!;
      if (lc.mandatory && storedRev.trustTier !== "confirmed") {
        throw new Error("lifecycle.mandatory_requires_confirmed_tier");
      }
    }

    // 11. Atomic in-memory commit.
    const prevSnapshot = this.getLatestSnapshot(request.coords);
    const activeSet = new Set<string>(prevSnapshot?.revisionSet ?? []);
    const depSet = new Set<string>(prevSnapshot?.dependencySet ?? []);

    for (const storedRev of preparedRevisions) {
      this.revisions.set(storedRev.revisionId, storedRev);
      const lc = lifecycleByRev.get(storedRev.revisionId)!;
      this.upsertLifecycleInTx(lc);
      if (storedRev.supersededTargetRevisionId) {
        activeSet.delete(storedRev.supersededTargetRevisionId);
      }
      activeSet.add(storedRev.revisionId);
    }
    for (const qid of inheritedQuestionIds) {
      activeSet.add(qid);
    }

    for (const edge of request.newEvidenceEdges) {
      const boundEdge: EvidenceEdgeRecord =
        isArtifactSourceKind(edge.sourceKind) && edge.worktreeId === undefined
          ? { ...edge, worktreeId: request.coords.worktreeId }
          : edge;
      const list = this.evidenceByRevision.get(boundEdge.targetRevisionId) ?? [];
      list.push(structuredClone(boundEdge));
      this.evidenceByRevision.set(boundEdge.targetRevisionId, list);
      depSet.add(boundEdge.edgeId);
    }

    const nextRevision = stream.snapshotRevision + 1;
    const nextCursor = sorted[sorted.length - 1]!.sequence;
    const updatedStream: StreamEpochRecord = {
      ...stream,
      snapshotRevision: nextRevision,
      contiguousCursor: nextCursor,
      lastIngestedSeq: Math.max(stream.lastIngestedSeq, nextCursor),
      workspaceAnchor:
        request.workspaceAnchor !== undefined
          ? structuredClone(request.workspaceAnchor)
          : stream.workspaceAnchor,
      updatedAt: stream.status === "parked" ? stream.updatedAt : request.nowMs,
    };
    this.streams.set(sKey, updatedStream);

    const snapshot: SnapshotRecord = {
      schemaVersion: 1,
      coords: structuredClone(request.coords),
      snapshotRevision: nextRevision,
      contiguousCursor: nextCursor,
      revisionSet: [...activeSet],
      dependencySet: [...depSet],
      commitId: request.commitId,
      grantId: request.grantId,
      grantGeneration: grantCheck.grant.generation,
      workspaceAnchor: structuredClone(updatedStream.workspaceAnchor),
      localProbe: request.localProbe ? structuredClone(request.localProbe) : null,
      createdAt: request.nowMs,
    };
    const snapshots = this.snapshotsByStream.get(sKey) ?? [];
    snapshots.push(snapshot);
    this.snapshotsByStream.set(sKey, snapshots);

    const receipt: CommitReceiptRecord = {
      coords: structuredClone(request.coords),
      commitId: request.commitId,
      payloadDigest: request.payloadDigest,
      publishedSnapshotRevision: nextRevision,
      publishedCursor: nextCursor,
      dispositions: structuredClone(sorted),
      eventIds: sorted.map((d) => d.eventId),
      grantId: request.grantId,
      grantGeneration: grantCheck.grant.generation,
      createdAt: request.nowMs,
    };
    this.receiptsByStreamCommit.set(receiptKey, receipt);

    if (!this.committedEventsByStream.has(sKey)) {
      this.committedEventsByStream.set(sKey, committedEvents);
    }
    for (const disp of sorted) {
      committedEvents.set(disp.eventId, {
        eventId: disp.eventId,
        commitId: request.commitId,
        payloadDigest: request.eventPayloadDigests[disp.eventId] ?? request.payloadDigest,
        sequence: disp.sequence,
      });
    }

    if (metaMap) {
      for (const disp of sorted) {
        const meta = metaMap.get(disp.eventId);
        if (meta) {
          metaMap.set(disp.eventId, { ...meta, state: "settled" });
        }
      }
    }

    return {
      status: "published",
      receipt: structuredClone(receipt),
      snapshot: structuredClone(snapshot),
    };
  }

  getLatestSnapshot(coords: WorkspaceCoordinates): SnapshotRecord | null {
    const list = this.snapshotsByStream.get(coordinatesKey(coords));
    if (!list || list.length === 0) return null;
    return structuredClone(list[list.length - 1]!);
  }

  getCommitReceipt(coords: WorkspaceCoordinates, commitId: string): CommitReceiptRecord | null {
    const receipt = this.receiptsByStreamCommit.get(`${coordinatesKey(coords)}\u0000${commitId}`);
    return receipt ? structuredClone(receipt) : null;
  }

  getRevision(revisionId: string): NoteRevisionRecord | null {
    const rev = this.revisions.get(revisionId);
    return rev ? structuredClone(rev) : null;
  }

  isRevisionSuperseded(projectNamespace: string, revisionId: string): boolean {
    for (const rev of this.revisions.values()) {
      if (rev.projectNamespace === projectNamespace && rev.supersededTargetRevisionId === revisionId) {
        return true;
      }
    }
    return false;
  }

  evaluateRevisionTrust(
    revisionId: string,
    coords: WorkspaceCoordinates,
    nowMs: number,
    options?: { readonly includeDetailBody?: boolean },
  ): RevisionTrustEvaluation | null {
    const rev = this.revisions.get(revisionId);
    if (!rev) return null;
    if (options?.includeDetailBody) {
      const edges = this.evidenceByRevision.get(revisionId) ?? [];
      const hasPhase1bMarker =
        Boolean(rev.strategy?.startsWith(ENTRY_TRUST_HEADER_PREFIX)) ||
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

    // Strict N01 metadata-only evaluation: NEVER touches `effectiveContent.detail` or `edge.outcomeDetail`.
    const parsedHeader = parseEntryTrustHeader(rev.strategy);
    const needsArtifactEdges =
      isArtifactSourceKind(rev.provenance.sourceKind) &&
      (parsedHeader.kind === "absent" ||
        (parsedHeader.kind === "valid" &&
          (parsedHeader.header.entryKind === "verified_fact" ||
            parsedHeader.header.entryKind === "worked_error")));
    const artifactEdges: LightweightArtifactEdgeMeta[] = needsArtifactEdges
      ? (this.evidenceByRevision.get(revisionId) ?? []).map((e) => ({
          targetRevisionId: e.targetRevisionId,
          projectNamespace: e.projectNamespace,
          sourceKind: e.sourceKind,
          outcome: e.outcome,
          boundObjectId: e.boundObjectId,
          boundObjectVersion: e.boundObjectVersion,
          grantId: e.grantId,
          grantGeneration: e.grantGeneration,
          dependencyInvalidated: Boolean(e.dependencyInvalidated),
        }))
      : [];
    const trustState =
      parsedHeader.kind !== "absent"
        ? this.loadPersistedTrustState()
        : { executionReceipts: [], entryVerdicts: {}, trustedDecisions: {} };
    return evaluateRevisionTrustFromMetadata({
      meta: {
        revisionId: rev.revisionId,
        projectNamespace: rev.projectNamespace,
        claimKey: rev.claimKey,
        kind: rev.kind,
        validity: rev.validity,
        trustTier: rev.trustTier,
        sourceKind: rev.provenance.sourceKind,
        grantId: rev.grantId,
        grantGeneration: rev.grantGeneration,
        author: rev.author,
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

  private collectActiveHeadIds(coords: WorkspaceCoordinates): Set<string> {
    const active = new Set<string>();
    const prevSnap = this.getLatestSnapshot(coords);
    for (const id of prevSnap?.revisionSet ?? []) {
      active.add(id);
    }
    for (const snaps of this.snapshotsByStream.values()) {
      if (snaps.length === 0) continue;
      const latest = snaps[snaps.length - 1]!;
      if (latest.coords.projectNamespace !== coords.projectNamespace) continue;
      for (const id of latest.revisionSet) {
        active.add(id);
      }
    }
    for (const rev of this.revisions.values()) {
      if (rev.projectNamespace === coords.projectNamespace && rev.supersededTargetRevisionId) {
        active.delete(rev.supersededTargetRevisionId);
      }
    }
    return active;
  }

  private findActiveHeadForScopeClaim(
    projectNamespace: string,
    scope: DurableScope,
    claimKey: string,
    activeIds: ReadonlySet<string>,
  ): NoteRevisionRecord | null {
    let best: NoteRevisionRecord | null = null;
    for (const rev of this.revisions.values()) {
      if (
        rev.projectNamespace === projectNamespace &&
        rev.scope === scope &&
        rev.claimKey === claimKey &&
        activeIds.has(rev.revisionId)
      ) {
        if (!best || rev.createdAt >= best.createdAt) {
          best = rev;
        }
      }
    }
    return best ? structuredClone(best) : null;
  }

  getRevisionAuthMeta(revisionId: string): RevisionAuthMeta | null {
    const rev = this.revisions.get(revisionId);
    if (!rev) return null;
    const artifactBindings: RevisionArtifactBinding[] = (
      this.evidenceByRevision.get(revisionId) ?? []
    ).map((e) => ({
      edgeId: e.edgeId,
      sourceKind: e.sourceKind,
      outcome: e.outcome,
      boundObjectId: e.boundObjectId,
      boundObjectVersion: e.boundObjectVersion,
      contentIdentity: e.contentIdentity ?? null,
      worktreeId: e.worktreeId ?? null,
      exactLocator: e.exactLocator ?? null,
      dependencyInvalidated: Boolean(e.dependencyInvalidated),
      invalidationReason: e.invalidationReason ?? null,
    }));
    return {
      revisionId: rev.revisionId,
      scope: rev.scope,
      projectNamespace: rev.projectNamespace,
      claimKey: rev.claimKey,
      sourceKind: rev.provenance.sourceKind,
      sourceRef: rev.provenance.sourceRef,
      grantId: rev.grantId,
      grantGeneration: rev.grantGeneration,
      hasEntryMeta: Boolean(rev.strategy?.startsWith(ENTRY_TRUST_HEADER_PREFIX)),
      artifactBindings,
    };
  }

  getRevisionProjection(
    revisionId: string,
    level: RecallLevel,
    nowMs: number,
    deliveryContext?: SourceGrantDeliveryContext,
  ): RevisionProjection | null {
    const rev = this.revisions.get(revisionId);
    if (!rev) return null;

    if (level === "cue") {
      this.cueReads += 1;
      return {
        revisionId: rev.revisionId,
        scope: rev.scope,
        projectNamespace: rev.projectNamespace,
        claimKey: rev.claimKey,
        kind: rev.kind,
        validity: rev.validity,
        trustTier: rev.trustTier,
        sourceKind: rev.provenance.sourceKind,
        grantId: rev.grantId,
        grantGeneration: rev.grantGeneration,
        level: "cue",
        label: rev.effectiveContent.label,
        hasEntryMeta: Boolean(rev.strategy?.startsWith(ENTRY_TRUST_HEADER_PREFIX)),
        bodyRead: false,
      };
    }

    if (level === "summary") {
      this.summaryReads += 1;
      return {
        revisionId: rev.revisionId,
        scope: rev.scope,
        projectNamespace: rev.projectNamespace,
        claimKey: rev.claimKey,
        kind: rev.kind,
        validity: rev.validity,
        trustTier: rev.trustTier,
        sourceKind: rev.provenance.sourceKind,
        grantId: rev.grantId,
        grantGeneration: rev.grantGeneration,
        level: "summary",
        label: rev.effectiveContent.label,
        summary: rev.effectiveContent.summary,
        conditions: rev.effectiveContent.conditions,
        applicability: rev.applicability,
        exceptionText: rev.exceptionText ?? null,
        provenance: structuredClone(rev.provenance),
        hasEntryMeta: Boolean(rev.strategy?.startsWith(ENTRY_TRUST_HEADER_PREFIX)),
        bodyRead: false,
      };
    }

    this.detailReads += 1;
    this.evidenceReads += 1;
    const activeEvidence = (this.evidenceByRevision.get(revisionId) ?? []).filter((edge) =>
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
      trustTier: rev.trustTier,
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
      provenance: structuredClone(rev.provenance),
      evidence: structuredClone(activeEvidence),
      hasEntryMeta:
        Boolean(rev.strategy?.startsWith(ENTRY_TRUST_HEADER_PREFIX)) ||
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
    const lc = this.lifecycles.get(revisionId);
    return lc ? structuredClone(lc) : null;
  }

  getEvidenceForRevision(revisionId: string): readonly EvidenceEdgeRecord[] {
    return structuredClone(this.evidenceByRevision.get(revisionId) ?? []);
  }

  updateExposure(revisionId: string, exposure: ExposureState, nowMs: number): boolean {
    const lc = this.lifecycles.get(revisionId);
    if (!lc || lc.retentionState === "erased" || lc.retentionState === "revoked") return false;
    this.lifecycles.set(revisionId, { ...lc, exposure, updatedAt: nowMs });
    this.bumpCacheGeneration(lc.projectNamespace);
    return true;
  }

  revertNote(request: RevertNoteRequest): RevertNoteResult {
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

    const sKey = coordinatesKey(request.coords);
    const stream = this.streams.get(sKey);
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
    const receiptKey = `${sKey}\u0000${request.commitId}`;
    const existingReceipt = this.receiptsByStreamCommit.get(receiptKey);
    if (existingReceipt) {
      if (existingReceipt.payloadDigest === payloadDigest) {
        const existingRev = this.revisions.get(request.replacementRevision.revisionId);
        const snapshots = this.snapshotsByStream.get(sKey) ?? [];
        const existingSnap = snapshots.find(
          (s) => s.snapshotRevision === existingReceipt.publishedSnapshotRevision,
        );
        if (existingRev && existingSnap) {
          return {
            status: "already_applied",
            newRevision: structuredClone(existingRev),
            snapshot: structuredClone(existingSnap),
            cacheGeneration: this.getCacheGeneration(request.coords.projectNamespace),
          };
        }
      }
      return { status: "conflict", reason: "idempotency_payload_mismatch" };
    }

    const replLcExisting = this.lifecycles.get(request.replacementRevision.revisionId);
    if (replLcExisting?.retentionState === "erased") {
      return { status: "conflict", reason: "cannot_resurrect_erased_revision" };
    }
    if (this.revisions.has(request.replacementRevision.revisionId)) {
      return { status: "conflict", reason: "revision_id_conflict" };
    }

    const target = this.revisions.get(request.targetRevisionId);
    const targetLc = this.lifecycles.get(request.targetRevisionId);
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

    const replRev = request.replacementRevision;
    const normalizedRepl = validateAndNormalizeRevisionForStorage(replRev);
    const projectedReplStrategy =
      replRev.strategy ?? projectEntryTrustHeaderFromDetail(replRev.effectiveContent.detail);
    const storedReplRev: NoteRevisionRecord = {
      ...structuredClone(replRev),
      ...(projectedReplStrategy !== null && replRev.strategy === undefined
        ? { strategy: projectedReplStrategy }
        : {}),
      level: normalizedRepl.level,
      lang: normalizedRepl.lang,
      contentHash: normalizedRepl.contentHash,
    };
    if (request.replacementLifecycle.mandatory && storedReplRev.trustTier !== "confirmed") {
      throw new Error("lifecycle.mandatory_requires_confirmed_tier");
    }
    this.revisions.set(replRev.revisionId, storedReplRev);
    this.upsertLifecycleInTx(request.replacementLifecycle);
    this.lifecycles.set(request.targetRevisionId, {
      ...targetLc,
      retentionState: "invalidated",
      dependencyInvalidated: true,
      invalidationReason: `reverted_by:${request.replacementRevision.revisionId}`,
      updatedAt: request.nowMs,
    });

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
      const list = this.evidenceByRevision.get(boundEdge.targetRevisionId) ?? [];
      list.push(structuredClone(boundEdge));
      this.evidenceByRevision.set(boundEdge.targetRevisionId, list);
      depSet.add(boundEdge.edgeId);
    }

    const nextRevision = stream.snapshotRevision + 1;
    const cacheGeneration = this.bumpCacheGeneration(request.coords.projectNamespace);
    const updatedStream: StreamEpochRecord = {
      ...stream,
      snapshotRevision: nextRevision,
      cacheGeneration,
      updatedAt: request.nowMs,
    };
    this.streams.set(sKey, updatedStream);

    const snapshot: SnapshotRecord = {
      schemaVersion: 1,
      coords: structuredClone(request.coords),
      snapshotRevision: nextRevision,
      contiguousCursor: stream.contiguousCursor,
      revisionSet: [...activeSet],
      dependencySet: [...depSet],
      commitId: request.commitId,
      grantId: request.grantId,
      grantGeneration: grantCheck.grant.generation,
      workspaceAnchor: structuredClone(stream.workspaceAnchor),
      localProbe: null,
      createdAt: request.nowMs,
    };
    const snapshots = this.snapshotsByStream.get(sKey) ?? [];
    snapshots.push(snapshot);
    this.snapshotsByStream.set(sKey, snapshots);

    const receipt: CommitReceiptRecord = {
      coords: structuredClone(request.coords),
      commitId: request.commitId,
      payloadDigest,
      publishedSnapshotRevision: nextRevision,
      publishedCursor: stream.contiguousCursor,
      dispositions: [],
      eventIds: [],
      grantId: request.grantId,
      grantGeneration: grantCheck.grant.generation,
      createdAt: request.nowMs,
    };
    this.receiptsByStreamCommit.set(receiptKey, receipt);

    return {
      status: "reverted",
      newRevision: structuredClone(storedReplRev),
      snapshot: structuredClone(snapshot),
      cacheGeneration,
    };
  }

  /**
   * P1-R2-1: Strictly verify project ownership BEFORE deleting anything or scrubbing conflicts!
   * Cross-project erasure attempts return erased=false and preserve both projects untouched.
   */
  eraseRevision(input: {
    readonly revisionId: string;
    readonly projectNamespace: string;
    readonly erasureMarker: string;
    readonly nowMs: number;
  }): EraseRevisionResult {
    const rev = this.revisions.get(input.revisionId);
    const lc = this.lifecycles.get(input.revisionId);

    // Ownership guard FIRST: never allow deleting or scrubbing a revision owned by another project!
    if (
      (rev && rev.projectNamespace !== input.projectNamespace) ||
      (lc && lc.projectNamespace !== input.projectNamespace)
    ) {
      return {
        erased: false,
        logicallyInvalidated: false,
        physicalCleanupCompleted: false,
        cacheGeneration: this.getCacheGeneration(input.projectNamespace),
      };
    }

    const existsInProjectConflicts = this.hasRevisionInProjectConflicts(
      input.projectNamespace,
      input.revisionId,
    );
    if (!rev && !lc && !existsInProjectConflicts) {
      return {
        erased: false,
        logicallyInvalidated: false,
        physicalCleanupCompleted: false,
        cacheGeneration: this.getCacheGeneration(input.projectNamespace),
      };
    }

    this.revisions.delete(input.revisionId);
    this.evidenceByRevision.delete(input.revisionId);
    this.noteCorrectionsByRevision.delete(input.revisionId);
    for (const [linkKey, link] of this.noteLinksByUniqueKey.entries()) {
      if (
        link.sourceRevisionId === input.revisionId ||
        link.targetRevisionId === input.revisionId
      ) {
        this.noteLinksByUniqueKey.delete(linkKey);
      }
    }
    this.scrubErasedRevisionFromConflicts(input.projectNamespace, input.revisionId);

    if (lc) {
      this.lifecycles.set(input.revisionId, {
        ...lc,
        retentionState: "erased",
        pinned: false,
        mandatory: false,
        erasureMarker: input.erasureMarker,
        updatedAt: input.nowMs,
      });
    } else {
      this.lifecycles.set(input.revisionId, {
        revisionId: input.revisionId,
        projectNamespace: input.projectNamespace,
        scope: "project",
        exposure: "archived",
        retentionState: "erased",
        dependencyInvalidated: true,
        invalidationReason: "erased",
        erasureMarker: input.erasureMarker,
        updatedAt: input.nowMs,
        mandatory: false,
        pinned: false,
      });
    }

    const cacheGeneration = this.bumpCacheGeneration(input.projectNamespace);
    return {
      erased: true,
      logicallyInvalidated: true,
      physicalCleanupCompleted: true,
      cacheGeneration,
    };
  }

  flushPendingPhysicalCleanup(): { readonly completed: boolean } {
    return { completed: true };
  }

  /**
   * P1-R2-7 & P1-R3-4: Tracks per-edge invalidation across worktrees; verifying one worktree's edge
   * NEVER clears another worktree's still-invalidated edge on a multi-dependency revision!
   */
  invalidateArtifactDependencies(input: InvalidateEvidenceInput): InvalidateEvidenceResult {
    const invalidated = new Set<string>();
    const preserved = new Set<string>();
    let mutated = false;

    for (const [revId, edges] of this.evidenceByRevision.entries()) {
      const rev = this.revisions.get(revId);
      const lc = this.lifecycles.get(revId);
      if (!rev || !lc || rev.projectNamespace !== input.projectNamespace) continue;
      if (lc.retentionState !== "active") continue;

      const updatedEdges: EvidenceEdgeRecord[] = [];
      let relevantCount = 0;
      let revInvalidatedInThisWorktree = false;
      let verifiedEdgeCount = 0;
      let latestReason = input.reason;

      for (const edge of edges) {
        const isRelevant =
          isArtifactSourceKind(edge.sourceKind) &&
          (edge.worktreeId == null ||
            input.worktreeId == null ||
            edge.worktreeId === input.worktreeId);
        if (!isRelevant) {
          updatedEdges.push(edge);
          continue;
        }
        relevantCount += 1;

        const observedHash =
          edge.boundObjectId && input.preservedContentHashes
            ? input.preservedContentHashes[edge.boundObjectId]
            : undefined;
        const isDirtyObject =
          edge.boundObjectId && input.dirtyArtifactHashes
            ? Object.prototype.hasOwnProperty.call(input.dirtyArtifactHashes, edge.boundObjectId)
            : false;

        let edgeInvalidated = Boolean(edge.dependencyInvalidated);
        let edgeReason: string | null = edge.invalidationReason ?? null;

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
          mutated = true;
        }
        updatedEdges.push({
          ...edge,
          dependencyInvalidated: edgeInvalidated,
          invalidationReason: edgeReason,
        });
      }

      if (relevantCount === 0) continue;
      this.evidenceByRevision.set(revId, updatedEdges);

      // Recompute revision-level invalidation across ALL artifact edges (all worktrees)!
      const remainingInvalidEdge = updatedEdges.find(
        (e) => isArtifactSourceKind(e.sourceKind) && Boolean(e.dependencyInvalidated),
      );

      if (revInvalidatedInThisWorktree || remainingInvalidEdge) {
        const nextReason = revInvalidatedInThisWorktree
          ? latestReason
          : (remainingInvalidEdge?.invalidationReason ?? lc.invalidationReason ?? latestReason);
        if (!lc.dependencyInvalidated || lc.invalidationReason !== nextReason) {
          this.lifecycles.set(revId, {
            ...lc,
            dependencyInvalidated: true,
            invalidationReason: nextReason,
            updatedAt: input.nowMs,
          });
          mutated = true;
        }
        if (revInvalidatedInThisWorktree) {
          invalidated.add(revId);
        }
      } else if (verifiedEdgeCount === relevantCount && verifiedEdgeCount > 0) {
        if (lc.dependencyInvalidated) {
          this.lifecycles.set(revId, {
            ...lc,
            dependencyInvalidated: false,
            invalidationReason: null,
            updatedAt: input.nowMs,
          });
          mutated = true;
        }
        preserved.add(revId);
      }
    }

    const cacheGeneration = mutated
      ? this.bumpCacheGeneration(input.projectNamespace)
      : this.getCacheGeneration(input.projectNamespace);
    return {
      invalidatedRevisionIds: [...invalidated],
      preservedRevisionIds: [...preserved],
      cacheGeneration,
    };
  }

  getCacheGeneration(projectNamespace: string): number {
    return this.cacheGenerationByProject.get(projectNamespace) ?? 0;
  }

  recordDeliveryReceipt(receipt: DeliveryReceiptRecord): RecordDeliveryResult {
    // Content-bound idempotency digest (excludes volatile random packetId; binds prompt inputDigest + manifest + visibility + usage).
    const digest = syncCanonicalSha256({
      coords: receipt.coords,
      snapshotRevision: receipt.snapshotRevision,
      manifest: receipt.manifest,
      observedVisibility: receipt.observedVisibility,
      usage: receipt.usage,
    });
    const existing = this.deliveryReceiptsById.get(receipt.deliveryId);
    if (existing) {
      if (existing.digest === digest) {
        return { status: "already_recorded", packetId: existing.receipt.packetId };
      }
      return { status: "conflict", reason: "delivery_id_payload_mismatch" };
    }
    this.deliveryReceiptsById.set(receipt.deliveryId, {
      receipt: structuredClone(receipt),
      digest,
    });
    const key = coordinatesKey(receipt.coords);
    const list = this.deliveryReceiptIdsByStream.get(key) ?? [];
    list.push(receipt.deliveryId);
    this.deliveryReceiptIdsByStream.set(key, list);
    return { status: "recorded", packetId: receipt.packetId };
  }

  listDeliveryReceipts(coords: WorkspaceCoordinates): readonly DeliveryReceiptRecord[] {
    const ids = this.deliveryReceiptIdsByStream.get(coordinatesKey(coords)) ?? [];
    return ids
      .map((id) => this.deliveryReceiptsById.get(id)?.receipt)
      .filter((r): r is DeliveryReceiptRecord => r !== undefined)
      .map((r) => structuredClone(r));
  }

  listOpenConflicts(coords: WorkspaceCoordinates): readonly ConflictRecord[] {
    const list = this.conflictsByStream.get(coordinatesKey(coords)) ?? [];
    return structuredClone(list.filter((c) => c.status === "open"));
  }

  putNoteCorrection(correction: NoteCorrectionRecord): void {
    const list = this.noteCorrectionsByRevision.get(correction.revisionId) ?? [];
    const filtered = list.filter((c) => c.correctionId !== correction.correctionId);
    filtered.push(structuredClone(correction));
    this.noteCorrectionsByRevision.set(correction.revisionId, filtered);
  }

  listNoteLinks(): readonly NoteLinkRecord[] {
    return [...this.noteLinksByUniqueKey.values()].map((l) => structuredClone(l));
  }

  upsertRawItem(input: UpsertRawItemInput): UpsertRawItemResult {
    const nsHashKey = `${input.projectNamespace}\u0000${input.contentHash}`;
    const existingId = this.rawIdByNamespaceHash.get(nsHashKey);
    if (existingId !== undefined) {
      const existing = this.rawItemsById.get(existingId);
      if (existing) {
        const revivingFaded = existing.status === "faded";
        if (revivingFaded && this.countOpenRawItems(input.projectNamespace) >= input.maxOpenItems) {
          return { status: "ledger_full" };
        }
        const mergedTags = mergeNormalizedRawTags(existing.tags, input.tags);
        const lowerTrust = selectLowerRawSourceTrust(existing.sourceTrust, input.sourceTrust);
        const updated: RawItemRecord = {
          ...existing,
          status: revivingFaded ? "new" : existing.status,
          tags: mergedTags,
          sourceTrust: lowerTrust,
          lastSeenAt: input.nowMs,
        };
        this.rawItemsById.set(existing.rawId, updated);
        return {
          status: "ok",
          deduplicated: true,
          item: structuredClone(updated),
        };
      }
    }

    if (this.countOpenRawItems(input.projectNamespace) >= input.maxOpenItems) {
      return { status: "ledger_full" };
    }

    const normalizedTags = mergeNormalizedRawTags([], input.tags);
    const created: RawItemRecord = {
      rawId: input.rawId,
      projectNamespace: input.projectNamespace,
      sourceKind: input.sourceKind,
      sourceTrust: input.sourceTrust,
      contentHash: input.contentHash,
      evidencePointer: input.evidencePointer,
      pointerStatus: input.pointerStatus,
      pointerCheckedAt: input.pointerCheckedAt,
      tags: normalizedTags,
      status: "new",
      createdAt: input.nowMs,
      lastSeenAt: input.nowMs,
    };
    this.rawItemsById.set(created.rawId, created);
    this.rawIdByNamespaceHash.set(nsHashKey, created.rawId);
    return {
      status: "ok",
      deduplicated: false,
      item: structuredClone(created),
    };
  }

  countOpenRawItems(projectNamespace: string): number {
    let count = 0;
    for (const item of this.rawItemsById.values()) {
      if (
        item.projectNamespace === projectNamespace &&
        (item.status === "new" || item.status === "clustered")
      ) {
        count += 1;
      }
    }
    return count;
  }

  listOpenRawItems(projectNamespace: string): readonly RawItemRecord[] {
    const out: RawItemRecord[] = [];
    for (const item of this.rawItemsById.values()) {
      if (
        item.projectNamespace === projectNamespace &&
        (item.status === "new" || item.status === "clustered")
      ) {
        out.push(structuredClone(item));
      }
    }
    out.sort(
      (a, b) => a.createdAt - b.createdAt || (a.rawId < b.rawId ? -1 : a.rawId > b.rawId ? 1 : 0),
    );
    return out;
  }

  getRawItemsByIds(projectNamespace: string, rawIds: readonly string[]): readonly RawItemRecord[] {
    const out: RawItemRecord[] = [];
    const wanted = new Set(rawIds);
    for (const item of this.rawItemsById.values()) {
      if (item.projectNamespace === projectNamespace && wanted.has(item.rawId)) {
        out.push(structuredClone(item));
      }
    }
    out.sort(
      (a, b) => a.createdAt - b.createdAt || (a.rawId < b.rawId ? -1 : a.rawId > b.rawId ? 1 : 0),
    );
    return out;
  }

  updateRawItemPointers(
    projectNamespace: string,
    updates: readonly UpdateRawPointerInput[],
  ): void {
    for (const u of updates) {
      const existing = this.rawItemsById.get(u.rawId);
      if (existing && existing.projectNamespace === projectNamespace) {
        this.rawItemsById.set(u.rawId, {
          ...existing,
          pointerStatus: u.pointerStatus,
          pointerCheckedAt: u.pointerCheckedAt,
        });
      }
    }
  }

  fadeExpiredRawItems(projectNamespace: string, cutoffMs: number, _nowMs: number): number {
    let count = 0;
    for (const [rawId, item] of this.rawItemsById.entries()) {
      if (
        item.projectNamespace === projectNamespace &&
        item.status === "new" &&
        item.lastSeenAt < cutoffMs
      ) {
        this.rawItemsById.set(rawId, { ...item, status: "faded" });
        count += 1;
      }
    }
    return count;
  }

  recordCorrection(correction: NoteCorrectionRecord): void {
    const list = this.noteCorrectionsByRevision.get(correction.revisionId) ?? [];
    if (list.some((c) => c.correctionId === correction.correctionId)) {
      return;
    }
    list.push(structuredClone(correction));
    this.noteCorrectionsByRevision.set(correction.revisionId, list);
  }

  listCorrections(revisionId: string): readonly NoteCorrectionRecord[] {
    const list = this.noteCorrectionsByRevision.get(revisionId) ?? [];
    return [...list]
      .sort(
        (a, b) =>
          b.correctedAt - a.correctedAt ||
          (a.correctionId < b.correctionId ? 1 : a.correctionId > b.correctionId ? -1 : 0),
      )
      .map((c) => structuredClone(c));
  }

  listRecentCorrections(
    projectNamespace: string,
    limit: number,
  ): readonly RecentCorrectionSummary[] {
    const cap = Math.floor(limit);
    if (!Number.isFinite(cap) || cap <= 0) {
      return [];
    }
    const items: RecentCorrectionSummary[] = [];
    for (const list of this.noteCorrectionsByRevision.values()) {
      for (const c of list) {
        const rev = this.revisions.get(c.revisionId);
        const lc = this.lifecycles.get(c.revisionId);
        if (
          rev !== undefined &&
          rev.projectNamespace === projectNamespace &&
          lc !== undefined &&
          lc.projectNamespace === projectNamespace &&
          lc.retentionState === "active"
        ) {
          items.push({
            correctionId: c.correctionId,
            revisionId: c.revisionId,
            claimKey: rev.claimKey,
            field: c.field,
            correctedText: c.correctedText,
            reason: c.reason,
            correctedAt: c.correctedAt,
          });
        }
      }
    }
    items.sort(
      (a, b) =>
        b.correctedAt - a.correctedAt ||
        (a.correctionId < b.correctionId ? -1 : a.correctionId > b.correctionId ? 1 : 0),
    );
    return items.slice(0, cap);
  }

  listProtectedFieldsByRevisions(
    revisionIds: readonly string[],
  ): ReadonlyMap<string, readonly string[]> {
    const result = new Map<string, readonly string[]>();
    const MAX_CHAIN_DEPTH = 128;
    for (const startId of revisionIds) {
      const decided = new Map<string, boolean>();
      const visited = new Set<string>();
      let cursor: string | null = startId;
      let depth = 0;
      while (cursor !== null && depth < MAX_CHAIN_DEPTH && !visited.has(cursor)) {
        visited.add(cursor);
        depth += 1;
        const corrs = this.listCorrections(cursor);
        for (const c of corrs) {
          if (!decided.has(c.field)) {
            decided.set(c.field, c.protected);
          }
        }
        const rev = this.revisions.get(cursor);
        cursor = rev ? (rev.supersededTargetRevisionId ?? rev.parentRevisionId ?? null) : null;
      }
      const fields: string[] = [];
      for (const [field, isProt] of decided.entries()) {
        if (isProt) fields.push(field);
      }
      if (fields.length > 0) {
        fields.sort();
        result.set(startId, fields);
      }
    }
    return result;
  }

  listLinksBySourceRevisions(
    revisionIds: readonly string[],
  ): ReadonlyMap<string, readonly NoteLinkRecord[]> {
    const wanted = new Set(revisionIds);
    const grouped = new Map<string, NoteLinkRecord[]>();
    for (const link of this.noteLinksByUniqueKey.values()) {
      if (!wanted.has(link.sourceRevisionId)) continue;
      const list = grouped.get(link.sourceRevisionId) ?? [];
      list.push(structuredClone(link));
      grouped.set(link.sourceRevisionId, list);
    }
    for (const list of grouped.values()) {
      list.sort(
        (a, b) =>
          a.createdAt - b.createdAt || (a.linkId < b.linkId ? -1 : a.linkId > b.linkId ? 1 : 0),
      );
    }
    return grouped;
  }

  listSupersedingRevisions(
    projectNamespace: string,
    targetRevisionId: string,
  ): readonly NoteRevisionRecord[] {
    const out: NoteRevisionRecord[] = [];
    for (const rev of this.revisions.values()) {
      if (
        rev.projectNamespace === projectNamespace &&
        rev.supersededTargetRevisionId === targetRevisionId
      ) {
        out.push(structuredClone(rev));
      }
    }
    out.sort(
      (a, b) =>
        a.createdAt - b.createdAt ||
        (a.revisionId < b.revisionId ? -1 : a.revisionId > b.revisionId ? 1 : 0),
    );
    return out;
  }

  getRevisionSummaries(revisionIds: readonly string[]): ReadonlyMap<string, string> {
    const result = new Map<string, string>();
    for (const revId of revisionIds) {
      const rev = this.revisions.get(revId);
      if (rev) {
        result.set(revId, rev.effectiveContent.summary);
      }
    }
    return result;
  }

  getRevisionConditions(revisionIds: readonly string[]): ReadonlyMap<string, string> {
    const result = new Map<string, string>();
    for (const revId of revisionIds) {
      const rev = this.revisions.get(revId);
      if (rev) {
        result.set(revId, rev.effectiveContent.conditions);
      }
    }
    return result;
  }

  getSupersededTargetRevisionIds(revisionIds: readonly string[]): ReadonlyMap<string, string> {
    const result = new Map<string, string>();
    for (const revId of revisionIds) {
      const rev = this.revisions.get(revId);
      if (
        rev &&
        typeof rev.supersededTargetRevisionId === "string" &&
        rev.supersededTargetRevisionId.length > 0
      ) {
        result.set(revId, rev.supersededTargetRevisionId);
      }
    }
    return result;
  }

  getConsolidationRun(
    projectNamespace: string,
    runId: string,
  ): ConsolidationRunRecord | null {
    const key = `${projectNamespace}\u0000${runId}`;
    const existing = this.consolidationRunsByKey.get(key);
    return existing ? structuredClone(existing) : null;
  }

  listConsolidationRuns(
    projectNamespace: string,
    options?: ListConsolidationRunsOptions,
  ): readonly ConsolidationRunRecord[] {
    const out: ConsolidationRunRecord[] = [];
    for (const run of this.consolidationRunsByKey.values()) {
      if (run.projectNamespace !== projectNamespace) continue;
      if (options?.sinceMs !== undefined && !(run.createdAt > options.sinceMs)) continue;
      out.push(structuredClone(run));
    }
    out.sort(
      (a, b) =>
        b.createdAt - a.createdAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0),
    );
    if (options?.limit !== undefined && out.length > options.limit) {
      return out.slice(0, options.limit);
    }
    return out;
  }

  markConsolidationRunReverted(
    input: MarkConsolidationRunRevertedInput,
  ): MarkConsolidationRunRevertedResult {
    const key = `${input.projectNamespace}\u0000${input.runId}`;
    const existing = this.consolidationRunsByKey.get(key);
    if (!existing) {
      return { status: "not_found", restoredRawIds: [] };
    }
    if (existing.revertedAt !== null) {
      return { status: "already_reverted", restoredRawIds: [] };
    }

    const consumedElsewhere = new Set<string>();
    for (const other of this.consolidationRunsByKey.values()) {
      if (other.projectNamespace !== input.projectNamespace) continue;
      if (other.runId === input.runId || other.revertedAt !== null) continue;
      try {
        const parsed = JSON.parse(other.writesJson) as {
          rawTransitions?: readonly { readonly rawId?: unknown }[];
        };
        if (Array.isArray(parsed?.rawTransitions)) {
          for (const t of parsed.rawTransitions) {
            if (typeof t?.rawId === "string") {
              consumedElsewhere.add(t.rawId);
            }
          }
        }
      } catch {
        // Ignore malformed historic writesJson rows.
      }
    }

    const restoredRawIds: string[] = [];
    for (const rawId of [...new Set(input.restoreRawIds)].sort()) {
      if (consumedElsewhere.has(rawId)) continue;
      const item = this.rawItemsById.get(rawId);
      if (item && item.projectNamespace === input.projectNamespace) {
        this.rawItemsById.set(rawId, { ...item, status: "new" });
        restoredRawIds.push(rawId);
      }
    }

    this.consolidationRunsByKey.set(key, {
      ...existing,
      revertedAt: input.revertedAt,
    });
    return { status: "reverted", restoredRawIds };
  }

  recordConsolidationRun(
    input: RecordConsolidationRunInput,
  ): RecordConsolidationRunResult {
    const key = `${input.run.projectNamespace}\u0000${input.run.runId}`;
    const existing = this.consolidationRunsByKey.get(key);
    if (existing) {
      return { status: "already_recorded", run: structuredClone(existing) };
    }

    for (const link of input.links) {
      const linkKey = `${link.sourceRevisionId}\u0000${link.targetRevisionId}\u0000${link.kind}`;
      if (!this.noteLinksByUniqueKey.has(linkKey)) {
        this.noteLinksByUniqueKey.set(linkKey, structuredClone(link));
      }
    }

    for (const t of input.rawTransitions) {
      const existingRaw = this.rawItemsById.get(t.rawId);
      if (existingRaw && existingRaw.projectNamespace === input.run.projectNamespace) {
        this.rawItemsById.set(t.rawId, {
          ...existingRaw,
          status: t.to,
          lastSeenAt: input.nowMs,
        });
      }
    }

    const stored = structuredClone(input.run);
    this.consolidationRunsByKey.set(key, stored);
    return { status: "recorded", run: structuredClone(stored) };
  }

  beginConsolidationRun(
    input: BeginConsolidationRunInput,
  ): BeginConsolidationRunResult {
    if (!hasPendingConsolidationPlan(input.run.writesJson)) {
      throw new Error("consolidation.begin_requires_pending_plan");
    }
    const key = `${input.run.projectNamespace}\u0000${input.run.runId}`;
    const existing = this.consolidationRunsByKey.get(key);
    if (existing) {
      return { status: "already_recorded", run: structuredClone(existing) };
    }

    for (const g of input.guardRaw ?? []) {
      const existingRaw = this.rawItemsById.get(g.rawId);
      if (
        !existingRaw ||
        existingRaw.projectNamespace !== input.run.projectNamespace ||
        existingRaw.status !== g.status
      ) {
        return { status: "raw_changed" };
      }
    }

    for (const t of input.rawTransitions) {
      const existingRaw = this.rawItemsById.get(t.rawId);
      if (
        !existingRaw ||
        existingRaw.projectNamespace !== input.run.projectNamespace ||
        existingRaw.status !== t.from
      ) {
        return { status: "raw_changed" };
      }
    }

    for (const t of input.rawTransitions) {
      const existingRaw = this.rawItemsById.get(t.rawId)!;
      this.rawItemsById.set(t.rawId, {
        ...existingRaw,
        status: t.to,
        lastSeenAt: input.nowMs,
      });
    }

    for (const link of input.links) {
      const linkKey = `${link.sourceRevisionId}\u0000${link.targetRevisionId}\u0000${link.kind}`;
      if (!this.noteLinksByUniqueKey.has(linkKey)) {
        this.noteLinksByUniqueKey.set(linkKey, structuredClone(link));
      }
    }

    const stored = structuredClone(input.run);
    this.consolidationRunsByKey.set(key, stored);
    return { status: "begun", run: structuredClone(stored) };
  }

  finalizeConsolidationRun(
    projectNamespace: string,
    runId: string,
    writesJson: string,
  ): FinalizeConsolidationRunResult {
    assertValidFinalizedWritesJson(writesJson);
    const key = `${projectNamespace}\u0000${runId}`;
    const existing = this.consolidationRunsByKey.get(key);
    if (!existing) {
      return { status: "not_found" };
    }
    if (existing.revertedAt !== null || !hasPendingConsolidationPlan(existing.writesJson)) {
      return { status: "not_pending", run: structuredClone(existing) };
    }
    const updated: ConsolidationRunRecord = {
      ...existing,
      writesJson,
    };
    this.consolidationRunsByKey.set(key, updated);
    return { status: "finalized", run: structuredClone(updated) };
  }

  listPendingConsolidationRuns(
    projectNamespace: string,
  ): readonly ConsolidationRunRecord[] {
    const out: ConsolidationRunRecord[] = [];
    for (const run of this.consolidationRunsByKey.values()) {
      if (
        run.projectNamespace === projectNamespace &&
        run.revertedAt === null &&
        hasPendingConsolidationPlan(run.writesJson)
      ) {
        out.push(structuredClone(run));
      }
    }
    out.sort(
      (a, b) =>
        a.createdAt - b.createdAt || (a.runId < b.runId ? -1 : a.runId > b.runId ? 1 : 0),
    );
    return out;
  }

  close(): void {
    this.readerPins.clear();
  }

  private upsertLifecycleInTx(lc: RecallLifecycleRecord): void {
    const existing = this.lifecycles.get(lc.revisionId);
    if (existing?.retentionState === "erased") {
      throw new Error("lifecycle.cannot_overwrite_erased_tombstone");
    }
    if (lc.mandatory) {
      const rev = this.revisions.get(lc.revisionId);
      if (!rev || rev.trustTier !== "confirmed") {
        throw new Error("lifecycle.mandatory_requires_confirmed_tier");
      }
    }
    this.lifecycles.set(lc.revisionId, structuredClone(lc));
  }

  private bumpCacheGeneration(projectNamespace: string): number {
    const next = this.getCacheGeneration(projectNamespace) + 1;
    this.cacheGenerationByProject.set(projectNamespace, next);
    for (const [key, stream] of this.streams.entries()) {
      if (stream.coords.projectNamespace === projectNamespace) {
        this.streams.set(key, { ...stream, cacheGeneration: next });
      }
    }
    return next;
  }

  private hasRevisionInProjectConflicts(projectNamespace: string, revisionId: string): boolean {
    for (const list of this.conflictsByStream.values()) {
      for (const conflict of list) {
        if (conflict.coords.projectNamespace !== projectNamespace) continue;
        if (
          conflict.baseRevisionId === revisionId ||
          conflict.proposals.some((p) => p.proposedRevision.revisionId === revisionId)
        ) {
          return true;
        }
      }
    }
    return false;
  }

  private scrubErasedRevisionFromConflicts(projectNamespace: string, revisionId: string): boolean {
    let touched = false;
    for (const [sKey, list] of this.conflictsByStream.entries()) {
      const nextList: ConflictRecord[] = [];
      for (const conflict of list) {
        if (conflict.coords.projectNamespace !== projectNamespace) {
          nextList.push(conflict);
          continue;
        }
        const filteredProposals = conflict.proposals.filter(
          (p) => p.proposedRevision.revisionId !== revisionId,
        );
        if (
          filteredProposals.length !== conflict.proposals.length ||
          conflict.baseRevisionId === revisionId
        ) {
          touched = true;
          if (filteredProposals.length >= 2 && conflict.baseRevisionId !== revisionId) {
            nextList.push({ ...conflict, proposals: filteredProposals });
          }
        } else {
          nextList.push(conflict);
        }
      }
      this.conflictsByStream.set(sKey, nextList);
    }
    return touched;
  }

  private findCompetingReplacement(
    projectNamespace: string,
    scope: DurableScope,
    claimKey: string,
    baseRevisionId: string,
    incoming: NoteRevisionRecord,
  ): NoteRevisionRecord | null {
    const incomingContent = canonicalJson(incoming.effectiveContent);
    for (const existing of this.revisions.values()) {
      if (existing.projectNamespace !== projectNamespace) continue;
      if (existing.scope !== scope || existing.claimKey !== claimKey) continue;
      const existingBase = existing.supersededTargetRevisionId ?? existing.parentRevisionId;
      if (existingBase !== baseRevisionId) continue;
      if (existing.revisionId === incoming.revisionId) continue;
      if (canonicalJson(existing.effectiveContent) !== incomingContent) {
        return existing;
      }
    }
    return null;
  }

  private recordCompetingConflict(
    coords: WorkspaceCoordinates,
    incoming: NoteRevisionRecord,
    existing: NoteRevisionRecord,
    baseRevisionId: string,
    writerId: string,
    commitId: string,
    eventId: string,
    nowMs: number,
  ): ConflictRecord {
    const sKey = coordinatesKey(coords);
    const list = this.conflictsByStream.get(sKey) ?? [];
    const existingConflict = list.find(
      (c) =>
        c.status === "open" &&
        c.scope === incoming.scope &&
        c.claimKey === incoming.claimKey &&
        c.baseRevisionId === baseRevisionId,
    );

    const incomingProposal = {
      writerId,
      commitId,
      eventId,
      proposedRevision: structuredClone(incoming),
      recordedAt: nowMs,
    };

    if (existingConflict) {
      const updated: ConflictRecord = {
        ...existingConflict,
        proposals: [...existingConflict.proposals, incomingProposal],
      };
      const idx = list.indexOf(existingConflict);
      list[idx] = updated;
      this.conflictsByStream.set(sKey, list);
      return structuredClone(updated);
    }

    const conflictId = `conflict-${syncCanonicalSha256({
      coords,
      scope: incoming.scope,
      claimKey: incoming.claimKey,
      baseRevisionId,
      nowMs,
    }).slice("sha256:".length, "sha256:".length + 16)}`;

    const created: ConflictRecord = {
      conflictId,
      coords: structuredClone(coords),
      scope: incoming.scope,
      claimKey: incoming.claimKey,
      baseRevisionId,
      proposals: [
        {
          writerId: existing.author ?? "prior_writer",
          commitId: "published",
          eventId: existing.revisionId,
          proposedRevision: structuredClone(existing),
          recordedAt: existing.createdAt,
        },
        incomingProposal,
      ],
      status: "open",
      createdAt: nowMs,
    };
    list.push(created);
    this.conflictsByStream.set(sKey, list);
    return structuredClone(created);
  }
}
