// r11 N5a read-only command-line recall (Spec §5).
// Shares runRecallPipeline with MCP ls_recall; usable from agent environments without confirmation.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { DEFAULT_CONTEXT_BYTES } from "../../domain/delivery-snapshot.ts";
import { runRecallPipeline } from "../session/recall-pipeline.ts";
import { trustedStorageRoot, withLearningStorage } from "../session/storage-locator.ts";
import type { CliCommandOutput } from "./install.ts";
import {
  formatJsonStdout,
  hasUnsafeChar,
  resolveStorageContext,
  validatePrincipal,
  validateTags,
  validateWorkspace,
  type MemoryCommandBaseInput,
} from "./memory.ts";

export interface RecallCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
  readonly principal: string;
  readonly query?: string;
  readonly tags?: string;
  readonly expand?: string;
}

const FORBIDDEN_MARKERS: readonly string[] = Object.freeze([
  "MEMORY_ENTRY_META_JSON:",
  "MEMORY_ENTRY_HEADER_JSON:",
]);

function hasForbiddenMarker(value: string): boolean {
  for (let i = 0; i < FORBIDDEN_MARKERS.length; i += 1) {
    if (value.includes(FORBIDDEN_MARKERS[i]!)) {
      return true;
    }
  }
  return false;
}

function recallUsageError(code: string): CliCommandOutput {
  return {
    exitCode: 2,
    stdout: formatJsonStdout({ action: "recall", error: code }),
    stderr: `learning-scientist recall: ${code}\n`,
  };
}

export function runRecallCommand(input: RecallCommandInput): CliCommandOutput {
  const realWorkspace = validateWorkspace(input.workspace);
  if (realWorkspace === null) {
    return recallUsageError("workspace_invalid");
  }

  const principal = validatePrincipal(input.principal);
  if (principal === null) {
    return recallUsageError("principal_invalid");
  }

  if (input.query === undefined && input.tags === undefined && input.expand === undefined) {
    return recallUsageError("recall_filter_required");
  }

  let effectiveQuery = "";
  if (input.query !== undefined) {
    if (
      typeof input.query !== "string" ||
      input.query.length < 1 ||
      input.query.length > 4096 ||
      input.query.trim().length === 0 ||
      hasUnsafeChar(input.query)
    ) {
      return recallUsageError("query_invalid");
    }
    effectiveQuery = input.query;
  }

  let parsedTags: readonly string[] | undefined;
  if (input.tags !== undefined) {
    const validated = validateTags(input.tags);
    if (validated === null || validated.length === 0) {
      return recallUsageError("tags_invalid");
    }
    for (let i = 0; i < validated.length; i += 1) {
      if (hasForbiddenMarker(validated[i]!)) {
        return recallUsageError("tags_invalid");
      }
    }
    parsedTags = validated;
  }

  let expand: string | undefined;
  if (input.expand !== undefined) {
    if (
      typeof input.expand !== "string" ||
      input.expand.length < 1 ||
      input.expand.length > 128 ||
      input.expand.trim() !== input.expand ||
      hasUnsafeChar(input.expand) ||
      hasForbiddenMarker(input.expand)
    ) {
      return recallUsageError("expand_invalid");
    }
    expand = input.expand;
  }

  const { lsHome, forbiddenRoots, nowMs } = resolveStorageContext(input);
  if (trustedStorageRoot({ root: lsHome, forbiddenRoots }, realWorkspace) === null) {
    return recallUsageError("storage_root_invalid");
  }

  try {
    const recalled = withLearningStorage({ root: lsHome, forbiddenRoots }, () =>
      runRecallPipeline({
        workspace: realWorkspace,
        principal,
        query: effectiveQuery,
        ...(parsedTags !== undefined ? { tags: parsedTags } : {}),
        ...(expand !== undefined ? { expand } : {}),
        budgetBytes: DEFAULT_CONTEXT_BYTES,
        deliveryPrefix: "cli",
        nowMs,
      }),
    );
    return {
      exitCode: 0,
      stdout: formatJsonStdout(recalled.structuredContent),
      stderr: "",
    };
  } catch {
    return {
      exitCode: 1,
      stdout: formatJsonStdout({ status: "internal_error" }),
      stderr: "learning-scientist recall: internal_error\n",
    };
  }
}
