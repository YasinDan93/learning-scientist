import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import {
  extractOperatingCondition,
  normalizeUnit,
  parseShortestWindowQuestion,
  tokenizeContent,
} from "../extraction/legacy-rate-extractor.ts";
import { parseRateQuestion } from "../extraction/multilingual-rate.ts";
import { isCrossScriptFlagged } from "./cross-script-review.ts";
import type { TransformedHostSentResult } from "../host/codex/codex-adapter.ts";
import {
  classifySignPremise,
  solveNonnegativeShortestWindow,
  solveSignedShortestWindow,
  type ReaderCalibrationTracker,
} from "../policies/retrieval-and-fading.ts";
import { PROTOCOL_SCHEMA_VERSION } from "../store/types.ts";
import { TeamGovernanceStore } from "../team/governance.ts";
import { neutralizeNoticeLines } from "../core/injection-safety.ts";
import {
  evaluateRevisionTrust,
  sanitizeLegacyWitnessLinesOnly,
  type RevisionTrustEvaluation,
} from "../core/proof-tiers.ts";
import {
  applyLegacyChapterQualificationsToEntries,
  applyPhase1bTrustAndSanitizationToEntries,
  buildTrackerFromSidecar,
  inspectPersistedChapterQualifications,
  loadM2Sidecar,
  teamPath,
  type StructuredPacketEntry,
} from "./sidecar.ts";
import type { LearningSolveInput, StructuredWorkedRule } from "./types.ts";
import { openAuthorizedWorkspaceKernelReadOnly, tryParseStructuredRule } from "./workspace-store.ts";

/**
 * Formats approved team rules visible to `readerId` in `projectNamespace` so ordinary host turns
 * receive active team instructions (and immediately stop receiving withdrawn rules!).
 */
export function loadVisibleTeamSegments(
  workspaceDir: string,
  readerId: string,
  projectNamespace: string,
  taskId?: string,
): string[] {
  const file = teamPath(workspaceDir);
  if (!existsSync(file)) return [];
  const store = TeamGovernanceStore.openDurable(file);
  const rules = store.listApprovedRulesForReader({
    readerId,
    projectNamespace,
    taskId,
  });
  return rules
    .filter((r) => typeof r.statement === "string" && r.statement.trim().length > 0)
    .map(
      (r) =>
        `[status=current | validity=supported_in_context | scope=team | rev=${r.revisionId} | reviewer=${r.reviewerId ?? "unknown"}]\n${r.statement}\nConditions: ${r.conditions}`,
    );
}

/**
 * Applies reader-scoped exposure projection to structured packet entries:
 * Only compacts a note to index-only for readers that have independently mastered THAT note;
 * uncalibrated / new readers ALWAYS receive the full warning body!
 * Preserves `readerId` verbatim without relying on string parsing to carry revision identity.
 */
export function projectEntriesForReader(
  entries: readonly StructuredPacketEntry[],
  readerId: string,
  tracker: ReaderCalibrationTracker,
  segmentsByRevId: ReadonlyMap<string, { readonly claimKey: string; readonly label: string }>,
): StructuredPacketEntry[] {
  return entries.map((entry) => {
    if (entry.meta.kind !== "note") {
      return entry;
    }
    const revId = entry.meta.revisionId;
    if (tracker.getExposure(readerId, revId) !== "index-only") {
      return entry;
    }
    const meta = segmentsByRevId.get(revId);
    return {
      text: `[status=index_only | reader=${readerId} | rev=${revId} | claim=${meta?.claimKey ?? revId}] ${sanitizeLegacyWitnessLinesOnly(meta?.label ?? revId)}`,
      meta: { ...entry.meta, status: "index_only" },
    };
  });
}

