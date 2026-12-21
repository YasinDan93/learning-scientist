// r11 M-a one-time workspace storage migration + CLI (Spec §3 M-0..M-5).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Never throws.

import { createHash, randomUUID } from "node:crypto";
import {
  chmodSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { openSqliteDatabase, type SqliteDatabaseLike } from "../store/sqlite-compat.ts";
import {
  DISPLAY_TRANSLATIONS_LOCK_FILES,
  withDisplayTranslationsLock,
} from "./display-translations.ts";
import {
  currentLearningStorageConfig,
  MIGRATION_MARKER_NAME,
  trustedStorageRoot,
  workspaceProjectNamespace,
} from "./storage-locator.ts";

export interface MigrateWorkspaceStorageInput { readonly workspace: string; readonly nowMs?: number }
export interface MigratedFileDigest { readonly name: string; readonly sha256: string }
export type MigrateWorkspaceStorageStatus = "migrated" | "adopted_empty" | "already_external" | "refused";
export interface MigrateWorkspaceStorageResult {
  readonly status: MigrateWorkspaceStorageStatus;
  readonly reason: string | null;
  readonly projectNamespace: string | null;
  readonly files: MigratedFileDigest[];
}

const TRANSLATION_LOCK_FILE_SET = new Set<string>(DISPLAY_TRANSLATIONS_LOCK_FILES);

const SKIP_FILES = new Set<string>([
  "notebook.sqlite-wal", "notebook.sqlite-shm",
  "m2-state.lock.sqlite", "m2-state.lock.sqlite-wal", "m2-state.lock.sqlite-shm",
  ...DISPLAY_TRANSLATIONS_LOCK_FILES,
  MIGRATION_MARKER_NAME,
]);

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}
function compareCodeUnit(a: string, b: string): number { return a < b ? -1 : a > b ? 1 : 0; }
function sha256Hex(data: Buffer): string { return createHash("sha256").update(data).digest("hex"); }
function refused(reason: string, projectNamespace: string | null): MigrateWorkspaceStorageResult {
  return { status: "refused", reason, projectNamespace, files: [] };
}

function lstatSafe(targetPath: string): {
  readonly exists: boolean; readonly code: string | null;
  readonly isSymlink: boolean; readonly isFile: boolean; readonly isDirectory: boolean;
  readonly mode: number;
} {
  try {
    const st = lstatSync(targetPath);
    return {
      exists: true, code: null,
      isSymlink: st.isSymbolicLink(), isFile: st.isFile(), isDirectory: st.isDirectory(),
      mode: st.mode & 0o777,
    };
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    return {
      exists: false, code: typeof code === "string" ? code : "UNKNOWN",
      isSymlink: false, isFile: false, isDirectory: false, mode: 0,
    };
  }
}

function writeMarkerIfMissing(legacyDir: string, markerPath: string, projectNamespace: string, migratedAt: number): void {
  if (lstatSafe(markerPath).exists) return;
  mkdirSync(legacyDir, { recursive: true });
  const payload = `${JSON.stringify({ schemaVersion: 1, storage: "external", projectNamespace, migratedAt })}\n`;
  writeFileSync(markerPath, payload, { encoding: "utf8", mode: 0o444 });
  chmodSync(markerPath, 0o444);
}

