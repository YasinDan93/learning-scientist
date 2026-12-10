// Phase 1c Privileged Shadow-Mode Experience Trial Ledger Write Operations (EX-1 .. EX-9).
// Must only be imported by host/phase1c-intake.ts or sibling host/phase1c/* modules.

import { parseMemoryEntryMeta } from "../../core/entry-taxonomy.ts";
import { deriveExperienceState } from "../../core/experience-trials.ts";
import { evaluateEvidence, type StructuredEvidenceV0 } from "../../core/fail-closed-verifier.ts";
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
  PersistedExperienceTrial,
  PersistedM2SidecarState,
} from "../../session/types.ts";
import type { openWorkspaceKernel } from "../../session/workspace-store.ts";
import { syncCanonicalSha256 } from "../../store/types.ts";
import {
  buildScopedReceiptMapForStream,
  checkActiveGrant,
  extractScopedPrimaryReceiptIds,
  findForbiddenCallerKey,
  isNonEmpty,
  MAX_ID_FIELD_BYTES,
  MAX_SHORT_TEXT_BYTES,
  tryOpenTrustedKernel,
  type SealedPhase1cBinding,
} from "./shared.ts";

export interface OpenExperienceTrialInput {
  readonly eventId: string;
  readonly experienceRevisionId: string;
  readonly problemClassId: string;
  readonly problemInstanceId: string;
  readonly prediction: string;
  readonly lockOptions?: SidecarLockOptions;
}

export interface TrialOpenResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly trialId: string | null;
}

export interface RecordTrialOutcomeInput {
  readonly eventId: string;
  readonly trialId: string;
  readonly evidence: StructuredEvidenceV0;
  readonly keyPoints: string;
  readonly lockOptions?: SidecarLockOptions;
}

export interface RecordTrialFeedbackInput {
  readonly eventId: string;
  readonly trialId: string;
  readonly result: "success" | "failure";
  readonly keyPoints: string;
  readonly lockOptions?: SidecarLockOptions;
}

export interface TrialOutcomeResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly trialId: string | null;
  readonly result: "success" | "failure" | null;
  readonly disputed: boolean;
}

function failTrialOpen(reason: string): TrialOpenResult {
  return { accepted: false, reason, trialId: null };
}

function failTrialOutcome(reason: string): TrialOutcomeResult {
  return { accepted: false, reason, trialId: null, result: null, disputed: false };
}

function nextExperienceSeq(current: PersistedM2SidecarState): number {
  let maxSeq = current.stateRevision ?? 0;
  for (const t of Object.values(current.experienceTrials ?? {})) {
    if (t.openedSeq > maxSeq) maxSeq = t.openedSeq;
    if (t.outcome && t.outcome.recordedSeq > maxSeq) maxSeq = t.outcome.recordedSeq;
  }
  return maxSeq + 1;
}

function isExperienceRevisionEligible(
  handle: ReturnType<typeof openWorkspaceKernel>,
  experienceRevisionId: string,
  nowMs: number,
): boolean {
  const rev = handle.repo.getRevision(experienceRevisionId);
  const lc = handle.repo.getLifecycle(experienceRevisionId);
  if (
    !rev ||
    rev.projectNamespace !== handle.projectNamespace ||
    !lc ||
    lc.retentionState === "erased" ||
    lc.retentionState === "revoked"
  ) {
    return false;
  }
  if (
    !handle.repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, nowMs, {
      projectNamespace: handle.projectNamespace,
    })
  ) {
    return false;
  }
  const parsed = parseMemoryEntryMeta(rev.effectiveContent.detail);
  return (
    parsed.kind === "valid" &&
    (parsed.meta.entryKind === "worked_error" ||
      parsed.meta.entryKind === "principle_with_boundary")
  );
}

