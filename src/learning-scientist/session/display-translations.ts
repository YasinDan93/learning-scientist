// 0.7.1 display-translations.json validation, read, and atomic write helpers.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../cli/fs-write.ts";
import { containsSecretMarker } from "../release/leak-scan.ts";
import { openSqliteDatabase, type SqliteDatabaseLike } from "../store/sqlite-compat.ts";
import type { NoteLanguage } from "./recall-settings.ts";
import { MIGRATION_MARKER_NAME } from "./storage-locator.ts";

export const DISPLAY_TRANSLATIONS_FILENAME = "display-translations.json";
export const DISPLAY_TRANSLATIONS_LOCK_FILENAME = "display-translations.lock.sqlite";
export const DISPLAY_TRANSLATIONS_LOCK_FILES: readonly string[] = Object.freeze([
  DISPLAY_TRANSLATIONS_LOCK_FILENAME,
  `${DISPLAY_TRANSLATIONS_LOCK_FILENAME}-wal`,
  `${DISPLAY_TRANSLATIONS_LOCK_FILENAME}-shm`,
  `${DISPLAY_TRANSLATIONS_LOCK_FILENAME}-journal`,
]);
export const MAX_DISPLAY_TRANSLATIONS_BYTES = 4 * 1024 * 1024;
export const MAX_TRANSLATION_SUMMARY_CHARS = 1000;
export const MAX_TRANSLATION_CONDITIONS_CHARS = 500;
const DISPLAY_TRANSLATIONS_LOCK_TIMEOUT_MS = 5_000;

const SLEEP_ARRAY = new Int32Array(new SharedArrayBuffer(4));

function sleepSyncMs(ms: number): void {
  if (ms <= 0) return;
  Atomics.wait(SLEEP_ARRAY, 0, 0, ms);
}

function isLockDbBusyError(error: unknown): boolean {
  if (!error || typeof error !== "object") return false;
  const code = (error as { readonly code?: unknown }).code;
  const errno = (error as { readonly errno?: unknown }).errno;
  if (code === "SQLITE_BUSY" || code === "SQLITE_LOCKED" || errno === 5 || errno === 6) {
    return true;
  }
  const msg = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return (
    msg.includes("sqlite_busy") ||
    msg.includes("sqlite_locked") ||
    msg.includes("database is locked") ||
    msg.includes("database table is locked")
  );
}

function acquireTranslationLock(
  lockDb: SqliteDatabaseLike,
  deadline: number,
): "acquired" | "busy" | "error" {
  let backoffMs = 5;
  while (true) {
    try {
      lockDb.exec("BEGIN EXCLUSIVE;");
      const hasTable =
        lockDb
          .query("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'lock_meta'")
          .get() !== null;
      if (!hasTable) {
        lockDb.exec("CREATE TABLE IF NOT EXISTS lock_meta (id INTEGER PRIMARY KEY);");
        lockDb.exec("COMMIT;");
        lockDb.exec("BEGIN EXCLUSIVE;");
      }
      return "acquired";
    } catch (err: unknown) {
      try {
        if (lockDb.inTransaction) lockDb.exec("ROLLBACK;");
      } catch {
        // Ignore rollback failure on busy error.
      }
      if (!isLockDbBusyError(err)) {
        return "error";
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return "busy";
      }
      sleepSyncMs(Math.min(backoffMs, remaining));
      backoffMs = Math.min(backoffMs * 2, 50);
    }
  }
}

function releaseTranslationLock(lockDb: SqliteDatabaseLike): void {
  try {
    if (lockDb.inTransaction) {
      lockDb.exec("ROLLBACK;");
    }
  } catch {
    // Already rolled back.
  }
}

export type DisplayTranslationsLockResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly reason: "storage_unavailable" | "busy" | "unsafe_path" | "error" };

export function withDisplayTranslationsLock<T>(
  storageDir: string,
  fn: () => T,
  timeoutMs: number = DISPLAY_TRANSLATIONS_LOCK_TIMEOUT_MS,
): DisplayTranslationsLockResult<T> {
  try {
    const dirStat = lstatSync(storageDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, reason: "storage_unavailable" };
    }
  } catch {
    return { ok: false, reason: "storage_unavailable" };
  }

  const lockDbPath = join(storageDir, DISPLAY_TRANSLATIONS_LOCK_FILENAME);
  let lockDb: SqliteDatabaseLike;
  try {
    lockDb = openSqliteDatabase(lockDbPath, { create: true });
  } catch (err) {
    if (err instanceof Error && err.message === "sqlite.unsafe_path") {
      return { ok: false, reason: "unsafe_path" };
    }
    return { ok: false, reason: "error" };
  }

  try {
    try {
      lockDb.exec("PRAGMA busy_timeout = 0;");
    } catch (err) {
      return { ok: false, reason: isLockDbBusyError(err) ? "busy" : "error" };
    }

    const deadline = Date.now() + timeoutMs;
    const lockResult = acquireTranslationLock(lockDb, deadline);
    if (lockResult === "busy") {
      return { ok: false, reason: "busy" };
    }
    if (lockResult === "error") {
      return { ok: false, reason: "error" };
    }

    if (process.platform !== "win32") {
      try {
        chmodSync(lockDbPath, 0o600);
      } catch {
        // Non-POSIX filesystems may ignore chmod.
      }
    }

    try {
      return { ok: true, value: fn() };
    } finally {
      releaseTranslationLock(lockDb);
    }
  } finally {
    lockDb.close();
  }
}

