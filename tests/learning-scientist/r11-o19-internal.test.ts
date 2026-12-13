// r11 O1.9 internal boundary tests (Handoff §3.6).
// Offline, zero model calls, zero network access, never runs real hosts, never touches real home dirs.
// Self-contained so all tests pass both in the main repo and in the exported OSS package.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { NO_AUTHORIZED_NOTEBOOK_HINT } from "../../src/learning-scientist/mcp/tools.ts";
import { externalWorkspaceDir } from "../../src/learning-scientist/session/storage-locator.ts";
import { removeDirWithRetry } from "./helpers.ts";

const NOW_MS = Date.UTC(2026, 11, 22, 8, 0, 0);

const createdDirs: string[] = [];
afterEach(() => {
  while (createdDirs.length > 0) {
    removeDirWithRetry(createdDirs.pop()!);
  }
});

interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly ws: string;
  readonly ft: string;
  readonly ls: string;
  readonly bin: string;
  readonly env: Record<string, string>;
  readonly configPath: string;
  runCli(argv: readonly string[]): ReturnType<typeof runLearningScientistCli>;
  openClient(configOverride?: string): (name: string, args: Record<string, unknown>) => {
    readonly content: readonly { readonly type: string; readonly text: string }[];
    readonly structuredContent: Record<string, unknown>;
    readonly isError: boolean;
  };
}

function makeSandbox(tag: string): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `o19-int-${tag}-`)));
  createdDirs.push(root);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const ft = join(root, "ft");
  const ls = join(root, "ls-home");
  for (const d of [home, ws, ft]) {
    mkdirSync(d, { recursive: true });
  }
  const bin = join(root, "learning-scientist");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  const env = { HOME: home, LEARNING_SCIENTIST_HOME: ls };
  const runCli = (argv: readonly string[]) =>
    runLearningScientistCli({
      argv,
      env,
      forbiddenRoots: [ft],
      now: () => NOW_MS,
      confirm: () => "yes",
    });
  const inst = runCli(["install", "--host", "mcp", "--workspace", ws, "--principal", "owner", "--bin", bin, "--apply"]);
  expect(inst.exitCode).toBe(0);
  const configPath = (JSON.parse(inst.stdout) as { mcpConfigPath: string }).mcpConfigPath;

  const openClient = (configOverride?: string) => {
    const srv = createLearningMcpServer({
      configPath: configOverride ?? configPath,
      workspace: ws,
      env,
      forbiddenRoots: [ft],
      now: () => NOW_MS,
    });
    let id = 0;
    const rpc = (method: string, params: unknown) =>
      JSON.parse(srv.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }))!);
    rpc("initialize", {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "o19-int", version: "1.0" },
    });
    srv.handleLine(JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }));
    return (name: string, args: Record<string, unknown>) =>
      rpc("tools/call", { name, arguments: args }).result;
  };

  return { root, home, ws, ft, ls, bin, env, configPath, runCli, openClient };
}