function readTableCounts(db: SqliteDatabaseLike): Map<string, number> {
  const rows = db
    .query("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
    .all() as Array<{ readonly name?: unknown }>;
  const counts = new Map<string, number>();
  for (const row of rows) {
    if (typeof row.name !== "string") throw new Error("invalid_table_name");
    const quoted = `"${row.name.split('"').join('""')}"`;
    const cRow = db.query(`SELECT COUNT(*) AS cnt FROM ${quoted}`).get() as { readonly cnt?: unknown } | null;
    if (!cRow || (typeof cRow.cnt !== "number" && typeof cRow.cnt !== "bigint")) throw new Error("invalid_row_count");
    counts.set(row.name, Number(cRow.cnt));
  }
  return counts;
}

function copyAndVerifySqlite(srcPath: string, dstPath: string): string {
  let srcDb: SqliteDatabaseLike;
  try {
    srcDb = openSqliteDatabase(srcPath, { readwrite: true, create: false });
  } catch {
    srcDb = openSqliteDatabase(srcPath, { readonly: true, create: false });
  }
  let srcCounts: Map<string, number>;
  try {
    const escapedDst = dstPath.split("'").join("''");
    srcDb.exec(`VACUUM INTO '${escapedDst}'`);
    srcCounts = readTableCounts(srcDb);
  } finally {
    srcDb.close();
  }

  const dstDb = openSqliteDatabase(dstPath, { readonly: true, create: false });
  try {
    const integrityRows = dstDb.query("PRAGMA integrity_check").all() as Array<Record<string, unknown>>;
    if (integrityRows.length !== 1 || Object.values(integrityRows[0]!)[0] !== "ok") {
      throw new Error("integrity_check_failed");
    }
    const dstCounts = readTableCounts(dstDb);
    if (dstCounts.size !== srcCounts.size) throw new Error("table_count_mismatch");
    for (const [tableName, expectedCount] of srcCounts.entries()) {
      if (dstCounts.get(tableName) !== expectedCount) throw new Error("row_count_mismatch");
    }
  } finally {
    dstDb.close();
  }

  chmodSync(dstPath, 0o600);
  return `sha256:${sha256Hex(readFileSync(dstPath))}`;
}

export function migrateWorkspaceStorage(input: MigrateWorkspaceStorageInput): MigrateWorkspaceStorageResult {
  try {
    // M-1 step 1: validate absolute existing workspace directory.
    if (
      !input ||
      typeof input.workspace !== "string" ||
      input.workspace.length === 0 ||
      hasControlChar(input.workspace) ||
      !isAbsolute(input.workspace)
    ) {
      return refused("invalid_workspace", null);
    }
    try {
      if (!statSync(input.workspace).isDirectory()) return refused("invalid_workspace", null);
    } catch {
      return refused("invalid_workspace", null);
    }

    const absWorkspace = resolve(input.workspace);
    const projectNamespace = workspaceProjectNamespace(absWorkspace);
    const legacyDir = join(absWorkspace, ".learning-scientist");
    const markerPath = join(legacyDir, MIGRATION_MARKER_NAME);
    const nowMs = typeof input.nowMs === "number" && Number.isFinite(input.nowMs) ? input.nowMs : Date.now();

    // M-1 step 2: validate trusted storage root.
    const trustedRoot = trustedStorageRoot(currentLearningStorageConfig(), absWorkspace);
    if (trustedRoot === null) return refused("storage_root_untrusted", projectNamespace);

    // M-1 step 3: existing external directory check.
    const workspacesDir = join(trustedRoot, "workspaces");
    const extDir = join(workspacesDir, projectNamespace);
    const extStat = lstatSafe(extDir);
    if (extStat.exists) {
      if (extStat.isSymlink || !extStat.isDirectory || realpathSync(extDir) !== extDir) {
        return refused("external_store_invalid", projectNamespace);
      }
      const existingLegacy = lstatSafe(legacyDir);
      if (existingLegacy.exists) {
        if (existingLegacy.isSymlink || !existingLegacy.isDirectory) {
          return refused("unexpected_entry", projectNamespace);
        }
      } else if (existingLegacy.code !== "ENOENT") {
        return refused("unexpected_entry", projectNamespace);
      }
      writeMarkerIfMissing(legacyDir, markerPath, projectNamespace, nowMs);
      return { status: "already_external", reason: null, projectNamespace, files: [] };
    }
    if (extStat.code !== "ENOENT" && extStat.code !== "ENOTDIR") {
      return refused("external_store_invalid", projectNamespace);
    }

    // M-1 step 4: marker present without external store -> fail closed.
    const markerStat = lstatSafe(markerPath);
    if (markerStat.exists || (markerStat.code !== "ENOENT" && markerStat.code !== "ENOTDIR")) {
      return refused("migrated_store_missing", projectNamespace);
    }

    // M-1 steps 5..10: when legacyDir exists, hold the translation lock from reading legacyDir
    // through writing the migration marker so translation writes cannot race with migration.
    const executeMigrationSteps = (legacyExists: boolean): MigrateWorkspaceStorageResult => {
      let legacyEntries: string[] = [];
      const preOpenModes = new Map<string, number>();
      if (legacyExists) {
        const extNow = lstatSafe(extDir);
        if (extNow.exists) {
          if (extNow.isSymlink || !extNow.isDirectory || realpathSync(extDir) !== extDir) {
            return refused("external_store_invalid", projectNamespace);
          }
          writeMarkerIfMissing(legacyDir, markerPath, projectNamespace, nowMs);
          return { status: "already_external", reason: null, projectNamespace, files: [] };
        }
        if (extNow.code !== "ENOENT" && extNow.code !== "ENOTDIR") {
          return refused("external_store_invalid", projectNamespace);
        }
        const markerNow = lstatSafe(markerPath);
        if (markerNow.exists || (markerNow.code !== "ENOENT" && markerNow.code !== "ENOTDIR")) {
          return refused("migrated_store_missing", projectNamespace);
        }
        if (lstatSafe(join(legacyDir, "m2-state.lock")).exists) return refused("workspace_busy", projectNamespace);
        legacyEntries = readdirSync(legacyDir).sort(compareCodeUnit);
        for (const name of legacyEntries) {
          const st = lstatSafe(join(legacyDir, name));
          if (!st.exists || st.isSymlink || !st.isFile) return refused("unexpected_entry", projectNamespace);
          preOpenModes.set(name, st.mode);
        }
      }

      const copyNames = legacyEntries.filter((name) => !SKIP_FILES.has(name));

      // M-1 step 7: ensure trustedRoot and workspaces/ exist with 0700.
      try {
        mkdirSync(workspacesDir, { recursive: true, mode: 0o700 });
        chmodSync(trustedRoot, 0o700);
        chmodSync(workspacesDir, 0o700);
        const wsDirStat = lstatSafe(workspacesDir);
        if (!wsDirStat.exists || wsDirStat.isSymlink || !wsDirStat.isDirectory) {
          return refused("storage_root_invalid", projectNamespace);
        }
      } catch {
        return refused("storage_root_invalid", projectNamespace);
      }

      // M-1 step 8: empty workspace adoption.
      if (copyNames.length === 0) {
        mkdirSync(extDir, { mode: 0o700 });
        chmodSync(extDir, 0o700);
        writeMarkerIfMissing(legacyDir, markerPath, projectNamespace, nowMs);
        return { status: "adopted_empty", reason: null, projectNamespace, files: [] };
      }

      // M-1 step 9: stage, verify sqlite + sha256, and atomic rename.
      const stagingDir = join(workspacesDir, `.staging-${projectNamespace}-${randomUUID().slice(0, 12)}`);
      const files: MigratedFileDigest[] = [];
      try {
        mkdirSync(stagingDir, { mode: 0o700 });
        for (const name of copyNames) {
          const srcPath = join(legacyDir, name);
          const dstPath = join(stagingDir, name);
          if (name === "notebook.sqlite") {
            files.push({ name, sha256: copyAndVerifySqlite(srcPath, dstPath) });
          } else {
            const srcBytes = readFileSync(srcPath);
            const srcHex = sha256Hex(srcBytes);
            writeFileSync(dstPath, srcBytes, { mode: 0o600 });
            chmodSync(dstPath, 0o600);
            const dstHex = sha256Hex(readFileSync(dstPath));
            if (dstHex !== srcHex) throw new Error("sha256_mismatch");
            files.push({ name, sha256: `sha256:${dstHex}` });
          }
        }
        chmodSync(stagingDir, 0o700);
        renameSync(stagingDir, extDir);
      } catch {
        try {
          rmSync(stagingDir, { recursive: true, force: true });
        } catch {
          // best-effort staging cleanup
        }
        return refused("verification_failed", projectNamespace);
      }

      // M-1 step 10: write marker and best-effort read-only chmod on old files (never wider than pre-open or current mode, strip write bits, S-4).
      writeMarkerIfMissing(legacyDir, markerPath, projectNamespace, nowMs);
      for (const [name, recordedMode] of preOpenModes.entries()) {
        if (name === MIGRATION_MARKER_NAME || TRANSLATION_LOCK_FILE_SET.has(name)) continue;
        try {
          const legacyFile = join(legacyDir, name);
          const st = lstatSafe(legacyFile);
          if (!st.exists || st.isSymlink || !st.isFile) continue;
          chmodSync(legacyFile, (recordedMode & st.mode) & 0o555);
        } catch {
          // best-effort read-only preservation
        }
      }
      return { status: "migrated", reason: null, projectNamespace, files };
    };

    const legacyStat = lstatSafe(legacyDir);
    if (legacyStat.exists) {
      if (legacyStat.isSymlink || !legacyStat.isDirectory) return refused("unexpected_entry", projectNamespace);
      const locked = withDisplayTranslationsLock(legacyDir, () => executeMigrationSteps(true));
      if (!locked.ok) {
        if (locked.reason === "busy") return refused("workspace_busy", projectNamespace);
        if (locked.reason === "unsafe_path" || locked.reason === "storage_unavailable") {
          return refused("unexpected_entry", projectNamespace);
        }
        if (locked.reason === "error") {
          return refused("translation_lock_unavailable", projectNamespace);
        }
        return refused("internal_error", projectNamespace);
      }
      return locked.value;
    }
    if (legacyStat.code !== "ENOENT") {
      return refused("unexpected_entry", projectNamespace);
    }
    return executeMigrationSteps(false);
  } catch {
    return refused("internal_error", null);
  }
}

export function runStorageMigrationCli(argv: readonly string[]): number {
  if (argv.length !== 2 || argv[0] !== "--workspace" || argv[1]!.length === 0) {
    process.stderr.write("Usage: bun src/learning-scientist/session/storage-migration.ts --workspace <absolute-path>\n");
    return 2;
  }
  const result = migrateWorkspaceStorage({ workspace: argv[1]! });
  process.stdout.write(`${JSON.stringify(result)}\n`);
  return result.status === "refused" ? 1 : 0;
}

const IS_DIRECT_CLI =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      process.argv[1].length > 0 &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (IS_DIRECT_CLI) {
  process.exitCode = runStorageMigrationCli(process.argv.slice(2));
}
