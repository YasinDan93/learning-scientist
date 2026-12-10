import type { DurableScope, NoteValidity } from "../store/types.ts";

export type ExtractionSignalKind =
  | "explicit_correction"
  | "convergence"
  | "friction"
  | "verified_success"
  | "variant_solved"
  | "paraphrase"
  | "assisted_reuse"
  | "sarcasm"
  | "brevity"
  | "silence"
  | "exploratory_ab";

export interface ExtractionSignal {
  readonly signalId: string;
  readonly kind: ExtractionSignalKind;
  readonly projectNamespace: string;
  readonly scope: DurableScope;
  readonly claimKey: string;
  readonly statement: string;
  readonly condition: string;
  readonly evidenceId?: string | null;
  readonly authorizedCrossProject?: boolean;
  readonly explicitDurableIntent?: boolean;
  readonly deliveryAuthorized?: boolean;
  readonly observedAt: number;
}

export interface WorkedErrorNote {
  readonly revisionId: string;
  readonly scope: DurableScope;
  readonly projectNamespace: string;
  readonly claimKey: string;
  readonly problem: string;
  readonly conditions: string;
  readonly premise: string;
  readonly wrongJudgment: string;
  readonly errorCause: string;
  readonly checkedAnswer: unknown;
  readonly method: string;
  readonly evidenceIds: readonly string[];
  readonly tags: readonly string[];
  readonly createdAt: number;
}

export interface BookChapterNote {
  readonly revisionId: string;
  readonly bookId: string;
  readonly scope: DurableScope;
  readonly claimKey: string;
  readonly principle: string;
  readonly changedCondition: string;
  readonly premise: string;
  readonly method: string;
  readonly outcome: string;
  readonly evidenceIds: readonly string[];
  readonly counterexamples: readonly { readonly id: string; readonly detail: string; readonly evidenceId: string }[];
  readonly validity: NoteValidity;
  readonly createdAt: number;
}

export interface ScopedCandidate {
  readonly candidateId: string;
  readonly claimKey: string;
  readonly scope: DurableScope;
  readonly statement: string;
  readonly condition: string;
  readonly independentProjectCount: number;
  readonly independentEvidenceIds: readonly string[];
  readonly expiresAt: number;
  readonly promoted: boolean;
  readonly promotionBlockedReason: string | null;
}

export interface ExtractionDecision {
  readonly action: "promote_project_rule" | "promote_personal_default" | "keep_expiring_candidate" | "ignore_weak_signal";
  readonly addsIndependentSupport: boolean;
  readonly addsReaderCalibration: boolean;
  readonly candidate?: ScopedCandidate;
  readonly reason: string;
}

const WEAK_NON_DURABLE_SIGNALS = new Set<ExtractionSignalKind>([
  "sarcasm",
  "brevity",
  "silence",
  "exploratory_ab",
]);

interface RecordedClaimEvidence {
  readonly scope: DurableScope;
  readonly projectNamespace: string;
  readonly normalizedStatement: string;
  readonly normalizedCondition: string;
  readonly evidenceId: string | null;
  readonly authorizedCrossProject: boolean;
  readonly observedAt: number;
  readonly expiresAt: number;
}

function normalizeClaimText(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, " ");
}

/**
 * 2A Candidate Extraction & Anti-Jitter Policy (A01, A02, A05, A06, N05, N07, N10, N12):
 * - Weak signals (sarcasm, brevity, silence, exploratory A/B) NEVER produce durable rules;
 * - Paraphrases & assisted reuse add ZERO independent support and ZERO reader calibration;
 * - Expired candidates, different scopes/conditions, contrary statements, and duplicate evidence IDs
 *   NEVER corroborate a new claim;
 * - Cross-project repetition across >=2 distinct authorized projects produces ONLY an expiring local candidate
 *   until verifiable durable intent + delivery authority exist!
 */
export class ExperienceExtractor {
  private readonly recordsByClaim = new Map<string, RecordedClaimEvidence[]>();
  private readonly defaultCandidateTtlMs: number;

