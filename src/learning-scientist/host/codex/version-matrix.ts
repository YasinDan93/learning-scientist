// r11 0.3.1 Codex CLI version matrix (Spec: r11-031-spec.md).
// Compatible range check (>= 0.174.0-alpha.17 and < 1.0.0); zero regex literals (I-3).

import type { HostVersionAssessmentV1 } from "../../../adapter-contract/contracts.ts";

export const CODEX_VERSION_MATRIX_REVISION = "codex-cli-matrix-2026-12-18-v3";

export const SUPPORTED_CODEX_CLI_VERSIONS: readonly string[] = Object.freeze([
  "0.174.0-alpha.17",
  "0.179.0-alpha.5.1",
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

function isSupportedCodexVersion(version: string): boolean {
  const dashIndex = version.indexOf("-");
  const core = dashIndex === -1 ? version : version.slice(0, dashIndex);
  const parts = core.split(".");
  if (parts.length !== 3) {
    return false;
  }
  const major = parseStrictUint(parts[0]!);
  const minor = parseStrictUint(parts[1]!);
  const patch = parseStrictUint(parts[2]!);
  if (major === null || minor === null || patch === null) {
    return false;
  }
  if (major !== 0 || minor < 174) {
    return false;
  }
  if (dashIndex === -1) {
    return true;
  }
  const suffix = version.slice(dashIndex + 1);
  const prefix = "alpha.";
  if (!suffix.startsWith(prefix)) {
    return false;
  }
  const alphaParts = suffix.slice(prefix.length).split(".");
  if (minor === 174) {
    if (alphaParts.length !== 1) {
      return false;
    }
    const alpha = parseStrictUint(alphaParts[0]!);
    if (alpha === null) {
      return false;
    }
    return patch > 0 || alpha >= 17;
  }
  if (alphaParts.length !== 1 && alphaParts.length !== 2) {
    return false;
  }
  for (let i = 0; i < alphaParts.length; i += 1) {
    if (parseStrictUint(alphaParts[i]!) === null) {
      return false;
    }
  }
  return true;
}

export function assessCodexVersion(version: unknown): HostVersionAssessmentV1 {
  if (typeof version !== "string") {
    return {
      matrixRevision: CODEX_VERSION_MATRIX_REVISION,
      status: "unsupported",
      version: null,
    };
  }
  if (isSupportedCodexVersion(version)) {
    return {
      matrixRevision: CODEX_VERSION_MATRIX_REVISION,
      status: "supported",
      version,
    };
  }
  return {
    matrixRevision: CODEX_VERSION_MATRIX_REVISION,
    status: "unsupported",
    version,
  };
}
