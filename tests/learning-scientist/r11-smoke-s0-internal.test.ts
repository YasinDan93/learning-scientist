// Self-written tests for r11 smoke S0 (handoff gate #7 + boundary hardening).
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { loadCodexHookConfig, runCodexHookEntry } from "../../src/learning-scientist/host/codex/hook-entry.ts";
import { createCodexHookRuntime } from "../../src/learning-scientist/host/codex/hook-runtime.ts";
import { replayCodexHookEvents } from "../../src/learning-scientist/host/codex/replay.ts";
import { codexOutputExcerpt, mapCodexPostToolUse } from "../../src/learning-scientist/host/codex/tool-event-mapper.ts";
import { assessCodexVersion } from "../../src/learning-scientist/host/codex/version-matrix.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { loadM2Sidecar } from "../../src/learning-scientist/session/sidecar.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";
import { removeDirWithRetry } from "./helpers.ts";

const SUPPORTED = "0.174.0-alpha.17";
const SID = "019a0000-0000-7000-8000-00000000a001";
const TID = "019a0000-0000-7000-8000-00000000b001";
const CALL = "InternalCall000000000000000001";
const REPLAY_BIN = resolve(import.meta.dir, "../../src/learning-scientist/host/codex/replay.ts");
const ONE_TRY = { attempts: 1, delayMs: 0 };

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) {
    const dir = cleanupDirs.pop()!;
    try {
      chmodSync(dir, 0o700);
    } catch {
      // ignore
    }
    removeDirWithRetry(dir);
  }
});

interface Sandbox {
  root: string;
  ws: string;
  home: string;
  sessions: string;
  fakeTmp: string;
  cfg: string;
  audit: string;
  roots: string[];
}

function makeSandbox(tag: string): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `s0-int-${tag}-`)));
  cleanupDirs.push(root);
  const ws = join(root, "ws");
  const home = join(root, "codex-home");
  const sessions = join(home, "sessions/2026/12/08");
  const fakeTmp = join(root, "sandbox-tmp");
  for (const dir of [ws, sessions, fakeTmp]) mkdirSync(dir, { recursive: true });
  const s: Sandbox = {
    root,
    ws,
    home,
    sessions,
    fakeTmp,
    cfg: join(root, "hook.json"),
    audit: join(root, "audit.jsonl"),
    roots: [fakeTmp],
  };
  writeCfg(s);
  return s;
}

function writeCfg(s: Sandbox, over: Record<string, unknown> = {}, path = s.cfg): void {
  const merged: Record<string, unknown> = {
    schemaVersion: 1,
    workspace: s.ws,
    authenticatedPrincipal: "owner",
    codexHome: s.home,
    codexVersion: SUPPORTED,
    auditLog: s.audit,
    ...over,
  };
  for (const key of Object.keys(merged)) {
    if (merged[key] === undefined) delete merged[key];
  }
  writeFileSync(path, JSON.stringify(merged));
}

function seedRule(workspace: string, principal = "owner"): void {
  const caps = createTrustedHostCapabilities({ workspace, authenticatedPrincipal: principal });
  const res = caps.userTurn.recordUserDecision({
    eventId: "seed-int-1",
    claimKey: "smoke.internal.rule",
    summary: "NOTE_BODY_SECRET verify deploy manifest before release.",
    conditions: "Within this project.",
    tags: ["deploy", "manifest", "release"],
  });
  expect(res.accepted).toBe(true);
}

function makePromptEvent(ws: string, prompt: string, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: SID,
    turn_id: TID,
    transcript_path: null,
    cwd: ws,
    hook_event_name: "UserPromptSubmit",
    model: "synthetic-model",
    permission_mode: "bypassPermissions",
    prompt,
    ...over,
  });
}

