// r11 O1 install and uninstall commands (Spec §3 I-1..I-9).
// Dry-run by default (zero writes); writes only with --apply after atomic backup and loader verification.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  realpathSync,
  rmdirSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, resolve, sep } from "node:path";
import { loadAgyHookConfig } from "../host/agy/hook-entry.ts";
import { assessAgyVersion } from "../host/agy/version-matrix.ts";
import { loadClaudeHookConfig } from "../host/claude-code/hook-entry.ts";
import { assessClaudeCodeVersion } from "../host/claude-code/version-matrix.ts";
import { loadCodexHookConfig } from "../host/codex/hook-entry.ts";
import {
  canonicalizeExistingOrParent,
  defaultForbiddenRoots,
  hasControlChar,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  normalizeForbiddenRoots,
  resolveParentAnchoredPath,
} from "../host/codex/trusted-paths.ts";
import { assessCodexVersion } from "../host/codex/version-matrix.ts";
import { loadOpencodeHookConfig } from "../host/opencode/hook-entry.ts";
import {
  detectOpencodePluginApiVersion,
  hasOpencodePluginOwnershipMarker,
  parseOpencodeMajorVersion,
  renderOpencodePlugin,
  type OpencodePluginApiVersion,
} from "../host/opencode/plugin-template.ts";
import { trustedStorageRoot } from "../session/storage-locator.ts";
import {
  atomicWriteFile,
  checkJsonPreservation,
  formatInvalidUtf8Message,
  formatUnfaithfulJsonMessage,
  readRegularUtf8FileIfExists,
  writeBackupFile,
  type JsonAstNode,
} from "./fs-write.ts";
import { mergeHostConfig, removeHostConfig } from "./host-config.ts";
import {
  agyStateDirFor,
  auditLogPathFor,
  buildHookCommands,
  buildHookMarker,
  defaultAgyDataDirFor,
  defaultBinaryPathFor,
  hasLearningHomeOverride,
  hookConfigPathFor,
  mcpConfigPathFor,
  resolveCodexHome,
  resolveHostConfigPath,
  resolveLearningHome,
  resolveUserHome,
  shellQuotePath,
  workspaceNamespaceFor,
  type SupportedHost,
} from "./paths.ts";
import { isStandaloneBinary, resolveNodeForJs } from "./node-resolve.ts";

export interface InstallCommandInput {
  readonly host: SupportedHost;
  readonly workspace: string;
  readonly principal?: string;
  readonly hostVersion?: string;
  readonly agyDataDir?: string;
  readonly bin?: string;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly platform?: string;
}

export interface InstallMcpCommandInput {
  readonly workspace: string;
  readonly principal?: string;
  readonly bin?: string;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly platform?: string;
  readonly standalone?: boolean;
}

export interface UninstallCommandInput {
  readonly host: SupportedHost;
  readonly workspace: string;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
}

export interface CliCommandOutput {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const MAX_MCP_CONFIG_BYTES = 65_536;
const MAX_MCP_WORKSPACES = 64;
const MAX_HOOK_CONFIG_BYTES = 65_536;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonStdout(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

function commandError(action: "install" | "uninstall", code: string): CliCommandOutput {
  return {
    exitCode: 2,
    stdout: jsonStdout({ action, error: code }),
    stderr: `learning-scientist ${action}: ${code}\n`,
  };
}

function lockConflictError(action: "install" | "uninstall", lockPath: string): CliCommandOutput {
  return {
    exitCode: 2,
    stdout: jsonStdout({ action, error: "install_in_progress", lockPath }),
    stderr: `learning-scientist ${action}: install_in_progress (${lockPath}; delete this file if no install or uninstall is running)\n`,
  };
}

function invalidUtf8CommandError(
  action: "install" | "uninstall",
  filePath: string,
  errorCode = "host_config_not_utf8",
): CliCommandOutput {
  const detail = formatInvalidUtf8Message(filePath);
  return {
    exitCode: 2,
    stdout: jsonStdout({
      action,
      error: errorCode,
      filePath,
      message: detail,
    }),
    stderr: `learning-scientist ${action}: ${detail}\n`,
  };
}

function unfaithfulJsonCommandError(
  action: "install" | "uninstall",
  filePath: string,
  errorCode = "host_config_unfaithful_json",
): CliCommandOutput {
  const detail = formatUnfaithfulJsonMessage(filePath);
  return {
    exitCode: 2,
    stdout: jsonStdout({
      action,
      error: errorCode,
      filePath,
      message: detail,
    }),
    stderr: `learning-scientist ${action}: ${detail}\n`,
  };
}

export function resolveValidWorkspace(rawWorkspace: string): string | null {
  if (!isNonEmptyAbsolutePath(rawWorkspace)) {
    return null;
  }
  try {
    const real = realpathSync(rawWorkspace);
    if (!statSync(real).isDirectory()) {
      return null;
    }
    return real;
  } catch {
    return null;
  }
}

function assessHostVersion(host: SupportedHost, version: unknown): boolean {
  if (host === "opencode") {
    if (version === undefined) {
      return true;
    }
    return (
      typeof version === "string" &&
      !hasControlChar(version) &&
      parseOpencodeMajorVersion(version) !== null
    );
  }
  if (host === "claude-code") {
    return assessClaudeCodeVersion(version).status === "supported";
  }
  if (host === "codex") {
    return assessCodexVersion(version).status === "supported";
  }
  return assessAgyVersion(version).status === "supported";
}

function isAgyAgentsDirSafe(hostConfigPath: string): boolean {
  const agentsDir = dirname(hostConfigPath);
  try {
    const st = lstatSync(agentsDir);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    return code === "ENOENT";
  }
}

function isOpencodePluginDirSafe(hostConfigPath: string): boolean {
  const pluginsDir = dirname(hostConfigPath);
  const opencodeDir = dirname(pluginsDir);
  for (const dir of [opencodeDir, pluginsDir]) {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return false;
      }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") {
        return false;
      }
    }
  }
  return true;
}

function isHostConfigParentDirSafe(host: SupportedHost, hostConfigPath: string): boolean {
  if (host === "agy") {
    return isAgyAgentsDirSafe(hostConfigPath);
  }
  if (host === "opencode") {
    return isOpencodePluginDirSafe(hostConfigPath);
  }
  return true;
}

function tomlBasicString(value: string): string {
  let out = '"';
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code === 0x5c) {
      out += "\\\\";
    } else if (code === 0x22) {
      out += '\\"';
    } else if (code === 0x08) {
      out += "\\b";
    } else if (code === 0x09) {
      out += "\\t";
    } else if (code === 0x0a) {
      out += "\\n";
    } else if (code === 0x0c) {
      out += "\\f";
    } else if (code === 0x0d) {
      out += "\\r";
    } else if (code <= 0x1f || code === 0x7f) {
      out += `\\u${code.toString(16).toUpperCase().padStart(4, "0")}`;
    } else {
      out += value[i]!;
    }
  }
  out += '"';
  return out;
}

function installRecordPathFor(hookConfigPath: string): string {
  return join(dirname(hookConfigPath), "installed", basename(hookConfigPath));
}

function readInstallRecordCommands(recordPath: string): readonly string[] {
  try {
    const dirStat = lstatSync(dirname(recordPath));
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return [];
    }
    const fileStat = lstatSync(recordPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return [];
    }
    const parsed: unknown = JSON.parse(readFileSync(recordPath, "utf8"));
    if (
      !isPlainObject(parsed) ||
      parsed.schemaVersion !== 1 ||
      !Array.isArray(parsed.commands)
    ) {
      return [];
    }
    const out: string[] = [];
    for (let i = 0; i < parsed.commands.length; i += 1) {
      const item = parsed.commands[i];
      if (typeof item === "string" && item.length > 0) {
        out.push(item);
      }
    }
    return out;
  } catch {
    return [];
  }
}

function removeInstallRecordBestEffort(recordPath: string): void {
  try {
    const dirStat = lstatSync(dirname(recordPath));
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return;
    }
    const fileStat = lstatSync(recordPath);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return;
    }
    unlinkSync(recordPath);
  } catch {
    // O-2.5: Ignore record deletion errors without affecting uninstall outcome.
  }
}

