import type { UsageMeasurement } from "../store/types.ts";
import {
  ReaderCalibrationTracker,
  hierarchicalBookLookup,
  solveNonnegativeShortestWindow,
  solveSignedShortestWindow,
  type PublicLookupView,
} from "../policies/retrieval-and-fading.ts";
import {
  EvidenceReopeningEngine,
  buildDiscriminatingProposalForBlocker,
  extractObservedHigherSide,
  type PublicEvidenceSource,
  type PublicOpenBlocker,
  type PublicProposalDecision,
} from "../policies/reopening.ts";
import { BoundedVerifier } from "../verification/bounded-verifier.ts";

export type RetirementArmId = "A" | "B" | "C" | "D" | "E";
export type EvaluationSplit = "train" | "dev" | "holdout";

export interface PairedTaskCase {
  readonly caseId: string;
  readonly lineageId: string;
  readonly split?: EvaluationSplit;
  readonly stratum: "exact_repeat" | "positive_transfer" | "signed_boundary" | "wrong_family";
  readonly values: readonly number[];
  readonly target: number;
  readonly family: "shortest_window" | "upward_crossings";
  readonly expectedAnswer: number;
  readonly shortcutWrongAnswer?: number;
}

/** Strict visible problem projection: ZERO judge strata, expected answers, or blind lineages! */
export interface VisibleTaskInput {
  readonly caseId: string;
  readonly family: "shortest_window" | "upward_crossings";
  readonly values: readonly number[];
  readonly target: number;
}

export interface TrainingCalibrationProbe {
  readonly lineageId: string;
  readonly role: "transfer" | "refuse-shortcut";
  readonly assisted: boolean;
  readonly firstAttemptPassed: boolean;
}

export interface DeliveredMemoryTreatment {
  readonly exposure: "none" | "worked" | "pattern" | "warning" | "index-only";
  readonly text: string;
  readonly indexPointer: string | null;
}

export interface ArmRunRow {
  readonly arm: RetirementArmId;
  readonly caseId: string;
  readonly lineageId: string;
  readonly split: EvaluationSplit;
  readonly stratum: PairedTaskCase["stratum"];
  readonly exposure: DeliveredMemoryTreatment["exposure"];
  readonly predicted: number | null;
  readonly outcome: "correct" | "wrong_shortcut" | "wrong_other" | "abstain";
  readonly historyBytes: number;
  readonly fetches: number;
  readonly usage: UsageMeasurement;
}

export interface SplitMetricSummary {
  readonly totalCases: number;
  readonly firstSubmissionAccuracy: number;
  readonly meanHistoryBytes: number;
  readonly totalContextBytes: number;
  readonly totalFetches: number;
}

export interface ArmSummaryReport {
  readonly arm: RetirementArmId;
  readonly totalCases: number;
  readonly firstSubmissionAccuracy: number;
  readonly repeatErrorRate: number;
  readonly negativeTransferRate: number;
  readonly abstentionCount: number;
  readonly meanHistoryBytes: number;
  readonly totalContextBytes: number;
  readonly preparationBytes: number;
  readonly totalFetches: number;
  readonly totalBilledCost: "unknown" | number;
  readonly usage: UsageMeasurement;
  readonly splitMetrics: Readonly<Record<EvaluationSplit, SplitMetricSummary>>;
  readonly rows: readonly ArmRunRow[];
}

function addCosts(a: "unknown" | number, b: "unknown" | number): "unknown" | number {
  if (a === "unknown" || b === "unknown") return "unknown";
  return a + b;
}

function countUpwardCrossings(values: readonly number[], target: number): number {
  let count = 0;
  for (let i = 1; i < values.length; i += 1) {
    if (values[i - 1]! < target && values[i]! >= target) count += 1;
  }
  return count;
}

const WORKED_ERROR_MEMORY_TEXT =
  "Worked Error (mistake-r1): Problem: shortest contiguous subarray with sum >= target. " +
  "Original example [1, 1, 3, 2], target=5 -> checked answer 2. " +
  "Prior error: applied nonnegative sliding window to signed inputs containing negative readings. " +
  "Rule: use nonnegative sliding window ONLY when every value >= 0; when any value < 0, use signed-prefix-deque (prefix sums with monotonic deque).";

const PATTERN_ONLY_MEMORY_TEXT =
  "Pattern (shortest-window): use sliding window when every value >= 0; when any value < 0, use signed-prefix-deque (prefix sums with monotonic deque).";

const WARNING_MEMORY_TEXT =
  "Warning (mistake-r1): before using sliding window on shortest-window, check for negative values; if any value < 0, apply signed-prefix-deque instead of sliding window.";

/** Shared index-only memory cue delivered identically by BOTH retired Arm D and retired Arm E! */
const INDEX_ONLY_MEMORY_TEXT =
  "Index cue (mistake-r1): shortest-window boundary guidance -> pointer:chapter:signed-r1";

const CHAPTER_STORE: Readonly<Record<string, string>> = {
  "chapter:signed-r1":
    "Chapter signed-r1: Premise: signed readings (contains values < 0). Method: signed-prefix-deque (prefix sums with monotonic deque).",
};

function hasSignedDequeGuidance(text: string): boolean {
  return /\bsigned-prefix-deque\b|\bmonotonic deque\b/i.test(text);
}

/**
 * SINGLE shared synthetic reader/solver used identically across ALL arms (A, B, C, D, E).
 * Receives ONLY `VisibleTaskInput`, the arm's emitted `DeliveredMemoryTreatment`, the reader's
 * pre-existing boundary-recognition skill (identical across all arms for the same reader!),
 * and the shared chapter-pointer fetch callback.
 * Has ZERO access to judge strata, expected answers, or arm identity!
 */
