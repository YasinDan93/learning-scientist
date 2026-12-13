// Deterministic write planner for consolidation submissions (r11 N3 §6).
// Purely erasable TypeScript (Node & Bun compatible). Zero IO imports.

import { tierForNewRevision } from "../core/trust-tier.ts";
import {
  syncCanonicalSha256,
  type ConsolidationRawTransition,
  type ConsolidationWritesRecord,
  type EvidenceEdgeRecord,
  type NoteLinkKind,
  type NoteLinkRecord,
  type NoteRevisionRecord,
  type RawItemRecord,
  type RecallLifecycleRecord,
} from "../store/types.ts";
import { canonicalJsonNfc, normalizeRawTags, sha256Hex } from "./raw-ledger.ts";
import type {
  SubmittedConsolidationNote,
  VerifiedResultInternal,
  VerifiedResultSummary,
} from "./verify.ts";

export interface PlannedConsolidationEvent {
  readonly eventId: string;
  readonly revisionId: string;
  readonly summaryText: string;
  readonly tags: readonly string[];
}

export interface ConsolidationWritePlan {
  readonly runId: string;
  readonly runSuffix: string;
  readonly commitId: string;
  readonly settlePayloadDigest: string;
  readonly sourceRef: string;
  readonly results: readonly VerifiedResultSummary[];
  readonly events: readonly PlannedConsolidationEvent[];
  readonly newRevisions: readonly NoteRevisionRecord[];
  readonly newLifecycles: readonly RecallLifecycleRecord[];
  readonly newEvidenceEdges: readonly EvidenceEdgeRecord[];
  readonly links: readonly NoteLinkRecord[];
  readonly rawTransitions: readonly ConsolidationRawTransition[];
  readonly writes: ConsolidationWritesRecord;
  readonly verificationJson: string;
  readonly writesJson: string;
}