function makePostEvent(s: Sandbox, over: Record<string, unknown> = {}): string {
  return JSON.stringify({
    session_id: SID,
    turn_id: TID,
    transcript_path: join(s.sessions, "rollout.jsonl"),
    cwd: s.ws,
    hook_event_name: "PostToolUse",
    model: "synthetic-model",
    permission_mode: "bypassPermissions",
    tool_name: "Bash",
    tool_input: { command: "echo run-ok" },
    tool_response: "Process exited with code 0",
    tool_use_id: CALL,
    ...over,
  });
}

function makeCompletedLine(
  over: {
    threadId?: string;
    turnId?: string;
    callId?: string;
    command?: unknown;
    status?: unknown;
    exitCode?: unknown;
    output?: unknown;
  } = {},
): string {
  return JSON.stringify({
    timestamp: "2026-12-08T00:00:04.000Z",
    type: "event_msg",
    ordinal: 4,
    payload: {
      type: "item_completed",
      thread_id: over.threadId ?? SID,
      turn_id: over.turnId ?? TID,
      item: {
        type: "CommandExecution",
        id: over.callId ?? CALL,
        command: "command" in over ? over.command : ["/bin/zsh", "-lc", "echo run-ok"],
        status: "status" in over ? over.status : "completed",
        aggregated_output: "output" in over ? over.output : "run-ok\n",
        exit_code: "exitCode" in over ? over.exitCode : 0,
      },
    },
  });
}

