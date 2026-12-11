// Phase 2a self-written tests covering handoff gate #7 and edge-case invariants.
import { afterEach, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import {
  codexDeliveryId,
  codexTurnKey,
  createCodexHookRuntime,
} from "../../src/learning-scientist/host/codex/hook-runtime.ts";
import {
  openWorkspaceKernel,
  runKernelBackedHostTurn,
  runLearningCapture,
  runLearningSolve,
} from "../../src/learning-scientist/host/learning-session.ts";
import {
  createTrustedHostCapabilities,
  inspectEntryWithTrust,
} from "../../src/learning-scientist/host/trusted-intake.ts";
import {
  evaluateExecutionGate,
  inspectDecision,
  inspectExperience,
  readCheckpoint,
} from "../../src/learning-scientist/session/phase1c-ledger.ts";
import { m2SidecarPath } from "../../src/learning-scientist/session/sidecar.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";
import { removeDirWithRetry } from "./helpers.ts";

const ROOT = resolve(import.meta.dir, "../..");
const CLI = join(ROOT, "src/learning-scientist/host/product-cli.mjs");
const V = { matrixRevision: "p2a-int-matrix", status: "supported", version: "0.50.0" } as const;

const dirs: string[] = [];
function ws(tag: string): string {
  const d = mkdtempSync(join(tmpdir(), `p2a-int-${tag}-`));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) removeDirWithRetry(dirs.pop()!);
});

function cli(w: string, kind: string, input: Record<string, unknown>): any {
  const out = execFileSync(process.execPath, [CLI], {
    cwd: w,
    input: JSON.stringify({ version: 1, kind, input: { workspace: w, ...input } }),
    encoding: "utf8",
    timeout: 120_000,
  });
  return JSON.parse(out).observation;
}

function promptEvent(
  w: string,
  prompt: string,
  turn = "turn-1",
  session = "sess-1",
  cwd = w,
  extra: Record<string, unknown> = {},
): string {
  return JSON.stringify({
    hook_event_name: "UserPromptSubmit",
    session_id: session,
    turn_id: turn,
    cwd,
    prompt,
    ...extra,
  });
}

