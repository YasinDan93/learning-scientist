// 0.7.0 OpenCode hook entry, config loader, and minimal audit logger.
// Reuses Claude Code's shared prompt recall and execution receipt core.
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
import { basename, dirname, isAbsolute, join, sep } from "node:path";
import {
  defaultLearningStorageRoot,
  trustedStorageRoot,
  withLearningStorage,
} from "../../session/storage-locator.ts";
import type { WorkspaceObservation } from "../../store/types.ts";
import {
  executeSharedToolReceipt,
  runSharedPromptRecall,
  type SharedPromptRecallBinding,
} from "../claude-code/hook-runtime.ts";
import { isPathWithinWorkspace, isValidHostId } from "../codex/hook-runtime.ts";
import { codexOutputExcerpt } from "../codex/tool-event-mapper.ts";
import {
  defaultForbiddenRoots,
  hasControlChar,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  normalizeForbiddenRoots,
  resolveParentAnchoredPath,
} from "../codex/trusted-paths.ts";
import { createTrustedHostCapabilities } from "../trusted-intake.ts";

export interface OpencodeHookConfig {
  readonly schemaVersion: 1;
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly opencodeVersion?: string;
  readonly contextBudgetBytes?: number;
  readonly tagTable?: boolean;
  readonly textPrefetch?: boolean;
  readonly auditLog?: string;
  readonly storageRoot?: string;
}

export type LoadOpencodeHookConfigResult =
  | { readonly ok: true; readonly config: OpencodeHookConfig }
  | { readonly ok: false; readonly reason: "config_invalid" };

export interface OpencodeHookEntryInput {
  readonly argv: readonly string[];
  readonly stdinText: unknown;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly workspaceObservation?: WorkspaceObservation;
}

export type OpencodeHookEventName = "chat.message" | "tool.execute.after" | null;

export interface OpencodeHookEntryResult {
  readonly exitCode: 0;
  readonly stdout: string;
  readonly stderr: "";
  readonly event: OpencodeHookEventName;
  readonly reason: string;
  readonly deliveryId: string | null;
  readonly receiptId: string | null;
}

