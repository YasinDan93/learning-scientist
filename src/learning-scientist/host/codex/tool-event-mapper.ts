// r11 smoke S0 PostToolUse -> CodexToolExecutionEventV1 mapper (Spec §5 T-1..T-3).
// Reads exit_code and aggregated_output strictly from verified transcript JSONL; ignores tool_response.
// Zero regex literals (I-3).

import { readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute } from "node:path";
import { openAuthorizedWorkspaceKernelReadOnly } from "../../session/workspace-store.ts";
import type { WorkspaceObservation } from "../../store/types.ts";
import {
  isPathWithinWorkspace,
  isValidHostId,
  type CodexToolExecutionEventV1,
} from "./hook-runtime.ts";
import {
  isEqualOrWithin,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  isStrictlyWithin,
  normalizeForbiddenRoots,
  resolveParentAnchoredPath,
} from "./trusted-paths.ts";

export interface TranscriptRetryOptions {
  readonly attempts: number;
  readonly delayMs: number;
}

export interface MapCodexPostToolUseContext {
  readonly workspace: string;
  readonly codexHome: string;
  readonly forbiddenRoots: readonly string[];
  readonly transcriptRetry?: TranscriptRetryOptions;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly now?: () => number;
}

export type MapCodexPostToolUseResult =
  | { readonly ok: true; readonly event: CodexToolExecutionEventV1 }
  | { readonly ok: false; readonly reason: string };

const MAX_TRANSCRIPT_BYTES = 64 * 1024 * 1024;
const MAX_OUTPUT_EXCERPT_BYTES = 2048;
const DEFAULT_RETRY_ATTEMPTS = 5;
const DEFAULT_RETRY_DELAY_MS = 40;
const MIN_RETRY_ATTEMPTS = 1;
const MAX_RETRY_ATTEMPTS = 10;
const MIN_RETRY_DELAY_MS = 0;
const MAX_RETRY_DELAY_MS = 200;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function clampInt(raw: unknown, min: number, max: number, fallback: number): number {
  if (typeof raw !== "number" || !Number.isFinite(raw)) {
    return fallback;
  }
  const floored = Math.floor(raw);
  if (floored < min) return min;
  if (floored > max) return max;
  return floored;
}

function sleepSync(delayMs: number): void {
  if (delayMs <= 0) {
    return;
  }
  try {
    const view = new Int32Array(new SharedArrayBuffer(4));
    Atomics.wait(view, 0, 0, delayMs);
    return;
  } catch {
    const deadline = Date.now() + delayMs;
    while (Date.now() < deadline) {
      // Bounded fallback if SharedArrayBuffer is unavailable.
    }
  }
}

function sameJsonValue(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) {
    return true;
  }
  if (typeof a !== typeof b || a === null || b === null) {
    return false;
  }
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) {
      return false;
    }
    for (let i = 0; i < a.length; i += 1) {
      if (!sameJsonValue(a[i], b[i])) {
        return false;
      }
    }
    return true;
  }
  if (typeof a === "object" && typeof b === "object") {
    const recA = a as Record<string, unknown>;
    const recB = b as Record<string, unknown>;
    const keysA = Object.keys(recA);
    const keysB = Object.keys(recB);
    if (keysA.length !== keysB.length) {
      return false;
    }
    for (const key of keysA) {
      if (!Object.prototype.hasOwnProperty.call(recB, key)) {
        return false;
      }
      if (!sameJsonValue(recA[key], recB[key])) {
        return false;
      }
    }
    return true;
  }
  return false;
}

function sameMatchedCommandItem(a: Record<string, unknown>, b: Record<string, unknown>): boolean {
  return (
    Object.is(a.exit_code, b.exit_code) &&
    Object.is(a.status, b.status) &&
    Object.is(a.aggregated_output, b.aggregated_output) &&
    sameJsonValue(a.command, b.command)
  );
}

