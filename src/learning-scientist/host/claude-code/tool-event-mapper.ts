// r11 H1 Claude Code PostToolUse / PostToolUseFailure -> ClaudeToolExecutionEventV1 mapper (Spec §4 T-1..T-8).
// Uses hook stdin fields strictly; never reads session logs.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { isAbsolute } from "node:path";
import { openAuthorizedWorkspaceKernelReadOnly } from "../../session/workspace-store.ts";
import type { WorkspaceObservation } from "../../store/types.ts";
import { isPathWithinWorkspace, isValidHostId } from "../codex/hook-runtime.ts";
import { codexOutputExcerpt } from "../codex/tool-event-mapper.ts";

export interface ClaudeToolExecutionEventV1 {
  readonly schemaVersion: 1;
  readonly sessionId: string;
  readonly promptId: string;
  readonly callId: string;
  readonly command: string;
  readonly exitCode: number;
  readonly outputExcerpt: string;
}

export interface MapClaudeToolEventContext {
  readonly workspace: string;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly now?: () => number;
}

export type MapClaudeToolEventResult =
  | { readonly ok: true; readonly event: ClaudeToolExecutionEventV1 }
  | { readonly ok: false; readonly reason: string };

const EXIT_CODE_PREFIX = "Exit code ";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function parseClaudeFailureError(
  errorText: unknown,
): { readonly ok: true; readonly exitCode: number; readonly output: string } | { readonly ok: false } {
  if (typeof errorText !== "string") {
    return { ok: false };
  }
  const nlIdx = errorText.indexOf("\n");
  const firstLine = nlIdx >= 0 ? errorText.slice(0, nlIdx) : errorText;
  const rest = nlIdx >= 0 ? errorText.slice(nlIdx + 1) : "";

  if (!firstLine.startsWith(EXIT_CODE_PREFIX)) {
    return { ok: false };
  }
  const digits = firstLine.slice(EXIT_CODE_PREFIX.length);
  if (digits.length < 1 || digits.length > 3) {
    return { ok: false };
  }
  if (digits.charCodeAt(0) === 0x30) {
    return { ok: false };
  }
  for (let i = 0; i < digits.length; i += 1) {
    const code = digits.charCodeAt(i);
    if (code < 0x30 || code > 0x39) {
      return { ok: false };
    }
  }
  const code = Number(digits);
  if (!Number.isInteger(code) || code < 1 || code > 255) {
    return { ok: false };
  }
  return { ok: true, exitCode: code, output: rest };
}

export function mapClaudeToolEvent(
  stdinText: string,
  ctx: MapClaudeToolEventContext,
): MapClaudeToolEventResult {
  // T-1: JSON object with hook_event_name PostToolUse or PostToolUseFailure.
  if (typeof stdinText !== "string") {
    return { ok: false, reason: "invalid_tool_event" };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdinText);
  } catch {
    return { ok: false, reason: "invalid_tool_event" };
  }
  if (
    !isPlainObject(parsed) ||
    (parsed.hook_event_name !== "PostToolUse" && parsed.hook_event_name !== "PostToolUseFailure")
  ) {
    return { ok: false, reason: "invalid_tool_event" };
  }
  const hookEventName = parsed.hook_event_name;

  // T-2: Case-sensitive tool_name === "Bash".
  if (parsed.tool_name !== "Bash") {
    return { ok: false, reason: "unsupported_tool" };
  }

  // T-3: Strict host IDs and non-blank command.
  const sessionId = parsed.session_id;
  const promptId = parsed.prompt_id;
  const callId = parsed.tool_use_id;
  const toolInput = parsed.tool_input;
  if (
    !isValidHostId(sessionId) ||
    !isValidHostId(promptId) ||
    !isValidHostId(callId) ||
    !isPlainObject(toolInput) ||
    typeof toolInput.command !== "string" ||
    toolInput.command.trim().length === 0
  ) {
    return { ok: false, reason: "invalid_tool_event" };
  }
  const command = toolInput.command;

  // T-4: Background commands have no final exit status at hook invocation.
  if (toolInput.run_in_background === true) {
    return { ok: false, reason: "background_command" };
  }
  if (
    hookEventName === "PostToolUse" &&
    isPlainObject(parsed.tool_response) &&
    Object.prototype.hasOwnProperty.call(parsed.tool_response, "backgroundTaskId")
  ) {
    return { ok: false, reason: "background_command" };
  }

  // T-5: cwd must be absolute and inside bound workspace.
  const cwd = parsed.cwd;
  if (typeof cwd !== "string" || !isAbsolute(cwd) || !isPathWithinWorkspace(cwd, ctx.workspace)) {
    return { ok: false, reason: "cwd_outside_workspace" };
  }

  // T-6 / T-7: Extract exit code and raw output strictly by event kind.
  let exitCode: number;
  let rawOutput: string;
  if (hookEventName === "PostToolUse") {
    const resp = parsed.tool_response;
    if (!isPlainObject(resp) || typeof resp.stdout !== "string" || typeof resp.stderr !== "string") {
      return { ok: false, reason: "tool_result_unavailable" };
    }
    if (resp.interrupted !== false) {
      return { ok: false, reason: "interrupted" };
    }
    exitCode = 0;
    if (resp.stdout.length > 0 && resp.stderr.length > 0) {
      rawOutput = `${resp.stdout}\n${resp.stderr}`;
    } else if (resp.stdout.length > 0) {
      rawOutput = resp.stdout;
    } else if (resp.stderr.length > 0) {
      rawOutput = resp.stderr;
    } else {
      rawOutput = "";
    }
  } else {
    // T-7: PostToolUseFailure ignores tool_response completely.
    if (parsed.is_interrupt !== false) {
      return { ok: false, reason: "interrupted" };
    }
    const parsedErr = parseClaudeFailureError(parsed.error);
    if (!parsedErr.ok) {
      return { ok: false, reason: "exit_code_unavailable" };
    }
    exitCode = parsedErr.exitCode;
    rawOutput = parsedErr.output;
  }

  // T-8: Read-only probe so blank workspaces never provision or create files.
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

  return {
    ok: true,
    event: {
      schemaVersion: 1,
      sessionId,
      promptId,
      callId,
      command,
      exitCode,
      outputExcerpt: codexOutputExcerpt(rawOutput),
    },
  };
}
