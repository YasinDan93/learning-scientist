import {
  syncCanonicalSha256,
  type GitAncestryRelation,
  type StreamEpochRecord,
  type WorkspaceAnchor,
  type WorkspaceCoordinates,
  type WorkspaceObservation,
} from "./types.ts";

export type WorkspaceTransitionAction =
  | "initialized"
  | "continued"
  | "fast_forwarded"
  | "amended_same_stream"
  | "switched_branch_and_parked"
  | "restored_parked_stream"
  | "opened_fresh_epoch"
  | "non_git_observed";

export interface WorkspaceTransitionPlan {
  readonly action: WorkspaceTransitionAction;
  readonly targetCoords: WorkspaceCoordinates;
  readonly parkedCoords: WorkspaceCoordinates | null;
  readonly workspaceAnchor: WorkspaceAnchor;
  readonly carryPending: boolean; // Always false across branch switches or new epochs!
  readonly invalidateArtifactVersions: readonly string[];
  readonly preservedContentHashes: Readonly<Record<string, string>>;
  readonly dirtyArtifactHashes: Readonly<Record<string, string>>;
  readonly attributionGap: string | null;
  readonly reason: string;
}

function stableStreamId(worktreeId: string, observation: WorkspaceObservation): string {
  if (observation.kind === "non_git") {
    return `stream:non-git:${worktreeId}`;
  }
  if (observation.ref === null) {
    return `stream:detached:${worktreeId}:${observation.headCommit.slice(0, 12)}`;
  }
  return `stream:git:${worktreeId}:${observation.ref}`;
}

function createFreshEpochId(
  projectNamespace: string,
  worktreeId: string,
  taskStreamId: string,
  seed: string,
  ordinal: number,
): string {
  const digest = syncCanonicalSha256({
    projectNamespace,
    worktreeId,
    taskStreamId,
    seed,
    ordinal,
  });
  return `epoch-${ordinal}-${digest.slice("sha256:".length, "sha256:".length + 12)}`;
}

function buildAnchor(observation: WorkspaceObservation): WorkspaceAnchor {
  if (observation.kind === "non_git") {
    const hasRevision =
      typeof observation.hostObjectRevision === "string" &&
      observation.hostObjectRevision.trim().length > 0;
    return {
      kind: "non_git",
      worktreeId: observation.worktreeId,
      ref: null,
      headCommit: null,
      hostObjectRevision: hasRevision ? observation.hostObjectRevision! : null,
      dirtyArtifactHashes: observation.artifactHashes
        ? { ...observation.artifactHashes }
        : undefined,
      attributionStatus: hasRevision ? "verified" : "missing_attribution",
    };
  }

  return {
    kind: "git",
    worktreeId: observation.worktreeId,
    ref: observation.ref,
    headCommit: observation.headCommit,
    parentCommit: observation.parentCommit ?? null,
    trackedArtifactHashes: observation.trackedArtifactHashes
      ? { ...observation.trackedArtifactHashes }
      : undefined,
    dirtyArtifactHashes: observation.dirtyArtifactHashes
      ? { ...observation.dirtyArtifactHashes }
      : undefined,
    untrackedArtifactHashes: observation.untrackedArtifactHashes
      ? { ...observation.untrackedArtifactHashes }
      : undefined,
    attributionStatus: observation.ancestry === "unknown" ? "missing_attribution" : "verified",
  };
}

function collectCurrentContentHashes(
  observation: WorkspaceObservation,
): Readonly<Record<string, string>> {
  if (observation.kind === "non_git") {
    return { ...(observation.artifactHashes ?? {}) };
  }
  return {
    ...(observation.trackedArtifactHashes ?? {}),
    ...(observation.dirtyArtifactHashes ?? {}),
    ...(observation.untrackedArtifactHashes ?? {}),
  };
}

function inferGitAncestry(
  previous: WorkspaceAnchor | null,
  observation: Extract<WorkspaceObservation, { readonly kind: "git" }>,
): GitAncestryRelation {
  if (observation.ancestry) return observation.ancestry;
  if (!previous || previous.kind !== "git") return "unknown";
  if (previous.headCommit === observation.headCommit) return "same";
  // P1-R2-7: Two distinct commits sharing a parentCommit can be a history divergence/rewrite!
  // ONLY classify as single same-branch `git commit --amend` when an explicit amendOperationReceipt
  // (or explicit `ancestry: "amend"`) certifies the amend; otherwise return "unknown" so a fresh epoch opens!
  if (
    previous.ref !== null &&
    observation.ref === previous.ref &&
    previous.parentCommit &&
    observation.parentCommit &&
    previous.parentCommit === observation.parentCommit &&
    typeof observation.amendOperationReceipt === "string" &&
    observation.amendOperationReceipt.trim().length > 0
  ) {
    return "amend";
  }
  return "unknown";
}

