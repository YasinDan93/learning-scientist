// 0.4.0 frozen acceptance tests for batch queries and unchanged hook config (design group, 0 model calls). Spec r11-040-spec.md section 6.
// Implementers must not edit this file.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { externalWorkspaceDir, withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";

const REPO = resolve(import.meta.dir, "../..");
const DEFAULTS = "Defaults unless marked: status=current, validity=supported_in_context, level=summary, scope=project, proof=user_decided.";
const MORE = "More matching notes (use expandKeys): ";
const DROP = new Set(["status=current", "validity=supported_in_context", "level=summary", "scope=project", "proof=user_decided"]);
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const PROMPT = "Prepare the release checklist for merge.";
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeEnv() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r040-")));
  dirs.push(base);
  const ws = join(base, "ws");
  const root = join(base, "home", ".learning-scientist");
  const fakeTmp = join(base, "sandbox-tmp");
  for (const d of [ws, fakeTmp, join(root, "config")]) mkdirSync(d, { recursive: true });
  mkdirSync(externalWorkspaceDir(root, ws), { recursive: true });
  const cfg = join(root, "config", "mcp.json");
  writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, storageRoot: root, workspaces: [{ path: ws, authenticatedPrincipal: "owner" }] }));
  return { base, ws, root, fakeTmp, cfg };
}
type Env = ReturnType<typeof makeEnv>;
const inStore = <T>(e: Env, fn: () => T): T => withLearningStorage({ root: e.root, forbiddenRoots: [e.fakeTmp] }, fn);
function sql(e: Env, fn: (db: Database) => void): void {
  const db = new Database(join(externalWorkspaceDir(e.root, e.ws), "notebook.sqlite"));
  try {
    fn(db);
  } finally {
    db.close();
  }
}

function seed(e: Env, count: number, text: (n: string) => string = (n) => `Release checklist item ${n}. Check the row count against the requested page size before the stored cursor is advanced.`): string[] {
  const keys: string[] = [];
  inStore(e, () => {
    const caps = createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" });
    for (let i = 0; i < count; i += 1) {
      const n = String(i).padStart(3, "0");
      const res = caps.userTurn.recordUserDecision({
        eventId: `ev-${n}`,
        claimKey: `rule.n${n}`,
        summary: text(n),
        conditions: "Within this repository.",
        tags: ["release", "checklist", `area-${String(i % 30).padStart(2, "0")}`],
      });
      expect(res.accepted).toBe(true);
      keys.push(`rule.n${n}`);
    }
  });
  return keys;
}

type ToolResult = { content: { text: string }[]; structuredContent: Record<string, any>; isError: boolean };
function call(e: Env, name: string, args: Record<string, unknown>): ToolResult {
  const server = createLearningMcpServer({
    configPath: e.cfg,
    workspace: e.ws,
    forbiddenRoots: [e.fakeTmp],
    env: { HOME: join(e.base, "home"), LEARNING_SCIENTIST_HOME: e.root },
  });
  expect(server.state).toBe("ready");
  const res = JSON.parse(server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }))!);
  expect(res.error).toBeUndefined();
  return res.result;
}
const recall = (e: Env, extra: Record<string, unknown> = {}) => call(e, "ls_recall", { query: PROMPT, ...extra });
const whole = (r: ToolResult) => r.content.map((c) => c.text).join("\n\n");
const context = (r: ToolResult): string => r.content[0]!.text;

