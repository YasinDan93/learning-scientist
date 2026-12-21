// 0.6.0 local UI strictly read-only data queries, project discovery, health, and report.
// Never creates files, never writes delivery receipts, never upgrades old SQLite schemas.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import {
  accessSync,
  constants,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { findRegisteredHostCommand, findRegisteredOpencodeBinary } from "../cli/host-config.ts";
import { knownOwnedHookCommands } from "../cli/install.ts";
import {
  auditLogPathFor,
  buildHookMarker,
  extractBinaryFromCommand,
  hookConfigPathFor,
  mcpConfigPathFor,
  resolveHostConfigPath,
  resolveLearningHome,
  resolveUserHome,
  shellQuotePath,
  SUPPORTED_HOSTS,
  type SupportedHost,
} from "../cli/paths.ts";
import { MEMORY_ENTRY_META_MARKER } from "../core/entry-taxonomy.ts";
import { trustTierPrecedence } from "../core/trust-tier.ts";
import { loadAgyHookConfig } from "../host/agy/hook-entry.ts";
import { assessAgyVersion } from "../host/agy/version-matrix.ts";
import { loadClaudeHookConfig } from "../host/claude-code/hook-entry.ts";
import { assessClaudeCodeVersion } from "../host/claude-code/version-matrix.ts";
import { loadCodexHookConfig } from "../host/codex/hook-entry.ts";
import {
  defaultForbiddenRoots,
  hasControlChar,
  isNonEmptyAbsolutePath,
} from "../host/codex/trusted-paths.ts";
import { assessCodexVersion } from "../host/codex/version-matrix.ts";
import { loadOpencodeHookConfig } from "../host/opencode/hook-entry.ts";
import { loadLearningMcpConfig } from "../mcp/config.ts";
import { SERVER_VERSION } from "../mcp/server.ts";
import {
  resolveLearningStorage,
  withLearningStorage,
  workspaceProjectNamespace,
} from "../session/storage-locator.ts";
import { walFramesWithoutIndex } from "../store/sqlite-compat.ts";
import { SqliteScientistRepository } from "../store/sqlite-repository.ts";
import type {
  DeliveryReceiptRecord,
  GrantRecord,
  NoteRevisionRecord,
  RecallLifecycleRecord,
} from "../store/types.ts";

export type ProjectStatus = "ok" | "blank" | "revoked" | "unavailable";

export interface UiContext {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly userHome: string;
  readonly lsHome: string;
  readonly forbiddenRoots: readonly string[];
  readonly now: () => number;
  readonly platform: string;
  readonly copyableCommands: boolean;
  readonly program: readonly string[];
}

export interface ProjectSummary {
  readonly id: string;
  readonly name: string;
  readonly path: string;
  readonly noteCount: number;
  readonly pendingCount: number;
  readonly lastActivity: string | null;
  readonly status: ProjectStatus;
}

export interface DiscoveredProject {
  readonly id: string;
  readonly name: string;
  readonly path: string;
}

export interface UiNoteTranslation {
  readonly summary?: string;
  readonly detail?: string;
  readonly conditions?: string;
}

export interface UiNoteListItem {
  readonly claimKey: string;
  readonly revisionId: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly trust: string;
  readonly validity: string;
  readonly updatedAt: string;
  readonly uses: number;
  readonly translation?: UiNoteTranslation;
}

export interface UiTagCount {
  readonly tag: string;
  readonly count: number;
}

export interface UiNoteHistoryItem {
  readonly revisionId: string;
  readonly summary: string;
  readonly createdAt: string;
  readonly current: boolean;
}

export interface UiNoteLinkItem {
  readonly kind: string;
  readonly claimKey: string;
}

export interface UiNoteCorrectionItem {
  readonly correctionId: string;
  readonly revisionId: string;
  readonly field: string;
  readonly originalText: string | null;
  readonly correctedText: string;
  readonly reason: string;
  readonly correctedBy: string | null;
  readonly correctedAt: string;
}

export interface UiNoteSourceItem {
  readonly kind: string;
  readonly pointer: string;
}

export interface UiNoteDetail extends UiNoteListItem {
  readonly detail: string;
  readonly conditions: string;
  readonly history: readonly UiNoteHistoryItem[];
  readonly links: readonly UiNoteLinkItem[];
  readonly corrections: readonly UiNoteCorrectionItem[];
  readonly sources: readonly UiNoteSourceItem[];
}

export type RecallVia = "cli" | "mcp" | "claude-code" | "codex" | "agy" | "opencode" | "unknown";

export interface UiRecallRecordNote {
  readonly claimKey: string;
  readonly revisionId: string;
  readonly summary: string;
}

export interface UiRecallRecord {
  readonly deliveryId: string;
  readonly createdAt: string;
  readonly via: RecallVia;
  readonly usedBytes: number | null;
  readonly omittedCount: number | null;
  readonly notes: readonly UiRecallRecordNote[];
}

export interface UiPendingProposal {
  readonly id: string;
  readonly claimKey: string;
  readonly summary: string;
  readonly conditions: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
  readonly commands: {
    readonly confirm: string;
    readonly reject: string;
  } | null;
  readonly args: {
    readonly confirm: readonly string[];
    readonly reject: readonly string[];
  };
}

export interface UiPendingConflict {
  readonly claimKey: string;
  readonly count: number;
  readonly summaries: readonly string[];
}

export interface UiHostHealth {
  readonly host: "claude-code" | "codex" | "agy" | "opencode";
  readonly installed: boolean;
  readonly hooks: boolean;
  readonly mcp: boolean | null;
  readonly rules: boolean;
  readonly lastDelivery: string | null;
  readonly fix: string | null;
  readonly recentRefusals?: readonly { readonly ts: string; readonly reason: string }[];
}

export interface UiDoctorEntry {
  readonly host: SupportedHost;
  readonly workspace: string | null;
  readonly hookConfigPath: string;
  readonly configValid: boolean;
  readonly hostVersion: string | null;
  readonly versionSupported: boolean;
  readonly registered: boolean;
  readonly binary: "ok" | "missing" | "not_executable" | "unknown";
  readonly authorization:
    | "ok"
    | "blank"
    | "revoked"
    | "principal_mismatch"
    | "schema_outdated"
    | "wal_index_missing"
    | "unavailable"
    | "unknown";
}

export interface UiHealthResponse {
  readonly status: ProjectStatus;
  readonly serverConfig: boolean;
  readonly hosts: readonly UiHostHealth[];
  readonly doctor: {
    readonly ok: boolean;
    readonly entries: readonly UiDoctorEntry[];
  };
  readonly selfcheck: {
    readonly ok: boolean;
    readonly noteCount: number;
    readonly reason?: string;
  };
}

type ReadOnlyProjectHandle =
  | {
      readonly status: "ok";
      readonly projectNamespace: string;
      readonly storageDir: string;
      readonly grant: GrantRecord;
      readonly repo: SqliteScientistRepository;
      close(): void;
    }
  | {
      readonly status: "blank";
      readonly projectNamespace: string;
      readonly storageDir: string;
    }
  | {
      readonly status: "revoked";
      readonly projectNamespace: string;
      readonly storageDir: string;
      readonly grantPrincipal: string;
      readonly reason: string;
    }
  | {
      readonly status: "unavailable";
      readonly projectNamespace: string;
      readonly storageDir: string | null;
      readonly reason: string;
    };

const MAX_TRANSLATION_FILE_BYTES = 4 * 1024 * 1024;
const MAX_RECORDS = 200;
const RULES_OPEN_MARKER = "<!-- >>> learning-scientist -->";
const RULES_HEADER_FALLBACK = "## Learning Scientist (MCP: learning-scientist)";

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function stripEntryMetaMarker(detail: string): string {
  const idx = detail.indexOf(MEMORY_ENTRY_META_MARKER);
  return idx >= 0 ? detail.slice(0, idx) : detail;
}

