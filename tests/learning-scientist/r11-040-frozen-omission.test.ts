// 0.4.0 frozen regression: matched notes are never dropped without saying so (design group, 0 model calls). Spec r11-040-spec.md section 6.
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
  const only = /^\+(\d+) more$/.exec(body); // no key fits: count only
  if (only) return { delivered, listed: [], extra: Number(only[1]) };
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

// every matched note is delivered, listed by key, or counted in "(+N more)"
function conserved(r: ToolResult, total: number): void {
  expect(bytes(whole(r))).toBeLessThanOrEqual(7168);
  const a = accounting(context(r));
  expect(new Set(a.delivered).size).toBe(a.delivered.length);
  expect(a.listed.filter((k) => a.delivered.includes(k))).toEqual([]);
  expect(a.delivered.length + a.listed.length + a.extra).toBe(total);
}
const eight = () => Array.from({ length: 8 }, (_, i) => (i === 0 ? q("release") : q("other", `area-0${i}`)));

describe("0.4.0 no silent omission", () => {
  for (const [label, size] of [["ninth note at the limit", 265], ["just under", 262], ["short", 120], ["longer", 300]] as const) {
    test(`single and batch account for all nine notes: ${label}`, () => {
      const e = makeEnv();
      seed(e, 9, (n) => "限".repeat(size) + n);
      for (const args of [{ query: "release" }, { queries: eight() }]) conserved(call(e, "ls_recall", args), 9);
    });
  }

  // one notebook per test: a single looping test exceeded the 30 s limit on the Windows runner
  for (const count of [9, 14]) {
    for (let size = 236; size <= 296; size += 4) {
      test(`sweep: ${count} notes of size ${size}`, () => {
        const e = makeEnv();
        seed(e, count, (n) => "限".repeat(size) + n);
        conserved(call(e, "ls_recall", { queries: eight() }), count);
      });
    }
  }
});

// Round 2: one long key must not hide shorter ones or cost the mandatory notes.
function keyed(e: Env, keys: readonly string[], mandatory: number): void {
  inStore(e, () => {
    const caps = createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" });
    keys.forEach((claimKey, i) => {
      const n = String(i).padStart(3, "0");
      expect(caps.userTurn.recordUserDecision({ eventId: `ev-${n}`, claimKey, summary: "限".repeat(290) + n, conditions: "Within this repository.", tags: ["release", "checklist", `area-${String(i % 30).padStart(2, "0")}`] }).accepted).toBe(true);
    });
  });
  sql(e, (db) => {
    for (const k of keys.slice(0, mandatory)) {
      db.query("UPDATE note_lifecycle SET mandatory=1 WHERE revision_id IN (SELECT revision_id FROM note_revisions WHERE claim_key = ?)").run(k);
    }
  });
}
const must = Array.from({ length: 7 }, (_, i) => `aaa00${i}`);
const paths = () => [{ query: "release" }, { queries: [q("release"), q("checklist")] }, { queries: [q("release"), q("checklist")], expandKeys: ["aaa000"] }];
function mandatoryKept(r: ToolResult, total: number): string[] {
  expect(r.structuredContent.status).toBe("injected");
  expect(bytes(whole(r))).toBeLessThanOrEqual(7168);
  const a = accounting(context(r));
  for (const k of must) expect(a.delivered).toContain(k);
  expect(a.listed.filter((k) => a.delivered.includes(k))).toEqual([]);
  expect(a.delivered.length + a.listed.length + a.extra).toBe(total);
  return a.listed;
}

describe("0.4.0 long keys", () => {
  for (const [label, long, short] of [["ascii", "b" + "x".repeat(255), "c"], ["multibyte", "b" + "键".repeat(80), "c"]] as const) {
    for (const [order, pair] of [["long first", [long, short]], ["short first", ["b", "c" + long.slice(1)]]] as const) {
      test(`${label}, ${order}: the short key is listed and mandatory notes stay`, () => {
        const e = makeEnv();
        keyed(e, [...must, ...pair], 7);
        for (const args of paths()) {
          const listed = mandatoryKept(call(e, "ls_recall", args), 9);
          expect(listed.length).toBe(1);
          expect(listed[0]!.length).toBe(1);
        }
      });
    }
  }

  test("when no key fits, the count is reported and mandatory notes stay", () => {
    const e = makeEnv();
    keyed(e, [...must, "b" + "x".repeat(255), "c" + "x".repeat(255)], 7);
    for (const args of paths()) expect(mandatoryKept(call(e, "ls_recall", args), 9)).toEqual([]);
  });
});
