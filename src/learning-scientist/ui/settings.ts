// 0.6.0 local UI settings storage and validation (Spec §2, §4, §8).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { chmodSync, lstatSync, mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { atomicWriteFile } from "../cli/fs-write.ts";
import { AGENT_ENV_MARKERS } from "../cli/memory.ts";
import {
  isValidNoteLanguages,
  isValidProjectSettingsKey,
  isValidRecallBudgetBytes,
  MAX_UI_SETTINGS_BYTES,
  parseStoredNoteLanguages,
  parseStoredRecallSettings,
  type NoteLanguage,
  type ProjectRecallOverride,
  type ProjectRecallOverridePatch,
} from "../session/recall-settings.ts";

export type UiLanguage = "system" | "zh-CN" | "zh-TW" | "en";
export type UiTheme = "system" | "light" | "dark";
export type UiHomePage = "records" | "notes";
export type { NoteLanguage, ProjectRecallOverride, ProjectRecallOverridePatch };

export interface UiSettings {
  readonly language: UiLanguage;
  readonly theme: UiTheme;
  readonly homePage: UiHomePage;
  readonly openLastProject: boolean;
  readonly lastProject: string | null;
  readonly recallBudgetBytes: number | null;
  readonly tagTable: boolean;
  readonly noteLanguages: readonly NoteLanguage[];
  readonly projects: Readonly<Record<string, ProjectRecallOverride>>;
}

export interface UiSettingsPatch {
  readonly language?: UiLanguage;
  readonly theme?: UiTheme;
  readonly homePage?: UiHomePage;
  readonly openLastProject?: boolean;
  readonly lastProject?: string | null;
  readonly recallBudgetBytes?: number | null;
  readonly tagTable?: boolean;
  readonly noteLanguages?: readonly NoteLanguage[];
  readonly projects?: Readonly<Record<string, ProjectRecallOverridePatch>>;
}

export const DEFAULT_UI_SETTINGS: UiSettings = Object.freeze({
  language: "system",
  theme: "system",
  homePage: "records",
  openLastProject: false,
  lastProject: null,
  recallBudgetBytes: null,
  tagTable: true,
  noteLanguages: Object.freeze([]),
  projects: Object.freeze({}),
});

const VALID_LANGUAGES = new Set<string>(["system", "zh-CN", "zh-TW", "en"]);
const VALID_THEMES = new Set<string>(["system", "light", "dark"]);
const VALID_HOME_PAGES = new Set<string>(["records", "notes"]);
const ALLOWED_SETTINGS_KEYS = new Set<string>([
  "language",
  "theme",
  "homePage",
  "openLastProject",
  "lastProject",
  "recallBudgetBytes",
  "tagTable",
  "noteLanguages",
  "projects",
]);
const ALLOWED_PROJECT_OVERRIDE_KEYS = new Set<string>(["recallBudgetBytes", "tagTable"]);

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

function cloneDefaultUiSettings(): UiSettings {
  return {
    language: DEFAULT_UI_SETTINGS.language,
    theme: DEFAULT_UI_SETTINGS.theme,
    homePage: DEFAULT_UI_SETTINGS.homePage,
    openLastProject: DEFAULT_UI_SETTINGS.openLastProject,
    lastProject: DEFAULT_UI_SETTINGS.lastProject,
    recallBudgetBytes: DEFAULT_UI_SETTINGS.recallBudgetBytes,
    tagTable: DEFAULT_UI_SETTINGS.tagTable,
    noteLanguages: [],
    projects: {},
  };
}

export function isAgentEnvironment(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  for (let i = 0; i < AGENT_ENV_MARKERS.length; i += 1) {
    const key = AGENT_ENV_MARKERS[i]!;
    const val = env[key];
    if (typeof val === "string" && val.length > 0) {
      return true;
    }
  }
  return false;
}

export function uiSettingsPathFor(lsHome: string): string {
  return join(lsHome, "ui-settings.json");
}

function isValidLastProject(value: unknown): value is string | null {
  if (value === null) {
    return true;
  }
  return (
    typeof value === "string" &&
    value.length > 0 &&
    value.length <= 128 &&
    value.trim() === value &&
    !hasControlChar(value)
  );
}

