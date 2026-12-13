// Phase 1b pure in-transaction supersession guards (Step 5b pre-conflict & Step 6b post-conflict).
// Pure functions. No natural-language parsing. No domain vocabulary. No CJK. No IO imports.

import { canonicalJson } from "../../shared/canonical-json.ts";
import { parseMemoryEntryMeta } from "./entry-taxonomy.ts";
import {
  hasValidArtifactBinding,
  verifyExecutionWitnessedOnReopen,
  verifyUserDecidedOnReopen,
  type PersistedTrustStateSnapshot,
} from "./proof-tiers.ts";
import type {
  DurableScope,
  EventDisposition,
  EvidenceEdgeRecord,
  IngestedEventMeta,
  NoteRevisionRecord,
  RecallLifecycleRecord,
  WorkspaceCoordinates,
} from "../store/types.ts";
import { isArtifactSourceKind } from "../store/types.ts";

export interface SupersessionPreCheckContext {
  readonly coords: WorkspaceCoordinates;
  readonly projectNamespace: string;
  readonly newRevisions: readonly NoteRevisionRecord[];
  readonly newEvidenceEdges: readonly EvidenceEdgeRecord[];
  readonly dispositions: readonly EventDisposition[];
  readonly eventPayloadDigests: Readonly<Record<string, string>>;
  readonly lookupRevision: (revisionId: string) => NoteRevisionRecord | null;
  readonly lookupLifecycle: (revisionId: string) => RecallLifecycleRecord | null;
  readonly lookupEvidenceForRevision: (revisionId: string) => readonly EvidenceEdgeRecord[];
  readonly lookupIngestedEventById: (eventId: string) => IngestedEventMeta | null;
  readonly lookupIngestedEventBySequence: (sequence: number) => IngestedEventMeta | null;
  readonly isEventSourceGrantActive: (event: IngestedEventMeta) => boolean;
  readonly isGrantActive: (grantId: string, grantGeneration: number) => boolean;
  readonly loadTrustState: () => PersistedTrustStateSnapshot;
}

export type SupersessionPreCheckResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly status: "conflict";
      readonly reason:
        | "cannot_resurrect_erased_revision"
        | "claimed_event_identity_mismatch"
        | "event_id_payload_mismatch"
        | "non_contiguous_prefix";
    }
  | {
      readonly ok: false;
      readonly status: "revoked";
      readonly reason: "consumed_event_source_grant_inactive";
    }
  | {
      readonly ok: false;
      readonly status: "denied";
      readonly reason:
        | "duplicate_supersession_in_batch"
        | "invalid_supersession_target"
        | "unauthorized_supersession"
        | "out_of_scope_supersession"
        | "missing_supersession_proof"
        | "supersession_cycle_detected";
    };

export interface SupersessionActiveHeadContext {
  readonly newRevisions: readonly NoteRevisionRecord[];
  readonly activeRevisionIds: ReadonlySet<string>;
  readonly findActiveHeadForScopeClaim: (
    scope: DurableScope,
    claimKey: string,
  ) => NoteRevisionRecord | null;
}

export type SupersessionActiveHeadResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly kind: "competing_with_active_head";
      readonly incoming: NoteRevisionRecord;
      readonly activeHead: NoteRevisionRecord;
      readonly targetRevisionId: string;
    }
  | {
      readonly ok: false;
      readonly kind: "not_active_head";
      readonly reason: "supersession_target_not_active_head";
    };

const MAX_CHAIN_WALK = 256;

function scopeClaimKey(scope: DurableScope, claimKey: string): string {
  return `${scope}\u0000${claimKey}`;
}

/**
 * Step 5b (strictly BEFORE Step 6 competing-replacement conflict recording):
 * Validates batch uniqueness, target existence/ownership/non-erased, explicit originating
 * event authority, Phase 1b entry-kind scope & pre-written verification proofs (NEVER using
 * `incoming.validity`), and acyclicity.
 * Rejections return BEFORE any ConflictRecord side effect can be written!
 */
