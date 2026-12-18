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

// ---- R1-2 / R1.1 pure model-visible rendering helpers (zero regex literals, zero IO) ----

interface FenceState {
  readonly char: "`" | "~";
  readonly length: number;
}

function isRawEntryMetaLine(line: string): boolean {
  const trimmedStart = line.trimStart();
  return (
    trimmedStart.startsWith(MEMORY_ENTRY_META_PREFIX) ||
    trimmedStart.startsWith(ENTRY_TRUST_HEADER_PREFIX)
  );
}

/**
 * Removes whole lines whose leading-whitespace-trimmed content starts with
 * `MEMORY_ENTRY_META_JSON:` or `MEMORY_ENTRY_HEADER_JSON:` (inside or outside code fences,
 * whether valid JSON or malformed). Mid-line mentions of these prefixes are preserved verbatim.
 */
export function stripRawEntryMetaMarkers(text: string): string {
  if (!text.includes(MEMORY_ENTRY_META_PREFIX) && !text.includes(ENTRY_TRUST_HEADER_PREFIX)) {
    return text;
  }
  const lines = text.split("\n");
  const kept: string[] = [];
  let removedAny = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    if (isRawEntryMetaLine(line)) {
      removedAny = true;
      continue;
    }
    kept.push(line);
  }
  return removedAny ? kept.join("\n") : text;
}

/**
 * Formats structured `worked_error` and `principle_with_boundary` metadata payloads as compact
 * human-readable lines for detail-level model rendering. Other kinds emit zero lines.
 */
export function formatMemoryEntryMetaLines(meta: MemoryEntryMetaV1): readonly string[] {
  if (meta.entryKind === "worked_error" && meta.workedError) {
    const w = meta.workedError;
    const lines: string[] = [
      stripRawEntryMetaMarkers(`Wrong judgment: ${w.wrongJudgment}`),
      stripRawEntryMetaMarkers(`Root cause: ${w.rootCause}`),
      stripRawEntryMetaMarkers(`Check: ${w.checkCriterion}`),
    ];
    if (w.counterexample !== undefined && w.counterexample.trim().length > 0) {
      lines.push(stripRawEntryMetaMarkers(`Counterexample: ${w.counterexample}`));
    }
    return lines;
  }
  if (meta.entryKind === "principle_with_boundary" && meta.principle) {
    const p = meta.principle;
    return [
      stripRawEntryMetaMarkers(`Clue: ${p.clue}`),
      stripRawEntryMetaMarkers(`Abstraction: ${p.abstraction}`),
      stripRawEntryMetaMarkers(`Carry conditions: ${p.carryConditions}`),
      stripRawEntryMetaMarkers(`Failure boundary: ${p.failureBoundary}`),
    ];
  }
  return [];
}

/**
 * Converts a stored detail body into model-visible text: strips whole `MEMORY_ENTRY_META_JSON:` /
 * `MEMORY_ENTRY_HEADER_JSON:` lines and appends readable short lines for valid `worked_error`
 * or `principle_with_boundary` metadata. Malformed or other-kind metadata emits zero lines.
 */
export function formatDetailForModel(detail: string): string {
  const parsed = parseMemoryEntryMeta(detail);
  const body = stripRawEntryMetaMarkers(detail);
  const metaLines = parsed.kind === "valid" ? formatMemoryEntryMetaLines(parsed.meta) : [];
  if (metaLines.length === 0) {
    return body;
  }
  const suffix = metaLines.join("\n");
  return body.trim().length > 0 ? `${body}\n${suffix}` : suffix;
}

const PROGRAM_VALIDITY_BANNERS: readonly string[] = Object.freeze([
  "[PROPOSED / UNVERIFIED]",
  "[AUTO / NOT USER-CONFIRMED]",
  "[SUPERSEDED / HISTORICAL]",
  "[DISPUTED]",
]);

function stripLeadingProgramBanners(trimmedLine: string): string {
  let pos = 0;
  while (pos < trimmedLine.length && trimmedLine.charCodeAt(pos) === 0x5b) {
    let matchedBanner: string | null = null;
    for (let i = 0; i < PROGRAM_VALIDITY_BANNERS.length; i += 1) {
      const banner = PROGRAM_VALIDITY_BANNERS[i]!;
      if (trimmedLine.startsWith(banner, pos)) {
        const after = pos + banner.length;
        if (after === trimmedLine.length || trimmedLine[after]!.trim().length === 0) {
          matchedBanner = banner;
          break;
        }
      }
    }
    if (matchedBanner === null) break;
    pos += matchedBanner.length;
    while (pos < trimmedLine.length && trimmedLine[pos]!.trim().length === 0) {
      pos += 1;
    }
  }
  return trimmedLine.slice(pos);
}

