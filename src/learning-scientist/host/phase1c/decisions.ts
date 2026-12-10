// Phase 1c Privileged Decision-Assumption-Outcome Ledger Write Operations (DL-1 .. DL-8).
// Must only be imported by host/phase1c-intake.ts or sibling host/phase1c/* modules.

import { parseMemoryEntryMeta } from "../../core/entry-taxonomy.ts";
import { evaluateEvidence, type StructuredEvidenceV0 } from "../../core/fail-closed-verifier.ts";
import { evaluateRevisionTrust } from "../../core/proof-tiers.ts";
import {
  buildCheckpointStreamKey,
  hasForbiddenControlChar,
  utf8ByteLength,
} from "../../core/session-gate.ts";
import {
  mutateM2SidecarLocked,
  SidecarLockTimeoutError,
  type SidecarLockOptions,
} from "../../session/sidecar.ts";
import type {
  PersistedConsumedReceipt,
  PersistedDecisionEntry,
  PersistedDecisionSpawnPending,
} from "../../session/types.ts";
import { syncCanonicalSha256 } from "../../store/types.ts";
import {
  failDecisionOutcome,
  finalizeDecisionSpawnInSidecar,
  spawnProposalWorkedErrorForDecision,
  spawnUserDecidedWorkedErrorForDecision,
  type ConfirmWorkedErrorDelegate,
  type DecisionOutcomeResult,
} from "./decision-spawn.ts";
import {
  buildScopedReceiptMapForStream,
  checkActiveGrant,
  extractScopedPrimaryReceiptIds,
  findForbiddenCallerKey,
  isNonEmpty,
  isRevisionLive,
  MAX_SHORT_TEXT_BYTES,
  tryOpenTrustedKernel,
  type SealedPhase1cBinding,
} from "./shared.ts";

export interface RecordDecisionPointInput {
  readonly eventId: string;
  readonly decisionRevisionId: string;
  readonly chosenOption: string;
  readonly alternativesBrief: string;
  readonly assumption: string;
  readonly evidenceBasis: string;
  readonly lockOptions?: SidecarLockOptions;
}

export interface DecisionWriteResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly decisionId: string | null;
}

export interface LinkDecisionOutcomeInput {
  readonly eventId: string;
  readonly decisionId: string;
  readonly evidence: StructuredEvidenceV0;
  readonly lockOptions?: SidecarLockOptions;
  /** Test-only hook invoked after Stage-1 ledger write and before spawning worked_error. */
  readonly beforeSpawnHook?: () => void;
}

export interface ReviewDecisionOutcomeInput {
  readonly eventId: string;
  readonly decisionId: string;
  readonly outcome: "confirmed" | "refuted";
  readonly failedAssumption?: string;
  readonly lockOptions?: SidecarLockOptions;
  /** Test-only hook invoked after Stage-1 ledger write and before spawning worked_error. */
  readonly beforeSpawnHook?: () => void;
}

function failDecision(reason: string): DecisionWriteResult {
  return { accepted: false, reason, decisionId: null };
}

