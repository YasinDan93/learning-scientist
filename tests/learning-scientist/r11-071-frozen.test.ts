// 0.7.1 frozen acceptance tests (design group, 0 model calls). Spec: docs/learning-scientist/product/r11-071-spec.md
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { readUiSettings, writeUiSettings } from "../../src/learning-scientist/ui/settings.ts";

const dirs: string[] = [];
afterAll(() => dirs.forEach((d) => rmSync(d, { recursive: true, force: true })));

function world(noteLanguages?: string[]) {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r071-")));
  dirs.push(base);
  const home = join(base, "home"), ws = join(base, "alpha"), fake = join(base, "sandbox-tmp");
  for (const d of [home, ws, fake]) mkdirSync(d, { recursive: true });
  const lsHome = join(home, ".learning-scientist");
  const env: Record<string, string> = { HOME: home, PATH: "/usr/bin:/bin", LEARNING_SCIENTIST_HOME: lsHome };
  const raw = (argv: string[]) => runLearningScientistCli({ argv, env, forbiddenRoots: [fake], confirm: () => "yes" } as Parameters<typeof runLearningScientistCli>[0]);
  const cli = (argv: string[]) => { const r = raw(argv); expect(r.exitCode).toBe(0); return r; };
  const who = ["--workspace", ws, "--principal", "owner"];
  cli(["remember", ...who, "--key", "rule.first", "--summary", "Check the page count before release.", "--tags", "release", "--apply"]);
  cli(["install", "--host", "mcp", ...who, "--bin", process.execPath, "--apply"]);
  if (noteLanguages) writeUiSettings(lsHome, { noteLanguages } as never);
  const mcp = () => createLearningMcpServer({ configPath: join(lsHome, "config", "mcp.json"), workspace: ws, forbiddenRoots: [fake], env });
  const rpc = (method: string, params: unknown = {}) => { const res = JSON.parse(mcp().handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))!); return res.result ?? { isError: true, error: res.error }; };
  const propose = (extra: Record<string, unknown>, claimKey = "rule.maybe") =>
    rpc("tools/call", { name: "ls_propose", arguments: { claimKey, summary: "Run smoke tests twice.", tags: ["release"], ...extra } });
  const sidecar = (): string | null => {
    const walk = (d: string): string | null => {
      for (const f of readdirSync(d, { withFileTypes: true })) {
        const p = join(d, f.name);
        if (f.isDirectory()) { const hit = walk(p); if (hit) return hit; }
        else if (f.name === "display-translations.json") return p;
      }
      return null;
    };
    return walk(lsHome);
  };
  const table = () => JSON.parse(readFileSync(sidecar()!, "utf8")).translations as Record<string, Record<string, { summary?: string }>>;
  const summaries = (lang: string) => Object.values(table()[lang] ?? {}).map((e) => e.summary);
  const proposals = () => JSON.parse(cli(["proposals", "list", "--workspace", ws]).stdout).proposals as any[];
  const recall = () => cli(["recall", ...who, "--tags", "release"]).stdout;
  return { base, ws, lsHome, who, raw, cli, rpc, propose, sidecar, table, summaries, proposals, recall };
}

describe("0.7.1 setting", () => {
  test("1 default is empty and bad values are ignored", () => {
    const w = world();
    expect((readUiSettings(w.lsHome) as any).noteLanguages).toEqual([]);
    writeFileSync(join(w.lsHome, "ui-settings.json"), JSON.stringify({ schemaVersion: 1, noteLanguages: ["fr", "zh-CN"] }));
    expect((readUiSettings(w.lsHome) as any).noteLanguages).toEqual([]);
  });
  test("2 the default tool list mentions no translations; choosing a language adds them", () => {
    const off = world().rpc("tools/list");
    expect(JSON.stringify(off)).not.toContain("translation");
    const on = world(["zh-CN"]).rpc("tools/list");
    const tool = on.tools.find((t: any) => t.name === "ls_propose");
    expect(tool.inputSchema.properties.translations).toBeDefined();
    expect(tool.description).toContain("zh-CN");
    expect(on.tools.filter((t: any) => t.name !== "ls_propose")).toEqual(off.tools.filter((t: any) => t.name !== "ls_propose"));
  });
});

