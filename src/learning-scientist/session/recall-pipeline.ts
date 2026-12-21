// r11 N5a shared recall pipeline, tag table budget fitting, hook composition, and read-only gate.
// Single implementation shared by MCP ls_recall, CLI recall, and all three host hook runtimes.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { randomBytes } from "node:crypto";
import { DEFAULT_CONTEXT_BYTES, MAX_CONTEXT_BYTES } from "../../domain/delivery-snapshot.ts";
import type { ConsolidationThresholds } from "../consolidation/package.ts";
import { normalizeTag } from "../core/content-hash.ts";
import { neutralizeNoticeLines } from "../core/injection-safety.ts";
import {
  renderTagCatalogueWithShown,
  TAG_CATALOGUE_MAX_BYTES,
  type TagCatalogueEntry,
} from "../core/tag-catalogue.ts";
import {
  RETRIEVED_NOTES_LINE,
  TEXT_PREFETCH_DEFAULTS,
  withInjectionDefaultLevelScope,
  withTextPrefetchScope,
  type PrefetchNoteSource,
  type TextPrefetchConfig,
} from "../core/text-prefetch.ts";
import { recallTagsForPrompt } from "../extraction/recall-tags.ts";
import { COMPACT_RECALL_DEFAULTS_LINE, formatHeaderClaimRef } from "../kernel.ts";
import { syncCanonicalSha256, type WorkspaceObservation } from "../store/types.ts";
import { readSuggestedPressure, type SuggestedPressureSummary } from "./consolidation.ts";
import {
  readRecallSettingsForWorkspace,
  type EffectiveRecallSettings,
} from "./recall-settings.ts";
import { runKernelBackedHostTurn } from "./reopen-and-host-turn.ts";
import type { StructuredPacketEntry } from "./sidecar.ts";
import { currentLearningStorageConfig } from "./storage-locator.ts";
import { openAuthorizedWorkspaceKernelReadOnly } from "./workspace-store.ts";

export { COMPACT_RECALL_DEFAULTS_LINE };

export const PRESSURE_LINE_MAX_BYTES = 240;
export const HOOK_SOFT_BUDGET_BYTES = 4096;
export const HOOK_SOFT_TAG_TABLE_MAX_BYTES = 1536;
export const MCP_RECALL_MAX_BYTES = 7168;
export const MCP_RECALL_TAG_TABLE_MAX_BYTES = 1536;
export const MCP_RECALL_MORE_KEYS_RESERVE_BYTES = 256;
export const MORE_NOTES_PREFIX = "More matching notes (use expandKeys): ";
export const RETRIEVED_NOTES_LINE_RESERVE_BYTES =
  Buffer.byteLength(RETRIEVED_NOTES_LINE, "utf8") + 2;

export const NO_AUTHORIZED_NOTEBOOK_HINT =
  "Workspace has no authorized notebook yet. Ask the workspace owner to run this in their own interactive terminal: learning-scientist remember --workspace <path> --principal <principal> --key <key> --summary <text> --apply";

export interface ReadOnlyGateInput {
  readonly workspace: string;
  readonly principal: string;
  readonly grantId?: string;
  readonly grantGeneration?: number;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs: number;
}

export interface FitTagTableResult {
  readonly text: string;
  readonly included: boolean;
  readonly shownEntries: readonly TagCatalogueEntry[];
}

export interface FitPressureResult {
  readonly text: string;
  readonly included: boolean;
  readonly pressure?: SuggestedPressureSummary;
}

export interface HookInjectionComposeInput {
  readonly notesContext: string;
  readonly tagCatalogue: readonly TagCatalogueEntry[] | undefined;
  readonly budgetBytes: number;
  readonly tagTableMaxBytes?: number;
  readonly includeTagTable: boolean;
  readonly includeRetrievedNotesLine?: boolean;
  readonly pressure?: SuggestedPressureSummary | null;
  readonly workspace?: string;
  readonly principal?: string;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}

export interface HookInjectionComposeResult {
  readonly text: string;
  readonly reason: "injected" | "tag_table_only" | "no_context";
  readonly tagTableIncluded: boolean;
  readonly pressureIncluded?: boolean;
}

export interface ExpandedNoteResult {
  readonly claimKey: string;
  readonly revisionId: string | null;
  readonly status: "delivered" | "limited" | "not_found";
}

export interface RecallTextContentItem {
  readonly type: "text";
  readonly text: string;
}

export interface RecallQueryItem {
  readonly query: string;
  readonly tags?: readonly string[];
}

export interface RecallPipelineInput {
  readonly workspace: string;
  readonly principal: string;
  readonly query?: string;
  readonly tags?: readonly string[];
  readonly queries?: readonly RecallQueryItem[];
  readonly expand?: string;
  readonly expandKeys?: readonly string[];
  readonly budgetBytes?: number;
  readonly compact?: boolean;
  readonly textOnly?: boolean;
  readonly consolidationThresholds?: ConsolidationThresholds;
  readonly deliveryPrefix?: string;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly textPrefetch?: TextPrefetchConfig;
  readonly nowMs?: number;
}

export interface RecallPipelineResult {
  readonly status: string;
  readonly deliveryId: string | null;
  readonly contextBytes: number;
  readonly context: string;
  readonly tagTableText: string;
  readonly structuredContent: Record<string, unknown>;
  readonly content: readonly [RecallTextContentItem, ...RecallTextContentItem[]];
  readonly noteSources?: Readonly<Record<string, PrefetchNoteSource>>;
}

export interface HookTurnWithPrefetchResult {
  readonly turn: ReturnType<typeof runKernelBackedHostTurn>;
  readonly textPrefetchCount?: number;
  readonly textPrefetchBytes?: number;
  readonly noteSources?: Readonly<Record<string, PrefetchNoteSource>>;
}

export function runHookTurnWithTextSupplement(
  turnInput: Parameters<typeof runKernelBackedHostTurn>[0],
  textPrefetchEnabled: boolean,
  prefetchConfig: TextPrefetchConfig = TEXT_PREFETCH_DEFAULTS,
): HookTurnWithPrefetchResult {
  if (!textPrefetchEnabled) {
    return {
      turn: withInjectionDefaultLevelScope("summary", () => runKernelBackedHostTurn(turnInput)),
    };
  }
  const { result: turn, telemetry } = withInjectionDefaultLevelScope("summary", () =>
    withTextPrefetchScope(prefetchConfig, () => runKernelBackedHostTurn(turnInput)),
  );
  if (turn.status !== "ready" || telemetry === null) {
    return {
      turn,
      textPrefetchCount: 0,
      textPrefetchBytes: 0,
      noteSources: {},
    };
  }
  const sent = turn.sent ?? [];
  const textOnlyRevSet = new Set<string>(telemetry.textOnlyRevisionIds);
  let survivingCount = 0;
  let survivingBytes = 0;
  if (textOnlyRevSet.size > 0 && sent.length > 0) {
    for (let i = 0; i < sent.length; i += 1) {
      const seg = sent[i]!;
      let matchedTextOnly = false;
      for (const revId of textOnlyRevSet) {
        if (seg.includes(`rev=${revId}`)) {
          matchedTextOnly = true;
          break;
        }
      }
      if (matchedTextOnly) {
        survivingCount += 1;
        survivingBytes += Buffer.byteLength(seg, "utf8");
      }
    }
  }
  return {
    turn,
    textPrefetchCount: survivingCount,
    textPrefetchBytes: survivingBytes,
    noteSources: telemetry.noteSources,
  };
}

export function clampContextBudgetBytes(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return DEFAULT_CONTEXT_BYTES;
  }
  const floored = Math.floor(raw);
  if (floored < 0) return 0;
  if (floored > MAX_CONTEXT_BYTES) return MAX_CONTEXT_BYTES;
  return floored;
}

export function readOnlyGate(input: ReadOnlyGateInput): string | null {
  const opened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
    observation: input.workspaceObservation,
    nowMs: input.nowMs,
  });
  if (opened.status === "blank") {
    return "no_authorized_notebook";
  }
  if (opened.status === "unavailable") {
    return `unavailable:${opened.reason}`;
  }
  if (opened.status === "revoked") {
    return opened.grantPrincipal !== input.principal ? "principal_mismatch" : "grant_revoked";
  }
  const handle = opened.handle;
  try {
    const effectiveGrantId = input.grantId ?? handle.grant.grantId;
    const effectiveGen = input.grantGeneration ?? handle.grant.generation;
    const grantRec = handle.repo.getGrant(effectiveGrantId);
    if (!grantRec) {
      return "no_authorized_notebook";
    }
    if (grantRec.principal !== input.principal) {
      return "principal_mismatch";
    }
    if (
      grantRec.state !== "active" ||
      grantRec.generation !== effectiveGen ||
      !handle.repo.isSourceGrantActive(effectiveGrantId, effectiveGen, input.nowMs, {
        projectNamespace: handle.projectNamespace,
      })
    ) {
      return "grant_revoked";
    }
    return null;
  } finally {
    handle.close();
  }
}

export function fitTagTable(
  entries: readonly TagCatalogueEntry[] | undefined,
  remainingBytes: number,
  maxBytes: number = TAG_CATALOGUE_MAX_BYTES,
): FitTagTableResult {
  if (!entries || entries.length === 0) {
    return { text: "", included: false, shownEntries: [] };
  }
  if (!Number.isFinite(remainingBytes)) {
    return { text: "", included: false, shownEntries: [] };
  }
  const effectiveMax = Number.isFinite(maxBytes)
    ? Math.min(TAG_CATALOGUE_MAX_BYTES, Math.max(0, Math.floor(maxBytes)))
    : TAG_CATALOGUE_MAX_BYTES;
  const cap = Math.min(effectiveMax, Math.floor(remainingBytes));
  if (cap <= 0) {
    return { text: "", included: false, shownEntries: [] };
  }
  const rendered = renderTagCatalogueWithShown(entries, cap);
  if (
    rendered.text.length === 0 ||
    rendered.shownEntries.length === 0 ||
    Buffer.byteLength(rendered.text, "utf8") > cap
  ) {
    return { text: "", included: false, shownEntries: [] };
  }
  return { text: rendered.text, included: true, shownEntries: rendered.shownEntries };
}

export function pressureLineFor(pressure: {
  readonly rawPending: number;
  readonly dynamicBytes: number;
}): string {
  return `Consolidation pending: ${pressure.rawPending} raw items, ${pressure.dynamicBytes} bytes of unconfirmed notes. When the original material is still in your context, call ls_consolidate.`;
}

export function fitPressure(
  pressure: SuggestedPressureSummary | null | undefined,
  remainingBytes: number,
): FitPressureResult {
  if (!pressure || !pressure.suggested) {
    return { text: "", included: false };
  }
  if (!Number.isFinite(remainingBytes)) {
    return { text: "", included: false };
  }
  const cap = Math.min(PRESSURE_LINE_MAX_BYTES, Math.floor(remainingBytes));
  if (cap <= 0) {
    return { text: "", included: false };
  }
  const line = pressureLineFor(pressure);
  if (Buffer.byteLength(line, "utf8") > cap) {
    return { text: "", included: false };
  }
  return { text: line, included: true, pressure };
}

