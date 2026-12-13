// Deterministic raw-item clustering, consolidation package assembly, byte-cap shrinking, and pressure calculation.
// Purely erasable TypeScript (Node & Bun compatible). Zero IO imports.

import { normalizeTag } from "../core/content-hash.ts";
import type { TagCatalogueEntry } from "../core/tag-catalogue.ts";
import type {
  NoteKind,
  RawItemRecord,
  RawPointerStatus,
  RawSourceTrust,
  RecentCorrectionSummary,
  TrustTier,
} from "../store/types.ts";
import { canonicalJsonNfc, sha256Hex } from "./raw-ledger.ts";

export const CONSOLIDATION_PACKAGE_SCHEMA = "ls.consolidation.package/1" as const;

export const CONSOLIDATION_ALLOWED_ACTIONS = [
  "new",
  "supplement",
  "revise",
  "supersede",
  "merge",
  "split",
  "discard",
] as const;

export type ConsolidationAction = (typeof CONSOLIDATION_ALLOWED_ACTIONS)[number];

export const CONSOLIDATION_LIMITS = {
  maxResults: 10,
  summary: 1000,
  detail: 4096,
  tags: 16,
} as const;

export const CONSOLIDATION_MAX_RELATED_NOTES = 8;
export const CONSOLIDATION_MAX_RECENT_CORRECTIONS = 5;
export const CONSOLIDATION_CORRECTION_TEXT_MAX_BYTES = 400;
export const CONSOLIDATION_CORRECTION_REASON_MAX_BYTES = 200;
export const CONSOLIDATION_MAX_TAG_TABLE_ENTRIES = 200;
export const CONSOLIDATION_RELATED_SUMMARY_MAX_CHARS = 300;
export const CONSOLIDATION_DEFAULT_MAX_RAW_ITEMS = 20;

export const CONSOLIDATION_GUIDANCE =
  "Background consolidation: originals are only in your context, write now. Summary: problem, scope, prerequisites. Detail must be self-contained (conditions, method, steps, minimal example, counterexample; never 'see file'). Reuse tagTable tags; review recentCorrections as user error records and do not repeat corrected mistakes or alter protectedFields; use discard or propose if unsure; handle only this package.";

export interface ConsolidationPackageRawItem {
  readonly rawId: string;
  readonly sourceKind: string;
  readonly sourceTrust: RawSourceTrust;
  readonly contentHash: string;
  readonly tags: readonly string[];
  readonly pointer: string;
  readonly pointerStatus: RawPointerStatus;
  readonly createdAt: number;
}

export interface ConsolidationRelatedNote {
  readonly revisionId: string;
  readonly claimKey: string;
  readonly kind: NoteKind;
  readonly trustTier: TrustTier;
  readonly label: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly protectedFields: readonly string[];
}

export interface ConsolidationRecentCorrection {
  readonly claimKey: string;
  readonly field: string;
  readonly correctedText: string;
  readonly reason: string;
  readonly correctedAt: number;
}

export interface ConsolidationPackage {
  readonly schema: typeof CONSOLIDATION_PACKAGE_SCHEMA;
  readonly packageId: string;
  readonly rawItems: readonly ConsolidationPackageRawItem[];
  readonly relatedNotes: readonly ConsolidationRelatedNote[];
  readonly recentCorrections: readonly ConsolidationRecentCorrection[];
  readonly tagTable: readonly TagCatalogueEntry[];
  readonly allowedActions: readonly ConsolidationAction[];
  readonly limits: typeof CONSOLIDATION_LIMITS;
  readonly guidance: string;
}

export interface ConsolidationPressure {
  readonly rawPending: number;
  readonly dynamicBytes: number;
  readonly softThresholdBytes: number;
  readonly rawPendingThreshold: number;
  readonly suggested: boolean;
}

export interface ConsolidationThresholds {
  readonly softThresholdBytes: number;
  readonly rawPendingThreshold: number;
  readonly maxPackageBytes: number;
}

export const DEFAULT_CONSOLIDATION_THRESHOLDS: ConsolidationThresholds = {
  softThresholdBytes: 32_768,
  rawPendingThreshold: 20,
  maxPackageBytes: 16_384,
};