describe("0.7.1 writing", () => {
  test("3 a proposal keeps its translation through confirmation", () => {
    const w = world(["zh-CN"]);
    expect(w.propose({ translations: { "zh-CN": { summary: "冒烟测试跑两遍。" } } }).isError).not.toBe(true);
    const id = w.proposals()[0].id ?? w.proposals()[0].revisionId ?? w.proposals()[0].proposalId;
    w.cli(["proposals", "confirm", ...w.who, "--id", id, "--apply"]);
    expect(w.summaries("zh-CN")).toContain("冒烟测试跑两遍。");
    const notes = w.table()["zh-CN"]!;
    expect(Object.keys(notes).length).toBeGreaterThan(0);
  });
  test("4 rewriting the summary at confirmation drops the old translation", () => {
    const w = world(["zh-CN"]);
    w.propose({ translations: { "zh-CN": { summary: "旧译文。" } } });
    const id = w.proposals()[0].id ?? w.proposals()[0].revisionId ?? w.proposals()[0].proposalId;
    const before = Object.keys(w.table()["zh-CN"] ?? {});
    const out = JSON.parse(w.cli(["proposals", "confirm", ...w.who, "--id", id, "--summary", "Run smoke tests three times.", "--apply"]).stdout);
    const added = Object.keys(w.table()["zh-CN"] ?? {}).filter((k) => !before.includes(k));
    expect(added).toEqual([]);
    expect(out.translationWarning).toBeUndefined();
  });
  test("5 unchosen language or bad text rejects the whole proposal", () => {
    const w = world(["zh-CN"]);
    for (const translations of [{ "zh-TW": { summary: "冒煙測試。" } }, { "zh-CN": { summary: "坏\u0007字符" } }, { "zh-CN": { summary: "长".repeat(1001) } }, { "zh-CN": "text" }]) {
      expect(w.propose({ translations }).isError).toBe(true);
    }
    expect(w.proposals().length).toBe(0);
    expect(w.sidecar()).toBeNull();
    expect(w.propose({}).isError).not.toBe(true);
  });
  test("6 remember accepts translations; preview writes nothing", () => {
    const w = world();
    const args = ["remember", ...w.who, "--key", "rule.zh", "--summary", "Sign the artifact.", "--tags", "release", "--summary-zh-CN", "给产物签名。", "--summary-zh-TW", "為產物簽章。"];
    w.cli(args);
    expect(w.sidecar()).toBeNull();
    w.cli([...args, "--apply"]);
    expect(w.summaries("zh-CN")).toContain("给产物签名。");
    expect(w.summaries("zh-TW")).toContain("為產物簽章。");
  });
  test("7 a damaged sidecar is left alone and the note is still saved", () => {
    const w = world();
    const who = [...w.who, "--tags", "release", "--apply"];
    w.cli(["remember", ...who, "--key", "rule.a", "--summary", "Alpha.", "--summary-zh-CN", "甲。"]);
    const file = w.sidecar()!;
    writeFileSync(file, "{broken");
    const out = JSON.parse(w.cli(["remember", ...who, "--key", "rule.b", "--summary", "Beta note.", "--summary-zh-CN", "乙。"]).stdout);
    expect(out.translationWarning).toBeDefined();
    expect(readFileSync(file, "utf8")).toBe("{broken");
    expect(w.recall()).toContain("Beta note.");
  });
});

describe("0.7.1 reading", () => {
  test("8 recall never shows translations", () => {
    const w = world();
    w.cli(["remember", ...w.who, "--key", "rule.zh", "--summary", "Sign the artifact.", "--tags", "release", "--summary-zh-CN", "给产物签名。", "--apply"]);
    const out = w.recall();
    expect(out).toContain("Sign the artifact.");
    expect(out).not.toContain("给产物签名。");
    expect(existsSync(w.sidecar()!)).toBe(true);
  });
});

