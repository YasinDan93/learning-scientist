// r11 M-b trusted MCP configuration loader and workspace binder (Spec §4 C-1..C-4).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Read-only.

import { existsSync, lstatSync, readFileSync, readlinkSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import {
  CONTAINER_TIMEOUT_MAX_MS,
  CONTAINER_TIMEOUT_MIN_MS,
  isPinnedImageRef,
  isValidCheckArgv,
  isValidCheckId,
} from "../sandbox/container-runner.ts";
import { defaultForbiddenStorageRoots, trustedStorageRoot } from "../session/storage-locator.ts";

const MAX_CONFIG_BYTES = 65_536;
const MAX_WORKSPACES = 64;
const MAX_CHECKS_PER_WORKSPACE = 16;
const DEFAULT_CHECK_TIMEOUT_MS = 30_000;
const ALLOWED_TOP_KEYS = new Set<string>(["schemaVersion", "storageRoot", "workspaces"]);
const ALLOWED_WS_KEYS = new Set<string>([
  "path",
  "authenticatedPrincipal",
  "contextBudgetBytes",
  "checks",
  "consolidation",
  "autoWrite",
]);
const ALLOWED_CHECK_KEYS = new Set<string>(["id", "image", "argv", "timeoutMs"]);
const ALLOWED_CONSOLIDATION_KEYS = new Set<string>([
  "softThresholdBytes",
  "rawPendingThreshold",
  "maxPackageBytes",
  "rawRetentionDays",
]);
const ALLOWED_AUTO_WRITE_KEYS = new Set<string>([
  "enabled",
  "maxPerHour",
  "maxPerRun",
]);

export const DEFAULT_LEARNING_MCP_CONSOLIDATION_CONFIG = {
  softThresholdBytes: 32_768,
  rawPendingThreshold: 20,
  maxPackageBytes: 16_384,
  rawRetentionDays: 30,
} as const;

export interface LearningMcpConsolidationConfig {
  readonly softThresholdBytes: number;
  readonly rawPendingThreshold: number;
  readonly maxPackageBytes: number;
  readonly rawRetentionDays: number;
}

export const DEFAULT_LEARNING_MCP_AUTO_WRITE_CONFIG = {
  enabled: false,
  maxPerHour: 10,
  maxPerRun: 5,
} as const;

export interface LearningMcpAutoWriteConfig {
  readonly enabled: boolean;
  readonly maxPerHour: number;
  readonly maxPerRun: number;
}

export interface LearningMcpCheckConfig {
  readonly id: string;
  readonly image: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
}

export interface LearningMcpWorkspaceBinding {
  readonly path: string;
  readonly realPath: string;
  readonly authenticatedPrincipal: string;
  readonly contextBudgetBytes?: number;
  readonly checks?: readonly LearningMcpCheckConfig[];
  readonly consolidation?: LearningMcpConsolidationConfig;
  readonly autoWrite?: LearningMcpAutoWriteConfig;
}

export interface LearningMcpConfig {
  readonly schemaVersion: 1;
  readonly storageRoot?: string;
  readonly workspaces: readonly LearningMcpWorkspaceBinding[];
}

export type LoadLearningMcpConfigResult =
  | { readonly ok: true; readonly config: LearningMcpConfig }
  | { readonly ok: false; readonly reason: "config_invalid" };

const INVALID: LoadLearningMcpConfigResult = { ok: false, reason: "config_invalid" };

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function hasControlChar(v: string): boolean {
  for (let i = 0; i < v.length; i += 1) {
    const code = v.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isValidAbsolutePath(v: unknown): v is string {
  return typeof v === "string" && v.length > 0 && !hasControlChar(v) && isAbsolute(v);
}

function canonicalizePath(rawPath: string, depth = 0): string | null {
  if (depth > 20 || !isValidAbsolutePath(rawPath)) return null;
  const resolved = resolve(rawPath);
  if (existsSync(resolved)) {
    try { return realpathSync(resolved); } catch { return null; }
  }
  const tail: string[] = [];
  let cursor = resolved;
  while (true) {
    if (existsSync(cursor)) {
      try {
        const base = realpathSync(cursor);
        return tail.length > 0 ? join(base, ...tail) : base;
      } catch {
        return null;
      }
    }
    try {
      if (lstatSync(cursor).isSymbolicLink()) {
        const expanded = resolve(dirname(cursor), readlinkSync(cursor));
        return canonicalizePath(tail.length > 0 ? join(expanded, ...tail) : expanded, depth + 1);
      }
    } catch {
      // Entry does not exist; walk up.
    }
    const parent = dirname(cursor);
    if (parent === cursor) return resolved;
    tail.unshift(basename(cursor));
    cursor = parent;
  }
}

function resolveParentAnchoredPath(rawPath: string): string | null {
  try {
    const parentReal = realpathSync(dirname(rawPath));
    const name = basename(rawPath);
    if (name.length === 0 || name === "." || name === "..") return null;
    return join(parentReal, name);
  } catch {
    return null;
  }
}

function isEqualOrWithin(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== "..";
}

function normalizeRoots(roots: readonly string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of roots) {
    const canonical = canonicalizePath(raw);
    if (canonical !== null && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

export function loadLearningMcpConfig(
  configPath: unknown,
  forbiddenRoots?: readonly string[],
  env?: Readonly<Record<string, string | undefined>>,
): LoadLearningMcpConfigResult {
  try {
    if (!isValidAbsolutePath(configPath)) return INVALID;
    if (configPath.endsWith("/") || configPath.endsWith(sep)) return INVALID;
    const anchored = resolveParentAnchoredPath(configPath);
    if (anchored === null) return INVALID;

    const realConfig = realpathSync(configPath);
    const st = statSync(realConfig);
    if (!st.isFile() || st.size > MAX_CONFIG_BYTES) return INVALID;

    const rawText = readFileSync(realConfig, "utf8");
    if (Buffer.byteLength(rawText, "utf8") > MAX_CONFIG_BYTES) return INVALID;

    const parsed: unknown = JSON.parse(rawText);
    if (!isPlainObject(parsed)) return INVALID;
    for (const k of Object.keys(parsed)) if (!ALLOWED_TOP_KEYS.has(k)) return INVALID;
    if (parsed.schemaVersion !== 1) return INVALID;

    const rawWs = parsed.workspaces;
    if (!Array.isArray(rawWs) || rawWs.length < 1 || rawWs.length > MAX_WORKSPACES) return INVALID;

    const callerForbidden = forbiddenRoots !== undefined ? forbiddenRoots : defaultForbiddenStorageRoots(env);
    for (const f of normalizeRoots(callerForbidden)) {
      if (isEqualOrWithin(realConfig, f) || isEqualOrWithin(anchored, f)) return INVALID;
    }

    const seenReal = new Set<string>();
    const workspaces: LearningMcpWorkspaceBinding[] = [];
    for (const item of rawWs) {
      if (!isPlainObject(item)) return INVALID;
      for (const k of Object.keys(item)) if (!ALLOWED_WS_KEYS.has(k)) return INVALID;
      const rawPath = item.path;
      if (!isValidAbsolutePath(rawPath)) return INVALID;
      const realPath = realpathSync(rawPath);
      if (!statSync(realPath).isDirectory() || seenReal.has(realPath)) return INVALID;
      seenReal.add(realPath);
      if (isEqualOrWithin(realConfig, realPath) || isEqualOrWithin(anchored, realPath)) return INVALID;

      const p = item.authenticatedPrincipal;
      if (typeof p !== "string" || p.length === 0 || p.trim() !== p || hasControlChar(p)) return INVALID;

      let contextBudgetBytes: number | undefined;
      if (Object.prototype.hasOwnProperty.call(item, "contextBudgetBytes")) {
        if (typeof item.contextBudgetBytes !== "number" || !Number.isFinite(item.contextBudgetBytes)) return INVALID;
        contextBudgetBytes = item.contextBudgetBytes;
      }

      let checks: LearningMcpCheckConfig[] | undefined;
      if (Object.prototype.hasOwnProperty.call(item, "checks")) {
        const rawChecks = item.checks;
        if (!Array.isArray(rawChecks) || rawChecks.length < 1 || rawChecks.length > MAX_CHECKS_PER_WORKSPACE) {
          return INVALID;
        }
        const seenCheckIds = new Set<string>();
        checks = [];
        for (const rawCheck of rawChecks) {
          if (!isPlainObject(rawCheck)) return INVALID;
          for (const k of Object.keys(rawCheck)) if (!ALLOWED_CHECK_KEYS.has(k)) return INVALID;
          if (!isValidCheckId(rawCheck.id) || seenCheckIds.has(rawCheck.id)) return INVALID;
          if (!isPinnedImageRef(rawCheck.image) || !isValidCheckArgv(rawCheck.argv)) return INVALID;
          let timeoutMs = DEFAULT_CHECK_TIMEOUT_MS;
          if (Object.prototype.hasOwnProperty.call(rawCheck, "timeoutMs")) {
            const t = rawCheck.timeoutMs;
            if (
              typeof t !== "number" ||
              !Number.isInteger(t) ||
              t < CONTAINER_TIMEOUT_MIN_MS ||
              t > CONTAINER_TIMEOUT_MAX_MS
            ) {
              return INVALID;
            }
            timeoutMs = t;
          }
          seenCheckIds.add(rawCheck.id);
          checks.push({ id: rawCheck.id, image: rawCheck.image, argv: [...rawCheck.argv], timeoutMs });
        }
      }

      let consolidation: LearningMcpConsolidationConfig | undefined;
      if (Object.prototype.hasOwnProperty.call(item, "consolidation")) {
        const rawCons = item.consolidation;
        if (!isPlainObject(rawCons)) return INVALID;
        for (const k of Object.keys(rawCons)) {
          if (!ALLOWED_CONSOLIDATION_KEYS.has(k)) return INVALID;
        }
        let softThresholdBytes: number = DEFAULT_LEARNING_MCP_CONSOLIDATION_CONFIG.softThresholdBytes;
        if (Object.prototype.hasOwnProperty.call(rawCons, "softThresholdBytes")) {
          const v = rawCons.softThresholdBytes;
          if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) return INVALID;
          softThresholdBytes = v;
        }
        let rawPendingThreshold: number = DEFAULT_LEARNING_MCP_CONSOLIDATION_CONFIG.rawPendingThreshold;
        if (Object.prototype.hasOwnProperty.call(rawCons, "rawPendingThreshold")) {
          const v = rawCons.rawPendingThreshold;
          if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) return INVALID;
          rawPendingThreshold = v;
        }
        let maxPackageBytes: number = DEFAULT_LEARNING_MCP_CONSOLIDATION_CONFIG.maxPackageBytes;
        if (Object.prototype.hasOwnProperty.call(rawCons, "maxPackageBytes")) {
          const v = rawCons.maxPackageBytes;
          if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1) return INVALID;
          maxPackageBytes = v;
        }
        let rawRetentionDays: number = DEFAULT_LEARNING_MCP_CONSOLIDATION_CONFIG.rawRetentionDays;
        if (Object.prototype.hasOwnProperty.call(rawCons, "rawRetentionDays")) {
          const v = rawCons.rawRetentionDays;
          if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > 365) return INVALID;
          rawRetentionDays = v;
        }
        consolidation = { softThresholdBytes, rawPendingThreshold, maxPackageBytes, rawRetentionDays };
      }

      let autoWrite: LearningMcpAutoWriteConfig | undefined;
      if (Object.prototype.hasOwnProperty.call(item, "autoWrite")) {
        const rawAuto = item.autoWrite;
        if (!isPlainObject(rawAuto)) return INVALID;
        for (const k of Object.keys(rawAuto)) {
          if (!ALLOWED_AUTO_WRITE_KEYS.has(k)) return INVALID;
        }
        let enabled: boolean = DEFAULT_LEARNING_MCP_AUTO_WRITE_CONFIG.enabled;
        if (Object.prototype.hasOwnProperty.call(rawAuto, "enabled")) {
          if (typeof rawAuto.enabled !== "boolean") return INVALID;
          enabled = rawAuto.enabled;
        }
        let maxPerHour: number = DEFAULT_LEARNING_MCP_AUTO_WRITE_CONFIG.maxPerHour;
        if (Object.prototype.hasOwnProperty.call(rawAuto, "maxPerHour")) {
          const v = rawAuto.maxPerHour;
          if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > 1000) return INVALID;
          maxPerHour = v;
        }
        let maxPerRun: number = DEFAULT_LEARNING_MCP_AUTO_WRITE_CONFIG.maxPerRun;
        if (Object.prototype.hasOwnProperty.call(rawAuto, "maxPerRun")) {
          const v = rawAuto.maxPerRun;
          if (typeof v !== "number" || !Number.isSafeInteger(v) || v < 1 || v > 10) return INVALID;
          maxPerRun = v;
        }
        autoWrite = { enabled, maxPerHour, maxPerRun };
      }

      workspaces.push({
        path: rawPath,
        realPath,
        authenticatedPrincipal: p,
        ...(contextBudgetBytes !== undefined ? { contextBudgetBytes } : {}),
        ...(checks !== undefined ? { checks } : {}),
        ...(consolidation !== undefined ? { consolidation } : {}),
        ...(autoWrite !== undefined ? { autoWrite } : {}),
      });
    }

    let storageRoot: string | undefined;
    if (Object.prototype.hasOwnProperty.call(parsed, "storageRoot")) {
      if (typeof parsed.storageRoot !== "string") return INVALID;
      let verified: string | null = null;
      for (const ws of workspaces) {
        verified = trustedStorageRoot({ root: parsed.storageRoot, forbiddenRoots: callerForbidden }, ws.path);
        if (verified === null) return INVALID;
      }
      if (verified === null) return INVALID;
      storageRoot = verified;
    }

    return { ok: true, config: { schemaVersion: 1, ...(storageRoot !== undefined ? { storageRoot } : {}), workspaces } };
  } catch {
    return INVALID;
  }
}

export function bindWorkspace(config: LearningMcpConfig, workspace: string): LearningMcpWorkspaceBinding | null {
  try {
    if (typeof workspace !== "string" || workspace.length === 0 || hasControlChar(workspace)) return null;
    const realTarget = realpathSync(resolve(workspace));
    if (!statSync(realTarget).isDirectory()) return null;
    for (const ws of config.workspaces) if (ws.realPath === realTarget) return ws;
    return null;
  } catch {
    return null;
  }
}
