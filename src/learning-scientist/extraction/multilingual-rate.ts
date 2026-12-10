// r11 2b Chinese and mixed-script rate/condition/question parser and script attribution (Spec §2 Z-1..Z-6, §3 X-1).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex sites. Zero domain vocabulary.

import { hasUncoveredQuantitativeText } from "../core/coverage.ts";
import {
  extractLinearRateFromText,
  normalizeUnit,
  parseLinearRateQuestion,
  type ExtractedLinearRate,
  type ExtractedOperatingCondition,
} from "./legacy-rate-extractor.ts";

type TokenKind = "number" | "latin" | "han" | "slash";
interface ScanToken { readonly kind: TokenKind; readonly text: string; readonly start: number; readonly end: number }
interface SplitClause { readonly text: string; readonly endsWithQuestion: boolean }
interface ParsedRateHit { readonly rate: number; readonly outputUnit: string; readonly inputUnit: string }

const VERBS_DESC = ["一共有", "一共是", "共有", "会有", "产生", "包含", "对应", "等于", "输出", "有", "是", "为"] as const;
const TAIL_SUFFIXES = ["应该", "一共", "的", "了", "呢", "吧", "啊", "下", "时", "都", "也", "就", "共", "应", "会", "吗"] as const;
const COND_POS_PRE = ["仅在", "只在", "处于", "开启", "打开", "仅", "只", "在", "于", "当"] as const;
const COND_NEG_PRE = ["未开启", "不在", "关闭", "禁用"] as const;
const COND_NEG_SUF = ["未开启", "关闭", "禁用", "关"] as const;
const NEG_TERMS = ["而不是", "不是", "并非", "不再", "以前", "之前", "原来", "错误", "误"] as const;
const HYP_TERMS = ["可能", "也许", "大概", "如果", "假设", "假如", "估计", "是否", "尚未", "未测", "没测", "还没", "猜", "吗"] as const;
const CORR_TERMS = ["应该是", "更正", "纠正", "应为", "改为"] as const;
const LATIN_DET = new Set(["this", "that", "the", "a", "an", "any", "each", "every"]);
const LATIN_NEG_PRE = new Set(["without", "outside", "not", "no"]);
const LATIN_NEG_SUF = new Set(["disabled", "off", "inactive", "disengaged"]);

const isHanCode = (cp: number): boolean =>
  (cp >= 0x3400 && cp <= 0x4dbf) || (cp >= 0x4e00 && cp <= 0x9fff) || (cp >= 0xf900 && cp <= 0xfaff) || (cp >= 0x20000 && cp <= 0x2ebef);
const isDigit = (c: number): boolean => c >= 0x30 && c <= 0x39;
const isLetter = (c: number): boolean => (c >= 0x41 && c <= 0x5a) || (c >= 0x61 && c <= 0x7a);
const isLatinChar = (c: number): boolean => isLetter(c) || isDigit(c) || c === 0x5f || c === 0x2d;
const isOtherLetter = (cp: number): boolean =>
  cp >= 0x80 && !isHanCode(cp) && ((cp >= 0x00c0 && cp <= 0x024f) || (cp >= 0x0370 && cp <= 0x1fff) || (cp >= 0x3040 && cp <= 0x33ff) || (cp >= 0xac00 && cp <= 0xd7af));

export function containsHan(s: string): boolean {
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!;
    if (isHanCode(cp)) return true;
    i += cp > 0xffff ? 2 : 1;
  }
  return false;
}

function hasDigit(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) if (isDigit(s.charCodeAt(i))) return true;
  return false;
}
function hasAsciiLetter(s: string): boolean {
  for (let i = 0; i < s.length; i += 1) if (isLetter(s.charCodeAt(i))) return true;
  return false;
}
function hasAnyLetter(s: string): boolean {
  for (let i = 0; i < s.length; ) {
    const cp = s.codePointAt(i)!;
    if (isHanCode(cp) || isLetter(cp) || isOtherLetter(cp)) return true;
    i += cp > 0xffff ? 2 : 1;
  }
  return false;
}

function splitClauses(norm: string): SplitClause[] {
  const out: SplitClause[] = [];
  let start = 0;
  for (let i = 0; i < norm.length; i += 1) {
    const ch = norm[i]!;
    const isDot = ch === "." && !(i > 0 && i + 1 < norm.length && isDigit(norm.charCodeAt(i - 1)) && isDigit(norm.charCodeAt(i + 1)));
    if (ch !== "。" && !isDot && ch !== "!" && ch !== "?" && ch !== ";" && ch !== "\n" && ch !== "\r") continue;
    const part = norm.slice(start, i).trim();
    if (part.length > 0) out.push({ text: part, endsWithQuestion: ch === "?" });
    start = i + 1;
  }
  const tail = norm.slice(start).trim();
  if (tail.length > 0) out.push({ text: tail, endsWithQuestion: false });
  return out;
}

