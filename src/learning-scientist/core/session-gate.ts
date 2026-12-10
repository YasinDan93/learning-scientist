// Phase 1c fail-closed session checkpoint validation, expiry, and execution gate core.
// Pure functions only. Zero domain vocabulary. Zero CJK. Zero IO/process imports.

export type SessionExecutionMode =
  | "design_discussion"
  | "paused"
  | "authorized_scoped";

export type GatedTargetState =
  | "paused"
  | "gated_until_prerequisite"
  | "active";

export interface GatedTarget {
  readonly targetId: string;
  readonly state: GatedTargetState;
  readonly blockedUntil?: string;
}

export type WaitingConditionKind =
  | "waiting_for_receipt"
  | "blocked_0_active"
  | "active_work";

export interface WaitingCondition {
  readonly kind: WaitingConditionKind;
  readonly expectedSource?: string;
  readonly wakeEvent?: string;
  readonly activeCount: number;
  readonly summary: string;
}

export interface SessionCheckpointV1 {
  readonly schemaVersion: 1;
  readonly streamKey: string;
  readonly mode: SessionExecutionMode;
  readonly activeScope: string;
  readonly gatedTargets: readonly GatedTarget[];
  readonly waiting: WaitingCondition;
  readonly updatedAt: number;
  readonly ttlMs: number;
  readonly sourceEventId: string;
}

export interface CheckpointTombstone {
  readonly clearedAt: number;
  readonly sourceEventId: string;
  readonly reason: string;
}

export interface PersistedCheckpointHead {
  readonly revision: number;
  readonly checkpoint: SessionCheckpointV1 | null;
  readonly tombstone: CheckpointTombstone | null;
}

export type CheckpointReadStatus = "none" | "active" | "stale" | "cleared";

export interface CheckpointReadView {
  readonly status: CheckpointReadStatus;
  readonly checkpointRevision: number;
  readonly checkpoint: SessionCheckpointV1 | null;
}

export type ExecutionGateReason =
  | "no_checkpoint"
  | "cleared"
  | "stale_checkpoint"
  | "mode_paused"
  | "design_discussion"
  | "target_not_active"
  | "target_active";

export interface ExecutionGateDecision {
  readonly allowed: boolean;
  readonly reason: ExecutionGateReason;
}

export const CHECKPOINT_DEFAULT_TTL_MS = 7 * 24 * 60 * 60 * 1000;
export const CHECKPOINT_MIN_TTL_MS = 60 * 1000;
export const CHECKPOINT_MAX_TTL_MS = 30 * 24 * 60 * 60 * 1000;
export const CHECKPOINT_MAX_TEXT_BYTES = 256;
export const CHECKPOINT_MAX_TARGET_ID_BYTES = 64;
export const CHECKPOINT_MAX_BLOCKED_UNTIL_BYTES = 128;
export const CHECKPOINT_MAX_GATED_TARGETS = 16;
export const CHECKPOINT_MAX_SERIALIZED_BYTES = 4096;

const TEXT_ENCODER = new TextEncoder();

const VALID_MODES = new Set<string>([
  "design_discussion",
  "paused",
  "authorized_scoped",
]);

const VALID_TARGET_STATES = new Set<string>([
  "paused",
  "gated_until_prerequisite",
  "active",
]);

const VALID_WAITING_KINDS = new Set<string>([
  "waiting_for_receipt",
  "blocked_0_active",
  "active_work",
]);

export function utf8ByteLength(value: string): number {
  return TEXT_ENCODER.encode(value).length;
}

/**
 * Checks whether a string contains any forbidden control or line-separator characters:
 * U+0000-U+001F, U+007F, U+2028, or U+2029.
 */
export function hasForbiddenControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) {
      return true;
    }
  }
  return false;
}

export function isValidSingleLineText(
  value: unknown,
  maxBytes: number,
  options?: { readonly allowEmpty?: boolean },
): value is string {
  if (typeof value !== "string") return false;
  if (hasForbiddenControlChar(value)) return false;
  if (!options?.allowEmpty && value.trim().length === 0) return false;
  return utf8ByteLength(value) <= maxBytes;
}

export function buildCheckpointStreamKey(
  projectNamespace: string,
  worktreeId: string,
  taskStreamId: string,
): string {
  return `${projectNamespace}\u0000${worktreeId}\u0000${taskStreamId}`;
}

export type WaitingValidationResult =
  | {
      readonly ok: true;
      readonly waiting: WaitingCondition;
      readonly downgradedToBlocked: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_checkpoint";
    };

