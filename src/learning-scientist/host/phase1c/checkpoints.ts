// Phase 1c Privileged Checkpoint Write Operations (CP-1 .. CP-12).
// Must only be imported by host/phase1c-intake.ts or sibling host/phase1c/* modules.

import {
  buildCheckpointStreamKey,
  CHECKPOINT_MAX_SERIALIZED_BYTES,
  CHECKPOINT_MAX_TEXT_BYTES,
  isCheckpointExpired,
  isValidSingleLineText,
  utf8ByteLength,
  validateAndBuildCheckpoint,
  validateAndNormalizeWaiting,
  validatePersistedCheckpointObject,
  type GatedTarget,
  type PersistedCheckpointHead,
  type SessionCheckpointV1,
  type SessionExecutionMode,
  type WaitingCondition,
} from "../../core/session-gate.ts";
import {
  mutateM2SidecarLocked,
  SidecarLockTimeoutError,
  type SidecarLockOptions,
} from "../../session/sidecar.ts";
import { syncCanonicalSha256, type WorkspaceCoordinates } from "../../store/types.ts";
import {
  checkActiveGrant,
  findForbiddenCallerKey,
  tryOpenTrustedKernel,
  type SealedPhase1cBinding,
} from "./shared.ts";

export interface UpdateCheckpointInput {
  readonly eventId: string;
  readonly action: "upsert" | "clear";
  readonly expectedCheckpointRevision: number;
  readonly mode?: SessionExecutionMode;
  readonly activeScope?: string;
  readonly gatedTargets?: readonly GatedTarget[];
  readonly waiting?: WaitingCondition;
  readonly ttlMs?: number;
  readonly clearReason?: string;
  readonly lockOptions?: SidecarLockOptions;
}

export interface ObserveCheckpointWaitingInput {
  readonly eventId: string;
  readonly expectedCheckpointRevision: number;
  readonly waiting: WaitingCondition;
  readonly lockOptions?: SidecarLockOptions;
}

export interface CheckpointWriteResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly checkpointRevision: number | null;
  readonly checkpoint: SessionCheckpointV1 | null;
  readonly downgradedToBlocked: boolean;
}

const TOOL_FORBIDDEN_CHECKPOINT_KEYS = [
  "mode",
  "activeScope",
  "gatedTargets",
  "action",
  "ttlMs",
  "clearReason",
] as const;

function hasToolForbiddenCheckpointKey(payload: unknown): boolean {
  if (typeof payload !== "object" || payload === null) return false;
  const rec = payload as Record<string, unknown>;
  for (const key of TOOL_FORBIDDEN_CHECKPOINT_KEYS) {
    if (rec[key] !== undefined) return true;
  }
  return false;
}

function failCheckpoint(reason: string): CheckpointWriteResult {
  return {
    accepted: false,
    reason,
    checkpointRevision: null,
    checkpoint: null,
    downgradedToBlocked: false,
  };
}

