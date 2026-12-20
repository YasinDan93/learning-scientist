import { randomUUID } from "node:crypto";
import type { HostVersionAssessmentV1 } from "../../../adapter-contract/contracts.ts";
import { normalizeCodexUserPromptSubmit } from "../../../adapters/codex/user-prompt-submit.ts";
import {
  appendBlockIfMissing,
  formatDetailForModel,
  stripRawEntryMetaMarkers,
} from "../../core/entry-taxonomy.ts";
import { sanitizeLegacyWitnessLinesOnly } from "../../core/proof-tiers.ts";
import type { TagCatalogueEntry } from "../../core/tag-catalogue.ts";
import {
  decodeHeaderFieldValue,
  encodeHeaderFieldValue,
  formatCompiledNoteSegmentHeader,
  formatHeaderClaimRef,
  type CompiledNoteSegment,
  type CompiledPacketPayload,
  type ExplicitReadOutcome,
  type ExplicitReadRequest,
  type ScientistKernel,
} from "../../kernel.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type DurableScope,
  type HostCapabilityMode,
  type ObservedVisibility,
  type RecallLevel,
  type UsageMeasurement,
  type WorkspaceCoordinates,
} from "../../store/types.ts";
import { SimulatedHostAdapter } from "../adapter-seam.ts";

export interface ComposedInvocationRequest {
  readonly mode: HostCapabilityMode;
  readonly confirmed: readonly string[];
  readonly pending: readonly string[];
  readonly latest: string;
  /** Native host prior session transcript — strictly excluded in fresh composed mode (C01 / H01)! */
  readonly nativeHistory?: readonly string[];
  readonly usage?: UsageMeasurement;
  readonly modelId?: string;
  readonly cliVersion?: string;
}

export interface ComposedInvocationObservation {
  readonly mode: HostCapabilityMode;
  readonly sent: readonly string[];
  readonly resumePriorSession: boolean;
  readonly usage: UsageMeasurement;
  readonly excludedNativeCount: number;
  readonly invocationId: string;
  readonly observedVisibility: ObservedVisibility;
  readonly renderedBytes?: number;
  readonly bodyDigest?: string;
}

export function renderCompiledNoteSegmentForHost(segment: CompiledNoteSegment): string {
  const header = formatCompiledNoteSegmentHeader(segment);
  const visibleSegmentText = formatDetailForModel(segment.text);
  const renderedBody =
    segment.proofTier === "execution_witnessed"
      ? sanitizeLegacyWitnessLinesOnly(visibleSegmentText, { preserveExactColumnZeroCanonical: true })
      : sanitizeLegacyWitnessLinesOnly(visibleSegmentText);
  let body = renderedBody;
  if (segment.exceptionText) {
    const safeExc = sanitizeLegacyWitnessLinesOnly(stripRawEntryMetaMarkers(segment.exceptionText)).trim();
    if (safeExc.length > 0) {
      body = appendBlockIfMissing(body, `Exception: ${safeExc}`);
    }
  }
  return body.trim().length > 0 ? `${header}\n${body}` : header;
}

export interface ParsedHostSegmentHeader {
  readonly status: string;
  readonly rev: string | null;
  readonly scope: string | null;
  readonly level: string | null;
}

export type HostRenderedEntryMeta =
  | {
      readonly kind: "note";
      readonly revisionId: string;
      readonly claimKey: string;
      readonly level: CompiledNoteSegment["level"];
      readonly status: "rendered" | "index_only";
      readonly mandatory: boolean;
    }
  | { readonly kind: "team" }
  | { readonly kind: "latest" }
  | { readonly kind: "other" };

export interface TransformedHostSentResult {
  readonly sent: readonly string[];
  readonly deliveredRevisionIds: readonly string[];
  readonly indexOnlyRevisionIds?: readonly string[];
  readonly cueOnlyRevisionIds?: readonly string[];
  readonly deliveredEntryByRevisionId?: ReadonlyMap<string, string>;
}

/**
 * Parses ONLY the leading `[key=value | ...]` header on the first line of a rendered host segment.
 * Never inspects body text (so a project file whose body mentions `scope=team` or another `rev=...`
 * is never misclassified!), and handles unbalanced brackets inside earlier fields (e.g. `(0, 10] °C`).
 */
