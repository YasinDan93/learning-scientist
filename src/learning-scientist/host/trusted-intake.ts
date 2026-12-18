// Phase 1b Object-Capability Trusted Host Intake Boundary.
// NEVER imported by bare CLI (product-cli.mjs) or SimulatedHostAdapter (adapter-seam.ts).
// Each capability handle is sealed with a private module-scoped WeakMap brand so callers cannot
// forge authority or select channels via payload strings.

import { randomUUID } from "node:crypto";
import {
  appendMemoryEntryMeta,
  formatDetailForModel,
  parseMemoryEntryMeta,
  projectEntryKindToNoteKind,
  stripRawEntryMetaMarkers,
  validatePrincipleFourSlotPayload,
  validateWorkedErrorPayload,
  type MemoryEntryKind,
  type MemoryEntryMetaV1,
  type PrincipleFourSlotPayload,
  type WorkedErrorPayload,
} from "../core/entry-taxonomy.ts";
import {
  evaluateEvidence,
  type ExecutionReceipt,
  type StructuredEvidenceV0,
  type Verdict,
} from "../core/fail-closed-verifier.ts";
import { tierForNewRevision, type TrustTier } from "../core/trust-tier.ts";
import {
  evaluateRevisionTrust,
  renderSanitizedBodyWithVerifiedWitness,
  sanitizeLegacyWitnessLinesOnly,
  type PersistedEntryVerdict,
  type PersistedTrustedDecision,
  type ProofTier,
  type RevisionTrustEvaluation,
  type ScopedExecutionReceipt,
} from "../core/proof-tiers.ts";
import { computeIngestPayloadDigest, type IngestRequest } from "../kernel.ts";
import {
  loadM2Sidecar,
  mutateM2SidecarLocked,
  SidecarLockTimeoutError,
  type SidecarLockOptions,
} from "../session/sidecar.ts";
import { runRecordVariant } from "../session/variant-lifecycle.ts";
import {
  openAuthorizedWorkspaceKernelReadOnly,
  openWorkspaceKernel,
} from "../session/workspace-store.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  isArtifactSourceKind,
  syncCanonicalSha256,
  type EventDisposition,
  type EvidenceEdgeRecord,
  type NoteRevisionRecord,
  type RecallLifecycleRecord,
  type SourceKind,
  type WorkspaceCoordinates,
  type WorkspaceObservation,
} from "../store/types.ts";

import {
  executeRunContainerCheck,
  type RunContainerCheckInput,
  type RunContainerCheckResult,
} from "./container-check.ts";
import {
  executeClearCrossScriptReview,
  type ClearCrossScriptReviewInput,
  type ClearCrossScriptReviewResult,
} from "./cross-script-clearance.ts";
import {
  executeLinkDecisionOutcome,
  executeObserveCheckpointWaiting,
  executeOpenExperienceTrial,
  executeRecordDecisionPoint,
  executeRecordTrialFeedback,
  executeRecordTrialOutcome,
  executeReviewDecisionOutcome,
  executeUpdateCheckpoint,
  type CheckpointWriteResult,
  type DecisionOutcomeResult,
  type DecisionWriteResult,
  type LinkDecisionOutcomeInput,
  type ObserveCheckpointWaitingInput,
  type OpenExperienceTrialInput,
  type RecordDecisionPointInput,
  type RecordTrialFeedbackInput,
  type RecordTrialOutcomeInput,
  type ReviewDecisionOutcomeInput,
  type TrialOpenResult,
  type TrialOutcomeResult,
  type UpdateCheckpointInput,
} from "./phase1c-intake.ts";

export type {
  CheckpointWriteResult,
  DecisionOutcomeResult,
  DecisionWriteResult,
  LinkDecisionOutcomeInput,
  ObserveCheckpointWaitingInput,
  OpenExperienceTrialInput,
  RecordDecisionPointInput,
  RecordTrialFeedbackInput,
  RecordTrialOutcomeInput,
  ReviewDecisionOutcomeInput,
  TrialOpenResult,
  TrialOutcomeResult,
  UpdateCheckpointInput,
};

export interface TrustedHostBinding {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly grantId?: string;
  readonly grantGeneration?: number;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly now?: () => number;
}

interface SealedBinding {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly expectedGrantId?: string;
  readonly expectedGrantGeneration?: number;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly now: () => number;
}

interface SealedGraderBinding extends SealedBinding {
  readonly graderId: string;
}

// Private unforgeable capability brand registries (strictly inaccessible outside this module).
const USER_TURN_BRAND = new WeakMap<object, SealedBinding>();
const TOOL_EXECUTION_BRAND = new WeakMap<object, SealedBinding>();
const ARTIFACT_OBSERVER_BRAND = new WeakMap<object, SealedBinding>();
const INDEPENDENT_GRADER_BRAND = new WeakMap<object, SealedGraderBinding>();

const FORBIDDEN_CALLER_TRUST_KEYS = [
  "channel",
  "authority",
  "proofTier",
  "verdict",
  "claimedPrincipal",
  "trustedDecision",
] as const;

function isNonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function normId(v: string): string {
  return v.normalize("NFKC").trim().toLowerCase();
}

function checkForbiddenPayloadFields(
  payload: unknown,
  authenticatedPrincipal: string,
): string | null {
  if (typeof payload !== "object" || payload === null) return "invalid_payload";
  const rec = payload as Record<string, unknown>;
  if (rec["claimedPrincipal"] !== undefined && rec["claimedPrincipal"] !== authenticatedPrincipal) {
    return "principal_spoofing_rejected";
  }
  for (const key of FORBIDDEN_CALLER_TRUST_KEYS) {
    if (rec[key] !== undefined) {
      return `caller_cannot_assert_${key}`;
    }
  }
  return null;
}

export interface TrustedWriteResult {
  readonly accepted: boolean;
  readonly revisionId: string | null;
  readonly entryKind: MemoryEntryKind | null;
  readonly proofTier: ProofTier | null;
  readonly validity: NoteRevisionRecord["validity"] | null;
  readonly reason: string;
  readonly conflictId?: string | null;
}

export interface MintReceiptInput {
  readonly eventId: string;
  readonly command: string;
  readonly exitCode: number;
  readonly outputExcerpt: string;
  readonly lockOptions?: SidecarLockOptions;
}

export interface MintReceiptResult {
  readonly accepted: boolean;
  readonly receiptId: string | null;
  readonly stateRevision?: number;
  readonly reason: string;
}

export interface UserDecisionInput {
  readonly eventId: string;
  readonly claimKey: string;
  readonly label?: string;
  readonly summary: string;
  readonly conditions: string;
  readonly detail?: string;
  readonly tags?: readonly string[];
  readonly lockOptions?: SidecarLockOptions;
  /** Test-only hook invoked AFTER Stage-1 trust pre-write and BEFORE `kernel.ingest`. */
  readonly beforeSqliteCommitHook?: () => void;
  /** Test-only hook invoked AFTER `kernel.ingest` returns non-committed `duplicate` and BEFORE rechecking `pendingMeta`. */
  readonly afterDuplicateIngestHook?: () => void;
  /** Test-only hook invoked AFTER `kernel.ingest` commits pending row and BEFORE `kernel.settle`. */
  readonly beforeSettleCommitHook?: () => void;
  /** Test-only hook invoked AFTER `kernel.settle` commits and BEFORE returning reply (simulates lost response). */
  readonly afterSqliteCommitHook?: () => void;
}

export interface SupersedeUserRuleInput extends UserDecisionInput {
  readonly targetRevisionId: string;
  readonly revisionId?: string;
  readonly commitId?: string;
}

export interface ConfirmWorkedErrorInput {
  readonly eventId: string;
  readonly claimKey: string;
  readonly label?: string;
  readonly summary: string;
  readonly conditions: string;
  readonly detail?: string;
  readonly tags?: readonly string[];
  readonly workedError: WorkedErrorPayload;
  readonly lockOptions?: SidecarLockOptions;
  readonly beforeSqliteCommitHook?: () => void;
  readonly afterDuplicateIngestHook?: () => void;
  readonly beforeSettleCommitHook?: () => void;
  readonly afterSqliteCommitHook?: () => void;
}

export interface ApprovePrincipleInput {
  readonly eventId: string;
  readonly claimKey: string;
  readonly label?: string;
  readonly summary: string;
  readonly conditions: string;
  readonly detail?: string;
  readonly tags?: readonly string[];
  readonly principle: PrincipleFourSlotPayload;
  readonly sourceErrorRevisionId?: string | null;
  /** Explicit user approval promotes to user_decided; false keeps proposed/unverified. */
  readonly promoteToUserDecided?: boolean;
  readonly lockOptions?: SidecarLockOptions;
  readonly beforeSqliteCommitHook?: () => void;
  readonly afterDuplicateIngestHook?: () => void;
  readonly beforeSettleCommitHook?: () => void;
  readonly afterSqliteCommitHook?: () => void;
}

export interface RecordPrincipleCounterexampleInput {
  readonly eventId: string;
  readonly targetPrincipleRevisionId: string;
  readonly narrowedFailureBoundary: string;
  readonly counterexample: string;
  readonly summary?: string;
  readonly markDisputed?: boolean;
  readonly lockOptions?: SidecarLockOptions;
  readonly beforeSqliteCommitHook?: () => void;
  readonly afterDuplicateIngestHook?: () => void;
  readonly beforeSettleCommitHook?: () => void;
  readonly afterSqliteCommitHook?: () => void;
}

export interface RejectProposalInput {
  readonly eventId: string;
  readonly targetProposalRevisionId: string;
  readonly rejectedReason: string;
  readonly lockOptions?: SidecarLockOptions;
  readonly beforeSqliteCommitHook?: () => void;
  readonly afterDuplicateIngestHook?: () => void;
  readonly beforeSettleCommitHook?: () => void;
  readonly afterSqliteCommitHook?: () => void;
}

export interface RecordVerifiedEntryInput {
  readonly eventId: string;
  readonly claimKey: string;
  readonly label?: string;
  readonly summary: string;
  readonly conditions: string;
  readonly detail?: string;
  readonly tags?: readonly string[];
  readonly evidence: StructuredEvidenceV0;
  readonly supersededTargetRevisionId?: string | null;
  readonly workedError?: WorkedErrorPayload;
  readonly principle?: PrincipleFourSlotPayload;
  readonly sourceErrorRevisionId?: string | null;
  readonly lockOptions?: SidecarLockOptions;
  readonly beforeSqliteCommitHook?: () => void;
  readonly afterDuplicateIngestHook?: () => void;
  readonly beforeSettleCommitHook?: () => void;
  readonly afterSqliteCommitHook?: () => void;
}

export interface RecordArtifactBoundFactInput {
  readonly eventId: string;
  readonly claimKey: string;
  readonly sourceKind: "code" | "document";
  readonly boundObjectId: string;
  readonly boundObjectVersion: string;
  readonly contentIdentity?: string | null;
  readonly label?: string;
  readonly summary: string;
  readonly conditions: string;
  readonly detail?: string;
  readonly tags?: readonly string[];
  readonly supersededTargetRevisionId?: string | null;
  readonly beforeSettleCommitHook?: () => void;
  readonly afterSqliteCommitHook?: () => void;
}

export interface RecordIndependentGradingInput {
  readonly readerId: string;
  readonly noteId: string;
  readonly eventId: string;
  readonly lineage: string;
  readonly role: "transfer" | "refuse-shortcut";
  readonly assisted?: boolean;
  readonly attemptRef: string;
  readonly passed: boolean;
  readonly changedCondition?: string;
  readonly variantPremise?: string;
  readonly variantMethod?: string;
  readonly variantOutcome?: string;
  readonly evidence?: StructuredEvidenceV0;
  readonly bookId?: string;
  readonly tag?: string;
}

