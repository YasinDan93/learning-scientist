import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function world() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "ls080d-")));
  dirs.push(base);
  const ws = join(base, "ws");
  const home = join(base, "home");
  mkdirSync(ws);
  mkdirSync(home);
  const lsHome = join(home, ".learning-scientist");
  const env = { HOME: home, PATH: "/usr/bin:/bin", LEARNING_SCIENTIST_HOME: lsHome };
  const forbiddenRoots = [join(base, "forbidden")];
  const prompts: string[] = [];
  const run = (argv: string[]) =>
    runLearningScientistCli({ argv, env, forbiddenRoots, confirm: (p: string) => (prompts.push(p), "yes") });
  const who = ["--workspace", ws, "--principal", "owner"];
  expect(run(["remember", ...who, "--key", "seed.x", "--summary", "Seed.", "--tags", "meta", "--apply"]).exitCode).toBe(0);
  expect(run(["install", "--host", "mcp", ...who, "--bin", process.execPath, "--apply"]).exitCode).toBe(0);
  const server = createLearningMcpServer({ configPath: join(lsHome, "config", "mcp.json"), workspace: ws, env, forbiddenRoots });
  const send = (method: string, params: unknown) => JSON.parse(server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }))!);
  send("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
  const tool = (name: string, args: unknown) => send("tools/call", { name, arguments: args }).result.structuredContent;
  return { run, who, tool, prompts };
}

const DETAIL = "Put it in src/commands/quarantineZone.ts. Args: zones, zoneId, actorId, at.";

describe("0.8.0 confirmed proposals keep their detail", () => {
  test("shown before confirming, then returned by expand and inspect", () => {
    const w = world();
    const p = w.tool("ls_propose", { claimKey: "rule.q", summary: "Status word is quarantined.", detail: DETAIL, tags: ["zones"] });
    const dry = w.run(["proposals", "confirm", ...w.who, "--id", p.revisionId]);
    expect(dry.stdout).toContain("quarantineZone.ts");
    const done = w.run(["proposals", "confirm", ...w.who, "--id", p.revisionId, "--summary", "Use status quarantined.", "--apply"]);
    expect(done.exitCode).toBe(0);
    expect(w.prompts.at(-1)).toContain(DETAIL);
    const expanded = w.tool("ls_recall", { expandKeys: ["rule.q"] });
    expect(expanded.context).toContain("Use status quarantined.");
    expect(expanded.context).toContain(DETAIL);
    const summaryOnly = w.tool("ls_recall", { query: "quarantined status", tags: ["zones"] });
    expect(summaryOnly.context).not.toContain(DETAIL);
  });

  test("a proposal without detail behaves as before", () => {
    const w = world();
    const p = w.tool("ls_propose", { claimKey: "rule.n", summary: "No extra text.", tags: ["zones"] });
    expect(w.run(["proposals", "confirm", ...w.who, "--id", p.revisionId, "--apply"]).exitCode).toBe(0);
    expect(w.prompts.at(-1)).not.toContain("detail");
    const expanded = w.tool("ls_recall", { expandKeys: ["rule.n"] });
    expect(expanded.context.split("No extra text.").length).toBe(2);
  });
});
