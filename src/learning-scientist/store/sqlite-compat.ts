import { lstatSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";

/**
 * Dual-runtime SQLite database opener supporting BOTH `bun:sqlite` (native in Bun)
 * and `node:sqlite` (`DatabaseSync`, built into Node >= 22.18) with zero external dependencies.
 * Under Bun, wraps the native `bun:sqlite` Database with a bounded pool of prepared statements
 * (re-preparing evicted handles on demand and finalizing all live statements before `close()`).
 */

export interface SqliteStatementLike {
  get(...params: unknown[]): unknown;
  all(...params: unknown[]): unknown[];
  run(...params: unknown[]): { readonly changes: number | bigint };
}

export interface SqliteDatabaseLike {
  readonly inTransaction: boolean;
  exec(sql: string): unknown;
  query(sql: string): SqliteStatementLike;
  close(): void;
}

export interface OpenSqliteOptions {
  readonly readonly?: boolean;
  readonly create?: boolean;
  readonly readwrite?: boolean;
  readonly snapshotWhenIdle?: boolean;
}

type SqliteQueryObserver = (sql: string, dbPath: string) => void;
const queryObserversByPath = new Map<string, Set<SqliteQueryObserver>>();

/**
 * Registers a read-only SQL observer for a specific database file path, capturing every
 * `exec` and `query` call from BEFORE schema initialization through `close()`.
 * Returns an unsubscribe function. Zero runtime overhead when no observer is registered.
 */
export function registerSqliteQueryObserver(
  dbPath: string,
  observer: SqliteQueryObserver,
): () => void {
  const key = dbPath === ":memory:" ? ":memory:" : resolve(dbPath);
  let set = queryObserversByPath.get(key);
  if (!set) {
    set = new Set<SqliteQueryObserver>();
    queryObserversByPath.set(key, set);
  }
  set.add(observer);
  return () => {
    const current = queryObserversByPath.get(key);
    if (!current) return;
    current.delete(observer);
    if (current.size === 0) {
      queryObserversByPath.delete(key);
    }
  };
}

function wrapWithQueryObservers(
  db: SqliteDatabaseLike,
  key: string,
): SqliteDatabaseLike {
  const notify = (sql: string): void => {
    const set = queryObserversByPath.get(key);
    if (!set || set.size === 0) return;
    for (const cb of set) {
      cb(sql, key);
    }
  };
  return {
    get inTransaction(): boolean {
      return db.inTransaction;
    },
    exec(sql: string): unknown {
      notify(sql);
      return db.exec(sql);
    },
    query(sql: string): SqliteStatementLike {
      notify(sql);
      return db.query(sql);
    },
    close(): void {
      db.close();
    },
  };
}

const IS_BUN = typeof (globalThis as { readonly Bun?: unknown }).Bun !== "undefined";

const MAX_LIVE_BUN_STATEMENTS = 128;

interface BunStatementLike extends SqliteStatementLike {
  finalize?(): void;
}

interface BunDatabaseLike {
  readonly inTransaction: boolean;
  exec(sql: string): unknown;
  query(sql: string): BunStatementLike;
  prepare?(sql: string): BunStatementLike;
  close(throwOnError?: boolean): void;
}

type BunDatabaseCtor = new (
  path: string,
  options?: OpenSqliteOptions | number,
) => BunDatabaseLike;

interface TrackedBunStatement {
  readonly sql: string;
  native: BunStatementLike | null;
}

function wrapBunDatabase(raw: BunDatabaseLike): SqliteDatabaseLike {
  const live = new Set<TrackedBunStatement>();
  let closed = false;

  const prepareNative = (sql: string): BunStatementLike =>
    typeof raw.prepare === "function" ? raw.prepare(sql) : raw.query(sql);

  const finalizeTracked = (slot: TrackedBunStatement): void => {
    live.delete(slot);
    const stmt = slot.native;
    slot.native = null;
    if (stmt !== null) {
      try {
        stmt.finalize?.();
      } catch {
        // best-effort statement finalization
      }
    }
  };

  const ensureNative = (slot: TrackedBunStatement): BunStatementLike => {
    if (closed) {
      return prepareNative(slot.sql);
    }
    if (slot.native !== null) {
      live.delete(slot);
      live.add(slot);
      return slot.native;
    }
    while (live.size >= MAX_LIVE_BUN_STATEMENTS) {
      const oldest = live.values().next().value;
      if (oldest === undefined) {
        break;
      }
      finalizeTracked(oldest);
    }
    const stmt = prepareNative(slot.sql);
    slot.native = stmt;
    live.add(slot);
    return stmt;
  };

  return {
    get inTransaction(): boolean {
      return raw.inTransaction;
    },
    exec(sql: string): unknown {
      return raw.exec(sql);
    },
    query(sql: string): SqliteStatementLike {
      const slot: TrackedBunStatement = { sql, native: null };
      ensureNative(slot);
      return {
        get(...params: unknown[]): unknown {
          return ensureNative(slot).get(...params);
        },
        all(...params: unknown[]): unknown[] {
          return ensureNative(slot).all(...params);
        },
        run(...params: unknown[]): { readonly changes: number | bigint } {
          return ensureNative(slot).run(...params);
        },
      };
    },
    close(): void {
      if (closed) {
        return;
      }
      closed = true;
      for (const slot of Array.from(live)) {
        finalizeTracked(slot);
      }
      live.clear();
      raw.close();
    },
  };
}

interface BunSqliteConstants {
  readonly SQLITE_OPEN_READONLY: number;
  readonly SQLITE_OPEN_URI: number;
}

type NodeDatabaseSyncCtor = new (
  path: string,
  options?: { readonly readOnly?: boolean; readonly open?: boolean },
) => {
  readonly isTransaction?: boolean;
  exec(sql: string): void;
  prepare(sql: string): {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { readonly changes: number | bigint };
  };
  close(): void;
};

let BunDatabaseClass: BunDatabaseCtor | null = null;
let bunSqliteConstants: BunSqliteConstants | null = null;
let NodeDatabaseSyncClass: NodeDatabaseSyncCtor | null = null;

if (IS_BUN) {
  const bunSqliteId = "bun:sqlite";
  const mod = (await import(bunSqliteId)) as unknown as {
    readonly Database: BunDatabaseCtor;
    readonly constants: BunSqliteConstants;
  };
  BunDatabaseClass = mod.Database;
  bunSqliteConstants = mod.constants;
} else {
  const nodeSqliteId = "node:sqlite";
  const mod = (await import(nodeSqliteId)) as unknown as {
    readonly DatabaseSync: NodeDatabaseSyncCtor;
  };
  NodeDatabaseSyncClass = mod.DatabaseSync;
}

function normalizeSqlParams(params: unknown[]): unknown[] {
  return params.map((p) => (p === undefined ? null : p));
}

export function assertSqliteFilesNotLinked(dbPath: string): void {
  if (dbPath === ":memory:") {
    return;
  }
  const paths = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`];
  for (let i = 0; i < paths.length; i += 1) {
    try {
      const st = lstatSync(paths[i]!);
      if (st.isSymbolicLink() || !st.isFile()) {
        throw new Error("sqlite.unsafe_path");
      }
    } catch (err) {
      if (err instanceof Error && err.message === "sqlite.unsafe_path") {
        throw err;
      }
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") {
        throw new Error("sqlite.unsafe_path");
      }
    }
  }
}

function inspectSideFile(
  filePath: string,
): { readonly exists: false } | { readonly exists: true; readonly isRegularZero: boolean } {
  try {
    const st = lstatSync(filePath);
    return {
      exists: true,
      isRegularZero: !st.isSymbolicLink() && st.isFile() && st.size === 0,
    };
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { exists: false };
    }
    return { exists: true, isRegularZero: false };
  }
}

export function walFramesWithoutIndex(dbPath: string): boolean {
  if (dbPath === ":memory:") {
    return false;
  }
  const walState = inspectSideFile(`${dbPath}-wal`);
  const shmState = inspectSideFile(`${dbPath}-shm`);
  return walState.exists && !walState.isRegularZero && !shmState.exists;
}

export function openSqliteDatabase(
  dbPath: string,
  options?: OpenSqliteOptions,
): SqliteDatabaseLike {
  assertSqliteFilesNotLinked(dbPath);
  const observerKey = dbPath === ":memory:" ? ":memory:" : resolve(dbPath);
  const hasObservers = (queryObserversByPath.get(observerKey)?.size ?? 0) > 0;
  let useImmutable = false;
  if (
    options?.readonly === true &&
    options?.snapshotWhenIdle === true &&
    dbPath !== ":memory:"
  ) {
    const walState = inspectSideFile(`${dbPath}-wal`);
    const shmState = inspectSideFile(`${dbPath}-shm`);
    const journalState = inspectSideFile(`${dbPath}-journal`);
    if (walState.exists && !walState.isRegularZero && !shmState.exists) {
      throw new Error("sqlite.wal_index_missing");
    }
    useImmutable = (!walState.exists || walState.isRegularZero) && !journalState.exists;
  }
  const openTarget = useImmutable
    ? `${pathToFileURL(resolve(dbPath)).href}?immutable=1`
    : dbPath;

  if (BunDatabaseClass) {
    if (useImmutable) {
      if (bunSqliteConstants === null) {
        throw new Error("sqlite.bun_constants_unavailable");
      }
      const uriReadOnlyFlags =
        bunSqliteConstants.SQLITE_OPEN_READONLY | bunSqliteConstants.SQLITE_OPEN_URI;
      const db = wrapBunDatabase(new BunDatabaseClass(openTarget, uriReadOnlyFlags));
      return hasObservers ? wrapWithQueryObservers(db, observerKey) : db;
    }
    const bunOptions =
      options !== undefined
        ? {
            ...(options.readonly !== undefined ? { readonly: options.readonly } : {}),
            ...(options.create !== undefined ? { create: options.create } : {}),
            ...(options.readwrite !== undefined ? { readwrite: options.readwrite } : {}),
          }
        : undefined;
    const db = wrapBunDatabase(new BunDatabaseClass(openTarget, bunOptions));
    return hasObservers ? wrapWithQueryObservers(db, observerKey) : db;
  }
  if (!NodeDatabaseSyncClass) {
    throw new Error("Neither bun:sqlite nor node:sqlite is available in this runtime.");
  }
  const raw = new NodeDatabaseSyncClass(openTarget, {
    readOnly: Boolean(options?.readonly),
  });
  let trackedInTx = false;
  const wrapped: SqliteDatabaseLike = {
    get inTransaction(): boolean {
      return typeof raw.isTransaction === "boolean" ? raw.isTransaction : trackedInTx;
    },
    exec(sql: string) {
      const upper = sql.trim().toUpperCase();
      const res = raw.exec(sql);
      if (upper.startsWith("BEGIN")) trackedInTx = true;
      else if (upper.startsWith("COMMIT") || upper.startsWith("ROLLBACK")) trackedInTx = false;
      return res;
    },
    query(sql: string): SqliteStatementLike {
      const stmt = raw.prepare(sql);
      return {
        get(...params: unknown[]): unknown {
          const row = stmt.get(...normalizeSqlParams(params));
          return row === undefined ? null : row;
        },
        all(...params: unknown[]): unknown[] {
          return stmt.all(...normalizeSqlParams(params));
        },
        run(...params: unknown[]): { readonly changes: number | bigint } {
          return stmt.run(...normalizeSqlParams(params));
        },
      };
    },
    close(): void {
      raw.close();
    },
  };
  return hasObservers ? wrapWithQueryObservers(wrapped, observerKey) : wrapped;
}
