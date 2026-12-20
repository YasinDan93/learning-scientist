import { randomUUID } from "node:crypto";
import type {
  CompileResult,
  ExplicitReadRequest,
  IngestResult,
  InspectResult,
  ObserveWorkspaceResult,
  ScientistKernel,
} from "../kernel.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  coordinatesKey,
  syncCanonicalSha256,
  type ArtifactBinding,
  type DeliveryReceiptRecord,
  type DurableScope,
  type EventAuthority,
  type FocusedDecisionRef,
  type GrantPurpose,
  type HostCapabilityMode,
  type ObservedVisibility,
  type PendingIntent,
  type RecallLevel,
  type ReplayLocator,
  type SourceKind,
  type UsageMeasurement,
  type WorkspaceCoordinates,
  type WorkspaceObservation,
} from "../store/types.ts";

export interface HostAdapterRegistration {
  readonly adapterId: string;
  /** Authenticated local principal bound by trusted runtime — payloads CANNOT override this! */
  readonly authenticatedPrincipal: string;
  readonly declaredCapability: HostCapabilityMode;
  readonly destination: string;
  /** Compatibility switch (default false preserves frozen 1b1-review-round-3 fixtures). */
  readonly requireExplicitChannel?: boolean;
  readonly now?: () => number;
}

export interface HostCompileTurnPayload {
  readonly schemaVersion: number;
  readonly coords: WorkspaceCoordinates;
  readonly grantId: string;
  /** Optional caller-supplied idempotency key for retrying the exact same delivery; omitted generates a cross-process UUID. */
  readonly deliveryId?: string;
  readonly turnId?: string;
  readonly input: string;
  readonly tags: readonly string[];
  readonly claimKeys?: readonly string[];
  readonly budgetBytes: number;
  readonly read?: ExplicitReadRequest;
  readonly reads?: readonly ExplicitReadRequest[];
  readonly softOptionalBudgetBytes?: number;
  readonly softTagTableMaxBytes?: number;
  readonly includeTagCatalogue?: boolean;
  readonly compactRender?: boolean;
  readonly explicitOnly?: boolean;
  /** Untrusted payload fields checked for spoofing / privilege escalation attempts (H06). */
  readonly claimedPrincipal?: string;
  readonly fabricatedApproval?: boolean;
  readonly observedVisibility?: ObservedVisibility;
  readonly usage?: UsageMeasurement;
  /** Optional host-mode renderer binding the actual rendered host payload (order & byte size) into the durable delivery receipt. */
  readonly renderHostPayload?: (
    compiled: Extract<CompileResult, { readonly status: "ready" }>,
    mode: HostCapabilityMode,
  ) => {
    readonly sent: readonly string[];
    readonly renderedBytes: number;
    readonly renderedBodyDigest: string;
    readonly deliveredRevisionIds?: readonly string[];
  };
}

export type HostInteractionChannel = "user_turn" | "artifact_evidence" | "quoted_excerpt";

export interface HostIngestPayload {
  readonly schemaVersion: number;
  readonly coords: WorkspaceCoordinates;
  readonly grantId: string;
  readonly eventId: string;
  readonly sequence?: number;
  readonly intent: PendingIntent;
  /** Trusted interaction channel; determines actual event authority instead of blindly trusting payload claims (P1-7). */
  readonly channel?: HostInteractionChannel;
  readonly authority?: EventAuthority;
  readonly sourceKind: SourceKind;
  readonly text: string;
  readonly tags?: readonly string[];
  readonly turnId?: string | null;
  readonly candidateClaimKeys?: readonly string[];
  readonly replayLocator?: ReplayLocator | null;
  readonly artifactBinding?: ArtifactBinding | null;
  /** Optional focus claimKey resolved by the host from the active turn manifest (C08). */
  readonly focusedClaimKey?: string;
  readonly claimedPrincipal?: string;
  readonly fabricatedApproval?: boolean;
}

