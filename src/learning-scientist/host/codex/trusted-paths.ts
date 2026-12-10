// r11 smoke S0 path trust and forbidden-root containment helpers (Spec §2 C-2, C-3, C-5 & §5 step 8).
// Realpath + path-segment comparisons only; zero regex literals (I-3).

import { existsSync, lstatSync, readlinkSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";

export function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      return true;
    }
  }
  return false;
}

export function isNonEmptyAbsolutePath(value: unknown): value is string {
  return (
    typeof value === "string" &&
    value.length > 0 &&
    !hasControlChar(value) &&
    isAbsolute(value)
  );
}

export function canonicalizeExistingOrParent(rawPath: string, depth = 0): string | null {
  if (depth > 20 || !isNonEmptyAbsolutePath(rawPath)) {
    return null;
  }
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
        const linkTarget = readlinkSync(cursor);
        const expanded = resolve(dirname(cursor), linkTarget);
        const nextPath = missingTail.length > 0 ? join(expanded, ...missingTail) : expanded;
        return canonicalizeExistingOrParent(nextPath, depth + 1);
      }
    } catch {
      // Entry does not exist; walk up to parent.
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      return resolved;
    }
    missingTail.unshift(basename(cursor));
    cursor = parent;
  }
}

export function isEqualOrWithin(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget);
  if (rel === "") {
    return true;
  }
  if (isAbsolute(rel)) {
    return false;
  }
  const firstSegment = rel.split(sep)[0];
  return firstSegment !== "..";
}

export function isStrictlyWithin(realTarget: string, realRoot: string): boolean {
  const rel = relative(realRoot, realTarget);
  if (rel === "") {
    return false;
  }
  if (isAbsolute(rel)) {
    return false;
  }
  const firstSegment = rel.split(sep)[0];
  return firstSegment !== "..";
}

export function normalizeForbiddenRoots(roots: readonly string[]): readonly string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of roots) {
    if (!isNonEmptyAbsolutePath(raw)) {
      continue;
    }
    const canonical = canonicalizeExistingOrParent(raw);
    if (canonical !== null && !seen.has(canonical)) {
      seen.add(canonical);
      out.push(canonical);
    }
  }
  return out;
}

export function defaultForbiddenRoots(
  env?: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const effectiveEnv = env !== undefined ? env : process.env;
  const candidates: string[] = ["/tmp"];
  const envTmp = effectiveEnv.TMPDIR;
  if (isNonEmptyAbsolutePath(envTmp)) {
    candidates.push(envTmp);
  }
  const osTmp = tmpdir();
  if (isNonEmptyAbsolutePath(osTmp)) {
    candidates.push(osTmp);
  }
  return normalizeForbiddenRoots(candidates);
}

export function isPathInAnyRoot(realTarget: string, realRoots: readonly string[]): boolean {
  for (const root of realRoots) {
    if (isEqualOrWithin(realTarget, root)) {
      return true;
    }
  }
  return false;
}

export function resolveParentAnchoredPath(rawPath: string): string | null {
  if (!isNonEmptyAbsolutePath(rawPath)) {
    return null;
  }
  const trimmed = rawPath.length > 1 && rawPath.endsWith(sep) ? rawPath.slice(0, -1) : rawPath;
  const parent = dirname(trimmed);
  const name = basename(trimmed);
  if (name.length === 0 || name === "." || name === "..") {
    return null;
  }
  try {
    const realParent = realpathSync(parent);
    return join(realParent, name);
  } catch {
    return null;
  }
}
