import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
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
import { pathToFileURL } from "node:url";

import { runClaudeHookEntry } from "../../src/learning-scientist/host/claude-code/hook-entry.ts";
import { parseClaudeFailureError } from "../../src/learning-scientist/host/claude-code/tool-event-mapper.ts";
import { openWorkspaceKernel } from "../../src/learning-scientist/host/learning-session.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { loadM2Sidecar, m2SidecarPath } from "../../src/learning-scientist/session/sidecar.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { removeDirWithRetry } from "./helpers.ts";

const ROOT = resolve(import.meta.dir, "../..");
const CC = join(ROOT, "src/learning-scientist/host/claude-code");
const SUPPORTED = "2.1.340";
const SID = "sess-h1-int-01";
const PID = "prompt-h1-int-01";

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) removeDirWithRetry(dirs.pop()!);
});

interface TestEnv {
  readonly root: string;
  readonly ws: string;
  readonly fakeTmp: string;
  readonly cfg: string;
  readonly audit: string;
}

function makeEnv(tag: string, cfgOver: Record<string, unknown> = {}): TestEnv {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `r11-h1-int-${tag}-`)));
  dirs.push(root);
  const ws = join(root, "ws");
  const fakeTmp = join(root, "sandbox-tmp");
  mkdirSync(ws, { recursive: true });
  mkdirSync(fakeTmp, { recursive: true });
  const cfg = join(root, "hook.json");
  const audit = join(root, "audit.jsonl");
  writeFileSync(
    cfg,
    JSON.stringify({
      schemaVersion: 1,
      workspace: ws,
      authenticatedPrincipal: "owner",
      claudeCodeVersion: SUPPORTED,
      auditLog: audit,
      ...cfgOver,
    }),
  );
  return { root, ws, fakeTmp, cfg, audit };
}

function seed(e: TestEnv): void {
  withLearningStorage({ root: e.root, forbiddenRoots: [e.fakeTmp] }, () => {
    const r = createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" }).userTurn.recordUserDecision({
      eventId: "seed-1",
      claimKey: "rule:deploy",
      summary: "Always run smoke verification before tagging.",
      conditions: "Within this project.",
      tags: ["smoke", "tagging", "发布"],
    });
    expect(r.accepted).toBe(true);
  });
}

function invoke(e: TestEnv, stdinText: unknown, argv: readonly string[] = ["--config", e.cfg]) {
  return runClaudeHookEntry({
    argv,
    stdinText,
    forbiddenRoots: [e.fakeTmp],
    env: { LEARNING_SCIENTIST_HOME: e.root },
  });
}