describe("0.7.1 review round 1: translation file safety", () => {
  const moduleUrl = new URL("../../src/learning-scientist/session/display-translations.ts", import.meta.url).href;
  const fileOf = (dir: string) => join(dir, "display-translations.json");
  const seed = (dir: string, count: number) => {
    const table: Record<string, { summary: string }> = {};
    for (let i = 0; i < count; i += 1) table[`rev-old-${i}`] = { summary: "a".repeat(900) };
    writeFileSync(fileOf(dir), JSON.stringify({ schema: 1, translations: { "zh-CN": table } }));
  };
  const scratch = () => mkdtempSync(join(tmpdir(), "ls071-r1-"));

  test("concurrent writers keep every entry they reported saved", async () => {
    const dir = scratch();
    seed(dir, 2500);
    const worker = join(dir, "w.mjs");
    writeFileSync(
      worker,
      `const m = await import(${JSON.stringify(moduleUrl)});\n` +
        `const [dir, who] = process.argv.slice(2);\n` +
        `const saved = [];\n` +
        `for (let i = 0; i < 6; i += 1) { const id = "rev-" + who + "-" + i; if (m.saveDisplayTranslations(dir, id, { "zh-CN": { summary: id } }).ok) saved.push(id); }\n` +
        `process.stdout.write(JSON.stringify(saved));\n`,
    );
    const outputs = await Promise.all(
      ["a", "b", "c"].map(async (who) => {
        const child = Bun.spawn([process.execPath, worker, dir, who], { stdout: "pipe", stderr: "inherit" });
        return JSON.parse(await new Response(child.stdout).text()) as string[];
      }),
    );
    const table = JSON.parse(readFileSync(fileOf(dir), "utf8")).translations["zh-CN"];
    const saved = outputs.flat();
    expect(saved.length).toBe(18);
    expect(saved.filter((id) => table[id] === undefined)).toEqual([]);
    expect(table["rev-old-0"]).toBeDefined();
    rmSync(dir, { recursive: true, force: true });
  }, 60_000);

  test("a lock held elsewhere yields a warning and leaves the file alone", async () => {
    const dir = scratch();
    seed(dir, 1);
    const before = readFileSync(fileOf(dir));
    const { Database } = await import("bun:sqlite");
    const holder = new Database(join(dir, "display-translations.lock.sqlite"), { create: true });
    holder.exec("BEGIN EXCLUSIVE;");
    const { saveDisplayTranslations } = await import(moduleUrl);
    expect(saveDisplayTranslations(dir, "rev-x", { "zh-CN": { summary: "x" } })).toEqual({ ok: false, warning: "display_translations_busy" });
    holder.exec("COMMIT;");
    holder.close();
    expect(readFileSync(fileOf(dir)).equals(before)).toBe(true);
    rmSync(dir, { recursive: true, force: true });
  }, 30_000);

  test("invalid UTF-8 or wrong field types are damage: file left byte for byte", async () => {
    const { saveDisplayTranslations } = await import(moduleUrl);
    const bad = [
      Buffer.concat([Buffer.from('{"schema":1,"translations":{"zh-CN":{"r":{"summary":"'), Buffer.from([0xff]), Buffer.from('"}}}}')]),
      Buffer.from('{"schema":1,"translations":{"zh-CN":{"r":{"summary":12}}}}'),
    ];
    for (const bytes of bad) {
      const dir = scratch();
      writeFileSync(fileOf(dir), bytes);
      expect(saveDisplayTranslations(dir, "rev-x", { "zh-CN": { summary: "x" } })).toEqual({ ok: false, warning: "display_translations_corrupted" });
      expect(readFileSync(fileOf(dir)).equals(bytes)).toBe(true);
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
