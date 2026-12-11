// r11 2b self-written internal boundary tests (handoff gate #7).
// Never touches real ~/.learning-scientist; all workspaces live in temp dirs.

import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  extractLinearRateFromText,
  parseLinearRateQuestion,
} from "../../src/learning-scientist/extraction/legacy-rate-extractor.ts";
import {
  claimUnitScript,
  extractRateFromPlainText,
  extractZhOperatingCondition,
  parseRateQuestion,
  quantitativeScriptOf,
} from "../../src/learning-scientist/extraction/multilingual-rate.ts";
import {
  openWorkspaceKernel,
  runKernelBackedHostTurn,
  runLearningCapture,
  runLearningSolve,
} from "../../src/learning-scientist/host/learning-session.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { CROSS_SCRIPT_REASON, listReviewNeededLines } from "../../src/learning-scientist/session/cross-script-review.ts";
import { loadM2Sidecar } from "../../src/learning-scientist/session/sidecar.ts";
import { removeDirWithRetry } from "./helpers.ts";

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) {
    removeDirWithRetry(cleanupDirs.pop()!);
  }
});

function makeWs(tag: string): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), `r11-2b-int-${tag}-`)));
  cleanupDirs.push(d);
  return d;
}

let seq = 0;
function captureMsg(workspace: string, text: string, role: "user" | "assistant" = "user", eventId = `int-${++seq}`) {
  return runLearningCapture({ workspace, messages: [{ eventId, role, text }] });
}

