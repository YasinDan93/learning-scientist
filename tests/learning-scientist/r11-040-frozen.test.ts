// 0.4.0 frozen acceptance tests (design group, 0 model calls). Spec: docs/learning-scientist/product/r11-040-spec.md.
// Implementers must not edit this file.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { LEARNING_SCIENTIST_VERSION } from "../../src/learning-scientist/cli/main.ts";
import { runClaudeHookEntry } from "../../src/learning-scientist/host/claude-code/hook-entry.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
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
  const tail = /, \.\.\. \(\+(\d+) more\)$/.exec(body);
  if (tail) {
    extra = Number(tail[1]);
    body = body.slice(0, tail.index);
  }
  return { delivered, listed: body.split(", "), extra };
}
const compactHeader = (line: string): string => {
  if (!line.startsWith("[status=")) return line;
  const parts = line.slice(1, -1).split(" | ");
  const get = (name: string) => parts.find((p) => p.startsWith(`${name}=`));
  const rest = parts.filter((p) => !DROP.has(p) && !/^(claim|rev|date)=/.test(p));
  if (get("proof") === undefined) rest.push("proof=unrecorded");
  return `[${[get("claim")!.slice("claim=".length), get("rev"), get("date"), ...rest].filter(Boolean).join(" | ")}]`;
};
function claudeHook(e: Env): string {
  const cfg = join(e.base, "cc.json");
  writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, workspace: e.ws, authenticatedPrincipal: "owner", claudeCodeVersion: "2.1.340", tagTable: true, textPrefetch: true }));
  const out = runClaudeHookEntry({
    argv: ["--config", cfg],
    stdinText: JSON.stringify({ session_id: "s-040", prompt_id: "p1", cwd: e.ws, hook_event_name: "UserPromptSubmit", prompt: PROMPT }),
    forbiddenRoots: [e.fakeTmp],
    env: { LEARNING_SCIENTIST_HOME: e.root },
  });
  return JSON.parse(out.stdout).hookSpecificOutput.additionalContext as string;
}

describe("0.4.0 compact ls_recall", () => {
  test("1. at most 7168 bytes, defaults line first, no default fields repeated, date and rev kept", () => {
    const e = makeEnv();
    seed(e, 60);
    const r = recall(e);
    expect(r.isError).toBe(false);
    expect(bytes(whole(r))).toBeLessThanOrEqual(7168);
    const lines = context(r).split("\n");
    expect(lines[0]).toBe(DEFAULTS);
    const heads = noteHeaders(context(r));
    expect(heads.length).toBeGreaterThan(10);
    for (const h of heads) expect(h).toMatch(/^\[rule\.n\d{3} \| rev=[^ |\]]+ \| date=\d{4}-\d{2}-\d{2}\]$/);
  });

  test("2. the byte limit also holds for multi-byte text", () => {
    const e = makeEnv();
    seed(e, 40, (n) => `发布清单第${n}项：先核对镜像哈希、数据库迁移版本与回滚脚本，确认灰度指标稳定后再推进全量流量。 release checklist`);
    expect(bytes(whole(recall(e)))).toBeLessThanOrEqual(7168);
  });

  test("3. every matched note is delivered, listed or counted; a listed key expands to detail", () => {
    const e = makeEnv();
    const keys = seed(e, 60);
    const a = accounting(context(recall(e)));
    expect(a.listed.length).toBeGreaterThan(0);
    expect(a.delivered.length + a.listed.length + a.extra).toBe(60);
    const seen = [...a.delivered, ...a.listed];
    expect(new Set(seen).size).toBe(seen.length);
    for (const k of seen) expect(keys).toContain(k);
    const expanded = recall(e, { expandKeys: [a.listed[0]!] });
    expect(headerOf(context(expanded), a.listed[0]!)).toContain("level=detail");
  });

  test("4. rev works with ls_inspect", () => {
    const e = makeEnv();
    seed(e, 3);
    const rev = /rev=([^ |\]]+)/.exec(noteHeaders(context(recall(e)))[0]!)![1]!;
    const r = call(e, "ls_inspect", { revisionId: rev });
    expect(r.isError).toBe(false);
  });

  test("5. an unconfirmed note is still marked", () => {
    const e = makeEnv();
    seed(e, 3);
    sql(e, (db) => db.query("UPDATE note_revisions SET trust_tier = 'proposal', validity = 'proposed' WHERE claim_key = 'rule.n001'").run());
    const h = headerOf(context(recall(e)), "rule.n001");
    expect(h).toContain("validity=proposed");
  });

  test("6. a record without a proof field is not presented as user decided", () => {
    const e = makeEnv();
    seed(e, 3);
    sql(e, (db) => db.query("UPDATE note_revisions SET strategy = NULL WHERE claim_key = 'rule.n001'").run());
    const hookHeader = claudeHook(e).split("\n").find((l) => l.startsWith("[status=") && l.includes("claim=rule.n001"))!;
    expect(hookHeader).not.toContain("proof=");
    expect(headerOf(context(recall(e)), "rule.n001")).toContain("proof=unrecorded");
    expect(headerOf(context(recall(e)), "rule.n000")).not.toContain("proof=");
  });

  test("7. when everything fits, the result is the hook text with compact headers plus the defaults line", () => {
    const e = makeEnv();
    seed(e, 3);
    const hook = claudeHook(e);
    const notes = hook.split("\n\n").find((block) => block.startsWith("[status="))!;
    const expected = [DEFAULTS, ...notes.split("\n").map(compactHeader)].join("\n");
    expect(context(recall(e))).toBe(expected);
    expect(hook).toContain("[status=current");
  });

  test("8. rules text and versions", () => {
    const rules = readFileSync([join(REPO, "docs/learning-scientist/oss/templates/mcp/rules.md"), join(REPO, "templates/mcp/rules.md")].find(existsSync)!, "utf8").replaceAll("\r\n", "\n");
    expect(rules).toContain("Pending or temporary items of this conversation");
    expect(rules).toContain("never in `ls_propose`");
    const spec = join(REPO, "docs/learning-scientist/product/r11-040-text/rules.md");
    if (existsSync(spec)) expect(rules).toBe(readFileSync(spec, "utf8").replaceAll("\r\n", "\n"));
    expect(SERVER_VERSION).toBe("0.10.0");
    expect(LEARNING_SCIENTIST_VERSION).toBe("0.10.0");
  });

  test("9. an existing draft release also gets the tagged release notes", () => {
    const wf = readFileSync([join(REPO, "docs/learning-scientist/oss/root/.github/workflows/release.yml"), join(REPO, ".github/workflows/release.yml")].find(existsSync)!, "utf8").replaceAll("\r\n", "\n");
    const branch = wf.slice(wf.indexOf('if [ "$IS_DRAFT" = "true" ]'), wf.indexOf('elif [ "$IS_DRAFT" = "absent" ]'));
    expect(branch).toContain("gh release upload");
    expect(branch).toContain("gh release edit");
    expect(branch).toContain('"${NOTES_FLAG[@]}"');
  });
});
