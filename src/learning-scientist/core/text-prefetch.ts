// r11 P1/P2 text-prefetch tokenizer, Okapi BM25 ranker, frozen constants, and synchronous scope helper.
// Contract: docs/learning-scientist/product/r11-p1-spec.md (§1, §1.1).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero external dependencies. Zero domain vocabulary.

export interface TextPrefetchConfig {
  readonly maxNotes: number;
  readonly maxBytes: number;
  readonly minRelativeScore: number;
}

export interface Bm25Doc {
  readonly id: string;
  readonly text: string;
}

export interface Bm25Params {
  readonly k1?: number;
  readonly b?: number;
}

export interface Bm25RankedDoc {
  readonly id: string;
  readonly score: number;
}

export type PrefetchNoteSource = "tag" | "text" | "both";

export interface TextPrefetchCompileTelemetry {
  readonly noteSources: Readonly<Record<string, PrefetchNoteSource>>;
  readonly textOnlyRevisionIds: readonly string[];
  readonly textOnlyClaimKeys: readonly string[];
  readonly textOnlyAddedCount: number;
  readonly textOnlyAddedBytes: number;
}

export const TEXT_PREFETCH_DEFAULTS: TextPrefetchConfig = Object.freeze({
  maxNotes: 5,
  maxBytes: 4096,
  minRelativeScore: 0.35,
});

export const RETRIEVED_NOTES_LINE =
  "Notes already retrieved for this task follow. Call ls_recall only if they do not cover what you need.";

const DEFAULT_BM25_K1 = 1.2;
const DEFAULT_BM25_B = 0.75;

function isAsciiUpper(c: number): boolean {
  return c >= 0x41 && c <= 0x5a;
}

function isAsciiLower(c: number): boolean {
  return c >= 0x61 && c <= 0x7a;
}

function isAsciiDigit(c: number): boolean {
  return c >= 0x30 && c <= 0x39;
}

function isAsciiAlnum(c: number): boolean {
  return isAsciiUpper(c) || isAsciiLower(c) || isAsciiDigit(c);
}

/**
 * Returns true for CJK Unified Ideographs and extensions per spec §1.1:
 * U+3400-4DBF, U+4E00-9FFF, U+F900-FAFF, U+20000-2EBEF.
 */
function isHanCodePoint(cp: number): boolean {
  return (
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0x20000 && cp <= 0x2ebef)
  );
}

function emitAsciiRun(run: string, out: string[]): void {
  if (run.length === 0) return;
  out.push(run.toLowerCase());

  // Emit camelCase / acronym-boundary subparts when the run has internal case transitions.
  let partStart = 0;
  let splitCount = 0;
  const parts: string[] = [];
  for (let j = 1; j < run.length; j += 1) {
    const prev = run.charCodeAt(j - 1);
    const curr = run.charCodeAt(j);
    const isCamelBoundary =
      ((isAsciiLower(prev) || isAsciiDigit(prev)) && isAsciiUpper(curr)) ||
      (isAsciiUpper(prev) &&
        isAsciiUpper(curr) &&
        j + 1 < run.length &&
        isAsciiLower(run.charCodeAt(j + 1)));
    if (isCamelBoundary) {
      parts.push(run.slice(partStart, j).toLowerCase());
      partStart = j;
      splitCount += 1;
    }
  }
  if (splitCount > 0) {
    parts.push(run.slice(partStart).toLowerCase());
    for (let k = 0; k < parts.length; k += 1) {
      const part = parts[k]!;
      if (part.length > 0) {
        out.push(part);
      }
    }
  }
}

function emitHanRun(hanChars: readonly string[], out: string[]): void {
  const len = hanChars.length;
  if (len === 0) return;
  for (let i = 0; i < len; i += 1) {
    out.push(hanChars[i]!);
  }
  for (let i = 0; i + 1 < len; i += 1) {
    out.push(`${hanChars[i]!}${hanChars[i + 1]!}`);
  }
}

/**
 * Spec §1.1 pure tokenizer for text prefetch:
 * - Contiguous ASCII alphanumeric runs -> lowercased full run plus camelCase subparts when case transitions occur.
 * - Contiguous Han ideograph runs (U+3400-4DBF, U+4E00-9FFF, U+F900-FAFF, U+20000-2EBEF) -> each unigram + each adjacent bigram.
 * - All other characters (including `- _ . /`, punctuation, whitespace, non-CJK non-ASCII) act as separators.
 * - Preserves duplicates; empty input returns `[]`.
 */
export function tokenizeForPrefetch(text: string): string[] {
  if (text.length === 0) {
    return [];
  }
  const tokens: string[] = [];
  let asciiStart = -1;
  let hanRun: string[] = [];

  const flushAscii = (endIdx: number): void => {
    if (asciiStart >= 0) {
      emitAsciiRun(text.slice(asciiStart, endIdx), tokens);
      asciiStart = -1;
    }
  };

  const flushHan = (): void => {
    if (hanRun.length > 0) {
      emitHanRun(hanRun, tokens);
      hanRun = [];
    }
  };

  for (let i = 0; i < text.length; ) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;

    if (cp <= 0x7f && isAsciiAlnum(cp)) {
      flushHan();
      if (asciiStart < 0) {
        asciiStart = i;
      }
      i += step;
      continue;
    }

    if (isHanCodePoint(cp)) {
      flushAscii(i);
      hanRun.push(String.fromCodePoint(cp));
      i += step;
      continue;
    }

    flushAscii(i);
    flushHan();
    i += step;
  }

  flushAscii(text.length);
  flushHan();
  return tokens;
}

