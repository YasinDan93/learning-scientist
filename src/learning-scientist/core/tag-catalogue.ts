// Shared tag-path eligibility, catalogue aggregation, and rendering for MCP and hooks.
// Pure functions. No IO imports. No domain vocabulary. No CJK.

import { normalizeTag, normalizeTagDisplay } from "./content-hash.ts";
import { flattenLineBreaks, neutralizeNoticeLines } from "./injection-safety.ts";

export const TAG_CATALOGUE_MAX_BYTES = 8192;
export const TAG_CATALOGUE_PAGE_SIZE = 200;
export const TAG_CATALOGUE_HEADER =
  "Tag table (every tag below can retrieve notes; pass the ones that fit your task as `tags` to ls_recall):";

export interface TagCatalogueEntry {
  readonly tag: string;
  readonly display: string;
  readonly count: number;
}

export interface TagCatalogueEntrySource {
  readonly revisionId: string;
  readonly createdAt: number;
  readonly tags: readonly string[];
}

export interface TagCatalogueLifecycleLike {
  readonly exposure: "detail" | "summary" | "cue" | "archived";
  readonly mandatory?: boolean;
  readonly mandatoryScope?: "all_tasks" | "matching_tags_only";
}

const UTF8_ENCODER = new TextEncoder();

function utf8ByteLength(value: string): number {
  return UTF8_ENCODER.encode(value).length;
}

/**
 * Single source of truth for whether a visible entry can be retrieved via the ordinary tag path.
 * Shared by kernel.compile candidate selection, kernel.compile tagCatalogue, and kernel.listTagCatalogue.
 */
export function tagPathEligible(
  _entry: TagCatalogueEntrySource,
  lc: TagCatalogueLifecycleLike,
  disputed: boolean,
): boolean {
  if (lc.mandatory) {
    return (lc.mandatoryScope ?? "all_tasks") === "matching_tags_only";
  }
  return lc.exposure !== "archived" || disputed;
}

function hasDisallowedTagControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function sanitizeTagDisplay(display: string): string {
  const flat = flattenLineBreaks(display);
  const singleLine =
    flat.includes("\n") || flat.includes("\t")
      ? flat.replaceAll("\n", " ").replaceAll("\t", " ")
      : flat;
  return neutralizeNoticeLines(singleLine);
}

/**
 * Aggregates canonical tags from eligible visible entries:
 * - skips non-string elements and tags containing C0/DEL/C1 controls (U+2028/U+2029 fold to space like recall);
 * - count = distinct eligible entries containing the canonical tag;
 * - display = first-seen NFC+trimmed original spelling ordered by (createdAt ASC, revisionId ASC);
 * - sorted by count DESC, then canonical tag UTF-16 code-unit ASC.
 */
export function buildTagCatalogue(
  entries: readonly TagCatalogueEntrySource[],
): TagCatalogueEntry[] {
  if (entries.length === 0) {
    return [];
  }
  const ordered = [...entries].sort(
    (a, b) =>
      a.createdAt - b.createdAt ||
      (a.revisionId < b.revisionId ? -1 : a.revisionId > b.revisionId ? 1 : 0),
  );
  const byCanonical = new Map<string, { display: string; count: number }>();
  for (const entry of ordered) {
    if (!Array.isArray(entry.tags)) {
      continue;
    }
    const seenInEntry = new Set<string>();
    for (const rawTag of entry.tags) {
      if (typeof rawTag !== "string" || hasDisallowedTagControlChar(rawTag)) {
        continue;
      }
      const canonical = normalizeTag(rawTag);
      if (canonical === null || hasDisallowedTagControlChar(canonical) || seenInEntry.has(canonical)) {
        continue;
      }
      seenInEntry.add(canonical);
      const existing = byCanonical.get(canonical);
      if (!existing) {
        byCanonical.set(canonical, {
          display: sanitizeTagDisplay(normalizeTagDisplay(rawTag)),
          count: 1,
        });
      } else {
        existing.count += 1;
      }
    }
  }
  const result: TagCatalogueEntry[] = [];
  for (const [tag, info] of byCanonical.entries()) {
    result.push({ tag, display: info.display, count: info.count });
  }
  result.sort(
    (a, b) => b.count - a.count || (a.tag < b.tag ? -1 : a.tag > b.tag ? 1 : 0),
  );
  return result;
}

