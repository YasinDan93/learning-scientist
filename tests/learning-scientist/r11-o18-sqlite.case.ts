// r11 O1.8 isolated bun:sqlite spy/fault helper (Handoff §4.8).
// Run ONLY by r11-o18-internal.test.ts in an isolated `bun test` child process.
// Never collected directly by `bun run test` (filename ends in .case.ts).
// Offline, zero model calls, zero network, never touches real home dirs.

import { expect, mock, test } from "bun:test";
import * as sqlite from "bun:sqlite";
import { existsSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const LS = process.env.O18_INT_LS!;
const ROOT = realpathSync(process.env.O18_INT_ROOT!);

interface OpenCall {
  readonly path: string;
  readonly optionsType: string;
  readonly numericFlags: number | null;
}

const RealDatabase = sqlite.Database;
const realConstants = { ...sqlite.constants };
const calls: OpenCall[] = [];
let failAllFileUris = false;

class SpyDatabase extends (RealDatabase as any) {
  constructor(path: string, options?: unknown) {
    calls.push({
      path: String(path),
      optionsType: typeof options,
      numericFlags: typeof options === "number" ? options : null,
    });
    if (failAllFileUris && typeof path === "string" && path.startsWith("file:")) {
      throw new Error("simulated_uri_open_failed");
    }
    super(path, options);
  }
}

mock.module("bun:sqlite", () => ({
  Database: SpyDatabase,
  constants: realConstants,
  default: SpyDatabase,
}));

const { openSqliteDatabase } = await import(join(LS, "store/sqlite-compat.ts"));
const { withLearningStorage, externalWorkspaceDir } = await import(join(LS, "session/storage-locator.ts"));
const { openAuthorizedWorkspaceKernelReadOnly } = await import(join(LS, "session/workspace-store.ts"));
const { runLearningScientistCli } = await import(join(LS, "cli/main.ts"));

function resetSpy(failUris = false): void {
  calls.length = 0;
  failAllFileUris = failUris;
}

test("N-1 writable and non-immutable opens keep object options; only idle immutable uses READONLY | URI", () => {
  const dir = join(ROOT, "modes");
  mkdirSync(dir, { recursive: true });
  const dbPath = join(dir, "sample.sqlite");

  // 1. Writable create open -> plain path + object options (not numeric flags).
  resetSpy(false);
  const rw = openSqliteDatabase(dbPath, { create: true, readwrite: true });
  rw.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (id INTEGER PRIMARY KEY); INSERT INTO t VALUES (1);");
  rw.close();
  expect(calls.length).toBe(1);
  expect([calls[0]!.path, calls[0]!.optionsType, calls[0]!.numericFlags]).toEqual([dbPath, "object", null]);

  // Ensure idle (no -wal, no -shm).
  const raw = new RealDatabase(dbPath);
  raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  raw.close();
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });

  // 2. Ordinary read-only without snapshotWhenIdle -> plain path + object options.
  resetSpy(false);
  const plainRo = openSqliteDatabase(dbPath, { readonly: true, create: false });
  plainRo.close();
  expect(calls.length).toBe(1);
  expect([calls[0]!.path, calls[0]!.optionsType, calls[0]!.numericFlags]).toEqual([dbPath, "object", null]);
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });

  // 3. Idle snapshotWhenIdle read-only -> file:...?immutable=1 + numeric SQLITE_OPEN_READONLY | SQLITE_OPEN_URI, zero side files.
  resetSpy(false);
  const imm = openSqliteDatabase(dbPath, { readonly: true, create: false, snapshotWhenIdle: true });
  const row = imm.query("SELECT id FROM t").get() as { id: number };
  imm.close();
  expect(row.id).toBe(1);
  expect(calls.length).toBe(1);
  expect([
    calls[0]!.path.startsWith("file:") && calls[0]!.path.endsWith("?immutable=1"),
    calls[0]!.optionsType,
    calls[0]!.numericFlags,
    existsSync(`${dbPath}-wal`),
    existsSync(`${dbPath}-shm`),
  ]).toEqual([
    true,
    "number",
    realConstants.SQLITE_OPEN_READONLY | realConstants.SQLITE_OPEN_URI,
    false,
    false,
  ]);

  // 4. snapshotWhenIdle when non-empty -wal AND -shm exist -> falls into normal read-only (object options, plain path).
  const writer = new RealDatabase(dbPath);
  writer.exec("INSERT INTO t VALUES (2);");
  try {
    // Hold open writer so -wal + -shm exist with frames.
    if (existsSync(`${dbPath}-wal`) && existsSync(`${dbPath}-shm`)) {
      resetSpy(false);
      const activeRo = openSqliteDatabase(dbPath, { readonly: true, create: false, snapshotWhenIdle: true });
      activeRo.close();
      expect(calls.length).toBe(1);
      expect([calls[0]!.path, calls[0]!.optionsType, calls[0]!.numericFlags]).toEqual([dbPath, "object", null]);
    }
  } finally {
    writer.close();
  }
});