export interface DisplayTranslationEntry {
  readonly summary?: string;
  readonly conditions?: string;
  readonly detail?: string;
}

export type RevisionTranslations = Readonly<Partial<Record<NoteLanguage, DisplayTranslationEntry>>>;

const FORBIDDEN_TEXT_MARKERS: readonly string[] = Object.freeze([
  "MEMORY_ENTRY_META_JSON:",
  "MEMORY_ENTRY_HEADER_JSON:",
]);

const FORBIDDEN_OBJECT_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasUnsafeControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

export function validateTranslationText(
  value: unknown,
  maxLen: number,
  requireTrimmed: boolean,
): string | null {
  if (typeof value !== "string" || value.length < 1 || value.length > maxLen) {
    return null;
  }
  const trimmed = value.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (requireTrimmed && trimmed !== value) {
    return null;
  }
  if (hasUnsafeControlChar(value)) {
    return null;
  }
  for (let i = 0; i < FORBIDDEN_TEXT_MARKERS.length; i += 1) {
    if (value.includes(FORBIDDEN_TEXT_MARKERS[i]!)) {
      return null;
    }
  }
  if (containsSecretMarker(value)) {
    return null;
  }
  return requireTrimmed ? value : trimmed;
}

type MutableTranslationTable = Record<string, Record<string, Record<string, unknown>>>;

type LoadSidecarResult =
  | { readonly ok: true; readonly exists: boolean; readonly translations: MutableTranslationTable }
  | { readonly ok: false; readonly warning: string };

function loadSidecarFile(storageDir: string): LoadSidecarResult {
  try {
    const dirStat = lstatSync(storageDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false, warning: "display_translations_storage_unavailable" };
    }
  } catch {
    return { ok: false, warning: "display_translations_storage_unavailable" };
  }

  const filePath = join(storageDir, DISPLAY_TRANSLATIONS_FILENAME);
  let fd: number | null = null;
  let rawBytes: Buffer;
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false, warning: "display_translations_not_regular_file" };
    }
    if (st.size > MAX_DISPLAY_TRANSLATIONS_BYTES) {
      return { ok: false, warning: "display_translations_too_large" };
    }
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    const fst = fstatSync(fd);
    if (!fst.isFile()) {
      return { ok: false, warning: "display_translations_not_regular_file" };
    }
    if (fst.size > MAX_DISPLAY_TRANSLATIONS_BYTES) {
      return { ok: false, warning: "display_translations_too_large" };
    }
    rawBytes = readFileSync(fd);
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { ok: true, exists: false, translations: {} };
    }
    if (code === "ELOOP") {
      return { ok: false, warning: "display_translations_not_regular_file" };
    }
    return { ok: false, warning: "display_translations_unreadable" };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  if (rawBytes.byteLength > MAX_DISPLAY_TRANSLATIONS_BYTES) {
    return { ok: false, warning: "display_translations_too_large" };
  }

  let rawText: string;
  try {
    rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes);
  } catch {
    return { ok: false, warning: "display_translations_corrupted" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { ok: false, warning: "display_translations_corrupted" };
  }

  if (!isPlainObject(parsed) || parsed.schema !== 1 || !isPlainObject(parsed.translations)) {
    return { ok: false, warning: "display_translations_corrupted" };
  }

  const cloned: MutableTranslationTable = {};
  const langs = Object.keys(parsed.translations);
  for (let i = 0; i < langs.length; i += 1) {
    const lang = langs[i]!;
    if (FORBIDDEN_OBJECT_KEYS.has(lang)) {
      return { ok: false, warning: "display_translations_corrupted" };
    }
    const rawLangTable: unknown = parsed.translations[lang];
    if (!isPlainObject(rawLangTable)) {
      return { ok: false, warning: "display_translations_corrupted" };
    }
    const langCopy: Record<string, Record<string, unknown>> = {};
    const revIds = Object.keys(rawLangTable);
    for (let j = 0; j < revIds.length; j += 1) {
      const revId = revIds[j]!;
      if (FORBIDDEN_OBJECT_KEYS.has(revId)) {
        return { ok: false, warning: "display_translations_corrupted" };
      }
      const rawEntry: unknown = rawLangTable[revId];
      if (!isPlainObject(rawEntry)) {
        return { ok: false, warning: "display_translations_corrupted" };
      }
      const entryCopy: Record<string, unknown> = {};
      const fields = Object.keys(rawEntry);
      for (let k = 0; k < fields.length; k += 1) {
        const field = fields[k]!;
        if (FORBIDDEN_OBJECT_KEYS.has(field)) {
          return { ok: false, warning: "display_translations_corrupted" };
        }
        const fieldVal: unknown = rawEntry[field];
        if (
          (field === "summary" || field === "conditions" || field === "detail") &&
          typeof fieldVal !== "string"
        ) {
          return { ok: false, warning: "display_translations_corrupted" };
        }
        entryCopy[field] = fieldVal;
      }
      langCopy[revId] = entryCopy;
    }
    cloned[lang] = langCopy;
  }

  return { ok: true, exists: true, translations: cloned };
}