function tokenizeClause(clause: string): ScanToken[] {
  const out: ScanToken[] = [];
  for (let i = 0; i < clause.length; ) {
    const code = clause.charCodeAt(i);
    if (code === 0x2f) {
      out.push({ kind: "slash", text: "/", start: i, end: i + 1 });
      i += 1;
    } else if (isDigit(code)) {
      const start = i;
      i += 1;
      while (i < clause.length && isDigit(clause.charCodeAt(i))) i += 1;
      if (i + 1 < clause.length && clause[i] === "." && isDigit(clause.charCodeAt(i + 1))) {
        i += 2;
        while (i < clause.length && isDigit(clause.charCodeAt(i))) i += 1;
      }
      out.push({ kind: "number", text: clause.slice(start, i), start, end: i });
    } else if (isLetter(code)) {
      const start = i;
      i += 1;
      while (i < clause.length && isLatinChar(clause.charCodeAt(i))) i += 1;
      out.push({ kind: "latin", text: clause.slice(start, i), start, end: i });
    } else {
      const cp = clause.codePointAt(i)!;
      if (isHanCode(cp)) {
        const start = i;
        i += cp > 0xffff ? 2 : 1;
        while (i < clause.length) {
          const nextCp = clause.codePointAt(i)!;
          if (!isHanCode(nextCp)) break;
          i += nextCp > 0xffff ? 2 : 1;
        }
        out.push({ kind: "han", text: clause.slice(start, i), start, end: i });
      } else {
        i += cp > 0xffff ? 2 : 1;
      }
    }
  }
  return out;
}

function cleanZhUnit(raw: string): string {
  let s = raw;
  let changed = true;
  while (changed && s.length > 0) {
    changed = false;
    for (const suf of TAIL_SUFFIXES) {
      if (s.endsWith(suf)) {
        s = s.slice(0, s.length - suf.length);
        changed = true;
        break;
      }
    }
  }
  return s;
}

function stripVerbAndTail(raw: string): string {
  let s = raw;
  for (const verb of VERBS_DESC) {
    if (s.endsWith(verb)) { s = s.slice(0, s.length - verb.length); break; }
  }
  return cleanZhUnit(s);
}

function stripMeiYiGe(raw: string): string {
  let s = raw;
  if (s.startsWith("每")) s = s.slice(1);
  if (s.startsWith("一")) s = s.slice(1);
  if (s.startsWith("个")) s = s.slice(1);
  return s;
}

const stripGe = (s: string): string => (s.startsWith("个") ? s.slice(1) : s);
const endsWithMei = (s: string): boolean => s.endsWith("每一个") || s.endsWith("每个") || s.endsWith("每一") || s.endsWith("每");
const isVerbOnlyHan = (s: string): boolean => s.length > 0 && stripVerbAndTail(s).length === 0;
const hasTerm = (s: string, terms: readonly string[]): boolean => terms.some((t) => s.includes(t));

function hasNegation(text: string): boolean {
  for (const term of NEG_TERMS) {
    if (term !== "误") { if (text.includes(term)) return true; continue; }
    let idx = text.indexOf("误");
    while (idx >= 0) {
      if (idx === 0 || text[idx - 1] !== "无") return true;
      idx = text.indexOf("误", idx + 1);
    }
  }
  return false;
}

function readRightUnit(tokens: readonly ScanToken[], idx: number): { readonly unit: string; readonly nextIdx: number } | null {
  const t1 = tokens[idx];
  if (!t1) return null;
  if (t1.kind === "latin") return { unit: normalizeUnit(t1.text), nextIdx: idx + 1 };
  if (t1.kind !== "han") return null;
  if (t1.text === "个") {
    const t2 = tokens[idx + 1];
    if (!t2) return null;
    if (t2.kind === "latin") return { unit: normalizeUnit(t2.text), nextIdx: idx + 2 };
    if (t2.kind === "han") {
      const u = cleanZhUnit(t2.text);
      return u.length > 0 ? { unit: u, nextIdx: idx + 2 } : null;
    }
    return null;
  }
  const u = cleanZhUnit(stripGe(t1.text));
  return u.length > 0 ? { unit: u, nextIdx: idx + 1 } : null;
}