export function parseHostSegmentHeader(entry: string): ParsedHostSegmentHeader | null {
  if (!entry.startsWith("[")) return null;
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
    if (afterLastKeyClose > 1) {
      closeIdx = afterLastKeyClose;
    } else {
      closeIdx = firstLine.lastIndexOf("]");
    }
  }
  if (closeIdx <= 1) return null;
  const fields = firstLine
    .slice(1, closeIdx)
    .split("|")
    .map((p) => p.trim());
  let status: string | null = null;
  let rev: string | null = null;
  let scope: string | null = null;
  let level: string | null = null;
  for (const field of fields) {
    const eq = field.indexOf("=");
    if (eq <= 0) continue;
    const k = field.slice(0, eq).trim();
    const v = field.slice(eq + 1).trim();
    if (k === "status" && status === null) status = v;
    else if (k === "rev" && rev === null) rev = v;
    else if (k === "scope" && scope === null) scope = decodeHeaderFieldValue(v) ?? v;
    else if (k === "level" && level === null) level = v;
  }
  if (!status) return null;
  return { status, rev, scope, level };
}

export function renderCompiledPacketForHost(
  payload: CompiledPacketPayload,
  mode: HostCapabilityMode,
): {
  readonly sent: readonly string[];
  readonly entryMeta: readonly HostRenderedEntryMeta[];
  readonly renderedBytes: number;
  readonly renderedBodyDigest: string;
} {
  const sent: string[] = [];
  const entryMeta: HostRenderedEntryMeta[] = [];
  const latest = payload.input;
  const hasLatestInput = latest.trim().length > 0;

  if (payload.recoveryRequired || payload.coverageGaps.length > 0) {
    for (const gap of payload.coverageGaps) {
      const seqSpan =
        gap.fromSeq !== undefined
          ? `${gap.fromSeq}${gap.toSeq !== undefined && gap.toSeq !== gap.fromSeq ? `..${gap.toSeq}` : ""}`
          : "unknown";
      sent.push(
        `[recovery_gap | kind=${gap.kind} | seq=${seqSpan} | reason=${gap.reason}${gap.eventId ? ` | event=${gap.eventId}` : ""}]`,
      );
      entryMeta.push({ kind: "other" });
    }
  }

  for (const m of payload.mandatory) {
    sent.push(renderCompiledNoteSegmentForHost(m));
    entryMeta.push({
      kind: "note",
      revisionId: m.revisionId,
      claimKey: m.claimKey,
      level: m.level,
      status: "rendered",
      mandatory: true,
    });
  }
  for (const h of payload.history) {
    sent.push(renderCompiledNoteSegmentForHost(h));
    entryMeta.push({
      kind: "note",
      revisionId: h.revisionId,
      claimKey: h.claimKey,
      level: h.level,
      status: "rendered",
      mandatory: false,
    });
  }
  for (const conflict of payload.blockingConflicts) {
    const proposalIds = conflict.proposals.map((p) => p.proposedRevision.revisionId).join(",");
    sent.push(
      `[blocking_conflict | id=${conflict.conflictId} | scope=${encodeHeaderFieldValue(conflict.scope)} | claim=${formatHeaderClaimRef(conflict.claimKey, conflict.baseRevisionId)} | base=${conflict.baseRevisionId} | proposals=${proposalIds}]`,
    );
    entryMeta.push({ kind: "other" });
  }
  for (const obj of payload.unresolvedObjections) {
    sent.push(
      `[unresolved_objection | event=${obj.eventId} | targets=${obj.matchingRevisionIds.join(",")}]\n${obj.text}`,
    );
    entryMeta.push({ kind: "other" });
  }
  for (const p of payload.pending) {
    if (p.intent === "observe" && !p.turnId) {
      sent.push(p.text);
    } else {
      sent.push(
        `[pending | intent=${p.intent} | seq=${p.sequence} | event=${p.eventId}${p.turnId ? ` | turn=${p.turnId}` : ""}]\n${p.text}`,
      );
    }
    entryMeta.push({ kind: "other" });
  }
  if (hasLatestInput) {
    sent.push(latest);
    entryMeta.push({ kind: "latest" });
  }

  const renderedBytes = Buffer.byteLength(sent.join("\n"), "utf8");
  const renderedBodyDigest = syncCanonicalSha256({
    mode,
    sent,
    renderedBytes,
  });
  return { sent, entryMeta, renderedBytes, renderedBodyDigest };
}

export interface ScientistAction {
  readonly kind:
    | "hypothesis"
    | "prediction"
    | "experiment_request"
    | "observation"
    | "answer"
    | "note_proposal";
  readonly statement: string;
  readonly targetClaimKey?: string;
  readonly sourceRef?: string;
}