export interface UserTurnCapability {
  recordUserDecision(input: UserDecisionInput): TrustedWriteResult;
  supersedeUserRule(input: SupersedeUserRuleInput): TrustedWriteResult;
  confirmWorkedError(input: ConfirmWorkedErrorInput): TrustedWriteResult;
  approvePrinciple(input: ApprovePrincipleInput): TrustedWriteResult;
  recordPrincipleCounterexample(input: RecordPrincipleCounterexampleInput): TrustedWriteResult;
  rejectProposal(input: RejectProposalInput): TrustedWriteResult;
  updateCheckpoint(input: UpdateCheckpointInput): CheckpointWriteResult;
  recordDecisionPoint(input: RecordDecisionPointInput): DecisionWriteResult;
  reviewDecisionOutcome(input: ReviewDecisionOutcomeInput): DecisionOutcomeResult;
  recordTrialFeedback(input: RecordTrialFeedbackInput): TrialOutcomeResult;
  clearCrossScriptReview(input: ClearCrossScriptReviewInput): ClearCrossScriptReviewResult;
}

export interface ToolExecutionCapability {
  mintExecutionReceipt(input: MintReceiptInput): MintReceiptResult;
  recordVerifiedFact(input: RecordVerifiedEntryInput): TrustedWriteResult;
  recordVerifiedError(
    input: RecordVerifiedEntryInput & { readonly workedError: WorkedErrorPayload },
  ): TrustedWriteResult;
  recordVerifiedPrinciple(
    input: RecordVerifiedEntryInput & { readonly principle: PrincipleFourSlotPayload },
  ): TrustedWriteResult;
  observeCheckpointWaiting(input: ObserveCheckpointWaitingInput): CheckpointWriteResult;
  linkDecisionOutcome(input: LinkDecisionOutcomeInput): DecisionOutcomeResult;
  openExperienceTrial(input: OpenExperienceTrialInput): TrialOpenResult;
  recordTrialOutcome(input: RecordTrialOutcomeInput): TrialOutcomeResult;
  runContainerCheck(input: RunContainerCheckInput): RunContainerCheckResult;
}

export interface ArtifactObserverCapability {
  recordArtifactBoundFact(input: RecordArtifactBoundFactInput): TrustedWriteResult;
}

export interface IndependentGraderCapability {
  readonly graderId: string;
  recordIndependentGrading(input: RecordIndependentGradingInput): {
    readonly accepted: boolean;
    readonly exposure: "warning" | "index-only";
    readonly chapterRevisionId: string | null;
    readonly refuted: boolean;
    readonly reason: string;
  };
}

export interface TrustedHostCapabilityBundle {
  readonly userTurn: UserTurnCapability;
  readonly toolExecution: ToolExecutionCapability;
  readonly artifactObserver: ArtifactObserverCapability;
  createIndependentGrader(graderId: string): IndependentGraderCapability;
}

function failWrite(reason: string, conflictId?: string | null): TrustedWriteResult {
  return {
    accepted: false,
    revisionId: null,
    entryKind: null,
    proofTier: null,
    validity: null,
    reason,
    ...(conflictId !== undefined ? { conflictId } : {}),
  };
}

function checkActiveGrant(
  binding: SealedBinding,
  handle: ReturnType<typeof openWorkspaceKernel>,
  nowMs: number,
): { readonly ok: true; readonly grantId: string; readonly grantGeneration: number } | { readonly ok: false; readonly reason: string } {
  const effectiveGrantId = binding.expectedGrantId ?? handle.grant.grantId;
  const effectiveGen = binding.expectedGrantGeneration ?? handle.grant.generation;
  const active = handle.repo.isSourceGrantActive(effectiveGrantId, effectiveGen, nowMs, {
    projectNamespace: handle.projectNamespace,
  });
  if (!active) {
    return { ok: false, reason: "grant_revoked" };
  }
  const grantRec = handle.repo.getGrant(effectiveGrantId);
  if (!grantRec || grantRec.state !== "active" || grantRec.generation !== effectiveGen) {
    return { ok: false, reason: "grant_revoked" };
  }
  if (grantRec.principal !== binding.authenticatedPrincipal) {
    return { ok: false, reason: "principal_mismatch" };
  }
  return { ok: true, grantId: grantRec.grantId, grantGeneration: grantRec.generation };
}

function verifySourceErrorRef(
  handle: ReturnType<typeof openWorkspaceKernel>,
  sourceErrorRevisionId: string,
): boolean {
  const rev = handle.repo.getRevision(sourceErrorRevisionId);
  const lc = handle.repo.getLifecycle(sourceErrorRevisionId);
  if (
    !rev ||
    rev.projectNamespace !== handle.projectNamespace ||
    !lc ||
    lc.retentionState === "erased" ||
    lc.retentionState === "revoked"
  ) {
    return false;
  }
  const parsed = parseMemoryEntryMeta(rev.effectiveContent.detail);
  if (parsed.kind === "valid") {
    return parsed.meta.entryKind === "worked_error";
  }
  return rev.kind === "mistake";
}

function deterministicRevisionId(
  prefix: string,
  projectNamespace: string,
  taskStreamId: string,
  eventId: string,
): string {
  const digest = syncCanonicalSha256({ kind: "rev", prefix, projectNamespace, taskStreamId, eventId });
  return `rev-${prefix}-${digest.slice("sha256:".length, "sha256:".length + 12)}`;
}

function deterministicCommitId(
  prefix: string,
  projectNamespace: string,
  taskStreamId: string,
  eventId: string,
): string {
  const digest = syncCanonicalSha256({ kind: "commit", prefix, projectNamespace, taskStreamId, eventId });
  return `commit-${prefix}-${digest.slice("sha256:".length, "sha256:".length + 12)}`;
}

/**
 * Checks whether `eventId` was already durably committed on `coords`.
 * - If payloadDigest mismatches, fails closed (`event_id_payload_mismatch`) without mutating state.
 * - If payloadDigest and semantic targets match, returns the exact original committed revision result
 *   (enabling idempotent recovery when a reply was lost after SQLite commit, creating zero new revisions).
 */
function tryRecoverAlreadyCommittedResult(input: {
  readonly handle: ReturnType<typeof openWorkspaceKernel>;
  readonly workspace: string;
  readonly eventId: string;
  readonly expectedPayloadDigest: string;
  readonly expectedClaimKey: string;
  readonly expectedTargetRevisionId: string | null;
  readonly nowMs: number;
}): TrustedWriteResult | null {
  const { handle, workspace, eventId, expectedPayloadDigest, expectedClaimKey, expectedTargetRevisionId, nowMs } =
    input;
  const committed = handle.repo.getCommittedEventRecord(handle.coords, eventId);
  if (!committed) return null;
  if (committed.payloadDigest !== expectedPayloadDigest) {
    return failWrite("ingest_conflict:event_id_payload_mismatch");
  }
  if (!committed.publishedRevisionId) {
    return failWrite("committed_event_missing_revision");
  }
  const existingRev = handle.repo.getRevision(committed.publishedRevisionId);
  if (
    !existingRev ||
    existingRev.projectNamespace !== handle.projectNamespace ||
    existingRev.claimKey !== expectedClaimKey ||
    (existingRev.supersededTargetRevisionId ?? null) !== expectedTargetRevisionId
  ) {
    return failWrite("committed_event_semantic_mismatch");
  }
  const sidecar = loadM2Sidecar(workspace);
  const trust = evaluateRevisionTrust({
    revision: existingRev,
    coords: handle.coords,
    executionReceipts: sidecar.executionReceipts ?? [],
    entryVerdicts: sidecar.entryVerdicts ?? {},
    trustedDecisions: sidecar.trustedDecisions ?? {},
    evidenceEdges: handle.repo.getEvidenceForRevision(existingRev.revisionId),
    isGrantActive: (gid, gen) =>
      handle.repo.isSourceGrantActive(gid, gen, nowMs, {
        projectNamespace: handle.projectNamespace,
      }),
  });
  return {
    accepted: true,
    revisionId: existingRev.revisionId,
    entryKind: trust.entryKind,
    proofTier: trust.proofTier,
    validity: trust.effectiveValidity,
    reason: "already_committed",
  };
}

function isSafeToRollbackProof(
  handle: ReturnType<typeof openWorkspaceKernel>,
  eventId: string,
  revId: string,
  expectedPayloadDigest: string,
  requestDigest: string,
): boolean {
  // NEVER delete a proof if SQLite already committed or holds a pending event with OUR SAME digest,
  // or if a committed revision with `(revId, requestDigest)` already exists in SQLite!
  const committed = handle.repo.getCommittedEventRecord(handle.coords, eventId);
  if (committed && committed.payloadDigest === expectedPayloadDigest) {
    return false;
  }
  const ingested = handle.repo.listIngestedMeta(handle.coords).find((m) => m.eventId === eventId);
  if (ingested && ingested.payloadDigest === expectedPayloadDigest) {
    return false;
  }
  const existingRev = handle.repo.getRevision(revId);
  if (existingRev) {
    const parsed = parseMemoryEntryMeta(existingRev.effectiveContent.detail);
    if (parsed.kind === "valid" && parsed.meta.requestDigest === requestDigest) {
      return false;
    }
  }
  return true;
}

function rollbackUncommittedDecisionProof(
  workspace: string,
  revId: string,
  requestDigest: string,
  lockOptions?: SidecarLockOptions,
): void {
  try {
    mutateM2SidecarLocked<void>(
      workspace,
      (current) => {
        const prev = current.trustedDecisions?.[revId];
        if (!prev || prev.requestDigest !== requestDigest) {
          return { nextState: null, result: undefined };
        }
        const remaining = { ...(current.trustedDecisions ?? {}) };
        delete remaining[revId];
        return {
          nextState: { ...current, trustedDecisions: remaining },
          result: undefined,
        };
      },
      lockOptions,
    );
  } catch {
    // Best-effort cleanup: cryptographic requestDigest binding + validity check still prevent reuse.
  }
}

function rollbackUncommittedVerdictProof(
  workspace: string,
  revId: string,
  requestDigest: string,
  lockOptions?: SidecarLockOptions,
): void {
  try {
    mutateM2SidecarLocked<void>(
      workspace,
      (current) => {
        const prev = current.entryVerdicts?.[revId];
        if (!prev || prev.requestDigest !== requestDigest) {
          return { nextState: null, result: undefined };
        }
        const remaining = { ...(current.entryVerdicts ?? {}) };
        delete remaining[revId];
        return {
          nextState: { ...current, entryVerdicts: remaining },
          result: undefined,
        };
      },
      lockOptions,
    );
  } catch {
    // Best-effort cleanup: cryptographic requestDigest binding + validity check still prevent reuse.
  }
}