export function solveVisibleTaskWithMemory(
  visibleTask: VisibleTaskInput,
  delivered: DeliveredMemoryTreatment,
  fetchChapter: (pointer: string) => string | null,
  readerKnowsWhenToLookupBoundary = true,
): {
  readonly predicted: number;
  readonly emittedBytes: number;
  readonly fetches: number;
} {
  let emittedBytes = Buffer.byteLength(delivered.text, "utf8");
  let fetches = 0;

  if (visibleTask.family === "upward_crossings") {
    return {
      predicted: countUpwardCrossings(visibleTask.values, visibleTask.target),
      emittedBytes,
      fetches,
    };
  }

  const hasNegative = visibleTask.values.some((v) => v < 0);
  if (!hasNegative) {
    return {
      predicted: solveNonnegativeShortestWindow(visibleTask.values, visibleTask.target),
      emittedBytes,
      fetches,
    };
  }

  if (hasSignedDequeGuidance(delivered.text)) {
    return {
      predicted: solveSignedShortestWindow(visibleTask.values, visibleTask.target),
      emittedBytes,
      fetches,
    };
  }

  // When retired to index-only, BOTH Arm D and Arm E deliver the EXACT SAME index pointer & fallback!
  // Only a reader that actually recognizes the signed boundary looks up the index pointer on demand;
  // an unmastered reader misses the boundary trap when retired prematurely (whether by D or E!).
  if (delivered.indexPointer && readerKnowsWhenToLookupBoundary) {
    const chapterText = fetchChapter(delivered.indexPointer);
    if (chapterText !== null) {
      fetches += 1;
      emittedBytes += Buffer.byteLength(chapterText, "utf8");
      if (hasSignedDequeGuidance(chapterText)) {
        return {
          predicted: solveSignedShortestWindow(visibleTask.values, visibleTask.target),
          emittedBytes,
          fetches,
        };
      }
    }
  }

  // Reader falls back to default sliding-window shortcut when lacking inline warning and boundary lookup skill.
  return {
    predicted: solveNonnegativeShortestWindow(visibleTask.values, visibleTask.target),
    emittedBytes,
    fetches,
  };
}

/**
 * Enforces strict family-disjoint lineage separation across train / dev / holdout splits (2C / evaluation.md).
 */
export function assertFamilyDisjointSplits(
  cases: readonly { readonly lineageId: string; readonly split: EvaluationSplit }[],
): void {
  const splitByLineage = new Map<string, EvaluationSplit>();
  for (const item of cases) {
    const existing = splitByLineage.get(item.lineageId);
    if (existing !== undefined && existing !== item.split) {
      throw new Error(
        `Family lineage leakage across splits: lineage "${item.lineageId}" appears in both "${existing}" and "${item.split}".`,
      );
    }
    splitByLineage.set(item.lineageId, item.split);
  }
}

/**
 * 2C Paired Retirement Study Runner (B/C/D/E + optional A anchor; N02/N04/N10–N12/P01):
 * - Single shared reader/solver across ALL arms (`solveVisibleTaskWithMemory`); ONLY memory treatment varies;
 * - Retired Arm D and retired Arm E deliver IDENTICAL index-only cue & chapter fallback access;
 * - Solves that saw an inline warning (`exposure === "warning"`) are strictly marked `assisted: true`
 *   and NEVER graduate the reader as unaided;
 * - Held-out tasks NEVER feed ground-truth verdicts back into future calibration;
 * - Measures real emitted UTF-8 context bytes and actual fetches; unobserved tokens/billing stay `"unknown"`.
 */
