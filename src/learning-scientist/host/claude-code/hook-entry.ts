// r11 H1 Claude Code hook entry, config loader, and minimal audit logger (Spec §2 C-1..C-3, §5 E-2..E-3, A-1).
// Never throws; exitCode is always 0, stderr is always "". Never auto-provisions a grant.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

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
import { isValidHostId } from "../codex/hook-runtime.ts";
import {
  defaultForbiddenRoots,
  hasControlChar,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  normalizeForbiddenRoots,
  resolveParentAnchoredPath,
} from "../codex/trusted-paths.ts";
import { createClaudeHookRuntime } from "./hook-runtime.ts";
import { mapClaudeToolEvent } from "./tool-event-mapper.ts";
import { assessClaudeCodeVersion } from "./version-matrix.ts";

export interface ClaudeHookConfig {
  readonly schemaVersion: 1;
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly claudeCodeVersion: string;
  readonly contextBudgetBytes?: number;
  readonly tagTable?: boolean;
  readonly textPrefetch?: boolean;
  readonly auditLog?: string;
  readonly storageRoot?: string;
}

export type LoadClaudeHookConfigResult =
  | { readonly ok: true; readonly config: ClaudeHookConfig }
  | { readonly ok: false; readonly reason: "config_invalid" };

export interface ClaudeHookEntryInput {
  readonly argv: readonly string[];
  readonly stdinText: unknown;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly workspaceObservation?: WorkspaceObservation;
}

export type ClaudeHookEventName = "UserPromptSubmit" | "PostToolUse" | "PostToolUseFailure" | null;

export interface ClaudeHookEntryResult {
  readonly exitCode: 0;
  readonly stdout: string;
  readonly stderr: "";
  readonly event: ClaudeHookEventName;
  readonly reason: string;
  readonly deliveryId: string | null;
  readonly receiptId: string | null;
}

interface AuditLogEntry {
  readonly ts: number;
  readonly host: "claude_code";
  readonly event: ClaudeHookEventName;
  readonly sessionId: string | null;
  readonly promptId: string | null;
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
  "claudeCodeVersion",
  "contextBudgetBytes",
  "tagTable",
  "textPrefetch",
  "auditLog",
  "storageRoot",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configInvalid(): LoadClaudeHookConfigResult {
  return { ok: false, reason: "config_invalid" };
}

function quietResult(
  event: ClaudeHookEventName,
  reason: string,
  deliveryId: string | null = null,
  receiptId: string | null = null,
  stdout = "",
): ClaudeHookEntryResult {
  return { exitCode: 0, stdout, stderr: "", event, reason, deliveryId, receiptId };
}

function validateAuditLogPath(rawAuditLog: unknown): { readonly real: string; readonly anchored: string } | null {
  if (!isNonEmptyAbsolutePath(rawAuditLog)) {
    return null;
  }
  if (rawAuditLog.endsWith("/") || rawAuditLog.endsWith(sep)) {
    return null;
  }
  const anchored = resolveParentAnchoredPath(rawAuditLog);
  if (anchored === null) {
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
    return { real: realpathSync(rawAuditLog), anchored };
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return null;
    }
    const name = basename(rawAuditLog);
    if (name.length === 0 || name === "." || name === "..") {
      return null;
    }
    return { real: join(realParent, name), anchored };
  }
}