/**
 * Pure observational workspace epoch transition engine (C10).
 * Issues ZERO repository mutations.
 *
 * Key invariants:
 * - Binds (projectNamespace, worktreeId, taskStreamId, workspaceEpochId).
 * - Ordinary branch switch A -> B (even at the same commit hash!) parks A and switches to B without user prompts or moving pending events.
 * - Switching back B -> A restores A's parked stream ONLY if its identity, ancestry, and grants still match.
 * - Same-branch fast-forward continues the stream and triggers artifact dependency recheck.
 * - Same-branch single `git commit --amend` preserves the current dialogue intent stream/epoch and invalidates ONLY artifact evidence bound to the old HEAD commit hash.
 * - Rewind (reset), divergence, detached HEAD, or unknown ancestry opens a fresh epoch and NEVER carries unsettled pending across the boundary.
 * - Non-Git hosts bind `hostObjectRevision` when present or surface an explicit missing-attribution limit.
 */
export function planWorkspaceTransition(input: {
  readonly projectNamespace: string;
  readonly current: StreamEpochRecord | null;
  readonly existingStreams: readonly StreamEpochRecord[];
  readonly observation: WorkspaceObservation;
  readonly grantStillValidForParked?: (stream: StreamEpochRecord) => boolean;
}): WorkspaceTransitionPlan {
  const { projectNamespace, current, existingStreams, observation } = input;
  const anchor = buildAnchor(observation);
  const preservedContentHashes = collectCurrentContentHashes(observation);
  const dirtyArtifactHashes: Readonly<Record<string, string>> =
    observation.kind === "git"
      ? {
          ...(observation.dirtyArtifactHashes ?? {}),
          ...(observation.untrackedArtifactHashes ?? {}),
        }
      : { ...(observation.artifactHashes ?? {}) };
  const targetStreamId = stableStreamId(observation.worktreeId, observation);

  const streamsForTarget = existingStreams.filter(
    (s) =>
      s.coords.projectNamespace === projectNamespace &&
      s.coords.worktreeId === observation.worktreeId &&
      s.coords.taskStreamId === targetStreamId,
  );
  const nextOrdinal = streamsForTarget.length + 1;

  // --- Non-Git workspace path ---
  if (observation.kind === "non_git") {
    const attributionGap =
      anchor.attributionStatus === "missing_attribution"
        ? "non_git_host_object_revision_missing"
        : null;

    if (
      current &&
      current.coords.worktreeId === observation.worktreeId &&
      current.coords.taskStreamId === targetStreamId &&
      current.status === "active"
    ) {
      const prevRev = current.workspaceAnchor?.hostObjectRevision ?? null;
      const changedVersions =
        prevRev !== null && prevRev !== anchor.hostObjectRevision ? [prevRev] : [];
      return {
        action: "non_git_observed",
        targetCoords: current.coords,
        parkedCoords: null,
        workspaceAnchor: anchor,
        carryPending: true,
        invalidateArtifactVersions: changedVersions,
        preservedContentHashes,
      dirtyArtifactHashes,
        attributionGap,
        reason: attributionGap
          ? "Non-Git workspace lacks host object revision; recording attribution limit."
          : "Non-Git workspace continued on matching stream.",
      };
    }

    const freshCoords: WorkspaceCoordinates = {
      projectNamespace,
      worktreeId: observation.worktreeId,
      taskStreamId: targetStreamId,
      workspaceEpochId: createFreshEpochId(
        projectNamespace,
        observation.worktreeId,
        targetStreamId,
        anchor.hostObjectRevision ?? "unattributed",
        nextOrdinal,
      ),
    };

    return {
      action: "non_git_observed",
      targetCoords: freshCoords,
      parkedCoords: current && current.status === "active" ? current.coords : null,
      workspaceAnchor: anchor,
      carryPending: false,
      invalidateArtifactVersions: [],
      preservedContentHashes,
      dirtyArtifactHashes,
      attributionGap,
      reason: attributionGap
        ? "Initialized non-Git epoch with explicit missing host attribution."
        : "Initialized non-Git epoch bound to host object revision.",
    };
  }

  // --- Detached HEAD always opens a fresh isolated epoch (unless staying on exact same detached HEAD commit with ancestry === "same") ---
  if (observation.ref === null) {
    if (
      current &&
      current.coords.worktreeId === observation.worktreeId &&
      current.coords.taskStreamId === targetStreamId &&
      current.workspaceAnchor?.ref === null &&
      current.workspaceAnchor?.headCommit === observation.headCommit &&
      (observation.ancestry === undefined || observation.ancestry === "same")
    ) {
      return {
        action: "continued",
        targetCoords: current.coords,
        parkedCoords: null,
        workspaceAnchor: anchor,
        carryPending: true,
        invalidateArtifactVersions: [],
        preservedContentHashes,
      dirtyArtifactHashes,
        attributionGap: null,
        reason: "Continued on identical detached HEAD commit.",
      };
    }

    const freshCoords: WorkspaceCoordinates = {
      projectNamespace,
      worktreeId: observation.worktreeId,
      taskStreamId: targetStreamId,
      workspaceEpochId: createFreshEpochId(
        projectNamespace,
        observation.worktreeId,
        targetStreamId,
        `detached:${observation.headCommit}`,
        nextOrdinal,
      ),
    };
    return {
      action: "opened_fresh_epoch",
      targetCoords: freshCoords,
      parkedCoords: current && current.status === "active" ? current.coords : null,
      workspaceAnchor: anchor,
      carryPending: false,
      invalidateArtifactVersions: current?.workspaceAnchor?.headCommit
        ? [current.workspaceAnchor.headCommit]
        : [],
      preservedContentHashes,
      dirtyArtifactHashes,
      attributionGap: null,
      reason: "Detached HEAD opened a fresh epoch; pending events are not carried across.",
    };
  }

  // --- Cold initialization (no active stream yet in this worktree) ---
  if (!current || current.coords.worktreeId !== observation.worktreeId) {
    // Check if there is an existing matching active/parked stream for this worktree & ref.
    const existingMatch = streamsForTarget.find(
      (s) =>
        s.status !== "closed" &&
        s.workspaceAnchor?.ref === observation.ref &&
        s.workspaceAnchor?.headCommit === observation.headCommit &&
        (input.grantStillValidForParked ? input.grantStillValidForParked(s) : true),
    );
    if (existingMatch && (observation.ancestry === undefined || observation.ancestry === "same")) {
      return {
        action: existingMatch.status === "parked" ? "restored_parked_stream" : "continued",
        targetCoords: existingMatch.coords,
        parkedCoords: null,
        workspaceAnchor: anchor,
        carryPending: true,
        invalidateArtifactVersions: [],
        preservedContentHashes,
      dirtyArtifactHashes,
        attributionGap: null,
        reason: "Attached to matching worktree/branch stream.",
      };
    }

    const freshCoords: WorkspaceCoordinates = {
      projectNamespace,
      worktreeId: observation.worktreeId,
      taskStreamId: targetStreamId,
      workspaceEpochId: createFreshEpochId(
        projectNamespace,
        observation.worktreeId,
        targetStreamId,
        `${observation.ref}:${observation.headCommit}`,
        nextOrdinal,
      ),
    };
    return {
      action: "initialized",
      targetCoords: freshCoords,
      parkedCoords: null,
      workspaceAnchor: anchor,
      carryPending: false,
      invalidateArtifactVersions: [],
      preservedContentHashes,
      dirtyArtifactHashes,
      attributionGap:
        observation.ancestry === "unknown" ? "unknown_workspace_ancestry" : null,
      reason: "Initialized first epoch for worktree branch stream.",
    };
  }

  // --- Ordinary branch switch within same worktree (A -> B, even at identical commit hash!) ---
  if (current.coords.taskStreamId !== targetStreamId) {
    // Look for a previously parked stream for the destination ref whose identity, commit/ancestry, and grants still match.
    const parkedCandidates = streamsForTarget
      .filter((s) => s.status === "parked")
      .sort((a, b) => b.updatedAt - a.updatedAt);

    const restorable = parkedCandidates.find((candidate) => {
      if (input.grantStillValidForParked && !input.grantStillValidForParked(candidate)) {
        return false;
      }
      const ancestry = inferGitAncestry(candidate.workspaceAnchor, observation);
      return ancestry === "same" || ancestry === "fast_forward" || ancestry === "amend";
    });

    if (restorable) {
      const ancestry = inferGitAncestry(restorable.workspaceAnchor, observation);
      const staleHead =
        restorable.workspaceAnchor?.headCommit &&
        restorable.workspaceAnchor.headCommit !== observation.headCommit
          ? [restorable.workspaceAnchor.headCommit]
          : [];
      return {
        action: "restored_parked_stream",
        targetCoords: restorable.coords,
        parkedCoords: current.coords,
        workspaceAnchor: anchor,
        carryPending: false, // Never carry pending FROM current into destination; destination keeps its own parked pending!
        invalidateArtifactVersions: staleHead,
        preservedContentHashes,
      dirtyArtifactHashes,
        attributionGap: null,
        reason:
          ancestry === "same"
            ? "Parked current stream and restored matching destination branch stream."
            : `Parked current stream and restored destination branch stream after ${ancestry}.`,
      };
    }

    const freshCoords: WorkspaceCoordinates = {
      projectNamespace,
      worktreeId: observation.worktreeId,
      taskStreamId: targetStreamId,
      workspaceEpochId: createFreshEpochId(
        projectNamespace,
        observation.worktreeId,
        targetStreamId,
        `${observation.ref}:${observation.headCommit}`,
        nextOrdinal,
      ),
    };

    return {
      action: "switched_branch_and_parked",
      targetCoords: freshCoords,
      parkedCoords: current.coords,
      workspaceAnchor: anchor,
      carryPending: false,
      invalidateArtifactVersions: [],
      preservedContentHashes,
      dirtyArtifactHashes,
      attributionGap:
        observation.ancestry === "unknown" ? "unknown_workspace_ancestry" : null,
      reason: "Ordinary branch switch automatically parked previous stream and opened destination stream.",
    };
  }

  // --- Same worktree & same branch ref: evaluate ancestry ---
  const ancestry = inferGitAncestry(current.workspaceAnchor, observation);
  const previousHead = current.workspaceAnchor?.headCommit ?? null;

  if (ancestry === "same") {
    return {
      action: "continued",
      targetCoords: current.coords,
      parkedCoords: null,
      workspaceAnchor: anchor,
      carryPending: true,
      invalidateArtifactVersions: [],
      preservedContentHashes,
      dirtyArtifactHashes,
      attributionGap: null,
      reason: "Same branch and commit; continuing active epoch.",
    };
  }

  if (ancestry === "fast_forward") {
    return {
      action: "fast_forwarded",
      targetCoords: current.coords,
      parkedCoords: null,
      workspaceAnchor: anchor,
      carryPending: true,
      invalidateArtifactVersions:
        previousHead && previousHead !== observation.headCommit ? [previousHead] : [],
      preservedContentHashes,
      dirtyArtifactHashes,
      attributionGap: null,
      reason: "Same-ref fast-forward continued epoch; rechecking changed artifact dependencies.",
    };
  }

  if (ancestry === "amend") {
    // Explicit v1.1 / C10 rule:
    // Single `git commit --amend` on the same branch invalidates ONLY artifact evidence bound to the old commit hash,
    // WITHOUT severing the active conversation-level intent stream or opening a new epoch.
    return {
      action: "amended_same_stream",
      targetCoords: current.coords,
      parkedCoords: null,
      workspaceAnchor: anchor,
      carryPending: true,
      invalidateArtifactVersions:
        previousHead && previousHead !== observation.headCommit ? [previousHead] : [],
      preservedContentHashes,
      dirtyArtifactHashes,
      attributionGap: null,
      reason:
        "Single same-branch git commit --amend preserved dialogue intent stream and invalidated old-HEAD artifact evidence.",
    };
  }

  // Rewind (reset), divergence, or unknown ancestry => open a fresh epoch, NEVER carry pending!
  const freshCoords: WorkspaceCoordinates = {
    projectNamespace,
    worktreeId: observation.worktreeId,
    taskStreamId: targetStreamId,
    workspaceEpochId: createFreshEpochId(
      projectNamespace,
      observation.worktreeId,
      targetStreamId,
      `${ancestry}:${observation.headCommit}`,
      nextOrdinal,
    ),
  };

  return {
    action: "opened_fresh_epoch",
    targetCoords: freshCoords,
    parkedCoords: current.coords,
    workspaceAnchor: anchor,
    carryPending: false,
    invalidateArtifactVersions:
      previousHead && previousHead !== observation.headCommit ? [previousHead] : [],
    preservedContentHashes,
      dirtyArtifactHashes,
    attributionGap:
      ancestry === "unknown" ? "unknown_workspace_ancestry" : null,
    reason: `Workspace ${ancestry} opened a fresh epoch without carrying unsettled pending events.`,
  };
}
