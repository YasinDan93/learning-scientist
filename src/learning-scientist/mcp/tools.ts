// r11 M-b MCP tool definitions, strict parameter validators, and T-1..T-3 execution handlers.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Strict permission wall.

import { randomBytes } from "node:crypto";
import {
  DEFAULT_CONSOLIDATION_THRESHOLDS,
  CONSOLIDATION_DEFAULT_MAX_RAW_ITEMS,
} from "../consolidation/package.ts";
import { isMcpRawKind, MCP_RAW_KINDS, type McpRawKind } from "../consolidation/raw-ledger.ts";
import type { PrincipleFourSlotPayload, WorkedErrorPayload } from "../core/entry-taxonomy.ts";
import {
  similarTagHints,
  TAG_CATALOGUE_PAGE_SIZE,
  type SimilarTagHint,
} from "../core/tag-catalogue.ts";
import { inspectEntryWithTrust, runOwnerConfiguredContainerCheck } from "../host/trusted-intake.ts";
import type { ContainerProcessExecutor } from "../sandbox/container-runner.ts";
import {
  addRawItemForWorkspace,
  prepareConsolidationForWorkspace,
  submitConsolidationForWorkspace,
} from "../session/consolidation.ts";
import {
  MAX_TRANSLATION_CONDITIONS_CHARS,
  MAX_TRANSLATION_SUMMARY_CHARS,
  saveDisplayTranslations,
  validateTranslationText,
  type DisplayTranslationEntry,
  type RevisionTranslations,
} from "../session/display-translations.ts";
import { inspectDecision, inspectExperience, readCheckpoint } from "../session/phase1c-ledger.ts";
import { proposeEntry } from "../session/proposals.ts";
import {
  NO_AUTHORIZED_NOTEBOOK_HINT,
  readOnlyGate,
  runRecallPipeline,
  type RecallQueryItem,
} from "../session/recall-pipeline.ts";
import type { NoteLanguage } from "../session/recall-settings.ts";
import { listWorkspaceTagCatalogue } from "../session/reopen-and-host-turn.ts";
import {
  defaultLearningStorageRoot,
  resolveLearningStorage,
  withLearningStorage,
} from "../session/storage-locator.ts";
import type { LearningMcpConfig, LearningMcpWorkspaceBinding } from "./config.ts";

export { NO_AUTHORIZED_NOTEBOOK_HINT };

const strS = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const objS = (properties: Record<string, unknown>, required?: readonly string[]) => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});

export type LearningMcpToolName =
  | "ls_recall"
  | "ls_tags"
  | "ls_raw_add"
  | "ls_consolidate"
  | "ls_consolidate_submit"
  | "ls_status"
  | "ls_inspect"
  | "ls_propose"
  | "ls_run_check";

export interface McpTextContentItem {
  readonly type: "text";
  readonly text: string;
}

export interface McpToolCallResult {
  readonly content: readonly [McpTextContentItem, ...McpTextContentItem[]];
  readonly structuredContent: Record<string, unknown>;
  readonly isError: boolean;
}

export interface McpToolExecutionContext {
  readonly config: LearningMcpConfig;
  readonly binding: LearningMcpWorkspaceBinding;
  readonly forbiddenRoots: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  readonly containerExecutor?: ContainerProcessExecutor;
  readonly textOnlyRecall?: boolean;
}

type AllowedProposalKind = "open_question_or_proposal" | "worked_error" | "principle_with_boundary";
const ALLOWED_KINDS = new Set<string>(["open_question_or_proposal", "worked_error", "principle_with_boundary"]);

interface ProposeArgs {
  readonly claimKey: string;
  readonly summary: string;
  readonly entryKind?: AllowedProposalKind;
  readonly conditions?: string;
  readonly detail?: string;
  readonly tags?: readonly string[];
  readonly workedError?: WorkedErrorPayload;
  readonly principle?: PrincipleFourSlotPayload;
  readonly translations?: RevisionTranslations;
}

export type ValidatedToolCall =
  | {
      readonly name: "ls_recall";
      readonly args: {
        readonly query?: string;
        readonly tags?: readonly string[];
        readonly queries?: readonly RecallQueryItem[];
        readonly expand?: string;
        readonly expandKeys?: readonly string[];
      };
    }
  | { readonly name: "ls_tags"; readonly args: { readonly offset: number } }
  | {
      readonly name: "ls_raw_add";
      readonly args: {
        readonly kind: McpRawKind;
        readonly text: string;
        readonly tags?: readonly string[];
        readonly pointer?: string;
      };
    }
  | { readonly name: "ls_consolidate"; readonly args: { readonly maxRawItems: number } }
  | {
      readonly name: "ls_consolidate_submit";
      readonly args: {
        readonly packageId: string;
        readonly rawIds: readonly string[];
        readonly results: readonly unknown[];
      };
    }
  | { readonly name: "ls_status"; readonly args: { readonly decisionId?: string; readonly experienceRevisionId?: string; readonly problemClassId?: string } }
  | { readonly name: "ls_inspect"; readonly args: { readonly revisionId: string } }
  | { readonly name: "ls_propose"; readonly args: ProposeArgs }
  | { readonly name: "ls_run_check"; readonly args: { readonly checkId: string } };