function compareCodeUnits(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function canonicalNoteSortKey(note: SubmittedConsolidationNote): string {
  return canonicalJsonNfc({
    ...note,
    tags: normalizeRawTags(note.tags),
    ...(note.conflictsWith ? { conflictsWith: [...note.conflictsWith].sort() } : {}),
  });
}

function makeLink(
  sourceRevisionId: string,
  targetRevisionId: string,
  kind: NoteLinkKind,
  createdAt: number,
): NoteLinkRecord {
  const linkId = `link-cons-${sha256Hex(
    canonicalJsonNfc({ sourceRevisionId, targetRevisionId, kind }),
  ).slice(0, 24)}`;
  return {
    linkId,
    sourceRevisionId,
    targetRevisionId,
    kind,
    createdAt,
    createdBy: "consolidation",
  };
}

export interface AutoWriteBudgetOptions {
  readonly enabled: boolean;
  readonly maxPerRun: number;
  readonly remainingHourlyBudget: number;
}

/**
 * Builds the deterministic write plan (revisions, lifecycles, evidence edges, links, raw transitions,
 * run verification/writes JSON, and idempotent commit/event identifiers) from verified consolidation results.
 * - Only eligible `new` results with `autoWrite.enabled` and available rate budget land at trust_tier="auto",
 *   validity="supported_in_context", mandatory=false.
 * - All other accepted or held results land at trust_tier="proposal", validity="proposed", mandatory=false.
 * - Every consolidation revision has parentRevisionId=null and supersededTargetRevisionId=null.
 */
export function planConsolidationWrites(input: {
  readonly runId: string;
  readonly runSuffix: string;
  readonly packageId: string;
  readonly aiOutputHash: string;
  readonly projectNamespace: string;
  readonly grantId: string;
  readonly grantGeneration: number;
  readonly nowMs: number;
  readonly rawItemsById: ReadonlyMap<string, RawItemRecord>;
  readonly verified: readonly VerifiedResultInternal[];
  readonly autoWrite?: AutoWriteBudgetOptions;
}): ConsolidationWritePlan {
  const sourceRef = `consolidation-run://${input.runId}`;
  const originatingTaskId = `consolidation-${input.runId}`;
  const commitId = `commit-cons-${input.runSuffix}`;
  const settlePayloadDigest = syncCanonicalSha256({
    commitId,
    runId: input.runId,
    packageId: input.packageId,
    aiOutputHash: input.aiOutputHash,
  });

  const finalResults: VerifiedResultSummary[] = [];
  const events: PlannedConsolidationEvent[] = [];
  const newRevisions: NoteRevisionRecord[] = [];
  const newLifecycles: RecallLifecycleRecord[] = [];
  const newEvidenceEdges: EvidenceEdgeRecord[] = [];
  const linkById = new Map<string, NoteLinkRecord>();
  const rawTransitions: ConsolidationRawTransition[] = [];

  const autoEnabled = input.autoWrite?.enabled === true;
  const maxPerRun = input.autoWrite?.maxPerRun ?? 0;
  const remainingHourlyBudget = input.autoWrite?.remainingHourlyBudget ?? 0;
  let autoWrittenInRun = 0;
  const tiersMap: Record<string, "auto" | "proposal"> = {};

  for (const item of input.verified) {
    if (
      (item.summary.verdict !== "accepted" && item.summary.verdict !== "held") ||
      item.parsed === null
    ) {
      finalResults.push(item.summary);
      continue;
    }

    const res = item.parsed;
    const sortedRawIds = [...res.rawIds].sort(compareCodeUnits);

    if (res.action === "discard") {
      for (const rawId of sortedRawIds) {
        const rawRec = input.rawItemsById.get(rawId);
        rawTransitions.push({
          rawId,
          from: rawRec ? rawRec.status : "new",
          to: "faded",
        });
      }
      finalResults.push({
        ...item.summary,
        revisionIds: [],
      });
      continue;
    }

    const sortedTargets = [...(res.targets ?? [])].sort(compareCodeUnits);
    const orderedNotes = [...(res.notes ?? [])].sort((a, b) =>
      compareCodeUnits(canonicalNoteSortKey(a), canonicalNoteSortKey(b)),
    );

    const qualifiesForAuto =
      autoEnabled &&
      item.summary.verdict === "accepted" &&
      res.action === "new" &&
      item.summary.autoEligible === true;

    let tier: "auto" | "proposal" = "proposal";
    let autoDemoted: string | undefined;
    if (qualifiesForAuto) {
      const noteCount = orderedNotes.length;
      if (
        autoWrittenInRun + noteCount <= maxPerRun &&
        autoWrittenInRun + noteCount <= remainingHourlyBudget
      ) {
        tier = "auto";
        autoWrittenInRun += noteCount;
      } else {
        tier = "proposal";
        autoDemoted = "rate_limited";
      }
    }

    const writtenRevIds: string[] = [];
    for (let noteIndex = 0; noteIndex < orderedNotes.length; noteIndex += 1) {
      const note = orderedNotes[noteIndex]!;
      const revHex = sha256Hex(
        canonicalJsonNfc({
          runId: input.runId,
          index: item.summary.index,
          noteIndex,
        }),
      );
      const revisionId = `rev-cons-${revHex.slice(0, 24)}`;
      const eventId = `cons-${input.runSuffix}-${item.summary.index}-${noteIndex}`;
      const edgeId = `edge-cons-${revHex.slice(0, 24)}`;

      const normalizedTags = normalizeRawTags(note.tags);
      const summaryTrimmed = note.summary.trim();
      const conditionsTrimmed = note.conditions.trim();
      const applicability =
        note.applicability !== undefined && note.applicability.trim().length > 0
          ? note.applicability.trim()
          : conditionsTrimmed;

      const rev: NoteRevisionRecord = {
        revisionId,
        parentRevisionId: null,
        supersededTargetRevisionId: null,
        scope: "project",
        projectNamespace: input.projectNamespace,
        claimKey: note.claimKey.trim(),
        kind: note.kind,
        effectiveContent: {
          label: note.label.trim(),
          summary: summaryTrimmed,
          conditions: conditionsTrimmed,
          detail: note.detail.trim(),
          tags: normalizedTags,
        },
        applicability,
        validity: tier === "auto" ? "supported_in_context" : "proposed",
        trustTier: tierForNewRevision(tier === "auto" ? "auto" : "proposal"),
        level: 0,
        lang: note.lang !== undefined ? note.lang.trim() : null,
        counterexample: note.counterexample !== undefined ? note.counterexample.trim() : null,
        exceptionText: note.exceptionText !== undefined ? note.exceptionText.trim() : null,
        nextCheck: note.nextCheck !== undefined ? note.nextCheck.trim() : null,
        author: "consolidation",
        provenance: {
          sourceKind: "chat",
          sourceRef,
          observedAt: input.nowMs,
          originatingTaskId,
        },
        grantId: input.grantId,
        grantGeneration: input.grantGeneration,
        createdAt: input.nowMs,
      };

      const lc: RecallLifecycleRecord = {
        revisionId,
        projectNamespace: input.projectNamespace,
        scope: "project",
        exposure: "detail",
        retentionState: "active",
        dependencyInvalidated: false,
        invalidationReason: null,
        erasureMarker: null,
        mandatory: false,
        updatedAt: input.nowMs,
      };

      const edge: EvidenceEdgeRecord = {
        edgeId,
        projectNamespace: input.projectNamespace,
        originatingTaskId,
        observationId: eventId,
        sourceKind: "chat",
        grantId: input.grantId,
        grantGeneration: input.grantGeneration,
        targetRevisionId: revisionId,
        outcome: "gap",
        outcomeDetail:
          tier === "auto"
            ? "Consolidation auto note is unconfirmed until reviewed by the user."
            : "Consolidation proposal requires user confirmation or verification.",
        boundObjectId: null,
        boundObjectVersion: null,
        createdAt: input.nowMs,
      };

      events.push({
        eventId,
        revisionId,
        summaryText: summaryTrimmed,
        tags: normalizedTags,
      });
      newRevisions.push(rev);
      newLifecycles.push(lc);
      newEvidenceEdges.push(edge);
      writtenRevIds.push(revisionId);
      tiersMap[revisionId] = tier;

      // Links per N3 §6 + N4 §4/§11 (held adds conflicts_with links to protected targets)
      const addLink = (targetId: string, kind: NoteLinkKind): void => {
        const rec = makeLink(revisionId, targetId, kind, input.nowMs);
        linkById.set(rec.linkId, rec);
      };

      if (res.action === "supplement" || res.action === "revise") {
        addLink(res.targets![0]!, "derived_from");
      } else if (res.action === "supersede") {
        addLink(res.targets![0]!, "supersedes");
      } else if (res.action === "merge") {
        for (const tid of sortedTargets) {
          addLink(tid, "merged_from");
        }
      } else if (res.action === "split") {
        addLink(res.targets![0]!, "derived_from");
      }

      if (item.summary.verdict === "held") {
        for (const tid of item.heldProtectedTargetIds ?? []) {
          addLink(tid, "conflicts_with");
        }
      }

      for (const cid of [...(note.conflictsWith ?? [])].sort(compareCodeUnits)) {
        addLink(cid, "conflicts_with");
      }
    }

    for (const rawId of sortedRawIds) {
      const rawRec = input.rawItemsById.get(rawId);
      rawTransitions.push({
        rawId,
        from: rawRec ? rawRec.status : "new",
        to: "consolidated",
      });
    }

    finalResults.push({
      ...item.summary,
      tier,
      ...(autoDemoted !== undefined ? { autoDemoted } : {}),
      revisionIds: writtenRevIds,
    });
  }

  const links = [...linkById.values()].sort((a, b) => compareCodeUnits(a.linkId, b.linkId));
  rawTransitions.sort((a, b) => compareCodeUnits(a.rawId, b.rawId));

  const writes: ConsolidationWritesRecord = {
    revisionIds: newRevisions.map((r) => r.revisionId),
    linkIds: links.map((l) => l.linkId),
    rawTransitions,
    tiers: tiersMap,
    autoWritten: autoWrittenInRun,
  };

  return {
    runId: input.runId,
    runSuffix: input.runSuffix,
    commitId,
    settlePayloadDigest,
    sourceRef,
    results: finalResults,
    events,
    newRevisions,
    newLifecycles,
    newEvidenceEdges,
    links,
    rawTransitions,
    writes,
    verificationJson: JSON.stringify({ results: finalResults }),
    writesJson: JSON.stringify(writes),
  };
}
