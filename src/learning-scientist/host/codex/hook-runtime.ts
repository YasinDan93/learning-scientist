// Phase 2a Trusted Offline Codex Hook Runtime (W-0 .. W-12).
// NEVER imported by bare CLI (product-cli.mjs), SimulatedHostAdapter (adapter-seam.ts), or learning-session.ts.
// Read operations use the read-only workspace opener; write operations go strictly through capability handles.
// Zero regex literals (W-11).

import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type {
  EmptyDeliveryReasonV1,
  HookEmissionV1,
  HostVersionAssessmentV1,
} from "../../../adapter-contract/contracts.ts";
import { encodeUserPromptSubmitDecision } from "../../../adapter-contract/hook-emission.ts";
import { normalizeCodexUserPromptSubmit } from "../../../adapters/codex/user-prompt-submit.ts";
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
import {
  createTrustedHostCapabilities,
  type MintReceiptResult,
  type ToolExecutionCapability,
  type TrustedHostBinding,
  type UserTurnCapability,
} from "../trusted-intake.ts";

export interface CodexHookRuntimeBinding extends TrustedHostBinding {
  readonly versionAssessment: HostVersionAssessmentV1;
  /** Byte budget for additionalContext; clamped to [0, MAX_CONTEXT_BYTES] (W-5). */
  readonly contextBudgetBytes?: number;
  readonly tagTable?: boolean;
  readonly textPrefetch?: boolean;
}

export interface CodexHookTurnResult {
  readonly emission: HookEmissionV1;
  readonly reason: string;
  readonly turnKey: string | null;
  readonly deliveryId: string | null;
  readonly textPrefetchCount?: number;
  readonly textPrefetchBytes?: number;
}

export interface CodexToolExecutionEventV1 {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly turnId: string;
  readonly callId: string;
  readonly command: string;
  readonly exitCode: number;
  readonly outputExcerpt: string;
}

export interface CodexHookRuntime {
  onUserPromptSubmit(stdinText: string): CodexHookTurnResult;
  onToolExecution(event: CodexToolExecutionEventV1): MintReceiptResult;
  readonly userTurn: UserTurnCapability;
  readonly toolExecution: ToolExecutionCapability;
}

const MAX_HOST_ID_BYTES = 128;

export function codexTurnKey(sessionId: string, turnId: string): string {
  return `codex:${sessionId}:${turnId}`;
}

export function codexDeliveryId(sessionId: string, turnId: string): string {
  const digest = syncCanonicalSha256({ host: "codex", sessionId, turnId });
  const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  return `dlv-codex-${hex.slice(0, 32)}`;
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

/**
 * Validates a Codex host identifier (W-2 step 2 & W-7):
 * non-empty, no leading/trailing whitespace, UTF-8 <= 128 bytes, no control chars, and no colon.
 */
export function isValidHostId(value: unknown): value is string {
  if (typeof value !== "string") return false;
  if (value.length === 0 || value.trim() !== value) return false;
  if (Buffer.byteLength(value, "utf8") > MAX_HOST_ID_BYTES) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x3a) {
      return false;
    }
  }
  return true;
}

function canonicalizePathForContainment(rawPath: string, depth = 0): string | null {
  if (depth > 20) return null;
  const resolved = resolve(rawPath);
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch {
      return null;
    }
  }
  // Walk up to the deepest existing path entry (including dangling symlinks via lstatSync)
  // so symlink escapes and OS root symlinks (e.g. /var -> /private/var) are always resolved.
  const missingTail: string[] = [];
  let cursor = resolved;
  while (true) {
    if (existsSync(cursor)) {
      try {
        const realBase = realpathSync(cursor);
        return missingTail.length > 0 ? join(realBase, ...missingTail) : realBase;
      } catch {
        return null;
      }
    }
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        const linkTarget = readlinkSync(cursor);
        const expanded = resolve(dirname(cursor), linkTarget);
        const nextPath = missingTail.length > 0 ? join(expanded, ...missingTail) : expanded;
        return canonicalizePathForContainment(nextPath, depth + 1);
      }
    } catch {
      // Entry does not exist at all; walk up to parent.
    }
    const parent = dirname(cursor);
    if (parent === cursor) return resolved;
    missingTail.unshift(basename(cursor));
    cursor = parent;
  }
}