export function validateAndNormalizeWaiting(
  raw: unknown,
  options?: { readonly allowDowngrade?: boolean },
): WaitingValidationResult {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return { ok: false, reason: "invalid_checkpoint" };
  }
  const obj = raw as Record<string, unknown>;
  const kind = obj["kind"];
  if (typeof kind !== "string" || !VALID_WAITING_KINDS.has(kind)) {
    return { ok: false, reason: "invalid_checkpoint" };
  }
  const activeCount = obj["activeCount"];
  if (typeof activeCount !== "number" || !Number.isInteger(activeCount) || activeCount < 0) {
    return { ok: false, reason: "invalid_checkpoint" };
  }
  const summary = obj["summary"];
  if (!isValidSingleLineText(summary, CHECKPOINT_MAX_TEXT_BYTES, { allowEmpty: true })) {
    return { ok: false, reason: "invalid_checkpoint" };
  }

  const expectedSourceRaw = obj["expectedSource"];
  if (
    expectedSourceRaw !== undefined &&
    !isValidSingleLineText(expectedSourceRaw, CHECKPOINT_MAX_TEXT_BYTES, { allowEmpty: true })
  ) {
    return { ok: false, reason: "invalid_checkpoint" };
  }
  const wakeEventRaw = obj["wakeEvent"];
  if (
    wakeEventRaw !== undefined &&
    !isValidSingleLineText(wakeEventRaw, CHECKPOINT_MAX_TEXT_BYTES, { allowEmpty: true })
  ) {
    return { ok: false, reason: "invalid_checkpoint" };
  }

  const trimmedSummary = summary.trim();
  const trimmedSource = typeof expectedSourceRaw === "string" ? expectedSourceRaw.trim() : "";
  const trimmedWake = typeof wakeEventRaw === "string" ? wakeEventRaw.trim() : "";

  if (kind === "waiting_for_receipt") {
    if (trimmedSource.length === 0 || trimmedWake.length === 0) {
      if (options?.allowDowngrade === false) {
        return { ok: false, reason: "invalid_checkpoint" };
      }
      return {
        ok: true,
        waiting: {
          kind: "blocked_0_active",
          activeCount: 0,
          summary: trimmedSummary,
        },
        downgradedToBlocked: true,
      };
    }
    return {
      ok: true,
      waiting: {
        kind: "waiting_for_receipt",
        expectedSource: trimmedSource,
        wakeEvent: trimmedWake,
        activeCount,
        summary: trimmedSummary,
      },
      downgradedToBlocked: false,
    };
  }

  return {
    ok: true,
    waiting: {
      kind: kind as WaitingConditionKind,
      ...(trimmedSource.length > 0 ? { expectedSource: trimmedSource } : {}),
      ...(trimmedWake.length > 0 ? { wakeEvent: trimmedWake } : {}),
      activeCount,
      summary: trimmedSummary,
    },
    downgradedToBlocked: false,
  };
}

export type GatedTargetsValidationResult =
  | { readonly ok: true; readonly gatedTargets: readonly GatedTarget[] }
  | { readonly ok: false; readonly reason: "invalid_checkpoint" };

export function validateAndNormalizeGatedTargets(raw: unknown): GatedTargetsValidationResult {
  if (raw === undefined) {
    return { ok: true, gatedTargets: [] };
  }
  if (!Array.isArray(raw) || raw.length > CHECKPOINT_MAX_GATED_TARGETS) {
    return { ok: false, reason: "invalid_checkpoint" };
  }
  const seen = new Set<string>();
  const normalized: GatedTarget[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null || Array.isArray(item)) {
      return { ok: false, reason: "invalid_checkpoint" };
    }
    const obj = item as Record<string, unknown>;
    const rawTargetId = obj["targetId"];
    if (typeof rawTargetId !== "string" || hasForbiddenControlChar(rawTargetId)) {
      return { ok: false, reason: "invalid_checkpoint" };
    }
    const targetId = rawTargetId.trim();
    if (
      targetId.length === 0 ||
      utf8ByteLength(targetId) > CHECKPOINT_MAX_TARGET_ID_BYTES ||
      seen.has(targetId)
    ) {
      return { ok: false, reason: "invalid_checkpoint" };
    }
    seen.add(targetId);

    const state = obj["state"];
    if (typeof state !== "string" || !VALID_TARGET_STATES.has(state)) {
      return { ok: false, reason: "invalid_checkpoint" };
    }
    const blockedUntilRaw = obj["blockedUntil"];
    if (
      blockedUntilRaw !== undefined &&
      !isValidSingleLineText(blockedUntilRaw, CHECKPOINT_MAX_BLOCKED_UNTIL_BYTES, {
        allowEmpty: true,
      })
    ) {
      return { ok: false, reason: "invalid_checkpoint" };
    }
    const blockedUntil =
      typeof blockedUntilRaw === "string" && blockedUntilRaw.trim().length > 0
        ? blockedUntilRaw.trim()
        : undefined;
    normalized.push({
      targetId,
      state: state as GatedTargetState,
      ...(blockedUntil !== undefined ? { blockedUntil } : {}),
    });
  }
  return { ok: true, gatedTargets: normalized };
}

