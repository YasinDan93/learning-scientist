import type {
  HostIdV1,
  HostInputErrorCodeV1,
  HostInputResultV1,
  HostVersionAssessmentV1,
  NormalizedPromptSubmitV1,
} from "./contracts.ts";

export interface PromptSubmitParseOptionsV1 {
  readonly requireTurnId: boolean;
  readonly toolId: HostIdV1;
  readonly versionAssessment: HostVersionAssessmentV1;
}

function errorResult(errorCode: HostInputErrorCodeV1): HostInputResultV1 {
  return Object.freeze({ errorCode, ok: false });
}

function isNonblankString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

export function parseUserPromptSubmitJson(
  stdinText: string,
  options: PromptSubmitParseOptionsV1,
): HostInputResultV1 {
  let version: string;
  let matrixRevision: string;
  try {
    const assessment = options.versionAssessment;
    const status = assessment.status;
    const assessedVersion = assessment.version;
    const assessedMatrixRevision = assessment.matrixRevision;
    if (
      status !== "supported" ||
      !isNonblankString(assessedVersion) ||
      !isNonblankString(assessedMatrixRevision)
    ) {
      return errorResult("unsupported_version");
    }
    version = assessedVersion;
    matrixRevision = assessedMatrixRevision;
  } catch {
    return errorResult("unsupported_version");
  }

  if (typeof stdinText !== "string") {
    return errorResult("invalid_input");
  }

  let input: unknown;
  try {
    input = JSON.parse(stdinText);
  } catch {
    return errorResult("invalid_json");
  }

  if (input === null || typeof input !== "object" || Array.isArray(input)) {
    return errorResult("invalid_input");
  }

  try {
    const record = input as Record<string, unknown>;
    const hookEventName = record.hook_event_name;
    if (typeof hookEventName !== "string") {
      return errorResult("missing_required_field");
    }
    if (hookEventName !== "UserPromptSubmit") {
      return errorResult("unsupported_event");
    }

    const sessionId = record.session_id;
    const cwd = record.cwd;
    const prompt = record.prompt;
    if (
      !isNonblankString(sessionId) ||
      !isNonblankString(cwd) ||
      typeof prompt !== "string"
    ) {
      return errorResult("missing_required_field");
    }

    const requireTurnId = options.requireTurnId;
    const toolId = options.toolId;
    if (
      typeof requireTurnId !== "boolean" ||
      (toolId !== "claude_code" && toolId !== "codex")
    ) {
      return errorResult("invalid_input");
    }

    let rawTurnId: string | null = null;
    if (requireTurnId) {
      const turnId = record.turn_id;
      if (!isNonblankString(turnId)) {
        return errorResult("missing_required_field");
      }
      rawTurnId = turnId;
    }

    const event: NormalizedPromptSubmitV1 = Object.freeze({
      cwd,
      eventKind: "user_prompt_submit",
      prompt,
      rawSessionId: sessionId,
      rawTurnId,
      schemaVersion: 1,
      toolId,
      toolVersion: version,
      versionMatrixRevision: matrixRevision,
    });
    return Object.freeze({ event, ok: true });
  } catch {
    return errorResult("invalid_input");
  }
}
