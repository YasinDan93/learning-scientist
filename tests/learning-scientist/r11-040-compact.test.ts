// 0.4.0 compact recall tests: compact MCP ls_recall output (<= 7168B, non-default markers, omitted-key footer).
// Uses synthetic multi-note corpora.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { createCodexHookRuntime } from "../../src/learning-scientist/host/codex/hook-runtime.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import {
  COMPACT_RECALL_DEFAULTS_LINE,
  fitMoreKeysLine,
  MCP_RECALL_MAX_BYTES,
  MORE_NOTES_PREFIX,
  runRecallPipeline,
} from "../../src/learning-scientist/session/recall-pipeline.ts";
import { externalWorkspaceDir, withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { TeamGovernanceStore } from "../../src/learning-scientist/team/governance.ts";
import { teamPath } from "../../src/learning-scientist/session/sidecar.ts";
import { removeDirWithRetry } from "./helpers.ts";

const NOW_MS = Date.UTC(2026, 11, 18, 12, 0, 0);
const utf8Bytes = (s: string): number => Buffer.byteLength(s, "utf8");
const totalContentBytesJoined = (
  content: readonly { readonly type: string; readonly text: string }[],
  sep: string,
): number => utf8Bytes(content.map((c) => c.text).join(sep));

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) {
    removeDirWithRetry(cleanupDirs.pop()!);
  }
});

interface TestEnv {
  readonly base: string;
  readonly ws: string;
  readonly lsHome: string;
  readonly fakeTmp: string;
  readonly cfgPath: string;
  readonly env: Readonly<Record<string, string>>;
  writeConfig(wsOverride?: Record<string, unknown>): void;
  inStore<T>(fn: () => T): T;
  sql(fn: (db: Database) => void): void;
  callTool(
    name: string,
    args: Record<string, unknown>,
  ): {
    readonly content: readonly { readonly type: string; readonly text: string }[];
    readonly structuredContent: Record<string, unknown>;
    readonly isError: boolean;
  };
}

function makeEnv(tag: string, wsOverride: Record<string, unknown> = {}): TestEnv {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `r11-040-compact-${tag}-`)));
  cleanupDirs.push(base);
  const ws = join(base, "ws");
  const home = join(base, "home");
  const lsHome = join(base, "ls-home");
  const fakeTmp = join(base, "fake-tmp");
  const cfgPath = join(lsHome, "config", "mcp.json");
  for (const d of [ws, home, fakeTmp, join(lsHome, "config")]) {
    mkdirSync(d, { recursive: true });
  }
  mkdirSync(externalWorkspaceDir(lsHome, ws), { recursive: true });
  const env = { HOME: home, LEARNING_SCIENTIST_HOME: lsHome, PATH: process.env.PATH ?? "" };

  const writeConfig = (override: Record<string, unknown> = wsOverride): void => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        storageRoot: lsHome,
        workspaces: [{ path: ws, authenticatedPrincipal: "owner", ...override }],
      }),
    );
  };
  writeConfig(wsOverride);

  const inStore = <T>(fn: () => T): T =>
    withLearningStorage({ root: lsHome, forbiddenRoots: [fakeTmp] }, fn);

  const sql = (fn: (db: Database) => void): void => {
    const db = new Database(join(externalWorkspaceDir(lsHome, ws), "notebook.sqlite"));
    try {
      fn(db);
    } finally {
      db.close();
    }
  };

  const callTool = (name: string, args: Record<string, unknown>) => {
    const srv = createLearningMcpServer({
      configPath: cfgPath,
      workspace: ws,
      forbiddenRoots: [fakeTmp],
      env,
      now: () => NOW_MS,
    });
    expect(srv.state).toBe("ready");
    const resp = JSON.parse(
      srv.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      )!,
    );
    expect(resp.error).toBeUndefined();
    return resp.result;
  };

  return { base, ws, lsHome, fakeTmp, cfgPath, env, writeConfig, inStore, sql, callTool };
}

