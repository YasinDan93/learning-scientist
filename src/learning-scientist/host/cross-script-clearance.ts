// r11 2b.1 trusted cross-script review clearance (Spec §3 C-1..C-8).
// MUST ONLY be imported by host/trusted-intake.ts.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex sites. Zero domain vocabulary.

import { mutateM2SidecarLocked, SidecarLockTimeoutError, type SidecarLockOptions } from "../session/sidecar.ts";
import type { PersistedCrossScriptClearance, PersistedCrossScriptReview } from "../session/types.ts";
import { openAuthorizedWorkspaceKernelReadOnly, openWorkspaceKernel } from "../session/workspace-store.ts";
import { syncCanonicalSha256, type WorkspaceObservation } from "../store/types.ts";

const MAX_FIELD_BYTES = 256;
const FORBIDDEN_CALLER_KEYS = [
  "authority", "channel", "proofTier", "verdict", "claimedPrincipal",
  "trustedDecision", "principal", "claimKey", "clearedRevisionIds",
] as const;

export interface ClearCrossScriptReviewBinding {
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly expectedGrantId?: string;
  readonly expectedGrantGeneration?: number;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly now: () => number;
}

export interface ClearCrossScriptReviewInput {
  readonly eventId: string;
  readonly revisionId: string;
  readonly note?: string;
  readonly lockOptions?: SidecarLockOptions;
}

export interface ClearCrossScriptReviewResult {
  readonly accepted: boolean;
  readonly reason: string;
  readonly claimKey: string | null;
  readonly clearedRevisionIds: string[];
}

const failClear = (reason: string): ClearCrossScriptReviewResult => ({
  accepted: false, reason, claimKey: null, clearedRevisionIds: [],
});
const compareCodeUnit = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f || code === 0x2028 || code === 0x2029) return true;
  }
  return false;
}

export function executeClearCrossScriptReview(
  binding: ClearCrossScriptReviewBinding,
  req: ClearCrossScriptReviewInput,
): ClearCrossScriptReviewResult {
  if (typeof req !== "object" || req === null || Array.isArray(req)) return failClear("missing_required_fields");
  const rec = req as unknown as Record<string, unknown>;
  for (const key of FORBIDDEN_CALLER_KEYS) {
    if (rec[key] !== undefined) return failClear(`caller_cannot_assert_${key}`);
  }

  const rawEventId = rec["eventId"];
  const rawRevisionId = rec["revisionId"];
  if (typeof rawEventId !== "string" || typeof rawRevisionId !== "string" || hasControlChar(rawEventId)) {
    return failClear("missing_required_fields");
  }
  const eventId = rawEventId.trim();
  const revisionId = rawRevisionId.trim();
  if (
    eventId.length === 0 ||
    revisionId.length === 0 ||
    Buffer.byteLength(eventId, "utf8") > MAX_FIELD_BYTES ||
    Buffer.byteLength(revisionId, "utf8") > MAX_FIELD_BYTES
  ) {
    return failClear("missing_required_fields");
  }

  let note = "";
  const rawNote = rec["note"];
  if (rawNote !== undefined) {
    if (typeof rawNote !== "string") return failClear("field_too_large");
    note = rawNote.trim();
    if (Buffer.byteLength(note, "utf8") > MAX_FIELD_BYTES) return failClear("field_too_large");
  }

  const expectedPrincipal = binding.authenticatedPrincipal.trim();
  const nowMs = binding.now();

  // C-3: Probe read-only first so blank workspaces are never provisioned.
  const probe = openAuthorizedWorkspaceKernelReadOnly(binding.workspace, {
    observation: binding.workspaceObservation,
    nowMs,
  });
  if (probe.status === "blank") return failClear("review_not_found");
  if (probe.status === "unavailable") return failClear("workspace_unavailable");
  if (probe.status === "revoked") {
    return failClear(probe.grantPrincipal !== expectedPrincipal ? "principal_mismatch" : "grant_revoked");
  }
  probe.handle.close();

  let handle: ReturnType<typeof openWorkspaceKernel>;
  try {
    handle = openWorkspaceKernel(binding.workspace, {
      principal: expectedPrincipal,
      observation: binding.workspaceObservation,
      requireExistingGrant: true,
    });
  } catch (err: unknown) {
    const msg = err instanceof Error ? err.message : String(err);
    if (msg.includes("grant_missing")) return failClear("review_not_found");
    if (msg.includes("grant_revoked") || msg.includes("grant_expired")) return failClear("grant_revoked");
    return failClear("workspace_unavailable");
  }

  let projectNamespace: string;
  try {
    const effectiveGrantId = binding.expectedGrantId ?? handle.grant.grantId;
    const effectiveGen = binding.expectedGrantGeneration ?? handle.grant.generation;
    const grantRec = handle.repo.getGrant(effectiveGrantId);
    if (!grantRec) return failClear("grant_revoked");
    if (grantRec.principal !== expectedPrincipal) return failClear("principal_mismatch");
    if (
      grantRec.state !== "active" ||
      grantRec.generation !== effectiveGen ||
      !handle.repo.isSourceGrantActive(effectiveGrantId, effectiveGen, nowMs, {
        projectNamespace: handle.projectNamespace,
      })
    ) {
      return failClear("grant_revoked");
    }
    projectNamespace = handle.projectNamespace;
  } finally {
    handle.close();
  }

  const recordKey = `${projectNamespace}\u0000${eventId}`;
  const digest = syncCanonicalSha256({ ns: projectNamespace, eventId, revisionId, note });

  try {
    return mutateM2SidecarLocked<ClearCrossScriptReviewResult>(
      binding.workspace,
      (current) => {
        const existingClearances = current.crossScriptClearances ?? {};
        if (Object.prototype.hasOwnProperty.call(existingClearances, recordKey)) {
          const prev = existingClearances[recordKey]!;
          if (prev.digest !== digest) return { nextState: null, result: failClear("event_id_payload_mismatch") };
          return {
            nextState: null,
            result: {
              accepted: true, reason: "already_committed",
              claimKey: prev.claimKey, clearedRevisionIds: [...prev.clearedRevisionIds],
            },
          };
        }

        const existingReviews = current.crossScriptReviews ?? {};
        const targetFlag = Object.prototype.hasOwnProperty.call(existingReviews, revisionId)
          ? existingReviews[revisionId]
          : undefined;
        if (!targetFlag || targetFlag.projectNamespace !== projectNamespace) {
          return { nextState: null, result: failClear("review_not_found") };
        }

        const claimKey = targetFlag.claimKey;
        const nextReviews: Record<string, PersistedCrossScriptReview> = {};
        const clearedRevisionIds: string[] = [];
        for (const [revId, flag] of Object.entries(existingReviews)) {
          if (flag.projectNamespace === projectNamespace && flag.claimKey === claimKey) {
            clearedRevisionIds.push(revId);
          } else {
            nextReviews[revId] = flag;
          }
        }
        clearedRevisionIds.sort(compareCodeUnit);

        const record: PersistedCrossScriptClearance = {
          digest, projectNamespace, claimKey, clearedRevisionIds,
          principal: expectedPrincipal, note, clearedAt: nowMs,
        };
        return {
          nextState: {
            ...current,
            crossScriptReviews: nextReviews,
            crossScriptClearances: { ...existingClearances, [recordKey]: record },
          },
          result: { accepted: true, reason: "cleared", claimKey, clearedRevisionIds: [...clearedRevisionIds] },
        };
      },
      req.lockOptions,
    );
  } catch (err: unknown) {
    if (err instanceof SidecarLockTimeoutError) return failClear(err.code);
    throw err;
  }
}
