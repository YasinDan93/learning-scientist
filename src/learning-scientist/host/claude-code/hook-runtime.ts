// r11 H1 Claude Code thin-hook runtime (Spec §3 U-1..U-12, §4 T-9..T-10).
// Read operations use the read-only opener; write operations go strictly through capability handles.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { isAbsolute } from "node:path";
import type {
  EmptyDeliveryReasonV1,
  HookEmissionV1,
  HostVersionAssessmentV1,
} from "../../../adapter-contract/contracts.ts";
import { encodeUserPromptSubmitDecision } from "../../../adapter-contract/hook-emission.ts";
import { normalizeClaudeUserPromptSubmit } from "../../../adapters/claude-code/user-prompt-submit.ts";
import { recallTagsForPrompt } from "../../extraction/recall-tags.ts";
import {
  clampContextBudgetBytes,
  composeHookInjection,
  HOOK_SOFT_BUDGET_BYTES,
  HOOK_SOFT_TAG_TABLE_MAX_BYTES,
  RETRIEVED_NOTES_LINE_RESERVE_BYTES,
  runHookTurnWithTextSupplement,
} from "../../session/recall-pipeline.ts";
import { readRecallSettingsForWorkspace } from "../../session/recall-settings.ts";
import { loadM2Sidecar } from "../../session/sidecar.ts";
import { currentLearningStorageConfig } from "../../session/storage-locator.ts";
import { openAuthorizedWorkspaceKernelReadOnly } from "../../session/workspace-store.ts";
import { syncCanonicalSha256 } from "../../store/types.ts";
import { isPathWithinWorkspace, isValidHostId } from "../codex/hook-runtime.ts";
import {
  createTrustedHostCapabilities,
  type MintReceiptResult,
  type ToolExecutionCapability,
  type TrustedHostBinding,
  type UserTurnCapability,
} from "../trusted-intake.ts";
import type { ClaudeToolExecutionEventV1 } from "./tool-event-mapper.ts";

export interface ClaudeHookRuntimeBinding extends TrustedHostBinding {
  readonly versionAssessment: HostVersionAssessmentV1;
  readonly contextBudgetBytes?: number;
  readonly tagTable?: boolean;
  readonly textPrefetch?: boolean;
}

export interface ClaudeHookTurnResult {
  readonly emission: HookEmissionV1;
  readonly reason: string;
  readonly turnKey: string | null;
  readonly deliveryId: string | null;
  readonly textPrefetchCount?: number;
  readonly textPrefetchBytes?: number;
}

export interface ClaudeHookRuntime {
  onUserPromptSubmit(stdinText: string): ClaudeHookTurnResult;
  onToolExecution(event: ClaudeToolExecutionEventV1): MintReceiptResult;
  readonly userTurn: UserTurnCapability;
  readonly toolExecution: ToolExecutionCapability;
}

export function claudeTurnKey(sessionId: string, promptId: string): string {
  return `claude_code:${sessionId}:${promptId}`;
}

export function claudeDeliveryId(sessionId: string, promptId: string): string {
  const digest = syncCanonicalSha256({ host: "claude_code", sessionId, promptId });
  const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  return `dlv-claude-${hex.slice(0, 32)}`;
}

export function claudeReceiptEventId(sessionId: string, promptId: string, callId: string): string {
  return `claude_code:${sessionId}:${promptId}:${callId}`;
}

function resolveContextBudgetBytes(raw: unknown): number {
  return clampContextBudgetBytes(raw);
}

function emptyTurnResult(
  diagnosticCode: EmptyDeliveryReasonV1,
  reason: string,
  turnKey: string | null,
): ClaudeHookTurnResult {
  return {
    emission: encodeUserPromptSubmitDecision({ kind: "empty", reason: diagnosticCode }),
    reason,
    turnKey,
    deliveryId: null,
  };
}

