// Phase 0 fail-closed verification core — design-group reference. May be copied to src/learning-scientist/core/ as is.
// Pure functions. No natural-language parsing. No domain vocabulary.

export interface BoundQuantity {
  readonly value: number;
  readonly unit: string;
}

/** Host-observed execution record, persisted via `learning.record_execution`. */
export interface ExecutionReceipt {
  readonly receiptId: string;
  readonly eventId: string;
  readonly command: string;
  readonly exitCode: number;
  readonly outputExcerpt: string;
  readonly observedAt: number;
}

export interface StructuredTrial {
  readonly trialId: string;
  readonly isPrimary: boolean;
  readonly status: "measured" | "pending" | "aborted";
  readonly predicted?: BoundQuantity;
  readonly measured?: BoundQuantity & {
    /** Receipt that produced the measurement. */
    readonly receiptId: string;
    /** Verbatim substring of the receipt's outputExcerpt that shows the measured value. */
    readonly excerpt: string;
  };
  readonly tolerance?: number;
}

export interface StructuredEvidenceV0 {
  readonly kind: "quantitative_trials";
  readonly trials: readonly StructuredTrial[];
}

export interface GradingRecord {
  readonly graderId: string;
  readonly attemptRef: string;
  readonly passed: boolean;
}

export type VerdictStatus = "verified" | "refuted" | "unverified";

export interface Verdict {
  readonly status: VerdictStatus;
  readonly reason:
    | "all_primary_trials_verified"
    | "primary_trial_mismatch"
    | "declared_failed"
    | "missing_evidence"
    | "malformed_evidence"
    | "no_primary_trial"
    | "primary_trial_not_measured"
    | "unit_mismatch"
    | "receipt_missing"
    | "receipt_failed"
    | "excerpt_not_in_receipt"
    | "excerpt_lacks_value"
    | "tolerance_out_of_range";
  readonly verifiedTrialIds: readonly string[];
}

const nonEmpty = (s: unknown): s is string => typeof s === "string" && s.trim().length > 0;
const finite = (q: unknown): q is BoundQuantity =>
  typeof q === "object" && q !== null && Number.isFinite((q as BoundQuantity).value) && nonEmpty((q as BoundQuantity).unit);
const normUnit = (u: string) => u.normalize("NFKC").trim().toLowerCase();
const normId = (u: string) => u.normalize("NFKC").trim().toLowerCase();

/** Every line of the excerpt must be a complete line of the receipt output. */
function excerptIsWholeLines(excerpt: string, output: string): boolean {
  const outLines = new Set(output.split(/\r?\n/));
  const exLines = excerpt.split(/\r?\n/);
  return exLines.length > 0 && exLines.every((l) => l.length > 0 && outLines.has(l));
}

/** Floating-point slack added to every tolerance comparison. */
const slack = (a: number, b: number) => 1e-9 * Math.max(1, Math.abs(a), Math.abs(b));

/** Absolute tolerance; must be finite, >= 0 and <= max(1e-9, 1% of |predicted|). */
function toleranceOf(t: StructuredTrial): number | null {
  if (t.tolerance === undefined) return 1e-9;
  if (typeof t.tolerance !== "number" || !Number.isFinite(t.tolerance) || t.tolerance < 0) return null;
  const cap = Math.max(1e-9, Math.abs(t.predicted?.value ?? 0) * 0.01);
  return t.tolerance <= cap + slack(t.predicted?.value ?? 0, 0) ? t.tolerance : null;
}

/** Renders a number the way it must appear inside the excerpt (exact decimal form, no locale). */
function valueAppears(excerpt: string, value: number): boolean {
  const forms = new Set([String(value), value.toFixed(0), Number.isInteger(value) ? `${value}.0` : String(value)]);
  for (const f of forms) {
    const re = new RegExp(`(^|[^0-9.])${f.replace(".", "\\.")}([^0-9]|$)`);
    if (re.test(excerpt)) return true;
  }
  return false;
}

