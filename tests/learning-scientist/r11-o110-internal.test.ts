// r11 O1.10 internal tests (handoff §3.6).
// Covers V-1 (mcp.json full field/order preservation without defaulting omitted optional keys),
// V-2 (64-workspace & 65536-UTF-8-byte limits, untrusted storageRoot, precedence, zero writes),
// and V-3 (openAuthorizedWorkspaceKernelReadOnly catches kernel.observeWorkspace throws and closes repo).
import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import { loadLearningMcpConfig } from "../../src/learning-scientist/mcp/config.ts";
import { executeValidatedToolCall } from "../../src/learning-scientist/mcp/tools.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { openAuthorizedWorkspaceKernelReadOnly } from "../../src/learning-scientist/session/workspace-store.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";
import { removeDirWithRetry } from "./helpers.ts";

const NOW = Date.UTC(2026, 11, 24, 9);
const IMAGE = `alpine@sha256:${"b".repeat(64)}`;

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) {
    removeDirWithRetry(tempDirs.pop()!);
  }
});

function makeEnv(tag: string) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `o110-int-${tag}-`)));
  tempDirs.push(root);
  const home = join(root, "home");
  const ft = join(root, "ft");
  const ls = join(root, "lsh");
  const claude = join(root, "claude");
  const codex = join(root, "codex");
  const bin = join(root, "ls-bin");
  for (const d of [home, ft, claude, codex]) mkdirSync(d, { recursive: true });
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  const env = {
    HOME: home,
    LEARNING_SCIENTIST_HOME: ls,
    CLAUDE_CONFIG_DIR: claude,
    CODEX_HOME: codex,
  };
  const configPath = join(ls, "config", "mcp.json");
  const ws = (name: string) => {
    const p = join(root, name);
    mkdirSync(p, { recursive: true });
    return p;
  };
  const run = (argv: string[]) =>
    runLearningScientistCli({
      argv,
      env,
      forbiddenRoots: [ft],
      now: () => NOW,
      confirm: () => "yes",
      platform: "darwin",
    });
  const writeRawConfig = (raw: string) => {
    mkdirSync(join(ls, "config"), { recursive: true });
    writeFileSync(configPath, raw);
  };
  const writeConfig = (doc: unknown) => {
    writeRawConfig(`${JSON.stringify(doc, null, 2)}\n`);
  };
  const readConfig = () => JSON.parse(readFileSync(configPath, "utf8")) as Record<string, unknown>;
  const loads = () => loadLearningMcpConfig(configPath, [ft], env).ok;
  return {
    root,
    home,
    ft,
    ls,
    claude,
    codex,
    bin,
    env,
    configPath,
    ws,
    run,
    writeRawConfig,
    writeConfig,
    readConfig,
    loads,
  };
}