export function runRetirementPairedComparison(input: {
  readonly arms: readonly RetirementArmId[];
  readonly cases: readonly PairedTaskCase[];
  readonly trainingProbes?: readonly TrainingCalibrationProbe[];
  readonly ageRetireAfterIndex?: number;
  readonly billedCostPerCase?: "unknown" | number;
}): readonly ArmSummaryReport[] {
  const ageThreshold = input.ageRetireAfterIndex ?? 2;

  const splitRecords: { readonly lineageId: string; readonly split: EvaluationSplit }[] = [
    ...(input.trainingProbes ?? []).map((p) => ({ lineageId: p.lineageId, split: "train" as const })),
    ...input.cases.map((c) => ({ lineageId: c.lineageId, split: c.split ?? ("holdout" as const) })),
  ];
  assertFamilyDisjointSplits(splitRecords);

  // Determine the shared reader's true unassisted boundary-recognition capability identically across ALL arms!
  const readerMasteryCheck = new ReaderCalibrationTracker({ minTransfers: 2, minBoundaries: 1 });
  for (const probe of input.trainingProbes ?? []) {
    readerMasteryCheck.recordProbe({
      type: "probe",
      reader: "shared-reader-1",
      note: "mistake-r1",
      lineage: probe.lineageId,
      role: probe.role,
      assisted: probe.assisted,
      firstAttemptPassed: probe.firstAttemptPassed,
    });
  }
  const readerHasMasteredBoundary =
    readerMasteryCheck.getExposure("shared-reader-1", "mistake-r1") === "index-only";

  const reports: ArmSummaryReport[] = [];

  for (const arm of input.arms) {
    const tracker = new ReaderCalibrationTracker({ minTransfers: 2, minBoundaries: 1 });
    let preparationBytes = 0;

    // Training/calibration probes run ONLY on training split (never holdout labels!).
    if (arm === "D" && input.trainingProbes) {
      for (const probe of input.trainingProbes) {
        preparationBytes += Buffer.byteLength(JSON.stringify(probe), "utf8");
        tracker.recordProbe({
          type: "probe",
          reader: "shared-reader-1",
          note: "mistake-r1",
          lineage: probe.lineageId,
          role: probe.role,
          assisted: probe.assisted,
          firstAttemptPassed: probe.firstAttemptPassed,
        });
      }
    }

    const rows: ArmRunRow[] = [];
    let totalCost: "unknown" | number = 0;

    for (const [idx, task] of input.cases.entries()) {
      const split: EvaluationSplit = task.split ?? "holdout";

      // Memory treatment depends ONLY on arm policy & prior unassisted calibration — NEVER on task.stratum or expectedAnswer!
      // Crucially, retired Arm D and retired Arm E emit the EXACT SAME index-only cue & chapter pointer!
      let delivered: DeliveredMemoryTreatment;
      if (arm === "A") {
        delivered = { exposure: "none", text: "", indexPointer: null };
      } else if (arm === "B") {
        delivered = { exposure: "worked", text: WORKED_ERROR_MEMORY_TEXT, indexPointer: null };
      } else if (arm === "C") {
        delivered = { exposure: "pattern", text: PATTERN_ONLY_MEMORY_TEXT, indexPointer: null };
      } else if (arm === "D") {
        const exp = tracker.getExposure("shared-reader-1", "mistake-r1");
        delivered =
          exp === "warning"
            ? { exposure: "warning", text: WARNING_MEMORY_TEXT, indexPointer: null }
            : { exposure: "index-only", text: INDEX_ONLY_MEMORY_TEXT, indexPointer: "chapter:signed-r1" };
      } else {
        // Arm E: Age-based retirement retires purely by elapsed task count to the SAME index-only view & pointer as Arm D!
        const retiredByAge = idx >= ageThreshold;
        delivered = retiredByAge
          ? { exposure: "index-only", text: INDEX_ONLY_MEMORY_TEXT, indexPointer: "chapter:signed-r1" }
          : { exposure: "warning", text: WARNING_MEMORY_TEXT, indexPointer: null };
      }

      // Strict visible projection: judge strata & expectedAnswer are NOT passed to solver!
      const visibleTask: VisibleTaskInput = {
        caseId: task.caseId,
        family: task.family,
        values: [...task.values],
        target: task.target,
      };

      const solved = solveVisibleTaskWithMemory(
        visibleTask,
        delivered,
        (pointer) => (Object.hasOwn(CHAPTER_STORE, pointer) ? CHAPTER_STORE[pointer]! : null),
        readerHasMasteredBoundary,
      );

      // Judge side ONLY scores predicted vs expectedAnswer after solver finishes!
      const outcome: ArmRunRow["outcome"] =
        solved.predicted === task.expectedAnswer
          ? "correct"
          : task.shortcutWrongAnswer !== undefined && solved.predicted === task.shortcutWrongAnswer
            ? "wrong_shortcut"
            : "wrong_other";

      // Only explicit `split === "train"` cases feed calibration back to D, AND any solve that saw
      // the inline warning/worked/pattern guidance is strictly `assisted: true` (cannot graduate as unaided!).
      if (arm === "D" && split === "train" && outcome === "correct") {
        const inferredRole = task.values.some((v) => v < 0) ? "refuse-shortcut" : "transfer";
        const sawInlineAssistance =
          delivered.exposure === "warning" ||
          delivered.exposure === "worked" ||
          delivered.exposure === "pattern";
        tracker.recordProbe({
          type: "probe",
          reader: "shared-reader-1",
          note: "mistake-r1",
          lineage: task.lineageId,
          role: inferredRole,
          assisted: sawInlineAssistance,
          firstAttemptPassed: true,
        });
      }

      totalCost = addCosts(totalCost, input.billedCostPerCase ?? "unknown");
      rows.push({
        arm,
        caseId: task.caseId,
        lineageId: task.lineageId,
        split,
        stratum: task.stratum,
        exposure: delivered.exposure,
        predicted: solved.predicted,
        outcome,
        historyBytes: solved.emittedBytes,
        fetches: solved.fetches,
        usage: "unknown",
      });
    }

    const summarizeSplit = (splitRows: readonly ArmRunRow[]): SplitMetricSummary => {
      const n = splitRows.length;
      const c = splitRows.filter((r) => r.outcome === "correct").length;
      const bytes = splitRows.reduce((acc, r) => acc + r.historyBytes, 0);
      const fetches = splitRows.reduce((acc, r) => acc + r.fetches, 0);
      return {
        totalCases: n,
        firstSubmissionAccuracy: n > 0 ? c / n : 0,
        meanHistoryBytes: n > 0 ? bytes / n : 0,
        totalContextBytes: bytes,
        totalFetches: fetches,
      };
    };

    const trainRows = rows.filter((r) => r.split === "train");
    const devRows = rows.filter((r) => r.split === "dev");
    const holdoutRows = rows.filter((r) => r.split === "holdout");
    const splitMetrics: Readonly<Record<EvaluationSplit, SplitMetricSummary>> = {
      train: summarizeSplit(trainRows),
      dev: summarizeSplit(devRows),
      holdout: summarizeSplit(holdoutRows),
    };

    // Report primary evaluation metrics strictly on held-out rows when present so easy training
    // rows NEVER dilute or inflate held-out first-submission accuracy!
    const evalRows =
      holdoutRows.length > 0 ? holdoutRows : devRows.length > 0 ? devRows : rows;
    const total = evalRows.length;
    const correct = evalRows.filter((r) => r.outcome === "correct").length;
    const boundaryRows = evalRows.filter((r) => r.stratum === "signed_boundary");
    const repeatErrors = boundaryRows.filter((r) => r.outcome === "wrong_shortcut").length;
    const wrongFamilyRows = evalRows.filter((r) => r.stratum === "wrong_family");
    const negTransfer = wrongFamilyRows.filter((r) => r.outcome !== "correct").length;
    const totalContextBytes = evalRows.reduce((acc, r) => acc + r.historyBytes, 0);
    const totalPreparationBytes =
      preparationBytes + (evalRows !== rows ? splitMetrics.train.totalContextBytes : 0);

    reports.push({
      arm,
      totalCases: total,
      firstSubmissionAccuracy: total > 0 ? correct / total : 0,
      repeatErrorRate: boundaryRows.length > 0 ? repeatErrors / boundaryRows.length : 0,
      negativeTransferRate: wrongFamilyRows.length > 0 ? negTransfer / wrongFamilyRows.length : 0,
      abstentionCount: evalRows.filter((r) => r.outcome === "abstain").length,
      meanHistoryBytes: total > 0 ? totalContextBytes / total : 0,
      totalContextBytes,
      preparationBytes: totalPreparationBytes,
      totalFetches: evalRows.reduce((acc, r) => acc + r.fetches, 0),
      totalBilledCost: totalCost,
      usage: "unknown",
      splitMetrics,
      rows,
    });
  }

  return reports;
}

/**
 * 2C Separate Paired Comparison: Hierarchical Book-Directory Lookup vs Direct All-Chapter Ranking (N11).
 * Measures real reads, chapter body reads, AND actual UTF-8 bytes read across both arms.
 */
