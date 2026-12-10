export type VerificationOutcomeKind = "witnessed" | "inconclusive" | "failed" | "unknown";

export type VerificationJobStatus =
  | "running"
  | "completed"
  | "stale"
  | "cancelled"
  | "revoked";

export interface VerificationJobRecord {
  readonly key: string;
  readonly job: string;
  readonly question: string;
  readonly revision: string;
  status: VerificationJobStatus;
  outcome: VerificationOutcomeKind | null;
  staleOutcomeRecordedOnOriginalRevision: VerificationOutcomeKind | null;
  readonly conflictingCallbacks: {
    readonly result: VerificationOutcomeKind;
    readonly currentRevision: string;
  }[];
  testedRange?: string | null;
  testedCount?: number | null;
}

export interface SubmitProbeInput {
  readonly question: string;
  readonly revision: string;
  readonly job: string;
  readonly grantActive?: boolean;
}

export interface ProbeCallbackInput {
  readonly job: string;
  readonly question: string;
  readonly revision: string;
  readonly result: VerificationOutcomeKind;
  readonly currentRevision: string;
  readonly grantActive?: boolean;
  readonly testedRange?: string | null;
  readonly testedCount?: number | null;
}

/**
 * 3A Bounded Verifier (V01, V02, V03, A03, N07):
 * - Enforces explicit preauthorized job budget and deduplicates by (question, revision, job);
 * - Supports explicit cancellation and live grant revocation;
 * - Rejects late callbacks when `currentRevision !== job.revision` (keeps stale evidence isolated
 *   from current revision so `acceptedCurrentResult` stays `null`)!
 */
export class BoundedVerifier {
  private remainingBudget: number;
  private readonly jobs = new Map<string, VerificationJobRecord>();
  private readonly startedJobs: string[] = [];

  constructor(options: { readonly budget: number }) {
    this.remainingBudget = Math.max(0, Math.floor(options.budget));
  }

  private jobKey(question: string, revision: string, job: string): string {
    return `${question}\u0000${revision}\u0000${job}`;
  }

  getRemainingBudget(): number {
    return this.remainingBudget;
  }

  getStartedJobs(): readonly string[] {
    return [...this.startedJobs];
  }

  submit(input: SubmitProbeInput): {
    readonly status: "started" | "deduplicated" | "budget_exhausted" | "denied";
    readonly remaining: number;
  } {
    if (input.grantActive === false) {
      return { status: "denied", remaining: this.remainingBudget };
    }
    const key = this.jobKey(input.question, input.revision, input.job);
    if (this.jobs.has(key)) {
      return { status: "deduplicated", remaining: this.remainingBudget };
    }
    if (this.remainingBudget <= 0) {
      return { status: "budget_exhausted", remaining: 0 };
    }
    this.remainingBudget -= 1;
    this.jobs.set(key, {
      key,
      job: input.job,
      question: input.question,
      revision: input.revision,
      status: "running",
      outcome: null,
      staleOutcomeRecordedOnOriginalRevision: null,
      conflictingCallbacks: [],
      testedRange: null,
      testedCount: null,
    });
    this.startedJobs.push(input.job);
    return { status: "started", remaining: this.remainingBudget };
  }

  cancel(input: { readonly question: string; readonly revision: string; readonly job: string }): boolean {
    const rec = this.jobs.get(this.jobKey(input.question, input.revision, input.job));
    if (!rec || rec.status !== "running") return false;
    rec.status = "cancelled";
    return true;
  }