describe("r11 O1.10 internal tests", () => {
  test("O110-INT-01 V-1 preserves top-level and entry fields, key order, and omitted optional keys across MCP and hook installs", () => {
    const e = makeEnv("01");
    const a = e.ws("a");
    const b = e.ws("b");
    const c = e.ws("c");
    const customStore = join(e.root, "custom-store");

    // Non-default key order at top level and inside workspace/check objects; timeoutMs intentionally omitted.
    const initialRaw =
      JSON.stringify(
        {
          storageRoot: customStore,
          workspaces: [
            {
              checks: [{ argv: ["true"], id: "lint", image: IMAGE }],
              contextBudgetBytes: 2048,
              authenticatedPrincipal: "owner",
              path: a,
            },
          ],
          schemaVersion: 1,
        },
        null,
        2,
      ) + "\n";
    e.writeRawConfig(initialRaw);
    expect(e.loads()).toBe(true);

    // 1. Append via --host mcp preserves all fields, key order, and does not backfill omitted timeoutMs.
    const r1 = e.run([
      "install",
      "--host",
      "mcp",
      "--workspace",
      b,
      "--principal",
      "owner",
      "--bin",
      e.bin,
      "--apply",
    ]);
    expect(r1.exitCode).toBe(0);
    expect(e.loads()).toBe(true);
    const afterMcp = e.readConfig();
    expect(Object.keys(afterMcp)).toEqual(["storageRoot", "workspaces", "schemaVersion"]);
    expect(afterMcp.storageRoot).toBe(customStore);
    const wsList1 = afterMcp.workspaces as Array<Record<string, unknown>>;
    expect(wsList1.length).toBe(2);
    expect(Object.keys(wsList1[0]!)).toEqual([
      "checks",
      "contextBudgetBytes",
      "authenticatedPrincipal",
      "path",
    ]);
    const checks0 = wsList1[0]!.checks as Array<Record<string, unknown>>;
    expect(Object.keys(checks0[0]!)).toEqual(["argv", "id", "image"]);
    expect("timeoutMs" in checks0[0]!).toBe(false);
    expect(wsList1[1]).toEqual({ path: b, authenticatedPrincipal: "owner" });

    // 2. Append via hook install (--host codex) keeps every existing field and key order intact.
    if (process.platform !== "win32") {
      const r2 = e.run([
        "install",
        "--host",
        "codex",
        "--workspace",
        c,
        "--principal",
        "owner",
        "--host-version",
        "0.174.0-alpha.17",
        "--bin",
        e.bin,
        "--apply",
      ]);
      expect(r2.exitCode).toBe(0);
      expect(e.loads()).toBe(true);
      const afterHook = e.readConfig();
      expect(Object.keys(afterHook)).toEqual(["storageRoot", "workspaces", "schemaVersion"]);
      const wsList2 = afterHook.workspaces as Array<Record<string, unknown>>;
      expect(wsList2.length).toBe(3);
      expect(wsList2[0]).toEqual(wsList1[0]);
      expect(wsList2[2]).toEqual({ path: c, authenticatedPrincipal: "owner" });
    }

    // 3. Re-installing an already-registered workspace writes nothing (preserves custom formatting bytes).
    const compactRaw = JSON.stringify({
      schemaVersion: 1,
      storageRoot: customStore,
      workspaces: [{ path: a, authenticatedPrincipal: "owner", contextBudgetBytes: 1024 }],
    });
    e.writeRawConfig(compactRaw);
    const r3 = e.run([
      "install",
      "--host",
      "mcp",
      "--workspace",
      a,
      "--principal",
      "owner",
      "--bin",
      e.bin,
      "--apply",
    ]);
    expect(r3.exitCode).toBe(0);
    expect(JSON.parse(r3.stdout).mcpConfigChange).toBe("unchanged");
    expect(readFileSync(e.configPath, "utf8")).toBe(compactRaw);
  });

  test("O110-INT-02 V-2 refuses over-limit mcp.json (64 workspaces / 65536 UTF-8 bytes) with zero writes while keeping precedence", () => {
    const e = makeEnv("02");
    const list = Array.from({ length: 64 }, (_, i) => ({
      path: e.ws(`w${i}`),
      authenticatedPrincipal: "owner",
    }));
    e.writeConfig({ schemaVersion: 1, workspaces: list });
    const before64 = readFileSync(e.configPath, "utf8");
    const extra = e.ws("w64");

    // 65th workspace refused on hook install (dry-run & --apply) with zero writes.
    for (const apply of [false, true]) {
      const r = e.run([
        "install",
        "--host",
        "claude-code",
        "--workspace",
        extra,
        "--principal",
        "owner",
        "--host-version",
        "2.1.340",
        "--bin",
        e.bin,
        ...(apply ? ["--apply"] : []),
      ]);
      expect(r.exitCode).toBe(2);
      expect(JSON.parse(r.stdout).error).toBe("mcp_config_full");
    }
    expect(readFileSync(e.configPath, "utf8")).toBe(before64);
    expect(existsSync(join(e.claude, "settings.json"))).toBe(false);
    expect(existsSync(join(e.ls, "config", "install.lock"))).toBe(false);
    expect(existsSync(join(e.ls, "logs"))).toBe(false);

    // Precedence when full: principal_conflict beats mcp_config_full, and already-registered succeeds.
    const conflict = e.run([
      "install",
      "--host",
      "mcp",
      "--workspace",
      list[0]!.path,
      "--principal",
      "other-owner",
      "--bin",
      e.bin,
      "--apply",
    ]);
    expect(conflict.exitCode).toBe(2);
    expect(JSON.parse(conflict.stdout).error).toBe("principal_conflict");
    const unchanged = e.run([
      "install",
      "--host",
      "mcp",
      "--workspace",
      list[0]!.path,
      "--principal",
      "owner",
      "--bin",
      e.bin,
      "--apply",
    ]);
    expect(unchanged.exitCode).toBe(0);
    expect(JSON.parse(unchanged.stdout).mcpConfigChange).toBe("unchanged");

    // UTF-8 byte boundary: multi-byte workspace path pushing serialized config from <=65536 to >65536 bytes.
    const e2 = makeEnv("02b");
    const baseWs = e2.ws("base");
    const cjkWs = e2.ws("工作区中文路径测试目录");
    const argv = Array.from({ length: 16 }, () => "y".repeat(250));
    const checks = Array.from({ length: 16 }, (_, i) => ({
      id: `k${i}`,
      image: IMAGE,
      argv,
      timeoutMs: 5000,
    }));
    const doc: {
      schemaVersion: 1;
      workspaces: Array<{ path: string; authenticatedPrincipal: string; checks?: typeof checks }>;
    } = {
      schemaVersion: 1,
      workspaces: [{ path: baseWs, authenticatedPrincipal: "owner", checks }],
    };
    const byteLen = (d: unknown) => Buffer.byteLength(`${JSON.stringify(d, null, 2)}\n`, "utf8");
    while (byteLen(doc) > 65_536) checks.pop();
    // Pad principal so adding cjkWs keeps char length <= 65536 (if ASCII) or pushes UTF-8 bytes > 65536.
    let pad = 1;
    while (
      byteLen({
        ...doc,
        workspaces: [...doc.workspaces, { path: cjkWs, authenticatedPrincipal: "owner" }],
      }) <= 65_536
    ) {
      doc.workspaces[0]!.authenticatedPrincipal = "p".repeat(++pad);
    }
    expect(byteLen(doc)).toBeLessThanOrEqual(65_536);
    e2.writeConfig(doc);
    expect(e2.loads()).toBe(true);
    const beforeBytes = readFileSync(e2.configPath, "utf8");
    for (const apply of [false, true]) {
      const r = e2.run([
        "install",
        "--host",
        "mcp",
        "--workspace",
        cjkWs,
        "--principal",
        "owner",
        "--bin",
        e2.bin,
        ...(apply ? ["--apply"] : []),
      ]);
      expect(r.exitCode).toBe(2);
      expect(JSON.parse(r.stdout).error).toBe("mcp_config_full");
    }
    expect(readFileSync(e2.configPath, "utf8")).toBe(beforeBytes);
    expect(existsSync(join(e2.ls, "config", "install.lock"))).toBe(false);
  });

  test.skipIf(process.platform === "win32")("O110-INT-03 V-2 refuses untrusted existing storageRoot (within/containing/forbidden/symlink) with zero writes", () => {
    const e = makeEnv("03");
    const a = e.ws("a");
    const outer = e.ws("outer");
    const child = e.ws("store-parent/subproj");
    const storeParent = join(e.root, "store-parent");
    const linkTarget = join(outer, "real-inside");
    mkdirSync(linkTarget, { recursive: true });
    const linkStore = join(e.root, "link-to-inside");
    symlinkSync(linkTarget, linkStore);

    const badCases: Array<{ storageRoot: unknown; workspace: string }> = [
      { storageRoot: join(outer, "nested-store"), workspace: outer },
      { storageRoot: outer, workspace: outer },
      { storageRoot: storeParent, workspace: child },
      { storageRoot: join(e.ft, "bad-store"), workspace: outer },
      { storageRoot: linkStore, workspace: outer },
      { storageRoot: "relative/store", workspace: outer },
    ];

    for (const tc of badCases) {
      e.writeConfig({
        schemaVersion: 1,
        storageRoot: tc.storageRoot,
        workspaces: [{ path: a, authenticatedPrincipal: "owner" }],
      });
      const before = readFileSync(e.configPath, "utf8");
      for (const apply of [false, true]) {
        const r = e.run([
          "install",
          "--host",
          "mcp",
          "--workspace",
          tc.workspace,
          "--principal",
          "owner",
          "--bin",
          e.bin,
          ...(apply ? ["--apply"] : []),
        ]);
        expect(r.exitCode).toBe(2);
        expect(JSON.parse(r.stdout).error).toBe("storage_root_invalid");
      }
      expect(readFileSync(e.configPath, "utf8")).toBe(before);
      expect(existsSync(join(e.ls, "config", "install.lock"))).toBe(false);
    }

    // Also refused on hook install (--host claude-code) with zero writes.
    e.writeConfig({
      schemaVersion: 1,
      storageRoot: join(outer, "nested-store"),
      workspaces: [{ path: a, authenticatedPrincipal: "owner" }],
    });
    const beforeHook = readFileSync(e.configPath, "utf8");
    const rh = e.run([
      "install",
      "--host",
      "claude-code",
      "--workspace",
      outer,
      "--principal",
      "owner",
      "--host-version",
      "2.1.340",
      "--bin",
      e.bin,
      "--apply",
    ]);
    expect(rh.exitCode).toBe(2);
    expect(JSON.parse(rh.stdout).error).toBe("storage_root_invalid");
    expect(readFileSync(e.configPath, "utf8")).toBe(beforeHook);
    expect(existsSync(join(e.claude, "settings.json"))).toBe(false);

    // Precedence: already-registered workspace with same principal is unchanged even if storageRoot is untrusted for it.
    e.writeConfig({
      schemaVersion: 1,
      storageRoot: join(outer, "nested-store"),
      workspaces: [{ path: outer, authenticatedPrincipal: "owner" }],
    });
    const sameWs = e.run([
      "install",
      "--host",
      "mcp",
      "--workspace",
      outer,
      "--principal",
      "owner",
      "--bin",
      e.bin,
      "--apply",
    ]);
    expect(sameWs.exitCode).toBe(0);
    expect(JSON.parse(sameWs.stdout).mcpConfigChange).toBe("unchanged");
  });

  test("O110-INT-04 V-3 openAuthorizedWorkspaceKernelReadOnly catches observeWorkspace throw, closes repo, and returns storage_unavailable", () => {
    const e = makeEnv("04");
    const a = e.ws("a");
    const rem = e.run([
      "remember",
      "--workspace",
      a,
      "--principal",
      "owner",
      "--key",
      "release.checklist",
      "--summary",
      "Run lint and unit tests before merging.",
      "--tags",
      "release,checklist",
      "--apply",
    ]);
    expect(rem.exitCode).toBe(0);

    // 1. Direct observeWorkspace throw (even if repo.close() also throws) maps cleanly to storage_unavailable.
    const kernelProto = ScientistKernel.prototype;
    const repoProto = SqliteScientistRepository.prototype;
    const origObserve = kernelProto.observeWorkspace;
    const origClose = repoProto.close;
    let closeCalls = 0;
    kernelProto.observeWorkspace = function () {
      throw new Error("simulated observeWorkspace failure");
    };
    repoProto.close = function (this: SqliteScientistRepository) {
      closeCalls += 1;
      origClose.call(this);
      throw new Error("simulated close failure");
    };
    try {
      const opened = withLearningStorage({ root: e.ls, forbiddenRoots: [e.ft] }, () =>
        openAuthorizedWorkspaceKernelReadOnly(a, { nowMs: NOW }),
      );
      expect(opened.status).toBe("unavailable");
      if (opened.status === "unavailable") {
        expect(opened.reason).toBe("storage_unavailable");
      }
      expect(closeCalls).toBe(1);
    } finally {
      kernelProto.observeWorkspace = origObserve;
      repoProto.close = origClose;
    }

    // 2. Grant re-read throw inside observeWorkspace surfaces through MCP ls_recall as unavailable:storage_unavailable.
    const origGetGrant = repoProto.getGrant;
    let grantReads = 0;
    let mcpCloses = 0;
    repoProto.getGrant = function (this: SqliteScientistRepository, grantId: string) {
      grantReads += 1;
      if (grantReads === 2) {
        throw new Error("injected grant re-read error");
      }
      return origGetGrant.call(this, grantId);
    };
    repoProto.close = function (this: SqliteScientistRepository) {
      mcpCloses += 1;
      return origClose.call(this);
    };
    try {
      const binding = { path: a, realPath: a, authenticatedPrincipal: "owner" };
      const res = executeValidatedToolCall(
        { name: "ls_recall", args: { query: "release checklist" } },
        {
          config: { schemaVersion: 1, storageRoot: e.ls, workspaces: [binding] },
          binding,
          forbiddenRoots: [e.ft],
          env: e.env,
          now: () => NOW,
        },
      );
      expect(grantReads).toBe(2);
      expect(mcpCloses).toBeGreaterThanOrEqual(1);
      expect(res.structuredContent).toEqual({
        status: "unavailable:storage_unavailable",
        deliveryId: null,
        contextBytes: 0,
      });
      expect(JSON.stringify(res)).not.toContain("before merging");
    } finally {
      repoProto.getGrant = origGetGrant;
      repoProto.close = origClose;
    }
  });
});