export function composeHookInjection(
  input: HookInjectionComposeInput,
): HookInjectionComposeResult {
  const safeNotesContext = neutralizeNoticeLines(input.notesContext);
  const hasNotes = safeNotesContext.length > 0;

  let headerPrefix = "";
  let headerBytes = 0;
  if (hasNotes && input.includeRetrievedNotesLine === true) {
    const lineBytes = Buffer.byteLength(RETRIEVED_NOTES_LINE, "utf8");
    const noteBytes = Buffer.byteLength(safeNotesContext, "utf8");
    if (lineBytes + 2 + noteBytes <= input.budgetBytes) {
      headerPrefix = `${RETRIEVED_NOTES_LINE}\n\n`;
      headerBytes = lineBytes + 2;
    } else if (lineBytes + 1 + noteBytes <= input.budgetBytes) {
      headerPrefix = `${RETRIEVED_NOTES_LINE}\n`;
      headerBytes = lineBytes + 1;
    }
  }

  if (!input.includeTagTable) {
    if (hasNotes) {
      return { text: `${headerPrefix}${safeNotesContext}`, reason: "injected", tagTableIncluded: false };
    }
    return { text: "", reason: "no_context", tagTableIncluded: false };
  }

  let baseText = "";
  let tagTableIncluded = false;
  if (hasNotes) {
    const noteBytes = Buffer.byteLength(safeNotesContext, "utf8");
    const separatorBytes = 2; // "\n\n"
    const fitted = fitTagTable(
      input.tagCatalogue,
      input.budgetBytes - headerBytes - noteBytes - separatorBytes,
      input.tagTableMaxBytes,
    );
    if (fitted.included) {
      baseText = `${headerPrefix}${fitted.text}\n\n${safeNotesContext}`;
      tagTableIncluded = true;
    } else {
      baseText = `${headerPrefix}${safeNotesContext}`;
    }
  } else {
    const fitted = fitTagTable(input.tagCatalogue, input.budgetBytes, input.tagTableMaxBytes);
    if (fitted.included) {
      baseText = fitted.text;
      tagTableIncluded = true;
    }
  }

  const baseBytes = baseText.length > 0 ? Buffer.byteLength(baseText, "utf8") : 0;
  const sepBytes = baseText.length > 0 ? 2 : 0;
  const remainingForPressure = input.budgetBytes - baseBytes - sepBytes;

  let resolvedPressure: SuggestedPressureSummary | null = null;
  if (remainingForPressure > 0) {
    if (input.pressure !== undefined) {
      resolvedPressure = input.pressure;
    } else if (input.workspace !== undefined && input.principal !== undefined) {
      resolvedPressure = readSuggestedPressure({
        workspace: input.workspace,
        principal: input.principal,
        workspaceObservation: input.workspaceObservation,
        nowMs: input.nowMs,
      });
    }
  }

  const fittedPressure = fitPressure(resolvedPressure, remainingForPressure);
  const finalText = fittedPressure.included
    ? baseText.length > 0
      ? `${baseText}\n\n${fittedPressure.text}`
      : fittedPressure.text
    : baseText;

  if (hasNotes) {
    return {
      text: finalText,
      reason: "injected",
      tagTableIncluded,
      ...(fittedPressure.included ? { pressureIncluded: true } : {}),
    };
  }
  if (finalText.length > 0) {
    return {
      text: finalText,
      reason: "tag_table_only",
      tagTableIncluded,
      ...(fittedPressure.included ? { pressureIncluded: true } : {}),
    };
  }
  return { text: "", reason: "no_context", tagTableIncluded: false };
}

function buildRecallResult(
  status: string,
  deliveryId: string | null,
  context: string,
  tagCatalogue: readonly TagCatalogueEntry[] | undefined,
  tagTableText: string,
  expanded: ExpandedNoteResult | undefined,
  pressure?: SuggestedPressureSummary,
  pressureText = "",
  noteSources?: Readonly<Record<string, PrefetchNoteSource>>,
  expandedAll?: readonly ExpandedNoteResult[],
  missedQueries?: readonly number[],
  emptyContextText = "",
): RecallPipelineResult {
  const contextBytes = deliveryId !== null ? Buffer.byteLength(context, "utf8") : 0;
  const hint =
    deliveryId === null && status === "no_authorized_notebook"
      ? NO_AUTHORIZED_NOTEBOOK_HINT
      : undefined;
  const hasTagTable =
    tagTableText.length > 0 && tagCatalogue !== undefined && tagCatalogue.length > 0;
  const hasPressure = pressureText.length > 0 && pressure !== undefined && pressure.suggested;
  const hasMissedQueries = missedQueries !== undefined && missedQueries.length > 0;

  const structuredContent: Record<string, unknown> =
    deliveryId !== null
      ? {
          status,
          deliveryId,
          contextBytes,
          context,
          ...(hasTagTable ? { tagTable: tagCatalogue } : {}),
          ...(expanded !== undefined ? { expanded } : {}),
          ...(expandedAll !== undefined ? { expandedAll } : {}),
          ...(hasPressure ? { pressure } : {}),
          ...(noteSources !== undefined ? { noteSources } : {}),
          ...(hasMissedQueries ? { missedQueries } : {}),
        }
      : hint !== undefined
        ? { status, deliveryId, contextBytes, hint }
        : {
            status,
            deliveryId,
            contextBytes,
            ...(hasTagTable ? { tagTable: tagCatalogue } : {}),
            ...(expanded !== undefined ? { expanded } : {}),
            ...(expandedAll !== undefined ? { expandedAll } : {}),
            ...(hasPressure ? { pressure } : {}),
            ...(noteSources !== undefined ? { noteSources } : {}),
            ...(hasMissedQueries ? { missedQueries } : {}),
          };

  const content: [RecallTextContentItem, ...RecallTextContentItem[]] = [
    { type: "text", text: deliveryId !== null ? context : emptyContextText },
  ];
  if (hasTagTable) {
    content.push({ type: "text", text: tagTableText });
  }
  if (hasPressure) {
    content.push({ type: "text", text: pressureText });
  }
  return {
    status,
    deliveryId,
    contextBytes,
    context: deliveryId !== null ? context : "",
    tagTableText: hasTagTable ? tagTableText : "",
    structuredContent,
    content,
    ...(noteSources !== undefined ? { noteSources } : {}),
  };
}

export interface FitMoreKeysResult {
  readonly text: string;
  readonly shownCount: number;
  readonly allShown: boolean;
}

function formatMoreKeysLine(shown: readonly string[], totalCount: number): string {
  if (totalCount <= 0) {
    return "";
  }
  if (shown.length === 0) {
    return `${MORE_NOTES_PREFIX}+${totalCount} more`;
  }
  const remaining = totalCount - shown.length;
  if (remaining <= 0) {
    return `${MORE_NOTES_PREFIX}${shown.join(", ")}`;
  }
  return `${MORE_NOTES_PREFIX}${shown.join(", ")}, ... (+${remaining} more)`;
}

function moreKeysSuffixBytes(remaining: number): number {
  return remaining > 0 ? Buffer.byteLength(`, ... (+${remaining} more)`, "utf8") : 0;
}

export function minMoreCountOnlyBytes(claimKeys: readonly string[]): number {
  if (claimKeys.length === 0) return 0;
  return Buffer.byteLength(formatMoreKeysLine([], claimKeys.length), "utf8");
}

export function minMoreKeysBytes(claimKeys: readonly string[]): number {
  if (claimKeys.length === 0) return 0;
  let minBytes = Buffer.byteLength(formatMoreKeysLine(claimKeys, claimKeys.length), "utf8");
  if (claimKeys.length === 1) return minBytes;
  const prefixBytes = Buffer.byteLength(MORE_NOTES_PREFIX, "utf8");
  const singleSuffixBytes = moreKeysSuffixBytes(claimKeys.length - 1);
  for (let i = 0; i < claimKeys.length; i += 1) {
    const candidateBytes =
      prefixBytes + Buffer.byteLength(claimKeys[i]!, "utf8") + singleSuffixBytes;
    if (candidateBytes < minBytes) {
      minBytes = candidateBytes;
    }
  }
  return minBytes;
}

function minMoreKeysLineBytes(claimKeys: readonly string[], hasBaseContext: boolean): number {
  if (claimKeys.length === 0) return 0;
  return (hasBaseContext ? 1 : 0) + minMoreKeysBytes(claimKeys);
}

interface MoreFooterReserve {
  readonly fits: boolean;
  readonly reservedBytes: number;
  readonly moreNewline: number;
}

function resolveMoreFooterReserve(
  omitted: readonly string[],
  baseBytes: number,
  budget: number,
  allowCountOnly: boolean,
): MoreFooterReserve {
  const moreNewline = baseBytes > 0 ? 1 : 0;
  if (omitted.length === 0) {
    return { fits: baseBytes <= budget, reservedBytes: 0, moreNewline };
  }
  const minKeyWithNewline = moreNewline + minMoreKeysBytes(omitted);
  if (baseBytes + minKeyWithNewline <= budget) {
    return { fits: true, reservedBytes: minKeyWithNewline, moreNewline };
  }
  if (allowCountOnly) {
    const minCountWithNewline = moreNewline + minMoreCountOnlyBytes(omitted);
    if (baseBytes + minCountWithNewline <= budget) {
      return { fits: true, reservedBytes: minCountWithNewline, moreNewline };
    }
  }
  return { fits: false, reservedBytes: 0, moreNewline };
}

export function fitMoreKeysLine(
  claimKeys: readonly string[],
  maxBytes: number,
): FitMoreKeysResult {
  if (claimKeys.length === 0) {
    return { text: "", shownCount: 0, allShown: true };
  }
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return { text: "", shownCount: 0, allShown: false };
  }
  const cap = Math.floor(maxBytes);
  const full = formatMoreKeysLine(claimKeys, claimKeys.length);
  if (Buffer.byteLength(full, "utf8") <= cap) {
    return { text: full, shownCount: claimKeys.length, allShown: true };
  }
  const prefixBytes = Buffer.byteLength(MORE_NOTES_PREFIX, "utf8");
  const shown: string[] = [];
  let lineBytes = prefixBytes;
  for (let i = 0; i < claimKeys.length; i += 1) {
    const key = claimKeys[i]!;
    const sepBytes = shown.length > 0 ? 2 : 0;
    const keyBytes = Buffer.byteLength(key, "utf8");
    const remainingIfAdded = claimKeys.length - (shown.length + 1);
    const suffixBytes = moreKeysSuffixBytes(remainingIfAdded);
    if (lineBytes + sepBytes + keyBytes + suffixBytes <= cap) {
      shown.push(key);
      lineBytes += sepBytes + keyBytes;
    }
  }
  if (shown.length > 0) {
    return {
      text: formatMoreKeysLine(shown, claimKeys.length),
      shownCount: shown.length,
      allShown: shown.length === claimKeys.length,
    };
  }
  const countOnly = formatMoreKeysLine([], claimKeys.length);
  if (Buffer.byteLength(countOnly, "utf8") <= cap) {
    return { text: countOnly, shownCount: 0, allShown: false };
  }
  return { text: "", shownCount: 0, allShown: false };
}

export function formatMissedQueriesLine(missedQueryNumbers: readonly number[]): string {
  if (missedQueryNumbers.length === 0) {
    return "";
  }
  if (missedQueryNumbers.length === 1) {
    return `No matches for query #${missedQueryNumbers[0]!}.`;
  }
  return `No matches for queries ${missedQueryNumbers.map((n) => `#${n}`).join(", ")}.`;
}

function stripBlankLines(text: string): string {
  return text
    .split("\n")
    .filter((line) => line.trim().length > 0)
    .join("\n");
}

function mergeQueryTags(query: string, explicitTags: readonly string[] | undefined): string[] {
  const mergedTags: string[] = [];
  const seenTags = new Set<string>();
  const pushNormTag = (raw: string): void => {
    const norm = normalizeTag(raw);
    if (norm !== null && !seenTags.has(norm)) {
      seenTags.add(norm);
      mergedTags.push(norm);
    }
  };
  for (const t of recallTagsForPrompt(query)) pushNormTag(t);
  for (const t of explicitTags ?? []) pushNormTag(t);
  return mergedTags;
}

interface ActiveRecallItem {
  readonly text: string;
  readonly meta: StructuredPacketEntry["meta"];
}

interface RankedOptionalNoteItem {
  readonly text: string;
  readonly meta: Extract<StructuredPacketEntry["meta"], { readonly kind: "note" }>;
  readonly claimRef: string;
}

const NOT_FOUND_PREFIX = "Not found: ";

function truncateUtf8ToBytes(text: string, maxBytes: number): string {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0 || text.length === 0) {
    return "";
  }
  const cap = Math.floor(maxBytes);
  if (Buffer.byteLength(text, "utf8") <= cap) {
    return text;
  }
  let out = "";
  let used = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (used + chBytes > cap) {
      break;
    }
    out += ch;
    used += chBytes;
  }
  return out;
}

function collectNotFoundKeys(
  expanded: ExpandedNoteResult | undefined,
  expandedAll: readonly ExpandedNoteResult[] | undefined,
): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const push = (claimKey: string): void => {
    if (!seen.has(claimKey)) {
      seen.add(claimKey);
      out.push(claimKey);
    }
  };
  if (expanded !== undefined && expanded.status === "not_found") {
    push(expanded.claimKey);
  }
  if (expandedAll !== undefined) {
    for (let i = 0; i < expandedAll.length; i += 1) {
      const entry = expandedAll[i]!;
      if (entry.status === "not_found") {
        push(entry.claimKey);
      }
    }
  }
  return out;
}

function formatNotFoundLine(keys: readonly string[]): string {
  if (keys.length === 0) {
    return "";
  }
  return `${NOT_FOUND_PREFIX}${keys.join(", ")}`;
}

