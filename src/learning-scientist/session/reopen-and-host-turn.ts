import { randomUUID } from "node:crypto";
import { neutralizeNoticeLines } from "../core/injection-safety.ts";
import type { TagCatalogueEntry } from "../core/tag-catalogue.ts";
import {
  compactRenderedNoteHeaderLine,
  formatHeaderClaimRef,
  type ExplicitReadOutcome,
  type ExplicitReadRequest,
} from "../kernel.ts";
import {
  EvidenceReopeningEngine,
  type PublicEvidenceSource,
  type PublicOpenBlocker,
} from "../policies/reopening.ts";
import {
  syncCanonicalSha256,
  type DurableScope,
  type RecallLevel,
  type WorkspaceObservation,
} from "../store/types.ts";
import { listReviewNeededLines } from "./cross-script-review.ts";
import {
  demoteCautionedOptionalNotes,
  listExperienceCautionsFromSidecar,
  renderExperienceStateLines,
  type ExperienceCautionRank,
} from "./experience-recall.ts";
import {
  listRefutedDecisionOutcomeLinesFromSidecar,
  renderCheckpointLineFromSidecar,
} from "./phase1c-ledger.ts";
import {
  applyLegacyChapterQualificationsToEntries,
  applyPhase1bTrustAndSanitizationToEntries,
  inspectPersistedChapterQualifications,
  loadM2Sidecar,
  mutateM2SidecarLocked,
  type StructuredPacketEntry,
} from "./sidecar.ts";
import {
  finalizeStructuredHostSent,
  injectTeamEntriesWithBudget,
  loadVisibleTeamSegments,
} from "./solve.ts";
import { openAuthorizedWorkspaceKernelReadOnly } from "./workspace-store.ts";

export function runParkBlocker(input: {
  readonly workspace: string;
  readonly blocker: PublicOpenBlocker;
}): { readonly parked: true; readonly revision: string } {
  mutateM2SidecarLocked(input.workspace, (current) => {
    const filtered = current.openBlockers.filter((b) => b.revision !== input.blocker.revision);
    return {
      nextState: {
        ...current,
        openBlockers: [...filtered, input.blocker],
      },
      result: undefined,
    };
  });
  return { parked: true, revision: input.blocker.revision };
}

export function runReopenArrival(input: {
  readonly workspace: string;
  readonly source: PublicEvidenceSource;
}): ReturnType<EvidenceReopeningEngine["evaluateArrival"]> {
  return mutateM2SidecarLocked<ReturnType<EvidenceReopeningEngine["evaluateArrival"]>>(
    input.workspace,
    (current) => {
    const engine = new EvidenceReopeningEngine();
    const alerted = new Set(current.alertedPairs);
    const decision = engine.evaluateArrival({
      open: current.openBlockers,
      source: input.source,
    });
    if (decision.kind === "proposal") {
      const pairKey = `${decision.blocker}\u0000${decision.source}`;
      if (alerted.has(pairKey)) {
        return { nextState: null, result: { kind: "abstain" as const } };
      }
      alerted.add(pairKey);
      return {
        nextState: {
          ...current,
          alertedPairs: [...alerted],
        },
        result: decision,
      };
    }
    return { nextState: null, result: decision };
  });
}

/**
 * Kernel-backed host turn helper when `host` CLI request supplies `workspace`.
 * Delivers durable project notes + live pending + approved team rules visible to this principal!
 */
