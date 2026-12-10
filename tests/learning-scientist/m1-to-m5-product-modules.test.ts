import { afterEach, describe, expect, test } from "bun:test";
import { PortableAdapterConformance } from "../../src/learning-scientist/adapters/conformance.ts";
import {
  computeCoChangeAssociations,
  evaluateArtifactAttribution,
} from "../../src/learning-scientist/artifacts/attribution.ts";
import { ReaderTransferController } from "../../src/learning-scientist/evaluation/reader-transfer.ts";
import { CodexHostAdapter } from "../../src/learning-scientist/host/codex/codex-adapter.ts";
import { LocalNoteManager } from "../../src/learning-scientist/management/local-manager.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
} from "../../src/learning-scientist/store/types.ts";
import { TeamGovernanceStore } from "../../src/learning-scientist/team/governance.ts";
import {
  BoundedVerifier,
  classifyInvestigationQuestion,
} from "../../src/learning-scientist/verification/bounded-verifier.ts";
import { evaluateReassessment } from "../../src/learning-scientist/verification/reassessment.ts";
import {
  createTempSqliteFixture,
  initGitStream,
  makeGrant,
  makeLifecycle,
  makeRevision,
  type TempSqliteFixture,
} from "./helpers.ts";

describe("M1 (1B-2/1C) & M3–M5 (3A/3B/4A/4B/5A/5B) local product modules & end-to-end replay", () => {
  const fixtures: TempSqliteFixture[] = [];

  afterEach(() => {
    while (fixtures.length > 0) fixtures.pop()!.cleanup();
  });

  test("1B-2 & 1D end-to-end durable replay: observation -> settlement -> next-turn composed packet & delivery receipt, plus fail-closed Codex hook normalization", () => {
    let clock = 200_000;
    const fx = createTempSqliteFixture({ now: () => (clock += 10) });
    fixtures.push(fx);

    const grant = makeGrant({
      grantId: "grant-codex-1b2",
      destination: "codex-host",
      updatedAt: clock,
    });
    const coords = initGitStream(fx.kernel, grant, fx.repo, "wt-1b2", "refs/heads/main", "c-1b2-1", clock);

    const codex = new CodexHostAdapter(
      {
        adapterId: "codex-cli-offline",
        authenticatedPrincipal: grant.principal,
        declaredCapability: "compose",
        destination: "codex-host",
        modelId: "codex-6.2-sol",
        cliVersion: "0.171.0-alpha.13.2",
        now: () => (clock += 10),
      },
      fx.kernel,
    );

    // 1) Observe + settle an authorized project decision.
    const ing = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-obs-1b2",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "Mass readings are always recorded in grams.",
    });
    expect(ing.status).toBe("accepted");
    if (ing.status !== "accepted") throw new Error("unexpected");

    const rev = makeRevision({
      revisionId: "rev-mass-grams",
      claimKey: "mass-unit",
      label: "Mass in grams",
      summary: "mass is measured in grams",
      conditions: "All laboratory measurements in this project.",
      detail: "Confirmed by primary lab protocol.",
      tags: ["lab"],
      grantId: grant.grantId,
      createdAt: (clock += 10),
    });
    const settled = fx.kernel.settle({
      schemaVersion: PROTOCOL_SCHEMA_VERSION,
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      expectedGrantGeneration: grant.generation,
      expectedSnapshotRevision: 0,
      commitId: "commit-mass-1",
      writerId: "reducer-1b2",
      payloadDigest: syncCanonicalSha256({ rev }),
      dispositions: [
        { eventId: ing.event.eventId, sequence: ing.event.sequence, kind: "published_revision", publishedRevisionId: rev.revisionId },
      ],
      eventPayloadDigests: { [ing.event.eventId]: ing.event.payloadDigest },
      newRevisions: [rev],
      newLifecycles: [makeLifecycle({ revisionId: rev.revisionId, exposure: "summary" })],
      newEvidenceEdges: [],
      nowMs: clock,
    });
    expect(settled.status).toBe("published");

    // 2) Add a live pending correction before next turn.
    const pendingCorr = fx.kernel.ingest({
      coords,
      principal: grant.principal,
      grantId: grant.grantId,
      eventId: "evt-pending-tray",
      intent: "observe",
      authority: "authorized_user",
      sourceKind: "chat",
      text: "use tray B",
    });
    expect(pendingCorr.status).toBe("accepted");

    // 3) Next-turn fresh composed packet through CodexHostAdapter -> excludes native history, keeps usage="unknown", records durable delivery receipt!
    const turn = codex.compileBackedTurn({
      coords,
      grantId: grant.grantId,
      turnId: "turn-1b2-2",
      deliveryId: "dlv-1b2-next",
      latest: "Repeat the measurement.",
      tags: ["lab"],
      budgetBytes: 8_000,
    });
    expect(turn.status).toBe("ready");
    if (turn.status !== "ready") throw new Error("unexpected");
    expect(turn.observation.mode).toBe("compose");
    expect(turn.observation.resumePriorSession).toBe(false);
    expect(turn.observation.usage).toBe("unknown");
    expect(turn.observation.sent.some((s) => s.includes("mass is measured in grams"))).toBe(true);
    expect(turn.observation.sent).toContain("use tray B");
    expect(turn.observation.sent).toContain("Repeat the measurement.");
    expect(fx.repo.listDeliveryReceipts(coords).map((r) => r.deliveryId)).toEqual(["dlv-1b2-next"]);

    // 4) Scientist action loop verifies prediction stated BEFORE observation!
    const loop = codex.runScientistActionLoop({
      turnId: "turn-1b2-2",
      actions: [
        { kind: "hypothesis", statement: "Bias follows Probe A." },
        { kind: "prediction", statement: "Swapping probes moves higher reading to right." },
        { kind: "observation", statement: "Higher reading moved to right." },
        { kind: "answer", statement: "Probe A carries +0.4g offset." },
      ],
    });
    expect(loop.predictionStatedBeforeObservation).toBe(true);
    expect(loop.usage).toBe("unknown");

    // 5) Reuses frozen Codex UserPromptSubmit normalizer fail-closed!
    const hookUnsupported = codex.normalizeHookPrompt("{}", {
      status: "unsupported",
      version: "0.0.1",
      matrixRevision: "m1-offline",
    });
    expect(hookUnsupported.ok).toBe(false);
  });

  test("1C & M4 H04 co-change: attributes exact-version edits/tests/reviews, flags stale tests, preserves reverted failures, isolates final-only & revoked co-change", () => {
    const res = evaluateArtifactAttribution({
      task: "calibrate",
      supportedFormats: ["ts", "txt", "csv"],
      changes: [
        { object: "existing.csv", version: "8", existingBeforeTask: true, format: "csv" },
        { object: "calibrate.ts", version: "3", format: "ts" },
        { object: "report.txt", version: "2", format: "txt" },
        { object: "slides.pptx", version: "1", format: "pptx" },
      ],
      receipts: [
        { task: "calibrate", object: "calibrate.ts", version: "3", kind: "edit" },
        { task: "calibrate", object: "calibrate.ts", version: "2", kind: "test_passed" },
        { task: "calibrate", object: "report.txt", version: "2", kind: "edit" },
        { task: "calibrate", object: "report.txt", version: "2", kind: "review_accepted" },
        { task: "calibrate", object: "failed-exp.ts", version: "1", kind: "test_failed", detail: "OOM on signed input" },
        { task: "calibrate", object: "failed-exp.ts", version: "1", kind: "revert" },
      ],
    });
    expect(res.attributed).toEqual(["calibrate.ts", "report.txt"]);
    expect(res.tested).toEqual([]);
    expect(res.reviewed).toEqual(["report.txt"]);
    expect(res.staleTests).toEqual([
      { object: "calibrate.ts", testedVersion: "2", currentVersion: "3" },
    ]);
    expect(res.evidencedFailures).toHaveLength(1);
    expect(res.evidencedFailures[0]?.object).toBe("failed-exp.ts");
    expect(res.unsupportedFormatGaps).toEqual([{ object: "slides.pptx", format: "pptx" }]);

    // H04 co-change extension: accepted vs rework separate; unaffiliated adds 0; revoked leaks nothing!
    const coChanges = computeCoChangeAssociations("A.ts", [
      { receiptId: "r1", files: ["A.ts", "B.ts"], outcome: "accepted", grantActive: true },
      { receiptId: "r2", files: ["A.ts", "B.ts"], outcome: "accepted", grantActive: true },
      { receiptId: "r3", files: ["A.ts", "C.ts"], outcome: "rework", grantActive: true },
      { receiptId: "r4", files: ["A.ts", "C.ts"], outcome: "unaffiliated", grantActive: true },
      { receiptId: "r5", files: ["A.ts", "SECRET.ts"], outcome: "accepted", grantActive: false },
    ]);
    expect(coChanges).toEqual([
      { file: "B.ts", acceptedCount: 2, reworkCount: 0 },
      { file: "C.ts", acceptedCount: 0, reworkCount: 1 },
    ]);
  });

  test("3A & 3B (V01–V03/A07): bounded verifier deduplication, cancellation, stale/revoked rejection, value tradeoff classification & invariant acceptance criteria", () => {
    const v = new BoundedVerifier({ budget: 1 });
    expect(v.submit({ question: "q1", revision: "r1", job: "j1" })).toEqual({ status: "started", remaining: 0 });
    expect(v.submit({ question: "q1", revision: "r1", job: "j1" })).toEqual({ status: "deduplicated", remaining: 0 });
    expect(v.submit({ question: "q1", revision: "r1", job: "j2" })).toEqual({ status: "budget_exhausted", remaining: 0 });
    expect(
      v.receiveCallback({ job: "j1", question: "q1", revision: "r1", result: "witnessed", currentRevision: "r2" }),
    ).toEqual({ status: "stale", acceptedCurrentResult: null });

    const vCancel = new BoundedVerifier({ budget: 1 });
    vCancel.submit({ question: "q2", revision: "r1", job: "j-cancel" });
    expect(vCancel.cancel({ question: "q2", revision: "r1", job: "j-cancel" })).toBe(true);
    expect(
      vCancel.receiveCallback({ job: "j-cancel", question: "q2", revision: "r1", result: "witnessed", currentRevision: "r1" }),
    ).toEqual({ status: "cancelled", acceptedCurrentResult: null });

    expect(
      classifyInvestigationQuestion({ kind: "value_tradeoff", question: "Speed or maintainability?" }).classification,
    ).toBe("user_value_tradeoff");
    expect(
      classifyInvestigationQuestion({ kind: "counterexample_search", question: "Find failing case", searchedRange: "n<=100", counterexamplesFound: 0 }).universalProofClaimed,
    ).toBe(false);

    const reassessed = evaluateReassessment({
      original: { revision: "r1", chosen: "cache", reason: "offline deployment" },
      newConditions: "service now reachable",
      newJudgment: "reconsider direct lookup",
      presentationRequest: "brief",
      acceptanceCriteria: ["requires a measured result"],
    });
    expect(reassessed.historical.reason).toBe("offline deployment");
    expect(reassessed.presentation).toBe("brief");
    expect(reassessed.acceptanceCriteria).toEqual(["requires a measured result"]);
  });

  test("4A, 4B, 5A & 5B: A->B->A calibration transfer, local pause/pin/revert, team nomination/approval/withdrawal/export, and portable adapter conformance", () => {
    // 4A
    const transfer = new ReaderTransferController({
      calibrated: [{ reader: "A", revision: "r4" }],
      probeBudget: 0,
    });
    const sim = transfer.runVisits({
      revision: "r4",
      visits: [
        { reader: "B", action: "browse" },
        { reader: "B", action: "decide" },
        { reader: "A", action: "decide" },
      ],
    });
    expect(sim).toEqual({
      decisionViews: ["worked_warning", "short_note"],
      probesStarted: 0,
      bulkScansTriggered: 0,
      noteMutationsTriggered: 0,
    });
    // Invalidating A forces worked_warning on next A decision!
    transfer.invalidateCalibration({ reader: "A", revision: "r4" });
    expect(transfer.handleVisit({ reader: "A", action: "decide" }, "r4").decisionView).toBe("worked_warning");

    // 4B
    const mgr = new LocalNoteManager([
      { id: "r1", value: "trial" },
      { id: "r2", value: "approved" },
    ]);
    mgr.apply({ kind: "pin" });
    mgr.apply({ kind: "pause" });
    mgr.apply({ kind: "observe", value: "noise" });
    mgr.apply({ kind: "resume" });
    mgr.apply({ kind: "revert", target: "r1", newRevision: "r3" });
    expect(mgr.snapshot()).toEqual({
      history: ["r1", "r2", "r3"],
      active: { id: "r3", value: "trial" },
      pinned: true,
      paused: false,
      ordinaryCaptures: 0,
    });

    // 5A
    const team = new TeamGovernanceStore();
    team.nominate({ revisionId: "shared-r1", authorId: "eng-1", projectNamespace: "proj-P" });
    expect(team.readAsTeammate({ revisionId: "shared-r1", isTeamMember: true })).toBeNull();
    expect(team.approve({ revisionId: "shared-r1", reviewerId: "non-maint", isMaintainer: false }).ok).toBe(false);
    expect(team.approve({ revisionId: "shared-r1", reviewerId: "maint-1", isMaintainer: true }).ok).toBe(true);
    expect(team.readAsTeammate({ revisionId: "shared-r1", isTeamMember: true })).toBe("shared-r1");
    // Export without sharing right denied even when redacted (A04)!
    expect(team.exportToPersonal({ revisionId: "shared-r1", hasExportRight: false, redacted: true }).allowed).toBe(false);
    expect(team.withdraw({ revisionId: "shared-r1", actorId: "maint-1", isMaintainer: true }).ok).toBe(true);
    expect(team.readAsTeammate({ revisionId: "shared-r1", isTeamMember: true })).toBeNull();

    // 5B
    const adapter = new PortableAdapterConformance({
      schemaVersion: 1,
      adapterId: "third-party-1",
      declared: ["inspect", "supplement", "app_object_read", "workflow_event_ingest"],
    });
    expect(adapter.evaluateCapabilities(["inspect", "compose", "supplement"])).toEqual({
      results: ["supported", "unsupported", "supported"],
      usage: "unknown",
    });
    expect(
      adapter.validateAppObjectReference({ appId: "notes-app", objectId: "doc-1", objectRevision: "", grantActive: true }).ok,
    ).toBe(false);
    expect(
      adapter.validateAppObjectReference({ appId: "notes-app", objectId: "doc-1", objectRevision: "rev-9", grantActive: true }).ok,
    ).toBe(true);
    expect(
      adapter.validateOptionalWorkflowEvent({
        workflowId: "wf-1",
        eventId: "e-1",
        atTaskBoundary: true,
        grantActive: true,
        resumesRetiredPipeline: true,
      }).ok,
    ).toBe(false);
  });
});