function checkReadOnlyAuthorization(
  binding: ClaudeHookRuntimeBinding,
  expectedPrincipal: string,
  nowMs: number,
):
  | { readonly ok: true }
  | { readonly ok: false; readonly diagnostic: EmptyDeliveryReasonV1; readonly reason: string } {
  const opened = openAuthorizedWorkspaceKernelReadOnly(binding.workspace, {
    observation: binding.workspaceObservation,
    nowMs,
  });
  if (opened.status === "blank") {
    return { ok: false, diagnostic: "no_context", reason: "no_authorized_notebook" };
  }
  if (opened.status === "revoked") {
    if (opened.grantPrincipal !== expectedPrincipal) {
      return { ok: false, diagnostic: "no_context", reason: "principal_mismatch" };
    }
    return { ok: false, diagnostic: "no_context", reason: "grant_revoked" };
  }
  if (opened.status !== "ok") {
    return { ok: false, diagnostic: "internal_error", reason: `unavailable:${opened.reason}` };
  }

  const handle = opened.handle;
  try {
    const effectiveGrantId = binding.grantId ?? handle.grant.grantId;
    const effectiveGen = binding.grantGeneration ?? handle.grant.generation;
    const grantRec = handle.repo.getGrant(effectiveGrantId);
    if (!grantRec) {
      return { ok: false, diagnostic: "no_context", reason: "no_authorized_notebook" };
    }
    if (grantRec.principal !== expectedPrincipal) {
      return { ok: false, diagnostic: "no_context", reason: "principal_mismatch" };
    }
    if (
      grantRec.state !== "active" ||
      grantRec.generation !== effectiveGen ||
      !handle.repo.isSourceGrantActive(effectiveGrantId, effectiveGen, nowMs, {
        projectNamespace: handle.projectNamespace,
      })
    ) {
      return { ok: false, diagnostic: "no_context", reason: "grant_revoked" };
    }
    return { ok: true };
  } finally {
    handle.close();
  }
}

