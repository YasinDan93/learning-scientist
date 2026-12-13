// Phase 1b fail-closed proof-tier stratification and delivery witness sanitization.
// Pure functions. No natural-language parsing. No domain vocabulary. No CJK. No IO imports.

import type {
  EvidenceEdgeRecord,
  NoteKind,
  NoteRevisionRecord,
  NoteValidity,
  SourceKind,
  WorkspaceCoordinates,
} from "../store/types.ts";
import { isArtifactSourceKind } from "../store/types.ts";
import type { TrustTier } from "./trust-tier.ts";
import {
  inferLegacyEntryKindFromNoteKind,
  MEMORY_ENTRY_META_PREFIX,
  parseEntryTrustHeader,
  parseMemoryEntryMeta,
  type MemoryEntryKind,
  type ParsedEntryTrustHeader,
} from "./entry-taxonomy.ts";
import {
  evaluateEvidence,
  type ExecutionReceipt,
  type StructuredEvidenceV0,
  type Verdict,
} from "./fail-closed-verifier.ts";

export type ProofTier =
  | "execution_witnessed"
  | "artifact_bound"
  | "user_decided"
  | "unverified";

/** Execution receipt extended with optional trusted-host scope binding fields (Phase 1b). */
export interface ScopedExecutionReceipt extends ExecutionReceipt {
  readonly projectNamespace?: string;
  readonly taskStreamId?: string;
  readonly grantId?: string;
  readonly grantGeneration?: number;
  readonly mintedByChannel?: "tool_execution";
}

export interface PersistedEntryVerdict {
  readonly revisionId: string;
  readonly boundClaimKey: string;
  readonly projectNamespace: string;
  readonly taskStreamId: string;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly evidence: StructuredEvidenceV0;
  readonly receiptIds: readonly string[];
  readonly verdict: Verdict;
  readonly verifiedAt: number;
  readonly requestDigest?: string;
}

export interface PersistedTrustedDecision {
  readonly revisionId: string;
  readonly claimKey: string;
  readonly projectNamespace: string;
  readonly taskStreamId: string;
  readonly principal: string;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly channel: "user_turn";
  readonly recordedAt: number;
  readonly requestDigest?: string;
}

export interface RevisionTrustEvaluation {
  readonly isLegacyRecord: boolean;
  readonly isMalformedNewRecord: boolean;
  readonly entryKind: MemoryEntryKind;
  readonly proofTier: ProofTier;
  readonly effectiveValidity: NoteValidity;
  readonly demoted: boolean;
  readonly demotionReason: string | null;
  readonly verifiedReceiptIds: readonly string[];
  readonly verifiedTrialIds: readonly string[];
}

export interface PersistedTrustStateSnapshot {
  readonly executionReceipts: readonly ScopedExecutionReceipt[];
  readonly entryVerdicts: Readonly<Record<string, PersistedEntryVerdict>>;
  readonly trustedDecisions: Readonly<Record<string, PersistedTrustedDecision>>;
}

export interface LightweightArtifactEdgeMeta {
  readonly targetRevisionId: string;
  readonly projectNamespace: string;
  readonly sourceKind: SourceKind;
  readonly outcome: "observed" | "gap";
  readonly dependencyInvalidated?: boolean;
  readonly boundObjectId: string | null;
  readonly boundObjectVersion: string | null;
  readonly grantId: string;
  readonly grantGeneration: number;
}

export interface RevisionTrustMetadata {
  readonly revisionId: string;
  readonly projectNamespace: string;
  readonly claimKey: string;
  readonly kind: NoteKind;
  readonly validity: NoteValidity;
  readonly trustTier?: TrustTier;
  readonly sourceKind: SourceKind;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly author?: string | null;
  readonly parsedHeader: ParsedEntryTrustHeader;
}

export interface EvaluateRevisionTrustMetadataInput {
  readonly meta: RevisionTrustMetadata;
  readonly coords: WorkspaceCoordinates;
  readonly executionReceipts: readonly ScopedExecutionReceipt[];
  readonly entryVerdicts: Readonly<Record<string, PersistedEntryVerdict>>;
  readonly trustedDecisions: Readonly<Record<string, PersistedTrustedDecision>>;
  readonly artifactEdges: readonly LightweightArtifactEdgeMeta[];
  readonly isGrantActive: (grantId: string, grantGeneration: number) => boolean;
}