function fitNotFoundLine(keys: readonly string[], maxBytes: number): string {
  if (keys.length === 0 || !Number.isFinite(maxBytes) || maxBytes <= 0) {
    return "";
  }
  const cap = Math.floor(maxBytes);
  const full = formatNotFoundLine(keys);
  if (Buffer.byteLength(full, "utf8") <= cap) {
    return full;
  }
  const prefixBytes = Buffer.byteLength(NOT_FOUND_PREFIX, "utf8");
  const shown: string[] = [];
  let lineBytes = prefixBytes;
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const sepBytes = shown.length > 0 ? 2 : 0;
    const keyBytes = Buffer.byteLength(key, "utf8");
    const remainingIfAdded = keys.length - (shown.length + 1);
    const suffixBytes =
      remainingIfAdded > 0 ? Buffer.byteLength(`, ... (+${remainingIfAdded} more)`, "utf8") : 0;
    if (lineBytes + sepBytes + keyBytes + suffixBytes <= cap) {
      shown.push(key);
      lineBytes += sepBytes + keyBytes;
    }
  }
  if (shown.length > 0) {
    const remaining = keys.length - shown.length;
    return remaining > 0
      ? `${NOT_FOUND_PREFIX}${shown.join(", ")}, ... (+${remaining} more)`
      : `${NOT_FOUND_PREFIX}${shown.join(", ")}`;
  }
  const countOnly = `${NOT_FOUND_PREFIX}+${keys.length} more`;
  if (Buffer.byteLength(countOnly, "utf8") <= cap) {
    return countOnly;
  }
  return "";
}

interface ResolvedBaseAndMore {
  readonly fits: boolean;
  readonly baseContext: string;
  readonly baseBytes: number;
  readonly reserve: MoreFooterReserve;
}

function resolveBaseAndMoreReserve(input: {
  readonly renderBase: (notFoundLine: string) => string;
  readonly notFoundKeys: readonly string[];
  readonly fullNotFoundLine: string;
  readonly requireNotFound: boolean;
  readonly omitted: readonly string[];
  readonly budget: number;
  readonly allowCountOnly: boolean;
  readonly allowNotFoundShrink: boolean;
}): ResolvedBaseAndMore {
  const fail: ResolvedBaseAndMore = {
    fits: false,
    baseContext: "",
    baseBytes: 0,
    reserve: { fits: false, reservedBytes: 0, moreNewline: 0 },
  };

  if (!input.requireNotFound) {
    const baseContext = input.renderBase("");
    const baseBytes = Buffer.byteLength(baseContext, "utf8");
    const reserve = resolveMoreFooterReserve(
      input.omitted,
      baseBytes,
      input.budget,
      input.allowCountOnly,
    );
    return reserve.fits ? { fits: true, baseContext, baseBytes, reserve } : fail;
  }

  const fullBase = input.renderBase(input.fullNotFoundLine);
  const fullBaseBytes = Buffer.byteLength(fullBase, "utf8");
  const fullReserve = resolveMoreFooterReserve(
    input.omitted,
    fullBaseBytes,
    input.budget,
    input.allowCountOnly,
  );
  if (fullReserve.fits) {
    return {
      fits: true,
      baseContext: fullBase,
      baseBytes: fullBaseBytes,
      reserve: fullReserve,
    };
  }

  if (!input.allowNotFoundShrink) {
    return fail;
  }

  const coreBase = input.renderBase("");
  const coreBytes = Buffer.byteLength(coreBase, "utf8");
  const nfSep = coreBytes > 0 ? 1 : 0;
  const moreNewlineIfNf = input.omitted.length > 0 ? 1 : 0;

  const tryFittedNotFound = (moreReserveBytes: number): ResolvedBaseAndMore | null => {
    const nfAvail = input.budget - coreBytes - nfSep - moreReserveBytes;
    if (nfAvail <= 0) {
      return null;
    }
    const fittedNf = fitNotFoundLine(input.notFoundKeys, nfAvail);
    if (fittedNf.length === 0) {
      return null;
    }
    const baseContext = input.renderBase(fittedNf);
    const baseBytes = Buffer.byteLength(baseContext, "utf8");
    const reserve = resolveMoreFooterReserve(
      input.omitted,
      baseBytes,
      input.budget,
      input.allowCountOnly,
    );
    if (!reserve.fits) {
      return null;
    }
    return { fits: true, baseContext, baseBytes, reserve };
  };

  if (input.omitted.length > 0) {
    const keyMoreReserve = moreNewlineIfNf + minMoreKeysBytes(input.omitted);
    const withKeyMore = tryFittedNotFound(keyMoreReserve);
    if (withKeyMore !== null) {
      return withKeyMore;
    }
    if (!input.allowCountOnly) {
      return fail;
    }
    const countMoreReserve = moreNewlineIfNf + minMoreCountOnlyBytes(input.omitted);
    if (countMoreReserve < keyMoreReserve) {
      const withCountMore = tryFittedNotFound(countMoreReserve);
      if (withCountMore !== null) {
        return withCountMore;
      }
    }
    return fail;
  }

  return tryFittedNotFound(0) ?? fail;
}

function formatTextOnlyStatus(
  status: string,
  hint: string | undefined,
  maxBytes: number,
): string {
  if (!Number.isFinite(maxBytes) || maxBytes <= 0) {
    return "";
  }
  const cap = Math.floor(maxBytes);
  const statusLine = `ls_recall: ${status}`;
  if (hint !== undefined && hint.length > 0) {
    const full = `${statusLine}\n${hint}`;
    if (Buffer.byteLength(full, "utf8") <= cap) {
      return full;
    }
    if (Buffer.byteLength(statusLine, "utf8") <= cap) {
      return truncateUtf8ToBytes(full, cap);
    }
  }
  return truncateUtf8ToBytes(statusLine, cap);
}

interface EmptyContextTextResult {
  readonly fits: boolean;
  readonly text: string;
}

function resolveEmptyContextText(input: {
  readonly status: string;
  readonly hint?: string;
  readonly missNotice?: string;
  readonly notFoundKeys?: readonly string[];
  readonly textOnly: boolean;
  readonly includeNotFound: boolean;
  readonly budget: number;
}): EmptyContextTextResult {
  const cap = Number.isFinite(input.budget) ? Math.max(0, Math.floor(input.budget)) : 0;
  const requireNotFound =
    input.includeNotFound &&
    input.notFoundKeys !== undefined &&
    input.notFoundKeys.length > 0;

  if (cap <= 0) {
    return { fits: !requireNotFound, text: "" };
  }

  if (!requireNotFound) {
    const parts: string[] = [];
    let used = 0;
    const pushPart = (text: string): void => {
      if (text.length === 0) return;
      const sep = parts.length > 0 ? 1 : 0;
      const textBytes = Buffer.byteLength(text, "utf8");
      if (used + sep + textBytes <= cap) {
        parts.push(text);
        used += sep + textBytes;
      }
    };
    if (input.textOnly) {
      pushPart(formatTextOnlyStatus(input.status, input.hint, cap));
    }
    if (input.missNotice !== undefined && input.missNotice.length > 0) {
      pushPart(input.missNotice);
    }
    return {
      fits: true,
      text: parts.length > 0 ? neutralizeNoticeLines(parts.join("\n")) : "",
    };
  }

  const notFoundKeys = input.notFoundKeys!;
  let statusText = "";
  let statusBytes = 0;
  const fullNf = formatNotFoundLine(notFoundKeys);
  const fullNfBytes = Buffer.byteLength(fullNf, "utf8");
  if (input.textOnly) {
    const statusLine = `ls_recall: ${input.status}`;
    const statusLineBytes = Buffer.byteLength(statusLine, "utf8");
    if (statusLineBytes > cap) {
      return { fits: false, text: "" };
    }
    statusText = statusLine;
    statusBytes = statusLineBytes;
    if (input.hint !== undefined && input.hint.length > 0) {
      const withHint = `${statusLine}\n${input.hint}`;
      const withHintBytes = Buffer.byteLength(withHint, "utf8");
      if (withHintBytes + 1 + fullNfBytes <= cap) {
        statusText = withHint;
        statusBytes = withHintBytes;
      }
    }
  }

  const missText =
    input.missNotice !== undefined && input.missNotice.length > 0 ? input.missNotice : "";

  if (missText.length > 0) {
    const withMissAndFull = neutralizeNoticeLines(
      (statusText.length > 0 ? [statusText, missText, fullNf] : [missText, fullNf]).join("\n"),
    );
    if (Buffer.byteLength(withMissAndFull, "utf8") <= cap) {
      return { fits: true, text: withMissAndFull };
    }
  }

  const sepAfterStatus = statusBytes > 0 ? 1 : 0;
  const nfAvail = cap - statusBytes - sepAfterStatus;
  if (nfAvail <= 0) {
    return { fits: false, text: "" };
  }
  const fittedNf = fitNotFoundLine(notFoundKeys, nfAvail);
  if (fittedNf.length === 0) {
    return { fits: false, text: "" };
  }

  const baseParts: string[] = [];
  if (statusText.length > 0) {
    baseParts.push(statusText);
  }
  if (missText.length > 0) {
    const withMissAndFitted = neutralizeNoticeLines([...baseParts, missText, fittedNf].join("\n"));
    if (Buffer.byteLength(withMissAndFitted, "utf8") <= cap) {
      return { fits: true, text: withMissAndFitted };
    }
  }
  baseParts.push(fittedNf);
  const finalText = neutralizeNoticeLines(baseParts.join("\n"));
  if (Buffer.byteLength(finalText, "utf8") > cap) {
    return { fits: false, text: "" };
  }
  return { fits: true, text: finalText };
}

function buildFailureRecallResult(
  status: string,
  textOnly: boolean,
  budget: number,
): RecallPipelineResult {
  const hint = status === "no_authorized_notebook" ? NO_AUTHORIZED_NOTEBOOK_HINT : undefined;
  const emptyText = textOnly
    ? resolveEmptyContextText({
        status,
        hint,
        textOnly: true,
        includeNotFound: false,
        budget,
      }).text
    : "";
  return buildRecallResult(
    status,
    null,
    "",
    undefined,
    "",
    undefined,
    undefined,
    "",
    undefined,
    undefined,
    undefined,
    emptyText,
  );
}

function extractDeliveredRevisionIds(items: readonly ActiveRecallItem[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < items.length; i += 1) {
    const m = items[i]!.meta;
    if (m.kind === "note" && !seen.has(m.revisionId)) {
      seen.add(m.revisionId);
      out.push(m.revisionId);
    }
  }
  return out;
}

function recordRecallDeliveryReceipt(input: {
  readonly workspace: string;
  readonly deliveryId: string;
  readonly packetId: string;
  readonly snapshotRevision: number;
  readonly revisionIds: readonly string[];
  readonly omittedCount: number;
  readonly context: string;
  readonly inputDigest: string;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs: number;
}): void {
  const opened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
    observation: input.workspaceObservation,
    nowMs: input.nowMs,
  });
  if (opened.status !== "ok") {
    return;
  }
  const handle = opened.handle;
  try {
    const bodyDigest = syncCanonicalSha256({
      mode: "compose",
      context: input.context,
      revisionIds: input.revisionIds,
    });
    handle.repo.recordDeliveryReceipt({
      deliveryId: input.deliveryId,
      packetId: input.packetId,
      coords: handle.coords,
      snapshotRevision: input.snapshotRevision,
      manifest: {
        revisionIds: [...input.revisionIds],
        pendingEventIds: [],
        mode: "compose",
        omittedCount: input.omittedCount,
        inputDigest: input.inputDigest,
        bodyDigest,
      },
      observedVisibility: "assembled",
      usage: "unknown",
      createdAt: input.nowMs,
    });
  } finally {
    handle.close();
  }
}

