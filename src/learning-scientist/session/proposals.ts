import { randomUUID } from "node:crypto";
import {
  appendMemoryEntryMeta,
  projectEntryKindToNoteKind,
  validatePrincipleFourSlotPayload,
  validateWorkedErrorPayload,
  type MemoryEntryKind,
  type MemoryEntryMetaV1,
  type PrincipleFourSlotPayload,
  type WorkedErrorPayload,
} from "../core/entry-taxonomy.ts";
import { tierForNewRevision } from "../core/trust-tier.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type EventDisposition,
  type EvidenceEdgeRecord,
  type NoteRevisionRecord,
  type RecallLifecycleRecord,
  type WorkspaceObservation,
} from "../store/types.ts";
import { openWorkspaceKernel } from "./workspace-store.ts";

export interface ProposeEntryInput {
  readonly workspace: string;
  readonly eventId: string;
  readonly claimKey: string;
  readonly entryKind?: MemoryEntryKind;
  readonly label?: string;
  readonly summary: string;
  readonly conditions?: string;
  readonly detail?: string;
  readonly tags?: readonly string[];
  readonly workedError?: WorkedErrorPayload;
  readonly principle?: PrincipleFourSlotPayload;
  readonly sourceErrorRevisionId?: string | null;
  readonly workspaceObservation?: WorkspaceObservation;
  // Untrusted caller fields — presence triggers deterministic privilege rejection!
  readonly authority?: unknown;
  readonly channel?: unknown;
  readonly proofTier?: unknown;
  readonly verdict?: unknown;
  readonly supersededTargetRevisionId?: unknown;
  readonly trustedDecision?: unknown;
  readonly claimedPrincipal?: unknown;
}

export interface ProposeEntryResult {
  readonly accepted: boolean;
  readonly revisionId: string | null;
  readonly entryKind: MemoryEntryKind | null;
  readonly validity: "proposed" | null;
  readonly proofTier: "unverified" | null;
  readonly reason: string;
}

const FORBIDDEN_PROPOSAL_FIELDS: readonly (keyof ProposeEntryInput)[] = [
  "authority",
  "channel",
  "proofTier",
  "verdict",
  "supersededTargetRevisionId",
  "trustedDecision",
  "claimedPrincipal",
];

function isNonEmpty(v: unknown): v is string {
  return typeof v === "string" && v.trim().length > 0;
}

/**
 * Proposal-only entry intake for bare CLI (`product-cli.mjs`), assistant drafts, and quoted excerpts.
 * - Strictly rejects any caller-asserted privilege/supersession/trust field;
 * - Always lands with `authority="quoted_data"`, `validity="proposed"`, `proofTier="unverified"`,
 *   and `supersededTargetRevisionId=null`;
 * - Never writes to `entryVerdicts` or `trustedDecisions`.
 */