export function readUiSettings(lsHome: string): UiSettings {
  const filePath = uiSettingsPathFor(lsHome);
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_UI_SETTINGS_BYTES) {
      return cloneDefaultUiSettings();
    }
    const raw: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    if (!isPlainObject(raw)) {
      return cloneDefaultUiSettings();
    }
    const language =
      typeof raw.language === "string" && VALID_LANGUAGES.has(raw.language)
        ? (raw.language as UiLanguage)
        : DEFAULT_UI_SETTINGS.language;
    const theme =
      typeof raw.theme === "string" && VALID_THEMES.has(raw.theme)
        ? (raw.theme as UiTheme)
        : DEFAULT_UI_SETTINGS.theme;
    const homePage =
      typeof raw.homePage === "string" && VALID_HOME_PAGES.has(raw.homePage)
        ? (raw.homePage as UiHomePage)
        : DEFAULT_UI_SETTINGS.homePage;
    const openLastProject =
      typeof raw.openLastProject === "boolean"
        ? raw.openLastProject
        : DEFAULT_UI_SETTINGS.openLastProject;
    const lastProject = isValidLastProject(raw.lastProject)
      ? raw.lastProject
      : DEFAULT_UI_SETTINGS.lastProject;
    const recall = parseStoredRecallSettings(raw);
    const noteLanguages = parseStoredNoteLanguages(raw);
    return {
      language,
      theme,
      homePage,
      openLastProject,
      lastProject,
      recallBudgetBytes: recall.recallBudgetBytes,
      tagTable: recall.tagTable,
      noteLanguages,
      projects: recall.projects,
    };
  } catch {
    return cloneDefaultUiSettings();
  }
}

export type ValidateUiSettingsPatchResult =
  | { readonly ok: true; readonly patch: UiSettingsPatch }
  | { readonly ok: false; readonly error: string };

export function validateUiSettingsPatch(raw: unknown): ValidateUiSettingsPatchResult {
  if (!isPlainObject(raw)) {
    return { ok: false, error: "settings_must_be_object" };
  }
  const keys = Object.keys(raw);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    if (!ALLOWED_SETTINGS_KEYS.has(key)) {
      return { ok: false, error: `unknown_setting:${key}` };
    }
  }

  let language: UiLanguage | undefined;
  let theme: UiTheme | undefined;
  let homePage: UiHomePage | undefined;
  let openLastProject: boolean | undefined;
  let lastProject: string | null | undefined;
  let recallBudgetBytes: number | null | undefined;
  let tagTable: boolean | undefined;
  let noteLanguages: readonly NoteLanguage[] | undefined;
  let projects: Record<string, ProjectRecallOverridePatch> | undefined;

  if (Object.prototype.hasOwnProperty.call(raw, "language")) {
    if (typeof raw.language !== "string" || !VALID_LANGUAGES.has(raw.language)) {
      return { ok: false, error: "invalid_language" };
    }
    language = raw.language as UiLanguage;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "theme")) {
    if (typeof raw.theme !== "string" || !VALID_THEMES.has(raw.theme)) {
      return { ok: false, error: "invalid_theme" };
    }
    theme = raw.theme as UiTheme;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "homePage")) {
    if (typeof raw.homePage !== "string" || !VALID_HOME_PAGES.has(raw.homePage)) {
      return { ok: false, error: "invalid_homePage" };
    }
    homePage = raw.homePage as UiHomePage;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "openLastProject")) {
    if (typeof raw.openLastProject !== "boolean") {
      return { ok: false, error: "invalid_openLastProject" };
    }
    openLastProject = raw.openLastProject;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "lastProject")) {
    if (!isValidLastProject(raw.lastProject)) {
      return { ok: false, error: "invalid_lastProject" };
    }
    lastProject = raw.lastProject;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "recallBudgetBytes")) {
    if (raw.recallBudgetBytes !== null && !isValidRecallBudgetBytes(raw.recallBudgetBytes)) {
      return { ok: false, error: "invalid_recallBudgetBytes" };
    }
    recallBudgetBytes = raw.recallBudgetBytes;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "tagTable")) {
    if (typeof raw.tagTable !== "boolean") {
      return { ok: false, error: "invalid_tagTable" };
    }
    tagTable = raw.tagTable;
  }
  if (Object.prototype.hasOwnProperty.call(raw, "noteLanguages")) {
    if (!isValidNoteLanguages(raw.noteLanguages)) {
      return { ok: false, error: "invalid_noteLanguages" };
    }
    noteLanguages = [...raw.noteLanguages];
  }
  if (Object.prototype.hasOwnProperty.call(raw, "projects")) {
    if (!isPlainObject(raw.projects)) {
      return { ok: false, error: "invalid_projects" };
    }
    const parsedProjects: Record<string, ProjectRecallOverridePatch> = {};
    const projectIds = Object.keys(raw.projects);
    for (let i = 0; i < projectIds.length; i += 1) {
      const projId = projectIds[i]!;
      if (!isValidProjectSettingsKey(projId)) {
        return { ok: false, error: "invalid_project_id" };
      }
      const rawEntry = raw.projects[projId];
      if (!isPlainObject(rawEntry)) {
        return { ok: false, error: "invalid_project_override" };
      }
      const entryKeys = Object.keys(rawEntry);
      for (let j = 0; j < entryKeys.length; j += 1) {
        const entryKey = entryKeys[j]!;
        if (!ALLOWED_PROJECT_OVERRIDE_KEYS.has(entryKey)) {
          return { ok: false, error: `unknown_project_setting:${entryKey}` };
        }
      }
      let projBudget: number | null | undefined;
      let projTagTable: boolean | null | undefined;
      if (Object.prototype.hasOwnProperty.call(rawEntry, "recallBudgetBytes")) {
        if (
          rawEntry.recallBudgetBytes !== null &&
          !isValidRecallBudgetBytes(rawEntry.recallBudgetBytes)
        ) {
          return { ok: false, error: "invalid_project_recallBudgetBytes" };
        }
        projBudget = rawEntry.recallBudgetBytes;
      }
      if (Object.prototype.hasOwnProperty.call(rawEntry, "tagTable")) {
        if (rawEntry.tagTable !== null && typeof rawEntry.tagTable !== "boolean") {
          return { ok: false, error: "invalid_project_tagTable" };
        }
        projTagTable = rawEntry.tagTable;
      }
      parsedProjects[projId] = {
        ...(projBudget !== undefined ? { recallBudgetBytes: projBudget } : {}),
        ...(projTagTable !== undefined ? { tagTable: projTagTable } : {}),
      };
    }
    projects = parsedProjects;
  }

  return {
    ok: true,
    patch: {
      ...(language !== undefined ? { language } : {}),
      ...(theme !== undefined ? { theme } : {}),
      ...(homePage !== undefined ? { homePage } : {}),
      ...(openLastProject !== undefined ? { openLastProject } : {}),
      ...(lastProject !== undefined ? { lastProject } : {}),
      ...(recallBudgetBytes !== undefined ? { recallBudgetBytes } : {}),
      ...(tagTable !== undefined ? { tagTable } : {}),
      ...(noteLanguages !== undefined ? { noteLanguages } : {}),
      ...(projects !== undefined ? { projects } : {}),
    },
  };
}

