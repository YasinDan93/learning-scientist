// r11 M-b MCP tool definitions, strict parameter validators, and T-1..T-3 execution handlers.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Strict permission wall.

import { randomBytes } from "node:crypto";
import type { PrincipleFourSlotPayload, WorkedErrorPayload } from "../core/entry-taxonomy.ts";
import { recallTagsForPrompt } from "../extraction/recall-tags.ts";
import { inspectEntryWithTrust, runOwnerConfiguredContainerCheck } from "../host/trusted-intake.ts";
import type { ContainerProcessExecutor } from "../sandbox/container-runner.ts";
import { inspectDecision, inspectExperience, readCheckpoint } from "../session/phase1c-ledger.ts";
import { proposeEntry } from "../session/proposals.ts";
import { runKernelBackedHostTurn } from "../session/reopen-and-host-turn.ts";
import { defaultLearningStorageRoot, withLearningStorage } from "../session/storage-locator.ts";
import { openAuthorizedWorkspaceKernelReadOnly } from "../session/workspace-store.ts";
import type { LearningMcpConfig, LearningMcpWorkspaceBinding } from "./config.ts";

const MAX_CONTEXT_BYTES = 2400;
const strS = (maxLength: number) => ({ type: "string", minLength: 1, maxLength });
const objS = (properties: Record<string, unknown>, required?: readonly string[]) => ({
  type: "object",
  properties,
  ...(required ? { required } : {}),
  additionalProperties: false,
});

export type LearningMcpToolName = "ls_recall" | "ls_status" | "ls_inspect" | "ls_propose" | "ls_run_check";

export interface McpToolCallResult {
  readonly content: readonly [{ readonly type: "text"; readonly text: string }];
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
}

export type ValidatedToolCall =
  | { readonly name: "ls_recall"; readonly args: { readonly query: string } }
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
    description: "Recall project memory, checkpoints, and cautions relevant to a task query.",
    inputSchema: objS({ query: strS(4096) }, ["query"]),
    annotations: { readOnlyHint: true, destructiveHint: false },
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
    description: "Record an unverified proposal note for later user review.",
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

export function listMcpTools(binding: LearningMcpWorkspaceBinding | null): readonly unknown[] {
  if (!binding || !binding.checks || binding.checks.length === 0) {
    return MCP_TOOLS;
  }
  return [
    ...MCP_TOOLS,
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

const RECALL_KEYS = new Set(["query"]);
const STATUS_KEYS = new Set(["decisionId", "experienceRevisionId", "problemClassId"]);
const INSPECT_KEYS = new Set(["revisionId"]);
const RUN_CHECK_KEYS = new Set(["checkId"]);
const PROPOSE_KEYS = new Set([
  "claimKey", "summary", "entryKind", "conditions", "detail", "tags", "workedError", "principle",
]);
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

function clampContextBudget(raw: unknown): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) return MAX_CONTEXT_BYTES;
  const n = Math.floor(raw);
  return n < 0 ? 0 : n > MAX_CONTEXT_BYTES ? MAX_CONTEXT_BYTES : n;
}