function seedRealisticNotes(e: TestEnv, count: number, distinctTopicTags = 50): string[] {
  const keys: string[] = [];
  e.inStore(() => {
    const caps = createTrustedHostCapabilities({
      workspace: e.ws,
      authenticatedPrincipal: "owner",
      now: () => NOW_MS,
    });
    for (let i = 0; i < count; i += 1) {
      const idx = String(i).padStart(3, "0");
      const key = `release.check.${idx}`;
      const res = caps.userTurn.recordUserDecision({
        eventId: `ev-seed-${idx}`,
        claimKey: key,
        summary: `Verify release pipeline stage ${idx}: confirm artifact checksums, schema compatibility, and rollback trigger before advancing cursor.`,
        conditions: `Applies to repository service module-${idx} during release preparation.`,
        tags: [
          "release",
          "pipeline",
          `topic-area-${String(i % distinctTopicTags).padStart(3, "0")}`,
        ],
      });
      expect(res.accepted).toBe(true);
      keys.push(key);
    }
  });
  return keys;
}

function deliveredCompactKeys(context: string): string[] {
  const keys: string[] = [];
  for (const line of context.split("\n")) {
    if (!line.startsWith("[") || !line.endsWith("]")) continue;
    const inner = line.slice(1, -1);
    const parts = inner.split(" | ");
    const first = parts[0] ?? "";
    if (parts.some((p) => p.startsWith("rev=")) && !first.includes("=")) {
      keys.push(first);
    }
  }
  return keys;
}

