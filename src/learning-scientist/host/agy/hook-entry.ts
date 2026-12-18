// r11 H2 AGY hook entry, config loader, and minimal audit logger (Spec §2 C-1..C-3, §6 E-2..E-3, A-1).
// Never throws; exitCode is always 0, stderr is always "", stdout is always valid JSON ("{}" when quiet).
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
  isEqualOrWithin,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
  normalizeForbiddenRoots,
  resolveParentAnchoredPath,
} from "../codex/trusted-paths.ts";
import { createAgyHookRuntime } from "./hook-runtime.ts";
import { assessAgyVersion } from "./version-matrix.ts";

export interface AgyHookConfig {
  readonly schemaVersion: 1;
  readonly workspace: string;
  readonly authenticatedPrincipal: string;
  readonly agyVersion: string;
  readonly agyDataDir: string;
  readonly stateDir: string;
  readonly contextBudgetBytes?: number;
  readonly tagTable?: boolean;
  readonly textPrefetch?: boolean;
  readonly auditLog?: string;
  readonly storageRoot?: string;
}

export type LoadAgyHookConfigResult =
  | { readonly ok: true; readonly config: AgyHookConfig }
  | { readonly ok: false; readonly reason: "config_invalid" };

export interface AgyHookEntryInput {
  readonly argv: readonly string[];
  readonly stdinText: unknown;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly workspaceObservation?: WorkspaceObservation;
}

export type AgyHookEventName = "PreInvocation" | "Stop" | null;

export interface AgyHookEntryResult {
  readonly exitCode: 0;
  readonly stdout: string;
  readonly stderr: "";
  readonly event: AgyHookEventName;
  readonly reason: string;
  readonly receiptReason: string | null;
  readonly receiptIds: readonly string[];
  readonly skipped: Readonly<Record<string, number>>;
  readonly deliveryId: string | null;
}

interface AuditLogEntry {
  readonly ts: number;
  readonly host: "agy";
  readonly event: AgyHookEventName;
  readonly conversationId: string | null;
  readonly invocationNum: number | null;
  readonly reason: string;
  readonly receiptReason: string | null;
  readonly receiptCount: number;
  readonly skipped: Readonly<Record<string, number>>;
  readonly deliveryId: string | null;
  readonly stdoutBytes: number;
  readonly textPrefetchCount?: number;
  readonly textPrefetchBytes?: number;
}

const MAX_CONFIG_BYTES = 64 * 1024;
const MAX_STDIN_BYTES = 1024 * 1024;
const QUIET_JSON = "{}";

