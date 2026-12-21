// r11 H2 AGY thin-hook runtime: PreInvocation injection and late transcript receipt minting.
// Spec §3 (W-1..W-9), §4 (R-1..R-7).
// Read operations use the read-only opener; write operations go strictly through capability handles.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { realpathSync } from "node:fs";
import type { HostVersionAssessmentV1 } from "../../../adapter-contract/contracts.ts";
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
import { isValidHostId } from "../codex/hook-runtime.ts";
import { codexOutputExcerpt } from "../codex/tool-event-mapper.ts";
import { isNonEmptyAbsolutePath } from "../codex/trusted-paths.ts";
import {
  createTrustedHostCapabilities,
  type ToolExecutionCapability,
  type TrustedHostBinding,
  type UserTurnCapability,
} from "../trusted-intake.ts";
import {
  loadAgyConversationState,
  packetFingerprint,
  saveAgyConversationState,
  type AgyConversationState,
} from "./conversation-state.ts";
import { readAgyTranscript, scanAgyTranscript } from "./transcript-receipts.ts";

export const AGY_MEMORY_PREFIX =
  "[learning-scientist memory] Current project memory for this conversation. It supersedes every earlier [learning-scientist memory] message.";

export const AGY_SUPERSEDE_NOTICE =
  "[learning-scientist memory] No project memory applies now. Every earlier [learning-scientist memory] message in this conversation is superseded.";

export interface AgyHookRuntimeBinding extends TrustedHostBinding {
  readonly versionAssessment: HostVersionAssessmentV1;
  readonly agyDataDir: string;
  readonly stateDir: string;
  readonly contextBudgetBytes?: number;
  readonly tagTable?: boolean;
  readonly textPrefetch?: boolean;
}

export interface AgyHookRuntimeResult {
  readonly stdout: string;
  readonly reason: string;
  readonly receiptReason: string | null;
  readonly receiptIds: readonly string[];
  readonly skipped: Readonly<Record<string, number>>;
  readonly deliveryId: string | null;
  readonly textPrefetchCount?: number;
  readonly textPrefetchBytes?: number;
}

export interface AgyHookRuntime {
  onPreInvocation(payload: unknown): AgyHookRuntimeResult;
  onStop(payload: unknown): AgyHookRuntimeResult;
  readonly userTurn: UserTurnCapability;
  readonly toolExecution: ToolExecutionCapability;
}

interface CommonValidatedPayload {
  readonly obj: Record<string, unknown>;
  readonly conversationId: string;
  readonly stateLoad:
    | { readonly status: "ok"; readonly state: AgyConversationState }
    | { readonly status: "missing" };
}

interface ReceiptPhaseResult {
  readonly reason: string;
  readonly receiptIds: readonly string[];
  readonly skipped: Readonly<Record<string, number>>;
  readonly nextScanFrom: number;
}

type ReadOnlyAuthResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

const QUIET_JSON = "{}";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function resolveContextBudgetBytes(raw: unknown): number {
  return clampContextBudgetBytes(raw);
}

function encodeAgyInject(text: string): string {
  return JSON.stringify({
    injectSteps: [
      {
        systemMessage: {
          systemMessage: text,
        },
      },
    ],
  });
}

function quietRuntimeResult(
  reason: string,
  receiptReason: string | null = null,
  receiptIds: readonly string[] = [],
  skipped: Readonly<Record<string, number>> = {},
): AgyHookRuntimeResult {
  return {
    stdout: QUIET_JSON,
    reason,
    receiptReason,
    receiptIds,
    skipped,
    deliveryId: null,
  };
}

export function agyTurnKey(conversationId: string, initialNumSteps: number): string {
  return `agy:${conversationId}:${initialNumSteps}`;
}

export function agyDeliveryId(conversationId: string, initialNumSteps: number): string {
  const digest = syncCanonicalSha256({ host: "agy", conversationId, initialNumSteps });
  const hex = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
  return `dlv-agy-${hex.slice(0, 32)}`;
}

export function agyReceiptEventId(conversationId: string, stepIndex: number): string {
  return `agy:${conversationId}:${stepIndex}`;
}

function isSupersedeEligibleReason(
  reason: string,
): reason is "no_context" | "no_authorized_notebook" | "grant_revoked" | "principal_mismatch" {
  return (
    reason === "no_context" ||
    reason === "no_authorized_notebook" ||
    reason === "grant_revoked" ||
    reason === "principal_mismatch"
  );
}

