// Phase 1b pure memory-entry taxonomy and structured metadata codec.
// Pure functions. No natural-language parsing. No domain vocabulary. No CJK. No IO imports.

import type { NoteKind } from "../store/types.ts";

export const MEMORY_ENTRY_META_PREFIX = "MEMORY_ENTRY_META_JSON:";
export const MEMORY_ENTRY_META_MARKER = `\n${MEMORY_ENTRY_META_PREFIX}`;
/** Compact non-body trust header stored in M1 `note_revisions.strategy` for N01 zero-body cue/summary checks. */
export const ENTRY_TRUST_HEADER_PREFIX = "MEMORY_ENTRY_HEADER_JSON:";

export type MemoryEntryKind =
  | "decision_or_rule"
  | "worked_error"
  | "principle_with_boundary"
  | "verified_fact"
  | "open_question_or_proposal";

export interface WorkedErrorPayload {
  readonly wrongJudgment: string;
  readonly rootCause: string;
  readonly checkCriterion: string;
  readonly counterexample?: string;
}

export interface PrincipleFourSlotPayload {
  readonly clue: string;
  readonly abstraction: string;
  readonly carryConditions: string;
  readonly failureBoundary: string;
}

export interface MemoryEntryMetaV1 {
  readonly schemaVersion: 1;
  readonly entryKind: MemoryEntryKind;
  readonly workedError?: WorkedErrorPayload;
  readonly principle?: PrincipleFourSlotPayload;
  /** One-way immutable reference allowed ONLY on `principle_with_boundary`, targeting a `worked_error` revision ID. */
  readonly sourceErrorRevisionId?: string | null;
  readonly claimedReceiptIds?: readonly string[];
  /** Canonical SHA-256 digest of the originating trusted Phase 1b write request (binds sidecar proofs to this revision). */
  readonly requestDigest?: string;
}

export type ParsedMemoryEntryMeta =
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly meta: MemoryEntryMetaV1 }
  | { readonly kind: "malformed"; readonly reason: string };

/** Non-body metadata header containing ONLY structural classification, claimed receipt IDs, and request binding (zero prose, zero trust flags). */
export interface EntryTrustHeaderV1 {
  readonly schemaVersion: 1;
  readonly entryKind: MemoryEntryKind;
  readonly claimedReceiptIds?: readonly string[];
  readonly requestDigest?: string;
}

export type ParsedEntryTrustHeader =
  | { readonly kind: "absent" }
  | { readonly kind: "valid"; readonly header: EntryTrustHeaderV1 }
  | { readonly kind: "malformed"; readonly reason: string };

const ALLOWED_ENTRY_KINDS: ReadonlySet<string> = new Set<MemoryEntryKind>([
  "decision_or_rule",
  "worked_error",
  "principle_with_boundary",
  "verified_fact",
  "open_question_or_proposal",
]);

// Self-asserted trust/verdict fields are strictly forbidden inside immutable note text metadata.
const FORBIDDEN_SELF_ASSERTED_KEYS = new Set([
  "proofTier",
  "verdict",
  "trustedDecision",
  "authority",
  "channel",
]);

function isNonEmptyString(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

function isPlainRecord(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

export function validateWorkedErrorPayload(raw: unknown):
  | { readonly ok: true; readonly payload: WorkedErrorPayload }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "worked_error_payload_required" };
  }
  if (!isNonEmptyString(raw["wrongJudgment"])) {
    return { ok: false, reason: "worked_error_wrong_judgment_required" };
  }
  if (!isNonEmptyString(raw["rootCause"])) {
    return { ok: false, reason: "worked_error_root_cause_required" };
  }
  if (!isNonEmptyString(raw["checkCriterion"])) {
    return { ok: false, reason: "worked_error_check_criterion_required" };
  }
  if (raw["counterexample"] !== undefined && !isNonEmptyString(raw["counterexample"])) {
    return { ok: false, reason: "worked_error_counterexample_invalid" };
  }
  return {
    ok: true,
    payload: {
      wrongJudgment: raw["wrongJudgment"].trim(),
      rootCause: raw["rootCause"].trim(),
      checkCriterion: raw["checkCriterion"].trim(),
      ...(raw["counterexample"] !== undefined
        ? { counterexample: raw["counterexample"].trim() }
        : {}),
    },
  };
}

