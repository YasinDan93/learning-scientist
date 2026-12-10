// Phase 1c Decision Refutation Worked-Error Spawning Helpers (DL-6).
// Must only be imported by host/phase1c-intake.ts or sibling host/phase1c/* modules.

import type { WorkedErrorPayload } from "../../core/entry-taxonomy.ts";
import { proposeEntry } from "../../session/proposals.ts";
import {
  mutateM2SidecarLocked,
  type SidecarLockOptions,
} from "../../session/sidecar.ts";
import type {
  PersistedDecisionEntry,
  PersistedDecisionSpawnPending,
} from "../../session/types.ts";
import {
  findLatestActiveRevisionForClaim,
  openWorkspaceKernel,
} from "../../session/workspace-store.ts";
import { syncCanonicalSha256 } from "../../store/types.ts";
import type { SealedPhase1cBinding } from "./shared.ts";

export interface DecisionOutcomeResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly decisionId: string | null;
  readonly outcome: "confirmed" | "refuted" | null;
  readonly spawnedErrorRevisionId: string | null;
}

export interface ConfirmWorkedErrorDelegateInput {
  readonly eventId: string;
  readonly claimKey: string;
  readonly summary: string;
  readonly conditions: string;
  readonly detail: string;
  readonly workedError: WorkedErrorPayload;
  readonly lockOptions?: SidecarLockOptions;
}

export type ConfirmWorkedErrorDelegate = (input: ConfirmWorkedErrorDelegateInput) => {
  readonly accepted: boolean;
  readonly revisionId: string | null;
  readonly reason: string;
};

export function failDecisionOutcome(reason: string): DecisionOutcomeResult {
  return {
    accepted: false,
    reason,
    decisionId: null,
    outcome: null,
    spawnedErrorRevisionId: null,
  };
}

export function spawnProposalWorkedErrorForDecision(
  binding: SealedPhase1cBinding,
  decisionId: string,
  spawnSpec: PersistedDecisionSpawnPending,
): { readonly ok: true; readonly revisionId: string } | { readonly ok: false; readonly reason: string } {
  const spawnEventId = `p1c-spawn-${syncCanonicalSha256({
    kind: "decision_refuted_proposal",
    decisionId,
    eventId: spawnSpec.eventId,
  }).slice("sha256:".length, "sha256:".length + 16)}`;
  const claimKey = `error:decision:${decisionId}`;
  const receiptList = spawnSpec.receiptIds.join(",");

  // DL-6 & C05: NEVER copy chosenOption, alternativesBrief, assumption, or evidenceBasis.
  const propRes = proposeEntry({
    workspace: binding.workspace,
    workspaceObservation: binding.workspaceObservation,
    eventId: spawnEventId,
    claimKey,
    entryKind: "worked_error",
    summary: `Refuted decision ${decisionId} (receipts: ${receiptList})`,
    conditions: `Refuted by execution receipt for ${decisionId}.`,
    detail: `Source decision: ${decisionId}\nReceipts: ${receiptList}`,
    workedError: {
      wrongJudgment: `Assumption linked to ${decisionId} was refuted by execution receipt.`,
      rootCause: `Execution receipt (${receiptList}) contradicted ${decisionId}.`,
      checkCriterion: `Verify with a fresh execution receipt before reusing ${decisionId}.`,
      counterexample: `receipts=${receiptList}`,
    },
  });

  if (propRes.accepted && propRes.revisionId) {
    return { ok: true, revisionId: propRes.revisionId };
  }

  // Crash-recovery: if SQLite already settled this exact spawnEventId before a prior crash, recover it.
  if (propRes.reason.startsWith("ingest_duplicate")) {
    const handle = openWorkspaceKernel(binding.workspace, {
      principal: binding.authenticatedPrincipal,
      observation: binding.workspaceObservation,
      requireExistingGrant: true,
    });
    try {
      const existing = findLatestActiveRevisionForClaim(handle.repo, handle.coords, claimKey);
      if (existing && existing.provenance.sourceRef === `proposal-event://${spawnEventId}`) {
        return { ok: true, revisionId: existing.revisionId };
      }
    } finally {
      handle.close();
    }
  }

  return { ok: false, reason: `spawn_error_failed:${propRes.reason}` };
}