export function validateToolCall(name: unknown, rawArgs: unknown): ValidateToolCallResult {
  if (typeof name !== "string") return invalid("tool name must be a string");
  if (rawArgs !== undefined && !isObj(rawArgs)) return invalid("arguments must be an object");
  const args: Record<string, unknown> = rawArgs === undefined ? {} : rawArgs;

  if (name === "ls_recall") {
    const bad = unknownKeyOf(args, RECALL_KEYS);
    if (bad !== null) return invalid(`unknown argument ${bad}`);
    if (!validStr(args.query, 4096)) return invalid("query must be 1..4096 chars");
    return { ok: true, call: { name, args: { query: args.query } } };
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
  const bad = unknownKeyOf(args, PROPOSE_KEYS);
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
  return { ok: true, call: { name: "ls_propose", args: out } };
}

export const NO_AUTHORIZED_NOTEBOOK_HINT =
  "Workspace has no authorized notebook yet. Ask the workspace owner to run this in their own interactive terminal: learning-scientist remember --workspace <path> --principal <principal> --key <key> --summary <text> --apply";

export function toolErrorResult(status: string): McpToolCallResult {
  const structuredContent = { status };
  return { content: [{ type: "text", text: JSON.stringify(structuredContent) }], structuredContent, isError: true };
}

function recallResult(status: string, deliveryId: string | null, context: string): McpToolCallResult {
  const contextBytes = deliveryId !== null ? Buffer.byteLength(context, "utf8") : 0;
  const hint = deliveryId === null && status === "no_authorized_notebook" ? NO_AUTHORIZED_NOTEBOOK_HINT : undefined;
  const structuredContent: Record<string, unknown> =
    deliveryId !== null
      ? { status, deliveryId, contextBytes, context }
      : hint !== undefined
        ? { status, deliveryId, contextBytes, hint }
        : { status, deliveryId, contextBytes };
  return { content: [{ type: "text", text: deliveryId !== null ? context : "" }], structuredContent, isError: false };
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

function checkReadOnlyGate(binding: LearningMcpWorkspaceBinding, nowMs: number): string | null {
  const opened = openAuthorizedWorkspaceKernelReadOnly(binding.path, { nowMs });
  if (opened.status === "blank") return "no_authorized_notebook";
  if (opened.status === "unavailable") return `unavailable:${opened.reason}`;
  if (opened.status === "revoked") {
    return opened.grantPrincipal !== binding.authenticatedPrincipal ? "principal_mismatch" : "grant_revoked";
  }
  const handle = opened.handle;
  try {
    const grantRec = handle.repo.getGrant(handle.grant.grantId);
    if (!grantRec) return "no_authorized_notebook";
    if (grantRec.principal !== binding.authenticatedPrincipal) return "principal_mismatch";
    if (
      grantRec.state !== "active" ||
      grantRec.generation !== handle.grant.generation ||
      !handle.repo.isSourceGrantActive(grantRec.grantId, grantRec.generation, nowMs, { projectNamespace: handle.projectNamespace })
    ) {
      return "grant_revoked";
    }
    return null;
  } finally {
    handle.close();
  }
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
        const gate = checkReadOnlyGate(ctx.binding, nowMs);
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
      const gate = checkReadOnlyGate(ctx.binding, nowMs);
      if (gate !== null) {
        return call.name === "ls_recall" ? recallResult(gate, null, "") : jsonToolResult({ status: gate });
      }
      if (call.name === "ls_recall") {
        const query = call.args.query;
        const budget = clampContextBudget(ctx.binding.contextBudgetBytes);
        const hasPrompt = query.trim().length > 0;
        const compileBudget = budget + (hasPrompt ? Buffer.byteLength(query, "utf8") + 1 : 0);
        const hex = randomBytes(16).toString("hex");
        const deliveryId = `dlv-mcp-${hex}`;
        const ht = runKernelBackedHostTurn({
          workspace: ctx.binding.path,
          latest: query,
          tags: recallTagsForPrompt(query),
          turnId: `mcp:${hex}`,
          deliveryId,
          budgetBytes: compileBudget,
          principal: ctx.binding.authenticatedPrincipal,
          nowMs,
        });
        if (ht.status === "capacity_exceeded" || ht.status === "mandatory_overflow") return recallResult("context_too_large", null, "");
        if (ht.status !== "ready") return recallResult(`${ht.status}:${ht.reason ?? "unknown"}`, null, "");
        const rawSent = ht.sent ?? [];
        const body = hasPrompt && rawSent.length > 0 && rawSent[rawSent.length - 1] === query ? rawSent.slice(0, -1) : [...rawSent];
        const context = body.join("\n").split("\n").filter((l) => l.trim().length > 0).join("\n");
        if (context.length === 0) return recallResult("no_context", null, "");
        if (Buffer.byteLength(context, "utf8") > budget) return recallResult("context_budget_exceeded", null, "");
        return recallResult("injected", deliveryId, context);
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
      const p = proposeEntry({ workspace: ctx.binding.path, eventId: `mcp-prop-${randomBytes(12).toString("hex")}`, ...call.args });
      return jsonToolResult({
        status: p.accepted ? "proposed" : "rejected",
        accepted: p.accepted,
        revisionId: p.revisionId,
        entryKind: p.entryKind,
        validity: p.validity,
        proofTier: p.proofTier,
        reason: p.reason,
      });
    });
  } catch {
    return toolErrorResult("internal_error");
  }
}