export interface ScientistTurnLoopResult {
  readonly turnId: string;
  readonly predictionStatedBeforeObservation: boolean;
  readonly hypotheses: readonly string[];
  readonly predictions: readonly string[];
  readonly observations: readonly string[];
  readonly unresolvedQuestions: readonly string[];
  readonly answer: string | null;
  readonly proposedRevisions: readonly { readonly claimKey: string; readonly statement: string }[];
  readonly usage: UsageMeasurement;
}

export interface CodexAdapterOptions {
  readonly adapterId: string;
  readonly authenticatedPrincipal: string;
  readonly declaredCapability: HostCapabilityMode;
  readonly destination: string;
  readonly modelId?: string;
  readonly cliVersion?: string;
  readonly now?: () => number;
}

/**
 * 1B-2 offline/local Codex capability adapter (C01, C06–C08, H01–H03, H06–H07):
 * - Composes fresh non-resumed requests strictly from confirmed history + pending increments + latest input;
 * - Excludes native prior-session transcript on composed invocations (`resumePriorSession: false`);
 * - Keeps missing model usage explicitly `"unknown"` (never invents `0`);
 * - Integrates fail-closed Codex `UserPromptSubmit` hook normalization for supplemental mode without
 *   allowing delivery-only prompts to grant write/ingest authority!
 */
export class CodexHostAdapter {
  readonly adapterId: string;
  readonly authenticatedPrincipal: string;
  readonly declaredCapability: HostCapabilityMode;
  readonly destination: string;
  readonly modelId: string;
  readonly cliVersion: string;

  private readonly now: () => number;
  private readonly innerAdapter: SimulatedHostAdapter | null;
  private readonly receipts: ComposedInvocationObservation[] = [];

  constructor(options: CodexAdapterOptions, kernel?: ScientistKernel) {
    this.adapterId = options.adapterId;
    this.authenticatedPrincipal = options.authenticatedPrincipal;
    this.declaredCapability = options.declaredCapability;
    this.destination = options.destination;
    this.modelId = options.modelId ?? "codex-6.2-sol";
    this.cliVersion = options.cliVersion ?? "0.171.0-alpha.13.2";
    this.now = options.now ?? (() => Date.now());
    this.innerAdapter = kernel
      ? new SimulatedHostAdapter(kernel, {
          adapterId: options.adapterId,
          authenticatedPrincipal: options.authenticatedPrincipal,
          declaredCapability: options.declaredCapability,
          destination: options.destination,
          now: this.now,
        })
      : null;
  }

  /**
   * Builds one fresh adapter-to-host invocation packet (H01 / C01 offline boundary).
   * In `compose` mode, never resumes prior native session history (`resumePriorSession: false`).
   * Never fabricates usage when hidden by host (`usage: "unknown"`).
   */
  composeInvocation(request: ComposedInvocationRequest): ComposedInvocationObservation {
    const mode = request.mode;
    const isComposed = mode === "compose";
    const confirmed = request.confirmed.filter((s) => s.trim().length > 0);
    const pending = request.pending.filter((s) => s.trim().length > 0);
    const latest = request.latest;
    const hasLatest = latest.trim().length > 0;

    const sent: string[] = [];
    const seen = new Set<string>();
    const appendUnique = (text: string) => {
      if (!text || seen.has(text)) return;
      seen.add(text);
      sent.push(text);
    };

    for (const item of confirmed) appendUnique(item);
    for (const item of pending) appendUnique(item);
    if (hasLatest) {
      // Ensure latest user input appears exactly once at the end of the assembled prompt.
      const existingIdx = sent.indexOf(latest);
      if (existingIdx >= 0) {
        sent.splice(existingIdx, 1);
      }
      sent.push(latest);
    }

    const renderedBytes = Buffer.byteLength(sent.join("\n"), "utf8");
    const bodyDigest = syncCanonicalSha256({ mode, sent, renderedBytes });
    const observation: ComposedInvocationObservation = {
      mode,
      sent,
      resumePriorSession: isComposed ? false : (request.nativeHistory?.length ?? 0) > 0,
      usage: request.usage ?? "unknown",
      excludedNativeCount: isComposed ? (request.nativeHistory?.length ?? 0) : 0,
      invocationId: `inv-${this.adapterId}-${randomUUID()}`,
      observedVisibility: "assembled",
      renderedBytes,
      bodyDigest,
    };
    this.receipts.push(observation);
    return observation;
  }