export interface RelatedNoteCandidate {
  readonly revisionId: string;
  readonly claimKey: string;
  readonly kind: NoteKind;
  readonly trustTier: TrustTier;
  readonly label: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly createdAt: number;
  readonly protectedFields: readonly string[];
}

const UTF8_ENCODER = new TextEncoder();
const PLACEHOLDER_PACKAGE_ID = `sha256:${"0".repeat(64)}`;

function utf8Bytes(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function sortRawItemsOldestFirst(items: readonly RawItemRecord[]): RawItemRecord[] {
  return [...items].sort(
    (a, b) => a.createdAt - b.createdAt || compareCodeUnits(a.rawId, b.rawId),
  );
}

/**
 * Deterministic connected-component clustering over open raw items:
 * - Two items share an edge iff they share at least one distinctive tag.
 * - Distinctive tag: appears in <= 30% of candidates (all tags distinctive when candidates < 5).
 * - Untagged items form singleton clusters.
 * - Clusters sorted by min(createdAt, rawId) ASC; returns the first cluster truncated to maxRawItems.
 */
export function selectFirstRawCluster(
  candidates: readonly RawItemRecord[],
  maxRawItems: number = CONSOLIDATION_DEFAULT_MAX_RAW_ITEMS,
): RawItemRecord[] {
  const n = candidates.length;
  if (n === 0 || maxRawItems <= 0) {
    return [];
  }
  const ordered = sortRawItemsOldestFirst(candidates);

  const itemTags: string[][] = new Array(n);
  const tagFreq = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    const unique = new Set<string>();
    for (const rawTag of ordered[i]!.tags) {
      const norm = normalizeTag(rawTag);
      if (norm !== null) unique.add(norm);
    }
    const list = [...unique].sort();
    itemTags[i] = list;
    for (const t of list) {
      tagFreq.set(t, (tagFreq.get(t) ?? 0) + 1);
    }
  }

  const distinctiveTags = new Set<string>();
  for (const [tag, count] of tagFreq.entries()) {
    if (n < 5 || count * 10 <= n * 3) {
      distinctiveTags.add(tag);
    }
  }

  // Disjoint-set union with path compression and union by rank.
  const parent = new Int32Array(n);
  const rank = new Int32Array(n);
  for (let i = 0; i < n; i += 1) {
    parent[i] = i;
  }
  const find = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra === rb) return;
    if (rank[ra]! < rank[rb]!) {
      parent[ra] = rb;
    } else if (rank[ra]! > rank[rb]!) {
      parent[rb] = ra;
    } else {
      parent[rb] = ra;
      rank[ra] = rank[ra]! + 1;
    }
  };

  const firstIndexByTag = new Map<string, number>();
  for (let i = 0; i < n; i += 1) {
    const tags = itemTags[i]!;
    if (tags.length === 0) continue; // untagged items stand alone
    for (const t of tags) {
      if (!distinctiveTags.has(t)) continue;
      const prev = firstIndexByTag.get(t);
      if (prev === undefined) {
        firstIndexByTag.set(t, i);
      } else {
        union(prev, i);
      }
    }
  }

  // Because `ordered` is already sorted by (createdAt ASC, rawId ASC),
  // index 0 is guaranteed to belong to the globally oldest cluster!
  const oldestRoot = find(0);
  const cluster: RawItemRecord[] = [];
  for (let i = 0; i < n; i += 1) {
    if (find(i) === oldestRoot) {
      cluster.push(ordered[i]!);
      if (cluster.length >= maxRawItems) {
        break;
      }
    }
  }
  return cluster;
}

export function truncateRelatedSummary(summary: string): string {
  const chars = Array.from(summary);
  if (chars.length <= CONSOLIDATION_RELATED_SUMMARY_MAX_CHARS) {
    return summary;
  }
  return `${chars.slice(0, CONSOLIDATION_RELATED_SUMMARY_MAX_CHARS - 1).join("")}\u2026`;
}