function resolveDirRealpath(rawPath: unknown): string | null {
  if (!isNonEmptyAbsolutePath(rawPath)) {
    return null;
  }
  try {
    const real = realpathSync(rawPath);
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

function isEqualOrWithin(target: string, root: string): boolean {
  const rel = relative(root, target);
  if (rel === "") {
    return true;
  }
  if (isAbsolute(rel)) {
    return false;
  }
  return rel.split(sep)[0] !== "..";
}

function readRawJsonObject(filePath: string, maxBytes = 65_536): Record<string, unknown> | null {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > maxBytes) {
      return null;
    }
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isBunVirtualFsPath(filePath: string): boolean {
  return (
    filePath.startsWith("/$bunfs/") ||
    filePath.includes("/$bunfs/") ||
    filePath.includes("\\$bunfs\\") ||
    filePath.includes("/~BUN/") ||
    filePath.includes("\\~BUN\\")
  );
}

export function resolveDefaultProgram(): readonly string[] {
  try {
    const selfFile = fileURLToPath(import.meta.url);
    if (!isBunVirtualFsPath(selfFile)) {
      const cliMainPath = resolve(dirname(selfFile), "../cli/main.ts");
      if (
        resolve(cliMainPath) !== resolve(process.execPath) &&
        statSync(cliMainPath).isFile()
      ) {
        return [process.execPath, cliMainPath];
      }
    }
  } catch {
    // Compiled binary or non-file module URL: invoke process.execPath directly.
  }
  return [process.execPath];
}

export function createUiContext(input: {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly platform?: string;
  readonly program?: readonly string[];
}): UiContext {
  const userHome = resolveUserHome(input.env);
  const lsHome = resolveLearningHome(input.env, userHome);
  const forbiddenRoots =
    input.forbiddenRoots !== undefined
      ? [...input.forbiddenRoots]
      : [...defaultForbiddenRoots(input.env)];
  const platform = input.platform ?? process.platform;
  const program =
    input.program !== undefined && input.program.length > 0
      ? [...input.program]
      : [...resolveDefaultProgram()];
  return {
    env: input.env,
    cwd: input.cwd,
    userHome,
    lsHome,
    forbiddenRoots,
    now: input.now ?? (() => Date.now()),
    platform,
    copyableCommands: platform !== "win32",
    program,
  };
}

/**
 * Strictly read-only notebook opener for 0.6.0 UI:
 * - Never creates directories or files
 * - Never writes session or receipt metadata
 * - Never upgrades old SQLite schema versions (any schema mismatch -> status: "unavailable")
 */
function openProjectReadOnly(
  ctx: UiContext,
  workspacePath: string,
  storageRootOverride?: string,
): ReadOnlyProjectHandle {
  const effectiveRoot = storageRootOverride ?? ctx.lsHome;
  const nowMs = ctx.now();
  return withLearningStorage({ root: effectiveRoot, forbiddenRoots: ctx.forbiddenRoots }, () => {
    const absWorkspace = resolve(workspacePath);
    const resolvedStorage = resolveLearningStorage(absWorkspace);
    if (resolvedStorage.mode === "unavailable") {
      return {
        status: "unavailable",
        projectNamespace: resolvedStorage.projectNamespace,
        storageDir: null,
        reason: resolvedStorage.reason,
      };
    }
    const projectNamespace = resolvedStorage.projectNamespace;
    const dbPath = join(resolvedStorage.dir, "notebook.sqlite");
    try {
      const st = lstatSync(dbPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return {
          status: "unavailable",
          projectNamespace,
          storageDir: resolvedStorage.dir,
          reason: "sqlite.unsafe_path",
        };
      }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code === "ENOENT") {
        return { status: "blank", projectNamespace, storageDir: resolvedStorage.dir };
      }
      return {
        status: "unavailable",
        projectNamespace,
        storageDir: resolvedStorage.dir,
        reason: "storage_stat_failed",
      };
    }

    if (walFramesWithoutIndex(dbPath)) {
      return {
        status: "unavailable",
        projectNamespace,
        storageDir: resolvedStorage.dir,
        reason: "sqlite.wal_index_missing",
      };
    }

    let repo: SqliteScientistRepository;
    try {
      repo = new SqliteScientistRepository({ dbPath, readOnly: true });
    } catch (err) {
      const reason = err instanceof Error ? err.message : "storage_open_failed";
      const mappedReason = reason.startsWith("sqlite.read_only_schema_mismatch:")
        ? "notebook_schema_outdated"
        : reason;
      return {
        status: "unavailable",
        projectNamespace,
        storageDir: resolvedStorage.dir,
        reason: mappedReason,
      };
    }

    try {
      const grantId = `grant-${projectNamespace}`;
      const grant = repo.getGrant(grantId);
      if (!grant) {
        repo.close();
        return { status: "blank", projectNamespace, storageDir: resolvedStorage.dir };
      }
      if (
        grant.state !== "active" ||
        !repo.isSourceGrantActive(grant.grantId, grant.generation, nowMs, { projectNamespace })
      ) {
        repo.close();
        return {
          status: "revoked",
          projectNamespace,
          storageDir: resolvedStorage.dir,
          grantPrincipal: grant.principal,
          reason: grant.state !== "active" ? "grant_revoked" : "grant_expired",
        };
      }
      return {
        status: "ok",
        projectNamespace,
        storageDir: resolvedStorage.dir,
        grant,
        repo,
        close() {
          repo.close();
        },
      };
    } catch (err) {
      try {
        repo.close();
      } catch {
        // Ignore close error.
      }
      const reason = err instanceof Error ? err.message : "storage_read_failed";
      return {
        status: "unavailable",
        projectNamespace,
        storageDir: resolvedStorage.dir,
        reason,
      };
    }
  });
}

function parseHookConfigFileName(name: string): SupportedHost | null {
  if (!name.endsWith(".json")) {
    return null;
  }
  for (let i = 0; i < SUPPORTED_HOSTS.length; i += 1) {
    const host = SUPPORTED_HOSTS[i]!;
    if (name.startsWith(`${host}-proj-`)) {
      return host;
    }
  }
  return null;
}

function collectMcpWorkspaceRealPaths(ctx: UiContext): Set<string> {
  const out = new Set<string>();
  const mcpPath = mcpConfigPathFor(ctx.lsHome);
  const loaded = loadLearningMcpConfig(mcpPath, ctx.forbiddenRoots, ctx.env);
  if (loaded.ok) {
    for (let i = 0; i < loaded.config.workspaces.length; i += 1) {
      out.add(loaded.config.workspaces[i]!.realPath);
    }
    return out;
  }
  // Safe read-only fallback if one stale workspace invalidated loadLearningMcpConfig.
  const raw = readRawJsonObject(mcpPath);
  if (raw !== null && Array.isArray(raw.workspaces)) {
    for (let i = 0; i < raw.workspaces.length; i += 1) {
      const item = raw.workspaces[i];
      if (!isPlainObject(item)) continue;
      const real = resolveDirRealpath(item.path);
      if (real !== null) {
        out.add(real);
      }
    }
  }
  return out;
}

function collectHookWorkspaceRealPaths(ctx: UiContext): Set<string> {
  const out = new Set<string>();
  const configDir = join(ctx.lsHome, "config");
  let names: string[] = [];
  try {
    const st = lstatSync(configDir);
    if (!st.isSymbolicLink() && st.isDirectory()) {
      names = readdirSync(configDir).sort(compareCodeUnit);
    }
  } catch {
    return out;
  }

  for (let i = 0; i < names.length; i += 1) {
    const name = names[i]!;
    const host = parseHookConfigFileName(name);
    if (host === null) continue;
    const cfgPath = join(configDir, name);
    let workspacePath: string | null = null;
    if (host === "claude-code") {
      const loaded = loadClaudeHookConfig(cfgPath, ctx.forbiddenRoots, ctx.env);
      if (loaded.ok) workspacePath = resolveDirRealpath(loaded.config.workspace);
    } else if (host === "codex") {
      const loaded = loadCodexHookConfig(cfgPath, ctx.forbiddenRoots);
      if (loaded.ok) workspacePath = resolveDirRealpath(loaded.config.workspace);
    } else if (host === "opencode") {
      const loaded = loadOpencodeHookConfig(cfgPath, ctx.forbiddenRoots, ctx.env);
      if (loaded.ok) workspacePath = resolveDirRealpath(loaded.config.workspace);
    } else {
      const loaded = loadAgyHookConfig(cfgPath, ctx.forbiddenRoots, ctx.env);
      if (loaded.ok) workspacePath = resolveDirRealpath(loaded.config.workspace);
    }
    if (workspacePath === null) {
      const raw = readRawJsonObject(cfgPath);
      if (raw !== null) {
        workspacePath = resolveDirRealpath(raw.workspace);
      }
    }
    if (workspacePath !== null) {
      out.add(workspacePath);
    }
  }
  return out;
}

function selectCurrentEffectiveNotes(
  repo: SqliteScientistRepository,
  projectNamespace: string,
  nowMs: number,
): {
  readonly allRevs: readonly NoteRevisionRecord[];
  readonly lifecycles: ReadonlyMap<string, RecallLifecycleRecord>;
  readonly currentByClaim: ReadonlyMap<string, NoteRevisionRecord>;
  readonly openProposals: readonly NoteRevisionRecord[];
} {
  const allRevs = repo.listRevisionsByProject(projectNamespace);
  const lifecycles = repo.listLifecyclesByProject(projectNamespace);

  // Build set of revision IDs superseded by any active revision in this project.
  const supersededIds = new Set<string>();
  for (let i = 0; i < allRevs.length; i += 1) {
    const rev = allRevs[i]!;
    const target = rev.supersededTargetRevisionId;
    if (typeof target !== "string" || target.length === 0) continue;
    const lc = lifecycles.get(rev.revisionId);
    if (!lc || lc.retentionState === "active") {
      supersededIds.add(target);
    }
  }

  const currentByClaim = new Map<string, NoteRevisionRecord>();
  const openProposals: NoteRevisionRecord[] = [];

  for (let i = 0; i < allRevs.length; i += 1) {
    const rev = allRevs[i]!;
    const lc = lifecycles.get(rev.revisionId);
    if (!lc || lc.retentionState !== "active" || lc.exposure === "archived") {
      continue;
    }
    if (rev.validity === "superseded" || supersededIds.has(rev.revisionId)) {
      continue;
    }
    if (
      !repo.isSourceGrantActive(rev.grantId, rev.grantGeneration, nowMs, {
        projectNamespace,
      })
    ) {
      continue;
    }
    if (rev.validity === "proposed") {
      openProposals.push(rev);
      continue;
    }
    const existing = currentByClaim.get(rev.claimKey);
    if (!existing) {
      currentByClaim.set(rev.claimKey, rev);
      continue;
    }
    const curPrec = trustTierPrecedence(rev.trustTier);
    const exPrec = trustTierPrecedence(existing.trustTier);
    if (
      curPrec > exPrec ||
      (curPrec === exPrec &&
        (rev.createdAt > existing.createdAt ||
          (rev.createdAt === existing.createdAt &&
            compareCodeUnit(rev.revisionId, existing.revisionId) > 0)))
    ) {
      currentByClaim.set(rev.claimKey, rev);
    }
  }

  openProposals.sort(
    (a, b) => b.createdAt - a.createdAt || compareCodeUnit(a.revisionId, b.revisionId),
  );

  return { allRevs, lifecycles, currentByClaim, openProposals };
}

export function discoverProjects(ctx: UiContext): {
  readonly projects: readonly ProjectSummary[];
  readonly currentProject: string | null;
  readonly byId: ReadonlyMap<string, DiscoveredProject>;
} {
  const realPaths = new Set<string>();
  for (const p of collectMcpWorkspaceRealPaths(ctx)) {
    realPaths.add(p);
  }
  for (const p of collectHookWorkspaceRealPaths(ctx)) {
    realPaths.add(p);
  }

  const cwdReal = resolveDirRealpath(ctx.cwd);
  if (cwdReal !== null && !realPaths.has(cwdReal)) {
    const opened = openProjectReadOnly(ctx, cwdReal);
    if (opened.status === "ok") {
      opened.close();
      realPaths.add(cwdReal);
    }
  }

  // Match cwd to an exact project or deepest containing ancestor project.
  let currentProject: string | null = null;
  if (cwdReal !== null) {
    let bestLen = -1;
    for (const p of realPaths) {
      if (isEqualOrWithin(cwdReal, p) && p.length > bestLen) {
        bestLen = p.length;
        currentProject = workspaceProjectNamespace(p);
      }
    }
  }

  const nowMs = ctx.now();
  const byId = new Map<string, DiscoveredProject>();
  const summaries: Array<ProjectSummary & { readonly lastActivityMs: number | null }> = [];

  for (const realPath of realPaths) {
    const id = workspaceProjectNamespace(realPath);
    const name = basename(realPath) || realPath;
    byId.set(id, { id, name, path: realPath });

    const opened = openProjectReadOnly(ctx, realPath);
    if (opened.status === "ok") {
      try {
        const { lifecycles, currentByClaim, openProposals } = selectCurrentEffectiveNotes(
          opened.repo,
          opened.projectNamespace,
          nowMs,
        );
        const conflicts = collectPendingConflicts(
          opened.repo,
          opened.projectNamespace,
          lifecycles,
          currentByClaim,
        );
        const lastTs = opened.repo.getLastActivityTimestampByProject(opened.projectNamespace);
        summaries.push({
          id,
          name,
          path: realPath,
          noteCount: currentByClaim.size,
          pendingCount: openProposals.length + conflicts.length,
          lastActivity: lastTs !== null ? new Date(lastTs).toISOString() : null,
          status: "ok",
          lastActivityMs: lastTs,
        });
      } finally {
        opened.close();
      }
    } else {
      summaries.push({
        id,
        name,
        path: realPath,
        noteCount: 0,
        pendingCount: 0,
        lastActivity: null,
        status: opened.status,
        lastActivityMs: null,
      });
    }
  }

  summaries.sort((a, b) => {
    if (a.id === currentProject && b.id !== currentProject) return -1;
    if (b.id === currentProject && a.id !== currentProject) return 1;
    if (a.lastActivityMs !== null && b.lastActivityMs !== null) {
      if (a.lastActivityMs !== b.lastActivityMs) {
        return b.lastActivityMs - a.lastActivityMs;
      }
    } else if (a.lastActivityMs !== null) {
      return -1;
    } else if (b.lastActivityMs !== null) {
      return 1;
    }
    const byName = compareCodeUnit(a.name, b.name);
    return byName !== 0 ? byName : compareCodeUnit(a.id, b.id);
  });

  const projects: ProjectSummary[] = summaries.map(
    ({ id, name, path, noteCount, pendingCount, lastActivity, status }) => ({
      id,
      name,
      path,
      noteCount,
      pendingCount,
      lastActivity,
      status,
    }),
  );

  return { projects, currentProject, byId };
}

function loadDisplayTranslations(
  storageDir: string,
  lang: string | null | undefined,
): ReadonlyMap<string, UiNoteTranslation> {
  const map = new Map<string, UiNoteTranslation>();
  if (typeof lang !== "string" || lang.length === 0 || lang === "system") {
    return map;
  }
  const filePath = join(storageDir, "display-translations.json");
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_TRANSLATION_FILE_BYTES) {
      return map;
    }
    const rawBytes = readFileSync(filePath);
    if (rawBytes.byteLength > MAX_TRANSLATION_FILE_BYTES) {
      return map;
    }
    const rawText = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(rawBytes);
    const parsed: unknown = JSON.parse(rawText);
    if (!isPlainObject(parsed) || parsed.schema !== 1 || !isPlainObject(parsed.translations)) {
      return map;
    }
    const allLangs = Object.keys(parsed.translations);
    for (let li = 0; li < allLangs.length; li += 1) {
      const tableVal = parsed.translations[allLangs[li]!];
      if (!isPlainObject(tableVal)) {
        return new Map<string, UiNoteTranslation>();
      }
      const entryIds = Object.keys(tableVal);
      for (let ei = 0; ei < entryIds.length; ei += 1) {
        const entryVal = tableVal[entryIds[ei]!];
        if (!isPlainObject(entryVal)) {
          return new Map<string, UiNoteTranslation>();
        }
        for (const field of ["summary", "conditions", "detail"] as const) {
          if (
            Object.prototype.hasOwnProperty.call(entryVal, field) &&
            typeof entryVal[field] !== "string"
          ) {
            return new Map<string, UiNoteTranslation>();
          }
        }
      }
    }
    const langTable = parsed.translations[lang];
    if (!isPlainObject(langTable)) {
      return map;
    }
    const revIds = Object.keys(langTable);
    for (let i = 0; i < revIds.length; i += 1) {
      const revId = revIds[i]!;
      const rawEntry = langTable[revId];
      if (!isPlainObject(rawEntry)) continue;
      const summary = typeof rawEntry.summary === "string" ? rawEntry.summary : undefined;
      const detail = typeof rawEntry.detail === "string" ? rawEntry.detail : undefined;
      const conditions =
        typeof rawEntry.conditions === "string" ? rawEntry.conditions : undefined;
      if (summary === undefined && detail === undefined && conditions === undefined) {
        continue;
      }
      map.set(revId, {
        ...(summary !== undefined ? { summary } : {}),
        ...(detail !== undefined ? { detail } : {}),
        ...(conditions !== undefined ? { conditions } : {}),
      });
    }
  } catch {
    return new Map<string, UiNoteTranslation>();
  }
  return map;
}