export interface EvaluateRevisionTrustInput {
  readonly revision: NoteRevisionRecord;
  readonly coords: WorkspaceCoordinates;
  readonly executionReceipts: readonly ScopedExecutionReceipt[];
  readonly entryVerdicts: Readonly<Record<string, PersistedEntryVerdict>>;
  readonly trustedDecisions: Readonly<Record<string, PersistedTrustedDecision>>;
  readonly evidenceEdges: readonly EvidenceEdgeRecord[];
  readonly isGrantActive: (grantId: string, grantGeneration: number) => boolean;
}

const STRUCTURED_RULE_PREFIX = "STRUCTURED_RULE_JSON:";
const INVISIBLE_FORMAT_CHARS_RE = /[\p{Cf}\u180E\uFEFF]+/gu;
const LINE_SPLIT_PRESERVE_RE = /(\r\n|\n|\r|\u2028|\u2029)/;
const LEGACY_OR_FORGED_WITNESS_PREFIX_RE =
  /^[\s\p{Cf}\p{Cc}\u180E\uFEFF]*Witnessed[\s\p{Cf}\u180E\uFEFF]+check(?:[\s\p{Cf}\u180E\uFEFF]*\([^\n]*?\))?[\s\p{Cf}\u180E\uFEFF]*[:\uFF1A][\s\p{Cf}\u180E\uFEFF]*/iu;

function isNonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function toRevisionTrustMetadata(revision: NoteRevisionRecord): RevisionTrustMetadata {
  const detailParsed = parseMemoryEntryMeta(revision.effectiveContent.detail);
  const headerParsed = parseEntryTrustHeader(revision.strategy);

  let parsedHeader: ParsedEntryTrustHeader;
  if (detailParsed.kind === "malformed") {
    parsedHeader = { kind: "malformed", reason: detailParsed.reason };
  } else if (headerParsed.kind === "malformed") {
    parsedHeader = { kind: "malformed", reason: headerParsed.reason };
  } else if (detailParsed.kind === "valid") {
    if (headerParsed.kind === "valid" && headerParsed.header.entryKind !== detailParsed.meta.entryKind) {
      parsedHeader = { kind: "malformed", reason: "entry_header_detail_kind_mismatch" };
    } else if (
      headerParsed.kind === "valid" &&
      (headerParsed.header.requestDigest ?? null) !== (detailParsed.meta.requestDigest ?? null)
    ) {
      parsedHeader = { kind: "malformed", reason: "entry_header_detail_request_digest_mismatch" };
    } else {
      parsedHeader = {
        kind: "valid",
        header: {
          schemaVersion: 1,
          entryKind: detailParsed.meta.entryKind,
          ...(detailParsed.meta.claimedReceiptIds !== undefined
            ? { claimedReceiptIds: detailParsed.meta.claimedReceiptIds }
            : {}),
          ...(detailParsed.meta.requestDigest !== undefined
            ? { requestDigest: detailParsed.meta.requestDigest }
            : {}),
        },
      };
    }
  } else if (headerParsed.kind === "valid") {
    // Header claims Phase 1b entry while detail lacks metadata -> fail closed as malformed!
    parsedHeader = { kind: "malformed", reason: "entry_header_missing_detail_meta" };
  } else {
    parsedHeader = { kind: "absent" };
  }

  return {
    revisionId: revision.revisionId,
    projectNamespace: revision.projectNamespace,
    claimKey: revision.claimKey,
    kind: revision.kind,
    validity: revision.validity,
    trustTier: revision.trustTier,
    sourceKind: revision.provenance.sourceKind,
    grantId: revision.grantId,
    grantGeneration: revision.grantGeneration,
    author: revision.author,
    parsedHeader,
  };
}

function normalizeMetadataInput(
  input: EvaluateRevisionTrustInput | EvaluateRevisionTrustMetadataInput,
): EvaluateRevisionTrustMetadataInput {
  if ("meta" in input) return input;
  return {
    meta: toRevisionTrustMetadata(input.revision),
    coords: input.coords,
    executionReceipts: input.executionReceipts,
    entryVerdicts: input.entryVerdicts,
    trustedDecisions: input.trustedDecisions,
    artifactEdges: input.evidenceEdges,
    isGrantActive: input.isGrantActive,
  };
}