function executeWriteAheadUserCommit(
  binding: SealedBinding,
  params: {
    readonly eventId: string;
    readonly claimKey: string;
    readonly entryKind: MemoryEntryKind;
    readonly label: string;
    readonly summary: string;
    readonly conditions: string;
    readonly detail: string;
    readonly tags: readonly string[];
    readonly meta: MemoryEntryMetaV1;
    readonly validity: NoteRevisionRecord["validity"];
    readonly trustTier?: TrustTier;
    readonly recordTrustedDecision: boolean;
    readonly intent: "observe" | "replace";
    readonly targetRevisionId?: string | null;
    readonly explicitRevisionId?: string;
    readonly explicitCommitId?: string;
    readonly counterexample?: string | null;
    readonly exposure?: RecallLifecycleRecord["exposure"];
    readonly lockOptions?: SidecarLockOptions;
    readonly beforeSqliteCommitHook?: () => void;
    readonly afterDuplicateIngestHook?: () => void;
    readonly beforeSettleCommitHook?: () => void;
    readonly afterSqliteCommitHook?: () => void;
  },
): TrustedWriteResult {
  const handle = openWorkspaceKernel(binding.workspace, {
    principal: binding.authenticatedPrincipal,
    observation: binding.workspaceObservation,
  });
  try {
    const nowMs = binding.now();
    const grantCheck = checkActiveGrant(binding, handle, nowMs);
    if (!grantCheck.ok) {
      return failWrite(grantCheck.reason);
    }
    const { projectNamespace, coords, repo, kernel } = handle;

    if (params.meta.sourceErrorRevisionId) {
      if (!verifySourceErrorRef(handle, params.meta.sourceErrorRevisionId)) {
        return failWrite("invalid_source_error_revision_id");
      }
    }

    const requestDigest = syncCanonicalSha256({
      kind: "p1b_user_commit_v1",
      eventId: params.eventId,
      claimKey: params.claimKey,
      entryKind: params.entryKind,
      label: params.label,
      summary: params.summary,
      conditions: params.conditions,
      detail: params.detail,
      tags: [...params.tags],
      meta: params.meta,
      validity: params.validity,
      recordTrustedDecision: params.recordTrustedDecision,
      intent: params.intent,
      targetRevisionId: params.targetRevisionId ?? null,
      explicitRevisionId: params.explicitRevisionId ?? null,
      explicitCommitId: params.explicitCommitId ?? null,
      counterexample: params.counterexample ?? null,
      exposure: params.exposure ?? "detail",
    });

    const ingestRequest: IngestRequest = {
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: binding.authenticatedPrincipal,
      grantId: grantCheck.grantId,
      eventId: params.eventId,
      intent: params.intent,
      authority: "authorized_user",
      sourceKind: "chat",
      // Bind complete canonical Phase 1b request digest into M1 ingest payloadDigest (zero DDL change).
      text: `${params.summary} [p1b:${requestDigest}]`,
      observedAt: nowMs,
      scopedClaimKey: { scope: "project", claimKey: params.claimKey },
      baseRevisionId: params.targetRevisionId ?? null,
      tags: params.tags,
    };
    const expectedPayloadDigest = computeIngestPayloadDigest(ingestRequest);

    // Pre-Stage-1 check 1 (Window C lost-reply recovery): if already committed, verify FULL canonical
    // request digest before touching sidecar or creating any revision.
    const alreadyCommitted = tryRecoverAlreadyCommittedResult({
      handle,
      workspace: binding.workspace,
      eventId: params.eventId,
      expectedPayloadDigest,
      expectedClaimKey: params.claimKey,
      expectedTargetRevisionId: params.targetRevisionId ?? null,
      nowMs,
    });
    if (alreadyCommitted !== null) {
      return alreadyCommitted;
    }

    // Pre-Stage-1 check 2 (Window B pending retry): reject mismatched payload BEFORE Stage 1 ever
    // writes or overwrites pre-written verification records in m2-state.json!
    const existingPending = repo.listIngestedMeta(coords).find((m) => m.eventId === params.eventId);
    if (existingPending) {
      if (existingPending.payloadDigest !== expectedPayloadDigest) {
        return failWrite("ingest_conflict:event_id_payload_mismatch");
      }
      if (existingPending.state === "settled") {
        const settledRecover = tryRecoverAlreadyCommittedResult({
          handle,
          workspace: binding.workspace,
          eventId: params.eventId,
          expectedPayloadDigest,
          expectedClaimKey: params.claimKey,
          expectedTargetRevisionId: params.targetRevisionId ?? null,
          nowMs,
        });
        if (settledRecover !== null) return settledRecover;
      }
      if (existingPending.state !== "pending") {
        return failWrite(`ingest_duplicate:non_pending_state:${existingPending.state}`);
      }
    }

    const revId =
      params.explicitRevisionId ??
      deterministicRevisionId("p1b", projectNamespace, coords.taskStreamId, params.eventId);

    // Stage 1 (Write-Ahead Trust-First): ALWAYS check under cross-process lock (even when
    // `recordTrustedDecision` is false) so concurrent same-event requests cannot bypass conflict
    // detection; persist `trustedDecisions[revId]` bound to `requestDigest` when promoted.
    let wroteDecisionProof = false;
    try {
      const prewriteStatus = mutateM2SidecarLocked<"written" | "unchanged" | "conflict">(
        binding.workspace,
        (current) => {
          const prev = current.trustedDecisions?.[revId];
          if (prev) {
            if (prev.requestDigest !== requestDigest) {
              return { nextState: null, result: "conflict" };
            }
            return { nextState: null, result: "unchanged" };
          }
          if (!params.recordTrustedDecision) {
            return { nextState: null, result: "unchanged" };
          }
          const decisionRecord: PersistedTrustedDecision = {
            revisionId: revId,
            claimKey: params.claimKey,
            projectNamespace,
            taskStreamId: coords.taskStreamId,
            principal: binding.authenticatedPrincipal,
            grantId: grantCheck.grantId,
            grantGeneration: grantCheck.grantGeneration,
            channel: "user_turn",
            recordedAt: nowMs,
            requestDigest,
          };
          return {
            nextState: {
              ...current,
              trustedDecisions: {
                ...(current.trustedDecisions ?? {}),
                [revId]: decisionRecord,
              },
            },
            result: "written",
          };
        },
        params.lockOptions,
      );
      if (prewriteStatus === "conflict") {
        return failWrite("ingest_conflict:event_id_payload_mismatch");
      }
      wroteDecisionProof = prewriteStatus === "written";
    } catch (err: unknown) {
      if (err instanceof SidecarLockTimeoutError) {
        return failWrite(err.code);
      }
      throw err;
    }

    // Optional deterministic crash injection between Stage 1 (sidecar pre-write) and Stage 2a (ingest).
    if (params.beforeSqliteCommitHook) {
      params.beforeSqliteCommitHook();
    }

    // Stage 2a: SQLite ingest (also resumes pending uncommitted duplicate event on crash-recovery retry).
    const ingest = kernel.ingest(ingestRequest);
    if (ingest.status === "duplicate" && ingest.alreadyCommitted) {
      const recovered =
        tryRecoverAlreadyCommittedResult({
          handle,
          workspace: binding.workspace,
          eventId: params.eventId,
          expectedPayloadDigest,
          expectedClaimKey: params.claimKey,
          expectedTargetRevisionId: params.targetRevisionId ?? null,
          nowMs,
        }) ?? failWrite("ingest_duplicate:already_committed_not_found");
      if (
        wroteDecisionProof &&
        !recovered.accepted &&
        isSafeToRollbackProof(handle, params.eventId, revId, expectedPayloadDigest, requestDigest)
      ) {
        rollbackUncommittedDecisionProof(binding.workspace, revId, requestDigest, params.lockOptions);
      }
      return recovered;
    }
    if (ingest.status !== "accepted" && ingest.status !== "duplicate") {
      if (
        wroteDecisionProof &&
        ingest.status === "conflict" &&
        ingest.reason === "event_id_payload_mismatch" &&
        isSafeToRollbackProof(handle, params.eventId, revId, expectedPayloadDigest, requestDigest)
      ) {
        rollbackUncommittedDecisionProof(binding.workspace, revId, requestDigest, params.lockOptions);
      }
      return failWrite(`ingest_${ingest.status}:${ingest.reason}`);
    }
    if (ingest.status === "duplicate") {
      if (params.afterDuplicateIngestHook) {
        params.afterDuplicateIngestHook();
      }
      const pendingMeta = repo.listIngestedMeta(coords).find((m) => m.eventId === params.eventId);
      if (pendingMeta?.state === "settled") {
        // Concurrent identical-request executor finished settle between our ingest and state recheck:
        // NEVER delete the shared proof; recover and return the committed revision idempotently!
        const recovered = tryRecoverAlreadyCommittedResult({
          handle,
          workspace: binding.workspace,
          eventId: params.eventId,
          expectedPayloadDigest,
          expectedClaimKey: params.claimKey,
          expectedTargetRevisionId: params.targetRevisionId ?? null,
          nowMs,
        });
        if (recovered !== null) {
          if (
            wroteDecisionProof &&
            !recovered.accepted &&
            isSafeToRollbackProof(handle, params.eventId, revId, expectedPayloadDigest, requestDigest)
          ) {
            rollbackUncommittedDecisionProof(binding.workspace, revId, requestDigest, params.lockOptions);
          }
          return recovered;
        }
      }
      if (!pendingMeta || pendingMeta.state !== "pending") {
        if (
          wroteDecisionProof &&
          isSafeToRollbackProof(handle, params.eventId, revId, expectedPayloadDigest, requestDigest)
        ) {
          rollbackUncommittedDecisionProof(binding.workspace, revId, requestDigest, params.lockOptions);
        }
        return failWrite(`ingest_duplicate:non_pending_state:${pendingMeta?.state ?? "missing"}`);
      }
    }

    // Optional deterministic crash injection AFTER ingest committed pending row and BEFORE settle!
    if (params.beforeSettleCommitHook) {
      params.beforeSettleCommitHook();
    }

    // Stage 2b: Atomic SQLite commitSettle (Step 5b -> Step 6 -> Step 6b -> Steps 7-10)
    const stream = repo.getStreamEpoch(coords)!;
    const persistedMeta: MemoryEntryMetaV1 = { ...params.meta, requestDigest };
    const serializedDetail = appendMemoryEntryMeta(params.detail, persistedMeta);
    const resolvedTrustTier: TrustTier =
      params.trustTier ??
      (params.validity === "proposed"
        ? tierForNewRevision("proposal")
        : params.validity === "disputed"
          ? tierForNewRevision("disputed")
          : tierForNewRevision("user_confirmed"));
    const rev: NoteRevisionRecord = {
      revisionId: revId,
      parentRevisionId: params.targetRevisionId ?? null,
      supersededTargetRevisionId: params.targetRevisionId ?? null,
      scope: "project",
      projectNamespace,
      claimKey: params.claimKey,
      kind: projectEntryKindToNoteKind(params.entryKind),
      effectiveContent: {
        label: params.label,
        summary: params.summary,
        conditions: params.conditions,
        detail: serializedDetail,
        tags: params.tags,
      },
      applicability: params.conditions,
      validity: params.validity,
      trustTier: resolvedTrustTier,
      ...(params.counterexample ? { counterexample: params.counterexample } : {}),
      provenance: {
        sourceKind: "chat",
        sourceRef: `user-turn://${params.eventId}`,
        observedAt: nowMs,
        originatingTaskId: `user-turn-${params.eventId}`,
      },
      grantId: grantCheck.grantId,
      grantGeneration: grantCheck.grantGeneration,
      createdAt: nowMs,
      author: binding.authenticatedPrincipal,
    };

    const lc: RecallLifecycleRecord = {
      revisionId: revId,
      projectNamespace,
      scope: "project",
      exposure: params.exposure ?? "detail",
      retentionState: "active",
      dependencyInvalidated: false,
      invalidationReason: null,
      erasureMarker: null,
      updatedAt: nowMs,
    };

    const edge: EvidenceEdgeRecord = {
      edgeId: `edge-${randomUUID().slice(0, 10)}`,
      projectNamespace,
      originatingTaskId: `user-turn-${params.eventId}`,
      observationId: params.eventId,
      sourceKind: "chat",
      grantId: grantCheck.grantId,
      grantGeneration: grantCheck.grantGeneration,
      targetRevisionId: revId,
      outcome: "observed",
      outcomeDetail: params.summary,
      boundObjectId: null,
      boundObjectVersion: null,
      createdAt: nowMs,
    };

    const dispositions: EventDisposition[] = [
      {
        eventId: params.eventId,
        sequence: ingest.event.sequence,
        kind: "published_revision",
        publishedRevisionId: revId,
      },
    ];
    const commitId =
      params.explicitCommitId ??
      deterministicCommitId("p1b", projectNamespace, coords.taskStreamId, params.eventId);
    const payloadDigest = syncCanonicalSha256({
      commitId,
      dispositions,
      newRevisions: [rev],
      newEvidenceEdges: [edge],
    });

    const settled = kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: binding.authenticatedPrincipal,
      grantId: grantCheck.grantId,
      expectedGrantGeneration: grantCheck.grantGeneration,
      expectedSnapshotRevision: stream.snapshotRevision,
      commitId,
      writerId: `trusted-user-turn:${binding.authenticatedPrincipal}`,
      dispositions,
      payloadDigest,
      eventPayloadDigests: { [params.eventId]: ingest.event.payloadDigest },
      newRevisions: [rev],
      newLifecycles: [lc],
      newEvidenceEdges: [edge],
      alignToHead: true,
      nowMs,
    });

    if (settled.status !== "published" && settled.status !== "already_applied") {
      const recoveredAfterSettleRace = tryRecoverAlreadyCommittedResult({
        handle,
        workspace: binding.workspace,
        eventId: params.eventId,
        expectedPayloadDigest,
        expectedClaimKey: params.claimKey,
        expectedTargetRevisionId: params.targetRevisionId ?? null,
        nowMs,
      });
      if (recoveredAfterSettleRace !== null && recoveredAfterSettleRace.accepted) {
        return recoveredAfterSettleRace;
      }
      const conflictId =
        settled.status === "conflict" ? (settled.conflict?.conflictId ?? null) : null;
      return failWrite(`settle_${settled.status}:${settled.reason}`, conflictId);
    }

    const finalRevId =
      settled.receipt.dispositions.find(
        (d) => d.eventId === params.eventId && d.kind === "published_revision",
      )?.publishedRevisionId ?? revId;

    // Optional deterministic crash injection AFTER SQLite commit (simulates lost response!).
    if (params.afterSqliteCommitHook) {
      params.afterSqliteCommitHook();
    }

    const effectiveProofTier: ProofTier =
      params.entryKind === "open_question_or_proposal"
        ? "unverified"
        : params.recordTrustedDecision
          ? "user_decided"
          : "unverified";

    return {
      accepted: true,
      revisionId: finalRevId,
      entryKind: params.entryKind,
      proofTier: effectiveProofTier,
      validity: params.validity,
      reason: settled.status === "already_applied" ? "already_committed" : "committed",
    };
  } finally {
    handle.close();
  }
}

