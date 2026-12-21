// 0.6.0 read-only recall settings parser and per-workspace resolver (Spec §8).
// Leaf session module shared by recall-pipeline, host hook runtimes, and UI settings.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { workspaceProjectNamespace } from "./storage-locator.ts";

export const MIN_RECALL_BUDGET_BYTES = 2000;
export const MAX_RECALL_BUDGET_BYTES = 16000;
export const MAX_UI_SETTINGS_BYTES = 65_536;

export type NoteLanguage = "zh-CN" | "zh-TW";
export const VALID_NOTE_LANGUAGES: readonly NoteLanguage[] = Object.freeze(["zh-CN", "zh-TW"]);
const VALID_NOTE_LANGUAGE_SET = new Set<string>(VALID_NOTE_LANGUAGES);

export function isValidNoteLanguages(value: unknown): value is readonly NoteLanguage[] {
  if (!Array.isArray(value)) {
    return false;
  }
  const seen = new Set<string>();
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== "string" || !VALID_NOTE_LANGUAGE_SET.has(item) || seen.has(item)) {
      return false;
    }
    seen.add(item);
  }
  return true;
}

export function parseStoredNoteLanguages(raw: Record<string, unknown>): readonly NoteLanguage[] {
  return isValidNoteLanguages(raw.noteLanguages) ? [...raw.noteLanguages] : [];
}

export function readNoteLanguages(lsHome: string): readonly NoteLanguage[] {
  try {
    if (typeof lsHome !== "string" || lsHome.length === 0) {
      return [];
    }
    const filePath = join(lsHome, "ui-settings.json");
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_UI_SETTINGS_BYTES) {
      return [];
    }
    const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!isPlainObject(raw)) {
      return [];
    }
    return parseStoredNoteLanguages(raw);
  } catch {
    return [];
  }
}

export interface ProjectRecallOverride {
  readonly recallBudgetBytes?: number;
  readonly tagTable?: boolean;
}

export interface ProjectRecallOverridePatch {
  readonly recallBudgetBytes?: number | null;
  readonly tagTable?: boolean | null;
}

export interface StoredRecallSettings {
  readonly recallBudgetBytes: number | null;
  readonly tagTable: boolean;
  readonly projects: Readonly<Record<string, ProjectRecallOverride>>;
}

export interface EffectiveRecallSettings {
  readonly recallBudgetBytes: number | null;
  readonly tagTable: boolean;
}

export const DEFAULT_EFFECTIVE_RECALL_SETTINGS: EffectiveRecallSettings = Object.freeze({
  recallBudgetBytes: null,
  tagTable: true,
});

const FORBIDDEN_PROJECT_KEYS = new Set<string>(["__proto__", "constructor", "prototype"]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function isValidRecallBudgetBytes(value: unknown): value is number {
  return (
    typeof value === "number" &&
    Number.isInteger(value) &&
    value >= MIN_RECALL_BUDGET_BYTES &&
    value <= MAX_RECALL_BUDGET_BYTES
  );
}

export function isValidProjectSettingsKey(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value.trim() === value &&
    !hasControlChar(value) &&
    !FORBIDDEN_PROJECT_KEYS.has(value)
  );
}

export function parseStoredRecallSettings(raw: Record<string, unknown>): StoredRecallSettings {
  const recallBudgetBytes = isValidRecallBudgetBytes(raw.recallBudgetBytes)
    ? raw.recallBudgetBytes
    : null;
  const tagTable = typeof raw.tagTable === "boolean" ? raw.tagTable : true;

  const projects: Record<string, ProjectRecallOverride> = {};
  if (isPlainObject(raw.projects)) {
    const ids = Object.keys(raw.projects);
    for (let i = 0; i < ids.length; i += 1) {
      const id = ids[i]!;
      if (!isValidProjectSettingsKey(id)) {
        continue;
      }
      const entry = raw.projects[id];
      if (!isPlainObject(entry)) {
        continue;
      }
      const projBudget = isValidRecallBudgetBytes(entry.recallBudgetBytes)
        ? entry.recallBudgetBytes
        : undefined;
      const projTagTable = typeof entry.tagTable === "boolean" ? entry.tagTable : undefined;
      if (projBudget !== undefined || projTagTable !== undefined) {
        projects[id] = {
          ...(projBudget !== undefined ? { recallBudgetBytes: projBudget } : {}),
          ...(projTagTable !== undefined ? { tagTable: projTagTable } : {}),
        };
      }
    }
  }

  return { recallBudgetBytes, tagTable, projects };
}

export function readRecallSettingsForWorkspace(
  lsHome: string,
  workspace: string,
): EffectiveRecallSettings {
  try {
    if (typeof lsHome !== "string" || lsHome.length === 0) {
      return DEFAULT_EFFECTIVE_RECALL_SETTINGS;
    }
    const filePath = join(lsHome, "ui-settings.json");
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_UI_SETTINGS_BYTES) {
      return DEFAULT_EFFECTIVE_RECALL_SETTINGS;
    }
    const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!isPlainObject(raw)) {
      return DEFAULT_EFFECTIVE_RECALL_SETTINGS;
    }

    const stored = parseStoredRecallSettings(raw);
    let override: ProjectRecallOverride | undefined;
    if (typeof workspace === "string" && workspace.length > 0) {
      const absWs = resolve(workspace);
      try {
        const realWs = realpathSync(absWs);
        const realNs = workspaceProjectNamespace(realWs);
        if (Object.prototype.hasOwnProperty.call(stored.projects, realNs)) {
          override = stored.projects[realNs];
        }
      } catch {
        // Fallback to resolved workspace namespace below.
      }
      if (override === undefined) {
        const rawNs = workspaceProjectNamespace(absWs);
        if (Object.prototype.hasOwnProperty.call(stored.projects, rawNs)) {
          override = stored.projects[rawNs];
        }
      }
    }

    return {
      recallBudgetBytes:
        override?.recallBudgetBytes !== undefined
          ? override.recallBudgetBytes
          : stored.recallBudgetBytes,
      tagTable: override?.tagTable !== undefined ? override.tagTable : stored.tagTable,
    };
  } catch {
    return DEFAULT_EFFECTIVE_RECALL_SETTINGS;
  }
}
