// R1.2 frozen acceptance tests (design group, 0 model calls). Spec: docs/learning-scientist/product/r11-r1-2-spec.md.
// Implementers must not edit this file.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runAgyHookEntry } from "../../src/learning-scientist/host/agy/hook-entry.ts";
import { runClaudeHookEntry } from "../../src/learning-scientist/host/claude-code/hook-entry.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { MCP_TOOLS, validateToolCall } from "../../src/learning-scientist/mcp/tools.ts";
import { runRecallPipeline } from "../../src/learning-scientist/session/recall-pipeline.ts";
import { externalWorkspaceDir, withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";

const REPO = resolve(import.meta.dir, "../..");
const TEXT = join(REPO, "docs/learning-scientist/product/r11-040-text");
const SOFT = 4096;
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeEnv() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r12-")));
  dirs.push(base);
  const ws = join(base, "ws");
  const root = join(base, "home", ".learning-scientist");
  const fakeTmp = join(base, "sandbox-tmp");
  const data = join(base, "agy-data");
  const state = join(base, "agy-state");
  for (const d of [ws, fakeTmp, data, state, join(root, "config")]) mkdirSync(d, { recursive: true });
  mkdirSync(externalWorkspaceDir(root, ws), { recursive: true });
  return { base, ws, root, fakeTmp, data, state };
}
type Env = ReturnType<typeof makeEnv>;
const inStore = <T>(e: Env, fn: () => T): T => withLearningStorage({ root: e.root, forbiddenRoots: [e.fakeTmp] }, fn);
const PAD = "Check the row count against the requested page size before the stored cursor is advanced, then report any gap.";

function seed(e: Env, count: number, tagCount = 3): string[] {
  const keys: string[] = [];
  inStore(e, () => {
    const caps = createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" });
    for (let i = 0; i < count; i += 1) {
      const n = String(i).padStart(3, "0");
      const res = caps.userTurn.recordUserDecision({
        eventId: `ev-${n}`,
        claimKey: `rule.n${n}`,
        summary: `Release checklist item ${n}. ${PAD}`,
        conditions: "Within this repository.",
        tags: ["release", "checklist", `area-marker-number-${String(i % tagCount).padStart(3, "0")}`],
      });
      expect(res.accepted).toBe(true);
      keys.push(`rule.n${n}`);
    }
  });
  return keys;
}
const PROMPT = "Prepare the release checklist for merge.";
const recall = (e: Env, extra: Record<string, unknown>) =>
  inStore(e, () => runRecallPipeline({ workspace: e.ws, principal: "owner", query: PROMPT, ...extra } as never));
const headerOf = (context: string, key: string): string =>
  context.split("\n").find((l) => l.startsWith("[") && l.includes(`claim=${key} `) || l.startsWith("[") && l.includes(`claim=${key}]`))  ?? "";
type Expanded = { claimKey: string; status: string; revisionId: string | null };

describe("R1.2-1 multi expand", () => {
  test("1. schema: expandKeys is an optional array of at most 8, tool list unchanged", () => {
    const tool = MCP_TOOLS.find((t) => t.name === "ls_recall")!;
    const props = (tool.inputSchema as { properties: Record<string, { type?: string; maxItems?: number }> }).properties;
    expect(props.expandKeys?.type).toBe("array");
    expect(props.expandKeys?.maxItems).toBe(8);
    expect(props.expand).toBeDefined();
    expect(validateToolCall("ls_recall", { query: "q", expandKeys: ["a.b", "c.d"] }).ok).toBe(true);
    const nine = Array.from({ length: 9 }, (_, i) => `k${i}`);
    expect(validateToolCall("ls_recall", { query: "q", expandKeys: nine }).ok).toBe(false);
    expect(validateToolCall("ls_recall", { query: "q", expand: "z", expandKeys: nine.slice(0, 8) }).ok).toBe(false);
    for (const bad of ["a", [1], [""], [" a"], ["a\nb"], ["MEMORY_ENTRY_META_JSON:x"]]) {
      expect(validateToolCall("ls_recall", { query: "q", expandKeys: bad }).ok, JSON.stringify(bad)).toBe(false);
    }
  });

  test("2. several notes reach detail level in one delivery; others stay summary; statuses in request order", () => {
    const e = makeEnv();
    const k = seed(e, 6);
    const res = recall(e, { expandKeys: [k[4], k[1], "rule.absent", k[4]] });
    expect(res.status).toBe("injected");
    for (const key of [k[4]!, k[1]!]) expect(headerOf(res.context, key), key).toContain("level=detail");
    for (const key of [k[0]!, k[2]!]) expect(headerOf(res.context, key), key).toContain("level=summary");
    const all = res.structuredContent.expandedAll as Expanded[];
    expect(all.map((x) => [x.claimKey, x.status])).toEqual([[k[4]!, "delivered"], [k[1]!, "delivered"], ["rule.absent", "not_found"]]);
    expect(res.structuredContent.expanded).toBeUndefined();
  });

  test("3. expand and expandKeys merge, expand first; single expand keeps the old shape", () => {
    const e = makeEnv();
    const k = seed(e, 4);
    const both = recall(e, { expand: k[2], expandKeys: [k[0], k[2]] });
    expect((both.structuredContent.expandedAll as Expanded[]).map((x) => x.claimKey)).toEqual([k[2]!, k[0]!]);
    expect((both.structuredContent.expanded as Expanded).claimKey).toBe(k[2]!);
    const one = recall(e, { expand: k[3] });
    expect((one.structuredContent.expanded as Expanded).status).toBe("delivered");
    expect(one.structuredContent.expandedAll).toBeUndefined();
  });

  test("4. MCP tools/call passes expandKeys through", () => {
    const e = makeEnv();
    const k = seed(e, 4);
    const cfg = join(e.root, "config", "mcp.json");
    writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, workspaces: [{ path: e.ws, authenticatedPrincipal: "owner" }] }));
    const srv = createLearningMcpServer({ configPath: cfg, workspace: e.ws, forbiddenRoots: [e.fakeTmp], env: { LEARNING_SCIENTIST_HOME: e.root } });
    srv.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }));
    srv.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    const out = JSON.parse(srv.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ls_recall", arguments: { query: PROMPT, expandKeys: [k[0], k[1]] } } }))!);
    expect(out.result.isError).toBe(false);
    expect((out.result.structuredContent.expandedAll as Expanded[]).map((x) => x.status)).toEqual(["delivered", "delivered"]);
  });
});

