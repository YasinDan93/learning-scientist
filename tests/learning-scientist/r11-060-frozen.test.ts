// 0.6.0 frozen acceptance tests (design group, 0 model calls). Spec: docs/learning-scientist/product/r11-060-spec.md
import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LEARNING_SCIENTIST_VERSION, runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { createLearningMcpServer, SERVER_VERSION } from "../../src/learning-scientist/mcp/server.ts";
import { externalWorkspaceDir } from "../../src/learning-scientist/session/storage-locator.ts";
import { startUiServer } from "../../src/learning-scientist/ui/server.ts";

const dirs: string[] = [];
const closers: (() => Promise<unknown> | unknown)[] = [];
afterAll(async () => {
  for (const c of closers) await c();
  dirs.forEach((d) => rmSync(d, { recursive: true, force: true }));
});

async function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r060-")));
  dirs.push(base);
  const home = join(base, "home"), ws = join(base, "alpha"), ws2 = join(base, "beta"), fake = join(base, "sandbox-tmp");
  for (const d of [home, ws, ws2, fake]) mkdirSync(d, { recursive: true });
  const lsHome = join(home, ".learning-scientist");
  const env: Record<string, string> = { HOME: home, PATH: "/usr/bin:/bin", LEARNING_SCIENTIST_HOME: lsHome };
  const cli = (argv: string[]) => {
    const r = runLearningScientistCli({ argv, env, forbiddenRoots: [fake], confirm: () => "yes" } as Parameters<typeof runLearningScientistCli>[0]);
    expect(r.exitCode).toBe(0);
    return r;
  };
  const bin = process.execPath; // any real executable, on every platform
  const remember = (w: string, key: string, summary: string, tags: string) =>
    cli(["remember", "--workspace", w, "--principal", "owner", "--key", key, "--summary", summary, "--tags", tags, "--apply"]);
  for (const w of [ws, ws2]) {
    remember(w, "rule.first", w === ws ? "Check the page count before release." : "Beta only note.", "release");
    cli(["install", "--host", "mcp", "--workspace", w, "--principal", "owner", "--bin", bin, "--apply"]);
  }
  remember(ws, "rule.xss", "<script>alert(1)</script> stays text.", "html");
  cli(["recall", "--workspace", ws, "--principal", "owner", "--tags", "release"]);
  const server = createLearningMcpServer({ configPath: join(lsHome, "config", "mcp.json"), workspace: ws, forbiddenRoots: [fake], env });
  const res = JSON.parse(server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ls_propose", arguments: { claimKey: "rule.maybe", summary: "Maybe run smoke tests twice.", tags: ["release"] } } }))!);
  expect(res.result.isError).not.toBe(true);
  return { base, home, ws, ws2, fake, lsHome, env, cli, remember };
}
type World = Awaited<ReturnType<typeof world>>;

async function start(w: World, env = w.env, extra: Record<string, unknown> = {}) {
  const ui = await startUiServer({ env, cwd: w.ws, port: 0, forbiddenRoots: [w.fake], program: ["learning-scientist"], ...extra });
  closers.push(() => ui.close());
  const send = (path: string, opts: { method?: string; token?: string | null; host?: string; body?: unknown } = {}) =>
    new Promise<{ status: number; headers: Record<string, any>; text: string; json: any }>((resolve, reject) => {
      const headers: Record<string, string> = {};
      const token = opts.token === undefined ? ui.token : opts.token;
      if (token !== null) headers["x-ls-token"] = token;
      if (opts.host) headers.host = opts.host;
      if (opts.body !== undefined) headers["content-type"] = "application/json";
      const req = request({ host: "127.0.0.1", port: ui.port, path, method: opts.method ?? "GET", headers }, (res) => {
        let text = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (text += c));
        res.on("end", () => {
          let json: any = null;
          try { json = JSON.parse(text); } catch {}
          resolve({ status: res.statusCode!, headers: res.headers, text, json });
        });
      });
      req.on("error", reject);
      req.end(opts.body === undefined ? undefined : typeof opts.body === "string" ? opts.body : JSON.stringify(opts.body));
    });
  const get = async (path: string) => {
    const r = await send(path);
    expect(r.status).toBe(200);
    return r.json;
  };
  const projects = (await get("/api/projects")).projects as any[];
  const id = (path: string) => projects.find((p) => p.path === path)!.id as string;
  return { ui, send, get, id, projects };
}

function snapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (d: string) => {
    for (const f of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, f.name);
      if (f.isDirectory()) walk(p);
      else if (!p.endsWith("-shm") && !p.endsWith("-wal") && !p.endsWith("ui-settings.json")) out[p] = readFileSync(p).toString("base64");
    }
  };
  walk(root);
  return out;
}

describe("0.6.0 local page", () => {
  let w: World;
  let s: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    w = await world();
    s = await start(w);
  }, 180_000);

  test("1. version", () => {
    expect(LEARNING_SCIENTIST_VERSION).toBe("0.10.0");
    expect(SERVER_VERSION).toBe("0.10.0");
  });

  test("2. only this machine with the token; one write method", async () => {
    expect(s.ui.url).toBe(`http://127.0.0.1:${s.ui.port}/?t=${s.ui.token}`);
    expect(s.ui.token.length).toBeGreaterThanOrEqual(24);
    expect((await s.send("/api/projects", { token: null })).status).toBe(401);
    expect((await s.send("/api/projects", { token: "x".repeat(s.ui.token.length) })).status).toBe(401);
    expect((await s.send("/", { token: null })).status).toBe(401);
    expect((await s.send("/api/projects", { host: "evil.example" })).status).toBe(403);
    for (const method of ["POST", "DELETE", "PATCH"]) expect((await s.send("/api/projects", { method })).status).toBe(405);
    expect((await s.send("/api/projects/proj-nope/notes")).status).toBe(404);
  });

  test("3. the page is self-contained and never injects note text as markup", async () => {
    const r = await s.send(`/?t=${s.ui.token}`, { token: null });
    expect(r.status).toBe(200);
    expect(String(r.headers["content-type"])).toContain("text/html");
    expect(String(r.headers["content-security-policy"])).toContain("default-src 'none'");
    expect(r.headers["cache-control"]).toBe("no-store");
    expect(r.text).not.toContain("innerHTML");
    expect(r.text).not.toContain("https://");
    expect(r.text).not.toContain("<script>alert(1)</script>");
    for (const word of ["简体中文", "繁體中文", "English"]) expect(r.text).toContain(word);
  });

  test("4. projects, current one first; a fresh start has no last project", async () => {
    expect(s.projects.map((p) => p.path).sort()).toEqual([w.ws, w.ws2].sort());
    expect(s.projects[0].path).toBe(w.ws);
    expect(s.projects.every((p) => p.status === "ok" && p.noteCount >= 1 && typeof p.name === "string")).toBe(true);
    const fresh = await start(w);
    expect((await fresh.get("/api/session")).lastProject).toBeNull();
    await fresh.get(`/api/projects/${fresh.id(w.ws2)}/notes`);
    expect((await fresh.get("/api/session")).lastProject).toBe(fresh.id(w.ws2));
  });

  test("5. notes, tags, detail and history stay inside their project", async () => {
    const base = `/api/projects/${s.id(w.ws)}`;
    const list = await s.get(`${base}/notes`);
    const keys = list.notes.map((n: any) => n.claimKey);
    expect(keys).toEqual(expect.arrayContaining(["rule.first", "rule.xss"]));
    expect(JSON.stringify(list)).not.toContain("Beta only note.");
    expect(list.tags).toEqual(expect.arrayContaining([expect.objectContaining({ tag: "release" }), expect.objectContaining({ tag: "html" })]));
    const note = await s.get(`${base}/notes/rule.first`);
    expect(note.summary).toBe("Check the page count before release.");
    expect(note.tags).toContain("release");
    expect(note.history.filter((h: any) => h.current)).toHaveLength(1);
    for (const k of ["links", "corrections", "sources"]) expect(Array.isArray(note[k])).toBe(true);
    expect((await s.send(`${base}/notes/rule.absent`)).status).toBe(404);
  });

  test("6. recall records, pending proposals, health and report", async () => {
    const base = `/api/projects/${s.id(w.ws)}`;
    const records = (await s.get(`${base}/records`)).records;
    expect(records.length).toBeGreaterThanOrEqual(1);
    expect(records[0].notes.map((n: any) => n.claimKey)).toContain("rule.first");
    const pending = await s.get(`${base}/pending`);
    expect(pending.proposals).toHaveLength(1);
    expect(pending.proposals[0].summary).toBe("Maybe run smoke tests twice.");
    if (process.platform === "win32") expect(pending.proposals[0].commands).toBeNull();
    else {
      expect(pending.proposals[0].commands.confirm).toContain("proposals confirm");
      expect(pending.proposals[0].commands.confirm).toContain(w.ws);
    }
    const health = await s.get(`${base}/health`);
    expect(health.selfcheck.ok).toBe(true);
    expect(health.selfcheck.noteCount).toBeGreaterThanOrEqual(2);
    expect(Array.isArray(health.hosts)).toBe(true);
    const report = await s.send(`${base}/report`);
    expect(report.status).toBe(200);
    expect(report.text).toContain("rule.first");
    expect(report.text).toContain(LEARNING_SCIENTIST_VERSION);
    expect(report.text).not.toContain("page count before release");
    expect(report.text).not.toContain("smoke tests twice");
  });

  test("7. looking changes nothing on disk", async () => {
    const before = snapshot(w.base);
    const base = `/api/projects/${s.id(w.ws)}`;
    for (const p of ["/api/projects", "/api/session", "/api/settings", `${base}/notes`, `${base}/notes/rule.first`, `${base}/records`, `${base}/pending`, `${base}/health`, `${base}/report`]) await s.get(p);
    await s.send(`/?t=${s.ui.token}`, { token: null });
    expect(snapshot(w.base)).toEqual(before);
  });

  test("8. settings are the only thing that can be written", async () => {
    const file = join(w.lsHome, "ui-settings.json");
    expect(existsSync(file)).toBe(false);
    expect(await s.get("/api/settings")).toEqual({ language: "system", theme: "system", homePage: "records", openLastProject: false, lastProject: null, recallBudgetBytes: null, tagTable: true, projects: {} });
    const before = snapshot(w.base);
    expect((await s.send("/api/settings", { method: "PUT", body: { language: "zh-TW", theme: "dark" } })).status).toBe(200);
    expect(await s.get("/api/settings")).toMatchObject({ language: "zh-TW", theme: "dark", homePage: "records" });
    const saved = readFileSync(file, "utf8");
    for (const body of [{ language: "fr" }, { theme: 1 }, { extra: true }, "not json", []]) expect((await s.send("/api/settings", { method: "PUT", body })).status).toBe(400);
    expect(readFileSync(file, "utf8")).toBe(saved);
    expect(snapshot(w.base)).toEqual(before);
    const agent = await start(w, { ...w.env, CLAUDECODE: "1" });
    expect((await agent.send("/api/settings", { method: "PUT", body: { theme: "light" } })).status).toBe(403);
    expect(readFileSync(file, "utf8")).toBe(saved);
    writeFileSync(file, "{broken");
    expect((await s.get("/api/settings")).language).toBe("system");
  });

  test("9. translations come from the side file, matched by revision", async () => {
    const base = `/api/projects/${s.id(w.ws)}`;
    const note = await s.get(`${base}/notes/rule.first`);
    const file = join(externalWorkspaceDir(w.lsHome, w.ws), "display-translations.json");
    writeFileSync(file, JSON.stringify({ schema: 1, translations: { "zh-CN": { [note.revisionId]: { summary: "发布前核对页数。" }, "rev-other": { summary: "不该出现" } } } }));
    const zh = await s.get(`${base}/notes/rule.first?lang=zh-CN`);
    expect(zh.translation).toEqual(expect.objectContaining({ summary: "发布前核对页数。" }));
    expect(zh.summary).toBe(note.summary);
    expect((await s.get(`${base}/notes/rule.first?lang=en`)).translation).toBeUndefined();
    expect((await s.get(`${base}/notes?lang=zh-CN`)).notes.find((n: any) => n.claimKey === "rule.xss").translation).toBeUndefined();
    writeFileSync(file, "{broken");
    expect((await s.get(`${base}/notes/rule.first?lang=zh-CN`)).translation).toBeUndefined();
    rmSync(file);
  });

  test("10. a revoked project shows no note content", async () => {
    const x = await world();
    x.cli(["revoke", "--workspace", x.ws2, "--principal", "owner", "--apply"]);
    const u = await start(x);
    const beta = u.projects.find((p) => p.path === x.ws2)!;
    expect(beta.status).toBe("revoked");
    for (const p of ["notes", "records", "pending", "report", "notes/rule.first"]) {
      expect((await u.send(`/api/projects/${beta.id}/${p}`)).text).not.toContain("Beta only note.");
    }
  }, 180_000);

  test("11. help lists the command", () => {
    const r = runLearningScientistCli({ argv: ["--help"], env: w.env });
    expect(r.stdout).toContain("ui [--port");
  });
});