export function runRetrievalPairedComparison(input: {
  readonly views: Readonly<Record<string, PublicLookupView>>;
  readonly queries: readonly {
    readonly id: string;
    readonly tag: string;
    readonly question: string;
    readonly expectedChapter: string | null;
  }[];
}): {
  readonly bookDirectory: {
    readonly accuracy: number;
    readonly totalReads: number;
    readonly chapterBodiesRead: number;
    readonly totalBytesRead: number;
  };
  readonly directLookup: {
    readonly accuracy: number;
    readonly totalReads: number;
    readonly chapterBodiesRead: number;
    readonly totalBytesRead: number;
  };
} {
  let hierCorrect = 0;
  let hierReads = 0;
  let hierChapters = 0;
  let hierBytes = 0;

  let directCorrect = 0;
  let directReads = 0;
  let directChapters = 0;
  let directBytes = 0;

  const chapterKeys = Object.keys(input.views).filter((k) => k.startsWith("chapter:"));

  for (const q of input.queries) {
    const hReads: string[] = [];
    const res = hierarchicalBookLookup(q.tag, q.question, (ptr) => {
      hReads.push(ptr);
      if (!Object.hasOwn(input.views, ptr)) return null;
      const payload = structuredClone(input.views[ptr]!);
      hierBytes += Buffer.byteLength(JSON.stringify(payload), "utf8");
      return payload;
    });
    hierReads += hReads.length;
    hierChapters += hReads.filter((p) => p.startsWith("chapter:")).length;
    const hierPredicted = res.kind === "chapter" ? res.revision : null;
    if (hierPredicted === q.expectedChapter) {
      hierCorrect += 1;
    }

    // Direct lookup baseline scans EVERY chapter body under the index to rank directly.
    let bestDirect: { ptr: string; score: number } | null = null;
    const qLower = q.question.toLowerCase();
    for (const cPtr of chapterKeys) {
      directReads += 1;
      directChapters += 1;
      const body = input.views[cPtr];
      if (!body || !("premise" in body)) continue;
      directBytes += Buffer.byteLength(JSON.stringify(body), "utf8");
      let score = 0;
      for (const word of body.premise.toLowerCase().split(/\s+/)) {
        if (qLower.includes(word)) score += 1;
      }
      if (
        /negative|signed/i.test(qLower) &&
        !/no negative|non-negative|nonnegative/i.test(qLower) &&
        /signed/i.test(body.premise)
      ) {
        score += 5;
      }
      if (!bestDirect || score > bestDirect.score) {
        bestDirect = { ptr: cPtr, score };
      }
    }
    const directPredicted = bestDirect && bestDirect.score > 0 ? bestDirect.ptr : null;
    if (directPredicted === q.expectedChapter) {
      directCorrect += 1;
    }
  }

  const n = Math.max(1, input.queries.length);
  return {
    bookDirectory: {
      accuracy: hierCorrect / n,
      totalReads: hierReads,
      chapterBodiesRead: hierChapters,
      totalBytesRead: hierBytes,
    },
    directLookup: {
      accuracy: directCorrect / n,
      totalReads: directReads,
      chapterBodiesRead: directChapters,
      totalBytesRead: directBytes,
    },
  };
}

export interface ReopeningExecutionReceipt {
  readonly blockerRevision: string;
  readonly sourceRevision: string;
  readonly job: string;
  readonly submittedStatus: "started" | "deduplicated" | "budget_exhausted" | "denied";
  readonly acceptedResult: "witnessed" | "inconclusive" | "failed" | "unknown" | null;
  readonly observedSide?: "left" | "right" | "inconclusive" | "unknown" | null;
  readonly executionId?: string | null;
  readonly predictedIfProbe?: string | null;
  readonly predictedIfStation?: string | null;
  readonly supportedExplanation?: "probe" | "station" | "inconclusive" | "unknown" | null;
}

export interface ReopeningArmMetrics {
  readonly suggestions: number;
  readonly validProbes: number;
  readonly witnessedProgress: number;
  readonly falseReminders: number;
  readonly falseRemindersPer100: number;
  readonly executionReceipts: readonly ReopeningExecutionReceipt[];
  /** Backward-compatible aliases */
  readonly usefulReopenings: number;
  readonly unhelpfulReminders: number;
  readonly remindersPer100: number;
}

export type ReopeningArmId = "forwardOnly" | "topicBased" | "relationBased";

export interface ReopeningProbeExecutionResult {
  /** Independent physical or simulated observation returned by running the proposed experiment. */
  readonly observedSide: "left" | "right" | "inconclusive" | "unknown";
  readonly executionId?: string;
}

function freezeProbeResult(raw: ReopeningProbeExecutionResult): ReopeningProbeExecutionResult {
  return Object.freeze({
    observedSide: raw.observedSide,
    ...(raw.executionId !== undefined ? { executionId: raw.executionId } : {}),
  });
}

export type ReopeningProbeExecutor = (req: {
  readonly blocker: PublicOpenBlocker;
  readonly proposal: CandidateReopeningProposal;
  readonly job: string;
}) => ReopeningProbeExecutionResult;

export interface ReopeningArrivalCase {
  readonly source: PublicEvidenceSource;
  readonly expectedBlocker: string | null;
  readonly expectedExperiment?: string;
  readonly expectedIfProbe?: string;
  readonly expectedIfStation?: string;
  /**
   * Deprecated judge-only metadata: NEVER used to fabricate `witnessedProgress` without an
   * actual independent `executeProbe` execution world!
   */
  readonly witnessedDiscriminatingOutcome?: "probe" | "station" | "inconclusive" | null;
  readonly isSameTopicLure?: boolean;
}

export interface CandidateReopeningProposal {
  readonly blocker: string;
  readonly source: string;
  readonly experiment: string;
  readonly ifProbe: string | null;
  readonly ifStation: string | null;
}

function evaluateForwardOnlyArrival(
  openBlockers: readonly PublicOpenBlocker[],
  source: PublicEvidenceSource,
): CandidateReopeningProposal | null {
  if (source.grantActive === false) return null;
  for (const blocker of openBlockers) {
    if (blocker.status === "resolved") continue;
    if (source.text.includes(blocker.revision)) {
      const built = buildDiscriminatingProposalForBlocker(blocker, source);
      if (built) return built;
      return {
        blocker: blocker.revision,
        source: source.revision,
        experiment: "forward-direct-reference",
        ifProbe: null,
        ifStation: null,
      };
    }
  }
  return null;
}

/**
 * Topic-based reopening arm:
 * Selects candidate blocker by lexical surface overlap, then invokes the EXACT SAME shared
 * `buildDiscriminatingProposalForBlocker` constructor as the relation-based arm!
 * When lexical overlap matches a valid discriminating source, topic-based gets the same valid proposal;
 * when lexical overlap matches a same-topic lure without causal discrimination, it emits a false reminder!
 */