  constructor(options: { readonly candidateTtlMs?: number } = {}) {
    this.defaultCandidateTtlMs = options.candidateTtlMs ?? 7 * 24 * 60 * 60 * 1_000;
  }

  evaluateSignal(signal: ExtractionSignal): ExtractionDecision {
    if (WEAK_NON_DURABLE_SIGNALS.has(signal.kind)) {
      return {
        action: "ignore_weak_signal",
        addsIndependentSupport: false,
        addsReaderCalibration: false,
        reason: `weak_signal_${signal.kind}_cannot_establish_durable_preference`,
      };
    }

    if (signal.kind === "paraphrase" || signal.kind === "assisted_reuse") {
      return {
        action: "ignore_weak_signal",
        addsIndependentSupport: false,
        addsReaderCalibration: false,
        reason: `${signal.kind}_adds_zero_independent_support_or_calibration`,
      };
    }

    const normStatement = normalizeClaimText(signal.statement);
    const normCondition = normalizeClaimText(signal.condition);
    const existing = this.recordsByClaim.get(signal.claimKey) ?? [];
    // Prune expired candidates strictly before corroboration!
    const active = existing.filter((entry) => entry.expiresAt > signal.observedAt);

    // Filter strictly to active, compatible-scope, compatible-condition, same-statement support!
    const compatible = active.filter((entry) => {
      if (entry.scope !== signal.scope) return false;
      if (entry.normalizedStatement !== normStatement) return false;
      if (
        entry.normalizedCondition.length > 0 &&
        normCondition.length > 0 &&
        entry.normalizedCondition !== normCondition
      ) {
        return false;
      }
      if (entry.projectNamespace !== signal.projectNamespace) {
        if (entry.authorizedCrossProject === false || signal.authorizedCrossProject === false) {
          return false;
        }
      }
      return true;
    });

    const hadEvidence = signal.evidenceId
      ? compatible.some((entry) => entry.evidenceId === signal.evidenceId)
      : false;
    const hasContraryActive = active.some(
      (entry) => entry.scope === signal.scope && entry.normalizedStatement !== normStatement,
    );

    const newEntry: RecordedClaimEvidence = {
      scope: signal.scope,
      projectNamespace: signal.projectNamespace,
      normalizedStatement: normStatement,
      normalizedCondition: normCondition,
      evidenceId: signal.evidenceId ?? null,
      authorizedCrossProject: signal.authorizedCrossProject !== false,
      observedAt: signal.observedAt,
      expiresAt: signal.observedAt + this.defaultCandidateTtlMs,
    };

    const nextActive = [...active, newEntry];
    this.recordsByClaim.set(signal.claimKey, nextActive);

    const supporting = [...compatible, newEntry];
    const evSet = new Set<string>();
    const projSet = new Set<string>();
    for (const entry of supporting) {
      if (entry.evidenceId) evSet.add(entry.evidenceId);
      if (entry.authorizedCrossProject) {
        projSet.add(entry.projectNamespace);
      } else if (entry.projectNamespace === signal.projectNamespace) {
        projSet.add(entry.projectNamespace);
      }
    }

    if (signal.kind === "explicit_correction" && signal.scope === "project") {
      return {
        action: "promote_project_rule",
        addsIndependentSupport: !hadEvidence && Boolean(signal.evidenceId),
        addsReaderCalibration: false,
        reason: "explicit_authorized_project_correction",
      };
    }

    if (signal.scope === "personal") {
      if (signal.explicitDurableIntent && signal.deliveryAuthorized && !hasContraryActive) {
        return {
          action: "promote_personal_default",
          addsIndependentSupport: !hadEvidence && Boolean(signal.evidenceId),
          addsReaderCalibration: false,
          reason: "verifiable_durable_personal_intent_and_delivery_grant",
        };
      }
      return {
        action: "keep_expiring_candidate",
        addsIndependentSupport: !hadEvidence && Boolean(signal.evidenceId),
        addsReaderCalibration: false,
        candidate: {
          candidateId: `cand-${signal.claimKey}-${signal.signalId}`,
          claimKey: signal.claimKey,
          scope: "personal",
          statement: signal.statement,
          condition: signal.condition,
          independentProjectCount: projSet.size,
          independentEvidenceIds: [...evSet],
          expiresAt: newEntry.expiresAt,
          promoted: false,
          promotionBlockedReason: hasContraryActive
            ? "contrary_active_candidate_present"
            : !signal.explicitDurableIntent
              ? "missing_verifiable_durable_intent"
              : "missing_host_delivery_authority",
        },
        reason: "cross_project_or_personal_signal_kept_as_expiring_candidate",
      };
    }

    return {
      action: "keep_expiring_candidate",
      addsIndependentSupport: !hadEvidence && Boolean(signal.evidenceId),
      addsReaderCalibration: false,
      candidate: {
        candidateId: `cand-${signal.claimKey}-${signal.signalId}`,
        claimKey: signal.claimKey,
        scope: signal.scope,
        statement: signal.statement,
        condition: signal.condition,
        independentProjectCount: projSet.size,
        independentEvidenceIds: [...evSet],
        expiresAt: newEntry.expiresAt,
        promoted: false,
        promotionBlockedReason: hasContraryActive
          ? "contrary_active_candidate_present"
          : "awaiting_independent_corroboration",
      },
      reason: "recorded_as_scoped_expiring_candidate",
    };
  }