export function isPathWithinWorkspace(rawCwd: string, rawWorkspace: string): boolean {
  if (typeof rawCwd !== "string" || rawCwd.trim().length === 0 || hasControlChar(rawCwd)) {
    return false;
  }
  const realWorkspace = canonicalizePathForContainment(rawWorkspace);
  const realCwd = canonicalizePathForContainment(rawCwd);
  if (realWorkspace === null || realCwd === null) {
    return false;
  }
  const rel = relative(realWorkspace, realCwd);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  const firstSegment = rel.split(sep)[0];
  return firstSegment !== "..";
}

function resolveContextBudgetBytes(raw: unknown): number {
  return clampContextBudgetBytes(raw);
}

function emptyTurnResult(
  diagnosticCode: EmptyDeliveryReasonV1,
  reason: string,
  turnKey: string | null,
): CodexHookTurnResult {
  return {
    emission: encodeUserPromptSubmitDecision({ kind: "empty", reason: diagnosticCode }),
    reason,
    turnKey,
    deliveryId: null,
  };
}

export function createCodexHookRuntime(binding: CodexHookRuntimeBinding): CodexHookRuntime {
  const caps = createTrustedHostCapabilities(binding);
  const expectedPrincipal = binding.authenticatedPrincipal.trim();
  const hasExplicitBudget =
    typeof binding.contextBudgetBytes === "number" && Number.isFinite(binding.contextBudgetBytes);
  const contextBudget = resolveContextBudgetBytes(binding.contextBudgetBytes);
  const useSoftBudget = !hasExplicitBudget;

  return {
    userTurn: caps.userTurn,
    toolExecution: caps.toolExecution,

    onUserPromptSubmit(stdinText: string): CodexHookTurnResult {
      let turnKey: string | null = null;
      try {
        // Step 1: Parse & version check via frozen Codex UserPromptSubmit normalizer.
        const parsed = normalizeCodexUserPromptSubmit(stdinText, binding.versionAssessment);
        if (!parsed.ok) {
          const diagnostic: EmptyDeliveryReasonV1 =
            parsed.errorCode === "invalid_json" || parsed.errorCode === "invalid_input"
              ? "invalid_input"
              : parsed.errorCode;
          return emptyTurnResult(diagnostic, parsed.errorCode, null);
        }

        // Step 2: Validate session_id and turn_id as strict host IDs (no whitespace, control chars, or ':').
        const sessionId = parsed.event.rawSessionId;
        const turnId = parsed.event.rawTurnId;
        if (!isValidHostId(sessionId) || !isValidHostId(turnId)) {
          return emptyTurnResult("invalid_input", "invalid_host_id", null);
        }
        turnKey = codexTurnKey(sessionId, turnId);

        // Step 3: Validate cwd is the bound workspace or a descendant (realpath + path segments).
        if (!isPathWithinWorkspace(parsed.event.cwd, binding.workspace)) {
          return emptyTurnResult("invalid_input", "cwd_outside_workspace", turnKey);
        }

        // Step 4-6: Read-only open without provisioning; check blank, principal, and active grant.
        const nowMs = binding.now ? binding.now() : Date.now();
        const opened = openAuthorizedWorkspaceKernelReadOnly(binding.workspace, {
          observation: binding.workspaceObservation,
          nowMs,
        });
        if (opened.status === "blank") {
          return emptyTurnResult("no_context", "no_authorized_notebook", turnKey);
        }
        if (opened.status === "revoked") {
          if (opened.grantPrincipal !== expectedPrincipal) {
            return emptyTurnResult("no_context", "principal_mismatch", turnKey);
          }
          return emptyTurnResult("no_context", "grant_revoked", turnKey);
        }
        if (opened.status !== "ok") {
          return emptyTurnResult("internal_error", `unavailable:${opened.reason}`, turnKey);
        }

        const handle = opened.handle;
        try {
          const effectiveGrantId = binding.grantId ?? handle.grant.grantId;
          const effectiveGen = binding.grantGeneration ?? handle.grant.generation;
          const grantRec = handle.repo.getGrant(effectiveGrantId);
          if (!grantRec) {
            return emptyTurnResult("no_context", "no_authorized_notebook", turnKey);
          }
          if (grantRec.principal !== expectedPrincipal) {
            return emptyTurnResult("no_context", "principal_mismatch", turnKey);
          }
          if (
            grantRec.state !== "active" ||
            grantRec.generation !== effectiveGen ||
            !handle.repo.isSourceGrantActive(effectiveGrantId, effectiveGen, nowMs, {
              projectNamespace: handle.projectNamespace,
            })
          ) {
            return emptyTurnResult("no_context", "grant_revoked", turnKey);
          }
        } finally {
          handle.close();
        }

        // Step 7-12: Compile delivery-only host packet (W-3, W-4, W-5, W-6).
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
        const deliveryId = codexDeliveryId(sessionId, turnId);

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

        // Step 7: Overflow.
        if (ht.status === "capacity_exceeded" || ht.status === "mandatory_overflow") {
          return emptyTurnResult("context_too_large", ht.reason ?? ht.status, turnKey);
        }

        // Step 8: Per-turn payload/notebook conflict on retry.
        if (ht.status === "conflict") {
          return emptyTurnResult("internal_error", "turn_payload_conflict", turnKey);
        }

        // Step 9: Any other non-ready status.
        if (ht.status !== "ready") {
          return emptyTurnResult("internal_error", `${ht.status}:${ht.reason ?? "unknown"}`, turnKey);
        }

        // Strip trailing user prompt entry so prompt never echoes into additionalContext (W-3).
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

        // Step 10: Enforce clamped notes byte budget before composing optional tag table.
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

        // Step 11: Empty context after composition.
        if (composed.reason === "no_context") {
          return emptyTurnResult("no_context", "no_context", turnKey);
        }
        if (Buffer.byteLength(composed.text, "utf8") > effectiveContextBudget) {
          return emptyTurnResult("context_too_large", "context_budget_exceeded", turnKey);
        }

        // Step 12: Emit frozen UserPromptSubmit hook JSON payload.
        const emission = encodeUserPromptSubmitDecision({
          kind: "inject",
          additionalContext: composed.text,
        });
        if (emission.diagnosticCode !== null) {
          return {
            emission,
            reason: emission.diagnosticCode,
            turnKey,
            deliveryId: null,
          };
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

    onToolExecution(event: CodexToolExecutionEventV1): MintReceiptResult {
      try {
        // W-7: Validate event shape, schemaVersion, and host IDs.
        if (typeof event !== "object" || event === null || Array.isArray(event)) {
          return { accepted: false, receiptId: null, reason: "invalid_tool_event" };
        }
        if (event.schemaVersion !== 1) {
          return { accepted: false, receiptId: null, reason: "invalid_tool_event" };
        }
        if (
          !isValidHostId(event.sessionId) ||
          !isValidHostId(event.turnId) ||
          !isValidHostId(event.callId)
        ) {
          return { accepted: false, receiptId: null, reason: "invalid_tool_event" };
        }

        // W-8: Delegate to toolExecution.mintExecutionReceipt with session+turn+call namespaced eventId.
        const eventId = `codex:${event.sessionId}:${event.turnId}:${event.callId}`;
        const minted = caps.toolExecution.mintExecutionReceipt({
          eventId,
          command: event.command,
          exitCode: event.exitCode,
          outputExcerpt: event.outputExcerpt,
        });
        if (minted.accepted || minted.reason !== "duplicate_receipt_event_id") {
          return minted;
        }

        // W-9: Duplicate eventId — identical payload returns already_minted; any diff conflicts.
        const sidecar = loadM2Sidecar(binding.workspace);
        const expectedReceiptId = `receipt-${eventId}`;
        const existing = (sidecar.executionReceipts ?? []).find(
          (r) => r.eventId === eventId || r.receiptId === expectedReceiptId,
        );
        if (
          existing &&
          existing.mintedByChannel === "tool_execution" &&
          typeof event.command === "string" &&
          existing.command === event.command.trim() &&
          existing.exitCode === event.exitCode &&
          existing.outputExcerpt === event.outputExcerpt
        ) {
          return {
            accepted: true,
            receiptId: existing.receiptId,
            reason: "already_minted",
          };
        }
        return {
          accepted: false,
          receiptId: null,
          reason: "receipt_event_conflict",
        };
      } catch {
        return { accepted: false, receiptId: null, reason: "internal_error" };
      }
    },
  };
}