/**
 * Verifies all 7 mandatory conditions for `execution_witnessed`:
 * 1. Non-empty entryVerdicts[revId] with verdict.status==="verified" & non-empty verifiedTrialIds & receiptIds.
 * 2. Revision ID and boundClaimKey strictly match revision.
 * 3. Every cited receipt exists, exitCode===0, and carries mandatory non-empty scope fields
 *    (legacy scope-less receipts are NEVER promoted).
 * 4. Every cited receipt's projectNamespace, taskStreamId, grantId, grantGeneration match revision & coords.
 * 5. Bound (grantId, grantGeneration) is currently active & non-revoked.
 * 6. Re-evaluating `record.evidence` against the scope-filtered receipt map still returns `verified`.
 * 7. If `claimedReceiptIds` is present on metadata, it is non-empty and a subset of verified receiptIds.
 */
export function verifyExecutionWitnessedOnReopen(
  rawInput: EvaluateRevisionTrustInput | EvaluateRevisionTrustMetadataInput,
  claimedReceiptIds?: readonly string[],
): {
  readonly ok: boolean;
  readonly verifiedReceiptIds: readonly string[];
  readonly verifiedTrialIds: readonly string[];
  readonly reason: string;
} {
  const { meta, coords, executionReceipts, entryVerdicts, isGrantActive } =
    normalizeMetadataInput(rawInput);
  if (meta.validity === "proposed") {
    return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "revision_validity_is_proposed" };
  }
  const record = entryVerdicts[meta.revisionId];
  if (!record) {
    return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "missing_entry_verdict" };
  }
  const revRequestDigest =
    meta.parsedHeader.kind === "valid" ? (meta.parsedHeader.header.requestDigest ?? null) : null;
  const recRequestDigest = record.requestDigest ?? null;
  if (revRequestDigest !== recRequestDigest) {
    return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "verdict_request_digest_mismatch" };
  }
  if (
    record.revisionId !== meta.revisionId ||
    record.boundClaimKey !== meta.claimKey ||
    record.projectNamespace !== meta.projectNamespace ||
    record.taskStreamId !== coords.taskStreamId ||
    record.grantId !== meta.grantId ||
    record.grantGeneration !== meta.grantGeneration
  ) {
    return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "verdict_binding_mismatch" };
  }
  if (
    !record.verdict ||
    record.verdict.status !== "verified" ||
    !Array.isArray(record.verdict.verifiedTrialIds) ||
    record.verdict.verifiedTrialIds.length === 0 ||
    !Array.isArray(record.receiptIds) ||
    record.receiptIds.length === 0
  ) {
    return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "verdict_not_verified" };
  }
  if (!isGrantActive(meta.grantId, meta.grantGeneration)) {
    return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "verdict_grant_inactive" };
  }

  const byId = new Map<string, ScopedExecutionReceipt>();
  for (const r of executionReceipts) {
    if (isNonEmpty(r.receiptId)) {
      byId.set(r.receiptId, r);
    }
  }

  const scopedReceiptMap = new Map<string, ExecutionReceipt>();
  const verifiedIds: string[] = [];
  for (const rid of record.receiptIds) {
    if (!isNonEmpty(rid)) {
      return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "invalid_receipt_id" };
    }
    const r = byId.get(rid);
    if (!r) {
      return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "receipt_missing" };
    }
    if (r.exitCode !== 0) {
      return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "receipt_nonzero_exit" };
    }
    // Reject legacy scope-less receipts and cross-scope/cross-grant receipts!
    if (
      r.mintedByChannel !== "tool_execution" ||
      !isNonEmpty(r.projectNamespace) ||
      !isNonEmpty(r.taskStreamId) ||
      !isNonEmpty(r.grantId) ||
      typeof r.grantGeneration !== "number"
    ) {
      return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "receipt_unscoped_or_untrusted" };
    }
    if (
      r.projectNamespace !== meta.projectNamespace ||
      r.taskStreamId !== coords.taskStreamId ||
      r.grantId !== meta.grantId ||
      r.grantGeneration !== meta.grantGeneration
    ) {
      return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "receipt_scope_mismatch" };
    }
    scopedReceiptMap.set(r.receiptId, r);
    if (!verifiedIds.includes(r.receiptId)) {
      verifiedIds.push(r.receiptId);
    }
  }

  // Re-run fail-closed quantitative evidence evaluator from scratch against scoped receipts!
  const reEvaluated = evaluateEvidence(record.evidence, undefined, scopedReceiptMap);
  if (reEvaluated.status !== "verified" || reEvaluated.verifiedTrialIds.length === 0) {
    return {
      ok: false,
      verifiedReceiptIds: [],
      verifiedTrialIds: [],
      reason: `evidence_reeval_failed:${reEvaluated.reason}`,
    };
  }

  if (claimedReceiptIds !== undefined) {
    if (claimedReceiptIds.length === 0) {
      return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "empty_claimed_receipts" };
    }
    const verifiedSet = new Set(verifiedIds);
    for (const cid of claimedReceiptIds) {
      if (!verifiedSet.has(cid)) {
        return { ok: false, verifiedReceiptIds: [], verifiedTrialIds: [], reason: "claimed_receipt_unverified" };
      }
    }
  }

  return {
    ok: true,
    verifiedReceiptIds: verifiedIds,
    verifiedTrialIds: reEvaluated.verifiedTrialIds,
    reason: "ok",
  };
}

