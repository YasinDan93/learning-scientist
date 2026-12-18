// r11 smoke S0 Codex hook entry, config loader, and minimal audit logger (Spec §2, §4, §7).
// Never throws; exitCode is always 0, stderr is always "". Never auto-provisions a grant.
// Zero regex literals (I-3).

import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { basename, dirname, join, sep } from "node:path";
import {
  defaultLearningStorageRoot,
  trustedStorageRoot,
  withLearningStorage,
} from "../../session/storage-locator.ts";
import type { WorkspaceObservation } from "../../store/types.ts";
import { createCodexHookRuntime, isValidHostId } from "./hook-runtime.ts";
import { mapCodexPostToolUse, type TranscriptRetryOptions } from "./tool-event-mapper.ts";
import {
  defaultForbiddenRoots,
  hasControlChar,
  isEqualOrWithin,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  normalizeForbiddenRoots,
  resolveParentAnchoredPath,
} from "./trusted-paths.ts";
import { assessCodexVersion } from "./version-matrix.ts";

export interface CodexHookConfig {
  readonly schemaVersion: 1;
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly codexHome: string;
  readonly codexVersion: string;
  readonly contextBudgetBytes?: number;
  readonly tagTable?: boolean;
  readonly textPrefetch?: boolean;
  readonly auditLog?: string;
  readonly storageRoot?: string;
}

export type LoadCodexHookConfigResult =
  | { readonly ok: true; readonly config: CodexHookConfig }
  | { readonly ok: false; readonly reason: "config_invalid" };

export interface CodexHookEntryInput {
  readonly argv: readonly string[];
  readonly stdinText: unknown;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly transcriptRetry?: TranscriptRetryOptions;
  readonly workspaceObservation?: WorkspaceObservation;
}

export type CodexHookEventName = "UserPromptSubmit" | "PostToolUse" | null;

export interface CodexHookEntryResult {
  readonly exitCode: 0;
  readonly stdout: string;
  readonly stderr: "";
  readonly event: CodexHookEventName;
  readonly reason: string;
  readonly deliveryId: string | null;
  readonly receiptId: string | null;
}

interface AuditLogEntry {
  readonly ts: number;
  readonly event: CodexHookEventName;
  readonly sessionId: string | null;
  readonly turnId: string | null;
  readonly callId: string | null;
  readonly reason: string;
  readonly deliveryId: string | null;
  readonly receiptId: string | null;
  readonly stdoutBytes: number;
  readonly textPrefetchCount?: number;
  readonly textPrefetchBytes?: number;
}

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_STDIN_BYTES = 1024 * 1024;

