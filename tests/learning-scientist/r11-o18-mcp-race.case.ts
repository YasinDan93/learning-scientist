// r11 O1.8 isolated install --host mcp post-lock replanning helper (Handoff §4.8).
// Run ONLY by r11-o18-internal.test.ts in an isolated `bun test` child process.
// Never collected directly by `bun run test` (filename ends in .case.ts).
// Offline, zero model calls, zero network, never touches real home dirs.

import { expect, mock, test } from "bun:test";
import * as realFs from "node:fs";
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LS = process.env.O18_INT_LS!;
const ROOT = realpathSync(process.env.O18_INT_ROOT!);

const fsSnap = { ...realFs };
const origOpenSync = realFs.openSync;
let onLockOpen: (() => void) | null = null;

mock.module("node:fs", () => ({
  ...fsSnap,
  openSync: (...args: Parameters<typeof realFs.openSync>) => {
    const target = String(args[0]);
    const fd = origOpenSync(...args);
    if (onLockOpen !== null && target.endsWith("install.lock")) {
      const fn = onLockOpen;
      onLockOpen = null;
      fn();
    }
    return fd;
  },
}));

const { runLearningScientistCli } = await import(join(LS, "cli/main.ts"));

function mkCase(tag: string) {
  const dir = join(ROOT, tag);
  const home = join(dir, "home");
  const wsA = join(dir, "ws-a");
  const wsB = join(dir, "ws-b");
  const ft = join(dir, "ft");
  const ls = join(dir, "ls");
  for (const d of [home, wsA, wsB, ft]) mkdirSync(d, { recursive: true });
  const bin = join(dir, "learning-scientist");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  const env = { HOME: home, LEARNING_SCIENTIST_HOME: ls };
  const mcpPath = join(ls, "config", "mcp.json");
  const lockPath = join(ls, "config", "install.lock");
  const run = (argv: string[]) =>
    runLearningScientistCli({
      argv,
      env,
      forbiddenRoots: [ft],
      confirm: () => null,
    });
  return { dir, home, wsA, wsB, ft, ls, bin, env, mcpPath, lockPath, run };
}

test("N-3 install --host mcp replans mcp.json under lock when file changes before lock", () => {
  // 1. Concurrent writer adds wsB before our lock -> replan preserves wsB and reports mcpConfigChange = "updated".
  {
    const c = mkCase("concurrent-add");
    onLockOpen = () => {
      writeFileSync(
        c.mcpPath,
        `${JSON.stringify({ schemaVersion: 1, workspaces: [{ path: c.wsB, authenticatedPrincipal: "owner" }] }, null, 2)}\n`,
      );
    };
    const r = c.run(["install", "--host", "mcp", "--workspace", c.wsA, "--principal", "owner", "--bin", c.bin, "--apply"]);
    const out = JSON.parse(r.stdout) as { applied: boolean; mcpConfigChange: string };
    expect([r.exitCode, out.applied, out.mcpConfigChange, existsSync(c.lockPath)]).toEqual([0, true, "updated", false]);
    const doc = JSON.parse(readFileSync(c.mcpPath, "utf8")) as { workspaces: { path: string; authenticatedPrincipal: string }[] };
    expect(doc.workspaces.map((w) => w.path)).toEqual([c.wsB, c.wsA]);
  }

  // 2. Concurrent writer already added wsA with same principal -> replan reports "unchanged" and releases lock.
  {
    const c = mkCase("concurrent-same");
    const injected = `${JSON.stringify({ schemaVersion: 1, workspaces: [{ path: c.wsA, authenticatedPrincipal: "owner" }] }, null, 2)}\n`;
    onLockOpen = () => {
      writeFileSync(c.mcpPath, injected);
    };
    const r = c.run(["install", "--host", "mcp", "--workspace", c.wsA, "--principal", "owner", "--bin", c.bin, "--apply"]);
    const out = JSON.parse(r.stdout) as { applied: boolean; mcpConfigChange: string };
    expect([r.exitCode, out.applied, out.mcpConfigChange, existsSync(c.lockPath)]).toEqual([0, true, "unchanged", false]);
    expect(readFileSync(c.mcpPath, "utf8")).toBe(injected);
  }

  // 3. Concurrent writer added wsA with a DIFFERENT principal -> replan fails with principal_conflict, does not overwrite, releases lock.
  {
    const c = mkCase("concurrent-conflict");
    const injected = `${JSON.stringify({ schemaVersion: 1, workspaces: [{ path: c.wsA, authenticatedPrincipal: "other-owner" }] }, null, 2)}\n`;
    onLockOpen = () => {
      writeFileSync(c.mcpPath, injected);
    };
    const r = c.run(["install", "--host", "mcp", "--workspace", c.wsA, "--principal", "owner", "--bin", c.bin, "--apply"]);
    const out = JSON.parse(r.stdout) as { error: string };
    expect([r.exitCode, out.error, existsSync(c.lockPath)]).toEqual([2, "principal_conflict", false]);
    expect(readFileSync(c.mcpPath, "utf8")).toBe(injected);
  }
});
