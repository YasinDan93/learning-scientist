import { randomUUID } from "node:crypto";
import { evaluateArtifactAttribution } from "../artifacts/attribution.ts";
import { tierForNewRevision } from "../core/trust-tier.ts";
import type { ExtractedLinearRate } from "../extraction/legacy-rate-extractor.ts";
import { extractRateFromPlainText } from "../extraction/multilingual-rate.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type EventDisposition,
  type EvidenceEdgeRecord,
  type NoteRevisionRecord,
  type RecallLifecycleRecord,
} from "../store/types.ts";
import {
  computeCrossScriptFlags,
  inheritRestatedFlags,
  snapshotActiveRateRules,
} from "./cross-script-review.ts";
import { loadM2Sidecar, mutateM2SidecarLocked } from "./sidecar.ts";
import type {
  ArtifactLearningCaptureInput,
  LearningCaptureInput,
  PersistedM2SidecarState,
  StructuredWorkedRule,
} from "./types.ts";
import {
  findActiveConflictRevisionsForClaim,
  findActiveRevisionsForUnitPair,
  findLatestActiveRevisionForClaim,
  findResolvedLegacyConflictRevisionIds,
  isIndependentConflictWithPrior,
  isRestatementOfPrior,
  isWorkspacePaused,
  normalizeMessageLineage,
  openAuthorizedWorkspaceKernelReadOnly,
  openWorkspaceKernel,
  rateClaimKey,
  rateDomainTags,
  tryParseStructuredRule,
} from "./workspace-store.ts";

/**
 * Cross-process durable capture path (2A / 1D):
 * - Processes EVERY message in the batch independently (multi-fact capture preserves all facts!);
 * - Distinguishes verified facts (`supported_in_context`) from unmeasured hypotheses (`question` / `proposed`)
 *   and arithmetically contradictory or conflicting independent observations (`mistake` / `disputed`);
 * - Retains existing verified facts when a later hypothetical alternative arrives;
 * - Retains the original witness identity on same-lineage restatements without duplicating independent evidence;
 * - Scopes claim keys by operating condition/mode so compatible modes coexist without overwriting each other!
 */