function findMatchingCommandItems(
  content: string,
  sessionId: string,
  turnId: string,
  callId: string,
): Record<string, unknown>[] {
  const matches: Record<string, unknown>[] = [];
  const lines = content.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length === 0) {
      continue;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      continue;
    }
    if (!isPlainObject(parsed) || parsed.type !== "event_msg") {
      continue;
    }
    const payload = parsed.payload;
    if (!isPlainObject(payload) || payload.type !== "item_completed") {
      continue;
    }
    if (payload.thread_id !== sessionId || payload.turn_id !== turnId) {
      continue;
    }
    const item = payload.item;
    if (!isPlainObject(item) || item.type !== "CommandExecution" || item.id !== callId) {
      continue;
    }
    matches.push(item);
  }
  return matches;
}

export function codexOutputExcerpt(text: string): string {
  if (Buffer.byteLength(text, "utf8") <= MAX_OUTPUT_EXCERPT_BYTES) {
    return text;
  }
  let byteCount = 0;
  let endIndex = 0;
  for (const ch of text) {
    const chBytes = Buffer.byteLength(ch, "utf8");
    if (byteCount + chBytes > MAX_OUTPUT_EXCERPT_BYTES) {
      break;
    }
    byteCount += chBytes;
    endIndex += ch.length;
  }
  return text.slice(0, endIndex);
}

