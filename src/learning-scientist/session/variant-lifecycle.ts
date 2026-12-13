import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  evaluateEvidence,
  evaluateGrading,
  type ExecutionReceipt,
} from "../core/fail-closed-verifier.ts";
import { tierForNewRevision } from "../core/trust-tier.ts";
import {
  isPendingOrUnmeasuredVariantOutcome,
  isRefutedVariantOutcome,
  tokenizeContent,
} from "../extraction/legacy-rate-extractor.ts";
import { ExperienceExtractor } from "../policies/extraction.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type EventDisposition,
  type EvidenceEdgeRecord,
  type NoteRevisionRecord,
  type RecallLifecycleRecord,
} from "../store/types.ts";
import {
  buildTrackerFromSidecar,
  evaluateWorkspaceRevisionTrust,
  learningDir,
  loadM2Sidecar,
  mutateM2SidecarLocked,
  SidecarLockTimeoutError,
} from "./sidecar.ts";
import type {
  PersistedM2SidecarState,
  RecordExecutionInput,
  RecordRecurrenceInput,
  RecordVariantInput,
  ResolveDisputeInput,
  StructuredWorkedRule,
} from "./types.ts";
import {
  findActiveConflictRevisionsForClaim,
  findLatestActiveRevisionForClaim,
  isWorkspacePaused,
  openWorkspaceKernel,
  tryParseStructuredRule,
} from "./workspace-store.ts";

/**
 * Cross-process variant probe & chapter synthesis / counterexample recording (Step 3 / 2A / 2B):
 * - Keeps reader-keyed retirement strictly per-reader in `m2-state.json` (NEVER mutates shared SQLite exposure!);
 * - When a variant fails (`firstAttemptPassed === false`) or refutes the method, NEVER promotes the method
 *   as `supported_in_context`; instead publishes an explicit `disputed` / counterexample revision!
 */