export function spawnUserDecidedWorkedErrorForDecision(
  decisionId: string,
  spawnSpec: PersistedDecisionSpawnPending,
  confirmWorkedError: ConfirmWorkedErrorDelegate,
  lockOptions?: SidecarLockOptions,
): { readonly ok: true; readonly revisionId: string } | { readonly ok: false; readonly reason: string } {
  const spawnEventId = `p1c-spawn-u-${syncCanonicalSha256({
    kind: "decision_refuted_user_review",
    decisionId,
    eventId: spawnSpec.eventId,
  }).slice("sha256:".length, "sha256:".length + 16)}`;
  const claimKey = `error:decision:${decisionId}`;
  const failedNote =
    typeof spawnSpec.failedAssumption === "string" && spawnSpec.failedAssumption.trim().length > 0
      ? spawnSpec.failedAssumption.trim()
      : null;

  // DL-6 & C05: NEVER copy decision ledger free text; only decisionId and current-turn failedAssumption.
  const res = confirmWorkedError({
    eventId: spawnEventId,
    claimKey,
    summary: failedNote
      ? `Refuted decision ${decisionId}: ${failedNote}`
      : `Refuted decision ${decisionId} by user review.`,
    conditions: `Confirmed by explicit user review of ${decisionId}.`,
    detail: failedNote
      ? `Source decision: ${decisionId}\nFailed assumption: ${failedNote}`
      : `Source decision: ${decisionId}\nOutcome source: user_review`,
    workedError: {
      wrongJudgment: failedNote ?? `Assumption linked to ${decisionId} was refuted by user review.`,
      rootCause: failedNote
        ? `User review refuted ${decisionId}: ${failedNote}`
        : `User review refuted ${decisionId}.`,
      checkCriterion: `Confirm validity before reusing ${decisionId}.`,
      counterexample: failedNote ?? `user_review:${decisionId}`,
    },
    lockOptions,
  });

  if (res.accepted && res.revisionId) {
    return { ok: true, revisionId: res.revisionId };
  }
  return { ok: false, reason: `spawn_error_failed:${res.reason}` };
}

export function finalizeDecisionSpawnInSidecar(input: {
  readonly workspace: string;
  readonly decisionId: string;
  readonly evKey: string;
  readonly requestDigest: string;
  readonly spawnedErrorRevisionId: string;
  readonly reason: string;
  readonly lockOptions?: SidecarLockOptions;
}): DecisionOutcomeResult {
  const out: DecisionOutcomeResult = {
    accepted: true,
    reason: input.reason,
    decisionId: input.decisionId,
    outcome: "refuted",
    spawnedErrorRevisionId: input.spawnedErrorRevisionId,
  };
  return mutateM2SidecarLocked<DecisionOutcomeResult>(
    input.workspace,
    (current) => {
      const existing = current.decisionLedger?.[input.decisionId];
      if (!existing) {
        return { nextState: null, result: failDecisionOutcome("decision_not_found") };
      }
      const updatedEntry: PersistedDecisionEntry = {
        ...existing,
        spawnedErrorRevisionId: input.spawnedErrorRevisionId,
        spawnPending: null,
      };
      return {
        nextState: {
          ...current,
          decisionLedger: {
            ...(current.decisionLedger ?? {}),
            [input.decisionId]: updatedEntry,
          },
          phase1cEvents: {
            ...(current.phase1cEvents ?? {}),
            [input.evKey]: { digest: input.requestDigest, result: out },
          },
        },
        result: out,
      };
    },
    input.lockOptions,
  );
}