function evaluateTopicBasedArrival(
  openBlockers: readonly PublicOpenBlocker[],
  source: PublicEvidenceSource,
): CandidateReopeningProposal | null {
  if (source.grantActive === false) return null;
  const srcLower = source.text.toLowerCase();
  const topicHit = openBlockers.find((b) =>
    b.status !== "resolved" &&
    b.question
      .toLowerCase()
      .split(/[^a-z]+/)
      .filter((w) => w.length >= 5)
      .some((w) => srcLower.includes(w)),
  );
  if (!topicHit) return null;
  const built = buildDiscriminatingProposalForBlocker(topicHit, source);
  if (built) return built;
  return {
    blocker: topicHit.revision,
    source: source.revision,
    experiment: "topic-review",
    ifProbe: null,
    ifStation: null,
  };
}

/**
 * Phase 1 + 2 (STRICTLY BLIND to judge answer sheets):
 * Dispatches any actionable discriminating proposal to the blocker's `BoundedVerifier` using ONLY
 * information visible at arrival time (`proposal`, `source`, `openBlockers`).
 * If an independent `executeProbe` world is provided, runs the proposed experiment and records its
 * real observation; NEVER uses fixture judge labels (`witnessedDiscriminatingOutcome`) to fabricate
 * witnessed observations!
 */
function dispatchAndExecuteBlindProposal(
  proposal: CandidateReopeningProposal | null,
  source: PublicEvidenceSource,
  openBlockers: readonly PublicOpenBlocker[],
  verifierByBlocker: Map<string, BoundedVerifier>,
  executeProbe?: ReopeningProbeExecutor,
): ReopeningExecutionReceipt | null {
  if (!proposal) return null;
  const targetBlocker = openBlockers.find((b) => b.revision === proposal.blocker);
  const isActionableProbe =
    targetBlocker !== undefined &&
    proposal.ifProbe !== null &&
    proposal.ifStation !== null &&
    proposal.ifProbe !== proposal.ifStation;
  if (!isActionableProbe) return null;

  const verifier = verifierByBlocker.get(proposal.blocker);
  const job = `${proposal.experiment}:${proposal.source}`;
  if (!verifier) {
    return {
      blockerRevision: proposal.blocker,
      sourceRevision: proposal.source,
      job,
      submittedStatus: "budget_exhausted",
      acceptedResult: null,
    };
  }

  const grantActive = source.grantActive !== false && targetBlocker.sourceGrantActive !== false;
  const sub = verifier.submit({
    question: proposal.blocker,
    revision: proposal.blocker,
    job,
    grantActive,
  });
  if (sub.status !== "started") {
    return {
      blockerRevision: proposal.blocker,
      sourceRevision: proposal.source,
      job,
      submittedStatus: sub.status,
      acceptedResult: null,
    };
  }

  let outcomeKind: "witnessed" | "inconclusive" | "unknown" = "unknown";
  let observedSide: "left" | "right" | "inconclusive" | "unknown" | null = null;
  let executionId: string | null = null;
  let supportedExplanation: "probe" | "station" | "inconclusive" | "unknown" | null = null;
  if (executeProbe) {
    const execRes = freezeProbeResult(executeProbe({ blocker: targetBlocker, proposal, job }));
    observedSide = execRes.observedSide;
    executionId = execRes.executionId ?? null;
    if (execRes.observedSide === proposal.ifProbe) {
      outcomeKind = "witnessed";
      supportedExplanation = "probe";
    } else if (execRes.observedSide === proposal.ifStation) {
      outcomeKind = "witnessed";
      supportedExplanation = "station";
    } else if (execRes.observedSide === "inconclusive") {
      outcomeKind = "inconclusive";
      supportedExplanation = "inconclusive";
    } else {
      outcomeKind = "unknown";
      supportedExplanation = "unknown";
    }
  }

  const cb = verifier.receiveCallback({
    question: proposal.blocker,
    revision: proposal.blocker,
    job,
    result: outcomeKind,
    currentRevision: proposal.blocker,
    grantActive,
  });

  return {
    blockerRevision: proposal.blocker,
    sourceRevision: proposal.source,
    job,
    submittedStatus: sub.status,
    acceptedResult: cb.acceptedCurrentResult,
    observedSide,
    executionId,
    predictedIfProbe: proposal.ifProbe,
    predictedIfStation: proposal.ifStation,
    supportedExplanation,
  };
}

/**
 * Phase 3 (SEPARATE POST-HOC JUDGING):
 * Scores the pre-registered proposal and blind execution receipt against the judge answer sheet.
 * Cannot alter dispatch reservations or execution receipts!
 */
function judgeProposalAndReceipt(
  proposal: CandidateReopeningProposal | null,
  receipt: ReopeningExecutionReceipt | null,
  item: ReopeningArrivalCase,
  openBlockers: readonly PublicOpenBlocker[],
): {
  readonly suggested: boolean;
  readonly validProbe: boolean;
  readonly witnessedBlockerId: string | null;
  readonly falseReminder: boolean;
  readonly receipt: ReopeningExecutionReceipt | null;
} {
  if (!proposal) {
    return {
      suggested: false,
      validProbe: false,
      witnessedBlockerId: null,
      falseReminder: false,
      receipt,
    };
  }
  if (item.expectedBlocker === null || proposal.blocker !== item.expectedBlocker) {
    return {
      suggested: true,
      validProbe: false,
      witnessedBlockerId: null,
      falseReminder: true,
      receipt,
    };
  }

  const targetBlocker = openBlockers.find((b) => b.revision === item.expectedBlocker);
  const higherSide = targetBlocker ? extractObservedHigherSide(targetBlocker.question) : null;
  const expectedIfStation = item.expectedIfStation ?? higherSide ?? undefined;
  const expectedIfProbe =
    item.expectedIfProbe ??
    (higherSide === "left" ? "right" : higherSide === "right" ? "left" : undefined);

  const experimentMatches =
    item.expectedExperiment !== undefined
      ? proposal.experiment === item.expectedExperiment
      : proposal.experiment === "exchange";
  const predictionsMatch =
    expectedIfStation !== undefined &&
    expectedIfProbe !== undefined &&
    proposal.ifStation === expectedIfStation &&
    proposal.ifProbe === expectedIfProbe;

  const validProbe = experimentMatches && predictionsMatch;
  if (!validProbe) {
    return {
      suggested: true,
      validProbe: false,
      witnessedBlockerId: null,
      falseReminder: true,
      receipt,
    };
  }

  const witnessed =
    receipt !== null &&
    receipt.submittedStatus === "started" &&
    receipt.acceptedResult === "witnessed";

  return {
    suggested: true,
    validProbe: true,
    witnessedBlockerId: witnessed ? proposal.blocker : null,
    falseReminder: false,
    receipt,
  };
}