export function runRecordVariant(input: RecordVariantInput): {
  readonly exposure: "warning" | "index-only";
  readonly chapterRevisionId: string | null;
  readonly refuted: boolean;
  readonly bookRef: {
    readonly tag: string;
    readonly bookId: string;
    readonly directoryPointer: string;
    readonly chapterPointer: string;
  } | null;
} {
  const handle = openWorkspaceKernel(input.workspace);
  try {
    const { kernel, repo, grant, coords, projectNamespace } = handle;
    const sidecar = loadM2Sidecar(input.workspace);
    const receiptsMap = new Map<string, ExecutionReceipt>(
      (sidecar.executionReceipts ?? []).map((r) => [r.receiptId, r]),
    );
    const verdict = evaluateEvidence(input.evidence, input.firstAttemptPassed, receiptsMap);
    const textRefuted = isRefutedVariantOutcome(input.variantOutcome ?? "");
    const isRefuted = verdict.status === "refuted" || textRefuted;
    const isPendingOutcome =
      typeof input.variantOutcome === "string" &&
      input.variantOutcome.trim().length > 0 &&
      isPendingOrUnmeasuredVariantOutcome(input.variantOutcome);

    const citedReceiptIds =
      verdict.status === "verified" &&
      input.evidence &&
      Array.isArray(input.evidence.trials)
        ? Array.from(
            new Set(
              input.evidence.trials
                .filter(
                  (t) =>
                    t &&
                    t.isPrimary === true &&
                    t.measured &&
                    typeof t.measured.receiptId === "string" &&
                    t.measured.receiptId.trim().length > 0,
                )
                .map((t) => t.measured!.receiptId),
            ),
          )
        : [];
    const sourceTrust = evaluateWorkspaceRevisionTrust({
      revisionId: input.noteId,
      coords,
      sidecar,
      repo,
      nowMs: Date.now(),
    });
    const sourceDemoted =
      sourceTrust !== null &&
      !sourceTrust.isLegacyRecord &&
      (sourceTrust.demoted || sourceTrust.effectiveValidity === "proposed");
    const gradeResult = evaluateGrading(input.grading, input.readerId, input.firstAttemptPassed);
    const assistedVal: boolean | null =
      typeof input.assisted === "boolean" ? input.assisted : null;
    const firstAttemptVal: boolean | null =
      input.firstAttemptPassed === false || isRefuted
        ? false
        : !sourceDemoted &&
            verdict.status === "verified" &&
            !isPendingOutcome &&
            gradeResult === true &&
            assistedVal === false &&
            citedReceiptIds.length > 0
          ? true
          : null;

    const newProbe: PersistedM2SidecarState["calibrationProbes"][number] = {
      reader: input.readerId,
      note: input.noteId,
      eventId: input.eventId,
      lineage: input.lineage,
      role: input.role,
      assisted: assistedVal,
      firstAttemptPassed: firstAttemptVal,
      verdict,
      ...(input.grading ? { grading: input.grading } : {}),
      ...(citedReceiptIds.length > 0 ? { receiptIds: citedReceiptIds } : {}),
      ...(typeof input.variantOutcome === "string" && input.variantOutcome.trim().length > 0
        ? { variantOutcome: input.variantOutcome.trim() }
        : {}),
    };

    const mergeAndComputeExposure = (
      newChapter?: PersistedM2SidecarState["bookChapters"][number],
    ): "warning" | "index-only" => {
      const merged = mutateM2SidecarLocked(input.workspace, (current) => {
        const nextState: PersistedM2SidecarState = {
          ...current,
          calibrationProbes: [...current.calibrationProbes, newProbe],
          ...(newChapter ? { bookChapters: [...current.bookChapters, newChapter] } : {}),
        };
        return { nextState, result: nextState };
      });
      return buildTrackerFromSidecar(merged, repo).getExposure(input.readerId, input.noteId);
    };

    // IMPORTANT: Never mutate shared SQLite `note_lifecycle.exposure` for a single reader's mastery!
    // Other readers (e.g. a brand-new reader) MUST continue receiving the full warning!

    let chapterRevisionId: string | null = null;
    let bookRef: {
      readonly tag: string;
      readonly bookId: string;
      readonly directoryPointer: string;
      readonly chapterPointer: string;
    } | null = null;

    const origRev = repo.getRevision(input.noteId);
    if (origRev && input.changedCondition && input.variantMethod && input.variantPremise) {
      const extractor = new ExperienceExtractor();
      const origEdges = repo.getEvidenceForRevision(input.noteId);
      const existingEvIds = origEdges.map((e) => e.observationId);
      const bookId = input.bookId ?? `book-${origRev.claimKey}`;
      const tag = input.tag ?? `tag:${origRev.effectiveContent.tags[0] ?? "general"}`;
      const condTokens = [
        ...tokenizeContent(input.changedCondition),
        ...tokenizeContent(input.variantPremise),
      ];
      const variantTags = Array.from(new Set([...origRev.effectiveContent.tags, ...condTokens, tag, bookId]));

      if (isRefuted) {
        // Refuted / failed variant -> publish explicit `disputed` counterexample, NEVER `supported_in_context`!
        const nowMs = Date.now();
        const ingestRes = kernel.ingest({
          schemaVersion: PROTOCOL_SCHEMA_VERSION,
          coords,
          principal: grant.principal,
          grantId: grant.grantId,
          eventId: input.eventId,
          intent: "observe",
          authority: "authorized_user",
          sourceKind: "chat",
          text: `Refuted variant (${input.changedCondition}): ${input.variantOutcome ?? "failed check"}`,
          observedAt: nowMs,
        });
        if (ingestRes.status === "accepted") {
          const stream = repo.getStreamEpoch(coords)!;
          const ceRevId = `counterexample-${randomUUID().slice(0, 8)}`;
          const chapterPointer = `chapter:${ceRevId}`;
          const directoryPointer = `directory:${bookId}`;
          bookRef = { tag, bookId, directoryPointer, chapterPointer };

          const ceRev: NoteRevisionRecord = {
            revisionId: ceRevId,
            parentRevisionId: origRev.revisionId,
            scope: "project",
            projectNamespace,
            claimKey: `counterexample:${origRev.claimKey}:${ceRevId}`,
            kind: "mistake",
            effectiveContent: {
              label: `Refuted under ${input.changedCondition}`,
              summary: `Refuted / failed under ${input.changedCondition} (${input.variantPremise}): do NOT apply "${input.variantMethod}" — ${input.variantOutcome ?? "check failed"}.`,
              conditions: `Counterexample observed under ${input.changedCondition} (${input.variantPremise}).`,
              detail: `Refuted method: ${input.variantMethod}\nObserved contradiction: ${input.variantOutcome ?? "failed"}\nStatus: disputed / refuted for ${input.changedCondition}.`,
              tags: variantTags,
            },
            applicability: `Refuted for ${input.changedCondition} (${input.variantPremise})`,
            validity: "disputed",
            trustTier: tierForNewRevision("disputed", origRev.trustTier),
            counterexample: `${input.changedCondition}: ${input.variantOutcome ?? "failed"}`,
            exceptionText: `Refuted under ${input.changedCondition}`,
            provenance: {
              sourceKind: "chat",
              sourceRef: `host-event://${input.eventId}`,
              observedAt: nowMs,
              originatingTaskId: `variant-refuted-${input.lineage}`,
            },
            grantId: grant.grantId,
            grantGeneration: grant.generation,
            createdAt: nowMs,
          };
          const ceLc: RecallLifecycleRecord = {
            revisionId: ceRev.revisionId,
            projectNamespace,
            scope: "project",
            exposure: "detail",
            retentionState: "active",
            dependencyInvalidated: false,
            invalidationReason: null,
            erasureMarker: null,
            updatedAt: nowMs,
          };
          const ceEdge: EvidenceEdgeRecord = {
            edgeId: `edge-ce-${randomUUID().slice(0, 8)}`,
            projectNamespace,
            originatingTaskId: `variant-refuted-${input.lineage}`,
            observationId: input.eventId,
            sourceKind: "chat",
            grantId: grant.grantId,
            grantGeneration: grant.generation,
            targetRevisionId: ceRev.revisionId,
            outcome: "observed",
            outcomeDetail: `Refuted variant ${input.lineage}: ${input.variantOutcome ?? "failed"}`,
            boundObjectId: null,
            boundObjectVersion: null,
            exactLocator: `host-event://${input.eventId}`,
            createdAt: nowMs,
          };
          const dispositions: EventDisposition[] = [
            {
              eventId: input.eventId,
              sequence: ingestRes.event.sequence,
              kind: "published_revision",
              publishedRevisionId: ceRev.revisionId,
            },
          ];
          const commitId = `commit-ce-${randomUUID().slice(0, 8)}`;
          const settled = kernel.settle({
            schemaVersion: PROTOCOL_SCHEMA_VERSION,
            coords,
            principal: grant.principal,
            grantId: grant.grantId,
            expectedGrantGeneration: grant.generation,
            expectedSnapshotRevision: stream.snapshotRevision,
            commitId,
            writerId: "variant-counterexample-recorder",
            payloadDigest: syncCanonicalSha256({
              commitId,
              dispositions,
              newRevisions: [ceRev],
              newEvidenceEdges: [ceEdge],
            }),
            dispositions,
            eventPayloadDigests: { [input.eventId]: ingestRes.event.payloadDigest },
            newRevisions: [ceRev],
            newLifecycles: [ceLc],
            newEvidenceEdges: [ceEdge],
            nowMs,
          });
          if (settled.status === "published") {
            chapterRevisionId = ceRev.revisionId;
            const exposure = mergeAndComputeExposure({
              revisionId: ceRev.revisionId,
              sourceNoteId: input.noteId,
              tag,
              bookId,
              directoryPointer,
              chapterPointer,
              premise: input.variantPremise,
              method: `REFUTED: ${input.variantMethod}`,
              refuted: true,
              evidenceIds: [...existingEvIds, input.eventId],
            });
            return { exposure, chapterRevisionId, refuted: true, bookRef };
          }
        }
      } else if (!sourceDemoted && verdict.status === "verified" && !isPendingOutcome) {
        const chapterOutcomeText =
          typeof input.variantOutcome === "string" && input.variantOutcome.trim().length > 0
            ? input.variantOutcome.trim()
            : `Verified trials (${verdict.verifiedTrialIds.join(", ")}) via receipts (${citedReceiptIds.join(", ")})`;
        const synth = extractor.synthesizeChapterFromVariant({
          bookId,
          revisionId: `chapter-${randomUUID().slice(0, 8)}`,
          workedError: {
            revisionId: origRev.revisionId,
            scope: origRev.scope,
            projectNamespace,
            claimKey: origRev.claimKey,
            problem: origRev.effectiveContent.label,
            conditions: origRev.effectiveContent.conditions,
            premise: origRev.applicability,
            wrongJudgment: "",
            errorCause: "",
            checkedAnswer: null,
            method: origRev.effectiveContent.summary,
            evidenceIds: existingEvIds,
            tags: origRev.effectiveContent.tags,
            createdAt: origRev.createdAt,
          },
          variantEvidenceId: input.eventId,
          changedCondition: input.changedCondition,
          variantPremise: input.variantPremise,
          variantMethod: input.variantMethod,
          variantOutcome: chapterOutcomeText,
          createdAt: Date.now(),
        });

        if (synth.ok) {
          const nowMs = Date.now();
          const ingestRes = kernel.ingest({
            schemaVersion: PROTOCOL_SCHEMA_VERSION,
            coords,
            principal: grant.principal,
            grantId: grant.grantId,
            eventId: input.eventId,
            intent: "observe",
            authority: "authorized_user",
            sourceKind: "chat",
            text: `Verified variant (${input.changedCondition}): ${input.variantMethod}`,
            observedAt: nowMs,
          });
          if (ingestRes.status === "accepted") {
            const stream = repo.getStreamEpoch(coords)!;
            const chapterPointer = `chapter:${synth.chapter.revisionId}`;
            const directoryPointer = `directory:${bookId}`;
            bookRef = { tag, bookId, directoryPointer, chapterPointer };
            const chRev: NoteRevisionRecord = {
              revisionId: synth.chapter.revisionId,
              parentRevisionId: origRev.revisionId,
              scope: "project",
              projectNamespace,
              claimKey: `chapter:${origRev.claimKey}:${synth.chapter.revisionId}`,
              kind: "pattern",
              effectiveContent: {
                label: `Chapter (${bookId}): ${input.changedCondition}`,
                summary: `${input.variantMethod} [premise: ${input.variantPremise}]`,
                conditions: input.variantPremise,
                detail: `Changed condition: ${input.changedCondition}\nOutcome: ${synth.chapter.outcome}\nBook: ${tag} -> ${bookId} -> ${directoryPointer} -> ${chapterPointer}`,
                tags: variantTags,
              },
              applicability: input.variantPremise,
              validity: "supported_in_context",
              trustTier: tierForNewRevision("authorized_witness"),
              provenance: {
                sourceKind: "chat",
                sourceRef: `host-event://${input.eventId}`,
                observedAt: nowMs,
                originatingTaskId: `variant-${input.lineage}`,
              },
              grantId: grant.grantId,
              grantGeneration: grant.generation,
              createdAt: nowMs,
            };
            const chLc: RecallLifecycleRecord = {
              revisionId: chRev.revisionId,
              projectNamespace,
              scope: "project",
              exposure: "summary",
              retentionState: "active",
              dependencyInvalidated: false,
              invalidationReason: null,
              erasureMarker: null,
              updatedAt: nowMs,
            };
            const chEdge: EvidenceEdgeRecord = {
              edgeId: `edge-var-${randomUUID().slice(0, 8)}`,
              projectNamespace,
              originatingTaskId: `variant-${input.lineage}`,
              observationId: input.eventId,
              sourceKind: "chat",
              grantId: grant.grantId,
              grantGeneration: grant.generation,
              targetRevisionId: chRev.revisionId,
              outcome: "observed",
              outcomeDetail: `Independent variant ${input.lineage} (${input.role})`,
              boundObjectId: null,
              boundObjectVersion: null,
              exactLocator: `host-event://${input.eventId}`,
              createdAt: nowMs,
            };
            const dispositions: EventDisposition[] = [
              {
                eventId: input.eventId,
                sequence: ingestRes.event.sequence,
                kind: "published_revision",
                publishedRevisionId: chRev.revisionId,
              },
            ];
            const commitId = `commit-var-${randomUUID().slice(0, 8)}`;
            const settled = kernel.settle({
              schemaVersion: PROTOCOL_SCHEMA_VERSION,
              coords,
              principal: grant.principal,
              grantId: grant.grantId,
              expectedGrantGeneration: grant.generation,
              expectedSnapshotRevision: stream.snapshotRevision,
              commitId,
              writerId: "variant-synthesizer",
              payloadDigest: syncCanonicalSha256({
                commitId,
                dispositions,
                newRevisions: [chRev],
                newEvidenceEdges: [chEdge],
              }),
              dispositions,
              eventPayloadDigests: { [input.eventId]: ingestRes.event.payloadDigest },
              newRevisions: [chRev],
              newLifecycles: [chLc],
              newEvidenceEdges: [chEdge],
              nowMs,
            });
            if (settled.status === "published") {
              chapterRevisionId = chRev.revisionId;
              const exposure = mergeAndComputeExposure({
                revisionId: chRev.revisionId,
                sourceNoteId: input.noteId,
                tag,
                bookId,
                directoryPointer,
                chapterPointer,
                premise: input.variantPremise,
                method: input.variantMethod,
                verdict,
                receiptIds: citedReceiptIds,
                evidenceIds: synth.chapter.evidenceIds,
              });
              return { exposure, chapterRevisionId, refuted: false, bookRef };
            }
          }
        }
      }
    }

    const exposure = mergeAndComputeExposure();
    return { exposure, chapterRevisionId, refuted: isRefuted, bookRef };
  } finally {
    handle.close();
  }
}