export function injectTeamEntriesWithBudget(
  entries: readonly StructuredPacketEntry[],
  teamSegments: readonly string[],
  budgetBytes: number,
): StructuredPacketEntry[] {
  if (teamSegments.length === 0) return [...entries];
  const teamEntries: StructuredPacketEntry[] = teamSegments.map((text) => ({
    text,
    meta: { kind: "team" },
  }));
  const hasTrailingLatest =
    entries.length > 0 && entries[entries.length - 1]!.meta.kind === "latest";
  const latestEntry = hasTrailingLatest ? entries[entries.length - 1]! : null;
  const priorItems = latestEntry !== null ? entries.slice(0, -1) : entries;
  const full = latestEntry !== null
    ? [...priorItems, ...teamEntries, latestEntry]
    : [...priorItems, ...teamEntries];
  if (Buffer.byteLength(full.map((e) => e.text).join("\n"), "utf8") <= budgetBytes) {
    return full;
  }
  // Drop optional (non-mandatory) notebook history items first so mandatory/team instructions fit when possible.
  const mandatoryOnly = priorItems.filter(
    (entry) => entry.meta.kind !== "note" || entry.meta.mandatory,
  );
  return latestEntry !== null
    ? [...mandatoryOnly, ...teamEntries, latestEntry]
    : [...mandatoryOnly, ...teamEntries];
}

export function finalizeStructuredHostSent(entries: readonly StructuredPacketEntry[]): TransformedHostSentResult {
  const sent: string[] = [];
  const deliveredRevisionIds: string[] = [];
  const indexOnlyRevisionIds: string[] = [];
  const cueOnlyRevisionIds: string[] = [];
  const deliveredEntryByRevisionId = new Map<string, string>();
  for (const entry of entries) {
    sent.push(entry.text);
    if (entry.meta.kind === "note") {
      deliveredRevisionIds.push(entry.meta.revisionId);
      deliveredEntryByRevisionId.set(entry.meta.revisionId, entry.text);
      if (entry.meta.status === "index_only") {
        indexOnlyRevisionIds.push(entry.meta.revisionId);
      } else if (entry.meta.level === "cue") {
        cueOnlyRevisionIds.push(entry.meta.revisionId);
      }
    }
  }
  return {
    sent,
    deliveredRevisionIds,
    indexOnlyRevisionIds,
    cueOnlyRevisionIds,
    deliveredEntryByRevisionId,
  };
}

export interface FallbackFetchReceipt {
  readonly noteId: string;
  readonly revisionId: string;
  readonly level: "detail";
  readonly bytes: number;
  readonly reason: "index_only_fallback" | "cue_detail_fetch";
}

function deliveredEntryContainsRateBasis(
  entry: string | undefined,
  rule: StructuredWorkedRule,
): boolean {
  if (!entry || rule.rate === undefined || !rule.outputUnit || !rule.inputUnit) return false;
  if (entry.startsWith("[status=index_only") || /\|\s*level=cue\b/.test(entry)) {
    return false;
  }
  const parsedStructured = tryParseStructuredRule(entry);
  if (parsedStructured?.rate !== undefined && Math.abs(parsedStructured.rate - rule.rate) < 1e-9) {
    return true;
  }
  const escapedRate = String(rule.rate).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const rateTextRe = new RegExp(
    `\\b${escapedRate}\\s+${rule.outputUnit}s?\\s+per\\s+${rule.inputUnit}s?\\b`,
    "i",
  );
  if (rateTextRe.test(entry)) return true;
  const formulaRe = new RegExp(
    `\\b${rule.outputUnit}\\s*=\\s*${rule.inputUnit}\\s*\\*\\s*${escapedRate}\\b`,
    "i",
  );
  return formulaRe.test(entry);
}

/**
 * Cross-process durable solve path (1D / 2B / gate.mjs):
 * - Queries ONLY domain-specific unit tags for rate queries (never generic `"rate"` or bare mode words);
 * - Enforces operating condition / mode matching, conflict abstention & hypothesis gating (`validity === "supported_in_context"`);
 * - Keeps reader mastery fading strictly per-reader without altering other readers' packets;
 * - Reports observable fallback `fetches` whenever solving from a compacted `index-only` cue;
 * - Respects refuted / disputed counterexample chapters so refuted methods are never treated as supported!
 */
