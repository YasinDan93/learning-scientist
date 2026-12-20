// r11 M-b self-written internal boundary tests (handoff gate #8).
// Never touches real ~/.learning-scientist; all configs/roots live in temp dirs with injected forbidden roots.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  readdirSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { createCodexHookRuntime } from "../../src/learning-scientist/host/codex/hook-runtime.ts";
import { openWorkspaceKernel } from "../../src/learning-scientist/host/learning-session.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { loadLearningMcpConfig } from "../../src/learning-scientist/mcp/config.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { NO_AUTHORIZED_NOTEBOOK_HINT } from "../../src/learning-scientist/mcp/tools.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { migrateWorkspaceStorage } from "../../src/learning-scientist/session/storage-migration.ts";
import { removeDirWithRetry } from "./helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BIN_PATH = join(REPO_ROOT, "src/learning-scientist/mcp/bin.ts");

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) {
    removeDirWithRetry(cleanupDirs.pop()!);
  }
});

interface Sandbox {
  readonly base: string;
  readonly ws: string;
  readonly fakeTmp: string;
  readonly root: string;
  readonly cfg: string;
}

function makeSandbox(tag: string, configOverride: Record<string, unknown> = {}): Sandbox {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `r11-mb-int-${tag}-`)));
  cleanupDirs.push(base);
  const ws = join(base, "ws");
  const fakeTmp = join(base, "fake-tmp");
  const root = join(base, "home", ".learning-scientist");
  mkdirSync(ws);
  mkdirSync(fakeTmp);
  mkdirSync(join(root, "config"), { recursive: true });
  const cfg = join(root, "config", "mcp.json");
  writeFileSync(
    cfg,
    JSON.stringify({
      schemaVersion: 1,
      workspaces: [{ path: ws, authenticatedPrincipal: "owner" }],
      ...configOverride,
    }),
  );
  return { base, ws, fakeTmp, root, cfg };
}

function openClient(s: Sandbox, workspace: string = s.ws) {
  const srv = createLearningMcpServer({
    configPath: s.cfg,
    workspace,
    forbiddenRoots: [s.fakeTmp],
    env: { LEARNING_SCIENTIST_HOME: s.root },
  });
  let seq = 0;
  const rpc = (method: string, params?: unknown): any => {
    const out = srv.handleLine(
      JSON.stringify({ jsonrpc: "2.0", id: ++seq, method, ...(params !== undefined ? { params } : {}) }),
    );
    return out === null ? null : JSON.parse(out);
  };
  const callTool = (name: string, args?: unknown): any =>
    rpc("tools/call", args === undefined ? { name } : { name, arguments: args });
  return { srv, rpc, callTool };
}

const DEFAULT_FIELDS = new Set(["status=current", "validity=supported_in_context", "level=summary", "scope=project", "proof=user_decided"]);
const compactOfHook = (text: string): string =>
  [
    "Defaults unless marked: status=current, validity=supported_in_context, level=summary, scope=project, proof=user_decided.",
    ...text.split("\n").map((line) => {
      if (!line.startsWith("[status=")) return line;
      const parts = line.slice(1, -1).split(" | ");
      const get = (name: string) => parts.find((p) => p.startsWith(`${name}=`));
      const rest = parts.filter((p) => !DEFAULT_FIELDS.has(p) && !/^(claim|rev|date)=/.test(p));
      if (get("proof") === undefined) rest.push("proof=unrecorded");
      return `[${[get("claim")!.slice("claim=".length), get("rev"), get("date"), ...rest].filter(Boolean).join(" | ")}]`;
    }),
  ].join("\n");

