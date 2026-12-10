// Thin re-export facade preserving the full public surface of learning-session.ts.
// Implementation lives in extraction/ and session/ under a strict acyclic DAG.

export {
  extractLinearRateFromText,
  extractOperatingCondition,
  parseLinearRateQuestion,
  type ExtractedOperatingCondition,
} from "../extraction/legacy-rate-extractor.ts";

export type {
  ArtifactLearningCaptureInput,
  CaptureHostMessage,
  LearningCaptureInput,
  LearningSolveInput,
  RecordExecutionInput,
  RecordRecurrenceInput,
  RecordVariantInput,
  ResolveDisputeInput,
} from "../session/types.ts";

export { openWorkspaceKernel } from "../session/workspace-store.ts";
export { runArtifactLearningCapture, runLearningCapture } from "../session/capture.ts";
export { runLearningSolve, type FallbackFetchReceipt } from "../session/solve.ts";
export {
  runRecordExecution,
  runRecordRecurrence,
  runRecordVariant,
  runResolveDispute,
} from "../session/variant-lifecycle.ts";
export {
  runKernelBackedHostTurn,
  runParkBlocker,
  runReopenArrival,
} from "../session/reopen-and-host-turn.ts";
