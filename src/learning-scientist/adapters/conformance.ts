import type { UsageMeasurement } from "../store/types.ts";

export type PortableAdapterCapability =
  | "inspect"
  | "supplement"
  | "compose"
  | "app_object_read"
  | "workflow_event_ingest";

export interface AdapterConformanceDeclaration {
  readonly schemaVersion: 1;
  readonly adapterId: string;
  readonly declared: readonly PortableAdapterCapability[];
  readonly usage?: UsageMeasurement;
}

export interface AppObjectReference {
  readonly appId: string;
  readonly objectId: string;
  readonly objectRevision: string;
  readonly grantActive: boolean;
}

export interface OptionalWorkflowEvent {
  readonly workflowId: string;
  readonly eventId: string;
  readonly atTaskBoundary: boolean;
  readonly grantActive: boolean;
  readonly resumesRetiredPipeline?: boolean;
}

/**
 * 5B Portable Adapter Capability Conformance Validator (H05, H06, H07, C07, A03, A04, P04):
 * - Enforces versioned partial capability declarations (`supported` vs `unsupported`);
 * - Keeps absent usage strictly `"unknown"`;
 * - Validates App object versioned references and optional workflow/pipeline boundary events
 *   without ever resuming retired pipelines or granting authority by installation alone!
 */
export class PortableAdapterConformance {
  readonly schemaVersion: number;
  readonly adapterId: string;
  private readonly declaredSet: ReadonlySet<string>;
  readonly usage: UsageMeasurement;

  constructor(declaration: AdapterConformanceDeclaration) {
    this.schemaVersion = declaration.schemaVersion;
    this.adapterId = declaration.adapterId;
    this.declaredSet = new Set(declaration.declared);
    this.usage = declaration.usage ?? "unknown";
  }

  evaluateCapabilities(
    requests: readonly string[],
  ): { readonly results: readonly ("supported" | "unsupported")[]; readonly usage: UsageMeasurement } {
    const results = requests.map((req) =>
      this.schemaVersion === 1 && this.declaredSet.has(req) ? "supported" : "unsupported",
    );
    return {
      results,
      usage: this.usage,
    };
  }

  validateAppObjectReference(ref: AppObjectReference): {
    readonly ok: boolean;
    readonly reason: string;
  } {
    if (!this.declaredSet.has("app_object_read")) {
      return { ok: false, reason: "capability_unsupported" };
    }
    if (!ref.grantActive) {
      return { ok: false, reason: "grant_inactive" };
    }
    if (
      ref.appId.trim().length === 0 ||
      ref.objectId.trim().length === 0 ||
      ref.objectRevision.trim().length === 0
    ) {
      return { ok: false, reason: "unversioned_app_object_reference" };
    }
    return { ok: true, reason: "versioned_app_object_authorized" };
  }

  validateOptionalWorkflowEvent(event: OptionalWorkflowEvent): {
    readonly ok: boolean;
    readonly reason: string;
  } {
    if (!this.declaredSet.has("workflow_event_ingest")) {
      return { ok: false, reason: "capability_unsupported" };
    }
    if (event.resumesRetiredPipeline) {
      return { ok: false, reason: "retired_pipeline_resumption_forbidden" };
    }
    if (!event.grantActive) {
      return { ok: false, reason: "grant_inactive" };
    }
    if (!event.atTaskBoundary) {
      return { ok: false, reason: "requires_established_task_boundary" };
    }
    return { ok: true, reason: "workflow_event_accepted" };
  }

  /**
   * Validates a host delivery receipt envelope (5B / H06):
   * Rejects malformed/empty IDs, invalid capability modes, fabricated negative/NaN usage,
   * and undeclared delivery modes while preserving `"unknown"` usage honestly!
   */
  validateDeliveryReceipt(receipt: unknown): {
    readonly ok: boolean;
    readonly reason: string;
  } {
    if (!receipt || typeof receipt !== "object") {
      return { ok: false, reason: "malformed_receipt_not_object" };
    }
    const r = receipt as Record<string, unknown>;
    if (typeof r["deliveryId"] !== "string" || r["deliveryId"].trim().length === 0) {
      return { ok: false, reason: "malformed_receipt_missing_delivery_id" };
    }
    if (typeof r["packetId"] !== "string" || r["packetId"].trim().length === 0) {
      return { ok: false, reason: "malformed_receipt_missing_packet_id" };
    }
    const mode = r["mode"];
    if (mode !== "compose" && mode !== "supplement" && mode !== "inspect_only") {
      return { ok: false, reason: "malformed_receipt_invalid_mode" };
    }
    if (mode !== "inspect_only" && !this.declaredSet.has(mode)) {
      return { ok: false, reason: "receipt_mode_not_declared" };
    }
    const usage = r["usage"];
    if (usage !== "unknown") {
      if (!usage || typeof usage !== "object") {
        return { ok: false, reason: "malformed_receipt_invalid_usage" };
      }
      const u = usage as Record<string, unknown>;
      if (
        (u["unit"] !== "utf8_bytes" && u["unit"] !== "tokens") ||
        typeof u["input"] !== "number" ||
        !Number.isFinite(u["input"]) ||
        u["input"] < 0
      ) {
        return { ok: false, reason: "malformed_receipt_invalid_usage" };
      }
    }
    return { ok: true, reason: "receipt_valid" };
  }
}

export const CODEX_ADAPTER_CONFORMANCE_EXAMPLE: AdapterConformanceDeclaration = {
  schemaVersion: 1,
  adapterId: "codex-cli-local-example",
  declared: ["inspect", "compose", "supplement", "workflow_event_ingest"],
  usage: "unknown",
};

export const IDE_ADAPTER_CONFORMANCE_EXAMPLE: AdapterConformanceDeclaration = {
  schemaVersion: 1,
  adapterId: "ide-companion-local-example",
  declared: ["inspect", "supplement", "app_object_read"],
  usage: "unknown",
};