export function proposeEntry(input: ProposeEntryInput): ProposeEntryResult {
  const reject = (reason: string): ProposeEntryResult => ({
    accepted: false,
    revisionId: null,
    entryKind: null,
    validity: null,
    proofTier: null,
    reason,
  });

  if (!input || typeof input !== "object") {
    return reject("invalid_input");
  }
  for (const field of FORBIDDEN_PROPOSAL_FIELDS) {
    if (input[field] !== undefined) {
      return reject(`caller_cannot_assert_${String(field)}`);
    }
  }
  if (!isNonEmpty(input.workspace) || !isNonEmpty(input.eventId) || !isNonEmpty(input.claimKey)) {
    return reject("missing_required_fields");
  }
  if (!isNonEmpty(input.summary)) {
    return reject("summary_required");
  }

  // Bare proposals land as open_question_or_proposal unless supplying valid principle/worked_error structure
  // (in all cases validity is forced to "proposed" and proofTier is forced to "unverified").
  const requestedKind: MemoryEntryKind = input.entryKind ?? "open_question_or_proposal";
  let effectiveKind: MemoryEntryKind = "open_question_or_proposal";
  let meta: MemoryEntryMetaV1;

  if (requestedKind === "principle_with_boundary") {
    const pCheck = validatePrincipleFourSlotPayload(input.principle);
    if (!pCheck.ok) return reject(pCheck.reason);
    effectiveKind = "principle_with_boundary";
    meta = {
      schemaVersion: 1,
      entryKind: "principle_with_boundary",
      principle: pCheck.payload,
      ...(isNonEmpty(input.sourceErrorRevisionId)
        ? { sourceErrorRevisionId: input.sourceErrorRevisionId.trim() }
        : {}),
    };
  } else if (requestedKind === "worked_error" && input.workedError !== undefined) {
    const wCheck = validateWorkedErrorPayload(input.workedError);
    if (!wCheck.ok) return reject(wCheck.reason);
    effectiveKind = "worked_error";
    meta = {
      schemaVersion: 1,
      entryKind: "worked_error",
      workedError: wCheck.payload,
    };
  } else {
    effectiveKind = "open_question_or_proposal";
    meta = {
      schemaVersion: 1,
      entryKind: "open_question_or_proposal",
    };
  }

  const handle = openWorkspaceKernel(input.workspace, {
    observation: input.workspaceObservation,
  });
  try {
    const { projectNamespace, grant, coords, repo, kernel } = handle;
    const nowMs = Date.now();

    // Validate one-way sourceErrorRevisionId if supplied on principle_with_boundary
    if (meta.sourceErrorRevisionId) {
      const sourceRev = repo.getRevision(meta.sourceErrorRevisionId);
      const sourceLc = repo.getLifecycle(meta.sourceErrorRevisionId);
      if (
        !sourceRev ||
        sourceRev.projectNamespace !== projectNamespace ||
        !sourceLc ||
        sourceLc.retentionState === "erased" ||
        sourceLc.retentionState === "revoked" ||
        sourceRev.kind !== "mistake"
      ) {
        return reject("invalid_source_error_revision_id");
      }
    }

    const ingest = kernel.ingest({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: input.eventId.trim(),
      intent: "observe",
      authority: "quoted_data",
      sourceKind: "chat",
      text: input.summary.trim(),
      observedAt: nowMs,
      tags: input.tags ?? [],
    });
    if (ingest.status !== "accepted") {
      const r = "reason" in ingest ? ingest.reason : ingest.status;
      return reject(`ingest_${ingest.status}:${r}`);
    }

    const stream = repo.getStreamEpoch(coords)!;
    const revId = `rev-prop-${randomUUID().slice(0, 8)}`;
    const baseDetail = isNonEmpty(input.detail) ? input.detail.trim() : input.summary.trim();
    const detail = appendMemoryEntryMeta(baseDetail, meta);
    const conditions = isNonEmpty(input.conditions) ? input.conditions.trim() : "Proposed (unverified).";

    const rev: NoteRevisionRecord = {
      revisionId: revId,
      parentRevisionId: null,
      supersededTargetRevisionId: null,
      scope: "project",
      projectNamespace,
      claimKey: input.claimKey.trim(),
      kind: projectEntryKindToNoteKind(effectiveKind),
      effectiveContent: {
        label: isNonEmpty(input.label) ? input.label.trim() : input.summary.trim().slice(0, 80),
        summary: input.summary.trim(),
        conditions,
        detail,
        tags: input.tags ?? [],
      },
      applicability: conditions,
      validity: "proposed",
      trustTier: tierForNewRevision("proposal"),
      provenance: {
        sourceKind: "chat",
        sourceRef: `proposal-event://${input.eventId.trim()}`,
        observedAt: nowMs,
        originatingTaskId: `propose-${input.eventId.trim()}`,
      },
      grantId: grant.grantId,
      grantGeneration: grant.generation,
      createdAt: nowMs,
      author: "untrusted-proposal",
    };

    const lc: RecallLifecycleRecord = {
      revisionId: revId,
      projectNamespace,
      scope: "project",
      exposure: "detail",
      retentionState: "active",
      dependencyInvalidated: false,
      invalidationReason: null,
      erasureMarker: null,
      updatedAt: nowMs,
    };

    const edge: EvidenceEdgeRecord = {
      edgeId: `edge-${randomUUID().slice(0, 10)}`,
      projectNamespace,
      originatingTaskId: `propose-${input.eventId.trim()}`,
      observationId: input.eventId.trim(),
      sourceKind: "chat",
      grantId: grant.grantId,
      grantGeneration: grant.generation,
      targetRevisionId: revId,
      outcome: "gap",
      outcomeDetail: "Untrusted proposal requires host-bound verification or user confirmation.",
      boundObjectId: null,
      boundObjectVersion: null,
      createdAt: nowMs,
    };

    const dispositions: EventDisposition[] = [
      {
        eventId: input.eventId.trim(),
        sequence: ingest.event.sequence,
        kind: "published_revision",
        publishedRevisionId: revId,
      },
    ];
    const commitId = `commit-prop-${randomUUID().slice(0, 10)}`;
    const payloadDigest = syncCanonicalSha256({
      commitId,
      dispositions,
      newRevisions: [rev],
      newEvidenceEdges: [edge],
    });

    const settled = kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: stream.snapshotRevision,
      commitId,
      writerId: "proposal-intake",
      dispositions,
      payloadDigest,
      eventPayloadDigests: { [input.eventId.trim()]: ingest.event.payloadDigest },
      newRevisions: [rev],
      newLifecycles: [lc],
      newEvidenceEdges: [edge],
      alignToHead: true,
      nowMs,
    });

    if (settled.status !== "published" && settled.status !== "already_applied") {
      return reject(`settle_${settled.status}:${settled.reason}`);
    }

    return {
      accepted: true,
      revisionId: revId,
      entryKind: effectiveKind,
      validity: "proposed",
      proofTier: "unverified",
      reason: "proposed_unverified",
    };
  } finally {
    handle.close();
  }
}