export function knownOwnedHookCommands(input: {
  readonly host: SupportedHost;
  readonly lsHome: string;
  readonly hookConfigPath: string;
  readonly env: Readonly<Record<string, string | undefined>>;
}): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  const add = (cmd: string): void => {
    if (cmd.length > 0 && !seen.has(cmd)) {
      seen.add(cmd);
      out.push(cmd);
    }
  };

  const fromRecord = readInstallRecordCommands(installRecordPathFor(input.hookConfigPath));
  for (let i = 0; i < fromRecord.length; i += 1) {
    add(fromRecord[i]!);
  }

  const defaultBuilt = buildHookCommands({
    host: input.host,
    binPath: defaultBinaryPathFor(input.lsHome),
    hookConfigPath: input.hookConfigPath,
    lsHome: input.lsHome,
    includeLsHomePrefix: hasLearningHomeOverride(input.env),
  });
  if (defaultBuilt.ok) {
    for (let i = 0; i < defaultBuilt.commands.length; i += 1) {
      add(defaultBuilt.commands[i]!);
    }
  }
  return out;
}

type FileSnapshot =
  | { readonly ok: true; readonly exists: true; readonly content: string; readonly mode: number }
  | { readonly ok: true; readonly exists: false }
  | { readonly ok: false };

function snapshotRegularFile(filePath: string): FileSnapshot {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return { ok: false };
    }
    return {
      ok: true,
      exists: true,
      content: readFileSync(filePath, "utf8"),
      mode: st.mode & 0o777,
    };
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { ok: true, exists: false };
    }
    return { ok: false };
  }
}

function restoreFileSnapshot(filePath: string, snap: FileSnapshot): void {
  if (!snap.ok) {
    return;
  }
  try {
    if (snap.exists) {
      atomicWriteFile(filePath, snap.content, snap.mode);
      if (process.platform !== "win32") {
        chmodSync(filePath, snap.mode);
      }
    } else {
      unlinkSync(filePath);
    }
  } catch {
    // Best-effort rollback.
  }
}

function restoreFileSnapshotIfUnchanged(
  filePath: string,
  expectedWrittenContent: string,
  snap: FileSnapshot,
): void {
  if (!snap.ok) {
    return;
  }
  const current = readRegularUtf8FileIfExists(filePath);
  if (!current.ok || current.content !== expectedWrittenContent) {
    return;
  }
  restoreFileSnapshot(filePath, snap);
}

function ensurePrivateDirNoSymlink(dirPath: string): boolean {
  try {
    const st = lstatSync(dirPath);
    if (st.isSymbolicLink() || !st.isDirectory()) {
      throw new Error("dir_not_regular");
    }
    return false;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }
  mkdirSync(dirPath, { mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(dirPath, 0o700);
  }
  return true;
}

function ensurePrivateDirTracked(dirPath: string): boolean {
  try {
    const st = statSync(dirPath);
    if (!st.isDirectory()) {
      throw new Error("dir_not_directory");
    }
    return false;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }
  try {
    lstatSync(dirPath);
    throw new Error("dir_not_directory");
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      throw err;
    }
  }
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (process.platform !== "win32") {
    chmodSync(dirPath, 0o700);
  }
  return true;
}

interface InstallLockHandle {
  readonly lockPath: string;
  readonly token: string;
}

type AcquireLockResult =
  | { readonly ok: true; readonly handle: InstallLockHandle }
  | { readonly ok: false; readonly reason: "in_progress" | "write_failed" };

function acquireInstallLock(lockPath: string): AcquireLockResult {
  try {
    const dirStat = statSync(dirname(lockPath));
    if (!dirStat.isDirectory()) {
      return { ok: false, reason: "write_failed" };
    }
  } catch {
    return { ok: false, reason: "write_failed" };
  }

  try {
    lstatSync(lockPath);
    return { ok: false, reason: "in_progress" };
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return { ok: false, reason: "write_failed" };
    }
  }

  const token = randomBytes(16).toString("hex");
  const flags =
    constants.O_WRONLY |
    constants.O_CREAT |
    constants.O_EXCL |
    (constants.O_NOFOLLOW ?? 0);

  let fd: number | null = null;
  let created = false;
  try {
    fd = openSync(lockPath, flags, 0o600);
    created = true;
    const payload = `${JSON.stringify({ schemaVersion: 1, pid: process.pid, token })}\n`;
    writeSync(fd, payload, undefined, "utf8");
    closeSync(fd);
    fd = null;
    if (process.platform !== "win32") {
      chmodSync(lockPath, 0o600);
    }
    return { ok: true, handle: { lockPath, token } };
  } catch (err) {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    if (created) {
      try {
        unlinkSync(lockPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "EEXIST") {
      return { ok: false, reason: "in_progress" };
    }
    return { ok: false, reason: "write_failed" };
  }
}

function releaseInstallLock(handle: InstallLockHandle): void {
  try {
    const st = lstatSync(handle.lockPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return;
    }
    const parsed: unknown = JSON.parse(readFileSync(handle.lockPath, "utf8"));
    if (!isPlainObject(parsed) || parsed.token !== handle.token) {
      return;
    }
    unlinkSync(handle.lockPath);
  } catch {
    // Never throw on release; preserve foreign or non-regular lock files.
  }
}

export function hostConfigUnchangedSince(
  filePath: string,
  plannedFrom: string | null,
): boolean {
  const current = readRegularUtf8FileIfExists(filePath);
  if (!current.ok) {
    return false;
  }
  return current.content === plannedFrom;
}

function stripMcpWorkspaceAst(root: JsonAstNode, realWorkspace: string): JsonAstNode {
  if (root.kind !== "object") {
    return root;
  }
  const wsNode = root.entries.get("workspaces");
  if (wsNode === undefined || wsNode.kind !== "array") {
    return root;
  }
  const kept: JsonAstNode[] = [];
  for (let i = 0; i < wsNode.items.length; i += 1) {
    const item = wsNode.items[i]!;
    if (item.kind === "object") {
      const pathNode = item.entries.get("path");
      if (pathNode !== undefined && pathNode.kind === "string") {
        const canonicalEntry =
          canonicalizeExistingOrParent(pathNode.value) ?? resolve(pathNode.value);
        if (canonicalEntry === realWorkspace) {
          continue;
        }
      }
    }
    kept.push(item);
  }
  const nextEntries = new Map(root.entries);
  nextEntries.set("workspaces", { kind: "array", items: kept });
  return { kind: "object", entries: nextEntries };
}

type McpConfigPlanError =
  | "mcp_config_not_regular"
  | "mcp_config_unparseable"
  | "mcp_config_unfaithful_json"
  | "principal_conflict"
  | "mcp_config_full"
  | "storage_root_invalid";

function mcpPlanErrorToOutput(
  mcpConfigPath: string,
  error: McpConfigPlanError,
): CliCommandOutput {
  if (error === "mcp_config_unfaithful_json") {
    return unfaithfulJsonCommandError("install", mcpConfigPath, "mcp_config_unfaithful_json");
  }
  return commandError("install", error);
}

function planMcpConfigUpdate(
  mcpPath: string,
  realWorkspace: string,
  principal: string,
  forbiddenRoots: readonly string[],
):
  | {
      readonly ok: true;
      readonly changed: boolean;
      readonly change: "added" | "updated" | "unchanged";
      readonly nextDoc: Readonly<Record<string, unknown>>;
      readonly nextContent: string | null;
    }
  | {
      readonly ok: false;
      readonly error: McpConfigPlanError;
    } {
  const readRes = readRegularUtf8FileIfExists(mcpPath);
  if (!readRes.ok) {
    return {
      ok: false,
      error: readRes.reason === "invalid_utf8" ? "mcp_config_unparseable" : "mcp_config_not_regular",
    };
  }

  if (readRes.content === null) {
    const nextDoc: Record<string, unknown> = {
      schemaVersion: 1,
      workspaces: [{ path: realWorkspace, authenticatedPrincipal: principal }],
    };
    const nextContent = jsonStdout(nextDoc);
    if (Buffer.byteLength(nextContent, "utf8") > MAX_MCP_CONFIG_BYTES) {
      return { ok: false, error: "mcp_config_full" };
    }
    return {
      ok: true,
      changed: true,
      change: "added",
      nextDoc,
      nextContent,
    };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.content);
  } catch {
    return { ok: false, error: "mcp_config_unparseable" };
  }
  if (!isPlainObject(parsed) || parsed.schemaVersion !== 1 || !Array.isArray(parsed.workspaces)) {
    return { ok: false, error: "mcp_config_unparseable" };
  }

  const existingWorkspaces: unknown[] = [];
  let matched = false;
  for (let i = 0; i < parsed.workspaces.length; i += 1) {
    const item = parsed.workspaces[i];
    if (
      !isPlainObject(item) ||
      typeof item.path !== "string" ||
      typeof item.authenticatedPrincipal !== "string"
    ) {
      return { ok: false, error: "mcp_config_unparseable" };
    }
    const canonicalEntry = canonicalizeExistingOrParent(item.path) ?? resolve(item.path);
    if (canonicalEntry === realWorkspace) {
      if (item.authenticatedPrincipal !== principal) {
        return { ok: false, error: "principal_conflict" };
      }
      matched = true;
    }
    existingWorkspaces.push(item);
  }

  if (matched) {
    return {
      ok: true,
      changed: false,
      change: "unchanged",
      nextDoc: parsed,
      nextContent: null,
    };
  }

  if (existingWorkspaces.length >= MAX_MCP_WORKSPACES) {
    return { ok: false, error: "mcp_config_full" };
  }

  const nextDoc: Record<string, unknown> = {
    ...parsed,
    workspaces: [
      ...existingWorkspaces,
      { path: realWorkspace, authenticatedPrincipal: principal },
    ],
  };
  const nextContent = jsonStdout(nextDoc);
  if (Buffer.byteLength(nextContent, "utf8") > MAX_MCP_CONFIG_BYTES) {
    return { ok: false, error: "mcp_config_full" };
  }

  if (Object.prototype.hasOwnProperty.call(parsed, "storageRoot")) {
    if (
      typeof parsed.storageRoot !== "string" ||
      trustedStorageRoot({ root: parsed.storageRoot, forbiddenRoots }, realWorkspace) === null
    ) {
      return { ok: false, error: "storage_root_invalid" };
    }
  }

  // Spec §16.2: Verify preservation of all other mcp.json content using §15.1 common check.
  const pres = checkJsonPreservation(readRes.content, nextContent, (root) =>
    stripMcpWorkspaceAst(root, realWorkspace),
  );
  if (!pres.ok) {
    return {
      ok: false,
      error: pres.reason === "invalid_json" ? "mcp_config_unparseable" : "mcp_config_unfaithful_json",
    };
  }

  return {
    ok: true,
    changed: true,
    change: "updated",
    nextDoc,
    nextContent,
  };
}