function computeUsesForClaim(
  claimRevs: readonly NoteRevisionRecord[],
  deliveryCounts: ReadonlyMap<string, number>,
  noteUsage: ReadonlyMap<string, { readonly useCount: number; readonly lastUsedAt: number }>,
): number {
  let deliveries = 0;
  let usage = 0;
  for (let i = 0; i < claimRevs.length; i += 1) {
    const revId = claimRevs[i]!.revisionId;
    deliveries += deliveryCounts.get(revId) ?? 0;
    usage += noteUsage.get(revId)?.useCount ?? 0;
  }
  return Math.max(deliveries, usage);
}

function noteMatchesSearchQuery(rev: NoteRevisionRecord, needleLower: string): boolean {
  if (rev.claimKey.toLowerCase().includes(needleLower)) return true;
  if (rev.effectiveContent.summary.toLowerCase().includes(needleLower)) return true;
  if (stripEntryMetaMarker(rev.effectiveContent.detail).toLowerCase().includes(needleLower)) {
    return true;
  }
  if (rev.effectiveContent.conditions.toLowerCase().includes(needleLower)) return true;
  const tags = rev.effectiveContent.tags;
  for (let i = 0; i < tags.length; i += 1) {
    if (tags[i]!.toLowerCase().includes(needleLower)) return true;
  }
  return false;
}