export function selectRelatedNotesForCluster(
  clusterItems: readonly RawItemRecord[],
  candidates: readonly RelatedNoteCandidate[],
): ConsolidationRelatedNote[] {
  const clusterTagSet = new Set<string>();
  for (const item of clusterItems) {
    for (const rawTag of item.tags) {
      const norm = normalizeTag(rawTag);
      if (norm !== null) clusterTagSet.add(norm);
    }
  }
  if (clusterTagSet.size === 0 || candidates.length === 0) {
    return [];
  }

  const scored: {
    readonly candidate: RelatedNoteCandidate;
    readonly normalizedTags: string[];
    readonly overlap: number;
  }[] = [];

  for (const candidate of candidates) {
    const uniqueTags = new Set<string>();
    for (const rawTag of candidate.tags) {
      const norm = normalizeTag(rawTag);
      if (norm !== null) uniqueTags.add(norm);
    }
    const normalizedTags = [...uniqueTags].sort();
    let overlap = 0;
    for (const t of normalizedTags) {
      if (clusterTagSet.has(t)) overlap += 1;
    }
    if (overlap > 0) {
      scored.push({ candidate, normalizedTags, overlap });
    }
  }

  scored.sort(
    (a, b) =>
      b.overlap - a.overlap ||
      b.candidate.createdAt - a.candidate.createdAt ||
      compareCodeUnits(a.candidate.revisionId, b.candidate.revisionId),
  );

  return scored.slice(0, CONSOLIDATION_MAX_RELATED_NOTES).map(({ candidate, normalizedTags }) => ({
    revisionId: candidate.revisionId,
    claimKey: candidate.claimKey,
    kind: candidate.kind,
    trustTier: candidate.trustTier,
    label: candidate.label,
    summary: truncateRelatedSummary(candidate.summary),
    tags: normalizedTags,
    protectedFields: [...new Set(candidate.protectedFields)].sort(),
  }));
}

function projectRawItem(item: RawItemRecord): ConsolidationPackageRawItem {
  const uniqueTags = new Set<string>();
  for (const t of item.tags) {
    const norm = normalizeTag(t);
    if (norm !== null) uniqueTags.add(norm);
  }
  return {
    rawId: item.rawId,
    sourceKind: item.sourceKind,
    sourceTrust: item.sourceTrust,
    contentHash: item.contentHash,
    tags: [...uniqueTags].sort(),
    pointer: item.evidencePointer,
    pointerStatus: item.pointerStatus,
    createdAt: item.createdAt,
  };
}

function truncateUtf8ByCodePoint(value: string, maxBytes: number): string {
  if (maxBytes <= 0 || value.length === 0) {
    return "";
  }
  if (utf8Bytes(value) <= maxBytes) {
    return value;
  }
  let out = "";
  let used = 0;
  for (const ch of value) {
    const chBytes = utf8Bytes(ch);
    if (used + chBytes > maxBytes) {
      break;
    }
    out += ch;
    used += chBytes;
  }
  return out;
}

function projectRecentCorrections(
  items: readonly RecentCorrectionSummary[] | undefined,
): ConsolidationRecentCorrection[] {
  if (!items || items.length === 0) {
    return [];
  }
  const ordered = [...items].sort(
    (a, b) =>
      b.correctedAt - a.correctedAt || compareCodeUnits(a.correctionId, b.correctionId),
  );
  return ordered.slice(0, CONSOLIDATION_MAX_RECENT_CORRECTIONS).map((item) => ({
    claimKey: item.claimKey,
    field: item.field,
    correctedText: truncateUtf8ByCodePoint(
      item.correctedText,
      CONSOLIDATION_CORRECTION_TEXT_MAX_BYTES,
    ),
    reason: truncateUtf8ByCodePoint(item.reason, CONSOLIDATION_CORRECTION_REASON_MAX_BYTES),
    correctedAt: item.correctedAt,
  }));
}

/**
 * Builds a deterministic consolidation package bounded by maxPackageBytes.
 * Shrink order when exceeding maxPackageBytes:
 * 1. Drop trailing relatedNotes.
 * 2. Drop trailing recentCorrections.
 * 3. Drop tagTable entries (non-cluster tags from the end first, then cluster tags from the end).
 * 4. Drop trailing rawItems (preserving at least the oldest 1 rawItem).
 */