const noteHeaders = (ctx: string) => ctx.split("\n").filter((l) => l.startsWith("[") && l.includes(" | rev="));
const keyOf = (header: string) => header.slice(1).split(" | ")[0]!.replace(/\]$/, "");
const headerOf = (ctx: string, key: string) => noteHeaders(ctx).find((h) => keyOf(h) === key) ?? "";
function accounting(ctx: string): { delivered: string[]; listed: string[]; extra: number } {
  const delivered = noteHeaders(ctx).map(keyOf);
  const line = ctx.split("\n").find((l) => l.startsWith(MORE));
  if (!line) return { delivered, listed: [], extra: 0 };
  let body = line.slice(MORE.length);
  let extra = 0;
  const tail = /, \.\.\. \(\+(\d+) more\)$/.exec(body);
  if (tail) {
    extra = Number(tail[1]);
    body = body.slice(0, tail.index);
  }
  return { delivered, listed: body.split(", "), extra };
}
// true when the server refuses the arguments (protocol error or tool error)
function err(e: Env, args: Record<string, unknown>): boolean {
  const server = createLearningMcpServer({ configPath: e.cfg, workspace: e.ws, forbiddenRoots: [e.fakeTmp], env: { HOME: join(e.base, "home"), LEARNING_SCIENTIST_HOME: e.root } });
  const res = JSON.parse(server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ls_recall", arguments: args } }))!);
  return res.error !== undefined || res.result.isError === true;
}
const distinct = (e: Env) =>
  inStore(e, () => {
    const caps = createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" });
    for (const [key, tag, summary] of [
      ["rule.alpha", "alpha", "Alpha invoices are rounded half even before totals."],
      ["rule.bravo", "bravo", "Bravo exports keep the header row in every part."],
    ] as const) {
      expect(caps.userTurn.recordUserDecision({ eventId: `ev-${key}`, claimKey: key, summary, conditions: "Within this repository.", tags: [tag] }).accepted).toBe(true);
    }
  });
const q = (query: string, tag?: string) => (tag === undefined ? { query } : { query, tags: [tag] });

describe("0.4.0 batch queries", () => {
  test("1. one call returns the notes of every item, each note once", () => {
    const e = makeEnv();
    distinct(e);
    const r = call(e, "ls_recall", { queries: [q("alpha invoices", "alpha"), q("bravo exports", "bravo"), q("alpha rounding", "alpha")] });
    expect(r.isError).toBeFalsy();
    expect(noteHeaders(context(r)).map(keyOf).sort()).toEqual(["rule.alpha", "rule.bravo"]);
    expect(context(r).split("\n")[0]).toBe(DEFAULTS);
    expect(whole(r)).not.toContain("No matches for");
    expect(r.content.length).toBe(1);
  });

  test("2. a missed item is named and the tag table is appended", () => {
    const e = makeEnv();
    distinct(e);
    const r = call(e, "ls_recall", { queries: [q("alpha invoices", "alpha"), q("zzqx vvkw")] });
    expect(whole(r)).toContain("No matches for query #2.");
    expect(r.content.length).toBeGreaterThan(1);
  });

  test("3. a top level query counts as the first of at most eight items", () => {
    const e = makeEnv();
    distinct(e);
    const items = (n: number) => Array.from({ length: n }, () => q("alpha", "alpha"));
    expect(err(e, { queries: items(8) })).toBe(false);
    expect(err(e, { query: "alpha", queries: items(7) })).toBe(false);
    expect(err(e, { query: "alpha", queries: items(8) })).toBe(true);
    expect(err(e, { queries: items(9) })).toBe(true);
  });

  test("4. bad shapes are rejected", () => {
    const e = makeEnv();
    for (const args of [{}, { queries: [] }, { queries: [{ tags: ["a"] }] }, { queries: [{ query: "a", extra: 1 }] }, { queries: "a" }, { tags: ["a"], queries: [q("a")] }]) {
      expect(err(e, args)).toBe(true);
    }
  });

  test("5. many matching notes stay under the limit and none are dropped silently", () => {
    const e = makeEnv();
    const keys = seed(e, 60);
    const r = call(e, "ls_recall", { queries: Array.from({ length: 8 }, (_, i) => q("release checklist", `area-${String(i).padStart(2, "0")}`)) });
    expect(bytes(whole(r))).toBeLessThanOrEqual(7168);
    const a = accounting(context(r));
    expect(new Set(a.delivered).size).toBe(a.delivered.length);
    for (const k of [...a.delivered, ...a.listed]) expect(keys).toContain(k);
    expect(a.listed.filter((k) => a.delivered.includes(k))).toEqual([]);
  });

  test("6. server instructions, tool description and rules match the spec files", () => {
    const dir = join(REPO, "docs/learning-scientist/product/r11-040-text"); // internal tree only
    const text = (n: string) => readFileSync(join(dir, n), "utf8").replaceAll("\r\n", "\n").trimEnd();
    const rules = readFileSync([join(REPO, "docs/learning-scientist/oss/templates/mcp/rules.md"), join(REPO, "templates/mcp/rules.md")].find(existsSync)!, "utf8").replaceAll("\r\n", "\n");
    expect(rules).toContain("`queries`");
    if (existsSync(dir)) {
      const e = makeEnv();
      const server = createLearningMcpServer({ configPath: e.cfg, workspace: e.ws, forbiddenRoots: [e.fakeTmp], env: { HOME: join(e.base, "home"), LEARNING_SCIENTIST_HOME: e.root } });
      const ask = (method: string, params: Record<string, unknown>) => JSON.parse(server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))!).result;
      expect(ask("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } }).instructions).toBe(text("server-instructions.txt"));
      expect(ask("tools/list", {}).tools.find((t: { name: string }) => t.name === "ls_recall").description).toBe(text("ls_recall-description.txt"));
      expect(rules.trimEnd()).toBe(text("rules.md"));
    }
    expect(bytes(rules)).toBeLessThanOrEqual(2560);
  });
});