export function getProjectNotes(
  ctx: UiContext,
  project: DiscoveredProject,
  lang?: string | null,
  q?: string | null,
): {
  readonly status: ProjectStatus;
  readonly total: number;
  readonly notes: readonly UiNoteListItem[];
  readonly tags: readonly UiTagCount[];
} {
  const opened = openProjectReadOnly(ctx, project.path);
  if (opened.status !== "ok") {
    return { status: opened.status, total: 0, notes: [], tags: [] };
  }
  try {
    const nowMs = ctx.now();
    const { allRevs, currentByClaim } = selectCurrentEffectiveNotes(
      opened.repo,
      opened.projectNamespace,
      nowMs,
    );
    const total = currentByClaim.size;
    const needleLower = typeof q === "string" ? q.trim().toLowerCase() : "";
    const deliveryCounts = opened.repo.countDeliveriesByRevision(opened.projectNamespace);
    const noteUsage = opened.repo.getNoteUsageByProject(opened.projectNamespace);
    const translations = loadDisplayTranslations(opened.storageDir, lang);

    const revsByClaim = new Map<string, NoteRevisionRecord[]>();
    for (let i = 0; i < allRevs.length; i += 1) {
      const rev = allRevs[i]!;
      const arr = revsByClaim.get(rev.claimKey);
      if (arr) arr.push(rev);
      else revsByClaim.set(rev.claimKey, [rev]);
    }

    const tagCounts = new Map<string, number>();
    const rawNotes: Array<UiNoteListItem & { readonly updatedAtMs: number }> = [];

    for (const rev of currentByClaim.values()) {
      if (needleLower.length > 0 && !noteMatchesSearchQuery(rev, needleLower)) {
        continue;
      }
      const claimRevs = revsByClaim.get(rev.claimKey) ?? [rev];
      const uses = computeUsesForClaim(claimRevs, deliveryCounts, noteUsage);
      const translation = translations.get(rev.revisionId);
      const tags = [...rev.effectiveContent.tags];
      const seenTags = new Set<string>();
      for (let i = 0; i < tags.length; i += 1) {
        const tg = tags[i]!;
        if (!seenTags.has(tg)) {
          seenTags.add(tg);
          tagCounts.set(tg, (tagCounts.get(tg) ?? 0) + 1);
        }
      }
      rawNotes.push({
        claimKey: rev.claimKey,
        revisionId: rev.revisionId,
        summary: rev.effectiveContent.summary,
        tags,
        trust: rev.trustTier,
        validity: rev.validity,
        updatedAt: new Date(rev.createdAt).toISOString(),
        uses,
        ...(translation !== undefined ? { translation } : {}),
        updatedAtMs: rev.createdAt,
      });
    }

    rawNotes.sort(
      (a, b) => b.updatedAtMs - a.updatedAtMs || compareCodeUnit(a.claimKey, b.claimKey),
    );

    const notes: UiNoteListItem[] = rawNotes.map(({ updatedAtMs: _ts, ...rest }) => rest);
    const tags: UiTagCount[] = [...tagCounts.entries()]
      .map(([tag, count]) => ({ tag, count }))
      .sort((a, b) => b.count - a.count || compareCodeUnit(a.tag, b.tag));

    return { status: "ok", total, notes, tags };
  } finally {
    opened.close();
  }
}

export function getProjectNoteDetail(
  ctx: UiContext,
  project: DiscoveredProject,
  claimKey: string,
  lang?: string | null,
): UiNoteDetail | null {
  const opened = openProjectReadOnly(ctx, project.path);
  if (opened.status !== "ok") {
    return null;
  }
  try {
    const nowMs = ctx.now();
    const { lifecycles, currentByClaim, openProposals } = selectCurrentEffectiveNotes(
      opened.repo,
      opened.projectNamespace,
      nowMs,
    );

    let currentRev = currentByClaim.get(claimKey) ?? null;
    if (currentRev === null) {
      currentRev = openProposals.find((p) => p.claimKey === claimKey) ?? null;
    }
    if (currentRev === null) {
      return null;
    }

    const claimRevs = opened.repo.listRevisionsByClaimKey(opened.projectNamespace, claimKey);
    const deliveryCounts = opened.repo.countDeliveriesByRevision(opened.projectNamespace);
    const noteUsage = opened.repo.getNoteUsageByProject(opened.projectNamespace);
    const translations = loadDisplayTranslations(opened.storageDir, lang);

    const visibleHistoryRevs = claimRevs.filter((rev) => {
      if (rev.revisionId === currentRev!.revisionId) return true;
      const lc = lifecycles.get(rev.revisionId);
      if (lc && (lc.retentionState === "erased" || lc.retentionState === "revoked")) {
        return false;
      }
      return true;
    });

    const history: UiNoteHistoryItem[] = visibleHistoryRevs.map((rev) => ({
      revisionId: rev.revisionId,
      summary: rev.effectiveContent.summary,
      createdAt: new Date(rev.createdAt).toISOString(),
      current: rev.revisionId === currentRev!.revisionId,
    }));

    // Links (both outgoing and incoming for the current revision)
    const rawLinks = opened.repo.listLinksForRevision(currentRev.revisionId);
    const seenLinks = new Set<string>();
    const links: UiNoteLinkItem[] = [];
    for (let i = 0; i < rawLinks.length; i += 1) {
      const link = rawLinks[i]!;
      const otherRevId =
        link.sourceRevisionId === currentRev.revisionId
          ? link.targetRevisionId
          : link.sourceRevisionId;
      const otherRev = opened.repo.getRevision(otherRevId);
      if (!otherRev || otherRev.projectNamespace !== opened.projectNamespace) continue;
      const otherLc = lifecycles.get(otherRev.revisionId);
      if (otherLc && (otherLc.retentionState === "erased" || otherLc.retentionState === "revoked")) {
        continue;
      }
      const dedupKey = `${link.kind}\u0000${otherRev.claimKey}`;
      if (seenLinks.has(dedupKey)) continue;
      seenLinks.add(dedupKey);
      links.push({ kind: link.kind, claimKey: otherRev.claimKey });
    }

    // Corrections across visible revisions of this claimKey
    const rawCorrections: Array<UiNoteCorrectionItem & { readonly correctedAtMs: number }> = [];
    const seenCorrectionIds = new Set<string>();
    for (let i = 0; i < visibleHistoryRevs.length; i += 1) {
      const rev = visibleHistoryRevs[i]!;
      const corrs = opened.repo.listCorrections(rev.revisionId);
      for (let j = 0; j < corrs.length; j += 1) {
        const c = corrs[j]!;
        if (seenCorrectionIds.has(c.correctionId)) continue;
        seenCorrectionIds.add(c.correctionId);
        rawCorrections.push({
          correctionId: c.correctionId,
          revisionId: c.revisionId,
          field: c.field,
          originalText:
            typeof c.originalText === "string" && c.originalText.length > 0
              ? c.originalText
              : null,
          correctedText: c.correctedText,
          reason: c.reason,
          correctedBy:
            typeof c.correctedBy === "string" && c.correctedBy.trim().length > 0
              ? c.correctedBy
              : null,
          correctedAt: new Date(c.correctedAt).toISOString(),
          correctedAtMs: c.correctedAt,
        });
      }
    }
    rawCorrections.sort(
      (a, b) =>
        b.correctedAtMs - a.correctedAtMs || compareCodeUnit(a.correctionId, b.correctionId),
    );
    const corrections: UiNoteCorrectionItem[] = rawCorrections.map(
      ({ correctedAtMs: _ts, ...rest }) => rest,
    );

    // Sources (provenance + evidence edges, pointer only, no raw conversation text)
    const sources: UiNoteSourceItem[] = [];
    const seenSources = new Set<string>();
    const addSource = (kind: string, pointer: string | null | undefined): void => {
      if (typeof pointer !== "string" || pointer.trim().length === 0) return;
      const key = `${kind}\u0000${pointer}`;
      if (seenSources.has(key)) return;
      seenSources.add(key);
      sources.push({ kind, pointer });
    };
    addSource(currentRev.provenance.sourceKind, currentRev.provenance.sourceRef);
    const edges = opened.repo.getEvidenceForRevision(currentRev.revisionId);
    for (let i = 0; i < edges.length; i += 1) {
      const edge = edges[i]!;
      addSource(
        edge.sourceKind,
        edge.exactLocator ?? edge.boundObjectId ?? edge.observationId,
      );
    }

    const uses = computeUsesForClaim(claimRevs, deliveryCounts, noteUsage);
    const translation = translations.get(currentRev.revisionId);

    return {
      claimKey: currentRev.claimKey,
      revisionId: currentRev.revisionId,
      summary: currentRev.effectiveContent.summary,
      detail: stripEntryMetaMarker(currentRev.effectiveContent.detail),
      conditions: currentRev.effectiveContent.conditions,
      tags: [...currentRev.effectiveContent.tags],
      trust: currentRev.trustTier,
      validity: currentRev.validity,
      updatedAt: new Date(currentRev.createdAt).toISOString(),
      uses,
      ...(translation !== undefined ? { translation } : {}),
      history,
      links,
      corrections,
      sources,
    };
  } finally {
    opened.close();
  }
}