const ALLOWED_CONFIG_KEYS = new Set<string>([
  "schemaVersion",
  "workspace",
  "authenticatedPrincipal",
  "codexHome",
  "codexVersion",
  "contextBudgetBytes",
  "tagTable",
  "textPrefetch",
  "auditLog",
  "storageRoot",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configInvalid(): LoadCodexHookConfigResult {
  return { ok: false, reason: "config_invalid" };
}

function quietResult(
  event: CodexHookEventName,
  reason: string,
  deliveryId: string | null = null,
  receiptId: string | null = null,
  stdout = "",
): CodexHookEntryResult {
  return {
    exitCode: 0,
    stdout,
    stderr: "",
    event,
    reason,
    deliveryId,
    receiptId,
  };
}

function validateAuditLogPath(rawAuditLog: unknown): string | null {
  if (!isNonEmptyAbsolutePath(rawAuditLog)) {
    return null;
  }
  if (rawAuditLog.endsWith("/") || rawAuditLog.endsWith(sep)) {
    return null;
  }
  const parentDir = dirname(rawAuditLog);
  let realParent: string;
  try {
    realParent = realpathSync(parentDir);
    if (!statSync(realParent).isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }

  try {
    const st = lstatSync(rawAuditLog);
    if (st.isSymbolicLink() || !st.isFile()) {
      return null;
    }
    return realpathSync(rawAuditLog);
  } catch (err) {
    const code = (err as { code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return null;
    }
    const name = basename(rawAuditLog);
    if (name.length === 0 || name === "." || name === "..") {
      return null;
    }
    return join(realParent, name);
  }
}

export function loadCodexHookConfig(
  configPath: unknown,
  forbiddenRoots?: readonly string[],
): LoadCodexHookConfigResult {
  try {
    if (!isNonEmptyAbsolutePath(configPath)) {
      return configInvalid();
    }
    if (configPath.endsWith("/") || configPath.endsWith(sep)) {
      return configInvalid();
    }

    const anchoredConfig = resolveParentAnchoredPath(configPath);
    if (anchoredConfig === null) {
      return configInvalid();
    }

    const realConfigPath = realpathSync(configPath);
    const cfgStat = statSync(realConfigPath);
    if (!cfgStat.isFile() || cfgStat.size > MAX_CONFIG_BYTES) {
      return configInvalid();
    }

    const rawText = readFileSync(realConfigPath, "utf8");
    if (Buffer.byteLength(rawText, "utf8") > MAX_CONFIG_BYTES) {
      return configInvalid();
    }

    const parsed: unknown = JSON.parse(rawText);
    if (!isPlainObject(parsed)) {
      return configInvalid();
    }

    for (const key of Object.keys(parsed)) {
      if (!ALLOWED_CONFIG_KEYS.has(key)) {
        return configInvalid();
      }
    }

    if (parsed.schemaVersion !== 1) {
      return configInvalid();
    }

    const rawWorkspace = parsed.workspace;
    if (!isNonEmptyAbsolutePath(rawWorkspace)) {
      return configInvalid();
    }
    const realWorkspace = realpathSync(rawWorkspace);
    if (!statSync(realWorkspace).isDirectory()) {
      return configInvalid();
    }

    const rawPrincipal = parsed.authenticatedPrincipal;
    if (
      typeof rawPrincipal !== "string" ||
      rawPrincipal.length === 0 ||
      rawPrincipal.trim() !== rawPrincipal ||
      hasControlChar(rawPrincipal)
    ) {
      return configInvalid();
    }

    const rawCodexHome = parsed.codexHome;
    if (!isNonEmptyAbsolutePath(rawCodexHome)) {
      return configInvalid();
    }
    const realCodexHome = realpathSync(rawCodexHome);
    if (!statSync(realCodexHome).isDirectory()) {
      return configInvalid();
    }
    const anchoredCodexHome = resolveParentAnchoredPath(rawCodexHome);

    const rawVersion = parsed.codexVersion;
    if (
      typeof rawVersion !== "string" ||
      rawVersion.trim().length === 0 ||
      hasControlChar(rawVersion)
    ) {
      return configInvalid();
    }

    let contextBudgetBytes: number | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "contextBudgetBytes")) {
      const rawBudget = parsed.contextBudgetBytes;
      if (typeof rawBudget !== "number" || !Number.isFinite(rawBudget)) {
        return configInvalid();
      }
      contextBudgetBytes = rawBudget;
    }

    let tagTable: boolean | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "tagTable")) {
      if (typeof parsed.tagTable !== "boolean") {
        return configInvalid();
      }
      tagTable = parsed.tagTable;
    }

    let textPrefetch: boolean | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "textPrefetch")) {
      if (typeof parsed.textPrefetch !== "boolean") {
        return configInvalid();
      }
      textPrefetch = parsed.textPrefetch;
    }

    let auditLog: string | undefined;
    let realAuditLog: string | null = null;
    if (Object.prototype.hasOwnProperty.call(parsed, "auditLog")) {
      realAuditLog = validateAuditLogPath(parsed.auditLog);
      if (realAuditLog === null) {
        return configInvalid();
      }
      auditLog = parsed.auditLog as string;
    }

    // C-2 & C-3: Check placement outside workspace and all forbiddenRoots.
    const callerRoots =
      forbiddenRoots !== undefined ? forbiddenRoots : defaultForbiddenRoots(process.env);
    const allForbidden = normalizeForbiddenRoots([realWorkspace, ...callerRoots]);

    let storageRoot: string | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "storageRoot")) {
      const rawStorageRoot = parsed.storageRoot;
      if (typeof rawStorageRoot !== "string") return configInvalid();
      const verifiedRoot = trustedStorageRoot(
        { root: rawStorageRoot, forbiddenRoots: callerRoots },
        rawWorkspace,
      );
      if (verifiedRoot === null) return configInvalid();
      storageRoot = verifiedRoot;
    }

    if (
      isPathInAnyRoot(realConfigPath, allForbidden) ||
      isPathInAnyRoot(anchoredConfig, allForbidden)
    ) {
      return configInvalid();
    }
    if (
      isPathInAnyRoot(realCodexHome, allForbidden) ||
      (anchoredCodexHome !== null && isPathInAnyRoot(anchoredCodexHome, allForbidden))
    ) {
      return configInvalid();
    }
    if (isEqualOrWithin(realWorkspace, realCodexHome)) {
      return configInvalid();
    }
    if (realAuditLog !== null && isPathInAnyRoot(realAuditLog, allForbidden)) {
      return configInvalid();
    }

    const config: CodexHookConfig = {
      schemaVersion: 1,
      workspace: rawWorkspace,
      authenticatedPrincipal: rawPrincipal,
      codexHome: rawCodexHome,
      codexVersion: rawVersion,
      ...(contextBudgetBytes !== undefined ? { contextBudgetBytes } : {}),
      ...(tagTable !== undefined ? { tagTable } : {}),
      ...(textPrefetch !== undefined ? { textPrefetch } : {}),
      ...(auditLog !== undefined ? { auditLog } : {}),
      ...(storageRoot !== undefined ? { storageRoot } : {}),
    };
    return { ok: true, config };
  } catch {
    return configInvalid();
  }
}

