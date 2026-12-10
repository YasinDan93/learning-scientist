// Shared Phase 1c trusted-write types and helpers (internal to host/phase1c/).
// Must only be imported by sibling host/phase1c/* modules or host/phase1c-intake.ts.

import type { ExecutionReceipt } from "../../core/fail-closed-verifier.ts";
import type { PersistedM2SidecarState } from "../../session/types.ts";
import { openWorkspaceKernel } from "../../session/workspace-store.ts";
import type { WorkspaceObservation } from "../../store/types.ts";

export interface SealedPhase1cBinding {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly expectedGrantId?: string;
  readonly expectedGrantGeneration?: number;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly now: () => number;
}

export const MAX_SHORT_TEXT_BYTES = 256;
export const MAX_ID_FIELD_BYTES = 128;

const COMMON_FORBIDDEN_CALLER_KEYS = [
  "streamKey",
  "checkpointRevision",
  "channel",
  "authority",
  "proofTier",
  "verdict",
  "claimedPrincipal",
  "trustedDecision",
] as const;

export function isNonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

export function findForbiddenCallerKey(
  payload: unknown,
  extraForbidden: readonly string[] = [],
): string | null {
  if (typeof payload !== "object" || payload === null) return null;
  const rec = payload as Record<string, unknown>;
  for (const key of COMMON_FORBIDDEN_CALLER_KEYS) {
    if (rec[key] !== undefined) {
      return `caller_cannot_assert_${key}`;
    }
  }
  for (const key of extraForbidden) {
    if (rec[key] !== undefined) {
      return `caller_cannot_assert_${key}`;
    }
  }
  return null;
}

export function tryOpenTrustedKernel(binding: SealedPhase1cBinding):
  | { readonly ok: true; readonly handle: ReturnType<typeof openWorkspaceKernel> }
  | { readonly ok: false; readonly reason: string } {
  try {
    const handle = openWorkspaceKernel(binding.workspace, {
      principal: binding.authenticatedPrincipal,
      observation: binding.workspaceObservation,
    });
    return { ok: true, handle };
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("grant_revoked") || msg.includes("grant_expired")) {
      return { ok: false, reason: "grant_revoked" };
    }
    return { ok: false, reason: "workspace_unavailable" };
  }
}

export function checkActiveGrant(
  binding: SealedPhase1cBinding,
  handle: ReturnType<typeof openWorkspaceKernel>,
  nowMs: number,
):
  | { readonly ok: true; readonly grantId: string; readonly grantGeneration: number }
  | { readonly ok: false; readonly reason: string } {
  const effectiveGrantId = binding.expectedGrantId ?? handle.grant.grantId;
  const effectiveGen = binding.expectedGrantGeneration ?? handle.grant.generation;
  const active = handle.repo.isSourceGrantActive(effectiveGrantId, effectiveGen, nowMs, {
    projectNamespace: handle.projectNamespace,
  });
  if (!active) {
    return { ok: false, reason: "grant_revoked" };
  }
  const grantRec = handle.repo.getGrant(effectiveGrantId);
  if (!grantRec || grantRec.state !== "active" || grantRec.generation !== effectiveGen) {
    return { ok: false, reason: "grant_revoked" };
  }
  if (grantRec.principal !== binding.authenticatedPrincipal) {
    return { ok: false, reason: "principal_mismatch" };
  }
  return { ok: true, grantId: grantRec.grantId, grantGeneration: grantRec.generation };
}

export function buildScopedReceiptMapForStream(input: {
  readonly sidecar: PersistedM2SidecarState;
  readonly projectNamespace: string;
  readonly taskStreamId: string;
  readonly isGrantActive: (grantId: string, grantGeneration: number) => boolean;
}): {
  readonly receiptMap: Map<string, ExecutionReceipt>;
  readonly receiptIndexById: Map<string, number>;
} {
  const receiptMap = new Map<string, ExecutionReceipt>();
  const receiptIndexById = new Map<string, number>();
  const all = input.sidecar.executionReceipts ?? [];
  for (let i = 0; i < all.length; i += 1) {
    const r = all[i]!;
    if (
      r.mintedByChannel !== "tool_execution" ||
      r.projectNamespace !== input.projectNamespace ||
      r.taskStreamId !== input.taskStreamId ||
      !isNonEmpty(r.grantId) ||
      typeof r.grantGeneration !== "number"
    ) {
      continue;
    }
    if (!input.isGrantActive(r.grantId, r.grantGeneration)) {
      continue;
    }
    receiptMap.set(r.receiptId, r);
    receiptIndexById.set(r.receiptId, i);
  }
  return { receiptMap, receiptIndexById };
}

export function extractScopedPrimaryReceiptIds(
  evidence: unknown,
  scopedReceiptMap: ReadonlyMap<string, ExecutionReceipt>,
): string[] {
  if (typeof evidence !== "object" || evidence === null) return [];
  const ev = evidence as { readonly trials?: unknown };
  if (!Array.isArray(ev.trials)) return [];
  const ids: string[] = [];
  for (const t of ev.trials) {
    if (!t || typeof t !== "object" || (t as { readonly isPrimary?: unknown }).isPrimary !== true) {
      continue;
    }
    const measured = (t as { readonly measured?: { readonly receiptId?: unknown } }).measured;
    const rid = measured?.receiptId;
    if (typeof rid === "string" && scopedReceiptMap.has(rid) && !ids.includes(rid)) {
      ids.push(rid);
    }
  }
  return ids;
}

export function isRevisionLive(
  handle: ReturnType<typeof openWorkspaceKernel>,
  revisionId: string,
  nowMs: number,
): boolean {
  const rev = handle.repo.getRevision(revisionId);
  const lc = handle.repo.getLifecycle(revisionId);
  if (
    !rev ||
    rev.projectNamespace !== handle.projectNamespace ||
    !lc ||
    lc.retentionState === "erased" ||
    lc.retentionState === "revoked"
  ) {
    return false;
  }
  return handle.repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, nowMs, {
    projectNamespace: handle.projectNamespace,
  });
}