function readFollowingInputUnit(tokens: readonly ScanToken[], idx: number, inlineTail: string): string {
  if (inlineTail.length > 0) return cleanZhUnit(inlineTail);
  const next = tokens[idx];
  if (next?.kind === "latin") return normalizeUnit(next.text);
  if (next?.kind === "han") return cleanZhUnit(next.text);
  return "";
}

function parseForm3At(tokens: readonly ScanToken[], numIdx: number, rate: number): ParsedRateHit | null {
  const outRead = readRightUnit(tokens, numIdx + 1);
  if (!outRead || tokens[outRead.nextIdx]?.kind !== "slash") return null;
  const inTok = tokens[outRead.nextIdx + 1];
  if (!inTok) return null;
  const inputUnit =
    inTok.kind === "latin"
      ? normalizeUnit(inTok.text)
      : inTok.kind === "han"
        ? readFollowingInputUnit(tokens, outRead.nextIdx + 2, stripMeiYiGe(inTok.text))
        : "";
  return inputUnit.length > 0 && inputUnit !== outRead.unit ? { rate, outputUnit: outRead.unit, inputUnit } : null;
}

function parseForm2At(tokens: readonly ScanToken[], numIdx: number, rate: number): ParsedRateHit | null {
  const t1 = tokens[numIdx + 1];
  if (!t1) return null;
  if (t1.kind === "han" && t1.text.includes("每")) {
    const mIdx = t1.text.indexOf("每");
    const outputUnit = cleanZhUnit(stripGe(t1.text.slice(0, mIdx)));
    if (outputUnit.length === 0) return null;
    const inputUnit = readFollowingInputUnit(tokens, numIdx + 2, stripMeiYiGe(t1.text.slice(mIdx)));
    return inputUnit.length > 0 && inputUnit !== outputUnit ? { rate, outputUnit, inputUnit } : null;
  }
  const outRead = readRightUnit(tokens, numIdx + 1);
  if (!outRead) return null;
  const meiTok = tokens[outRead.nextIdx];
  if (!meiTok || meiTok.kind !== "han" || !meiTok.text.startsWith("每")) return null;
  const inputUnit = readFollowingInputUnit(tokens, outRead.nextIdx + 1, stripMeiYiGe(meiTok.text));
  return inputUnit.length > 0 && inputUnit !== outRead.unit ? { rate, outputUnit: outRead.unit, inputUnit } : null;
}

function parseForm1At(tokens: readonly ScanToken[], numIdx: number, rate: number): ParsedRateHit | null {
  const outRead = readRightUnit(tokens, numIdx + 1);
  if (!outRead) return null;
  let cur = numIdx - 1;
  if (cur < 0) return null;
  if (tokens[cur]!.kind === "han" && !tokens[cur]!.text.includes("每") && isVerbOnlyHan(tokens[cur]!.text)) cur -= 1;
  if (cur < 0) return null;
  const tok = tokens[cur]!;
  let inputUnit = "";
  if (tok.kind === "han" && tok.text.includes("每")) {
    inputUnit = stripVerbAndTail(stripMeiYiGe(tok.text.slice(tok.text.lastIndexOf("每"))));
  } else if (tok.kind === "latin" || tok.kind === "han") {
    const prev = tokens[cur - 1];
    if (!prev || prev.kind !== "han" || !endsWithMei(prev.text)) return null;
    inputUnit = tok.kind === "latin" ? normalizeUnit(tok.text) : stripVerbAndTail(tok.text);
  } else {
    return null;
  }
  return inputUnit.length > 0 && inputUnit !== outRead.unit ? { rate, outputUnit: outRead.unit, inputUnit } : null;
}

function extractClauseRates(clause: string, tokens: readonly ScanToken[]): ParsedRateHit[] {
  const hits: ParsedRateHit[] = [];
  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind !== "number" || (tok.start > 0 && clause[tok.start - 1] === "-")) continue;
    const rate = Number(tok.text);
    if (!Number.isFinite(rate) || rate < 0) continue;
    const hit = parseForm3At(tokens, i, rate) ?? parseForm2At(tokens, i, rate) ?? parseForm1At(tokens, i, rate);
    if (hit !== null) hits.push(hit);
  }
  return hits;
}

