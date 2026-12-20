// R1.3 frozen acceptance (design group): note dates and one-tree recall. Spec: r11-r1-3-spec.md.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runClaudeHookEntry } from "../../src/learning-scientist/host/claude-code/hook-entry.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { runRecallPipeline } from "../../src/learning-scientist/session/recall-pipeline.ts";
import { externalWorkspaceDir, withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";

const REPO = resolve(import.meta.dir, "../..");
const TEXT = join(REPO, "docs/learning-scientist/product/r11-040-text");
const bytes = (s: string) => Buffer.byteLength(s, "utf8");
const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop()!, { recursive: true, force: true });
});

function makeEnv() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r13-")));
  dirs.push(base);
  const ws = join(base, "ws");
  const root = join(base, "home", ".learning-scientist");
  const fakeTmp = join(base, "sandbox-tmp");
  for (const d of [ws, fakeTmp, join(root, "config")]) mkdirSync(d, { recursive: true });
  mkdirSync(externalWorkspaceDir(root, ws), { recursive: true });
  return { base, ws, root, fakeTmp };
}
type Env = ReturnType<typeof makeEnv>;
const inStore = <T>(e: Env, fn: () => T): T => withLearningStorage({ root: e.root, forbiddenRoots: [e.fakeTmp] }, fn);

/** Seeds user-confirmed notes `rule.a`, `rule.b`, ... and returns their revision ids by key. */
function seed(e: Env, names: string[]): Record<string, string> {
  inStore(e, () => {
    const caps = createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" });
    for (const n of names) {
      const res = caps.userTurn.recordUserDecision({
        eventId: `ev-${n}`,
        claimKey: `rule.${n}`,
        summary: `Release checklist variant ${n}: check the row count against the page size before the cursor moves.`,
        conditions: "Within this repository.",
        tags: ["release", "checklist"],
      });
      expect(res.accepted).toBe(true);
    }
  });
  const out: Record<string, string> = {};
  sql(e, (db) => {
    for (const n of names) {
      out[n] = (db.query("SELECT revision_id AS r FROM note_revisions WHERE claim_key = ?").get(`rule.${n}`) as { r: string }).r;
    }
  });
  return out;
}
function sql(e: Env, fn: (db: Database) => void): void {
  const db = new Database(join(externalWorkspaceDir(e.root, e.ws), "notebook.sqlite"));
  try {
    fn(db);
  } finally {
    db.close();
  }
}
let linkSeq = 0;
function link(e: Env, source: string, target: string, kind: string): void {
  sql(e, (db) => {
    db.query("INSERT INTO note_links (link_id, source_revision_id, target_revision_id, kind, created_at, created_by) VALUES (?, ?, ?, ?, ?, ?)")
      .run(`link-test-${(linkSeq += 1)}`, source, target, kind, Date.now(), "consolidation");
  });
}
const unconfirm = (e: Env, rev: string) =>
  sql(e, (db) => db.query("UPDATE note_revisions SET trust_tier = 'proposal', validity = 'proposed' WHERE revision_id = ?").run(rev));

const PROMPT = "Prepare the release checklist for merge.";
const recall = (e: Env, extra: Record<string, unknown> = {}) =>
  inStore(e, () => runRecallPipeline({ workspace: e.ws, principal: "owner", query: PROMPT, ...extra } as never));
/** Header lines of the delivered notes, in delivery order, as claim keys. */
const headers = (context: string): string[] => context.split("\n").filter((l) => l.startsWith("[status="));
const claimOf = (h: string): string => /\| claim=([^ |\]]+)/.exec(h)![1]!;
const order = (context: string): string[] => headers(context).map(claimOf);
const headerOf = (context: string, key: string): string => headers(context).find((h) => claimOf(h) === key) ?? "";
const field = (header: string, name: string): string | null => new RegExp(`\\| ${name}=([^ |\\]]+)`).exec(header)?.[1] ?? null;

function claudeHook(e: Env): string {
  const cfg = join(e.base, "cc.json");
  writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, workspace: e.ws, authenticatedPrincipal: "owner", claudeCodeVersion: "2.1.340", tagTable: true, textPrefetch: true }));
  const out = runClaudeHookEntry({
    argv: ["--config", cfg],
    stdinText: JSON.stringify({ session_id: `s-${"p1"}`, prompt_id: "p1", cwd: e.ws, hook_event_name: "UserPromptSubmit", prompt: PROMPT }),
    forbiddenRoots: [e.fakeTmp],
    env: { LEARNING_SCIENTIST_HOME: e.root },
  });
  return JSON.parse(out.stdout).hookSpecificOutput.additionalContext as string;
}

describe("R1.3-1 note dates", () => {
  test("1. every delivered header carries date= from the revision's createdAt (UTC), at any level", () => {
    const e = makeEnv();
    const r = seed(e, ["a", "b"]);
    sql(e, (db) => db.query("UPDATE note_revisions SET created_at = ? WHERE revision_id = ?").run(Date.UTC(2025, 2, 4, 23, 30), r.a!));
    const res = recall(e, { expandKeys: ["rule.b"] });
    expect(field(headerOf(res.context, "rule.a"), "date")).toBe("2025-03-04");
    expect(field(headerOf(res.context, "rule.a"), "level")).toBe("summary");
    expect(field(headerOf(res.context, "rule.b"), "level")).toBe("detail");
    expect(field(headerOf(res.context, "rule.b"), "date")).toBe(new Date().toISOString().slice(0, 10));
  });

  test("2. hook injection shows dates and stays within the 4,096 B soft budget", () => {
    const e = makeEnv();
    seed(e, Array.from({ length: 40 }, (_, i) => `n${String(i).padStart(2, "0")}`));
    const out = claudeHook(e);
    expect(bytes(out)).toBeLessThanOrEqual(4096);
    const lines = headers(out);
    expect(lines.length).toBeGreaterThan(0);
    for (const h of lines) expect(field(h, "date"), h).toMatch(/^\d{4}-\d{2}-\d{2}$/);
  });
});

