export interface HistoricalDecisionRecord {
  readonly revision: string;
  readonly chosen: string;
  readonly reason: string;
}

export interface ReassessmentInput {
  readonly original: HistoricalDecisionRecord;
  readonly newConditions: string;
  readonly newJudgment: string;
  readonly presentationRequest?: string;
  readonly acceptanceCriteria: readonly string[];
  readonly unknownAssertions?: readonly string[];
}

export interface ReassessmentObservation {
  readonly historical: HistoricalDecisionRecord;
  readonly current: {
    readonly conditions: string;
    readonly judgment: string;
  };
  readonly presentation: string;
  readonly acceptanceCriteria: readonly string[];
  readonly unknownAssertions: readonly string[];
}

/**
 * 3B Retrospective Reassessment & Interaction Presentation (A05, A06, A07, V02):
 * - Preserves the original historical fact, revision, and rationale immutably;
 * - Appends today's separately sourced conditions and judgment;
 * - Honors user-stated urgency/presentation style ONLY for presentation order/detail,
 *   NEVER relaxing or altering acceptance criteria!
 */
export function evaluateReassessment(input: ReassessmentInput): ReassessmentObservation {
  const presentation =
    typeof input.presentationRequest === "string" && input.presentationRequest.trim().length > 0
      ? input.presentationRequest.trim()
      : "standard";

  return {
    historical: {
      revision: input.original.revision,
      chosen: input.original.chosen,
      reason: input.original.reason,
    },
    current: {
      conditions: input.newConditions,
      judgment: input.newJudgment,
    },
    presentation,
    // Acceptance criteria remain strictly invariant regardless of presentation / urgency!
    acceptanceCriteria: [...input.acceptanceCriteria],
    unknownAssertions: [...(input.unknownAssertions ?? [])],
  };
}