export const SETTINGS_TOO_LARGE_ERROR = "settings_file_too_large";

export function writeUiSettings(lsHome: string, patch: UiSettingsPatch): UiSettings {
  const current = readUiSettings(lsHome);
  const nextProjects: Record<string, ProjectRecallOverride> = {};
  const existingIds = Object.keys(current.projects);
  for (let i = 0; i < existingIds.length; i += 1) {
    const id = existingIds[i]!;
    const cur = current.projects[id];
    if (cur !== undefined) {
      nextProjects[id] = { ...cur };
    }
  }
  if (patch.projects !== undefined) {
    const patchIds = Object.keys(patch.projects);
    for (let i = 0; i < patchIds.length; i += 1) {
      const id = patchIds[i]!;
      const p = patch.projects[id]!;
      const prev = nextProjects[id];
      let nextBudget: number | undefined = prev?.recallBudgetBytes;
      let nextTagTable: boolean | undefined = prev?.tagTable;
      if (Object.prototype.hasOwnProperty.call(p, "recallBudgetBytes")) {
        nextBudget = p.recallBudgetBytes === null ? undefined : p.recallBudgetBytes;
      }
      if (Object.prototype.hasOwnProperty.call(p, "tagTable")) {
        nextTagTable = p.tagTable === null ? undefined : p.tagTable;
      }
      if (nextBudget === undefined && nextTagTable === undefined) {
        delete nextProjects[id];
      } else {
        nextProjects[id] = {
          ...(nextBudget !== undefined ? { recallBudgetBytes: nextBudget } : {}),
          ...(nextTagTable !== undefined ? { tagTable: nextTagTable } : {}),
        };
      }
    }
  }

  const next: UiSettings = {
    language: patch.language !== undefined ? patch.language : current.language,
    theme: patch.theme !== undefined ? patch.theme : current.theme,
    homePage: patch.homePage !== undefined ? patch.homePage : current.homePage,
    openLastProject:
      patch.openLastProject !== undefined ? patch.openLastProject : current.openLastProject,
    lastProject: patch.lastProject !== undefined ? patch.lastProject : current.lastProject,
    recallBudgetBytes:
      patch.recallBudgetBytes !== undefined
        ? patch.recallBudgetBytes
        : current.recallBudgetBytes,
    tagTable: patch.tagTable !== undefined ? patch.tagTable : current.tagTable,
    noteLanguages:
      patch.noteLanguages !== undefined
        ? isValidNoteLanguages(patch.noteLanguages)
          ? [...patch.noteLanguages]
          : []
        : [...current.noteLanguages],
    projects: nextProjects,
  };

  const serialized = `${JSON.stringify(next, null, 2)}\n`;
  if (Buffer.byteLength(serialized, "utf8") > MAX_UI_SETTINGS_BYTES) {
    throw new Error(SETTINGS_TOO_LARGE_ERROR);
  }

  try {
    const dirStat = lstatSync(lsHome);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      throw new Error("ls_home_not_directory");
    }
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
    mkdirSync(lsHome, { recursive: true, mode: 0o700 });
    if (process.platform !== "win32") {
      try {
        chmodSync(lsHome, 0o700);
      } catch {
        // Best-effort directory permission hardening.
      }
    }
  }

  const filePath = uiSettingsPathFor(lsHome);
  atomicWriteFile(filePath, serialized, 0o600);
  return next;
}