function executeWriteAheadVerifiedCommit(
  binding: SealedBinding,
  entryKind: "verified_fact" | "worked_error" | "principle_with_boundary",
  input: RecordVerifiedEntryInput,
): TrustedWriteResult {
  const forbidden = checkForbiddenPayloadFields(input, binding.authenticatedPrincipal);
  if (forbidden) return failWrite(forbidden);
  if (!isNonEmpty(input.eventId) || !isNonEmpty(input.claimKey) || !isNonEmpty(input.summary)) {
    return failWrite("missing_required_fields");
  }

  let workedError: WorkedErrorPayload | undefined;
  if (entryKind === "worked_error") {
    const wCheck = validateWorkedErrorPayload(input.workedError);
    if (!wCheck.ok) return failWrite(wCheck.reason);
    workedError = wCheck.payload;
  }

  let principle: PrincipleFourSlotPayload | undefined;
  if (entryKind === "principle_with_boundary") {
    const pCheck = validatePrincipleFourSlotPayload(input.principle);
    if (!pCheck.ok) return failWrite(pCheck.reason);
    principle = pCheck.payload;
  }

  const handle = openWorkspaceKernel(binding.workspace, {
    principal: binding.authenticatedPrincipal,
    observation: binding.workspaceObservation,
  });
  try {
    const nowMs = binding.now();
    const grantCheck = checkActiveGrant(binding, handle, nowMs);
    if (!grantCheck.ok) return failWrite(grantCheck.reason);
    const { projectNamespace, coords, repo, kernel } = handle;

    if (entryKind === "principle_with_boundary" && isNonEmpty(input.sourceErrorRevisionId)) {
      if (!verifySourceErrorRef(handle, input.sourceErrorRevisionId.trim())) {
        return failWrite("invalid_source_error_revision_id");
      }
    }

    const eventId = input.eventId.trim();
    const claimKey = input.claimKey.trim();
    const summary = input.summary.trim();
    const label = isNonEmpty(input.label) ? input.label.trim() : summary.slice(0, 80);
    const conditions = isNonEmpty(input.conditions) ? input.conditions.trim() : "Execution-verified.";
    const baseDetail = isNonEmpty(input.detail) ? input.detail.trim() : summary;
    const tags = [...(input.tags ?? [])];
    const targetRevId = input.supersededTargetRevisionId ?? null;

    const receiptIds = Array.from(
      new Set(
        (input.evidence?.trials ?? [])
          .filter((t) => t && t.isPrimary && t.measured?.receiptId)
          .map((t) => t.measured!.receiptId),
      ),
    );
    const meta: MemoryEntryMetaV1 = {
      schemaVersion: 1,
      entryKind,
      ...(workedError !== undefined ? { workedError } : {}),
      ...(principle !== undefined ? { principle } : {}),
      ...(entryKind === "principle_with_boundary" && isNonEmpty(input.sourceErrorRevisionId)
        ? { sourceErrorRevisionId: input.sourceErrorRevisionId.trim() }
        : {}),
      claimedReceiptIds: receiptIds,
    };

    const requestDigest = syncCanonicalSha256({
      kind: "p1b_verified_commit_v1",
      eventId,
      claimKey,
      entryKind,
      label,
      summary,
      conditions,
      detail: baseDetail,
      tags,
      meta,
      evidence: input.evidence,
      targetRevisionId: targetRevId,
    });

    const ingestRequest: IngestRequest = {
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: binding.authenticatedPrincipal,
      grantId: grantCheck.grantId,
      eventId,
      // `authorized_artifact` events use intent="observe" (only user chat turns exercise intent="replace");
      // supersession authorization & pre-written proof are enforced in commitSettlement Step 5b!
      intent: "observe",
      authority: "authorized_artifact",
      sourceKind: "tool_result",
      // Bind complete canonical Phase 1b request digest (incl. conditions, detail, 4-slots & structured evidence).
      text: `${summary} [p1b:${requestDigest}]`,
      observedAt: nowMs,
      scopedClaimKey: { scope: "project", claimKey },
      baseRevisionId: targetRevId,
      tags,
    };
    const expectedPayloadDigest = computeIngestPayloadDigest(ingestRequest);

    // Pre-Stage-1 check 1 (Window C lost-reply recovery): verify full request digest BEFORE Stage 1!
    const alreadyCommitted = tryRecoverAlreadyCommittedResult({
      handle,
      workspace: binding.workspace,
      eventId,
      expectedPayloadDigest,
      expectedClaimKey: claimKey,
      expectedTargetRevisionId: targetRevId,
      nowMs,
    });
    if (alreadyCommitted !== null) {
      return alreadyCommitted;
    }

    // Pre-Stage-1 check 2 (Window B pending retry): reject mismatched payload BEFORE Stage 1 touches m2-state.json!
    const existingPending = repo.listIngestedMeta(coords).find((m) => m.eventId === eventId);
    if (existingPending) {
      if (existingPending.payloadDigest !== expectedPayloadDigest) {
        return failWrite("ingest_conflict:event_id_payload_mismatch");
      }
      if (existingPending.state === "settled") {
        const settledRecover = tryRecoverAlreadyCommittedResult({
          handle,
          workspace: binding.workspace,
          eventId,
          expectedPayloadDigest,
          expectedClaimKey: claimKey,
          expectedTargetRevisionId: targetRevId,
          nowMs,
        });
        if (settledRecover !== null) return settledRecover;
      }
      if (existingPending.state !== "pending") {
        return failWrite(`ingest_duplicate:non_pending_state:${existingPending.state}`);
      }
    }

    // Build scope-filtered receipt map strictly from receipts minted via tool_execution for this exact scope & grant!
    const currentSidecar = loadM2Sidecar(binding.workspace);
    const scopedReceipts = new Map<string, ExecutionReceipt>();
    for (const r of currentSidecar.executionReceipts ?? []) {
      if (
        r.mintedByChannel === "tool_execution" &&
        r.projectNamespace === projectNamespace &&
        r.taskStreamId === coords.taskStreamId &&
        r.grantId === grantCheck.grantId &&
        r.grantGeneration === grantCheck.grantGeneration
      ) {
        scopedReceipts.set(r.receiptId, r);
      }
    }

    const verdict: Verdict = evaluateEvidence(input.evidence, undefined, scopedReceipts);
    if (verdict.status !== "verified" || verdict.verifiedTrialIds.length === 0) {
      return failWrite(`evidence_not_verified:${verdict.reason}`);
    }
    if (receiptIds.length === 0) {
      return failWrite("evidence_not_verified:receipt_missing");
    }

    const revId = deterministicRevisionId("vf", projectNamespace, coords.taskStreamId, eventId);
    const verdictRecord: PersistedEntryVerdict = {
      revisionId: revId,
      boundClaimKey: claimKey,
      projectNamespace,
      taskStreamId: coords.taskStreamId,
      grantId: grantCheck.grantId,
      grantGeneration: grantCheck.grantGeneration,
      evidence: input.evidence,
      receiptIds,
      verdict,
      verifiedAt: nowMs,
      requestDigest,
    };

    // Stage 1 (Write-Ahead Trust-First): lock + re-read + merge + fsync + rename BEFORE SQLite commit,
    // refusing to overwrite an existing conflicting requestDigest!
    let wroteVerdictProof = false;
    try {
      const prewriteStatus = mutateM2SidecarLocked<"written" | "unchanged" | "conflict">(
        binding.workspace,
        (latest) => {
          const prev = latest.entryVerdicts?.[revId];
          if (prev) {
            if (prev.requestDigest !== requestDigest) {
              return { nextState: null, result: "conflict" };
            }
            return { nextState: null, result: "unchanged" };
          }
          return {
            nextState: {
              ...latest,
              entryVerdicts: {
                ...(latest.entryVerdicts ?? {}),
                [revId]: verdictRecord,
              },
            },
            result: "written",
          };
        },
        input.lockOptions,
      );
      if (prewriteStatus === "conflict") {
        return failWrite("ingest_conflict:event_id_payload_mismatch");
      }
      wroteVerdictProof = prewriteStatus === "written";
    } catch (err: unknown) {
      if (err instanceof SidecarLockTimeoutError) {
        return failWrite(err.code);
      }
      throw err;
    }

    if (input.beforeSqliteCommitHook) {
      input.beforeSqliteCommitHook();
    }

    const ingest = kernel.ingest(ingestRequest);
    if (ingest.status === "duplicate" && ingest.alreadyCommitted) {
      const recovered =
        tryRecoverAlreadyCommittedResult({
          handle,
          workspace: binding.workspace,
          eventId,
          expectedPayloadDigest,
          expectedClaimKey: claimKey,
          expectedTargetRevisionId: targetRevId,
          nowMs,
        }) ?? failWrite("ingest_duplicate:already_committed_not_found");
      if (
        wroteVerdictProof &&
        !recovered.accepted &&
        isSafeToRollbackProof(handle, eventId, revId, expectedPayloadDigest, requestDigest)
      ) {
        rollbackUncommittedVerdictProof(binding.workspace, revId, requestDigest, input.lockOptions);
      }
      return recovered;
    }
    if (ingest.status !== "accepted" && ingest.status !== "duplicate") {
      if (
        wroteVerdictProof &&
        ingest.status === "conflict" &&
        ingest.reason === "event_id_payload_mismatch" &&
        isSafeToRollbackProof(handle, eventId, revId, expectedPayloadDigest, requestDigest)
      ) {
        rollbackUncommittedVerdictProof(binding.workspace, revId, requestDigest, input.lockOptions);
      }
      return failWrite(`ingest_${ingest.status}:${ingest.reason}`);
    }
    if (ingest.status === "duplicate") {
      if (input.afterDuplicateIngestHook) {
        input.afterDuplicateIngestHook();
      }
      const pendingMeta = repo.listIngestedMeta(coords).find((m) => m.eventId === eventId);
      if (pendingMeta?.state === "settled") {
        // Concurrent identical-request executor finished settle between our ingest and state recheck:
        // NEVER delete the shared verdict proof; recover and return the committed revision idempotently!
        const recovered = tryRecoverAlreadyCommittedResult({
          handle,
          workspace: binding.workspace,
          eventId,
          expectedPayloadDigest,
          expectedClaimKey: claimKey,
          expectedTargetRevisionId: targetRevId,
          nowMs,
        });
        if (recovered !== null) {
          if (
            wroteVerdictProof &&
            !recovered.accepted &&
            isSafeToRollbackProof(handle, eventId, revId, expectedPayloadDigest, requestDigest)
          ) {
            rollbackUncommittedVerdictProof(binding.workspace, revId, requestDigest, input.lockOptions);
          }
          return recovered;
        }
      }
      if (!pendingMeta || pendingMeta.state !== "pending") {
        if (
          wroteVerdictProof &&
          isSafeToRollbackProof(handle, eventId, revId, expectedPayloadDigest, requestDigest)
        ) {
          rollbackUncommittedVerdictProof(binding.workspace, revId, requestDigest, input.lockOptions);
        }
        return failWrite(`ingest_duplicate:non_pending_state:${pendingMeta?.state ?? "missing"}`);
      }
    }

    if (input.beforeSettleCommitHook) {
      input.beforeSettleCommitHook();
    }

    const stream = repo.getStreamEpoch(coords)!;
    const persistedMeta: MemoryEntryMetaV1 = { ...meta, requestDigest };
    const serializedDetail = appendMemoryEntryMeta(baseDetail, persistedMeta);

    const rev: NoteRevisionRecord = {
      revisionId: revId,
      parentRevisionId: targetRevId,
      supersededTargetRevisionId: targetRevId,
      scope: "project",
      projectNamespace,
      claimKey,
      kind: projectEntryKindToNoteKind(entryKind),
      effectiveContent: {
        label,
        summary,
        conditions,
        detail: serializedDetail,
        tags,
      },
      applicability: conditions,
      validity: "supported_in_context",
      trustTier: tierForNewRevision("authorized_witness"),
      provenance: {
        sourceKind: "tool_result",
        sourceRef: `tool-exec://${eventId}`,
        observedAt: nowMs,
        originatingTaskId: `tool-exec-${eventId}`,
      },
      grantId: grantCheck.grantId,
      grantGeneration: grantCheck.grantGeneration,
      createdAt: nowMs,
      author: binding.authenticatedPrincipal,
    };

    const lc: RecallLifecycleRecord = {
      revisionId: revId,
      projectNamespace,
      scope: "project",
      exposure: "detail",
      retentionState: "active",
      dependencyInvalidated: false,
      invalidationReason: null,
      erasureMarker: null,
      updatedAt: nowMs,
    };

    const edge: EvidenceEdgeRecord = {
      edgeId: `edge-${randomUUID().slice(0, 10)}`,
      projectNamespace,
      originatingTaskId: `tool-exec-${eventId}`,
      observationId: eventId,
      sourceKind: "tool_result",
      grantId: grantCheck.grantId,
      grantGeneration: grantCheck.grantGeneration,
      targetRevisionId: revId,
      outcome: "observed",
      outcomeDetail: `Verified against receipts: ${receiptIds.join(",")}`,
      boundObjectId: null,
      boundObjectVersion: null,
      createdAt: nowMs,
    };

    const dispositions: EventDisposition[] = [
      {
        eventId,
        sequence: ingest.event.sequence,
        kind: "published_revision",
        publishedRevisionId: revId,
      },
    ];
    const commitId = deterministicCommitId("vf", projectNamespace, coords.taskStreamId, eventId);
    const payloadDigest = syncCanonicalSha256({
      commitId,
      dispositions,
      newRevisions: [rev],
      newEvidenceEdges: [edge],
    });

    const settled = kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: binding.authenticatedPrincipal,
      grantId: grantCheck.grantId,
      expectedGrantGeneration: grantCheck.grantGeneration,
      expectedSnapshotRevision: stream.snapshotRevision,
      commitId,
      writerId: `trusted-tool-exec:${binding.authenticatedPrincipal}`,
      dispositions,
      payloadDigest,
      eventPayloadDigests: { [eventId]: ingest.event.payloadDigest },
      newRevisions: [rev],
      newLifecycles: [lc],
      newEvidenceEdges: [edge],
      alignToHead: true,
      nowMs,
    });

    if (settled.status !== "published" && settled.status !== "already_applied") {
      const recoveredAfterSettleRace = tryRecoverAlreadyCommittedResult({
        handle,
        workspace: binding.workspace,
        eventId,
        expectedPayloadDigest,
        expectedClaimKey: claimKey,
        expectedTargetRevisionId: targetRevId,
        nowMs,
      });
      if (recoveredAfterSettleRace !== null && recoveredAfterSettleRace.accepted) {
        return recoveredAfterSettleRace;
      }
      const conflictId =
        settled.status === "conflict" ? (settled.conflict?.conflictId ?? null) : null;
      return failWrite(`settle_${settled.status}:${settled.reason}`, conflictId);
    }

    const finalRevId =
      settled.receipt.dispositions.find(
        (d) => d.eventId === eventId && d.kind === "published_revision",
      )?.publishedRevisionId ?? revId;

    if (input.afterSqliteCommitHook) {
      input.afterSqliteCommitHook();
    }

    return {
      accepted: true,
      revisionId: finalRevId,
      entryKind,
      proofTier: "execution_witnessed",
      validity: "supported_in_context",
      reason: settled.status === "already_applied" ? "already_committed" : "execution_witnessed",
    };
  } finally {
    handle.close();
  }
}

