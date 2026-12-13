// r11 2b cross-script review flag computation, inheritance, and host-turn rendering (Spec §3 X-2..X-6).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex sites. Zero domain vocabulary.

import {
  claimUnitScript,
  extractRateFromPlainText,
  quantitativeScriptOf,
} from "../extraction/multilingual-rate.ts";
import type { SqliteScientistRepository } from "../store/sqlite-repository.ts";
import type { WorkspaceCoordinates } from "../store/types.ts";
import type {
  CaptureHostMessage,
  PersistedCrossScriptReview,
  PersistedM2SidecarState,
} from "./types.ts";
import { rateClaimKey, tryParseStructuredRule } from "./workspace-store.ts";

export const CROSS_SCRIPT_REASON = "cross_script_unaligned";

export interface ActiveRateRuleSnapshot {
  readonly revisionId: string;
  readonly projectNamespace: string;
  readonly claimKey: string;
  readonly unitScript: "latin" | "han";
  readonly rate: number | null;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function snapshotActiveRateRules(
  repo: SqliteScientistRepository,
  coords: WorkspaceCoordinates,
): readonly ActiveRateRuleSnapshot[] {
  const snapshot = repo.getLatestSnapshot(coords);
  if (!snapshot) return [];
  const latestByClaim = new Map<string, { readonly createdAt: number; readonly item: ActiveRateRuleSnapshot }>();
  for (const revId of snapshot.revisionSet) {
    const rev = repo.getRevision(revId);
    const lc = repo.getLifecycle(revId);
    if (!rev || !lc || lc.retentionState !== "active") continue;
    if (rev.validity !== "supported_in_context" || rev.trustTier !== "confirmed") continue;
    if (!rev.claimKey.startsWith("rate:")) continue;
    if (rev.claimKey.includes("#alt:") || rev.claimKey.includes("#contradiction:")) continue;
    const prev = latestByClaim.get(rev.claimKey);
    if (prev && prev.createdAt > rev.createdAt) continue;
    const rule = tryParseStructuredRule(rev.effectiveContent.detail);
    latestByClaim.set(rev.claimKey, {
      createdAt: rev.createdAt,
      item: {
        revisionId: rev.revisionId,
        projectNamespace: rev.projectNamespace,
        claimKey: rev.claimKey,
        unitScript: claimUnitScript(rev.claimKey),
        rate: typeof rule?.rate === "number" ? rule.rate : null,
      },
    });
  }
  return Array.from(latestByClaim.values()).map((v) => v.item);
}

export function computeCrossScriptFlags(
  rules: readonly ActiveRateRuleSnapshot[],
  messages: readonly CaptureHostMessage[],
  nowMs: number = Date.now(),
): Record<string, PersistedCrossScriptReview> {
  const flags: Record<string, PersistedCrossScriptReview> = {};
  if (rules.length === 0 || messages.length === 0) return flags;

  for (const msg of messages) {
    if (msg.role !== "user") continue;
    const script = quantitativeScriptOf(msg.text);
    if (script === null) continue;
    const extracted = extractRateFromPlainText(msg.text);
    const msgClaimKey = extracted ? rateClaimKey(extracted) : null;
    for (const rule of rules) {
      if (Object.prototype.hasOwnProperty.call(flags, rule.revisionId)) continue;
      if (rule.unitScript === script) continue;
      if (msgClaimKey !== null && msgClaimKey === rule.claimKey) continue;
      flags[rule.revisionId] = {
        projectNamespace: rule.projectNamespace,
        claimKey: rule.claimKey,
        triggeredByEventId: msg.eventId,
        script,
        recordedAt: msg.observedAt !== undefined ? msg.observedAt : nowMs,
      };
    }
  }
  return flags;
}

export function inheritRestatedFlags(
  sidecar: PersistedM2SidecarState,
  repo: SqliteScientistRepository,
  coords: WorkspaceCoordinates,
  projectNamespace: string,
): Record<string, PersistedCrossScriptReview> {
  const existing = sidecar.crossScriptReviews ?? {};
  const known: Record<string, PersistedCrossScriptReview> = { ...existing };
  const inherited: Record<string, PersistedCrossScriptReview> = {};
  const snapshot = repo.getLatestSnapshot(coords);
  if (!snapshot || Object.keys(existing).length === 0) return inherited;

  let changed = true;
  while (changed) {
    changed = false;
    for (const revId of snapshot.revisionSet) {
      if (Object.prototype.hasOwnProperty.call(known, revId)) continue;
      const rev = repo.getRevision(revId);
      const lc = repo.getLifecycle(revId);
      if (!rev || !lc || lc.retentionState !== "active") continue;
      if (rev.projectNamespace !== projectNamespace || rev.validity !== "supported_in_context" || rev.trustTier !== "confirmed") continue;
      if (!rev.claimKey.startsWith("rate:")) continue;

      const parentId = rev.parentRevisionId ?? rev.supersededTargetRevisionId;
      if (!parentId) continue;
      const parentFlag = known[parentId];
      if (!parentFlag || parentFlag.projectNamespace !== projectNamespace || parentFlag.claimKey !== rev.claimKey) {
        continue;
      }

      const curRule = tryParseStructuredRule(rev.effectiveContent.detail);
      const parentRev = repo.getRevision(parentId);
      const parentRule = tryParseStructuredRule(parentRev?.effectiveContent.detail);
      if (
        curRule?.rate === undefined ||
        parentRule?.rate === undefined ||
        Math.abs(curRule.rate - parentRule.rate) >= 1e-9
      ) {
        continue;
      }

      const nextFlag: PersistedCrossScriptReview = {
        projectNamespace: parentFlag.projectNamespace,
        claimKey: parentFlag.claimKey,
        triggeredByEventId: parentFlag.triggeredByEventId,
        script: parentFlag.script,
        recordedAt: parentFlag.recordedAt,
      };
      known[revId] = nextFlag;
      inherited[revId] = nextFlag;
      changed = true;
    }
  }
  return inherited;
}

export function isCrossScriptFlagged(
  sidecar: PersistedM2SidecarState,
  projectNamespace: string,
  revisionId: string,
): boolean {
  const entry = sidecar.crossScriptReviews?.[revisionId];
  return Boolean(entry && entry.projectNamespace === projectNamespace);
}

export function listReviewNeededLines(
  sidecar: PersistedM2SidecarState,
  repo: SqliteScientistRepository,
  projectNamespace: string,
  deliveredRevIds: readonly string[],
  nowMs: number,
): string[] {
  if (deliveredRevIds.length === 0 || !sidecar.crossScriptReviews) return [];
  const seen = new Set<string>();
  const matched: string[] = [];
  for (const revId of deliveredRevIds) {
    if (seen.has(revId)) continue;
    seen.add(revId);
    if (!isCrossScriptFlagged(sidecar, projectNamespace, revId)) continue;
    const rev = repo.getRevision(revId);
    const lc = repo.getLifecycle(revId);
    if (!rev || rev.projectNamespace !== projectNamespace || !lc) continue;
    if (lc.retentionState === "erased" || lc.retentionState === "revoked") continue;
    if (!repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, nowMs, { projectNamespace })) continue;
    matched.push(revId);
  }
  matched.sort(compareCodeUnit);
  return matched.map((revId) => `review-needed rev=${revId} reason=${CROSS_SCRIPT_REASON}`);
}
