// 0.4.1 frozen acceptance tests (design group, 0 model calls). Spec: docs/learning-scientist/product/r11-041-spec.md (design group, 0 model calls). Spec r11-040-spec.md section 6.
// Implementers must not edit this file.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { LEARNING_SCIENTIST_VERSION } from "../../src/learning-scientist/cli/main.ts";
import { createLearningMcpServer, SERVER_VERSION } from "../../src/learning-scientist/mcp/server.ts";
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
function client(e: Env, name: string | null) {
  const server = createLearningMcpServer({ configPath: e.cfg, workspace: e.ws, forbiddenRoots: [e.fakeTmp], env: { HOME: join(e.base, "home"), LEARNING_SCIENTIST_HOME: e.root } });
  const send = (method: string, params: Record<string, unknown>) => JSON.parse(server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))!);
  if (name !== null) send("initialize", { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name, version: "2.1.353" } });
  return (args: Record<string, unknown>, tool = "ls_recall") => send("tools/call", { name: tool, arguments: args });
}
const res = (e: Env, name: string | null, args: Record<string, unknown>) => client(e, name)(args).result as ToolResult & { structuredContent?: Record<string, any> };
function revsInReceipt(e: Env, id: string): string[][] {
  const out: string[][] = [];
  sql(e, (db) => {
    for (const row of db.query("SELECT manifest_json FROM delivery_receipts WHERE delivery_id = ?").all(id) as { manifest_json: string }[]) out.push(JSON.parse(row.manifest_json).revisionIds);
  });
  return out;
}
const revsInText = (text: string) => noteHeaders(text).map((h) => h.split(" | rev=")[1]!.split(" | ")[0]!.replace(/\]$/, "")).sort();
const eight = () => Array.from({ length: 8 }, (_, i) => (i === 0 ? q("release") : q("release", `area-0${i}`)));

describe("0.4.1 Claude Code sees only the capped text", () => {
  test("1. claude-code gets no structuredContent, others keep it", () => {
    const e = makeEnv();
    seed(e, 40);
    for (const args of [{ query: "release" }, { queries: eight() }, { query: "release", expandKeys: ["rule.n001"] }]) {
      const cc = res(e, "claude-code", args);
      expect(cc.structuredContent).toBeUndefined();
      expect(cc.isError).toBeFalsy();
      expect(bytes(whole(cc))).toBeLessThanOrEqual(7168);
      expect(bytes(JSON.stringify(cc.content))).toBeLessThan(9000);
      expect(noteHeaders(context(cc)).length).toBeGreaterThan(0);
      for (const other of ["codex-mcp-client", "antigravity-client", "Claude-Code-like", null]) {
        expect(res(e, other, args).structuredContent!.status).toBe("injected");
      }
    }
  });

  test("2. other tools are unchanged for claude-code", () => {
    const e = makeEnv();
    seed(e, 3);
    expect((client(e, "claude-code")({}, "ls_tags").result as ToolResult).structuredContent).toBeDefined();
  });

  test("3. a status with no notes and unknown keys are spelled out in the text", () => {
    const e = makeEnv();
    const empty = whole(res(e, "claude-code", { query: "release" }));
    expect(empty).toContain("ls_recall: ");
    seed(e, 3);
    const missing = whole(res(e, "claude-code", { query: "release", expandKeys: ["rule.nope"] }));
    expect(missing).toContain("Not found: rule.nope");
  });

  test("4. the added lines stay under the limit", () => {
    const e = makeEnv();
    seed(e, 9, (n) => "限".repeat(290) + n);
    const r = res(e, "claude-code", { queries: eight(), expandKeys: ["rule.nope"] });
    expect(bytes(whole(r))).toBeLessThanOrEqual(7168);
    expect(whole(r)).toContain("Not found: rule.nope");
  });
});