describe("r11 O1.9 internal tests", () => {
  test("O19-INT-01 M-1 injected ls_recall mirrors content[0].text into structuredContent.context for verified rules and proposals", () => {
    const sb = makeSandbox("01-injected");
    const rem = sb.runCli([
      "remember",
      "--workspace",
      sb.ws,
      "--principal",
      "owner",
      "--key",
      "release.checklist",
      "--summary",
      "Always run lint and unit tests before merging.",
      "--tags",
      "release,checklist,merge",
      "--apply",
    ]);
    expect(rem.exitCode).toBe(0);

    const call = sb.openClient();
    const recalled = call("ls_recall", { query: "release checklist merge" });
    const sc = recalled.structuredContent;
    expect(recalled.isError).toBe(false);
    expect(Object.keys(sc).sort()).toEqual(["context", "contextBytes", "deliveryId", "status", "tagTable"]);
    expect(sc.status).toBe("injected");
    expect(typeof sc.deliveryId).toBe("string");
    expect(typeof sc.context).toBe("string");
    expect(recalled.content[0]).toEqual({ type: "text", text: sc.context as string });
    expect(recalled.content.length).toBe(2);
    expect(recalled.content[1]!.text).toContain("Tag table");
    expect(sc.contextBytes).toBe(Buffer.byteLength(sc.context as string, "utf8"));
    expect(sc.context as string).toContain("Always run lint and unit tests before merging.");

    // Unverified proposal also mirrors content[0].text verbatim including warning label.
    const prop = call("ls_propose", {
      claimKey: "deploy.tag",
      summary: "Tag every release build.",
      tags: ["deploy", "tag"],
    });
    expect(prop.structuredContent.status).toBe("proposed");
    const propRecall = call("ls_recall", { query: "deploy tag" });
    const psc = propRecall.structuredContent;
    expect(Object.keys(psc).sort()).toEqual(["context", "contextBytes", "deliveryId", "status", "tagTable"]);
    expect(psc.context).toBe(propRecall.content[0]!.text);
    expect(psc.context as string).toContain("Tag every release build.");
    expect(psc.context as string).toContain("PROPOSED / UNVERIFIED");
  });

  test("O19-INT-02 M-1 all non-injected ls_recall states omit the context key completely", () => {
    // 1. Blank workspace -> no_authorized_notebook
    {
      const sb = makeSandbox("02-blank");
      const r = sb.openClient()("ls_recall", { query: "release checklist" });
      expect(r.structuredContent).toEqual({
        status: "no_authorized_notebook",
        deliveryId: null,
        contextBytes: 0,
        hint: NO_AUTHORIZED_NOTEBOOK_HINT,
      });
      expect("context" in r.structuredContent).toBe(false);
      expect(r.content).toEqual([{ type: "text", text: "" }]);
    }

    // 2. Authorized workspace with unmatched query -> no_context with tagTable only (no note body)
    {
      const sb = makeSandbox("02-nocontext");
      expect(
        sb.runCli([
          "remember",
          "--workspace",
          sb.ws,
          "--principal",
          "owner",
          "--key",
          "release.checklist",
          "--summary",
          "Run lint before merge.",
          "--tags",
          "release,checklist",
          "--apply",
        ]).exitCode,
      ).toBe(0);

      const call = sb.openClient();
      const miss = call("ls_recall", { query: "completely unrelated zephyr topic" });
      expect(miss.structuredContent.status).toBe("no_context");
      expect(miss.structuredContent.deliveryId).toBeNull();
      expect(miss.structuredContent.contextBytes).toBe(0);
      expect("context" in miss.structuredContent).toBe(false);
      expect("fallback" in miss.structuredContent).toBe(false);
      expect(Array.isArray(miss.structuredContent.tagTable)).toBe(true);
      expect(miss.content[0]).toEqual({ type: "text", text: "" });
      expect(miss.content.length).toBe(2);
      expect(miss.content[1]!.text).toContain("Tag table");
      expect(JSON.stringify(miss)).not.toContain("Run lint before merge.");

      // 3. Tiny contextBudgetBytes -> context_too_large or context_budget_exceeded without context key
      const tinyCfg = join(sb.root, "tiny-mcp.json");
      writeFileSync(
        tinyCfg,
        `${JSON.stringify({ schemaVersion: 1, workspaces: [{ path: sb.ws, authenticatedPrincipal: "owner", contextBudgetBytes: 32 }] })}\n`,
      );
      const tinyRes = sb.openClient(tinyCfg)("ls_recall", { query: "release checklist" });
      expect(["context_too_large", "context_budget_exceeded", "no_context"].includes(String(tinyRes.structuredContent.status))).toBe(true);
      expect(Object.keys(tinyRes.structuredContent).sort()).toEqual(["contextBytes", "deliveryId", "status"]);
      expect("context" in tinyRes.structuredContent).toBe(false);
      expect(tinyRes.content).toEqual([{ type: "text", text: "" }]);

      // 4. Principal mismatch -> principal_mismatch without context key
      const wrongCfg = join(sb.root, "wrong-principal-mcp.json");
      writeFileSync(
        wrongCfg,
        `${JSON.stringify({ schemaVersion: 1, workspaces: [{ path: sb.ws, authenticatedPrincipal: "intruder" }] })}\n`,
      );
      const pmRes = sb.openClient(wrongCfg)("ls_recall", { query: "release checklist" });
      expect(pmRes.structuredContent).toEqual({
        status: "principal_mismatch",
        deliveryId: null,
        contextBytes: 0,
      });
      expect("context" in pmRes.structuredContent).toBe(false);

      // 5. Revoked workspace -> grant_revoked without context key
      expect(sb.runCli(["revoke", "--workspace", sb.ws, "--principal", "owner", "--apply"]).exitCode).toBe(0);
      const revRes = call("ls_recall", { query: "release checklist" });
      expect(revRes.structuredContent).toEqual({
        status: "grant_revoked",
        deliveryId: null,
        contextBytes: 0,
      });
      expect("context" in revRes.structuredContent).toBe(false);

      // 6. Missing external notebook dir -> unavailable:migrated_store_missing without context key
      rmSync(externalWorkspaceDir(sb.ls, sb.ws), { recursive: true, force: true });
      const missDirRes = call("ls_recall", { query: "release checklist" });
      expect(missDirRes.structuredContent).toEqual({
        status: "unavailable:migrated_store_missing",
        deliveryId: null,
        contextBytes: 0,
      });
      expect("context" in missDirRes.structuredContent).toBe(false);
    }
  });

  test("O19-INT-03 M-1 other MCP tools (ls_status, ls_propose, ls_inspect) remain unchanged", () => {
    const sb = makeSandbox("03-other-tools");
    expect(
      sb.runCli([
        "remember",
        "--workspace",
        sb.ws,
        "--principal",
        "owner",
        "--key",
        "release.checklist",
        "--summary",
        "Run lint before merge.",
        "--tags",
        "release,checklist",
        "--apply",
      ]).exitCode,
    ).toBe(0);

    const call = sb.openClient();
    const st = call("ls_status", {});
    expect(st.structuredContent.status).toBe("ok");
    expect("context" in st.structuredContent).toBe(false);

    const pr = call("ls_propose", { claimKey: "style.rule", summary: "Keep diffs minimal." });
    expect(pr.structuredContent.status).toBe("proposed");
    expect("context" in pr.structuredContent).toBe(false);

    const ins = call("ls_inspect", { revisionId: String(pr.structuredContent.revisionId) });
    expect(ins.structuredContent.status).toBe("ok");
    expect("context" in ins.structuredContent).toBe(false);
  });
});
