import type { ArtifactAttributionInput } from "../artifacts/attribution.ts";
import type { ExperienceTrialV1 } from "../core/experience-trials.ts";
import type {
  GradingRecord,
  StructuredEvidenceV0,
  Verdict,
} from "../core/fail-closed-verifier.ts";
import type {
  PersistedEntryVerdict,
  PersistedTrustedDecision,
  ScopedExecutionReceipt,
} from "../core/proof-tiers.ts";
import type { PersistedCheckpointHead } from "../core/session-gate.ts";
import type { PublicOpenBlocker } from "../policies/reopening.ts";
import type { WorkspaceObservation } from "../store/types.ts";

export interface CaptureHostMessage {
  readonly eventId: string;
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly observedAt?: number;
  readonly lineage?: string;
}

export interface LearningCaptureInput {
  readonly workspace: string;
  readonly messages: readonly CaptureHostMessage[];
  readonly workspaceObservation?: WorkspaceObservation;
  readonly principal?: string;
}

export interface LearningSolveInput {
  readonly workspace: string;
  readonly question: string;
  readonly readerId?: string;
  readonly turnId?: string;
  readonly deliveryId?: string;
  readonly budgetBytes?: number;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly principal?: string;
}

export interface ArtifactLearningCaptureInput {
  readonly workspace: string;
  readonly eventId: string;
  readonly task: string;
  readonly object: string;
  readonly version: string;
  readonly contentIdentity?: string | null;
  readonly statement: string;
  readonly conditions?: string;
  readonly attribution?: ArtifactAttributionInput;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly principal?: string;
}

export interface RecordVariantInput {
  readonly workspace: string;
  readonly readerId: string;
  readonly noteId: string;
  readonly eventId: string;
  readonly lineage: string;
  readonly role: "transfer" | "refuse-shortcut";
  readonly assisted?: boolean;
  readonly firstAttemptPassed?: boolean;
  readonly changedCondition?: string;
  readonly variantPremise?: string;
  readonly variantMethod?: string;
  readonly variantOutcome?: string;
  readonly evidence?: StructuredEvidenceV0;
  readonly grading?: GradingRecord;
  readonly bookId?: string;
  readonly tag?: string;
}

export interface RecordExecutionInput {
  readonly workspace: string;
  readonly eventId: string;
  readonly command: string;
  readonly exitCode: number;
  readonly outputExcerpt: string;
}

export interface ResolveDisputeInput {
  readonly workspace: string;
  readonly eventId: string;
  readonly noteId: string;
  readonly rate: number;
  readonly authority: string;
}

export interface RecordRecurrenceInput {
  readonly workspace: string;
  readonly readerId: string;
  readonly noteId: string;
  readonly eventId: string;
  readonly detail?: string;
}

export interface StructuredWorkedRule {
  readonly format: "worked_rule_v1";
  readonly ruleKind: "linear_rate" | "shortest_window" | "artifact_rule";
  readonly problem: string;
  readonly conditions: string;
  readonly conditionKey: string | null;
  readonly strictConditionOnly?: boolean;
  readonly wrongJudgment: string | null;
  readonly errorCause: string | null;
  readonly checkedExample: string | null;
  readonly method: string;
  readonly rate?: number;
  readonly inputUnit?: string;
  readonly outputUnit?: string;
  readonly signPremise?: "nonnegative" | "signed" | "unknown";
  readonly sourceEventIds: readonly string[];
  readonly lineages?: readonly string[];
  readonly baseClaimKey?: string;
  readonly conflictsWithRevisionId?: string | null;
  readonly resolvesConflicts?: boolean;
  readonly resolvedByDisputeApi?: boolean;
  readonly resolvedConflictRevisionIds?: readonly string[];
}

export interface PersistedDecisionSpawnPending {
  readonly eventId: string;
  readonly source: "execution_receipt" | "user_review";
  readonly receiptIds: readonly string[];
  readonly failedAssumption?: string | null;
}

