// Trust-tier taxonomy and validity pairing guards for schema v4 note revisions.
// Pure leaf module. No imports (keeps the dependency graph acyclic). No domain vocabulary. No CJK.

export const TRUST_TIERS = ["confirmed", "auto", "proposal", "imported"] as const;
export type TrustTier = (typeof TRUST_TIERS)[number];

const TRUST_TIER_SET: ReadonlySet<string> = new Set<string>(TRUST_TIERS);

export function isTrustTier(value: unknown): value is TrustTier {
  return typeof value === "string" && TRUST_TIER_SET.has(value);
}

/**
 * Enforces legal (validity, trustTier) pairings:
 * - proposed             -> proposal only
 * - supported_in_context -> confirmed | auto
 * - disputed             -> any TrustTier
 * - superseded           -> any TrustTier
 */
export function isValidValidityTrustTierPair(validity: string, trustTier: TrustTier): boolean {
  if (validity === "proposed") {
    return trustTier === "proposal";
  }
  if (validity === "supported_in_context") {
    return trustTier === "confirmed" || trustTier === "auto";
  }
  if (validity === "disputed" || validity === "superseded") {
    return true;
  }
  return false;
}

export type NewRevisionTierSource =
  | "user_confirmed"
  | "authorized_witness"
  | "auto"
  | "proposal"
  | "disputed"
  | "superseded";

export function tierForNewRevision(
  source: NewRevisionTierSource,
  priorTier?: TrustTier | null,
): TrustTier {
  switch (source) {
    case "user_confirmed":
    case "authorized_witness":
      return "confirmed";
    case "auto":
      return "auto";
    case "proposal":
      return "proposal";
    case "disputed":
    case "superseded":
      return priorTier !== undefined && priorTier !== null && isTrustTier(priorTier)
        ? priorTier
        : "confirmed";
  }
}

/**
 * Precedence rank for visible revisions sharing a claimKey:
 * confirmed always beats auto; auto beats proposal and imported.
 */
export function trustTierPrecedence(tier: TrustTier): number {
  switch (tier) {
    case "confirmed":
      return 3;
    case "auto":
      return 2;
    case "proposal":
      return 1;
    case "imported":
      return 0;
  }
}