function runMultiQueryRecallPipeline(
  input: RecallPipelineInput,
  queries: readonly RecallQueryItem[],
  nowMs: number,
  userRecallSettings: EffectiveRecallSettings,
): RecallPipelineResult {
  const compact = input.compact === true;
  const textOnly = input.textOnly === true;
  const rawBudget = clampContextBudgetBytes(input.budgetBytes);
  const baseBudget = compact ? Math.min(MCP_RECALL_MAX_BYTES, rawBudget) : rawBudget;
  const budget =
    userRecallSettings.recallBudgetBytes !== null
      ? Math.min(baseBudget, userRecallSettings.recallBudgetBytes)
      : baseBudget;
  const allowTagTable = userRecallSettings.tagTable;

  if (queries.length === 0 || queries.length > 8) {
    return buildFailureRecallResult("invalid_params", textOnly, budget);
  }

  const mergedExpandKeys: string[] = [];
  const seenExpandKeys = new Set<string>();
  const pushExpandKey = (rawKey: string): void => {
    if (!seenExpandKeys.has(rawKey)) {
      seenExpandKeys.add(rawKey);
      mergedExpandKeys.push(rawKey);
    }
  };
  if (input.expand !== undefined) pushExpandKey(input.expand);
  if (input.expandKeys !== undefined) {
    if (input.expandKeys.length > 8) {
      return buildFailureRecallResult("invalid_params", textOnly, budget);
    }
    for (const k of input.expandKeys) pushExpandKey(k);
  }
  if (mergedExpandKeys.length > 8) {
    return buildFailureRecallResult("invalid_params", textOnly, budget);
  }

  const defaultsReserve = compact ? Buffer.byteLength(COMPACT_RECALL_DEFAULTS_LINE, "utf8") + 1 : 0;
  const preSuggestedPressure = readSuggestedPressure({
    workspace: input.workspace,
    principal: input.principal,
    thresholds: input.consolidationThresholds,
    workspaceObservation: input.workspaceObservation,
    nowMs,
  });

  const hex = randomBytes(16).toString("hex");
  const prefix = input.deliveryPrefix ?? "mcp";
  const deliveryId = `dlv-${prefix}-${hex}`;

  const leadingOtherItems: ActiveRecallItem[] = [];
  const seenLeadingOther = new Set<string>();
  const mandatoryItems: ActiveRecallItem[] = [];
  const mandatoryIndexByRevId = new Map<string, number>();
  const teamItems: ActiveRecallItem[] = [];
  const seenTeamText = new Set<string>();
  const trailingOtherItems: ActiveRecallItem[] = [];
  const seenTrailingOther = new Set<string>();

  const rankedNotesByQuery: RankedOptionalNoteItem[][] = [];
  const overflowKeysByQuery: string[][] = [];
  const missedQueryNumbers: number[] = [];

  let tagCatalogue: readonly TagCatalogueEntry[] | undefined;
  let snapshotRevision = 0;
  const mergedNoteSources: Record<string, PrefetchNoteSource> = {};

  for (let qi = 0; qi < queries.length; qi += 1) {
    const q = queries[qi]!;
    const hasPrompt = q.query.trim().length > 0;
    const promptOverhead = hasPrompt ? Buffer.byteLength(q.query, "utf8") + 1 : 0;
    const compileBudget = Math.max(0, budget - defaultsReserve) + promptOverhead;
    const mergedTags = mergeQueryTags(q.query, q.tags);

    const turnExec = runHookTurnWithTextSupplement(
      {
        workspace: input.workspace,
        latest: q.query,
        tags: mergedTags,
        turnId: `${prefix}:${hex}:q${qi + 1}`,
        deliveryId: `${deliveryId}:q${qi + 1}`,
        budgetBytes: compileBudget,
        includeTagCatalogue: allowTagTable && qi === 0,
        ...(compact ? { compactRender: true } : { includeSentMeta: true }),
        principal: input.principal,
        workspaceObservation: input.workspaceObservation,
        nowMs,
      },
      input.textPrefetch !== undefined,
      input.textPrefetch,
    );
    const ht = turnExec.turn;
    if (ht.status === "capacity_exceeded" || ht.status === "mandatory_overflow") {
      return buildFailureRecallResult("context_too_large", textOnly, budget);
    }
    if (ht.status !== "ready") {
      return buildFailureRecallResult(`${ht.status}:${ht.reason ?? "unknown"}`, textOnly, budget);
    }
    if (ht.snapshotRevision !== undefined) {
      snapshotRevision = ht.snapshotRevision;
    }
    if (qi === 0) {
      tagCatalogue = ht.tagCatalogue;
    }
    if (input.textPrefetch !== undefined && turnExec.noteSources !== undefined) {
      for (const [k, v] of Object.entries(turnExec.noteSources)) {
        mergedNoteSources[k] = v;
      }
    }

    const rawSent = ht.sent ?? [];
    const hasTrailingQuery =
      hasPrompt && rawSent.length > 0 && rawSent[rawSent.length - 1] === q.query;
    const body = hasTrailingQuery ? rawSent.slice(0, -1) : [...rawSent];
    const rawMeta = ht.sentMeta ?? [];
    const bodyMeta = rawMeta.slice(0, body.length);

    const queryRanked: RankedOptionalNoteItem[] = [];
    let seenNoteOrTeamInQuery = false;

    for (let i = 0; i < body.length; i += 1) {
      const cleaned = stripBlankLines(body[i]!);
      if (cleaned.length === 0) continue;
      const meta = bodyMeta[i] ?? { kind: "other" as const };
      if (meta.kind === "note") {
        seenNoteOrTeamInQuery = true;
        if (meta.mandatory) {
          if (!mandatoryIndexByRevId.has(meta.revisionId)) {
            mandatoryIndexByRevId.set(meta.revisionId, mandatoryItems.length);
            mandatoryItems.push({ text: cleaned, meta });
          }
        } else {
          queryRanked.push({
            text: cleaned,
            meta,
            claimRef: formatHeaderClaimRef(meta.claimKey, meta.revisionId),
          });
        }
      } else if (meta.kind === "team") {
        seenNoteOrTeamInQuery = true;
        if (!seenTeamText.has(cleaned)) {
          seenTeamText.add(cleaned);
          teamItems.push({ text: cleaned, meta });
        }
      } else if (meta.kind === "other") {
        if (!seenNoteOrTeamInQuery) {
          if (!seenLeadingOther.has(cleaned)) {
            seenLeadingOther.add(cleaned);
            leadingOtherItems.push({ text: cleaned, meta });
          }
        } else if (!seenTrailingOther.has(cleaned)) {
          seenTrailingOther.add(cleaned);
          trailingOtherItems.push({ text: cleaned, meta });
        }
      }
    }

    const queryOverflow = [...(ht.omittedClaimKeys ?? [])];
    rankedNotesByQuery.push(queryRanked);
    overflowKeysByQuery.push(queryOverflow);
    if (queryRanked.length === 0 && queryOverflow.length === 0) {
      missedQueryNumbers.push(qi + 1);
    }
  }

  let expanded: ExpandedNoteResult | undefined;
  let expandedAll: ExpandedNoteResult[] | undefined;
  const explicitActive: ActiveRecallItem[] = [];
  const explicitOmittedClaimRefs: string[] = [];
  const explicitKeySet = new Set<string>(mergedExpandKeys);

  if (mergedExpandKeys.length > 0) {
    const expandTurn = runHookTurnWithTextSupplement(
      {
        workspace: input.workspace,
        latest: "",
        tags: [],
        ...(input.expand !== undefined
          ? { read: { claimKey: input.expand, level: "detail" as const } }
          : {}),
        ...(input.expandKeys !== undefined
          ? { reads: mergedExpandKeys.map((claimKey) => ({ claimKey, level: "detail" as const })) }
          : {}),
        turnId: `${prefix}:${hex}:expand`,
        deliveryId: `${deliveryId}:expand`,
        budgetBytes: Math.max(0, budget - defaultsReserve),
        includeTagCatalogue: false,
        explicitOnly: true,
        ...(compact ? { compactRender: true } : { includeSentMeta: true }),
        principal: input.principal,
        workspaceObservation: input.workspaceObservation,
        nowMs,
      },
      false,
    ).turn;

    if (expandTurn.status === "capacity_exceeded" || expandTurn.status === "mandatory_overflow") {
      return buildFailureRecallResult("context_too_large", textOnly, budget);
    }
    if (expandTurn.status !== "ready") {
      return buildFailureRecallResult(
        `${expandTurn.status}:${expandTurn.reason ?? "unknown"}`,
        textOnly,
        budget,
      );
    }
    if (expandTurn.snapshotRevision !== undefined) {
      snapshotRevision = expandTurn.snapshotRevision;
    }

    if (input.expand !== undefined) {
      if (expandTurn.readStatus === "delivered") {
        expanded = {
          claimKey: input.expand,
          revisionId: expandTurn.readRevisionId ?? null,
          status: "delivered",
        };
      } else if (expandTurn.readStatus === "limited") {
        expanded = {
          claimKey: input.expand,
          revisionId: expandTurn.readRevisionId ?? null,
          status: "limited",
        };
      } else {
        expanded = {
          claimKey: input.expand,
          revisionId: null,
          status: "not_found",
        };
      }
    }

    if (input.expandKeys !== undefined) {
      const outcomes = expandTurn.readOutcomes ?? [];
      expandedAll = mergedExpandKeys.map((claimKey, idx) => {
        const outcome = outcomes[idx];
        if (outcome && outcome.claimKey === claimKey) {
          if (outcome.status === "delivered") {
            return { claimKey, revisionId: outcome.revisionId, status: "delivered" as const };
          }
          if (outcome.status === "limited") {
            return { claimKey, revisionId: outcome.revisionId, status: "limited" as const };
          }
        }
        return { claimKey, revisionId: null, status: "not_found" as const };
      });
    }

    const expSent = expandTurn.sent ?? [];
    const expMeta = expandTurn.sentMeta ?? [];
    const seenExplicitRev = new Set<string>();
    for (let i = 0; i < expSent.length; i += 1) {
      const cleaned = stripBlankLines(expSent[i]!);
      if (cleaned.length === 0) continue;
      const meta = expMeta[i] ?? { kind: "other" as const };
      if (meta.kind !== "note") continue;
      const matchesExplicit =
        explicitKeySet.has(meta.claimKey) || explicitKeySet.has(`rev:${meta.revisionId}`);
      if (!matchesExplicit) continue;
      const mandIdx = mandatoryIndexByRevId.get(meta.revisionId);
      if (mandIdx !== undefined) {
        mandatoryItems[mandIdx] = { text: cleaned, meta };
      } else if (meta.mandatory) {
        mandatoryIndexByRevId.set(meta.revisionId, mandatoryItems.length);
        mandatoryItems.push({ text: cleaned, meta });
      } else if (!seenExplicitRev.has(meta.revisionId)) {
        seenExplicitRev.add(meta.revisionId);
        explicitActive.push({ text: cleaned, meta });
      }
    }
    for (const ref of expandTurn.omittedClaimKeys ?? []) {
      explicitOmittedClaimRefs.push(ref);
    }
  }

  const allQueriesHit = missedQueryNumbers.length === 0;
  const shouldIncludeTagTable = allowTagTable && !allQueriesHit;
  const missNotice = formatMissedQueriesLine(missedQueryNumbers);
  const notFoundKeys = collectNotFoundKeys(expanded, expandedAll);
  const includeNotFound = textOnly;
  const fullNotFoundLine =
    includeNotFound && notFoundKeys.length > 0 ? formatNotFoundLine(notFoundKeys) : "";
  const noteSources = input.textPrefetch !== undefined ? mergedNoteSources : undefined;

  const fixedLeading: ActiveRecallItem[] = [
    ...leadingOtherItems,
    ...mandatoryItems,
    ...teamItems,
  ];
  const deliveredRevIds = new Set<string>();
  for (let i = 0; i < mandatoryItems.length; i += 1) {
    const m = mandatoryItems[i]!.meta;
    if (m.kind === "note") deliveredRevIds.add(m.revisionId);
  }
  for (let i = 0; i < explicitActive.length; i += 1) {
    const m = explicitActive[i]!.meta;
    if (m.kind === "note") deliveredRevIds.add(m.revisionId);
  }

  const buildOrderedItems = (packedNotes: readonly ActiveRecallItem[]): ActiveRecallItem[] => [
    ...fixedLeading,
    ...explicitActive,
    ...packedNotes,
    ...trailingOtherItems,
  ];

  const renderBaseContext = (
    items: readonly ActiveRecallItem[],
    includeMiss: boolean,
    hasOmitted = false,
    notFoundOverride?: string,
  ): string => {
    const nfLine = notFoundOverride !== undefined ? notFoundOverride : fullNotFoundLine;
    if (items.length === 0) {
      if (hasOmitted) {
        const extra: string[] = [];
        if (includeMiss && missNotice.length > 0) extra.push(missNotice);
        if (nfLine.length > 0) extra.push(nfLine);
        return extra.length > 0 ? neutralizeNoticeLines(extra.join("\n")) : "";
      }
      return "";
    }
    const hasNoteOrTeam = items.some((it) => it.meta.kind === "note" || it.meta.kind === "team");
    const lines: string[] = [];
    if (compact && hasNoteOrTeam) {
      lines.push(COMPACT_RECALL_DEFAULTS_LINE);
    }
    for (let i = 0; i < items.length; i += 1) {
      lines.push(items[i]!.text);
    }
    if (includeMiss && missNotice.length > 0) {
      lines.push(missNotice);
    }
    if (nfLine.length > 0) {
      lines.push(nfLine);
    }
    return neutralizeNoticeLines(lines.join("\n"));
  };

  const droppedExplicitClaimRefs: string[] = [];
  const dropLastExplicit = (): boolean => {
    if (explicitActive.length === 0) return false;
    const dropped = explicitActive.pop()!;
    if (dropped.meta.kind === "note") {
      const droppedRevId = dropped.meta.revisionId;
      deliveredRevIds.delete(droppedRevId);
      if (expanded !== undefined && expanded.revisionId === droppedRevId) {
        expanded = { claimKey: expanded.claimKey, revisionId: null, status: "limited" };
      }
      if (expandedAll !== undefined) {
        expandedAll = expandedAll.map((entry) =>
          entry.revisionId === droppedRevId
            ? { claimKey: entry.claimKey, revisionId: null, status: "limited" as const }
            : entry,
        );
      }
      droppedExplicitClaimRefs.unshift(formatHeaderClaimRef(dropped.meta.claimKey, droppedRevId));
    }
    return true;
  };

  let maxRank = 0;
  for (let qi = 0; qi < rankedNotesByQuery.length; qi += 1) {
    if (rankedNotesByQuery[qi]!.length > maxRank) {
      maxRank = rankedNotesByQuery[qi]!.length;
    }
  }
  let maxOverflow = 0;
  for (let qi = 0; qi < overflowKeysByQuery.length; qi += 1) {
    if (overflowKeysByQuery[qi]!.length > maxOverflow) {
      maxOverflow = overflowKeysByQuery[qi]!.length;
    }
  }

  const collectOmittedKeysFor = (
    candidatePacked: readonly ActiveRecallItem[],
    candidateDeliveredRevIds: ReadonlySet<string>,
  ): string[] => {
    const activeClaimRefs = new Set<string>();
    const ordered = buildOrderedItems(candidatePacked);
    for (let i = 0; i < ordered.length; i += 1) {
      const m = ordered[i]!.meta;
      if (m.kind === "note") {
        activeClaimRefs.add(formatHeaderClaimRef(m.claimKey, m.revisionId));
      }
    }
    const omitted: string[] = [];
    const seen = new Set<string>();
    const pushOmitted = (ref: string): void => {
      if (!activeClaimRefs.has(ref) && !seen.has(ref)) {
        seen.add(ref);
        omitted.push(ref);
      }
    };
    for (const ref of droppedExplicitClaimRefs) {
      pushOmitted(ref);
    }
    for (const ref of explicitOmittedClaimRefs) {
      pushOmitted(ref);
    }
    for (let rank = 0; rank < maxRank; rank += 1) {
      for (let qi = 0; qi < rankedNotesByQuery.length; qi += 1) {
        const list = rankedNotesByQuery[qi]!;
        if (rank >= list.length) continue;
        const item = list[rank]!;
        if (!candidateDeliveredRevIds.has(item.meta.revisionId)) {
          pushOmitted(item.claimRef);
        }
      }
    }
    for (let idx = 0; idx < maxOverflow; idx += 1) {
      for (let qi = 0; qi < overflowKeysByQuery.length; qi += 1) {
        const list = overflowKeysByQuery[qi]!;
        if (idx < list.length) {
          pushOmitted(list[idx]!);
        }
      }
    }
    return omitted;
  };

  // Ensure fixed + explicit items (plus minimum omission footer if any matched notes remain) fit within budget.
  while (true) {
    const trialOmitted = collectOmittedKeysFor([], deliveredRevIds);
    const trialItems = buildOrderedItems([]);
    const trialRequireNotFound =
      fullNotFoundLine.length > 0 && (trialItems.length > 0 || trialOmitted.length > 0);
    const trialResolved = resolveBaseAndMoreReserve({
      renderBase: (nf) => renderBaseContext(trialItems, true, trialOmitted.length > 0, nf),
      notFoundKeys,
      fullNotFoundLine,
      requireNotFound: trialRequireNotFound,
      omitted: trialOmitted,
      budget,
      allowCountOnly: false,
      allowNotFoundShrink: false,
    });
    if (trialResolved.fits) {
      break;
    }
    if (!dropLastExplicit()) {
      const fallbackResolved = resolveBaseAndMoreReserve({
        renderBase: (nf) => renderBaseContext(trialItems, true, trialOmitted.length > 0, nf),
        notFoundKeys,
        fullNotFoundLine,
        requireNotFound: trialRequireNotFound,
        omitted: trialOmitted,
        budget,
        allowCountOnly: true,
        allowNotFoundShrink: true,
      });
      if (fallbackResolved.fits) {
        break;
      }
      return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
    }
  }

  // Round 0: guarantee each query with hits gets at least its top-1 result (deduped),
  // while accounting for the minimum omission footer whenever other matched notes remain.
  const packedNotes: ActiveRecallItem[] = [];
  const protectedTop1RevIds = new Set<string>();
  for (let qi = 0; qi < rankedNotesByQuery.length; qi += 1) {
    const list = rankedNotesByQuery[qi]!;
    if (list.length === 0) continue;
    const top = list[0]!;
    if (deliveredRevIds.has(top.meta.revisionId)) {
      protectedTop1RevIds.add(top.meta.revisionId);
      continue;
    }
    const trialPacked = [...packedNotes, top];
    const trialDelivered = new Set(deliveredRevIds);
    trialDelivered.add(top.meta.revisionId);
    const trialOmitted = collectOmittedKeysFor(trialPacked, trialDelivered);
    const trialBase = renderBaseContext(
      buildOrderedItems(trialPacked),
      true,
      trialOmitted.length > 0,
    );
    const trialBaseBytes = Buffer.byteLength(trialBase, "utf8");
    const minMore = minMoreKeysLineBytes(trialOmitted, trialBaseBytes > 0);
    if (trialBaseBytes + minMore <= budget) {
      packedNotes.push(top);
      deliveredRevIds.add(top.meta.revisionId);
      protectedTop1RevIds.add(top.meta.revisionId);
    }
  }

  // Reserve room for tag table (only when at least one query missed) and pressure before Round 1+.
  const softTagCap = shouldIncludeTagTable
    ? Math.min(MCP_RECALL_TAG_TABLE_MAX_BYTES, Math.floor(budget / 4))
    : 0;
  const preTag =
    shouldIncludeTagTable && softTagCap > 0
      ? fitTagTable(tagCatalogue, softTagCap, softTagCap)
      : { text: "", included: false, shownEntries: [] };
  const tagReserve = preTag.included ? Buffer.byteLength(preTag.text, "utf8") + 2 : 0;
  const prePressure = fitPressure(preSuggestedPressure, Math.min(PRESSURE_LINE_MAX_BYTES, budget));
  const pressureReserve = prePressure.included ? Buffer.byteLength(prePressure.text, "utf8") + 2 : 0;

  // Rounds 1..K: interleave rank 2, rank 2, ..., then rank 3, rank 3, ..., deduplicating by revisionId.
  const queryStopped: boolean[] = rankedNotesByQuery.map(() => false);
  for (let rank = 1; rank < maxRank; rank += 1) {
    for (let qi = 0; qi < rankedNotesByQuery.length; qi += 1) {
      if (queryStopped[qi]) continue;
      const list = rankedNotesByQuery[qi]!;
      if (rank >= list.length) continue;
      const candidate = list[rank]!;
      if (deliveredRevIds.has(candidate.meta.revisionId)) {
        continue;
      }
      const trialPacked = [...packedNotes, candidate];
      const trialDelivered = new Set(deliveredRevIds);
      trialDelivered.add(candidate.meta.revisionId);
      const trialOmitted = collectOmittedKeysFor(trialPacked, trialDelivered);
      const trialBase = renderBaseContext(
        buildOrderedItems(trialPacked),
        true,
        trialOmitted.length > 0,
      );
      const trialBytes = Buffer.byteLength(trialBase, "utf8");
      const minMore = minMoreKeysLineBytes(trialOmitted, trialBytes > 0);
      if (trialBytes + tagReserve + pressureReserve + minMore <= budget) {
        packedNotes.push(candidate);
        deliveredRevIds.add(candidate.meta.revisionId);
      } else {
        queryStopped[qi] = true;
      }
    }
  }

  const collectOmittedKeys = (): string[] => collectOmittedKeysFor(packedNotes, deliveredRevIds);

  interface MultiCompactPlan {
    readonly fits: boolean;
    readonly context: string;
    readonly fittedTag: FitTagTableResult;
    readonly fittedPressure: FitPressureResult;
    readonly moreResult: FitMoreKeysResult;
    readonly moreAvail: number;
  }

  const computePlan = (
    omitted: readonly string[],
    allowCountOnly: boolean,
    allowNotFoundShrink = false,
  ): MultiCompactPlan => {
    const ordered = buildOrderedItems(packedNotes);
    const resolvedBase = resolveBaseAndMoreReserve({
      renderBase: (nf) => renderBaseContext(ordered, true, omitted.length > 0, nf),
      notFoundKeys,
      fullNotFoundLine,
      requireNotFound:
        fullNotFoundLine.length > 0 && (ordered.length > 0 || omitted.length > 0),
      omitted,
      budget,
      allowCountOnly,
      allowNotFoundShrink,
    });
    if (!resolvedBase.fits) {
      return {
        fits: false,
        context: "",
        fittedTag: { text: "", included: false, shownEntries: [] },
        fittedPressure: { text: "", included: false },
        moreResult: { text: "", shownCount: 0, allShown: omitted.length === 0 },
        moreAvail: 0,
      };
    }

    const { baseContext, baseBytes, reserve } = resolvedBase;
    const reservedForMore = reserve.reservedBytes;
    const moreNewline = reserve.moreNewline;

    let fittedTag: FitTagTableResult = { text: "", included: false, shownEntries: [] };
    let tagUsed = 0;
    if (shouldIncludeTagTable) {
      const hasMatchedNotes = baseBytes > 0 || omitted.length > 0;
      const tagCap = hasMatchedNotes ? MCP_RECALL_TAG_TABLE_MAX_BYTES : TAG_CATALOGUE_MAX_BYTES;
      const tagAvail = Math.min(tagCap, Math.max(0, budget - baseBytes - 2 - reservedForMore));
      fittedTag = fitTagTable(tagCatalogue, tagAvail, tagCap);
      tagUsed = fittedTag.included ? Buffer.byteLength(fittedTag.text, "utf8") + 2 : 0;
    }

    const pressureAvail = Math.max(0, budget - baseBytes - tagUsed - 2 - reservedForMore);
    const fittedPressure = fitPressure(preSuggestedPressure, pressureAvail);
    const pressureUsed = fittedPressure.included
      ? Buffer.byteLength(fittedPressure.text, "utf8") + 2
      : 0;

    const moreAvail = Math.max(0, budget - baseBytes - tagUsed - pressureUsed - moreNewline);
    const moreResult =
      omitted.length > 0
        ? fitMoreKeysLine(omitted, moreAvail)
        : { text: "", shownCount: 0, allShown: true };

    const context =
      moreResult.text.length > 0
        ? neutralizeNoticeLines(
            baseContext.length > 0 ? `${baseContext}\n${moreResult.text}` : moreResult.text,
          )
        : baseContext;

    return {
      fits: true,
      context,
      fittedTag,
      fittedPressure,
      moreResult,
      moreAvail,
    };
  };

  const popLastNonTop1Packed = (): boolean => {
    for (let i = packedNotes.length - 1; i >= 0; i -= 1) {
      const item = packedNotes[i]!;
      if (item.meta.kind === "note" && !protectedTop1RevIds.has(item.meta.revisionId)) {
        packedNotes.splice(i, 1);
        deliveredRevIds.delete(item.meta.revisionId);
        return true;
      }
    }
    return false;
  };

  const popLastPacked = (): boolean => {
    if (packedNotes.length === 0) return false;
    const item = packedNotes.pop()!;
    if (item.meta.kind === "note") {
      deliveredRevIds.delete(item.meta.revisionId);
    }
    return true;
  };

  const ensurePlanFits = (): { omittedKeys: string[]; plan: MultiCompactPlan } | null => {
    let curOmitted = collectOmittedKeys();
    let curPlan = computePlan(curOmitted, false);
    while (!curPlan.fits || (curOmitted.length > 0 && curPlan.moreResult.shownCount === 0)) {
      if (!popLastNonTop1Packed() && !popLastPacked() && !dropLastExplicit()) {
        curPlan = computePlan(curOmitted, true, true);
        if (!curPlan.fits || (curOmitted.length > 0 && curPlan.moreResult.text.length === 0)) {
          return null;
        }
        return { omittedKeys: curOmitted, plan: curPlan };
      }
      curOmitted = collectOmittedKeys();
      curPlan = computePlan(curOmitted, false);
    }
    return { omittedKeys: curOmitted, plan: curPlan };
  };

  let resolved = ensurePlanFits();
  if (resolved === null) {
    return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
  }
  let { omittedKeys, plan } = resolved;

  // Reserve enough room for the omitted-keys footer without evicting any query's top-1 result
  // once at least one omitted key is already listed.
  while (
    omittedKeys.length > 0 &&
    !plan.moreResult.allShown &&
    plan.moreResult.shownCount > 0 &&
    plan.moreAvail < MCP_RECALL_MORE_KEYS_RESERVE_BYTES
  ) {
    if (!popLastNonTop1Packed()) break;
    omittedKeys = collectOmittedKeys();
    plan = computePlan(omittedKeys, false);
  }

  // Final hard guard: never succeed if any omitted key cannot be accounted for within budget.
  if (
    !plan.fits ||
    (omittedKeys.length > 0 &&
      plan.moreResult.shownCount === 0 &&
      (packedNotes.length > 0 || explicitActive.length > 0)) ||
    (omittedKeys.length > 0 && plan.moreResult.text.length === 0)
  ) {
    resolved = ensurePlanFits();
    if (resolved === null) {
      return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
    }
    omittedKeys = resolved.omittedKeys;
    plan = resolved.plan;
  }

  const finalItems = buildOrderedItems(packedNotes);
  const hasDeliveredContent = finalItems.length > 0 || omittedKeys.length > 0;
  if (hasDeliveredContent && plan.context.length > 0) {
    recordRecallDeliveryReceipt({
      workspace: input.workspace,
      deliveryId,
      packetId: `pkt-${prefix}-${hex}`,
      snapshotRevision,
      revisionIds: extractDeliveredRevisionIds(finalItems),
      omittedCount: omittedKeys.length,
      context: plan.context,
      inputDigest: syncCanonicalSha256({
        queries,
        expand: input.expand ?? null,
        expandKeys: input.expandKeys ?? null,
        budget,
      }),
      workspaceObservation: input.workspaceObservation,
      nowMs,
    });
    return buildRecallResult(
      "injected",
      deliveryId,
      plan.context,
      plan.fittedTag.included ? plan.fittedTag.shownEntries : undefined,
      plan.fittedTag.text,
      expanded,
      plan.fittedPressure.included ? plan.fittedPressure.pressure : undefined,
      plan.fittedPressure.text,
      noteSources,
      expandedAll,
      missedQueryNumbers,
    );
  }

  // No notes/items were injected (all queries missed and no mandatory/team/checkpoint/explicit items).
  const emptyContext = resolveEmptyContextText({
    status: "no_context",
    missNotice,
    notFoundKeys,
    textOnly,
    includeNotFound,
    budget,
  });
  if (!emptyContext.fits) {
    return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
  }
  const emptyContextText = emptyContext.text;
  const emptyBytes = Buffer.byteLength(emptyContextText, "utf8");
  const fittedTag = shouldIncludeTagTable
    ? fitTagTable(tagCatalogue, Math.max(0, budget - emptyBytes - 2), TAG_CATALOGUE_MAX_BYTES)
    : { text: "", included: false, shownEntries: [] };
  const tagUsed = fittedTag.included ? Buffer.byteLength(fittedTag.text, "utf8") + 2 : 0;
  const fittedPressure = fitPressure(
    preSuggestedPressure,
    Math.max(0, budget - emptyBytes - tagUsed - 2),
  );

  return buildRecallResult(
    "no_context",
    null,
    "",
    fittedTag.included ? fittedTag.shownEntries : undefined,
    fittedTag.text,
    expanded,
    fittedPressure.included ? fittedPressure.pressure : undefined,
    fittedPressure.text,
    noteSources,
    expandedAll,
    missedQueryNumbers,
    emptyContextText,
  );
}