describe("0.6.0 recall settings", () => {
  const long = (i: number) => `Release checklist item ${i}. ` + "Check the row count against the requested page size before the stored cursor is advanced. ".repeat(3).trim();
  let w: World, s: Awaited<ReturnType<typeof start>>;
  beforeAll(async () => {
    w = await world();
    for (let i = 0; i < 14; i += 1) w.remember(i < 7 ? w.ws : w.ws2, `rule.long${i}`, long(i), "release");
    s = await start(w);
  }, 180_000);
  const scrub = (t: string) => t.replace(/dlv-[a-z0-9-]+/g, "dlv").replace(/"contextBytes": \d+,?/g, "");
  const viaCli = (ws: string) => scrub(w.cli(["recall", "--workspace", ws, "--principal", "owner", "--tags", "release"]).stdout);
  const viaMcp = (ws: string) => {
    const server = createLearningMcpServer({ configPath: join(w.lsHome, "config", "mcp.json"), workspace: ws, forbiddenRoots: [w.fake], env: w.env });
    const res = JSON.parse(server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "ls_recall", arguments: { query: "release checklist", tags: ["release"] } } }))!);
    return scrub(res.result.content.map((c: any) => c.text).join("\n"));
  };
  const put = (body: unknown) => s.send("/api/settings", { method: "PUT", body });
  const reset = () => rmSync(join(w.lsHome, "ui-settings.json"), { force: true });

  test("12. defaults change nothing, a broken file changes nothing", async () => {
    reset();
    const [c, m] = [viaCli(w.ws), viaMcp(w.ws)];
    expect((await put({ recallBudgetBytes: null, tagTable: true })).status).toBe(200);
    expect([viaCli(w.ws), viaMcp(w.ws)]).toEqual([c, m]);
    for (const bad of ["{broken", JSON.stringify({ recallBudgetBytes: 10, tagTable: "no" })]) {
      writeFileSync(join(w.lsHome, "ui-settings.json"), bad);
      expect([viaCli(w.ws), viaMcp(w.ws)]).toEqual([c, m]);
    }
    reset();
  });

  test("13. a smaller budget caps every path; a project override wins", async () => {
    reset();
    const full = viaMcp(w.ws);
    expect(Buffer.byteLength(full)).toBeGreaterThan(2000);
    expect((await put({ recallBudgetBytes: 2000 })).status).toBe(200);
    expect(Buffer.byteLength(viaMcp(w.ws))).toBeLessThanOrEqual(2001);
    expect(JSON.parse(viaCli(w.ws).replace(/,(\s*})/g, "$1")).context.length).toBeLessThanOrEqual(2000);
    expect((await put({ projects: { [s.id(w.ws2)]: { recallBudgetBytes: 16000 } } })).status).toBe(200);
    expect(Buffer.byteLength(viaMcp(w.ws2))).toBeGreaterThan(2001);
    expect(Buffer.byteLength(viaMcp(w.ws))).toBeLessThanOrEqual(2001);
    expect((await put({ projects: { [s.id(w.ws2)]: { recallBudgetBytes: null } } })).status).toBe(200);
    expect(Buffer.byteLength(viaMcp(w.ws2))).toBeLessThanOrEqual(2001);
    reset();
  });

  test("14. the tag table can be turned off", async () => {
    reset();
    expect(viaCli(w.ws)).toContain('"tagTable"');
    expect((await put({ tagTable: false })).status).toBe(200);
    expect(viaCli(w.ws)).not.toContain('"tagTable"');
    expect(viaMcp(w.ws)).not.toContain('"tagTable"');
    reset();
  });

  test("15. invalid values are refused", async () => {
    reset();
    for (const body of [{ recallBudgetBytes: 1999 }, { recallBudgetBytes: 16001 }, { recallBudgetBytes: 3000.5 }, { tagTable: "no" }, { projects: { x: { theme: "dark" } } }]) expect((await put(body)).status).toBe(400);
    expect(existsSync(join(w.lsHome, "ui-settings.json"))).toBe(false);
  });
});