describe("r11 smoke S0 self-written tests (handoff gate #7 & boundary hardening)", () => {
  test("Gate 7.1: invalid config placement/symlinks/size fail closed without writing audit log; sibling prefixes and unwritable audit degrade safely", () => {
    const s = makeSandbox("cfg-trust");
    seedRule(s.ws);

    // Config inside workspace or forbidden root -> config_invalid, zero audit log written.
    const cfgInWs = join(s.ws, "hook.json");
    writeCfg(s, {}, cfgInWs);
    const rWs = runCodexHookEntry({
      argv: ["--config", cfgInWs],
      stdinText: makePromptEvent(s.ws, "deploy manifest release"),
      forbiddenRoots: s.roots,
    });
    expect([rWs.exitCode, rWs.stdout, rWs.stderr, rWs.reason]).toEqual([0, "", "", "config_invalid"]);
    expect(existsSync(s.audit)).toBe(false);

    const cfgInTmp = join(s.fakeTmp, "hook.json");
    writeCfg(s, {}, cfgInTmp);
    const rTmp = runCodexHookEntry({
      argv: ["--config", cfgInTmp],
      stdinText: makePromptEvent(s.ws, "deploy manifest release"),
      forbiddenRoots: s.roots,
    });
    expect(rTmp.reason).toBe("config_invalid");
    expect(existsSync(s.audit)).toBe(false);

    // Config symlink into workspace, audit log symlink (live/dangling), and oversized (>64 KiB) config -> config_invalid.
    const cfgLinkToWs = join(s.root, "link-to-ws.json");
    symlinkSync(cfgInWs, cfgLinkToWs);
    expect(loadCodexHookConfig(cfgLinkToWs, s.roots)).toEqual({ ok: false, reason: "config_invalid" });

    const auditTarget = join(s.root, "real-audit.jsonl");
    writeFileSync(auditTarget, "");
    const auditLink = join(s.root, "audit-link.jsonl");
    symlinkSync(auditTarget, auditLink);
    writeCfg(s, { auditLog: auditLink });
    expect(loadCodexHookConfig(s.cfg, s.roots)).toEqual({ ok: false, reason: "config_invalid" });

    const danglingAuditLink = join(s.root, "dangling-audit.jsonl");
    symlinkSync(join(s.root, "missing-audit.jsonl"), danglingAuditLink);
    writeCfg(s, { auditLog: danglingAuditLink });
    expect(loadCodexHookConfig(s.cfg, s.roots)).toEqual({ ok: false, reason: "config_invalid" });

    const bigCfg = join(s.root, "big.json");
    writeFileSync(bigCfg, `${" ".repeat(64 * 1024 + 10)}{}`);
    expect(loadCodexHookConfig(bigCfg, s.roots)).toEqual({ ok: false, reason: "config_invalid" });

    // Sibling prefix dirs are legitimately outside forbidden roots.
    const siblingHome = join(s.root, "sandbox-tmp-extra");
    mkdirSync(siblingHome, { recursive: true });
    writeCfg(s, { codexHome: siblingHome });
    expect(loadCodexHookConfig(s.cfg, s.roots).ok).toBe(true);

    // Read-only audit file: write failure ignored without affecting delivery (A-1).
    const roAudit = join(s.root, "ro-audit.jsonl");
    writeFileSync(roAudit, "");
    chmodSync(roAudit, 0o444);
    writeCfg(s, { auditLog: roAudit });
    const rInject = runCodexHookEntry({
      argv: ["--config", s.cfg],
      stdinText: makePromptEvent(s.ws, "deploy manifest release"),
      forbiddenRoots: s.roots,
    });
    expect(rInject.reason).toBe("injected");
    expect(rInject.stdout.length).toBeGreaterThan(0);
    chmodSync(roAudit, 0o644);
  });

  test("Gate 7.2: transcript symlink escapes, boundary paths, duplicate/malformed items, and empty-sqlite no-provision checks", () => {
    const s = makeSandbox("transcript");

    // Empty sqlite file without grant must return no_authorized_notebook and never provision a grant.
    const dbDir = join(s.ws, ".learning-scientist");
    mkdirSync(dbDir, { recursive: true });
    const emptyRepo = new SqliteScientistRepository({ dbPath: join(dbDir, "notebook.sqlite") });
    emptyRepo.close();
    const rolloutPath = join(s.sessions, "rollout.jsonl");
    writeFileSync(rolloutPath, `${makeCompletedLine()}\n`);

    const onEmptySqlite = runCodexHookEntry({
      argv: ["--config", s.cfg],
      stdinText: makePostEvent(s),
      forbiddenRoots: s.roots,
      transcriptRetry: ONE_TRY,
    });
    expect(onEmptySqlite.reason).toBe("no_authorized_notebook");
    expect(onEmptySqlite.receiptId).toBeNull();
    expect(loadM2Sidecar(s.ws).executionReceipts ?? []).toEqual([]);

    seedRule(s.ws);
    const mapCtx = { workspace: s.ws, codexHome: s.home, forbiddenRoots: s.roots, transcriptRetry: ONE_TRY };

    // Symlink escaping CODEX_HOME, symlink planted in workspace, equal to CODEX_HOME, sibling prefix -> transcript_untrusted.
    const outsideFile = join(s.root, "outside.jsonl");
    writeFileSync(outsideFile, `${makeCompletedLine()}\n`);
    const escapeLink = join(s.sessions, "escape.jsonl");
    symlinkSync(outsideFile, escapeLink);
    const wsLink = join(s.ws, "planted.jsonl");
    symlinkSync(rolloutPath, wsLink);
    const siblingHome = `${s.home}-sibling`;
    mkdirSync(siblingHome, { recursive: true });
    const siblingRollout = join(siblingHome, "rollout.jsonl");
    writeFileSync(siblingRollout, `${makeCompletedLine()}\n`);

    for (const badPath of [escapeLink, wsLink, s.home, siblingRollout]) {
      expect(mapCodexPostToolUse(makePostEvent(s, { transcript_path: badPath }), mapCtx)).toEqual({
        ok: false,
        reason: "transcript_untrusted",
      });
    }

    // Directory inside CODEX_HOME or relative path -> transcript_unavailable.
    for (const unavailPath of [s.sessions, "rollout.jsonl"]) {
      expect(mapCodexPostToolUse(makePostEvent(s, { transcript_path: unavailPath }), mapCtx)).toEqual({
        ok: false,
        reason: "transcript_unavailable",
      });
    }

    // Corrupt lines skipped + identical duplicate item_completed accepted.
    writeFileSync(rolloutPath, `{corrupt\n\n${makeCompletedLine()}\n${makeCompletedLine()}\n`);
    expect(mapCodexPostToolUse(makePostEvent(s), mapCtx).ok).toBe(true);

    // Wrong turn_id or non-integer exit_code -> tool_result_unavailable.
    writeFileSync(rolloutPath, `${makeCompletedLine({ turnId: "other-turn" })}\n`);
    expect(mapCodexPostToolUse(makePostEvent(s), mapCtx)).toEqual({ ok: false, reason: "tool_result_unavailable" });
    writeFileSync(rolloutPath, `${makeCompletedLine({ exitCode: 1.5 })}\n`);
    expect(mapCodexPostToolUse(makePostEvent(s), mapCtx)).toEqual({ ok: false, reason: "tool_result_unavailable" });
  });

  test("Gate 7.3: PostToolUse replay idempotency/conflict, 4-byte emoji excerpt boundary, and replay CLI contract", () => {
    const s = makeSandbox("replay-retry");
    seedRule(s.ws);

    const emojiStr = `a${"😀".repeat(600)}`;
    const excerpt = codexOutputExcerpt(emojiStr);
    expect(Buffer.byteLength(excerpt, "utf8")).toBe(2045);
    expect(emojiStr.startsWith(excerpt)).toBe(true);

    const rolloutPath = join(s.sessions, "rollout.jsonl");
    writeFileSync(rolloutPath, `${makeCompletedLine({ output: "first-output\n" })}\n`);
    const postEvent = makePostEvent(s);
    const first = replayCodexHookEvents({
      configPath: s.cfg,
      events: [postEvent, postEvent],
      forbiddenRoots: s.roots,
      transcriptRetry: ONE_TRY,
    });
    expect(first.map((x) => x.reason)).toEqual(["minted", "already_minted"]);
    expect(first[0]!.receiptId).toBe(`receipt-codex:${SID}:${TID}:${CALL}`);
    expect(first[1]!.receiptId).toBe(first[0]!.receiptId);

    // Mutate transcript output and replay -> receipt_event_conflict; original receipt kept intact.
    writeFileSync(rolloutPath, `${makeCompletedLine({ output: "changed-output\n" })}\n`);
    const conflict = replayCodexHookEvents({
      configPath: s.cfg,
      events: [postEvent],
      forbiddenRoots: s.roots,
      transcriptRetry: ONE_TRY,
    });
    expect(conflict[0]!.reason).toBe("receipt_event_conflict");
    expect(conflict[0]!.receiptId).toBeNull();
    const stored = (loadM2Sidecar(s.ws).executionReceipts ?? []).find((r) => r.receiptId === first[0]!.receiptId);
    expect(stored?.outputExcerpt).toBe("first-output\n");

    // Replay CLI: malformed args -> non-0 + stderr usage; valid pair -> exit 0 JSONL without raw stdout.
    const badCli = spawnSync(process.execPath, [REPLAY_BIN, "--config", s.cfg], { encoding: "utf8", timeout: 120_000 });
    expect(badCli.status).not.toBe(0);
    expect(badCli.stderr.length).toBeGreaterThan(0);

    const eventsFile = join(s.root, "events.jsonl");
    writeFileSync(eventsFile, `\n${postEvent}\n   \n{bad-json\n`);
    const okCli = spawnSync(process.execPath, [REPLAY_BIN, "--events", eventsFile, "--config", s.cfg], {
      encoding: "utf8",
      timeout: 120_000,
      env: { ...process.env, TMPDIR: tmpdir() },
    });
    expect(okCli.status).toBe(0);
    expect(okCli.stderr).toBe("");
    const cliLines = okCli.stdout.trim().split("\n").map((l) => JSON.parse(l));
    expect(cliLines.length).toBe(2);
    expect(cliLines.map((x) => x.reason)).toEqual(["config_invalid", "config_invalid"]);
    expect("stdout" in cliLines[0]).toBe(false);
  });

  test("Gate 7.4: audit log strict schema/redaction, symlink workspace verbatim preservation, and byte-identical prompt injection", () => {
    const s = makeSandbox("audit-verbatim");
    const wsLink = join(s.root, "ws-alias");
    symlinkSync(s.ws, wsLink);
    seedRule(wsLink);
    writeCfg(s, { workspace: wsLink });
    const loaded = loadCodexHookConfig(s.cfg, s.roots);
    expect(loaded.ok).toBe(true);
    if (loaded.ok) expect(loaded.config.workspace).toBe(wsLink);

    const promptSecret = "PROMPT_SECRET deploy manifest release";
    const cmdSecret = "echo CMD_SECRET_VALUE";
    const outSecret = "OUTPUT_SECRET_VALUE\n";
    writeFileSync(
      join(s.sessions, "rollout.jsonl"),
      `${makeCompletedLine({ command: ["/bin/zsh", "-lc", cmdSecret], output: outSecret })}\n`,
    );

    const promptPayload = makePromptEvent(wsLink, promptSecret);
    const fixedNow = 1796736000000;
    const directOut = createCodexHookRuntime({
      workspace: wsLink,
      authenticatedPrincipal: "owner",
      versionAssessment: assessCodexVersion(SUPPORTED),
      now: () => fixedNow,
    }).onUserPromptSubmit(promptPayload);

    const entryOut = runCodexHookEntry({
      argv: ["--config", s.cfg],
      stdinText: promptPayload,
      forbiddenRoots: s.roots,
      now: () => fixedNow,
    });
    expect(entryOut.reason).toBe("injected");
    expect(entryOut.stdout).toBe(directOut.emission.stdout);

    const toolOut = runCodexHookEntry({
      argv: ["--config", s.cfg],
      stdinText: makePostEvent(s, {
        cwd: wsLink,
        tool_input: { command: cmdSecret },
        tool_response: `Process exited with code 0 ${outSecret}`,
      }),
      forbiddenRoots: s.roots,
      transcriptRetry: ONE_TRY,
      now: () => fixedNow + 1000,
    });
    expect(toolOut.reason).toBe("minted");

    const stopOut = runCodexHookEntry({
      argv: ["--config", s.cfg],
      stdinText: JSON.stringify({
        hook_event_name: "Stop",
        session_id: "bad:colon:secret",
        turn_id: "has\nnewline",
        tool_use_id: "also:bad",
      }),
      forbiddenRoots: s.roots,
      now: () => fixedNow + 2000,
    });
    expect(stopOut.reason).toBe("unsupported_event");

    const rawAudit = readFileSync(s.audit, "utf8");
    for (const secret of ["PROMPT_SECRET", "CMD_SECRET_VALUE", "OUTPUT_SECRET_VALUE", "NOTE_BODY_SECRET", "bad:colon:secret"]) {
      expect(rawAudit.includes(secret)).toBe(false);
    }

    const auditLines = rawAudit.trim().split("\n").map((l) => JSON.parse(l));
    expect(auditLines.length).toBe(3);
    const exactKeys = ["callId", "deliveryId", "event", "reason", "receiptId", "sessionId", "stdoutBytes", "ts", "turnId"];
    for (const entry of auditLines) expect(Object.keys(entry).sort()).toEqual(exactKeys);
    expect(auditLines[0].stdoutBytes).toBe(Buffer.byteLength(entryOut.stdout, "utf8"));
    expect(auditLines[1].stdoutBytes).toBe(0);
    expect([auditLines[2].sessionId, auditLines[2].turnId, auditLines[2].callId]).toEqual([null, null, null]);
  });
});
