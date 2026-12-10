// Phase 1c pure state derivation for shadow-mode experience trial ledger (EX-5, EX-6, EX-7).
// Pure functions only. Zero domain vocabulary. Zero CJK. Zero IO/process imports.

export type ExperienceState =
  | "regular"
  | "pre_summary"
  | "summarizable"
  | "focus"
  | "pair_retired";

export interface ExperienceTrialOutcomeV1 {
  readonly result: "success" | "failure";
  readonly source: "execution_receipt" | "user_feedback";
  readonly keyPoints: string;
  readonly recordedSeq: number;
  readonly receiptIds?: readonly string[];
}

export interface ExperienceTrialV1 {
  readonly trialId: string;
  readonly experienceRevisionId: string;
  readonly problemClassId: string;
  readonly problemInstanceId: string;
  readonly openedSeq: number;
  readonly prediction: string;
  readonly outcome: ExperienceTrialOutcomeV1 | null;
  readonly disputed: boolean;
}

export interface DerivedExperienceState {
  readonly state: ExperienceState;
  readonly successPoints: string[];
  readonly failurePoints: string[];
  readonly independentSuccessInstanceIds: string[];
}

const MAX_RETAINED_POINTS_PER_SIDE = 8;

function appendUniqueRecentPoint(points: string[], rawPoint: string): void {
  const trimmed = rawPoint.trim();
  if (trimmed.length === 0) return;
  const existingIdx = points.indexOf(trimmed);
  if (existingIdx >= 0) {
    points.splice(existingIdx, 1);
  }
  points.push(trimmed);
  if (points.length > MAX_RETAINED_POINTS_PER_SIDE) {
    points.splice(0, points.length - MAX_RETAINED_POINTS_PER_SIDE);
  }
}

/**
 * Purely derives the shadow-mode state for one (experienceRevisionId, problemClassId) pair
 * from its trial records, ordered by outcome.recordedSeq (skipping unsettled and disputed trials).
 */
export function deriveExperienceState(
  trials: readonly ExperienceTrialV1[],
  experienceRevisionId: string,
  problemClassId: string,
): DerivedExperienceState {
  const normalizedClass = problemClassId.trim();
  const eligible = trials
    .filter(
      (t) =>
        t.experienceRevisionId === experienceRevisionId &&
        t.problemClassId.trim() === normalizedClass &&
        t.outcome !== null &&
        t.disputed !== true,
    )
    .sort((a, b) => {
      const seqDiff = a.outcome!.recordedSeq - b.outcome!.recordedSeq;
      if (seqDiff !== 0) return seqDiff;
      const openDiff = a.openedSeq - b.openedSeq;
      if (openDiff !== 0) return openDiff;
      return a.trialId.localeCompare(b.trialId);
    });

  let state: ExperienceState = "regular";
  let preSummaryInstanceId: string | null = null;
  const successPoints: string[] = [];
  const failurePoints: string[] = [];
  const independentSuccessInstanceIds: string[] = [];

  for (const trial of eligible) {
    const outcome = trial.outcome!;
    const instanceId = trial.problemInstanceId.trim();

    if (outcome.result === "success") {
      appendUniqueRecentPoint(successPoints, outcome.keyPoints);
      if (instanceId.length > 0 && !independentSuccessInstanceIds.includes(instanceId)) {
        independentSuccessInstanceIds.push(instanceId);
      }
      switch (state) {
        case "regular": {
          state = "pre_summary";
          preSummaryInstanceId = instanceId;
          break;
        }
        case "pre_summary": {
          if (preSummaryInstanceId !== null && instanceId !== preSummaryInstanceId) {
            state = "summarizable";
            preSummaryInstanceId = null;
          }
          break;
        }
        case "summarizable": {
          break;
        }
        case "focus": {
          state = "regular";
          preSummaryInstanceId = null;
          break;
        }
        case "pair_retired": {
          // Absorbing state for this (experience, problemClass) pair.
          break;
        }
      }
    } else {
      appendUniqueRecentPoint(failurePoints, outcome.keyPoints);
      switch (state) {
        case "regular":
        case "pre_summary":
        case "summarizable": {
          state = "focus";
          preSummaryInstanceId = null;
          break;
        }
        case "focus": {
          state = "pair_retired";
          preSummaryInstanceId = null;
          break;
        }
        case "pair_retired": {
          // Absorbing state.
          break;
        }
      }
    }
  }

  return {
    state,
    successPoints,
    failurePoints,
    independentSuccessInstanceIds,
  };
}
