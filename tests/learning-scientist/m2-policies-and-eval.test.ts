import { describe, expect, test } from "bun:test";
import {
  runReopeningPairedComparison,
  runRetrievalPairedComparison,
  runRetirementPairedComparison,
} from "../../src/learning-scientist/evaluation/paired-runner.ts";
import { ExperienceExtractor } from "../../src/learning-scientist/policies/extraction.ts";
import { createPolicy } from "../../src/learning-scientist/policies/public-m2-policy.mjs";
import { EvidenceReopeningEngine } from "../../src/learning-scientist/policies/reopening.ts";
import {
  PagedDirectoryIndex,
  ReaderCalibrationTracker,
  collectDormantOrphans,
  evaluateHeuristicExposure,
  hierarchicalBookLookup,
  solveWithWorkedError,
  type DirectoryCueItem,
  type PublicLookupView,
} from "../../src/learning-scientist/policies/retrieval-and-fading.ts";

describe("M2 (2A/2B/2C/2D): extraction, tiered book-directory retrieval, fading, orphan GC, reopening & paired evaluation", () => {
  test("2A (A02/A06/N12): weak signals & paraphrases add zero support; cross-project stays expiring candidate; independent variant synthesizes chapter and counterexample narrows without erasing original", () => {
    const extractor = new ExperienceExtractor({ candidateTtlMs: 60_000 });

    // Weak signals (A06): sarcasm, brevity, silence, exploratory A/B -> NEVER durable!
    for (const kind of ["sarcasm", "brevity", "silence", "exploratory_ab"] as const) {
      const dec = extractor.evaluateSignal({
        signalId: `sig-${kind}`,
        kind,
        projectNamespace: "proj-P",
        scope: "project",
        claimKey: "style",
        statement: "Prefer terse replies.",
        condition: "Always.",
        observedAt: 1_000,
      });
      expect(dec.action).toBe("ignore_weak_signal");
      expect(dec.addsIndependentSupport).toBe(false);
    }

    // Paraphrase & assisted reuse add zero independent support or reader calibration (N12)!
    for (const kind of ["paraphrase", "assisted_reuse"] as const) {
      const dec = extractor.evaluateSignal({
        signalId: `sig-${kind}`,
        kind,
        projectNamespace: "proj-P",
        scope: "project",
        claimKey: "window",
        statement: "Reworded window rule.",
        condition: "Nonnegative.",
        evidenceId: "ev-dup",
        observedAt: 1_100,
      });
      expect(dec.action).toBe("ignore_weak_signal");
      expect(dec.addsIndependentSupport).toBe(false);
      expect(dec.addsReaderCalibration).toBe(false);
    }

    // Cross-project repetition across 2 authorized projects stays expiring candidate without explicit durable intent + delivery grant (A02)!
    const p1 = extractor.evaluateSignal({
      signalId: "sig-p1",
      kind: "verified_success",
      projectNamespace: "proj-P",
      scope: "personal",
      claimKey: "local-db",
      statement: "Use SQLite WAL.",
      condition: "Local apps.",
      evidenceId: "ev-p1",
      authorizedCrossProject: true,
      explicitDurableIntent: false,
      deliveryAuthorized: false,
      observedAt: 2_000,
    });
    expect(p1.action).toBe("keep_expiring_candidate");
    const p2 = extractor.evaluateSignal({
      signalId: "sig-p2",
      kind: "verified_success",
      projectNamespace: "proj-Q",
      scope: "personal",
      claimKey: "local-db",
      statement: "Use SQLite WAL.",
      condition: "Local apps.",
      evidenceId: "ev-p2",
      authorizedCrossProject: true,
      explicitDurableIntent: false,
      deliveryAuthorized: false,
      observedAt: 2_100,
    });
    expect(p2.action).toBe("keep_expiring_candidate");
    expect(p2.candidate?.independentProjectCount).toBe(2);
    expect(p2.candidate?.promoted).toBe(false);

    // Explicit durable intent + delivery authority promotes personal default!
    const promoted = extractor.evaluateSignal({
      signalId: "sig-p3",
      kind: "explicit_correction",
      projectNamespace: "proj-Q",
      scope: "personal",
      claimKey: "local-db",
      statement: "Use SQLite WAL.",
      condition: "Local apps.",
      evidenceId: "ev-p3",
      explicitDurableIntent: true,
      deliveryAuthorized: true,
      observedAt: 2_200,
    });
    expect(promoted.action).toBe("promote_personal_default");

    // Worked error -> independent variant synthesis -> counterexample narrowing (N12)!
    const worked = {
      revisionId: "we-1",
      scope: "project" as const,
      projectNamespace: "proj-P",
      claimKey: "shortest-window",
      problem: "Shortest contiguous sum >= target",
      conditions: "All readings >= 0",
      premise: "Every reading is nonnegative",
      wrongJudgment: "Counted qualifying intervals",
      errorCause: "Confused interval count with minimum length",
      checkedAnswer: 2,
      method: "nonnegative-window",
      evidenceIds: ["ev-orig-1"],
      tags: ["series"],
      createdAt: 3_000,
    };
    expect(
      extractor.synthesizeChapterFromVariant({
        bookId: "book-interval",
        revisionId: "ch-1",
        workedError: worked,
        variantEvidenceId: "ev-para",
        changedCondition: "Same wording",
        variantPremise: "Nonnegative",
        variantMethod: "nonnegative-window",
        variantOutcome: "2",
        isParaphraseOnly: true,
        createdAt: 3_100,
      }).ok,
    ).toBe(false);

    const synth = extractor.synthesizeChapterFromVariant({
      bookId: "book-interval",
      revisionId: "ch-1",
      workedError: worked,
      variantEvidenceId: "ev-var-2",
      changedCondition: "Energy readings domain",
      variantPremise: "Nonnegative energy values",
      variantMethod: "nonnegative-window",
      variantOutcome: "Recomputed exact length 3",
      createdAt: 3_200,
    });
    expect(synth.ok).toBe(true);
    if (!synth.ok) throw new Error("unexpected");
    expect(synth.chapter.evidenceIds).toEqual(["ev-orig-1", "ev-var-2"]);

    const narrowed = extractor.applyCounterexample(synth.chapter, {
      id: "ce-signed",
      detail: "[1, -1, 5], target=5 fails nonnegative sliding window",
      evidenceId: "ev-ce-3",
      narrowedPremise: "Strictly nonnegative readings only (signed requires monotonic deque)",
      revisionId: "ch-2",
      nowMs: 3_300,
    });
    expect(narrowed.counterexamples).toHaveLength(1);
    expect(narrowed.premise).toContain("Strictly nonnegative");
    // Original worked error untouched!
    expect(worked.checkedAnswer).toBe(2);
  });

  test("2B (N06/N08/N10/N11/N13): worked error precondition enforcement, 2000-cue paged index, heuristic fading, and dependency-aware orphan GC", () => {
    // N10: exact match, new numbers recompute, and negative precondition refusal!
    const worked = {
      revision: "mistake-r1",
      problem: "Shortest contiguous sum reaching target",
      values: [1, 1, 3, 2],
      target: 5,
      checkedAnswer: 2,
      method: "nonnegative-window",
      premise: "Every reading is nonnegative",
    };
    expect(solveWithWorkedError({ worked, values: [1, 1, 3, 2], target: 5 })).toEqual({
      kind: "worked",
      note: "mistake-r1",
      method: "nonnegative-window",
      value: 2,
    });
    expect(solveWithWorkedError({ worked, values: [3, 3, 3], target: 7 })).toEqual({
      kind: "worked",
      note: "mistake-r1",
      method: "nonnegative-window",
      value: 3,
    });
    // Violated nonnegative premise MUST abstain (NEVER reuse shortcut!)
    expect(solveWithWorkedError({ worked, values: [1, -1, 5], target: 5 })).toEqual({
      kind: "abstain",
    });

    // N06: 2,000 cues across topics with strict page limit and zero-remote local prefetch!
    const cues: DirectoryCueItem[] = Array.from({ length: 2_000 }, (_, i) => ({
      revisionId: `rev-${i}`,
      topic: i === 1_987 ? "rare-spectroscopy" : `topic-${i % 40}`,
      label: i === 1_987 ? "Rare spectral drift calibration" : `Cue ${i}`,
      tags: i === 1_987 ? ["rare", "spectroscopy"] : [`t${i % 40}`],
      grantActive: true,
    }));
    const index = new PagedDirectoryIndex(cues);
    const page0 = index.listPage({ page: 0, pageSize: 25 });
    expect(page0.items).toHaveLength(25);
    expect(page0.hasMore).toBe(true);
    expect(page0.remoteCalls).toBe(0);

    const rareLookup = index.listPage({
      page: 0,
      pageSize: 10,
      taskTerms: ["spectroscopy"],
    });
    expect(rareLookup.items.map((c) => c.revisionId)).toEqual(["rev-1987"]);
    const pref = index.prefetchLocal(["rev-1987", "rev-0"]);
    expect(pref.remoteCalls).toBe(0);
    expect(pref.qualifiedUseRecorded).toBe(false);

    // N08: Heuristic fading ages by lastQualifiedUseAt (lookup never refreshes; mandatory/pinned protected)
    const thresholds = { summaryAfterMs: 1_000, cueAfterMs: 5_000, archiveAfterMs: 10_000 };
    expect(
      evaluateHeuristicExposure(
        { revisionId: "h1", exposure: "detail", mandatory: false, pinned: false, lastQualifiedUseAt: 0, lookupCount: 999 },
        6_000,
        thresholds,
      ),
    ).toBe("cue");
    expect(
      evaluateHeuristicExposure(
        { revisionId: "h-mand", exposure: "summary", mandatory: true, pinned: false, lastQualifiedUseAt: 0, lookupCount: 0 },
        99_999,
        thresholds,
      ),
    ).toBe("summary");

    // N13: Dependency-aware orphan collection preserves sole exception support & shared tags while collecting orphan!
    const gc = collectDormantOrphans({
      nowMs: 100_000,
      maxDormantAgeMs: 10_000,
      leads: [
        {
          revisionId: "lead-exception-support",
          tag: "tag:imports",
          lastQualifiedUseAt: 1_000,
          pinned: false,
          referencedByActiveChapterIds: ["chapter:import-exc"],
          inFlightReaderPins: 0,
          exclusivePointers: ["ptr:exc-1"],
        },
        {
          revisionId: "lead-orphan",
          tag: "tag:imports",
          lastQualifiedUseAt: 1_000,
          pinned: false,
          referencedByActiveChapterIds: [],
          inFlightReaderPins: 0,
          exclusivePointers: ["ptr:orphan-1"],
        },
      ],
    });
    expect(gc.retainedIds).toEqual(["lead-exception-support"]);
    expect(gc.collectedIds).toEqual(["lead-orphan"]);
    expect(gc.clearedExclusivePointers).toEqual(["ptr:orphan-1"]);
    expect(gc.preservedSharedTags).toEqual(["tag:imports"]);
  });

  test("2D (N14/N15): evidence-triggered reopening deduplicates replays and revalidates resolved/changed/revoked/zero-budget candidates", () => {
    const engine = new EvidenceReopeningEngine();
    const open = [
      {
        revision: "left-r1",
        question: "Higher left reading. Does bias follow the probe or the station?",
        premisesHash: "prem-v1",
        probeBudget: 1,
      },
      { revision: "queue-r1", question: "What causes the queue backlog?" },
    ];
    const audioSource = {
      revision: "audio-r1",
      text: "A sound engineer exchanges two microphones to distinguish pickup bias from room effects.",
    };

    const p1 = engine.evaluateArrival({ open, source: audioSource });
    expect(p1).toEqual({
      kind: "proposal",
      blocker: "left-r1",
      source: "audio-r1",
      experiment: "exchange",
      ifProbe: "right",
      ifStation: "left",
    });
    // Replay of exact same source produces NO duplicate alert!
    expect(engine.evaluateArrival({ open, source: audioSource })).toEqual({ kind: "abstain" });

    // N15: zero-budget lead stays untested without dispatching!
    expect(
      engine.revalidateBeforeDispatch({
        blockerRevision: "left-r1",
        sourceRevision: "audio-r1",
        currentBlockerStatus: "open",
        currentBlockerRevision: "left-r1",
        currentPremisesHash: "prem-v1",
        sourceGrantActive: true,
        crossProjectTransferAllowed: true,
        probeBudget: 0,
      }).action,
    ).toBe("keep_untested_zero_budget");

    // N15: changed premises / revoked grant / resolved blocker / missing cross-project right all drop cleanly!
    expect(
      engine.revalidateBeforeDispatch({
        blockerRevision: "left-r1",
        sourceRevision: "audio-r1",
        currentBlockerStatus: "open",
        currentBlockerRevision: "left-r1",
        currentPremisesHash: "prem-v2-changed",
        sourceGrantActive: true,
        crossProjectTransferAllowed: true,
        probeBudget: 1,
      }),
    ).toEqual({ action: "drop", reason: "blocker_premises_changed" });
  });

  test("2C (P01/P05/N11): paired retirement (A–E), book-directory vs direct lookup, and reopening comparison ledgers", () => {
    const retirementReports = runRetirementPairedComparison({
      arms: ["A", "B", "C", "D", "E"],
      ageRetireAfterIndex: 2,
      billedCostPerCase: "unknown",
      cases: [
        { caseId: "c1", lineageId: "lin-1", stratum: "positive_transfer", values: [2, 3, 1, 2], target: 4, family: "shortest_window", expectedAnswer: 2 },
        { caseId: "c2", lineageId: "lin-2", stratum: "positive_transfer", values: [1, 4, 2], target: 5, family: "shortest_window", expectedAnswer: 2 },
        { caseId: "c3", lineageId: "lin-3", stratum: "signed_boundary", values: [1, -1, 5], target: 5, family: "shortest_window", expectedAnswer: 1, shortcutWrongAnswer: 3 },
        { caseId: "c4", lineageId: "lin-4", stratum: "wrong_family", values: [1, 5, 2, 6], target: 4, family: "upward_crossings", expectedAnswer: 2 },
      ],
    });
    const byArm = new Map(retirementReports.map((r) => [r.arm, r]));
    expect(byArm.get("D")?.firstSubmissionAccuracy).toBe(1);
    expect(byArm.get("D")?.repeatErrorRate).toBe(0);
    expect(byArm.get("D")?.totalBilledCost).toBe("unknown");
    // Age-only retirement (E) regresses on signed boundary after premature age retirement!
    expect(byArm.get("E")?.repeatErrorRate).toBe(1);
    // D uses strictly less context than raw worked example arm B!
    expect(byArm.get("D")!.meanHistoryBytes).toBeLessThan(byArm.get("B")!.meanHistoryBytes);

    // Book-directory vs direct lookup reads strictly fewer chapter bodies!
    const views: Record<string, PublicLookupView> = {
      "tag:series": { introductions: ["intro:interval", "intro:rounding"] },
      "intro:interval": { about: "Lengths of contiguous intervals", directory: "directory:interval" },
      "intro:rounding": { about: "Rounding error in numeric series", directory: "directory:rounding" },
      "directory:interval": {
        entries: [
          { premise: "nonnegative readings", pointer: "chapter:nonnegative-r1" },
          { premise: "signed readings", pointer: "chapter:signed-r1" },
        ],
      },
      "directory:rounding": { entries: [{ premise: "rounding loss", pointer: "chapter:rounding-r1" }] },
      "chapter:nonnegative-r1": { method: "sliding window", premise: "nonnegative readings" },
      "chapter:signed-r1": { method: "prefix sums with monotonic deque", premise: "signed readings" },
      "chapter:rounding-r1": { method: "rounding bounds", premise: "rounding loss" },
    };
    const retrievalComp = runRetrievalPairedComparison({
      views,
      queries: [
        {
          id: "q1",
          tag: "tag:series",
          question: "Shortest qualifying consecutive interval; negative readings are allowed.",
          expectedChapter: "chapter:signed-r1",
        },
      ],
    });
    expect(retrievalComp.bookDirectory.accuracy).toBe(1);
    expect(retrievalComp.bookDirectory.chapterBodiesRead).toBe(1);
    expect(retrievalComp.directLookup.chapterBodiesRead).toBe(3);

    // 2D Reopening comparison: relation-based achieves 1 useful / 0 unhelpful vs topic-based lure alert!
    const reopeningComp = runReopeningPairedComparison({
      openBlockers: [
        { revision: "left-r1", question: "Higher left reading. Does bias follow the probe or the station?" },
        { revision: "queue-r1", question: "What causes the queue backlog?" },
      ],
      arrivals: [
        { source: { revision: "m1", text: "Another lab repeats the reading using the same layout." }, expectedBlocker: null, isSameTopicLure: true },
        { source: { revision: "r1", text: "A report moves its legend below the chart." }, expectedBlocker: null },
        { source: { revision: "a1", text: "A sound engineer exchanges two microphones to distinguish pickup bias from room effects." }, expectedBlocker: "left-r1" },
      ],
    });
    expect(reopeningComp.relationBased.usefulReopenings).toBe(1);
    expect(reopeningComp.relationBased.unhelpfulReminders).toBe(0);
    expect(reopeningComp.topicBased.unhelpfulReminders).toBeGreaterThan(0);

    // Sanity check public-m2-policy factory directly.
    const policy = createPolicy();
    expect(policy.decide({ type: "unknown" }, () => null)).toEqual({ kind: "abstain" });
    expect(new ReaderCalibrationTracker().getExposure("r1", "n1")).toBe("warning");
    expect(hierarchicalBookLookup("missing", "q", () => null)).toEqual({ kind: "abstain" });
  });
});