export interface PersistedDecisionEntry {
  readonly decisionId: string;
  readonly streamKey: string;
  readonly projectNamespace: string;
  readonly taskStreamId: string;
  readonly decisionRevisionId: string;
  readonly chosenOption: string;
  readonly alternativesBrief: string;
  readonly assumption: string;
  readonly evidenceBasis: string;
  readonly receiptFloor: number;
  readonly recordedAt: number;
  readonly sourceEventId: string;
  readonly outcome: "open" | "confirmed" | "refuted";
  readonly outcomeSource: "execution_receipt" | "user_review" | null;
  readonly outcomeEventId?: string | null;
  readonly outcomeRecordedAt?: number | null;
  readonly receiptIds: readonly string[];
  readonly failedAssumption?: string | null;
  readonly spawnedErrorRevisionId: string | null;
  readonly spawnPending?: PersistedDecisionSpawnPending | null;
}

export interface PersistedExperienceTrial extends ExperienceTrialV1 {
  readonly streamKey: string;
  readonly projectNamespace: string;
  readonly taskStreamId: string;
  readonly receiptFloor: number;
  readonly sourceEventId: string;
  readonly openedAt: number;
  readonly disputedByEventId?: string | null;
}

export interface PersistedConsumedReceipt {
  readonly consumer: string;
  readonly eventId: string;
}

export interface PersistedPhase1cEvent {
  readonly digest: string;
  readonly result: unknown;
}

export interface PersistedCrossScriptReview {
  readonly projectNamespace: string;
  readonly claimKey: string;
  readonly triggeredByEventId: string;
  readonly script: "latin" | "han";
  readonly recordedAt: number;
}

export interface PersistedCrossScriptClearance {
  readonly digest: string;
  readonly projectNamespace: string;
  readonly claimKey: string;
  readonly clearedRevisionIds: readonly string[];
  readonly principal: string;
  readonly note: string;
  readonly clearedAt: number;
}

export interface PersistedContainerReceipt {
  readonly executor: "container";
  readonly projectNamespace: string;
  readonly checkId: string;
  readonly image: string;
  readonly argv: readonly string[];
  readonly durationMs: number;
  readonly truncated: boolean;
}

export interface PersistedM2SidecarState {
  readonly schemaVersion: 1 | 2;
  readonly stateRevision?: number;
  readonly calibrationProbes: readonly {
    readonly reader: string;
    readonly note: string;
    readonly eventId?: string;
    readonly lineage: string;
    readonly role: string;
    readonly assisted: boolean | null;
    readonly firstAttemptPassed: boolean | null;
    readonly variantOutcome?: string;
    readonly verdict?: Verdict;
    readonly grading?: GradingRecord;
    readonly receiptIds?: readonly string[];
    readonly recurrence?: boolean;
  }[];
  readonly bookChapters: readonly {
    readonly revisionId: string;
    readonly sourceNoteId: string;
    readonly tag: string;
    readonly bookId: string;
    readonly directoryPointer: string;
    readonly chapterPointer: string;
    readonly premise: string;
    readonly method: string;
    readonly refuted?: boolean;
    readonly verdict?: Verdict;
    readonly receiptIds?: readonly string[];
    readonly evidenceIds: readonly string[];
  }[];
  readonly openBlockers: readonly PublicOpenBlocker[];
  readonly alertedPairs: readonly string[];
  readonly executionReceipts?: readonly ScopedExecutionReceipt[];
  readonly entryVerdicts?: Readonly<Record<string, PersistedEntryVerdict>>;
  readonly trustedDecisions?: Readonly<Record<string, PersistedTrustedDecision>>;
  readonly checkpoints?: Readonly<Record<string, PersistedCheckpointHead>>;
  readonly decisionLedger?: Readonly<Record<string, PersistedDecisionEntry>>;
  readonly experienceTrials?: Readonly<Record<string, PersistedExperienceTrial>>;
  readonly consumedReceipts?: Readonly<Record<string, PersistedConsumedReceipt>>;
  readonly phase1cEvents?: Readonly<Record<string, PersistedPhase1cEvent>>;
  readonly crossScriptReviews?: Readonly<Record<string, PersistedCrossScriptReview>>;
  readonly crossScriptClearances?: Readonly<Record<string, PersistedCrossScriptClearance>>;
  readonly containerReceipts?: Readonly<Record<string, PersistedContainerReceipt>>;
}