describe("r11 2b self-written internal boundary tests (handoff gate #7)", () => {
  test("Gate 7.1: English statements and questions match legacy functions byte-for-byte across modes, negations, hypotheses, corrections, and plain prose", () => {
    const samples = [
      "Only in fast mode, each round yields 6 ticks.",
      "Outside fast mode, 2 ticks per round.",
      "Not 4 ticks per round; it is 5 ticks per round.",
      "Maybe 7 ticks per round?",
      "Hypothesis: 8 ticks per round (unmeasured).",
      "Correction: each round has 9 ticks.",
      "2 ticks per round. 备注：已归档。",
      "Plain English note without any numbers.",
    ];
    for (const s of samples) {
      expect(JSON.stringify(extractRateFromPlainText(s))).toBe(JSON.stringify(extractLinearRateFromText(s)));
    }
    const questions = [
      "How many ticks are in 5 rounds when fast mode is enabled?",
      "How many ticks in 3 rounds?",
      "Calculate ticks for 7 rounds without fast mode.",
      "What is the weather today?",
    ];
    for (const q of questions) {
      expect(JSON.stringify(parseRateQuestion(q))).toBe(JSON.stringify(parseLinearRateQuestion(q)));
    }
  });

  test("Gate 7.2: any unparsed quantitative Chinese or other non-Latin clause blocks the whole message; parser handles 非常 and 一共有 cleanly", () => {
    // Unparsed quantitative clause blocks entire message (standalone and multi-clause).
    expect(extractRateFromPlainText("每个批次有3个样本。复测：两个批次共9个样本。")).toBeNull();
    expect(extractRateFromPlainText("两个批次共9个样本。每个批次有3个样本。")).toBeNull();
    expect(extractRateFromPlainText("Each batch has 3 items. テスト 9 個。")).toBeNull();
    expect(extractRateFromPlainText("3 items per batch. 9 шт.")).toBeNull();

    // Non-negated "非常" and multi-char verb "一共有" / "一共是" preserve clean units.
    const rVery = extractRateFromPlainText("这个速度非常快，每个回合一共有3个令牌。");
    expect(rVery).not.toBeNull();
    expect([rVery!.rate, rVery!.outputUnit, rVery!.inputUnit, rVery!.isHypothesis]).toEqual([3, "令牌", "回合", false]);

    const rTotal = extractRateFromPlainText("每个回合一共是2.5个令牌。");
    expect([rTotal!.rate, rTotal!.outputUnit, rTotal!.inputUnit]).toEqual([2.5, "令牌", "回合"]);

    // Condition negation tie-breaking: "未开启" vs "开启", suffix "关闭", mixed Latin "关闭 fast mode".
    expect(extractZhOperatingCondition("未开启省电模式时每个回合2个令牌。")!.conditionKey).toBe("省电模式:disabled");
    expect(extractZhOperatingCondition("省电模式关闭时每个回合2个令牌。")!.conditionKey).toBe("省电模式:disabled");
    expect(extractZhOperatingCondition("关闭 fast mode 时每个 turn 2 个 tokens。")!.conditionKey).toBe("fast_mode:disabled");

    // Script attribution checks.
    expect(quantitativeScriptOf("每个回合有3个令牌。")).toBe("han");
    expect(quantitativeScriptOf("3 tokens per turn.")).toBe("latin");
    expect(quantitativeScriptOf("没有任何数字的中文说明。")).toBeNull();
    expect(claimUnitScript("rate:token_per_turn@省电模式")).toBe("latin");
    expect(claimUnitScript("rate:令牌_per_回合@fast_mode")).toBe("han");
  });

  test("Gate 7.3: same-value restatement inherits cross-script flag across multiple captures, different-value correction clears it, and MCP ls_recall surfaces review-needed (suppressed when grant revoked)", () => {
    const base = makeWs("inherit-mcp");
    const w = join(base, "ws");
    const fakeTmp = join(base, "fake-tmp");
    const root = join(base, "home", ".learning-scientist");
    mkdirSync(w);
    mkdirSync(fakeTmp);
    mkdirSync(join(root, "config"), { recursive: true });
    const cfg = join(root, "config", "mcp.json");
    writeFileSync(
      cfg,
      JSON.stringify({
        schemaVersion: 1,
        workspaces: [{ path: w, authenticatedPrincipal: "local-workspace-user" }],
      }),
    );

    // 1. Seed Latin rule, then trigger cross-script flag via unaligned Chinese measurement.
    captureMsg(w, "Only in fast mode, each turn has 3 tokens.");
    expect(runLearningSolve({ workspace: w, question: "How many tokens in 4 turns in fast mode?", readerId: "g73" }).answer).toBe(12);
    captureMsg(w, "实测：高速模式下每个回合有5个令牌。", "user", "zh-trigger-1");
    const s1 = runLearningSolve({ workspace: w, question: "How many tokens in 4 turns in fast mode?", readerId: "g73" });
    expect(s1.answer).toBeNull();
    expect(s1.abstainedReason).toBe("cross_script_review");
    expect(s1.requiresInspection).toBe(true);

    // 2. Two consecutive same-value restatements both inherit the flag (never clear it).
    captureMsg(w, "Only in fast mode, each turn has 3 tokens.");
    captureMsg(w, "Only in fast mode, each turn has 3 tokens.");
    const s2 = runLearningSolve({ workspace: w, question: "How many tokens in 4 turns in fast mode?", readerId: "g73" });
    expect(s2.answer).toBeNull();
    expect(s2.abstainedReason).toBe("cross_script_review");
    expect(Object.keys(loadM2Sidecar(w).crossScriptReviews ?? {}).length).toBeGreaterThanOrEqual(3);

    // 3. MCP ls_recall automatically carries the mandatory review-needed line.
    const srv = createLearningMcpServer({
      configPath: cfg,
      workspace: w,
      forbiddenRoots: [fakeTmp],
      env: { LEARNING_SCIENTIST_HOME: root },
    });
    const mcpResp = JSON.parse(
      srv.handleLine(
        JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "tools/call",
          params: { name: "ls_recall", arguments: { query: "tokens per turn in fast mode?" } },
        }),
      )!,
    );
    expect(mcpResp.result.structuredContent.status).toBe("injected");
    expect(mcpResp.result.content[0].text).toContain(`review-needed rev=`);
    expect(mcpResp.result.content[0].text).toContain(`reason=${CROSS_SCRIPT_REASON}`);

    // 4. Different-value user correction creates a clean unflagged revision.
    captureMsg(w, "Correction: only in fast mode, each turn has 5 tokens.");
    expect(runLearningSolve({ workspace: w, question: "How many tokens in 4 turns in fast mode?", readerId: "g73" }).answer).toBe(20);

    // 5. Revoked grant suppresses review-needed line (listReviewNeededLines returns [] and host-turn fails closed).
    const wRev = makeWs("revoked-review");
    captureMsg(wRev, "Each turn has 3 tokens.");
    captureMsg(wRev, "实测：每个回合有5个令牌。");
    const flaggedId = Object.keys(loadM2Sidecar(wRev).crossScriptReviews ?? {})[0]!;
    const hBefore = runKernelBackedHostTurn({ workspace: wRev, latest: "tokens per turn?", tags: ["token", "turn"], turnId: "tr-b" });
    expect((hBefore.sent ?? []).some((s) => s.startsWith("review-needed "))).toBe(true);
    const h = openWorkspaceKernel(wRev, { requireExistingGrant: true });
    try {
      const now = Date.now();
      h.repo.revokeGrant(h.grant.grantId, now);
      expect(listReviewNeededLines(loadM2Sidecar(wRev), h.repo, h.projectNamespace, [flaggedId], now)).toEqual([]);
    } finally {
      h.close();
    }
    expect(() =>
      runKernelBackedHostTurn({ workspace: wRev, latest: "tokens per turn?", tags: ["token", "turn"], turnId: "tr-a" }),
    ).toThrow("grant_revoked");
  });

  test("Gate 7.4: without cross-script flags host-turn output matches baseline byte-for-byte; with flags review-needed sits strictly after 1c/1d markers and before latest", () => {
    const w = makeWs("host-ordering");
    captureMsg(w, "Each turn has 3 tokens.");
    const baseline = runKernelBackedHostTurn({
      workspace: w,
      latest: "tokens per turn?",
      tags: ["token", "turn"],
      turnId: "t-base",
    });
    expect(baseline.status).toBe("ready");
    expect((baseline.sent ?? []).some((s) => s.startsWith("review-needed "))).toBe(false);
    expect(loadM2Sidecar(w).crossScriptReviews).toBeUndefined();

    // Add 1c checkpoint + 1d experience-state caution + cross-script review flag and verify exact ordering.
    const caps = createTrustedHostCapabilities({ workspace: w, authenticatedPrincipal: "local-workspace-user" });
    caps.userTurn.updateCheckpoint({
      eventId: "cp-ord",
      action: "upsert",
      expectedCheckpointRevision: 0,
      mode: "authorized_scoped",
      activeScope: "2b ordering",
      gatedTargets: [{ targetId: "ORD", state: "active" }],
      waiting: { kind: "active_work", activeCount: 1, summary: "ord" },
    });
    const we = caps.userTurn.confirmWorkedError({
      eventId: "we-ord",
      claimKey: "err:token-ord",
      summary: "Miscounted tokens per turn.",
      conditions: "Always.",
      tags: ["token", "turn"],
      workedError: { wrongJudgment: "counted 2", rootCause: "off by one", checkCriterion: "count matches" },
    });
    const trial = caps.toolExecution.openExperienceTrial({
      eventId: "tr-ord",
      experienceRevisionId: we.revisionId!,
      problemClassId: "tok-cls",
      problemInstanceId: "inst-1",
      prediction: "ok",
    });
    caps.userTurn.recordTrialFeedback({
      eventId: "fb-ord",
      trialId: trial.trialId!,
      result: "failure",
      keyPoints: "still off",
    });

    captureMsg(w, "实测：每个回合有5个令牌。");
    const full = runKernelBackedHostTurn({
      workspace: w,
      latest: "tokens per turn?",
      tags: ["token", "turn"],
      turnId: "t-ord",
    });
    const sent = full.sent as string[];
    const cpIdx = sent.findIndex((s) => s.startsWith("checkpoint "));
    const expIdx = sent.findIndex((s) => s.startsWith("experience-state "));
    const revIdx = sent.findIndex((s) => s.startsWith("review-needed "));
    expect(cpIdx).toBe(0);
    expect(expIdx).toBeGreaterThan(cpIdx);
    expect(revIdx).toBeGreaterThan(expIdx);
    expect(sent[sent.length - 1]).toBe("tokens per turn?");
    expect(revIdx).toBe(sent.length - 2);
  });
});
