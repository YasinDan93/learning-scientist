// r11 M-a read-only learning storage locator (Spec §2 L-1..L-5).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Never writes.

import { existsSync, lstatSync, readdirSync, readlinkSync, realpathSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { syncCanonicalSha256 } from "../store/types.ts";

export const MIGRATION_MARKER_NAME = "MIGRATED.json";
export const STORAGE_HOME_ENV = "LEARNING_SCIENTIST_HOME";

export interface LearningStorageConfig {
  readonly root: string;
  readonly forbiddenRoots: readonly string[];
}

export type LearningStorageResolution =
  | { readonly mode: "external"; readonly dir: string; readonly projectNamespace: string }
  | { readonly mode: "legacy"; readonly dir: string; readonly projectNamespace: string }
  | { readonly mode: "unavailable"; readonly reason: string; readonly projectNamespace: string };

export class LearningStorageUnavailableError extends Error {
  readonly reason: string;
  readonly projectNamespace: string;

  constructor(reason: string, projectNamespace: string) {
    super(`Learning storage unavailable (${reason}) for ${projectNamespace}`);
    this.name = "LearningStorageUnavailableError";
    this.reason = reason;
    this.projectNamespace = projectNamespace;
  }
}

const configStack: LearningStorageConfig[] = [];

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

function isValidAbsolutePath(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && !hasControlChar(value) && isAbsolute(value);
}

function canonicalizePath(rawPath: string, depth = 0): string | null {
  if (depth > 20 || !isValidAbsolutePath(rawPath)) return null;
  const resolved = resolve(rawPath);
  if (existsSync(resolved)) {
    try {
      return realpathSync(resolved);
    } catch {
      return null;
    }
  }
  const missingTail: string[] = [];
  let cursor = resolved;
  while (true) {
    if (existsSync(cursor)) {
      try {
        const realBase = realpathSync(cursor);
        return missingTail.length > 0 ? join(realBase, ...missingTail) : realBase;
      } catch {
        return null;
      }
    }
    try {
      const st = lstatSync(cursor);
      if (st.isSymbolicLink()) {
        const expanded = resolve(dirname(cursor), readlinkSync(cursor));
        const nextPath = missingTail.length > 0 ? join(expanded, ...missingTail) : expanded;
        return canonicalizePath(nextPath, depth + 1);
      }
    } catch {
      // Entry does not exist; walk up to parent.
    }
    const parent = dirname(cursor);
    if (parent === cursor) return resolved;
    missingTail.unshift(basename(cursor));
    cursor = parent;
  }
}

function isEqualOrWithin(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget);
  if (rel === "") return true;
  if (isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== "..";
}

function isStrictlyWithin(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget);
  if (rel === "" || isAbsolute(rel)) return false;
  return rel.split(sep)[0] !== "..";
}

export function workspaceProjectNamespace(workspaceDir: string): string {
  const abs = resolve(workspaceDir);
  return `proj-${syncCanonicalSha256({ workspace: abs }).slice("sha256:".length, "sha256:".length + 16)}`;
}

export function defaultLearningStorageRoot(
  env?: Readonly<Record<string, string | undefined>>,
  home?: string,
): string {
  const effectiveEnv = env !== undefined ? env : process.env;
  const override = effectiveEnv[STORAGE_HOME_ENV];
  if (typeof override === "string" && override.trim().length > 0) return override;
  const baseHome = home !== undefined && home.length > 0 ? home : homedir();
  return join(baseHome, ".learning-scientist");
}