function normalizeLineDedupKey(line: string): string {
  const trimmed = line.trim();
  if (trimmed.length === 0) return "";
  const stripped = stripLeadingProgramBanners(trimmed);
  return stripped.length > 0 ? stripped : trimmed;
}

function scanFencePrefix(line: string): {
  readonly char: "`" | "~";
  readonly length: number;
  readonly rest: string;
} | null {
  let pos = 0;
  while (pos < line.length && pos < 3 && line.charCodeAt(pos) === 0x20) {
    pos += 1;
  }
  if (pos >= line.length) return null;
  const ch = line[pos];
  if (ch !== "`" && ch !== "~") return null;
  let end = pos;
  while (end < line.length && line[end] === ch) {
    end += 1;
  }
  const length = end - pos;
  if (length < 3) return null;
  return { char: ch, length, rest: line.slice(end) };
}

function isFenceOpening(line: string): FenceState | null {
  const prefix = scanFencePrefix(line);
  if (!prefix) return null;
  if (prefix.char === "`" && prefix.rest.includes("`")) {
    return null;
  }
  return { char: prefix.char, length: prefix.length };
}

function isFenceClosing(line: string, fence: FenceState): boolean {
  const prefix = scanFencePrefix(line);
  if (!prefix) return false;
  return (
    prefix.char === fence.char &&
    prefix.length >= fence.length &&
    prefix.rest.trim().length === 0
  );
}

/**
 * Cross-block deduplication (R1.1-1 / R1.1-2):
 * - Removes a non-blank, non-fenced line ONLY when an equivalent line (ignoring leading
 *   square-bracket banners) appeared outside fences in an EARLIER block.
 * - Preserves all repeated lines and blank lines within the same block.
 * - Preserves fenced code blocks (``` or ~~~, >=3 chars; closed by same char of length >= opener
 *   with only trailing whitespace; unclosed fences extend to the end of their block). Fence lines
 *   and lines inside fences are never deleted and never recorded as seen for later blocks.
 */
export function deduplicateAcrossBlocks(blocks: readonly string[]): string {
  const seenFromEarlierBlocks = new Set<string>();
  const renderedBlocks: string[] = [];

  for (let b = 0; b < blocks.length; b += 1) {
    const block = blocks[b]!;
    if (block.length === 0) {
      continue;
    }
    const lines = block.split("\n");
    const keptLines: string[] = [];
    const seenInThisBlock: string[] = [];
    let activeFence: FenceState | null = null;

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i]!;
      if (activeFence !== null) {
        keptLines.push(line);
        if (isFenceClosing(line, activeFence)) {
          activeFence = null;
        }
        continue;
      }
      const opened = isFenceOpening(line);
      if (opened !== null) {
        activeFence = opened;
        keptLines.push(line);
        continue;
      }
      const key = normalizeLineDedupKey(line);
      if (key.length === 0) {
        keptLines.push(line);
        continue;
      }
      if (seenFromEarlierBlocks.has(key)) {
        continue;
      }
      keptLines.push(line);
      seenInThisBlock.push(key);
    }

    for (let k = 0; k < seenInThisBlock.length; k += 1) {
      seenFromEarlierBlocks.add(seenInThisBlock[k]!);
    }

    if (keptLines.some((line) => line.trim().length > 0)) {
      renderedBlocks.push(keptLines.join("\n"));
    }
  }

  return renderedBlocks.join("\n");
}

function hasExactBlockOutsideFences(baseText: string, blockText: string): boolean {
  const baseLines = baseText.split("\n");
  const targetLines = blockText.split("\n");
  if (targetLines.length === 0 || targetLines.length > baseLines.length) {
    return false;
  }
  let activeFence: FenceState | null = null;
  for (let i = 0; i <= baseLines.length - targetLines.length; i += 1) {
    const line = baseLines[i]!;
    if (activeFence !== null) {
      if (isFenceClosing(line, activeFence)) {
        activeFence = null;
      }
      continue;
    }
    const opened = isFenceOpening(line);
    if (opened !== null) {
      activeFence = opened;
      continue;
    }
    let match = true;
    for (let j = 0; j < targetLines.length; j += 1) {
      if (baseLines[i + j] !== targetLines[j]) {
        match = false;
        break;
      }
    }
    if (match) {
      return true;
    }
  }
  return false;
}

/**
 * Appends `extraBlock` after `baseText` without altering `baseText`, omitting lines (or the whole
 * block) already present outside fences in `baseText` (used by host rendering for `Exception:`
 * per R1.1-3).
 */
export function appendBlockIfMissing(baseText: string, extraBlock: string): string {
  if (extraBlock.trim().length === 0) {
    return baseText;
  }
  if (baseText.trim().length === 0) {
    return extraBlock;
  }
  if (hasExactBlockOutsideFences(baseText, extraBlock)) {
    return baseText;
  }
  return deduplicateAcrossBlocks([baseText, extraBlock]);
}