export function runLearningCapture(input: LearningCaptureInput): {
  readonly accepted: boolean;
  readonly paused?: boolean;
  readonly projectNamespace: string;
  readonly ingestedEventIds: readonly string[];
  readonly settledRevisionIds: readonly string[];
  readonly commitId: string | null;
  readonly snapshotRevision: number;
  readonly contiguousCursor: number;
} {
  // Respect paused state from unified 4B LocalNoteManager!
  if (isWorkspacePaused(input.workspace)) {
    const opened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
      observation: input.workspaceObservation,
    });
    if (opened.status === "blank") {
      return {
        accepted: true,
        paused: true,
        projectNamespace: opened.projectNamespace,
        ingestedEventIds: [],
        settledRevisionIds: [],
        commitId: null,
        snapshotRevision: 0,
        contiguousCursor: 0,
      };
    }
    if (opened.status !== "ok") {
      throw new Error(`Failed to initialize workspace epoch: ${opened.reason}`);
    }
    const handle = opened.handle;
    try {
      const stream = handle.repo.getStreamEpoch(handle.coords);
      return {
        accepted: true,
        paused: true,
        projectNamespace: handle.projectNamespace,
        ingestedEventIds: [],
        settledRevisionIds: [],
        commitId: null,
        snapshotRevision: stream?.snapshotRevision ?? 0,
        contiguousCursor: stream?.contiguousCursor ?? 0,
      };
    } finally {
      handle.close();
    }
  }

  const handle = openWorkspaceKernel(input.workspace, {
    principal: input.principal,
    observation: input.workspaceObservation,
  });
  try {
    const { kernel, repo, grant, coords, projectNamespace } = handle;
    const nowMs = Date.now();
    const priorRateRules = snapshotActiveRateRules(repo, coords);

    // Pre-scan messages for problem context & per-message extracted rates.
    let lastUserQuestionText = "";
    const parsedPerMessage = input.messages.map((msg) => {
      if (msg.role === "user" && msg.text.includes("?")) {
        lastUserQuestionText = msg.text;
      }
      const rate = extractRateFromPlainText(msg.text);
      return {
        msg,
        rate,
        claimKey: rate ? rateClaimKey(rate) : null,
        problemContext: lastUserQuestionText,
      };
    });

    // Track in-batch tentative assistant attempts by claimKey so a later user correction in the
    // same batch supersedes it cleanly without creating conflicting duplicate revisions.
    const confirmedUserClaimsInBatch = new Set<string>();
    const assistantAttemptByClaimInBatch = new Map<string, { eventId: string; rate: ExtractedLinearRate }>();
    for (const item of parsedPerMessage) {
      if (!item.rate || !item.claimKey) continue;
      if (item.msg.role === "assistant") {
        assistantAttemptByClaimInBatch.set(item.claimKey, {
          eventId: item.msg.eventId,
          rate: item.rate,
        });
      } else if (!item.rate.isHypothesis) {
        confirmedUserClaimsInBatch.add(item.claimKey);
      }
    }

    // 1. Ingest every host message chronologically through ScientistKernel.ingest!
    const ingestedItems: {
      readonly parsed: (typeof parsedPerMessage)[number];
      readonly sequence: number;
      readonly payloadDigest: string;
      readonly priorDurableRev: NoteRevisionRecord | null;
    }[] = [];

    for (const parsed of parsedPerMessage) {
      const priorDurableRev = parsed.claimKey
        ? findLatestActiveRevisionForClaim(repo, coords, parsed.claimKey)
        : null;
      const priorDurableRule = tryParseStructuredRule(priorDurableRev?.effectiveContent.detail);
      const hasOpenDurableConflict = parsed.claimKey
        ? findActiveConflictRevisionsForClaim(repo, coords, parsed.claimKey).length > 0
        : false;
      const isCorrectionTarget =
        parsed.msg.role === "user" &&
        parsed.rate !== null &&
        !parsed.rate.isHypothesis &&
        !parsed.rate.hasArithmeticContradiction &&
        priorDurableRev !== null &&
        parsed.claimKey !== null &&
        !hasOpenDurableConflict &&
        !isRestatementOfPrior(parsed.msg, parsed.rate, priorDurableRev, priorDurableRule) &&
        !isIndependentConflictWithPrior(parsed.msg, parsed.rate, priorDurableRev, priorDurableRule);

      const res = kernel.ingest({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        eventId: parsed.msg.eventId,
        intent: isCorrectionTarget ? "replace" : "observe",
        authority: parsed.msg.role === "user" ? "authorized_user" : "quoted_data",
        sourceKind: "chat",
        text: parsed.msg.text,
        observedAt: parsed.msg.observedAt ?? nowMs,
        scopedClaimKey: isCorrectionTarget
          ? { scope: "project", claimKey: parsed.claimKey! }
          : null,
        baseRevisionId: isCorrectionTarget ? priorDurableRev!.revisionId : null,
        replayLocator: {
          exactLocator: `host-event://${parsed.msg.eventId}`,
          sourceVersion: "v1",
        },
      });
      if (res.status === "accepted" || res.status === "duplicate") {
        if (res.status === "duplicate" && res.alreadyCommitted) {
          continue;
        }
        ingestedItems.push({
          parsed,
          sequence: res.event.sequence,
          payloadDigest: res.event.payloadDigest,
          priorDurableRev,
        });
      } else {
        throw new Error(`Ingest rejected (${res.status}): ${res.reason}`);
      }
    }

    if (ingestedItems.length === 0) {
      const stream = repo.getStreamEpoch(coords);
      return {
        accepted: true,
        projectNamespace,
        ingestedEventIds: [],
        settledRevisionIds: [],
        commitId: null,
        snapshotRevision: stream?.snapshotRevision ?? 0,
        contiguousCursor: stream?.contiguousCursor ?? 0,
      };
    }

    // 2. Build atomic multi-fact settlement covering EVERY message in this batch!
    const stream = repo.getStreamEpoch(coords)!;
    const newRevisions: NoteRevisionRecord[] = [];
    const newLifecycles: RecallLifecycleRecord[] = [];
    const newEvidenceEdges: EvidenceEdgeRecord[] = [];
    const dispositions: EventDisposition[] = [];
    const eventPayloadDigests: Record<string, string> = {};
    const autoVariantChapters: PersistedM2SidecarState["bookChapters"][number][] = [];

    // Track latest revision published per claimKey inside THIS batch so multiple messages updating
    // the exact same claimKey chain cleanly without colliding.
    const publishedInBatchByClaim = new Map<string, NoteRevisionRecord>();

    for (let idx = 0; idx < ingestedItems.length; idx += 1) {
      const item = ingestedItems[idx]!;
      const { msg, rate, claimKey, problemContext } = item.parsed;
      eventPayloadDigests[msg.eventId] = item.payloadDigest;

      if (!rate || !claimKey) {
        dispositions.push({
          eventId: msg.eventId,
          sequence: item.sequence,
          kind: "absorbed_transient",
          detail: "Captured in chronological turn context",
        });
        continue;
      }

      // If an assistant guess is immediately corrected in the SAME batch, absorb the assistant event
      // and capture its wrongRate on the user correction!
      if (msg.role === "assistant" && confirmedUserClaimsInBatch.has(claimKey)) {
        dispositions.push({
          eventId: msg.eventId,
          sequence: item.sequence,
          kind: "absorbed_transient",
          detail: "Superseded by user correction in the same turn",
        });
        continue;
      }

      const priorRev = publishedInBatchByClaim.get(claimKey) ?? item.priorDurableRev;
      const priorRule = tryParseStructuredRule(priorRev?.effectiveContent.detail);
      const incomingLineage = normalizeMessageLineage(msg);
      const tags = rateDomainTags(rate);
      const condDesc = rate.condition
        ? `Only applies under ${rate.condition.conditionLabel} in ${projectNamespace}.`
        : `Applies within ${projectNamespace} when computing ${rate.outputUnit}s from ${rate.inputUnit}s under current workspace configuration.`;
      const applicabilityText = rate.condition
        ? `${rate.condition.strictOnly ? "Only " : ""}${rate.condition.conditionLabel} (${rate.inputUnit}->${rate.outputUnit})`
        : `project-scoped ${rate.inputUnit}->${rate.outputUnit} conversion`;

      if (rate.hasArithmeticContradiction) {
        // Self-contradictory observation arithmetic -> NEVER certify nominal rate as `supported_in_context`!
        const contradictionClaimKey =
          priorRev?.validity === "supported_in_context"
            ? `${claimKey}#contradiction:${msg.eventId}`
            : claimKey;
        const revId = `rev-disputed-${claimKey.replace(/[^a-z0-9_-]+/gi, "-")}-${randomUUID().slice(0, 8)}`;
        const reasonLabel = `Contradictory source arithmetic (${rate.contradictoryCheck ?? "measurement does not match stated rate"}); cannot certify nominal rate.`;
        const structured: StructuredWorkedRule = {
          format: "worked_rule_v1",
          ruleKind: "linear_rate",
          problem: problemContext || `Verify ${rate.outputUnit}s per ${rate.inputUnit}`,
          conditions: `${reasonLabel} ${condDesc}`,
          conditionKey: rate.condition?.conditionKey ?? null,
          strictConditionOnly: rate.condition?.strictOnly ?? false,
          wrongJudgment: `Nominal ${rate.rate} ${rate.outputUnit}s per ${rate.inputUnit} conflicted with stated measurement`,
          errorCause: rate.contradictoryCheck,
          checkedExample: null,
          method: `disputed_arithmetic_rate: ${rate.outputUnit} = ${rate.inputUnit} * ${rate.rate}`,
          rate: rate.rate,
          inputUnit: rate.inputUnit,
          outputUnit: rate.outputUnit,
          sourceEventIds: [msg.eventId],
          lineages: incomingLineage ? [incomingLineage] : undefined,
          baseClaimKey: claimKey,
        };
        const rev: NoteRevisionRecord = {
          revisionId: revId,
          parentRevisionId: priorRev?.revisionId ?? null,
          supersededTargetRevisionId: null,
          scope: "project",
          projectNamespace,
          claimKey: contradictionClaimKey,
          kind: "mistake",
          effectiveContent: {
            label: `Disputed arithmetic: ${rate.outputUnit} per ${rate.inputUnit}${rate.condition ? ` (${rate.condition.conditionLabel})` : ""}`,
            summary: reasonLabel,
            conditions: structured.conditions,
            detail: `${reasonLabel}\nSTRUCTURED_RULE_JSON:${JSON.stringify(structured)}`,
            tags,
          },
          applicability: `disputed source arithmetic (${applicabilityText})`,
          validity: "disputed",
          trustTier: tierForNewRevision("disputed", priorRev?.trustTier),
          counterexample: rate.contradictoryCheck ?? reasonLabel,
          provenance: {
            sourceKind: "chat",
            sourceRef: `host-event://${msg.eventId}`,
            observedAt: msg.observedAt ?? nowMs,
            originatingTaskId: `capture-${msg.eventId}`,
          },
          grantId: grant.grantId,
          grantGeneration: grant.generation,
          createdAt: nowMs + idx,
          author: grant.principal,
        };
        newRevisions.push(rev);
        if (contradictionClaimKey === claimKey) {
          publishedInBatchByClaim.set(claimKey, rev);
        }
        newLifecycles.push({
          revisionId: revId,
          projectNamespace,
          scope: "project",
          exposure: "detail",
          retentionState: "active",
          dependencyInvalidated: false,
          invalidationReason: null,
          erasureMarker: null,
          updatedAt: nowMs + idx,
        });
        newEvidenceEdges.push({
          edgeId: `edge-${randomUUID().slice(0, 10)}`,
          projectNamespace,
          originatingTaskId: `capture-${msg.eventId}`,
          observationId: msg.eventId,
          sourceKind: "chat",
          grantId: grant.grantId,
          grantGeneration: grant.generation,
          targetRevisionId: revId,
          outcome: "gap",
          outcomeDetail: reasonLabel,
          boundObjectId: null,
          boundObjectVersion: null,
          exactLocator: `host-event://${msg.eventId}`,
          createdAt: nowMs + idx,
        });
        dispositions.push({
          eventId: msg.eventId,
          sequence: item.sequence,
          kind: "published_revision",
          publishedRevisionId: revId,
        });
        continue;
      }

      if (msg.role === "assistant" || rate.isHypothesis) {
        // Unmeasured user hypothesis OR unconfirmed assistant attempt -> NEVER `supported_in_context`!
        // If a witnessed `supported_in_context` rule already exists for `claimKey`, park the hypothesis
        // under a distinct `hypothesis:` claimKey so it NEVER shadows or erases the witnessed result!
        const hasSupportedPrior = priorRev?.validity === "supported_in_context";
        const hypClaimKey = hasSupportedPrior
          ? `hypothesis:${claimKey}:${msg.eventId}`
          : claimKey;
        const revId = `rev-hypothesis-${claimKey.replace(/[^a-z0-9_-]+/gi, "-")}-${randomUUID().slice(0, 8)}`;
        const reasonLabel =
          msg.role === "assistant"
            ? `Unconfirmed assistant attempt (${rate.rate} ${rate.outputUnit}s per ${rate.inputUnit}); verify before acting.`
            : `Unmeasured hypothesis (${rate.rate} ${rate.outputUnit}s per ${rate.inputUnit}); measurement required before acting.`;
        const structured: StructuredWorkedRule = {
          format: "worked_rule_v1",
          ruleKind: "linear_rate",
          problem: problemContext || `Verify ${rate.outputUnit}s per ${rate.inputUnit}`,
          conditions: `${reasonLabel} ${condDesc}`,
          conditionKey: rate.condition?.conditionKey ?? null,
          strictConditionOnly: rate.condition?.strictOnly ?? false,
          wrongJudgment: null,
          errorCause: null,
          checkedExample: null,
          method: `unverified_hypothesis_rate: ${rate.outputUnit} = ${rate.inputUnit} * ${rate.rate}`,
          rate: rate.rate,
          inputUnit: rate.inputUnit,
          outputUnit: rate.outputUnit,
          sourceEventIds: [msg.eventId],
          lineages: incomingLineage ? [incomingLineage] : undefined,
          baseClaimKey: claimKey,
        };
        const rev: NoteRevisionRecord = {
          revisionId: revId,
          parentRevisionId: priorRev?.revisionId ?? null,
          supersededTargetRevisionId: priorRev?.validity === "proposed" ? priorRev.revisionId : null,
          scope: "project",
          projectNamespace,
          claimKey: hypClaimKey,
          kind: "question",
          effectiveContent: {
            label: `Hypothesis: ${rate.outputUnit} per ${rate.inputUnit}${rate.condition ? ` (${rate.condition.conditionLabel})` : ""}`,
            summary: reasonLabel,
            conditions: structured.conditions,
            detail: `${reasonLabel}\nSTRUCTURED_RULE_JSON:${JSON.stringify(structured)}`,
            tags,
          },
          applicability: `unverified hypothesis (${applicabilityText})`,
          validity: "proposed",
          trustTier: tierForNewRevision("proposal"),
          provenance: {
            sourceKind: "chat",
            sourceRef: `host-event://${msg.eventId}`,
            observedAt: msg.observedAt ?? nowMs,
            originatingTaskId: `capture-${msg.eventId}`,
          },
          grantId: grant.grantId,
          grantGeneration: grant.generation,
          createdAt: nowMs + idx,
          author: msg.role === "assistant" ? "assistant" : grant.principal,
        };
        newRevisions.push(rev);
        if (!hasSupportedPrior) {
          publishedInBatchByClaim.set(claimKey, rev);
        }
        newLifecycles.push({
          revisionId: revId,
          projectNamespace,
          scope: "project",
          exposure: "summary",
          retentionState: "active",
          dependencyInvalidated: false,
          invalidationReason: null,
          erasureMarker: null,
          updatedAt: nowMs + idx,
        });
        newEvidenceEdges.push({
          edgeId: `edge-${randomUUID().slice(0, 10)}`,
          projectNamespace,
          originatingTaskId: `capture-${msg.eventId}`,
          observationId: msg.eventId,
          sourceKind: "chat",
          grantId: grant.grantId,
          grantGeneration: grant.generation,
          targetRevisionId: revId,
          outcome: "gap",
          outcomeDetail: reasonLabel,
          boundObjectId: null,
          boundObjectVersion: null,
          exactLocator: `host-event://${msg.eventId}`,
          createdAt: nowMs + idx,
        });
        dispositions.push({
          eventId: msg.eventId,
          sequence: item.sequence,
          kind: "published_revision",
          publishedRevisionId: revId,
        });
        continue;
      }

      // Same-lineage or explicit restatement of an already-witnessed consistent rate:
      // retain the original witness revision & sourceEventIds instead of replacing it with the quotation!
      if (isRestatementOfPrior(msg, rate, priorRev, priorRule)) {
        dispositions.push({
          eventId: msg.eventId,
          sequence: item.sequence,
          kind: "absorbed_transient",
          detail: `Restatement of existing witnessed observation ${priorRev!.revisionId} (lineage=${incomingLineage ?? "same"})`,
        });
        continue;
      }

      // Two independent observations with distinct explicit lineages disagreeing on the same condition,
      // OR an un-reconciled additional run arriving while a conflict is already open for `claimKey`:
      // preserve ALL sides (do NOT overwrite or silently resolve via a newer timestamp) until explicit reconciliation!
      const priorResolvedByApi = priorRule?.resolvedByDisputeApi === true;
      const alreadyResolvedConflictIds = new Set(
        priorResolvedByApi ? (priorRule?.resolvedConflictRevisionIds ?? []) : [],
      );
      const openConflictsForClaim = [
        ...findActiveConflictRevisionsForClaim(repo, coords, claimKey),
        ...newRevisions.filter(
          (r) =>
            r.claimKey.startsWith(`${claimKey}#alt:`) &&
            r.validity === "disputed" &&
            !alreadyResolvedConflictIds.has(r.revisionId),
        ),
      ].filter((r) => !alreadyResolvedConflictIds.has(r.revisionId));
      const conflictsAgainstExisting =
        isIndependentConflictWithPrior(msg, rate, priorRev, priorRule) ||
        openConflictsForClaim.length > 0;
      if (conflictsAgainstExisting && priorRev) {
        const counterpartRev =
          openConflictsForClaim.find((r) => {
            const cRule = tryParseStructuredRule(r.effectiveContent.detail);
            return cRule?.rate !== undefined && Math.abs(cRule.rate - rate.rate) >= 1e-9;
          }) ?? priorRev;
        const counterpartRule = tryParseStructuredRule(counterpartRev.effectiveContent.detail);
        const conflictClaimKey = `${claimKey}#alt:${msg.eventId}`;
        const revId = `rev-conflict-${claimKey.replace(/[^a-z0-9_-]+/gi, "-")}-${randomUUID().slice(0, 8)}`;
        const conflictCheckedExample =
          rate.witnessedInput !== undefined && rate.witnessedOutput !== undefined
            ? `${rate.witnessedInput} ${rate.inputUnit}s * ${rate.rate} = ${rate.witnessedOutput} ${rate.outputUnit}s`
            : null;
        const reasonLabel = `Conflicting independent measurement (${rate.rate} ${rate.outputUnit}s per ${rate.inputUnit}) remains unresolved against observation ${counterpartRev.revisionId} (${counterpartRule?.rate} ${rate.outputUnit}s per ${rate.inputUnit}); reconcile before acting.`;
        const structured: StructuredWorkedRule = {
          format: "worked_rule_v1",
          ruleKind: "linear_rate",
          problem: problemContext || priorRule?.problem || `Reconcile ${rate.outputUnit}s per ${rate.inputUnit}`,
          conditions: condDesc,
          conditionKey: rate.condition?.conditionKey ?? null,
          strictConditionOnly: rate.condition?.strictOnly ?? false,
          wrongJudgment: null,
          errorCause: reasonLabel,
          checkedExample: conflictCheckedExample,
          method: `conflicting_rate: ${rate.outputUnit} = ${rate.inputUnit} * ${rate.rate}`,
          rate: rate.rate,
          inputUnit: rate.inputUnit,
          outputUnit: rate.outputUnit,
          sourceEventIds: [msg.eventId],
          lineages: incomingLineage ? [incomingLineage] : undefined,
          baseClaimKey: claimKey,
          conflictsWithRevisionId: counterpartRev.revisionId,
        };
        const rev: NoteRevisionRecord = {
          revisionId: revId,
          parentRevisionId: priorRev.revisionId,
          supersededTargetRevisionId: null,
          scope: "project",
          projectNamespace,
          claimKey: conflictClaimKey,
          kind: "mistake",
          effectiveContent: {
            label: `Conflicting measurement: ${rate.outputUnit} per ${rate.inputUnit}${rate.condition ? ` (${rate.condition.conditionLabel})` : ""}`,
            summary: reasonLabel,
            conditions: structured.conditions,
            detail:
              `Problem: ${structured.problem}\n` +
              `Method: ${structured.method}\n` +
              (conflictCheckedExample ? `Reported example (unverified): ${conflictCheckedExample}\n` : "") +
              `Conflicts with: ${counterpartRev.revisionId}\n` +
              `STRUCTURED_RULE_JSON:${JSON.stringify(structured)}`,
            tags,
          },
          applicability: `conflicting independent observation (${applicabilityText})`,
          validity: "disputed",
          trustTier: tierForNewRevision("disputed", priorRev.trustTier),
          counterexample: `${rate.rate} ${rate.outputUnit}s/${rate.inputUnit} vs ${counterpartRule?.rate} ${rate.outputUnit}s/${rate.inputUnit}`,
          provenance: {
            sourceKind: "chat",
            sourceRef: `host-event://${msg.eventId}`,
            observedAt: msg.observedAt ?? nowMs,
            originatingTaskId: `capture-${msg.eventId}`,
          },
          grantId: grant.grantId,
          grantGeneration: grant.generation,
          createdAt: nowMs + idx,
          author: grant.principal,
        };
        newRevisions.push(rev);
        newLifecycles.push({
          revisionId: revId,
          projectNamespace,
          scope: "project",
          exposure: "detail",
          retentionState: "active",
          dependencyInvalidated: false,
          invalidationReason: null,
          erasureMarker: null,
          updatedAt: nowMs + idx,
        });
        newEvidenceEdges.push({
          edgeId: `edge-${randomUUID().slice(0, 10)}`,
          projectNamespace,
          originatingTaskId: `capture-${msg.eventId}`,
          observationId: msg.eventId,
          sourceKind: "chat",
          grantId: grant.grantId,
          grantGeneration: grant.generation,
          targetRevisionId: revId,
          outcome: "observed",
          outcomeDetail: reasonLabel,
          boundObjectId: null,
          boundObjectVersion: null,
          exactLocator: `host-event://${msg.eventId}`,
          createdAt: nowMs + idx,
        });
        dispositions.push({
          eventId: msg.eventId,
          sequence: item.sequence,
          kind: "published_revision",
          publishedRevisionId: revId,
        });
        continue;
      }

      // Confirmed authorized user measurement / correction -> publish `supported_in_context`!
      const batchWrong = assistantAttemptByClaimInBatch.get(claimKey)?.rate.rate;
      const wrongRate = rate.wrongRate ?? batchWrong ?? priorRule?.rate;
      const revId = `rev-${claimKey.replace(/[^a-z0-9_-]+/gi, "-")}-${randomUUID().slice(0, 8)}`;
      const priorProblem =
        problemContext ||
        priorRule?.problem ||
        `Compute ${rate.outputUnit}s from ${rate.inputUnit}s${rate.condition ? ` (${rate.condition.conditionLabel})` : ""}`;
      const wrongJudgment =
        wrongRate !== undefined && wrongRate !== rate.rate
          ? `Used outdated rate ${wrongRate} ${rate.outputUnit}s per ${rate.inputUnit}`
          : priorRule?.wrongJudgment ?? null;
      const errorCause =
        wrongRate !== undefined && wrongRate !== rate.rate
          ? `Applied unverified/stale setting (${wrongRate}) instead of workspace-verified ${rate.rate} ${rate.outputUnit}s per ${rate.inputUnit}`
          : null;
      const checkedExample =
        rate.witnessedInput !== undefined && rate.witnessedOutput !== undefined
          ? `${rate.witnessedInput} ${rate.inputUnit}s * ${rate.rate} = ${rate.witnessedOutput} ${rate.outputUnit}s`
          : null;

      const mergedLineages = Array.from(
        new Set([
          ...(priorRule?.rate !== undefined && Math.abs(priorRule.rate - rate.rate) < 1e-9
            ? (priorRule.lineages ?? [])
            : []),
          ...(incomingLineage ? [incomingLineage] : []),
        ]),
      );
      const legacyResolvedConflictIds = findResolvedLegacyConflictRevisionIds(
        repo,
        coords,
        claimKey,
        priorRev,
        priorRule,
      );
      const preserveDisputeResolution =
        priorResolvedByApi &&
        openConflictsForClaim.length === 0 &&
        priorRule?.rate !== undefined &&
        Math.abs(priorRule.rate - rate.rate) < 1e-9;
      const nextResolvedConflictIds = preserveDisputeResolution
        ? Array.from(
            new Set([
              ...(priorRule?.resolvedConflictRevisionIds ?? []),
              ...legacyResolvedConflictIds,
            ]),
          )
        : [];

      const structured: StructuredWorkedRule = {
        format: "worked_rule_v1",
        ruleKind: "linear_rate",
        problem: priorProblem,
        conditions: condDesc,
        conditionKey: rate.condition?.conditionKey ?? null,
        strictConditionOnly: rate.condition?.strictOnly ?? false,
        wrongJudgment,
        errorCause,
        checkedExample,
        method: `linear_rate: ${rate.outputUnit} = ${rate.inputUnit} * ${rate.rate}`,
        rate: rate.rate,
        inputUnit: rate.inputUnit,
        outputUnit: rate.outputUnit,
        sourceEventIds: [msg.eventId],
        lineages: mergedLineages.length > 0 ? mergedLineages : undefined,
        baseClaimKey: claimKey,
        resolvesConflicts: preserveDisputeResolution ? true : undefined,
        resolvedByDisputeApi: preserveDisputeResolution ? true : undefined,
        resolvedConflictRevisionIds:
          nextResolvedConflictIds.length > 0 ? nextResolvedConflictIds : undefined,
      };
      const detailText =
        `Problem: ${structured.problem}\n` +
        `Method: ${structured.method}\n` +
        (wrongJudgment ? `Prior wrong judgment: ${wrongJudgment}\n` : "") +
        (errorCause ? `Error cause: ${errorCause}\n` : "") +
        (checkedExample ? `Reported example (unverified): ${checkedExample}\n` : "") +
        `STRUCTURED_RULE_JSON:${JSON.stringify(structured)}`;

      const rev: NoteRevisionRecord = {
        revisionId: revId,
        parentRevisionId: priorRev?.revisionId ?? null,
        supersededTargetRevisionId: priorRev?.revisionId ?? null,
        scope: "project",
        projectNamespace,
        claimKey,
        kind: wrongJudgment ? "mistake" : "decision",
        effectiveContent: {
          label: `${rate.outputUnit} per ${rate.inputUnit}${rate.condition ? ` (${rate.condition.conditionLabel})` : ""} conversion`,
          summary: `Use ${rate.rate} ${rate.outputUnit}s per ${rate.inputUnit}${rate.condition ? ` (${rate.condition.conditionLabel})` : ""} (${rate.outputUnit} = ${rate.inputUnit} * ${rate.rate}).`,
          conditions: structured.conditions,
          detail: detailText,
          tags,
        },
        applicability: applicabilityText,
        validity: "supported_in_context",
        trustTier: tierForNewRevision("user_confirmed"),
        provenance: {
          sourceKind: "chat",
          sourceRef: `host-event://${msg.eventId}`,
          observedAt: msg.observedAt ?? nowMs,
          originatingTaskId: `capture-${msg.eventId}`,
        },
        grantId: grant.grantId,
        grantGeneration: grant.generation,
        createdAt: nowMs + idx,
        author: grant.principal,
      };
      newRevisions.push(rev);
      publishedInBatchByClaim.set(claimKey, rev);
      newLifecycles.push({
        revisionId: revId,
        projectNamespace,
        scope: "project",
        exposure: "detail",
        retentionState: "active",
        dependencyInvalidated: false,
        invalidationReason: null,
        erasureMarker: null,
        updatedAt: nowMs + idx,
      });
      newEvidenceEdges.push({
        edgeId: `edge-${randomUUID().slice(0, 10)}`,
        projectNamespace,
        originatingTaskId: `capture-${msg.eventId}`,
        observationId: msg.eventId,
        sourceKind: "chat",
        grantId: grant.grantId,
        grantGeneration: grant.generation,
        targetRevisionId: revId,
        outcome: "observed",
        outcomeDetail: checkedExample ?? `Confirmed ${rate.rate} ${rate.outputUnit}s per ${rate.inputUnit}`,
        boundObjectId: null,
        boundObjectVersion: null,
        exactLocator: `host-event://${msg.eventId}`,
        createdAt: nowMs + idx,
      });
      dispositions.push({
        eventId: msg.eventId,
        sequence: item.sequence,
        kind: "published_revision",
        publishedRevisionId: revId,
      });

      // Automatic variant chapter indexing: if an existing confirmed revision shares the same
      // (outputUnit, inputUnit) under a DIFFERENT conditionKey, link this revision into a shared book!
      const siblingRevs = findActiveRevisionsForUnitPair(repo, coords, rate.outputUnit, rate.inputUnit).filter(
        (s) => s.claimKey !== claimKey && s.validity === "supported_in_context",
      );
      if (siblingRevs.length > 0) {
        const bookId = `book-${rate.outputUnit}-per-${rate.inputUnit}`;
        autoVariantChapters.push({
          revisionId: revId,
          sourceNoteId: siblingRevs[0]!.revisionId,
          tag: `tag:${rate.outputUnit}`,
          bookId,
          directoryPointer: `directory:${bookId}`,
          chapterPointer: `chapter:${revId}`,
          premise: applicabilityText,
          method: structured.method,
          evidenceIds: [msg.eventId],
        });
      }
    }

    const commitId = `commit-cap-${randomUUID().slice(0, 10)}`;
    const settled = kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: stream.snapshotRevision,
      commitId,
      writerId: "learning-capture-reducer",
      payloadDigest: syncCanonicalSha256({
        commitId,
        dispositions,
        newRevisions,
        newEvidenceEdges,
      }),
      dispositions,
      eventPayloadDigests,
      newRevisions,
      newLifecycles,
      newEvidenceEdges,
      nowMs,
    });

    if (settled.status !== "published" && settled.status !== "already_applied") {
      throw new Error(`Settlement failed (${settled.status}): ${settled.reason}`);
    }

    const newCrossScriptFlags = computeCrossScriptFlags(
      priorRateRules,
      ingestedItems.map((i) => i.parsed.msg),
      nowMs,
    );
    const hasExistingCrossScriptReviews =
      Object.keys(loadM2Sidecar(input.workspace).crossScriptReviews ?? {}).length > 0;
    if (
      autoVariantChapters.length > 0 ||
      Object.keys(newCrossScriptFlags).length > 0 ||
      hasExistingCrossScriptReviews
    ) {
      mutateM2SidecarLocked(input.workspace, (current) => {
        const mergedReviews = { ...(current.crossScriptReviews ?? {}) };
        let reviewsChanged = false;
        for (const [revId, flag] of Object.entries(newCrossScriptFlags)) {
          if (!Object.prototype.hasOwnProperty.call(mergedReviews, revId)) {
            mergedReviews[revId] = flag;
            reviewsChanged = true;
          }
        }
        const inherited = inheritRestatedFlags(
          { ...current, crossScriptReviews: mergedReviews },
          repo,
          coords,
          projectNamespace,
        );
        for (const [revId, flag] of Object.entries(inherited)) {
          if (!Object.prototype.hasOwnProperty.call(mergedReviews, revId)) {
            mergedReviews[revId] = flag;
            reviewsChanged = true;
          }
        }
        if (autoVariantChapters.length === 0 && !reviewsChanged) {
          return { nextState: null, result: undefined };
        }
        return {
          nextState: {
            ...current,
            ...(autoVariantChapters.length > 0
              ? { bookChapters: [...current.bookChapters, ...autoVariantChapters] }
              : {}),
            ...(reviewsChanged ? { crossScriptReviews: mergedReviews } : {}),
          },
          result: undefined,
        };
      });
    }

    const updatedStream = repo.getStreamEpoch(coords)!;
    return {
      accepted: true,
      projectNamespace,
      ingestedEventIds: ingestedItems.map((i) => i.parsed.msg.eventId),
      settledRevisionIds: newRevisions.map((r) => r.revisionId),
      commitId,
      snapshotRevision: updatedStream.snapshotRevision,
      contiguousCursor: updatedStream.contiguousCursor,
    };
  } finally {
    handle.close();
  }
}

