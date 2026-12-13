// Pure injection-safety helpers for delivered note and tag text (r11 N6 §6).
// Pure functions. No IO imports. No regex literals. No domain vocabulary. No CJK.

const NOTICE_PREFIX_LOWER = "consolidation pending:";

/**
 * Replaces Unicode line/paragraph separators (U+2028, U+2029, U+0085), CR, VT, FF,
 * and other control characters (<= 0x1f, 0x7f..0x9f) with a single ASCII space,
 * while preserving LF (\n) and HT (\t). Never increases UTF-8 byte length.
 */
export function flattenLineBreaks(text: string): string {
  if (text.length === 0) {
    return text;
  }
  let out = "";
  let dirty = false;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code === 0x0a || code === 0x09) {
      continue;
    }
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f) || code === 0x2028 || code === 0x2029) {
      dirty = true;
      out += text.slice(start, i) + " ";
      start = i + 1;
    }
  }
  if (!dirty) {
    return text;
  }
  return out + text.slice(start);
}

/**
 * Flattens hidden line separators and neutralizes any line whose non-whitespace content
 * begins with "Consolidation pending:" (case-insensitive) by lowercasing its leading character.
 * Never increases UTF-8 byte length.
 */
export function neutralizeNoticeLines(text: string): string {
  const flattened = flattenLineBreaks(text);
  if (flattened.length < NOTICE_PREFIX_LOWER.length) {
    return flattened;
  }
  const lines = flattened.split("\n");
  let changed = false;
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const trimmedStart = line.trimStart();
    if (
      trimmedStart.length >= NOTICE_PREFIX_LOWER.length &&
      trimmedStart.slice(0, NOTICE_PREFIX_LOWER.length).toLowerCase() === NOTICE_PREFIX_LOWER
    ) {
      const leadLen = line.length - trimmedStart.length;
      if (line[leadLen] !== "c") {
        lines[i] = `${line.slice(0, leadLen)}c${line.slice(leadLen + 1)}`;
        changed = true;
      }
    }
  }
  return changed ? lines.join("\n") : flattened;
}