describe("0.4.0: compact ls_recall output", () => {
  test("Goal 1 & 3: 50 realistic notes stay <= 7168 UTF-8 bytes (incl. tag table & pressure), keep tag table, and list omitted claimKeys with expandKeys hint", () => {
    const e = makeEnv("fifty-notes", {
      consolidation: { rawPendingThreshold: 1 },
    });
    const keys = seedRealisticNotes(e, 50, 60);

    // Also add pending raw item so consolidation pressure line is triggered and counted inside 7168B.
    const rawRes = e.callTool("ls_raw_add", {
      kind: "user_statement",
      text: "Observe release pipeline latency spike during migration rehearsal.",
      tags: ["release"],
    });
    expect(rawRes.structuredContent.status).toBe("ok");

    const recalled = e.callTool("ls_recall", { query: "release pipeline checklist" });
    expect(recalled.isError).toBe(false);
    expect(recalled.structuredContent.status).toBe("injected");

    // Hard 7168-byte ceiling across all content items under every separator convention.
    expect(totalContentBytesJoined(recalled.content, "")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);
    expect(totalContentBytesJoined(recalled.content, "\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);
    expect(totalContentBytesJoined(recalled.content, "\n\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);

    const context = recalled.content[0]!.text;
    expect(recalled.structuredContent.context).toBe(context);
    expect(recalled.structuredContent.contextBytes).toBe(utf8Bytes(context));

    // Tag table and pressure line are both preserved within the 7168B cap.
    expect(recalled.content.length).toBe(3);
    expect(recalled.content[1]!.text).toContain("Tag table");
    expect(recalled.content[2]!.text).toContain("Consolidation pending:");

    // Defaults line appears once at top, never repeated per note.
    const lines = context.split("\n");
    expect(lines[0]).toBe(COMPACT_RECALL_DEFAULTS_LINE);
    expect(context.includes("validity=supported_in_context")).toBe(true); // only in defaults line
    expect(lines.slice(1).join("\n")).not.toContain("validity=supported_in_context");
    expect(lines.slice(1).join("\n")).not.toContain("status=current");
    expect(lines.slice(1).join("\n")).not.toContain("level=summary");
    expect(lines.slice(1).join("\n")).not.toContain("scope=project");
    expect(lines.slice(1).join("\n")).not.toContain("proof=user_decided");
    expect(lines.slice(1).join("\n")).toContain("date=2026-12-18");

    // Goal 3: Omitted notes are listed on the final line with expandKeys hint and zero overlap with delivered notes.
    const delivered = deliveredCompactKeys(context);
    expect(delivered.length).toBeGreaterThanOrEqual(15);
    expect(delivered.length).toBeLessThan(keys.length);

    const lastLine = lines[lines.length - 1]!;
    expect(lastLine.startsWith(MORE_NOTES_PREFIX)).toBe(true);
    expect(lastLine).toContain("expandKeys");

    const listedPart = lastLine.slice(MORE_NOTES_PREFIX.length).split(", ... (+")[0]!;
    const listedKeys = listedPart
      .split(", ")
      .map((s) => s.trim())
      .filter((s) => s.length > 0);
    expect(listedKeys.length).toBeGreaterThan(0);

    const deliveredSet = new Set(delivered);
    for (const k of listedKeys) {
      expect(deliveredSet.has(k), `omitted key ${k} must not duplicate delivered note`).toBe(false);
    }

    // Passing listed omitted keys to expandKeys delivers them at level=detail and stays <= 7168B.
    const expandSample = listedKeys.slice(0, 3);
    const expanded = e.callTool("ls_recall", {
      query: "release pipeline checklist",
      expandKeys: expandSample,
    });
    expect(totalContentBytesJoined(expanded.content, "\n\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);
    const expandedAll = expanded.structuredContent.expandedAll as { claimKey: string; status: string }[];
    expect(expandedAll.map((x) => [x.claimKey, x.status])).toEqual(
      expandSample.map((k) => [k, "delivered"]),
    );
    for (const k of expandSample) {
      const hdr = expanded.content[0]!.text
        .split("\n")
        .find((l) => l.startsWith(`[${k} | `));
      expect(hdr, `expanded header for ${k}`).toBeDefined();
      expect(hdr).toContain("level=detail");
    }

    // Even an oversized workspace contextBudgetBytes cannot bypass the 7168B cap on ls_recall.
    e.writeConfig({ contextBudgetBytes: 32_768 });
    const capped = e.callTool("ls_recall", { query: "release pipeline checklist" });
    expect(totalContentBytesJoined(capped.content, "\n\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);
  });

  test("Goal 1: multi-byte UTF-8 (Chinese) corpus of 40 notes obeys 7168 UTF-8 byte ceiling", () => {
    const e = makeEnv("utf8-cjk");
    e.inStore(() => {
      const caps = createTrustedHostCapabilities({
        workspace: e.ws,
        authenticatedPrincipal: "owner",
        now: () => NOW_MS,
      });
      for (let i = 0; i < 40; i += 1) {
        const idx = String(i).padStart(2, "0");
        const res = caps.userTurn.recordUserDecision({
          eventId: `ev-zh-${idx}`,
          claimKey: `部署.检查.${idx}`,
          summary: `发布阶段${idx}必须核对镜像哈希、数据库迁移版本与回滚脚本，确认灰度指标稳定后再推进全量流量。`,
          conditions: `适用于服务模块-${idx}的生产发布与回滚验证。`,
          tags: ["发布", "部署", `模块-${idx}`],
        });
        expect(res.accepted).toBe(true);
      }
    });

    const recalled = e.callTool("ls_recall", { query: "发布 部署", tags: ["发布"] });
    expect(recalled.structuredContent.status).toBe("injected");
    expect(totalContentBytesJoined(recalled.content, "\n\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);
    const lines = recalled.content[0]!.text.split("\n");
    expect(lines[0]).toBe(COMPACT_RECALL_DEFAULTS_LINE);
    expect(lines[lines.length - 1]!.startsWith(MORE_NOTES_PREFIX)).toBe(true);
  });

  test("Goal 2: all non-default states are explicitly marked per note, rev works with ls_inspect, and default notes omit redundant metadata", () => {
    const e = makeEnv("non-default-states");

    // 1. Default confirmed project summary notes (user_decided): one left at summary, one expanded to detail
    let defaultSummaryRevId = "";
    let defaultRevId = "";
    let invalidatedRevId = "";
    let disputedRevId = "";
    let personalRevId = "";
    let cueRevId = "";
    let artifactRevId = "";
    e.inStore(() => {
      const caps = createTrustedHostCapabilities({
        workspace: e.ws,
        authenticatedPrincipal: "owner",
        now: () => NOW_MS,
      });
      const rDefSum = caps.userTurn.recordUserDecision({
        eventId: "ev-def-sum",
        claimKey: "state.default.summary",
        summary: "Default confirmed summary note.",
        conditions: "Within this project.",
        tags: ["statetest"],
      });
      defaultSummaryRevId = rDefSum.revisionId!;

      const rDef = caps.userTurn.recordUserDecision({
        eventId: "ev-def",
        claimKey: "state.default",
        summary: "Default confirmed project note.",
        conditions: "Within this project.",
        tags: ["statetest"],
      });
      defaultRevId = rDef.revisionId!;

      const rInv = caps.userTurn.recordUserDecision({
        eventId: "ev-inv",
        claimKey: "state.invalidated",
        summary: "Outdated migration rule needing re-check.",
        conditions: "Within this project.",
        tags: ["statetest"],
      });
      invalidatedRevId = rInv.revisionId!;

      const rDisp = caps.userTurn.recordUserDecision({
        eventId: "ev-disp",
        claimKey: "state.disputed",
        summary: "Contested timeout value.",
        conditions: "Within this project.",
        tags: ["statetest"],
      });
      disputedRevId = rDisp.revisionId!;

      const rPers = caps.userTurn.recordUserDecision({
        eventId: "ev-pers",
        claimKey: "state.personal",
        summary: "Personal scope formatting rule.",
        conditions: "Personal preference.",
        tags: ["statetest"],
      });
      personalRevId = rPers.revisionId!;

      const rCue = caps.userTurn.recordUserDecision({
        eventId: "ev-cue",
        claimKey: "state.cue",
        summary: "Cue-level pointer note.",
        conditions: "Within this project.",
        tags: ["statetest"],
      });
      cueRevId = rCue.revisionId!;

      const rArt = caps.userTurn.recordUserDecision({
        eventId: "ev-art",
        claimKey: "state.mandatory",
        summary: "Mandatory security boundary rule.",
        conditions: "Always enforced.",
        tags: ["statetest"],
      });
      artifactRevId = rArt.revisionId!;
    });

    // 2. Unconfirmed proposal via ls_propose
    const prop = e.callTool("ls_propose", {
      claimKey: "state.proposed",
      summary: "Unconfirmed proposal for retry backoff.",
      conditions: "Within this project.",
      tags: ["statetest"],
    });
    expect(prop.structuredContent.status).toBe("proposed");

    // 3. Mutate DB states to exercise invalidated, disputed, personal scope, cue exposure, mandatory/pinned.
    e.sql((db) => {
      db.query(
        "UPDATE note_lifecycle SET dependency_invalidated = 1, invalidation_reason = 'schema_v2_changed' WHERE revision_id = ?",
      ).run(invalidatedRevId);
      db.query("UPDATE note_revisions SET validity = 'disputed' WHERE revision_id = ?").run(disputedRevId);
      db.query("UPDATE note_revisions SET scope = 'personal' WHERE revision_id = ?").run(personalRevId);
      db.query("UPDATE note_lifecycle SET exposure = 'cue' WHERE revision_id = ?").run(cueRevId);
      db.query("UPDATE note_lifecycle SET mandatory = 1, pinned = 1 WHERE revision_id = ?").run(artifactRevId);
    });

    // 4. Add an approved team-scope rule so scope=team is exercised as well.
    e.inStore(() => {
      const teamStore = TeamGovernanceStore.openDurable(teamPath(e.ws));
      const ns = (() => {
        let val = "";
        e.sql((db) => {
          val = (db.query("SELECT project_namespace AS ns FROM note_revisions LIMIT 1").get() as { ns: string }).ns;
        });
        return val;
      })();
      teamStore.registerPrincipal({ principalId: "owner", role: "contributor", grantActive: true });
      teamStore.registerPrincipal({ principalId: "lead-reviewer", role: "maintainer", grantActive: true });
      expect(
        teamStore.nominate({
          revisionId: "rev-team-compact",
          authorId: "owner",
          projectNamespace: ns,
          statement: "Team-wide release approval policy.",
          conditions: "All team branches.",
        }).ok,
      ).toBe(true);
      expect(
        teamStore.approve({
          revisionId: "rev-team-compact",
          reviewerId: "lead-reviewer",
        }).ok,
      ).toBe(true);
    });

    const recalled = e.callTool("ls_recall", {
      query: "statetest",
      tags: ["statetest"],
      expandKeys: ["state.default"],
    });
    expect(recalled.structuredContent.status).toBe("injected");
    const context = recalled.content[0]!.text;
    const lines = context.split("\n");
    expect(lines[0]).toBe(COMPACT_RECALL_DEFAULTS_LINE);
    // All matched notes fit -> no "More matching notes" footer.
    expect(context).not.toContain(MORE_NOTES_PREFIX);

    const headerFor = (key: string): string => {
      const h = lines.find((l) => l.startsWith(`[${key} | `) || l === `[${key}]`);
      expect(h, `expected header for ${key} in:\n${context}`).toBeDefined();
      return h!;
    };

    // Unexpanded default summary note carries ONLY claimKey, rev=, and date=.
    const hDefaultSum = headerFor("state.default.summary");
    expect(hDefaultSum).toBe(`[state.default.summary | rev=${defaultSummaryRevId} | date=2026-12-18]`);

    // Expanded default note marks level=detail (and keeps rev= for ls_inspect, date=, and detail evidence=).
    const hDefault = headerFor("state.default");
    expect(hDefault).toContain(`[state.default | rev=${defaultRevId} | date=2026-12-18 | level=detail`);
    expect(hDefault).not.toContain("status=current");
    expect(hDefault).not.toContain("validity=supported_in_context");
    expect(hDefault).not.toContain("scope=project");
    expect(hDefault).not.toContain("proof=user_decided");

    // Unconfirmed proposal marks status=conditional, validity=proposed, requires_inspection=true, proof=unverified.
    const hProp = headerFor("state.proposed");
    expect(hProp).toContain("status=conditional");
    expect(hProp).toContain("validity=proposed");
    expect(hProp).toContain("requires_inspection=true");
    expect(hProp).toContain("proof=unverified");
    expect(context).toContain("[PROPOSED / UNVERIFIED]");

    // Dependency-invalidated note marks stale_requires_inspection + invalidation reason.
    const hInv = headerFor("state.invalidated");
    expect(hInv).toContain("status=stale_requires_inspection");
    expect(hInv).toContain("requires_inspection=true");
    expect(hInv).toContain("invalidation=schema_v2_changed");

    // Disputed note marks status=conditional, validity=disputed, requires_inspection=true.
    const hDisp = headerFor("state.disputed");
    expect(hDisp).toContain("status=conditional");
    expect(hDisp).toContain("validity=disputed");
    expect(hDisp).toContain("requires_inspection=true");
    expect(context).toContain("[DISPUTED]");

    // Personal scope note marks scope=personal and omits default fields.
    const hPers = headerFor("state.personal");
    expect(hPers).toContain("scope=personal");
    expect(hPers).not.toContain("status=current");
    expect(hPers).not.toContain("validity=supported_in_context");
    expect(hPers).not.toContain("level=summary");

    // Cue note marks level=cue and stale_requires_inspection.
    const hCue = headerFor("state.cue");
    expect(hCue).toContain("level=cue");
    expect(hCue).toContain("requires_inspection=true");

    // Mandatory + pinned note marks mandatory=true and pinned=true, without repeating defaults.
    const hMand = headerFor("state.mandatory");
    expect(hMand).toContain("mandatory=true");
    expect(hMand).toContain("pinned=true");
    expect(hMand).not.toContain("status=current");
    expect(hMand).not.toContain("proof=user_decided");

    // Team-scope note marks scope=team and reviewer, without repeating status=current or validity=supported_in_context.
    const hTeam = lines.find((l) => l.startsWith("[") && l.includes("scope=team"));
    expect(hTeam).toBeDefined();
    expect(hTeam).toContain("reviewer=lead-reviewer");
    expect(hTeam).not.toContain("status=current");
    expect(hTeam).not.toContain("validity=supported_in_context");

    // Verify rev= extracted from compact header works directly with ls_inspect.
    const insp = e.callTool("ls_inspect", { revisionId: defaultRevId });
    expect(insp.structuredContent.status).toBe("ok");
    expect(insp.structuredContent.revisionId).toBe(defaultRevId);
    expect(String(insp.structuredContent.renderedDetail)).toContain("Default confirmed project note.");
  });

  test("Goal 3: fitMoreKeysLine enforces exact UTF-8 byte bounds across all small caps", () => {
    const keys = Array.from({ length: 25 }, (_, i) => `svc.item.${String(i).padStart(2, "0")}`);
    for (let cap = 0; cap <= 360; cap += 1) {
      const res = fitMoreKeysLine(keys, cap);
      expect(utf8Bytes(res.text)).toBeLessThanOrEqual(cap);
      if (res.text.length > 0) {
        expect(res.text.startsWith(MORE_NOTES_PREFIX)).toBe(true);
        expect(res.text.includes("\n")).toBe(false);
      }
      if (res.allShown) {
        expect(res.shownCount).toBe(keys.length);
        expect(res.text).not.toContain("(+");
      }
    }
    expect(fitMoreKeysLine([], 100)).toEqual({ text: "", shownCount: 0, allShown: true });
  });

  test("Goal 4: retrieval ranking order is preserved, CLI recall and hooks keep existing non-compact format", () => {
    const e = makeEnv("parity-and-order");
    seedRealisticNotes(e, 35, 20);

    const query = "release pipeline checklist";
    const nonCompact = e.inStore(() =>
      runRecallPipeline({
        workspace: e.ws,
        principal: "owner",
        query,
        nowMs: NOW_MS,
      }),
    );
    const compact = e.callTool("ls_recall", { query });

    // Extract claimKey order from non-compact output.
    const nonCompactOrder: string[] = [];
    for (const line of nonCompact.context.split("\n")) {
      if (!line.startsWith("[status=")) continue;
      const parts = line.slice(1, -1).split(" | ");
      const claimPart = parts.find((p) => p.startsWith("claim="));
      if (claimPart) nonCompactOrder.push(claimPart.slice("claim=".length));
    }
    const compactOrder = deliveredCompactKeys(compact.content[0]!.text);
    expect(compactOrder.length).toBeGreaterThan(0);
    // Ranking order of delivered notes must match prefix-for-prefix!
    const sharedLen = Math.min(compactOrder.length, nonCompactOrder.length);
    expect(compactOrder.slice(0, sharedLen)).toEqual(nonCompactOrder.slice(0, sharedLen));

    // CLI recall keeps legacy [status=current | ...] format.
    const cliOut = runLearningScientistCli({
      argv: ["recall", "--workspace", e.ws, "--principal", "owner", "--query", query],
      env: e.env,
      forbiddenRoots: [e.fakeTmp],
      now: () => NOW_MS,
    });
    expect(cliOut.exitCode).toBe(0);
    const cliParsed = JSON.parse(cliOut.stdout) as { context: string };
    expect(cliParsed.context).toContain("[status=current | validity=supported_in_context |");
    expect(cliParsed.context).not.toContain(COMPACT_RECALL_DEFAULTS_LINE);

    // Codex hook keeps legacy non-compact injection format.
    const hook = e.inStore(() =>
      createCodexHookRuntime({
        workspace: e.ws,
        authenticatedPrincipal: "owner",
        versionAssessment: { matrixRevision: "compact", status: "supported", version: "0.174.0-alpha.17" },
        now: () => NOW_MS,
      }).onUserPromptSubmit(
        JSON.stringify({
          hook_event_name: "UserPromptSubmit",
          session_id: "s-compact",
          turn_id: "t-compact",
          cwd: e.ws,
          prompt: query,
        }),
      ),
    );
    const hookText = JSON.parse(hook.emission.stdout).hookSpecificOutput.additionalContext as string;
    expect(hookText).toContain("[status=current | validity=supported_in_context |");
    expect(hookText).not.toContain(COMPACT_RECALL_DEFAULTS_LINE);
  });
});