export function extractZhOperatingCondition(text: string): ExtractedOperatingCondition | null {
  const norm = text.normalize("NFKC");
  const strictOnly = norm.includes("仅") || norm.includes("只在");
  const tokens = tokenizeClause(norm);

  for (let i = 0; i < tokens.length; i += 1) {
    const tok = tokens[i]!;
    if (tok.kind !== "han") continue;
    const modeIdx = tok.text.indexOf("模式");
    if (modeIdx < 0) continue;
    const before = tok.text.slice(0, modeIdx);
    const after = tok.text.slice(modeIdx + 2);
    let bestEnd = -1;
    let bestLen = -1;
    let negPre = false;
    const scanPre = (list: readonly string[], isNeg: boolean) => {
      for (const p of list) {
        const idx = before.lastIndexOf(p);
        if (idx < 0) continue;
        const end = idx + p.length;
        if (end > bestEnd || (end === bestEnd && p.length > bestLen)) { bestEnd = end; bestLen = p.length; negPre = isNeg; }
      }
    };
    scanPre(COND_POS_PRE, false);
    scanPre(COND_NEG_PRE, true);

    const modifier = bestEnd >= 0 ? before.slice(bestEnd) : before;
    if (modifier.length < 1 || modifier.length > 8) continue;
    if (bestEnd < 0 && i > 0 && tokens[i - 1]!.kind === "han") {
      negPre = COND_NEG_PRE.some((p) => tokens[i - 1]!.text.endsWith(p));
    }
    let negSuf = COND_NEG_SUF.some((s) => after.startsWith(s));
    if (!negSuf && after.length === 0 && i + 1 < tokens.length && tokens[i + 1]!.kind === "han") {
      negSuf = COND_NEG_SUF.some((s) => tokens[i + 1]!.text.startsWith(s));
    }
    const isDisabled = negPre || negSuf;
    const baseKey = `${modifier}模式`;
    const conditionKey = isDisabled ? `${baseKey}:disabled` : baseKey;
    return { conditionKey, conditionLabel: isDisabled ? `${baseKey} disabled` : baseKey, strictOnly, tokens: Array.from(new Set([conditionKey, baseKey, modifier])) };
  }

  for (let i = 1; i < tokens.length; i += 1) {
    const cur = tokens[i]!;
    const prev = tokens[i - 1]!;
    if (cur.kind !== "latin" || cur.text.toLowerCase() !== "mode" || prev.kind !== "latin") continue;
    const word = prev.text.toLowerCase();
    if (LATIN_DET.has(word)) continue;
    let isDisabled = false;
    if (i >= 2) {
      const b = tokens[i - 2]!;
      if (b.kind === "han" && COND_NEG_PRE.some((p) => b.text.endsWith(p))) isDisabled = true;
      else if (b.kind === "latin" && LATIN_NEG_PRE.has(b.text.toLowerCase())) isDisabled = true;
    }
    if (!isDisabled && i + 1 < tokens.length) {
      const a = tokens[i + 1]!;
      if (a.kind === "han" && COND_NEG_SUF.some((s) => a.text.startsWith(s))) isDisabled = true;
      else if (a.kind === "latin" && LATIN_NEG_SUF.has(a.text.toLowerCase())) isDisabled = true;
      else if (a.kind === "latin" && a.text.toLowerCase() === "is" && i + 2 < tokens.length && tokens[i + 2]!.kind === "latin") {
        const w2 = tokens[i + 2]!.text.toLowerCase();
        if (LATIN_NEG_SUF.has(w2) || w2 === "not") isDisabled = true;
      }
    }
    const baseKey = `${word}_mode`;
    const conditionKey = isDisabled ? `${baseKey}:disabled` : baseKey;
    return { conditionKey, conditionLabel: isDisabled ? `${word} mode disabled` : `${word} mode`, strictOnly, tokens: Array.from(new Set([word, "mode", baseKey, conditionKey])) };
  }
  return null;
}