export interface RenderedTagCatalogue {
  readonly text: string;
  readonly shownEntries: readonly TagCatalogueEntry[];
}

/**
 * Renders the tag catalogue text block within maxBytes UTF-8 bytes and returns
 * the exact prefix of entries shown on the tag line.
 * Returns { text: "", shownEntries: [] } when entries is empty.
 */
export function renderTagCatalogueWithShown(
  entries: readonly TagCatalogueEntry[],
  maxBytes: number = TAG_CATALOGUE_MAX_BYTES,
): RenderedTagCatalogue {
  if (entries.length === 0) {
    return { text: "", shownEntries: [] };
  }
  const sanitizedEntries: TagCatalogueEntry[] = [];
  for (const e of entries) {
    if (
      typeof e.tag !== "string" ||
      typeof e.display !== "string" ||
      hasDisallowedTagControlChar(e.tag)
    ) {
      continue;
    }
    const display = sanitizeTagDisplay(e.display);
    sanitizedEntries.push(display === e.display ? e : { tag: e.tag, display, count: e.count });
  }
  if (sanitizedEntries.length === 0) {
    return { text: "", shownEntries: [] };
  }
  const tokens = sanitizedEntries.map((e) => `${e.display}(${e.count})`);
  const fullText = `${TAG_CATALOGUE_HEADER}\n${tokens.join(" ")}`;
  if (utf8ByteLength(fullText) <= maxBytes) {
    return { text: fullText, shownEntries: sanitizedEntries };
  }

  const headerWithNlBytes = utf8ByteLength(TAG_CATALOGUE_HEADER) + 1;
  const shownTokens: string[] = [];
  const shownEntries: TagCatalogueEntry[] = [];
  let lineBytes = 0;

  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i]!;
    const addBytes = (shownTokens.length > 0 ? 1 : 0) + utf8ByteLength(token);
    const remainingAfter = tokens.length - (i + 1);
    const footerBytes =
      remainingAfter > 0
        ? utf8ByteLength(`\n\u2026 and ${remainingAfter} more tags (call ls_tags)`)
        : 0;
    if (headerWithNlBytes + lineBytes + addBytes + footerBytes <= maxBytes) {
      shownTokens.push(token);
      shownEntries.push(sanitizedEntries[i]!);
      lineBytes += addBytes;
    } else {
      break;
    }
  }

  const remaining = tokens.length - shownTokens.length;
  if (remaining === 0) {
    return {
      text: `${TAG_CATALOGUE_HEADER}\n${shownTokens.join(" ")}`,
      shownEntries,
    };
  }
  return {
    text: `${TAG_CATALOGUE_HEADER}\n${shownTokens.join(" ")}\n\u2026 and ${remaining} more tags (call ls_tags)`,
    shownEntries,
  };
}

/**
 * Renders the tag catalogue text block within maxBytes UTF-8 bytes.
 * Returns "" when entries is empty.
 */
export function renderTagCatalogueText(
  entries: readonly TagCatalogueEntry[],
  maxBytes: number = TAG_CATALOGUE_MAX_BYTES,
): string {
  return renderTagCatalogueWithShown(entries, maxBytes).text;
}

export interface SimilarTagHint {
  readonly tag: string;
  readonly similarTo: string;
  readonly count: number;
}

export const MAX_SIMILAR_TAG_HINTS = 5;

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function stripTagSeparators(tag: string): string {
  let out = "";
  for (const ch of tag) {
    if (ch === "-" || ch === "_" || ch === "." || ch.trim().length === 0) {
      continue;
    }
    out += ch;
  }
  return out;
}