export function validatePrincipleFourSlotPayload(raw: unknown):
  | { readonly ok: true; readonly payload: PrincipleFourSlotPayload }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "principle_four_slot_required" };
  }
  if (!isNonEmptyString(raw["clue"])) {
    return { ok: false, reason: "principle_clue_required" };
  }
  if (!isNonEmptyString(raw["abstraction"])) {
    return { ok: false, reason: "principle_abstraction_required" };
  }
  if (!isNonEmptyString(raw["carryConditions"])) {
    return { ok: false, reason: "principle_carry_conditions_required" };
  }
  if (!isNonEmptyString(raw["failureBoundary"])) {
    return { ok: false, reason: "principle_failure_boundary_required" };
  }
  return {
    ok: true,
    payload: {
      clue: raw["clue"].trim(),
      abstraction: raw["abstraction"].trim(),
      carryConditions: raw["carryConditions"].trim(),
      failureBoundary: raw["failureBoundary"].trim(),
    },
  };
}

export function validateMemoryEntryMetaV1(raw: unknown):
  | { readonly ok: true; readonly meta: MemoryEntryMetaV1 }
  | { readonly ok: false; readonly reason: string } {
  if (!isPlainRecord(raw)) {
    return { ok: false, reason: "entry_meta_not_object" };
  }
  for (const key of Object.keys(raw)) {
    if (FORBIDDEN_SELF_ASSERTED_KEYS.has(key)) {
      return { ok: false, reason: `forbidden_self_asserted_field:${key}` };
    }
  }
  if (raw["schemaVersion"] !== 1) {
    return { ok: false, reason: "unsupported_entry_meta_schema_version" };
  }
  const entryKind = raw["entryKind"];
  if (typeof entryKind !== "string" || !ALLOWED_ENTRY_KINDS.has(entryKind)) {
    return { ok: false, reason: "invalid_entry_kind" };
  }
  const typedKind = entryKind as MemoryEntryKind;

  let workedError: WorkedErrorPayload | undefined;
  if (typedKind === "worked_error") {
    const check = validateWorkedErrorPayload(raw["workedError"]);
    if (!check.ok) return check;
    workedError = check.payload;
  } else if (raw["workedError"] !== undefined) {
    const check = validateWorkedErrorPayload(raw["workedError"]);
    if (!check.ok) return check;
    workedError = check.payload;
  }

  let principle: PrincipleFourSlotPayload | undefined;
  if (typedKind === "principle_with_boundary") {
    const check = validatePrincipleFourSlotPayload(raw["principle"]);
    if (!check.ok) return check;
    principle = check.payload;
  } else if (raw["principle"] !== undefined) {
    return { ok: false, reason: "principle_payload_only_allowed_on_principle_kind" };
  }

  let sourceErrorRevisionId: string | null | undefined;
  if (raw["sourceErrorRevisionId"] !== undefined && raw["sourceErrorRevisionId"] !== null) {
    if (typedKind !== "principle_with_boundary") {
      return { ok: false, reason: "source_error_ref_only_allowed_on_principle" };
    }
    if (!isNonEmptyString(raw["sourceErrorRevisionId"])) {
      return { ok: false, reason: "invalid_source_error_revision_id" };
    }
    sourceErrorRevisionId = raw["sourceErrorRevisionId"].trim();
  } else if (raw["sourceErrorRevisionId"] === null) {
    sourceErrorRevisionId = null;
  }

  let claimedReceiptIds: readonly string[] | undefined;
  if (raw["claimedReceiptIds"] !== undefined) {
    if (!Array.isArray(raw["claimedReceiptIds"])) {
      return { ok: false, reason: "invalid_claimed_receipt_ids" };
    }
    const cleaned: string[] = [];
    for (const item of raw["claimedReceiptIds"]) {
      if (!isNonEmptyString(item)) {
        return { ok: false, reason: "invalid_claimed_receipt_id_item" };
      }
      cleaned.push(item.trim());
    }
    claimedReceiptIds = cleaned;
  }

  let requestDigest: string | undefined;
  if (raw["requestDigest"] !== undefined) {
    if (!isNonEmptyString(raw["requestDigest"]) || !raw["requestDigest"].trim().startsWith("sha256:")) {
      return { ok: false, reason: "invalid_request_digest" };
    }
    requestDigest = raw["requestDigest"].trim();
  }

  return {
    ok: true,
    meta: {
      schemaVersion: 1,
      entryKind: typedKind,
      ...(workedError !== undefined ? { workedError } : {}),
      ...(principle !== undefined ? { principle } : {}),
      ...(sourceErrorRevisionId !== undefined ? { sourceErrorRevisionId } : {}),
      ...(claimedReceiptIds !== undefined ? { claimedReceiptIds } : {}),
      ...(requestDigest !== undefined ? { requestDigest } : {}),
    },
  };
}

