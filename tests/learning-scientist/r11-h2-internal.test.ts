// r11 H2 internal test suite (Handoff §4.7).
// Offline, zero external model calls, never runs real AGY, never touches ~/.learning-scientist or ~/.gemini.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import {
  agyStateFileName,
  loadAgyConversationState,
  packetFingerprint,
  saveAgyConversationState,
} from "../../src/learning-scientist/host/agy/conversation-state.ts";
import {
  loadAgyHookConfig,
  runAgyHookEntry,
} from "../../src/learning-scientist/host/agy/hook-entry.ts";
import {
  AGY_MEMORY_PREFIX,
  AGY_SUPERSEDE_NOTICE,
  agyDeliveryId,
  agyReceiptEventId,
  agyTurnKey,
} from "../../src/learning-scientist/host/agy/hook-runtime.ts";
import {
  parseAgyCommandResult,
  parseAgyExitLine,
  readAgyTranscript,
  scanAgyTranscript,
} from "../../src/learning-scientist/host/agy/transcript-receipts.ts";
import {
  AGY_VERSION_MATRIX_REVISION,
  SUPPORTED_AGY_VERSIONS,
  assessAgyVersion,
} from "../../src/learning-scientist/host/agy/version-matrix.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import {
  learningDir,
  loadM2Sidecar,
  workspaceProjectNamespace,
} from "../../src/learning-scientist/session/sidecar.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { openWorkspaceKernel } from "../../src/learning-scientist/session/workspace-store.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";
import { removeDirWithRetry } from "./helpers.ts";

const ROOT = resolve(import.meta.dir, "../..");
const AGY_DIR = join(ROOT, "src/learning-scientist/host/agy");
const AGY_FILES = [
  "version-matrix.ts",
  "transcript-receipts.ts",
  "conversation-state.ts",
  "hook-runtime.ts",
  "hook-entry.ts",
  "hook-bin.ts",
] as const;

const cleanupDirs: string[] = [];
const chmodRestore: string[] = [];

afterEach(() => {
  while (chmodRestore.length > 0) {
    const p = chmodRestore.pop()!;
    try {
      chmodSync(p, 0o700);
    } catch {
      // Ignore cleanup errors.
    }
  }
  while (cleanupDirs.length > 0) {
    removeDirWithRetry(cleanupDirs.pop()!);
  }
});

interface TestEnv {
  readonly root: string;
  readonly ws: string;
  readonly data: string;
  readonly state: string;
  readonly fakeTmp: string;
  readonly cfg: string;
  readonly audit: string;
}

function makeEnv(tag: string): TestEnv {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `h2-int-${tag}-`)));
  cleanupDirs.push(root);
  const ws = join(root, "ws");
  const data = join(root, "agy-data");
  const state = join(root, "agy-state");
  const fakeTmp = join(root, "sandbox-tmp");
  for (const d of [ws, data, state, fakeTmp]) {
    mkdirSync(d, { recursive: true });
  }
  const env: TestEnv = {
    root,
    ws,
    data,
    state,
    fakeTmp,
    cfg: join(root, "hook.json"),
    audit: join(root, "audit.jsonl"),
  };
  writeCfg(env);
  return env;
}

function writeCfg(env: TestEnv, over: Record<string, unknown> = {}, path = env.cfg): void {
  const merged: Record<string, unknown> = {
    schemaVersion: 1,
    workspace: env.ws,
    authenticatedPrincipal: "owner",
    agyVersion: "2.39.0",
    agyDataDir: env.data,
    stateDir: env.state,
    auditLog: env.audit,
    ...over,
  };
  for (const key of Object.keys(merged)) {
    if (merged[key] === undefined) {
      delete merged[key];
    }
  }
  writeFileSync(path, JSON.stringify(merged));
}

