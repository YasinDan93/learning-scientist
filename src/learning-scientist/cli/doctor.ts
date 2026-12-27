// r11 O1 read-only doctor command (Spec §4 D-1..D-4).
// Never provisions grants and never writes files.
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
import { dirname, join } from "node:path";
import { loadAgyHookConfig } from "../host/agy/hook-entry.ts";
import { assessAgyVersion } from "../host/agy/version-matrix.ts";
import { loadClaudeHookConfig } from "../host/claude-code/hook-entry.ts";
import { assessClaudeCodeVersion } from "../host/claude-code/version-matrix.ts";
import { loadCodexHookConfig } from "../host/codex/hook-entry.ts";
import {
  defaultForbiddenRoots,
  isNonEmptyAbsolutePath,
} from "../host/codex/trusted-paths.ts";
import { assessCodexVersion } from "../host/codex/version-matrix.ts";
import { loadOpencodeHookConfig } from "../host/opencode/hook-entry.ts";
import {
  parseOpencodeMajorVersion,
  resolveOpencodePluginApiVersion,
} from "../host/opencode/plugin-template.ts";
import { withLearningStorage } from "../session/storage-locator.ts";
import { inspectWorkspaceNotebook } from "../session/workspace-store.ts";
import { findRegisteredHostCommand, inspectRegisteredOpencodePlugin } from "./host-config.ts";
import { knownOwnedHookCommands, type CliCommandOutput } from "./install.ts";
import {
  buildHookMarker,
  extractBinaryFromCommand,
  hookConfigPathFor,
  resolveHostConfigPath,
  resolveLearningHome,
  resolveUserHome,
  shellQuotePath,
  SUPPORTED_HOSTS,
  workspaceNamespaceFor,
  type SupportedHost,
} from "./paths.ts";

export interface DoctorCommandInput {
  readonly host?: SupportedHost;
  readonly workspace?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
}

export type DoctorBinaryStatus = "ok" | "missing" | "not_executable" | "unknown";

export type DoctorAuthorizationStatus =
  | "ok"
  | "blank"
  | "revoked"
  | "principal_mismatch"
  | "schema_outdated"
  | "wal_index_missing"
  | "unavailable"
  | "unknown";