/**
 * Verifies all 5 mandatory conditions for `user_decided`.
 */
export function verifyUserDecidedOnReopen(
  rawInput: EvaluateRevisionTrustInput | EvaluateRevisionTrustMetadataInput,
): {
  readonly ok: boolean;
  readonly reason: string;
} {
  const { meta, coords, trustedDecisions, isGrantActive } = normalizeMetadataInput(rawInput);
  if (meta.validity === "proposed") {
    return { ok: false, reason: "revision_validity_is_proposed" };
  }
  const decision = trustedDecisions[meta.revisionId];
  if (!decision) {
    return { ok: false, reason: "missing_trusted_decision" };
  }
  const revRequestDigest =
    meta.parsedHeader.kind === "valid" ? (meta.parsedHeader.header.requestDigest ?? null) : null;
  const decRequestDigest = decision.requestDigest ?? null;
  if (revRequestDigest !== decRequestDigest) {
    return { ok: false, reason: "trusted_decision_request_digest_mismatch" };
  }
  if (
    decision.revisionId !== meta.revisionId ||
    decision.claimKey !== meta.claimKey ||
    decision.channel !== "user_turn"
  ) {
    return { ok: false, reason: "trusted_decision_binding_mismatch" };
  }
  if (!isNonEmpty(decision.principal) || !isNonEmpty(meta.author) || decision.principal !== meta.author) {
    return { ok: false, reason: "trusted_decision_principal_mismatch" };
  }
  if (
    decision.projectNamespace !== meta.projectNamespace ||
    decision.taskStreamId !== coords.taskStreamId ||
    decision.grantId !== meta.grantId ||
    decision.grantGeneration !== meta.grantGeneration
  ) {
    return { ok: false, reason: "trusted_decision_scope_mismatch" };
  }
  if (!isGrantActive(meta.grantId, meta.grantGeneration)) {
    return { ok: false, reason: "trusted_decision_grant_inactive" };
  }
  if (meta.sourceKind !== "chat") {
    return { ok: false, reason: "trusted_decision_invalid_source_kind" };
  }
  return { ok: true, reason: "ok" };
}

/**
 * Independently checks whether the revision has an active, valid artifact binding using
 * ONLY lightweight edge metadata (zero `outcomeDetail` or full evidence reads — N01).
 * Proves version and attribution ONLY; NEVER grants `execution_witnessed`.
 */
export function hasValidArtifactBinding(
  rawInput: EvaluateRevisionTrustInput | EvaluateRevisionTrustMetadataInput,
): boolean {
  const { meta, artifactEdges, isGrantActive } = normalizeMetadataInput(rawInput);
  for (const edge of artifactEdges) {
    if (edge.targetRevisionId !== meta.revisionId) continue;
    if (edge.projectNamespace !== meta.projectNamespace) continue;
    if (!isArtifactSourceKind(edge.sourceKind)) continue;
    if (edge.outcome !== "observed") continue;
    if (edge.dependencyInvalidated) continue;
    if (!isNonEmpty(edge.boundObjectId) || !isNonEmpty(edge.boundObjectVersion)) continue;
    if (!isGrantActive(edge.grantId, edge.grantGeneration)) continue;
    return true;
  }
  return false;
}

