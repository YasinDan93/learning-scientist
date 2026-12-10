import { hasUncoveredQuantitativeText } from "../core/coverage.ts";

export interface ExtractedOperatingCondition {
  readonly conditionKey: string;
  readonly conditionLabel: string;
  readonly strictOnly: boolean;
  readonly tokens: readonly string[];
}

export interface ExtractedLinearRate {
  readonly rate: number;
  readonly outputUnit: string;
  readonly inputUnit: string;
  readonly wrongRate?: number;
  readonly witnessedInput?: number;
  readonly witnessedOutput?: number;
  readonly condition: ExtractedOperatingCondition | null;
  readonly isHypothesis: boolean;
  readonly hasArithmeticContradiction: boolean;
  readonly contradictoryCheck: string | null;
  readonly isExplicitCorrection: boolean;
}

const EXPLICIT_NO_MEASUREMENT_RE =
  /\b(hypothesis|hypothetical|hypothesize|conjecture|unmeasured|untested|unverified|unobserved|unconfirmed|no measurements?\s*yet|not measured(?:\s+yet)?|never\s+(?:been\s+)?(?:tested|measured|verified|observed)|haven't\s+(?:measured|tested)|have\s+not\s+(?:measured|tested)|not\s+(?:verified|tested)(?:\s+yet)?|only\s+a\s+hypothesis)\b/i;

const TENTATIVE_CLAUSE_RE =
  /\b(guess|speculat(?:e|ion)|maybe|perhaps|might\s+(?:be|have)|could\s+(?:the|this|it)\b|tentative|provisional|unsure|possibly|assum(?:e|es|ed|ing|ption)|suppos(?:e|es|ed|ing)|estimat(?:e|es|ed|ing)|placeholder|theoretical|projected|planning\s+(?:spreadsheet|sheet|table|budget|estimate|example))\b/i;

const CLERICAL_CORRECTION_SUBJECT_RE =
  /\b(filename|file\s+name|logbook|typo|spelling|label|title|folder|path|header|formatting|timestamp|citation)\b/i;

const INVALID_WITNESS_CLAUSE_RE =
  /\b(failed\s+run|sample\s+was\s+lost|lost\s+(?:the\s+)?sample|aborted|corrupted|discarded|voided|invalidated|cancelled|canceled|invalid\s+run|incomplete\s+run)\b/i;

const UNRELATED_OBJECT_CLAUSE_RE =
  /\b(?:unrelated\s+(?:test|run|measurement|bench|spindle|rig|unit|device|machine|sensor|trial)|(?:(?:on|for|from)\s+)?(?:another|a\s+different|the\s+other|a\s+second|an\s+unrelated)\s+(?:spindle|rig|bench|unit|device|machine|shaft|station|motor|rotor|chamber|setup))\b/i;

const PREDICTION_ONLY_CLAUSE_RE =
  /\b(expected\s+to|predict(?:ed|s|ing|ion)|projected\s+to|forecast(?:ed)?|anticipated|estimated\s+to|should\s+(?:produce|yield|give|reach|be|have|register|record)|would\s+(?:produce|yield|give|reach|be|have)|planned\s+to|supposed\s+to)\b/i;

const PREDICTION_VERB_GLOBAL_RE =
  /\b(?:expected(?:\s+to(?:\s+(?:produce|yield|give|reach|be|have|register|record))?)?|predict(?:ed|s|ing|ion)|projected(?:\s+to)?|forecast(?:ed)?|anticipated|estimated(?:\s+to)?|guess(?:ed|ing)?|hypothesiz(?:ed|ing)|assum(?:ed|ing)|suppos(?:ed|ing)|should\s+(?:produce|yield|give|reach|be|have|register|record)|would\s+(?:produce|yield|give|reach|be|have)|planned\s+to|supposed\s+to)\b/gi;

const ACTUAL_OBSERVATION_VERB_GLOBAL_RE =
  /\b(?:measured|observed|recorded|registered|counted|obtained|actual(?:ly)?\s+(?:produced|yielded|gave|was|were))\b/gi;

const PASSIVE_PREDICTION_SUFFIX_RE =
  /^\s+(?:are|is|was|were|will\s+be|would\s+be|should\s+be)\s+(?:predicted|expected|projected|forecast(?:ed)?|estimated|anticipated|planned)\b/i;

const EXPLICIT_TRIAL_ID_GLOBAL_RE =
  /\b(?:trial|run|test|sample|experiment|measurement|batch|pass|case|interval)\s*(?:#|no\.?\s*)?([a-z]*\d+[a-z0-9_-]*)\b/gi;

const SEPARATE_PENDING_TEST_CLAUSE_RE =
  /\b(?:a\s+separate|an?\s+optional|the\s+separate|separate|another|additional|follow-?up|further|later|subsequent|future)\s+(?:[\w-]+\s+){0,5}(?:test|run|check|trial|study|experiment|measurement|benchmark|calibration|verification|validation|inspection|audit|probe|evaluation|procedure|assessment)\b/i;

const SEPARATE_PENDING_TEST_PHRASE_GLOBAL_RE =
  /\b(?:a\s+separate|an?\s+optional|the\s+separate|separate|another|additional|follow-?up|further|later|subsequent|future)\s+(?:[\w-]+\s+){0,5}(?:test|run|check|trial|study|experiment|measurement|benchmark|calibration|verification|validation|inspection|audit|probe|evaluation|procedure|assessment)\b/gi;

const PRIMARY_MEASUREMENT_CLAUSE_RE =
  /\b(?:primary|main|core|original|this\s+variant(?:'s)?)\s+(?:[\w-]+\s+){0,3}(?:measurement|test|run|check|trial|reading|count|result)\b/i;

const OTHER_MEASUREMENT_SUBJECT_RE =
  /\b(?:measurement|measurements|test|tests|run|runs|check|checks|trial|trials|reading|readings|count|counts|result|results|experiment|experiments|calibration|verification|variant|transfer)\b/i;

const PENDING_VARIANT_OUTCOME_RE =
  /\b(pending|not\s+(?:yet\s+)?(?:measured|tested|run|executed|performed|observed|verified|completed)|has\s+not\s+(?:yet\s+)?(?:taken\s+place|been\s+(?:measured|tested|run|executed|performed|observed|verified|completed)|run|occurred)|have\s+not\s+(?:yet\s+)?(?:measured|tested|run|observed)|unmeasured|untested|unverified|unobserved|to\s+be\s+(?:measured|tested|verified|run)|awaiting\s+(?:measurement|test|run|result|verification)|no\s+measurements?\s+yet|not\s+measured\s+yet|planned\s+(?:run|test|measurement))\b/i;

const NEGATED_RECONCILIATION_CLAUSE_RE =
  /\b(?:(?:not|never|no|neither|without|cannot|can't|couldn't|didn't|did\s+not|wasn't|was\s+not|weren't|were\s+not|haven't|have\s+not|hasn't|has\s+not|isn't|is\s+not|aren't|are\s+not|failed\s+to|unable\s+to)(?:\s+[a-z0-9'-]+){0,4}\s+(?:reconcil(?:ed|es|ing|iation)|resolv(?:ed|es|ing|ution)|correct(?:ed|es|ing|ion)|adjudicat(?:ed|es|ing|ion)|settl(?:ed|es|ing)|supersed(?:ed|es|ing)|recalibrat(?:ed|es|ing|ion))|unreconciled|unresolved|unsettled|unadjudicated|remains?\s+(?:unresolved|unreconciled|disputed|open|unsettled)|still\s+(?:unresolved|unreconciled|disputed|open|conflicting|unsettled))\b/i;

const CLAUSE_PREDICATE_HINT_RE =
  /\b(?:is|are|was|were|has|have|had|remains?|still|pending|reconciled|resolved|unreconciled|unresolved|measured|predicted|observed|recorded|completed|passed|failed|verified|unmeasured|untested|corrected|replaced|superseded|disputed|produced|yielded|gave|ran|aborted|discarded)\b/i;

function extractExplicitTrialIdMatches(
  text: string,
): { readonly index: number; readonly end: number; readonly id: string }[] {
  const out: { index: number; end: number; id: string }[] = [];
  for (const m of text.matchAll(EXPLICIT_TRIAL_ID_GLOBAL_RE)) {
    const index = m.index ?? 0;
    out.push({ index, end: index + m[0].length, id: m[1]!.toLowerCase() });
  }
  return out;
}

function extractExplicitTrialIds(text: string): string[] {
  return [...new Set(extractExplicitTrialIdMatches(text).map((m) => m.id))];
}

function resolveTrialIdAt(
  matches: readonly { readonly index: number; readonly end: number; readonly id: string }[],
  pos: number,
): string | null {
  if (matches.length === 0) return null;
  let nearestBefore: string | null = null;
  for (const m of matches) {
    if (m.index <= pos) {
      nearestBefore = m.id;
    } else {
      break;
    }
  }
  if (nearestBefore !== null) return nearestBefore;
  const distinctIds = new Set(matches.map((m) => m.id));
  return distinctIds.size === 1 ? matches[0]!.id : null;
}

/**
 * Splits a single sentence into coordinated sub-clauses ONLY when the left side already carries a
 * predicate/status verb (so coordinated clauses like "pulse readings were reconciled and the separate
 * thermal test remains unresolved", "In trial T7 we measured 2 cycles, and in trial T8 we measured 6 pulses",
 * or "This spindle measured 8 pulses over 2 cycles while another spindle measured 6 pulses over 2 cycles"
 * split cleanly, while compound noun phrases like "The pulse measurement and a separate endurance test
 * are both pending" stay intact!).
 */
function splitCoordinatedPredicateSubClauses(clause: string): string[] {
  const sepRe =
    /(?:,\s*(?:and|but|while|whereas|although|though|yet)\b\s*|\s+(?:and|but|while|whereas|although|though)\s+(?=(?:the|a|an|this|that|our|another|separate|other|prior|earlier|conflicting|remaining|primary|main|optional|follow-?up|in\b|on\b|for\b|trial\b|run\b)\b))/gi;
  const parts: string[] = [];
  let start = 0;
  for (const m of clause.matchAll(sepRe)) {
    const idx = m.index ?? -1;
    if (idx <= start) continue;
    const left = clause.slice(start, idx).trim();
    if (CLAUSE_PREDICATE_HINT_RE.test(left)) {
      parts.push(left);
      start = idx + m[0].length;
    }
  }
  const tail = clause.slice(start).trim();
  if (tail.length > 0) parts.push(tail);
  return parts.length > 0 ? parts : [clause];
}

function hasPredictedVsMeasuredNumericMismatch(outcome: string): boolean {
  const predRe =
    /\b(?:predicted|expected|forecast(?:ed)?|projected|estimated)\s+(?:(?:a|the)\s+)?(?:(?:total|count|value)\s+(?:of|was|is)\s+|to\s+be\s+)?(\d+(?:\.\d+)?)\s+([a-zA-Z_][a-zA-Z0-9_-]*)/gi;
  const measRe =
    /\b(?:measured|observed|recorded|registered|counted|obtained|(?:was|were)\s+actually|actual(?:ly)?\s+(?:yielded|produced|gave|was|were|count\s+was|total\s+was)?)\s+(?:(?:a|the)\s+)?(?:(?:total|count|value)\s+(?:of|was|is)\s+|to\s+be\s+)?(\d+(?:\.\d+)?)\s+([a-zA-Z_][a-zA-Z0-9_-]*)/gi;

  // Match predicted vs measured counts per (trialId, unit) — preserving explicit trial identities
  // (e.g. trial T1 vs trial T2) regardless of receipt arrival order, while pairing unnamed sequential
  // intervals chronologically per unit!
  const mainClauses = splitClauses(outcome)
    .flatMap((c) => splitCoordinatedPredicateSubClauses(c))
    .filter((c) => !SEPARATE_PENDING_TEST_CLAUSE_RE.test(c) && !UNRELATED_OBJECT_CLAUSE_RE.test(c));
  const pendingPredByKey = new Map<string, number[]>();
  const pendingMeasByKey = new Map<string, number[]>();
  const namedTrialsByUnit = new Map<string, Set<string>>();

  for (const clause of mainClauses) {
    const trialMatches = extractExplicitTrialIdMatches(clause);
    const events: {
      index: number;
      role: "predicted" | "measured";
      value: number;
      unit: string;
      trialId: string | null;
    }[] = [];
    for (const m of clause.matchAll(predRe)) {
      const value = Number(m[1]);
      const unit = normalizeUnit(m[2]!);
      if (Number.isFinite(value) && unit.length > 0) {
        const index = m.index ?? 0;
        events.push({
          index,
          role: "predicted",
          value,
          unit,
          trialId: resolveTrialIdAt(trialMatches, index),
        });
      }
    }
    for (const m of clause.matchAll(measRe)) {
      const value = Number(m[1]);
      const unit = normalizeUnit(m[2]!);
      if (Number.isFinite(value) && unit.length > 0) {
        const index = m.index ?? 0;
        events.push({
          index,
          role: "measured",
          value,
          unit,
          trialId: resolveTrialIdAt(trialMatches, index),
        });
      }
    }
    events.sort((a, b) => a.index - b.index);

    for (const ev of events) {
      if (ev.trialId !== null) {
        const seen = namedTrialsByUnit.get(ev.unit) ?? new Set<string>();
        seen.add(ev.trialId);
        namedTrialsByUnit.set(ev.unit, seen);
      }
      const queueKey = ev.trialId !== null ? `trial:${ev.trialId}::${ev.unit}` : `anon::${ev.unit}`;
      const preds = pendingPredByKey.get(queueKey) ?? [];
      const meass = pendingMeasByKey.get(queueKey) ?? [];
      if (ev.role === "predicted") {
        if (meass.length > 0) {
          const matchedMeas = meass.shift()!;
          if (Math.abs(ev.value - matchedMeas) >= 1e-9) return true;
        } else {
          preds.push(ev.value);
          pendingPredByKey.set(queueKey, preds);
        }
      } else {
        if (preds.length > 0) {
          const matchedPred = preds.shift()!;
          if (Math.abs(matchedPred - ev.value) >= 1e-9) return true;
        } else {
          meass.push(ev.value);
          pendingMeasByKey.set(queueKey, meass);
        }
      }
    }
  }

  // Single-named-trial fallback: if an outcome names ONLY ONE trial on its prediction line
  // (e.g. "For trial T1 we predicted 30 pulses.\nThe counter measured 27 pulses.") and omits the
  // trial label on the measured line, still pair them cleanly without ever guessing across >=2 trials!
  for (const [unit, trialSet] of namedTrialsByUnit.entries()) {
    if (trialSet.size !== 1) continue;
    const onlyTrial = [...trialSet][0]!;
    const trialKey = `trial:${onlyTrial}::${unit}`;
    const anonKey = `anon::${unit}`;
    const tPreds = pendingPredByKey.get(trialKey) ?? [];
    const aMeass = pendingMeasByKey.get(anonKey) ?? [];
    while (tPreds.length > 0 && aMeass.length > 0) {
      if (Math.abs(tPreds.shift()! - aMeass.shift()!) >= 1e-9) return true;
    }
    const aPreds = pendingPredByKey.get(anonKey) ?? [];
    const tMeass = pendingMeasByKey.get(trialKey) ?? [];
    while (aPreds.length > 0 && tMeass.length > 0) {
      if (Math.abs(aPreds.shift()! - tMeass.shift()!) >= 1e-9) return true;
    }
  }
  return false;
}

export function isRefutedVariantOutcome(outcome: string): boolean {
  if (!outcome || outcome.trim().length === 0) return false;
  if (hasPredictedVsMeasuredNumericMismatch(outcome)) return true;
  const clauses = splitClauses(outcome);
  const failureTermRe =
    /\b(fail(?:ed|s|ure)?|refut(?:ed|es|ing)|contradict(?:ed|s|ing)?|mismatch(?:es|ed)?|discrepanc(?:y|ies)|differed|wrong|incorrect|broke|invalid|counterexample)\b/gi;
  for (const clause of clauses) {
    for (const m of clause.matchAll(failureTermRe)) {
      const prefix = clause.slice(0, m.index ?? 0);
      // Do NOT treat explicit negations like "No mismatch was observed", "without failure",
      // "did not fail", "zero errors", "not wrong" as refutations!
      if (
        /\b(?:no|without|zero|never|not|neither|didn't|did\s+not|wasn't|was\s+not|were\s+not|none)\s+(?:a\s+|an\s+|any\s+)?(?:\w+\s+(?:or|nor)\s+)?$/i.test(
          prefix,
        )
      ) {
        continue;
      }
      return true;
    }
  }
  return false;
}

export function isPendingOrUnmeasuredVariantOutcome(outcome: string): boolean {
  if (!outcome || outcome.trim().length === 0) return true;
  const clauses = splitClauses(outcome);
  for (const clause of clauses) {
    for (const subClause of splitCoordinatedPredicateSubClauses(clause)) {
      if (!PENDING_VARIANT_OUTCOME_RE.test(subClause)) continue;
      // Exempt a pending clause ONLY when a separate/optional follow-up test is its SOLE subject
      // (e.g. "A separate 24-hour endurance test is pending."). If removing the separate-test phrase
      // leaves another measurement/test subject or "both"/"neither" (e.g. "The pulse measurement and
      // a separate endurance test are both pending."), the primary measurement IS pending!
      if (SEPARATE_PENDING_TEST_CLAUSE_RE.test(subClause)) {
        const withoutSeparate = subClause.replace(SEPARATE_PENDING_TEST_PHRASE_GLOBAL_RE, " ");
        if (
          !PRIMARY_MEASUREMENT_CLAUSE_RE.test(subClause) &&
          !OTHER_MEASUREMENT_SUBJECT_RE.test(withoutSeparate)
        ) {
          continue;
        }
      }
      return true;
    }
  }
  return false;
}

function isExplicitRateCorrection(
  clauses: readonly string[],
  wrongRate: number | undefined,
  outputUnit: string,
  inputUnit: string,
): boolean {
  if (wrongRate !== undefined) return true;
  const measurementNoun =
    "(?:readings?|measurements?|rates?|values?|settings?|counts?|runs?|results?|numbers?|estimates?|conversions?|ratios?|" +
    `${outputUnit}s?|${inputUnit}s?)`;
  const targetUnitRe = new RegExp(`\\b(?:${outputUnit}s?|${inputUnit}s?)\\b`, "i");
  const priorTargetedRe = new RegExp(
    `\\b(?:earlier|prior|previous|old|former|initial|conflicting)\\s+${measurementNoun}\\b.*\\b(?:wrong|incorrect|outdated|mistaken|miscalibrat(?:ed|ion)|corrected|replaced|superseded|invalid|stale|inaccurate|fixed)\\b`,
    "i",
  );
  const verbTargetedRe = new RegExp(
    `\\b(?:corrected|updated?|changed?|replaced?|fixed|reconciled|recalibrated)\\s+(?:the\\s+)?(?:earlier\\s+|prior\\s+|previous\\s+|old\\s+)?${measurementNoun}\\b`,
    "i",
  );
  const passiveTargetedRe = new RegExp(
    `\\b${measurementNoun}\\s+(?:were|was|have\\s+been|has\\s+been|is|are)\\s+(?:corrected|updated|changed|replaced|reconciled|recalibrated|wrong|outdated|miscalibrated|superseded)\\b`,
    "i",
  );
  const outdatedNounRe = new RegExp(
    `\\b(?:outdated|wrong(?:ly)?|mistaken(?:ly)?)\\s+${measurementNoun}\\b`,
    "i",
  );

  let explicitlyUnreconciled = false;
  let explicitlyUnreconciledForTarget = false;
  let hasAffirmativeTargetReconciliation = false;
  let hasAffirmativeGenericReconciliation = false;
  let hasWeakActually = false;

  for (const clause of clauses) {
    for (const subClause of splitCoordinatedPredicateSubClauses(clause)) {
      // Ignore separate/unrelated test or calibration status (e.g. "A separate thermal test remains
      // unresolved" or "Only the separate thermal calibration was reconciled") so it neither
      // adjudicates nor blocks reconciliation of the target rate readings!
      if (
        SEPARATE_PENDING_TEST_CLAUSE_RE.test(subClause) ||
        UNRELATED_OBJECT_CLAUSE_RE.test(subClause)
      ) {
        continue;
      }
      const mentionsTargetUnit = targetUnitRe.test(subClause);
      // An explicit statement that conflicting readings were NEVER / have NOT been reconciled
      // must NEVER be treated as an affirmative adjudication!
      if (NEGATED_RECONCILIATION_CLAUSE_RE.test(subClause)) {
        explicitlyUnreconciled = true;
        if (mentionsTargetUnit) explicitlyUnreconciledForTarget = true;
        continue;
      }
      const isStrongAffirmative =
        /^(?:correction|reconcil(?:e|ed|iation)|resolved|override|supersede)\s*:/i.test(subClause) ||
        /\b(?:instead\s+of|no\s+longer|not\s+\d)\b/i.test(subClause) ||
        /\b(?:miscalibrat(?:ed|ion)|recalibrat(?:ed|ion)|reconcil(?:ed|es|ing|iation)|supersed(?:ed|es|ing)|overrid(?:e|es|ing|den))\b/i.test(
          subClause,
        ) ||
        priorTargetedRe.test(subClause) ||
        verbTargetedRe.test(subClause) ||
        passiveTargetedRe.test(subClause) ||
        outdatedNounRe.test(subClause) ||
        (!CLERICAL_CORRECTION_SUBJECT_RE.test(subClause) &&
          /\b(?:updated?|changed?|corrected|recalibrated|set)\s+(?:it\s+|the\s+\w+\s+)?to\s+\d/i.test(
            subClause,
          ));
      if (isStrongAffirmative) {
        if (mentionsTargetUnit) hasAffirmativeTargetReconciliation = true;
        else hasAffirmativeGenericReconciliation = true;
      } else if (/\bactually\b/i.test(subClause)) {
        hasWeakActually = true;
      }
    }
  }
  if (hasAffirmativeTargetReconciliation) return true;
  if (explicitlyUnreconciledForTarget) return false;
  if (hasAffirmativeGenericReconciliation) return true;
  return !explicitlyUnreconciled && hasWeakActually;
}

export const RESTATEMENT_TEXT_RE =
  /\b(restatement|restate|repeat(?:ed|ing)?|quot(?:e|ed|ing|ation)|same\s+measurement)\b/i;

const REFUTED_OUTCOME_RE =
  /\b(fail(?:ed|s|ure)?|refut(?:ed|es|ing)|contradict(?:ed|s|ing)?|mismatch|differed|wrong|incorrect|broke|invalid|counterexample)\b/i;

const STOPWORD_TOKENS = new Set([
  "the", "this", "that", "these", "those", "with", "from", "into", "about", "what", "when",
  "where", "which", "have", "has", "had", "were", "was", "are", "for", "only", "many", "how",
  "rig", "mode", "setting", "used", "total", "measured", "does", "there", "each", "every",
]);

export function normalizeUnit(raw: string): string {
  const lower = raw.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "");
  if (lower.length <= 2) return lower;
  if (lower.endsWith("ies") && lower.length > 4) {
    return `${lower.slice(0, -3)}y`;
  }
  if (/(ches|shes|xes|zes)$/.test(lower) && lower.length > 4) {
    return lower.slice(0, -2);
  }
  if (lower.endsWith("s") && !lower.endsWith("ss") && !lower.endsWith("us") && !lower.endsWith("is")) {
    return lower.slice(0, -1);
  }
  return lower;
}

export function tokenizeContent(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_-]+/)
    .filter((w) => w.length >= 3 && !STOPWORD_TOKENS.has(w));
}