function hasActiveMemoryFingerprint(lastFingerprint: string | null): boolean {
  return typeof lastFingerprint === "string" && lastFingerprint.startsWith("sha256:");
}

function checkReadOnlyAuthorization(
  binding: AgyHookRuntimeBinding,
  expectedPrincipal: string,
  nowMs: number,
): ReadOnlyAuthResult {
  const opened = openAuthorizedWorkspaceKernelReadOnly(binding.workspace, {
    observation: binding.workspaceObservation,
    nowMs,
  });
  if (opened.status === "blank") {
    return { ok: false, reason: "no_authorized_notebook" };
  }
  if (opened.status === "revoked") {
    if (opened.grantPrincipal !== expectedPrincipal) {
      return { ok: false, reason: "principal_mismatch" };
    }
    return { ok: false, reason: "grant_revoked" };
  }
  if (opened.status !== "ok") {
    return { ok: false, reason: `unavailable:${opened.reason}` };
  }

  const handle = opened.handle;
  try {
    const effectiveGrantId = binding.grantId ?? handle.grant.grantId;
    const effectiveGen = binding.grantGeneration ?? handle.grant.generation;
    const grantRec = handle.repo.getGrant(effectiveGrantId);
    if (!grantRec) {
      return { ok: false, reason: "no_authorized_notebook" };
    }
    if (grantRec.principal !== expectedPrincipal) {
      return { ok: false, reason: "principal_mismatch" };
    }
    if (
      grantRec.state !== "active" ||
      grantRec.generation !== effectiveGen ||
      !handle.repo.isSourceGrantActive(effectiveGrantId, effectiveGen, nowMs, {
        projectNamespace: handle.projectNamespace,
      })
    ) {
      return { ok: false, reason: "grant_revoked" };
    }
    return { ok: true };
  } finally {
    handle.close();
  }
}

function validateCommonInput(
  rawPayload: unknown,
  binding: AgyHookRuntimeBinding,
):
  | { readonly ok: true; readonly data: CommonValidatedPayload }
  | { readonly ok: false; readonly result: AgyHookRuntimeResult } {
  // W-1 step 1: version matrix check.
  if (binding.versionAssessment.status !== "supported") {
    return { ok: false, result: quietRuntimeResult("unsupported_version") };
  }

  // W-1 step 2: payload must be a JSON object.
  let parsed: unknown = rawPayload;
  if (typeof rawPayload === "string") {
    try {
      parsed = JSON.parse(rawPayload);
    } catch {
      return { ok: false, result: quietRuntimeResult("invalid_input") };
    }
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, result: quietRuntimeResult("invalid_input") };
  }

  // W-1 step 3: conversationId must pass isValidHostId.
  const conversationId = parsed.conversationId;
  if (!isValidHostId(conversationId)) {
    return { ok: false, result: quietRuntimeResult("invalid_input") };
  }

  // W-1 step 4: workspacePaths must have exactly one element matching config workspace realpath.
  const wp = parsed.workspacePaths;
  if (!Array.isArray(wp) || wp.length !== 1 || !isNonEmptyAbsolutePath(wp[0])) {
    return { ok: false, result: quietRuntimeResult("workspace_mismatch") };
  }
  try {
    const realBoundWorkspace = realpathSync(binding.workspace);
    const realIncomingWorkspace = realpathSync(wp[0]);
    if (realIncomingWorkspace !== realBoundWorkspace) {
      return { ok: false, result: quietRuntimeResult("workspace_mismatch") };
    }
  } catch {
    return { ok: false, result: quietRuntimeResult("workspace_mismatch") };
  }

  // W-1 step 5: conversation state file must be readable or missing (S-2).
  const stateLoad = loadAgyConversationState(binding.stateDir, conversationId);
  if (stateLoad.status === "invalid") {
    return { ok: false, result: quietRuntimeResult("state_invalid") };
  }

  return {
    ok: true,
    data: {
      obj: parsed,
      conversationId,
      stateLoad,
    },
  };
}

