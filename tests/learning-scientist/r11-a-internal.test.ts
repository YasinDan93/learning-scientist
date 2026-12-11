import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

import { openWorkspaceKernel } from "../../src/learning-scientist/host/learning-session.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { MCP_TOOLS } from "../../src/learning-scientist/mcp/tools.ts";
import type { ContainerProcessExecutor, ContainerProcessResult } from "../../src/learning-scientist/sandbox/container-runner.ts";
import { loadM2Sidecar, mutateM2SidecarLocked } from "../../src/learning-scientist/session/sidecar.ts";
import { externalWorkspaceDir, withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { removeDirWithRetry } from "./helpers.ts";

const ROOT = resolve(import.meta.dir, "../..");
const IMG = `example/check@sha256:${"b2".repeat(32)}`;
const CHECK = { checkId: "unit", image: IMG, argv: ["npm", "test"], timeoutMs: 15_000 };
const OK: ContainerProcessResult = { status: 0, stdout: "", stderr: "", timedOut: false, spawnError: null };

const dirs: string[] = [];
afterEach(() => {
  while (dirs.length > 0) removeDirWithRetry(dirs.pop()!);
});

interface TestEnv {
  readonly base: string;
  readonly ws: string;
  readonly root: string;
  readonly fakeTmp: string;
  readonly cfg: string;
}

function makeEnv(tag: string, wsExtra: Record<string, unknown> = {}): TestEnv {
  const base = realpathSync(mkdtempSync(join(tmpdir(), `r11-a-int-${tag}-`)));
  dirs.push(base);
  const ws = join(base, "ws");
  const root = join(base, "home", ".learning-scientist");
  const fakeTmp = join(base, "sandbox-tmp");
  mkdirSync(ws, { recursive: true });
  mkdirSync(fakeTmp, { recursive: true });
  mkdirSync(join(root, "config"), { recursive: true });
  mkdirSync(externalWorkspaceDir(root, ws), { recursive: true });
  const cfg = join(root, "config", "mcp.json");
  writeFileSync(
    cfg,
    JSON.stringify({ schemaVersion: 1, workspaces: [{ path: ws, authenticatedPrincipal: "owner", ...wsExtra }] }),
  );
  return { base, ws, root, fakeTmp, cfg };
}

function inStore<T>(e: TestEnv, fn: () => T): T {
  return withLearningStorage({ root: e.root, forbiddenRoots: [e.fakeTmp] }, fn);
}

function seedWorkspace(e: TestEnv): string {
  return inStore(e, () => {
    const res = createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" }).userTurn.recordUserDecision({
      eventId: "seed-1",
      claimKey: "rule:seed",
      summary: "Seed rule for container check testing.",
      conditions: "Within this project.",
    });
    expect(res.accepted).toBe(true);
    const h = openWorkspaceKernel(e.ws, { requireExistingGrant: true });
    try {
      return h.projectNamespace;
    } finally {
      h.close();
    }
  });
}