describe("r11 H1 internal verification", () => {
  test("Gate 7.1: Exit code N parsing boundaries (1, 255, 0, 256, leading zero, CR, whitespace, no newline) and tool_response ignored on failure", () => {
    // Valid boundaries including no newline and multiline output.
    expect(parseClaudeFailureError("Exit code 1")).toEqual({ ok: true, exitCode: 1, output: "" });
    expect(parseClaudeFailureError("Exit code 255")).toEqual({ ok: true, exitCode: 255, output: "" });
    expect(parseClaudeFailureError("Exit code 1\nfirst\nsecond")).toEqual({ ok: true, exitCode: 1, output: "first\nsecond" });
    expect(parseClaudeFailureError("Exit code 255\ndone")).toEqual({ ok: true, exitCode: 255, output: "done" });

    // Rejected boundaries.
    const invalid = [
      "Exit code 0",
      "Exit code 0\nx",
      "Exit code 256",
      "Exit code 256\nx",
      "Exit code 01\nx",
      "Exit code 003\nx",
      "Exit code +1\nx",
      "Exit code -1\nx",
      "Exit code 3\r\nx",
      "Exit code 3\r",
      "Exit code  3\nx",
      "Exit code 3 \nx",
      " Exit code 3\nx",
      "Exit code 3\t\nx",
      "Exit code \nx",
      "Exit code 3a\nx",
      "exit code 3\nx",
      "",
      null,
      123,
    ];
    for (const bad of invalid) {
      expect(parseClaudeFailureError(bad)).toEqual({ ok: false });
    }

    // PostToolUseFailure MUST ignore any tool_response payload.
    const e = makeEnv("fail-ignore-resp");
    seed(e);
    const badWithResp = invoke(
      e,
      JSON.stringify({
        hook_event_name: "PostToolUseFailure",
        session_id: SID,
        prompt_id: PID,
        cwd: e.ws,
        tool_name: "Bash",
        tool_use_id: "call_ign_1",
        tool_input: { command: "false" },
        tool_response: { stdout: "fake-ok", stderr: "", interrupted: false },
        error: "Timed out",
        is_interrupt: false,
      }),
    );
    expect(badWithResp.reason).toBe("exit_code_unavailable");
    expect(badWithResp.receiptId).toBe(null);

    const okWithResp = invoke(
      e,
      JSON.stringify({
        hook_event_name: "PostToolUseFailure",
        session_id: SID,
        prompt_id: PID,
        cwd: e.ws,
        tool_name: "Bash",
        tool_use_id: "call_ign_2",
        tool_input: { command: "exit 255" },
        tool_response: { stdout: "SHOULD-BE-IGNORED", stderr: "", interrupted: false },
        error: "Exit code 255\nactual-failure-body",
        is_interrupt: false,
      }),
    );
    expect(okWithResp.reason).toBe("minted");
    const receipts = loadM2Sidecar(e.ws).executionReceipts ?? [];
    expect(receipts.length).toBe(1);
    expect(receipts[0]!.exitCode).toBe(255);
    expect(receipts[0]!.outputExcerpt).toBe("actual-failure-body");
  });

  test("Gate 7.2: output excerpt joins stdout+stderr on PostToolUse and truncates cleanly at multi-byte UTF-8 boundary", () => {
    const e = makeEnv("utf8-trunc");
    seed(e);
    const rOk = invoke(
      e,
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: SID,
        prompt_id: PID,
        cwd: e.ws,
        tool_name: "Bash",
        tool_use_id: "call_utf8_1",
        tool_input: { command: "echo utf8" },
        tool_response: {
          stdout: "A" + "汉".repeat(700),
          stderr: "尾",
          interrupted: false,
        },
      }),
    );
    expect(rOk.reason).toBe("minted");

    const rJoin = invoke(
      e,
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: SID,
        prompt_id: PID,
        cwd: e.ws,
        tool_name: "Bash",
        tool_use_id: "call_utf8_2",
        tool_input: { command: "echo join" },
        tool_response: { stdout: "out-line", stderr: "err-line", interrupted: false },
      }),
    );
    expect(rJoin.reason).toBe("minted");

    const rFail = invoke(
      e,
      JSON.stringify({
        hook_event_name: "PostToolUseFailure",
        session_id: SID,
        prompt_id: PID,
        cwd: e.ws,
        tool_name: "Bash",
        tool_use_id: "call_utf8_3",
        tool_input: { command: "exit 1" },
        error: `Exit code 1\n${"😀".repeat(600)}`,
        is_interrupt: false,
      }),
    );
    expect(rFail.reason).toBe("minted");

    const rs = loadM2Sidecar(e.ws).executionReceipts ?? [];
    expect(rs.length).toBe(3);
    // 1 byte 'A' + 682 * 3 = 2047 bytes <= 2048 (no cut inside 3-byte char).
    expect(Buffer.byteLength(rs[0]!.outputExcerpt, "utf8")).toBe(2047);
    expect(rs[0]!.outputExcerpt).toBe("A" + "汉".repeat(682));
    // stdout + "\n" + stderr when both non-empty.
    expect(rs[1]!.outputExcerpt).toBe("out-line\nerr-line");
    // 512 * 4 = 2048 bytes (exact 4-byte emoji boundary, no lone surrogate).
    expect(Buffer.byteLength(rs[2]!.outputExcerpt, "utf8")).toBe(2048);
    expect(rs[2]!.outputExcerpt).toBe("😀".repeat(512));
  });

  test("Gate 7.3: rejected tool events (including revoked grant and wrong principal) do not alter sidecar bytes", () => {
    const e = makeEnv("sidecar-immutable");
    seed(e);
    const sidecarFile = m2SidecarPath(e.ws);
    expect(existsSync(sidecarFile)).toBe(true);
    const beforeBytes = readFileSync(sidecarFile);

    const rejectedPayloads = [
      { hook_event_name: "PostToolUse", session_id: SID, prompt_id: PID, cwd: e.ws, tool_name: "Read", tool_use_id: "c1", tool_input: { command: "ls" }, tool_response: { stdout: "", stderr: "", interrupted: false } },
      { hook_event_name: "PostToolUse", session_id: SID, prompt_id: PID, cwd: e.ws, tool_name: "Bash", tool_use_id: "c2", tool_input: { command: "ls", run_in_background: true }, tool_response: { stdout: "", stderr: "", interrupted: false } },
      { hook_event_name: "PostToolUse", session_id: SID, prompt_id: PID, cwd: e.ws, tool_name: "Bash", tool_use_id: "c3", tool_input: { command: "ls" }, tool_response: { stdout: "", stderr: "", interrupted: true } },
      { hook_event_name: "PostToolUseFailure", session_id: SID, prompt_id: PID, cwd: e.ws, tool_name: "Bash", tool_use_id: "c4", tool_input: { command: "ls" }, error: "Exit code 0\nx", is_interrupt: false },
      { hook_event_name: "PostToolUse", session_id: SID, prompt_id: PID, cwd: e.root, tool_name: "Bash", tool_use_id: "c5", tool_input: { command: "ls" }, tool_response: { stdout: "", stderr: "", interrupted: false } },
    ];
    for (const p of rejectedPayloads) {
      const r = invoke(e, JSON.stringify(p));
      expect(r.receiptId).toBe(null);
    }

    // Wrong principal on active grant -> principal_mismatch.
    const wrongPrincipalCfg = join(e.root, "wrong-principal.json");
    writeFileSync(
      wrongPrincipalCfg,
      JSON.stringify({
        schemaVersion: 1,
        workspace: e.ws,
        authenticatedPrincipal: "mallory",
        claudeCodeVersion: SUPPORTED,
      }),
    );
    const rPrincipal = invoke(
      e,
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: SID,
        prompt_id: PID,
        cwd: e.ws,
        tool_name: "Bash",
        tool_use_id: "c6",
        tool_input: { command: "echo hi" },
        tool_response: { stdout: "hi", stderr: "", interrupted: false },
      }),
      ["--config", wrongPrincipalCfg],
    );
    expect(rPrincipal.reason).toBe("principal_mismatch");
    expect(rPrincipal.receiptId).toBe(null);

    // Revoked grant -> grant_revoked (and principal_mismatch when principal also differs).
    const h = openWorkspaceKernel(e.ws, { requireExistingGrant: true });
    try {
      h.repo.revokeGrant(h.grant.grantId, Date.now());
    } finally {
      h.close();
    }
    const rRevoked = invoke(
      e,
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: SID,
        prompt_id: PID,
        cwd: e.ws,
        tool_name: "Bash",
        tool_use_id: "c7",
        tool_input: { command: "echo hi" },
        tool_response: { stdout: "hi", stderr: "", interrupted: false },
      }),
    );
    expect(rRevoked.reason).toBe("grant_revoked");
    expect(rRevoked.receiptId).toBe(null);

    const afterBytes = readFileSync(sidecarFile);
    expect(afterBytes.equals(beforeBytes)).toBe(true);
  });

  test("Gate 7.4: retrying same prompt_id produces byte-for-byte identical stdout, and Chinese prompts recall rules", () => {
    const e = makeEnv("retry-parity");
    seed(e);
    const payload = JSON.stringify({
      hook_event_name: "UserPromptSubmit",
      session_id: SID,
      prompt_id: PID,
      cwd: e.ws,
      prompt: "Before tagging a release, what smoke check is required?",
    });
    const r1 = invoke(e, payload);
    const r2 = invoke(e, payload);
    expect(r1.reason).toBe("injected");
    expect(r2.reason).toBe("injected");
    expect(r2.stdout).toBe(r1.stdout);
    expect(r2.deliveryId).toBe(r1.deliveryId);

    // Chinese prompt recalls Chinese-tagged rule via recallTagsForPrompt.
    const zh = invoke(
      e,
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: SID,
        prompt_id: "prompt-h1-zh-02",
        cwd: e.ws,
        prompt: "发布前要注意什么？",
      }),
    );
    expect(zh.reason).toBe("injected");
    expect(JSON.parse(zh.stdout).hookSpecificOutput.additionalContext).toContain("Always run smoke verification");
  });

  test("Gate 7.5: audit lines exclude prompt/command/output, reject symlink auditLog, and handle >1 MiB stdin", () => {
    const e = makeEnv("audit-hygiene");
    seed(e);

    const secretPrompt = "TOP-SECRET-PROMPT-9911 smoke tagging";
    const secretCmd = "echo TOP-SECRET-CMD-9911";
    const secretOut = "TOP-SECRET-OUT-9911";
    invoke(
      e,
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: SID,
        prompt_id: PID,
        cwd: e.ws,
        prompt: secretPrompt,
      }),
    );
    invoke(
      e,
      JSON.stringify({
        hook_event_name: "PostToolUse",
        session_id: SID,
        prompt_id: PID,
        cwd: e.ws,
        tool_name: "Bash",
        tool_use_id: "call_sec_1",
        tool_input: { command: secretCmd },
        tool_response: { stdout: secretOut, stderr: "", interrupted: false },
      }),
    );
    const huge = invoke(e, "X".repeat(1024 * 1024 + 16));
    expect(huge.reason).toBe("stdin_too_large");
    expect(huge.stdout).toBe("");

    const rawAudit = readFileSync(e.audit, "utf8");
    expect(rawAudit.includes(secretPrompt)).toBe(false);
    expect(rawAudit.includes(secretCmd)).toBe(false);
    expect(rawAudit.includes(secretOut)).toBe(false);
    expect(rawAudit.includes("XXXX")).toBe(false);
    const parsedLines = rawAudit
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(parsedLines.length).toBe(3);
    for (const line of parsedLines) {
      expect(Object.keys(line).sort()).toEqual([
        "callId",
        "deliveryId",
        "event",
        "host",
        "promptId",
        "reason",
        "receiptId",
        "sessionId",
        "stdoutBytes",
        "ts",
      ]);
      expect(line.host).toBe("claude_code");
    }

    // Symlink auditLog must be rejected as config_invalid without writing through the symlink.
    const realTarget = join(e.root, "real-target.jsonl");
    writeFileSync(realTarget, "");
    const linkAudit = join(e.root, "link-audit.jsonl");
    symlinkSync(realTarget, linkAudit);
    const symCfg = join(e.root, "sym-hook.json");
    writeFileSync(
      symCfg,
      JSON.stringify({
        schemaVersion: 1,
        workspace: e.ws,
        authenticatedPrincipal: "owner",
        claudeCodeVersion: SUPPORTED,
        auditLog: linkAudit,
      }),
    );
    const rSym = invoke(e, "{}", ["--config", symCfg]);
    expect(rSym.reason).toBe("config_invalid");
    expect(readFileSync(realTarget, "utf8")).toBe("");
  });

  test("Gate 7.6: all 5 Claude Code hook modules load cleanly under Node --experimental-strip-types", () => {
    const files = ["version-matrix.ts", "tool-event-mapper.ts", "hook-runtime.ts", "hook-entry.ts", "hook-bin.ts"];
    for (const f of files) {
      const p = spawnSync(
        "node",
        ["--experimental-strip-types", "--no-warnings", "-e", `import(${JSON.stringify(pathToFileURL(join(CC, f)).href)}).then(()=>process.exit(0),()=>process.exit(3))`],
        { encoding: "utf8", env: { ...process.env, LEARNING_SCIENTIST_HOME: tmpdir() } },
      );
      expect(p.status).toBe(0);
    }
  });
});