/**
 * Runtime-enforced dispatchers accepting capability handles and verifying module-private WeakMap brands.
 * Attempting to invoke with a forged plain object or wrong capability handle is deterministically rejected!
 */
export function invokeUserTurnDecision(
  capability: UserTurnCapability,
  input: UserDecisionInput,
): TrustedWriteResult {
  const binding = USER_TURN_BRAND.get(capability);
  if (!binding) return failWrite("untrusted_capability_handle");
  const forbidden = checkForbiddenPayloadFields(input, binding.authenticatedPrincipal);
  if (forbidden) return failWrite(forbidden);
  if (!isNonEmpty(input.eventId) || !isNonEmpty(input.claimKey) || !isNonEmpty(input.summary)) {
    return failWrite("missing_required_fields");
  }
  return executeWriteAheadUserCommit(binding, {
    eventId: input.eventId.trim(),
    claimKey: input.claimKey.trim(),
    entryKind: "decision_or_rule",
    label: isNonEmpty(input.label) ? input.label.trim() : input.summary.trim().slice(0, 80),
    summary: input.summary.trim(),
    conditions: isNonEmpty(input.conditions) ? input.conditions.trim() : "User-decided project rule.",
    detail: isNonEmpty(input.detail) ? input.detail.trim() : input.summary.trim(),
    tags: input.tags ?? [],
    meta: { schemaVersion: 1, entryKind: "decision_or_rule" },
    validity: "supported_in_context",
    recordTrustedDecision: true,
    intent: "observe",
    lockOptions: input.lockOptions,
    beforeSqliteCommitHook: input.beforeSqliteCommitHook,
    afterDuplicateIngestHook: input.afterDuplicateIngestHook,
    beforeSettleCommitHook: input.beforeSettleCommitHook,
    afterSqliteCommitHook: input.afterSqliteCommitHook,
  });
}

export function invokeUserTurnSupersession(
  capability: UserTurnCapability,
  input: SupersedeUserRuleInput,
): TrustedWriteResult {
  const binding = USER_TURN_BRAND.get(capability);
  if (!binding) return failWrite("untrusted_capability_handle");
  const forbidden = checkForbiddenPayloadFields(input, binding.authenticatedPrincipal);
  if (forbidden) return failWrite(forbidden);
  if (
    !isNonEmpty(input.eventId) ||
    !isNonEmpty(input.claimKey) ||
    !isNonEmpty(input.summary) ||
    !isNonEmpty(input.targetRevisionId)
  ) {
    return failWrite("missing_required_fields");
  }
  return executeWriteAheadUserCommit(binding, {
    eventId: input.eventId.trim(),
    claimKey: input.claimKey.trim(),
    entryKind: "decision_or_rule",
    label: isNonEmpty(input.label) ? input.label.trim() : input.summary.trim().slice(0, 80),
    summary: input.summary.trim(),
    conditions: isNonEmpty(input.conditions) ? input.conditions.trim() : "User-decided project rule.",
    detail: isNonEmpty(input.detail) ? input.detail.trim() : input.summary.trim(),
    tags: input.tags ?? [],
    meta: { schemaVersion: 1, entryKind: "decision_or_rule" },
    validity: "supported_in_context",
    recordTrustedDecision: true,
    intent: "replace",
    targetRevisionId: input.targetRevisionId.trim(),
    explicitRevisionId: input.revisionId,
    explicitCommitId: input.commitId,
    lockOptions: input.lockOptions,
    beforeSqliteCommitHook: input.beforeSqliteCommitHook,
    afterDuplicateIngestHook: input.afterDuplicateIngestHook,
    beforeSettleCommitHook: input.beforeSettleCommitHook,
    afterSqliteCommitHook: input.afterSqliteCommitHook,
  });
}

/**
 * Mints a sealed bundle of narrow Object-Capability handles bound to a trusted host context.
 * Strictly for trusted host processes and controlled offline verification — never exposed via bare CLI.
 */
