// Phase 1c Privileged Write Operations re-export facade (SP-2).
// MUST ONLY be imported by `host/trusted-intake.ts` (enforced by AST static guards).

export type { SealedPhase1cBinding } from "./phase1c/shared.ts";
export {
  executeObserveCheckpointWaiting,
  executeUpdateCheckpoint,
} from "./phase1c/checkpoints.ts";
export type {
  CheckpointWriteResult,
  ObserveCheckpointWaitingInput,
  UpdateCheckpointInput,
} from "./phase1c/checkpoints.ts";
export {
  executeLinkDecisionOutcome,
  executeRecordDecisionPoint,
  executeReviewDecisionOutcome,
} from "./phase1c/decisions.ts";
export type {
  ConfirmWorkedErrorDelegate,
  ConfirmWorkedErrorDelegateInput,
  DecisionOutcomeResult,
} from "./phase1c/decision-spawn.ts";
export type {
  DecisionWriteResult,
  LinkDecisionOutcomeInput,
  RecordDecisionPointInput,
  ReviewDecisionOutcomeInput,
} from "./phase1c/decisions.ts";
export {
  executeOpenExperienceTrial,
  executeRecordTrialFeedback,
  executeRecordTrialOutcome,
} from "./phase1c/experience-trials.ts";
export type {
  OpenExperienceTrialInput,
  RecordTrialFeedbackInput,
  RecordTrialOutcomeInput,
  TrialOpenResult,
  TrialOutcomeResult,
} from "./phase1c/experience-trials.ts";
