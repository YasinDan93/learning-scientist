import { existsSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { PortableAdapterConformance } from "../adapters/conformance.ts";
import { evaluateArtifactAttribution } from "../artifacts/attribution.ts";
import { ReaderTransferController } from "../evaluation/reader-transfer.ts";
import { LocalNoteManager } from "../management/local-manager.ts";
import { SqliteScientistRepository } from "../store/sqlite-repository.ts";
import { TeamGovernanceStore } from "../team/governance.ts";
import { BoundedVerifier } from "../verification/bounded-verifier.ts";
import { evaluateReassessment } from "../verification/reassessment.ts";
import { readCheckpoint } from "../session/phase1c-ledger.ts";
import { proposeEntry } from "../session/proposals.ts";
import { learningDir, managementPath, teamPath } from "../session/sidecar.ts";
import { CodexHostAdapter } from "./codex/codex-adapter.ts";
import {
  runArtifactLearningCapture,
  runKernelBackedHostTurn,
  runLearningCapture,
  runLearningSolve,
  runParkBlocker,
  runRecordExecution,
  runRecordRecurrence,
  runRecordVariant,
  runReopenArrival,
  runResolveDispute,
} from "./learning-session.ts";

/**
 * Offline Product CLI Test-Harness Entrypoint (`product/check.mjs` + `gate.mjs` + `phase0-acceptance.ts`).
 * NOT a production trusted boundary: Phase 1b privileged operations live exclusively behind
 * process-local Object-Capability handles (`host/trusted-intake.ts`, never imported here).
 * Bare CLI Phase 1b entry intake (`learning.propose_entry`) accepts proposals only.
 */
function dispatch(request) {
  if (!request || request.version !== 1 || typeof request.kind !== "string") {
    return null;
  }

  const input = request.input ?? {};
  const workspace =
    typeof input.workspace === "string" && input.workspace.trim().length > 0
      ? resolve(input.workspace)
      : null;

  switch (request.kind) {
    case "learning.capture": {
      if (!workspace) {
        return { accepted: false, reason: "workspace_required" };
      }
      return runLearningCapture({
        workspace,
        messages: input.messages ?? [],
        workspaceObservation: input.workspaceObservation,
        principal: input.principal,
      });
    }

    case "learning.solve": {
      if (!workspace) {
        return { answer: null, usedNotes: [], reason: "workspace_required" };
      }
      return runLearningSolve({
        workspace,
        question: input.question ?? "",
        readerId: input.readerId,
        turnId: input.turnId,
        deliveryId: input.deliveryId,
        budgetBytes: input.budgetBytes,
        workspaceObservation: input.workspaceObservation,
        principal: input.principal,
      });
    }

    case "learning.artifact_capture": {
      if (!workspace) {
        return { accepted: false, reason: "workspace_required" };
      }
      return runArtifactLearningCapture({
        workspace,
        eventId: input.eventId,
        task: input.task ?? "artifact-task",
        object: input.object,
        version: input.version,
        contentIdentity: input.contentIdentity,
        statement: input.statement,
        conditions: input.conditions,
        attribution: input.attribution,
        workspaceObservation: input.workspaceObservation,
        principal: input.principal,
      });
    }

    case "learning.record_variant": {
      if (!workspace) {
        return { exposure: "warning", chapterRevisionId: null, bookRef: null };
      }
      return runRecordVariant({
        workspace,
        readerId: input.readerId ?? "default-reader",
        noteId: input.noteId,
        eventId: input.eventId,
        lineage: input.lineage,
        role: input.role,
        assisted: input.assisted,
        firstAttemptPassed: input.firstAttemptPassed,
        changedCondition: input.changedCondition,
        variantPremise: input.variantPremise,
        variantMethod: input.variantMethod,
        variantOutcome: input.variantOutcome,
        evidence: input.evidence,
        grading: input.grading,
        bookId: input.bookId,
        tag: input.tag,
      });
    }

    case "learning.propose_entry": {
      if (!workspace) {
        return {
          accepted: false,
          revisionId: null,
          entryKind: null,
          validity: null,
          proofTier: null,
          reason: "workspace_required",
        };
      }
      return proposeEntry({
        ...input,
        workspace,
      });
    }

    case "learning.record_execution": {
      if (!workspace) {
        return { accepted: false, receiptId: null };
      }
      return runRecordExecution({
        workspace,
        eventId: input.eventId,
        command: input.command,
        exitCode: input.exitCode,
        outputExcerpt: input.outputExcerpt,
      });
    }

    case "learning.resolve_dispute": {
      if (!workspace) {
        return { resolved: false, revisionId: null };
      }
      return runResolveDispute({
        workspace,
        eventId: input.eventId,
        noteId: input.noteId,
        rate: input.rate,
        authority: input.authority,
      });
    }

    case "learning.record_recurrence": {
      if (!workspace) {
        return { exposure: "warning" };
      }
      return runRecordRecurrence({
        workspace,
        readerId: input.readerId ?? "default-reader",
        noteId: input.noteId,
        eventId: input.eventId,
        detail: input.detail,
      });
    }

    case "learning.park_blocker": {
      if (!workspace) {
        return { parked: false };
      }
      return runParkBlocker({
        workspace,
        blocker: input.blocker,
      });
    }

    case "learning.reopen_arrival": {
      if (!workspace) {
        return { kind: "abstain" };
      }
      return runReopenArrival({
        workspace,
        source: input.source,
      });
    }

    case "learning.checkpoint_status": {
      if (!workspace) {
        return { status: "none", checkpointRevision: 0, checkpoint: null };
      }
      return readCheckpoint({
        workspace,
        workspaceObservation: input.workspaceObservation,
        nowMs: typeof input.nowMs === "number" ? input.nowMs : undefined,
      });
    }

    case "host": {
      if (workspace) {
        return runKernelBackedHostTurn({
          workspace,
          latest: input.latest ?? "",
          tags: input.tags ?? [],
          turnId: input.turnId,
          deliveryId: input.deliveryId,
          budgetBytes: input.budgetBytes,
          principal: input.principal,
          workspaceObservation: input.workspaceObservation,
          nowMs: typeof input.nowMs === "number" ? input.nowMs : undefined,
        });
      }
      const adapter = new CodexHostAdapter({
        adapterId: "codex-product-cli",
        authenticatedPrincipal: "local-user",
        declaredCapability: input.mode ?? "compose",
        destination: "codex-host",
      });
      const res = adapter.composeInvocation({
        mode: input.mode ?? "compose",
        confirmed: input.confirmed ?? [],
        pending: input.pending ?? [],
        latest: input.latest ?? "",
        nativeHistory: input.nativeHistory ?? [],
        usage: input.usage,
      });
      return {
        mode: res.mode,
        sent: res.sent,
        resumePriorSession: res.resumePriorSession,
        usage: res.usage,
      };
    }

    case "artifacts": {
      const res = evaluateArtifactAttribution({
        task: input.task ?? "",
        changes: input.changes ?? [],
        receipts: input.receipts ?? [],
      });
      return {
        attributed: res.attributed,
        tested: res.tested,
        reviewed: res.reviewed,
      };
    }

    case "probe": {
      const verifier = new BoundedVerifier({ budget: input.budget ?? 0 });
      for (const job of input.submissions ?? []) {
        verifier.submit({
          question: input.question,
          revision: input.revision,
          job,
        });
      }
      let acceptedCurrentResult = null;
      if (input.callback) {
        const cb = verifier.receiveCallback({
          job: input.callback.job,
          question: input.callback.question,
          revision: input.callback.revision,
          result: input.callback.result,
          currentRevision: input.currentRevision,
        });
        acceptedCurrentResult = cb.acceptedCurrentResult;
      }
      return {
        started: verifier.getStartedJobs(),
        acceptedCurrentResult,
        remaining: verifier.getRemainingBudget(),
      };
    }

    case "reassess": {
      const res = evaluateReassessment({
        original: input.original,
        newConditions: input.newConditions,
        newJudgment: input.newJudgment,
        presentationRequest: input.presentationRequest,
        acceptanceCriteria: input.acceptanceCriteria ?? [],
      });
      return {
        historical: res.historical,
        current: res.current,
        presentation: res.presentation,
        acceptanceCriteria: res.acceptanceCriteria,
      };
    }

    case "reader": {
      const controller = new ReaderTransferController({
        calibrated: input.calibrated ?? [],
        probeBudget: input.probeBudget ?? 0,
      });
      const res = controller.runVisits({
        revision: input.revision,
        visits: input.visits ?? [],
      });
      return {
        decisionViews: res.decisionViews,
        probesStarted: res.probesStarted,
      };
    }

    case "manage": {
      let reservedRevisionIds;
      if (workspace) {
        const dbPath = join(learningDir(workspace), "notebook.sqlite");
        if (existsSync(dbPath)) {
          const repo = new SqliteScientistRepository({ dbPath });
          try {
            reservedRevisionIds = repo.listAllRevisionIds();
          } finally {
            repo.close();
          }
        }
      }
      const manager = workspace
        ? LocalNoteManager.openDurable(
            managementPath(workspace),
            input.state ?? [],
            { reservedRevisionIds },
          )
        : new LocalNoteManager(input.state ?? []);
      const results = [];
      for (const action of input.actions ?? []) {
        results.push(manager.apply(action));
      }
      const snap = manager.snapshot();
      return workspace
        ? {
            history: snap.history,
            active: snap.active,
            pinned: snap.pinned,
            paused: snap.paused,
            ordinaryCaptures: snap.ordinaryCaptures,
            results,
          }
        : {
            history: snap.history,
            active: snap.active,
            pinned: snap.pinned,
            ordinaryCaptures: snap.ordinaryCaptures,
          };
    }

    case "team": {
      const store = workspace
        ? TeamGovernanceStore.openDurable(
            teamPath(workspace),
            input.principals ?? [],
          )
        : new TeamGovernanceStore({ principals: input.principals ?? [] });
      const hasTrustedRegistry = store.hasRegisteredPrincipals();
      const teammateViews = [];
      const outcomes = [];
      for (const action of input.actions ?? []) {
        if (action === "nominate") {
          outcomes.push(
            store.nominate({
              revisionId: input.revision,
              authorId: input.actorId ?? "member-a",
              projectNamespace: input.projectNamespace ?? "proj-shared",
              statement: input.statement,
              conditions: input.conditions,
              sharingRights: input.sharingRights,
            }),
          );
        } else if (action === "approve") {
          outcomes.push(
            store.approve({
              revisionId: input.revision,
              reviewerId: input.reviewerId ?? input.actorId ?? "maintainer-1",
              isMaintainer: hasTrustedRegistry ? undefined : (input.isMaintainer ?? true),
            }),
          );
        } else if (action === "withdraw") {
          outcomes.push(
            store.withdraw({
              revisionId: input.revision,
              actorId: input.actorId ?? "maintainer-1",
              isMaintainer: hasTrustedRegistry ? undefined : (input.isMaintainer ?? true),
            }),
          );
        } else if (action === "read_as_teammate") {
          teammateViews.push(
            store.readAsTeammate({
              revisionId: input.revision,
              readerId: input.readerId,
              isTeamMember: hasTrustedRegistry ? undefined : (input.isTeamMember ?? true),
              projectNamespace: input.projectNamespace,
              taskId: input.taskId,
            }),
          );
        }
      }
      return workspace
        ? { teammateViews, outcomes, cacheGeneration: store.getCacheGeneration() }
        : { teammateViews };
    }

    case "adapter": {
      const conformance = new PortableAdapterConformance({
        schemaVersion: 1,
        adapterId: "portable-adapter-cli",
        declared: input.declared ?? [],
        usage: input.usage,
      });
      return conformance.evaluateCapabilities(input.requests ?? []);
    }

    default:
      return null;
  }
}

const raw = readFileSync(0, "utf8");
const request = JSON.parse(raw);
const observation = dispatch(request);
process.stdout.write(JSON.stringify({ version: request.version, observation }));