describe("0.4.1 expand without a query", () => {
  test("5. expandKeys or expand alone returns just those notes", () => {
    const e = makeEnv();
    seed(e, 12);
    for (const [args, want] of [[{ expandKeys: ["rule.n003", "rule.n007"] }, ["rule.n003", "rule.n007"]], [{ expand: "rule.n005" }, ["rule.n005"]]] as const) {
      for (const name of ["claude-code", "other"]) {
        const r = res(e, name, args);
        expect(r.isError).toBeFalsy();
        expect(noteHeaders(context(r)).map(keyOf).sort()).toEqual([...want]);
        expect(r.content.length).toBe(1);
      }
    }
  });

  test("6. mandatory notes come along, unknown keys are named", () => {
    const e = makeEnv();
    keyed(e, ["must.a", "opt.b", "opt.c"], 1);
    const r = res(e, "other", { expandKeys: ["opt.c", "rule.nope"] });
    expect(noteHeaders(context(r)).map(keyOf).sort()).toEqual(["must.a", "opt.c"]);
    expect(whole(r)).toContain("Not found: rule.nope");
  });

  test("7. empty calls stay rejected", () => {
    const e = makeEnv();
    seed(e, 2);
    for (const args of [{}, { tags: ["release"] }, { expandKeys: [] }]) {
      const out = client(e, "other")(args);
      expect(out.error !== undefined || out.result.isError === true).toBe(true);
    }
  });
});

describe("0.4.1 receipts match what was shown", () => {
  for (const [label, args] of [["single", { query: "release" }], ["batch", { queries: eight() }], ["batch with expand", { queries: eight(), expandKeys: ["rule.n030"] }], ["expand only", { expandKeys: ["rule.n002"] }]] as const) {
    test(`8. ${label}`, () => {
      const e = makeEnv();
      seed(e, 40);
      const r = res(e, "other", args);
      const receipts = revsInReceipt(e, r.structuredContent!.deliveryId);
      expect(receipts.length).toBe(1);
      expect([...receipts[0]!].sort()).toEqual(revsInText(context(r)));
    });
  }

  test("9. version", () => {
    expect(SERVER_VERSION).toBe("0.10.0");
    expect(LEARNING_SCIENTIST_VERSION).toBe("0.10.0");
  });
});

// Added in rework round 1: unknown keys are never dropped silently when mandatory notes leave little room.
describe("0.4.1 unknown keys under a tight budget", () => {
  // One test per budget slice: a single 450-call test exceeded the 30 s CI timeout on Windows.
  let answered = 0;
  const slices = Array.from({ length: 8 }, (_, i) => [1200 + i * 380, Math.min(4200, 1200 + i * 380 + 360)] as const);
  for (const [label, ch] of [["ascii", "a"], ["multibyte", "限"]] as const) {
    // Explicit limit: Windows runners take about 30 s for one slice.
    for (const [from, to] of slices) test(`10. ${label} ${from}-${to}`, () => {
      const e = makeEnv();
      const keys = Array.from({ length: 10 }, (_, i) => `r.${String(i).padStart(3, "0")}${i % 2 === 0 ? "k".repeat(120) : ""}`);
      inStore(e, () => {
        const caps = createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" });
        keys.forEach((claimKey, i) => expect(caps.userTurn.recordUserDecision({ eventId: `ev-${i}`, claimKey, summary: ch.repeat(250) + i, conditions: "Within this repository.", tags: ["release"] }).accepted).toBe(true));
      });
      sql(e, (db) => {
        for (const k of keys.slice(0, 3)) db.query("UPDATE note_lifecycle SET mandatory=1 WHERE revision_id IN (SELECT revision_id FROM note_revisions WHERE claim_key = ?)").run(k);
      });
      const unknown = ["no.such1", "no.such2", "no.such3"];
      for (let budget = from; budget <= to; budget += 20) {
        writeFileSync(e.cfg, JSON.stringify({ schemaVersion: 1, storageRoot: e.root, workspaces: [{ path: e.ws, authenticatedPrincipal: "owner", contextBudgetBytes: budget }] }));
        for (const extra of [[keys[1]!, keys[3]!], [keys[3]!], []]) {
          const r = res(e, "other", { expandKeys: [...unknown, ...extra] });
          if (r.structuredContent!.status !== "injected") continue;
          answered += 1;
          const text = whole(r);
          expect(bytes(text)).toBeLessThanOrEqual(budget);
          const got = noteHeaders(text).map(keyOf);
          for (const k of keys.slice(0, 3)) expect(got).toContain(k);
          const named = text.split("\n").filter((l) => l.startsWith("More matching") || l.startsWith("Not found")).join(" ");
          const silent = [...unknown, ...extra].filter((w) => !got.includes(w) && !named.includes(w) && !/\+\d+ more/.test(named));
          expect({ budget, silent }).toEqual({ budget, silent: [] });
        }
      }
    }, 180_000);
  }
  test("10. enough of the slices answered", () => expect(answered).toBeGreaterThan(40));
});

