// Deterministic submission canonicalization and the 8 consolidation verification checks (r11 N3 §5).
// Purely erasable TypeScript (Node & Bun compatible). Zero IO imports.

import { normalizeTag } from "../core/content-hash.ts";
import { MEMORY_ENTRY_META_MARKER } from "../core/entry-taxonomy.ts";
import type { TagCatalogueEntry } from "../core/tag-catalogue.ts";
import type { NoteRevisionRecord } from "../store/types.ts";
import {
  CONSOLIDATION_ALLOWED_ACTIONS,
  type ConsolidationAction,
  type ConsolidationPackage,
} from "./package.ts";
import { canonicalJsonNfc, normalizeRawTags, sha256Hex } from "./raw-ledger.ts";

export type ConsolidationNoteKind = "pattern" | "mistake" | "question" | "decision";

export interface SubmittedConsolidationNote {
  readonly claimKey: string;
  readonly kind: ConsolidationNoteKind;
  readonly label: string;
  readonly summary: string;
  readonly conditions: string;
  readonly detail: string;
  readonly counterexample?: string;
  readonly exceptionText?: string;
  readonly applicability?: string;
  readonly nextCheck?: string;
  readonly tags: readonly string[];
  readonly lang?: string;
  readonly conflictsWith?: readonly string[];
}

export interface SubmittedConsolidationResult {
  readonly action: ConsolidationAction;
  readonly targets?: readonly string[];
  readonly rawIds: readonly string[];
  readonly notes?: readonly SubmittedConsolidationNote[];
  readonly reason: string;
  readonly confidence: number;
}

export type ConsolidationCheckId =
  | "format"
  | "tags"
  | "visibility"
  | "pointers"
  | "protected"
  | "conflict"
  | "self_contained"
  | "source";

export interface ConsolidationCheckRecord {
  readonly id: ConsolidationCheckId;
  readonly status: "pass" | "warn" | "fail";
  readonly severity?: "hard" | "soft" | "warn" | "hold";
  readonly detail: string;
}

export interface VerifiedResultSummary {
  readonly index: number;
  readonly inputIndex: number;
  readonly action: string;
  readonly verdict: "accepted" | "held" | "rejected";
  readonly autoEligible: boolean;
  readonly tier?: "auto" | "proposal";
  readonly autoDemoted?: string;
  readonly checks: readonly ConsolidationCheckRecord[];
  readonly revisionIds: readonly string[];
}

export interface VerifiedResultInternal {
  readonly summary: VerifiedResultSummary;
  readonly parsed: SubmittedConsolidationResult | null;
  readonly heldProtectedTargetIds?: readonly string[];
}

export interface CanonicalizedSubmitEntry {
  readonly inputIndex: number;
  readonly index: number;
  readonly raw: unknown;
  readonly canonical: unknown;
  readonly canonicalKey: string;
}

export interface ConsolidationVerificationContext {
  readonly pkg: ConsolidationPackage;
  readonly fullTagCatalogue: readonly TagCatalogueEntry[];
  readonly visibleRevisionIds: ReadonlySet<string>;
  readonly targetRevisionsById: ReadonlyMap<string, NoteRevisionRecord>;
  readonly visibleClaimKeys: ReadonlySet<string>;
  readonly protectedFieldsByRevisionId: ReadonlyMap<string, readonly string[]>;
}

const ALLOWED_ACTION_SET = new Set<string>(CONSOLIDATION_ALLOWED_ACTIONS);
const ALLOWED_NOTE_KINDS = new Set<string>(["pattern", "mistake", "question", "decision"]);
const ALLOWED_RESULT_KEYS = new Set<string>([
  "action",
  "targets",
  "rawIds",
  "notes",
  "reason",
  "confidence",
]);
const ALLOWED_NOTE_KEYS = new Set<string>([
  "claimKey",
  "kind",
  "label",
  "summary",
  "conditions",
  "detail",
  "counterexample",
  "exceptionText",
  "applicability",
  "nextCheck",
  "tags",
  "lang",
  "conflictsWith",
]);

const FORBIDDEN_MARKERS: readonly string[] = [
  "MEMORY_ENTRY_META_JSON:",
  "MEMORY_ENTRY_HEADER_JSON:",
];

const SELF_CONTAINED_MIN_CHARS = 60;
const MAX_NEW_TAGS_PER_RESULT = 3;