export type ValidateToolCallResult =
  | { readonly ok: true; readonly call: ValidatedToolCall }
  | { readonly ok: false; readonly message: string };

export const MCP_TOOLS = [
  {
    name: "ls_recall" as const,
    description:
      "Recall project memory, checkpoints, and cautions relevant to one or more lookups. Before processing a batch of instructions, put what you need to look up for each target into queries (up to 8 {query, tags?} items) in one call instead of calling ls_recall repeatedly; for a single lookup, pass query (and optional tags). Query with a few short keywords (identifiers, topic words), also in the language the notes use. To read full detail, pass every claimKey you need in one call as expandKeys (up to 8). A tag table of retrievable tags is appended when using a single query or when any item in queries has no match (omitted when every item in queries matches); if something missed, pick fitting tags from the tag table (even in another language) and call ls_recall again with tags (or run learning-scientist recall from the command line).",
    inputSchema: objS({
      query: strS(4096),
      tags: { type: "array", maxItems: 16, items: strS(64) },
      queries: {
        type: "array",
        minItems: 1,
        maxItems: 8,
        items: objS(
          {
            query: strS(4096),
            tags: { type: "array", maxItems: 16, items: strS(64) },
          },
          ["query"],
        ),
      },
      expand: strS(256),
      expandKeys: { type: "array", maxItems: 8, items: strS(256) },
    }),
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "ls_tags" as const,
    description:
      "List all retrievable tags and note counts in the authorized workspace notebook (paged, 200 per page). Use when the tag table in ls_recall is truncated.",
    inputSchema: objS({ offset: { type: "integer", minimum: 0 } }),
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "ls_raw_add" as const,
    description:
      "Record a raw item's hash, tags, source kind, and optional pointer in the raw ledger without storing the text. Returns consolidation pressure.",
    inputSchema: objS(
      {
        kind: { type: "string", enum: [...MCP_RAW_KINDS] },
        text: strS(4096),
        tags: { type: "array", maxItems: 16, items: strS(64) },
        pointer: { type: "string", maxLength: 512 },
      },
      ["kind", "text"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "ls_consolidate" as const,
    description:
      "Build a deterministic read-only consolidation package for the oldest cluster of pending raw items, including related notes, tag table, guidance, and pressure.",
    inputSchema: objS({ maxRawItems: { type: "integer", minimum: 1, maximum: 20 } }),
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "ls_consolidate_submit" as const,
    description:
      "Verify and deterministically commit consolidation results for a package as proposal-tier notes, links, raw item transitions, and an idempotent run record.",
    inputSchema: objS(
      {
        packageId: strS(128),
        rawIds: { type: "array", minItems: 1, maxItems: 20, items: strS(128) },
        results: { type: "array", minItems: 1, maxItems: 10, items: { type: "object" } },
      },
      ["packageId", "rawIds", "results"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
  {
    name: "ls_status" as const,
    description: "Read the workspace checkpoint and optional decision or experience ledger views.",
    inputSchema: objS({ decisionId: strS(256), experienceRevisionId: strS(256), problemClassId: strS(128) }),
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "ls_inspect" as const,
    description: "Inspect one revision's trust tier, sanitized detail, and source status.",
    inputSchema: objS({ revisionId: strS(256) }, ["revisionId"]),
    annotations: { readOnlyHint: true, destructiveHint: false },
  },
  {
    name: "ls_propose" as const,
    description:
      "Record an unverified proposal note for later user review. Reuse existing tags from the tag table when they fit; if a proposed tag closely matches an existing tag, the response includes similarTags hints.",
    inputSchema: objS(
      {
        claimKey: strS(256),
        summary: strS(2048),
        entryKind: { type: "string", enum: ["open_question_or_proposal", "worked_error", "principle_with_boundary"] },
        conditions: strS(2048),
        detail: strS(4096),
        tags: { type: "array", maxItems: 16, items: strS(64) },
        workedError: objS(
          { wrongJudgment: strS(2048), rootCause: strS(2048), checkCriterion: strS(2048), counterexample: strS(2048) },
          ["wrongJudgment", "rootCause", "checkCriterion"],
        ),
        principle: objS(
          { clue: strS(2048), abstraction: strS(2048), carryConditions: strS(2048), failureBoundary: strS(2048) },
          ["clue", "abstraction", "carryConditions", "failureBoundary"],
        ),
      },
      ["claimKey", "summary"],
    ),
    annotations: { readOnlyHint: false, destructiveHint: false },
  },
] as const;

export function listMcpTools(
  binding: LearningMcpWorkspaceBinding | null,
  noteLanguages: readonly NoteLanguage[] = [],
): readonly unknown[] {
  const baseTools: readonly unknown[] =
    noteLanguages.length === 0
      ? MCP_TOOLS
      : MCP_TOOLS.map((tool) => {
          if (tool.name !== "ls_propose") {
            return tool;
          }
          const langProps: Record<string, unknown> = {};
          for (let i = 0; i < noteLanguages.length; i += 1) {
            const lang = noteLanguages[i]!;
            langProps[lang] = objS({
              summary: strS(MAX_TRANSLATION_SUMMARY_CHARS),
              conditions: strS(MAX_TRANSLATION_CONDITIONS_CHARS),
            });
          }
          return {
            ...tool,
            description: `${tool.description} Write summary in English and provide translations for ${noteLanguages.join(", ")}.`,
            inputSchema: {
              ...tool.inputSchema,
              properties: {
                ...tool.inputSchema.properties,
                translations: objS(langProps),
              },
            },
          };
        });
  if (!binding || !binding.checks || binding.checks.length === 0) {
    return baseTools;
  }
  return [
    ...baseTools,
    {
      name: "ls_run_check" as const,
      description: "Run an owner-configured container check and record a witnessed execution receipt.",
      inputSchema: {
        type: "object",
        properties: {
          checkId: { type: "string", enum: binding.checks.map((c) => c.id) },
        },
        required: ["checkId"],
        additionalProperties: false,
      },
      annotations: { readOnlyHint: false, destructiveHint: false },
    },
  ];
}

const RECALL_KEYS = new Set(["query", "tags", "queries", "expand", "expandKeys"]);
const RECALL_QUERY_ITEM_KEYS = new Set(["query", "tags"]);
const TAGS_KEYS = new Set(["offset"]);
const RAW_ADD_KEYS = new Set(["kind", "text", "tags", "pointer"]);
const CONSOLIDATE_KEYS = new Set(["maxRawItems"]);
const CONSOLIDATE_SUBMIT_KEYS = new Set(["packageId", "rawIds", "results"]);
const STATUS_KEYS = new Set(["decisionId", "experienceRevisionId", "problemClassId"]);
const INSPECT_KEYS = new Set(["revisionId"]);
const RUN_CHECK_KEYS = new Set(["checkId"]);
const PROPOSE_KEYS = new Set([
  "claimKey", "summary", "entryKind", "conditions", "detail", "tags", "workedError", "principle",
]);
const PROPOSE_KEYS_WITH_TRANSLATIONS = new Set([
  "claimKey", "summary", "entryKind", "conditions", "detail", "tags", "workedError", "principle", "translations",
]);
const TRANSLATION_ENTRY_KEYS = new Set(["summary", "conditions"]);
const WE_KEYS = new Set(["wrongJudgment", "rootCause", "checkCriterion", "counterexample"]);
const PR_KEYS = new Set(["clue", "abstraction", "carryConditions", "failureBoundary"]);

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const hasOwn = (o: Record<string, unknown>, k: string): boolean => Object.prototype.hasOwnProperty.call(o, k);
const invalid = (detail: string): ValidateToolCallResult => ({ ok: false, message: `invalid_params: ${detail}` });
const validStr = (v: unknown, maxLen: number): v is string => typeof v === "string" && v.length >= 1 && v.length <= maxLen;

const FORBIDDEN_PROPOSAL_MARKERS: readonly string[] = Object.freeze([
  "MEMORY_ENTRY_META_JSON:",
  "MEMORY_ENTRY_HEADER_JSON:",
]);

function hasForbiddenProposalText(value: string, allowMultiline: boolean): boolean {
  for (let i = 0; i < FORBIDDEN_PROPOSAL_MARKERS.length; i += 1) {
    if (value.includes(FORBIDDEN_PROPOSAL_MARKERS[i]!)) {
      return true;
    }
  }
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      if (allowMultiline && (code === 0x0a || code === 0x09)) {
        continue;
      }
      return true;
    }
  }
  return false;
}

function checkProposalTextFields(args: Record<string, unknown>): string | null {
  for (const field of ["claimKey", "summary", "conditions"] as const) {
    const val = args[field];
    if (typeof val === "string" && hasForbiddenProposalText(val, false)) {
      return `${field} contains disallowed control characters or internal markers`;
    }
  }
  if (Array.isArray(args.tags)) {
    for (let i = 0; i < args.tags.length; i += 1) {
      const item = args.tags[i];
      if (typeof item === "string" && hasForbiddenProposalText(item, false)) {
        return "tags contains disallowed control characters or internal markers";
      }
    }
  }
  if (typeof args.detail === "string" && hasForbiddenProposalText(args.detail, true)) {
    return "detail contains disallowed control characters or internal markers";
  }
  if (isObj(args.workedError)) {
    for (const [key, val] of Object.entries(args.workedError)) {
      if (typeof val === "string" && hasForbiddenProposalText(val, true)) {
        return `workedError.${key} contains disallowed control characters or internal markers`;
      }
    }
  }
  if (isObj(args.principle)) {
    for (const [key, val] of Object.entries(args.principle)) {
      if (typeof val === "string" && hasForbiddenProposalText(val, true)) {
        return `principle.${key} contains disallowed control characters or internal markers`;
      }
    }
  }
  return null;
}

function unknownKeyOf(obj: Record<string, unknown>, allowed: ReadonlySet<string>): string | null {
  for (const k of Object.keys(obj)) if (!allowed.has(k)) return k;
  return null;
}

export function validateToolCall(
  name: unknown,
  rawArgs: unknown,
  noteLanguages: readonly NoteLanguage[] = [],
): ValidateToolCallResult {
  if (typeof name !== "string") return invalid("tool name must be a string");
  if (rawArgs !== undefined && !isObj(rawArgs)) return invalid("arguments must be an object");
  const args: Record<string, unknown> = rawArgs === undefined ? {} : rawArgs;

  if (name === "ls_recall") {
    const bad = unknownKeyOf(args, RECALL_KEYS);
    if (bad !== null) return invalid(`unknown argument ${bad}`);
    const hasQuery = hasOwn(args, "query");
    const hasQueries = hasOwn(args, "queries");
    let query: string | undefined;
    if (hasQuery) {
      if (!validStr(args.query, 4096)) return invalid("query must be 1..4096 chars");
      query = args.query;
    }
    let tags: string[] | undefined;
    if (hasOwn(args, "tags")) {
      if (!hasQuery) {
        return invalid("tags requires query; pass per-item tags inside queries");
      }
      if (!Array.isArray(args.tags) || args.tags.length > 16) return invalid("tags must be <= 16 items");
      tags = [];
      for (const item of args.tags) {
        if (!validStr(item, 64)) return invalid("each tag must be 1..64 chars");
        if (hasForbiddenProposalText(item, false)) {
          return invalid("tags contains disallowed control characters or internal markers");
        }
        tags.push(item);
      }
    }
    let queries: RecallQueryItem[] | undefined;
    if (hasQueries) {
      if (!Array.isArray(args.queries) || args.queries.length < 1 || args.queries.length > 8) {
        return invalid("queries must be an array of 1..8 items");
      }
      queries = [];
      for (const rawItem of args.queries) {
        if (!isObj(rawItem)) return invalid("each queries item must be an object");
        const badItemKey = unknownKeyOf(rawItem, RECALL_QUERY_ITEM_KEYS);
        if (badItemKey !== null) return invalid(`unknown argument queries[].${badItemKey}`);
        if (!validStr(rawItem.query, 4096)) {
          return invalid("each queries[].query must be 1..4096 chars");
        }
        let itemTags: string[] | undefined;
        if (hasOwn(rawItem, "tags")) {
          if (!Array.isArray(rawItem.tags) || rawItem.tags.length > 16) {
            return invalid("each queries[].tags must be <= 16 items");
          }
          itemTags = [];
          for (const t of rawItem.tags) {
            if (!validStr(t, 64)) return invalid("each tag must be 1..64 chars");
            if (hasForbiddenProposalText(t, false)) {
              return invalid("tags contains disallowed control characters or internal markers");
            }
            itemTags.push(t);
          }
        }
        queries.push({
          query: rawItem.query,
          ...(itemTags !== undefined ? { tags: itemTags } : {}),
        });
      }
      if (hasQuery && queries.length + 1 > 8) {
        return invalid("combined query and queries must be <= 8 items");
      }
    }
    let expand: string | undefined;
    if (hasOwn(args, "expand")) {
      if (
        !validStr(args.expand, 256) ||
        args.expand.trim() !== args.expand ||
        hasForbiddenProposalText(args.expand, false)
      ) {
        return invalid("expand must be 1..256 non-blank chars without control characters");
      }
      expand = args.expand;
    }
    let expandKeys: string[] | undefined;
    if (hasOwn(args, "expandKeys")) {
      if (!Array.isArray(args.expandKeys) || args.expandKeys.length > 8) {
        return invalid("expandKeys must be an array of at most 8 items");
      }
      expandKeys = [];
      for (const item of args.expandKeys) {
        if (
          !validStr(item, 256) ||
          item.trim() !== item ||
          hasForbiddenProposalText(item, false)
        ) {
          return invalid("each expandKeys item must be 1..256 non-blank chars without control characters");
        }
        expandKeys.push(item);
      }
    }
    const hasExpand =
      expand !== undefined || (expandKeys !== undefined && expandKeys.length > 0);
    if (!hasQuery && !hasQueries && !hasExpand) {
      return invalid("either query, queries, expand, or non-empty expandKeys is required");
    }
    if (expand !== undefined || expandKeys !== undefined) {
      const merged = new Set<string>();
      if (expand !== undefined) merged.add(expand);
      if (expandKeys !== undefined) {
        for (const key of expandKeys) merged.add(key);
      }
      if (merged.size > 8) {
        return invalid("merged expand and expandKeys must be <= 8 unique items");
      }
    }
    return {
      ok: true,
      call: {
        name,
        args: {
          ...(query !== undefined ? { query } : {}),
          ...(tags !== undefined ? { tags } : {}),
          ...(queries !== undefined ? { queries } : {}),
          ...(expand !== undefined ? { expand } : {}),
          ...(expandKeys !== undefined ? { expandKeys } : {}),
        },
      },
    };
  }

  if (name === "ls_tags") {
    const bad = unknownKeyOf(args, TAGS_KEYS);
    if (bad !== null) return invalid(`unknown argument ${bad}`);
    let offset = 0;
    if (hasOwn(args, "offset")) {
      if (typeof args.offset !== "number" || !Number.isSafeInteger(args.offset) || args.offset < 0) {
        return invalid("offset must be a non-negative integer");
      }
      offset = args.offset;
    }
    return { ok: true, call: { name, args: { offset } } };
  }

  if (name === "ls_raw_add") {
    const bad = unknownKeyOf(args, RAW_ADD_KEYS);
    if (bad !== null) return invalid(`unknown argument ${bad}`);
    if (!isMcpRawKind(args.kind)) return invalid("kind must be a valid raw item kind");
    if (!validStr(args.text, 4096) || args.text.trim().length === 0) {
      return invalid("text must be 1..4096 non-blank chars");
    }
    let tags: string[] | undefined;
    if (hasOwn(args, "tags")) {
      if (!Array.isArray(args.tags) || args.tags.length > 16) return invalid("tags must be <= 16 items");
      tags = [];
      for (const item of args.tags) {
        if (!validStr(item, 64)) return invalid("each tag must be 1..64 chars");
        if (hasForbiddenProposalText(item, false)) {
          return invalid("tags contains disallowed control characters or internal markers");
        }
        tags.push(item);
      }
    }
    let pointer: string | undefined;
    if (hasOwn(args, "pointer")) {
      if (typeof args.pointer !== "string" || args.pointer.length > 512) {
        return invalid("pointer must be <= 512 chars");
      }
      if (hasForbiddenProposalText(args.pointer, false)) {
        return invalid("pointer contains disallowed control characters or internal markers");
      }
      pointer = args.pointer;
    }
    return {
      ok: true,
      call: {
        name,
        args: {
          kind: args.kind,
          text: args.text,
          ...(tags !== undefined ? { tags } : {}),
          ...(pointer !== undefined ? { pointer } : {}),
        },
      },
    };
  }

  if (name === "ls_consolidate") {
    const bad = unknownKeyOf(args, CONSOLIDATE_KEYS);
    if (bad !== null) return invalid(`unknown argument ${bad}`);
    let maxRawItems = CONSOLIDATION_DEFAULT_MAX_RAW_ITEMS;
    if (hasOwn(args, "maxRawItems")) {
      if (
        typeof args.maxRawItems !== "number" ||
        !Number.isSafeInteger(args.maxRawItems) ||
        args.maxRawItems < 1 ||
        args.maxRawItems > 20
      ) {
        return invalid("maxRawItems must be an integer in 1..20");
      }
      maxRawItems = args.maxRawItems;
    }
    return { ok: true, call: { name, args: { maxRawItems } } };
  }

  if (name === "ls_consolidate_submit") {
    const bad = unknownKeyOf(args, CONSOLIDATE_SUBMIT_KEYS);
    if (bad !== null) return invalid(`unknown argument ${bad}`);
    if (!validStr(args.packageId, 128) || hasForbiddenProposalText(args.packageId, false)) {
      return invalid("packageId must be 1..128 chars");
    }
    if (!Array.isArray(args.rawIds) || args.rawIds.length < 1 || args.rawIds.length > 20) {
      return invalid("rawIds must be an array of 1..20 items");
    }
    const seenRawIds = new Set<string>();
    const rawIds: string[] = [];
    for (const item of args.rawIds) {
      if (!validStr(item, 128) || hasForbiddenProposalText(item, false) || seenRawIds.has(item)) {
        return invalid("rawIds must contain unique valid rawId strings");
      }
      seenRawIds.add(item);
      rawIds.push(item);
    }
    if (!Array.isArray(args.results) || args.results.length < 1 || args.results.length > 10) {
      return invalid("results must be an array of 1..10 items");
    }
    return {
      ok: true,
      call: {
        name,
        args: {
          packageId: args.packageId,
          rawIds,
          results: [...args.results],
        },
      },
    };
  }

  if (name === "ls_status") {
    const bad = unknownKeyOf(args, STATUS_KEYS);
    if (bad !== null) return invalid(`unknown argument ${bad}`);
    const out: { decisionId?: string; experienceRevisionId?: string; problemClassId?: string } = {};
    if (hasOwn(args, "decisionId")) {
      if (!validStr(args.decisionId, 256)) return invalid("decisionId must be 1..256 chars");
      out.decisionId = args.decisionId;
    }
    if (hasOwn(args, "experienceRevisionId")) {
      if (!validStr(args.experienceRevisionId, 256)) return invalid("experienceRevisionId must be 1..256 chars");
      out.experienceRevisionId = args.experienceRevisionId;
    }
    if (hasOwn(args, "problemClassId")) {
      if (!validStr(args.problemClassId, 128)) return invalid("problemClassId must be 1..128 chars");
      out.problemClassId = args.problemClassId;
    }
    return { ok: true, call: { name, args: out } };
  }

  if (name === "ls_inspect") {
    const bad = unknownKeyOf(args, INSPECT_KEYS);
    if (bad !== null) return invalid(`unknown argument ${bad}`);
    if (!validStr(args.revisionId, 256)) return invalid("revisionId must be 1..256 chars");
    return { ok: true, call: { name, args: { revisionId: args.revisionId } } };
  }

  if (name === "ls_run_check") {
    const bad = unknownKeyOf(args, RUN_CHECK_KEYS);
    if (bad !== null) return invalid(`unknown argument ${bad}`);
    if (!validStr(args.checkId, 64)) return invalid("checkId must be 1..64 chars");
    return { ok: true, call: { name, args: { checkId: args.checkId } } };
  }

  if (name !== "ls_propose") return invalid(`unknown tool ${name}`);
  const textErr = checkProposalTextFields(args);
  if (textErr !== null) return invalid(textErr);
  const allowedProposeKeys =
    noteLanguages.length > 0 ? PROPOSE_KEYS_WITH_TRANSLATIONS : PROPOSE_KEYS;
  const bad = unknownKeyOf(args, allowedProposeKeys);
  if (bad !== null) return invalid(`unknown argument ${bad}`);
  if (!validStr(args.claimKey, 256)) return invalid("claimKey must be 1..256 chars");
  if (!validStr(args.summary, 2048)) return invalid("summary must be 1..2048 chars");

  const out: {
    claimKey: string;
    summary: string;
    entryKind?: AllowedProposalKind;
    conditions?: string;
    detail?: string;
    tags?: string[];
    workedError?: WorkedErrorPayload;
    principle?: PrincipleFourSlotPayload;
    translations?: RevisionTranslations;
  } = { claimKey: args.claimKey, summary: args.summary };

  if (hasOwn(args, "entryKind")) {
    if (typeof args.entryKind !== "string" || !ALLOWED_KINDS.has(args.entryKind)) return invalid("entryKind not allowed");
    out.entryKind = args.entryKind as AllowedProposalKind;
  }
  if (hasOwn(args, "conditions")) {
    if (!validStr(args.conditions, 2048)) return invalid("conditions must be 1..2048 chars");
    out.conditions = args.conditions;
  }
  if (hasOwn(args, "detail")) {
    if (!validStr(args.detail, 4096)) return invalid("detail must be 1..4096 chars");
    out.detail = args.detail;
  }
  if (hasOwn(args, "tags")) {
    if (!Array.isArray(args.tags) || args.tags.length > 16) return invalid("tags must be <= 16 items");
    const tags: string[] = [];
    for (const item of args.tags) {
      if (!validStr(item, 64)) return invalid("each tag must be 1..64 chars");
      tags.push(item);
    }
    out.tags = tags;
  }
  if (hasOwn(args, "workedError")) {
    const we = args.workedError;
    if (!isObj(we) || unknownKeyOf(we, WE_KEYS) !== null) return invalid("workedError invalid");
    if (!validStr(we.wrongJudgment, 2048) || !validStr(we.rootCause, 2048) || !validStr(we.checkCriterion, 2048)) {
      return invalid("workedError required slots must be 1..2048 chars");
    }
    if (hasOwn(we, "counterexample") && !validStr(we.counterexample, 2048)) {
      return invalid("workedError.counterexample must be 1..2048 chars");
    }
    out.workedError = {
      wrongJudgment: we.wrongJudgment,
      rootCause: we.rootCause,
      checkCriterion: we.checkCriterion,
      ...(typeof we.counterexample === "string" ? { counterexample: we.counterexample } : {}),
    };
  }
  if (hasOwn(args, "principle")) {
    const pr = args.principle;
    if (!isObj(pr) || unknownKeyOf(pr, PR_KEYS) !== null) return invalid("principle invalid");
    if (!validStr(pr.clue, 2048) || !validStr(pr.abstraction, 2048) || !validStr(pr.carryConditions, 2048) || !validStr(pr.failureBoundary, 2048)) {
      return invalid("principle required slots must be 1..2048 chars");
    }
    out.principle = { clue: pr.clue, abstraction: pr.abstraction, carryConditions: pr.carryConditions, failureBoundary: pr.failureBoundary };
  }
  if (hasOwn(args, "translations")) {
    const rawTranslations = args.translations;
    if (!isObj(rawTranslations)) {
      return invalid("translations must be an object");
    }
    const allowedLangs = new Set<string>(noteLanguages);
    const parsedTranslations: Partial<Record<NoteLanguage, DisplayTranslationEntry>> = {};
    const langs = Object.keys(rawTranslations);
    for (let i = 0; i < langs.length; i += 1) {
      const lang = langs[i]!;
      if (!allowedLangs.has(lang)) {
        return invalid(`translations language ${lang} is not enabled`);
      }
      const rawEntry = rawTranslations[lang];
      if (!isObj(rawEntry)) {
        return invalid(`translations.${lang} must be an object`);
      }
      const badField = unknownKeyOf(rawEntry, TRANSLATION_ENTRY_KEYS);
      if (badField !== null) {
        return invalid(`unknown field translations.${lang}.${badField}`);
      }
      let summaryText: string | undefined;
      let conditionsText: string | undefined;
      if (hasOwn(rawEntry, "summary")) {
        const validated = validateTranslationText(
          rawEntry.summary,
          MAX_TRANSLATION_SUMMARY_CHARS,
          false,
        );
        if (validated === null) {
          return invalid(`translations.${lang}.summary is invalid`);
        }
        summaryText = validated;
      }
      if (hasOwn(rawEntry, "conditions")) {
        const validated = validateTranslationText(
          rawEntry.conditions,
          MAX_TRANSLATION_CONDITIONS_CHARS,
          false,
        );
        if (validated === null) {
          return invalid(`translations.${lang}.conditions is invalid`);
        }
        conditionsText = validated;
      }
      if (summaryText === undefined && conditionsText === undefined) {
        return invalid(`translations.${lang} must include summary or conditions`);
      }
      parsedTranslations[lang as NoteLanguage] = {
        ...(summaryText !== undefined ? { summary: summaryText } : {}),
        ...(conditionsText !== undefined ? { conditions: conditionsText } : {}),
      };
    }
    if (Object.keys(parsedTranslations).length > 0) {
      out.translations = parsedTranslations;
    }
  }
  return { ok: true, call: { name: "ls_propose", args: out } };
}

export function toolErrorResult(status: string): McpToolCallResult {
  const structuredContent = { status };
  return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent, isError: true };
}

function jsonToolResult(structuredContent: Record<string, unknown>): McpToolCallResult {
  const out =
    structuredContent.status === "no_authorized_notebook"
      ? { ...structuredContent, hint: NO_AUTHORIZED_NOTEBOOK_HINT }
      : structuredContent;
  return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out, isError: false };
}

function runCheckToolResult(
  status: string,
  checkId: string,
  receiptId: string | null,
  exitCode: number | null,
  outputExcerpt: string,
  truncated: boolean,
  durationMs: number | null,
): McpToolCallResult {
  return jsonToolResult({ status, checkId, receiptId, exitCode, outputExcerpt, truncated, durationMs });
}

export function executeValidatedToolCall(call: ValidatedToolCall, ctx: McpToolExecutionContext): McpToolCallResult {
  try {
    const root = ctx.config.storageRoot !== undefined ? ctx.config.storageRoot : defaultLearningStorageRoot(ctx.env);
    return withLearningStorage({ root, forbiddenRoots: ctx.forbiddenRoots }, () => {
      const nowMs = ctx.now ? ctx.now() : Date.now();
      if (call.name === "ls_run_check") {
        const matched = (ctx.binding.checks ?? []).find((c) => c.id === call.args.checkId);
        if (!matched) {
          return runCheckToolResult("unknown_check", call.args.checkId, null, null, "", false, null);
        }
        const gate = readOnlyGate({
          workspace: ctx.binding.path,
          principal: ctx.binding.authenticatedPrincipal,
          nowMs,
        });
        if (gate !== null) {
          const status = gate.startsWith("unavailable:") ? "workspace_unavailable" : gate;
          return runCheckToolResult(status, matched.id, null, null, "", false, null);
        }
        const eventId = `mcp-chk-${randomBytes(12).toString("hex")}`;
        const res = runOwnerConfiguredContainerCheck(
          {
            workspace: ctx.binding.path,
            authenticatedPrincipal: ctx.binding.authenticatedPrincipal,
            ...(ctx.now ? { now: ctx.now } : {}),
          },
          {
            eventId,
            check: {
              checkId: matched.id,
              image: matched.image,
              argv: matched.argv,
              timeoutMs: matched.timeoutMs,
            },
            ...(ctx.containerExecutor !== undefined ? { executor: ctx.containerExecutor } : {}),
          },
        );
        return runCheckToolResult(
          res.accepted ? "witnessed" : res.reason,
          matched.id,
          res.receiptId,
          res.exitCode,
          res.outputExcerpt,
          res.truncated,
          res.durationMs,
        );
      }
      if (call.name === "ls_tags") {
        const res = listWorkspaceTagCatalogue({
          workspace: ctx.binding.path,
          principal: ctx.binding.authenticatedPrincipal,
          nowMs,
        });
        if (res.status === "blank") return jsonToolResult({ status: "no_authorized_notebook" });
        if (res.status === "principal_mismatch") return jsonToolResult({ status: "principal_mismatch" });
        if (res.status === "revoked") return jsonToolResult({ status: "grant_revoked" });
        if (res.status !== "ok") {
          return jsonToolResult({ status: `unavailable:${res.reason ?? "storage_unavailable"}` });
        }
        const total = res.tagCatalogue.length;
        const offset = call.args.offset;
        const page = res.tagCatalogue.slice(offset, offset + TAG_CATALOGUE_PAGE_SIZE);
        const truncated = offset + page.length < total;
        return jsonToolResult({
          status: "ok",
          total,
          offset,
          tags: page,
          truncated,
        });
      }
      if (call.name === "ls_raw_add") {
        const res = addRawItemForWorkspace({
          workspace: ctx.binding.path,
          principal: ctx.binding.authenticatedPrincipal,
          kind: call.args.kind,
          text: call.args.text,
          tags: call.args.tags,
          pointer: call.args.pointer,
          thresholds: ctx.binding.consolidation ?? DEFAULT_CONSOLIDATION_THRESHOLDS,
          rawRetentionDays: ctx.binding.consolidation?.rawRetentionDays,
          nowMs,
        });
        return jsonToolResult({ ...res });
      }
      if (call.name === "ls_consolidate") {
        const res = prepareConsolidationForWorkspace({
          workspace: ctx.binding.path,
          principal: ctx.binding.authenticatedPrincipal,
          maxRawItems: call.args.maxRawItems,
          thresholds: ctx.binding.consolidation ?? DEFAULT_CONSOLIDATION_THRESHOLDS,
          rawRetentionDays: ctx.binding.consolidation?.rawRetentionDays,
          nowMs,
        });
        return jsonToolResult({ ...res });
      }
      if (call.name === "ls_consolidate_submit") {
        const res = submitConsolidationForWorkspace({
          workspace: ctx.binding.path,
          principal: ctx.binding.authenticatedPrincipal,
          packageId: call.args.packageId,
          rawIds: call.args.rawIds,
          results: call.args.results,
          thresholds: ctx.binding.consolidation ?? DEFAULT_CONSOLIDATION_THRESHOLDS,
          autoWrite: ctx.binding.autoWrite,
          nowMs,
        });
        return jsonToolResult({ ...res });
      }
      if (call.name === "ls_recall") {
        const effectiveQueries: readonly RecallQueryItem[] | undefined =
          call.args.queries !== undefined
            ? call.args.query !== undefined
              ? [
                  {
                    query: call.args.query,
                    ...(call.args.tags !== undefined ? { tags: call.args.tags } : {}),
                  },
                  ...call.args.queries,
                ]
              : call.args.queries
            : undefined;
        const recalled = runRecallPipeline({
          workspace: ctx.binding.path,
          principal: ctx.binding.authenticatedPrincipal,
          ...(effectiveQueries !== undefined
            ? { queries: effectiveQueries }
            : call.args.query !== undefined
              ? {
                  query: call.args.query,
                  ...(call.args.tags !== undefined ? { tags: call.args.tags } : {}),
                }
              : {}),
          ...(call.args.expand !== undefined ? { expand: call.args.expand } : {}),
          ...(call.args.expandKeys !== undefined ? { expandKeys: call.args.expandKeys } : {}),
          ...(ctx.binding.contextBudgetBytes !== undefined
            ? { budgetBytes: ctx.binding.contextBudgetBytes }
            : {}),
          compact: true,
          ...(ctx.textOnlyRecall === true ? { textOnly: true } : {}),
          consolidationThresholds: ctx.binding.consolidation ?? DEFAULT_CONSOLIDATION_THRESHOLDS,
          deliveryPrefix: "mcp",
          nowMs,
        });
        return {
          content: recalled.content,
          structuredContent: recalled.structuredContent,
          isError: false,
        };
      }
      const gate = readOnlyGate({
        workspace: ctx.binding.path,
        principal: ctx.binding.authenticatedPrincipal,
        nowMs,
      });
      if (gate !== null) {
        return jsonToolResult({ status: gate });
      }
      if (call.name === "ls_status") {
        const out: Record<string, unknown> = { status: "ok", checkpoint: readCheckpoint({ workspace: ctx.binding.path, nowMs }) };
        if (call.args.decisionId !== undefined) out.decision = inspectDecision({ workspace: ctx.binding.path, decisionId: call.args.decisionId, nowMs });
        if (call.args.experienceRevisionId !== undefined && call.args.problemClassId !== undefined) {
          out.experience = inspectExperience({
            workspace: ctx.binding.path,
            experienceRevisionId: call.args.experienceRevisionId,
            problemClassId: call.args.problemClassId,
            nowMs,
          });
        }
        return jsonToolResult(out);
      }
      if (call.name === "ls_inspect") {
        return jsonToolResult({
          ...inspectEntryWithTrust({ workspace: ctx.binding.path, revisionId: call.args.revisionId, principal: ctx.binding.authenticatedPrincipal, nowMs }),
        });
      }
      let hints: readonly SimilarTagHint[] = [];
      if (call.args.tags && call.args.tags.length > 0) {
        const listed = listWorkspaceTagCatalogue({
          workspace: ctx.binding.path,
          principal: ctx.binding.authenticatedPrincipal,
          nowMs,
        });
        if (listed.status === "ok") {
          hints = similarTagHints(call.args.tags, listed.tagCatalogue);
        }
      }
      const { translations, ...proposeInput } = call.args;
      const p = proposeEntry({
        workspace: ctx.binding.path,
        eventId: `mcp-prop-${randomBytes(12).toString("hex")}`,
        ...proposeInput,
      });
      let translationWarning: string | undefined;
      if (p.accepted && p.revisionId !== null && translations !== undefined) {
        const resolved = resolveLearningStorage(ctx.binding.path, {
          root,
          forbiddenRoots: ctx.forbiddenRoots,
        });
        if (resolved.mode === "external" || resolved.mode === "legacy") {
          const saved = saveDisplayTranslations(resolved.dir, p.revisionId, translations);
          if (!saved.ok) {
            translationWarning = saved.warning;
          }
        } else {
          translationWarning = "display_translations_storage_unavailable";
        }
      }
      return jsonToolResult({
        status: p.accepted ? "proposed" : "rejected",
        accepted: p.accepted,
        revisionId: p.revisionId,
        entryKind: p.entryKind,
        validity: p.validity,
        proofTier: p.proofTier,
        reason: p.reason,
        ...(p.accepted && hints.length > 0 ? { similarTags: hints } : {}),
        ...(translationWarning !== undefined ? { translationWarning } : {}),
      });
    });
  } catch {
    return toolErrorResult("internal_error");
  }
}