/**
 * Parses `MEMORY_ENTRY_META_JSON:` from `effectiveContent.detail`.
 * Strictly distinguishes:
 * - `"absent"` (true legacy record with no marker at all),
 * - `"valid"` (schemaVersion=1 and all invariants pass),
 * - `"malformed"` (marker present, but JSON invalid, version unsupported, or schema invalid;
 *    callers MUST NEVER fall back to legacy retention rules for `"malformed"` records).
 */
export function parseMemoryEntryMeta(detail: string | undefined | null): ParsedMemoryEntryMeta {
  if (typeof detail !== "string") {
    return { kind: "absent" };
  }
  const lines = detail.split("\n");
  const matchedIndices: number[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (lines[i]!.startsWith(MEMORY_ENTRY_META_PREFIX)) {
      matchedIndices.push(i);
    }
  }
  if (matchedIndices.length === 0) {
    return { kind: "absent" };
  }
  if (matchedIndices.length > 1) {
    return { kind: "malformed", reason: "duplicate_entry_meta_markers" };
  }
  const rawJson = lines[matchedIndices[0]!]!.slice(MEMORY_ENTRY_META_PREFIX.length);
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return { kind: "malformed", reason: "corrupted_entry_meta_json" };
  }
  const checked = validateMemoryEntryMetaV1(parsed);
  if (!checked.ok) {
    return { kind: "malformed", reason: checked.reason };
  }
  return { kind: "valid", meta: checked.meta };
}

export function appendMemoryEntryMeta(detail: string, meta: MemoryEntryMetaV1): string {
  const checked = validateMemoryEntryMetaV1(meta);
  if (!checked.ok) {
    throw new Error(`Invalid MemoryEntryMetaV1: ${checked.reason}`);
  }
  const cleanLines = detail
    .split("\n")
    .filter((line) => !line.startsWith(MEMORY_ENTRY_META_PREFIX));
  const prefix = cleanLines.join("\n").replace(/\n+$/, "");
  const serialized = `${MEMORY_ENTRY_META_PREFIX}${JSON.stringify(checked.meta)}`;
  return prefix.length > 0 ? `${prefix}\n${serialized}` : serialized;
}

/**
 * Projects a compact non-body trust header from `detail` into M1 `note_revisions.strategy`
 * so cue/summary trust checks NEVER read `effective_content_json.detail` (N01).
 * Returns `null` for true legacy records (`absent`), preserving legacy `strategy = NULL`.
 */
export function projectEntryTrustHeaderFromDetail(detail: string | undefined | null): string | null {
  const parsed = parseMemoryEntryMeta(detail);
  if (parsed.kind === "absent") return null;
  if (parsed.kind === "malformed") {
    return `${ENTRY_TRUST_HEADER_PREFIX}${JSON.stringify({ malformed: true, reason: parsed.reason })}`;
  }
  const header: EntryTrustHeaderV1 = {
    schemaVersion: 1,
    entryKind: parsed.meta.entryKind,
    ...(parsed.meta.claimedReceiptIds !== undefined
      ? { claimedReceiptIds: parsed.meta.claimedReceiptIds }
      : {}),
    ...(parsed.meta.requestDigest !== undefined
      ? { requestDigest: parsed.meta.requestDigest }
      : {}),
  };
  return `${ENTRY_TRUST_HEADER_PREFIX}${JSON.stringify(header)}`;
}

