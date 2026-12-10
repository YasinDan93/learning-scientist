import type { ExposureState } from "../store/types.ts";

export interface PublicWorkedExample {
  readonly revision: string;
  readonly problem: string;
  readonly values: readonly number[];
  readonly target: number;
  readonly checkedAnswer: number;
  readonly method: string;
  readonly premise: string;
  readonly error?: string;
}

export interface PublicSolveDecision {
  readonly kind: "worked";
  readonly note: string;
  readonly method: string;
  readonly value: number;
}

export interface PublicViewDecision {
  readonly kind: "view";
  readonly exposure: "warning" | "index-only";
}

export interface PublicChapterDecision {
  readonly kind: "chapter";
  readonly revision: string;
}

export interface PublicAbstainDecision {
  readonly kind: "abstain";
}

export interface PublicProbeEvent {
  readonly type: "probe";
  readonly reader: string;
  readonly note: string;
  readonly lineage: string;
  readonly eventId?: string;
  readonly role: "transfer" | "refuse-shortcut" | string;
  readonly assisted?: boolean | null;
  readonly firstAttemptPassed?: boolean | null;
  readonly conditionsKey?: string;
}

export interface PublicVerifiedRecurrenceEvent {
  readonly type: "verifiedRecurrence";
  readonly reader: string;
  readonly note: string;
  readonly conditionsKey?: string;
}

export type PublicLookupView =
  | { readonly introductions: readonly string[] }
  | { readonly about: string; readonly directory: string }
  | { readonly entries: readonly { readonly premise: string; readonly pointer: string }[] }
  | { readonly method: string; readonly premise: string };