interface AuditLogEntry {
  readonly ts: number;
  readonly host: "opencode";
  readonly event: OpencodeHookEventName;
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
  "opencodeVersion",
  "contextBudgetBytes",
  "tagTable",
  "textPrefetch",
  "auditLog",
  "storageRoot",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function configInvalid(): LoadOpencodeHookConfigResult {
  return { ok: false, reason: "config_invalid" };
}

function quietResult(
  event: OpencodeHookEventName,
  reason: string,
  deliveryId: string | null = null,
  receiptId: string | null = null,
  stdout = "",
): OpencodeHookEntryResult {
  return { exitCode: 0, stdout, stderr: "", event, reason, deliveryId, receiptId };
}

function validateAuditLogPath(
  rawAuditLog: unknown,
): { readonly real: string; readonly anchored: string } | null {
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

export function loadOpencodeHookConfig(
  configPath: unknown,
  forbiddenRoots?: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): LoadOpencodeHookConfigResult {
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

    let opencodeVersion: string | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "opencodeVersion")) {
      const rawVersion = parsed.opencodeVersion;
      if (
        typeof rawVersion !== "string" ||
        rawVersion.trim().length === 0 ||
        hasControlChar(rawVersion)
      ) {
        return configInvalid();
      }
      opencodeVersion = rawVersion;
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

    const config: OpencodeHookConfig = {
      schemaVersion: 1,
      workspace: rawWorkspace,
      authenticatedPrincipal: rawPrincipal,
      ...(opencodeVersion !== undefined ? { opencodeVersion } : {}),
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
    // Ignore audit write failures without affecting hook outcome.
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

export function runOpencodeHookEntry(input: OpencodeHookEntryInput): OpencodeHookEntryResult {
  try {
    let nowMs: number;
    try {
      const candidate = input.now ? input.now() : Date.now();
      nowMs = typeof candidate === "number" && Number.isFinite(candidate) ? candidate : Date.now();
    } catch {
      nowMs = Date.now();
    }

    if (
      !Array.isArray(input.argv) ||
      input.argv.length !== 2 ||
      input.argv[0] !== "--config" ||
      typeof input.argv[1] !== "string"
    ) {
      return quietResult(null, "config_invalid");
    }

    const effectiveForbiddenRoots =
      input.forbiddenRoots !== undefined
        ? input.forbiddenRoots
        : defaultForbiddenRoots(input.env);
    const loaded = loadOpencodeHookConfig(input.argv[1], effectiveForbiddenRoots, input.env);
    if (!loaded.ok) {
      return quietResult(null, "config_invalid");
    }
    const config = loaded.config;

    const finish = (args: {
      readonly event: OpencodeHookEventName;
      readonly reason: string;
      readonly stdout?: string;
      readonly deliveryId?: string | null;
      readonly receiptId?: string | null;
      readonly sessionId?: string | null;
      readonly promptId?: string | null;
      readonly callId?: string | null;
      readonly textPrefetchCount?: number;
      readonly textPrefetchBytes?: number;
    }): OpencodeHookEntryResult => {
      const stdout = args.stdout ?? "";
      const deliveryId = args.deliveryId ?? null;
      const receiptId = args.receiptId ?? null;
      appendAuditLine(config.auditLog, {
        ts: nowMs,
        host: "opencode",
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

        const auditSessionId = isValidHostId(parsed.sessionId) ? parsed.sessionId : null;
        const auditMessageId = isValidHostId(parsed.messageId) ? parsed.messageId : null;
        const eventName = parsed.event;

        const binding: SharedPromptRecallBinding = {
          workspace: config.workspace,
          authenticatedPrincipal: config.authenticatedPrincipal,
          ...(config.contextBudgetBytes !== undefined
            ? { contextBudgetBytes: config.contextBudgetBytes }
            : {}),
          ...(config.tagTable !== undefined ? { tagTable: config.tagTable } : {}),
          ...(config.textPrefetch !== undefined ? { textPrefetch: config.textPrefetch } : {}),
          workspaceObservation: input.workspaceObservation,
          now: () => nowMs,
        };

        if (eventName === "chat.message") {
          if (typeof parsed.cwd !== "string" || typeof parsed.prompt !== "string") {
            return finish({
              event: "chat.message",
              reason: "invalid_input",
              sessionId: auditSessionId,
              promptId: auditMessageId,
            });
          }

          const recalled = runSharedPromptRecall(binding, {
            hostId: "opencode",
            deliveryIdPrefix: "dlv-opencode-",
            sessionId: parsed.sessionId,
            turnId: parsed.messageId,
            cwd: parsed.cwd,
            prompt: parsed.prompt,
          });
          if (!recalled.ok) {
            return finish({
              event: "chat.message",
              reason: recalled.reason,
              sessionId: auditSessionId,
              promptId: auditMessageId,
            });
          }

          return finish({
            event: "chat.message",
            reason: recalled.reason,
            stdout: JSON.stringify({ text: recalled.text }),
            deliveryId: recalled.deliveryId,
            receiptId: null,
            sessionId: auditSessionId,
            promptId: auditMessageId,
            callId: null,
            ...(recalled.textPrefetchCount !== undefined
              ? {
                  textPrefetchCount: recalled.textPrefetchCount,
                  textPrefetchBytes: recalled.textPrefetchBytes ?? 0,
                }
              : {}),
          });
        }

        if (eventName === "tool.execute.after") {
          const auditCallId = isValidHostId(parsed.callId) ? parsed.callId : null;
          if (parsed.tool !== "bash") {
            return finish({
              event: "tool.execute.after",
              reason: "unsupported_tool",
              sessionId: auditSessionId,
              promptId: auditMessageId,
              callId: auditCallId,
            });
          }
          if (
            !isValidHostId(parsed.sessionId) ||
            !isValidHostId(parsed.messageId) ||
            !isValidHostId(parsed.callId) ||
            typeof parsed.command !== "string" ||
            parsed.command.trim().length === 0
          ) {
            return finish({
              event: "tool.execute.after",
              reason: "invalid_tool_event",
              sessionId: auditSessionId,
              promptId: auditMessageId,
              callId: auditCallId,
            });
          }
          if (typeof parsed.exitCode !== "number" || !Number.isInteger(parsed.exitCode)) {
            return finish({
              event: "tool.execute.after",
              reason: "exit_code_unavailable",
              sessionId: auditSessionId,
              promptId: auditMessageId,
              callId: auditCallId,
            });
          }
          if (
            typeof parsed.cwd !== "string" ||
            !isAbsolute(parsed.cwd) ||
            !isPathWithinWorkspace(parsed.cwd, config.workspace)
          ) {
            return finish({
              event: "tool.execute.after",
              reason: "cwd_outside_workspace",
              sessionId: auditSessionId,
              promptId: auditMessageId,
              callId: auditCallId,
            });
          }

          const rawOutput = typeof parsed.output === "string" ? parsed.output : "";
          const caps = createTrustedHostCapabilities(binding);
          const minted = executeSharedToolReceipt(binding, caps.toolExecution, "opencode", {
            schemaVersion: 1,
            sessionId: parsed.sessionId,
            promptId: parsed.messageId,
            callId: parsed.callId,
            command: parsed.command,
            exitCode: parsed.exitCode,
            outputExcerpt: codexOutputExcerpt(rawOutput),
          });

          return finish({
            event: "tool.execute.after",
            reason: minted.reason,
            receiptId: minted.accepted ? minted.receiptId : null,
            sessionId: auditSessionId,
            promptId: auditMessageId,
            callId: auditCallId,
          });
        }

        return finish({
          event: null,
          reason: "unsupported_event",
          sessionId: auditSessionId,
          promptId: auditMessageId,
          callId: null,
        });
      },
    );
  } catch {
    return quietResult(null, "internal_error");
  }
}