export function validateSupersessionPreConflict(
  ctx: SupersessionPreCheckContext,
): SupersessionPreCheckResult {
  const newById = new Map<string, NoteRevisionRecord>();
  for (const rev of ctx.newRevisions) {
    newById.set(rev.revisionId, rev);
  }

  const dispByPublishedRevId = new Map<string, EventDisposition>();
  const duplicateDispRevIds = new Set<string>();
  for (const disp of ctx.dispositions) {
    if (disp.kind === "published_revision" && disp.publishedRevisionId) {
      if (dispByPublishedRevId.has(disp.publishedRevisionId)) {
        duplicateDispRevIds.add(disp.publishedRevisionId);
      } else {
        dispByPublishedRevId.set(disp.publishedRevisionId, disp);
      }
    }
  }

  const edgesByTargetId = new Map<string, EvidenceEdgeRecord[]>();
  for (const edge of ctx.newEvidenceEdges) {
    const list = edgesByTargetId.get(edge.targetRevisionId) ?? [];
    list.push(edge);
    edgesByTargetId.set(edge.targetRevisionId, list);
  }

  let cachedTrustState: PersistedTrustStateSnapshot | null = null;
  const getTrustState = (): PersistedTrustStateSnapshot => {
    if (cachedTrustState === null) {
      cachedTrustState = ctx.loadTrustState();
    }
    return cachedTrustState;
  };

  const seenSupersedingScopeKey = new Set<string>();

  for (const incoming of ctx.newRevisions) {
    const targetId = incoming.supersededTargetRevisionId;
    const baseRevId = targetId ?? incoming.parentRevisionId;
    if (!baseRevId) continue;

    // 0. Full originating event verification (identity, sequence, payloadDigest, pending state,
    // and active source grant/bounds) for ANY replacement/supersession revision that can enter Step 6!
    if (duplicateDispRevIds.has(incoming.revisionId)) {
      return { ok: false, status: "conflict", reason: "claimed_event_identity_mismatch" };
    }
    const originatingDisp = dispByPublishedRevId.get(incoming.revisionId);
    if (!originatingDisp) {
      return { ok: false, status: "denied", reason: "unauthorized_supersession" };
    }
    const claimedById = ctx.lookupIngestedEventById(originatingDisp.eventId);
    const claimedAtSeq = ctx.lookupIngestedEventBySequence(originatingDisp.sequence);
    if (
      !claimedById ||
      !claimedAtSeq ||
      claimedById.sequence !== originatingDisp.sequence ||
      claimedAtSeq.eventId !== originatingDisp.eventId
    ) {
      return { ok: false, status: "conflict", reason: "claimed_event_identity_mismatch" };
    }
    const incomingEventDigest = ctx.eventPayloadDigests[originatingDisp.eventId];
    if (incomingEventDigest === undefined || claimedById.payloadDigest !== incomingEventDigest) {
      return { ok: false, status: "conflict", reason: "event_id_payload_mismatch" };
    }
    if (claimedById.state === "settled") {
      return { ok: false, status: "conflict", reason: "non_contiguous_prefix" };
    }
    if (claimedById.state !== "pending") {
      return { ok: false, status: "denied", reason: "unauthorized_supersession" };
    }
    if (!ctx.isEventSourceGrantActive(claimedById)) {
      return { ok: false, status: "revoked", reason: "consumed_event_source_grant_inactive" };
    }

    if (!targetId) continue;

    // 1. Batch uniqueness per (scope, claimKey): at most ONE superseding revision per key in one batch.
    const key = scopeClaimKey(incoming.scope, incoming.claimKey);
    if (seenSupersedingScopeKey.has(key)) {
      return { ok: false, status: "denied", reason: "duplicate_supersession_in_batch" };
    }
    seenSupersedingScopeKey.add(key);

    // 2. Self-loop check.
    if (targetId === incoming.revisionId) {
      return { ok: false, status: "denied", reason: "supersession_cycle_detected" };
    }

    // 3. Target must exist in the same (projectNamespace, scope, claimKey) and not be erased.
    const target = ctx.lookupRevision(targetId) ?? newById.get(targetId) ?? null;
    if (
      !target ||
      target.projectNamespace !== ctx.projectNamespace ||
      target.scope !== incoming.scope ||
      target.claimKey !== incoming.claimKey
    ) {
      return { ok: false, status: "denied", reason: "invalid_supersession_target" };
    }
    const targetLc = ctx.lookupLifecycle(targetId);
    if (targetLc?.retentionState === "erased") {
      return { ok: false, status: "conflict", reason: "cannot_resurrect_erased_revision" };
    }

    // 4. Originating event authority, entry-kind scope, and pre-written verification proof
    // STRICTLY BEFORE Step 6 can record any ConflictRecord!
    const eventAuthority = claimedById.authority;
    if (!eventAuthority || eventAuthority === "quoted_data") {
      return { ok: false, status: "denied", reason: "unauthorized_supersession" };
    }

    const targetMeta = parseMemoryEntryMeta(target.effectiveContent.detail);
    const incomingMeta = parseMemoryEntryMeta(incoming.effectiveContent.detail);
    const incomingEdges = edgesByTargetId.get(incoming.revisionId) ?? [];

    if (targetMeta.kind === "absent" && incomingMeta.kind === "absent") {
      // Pure legacy (non-Phase-1b) supersession compatibility branch.
      if (eventAuthority === "authorized_user") {
        // Allowed for legacy M1 / 1B-1 / r1-r9 user updates.
      } else if (
        eventAuthority === "authorized_artifact" &&
        isArtifactSourceKind(incoming.provenance.sourceKind) &&
        hasValidArtifactBinding({
          revision: incoming,
          coords: ctx.coords,
          executionReceipts: [],
          entryVerdicts: {},
          trustedDecisions: {},
          evidenceEdges: incomingEdges,
          isGrantActive: ctx.isGrantActive,
        })
      ) {
        // Allowed for legacy versioned artifact-backed captures (e.g. r6/r7 artifact updates).
      } else {
        return { ok: false, status: "denied", reason: "unauthorized_supersession" };
      }
    } else {
      // Phase 1b supersession: reject malformed/untyped incoming metadata, enforce sourceKind
      // alignment & strict entry-kind scope, and independently verify the pre-written proof BEFORE Step 6!
      if (incomingMeta.kind !== "valid") {
        return { ok: false, status: "denied", reason: "unauthorized_supersession" };
      }
      if (claimedById.sourceKind !== incoming.provenance.sourceKind) {
        return { ok: false, status: "denied", reason: "unauthorized_supersession" };
      }

      const inKind = incomingMeta.meta.entryKind;
      const targetKind = targetMeta.kind === "valid" ? targetMeta.meta.entryKind : null;
      const trustState = getTrustState();

      if (eventAuthority === "authorized_user") {
        if (incoming.provenance.sourceKind !== "chat") {
          return { ok: false, status: "denied", reason: "unauthorized_supersession" };
        }
        if (inKind === "open_question_or_proposal") {
          const isProposalRejection =
            (targetKind === "open_question_or_proposal" || targetKind === null) &&
            (target.validity === "proposed" || target.trustTier === "auto") &&
            incoming.validity === "superseded";
          if (!isProposalRejection) {
            return { ok: false, status: "denied", reason: "out_of_scope_supersession" };
          }
        } else {
          const scopeCompatible =
            targetKind === null ||
            targetKind === inKind ||
            targetKind === "open_question_or_proposal";
          if (!scopeCompatible) {
            return { ok: false, status: "denied", reason: "out_of_scope_supersession" };
          }
        }
        const userProof = verifyUserDecidedOnReopen({
          revision: incoming,
          coords: ctx.coords,
          executionReceipts: trustState.executionReceipts,
          entryVerdicts: trustState.entryVerdicts,
          trustedDecisions: trustState.trustedDecisions,
          evidenceEdges: incomingEdges,
          isGrantActive: ctx.isGrantActive,
        });
        if (!userProof.ok) {
          return { ok: false, status: "denied", reason: "missing_supersession_proof" };
        }
      } else if (eventAuthority === "authorized_artifact") {
        // Non-user artifact/tool execution writers may ONLY supersede a verified_fact with a verified_fact!
        if (targetKind !== "verified_fact" || inKind !== "verified_fact") {
          return { ok: false, status: "denied", reason: "out_of_scope_supersession" };
        }
        if (
          incoming.provenance.sourceKind === "tool_result" ||
          incoming.provenance.sourceKind === "local_witness"
        ) {
          const execProof = verifyExecutionWitnessedOnReopen(
            {
              revision: incoming,
              coords: ctx.coords,
              executionReceipts: trustState.executionReceipts,
              entryVerdicts: trustState.entryVerdicts,
              trustedDecisions: trustState.trustedDecisions,
              evidenceEdges: incomingEdges,
              isGrantActive: ctx.isGrantActive,
            },
            incomingMeta.meta.claimedReceiptIds,
          );
          if (!execProof.ok) {
            return { ok: false, status: "denied", reason: "missing_supersession_proof" };
          }
        } else if (isArtifactSourceKind(incoming.provenance.sourceKind)) {
          if (incomingMeta.meta.claimedReceiptIds && incomingMeta.meta.claimedReceiptIds.length > 0) {
            return { ok: false, status: "denied", reason: "out_of_scope_supersession" };
          }
          // Artifact observation proves version/attribution only; it MUST NOT overwrite an execution_witnessed fact.
          const targetClaimsExecution =
            targetMeta.kind === "valid" &&
            Boolean(targetMeta.meta.claimedReceiptIds && targetMeta.meta.claimedReceiptIds.length > 0);
          const targetIsExecutionWitnessed =
            targetClaimsExecution ||
            verifyExecutionWitnessedOnReopen(
              {
                revision: target,
                coords: ctx.coords,
                executionReceipts: trustState.executionReceipts,
                entryVerdicts: trustState.entryVerdicts,
                trustedDecisions: trustState.trustedDecisions,
                evidenceEdges: ctx.lookupEvidenceForRevision(target.revisionId),
                isGrantActive: ctx.isGrantActive,
              },
              targetMeta.kind === "valid" ? targetMeta.meta.claimedReceiptIds : undefined,
            ).ok;
          if (targetIsExecutionWitnessed) {
            return { ok: false, status: "denied", reason: "out_of_scope_supersession" };
          }
          const artifactOk = hasValidArtifactBinding({
            revision: incoming,
            coords: ctx.coords,
            executionReceipts: [],
            entryVerdicts: {},
            trustedDecisions: {},
            evidenceEdges: incomingEdges,
            isGrantActive: ctx.isGrantActive,
          });
          if (!artifactOk) {
            return { ok: false, status: "denied", reason: "missing_supersession_proof" };
          }
        } else {
          return { ok: false, status: "denied", reason: "unauthorized_supersession" };
        }
      } else {
        return { ok: false, status: "denied", reason: "unauthorized_supersession" };
      }
    }

    // 5. Acyclicity walk backwards along supersededTargetRevisionId chain.
    const visited = new Set<string>([incoming.revisionId]);
    let cursorId: string | null | undefined = targetId;
    let steps = 0;
    while (cursorId && steps < MAX_CHAIN_WALK) {
      if (visited.has(cursorId)) {
        return { ok: false, status: "denied", reason: "supersession_cycle_detected" };
      }
      visited.add(cursorId);
      const node: NoteRevisionRecord | null = ctx.lookupRevision(cursorId) ?? newById.get(cursorId) ?? null;
      cursorId = node?.supersededTargetRevisionId ?? null;
      steps += 1;
    }
    if (steps >= MAX_CHAIN_WALK) {
      return { ok: false, status: "denied", reason: "supersession_cycle_detected" };
    }
  }

  return { ok: true };
}