function runExpandOnlyRecallPipeline(
  input: RecallPipelineInput,
  nowMs: number,
  userRecallSettings: EffectiveRecallSettings,
): RecallPipelineResult {
  const compact = input.compact === true;
  const textOnly = input.textOnly === true;
  const rawBudget = clampContextBudgetBytes(input.budgetBytes);
  const baseBudget = compact ? Math.min(MCP_RECALL_MAX_BYTES, rawBudget) : rawBudget;
  const budget =
    userRecallSettings.recallBudgetBytes !== null
      ? Math.min(baseBudget, userRecallSettings.recallBudgetBytes)
      : baseBudget;

  const mergedExpandKeys: string[] = [];
  const seenExpandKeys = new Set<string>();
  const pushExpandKey = (rawKey: string): void => {
    if (!seenExpandKeys.has(rawKey)) {
      seenExpandKeys.add(rawKey);
      mergedExpandKeys.push(rawKey);
    }
  };
  if (input.expand !== undefined) pushExpandKey(input.expand);
  if (input.expandKeys !== undefined) {
    if (input.expandKeys.length > 8) {
      return buildFailureRecallResult("invalid_params", textOnly, budget);
    }
    for (const k of input.expandKeys) pushExpandKey(k);
  }
  if (mergedExpandKeys.length === 0 || mergedExpandKeys.length > 8) {
    return buildFailureRecallResult("invalid_params", textOnly, budget);
  }

  const defaultsReserve = compact ? Buffer.byteLength(COMPACT_RECALL_DEFAULTS_LINE, "utf8") + 1 : 0;
  const preSuggestedPressure = readSuggestedPressure({
    workspace: input.workspace,
    principal: input.principal,
    thresholds: input.consolidationThresholds,
    workspaceObservation: input.workspaceObservation,
    nowMs,
  });
  const compileBudget = Math.max(0, budget - defaultsReserve);
  const hex = randomBytes(16).toString("hex");
  const prefix = input.deliveryPrefix ?? "mcp";
  const deliveryId = `dlv-${prefix}-${hex}`;

  const ht = runHookTurnWithTextSupplement(
    {
      workspace: input.workspace,
      latest: "",
      tags: [],
      ...(input.expand !== undefined
        ? { read: { claimKey: input.expand, level: "detail" as const } }
        : {}),
      ...(input.expandKeys !== undefined
        ? { reads: mergedExpandKeys.map((claimKey) => ({ claimKey, level: "detail" as const })) }
        : {}),
      turnId: `${prefix}:${hex}:expand`,
      deliveryId: `${deliveryId}:expand`,
      budgetBytes: compileBudget,
      includeTagCatalogue: false,
      explicitOnly: true,
      ...(compact ? { compactRender: true } : { includeSentMeta: true }),
      principal: input.principal,
      workspaceObservation: input.workspaceObservation,
      nowMs,
    },
    false,
  ).turn;

  if (ht.status === "capacity_exceeded" || ht.status === "mandatory_overflow") {
    return buildFailureRecallResult("context_too_large", textOnly, budget);
  }
  if (ht.status !== "ready") {
    return buildFailureRecallResult(`${ht.status}:${ht.reason ?? "unknown"}`, textOnly, budget);
  }

  let expanded: ExpandedNoteResult | undefined;
  if (input.expand !== undefined) {
    if (ht.readStatus === "delivered") {
      expanded = {
        claimKey: input.expand,
        revisionId: ht.readRevisionId ?? null,
        status: "delivered",
      };
    } else if (ht.readStatus === "limited") {
      expanded = {
        claimKey: input.expand,
        revisionId: ht.readRevisionId ?? null,
        status: "limited",
      };
    } else {
      expanded = {
        claimKey: input.expand,
        revisionId: null,
        status: "not_found",
      };
    }
  }

  let expandedAll: ExpandedNoteResult[] | undefined;
  if (input.expandKeys !== undefined) {
    const outcomes = ht.readOutcomes ?? [];
    expandedAll = mergedExpandKeys.map((claimKey, idx) => {
      const outcome = outcomes[idx];
      if (outcome && outcome.claimKey === claimKey) {
        if (outcome.status === "delivered") {
          return { claimKey, revisionId: outcome.revisionId, status: "delivered" as const };
        }
        if (outcome.status === "limited") {
          return { claimKey, revisionId: outcome.revisionId, status: "limited" as const };
        }
      }
      return { claimKey, revisionId: null, status: "not_found" as const };
    });
  }

  const notFoundKeys = collectNotFoundKeys(expanded, expandedAll);
  const fullNotFoundLine = notFoundKeys.length > 0 ? formatNotFoundLine(notFoundKeys) : "";

  const explicitKeySet = new Set<string>(mergedExpandKeys);
  const rawSent = ht.sent ?? [];
  const rawMeta = ht.sentMeta ?? [];
  const activeItems: ActiveRecallItem[] = [];
  const activeClaimRefs = new Set<string>();
  const activeRevIds = new Set<string>();
  for (let i = 0; i < rawSent.length; i += 1) {
    const cleaned = stripBlankLines(rawSent[i]!);
    if (cleaned.length === 0) continue;
    const meta = rawMeta[i] ?? { kind: "other" as const };
    if (meta.kind === "note") {
      const isRequested =
        meta.mandatory ||
        explicitKeySet.has(meta.claimKey) ||
        explicitKeySet.has(`rev:${meta.revisionId}`);
      if (!isRequested) continue;
      activeClaimRefs.add(formatHeaderClaimRef(meta.claimKey, meta.revisionId));
      activeRevIds.add(meta.revisionId);
    }
    activeItems.push({ text: cleaned, meta });
  }
  if (expanded !== undefined && expanded.status === "delivered" && expanded.revisionId !== null && !activeRevIds.has(expanded.revisionId)) {
    expanded = { claimKey: expanded.claimKey, revisionId: null, status: "limited" };
  }
  if (expandedAll !== undefined) {
    expandedAll = expandedAll.map((entry) =>
      entry.status === "delivered" && entry.revisionId !== null && !activeRevIds.has(entry.revisionId)
        ? { claimKey: entry.claimKey, revisionId: null, status: "limited" as const }
        : entry,
    );
  }

  const omittedKeys: string[] = [];
  const seenOmitted = new Set<string>();
  for (const key of ht.omittedClaimKeys ?? []) {
    if (!activeClaimRefs.has(key) && !seenOmitted.has(key)) {
      seenOmitted.add(key);
      omittedKeys.push(key);
    }
  }

  const renderBaseContext = (
    items: readonly ActiveRecallItem[],
    hasOmitted: boolean,
    notFoundOverride?: string,
  ): string => {
    const nfLine = notFoundOverride !== undefined ? notFoundOverride : fullNotFoundLine;
    if (items.length === 0) {
      if (hasOmitted && nfLine.length > 0) {
        return neutralizeNoticeLines(nfLine);
      }
      return "";
    }
    const hasNote = items.some((it) => it.meta.kind === "note" || it.meta.kind === "team");
    const lines: string[] = [];
    if (compact && hasNote) {
      lines.push(COMPACT_RECALL_DEFAULTS_LINE);
    }
    for (let i = 0; i < items.length; i += 1) {
      lines.push(items[i]!.text);
    }
    if (nfLine.length > 0) {
      lines.push(nfLine);
    }
    return neutralizeNoticeLines(lines.join("\n"));
  };

  interface ExpandPlan {
    readonly fits: boolean;
    readonly context: string;
    readonly fittedPressure: FitPressureResult;
    readonly moreResult: FitMoreKeysResult;
    readonly moreAvail: number;
  }

  const computePlan = (
    items: readonly ActiveRecallItem[],
    omitted: readonly string[],
    allowCountOnly: boolean,
    allowNotFoundShrink = false,
  ): ExpandPlan => {
    const resolvedBase = resolveBaseAndMoreReserve({
      renderBase: (nf) => renderBaseContext(items, omitted.length > 0, nf),
      notFoundKeys,
      fullNotFoundLine,
      requireNotFound:
        fullNotFoundLine.length > 0 && (items.length > 0 || omitted.length > 0),
      omitted,
      budget,
      allowCountOnly,
      allowNotFoundShrink,
    });
    if (!resolvedBase.fits) {
      return {
        fits: false,
        context: "",
        fittedPressure: { text: "", included: false },
        moreResult: { text: "", shownCount: 0, allShown: omitted.length === 0 },
        moreAvail: 0,
      };
    }
    const { baseContext, baseBytes, reserve } = resolvedBase;
    const reservedForMore = reserve.reservedBytes;
    const moreNewline = reserve.moreNewline;
    const pressureAvail = Math.max(0, budget - baseBytes - 2 - reservedForMore);
    const fittedPressure = fitPressure(preSuggestedPressure, pressureAvail);
    const pressureUsed = fittedPressure.included
      ? Buffer.byteLength(fittedPressure.text, "utf8") + 2
      : 0;
    const moreAvail = Math.max(0, budget - baseBytes - pressureUsed - moreNewline);
    const moreResult =
      omitted.length > 0
        ? fitMoreKeysLine(omitted, moreAvail)
        : { text: "", shownCount: 0, allShown: true };
    const context =
      moreResult.text.length > 0
        ? neutralizeNoticeLines(
            baseContext.length > 0 ? `${baseContext}\n${moreResult.text}` : moreResult.text,
          )
        : baseContext;
    return {
      fits: true,
      context,
      fittedPressure,
      moreResult,
      moreAvail,
    };
  };

  const popLastNonMandatory = (): boolean => {
    for (let i = activeItems.length - 1; i >= 0; i -= 1) {
      const item = activeItems[i]!;
      if (item.meta.kind === "note" && !item.meta.mandatory) {
        activeItems.splice(i, 1);
        const droppedRevId = item.meta.revisionId;
        if (expanded !== undefined && expanded.revisionId === droppedRevId) {
          expanded = { claimKey: expanded.claimKey, revisionId: null, status: "limited" };
        }
        if (expandedAll !== undefined) {
          expandedAll = expandedAll.map((entry) =>
            entry.revisionId === droppedRevId
              ? { claimKey: entry.claimKey, revisionId: null, status: "limited" as const }
              : entry,
          );
        }
        const ref = formatHeaderClaimRef(item.meta.claimKey, droppedRevId);
        const stillActive = activeItems.some(
          (it) =>
            it.meta.kind === "note" &&
            formatHeaderClaimRef(it.meta.claimKey, it.meta.revisionId) === ref,
        );
        if (!stillActive && !seenOmitted.has(ref)) {
          seenOmitted.add(ref);
          omittedKeys.unshift(ref);
        }
        return true;
      }
    }
    return false;
  };

  const ensurePlanFits = (): ExpandPlan | null => {
    let curPlan = computePlan(activeItems, omittedKeys, false);
    while (!curPlan.fits || (omittedKeys.length > 0 && curPlan.moreResult.shownCount === 0)) {
      if (!popLastNonMandatory()) {
        curPlan = computePlan(activeItems, omittedKeys, true, true);
        if (!curPlan.fits || (omittedKeys.length > 0 && curPlan.moreResult.text.length === 0)) {
          return null;
        }
        return curPlan;
      }
      curPlan = computePlan(activeItems, omittedKeys, false);
    }
    return curPlan;
  };

  let plan = ensurePlanFits();
  if (plan === null) {
    return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
  }

  while (
    omittedKeys.length > 0 &&
    !plan.moreResult.allShown &&
    plan.moreResult.shownCount > 0 &&
    plan.moreAvail < MCP_RECALL_MORE_KEYS_RESERVE_BYTES
  ) {
    const removableCount = activeItems.filter(
      (it) => it.meta.kind === "note" && !it.meta.mandatory,
    ).length;
    if (removableCount <= 1) break;
    if (!popLastNonMandatory()) break;
    plan = computePlan(activeItems, omittedKeys, false);
  }

  if (
    !plan.fits ||
    (omittedKeys.length > 0 &&
      plan.moreResult.shownCount === 0 &&
      activeItems.some((it) => it.meta.kind === "note" && !it.meta.mandatory)) ||
    (omittedKeys.length > 0 && plan.moreResult.text.length === 0)
  ) {
    plan = ensurePlanFits();
    if (plan === null) {
      return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
    }
  }

  const hasDeliveredContent = activeItems.length > 0 || omittedKeys.length > 0;
  if (hasDeliveredContent && plan.context.length > 0) {
    recordRecallDeliveryReceipt({
      workspace: input.workspace,
      deliveryId,
      packetId: ht.packetId && ht.packetId.length > 0 ? ht.packetId : `pkt-${prefix}-${hex}`,
      snapshotRevision: ht.snapshotRevision ?? 0,
      revisionIds: extractDeliveredRevisionIds(activeItems),
      omittedCount: omittedKeys.length,
      context: plan.context,
      inputDigest: syncCanonicalSha256({
        expand: input.expand ?? null,
        expandKeys: input.expandKeys ?? null,
        budget,
      }),
      workspaceObservation: input.workspaceObservation,
      nowMs,
    });
    return buildRecallResult(
      "injected",
      deliveryId,
      plan.context,
      undefined,
      "",
      expanded,
      plan.fittedPressure.included ? plan.fittedPressure.pressure : undefined,
      plan.fittedPressure.text,
      undefined,
      expandedAll,
    );
  }

  const emptyContext = resolveEmptyContextText({
    status: "no_context",
    notFoundKeys,
    textOnly,
    includeNotFound: true,
    budget,
  });
  if (!emptyContext.fits) {
    return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
  }
  const emptyContextText = emptyContext.text;
  const emptyBytes = Buffer.byteLength(emptyContextText, "utf8");
  const fittedPressure = fitPressure(
    preSuggestedPressure,
    Math.max(0, budget - emptyBytes - 2),
  );
  return buildRecallResult(
    "no_context",
    null,
    "",
    undefined,
    "",
    expanded,
    fittedPressure.included ? fittedPressure.pressure : undefined,
    fittedPressure.text,
    undefined,
    expandedAll,
    undefined,
    emptyContextText,
  );
}

