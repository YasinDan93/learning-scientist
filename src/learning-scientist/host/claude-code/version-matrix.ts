// r11 O1.8 Claude Code version matrix (Spec §5 N-5).
// Compatible range check (>= 2.1.340 and < 3.0.0); zero regex literals; purely erasable TypeScript.

import type { HostVersionAssessmentV1 } from "../../../adapter-contract/contracts.ts";

export const CLAUDE_CODE_VERSION_MATRIX_REVISION = "claude-code-matrix-2026-12-10-v2";

export const SUPPORTED_CLAUDE_CODE_VERSIONS: readonly string[] = Object.freeze([
  "2.1.340",
]);

function parseStrictUint(part: string): number | null {
  if (part.length === 0) {
    return null;
  }
  if (part.length > 1 && part.charCodeAt(0) === 0x30) {
    return null;
  }
  for (let i = 0; i < part.length; i += 1) {
    const code = part.charCodeAt(i);
    if (code < 0x30 || code > 0x39) {
      return null;
    }
  }
  const value = Number(part);
  return Number.isSafeInteger(value) ? value : null;
}

function isSupportedClaudeCodeVersion(version: string): boolean {
  const parts = version.split(".");
  if (parts.length !== 3) {
    return false;
  }
  const major = parseStrictUint(parts[0]!);
  const minor = parseStrictUint(parts[1]!);
  const patch = parseStrictUint(parts[2]!);
  if (major === null || minor === null || patch === null) {
    return false;
  }
  return major === 2 && (minor > 1 || (minor === 1 && patch >= 340));
}

export function assessClaudeCodeVersion(version: unknown): HostVersionAssessmentV1 {
  if (typeof version !== "string") {
    return {
      matrixRevision: CLAUDE_CODE_VERSION_MATRIX_REVISION,
      status: "unsupported",
      version: null,
    };
  }
  if (isSupportedClaudeCodeVersion(version)) {
    return {
      matrixRevision: CLAUDE_CODE_VERSION_MATRIX_REVISION,
      status: "supported",
      version,
    };
  }
  return {
    matrixRevision: CLAUDE_CODE_VERSION_MATRIX_REVISION,
    status: "unsupported",
    version,
  };
}