export interface HostInspectPayload {
  readonly schemaVersion: number;
  readonly coords: WorkspaceCoordinates;
  readonly grantId: string;
  readonly revisionId: string;
  readonly level: RecallLevel;
  readonly claimedPrincipal?: string;
}

function resolveChannelAuthority(
  payload: HostIngestPayload,
  requireExplicitChannel: boolean,
):
  | { readonly ok: true; readonly authority: EventAuthority }
  | { readonly ok: false; readonly reason: string } {
  if (requireExplicitChannel && !payload.channel) {
    return { ok: false, reason: "channel_required" };
  }
  const channel: HostInteractionChannel =
    payload.channel ??
    (payload.authority === "quoted_data"
      ? "quoted_excerpt"
      : payload.sourceKind === "chat"
        ? "user_turn"
        : "artifact_evidence");

  if (channel === "quoted_excerpt") {
    return { ok: true, authority: "quoted_data" };
  }

  if (channel === "user_turn") {
    if (payload.sourceKind !== "chat") {
      return { ok: false, reason: "non_user_source_cannot_claim_user_authority" };
    }
    if (payload.authority && payload.authority !== "authorized_user") {
      return { ok: true, authority: payload.authority };
    }
    return { ok: true, authority: "authorized_user" };
  }

  if (payload.authority === "authorized_user") {
    return { ok: false, reason: "non_user_source_cannot_claim_user_authority" };
  }
  return { ok: true, authority: "authorized_artifact" };
}

/**
 * Offline simulated host adapter seam for 1B-1 (H01 / H06 offline contract)
 * and preparation boundary for 1B-2 (Codex CLI) and 1C (work artifacts).
 */
export class SimulatedHostAdapter {
  readonly adapterId: string;
  readonly authenticatedPrincipal: string;
  readonly declaredCapability: HostCapabilityMode;
  readonly destination: string;

  private readonly kernel: ScientistKernel;
  private readonly now: () => number;
  private readonly requireExplicitChannel: boolean;
  private readonly lastFocusedByStream = new Map<string, readonly FocusedDecisionRef[]>();
  private readonly lastActiveTurnIdByStream = new Map<string, string>();

  constructor(kernel: ScientistKernel, registration: HostAdapterRegistration) {
    this.kernel = kernel;
    this.adapterId = registration.adapterId;
    this.authenticatedPrincipal = registration.authenticatedPrincipal;
    this.declaredCapability = registration.declaredCapability;
    this.destination = registration.destination;
    this.requireExplicitChannel = registration.requireExplicitChannel ?? false;
    this.now = registration.now ?? (() => Date.now());
  }

  observeWorkspace(input: {
    readonly projectNamespace: string;
    readonly grantId: string;
    readonly observation: WorkspaceObservation;
  }): ObserveWorkspaceResult {
    return this.kernel.observeWorkspace({
      projectNamespace: input.projectNamespace,
      principal: this.authenticatedPrincipal,
      grantId: input.grantId,
      observation: input.observation,
      nowMs: this.now(),
    });
  }