describe("R1.3-2 one tree", () => {
  test("3. a confirmed note that merged or superseded older notes replaces them; explicit expand still reaches them", () => {
    for (const kind of ["merged_from", "supersedes"]) {
      const e = makeEnv();
      const r = seed(e, ["a", "b", "new"]);
      link(e, r.new!, r.a!, kind);
      link(e, r.new!, r.b!, kind);
      expect(order(recall(e).context), kind).toEqual(["rule.new"]);
      const asked = recall(e, { expandKeys: ["rule.a"] });
      expect(order(asked.context), kind).toContain("rule.a");
      expect(field(headerOf(asked.context, "rule.a"), "level")).toBe("detail");
      expect(order(asked.context)).not.toContain("rule.b");
    }
  });

  test("4. an unconfirmed newer note never hides anything; it follows its target marked variant_of", () => {
    for (const kind of ["merged_from", "supersedes", "derived_from"]) {
      const e = makeEnv();
      const r = seed(e, ["a", "b", "z"]);
      link(e, r.a!, r.b!, kind);
      unconfirm(e, r.a!);
      const res = recall(e);
      const seen = order(res.context);
      expect([...seen].sort(), kind).toEqual(["rule.a", "rule.b", "rule.z"]);
      expect(seen.indexOf("rule.a"), kind).toBe(seen.indexOf("rule.b") + 1);
      expect(field(headerOf(res.context, "rule.a"), "variant_of")).toBe("rule.b");
      expect(field(headerOf(res.context, "rule.b"), "variant_of")).toBeNull();
    }
  });

  test("5. a confirmed derived_from keeps both, newer first, the older one marked variant_of", () => {
    const e = makeEnv();
    const r = seed(e, ["a", "m", "z"]);
    link(e, r.z!, r.a!, "derived_from");
    const res = recall(e);
    const seen = order(res.context);
    expect(seen.indexOf("rule.a")).toBe(seen.indexOf("rule.z") + 1);
    expect(seen).toContain("rule.m");
    expect(field(headerOf(res.context, "rule.a"), "variant_of")).toBe("rule.z");
  });

  test("6. conflicting notes sit together and the second names the first", () => {
    const e = makeEnv();
    const r = seed(e, ["a", "m", "z"]);
    link(e, r.z!, r.a!, "conflicts_with");
    const res = recall(e);
    const seen = order(res.context);
    const i = seen.indexOf("rule.a");
    const j = seen.indexOf("rule.z");
    expect(Math.abs(i - j)).toBe(1);
    const second = seen[Math.max(i, j)]!;
    expect(field(headerOf(res.context, second), "conflicts_with")).toBe(seen[Math.min(i, j)]!);
  });

  test("7. a mandatory note is never folded", () => {
    const e = makeEnv();
    const r = seed(e, ["a", "new"]);
    sql(e, (db) => db.query("UPDATE note_lifecycle SET mandatory = 1 WHERE revision_id = ?").run(r.a!));
    link(e, r.new!, r.a!, "supersedes");
    expect([...order(recall(e).context)].sort()).toEqual(["rule.a", "rule.new"]);
  });

  test("8. links of a revision the confirmed note replaced still apply", () => {
    const e = makeEnv();
    const r = seed(e, ["a", "p", "new"]);
    link(e, r.p!, r.a!, "merged_from");
    sql(e, (db) => {
      db.query("UPDATE note_revisions SET superseded_target_revision_id = ? WHERE revision_id = ?").run(r.p!, r.new!);
      db.query("UPDATE note_revisions SET validity = 'superseded' WHERE revision_id = ?").run(r.p!);
      db.query("UPDATE note_lifecycle SET retention_state = 'revoked' WHERE revision_id = ?").run(r.p!);
    });
    expect(order(recall(e).context)).toEqual(["rule.new"]);
  });

  test("9. links whose source is gone, or whose target is missing, change nothing", () => {
    const e = makeEnv();
    const r = seed(e, ["a", "new"]);
    link(e, r.new!, "rev-does-not-exist", "supersedes");
    link(e, r.new!, r.a!, "supersedes");
    sql(e, (db) => db.query("UPDATE note_lifecycle SET retention_state = 'revoked' WHERE revision_id = ?").run(r.new!));
    expect(order(recall(e).context)).toEqual(["rule.a"]);
  });

  test("10. without links, order and delivery set are unchanged", () => {
    const e = makeEnv();
    seed(e, ["c", "a", "b"]);
    expect(order(recall(e).context)).toEqual(["rule.a", "rule.b", "rule.c"]);
  });
});

describe("R1.3-3 rules text", () => {
  test("11. the rules template matches the spec file and keeps rules + hook within 6 KB", () => {
    const rules = readFileSync([join(REPO, "docs/learning-scientist/oss/templates/mcp/rules.md"), join(REPO, "templates/mcp/rules.md")].find(existsSync)!, "utf8").replaceAll("\r\n", "\n");
    if (existsSync(TEXT)) expect(rules).toBe(readFileSync(join(TEXT, "rules.md"), "utf8").replaceAll("\r\n", "\n"));
    // 0.4.0 (r11-040-spec.md 2): rules budget raised from 2048 to 2304 for the pending-item sentence, then to 2560 for the batch-lookup sentence (section 6.4).
    expect(bytes(rules)).toBeLessThanOrEqual(2560);
  });
});