function appendAuditLine(auditPath: string | undefined, entry: AuditLogEntry): void {
  if (!auditPath) {
    return;
  }
  let fd: number | null = null;
  try {
    const flags =
      constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      (constants.O_NOFOLLOW ?? 0);
    fd = openSync(auditPath, flags, 0o600);
    writeSync(fd, `${JSON.stringify(entry)}\n`, undefined, "utf8");
  } catch {
    // A-1: Ignore audit write failures without affecting hook outcome.
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

export function runCodexHookEntry(input: CodexHookEntryInput): CodexHookEntryResult {
  try {
    let nowMs: number;
    try {
      const candidate = input.now ? input.now() : Date.now();
      nowMs = typeof candidate === "number" && Number.isFinite(candidate) ? candidate : Date.now();
    } catch {
      nowMs = Date.now();
    }

    // Step 1: argv must be exactly ["--config", <path>].
    if (
      !Array.isArray(input.argv) ||
      input.argv.length !== 2 ||
      input.argv[0] !== "--config" ||
      typeof input.argv[1] !== "string"
    ) {
      return quietResult(null, "config_invalid");
    }

    // Step 2: Load & validate config (no audit log on invalid config, A-2).
    const effectiveForbiddenRoots =
      input.forbiddenRoots !== undefined
        ? input.forbiddenRoots
        : defaultForbiddenRoots(input.env);
    const loaded = loadCodexHookConfig(input.argv[1], effectiveForbiddenRoots);
    if (!loaded.ok) {
      return quietResult(null, "config_invalid");
    }
    const config = loaded.config;

    const finish = (args: {
      event: CodexHookEventName;
      reason: string;
      stdout?: string;
      deliveryId?: string | null;
      receiptId?: string | null;
      sessionId?: string | null;
      turnId?: string | null;
      callId?: string | null;
      textPrefetchCount?: number;
      textPrefetchBytes?: number;
    }): CodexHookEntryResult => {
      const stdout = args.stdout ?? "";
      const deliveryId = args.deliveryId ?? null;
      const receiptId = args.receiptId ?? null;
      appendAuditLine(config.auditLog, {
        ts: nowMs,
        event: args.event,
        sessionId: args.sessionId ?? null,
        turnId: args.turnId ?? null,
        callId: args.callId ?? null,
        reason: args.reason,
        deliveryId,
        receiptId,
        stdoutBytes: Buffer.byteLength(stdout, "utf8"),
        ...(args.textPrefetchCount !== undefined
          ? {
              textPrefetchCount: args.textPrefetchCount,
              textPrefetchBytes: args.textPrefetchBytes ?? 0,
            }
          : {}),
      });
      return quietResult(args.event, args.reason, deliveryId, receiptId, stdout);
    };

    const effectiveStorageRoot =
      config.storageRoot !== undefined ? config.storageRoot : defaultLearningStorageRoot(input.env);
    return withLearningStorage(
      { root: effectiveStorageRoot, forbiddenRoots: effectiveForbiddenRoots },
      () => {
    // Step 3: stdinText must be a string.
    if (typeof input.stdinText !== "string") {
      return finish({ event: null, reason: "invalid_input" });
    }

    // Step 4: UTF-8 byte length <= 1 MiB.
    if (Buffer.byteLength(input.stdinText, "utf8") > MAX_STDIN_BYTES) {
      return finish({ event: null, reason: "stdin_too_large" });
    }

    // Step 5: Must parse to a JSON object.
    let parsed: unknown;
    try {
      parsed = JSON.parse(input.stdinText);
    } catch {
      return finish({ event: null, reason: "invalid_input" });
    }
    if (!isPlainObject(parsed)) {
      return finish({ event: null, reason: "invalid_input" });
    }

    const auditSessionId = isValidHostId(parsed.session_id) ? parsed.session_id : null;
    const auditTurnId = isValidHostId(parsed.turn_id) ? parsed.turn_id : null;
    const hookEventName = parsed.hook_event_name;

    // Step 6: UserPromptSubmit -> Phase 2a runtime.
    if (hookEventName === "UserPromptSubmit") {
      const versionAssessment = assessCodexVersion(config.codexVersion);
      const runtime = createCodexHookRuntime({
        workspace: config.workspace,
        authenticatedPrincipal: config.authenticatedPrincipal,
        versionAssessment,
        ...(config.contextBudgetBytes !== undefined
          ? { contextBudgetBytes: config.contextBudgetBytes }
          : {}),
        ...(config.tagTable !== undefined ? { tagTable: config.tagTable } : {}),
        ...(config.textPrefetch !== undefined ? { textPrefetch: config.textPrefetch } : {}),
        workspaceObservation: input.workspaceObservation,
        now: () => nowMs,
      });
      const turnRes = runtime.onUserPromptSubmit(input.stdinText);
      return finish({
        event: "UserPromptSubmit",
        reason: turnRes.reason,
        stdout: turnRes.emission.stdout,
        deliveryId: turnRes.deliveryId,
        receiptId: null,
        sessionId: auditSessionId,
        turnId: auditTurnId,
        callId: null,
        ...(turnRes.textPrefetchCount !== undefined
          ? {
              textPrefetchCount: turnRes.textPrefetchCount,
              textPrefetchBytes: turnRes.textPrefetchBytes ?? 0,
            }
          : {}),
      });
    }

    // Step 7: PostToolUse -> version check, mapper, Phase 2a onToolExecution (stdout always empty).
    if (hookEventName === "PostToolUse") {
      const auditCallId = isValidHostId(parsed.tool_use_id) ? parsed.tool_use_id : null;
      const versionAssessment = assessCodexVersion(config.codexVersion);
      if (versionAssessment.status !== "supported") {
        return finish({
          event: "PostToolUse",
          reason: "unsupported_version",
          sessionId: auditSessionId,
          turnId: auditTurnId,
          callId: auditCallId,
        });
      }
      const mapped = mapCodexPostToolUse(input.stdinText, {
        workspace: config.workspace,
        codexHome: config.codexHome,
        forbiddenRoots: effectiveForbiddenRoots,
        transcriptRetry: input.transcriptRetry,
        workspaceObservation: input.workspaceObservation,
        now: () => nowMs,
      });
      if (!mapped.ok) {
        return finish({
          event: "PostToolUse",
          reason: mapped.reason,
          sessionId: auditSessionId,
          turnId: auditTurnId,
          callId: auditCallId,
        });
      }
      const runtime = createCodexHookRuntime({
        workspace: config.workspace,
        authenticatedPrincipal: config.authenticatedPrincipal,
        versionAssessment,
        ...(config.contextBudgetBytes !== undefined
          ? { contextBudgetBytes: config.contextBudgetBytes }
          : {}),
        ...(config.tagTable !== undefined ? { tagTable: config.tagTable } : {}),
        workspaceObservation: input.workspaceObservation,
        now: () => nowMs,
      });
      const minted = runtime.onToolExecution(mapped.event);
      return finish({
        event: "PostToolUse",
        reason: minted.reason,
        receiptId: minted.accepted ? minted.receiptId : null,
        sessionId: auditSessionId,
        turnId: auditTurnId,
        callId: auditCallId,
      });
    }

    // Step 8: Any other event.
    return finish({
      event: null,
      reason: "unsupported_event",
      sessionId: auditSessionId,
      turnId: auditTurnId,
      callId: null,
    });
      },
    );
  } catch {
    return quietResult(null, "internal_error");
  }
}
