// Pure raw-ledger hashing, canonical JSON, tag normalization, source-trust mapping, and pointer classification.
// Purely erasable TypeScript (Node & Bun compatible). Zero IO imports.

import { createHash } from "node:crypto";
import { normalizeTag } from "../core/content-hash.ts";
import type { RawPointerStatus, RawSourceTrust } from "../store/types.ts";

export const RAW_LEDGER_MAX_OPEN_ITEMS = 2000;
export const RAW_POINTER_RECHECK_MS = 86_400_000; // 1 day

export const MCP_RAW_KINDS = [
  "user_statement",
  "command_receipt",
  "external_content",
  "agent_observation",
] as const;

export type McpRawKind = (typeof MCP_RAW_KINDS)[number];

const MCP_RAW_KIND_SET: ReadonlySet<string> = new Set<string>(MCP_RAW_KINDS);

export function isMcpRawKind(value: unknown): value is McpRawKind {
  return typeof value === "string" && MCP_RAW_KIND_SET.has(value);
}

/**
 * Deterministic canonical JSON serialization with NFC string normalization and sorted object keys.
 * Undefined object properties are omitted; array element order is preserved.
 */
export function canonicalJsonNfc(value: unknown): string {
  if (value === null || typeof value !== "object") {
    return typeof value === "string" ? JSON.stringify(value.normalize("NFC")) : JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJsonNfc(item)).join(",")}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJsonNfc(obj[k])}`).join(",")}}`;
}

export function sha256Hex(value: string): string {
  return createHash("sha256").update(value, "utf8").digest("hex");
}

export function normalizeRawField(value: string): string {
  return value.normalize("NFC").replace(/\r\n?/g, "\n").trim();
}

/**
 * Computes raw item contentHash and deterministic rawId from (kind, text).
 * Raw text is consumed solely for hashing and never retained.
 */
export function computeRawItemIdentity(
  kind: McpRawKind,
  text: string,
): { readonly rawId: string; readonly contentHash: string } {
  const hex = sha256Hex(
    canonicalJsonNfc({
      kind: normalizeRawField(kind),
      text: normalizeRawField(text),
    }),
  );
  return {
    rawId: `raw-${hex.slice(0, 32)}`,
    contentHash: `sha256:${hex}`,
  };
}

export function normalizeRawTags(tags: readonly string[] | undefined): string[] {
  if (!tags || tags.length === 0) {
    return [];
  }
  const unique = new Set<string>();
  for (const raw of tags) {
    const norm = normalizeTag(raw);
    if (norm !== null) {
      unique.add(norm);
    }
  }
  return [...unique].sort();
}

export function mergeNormalizedTags(
  existing: readonly string[],
  incoming: readonly string[],
): string[] {
  const unique = new Set<string>();
  for (const tag of existing) {
    const norm = normalizeTag(tag);
    if (norm !== null) unique.add(norm);
  }
  for (const tag of incoming) {
    const norm = normalizeTag(tag);
    if (norm !== null) unique.add(norm);
  }
  return [...unique].sort();
}

const SOURCE_TRUST_RANK: Readonly<Record<RawSourceTrust, number>> = {
  external: 0,
  imported: 0,
  command_receipt: 1,
  user: 2,
};

/**
 * Keeps the lower trust level so deduplicating an existing raw item can never promote source_trust.
 */
export function lowerSourceTrust(a: RawSourceTrust, b: RawSourceTrust): RawSourceTrust {
  const rankA = SOURCE_TRUST_RANK[a];
  const rankB = SOURCE_TRUST_RANK[b];
  if (rankA <= rankB) {
    return a;
  }
  return b;
}

/**
 * Maps MCP raw kind + receipt verification status into channel-prefixed sourceKind and sourceTrust.
 * Callers cannot self-promote sourceTrust.
 */
export function mapMcpRawSource(
  kind: McpRawKind,
  hasVerifiedReceipt: boolean,
): { readonly sourceKind: string; readonly sourceTrust: RawSourceTrust } {
  const sourceKind = `mcp:${kind}`;
  switch (kind) {
    case "user_statement":
      return { sourceKind, sourceTrust: "user" };
    case "command_receipt":
      return { sourceKind, sourceTrust: hasVerifiedReceipt ? "command_receipt" : "external" };
    case "external_content":
    case "agent_observation":
      return { sourceKind, sourceTrust: "external" };
  }
}

export function extractReceiptPointerId(pointer: string): string | null {
  if (!pointer.startsWith("receipt:")) {
    return null;
  }
  const id = pointer.slice("receipt:".length).trim();
  return id.length > 0 ? id : null;
}

export function isNonPathPointer(pointer: string): boolean {
  return (
    pointer.length === 0 ||
    pointer.startsWith("url:") ||
    pointer.startsWith("turn:") ||
    pointer.startsWith("receipt:")
  );
}

export function initialPointerStatus(pointer: string): RawPointerStatus {
  return isNonPathPointer(pointer) ? "not_applicable" : "unchecked";
}

/**
 * Strips optional `#...` fragment from a workspace-relative pointer for stat checks.
 */
export function stripPointerFragment(pointer: string): string {
  const hashIdx = pointer.indexOf("#");
  return hashIdx >= 0 ? pointer.slice(0, hashIdx) : pointer;
}