export function executeOpenExperienceTrial(
  binding: SealedPhase1cBinding,
  req: OpenExperienceTrialInput,
): TrialOpenResult {
  if (typeof req !== "object" || req === null) {
    return failTrialOpen("missing_required_fields");
  }
  const forbidden = findForbiddenCallerKey(req, ["state", "trialId"]);
  if (forbidden) return failTrialOpen(forbidden);

  if (
    !isNonEmpty(req.eventId) ||
    !isNonEmpty(req.experienceRevisionId) ||
    !isNonEmpty(req.problemClassId) ||
    !isNonEmpty(req.problemInstanceId) ||
    !isNonEmpty(req.prediction)
  ) {
    return failTrialOpen("missing_required_fields");
  }
  if (hasForbiddenControlChar(req.eventId)) {
    return failTrialOpen("missing_required_fields");
  }

  const eventId = req.eventId.trim();
  const experienceRevisionId = req.experienceRevisionId.trim();
  const problemClassId = req.problemClassId.trim();
  const problemInstanceId = req.problemInstanceId.trim();
  const prediction = req.prediction.trim();

  if (
    utf8ByteLength(eventId) > MAX_SHORT_TEXT_BYTES ||
    utf8ByteLength(problemClassId) > MAX_ID_FIELD_BYTES ||
    utf8ByteLength(problemInstanceId) > MAX_ID_FIELD_BYTES ||
    utf8ByteLength(prediction) > MAX_SHORT_TEXT_BYTES
  ) {
    return failTrialOpen("field_too_large");
  }

  const trialId = `trial-${eventId}`;
  const opened = tryOpenTrustedKernel(binding);
  if (!opened.ok) return failTrialOpen(opened.reason);
  const handle = opened.handle;
  const nowMs = binding.now();
  try {
    const grantCheck = checkActiveGrant(binding, handle, nowMs);
    if (!grantCheck.ok) return failTrialOpen(grantCheck.reason);

    const { projectNamespace, coords } = handle;
    const streamKey = buildCheckpointStreamKey(
      projectNamespace,
      coords.worktreeId,
      coords.taskStreamId,
    );

    const requestDigest = syncCanonicalSha256({
      op: "openExperienceTrial",
      streamKey,
      eventId,
      experienceRevisionId,
      problemClassId,
      problemInstanceId,
      prediction,
    });
    const evKey = `to_open:${eventId}`;
    const eligible = isExperienceRevisionEligible(handle, experienceRevisionId, nowMs);

    try {
      return mutateM2SidecarLocked<TrialOpenResult>(
        binding.workspace,
        (current) => {
          const priorEvent = current.phase1cEvents?.[evKey];
          if (priorEvent) {
            if (priorEvent.digest !== requestDigest) {
              return { nextState: null, result: failTrialOpen("event_id_payload_mismatch") };
            }
            const cached = priorEvent.result as TrialOpenResult;
            return { nextState: null, result: { ...cached, reason: "already_committed" } };
          }

          if (current.experienceTrials?.[trialId]) {
            return { nextState: null, result: failTrialOpen("event_id_payload_mismatch") };
          }

          if (!eligible) {
            return { nextState: null, result: failTrialOpen("experience_not_eligible") };
          }

          // EX-1 & EX-7: refuse opening a new trial for a pair_retired (experience, problemClass) pair.
          const existingTrials = Object.values(current.experienceTrials ?? {}).filter(
            (t) => t.projectNamespace === projectNamespace,
          );
          const currentDerived = deriveExperienceState(
            existingTrials,
            experienceRevisionId,
            problemClassId,
          );
          if (currentDerived.state === "pair_retired") {
            return { nextState: null, result: failTrialOpen("pair_retired") };
          }

          const openedSeq = nextExperienceSeq(current);
          const trial: PersistedExperienceTrial = {
            trialId,
            experienceRevisionId,
            problemClassId,
            problemInstanceId,
            openedSeq,
            prediction,
            outcome: null,
            disputed: false,
            streamKey,
            projectNamespace,
            taskStreamId: coords.taskStreamId,
            receiptFloor: (current.executionReceipts ?? []).length,
            sourceEventId: eventId,
            openedAt: nowMs,
            disputedByEventId: null,
          };

          const out: TrialOpenResult = {
            accepted: true,
            reason: "trial_opened",
            trialId,
          };

          return {
            nextState: {
              ...current,
              experienceTrials: {
                ...(current.experienceTrials ?? {}),
                [trialId]: trial,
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
        return failTrialOpen(err.code);
      }
      throw err;
    }
  } finally {
    handle.close();
  }
}

export function executeRecordTrialOutcome(
  binding: SealedPhase1cBinding,
  req: RecordTrialOutcomeInput,
): TrialOutcomeResult {
  if (typeof req !== "object" || req === null) {
    return failTrialOutcome("missing_required_fields");
  }
  const forbidden = findForbiddenCallerKey(req, ["result"]);
  if (forbidden) return failTrialOutcome(forbidden);

  if (
    !isNonEmpty(req.eventId) ||
    !isNonEmpty(req.trialId) ||
    req.evidence === undefined ||
    !isNonEmpty(req.keyPoints)
  ) {
    return failTrialOutcome("missing_required_fields");
  }
  if (hasForbiddenControlChar(req.eventId) || utf8ByteLength(req.eventId) > MAX_SHORT_TEXT_BYTES) {
    return failTrialOutcome("missing_required_fields");
  }
  if (utf8ByteLength(req.keyPoints) > MAX_SHORT_TEXT_BYTES) {
    return failTrialOutcome("field_too_large");
  }

  const eventId = req.eventId.trim();
  const trialId = req.trialId.trim();
  const keyPoints = req.keyPoints.trim();

  const opened = tryOpenTrustedKernel(binding);
  if (!opened.ok) return failTrialOutcome(opened.reason);
  const handle = opened.handle;
  const nowMs = binding.now();
  try {
    const grantCheck = checkActiveGrant(binding, handle, nowMs);
    if (!grantCheck.ok) return failTrialOutcome(grantCheck.reason);

    const { projectNamespace, coords } = handle;
    const streamKey = buildCheckpointStreamKey(
      projectNamespace,
      coords.worktreeId,
      coords.taskStreamId,
    );

    const requestDigest = syncCanonicalSha256({
      op: "recordTrialOutcome",
      streamKey,
      eventId,
      trialId,
      evidence: req.evidence,
      keyPoints,
    });
    const evKey = `to_out:${streamKey}\u0000${eventId}`;

    try {
      return mutateM2SidecarLocked<TrialOutcomeResult>(
        binding.workspace,
        (current) => {
          const priorEvent = current.phase1cEvents?.[evKey];
          if (priorEvent) {
            if (priorEvent.digest !== requestDigest) {
              return { nextState: null, result: failTrialOutcome("event_id_payload_mismatch") };
            }
            const cached = priorEvent.result as TrialOutcomeResult;
            return { nextState: null, result: { ...cached, reason: "already_committed" } };
          }

          const trial = current.experienceTrials?.[trialId];
          if (!trial || trial.streamKey !== streamKey) {
            return { nextState: null, result: failTrialOutcome("trial_not_found") };
          }

          if (!isExperienceRevisionEligible(handle, trial.experienceRevisionId, nowMs)) {
            return { nextState: null, result: failTrialOutcome("experience_not_eligible") };
          }

          const { receiptMap, receiptIndexById } = buildScopedReceiptMapForStream({
            sidecar: current,
            projectNamespace,
            taskStreamId: trial.taskStreamId,
            isGrantActive: (gid, gen) =>
              handle.repo.isSourceGrantActive(gid, gen, nowMs, { projectNamespace }),
          });
          const verdict = evaluateEvidence(req.evidence, undefined, receiptMap);
          if (verdict.status !== "verified" && verdict.status !== "refuted") {
            return {
              nextState: null,
              result: failTrialOutcome(`evidence_not_conclusive:${verdict.reason}`),
            };
          }

          const usedReceiptIds = extractScopedPrimaryReceiptIds(req.evidence, receiptMap);
          if (usedReceiptIds.length === 0) {
            return {
              nextState: null,
              result: failTrialOutcome("evidence_not_conclusive:receipt_missing"),
            };
          }

          // DL-3 / EX-2: verify floor and single-use consumption before mutating anything.
          for (const rid of usedReceiptIds) {
            const idx = receiptIndexById.get(rid);
            if (idx === undefined || idx < trial.receiptFloor) {
              return { nextState: null, result: failTrialOutcome("receipt_predates_trial") };
            }
          }
          for (const rid of usedReceiptIds) {
            if (current.consumedReceipts?.[rid] !== undefined) {
              return { nextState: null, result: failTrialOutcome("receipt_already_consumed") };
            }
          }

          const derivedResult: "success" | "failure" =
            verdict.status === "verified" ? "success" : "failure";

          if (trial.disputed) {
            return { nextState: null, result: failTrialOutcome("outcome_already_recorded") };
          }

          if (trial.outcome !== null) {
            if (trial.outcome.result === derivedResult) {
              // EX-4: same conclusion -> rejected; receipts NOT consumed.
              return { nextState: null, result: failTrialOutcome("outcome_already_recorded") };
            }
            // EX-4: opposite conclusion -> mark trial disputed and consume the refuting receipt(s).
            const nextConsumed: Record<string, PersistedConsumedReceipt> = {
              ...(current.consumedReceipts ?? {}),
            };
            for (const rid of usedReceiptIds) {
              nextConsumed[rid] = { consumer: trialId, eventId };
            }
            const disputedTrial: PersistedExperienceTrial = {
              ...trial,
              disputed: true,
              disputedByEventId: eventId,
            };
            const out: TrialOutcomeResult = {
              accepted: true,
              reason: "trial_disputed",
              trialId,
              result: derivedResult,
              disputed: true,
            };
            return {
              nextState: {
                ...current,
                experienceTrials: {
                  ...(current.experienceTrials ?? {}),
                  [trialId]: disputedTrial,
                },
                consumedReceipts: nextConsumed,
                phase1cEvents: {
                  ...(current.phase1cEvents ?? {}),
                  [evKey]: { digest: requestDigest, result: out },
                },
              },
              result: out,
            };
          }

          const nextConsumed: Record<string, PersistedConsumedReceipt> = {
            ...(current.consumedReceipts ?? {}),
          };
          for (const rid of usedReceiptIds) {
            nextConsumed[rid] = { consumer: trialId, eventId };
          }
          const recordedSeq = nextExperienceSeq(current);
          const updatedTrial: PersistedExperienceTrial = {
            ...trial,
            outcome: {
              result: derivedResult,
              source: "execution_receipt",
              keyPoints,
              recordedSeq,
              receiptIds: usedReceiptIds,
            },
          };
          const out: TrialOutcomeResult = {
            accepted: true,
            reason: "outcome_recorded",
            trialId,
            result: derivedResult,
            disputed: false,
          };

          return {
            nextState: {
              ...current,
              experienceTrials: {
                ...(current.experienceTrials ?? {}),
                [trialId]: updatedTrial,
              },
              consumedReceipts: nextConsumed,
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
        return failTrialOutcome(err.code);
      }
      throw err;
    }
  } finally {
    handle.close();
  }
}

export function executeRecordTrialFeedback(
  binding: SealedPhase1cBinding,
  req: RecordTrialFeedbackInput,
): TrialOutcomeResult {
  if (typeof req !== "object" || req === null) {
    return failTrialOutcome("missing_required_fields");
  }
  const forbidden = findForbiddenCallerKey(req);
  if (forbidden) return failTrialOutcome(forbidden);

  if (
    !isNonEmpty(req.eventId) ||
    !isNonEmpty(req.trialId) ||
    (req.result !== "success" && req.result !== "failure") ||
    !isNonEmpty(req.keyPoints)
  ) {
    return failTrialOutcome("missing_required_fields");
  }
  if (hasForbiddenControlChar(req.eventId) || utf8ByteLength(req.eventId) > MAX_SHORT_TEXT_BYTES) {
    return failTrialOutcome("missing_required_fields");
  }
  if (utf8ByteLength(req.keyPoints) > MAX_SHORT_TEXT_BYTES) {
    return failTrialOutcome("field_too_large");
  }

  const eventId = req.eventId.trim();
  const trialId = req.trialId.trim();
  const keyPoints = req.keyPoints.trim();

  const opened = tryOpenTrustedKernel(binding);
  if (!opened.ok) return failTrialOutcome(opened.reason);
  const handle = opened.handle;
  const nowMs = binding.now();
  try {
    const grantCheck = checkActiveGrant(binding, handle, nowMs);
    if (!grantCheck.ok) return failTrialOutcome(grantCheck.reason);

    const streamKey = buildCheckpointStreamKey(
      handle.projectNamespace,
      handle.coords.worktreeId,
      handle.coords.taskStreamId,
    );

    const requestDigest = syncCanonicalSha256({
      op: "recordTrialFeedback",
      streamKey,
      eventId,
      trialId,
      result: req.result,
      keyPoints,
    });
    const evKey = `to_out:${streamKey}\u0000${eventId}`;

    try {
      return mutateM2SidecarLocked<TrialOutcomeResult>(
        binding.workspace,
        (current) => {
          const priorEvent = current.phase1cEvents?.[evKey];
          if (priorEvent) {
            if (priorEvent.digest !== requestDigest) {
              return { nextState: null, result: failTrialOutcome("event_id_payload_mismatch") };
            }
            const cached = priorEvent.result as TrialOutcomeResult;
            return { nextState: null, result: { ...cached, reason: "already_committed" } };
          }

          const trial = current.experienceTrials?.[trialId];
          if (!trial || trial.streamKey !== streamKey) {
            return { nextState: null, result: failTrialOutcome("trial_not_found") };
          }

          if (!isExperienceRevisionEligible(handle, trial.experienceRevisionId, nowMs)) {
            return { nextState: null, result: failTrialOutcome("experience_not_eligible") };
          }

          if (trial.disputed) {
            return { nextState: null, result: failTrialOutcome("outcome_already_recorded") };
          }

          if (trial.outcome !== null) {
            if (trial.outcome.result === req.result) {
              return { nextState: null, result: failTrialOutcome("outcome_already_recorded") };
            }
            const disputedTrial: PersistedExperienceTrial = {
              ...trial,
              disputed: true,
              disputedByEventId: eventId,
            };
            const out: TrialOutcomeResult = {
              accepted: true,
              reason: "trial_disputed",
              trialId,
              result: req.result,
              disputed: true,
            };
            return {
              nextState: {
                ...current,
                experienceTrials: {
                  ...(current.experienceTrials ?? {}),
                  [trialId]: disputedTrial,
                },
                phase1cEvents: {
                  ...(current.phase1cEvents ?? {}),
                  [evKey]: { digest: requestDigest, result: out },
                },
              },
              result: out,
            };
          }

          const recordedSeq = nextExperienceSeq(current);
          const updatedTrial: PersistedExperienceTrial = {
            ...trial,
            outcome: {
              result: req.result,
              source: "user_feedback",
              keyPoints,
              recordedSeq,
            },
          };
          const out: TrialOutcomeResult = {
            accepted: true,
            reason: "feedback_recorded",
            trialId,
            result: req.result,
            disputed: false,
          };

          return {
            nextState: {
              ...current,
              experienceTrials: {
                ...(current.experienceTrials ?? {}),
                [trialId]: updatedTrial,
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
        return failTrialOutcome(err.code);
      }
      throw err;
    }
  } finally {
    handle.close();
  }
}
