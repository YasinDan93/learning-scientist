// 0.4.0 batch query tests: multi-query MCP ls_recall (`queries` array, up to 8 items).
//

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { MCP_TOOLS, validateToolCall } from "../../src/learning-scientist/mcp/tools.ts";
import {
  COMPACT_RECALL_DEFAULTS_LINE,
  formatMissedQueriesLine,
  MCP_RECALL_MAX_BYTES,
  MORE_NOTES_PREFIX,
} from "../../src/learning-scientist/session/recall-pipeline.ts";
import { externalWorkspaceDir, withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { removeDirWithRetry } from "./helpers.ts";

const NOW_MS = Date.UTC(2026, 11, 19, 1, 0, 0);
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
  const base = realpathSync(mkdtempSync(join(tmpdir(), `r11-040-queries-${tag}-`)));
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

describe("0.4.0: multi-query ls_recall", () => {
  test("Goal 1: schema & parameter validation support queries (1..8) and preserve legacy query/tags compatibility", () => {
    const tool = MCP_TOOLS.find((t) => t.name === "ls_recall")!;
    const schema = tool.inputSchema as {
      properties: Record<string, unknown>;
      required?: readonly string[];
    };
    expect(schema.required).toBeUndefined();
    const queriesProp = schema.properties.queries as {
      type: string;
      minItems: number;
      maxItems: number;
      items: { properties: Record<string, unknown>; required: readonly string[] };
    };
    expect(queriesProp.type).toBe("array");
    expect(queriesProp.minItems).toBe(1);
    expect(queriesProp.maxItems).toBe(8);
    expect(queriesProp.items.required).toEqual(["query"]);
    expect(queriesProp.items.properties.query).toBeDefined();
    expect(queriesProp.items.properties.tags).toBeDefined();

    // Valid legacy single-query forms
    expect(validateToolCall("ls_recall", { query: "alpha" }).ok).toBe(true);
    expect(validateToolCall("ls_recall", { query: "alpha", tags: ["t1"] }).ok).toBe(true);

    // Valid queries forms (1..8 items, with and without tags)
    expect(validateToolCall("ls_recall", { queries: [{ query: "alpha" }] }).ok).toBe(true);
    expect(
      validateToolCall("ls_recall", {
        queries: Array.from({ length: 8 }, (_, i) => ({
          query: `topic ${i}`,
          ...(i % 2 === 0 ? { tags: [`tag-${i}`] } : {}),
        })),
      }).ok,
    ).toBe(true);

    // Valid combined query + queries within 8 total
    expect(
      validateToolCall("ls_recall", {
        query: "primary",
        tags: ["p"],
        queries: [{ query: "secondary" }],
      }).ok,
    ).toBe(true);

    // Invalid forms rejected cleanly
    const invalidInputs: unknown[] = [
      {},
      { tags: ["orphan"] },
      { tags: ["orphan"], queries: [{ query: "a" }] },
      { queries: [] },
      { queries: "not-an-array" },
      { queries: Array.from({ length: 9 }, (_, i) => ({ query: `q${i}` })) },
      { query: "top", queries: Array.from({ length: 8 }, (_, i) => ({ query: `q${i}` })) },
      { queries: [{}] },
      { queries: [{ query: "" }] },
      { queries: [{ query: "a", extra: true }] },
      { queries: [{ query: "a", tags: [""] }] },
      { queries: [{ query: "a", tags: Array.from({ length: 17 }, (_, i) => `t${i}`) }] },
      { queries: [{ query: "a", tags: ["MEMORY_ENTRY_META_JSON:bad"] }] },
      { queries: [null] },
    ];
    for (const bad of invalidInputs) {
      expect(validateToolCall("ls_recall", bad).ok, JSON.stringify(bad)).toBe(false);
    }

    // Legacy single-query call retains the exact single-query behavior (including tag table when hitting).
    const e = makeEnv("legacy-compat");
    e.inStore(() => {
      const caps = createTrustedHostCapabilities({
        workspace: e.ws,
        authenticatedPrincipal: "owner",
        now: () => NOW_MS,
      });
      caps.userTurn.recordUserDecision({
        eventId: "ev-leg-1",
        claimKey: "legacy.item.1",
        summary: "Legacy single-query target note.",
        conditions: "Standard project condition.",
        tags: ["legacytag"],
      });
    });
    const single = e.callTool("ls_recall", { query: "legacytag", tags: ["legacytag"] });
    expect(single.structuredContent.status).toBe("injected");
    expect(single.content[0]!.text).toContain("legacy.item.1");
    expect(single.content.some((c) => c.text.includes("Tag table"))).toBe(true);
    expect(single.structuredContent.tagTable).toBeDefined();
    expect(single.structuredContent.missedQueries).toBeUndefined();
  });

  test("Goal 2 & 4: round-robin interleaving (rank 1 across queries, then rank 2...), dedup of shared notes, and no tag table when all queries hit", () => {
    const e = makeEnv("round-robin-dedup");
    const topics = ["alpha", "beta", "gamma"] as const;
    e.inStore(() => {
      const caps = createTrustedHostCapabilities({
        workspace: e.ws,
        authenticatedPrincipal: "owner",
        now: () => NOW_MS,
      });
      // Seed 3 notes per topic
      for (const topic of topics) {
        for (let r = 1; r <= 3; r += 1) {
          const res = caps.userTurn.recordUserDecision({
            eventId: `ev-${topic}-${r}`,
            claimKey: `${topic}.note.${r}`,
            summary: `Guidance for ${topic} item ${r}: apply rule ${r} consistently.`,
            conditions: `Scope ${topic}.`,
            tags: [topic, `${topic}-sub-${r}`],
          });
          expect(res.accepted).toBe(true);
        }
      }
      // Seed a shared note tagged with BOTH alpha and beta so both queries match it
      const shared = caps.userTurn.recordUserDecision({
        eventId: "ev-shared-ab",
        claimKey: "shared.ab.rule",
        summary: "Shared cross-topic rule matching both alpha and beta.",
        conditions: "Applies to both alpha and beta.",
        tags: ["alpha", "beta"],
      });
      expect(shared.accepted).toBe(true);
    });

    // Get each individual query's exact ranking order via legacy single-query calls
    const perQueryOrder = topics.map((topic) => {
      const res = e.callTool("ls_recall", { query: topic, tags: [topic] });
      return deliveredCompactKeys(res.content[0]!.text);
    });
    expect(perQueryOrder[0]!.length).toBe(4); // 3 alpha + 1 shared
    expect(perQueryOrder[1]!.length).toBe(4); // 3 beta + 1 shared
    expect(perQueryOrder[2]!.length).toBe(3); // 3 gamma

    // Compute exact expected round-robin deduplicated sequence
    const expectedOrder: string[] = [];
    const seen = new Set<string>();
    const maxLen = Math.max(...perQueryOrder.map((l) => l.length));
    for (let rank = 0; rank < maxLen; rank += 1) {
      for (let qi = 0; qi < perQueryOrder.length; qi += 1) {
        const key = perQueryOrder[qi]![rank];
        if (key !== undefined && !seen.has(key)) {
          seen.add(key);
          expectedOrder.push(key);
        }
      }
    }

    const multi = e.callTool("ls_recall", {
      queries: topics.map((t) => ({ query: t, tags: [t] })),
    });
    expect(multi.isError).toBe(false);
    expect(multi.structuredContent.status).toBe("injected");
    expect(totalContentBytesJoined(multi.content, "\n\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);

    const delivered = deliveredCompactKeys(multi.content[0]!.text);
    // Exact round-robin order and exact deduplication (shared.ab.rule appears exactly once!)
    expect(delivered).toEqual(expectedOrder);
    expect(delivered.filter((k) => k === "shared.ab.rule").length).toBe(1);
    expect(new Set(delivered).size).toBe(delivered.length);

    // Goal 4: Every query hit -> NO tag table attached!
    expect(multi.content.length).toBe(1);
    expect(multi.content.some((c) => c.text.includes("Tag table"))).toBe(false);
    expect(multi.structuredContent.tagTable).toBeUndefined();
    expect(multi.structuredContent.missedQueries).toBeUndefined();
    // All matched notes fit -> no omitted footer
    expect(multi.content[0]!.text).not.toContain(MORE_NOTES_PREFIX);
  });

  test("Goal 2, 3 & 4: 8 saturated queries (64 notes) stay <= 7168B, guarantee every query's #1 note, list omitted claimKeys, and omit tag table", () => {
    const e = makeEnv("eight-queries-saturated", {
      consolidation: { rawPendingThreshold: 1 },
    });
    const groups = Array.from({ length: 8 }, (_, i) => `grp${i + 1}`);
    e.inStore(() => {
      const caps = createTrustedHostCapabilities({
        workspace: e.ws,
        authenticatedPrincipal: "owner",
        now: () => NOW_MS,
      });
      for (const grp of groups) {
        for (let j = 1; j <= 8; j += 1) {
          const res = caps.userTurn.recordUserDecision({
            eventId: `ev-${grp}-${j}`,
            claimKey: `${grp}.rule.${String(j).padStart(2, "0")}`,
            summary: `Detailed operating note ${j} for ${grp}: verify input bounds, confirm state transition invariants, and record audit checksum before proceeding.`,
            conditions: `Applies whenever processing target group ${grp} stage ${j}.`,
            tags: [grp, `${grp}-extra-${j}`],
          });
          expect(res.accepted).toBe(true);
        }
      }
    });

    // Trigger consolidation pressure so pressure bytes are also accounted inside 7168B.
    const rawAdd = e.callTool("ls_raw_add", {
      kind: "user_statement",
      text: "Pending observation across groups.",
      tags: ["grp1"],
    });
    expect(rawAdd.structuredContent.status).toBe("ok");

    // Capture each group's exact #1 ranked note independently
    const top1PerGroup = groups.map((grp) => {
      const single = e.callTool("ls_recall", { query: grp, tags: [grp] });
      const ordered = deliveredCompactKeys(single.content[0]!.text);
      expect(ordered.length).toBeGreaterThan(0);
      return ordered[0]!;
    });

    const multi = e.callTool("ls_recall", {
      queries: groups.map((grp) => ({ query: grp, tags: [grp] })),
    });
    expect(multi.isError).toBe(false);
    expect(multi.structuredContent.status).toBe("injected");

    // Hard <= 7168B UTF-8 ceiling under all join conventions
    expect(totalContentBytesJoined(multi.content, "")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);
    expect(totalContentBytesJoined(multi.content, "\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);
    expect(totalContentBytesJoined(multi.content, "\n\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);

    // Goal 4: All 8 queries hit -> NO tag table (only context + pressure line)
    expect(multi.content.length).toBe(2);
    expect(multi.content.some((c) => c.text.includes("Tag table"))).toBe(false);
    expect(multi.structuredContent.tagTable).toBeUndefined();
    expect(multi.content[1]!.text).toContain("Consolidation pending:");

    const context = multi.content[0]!.text;
    const lines = context.split("\n");
    expect(lines[0]).toBe(COMPACT_RECALL_DEFAULTS_LINE);

    // Goal 2: First 8 delivered notes are the exact #1 result of each of the 8 queries!
    const delivered = deliveredCompactKeys(context);
    expect(delivered.length).toBeGreaterThanOrEqual(8);
    expect(delivered.length).toBeLessThan(64);
    expect(delivered.slice(0, 8)).toEqual(top1PerGroup);
    expect(new Set(delivered).size).toBe(delivered.length);

    // Goal 3: Omitted notes are listed in the final line with zero overlap and can be expanded
    const lastLine = lines[lines.length - 1]!;
    expect(lastLine.startsWith(MORE_NOTES_PREFIX)).toBe(true);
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

    // Expanding omitted keys alongside queries delivers them at level=detail and stays <= 7168B
    const sample = listedKeys.slice(0, 2);
    const withExpand = e.callTool("ls_recall", {
      queries: [
        { query: "grp1", tags: ["grp1"] },
        { query: "grp2", tags: ["grp2"] },
      ],
      expandKeys: sample,
    });
    expect(totalContentBytesJoined(withExpand.content, "\n\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);
    expect(withExpand.content.some((c) => c.text.includes("Tag table"))).toBe(false);
    const expandedAll = withExpand.structuredContent.expandedAll as { claimKey: string; status: string }[];
    expect(expandedAll.map((x) => [x.claimKey, x.status])).toEqual(sample.map((k) => [k, "delivered"]));
    for (const k of sample) {
      const hdr = withExpand.content[0]!.text
        .split("\n")
        .find((l) => l.startsWith(`[${k} | `));
      expect(hdr).toBeDefined();
      expect(hdr).toContain("level=detail");
    }
  });

  test("Goal 2 & 4: partial misses and full misses identify 1-based query numbers and attach tag table (even with a mandatory note present)", () => {
    const e = makeEnv("misses-and-mandatory");
    let mandatoryRevId = "";
    e.inStore(() => {
      const caps = createTrustedHostCapabilities({
        workspace: e.ws,
        authenticatedPrincipal: "owner",
        now: () => NOW_MS,
      });
      const mand = caps.userTurn.recordUserDecision({
        eventId: "ev-mand",
        claimKey: "workspace.mandatory.guard",
        summary: "Always preserve workspace integrity.",
        conditions: "All tasks.",
        tags: ["globalguard"],
      });
      mandatoryRevId = mand.revisionId!;

      caps.userTurn.recordUserDecision({
        eventId: "ev-t1",
        claimKey: "topic.one.rule",
        summary: "Rule for topic one.",
        conditions: "Topic one scope.",
        tags: ["topicone"],
      });
      caps.userTurn.recordUserDecision({
        eventId: "ev-t3",
        claimKey: "topic.three.rule",
        summary: "Rule for topic three.",
        conditions: "Topic three scope.",
        tags: ["topicthree"],
      });
    });

    // 1. Partial miss (query #2 misses) BEFORE marking mandatory -> tag table attached, miss #2 noted
    const partialOne = e.callTool("ls_recall", {
      queries: [
        { query: "topicone", tags: ["topicone"] },
        { query: "nonexistent_second_target" },
        { query: "topicthree", tags: ["topicthree"] },
      ],
    });
    expect(partialOne.structuredContent.status).toBe("injected");
    expect(partialOne.structuredContent.missedQueries).toEqual([2]);
    expect(partialOne.content[0]!.text).toContain("topic.one.rule");
    expect(partialOne.content[0]!.text).toContain("topic.three.rule");
    expect(partialOne.content[0]!.text).toContain(formatMissedQueriesLine([2]));
    expect(partialOne.content.some((c) => c.text.includes("Tag table"))).toBe(true);
    expect(partialOne.structuredContent.tagTable).toBeDefined();

    // 2. Multiple misses (queries #2 and #4 miss) -> both numbers listed, tag table attached
    const partialTwo = e.callTool("ls_recall", {
      queries: [
        { query: "topicone", tags: ["topicone"] },
        { query: "nonexistent_two" },
        { query: "topicthree", tags: ["topicthree"] },
        { query: "nonexistent_four" },
      ],
    });
    expect(partialTwo.structuredContent.missedQueries).toEqual([2, 4]);
    expect(partialTwo.content[0]!.text).toContain(formatMissedQueriesLine([2, 4]));
    expect(partialTwo.content.some((c) => c.text.includes("Tag table"))).toBe(true);

    // 3. All queries miss (no mandatory note yet) -> status=no_context, miss line in content[0], tag table attached
    const allMiss = e.callTool("ls_recall", {
      queries: [{ query: "nonexistent_a" }, { query: "nonexistent_b" }],
    });
    expect(allMiss.structuredContent.status).toBe("no_context");
    expect(allMiss.structuredContent.deliveryId).toBeNull();
    expect(allMiss.structuredContent.missedQueries).toEqual([1, 2]);
    expect(allMiss.content[0]!.text).toBe(formatMissedQueriesLine([1, 2]));
    expect(allMiss.content.some((c) => c.text.includes("Tag table"))).toBe(true);
    expect(allMiss.structuredContent.tagTable).toBeDefined();
    expect(totalContentBytesJoined(allMiss.content, "\n\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);

    // 4. Single-item queries array hitting -> NO tag table (Goal 4)
    const singleItemHit = e.callTool("ls_recall", {
      queries: [{ query: "topicone", tags: ["topicone"] }],
    });
    expect(singleItemHit.structuredContent.status).toBe("injected");
    expect(singleItemHit.content.some((c) => c.text.includes("Tag table"))).toBe(false);
    expect(singleItemHit.structuredContent.tagTable).toBeUndefined();

    // 5. Mark mandatory=1: a missing query must STILL be detected as a miss!
    e.sql((db) => {
      db.query("UPDATE note_lifecycle SET mandatory = 1 WHERE revision_id = ?").run(mandatoryRevId);
    });
    const withMandMiss = e.callTool("ls_recall", {
      queries: [
        { query: "topicone", tags: ["topicone"] },
        { query: "totally_missing_even_with_mandatory" },
      ],
    });
    expect(withMandMiss.structuredContent.status).toBe("injected");
    expect(withMandMiss.structuredContent.missedQueries).toEqual([2]);
    expect(withMandMiss.content[0]!.text).toContain("workspace.mandatory.guard");
    expect(withMandMiss.content[0]!.text).toContain("topic.one.rule");
    expect(withMandMiss.content[0]!.text).toContain(formatMissedQueriesLine([2]));
    expect(withMandMiss.content.some((c) => c.text.includes("Tag table"))).toBe(true);
  });

  test("Goal 2, 3 & 4: large top-1 notes survive alongside a miss + tag table + omitted keys under 7168B, and multi-byte UTF-8 obeys byte limit", () => {
    const e = makeEnv("large-top1-and-utf8");
    const topics = ["big1", "big2", "big3", "big4", "big5"] as const;
    e.inStore(() => {
      const caps = createTrustedHostCapabilities({
        workspace: e.ws,
        authenticatedPrincipal: "owner",
        now: () => NOW_MS,
      });
      for (const topic of topics) {
        for (let r = 1; r <= 3; r += 1) {
          const pad = "x".repeat(780);
          const res = caps.userTurn.recordUserDecision({
            eventId: `ev-${topic}-${r}`,
            claimKey: `${topic}.large.${r}`,
            summary: `Large note ${r} for ${topic}: ${pad}`,
            conditions: `Condition for ${topic} #${r}.`,
            tags: [topic, `extra-tag-${topic}-${r}`],
          });
          expect(res.accepted).toBe(true);
        }
      }
      // Also seed Chinese multi-byte notes across 4 topics
      for (let g = 1; g <= 4; g += 1) {
        for (let r = 1; r <= 6; r += 1) {
          const res = caps.userTurn.recordUserDecision({
            eventId: `ev-zh-${g}-${r}`,
            claimKey: `主题${g}.条目.${r}`,
            summary: `主题${g}第${r}条说明：执行批处理前核对前置条件、状态边界与回滚记录，确保每一步结果可验证且不遗漏。`,
            conditions: `适用于主题${g}模块${r}的日常操作。`,
            tags: [`主题${g}`, `子标${g}-${r}`],
          });
          expect(res.accepted).toBe(true);
        }
      }
    });

    // 5 large hitting queries (~920B each => ~4600B for Round 0) + 1 miss (#6) + tag table + omitted footer
    const largeTop1 = topics.map((t) => {
      const s = e.callTool("ls_recall", { query: t, tags: [t] });
      return deliveredCompactKeys(s.content[0]!.text)[0]!;
    });
    const largeRes = e.callTool("ls_recall", {
      queries: [
        ...topics.map((t) => ({ query: t, tags: [t] })),
        { query: "missing_sixth_topic" },
      ],
    });
    expect(totalContentBytesJoined(largeRes.content, "\n\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);
    const largeDelivered = deliveredCompactKeys(largeRes.content[0]!.text);
    for (const k of largeTop1) {
      expect(largeDelivered, `top-1 key ${k} must survive`).toContain(k);
    }
    expect(largeRes.structuredContent.missedQueries).toEqual([6]);
    expect(largeRes.content[0]!.text).toContain(formatMissedQueriesLine([6]));
    expect(largeRes.content[0]!.text).toContain(MORE_NOTES_PREFIX);
    expect(largeRes.content.some((c) => c.text.includes("Tag table"))).toBe(true);

    // Multi-byte UTF-8 4-query call stays strictly <= 7168 UTF-8 bytes
    const zhRes = e.callTool("ls_recall", {
      queries: [
        { query: "主题1", tags: ["主题1"] },
        { query: "主题2", tags: ["主题2"] },
        { query: "主题3", tags: ["主题3"] },
        { query: "主题4", tags: ["主题4"] },
      ],
    });
    expect(zhRes.structuredContent.status).toBe("injected");
    expect(totalContentBytesJoined(zhRes.content, "\n\n")).toBeLessThanOrEqual(MCP_RECALL_MAX_BYTES);
    expect(zhRes.content.some((c) => c.text.includes("Tag table"))).toBe(false);
    const zhDelivered = deliveredCompactKeys(zhRes.content[0]!.text);
    for (let g = 1; g <= 4; g += 1) {
      expect(zhDelivered.some((k) => k.startsWith(`主题${g}.`))).toBe(true);
    }
  });

  test("Goal 5: tool description and MCP server instructions instruct batching into queries with no domain words", () => {
    const srv = createLearningMcpServer({ configPath: "/nonexistent/missing.json" });
    const init = JSON.parse(
      srv.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } }),
      )!,
    );
    const instructions = init.result.instructions as string;
    const desc = MCP_TOOLS.find((t) => t.name === "ls_recall")!.description as string;

    const domainRe = /\b(?:spindle|pulses?|cycles?|quiet mode|thermal|bench|winding|coil)\b/i;
    const cjkRe = /[\u3400-\u9fff]/;

    for (const text of [instructions, desc]) {
      expect(text).toContain("queries");
      expect(text.toLowerCase()).toContain("batch of instructions");
      expect(domainRe.test(text)).toBe(false);
      expect(cjkRe.test(text)).toBe(false);
    }
    expect(instructions).toContain("ls_recall");
    expect(instructions).toContain("ls_propose");
    expect(instructions).not.toContain("ls_inspect for note trust");
    expect(instructions).not.toContain("ls_status for checkpoints");
  });
});