/**
 * Zero-body metadata-only trust evaluator (N01-compliant for cue & summary inspect/compile).
 * Evaluates effective trust without touching `effectiveContent.detail` or full evidence bodies.
 */
export function evaluateRevisionTrustFromMetadata(
  input: EvaluateRevisionTrustMetadataInput,
): RevisionTrustEvaluation {
  const { meta } = input;
  const parsed = meta.parsedHeader;
  const artifactBound = hasValidArtifactBinding(input);

  // Authority gate (r11 N4): trust_tier="auto" with supported_in_context is ALWAYS downgraded as unconfirmed.
  if (meta.trustTier === "auto" && meta.validity === "supported_in_context") {
    const entryKind =
      parsed.kind === "valid"
        ? parsed.header.entryKind
        : inferLegacyEntryKindFromNoteKind(meta.kind);
    return {
      isLegacyRecord: false,
      isMalformedNewRecord: parsed.kind === "malformed",
      entryKind,
      proofTier: "unverified",
      effectiveValidity: "proposed",
      demoted: true,
      demotionReason: "auto_tier_not_confirmed",
      verifiedReceiptIds: [],
      verifiedTrialIds: [],
    };
  }

  // Branch 1: True legacy record (zero header/meta marker).
  if (parsed.kind === "absent") {
    return {
      isLegacyRecord: true,
      isMalformedNewRecord: false,
      entryKind: inferLegacyEntryKindFromNoteKind(meta.kind),
      proofTier: artifactBound ? "artifact_bound" : "unverified",
      effectiveValidity: meta.validity,
      demoted: false,
      demotionReason: null,
      verifiedReceiptIds: [],
      verifiedTrialIds: [],
    };
  }

  // Branch 2: Known Phase 1b record with corrupted or unrecognized metadata.
  if (parsed.kind === "malformed") {
    return {
      isLegacyRecord: false,
      isMalformedNewRecord: true,
      entryKind: "open_question_or_proposal",
      proofTier: "unverified",
      effectiveValidity: "proposed",
      demoted: true,
      demotionReason: parsed.reason,
      verifiedReceiptIds: [],
      verifiedTrialIds: [],
    };
  }

  // Branch 3: Valid Phase 1b header. Compute exact proofTier and verify required trust for validity.
  const header = parsed.header;
  const execCheck = verifyExecutionWitnessedOnReopen(input, header.claimedReceiptIds);
  const userCheck = verifyUserDecidedOnReopen(input);

  switch (header.entryKind) {
    case "verified_fact": {
      if (execCheck.ok) {
        return {
          isLegacyRecord: false,
          isMalformedNewRecord: false,
          entryKind: "verified_fact",
          proofTier: "execution_witnessed",
          effectiveValidity: meta.validity,
          demoted: false,
          demotionReason: null,
          verifiedReceiptIds: execCheck.verifiedReceiptIds,
          verifiedTrialIds: execCheck.verifiedTrialIds,
        };
      }
      if (artifactBound && (!header.claimedReceiptIds || header.claimedReceiptIds.length === 0)) {
        return {
          isLegacyRecord: false,
          isMalformedNewRecord: false,
          entryKind: "verified_fact",
          proofTier: "artifact_bound",
          effectiveValidity: meta.validity,
          demoted: false,
          demotionReason: null,
          verifiedReceiptIds: [],
          verifiedTrialIds: [],
        };
      }
      return {
        isLegacyRecord: false,
        isMalformedNewRecord: false,
        entryKind: "verified_fact",
        proofTier: "unverified",
        effectiveValidity: meta.validity === "disputed" ? "disputed" : "proposed",
        demoted: meta.validity === "supported_in_context",
        demotionReason: execCheck.reason,
        verifiedReceiptIds: [],
        verifiedTrialIds: [],
      };
    }

    case "decision_or_rule": {
      if (userCheck.ok) {
        return {
          isLegacyRecord: false,
          isMalformedNewRecord: false,
          entryKind: "decision_or_rule",
          proofTier: "user_decided",
          effectiveValidity: meta.validity,
          demoted: false,
          demotionReason: null,
          verifiedReceiptIds: [],
          verifiedTrialIds: [],
        };
      }
      return {
        isLegacyRecord: false,
        isMalformedNewRecord: false,
        entryKind: "decision_or_rule",
        proofTier: "unverified",
        effectiveValidity: meta.validity === "disputed" ? "disputed" : "proposed",
        demoted: meta.validity === "supported_in_context",
        demotionReason: userCheck.reason,
        verifiedReceiptIds: [],
        verifiedTrialIds: [],
      };
    }

    case "worked_error": {
      if (execCheck.ok) {
        return {
          isLegacyRecord: false,
          isMalformedNewRecord: false,
          entryKind: "worked_error",
          proofTier: "execution_witnessed",
          effectiveValidity: meta.validity,
          demoted: false,
          demotionReason: null,
          verifiedReceiptIds: execCheck.verifiedReceiptIds,
          verifiedTrialIds: execCheck.verifiedTrialIds,
        };
      }
      if (userCheck.ok) {
        return {
          isLegacyRecord: false,
          isMalformedNewRecord: false,
          entryKind: "worked_error",
          proofTier: "user_decided",
          effectiveValidity: meta.validity,
          demoted: false,
          demotionReason: null,
          verifiedReceiptIds: [],
          verifiedTrialIds: [],
        };
      }
      if (artifactBound) {
        return {
          isLegacyRecord: false,
          isMalformedNewRecord: false,
          entryKind: "worked_error",
          proofTier: "artifact_bound",
          effectiveValidity: meta.validity,
          demoted: false,
          demotionReason: null,
          verifiedReceiptIds: [],
          verifiedTrialIds: [],
        };
      }
      return {
        isLegacyRecord: false,
        isMalformedNewRecord: false,
        entryKind: "worked_error",
        proofTier: "unverified",
        effectiveValidity: meta.validity === "disputed" ? "disputed" : "proposed",
        demoted: meta.validity === "supported_in_context",
        demotionReason: userCheck.reason,
        verifiedReceiptIds: [],
        verifiedTrialIds: [],
      };
    }

    case "principle_with_boundary": {
      // Strictly bound to this principle's OWN claim/verdict or user approval; NEVER inherits from sourceErrorRevisionId!
      if (execCheck.ok) {
        return {
          isLegacyRecord: false,
          isMalformedNewRecord: false,
          entryKind: "principle_with_boundary",
          proofTier: "execution_witnessed",
          effectiveValidity: meta.validity,
          demoted: false,
          demotionReason: null,
          verifiedReceiptIds: execCheck.verifiedReceiptIds,
          verifiedTrialIds: execCheck.verifiedTrialIds,
        };
      }
      if (userCheck.ok) {
        return {
          isLegacyRecord: false,
          isMalformedNewRecord: false,
          entryKind: "principle_with_boundary",
          proofTier: "user_decided",
          effectiveValidity: meta.validity,
          demoted: false,
          demotionReason: null,
          verifiedReceiptIds: [],
          verifiedTrialIds: [],
        };
      }
      return {
        isLegacyRecord: false,
        isMalformedNewRecord: false,
        entryKind: "principle_with_boundary",
        proofTier: "unverified",
        effectiveValidity: meta.validity === "disputed" ? "disputed" : "proposed",
        demoted: meta.validity === "supported_in_context",
        demotionReason: userCheck.reason,
        verifiedReceiptIds: [],
        verifiedTrialIds: [],
      };
    }

    case "open_question_or_proposal": {
      return {
        isLegacyRecord: false,
        isMalformedNewRecord: false,
        entryKind: "open_question_or_proposal",
        proofTier: "unverified",
        effectiveValidity:
          meta.validity === "disputed" || meta.validity === "superseded"
            ? meta.validity
            : "proposed",
        demoted: meta.validity === "supported_in_context",
        demotionReason: meta.validity === "supported_in_context" ? "proposal_cannot_be_supported" : null,
        verifiedReceiptIds: [],
        verifiedTrialIds: [],
      };
    }
  }
}