export function validateCheckpointTtlMs(raw: unknown): number | null {
  if (raw === undefined) return CHECKPOINT_DEFAULT_TTL_MS;
  if (typeof raw !== "number" || !Number.isFinite(raw)) return null;
  if (raw < CHECKPOINT_MIN_TTL_MS || raw > CHECKPOINT_MAX_TTL_MS) return null;
  return raw;
}

export type BuildCheckpointResult =
  | {
      readonly ok: true;
      readonly checkpoint: SessionCheckpointV1;
      readonly downgradedToBlocked: boolean;
    }
  | {
      readonly ok: false;
      readonly reason: "invalid_checkpoint" | "checkpoint_too_large";
    };

export function validateAndBuildCheckpoint(input: {
  readonly streamKey: string;
  readonly mode: unknown;
  readonly activeScope: unknown;
  readonly gatedTargets: unknown;
  readonly waiting: unknown;
  readonly ttlMs: unknown;
  readonly updatedAt: number;
  readonly sourceEventId: string;
}): BuildCheckpointResult {
  if (typeof input.mode !== "string" || !VALID_MODES.has(input.mode)) {
    return { ok: false, reason: "invalid_checkpoint" };
  }
  if (!isValidSingleLineText(input.activeScope, CHECKPOINT_MAX_TEXT_BYTES)) {
    return { ok: false, reason: "invalid_checkpoint" };
  }
  if (!isValidSingleLineText(input.sourceEventId, CHECKPOINT_MAX_TEXT_BYTES)) {
    return { ok: false, reason: "invalid_checkpoint" };
  }
  if (typeof input.updatedAt !== "number" || !Number.isFinite(input.updatedAt)) {
    return { ok: false, reason: "invalid_checkpoint" };
  }
  const ttlMs = validateCheckpointTtlMs(input.ttlMs);
  if (ttlMs === null) {
    return { ok: false, reason: "invalid_checkpoint" };
  }
  const targetsRes = validateAndNormalizeGatedTargets(input.gatedTargets);
  if (!targetsRes.ok) {
    return targetsRes;
  }
  const waitingRes = validateAndNormalizeWaiting(input.waiting, { allowDowngrade: true });
  if (!waitingRes.ok) {
    return waitingRes;
  }

  const checkpoint: SessionCheckpointV1 = {
    schemaVersion: 1,
    streamKey: input.streamKey,
    mode: input.mode as SessionExecutionMode,
    activeScope: input.activeScope.trim(),
    gatedTargets: targetsRes.gatedTargets,
    waiting: waitingRes.waiting,
    updatedAt: input.updatedAt,
    ttlMs,
    sourceEventId: input.sourceEventId.trim(),
  };

  if (utf8ByteLength(JSON.stringify(checkpoint)) > CHECKPOINT_MAX_SERIALIZED_BYTES) {
    return { ok: false, reason: "checkpoint_too_large" };
  }

  return {
    ok: true,
    checkpoint,
    downgradedToBlocked: waitingRes.downgradedToBlocked,
  };
}

export function validatePersistedCheckpointObject(
  raw: unknown,
  expectedStreamKey: string,
): SessionCheckpointV1 | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return null;
  }
  const obj = raw as Record<string, unknown>;
  if (obj["schemaVersion"] !== 1) return null;
  if (obj["streamKey"] !== expectedStreamKey) return null;
  if (typeof obj["mode"] !== "string" || !VALID_MODES.has(obj["mode"])) return null;
  if (!isValidSingleLineText(obj["activeScope"], CHECKPOINT_MAX_TEXT_BYTES)) return null;
  if (!isValidSingleLineText(obj["sourceEventId"], CHECKPOINT_MAX_TEXT_BYTES)) return null;
  if (typeof obj["updatedAt"] !== "number" || !Number.isFinite(obj["updatedAt"])) return null;
  const ttlMs = validateCheckpointTtlMs(obj["ttlMs"]);
  if (ttlMs === null || obj["ttlMs"] === undefined) return null;
  if (!Array.isArray(obj["gatedTargets"])) return null;
  const targetsRes = validateAndNormalizeGatedTargets(obj["gatedTargets"]);
  if (!targetsRes.ok) return null;
  const waitingRes = validateAndNormalizeWaiting(obj["waiting"], { allowDowngrade: false });
  if (!waitingRes.ok) return null;
  if (utf8ByteLength(JSON.stringify(raw)) > CHECKPOINT_MAX_SERIALIZED_BYTES) return null;

  return {
    schemaVersion: 1,
    streamKey: expectedStreamKey,
    mode: obj["mode"] as SessionExecutionMode,
    activeScope: (obj["activeScope"] as string).trim(),
    gatedTargets: targetsRes.gatedTargets,
    waiting: waitingRes.waiting,
    updatedAt: obj["updatedAt"] as number,
    ttlMs,
    sourceEventId: (obj["sourceEventId"] as string).trim(),
  };
}