describe("r11 M-b self-written internal boundary tests (handoff gate #8)", () => {
  test("Gate 8.1: none of the four tools ever provision on blank, revoked, or unavailable workspaces", () => {
    const s = makeSandbox("no-provision");
    const { callTool } = openClient(s);

    // Blank workspace: all four tools report no_authorized_notebook with bootstrap hint and leave workspace empty.
    const rRecall = callTool("ls_recall", { query: "cache keys?" }).result;
    expect(rRecall.isError).toBe(false);
    expect(rRecall.structuredContent).toEqual({
      status: "no_authorized_notebook",
      deliveryId: null,
      contextBytes: 0,
      hint: NO_AUTHORIZED_NOTEBOOK_HINT,
    });
    expect(rRecall.content).toEqual([{ type: "text", text: "" }]);

    const rStatus = callTool("ls_status", {}).result;
    expect(rStatus.isError).toBe(false);
    expect(rStatus.structuredContent).toEqual({ status: "no_authorized_notebook", hint: NO_AUTHORIZED_NOTEBOOK_HINT });
    expect(JSON.parse(rStatus.content[0].text)).toEqual({
      status: "no_authorized_notebook",
      hint: NO_AUTHORIZED_NOTEBOOK_HINT,
    });

    const rInspect = callTool("ls_inspect", { revisionId: "rev-any" }).result;
    expect(rInspect.isError).toBe(false);
    expect(rInspect.structuredContent).toEqual({ status: "no_authorized_notebook", hint: NO_AUTHORIZED_NOTEBOOK_HINT });

    const rPropose = callTool("ls_propose", { claimKey: "rule:x", summary: "do not provision" }).result;
    expect(rPropose.isError).toBe(false);
    expect(rPropose.structuredContent).toEqual({ status: "no_authorized_notebook", hint: NO_AUTHORIZED_NOTEBOOK_HINT });
    expect(NO_AUTHORIZED_NOTEBOOK_HINT).toContain(
      "learning-scientist remember --workspace <path> --principal <principal> --key <key> --summary <text> --apply",
    );
    expect(NO_AUTHORIZED_NOTEBOOK_HINT).toContain("interactive terminal");
    expect(readdirSync(s.ws)).toEqual([]);

    // Revoked grant: all four tools return grant_revoked and do not re-provision or write.
    const caps = createTrustedHostCapabilities({ workspace: s.ws, authenticatedPrincipal: "owner" });
    const rule = caps.userTurn.recordUserDecision({
      eventId: "seed-revoke",
      claimKey: "rule:cache",
      summary: "Use content hash.",
      conditions: "Always.",
      tags: ["cache"],
    });
    expect(rule.accepted).toBe(true);
    const h = openWorkspaceKernel(s.ws, { requireExistingGrant: true });
    try {
      h.repo.revokeGrant(h.grant.grantId, Date.now());
    } finally {
      h.close();
    }
    expect(callTool("ls_recall", { query: "cache" }).result.structuredContent.status).toBe("grant_revoked");
    expect(callTool("ls_status").result.structuredContent.status).toBe("grant_revoked");
    expect(callTool("ls_inspect", { revisionId: rule.revisionId! }).result.structuredContent.status).toBe("grant_revoked");
    expect(callTool("ls_propose", { claimKey: "rule:y", summary: "blocked" }).result.structuredContent.status).toBe(
      "grant_revoked",
    );

    // Migrated workspace whose external store is deleted -> unavailable:migrated_store_missing across all 4 tools.
    const sExt = makeSandbox("missing-ext", { storageRoot: undefined });
    writeFileSync(
      sExt.cfg,
      JSON.stringify({
        schemaVersion: 1,
        storageRoot: sExt.root,
        workspaces: [{ path: sExt.ws, authenticatedPrincipal: "owner" }],
      }),
    );
    withLearningStorage({ root: sExt.root, forbiddenRoots: [sExt.fakeTmp] }, () => {
      expect(migrateWorkspaceStorage({ workspace: sExt.ws }).status).toBe("adopted_empty");
    });
    rmSync(join(sExt.root, "workspaces"), { recursive: true, force: true });
    const extClient = openClient(sExt);
    expect(extClient.callTool("ls_recall", { query: "hi" }).result.structuredContent.status).toBe(
      "unavailable:migrated_store_missing",
    );
    expect(extClient.callTool("ls_status", {}).result.structuredContent.status).toBe(
      "unavailable:migrated_store_missing",
    );
    expect(extClient.callTool("ls_inspect", { revisionId: "rev-1" }).result.structuredContent.status).toBe(
      "unavailable:migrated_store_missing",
    );
    expect(extClient.callTool("ls_propose", { claimKey: "k", summary: "s" }).result.structuredContent.status).toBe(
      "unavailable:migrated_store_missing",
    );
  });

  test("Gate 8.2: unknown parameters (top-level & nested), bad types/bounds/enums, and invalid JSON-RPC ids are rejected", () => {
    const s = makeSandbox("param-rejection");
    const { srv, rpc, callTool } = openClient(s);

    const invalidCases: Array<[string, unknown]> = [
      ["ls_recall", { query: "" }],
      ["ls_recall", { query: "ok", extra: true }],
      ["ls_recall", null],
      ["ls_recall", ["query"]],
      ["ls_status", { decisionId: "" }],
      ["ls_status", { decisionId: "x".repeat(257) }],
      ["ls_status", { experienceRevisionId: "x".repeat(257) }],
      ["ls_status", { problemClassId: "x".repeat(129) }],
      ["ls_status", { workspace: s.ws }],
      ["ls_inspect", {}],
      ["ls_inspect", { revisionId: "" }],
      ["ls_inspect", { revisionId: "r".repeat(257) }],
      ["ls_inspect", { revisionId: "rev-1", principal: "owner" }],
      ["ls_propose", { claimKey: "", summary: "s" }],
      ["ls_propose", { claimKey: "k".repeat(257), summary: "s" }],
      ["ls_propose", { claimKey: "k", summary: "s".repeat(2049) }],
      ["ls_propose", { claimKey: "k", summary: "s", tags: ["x".repeat(65)] }],
      ["ls_propose", { claimKey: "k", summary: "s", tags: [""] }],
      [
        "ls_propose",
        {
          claimKey: "k",
          summary: "s",
          entryKind: "worked_error",
          workedError: { wrongJudgment: "a", rootCause: "b", checkCriterion: "c", extra: "bad" },
        },
      ],
      [
        "ls_propose",
        {
          claimKey: "k",
          summary: "s",
          entryKind: "principle_with_boundary",
          principle: { clue: "a", abstraction: "b", carryConditions: "c", failureBoundary: "d", verdict: "approved" },
        },
      ],
      ["ls_propose", { claimKey: "k", summary: "s", workedError: { wrongJudgment: "a", rootCause: "b" } }],
      ["ls_propose", { claimKey: "k", summary: "s", principle: { clue: "a", abstraction: "b", carryConditions: "c" } }],
    ];

    for (const [toolName, args] of invalidCases) {
      const resp = callTool(toolName, args);
      expect(resp.error).toBeDefined();
      expect(resp.error.code).toBe(-32602);
      expect(resp.error.message.startsWith("invalid_params:")).toBe(true);
    }

    // Invalid JSON-RPC request shapes and invalid ids -> -32600.
    expect(JSON.parse(srv.handleLine(JSON.stringify({ jsonrpc: "2.0", id: null, method: "ping" }))!)).toEqual({
      jsonrpc: "2.0",
      id: null,
      error: { code: -32600, message: "invalid_request" },
    });
    expect(JSON.parse(srv.handleLine(JSON.stringify({ jsonrpc: "2.0", id: true, method: "ping" }))!).error.code).toBe(
      -32600,
    );
    expect(JSON.parse(srv.handleLine("42")!).error.code).toBe(-32600);
    expect(rpc("tools/call", "not-an-object").error.code).toBe(-32602);

    // Symlink duplicate workspaces in config are rejected by realpath deduplication (POSIX).
    if (process.platform !== "win32") {
      const wsLink = join(s.base, "ws-alias");
      symlinkSync(s.ws, wsLink);
      const dupCfg = join(s.root, "config", "dup.json");
      writeFileSync(
        dupCfg,
        JSON.stringify({
          schemaVersion: 1,
          workspaces: [
            { path: s.ws, authenticatedPrincipal: "owner" },
            { path: wsLink, authenticatedPrincipal: "owner" },
          ],
        }),
      );
      expect(loadLearningMcpConfig(dupCfg, [s.fakeTmp]).ok).toBe(false);
    }
  });

  test("Gate 8.3: ls_recall matches Codex hook up to compact headers with rule + 1c checkpoint + refuted decision + 1d experience-state; ls_status returns experience only when both keys given", () => {
    const s = makeSandbox("full-parity");
    const caps = createTrustedHostCapabilities({ workspace: s.ws, authenticatedPrincipal: "owner" });

    const rule = caps.userTurn.recordUserDecision({
      eventId: "r-cache",
      claimKey: "rule:cache",
      summary: "Use content hash digests for cache keys.",
      conditions: "Within this workspace.",
      tags: ["cache", "digest"],
    });
    expect(rule.accepted).toBe(true);

    const err = caps.userTurn.confirmWorkedError({
      eventId: "we-cache",
      claimKey: "err:cache-stale",
      summary: "Stale cache key failed under locale switch.",
      conditions: "Locale-dependent cache lookup.",
      tags: ["cache", "digest"],
      workedError: {
        wrongJudgment: "Keyed cache by path alone.",
        rootCause: "Locale changes rendered bytes.",
        checkCriterion: "Cache keys include locale digest.",
      },
    });
    expect(err.accepted).toBe(true);

    caps.userTurn.updateCheckpoint({
      eventId: "cp-1",
      action: "upsert",
      expectedCheckpointRevision: 0,
      mode: "authorized_scoped",
      activeScope: "M-b parity check",
      gatedTargets: [{ targetId: "MB-PARITY", state: "active" }],
      waiting: { kind: "active_work", activeCount: 1, summary: "parity" },
    });

    const dp = caps.userTurn.recordDecisionPoint({
      eventId: "dp-1",
      decisionRevisionId: rule.revisionId!,
      chosenOption: "content-hash",
      alternativesBrief: "mtime",
      assumption: "hash stays fast",
      evidenceBasis: "estimate",
    });
    expect(dp.accepted).toBe(true);
    expect(
      caps.userTurn.reviewDecisionOutcome({
        eventId: "rev-dp-1",
        decisionId: dp.decisionId!,
        outcome: "refuted",
      }).accepted,
    ).toBe(true);

    // Create a failed experience trial so 1d emits an experience-state caution line.
    const trial = caps.toolExecution.openExperienceTrial({
      eventId: "tr-1",
      experienceRevisionId: err.revisionId!,
      problemClassId: "cache-locale",
      problemInstanceId: "inst-1",
      prediction: "cache locale digest prevents mismatch",
    });
    expect(trial.accepted).toBe(true);
    expect(
      caps.userTurn.recordTrialFeedback({
        eventId: "fb-fail-1",
        trialId: trial.trialId!,
        result: "failure",
        keyPoints: "locale switch still missed cache",
      }).accepted,
    ).toBe(true);

    const { callTool } = openClient(s);
    const query = "How should we build cache digest keys?";
    const recalled = callTool("ls_recall", { query }).result;
    expect(recalled.isError).toBe(false);
    expect(recalled.structuredContent.status).toBe("injected");
    const mcpText: string = recalled.content[0].text;
    expect(mcpText).toContain("checkpoint ");
    expect(mcpText).toContain("decision-outcome ");
    expect(mcpText).toContain("experience-state ");

    const hook = createCodexHookRuntime({
      workspace: s.ws,
      authenticatedPrincipal: "owner",
      versionAssessment: { matrixRevision: "mb", status: "supported", version: "0.174.0-alpha.17" },
    }).onUserPromptSubmit(
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: "s-parity",
        turn_id: "t-parity",
        cwd: s.ws,
        prompt: query,
      }),
    );
    const hookText = JSON.parse(hook.emission.stdout).hookSpecificOutput.additionalContext;
    // 0.4.0 (r11-040-spec.md 1.5): same content; MCP uses compact note headers after a defaults line.
    expect(mcpText).toBe(compactOfHook(hookText));

    // ls_status: partial experience params omit experience; both params include experience.
    const partialStatus = callTool("ls_status", { experienceRevisionId: err.revisionId! }).result.structuredContent;
    expect(partialStatus.status).toBe("ok");
    expect(partialStatus.experience).toBeUndefined();

    const fullStatus = callTool("ls_status", {
      decisionId: dp.decisionId!,
      experienceRevisionId: err.revisionId!,
      problemClassId: "cache-locale",
    }).result.structuredContent;
    expect(fullStatus.status).toBe("ok");
    expect(fullStatus.decision.outcome).toBe("refuted");
    expect(fullStatus.experience.status).toBe("ok");
    expect(fullStatus.experience.state).toBe("focus");
  });

  test("Gate 8.4: stdio CLI produces zero stdout lines for notifications and blank lines, handles CRLF and unterminated final line, and rejects bad CLI flags with exit 2", () => {
    const s = makeSandbox("stdio-notifications");

    // Duplicate --config and unknown flag exit 2 with usage on stderr.
    const dupFlag = spawnSync(process.execPath, [BIN_PATH, "--config", s.cfg, "--config", s.cfg], {
      input: "",
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(dupFlag.status).toBe(2);
    expect(dupFlag.stdout).toBe("");
    expect(dupFlag.stderr).toContain("Usage:");

    const badFlag = spawnSync(process.execPath, [BIN_PATH, "--config", s.cfg, "--unknown", "x"], {
      input: "",
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(badFlag.status).toBe(2);
    expect(badFlag.stdout).toBe("");

    // Relative --config path prints explicit absolute-path guidance on stderr.
    const relCfg = spawnSync(process.execPath, [BIN_PATH, "--config", "../ws-mcp.json", "--workspace", s.ws], {
      input: "",
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(relCfg.status).toBe(0);
    expect(relCfg.stderr).toContain("config_invalid");
    expect(relCfg.stderr).toContain("absolute path");

    // Notifications + blank lines ONLY -> zero bytes on stdout, exit 0.
    const notifOnly =
      [
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
        "   ",
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/cancelled", params: { requestId: 1 } }),
        JSON.stringify({ jsonrpc: "2.0", method: "tools/call", params: { name: "ls_status", arguments: {} } }),
      ].join("\r\n") + "\r\n";
    const notifRun = spawnSync(process.execPath, [BIN_PATH, "--config", s.cfg, "--workspace", s.ws], {
      input: notifOnly,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(notifRun.status).toBe(0);
    expect(notifRun.stdout).toBe("");

    // CRLF + notification + unterminated final ping line (no trailing \n) -> exactly 1 JSON-RPC line on stdout.
    const mixed =
      JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }) +
      "\r\n" +
      JSON.stringify({ jsonrpc: "2.0", id: "last-ping", method: "ping" });
    const mixedRun = spawnSync(process.execPath, [BIN_PATH, "--config", s.cfg, "--workspace", s.ws], {
      input: mixed,
      encoding: "utf8",
      timeout: 120_000,
    });
    expect(mixedRun.status).toBe(0);
    const outLines = mixedRun.stdout.trim().split("\n");
    expect(outLines.length).toBe(1);
    expect(JSON.parse(outLines[0]!)).toEqual({ jsonrpc: "2.0", id: "last-ping", result: {} });
  });
});