  receiveCallback(input: ProbeCallbackInput): {
    readonly status:
      | "accepted"
      | "already_completed"
      | "conflict"
      | "stale"
      | "cancelled"
      | "revoked"
      | "unknown_job";
    readonly acceptedCurrentResult: VerificationOutcomeKind | null;
    readonly conflictRecorded?: boolean;
  } {
    const rec = this.jobs.get(this.jobKey(input.question, input.revision, input.job));
    if (!rec) {
      return { status: "unknown_job", acceptedCurrentResult: null };
    }
    if (input.grantActive === false) {
      if (rec.status === "running") {
        rec.status = "revoked";
        rec.outcome = null;
      }
      return { status: "revoked", acceptedCurrentResult: null };
    }
    if (rec.status === "cancelled") {
      return { status: "cancelled", acceptedCurrentResult: null };
    }
    if (rec.status === "revoked") {
      return { status: "revoked", acceptedCurrentResult: null };
    }
    // Terminal completed state is strictly idempotent: a duplicate identical callback returns
    // the accepted result, while a conflicting callback NEVER overturns the completed outcome
    // and is recorded separately for review!
    if (rec.status === "completed") {
      if (input.currentRevision !== rec.revision) {
        rec.staleOutcomeRecordedOnOriginalRevision = input.result;
        return { status: "stale", acceptedCurrentResult: null };
      }
      if (input.result === rec.outcome) {
        return { status: "already_completed", acceptedCurrentResult: rec.outcome };
      }
      rec.conflictingCallbacks.push({
        result: input.result,
        currentRevision: input.currentRevision,
      });
      return {
        status: "conflict",
        acceptedCurrentResult: rec.outcome,
        conflictRecorded: true,
      };
    }
    if (rec.status === "stale") {
      return { status: "stale", acceptedCurrentResult: null };
    }
    if (input.currentRevision !== rec.revision) {
      rec.status = "stale";
      rec.staleOutcomeRecordedOnOriginalRevision = input.result;
      return { status: "stale", acceptedCurrentResult: null };
    }
    rec.status = "completed";
    rec.outcome = input.result;
    rec.testedRange = input.testedRange ?? null;
    rec.testedCount = input.testedCount ?? null;
    return { status: "accepted", acceptedCurrentResult: input.result };
  }

  getJob(question: string, revision: string, job: string): VerificationJobRecord | null {
    const rec = this.jobs.get(this.jobKey(question, revision, job));
    return rec ? structuredClone(rec) : null;
  }
}

/**
 * V02 Trade-off vs Bounded Counterexample Classification:
 * Keeps user value choices distinct from testable factual subquestions, scopes negative
 * counterexample searches strictly to the ACTUAL searched range/count, and refuses to claim
 * "no counterexample in range" when no real range or sample count was searched!
 */
export function classifyInvestigationQuestion(input: {
  readonly kind: "value_tradeoff" | "counterexample_search";
  readonly question: string;
  readonly searchedRange?: string | null;
  readonly testedCount?: number | null;
  readonly counterexamplesFound?: number;
}): {
  readonly classification:
    | "user_value_tradeoff"
    | "counterexample_witnessed"
    | "no_counterexample_in_range"
    | "untested_or_unknown_range";
  readonly universalProofClaimed: false;
  readonly searchedRange: string | null;
  readonly testedCount: number | null;
  readonly summary: string;
} {
  if (input.kind === "value_tradeoff") {
    return {
      classification: "user_value_tradeoff",
      universalProofClaimed: false,
      searchedRange: null,
      testedCount: null,
      summary: `Value trade-off retained for human choice: ${input.question}`,
    };
  }
  const normalizedRange =
    typeof input.searchedRange === "string" && input.searchedRange.trim().length > 0
      ? input.searchedRange.trim()
      : null;
  const testedCount =
    typeof input.testedCount === "number" && Number.isFinite(input.testedCount) && input.testedCount >= 0
      ? Math.floor(input.testedCount)
      : null;
  const found = input.counterexamplesFound ?? 0;

  if (found > 0) {
    return {
      classification: "counterexample_witnessed",
      universalProofClaimed: false,
      searchedRange: normalizedRange,
      testedCount,
      summary: `Found ${found} counterexample(s) within ${normalizedRange ?? "observed sample"}${testedCount !== null ? ` (n=${testedCount})` : ""}.`,
    };
  }

  // Without an explicit non-empty searched range or positive tested sample count, NEVER claim no counterexample in range!
  const hasRealSampleEvidence =
    normalizedRange !== null && (testedCount === null || testedCount > 0) ||
    (testedCount !== null && testedCount > 0);

  if (!hasRealSampleEvidence) {
    return {
      classification: "untested_or_unknown_range",
      universalProofClaimed: false,
      searchedRange: normalizedRange,
      testedCount,
      summary: "No verified sample range or positive test count recorded; negative counterexample claim withheld.",
    };
  }

  return {
    classification: "no_counterexample_in_range",
    universalProofClaimed: false,
    searchedRange: normalizedRange,
    testedCount,
    summary: `No counterexample found within searched range (${normalizedRange ?? `${testedCount} samples`}${normalizedRange && testedCount !== null ? `, n=${testedCount}` : ""}); not a universal proof.`,
  };
}