describe("0.6.0 health says only what it knows", () => {
  test("16. a shared server config is not a per-tool registration", async () => {
    const w = await world();
    const s = await start(w);
    const health = await s.get(`/api/projects/${s.id(w.ws)}/health`);
    expect(health.serverConfig).toBe(true);
    for (const host of health.hosts.filter((h: any) => h.host !== "opencode")) expect(host.mcp).toBeNull();
  }, 180_000);
});

const posix = process.platform !== "win32";
const shArgs = (command: string): string[] => {
  const r = spawnSync("sh", ["-c", command.replace(/^learning-scientist /, "printf '%s\\n' ")], { encoding: "utf8" });
  expect(r.status).toBe(0);
  return r.stdout.replace(/\n$/, "").split("\n");
};

describe("0.6.0 third batch: look and ease of use (spec section 10)", () => {
  let w: World, s: Awaited<ReturnType<typeof start>>, base: string;
  beforeAll(async () => {
    w = await world();
    w.cli(["remember", "--workspace", w.ws, "--principal", "owner", "--key", "rule.cond", "--summary", "Alpha thing.", "--conditions", "Only on Fridays after lunch.", "--tags", "misc", "--apply"]);
    s = await start(w);
    base = `/api/projects/${s.id(w.ws)}`;
  }, 180_000);

  test("17. search covers key, summary, conditions and tags, and says how many notes exist", async () => {
    const all = await s.get(`${base}/notes`);
    expect(all.total).toBe(all.notes.length);
    const byCond = await s.get(`${base}/notes?q=FRIDAYS`);
    expect(byCond.notes.map((n: any) => n.claimKey)).toEqual(["rule.cond"]);
    expect(byCond.total).toBe(all.total);
    expect(byCond.tags.map((t: any) => t.tag)).toEqual(["misc"]);
    expect((await s.get(`${base}/notes?q=xss`)).notes.map((n: any) => n.claimKey)).toEqual(["rule.xss"]);
    expect((await s.get(`${base}/notes?q=html`)).notes.map((n: any) => n.claimKey)).toEqual(["rule.xss"]);
    const none = await s.get(`${base}/notes?q=zzzz-no-such-text`);
    expect(none.notes).toEqual([]);
    expect(none.total).toBe(all.total);
    expect((await s.get(`${base}/notes?q=`)).notes).toHaveLength(all.notes.length);
  });

  test("18. each project says how many things wait for a decision", async () => {
    const list = (await s.get("/api/projects")).projects as any[];
    expect(list.find((p) => p.path === w.ws).pendingCount).toBe(1);
    expect(list.find((p) => p.path === w.ws2).pendingCount).toBe(0);
  });

  test.if(posix)("19. a typed reject reason comes back out of the command unchanged", async () => {
    const reason = `it's "bad" $(touch ${w.base}/pwned) \`id\` ; rm -rf x`;
    const withReason = (await s.get(`${base}/pending?reason=${encodeURIComponent(reason)}`)).proposals[0].commands.reject as string;
    const args = shArgs(withReason);
    expect(args.slice(0, 2)).toEqual(["proposals", "reject"]);
    expect(args[args.indexOf("--reason") + 1]).toBe(reason);
    expect(args[args.indexOf("--workspace") + 1]).toBe(w.ws);
    expect(args[args.length - 1]).toBe("--apply");
    expect(existsSync(join(w.base, "pwned"))).toBe(false);
    expect((await s.get(`${base}/pending`)).proposals[0].commands.reject).toContain("<reason>");
  });

  test("20. recall records say how many bytes were used and how many notes were left out", async () => {
    const r = (await s.get(`${base}/records`)).records[0];
    expect("usedBytes" in r && "omittedCount" in r).toBe(true);
    // The recall path records no byte usage, so the page must say unknown rather than estimate.
    expect(r.usedBytes).toBeNull();
    expect(["number", "object"]).toContain(typeof r.omittedCount);
  });

  test("21. health marks tools that are not installed and offers a fix only where something is installed and wrong", async () => {
    const health = await s.get(`${base}/health`);
    for (const h of health.hosts) {
      expect(typeof h.installed).toBe("boolean");
      expect(h.installed === false ? h.fix === null : h.fix === null || typeof h.fix === "string").toBe(true);
    }
    for (const name of ["claude-code", "codex", "agy"]) expect(health.hosts.find((h: any) => h.host === name).installed).toBe(false);
  });

  test.if(posix)("22. the command builder quotes every value and runs nothing", async () => {
    const before = snapshot(w.base);
    const nasty = { key: "rule.new", summary: `It's "fine" $(touch ${w.base}/pwned2)`, conditions: "a b;c", tags: "x,y" };
    const q = new URLSearchParams({ kind: "remember", ...nasty }).toString();
    const cmd = (await s.get(`${base}/command?${q}`)).command as string;
    const args = shArgs(cmd);
    expect(args[0]).toBe("remember");
    expect(args[args.indexOf("--workspace") + 1]).toBe(w.ws);
    expect(args[args.indexOf("--principal") + 1]).toBe("owner");
    expect(args[args.indexOf("--summary") + 1]).toBe(nasty.summary);
    expect(args[args.indexOf("--conditions") + 1]).toBe(nasty.conditions);
    expect(args[args.indexOf("--tags") + 1]).toBe(nasty.tags);
    expect(args[args.length - 1]).toBe("--apply");
    const fix = new URLSearchParams({ kind: "correct", id: "rev-1", field: "summary", text: "New 'text'", reason: "was wrong" });
    const cargs = shArgs((await s.get(`${base}/command?${fix}`)).command);
    expect(cargs.slice(0, 2)).toEqual(["review", "correct"]);
    expect(cargs[cargs.indexOf("--text") + 1]).toBe("New 'text'");
    expect(cargs[cargs.length - 1]).toBe("--apply");
    const rev = shArgs((await s.get(`${base}/command?kind=revoke`)).command);
    expect(rev[0]).toBe("revoke");
    expect(rev[rev.length - 1]).toBe("--apply");
    expect(existsSync(join(w.base, "pwned2"))).toBe(false);
    expect(snapshot(w.base)).toEqual(before);
    for (const bad of ["kind=remember&key=k", "kind=remember&summary=s", "kind=correct&id=1", "kind=nope"]) expect((await s.send(`${base}/command?${bad}`)).status).toBe(400);
    expect((await s.send(`/api/projects/proj-nope/command?kind=revoke`)).status).toBe(404);
  });

  test("23. the page keeps its state in the address, shows focus, and does not break commands mid-word", async () => {
    const page = (await s.send(`/?t=${s.ui.token}`, { token: null })).text;
    expect(page).toContain(":focus-visible");
    expect(page).toContain("hashchange");
    expect(page).toContain("location.hash");
    expect(page).not.toMatch(/pre\s*\{[^}]*break-all/);
    expect(page).not.toContain("innerHTML");
  });

  test("24. the new endpoint is as guarded as the rest", async () => {
    expect((await s.send(`${base}/command?kind=revoke`, { token: null })).status).toBe(401);
    expect((await s.send(`${base}/command?kind=revoke`, { host: "evil.example" })).status).toBe(403);
    for (const method of ["POST", "PUT", "DELETE"]) expect((await s.send(`${base}/command?kind=revoke`, { method })).status).toBe(405);
  });
});