export function executeRecordDecisionPoint(
  binding: SealedPhase1cBinding,
  req: RecordDecisionPointInput,
): DecisionWriteResult {
  if (typeof req !== "object" || req === null) {
    return failDecision("missing_required_fields");
  }
  const forbidden = findForbiddenCallerKey(req, ["decisionId", "outcome"]);
  if (forbidden) return failDecision(forbidden);

  if (
    !isNonEmpty(req.eventId) ||
    !isNonEmpty(req.decisionRevisionId) ||
    !isNonEmpty(req.chosenOption) ||
    !isNonEmpty(req.alternativesBrief) ||
    !isNonEmpty(req.assumption) ||
    !isNonEmpty(req.evidenceBasis)
  ) {
    return failDecision("missing_required_fields");
  }
  if (hasForbiddenControlChar(req.eventId)) {
    return failDecision("missing_required_fields");
  }
  if (
    utf8ByteLength(req.eventId) > MAX_SHORT_TEXT_BYTES ||
    utf8ByteLength(req.chosenOption) > MAX_SHORT_TEXT_BYTES ||
    utf8ByteLength(req.alternativesBrief) > MAX_SHORT_TEXT_BYTES ||
    utf8ByteLength(req.assumption) > MAX_SHORT_TEXT_BYTES ||
    utf8ByteLength(req.evidenceBasis) > MAX_SHORT_TEXT_BYTES
  ) {
    return failDecision("field_too_large");
  }

  const eventId = req.eventId.trim();
  const decisionRevisionId = req.decisionRevisionId.trim();
  const chosenOption = req.chosenOption.trim();
  const alternativesBrief = req.alternativesBrief.trim();
  const assumption = req.assumption.trim();
  const evidenceBasis = req.evidenceBasis.trim();
  const decisionId = `decision-${eventId}`;

  const opened = tryOpenTrustedKernel(binding);
  if (!opened.ok) return failDecision(opened.reason);
  const handle = opened.handle;
  const nowMs = binding.now();
  try {
    const grantCheck = checkActiveGrant(binding, handle, nowMs);
    if (!grantCheck.ok) return failDecision(grantCheck.reason);

    const { projectNamespace, coords, repo } = handle;
    const streamKey = buildCheckpointStreamKey(
      projectNamespace,
      coords.worktreeId,
      coords.taskStreamId,
    );

    const requestDigest = syncCanonicalSha256({
      op: "recordDecisionPoint",
      streamKey,
      eventId,
      decisionRevisionId,
      chosenOption,
      alternativesBrief,
      assumption,
      evidenceBasis,
    });
    const evKey = `dp:${eventId}`;

    // Pre-check target revision existence, lifecycle, grant, metadata, and active head (DL-1).
    const rev = repo.getRevision(decisionRevisionId);
    const lc = repo.getLifecycle(decisionRevisionId);
    const parsedMeta = parseMemoryEntryMeta(rev?.effectiveContent.detail);
    const targetStructurallyEligible =
      rev !== null &&
      rev.projectNamespace === projectNamespace &&
      lc !== null &&
      lc.retentionState === "active" &&
      rev.validity !== "superseded" &&
      !repo.isRevisionSuperseded(projectNamespace, rev.revisionId) &&
      repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, nowMs, { projectNamespace }) &&
      parsedMeta.kind === "valid" &&
      parsedMeta.meta.entryKind === "decision_or_rule";

    const targetEdges = rev ? repo.getEvidenceForRevision(rev.revisionId) : [];

    try {
      return mutateM2SidecarLocked<DecisionWriteResult>(
        binding.workspace,
        (current) => {
          const priorEvent = current.phase1cEvents?.[evKey];
          if (priorEvent) {
            if (priorEvent.digest !== requestDigest) {
              return { nextState: null, result: failDecision("event_id_payload_mismatch") };
            }
            const cached = priorEvent.result as DecisionWriteResult;
            return { nextState: null, result: { ...cached, reason: "already_committed" } };
          }

          if (current.decisionLedger?.[decisionId]) {
            return { nextState: null, result: failDecision("event_id_payload_mismatch") };
          }

          if (!targetStructurallyEligible || !rev) {
            return { nextState: null, result: failDecision("decision_target_not_trusted") };
          }

          const trust = evaluateRevisionTrust({
            revision: rev,
            coords,
            executionReceipts: current.executionReceipts ?? [],
            entryVerdicts: current.entryVerdicts ?? {},
            trustedDecisions: current.trustedDecisions ?? {},
            evidenceEdges: targetEdges,
            isGrantActive: (gid, gen) =>
              repo.isSourceGrantActive(gid, gen, nowMs, { projectNamespace }),
          });
          if (
            trust.isLegacyRecord ||
            trust.demoted ||
            trust.proofTier !== "user_decided" ||
            trust.entryKind !== "decision_or_rule"
          ) {
            return { nextState: null, result: failDecision("decision_target_not_trusted") };
          }

          const entry: PersistedDecisionEntry = {
            decisionId,
            streamKey,
            projectNamespace,
            taskStreamId: coords.taskStreamId,
            decisionRevisionId,
            chosenOption,
            alternativesBrief,
            assumption,
            evidenceBasis,
            receiptFloor: (current.executionReceipts ?? []).length,
            recordedAt: nowMs,
            sourceEventId: eventId,
            outcome: "open",
            outcomeSource: null,
            outcomeEventId: null,
            outcomeRecordedAt: null,
            receiptIds: [],
            failedAssumption: null,
            spawnedErrorRevisionId: null,
            spawnPending: null,
          };

          const out: DecisionWriteResult = {
            accepted: true,
            reason: "decision_recorded",
            decisionId,
          };

          return {
            nextState: {
              ...current,
              decisionLedger: {
                ...(current.decisionLedger ?? {}),
                [decisionId]: entry,
              },
              phase1cEvents: {
                ...(current.phase1cEvents ?? {}),
                [evKey]: { digest: requestDigest, result: out },
              },
            },
            result: out,
          };
        },
        req.lockOptions,
      );
    } catch (err: unknown) {
      if (err instanceof SidecarLockTimeoutError) {
        return failDecision(err.code);
      }
      throw err;
    }
  } finally {
    handle.close();
  }
}