describe("r11 A internal verification", () => {
  test("Gate 7.1: executor throwing or timing out (even if kill throws) never writes sidecar", () => {
    const e = makeEnv("throw-timeout");
    seedWorkspace(e);
    const before = JSON.stringify(inStore(e, () => loadM2Sidecar(e.ws)));

    const throwingExec: ContainerProcessExecutor = (args) => {
      if (args[0] === "version") return { ...OK, stdout: "29.9.3\n" };
      throw new Error("simulated executor crash");
    };
    const rThrow = inStore(e, () =>
      createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" }).toolExecution.runContainerCheck({
        eventId: "evt-throw",
        check: CHECK,
        executor: throwingExec,
      }),
    );
    expect(rThrow).toEqual({
      accepted: false,
      reason: "internal_error",
      receiptId: null,
      exitCode: null,
      outputExcerpt: "",
      truncated: false,
      durationMs: null,
    });

    const killCalls: string[][] = [];
    const timeoutAndKillThrowExec: ContainerProcessExecutor = (args) => {
      if (args[0] === "version") return { ...OK, stdout: "29.9.3\n" };
      if (args[0] === "run") return { status: 137, stdout: "partial", stderr: "", timedOut: true, spawnError: null };
      killCalls.push([...args]);
      throw new Error("kill failed");
    };
    const rTimeout = inStore(e, () =>
      createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" }).toolExecution.runContainerCheck({
        eventId: "evt-timeout",
        check: CHECK,
        executor: timeoutAndKillThrowExec,
      }),
    );
    expect(rTimeout.accepted).toBe(false);
    expect(rTimeout.reason).toBe("timeout");
    expect(killCalls.length).toBe(1);
    expect(killCalls[0]![0]).toBe("kill");

    const after = JSON.stringify(inStore(e, () => loadM2Sidecar(e.ws)));
    expect(after).toBe(before);
  });

  test("Gate 7.2: duplicate eventId inserted concurrently after pre-check is rejected inside sidecar lock", () => {
    const e = makeEnv("lock-race");
    seedWorkspace(e);

    const caps = createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" });
    let injected = false;
    const racingExec: ContainerProcessExecutor = (args) => {
      if (args[0] === "version") return { ...OK, stdout: "29.9.3\n" };
      if (args[0] === "run") {
        // Simulate another writer minting the SAME eventId after pre-check passed and before sidecar lock!
        inStore(e, () => {
          const raceMint = caps.toolExecution.mintExecutionReceipt({
            eventId: "race-1",
            command: "other-cmd",
            exitCode: 9,
            outputExcerpt: "concurrent-winner",
          });
          expect(raceMint.accepted).toBe(true);
          injected = true;
        });
        return { ...OK, status: 0, stdout: "container-loser\n" };
      }
      return { ...OK };
    };

    const res = inStore(e, () =>
      caps.toolExecution.runContainerCheck({
        eventId: "race-1",
        check: CHECK,
        executor: racingExec,
      }),
    );
    expect(injected).toBe(true);
    expect(res.accepted).toBe(false);
    expect(res.reason).toBe("duplicate_receipt_event_id");

    // Verify original concurrent receipt survived untouched and no container provenance was written.
    const sidecar = inStore(e, () => loadM2Sidecar(e.ws));
    const matches = (sidecar.executionReceipts ?? []).filter((r) => r.receiptId === "receipt-race-1");
    expect(matches.length).toBe(1);
    expect(matches[0]!.command).toBe("other-cmd");
    expect(matches[0]!.exitCode).toBe(9);
    expect(sidecar.containerReceipts?.["receipt-race-1"]).toBeUndefined();
  });

  test("Gate 7.3: unconfigured tools/list is byte-for-byte identical to M-b, and non-zero MCP check returns witnessed", () => {
    const expectedJson = JSON.stringify({ jsonrpc: "2.0", id: 1, result: { tools: MCP_TOOLS } });

    // 1) Ready server without checks configured.
    const noChecks = makeEnv("mcp-nochecks", {});
    const s1 = createLearningMcpServer({
      configPath: noChecks.cfg,
      workspace: noChecks.ws,
      forbiddenRoots: [noChecks.fakeTmp],
      env: { LEARNING_SCIENTIST_HOME: noChecks.root },
    });
    expect(s1.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))).toBe(expectedJson);

    // 2) Invalid config.
    const badCfg = createLearningMcpServer({
      configPath: join(noChecks.base, "missing.json"),
      workspace: noChecks.ws,
      forbiddenRoots: [noChecks.fakeTmp],
      env: { LEARNING_SCIENTIST_HOME: noChecks.root },
    });
    expect(badCfg.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }))).toBe(expectedJson);
    const badCall = JSON.parse(
      badCfg.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "ls_run_check", arguments: { checkId: "unit" } } }),
      )!,
    );
    expect(badCall.error.code).toBe(-32602);
    expect(String(badCall.error.message).includes("ls_run_check")).toBe(true);

    // 3) Configured workspace with non-zero exit code -> witnessed, isError: false; case-sensitive unknown_check.
    const withChecks = makeEnv("mcp-nonzero", {
      checks: [{ id: "unit", image: IMG, argv: ["npm", "test"], timeoutMs: 20_000 }],
    });
    seedWorkspace(withChecks);
    const nonZeroExec: ContainerProcessExecutor = (args) =>
      args[0] === "version" ? { ...OK, stdout: "29.9.3\n" } : { ...OK, status: 4, stderr: "1 failed\n" };
    const s2 = createLearningMcpServer({
      configPath: withChecks.cfg,
      workspace: withChecks.ws,
      forbiddenRoots: [withChecks.fakeTmp],
      env: { LEARNING_SCIENTIST_HOME: withChecks.root },
      containerExecutor: nonZeroExec,
    });
    const caseMiss = JSON.parse(
      s2.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/call", params: { name: "ls_run_check", arguments: { checkId: "UNIT" } } }),
      )!,
    );
    expect(caseMiss.result.structuredContent.status).toBe("unknown_check");

    const witnessed = JSON.parse(
      s2.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "ls_run_check", arguments: { checkId: "unit" } } }),
      )!,
    );
    expect(witnessed.result.isError).toBe(false);
    expect(witnessed.result.structuredContent).toMatchObject({
      status: "witnessed",
      checkId: "unit",
      exitCode: 4,
      outputExcerpt: "1 failed\n",
      truncated: false,
    });
  });

  test("Gate 7.4: rolling trim preserves receipts referenced only inside deeply nested fields and hook receipts", () => {
    const e = makeEnv("nested-trim");
    const ns = seedWorkspace(e);

    inStore(e, () =>
      mutateM2SidecarLocked(e.ws, (cur) => {
        const containerReceipts: Record<string, any> = {};
        const executionReceipts: any[] = [
          // Hook receipt (no containerReceipts entry) with earliest timestamp: must NEVER be trimmed!
          {
            receiptId: "receipt-hook-oldest",
            eventId: "hook-oldest",
            command: "echo hook",
            exitCode: 0,
            outputExcerpt: "",
            observedAt: 1,
            projectNamespace: ns,
            mintedByChannel: "tool_execution",
          },
        ];
        for (let i = 0; i < 500; i += 1) {
          const rid = `receipt-c${String(i).padStart(3, "0")}`;
          containerReceipts[rid] = {
            executor: "container",
            projectNamespace: ns,
            checkId: "unit",
            image: IMG,
            argv: ["npm", "test"],
            durationMs: 1,
            truncated: false,
          };
          executionReceipts.push({
            receiptId: rid,
            eventId: rid.slice("receipt-".length),
            command: "npm test",
            exitCode: 0,
            outputExcerpt: "",
            // Make c000..c003 share same earliest timestamp 100 to verify code-unit tie-breaking too.
            observedAt: i < 4 ? 100 : 1000 + i,
            projectNamespace: ns,
            mintedByChannel: "tool_execution",
          });
        }
        return {
          nextState: {
            ...cur,
            executionReceipts,
            containerReceipts,
            // Reference c000 ONLY inside deeply nested entryVerdicts evidence,
            // c001 ONLY inside nested decisionLedger.spawnPending.receiptIds,
            // c002 ONLY inside calibrationProbes[].receiptIds.
            // Thus c003 is the oldest unreferenced container receipt!
            entryVerdicts: {
              ...(cur.entryVerdicts ?? {}),
              "rev-nested": {
                revisionId: "rev-nested",
                evidence: { trials: [{ measured: { receiptId: "receipt-c000" } }] },
              } as any,
            },
            decisionLedger: {
              ...(cur.decisionLedger ?? {}),
              "dec-nested": {
                decisionId: "dec-nested",
                spawnPending: { eventId: "ev", source: "execution_receipt", receiptIds: ["receipt-c001"] },
              } as any,
            },
            calibrationProbes: [
              ...cur.calibrationProbes,
              {
                reader: "r1",
                note: "n1",
                lineage: "l1",
                role: "transfer",
                assisted: false,
                firstAttemptPassed: true,
                receiptIds: ["receipt-c002"],
              },
            ],
          } as any,
          result: null,
        };
      }),
    );

    const okExec: ContainerProcessExecutor = (args) =>
      args[0] === "version" ? { ...OK, stdout: "29.9.3\n" } : { ...OK, status: 0, stdout: "ok\n" };
    const minted = inStore(e, () =>
      createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" }).toolExecution.runContainerCheck({
        eventId: "c-new",
        check: CHECK,
        executor: okExec,
      }),
    );
    expect(minted.accepted).toBe(true);

    const after = inStore(e, () => loadM2Sidecar(e.ws));
    const cMap = after.containerReceipts ?? {};
    expect(Object.keys(cMap).length).toBe(500);
    // All 3 nested-referenced receipts and the hook receipt are preserved; c003 was trimmed.
    expect(cMap["receipt-c000"]).toBeDefined();
    expect(cMap["receipt-c001"]).toBeDefined();
    expect(cMap["receipt-c002"]).toBeDefined();
    expect(cMap["receipt-c003"]).toBeUndefined();
    expect(cMap["receipt-c-new"]).toBeDefined();
    expect((after.executionReceipts ?? []).some((r) => r.receiptId === "receipt-hook-oldest")).toBe(true);
    expect((after.executionReceipts ?? []).some((r) => r.receiptId === "receipt-c003")).toBe(false);
  });

  test("Gate 7.5: both new modules load cleanly under Node type stripping and file .learning-scientist is refused", () => {
    const nodeRes = spawnSync(
      "node",
      [
        "-e",
        [
          "Promise.all([",
          "  import('./src/learning-scientist/sandbox/container-runner.ts'),",
          "  import('./src/learning-scientist/host/container-check.ts'),",
          "]).then(([r, c]) => {",
          "  console.log(JSON.stringify({ runner: typeof r.runContainerCheck, args: typeof r.buildDockerRunArgs, check: typeof c.executeRunContainerCheck, trim: typeof c.planTrim, cap: c.MAX_CONTAINER_RECEIPTS_PER_NAMESPACE }));",
          "});",
        ].join("\n"),
      ],
      { cwd: ROOT, encoding: "utf8", timeout: 120_000 },
    );
    expect(nodeRes.status).toBe(0);
    expect(JSON.parse(nodeRes.stdout.trim())).toEqual({
      runner: "function",
      args: "function",
      check: "function",
      trim: "function",
      cap: 500,
    });

    // Regular file at <ws>/.learning-scientist must be rejected with workspace_not_mountable before docker.
    const e = makeEnv("file-legacy");
    seedWorkspace(e);
    writeFileSync(join(e.ws, ".learning-scientist"), "not-a-directory");
    const calls: string[][] = [];
    const spy: ContainerProcessExecutor = (args) => {
      calls.push([...args]);
      return { ...OK };
    };
    const r = inStore(e, () =>
      createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" }).toolExecution.runContainerCheck({
        eventId: "file-bad",
        check: CHECK,
        executor: spy,
      }),
    );
    expect(r.accepted).toBe(false);
    expect(r.reason).toBe("workspace_not_mountable");
    expect(calls).toEqual([]);
  });
});