export function inferViaFromDeliveryId(deliveryId: string): RecallVia {
  if (deliveryId.startsWith("dlv-cli-")) return "cli";
  if (deliveryId.startsWith("dlv-mcp-")) return "mcp";
  if (deliveryId.startsWith("dlv-claude-")) return "claude-code";
  if (deliveryId.startsWith("dlv-codex-")) return "codex";
  if (deliveryId.startsWith("dlv-agy-")) return "agy";
  if (deliveryId.startsWith("dlv-opencode-")) return "opencode";
  return "unknown";
}

function extractReceiptUsedBytes(receipt: DeliveryReceiptRecord): number | null {
  if (
    receipt.usage !== "unknown" &&
    receipt.usage.unit === "utf8_bytes" &&
    typeof receipt.usage.input === "number" &&
    Number.isFinite(receipt.usage.input) &&
    receipt.usage.input >= 0
  ) {
    return Math.floor(receipt.usage.input);
  }
  return null;
}

function extractReceiptOmittedCount(receipt: DeliveryReceiptRecord): number | null {
  const raw = receipt.manifest.omittedCount;
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.floor(raw);
  }
  return null;
}

export function getProjectRecords(
  ctx: UiContext,
  project: DiscoveredProject,
): {
  readonly status: ProjectStatus;
  readonly records: readonly UiRecallRecord[];
} {
  const opened = openProjectReadOnly(ctx, project.path);
  if (opened.status !== "ok") {
    return { status: opened.status, records: [] };
  }
  try {
    const receipts = opened.repo.listDeliveryReceiptsByProject(
      opened.projectNamespace,
      MAX_RECORDS,
    );
    const lifecycles = opened.repo.listLifecyclesByProject(opened.projectNamespace);
    const revCache = new Map<string, NoteRevisionRecord | null>();

    const getRevCached = (revId: string): NoteRevisionRecord | null => {
      if (revCache.has(revId)) return revCache.get(revId)!;
      const r = opened.repo.getRevision(revId);
      revCache.set(revId, r);
      return r;
    };

    const records: UiRecallRecord[] = [];
    for (let i = 0; i < receipts.length; i += 1) {
      const receipt = receipts[i]!;
      const notes: UiRecallRecordNote[] = [];
      const revIds = receipt.manifest.revisionIds;
      for (let j = 0; j < revIds.length; j += 1) {
        const revId = revIds[j]!;
        const rev = getRevCached(revId);
        if (!rev || rev.projectNamespace !== opened.projectNamespace) continue;
        const lc = lifecycles.get(revId);
        if (lc && (lc.retentionState === "erased" || lc.retentionState === "revoked")) {
          continue;
        }
        notes.push({
          claimKey: rev.claimKey,
          revisionId: rev.revisionId,
          summary: rev.effectiveContent.summary,
        });
      }
      records.push({
        deliveryId: receipt.deliveryId,
        createdAt: new Date(receipt.createdAt).toISOString(),
        via: inferViaFromDeliveryId(receipt.deliveryId),
        usedBytes: extractReceiptUsedBytes(receipt),
        omittedCount: extractReceiptOmittedCount(receipt),
        notes,
      });
    }

    return { status: "ok", records };
  } finally {
    opened.close();
  }
}

function quoteCliArg(raw: string): string {
  const quoted = shellQuotePath(raw);
  if (quoted !== null) {
    return quoted;
  }
  // Fallback for strings containing single quotes.
  return `'${raw.split("'").join("'\\''")}'`;
}

function formatProgramPrefix(program: readonly string[]): string {
  return program.map((part) => quoteCliArg(part)).join(" ");
}

function collectPendingConflicts(
  repo: SqliteScientistRepository,
  projectNamespace: string,
  lifecycles: ReadonlyMap<string, RecallLifecycleRecord>,
  currentByClaim: ReadonlyMap<string, NoteRevisionRecord>,
): readonly UiPendingConflict[] {
  const conflictMap = new Map<string, Set<string>>();
  const addConflictSummary = (claimKey: string, summary: string): void => {
    if (summary.trim().length === 0) return;
    let set = conflictMap.get(claimKey);
    if (!set) {
      set = new Set<string>();
      conflictMap.set(claimKey, set);
    }
    set.add(summary);
  };

  // 1. Formal open conflict records
  const openConflicts = repo.listOpenConflictsByProject(projectNamespace);
  for (let i = 0; i < openConflicts.length; i += 1) {
    const c = openConflicts[i]!;
    const baseRev = repo.getRevision(c.baseRevisionId);
    if (baseRev && baseRev.projectNamespace === projectNamespace) {
      const lc = lifecycles.get(baseRev.revisionId);
      if (!lc || (lc.retentionState !== "erased" && lc.retentionState !== "revoked")) {
        addConflictSummary(c.claimKey, baseRev.effectiveContent.summary);
      }
    }
    for (let j = 0; j < c.proposals.length; j += 1) {
      addConflictSummary(c.claimKey, c.proposals[j]!.proposedRevision.effectiveContent.summary);
    }
  }

  // 2. Active conflicts_with links between active revisions
  const allLinks = repo.listLinksByProject(projectNamespace);
  for (let i = 0; i < allLinks.length; i += 1) {
    const link = allLinks[i]!;
    if (link.kind !== "conflicts_with") continue;
    const src = repo.getRevision(link.sourceRevisionId);
    const tgt = repo.getRevision(link.targetRevisionId);
    if (!src || !tgt) continue;
    const srcLc = lifecycles.get(src.revisionId);
    const tgtLc = lifecycles.get(tgt.revisionId);
    if (!srcLc || srcLc.retentionState !== "active" || srcLc.exposure === "archived") continue;
    if (!tgtLc || tgtLc.retentionState !== "active" || tgtLc.exposure === "archived") continue;
    const key = tgt.claimKey;
    addConflictSummary(key, tgt.effectiveContent.summary);
    addConflictSummary(key, src.effectiveContent.summary);
  }

  // 3. Disputed #alt: revisions paired with base claim
  for (const rev of currentByClaim.values()) {
    if (rev.validity !== "disputed") continue;
    const altIdx = rev.claimKey.indexOf("#alt:");
    const baseKey = altIdx >= 0 ? rev.claimKey.slice(0, altIdx) : rev.claimKey;
    const baseRev = currentByClaim.get(baseKey);
    if (baseRev) {
      addConflictSummary(baseKey, baseRev.effectiveContent.summary);
    }
    addConflictSummary(baseKey, rev.effectiveContent.summary);
  }

  return [...conflictMap.entries()]
    .sort(([a], [b]) => compareCodeUnit(a, b))
    .map(([claimKey, set]) => {
      const summaries = [...set];
      return {
        claimKey,
        count: summaries.length,
        summaries,
      };
    });
}