describe("0.6.0 release review fixes (spec section 11)", () => {
  test("25. a settings file that could not be read back is never written", async () => {
    const w = await world();
    const s = await start(w);
    const file = join(w.lsHome, "ui-settings.json");
    const batch = (n: number) => ({ projects: Object.fromEntries(Array.from({ length: 150 }, (_, i) => [`proj-${String(n * 1000 + i).padStart(16, "0")}`, { recallBudgetBytes: 2000, tagTable: false }])) });
    let refused = false;
    for (let n = 1; n <= 12 && !refused; n += 1) {
      const before = existsSync(file) ? readFileSync(file, "utf8") : "";
      const r = await s.send("/api/settings", { method: "PUT", body: batch(n) });
      if (r.status === 200) {
        expect(Buffer.byteLength(readFileSync(file, "utf8"))).toBeLessThanOrEqual(65_536);
        continue;
      }
      expect(r.status).toBe(400);
      expect(readFileSync(file, "utf8")).toBe(before);
      refused = true;
    }
    expect(refused).toBe(true);
    const kept = await s.get("/api/settings");
    expect(kept.projects["proj-0000000000001000"]).toEqual({ recallBudgetBytes: 2000, tagTable: false });
  }, 180_000);

  test("26. on Windows the page gives the values, never a command to paste", async () => {
    const w = await world();
    const s = await start(w, w.env, { platform: "win32" });
    const base = `/api/projects/${s.id(w.ws)}`;
    expect((await s.get("/api/session")).copyableCommands).toBe(false);
    const pending = await s.get(`${base}/pending?reason=${encodeURIComponent("O'Brien & co")}`);
    const p = pending.proposals[0];
    expect(p.commands).toBeNull();
    expect(p.args.confirm.slice(0, 2)).toEqual(["proposals", "confirm"]);
    expect(p.args.reject).toContain("O'Brien & co");
    expect(p.args.reject).toContain(w.ws);
    const built = await s.get(`${base}/command?kind=remember&key=k&summary=${encodeURIComponent("O'Brien")}`);
    expect(built.command).toBeNull();
    expect(built.args[0]).toBe("remember");
    expect(built.args).toContain("O'Brien");
    expect((await s.send(`${base}/command?kind=remember&key=k`)).status).toBe(400);
    const health = await s.get(`${base}/health`);
    for (const h of health.hosts) expect(h.fix).toBeNull();
    for (const path of [`${base}/pending`, `${base}/health`, `${base}/command?kind=revoke`]) expect((await s.send(path)).text).not.toMatch(/learning-scientist (proposals|revoke|remember|review|doctor|install)/);
    const posixSide = await start(w);
    expect((await posixSide.get("/api/session")).copyableCommands).toBe(process.platform !== "win32");
  }, 180_000);
});