function editDistanceAtMostOne(a: readonly string[], b: readonly string[]): boolean {
  if (a.length < 5 || b.length < 5) {
    return false;
  }
  const diff = a.length - b.length;
  if (diff < -1 || diff > 1) {
    return false;
  }
  if (diff === 0) {
    let mismatches = 0;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) {
        mismatches += 1;
        if (mismatches > 1) return false;
      }
    }
    return mismatches <= 1;
  }
  const longer = diff === 1 ? a : b;
  const shorter = diff === 1 ? b : a;
  let i = 0;
  let j = 0;
  let skipped = 0;
  while (i < longer.length && j < shorter.length) {
    if (longer[i] === shorter[j]) {
      i += 1;
      j += 1;
    } else {
      skipped += 1;
      if (skipped > 1) return false;
      i += 1;
    }
  }
  return true;
}

/**
 * Pure deterministic matcher finding close existing tags for newly proposed tags:
 * - Exact canonical matches are skipped (already existing).
 * - Matches by separator-stripped equality (-, _, ., whitespace), edit distance <= 1 (both len >= 5),
 *   or prefix/substring containment (shorter len >= 4).
 * - At most one closest hint per proposed tag, capped at maxHints (default 5),
 *   ordered by count DESC then similarTo UTF-16 code-unit ASC.
 */
export function similarTagHints(
  proposedTags: readonly string[],
  catalogue: readonly TagCatalogueEntry[],
  maxHints: number = MAX_SIMILAR_TAG_HINTS,
): SimilarTagHint[] {
  if (proposedTags.length === 0 || catalogue.length === 0 || maxHints <= 0) {
    return [];
  }
  const existingExact = new Set<string>();
  const prepared: {
    readonly entry: TagCatalogueEntry;
    readonly stripped: string;
    readonly chars: readonly string[];
  }[] = [];
  for (const entry of catalogue) {
    existingExact.add(entry.tag);
    prepared.push({
      entry,
      stripped: stripTagSeparators(entry.tag),
      chars: Array.from(entry.tag),
    });
  }

  const seenProposed = new Set<string>();
  const hints: SimilarTagHint[] = [];

  for (const raw of proposedTags) {
    const norm = normalizeTag(raw);
    if (norm === null || seenProposed.has(norm) || existingExact.has(norm)) {
      continue;
    }
    seenProposed.add(norm);
    const normStripped = stripTagSeparators(norm);
    const normChars = Array.from(norm);

    let bestRank = 99;
    let bestEntry: TagCatalogueEntry | null = null;
    let bestLenDiff = Number.POSITIVE_INFINITY;

    for (const cand of prepared) {
      let rank = 99;
      if (normStripped.length > 0 && normStripped === cand.stripped) {
        rank = 1;
      } else if (editDistanceAtMostOne(normChars, cand.chars)) {
        rank = 2;
      } else {
        const minLen = Math.min(normChars.length, cand.chars.length);
        if (minLen >= 4) {
          if (norm.startsWith(cand.entry.tag) || cand.entry.tag.startsWith(norm)) {
            rank = 3;
          } else if (norm.includes(cand.entry.tag) || cand.entry.tag.includes(norm)) {
            rank = 4;
          }
        }
      }
      if (rank === 99) {
        continue;
      }
      const lenDiff = Math.abs(normChars.length - cand.chars.length);
      if (
        bestEntry === null ||
        rank < bestRank ||
        (rank === bestRank && cand.entry.count > bestEntry.count) ||
        (rank === bestRank && cand.entry.count === bestEntry.count && lenDiff < bestLenDiff) ||
        (rank === bestRank &&
          cand.entry.count === bestEntry.count &&
          lenDiff === bestLenDiff &&
          compareCodeUnits(cand.entry.display, bestEntry.display) < 0)
      ) {
        bestRank = rank;
        bestEntry = cand.entry;
        bestLenDiff = lenDiff;
      }
    }

    if (bestEntry !== null) {
      hints.push({
        tag: norm,
        similarTo: bestEntry.display,
        count: bestEntry.count,
      });
    }
  }

  hints.sort(
    (a, b) =>
      b.count - a.count ||
      compareCodeUnits(a.similarTo, b.similarTo) ||
      compareCodeUnits(a.tag, b.tag),
  );
  return hints.slice(0, maxHints);
}