const COMMON_FILE_EXTENSIONS = new Set<string>([
  "ts",
  "tsx",
  "mts",
  "cts",
  "js",
  "jsx",
  "mjs",
  "cjs",
  "md",
  "mdx",
  "json",
  "jsonc",
  "jsonl",
  "yml",
  "yaml",
  "toml",
  "txt",
  "sql",
  "sh",
  "bash",
  "zsh",
  "py",
  "go",
  "rs",
  "java",
  "kt",
  "c",
  "cc",
  "cpp",
  "h",
  "hpp",
  "cs",
  "rb",
  "php",
  "html",
  "css",
  "scss",
  "xml",
  "csv",
  "log",
  "env",
  "ini",
  "cfg",
  "conf",
  "lock",
]);

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hasOwn(o: Record<string, unknown>, k: string): boolean {
  return Object.prototype.hasOwnProperty.call(o, k);
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function hasForbiddenControlOrMarker(value: string, allowMultiline: boolean): boolean {
  for (const marker of FORBIDDEN_MARKERS) {
    if (value.includes(marker)) {
      return true;
    }
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      if (allowMultiline && (code === 0x0a || code === 0x09 || code === 0x0d)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

function canonicalizeNoteValue(rawNote: unknown): unknown {
  if (!isPlainObject(rawNote)) {
    return rawNote;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(rawNote).sort()) {
    const val = rawNote[key];
    if (val === undefined) continue;
    if (key === "tags" && Array.isArray(val) && val.every((x) => typeof x === "string")) {
      const normalized = val.map((t) => normalizeTag(t) ?? t.normalize("NFC").trim());
      out[key] = [...normalized].sort();
    } else if (
      key === "conflictsWith" &&
      Array.isArray(val) &&
      val.every((x) => typeof x === "string")
    ) {
      out[key] = [...val].sort();
    } else {
      out[key] = val;
    }
  }
  return out;
}

function canonicalizeResultValue(rawResult: unknown): unknown {
  if (!isPlainObject(rawResult)) {
    return rawResult;
  }
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(rawResult).sort()) {
    const val = rawResult[key];
    if (val === undefined) continue;
    if (
      (key === "rawIds" || key === "targets") &&
      Array.isArray(val) &&
      val.every((x) => typeof x === "string")
    ) {
      out[key] = [...val].sort();
    } else if (key === "notes" && Array.isArray(val)) {
      const canonNotes = val.map((n) => canonicalizeNoteValue(n));
      canonNotes.sort((a, b) => compareCodeUnits(canonicalJsonNfc(a), canonicalJsonNfc(b)));
      out[key] = canonNotes;
    } else {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Canonicalizes submitted results into an order-invariant list independent of:
 * - results array order,
 * - rawIds/targets/tags/conflictsWith order,
 * - notes order inside split.
 */
export function canonicalizeSubmitResults(rawResults: readonly unknown[]): CanonicalizedSubmitEntry[] {
  const mapped = rawResults.map((raw, inputIndex) => {
    const canonical = canonicalizeResultValue(raw);
    return {
      inputIndex,
      raw,
      canonical,
      canonicalKey: canonicalJsonNfc(canonical),
    };
  });
  mapped.sort(
    (a, b) => compareCodeUnits(a.canonicalKey, b.canonicalKey) || a.inputIndex - b.inputIndex,
  );
  return mapped.map((entry, index) => ({
    ...entry,
    index,
  }));
}

export function computeConsolidationRunIdentity(
  packageId: string,
  canonicalEntries: readonly CanonicalizedSubmitEntry[],
): {
  readonly runId: string;
  readonly runSuffix: string;
  readonly aiOutputHash: string;
} {
  const canonicalList = canonicalEntries.map((e) => e.canonical);
  const aiOutputHex = sha256Hex(canonicalJsonNfc(canonicalList));
  const runHex = sha256Hex(
    canonicalJsonNfc({
      packageId,
      results: canonicalList,
    }),
  );
  const runSuffix = runHex.slice(0, 32);
  return {
    runId: `run-${runSuffix}`,
    runSuffix,
    aiOutputHash: `sha256:${aiOutputHex}`,
  };
}

/**
 * Computes canonical near-duplicate key for a tag:
 * starts from normalizeTag, removes '-', '_', ' ', '.', fullwidth equivalents, and trailing 's' (if length > 1).
 */
export function nearDuplicateTagKey(canonicalTag: string): string {
  let stripped = "";
  for (const ch of canonicalTag) {
    if (
      ch === "-" ||
      ch === "_" ||
      ch === " " ||
      ch === "." ||
      ch === "\uFF0D" ||
      ch === "\uFF3F" ||
      ch === "\uFF0E"
    ) {
      continue;
    }
    stripped += ch;
  }
  if (stripped.length > 1 && stripped.endsWith("s")) {
    stripped = stripped.slice(0, -1);
  }
  return stripped;
}

/**
 * Computes near-key for claimKey comparison (case- and punctuation-insensitive).
 */
export function nearClaimKey(claimKey: string): string {
  return claimKey
    .normalize("NFC")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, "");
}

function isUrlOrPointerToken(token: string): boolean {
  const cleaned = token.replace(/^[\s([{"'`<]+|[\s)\]}"'>,.;:!?]+$/g, "");
  if (cleaned.length === 0) return false;
  const lower = cleaned.toLowerCase();
  if (
    lower.startsWith("http://") ||
    lower.startsWith("https://") ||
    lower.startsWith("url:") ||
    lower.startsWith("turn:") ||
    lower.startsWith("receipt:")
  ) {
    return true;
  }
  const pathPart = cleaned.includes("#") ? cleaned.slice(0, cleaned.indexOf("#")) : cleaned;
  if (
    pathPart.startsWith("./") ||
    pathPart.startsWith("../") ||
    pathPart.startsWith("~/") ||
    (pathPart.startsWith("/") && pathPart.length > 1)
  ) {
    return true;
  }
  const slashCount = (pathPart.match(/[\\/]/g) ?? []).length;
  if (slashCount >= 2) {
    return true;
  }
  const lastSegment = pathPart.split(/[\\/]/).pop() ?? "";
  const dotIdx = lastSegment.lastIndexOf(".");
  if (dotIdx > 0 && dotIdx < lastSegment.length - 1) {
    const ext = lastSegment.slice(dotIdx + 1).toLowerCase();
    if (COMMON_FILE_EXTENSIONS.has(ext) && (slashCount >= 1 || cleaned.includes("#"))) {
      return true;
    }
  }
  return false;
}

export function stripUrlsAndPathsFromDetail(detail: string): string {
  const tokens = detail.split(/\s+/);
  const kept: string[] = [];
  for (const token of tokens) {
    if (token.length === 0) continue;
    if (isUrlOrPointerToken(token)) continue;
    kept.push(token);
  }
  return kept.join(" ").trim();
}

function startsWithPointerOpening(detail: string): boolean {
  const trimmed = detail.trim();
  for (const prefix of ["\u89C1", "\u8BE6\u89C1", "\u53C2\u89C1", "\u898B", "\u8A73\u898B", "\u53C3\u898B"]) {
    if (trimmed.startsWith(prefix)) {
      return true;
    }
  }
  const lower = trimmed.toLowerCase();
  if (
    lower === "see" ||
    lower.startsWith("see ") ||
    lower.startsWith("see:") ||
    lower.startsWith("see,") ||
    lower.startsWith("see.")
  ) {
    return true;
  }
  if (
    lower === "refer to" ||
    lower.startsWith("refer to ") ||
    lower.startsWith("refer to:") ||
    lower.startsWith("refer to,")
  ) {
    return true;
  }
  return false;
}

function validateNoteObject(rawNote: unknown): { ok: true; note: SubmittedConsolidationNote } | { ok: false; detail: string } {
  if (!isPlainObject(rawNote)) {
    return { ok: false, detail: "note must be an object" };
  }
  for (const key of Object.keys(rawNote)) {
    if (!ALLOWED_NOTE_KEYS.has(key)) {
      return { ok: false, detail: `disallowed note key: ${key}` };
    }
  }
  const claimKey = rawNote.claimKey;
  if (
    typeof claimKey !== "string" ||
    claimKey.length < 1 ||
    claimKey.length > 256 ||
    claimKey.trim().length === 0 ||
    hasForbiddenControlOrMarker(claimKey, false)
  ) {
    return { ok: false, detail: "invalid claimKey" };
  }
  const kind = rawNote.kind;
  if (typeof kind !== "string" || !ALLOWED_NOTE_KINDS.has(kind)) {
    return { ok: false, detail: `invalid note kind: ${String(kind)}` };
  }
  const label = rawNote.label;
  if (
    typeof label !== "string" ||
    label.length < 1 ||
    label.length > 120 ||
    label.trim().length === 0 ||
    hasForbiddenControlOrMarker(label, false)
  ) {
    return { ok: false, detail: "invalid label" };
  }
  const summary = rawNote.summary;
  if (
    typeof summary !== "string" ||
    summary.length < 1 ||
    summary.length > 1000 ||
    summary.trim().length === 0 ||
    hasForbiddenControlOrMarker(summary, false)
  ) {
    return { ok: false, detail: "invalid summary" };
  }
  const conditions = rawNote.conditions;
  if (
    typeof conditions !== "string" ||
    conditions.length > 1000 ||
    hasForbiddenControlOrMarker(conditions, true)
  ) {
    return { ok: false, detail: "invalid conditions" };
  }
  const detail = rawNote.detail;
  if (
    typeof detail !== "string" ||
    detail.length > 4096 ||
    hasForbiddenControlOrMarker(detail, true)
  ) {
    return { ok: false, detail: "invalid detail" };
  }
  if (!Array.isArray(rawNote.tags) || rawNote.tags.length > 16) {
    return { ok: false, detail: "tags must be an array of at most 16 items" };
  }
  const tags: string[] = [];
  for (const tag of rawNote.tags) {
    if (
      typeof tag !== "string" ||
      tag.length < 1 ||
      tag.length > 64 ||
      hasForbiddenControlOrMarker(tag, false)
    ) {
      return { ok: false, detail: "invalid tag item" };
    }
    tags.push(tag);
  }

  let counterexample: string | undefined;
  if (hasOwn(rawNote, "counterexample") && rawNote.counterexample !== undefined) {
    if (
      typeof rawNote.counterexample !== "string" ||
      rawNote.counterexample.length > 1000 ||
      hasForbiddenControlOrMarker(rawNote.counterexample, true)
    ) {
      return { ok: false, detail: "invalid counterexample" };
    }
    counterexample = rawNote.counterexample;
  }
  let exceptionText: string | undefined;
  if (hasOwn(rawNote, "exceptionText") && rawNote.exceptionText !== undefined) {
    if (
      typeof rawNote.exceptionText !== "string" ||
      rawNote.exceptionText.length > 1000 ||
      hasForbiddenControlOrMarker(rawNote.exceptionText, true)
    ) {
      return { ok: false, detail: "invalid exceptionText" };
    }
    exceptionText = rawNote.exceptionText;
  }
  let applicability: string | undefined;
  if (hasOwn(rawNote, "applicability") && rawNote.applicability !== undefined) {
    if (
      typeof rawNote.applicability !== "string" ||
      rawNote.applicability.length > 1000 ||
      hasForbiddenControlOrMarker(rawNote.applicability, true)
    ) {
      return { ok: false, detail: "invalid applicability" };
    }
    applicability = rawNote.applicability;
  }
  let nextCheck: string | undefined;
  if (hasOwn(rawNote, "nextCheck") && rawNote.nextCheck !== undefined) {
    if (
      typeof rawNote.nextCheck !== "string" ||
      rawNote.nextCheck.length > 1000 ||
      hasForbiddenControlOrMarker(rawNote.nextCheck, true)
    ) {
      return { ok: false, detail: "invalid nextCheck" };
    }
    nextCheck = rawNote.nextCheck;
  }
  let lang: string | undefined;
  if (hasOwn(rawNote, "lang") && rawNote.lang !== undefined) {
    if (
      typeof rawNote.lang !== "string" ||
      rawNote.lang.length < 1 ||
      rawNote.lang.length > 16 ||
      rawNote.lang.trim().length === 0 ||
      hasForbiddenControlOrMarker(rawNote.lang, false)
    ) {
      return { ok: false, detail: "invalid lang" };
    }
    lang = rawNote.lang;
  }
  let conflictsWith: string[] | undefined;
  if (hasOwn(rawNote, "conflictsWith") && rawNote.conflictsWith !== undefined) {
    if (!Array.isArray(rawNote.conflictsWith) || rawNote.conflictsWith.length > 16) {
      return { ok: false, detail: "invalid conflictsWith" };
    }
    const seen = new Set<string>();
    conflictsWith = [];
    for (const cid of rawNote.conflictsWith) {
      if (
        typeof cid !== "string" ||
        cid.length < 1 ||
        cid.length > 256 ||
        cid.trim().length === 0 ||
        hasForbiddenControlOrMarker(cid, false) ||
        seen.has(cid)
      ) {
        return { ok: false, detail: "invalid conflictsWith entry" };
      }
      seen.add(cid);
      conflictsWith.push(cid);
    }
  }

  return {
    ok: true,
    note: {
      claimKey,
      kind: kind as ConsolidationNoteKind,
      label,
      summary,
      conditions,
      detail,
      tags,
      ...(counterexample !== undefined ? { counterexample } : {}),
      ...(exceptionText !== undefined ? { exceptionText } : {}),
      ...(applicability !== undefined ? { applicability } : {}),
      ...(nextCheck !== undefined ? { nextCheck } : {}),
      ...(lang !== undefined ? { lang } : {}),
      ...(conflictsWith !== undefined ? { conflictsWith } : {}),
    },
  };
}

function validateFormatCheck(
  raw: unknown,
  packageRawIdSet: ReadonlySet<string>,
  consumedRawIds: ReadonlySet<string>,
): { ok: true; parsed: SubmittedConsolidationResult } | { ok: false; detail: string; action: string } {
  if (!isPlainObject(raw)) {
    return { ok: false, detail: "result must be an object", action: "unknown" };
  }
  const rawAction = typeof raw.action === "string" ? raw.action : "unknown";
  for (const key of Object.keys(raw)) {
    if (!ALLOWED_RESULT_KEYS.has(key)) {
      return { ok: false, detail: `unknown result key: ${key}`, action: rawAction };
    }
  }
  if (typeof raw.action !== "string" || !ALLOWED_ACTION_SET.has(raw.action)) {
    return { ok: false, detail: `invalid action: ${String(raw.action)}`, action: rawAction };
  }
  const action = raw.action as ConsolidationAction;

  const reason = raw.reason;
  if (
    typeof reason !== "string" ||
    reason.length < 1 ||
    reason.length > 500 ||
    reason.trim().length === 0 ||
    hasForbiddenControlOrMarker(reason, false)
  ) {
    return { ok: false, detail: "reason must be 1..500 non-blank chars", action };
  }

  const confidence = raw.confidence;
  if (typeof confidence !== "number" || !Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
    return { ok: false, detail: "confidence must be a finite number in 0..1", action };
  }

  if (!Array.isArray(raw.rawIds) || raw.rawIds.length < 1 || raw.rawIds.length > 20) {
    return { ok: false, detail: "rawIds must be an array of 1..20 strings", action };
  }
  const seenRaw = new Set<string>();
  const rawIds: string[] = [];
  for (const rid of raw.rawIds) {
    if (typeof rid !== "string" || rid.length < 1 || rid.length > 128 || hasForbiddenControlOrMarker(rid, false)) {
      return { ok: false, detail: "invalid rawId", action };
    }
    if (seenRaw.has(rid)) {
      return { ok: false, detail: `duplicate rawId in result: ${rid}`, action };
    }
    if (!packageRawIdSet.has(rid)) {
      return { ok: false, detail: `rawId not in package: ${rid}`, action };
    }
    if (consumedRawIds.has(rid)) {
      return { ok: false, detail: `rawId already consumed by another result: ${rid}`, action };
    }
    seenRaw.add(rid);
    rawIds.push(rid);
  }

  const hasTargets = hasOwn(raw, "targets") && raw.targets !== undefined;
  let targets: string[] | undefined;
  if (action === "new" || action === "discard") {
    if (hasTargets) {
      return { ok: false, detail: `targets not allowed for action ${action}`, action };
    }
  } else {
    if (!hasTargets || !Array.isArray(raw.targets)) {
      return { ok: false, detail: `targets array required for action ${action}`, action };
    }
    const minTargets = action === "merge" ? 2 : 1;
    const maxTargets = action === "merge" ? 4 : 1;
    if (raw.targets.length < minTargets || raw.targets.length > maxTargets) {
      return {
        ok: false,
        detail: `action ${action} requires ${minTargets}..${maxTargets} targets`,
        action,
      };
    }
    const seenTargets = new Set<string>();
    targets = [];
    for (const t of raw.targets) {
      if (
        typeof t !== "string" ||
        t.length < 1 ||
        t.length > 256 ||
        t.trim().length === 0 ||
        hasForbiddenControlOrMarker(t, false) ||
        seenTargets.has(t)
      ) {
        return { ok: false, detail: "invalid or duplicate target revisionId", action };
      }
      seenTargets.add(t);
      targets.push(t);
    }
  }

  const hasNotes = hasOwn(raw, "notes") && raw.notes !== undefined;
  let notes: SubmittedConsolidationNote[] | undefined;
  if (action === "discard") {
    if (hasNotes) {
      return { ok: false, detail: "notes not allowed for discard", action };
    }
  } else {
    if (!hasNotes || !Array.isArray(raw.notes)) {
      return { ok: false, detail: `notes array required for action ${action}`, action };
    }
    const minNotes = action === "split" ? 2 : 1;
    const maxNotes = action === "split" ? 4 : 1;
    if (raw.notes.length < minNotes || raw.notes.length > maxNotes) {
      return {
        ok: false,
        detail: `action ${action} requires ${minNotes}..${maxNotes} notes`,
        action,
      };
    }
    notes = [];
    for (const rawNote of raw.notes) {
      const checked = validateNoteObject(rawNote);
      if (!checked.ok) {
        return { ok: false, detail: checked.detail, action };
      }
      notes.push(checked.note);
    }
  }

  return {
    ok: true,
    parsed: {
      action,
      ...(targets !== undefined ? { targets } : {}),
      rawIds,
      ...(notes !== undefined ? { notes } : {}),
      reason,
      confidence,
    },
  };
}

function protectedFieldMatchesTarget(
  field: string,
  target: NoteRevisionRecord,
  note: SubmittedConsolidationNote,
): boolean {
  switch (field) {
    case "summary":
      return note.summary === target.effectiveContent.summary;
    case "detail": {
      const markerIdx = target.effectiveContent.detail.indexOf(MEMORY_ENTRY_META_MARKER);
      const targetDetail =
        markerIdx >= 0
          ? target.effectiveContent.detail.slice(0, markerIdx)
          : target.effectiveContent.detail;
      return note.detail === target.effectiveContent.detail || note.detail === targetDetail;
    }
    case "label":
      return note.label === target.effectiveContent.label;
    case "conditions":
      return note.conditions === target.effectiveContent.conditions;
    case "claimKey":
      return note.claimKey === target.claimKey;
    case "kind":
      return note.kind === target.kind;
    case "applicability":
      return (note.applicability ?? note.conditions) === target.applicability;
    case "counterexample":
      return (note.counterexample ?? "") === (target.counterexample ?? "");
    case "exceptionText":
      return (note.exceptionText ?? "") === (target.exceptionText ?? "");
    case "nextCheck":
      return (note.nextCheck ?? "") === (target.nextCheck ?? "");
    case "lang":
      return (note.lang ?? "") === (target.lang ?? "");
    case "tags":
      return (
        canonicalJsonNfc(normalizeRawTags(note.tags)) ===
        canonicalJsonNfc(normalizeRawTags(target.effectiveContent.tags))
      );
    default:
      return false;
  }
}

/**
 * Runs all 8 verification checks independently for every result in canonical order.
 */
export function verifyConsolidationSubmission(
  canonicalEntries: readonly CanonicalizedSubmitEntry[],
  ctx: ConsolidationVerificationContext,
): VerifiedResultInternal[] {
  const packageRawById = new Map(ctx.pkg.rawItems.map((r) => [r.rawId, r] as const));
  const packageRawIdSet = new Set(packageRawById.keys());
  const relatedById = new Map(ctx.pkg.relatedNotes.map((n) => [n.revisionId, n] as const));

  const knownTagSet = new Set<string>();
  const existingByNearTag = new Map<string, string[]>();
  for (const entry of ctx.fullTagCatalogue) {
    knownTagSet.add(entry.tag);
    const nk = nearDuplicateTagKey(entry.tag);
    if (nk.length > 0) {
      const list = existingByNearTag.get(nk) ?? [];
      list.push(entry.tag);
      existingByNearTag.set(nk, list);
    }
  }

  const visibleNearClaimKeys = new Map<string, string[]>();
  for (const ck of ctx.visibleClaimKeys) {
    const nk = nearClaimKey(ck);
    if (nk.length > 0) {
      const list = visibleNearClaimKeys.get(nk) ?? [];
      list.push(ck);
      visibleNearClaimKeys.set(nk, list);
    }
  }

  const consumedRawIds = new Set<string>();
  const claimedKeysInSubmit = new Set<string>();
  const claimedNearKeysInSubmit = new Map<string, string[]>();

  const outputs: VerifiedResultInternal[] = [];

  for (const entry of canonicalEntries) {
    // Check 1: format
    const fmt = validateFormatCheck(entry.raw, packageRawIdSet, consumedRawIds);
    if (!fmt.ok) {
      outputs.push({
        parsed: null,
        summary: {
          index: entry.index,
          inputIndex: entry.inputIndex,
          action: fmt.action,
          verdict: "rejected",
          autoEligible: false,
          checks: [{ id: "format", status: "fail", detail: fmt.detail }],
          revisionIds: [],
        },
      });
      continue;
    }

    const res = fmt.parsed;
    const checks: ConsolidationCheckRecord[] = [{ id: "format", status: "pass", detail: "ok" }];
    let hardFailed = false;
    let softFailed = false;
    let protectedHeld = false;
    const protectedHoldTargetIds: string[] = [];

    // Check 2: tags
    if (!res.notes || res.notes.length === 0) {
      checks.push({ id: "tags", status: "pass", detail: "no notes" });
    } else {
      const resultTags = new Set<string>();
      for (const note of res.notes) {
        for (const t of normalizeRawTags(note.tags)) {
          resultTags.add(t);
        }
      }
      const newTags: string[] = [];
      for (const t of [...resultTags].sort()) {
        if (!knownTagSet.has(t)) {
          newTags.push(t);
        }
      }
      if (newTags.length > MAX_NEW_TAGS_PER_RESULT) {
        hardFailed = true;
        checks.push({
          id: "tags",
          status: "fail",
          detail: `too many new tags (${newTags.length} > ${MAX_NEW_TAGS_PER_RESULT}): ${newTags.join(", ")}`,
        });
      } else {
        const suggestions: string[] = [];
        for (const nt of newTags) {
          const nk = nearDuplicateTagKey(nt);
          if (nk.length === 0) continue;
          const matches = existingByNearTag.get(nk);
          if (matches && matches.length > 0) {
            suggestions.push(`${nt} -> ${matches[0]}`);
          }
        }
        if (suggestions.length > 0) {
          checks.push({
            id: "tags",
            status: "warn",
            detail: `near-duplicate tags: ${suggestions.join("; ")}`,
          });
        } else {
          checks.push({ id: "tags", status: "pass", detail: "ok" });
        }
      }
    }

    // Check 3: visibility
    {
      const missingTargets = (res.targets ?? []).filter((tid) => !relatedById.has(tid));
      const missingRaw = res.rawIds.filter((rid) => !packageRawById.has(rid));
      const invisibleConflicts: string[] = [];
      for (const note of res.notes ?? []) {
        for (const cid of note.conflictsWith ?? []) {
          if (!ctx.visibleRevisionIds.has(cid)) {
            invisibleConflicts.push(cid);
          }
        }
      }
      if (missingTargets.length > 0 || missingRaw.length > 0 || invisibleConflicts.length > 0) {
        hardFailed = true;
        const parts: string[] = [];
        if (missingTargets.length > 0) parts.push(`targets not in package: ${missingTargets.join(", ")}`);
        if (missingRaw.length > 0) parts.push(`rawIds not in notebook: ${missingRaw.join(", ")}`);
        if (invisibleConflicts.length > 0) parts.push(`conflictsWith not visible: ${invisibleConflicts.join(", ")}`);
        checks.push({ id: "visibility", status: "fail", detail: parts.join("; ") });
      } else {
        checks.push({ id: "visibility", status: "pass", detail: "ok" });
      }
    }

    // Check 4: pointers (warn only, never demotes autoEligible)
    {
      const unreachable: string[] = [];
      for (const rid of res.rawIds) {
        const rawItem = packageRawById.get(rid);
        if (rawItem && rawItem.pointerStatus === "unreachable") {
          unreachable.push(rawItem.pointer || rid);
        }
      }
      if (unreachable.length > 0) {
        checks.push({
          id: "pointers",
          status: "warn",
          detail: `unreachable pointers: ${unreachable.join(", ")}`,
        });
      } else {
        checks.push({ id: "pointers", status: "pass", detail: "ok" });
      }
    }

    // Check 5: protected fields (N4: failing protected holds the update as a proposal instead of hard reject)
    {
      const targets = res.targets ?? [];
      if (targets.length === 0) {
        checks.push({ id: "protected", status: "pass", detail: "no targets" });
      } else {
        let protectedErr: string | null = null;
        if (res.action === "supplement") {
          const targetId = targets[0]!;
          const protFields = ctx.protectedFieldsByRevisionId.get(targetId) ?? [];
          if (protFields.length > 0) {
            const targetRev = ctx.targetRevisionsById.get(targetId);
            const note = res.notes?.[0];
            if (!targetRev || !note) {
              protectedErr = `cannot verify protected fields for target ${targetId}`;
              protectedHoldTargetIds.push(targetId);
            } else {
              const violated = protFields.filter((f) => !protectedFieldMatchesTarget(f, targetRev, note));
              if (violated.length > 0) {
                protectedErr = `supplement modified protected fields on ${targetId}: ${violated.join(", ")}`;
                protectedHoldTargetIds.push(targetId);
              }
            }
          }
        } else {
          // revise / supersede / merge / split touching any target with protected=1 fields -> hold for user
          const touched: string[] = [];
          for (const tid of targets) {
            const protFields = ctx.protectedFieldsByRevisionId.get(tid) ?? [];
            if (protFields.length > 0) {
              touched.push(`${tid}(${protFields.join(",")})`);
              protectedHoldTargetIds.push(tid);
            }
          }
          if (touched.length > 0) {
            protectedErr = `${res.action} touches protected fields: ${touched.join("; ")}`;
          }
        }

        if (protectedErr !== null) {
          protectedHeld = true;
          checks.push({ id: "protected", status: "fail", severity: "hold", detail: protectedErr });
        } else {
          checks.push({ id: "protected", status: "pass", detail: "ok" });
        }
      }
    }

    // Check 6: conflict
    {
      if (!res.notes || res.notes.length === 0) {
        checks.push({ id: "conflict", status: "pass", detail: "no notes" });
      } else {
        const hardReasons: string[] = [];
        const softReasons: string[] = [];

        const seenLocalKeys = new Set<string>();
        for (const note of res.notes) {
          const key = note.claimKey.trim();
          if (seenLocalKeys.has(key)) {
            hardReasons.push(`duplicate claimKey within split: ${key}`);
          }
          seenLocalKeys.add(key);

          if (claimedKeysInSubmit.has(key)) {
            hardReasons.push(`duplicate claimKey within submit: ${key}`);
          }

          if (res.action === "new" || res.action === "merge" || res.action === "split") {
            if (ctx.visibleClaimKeys.has(key)) {
              hardReasons.push(`claimKey already exists in visible notes: ${key}`);
            }
          } else if (
            res.action === "supplement" ||
            res.action === "revise" ||
            res.action === "supersede"
          ) {
            const target0 = res.targets?.[0] ? ctx.targetRevisionsById.get(res.targets[0]) : undefined;
            if (target0 && key !== target0.claimKey) {
              hardReasons.push(
                `${res.action} claimKey (${key}) must match target claimKey (${target0.claimKey})`,
              );
            }
          }

          // Soft conflict: near claimKey match against another visible or in-submit claimKey
          const nk = nearClaimKey(key);
          if (nk.length > 0) {
            const nearVisible = (visibleNearClaimKeys.get(nk) ?? []).filter((ck) => ck !== key);
            const nearSubmit = (claimedNearKeysInSubmit.get(nk) ?? []).filter((ck) => ck !== key);
            const nearAll = [...new Set([...nearVisible, ...nearSubmit])];
            if (nearAll.length > 0) {
              softReasons.push(`near-duplicate claimKey (${key} ~ ${nearAll.join(", ")})`);
            }
          }

          // Soft conflict: declared conflictsWith
          if (note.conflictsWith && note.conflictsWith.length > 0) {
            softReasons.push(`declared conflictsWith: ${note.conflictsWith.join(", ")}`);
          }
        }

        if (hardReasons.length > 0) {
          hardFailed = true;
          checks.push({ id: "conflict", status: "fail", detail: hardReasons.join("; ") });
        } else if (softReasons.length > 0) {
          softFailed = true;
          checks.push({ id: "conflict", status: "fail", detail: softReasons.join("; ") });
        } else {
          checks.push({ id: "conflict", status: "pass", detail: "ok" });
        }
      }
    }

    // Check 7: self_contained (soft)
    {
      if (!res.notes || res.notes.length === 0) {
        checks.push({ id: "self_contained", status: "pass", detail: "no notes" });
      } else {
        const reasons: string[] = [];
        for (const note of res.notes) {
          if (note.conditions.trim().length === 0) {
            reasons.push(`${note.claimKey}: empty conditions`);
          }
          if (note.detail.trim().length === 0) {
            reasons.push(`${note.claimKey}: empty detail`);
          } else {
            if (startsWithPointerOpening(note.detail)) {
              reasons.push(`${note.claimKey}: detail opens with pointer phrase`);
            }
            const cleaned = stripUrlsAndPathsFromDetail(note.detail);
            const charCount = Array.from(cleaned).length;
            if (charCount < SELF_CONTAINED_MIN_CHARS) {
              reasons.push(
                `${note.claimKey}: self-contained detail too short (${charCount} < ${SELF_CONTAINED_MIN_CHARS})`,
              );
            }
          }
          if (note.kind === "mistake") {
            if (typeof note.counterexample !== "string" || note.counterexample.trim().length === 0) {
              reasons.push(`${note.claimKey}: mistake requires counterexample`);
            }
          }
        }
        if (reasons.length > 0) {
          softFailed = true;
          checks.push({ id: "self_contained", status: "fail", detail: reasons.join("; ") });
        } else {
          checks.push({ id: "self_contained", status: "pass", detail: "ok" });
        }
      }
    }

    // Check 8: source (soft)
    {
      const externalRaw: string[] = [];
      for (const rid of res.rawIds) {
        const item = packageRawById.get(rid);
        if (item && (item.sourceTrust === "external" || item.sourceTrust === "imported")) {
          externalRaw.push(`${rid}(${item.sourceTrust})`);
        }
      }
      if (externalRaw.length > 0) {
        softFailed = true;
        checks.push({
          id: "source",
          status: "fail",
          detail: `external or imported raw source: ${externalRaw.join(", ")}`,
        });
      } else {
        checks.push({ id: "source", status: "pass", detail: "ok" });
      }
    }

    const verdict: "accepted" | "held" | "rejected" = hardFailed
      ? "rejected"
      : protectedHeld
        ? "held"
        : "accepted";
    const autoEligible = verdict === "accepted" && !softFailed;

    if (verdict === "accepted" || verdict === "held") {
      for (const rid of res.rawIds) {
        consumedRawIds.add(rid);
      }
      for (const note of res.notes ?? []) {
        const key = note.claimKey.trim();
        claimedKeysInSubmit.add(key);
        const nk = nearClaimKey(key);
        if (nk.length > 0) {
          const list = claimedNearKeysInSubmit.get(nk) ?? [];
          list.push(key);
          claimedNearKeysInSubmit.set(nk, list);
        }
      }
    }

    const sortedHeldTargets =
      verdict === "held" ? [...new Set(protectedHoldTargetIds)].sort(compareCodeUnits) : [];

    outputs.push({
      parsed: verdict === "accepted" || verdict === "held" ? res : null,
      ...(sortedHeldTargets.length > 0 ? { heldProtectedTargetIds: sortedHeldTargets } : {}),
      summary: {
        index: entry.index,
        inputIndex: entry.inputIndex,
        action: res.action,
        verdict,
        autoEligible,
        checks,
        revisionIds: [],
      },
    });
  }

  return outputs;
}