/**
 * Fail-closed verdict. `declaredPassed === false` always refutes (downgrade is free).
 * `declaredPassed === true` carries NO weight on its own.
 */
export function evaluateEvidence(
  evidence: unknown,
  declaredPassed: boolean | undefined,
  receipts: ReadonlyMap<string, ExecutionReceipt>,
): Verdict {
  const v = (status: VerdictStatus, reason: Verdict["reason"], ids: string[] = []): Verdict => ({
    status,
    reason,
    verifiedTrialIds: ids,
  });
  if (declaredPassed === false) return v("refuted", "declared_failed");
  if (evidence === undefined || evidence === null) return v("unverified", "missing_evidence");
  const ev = evidence as StructuredEvidenceV0;
  if (ev.kind !== "quantitative_trials" || !Array.isArray(ev.trials)) return v("unverified", "malformed_evidence");
  const primaries = ev.trials.filter((t) => t && t.isPrimary === true);
  if (primaries.length === 0) return v("unverified", "no_primary_trial");

  // Refutation first: any fully bound primary trial whose receipt-backed measurement mismatches.
  for (const t of primaries) {
    if (t.status !== "measured" || !finite(t.predicted) || !finite(t.measured)) continue;
    if (normUnit(t.predicted.unit) !== normUnit(t.measured.unit)) continue;
    const r = receipts.get(t.measured.receiptId);
    if (!r || r.exitCode !== 0) continue;
    if (!nonEmpty(t.measured.excerpt) || !excerptIsWholeLines(t.measured.excerpt, r.outputExcerpt)) continue;
    if (!valueAppears(t.measured.excerpt, t.measured.value)) continue;
    const tol = toleranceOf(t);
    if (tol === null) continue;
    if (Math.abs(t.predicted.value - t.measured.value) > tol + slack(t.predicted.value, t.measured.value)) return v("refuted", "primary_trial_mismatch");
  }

  const ids: string[] = [];
  const seen = new Set<string>();
  for (const t of primaries) {
    if (!nonEmpty(t.trialId) || seen.has(t.trialId)) return v("unverified", "malformed_evidence");
    seen.add(t.trialId);
    if (t.status !== "measured") return v("unverified", "primary_trial_not_measured");
    if (!finite(t.predicted) || !finite(t.measured)) return v("unverified", "malformed_evidence");
    if (normUnit(t.predicted.unit) !== normUnit(t.measured.unit)) return v("unverified", "unit_mismatch");
    if (!nonEmpty(t.measured.receiptId)) return v("unverified", "receipt_missing");
    const r = receipts.get(t.measured.receiptId);
    if (!r) return v("unverified", "receipt_missing");
    if (r.exitCode !== 0) return v("unverified", "receipt_failed");
    if (!nonEmpty(t.measured.excerpt) || !excerptIsWholeLines(t.measured.excerpt, r.outputExcerpt))
      return v("unverified", "excerpt_not_in_receipt");
    if (!valueAppears(t.measured.excerpt, t.measured.value)) return v("unverified", "excerpt_lacks_value");
    const tol = toleranceOf(t);
    if (tol === null) return v("unverified", "tolerance_out_of_range");
    if (Math.abs(t.predicted.value - t.measured.value) > tol + slack(t.predicted.value, t.measured.value)) return v("refuted", "primary_trial_mismatch");
    ids.push(t.trialId);
  }
  return v("verified", "all_primary_trials_verified", ids);
}

/** Reader calibration credit: only a distinct grader's record can grant `true`. */
export function evaluateGrading(
  grading: unknown,
  readerId: string,
  declaredPassed: boolean | undefined,
): boolean | null {
  if (declaredPassed === false) return false;
  const g = grading as GradingRecord | undefined;
  if (!g || !nonEmpty(g.graderId) || !nonEmpty(g.attemptRef) || typeof g.passed !== "boolean") return null;
  if (normId(g.graderId) === normId(readerId)) return null;
  return g.passed;
}
