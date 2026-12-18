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
import type { WorkspaceObservation } from "../store/types.ts";
import { readSuggestedPressure, type SuggestedPressureSummary } from "./consolidation.ts";
import { runKernelBackedHostTurn } from "./reopen-and-host-turn.ts";
import { openAuthorizedWorkspaceKernelReadOnly } from "./workspace-store.ts";

export const PRESSURE_LINE_MAX_BYTES = 240;
export const HOOK_SOFT_BUDGET_BYTES = 4096;
export const HOOK_SOFT_TAG_TABLE_MAX_BYTES = 1536;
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

export interface RecallPipelineInput {
  readonly workspace: string;
  readonly principal: string;
  readonly query: string;
  readonly tags?: readonly string[];
  readonly expand?: string;
  readonly expandKeys?: readonly string[];
  readonly budgetBytes?: number;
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
): RecallPipelineResult {
  const contextBytes = deliveryId !== null ? Buffer.byteLength(context, "utf8") : 0;
  const hint =
    deliveryId === null && status === "no_authorized_notebook"
      ? NO_AUTHORIZED_NOTEBOOK_HINT
      : undefined;
  const hasTagTable =
    tagTableText.length > 0 && tagCatalogue !== undefined && tagCatalogue.length > 0;
  const hasPressure = pressureText.length > 0 && pressure !== undefined && pressure.suggested;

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
          };

  const content: [RecallTextContentItem, ...RecallTextContentItem[]] = [
    { type: "text", text: deliveryId !== null ? context : "" },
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

export function runRecallPipeline(input: RecallPipelineInput): RecallPipelineResult {
  const nowMs = input.nowMs ?? Date.now();
  const gate = readOnlyGate({
    workspace: input.workspace,
    principal: input.principal,
    workspaceObservation: input.workspaceObservation,
    nowMs,
  });
  if (gate !== null) {
    return buildRecallResult(gate, null, "", undefined, "", undefined);
  }

  const query = input.query;
  const budget = clampContextBudgetBytes(input.budgetBytes);
  const hasPrompt = query.trim().length > 0;
  const promptOverhead = hasPrompt ? Buffer.byteLength(query, "utf8") + 1 : 0;
  const compileBudget = budget + promptOverhead;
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
      return buildRecallResult("invalid_params", null, "", undefined, "", undefined);
    }
    for (const k of input.expandKeys) pushExpandKey(k);
  }
  if (mergedExpandKeys.length > 8) {
    return buildRecallResult("invalid_params", null, "", undefined, "", undefined);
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
      deliveryId,
      budgetBytes: compileBudget,
      includeTagCatalogue: true,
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
    return buildRecallResult("context_too_large", null, "", undefined, "", undefined);
  }
  if (ht.status !== "ready") {
    return buildRecallResult(`${ht.status}:${ht.reason ?? "unknown"}`, null, "", undefined, "", undefined);
  }

  const rawSent = ht.sent ?? [];
  const body =
    hasPrompt && rawSent.length > 0 && rawSent[rawSent.length - 1] === query
      ? rawSent.slice(0, -1)
      : [...rawSent];
  const context = neutralizeNoticeLines(
    body
      .join("\n")
      .split("\n")
      .filter((line) => line.trim().length > 0)
      .join("\n"),
  );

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

  if (context.length > 0) {
    const contextBytes = Buffer.byteLength(context, "utf8");
    if (contextBytes > budget) {
      return buildRecallResult("context_budget_exceeded", null, "", undefined, "", undefined);
    }
    const fitted = fitTagTable(ht.tagCatalogue, budget - contextBytes);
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

  const fitted = fitTagTable(ht.tagCatalogue, budget);
  const tableBytes = fitted.included ? Buffer.byteLength(fitted.text, "utf8") : 0;
  const remainingForPressure = budget - tableBytes;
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
  );
}