type HookConfigPlanError =
  | "hook_config_not_utf8"
  | "hook_config_not_regular"
  | "hook_config_unparseable"
  | "hook_config_invalid"
  | "hook_config_unfaithful_json"
  | "hook_config_workspace_mismatch"
  | "hook_config_principal_mismatch"
  | "existing_agy_data_dir_missing";

function hookPlanErrorToOutput(
  hookConfigPath: string,
  error: HookConfigPlanError,
  missingAgyDataDir?: string,
): CliCommandOutput {
  if (error === "hook_config_not_utf8") {
    return invalidUtf8CommandError("install", hookConfigPath, "hook_config_not_utf8");
  }
  if (error === "hook_config_unfaithful_json") {
    return unfaithfulJsonCommandError("install", hookConfigPath, "hook_config_unfaithful_json");
  }
  if (error === "existing_agy_data_dir_missing") {
    const dirLabel = missingAgyDataDir ?? "(unknown)";
    const detail = `existing agyDataDir (${dirLabel}) does not exist; specify a directory with: install --host agy --agy-data-dir <dir>`;
    return {
      exitCode: 2,
      stdout: jsonStdout({
        action: "install",
        error: "existing_agy_data_dir_missing",
        agyDataDir: dirLabel,
        message: detail,
      }),
      stderr: `learning-scientist install: ${detail}\n`,
    };
  }
  return commandError("install", error);
}

export function isValidPrincipal(principal: unknown): principal is string {
  return (
    typeof principal === "string" &&
    principal.trim().length > 0 &&
    principal.trim() === principal &&
    principal.length <= 128 &&
    !hasControlChar(principal)
  );
}

export function checkExistingAgyDataDir(rawDir: string): "ok" | "missing" | "invalid" {
  let trimmed = rawDir;
  while (trimmed.length > 1 && (trimmed.endsWith("/") || trimmed.endsWith(sep))) {
    trimmed = trimmed.slice(0, -1);
  }
  try {
    const lst = lstatSync(trimmed);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return "invalid";
    }
    const real = realpathSync(trimmed);
    if (!statSync(real).isDirectory()) {
      return "invalid";
    }
    return "ok";
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return "missing";
    }
    return "invalid";
  }
}