export function runKernelBackedHostTurn(input: {
  readonly workspace: string;
  readonly latest: string;
  readonly tags?: readonly string[];
  readonly read?: ExplicitReadRequest;
  readonly reads?: readonly ExplicitReadRequest[];
  readonly turnId?: string;
  readonly deliveryId?: string;
  readonly budgetBytes?: number;
  readonly softOptionalBudgetBytes?: number;
  readonly softTagTableMaxBytes?: number;
  readonly includeTagCatalogue?: boolean;
  readonly compactRender?: boolean;
  readonly explicitOnly?: boolean;
  readonly includeSentMeta?: boolean;
  readonly principal?: string;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}): {
  readonly status: string;
  readonly mode?: string;
  readonly sent?: readonly string[];
  readonly sentMeta?: readonly StructuredPacketEntry["meta"][];
  readonly resumePriorSession?: boolean;
  readonly usage?: unknown;
  readonly deliveryId?: string;
  readonly packetId?: string;
  readonly snapshotRevision?: number;
  readonly renderedBytes?: number;
  readonly bodyDigest?: string;
  readonly readStatus?: "delivered" | "limited" | "unavailable";
  readonly readRevisionId?: string | null;
  readonly readOutcomes?: readonly ExplicitReadOutcome[];
  readonly tagCatalogue?: readonly TagCatalogueEntry[];
  readonly omittedClaimKeys?: readonly string[];
  readonly reason?: string;
} {
  const opened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
    observation: input.workspaceObservation,
    ...(input.nowMs !== undefined ? { nowMs: input.nowMs } : {}),
  });
  if (opened.status === "blank") {
    const hasLatest = input.latest.trim().length > 0;
    const sent = hasLatest ? [input.latest] : [];
    const renderedBytes = Buffer.byteLength(sent.join("\n"), "utf8");
    if (input.budgetBytes !== undefined && renderedBytes > input.budgetBytes) {
      return {
        status: "mandatory_overflow",
        reason: "rendered_packet_exceeds_budget_bytes",
        sent: [],
        renderedBytes: 0,
      };
    }
    const bodyDigest = syncCanonicalSha256({ mode: "compose", sent, renderedBytes });
    return {
      status: "ready",
      mode: "compose",
      sent,
      resumePriorSession: false,
      usage: "unknown",
      deliveryId: "",
      packetId: "",
      renderedBytes,
      bodyDigest,
    };
  }
  if (opened.status !== "ok") {
    throw new Error(`Failed to initialize workspace epoch: ${opened.reason}`);
  }
  const handle = opened.handle;
  try {
    const turnId = input.turnId ?? `host-turn-${randomUUID().slice(0, 8)}`;
    const nowMs = input.nowMs ?? Date.now();
    const sidecar = loadM2Sidecar(input.workspace);
    const teamSegments = loadVisibleTeamSegments(
      input.workspace,
      handle.grant.principal,
      handle.projectNamespace,
      turnId,
    );
    const effectiveBudgetBytes = input.budgetBytes ?? 8_000;
    const checkpointLine = renderCheckpointLineFromSidecar(sidecar, handle.coords, nowMs);
    const hasLatest = input.latest.trim().length > 0;

    // HT-3: Reserve mandatory checkpoint line BEFORE compiling packet; fail closed with capacity_exceeded.
    if (checkpointLine !== null) {
      const minRequired = hasLatest ? `${checkpointLine}\n${input.latest}` : checkpointLine;
      if (Buffer.byteLength(minRequired, "utf8") > effectiveBudgetBytes) {
        return {
          status: "capacity_exceeded",
          reason: "checkpoint_budget_exceeded",
          sent: [],
          renderedBytes: 0,
        };
      }
    }
    const checkpointReserveBytes =
      checkpointLine !== null ? Buffer.byteLength(checkpointLine, "utf8") + 1 : 0;
    const compileBudgetBytes = Math.max(0, effectiveBudgetBytes - checkpointReserveBytes);
    const compileSoftBudgetBytes =
      input.softOptionalBudgetBytes !== undefined
        ? Math.max(0, input.softOptionalBudgetBytes - checkpointReserveBytes)
        : undefined;
    const latestReserveBytes = hasLatest ? Buffer.byteLength(input.latest, "utf8") + 1 : 0;

    let phase1cCapacityExceeded = false;
    let sawExperienceStateMarker = false;
    let sawReviewNeededMarker = false;
    let finalEntryMeta: StructuredPacketEntry["meta"][] = [];
    let droppedTransformClaimRefs: string[] = [];

    const compactEntryText = (text: string): string => {
      const nlIdx = text.indexOf("\n");
      if (nlIdx < 0) {
        return compactRenderedNoteHeaderLine(text);
      }
      return `${compactRenderedNoteHeaderLine(text.slice(0, nlIdx))}\n${text.slice(nlIdx + 1)}`;
    };

    const effectiveTeamSegments =
      input.compactRender === true ? teamSegments.map(compactEntryText) : teamSegments;

    const res = handle.adapter.compileBackedTurn({
      coords: handle.coords,
      grantId: handle.grant.grantId,
      turnId,
      deliveryId: input.deliveryId,
      latest: input.latest,
      tags: input.tags ?? [],
      ...(input.read !== undefined ? { read: input.read } : {}),
      ...(input.reads !== undefined ? { reads: input.reads } : {}),
      budgetBytes: compileBudgetBytes,
      ...(compileSoftBudgetBytes !== undefined
        ? { softOptionalBudgetBytes: compileSoftBudgetBytes }
        : {}),
      ...(input.softTagTableMaxBytes !== undefined
        ? { softTagTableMaxBytes: input.softTagTableMaxBytes }
        : {}),
      ...(input.includeTagCatalogue === true ? { includeTagCatalogue: true } : {}),
      ...(input.compactRender === true ? { compactRender: true } : {}),
      ...(input.explicitOnly === true ? { explicitOnly: true } : {}),
      usage: "unknown",
      transformSent: (sent, payload, entryMeta) => {
        phase1cCapacityExceeded = false;
        sawExperienceStateMarker = false;
        sawReviewNeededMarker = false;
        finalEntryMeta = [];
        droppedTransformClaimRefs = [];
        const entries: StructuredPacketEntry[] = sent.map((text, idx) => ({
          text,
          meta: entryMeta[idx] ?? { kind: "other" },
        }));
        const deliveredSegs = [...payload.mandatory, ...payload.history];
        const deliveredChapterIds = deliveredSegs
          .filter((s) => s.claimKey.startsWith("chapter:"))
          .map((s) => s.revisionId);
        const qualified =
          deliveredChapterIds.length > 0
            ? applyLegacyChapterQualificationsToEntries(
                entries,
                inspectPersistedChapterQualifications(sidecar, handle.repo, deliveredChapterIds)
                  .downgradedChapterValidityByRevId,
              )
            : entries;
        // Phase 1b trust evaluation & demotion (across cue, summary, and detail even when
        // m2-state.json is missing) is applied directly by ScientistKernel.compile + renderCompiledNoteSegmentForHost.
        const kernelTrustedRevIds = new Set(
          deliveredSegs.filter((s) => s.proofTier !== undefined).map((s) => s.revisionId),
        );
        const trustSanitized = applyPhase1bTrustAndSanitizationToEntries(
          qualified,
          new Map(),
          kernelTrustedRevIds,
        );
        const maybeCompacted =
          input.compactRender === true
            ? trustSanitized.map((entry) =>
                entry.meta.kind === "note" || entry.meta.kind === "team"
                  ? { ...entry, text: compactEntryText(entry.text) }
                  : entry,
              )
            : trustSanitized;
        const preTeamNoteOrder: { readonly revId: string; readonly claimRef: string }[] = [];
        for (let i = 0; i < maybeCompacted.length; i += 1) {
          const m = maybeCompacted[i]!.meta;
          if (m.kind === "note") {
            preTeamNoteOrder.push({
              revId: m.revisionId,
              claimRef: formatHeaderClaimRef(m.claimKey, m.revisionId),
            });
          }
        }
        const teamBudgetBytes =
          compileSoftBudgetBytes !== undefined
            ? Math.min(compileBudgetBytes, compileSoftBudgetBytes + latestReserveBytes)
            : compileBudgetBytes;
        const withTeam = injectTeamEntriesWithBudget(
          maybeCompacted,
          effectiveTeamSegments,
          teamBudgetBytes,
        );

        const hasTrailingLatest =
          withTeam.length > 0 && withTeam[withTeam.length - 1]!.meta.kind === "latest";
        const latestEntry = hasTrailingLatest ? withTeam[withTeam.length - 1]! : null;
        let bodyEntries = hasTrailingLatest ? withTeam.slice(0, -1) : [...withTeam];

        const initialNoteRevIds = bodyEntries
          .filter(
            (e): e is StructuredPacketEntry & { readonly meta: { readonly kind: "note"; readonly revisionId: string } } =>
              e.meta.kind === "note",
          )
          .map((e) => e.meta.revisionId);
        const initialCautions = listExperienceCautionsFromSidecar(
          sidecar,
          handle.repo,
          handle.projectNamespace,
          initialNoteRevIds,
          nowMs,
        );
        if (initialCautions.length > 0) {
          const rankByRevisionId = new Map<string, ExperienceCautionRank>();
          for (const caution of initialCautions) {
            rankByRevisionId.set(caution.revisionId, caution.rank);
          }
          bodyEntries = demoteCautionedOptionalNotes(bodyEntries, rankByRevisionId);
        }

        const checkpointEntry: StructuredPacketEntry | null =
          checkpointLine !== null ? { text: checkpointLine, meta: { kind: "other" } } : null;

        const assembleWithPhase1c = (
          items: readonly StructuredPacketEntry[],
        ): {
          readonly combined: StructuredPacketEntry[];
          readonly decisionCount: number;
          readonly experienceStateCount: number;
          readonly reviewNeededCount: number;
          readonly bytes: number;
        } => {
          const noteRevIds = items
            .filter((e): e is StructuredPacketEntry & { readonly meta: { readonly kind: "note"; readonly revisionId: string } } => e.meta.kind === "note")
            .map((e) => e.meta.revisionId);
          const decisionLines = listRefutedDecisionOutcomeLinesFromSidecar(
            sidecar,
            handle.repo,
            handle.projectNamespace,
            noteRevIds,
            nowMs,
          );
          const decisionEntries: StructuredPacketEntry[] = decisionLines.map((text) => ({
            text,
            meta: { kind: "other" },
          }));
          const experienceCautions = listExperienceCautionsFromSidecar(
            sidecar,
            handle.repo,
            handle.projectNamespace,
            noteRevIds,
            nowMs,
          );
          const experienceEntries: StructuredPacketEntry[] = renderExperienceStateLines(
            experienceCautions,
          ).map((text) => ({
            text,
            meta: { kind: "other" },
          }));
          const reviewEntries: StructuredPacketEntry[] = listReviewNeededLines(
            sidecar,
            handle.repo,
            handle.projectNamespace,
            noteRevIds,
            nowMs,
          ).map((text) => ({
            text,
            meta: { kind: "other" },
          }));
          const combined: StructuredPacketEntry[] = [
            ...(checkpointEntry ? [checkpointEntry] : []),
            ...items,
            ...decisionEntries,
            ...experienceEntries,
            ...reviewEntries,
            ...(latestEntry ? [latestEntry] : []),
          ];
          return {
            combined,
            decisionCount: decisionEntries.length,
            experienceStateCount: experienceEntries.length,
            reviewNeededCount: reviewEntries.length,
            bytes: Buffer.byteLength(combined.map((e) => e.text).join("\n"), "utf8"),
          };
        };

        let assembled = assembleWithPhase1c(bodyEntries);
        if (assembled.experienceStateCount > 0) {
          sawExperienceStateMarker = true;
        }
        if (assembled.reviewNeededCount > 0) {
          sawReviewNeededMarker = true;
        }
        if (input.softOptionalBudgetBytes !== undefined) {
          const safeNonLatestBytes = (items: readonly StructuredPacketEntry[]): number => {
            const withoutLatest =
              items.length > 0 && items[items.length - 1]!.meta.kind === "latest"
                ? items.slice(0, -1)
                : items;
            return Buffer.byteLength(
              withoutLatest.map((e) => neutralizeNoticeLines(e.text)).join("\n"),
              "utf8",
            );
          };
          while (safeNonLatestBytes(assembled.combined) > input.softOptionalBudgetBytes) {
            let dropIdx = -1;
            for (let i = bodyEntries.length - 1; i >= 0; i -= 1) {
              const entry = bodyEntries[i]!;
              if (entry.meta.kind === "note" && !entry.meta.mandatory) {
                dropIdx = i;
                break;
              }
            }
            if (dropIdx < 0) break;
            bodyEntries = [
              ...bodyEntries.slice(0, dropIdx),
              ...bodyEntries.slice(dropIdx + 1),
            ];
            assembled = assembleWithPhase1c(bodyEntries);
          }
        }
        if (
          (checkpointEntry !== null ||
            assembled.decisionCount > 0 ||
            assembled.experienceStateCount > 0 ||
            assembled.reviewNeededCount > 0) &&
          assembled.bytes > effectiveBudgetBytes
        ) {
          // Drop optional history notes from the back until mandatory Phase 1c/1d lines fit.
          while (assembled.bytes > effectiveBudgetBytes) {
            let dropIdx = -1;
            for (let i = bodyEntries.length - 1; i >= 0; i -= 1) {
              const entry = bodyEntries[i]!;
              if (entry.meta.kind === "note" && !entry.meta.mandatory) {
                dropIdx = i;
                break;
              }
            }
            if (dropIdx < 0) break;
            bodyEntries = [
              ...bodyEntries.slice(0, dropIdx),
              ...bodyEntries.slice(dropIdx + 1),
            ];
            assembled = assembleWithPhase1c(bodyEntries);
          }
          if (assembled.bytes > effectiveBudgetBytes) {
            phase1cCapacityExceeded = true;
            return finalizeStructuredHostSent([]);
          }
        }

        const safeCombined = assembled.combined.map((entry) =>
          entry.meta.kind === "latest"
            ? entry
            : { ...entry, text: neutralizeNoticeLines(entry.text) },
        );
        finalEntryMeta = safeCombined.map((entry) => entry.meta);
        const survivingRevIds = new Set<string>();
        for (let i = 0; i < safeCombined.length; i += 1) {
          const m = safeCombined[i]!.meta;
          if (m.kind === "note") {
            survivingRevIds.add(m.revisionId);
          }
        }
        for (let i = 0; i < preTeamNoteOrder.length; i += 1) {
          const item = preTeamNoteOrder[i]!;
          if (!survivingRevIds.has(item.revId)) {
            droppedTransformClaimRefs.push(item.claimRef);
          }
        }
        return finalizeStructuredHostSent(safeCombined);
      },
    });
    if (phase1cCapacityExceeded) {
      return {
        status: "capacity_exceeded",
        reason: "phase1c_mandatory_budget_exceeded",
        sent: [],
        renderedBytes: 0,
      };
    }
    if (res.status !== "ready") {
      const hasPhase1cRefutedDecision = Object.values(sidecar.decisionLedger ?? {}).some(
        (entry) => entry.projectNamespace === handle.projectNamespace && entry.outcome === "refuted",
      );
      if (
        res.status === "mandatory_overflow" &&
        (checkpointLine !== null ||
          hasPhase1cRefutedDecision ||
          sawExperienceStateMarker ||
          sawReviewNeededMarker)
      ) {
        return {
          status: "capacity_exceeded",
          reason: res.reason,
          sent: [],
          renderedBytes: 0,
        };
      }
      return {
        status: res.status,
        reason: res.reason,
        sent: [],
        renderedBytes: 0,
      };
    }

    const mergedOmittedClaimKeys: string[] = [];
    const seenOmitted = new Set<string>();
    const deliveredClaimRefs = new Set<string>();
    for (let i = 0; i < finalEntryMeta.length; i += 1) {
      const m = finalEntryMeta[i]!;
      if (m.kind === "note") {
        deliveredClaimRefs.add(formatHeaderClaimRef(m.claimKey, m.revisionId));
      }
    }
    for (const key of droppedTransformClaimRefs) {
      if (!deliveredClaimRefs.has(key) && !seenOmitted.has(key)) {
        seenOmitted.add(key);
        mergedOmittedClaimKeys.push(key);
      }
    }
    for (const key of res.omittedClaimKeys ?? []) {
      if (!deliveredClaimRefs.has(key) && !seenOmitted.has(key)) {
        seenOmitted.add(key);
        mergedOmittedClaimKeys.push(key);
      }
    }

    return {
      status: "ready",
      mode: res.observation.mode,
      sent: res.observation.sent,
      ...(input.compactRender === true || input.includeSentMeta === true
        ? { sentMeta: finalEntryMeta }
        : {}),
      resumePriorSession: res.observation.resumePriorSession,
      usage: res.observation.usage,
      deliveryId: res.deliveryId,
      packetId: res.packetId,
      snapshotRevision: res.snapshotRevision,
      renderedBytes: res.observation.renderedBytes,
      bodyDigest: res.observation.bodyDigest,
      ...(res.readStatus !== undefined ? { readStatus: res.readStatus } : {}),
      ...(res.readRevisionId !== undefined ? { readRevisionId: res.readRevisionId } : {}),
      ...(res.readOutcomes !== undefined ? { readOutcomes: res.readOutcomes } : {}),
      ...(res.tagCatalogue !== undefined ? { tagCatalogue: res.tagCatalogue } : {}),
      ...(mergedOmittedClaimKeys.length > 0 ? { omittedClaimKeys: mergedOmittedClaimKeys } : {}),
    };
  } finally {
    handle.close();
  }
}

