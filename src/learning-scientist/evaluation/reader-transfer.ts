export interface CalibrationKeyEntry {
  readonly reader: string;
  readonly revision: string;
  readonly readerVersion?: string;
  readonly policyVersion?: string;
}

export interface ReaderVisitEvent {
  readonly reader: string;
  readonly action: "browse" | "decide";
  readonly revision?: string;
  readonly readerVersion?: string;
  readonly policyVersion?: string;
}

export interface ReaderTransferSimulationResult {
  readonly decisionViews: readonly ("worked_warning" | "short_note")[];
  readonly probesStarted: number;
  readonly bulkScansTriggered: 0;
  readonly noteMutationsTriggered: 0;
}

/**
 * 4A Cross-Reader Transfer & On-Demand Calibration Controller (N09, P02):
 * - Keyed strictly by (reader, revision, readerVersion, policyVersion);
 * - Switching readers or browsing/prefetching triggers ZERO scans, ZERO note mutations, ZERO probes;
 * - On an actual decision (`action: "decide"`): calibrated reader gets `"short_note"`,
 *   uncalibrated reader gets `"worked_warning"` (and starts at most 1 deduplicated probe ONLY when `probeBudget > 0`);
 * - Returning to reader A reuses A's valid calibration until revision, reader version, or verified recurrence invalidates it!
 */
export class ReaderTransferController {
  private readonly calibratedKeys = new Set<string>();
  private readonly startedProbeKeys = new Set<string>();
  private remainingProbeBudget: number;
  private probesStarted = 0;

  constructor(options: {
    readonly calibrated: readonly CalibrationKeyEntry[];
    readonly probeBudget: number;
  }) {
    this.remainingProbeBudget = Math.max(0, Math.floor(options.probeBudget));
    for (const entry of options.calibrated) {
      this.calibratedKeys.add(this.makeKey(entry));
    }
  }

  private makeKey(entry: CalibrationKeyEntry): string {
    return [
      entry.reader,
      entry.revision,
      entry.readerVersion ?? "v1",
      entry.policyVersion ?? "p1",
    ].join("\u0000");
  }

  invalidateCalibration(entry: CalibrationKeyEntry): boolean {
    return this.calibratedKeys.delete(this.makeKey(entry));
  }

  handleVisit(
    visit: ReaderVisitEvent,
    defaultRevision: string,
  ): { readonly decisionView: "worked_warning" | "short_note" | null; readonly probeStarted: boolean } {
    // Browsing/prefetching NEVER triggers probes or warning decisions!
    if (visit.action === "browse") {
      return { decisionView: null, probeStarted: false };
    }

    const key = this.makeKey({
      reader: visit.reader,
      revision: visit.revision ?? defaultRevision,
      readerVersion: visit.readerVersion,
      policyVersion: visit.policyVersion,
    });

    if (this.calibratedKeys.has(key)) {
      return { decisionView: "short_note", probeStarted: false };
    }

    let probeStarted = false;
    if (this.remainingProbeBudget > 0 && !this.startedProbeKeys.has(key)) {
      this.remainingProbeBudget -= 1;
      this.startedProbeKeys.add(key);
      this.probesStarted += 1;
      probeStarted = true;
    }

    return { decisionView: "worked_warning", probeStarted };
  }

  runVisits(input: {
    readonly revision: string;
    readonly visits: readonly ReaderVisitEvent[];
  }): ReaderTransferSimulationResult {
    const decisionViews: ("worked_warning" | "short_note")[] = [];
    for (const visit of input.visits) {
      const outcome = this.handleVisit(visit, input.revision);
      if (outcome.decisionView !== null) {
        decisionViews.push(outcome.decisionView);
      }
    }
    return {
      decisionViews,
      probesStarted: this.probesStarted,
      bulkScansTriggered: 0,
      noteMutationsTriggered: 0,
    };
  }
}