export type ReadRevisionTranslationsResult =
  | { readonly ok: true; readonly translations: RevisionTranslations }
  | { readonly ok: false; readonly warning: string };

export function readRevisionTranslations(
  storageDir: string,
  revisionId: string,
): ReadRevisionTranslationsResult {
  const loaded = loadSidecarFile(storageDir);
  if (!loaded.ok) {
    return loaded;
  }
  if (!loaded.exists) {
    return { ok: true, translations: {} };
  }
  const out: Partial<Record<NoteLanguage, DisplayTranslationEntry>> = {};
  for (const lang of ["zh-CN", "zh-TW"] as const) {
    const langTable = loaded.translations[lang];
    const rawEntry = langTable !== undefined ? langTable[revisionId] : undefined;
    if (!isPlainObject(rawEntry)) {
      continue;
    }
    const summary = typeof rawEntry.summary === "string" ? rawEntry.summary : undefined;
    const conditions = typeof rawEntry.conditions === "string" ? rawEntry.conditions : undefined;
    const detail = typeof rawEntry.detail === "string" ? rawEntry.detail : undefined;
    if (summary !== undefined || conditions !== undefined || detail !== undefined) {
      out[lang] = {
        ...(summary !== undefined ? { summary } : {}),
        ...(conditions !== undefined ? { conditions } : {}),
        ...(detail !== undefined ? { detail } : {}),
      };
    }
  }
  return { ok: true, translations: out };
}

export type SaveDisplayTranslationsResult =
  | { readonly ok: true }
  | { readonly ok: false; readonly warning: string };

export function saveDisplayTranslations(
  storageDir: string,
  revisionId: string,
  entries: RevisionTranslations,
): SaveDisplayTranslationsResult {
  const langs = Object.keys(entries) as NoteLanguage[];
  if (langs.length === 0) {
    return { ok: true };
  }

  const prepared: Array<{ readonly lang: NoteLanguage; readonly entry: Record<string, string> }> =
    [];
  for (let i = 0; i < langs.length; i += 1) {
    const lang = langs[i]!;
    const entry = entries[lang];
    if (entry === undefined) {
      continue;
    }
    const cleanEntry: Record<string, string> = {};
    if (entry.summary !== undefined) cleanEntry.summary = entry.summary;
    if (entry.conditions !== undefined) cleanEntry.conditions = entry.conditions;
    if (entry.detail !== undefined) cleanEntry.detail = entry.detail;
    if (Object.keys(cleanEntry).length > 0) {
      prepared.push({ lang, entry: cleanEntry });
    }
  }
  if (prepared.length === 0) {
    return { ok: true };
  }

  const locked = withDisplayTranslationsLock<SaveDisplayTranslationsResult>(storageDir, () => {
    const markerPath = join(storageDir, MIGRATION_MARKER_NAME);
    try {
      lstatSync(markerPath);
      return { ok: false, warning: "display_translations_store_moved" };
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return { ok: false, warning: "display_translations_store_moved" };
      }
    }

    const loaded = loadSidecarFile(storageDir);
    if (!loaded.ok) {
      return loaded;
    }

    const nextTranslations = loaded.translations;
    for (let i = 0; i < prepared.length; i += 1) {
      const item = prepared[i]!;
      if (nextTranslations[item.lang] === undefined) {
        nextTranslations[item.lang] = {};
      }
      nextTranslations[item.lang]![revisionId] = item.entry;
    }

    const serialized = `${JSON.stringify({ schema: 1, translations: nextTranslations }, null, 2)}\n`;
    if (Buffer.byteLength(serialized, "utf8") > MAX_DISPLAY_TRANSLATIONS_BYTES) {
      return { ok: false, warning: "display_translations_too_large" };
    }

    const filePath = join(storageDir, DISPLAY_TRANSLATIONS_FILENAME);
    try {
      atomicWriteFile(filePath, serialized, 0o600);
      return { ok: true };
    } catch (err) {
      if (err instanceof Error && err.message === "target_not_regular") {
        return { ok: false, warning: "display_translations_not_regular_file" };
      }
      return { ok: false, warning: "display_translations_write_failed" };
    }
  });

  if (!locked.ok) {
    if (locked.reason === "storage_unavailable") {
      return { ok: false, warning: "display_translations_storage_unavailable" };
    }
    if (locked.reason === "busy") {
      return { ok: false, warning: "display_translations_busy" };
    }
    if (locked.reason === "unsafe_path") {
      return { ok: false, warning: "display_translations_not_regular_file" };
    }
    return { ok: false, warning: "display_translations_write_failed" };
  }
  return locked.value;
}