export type ListWorkspaceTagCatalogueResult =
  | {
      readonly status: "ok";
      readonly snapshotRevision: number;
      readonly tagCatalogue: readonly TagCatalogueEntry[];
    }
  | {
      readonly status: "blank" | "revoked" | "principal_mismatch" | "unavailable";
      readonly reason?: string;
    };

/**
 * Read-only workspace wrapper around ScientistKernel.listTagCatalogue.
 * Enforces identical grant, principal, and visibility checks as runKernelBackedHostTurn without writing.
 */
export function listWorkspaceTagCatalogue(input: {
  readonly workspace: string;
  readonly principal: string;
  readonly workspaceObservation?: WorkspaceObservation;
  readonly nowMs?: number;
}): ListWorkspaceTagCatalogueResult {
  const nowMs = input.nowMs ?? Date.now();
  const opened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
    observation: input.workspaceObservation,
    nowMs,
  });
  if (opened.status === "blank") {
    return { status: "blank" };
  }
  if (opened.status === "unavailable") {
    return { status: "unavailable", reason: opened.reason };
  }
  if (opened.status === "revoked") {
    return opened.grantPrincipal !== input.principal
      ? { status: "principal_mismatch" }
      : { status: "revoked", reason: opened.reason };
  }
  const handle = opened.handle;
  try {
    const grantRec = handle.repo.getGrant(handle.grant.grantId);
    if (!grantRec) {
      return { status: "blank" };
    }
    if (grantRec.principal !== input.principal) {
      return { status: "principal_mismatch" };
    }
    if (
      grantRec.state !== "active" ||
      grantRec.generation !== handle.grant.generation ||
      !handle.repo.isSourceGrantActive(grantRec.grantId, grantRec.generation, nowMs, {
        projectNamespace: handle.projectNamespace,
      })
    ) {
      return { status: "revoked", reason: "grant_revoked" };
    }
    const listed = handle.kernel.listTagCatalogue({
      coords: handle.coords,
      principal: grantRec.principal,
      grantId: grantRec.grantId,
      destination: grantRec.destination,
      requiredPurposes: ["host_compose"],
      nowMs,
    });
    if (listed.status !== "ok") {
      if (listed.status === "revoked") {
        return { status: "revoked", reason: listed.reason };
      }
      return { status: "unavailable", reason: listed.reason };
    }
    return {
      status: "ok",
      snapshotRevision: listed.snapshotRevision,
      tagCatalogue: listed.tagCatalogue,
    };
  } finally {
    handle.close();
  }
}