test("N-1 & N-2 failed URI open never retries plain path, creates no -shm, and maps to storage_unavailable", () => {
  const caseDir = join(ROOT, "no-retry");
  const home = join(caseDir, "home");
  const ws = join(caseDir, "ws");
  const ft = join(caseDir, "ft");
  const ls = join(caseDir, "ls");
  for (const d of [home, ws, ft]) mkdirSync(d, { recursive: true });

  // Seed an authorized idle notebook.
  resetSpy(false);
  const env = { HOME: home, LEARNING_SCIENTIST_HOME: ls };
  const rem = runLearningScientistCli({
    argv: [
      "remember",
      "--workspace",
      ws,
      "--principal",
      "owner",
      "--key",
      "rule.one",
      "--summary",
      "Keep checks clean.",
      "--tags",
      "checks",
      "--apply",
    ],
    env,
    forbiddenRoots: [ft],
    confirm: () => "yes",
  });
  expect(rem.exitCode).toBe(0);

  const nbDir = externalWorkspaceDir(ls, ws);
  const dbPath = join(nbDir, "notebook.sqlite");
  const raw = new RealDatabase(dbPath);
  raw.exec("PRAGMA wal_checkpoint(TRUNCATE);");
  raw.close();
  rmSync(`${dbPath}-wal`, { force: true });
  rmSync(`${dbPath}-shm`, { force: true });

  // Direct openSqliteDatabase failure: must throw on first call with zero plain-path retry and no -shm.
  resetSpy(true);
  expect(() =>
    openSqliteDatabase(dbPath, { readonly: true, create: false, snapshotWhenIdle: true }),
  ).toThrow("simulated_uri_open_failed");
  expect(calls.length).toBe(1);
  expect(calls[0]!.path.startsWith("file:")).toBe(true);
  expect([existsSync(`${dbPath}-wal`), existsSync(`${dbPath}-shm`)]).toEqual([false, false]);

  // openAuthorizedWorkspaceKernelReadOnly failure: returns unavailable/storage_unavailable, zero plain-path calls, zero -shm.
  resetSpy(true);
  const opened = withLearningStorage({ root: ls, forbiddenRoots: [ft] }, () =>
    openAuthorizedWorkspaceKernelReadOnly(ws),
  );
  expect(opened).toEqual({
    status: "unavailable",
    projectNamespace: opened.projectNamespace,
    reason: "storage_unavailable",
  });
  expect(calls.length).toBeGreaterThan(0);
  expect(calls.every((c) => c.path.startsWith("file:") && c.optionsType === "number")).toBe(true);
  expect([existsSync(`${dbPath}-wal`), existsSync(`${dbPath}-shm`)]).toEqual([false, false]);

  // Corrupt grants table in a fresh workspace so repo opens cleanly but repo.getGrant throws -> must close repo and return storage_unavailable.
  resetSpy(false);
  const gDir = join(ROOT, "grant-err");
  const gHome = join(gDir, "home");
  const gWs = join(gDir, "ws");
  const gFt = join(gDir, "ft");
  const gLs = join(gDir, "ls");
  for (const d of [gHome, gWs, gFt]) mkdirSync(d, { recursive: true });
  const gEnv = { HOME: gHome, LEARNING_SCIENTIST_HOME: gLs };
  const gRem = runLearningScientistCli({
    argv: [
      "remember",
      "--workspace",
      gWs,
      "--principal",
      "owner",
      "--key",
      "rule.two",
      "--summary",
      "Keep grants check clean.",
      "--tags",
      "grants",
      "--apply",
    ],
    env: gEnv,
    forbiddenRoots: [gFt],
    confirm: () => "yes",
  });
  expect(gRem.exitCode).toBe(0);
  const gDbPath = join(externalWorkspaceDir(gLs, gWs), "notebook.sqlite");
  const raw2 = new RealDatabase(gDbPath);
  raw2.exec("DROP TABLE grants; CREATE TABLE grants (broken INTEGER);");
  raw2.close();
  const openedAfterDrop = withLearningStorage({ root: gLs, forbiddenRoots: [gFt] }, () =>
    openAuthorizedWorkspaceKernelReadOnly(gWs),
  );
  expect(openedAfterDrop.status).toBe("unavailable");
  if (openedAfterDrop.status === "unavailable") {
    expect(openedAfterDrop.reason).toBe("storage_unavailable");
  }
  writeFileSync(join(gDir, "done.txt"), "ok\n");
});