export function defaultForbiddenStorageRoots(
  env?: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const effectiveEnv = env !== undefined ? env : process.env;
  const candidates: string[] = ["/tmp"];
  if (isValidAbsolutePath(effectiveEnv.TMPDIR)) candidates.push(effectiveEnv.TMPDIR);
  const osTmp = tmpdir();
  if (isValidAbsolutePath(osTmp)) candidates.push(osTmp);
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of candidates) {
    const canonical = canonicalizePath(raw);
    if (canonical !== null && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

export function currentLearningStorageConfig(): LearningStorageConfig {
  if (configStack.length > 0) return configStack[configStack.length - 1]!;
  return {
    root: defaultLearningStorageRoot(process.env),
    forbiddenRoots: defaultForbiddenStorageRoots(process.env),
  };
}

export function withLearningStorage<T>(config: LearningStorageConfig, fn: () => T): T {
  configStack.push({ root: config.root, forbiddenRoots: [...config.forbiddenRoots] });
  try {
    return fn();
  } finally {
    configStack.pop();
  }
}

export function trustedStorageRoot(config: LearningStorageConfig, workspace: string): string | null {
  if (!isValidAbsolutePath(config.root)) return null;
  const canonicalRoot = canonicalizePath(config.root);
  const canonicalWorkspace = canonicalizePath(resolve(workspace));
  if (canonicalRoot === null || canonicalWorkspace === null) return null;
  if (isEqualOrWithin(canonicalRoot, canonicalWorkspace) || isEqualOrWithin(canonicalWorkspace, canonicalRoot)) {
    return null;
  }
  const normalizedForbidden: string[] = [];
  for (const rawForbidden of config.forbiddenRoots) {
    const canonicalForbidden = canonicalizePath(rawForbidden);
    if (canonicalForbidden !== null) {
      normalizedForbidden.push(canonicalForbidden);
      if (isEqualOrWithin(canonicalRoot, canonicalForbidden)) return null;
    }
  }
  // Reject symlinks planted directly inside workspace or forbidden roots.
  const trimmedRoot = resolve(config.root);
  try {
    if (lstatSync(trimmedRoot).isSymbolicLink()) {
      const parentReal = canonicalizePath(dirname(trimmedRoot));
      if (parentReal !== null) {
        const anchored = join(parentReal, basename(trimmedRoot));
        if (isEqualOrWithin(anchored, canonicalWorkspace)) return null;
        for (const f of normalizedForbidden) if (isEqualOrWithin(anchored, f)) return null;
      }
    }
  } catch {
    // Root does not exist yet; canonicalizePath already resolved any symlink ancestors.
  }
  return canonicalRoot;
}

export function externalWorkspaceDir(root: string, workspace: string): string {
  return join(root, "workspaces", workspaceProjectNamespace(workspace));
}

function dirHasSymlinkEntry(dirPath: string): boolean {
  let names: string[];
  try {
    names = readdirSync(dirPath);
  } catch {
    return true;
  }
  for (let i = 0; i < names.length; i += 1) {
    try {
      const st = lstatSync(join(dirPath, names[i]!));
      if (st.isSymbolicLink()) return true;
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code === "ENOENT") continue;
      return true;
    }
  }
  return false;
}

export function resolveLearningStorage(
  workspace: string,
  configOverride?: LearningStorageConfig,
): LearningStorageResolution {
  const absWorkspace = resolve(workspace);
  const projectNamespace = workspaceProjectNamespace(absWorkspace);
  const legacyDir = join(absWorkspace, ".learning-scientist");
  const cfg = configOverride !== undefined ? configOverride : currentLearningStorageConfig();
  const trustedRoot = trustedStorageRoot(cfg, absWorkspace);

  if (trustedRoot !== null) {
    const extDir = join(trustedRoot, "workspaces", projectNamespace);
    try {
      const st = lstatSync(extDir);
      if (
        st.isSymbolicLink() ||
        !st.isDirectory() ||
        !isStrictlyWithin(realpathSync(extDir), trustedRoot) ||
        dirHasSymlinkEntry(extDir)
      ) {
        return { mode: "unavailable", reason: "external_store_invalid", projectNamespace };
      }
      return { mode: "external", dir: extDir, projectNamespace };
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT" && code !== "ENOTDIR") {
        return { mode: "unavailable", reason: "external_store_invalid", projectNamespace };
      }
    }
  }

  let legacyExists = false;
  try {
    const legacyStat = lstatSync(legacyDir);
    if (legacyStat.isSymbolicLink() || !legacyStat.isDirectory()) {
      return { mode: "unavailable", reason: "legacy_store_invalid", projectNamespace };
    }
    legacyExists = true;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return { mode: "unavailable", reason: "legacy_store_invalid", projectNamespace };
    }
  }

  if (!legacyExists) {
    return { mode: "legacy", dir: legacyDir, projectNamespace };
  }

  const markerPath = join(legacyDir, MIGRATION_MARKER_NAME);
  try {
    lstatSync(markerPath);
    return {
      mode: "unavailable",
      reason: trustedRoot === null ? "storage_root_untrusted" : "migrated_store_missing",
      projectNamespace,
    };
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT" && code !== "ENOTDIR") {
      return {
        mode: "unavailable",
        reason: trustedRoot === null ? "storage_root_untrusted" : "migrated_store_missing",
        projectNamespace,
      };
    }
  }

  if (dirHasSymlinkEntry(legacyDir)) {
    return { mode: "unavailable", reason: "legacy_store_invalid", projectNamespace };
  }

  return { mode: "legacy", dir: legacyDir, projectNamespace };
}

export function resolveLearningDir(workspace: string, configOverride?: LearningStorageConfig): string {
  const resolved = resolveLearningStorage(workspace, configOverride);
  if (resolved.mode === "unavailable") {
    throw new LearningStorageUnavailableError(resolved.reason, resolved.projectNamespace);
  }
  return resolved.dir;
}
