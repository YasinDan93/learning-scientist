// Phase 1c READ-ONLY ledger views (checkpoints, execution gate, decision ledger, shadow experience trials).
// Exports ONLY read functions and non-writing helpers. NEVER writes to disk and NEVER creates a grant.

import { existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { parseMemoryEntryMeta } from "../core/entry-taxonomy.ts";
import {
  deriveExperienceState,
  type ExperienceState,
} from "../core/experience-trials.ts";
import {
  buildCheckpointStreamKey,
  evaluateGateForCheckpointView,
  evaluatePersistedCheckpointHead,
  renderCheckpointHostLine,
  type CheckpointReadView,
  type ExecutionGateDecision,
} from "../core/session-gate.ts";
import type { SqliteScientistRepository } from "../store/sqlite-repository.ts";
import type { WorkspaceCoordinates, WorkspaceObservation } from "../store/types.ts";
import { loadM2Sidecar } from "./sidecar.ts";
import { resolveLearningStorage } from "./storage-locator.ts";
import type { PersistedM2SidecarState } from "./types.ts";
import { openWorkspaceKernel, type WorkspaceKernelHandle } from "./workspace-store.ts";

export interface ReadCheckpointInput {
  readonly workspace: string;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}

export interface EvaluateExecutionGateInput {
  readonly workspace: string;
  readonly targetId: string;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}

export interface InspectDecisionInput {
  readonly workspace: string;
  readonly decisionId: string;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}

export interface InspectDecisionView {
  readonly status: "ok" | "unavailable";
  readonly decisionId: string;
  readonly decisionRevisionId?: string;
  readonly chosenOption?: string;
  readonly alternativesBrief?: string;
  readonly assumption?: string;
  readonly evidenceBasis?: string;
  readonly outcome?: "open" | "confirmed" | "refuted";
  readonly outcomeSource?: "execution_receipt" | "user_review" | null;
  readonly receiptIds?: string[];
  readonly spawnedErrorRevisionId?: string | null;
}

export interface InspectExperienceInput {
  readonly workspace: string;
  readonly experienceRevisionId: string;
  readonly problemClassId: string;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}

export interface InspectExperienceView {
  readonly status: "ok" | "unavailable";
  readonly state: ExperienceState | null;
  readonly successPoints: string[];
  readonly failurePoints: string[];
  readonly independentSuccessInstanceIds: string[];
  readonly trialIds: string[];
  readonly shadowMode: true;
}

function tryOpenExistingWorkspaceKernel(
  workspace: string,
  observation?: WorkspaceObservation,
): WorkspaceKernelHandle | null {
  if (typeof workspace !== "string" || workspace.trim().length === 0) {
    return null;
  }
  const abs = resolve(workspace);
  const resolvedStorage = resolveLearningStorage(abs);
  if (resolvedStorage.mode === "unavailable") {
    return null;
  }
  const dbPath = join(resolvedStorage.dir, "notebook.sqlite");
  if (!existsSync(dbPath)) {
    return null;
  }
  try {
    return openWorkspaceKernel(abs, {
      observation,
      requireExistingGrant: true,
    });
  } catch {
    return null;
  }
}

function isRevisionLiveAndGranted(
  repo: SqliteScientistRepository,
  projectNamespace: string,
  revisionId: string,
  nowMs: number,
): boolean {
  const rev = repo.getRevision(revisionId);
  const lc = repo.getLifecycle(revisionId);
  if (
    !rev ||
    rev.projectNamespace !== projectNamespace ||
    !lc ||
    lc.retentionState === "erased" ||
    lc.retentionState === "revoked"
  ) {
    return false;
  }
  return repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, nowMs, {
    projectNamespace,
  });
}

export function readCheckpoint(input: ReadCheckpointInput): CheckpointReadView {
  const handle = tryOpenExistingWorkspaceKernel(input.workspace, input.workspaceObservation);
  if (!handle) {
    return { status: "none", checkpointRevision: 0, checkpoint: null };
  }
  try {
    const streamKey = buildCheckpointStreamKey(
      handle.coords.projectNamespace,
      handle.coords.worktreeId,
      handle.coords.taskStreamId,
    );
    const sidecar = loadM2Sidecar(input.workspace);
    const nowMs = input.nowMs ?? Date.now();
    return evaluatePersistedCheckpointHead(sidecar.checkpoints?.[streamKey], streamKey, nowMs);
  } finally {
    handle.close();
  }
}

export function evaluateExecutionGate(input: EvaluateExecutionGateInput): ExecutionGateDecision {
  const view = readCheckpoint({
    workspace: input.workspace,
    workspaceObservation: input.workspaceObservation,
    nowMs: input.nowMs,
  });
  return evaluateGateForCheckpointView(view, input.targetId);
}