  /**
   * Synthesizes a versioned book chapter from a worked error + an independently verified variant (N12).
   * Preserves original worked error intact and links both independent evidence IDs!
   */
  synthesizeChapterFromVariant(input: {
    readonly bookId: string;
    readonly revisionId: string;
    readonly workedError: WorkedErrorNote;
    readonly variantEvidenceId: string;
    readonly changedCondition: string;
    readonly variantPremise: string;
    readonly variantMethod: string;
    readonly variantOutcome: string;
    readonly isParaphraseOnly?: boolean;
    readonly createdAt: number;
  }): { readonly ok: true; readonly chapter: BookChapterNote } | { readonly ok: false; readonly reason: string } {
    if (input.isParaphraseOnly) {
      return { ok: false, reason: "paraphrase_adds_no_independent_variant_support" };
    }
    if (input.workedError.evidenceIds.includes(input.variantEvidenceId)) {
      return { ok: false, reason: "duplicate_evidence_not_independent" };
    }
    const evidenceIds = [...input.workedError.evidenceIds, input.variantEvidenceId];
    return {
      ok: true,
      chapter: {
        revisionId: input.revisionId,
        bookId: input.bookId,
        scope: input.workedError.scope,
        claimKey: input.workedError.claimKey,
        principle: input.workedError.problem,
        changedCondition: input.changedCondition,
        premise: input.variantPremise,
        method: input.variantMethod,
        outcome: input.variantOutcome,
        evidenceIds,
        counterexamples: [],
        validity: "supported_in_context",
        createdAt: input.createdAt,
      },
    };
  }

  /**
   * Applies a checked counterexample to an existing chapter: narrows or marks `disputed`
   * while NEVER erasing the underlying worked error or historical evidence (N05 / N12).
   */
  applyCounterexample(
    chapter: BookChapterNote,
    counterexample: {
      readonly id: string;
      readonly detail: string;
      readonly evidenceId: string;
      readonly narrowedPremise?: string;
      readonly revisionId: string;
      readonly nowMs: number;
    },
  ): BookChapterNote {
    return {
      ...chapter,
      revisionId: counterexample.revisionId,
      premise: counterexample.narrowedPremise ?? chapter.premise,
      validity: counterexample.narrowedPremise ? "supported_in_context" : "disputed",
      counterexamples: [
        ...chapter.counterexamples,
        {
          id: counterexample.id,
          detail: counterexample.detail,
          evidenceId: counterexample.evidenceId,
        },
      ],
      createdAt: counterexample.nowMs,
    };
  }
}