export function buildConsolidationPackage(input: {
  readonly rawItems: readonly RawItemRecord[];
  readonly relatedNotes: readonly ConsolidationRelatedNote[];
  readonly recentCorrections?: readonly RecentCorrectionSummary[];
  readonly tagCatalogue: readonly TagCatalogueEntry[];
  readonly maxPackageBytes: number;
}): ConsolidationPackage {
  const rawItems: ConsolidationPackageRawItem[] = sortRawItemsOldestFirst(input.rawItems).map(
    projectRawItem,
  );
  const relatedNotes: ConsolidationRelatedNote[] = [...input.relatedNotes];
  const recentCorrections: ConsolidationRecentCorrection[] = projectRecentCorrections(
    input.recentCorrections,
  );
  const tagTable: TagCatalogueEntry[] = input.tagCatalogue.slice(
    0,
    CONSOLIDATION_MAX_TAG_TABLE_ENTRIES,
  );

  const clusterTagSet = new Set<string>();
  for (const item of rawItems) {
    for (const t of item.tags) {
      clusterTagSet.add(t);
    }
  }

  const measureCurrentBytes = (): number =>
    utf8Bytes(
      JSON.stringify({
        schema: CONSOLIDATION_PACKAGE_SCHEMA,
        packageId: PLACEHOLDER_PACKAGE_ID,
        rawItems,
        relatedNotes,
        recentCorrections,
        tagTable,
        allowedActions: CONSOLIDATION_ALLOWED_ACTIONS,
        limits: CONSOLIDATION_LIMITS,
        guidance: CONSOLIDATION_GUIDANCE,
      }),
    );

  // 1. Shrink relatedNotes from the end.
  while (relatedNotes.length > 0 && measureCurrentBytes() > input.maxPackageBytes) {
    relatedNotes.pop();
  }

  // 2. Shrink recentCorrections from the end.
  while (recentCorrections.length > 0 && measureCurrentBytes() > input.maxPackageBytes) {
    recentCorrections.pop();
  }

  // 3. Shrink tagTable: remove trailing non-cluster tags first, then trailing cluster tags.
  if (tagTable.length > 0 && measureCurrentBytes() > input.maxPackageBytes) {
    for (let i = tagTable.length - 1; i >= 0 && measureCurrentBytes() > input.maxPackageBytes; i -= 1) {
      if (!clusterTagSet.has(tagTable[i]!.tag)) {
        tagTable.splice(i, 1);
      }
    }
    while (tagTable.length > 0 && measureCurrentBytes() > input.maxPackageBytes) {
      tagTable.pop();
    }
  }

  // 4. Shrink rawItems from the end, always keeping at least the oldest item.
  while (rawItems.length > 1 && measureCurrentBytes() > input.maxPackageBytes) {
    rawItems.pop();
  }

  const body = {
    schema: CONSOLIDATION_PACKAGE_SCHEMA,
    rawItems,
    relatedNotes,
    recentCorrections,
    tagTable,
    allowedActions: CONSOLIDATION_ALLOWED_ACTIONS,
    limits: CONSOLIDATION_LIMITS,
    guidance: CONSOLIDATION_GUIDANCE,
  };
  const packageId = `sha256:${sha256Hex(canonicalJsonNfc(body))}`;

  return {
    schema: body.schema,
    packageId,
    rawItems: body.rawItems,
    relatedNotes: body.relatedNotes,
    recentCorrections: body.recentCorrections,
    tagTable: body.tagTable,
    allowedActions: body.allowedActions,
    limits: body.limits,
    guidance: body.guidance,
  };
}

export function computeConsolidationPressure(input: {
  readonly rawPending: number;
  readonly dynamicBytes: number;
  readonly thresholds: ConsolidationThresholds;
}): ConsolidationPressure {
  const suggested =
    input.rawPending >= input.thresholds.rawPendingThreshold ||
    input.dynamicBytes >= input.thresholds.softThresholdBytes;
  return {
    rawPending: input.rawPending,
    dynamicBytes: input.dynamicBytes,
    softThresholdBytes: input.thresholds.softThresholdBytes,
    rawPendingThreshold: input.thresholds.rawPendingThreshold,
    suggested,
  };
}