export function inspectDecision(input: InspectDecisionInput): InspectDecisionView {
  const decisionId = typeof input.decisionId === "string" ? input.decisionId.trim() : "";
  if (decisionId.length === 0) {
    return { status: "unavailable", decisionId };
  }
  const handle = tryOpenExistingWorkspaceKernel(input.workspace, input.workspaceObservation);
  if (!handle) {
    return { status: "unavailable", decisionId };
  }
  try {
    const nowMs = input.nowMs ?? Date.now();
    const sidecar = loadM2Sidecar(input.workspace);
    const entry = sidecar.decisionLedger?.[decisionId];
    if (!entry || entry.projectNamespace !== handle.projectNamespace) {
      return { status: "unavailable", decisionId };
    }
    if (!isRevisionLiveAndGranted(handle.repo, handle.projectNamespace, entry.decisionRevisionId, nowMs)) {
      return { status: "unavailable", decisionId };
    }
    return {
      status: "ok",
      decisionId: entry.decisionId,
      decisionRevisionId: entry.decisionRevisionId,
      chosenOption: entry.chosenOption,
      alternativesBrief: entry.alternativesBrief,
      assumption: entry.assumption,
      evidenceBasis: entry.evidenceBasis,
      outcome: entry.outcome,
      outcomeSource: entry.outcomeSource,
      receiptIds: [...entry.receiptIds],
      spawnedErrorRevisionId: entry.spawnedErrorRevisionId,
    };
  } finally {
    handle.close();
  }
}

export function inspectExperience(input: InspectExperienceInput): InspectExperienceView {
  const unavailable = (): InspectExperienceView => ({
    status: "unavailable",
    state: null,
    successPoints: [],
    failurePoints: [],
    independentSuccessInstanceIds: [],
    trialIds: [],
    shadowMode: true,
  });

  const expId =
    typeof input.experienceRevisionId === "string" ? input.experienceRevisionId.trim() : "";
  const clsId = typeof input.problemClassId === "string" ? input.problemClassId.trim() : "";
  if (expId.length === 0 || clsId.length === 0) {
    return unavailable();
  }

  const handle = tryOpenExistingWorkspaceKernel(input.workspace, input.workspaceObservation);
  if (!handle) {
    return unavailable();
  }
  try {
    const nowMs = input.nowMs ?? Date.now();
    const rev = handle.repo.getRevision(expId);
    const lc = handle.repo.getLifecycle(expId);
    if (
      !rev ||
      rev.projectNamespace !== handle.projectNamespace ||
      !lc ||
      lc.retentionState === "erased" ||
      lc.retentionState === "revoked" ||
      !handle.repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, nowMs, {
        projectNamespace: handle.projectNamespace,
      })
    ) {
      return unavailable();
    }
    const parsedMeta = parseMemoryEntryMeta(rev.effectiveContent.detail);
    if (
      parsedMeta.kind !== "valid" ||
      (parsedMeta.meta.entryKind !== "worked_error" &&
        parsedMeta.meta.entryKind !== "principle_with_boundary")
    ) {
      return unavailable();
    }

    const sidecar = loadM2Sidecar(input.workspace);
    const matchingTrials = Object.values(sidecar.experienceTrials ?? {}).filter(
      (t) =>
        t.projectNamespace === handle.projectNamespace &&
        t.experienceRevisionId === expId &&
        t.problemClassId.trim() === clsId,
    );
    const derived = deriveExperienceState(matchingTrials, expId, clsId);
    const trialIds = [...matchingTrials]
      .sort((a, b) => a.openedSeq - b.openedSeq || a.trialId.localeCompare(b.trialId))
      .map((t) => t.trialId);

    return {
      status: "ok",
      state: derived.state,
      successPoints: derived.successPoints,
      failurePoints: derived.failurePoints,
      independentSuccessInstanceIds: derived.independentSuccessInstanceIds,
      trialIds,
      shadowMode: true,
    };
  } finally {
    handle.close();
  }
}

/**
 * Non-writing helper used by host-turn compilation to render the single-line checkpoint header (HT-1).
 */
export function renderCheckpointLineFromSidecar(
  sidecar: PersistedM2SidecarState,
  coords: WorkspaceCoordinates,
  nowMs: number,
): string | null {
  const streamKey = buildCheckpointStreamKey(
    coords.projectNamespace,
    coords.worktreeId,
    coords.taskStreamId,
  );
  const view = evaluatePersistedCheckpointHead(sidecar.checkpoints?.[streamKey], streamKey, nowMs);
  return renderCheckpointHostLine(view);
}

/**
 * Non-writing helper used by host-turn compilation to render refuted decision-outcome lines (HT-2, DL-8).
 */
export function listRefutedDecisionOutcomeLinesFromSidecar(
  sidecar: PersistedM2SidecarState,
  repo: SqliteScientistRepository,
  projectNamespace: string,
  deliveredRevisionIds: readonly string[],
  nowMs: number,
): string[] {
  if (deliveredRevisionIds.length === 0 || !sidecar.decisionLedger) {
    return [];
  }
  const deliveredSet = new Set(deliveredRevisionIds);
  const matching = Object.values(sidecar.decisionLedger)
    .filter(
      (entry) =>
        entry.projectNamespace === projectNamespace &&
        entry.outcome === "refuted" &&
        deliveredSet.has(entry.decisionRevisionId) &&
        isRevisionLiveAndGranted(repo, projectNamespace, entry.decisionRevisionId, nowMs),
    )
    .sort((a, b) => a.recordedAt - b.recordedAt || a.decisionId.localeCompare(b.decisionId));

  return matching.map(
    (entry) =>
      `decision-outcome rev=${entry.decisionRevisionId} decision=${entry.decisionId} assumption=refuted`,
  );
}