const ALLOWED_CONFIG_KEYS = new Set<string>([
  "schemaVersion",
  "workspace",
  "authenticatedPrincipal",
  "agyVersion",
  "agyDataDir",
  "stateDir",
  "contextBudgetBytes",
  "tagTable",
  "textPrefetch",
  "auditLog",
  "storageRoot",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonNegativeInt(value: unknown): value is number {
  return typeof value === "number" && Number.isInteger(value) && value >= 0;
}

function configInvalid(): LoadAgyHookConfigResult {
  return { ok: false, reason: "config_invalid" };
}

function quietResult(
  event: AgyHookEventName,
  reason: string,
  receiptReason: string | null = null,
  receiptIds: readonly string[] = [],
  skipped: Readonly<Record<string, number>> = {},
  deliveryId: string | null = null,
  stdout = QUIET_JSON,
): AgyHookEntryResult {
  return {
    exitCode: 0,
    stdout,
    stderr: "",
    event,
    reason,
    receiptReason,
    receiptIds,
    skipped,
    deliveryId,
  };
}

function validateTrustedDirectory(
  rawDir: unknown,
): { readonly real: string; readonly anchored: string } | null {
  if (!isNonEmptyAbsolutePath(rawDir)) {
    return null;
  }
  let trimmed = rawDir;
  while (trimmed.length > 1 && (trimmed.endsWith("/") || trimmed.endsWith(sep))) {
    trimmed = trimmed.slice(0, -1);
  }
  let lst: ReturnType<typeof lstatSync>;
  try {
    lst = lstatSync(trimmed);
  } catch {
    return null;
  }
  if (lst.isSymbolicLink() || !lst.isDirectory()) {
    return null;
  }
  let real: string;
  try {
    real = realpathSync(trimmed);
    if (!statSync(real).isDirectory()) {
      return null;
    }
  } catch {
    return null;
  }
  const anchored = resolveParentAnchoredPath(trimmed);
  if (anchored === null) {
    return null;
  }
  return { real, anchored };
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

export function loadAgyHookConfig(
  configPath: unknown,
  forbiddenRoots?: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): LoadAgyHookConfigResult {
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

    // C-1: Exact config key whitelist.
    for (const key of Object.keys(parsed)) {
      if (!ALLOWED_CONFIG_KEYS.has(key)) {
        return configInvalid();
      }
    }

    if (parsed.schemaVersion !== 1) {
      return configInvalid();
    }

    // C-2: workspace must be an existing directory.
    const rawWorkspace = parsed.workspace;
    if (!isNonEmptyAbsolutePath(rawWorkspace)) {
      return configInvalid();
    }
    const realWorkspace = realpathSync(rawWorkspace);
    if (!statSync(realWorkspace).isDirectory()) {
      return configInvalid();
    }

    // C-2: authenticatedPrincipal.
    const rawPrincipal = parsed.authenticatedPrincipal;
    if (
      typeof rawPrincipal !== "string" ||
      rawPrincipal.length === 0 ||
      rawPrincipal.trim() !== rawPrincipal ||
      hasControlChar(rawPrincipal)
    ) {
      return configInvalid();
    }

    // C-2: agyVersion.
    const rawVersion = parsed.agyVersion;
    if (
      typeof rawVersion !== "string" ||
      rawVersion.trim().length === 0 ||
      hasControlChar(rawVersion)
    ) {
      return configInvalid();
    }

    // C-2: agyDataDir and stateDir must be real existing directories, not symlinks.
    const checkedAgyDataDir = validateTrustedDirectory(parsed.agyDataDir);
    if (checkedAgyDataDir === null) {
      return configInvalid();
    }
    const checkedStateDir = validateTrustedDirectory(parsed.stateDir);
    if (checkedStateDir === null) {
      return configInvalid();
    }

    // C-2: optional contextBudgetBytes.
    let contextBudgetBytes: number | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "contextBudgetBytes")) {
      const rawBudget = parsed.contextBudgetBytes;
      if (typeof rawBudget !== "number" || !Number.isFinite(rawBudget)) {
        return configInvalid();
      }
      contextBudgetBytes = rawBudget;
    }

    // C-2: optional tagTable.
    let tagTable: boolean | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "tagTable")) {
      if (typeof parsed.tagTable !== "boolean") {
        return configInvalid();
      }
      tagTable = parsed.tagTable;
    }

    // C-2: optional textPrefetch.
    let textPrefetch: boolean | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "textPrefetch")) {
      if (typeof parsed.textPrefetch !== "boolean") {
        return configInvalid();
      }
      textPrefetch = parsed.textPrefetch;
    }

    // C-2: optional auditLog.
    let auditLog: string | undefined;
    let checkedAudit: { readonly real: string; readonly anchored: string } | null = null;
    if (Object.prototype.hasOwnProperty.call(parsed, "auditLog")) {
      checkedAudit = validateAuditLogPath(parsed.auditLog);
      if (checkedAudit === null) {
        return configInvalid();
      }
      auditLog = parsed.auditLog as string;
    }

    // C-3: Config, auditLog, stateDir, and agyDataDir must sit outside workspace and all forbiddenRoots;
    // workspace must not sit inside agyDataDir or stateDir.
    const callerRoots =
      forbiddenRoots !== undefined ? forbiddenRoots : defaultForbiddenRoots(env ?? process.env);
    const allForbidden = normalizeForbiddenRoots([realWorkspace, ...callerRoots]);

    let storageRoot: string | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "storageRoot")) {
      const rawStorageRoot = parsed.storageRoot;
      if (typeof rawStorageRoot !== "string") {
        return configInvalid();
      }
      const verifiedRoot = trustedStorageRoot(
        { root: rawStorageRoot, forbiddenRoots: callerRoots },
        rawWorkspace,
      );
      if (verifiedRoot === null) {
        return configInvalid();
      }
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
    if (
      isPathInAnyRoot(checkedAgyDataDir.real, allForbidden) ||
      isPathInAnyRoot(checkedAgyDataDir.anchored, allForbidden) ||
      isEqualOrWithin(realWorkspace, checkedAgyDataDir.real)
    ) {
      return configInvalid();
    }
    if (
      isPathInAnyRoot(checkedStateDir.real, allForbidden) ||
      isPathInAnyRoot(checkedStateDir.anchored, allForbidden) ||
      isEqualOrWithin(realWorkspace, checkedStateDir.real)
    ) {
      return configInvalid();
    }

    const config: AgyHookConfig = {
      schemaVersion: 1,
      workspace: rawWorkspace,
      authenticatedPrincipal: rawPrincipal,
      agyVersion: rawVersion,
      agyDataDir: parsed.agyDataDir as string,
      stateDir: parsed.stateDir as string,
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

export function runAgyHookEntry(input: AgyHookEntryInput): AgyHookEntryResult {
  try {
    let nowMs: number;
    try {
      const candidate = input.now ? input.now() : Date.now();
      nowMs = typeof candidate === "number" && Number.isFinite(candidate) ? candidate : Date.now();
    } catch {
      nowMs = Date.now();
    }

    // E-2: argv must be exactly ["--config", <path>, "--event", <name>].
    if (
      !Array.isArray(input.argv) ||
      input.argv.length !== 4 ||
      input.argv[0] !== "--config" ||
      typeof input.argv[1] !== "string" ||
      input.argv[2] !== "--event" ||
      typeof input.argv[3] !== "string"
    ) {
      return quietResult(null, "config_invalid");
    }

    // C-1..C-3: Load and validate config (no audit line on invalid config, A-1).
    const effectiveForbiddenRoots =
      input.forbiddenRoots !== undefined
        ? input.forbiddenRoots
        : defaultForbiddenRoots(input.env);
    const loaded = loadAgyHookConfig(input.argv[1], effectiveForbiddenRoots, input.env);
    if (!loaded.ok) {
      return quietResult(null, "config_invalid");
    }
    const config = loaded.config;
    const rawEvent = input.argv[3];

    const finish = (args: {
      readonly event: AgyHookEventName;
      readonly reason: string;
      readonly receiptReason?: string | null;
      readonly receiptIds?: readonly string[];
      readonly skipped?: Readonly<Record<string, number>>;
      readonly deliveryId?: string | null;
      readonly stdout?: string;
      readonly conversationId?: string | null;
      readonly invocationNum?: number | null;
      readonly textPrefetchCount?: number;
      readonly textPrefetchBytes?: number;
    }): AgyHookEntryResult => {
      const stdout = args.stdout ?? QUIET_JSON;
      const receiptReason = args.receiptReason ?? null;
      const receiptIds = args.receiptIds ?? [];
      const skipped = args.skipped ?? {};
      const deliveryId = args.deliveryId ?? null;
      appendAuditLine(config.auditLog, {
        ts: nowMs,
        host: "agy",
        event: args.event,
        conversationId: args.conversationId ?? null,
        invocationNum: args.invocationNum ?? null,
        reason: args.reason,
        receiptReason,
        receiptCount: receiptIds.length,
        skipped,
        deliveryId,
        stdoutBytes: Buffer.byteLength(stdout, "utf8"),
        ...(args.textPrefetchCount !== undefined
          ? {
              textPrefetchCount: args.textPrefetchCount,
              textPrefetchBytes: args.textPrefetchBytes ?? 0,
            }
          : {}),
      });
      return quietResult(
        args.event,
        args.reason,
        receiptReason,
        receiptIds,
        skipped,
        deliveryId,
        stdout,
      );
    };

    // E-2: Only PreInvocation and Stop are supported.
    if (rawEvent !== "PreInvocation" && rawEvent !== "Stop") {
      return finish({ event: null, reason: "unsupported_event" });
    }
    const hookEvent: "PreInvocation" | "Stop" = rawEvent;

    const effectiveStorageRoot =
      config.storageRoot !== undefined ? config.storageRoot : defaultLearningStorageRoot(input.env);
    return withLearningStorage(
      { root: effectiveStorageRoot, forbiddenRoots: effectiveForbiddenRoots },
      () => {
        // E-3: stdin must be a string <= 1 MiB and parse to a JSON object.
        if (typeof input.stdinText !== "string") {
          return finish({ event: hookEvent, reason: "invalid_input" });
        }
        if (Buffer.byteLength(input.stdinText, "utf8") > MAX_STDIN_BYTES) {
          return finish({ event: hookEvent, reason: "stdin_too_large" });
        }

        let parsed: unknown;
        try {
          parsed = JSON.parse(input.stdinText);
        } catch {
          return finish({ event: hookEvent, reason: "invalid_input" });
        }
        if (!isPlainObject(parsed)) {
          return finish({ event: hookEvent, reason: "invalid_input" });
        }

        const auditConversationId = isValidHostId(parsed.conversationId)
          ? parsed.conversationId
          : null;
        const auditInvocationNum =
          hookEvent === "PreInvocation" && isNonNegativeInt(parsed.invocationNum)
            ? parsed.invocationNum
            : null;

        const versionAssessment = assessAgyVersion(config.agyVersion);
        const runtime = createAgyHookRuntime({
          workspace: config.workspace,
          authenticatedPrincipal: config.authenticatedPrincipal,
          versionAssessment,
          agyDataDir: config.agyDataDir,
          stateDir: config.stateDir,
          ...(config.contextBudgetBytes !== undefined
            ? { contextBudgetBytes: config.contextBudgetBytes }
            : {}),
          ...(config.tagTable !== undefined ? { tagTable: config.tagTable } : {}),
          ...(config.textPrefetch !== undefined ? { textPrefetch: config.textPrefetch } : {}),
          workspaceObservation: input.workspaceObservation,
          now: () => nowMs,
        });

        const runtimeRes =
          hookEvent === "PreInvocation"
            ? runtime.onPreInvocation(parsed)
            : runtime.onStop(parsed);

        return finish({
          event: hookEvent,
          reason: runtimeRes.reason,
          receiptReason: runtimeRes.receiptReason,
          receiptIds: runtimeRes.receiptIds,
          skipped: runtimeRes.skipped,
          deliveryId: runtimeRes.deliveryId,
          stdout: runtimeRes.stdout,
          conversationId: auditConversationId,
          invocationNum: auditInvocationNum,
          ...(runtimeRes.textPrefetchCount !== undefined
            ? {
                textPrefetchCount: runtimeRes.textPrefetchCount,
                textPrefetchBytes: runtimeRes.textPrefetchBytes ?? 0,
              }
            : {}),
        });
      },
    );
  } catch {
    return quietResult(null, "internal_error");
  }
}