/**
 * Parses the non-body trust header from `note_revisions.strategy`.
 * Strictly distinguishes `"absent"` (legacy), `"valid"`, and `"malformed"`.
 */
export function parseEntryTrustHeader(raw: string | undefined | null): ParsedEntryTrustHeader {
  if (typeof raw !== "string" || !raw.startsWith(ENTRY_TRUST_HEADER_PREFIX)) {
    return { kind: "absent" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw.slice(ENTRY_TRUST_HEADER_PREFIX.length));
  } catch {
    return { kind: "malformed", reason: "corrupted_entry_header_json" };
  }
  if (!isPlainRecord(parsed)) {
    return { kind: "malformed", reason: "entry_header_not_object" };
  }
  for (const key of Object.keys(parsed)) {
    if (FORBIDDEN_SELF_ASSERTED_KEYS.has(key)) {
      return { kind: "malformed", reason: `forbidden_self_asserted_field:${key}` };
    }
  }
  if (parsed["malformed"] === true) {
    return {
      kind: "malformed",
      reason: isNonEmptyString(parsed["reason"]) ? parsed["reason"] : "malformed_entry_meta",
    };
  }
  if (parsed["schemaVersion"] !== 1) {
    return { kind: "malformed", reason: "unsupported_entry_header_schema_version" };
  }
  const entryKind = parsed["entryKind"];
  if (typeof entryKind !== "string" || !ALLOWED_ENTRY_KINDS.has(entryKind)) {
    return { kind: "malformed", reason: "invalid_entry_kind" };
  }
  let claimedReceiptIds: readonly string[] | undefined;
  if (parsed["claimedReceiptIds"] !== undefined) {
    if (!Array.isArray(parsed["claimedReceiptIds"])) {
      return { kind: "malformed", reason: "invalid_claimed_receipt_ids" };
    }
    const cleaned: string[] = [];
    for (const item of parsed["claimedReceiptIds"]) {
      if (!isNonEmptyString(item)) {
        return { kind: "malformed", reason: "invalid_claimed_receipt_id_item" };
      }
      cleaned.push(item.trim());
    }
    claimedReceiptIds = cleaned;
  }
  let requestDigest: string | undefined;
  if (parsed["requestDigest"] !== undefined) {
    if (!isNonEmptyString(parsed["requestDigest"]) || !parsed["requestDigest"].trim().startsWith("sha256:")) {
      return { kind: "malformed", reason: "invalid_request_digest" };
    }
    requestDigest = parsed["requestDigest"].trim();
  }
  return {
    kind: "valid",
    header: {
      schemaVersion: 1,
      entryKind: entryKind as MemoryEntryKind,
      ...(claimedReceiptIds !== undefined ? { claimedReceiptIds } : {}),
      ...(requestDigest !== undefined ? { requestDigest } : {}),
    },
  };
}

export function projectEntryKindToNoteKind(entryKind: MemoryEntryKind): NoteKind {
  switch (entryKind) {
    case "decision_or_rule":
      return "decision";
    case "worked_error":
      return "mistake";
    case "principle_with_boundary":
      return "pattern";
    case "verified_fact":
      return "pattern";
    case "open_question_or_proposal":
      return "question";
  }
}

export function inferLegacyEntryKindFromNoteKind(kind: NoteKind): MemoryEntryKind {
  switch (kind) {
    case "decision":
      return "decision_or_rule";
    case "mistake":
      return "worked_error";
    case "pattern":
      return "principle_with_boundary";
    case "question":
      return "open_question_or_proposal";
    case "abstract":
      return "decision_or_rule";
  }
}