export function mapCodexPostToolUse(
  stdinText: string,
  ctx: MapCodexPostToolUseContext,
): MapCodexPostToolUseResult {
  // Step 1: JSON object with hook_event_name === "PostToolUse".
  if (typeof stdinText !== "string") {
    return { ok: false, reason: "invalid_tool_event" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdinText);
  } catch {
    return { ok: false, reason: "invalid_tool_event" };
  }
  if (!isPlainObject(parsed) || parsed.hook_event_name !== "PostToolUse") {
    return { ok: false, reason: "invalid_tool_event" };
  }

  // Step 2: Case-sensitive tool_name === "Bash".
  if (parsed.tool_name !== "Bash") {
    return { ok: false, reason: "unsupported_tool" };
  }

  // Step 3: Strict host IDs for session_id, turn_id, tool_use_id.
  const sessionId = parsed.session_id;
  const turnId = parsed.turn_id;
  const callId = parsed.tool_use_id;
  if (!isValidHostId(sessionId) || !isValidHostId(turnId) || !isValidHostId(callId)) {
    return { ok: false, reason: "invalid_tool_event" };
  }

  // Step 4: tool_input object with non-blank string command.
  const toolInput = parsed.tool_input;
  if (
    !isPlainObject(toolInput) ||
    typeof toolInput.command !== "string" ||
    toolInput.command.trim().length === 0
  ) {
    return { ok: false, reason: "invalid_tool_event" };
  }
  const command = toolInput.command;

  // Step 5: cwd must be bound workspace or descendant.
  const cwd = parsed.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || !isPathWithinWorkspace(cwd, ctx.workspace)) {
    return { ok: false, reason: "cwd_outside_workspace" };
  }

  // Step 6: Blank workspace never provisions or creates files (RG-1 read-only check).
  const nowMs = ctx.now ? ctx.now() : Date.now();
  const opened = openAuthorizedWorkspaceKernelReadOnly(ctx.workspace, {
    observation: ctx.workspaceObservation,
    nowMs,
  });
  if (opened.status === "ok") {
    opened.handle.close();
  } else if (opened.status === "blank") {
    return { ok: false, reason: "no_authorized_notebook" };
  }

  // Step 7: transcript_path must be absolute non-empty string whose realpath succeeds.
  const transcriptPath = parsed.transcript_path;
  if (!isNonEmptyAbsolutePath(transcriptPath)) {
    return { ok: false, reason: "transcript_unavailable" };
  }
  let realTranscript: string;
  try {
    realTranscript = realpathSync(transcriptPath);
  } catch {
    return { ok: false, reason: "transcript_unavailable" };
  }

  // Step 8: transcript realpath must be strictly within CODEX_HOME and outside workspace / forbiddenRoots.
  let realCodexHome: string;
  let realWorkspace: string;
  try {
    realCodexHome = realpathSync(ctx.codexHome);
    realWorkspace = realpathSync(ctx.workspace);
  } catch {
    return { ok: false, reason: "transcript_untrusted" };
  }
  const normalizedForbidden = normalizeForbiddenRoots(ctx.forbiddenRoots);
  const anchoredTranscript = resolveParentAnchoredPath(transcriptPath);
  if (
    !isStrictlyWithin(realTranscript, realCodexHome) ||
    isEqualOrWithin(realTranscript, realWorkspace) ||
    isPathInAnyRoot(realTranscript, normalizedForbidden) ||
    anchoredTranscript === null ||
    !isStrictlyWithin(anchoredTranscript, realCodexHome) ||
    isEqualOrWithin(anchoredTranscript, realWorkspace) ||
    isPathInAnyRoot(anchoredTranscript, normalizedForbidden)
  ) {
    return { ok: false, reason: "transcript_untrusted" };
  }

  // Step 9 & 10: Regular file check and 64 MiB upper bound.
  let initialStat;
  try {
    initialStat = statSync(realTranscript);
  } catch {
    return { ok: false, reason: "transcript_unavailable" };
  }
  if (!initialStat.isFile()) {
    return { ok: false, reason: "transcript_unavailable" };
  }
  if (initialStat.size > MAX_TRANSCRIPT_BYTES) {
    return { ok: false, reason: "transcript_too_large" };
  }

  // Step 11: Line scan with clamped retries.
  const attempts = clampInt(
    ctx.transcriptRetry?.attempts,
    MIN_RETRY_ATTEMPTS,
    MAX_RETRY_ATTEMPTS,
    DEFAULT_RETRY_ATTEMPTS,
  );
  const delayMs = clampInt(
    ctx.transcriptRetry?.delayMs,
    MIN_RETRY_DELAY_MS,
    MAX_RETRY_DELAY_MS,
    DEFAULT_RETRY_DELAY_MS,
  );

  let matches: Record<string, unknown>[] = [];
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      let retryStat;
      try {
        retryStat = statSync(realTranscript);
      } catch {
        return { ok: false, reason: "transcript_unavailable" };
      }
      if (!retryStat.isFile()) {
        return { ok: false, reason: "transcript_unavailable" };
      }
      if (retryStat.size > MAX_TRANSCRIPT_BYTES) {
        return { ok: false, reason: "transcript_too_large" };
      }
    }
    let content: string;
    try {
      content = readFileSync(realTranscript, "utf8");
    } catch {
      return { ok: false, reason: "transcript_unavailable" };
    }
    matches = findMatchingCommandItems(content, sessionId, turnId, callId);
    if (matches.length > 0) {
      break;
    }
    if (attempt + 1 < attempts && delayMs > 0) {
      sleepSync(delayMs);
    }
  }

  if (matches.length === 0) {
    return { ok: false, reason: "tool_result_unavailable" };
  }

  // Step 12: Multiple matching items must agree completely on exit_code, status, aggregated_output, command.
  const first = matches[0]!;
  for (let i = 1; i < matches.length; i += 1) {
    if (!sameMatchedCommandItem(first, matches[i]!)) {
      return { ok: false, reason: "transcript_ambiguous" };
    }
  }

  // Step 13: Valid terminal status, integer exit_code, string aggregated_output.
  if (
    (first.status !== "completed" && first.status !== "failed") ||
    typeof first.exit_code !== "number" ||
    !Number.isInteger(first.exit_code) ||
    typeof first.aggregated_output !== "string"
  ) {
    return { ok: false, reason: "tool_result_unavailable" };
  }

  // Step 14: item.command must be non-empty string[] whose last element equals tool_input.command.
  const itemCommand = first.command;
  if (
    !Array.isArray(itemCommand) ||
    itemCommand.length === 0 ||
    !itemCommand.every((part) => typeof part === "string") ||
    itemCommand[itemCommand.length - 1] !== command
  ) {
    return { ok: false, reason: "transcript_mismatch" };
  }

  return {
    ok: true,
    event: {
      schemaVersion: 1,
      sessionId,
      turnId,
      callId,
      command,
      exitCode: first.exit_code,
      outputExcerpt: codexOutputExcerpt(first.aggregated_output),
    },
  };
}