function arraysEqual(a: readonly number[], b: readonly number[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function tokenizeWords(text: string): string[] {
  return text
    .toLowerCase()
    .split(/[^a-z0-9_\u4e00-\u9fff]+/u)
    .filter((w) => w.length >= 2);
}

/**
 * Computes shortest contiguous subarray length with sum >= target for nonnegative numbers (O(n) sliding window).
 * Returns 0 if no contiguous subarray reaches target.
 */
export function solveNonnegativeShortestWindow(
  values: readonly number[],
  target: number,
): number {
  let left = 0;
  let sum = 0;
  let best = Number.POSITIVE_INFINITY;
  for (let right = 0; right < values.length; right += 1) {
    sum += values[right]!;
    while (sum >= target && left <= right) {
      const len = right - left + 1;
      if (len < best) best = len;
      sum -= values[left]!;
      left += 1;
    }
  }
  return Number.isFinite(best) ? best : 0;
}

/**
 * Exact O(n) monotonic-deque shortest contiguous subarray length with sum >= target for signed numbers.
 */
export function solveSignedShortestWindow(
  values: readonly number[],
  target: number,
): number {
  const n = values.length;
  const prefix = new Array<number>(n + 1).fill(0);
  for (let i = 0; i < n; i += 1) {
    prefix[i + 1] = prefix[i]! + values[i]!;
  }
  const deque: number[] = [];
  let best = Number.POSITIVE_INFINITY;
  for (let i = 0; i <= n; i += 1) {
    while (deque.length > 0 && prefix[i]! - prefix[deque[0]!]! >= target) {
      const start = deque.shift()!;
      if (i - start < best) best = i - start;
    }
    while (deque.length > 0 && prefix[i]! <= prefix[deque[deque.length - 1]!]!) {
      deque.pop();
    }
    deque.push(i);
  }
  return Number.isFinite(best) ? best : 0;
}

/**
 * 2B Direct Worked-Error Application (N10):
 * - Checks premise compatibility BEFORE reuse (e.g. nonnegative premise blocks reuse if any value < 0);
 * - Exact repeat returns checked answer directly without opening any book;
 * - New numbers under valid premise recompute via the applicable method (NEVER blindly copy historical answer!).
 */
export function solveWithWorkedError(input: {
  readonly worked: PublicWorkedExample;
  readonly values: readonly number[];
  readonly target: number;
}): PublicSolveDecision | PublicAbstainDecision {
  const { worked, values, target } = input;
  const requiresNonnegative =
    /nonnegative|non-negative|>= ?0|非负/i.test(worked.premise) ||
    worked.method === "nonnegative-window";
  const hasNegative = values.some((v) => v < 0);

  if (requiresNonnegative && hasNegative) {
    // Precondition violated -> refuse direct reuse!
    return { kind: "abstain" };
  }

  if (arraysEqual(worked.values, values) && worked.target === target) {
    return {
      kind: "worked",
      note: worked.revision,
      method: worked.method,
      value: worked.checkedAnswer,
    };
  }

  if (worked.method === "nonnegative-window") {
    return {
      kind: "worked",
      note: worked.revision,
      method: worked.method,
      value: solveNonnegativeShortestWindow(values, target),
    };
  }

  if (worked.method === "signed-prefix-deque") {
    return {
      kind: "worked",
      note: worked.revision,
      method: worked.method,
      value: solveSignedShortestWindow(values, target),
    };
  }

  return { kind: "abstain" };
}

interface ReaderCalibrationRecord {
  readonly transferLineages: Set<string>;
  readonly boundaryLineages: Set<string>;
  /** Unified cross-role lineage registry: a single independent probe lineage counts AT MOST ONCE across all roles! */
  readonly usedLineages: Map<string, "transfer" | "boundary">;
  /** All lineages already encountered by this reader (including assisted, failed, or unknown-outcome runs). */
  readonly seenLineages: Set<string>;
  /** All observation event IDs already seen so one observed event relabeled as multiple lineages counts at most once. */
  readonly seenEventIds: Set<string>;
  /** Lineages consumed before a verified recurrence cannot be replayed to re-graduate the reader. */
  readonly invalidatedLineages: Set<string>;
  /** Observation event IDs consumed before a verified recurrence cannot be replayed to re-graduate the reader. */
  readonly invalidatedEventIds: Set<string>;
  graduated: boolean;
}

/**
 * 2B Reader-Keyed Mastery Retirement & Recurrence Tracker (N04, N09, N12):
 * - Keyed strictly by (reader, note, conditionsKey);
 * - Deduplicates probe lineages UNIFORMLY across transfer and refuse-shortcut/boundary roles;
 * - Requires >=2 distinct unassisted first-attempt-passed `transfer` lineages AND >=1 DISTINCT `refuse-shortcut` boundary lineage;
 * - Assisted reuse, repeated/re-labelled lineages, or failed/retried attempts add ZERO calibration credit;
 * - Verified recurrence immediately invalidates graduation and restores `"warning"` exposure!
 */
export class ReaderCalibrationTracker {
  private readonly records = new Map<string, ReaderCalibrationRecord>();
  private readonly minTransfers: number;
  private readonly minBoundaries: number;
  private readonly requireEventId: boolean;

  constructor(
    options: {
      readonly minTransfers?: number;
      readonly minBoundaries?: number;
      readonly requireEventId?: boolean;
    } = {},
  ) {
    this.minTransfers = options.minTransfers ?? 2;
    this.minBoundaries = options.minBoundaries ?? 1;
    this.requireEventId = options.requireEventId ?? false;
  }

  private key(reader: string, note: string, conditionsKey = "default"): string {
    return `${reader}\u0000${note}\u0000${conditionsKey}`;
  }

  getExposure(reader: string, note: string, conditionsKey = "default"): "warning" | "index-only" {
    const rec = this.records.get(this.key(reader, note, conditionsKey));
    return rec?.graduated ? "index-only" : "warning";
  }

  recordProbe(event: PublicProbeEvent): PublicViewDecision {
    const k = this.key(event.reader, event.note, event.conditionsKey);
    let rec = this.records.get(k);
    if (!rec) {
      rec = {
        transferLineages: new Set<string>(),
        boundaryLineages: new Set<string>(),
        usedLineages: new Map<string, "transfer" | "boundary">(),
        seenLineages: new Set<string>(),
        seenEventIds: new Set<string>(),
        invalidatedLineages: new Set<string>(),
        invalidatedEventIds: new Set<string>(),
        graduated: false,
      };
      this.records.set(k, rec);
    }

    const normalizedLineage = typeof event.lineage === "string" ? event.lineage.trim() : "";
    const normalizedEventId = typeof event.eventId === "string" ? event.eventId.trim() : "";
    if (normalizedLineage.length > 0) {
      const alreadySeenLineage =
        rec.seenLineages.has(normalizedLineage) ||
        rec.usedLineages.has(normalizedLineage) ||
        rec.invalidatedLineages.has(normalizedLineage);
      const alreadySeenEvent =
        normalizedEventId.length > 0 &&
        (rec.seenEventIds.has(normalizedEventId) || rec.invalidatedEventIds.has(normalizedEventId));
      // Record every encounter (both lineage and observation eventId) FIRST so neither a
      // previously assisted/failed/unknown lineage NOR a relabeled duplicate eventId can graduate!
      rec.seenLineages.add(normalizedLineage);
      if (normalizedEventId.length > 0) {
        rec.seenEventIds.add(normalizedEventId);
      }

      const hasVerifiableEventId = !this.requireEventId || normalizedEventId.length > 0;
      const explicitlyUnassisted = event.assisted === false;
      const explicitlyFirstAttemptPassed = event.firstAttemptPassed === true;
      if (
        !alreadySeenLineage &&
        !alreadySeenEvent &&
        hasVerifiableEventId &&
        explicitlyUnassisted &&
        explicitlyFirstAttemptPassed
      ) {
        if (event.role === "transfer") {
          rec.usedLineages.set(normalizedLineage, "transfer");
          rec.transferLineages.add(normalizedLineage);
        } else if (event.role === "refuse-shortcut" || event.role === "boundary") {
          rec.usedLineages.set(normalizedLineage, "boundary");
          rec.boundaryLineages.add(normalizedLineage);
        }
      }
    }

    if (
      rec.transferLineages.size >= this.minTransfers &&
      rec.boundaryLineages.size >= this.minBoundaries
    ) {
      rec.graduated = true;
    }

    return { kind: "view", exposure: rec.graduated ? "index-only" : "warning" };
  }

  recordVerifiedRecurrence(event: PublicVerifiedRecurrenceEvent): PublicViewDecision {
    const k = this.key(event.reader, event.note, event.conditionsKey);
    const prev = this.records.get(k);
    const invalidatedLineages = new Set<string>(prev?.invalidatedLineages ?? []);
    const invalidatedEventIds = new Set<string>(prev?.invalidatedEventIds ?? []);
    if (prev) {
      for (const lin of prev.usedLineages.keys()) {
        invalidatedLineages.add(lin);
      }
      for (const lin of prev.seenLineages) {
        invalidatedLineages.add(lin);
      }
      for (const evId of prev.seenEventIds) {
        invalidatedEventIds.add(evId);
      }
    }
    this.records.set(k, {
      transferLineages: new Set<string>(),
      boundaryLineages: new Set<string>(),
      usedLineages: new Map<string, "transfer" | "boundary">(),
      seenLineages: new Set<string>(invalidatedLineages),
      seenEventIds: new Set<string>(invalidatedEventIds),
      invalidatedLineages,
      invalidatedEventIds,
      graduated: false,
    });
    return { kind: "view", exposure: "warning" };
  }
}

const NONNEGATIVE_EXPLICIT_RE =
  /\b(nonnegative|non-negative|unsigned|positive[- ]only|all positive|>= ?0|no negative\w*|without negative\w*|not negative\w*|never negative\w*|cannot be negative|can't be negative|negative\w*\s+(?:readings?|values?|numbers?)\s+(?:are\s+)?(?:not|never)\s+(?:allowed|permitted|present|possible))\b|非负|无负数/i;
const SIGNED_EXPLICIT_RE =
  /\b(signed|minus|below zero|negative\w*\s+(?:readings?|values?|numbers?)?\s*(?:are\s+)?(?:allowed|permitted|present|possible|included)?|allow(?:s|ing)?\s+negative\w*|include(?:s|ing)?\s+negative\w*|can be negative|negative)\b|有符号|允许负数|含负数/i;

const GENERIC_PREMISE_STOPWORDS = new Set([
  "reading",
  "readings",
  "value",
  "values",
  "number",
  "numbers",
  "data",
  "series",
  "input",
  "inputs",
  "all",
  "the",
  "are",
  "for",
  "with",
]);

export function classifySignPremise(text: string): "nonnegative" | "signed" | "unknown" {
  // Check explicit negation / non-negativity FIRST so "no negative readings" / "negative readings are not allowed"
  // is NEVER misclassified as signed!
  if (NONNEGATIVE_EXPLICIT_RE.test(text)) {
    return "nonnegative";
  }
  if (SIGNED_EXPLICIT_RE.test(text)) {
    return "signed";
  }
  return "unknown";
}

function scoreIntroOverlap(questionTokens: Set<string>, aboutText: string): number {
  const aboutTokens = tokenizeWords(aboutText);
  let score = 0;
  for (const tok of aboutTokens) {
    if (questionTokens.has(tok)) {
      score += 3;
      continue;
    }
    // Stem-prefix overlap (e.g. "intervals" vs "interval", "contiguous" vs "consecutive")
    for (const q of questionTokens) {
      if (q.length >= 4 && tok.length >= 4 && (q.startsWith(tok.slice(0, 5)) || tok.startsWith(q.slice(0, 5)))) {
        score += 2;
        break;
      }
    }
  }
  // Domain synonym hints for interval/length/sum vs rounding/precision (general conceptual grouping)
  if (
    (questionTokens.has("interval") || questionTokens.has("consecutive") || questionTokens.has("contiguous") || questionTokens.has("shortest")) &&
    /\b(interval|contiguous|consecutive|length)\b/i.test(aboutText)
  ) {
    score += 4;
  }
  if (
    (questionTokens.has("rounding") || questionTokens.has("precision") || questionTokens.has("float")) &&
    /\b(rounding|precision|numeric)\b/i.test(aboutText)
  ) {
    score += 4;
  }
  return score;
}

/**
 * 2B Hierarchical Book-Directory Lookup (N01, N11):
 * Strictly follows: tag -> book introductions -> ONLY best matching book's directory -> matching chapter!
 * Leaves unrelated books' directories and chapters 100% unread!
 */
export function hierarchicalBookLookup(
  tag: string,
  question: string,
  read: (pointer: string) => PublicLookupView | null,
): PublicChapterDecision | PublicAbstainDecision {
  const tagView = read(tag);
  if (!tagView || !("introductions" in tagView) || tagView.introductions.length === 0) {
    return { kind: "abstain" };
  }

  const questionTokens = new Set(tokenizeWords(question));
  let bestIntro: { readonly pointer: string; readonly directory: string; readonly score: number } | null = null;

  for (const introPtr of tagView.introductions) {
    const introView = read(introPtr);
    if (!introView || !("about" in introView)) continue;
    const score = scoreIntroOverlap(questionTokens, introView.about);
    if (!bestIntro || score > bestIntro.score) {
      bestIntro = { pointer: introPtr, directory: introView.directory, score };
    }
  }

  if (!bestIntro || bestIntro.score <= 0) {
    return { kind: "abstain" };
  }

  const dirView = read(bestIntro.directory);
  if (!dirView || !("entries" in dirView) || dirView.entries.length === 0) {
    return { kind: "abstain" };
  }

  const questionSign = classifySignPremise(question);

  let bestEntry: { readonly pointer: string; readonly score: number } | null = null;
  for (const entry of dirView.entries) {
    const entrySign = classifySignPremise(entry.premise);
    let score = 0;

    if (entrySign === "nonnegative") {
      // Nonnegative shortcut requires KNOWN nonnegative premise; contrary or unknown MUST NOT select!
      if (questionSign !== "nonnegative") continue;
      score += 20;
    } else if (entrySign === "signed") {
      // Signed chapter requires KNOWN signed/negative premise; abstain if sign condition is unknown or contradicted!
      if (questionSign !== "signed") continue;
      score += 20;
    } else {
      // Non-sign-gated chapter: require substantive (non-stopword) premise tokens to match!
      const substantiveTokens = tokenizeWords(entry.premise).filter(
        (t) => !GENERIC_PREMISE_STOPWORDS.has(t),
      );
      let matchedSubstantive = 0;
      for (const tok of substantiveTokens) {
        if (questionTokens.has(tok)) matchedSubstantive += 1;
      }
      if (substantiveTokens.length > 0 && matchedSubstantive === 0) {
        continue;
      }
      score += matchedSubstantive * 4;
    }

    if (!bestEntry || score > bestEntry.score) {
      bestEntry = { pointer: entry.pointer, score };
    }
  }

  if (!bestEntry || bestEntry.score <= 0) {
    return { kind: "abstain" };
  }

  // Fetch ONLY the selected chapter to verify compatibility against its full premise before returning!
  const chapterView = read(bestEntry.pointer);
  if (!chapterView || !("method" in chapterView)) {
    return { kind: "abstain" };
  }
  const chapterSign = classifySignPremise(chapterView.premise);
  if (chapterSign === "nonnegative" && questionSign !== "nonnegative") {
    return { kind: "abstain" };
  }
  if (chapterSign === "signed" && questionSign !== "signed") {
    return { kind: "abstain" };
  }

  return { kind: "chapter", revision: bestEntry.pointer };
}

export interface HeuristicNoteLifecycle {
  readonly revisionId: string;
  readonly exposure: ExposureState;
  readonly mandatory: boolean;
  readonly pinned: boolean;
  readonly lastQualifiedUseAt: number;
  readonly lookupCount: number;
}

/**
 * 2B Heuristic Age-Based Fading (N08):
 * - Browsing / lookup NEVER refreshes `lastQualifiedUseAt`;
 * - Only attributable qualified use refreshes relevance;
 * - Mandatory constraints and pins retain their protections!
 */
export function evaluateHeuristicExposure(
  note: HeuristicNoteLifecycle,
  nowMs: number,
  thresholds: { readonly summaryAfterMs: number; readonly cueAfterMs: number; readonly archiveAfterMs: number },
): ExposureState {
  if (note.mandatory || note.pinned) {
    return note.exposure === "archived" ? "summary" : note.exposure;
  }
  const ageMs = Math.max(0, nowMs - note.lastQualifiedUseAt);
  if (ageMs >= thresholds.archiveAfterMs) return "archived";
  if (ageMs >= thresholds.cueAfterMs) return "cue";
  if (ageMs >= thresholds.summaryAfterMs) return "summary";
  return "detail";
}

export interface DirectoryCueItem {
  readonly revisionId: string;
  readonly topic: string;
  readonly label: string;
  readonly tags: readonly string[];
  readonly grantActive: boolean;
  readonly body?: string;
}

/**
 * 2B Paged Directory Index & Local-Only Speculative Prefetch Cache (N06):
 * Handles 2,000+ cues within strict page limits; prefetch performs an actual authorized local read
 * into RAM cache with measurable bytes/reads/hits, zero remote inference, and never counts as mastery!
 */
export class PagedDirectoryIndex {
  private readonly cues: DirectoryCueItem[];
  private readonly localCache = new Map<string, { readonly item: DirectoryCueItem; readonly bytes: number }>();
  private localPrefetchCount = 0;
  private localDiskReads = 0;
  private cacheHits = 0;
  private localReadBytes = 0;

  constructor(cues: readonly DirectoryCueItem[]) {
    this.cues = [...cues];
  }

  listPage(input: {
    readonly page: number;
    readonly pageSize: number;
    readonly topic?: string;
    readonly taskTerms?: readonly string[];
    readonly budgetBytes?: number;
  }): {
    readonly items: readonly DirectoryCueItem[];
    readonly totalAuthorized: number;
    readonly hasMore: boolean;
    readonly measuredBytes: number;
    readonly remoteCalls: 0;
  } {
    const authorized = this.cues.filter((c) => c.grantActive);
    const termSet = new Set((input.taskTerms ?? []).map((t) => t.toLowerCase()));
    const filtered = authorized.filter((c) => {
      if (input.topic && c.topic !== input.topic) return false;
      if (termSet.size > 0) {
        const hay = `${c.topic} ${c.label} ${c.tags.join(" ")}`.toLowerCase();
        for (const t of termSet) {
          if (hay.includes(t)) return true;
        }
        return false;
      }
      return true;
    });
    const start = Math.max(0, input.page) * Math.max(1, input.pageSize);
    const rawSlice = filtered.slice(start, start + Math.max(1, input.pageSize));
    const items: DirectoryCueItem[] = [];
    let measuredBytes = 0;
    for (const cue of rawSlice) {
      const cueBytes = Buffer.byteLength(
        JSON.stringify({ revisionId: cue.revisionId, topic: cue.topic, label: cue.label, tags: cue.tags }),
        "utf8",
      );
      if (input.budgetBytes !== undefined && measuredBytes + cueBytes > input.budgetBytes && items.length > 0) {
        break;
      }
      items.push(cue);
      measuredBytes += cueBytes;
    }
    return {
      items,
      totalAuthorized: filtered.length,
      hasMore: start + items.length < filtered.length,
      measuredBytes,
      remoteCalls: 0,
    };
  }

  prefetchLocal(revisionIds: readonly string[]): {
    readonly prefetchedIds: readonly string[];
    readonly bytesRead: number;
    readonly localReads: number;
    readonly remoteCalls: 0;
    readonly qualifiedUseRecorded: false;
  } {
    const byId = new Map(this.cues.filter((c) => c.grantActive).map((c) => [c.revisionId, c]));
    const prefetched: string[] = [];
    let bytesRead = 0;
    let localReads = 0;
    for (const id of revisionIds) {
      const cue = byId.get(id);
      if (!cue) continue;
      if (!this.localCache.has(id)) {
        const serialized = JSON.stringify(cue);
        const bytes = Buffer.byteLength(serialized, "utf8");
        this.localCache.set(id, { item: structuredClone(cue), bytes });
        this.localDiskReads += 1;
        this.localReadBytes += bytes;
        bytesRead += bytes;
        localReads += 1;
      }
      prefetched.push(id);
    }
    this.localPrefetchCount += prefetched.length;
    return {
      prefetchedIds: prefetched,
      bytesRead,
      localReads,
      remoteCalls: 0,
      qualifiedUseRecorded: false,
    };
  }

  readItem(revisionId: string): {
    readonly item: DirectoryCueItem | null;
    readonly cacheHit: boolean;
    readonly bytes: number;
    readonly remoteCalls: 0;
    readonly qualifiedUseRecorded: false;
  } {
    const current = this.cues.find((c) => c.revisionId === revisionId && c.grantActive);
    if (!current) {
      this.localCache.delete(revisionId);
      return { item: null, cacheHit: false, bytes: 0, remoteCalls: 0, qualifiedUseRecorded: false };
    }
    const cached = this.localCache.get(revisionId);
    if (cached) {
      this.cacheHits += 1;
      return {
        item: structuredClone(cached.item),
        cacheHit: true,
        bytes: cached.bytes,
        remoteCalls: 0,
        qualifiedUseRecorded: false,
      };
    }
    const bytes = Buffer.byteLength(JSON.stringify(current), "utf8");
    this.localDiskReads += 1;
    this.localReadBytes += bytes;
    this.localCache.set(revisionId, { item: structuredClone(current), bytes });
    return {
      item: structuredClone(current),
      cacheHit: false,
      bytes,
      remoteCalls: 0,
      qualifiedUseRecorded: false,
    };
  }

  getCacheStats(): {
    readonly localPrefetchCount: number;
    readonly localDiskReads: number;
    readonly cacheHits: number;
    readonly localReadBytes: number;
    readonly cachedEntries: number;
    readonly remoteCalls: 0;
  } {
    return {
      localPrefetchCount: this.localPrefetchCount,
      localDiskReads: this.localDiskReads,
      cacheHits: this.cacheHits,
      localReadBytes: this.localReadBytes,
      cachedEntries: this.localCache.size,
      remoteCalls: 0,
    };
  }

  getLocalPrefetchCount(): number {
    return this.localPrefetchCount;
  }
}

export interface DormantLeadRecord {
  readonly revisionId: string;
  readonly tag: string;
  readonly lastQualifiedUseAt: number;
  readonly pinned: boolean;
  readonly referencedByActiveChapterIds: readonly string[];
  readonly inFlightReaderPins: number;
  readonly exclusivePointers: readonly string[];
}

/**
 * 2B Dependency-Aware Orphan Collection (N13):
 * - Preserves leads still supporting active chapter exceptions, pinned leads, or leads held by in-flight readers;
 * - Collects eligible unpinned orphans along with their exclusive pointers while keeping shared classification tags intact!
 */
export function collectDormantOrphans(input: {
  readonly leads: readonly DormantLeadRecord[];
  readonly nowMs: number;
  readonly maxDormantAgeMs: number;
}): {
  readonly retainedIds: readonly string[];
  readonly collectedIds: readonly string[];
  readonly clearedExclusivePointers: readonly string[];
  readonly preservedSharedTags: readonly string[];
} {
  const retainedIds: string[] = [];
  const collectedIds: string[] = [];
  const clearedExclusivePointers: string[] = [];
  const preservedSharedTags = new Set<string>();

  for (const lead of input.leads) {
    const ageMs = Math.max(0, input.nowMs - lead.lastQualifiedUseAt);
    const isProtected =
      lead.pinned ||
      lead.referencedByActiveChapterIds.length > 0 ||
      lead.inFlightReaderPins > 0 ||
      ageMs < input.maxDormantAgeMs;

    if (isProtected) {
      retainedIds.push(lead.revisionId);
      preservedSharedTags.add(lead.tag);
    } else {
      collectedIds.push(lead.revisionId);
      for (const ptr of lead.exclusivePointers) {
        clearedExclusivePointers.push(ptr);
      }
    }
  }

  return {
    retainedIds,
    collectedIds,
    clearedExclusivePointers,
    preservedSharedTags: [...preservedSharedTags],
  };
}