export interface DoctorEntry {
  readonly host: SupportedHost;
  readonly workspace: string | null;
  readonly hookConfigPath: string;
  readonly configValid: boolean;
  readonly hostVersion: string | null;
  readonly versionSupported: boolean;
  readonly registered: boolean;
  readonly binary: DoctorBinaryStatus;
  readonly authorization: DoctorAuthorizationStatus;
  readonly pluginApi?: "1.x" | "2.x" | "unknown";
  readonly notes?: readonly string[];
  readonly issue?: string;
  readonly hint?: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function parseConfigFileName(name: string): SupportedHost | null {
  if (!name.endsWith(".json")) {
    return null;
  }
  for (const host of SUPPORTED_HOSTS) {
    if (name.startsWith(`${host}-proj-`)) {
      return host;
    }
  }
  return null;
}

function readRawJsonObject(filePath: string): Record<string, unknown> | null {
  try {
    const st = lstatSync(filePath);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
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

function checkVersionSupported(host: SupportedHost, version: string | null): boolean {
  if (host === "opencode") {
    return true;
  }
  if (version === null) {
    return false;
  }
  if (host === "claude-code") {
    return assessClaudeCodeVersion(version).status === "supported";
  }
  if (host === "codex") {
    return assessCodexVersion(version).status === "supported";
  }
  return assessAgyVersion(version).status === "supported";
}

function checkBinaryPathStatus(binPath: string | null): DoctorBinaryStatus {
  if (binPath === null) {
    return "unknown";
  }
  try {
    const st = statSync(binPath);
    if (!st.isFile()) {
      return "missing";
    }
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

function checkBinaryStatus(command: string | null): DoctorBinaryStatus {
  if (command === null) {
    return "unknown";
  }
  return checkBinaryPathStatus(extractBinaryFromCommand(command));
}

function isOpencodePluginDirSafe(pluginPath: string): boolean {
  const pluginsDir = dirname(pluginPath);
  const opencodeDir = dirname(pluginsDir);
  for (const dir of [opencodeDir, pluginsDir]) {
    try {
      const st = lstatSync(dir);
      if (st.isSymbolicLink() || !st.isDirectory()) {
        return false;
      }
    } catch {
      return false;
    }
  }
  return true;
}

function checkAuthorization(
  workspace: string,
  expectedPrincipal: string,
  storageRoot: string,
  forbiddenRoots: readonly string[],
  nowMs: number,
): DoctorAuthorizationStatus {
  try {
    return withLearningStorage({ root: storageRoot, forbiddenRoots }, () => {
      const opened = inspectWorkspaceNotebook(workspace, { nowMs });
      if (opened.status === "blank") {
        return "blank";
      }
      if (opened.status === "revoked") {
        return opened.grantPrincipal !== expectedPrincipal ? "principal_mismatch" : "revoked";
      }
      if (opened.status !== "ok") {
        if (opened.reason === "notebook_schema_outdated") {
          return "schema_outdated";
        }
        if (opened.reason === "sqlite.wal_index_missing") {
          return "wal_index_missing";
        }
        return "unavailable";
      }
      try {
        return opened.grant.principal !== expectedPrincipal ? "principal_mismatch" : "ok";
      } finally {
        opened.close();
      }
    });
  } catch {
    return "unavailable";
  }
}

function inspectDoctorTarget(input: {
  readonly host: SupportedHost;
  readonly hookConfigPath: string;
  readonly fallbackWorkspace: string | null;
  readonly lsHome: string;
  readonly userHome: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots: readonly string[];
  readonly nowMs: number;
}): DoctorEntry {
  const { host, hookConfigPath, lsHome, userHome, env, forbiddenRoots, nowMs } = input;
  let configValid = false;
  let workspace: string | null = input.fallbackWorkspace;
  let hostVersion: string | null = null;
  let principal: string | null = null;
  let effectiveStorageRoot = lsHome;

  if (host === "claude-code") {
    const loaded = loadClaudeHookConfig(hookConfigPath, forbiddenRoots, env);
    if (loaded.ok) {
      configValid = true;
      workspace = resolveDirRealpath(loaded.config.workspace);
      hostVersion = loaded.config.claudeCodeVersion;
      principal = loaded.config.authenticatedPrincipal.trim();
      if (loaded.config.storageRoot !== undefined) {
        effectiveStorageRoot = loaded.config.storageRoot;
      }
    }
  } else if (host === "codex") {
    const loaded = loadCodexHookConfig(hookConfigPath, forbiddenRoots);
    if (loaded.ok) {
      configValid = true;
      workspace = resolveDirRealpath(loaded.config.workspace);
      hostVersion = loaded.config.codexVersion;
      principal = loaded.config.authenticatedPrincipal.trim();
      if (loaded.config.storageRoot !== undefined) {
        effectiveStorageRoot = loaded.config.storageRoot;
      }
    }
  } else if (host === "opencode") {
    const loaded = loadOpencodeHookConfig(hookConfigPath, forbiddenRoots, env);
    if (loaded.ok) {
      configValid = true;
      workspace = resolveDirRealpath(loaded.config.workspace);
      hostVersion = loaded.config.opencodeVersion ?? null;
      principal = loaded.config.authenticatedPrincipal.trim();
      if (loaded.config.storageRoot !== undefined) {
        effectiveStorageRoot = loaded.config.storageRoot;
      }
    }
  } else {
    const loaded = loadAgyHookConfig(hookConfigPath, forbiddenRoots, env);
    if (loaded.ok) {
      configValid = true;
      workspace = resolveDirRealpath(loaded.config.workspace);
      hostVersion = loaded.config.agyVersion;
      principal = loaded.config.authenticatedPrincipal.trim();
      if (loaded.config.storageRoot !== undefined) {
        effectiveStorageRoot = loaded.config.storageRoot;
      }
    }
  }

  if (!configValid) {
    const raw = readRawJsonObject(hookConfigPath);
    if (raw !== null) {
      if (workspace === null) {
        workspace = resolveDirRealpath(raw.workspace);
      }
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
  let binary: DoctorBinaryStatus = "unknown";
  let pluginApi: "1.x" | "2.x" | "unknown" | undefined;
  let notes: string[] | undefined;
  let issue: string | undefined;
  let hint: string | undefined;
  const hostConfigPath = resolveHostConfigPath(host, env, userHome, workspace);
  if (host === "opencode") {
    let opencodeBin: string | null = null;
    let pluginApiVersion: 1 | 2 | null = null;
    if (hostConfigPath !== null && isOpencodePluginDirSafe(hostConfigPath)) {
      try {
        const st = lstatSync(hostConfigPath);
        if (!st.isSymbolicLink() && st.isFile()) {
          const rawHostText = readFileSync(hostConfigPath, "utf8");
          const inspected = inspectRegisteredOpencodePlugin(rawHostText, hookConfigPath);
          if (inspected !== null) {
            opencodeBin = inspected.binPath;
            pluginApiVersion = inspected.apiVersion;
            registered = true;
          }
        }
      } catch {
        registered = false;
        opencodeBin = null;
      }
    }
    binary = checkBinaryPathStatus(opencodeBin);
    if (registered) {
      const actualLabel: "1.x" | "2.x" | "unknown" =
        pluginApiVersion === 1 ? "1.x" : pluginApiVersion === 2 ? "2.x" : "unknown";
      pluginApi = actualLabel;
      const wsArg =
        workspace !== null ? (shellQuotePath(workspace) ?? workspace) : "<workspace>";
      const principalArg =
        principal !== null ? (shellQuotePath(principal) ?? principal) : "<principal>";
      const declaredMajor = parseOpencodeMajorVersion(hostVersion);
      if (hostVersion !== null && declaredMajor !== null) {
        const expectedApiVersion = resolveOpencodePluginApiVersion(hostVersion);
        if (pluginApiVersion !== expectedApiVersion) {
          issue = "opencode_plugin_api_mismatch";
          const versionArg = shellQuotePath(hostVersion) ?? hostVersion;
          hint = `opencode_plugin_api_mismatch: installed plugin is ${actualLabel} but config expects ${expectedApiVersion}.x; reinstall with: learning-scientist install --host opencode --workspace ${wsArg} --principal ${principalArg} --host-version ${versionArg} --apply`;
        }
      } else {
        notes = ["opencode_host_version_undeclared"];
        hint = `opencode_host_version_undeclared: installed plugin is ${actualLabel} and hook config has no declared opencodeVersion; check \`opencode --version\` first, then reinstall with --host-version: learning-scientist install --host opencode --workspace ${wsArg} --principal ${principalArg} --host-version <opencode-version> --apply`;
      }
    }
  } else {
    let matchedCommand: string | null = null;
    const quotedCfg = shellQuotePath(hookConfigPath);
    if (quotedCfg !== null && hostConfigPath !== null) {
      const marker = buildHookMarker(host, quotedCfg);
      const ownedCommands = knownOwnedHookCommands({ host, lsHome, hookConfigPath, env });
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

  let authorization: DoctorAuthorizationStatus = "unknown";
  if (configValid && workspace !== null && principal !== null) {
    authorization = checkAuthorization(
      workspace,
      principal,
      effectiveStorageRoot,
      forbiddenRoots,
      nowMs,
    );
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
    ...(pluginApi !== undefined ? { pluginApi } : {}),
    ...(notes !== undefined ? { notes } : {}),
    ...(issue !== undefined ? { issue } : {}),
    ...(hint !== undefined ? { hint } : {}),
  };
}

function isDoctorEntryHealthy(entry: DoctorEntry): boolean {
  return (
    entry.configValid &&
    entry.versionSupported &&
    entry.registered &&
    entry.binary === "ok" &&
    (entry.authorization === "ok" || entry.authorization === "blank") &&
    entry.issue === undefined
  );
}

export function runDoctorCommand(input: DoctorCommandInput): CliCommandOutput {
  const nowMs = input.now ? input.now() : Date.now();
  const userHome = resolveUserHome(input.env);
  const lsHome = resolveLearningHome(input.env, userHome);
  const effectiveForbidden =
    input.forbiddenRoots !== undefined
      ? input.forbiddenRoots
      : defaultForbiddenRoots(input.env);

  const entries: DoctorEntry[] = [];

  if (input.host !== undefined && input.workspace !== undefined) {
    const realWorkspace = resolveDirRealpath(input.workspace);
    const cfgPath =
      realWorkspace !== null
        ? hookConfigPathFor(lsHome, input.host, workspaceNamespaceFor(realWorkspace))
        : hookConfigPathFor(lsHome, input.host, "proj-unresolved");
    entries.push(
      inspectDoctorTarget({
        host: input.host,
        hookConfigPath: cfgPath,
        fallbackWorkspace: realWorkspace,
        lsHome,
        userHome,
        env: input.env,
        forbiddenRoots: effectiveForbidden,
        nowMs,
      }),
    );
  } else {
    const configDir = join(lsHome, "config");
    let fileNames: string[] = [];
    try {
      const st = lstatSync(configDir);
      if (!st.isSymbolicLink() && st.isDirectory()) {
        fileNames = readdirSync(configDir).sort(compareCodeUnit);
      }
    } catch {
      fileNames = [];
    }

    for (let i = 0; i < fileNames.length; i += 1) {
      const name = fileNames[i]!;
      const host = parseConfigFileName(name);
      if (host === null) {
        continue;
      }
      entries.push(
        inspectDoctorTarget({
          host,
          hookConfigPath: join(configDir, name),
          fallbackWorkspace: null,
          lsHome,
          userHome,
          env: input.env,
          forbiddenRoots: effectiveForbidden,
          nowMs,
        }),
      );
    }
  }

  const ok = entries.length > 0 && entries.every(isDoctorEntryHealthy);
  return {
    exitCode: ok ? 0 : 1,
    stdout: `${JSON.stringify({ action: "doctor", ok, entries }, null, 2)}\n`,
    stderr: "",
  };
}