export function getProjectPending(
  ctx: UiContext,
  project: DiscoveredProject,
  reason?: string | null,
): {
  readonly status: ProjectStatus;
  readonly proposals: readonly UiPendingProposal[];
  readonly conflicts: readonly UiPendingConflict[];
} {
  const opened = openProjectReadOnly(ctx, project.path);
  if (opened.status !== "ok") {
    return { status: opened.status, proposals: [], conflicts: [] };
  }
  try {
    const nowMs = ctx.now();
    const { lifecycles, currentByClaim, openProposals } = selectCurrentEffectiveNotes(
      opened.repo,
      opened.projectNamespace,
      nowMs,
    );

    const principal = opened.grant.principal || "owner";
    const programPrefix = formatProgramPrefix(ctx.program);
    const qWs = quoteCliArg(project.path);
    const qPrincipal = quoteCliArg(principal);
    const hasCustomReason =
      typeof reason === "string" && reason.trim().length > 0 && !reason.includes("\u0000");
    const rejectReasonArg = hasCustomReason ? quoteCliArg(reason) : '"<reason>"';
    const rejectReasonRaw = hasCustomReason ? reason : "<reason>";

    const proposals: UiPendingProposal[] = openProposals.map((rev) => {
      const qId = quoteCliArg(rev.revisionId);
      const confirmArgs: readonly string[] = [
        "proposals",
        "confirm",
        "--workspace",
        project.path,
        "--principal",
        principal,
        "--id",
        rev.revisionId,
        "--apply",
      ];
      const rejectArgs: readonly string[] = [
        "proposals",
        "reject",
        "--workspace",
        project.path,
        "--principal",
        principal,
        "--id",
        rev.revisionId,
        "--reason",
        rejectReasonRaw,
        "--apply",
      ];
      return {
        id: rev.revisionId,
        claimKey: rev.claimKey,
        summary: rev.effectiveContent.summary,
        conditions: rev.effectiveContent.conditions,
        tags: [...rev.effectiveContent.tags],
        createdAt: new Date(rev.createdAt).toISOString(),
        commands: ctx.copyableCommands
          ? {
              confirm: `${programPrefix} proposals confirm --workspace ${qWs} --principal ${qPrincipal} --id ${qId} --apply`,
              reject: `${programPrefix} proposals reject --workspace ${qWs} --principal ${qPrincipal} --id ${qId} --reason ${rejectReasonArg} --apply`,
            }
          : null,
        args: {
          confirm: confirmArgs,
          reject: rejectArgs,
        },
      };
    });

    const conflicts = collectPendingConflicts(
      opened.repo,
      opened.projectNamespace,
      lifecycles,
      currentByClaim,
    );

    return { status: "ok", proposals, conflicts };
  } finally {
    opened.close();
  }
}

function checkVersionSupported(host: SupportedHost, version: string | null): boolean {
  if (host === "opencode") return true;
  if (version === null) return false;
  if (host === "claude-code") return assessClaudeCodeVersion(version).status === "supported";
  if (host === "codex") return assessCodexVersion(version).status === "supported";
  return assessAgyVersion(version).status === "supported";
}

function checkBinaryPathStatus(
  binPath: string | null,
): "ok" | "missing" | "not_executable" | "unknown" {
  if (binPath === null) return "unknown";
  try {
    if (!statSync(binPath).isFile()) return "missing";
  } catch {
    return "missing";
  }
  if (process.platform !== "win32") {
    try {
      accessSync(binPath, constants.X_OK);
    } catch {
      return "not_executable";
    }
  }
  return "ok";
}

function checkBinaryStatus(command: string | null): "ok" | "missing" | "not_executable" | "unknown" {
  if (command === null) return "unknown";
  return checkBinaryPathStatus(extractBinaryFromCommand(command));
}

function isOpencodePluginDirSafe(pluginPath: string): boolean {
  const pluginsDir = dirname(pluginPath);
  const opencodeDir = dirname(pluginsDir);
  for (const dir of [opencodeDir, pluginsDir]) {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) return false;
    } catch {
      return false;
    }
  }
  return true;
}

function inspectDoctorHostReadOnly(
  ctx: UiContext,
  host: SupportedHost,
  project: DiscoveredProject,
): UiDoctorEntry | null {
  const hookConfigPath = hookConfigPathFor(ctx.lsHome, host, project.id);
  try {
    const st = lstatSync(hookConfigPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
  } catch {
    return null;
  }

  let configValid = false;
  let workspace: string | null = project.path;
  let hostVersion: string | null = null;
  let principal: string | null = null;
  let effectiveStorageRoot = ctx.lsHome;

  if (host === "claude-code") {
    const loaded = loadClaudeHookConfig(hookConfigPath, ctx.forbiddenRoots, ctx.env);
    if (loaded.ok) {
      configValid = true;
      workspace = resolveDirRealpath(loaded.config.workspace);
      hostVersion = loaded.config.claudeCodeVersion;
      principal = loaded.config.authenticatedPrincipal.trim();
      if (loaded.config.storageRoot !== undefined) effectiveStorageRoot = loaded.config.storageRoot;
    }
  } else if (host === "codex") {
    const loaded = loadCodexHookConfig(hookConfigPath, ctx.forbiddenRoots);
    if (loaded.ok) {
      configValid = true;
      workspace = resolveDirRealpath(loaded.config.workspace);
      hostVersion = loaded.config.codexVersion;
      principal = loaded.config.authenticatedPrincipal.trim();
      if (loaded.config.storageRoot !== undefined) effectiveStorageRoot = loaded.config.storageRoot;
    }
  } else if (host === "opencode") {
    const loaded = loadOpencodeHookConfig(hookConfigPath, ctx.forbiddenRoots, ctx.env);
    if (loaded.ok) {
      configValid = true;
      workspace = resolveDirRealpath(loaded.config.workspace);
      hostVersion = loaded.config.opencodeVersion ?? null;
      principal = loaded.config.authenticatedPrincipal.trim();
      if (loaded.config.storageRoot !== undefined) effectiveStorageRoot = loaded.config.storageRoot;
    }
  } else {
    const loaded = loadAgyHookConfig(hookConfigPath, ctx.forbiddenRoots, ctx.env);
    if (loaded.ok) {
      configValid = true;
      workspace = resolveDirRealpath(loaded.config.workspace);
      hostVersion = loaded.config.agyVersion;
      principal = loaded.config.authenticatedPrincipal.trim();
      if (loaded.config.storageRoot !== undefined) effectiveStorageRoot = loaded.config.storageRoot;
    }
  }

  if (!configValid) {
    const raw = readRawJsonObject(hookConfigPath);
    if (raw !== null) {
      const versionKey =
        host === "claude-code"
          ? "claudeCodeVersion"
          : host === "codex"
            ? "codexVersion"
            : host === "opencode"
              ? "opencodeVersion"
              : "agyVersion";
      if (typeof raw[versionKey] === "string") {
        hostVersion = raw[versionKey] as string;
      }
    }
  }

  const versionSupported = checkVersionSupported(host, hostVersion);

  let registered = false;
  let binary: "ok" | "missing" | "not_executable" | "unknown" = "unknown";
  const hostConfigPath = resolveHostConfigPath(host, ctx.env, ctx.userHome, workspace);
  if (host === "opencode") {
    let opencodeBin: string | null = null;
    if (hostConfigPath !== null && isOpencodePluginDirSafe(hostConfigPath)) {
      try {
        const st = lstatSync(hostConfigPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          const rawHostText = readFileSync(hostConfigPath, "utf8");
          opencodeBin = findRegisteredOpencodeBinary(rawHostText, hookConfigPath);
          registered = opencodeBin !== null;
        }
      } catch {
        registered = false;
        opencodeBin = null;
      }
    }
    binary = checkBinaryPathStatus(opencodeBin);
  } else {
    let matchedCommand: string | null = null;
    const quotedCfg = shellQuotePath(hookConfigPath);
    if (quotedCfg !== null && hostConfigPath !== null) {
      const marker = buildHookMarker(host, quotedCfg);
      const ownedCommands = knownOwnedHookCommands({
        host,
        lsHome: ctx.lsHome,
        hookConfigPath,
        env: ctx.env,
      });
      try {
        const st = lstatSync(hostConfigPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          const rawHostText = readFileSync(hostConfigPath, "utf8");
          matchedCommand = findRegisteredHostCommand(host, rawHostText, marker, ownedCommands);
          registered = matchedCommand !== null;
        }
      } catch {
        registered = false;
        matchedCommand = null;
      }
    }
    binary = checkBinaryStatus(matchedCommand);
  }

  let authorization: UiDoctorEntry["authorization"] = "unknown";
  if (configValid && workspace !== null && principal !== null) {
    const opened = openProjectReadOnly(ctx, workspace, effectiveStorageRoot);
    if (opened.status === "blank") {
      authorization = "blank";
    } else if (opened.status === "revoked") {
      authorization = opened.grantPrincipal !== principal ? "principal_mismatch" : "revoked";
    } else if (opened.status === "unavailable") {
      if (opened.reason === "notebook_schema_outdated") authorization = "schema_outdated";
      else if (opened.reason === "sqlite.wal_index_missing") authorization = "wal_index_missing";
      else authorization = "unavailable";
    } else {
      try {
        authorization = opened.grant.principal !== principal ? "principal_mismatch" : "ok";
      } finally {
        opened.close();
      }
    }
  }

  return {
    host,
    workspace,
    hookConfigPath,
    configValid,
    hostVersion,
    versionSupported,
    registered,
    binary,
    authorization,
  };
}

function hasRulesBlock(workspacePath: string, fileName: "CLAUDE.md" | "AGENTS.md"): boolean {
  const filePath = join(workspacePath, fileName);
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 512 * 1024) {
      return false;
    }
    const text = readFileSync(filePath, "utf8");
    return text.includes(RULES_OPEN_MARKER) || text.includes(RULES_HEADER_FALLBACK);
  } catch {
    return false;
  }
}

