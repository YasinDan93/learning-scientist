// r11 2b.1 prompt recall tag extraction for host hooks and MCP (Spec §2 T-1).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex sites. Zero domain vocabulary.

import { tokenizeContent } from "./legacy-rate-extractor.ts";
import { containsHan, extractRateFromPlainText, parseRateQuestion } from "./multilingual-rate.ts";

export const MAX_RECALL_TAGS = 64;

const isHanCode = (cp: number): boolean =>
  (cp >= 0x3400 && cp <= 0x4dbf) ||
  (cp >= 0x4e00 && cp <= 0x9fff) ||
  (cp >= 0xf900 && cp <= 0xfaff) ||
  (cp >= 0x20000 && cp <= 0x2ebef);

const isAsciiUpper = (c: number): boolean => c >= 0x41 && c <= 0x5a;
const isAsciiLower = (c: number): boolean => c >= 0x61 && c <= 0x7a;
const isAsciiDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isAsciiAlnum = (c: number): boolean => isAsciiUpper(c) || isAsciiLower(c) || isAsciiDigit(c);
const isIdentSep = (c: number): boolean => c === 0x5f || c === 0x2d || c === 0x2e || c === 0x2f;
const isIdentChar = (c: number): boolean => isAsciiAlnum(c) || isIdentSep(c);

function extractIdentifierPartTags(text: string): string[] {
  const parts: string[] = [];
  let i = 0;
  while (i < text.length) {
    if (!isIdentChar(text.charCodeAt(i))) {
      i += 1;
      continue;
    }
    const start = i;
    while (i < text.length && isIdentChar(text.charCodeAt(i))) {
      i += 1;
    }
    const segment = text.slice(start, i);
    const segParts: string[] = [];
    let chunkStart = 0;
    for (let k = 0; k <= segment.length; k += 1) {
      if (k === segment.length || isIdentSep(segment.charCodeAt(k))) {
        if (k > chunkStart) {
          const chunk = segment.slice(chunkStart, k);
          let wordStart = 0;
          for (let j = 1; j < chunk.length; j += 1) {
            const prev = chunk.charCodeAt(j - 1);
            const curr = chunk.charCodeAt(j);
            const isCamelBoundary =
              ((isAsciiLower(prev) || isAsciiDigit(prev)) && isAsciiUpper(curr)) ||
              (isAsciiUpper(prev) &&
                isAsciiUpper(curr) &&
                j + 1 < chunk.length &&
                isAsciiLower(chunk.charCodeAt(j + 1)));
            if (isCamelBoundary) {
              segParts.push(chunk.slice(wordStart, j));
              wordStart = j;
            }
          }
          segParts.push(chunk.slice(wordStart));
        }
        chunkStart = k + 1;
      }
    }
    if (segParts.length >= 2) {
      for (const rawPart of segParts) {
        if (rawPart.length >= 2) {
          parts.push(rawPart.toLowerCase());
        }
      }
    }
  }
  return parts;
}

function pushTag(out: string[], seen: Set<string>, tag: string): void {
  if (out.length >= MAX_RECALL_TAGS || tag.length === 0 || seen.has(tag)) return;
  seen.add(tag);
  out.push(tag);
}

function appendRateUnitTags(
  out: string[],
  seen: Set<string>,
  outUnit: string,
  inUnit: string,
  condKey: string | null,
): void {
  if (outUnit.length > 0) {
    pushTag(out, seen, outUnit);
    pushTag(out, seen, `${outUnit}s`);
  }
  if (inUnit.length > 0) {
    pushTag(out, seen, inUnit);
    pushTag(out, seen, `${inUnit}s`);
  }
  if (condKey && condKey.length > 0) {
    if (outUnit.length > 0) pushTag(out, seen, `${outUnit}:${condKey}`);
    if (inUnit.length > 0) pushTag(out, seen, `${inUnit}:${condKey}`);
  }
}

export function recallTagsForPrompt(prompt: string): string[] {
  const base = Array.from(new Set(tokenizeContent(prompt)));
  const norm = prompt.normalize("NFKC");
  const identParts = extractIdentifierPartTags(norm);

  if (!containsHan(norm)) {
    if (identParts.length === 0) return base;
    const out = [...base];
    const seen = new Set<string>(base);
    for (const part of identParts) {
      if (!seen.has(part)) {
        seen.add(part);
        out.push(part);
      }
    }
    return out;
  }

  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of base) pushTag(out, seen, tag);
  for (const part of identParts) pushTag(out, seen, part);

  const q = parseRateQuestion(prompt);
  if (q) appendRateUnitTags(out, seen, q.askedOutputUnit, q.inputUnit, q.condition?.conditionKey ?? null);
  const r = extractRateFromPlainText(prompt);
  if (r) appendRateUnitTags(out, seen, r.outputUnit, r.inputUnit, r.condition?.conditionKey ?? null);

  for (let i = 0; i < norm.length && out.length < MAX_RECALL_TAGS; ) {
    const cp = norm.codePointAt(i)!;
    if (!isHanCode(cp)) {
      i += cp > 0xffff ? 2 : 1;
      continue;
    }
    const chars: string[] = [];
    while (i < norm.length) {
      const nextCp = norm.codePointAt(i)!;
      if (!isHanCode(nextCp)) break;
      chars.push(String.fromCodePoint(nextCp));
      i += nextCp > 0xffff ? 2 : 1;
    }
    if (chars.length >= 2 && chars.length <= 8) pushTag(out, seen, chars.join(""));
    for (let k = 0; k + 1 < chars.length && out.length < MAX_RECALL_TAGS; k += 1) {
      pushTag(out, seen, `${chars[k]!}${chars[k + 1]!}`);
    }
  }
  return out;
}