describe("Phase 2a self-written tests (handoff gate #7 & boundary hardening)", () => {
  test("Gate 7.1: split Phase 1c modules preserve full checkpoint, decision, and trial workflows end-to-end", () => {
    const w = ws("split-e2e");
    const caps = createTrustedHostCapabilities({ workspace: w, authenticatedPrincipal: "owner" });

    // 1. Checkpoint upsert -> observe -> clear -> fresh upsert
    const up = caps.userTurn.updateCheckpoint({
      eventId: "cp-e2e-1",
      action: "upsert",
      expectedCheckpointRevision: 0,
      mode: "authorized_scoped",
      activeScope: "Phase 2a split parity",
      gatedTargets: [
        { targetId: "M1", state: "paused" },
        { targetId: "P2A", state: "active" },
      ],
      waiting: { kind: "active_work", activeCount: 1, summary: "running" },
    });
    expect(up.accepted).toBe(true);
    expect(up.checkpointRevision).toBe(1);

    const obs = caps.toolExecution.observeCheckpointWaiting({
      eventId: "cp-e2e-obs",
      expectedCheckpointRevision: 1,
      waiting: { kind: "waiting_for_receipt", activeCount: 0, summary: "missing wake" },
    });
    expect(obs.accepted).toBe(true);
    expect(obs.downgradedToBlocked).toBe(true);
    expect(obs.checkpointRevision).toBe(2);

    const clr = caps.userTurn.updateCheckpoint({
      eventId: "cp-e2e-clr",
      action: "clear",
      expectedCheckpointRevision: 2,
      clearReason: "done",
    });
    expect(clr.accepted).toBe(true);
    expect(readCheckpoint({ workspace: w }).status).toBe("cleared");
    expect(evaluateExecutionGate({ workspace: w, targetId: "M1" })).toEqual({ allowed: true, reason: "cleared" });

    // 2. Decision point -> receipt refutation -> spawned worked_error proposal
    const rule = caps.userTurn.recordUserDecision({
      eventId: "rule-e2e",
      claimKey: "rule:e2e",
      summary: "Use fast path.",
      conditions: "Within project.",
      tags: ["fast"],
    });
    expect(rule.accepted).toBe(true);
    const dp = caps.userTurn.recordDecisionPoint({
      eventId: "dp-e2e",
      decisionRevisionId: rule.revisionId!,
      chosenOption: "fast",
      alternativesBrief: "slow",
      assumption: "latency < 5ms",
      evidenceBasis: "prior trace",
    });
    expect(dp.accepted).toBe(true);
    const rc = caps.toolExecution.mintExecutionReceipt({
      eventId: "rc-e2e",
      command: "measure fast",
      exitCode: 0,
      outputExcerpt: "latency=25 ms",
    });
    expect(rc.accepted).toBe(true);
    const linked = caps.toolExecution.linkDecisionOutcome({
      eventId: "lo-e2e",
      decisionId: dp.decisionId!,
      evidence: {
        kind: "quantitative_trials",
        trials: [
          {
            trialId: "T1",
            isPrimary: true,
            status: "measured",
            predicted: { value: 4, unit: "ms" },
            measured: { value: 25, unit: "ms", receiptId: rc.receiptId!, excerpt: "latency=25 ms" },
          },
        ],
      },
    });
    expect(linked.accepted).toBe(true);
    expect(linked.outcome).toBe("refuted");
    expect(linked.spawnedErrorRevisionId).toBeTruthy();
    expect(inspectDecision({ workspace: w, decisionId: dp.decisionId! }).spawnedErrorRevisionId).toBe(
      linked.spawnedErrorRevisionId,
    );

    // 3. Experience trial on spawned worked_error -> two independent successes -> summarizable
    const t1 = caps.toolExecution.openExperienceTrial({
      eventId: "tr-e2e-1",
      experienceRevisionId: linked.spawnedErrorRevisionId!,
      problemClassId: "latency-reg",
      problemInstanceId: "svc-a",
      prediction: "avoid fast path",
    });
    expect(t1.accepted).toBe(true);
    const f1 = caps.userTurn.recordTrialFeedback({
      eventId: "fb-e2e-1",
      trialId: t1.trialId!,
      result: "success",
      keyPoints: "svc-a stayed under SLA",
    });
    expect(f1.accepted).toBe(true);

    const t2 = caps.toolExecution.openExperienceTrial({
      eventId: "tr-e2e-2",
      experienceRevisionId: linked.spawnedErrorRevisionId!,
      problemClassId: "latency-reg",
      problemInstanceId: "svc-b",
      prediction: "avoid fast path",
    });
    expect(t2.accepted).toBe(true);
    const f2 = caps.userTurn.recordTrialFeedback({
      eventId: "fb-e2e-2",
      trialId: t2.trialId!,
      result: "success",
      keyPoints: "svc-b stayed under SLA",
    });
    expect(f2.accepted).toBe(true);
    const expView = inspectExperience({
      workspace: w,
      experienceRevisionId: linked.spawnedErrorRevisionId!,
      problemClassId: "latency-reg",
    });
    expect(expView.status).toBe("ok");
    expect(expView.state).toBe("summarizable");
  });

  test("Gate 7.2: blank reads (incl. empty sqlite without grant) never create files or grants; first trusted writer succeeds", () => {
    // Part A: completely empty workspace directory
    const wEmpty = ws("blank-all");
    expect(runLearningSolve({ workspace: wEmpty, question: "q?" }).abstainedReason).toBe("no_authorized_notebook");
    expect(runKernelBackedHostTurn({ workspace: wEmpty, latest: "hi", principal: "mallory" }).status).toBe("ready");
    expect(inspectEntryWithTrust({ workspace: wEmpty, revisionId: "rev-1", principal: "mallory" }).status).toBe(
      "unavailable",
    );
    expect(readCheckpoint({ workspace: wEmpty }).status).toBe("none");
    expect(evaluateExecutionGate({ workspace: wEmpty, targetId: "M1" })).toEqual({
      allowed: true,
      reason: "no_checkpoint",
    });
    expect(inspectDecision({ workspace: wEmpty, decisionId: "decision-1" }).status).toBe("unavailable");
    expect(inspectExperience({ workspace: wEmpty, experienceRevisionId: "rev-1", problemClassId: "c" }).status).toBe(
      "unavailable",
    );
    const rt = createCodexHookRuntime({ workspace: wEmpty, authenticatedPrincipal: "alice", versionAssessment: V });
    expect(rt.onUserPromptSubmit(promptEvent(wEmpty, "hello")).reason).toBe("no_authorized_notebook");
    expect(readdirSync(wEmpty)).toEqual([]);

    // First trusted writer provisions for "alice" cleanly
    const rule = rt.userTurn.recordUserDecision({
      eventId: "first-write",
      claimKey: "rule:first",
      summary: "Alice owns this workspace.",
      conditions: "Within project.",
    });
    expect(rule.accepted).toBe(true);

    // Part B: notebook.sqlite exists on disk, but has NO grant row -> still treated as blank, never writes a grant!
    const wDbNoGrant = ws("db-no-grant");
    const dbPath = join(wDbNoGrant, ".learning-scientist", "notebook.sqlite");
    const repo = new SqliteScientistRepository({ dbPath });
    repo.close();

    expect(runLearningSolve({ workspace: wDbNoGrant, question: "q?" }).abstainedReason).toBe("no_authorized_notebook");
    expect(runKernelBackedHostTurn({ workspace: wDbNoGrant, latest: "hi" }).deliveryId).toBe("");
    expect(inspectEntryWithTrust({ workspace: wDbNoGrant, revisionId: "rev-1" }).status).toBe("unavailable");

    const rtNoGrant = createCodexHookRuntime({
      workspace: wDbNoGrant,
      authenticatedPrincipal: "carol",
      versionAssessment: V,
    });
    expect(rtNoGrant.onUserPromptSubmit(promptEvent(wDbNoGrant, "hi")).reason).toBe("no_authorized_notebook");

    // Verify still no grant written; then carol provisions on first trusted write
    const rCarol = rtNoGrant.userTurn.recordUserDecision({
      eventId: "carol-write",
      claimKey: "rule:carol",
      summary: "Carol owns this workspace.",
      conditions: "Within project.",
    });
    expect(rCarol.accepted).toBe(true);
    const h = openWorkspaceKernel(wDbNoGrant, { requireExistingGrant: true });
    try {
      expect(h.grant.principal).toBe("carol");
    } finally {
      h.close();
    }
  });

  test("Gate 7.3: hook fails closed when notebook changes (rule added or erased) before replaying the same turn", () => {
    const w = ws("retry-drift");
    const rt = createCodexHookRuntime({ workspace: w, authenticatedPrincipal: "owner", versionAssessment: V });
    const r1 = rt.userTurn.recordUserDecision({
      eventId: "r-drift-1",
      claimKey: "rule:cache-a",
      summary: "Cache rule alpha.",
      conditions: "Within project.",
      tags: ["cache"],
    });
    expect(r1.accepted).toBe(true);

    const first = rt.onUserPromptSubmit(promptEvent(w, "cache keys?", "t-drift", "s-drift"));
    expect(first.reason).toBe("injected");
    expect(first.deliveryId).toBe(codexDeliveryId("s-drift", "t-drift"));
    expect(first.turnKey).toBe(codexTurnKey("s-drift", "t-drift"));

    // Mutate notebook by adding a second matching rule, then replay the exact same (session, turn)
    const r2 = rt.userTurn.recordUserDecision({
      eventId: "r-drift-2",
      claimKey: "rule:cache-b",
      summary: "Cache rule beta.",
      conditions: "Within project.",
      tags: ["cache"],
    });
    expect(r2.accepted).toBe(true);

    const replayAfterAdd = rt.onUserPromptSubmit(promptEvent(w, "cache keys?", "t-drift", "s-drift"));
    expect(replayAfterAdd.emission.exitCode).toBe(0);
    expect(replayAfterAdd.emission.stdout).toBe("");
    expect(replayAfterAdd.emission.diagnosticCode).toBe("internal_error");
    expect(replayAfterAdd.reason).toBe("turn_payload_conflict");
    expect(replayAfterAdd.deliveryId).toBeNull();

    // Fresh turn t-drift-2 succeeds with both rules, then erasing r1 causes replay of t-drift-2 to fail closed!
    const t2 = rt.onUserPromptSubmit(promptEvent(w, "cache keys?", "t-drift-2", "s-drift"));
    expect(t2.reason).toBe("injected");
    expect(t2.emission.stdout).toContain("Cache rule alpha.");
    expect(t2.emission.stdout).toContain("Cache rule beta.");

    const h = openWorkspaceKernel(w, { requireExistingGrant: true });
    try {
      expect(
        h.repo.eraseRevision({ revisionId: r1.revisionId!, projectNamespace: h.projectNamespace, erasureMarker: "e1", nowMs: Date.now() })
          .erased,
      ).toBe(true);
    } finally {
      h.close();
    }

    const replayAfterErase = rt.onUserPromptSubmit(promptEvent(w, "cache keys?", "t-drift-2", "s-drift"));
    expect(replayAfterErase.emission.stdout).toBe("");
    expect(replayAfterErase.emission.diagnosticCode).toBe("internal_error");
    expect(replayAfterErase.reason).toBe("turn_payload_conflict");
    expect(replayAfterErase.deliveryId).toBeNull();
  });

  test("Gate 7.4: tool execution idempotent retries (incl. trimmed command), conflict retries, host ID colon/control checks, and symlink cwd containment", () => {
    const w = ws("tool-and-symlink");
    const outside = ws("outside-target");
    const rt = createCodexHookRuntime({ workspace: w, authenticatedPrincipal: "owner", versionAssessment: V });

    // Tool event host ID rejection: colons, leading/trailing whitespace, control chars, >128 bytes
    const baseTool = {
      schemaVersion: 1 as const,
      sessionId: "s1",
      turnId: "t1",
      callId: "c1",
      command: "bun test",
      exitCode: 0,
      outputExcerpt: "pass 10",
    };
    expect(rt.onToolExecution({ ...baseTool, sessionId: "s:1" }).reason).toBe("invalid_tool_event");
    expect(rt.onToolExecution({ ...baseTool, turnId: "t:1" }).reason).toBe("invalid_tool_event");
    expect(rt.onToolExecution({ ...baseTool, callId: "c:1" }).reason).toBe("invalid_tool_event");
    expect(rt.onToolExecution({ ...baseTool, callId: " c1" }).reason).toBe("invalid_tool_event");
    expect(rt.onToolExecution({ ...baseTool, callId: "c1\n" }).reason).toBe("invalid_tool_event");
    expect(rt.onToolExecution({ ...baseTool, callId: "a".repeat(129) }).reason).toBe("invalid_tool_event");
    expect(rt.onToolExecution(null as unknown as typeof baseTool).reason).toBe("invalid_tool_event");

    // First mint succeeds
    const first = rt.onToolExecution(baseTool);
    expect(first.accepted).toBe(true);
    expect(first.receiptId).toBe("receipt-codex:s1:t1:c1");
    const sidecarAfterFirst = readFileSync(m2SidecarPath(w), "utf8");

    // Identical retry with padded command whitespace returns already_minted and leaves sidecar untouched
    expect(rt.onToolExecution({ ...baseTool, command: "  bun test  " })).toEqual({
      accepted: true,
      receiptId: first.receiptId,
      reason: "already_minted",
    });
    expect(readFileSync(m2SidecarPath(w), "utf8")).toBe(sidecarAfterFirst);

    // Conflicts on command, exitCode, or verbatim outputExcerpt (even trailing whitespace!)
    expect(rt.onToolExecution({ ...baseTool, command: "bun test --watch" })).toEqual({
      accepted: false,
      receiptId: null,
      reason: "receipt_event_conflict",
    });
    expect(rt.onToolExecution({ ...baseTool, exitCode: 1 })).toEqual({
      accepted: false,
      receiptId: null,
      reason: "receipt_event_conflict",
    });
    expect(rt.onToolExecution({ ...baseTool, outputExcerpt: "pass 10 " })).toEqual({
      accepted: false,
      receiptId: null,
      reason: "receipt_event_conflict",
    });
    expect(readFileSync(m2SidecarPath(w), "utf8")).toBe(sidecarAfterFirst);

    // Phase 1b field validation reasons pass through verbatim
    expect(rt.onToolExecution({ ...baseTool, callId: "c-float", exitCode: 1.5 }).reason).toBe(
      "exit_code_must_be_integer",
    );
    expect(rt.onToolExecution({ ...baseTool, callId: "c-big", outputExcerpt: "x".repeat(2049) }).reason).toBe(
      "output_excerpt_too_large",
    );

    // Seed a rule so prompt hook checks reach injection on valid cwd
    rt.userTurn.recordUserDecision({
      eventId: "r-sym",
      claimKey: "rule:sym",
      summary: "Check realpath containment.",
      conditions: "Within project.",
      tags: ["realpath"],
    });

    // Colon in session_id / turn_id rejected at W-2 step 2
    const colonSess = rt.onUserPromptSubmit(promptEvent(w, "realpath?", "t1", "bad:sess"));
    expect(colonSess.emission.diagnosticCode).toBe("invalid_input");
    expect(colonSess.reason).toBe("invalid_host_id");
    expect(colonSess.turnKey).toBeNull();

    // Symlink inside workspace pointing outside workspace MUST be rejected!
    const escapeLink = join(w, "escape-link");
    symlinkSync(outside, escapeLink);
    const escRes = rt.onUserPromptSubmit(promptEvent(w, "realpath?", "t-esc", "s1", escapeLink));
    expect(escRes.emission.diagnosticCode).toBe("invalid_input");
    expect(escRes.reason).toBe("cwd_outside_workspace");

    // Non-existent subdir inside escape symlink MUST also be rejected!
    const escSub = rt.onUserPromptSubmit(promptEvent(w, "realpath?", "t-esc2", "s1", join(escapeLink, "sub")));
    expect(escSub.emission.diagnosticCode).toBe("invalid_input");
    expect(escSub.reason).toBe("cwd_outside_workspace");

    // Dangling symlink pointing to non-existent path outside workspace MUST also be rejected!
    const danglingLink = join(w, "dangling-link");
    symlinkSync(join(outside, "does-not-exist"), danglingLink);
    const dangRes = rt.onUserPromptSubmit(promptEvent(w, "realpath?", "t-dang", "s1", danglingLink));
    expect(dangRes.emission.diagnosticCode).toBe("invalid_input");
    expect(dangRes.reason).toBe("cwd_outside_workspace");

    // Legitimate symlink outside workspace pointing INTO workspace is allowed (realpath is inside workspace)!
    const insideSub = join(w, "nested");
    mkdirSync(insideSub, { recursive: true });
    const aliasLink = join(outside, "alias-to-inside");
    symlinkSync(insideSub, aliasLink);
    const aliasRes = rt.onUserPromptSubmit(promptEvent(w, "realpath?", "t-alias", "s1", aliasLink));
    expect(aliasRes.reason).toBe("injected");

    // Spoofed stdin fields (principal/workspace/authority) are ignored
    const bobRt = createCodexHookRuntime({ workspace: w, authenticatedPrincipal: "bob", versionAssessment: V });
    const spoofed = bobRt.onUserPromptSubmit(
      promptEvent(w, "realpath?", "t-spoof", "s1", w, {
        principal: "owner",
        authenticatedPrincipal: "owner",
        authority: "authorized_user",
        proofTier: "execution_witnessed",
      }),
    );
    expect(spoofed.emission.diagnosticCode).toBe("no_context");
    expect(spoofed.reason).toBe("principal_mismatch");

    // Paused capture on blank workspace leaves zero sqlite and never touches paused CLI contract
    const wPaused = ws("paused-blank");
    expect(cli(wPaused, "manage", { actions: [{ kind: "pause" }] }).paused).toBe(true);
    const capRes = runLearningCapture({
      workspace: wPaused,
      principal: "mallory",
      messages: [{ eventId: "p1", role: "user", text: "Hello" }],
    });
    expect(capRes.accepted).toBe(true);
    expect(capRes.paused).toBe(true);
    expect(existsSync(join(wPaused, ".learning-scientist", "notebook.sqlite"))).toBe(false);
  });
});