function isValidExistingAuditLogPath(
  rawAuditLog: unknown,
  defaultAuditLog: string,
  allForbidden: readonly string[],
): rawAuditLog is string {
  if (!isNonEmptyAbsolutePath(rawAuditLog)) {
    return false;
  }
  if (rawAuditLog.endsWith("/") || rawAuditLog.endsWith(sep)) {
    return false;
  }
  const anchored = resolveParentAnchoredPath(rawAuditLog);
  const canonical = canonicalizeExistingOrParent(rawAuditLog);
  if (
    anchored === null ||
    canonical === null ||
    isPathInAnyRoot(anchored, allForbidden) ||
    isPathInAnyRoot(canonical, allForbidden)
  ) {
    return false;
  }
  if (rawAuditLog !== defaultAuditLog) {
    try {
      const parentReal = realpathSync(dirname(rawAuditLog));
      if (!statSync(parentReal).isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  try {
    const st = lstatSync(rawAuditLog);
    if (st.isSymbolicLink() || !st.isFile()) {
      return false;
    }
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return false;
    }
  }
  return true;
}

function stripHookConfigKeysAst(
  root: JsonAstNode,
  keysToStrip: ReadonlySet<string>,
): JsonAstNode {
  if (root.kind !== "object") {
    return root;
  }
  const nextEntries = new Map(root.entries);
  for (const key of keysToStrip) {
    nextEntries.delete(key);
  }
  return { kind: "object", entries: nextEntries };
}

// Spec §16.1: Merge existing hook project config instead of replacing; preserve user settings,
// fill defaults only for missing fields, reject invalid/unfaithful/mismatched configs.
function planHookConfigUpdate(input: {
  readonly host: SupportedHost;
  readonly hookConfigPath: string;
  readonly realWorkspace: string;
  readonly principal: string;
  readonly hostVersion?: string;
  readonly defaultAuditLog: string;
  readonly codexHome?: string;
  readonly agyDataDir?: string;
  readonly agyDataDirExplicit?: boolean;
  readonly agyStateDir?: string;
  readonly forbiddenRoots: readonly string[];
}):
  | {
      readonly ok: true;
      readonly hookConfig: Record<string, unknown>;
      readonly nextContent: string;
    }
  | {
      readonly ok: false;
      readonly error: HookConfigPlanError;
      readonly missingAgyDataDir?: string;
    } {
  const buildConfig = (opts: {
    readonly agyDataDir?: string;
    readonly opencodeVersion?: string;
    readonly contextBudgetBytes?: number;
    readonly auditLog: string;
    readonly tagTable: boolean;
    readonly textPrefetch: boolean;
    readonly storageRoot?: string;
  }): Record<string, unknown> => {
    const base: Record<string, unknown> =
      input.host === "claude-code"
        ? {
            schemaVersion: 1,
            workspace: input.realWorkspace,
            authenticatedPrincipal: input.principal,
            claudeCodeVersion: input.hostVersion!,
          }
        : input.host === "codex"
          ? {
              schemaVersion: 1,
              workspace: input.realWorkspace,
              authenticatedPrincipal: input.principal,
              codexHome: input.codexHome!,
              codexVersion: input.hostVersion!,
            }
          : input.host === "opencode"
            ? {
                schemaVersion: 1,
                workspace: input.realWorkspace,
                authenticatedPrincipal: input.principal,
                ...(opts.opencodeVersion !== undefined
                  ? { opencodeVersion: opts.opencodeVersion }
                  : input.hostVersion !== undefined
                    ? { opencodeVersion: input.hostVersion }
                    : {}),
              }
            : {
                schemaVersion: 1,
                workspace: input.realWorkspace,
                authenticatedPrincipal: input.principal,
                agyVersion: input.hostVersion!,
                agyDataDir: opts.agyDataDir ?? input.agyDataDir!,
                stateDir: input.agyStateDir!,
              };
    return {
      ...base,
      ...(opts.contextBudgetBytes !== undefined
        ? { contextBudgetBytes: opts.contextBudgetBytes }
        : {}),
      auditLog: opts.auditLog,
      tagTable: opts.tagTable,
      textPrefetch: opts.textPrefetch,
      ...(opts.storageRoot !== undefined ? { storageRoot: opts.storageRoot } : {}),
    };
  };

  const readRes = readRegularUtf8FileIfExists(input.hookConfigPath);
  if (!readRes.ok) {
    return {
      ok: false,
      error: readRes.reason === "invalid_utf8" ? "hook_config_not_utf8" : "hook_config_not_regular",
    };
  }

  if (readRes.content === null) {
    const freshConfig = buildConfig({
      auditLog: input.defaultAuditLog,
      tagTable: true,
      textPrefetch: true,
    });
    return {
      ok: true,
      hookConfig: freshConfig,
      nextContent: jsonStdout(freshConfig),
    };
  }

  if (Buffer.byteLength(readRes.content, "utf8") > MAX_HOOK_CONFIG_BYTES) {
    return { ok: false, error: "hook_config_invalid" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(readRes.content);
  } catch {
    return { ok: false, error: "hook_config_unparseable" };
  }
  if (!isPlainObject(parsed)) {
    return { ok: false, error: "hook_config_unparseable" };
  }

  const hostSpecificKeys =
    input.host === "claude-code"
      ? ["claudeCodeVersion"]
      : input.host === "codex"
        ? ["codexHome", "codexVersion"]
        : input.host === "opencode"
          ? ["opencodeVersion"]
          : ["agyVersion", "agyDataDir", "stateDir"];
  const allowedKeys = new Set<string>([
    "schemaVersion",
    "workspace",
    "authenticatedPrincipal",
    ...hostSpecificKeys,
    "contextBudgetBytes",
    "tagTable",
    "textPrefetch",
    "auditLog",
    "storageRoot",
  ]);

  for (const key of Object.keys(parsed)) {
    if (!allowedKeys.has(key)) {
      return { ok: false, error: "hook_config_invalid" };
    }
  }

  if (parsed.schemaVersion !== 1) {
    return { ok: false, error: "hook_config_invalid" };
  }

  if (!isNonEmptyAbsolutePath(parsed.workspace)) {
    return { ok: false, error: "hook_config_invalid" };
  }
  const canonicalExistingWs =
    canonicalizeExistingOrParent(parsed.workspace) ?? resolve(parsed.workspace);
  if (canonicalExistingWs !== input.realWorkspace) {
    return { ok: false, error: "hook_config_workspace_mismatch" };
  }

  if (
    typeof parsed.authenticatedPrincipal !== "string" ||
    parsed.authenticatedPrincipal.length === 0 ||
    parsed.authenticatedPrincipal.trim() !== parsed.authenticatedPrincipal ||
    hasControlChar(parsed.authenticatedPrincipal)
  ) {
    return { ok: false, error: "hook_config_invalid" };
  }
  if (parsed.authenticatedPrincipal !== input.principal) {
    return { ok: false, error: "hook_config_principal_mismatch" };
  }

  const isNonEmptyCleanString = (val: unknown): val is string =>
    typeof val === "string" && val.trim().length > 0 && !hasControlChar(val);

  let existingOpencodeVersion: string | undefined;
  if (input.host === "claude-code") {
    if (!isNonEmptyCleanString(parsed.claudeCodeVersion)) {
      return { ok: false, error: "hook_config_invalid" };
    }
  } else if (input.host === "codex") {
    if (
      !isNonEmptyAbsolutePath(parsed.codexHome) ||
      !isNonEmptyCleanString(parsed.codexVersion)
    ) {
      return { ok: false, error: "hook_config_invalid" };
    }
  } else if (input.host === "opencode") {
    if (Object.prototype.hasOwnProperty.call(parsed, "opencodeVersion")) {
      if (!isNonEmptyCleanString(parsed.opencodeVersion)) {
        return { ok: false, error: "hook_config_invalid" };
      }
      existingOpencodeVersion = parsed.opencodeVersion;
    }
  } else {
    if (
      !isNonEmptyCleanString(parsed.agyVersion) ||
      !isNonEmptyAbsolutePath(parsed.agyDataDir) ||
      !isNonEmptyAbsolutePath(parsed.stateDir)
    ) {
      return { ok: false, error: "hook_config_invalid" };
    }
  }

  const allForbidden = normalizeForbiddenRoots([input.realWorkspace, ...input.forbiddenRoots]);

  const hasContextBudget = Object.prototype.hasOwnProperty.call(parsed, "contextBudgetBytes");
  let contextBudgetBytes: number | undefined;
  if (hasContextBudget) {
    if (typeof parsed.contextBudgetBytes !== "number" || !Number.isFinite(parsed.contextBudgetBytes)) {
      return { ok: false, error: "hook_config_invalid" };
    }
    contextBudgetBytes = parsed.contextBudgetBytes;
  }

  const hasTagTable = Object.prototype.hasOwnProperty.call(parsed, "tagTable");
  let tagTable = true;
  if (hasTagTable) {
    if (typeof parsed.tagTable !== "boolean") {
      return { ok: false, error: "hook_config_invalid" };
    }
    tagTable = parsed.tagTable;
  }

  const hasTextPrefetch = Object.prototype.hasOwnProperty.call(parsed, "textPrefetch");
  let textPrefetch = true;
  if (hasTextPrefetch) {
    if (typeof parsed.textPrefetch !== "boolean") {
      return { ok: false, error: "hook_config_invalid" };
    }
    textPrefetch = parsed.textPrefetch;
  }

  const hasAuditLog = Object.prototype.hasOwnProperty.call(parsed, "auditLog");
  let auditLog = input.defaultAuditLog;
  if (hasAuditLog) {
    if (!isValidExistingAuditLogPath(parsed.auditLog, input.defaultAuditLog, allForbidden)) {
      return { ok: false, error: "hook_config_invalid" };
    }
    auditLog = parsed.auditLog;
  }

  const hasStorageRoot = Object.prototype.hasOwnProperty.call(parsed, "storageRoot");
  let storageRoot: string | undefined;
  if (hasStorageRoot) {
    if (
      typeof parsed.storageRoot !== "string" ||
      trustedStorageRoot(
        { root: parsed.storageRoot, forbiddenRoots: input.forbiddenRoots },
        input.realWorkspace,
      ) === null
    ) {
      return { ok: false, error: "hook_config_invalid" };
    }
    storageRoot = parsed.storageRoot;
  }

  // Spec §17.1: Priority for agyDataDir is explicit --agy-data-dir > existing valid config > probed default.
  let effectiveAgyDataDir: string | undefined;
  if (input.host === "agy") {
    if (input.agyDataDirExplicit === true) {
      effectiveAgyDataDir = input.agyDataDir!;
    } else {
      effectiveAgyDataDir = parsed.agyDataDir as string;
      const dirCheck = checkExistingAgyDataDir(effectiveAgyDataDir);
      if (dirCheck === "missing") {
        return {
          ok: false,
          error: "existing_agy_data_dir_missing",
          missingAgyDataDir: effectiveAgyDataDir,
        };
      }
      if (dirCheck === "invalid") {
        return { ok: false, error: "hook_config_invalid" };
      }
    }
  }

  const effectiveOpencodeVersion =
    input.host === "opencode" ? (input.hostVersion ?? existingOpencodeVersion) : undefined;
  const mergedConfig = buildConfig({
    ...(effectiveAgyDataDir !== undefined ? { agyDataDir: effectiveAgyDataDir } : {}),
    ...(effectiveOpencodeVersion !== undefined ? { opencodeVersion: effectiveOpencodeVersion } : {}),
    ...(contextBudgetBytes !== undefined ? { contextBudgetBytes } : {}),
    auditLog,
    tagTable,
    textPrefetch,
    ...(storageRoot !== undefined ? { storageRoot } : {}),
  });
  const nextContent = jsonStdout(mergedConfig);

  // Only install-determined fields (except schemaVersion=1) and newly defaulted missing fields may differ.
  const allowedChangedKeys = new Set<string>([
    "workspace",
    "authenticatedPrincipal",
    ...hostSpecificKeys,
  ]);
  if (input.host === "agy" && input.agyDataDirExplicit !== true) {
    allowedChangedKeys.delete("agyDataDir");
  }
  if (!hasAuditLog) {
    allowedChangedKeys.add("auditLog");
  }
  if (!hasTagTable) {
    allowedChangedKeys.add("tagTable");
  }
  if (!hasTextPrefetch) {
    allowedChangedKeys.add("textPrefetch");
  }

  const pres = checkJsonPreservation(readRes.content, nextContent, (root) =>
    stripHookConfigKeysAst(root, allowedChangedKeys),
  );
  if (!pres.ok) {
    return {
      ok: false,
      error: pres.reason === "invalid_json" ? "hook_config_unparseable" : "hook_config_unfaithful_json",
    };
  }

  return {
    ok: true,
    hookConfig: mergedConfig,
    nextContent,
  };
}

function ensurePrivateDir(dirPath: string): void {
  const existed = existsSync(dirPath);
  mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  if (!existed && process.platform !== "win32") {
    chmodSync(dirPath, 0o700);
  }
}

function validateWrittenHookConfig(
  host: SupportedHost,
  hookConfigPath: string,
  forbiddenRoots: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  if (host === "claude-code") {
    return loadClaudeHookConfig(hookConfigPath, forbiddenRoots, env).ok;
  }
  if (host === "codex") {
    return loadCodexHookConfig(hookConfigPath, forbiddenRoots).ok;
  }
  if (host === "opencode") {
    return loadOpencodeHookConfig(hookConfigPath, forbiddenRoots, env).ok;
  }
  return loadAgyHookConfig(hookConfigPath, forbiddenRoots, env).ok;
}

export function runInstallMcpCommand(input: InstallMcpCommandInput): CliCommandOutput {
  const effectivePlatform = input.platform !== undefined ? input.platform : process.platform;
  const effectiveForbidden =
    input.forbiddenRoots !== undefined
      ? input.forbiddenRoots
      : defaultForbiddenRoots(input.env);

  // N-3: workspace_invalid
  const realWorkspace = resolveValidWorkspace(input.workspace);
  if (realWorkspace === null) {
    return commandError("install", "workspace_invalid");
  }

  // N-3: principal_invalid
  const principal = input.principal;
  if (!isValidPrincipal(principal)) {
    return commandError("install", "principal_invalid");
  }

  // N-3: storage_root_invalid
  const userHome = resolveUserHome(input.env);
  const lsHome = resolveLearningHome(input.env, userHome);
  if (
    !isNonEmptyAbsolutePath(lsHome) ||
    trustedStorageRoot({ root: lsHome, forbiddenRoots: effectiveForbidden }, realWorkspace) === null
  ) {
    return commandError("install", "storage_root_invalid");
  }
  try {
    const lsStat = statSync(lsHome);
    if (!lsStat.isDirectory()) {
      return commandError("install", "storage_root_invalid");
    }
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return commandError("install", "storage_root_invalid");
    }
  }

  // N-3: bin_invalid (no path_unquotable check because MCP config does not pass through a shell)
  const isStandalone =
    input.standalone !== undefined ? input.standalone : isStandaloneBinary();
  let defaultBinPath: string;
  if (effectivePlatform === "win32") {
    if (isStandalone) {
      defaultBinPath = join(lsHome, "bin", "learning-scientist.exe");
    } else {
      const winJsPath = join(lsHome, "bin", "cli.mjs");
      let hasWinJs = false;
      try {
        hasWinJs = statSync(winJsPath).isFile();
      } catch {
        hasWinJs = false;
      }
      defaultBinPath = hasWinJs ? winJsPath : join(lsHome, "bin", "learning-scientist.exe");
    }
  } else {
    defaultBinPath = defaultBinaryPathFor(lsHome);
  }
  const binPath = input.bin !== undefined ? input.bin : defaultBinPath;
  if (!isNonEmptyAbsolutePath(binPath)) {
    return commandError("install", "bin_invalid");
  }
  const allForbidden = normalizeForbiddenRoots([realWorkspace, ...effectiveForbidden]);
  const canonicalBin = canonicalizeExistingOrParent(binPath);
  const anchoredBin = resolveParentAnchoredPath(binPath);
  if (
    canonicalBin === null ||
    isPathInAnyRoot(canonicalBin, allForbidden) ||
    (anchoredBin !== null && isPathInAnyRoot(anchoredBin, allForbidden))
  ) {
    return commandError("install", "bin_invalid");
  }
  let binExists = false;
  try {
    binExists = statSync(binPath).isFile();
  } catch {
    binExists = false;
  }
  if (input.apply && !binExists) {
    return commandError("install", "bin_invalid");
  }

  const mcpConfigPath = mcpConfigPathFor(lsHome);
  const mcpPlan = planMcpConfigUpdate(mcpConfigPath, realWorkspace, principal, effectiveForbidden);
  if (!mcpPlan.ok) {
    return mcpPlanErrorToOutput(mcpConfigPath, mcpPlan.error);
  }

  const isJsEntry = binPath.toLowerCase().endsWith(".mjs");
  let mcpCommand = binPath;
  if (isJsEntry) {
    const resolvedNode = resolveNodeForJs(input.env, effectivePlatform, isStandalone);
    if (resolvedNode === null) {
      return commandError("install", "node_not_found");
    }
    mcpCommand = resolvedNode;
  }
  const mcpArgs = isJsEntry
    ? [binPath, "mcp", "--config", mcpConfigPath, "--workspace", realWorkspace]
    : ["mcp", "--config", mcpConfigPath, "--workspace", realWorkspace];
  const mcpServerCommand = [mcpCommand, ...mcpArgs];
  const includeEnv = hasLearningHomeOverride(input.env);
  const envBlock = { LEARNING_SCIENTIST_HOME: lsHome };
  const clientConfigs = {
    mcpServers: {
      mcpServers: {
        "learning-scientist": {
          command: mcpCommand,
          args: mcpArgs,
          ...(includeEnv ? { env: envBlock } : {}),
        },
      },
    },
    vscode: {
      servers: {
        "learning-scientist": {
          type: "stdio",
          command: mcpCommand,
          args: mcpArgs,
          ...(includeEnv ? { env: envBlock } : {}),
        },
      },
    },
    opencode: {
      mcp: {
        "learning-scientist": {
          type: "local",
          command: mcpServerCommand,
          enabled: true,
          ...(includeEnv ? { environment: envBlock } : {}),
        },
      },
    },
    opencodeV2: {
      mcp: {
        servers: {
          "learning-scientist": {
            type: "local",
            command: mcpServerCommand,
            ...(includeEnv ? { environment: envBlock } : {}),
          },
        },
      },
    },
    grok: {
      toml:
        [
          "[mcp_servers.learning-scientist]",
          `command = ${tomlBasicString(mcpCommand)}`,
          `args = [${mcpArgs.map(tomlBasicString).join(", ")}]`,
          ...(includeEnv
            ? [
                "",
                "[mcp_servers.learning-scientist.env]",
                `LEARNING_SCIENTIST_HOME = ${tomlBasicString(lsHome)}`,
              ]
            : []),
        ].join("\n") + "\n",
    },
  };
  const notes: string[] = [];
  if (!binExists) {
    notes.push("binary_missing");
  }

  if (!input.apply) {
    return {
      exitCode: 0,
      stdout: jsonStdout({
        action: "install",
        host: "mcp",
        applied: false,
        workspace: realWorkspace,
        mcpConfigPath,
        mcpConfigChange: mcpPlan.change,
        mcpServerCommand,
        clientConfigs,
        notes,
      }),
      stderr: "",
    };
  }

  const configDir = join(lsHome, "config");
  const lockPath = join(configDir, "install.lock");
  let lsHomeCreated = false;
  let configDirCreated = false;
  let mcpWritten = false;
  let appliedChange = mcpPlan.change;
  let lock: InstallLockHandle | null = null;
  try {
    lsHomeCreated = ensurePrivateDirTracked(lsHome);
    configDirCreated = ensurePrivateDirTracked(configDir);
    const lockRes = acquireInstallLock(lockPath);
    if (!lockRes.ok) {
      if (lockRes.reason === "in_progress") {
        return lockConflictError("install", lockPath);
      }
      return commandError("install", "write_failed");
    }
    lock = lockRes.handle;

    const liveMcpPlan = planMcpConfigUpdate(
      mcpConfigPath,
      realWorkspace,
      principal,
      effectiveForbidden,
    );
    if (!liveMcpPlan.ok) {
      return mcpPlanErrorToOutput(mcpConfigPath, liveMcpPlan.error);
    }
    appliedChange = liveMcpPlan.change;
    if (liveMcpPlan.changed && liveMcpPlan.nextContent !== null) {
      const mcpSnap = snapshotRegularFile(mcpConfigPath);
      if (!mcpSnap.ok) {
        return commandError("install", "write_failed");
      }
      atomicWriteFile(mcpConfigPath, liveMcpPlan.nextContent, 0o600);
      mcpWritten = true;
    }
  } catch {
    return commandError("install", "write_failed");
  } finally {
    if (lock !== null) {
      releaseInstallLock(lock);
    }
    if (!mcpWritten) {
      if (configDirCreated) {
        try {
          rmdirSync(configDir);
        } catch {
          // Only remove if empty.
        }
      }
      if (lsHomeCreated) {
        try {
          rmdirSync(lsHome);
        } catch {
          // Only remove if empty.
        }
      }
    }
  }

  return {
    exitCode: 0,
    stdout: jsonStdout({
      action: "install",
      host: "mcp",
      applied: true,
      workspace: realWorkspace,
      mcpConfigPath,
      mcpConfigChange: appliedChange,
      mcpServerCommand,
      clientConfigs,
      notes,
    }),
    stderr: "",
  };
}

function resolveOpencodePluginRenderOptions(input: {
  readonly existingHostText: string | null;
  readonly hookConfig: Readonly<Record<string, unknown>>;
}): {
  readonly effectiveVersion?: string;
  readonly apiVersion?: OpencodePluginApiVersion;
  readonly undeclaredKeepingV1: boolean;
} {
  const rawVersion =
    typeof input.hookConfig.opencodeVersion === "string"
      ? input.hookConfig.opencodeVersion
      : undefined;
  const effectiveVersion =
    rawVersion !== undefined && parseOpencodeMajorVersion(rawVersion) !== null
      ? rawVersion
      : undefined;
  if (effectiveVersion !== undefined) {
    return { effectiveVersion, undeclaredKeepingV1: false };
  }
  const isExistingManagedV1 =
    input.existingHostText !== null &&
    hasOpencodePluginOwnershipMarker(input.existingHostText) &&
    detectOpencodePluginApiVersion(input.existingHostText) === 1;
  if (isExistingManagedV1) {
    return { apiVersion: 1, undeclaredKeepingV1: true };
  }
  return { apiVersion: 2, undeclaredKeepingV1: false };
}

export function runInstallCommand(input: InstallCommandInput): CliCommandOutput {
  // N-4: Refuse hook installation on Windows before any other validation or writes.
  const effectivePlatform = input.platform !== undefined ? input.platform : process.platform;
  if (effectivePlatform === "win32") {
    return {
      exitCode: 2,
      stdout: jsonStdout({ action: "install", error: "hooks_unsupported_on_windows" }),
      stderr:
        "learning-scientist install: hooks_unsupported_on_windows (use learning-scientist install --host mcp on Windows)\n",
    };
  }

  const nowMs = input.now ? input.now() : Date.now();
  const effectiveForbidden =
    input.forbiddenRoots !== undefined
      ? input.forbiddenRoots
      : defaultForbiddenRoots(input.env);

  // I-2.1: workspace_invalid
  const realWorkspace = resolveValidWorkspace(input.workspace);
  if (realWorkspace === null) {
    return commandError("install", "workspace_invalid");
  }

  // I-2.2: principal_invalid
  const principal = input.principal;
  if (!isValidPrincipal(principal)) {
    return commandError("install", "principal_invalid");
  }

  // I-2.3: host_version_unsupported
  const hostVersion = input.hostVersion;
  if (input.host === "opencode") {
    if (hostVersion !== undefined && !assessHostVersion("opencode", hostVersion)) {
      return commandError("install", "host_version_unsupported");
    }
  } else if (typeof hostVersion !== "string" || !assessHostVersion(input.host, hostVersion)) {
    return commandError("install", "host_version_unsupported");
  }

  // I-2.4: storage_root_invalid
  const userHome = resolveUserHome(input.env);
  const lsHome = resolveLearningHome(input.env, userHome);
  if (
    !isNonEmptyAbsolutePath(lsHome) ||
    trustedStorageRoot({ root: lsHome, forbiddenRoots: effectiveForbidden }, realWorkspace) === null
  ) {
    return commandError("install", "storage_root_invalid");
  }
  try {
    const lsStat = statSync(lsHome);
    if (!lsStat.isDirectory()) {
      return commandError("install", "storage_root_invalid");
    }
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return commandError("install", "storage_root_invalid");
    }
  }

  // I-2.5: bin_invalid
  const binPath = input.bin !== undefined ? input.bin : defaultBinaryPathFor(lsHome);
  if (!isNonEmptyAbsolutePath(binPath)) {
    return commandError("install", "bin_invalid");
  }
  const allForbidden = normalizeForbiddenRoots([realWorkspace, ...effectiveForbidden]);
  const canonicalBin = canonicalizeExistingOrParent(binPath);
  const anchoredBin = resolveParentAnchoredPath(binPath);
  if (
    canonicalBin === null ||
    isPathInAnyRoot(canonicalBin, allForbidden) ||
    (anchoredBin !== null && isPathInAnyRoot(anchoredBin, allForbidden))
  ) {
    return commandError("install", "bin_invalid");
  }
  let binExists = false;
  try {
    binExists = statSync(binPath).isFile();
  } catch {
    binExists = false;
  }
  if (input.apply && !binExists) {
    return commandError("install", "bin_invalid");
  }

  // I-2.6: agy_data_dir_invalid (agy only)
  let agyDataDir: string | undefined;
  if (input.host === "agy") {
    agyDataDir =
      input.agyDataDir !== undefined
        ? input.agyDataDir
        : defaultAgyDataDirFor(userHome, hostVersion!);
    if (!isNonEmptyAbsolutePath(agyDataDir)) {
      return commandError("install", "agy_data_dir_invalid");
    }
  }

  // P-3 & P-4 derived paths
  const ns = workspaceNamespaceFor(realWorkspace);
  const hookConfigPath = hookConfigPathFor(lsHome, input.host, ns);
  const auditLog = auditLogPathFor(lsHome, input.host, ns);
  const mcpConfigPath = mcpConfigPathFor(lsHome);
  const hostConfigPath = resolveHostConfigPath(input.host, input.env, userHome, realWorkspace);
  if (hostConfigPath === null) {
    return commandError("install", "workspace_invalid");
  }

  // I-2.7: path_unquotable (OpenCode spawns via argv array without shell)
  const renderOpencodeForPlan = (opts: {
    readonly effectiveVersion?: string;
    readonly apiVersion?: OpencodePluginApiVersion;
  }): string =>
    renderOpencodePlugin({
      binPath,
      hookConfigPath,
      ...(hasLearningHomeOverride(input.env) ? { lsHome } : {}),
      ...(opts.effectiveVersion !== undefined ? { hostVersion: opts.effectiveVersion } : {}),
      ...(opts.apiVersion !== undefined ? { apiVersion: opts.apiVersion } : {}),
    });
  const initialOpencodePluginText =
    input.host === "opencode"
      ? renderOpencodeForPlan(
          hostVersion !== undefined ? { effectiveVersion: hostVersion } : {},
        )
      : undefined;
  const builtCmds =
    input.host === "opencode"
      ? {
          ok: true as const,
          commands: [`${binPath} hook opencode --config ${hookConfigPath}`],
          marker: hookConfigPath,
        }
      : buildHookCommands({
          host: input.host,
          binPath,
          hookConfigPath,
          lsHome,
          includeLsHomePrefix: hasLearningHomeOverride(input.env),
        });
  if (!builtCmds.ok) {
    return commandError("install", "path_unquotable");
  }

  // H-2 & I-2.8: AGY .agents / OpenCode .opencode dir safety and host_config_not_regular
  if (!isHostConfigParentDirSafe(input.host, hostConfigPath)) {
    return commandError("install", "host_config_not_regular");
  }
  const hostRead = readRegularUtf8FileIfExists(hostConfigPath);
  if (!hostRead.ok) {
    if (hostRead.reason === "invalid_utf8") {
      return invalidUtf8CommandError("install", hostConfigPath);
    }
    return commandError("install", "host_config_not_regular");
  }

  // I-2.9: host_config_unparseable or host_config_conflict (O-3 exact owned commands)
  const ownedCommands = knownOwnedHookCommands({
    host: input.host,
    lsHome,
    hookConfigPath,
    env: input.env,
  });
  let merged = mergeHostConfig({
    host: input.host,
    rawText: hostRead.content,
    ns,
    commands: builtCmds.commands,
    marker: builtCmds.marker,
    ownedCommands,
    ...(initialOpencodePluginText !== undefined ? { pluginContent: initialOpencodePluginText } : {}),
  });
  if (!merged.ok) {
    if (merged.error === "host_config_unfaithful_json") {
      return unfaithfulJsonCommandError("install", hostConfigPath);
    }
    return commandError("install", merged.error);
  }

  // I-2.10: mcp_config_not_regular, mcp_config_unparseable, mcp_config_unfaithful_json, principal_conflict, mcp_config_full, or storage_root_invalid
  const mcpPlan = planMcpConfigUpdate(mcpConfigPath, realWorkspace, principal, effectiveForbidden);
  if (!mcpPlan.ok) {
    return mcpPlanErrorToOutput(mcpConfigPath, mcpPlan.error);
  }

  // I-3 & Spec §16.1: Merge existing hook project config (preserve user settings, default only missing fields).
  const codexHome = input.host === "codex" ? resolveCodexHome(input.env, userHome) : undefined;
  const agyStateDir = input.host === "agy" ? agyStateDirFor(lsHome, ns) : undefined;
  const hookPlan = planHookConfigUpdate({
    host: input.host,
    hookConfigPath,
    realWorkspace,
    principal,
    ...(hostVersion !== undefined ? { hostVersion } : {}),
    defaultAuditLog: auditLog,
    ...(codexHome !== undefined ? { codexHome } : {}),
    ...(agyDataDir !== undefined ? { agyDataDir, agyDataDirExplicit: input.agyDataDir !== undefined } : {}),
    ...(agyStateDir !== undefined ? { agyStateDir } : {}),
    forbiddenRoots: effectiveForbidden,
  });
  if (!hookPlan.ok) {
    return hookPlanErrorToOutput(hookConfigPath, hookPlan.error, hookPlan.missingAgyDataDir);
  }
  const hookConfig = hookPlan.hookConfig;
  let opencodeUndeclaredKeepingV1 = false;
  if (input.host === "opencode") {
    const opencodePlan = resolveOpencodePluginRenderOptions({
      existingHostText: hostRead.content,
      hookConfig,
    });
    opencodeUndeclaredKeepingV1 = opencodePlan.undeclaredKeepingV1;
    if (opencodePlan.effectiveVersion !== hostVersion || opencodePlan.apiVersion !== undefined) {
      const resolvedMerged = mergeHostConfig({
        host: input.host,
        rawText: hostRead.content,
        ns,
        commands: builtCmds.commands,
        marker: builtCmds.marker,
        ownedCommands,
        pluginContent: renderOpencodeForPlan(opencodePlan),
      });
      if (!resolvedMerged.ok) {
        return commandError("install", resolvedMerged.error);
      }
      merged = resolvedMerged;
    }
  }

  const notes: string[] = [];
  if (!binExists) {
    notes.push("binary_missing");
  }
  if (input.host === "codex") {
    notes.push("codex_trust_required");
  }
  if (opencodeUndeclaredKeepingV1) {
    notes.push("opencode_host_version_undeclared");
  }

  const mcpServerCommand = [binPath, "mcp", "--config", mcpConfigPath];

  if (!input.apply) {
    return {
      exitCode: 0,
      stdout: jsonStdout({
        action: "install",
        host: input.host,
        applied: false,
        workspace: realWorkspace,
        hookConfigPath,
        hookConfig,
        hostConfigPath,
        hostConfigChange: merged.change,
        backupPath: null,
        hookCommands: builtCmds.commands,
        mcpConfigPath,
        mcpServerCommand,
        notes,
      }),
      stderr: "",
    };
  }

  // W-1, V-1, O-4: Exclusive install lock after validation and planning, post-lock re-check and
  // mcp.json replanning, install record before host config, and content-guarded rollback.
  let backupPath: string | null = null;
  let appliedHostConfigChange = merged.change;
  let appliedHookConfig: Record<string, unknown> = hookConfig;
  let hookSnap: FileSnapshot | null = null;
  let hookWrittenContent: string | null = null;
  let mcpSnap: FileSnapshot | null = null;
  let mcpWrittenContent: string | null = null;
  let recPath: string | null = null;
  let recDirCreated = false;
  let recSnap: FileSnapshot | null = null;
  let recWrittenContent: string | null = null;
  let lock: InstallLockHandle | null = null;

  const rollbackApplied = (): void => {
    if (recWrittenContent !== null && recPath !== null && recSnap !== null) {
      restoreFileSnapshotIfUnchanged(recPath, recWrittenContent, recSnap);
    }
    if (recDirCreated && recPath !== null) {
      try {
        rmdirSync(dirname(recPath));
      } catch {
        // Only remove if empty; ignore errors.
      }
    }
    if (mcpWrittenContent !== null && mcpSnap !== null) {
      restoreFileSnapshotIfUnchanged(mcpConfigPath, mcpWrittenContent, mcpSnap);
    }
    if (hookWrittenContent !== null && hookSnap !== null) {
      restoreFileSnapshotIfUnchanged(hookConfigPath, hookWrittenContent, hookSnap);
    }
  };

  try {
    // Step 1: Re-check host config BEFORE creating any directories or taking the lock.
    if (
      !isHostConfigParentDirSafe(input.host, hostConfigPath) ||
      !hostConfigUnchangedSince(hostConfigPath, hostRead.content)
    ) {
      return commandError("install", "host_config_changed");
    }

    // Step 2: Create storage root and config/, then acquire exclusive lock.
    const configDir = join(lsHome, "config");
    const lockPath = join(configDir, "install.lock");
    ensurePrivateDirTracked(lsHome);
    ensurePrivateDirTracked(configDir);
    const lockRes = acquireInstallLock(lockPath);
    if (!lockRes.ok) {
      if (lockRes.reason === "in_progress") {
        return lockConflictError("install", lockPath);
      }
      return commandError("install", "write_failed");
    }
    lock = lockRes.handle;

    // Step 3: Under lock, re-check host config, recompute ownership and merge, and re-plan mcp.json.
    if (
      !isHostConfigParentDirSafe(input.host, hostConfigPath) ||
      !hostConfigUnchangedSince(hostConfigPath, hostRead.content)
    ) {
      return commandError("install", "host_config_changed");
    }
    const liveOwnedCommands = knownOwnedHookCommands({
      host: input.host,
      lsHome,
      hookConfigPath,
      env: input.env,
    });
    let liveMerged = mergeHostConfig({
      host: input.host,
      rawText: hostRead.content,
      ns,
      commands: builtCmds.commands,
      marker: builtCmds.marker,
      ownedCommands: liveOwnedCommands,
      ...(initialOpencodePluginText !== undefined
        ? { pluginContent: initialOpencodePluginText }
        : {}),
    });
    if (!liveMerged.ok) {
      if (liveMerged.error === "host_config_unfaithful_json") {
        return unfaithfulJsonCommandError("install", hostConfigPath);
      }
      return commandError("install", liveMerged.error);
    }
    appliedHostConfigChange = liveMerged.change;

    const liveMcpPlan = planMcpConfigUpdate(
      mcpConfigPath,
      realWorkspace,
      principal,
      effectiveForbidden,
    );
    if (!liveMcpPlan.ok) {
      return mcpPlanErrorToOutput(mcpConfigPath, liveMcpPlan.error);
    }

    const liveHookPlan = planHookConfigUpdate({
      host: input.host,
      hookConfigPath,
      realWorkspace,
      principal,
      ...(hostVersion !== undefined ? { hostVersion } : {}),
      defaultAuditLog: auditLog,
      ...(codexHome !== undefined ? { codexHome } : {}),
      ...(agyDataDir !== undefined ? { agyDataDir, agyDataDirExplicit: input.agyDataDir !== undefined } : {}),
      ...(agyStateDir !== undefined ? { agyStateDir } : {}),
      forbiddenRoots: effectiveForbidden,
    });
    if (!liveHookPlan.ok) {
      return hookPlanErrorToOutput(
        hookConfigPath,
        liveHookPlan.error,
        liveHookPlan.missingAgyDataDir,
      );
    }
    appliedHookConfig = liveHookPlan.hookConfig;

    if (input.host === "opencode") {
      const liveOpencodePlan = resolveOpencodePluginRenderOptions({
        existingHostText: hostRead.content,
        hookConfig: appliedHookConfig,
      });
      if (
        liveOpencodePlan.effectiveVersion !== hostVersion ||
        liveOpencodePlan.apiVersion !== undefined
      ) {
        const resolvedLiveMerged = mergeHostConfig({
          host: input.host,
          rawText: hostRead.content,
          ns,
          commands: builtCmds.commands,
          marker: builtCmds.marker,
          ownedCommands: liveOwnedCommands,
          pluginContent: renderOpencodeForPlan(liveOpencodePlan),
        });
        if (!resolvedLiveMerged.ok) {
          return commandError("install", resolvedLiveMerged.error);
        }
        liveMerged = resolvedLiveMerged;
        appliedHostConfigChange = liveMerged.change;
      }
    }

    // Step 4: Create remaining private dirs, snapshot and write hook config, verify via loader.
    ensurePrivateDir(join(lsHome, "logs"));
    if (agyStateDir !== undefined) {
      ensurePrivateDir(join(lsHome, "state"));
      ensurePrivateDir(agyStateDir);
    }

    hookSnap = snapshotRegularFile(hookConfigPath);
    if (!hookSnap.ok) {
      return commandError("install", "write_failed");
    }

    atomicWriteFile(hookConfigPath, liveHookPlan.nextContent, 0o600);
    hookWrittenContent = liveHookPlan.nextContent;

    const valid = validateWrittenHookConfig(
      input.host,
      hookConfigPath,
      effectiveForbidden,
      input.env,
    );
    if (!valid) {
      rollbackApplied();
      return commandError("install", "hook_config_rejected");
    }

    // Step 5: Snapshot and write mcp.json if changed under current disk state.
    mcpSnap = snapshotRegularFile(mcpConfigPath);
    if (!mcpSnap.ok) {
      rollbackApplied();
      return commandError("install", "write_failed");
    }
    if (liveMcpPlan.changed && liveMcpPlan.nextContent !== null) {
      atomicWriteFile(mcpConfigPath, liveMcpPlan.nextContent, 0o600);
      mcpWrittenContent = liveMcpPlan.nextContent;
    }

    // Step 6 (V-1): Write install record for claude-code and agy BEFORE modifying host config.
    if (input.host === "claude-code" || input.host === "agy") {
      recPath = installRecordPathFor(hookConfigPath);
      recDirCreated = ensurePrivateDirNoSymlink(dirname(recPath));
      recSnap = snapshotRegularFile(recPath);
      if (!recSnap.ok) {
        rollbackApplied();
        return commandError("install", "write_failed");
      }
      const nextRecContent = jsonStdout({
        schemaVersion: 1,
        host: input.host,
        commands: [...builtCmds.commands],
      });
      atomicWriteFile(recPath, nextRecContent, 0o600);
      recWrittenContent = nextRecContent;
    }

    // Step 7: If host config needs to change, re-check before backup and write; rollback on failure.
    if (liveMerged.change !== "unchanged" && liveMerged.nextText !== null) {
      if (
        !isHostConfigParentDirSafe(input.host, hostConfigPath) ||
        !hostConfigUnchangedSince(hostConfigPath, hostRead.content)
      ) {
        rollbackApplied();
        return commandError("install", "host_config_changed");
      }
      if (hostRead.content !== null && input.host !== "opencode") {
        backupPath = writeBackupFile(hostConfigPath, hostRead.content, nowMs);
      }
      mkdirSync(dirname(hostConfigPath), { recursive: true });
      atomicWriteFile(hostConfigPath, liveMerged.nextText, 0o600);
    }
  } catch {
    rollbackApplied();
    return commandError("install", "write_failed");
  } finally {
    if (lock !== null) {
      releaseInstallLock(lock);
    }
  }

  return {
    exitCode: 0,
    stdout: jsonStdout({
      action: "install",
      host: input.host,
      applied: true,
      workspace: realWorkspace,
      hookConfigPath,
      hookConfig: appliedHookConfig,
      hostConfigPath,
      hostConfigChange: appliedHostConfigChange,
      backupPath,
      hookCommands: builtCmds.commands,
      mcpConfigPath,
      mcpServerCommand,
      notes,
    }),
    stderr: "",
  };
}

export function runUninstallCommand(input: UninstallCommandInput): CliCommandOutput {
  const nowMs = input.now ? input.now() : Date.now();
  const effectiveForbidden =
    input.forbiddenRoots !== undefined
      ? input.forbiddenRoots
      : defaultForbiddenRoots(input.env);

  const realWorkspace = resolveValidWorkspace(input.workspace);
  if (realWorkspace === null) {
    return commandError("uninstall", "workspace_invalid");
  }

  const userHome = resolveUserHome(input.env);
  const lsHome = resolveLearningHome(input.env, userHome);
  if (
    !isNonEmptyAbsolutePath(lsHome) ||
    trustedStorageRoot({ root: lsHome, forbiddenRoots: effectiveForbidden }, realWorkspace) === null
  ) {
    return commandError("uninstall", "storage_root_invalid");
  }

  const ns = workspaceNamespaceFor(realWorkspace);
  const hookConfigPath = hookConfigPathFor(lsHome, input.host, ns);
  const hostConfigPath = resolveHostConfigPath(input.host, input.env, userHome, realWorkspace);
  if (hostConfigPath === null) {
    return commandError("uninstall", "workspace_invalid");
  }

  let marker: string;
  if (input.host === "opencode") {
    marker = hookConfigPath;
  } else {
    const quotedCfg = shellQuotePath(hookConfigPath);
    if (quotedCfg === null) {
      return commandError("uninstall", "path_unquotable");
    }
    marker = buildHookMarker(input.host, quotedCfg);
  }

  if (!isHostConfigParentDirSafe(input.host, hostConfigPath)) {
    return commandError("uninstall", "host_config_not_regular");
  }
  const hostRead = readRegularUtf8FileIfExists(hostConfigPath);
  if (!hostRead.ok) {
    if (hostRead.reason === "invalid_utf8") {
      return invalidUtf8CommandError("uninstall", hostConfigPath);
    }
    return commandError("uninstall", "host_config_not_regular");
  }

  const ownedCommands = knownOwnedHookCommands({
    host: input.host,
    lsHome,
    hookConfigPath,
    env: input.env,
  });
  const removed = removeHostConfig({
    host: input.host,
    rawText: hostRead.content,
    ns,
    marker,
    ownedCommands,
  });
  if (!removed.ok) {
    if (removed.error === "host_config_unfaithful_json") {
      return unfaithfulJsonCommandError("uninstall", hostConfigPath);
    }
    return commandError("uninstall", removed.error);
  }

  let hasHookConfig = false;
  try {
    const st = lstatSync(hookConfigPath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return commandError("uninstall", "write_failed");
    }
    hasHookConfig = true;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return commandError("uninstall", "write_failed");
    }
  }

  const removedFiles = [
    ...(hasHookConfig ? [hookConfigPath] : []),
    ...(input.host === "opencode" && removed.change === "removed" ? [hostConfigPath] : []),
  ];

  if (!input.apply) {
    return {
      exitCode: 0,
      stdout: jsonStdout({
        action: "uninstall",
        host: input.host,
        applied: false,
        workspace: realWorkspace,
        hostConfigPath,
        hostConfigChange: removed.change,
        backupPath: null,
        removedFiles,
      }),
      stderr: "",
    };
  }

  let backupPath: string | null = null;
  let appliedHostConfigChange = removed.change;
  let appliedRemovedFiles = removedFiles;
  let lsHomeCreated = false;
  let configDirCreated = false;
  let lock: InstallLockHandle | null = null;
  const configDir = join(lsHome, "config");
  const lockPath = join(configDir, "install.lock");
  try {
    lsHomeCreated = ensurePrivateDirTracked(lsHome);
    configDirCreated = ensurePrivateDirTracked(configDir);
    const lockRes = acquireInstallLock(lockPath);
    if (!lockRes.ok) {
      if (lockRes.reason === "in_progress") {
        return lockConflictError("uninstall", lockPath);
      }
      return commandError("uninstall", "write_failed");
    }
    lock = lockRes.handle;

    if (
      !isHostConfigParentDirSafe(input.host, hostConfigPath) ||
      !hostConfigUnchangedSince(hostConfigPath, hostRead.content)
    ) {
      return commandError("uninstall", "host_config_changed");
    }

    const liveOwnedCommands = knownOwnedHookCommands({
      host: input.host,
      lsHome,
      hookConfigPath,
      env: input.env,
    });
    const liveRemoved = removeHostConfig({
      host: input.host,
      rawText: hostRead.content,
      ns,
      marker,
      ownedCommands: liveOwnedCommands,
    });
    if (!liveRemoved.ok) {
      if (liveRemoved.error === "host_config_unfaithful_json") {
        return unfaithfulJsonCommandError("uninstall", hostConfigPath);
      }
      return commandError("uninstall", liveRemoved.error);
    }

    let liveHasHookConfig = false;
    try {
      const st = lstatSync(hookConfigPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return commandError("uninstall", "write_failed");
      }
      liveHasHookConfig = true;
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") {
        return commandError("uninstall", "write_failed");
      }
    }

    appliedHostConfigChange = liveRemoved.change;
    appliedRemovedFiles = [
      ...(liveHasHookConfig ? [hookConfigPath] : []),
      ...(input.host === "opencode" && liveRemoved.change === "removed" ? [hostConfigPath] : []),
    ];

    if (input.host === "opencode") {
      if (liveRemoved.change === "removed" && hostRead.content !== null) {
        unlinkSync(hostConfigPath);
      }
    } else if (
      liveRemoved.change !== "unchanged" &&
      liveRemoved.nextText !== null &&
      hostRead.content !== null
    ) {
      backupPath = writeBackupFile(hostConfigPath, hostRead.content, nowMs);
      atomicWriteFile(hostConfigPath, liveRemoved.nextText, 0o600);
    }
    if (liveHasHookConfig) {
      unlinkSync(hookConfigPath);
    }
    removeInstallRecordBestEffort(installRecordPathFor(hookConfigPath));
  } catch {
    return commandError("uninstall", "write_failed");
  } finally {
    if (lock !== null) {
      releaseInstallLock(lock);
    }
    if (configDirCreated) {
      try {
        rmdirSync(configDir);
      } catch {
        // Only remove if empty.
      }
    }
    if (lsHomeCreated) {
      try {
        rmdirSync(lsHome);
      } catch {
        // Only remove if empty.
      }
    }
  }

  return {
    exitCode: 0,
    stdout: jsonStdout({
      action: "uninstall",
      host: input.host,
      applied: true,
      workspace: realWorkspace,
      hostConfigPath,
      hostConfigChange: appliedHostConfigChange,
      backupPath,
      removedFiles: appliedRemovedFiles,
    }),
    stderr: "",
  };
}
