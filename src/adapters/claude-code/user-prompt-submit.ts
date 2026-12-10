import { parseUserPromptSubmitJson } from "../../adapter-contract/parse-user-prompt-submit.ts";
import type {
  HostInputResultV1,
  HostVersionAssessmentV1,
} from "../../adapter-contract/contracts.ts";

export function normalizeClaudeUserPromptSubmit(
  stdinText: string,
  versionAssessment: HostVersionAssessmentV1,
): HostInputResultV1 {
  return parseUserPromptSubmitJson(stdinText, {
    requireTurnId: false,
    toolId: "claude_code",
    versionAssessment,
  });
}