export function executeLinkDecisionOutcome(
  binding: SealedPhase1cBinding,
  req: LinkDecisionOutcomeInput,
): DecisionOutcomeResult {
  if (typeof req !== "object" || req === null) {
    return failDecisionOutcome("missing_required_fields");
  }
  const forbidden = findForbiddenCallerKey(req, ["outcome"]);
  if (forbidden) return failDecisionOutcome(forbidden);

  if (!isNonEmpty(req.eventId) || !isNonEmpty(req.decisionId) || req.evidence === undefined) {
    return failDecisionOutcome("missing_required_fields");
  }
  if (hasForbiddenControlChar(req.eventId) || utf8ByteLength(req.eventId) > MAX_SHORT_TEXT_BYTES) {
    return failDecisionOutcome("missing_required_fields");
  }

  const eventId = req.eventId.trim();
  const decisionId = req.decisionId.trim();

  const opened = tryOpenTrustedKernel(binding);
  if (!opened.ok) return failDecisionOutcome(opened.reason);
  const handle = opened.handle;
  const nowMs = binding.now();

  let streamKey: string;
  let projectNamespace: string;
  let stage1:
    | { readonly kind: "done"; readonly result: DecisionOutcomeResult }
    | { readonly kind: "spawn"; readonly spawnSpec: PersistedDecisionSpawnPending };

  try {
    const grantCheck = checkActiveGrant(binding, handle, nowMs);
    if (!grantCheck.ok) return failDecisionOutcome(grantCheck.reason);

    projectNamespace = handle.projectNamespace;
    streamKey = buildCheckpointStreamKey(
      projectNamespace,
      handle.coords.worktreeId,
      handle.coords.taskStreamId,
    );

    const requestDigest = syncCanonicalSha256({
      op: "linkDecisionOutcome",
      streamKey,
      eventId,
      decisionId,
      evidence: req.evidence,
    });
    const evKey = `do:${streamKey}\u0000${eventId}`;

    try {
      stage1 = mutateM2SidecarLocked<typeof stage1>(
        binding.workspace,
        (current) => {
          const priorEvent = current.phase1cEvents?.[evKey];
          if (priorEvent) {
            if (priorEvent.digest !== requestDigest) {
              return {
                nextState: null,
                result: { kind: "done", result: failDecisionOutcome("event_id_payload_mismatch") },
              };
            }
            const existingEntry = current.decisionLedger?.[decisionId];
            if (
              existingEntry &&
              existingEntry.outcome === "refuted" &&
              existingEntry.spawnPending != null &&
              existingEntry.spawnedErrorRevisionId === null
            ) {
              // Retry after interrupted spawn: do NOT re-consume receipts; complete pending spawn.
              return {
                nextState: null,
                result: { kind: "spawn", spawnSpec: existingEntry.spawnPending },
              };
            }
            const cached = priorEvent.result as DecisionOutcomeResult;
            return {
              nextState: null,
              result: { kind: "done", result: { ...cached, reason: "already_committed" } },
            };
          }

          const entry = current.decisionLedger?.[decisionId];
          // DL-5: same stream required.
          if (!entry || entry.streamKey !== streamKey) {
            return {
              nextState: null,
              result: { kind: "done", result: failDecisionOutcome("decision_not_found") },
            };
          }

          // DL-8: erased/revoked decision cannot accept outcomes.
          if (!isRevisionLive(handle, entry.decisionRevisionId, nowMs)) {
            return {
              nextState: null,
              result: { kind: "done", result: failDecisionOutcome("decision_not_found") },
            };
          }

          // DL-4: single outcome per decision.
          if (entry.outcome !== "open") {
            return {
              nextState: null,
              result: { kind: "done", result: failDecisionOutcome("outcome_already_linked") },
            };
          }

          // DL-2: evaluate evidence using only receipts scoped to the decision's task stream.
          const { receiptMap, receiptIndexById } = buildScopedReceiptMapForStream({
            sidecar: current,
            projectNamespace,
            taskStreamId: entry.taskStreamId,
            isGrantActive: (gid, gen) =>
              handle.repo.isSourceGrantActive(gid, gen, nowMs, { projectNamespace }),
          });
          const verdict = evaluateEvidence(req.evidence, undefined, receiptMap);
          if (verdict.status !== "verified" && verdict.status !== "refuted") {
            return {
              nextState: null,
              result: {
                kind: "done",
                result: failDecisionOutcome(`evidence_not_conclusive:${verdict.reason}`),
              },
            };
          }

          const usedReceiptIds = extractScopedPrimaryReceiptIds(req.evidence, receiptMap);
          if (usedReceiptIds.length === 0) {
            return {
              nextState: null,
              result: {
                kind: "done",
                result: failDecisionOutcome("evidence_not_conclusive:receipt_missing"),
              },
            };
          }

          // DL-3: check receipt floor and single-use consumption BEFORE any mutation.
          for (const rid of usedReceiptIds) {
            const idx = receiptIndexById.get(rid);
            if (idx === undefined || idx < entry.receiptFloor) {
              return {
                nextState: null,
                result: { kind: "done", result: failDecisionOutcome("receipt_predates_decision") },
              };
            }
          }
          for (const rid of usedReceiptIds) {
            if (current.consumedReceipts?.[rid] !== undefined) {
              return {
                nextState: null,
                result: { kind: "done", result: failDecisionOutcome("receipt_already_consumed") },
              };
            }
          }

          const derivedOutcome: "confirmed" | "refuted" =
            verdict.status === "verified" ? "confirmed" : "refuted";
          const nextConsumed: Record<string, PersistedConsumedReceipt> = {
            ...(current.consumedReceipts ?? {}),
          };
          for (const rid of usedReceiptIds) {
            nextConsumed[rid] = { consumer: decisionId, eventId };
          }

          const spawnSpec: PersistedDecisionSpawnPending | null =
            derivedOutcome === "refuted"
              ? { eventId, source: "execution_receipt", receiptIds: usedReceiptIds }
              : null;

          const updatedEntry: PersistedDecisionEntry = {
            ...entry,
            outcome: derivedOutcome,
            outcomeSource: "execution_receipt",
            outcomeEventId: eventId,
            outcomeRecordedAt: nowMs,
            receiptIds: usedReceiptIds,
            spawnedErrorRevisionId: null,
            spawnPending: spawnSpec,
          };

          const prelimResult: DecisionOutcomeResult = {
            accepted: true,
            reason: "outcome_linked",
            decisionId,
            outcome: derivedOutcome,
            spawnedErrorRevisionId: null,
          };

          return {
            nextState: {
              ...current,
              decisionLedger: {
                ...(current.decisionLedger ?? {}),
                [decisionId]: updatedEntry,
              },
              consumedReceipts: nextConsumed,
              phase1cEvents: {
                ...(current.phase1cEvents ?? {}),
                [evKey]: { digest: requestDigest, result: prelimResult },
              },
            },
            result:
              spawnSpec !== null
                ? { kind: "spawn", spawnSpec }
                : { kind: "done", result: prelimResult },
          };
        },
        req.lockOptions,
      );
    } catch (err: unknown) {
      if (err instanceof SidecarLockTimeoutError) {
        return failDecisionOutcome(err.code);
      }
      throw err;
    }

    if (stage1.kind === "done") {
      return stage1.result;
    }
  } finally {
    handle.close();
  }

  // Stage 2 (outside sidecar lock and SQLite read handle): spawn unverified worked_error proposal.
  if (req.beforeSpawnHook) {
    req.beforeSpawnHook();
  }

  const spawnRes = spawnProposalWorkedErrorForDecision(binding, decisionId, stage1.spawnSpec);
  if (!spawnRes.ok) {
    return failDecisionOutcome(spawnRes.reason);
  }

  const requestDigest = syncCanonicalSha256({
    op: "linkDecisionOutcome",
    streamKey,
    eventId,
    decisionId,
    evidence: req.evidence,
  });
  const evKey = `do:${streamKey}\u0000${eventId}`;

  try {
    return finalizeDecisionSpawnInSidecar({
      workspace: binding.workspace,
      decisionId,
      evKey,
      requestDigest,
      spawnedErrorRevisionId: spawnRes.revisionId,
      reason: "outcome_linked",
      lockOptions: req.lockOptions,
    });
  } catch (err: unknown) {
    if (err instanceof SidecarLockTimeoutError) {
      return failDecisionOutcome(err.code);
    }
    throw err;
  }
}

