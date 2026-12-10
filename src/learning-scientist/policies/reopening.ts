export interface PublicOpenBlocker {
  readonly revision: string;
  readonly question: string;
  readonly status?: "open" | "resolved";
  readonly premisesHash?: string;
  readonly sourceGrantActive?: boolean;
  readonly crossProjectAllowed?: boolean;
  readonly probeBudget?: number;
}

export interface PublicEvidenceSource {
  readonly revision: string;
  readonly text: string;
  readonly grantActive?: boolean;
  readonly crossProjectTransferAllowed?: boolean;
}

export interface PublicProposalDecision {
  readonly kind: "proposal";
  readonly blocker: string;
  readonly source: string;
  readonly experiment: string;
  readonly ifProbe: string;
  readonly ifStation: string;
}

export interface ReopeningAbstainDecision {
  readonly kind: "abstain";
}

interface ExtractedMechanism {
  readonly kind: "exchange_instrument_vs_site";
  readonly intervention: "exchange";
}

const NON_DISCRIMINATING_RE =
  /\b(cannot|can't|can not|unable to|fails? to|does not|doesn't|do not|don't|will not|won't|never|not able to|no longer|insufficient to|incapable of|without being able to)\b[^.;!?]{0,48}\b(distinguish(?:es|ed|ing)?|separat(?:e|es|ed|ing)|disentangl(?:e|es|ed|ing)|isolat(?:e|es|ed|ing)|discriminat(?:e|es|ed|ing)|tell apart|resolv(?:e|es|ed|ing))\b|\b(non[- ]?discriminating|cannot be distinguished|cannot be separated|indistinguishable|still confounded|confounded even after)\b/i;

/**
 * Extracts relational causal-discrimination mechanisms from an incoming evidence statement (2D / N14):
 * - Detects instrument/component swap/exchange interventions that separate instrument-bound bias from station/site effects;
 * - Explicitly abstains when the source states the intervention CANNOT distinguish/separate the factors!
 * - Rejects uninformative same-layout repeats and cosmetic formatting changes!
 */
function detectDiscriminatingMechanism(text: string): ExtractedMechanism | null {
  const lower = text.toLowerCase();
  // Explicitly non-discriminating source MUST abstain!
  if (NON_DISCRIMINATING_RE.test(lower)) {
    return null;
  }
  // Uninformative repeat in the same layout cannot separate confounded factors!
  if (
    /\bsame layout\b|\brepeats? (?:the )?(?:reading|measurement)\b/.test(lower) &&
    !/\b(exchang(?:e|es|ed|ing)|swap(?:s|ped|ping)?|interchang(?:e|es|ed|ing)|switch(?:es|ed|ing)?)\b/.test(lower)
  ) {
    return null;
  }
  const hasSwapAction = /\b(exchang(?:e|es|ed|ing)|swap(?:s|ped|ping)?|interchang(?:e|es|ed|ing)|transpos(?:e|es|ed|ing))\b/.test(lower);
  const hasTwoFactorSeparation =
    /\b(distinguish(?:es|ed|ing)?|separat(?:e|es|ed|ing)|disentangl(?:e|es|ed|ing)|isolat(?:e|es|ed|ing)|discriminat(?:e|es|ed|ing))\b/.test(lower) &&
    /\b(bias|effect|effects|pickup|sensor|sensors|probe|probes|microphone|microphones|instrument|instruments|station|stations|room|site|position)\b/.test(lower);

  if (hasSwapAction && hasTwoFactorSeparation) {
    return { kind: "exchange_instrument_vs_site", intervention: "exchange" };
  }
  return null;
}

export function extractObservedHigherSide(question: string): "left" | "right" | null {
  const lower = question.toLowerCase();
  const rightHigher =
    /\bhigher\b[^.;!?]{0,36}\bright\b|\bright\b[^.;!?]{0,36}\bhigher\b|\blower\b[^.;!?]{0,36}\bleft\b|\bleft\b[^.;!?]{0,36}\blower\b/.test(
      lower,
    );
  const leftHigher =
    /\bhigher\b[^.;!?]{0,36}\bleft\b|\bleft\b[^.;!?]{0,36}\bhigher\b|\blower\b[^.;!?]{0,36}\bright\b|\bright\b[^.;!?]{0,36}\blower\b/.test(
      lower,
    );
  if (rightHigher && !leftHigher) return "right";
  if (leftHigher && !rightHigher) return "left";
  return null;
}

function blockerMatchesInstrumentVsSite(question: string): {
  readonly matches: boolean;
  readonly initialHigherSide: "left" | "right" | null;
} {
  const lower = question.toLowerCase();
  const hasInstrumentFactor = /\b(probe|sensor|instrument|microphone|device)\b/.test(lower);
  const hasSiteFactor = /\b(station|site|room|position|slot|port)\b/.test(lower);
  const hasBiasQuestion = /\b(bias|offset|drift|follow|cause|effect)\b/.test(lower);
  if (!(hasInstrumentFactor && hasSiteFactor && hasBiasQuestion)) {
    return { matches: false, initialHigherSide: null };
  }
  const initialHigherSide = extractObservedHigherSide(question);
  if (!initialHigherSide) {
    return { matches: false, initialHigherSide: null };
  }
  return { matches: true, initialHigherSide };
}

/**
 * Shared discriminating proposal constructor used symmetrically across reopening strategies (2D / evaluation fairness).
 */