/**
 * Full-revision trust evaluator (used on detail reads, solve, variant grading, and inspectEntryWithTrust).
 * Delegates directly to `evaluateRevisionTrustFromMetadata` after cross-checking body metadata & header.
 */
export function evaluateRevisionTrust(input: EvaluateRevisionTrustInput): RevisionTrustEvaluation {
  return evaluateRevisionTrustFromMetadata(normalizeMetadataInput(input));
}

/**
 * Strips/downgrades any body-embedded `Witnessed check...:` lines (legacy stored lines and forged
 * variants with leading whitespace, tabs, Unicode spaces, BOM/zero-width/bidi invisible chars, or
 * non-LF line separators) to `Reported example (unverified): `, leaving machine JSON lines intact.
 * When `options.preserveExactColumnZeroCanonical` is true, only non-canonical (leading-whitespace /
 * invisible-char / non-canonical-format) witness lines are downgraded while preserving exact
 * column-0 canonical `Witnessed check (receipt=...): trials=...` lines.
 */
export function sanitizeLegacyWitnessLinesOnly(
  text: string,
  options?: { readonly preserveExactColumnZeroCanonical?: boolean },
): string {
  const parts = text.split(LINE_SPLIT_PRESERVE_RE);
  let changed = false;
  for (let i = 0; i < parts.length; i += 2) {
    const line = parts[i]!;
    if (line.startsWith(STRUCTURED_RULE_PREFIX) || line.startsWith(MEMORY_ENTRY_META_PREFIX)) {
      continue;
    }
    if (
      options?.preserveExactColumnZeroCanonical &&
      line.startsWith("Witnessed check (receipt=") &&
      line.includes("): trials=")
    ) {
      continue;
    }
    if (LEGACY_OR_FORGED_WITNESS_PREFIX_RE.test(line)) {
      parts[i] = line.replace(LEGACY_OR_FORGED_WITNESS_PREFIX_RE, "Reported example (unverified): ");
      changed = true;
      continue;
    }
    if (INVISIBLE_FORMAT_CHARS_RE.test(line)) {
      INVISIBLE_FORMAT_CHARS_RE.lastIndex = 0;
      const deobfuscated = line.replace(INVISIBLE_FORMAT_CHARS_RE, "");
      if (LEGACY_OR_FORGED_WITNESS_PREFIX_RE.test(deobfuscated)) {
        parts[i] = deobfuscated.replace(
          LEGACY_OR_FORGED_WITNESS_PREFIX_RE,
          "Reported example (unverified): ",
        );
        changed = true;
      }
    }
  }
  return changed ? parts.join("") : text;
}

