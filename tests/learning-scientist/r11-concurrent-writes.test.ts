// Cross-platform concurrent and interrupted write resilience tests (r11 O1.15 R-4).
// Offline, zero external model calls, uses temporary directories only.
// Runs on Linux, macOS, and Windows without platform skips.

import { afterEach, describe, expect, test } from "bun:test";
import { spawn } from "node:child_process";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { removeDirWithRetry } from "./helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const LS_DIR = join(REPO_ROOT, "src/learning-scientist");
const NOW = Date.UTC(2026, 11, 28, 8);

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    removeDirWithRetry(tempDirs.pop()!);
  }
});

function makeWorkspace(tag: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `ls-conc-${tag}-`)));
  tempDirs.push(root);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const ft = join(root, "ft");
  const ls = join(root, "lsh");
  const bin = join(root, process.platform === "win32" ? "ls-bin.exe" : "ls-bin");
  for (const d of [home, ws, ft]) mkdirSync(d, { recursive: true });
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  if (process.platform !== "win32") chmodSync(bin, 0o755);

  const env = { HOME: home, USERPROFILE: home, LEARNING_SCIENTIST_HOME: ls };
  const run = (argv: string[]) =>
    runLearningScientistCli({ argv, env, forbiddenRoots: [ft], now: () => NOW, confirm: () => "yes" });
  const inst = run(["install", "--host", "mcp", "--workspace", ws, "--principal", "owner", "--bin", bin, "--apply"]);
  expect(inst.exitCode).toBe(0);
  const configPath = JSON.parse(inst.stdout).mcpConfigPath as string;

  const remember = (key: string) =>
    run([
      "remember",
      "--workspace",
      ws,
      "--principal",
      "owner",
      "--key",
      key,
      "--summary",
      `Rule ${key}.`,
      "--tags",
      "release,checks",
      "--apply",
    ]);
  expect(remember("seed.rule").exitCode).toBe(0);

  const inStore = <T>(fn: () => T): T => withLearningStorage({ root: ls, forbiddenRoots: [ft] }, fn);
  const caps = () => createTrustedHostCapabilities({ workspace: ws, authenticatedPrincipal: "owner", now: () => NOW });
  const decide = (tagName: string, beforeSettleCommitHook?: () => void) =>
    inStore(() =>
      caps().userTurn.recordUserDecision({
        eventId: `ev-${tagName}`,
        claimKey: `rule.${tagName}`,
        summary: `Decision ${tagName}.`,
        conditions: "Always.",
        beforeSettleCommitHook,
      }),
    );
  const abandon = (tagName: string) => {
    expect(() =>
      decide(tagName, () => {
        throw new Error("abandoned_write");
      }),
    ).toThrow("abandoned_write");
  };
  const mcpCall = () => {
    const server = createLearningMcpServer({
      configPath,
      workspace: ws,
      env,
      forbiddenRoots: [ft],
      now: () => NOW,
    });
    let id = 0;
    const rpc = (method: string, params: unknown) =>
      JSON.parse(server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }))!);
    rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "test", version: "1" } });
    return (name: string, args: Record<string, unknown>) =>
      rpc("tools/call", { name, arguments: args }).result.structuredContent as Record<string, unknown>;
  };

  return { root, ws, ls, ft, env, configPath, run, remember, inStore, decide, abandon, mcpCall };
}

describe("r11 concurrent and interrupted writes", () => {
  test("abandoned write does not block later owner writes, and retrying the abandoned event succeeds once", () => {
    const e = makeWorkspace("abandoned");
    e.abandon("interrupted");

    expect(e.remember("after.one").exitCode).toBe(0);
    expect(e.remember("after.two").exitCode).toBe(0);

    const retried = e.decide("interrupted");
    expect(retried.accepted).toBe(true);
    const replay = e.decide("interrupted");
    expect([replay.accepted, replay.reason]).toEqual([true, "already_committed"]);
  });

  test("overlapping nested writes both succeed without leaving the notebook stuck", () => {
    const e = makeWorkspace("nested");
    let innerAccepted = false;
    const outer = e.decide("outer", () => {
      const inner = e.decide("inner");
      innerAccepted = inner.accepted;
    });
    expect([outer.accepted, innerAccepted]).toEqual([true, true]);
    expect(e.remember("post.nested").exitCode).toBe(0);
  });

  test("agent proposals are accepted and confirmable after abandoned writes", () => {
    const e = makeWorkspace("proposal");
    e.abandon("lost-1");
    e.abandon("lost-2");

    const call = e.mcpCall();
    const p1 = call("ls_propose", { claimKey: "prop.one", summary: "First proposal." });
    const p2 = call("ls_propose", { claimKey: "prop.two", summary: "Second proposal." });
    expect([p1.status, p2.status]).toEqual(["proposed", "proposed"]);

    expect(
      e.run(["proposals", "confirm", "--workspace", e.ws, "--principal", "owner", "--id", String(p1.revisionId), "--apply"])
        .exitCode,
    ).toBe(0);
    expect(
      e.run([
        "proposals",
        "reject",
        "--workspace",
        e.ws,
        "--principal",
        "owner",
        "--id",
        String(p2.revisionId),
        "--reason",
        "not needed",
        "--apply",
      ]).exitCode,
    ).toBe(0);
  });

  test("multiple concurrent processes proposing to the same notebook all succeed", async () => {
    const e = makeWorkspace("multiproc");
    const workerScript = join(e.root, "propose-worker.mjs");
    writeFileSync(
      workerScript,
      `const serverM = await import(${JSON.stringify(pathToFileURL(join(LS_DIR, "mcp/server.ts")).href)});\n` +
        `const [who] = process.argv.slice(2);\n` +
        `const server = serverM.createLearningMcpServer({ configPath: ${JSON.stringify(e.configPath)}, workspace: ${JSON.stringify(e.ws)}, env: ${JSON.stringify(e.env)}, forbiddenRoots: [${JSON.stringify(e.ft)}], now: () => ${NOW} });\n` +
        `let id = 0;\n` +
        `const rpc = (m, p) => JSON.parse(server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ++id, method: m, params: p })));\n` +
        `rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "w", version: "1" } });\n` +
        `const errors = [];\n` +
        `for (let i = 0; i < 12; i += 1) {\n` +
        `  const r = rpc("tools/call", { name: "ls_propose", arguments: { claimKey: who + ".k" + i, summary: "Proposal " + i } }).result.structuredContent;\n` +
        `  if (r.status !== "proposed") errors.push(String(r.status) + ":" + String(r.reason ?? ""));\n` +
        `}\n` +
        `process.stdout.write(JSON.stringify(errors));\n`,
    );

    const outcomes = await Promise.all(
      ["p1", "p2", "p3"].map(
        (who) =>
          new Promise<string>((done) => {
            const child = spawn(process.execPath, [workerScript, who], { stdio: ["ignore", "pipe", "pipe"] });
            let stdout = "";
            let stderr = "";
            child.stdout.on("data", (chunk) => (stdout += String(chunk)));
            child.stderr.on("data", (chunk) => (stderr += String(chunk)));
            child.on("close", (code) => done(code === 0 ? stdout : `exit ${String(code)} ${stderr.slice(0, 300)}`));
          }),
      ),
    );
    expect(outcomes).toEqual(["[]", "[]", "[]"]);
    expect(e.remember("after.multiproc").exitCode).toBe(0);
  }, 60_000);
});