describe("R1.2-2 exact texts", () => {
  // The expected texts live in the internal design folder, which the public export omits.
  test.skipIf(!existsSync(TEXT))("5. rules template, server instructions and ls_recall description match the spec files", () => {
    expect(readFileSync(join(REPO, "docs/learning-scientist/oss/templates/mcp/rules.md"), "utf8")).toBe(readFileSync(join(TEXT, "rules.md"), "utf8"));
    const srv = createLearningMcpServer({ configPath: "/nonexistent/r12.json" });
    const init = JSON.parse(srv.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }))!);
    expect(init.result.instructions).toBe(readFileSync(join(TEXT, "server-instructions.txt"), "utf8"));
    expect(MCP_TOOLS.find((t) => t.name === "ls_recall")!.description as string).toBe(readFileSync(join(TEXT, "ls_recall-description.txt"), "utf8") as string);
  });
});

function claudeHook(e: Env, over: Record<string, unknown> = {}, turn = "p1"): string {
  const cfg = join(e.base, `cc-${turn}.json`);
  writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, workspace: e.ws, authenticatedPrincipal: "owner", claudeCodeVersion: "2.1.340", tagTable: true, textPrefetch: true, ...over }));
  const out = runClaudeHookEntry({
    argv: ["--config", cfg],
    stdinText: JSON.stringify({ session_id: `s-${turn}`, prompt_id: turn, cwd: e.ws, hook_event_name: "UserPromptSubmit", prompt: PROMPT }),
    forbiddenRoots: [e.fakeTmp],
    env: { LEARNING_SCIENTIST_HOME: e.root },
  });
  return JSON.parse(out.stdout).hookSpecificOutput.additionalContext as string;
}
function agyHook(e: Env): string {
  const cfg = join(e.base, "agy.json");
  writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, workspace: e.ws, authenticatedPrincipal: "owner", agyVersion: "2.39.0", agyDataDir: e.data, stateDir: e.state, auditLog: join(e.base, "audit.jsonl"), tagTable: true, textPrefetch: true }));
  const logs = join(e.data, "brain", "conv-1", ".system_generated", "logs");
  mkdirSync(logs, { recursive: true });
  const out = runAgyHookEntry({
    argv: ["--config", cfg, "--event", "PreInvocation"],
    stdinText: JSON.stringify({ conversationId: "conv-1", initialNumSteps: 1, invocationNum: 0, lastUserInput: PROMPT, transcriptPath: join(logs, "transcript_full.jsonl"), workspacePaths: [e.ws] }),
    forbiddenRoots: [e.fakeTmp],
    env: { LEARNING_SCIENTIST_HOME: e.root },
  });
  return JSON.parse(out.stdout).injectSteps[0].systemMessage.systemMessage as string;
}
const noteCount = (s: string) => s.split("\n").filter((l) => l.startsWith("[") && l.includes("claim=rule.")).length;
const tagTableBytes = (s: string) => {
  const lines = s.split("\n");
  const i = lines.findIndex((l) => l.includes("area-marker-number-") && l.includes("("));
  return i < 0 ? 0 : bytes(`${lines[i - 1]}\n${lines[i]}`);
};

describe("R1.2-3 hook soft budget", () => {
  for (const [host, run] of [["claude", claudeHook], ["agy", agyHook]] as const) {
    test(`6. ${host}: default injection is at most 4096 bytes, with notes and a capped tag table`, () => {
      const e = makeEnv();
      seed(e, 80, 150);
      const out = run(e);
      expect(bytes(out)).toBeLessThanOrEqual(SOFT);
      expect(noteCount(out)).toBeGreaterThanOrEqual(3);
      expect(tagTableBytes(out)).toBeGreaterThan(0);
      expect(tagTableBytes(out)).toBeLessThanOrEqual(1536);
    }, 90_000);
  }

  test("7. an explicit contextBudgetBytes still governs", () => {
    const e = makeEnv();
    seed(e, 40);
    const out = claudeHook(e, { contextBudgetBytes: 12_000 });
    expect(bytes(out)).toBeGreaterThan(SOFT);
    expect(bytes(out)).toBeLessThanOrEqual(12_000);
  });

  test("8. mandatory notes are all injected even beyond the soft budget", () => {
    const e = makeEnv();
    seed(e, 20);
    const dbPath = readdirSync(externalWorkspaceDir(e.root, e.ws), { recursive: true }).map(String).find((f) => f.endsWith("notebook.sqlite"))!;
    const db = new Database(join(externalWorkspaceDir(e.root, e.ws), dbPath));
    db.run("UPDATE note_lifecycle SET mandatory = 1 WHERE revision_id IN (SELECT revision_id FROM note_lifecycle ORDER BY revision_id LIMIT 12)");
    db.close();
    const out = claudeHook(e);
    expect(out.split("\n").filter((l) => l.startsWith("[") && l.includes("mandatory=true")).length).toBe(12);
    expect(noteCount(out)).toBe(12);
  });
});