  /**
   * Reuses the project's frozen fail-closed Codex `UserPromptSubmit` normalizer for supplemental hooks.
   * Delivery-only hook payloads NEVER authorize ingest or durable mutations (H03 / H06).
   */
  normalizeHookPrompt(
    stdinText: string,
    versionAssessment: HostVersionAssessmentV1,
  ): ReturnType<typeof normalizeCodexUserPromptSubmit> {
    return normalizeCodexUserPromptSubmit(stdinText, versionAssessment);
  }

  /**
   * Kernel-backed composed turn: compiles from durable storage + live pending, records delivery receipt,
   * and returns an invocation boundary observation with strictly non-resumed fresh context.
   */
  compileBackedTurn(input: {
    readonly coords: WorkspaceCoordinates;
    readonly grantId: string;
    readonly turnId: string;
    readonly deliveryId?: string;
    readonly latest: string;
    readonly tags: readonly string[];
    readonly read?: ExplicitReadRequest;
    readonly reads?: readonly ExplicitReadRequest[];
    readonly budgetBytes: number;
    readonly softOptionalBudgetBytes?: number;
    readonly softTagTableMaxBytes?: number;
    readonly includeTagCatalogue?: boolean;
    readonly compactRender?: boolean;
    readonly explicitOnly?: boolean;
    readonly usage?: UsageMeasurement;
    /** Optional final host-side transform (e.g. per-reader fading or visible team instructions) bound into the durable receipt! */
    readonly transformSent?: (
      sent: readonly string[],
      payload: CompiledPacketPayload,
      entryMeta: readonly HostRenderedEntryMeta[],
    ) => readonly string[] | TransformedHostSentResult;
  }):
    | {
        readonly status: "ready";
        readonly packetId: string;
        readonly deliveryId: string;
        readonly snapshotRevision: number;
        readonly observation: ComposedInvocationObservation;
        readonly deliveredRevisionIds: readonly string[];
        readonly indexOnlyRevisionIds: readonly string[];
        readonly cueOnlyRevisionIds: readonly string[];
        readonly deliveredEntryByRevisionId: ReadonlyMap<string, string>;
        readonly readStatus?: "delivered" | "limited" | "unavailable";
        readonly readRevisionId?: string | null;
        readonly readOutcomes?: readonly ExplicitReadOutcome[];
        readonly tagCatalogue?: readonly TagCatalogueEntry[];
        readonly omittedClaimKeys?: readonly string[];
      }
    | {
        readonly status: "denied" | "revoked" | "unavailable" | "unsupported" | "mandatory_overflow" | "conflict";
        readonly reason: string;
      } {
    if (!this.innerAdapter) {
      return { status: "unavailable", reason: "kernel_not_attached" };
    }
    let structuredDelivery: {
      readonly deliveredRevisionIds: readonly string[];
      readonly indexOnlyRevisionIds: readonly string[];
      readonly cueOnlyRevisionIds: readonly string[];
      readonly deliveredEntryByRevisionId: ReadonlyMap<string, string>;
    } = {
      deliveredRevisionIds: [],
      indexOnlyRevisionIds: [],
      cueOnlyRevisionIds: [],
      deliveredEntryByRevisionId: new Map<string, string>(),
    };
    const compiled = this.innerAdapter.compileTurn({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords: input.coords,
      grantId: input.grantId,
      turnId: input.turnId,
      deliveryId: input.deliveryId,
      input: input.latest,
      tags: input.tags,
      ...(input.read !== undefined ? { read: input.read } : {}),
      ...(input.reads !== undefined ? { reads: input.reads } : {}),
      budgetBytes: input.budgetBytes,
      ...(input.softOptionalBudgetBytes !== undefined
        ? { softOptionalBudgetBytes: input.softOptionalBudgetBytes }
        : {}),
      ...(input.softTagTableMaxBytes !== undefined
        ? { softTagTableMaxBytes: input.softTagTableMaxBytes }
        : {}),
      ...(input.includeTagCatalogue === true ? { includeTagCatalogue: true } : {}),
      ...(input.compactRender === true ? { compactRender: true } : {}),
      ...(input.explicitOnly === true ? { explicitOnly: true } : {}),
      usage: input.usage ?? "unknown",
      renderHostPayload: (ready, mode) => {
        const base = renderCompiledPacketForHost(ready.payload, mode);
        let sent: readonly string[];
        let deliveredProjectRevIds: ReadonlySet<string>;
        const indexOnlySet = new Set<string>();
        const cueOnlySet = new Set<string>();
        const deliveredEntryByRevId = new Map<string, string>();

        if (input.transformSent) {
          const transformed = input.transformSent(base.sent, ready.payload, base.entryMeta);
          if (Array.isArray(transformed)) {
            sent = [...transformed];
            const hasAppendedLatest =
              ready.payload.input.trim().length > 0 &&
              sent.length > 0 &&
              sent[sent.length - 1] === ready.payload.input;
            const deliveredNoteEntries = hasAppendedLatest ? sent.slice(0, -1) : sent;
            const parsedRevIds = new Set<string>();
            for (const entry of deliveredNoteEntries) {
              const hdr = parseHostSegmentHeader(entry);
              if (hdr && hdr.scope !== "team" && hdr.rev) {
                parsedRevIds.add(hdr.rev);
                deliveredEntryByRevId.set(hdr.rev, entry);
                if (hdr.status === "index_only") indexOnlySet.add(hdr.rev);
                else if (hdr.level === "cue") cueOnlySet.add(hdr.rev);
              }
            }
            deliveredProjectRevIds = parsedRevIds;
          } else {
            const structured = transformed as TransformedHostSentResult;
            sent = [...structured.sent];
            deliveredProjectRevIds = new Set(structured.deliveredRevisionIds);
            for (const id of structured.indexOnlyRevisionIds ?? []) indexOnlySet.add(id);
            for (const id of structured.cueOnlyRevisionIds ?? []) cueOnlySet.add(id);
            if (structured.deliveredEntryByRevisionId) {
              for (const [id, entry] of structured.deliveredEntryByRevisionId.entries()) {
                deliveredEntryByRevId.set(id, entry);
              }
            }
          }
        } else {
          sent = base.sent;
          const baseRevIds = new Set<string>();
          for (let i = 0; i < base.entryMeta.length; i += 1) {
            const meta = base.entryMeta[i]!;
            if (meta.kind === "note") {
              baseRevIds.add(meta.revisionId);
              deliveredEntryByRevId.set(meta.revisionId, base.sent[i]!);
              if (meta.status === "index_only") indexOnlySet.add(meta.revisionId);
              else if (meta.level === "cue") cueOnlySet.add(meta.revisionId);
            }
          }
          deliveredProjectRevIds = baseRevIds;
        }

        const renderedBytes = Buffer.byteLength(sent.join("\n"), "utf8");
        const renderedBodyDigest = syncCanonicalSha256({ mode, sent, renderedBytes });
        const deliveredRevisionIds = ready.focusedDecisions
          .map((d) => d.revisionId)
          .filter((revId) => deliveredProjectRevIds.has(revId));
        structuredDelivery = {
          deliveredRevisionIds,
          indexOnlyRevisionIds: [...indexOnlySet],
          cueOnlyRevisionIds: [...cueOnlySet],
          deliveredEntryByRevisionId: deliveredEntryByRevId,
        };
        return { sent, renderedBytes, renderedBodyDigest, deliveredRevisionIds };
      },
    });
    if (compiled.status !== "ready") {
      return {
        status: compiled.status,
        reason:
          "reason" in compiled
            ? compiled.reason
            : compiled.status === "mandatory_overflow"
              ? "rendered_packet_exceeds_budget_bytes"
              : "compile_not_ready",
      };
    }

    const rendered =
      compiled.renderedSent !== undefined &&
      compiled.renderedBytes !== undefined &&
      compiled.renderedBodyDigest !== undefined
        ? {
            sent: compiled.renderedSent,
            renderedBytes: compiled.renderedBytes,
            renderedBodyDigest: compiled.renderedBodyDigest,
          }
        : renderCompiledPacketForHost(compiled.payload, this.declaredCapability);

    const observation: ComposedInvocationObservation = {
      mode: this.declaredCapability,
      sent: [...rendered.sent],
      resumePriorSession: false,
      usage: input.usage ?? "unknown",
      excludedNativeCount: 0,
      invocationId: `inv-${this.adapterId}-${randomUUID()}`,
      observedVisibility: "assembled",
      renderedBytes: rendered.renderedBytes,
      bodyDigest: rendered.renderedBodyDigest,
    };
    this.receipts.push(observation);

    let readFields: {
      readonly readStatus: "delivered" | "limited" | "unavailable";
      readonly readRevisionId: string | null;
    } | null = null;
    if (input.read !== undefined) {
      const rawStatus = compiled.readStatus ?? "unavailable";
      const rawRevId = compiled.readRevisionId ?? null;
      if (rawStatus === "delivered" || rawStatus === "limited") {
        if (rawRevId !== null && !structuredDelivery.deliveredRevisionIds.includes(rawRevId)) {
          readFields = { readStatus: "limited", readRevisionId: null };
        } else {
          readFields = { readStatus: rawStatus, readRevisionId: rawRevId };
        }
      } else {
        readFields = { readStatus: "unavailable", readRevisionId: null };
      }
    }

    let readOutcomesField: readonly ExplicitReadOutcome[] | undefined;
    if (input.reads !== undefined && compiled.readOutcomes !== undefined) {
      readOutcomesField = compiled.readOutcomes.map((outcome) => {
        if (outcome.status === "delivered" || outcome.status === "limited") {
          if (
            outcome.revisionId !== null &&
            !structuredDelivery.deliveredRevisionIds.includes(outcome.revisionId)
          ) {
            return { claimKey: outcome.claimKey, revisionId: null, status: "limited" as const };
          }
          return {
            claimKey: outcome.claimKey,
            revisionId: outcome.revisionId,
            status: outcome.status,
          };
        }
        return { claimKey: outcome.claimKey, revisionId: null, status: "unavailable" as const };
      });
    }

    return {
      status: "ready",
      packetId: compiled.packetId,
      deliveryId: compiled.deliveryId ?? "",
      snapshotRevision: compiled.snapshotRevision,
      observation,
      deliveredRevisionIds: structuredDelivery.deliveredRevisionIds,
      indexOnlyRevisionIds: structuredDelivery.indexOnlyRevisionIds,
      cueOnlyRevisionIds: structuredDelivery.cueOnlyRevisionIds,
      deliveredEntryByRevisionId: structuredDelivery.deliveredEntryByRevisionId,
      ...(readFields !== null ? readFields : {}),
      ...(readOutcomesField !== undefined ? { readOutcomes: readOutcomesField } : {}),
      ...(compiled.tagCatalogue !== undefined ? { tagCatalogue: compiled.tagCatalogue } : {}),
      ...(compiled.omittedClaimKeys !== undefined
        ? { omittedClaimKeys: compiled.omittedClaimKeys }
        : {}),
    };
  }