function splitClauses(text: string): string[] {
  return text
    .split(/(?:[.!?;]\s+|\n+|,\s+(?=(?:but|however|whereas|while|instead|not|don't|do not)\b))/i)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

const OPERATING_CONDITION_NEGATION_STRIP_RE =
  /\b(?:only\s+)?(?:without|outside|not\s+in|not\s+using|when\s+not\s+in|before|until|in|with|under|during|when(?:\s+(?:in|using|on))?|while(?:\s+in)?|if(?:\s+in)?|for|on|at)\s+(?:the\s+)?[a-z0-9_-]+(?:\s+[a-z0-9_-]+)?\s+(?:mode|regime|state|profile|bench|configuration|config|stage|phase|environment|channel|setting|shaft|spindle|rig|station|line|unit|chamber)\s+(?:(?:(?:is|are|was|were)\s+not(?:\s+yet)?|(?:has|have)\s+not(?:\s+yet)?\s+been|(?:isn't|aren't|wasn't|weren't)(?:\s+yet)?|(?:hasn't|haven't)(?:\s+yet)?\s+been)\s+(?:enabled|active|selected|engaged|turned\s+on|on|running|set)|(?:(?:is|are|was|were|has\s+been|have\s+been)\s+)?(?:disabled|inactive|off|disengaged|turned\s+off|bypassed|excluded|unselected))\b/gi;

function isNegatedRateClause(clause: string): boolean {
  // Strip negated operating-condition qualifiers (e.g. "Only when quiet mode is not enabled")
  // so condition negation NEVER misclassifies the clause's positive rate as a wrong/negated rate!
  const withoutConditionNegation = clause.replace(OPERATING_CONDITION_NEGATION_STRIP_RE, " ");
  return /\b(not|no longer|instead of|rather than|old setting was|previously used|don't use|do not use|wrongly used|mistakenly used)\b/i.test(
    withoutConditionNegation,
  );
}

/**
 * Extracts an operating mode or qualifying physical condition from natural text (general across
 * modes/regimes/benches/states, e.g., "Only in quiet mode", "in fast mode", "on the overheated shaft").
 * Returns `null` for unconditional statements ("on this rig").
 */
export function extractOperatingCondition(text: string): ExtractedOperatingCondition | null {
  const strictOnly =
    /\bonly\s+(?:in|with|without|outside|under|during|when|while|if|for|on|at|before|until|not\s+in)\b/i.test(
      text,
    );

  // Pattern 1: "... [without|outside|not in|before|until|in|with|...] <qualifier> mode|regime|... [polarity]"
  const modeMatch =
    /\b(?:only\s+)?(without|outside|not\s+in|not\s+using|when\s+not\s+in|before|until|in|with|under|during|when(?:\s+(?:in|using|on))?|while(?:\s+in)?|if(?:\s+in)?|for|on|at)\s+(?:the\s+)?([a-z0-9_-]+(?:\s+[a-z0-9_-]+)?)\s+(mode|regime|state|profile|bench|configuration|config|stage|phase|environment|channel|setting)(?:(?:\s+((?:(?:is|are|was|were)\s+not(?:\s+yet)?|(?:has|have)\s+not(?:\s+yet)?\s+been|(?:isn't|aren't|wasn't|weren't)(?:\s+yet)?|(?:hasn't|haven't)(?:\s+yet)?\s+been)\s+(?:enabled|active|selected|engaged|turned\s+on|on|running|set)|(?:(?:is|are|was|were|has\s+been|have\s+been)\s+)?(?:disabled|inactive|off|disengaged|turned\s+off|bypassed|excluded|unselected)|(?:not\s+(?:enabled|active|selected|engaged|turned\s+on|on|running|set))))|(?:\s+(?:(?:is|are|was|were|has\s+been|have\s+been)\s+)?(enabled|active|selected|engaged|turned\s+on|on|running)))?\b/i.exec(
      text,
    );
  if (modeMatch) {
    const prep = modeMatch[1]!.trim().toLowerCase();
    const rawAdj = modeMatch[2]!.trim().toLowerCase();
    const noun = modeMatch[3]!.trim().toLowerCase();
    const negatedSuffix = (modeMatch[4] ?? "").trim().toLowerCase();
    if (!["this", "that", "the", "a", "an", "any", "each", "every"].includes(rawAdj)) {
      const isTemporalBefore = /^(?:before|until)$/.test(prep);
      const negativePrefix = /^(?:without|outside|not\s+in|not\s+using|when\s+not\s+in)$/.test(prep);
      const suffixIsDisabled = negatedSuffix.length > 0;
      // Temporal `before`/`until` inverts the target state's polarity:
      // - "before quiet mode is enabled"  -> NOT enabled (`:disabled`)
      // - "before quiet mode is disabled" -> STILL enabled (NOT `:disabled`)!
      const isDisabled = isTemporalBefore
        ? !suffixIsDisabled
        : negativePrefix || suffixIsDisabled;
      const baseLabel = `${rawAdj} ${noun}`;
      const baseKey = baseLabel.replace(/\s+/g, "_");
      const conditionLabel = isDisabled ? `${baseLabel} disabled` : baseLabel;
      const conditionKey = isDisabled ? `${baseKey}:disabled` : baseKey;
      const tokens = Array.from(new Set([...tokenizeContent(conditionLabel), conditionKey]));
      return { conditionKey, conditionLabel, strictOnly, tokens };
    }
  }

  // Pattern 2: "... [without|not on|before|until|on|at|with|...] [the] <state-adjective> shaft|spindle|rig|bench|station|line|unit"
  const stateDeviceMatch =
    /\b(?:only\s+)?(without|outside|not\s+on|not\s+at|before|until|on|at|with|for|under|in)\s+(?:the\s+)?(overheated|cold|warm|hot|wet|dry|calibrated|uncalibrated|high-speed|low-speed|quiet|fast|slow|backup|secondary|primary)\s+(shaft|spindle|rig|bench|station|line|unit|chamber)(?:(?:\s+((?:(?:is|are|was|were)\s+not(?:\s+yet)?|(?:has|have)\s+not(?:\s+yet)?\s+been|(?:isn't|aren't|wasn't|weren't)(?:\s+yet)?|(?:hasn't|haven't)(?:\s+yet)?\s+been)\s+(?:enabled|active|engaged|turned\s+on|on|running)|(?:(?:is|are|was|were|has\s+been|have\s+been)\s+)?(?:disabled|inactive|off)|(?:not\s+(?:enabled|active|engaged|turned\s+on|on|running))))|(?:\s+(?:(?:is|are|was|were|has\s+been|have\s+been)\s+)?(enabled|active|on)))?\b/i.exec(
      text,
    );
  if (stateDeviceMatch) {
    const prep = stateDeviceMatch[1]!.trim().toLowerCase();
    const negatedSuffix = (stateDeviceMatch[4] ?? "").trim().toLowerCase();
    const isTemporalBefore = /^(?:before|until)$/.test(prep);
    const suffixIsDisabled = negatedSuffix.length > 0;
    const isDisabled = isTemporalBefore
      ? !suffixIsDisabled
      : /^(?:without|outside|not\s+on|not\s+at)$/.test(prep) || suffixIsDisabled;
    const baseLabel = `${stateDeviceMatch[2]!.toLowerCase()} ${stateDeviceMatch[3]!.toLowerCase()}`;
    const baseKey = baseLabel.replace(/\s+/g, "_");
    const conditionLabel = isDisabled ? `${baseLabel} disabled` : baseLabel;
    const conditionKey = isDisabled ? `${baseKey}:disabled` : baseKey;
    const tokens = Array.from(new Set([...tokenizeContent(conditionLabel), conditionKey]));
    return { conditionKey, conditionLabel, strictOnly, tokens };
  }

  // Pattern 3 (conservative fallback): an explicit "only <prep> <qualifier>" restriction must NEVER
  // silently degrade into an unconditional rule, AND must preserve negative polarity words!
  if (strictOnly) {
    const onlyFallback =
      /\bonly\s+(without|outside|not\s+in|in|with|under|during|when|while|if|for|on|at)\s+(?:the\s+)?([^,.;?!]+)/i.exec(text);
    if (onlyFallback) {
      const prep = onlyFallback[1]!.toLowerCase();
      const negativePrefix = /^(?:without|outside|not\s+in)$/.test(prep);
      const rawClause = onlyFallback[2]!.toLowerCase();
      const negativeInClause = /\b(?:disabled|inactive|off|disengaged|turned\s+off|not)\b/i.test(rawClause);
      const isDisabled = negativePrefix || negativeInClause;
      const cleaned = rawClause
        .replace(/\b(?:enabled|active|selected|engaged|turned\s+on|set|running|disabled|inactive|off|disengaged|turned\s+off|is|not)\b/gi, "")
        .replace(/\s+/g, " ")
        .trim();
      if (cleaned.length > 0) {
        const baseKey = cleaned.replace(/[^a-z0-9]+/g, "_").replace(/^_+|_+$/g, "");
        if (baseKey.length > 0) {
          const conditionKey = isDisabled ? `${baseKey}:disabled` : baseKey;
          const conditionLabel = isDisabled ? `${cleaned} disabled` : cleaned;
          const tokens = Array.from(new Set([...tokenizeContent(conditionLabel), conditionKey]));
          return { conditionKey, conditionLabel, strictOnly: true, tokens };
        }
      }
    }
  }

  return null;
}

/**
 * General multiplicative unit-rate extractor with explicit epistemic status, arithmetic self-consistency,
 * and operating condition extraction.
 */
export function extractLinearRateFromText(text: string): ExtractedLinearRate | null {
  if (hasUncoveredQuantitativeText(text)) {
    return null;
  }
  const clauses = splitClauses(text);
  let confirmed: {
    rate: number;
    outputUnit: string;
    inputUnit: string;
    inQuestionClause: boolean;
    clause: string;
  } | null = null;
  let wrongRate: number | undefined;

  const perPattern =
    /(\d+(?:\.\d+)?)\s+([a-zA-Z_][a-zA-Z0-9_-]*)\s*(?:per|\/|for each|for every|in each|in every|in a)\s+(?:1\s+|one\s+|a\s+|an\s+)?([a-zA-Z_][a-zA-Z0-9_-]*)/gi;
  const eachPattern =
    /\b(?:each|every|one|1)\s+([a-zA-Z_][a-zA-Z0-9_-]*)\s+(?:has|contains|produces|yields|takes|equals|gives|requires|uses|is)\s+(\d+(?:\.\d+)?)\s+([a-zA-Z_][a-zA-Z0-9_-]*)/gi;

  const nonNegatedClausesWithoutRate: string[] = [];

  for (const clause of clauses) {
    const negated = isNegatedRateClause(clause);
    const inQuestionClause = /\?\s*$/.test(clause) || /^(?:could|might|would|can|does|is|what if)\b/i.test(clause);
    const matches: { rate: number; outputUnit: string; inputUnit: string }[] = [];

    for (const m of clause.matchAll(perPattern)) {
      const rate = Number(m[1]);
      const outputUnit = normalizeUnit(m[2]!);
      const inputUnit = normalizeUnit(m[3]!);
      if (Number.isFinite(rate) && outputUnit.length > 0 && inputUnit.length > 0 && outputUnit !== inputUnit) {
        matches.push({ rate, outputUnit, inputUnit });
      }
    }
    for (const m of clause.matchAll(eachPattern)) {
      const inputUnit = normalizeUnit(m[1]!);
      const rate = Number(m[2]);
      const outputUnit = normalizeUnit(m[3]!);
      if (Number.isFinite(rate) && outputUnit.length > 0 && inputUnit.length > 0 && outputUnit !== inputUnit) {
        matches.push({ rate, outputUnit, inputUnit });
      }
    }

    for (const hit of matches) {
      if (negated) {
        wrongRate = hit.rate;
      } else {
        confirmed = { ...hit, inQuestionClause, clause };
      }
    }

    if (!negated) {
      const stripped = clause.replace(perPattern, " ").replace(eachPattern, " ");
      nonNegatedClausesWithoutRate.push(stripped);
    }
  }

  if (!confirmed) return null;

  // Detect witnessed check measurement AND check arithmetic consistency against the stated nominal rate!
  // E.g. "3 pulses per cycle. The measured total for those 2 cycles was 6 pulses." -> consistent witness (2*3=6).
  // E.g. "3 pulses per cycle. The measured total for those 2 cycles was 8 pulses." -> arithmetic contradiction (2*3!=8)!
  let witnessedInput: number | undefined;
  let witnessedOutput: number | undefined;
  let hasArithmeticContradiction = false;
  let contradictoryCheck: string | null = null;

  const condition = extractOperatingCondition(text);

  // Extract ONLY trial IDs that are actually invalidated (excluding replacement trials introduced
  // via "aborted and replaced by trial T8", "Trial T8 replaced the aborted trial T7", OR finished/
  // distinct trials mentioned in temporal/contrastive clauses such as "Trial T7 was aborted after
  // trial T8 completed" or "After trial T8 completed, trial T7 was aborted").
  const extractInvalidatedTrialIds = (clauseText: string): string[] => {
    let scoped = clauseText
      .replace(
        /\b(?:(?:and|then)\s+)?(?:was\s+|were\s+)?(?:replaced|superseded|substituted|followed|re-?run|repeated|redone)\s+(?:by|with|as|in)\b[\s\S]*$/i,
        "",
      )
      .replace(
        /\b(?:and|then)\s+(?:we\s+)?(?:switched\s+to|ran|used|started)\s+(?:trial|run|test|sample|experiment|measurement|batch|pass)\s*(?:#|no\.?\s*)?[a-z]*\d+[a-z0-9_-]*[\s\S]*$/i,
        "",
      )
      .replace(
        /^\s*(?:trial|run|test|sample|experiment|measurement|batch|pass)\s*(?:#|no\.?\s*)?[a-z]*\d+[a-z0-9_-]*\s+(?:replaced|superseded|substituted(?:\s+for)?)\s+/i,
        "",
      );
    // Strip leading temporal clause ("After trial T8 completed, trial T7 was aborted") when the
    // remainder carries the invalidation predicate.
    const leadingSub = /^\s*(?:after|before|while|when|once|since|until|unlike|whereas|although|though)\b[^,;]*[,;]\s*([\s\S]+)$/i.exec(
      scoped,
    );
    if (leadingSub && INVALID_WITNESS_CLAUSE_RE.test(leadingSub[1]!)) {
      scoped = leadingSub[1]!;
    }
    // Strip trailing temporal/contrastive subordinate clause ("Trial T7 was aborted after trial T8 completed")
    // when the left side already carries the invalidation predicate.
    const trailingSub = /^([\s\S]+?)\s+\b(?:after|before|while|when|once|since|until|as|whereas|although|though|unlike|instead\s+of|rather\s+than)\b[\s\S]*$/i.exec(
      scoped,
    );
    if (trailingSub && INVALID_WITNESS_CLAUSE_RE.test(trailingSub[1]!)) {
      scoped = trailingSub[1]!;
    }
    scoped = scoped.trim();
    return scoped.length > 0 ? extractExplicitTrialIds(scoped) : [];
  };

  const isPredictedQuantityAt = (clauseText: string, startIdx: number, endIdx: number): boolean => {
    const suffix = clauseText.slice(endIdx);
    if (PASSIVE_PREDICTION_SUFFIX_RE.test(suffix)) {
      return true;
    }
    const prefix = clauseText.slice(0, startIdx);
    let lastPredEnd = -1;
    for (const m of prefix.matchAll(PREDICTION_VERB_GLOBAL_RE)) {
      const end = (m.index ?? 0) + m[0].length;
      if (end > lastPredEnd) lastPredEnd = end;
    }
    if (lastPredEnd < 0) return false;
    let lastObsEnd = -1;
    for (const m of prefix.matchAll(ACTUAL_OBSERVATION_VERB_GLOBAL_RE)) {
      const end = (m.index ?? 0) + m[0].length;
      if (end > lastObsEnd) lastObsEnd = end;
    }
    return lastPredEnd > lastObsEnd;
  };

  // Scan ONLY non-predicted (actually observed/stated) measurement tokens in a clause, tagging each
  // token with its bound explicit trial ID (if any) so mixed sentences NEVER fabricate a witnessed
  // conversion from a predicted output OR stitch two differently-named trials together!
  const scanClauseTokens = (
    clauseText: string,
  ): { value: number; unit: string; trialId: string | null }[] => {
    const trialMatches = extractExplicitTrialIdMatches(clauseText);
    const tokens: { value: number; unit: string; trialId: string | null }[] = [];
    for (const m of clauseText.matchAll(/(\d+(?:\.\d+)?)\s+([a-zA-Z_][a-zA-Z0-9_-]*)/g)) {
      const value = Number(m[1]);
      const unit = normalizeUnit(m[2]!);
      if (unit !== confirmed!.inputUnit && unit !== confirmed!.outputUnit) continue;
      const startIdx = m.index ?? 0;
      const endIdx = startIdx + m[0].length;
      if (isPredictedQuantityAt(clauseText, startIdx, endIdx)) continue;
      tokens.push({ value, unit, trialId: resolveTrialIdAt(trialMatches, startIdx) });
    }
    return tokens;
  };

  const scanClausePairs = (clauseText: string): { inVal: number; outVal: number }[] => {
    // Pair adjacent non-predicted measurement tokens belonging to (inputUnit, outputUnit)
    // sequentially — NEVER pairing two tokens bound to DIFFERENT explicit trial IDs!
    const pairs: { inVal: number; outVal: number }[] = [];
    const relevantTokens = scanClauseTokens(clauseText);

    let i = 0;
    while (i + 1 < relevantTokens.length) {
      const a = relevantTokens[i]!;
      const b = relevantTokens[i + 1]!;
      if (a.trialId !== null && b.trialId !== null && a.trialId !== b.trialId) {
        i += 1;
        continue;
      }
      if (a.unit === confirmed!.inputUnit && b.unit === confirmed!.outputUnit && a.value > 0) {
        pairs.push({ inVal: a.value, outVal: b.value });
        i += 2;
      } else if (a.unit === confirmed!.outputUnit && b.unit === confirmed!.inputUnit && b.value > 0) {
        pairs.push({ inVal: b.value, outVal: a.value });
        i += 2;
      } else {
        i += 1;
      }
    }
    return pairs;
  };

  const applyWitnessOrContradictionPair = (inVal: number, outVal: number) => {
    if (inVal > 0 && Math.abs(inVal * confirmed!.rate - outVal) >= 1e-9) {
      hasArithmeticContradiction = true;
      contradictoryCheck = `${inVal} ${confirmed!.inputUnit}s measured ${outVal} ${confirmed!.outputUnit}s (nominal rate ${confirmed!.rate} predicts ${inVal * confirmed!.rate})`;
    } else if (inVal !== 1 && Math.abs(inVal * confirmed!.rate - outVal) < 1e-9) {
      witnessedInput = inVal;
      witnessedOutput = outVal;
    }
  };

  // Pre-scan for any trial/run IDs explicitly aborted, lost, or discarded anywhere in the text
  // (excluding valid replacement/completed trials) so trial-wide invalidation excludes ONLY the
  // invalidated trial across all clauses!
  const invalidatedTrialIds = new Set<string>();
  for (const clauseText of nonNegatedClausesWithoutRate) {
    if (INVALID_WITNESS_CLAUSE_RE.test(clauseText)) {
      for (const tid of extractInvalidatedTrialIds(clauseText)) {
        invalidatedTrialIds.add(tid);
      }
    }
  }

  // Track single-unit counts explicitly attributed to a named trial/run ID (e.g. "trial T7")
  // so cross-sentence input/output measurements sharing the SAME valid trial ID are faithfully paired,
  // while unattributed, predicted, invalidated, unrelated-object, or differently-numbered trials NEVER stitch!
  const trialInputs = new Map<string, number>();
  const trialOutputs = new Map<string, number>();

  for (const rawClauseText of nonNegatedClausesWithoutRate) {
    if (INVALID_WITNESS_CLAUSE_RE.test(rawClauseText)) continue;
    for (const clauseText of splitCoordinatedPredicateSubClauses(rawClauseText)) {
      if (INVALID_WITNESS_CLAUSE_RE.test(clauseText)) continue;
      if (UNRELATED_OBJECT_CLAUSE_RE.test(clauseText)) continue;
      if (
        PREDICTION_ONLY_CLAUSE_RE.test(clauseText) &&
        !ACTUAL_OBSERVATION_VERB_GLOBAL_RE.test(clauseText)
      ) {
        ACTUAL_OBSERVATION_VERB_GLOBAL_RE.lastIndex = 0;
        continue;
      }
      ACTUAL_OBSERVATION_VERB_GLOBAL_RE.lastIndex = 0;
      const trialIds = extractExplicitTrialIds(clauseText);
      if (trialIds.some((tid) => invalidatedTrialIds.has(tid))) continue;

      const clauseCondition = extractOperatingCondition(clauseText);
      if (
        clauseCondition !== null &&
        condition !== null &&
        clauseCondition.conditionKey !== condition.conditionKey
      ) {
        continue;
      }
      const pairs = scanClausePairs(clauseText);
      if (pairs.length > 0) {
        for (const { inVal, outVal } of pairs) {
          applyWitnessOrContradictionPair(inVal, outVal);
        }
        continue;
      }
      if (trialIds.length === 1) {
        const trialId = trialIds[0]!;
        const tokens = scanClauseTokens(clauseText);
        if (tokens.length === 1) {
          const tok = tokens[0]!;
          if (tok.unit === confirmed.inputUnit && tok.value > 0) {
            trialInputs.set(trialId, tok.value);
          } else if (tok.unit === confirmed.outputUnit) {
            trialOutputs.set(trialId, tok.value);
          }
        }
      }
    }
  }

  for (const [trialId, inVal] of trialInputs.entries()) {
    if (invalidatedTrialIds.has(trialId)) continue;
    const outVal = trialOutputs.get(trialId);
    if (outVal !== undefined) {
      applyWitnessOrContradictionPair(inVal, outVal);
    }
  }

  const hasWitness = witnessedInput !== undefined && witnessedOutput !== undefined && !hasArithmeticContradiction;
  const isHypothesis =
    EXPLICIT_NO_MEASUREMENT_RE.test(text) ||
    TENTATIVE_CLAUSE_RE.test(confirmed.clause) ||
    (!hasWitness && (TENTATIVE_CLAUSE_RE.test(text) || confirmed.inQuestionClause));
  const isExplicitCorrection = isExplicitRateCorrection(
    clauses,
    wrongRate,
    confirmed.outputUnit,
    confirmed.inputUnit,
  );

  return {
    rate: confirmed.rate,
    outputUnit: confirmed.outputUnit,
    inputUnit: confirmed.inputUnit,
    wrongRate,
    witnessedInput,
    witnessedOutput,
    condition,
    isHypothesis,
    hasArithmeticContradiction,
    contradictoryCheck,
    isExplicitCorrection,
  };
}

export function parseLinearRateQuestion(question: string): {
  readonly askedOutputUnit: string;
  readonly inputValue: number;
  readonly inputUnit: string;
  readonly condition: ExtractedOperatingCondition | null;
} | null {
  const outputMatch =
    /\bhow many\s+([a-zA-Z_][a-zA-Z0-9_-]*)/i.exec(question) ??
    /\b(?:compute|calculate|find|total|what is the)\s+(?:the\s+)?(?:number of\s+|total\s+)?([a-zA-Z_][a-zA-Z0-9_-]*)/i.exec(
      question,
    );
  if (!outputMatch) return null;
  const askedOutputUnit = normalizeUnit(outputMatch[1]!);
  const condition = extractOperatingCondition(question);

  for (const m of question.matchAll(/(\d+(?:\.\d+)?)\s+([a-zA-Z_][a-zA-Z0-9_-]*)/g)) {
    const inputValue = Number(m[1]);
    const inputUnit = normalizeUnit(m[2]!);
    if (Number.isFinite(inputValue) && inputUnit.length > 0 && inputUnit !== askedOutputUnit) {
      return { askedOutputUnit, inputValue, inputUnit, condition };
    }
  }
  return null;
}

export function parseShortestWindowQuestion(question: string): {
  readonly values: readonly number[];
  readonly target: number;
} | null {
  const arrMatch = /\[\s*(-?\d+(?:\s*,\s*-?\d+)*)\s*\]/.exec(question);
  const targetMatch = /\b(?:target|sum\s*>=?|reaching)\s*(?:=|is|of)?\s*(-?\d+)/i.exec(question);
  if (!arrMatch || !targetMatch) return null;
  const values = arrMatch[1]!.split(",").map((s) => Number(s.trim()));
  const target = Number(targetMatch[1]);
  if (values.some((v) => !Number.isFinite(v)) || !Number.isFinite(target)) return null;
  return { values, target };
}