export function runRecordExecution(input: RecordExecutionInput): {
  readonly accepted: boolean;
  readonly receiptId: string | null;
} {
  if (
    typeof input.workspace !== "string" ||
    input.workspace.trim().length === 0 ||
    typeof input.eventId !== "string" ||
    input.eventId.trim().length === 0 ||
    typeof input.command !== "string" ||
    input.command.trim().length === 0 ||
    typeof input.exitCode !== "number" ||
    !Number.isInteger(input.exitCode) ||
    typeof input.outputExcerpt !== "string" ||
    Buffer.byteLength(input.outputExcerpt, "utf8") > 2048
  ) {
    return { accepted: false, receiptId: null };
  }

  const eventId = input.eventId;
  const receiptId = `receipt-${eventId}`;
  const receipt: ExecutionReceipt = {
    receiptId,
    eventId,
    command: input.command,
    exitCode: input.exitCode,
    outputExcerpt: input.outputExcerpt,
    observedAt: Date.now(),
  };
  try {
    return mutateM2SidecarLocked<{ readonly accepted: boolean; readonly receiptId: string | null }>(
      input.workspace,
      (current) => {
        const existing = current.executionReceipts ?? [];
        if (existing.some((r) => r.eventId === eventId || r.receiptId === receiptId)) {
          return { nextState: null, result: { accepted: false, receiptId: null } };
        }
        return {
          nextState: {
            ...current,
            executionReceipts: [...existing, receipt],
          },
          result: { accepted: true, receiptId },
        };
      },
    );
  } catch (err: unknown) {
    if (err instanceof SidecarLockTimeoutError) {
      return { accepted: false, receiptId: null };
    }
    throw err;
  }
}