export function loadClaudeHookConfig(
  configPath: unknown,
  forbiddenRoots?: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): LoadClaudeHookConfigResult {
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

    const rawVersion = parsed.claudeCodeVersion;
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
    let checkedAudit: { readonly real: string; readonly anchored: string } | null = null;
    if (Object.prototype.hasOwnProperty.call(parsed, "auditLog")) {
      checkedAudit = validateAuditLogPath(parsed.auditLog);
      if (checkedAudit === null) {
        return configInvalid();
      }
      auditLog = parsed.auditLog as string;
    }

    // C-3: Config and auditLog must sit outside workspace and all forbiddenRoots (realpath + parent-anchored).
    const callerRoots =
      forbiddenRoots !== undefined ? forbiddenRoots : defaultForbiddenRoots(env ?? process.env);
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
      checkedAudit !== null &&
      (isPathInAnyRoot(checkedAudit.real, allForbidden) ||
        isPathInAnyRoot(checkedAudit.anchored, allForbidden))
    ) {
      return configInvalid();
    }

    const config: ClaudeHookConfig = {
      schemaVersion: 1,
      workspace: rawWorkspace,
      authenticatedPrincipal: rawPrincipal,
      claudeCodeVersion: rawVersion,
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

export function runClaudeHookEntry(input: ClaudeHookEntryInput): ClaudeHookEntryResult {
  try {
    let nowMs: number;
    try {
      const candidate = input.now ? input.now() : Date.now();
      nowMs = typeof candidate === "number" && Number.isFinite(candidate) ? candidate : Date.now();
    } catch {
      nowMs = Date.now();
    }

    // E-2: argv must be exactly ["--config", <path>].
    if (
      !Array.isArray(input.argv) ||
      input.argv.length !== 2 ||
      input.argv[0] !== "--config" ||
      typeof input.argv[1] !== "string"
    ) {
      return quietResult(null, "config_invalid");
    }

    // C-1..C-3: Load & validate config (no audit log on invalid config, A-1).
    const effectiveForbiddenRoots =
      input.forbiddenRoots !== undefined
        ? input.forbiddenRoots
        : defaultForbiddenRoots(input.env);
    const loaded = loadClaudeHookConfig(input.argv[1], effectiveForbiddenRoots, input.env);
    if (!loaded.ok) {
      return quietResult(null, "config_invalid");
    }
    const config = loaded.config;

    const finish = (args: {
      readonly event: ClaudeHookEventName;
      readonly reason: string;
      readonly stdout?: string;
      readonly deliveryId?: string | null;
      readonly receiptId?: string | null;
      readonly sessionId?: string | null;
      readonly promptId?: string | null;
      readonly callId?: string | null;
      readonly textPrefetchCount?: number;
      readonly textPrefetchBytes?: number;
    }): ClaudeHookEntryResult => {
      const stdout = args.stdout ?? "";
      const deliveryId = args.deliveryId ?? null;
      const receiptId = args.receiptId ?? null;
      appendAuditLine(config.auditLog, {
        ts: nowMs,
        host: "claude_code",
        event: args.event,
        sessionId: args.sessionId ?? null,
        promptId: args.promptId ?? null,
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
        // E-3: stdin must be a string <= 1 MiB and parse to a JSON object.
        if (typeof input.stdinText !== "string") {
          return finish({ event: null, reason: "invalid_input" });
        }
        if (Buffer.byteLength(input.stdinText, "utf8") > MAX_STDIN_BYTES) {
          return finish({ event: null, reason: "stdin_too_large" });
        }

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
        const auditPromptId = isValidHostId(parsed.prompt_id) ? parsed.prompt_id : null;
        const hookEventName = parsed.hook_event_name;

        const grokHookEvent = (input.env ?? process.env).GROK_HOOK_EVENT;
        if (
          typeof grokHookEvent === "string" &&
          grokHookEvent.trim().length > 0 &&
          typeof parsed.hookEventName === "string"
        ) {
          const auditCallId = isValidHostId(parsed.tool_use_id) ? parsed.tool_use_id : null;
          return finish({
            event:
              hookEventName === "UserPromptSubmit" ||
              hookEventName === "PostToolUse" ||
              hookEventName === "PostToolUseFailure"
                ? hookEventName
                : null,
            reason: "foreign_host",
            sessionId: auditSessionId,
            promptId: auditPromptId,
            callId: auditCallId,
          });
        }

        if (hookEventName === "UserPromptSubmit") {
          const versionAssessment = assessClaudeCodeVersion(config.claudeCodeVersion);
          const runtime = createClaudeHookRuntime({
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
            promptId: auditPromptId,
            callId: null,
            ...(turnRes.textPrefetchCount !== undefined
              ? {
                  textPrefetchCount: turnRes.textPrefetchCount,
                  textPrefetchBytes: turnRes.textPrefetchBytes ?? 0,
                }
              : {}),
          });
        }

        if (hookEventName === "PostToolUse" || hookEventName === "PostToolUseFailure") {
          const auditCallId = isValidHostId(parsed.tool_use_id) ? parsed.tool_use_id : null;
          const versionAssessment = assessClaudeCodeVersion(config.claudeCodeVersion);
          if (versionAssessment.status !== "supported") {
            return finish({
              event: hookEventName,
              reason: "unsupported_version",
              sessionId: auditSessionId,
              promptId: auditPromptId,
              callId: auditCallId,
            });
          }
          const mapped = mapClaudeToolEvent(input.stdinText, {
            workspace: config.workspace,
            workspaceObservation: input.workspaceObservation,
            now: () => nowMs,
          });
          if (!mapped.ok) {
            return finish({
              event: hookEventName,
              reason: mapped.reason,
              sessionId: auditSessionId,
              promptId: auditPromptId,
              callId: auditCallId,
            });
          }
          const runtime = createClaudeHookRuntime({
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
            event: hookEventName,
            reason: minted.reason,
            receiptId: minted.accepted ? minted.receiptId : null,
            sessionId: auditSessionId,
            promptId: auditPromptId,
            callId: auditCallId,
          });
        }

        return finish({
          event: null,
          reason: "unsupported_event",
          sessionId: auditSessionId,
          promptId: auditPromptId,
          callId: null,
        });
      },
    );
  } catch {
    return quietResult(null, "internal_error");
  }
}