export function createAgyHookRuntime(binding: AgyHookRuntimeBinding): AgyHookRuntime {
  const caps = createTrustedHostCapabilities(binding);
  const expectedPrincipal = binding.authenticatedPrincipal.trim();
  const hasExplicitBudget =
    typeof binding.contextBudgetBytes === "number" && Number.isFinite(binding.contextBudgetBytes);
  const contextBudget = resolveContextBudgetBytes(binding.contextBudgetBytes);
  const useSoftBudget = !hasExplicitBudget;

  const runReceiptPhase = (
    payloadObj: Record<string, unknown>,
    conversationId: string,
    scanFrom: number,
    nowMs: number,
  ): ReceiptPhaseResult => {
    // R-2: Exact transcript path and format verification; R-2 failures keep scanFrom unchanged.
    const readRes = readAgyTranscript(
      payloadObj.transcriptPath,
      binding.agyDataDir,
      conversationId,
    );
    if (!readRes.ok) {
      return {
        reason: readRes.reason,
        receiptIds: [],
        skipped: {},
        nextScanFrom: scanFrom,
      };
    }

    // R-3..R-5 & R-6a: Scan steps >= scanFrom and advance cursor whenever R-2 passes.
    const scanned = scanAgyTranscript(readRes.rows, scanFrom);
    const skipped: Record<string, number> = { ...scanned.skipped };
    const bumpSkipped = (reason: string): void => {
      skipped[reason] = (skipped[reason] ?? 0) + 1;
    };
    const nextScanFrom = Math.max(scanFrom, scanned.maxStepIndex + 1);

    // R-6 & R-6a: Read-only workspace check after scan; on auth failure, mint nothing,
    // never provision, and still return nextScanFrom so scanned results are never minted later.
    const auth = checkReadOnlyAuthorization(binding, expectedPrincipal, nowMs);
    if (!auth.ok) {
      return {
        reason: auth.reason,
        receiptIds: [],
        skipped,
        nextScanFrom,
      };
    }

    if (scanned.candidates.length === 0) {
      return {
        reason: "no_new_results",
        receiptIds: [],
        skipped,
        nextScanFrom,
      };
    }

    const receiptIds: string[] = [];
    for (let i = 0; i < scanned.candidates.length; i += 1) {
      const candidate = scanned.candidates[i]!;
      const eventId = agyReceiptEventId(conversationId, candidate.stepIndex);
      const outputExcerpt = codexOutputExcerpt(candidate.output);
      const minted = caps.toolExecution.mintExecutionReceipt({
        eventId,
        command: candidate.command,
        exitCode: candidate.exitCode,
        outputExcerpt,
      });

      if (minted.accepted && minted.receiptId !== null) {
        receiptIds.push(minted.receiptId);
        continue;
      }

      if (minted.reason === "duplicate_receipt_event_id") {
        const sidecar = loadM2Sidecar(binding.workspace);
        const expectedReceiptId = `receipt-${eventId}`;
        const existing = (sidecar.executionReceipts ?? []).find(
          (r) => r.eventId === eventId || r.receiptId === expectedReceiptId,
        );
        if (
          existing &&
          existing.mintedByChannel === "tool_execution" &&
          existing.command === candidate.command.trim() &&
          existing.exitCode === candidate.exitCode &&
          existing.outputExcerpt === outputExcerpt
        ) {
          bumpSkipped("already_minted");
        } else {
          bumpSkipped("receipt_event_conflict");
        }
        continue;
      }

      bumpSkipped(minted.reason);
    }

    return {
      reason: receiptIds.length > 0 ? "minted" : "none_minted",
      receiptIds,
      skipped,
      nextScanFrom,
    };
  };

  return {
    userTurn: caps.userTurn,
    toolExecution: caps.toolExecution,

    onPreInvocation(rawPayload: unknown): AgyHookRuntimeResult {
      try {
        const common = validateCommonInput(rawPayload, binding);
        if (!common.ok) {
          return common.result;
        }
        const { obj, conversationId, stateLoad } = common.data;

        // W-2: PreInvocation-specific fields.
        const invocationNum = obj.invocationNum;
        const initialNumSteps = obj.initialNumSteps;
        const lastUserInput = obj.lastUserInput;
        if (
          !isNonNegativeInt(invocationNum) ||
          !isNonNegativeInt(initialNumSteps) ||
          typeof lastUserInput !== "string"
        ) {
          return quietRuntimeResult("invalid_input");
        }

        const nowMs = binding.now ? binding.now() : Date.now();
        const wasMissing = stateLoad.status === "missing";
        const prevScanFrom = wasMissing ? -1 : stateLoad.state.scanFrom;
        const prevFingerprint = wasMissing ? null : stateLoad.state.lastFingerprint;

        // W-3 & R-1: Receipt phase runs first.
        let receiptReason: string;
        let receiptIds: readonly string[];
        let skipped: Readonly<Record<string, number>>;
        let nextScanFrom: number;

        if (wasMissing) {
          receiptReason = "cursor_initialized";
          receiptIds = [];
          skipped = {};
          nextScanFrom = initialNumSteps;
        } else {
          const receiptRes = runReceiptPhase(
            obj,
            conversationId,
            stateLoad.state.scanFrom,
            nowMs,
          );
          receiptReason = receiptRes.reason;
          receiptIds = receiptRes.receiptIds;
          skipped = receiptRes.skipped;
          nextScanFrom = receiptRes.nextScanFrom;
        }

        const baseState: AgyConversationState = {
          schemaVersion: 1,
          conversationId,
          lastFingerprint: prevFingerprint,
          scanFrom: nextScanFrom,
        };
        const cursorChanged = wasMissing || nextScanFrom !== prevScanFrom;

        const persistNonInjectState = (): void => {
          if (cursorChanged) {
            saveAgyConversationState(binding.stateDir, baseState);
          }
        };

        // W-3: Only invocationNum === 0 may inject.
        if (invocationNum !== 0) {
          persistNonInjectState();
          return quietRuntimeResult("not_turn_start", receiptReason, receiptIds, skipped);
        }

        const maybeSupersedeOrQuiet = (
          cause: "no_context" | "no_authorized_notebook" | "grant_revoked" | "principal_mismatch",
        ): AgyHookRuntimeResult => {
          if (hasActiveMemoryFingerprint(prevFingerprint)) {
            const supersededState: AgyConversationState = {
              schemaVersion: 1,
              conversationId,
              lastFingerprint: "none",
              scanFrom: nextScanFrom,
            };
            // W-9: Persist state before injecting supersede notice.
            if (!saveAgyConversationState(binding.stateDir, supersededState).ok) {
              return quietRuntimeResult(
                "state_write_failed",
                receiptReason,
                receiptIds,
                skipped,
              );
            }
            return {
              stdout: encodeAgyInject(AGY_SUPERSEDE_NOTICE),
              reason: `superseded_notice:${cause}`,
              receiptReason,
              receiptIds,
              skipped,
              deliveryId: null,
            };
          }
          persistNonInjectState();
          return quietRuntimeResult(cause, receiptReason, receiptIds, skipped);
        };

        // W-4: Read-only workspace authorization check.
        const auth = checkReadOnlyAuthorization(binding, expectedPrincipal, nowMs);
        if (!auth.ok) {
          if (isSupersedeEligibleReason(auth.reason)) {
            return maybeSupersedeOrQuiet(auth.reason);
          }
          persistNonInjectState();
          return quietRuntimeResult(auth.reason, receiptReason, receiptIds, skipped);
        }

        // W-5: Compute packet budget after prefix and newline separator.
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
        const prefixBytes = Buffer.byteLength(AGY_MEMORY_PREFIX, "utf8");
        const packetBudget = effectiveContextBudget - prefixBytes - 1;
        if (packetBudget <= 0) {
          persistNonInjectState();
          return quietRuntimeResult(
            "context_budget_exceeded",
            receiptReason,
            receiptIds,
            skipped,
          );
        }

        // W-4: Compile delivery-only host packet (no prompt echo).
        const hasPrompt = lastUserInput.trim().length > 0;
        const promptBytes = hasPrompt ? Buffer.byteLength(lastUserInput, "utf8") : 0;
        const textPrefetchEnabled = binding.textPrefetch === true;
        const notesBudget = textPrefetchEnabled
          ? Math.max(0, packetBudget - RETRIEVED_NOTES_LINE_RESERVE_BYTES)
          : packetBudget;
        const compileBudgetBytes = notesBudget + (hasPrompt ? promptBytes + 1 : 0);
        const softPacketBudget = Math.max(0, effectiveSoftBudget - prefixBytes - 1);
        const softNotesBudget = textPrefetchEnabled
          ? Math.max(0, softPacketBudget - RETRIEVED_NOTES_LINE_RESERVE_BYTES)
          : softPacketBudget;
        const tags = recallTagsForPrompt(lastUserInput);
        const turnId = agyTurnKey(conversationId, initialNumSteps);
        const deliveryId = agyDeliveryId(conversationId, initialNumSteps);

        const includeTagTable = binding.tagTable === true && userRecallSettings.tagTable;
        const turnExec = runHookTurnWithTextSupplement(
          {
            workspace: binding.workspace,
            latest: lastUserInput,
            tags,
            turnId,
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
          persistNonInjectState();
          return quietRuntimeResult(
            ht.reason ?? ht.status,
            receiptReason,
            receiptIds,
            skipped,
          );
        }
        if (ht.status === "conflict") {
          persistNonInjectState();
          return quietRuntimeResult(
            "turn_payload_conflict",
            receiptReason,
            receiptIds,
            skipped,
          );
        }
        if (ht.status !== "ready") {
          persistNonInjectState();
          return quietRuntimeResult(
            `${ht.status}:${ht.reason ?? "unknown"}`,
            receiptReason,
            receiptIds,
            skipped,
          );
        }

        const rawSent = ht.sent ?? [];
        const withoutPrompt =
          hasPrompt && rawSent.length > 0 && rawSent[rawSent.length - 1] === lastUserInput
            ? rawSent.slice(0, -1)
            : [...rawSent];

        const notesContext = withoutPrompt
          .join("\n")
          .split("\n")
          .filter((line) => line.trim().length > 0)
          .join("\n");

        if (notesContext.length > 0 && Buffer.byteLength(notesContext, "utf8") > packetBudget) {
          persistNonInjectState();
          return quietRuntimeResult(
            "context_budget_exceeded",
            receiptReason,
            receiptIds,
            skipped,
          );
        }

        const composed = composeHookInjection({
          notesContext,
          tagCatalogue: ht.tagCatalogue,
          budgetBytes: useSoftBudget ? softPacketBudget : packetBudget,
          ...(useSoftBudget ? { tagTableMaxBytes: HOOK_SOFT_TAG_TABLE_MAX_BYTES } : {}),
          includeTagTable,
          ...(textPrefetchEnabled ? { includeRetrievedNotesLine: true } : {}),
          workspace: binding.workspace,
          principal: expectedPrincipal,
          workspaceObservation: binding.workspaceObservation,
          nowMs,
        });

        if (composed.reason === "no_context") {
          return maybeSupersedeOrQuiet("no_context");
        }

        const packet = composed.text;
        const fullText = `${AGY_MEMORY_PREFIX}\n${packet}`;
        // W-5: Explicit final byte budget check.
        if (Buffer.byteLength(fullText, "utf8") > effectiveContextBudget) {
          persistNonInjectState();
          return quietRuntimeResult(
            "context_budget_exceeded",
            receiptReason,
            receiptIds,
            skipped,
          );
        }

        // W-6: Fingerprint deduplication.
        const fp = packetFingerprint(packet);
        if (prevFingerprint === fp) {
          persistNonInjectState();
          return quietRuntimeResult("unchanged_context", receiptReason, receiptIds, skipped);
        }

        // W-9: Persist state before injecting; suppress injection on write failure.
        const nextState: AgyConversationState = {
          schemaVersion: 1,
          conversationId,
          lastFingerprint: fp,
          scanFrom: nextScanFrom,
        };
        if (!saveAgyConversationState(binding.stateDir, nextState).ok) {
          return quietRuntimeResult("state_write_failed", receiptReason, receiptIds, skipped);
        }

        return {
          stdout: encodeAgyInject(fullText),
          reason: composed.reason,
          receiptReason,
          receiptIds,
          skipped,
          deliveryId: composed.reason === "injected" ? deliveryId : null,
          ...(textPrefetchEnabled
            ? {
                textPrefetchCount: turnExec.textPrefetchCount ?? 0,
                textPrefetchBytes: turnExec.textPrefetchBytes ?? 0,
              }
            : {}),
        };
      } catch {
        return quietRuntimeResult("internal_error");
      }
    },

    onStop(rawPayload: unknown): AgyHookRuntimeResult {
      try {
        const common = validateCommonInput(rawPayload, binding);
        if (!common.ok) {
          return common.result;
        }
        const { obj, conversationId, stateLoad } = common.data;

        // R-1: Stop without an existing cursor does nothing and writes nothing.
        if (stateLoad.status === "missing") {
          return quietRuntimeResult("no_cursor", "no_cursor");
        }

        const nowMs = binding.now ? binding.now() : Date.now();
        const receiptRes = runReceiptPhase(
          obj,
          conversationId,
          stateLoad.state.scanFrom,
          nowMs,
        );

        if (receiptRes.nextScanFrom !== stateLoad.state.scanFrom) {
          saveAgyConversationState(binding.stateDir, {
            schemaVersion: 1,
            conversationId,
            lastFingerprint: stateLoad.state.lastFingerprint,
            scanFrom: receiptRes.nextScanFrom,
          });
        }

        return quietRuntimeResult(
          receiptRes.reason,
          receiptRes.reason,
          receiptRes.receiptIds,
          receiptRes.skipped,
        );
      } catch {
        return quietRuntimeResult("internal_error");
      }
    },
  };
}
