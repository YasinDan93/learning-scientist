// r11 O1 atomic file writes and timestamped backups (Spec §3 I-7).
// Uses O_EXCL | O_NOFOLLOW temp files with cleanup on error; refuses symlink targets.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { dirname, join } from "node:path";

function pad2(n: number): string {
  return n < 10 ? `0${n}` : `${n}`;
}

export function formatUtcBackupStamp(nowMs: number): string {
  const d = new Date(nowMs);
  const yyyy = d.getUTCFullYear();
  const mm = pad2(d.getUTCMonth() + 1);
  const dd = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  const mi = pad2(d.getUTCMinutes());
  const ss = pad2(d.getUTCSeconds());
  return `${yyyy}${mm}${dd}T${hh}${mi}${ss}Z`;
}

export type ReadRegularUtf8FileResult =
  | { readonly ok: true; readonly content: string | null }
  | { readonly ok: false; readonly reason: "not_regular" | "invalid_utf8" | "read_failed" };

export function readRegularUtf8FileIfExists(filePath: string): ReadRegularUtf8FileResult {
  let bytes: Uint8Array;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, reason: "not_regular" };
    }
    bytes = readFileSync(filePath);
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { ok: true, content: null };
    }
    return { ok: false, reason: "read_failed" };
  }

  try {
    const decoder = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });
    return { ok: true, content: decoder.decode(bytes) };
  } catch {
    return { ok: false, reason: "invalid_utf8" };
  }
}

export function formatInvalidUtf8Message(filePath: string): string {
  return `${filePath} is not valid UTF-8; convert it to UTF-8 and re-run`;
}

export type JsonAstNode =
  | { readonly kind: "null" }
  | { readonly kind: "boolean"; readonly value: boolean }
  | { readonly kind: "string"; readonly value: string }
  | { readonly kind: "number"; readonly canonicalDecimal: string }
  | { readonly kind: "array"; readonly items: readonly JsonAstNode[] }
  | { readonly kind: "object"; readonly entries: ReadonlyMap<string, JsonAstNode> };

export type JsonPreservationResult =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: "invalid_json" | "duplicate_key" | "content_changed";
    };

