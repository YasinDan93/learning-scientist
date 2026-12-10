import { validateEncodedContext } from "../domain/delivery-snapshot.ts";
import type { EmptyDeliveryReasonV1, HookEmissionV1 } from "./contracts.ts";

const EMPTY_DELIVERY_REASONS: ReadonlySet<EmptyDeliveryReasonV1> = new Set([
  "no_context",
  "invalid_input",
  "unsupported_event",
  "missing_required_field",
  "unsupported_version",
  "internal_error",
  "deadline_exceeded",
  "context_too_large",
]);

function createEmission(
  diagnosticCode: EmptyDeliveryReasonV1 | null,
  stdout: string,
): HookEmissionV1 {
  return Object.freeze({ diagnosticCode, exitCode: 0, stderr: "", stdout });
}

function emptyEmission(reason: EmptyDeliveryReasonV1): HookEmissionV1 {
  return createEmission(reason, "");
}

export function encodeUserPromptSubmitDecision(input: unknown): HookEmissionV1 {
  try {
    const decision = input as {
      readonly additionalContext?: unknown;
      readonly kind?: unknown;
      readonly reason?: unknown;
    };
    const kind = decision.kind;
    const reason = decision.reason;
    const additionalContext = decision.additionalContext;

    if (kind === "empty" && typeof reason === "string") {
      if (EMPTY_DELIVERY_REASONS.has(reason as EmptyDeliveryReasonV1)) {
        return emptyEmission(reason as EmptyDeliveryReasonV1);
      }
      return emptyEmission("internal_error");
    }

    if (kind !== "inject" || typeof additionalContext !== "string") {
      return emptyEmission("internal_error");
    }

    if (additionalContext.length === 0) {
      return emptyEmission("no_context");
    }

    if (!validateEncodedContext(additionalContext).valid) {
      return emptyEmission("context_too_large");
    }

    const stdout = JSON.stringify({
      hookSpecificOutput: {
        hookEventName: "UserPromptSubmit",
        additionalContext,
      },
    });
    return createEmission(null, stdout);
  } catch {
    return emptyEmission("internal_error");
  }
}
