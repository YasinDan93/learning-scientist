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
  if (!containsHan(norm)) return base;

  const out: string[] = [];
  const seen = new Set<string>();
  for (const tag of base) pushTag(out, seen, tag);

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