  compileTurn(
    payload: HostCompileTurnPayload,
  ):
    | (CompileResult & {
        readonly deliveryId?: string;
        readonly deliveryReceiptStatus?: "recorded" | "already_recorded";
        readonly renderedSent?: readonly string[];
        readonly renderedBytes?: number;
        readonly renderedBodyDigest?: string;
      })
    | { readonly status: "conflict"; readonly reason: "delivery_id_payload_mismatch" } {
    if (payload.schemaVersion !== PROTOCOL_SCHEMA_VERSION) {
      return { status: "unsupported", reason: "unsupported_schema_version" };
    }
    if (payload.claimedPrincipal && payload.claimedPrincipal !== this.authenticatedPrincipal) {
      return { status: "denied", reason: "principal_spoofing_rejected" };
    }
    if (payload.fabricatedApproval) {
      return { status: "denied", reason: "fabricated_approval_rejected" };
    }
    if (this.declaredCapability === "inspect_only") {
      return { status: "unsupported", reason: "capability_inspect_only" };
    }

    const hostPurpose: GrantPurpose =
      this.declaredCapability === "compose" ? "host_compose" : "host_supplement";
    const nowMs = this.now();

    const compiled = this.kernel.compile({
      schemaVersion: payload.schemaVersion,
      coords: payload.coords,
      principal: this.authenticatedPrincipal,
      grantId: payload.grantId,
      destination: this.destination,
      requiredPurposes: [hostPurpose],
      turnId: payload.turnId,
      input: payload.input,
      tags: payload.tags,
      claimKeys: payload.claimKeys,
      budgetBytes: payload.budgetBytes,
      read: payload.read,
      ...(payload.reads !== undefined ? { reads: payload.reads } : {}),
      ...(payload.softOptionalBudgetBytes !== undefined
        ? { softOptionalBudgetBytes: payload.softOptionalBudgetBytes }
        : {}),
      ...(payload.softTagTableMaxBytes !== undefined
        ? { softTagTableMaxBytes: payload.softTagTableMaxBytes }
        : {}),
      ...(payload.includeTagCatalogue === true ? { includeTagCatalogue: true } : {}),
      ...(payload.compactRender === true ? { compactRender: true } : {}),
      ...(payload.explicitOnly === true ? { explicitOnly: true } : {}),
      nowMs,
    });

    if (compiled.status !== "ready") {
      return compiled;
    }

    // Secondary-1 & P1-R3-5: Bind prompt, turn parameters, budgetBytes, AND canonical rendered body digest
    // (excluding volatile random packetId) so identical retries reuse persisted packetId & identical body,
    // while ANY change in budget/body/prompt/focus deterministically returns delivery_id_payload_mismatch!
    const inputDigest = syncCanonicalSha256({
      input: payload.input,
      tags: payload.tags,
      claimKeys: payload.claimKeys ?? [],
      read: payload.read ?? null,
      ...(payload.reads !== undefined ? { reads: payload.reads } : {}),
      ...(payload.softOptionalBudgetBytes !== undefined
        ? { softOptionalBudgetBytes: payload.softOptionalBudgetBytes }
        : {}),
      ...(payload.softTagTableMaxBytes !== undefined
        ? { softTagTableMaxBytes: payload.softTagTableMaxBytes }
        : {}),
      ...(payload.compactRender === true ? { compactRender: true } : {}),
      ...(payload.explicitOnly === true ? { explicitOnly: true } : {}),
      turnId: payload.turnId ?? null,
      budgetBytes: payload.budgetBytes,
    });
    const renderedHost = payload.renderHostPayload?.(compiled, this.declaredCapability);
    if (renderedHost && renderedHost.renderedBytes > payload.budgetBytes) {
      return {
        status: "mandatory_overflow",
        packetId: compiled.packetId,
        requiredBytes: renderedHost.renderedBytes,
        budgetBytes: payload.budgetBytes,
      };
    }
    const bodyDigest =
      renderedHost?.renderedBodyDigest ??
      syncCanonicalSha256({
        ...compiled.payload,
        packetId: "<normalized>",
      });

    const hasAppendedLatest =
      renderedHost !== undefined &&
      payload.input.trim().length > 0 &&
      renderedHost.sent.length > 0 &&
      renderedHost.sent[renderedHost.sent.length - 1] === payload.input;
    const fallbackDeliveredEntries = renderedHost
      ? hasAppendedLatest
        ? renderedHost.sent.slice(0, -1)
        : renderedHost.sent
      : [];
    const fallbackRevIds = new Set<string>();
    for (const entry of fallbackDeliveredEntries) {
      if (!entry.startsWith("[")) continue;
      const nlIdx = entry.indexOf("\n");
      const firstLine = nlIdx >= 0 ? entry.slice(0, nlIdx) : entry;
      let closeIdx = -1;
      if (firstLine.endsWith("]")) {
        closeIdx = firstLine.length - 1;
      } else {
        let searchFrom = 1;
        const fieldMarkerRe = /\|\s*(?:status|validity|level|claim|rev|scope|reader|reviewer)=/g;
        for (const m of firstLine.matchAll(fieldMarkerRe)) {
          if (m.index !== undefined) {
            searchFrom = m.index + m[0].length;
          }
        }
        const afterLastKeyClose = firstLine.indexOf("]", searchFrom);
        closeIdx = afterLastKeyClose > 1 ? afterLastKeyClose : firstLine.lastIndexOf("]");
      }
      if (closeIdx <= 1) continue;
      const fields = firstLine
        .slice(1, closeIdx)
        .split("|")
        .map((p) => p.trim());
      if (fields.includes("scope=team")) continue;
      if (!fields.some((f) => f.startsWith("status="))) continue;
      const revField = fields.find((f) => f.startsWith("rev="));
      if (revField) fallbackRevIds.add(revField.slice("rev=".length));
    }
    const finalFocusedDecisions = renderedHost
      ? compiled.focusedDecisions.filter((d) =>
          renderedHost.deliveredRevisionIds !== undefined
            ? renderedHost.deliveredRevisionIds.includes(d.revisionId)
            : fallbackRevIds.has(d.revisionId),
        )
      : compiled.focusedDecisions;
    const omittedByHostTransform = compiled.focusedDecisions.length - finalFocusedDecisions.length;

    const deliveryId = payload.deliveryId ?? `dlv-${this.adapterId}-${randomUUID()}`;
    const receipt: DeliveryReceiptRecord = {
      deliveryId,
      packetId: compiled.packetId,
      coords: payload.coords,
      snapshotRevision: compiled.snapshotRevision,
      manifest: {
        revisionIds: finalFocusedDecisions.map((d) => d.revisionId),
        pendingEventIds: compiled.payload.pending.map((p) => p.eventId),
        mode: this.declaredCapability,
        omittedCount: compiled.omittedCount + omittedByHostTransform,
        inputDigest,
        bodyDigest,
        focusedDecisions: finalFocusedDecisions,
      },
      observedVisibility: payload.observedVisibility ?? "assembled",
      usage: payload.usage ?? "unknown",
      createdAt: nowMs,
    };

    const recorded = this.kernel.repository.recordDeliveryReceipt(receipt);
    if (recorded.status === "conflict") {
      // P1-R3-6: Rejected delivery NEVER overwrites lastFocusedByStream or lastActiveTurnIdByStream!
      return recorded;
    }

    // P1-R3-6 & P1-R3-7: Update focus & active turn ONLY AFTER delivery receipt succeeds!
    const streamKey = coordinatesKey(payload.coords);
    this.lastFocusedByStream.set(streamKey, finalFocusedDecisions);
    if (typeof payload.turnId === "string" && payload.turnId.trim().length > 0) {
      this.lastActiveTurnIdByStream.set(streamKey, payload.turnId.trim());
    }

    // On idempotent retry (`already_recorded`), align returned packetId & body to the persisted receipt's packetId!
    if (recorded.status === "already_recorded" && recorded.packetId !== compiled.packetId) {
      const alignedPayload = { ...compiled.payload, packetId: recorded.packetId };
      const alignedBody = JSON.stringify(alignedPayload);
      return {
        ...compiled,
        packetId: recorded.packetId,
        body: alignedBody,
        byteLength: Buffer.byteLength(alignedBody, "utf8"),
        payload: alignedPayload,
        deliveryId,
        deliveryReceiptStatus: recorded.status,
        renderedSent: renderedHost?.sent,
        renderedBytes: renderedHost?.renderedBytes,
        renderedBodyDigest: bodyDigest,
      };
    }

    return {
      ...compiled,
      deliveryId,
      deliveryReceiptStatus: recorded.status,
      renderedSent: renderedHost?.sent,
      renderedBytes: renderedHost?.renderedBytes,
      renderedBodyDigest: bodyDigest,
    };
  }