function transcriptPathFor(env: TestEnv, convId: string): string {
  const logs = join(env.data, "brain", convId, ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  return join(logs, "transcript_full.jsonl");
}

function writeTranscriptRows(
  env: TestEnv,
  convId: string,
  rows: readonly Record<string, unknown>[],
): string {
  const tp = transcriptPathFor(env, convId);
  writeFileSync(tp, rows.map((r) => `${JSON.stringify(r)}\n`).join(""));
  return tp;
}

function seedRule(
  env: TestEnv,
  id: string,
  summary: string,
  tags: readonly string[] = ["release", "checklist", "merge"],
): void {
  withLearningStorage({ root: env.root, forbiddenRoots: [env.fakeTmp] }, () => {
    const caps = createTrustedHostCapabilities({
      workspace: env.ws,
      authenticatedPrincipal: "owner",
    });
    const res = caps.userTurn.recordUserDecision({
      eventId: id,
      claimKey: `rule.${id}`,
      summary,
      conditions: "Within this repository.",
      tags,
    });
    expect(res.accepted).toBe(true);
  });
}

function revokeGrant(env: TestEnv): void {
  withLearningStorage({ root: env.root, forbiddenRoots: [env.fakeTmp] }, () => {
    const handle = openWorkspaceKernel(env.ws, { requireExistingGrant: true });
    try {
      handle.repo.revokeGrant(handle.grant.grantId, Date.now());
    } finally {
      handle.close();
    }
  });
}

function readReceipts(env: TestEnv) {
  return withLearningStorage(
    { root: env.root, forbiddenRoots: [env.fakeTmp] },
    () => loadM2Sidecar(env.ws).executionReceipts ?? [],
  );
}

function runHook(
  env: TestEnv,
  event: string,
  stdinText: unknown,
  argv?: readonly string[],
) {
  return runAgyHookEntry({
    argv: argv ?? ["--config", env.cfg, "--event", event],
    stdinText,
    forbiddenRoots: [env.fakeTmp],
    env: { LEARNING_SCIENTIST_HOME: env.root },
  });
}

function prePayload(
  env: TestEnv,
  convId: string,
  over: Record<string, unknown> = {},
): string {
  const tp = join(env.data, "brain", convId, ".system_generated", "logs", "transcript_full.jsonl");
  return JSON.stringify({
    conversationId: convId,
    initialNumSteps: 1,
    invocationNum: 0,
    lastUserInput: "Prepare the release checklist for merge.",
    transcriptPath: tp,
    workspacePaths: [env.ws],
    ...over,
  });
}

function stopPayload(
  env: TestEnv,
  convId: string,
  over: Record<string, unknown> = {},
): string {
  const tp = join(env.data, "brain", convId, ".system_generated", "logs", "transcript_full.jsonl");
  return JSON.stringify({
    conversationId: convId,
    transcriptPath: tp,
    workspacePaths: [env.ws],
    ...over,
  });
}

function unwrapInjected(stdout: string): string {
  const parsed = JSON.parse(stdout) as {
    injectSteps: Array<{ systemMessage: { systemMessage: string } }>;
  };
  expect(Object.keys(parsed)).toEqual(["injectSteps"]);
  expect(parsed.injectSteps.length).toBe(1);
  return parsed.injectSteps[0]!.systemMessage.systemMessage;
}

describe("r11 H2 internal tests", () => {
  test("H2-INT-01 R-5 parser covers every format branch and boundary", () => {
    // Single header + multi-line output.
    expect(
      parseAgyCommandResult(
        "Created At: 2026-12-08T20:00:00Z\nCompleted At: 2026-12-08T20:00:01Z\nCommand exited with code 0.\n\nCommand output:\nline-1\nline-2\n",
      ),
    ).toEqual({ ok: true, exitCode: 0, output: "line-1\nline-2" });

    // Desktop doubled header + CRLF line endings.
    expect(
      parseAgyCommandResult(
        "Created At: t1\nCompleted At: t2\nCreated At: t1\nCompleted At: t2\nCommand exited with code 127.\n\nCommand output:\nfirst\r\nsecond\r\n",
      ),
    ).toEqual({ ok: true, exitCode: 127, output: "first\nsecond" });

    // No output with zero or one trailing newline; reject two trailing newlines or extra text.
    expect(
      parseAgyCommandResult(
        "Created At: t1\nCompleted At: t2\nCommand exited with code 0.\n\nNo output from the command.",
      ),
    ).toEqual({ ok: true, exitCode: 0, output: "" });
    expect(
      parseAgyCommandResult(
        "Created At: t1\nCompleted At: t2\nCommand exited with code 0.\n\nNo output from the command.\n",
      ),
    ).toEqual({ ok: true, exitCode: 0, output: "" });
    expect(
      parseAgyCommandResult(
        "Created At: t1\nCompleted At: t2\nCommand exited with code 0.\n\nNo output from the command.\n\n",
      ),
    ).toEqual({ ok: false, reason: "result_format_unsupported" });
    expect(
      parseAgyCommandResult(
        "Created At: t1\nCompleted At: t2\nCommand exited with code 0.\n\nNo output from the command.\nextra",
      ),
    ).toEqual({ ok: false, reason: "result_format_unsupported" });

    // Truncated (single and doubled header).
    expect(
      parseAgyCommandResult(
        "Created At: t1\nCompleted At: t2\nThe tool's output was truncated because it was too long.\n",
      ),
    ).toEqual({ ok: false, reason: "output_truncated" });
    expect(
      parseAgyCommandResult(
        "Created At: t1\nCompleted At: t2\nCreated At: t1\nCompleted At: t2\nThe tool's output was truncated.\n",
      ),
    ).toEqual({ ok: false, reason: "output_truncated" });

    // Hook rewritten.
    expect(
      parseAgyCommandResult(
        "Created At: t1\nCompleted At: t2\nA pre-tool hook changed the arguments of this tool call.\n",
      ),
    ).toEqual({ ok: false, reason: "hook_rewritten" });

    // Sandbox error note, triple header, missing blank line, bad exit lines.
    expect(
      parseAgyCommandResult(
        "Created At: t1\nCompleted At: t2\nCommand exited with code 1.\n\nThere were sandbox errors:\ndenied\n",
      ),
    ).toEqual({ ok: false, reason: "result_format_unsupported" });
    expect(
      parseAgyCommandResult(
        "Created At: t1\nCompleted At: t2\nCreated At: t1\nCompleted At: t2\nCreated At: t1\nCompleted At: t2\nCommand exited with code 0.\n\nNo output from the command.",
      ),
    ).toEqual({ ok: false, reason: "result_format_unsupported" });
    expect(
      parseAgyCommandResult(
        "Created At: t1\nCompleted At: t2\nCommand exited with code 0.\nCommand output:\nhi\n",
      ),
    ).toEqual({ ok: false, reason: "result_format_unsupported" });
    expect(parseAgyExitLine("Command exited with code 01.")).toBe(null);
    expect(parseAgyExitLine("Command exited with code +1.")).toBe(null);
    expect(parseAgyExitLine("Command exited with code 1..")).toBe(null);
    expect(parseAgyExitLine("Command exited with code 42.")).toBe(42);
  });

  test("H2-INT-02 parallel pairing, interleaved step, out-of-range, non-command, and invalid command", () => {
    const okResult = (out: string) =>
      `Created At: t1\nCompleted At: t2\nCommand exited with code 0.\n\nCommand output:\n${out}\n`;

    const rows = [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "run checks" },
      // Parallel batch: run_command, read_file, run_command, blank CommandLine
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "echo one" } },
          { name: "read_file", args: { Path: "/tmp/a" } },
          { name: "run_command", args: { CommandLine: "echo two" } },
          { name: "run_command", args: { CommandLine: "   " } },
        ],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", content: okResult("one") },
      { step_index: 3, type: "GENERIC", status: "DONE", content: "file text" },
      { step_index: 4, type: "GENERIC", status: "DONE", content: okResult("two") },
      { step_index: 5, type: "GENERIC", status: "DONE", content: okResult("blank") },
      // Extra GENERIC beyond tool_calls.length -> unpaired_result
      { step_index: 6, type: "GENERIC", status: "DONE", content: okResult("extra") },
      // Interleaved SYSTEM_MESSAGE breaks pairing for step 10
      {
        step_index: 7,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [
          { name: "run_command", args: { CommandLine: "echo pre-mid" } },
          { name: "run_command", args: { CommandLine: "echo post-mid" } },
        ],
      },
      { step_index: 8, type: "GENERIC", status: "DONE", content: okResult("pre-mid") },
      { step_index: 9, type: "SYSTEM_MESSAGE", status: "DONE", content: "interleaved" },
      { step_index: 10, type: "GENERIC", status: "DONE", content: okResult("post-mid") },
      // RUNNING background step -> not_settled
      {
        step_index: 11,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "sleep 10" } }],
      },
      { step_index: 12, type: "GENERIC", status: "RUNNING", content: "running" },
    ];

    const scanned = scanAgyTranscript(rows, 0);
    expect(scanned.candidates).toEqual([
      { stepIndex: 2, command: "echo one", exitCode: 0, output: "one" },
      { stepIndex: 4, command: "echo two", exitCode: 0, output: "two" },
      { stepIndex: 8, command: "echo pre-mid", exitCode: 0, output: "pre-mid" },
    ]);
    expect(scanned.skipped).toEqual({
      invalid_command: 1,
      unpaired_result: 2,
      not_settled: 1,
    });
    expect(scanned.maxStepIndex).toBe(12);

    // Mid-batch scanFrom still pairs step 4 with PLANNER_RESPONSE at step 1.
    const partial = scanAgyTranscript(rows, 4);
    expect(partial.candidates.map((c) => [c.stepIndex, c.command])).toEqual([
      [4, "echo two"],
      [8, "echo pre-mid"],
    ]);
  });

  test("H2-INT-03 cursor initialization never mints history; Stop without cursor writes nothing; bad transcript keeps cursor", () => {
    const env = makeEnv("03");
    seedRule(env, "r1", "Always run the release checklist before merging.");
    const convId = "conv-hist-001";
    const okResult = (out: string) =>
      `Created At: t1\nCompleted At: t2\nCommand exited with code 0.\n\nCommand output:\n${out}\n`;

    // Pre-existing historical steps 0..4 exist before our hook ever sees the conversation.
    const histRows = [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: "old" },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "echo old-1" } }],
      },
      { step_index: 2, type: "GENERIC", status: "DONE", content: okResult("old-1") },
      {
        step_index: 3,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "echo old-2" } }],
      },
      { step_index: 4, type: "GENERIC", status: "DONE", content: okResult("old-2") },
    ];
    const tp = writeTranscriptRows(env, convId, histRows);

    // Stop before any PreInvocation -> no_cursor, writes no state file, mints nothing.
    const earlyStop = runHook(env, "Stop", stopPayload(env, convId));
    expect(earlyStop.reason).toBe("no_cursor");
    expect(earlyStop.receiptReason).toBe("no_cursor");
    expect(earlyStop.stdout).toBe("{}");
    expect(readdirSync(env.state)).toEqual([]);
    expect(readReceipts(env).length).toBe(0);

    // First PreInvocation starts at initialNumSteps = 5 -> initializes cursor to 5; steps 2 and 4 are NEVER minted.
    const first = runHook(env, "PreInvocation", prePayload(env, convId, { initialNumSteps: 5 }));
    expect(first.reason).toBe("injected");
    expect(first.receiptReason).toBe("cursor_initialized");
    expect(readReceipts(env).length).toBe(0);

    // Malformed transcript does NOT advance cursor.
    writeFileSync(tp, "not valid json\n");
    const badStop = runHook(env, "Stop", stopPayload(env, convId));
    expect(badStop.receiptReason).toBe("transcript_malformed");
    const stAfterBad = loadAgyConversationState(env.state, convId);
    expect(stAfterBad.status).toBe("ok");
    if (stAfterBad.status === "ok") {
      expect(stAfterBad.state.scanFrom).toBe(5);
    }

    // Now restore transcript with historical steps 0..4 plus a new step 6 -> ONLY step 6 is minted.
    writeTranscriptRows(env, convId, [
      ...histRows,
      {
        step_index: 5,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: "echo new-6" } }],
      },
      { step_index: 6, type: "GENERIC", status: "DONE", content: okResult("new-6") },
    ]);
    const stopOk = runHook(env, "Stop", stopPayload(env, convId));
    expect(stopOk.receiptReason).toBe("minted");
    expect(stopOk.receiptIds).toEqual([`receipt-${agyReceiptEventId(convId, 6)}`]);
    expect(readReceipts(env).map((r) => [r.eventId, r.command])).toEqual([
      [`agy:${convId}:6`, "echo new-6"],
    ]);

    // Cursor advanced to 7; a second subagent conversation gets its own independent cursor.
    const stAfterOk = loadAgyConversationState(env.state, convId);
    expect(stAfterOk.status).toBe("ok");
    if (stAfterOk.status === "ok") {
      expect(stAfterOk.state.scanFrom).toBe(7);
    }
    const subId = "conv-sub-002";
    writeTranscriptRows(env, subId, []);
    const subFirst = runHook(env, "PreInvocation", prePayload(env, subId, { initialNumSteps: 2 }));
    expect(subFirst.reason).toBe("injected");
    expect(subFirst.receiptReason).toBe("cursor_initialized");
    expect(readdirSync(env.state).sort()).toEqual(
      [agyStateFileName(convId), agyStateFileName(subId)].sort(),
    );
  });

  test("H2-INT-04 deduplication, single supersede notice across W-7 causes, re-injection, and budget cap", () => {
    const env = makeEnv("04");
    seedRule(env, "r1", "Always run the release checklist before merging.");
    const convId = "conv-dedup-001";
    writeTranscriptRows(env, convId, []);

    // Turn 1: injects with AGY_MEMORY_PREFIX.
    const t1 = runHook(env, "PreInvocation", prePayload(env, convId, { initialNumSteps: 1 }));
    expect(t1.reason).toBe("injected");
    expect(t1.deliveryId).toBe(agyDeliveryId(convId, 1));
    expect(agyTurnKey(convId, 1)).toBe(`agy:${convId}:1`);
    expect(unwrapInjected(t1.stdout).startsWith(`${AGY_MEMORY_PREFIX}\n`)).toBe(true);

    // Turn 2: same memory -> unchanged_context.
    const t2 = runHook(env, "PreInvocation", prePayload(env, convId, { initialNumSteps: 5 }));
    expect(t2.reason).toBe("unchanged_context");
    expect(t2.stdout).toBe("{}");

    // Turn 3: unrelated prompt -> no_context triggers supersede notice ONCE.
    const t3 = runHook(
      env,
      "PreInvocation",
      prePayload(env, convId, { initialNumSteps: 9, lastUserInput: "zzz unrelated topic" }),
    );
    expect(t3.reason).toBe("superseded_notice:no_context");
    expect(unwrapInjected(t3.stdout)).toBe(AGY_SUPERSEDE_NOTICE);

    // Turn 4: still no_context -> quiet, no second supersede notice.
    const t4 = runHook(
      env,
      "PreInvocation",
      prePayload(env, convId, { initialNumSteps: 12, lastUserInput: "zzz unrelated topic" }),
    );
    expect(t4.reason).toBe("no_context");
    expect(t4.stdout).toBe("{}");

    // Turn 5: matching prompt again -> re-injected because lastFingerprint was "none".
    const t5 = runHook(env, "PreInvocation", prePayload(env, convId, { initialNumSteps: 15 }));
    expect(t5.reason).toBe("injected");
    expect(unwrapInjected(t5.stdout)).toContain("Always run the release checklist");

    // Turn 6: principal_mismatch triggers supersede notice ONCE.
    writeCfg(env, { authenticatedPrincipal: "other-user" });
    const t6 = runHook(env, "PreInvocation", prePayload(env, convId, { initialNumSteps: 18 }));
    expect(t6.reason).toBe("superseded_notice:principal_mismatch");
    expect(unwrapInjected(t6.stdout)).toBe(AGY_SUPERSEDE_NOTICE);
    const t7 = runHook(env, "PreInvocation", prePayload(env, convId, { initialNumSteps: 21 }));
    expect(t7.reason).toBe("principal_mismatch");
    expect(t7.stdout).toBe("{}");

    // Restore principal, re-inject, then shrink budget below prefix -> NO supersede notice, fingerprint preserved.
    writeCfg(env, { authenticatedPrincipal: "owner" });
    expect(
      runHook(env, "PreInvocation", prePayload(env, convId, { initialNumSteps: 24 })).reason,
    ).toBe("injected");
    const stBeforeTiny = loadAgyConversationState(env.state, convId);
    expect(stBeforeTiny.status).toBe("ok");
    writeCfg(env, { contextBudgetBytes: 60 });
    const tiny = runHook(env, "PreInvocation", prePayload(env, convId, { initialNumSteps: 27 }));
    expect(tiny.stdout).toBe("{}");
    expect(tiny.reason).toBe("context_budget_exceeded");
    const stAfterTiny = loadAgyConversationState(env.state, convId);
    expect(stAfterTiny).toEqual(stBeforeTiny);

    // Verify injected text never exceeds configured contextBudgetBytes across various budgets.
    for (const budget of [120, 160, 220, 400, 1024]) {
      writeCfg(env, { contextBudgetBytes: budget });
      const convBudget = `conv-budget-${budget}`;
      writeTranscriptRows(env, convBudget, []);
      const res = runHook(env, "PreInvocation", prePayload(env, convBudget));
      if (res.stdout !== "{}") {
        expect(Buffer.byteLength(unwrapInjected(res.stdout), "utf8")).toBeLessThanOrEqual(budget);
      }
    }
  });

  test("H2-INT-05 W-9 state write failure suppresses injection and leaves zero temp files in stateDir", () => {
    const env = makeEnv("05");
    seedRule(env, "r1", "Always run the release checklist before merging.");
    const convId = "conv-ro-001";
    writeTranscriptRows(env, convId, []);

    // Case 1: Fresh conversation with read-only stateDir -> suppresses first injection.
    if (process.platform !== "win32") {
      chmodSync(env.state, 0o500);
      chmodRestore.push(env.state);
      const first = runHook(env, "PreInvocation", prePayload(env, convId));
      expect(first.stdout).toBe("{}");
      expect(first.reason).toBe("state_write_failed");
      expect(first.deliveryId).toBe(null);
      expect(readdirSync(env.state)).toEqual([]);
      chmodSync(env.state, 0o700);
    }

    // Inject normally, then revoke grant + make stateDir read-only -> suppresses supersede notice too.
    const injectedRes = runHook(env, "PreInvocation", prePayload(env, convId));
    expect(injectedRes.reason).toBe("injected");
    const expectedFiles = [agyStateFileName(convId)];
    expect(readdirSync(env.state)).toEqual(expectedFiles);

    if (process.platform !== "win32") {
      revokeGrant(env);
      chmodSync(env.state, 0o500);
      chmodRestore.push(env.state);
      const supFail = runHook(
        env,
        "PreInvocation",
        prePayload(env, convId, { initialNumSteps: 10 }),
      );
      expect(supFail.stdout).toBe("{}");
      expect(supFail.reason).toBe("state_write_failed");
      expect(supFail.deliveryId).toBe(null);
      expect(readdirSync(env.state)).toEqual(expectedFiles);
      chmodSync(env.state, 0o700);
    }

    // Direct saveAgyConversationState failure when target path is a directory leaves zero temp files.
    const convDirTarget = "conv-dir-target";
    const badTarget = join(env.state, agyStateFileName(convDirTarget));
    mkdirSync(badTarget);
    const saveRes = saveAgyConversationState(env.state, {
      schemaVersion: 1,
      conversationId: convDirTarget,
      lastFingerprint: packetFingerprint("abc"),
      scanFrom: 1,
    });
    expect(saveRes.ok).toBe(false);
    expect(readdirSync(env.state).filter((f) => f.includes(".tmp"))).toEqual([]);
  });

  test("H2-INT-06 audit privacy, A-1 schema completeness, config/transcript guards, and stdin limit", () => {
    const env = makeEnv("06");
    seedRule(env, "r1", "Always run the release checklist before merging.");
    const convId = "conv-audit-001";
    const secretPrompt = "TOP-SECRET-PROMPT-9911 release checklist";
    const secretCmd = "echo TOP-SECRET-CMD-8822";
    const secretOut = "TOP-SECRET-OUT-7733";

    writeTranscriptRows(env, convId, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: secretPrompt },
    ]);
    const r1 = runHook(
      env,
      "PreInvocation",
      prePayload(env, convId, { lastUserInput: secretPrompt }),
    );
    expect(r1.reason).toBe("injected");

    writeTranscriptRows(env, convId, [
      { step_index: 0, type: "USER_INPUT", status: "DONE", content: secretPrompt },
      {
        step_index: 1,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: secretCmd } }],
      },
      {
        step_index: 2,
        type: "GENERIC",
        status: "DONE",
        content: `Created At: t1\nCompleted At: t2\nCommand exited with code 0.\n\nCommand output:\n${secretOut}\n`,
      },
    ]);
    const r2 = runHook(env, "Stop", stopPayload(env, convId));
    expect(r2.receiptReason).toBe("minted");
    expect(r2.receiptIds.length).toBe(1);

    // Oversized stdin (> 1 MiB) fails closed with stdin_too_large.
    const huge = "x".repeat(1024 * 1024 + 16);
    const r3 = runHook(env, "PreInvocation", huge);
    expect(r3.stdout).toBe("{}");
    expect(r3.reason).toBe("stdin_too_large");

    // Verify audit schema and zero secret leakage.
    const rawAudit = readFileSync(env.audit, "utf8");
    for (const secret of [secretPrompt, secretCmd, secretOut]) {
      expect(rawAudit.includes(secret)).toBe(false);
    }
    const auditLines = rawAudit
      .split("\n")
      .filter((l) => l.length > 0)
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(auditLines.length).toBe(3);
    const expectedAuditKeys = [
      "ts",
      "host",
      "event",
      "conversationId",
      "invocationNum",
      "reason",
      "receiptReason",
      "receiptCount",
      "skipped",
      "deliveryId",
      "stdoutBytes",
    ];
    for (const entry of auditLines) {
      expect(Object.keys(entry)).toEqual(expectedAuditKeys);
      expect(entry.host).toBe("agy");
    }
    expect(auditLines[0]!.invocationNum).toBe(0);
    expect(auditLines[1]!.receiptCount).toBe(1);
    expect(auditLines[2]!.reason).toBe("stdin_too_large");

    // Symlinked agyDataDir and stateDir are rejected by loadAgyHookConfig.
    const linkData = join(env.root, "link-data");
    const linkState = join(env.root, "link-state");
    symlinkSync(env.data, linkData);
    symlinkSync(env.state, linkState);
    const badCfgA = join(env.root, "bad-a.json");
    const badCfgB = join(env.root, "bad-b.json");
    writeCfg(env, { agyDataDir: linkData }, badCfgA);
    writeCfg(env, { stateDir: linkState }, badCfgB);
    expect(loadAgyHookConfig(badCfgA, [env.fakeTmp]).ok).toBe(false);
    expect(loadAgyHookConfig(badCfgB, [env.fakeTmp]).ok).toBe(false);

    // readAgyTranscript rejects traversal conversationId, duplicate step_index, and missing legitimate file.
    const realTp = transcriptPathFor(env, convId);
    expect(readAgyTranscript(realTp, env.data, "../escape")).toEqual({
      ok: false,
      reason: "transcript_untrusted",
    });
    const dupTp = transcriptPathFor(env, "conv-dup");
    writeFileSync(dupTp, '{"step_index":0}\n{"step_index":0}\n');
    expect(readAgyTranscript(dupTp, env.data, "conv-dup")).toEqual({
      ok: false,
      reason: "transcript_malformed",
    });
    const missingTp = join(
      env.data,
      "brain",
      "conv-missing",
      ".system_generated",
      "logs",
      "transcript_full.jsonl",
    );
    mkdirSync(join(env.data, "brain", "conv-missing", ".system_generated", "logs"), {
      recursive: true,
    });
    expect(readAgyTranscript(missingTp, env.data, "conv-missing")).toEqual({
      ok: false,
      reason: "transcript_unavailable",
    });

    // S-2 state validation rejects oversized file, extra keys, and negative scanFrom.
    const badStatePath = join(env.state, agyStateFileName("conv-bad-st"));
    writeFileSync(
      badStatePath,
      JSON.stringify({
        schemaVersion: 1,
        conversationId: "conv-bad-st",
        lastFingerprint: null,
        scanFrom: 0,
        extra: true,
      }),
    );
    expect(loadAgyConversationState(env.state, "conv-bad-st")).toEqual({ status: "invalid" });
    writeFileSync(
      badStatePath,
      JSON.stringify({
        schemaVersion: 1,
        conversationId: "conv-bad-st",
        lastFingerprint: null,
        scanFrom: -1,
      }),
    );
    expect(loadAgyConversationState(env.state, "conv-bad-st")).toEqual({ status: "invalid" });
    writeFileSync(badStatePath, "a".repeat(4097));
    expect(loadAgyConversationState(env.state, "conv-bad-st")).toEqual({ status: "invalid" });
  });

  test("H2-INT-07 all 6 modules load under Node type stripping, no claude-code import, version matrix intact", () => {
    expect(AGY_VERSION_MATRIX_REVISION).toBe("agy-matrix-2026-12-10-v2");
    expect(SUPPORTED_AGY_VERSIONS).toEqual(["1.4.10", "2.39.0"]);
    expect(assessAgyVersion("2.39.0").status).toBe("supported");
    expect(assessAgyVersion(123).version).toBe(null);

    for (const file of AGY_FILES) {
      const fullPath = join(AGY_DIR, file);
      expect(existsSync(fullPath)).toBe(true);
      const src = readFileSync(fullPath, "utf8");
      expect(src.includes("claude-code")).toBe(false);
      const proc = spawnSync(
        "node",
        [
          "--experimental-strip-types",
          "--no-warnings",
          "-e",
          `import(${JSON.stringify(pathToFileURL(fullPath).href)}).then(()=>process.exit(0),()=>process.exit(3))`,
        ],
        { encoding: "utf8", env: { ...process.env, LEARNING_SCIENTIST_HOME: tmpdir() } },
      );
      expect(proc.status).toBe(0);
    }
  });

  test("H2-INT-08 R-6a: results scanned during unauthorized/mismatched/revoked windows are never minted later", () => {
    const okResult = (out: string) =>
      `Created At: t1\nCompleted At: t2\nCommand exited with code 0.\n\nCommand output:\n${out}\n`;
    const makePair = (plannerIdx: number, cmd: string, out: string) => [
      {
        step_index: plannerIdx,
        type: "PLANNER_RESPONSE",
        status: "DONE",
        tool_calls: [{ name: "run_command", args: { CommandLine: cmd } }],
      },
      {
        step_index: plannerIdx + 1,
        type: "GENERIC",
        status: "DONE",
        content: okResult(out),
      },
    ];

    // 1) Blank workspace across turn-start PreInvocation (invocationNum = 0): cursor advances, no provisioning, no retroactive minting.
    {
      const env = makeEnv("08a");
      const convId = "conv-r6a-blank";
      const rows0 = [{ step_index: 0, type: "USER_INPUT", status: "DONE", content: "turn 1" }];
      writeTranscriptRows(env, convId, rows0);
      expect(runHook(env, "PreInvocation", prePayload(env, convId, { initialNumSteps: 1 })).reason).toBe(
        "no_authorized_notebook",
      );

      // R-2 failure on blank workspace must NOT advance scanFrom.
      const tp = transcriptPathFor(env, convId);
      writeFileSync(tp, "corrupt json\n");
      expect(runHook(env, "Stop", stopPayload(env, convId)).receiptReason).toBe("transcript_malformed");
      const stAfterBad = loadAgyConversationState(env.state, convId);
      expect(stAfterBad.status === "ok" ? stAfterBad.state.scanFrom : -1).toBe(1);

      // Valid transcript on turn-start PreInvocation while still blank advances scanFrom to 3 without provisioning.
      const rows1 = [...rows0, ...makePair(1, "echo before-auth", "before-auth")];
      writeTranscriptRows(env, convId, rows1);
      const turn2Blank = runHook(
        env,
        "PreInvocation",
        prePayload(env, convId, { invocationNum: 0, initialNumSteps: 3 }),
      );
      expect(turn2Blank.stdout).toBe("{}");
      expect(turn2Blank.reason).toBe("no_authorized_notebook");
      expect(turn2Blank.receiptReason).toBe("no_authorized_notebook");
      expect(existsSync(join(env.ws, ".learning-scientist"))).toBe(false);
      expect(existsSync(join(env.root, "workspaces"))).toBe(false);

      // Now authorize; earlier step 2 must NEVER be minted; only new step 4 is minted.
      seedRule(env, "r-blank", "Always run the release checklist before merging.");
      expect(runHook(env, "Stop", stopPayload(env, convId)).receiptIds).toEqual([]);
      expect(readReceipts(env)).toEqual([]);

      writeTranscriptRows(env, convId, [...rows1, ...makePair(3, "echo after-auth", "after-auth")]);
      const stopAfter = runHook(env, "Stop", stopPayload(env, convId));
      expect(stopAfter.receiptReason).toBe("minted");
      expect(readReceipts(env).map((r) => [r.eventId, r.command])).toEqual([
        [`agy:${convId}:4`, "echo after-auth"],
      ]);
    }

    // 2) Principal mismatch across turn-start PreInvocation (with supersede notice) and Stop: never minted once principal is restored.
    {
      const env = makeEnv("08b");
      seedRule(env, "r-mismatch", "Always run the release checklist before merging.");
      const convId = "conv-r6a-mismatch";
      const rows0 = [{ step_index: 0, type: "USER_INPUT", status: "DONE", content: "turn 1" }];
      writeTranscriptRows(env, convId, rows0);
      expect(runHook(env, "PreInvocation", prePayload(env, convId, { initialNumSteps: 1 })).reason).toBe(
        "injected",
      );

      writeCfg(env, { authenticatedPrincipal: "other-principal" });
      const rows1 = [...rows0, ...makePair(1, "echo wrong-principal-1", "wp-1")];
      writeTranscriptRows(env, convId, rows1);
      const mismatchPre = runHook(
        env,
        "PreInvocation",
        prePayload(env, convId, { invocationNum: 0, initialNumSteps: 3 }),
      );
      expect(mismatchPre.reason).toBe("superseded_notice:principal_mismatch");
      expect(mismatchPre.receiptIds).toEqual([]);

      const rows2 = [...rows1, ...makePair(3, "echo wrong-principal-2", "wp-2")];
      writeTranscriptRows(env, convId, rows2);
      const mismatchStop = runHook(env, "Stop", stopPayload(env, convId));
      expect(mismatchStop.receiptIds).toEqual([]);
      expect(readReceipts(env)).toEqual([]);

      // Restore principal: steps 2 and 4 are NOT retroactively minted; new step 6 IS minted.
      writeCfg(env, { authenticatedPrincipal: "owner" });
      expect(runHook(env, "Stop", stopPayload(env, convId)).receiptIds).toEqual([]);
      expect(readReceipts(env)).toEqual([]);

      writeTranscriptRows(env, convId, [...rows2, ...makePair(5, "echo owner-restored", "restored")]);
      const restoredStop = runHook(env, "Stop", stopPayload(env, convId));
      expect(restoredStop.receiptReason).toBe("minted");
      expect(readReceipts(env).map((r) => [r.eventId, r.command])).toEqual([
        [`agy:${convId}:6`, "echo owner-restored"],
      ]);
    }

    // 3) Revoked grant window: cursor advances on Stop/PreInvocation while revoked; re-granting never mints revoked-window commands.
    {
      const env = makeEnv("08c");
      seedRule(env, "r-revoke", "Always run the release checklist before merging.");
      const convId = "conv-r6a-revoke";
      const rows0 = [{ step_index: 0, type: "USER_INPUT", status: "DONE", content: "turn 1" }];
      writeTranscriptRows(env, convId, rows0);
      expect(runHook(env, "PreInvocation", prePayload(env, convId, { initialNumSteps: 1 })).reason).toBe(
        "injected",
      );

      revokeGrant(env);
      const rows1 = [...rows0, ...makePair(1, "echo while-revoked", "revoked-out")];
      writeTranscriptRows(env, convId, rows1);
      const revPre = runHook(
        env,
        "PreInvocation",
        prePayload(env, convId, { invocationNum: 0, initialNumSteps: 3 }),
      );
      expect(revPre.reason).toBe("superseded_notice:grant_revoked");
      expect(revPre.receiptIds).toEqual([]);
      const stAfterRev = loadAgyConversationState(env.state, convId);
      expect(stAfterRev.status === "ok" ? stAfterRev.state.scanFrom : -1).toBe(3);

      // Re-authorize the workspace with a fresh active grant generation; step 2 must stay unminted, new step 4 mints.
      withLearningStorage({ root: env.root, forbiddenRoots: [env.fakeTmp] }, () => {
        const ns = workspaceProjectNamespace(env.ws);
        const repo = new SqliteScientistRepository({
          dbPath: join(learningDir(env.ws), "notebook.sqlite"),
        });
        try {
          const existing = repo.getGrant(`grant-${ns}`)!;
          repo.putGrant({
            ...existing,
            generation: existing.generation + 1,
            state: "active",
            updatedAt: Date.now(),
          });
        } finally {
          repo.close();
        }
      });
      expect(runHook(env, "Stop", stopPayload(env, convId)).receiptIds).toEqual([]);
      expect(readReceipts(env)).toEqual([]);

      writeTranscriptRows(env, convId, [...rows1, ...makePair(3, "echo after-regrant", "regrant-out")]);
      const afterRegrant = runHook(env, "Stop", stopPayload(env, convId));
      expect(afterRegrant.receiptReason).toBe("minted");
      expect(readReceipts(env).map((r) => [r.eventId, r.command])).toEqual([
        [`agy:${convId}:4`, "echo after-regrant"],
      ]);
    }
  });
});