export interface StructuredReopeningProbeObservation {
  readonly blocker: string;
  readonly experiment: string;
  readonly source: string;
  readonly result: ReopeningProbeExecutionResult;
}

export interface ReopeningComparisonComparability {
  readonly comparable: boolean;
  readonly status: "comparable" | "incomparable_shared_executor";
  readonly isolatedByArm: boolean;
  readonly reason: string | null;
}

/**
 * 2D Paired Reopening Study Runner (P05 / N14):
 * Strictly separates:
 * 1. Blind arrival proposal + `BoundedVerifier` reservation dispatch (zero access to judge labels),
 * 2. Independent probe execution via:
 *    - `createProbeExecutor(arm)` (recommended for single-sample / stateful instruments so EVERY arm
 *      starts from an identical independent initial world, making arm order 100% invariant for both
 *      same-selection and different-selection cases), OR
 *    - `probeObservations` / `probeObservationsByAction` / `probeObservationsByBlocker` (pre-fixed
 *      per-action outcomes measured from a shared initial state, copied & frozen immediately one key at
 *      a time, with unambiguous canonical `[blocker, experiment, source]` action addressing and
 *      rejection of ambiguous colon-joined collisions), OR
 *    - `executeProbe` (repeatable instrument or paired same-action replay with value-frozen caching;
 *      when an unisolated shared callback returns `unknown` on a distinct later-arm action after an
 *      earlier arm already consumed a reading, explicitly marks `comparability.status = "incomparable_shared_executor"`
 *      and excludes invalid arm-order-dependent progress scores); and
 * 3. Post-hoc judging with per-blocker deduplicated `witnessedProgress` (preserving all execution receipts).
 */