export function isCheckpointExpired(checkpoint: SessionCheckpointV1, nowMs: number): boolean {
  return nowMs - checkpoint.updatedAt > checkpoint.ttlMs;
}

/**
 * Revalidates a persisted checkpoint head on read (CP-8 and CP-9).
 * Any corrupted or tampered checkpoint fails closed to `{ status: "stale", checkpoint: null }`.
 */
export function evaluatePersistedCheckpointHead(
  head: PersistedCheckpointHead | undefined,
  expectedStreamKey: string,
  nowMs: number,
): CheckpointReadView {
  if (!head || typeof head !== "object") {
    return { status: "none", checkpointRevision: 0, checkpoint: null };
  }
  const rev = head.revision;
  const hasPositiveRev = typeof rev === "number" && Number.isInteger(rev) && rev > 0;

  if (head.checkpoint === null) {
    if (head.tombstone !== null && hasPositiveRev) {
      return { status: "cleared", checkpointRevision: rev, checkpoint: null };
    }
    if (rev === 0 && head.tombstone === null) {
      return { status: "none", checkpointRevision: 0, checkpoint: null };
    }
    return {
      status: "stale",
      checkpointRevision: hasPositiveRev ? rev : 0,
      checkpoint: null,
    };
  }

  if (!hasPositiveRev) {
    return { status: "stale", checkpointRevision: 0, checkpoint: null };
  }

  const validated = validatePersistedCheckpointObject(head.checkpoint, expectedStreamKey);
  if (!validated) {
    return { status: "stale", checkpointRevision: rev, checkpoint: null };
  }

  if (isCheckpointExpired(validated, nowMs)) {
    return { status: "stale", checkpointRevision: rev, checkpoint: validated };
  }

  return { status: "active", checkpointRevision: rev, checkpoint: validated };
}

/**
 * Evaluates execution gate decision for a target given a revalidated checkpoint view (CP-10).
 */
export function evaluateGateForCheckpointView(
  view: CheckpointReadView,
  targetId: string,
): ExecutionGateDecision {
  if (view.status === "none") {
    return { allowed: true, reason: "no_checkpoint" };
  }
  if (view.status === "cleared") {
    return { allowed: true, reason: "cleared" };
  }
  if (view.status === "stale" || view.checkpoint === null) {
    return { allowed: false, reason: "stale_checkpoint" };
  }
  if (view.checkpoint.mode === "paused") {
    return { allowed: false, reason: "mode_paused" };
  }
  if (view.checkpoint.mode === "design_discussion") {
    return { allowed: false, reason: "design_discussion" };
  }
  const normalizedTarget = typeof targetId === "string" ? targetId.trim() : "";
  if (normalizedTarget.length === 0) {
    return { allowed: false, reason: "target_not_active" };
  }
  const matched = view.checkpoint.gatedTargets.find((t) => t.targetId === normalizedTarget);
  if (matched && matched.state === "active") {
    return { allowed: true, reason: "target_active" };
  }
  return { allowed: false, reason: "target_not_active" };
}

/**
 * Renders the single-line host-turn checkpoint header (HT-1).
 * Returns null when status is "none" or "cleared".
 * Stale checkpoints NEVER expose the prior mode (always emit mode=unknown).
 */
export function renderCheckpointHostLine(view: CheckpointReadView): string | null {
  if (view.status === "none" || view.status === "cleared") {
    return null;
  }
  if (view.status === "stale" || view.checkpoint === null) {
    return `checkpoint status=stale rev=${view.checkpointRevision} mode=unknown`;
  }
  const gated = view.checkpoint.gatedTargets.map((t) => `${t.targetId}:${t.state}`).join(",");
  return `checkpoint status=active rev=${view.checkpointRevision} mode=${view.checkpoint.mode} gated=${gated} waiting=${view.checkpoint.waiting.kind}`;
}