export function runLearningSolve(input: LearningSolveInput): {
  readonly answer: number | null;
  readonly usedNotes: readonly {
    readonly noteId: string;
    readonly sourceEventIds: readonly string[];
    readonly claimKey?: string;
    readonly exposure?: "warning" | "index-only";
  }[];
  readonly fetches: readonly FallbackFetchReceipt[];
  readonly deliveryId: string;
  readonly packetId: string;
  readonly sent: readonly string[];
  readonly renderedBytes: number;
  readonly bodyDigest: string;
  readonly abstainedReason?: string | null;
  readonly requiresInspection?: boolean;
  readonly readerId: string;
} {
  const readerId = input.readerId ?? "default-reader";
  const opened = openAuthorizedWorkspaceKernelReadOnly(input.workspace, {
    observation: input.workspaceObservation,
  });
  if (opened.status === "blank") {
    return {
      answer: null,
      usedNotes: [],
      fetches: [],
      deliveryId: "",
      packetId: "",
      sent: [],
      renderedBytes: 0,
      bodyDigest: "",
      abstainedReason: "no_authorized_notebook",
      requiresInspection: false,
      readerId,
    };
  }
  if (opened.status !== "ok") {
    throw new Error(`Failed to initialize workspace epoch: ${opened.reason}`);
  }
  const handle = opened.handle;
  try {
    const { kernel, repo, adapter, grant, coords, projectNamespace } = handle;
    const parsedRateQ = parseRateQuestion(input.question);
    const parsedWinQ = parseShortestWindowQuestion(input.question);

    const queryTags = new Set<string>();
    if (parsedRateQ) {
      queryTags.add(parsedRateQ.askedOutputUnit);
      queryTags.add(`${parsedRateQ.askedOutputUnit}s`);
      queryTags.add(parsedRateQ.inputUnit);
      queryTags.add(`${parsedRateQ.inputUnit}s`);
      if (parsedRateQ.condition) {
        queryTags.add(`${parsedRateQ.askedOutputUnit}:${parsedRateQ.condition.conditionKey}`);
        queryTags.add(`${parsedRateQ.inputUnit}:${parsedRateQ.condition.conditionKey}`);
      }
    } else {
      if (parsedWinQ) {
        queryTags.add("series");
        queryTags.add("interval");
      }
      for (const tok of tokenizeContent(input.question)) {
        queryTags.add(tok);
        queryTags.add(normalizeUnit(tok));
      }
    }

    const turnIdResolved = input.turnId ?? `solve-${randomUUID().slice(0, 8)}`;
    const sidecar = loadM2Sidecar(input.workspace);
    const readerProbeNoteIds = new Set(
      sidecar.calibrationProbes.filter((p) => p.reader === readerId).map((p) => p.note),
    );
    let resolvedTracker: ReaderCalibrationTracker | null = null;
    const ensureTrackerForDeliveredNotes = (
      candidateSegs: readonly { readonly revisionId: string; readonly claimKey: string }[],
    ): {
      readonly tracker: ReaderCalibrationTracker;
      readonly downgradedChapterValidityByRevId: ReadonlyMap<string, "proposed" | "disputed">;
    } => {
      const deliveredChapterIds: string[] = [];
      const relevantParentIds: string[] = [];
      const relevantClaimKeys: string[] = [];
      for (const seg of candidateSegs) {
        if (seg.claimKey.startsWith("chapter:")) {
          deliveredChapterIds.push(seg.revisionId);
        } else if (readerProbeNoteIds.has(seg.revisionId)) {
          relevantParentIds.push(seg.revisionId);
          relevantClaimKeys.push(seg.claimKey);
        }
      }
      const chapterIdsToInspect = new Set<string>(deliveredChapterIds);
      if (relevantParentIds.length > 0) {
        const relevantParentSet = new Set(relevantParentIds);
        for (const ch of sidecar.bookChapters) {
          if (relevantParentSet.has(ch.sourceNoteId)) {
            chapterIdsToInspect.add(ch.revisionId);
          }
        }
        for (const chId of repo.listActiveChapterIdsForNotes(relevantParentIds, relevantClaimKeys)) {
          chapterIdsToInspect.add(chId);
        }
      }
      const qualifications =
        chapterIdsToInspect.size > 0
          ? inspectPersistedChapterQualifications(sidecar, repo, [...chapterIdsToInspect])
          : {
              disqualifiedEventIds: new Set<string>(),
              downgradedChapterValidityByRevId: new Map<string, "proposed" | "disputed">(),
            };
      resolvedTracker = buildTrackerFromSidecar(sidecar, qualifications);
      return {
        tracker: resolvedTracker,
        downgradedChapterValidityByRevId: qualifications.downgradedChapterValidityByRevId,
      };
    };
    const teamSegments = loadVisibleTeamSegments(input.workspace, grant.principal, projectNamespace, turnIdResolved);
    const effectiveBudgetBytes = input.budgetBytes ?? 16_000;
    const solveNowMs = Date.now();
    const trustByRevId = new Map<string, RevisionTrustEvaluation>();

    const delivered = adapter.compileBackedTurn({
      coords,
      grantId: grant.grantId,
      turnId: turnIdResolved,
      deliveryId: input.deliveryId,
      latest: input.question,
      tags: [...queryTags],
      budgetBytes: effectiveBudgetBytes,
      usage: "unknown",
      transformSent: (sent, payload, entryMeta) => {
        const candidateSegs = [...payload.mandatory, ...payload.history];
        const segMap = new Map<string, { readonly claimKey: string; readonly label: string }>();
        for (const seg of candidateSegs) {
          const rev = repo.getRevision(seg.revisionId);
          segMap.set(seg.revisionId, {
            claimKey: seg.claimKey,
            label: rev?.effectiveContent.label ?? seg.claimKey,
          });
          if (rev) {
            const edges = repo.getEvidenceForRevision(seg.revisionId);
            trustByRevId.set(
              seg.revisionId,
              evaluateRevisionTrust({
                revision: rev,
                coords,
                executionReceipts: sidecar.executionReceipts ?? [],
                entryVerdicts: sidecar.entryVerdicts ?? {},
                trustedDecisions: sidecar.trustedDecisions ?? {},
                evidenceEdges: edges,
                isGrantActive: (gid, gen) =>
                  repo.isSourceGrantActive(gid, gen, solveNowMs, { projectNamespace }),
              }),
            );
          }
        }
        const entries: StructuredPacketEntry[] = sent.map((text, idx) => ({
          text,
          meta: entryMeta[idx] ?? { kind: "other" },
        }));
        if (candidateSegs.length === 0) {
          const withTeam = injectTeamEntriesWithBudget(entries, teamSegments, effectiveBudgetBytes);
          const safeWithTeam = withTeam.map((entry) =>
            entry.meta.kind === "latest"
              ? entry
              : { ...entry, text: neutralizeNoticeLines(entry.text) },
          );
          return finalizeStructuredHostSent(safeWithTeam);
        }
        const { tracker, downgradedChapterValidityByRevId } =
          ensureTrackerForDeliveredNotes(candidateSegs);
        const qualifiedFirst =
          downgradedChapterValidityByRevId.size > 0
            ? applyLegacyChapterQualificationsToEntries(entries, downgradedChapterValidityByRevId)
            : entries;
        const trustSanitized = applyPhase1bTrustAndSanitizationToEntries(
          qualifiedFirst,
          trustByRevId,
        );
        const projectedFirst = projectEntriesForReader(
          trustSanitized,
          readerId,
          tracker,
          segMap,
        );
        const withTeam = injectTeamEntriesWithBudget(
          projectedFirst,
          teamSegments,
          effectiveBudgetBytes,
        );
        const safeWithTeam = withTeam.map((entry) =>
          entry.meta.kind === "latest"
            ? entry
            : { ...entry, text: neutralizeNoticeLines(entry.text) },
        );
        return finalizeStructuredHostSent(safeWithTeam);
      },
    });
    const tracker = resolvedTracker ?? buildTrackerFromSidecar(sidecar);

    if (delivered.status !== "ready") {
      return {
        answer: null,
        usedNotes: [],
        fetches: [],
        deliveryId: "",
        packetId: "",
        sent: [],
        renderedBytes: 0,
        bodyDigest: "",
        abstainedReason: delivered.reason,
        requiresInspection: true,
        readerId,
      };
    }

    const readerView = {
      sent: delivered.observation.sent,
      renderedBytes: delivered.observation.renderedBytes ?? 0,
      bodyDigest: delivered.observation.bodyDigest ?? "",
    };

    // Derive visible revision IDs STRICTLY from structured delivery metadata returned by the
    // adapter (never re-parsing rendered strings containing arbitrary reader names like `(0, 10] °C`!).
    const deliveredRevIdsInSent = new Set<string>(delivered.deliveredRevisionIds);
    const deliveredEntryByRevId = delivered.deliveredEntryByRevisionId;
    const indexOnlyRevIds = new Set<string>(delivered.indexOnlyRevisionIds);
    const cueOnlyRevIds = new Set<string>(delivered.cueOnlyRevisionIds);

    const compiledCheck = kernel.compile({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      destination: grant.destination,
      requiredPurposes: ["host_compose"],
      turnId: turnIdResolved,
      input: input.question,
      tags: [...queryTags],
      budgetBytes: effectiveBudgetBytes,
    });
    const rawCompiledSegments =
      compiledCheck.status === "ready"
        ? [...compiledCheck.payload.mandatory, ...compiledCheck.payload.history]
        : [];
    const deliveredSegments = rawCompiledSegments.filter((seg) =>
      deliveredRevIdsInSent.has(seg.revisionId),
    );
    const omittedAllByBudget =
      rawCompiledSegments.length > 0 && deliveredSegments.length === 0;

    // Account faithfully for EVERY actual `kernel.inspect(..., level: "detail")` read performed
    // by the solver, caching each revision within this turn so a revision is read at most once
    // (1:1 correspondence between actual inspect reads and `fetches`!), while skipping redundant
    // detail reads for segments already delivered inline at `level=detail`.
    interface LoadedSolverSegment {
      readonly text: string;
      readonly validity: (typeof deliveredSegments)[number]["validity"];
      readonly requiresInspectionBeforeAction: boolean;
      readonly dependencyInvalidated: boolean;
      readonly invalidationReason: string | null;
    }
    const observedDetailFetches: FallbackFetchReceipt[] = [];
    const loadedSegmentsByRevId = new Map<string, LoadedSolverSegment | null>();
    const loadSegmentForSolver = (
      seg: (typeof deliveredSegments)[number],
    ): LoadedSolverSegment | null => {
      if (loadedSegmentsByRevId.has(seg.revisionId)) {
        return loadedSegmentsByRevId.get(seg.revisionId) ?? null;
      }
      const trust = trustByRevId.get(seg.revisionId);
      const revForTier = repo.getRevision(seg.revisionId);
      const isAutoTier = revForTier?.trustTier === "auto";
      const trustDemoted =
        isAutoTier ||
        (trust !== undefined &&
          !trust.isLegacyRecord &&
          (trust.demoted || trust.effectiveValidity === "proposed"));
      const deliveredEntry = deliveredEntryByRevId.get(seg.revisionId);
      const inlineDetailAlreadyDelivered =
        !indexOnlyRevIds.has(seg.revisionId) &&
        !cueOnlyRevIds.has(seg.revisionId) &&
        seg.level === "detail" &&
        deliveredEntry !== undefined &&
        tryParseStructuredRule(seg.text) !== null;
      if (inlineDetailAlreadyDelivered) {
        const inlineResult: LoadedSolverSegment = {
          text: seg.text,
          validity: trustDemoted ? "proposed" : seg.validity,
          requiresInspectionBeforeAction:
            trustDemoted || Boolean(seg.requiresInspectionBeforeAction),
          dependencyInvalidated: Boolean(seg.dependencyInvalidated),
          invalidationReason: trustDemoted
            ? (trust?.demotionReason ?? "unverified_entry_demoted")
            : (seg.invalidationReason ?? null),
        };
        loadedSegmentsByRevId.set(seg.revisionId, inlineResult);
        return inlineResult;
      }
      const inspected = kernel.inspect({
        schemaVersion: PROTOCOL_SCHEMA_VERSION,
        coords,
        principal: grant.principal,
        grantId: grant.grantId,
        destination: grant.destination,
        revisionId: seg.revisionId,
        level: "detail",
      });
      if (inspected.status !== "ok") {
        loadedSegmentsByRevId.set(seg.revisionId, null);
        return null;
      }
      observedDetailFetches.push({
        noteId: seg.revisionId,
        revisionId: seg.revisionId,
        level: "detail",
        bytes: Buffer.byteLength(inspected.text, "utf8"),
        reason: indexOnlyRevIds.has(seg.revisionId) ? "index_only_fallback" : "cue_detail_fetch",
      });
      const fetchedResult: LoadedSolverSegment = {
        text: inspected.text,
        validity: trustDemoted ? "proposed" : inspected.validity,
        requiresInspectionBeforeAction:
          trustDemoted || inspected.requiresInspectionBeforeAction,
        dependencyInvalidated: inspected.dependencyInvalidated,
        invalidationReason: trustDemoted
          ? (trust?.demotionReason ?? "unverified_entry_demoted")
          : inspected.invalidationReason,
      };
      loadedSegmentsByRevId.set(seg.revisionId, fetchedResult);
      return fetchedResult;
    };

    const extractConditionKeyFromRateClaimKey = (claimKey: string): string | null => {
      const base = claimKey.split("#alt:", 1)[0]!;
      const atIdx = base.indexOf("@");
      if (atIdx < 0) return null;
      const cond = base.slice(atIdx + 1).trim();
      return cond.length > 0 ? cond : null;
    };

    // Check if any delivered disputed/refuted counterexample note applies specifically to the question's condition!
    const questionCondition = parsedRateQ?.condition ?? extractOperatingCondition(input.question);
    const hasConditionRefutation = deliveredSegments.some((seg) => {
      if (seg.validity !== "disputed") return false;
      if (!seg.claimKey.startsWith("counterexample:")) return false;
      if (!questionCondition) return false;
      const lower = seg.text.toLowerCase();
      return questionCondition.tokens.some((tok) => lower.includes(tok));
    });

    let staleOrBlockedReason: string | null = hasConditionRefutation
      ? "method_refuted_for_condition"
      : omittedAllByBudget
        ? "omitted_by_budget"
        : null;

    if (parsedRateQ && !hasConditionRefutation) {
      // Collect ALL delivered candidate linear_rate rules matching (inputUnit, outputUnit),
      // tracking BOTH supported rules AND disputed/conflicting independent observations for the same condition!
      interface MatchedRateCandidate {
        readonly seg: (typeof deliveredSegments)[number];
        readonly inspected: NonNullable<ReturnType<typeof loadSegmentForSolver>>;
        readonly rule: StructuredWorkedRule;
        readonly directMatch: boolean;
        readonly conditionMatchScore: number; // 2 = exact mode match, 1 = unconditional default, 0 = mismatch/ambiguous
      }
      const candidates: MatchedRateCandidate[] = [];
      const conflictingDisputed: MatchedRateCandidate[] = [];

      for (const seg of deliveredSegments) {
        // Avoid unnecessary detail fetches on compacted notes whose already-visible claim key
        // belongs to a DIFFERENT operating condition than the question's explicit condition!
        if (questionCondition !== null && seg.claimKey.startsWith("rate:")) {
          const claimCond = extractConditionKeyFromRateClaimKey(seg.claimKey);
          if (claimCond !== null && claimCond !== questionCondition.conditionKey) {
            continue;
          }
        }
        const inspected = loadSegmentForSolver(seg);
        if (!inspected) continue;
        const rule = tryParseStructuredRule(inspected.text);
        if (!rule || rule.ruleKind !== "linear_rate" || rule.rate === undefined) continue;

        const directMatch =
          rule.inputUnit === parsedRateQ.inputUnit &&
          rule.outputUnit === parsedRateQ.askedOutputUnit;
        const inverseMatch =
          rule.inputUnit === parsedRateQ.askedOutputUnit &&
          rule.outputUnit === parsedRateQ.inputUnit &&
          rule.rate !== 0;
        if (!directMatch && !inverseMatch) continue;

        // Evaluate operating condition compatibility!
        let conditionMatchScore = 0;
        if (rule.conditionKey !== null) {
          if (questionCondition && questionCondition.conditionKey === rule.conditionKey) {
            conditionMatchScore = 2;
          } else if (questionCondition && questionCondition.conditionKey !== rule.conditionKey) {
            // Different operating mode -> NEVER apply!
            continue;
          } else {
            // Question omitted operating mode while rule is mode-restricted -> require condition before answering!
            staleOrBlockedReason = staleOrBlockedReason ?? "operating_condition_unspecified";
            continue;
          }
        } else {
          conditionMatchScore = 1;
        }

        if (
          inspected.validity === "disputed" &&
          (rule.conflictsWithRevisionId || seg.claimKey.includes("#alt:"))
        ) {
          conflictingDisputed.push({ seg, inspected, rule, directMatch, conditionMatchScore });
          continue;
        }

        if (
          inspected.requiresInspectionBeforeAction ||
          inspected.dependencyInvalidated ||
          seg.dependencyInvalidated ||
          inspected.validity !== "supported_in_context"
        ) {
          staleOrBlockedReason =
            inspected.invalidationReason ??
            seg.invalidationReason ??
            (inspected.validity !== "supported_in_context"
              ? `validity_${inspected.validity}`
              : "requires_inspection_before_action");
          continue;
        }

        if (conditionMatchScore > 0) {
          if (isCrossScriptFlagged(sidecar, projectNamespace, seg.revisionId)) {
            staleOrBlockedReason = "cross_script_review";
            continue;
          }
          candidates.push({ seg, inspected, rule, directMatch, conditionMatchScore });
        }
      }

      candidates.sort((a, b) => b.conditionMatchScore - a.conditionMatchScore);
      const chosen = candidates[0];
      if (chosen) {
        const topScore = chosen.conditionMatchScore;
        const topTier = candidates.filter((c) => c.conditionMatchScore === topScore);
        const topRates = new Set(topTier.map((c) => c.rule.rate));
        const chosenCreatedAt = repo.getRevision(chosen.seg.revisionId)?.createdAt ?? 0;
        const chosenResolvedByApi = chosen.rule.resolvedByDisputeApi === true;
        const resolvedConflictIds = new Set(
          chosenResolvedByApi ? (chosen.rule.resolvedConflictRevisionIds ?? []) : [],
        );
        const hasConflictingDisputed = conflictingDisputed.some((d) => {
          if (d.conditionMatchScore !== topScore) return false;
          if (resolvedConflictIds.has(d.seg.revisionId)) return false;
          const dCreatedAt = repo.getRevision(d.seg.revisionId)?.createdAt ?? 0;
          const explicitlyResolved =
            chosenResolvedByApi &&
            chosen.rule.resolvesConflicts === true &&
            chosenCreatedAt >= dCreatedAt;
          if (explicitlyResolved) return false;
          return (
            d.rule.conflictsWithRevisionId === chosen.seg.revisionId ||
            d.rule.baseClaimKey === chosen.seg.claimKey ||
            (d.rule.rate !== undefined && Math.abs(d.rule.rate - chosen.rule.rate!) >= 1e-9)
          );
        });

        if (topRates.size > 1 || hasConflictingDisputed) {
          staleOrBlockedReason = "conflicting_independent_observations";
        } else {
          const rawAnswer = chosen.directMatch
            ? parsedRateQ.inputValue * chosen.rule.rate!
            : parsedRateQ.inputValue / chosen.rule.rate!;
          const answer = Number(rawAnswer.toPrecision(12));
          const edges = repo.getEvidenceForRevision(chosen.seg.revisionId);
          const sourceIds = Array.from(
            new Set([...edges.map((e) => e.observationId), ...chosen.rule.sourceEventIds]),
          );
          const exposure = tracker.getExposure(readerId, chosen.seg.revisionId);

          return {
            answer,
            usedNotes: [
              {
                noteId: chosen.seg.revisionId,
                sourceEventIds: sourceIds,
                claimKey: chosen.seg.claimKey,
                exposure,
              },
            ],
            fetches: observedDetailFetches,
            deliveryId: delivered.deliveryId,
            packetId: delivered.packetId,
            sent: readerView.sent,
            renderedBytes: readerView.renderedBytes,
            bodyDigest: readerView.bodyDigest,
            abstainedReason: null,
            requiresInspection: false,
            readerId,
          };
        }
      }
    }

    if (parsedWinQ) {
      const hasNegative = parsedWinQ.values.some((v) => v < 0);
      const qSign = classifySignPremise(input.question);
      for (const seg of deliveredSegments) {
        const inspected = loadSegmentForSolver(seg);
        if (!inspected || inspected.validity !== "supported_in_context") continue;
        if (inspected.requiresInspectionBeforeAction || inspected.dependencyInvalidated || seg.dependencyInvalidated) {
          staleOrBlockedReason = inspected.invalidationReason ?? seg.invalidationReason ?? "requires_inspection_before_action";
          continue;
        }
        const rule = tryParseStructuredRule(inspected.text);
        if (!rule || rule.ruleKind !== "shortest_window") continue;
        if (rule.signPremise === "nonnegative" && (hasNegative || qSign === "signed")) {
          staleOrBlockedReason = "nonnegative_premise_violated";
          continue;
        }
        const answer = hasNegative
          ? solveSignedShortestWindow(parsedWinQ.values, parsedWinQ.target)
          : solveNonnegativeShortestWindow(parsedWinQ.values, parsedWinQ.target);
        const edges = repo.getEvidenceForRevision(seg.revisionId);
        const sourceIds = Array.from(
          new Set([...edges.map((e) => e.observationId), ...rule.sourceEventIds]),
        );
        return {
          answer,
          usedNotes: [
            {
              noteId: seg.revisionId,
              sourceEventIds: sourceIds,
              claimKey: seg.claimKey,
              exposure: tracker.getExposure(readerId, seg.revisionId),
            },
          ],
          fetches: observedDetailFetches,
          deliveryId: delivered.deliveryId,
          packetId: delivered.packetId,
          sent: readerView.sent,
          renderedBytes: readerView.renderedBytes,
          bodyDigest: readerView.bodyDigest,
          abstainedReason: null,
          requiresInspection: false,
          readerId,
        };
      }
    }

    return {
      answer: null,
      usedNotes: [],
      fetches: observedDetailFetches,
      deliveryId: delivered.deliveryId,
      packetId: delivered.packetId,
      sent: readerView.sent,
      renderedBytes: readerView.renderedBytes,
      bodyDigest: readerView.bodyDigest,
      abstainedReason: staleOrBlockedReason,
      requiresInspection: staleOrBlockedReason !== null,
      readerId,
    };
  } finally {
    handle.close();
  }
}