  ingestEvent(payload: HostIngestPayload): IngestResult {
    if (payload.schemaVersion !== PROTOCOL_SCHEMA_VERSION) {
      return { status: "unsupported", reason: "unsupported_schema_version" };
    }
    if (payload.claimedPrincipal && payload.claimedPrincipal !== this.authenticatedPrincipal) {
      return { status: "denied", reason: "principal_spoofing_rejected" };
    }
    if (payload.fabricatedApproval) {
      return { status: "denied", reason: "fabricated_approval_rejected" };
    }
    if (this.declaredCapability === "inspect_only") {
      return { status: "unsupported", reason: "capability_inspect_only" };
    }
    if (this.declaredCapability === "supplement") {
      return { status: "unsupported", reason: "capability_supplement_is_read_only" };
    }

    const resolvedAuthority = resolveChannelAuthority(payload, this.requireExplicitChannel);
    if (!resolvedAuthority.ok) {
      return { status: "denied", reason: resolvedAuthority.reason };
    }

    let scopedClaimKey: { readonly scope: DurableScope; readonly claimKey: string } | null = null;
    let baseRevisionId: string | null = null;

    if (
      payload.intent === "replace" &&
      resolvedAuthority.authority === "authorized_user" &&
      payload.sourceKind === "chat" &&
      payload.focusedClaimKey
    ) {
      const focused = this.lastFocusedByStream.get(coordinatesKey(payload.coords)) ?? [];
      const matches = focused.filter((f) => f.claimKey === payload.focusedClaimKey);
      if (matches.length === 1) {
        scopedClaimKey = { scope: matches[0]!.scope, claimKey: matches[0]!.claimKey };
        baseRevisionId = matches[0]!.revisionId;
      }
    }

    // P1-R3-7: Bind turn-scoped exceptions/objections to the host's trusted active turnId if omitted!
    const streamKey = coordinatesKey(payload.coords);
    const effectiveTurnId =
      typeof payload.turnId === "string" && payload.turnId.trim().length > 0
        ? payload.turnId.trim()
        : payload.intent === "turn_exception" || payload.intent === "objection"
          ? (this.lastActiveTurnIdByStream.get(streamKey) ?? null)
          : (payload.turnId ?? null);

    return this.kernel.ingest({
      schemaVersion: payload.schemaVersion,
      coords: payload.coords,
      principal: this.authenticatedPrincipal,
      grantId: payload.grantId,
      eventId: payload.eventId,
      sequence: payload.sequence,
      intent: payload.intent,
      authority: resolvedAuthority.authority,
      sourceKind: payload.sourceKind,
      text: payload.text,
      observedAt: this.now(),
      scopedClaimKey,
      baseRevisionId,
      candidateClaimKeys: payload.candidateClaimKeys,
      tags: payload.tags,
      turnId: effectiveTurnId,
      replayLocator: payload.replayLocator,
      artifactBinding: payload.artifactBinding,
    });
  }

  inspectNote(payload: HostInspectPayload): InspectResult {
    if (payload.schemaVersion !== PROTOCOL_SCHEMA_VERSION) {
      return { status: "unsupported", reason: "unsupported_schema_version" };
    }
    if (payload.claimedPrincipal && payload.claimedPrincipal !== this.authenticatedPrincipal) {
      return { status: "denied", reason: "principal_spoofing_rejected" };
    }
    const hostPurpose: GrantPurpose | undefined =
      this.declaredCapability === "compose"
        ? "host_compose"
        : this.declaredCapability === "supplement"
          ? "host_supplement"
          : undefined;
    return this.kernel.inspect({
      schemaVersion: payload.schemaVersion,
      coords: payload.coords,
      principal: this.authenticatedPrincipal,
      grantId: payload.grantId,
      destination: this.destination,
      requiredPurposes: hostPurpose ? [hostPurpose] : undefined,
      revisionId: payload.revisionId,
      level: payload.level,
      nowMs: this.now(),
    });
  }
}