export function runResolveDispute(input: ResolveDisputeInput): {
  readonly resolved: boolean;
  readonly revisionId: string | null;
} {
  if (
    typeof input.workspace !== "string" ||
    input.workspace.trim().length === 0 ||
    typeof input.eventId !== "string" ||
    input.eventId.trim().length === 0 ||
    typeof input.noteId !== "string" ||
    input.noteId.trim().length === 0 ||
    typeof input.rate !== "number" ||
    !Number.isFinite(input.rate) ||
    input.rate <= 0 ||
    input.authority !== "authorized_user"
  ) {
    return { resolved: false, revisionId: null };
  }
  if (isWorkspacePaused(input.workspace)) {
    return { resolved: false, revisionId: null };
  }
  const dbPath = join(learningDir(input.workspace), "notebook.sqlite");
  if (!existsSync(dbPath)) {
    return { resolved: false, revisionId: null };
  }

  const handle = openWorkspaceKernel(input.workspace);
  try {
    const { kernel, repo, grant, coords, projectNamespace } = handle;
    const snapshot = repo.getLatestSnapshot(coords);
    if (!snapshot || !snapshot.revisionSet.includes(input.noteId)) {
      return { resolved: false, revisionId: null };
    }
    const targetRev = repo.getRevision(input.noteId);
    const targetLc = repo.getLifecycle(input.noteId);
    if (!targetRev || !targetLc || targetLc.retentionState !== "active") {
      return { resolved: false, revisionId: null };
    }
    const targetRule = tryParseStructuredRule(targetRev.effectiveContent.detail);
    if (
      !targetRule ||
      targetRule.ruleKind !== "linear_rate" ||
      !targetRule.inputUnit ||
      !targetRule.outputUnit
    ) {
      return { resolved: false, revisionId: null };
    }

    const baseClaimKey =
      targetRule.baseClaimKey ??
      targetRev.claimKey.split("#alt:", 1)[0]!.split("#contradiction:", 1)[0]!;
    const latestMain = findLatestActiveRevisionForClaim(repo, coords, baseClaimKey);
    const latestMainRule = tryParseStructuredRule(latestMain?.effectiveContent.detail);
    const resolvedByApiIds = new Set(
      latestMainRule?.resolvedByDisputeApi === true
        ? (latestMainRule.resolvedConflictRevisionIds ?? [])
        : [],
    );

    const openAltConflicts = findActiveConflictRevisionsForClaim(repo, coords, baseClaimKey);
    const contradictionPrefix = `${baseClaimKey}#contradiction:`;
    const openContradictions: NoteRevisionRecord[] = [];
    for (const revId of snapshot.revisionSet) {
      if (resolvedByApiIds.has(revId)) continue;
      const rev = repo.getRevision(revId);
      const lc = repo.getLifecycle(revId);
      if (!rev || !lc || lc.retentionState !== "active") continue;
      if (rev.claimKey.startsWith(contradictionPrefix) && rev.validity === "disputed") {
        openContradictions.push(rev);
      }
    }

    const targetIsUnresolvedDisputed =
      targetRev.validity === "disputed" && !resolvedByApiIds.has(targetRev.revisionId);
    const targetIsOpenAlt = openAltConflicts.some((r) => r.revisionId === targetRev.revisionId);
    const targetIsOpenContradiction = openContradictions.some(
      (r) => r.revisionId === targetRev.revisionId,
    );
    const targetIsDisputedMain =
      targetRev.claimKey === baseClaimKey &&
      (openAltConflicts.length > 0 ||
        openContradictions.length > 0 ||
        targetRev.validity === "disputed");

    if (
      !targetIsOpenAlt &&
      !targetIsOpenContradiction &&
      !targetIsDisputedMain &&
      !targetIsUnresolvedDisputed
    ) {
      return { resolved: false, revisionId: null };
    }

    const allResolvedConflictIds = Array.from(
      new Set([
        ...resolvedByApiIds,
        ...openAltConflicts.map((r) => r.revisionId),
        ...openContradictions.map((r) => r.revisionId),
        ...(targetIsUnresolvedDisputed ? [targetRev.revisionId] : []),
      ]),
    );

    const nowMs = Date.now();
    const ingestRes = kernel.ingest({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: input.eventId,
      intent: latestMain ? "replace" : "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: `Authorized dispute resolution for ${baseClaimKey}: rate=${input.rate}`,
      observedAt: nowMs,
      scopedClaimKey: latestMain ? { scope: "project", claimKey: baseClaimKey } : null,
      baseRevisionId: latestMain?.revisionId ?? null,
      replayLocator: {
        exactLocator: `host-event://${input.eventId}`,
        sourceVersion: "v1",
      },
    });
    if (ingestRes.status !== "accepted") {
      return { resolved: false, revisionId: null };
    }

    const stream = repo.getStreamEpoch(coords)!;
    const inputUnit = targetRule.inputUnit;
    const outputUnit = targetRule.outputUnit;
    const problem =
      latestMainRule?.problem ?? targetRule.problem ?? `Compute ${outputUnit}s from ${inputUnit}s`;
    const conditions = latestMainRule?.conditions ?? targetRule.conditions;
    const conditionKey = targetRule.conditionKey ?? latestMainRule?.conditionKey ?? null;
    const strictConditionOnly =
      targetRule.strictConditionOnly ?? latestMainRule?.strictConditionOnly ?? false;
    const tags = latestMain?.effectiveContent.tags ?? targetRev.effectiveContent.tags;
    const applicability = latestMain?.applicability ?? targetRev.applicability;
    const revId = `rev-resolved-${randomUUID().slice(0, 12)}`;

    const structured: StructuredWorkedRule = {
      format: "worked_rule_v1",
      ruleKind: "linear_rate",
      problem,
      conditions,
      conditionKey,
      strictConditionOnly,
      wrongJudgment: null,
      errorCause: null,
      checkedExample: null,
      method: `linear_rate: ${outputUnit} = ${inputUnit} * ${input.rate}`,
      rate: input.rate,
      inputUnit,
      outputUnit,
      sourceEventIds: [input.eventId],
      lineages: [`dispute-resolution:${input.eventId}`],
      baseClaimKey,
      resolvesConflicts: true,
      resolvedByDisputeApi: true,
      resolvedConflictRevisionIds: allResolvedConflictIds,
    };

    const detailText =
      `Problem: ${structured.problem}\n` +
      `Method: ${structured.method}\n` +
      `Resolved dispute via authorized user ruling.\n` +
      `STRUCTURED_RULE_JSON:${JSON.stringify(structured)}`;

    const rev: NoteRevisionRecord = {
      revisionId: revId,
      parentRevisionId: latestMain?.revisionId ?? targetRev.revisionId,
      supersededTargetRevisionId:
        latestMain?.revisionId ?? (targetRev.claimKey === baseClaimKey ? targetRev.revisionId : null),
      scope: "project",
      projectNamespace,
      claimKey: baseClaimKey,
      kind: "decision",
      effectiveContent: {
        label: `${outputUnit} per ${inputUnit} conversion`,
        summary: `Use ${input.rate} ${outputUnit}s per ${inputUnit} (${outputUnit} = ${inputUnit} * ${input.rate}).`,
        conditions: structured.conditions,
        detail: detailText,
        tags: [...tags],
      },
      applicability,
      validity: "supported_in_context",
      trustTier: tierForNewRevision("user_confirmed"),
      provenance: {
        sourceKind: "chat",
        sourceRef: `host-event://${input.eventId}`,
        observedAt: nowMs,
        originatingTaskId: `resolve-dispute-${input.eventId}`,
      },
      grantId: grant.grantId,
      grantGeneration: grant.generation,
      createdAt: nowMs,
      author: grant.principal,
    };
    const lc: RecallLifecycleRecord = {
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
      edgeId: `edge-res-${randomUUID().slice(0, 10)}`,
      projectNamespace,
      originatingTaskId: `resolve-dispute-${input.eventId}`,
      observationId: input.eventId,
      sourceKind: "chat",
      grantId: grant.grantId,
      grantGeneration: grant.generation,
      targetRevisionId: revId,
      outcome: "observed",
      outcomeDetail: `Authorized dispute resolution: ${input.rate} ${outputUnit}s per ${inputUnit}`,
      boundObjectId: null,
      boundObjectVersion: null,
      exactLocator: `host-event://${input.eventId}`,
      createdAt: nowMs,
    };
    const dispositions: EventDisposition[] = [
      {
        eventId: input.eventId,
        sequence: ingestRes.event.sequence,
        kind: "published_revision",
        publishedRevisionId: revId,
      },
    ];
    const commitId = `commit-res-${randomUUID().slice(0, 10)}`;
    const settled = kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: stream.snapshotRevision,
      commitId,
      writerId: "dispute-resolution-recorder",
      payloadDigest: syncCanonicalSha256({
        commitId,
        dispositions,
        newRevisions: [rev],
        newEvidenceEdges: [edge],
      }),
      dispositions,
      eventPayloadDigests: { [input.eventId]: ingestRes.event.payloadDigest },
      newRevisions: [rev],
      newLifecycles: [lc],
      newEvidenceEdges: [edge],
      nowMs,
    });
    if (settled.status !== "published") {
      return { resolved: false, revisionId: null };
    }
    return { resolved: true, revisionId: revId };
  } finally {
    handle.close();
  }
}

export function runRecordRecurrence(input: RecordRecurrenceInput): {
  readonly exposure: "warning";
} {
  const recurrenceProbe: PersistedM2SidecarState["calibrationProbes"][number] = {
    reader: input.readerId,
    note: input.noteId,
    lineage: input.eventId,
    role: "recurrence",
    assisted: false,
    firstAttemptPassed: false,
    recurrence: true,
  };
  mutateM2SidecarLocked(input.workspace, (current) => ({
    nextState: {
      ...current,
      calibrationProbes: [...current.calibrationProbes, recurrenceProbe],
    },
    result: undefined,
  }));
  return { exposure: "warning" };
}