describe("0.6.1 generated commands run as pasted", () => {
  test("27. a configured program path is quoted and used everywhere", async () => {
    const w = await world();
    const s = await start(w, w.env, { program: ["/opt/my tools/learning-scientist"] });
    const base = `/api/projects/${s.id(w.ws)}`;
    expect((await s.get("/api/session")).program).toEqual(["/opt/my tools/learning-scientist"]);
    const c = (await s.get(`${base}/pending`)).proposals[0].commands;
    if (process.platform === "win32") return;
    for (const command of [c.confirm, c.reject, (await s.get(`${base}/command?kind=revoke`)).command]) expect(command.startsWith("'/opt/my tools/learning-scientist' ")).toBe(true);
  }, 180_000);

  test.if(process.platform !== "win32")("28. by default the command starts with a program that really runs", async () => {
    const w = await world();
    const s = await start(w, w.env, { program: undefined });
    const confirm = (await s.get(`/api/projects/${s.id(w.ws)}/pending`)).proposals[0].commands.confirm as string;
    const program = confirm.slice(0, confirm.indexOf(" proposals confirm "));
    expect(program).not.toBe("learning-scientist");
    const r = spawnSync("sh", ["-c", `${program} --version`], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: w.home } });
    expect(r.status).toBe(0);
    expect(r.stdout).toContain(LEARNING_SCIENTIST_VERSION);
  }, 180_000);
});
