// Deterministic content hashing and tag normalization for schema v4 note revisions.
// Pure functions. No IO imports. No domain vocabulary. No CJK.

import { createHash } from "node:crypto";

export interface ContentHashInput {
  readonly kind?: unknown;
  readonly claimKey?: unknown;
  readonly label?: unknown;
  readonly summary?: unknown;
  readonly conditions?: unknown;
  readonly detail?: unknown;
  readonly tags?: unknown;
  readonly applicability?: unknown;
  readonly counterexample?: unknown;
  readonly exceptionText?: unknown;
  readonly nextCheck?: unknown;
  readonly level?: unknown;
  readonly evidencePointer?: unknown;
}

export interface RawLegacyContentHashInput {
  readonly kind?: unknown;
  readonly claimKey?: unknown;
  readonly raw?: unknown;
}

/**
 * Normalizes a single tag string: NFC -> lowerCase -> trim (incl. U+3000) -> collapse internal whitespace to single ASCII space.
 * Returns null for non-strings or whitespace-only inputs. Preserves underscores, hyphens, and full-width letters (no NFKC folding).
 */
export function normalizeTag(raw: unknown): string | null {
  if (typeof raw !== "string") {
    return null;
  }
  const normalized = raw.normalize("NFC").toLowerCase().trim().replace(/\s+/g, " ");
  return normalized.length === 0 ? null : normalized;
}

/**
 * Computes the display form of a tag (NFC + trim, preserving original letter casing).
 */
export function normalizeTagDisplay(raw: string): string {
  return raw.normalize("NFC").trim();
}

/**
 * Deterministically derives a tag_registry.tag_id scoped to (projectNamespace, canonical).
 */
export function deriveTagId(projectNamespace: string, canonical: string): string {
  const digest = createHash("sha256")
    .update(`${projectNamespace}\u0000${canonical}`, "utf8")
    .digest("hex");
  return `tag-${digest.slice(0, 20)}`;
}

function normalizeContentString(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  return value.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

function normalizeTagList(tags: unknown): string[] {
  if (!Array.isArray(tags)) {
    return [];
  }
  const unique = new Set<string>();
  for (const item of tags) {
    const normalized = normalizeTag(item);
    if (normalized !== null) {
      unique.add(normalized);
    }
  }
  return [...unique].sort();
}

function normalizeLevel(level: unknown): number {
  if (typeof level === "number" && Number.isInteger(level)) {
    return level;
  }
  return 0;
}

/**
 * Produces canonical compact JSON with keys in strict lexicographical order for note content hashing.
 */
export function canonicalizeContent(input: ContentHashInput): string {
  const canonicalObject = {
    applicability: normalizeContentString(input.applicability),
    claimKey: normalizeContentString(input.claimKey),
    conditions: normalizeContentString(input.conditions),
    counterexample: normalizeContentString(input.counterexample),
    detail: normalizeContentString(input.detail),
    evidencePointer: normalizeContentString(input.evidencePointer),
    exceptionText: normalizeContentString(input.exceptionText),
    kind: normalizeContentString(input.kind),
    label: normalizeContentString(input.label),
    level: normalizeLevel(input.level),
    nextCheck: normalizeContentString(input.nextCheck),
    summary: normalizeContentString(input.summary),
    tags: normalizeTagList(input.tags),
  };
  return JSON.stringify(canonicalObject);
}

/**
 * Computes the SHA-256 content hash ("sha256:<64 lowercase hex>") for a note revision's canonical content.
 */
export function contentHash(input: ContentHashInput): string {
  const canonical = canonicalizeContent(input);
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}

/**
 * Special canonicalization for unparseable legacy effective_content_json rows during migration.
 */
export function canonicalizeRawLegacyContent(input: RawLegacyContentHashInput): string {
  const raw = typeof input.raw === "string" ? input.raw.normalize("NFC").replace(/\r\n?/g, "\n") : "";
  return JSON.stringify({
    claimKey: normalizeContentString(input.claimKey),
    kind: normalizeContentString(input.kind),
    raw,
  });
}

/**
 * Computes the SHA-256 hash for an unparseable legacy row during migration.
 */
export function contentHashRawLegacy(input: RawLegacyContentHashInput): string {
  const canonical = canonicalizeRawLegacyContent(input);
  return `sha256:${createHash("sha256").update(canonical, "utf8").digest("hex")}`;
}