export function createClaudeHookRuntime(binding: ClaudeHookRuntimeBinding): ClaudeHookRuntime {
  const caps = createTrustedHostCapabilities(binding);
  const expectedPrincipal = binding.authenticatedPrincipal.trim();
  const hasExplicitBudget =
    typeof binding.contextBudgetBytes === "number" && Number.isFinite(binding.contextBudgetBytes);
  const contextBudget = resolveContextBudgetBytes(binding.contextBudgetBytes);
  const useSoftBudget = !hasExplicitBudget;

  return {
    userTurn: caps.userTurn,
    toolExecution: caps.toolExecution,

    onUserPromptSubmit(stdinText: string): ClaudeHookTurnResult {
      let turnKey: string | null = null;
      try {
        // U-1: Parse & version check via frozen Phase 0 Claude Code normalizer.
        const parsed = normalizeClaudeUserPromptSubmit(stdinText, binding.versionAssessment);
        if (!parsed.ok) {
          const diagnostic: EmptyDeliveryReasonV1 =
            parsed.errorCode === "invalid_json" || parsed.errorCode === "invalid_input"
              ? "invalid_input"
              : parsed.errorCode;
          return emptyTurnResult(diagnostic, parsed.errorCode, null);
        }

        // U-2: Validate session_id and raw prompt_id as strict host IDs.
        let rawPromptId: unknown;
        try {
          const rawObj = JSON.parse(stdinText) as Record<string, unknown>;
          rawPromptId = rawObj["prompt_id"];
        } catch {
          return emptyTurnResult("invalid_input", "invalid_json", null);
        }
        const sessionId = parsed.event.rawSessionId;
        if (!isValidHostId(sessionId) || !isValidHostId(rawPromptId)) {
          return emptyTurnResult("invalid_input", "invalid_host_id", null);
        }
        const promptId = rawPromptId;
        turnKey = claudeTurnKey(sessionId, promptId);

        // U-3: cwd must be absolute and inside bound workspace.
        if (!isAbsolute(parsed.event.cwd) || !isPathWithinWorkspace(parsed.event.cwd, binding.workspace)) {
          return emptyTurnResult("invalid_input", "cwd_outside_workspace", turnKey);
        }

        // U-4..U-6: Read-only open without provisioning; verify blank, principal, active grant.
        const nowMs = binding.now ? binding.now() : Date.now();
        const auth = checkReadOnlyAuthorization(binding, expectedPrincipal, nowMs);
        if (!auth.ok) {
          return emptyTurnResult(auth.diagnostic, auth.reason, turnKey);
        }

        // U-7..U-12: Compile delivery-only host packet (no prompt echo, clamped byte budget).
        const userRecallSettings = readRecallSettingsForWorkspace(
          currentLearningStorageConfig().root,
          binding.workspace,
        );
        const effectiveContextBudget =
          userRecallSettings.recallBudgetBytes !== null
            ? Math.min(contextBudget, userRecallSettings.recallBudgetBytes)
            : contextBudget;
        const effectiveSoftBudget =
          userRecallSettings.recallBudgetBytes !== null
            ? Math.min(HOOK_SOFT_BUDGET_BYTES, userRecallSettings.recallBudgetBytes)
            : HOOK_SOFT_BUDGET_BYTES;
        const effectiveSoftTagTableMaxBytes =
          effectiveSoftBudget < HOOK_SOFT_BUDGET_BYTES
            ? Math.min(HOOK_SOFT_TAG_TABLE_MAX_BYTES, Math.floor(effectiveSoftBudget / 4))
            : HOOK_SOFT_TAG_TABLE_MAX_BYTES;
        const prompt = parsed.event.prompt;
        const hasPrompt = prompt.trim().length > 0;
        const promptBytes = hasPrompt ? Buffer.byteLength(prompt, "utf8") : 0;
        const textPrefetchEnabled = binding.textPrefetch === true;
        const notesBudget = textPrefetchEnabled
          ? Math.max(0, effectiveContextBudget - RETRIEVED_NOTES_LINE_RESERVE_BYTES)
          : effectiveContextBudget;
        const compileBudgetBytes = notesBudget + (hasPrompt ? promptBytes + 1 : 0);
        const softNotesBudget = textPrefetchEnabled
          ? Math.max(0, effectiveSoftBudget - RETRIEVED_NOTES_LINE_RESERVE_BYTES)
          : effectiveSoftBudget;
        const tags = recallTagsForPrompt(prompt);
        const deliveryId = claudeDeliveryId(sessionId, promptId);

        const includeTagTable = binding.tagTable === true && userRecallSettings.tagTable;
        const turnExec = runHookTurnWithTextSupplement(
          {
            workspace: binding.workspace,
            latest: prompt,
            tags,
            turnId: turnKey,
            deliveryId,
            budgetBytes: compileBudgetBytes,
            ...(useSoftBudget
              ? {
                  softOptionalBudgetBytes: softNotesBudget,
                  ...(includeTagTable ? { softTagTableMaxBytes: effectiveSoftTagTableMaxBytes } : {}),
                }
              : {}),
            ...(includeTagTable ? { includeTagCatalogue: true } : {}),
            principal: expectedPrincipal,
            workspaceObservation: binding.workspaceObservation,
            nowMs,
          },
          textPrefetchEnabled,
        );
        const ht = turnExec.turn;

        if (ht.status === "capacity_exceeded" || ht.status === "mandatory_overflow") {
          return emptyTurnResult("context_too_large", ht.reason ?? ht.status, turnKey);
        }
        if (ht.status === "conflict") {
          return emptyTurnResult("internal_error", "turn_payload_conflict", turnKey);
        }
        if (ht.status !== "ready") {
          return emptyTurnResult("internal_error", `${ht.status}:${ht.reason ?? "unknown"}`, turnKey);
        }

        const rawSent = ht.sent ?? [];
        const withoutPrompt =
          hasPrompt && rawSent.length > 0 && rawSent[rawSent.length - 1] === prompt
            ? rawSent.slice(0, -1)
            : [...rawSent];

        const notesContext = withoutPrompt
          .join("\n")
          .split("\n")
          .filter((line) => line.trim().length > 0)
          .join("\n");

        if (notesContext.length > 0 && Buffer.byteLength(notesContext, "utf8") > effectiveContextBudget) {
          return emptyTurnResult("context_too_large", "context_budget_exceeded", turnKey);
        }

        const composed = composeHookInjection({
          notesContext,
          tagCatalogue: ht.tagCatalogue,
          budgetBytes: useSoftBudget ? effectiveSoftBudget : effectiveContextBudget,
          ...(useSoftBudget ? { tagTableMaxBytes: HOOK_SOFT_TAG_TABLE_MAX_BYTES } : {}),
          includeTagTable,
          ...(textPrefetchEnabled ? { includeRetrievedNotesLine: true } : {}),
          workspace: binding.workspace,
          principal: expectedPrincipal,
          workspaceObservation: binding.workspaceObservation,
          nowMs,
        });

        if (composed.reason === "no_context") {
          return emptyTurnResult("no_context", "no_context", turnKey);
        }
        if (Buffer.byteLength(composed.text, "utf8") > effectiveContextBudget) {
          return emptyTurnResult("context_too_large", "context_budget_exceeded", turnKey);
        }

        const emission = encodeUserPromptSubmitDecision({
          kind: "inject",
          additionalContext: composed.text,
        });
        if (emission.diagnosticCode !== null) {
          return { emission, reason: emission.diagnosticCode, turnKey, deliveryId: null };
        }
        return {
          emission,
          reason: composed.reason,
          turnKey,
          deliveryId: composed.reason === "injected" ? deliveryId : null,
          ...(textPrefetchEnabled
            ? {
                textPrefetchCount: turnExec.textPrefetchCount ?? 0,
                textPrefetchBytes: turnExec.textPrefetchBytes ?? 0,
              }
            : {}),
        };
      } catch {
        return emptyTurnResult("internal_error", "internal_error", turnKey);
      }
    },

    onToolExecution(event: ClaudeToolExecutionEventV1): MintReceiptResult {
      try {
        // T-9: Re-validate event shape, schemaVersion, and host IDs.
        if (typeof event !== "object" || event === null || Array.isArray(event)) {
          return { accepted: false, receiptId: null, reason: "invalid_tool_event" };
        }
        if (event.schemaVersion !== 1) {
          return { accepted: false, receiptId: null, reason: "invalid_tool_event" };
        }
        if (
          !isValidHostId(event.sessionId) ||
          !isValidHostId(event.promptId) ||
          !isValidHostId(event.callId) ||
          typeof event.command !== "string" ||
          event.command.trim().length === 0 ||
          typeof event.exitCode !== "number" ||
          !Number.isInteger(event.exitCode) ||
          typeof event.outputExcerpt !== "string"
        ) {
          return { accepted: false, receiptId: null, reason: "invalid_tool_event" };
        }

        // Verify authorization read-only before minting so blank/revoked/mismatched workspaces never provision or crash.
        const nowMs = binding.now ? binding.now() : Date.now();
        const auth = checkReadOnlyAuthorization(binding, expectedPrincipal, nowMs);
        if (!auth.ok) {
          return { accepted: false, receiptId: null, reason: auth.reason };
        }

        const eventId = claudeReceiptEventId(event.sessionId, event.promptId, event.callId);
        const minted = caps.toolExecution.mintExecutionReceipt({
          eventId,
          command: event.command,
          exitCode: event.exitCode,
          outputExcerpt: event.outputExcerpt,
        });
        if (minted.accepted || minted.reason !== "duplicate_receipt_event_id") {
          return minted;
        }

        // T-10: Redelivery with identical fields -> already_minted; any diff -> receipt_event_conflict.
        const sidecar = loadM2Sidecar(binding.workspace);
        const expectedReceiptId = `receipt-${eventId}`;
        const existing = (sidecar.executionReceipts ?? []).find(
          (r) => r.eventId === eventId || r.receiptId === expectedReceiptId,
        );
        if (
          existing &&
          existing.mintedByChannel === "tool_execution" &&
          existing.command === event.command.trim() &&
          existing.exitCode === event.exitCode &&
          existing.outputExcerpt === event.outputExcerpt
        ) {
          return { accepted: true, receiptId: existing.receiptId, reason: "already_minted" };
        }
        return { accepted: false, receiptId: null, reason: "receipt_event_conflict" };
      } catch {
        return { accepted: false, receiptId: null, reason: "internal_error" };
      }
    },
  };
}
