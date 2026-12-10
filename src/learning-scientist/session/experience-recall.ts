// Phase 1d (narrow) read-only experience recall projection (Spec §2 RC-1..RC-6, §3 I-1..I-2).
// Conservative only: marks and demotes focus / pair_retired optional notes; never promotes or writes.
// Zero regex literals; code-unit ordering only.

import { parseMemoryEntryMeta } from "../core/entry-taxonomy.ts";
import { deriveExperienceState, type ExperienceTrialV1 } from "../core/experience-trials.ts";
import type { SqliteScientistRepository } from "../store/sqlite-repository.ts";
import type { StructuredPacketEntry } from "./sidecar.ts";
import type { PersistedM2SidecarState } from "./types.ts";

export type ExperienceCautionRank = 0 | 1 | 2;

export interface ExperienceCaution {
  readonly revisionId: string;
  readonly focusClasses: readonly string[];
  readonly retiredClasses: readonly string[];
  readonly rank: 1 | 2;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function normalizeProblemClasses(rawClasses: readonly string[]): string[] {
  const seen = new Set<string>();
  for (const raw of rawClasses) {
    if (typeof raw !== "string") continue;
    const trimmed = raw.trim();
    if (trimmed.length === 0) continue;
    seen.add(trimmed);
  }
  return Array.from(seen).sort(compareCodeUnit);
}

function isEligibleExperienceRevision(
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
    lc.retentionState === "revoked" ||
    !repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, nowMs, {
      projectNamespace,
    })
  ) {
    return false;
  }
  const parsedMeta = parseMemoryEntryMeta(rev.effectiveContent.detail);
  return (
    parsedMeta.kind === "valid" &&
    (parsedMeta.meta.entryKind === "worked_error" ||
      parsedMeta.meta.entryKind === "principle_with_boundary")
  );
}

export function listExperienceCautionsFromSidecar(
  sidecar: PersistedM2SidecarState,
  repo: SqliteScientistRepository,
  projectNamespace: string,
  deliveredRevisionIds: readonly string[],
  nowMs: number,
): ExperienceCaution[] {
  if (deliveredRevisionIds.length === 0 || !sidecar.experienceTrials) {
    return [];
  }

  const deliveredSet = new Set<string>();
  for (const revId of deliveredRevisionIds) {
    if (typeof revId === "string" && revId.length > 0) {
      deliveredSet.add(revId);
    }
  }
  if (deliveredSet.size === 0) {
    return [];
  }

  const trialsByRevId = new Map<string, ExperienceTrialV1[]>();
  const classesByRevId = new Map<string, Set<string>>();
  for (const trial of Object.values(sidecar.experienceTrials)) {
    if (
      trial.projectNamespace !== projectNamespace ||
      !deliveredSet.has(trial.experienceRevisionId)
    ) {
      continue;
    }
    const normalizedClass =
      typeof trial.problemClassId === "string" ? trial.problemClassId.trim() : "";
    if (normalizedClass.length === 0) {
      continue;
    }
    let revTrials = trialsByRevId.get(trial.experienceRevisionId);
    if (!revTrials) {
      revTrials = [];
      trialsByRevId.set(trial.experienceRevisionId, revTrials);
    }
    revTrials.push(trial);

    let revClasses = classesByRevId.get(trial.experienceRevisionId);
    if (!revClasses) {
      revClasses = new Set<string>();
      classesByRevId.set(trial.experienceRevisionId, revClasses);
    }
    revClasses.add(normalizedClass);
  }

  const cautions: ExperienceCaution[] = [];
  const candidateRevIds = Array.from(trialsByRevId.keys()).sort(compareCodeUnit);
  for (const revisionId of candidateRevIds) {
    if (!isEligibleExperienceRevision(repo, projectNamespace, revisionId, nowMs)) {
      continue;
    }
    const revTrials = trialsByRevId.get(revisionId)!;
    const sortedClasses = Array.from(classesByRevId.get(revisionId)!).sort(compareCodeUnit);
    const focusClasses: string[] = [];
    const retiredClasses: string[] = [];

    for (const problemClassId of sortedClasses) {
      const derived = deriveExperienceState(revTrials, revisionId, problemClassId);
      if (derived.state === "focus") {
        focusClasses.push(problemClassId);
      } else if (derived.state === "pair_retired") {
        retiredClasses.push(problemClassId);
      }
    }

    if (focusClasses.length === 0 && retiredClasses.length === 0) {
      continue;
    }

    cautions.push({
      revisionId,
      focusClasses,
      retiredClasses,
      rank: retiredClasses.length > 0 ? 2 : 1,
    });
  }

  return cautions;
}

export function renderExperienceStateLines(cautions: readonly ExperienceCaution[]): string[] {
  if (cautions.length === 0) {
    return [];
  }
  const ordered = [...cautions].sort((a, b) => compareCodeUnit(a.revisionId, b.revisionId));
  const lines: string[] = [];
  for (const caution of ordered) {
    const focus = normalizeProblemClasses(caution.focusClasses);
    const retired = normalizeProblemClasses(caution.retiredClasses);
    if (focus.length > 0) {
      lines.push(
        `experience-state rev=${caution.revisionId} state=focus classes=${focus.map(encodeURIComponent).join(",")}`,
      );
    }
    if (retired.length > 0) {
      lines.push(
        `experience-state rev=${caution.revisionId} state=retired classes=${retired.map(encodeURIComponent).join(",")}`,
      );
    }
  }
  return lines;
}

export function demoteCautionedOptionalNotes(
  entries: readonly StructuredPacketEntry[],
  rankByRevisionId: ReadonlyMap<string, ExperienceCautionRank>,
): StructuredPacketEntry[] {
  if (entries.length === 0 || rankByRevisionId.size === 0) {
    return [...entries];
  }

  const optionalIndices: number[] = [];
  const rank0: StructuredPacketEntry[] = [];
  const rank1: StructuredPacketEntry[] = [];
  const rank2: StructuredPacketEntry[] = [];
  let hasDemoted = false;

  for (let i = 0; i < entries.length; i += 1) {
    const entry = entries[i]!;
    if (entry.meta.kind !== "note" || entry.meta.mandatory) {
      continue;
    }
    optionalIndices.push(i);
    const rank = rankByRevisionId.get(entry.meta.revisionId) ?? 0;
    if (rank === 2) {
      rank2.push(entry);
      hasDemoted = true;
    } else if (rank === 1) {
      rank1.push(entry);
      hasDemoted = true;
    } else {
      rank0.push(entry);
    }
  }

  if (!hasDemoted || optionalIndices.length <= 1) {
    return [...entries];
  }

  const reorderedOptional = [...rank0, ...rank1, ...rank2];
  const result = [...entries];
  for (let i = 0; i < optionalIndices.length; i += 1) {
    result[optionalIndices[i]!] = reorderedOptional[i]!;
  }
  return result;
}