/**
 * Sanitizes any body-embedded witness lines AND synthesizes the canonical verified witness line
 * strictly from verified structured data when `proofTier === "execution_witnessed"`.
 */
export function renderSanitizedBodyWithVerifiedWitness(
  bodyText: string,
  trust: Pick<RevisionTrustEvaluation, "proofTier" | "verifiedReceiptIds" | "verifiedTrialIds">,
): string {
  const expectedSynthesized =
    trust.proofTier === "execution_witnessed" && trust.verifiedReceiptIds.length > 0
      ? `Witnessed check (receipt=${trust.verifiedReceiptIds.join(",")}): trials=${trust.verifiedTrialIds.join(",")}`
      : null;
  // Strip any prior exact canonical synthesized line before sanitizing so rendering is 100% idempotent.
  const stripped = expectedSynthesized
    ? bodyText
        .split("\n")
        .filter((line) => line !== expectedSynthesized)
        .join("\n")
    : bodyText;
  const sanitized = sanitizeLegacyWitnessLinesOnly(stripped);
  if (!expectedSynthesized) {
    return sanitized;
  }
  const lines = sanitized.split("\n");
  const insertAt = lines.findIndex(
    (l) => l.startsWith(STRUCTURED_RULE_PREFIX) || l.startsWith(MEMORY_ENTRY_META_PREFIX),
  );
  if (insertAt < 0) {
    return `${sanitized}\n${expectedSynthesized}`;
  }
  lines.splice(insertAt, 0, expectedSynthesized);
  return lines.join("\n");
}
