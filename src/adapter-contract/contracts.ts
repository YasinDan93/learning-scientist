export type HostIdV1 = "claude_code" | "codex";

export type HostVersionAssessmentV1 =
  | {
      readonly matrixRevision: string;
      readonly status: "supported";
      readonly version: string;
    }
  | {
      readonly matrixRevision: string;
      readonly status: "unsupported";
      readonly version: string | null;
    };

export interface NormalizedPromptSubmitV1 {
  readonly cwd: string;
  readonly eventKind: "user_prompt_submit";
  readonly prompt: string;
  readonly rawSessionId: string;
  readonly rawTurnId: string | null;
  readonly schemaVersion: 1;
  readonly toolId: HostIdV1;
  readonly toolVersion: string;
  readonly versionMatrixRevision: string;
}

export type HostInputErrorCodeV1 =
  | "invalid_json"
  | "invalid_input"
  | "unsupported_event"
  | "missing_required_field"
  | "unsupported_version";

export type HostInputResultV1 =
  | { readonly event: NormalizedPromptSubmitV1; readonly ok: true }
  | { readonly errorCode: HostInputErrorCodeV1; readonly ok: false };

export type EmptyDeliveryReasonV1 =
  | "no_context"
  | "invalid_input"
  | "unsupported_event"
  | "missing_required_field"
  | "unsupported_version"
  | "internal_error"
  | "deadline_exceeded"
  | "context_too_large";

export type DeliveryDecisionV1 =
  | { readonly additionalContext: string; readonly kind: "inject" }
  | { readonly kind: "empty"; readonly reason: EmptyDeliveryReasonV1 };

export interface HookEmissionV1 {
  readonly diagnosticCode: EmptyDeliveryReasonV1 | null;
  readonly exitCode: 0;
  readonly stderr: "";
  readonly stdout: string;
}