export function executeUpdateCheckpoint(
  binding: SealedPhase1cBinding,
  req: UpdateCheckpointInput,
): CheckpointWriteResult {
  if (typeof req !== "object" || req === null) {
    return failCheckpoint("invalid_checkpoint");
  }
  const forbidden = findForbiddenCallerKey(req);
  if (forbidden) return failCheckpoint(forbidden);

  if (!isValidSingleLineText(req.eventId, CHECKPOINT_MAX_TEXT_BYTES)) {
    return failCheckpoint("invalid_checkpoint");
  }
  if (req.action !== "upsert" && req.action !== "clear") {
    return failCheckpoint("invalid_checkpoint");
  }
  if (
    typeof req.expectedCheckpointRevision !== "number" ||
    !Number.isInteger(req.expectedCheckpointRevision) ||
    req.expectedCheckpointRevision < 0
  ) {
    return failCheckpoint("invalid_checkpoint");
  }
  if (
    req.clearReason !== undefined &&
    !isValidSingleLineText(req.clearReason, CHECKPOINT_MAX_TEXT_BYTES, { allowEmpty: true })
  ) {
    return failCheckpoint("invalid_checkpoint");
  }

  const opened = tryOpenTrustedKernel(binding);
  if (!opened.ok) return failCheckpoint(opened.reason);
  const handle = opened.handle;
  let coords: WorkspaceCoordinates;
  const nowMs = binding.now();
  try {
    const grantCheck = checkActiveGrant(binding, handle, nowMs);
    if (!grantCheck.ok) return failCheckpoint(grantCheck.reason);
    coords = handle.coords;
  } finally {
    handle.close();
  }

  const streamKey = buildCheckpointStreamKey(
    coords.projectNamespace,
    coords.worktreeId,
    coords.taskStreamId,
  );
  const eventId = req.eventId.trim();

  let builtCheckpoint: SessionCheckpointV1 | null = null;
  let downgradedToBlocked = false;
  const normalizedClearReason =
    typeof req.clearReason === "string" ? req.clearReason.trim() : "";

  if (req.action === "upsert") {
    const built = validateAndBuildCheckpoint({
      streamKey,
      mode: req.mode,
      activeScope: req.activeScope,
      gatedTargets: req.gatedTargets,
      waiting: req.waiting,
      ttlMs: req.ttlMs,
      updatedAt: nowMs,
      sourceEventId: eventId,
    });
    if (!built.ok) {
      return failCheckpoint(built.reason);
    }
    builtCheckpoint = built.checkpoint;
    downgradedToBlocked = built.downgradedToBlocked;
  }

  // Canonical request digest excludes lockOptions and wall-clock timestamps.
  const requestDigest = syncCanonicalSha256({
    op: "updateCheckpoint",
    streamKey,
    eventId,
    action: req.action,
    expectedCheckpointRevision: req.expectedCheckpointRevision,
    ...(req.action === "upsert" && builtCheckpoint
      ? {
          mode: builtCheckpoint.mode,
          activeScope: builtCheckpoint.activeScope,
          gatedTargets: builtCheckpoint.gatedTargets,
          rawWaiting: req.waiting,
          waiting: builtCheckpoint.waiting,
          ttlMs: builtCheckpoint.ttlMs,
        }
      : {
          clearReason: normalizedClearReason,
        }),
  });

  const evKey = `cp:${streamKey}\u0000${eventId}`;

  try {
    return mutateM2SidecarLocked<CheckpointWriteResult>(
      binding.workspace,
      (current) => {
        // CP-6: Idempotency check BEFORE CAS.
        const priorEvent = current.phase1cEvents?.[evKey];
        if (priorEvent) {
          if (priorEvent.digest !== requestDigest) {
            return { nextState: null, result: failCheckpoint("event_id_payload_mismatch") };
          }
          const cached = priorEvent.result as CheckpointWriteResult;
          return {
            nextState: null,
            result: { ...cached, reason: "already_committed" },
          };
        }

        const currentHead: PersistedCheckpointHead = current.checkpoints?.[streamKey] ?? {
          revision: 0,
          checkpoint: null,
          tombstone: null,
        };

        // CP-5: Optimistic CAS on checkpointRevision.
        if (req.expectedCheckpointRevision !== currentHead.revision) {
          return { nextState: null, result: failCheckpoint("checkpoint_revision_conflict") };
        }

        const nextRevision = currentHead.revision + 1;

        if (req.action === "clear") {
          // CP-7: clear applies only to an existing checkpoint.
          if (currentHead.checkpoint === null) {
            return { nextState: null, result: failCheckpoint("checkpoint_not_active") };
          }
          const nextHead: PersistedCheckpointHead = {
            revision: nextRevision,
            checkpoint: null,
            tombstone: {
              clearedAt: nowMs,
              sourceEventId: eventId,
              reason: normalizedClearReason,
            },
          };
          const out: CheckpointWriteResult = {
            accepted: true,
            reason: "cleared",
            checkpointRevision: nextRevision,
            checkpoint: null,
            downgradedToBlocked: false,
          };
          return {
            nextState: {
              ...current,
              checkpoints: {
                ...(current.checkpoints ?? {}),
                [streamKey]: nextHead,
              },
              phase1cEvents: {
                ...(current.phase1cEvents ?? {}),
                [evKey]: { digest: requestDigest, result: out },
              },
            },
            result: out,
          };
        }

        const nextHead: PersistedCheckpointHead = {
          revision: nextRevision,
          checkpoint: builtCheckpoint!,
          tombstone: null,
        };
        const out: CheckpointWriteResult = {
          accepted: true,
          reason: "upserted",
          checkpointRevision: nextRevision,
          checkpoint: builtCheckpoint!,
          downgradedToBlocked,
        };
        return {
          nextState: {
            ...current,
            checkpoints: {
              ...(current.checkpoints ?? {}),
              [streamKey]: nextHead,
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
      return failCheckpoint(err.code);
    }
    throw err;
  }
}

export function executeObserveCheckpointWaiting(
  binding: SealedPhase1cBinding,
  req: ObserveCheckpointWaitingInput,
): CheckpointWriteResult {
  if (typeof req !== "object" || req === null) {
    return failCheckpoint("invalid_checkpoint");
  }
  const forbidden = findForbiddenCallerKey(req);
  if (forbidden) return failCheckpoint(forbidden);
  if (hasToolForbiddenCheckpointKey(req)) {
    return failCheckpoint("tool_cannot_change_mode_or_gates");
  }
  if (!isValidSingleLineText(req.eventId, CHECKPOINT_MAX_TEXT_BYTES)) {
    return failCheckpoint("invalid_checkpoint");
  }
  if (
    typeof req.expectedCheckpointRevision !== "number" ||
    !Number.isInteger(req.expectedCheckpointRevision) ||
    req.expectedCheckpointRevision < 0
  ) {
    return failCheckpoint("invalid_checkpoint");
  }
  const waitingRes = validateAndNormalizeWaiting(req.waiting, { allowDowngrade: true });
  if (!waitingRes.ok) {
    return failCheckpoint(waitingRes.reason);
  }

  const opened = tryOpenTrustedKernel(binding);
  if (!opened.ok) return failCheckpoint(opened.reason);
  const handle = opened.handle;
  let coords: WorkspaceCoordinates;
  const nowMs = binding.now();
  try {
    const grantCheck = checkActiveGrant(binding, handle, nowMs);
    if (!grantCheck.ok) return failCheckpoint(grantCheck.reason);
    coords = handle.coords;
  } finally {
    handle.close();
  }

  const streamKey = buildCheckpointStreamKey(
    coords.projectNamespace,
    coords.worktreeId,
    coords.taskStreamId,
  );
  const eventId = req.eventId.trim();

  const requestDigest = syncCanonicalSha256({
    op: "observeCheckpointWaiting",
    streamKey,
    eventId,
    expectedCheckpointRevision: req.expectedCheckpointRevision,
    rawWaiting: req.waiting,
    waiting: waitingRes.waiting,
  });
  const evKey = `cp:${streamKey}\u0000${eventId}`;

  try {
    return mutateM2SidecarLocked<CheckpointWriteResult>(
      binding.workspace,
      (current) => {
        const priorEvent = current.phase1cEvents?.[evKey];
        if (priorEvent) {
          if (priorEvent.digest !== requestDigest) {
            return { nextState: null, result: failCheckpoint("event_id_payload_mismatch") };
          }
          const cached = priorEvent.result as CheckpointWriteResult;
          return {
            nextState: null,
            result: { ...cached, reason: "already_committed" },
          };
        }

        const currentHead = current.checkpoints?.[streamKey];
        if (!currentHead || currentHead.checkpoint === null) {
          return { nextState: null, result: failCheckpoint("checkpoint_not_active") };
        }

        if (req.expectedCheckpointRevision !== currentHead.revision) {
          return { nextState: null, result: failCheckpoint("checkpoint_revision_conflict") };
        }

        // CP-8 & CP-9: tool observation cannot act on corrupted or expired checkpoints.
        const validated = validatePersistedCheckpointObject(currentHead.checkpoint, streamKey);
        if (!validated || isCheckpointExpired(validated, nowMs)) {
          return { nextState: null, result: failCheckpoint("checkpoint_not_active") };
        }

        // Preserve mode, activeScope, gatedTargets, updatedAt, and ttlMs verbatim (CP-1, CP-8).
        const nextCheckpoint: SessionCheckpointV1 = {
          ...validated,
          waiting: waitingRes.waiting,
          sourceEventId: eventId,
        };
        if (utf8ByteLength(JSON.stringify(nextCheckpoint)) > CHECKPOINT_MAX_SERIALIZED_BYTES) {
          return { nextState: null, result: failCheckpoint("checkpoint_too_large") };
        }

        const nextRevision = currentHead.revision + 1;
        const nextHead: PersistedCheckpointHead = {
          revision: nextRevision,
          checkpoint: nextCheckpoint,
          tombstone: null,
        };
        const out: CheckpointWriteResult = {
          accepted: true,
          reason: "waiting_observed",
          checkpointRevision: nextRevision,
          checkpoint: nextCheckpoint,
          downgradedToBlocked: waitingRes.downgradedToBlocked,
        };
        return {
          nextState: {
            ...current,
            checkpoints: {
              ...(current.checkpoints ?? {}),
              [streamKey]: nextHead,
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
      return failCheckpoint(err.code);
    }
    throw err;
  }
}