export function executeReviewDecisionOutcome(
  binding: SealedPhase1cBinding,
  req: ReviewDecisionOutcomeInput,
  confirmWorkedError: ConfirmWorkedErrorDelegate,
): DecisionOutcomeResult {
  if (typeof req !== "object" || req === null) {
    return failDecisionOutcome("missing_required_fields");
  }
  const forbidden = findForbiddenCallerKey(req);
  if (forbidden) return failDecisionOutcome(forbidden);

  if (
    !isNonEmpty(req.eventId) ||
    !isNonEmpty(req.decisionId) ||
    (req.outcome !== "confirmed" && req.outcome !== "refuted")
  ) {
    return failDecisionOutcome("missing_required_fields");
  }
  if (hasForbiddenControlChar(req.eventId) || utf8ByteLength(req.eventId) > MAX_SHORT_TEXT_BYTES) {
    return failDecisionOutcome("missing_required_fields");
  }
  if (req.failedAssumption !== undefined) {
    if (typeof req.failedAssumption !== "string") {
      return failDecisionOutcome("missing_required_fields");
    }
    if (utf8ByteLength(req.failedAssumption) > MAX_SHORT_TEXT_BYTES) {
      return failDecisionOutcome("field_too_large");
    }
  }

  const eventId = req.eventId.trim();
  const decisionId = req.decisionId.trim();
  const failedAssumption =
    typeof req.failedAssumption === "string" && req.failedAssumption.trim().length > 0
      ? req.failedAssumption.trim()
      : null;

  const opened = tryOpenTrustedKernel(binding);
  if (!opened.ok) return failDecisionOutcome(opened.reason);
  const handle = opened.handle;
  const nowMs = binding.now();

  let streamKey: string;
  let stage1:
    | { readonly kind: "done"; readonly result: DecisionOutcomeResult }
    | { readonly kind: "spawn"; readonly spawnSpec: PersistedDecisionSpawnPending };

  try {
    const grantCheck = checkActiveGrant(binding, handle, nowMs);
    if (!grantCheck.ok) return failDecisionOutcome(grantCheck.reason);

    streamKey = buildCheckpointStreamKey(
      handle.projectNamespace,
      handle.coords.worktreeId,
      handle.coords.taskStreamId,
    );

    const requestDigest = syncCanonicalSha256({
      op: "reviewDecisionOutcome",
      streamKey,
      eventId,
      decisionId,
      outcome: req.outcome,
      failedAssumption,
    });
    const evKey = `do:${streamKey}\u0000${eventId}`;

    try {
      stage1 = mutateM2SidecarLocked<typeof stage1>(
        binding.workspace,
        (current) => {
          const priorEvent = current.phase1cEvents?.[evKey];
          if (priorEvent) {
            if (priorEvent.digest !== requestDigest) {
              return {
                nextState: null,
                result: { kind: "done", result: failDecisionOutcome("event_id_payload_mismatch") },
              };
            }
            const existingEntry = current.decisionLedger?.[decisionId];
            if (
              existingEntry &&
              existingEntry.outcome === "refuted" &&
              existingEntry.spawnPending != null &&
              existingEntry.spawnedErrorRevisionId === null
            ) {
              return {
                nextState: null,
                result: { kind: "spawn", spawnSpec: existingEntry.spawnPending },
              };
            }
            const cached = priorEvent.result as DecisionOutcomeResult;
            return {
              nextState: null,
              result: { kind: "done", result: { ...cached, reason: "already_committed" } },
            };
          }

          const entry = current.decisionLedger?.[decisionId];
          if (!entry || entry.streamKey !== streamKey) {
            return {
              nextState: null,
              result: { kind: "done", result: failDecisionOutcome("decision_not_found") },
            };
          }

          if (!isRevisionLive(handle, entry.decisionRevisionId, nowMs)) {
            return {
              nextState: null,
              result: { kind: "done", result: failDecisionOutcome("decision_not_found") },
            };
          }

          if (entry.outcome !== "open") {
            return {
              nextState: null,
              result: { kind: "done", result: failDecisionOutcome("outcome_already_linked") },
            };
          }

          const spawnSpec: PersistedDecisionSpawnPending | null =
            req.outcome === "refuted"
              ? {
                  eventId,
                  source: "user_review",
                  receiptIds: [],
                  failedAssumption,
                }
              : null;

          const updatedEntry: PersistedDecisionEntry = {
            ...entry,
            outcome: req.outcome,
            outcomeSource: "user_review",
            outcomeEventId: eventId,
            outcomeRecordedAt: nowMs,
            receiptIds: [],
            failedAssumption,
            spawnedErrorRevisionId: null,
            spawnPending: spawnSpec,
          };

          const prelimResult: DecisionOutcomeResult = {
            accepted: true,
            reason: "outcome_reviewed",
            decisionId,
            outcome: req.outcome,
            spawnedErrorRevisionId: null,
          };

          return {
            nextState: {
              ...current,
              decisionLedger: {
                ...(current.decisionLedger ?? {}),
                [decisionId]: updatedEntry,
              },
              phase1cEvents: {
                ...(current.phase1cEvents ?? {}),
                [evKey]: { digest: requestDigest, result: prelimResult },
              },
            },
            result:
              spawnSpec !== null
                ? { kind: "spawn", spawnSpec }
                : { kind: "done", result: prelimResult },
          };
        },
        req.lockOptions,
      );
    } catch (err: unknown) {
      if (err instanceof SidecarLockTimeoutError) {
        return failDecisionOutcome(err.code);
      }
      throw err;
    }

    if (stage1.kind === "done") {
      return stage1.result;
    }
  } finally {
    handle.close();
  }

  if (req.beforeSpawnHook) {
    req.beforeSpawnHook();
  }

  const spawnRes = spawnUserDecidedWorkedErrorForDecision(
    decisionId,
    stage1.spawnSpec,
    confirmWorkedError,
    req.lockOptions,
  );
  if (!spawnRes.ok) {
    return failDecisionOutcome(spawnRes.reason);
  }

  const requestDigest = syncCanonicalSha256({
    op: "reviewDecisionOutcome",
    streamKey,
    eventId,
    decisionId,
    outcome: req.outcome,
    failedAssumption,
  });
  const evKey = `do:${streamKey}\u0000${eventId}`;

  try {
    return finalizeDecisionSpawnInSidecar({
      workspace: binding.workspace,
      decisionId,
      evKey,
      requestDigest,
      spawnedErrorRevisionId: spawnRes.revisionId,
      reason: "outcome_reviewed",
      lockOptions: req.lockOptions,
    });
  } catch (err: unknown) {
    if (err instanceof SidecarLockTimeoutError) {
      return failDecisionOutcome(err.code);
    }
    throw err;
  }
}
