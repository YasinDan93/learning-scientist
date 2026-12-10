import {
  ReaderCalibrationTracker,
  hierarchicalBookLookup,
  solveWithWorkedError,
} from "./retrieval-and-fading.ts";
import { EvidenceReopeningEngine } from "./reopening.ts";

/**
 * Public M2 Replay Policy Entry Point (`production/replay.mjs` contract).
 * Fresh instance per independent stream; delegates synchronously to real 2B & 2D policy modules.
 */
export function createPolicy() {
  const calibration = new ReaderCalibrationTracker({ minTransfers: 2, minBoundaries: 1 });
  const reopening = new EvidenceReopeningEngine();

  return {
    decide(event, read) {
      if (!event || typeof event !== "object") {
        return { kind: "abstain" };
      }
      if (event.type === "solve") {
        return solveWithWorkedError({
          worked: event.worked,
          values: event.values,
          target: event.target,
        });
      }
      if (event.type === "probe") {
        return calibration.recordProbe(event);
      }
      if (event.type === "verifiedRecurrence") {
        return calibration.recordVerifiedRecurrence(event);
      }
      if (event.type === "lookup") {
        return hierarchicalBookLookup(event.tag, event.question, read);
      }
      if (event.type === "newEvidence") {
        return reopening.evaluateArrival({
          open: event.open ?? [],
          source: event.source,
        });
      }
      return { kind: "abstain" };
    },
  };
}