// Added in rework round 2 (release review NO-GO): every requested key has a visible fate, also when the queries are narrower than the expansion.
describe("0.4.1 requested keys are never dropped silently", () => {
  const ten = Array.from({ length: 10 }, (_, i) => `rule.n${String(i).padStart(3, "0")}`);
  const fates = (text: string, wanted: readonly string[]) => {
    const got = noteHeaders(text).map(keyOf);
    const lines = text.split("\n").filter((l) => l.startsWith("More matching") || l.startsWith("Not found"));
    const named = lines.join(" ");
    const counted = lines.reduce((a, l) => a + Number(/\+(\d+) more/.exec(l)?.[1] ?? 0), 0);
    const unnamed = wanted.filter((w) => !got.includes(w) && !named.includes(w));
    return { got, unnamed: unnamed.length, counted };
  };

  test("11. the review's case: two narrow queries plus eight expand keys", () => {
    const e = makeEnv();
    keyed(e, ten, 2);
    const args = { queries: [q("lookup", "area-02"), q("lookup", "area-03")], expandKeys: ten.slice(2) };
    for (const name of ["claude-code", "other"]) {
      const text = whole(res(e, name, args));
      expect(bytes(text)).toBeLessThanOrEqual(7168);
      const f = fates(text, ten.slice(2));
      expect(f.got.length).toBe(7);
      for (const k of ["rule.n007", "rule.n008", "rule.n009"]) expect(text.split("\n").find((l) => l.startsWith("More matching"))).toContain(k);
    }
    const r = res(e, "other", args);
    expect(revsInReceipt(e, r.structuredContent!.deliveryId)[0]!.length).toBe(7);
  });

  test("12. any query shape, any budget", () => {
    const e = makeEnv();
    keyed(e, ten, 2);
    const shapes: Record<string, unknown>[] = [
      { queries: [q("nomatch"), q("nothing")] },
      { queries: [q("lookup", "area-02"), q("nomatch")] },
      { queries: [q("lookup", "area-02"), q("lookup", "area-03")] },
      { query: "lookup", tags: ["area-02"] },
      { query: "nomatch" },
      {},
    ];
    const sets = [ten.slice(2), [ten[2]!, ten[9]!, "bad.key"], [...ten.slice(4, 8), "bad.one", "bad.two"], ["bad.one", "bad.two"]];
    let answered = 0;
    for (const budget of [undefined, 6000, 4000, 3000]) {
      if (budget !== undefined) writeFileSync(e.cfg, JSON.stringify({ schemaVersion: 1, storageRoot: e.root, workspaces: [{ path: e.ws, authenticatedPrincipal: "owner", contextBudgetBytes: budget }] }));
      for (const shape of shapes) {
        for (const wanted of sets) {
          const r = res(e, "claude-code", { ...shape, expandKeys: wanted });
          if (r.isError || /^ls_recall: (context_|invalid)/.test(whole(r))) continue;
          answered += 1;
          const f = fates(whole(r), wanted);
          expect({ shape, wanted: wanted.length, budget, missing: Math.max(0, f.unnamed - f.counted) }).toEqual({ shape, wanted: wanted.length, budget, missing: 0 });
          expect(bytes(whole(r))).toBeLessThanOrEqual(budget ?? 7168);
        }
      }
    }
    expect(answered).toBeGreaterThan(30);
  }, 60_000);

  test("13. tiny budget with nothing to show still counts unknown keys or reports the budget", () => {
    const e = makeEnv();
    keyed(e, ten.slice(0, 3), 0);
    for (let budget = 36; budget <= 90; budget += 1) {
      writeFileSync(e.cfg, JSON.stringify({ schemaVersion: 1, storageRoot: e.root, workspaces: [{ path: e.ws, authenticatedPrincipal: "owner", contextBudgetBytes: budget }] }));
      for (const args of [{ queries: [q("nomatch")], expand: "xyz" }, { expandKeys: ["absent", "missing"] }]) {
        const text = whole(res(e, "claude-code", args));
        expect(bytes(text)).toBeLessThanOrEqual(budget);
        const told = /Not found|context_budget_exceeded/.test(text);
        // "ls_recall: context_budget_exceeded" is 34 bytes, so from 36 bytes there is always room to say something.
        expect({ budget, told }).toEqual({ budget, told: true });
      }
    }
  });
});