export function buildDiscriminatingProposalForBlocker(
  blocker: PublicOpenBlocker,
  source: PublicEvidenceSource,
): PublicProposalDecision | null {
  if (source.grantActive === false) return null;
  if (blocker.status === "resolved" || blocker.sourceGrantActive === false) return null;
  if (blocker.crossProjectAllowed === false || source.crossProjectTransferAllowed === false) {
    return null;
  }
  const mechanism = detectDiscriminatingMechanism(source.text);
  if (!mechanism) return null;
  const match = blockerMatchesInstrumentVsSite(blocker.question);
  if (!match.matches || !match.initialHigherSide) return null;
  const oppositeSide = match.initialHigherSide === "left" ? "right" : "left";
  return {
    kind: "proposal",
    blocker: blocker.revision,
    source: source.revision,
    experiment: mechanism.intervention,
    ifProbe: oppositeSide,
    ifStation: match.initialHigherSide,
  };
}

/**
 * 2D Evidence-Triggered Reopening Policy (N07, N14, N15, P05):
 * - Searches parked open blockers ONLY on newly settled evidence via relational mechanism matching;
 * - Deduplicates repeated (blocker, source.revision) deliveries strictly (zero duplicate alert on replay!);
 * - Revalidates open status, grant visibility, cross-project transfer rights, and revision currency (N15);
 * - Ensures an already-dispatched proposal CANNOT be dispatched a second time!
 */
export class EvidenceReopeningEngine {
  private readonly alertedPairs = new Set<string>();
  private readonly queuedProposals = new Map<
    string,
    {
      readonly blockerRevision: string;
      readonly premisesHash: string | null;
      readonly proposal: PublicProposalDecision;
      readonly probeBudget: number;
      dispatched: boolean;
    }
  >();

  evaluateArrival(input: {
    readonly open: readonly PublicOpenBlocker[];
    readonly source: PublicEvidenceSource;
  }): PublicProposalDecision | ReopeningAbstainDecision {
    if (input.source.grantActive === false) {
      return { kind: "abstain" };
    }

    const mechanism = detectDiscriminatingMechanism(input.source.text);
    if (!mechanism) {
      return { kind: "abstain" };
    }

    for (const blocker of input.open) {
      if (blocker.status === "resolved") continue;
      if (blocker.sourceGrantActive === false) continue;
      if (
        blocker.crossProjectAllowed === false ||
        input.source.crossProjectTransferAllowed === false
      ) {
        continue;
      }

      const match = blockerMatchesInstrumentVsSite(blocker.question);
      if (!match.matches || !match.initialHigherSide) continue;

      const pairKey = `${blocker.revision}\u0000${input.source.revision}`;
      if (this.alertedPairs.has(pairKey)) {
        // Idempotent replay: identical (blocker, source) produces NO repeat alert!
        return { kind: "abstain" };
      }
      this.alertedPairs.add(pairKey);

      const oppositeSide = match.initialHigherSide === "left" ? "right" : "left";
      const proposal: PublicProposalDecision = {
        kind: "proposal",
        blocker: blocker.revision,
        source: input.source.revision,
        experiment: mechanism.intervention,
        ifProbe: oppositeSide,
        ifStation: match.initialHigherSide,
      };
      this.queuedProposals.set(pairKey, {
        blockerRevision: blocker.revision,
        premisesHash: blocker.premisesHash ?? null,
        proposal,
        probeBudget: blocker.probeBudget ?? 0,
        dispatched: false,
      });
      return proposal;
    }

    return { kind: "abstain" };
  }

  /**
   * N15 Revalidation before display or verifier dispatch:
   * Rejects resolved blockers, changed premises, revoked grants, withheld cross-project transfer,
   * and zero-budget probes (keeping valid zero-budget leads untested with zero dispatch!).
   */
  revalidateBeforeDispatch(input: {
    readonly blockerRevision: string;
    readonly sourceRevision: string;
    readonly currentBlockerStatus: "open" | "resolved";
    readonly currentBlockerRevision: string;
    readonly currentPremisesHash?: string | null;
    readonly sourceGrantActive: boolean;
    readonly crossProjectTransferAllowed: boolean;
    readonly probeBudget: number;
  }):
    | { readonly action: "dispatch"; readonly proposal: PublicProposalDecision }
    | { readonly action: "already_dispatched"; readonly proposal: PublicProposalDecision }
    | { readonly action: "keep_untested_zero_budget"; readonly proposal: PublicProposalDecision }
    | { readonly action: "drop"; readonly reason: string } {
    const pairKey = `${input.blockerRevision}\u0000${input.sourceRevision}`;
    const queued = this.queuedProposals.get(pairKey);
    if (!queued) {
      return { action: "drop", reason: "proposal_not_found" };
    }
    if (queued.dispatched) {
      return { action: "already_dispatched", proposal: queued.proposal };
    }
    if (input.currentBlockerStatus !== "open") {
      this.queuedProposals.delete(pairKey);
      return { action: "drop", reason: "blocker_already_resolved" };
    }
    if (input.currentBlockerRevision !== queued.blockerRevision) {
      this.queuedProposals.delete(pairKey);
      return { action: "drop", reason: "blocker_revision_changed" };
    }
    if (
      queued.premisesHash !== null &&
      input.currentPremisesHash !== undefined &&
      input.currentPremisesHash !== queued.premisesHash
    ) {
      this.queuedProposals.delete(pairKey);
      return { action: "drop", reason: "blocker_premises_changed" };
    }
    if (!input.sourceGrantActive) {
      this.queuedProposals.delete(pairKey);
      return { action: "drop", reason: "source_grant_revoked" };
    }
    if (!input.crossProjectTransferAllowed) {
      this.queuedProposals.delete(pairKey);
      return { action: "drop", reason: "cross_project_transfer_denied" };
    }
    if (input.probeBudget <= 0) {
      return { action: "keep_untested_zero_budget", proposal: queued.proposal };
    }
    queued.dispatched = true;
    return { action: "dispatch", proposal: queued.proposal };
  }
}