/**
 * Step 6b (strictly AFTER Step 6 competing-replacement detection, inside commitSettle TX):
 * Verifies every supersession target is currently in `activeSet`.
 * If a stale authorized writer targets an already-superseded ancestor while a conflicting active
 * head exists for `(scope, claimKey)`, classifies it as `competing_with_active_head` so the
 * repository records a C09 ConflictRecord rather than silently dropping the legitimate conflict.
 */
export function validateSupersessionActiveHead(
  ctx: SupersessionActiveHeadContext,
): SupersessionActiveHeadResult {
  const newById = new Set(ctx.newRevisions.map((r) => r.revisionId));

  for (const incoming of ctx.newRevisions) {
    const targetId = incoming.supersededTargetRevisionId;
    if (!targetId) continue;
    // Allow intra-batch target only if already checked above (normally prevented by batch uniqueness).
    if (ctx.activeRevisionIds.has(targetId) || newById.has(targetId)) {
      continue;
    }

    const activeHead = ctx.findActiveHeadForScopeClaim(incoming.scope, incoming.claimKey);
    if (
      activeHead &&
      activeHead.revisionId !== incoming.revisionId &&
      canonicalJson(activeHead.effectiveContent) !== canonicalJson(incoming.effectiveContent)
    ) {
      return {
        ok: false,
        kind: "competing_with_active_head",
        incoming,
        activeHead,
        targetRevisionId: targetId,
      };
    }

    return {
      ok: false,
      kind: "not_active_head",
      reason: "supersession_target_not_active_head",
    };
  }

  return { ok: true };
}