/**
 * Cross-process artifact-backed capture (1C / 2A / step 4):
 * Records a versioned file-backed rule bound to (object, version, contentIdentity) in SQLite WAL!
 */
export function runArtifactLearningCapture(input: ArtifactLearningCaptureInput): {
  readonly accepted: boolean;
  readonly paused?: boolean;
  readonly alreadyApplied?: boolean;
  readonly status?: string;
  readonly reason?: string;
  readonly revisionId: string;
  readonly commitId: string;
  readonly attribution?: ReturnType<typeof evaluateArtifactAttribution>;
} {
  if (isWorkspacePaused(input.workspace)) {
    return {
      accepted: true,
      paused: true,
      revisionId: "",
      commitId: "",
    };
  }
  const handle = openWorkspaceKernel(input.workspace, {
    principal: input.principal,
    observation: input.workspaceObservation,
  });
  try {
    const { kernel, repo, grant, coords, projectNamespace } = handle;
    const nowMs = Date.now();
    const attribution = input.attribution ? evaluateArtifactAttribution(input.attribution) : undefined;
    const rate = extractRateFromPlainText(input.statement);
    const claimKey = rate ? rateClaimKey(rate) : `artifact:${input.object}`;
    const resolvedConditions =
      input.conditions ??
      `Valid only while ${input.object} matches version ${input.version}${input.contentIdentity ? ` (digest ${input.contentIdentity})` : ""}.`;
    const ingestedTextParts = [input.statement, `Task: ${input.task}`];
    if (typeof input.conditions === "string" && input.conditions.trim().length > 0) {
      ingestedTextParts.push(`Conditions: ${input.conditions.trim()}`);
    }
    const ingestedText = ingestedTextParts.join("\n");

    const ingested = kernel.ingest({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: input.eventId,
      intent: "observe",
      authority: "authorized_artifact",
      sourceKind: "code",
      text: ingestedText,
      observedAt: nowMs,
      artifactBinding: {
        boundObjectId: input.object,
        boundObjectVersion: input.version,
        contentIdentity: input.contentIdentity ?? null,
      },
      replayLocator: {
        exactLocator: input.object,
        sourceVersion: input.version,
      },
    });

    // Idempotent retry verification (including seamless upgrade compatibility for r5-written events
    // whose legacy ingest digest hashed only `input.statement`): whenever this eventId was already
    // committed under `coords`, compare ALL revision-meaningful fields (statement, resolved conditions,
    // originating task, bound object/version/contentIdentity) against the persisted revision & edge!
    const isCommittedRetryCandidate =
      (ingested.status === "duplicate" && ingested.alreadyCommitted) ||
      (ingested.status === "conflict" && ingested.reason === "event_id_payload_mismatch");
    if (isCommittedRetryCandidate) {
      const existing = repo.findCommittedPublishedRevisionForEvent(coords, input.eventId);
      if (existing) {
        const existingRev = repo.getRevision(existing.revisionId);
        const existingEdges = repo.getEvidenceForRevision(existing.revisionId);
        const existingEdge =
          existingEdges.find((e) => e.observationId === input.eventId) ?? existingEdges[0] ?? null;
        const matchesSemanticPayload =
          existingRev !== null &&
          existingRev.effectiveContent.summary === input.statement &&
          existingRev.effectiveContent.conditions === resolvedConditions &&
          existingRev.provenance.originatingTaskId === input.task &&
          (existingEdge === null ||
            (existingEdge.boundObjectId === input.object &&
              existingEdge.boundObjectVersion === input.version &&
              (existingEdge.contentIdentity ?? null) === (input.contentIdentity ?? null)));
        if (!matchesSemanticPayload) {
          return {
            accepted: false,
            status: "conflict",
            reason: "event_id_payload_mismatch",
            revisionId: "",
            commitId: "",
            attribution,
          };
        }
        return {
          accepted: true,
          alreadyApplied: true,
          revisionId: existing.revisionId,
          commitId: existing.commitId,
          attribution,
        };
      }
      if (ingested.status === "duplicate") {
        const prior = findLatestActiveRevisionForClaim(repo, coords, claimKey);
        return {
          accepted: true,
          alreadyApplied: true,
          revisionId: prior?.revisionId ?? "",
          commitId: "",
          attribution,
        };
      }
    }

    if (ingested.status !== "accepted" && ingested.status !== "duplicate") {
      return {
        accepted: false,
        status: ingested.status,
        reason: ingested.reason,
        revisionId: "",
        commitId: "",
        attribution,
      };
    }

    const stream = repo.getStreamEpoch(coords)!;
    const prior = findLatestActiveRevisionForClaim(repo, coords, claimKey);
    const revId = `rev-art-${randomUUID().slice(0, 10)}`;
    const tags = rate
      ? Array.from(new Set([...rateDomainTags(rate), "artifact", input.object]))
      : ["artifact", input.object];

    const structured: StructuredWorkedRule = {
      format: "worked_rule_v1",
      ruleKind: rate ? "linear_rate" : "artifact_rule",
      problem: rate ? `Compute ${rate.outputUnit}s from ${rate.inputUnit}s using ${input.object}` : input.statement,
      conditions:
        input.conditions ??
        `Valid only while ${input.object} matches version ${input.version}${input.contentIdentity ? ` (digest ${input.contentIdentity})` : ""}.`,
      conditionKey: rate?.condition?.conditionKey ?? null,
      strictConditionOnly: rate?.condition?.strictOnly ?? false,
      wrongJudgment: null,
      errorCause: null,
      checkedExample:
        rate?.witnessedInput !== undefined && rate.witnessedOutput !== undefined
          ? `${rate.witnessedInput} ${rate.inputUnit}s * ${rate.rate} = ${rate.witnessedOutput} ${rate.outputUnit}s`
          : null,
      method: rate ? `linear_rate: ${rate.outputUnit} = ${rate.inputUnit} * ${rate.rate}` : input.statement,
      rate: rate?.rate,
      inputUnit: rate?.inputUnit,
      outputUnit: rate?.outputUnit,
      sourceEventIds: [input.eventId],
    };

    const revision: NoteRevisionRecord = {
      revisionId: revId,
      parentRevisionId: prior?.revisionId ?? null,
      supersededTargetRevisionId: prior?.revisionId ?? null,
      scope: "project",
      projectNamespace,
      claimKey,
      kind: "decision",
      effectiveContent: {
        label: `Artifact rule (${input.object}@${input.version})`,
        summary: input.statement,
        conditions: structured.conditions,
        detail: `${input.statement}\nSTRUCTURED_RULE_JSON:${JSON.stringify(structured)}`,
        tags,
      },
      applicability: `Bound to ${input.object}@${input.version}`,
      validity: "supported_in_context",
      trustTier: tierForNewRevision("authorized_witness"),
      provenance: {
        sourceKind: "code",
        sourceRef: `${input.object}@${input.version}`,
        observedAt: nowMs,
        originatingTaskId: input.task,
      },
      grantId: grant.grantId,
      grantGeneration: grant.generation,
      createdAt: nowMs,
      author: attribution && attribution.attributed.includes(input.object) ? grant.principal : null,
    };
    const lifecycle: RecallLifecycleRecord = {
      revisionId: revId,
      projectNamespace,
      scope: "project",
      exposure: "detail",
      retentionState: "active",
      dependencyInvalidated: false,
      invalidationReason: null,
      erasureMarker: null,
      updatedAt: nowMs,
    };
    const edge: EvidenceEdgeRecord = {
      edgeId: `edge-art-${randomUUID().slice(0, 10)}`,
      projectNamespace,
      originatingTaskId: input.task,
      observationId: input.eventId,
      sourceKind: "code",
      grantId: grant.grantId,
      grantGeneration: grant.generation,
      targetRevisionId: revId,
      outcome: "observed",
      outcomeDetail: `Observed ${input.object}@${input.version}`,
      boundObjectId: input.object,
      boundObjectVersion: input.version,
      contentIdentity: input.contentIdentity ?? null,
      exactLocator: input.object,
      worktreeId: coords.worktreeId,
      createdAt: nowMs,
    };
    const dispositions: EventDisposition[] = [
      {
        eventId: input.eventId,
        sequence: ingested.event.sequence,
        kind: "published_revision",
        publishedRevisionId: revId,
      },
    ];
    const commitId = `commit-art-${randomUUID().slice(0, 10)}`;
    const settled = kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: stream.snapshotRevision,
      commitId,
      writerId: "artifact-capture-reducer",
      payloadDigest: syncCanonicalSha256({
        commitId,
        dispositions,
        newRevisions: [revision],
        newEvidenceEdges: [edge],
      }),
      dispositions,
      eventPayloadDigests: { [input.eventId]: ingested.event.payloadDigest },
      newRevisions: [revision],
      newLifecycles: [lifecycle],
      newEvidenceEdges: [edge],
      nowMs,
    });
    if (settled.status !== "published" && settled.status !== "already_applied") {
      throw new Error(`Artifact settle failed (${settled.status}): ${settled.reason}`);
    }
    return { accepted: true, revisionId: revId, commitId, attribution };
  } finally {
    handle.close();
  }
}