export function createTrustedHostCapabilities(
  input: TrustedHostBinding,
): TrustedHostCapabilityBundle {
  if (!isNonEmpty(input.workspace) || !isNonEmpty(input.authenticatedPrincipal)) {
    throw new Error("TrustedHostBinding requires non-empty workspace and authenticatedPrincipal");
  }
  const binding: SealedBinding = {
    workspace: input.workspace,
    authenticatedPrincipal: input.authenticatedPrincipal.trim(),
    expectedGrantId: input.grantId,
    expectedGrantGeneration: input.grantGeneration,
    workspaceObservation: input.workspaceObservation,
    now: input.now ?? (() => Date.now()),
  };

  const userTurn: UserTurnCapability = {
    recordUserDecision(req) {
      return invokeUserTurnDecision(this, req);
    },
    supersedeUserRule(req) {
      return invokeUserTurnSupersession(this, req);
    },
    confirmWorkedError(req) {
      const sealed = USER_TURN_BRAND.get(this);
      if (!sealed) return failWrite("untrusted_capability_handle");
      const forbidden = checkForbiddenPayloadFields(req, sealed.authenticatedPrincipal);
      if (forbidden) return failWrite(forbidden);
      const wCheck = validateWorkedErrorPayload(req.workedError);
      if (!wCheck.ok) return failWrite(wCheck.reason);
      if (!isNonEmpty(req.eventId) || !isNonEmpty(req.claimKey) || !isNonEmpty(req.summary)) {
        return failWrite("missing_required_fields");
      }
      return executeWriteAheadUserCommit(sealed, {
        eventId: req.eventId.trim(),
        claimKey: req.claimKey.trim(),
        entryKind: "worked_error",
        label: isNonEmpty(req.label) ? req.label.trim() : req.summary.trim().slice(0, 80),
        summary: req.summary.trim(),
        conditions: isNonEmpty(req.conditions) ? req.conditions.trim() : "User-confirmed worked error.",
        detail: isNonEmpty(req.detail) ? req.detail.trim() : req.summary.trim(),
        tags: req.tags ?? [],
        meta: { schemaVersion: 1, entryKind: "worked_error", workedError: wCheck.payload },
        validity: "supported_in_context",
        recordTrustedDecision: true,
        intent: "observe",
        counterexample: wCheck.payload.counterexample ?? null,
        lockOptions: req.lockOptions,
        beforeSqliteCommitHook: req.beforeSqliteCommitHook,
        afterDuplicateIngestHook: req.afterDuplicateIngestHook,
        beforeSettleCommitHook: req.beforeSettleCommitHook,
        afterSqliteCommitHook: req.afterSqliteCommitHook,
      });
    },
    approvePrinciple(req) {
      const sealed = USER_TURN_BRAND.get(this);
      if (!sealed) return failWrite("untrusted_capability_handle");
      const forbidden = checkForbiddenPayloadFields(req, sealed.authenticatedPrincipal);
      if (forbidden) return failWrite(forbidden);
      const pCheck = validatePrincipleFourSlotPayload(req.principle);
      if (!pCheck.ok) return failWrite(pCheck.reason);
      if (!isNonEmpty(req.eventId) || !isNonEmpty(req.claimKey) || !isNonEmpty(req.summary)) {
        return failWrite("missing_required_fields");
      }
      const promote = req.promoteToUserDecided === true;
      return executeWriteAheadUserCommit(sealed, {
        eventId: req.eventId.trim(),
        claimKey: req.claimKey.trim(),
        entryKind: "principle_with_boundary",
        label: isNonEmpty(req.label) ? req.label.trim() : req.summary.trim().slice(0, 80),
        summary: req.summary.trim(),
        conditions: isNonEmpty(req.conditions) ? req.conditions.trim() : pCheck.payload.carryConditions,
        detail: isNonEmpty(req.detail) ? req.detail.trim() : req.summary.trim(),
        tags: req.tags ?? [],
        meta: {
          schemaVersion: 1,
          entryKind: "principle_with_boundary",
          principle: pCheck.payload,
          ...(isNonEmpty(req.sourceErrorRevisionId)
            ? { sourceErrorRevisionId: req.sourceErrorRevisionId.trim() }
            : {}),
        },
        validity: promote ? "supported_in_context" : "proposed",
        recordTrustedDecision: promote,
        intent: "observe",
        lockOptions: req.lockOptions,
        beforeSqliteCommitHook: req.beforeSqliteCommitHook,
        afterDuplicateIngestHook: req.afterDuplicateIngestHook,
        beforeSettleCommitHook: req.beforeSettleCommitHook,
        afterSqliteCommitHook: req.afterSqliteCommitHook,
      });
    },
    recordPrincipleCounterexample(req) {
      const sealed = USER_TURN_BRAND.get(this);
      if (!sealed) return failWrite("untrusted_capability_handle");
      const forbidden = checkForbiddenPayloadFields(req, sealed.authenticatedPrincipal);
      if (forbidden) return failWrite(forbidden);
      if (
        !isNonEmpty(req.eventId) ||
        !isNonEmpty(req.targetPrincipleRevisionId) ||
        !isNonEmpty(req.narrowedFailureBoundary) ||
        !isNonEmpty(req.counterexample)
      ) {
        return failWrite("missing_required_fields");
      }
      const handle = openWorkspaceKernel(sealed.workspace, {
        principal: sealed.authenticatedPrincipal,
        observation: sealed.workspaceObservation,
      });
      let targetRev: NoteRevisionRecord | null;
      let parsedMeta: ReturnType<typeof parseMemoryEntryMeta>;
      try {
        targetRev = handle.repo.getRevision(req.targetPrincipleRevisionId.trim());
        parsedMeta = parseMemoryEntryMeta(targetRev?.effectiveContent.detail);
      } finally {
        handle.close();
      }
      if (!targetRev || parsedMeta.kind !== "valid" || parsedMeta.meta.entryKind !== "principle_with_boundary" || !parsedMeta.meta.principle) {
        return failWrite("target_not_principle_with_boundary");
      }
      const nextPrinciple: PrincipleFourSlotPayload = {
        ...parsedMeta.meta.principle,
        failureBoundary: req.narrowedFailureBoundary.trim(),
      };
      return executeWriteAheadUserCommit(sealed, {
        eventId: req.eventId.trim(),
        claimKey: targetRev.claimKey,
        entryKind: "principle_with_boundary",
        label: targetRev.effectiveContent.label,
        summary: isNonEmpty(req.summary) ? req.summary.trim() : `${targetRev.effectiveContent.summary} [Narrowed by counterexample]`,
        conditions: targetRev.effectiveContent.conditions,
        detail: `${targetRev.effectiveContent.summary}\nFailure boundary: ${nextPrinciple.failureBoundary}\nCounterexample: ${req.counterexample.trim()}`,
        tags: targetRev.effectiveContent.tags,
        meta: {
          schemaVersion: 1,
          entryKind: "principle_with_boundary",
          principle: nextPrinciple,
          ...(parsedMeta.meta.sourceErrorRevisionId
            ? { sourceErrorRevisionId: parsedMeta.meta.sourceErrorRevisionId }
            : {}),
        },
        validity: req.markDisputed ? "disputed" : "supported_in_context",
        trustTier: req.markDisputed
          ? tierForNewRevision("disputed", targetRev.trustTier)
          : tierForNewRevision("user_confirmed"),
        recordTrustedDecision: true,
        intent: "replace",
        targetRevisionId: targetRev.revisionId,
        counterexample: req.counterexample.trim(),
        lockOptions: req.lockOptions,
        beforeSqliteCommitHook: req.beforeSqliteCommitHook,
        afterDuplicateIngestHook: req.afterDuplicateIngestHook,
        beforeSettleCommitHook: req.beforeSettleCommitHook,
        afterSqliteCommitHook: req.afterSqliteCommitHook,
      });
    },
    rejectProposal(req) {
      const sealed = USER_TURN_BRAND.get(this);
      if (!sealed) return failWrite("untrusted_capability_handle");
      const forbidden = checkForbiddenPayloadFields(req, sealed.authenticatedPrincipal);
      if (forbidden) return failWrite(forbidden);
      if (!isNonEmpty(req.eventId) || !isNonEmpty(req.targetProposalRevisionId) || !isNonEmpty(req.rejectedReason)) {
        return failWrite("missing_required_fields");
      }
      const handle = openWorkspaceKernel(sealed.workspace, {
        principal: sealed.authenticatedPrincipal,
        observation: sealed.workspaceObservation,
      });
      let targetRev: NoteRevisionRecord | null;
      try {
        targetRev = handle.repo.getRevision(req.targetProposalRevisionId.trim());
      } finally {
        handle.close();
      }
      if (!targetRev || (targetRev.validity !== "proposed" && targetRev.trustTier !== "auto")) {
        return failWrite("target_not_proposed");
      }
      return executeWriteAheadUserCommit(sealed, {
        eventId: req.eventId.trim(),
        claimKey: targetRev.claimKey,
        entryKind: "open_question_or_proposal",
        label: `Rejected: ${targetRev.effectiveContent.label}`,
        summary: `Rejected proposal: ${req.rejectedReason.trim()}`,
        conditions: "Archived rejected proposal.",
        detail: `Rejected reason: ${req.rejectedReason.trim()}`,
        tags: targetRev.effectiveContent.tags,
        meta: { schemaVersion: 1, entryKind: "open_question_or_proposal" },
        validity: "superseded",
        // Record trustedDecision so Step 5b verifies user authorization uniformly across all supersessions.
        recordTrustedDecision: true,
        intent: "replace",
        targetRevisionId: targetRev.revisionId,
        exposure: "archived",
        lockOptions: req.lockOptions,
        beforeSqliteCommitHook: req.beforeSqliteCommitHook,
        afterDuplicateIngestHook: req.afterDuplicateIngestHook,
        beforeSettleCommitHook: req.beforeSettleCommitHook,
        afterSqliteCommitHook: req.afterSqliteCommitHook,
      });
    },
    updateCheckpoint(req) {
      const sealed = USER_TURN_BRAND.get(this);
      if (!sealed) {
        return {
          accepted: false,
          reason: "untrusted_capability_handle",
          checkpointRevision: null,
          checkpoint: null,
          downgradedToBlocked: false,
        };
      }
      return executeUpdateCheckpoint(sealed, req);
    },
    recordDecisionPoint(req) {
      const sealed = USER_TURN_BRAND.get(this);
      if (!sealed) {
        return { accepted: false, reason: "untrusted_capability_handle", decisionId: null };
      }
      return executeRecordDecisionPoint(sealed, req);
    },
    reviewDecisionOutcome(req) {
      const sealed = USER_TURN_BRAND.get(this);
      if (!sealed) {
        return {
          accepted: false,
          reason: "untrusted_capability_handle",
          decisionId: null,
          outcome: null,
          spawnedErrorRevisionId: null,
        };
      }
      return executeReviewDecisionOutcome(sealed, req, (workedInput) =>
        this.confirmWorkedError(workedInput),
      );
    },
    recordTrialFeedback(req) {
      const sealed = USER_TURN_BRAND.get(this);
      if (!sealed) {
        return {
          accepted: false,
          reason: "untrusted_capability_handle",
          trialId: null,
          result: null,
          disputed: false,
        };
      }
      return executeRecordTrialFeedback(sealed, req);
    },
    clearCrossScriptReview(req) {
      const sealed = USER_TURN_BRAND.get(this);
      if (!sealed) {
        return {
          accepted: false,
          reason: "untrusted_capability_handle",
          claimKey: null,
          clearedRevisionIds: [],
        };
      }
      return executeClearCrossScriptReview(sealed, req);
    },
  };
  USER_TURN_BRAND.set(userTurn, binding);

  const toolExecution: ToolExecutionCapability = {
    mintExecutionReceipt(req) {
      const sealed = TOOL_EXECUTION_BRAND.get(this);
      if (!sealed) return { accepted: false, receiptId: null, reason: "untrusted_capability_handle" };
      const forbidden = checkForbiddenPayloadFields(req, sealed.authenticatedPrincipal);
      if (forbidden) return { accepted: false, receiptId: null, reason: forbidden };
      if (!isNonEmpty(req.eventId) || !isNonEmpty(req.command) || typeof req.outputExcerpt !== "string") {
        return { accepted: false, receiptId: null, reason: "invalid_receipt_fields" };
      }
      if (!Number.isInteger(req.exitCode)) {
        return { accepted: false, receiptId: null, reason: "exit_code_must_be_integer" };
      }
      if (Buffer.byteLength(req.outputExcerpt, "utf8") > 2048) {
        return { accepted: false, receiptId: null, reason: "output_excerpt_too_large" };
      }

      const handle = openWorkspaceKernel(sealed.workspace, {
        principal: sealed.authenticatedPrincipal,
        observation: sealed.workspaceObservation,
      });
      let projectNamespace: string;
      let coords: WorkspaceCoordinates;
      let grantId: string;
      let grantGeneration: number;
      const nowMs = sealed.now();
      try {
        const grantCheck = checkActiveGrant(sealed, handle, nowMs);
        if (!grantCheck.ok) {
          return { accepted: false, receiptId: null, reason: grantCheck.reason };
        }
        projectNamespace = handle.projectNamespace;
        coords = handle.coords;
        grantId = grantCheck.grantId;
        grantGeneration = grantCheck.grantGeneration;
      } finally {
        handle.close();
      }

      const eventId = req.eventId.trim();
      const receiptId = `receipt-${eventId}`;
      const newReceipt: ScopedExecutionReceipt = {
        receiptId,
        eventId,
        command: req.command.trim(),
        exitCode: req.exitCode,
        outputExcerpt: req.outputExcerpt,
        observedAt: nowMs,
        projectNamespace,
        taskStreamId: coords.taskStreamId,
        grantId,
        grantGeneration,
        mintedByChannel: "tool_execution",
      };

      try {
        return mutateM2SidecarLocked<MintReceiptResult>(
          sealed.workspace,
          (current) => {
            const existing = current.executionReceipts ?? [];
            if (existing.some((r) => r.eventId === eventId || r.receiptId === receiptId)) {
              return {
                nextState: null,
                result: { accepted: false, receiptId: null, reason: "duplicate_receipt_event_id" },
              };
            }
            const nextRev = (current.stateRevision ?? 0) + 1;
            return {
              nextState: {
                ...current,
                executionReceipts: [...existing, newReceipt],
              },
              result: {
                accepted: true,
                receiptId,
                stateRevision: nextRev,
                reason: "minted",
              },
            };
          },
          req.lockOptions,
        );
      } catch (err: unknown) {
        if (err instanceof SidecarLockTimeoutError) {
          return { accepted: false, receiptId: null, reason: err.code };
        }
        throw err;
      }
    },
    recordVerifiedFact(req) {
      const sealed = TOOL_EXECUTION_BRAND.get(this);
      if (!sealed) return failWrite("untrusted_capability_handle");
      return executeWriteAheadVerifiedCommit(sealed, "verified_fact", req);
    },
    recordVerifiedError(req) {
      const sealed = TOOL_EXECUTION_BRAND.get(this);
      if (!sealed) return failWrite("untrusted_capability_handle");
      return executeWriteAheadVerifiedCommit(sealed, "worked_error", req);
    },
    recordVerifiedPrinciple(req) {
      const sealed = TOOL_EXECUTION_BRAND.get(this);
      if (!sealed) return failWrite("untrusted_capability_handle");
      return executeWriteAheadVerifiedCommit(sealed, "principle_with_boundary", req);
    },
    observeCheckpointWaiting(req) {
      const sealed = TOOL_EXECUTION_BRAND.get(this);
      if (!sealed) {
        return {
          accepted: false,
          reason: "untrusted_capability_handle",
          checkpointRevision: null,
          checkpoint: null,
          downgradedToBlocked: false,
        };
      }
      return executeObserveCheckpointWaiting(sealed, req);
    },
    linkDecisionOutcome(req) {
      const sealed = TOOL_EXECUTION_BRAND.get(this);
      if (!sealed) {
        return {
          accepted: false,
          reason: "untrusted_capability_handle",
          decisionId: null,
          outcome: null,
          spawnedErrorRevisionId: null,
        };
      }
      return executeLinkDecisionOutcome(sealed, req);
    },
    openExperienceTrial(req) {
      const sealed = TOOL_EXECUTION_BRAND.get(this);
      if (!sealed) {
        return { accepted: false, reason: "untrusted_capability_handle", trialId: null };
      }
      return executeOpenExperienceTrial(sealed, req);
    },
    recordTrialOutcome(req) {
      const sealed = TOOL_EXECUTION_BRAND.get(this);
      if (!sealed) {
        return {
          accepted: false,
          reason: "untrusted_capability_handle",
          trialId: null,
          result: null,
          disputed: false,
        };
      }
      return executeRecordTrialOutcome(sealed, req);
    },
    runContainerCheck(req) {
      const sealed = TOOL_EXECUTION_BRAND.get(this);
      if (!sealed) {
        return {
          accepted: false,
          reason: "untrusted_capability_handle",
          receiptId: null,
          exitCode: null,
          outputExcerpt: "",
          truncated: false,
          durationMs: null,
        };
      }
      return executeRunContainerCheck(sealed, req);
    },
  };
  TOOL_EXECUTION_BRAND.set(toolExecution, binding);

  const artifactObserver: ArtifactObserverCapability = {
    recordArtifactBoundFact(req) {
      const sealed = ARTIFACT_OBSERVER_BRAND.get(this);
      if (!sealed) return failWrite("untrusted_capability_handle");
      const forbidden = checkForbiddenPayloadFields(req, sealed.authenticatedPrincipal);
      if (forbidden) return failWrite(forbidden);
      if (
        !isNonEmpty(req.eventId) ||
        !isNonEmpty(req.claimKey) ||
        !isNonEmpty(req.summary) ||
        !isNonEmpty(req.boundObjectId) ||
        !isNonEmpty(req.boundObjectVersion) ||
        !isArtifactSourceKind(req.sourceKind)
      ) {
        return failWrite("invalid_artifact_binding");
      }

      const handle = openWorkspaceKernel(sealed.workspace, {
        principal: sealed.authenticatedPrincipal,
        observation: sealed.workspaceObservation,
      });
      try {
        const nowMs = sealed.now();
        const grantCheck = checkActiveGrant(sealed, handle, nowMs);
        if (!grantCheck.ok) return failWrite(grantCheck.reason);
        const { projectNamespace, coords, repo, kernel } = handle;

        const eventId = req.eventId.trim();
        const claimKey = req.claimKey.trim();
        const summary = req.summary.trim();
        const label = isNonEmpty(req.label) ? req.label.trim() : summary.slice(0, 80);
        const conditions = isNonEmpty(req.conditions)
          ? req.conditions.trim()
          : `Bound to ${req.boundObjectId.trim()}@${req.boundObjectVersion.trim()}.`;
        const baseDetail = isNonEmpty(req.detail) ? req.detail.trim() : summary;
        const tags = [...(req.tags ?? [])];
        const targetRevId = req.supersededTargetRevisionId ?? null;

        const requestDigest = syncCanonicalSha256({
          kind: "p1b_artifact_commit_v1",
          eventId,
          claimKey,
          sourceKind: req.sourceKind,
          boundObjectId: req.boundObjectId.trim(),
          boundObjectVersion: req.boundObjectVersion.trim(),
          contentIdentity: req.contentIdentity ?? null,
          label,
          summary,
          conditions,
          detail: baseDetail,
          tags,
          targetRevisionId: targetRevId,
        });

        const ingestRequest: IngestRequest = {
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords,
          principal: sealed.authenticatedPrincipal,
          grantId: grantCheck.grantId,
          eventId,
          intent: "observe",
          authority: "authorized_artifact",
          sourceKind: req.sourceKind as SourceKind,
          text: `${summary} [p1b:${requestDigest}]`,
          observedAt: nowMs,
          scopedClaimKey: { scope: "project", claimKey },
          baseRevisionId: targetRevId,
          artifactBinding: {
            boundObjectId: req.boundObjectId.trim(),
            boundObjectVersion: req.boundObjectVersion.trim(),
            contentIdentity: req.contentIdentity ?? null,
          },
          tags,
        };
        const expectedPayloadDigest = computeIngestPayloadDigest(ingestRequest);

        const alreadyCommitted = tryRecoverAlreadyCommittedResult({
          handle,
          workspace: sealed.workspace,
          eventId,
          expectedPayloadDigest,
          expectedClaimKey: claimKey,
          expectedTargetRevisionId: targetRevId,
          nowMs,
        });
        if (alreadyCommitted !== null) {
          return alreadyCommitted;
        }

        const existingPending = repo.listIngestedMeta(coords).find((m) => m.eventId === eventId);
        if (existingPending) {
          if (existingPending.payloadDigest !== expectedPayloadDigest) {
            return failWrite("ingest_conflict:event_id_payload_mismatch");
          }
          if (existingPending.state === "settled") {
            const settledRecover = tryRecoverAlreadyCommittedResult({
              handle,
              workspace: sealed.workspace,
              eventId,
              expectedPayloadDigest,
              expectedClaimKey: claimKey,
              expectedTargetRevisionId: targetRevId,
              nowMs,
            });
            if (settledRecover !== null) return settledRecover;
          }
          if (existingPending.state !== "pending") {
            return failWrite(`ingest_duplicate:non_pending_state:${existingPending.state}`);
          }
        }

        const ingest = kernel.ingest(ingestRequest);
        if (ingest.status === "duplicate" && ingest.alreadyCommitted) {
          return (
            tryRecoverAlreadyCommittedResult({
              handle,
              workspace: sealed.workspace,
              eventId,
              expectedPayloadDigest,
              expectedClaimKey: claimKey,
              expectedTargetRevisionId: targetRevId,
              nowMs,
            }) ?? failWrite("ingest_duplicate:already_committed_not_found")
          );
        }
        if (ingest.status !== "accepted" && ingest.status !== "duplicate") {
          return failWrite(`ingest_${ingest.status}:${ingest.reason}`);
        }
        if (ingest.status === "duplicate") {
          const pendingMeta = repo.listIngestedMeta(coords).find((m) => m.eventId === eventId);
          if (pendingMeta?.state === "settled") {
            const recovered = tryRecoverAlreadyCommittedResult({
              handle,
              workspace: sealed.workspace,
              eventId,
              expectedPayloadDigest,
              expectedClaimKey: claimKey,
              expectedTargetRevisionId: targetRevId,
              nowMs,
            });
            if (recovered !== null) return recovered;
          }
          if (!pendingMeta || pendingMeta.state !== "pending") {
            return failWrite(`ingest_duplicate:non_pending_state:${pendingMeta?.state ?? "missing"}`);
          }
        }

        if (req.beforeSettleCommitHook) {
          req.beforeSettleCommitHook();
        }

        const stream = repo.getStreamEpoch(coords)!;
        const revId = deterministicRevisionId("ab", projectNamespace, coords.taskStreamId, eventId);
        const meta: MemoryEntryMetaV1 = { schemaVersion: 1, entryKind: "verified_fact", requestDigest };
        const detail = appendMemoryEntryMeta(baseDetail, meta);

        const rev: NoteRevisionRecord = {
          revisionId: revId,
          parentRevisionId: targetRevId,
          supersededTargetRevisionId: targetRevId,
          scope: "project",
          projectNamespace,
          claimKey,
          kind: "pattern",
          effectiveContent: {
            label,
            summary,
            conditions,
            detail,
            tags,
          },
          applicability: conditions,
          validity: "supported_in_context",
          trustTier: tierForNewRevision("authorized_witness"),
          provenance: {
            sourceKind: req.sourceKind,
            sourceRef: `${req.boundObjectId.trim()}@${req.boundObjectVersion.trim()}`,
            observedAt: nowMs,
            originatingTaskId: `artifact-obs-${eventId}`,
          },
          grantId: grantCheck.grantId,
          grantGeneration: grantCheck.grantGeneration,
          createdAt: nowMs,
          author: sealed.authenticatedPrincipal,
        };

        const lc: RecallLifecycleRecord = {
          revisionId: revId,
          projectNamespace,
          scope: "project",
          exposure: "detail",
          retentionState: "active",
          dependencyInvalidated: false,
          invalidationReason: null,
          erasureMarker: null,
          updatedAt: nowMs,
        };

        const edge: EvidenceEdgeRecord = {
          edgeId: `edge-${randomUUID().slice(0, 10)}`,
          projectNamespace,
          originatingTaskId: `artifact-obs-${eventId}`,
          observationId: eventId,
          sourceKind: req.sourceKind,
          grantId: grantCheck.grantId,
          grantGeneration: grantCheck.grantGeneration,
          targetRevisionId: revId,
          outcome: "observed",
          outcomeDetail: summary,
          boundObjectId: req.boundObjectId.trim(),
          boundObjectVersion: req.boundObjectVersion.trim(),
          contentIdentity: req.contentIdentity ?? null,
          worktreeId: coords.worktreeId,
          createdAt: nowMs,
        };

        const dispositions: EventDisposition[] = [
          {
            eventId,
            sequence: ingest.event.sequence,
            kind: "published_revision",
            publishedRevisionId: revId,
          },
        ];
        const commitId = deterministicCommitId("ab", projectNamespace, coords.taskStreamId, eventId);
        const payloadDigest = syncCanonicalSha256({
          commitId,
          dispositions,
          newRevisions: [rev],
          newEvidenceEdges: [edge],
        });

        const settled = kernel.settle({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords,
          principal: sealed.authenticatedPrincipal,
          grantId: grantCheck.grantId,
          expectedGrantGeneration: grantCheck.grantGeneration,
          expectedSnapshotRevision: stream.snapshotRevision,
          commitId,
          writerId: `trusted-artifact-obs:${sealed.authenticatedPrincipal}`,
          dispositions,
          payloadDigest,
          eventPayloadDigests: { [eventId]: ingest.event.payloadDigest },
          newRevisions: [rev],
          newLifecycles: [lc],
          newEvidenceEdges: [edge],
          alignToHead: true,
          nowMs,
        });

        if (settled.status !== "published" && settled.status !== "already_applied") {
          const recoveredAfterSettleRace = tryRecoverAlreadyCommittedResult({
            handle,
            workspace: sealed.workspace,
            eventId,
            expectedPayloadDigest,
            expectedClaimKey: claimKey,
            expectedTargetRevisionId: targetRevId,
            nowMs,
          });
          if (recoveredAfterSettleRace !== null && recoveredAfterSettleRace.accepted) {
            return recoveredAfterSettleRace;
          }
          const conflictId =
            settled.status === "conflict" ? (settled.conflict?.conflictId ?? null) : null;
          return failWrite(`settle_${settled.status}:${settled.reason}`, conflictId);
        }

        const finalRevId =
          settled.receipt.dispositions.find(
            (d) => d.eventId === eventId && d.kind === "published_revision",
          )?.publishedRevisionId ?? revId;

        if (req.afterSqliteCommitHook) {
          req.afterSqliteCommitHook();
        }

        // Artifact binding proves version & attribution ONLY; NEVER execution_witnessed!
        return {
          accepted: true,
          revisionId: finalRevId,
          entryKind: "verified_fact",
          proofTier: "artifact_bound",
          validity: "supported_in_context",
          reason: settled.status === "already_applied" ? "already_committed" : "artifact_bound",
        };
      } finally {
        handle.close();
      }
    },
  };
  ARTIFACT_OBSERVER_BRAND.set(artifactObserver, binding);

  return {
    userTurn,
    toolExecution,
    artifactObserver,
    createIndependentGrader(graderId: string): IndependentGraderCapability {
      if (!isNonEmpty(graderId)) {
        throw new Error("IndependentGraderCapability requires non-empty graderId");
      }
      const fixedGraderId = graderId.trim();
      const graderBinding: SealedGraderBinding = { ...binding, graderId: fixedGraderId };
      const cap: IndependentGraderCapability = {
        graderId: fixedGraderId,
        recordIndependentGrading(req) {
          const sealed = INDEPENDENT_GRADER_BRAND.get(this);
          if (!sealed) {
            return {
              accepted: false,
              exposure: "warning",
              chapterRevisionId: null,
              refuted: false,
              reason: "untrusted_capability_handle",
            };
          }
          const forbidden = checkForbiddenPayloadFields(req, sealed.authenticatedPrincipal);
          if (forbidden) {
            return {
              accepted: false,
              exposure: "warning",
              chapterRevisionId: null,
              refuted: false,
              reason: forbidden,
            };
          }
          if (!isNonEmpty(req.readerId) || normId(req.readerId) === normId(sealed.graderId)) {
            return {
              accepted: false,
              exposure: "warning",
              chapterRevisionId: null,
              refuted: false,
              reason: "self_grading_rejected",
            };
          }
          const handle = openWorkspaceKernel(sealed.workspace, {
            principal: sealed.authenticatedPrincipal,
            observation: sealed.workspaceObservation,
          });
          try {
            const nowMs = sealed.now();
            const grantCheck = checkActiveGrant(sealed, handle, nowMs);
            if (!grantCheck.ok) {
              return {
                accepted: false,
                exposure: "warning",
                chapterRevisionId: null,
                refuted: false,
                reason: grantCheck.reason,
              };
            }
            // Reject grading credit against a demoted/unverified Phase 1b record!
            const targetRev = handle.repo.getRevision(req.noteId);
            if (!targetRev) {
              return {
                accepted: false,
                exposure: "warning",
                chapterRevisionId: null,
                refuted: false,
                reason: "target_note_not_found",
              };
            }
            const sidecar = loadM2Sidecar(sealed.workspace);
            const trust = evaluateRevisionTrust({
              revision: targetRev,
              coords: handle.coords,
              executionReceipts: sidecar.executionReceipts ?? [],
              entryVerdicts: sidecar.entryVerdicts ?? {},
              trustedDecisions: sidecar.trustedDecisions ?? {},
              evidenceEdges: handle.repo.getEvidenceForRevision(req.noteId),
              isGrantActive: (gid, gen) =>
                handle.repo.isSourceGrantActive(gid, gen, nowMs, {
                  projectNamespace: handle.projectNamespace,
                }),
            });
            if (!trust.isLegacyRecord && (trust.demoted || trust.effectiveValidity === "proposed")) {
              return {
                accepted: false,
                exposure: "warning",
                chapterRevisionId: null,
                refuted: false,
                reason: `target_demoted:${trust.demotionReason ?? "unverified"}`,
              };
            }
          } finally {
            handle.close();
          }

          const out = runRecordVariant({
            workspace: sealed.workspace,
            readerId: req.readerId,
            noteId: req.noteId,
            eventId: req.eventId,
            lineage: req.lineage,
            role: req.role,
            assisted: req.assisted,
            firstAttemptPassed: req.passed,
            changedCondition: req.changedCondition,
            variantPremise: req.variantPremise,
            variantMethod: req.variantMethod,
            variantOutcome: req.variantOutcome,
            evidence: req.evidence,
            grading: {
              graderId: sealed.graderId,
              attemptRef: req.attemptRef,
              passed: req.passed,
            },
            bookId: req.bookId,
            tag: req.tag,
          });
          return {
            accepted: true,
            exposure: out.exposure,
            chapterRevisionId: out.chapterRevisionId,
            refuted: out.refuted,
            reason: "graded",
          };
        },
      };
      INDEPENDENT_GRADER_BRAND.set(cap, graderBinding);
      return cap;
    },
  };
}