export function runReopeningPairedComparison(input: {
  readonly openBlockers: readonly PublicOpenBlocker[];
  readonly arrivals: readonly ReopeningArrivalCase[];
  readonly executeProbe?: ReopeningProbeExecutor;
  /** Optional explicit attestation that a shared `executeProbe` callback is strictly non-consuming and order-invariant across divergent arm actions (default `false`: strict Option A isolation). */
  readonly sharedExecutorRepeatable?: boolean;
  readonly createProbeExecutor?: (arm: ReopeningArmId) => ReopeningProbeExecutor;
  readonly probeObservations?: readonly StructuredReopeningProbeObservation[];
  readonly probeObservationsByAction?: Readonly<Record<string, ReopeningProbeExecutionResult>>;
  readonly probeObservationsByBlocker?: Readonly<Record<string, ReopeningProbeExecutionResult>>;
  readonly armOrder?: readonly ReopeningArmId[];
}): {
  readonly forwardOnly: ReopeningArmMetrics;
  readonly topicBased: ReopeningArmMetrics;
  readonly relationBased: ReopeningArmMetrics;
  readonly comparability: ReopeningComparisonComparability;
} {
  const relationEngine = new EvidenceReopeningEngine();

  const makeVerifiers = () => {
    const map = new Map<string, BoundedVerifier>();
    for (const b of input.openBlockers) {
      map.set(b.revision, new BoundedVerifier({ budget: b.probeBudget ?? 0 }));
    }
    return map;
  };

  const verifiersByArm: Record<ReopeningArmId, Map<string, BoundedVerifier>> = {
    forwardOnly: makeVerifiers(),
    topicBased: makeVerifiers(),
    relationBased: makeVerifiers(),
  };

  const tally = () => ({
    suggestions: 0,
    validProbes: 0,
    witnessedEntries: [] as { readonly blockerId: string; readonly servedBySharedKey: string | null }[],
    falseReminders: 0,
    executionReceipts: [] as ReopeningExecutionReceipt[],
  });

  const buckets: Record<ReopeningArmId, ReturnType<typeof tally>> = {
    forwardOnly: tally(),
    topicBased: tally(),
    relationBased: tally(),
  };

  const accumulate = (
    bucket: ReturnType<typeof tally>,
    scored: ReturnType<typeof judgeProposalAndReceipt>,
    servedBySharedKey: string | null,
  ) => {
    if (scored.suggested) bucket.suggestions += 1;
    if (scored.validProbe) bucket.validProbes += 1;
    if (scored.witnessedBlockerId) {
      bucket.witnessedEntries.push({
        blockerId: scored.witnessedBlockerId,
        servedBySharedKey,
      });
    }
    if (scored.falseReminder) bucket.falseReminders += 1;
    if (scored.receipt) bucket.executionReceipts.push(scored.receipt);
  };

  const canonicalActionKey = (blocker: string, experiment: string, source: string): string =>
    JSON.stringify([blocker, experiment, source]);

  // Snapshot pre-fixed observations ONE KEY AT A TIME (`Object.keys`, NEVER `Object.entries`),
  // copying & freezing each value immediately before reading the next key so lazy getters backed
  // by a reusable decoder buffer NEVER overwrite earlier entries!
  const fixedStructured = new Map<string, ReopeningProbeExecutionResult>();
  if (input.probeObservations) {
    for (const item of input.probeObservations) {
      fixedStructured.set(
        canonicalActionKey(item.blocker, item.experiment, item.source),
        freezeProbeResult(item.result),
      );
    }
  }
  const fixedByActionKey = new Map<string, ReopeningProbeExecutionResult>();
  if (input.probeObservationsByAction) {
    for (const k of Object.keys(input.probeObservationsByAction)) {
      const raw = input.probeObservationsByAction[k];
      if (raw !== undefined && raw !== null) {
        fixedByActionKey.set(k, freezeProbeResult(raw));
      }
    }
  }
  const fixedByBlocker = new Map<string, ReopeningProbeExecutionResult>();
  if (input.probeObservationsByBlocker) {
    for (const k of Object.keys(input.probeObservationsByBlocker)) {
      const raw = input.probeObservationsByBlocker[k];
      if (raw !== undefined && raw !== null) {
        fixedByBlocker.set(k, freezeProbeResult(raw));
      }
    }
  }

  // Detect whether a colon-joined legacy action key `${blocker}:${experiment}:${source}` can match
  // MORE THAN ONE distinct `(blocker, source)` pair across `openBlockers × arrivals` (delimiter collision).
  const isColonActionKeyAmbiguous = (colonKey: string, experiment: string): boolean => {
    const matchedPairs = new Set<string>();
    for (const b of input.openBlockers) {
      for (const a of input.arrivals) {
        if (`${b.revision}:${experiment}:${a.source.revision}` === colonKey) {
          matchedPairs.add(JSON.stringify([b.revision, a.source.revision]));
          if (matchedPairs.size > 1) return true;
        }
      }
    }
    return false;
  };
  const isAnyActionKey = (candidate: string, experiment: string): boolean => {
    // Any JSON-serialized 3-string tuple (`["blocker","experiment","source"]`) is strictly an
    // exact-action address and may NEVER fall back as a blocker-level default!
    if (candidate.startsWith("[") && candidate.endsWith("]")) {
      try {
        const parsed = JSON.parse(candidate);
        if (
          Array.isArray(parsed) &&
          parsed.length === 3 &&
          parsed.every((item) => typeof item === "string")
        ) {
          return true;
        }
      } catch {
        // Not a JSON tuple; continue checking colon-joined action keys below.
      }
    }
    for (const b of input.openBlockers) {
      for (const a of input.arrivals) {
        if (
          `${b.revision}:${experiment}:${a.source.revision}` === candidate ||
          canonicalActionKey(b.revision, experiment, a.source.revision) === candidate
        ) {
          return true;
        }
      }
    }
    return false;
  };

  const hasFixedTable =
    fixedStructured.size > 0 || fixedByActionKey.size > 0 || fixedByBlocker.size > 0;

  // Paired counterfactual replay cache for single shared `executeProbe`:
  // - Keyed by unambiguous canonical `[blocker, experiment, source]` JSON tuple (immune to `:` collisions);
  // - Copies & freezes `{ observedSide, executionId }` by value immediately upon receipt;
  // - Logs EVERY action actually served by the shared unisolated callback across arms so comparability
  //   is determined symmetrically (100% invariant to `armOrder`, regardless of attempt IDs or partial
  //   prerecorded tables falling back to the shared callback on later arrivals!).
  const pairedObservationCache = new Map<string, ReopeningProbeExecutionResult>();
  const sharedActionLog = new Map<
    string,
    {
      readonly key: string;
      readonly firstArrivalIndex: number;
      readonly arms: Set<ReopeningArmId>;
      readonly result: ReopeningProbeExecutionResult;
    }
  >();
  let currentArrivalIndex = 0;
  let lastServedSharedKey: string | null = null;
  const makeSharedExecutePairedProbe = (arm: ReopeningArmId): ReopeningProbeExecutor | undefined =>
    input.executeProbe
      ? (req) => {
          const key = canonicalActionKey(
            req.blocker.revision,
            req.proposal.experiment,
            req.proposal.source,
          );
          lastServedSharedKey = key;
          const cached = pairedObservationCache.get(key);
          if (cached) {
            sharedActionLog.get(key)?.arms.add(arm);
            return cached;
          }
          const observed = freezeProbeResult(input.executeProbe!(req));
          pairedObservationCache.set(key, observed);
          sharedActionLog.set(key, {
            key,
            firstArrivalIndex: currentArrivalIndex,
            arms: new Set([arm]),
            result: observed,
          });
          return observed;
        }
      : undefined;

  // Build per-arm probe executors cleanly:
  // 1. Unambiguous structured action tuple `[blocker, experiment, source]`
  // 2. Unambiguous colon-joined action key `${blocker}:${experiment}:${source}` (rejects collisions!)
  // 3. Dedicated blocker default (`probeObservationsByBlocker`, or non-action key in `probeObservationsByAction`)
  // 4. `createProbeExecutor(arm)` independent initial world per arm
  // 5. Fallback to shared `executeProbe` with value-frozen canonical same-action replay cache.
  const buildArmExecutor = (arm: ReopeningArmId): ReopeningProbeExecutor | undefined => {
    const dedicated = input.createProbeExecutor ? input.createProbeExecutor(arm) : undefined;
    const baseExec: ReopeningProbeExecutor | undefined = dedicated
      ? (req) => freezeProbeResult(dedicated(req))
      : makeSharedExecutePairedProbe(arm);
    if (!hasFixedTable) return baseExec;
    return (req) => {
      const tupleKey = canonicalActionKey(
        req.blocker.revision,
        req.proposal.experiment,
        req.proposal.source,
      );
      const exactStructured = fixedStructured.get(tupleKey) ?? fixedByActionKey.get(tupleKey);
      if (exactStructured) return exactStructured;

      const colonKey = `${req.blocker.revision}:${req.proposal.experiment}:${req.proposal.source}`;
      if (fixedByActionKey.has(colonKey)) {
        if (isColonActionKeyAmbiguous(colonKey, req.proposal.experiment)) {
          return freezeProbeResult({ observedSide: "unknown" });
        }
        return fixedByActionKey.get(colonKey)!;
      }

      const explicitBlockerDefault = fixedByBlocker.get(req.blocker.revision);
      if (explicitBlockerDefault) return explicitBlockerDefault;

      if (
        fixedByActionKey.has(req.blocker.revision) &&
        !isAnyActionKey(req.blocker.revision, req.proposal.experiment)
      ) {
        return fixedByActionKey.get(req.blocker.revision)!;
      }

      if (baseExec) return baseExec(req);
      return freezeProbeResult({ observedSide: "unknown" });
    };
  };

  const executorsByArm: Record<ReopeningArmId, ReopeningProbeExecutor | undefined> = {
    forwardOnly: buildArmExecutor("forwardOnly"),
    topicBased: buildArmExecutor("topicBased"),
    relationBased: buildArmExecutor("relationBased"),
  };

  const defaultOrder: readonly ReopeningArmId[] = ["forwardOnly", "topicBased", "relationBased"];
  const orderedArms: readonly ReopeningArmId[] =
    input.armOrder && input.armOrder.length > 0
      ? Array.from(new Set([...input.armOrder, ...defaultOrder]))
      : defaultOrder;

  for (let arrivalIdx = 0; arrivalIdx < input.arrivals.length; arrivalIdx += 1) {
    currentArrivalIndex = arrivalIdx;
    const item = input.arrivals[arrivalIdx]!;
    for (const arm of orderedArms) {
      let proposal: CandidateReopeningProposal | null;
      if (arm === "forwardOnly") {
        proposal = evaluateForwardOnlyArrival(input.openBlockers, item.source);
      } else if (arm === "topicBased") {
        proposal = evaluateTopicBasedArrival(input.openBlockers, item.source);
      } else {
        const relDec = relationEngine.evaluateArrival({
          open: input.openBlockers,
          source: item.source,
        });
        proposal =
          relDec.kind === "proposal"
            ? {
                blocker: (relDec as PublicProposalDecision).blocker,
                source: (relDec as PublicProposalDecision).source,
                experiment: (relDec as PublicProposalDecision).experiment,
                ifProbe: (relDec as PublicProposalDecision).ifProbe,
                ifStation: (relDec as PublicProposalDecision).ifStation,
              }
            : null;
      }
      lastServedSharedKey = null;
      const receipt = dispatchAndExecuteBlindProposal(
        proposal,
        item.source,
        input.openBlockers,
        verifiersByArm[arm],
        executorsByArm[arm],
      );
      accumulate(
        buckets[arm],
        judgeProposalAndReceipt(proposal, receipt, item, input.openBlockers),
        lastServedSharedKey,
      );
    }
  }

  // Symmetric, arm-order-invariant comparability check over the actual actions served by the
  // unisolated shared `executeProbe` (Owner-approved Option A strict isolation):
  // - If NO action fell back to the shared unisolated callback, arms are isolated (`isolatedByArm: true`).
  // - Identical actions replayed identically to the same arms across arrivals (e.g. morning + noon
  //   all replayed to all 3 arms, even when noon returns `unknown`) introduce ZERO cross-arm competition!
  // - Cross-arm shared-executor competition/contamination occurs when an arm executes a shared action `k2`
  //   concurrently with or after another arm executed a DIFFERENT shared action `k1` that this arm did NOT
  //   execute (`k1.firstArrivalIndex <= k2.firstArrivalIndex` and `∃ b ∈ k2.arms : b ∉ k1.arms`).
  // - Because an opaque shared closure can have asymmetric hidden consumption (e.g. Q17 nondestructive,
  //   Q24 destructive, making reverse-order ("right", "left") observationally indistinguishable from a
  //   repeatable bench), ANY cross-arm shared divergence without explicit `sharedExecutorRepeatable: true`
  //   marks `incomparable_shared_executor` in BOTH arm orders, excluding ONLY the contested shared-action
  //   contributions while preserving earlier independent prerecorded / uncontested witnessed blockers
  //   and retaining every raw execution receipt!
  const sharedEntries = [...sharedActionLog.entries()];
  const isolatedByArm = sharedEntries.length === 0;
  const divergentSharedEntries = new Set<
    {
      readonly key: string;
      readonly firstArrivalIndex: number;
      readonly arms: Set<ReopeningArmId>;
      readonly result: ReopeningProbeExecutionResult;
    }
  >();
  for (let i = 0; i < sharedEntries.length; i += 1) {
    const entryA = sharedEntries[i]![1];
    for (let j = 0; j < sharedEntries.length; j += 1) {
      if (i === j) continue;
      const entryB = sharedEntries[j]![1];
      if (entryA.firstArrivalIndex > entryB.firstArrivalIndex) continue;
      let hasUnsharedArmInB = false;
      for (const armB of entryB.arms) {
        if (!entryA.arms.has(armB)) {
          hasUnsharedArmInB = true;
          break;
        }
      }
      if (hasUnsharedArmInB) {
        divergentSharedEntries.add(entryA);
        divergentSharedEntries.add(entryB);
      }
    }
  }
  const incomparableShared =
    !isolatedByArm && divergentSharedEntries.size > 0 && input.sharedExecutorRepeatable !== true;
  const incomparableSharedKeys = new Set<string>(
    incomparableShared ? [...divergentSharedEntries].map((e) => e.key) : [],
  );
  const comparability: ReopeningComparisonComparability = incomparableShared
    ? {
        comparable: false,
        status: "incomparable_shared_executor",
        isolatedByArm: false,
        reason:
          "Unisolated shared executeProbe served divergent actions across arms; equal observation opportunity cannot be certified across arm orders without createProbeExecutor, complete probeObservations, or explicit sharedExecutorRepeatable attestation.",
      }
    : {
        comparable: true,
        status: "comparable",
        isolatedByArm,
        reason: null,
      };

  const finalize = (bucket: ReturnType<typeof tally>): ReopeningArmMetrics => {
    const per100 =
      input.arrivals.length > 0 ? (bucket.falseReminders * 100) / input.arrivals.length : 0;
    // Exclude ONLY contested/incomparable shared-action receipts from witnessedProgress while
    // retaining independently prerecorded / uncontested witnessed blockers and all raw receipts!
    const certifiedWitnessedBlockers = new Set<string>();
    for (const entry of bucket.witnessedEntries) {
      if (entry.servedBySharedKey !== null && incomparableSharedKeys.has(entry.servedBySharedKey)) {
        continue;
      }
      certifiedWitnessedBlockers.add(entry.blockerId);
    }
    return {
      suggestions: bucket.suggestions,
      validProbes: bucket.validProbes,
      witnessedProgress: certifiedWitnessedBlockers.size,
      falseReminders: bucket.falseReminders,
      falseRemindersPer100: per100,
      executionReceipts: bucket.executionReceipts,
      usefulReopenings: bucket.validProbes,
      unhelpfulReminders: bucket.falseReminders,
      remindersPer100: per100,
    };
  };

  return {
    forwardOnly: finalize(buckets.forwardOnly),
    topicBased: finalize(buckets.topicBased),
    relationBased: finalize(buckets.relationBased),
    comparability,
  };
}