export function runRecallPipeline(input: RecallPipelineInput): RecallPipelineResult {
  const nowMs = input.nowMs ?? Date.now();
  const compact = input.compact === true;
  const textOnly = input.textOnly === true;
  const userRecallSettings = readRecallSettingsForWorkspace(
    currentLearningStorageConfig().root,
    input.workspace,
  );
  const rawBudget = clampContextBudgetBytes(input.budgetBytes);
  const baseBudget = compact ? Math.min(MCP_RECALL_MAX_BYTES, rawBudget) : rawBudget;
  const budget =
    userRecallSettings.recallBudgetBytes !== null
      ? Math.min(baseBudget, userRecallSettings.recallBudgetBytes)
      : baseBudget;
  const allowTagTable = userRecallSettings.tagTable;

  const gate = readOnlyGate({
    workspace: input.workspace,
    principal: input.principal,
    workspaceObservation: input.workspaceObservation,
    nowMs,
  });
  if (gate !== null) {
    return buildFailureRecallResult(gate, textOnly, budget);
  }

  if (input.queries !== undefined) {
    return runMultiQueryRecallPipeline(input, input.queries, nowMs, userRecallSettings);
  }

  if (input.query === undefined) {
    if (input.expand !== undefined || (input.expandKeys !== undefined && input.expandKeys.length > 0)) {
      return runExpandOnlyRecallPipeline(input, nowMs, userRecallSettings);
    }
    return buildFailureRecallResult("invalid_params", textOnly, budget);
  }

  const query = input.query;
  const hasPrompt = query.trim().length > 0;
  const promptOverhead = hasPrompt ? Buffer.byteLength(query, "utf8") + 1 : 0;
  const defaultsReserve = compact ? Buffer.byteLength(COMPACT_RECALL_DEFAULTS_LINE, "utf8") + 1 : 0;
  const preSuggestedPressure = compact
    ? readSuggestedPressure({
        workspace: input.workspace,
        principal: input.principal,
        thresholds: input.consolidationThresholds,
        workspaceObservation: input.workspaceObservation,
        nowMs,
      })
    : null;
  const preFittedPressure = compact
    ? fitPressure(preSuggestedPressure, Math.min(PRESSURE_LINE_MAX_BYTES, budget))
    : { text: "", included: false };
  const pressureReserve = preFittedPressure.included
    ? Buffer.byteLength(preFittedPressure.text, "utf8") + 2
    : 0;
  const compileBudget = compact
    ? Math.max(0, budget - defaultsReserve) + promptOverhead
    : budget + promptOverhead;
  const softOptionalBudgetBytes = compact
    ? Math.max(0, budget - defaultsReserve - pressureReserve)
    : undefined;
  const softTagTableMaxBytes =
    compact && allowTagTable
      ? Math.min(MCP_RECALL_TAG_TABLE_MAX_BYTES, Math.floor(budget / 4))
      : undefined;
  const hex = randomBytes(16).toString("hex");
  const prefix = input.deliveryPrefix ?? "mcp";
  const deliveryId = `dlv-${prefix}-${hex}`;

  const mergedTags: string[] = [];
  const seenTags = new Set<string>();
  const pushNormTag = (raw: string): void => {
    const norm = normalizeTag(raw);
    if (norm !== null && !seenTags.has(norm)) {
      seenTags.add(norm);
      mergedTags.push(norm);
    }
  };
  for (const t of recallTagsForPrompt(query)) pushNormTag(t);
  for (const t of input.tags ?? []) pushNormTag(t);

  const mergedExpandKeys: string[] = [];
  const seenExpandKeys = new Set<string>();
  const pushExpandKey = (rawKey: string): void => {
    if (!seenExpandKeys.has(rawKey)) {
      seenExpandKeys.add(rawKey);
      mergedExpandKeys.push(rawKey);
    }
  };
  if (input.expand !== undefined) pushExpandKey(input.expand);
  if (input.expandKeys !== undefined) {
    if (input.expandKeys.length > 8) {
      return buildFailureRecallResult("invalid_params", textOnly, budget);
    }
    for (const k of input.expandKeys) pushExpandKey(k);
  }
  if (mergedExpandKeys.length > 8) {
    return buildFailureRecallResult("invalid_params", textOnly, budget);
  }

  const turnExec = runHookTurnWithTextSupplement(
    {
      workspace: input.workspace,
      latest: query,
      tags: mergedTags,
      ...(input.expand !== undefined
        ? { read: { claimKey: input.expand, level: "detail" as const } }
        : {}),
      ...(input.expandKeys !== undefined
        ? { reads: mergedExpandKeys.map((claimKey) => ({ claimKey, level: "detail" as const })) }
        : {}),
      turnId: `${prefix}:${hex}`,
      deliveryId: compact ? `${deliveryId}:q1` : deliveryId,
      budgetBytes: compileBudget,
      ...(softOptionalBudgetBytes !== undefined ? { softOptionalBudgetBytes } : {}),
      ...(softTagTableMaxBytes !== undefined ? { softTagTableMaxBytes } : {}),
      includeTagCatalogue: allowTagTable,
      ...(compact ? { compactRender: true } : {}),
      principal: input.principal,
      workspaceObservation: input.workspaceObservation,
      nowMs,
    },
    input.textPrefetch !== undefined,
    input.textPrefetch,
  );
  const ht = turnExec.turn;
  const noteSources = input.textPrefetch !== undefined ? turnExec.noteSources : undefined;

  if (ht.status === "capacity_exceeded" || ht.status === "mandatory_overflow") {
    return buildFailureRecallResult("context_too_large", textOnly, budget);
  }
  if (ht.status !== "ready") {
    return buildFailureRecallResult(`${ht.status}:${ht.reason ?? "unknown"}`, textOnly, budget);
  }

  const rawSent = ht.sent ?? [];
  const hasTrailingQuery =
    hasPrompt && rawSent.length > 0 && rawSent[rawSent.length - 1] === query;
  const body = hasTrailingQuery ? rawSent.slice(0, -1) : [...rawSent];

  let expanded: ExpandedNoteResult | undefined;
  if (input.expand !== undefined) {
    if (ht.readStatus === "delivered") {
      expanded = {
        claimKey: input.expand,
        revisionId: ht.readRevisionId ?? null,
        status: "delivered",
      };
    } else if (ht.readStatus === "limited") {
      expanded = {
        claimKey: input.expand,
        revisionId: ht.readRevisionId ?? null,
        status: "limited",
      };
    } else {
      expanded = {
        claimKey: input.expand,
        revisionId: null,
        status: "not_found",
      };
    }
  }

  let expandedAll: ExpandedNoteResult[] | undefined;
  if (input.expandKeys !== undefined) {
    const outcomes = ht.readOutcomes ?? [];
    expandedAll = mergedExpandKeys.map((claimKey, idx) => {
      const outcome = outcomes[idx];
      if (outcome && outcome.claimKey === claimKey) {
        if (outcome.status === "delivered") {
          return { claimKey, revisionId: outcome.revisionId, status: "delivered" as const };
        }
        if (outcome.status === "limited") {
          return { claimKey, revisionId: outcome.revisionId, status: "limited" as const };
        }
      }
      return { claimKey, revisionId: null, status: "not_found" as const };
    });
  }

  const notFoundKeys = collectNotFoundKeys(expanded, expandedAll);
  const includeNotFound = textOnly;
  const fullNotFoundLine =
    includeNotFound && notFoundKeys.length > 0 ? formatNotFoundLine(notFoundKeys) : "";

  if (compact) {
    const rawMeta = ht.sentMeta ?? [];
    const bodyMeta = hasTrailingQuery ? rawMeta.slice(0, body.length) : rawMeta.slice(0, body.length);
    const activeItems: ActiveRecallItem[] = [];
    const activeClaimRefs = new Set<string>();
    const activeRevIds = new Set<string>();
    for (let i = 0; i < body.length; i += 1) {
      const cleaned = stripBlankLines(body[i]!);
      if (cleaned.length === 0) continue;
      const meta = bodyMeta[i] ?? { kind: "other" as const };
      activeItems.push({ text: cleaned, meta });
      if (meta.kind === "note") {
        activeClaimRefs.add(formatHeaderClaimRef(meta.claimKey, meta.revisionId));
        activeRevIds.add(meta.revisionId);
      }
    }
    if (expanded !== undefined && expanded.status === "delivered" && expanded.revisionId !== null && !activeRevIds.has(expanded.revisionId)) {
      expanded = { claimKey: expanded.claimKey, revisionId: null, status: "limited" };
    }
    if (expandedAll !== undefined) {
      expandedAll = expandedAll.map((entry) =>
        entry.status === "delivered" && entry.revisionId !== null && !activeRevIds.has(entry.revisionId)
          ? { claimKey: entry.claimKey, revisionId: null, status: "limited" as const }
          : entry,
      );
    }

    const explicitKeySet = new Set<string>(mergedExpandKeys);
    const omittedKeys: string[] = [];
    const seenOmitted = new Set<string>();
    for (const key of ht.omittedClaimKeys ?? []) {
      if (!activeClaimRefs.has(key) && !seenOmitted.has(key)) {
        seenOmitted.add(key);
        omittedKeys.push(key);
      }
    }

    const isRemovableOptional = (
      item: { readonly meta: StructuredPacketEntry["meta"] },
      allowExplicit: boolean,
    ): boolean => {
      if (item.meta.kind !== "note" || item.meta.mandatory) return false;
      if (allowExplicit) return true;
      return (
        !explicitKeySet.has(item.meta.claimKey) &&
        !explicitKeySet.has(`rev:${item.meta.revisionId}`)
      );
    };

    const renderBaseContext = (
      items: readonly ActiveRecallItem[],
      hasOmitted: boolean,
      notFoundOverride?: string,
    ): string => {
      const nfLine = notFoundOverride !== undefined ? notFoundOverride : fullNotFoundLine;
      if (items.length === 0) {
        if (hasOmitted && nfLine.length > 0) {
          return neutralizeNoticeLines(nfLine);
        }
        return "";
      }
      const hasNote = items.some((it) => it.meta.kind === "note" || it.meta.kind === "team");
      const lines: string[] = [];
      if (hasNote) {
        lines.push(COMPACT_RECALL_DEFAULTS_LINE);
      }
      for (let i = 0; i < items.length; i += 1) {
        lines.push(items[i]!.text);
      }
      if (nfLine.length > 0) {
        lines.push(nfLine);
      }
      return neutralizeNoticeLines(lines.join("\n"));
    };

    interface CompactPlan {
      readonly fits: boolean;
      readonly context: string;
      readonly fittedTag: FitTagTableResult;
      readonly fittedPressure: FitPressureResult;
      readonly moreResult: FitMoreKeysResult;
      readonly moreAvail: number;
    }

    const computePlan = (
      items: readonly ActiveRecallItem[],
      omitted: readonly string[],
      allowCountOnly: boolean,
      allowNotFoundShrink = false,
    ): CompactPlan => {
      const resolvedBase = resolveBaseAndMoreReserve({
        renderBase: (nf) => renderBaseContext(items, omitted.length > 0, nf),
        notFoundKeys,
        fullNotFoundLine,
        requireNotFound:
          fullNotFoundLine.length > 0 && (items.length > 0 || omitted.length > 0),
        omitted,
        budget,
        allowCountOnly,
        allowNotFoundShrink,
      });
      if (!resolvedBase.fits) {
        return {
          fits: false,
          context: "",
          fittedTag: { text: "", included: false, shownEntries: [] },
          fittedPressure: { text: "", included: false },
          moreResult: { text: "", shownCount: 0, allShown: omitted.length === 0 },
          moreAvail: 0,
        };
      }
      const { baseContext, baseBytes, reserve } = resolvedBase;
      const reservedForMore = reserve.reservedBytes;
      const moreNewline = reserve.moreNewline;

      const hasMatchedNotes = baseBytes > 0 || omitted.length > 0;
      const tagCap = hasMatchedNotes ? MCP_RECALL_TAG_TABLE_MAX_BYTES : TAG_CATALOGUE_MAX_BYTES;
      const tagSepBefore = 2;
      const tagAvail = Math.min(
        tagCap,
        Math.max(0, budget - baseBytes - tagSepBefore - reservedForMore),
      );
      const fittedTag = allowTagTable
        ? fitTagTable(ht.tagCatalogue, tagAvail, tagCap)
        : { text: "", included: false, shownEntries: [] };
      const tagUsed = fittedTag.included
        ? Buffer.byteLength(fittedTag.text, "utf8") + tagSepBefore
        : 0;

      const pressureSepBefore = 2;
      const pressureAvail = Math.max(
        0,
        budget - baseBytes - tagUsed - pressureSepBefore - reservedForMore,
      );
      const fittedPressure = fitPressure(preSuggestedPressure, pressureAvail);
      const pressureUsed = fittedPressure.included
        ? Buffer.byteLength(fittedPressure.text, "utf8") + pressureSepBefore
        : 0;

      const moreAvail = Math.max(0, budget - baseBytes - tagUsed - pressureUsed - moreNewline);
      const moreResult =
        omitted.length > 0
          ? fitMoreKeysLine(omitted, moreAvail)
          : { text: "", shownCount: 0, allShown: true };

      const context =
        moreResult.text.length > 0
          ? neutralizeNoticeLines(
              baseContext.length > 0 ? `${baseContext}\n${moreResult.text}` : moreResult.text,
            )
          : baseContext;

      return {
        fits: true,
        context,
        fittedTag,
        fittedPressure,
        moreResult,
        moreAvail,
      };
    };

    const popLastOptional = (allowExplicit: boolean): boolean => {
      for (let i = activeItems.length - 1; i >= 0; i -= 1) {
        const item = activeItems[i]!;
        if (isRemovableOptional(item, allowExplicit) && item.meta.kind === "note") {
          activeItems.splice(i, 1);
          const droppedRevId = item.meta.revisionId;
          if (expanded !== undefined && expanded.revisionId === droppedRevId) {
            expanded = { claimKey: expanded.claimKey, revisionId: null, status: "limited" };
          }
          if (expandedAll !== undefined) {
            expandedAll = expandedAll.map((entry) =>
              entry.revisionId === droppedRevId
                ? { claimKey: entry.claimKey, revisionId: null, status: "limited" as const }
                : entry,
            );
          }
          const ref = formatHeaderClaimRef(item.meta.claimKey, droppedRevId);
          const stillActive = activeItems.some(
            (it) =>
              it.meta.kind === "note" &&
              formatHeaderClaimRef(it.meta.claimKey, it.meta.revisionId) === ref,
          );
          if (!stillActive && !seenOmitted.has(ref)) {
            seenOmitted.add(ref);
            omittedKeys.unshift(ref);
          }
          return true;
        }
      }
      return false;
    };

    const ensurePlanFits = (): CompactPlan | null => {
      let curPlan = computePlan(activeItems, omittedKeys, false);
      while (!curPlan.fits || (omittedKeys.length > 0 && curPlan.moreResult.shownCount === 0)) {
        if (!popLastOptional(false) && !popLastOptional(true)) {
          curPlan = computePlan(activeItems, omittedKeys, true, true);
          if (!curPlan.fits || (omittedKeys.length > 0 && curPlan.moreResult.text.length === 0)) {
            return null;
          }
          return curPlan;
        }
        curPlan = computePlan(activeItems, omittedKeys, false);
      }
      return curPlan;
    };

    let plan = ensurePlanFits();
    if (plan === null) {
      return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
    }

    // Reserve enough room for a useful more-keys footer when matched notes were omitted.
    while (
      omittedKeys.length > 0 &&
      !plan.moreResult.allShown &&
      plan.moreResult.shownCount > 0 &&
      plan.moreAvail < MCP_RECALL_MORE_KEYS_RESERVE_BYTES
    ) {
      const removableCount = activeItems.filter((it) => isRemovableOptional(it, false)).length;
      if (removableCount === 0) break;
      if (removableCount === 1 && plan.moreResult.shownCount > 0) break;
      if (!popLastOptional(false)) break;
      plan = computePlan(activeItems, omittedKeys, false);
    }

    // Final hard guard: never succeed if any omitted key cannot be accounted for within budget.
    if (
      !plan.fits ||
      (omittedKeys.length > 0 &&
        plan.moreResult.shownCount === 0 &&
        activeItems.some((it) => isRemovableOptional(it, true))) ||
      (omittedKeys.length > 0 && plan.moreResult.text.length === 0)
    ) {
      plan = ensurePlanFits();
      if (plan === null) {
        return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
      }
    }

    const hasDeliveredContent = activeItems.length > 0 || omittedKeys.length > 0;
    if (hasDeliveredContent && plan.context.length > 0) {
      recordRecallDeliveryReceipt({
        workspace: input.workspace,
        deliveryId,
        packetId: ht.packetId && ht.packetId.length > 0 ? ht.packetId : `pkt-${prefix}-${hex}`,
        snapshotRevision: ht.snapshotRevision ?? 0,
        revisionIds: extractDeliveredRevisionIds(activeItems),
        omittedCount: omittedKeys.length,
        context: plan.context,
        inputDigest: syncCanonicalSha256({
          query,
          tags: mergedTags,
          expand: input.expand ?? null,
          expandKeys: input.expandKeys ?? null,
          budget,
        }),
        workspaceObservation: input.workspaceObservation,
        nowMs,
      });
      return buildRecallResult(
        "injected",
        deliveryId,
        plan.context,
        plan.fittedTag.included ? plan.fittedTag.shownEntries : undefined,
        plan.fittedTag.text,
        expanded,
        plan.fittedPressure.included ? plan.fittedPressure.pressure : undefined,
        plan.fittedPressure.text,
        noteSources,
        expandedAll,
      );
    }

    const emptyContext = resolveEmptyContextText({
      status: "no_context",
      notFoundKeys,
      textOnly,
      includeNotFound,
      budget,
    });
    if (!emptyContext.fits) {
      return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
    }
    const emptyContextText = emptyContext.text;
    const emptyBytes = Buffer.byteLength(emptyContextText, "utf8");
    const fittedTag = allowTagTable
      ? fitTagTable(
          ht.tagCatalogue,
          Math.max(0, budget - emptyBytes - 2),
          TAG_CATALOGUE_MAX_BYTES,
        )
      : { text: "", included: false, shownEntries: [] };
    const tagUsed = fittedTag.included ? Buffer.byteLength(fittedTag.text, "utf8") + 2 : 0;
    const fittedPressure = fitPressure(
      preSuggestedPressure,
      Math.max(0, budget - emptyBytes - tagUsed - 2),
    );
    return buildRecallResult(
      "no_context",
      null,
      "",
      fittedTag.included ? fittedTag.shownEntries : undefined,
      fittedTag.text,
      expanded,
      fittedPressure.included ? fittedPressure.pressure : undefined,
      fittedPressure.text,
      noteSources,
      expandedAll,
      undefined,
      emptyContextText,
    );
  }

  const context = neutralizeNoticeLines(stripBlankLines(body.join("\n")));

  if (context.length > 0) {
    const contextBytes = Buffer.byteLength(context, "utf8");
    if (contextBytes > budget) {
      return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
    }
    const fitted = allowTagTable
      ? fitTagTable(ht.tagCatalogue, budget - contextBytes)
      : { text: "", included: false, shownEntries: [] };
    const tableBytes = fitted.included ? Buffer.byteLength(fitted.text, "utf8") : 0;
    const remainingForPressure = budget - contextBytes - tableBytes;
    const suggested =
      remainingForPressure > 0
        ? readSuggestedPressure({
            workspace: input.workspace,
            principal: input.principal,
            thresholds: input.consolidationThresholds,
            workspaceObservation: input.workspaceObservation,
            nowMs,
          })
        : null;
    const fittedPressure = fitPressure(suggested, remainingForPressure);
    return buildRecallResult(
      "injected",
      deliveryId,
      context,
      fitted.included ? fitted.shownEntries : undefined,
      fitted.text,
      expanded,
      fittedPressure.included ? fittedPressure.pressure : undefined,
      fittedPressure.text,
      noteSources,
      expandedAll,
    );
  }

  const emptyContext = resolveEmptyContextText({
    status: "no_context",
    notFoundKeys,
    textOnly,
    includeNotFound,
    budget,
  });
  if (!emptyContext.fits) {
    return buildFailureRecallResult("context_budget_exceeded", textOnly, budget);
  }
  const emptyContextText = emptyContext.text;
  const emptyBytes = Buffer.byteLength(emptyContextText, "utf8");
  const fitted = allowTagTable
    ? fitTagTable(ht.tagCatalogue, Math.max(0, budget - emptyBytes - (emptyBytes > 0 ? 2 : 0)))
    : { text: "", included: false, shownEntries: [] };
  const tableBytes = fitted.included ? Buffer.byteLength(fitted.text, "utf8") : 0;
  const remainingForPressure = Math.max(
    0,
    budget - emptyBytes - (emptyBytes > 0 && fitted.included ? 2 : 0) - tableBytes,
  );
  const suggested =
    remainingForPressure > 0
      ? readSuggestedPressure({
          workspace: input.workspace,
          principal: input.principal,
          thresholds: input.consolidationThresholds,
          workspaceObservation: input.workspaceObservation,
          nowMs,
        })
      : null;
  const fittedPressure = fitPressure(suggested, remainingForPressure);
  return buildRecallResult(
    "no_context",
    null,
    "",
    fitted.included ? fitted.shownEntries : undefined,
    fitted.text,
    expanded,
    fittedPressure.included ? fittedPressure.pressure : undefined,
    fittedPressure.text,
    noteSources,
    expandedAll,
    undefined,
    emptyContextText,
  );
}