function hasOpencodeMcpEntry(workspacePath: string): boolean {
  const raw = readRawJsonObject(join(workspacePath, "opencode.json"), 256 * 1024);
  if (raw === null || !isPlainObject(raw.mcp)) {
    return false;
  }
  return isPlainObject(raw.mcp["learning-scientist"]);
}

function readRecentHookRefusals(
  lsHome: string,
  host: SupportedHost,
  projectId: string,
): readonly { readonly ts: string; readonly reason: string }[] {
  const logPath = auditLogPathFor(lsHome, host, projectId);
  try {
    const st = lstatSync(logPath);
    if (st.isSymbolicLink() || !st.isFile() || st.size > 5 * 1024 * 1024) {
      return [];
    }
    const lines = readFileSync(logPath, "utf8").split("\n");
    const refusals: { readonly ts: string; readonly reason: string }[] = [];
    for (let i = lines.length - 1; i >= 0 && refusals.length < 5; i -= 1) {
      const line = lines[i]!.trim();
      if (line.length === 0) continue;
      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isPlainObject(parsed)) continue;
      const reason = typeof parsed.reason === "string" ? parsed.reason : "";
      const ts = typeof parsed.ts === "string" ? parsed.ts : "";
      if (
        reason.length > 0 &&
        reason !== "injected" &&
        reason !== "tag_table_only" &&
        reason !== "no_context" &&
        reason !== "receipt_recorded" &&
        reason !== "ignored_event" &&
        !hasControlChar(reason) &&
        !hasControlChar(ts)
      ) {
        refusals.push({ ts, reason });
      }
    }
    return refusals;
  } catch {
    return [];
  }
}

function isDoctorEntryHealthy(e: UiDoctorEntry): boolean {
  return (
    e.configValid &&
    e.versionSupported &&
    e.registered &&
    e.binary === "ok" &&
    (e.authorization === "ok" || e.authorization === "blank")
  );
}

export function getProjectHealth(
  ctx: UiContext,
  project: DiscoveredProject,
): UiHealthResponse {
  const mcpWorkspaces = collectMcpWorkspaceRealPaths(ctx);
  const inMcpConfig = mcpWorkspaces.has(project.path);

  const doctorEntries: UiDoctorEntry[] = [];
  const doctorByHost = new Map<SupportedHost, UiDoctorEntry>();
  for (let i = 0; i < SUPPORTED_HOSTS.length; i += 1) {
    const host = SUPPORTED_HOSTS[i]!;
    const entry = inspectDoctorHostReadOnly(ctx, host, project);
    if (entry !== null) {
      doctorEntries.push(entry);
      doctorByHost.set(host, entry);
    }
  }

  const doctorOk =
    doctorEntries.length > 0 && doctorEntries.every((e) => isDoctorEntryHealthy(e));

  // Selfcheck + lastDelivery per via (strictly read-only, never writes receipts)
  const lastDeliveryByVia = new Map<RecallVia, string>();
  let status: ProjectStatus;
  let selfcheck: UiHealthResponse["selfcheck"];

  const opened = openProjectReadOnly(ctx, project.path);
  status = opened.status;
  if (opened.status === "ok") {
    try {
      const { currentByClaim } = selectCurrentEffectiveNotes(
        opened.repo,
        opened.projectNamespace,
        ctx.now(),
      );
      selfcheck = { ok: true, noteCount: currentByClaim.size };

      const receipts = opened.repo.listDeliveryReceiptsByProject(
        opened.projectNamespace,
        MAX_RECORDS,
      );
      for (let i = 0; i < receipts.length; i += 1) {
        const r = receipts[i]!;
        const via = inferViaFromDeliveryId(r.deliveryId);
        if (!lastDeliveryByVia.has(via)) {
          lastDeliveryByVia.set(via, new Date(r.createdAt).toISOString());
        }
      }
    } finally {
      opened.close();
    }
  } else {
    selfcheck = {
      ok: false,
      noteCount: 0,
      reason: opened.status === "blank" ? "blank" : opened.reason,
    };
  }

  const claudeRules = hasRulesBlock(project.path, "CLAUDE.md");
  const agentsRules = hasRulesBlock(project.path, "AGENTS.md");
  const opencodeMcp = hasOpencodeMcpEntry(project.path);
  const programPrefix = formatProgramPrefix(ctx.program);
  const qWs = quoteCliArg(project.path);

  const buildHookHostHealth = (
    host: SupportedHost,
    rules: boolean,
  ): UiHostHealth => {
    const docEntry = doctorByHost.get(host);
    const installed = docEntry !== undefined;
    const healthy = docEntry !== undefined && isDoctorEntryHealthy(docEntry);
    return {
      host,
      installed,
      hooks: Boolean(docEntry?.registered && docEntry?.configValid),
      mcp: null,
      rules,
      lastDelivery: lastDeliveryByVia.get(host) ?? null,
      fix:
        ctx.copyableCommands && installed && !healthy
          ? `${programPrefix} doctor --host ${host} --workspace ${qWs}`
          : null,
      recentRefusals: readRecentHookRefusals(ctx.lsHome, host, project.id),
    };
  };

  const opencodeDoc = doctorByHost.get("opencode");
  const opencodeHookInstalled = opencodeDoc !== undefined;
  const opencodeHookHealthy = opencodeDoc !== undefined && isDoctorEntryHealthy(opencodeDoc);
  const opencodeHookLast = lastDeliveryByVia.get("opencode") ?? null;
  const opencodeMcpLast = opencodeMcp ? (lastDeliveryByVia.get("mcp") ?? null) : null;
  const opencodeLastDelivery =
    opencodeHookLast !== null && opencodeMcpLast !== null
      ? opencodeHookLast >= opencodeMcpLast
        ? opencodeHookLast
        : opencodeMcpLast
      : (opencodeHookLast ?? opencodeMcpLast);
  const opencodeFix = !ctx.copyableCommands
    ? null
    : opencodeHookInstalled && !opencodeHookHealthy
      ? `${programPrefix} doctor --host opencode --workspace ${qWs}`
      : opencodeMcp && !inMcpConfig
        ? `${programPrefix} install --host mcp --workspace ${qWs} --apply`
        : null;

  const hosts: UiHostHealth[] = [
    buildHookHostHealth("claude-code", claudeRules),
    buildHookHostHealth("codex", agentsRules),
    buildHookHostHealth("agy", agentsRules),
    {
      host: "opencode",
      installed: opencodeHookInstalled || opencodeMcp,
      hooks: Boolean(opencodeDoc?.registered && opencodeDoc?.configValid),
      mcp: opencodeMcp,
      rules: agentsRules,
      lastDelivery: opencodeLastDelivery,
      fix: opencodeFix,
      recentRefusals: readRecentHookRefusals(ctx.lsHome, "opencode", project.id),
    },
  ];

  return {
    status,
    serverConfig: inMcpConfig,
    hosts,
    doctor: {
      ok: doctorOk,
      entries: doctorEntries,
    },
    selfcheck,
  };
}