export function runOwnerConfiguredContainerCheck(
  binding: TrustedHostBinding,
  run: RunContainerCheckInput,
): RunContainerCheckResult {
  if (!isNonEmpty(binding.workspace) || !isNonEmpty(binding.authenticatedPrincipal)) {
    return {
      accepted: false,
      reason: "invalid_check",
      receiptId: null,
      exitCode: null,
      outputExcerpt: "",
      truncated: false,
      durationMs: null,
    };
  }
  const sealed: SealedBinding = {
    workspace: binding.workspace,
    authenticatedPrincipal: binding.authenticatedPrincipal.trim(),
    expectedGrantId: binding.grantId,
    expectedGrantGeneration: binding.grantGeneration,
    workspaceObservation: binding.workspaceObservation,
    now: binding.now ?? (() => Date.now()),
  };
  return executeRunContainerCheck(sealed, run);
}

/**
 * Inspects a Phase 1b revision with full reopen trust re-verification, sanitized body rendering,
 * and A03/N03-safe resolution of any one-way `sourceErrorRevisionId` reference on principles.
 */
export function inspectEntryWithTrust(input: {
  readonly workspace: string;
  readonly revisionId: string;
  readonly principal?: string;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}): {
  readonly status: "ok" | "unavailable" | "revoked";
  readonly revisionId: string;
  readonly trust?: RevisionTrustEvaluation;
  readonly historical?: boolean;
  readonly renderedDetail?: string;
  readonly sourceErrorStatus?: "available" | "unavailable" | "none";
  readonly sourceErrorSummary?: string | null;
} {
  const opened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
    observation: input.workspaceObservation,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });
  if (opened.status === "revoked") {
    return { status: "revoked", revisionId: input.revisionId };
  }
  if (opened.status !== "ok") {
    return { status: "unavailable", revisionId: input.revisionId };
  }
  const handle = opened.handle;
  try {
    const nowMs = input.nowMs ?? Date.now();
    const { projectNamespace, coords, repo } = handle;
    const rev = repo.getRevision(input.revisionId);
    const lc = repo.getLifecycle(input.revisionId);
    if (
      !rev ||
      rev.projectNamespace !== projectNamespace ||
      !lc ||
      lc.retentionState === "erased" ||
      lc.retentionState === "revoked"
    ) {
      return { status: "unavailable", revisionId: input.revisionId };
    }
    if (!repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, nowMs, { projectNamespace })) {
      return { status: "revoked", revisionId: input.revisionId };
    }

    const sidecar = loadM2Sidecar(input.workspace);
    const edges = repo.getEvidenceForRevision(input.revisionId);
    const trust = evaluateRevisionTrust({
      revision: rev,
      coords,
      executionReceipts: sidecar.executionReceipts ?? [],
      entryVerdicts: sidecar.entryVerdicts ?? {},
      trustedDecisions: sidecar.trustedDecisions ?? {},
      evidenceEdges: edges,
      isGrantActive: (gid, gen) => repo.isSourceGrantActive(gid, gen, nowMs, { projectNamespace }),
    });
    const historical =
      rev.validity === "superseded" || repo.isRevisionSuperseded(projectNamespace, rev.revisionId);
    const renderedDetail = renderSanitizedBodyWithVerifiedWitness(
      formatDetailForModel(rev.effectiveContent.detail),
      trust,
    );

    let sourceErrorStatus: "available" | "unavailable" | "none" = "none";
    let sourceErrorSummary: string | null = null;
    const parsed = parseMemoryEntryMeta(rev.effectiveContent.detail);
    if (parsed.kind === "valid" && parsed.meta.sourceErrorRevisionId) {
      const srcId = parsed.meta.sourceErrorRevisionId;
      const srcRev = repo.getRevision(srcId);
      const srcLc = repo.getLifecycle(srcId);
      const srcActive =
        srcRev !== null &&
        srcRev.projectNamespace === projectNamespace &&
        srcLc !== null &&
        srcLc.retentionState !== "erased" &&
        srcLc.retentionState !== "revoked" &&
        repo.isSourceGrantActive(srcRev.grantId, srcRev.grantGeneration, nowMs, { projectNamespace });
      if (srcActive && srcRev) {
        sourceErrorStatus = "available";
        sourceErrorSummary = sanitizeLegacyWitnessLinesOnly(
          stripRawEntryMetaMarkers(srcRev.effectiveContent.summary),
        );
      } else {
        // A03 / N03: NEVER leak erased or revoked source error title or body!
        sourceErrorStatus = "unavailable";
        sourceErrorSummary = null;
      }
    }

    return {
      status: "ok",
      revisionId: rev.revisionId,
      trust,
      historical,
      renderedDetail,
      sourceErrorStatus,
      sourceErrorSummary,
    };
  } finally {
    handle.close();
  }
}
