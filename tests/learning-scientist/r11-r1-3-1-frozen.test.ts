// R1.3.1 frozen acceptance (design group): release-review fixes. Spec: r11-r1-3-1-spec.md.
// Implementers must not edit this file.
import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runClaudeHookEntry } from "../../src/learning-scientist/host/claude-code/hook-entry.ts";
import { validateToolCall } from "../../src/learning-scientist/mcp/tools.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { runRecallPipeline } from "../../src/learning-scientist/session/recall-pipeline.ts";
import { externalWorkspaceDir, withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";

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


function note(e: Env, key: string, summary: string, conditions = "Within this repository."): string {
  inStore(e, () => {
    const caps = createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" });
    const res = caps.userTurn.recordUserDecision({ eventId: `ev-${key.length}-${summary.length}`, claimKey: key, summary, conditions, tags: ["release", "checklist"] });
    expect(res.accepted).toBe(true);
  });
  let rev = "";
  sql(e, (db) => {
    rev = (db.query("SELECT revision_id AS r FROM note_revisions WHERE claim_key = ?").get(key) as { r: string }).r;
  });
  return rev;
}

describe("R1.3.1 release-review fixes", () => {
  test("1. a replacement that does not fit never removes the older note; one that fits still folds it", () => {
    const long = "n".repeat(110);
    const e = makeEnv();
    const r = seed(e, ["a", long]);
    expect(order(recall(e, { budgetBytes: 900 }).context)).toEqual(["rule.a"]);
    link(e, r[long]!, r.a!, "merged_from");
    expect(order(recall(e, { budgetBytes: 900 }).context)).toEqual(["rule.a"]);
    expect(order(recall(e).context)).toEqual([`rule.${long}`]);
  });

  test("2. a dependency-invalidated note cannot fold a valid one", () => {
    const e = makeEnv();
    const r = seed(e, ["b", "c"]);
    link(e, r.c!, r.b!, "supersedes");
    sql(e, (db) => db.query("UPDATE note_lifecycle SET dependency_invalidated = 1 WHERE revision_id = ?").run(r.c!));
    expect(order(recall(e).context)).toContain("rule.b");
  });

  test("3. user-written prefixes survive cross-block dedup", () => {
    const e = makeEnv();
    note(e, "rule.d", "[DEV] Restart the release worker", "[PROD] Restart the release worker");
    const res = recall(e, { expandKeys: ["rule.d"] });
    expect(res.context).toContain("[DEV] Restart the release worker");
    expect(res.context).toContain("[PROD] Restart the release worker");
  });

  // Revised in R1.3.2: a key that cannot be shown verbatim is referenced as rev:<revisionId>.
  test("4. a claim key that would break the header is shown as a revision reference", () => {
    const raw = "rule.a | part=two";
    const e = makeEnv();
    const a = note(e, raw, "Release checklist raw key variant.");
    const r = seed(e, ["z"]);
    unconfirm(e, a);
    link(e, a, r.z!, "conflicts_with");
    for (const asked of [raw, `rev:${a}`]) {
      const res = recall(e, { expandKeys: [asked] });
      const all = res.structuredContent.expandedAll as { status: string; claimKey: string; revisionId: string }[];
      expect(all.map((x) => [x.claimKey, x.status, x.revisionId]), asked).toEqual([[asked, "delivered", a]]);
      const lines = headers(res.context).join("\n");
      expect(lines, asked).toContain(`claim=rev:${a}`);
      expect(lines, asked).not.toContain("| part=two");
    }
  });

  test("5. expand and expandKeys accept keys as long as the write path allows (256)", () => {
    for (const n of [129, 256]) {
      expect(validateToolCall("ls_recall", { query: "q", expand: "k".repeat(n) }).ok, `${n}`).toBe(true);
      expect(validateToolCall("ls_recall", { query: "q", expandKeys: ["a.b", "k".repeat(n)] }).ok, `${n}`).toBe(true);
    }
    expect(validateToolCall("ls_recall", { query: "q", expand: "k".repeat(257) }).ok).toBe(false);
    expect(validateToolCall("ls_recall", { query: "q", expandKeys: ["k".repeat(257)] }).ok).toBe(false);
  });

  test("6. every delivered conflicting pair is named on the later note", () => {
    const e = makeEnv();
    const r = seed(e, ["a", "b", "c"]);
    link(e, r.a!, r.b!, "conflicts_with");
    link(e, r.a!, r.c!, "conflicts_with");
    link(e, r.b!, r.c!, "conflicts_with");
    const res = recall(e);
    const seen = order(res.context);
    expect([...seen].sort()).toEqual(["rule.a", "rule.b", "rule.c"]);
    const named = (i: number) => (field(headerOf(res.context, seen[i]!), "conflicts_with") ?? "").split(",").sort();
    expect(named(1)).toEqual([seen[0]!]);
    expect(named(2)).toEqual([seen[0]!, seen[1]!].sort());
  });

  test("7. an explicitly expanded unconfirmed note still says what it is a variant of", () => {
    const e = makeEnv();
    const r = seed(e, ["b", "c"]);
    unconfirm(e, r.c!);
    link(e, r.c!, r.b!, "supersedes");
    const res = recall(e, { expandKeys: ["rule.c"] });
    expect(order(res.context)).toContain("rule.b");
    expect(field(headerOf(res.context, "rule.c"), "variant_of")).toBe("rule.b");
  });

  type Expanded = { status: string; claimKey: string; revisionId: string | null };
  const expanded = (res: ReturnType<typeof recall>) => res.structuredContent.expandedAll as Expanded[];

  test("8. a reference copied from a header only ever expands that note", () => {
    const e = makeEnv();
    const comma = note(e, "rule.a,b", "Release checklist comma key.");
    const percent = note(e, "rule.a%2Cb", "Release checklist percent key, longer text.");
    unconfirm(e, percent);
    note(e, "rule.a", "Release checklist plain key.");
    const lines = headers(recall(e).context);
    for (const [rev, ref] of [[comma, `rev:${comma}`], [percent, "rule.a%2Cb"]] as const) {
      expect(field(lines.find((l) => l.includes(`rev=${rev}`))!, "claim")).toBe(ref);
      expect(expanded(recall(e, { expandKeys: [ref] })).map((x) => [x.status, x.revisionId])).toEqual([["delivered", rev]]);
    }
    for (const asked of ["rule.%61", "rev:missing"]) {
      expect(expanded(recall(e, { expandKeys: [asked] })).map((x) => x.status), asked).toEqual(["not_found"]);
    }
  });

  test("9. later explicit reads are served before an older note stands in", () => {
    const long = "n".repeat(240);
    const e = makeEnv();
    const r = seed(e, ["a", "b", long]);
    link(e, r[long]!, r.a!, "merged_from");
    const res = recall(e, { budgetBytes: 1000, expandKeys: [`rule.${long}`, "rule.b"] });
    expect(order(res.context)).toContain("rule.b");
    expect(expanded(res)[1]!.status).toBe("delivered");
    expect(order(recall(e, { budgetBytes: 900, expandKeys: [`rule.${long}`] }).context)).toEqual(["rule.a"]);
  });

  test("10. every header reference is accepted by the MCP argument check", () => {
    const e = makeEnv();
    const rev = note(e, `rule.${",".repeat(90)}`, "Release checklist many separators.");
    seed(e, ["b"]);
    const refs = headers(recall(e).context).map((l) => field(l, "claim")!);
    expect(refs).toContain(`rev:${rev}`);
    expect(validateToolCall("ls_recall", { query: "q", expandKeys: refs }).ok).toBe(true);
    for (const ref of refs) expect(validateToolCall("ls_recall", { query: "q", expand: ref }).ok, ref).toBe(true);
  });
});