const VALID_CORRECT_FIELDS = new Set<string>([
  "label",
  "summary",
  "conditions",
  "detail",
  "tags",
]);

function resolveProjectPrincipalReadOnly(
  ctx: UiContext,
  project: DiscoveredProject,
): string {
  const opened = openProjectReadOnly(ctx, project.path);
  if (opened.status === "ok") {
    const principal = opened.grant.principal.trim();
    opened.close();
    if (principal.length > 0) return principal;
  } else if (opened.status === "revoked") {
    const principal = opened.grantPrincipal.trim();
    if (principal.length > 0) return principal;
  }

  const mcpPath = mcpConfigPathFor(ctx.lsHome);
  const loaded = loadLearningMcpConfig(mcpPath, ctx.forbiddenRoots, ctx.env);
  if (loaded.ok) {
    for (let i = 0; i < loaded.config.workspaces.length; i += 1) {
      const ws = loaded.config.workspaces[i]!;
      if (ws.realPath === project.path && ws.authenticatedPrincipal.trim().length > 0) {
        return ws.authenticatedPrincipal.trim();
      }
    }
  }
  return "owner";
}

function readRequiredCommandParam(params: URLSearchParams, name: string): string | null {
  const value = params.get(name);
  if (value === null || value.trim().length === 0 || value.includes("\u0000")) {
    return null;
  }
  return value;
}

function readOptionalCommandParam(
  params: URLSearchParams,
  name: string,
): { readonly ok: true; readonly value: string | null } | { readonly ok: false } {
  const value = params.get(name);
  if (value === null || value.trim().length === 0) {
    return { ok: true, value: null };
  }
  if (value.includes("\u0000")) {
    return { ok: false };
  }
  return { ok: true, value };
}

export type BuildProjectCommandResult =
  | { readonly ok: true; readonly command: string | null; readonly args: readonly string[] }
  | { readonly ok: false; readonly error: string };

export function buildProjectCommand(
  ctx: UiContext,
  project: DiscoveredProject,
  params: URLSearchParams,
): BuildProjectCommandResult {
  const kind = params.get("kind");
  if (kind !== "remember" && kind !== "correct" && kind !== "revoke") {
    return { ok: false, error: "invalid_command_kind" };
  }

  const principal = resolveProjectPrincipalReadOnly(ctx, project);
  const quotedProgram = ctx.program.map((part) => quoteCliArg(part));
  const qWs = quoteCliArg(project.path);
  const qPrincipal = quoteCliArg(principal);

  if (kind === "remember") {
    const key = readRequiredCommandParam(params, "key");
    const summary = readRequiredCommandParam(params, "summary");
    if (key === null || summary === null) {
      return { ok: false, error: "missing_required_param" };
    }
    const conditions = readOptionalCommandParam(params, "conditions");
    const tags = readOptionalCommandParam(params, "tags");
    if (!conditions.ok || !tags.ok) {
      return { ok: false, error: "invalid_param" };
    }
    const args: string[] = [
      "remember",
      "--workspace",
      project.path,
      "--principal",
      principal,
      "--key",
      key,
      "--summary",
      summary,
    ];
    const parts: string[] = [
      ...quotedProgram,
      "remember",
      "--workspace",
      qWs,
      "--principal",
      qPrincipal,
      "--key",
      quoteCliArg(key),
      "--summary",
      quoteCliArg(summary),
    ];
    if (conditions.value !== null) {
      args.push("--conditions", conditions.value);
      parts.push("--conditions", quoteCliArg(conditions.value));
    }
    if (tags.value !== null) {
      args.push("--tags", tags.value);
      parts.push("--tags", quoteCliArg(tags.value));
    }
    args.push("--apply");
    parts.push("--apply");
    return { ok: true, command: ctx.copyableCommands ? parts.join(" ") : null, args };
  }

  if (kind === "correct") {
    const id = readRequiredCommandParam(params, "id");
    const field = readRequiredCommandParam(params, "field");
    const text = readRequiredCommandParam(params, "text");
    const reason = readRequiredCommandParam(params, "reason");
    if (id === null || field === null || text === null || reason === null) {
      return { ok: false, error: "missing_required_param" };
    }
    if (!VALID_CORRECT_FIELDS.has(field)) {
      return { ok: false, error: "invalid_field" };
    }
    const args: string[] = [
      "review",
      "correct",
      "--workspace",
      project.path,
      "--principal",
      principal,
      "--id",
      id,
      "--field",
      field,
      "--text",
      text,
      "--reason",
      reason,
      "--apply",
    ];
    const parts: string[] = [
      ...quotedProgram,
      "review",
      "correct",
      "--workspace",
      qWs,
      "--principal",
      qPrincipal,
      "--id",
      quoteCliArg(id),
      "--field",
      quoteCliArg(field),
      "--text",
      quoteCliArg(text),
      "--reason",
      quoteCliArg(reason),
      "--apply",
    ];
    return { ok: true, command: ctx.copyableCommands ? parts.join(" ") : null, args };
  }

  const args: string[] = [
    "revoke",
    "--workspace",
    project.path,
    "--principal",
    principal,
    "--apply",
  ];
  const parts: string[] = [
    ...quotedProgram,
    "revoke",
    "--workspace",
    qWs,
    "--principal",
    qPrincipal,
    "--apply",
  ];
  return { ok: true, command: ctx.copyableCommands ? parts.join(" ") : null, args };
}

export function getProjectReport(
  ctx: UiContext,
  project: DiscoveredProject,
): Record<string, unknown> {
  const health = getProjectHealth(ctx, project);
  const records: Array<{
    readonly deliveryId: string;
    readonly createdAt: string;
    readonly via: RecallVia;
    readonly notes: readonly { readonly claimKey: string; readonly revisionId: string }[];
  }> = [];

  if (health.status === "ok") {
    const opened = openProjectReadOnly(ctx, project.path);
    if (opened.status === "ok") {
      try {
        const receipts = opened.repo.listDeliveryReceiptsByProject(
          opened.projectNamespace,
          MAX_RECORDS,
        );
        const lifecycles = opened.repo.listLifecyclesByProject(opened.projectNamespace);
        const revCache = new Map<string, NoteRevisionRecord | null>();
        const getRev = (revId: string): NoteRevisionRecord | null => {
          if (revCache.has(revId)) return revCache.get(revId)!;
          const r = opened.repo.getRevision(revId);
          revCache.set(revId, r);
          return r;
        };

        for (let i = 0; i < receipts.length; i += 1) {
          const r = receipts[i]!;
          const notes: { readonly claimKey: string; readonly revisionId: string }[] = [];
          for (let j = 0; j < r.manifest.revisionIds.length; j += 1) {
            const revId = r.manifest.revisionIds[j]!;
            const rev = getRev(revId);
            if (!rev || rev.projectNamespace !== opened.projectNamespace) continue;
            const lc = lifecycles.get(revId);
            if (lc && (lc.retentionState === "erased" || lc.retentionState === "revoked")) {
              continue;
            }
            notes.push({ claimKey: rev.claimKey, revisionId: rev.revisionId });
          }
          records.push({
            deliveryId: r.deliveryId,
            createdAt: new Date(r.createdAt).toISOString(),
            via: inferViaFromDeliveryId(r.deliveryId),
            notes,
          });
        }
      } finally {
        opened.close();
      }
    }
  }

  const runtime = typeof (globalThis as { readonly Bun?: unknown }).Bun !== "undefined" ? "bun" : "node";
  return {
    generatedAt: new Date(ctx.now()).toISOString(),
    version: SERVER_VERSION,
    system: {
      platform: process.platform,
      arch: process.arch,
      runtime,
    },
    project: {
      id: project.id,
      path: project.path,
      status: health.status,
    },
    serverConfig: health.serverConfig,
    hosts: health.hosts,
    doctor: health.doctor,
    selfcheck: health.selfcheck,
    records,
  };
}