function isJsonWhitespaceCode(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

function isJsonDigitCode(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isJsonNumberCharCode(code: number): boolean {
  return (
    isJsonDigitCode(code) ||
    code === 0x2d ||
    code === 0x2b ||
    code === 0x2e ||
    code === 0x65 ||
    code === 0x45
  );
}

// Canonicalize any valid RFC 8259 JSON number to its exact decimal representation without using Number.
function canonicalizeJsonNumber(raw: string): string {
  let idx = 0;
  let neg = false;
  if (raw.charCodeAt(idx) === 0x2d) {
    neg = true;
    idx += 1;
  }

  let expIdx = raw.indexOf("e", idx);
  if (expIdx === -1) {
    expIdx = raw.indexOf("E", idx);
  }
  const mantissa = expIdx === -1 ? raw.slice(idx) : raw.slice(idx, expIdx);
  let exp = 0n;
  if (expIdx !== -1) {
    let expStr = raw.slice(expIdx + 1);
    if (expStr.startsWith("+")) {
      expStr = expStr.slice(1);
    }
    exp = BigInt(expStr);
  }

  const dotIdx = mantissa.indexOf(".");
  let digits: string;
  let fracLen = 0;
  if (dotIdx === -1) {
    digits = mantissa;
  } else {
    digits = mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
    fracLen = mantissa.length - dotIdx - 1;
  }

  let firstNonZero = 0;
  while (firstNonZero < digits.length && digits.charCodeAt(firstNonZero) === 0x30) {
    firstNonZero += 1;
  }
  if (firstNonZero === digits.length) {
    return "0";
  }

  let lastNonZero = digits.length - 1;
  while (lastNonZero > firstNonZero && digits.charCodeAt(lastNonZero) === 0x30) {
    lastNonZero -= 1;
  }
  const trailingZeros = digits.length - 1 - lastNonZero;
  const sig = digits.slice(firstNonZero, lastNonZero + 1);
  const totalExp = exp - BigInt(fracLen) + BigInt(trailingZeros);
  return `${neg ? "-" : ""}${sig}e${totalExp.toString()}`;
}

type LosslessJsonParseResult =
  | { readonly ok: true; readonly root: JsonAstNode }
  | { readonly ok: false; readonly reason: "invalid_json" | "duplicate_key" };

function parseLosslessJson(rawText: string): LosslessJsonParseResult {
  try {
    JSON.parse(rawText);
  } catch {
    return { ok: false, reason: "invalid_json" };
  }

  const len = rawText.length;
  let i = 0;
  let duplicateKey = false;

  const skipWs = (): void => {
    while (i < len && isJsonWhitespaceCode(rawText.charCodeAt(i))) {
      i += 1;
    }
  };

  const parseString = (): string => {
    const start = i;
    i += 1;
    while (i < len) {
      const ch = rawText.charCodeAt(i);
      if (ch === 0x5c) {
        i += 2;
        continue;
      }
      if (ch === 0x22) {
        i += 1;
        break;
      }
      i += 1;
    }
    return JSON.parse(rawText.slice(start, i)) as string;
  };

  const parseValue = (): JsonAstNode => {
    skipWs();
    const code = rawText.charCodeAt(i);
    if (code === 0x7b) {
      i += 1;
      skipWs();
      const entries = new Map<string, JsonAstNode>();
      if (i < len && rawText.charCodeAt(i) === 0x7d) {
        i += 1;
        return { kind: "object", entries };
      }
      while (i < len) {
        skipWs();
        const key = parseString();
        if (entries.has(key)) {
          duplicateKey = true;
        }
        skipWs();
        i += 1; // ':'
        const val = parseValue();
        if (duplicateKey) {
          return { kind: "null" };
        }
        entries.set(key, val);
        skipWs();
        if (i < len && rawText.charCodeAt(i) === 0x2c) {
          i += 1;
          continue;
        }
        i += 1; // '}'
        break;
      }
      return { kind: "object", entries };
    }
    if (code === 0x5b) {
      i += 1;
      skipWs();
      const items: JsonAstNode[] = [];
      if (i < len && rawText.charCodeAt(i) === 0x5d) {
        i += 1;
        return { kind: "array", items };
      }
      while (i < len) {
        const val = parseValue();
        if (duplicateKey) {
          return { kind: "null" };
        }
        items.push(val);
        skipWs();
        if (i < len && rawText.charCodeAt(i) === 0x2c) {
          i += 1;
          continue;
        }
        i += 1; // ']'
        break;
      }
      return { kind: "array", items };
    }
    if (code === 0x22) {
      return { kind: "string", value: parseString() };
    }
    if (code === 0x74) {
      i += 4;
      return { kind: "boolean", value: true };
    }
    if (code === 0x66) {
      i += 5;
      return { kind: "boolean", value: false };
    }
    if (code === 0x6e) {
      i += 4;
      return { kind: "null" };
    }
    const start = i;
    i += 1;
    while (i < len && isJsonNumberCharCode(rawText.charCodeAt(i))) {
      i += 1;
    }
    return { kind: "number", canonicalDecimal: canonicalizeJsonNumber(rawText.slice(start, i)) };
  };

  const root = parseValue();
  if (duplicateKey) {
    return { ok: false, reason: "duplicate_key" };
  }
  return { ok: true, root };
}

function jsonAstEqual(a: JsonAstNode, b: JsonAstNode): boolean {
  if (a.kind !== b.kind) {
    return false;
  }
  if (a.kind === "null") {
    return true;
  }
  if (a.kind === "boolean" && b.kind === "boolean") {
    return a.value === b.value;
  }
  if (a.kind === "string" && b.kind === "string") {
    return a.value === b.value;
  }
  if (a.kind === "number" && b.kind === "number") {
    return a.canonicalDecimal === b.canonicalDecimal;
  }
  if (a.kind === "array" && b.kind === "array") {
    if (a.items.length !== b.items.length) {
      return false;
    }
    for (let i = 0; i < a.items.length; i += 1) {
      if (!jsonAstEqual(a.items[i]!, b.items[i]!)) {
        return false;
      }
    }
    return true;
  }
  if (a.kind === "object" && b.kind === "object") {
    if (a.entries.size !== b.entries.size) {
      return false;
    }
    for (const [key, aVal] of a.entries) {
      if (!b.entries.has(key)) {
        return false;
      }
      if (!jsonAstEqual(aVal, b.entries.get(key)!)) {
        return false;
      }
    }
    return true;
  }
  return false;
}

// Spec §15.1: Verify that nextText preserves every JSON value from originalText exactly
// (exact decimal numbers, prototype-safe keys, no duplicate keys), excluding only our own entry.
export function checkJsonPreservation(
  originalText: string,
  nextText: string,
  stripOwned: (root: JsonAstNode) => JsonAstNode,
): JsonPreservationResult {
  const origParsed = parseLosslessJson(originalText);
  if (!origParsed.ok) {
    return origParsed;
  }
  const nextParsed = parseLosslessJson(nextText);
  if (!nextParsed.ok) {
    return nextParsed;
  }
  const strippedOrig = stripOwned(origParsed.root);
  const strippedNext = stripOwned(nextParsed.root);
  if (!jsonAstEqual(strippedOrig, strippedNext)) {
    return { ok: false, reason: "content_changed" };
  }
  return { ok: true };
}

export function formatUnfaithfulJsonMessage(filePath: string): string {
  return `${filePath} cannot be rewritten without changing its content; update it manually`;
}

export function atomicWriteFile(
  targetPath: string,
  content: string,
  newFileMode = 0o600,
): void {
  let effectiveMode = newFileMode;
  try {
    const existing = lstatSync(targetPath);
    if (existing.isSymbolicLink() || !existing.isFile()) {
      throw new Error("target_not_regular");
    }
    effectiveMode = existing.mode & 0o777;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }

  const dir = dirname(targetPath);
  const tmpPath = join(dir, `.ls-atomic-${process.pid}-${randomBytes(8).toString("hex")}.tmp`);
  let fd: number | null = null;
  let createdTmp = false;

  try {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0);
    fd = openSync(tmpPath, flags, effectiveMode);
    createdTmp = true;
    writeSync(fd, content, undefined, "utf8");
    closeSync(fd);
    fd = null;

    if (process.platform !== "win32") {
      chmodSync(tmpPath, effectiveMode);
    }

    try {
      const targetCheck = lstatSync(targetPath);
      if (targetCheck.isSymbolicLink() || !targetCheck.isFile()) {
        throw new Error("target_not_regular");
      }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
    }

    renameSync(tmpPath, targetPath);
    createdTmp = false;
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    if (createdTmp) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
    throw err;
  }
}

export function writeBackupFile(
  targetPath: string,
  originalContent: string,
  nowMs: number,
): string {
  const base = `${targetPath}.learning-scientist-backup-${formatUtcBackupStamp(nowMs)}`;
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);

  for (let suffix = 1; suffix <= 1000; suffix += 1) {
    const candidate = suffix === 1 ? base : `${base}-${suffix}`;
    let fd: number | null = null;
    try {
      fd = openSync(candidate, flags, 0o600);
      writeSync(fd, originalContent, undefined, "utf8");
      closeSync(fd);
      fd = null;
      if (process.platform !== "win32") {
        chmodSync(candidate, 0o600);
      }
      return candidate;
    } catch (err) {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code === "EEXIST") {
        continue;
      }
      throw err;
    }
  }
  throw new Error("backup_name_exhausted");
}