  /**
   * Bounded scientist action loop (1B-2 / B01 / H01):
   * Verifies that any prediction precedes its corresponding observation, separates hypotheses
   * from witnessed evidence, and retains unresolved questions when observations are absent or inconclusive.
   */
  runScientistActionLoop(input: {
    readonly turnId: string;
    readonly actions: readonly ScientistAction[];
    readonly usage?: UsageMeasurement;
  }): ScientistTurnLoopResult {
    const hypotheses: string[] = [];
    const predictions: string[] = [];
    const observations: string[] = [];
    const unresolvedQuestions: string[] = [];
    const proposedRevisions: { readonly claimKey: string; readonly statement: string }[] = [];
    let answer: string | null = null;
    let firstPredictionIdx = -1;
    let firstObservationIdx = -1;

    for (const [idx, action] of input.actions.entries()) {
      switch (action.kind) {
        case "hypothesis":
          hypotheses.push(action.statement);
          break;
        case "prediction":
          if (firstPredictionIdx < 0) firstPredictionIdx = idx;
          predictions.push(action.statement);
          break;
        case "observation":
          if (firstObservationIdx < 0) firstObservationIdx = idx;
          observations.push(action.statement);
          break;
        case "experiment_request":
          unresolvedQuestions.push(action.statement);
          break;
        case "note_proposal":
          proposedRevisions.push({
            claimKey: action.targetClaimKey ?? "unkeyed-proposal",
            statement: action.statement,
          });
          break;
        case "answer":
          answer = action.statement;
          break;
      }
    }

    if (hypotheses.length > 0 && observations.length === 0 && unresolvedQuestions.length === 0) {
      unresolvedQuestions.push(`Unverified hypothesis: ${hypotheses[0]}`);
    }

    return {
      turnId: input.turnId,
      predictionStatedBeforeObservation:
        firstPredictionIdx >= 0 &&
        (firstObservationIdx < 0 || firstPredictionIdx < firstObservationIdx),
      hypotheses,
      predictions,
      observations,
      unresolvedQuestions,
      answer,
      proposedRevisions,
      usage: input.usage ?? "unknown",
    };
  }

  listInvocationReceipts(): readonly ComposedInvocationObservation[] {
    return this.receipts.map((r) => structuredClone(r));
  }
}