/**
 * Spec §1.1 deterministic Okapi BM25 ranker:
 * - k1 = 1.2, b = 0.75 (overridable via params).
 * - idf = ln(1 + (N - n + 0.5) / (n + 0.5)).
 * - Query tokens are deduplicated.
 * - Returns only strictly positive finite scores, sorted by score DESC then id UTF-16 ASC.
 */
export function rankNotesByBm25(
  query: string,
  docs: readonly Bm25Doc[],
  params?: Bm25Params,
): Bm25RankedDoc[] {
  const nDocs = docs.length;
  if (nDocs === 0) {
    return [];
  }

  const rawQueryTokens = tokenizeForPrefetch(query);
  if (rawQueryTokens.length === 0) {
    return [];
  }
  const queryTerms = Array.from(new Set<string>(rawQueryTokens));

  const k1 =
    params?.k1 !== undefined && Number.isFinite(params.k1) && params.k1 >= 0
      ? params.k1
      : DEFAULT_BM25_K1;
  const b =
    params?.b !== undefined && Number.isFinite(params.b) && params.b >= 0 && params.b <= 1
      ? params.b
      : DEFAULT_BM25_B;

  const docTermFreqs: Map<string, number>[] = new Array(nDocs);
  const docLengths: number[] = new Array(nDocs);
  const df = new Map<string, number>();
  let totalLen = 0;

  for (let i = 0; i < nDocs; i += 1) {
    const docTokens = tokenizeForPrefetch(docs[i]!.text);
    const dl = docTokens.length;
    docLengths[i] = dl;
    totalLen += dl;

    const tf = new Map<string, number>();
    for (let j = 0; j < dl; j += 1) {
      const tok = docTokens[j]!;
      tf.set(tok, (tf.get(tok) ?? 0) + 1);
    }
    docTermFreqs[i] = tf;
    for (const term of tf.keys()) {
      df.set(term, (df.get(term) ?? 0) + 1);
    }
  }

  const avgdl = totalLen / nDocs;
  if (avgdl <= 0) {
    return [];
  }

  const results: Bm25RankedDoc[] = [];
  for (let i = 0; i < nDocs; i += 1) {
    const dl = docLengths[i]!;
    if (dl === 0) continue;
    const tfMap = docTermFreqs[i]!;
    const normFactor = k1 * (1 - b + (b * dl) / avgdl);
    let score = 0;

    for (let q = 0; q < queryTerms.length; q += 1) {
      const term = queryTerms[q]!;
      const tf = tfMap.get(term);
      if (tf === undefined || tf === 0) continue;
      const docFreq = df.get(term);
      if (docFreq === undefined || docFreq === 0) continue;
      const idf = Math.log(1 + (nDocs - docFreq + 0.5) / (docFreq + 0.5));
      score += idf * ((tf * (k1 + 1)) / (tf + normFactor));
    }

    if (score > 0 && Number.isFinite(score)) {
      results.push({ id: docs[i]!.id, score });
    }
  }

  results.sort(
    (a, bEntry) =>
      bEntry.score - a.score || (a.id < bEntry.id ? -1 : a.id > bEntry.id ? 1 : 0),
  );
  return results;
}

// ---- Synchronous ambient scope for hook/pipeline -> kernel.compile propagation ----

interface ActiveTextPrefetchScope {
  readonly config: TextPrefetchConfig;
  telemetry: TextPrefetchCompileTelemetry | null;
}

const activeScopeStack: ActiveTextPrefetchScope[] = [];

export function currentTextPrefetchScope(): ActiveTextPrefetchScope | null {
  return activeScopeStack.length > 0 ? activeScopeStack[activeScopeStack.length - 1]! : null;
}

export function withTextPrefetchScope<T>(
  config: TextPrefetchConfig,
  fn: () => T,
): { readonly result: T; readonly telemetry: TextPrefetchCompileTelemetry | null } {
  const scope: ActiveTextPrefetchScope = { config, telemetry: null };
  activeScopeStack.push(scope);
  try {
    const result = fn();
    return { result, telemetry: scope.telemetry };
  } finally {
    activeScopeStack.pop();
  }
}

// ---- Synchronous ambient scope for R1-1 host-injection default recall level ----

export type InjectionDefaultLevel = "cue" | "summary" | "detail";

const injectionDefaultLevelStack: InjectionDefaultLevel[] = [];

export function getInjectionDefaultLevel(): InjectionDefaultLevel | null {
  return injectionDefaultLevelStack.length > 0
    ? injectionDefaultLevelStack[injectionDefaultLevelStack.length - 1]!
    : null;
}

export function withInjectionDefaultLevelScope<T>(
  level: InjectionDefaultLevel,
  fn: () => T,
): T {
  injectionDefaultLevelStack.push(level);
  try {
    return fn();
  } finally {
    injectionDefaultLevelStack.pop();
  }
}