export function extractZhLinearRate(text: string): ExtractedLinearRate | null {
  const norm = text.normalize("NFKC");
  const confirmed: ParsedRateHit[] = [];
  const hypotheses: ParsedRateHit[] = [];
  let isExplicitCorrection = false;

  for (const clause of splitClauses(norm)) {
    const hasCorr = hasTerm(clause.text, CORR_TERMS);
    if (hasCorr) isExplicitCorrection = true;
    if (hasNegation(clause.text) && !hasCorr) continue;

    const tokens = tokenizeClause(clause.text);
    const clauseHasDigit = hasDigit(clause.text);
    let hits = extractClauseRates(clause.text, tokens);
    if (hits.length === 0 && clauseHasDigit && !containsHan(clause.text) && !hasUncoveredQuantitativeText(clause.text)) {
      const legacy = extractLinearRateFromText(clause.text);
      if (legacy !== null) {
        hits = [{ rate: legacy.rate, outputUnit: legacy.outputUnit, inputUnit: legacy.inputUnit }];
        if (legacy.isExplicitCorrection) isExplicitCorrection = true;
        if (legacy.isHypothesis) { hypotheses.push(...hits); continue; }
      }
    }
    if (clauseHasDigit && hasAnyLetter(clause.text) && hits.length === 0) return null;
    if (hits.length === 0) continue;
    if (clause.endsWithQuestion || hasTerm(clause.text, HYP_TERMS)) hypotheses.push(...hits);
    else confirmed.push(...hits);
  }

  const condition = extractZhOperatingCondition(norm);
  if (confirmed.length > 0) {
    const first = confirmed[0]!;
    let hasArithmeticContradiction = false;
    let contradictoryCheck: string | null = null;
    for (let i = 1; i < confirmed.length; i += 1) {
      const cur = confirmed[i]!;
      if (cur.outputUnit !== first.outputUnit || cur.inputUnit !== first.inputUnit) return null;
      if (Math.abs(cur.rate - first.rate) >= 1e-9) {
        hasArithmeticContradiction = true;
        contradictoryCheck = `${first.rate} vs ${cur.rate} ${first.outputUnit}/${first.inputUnit}`;
      }
    }
    return { ...first, condition, isHypothesis: false, hasArithmeticContradiction, contradictoryCheck, isExplicitCorrection };
  }
  if (hypotheses.length > 0) {
    const first = hypotheses[0]!;
    for (let i = 1; i < hypotheses.length; i += 1) {
      if (hypotheses[i]!.outputUnit !== first.outputUnit || hypotheses[i]!.inputUnit !== first.inputUnit) return null;
    }
    return { ...first, condition, isHypothesis: true, hasArithmeticContradiction: false, contradictoryCheck: null, isExplicitCorrection };
  }
  return null;
}

export function extractRateFromPlainText(text: string): ExtractedLinearRate | null {
  return !hasUncoveredQuantitativeText(text) ? extractLinearRateFromText(text) : extractZhLinearRate(text);
}

export function parseZhRateQuestion(question: string): ReturnType<typeof parseLinearRateQuestion> {
  const norm = question.normalize("NFKC");
  const tokens = tokenizeClause(norm);
  for (let qIdx = 0; qIdx < tokens.length; qIdx += 1) {
    const qTok = tokens[qIdx]!;
    if (qTok.kind !== "han") continue;
    let qPos = qTok.text.indexOf("多少");
    let qLen = 2;
    if (qPos < 0) { qPos = qTok.text.indexOf("几"); qLen = 1; }
    if (qPos < 0) continue;

    const askedOutputUnit = readFollowingInputUnit(tokens, qIdx + 1, stripGe(qTok.text.slice(qPos + qLen)));
    if (askedOutputUnit.length === 0) continue;

    let numIdx = -1;
    for (let j = qIdx - 1; j >= 0; j -= 1) if (tokens[j]!.kind === "number") { numIdx = j; break; }
    if (numIdx < 0) continue;
    const inputValue = Number(tokens[numIdx]!.text);
    if (!Number.isFinite(inputValue)) continue;

    let inputUnit = "";
    const afterNum = tokens[numIdx + 1];
    if (numIdx + 1 === qIdx) inputUnit = stripVerbAndTail(stripGe(qTok.text.slice(0, qPos)));
    else if (afterNum?.kind === "latin") inputUnit = normalizeUnit(afterNum.text);
    else if (afterNum?.kind === "han" && afterNum.text === "个" && numIdx + 2 < qIdx && tokens[numIdx + 2]!.kind === "latin") {
      inputUnit = normalizeUnit(tokens[numIdx + 2]!.text);
    } else if (afterNum?.kind === "han") inputUnit = stripVerbAndTail(stripGe(afterNum.text));

    if (inputUnit.length === 0 || inputUnit === askedOutputUnit) continue;
    return { askedOutputUnit, inputValue, inputUnit, condition: extractZhOperatingCondition(norm) };
  }
  return null;
}

export function parseRateQuestion(question: string): ReturnType<typeof parseLinearRateQuestion> {
  return parseLinearRateQuestion(question) ?? parseZhRateQuestion(question);
}

export function quantitativeScriptOf(text: string): "latin" | "han" | null {
  let sawLatin = false;
  for (const c of splitClauses(text.normalize("NFKC"))) {
    if (!hasDigit(c.text)) continue;
    if (containsHan(c.text)) return "han";
    if (hasAsciiLetter(c.text)) sawLatin = true;
  }
  return sawLatin ? "latin" : null;
}

export function claimUnitScript(claimKey: string): "latin" | "han" {
  let base = claimKey;
  const hIdx = base.indexOf("#");
  if (hIdx >= 0) base = base.slice(0, hIdx);
  const aIdx = base.indexOf("@");
  return containsHan(aIdx >= 0 ? base.slice(0, aIdx) : base) ? "han" : "latin";
}
