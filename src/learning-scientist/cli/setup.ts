// 0.10.0 one-command setup orchestrator (Spec: docs/learning-scientist/product/r11-100-spec.md).
// Dry-run by default; --apply writes only by delegating to runInstallMcpCommand and runInstallCommand.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { spawnSync } from "node:child_process";
import {
  accessSync,
  closeSync,
  constants,
  lstatSync,
  openSync,
  readlinkSync,
  readSync,
  realpathSync,
  statSync,
} from "node:fs";
import { basename, delimiter, dirname, join, resolve } from "node:path";
import {
  canonicalizeExistingOrParent,
  defaultForbiddenRoots,
  hasControlChar,
  isNonEmptyAbsolutePath,
  isPathInAnyRoot,
} from "../host/codex/trusted-paths.ts";
import { trustedStorageRoot } from "../session/storage-locator.ts";
import { readRegularUtf8FileIfExists } from "./fs-write.ts";
import {
  checkExistingAgyDataDir,
  isValidPrincipal,
  resolveValidWorkspace,
  runInstallCommand,
  runInstallMcpCommand,
  type CliCommandOutput,
} from "./install.ts";
import {
  defaultBinaryPathFor,
  hookConfigPathFor,
  mcpConfigPathFor,
  resolveCodexHome,
  resolveLearningHome,
  resolveUserHome,
  shellQuotePath,
  SUPPORTED_HOSTS,
  workspaceNamespaceFor,
  type SupportedHost,
} from "./paths.ts";
import { isStandaloneBinary } from "./node-resolve.ts";

export interface SetupCommandInput {
  readonly workspace: string;
  readonly principal?: string;
  readonly hosts: readonly SupportedHost[];
  readonly explicitHosts: boolean;
  readonly bin?: string;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly platform?: string;
}

export type SetupPrincipalSource = "flag" | "existing" | "default";

export interface SetupDetectedHost {
  readonly host: SupportedHost;
  readonly version: string;
  readonly path: string;
}

export interface SetupSkippedHost {
  readonly host: SupportedHost;
  readonly reason: string;
}

export interface SetupStepResult {
  readonly host: "mcp" | SupportedHost;
  readonly ok: boolean;
  readonly hostConfigPath?: string;
  readonly hostConfigChange?: string;
  readonly mcpConfigPath?: string;
  readonly mcpConfigChange?: string;
  readonly notes: readonly string[];
  readonly error?: string;
  readonly pending?: boolean;
}

interface PrincipalRecord {
  readonly source: "mcp" | SupportedHost;
  readonly path: string;
  readonly principal: string;
}

interface PlannedHostStep {
  readonly host: SupportedHost;
  readonly version: string;
  readonly preview: Record<string, unknown>;
}

const VERSION_PROBE_TIMEOUT_MS = 5000;
const SHEBANG_READ_MAX_BYTES = 512;
const MAX_SHEBANG_CHAIN_DEPTH = 4;
const MAX_SYMLINK_EXPANSIONS = 40;

interface FileIdentity {
  readonly dev: number;
  readonly ino: number;
}

interface ForbiddenRootContext {
  readonly canonicalPaths: readonly string[];
  readonly identities: readonly FileIdentity[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function jsonStdout(obj: Record<string, unknown>): string {
  return `${JSON.stringify(obj, null, 2)}\n`;
}

function parseCliJson(res: CliCommandOutput): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(res.stdout);
    return isPlainObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function extractCliError(res: CliCommandOutput): string {
  const parsed = parseCliJson(res);
  if (parsed !== null && typeof parsed.error === "string" && parsed.error.length > 0) {
    return parsed.error;
  }
  return "install_failed";
}

function hostBinaryName(host: SupportedHost): string {
  if (host === "claude-code") return "claude";
  if (host === "codex") return "codex";
  if (host === "agy") return "agy";
  return "opencode";
}

function isAsciiLetterCode(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function splitPathComponents(rawTail: string, platform: string): string[] {
  if (platform !== "win32") {
    return rawTail.split("/");
  }
  const parts: string[] = [];
  let start = 0;
  for (let i = 0; i < rawTail.length; i += 1) {
    const code = rawTail.charCodeAt(i);
    if (code === 0x2f || code === 0x5c) {
      parts.push(rawTail.slice(start, i));
      start = i + 1;
    }
  }
  parts.push(rawTail.slice(start));
  return parts;
}

function parseAbsoluteRoot(
  rawPath: string,
  platform: string,
): { readonly root: string; readonly tail: string; readonly sepChar: string } | null {
  if (platform === "win32") {
    if (
      rawPath.length >= 3 &&
      isAsciiLetterCode(rawPath.charCodeAt(0)) &&
      rawPath.charCodeAt(1) === 0x3a &&
      (rawPath.charCodeAt(2) === 0x5c || rawPath.charCodeAt(2) === 0x2f)
    ) {
      const driveRoot = `${rawPath.slice(0, 2)}\\`;
      return { root: driveRoot, tail: rawPath.slice(3), sepChar: "\\" };
    }
    if (
      (rawPath.startsWith("\\\\") || rawPath.startsWith("//")) &&
      rawPath.length > 2
    ) {
      const parts = splitPathComponents(rawPath.slice(2), "win32");
      if (parts.length >= 2 && parts[0]!.length > 0 && parts[1]!.length > 0) {
        const uncRoot = `\\\\${parts[0]!}\\${parts[1]!}`;
        return { root: uncRoot, tail: parts.slice(2).join("\\"), sepChar: "\\" };
      }
      return null;
    }
  }
  if (rawPath.startsWith("/")) {
    return { root: "/", tail: rawPath.slice(1), sepChar: "/" };
  }
  return null;
}

function nativeRealpath(targetPath: string): string {
  if (typeof realpathSync.native === "function") {
    try {
      const resolved = realpathSync.native(targetPath);
      if (typeof resolved === "string" && resolved.length > 0) {
        return resolved;
      }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR" || code === "EACCES" || code === "ELOOP" || code === "ENAMETOOLONG") {
        throw err;
      }
    }
  }
  return realpathSync(targetPath);
}

function parentWithinRoot(current: string, root: string, sepChar: string): string {
  if (current === root || current.length <= root.length) {
    return root;
  }
  const idx = current.lastIndexOf(sepChar);
  if (idx < root.length) {
    return root;
  }
  return current.slice(0, idx);
}

function resolveSegmentsFromBase(
  base: string,
  segments: readonly string[],
  root: string,
  sepChar: string,
  platform: string,
  state: { symlinks: number },
): string | null {
  let current = base;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (seg === "" || seg === ".") {
      try {
        if (!statSync(current).isDirectory()) {
          return null;
        }
      } catch {
        return null;
      }
      continue;
    }
    if (seg === "..") {
      try {
        if (!statSync(current).isDirectory()) {
          return null;
        }
      } catch {
        return null;
      }
      current = parentWithinRoot(current, root, sepChar);
      continue;
    }
    const next = current.endsWith(sepChar) ? `${current}${seg}` : `${current}${sepChar}${seg}`;
    let lst;
    try {
      lst = lstatSync(next);
    } catch {
      return null;
    }
    if (lst.isSymbolicLink()) {
      state.symlinks += 1;
      if (state.symlinks > MAX_SYMLINK_EXPANSIONS) {
        return null;
      }
      let linkTarget: string;
      try {
        linkTarget = readlinkSync(next);
      } catch {
        return null;
      }
      if (linkTarget.length === 0 || hasControlChar(linkTarget)) {
        return null;
      }
      const absTarget = parseAbsoluteRoot(linkTarget, platform);
      if (absTarget !== null) {
        let realTargetRoot = absTarget.root;
        try {
          realTargetRoot = nativeRealpath(absTarget.root);
        } catch {
          realTargetRoot = absTarget.root;
        }
        const resolved = resolveSegmentsFromBase(
          realTargetRoot,
          splitPathComponents(absTarget.tail, platform),
          realTargetRoot,
          absTarget.sepChar,
          platform,
          state,
        );
        if (resolved === null) {
          return null;
        }
        current = resolved;
      } else {
        const resolved = resolveSegmentsFromBase(
          current,
          splitPathComponents(linkTarget, platform),
          root,
          sepChar,
          platform,
          state,
        );
        if (resolved === null) {
          return null;
        }
        current = resolved;
      }
      continue;
    }
    try {
      current = nativeRealpath(next);
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (i < segments.length - 1 && (code === "EPERM" || code === "EACCES")) {
        current = next;
      } else {
        return null;
      }
    }
  }
  return current;
}

// Resolve rawPath by OS/system semantics without pre-folding `..` across symlinks
// (Bun's realpathSync/realpathSync.native may lexically fold `..` before resolving symlinks).
function resolveRealPathBySystem(rawPath: string, platform: string): string | null {
  if (!isNonEmptyAbsolutePath(rawPath)) {
    return null;
  }
  const parsed = parseAbsoluteRoot(rawPath, platform);
  if (parsed === null) {
    return null;
  }
  let realRoot = parsed.root;
  try {
    realRoot = nativeRealpath(parsed.root);
  } catch {
    realRoot = parsed.root;
  }
  return resolveSegmentsFromBase(
    realRoot,
    splitPathComponents(parsed.tail, platform),
    realRoot,
    parsed.sepChar,
    platform,
    { symlinks: 0 },
  );
}

function buildForbiddenRootContext(
  rawRoots: readonly string[],
  platform: string,
): ForbiddenRootContext {
  const canonicalPaths: string[] = [];
  const seenPaths = new Set<string>();
  const identities: FileIdentity[] = [];
  const seenIds = new Set<string>();

  for (let i = 0; i < rawRoots.length; i += 1) {
    const raw = rawRoots[i]!;
    if (!isNonEmptyAbsolutePath(raw)) {
      continue;
    }
    const resolved = resolveRealPathBySystem(raw, platform);
    if (resolved !== null) {
      if (!seenPaths.has(resolved)) {
        seenPaths.add(resolved);
        canonicalPaths.push(resolved);
      }
      try {
        const st = statSync(resolved);
        if (
          typeof st.dev === "number" &&
          Number.isFinite(st.dev) &&
          typeof st.ino === "number" &&
          Number.isFinite(st.ino) &&
          st.ino !== 0
        ) {
          const key = `${st.dev}:${st.ino}`;
          if (!seenIds.has(key)) {
            seenIds.add(key);
            identities.push({ dev: st.dev, ino: st.ino });
          }
        }
      } catch {
        // Ignore stat failures on root identity collection; canonical path check remains active.
      }
      continue;
    }
    const fallback = canonicalizeExistingOrParent(raw);
    if (fallback !== null && !seenPaths.has(fallback)) {
      seenPaths.add(fallback);
      canonicalPaths.push(fallback);
    }
  }

  return { canonicalPaths, identities };
}

function isResolvedPathInForbiddenRoots(
  resolvedPath: string,
  forbidden: ForbiddenRootContext,
): boolean {
  if (isPathInAnyRoot(resolvedPath, forbidden.canonicalPaths)) {
    return true;
  }
  if (forbidden.identities.length === 0) {
    return false;
  }
  let cursor = resolvedPath;
  while (true) {
    let st;
    try {
      st = statSync(cursor);
    } catch {
      return true;
    }
    if (
      typeof st.dev === "number" &&
      Number.isFinite(st.dev) &&
      typeof st.ino === "number" &&
      Number.isFinite(st.ino) &&
      st.ino !== 0
    ) {
      for (let i = 0; i < forbidden.identities.length; i += 1) {
        const id = forbidden.identities[i]!;
        if (st.dev === id.dev && st.ino === id.ino) {
          return true;
        }
      }
    }
    const parent = dirname(cursor);
    if (parent === cursor) {
      break;
    }
    cursor = parent;
  }
  return false;
}

function splitRawParent(rawPath: string, platform: string): string | null {
  if (rawPath.length === 0) {
    return null;
  }
  const hasSep = (ch: number) => ch === 0x2f || (platform === "win32" && ch === 0x5c);
  if (hasSep(rawPath.charCodeAt(rawPath.length - 1))) {
    return null;
  }
  let lastSep = -1;
  for (let i = rawPath.length - 1; i >= 0; i -= 1) {
    if (hasSep(rawPath.charCodeAt(i))) {
      lastSep = i;
      break;
    }
  }
  if (lastSep < 0) {
    return null;
  }
  const base = rawPath.slice(lastSep + 1);
  if (base.length === 0 || base === "." || base === "..") {
    return null;
  }
  if (lastSep === 0) {
    return rawPath[0]!;
  }
  if (platform === "win32" && lastSep === 2 && rawPath.charCodeAt(1) === 0x3a) {
    return rawPath.slice(0, 3);
  }
  return rawPath.slice(0, lastSep);
}

function macosAppBundleCandidate(
  host: SupportedHost,
  env: Readonly<Record<string, string | undefined>>,
  forbidden: ForbiddenRootContext,
  platform: string,
): string | null {
  if (host !== "codex" && host !== "opencode") {
    return null;
  }
  const rawAppDir = env.LEARNING_SCIENTIST_APP_DIR;
  const appDir =
    typeof rawAppDir === "string" && rawAppDir.trim().length > 0
      ? rawAppDir
      : "/Applications";
  const realAppDir = resolveRealPathBySystem(appDir, platform);
  if (
    realAppDir === null ||
    !isExistingDirectory(realAppDir) ||
    isResolvedPathInForbiddenRoots(realAppDir, forbidden)
  ) {
    return null;
  }
  if (host === "codex") {
    return join(realAppDir, "ChatGPT.app", "Contents", "Resources", "codex-cli", "bin", "codex");
  }
  return join(realAppDir, "OpenCode.app", "Contents", "Resources", "opencode-cli");
}

function isSafeExecutable(
  candidate: string,
  forbidden: ForbiddenRootContext,
  platform: string,
): boolean {
  if (!isNonEmptyAbsolutePath(candidate)) {
    return false;
  }
  const rawParent = splitRawParent(candidate, platform);
  if (rawParent === null) {
    return false;
  }
  const realParent = resolveRealPathBySystem(rawParent, platform);
  if (realParent === null || isResolvedPathInForbiddenRoots(realParent, forbidden)) {
    return false;
  }
  const realTarget = resolveRealPathBySystem(candidate, platform);
  if (realTarget === null || isResolvedPathInForbiddenRoots(realTarget, forbidden)) {
    return false;
  }
  try {
    const st = statSync(realTarget);
    if (!st.isFile()) {
      return false;
    }
    if (platform !== "win32") {
      accessSync(candidate, constants.X_OK);
      accessSync(realTarget, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function filterTrustedPathDirs(
  rawPath: string | undefined,
  forbidden: ForbiddenRootContext,
  platform: string,
): readonly string[] {
  if (typeof rawPath !== "string" || rawPath.length === 0) {
    return [];
  }
  const trusted: string[] = [];
  const seen = new Set<string>();
  const dirs = rawPath.split(delimiter);
  for (let i = 0; i < dirs.length; i += 1) {
    const dir = dirs[i]!;
    if (!isNonEmptyAbsolutePath(dir)) {
      continue;
    }
    const realDir = resolveRealPathBySystem(dir, platform);
    if (realDir === null || isResolvedPathInForbiddenRoots(realDir, forbidden)) {
      continue;
    }
    if (!isExistingDirectory(realDir)) {
      continue;
    }
    if (!seen.has(realDir)) {
      seen.add(realDir);
      trusted.push(realDir);
    }
  }
  return trusted;
}

function findHostBinary(
  host: SupportedHost,
  trustedPathDirs: readonly string[],
  env: Readonly<Record<string, string | undefined>>,
  forbidden: ForbiddenRootContext,
  platform: string,
): string | null {
  const binName = hostBinaryName(host);
  for (let i = 0; i < trustedPathDirs.length; i += 1) {
    const candidate = join(trustedPathDirs[i]!, binName);
    if (isSafeExecutable(candidate, forbidden, platform)) {
      return candidate;
    }
  }
  if (platform === "darwin") {
    const bundleCandidate = macosAppBundleCandidate(host, env, forbidden, platform);
    if (bundleCandidate !== null && isSafeExecutable(bundleCandidate, forbidden, platform)) {
      return bundleCandidate;
    }
  }
  return null;
}

function readShebangLine(
  binPath: string,
):
  | { readonly hasShebang: false }
  | { readonly hasShebang: true; readonly line: string }
  | { readonly unreadable: true } {
  let fd: number | null = null;
  try {
    fd = openSync(binPath, "r");
    const buf = Buffer.allocUnsafe(SHEBANG_READ_MAX_BYTES);
    const bytesRead = readSync(fd, buf, 0, SHEBANG_READ_MAX_BYTES, 0);
    if (bytesRead < 2 || buf[0] !== 0x23 || buf[1] !== 0x21) {
      return { hasShebang: false };
    }
    let end = 2;
    while (end < bytesRead) {
      const b = buf[end]!;
      if (b === 0x0a || b === 0x0d || b === 0x00) {
        break;
      }
      end += 1;
    }
    return { hasShebang: true, line: buf.subarray(2, end).toString("utf8") };
  } catch {
    return { unreadable: true };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // ignore close errors
      }
    }
  }
}

function splitAsciiWhitespace(text: string): string[] {
  const tokens: string[] = [];
  let start = -1;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    const isWs = code === 0x20 || code === 0x09;
    if (isWs) {
      if (start !== -1) {
        tokens.push(text.slice(start, i));
        start = -1;
      }
    } else if (start === -1) {
      start = i;
    }
  }
  if (start !== -1) {
    tokens.push(text.slice(start));
  }
  return tokens;
}

function stripMatchingQuotes(token: string): string {
  if (token.length >= 2) {
    const first = token[0];
    const last = token[token.length - 1];
    if ((first === '"' && last === '"') || (first === "'" && last === "'")) {
      return token.slice(1, -1);
    }
  }
  return token;
}

function resolveEnvCommandTarget(args: readonly string[]): string | null {
  let idx = 0;
  let endOfOptions = false;
  while (idx < args.length) {
    const tok = args[idx]!;
    if (!endOfOptions && tok === "--") {
      endOfOptions = true;
      idx += 1;
      continue;
    }
    if (
      !endOfOptions &&
      (tok === "-i" ||
        tok === "--ignore-environment" ||
        tok === "-0" ||
        tok === "--null" ||
        tok === "-v" ||
        tok === "--debug")
    ) {
      idx += 1;
      continue;
    }
    if (
      !endOfOptions &&
      (tok === "-u" || tok === "--unset" || tok === "-C" || tok === "--chdir")
    ) {
      if (idx + 1 >= args.length) {
        return null;
      }
      idx += 2;
      continue;
    }
    if (!endOfOptions && (tok === "-S" || tok === "--split-string")) {
      if (idx + 1 >= args.length) {
        return null;
      }
      const splitTokens = splitAsciiWhitespace(stripMatchingQuotes(args[idx + 1]!));
      if (splitTokens.length === 0) {
        return null;
      }
      return resolveEnvCommandTarget([...splitTokens, ...args.slice(idx + 2)]);
    }
    if (!endOfOptions && tok.startsWith("-")) {
      return null;
    }
    if (tok.includes("=")) {
      if (tok.startsWith("PATH=")) {
        return null;
      }
      idx += 1;
      continue;
    }
    return tok.length > 0 ? tok : null;
  }
  return null;
}

function isRunnableFile(candidate: string, platform: string): boolean {
  try {
    const st = statSync(candidate);
    if (!st.isFile()) {
      return false;
    }
    if (platform !== "win32") {
      accessSync(candidate, constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function resolveExecutableInTrustedPath(
  name: string,
  trustedPathDirs: readonly string[],
  platform: string,
): string | null {
  if (name.length === 0 || name === "." || name === "..") {
    return null;
  }
  for (let i = 0; i < trustedPathDirs.length; i += 1) {
    const candidate = join(trustedPathDirs[i]!, name);
    if (isRunnableFile(candidate, platform)) {
      return candidate;
    }
  }
  return null;
}

function isLauncherInterpreterTrusted(
  binPath: string,
  trustedPathDirs: readonly string[],
  forbidden: ForbiddenRootContext,
  platform: string,
  depth = 0,
): boolean {
  if (depth > MAX_SHEBANG_CHAIN_DEPTH) {
    return false;
  }
  const shebang = readShebangLine(binPath);
  if ("unreadable" in shebang) {
    return false;
  }
  if (!shebang.hasShebang) {
    return true;
  }
  const tokens = splitAsciiWhitespace(shebang.line);
  if (tokens.length === 0) {
    return false;
  }
  const interp = tokens[0]!;
  if (!isSafeExecutable(interp, forbidden, platform)) {
    return false;
  }
  const realInterp = resolveRealPathBySystem(interp, platform);
  if (realInterp === null) {
    return false;
  }
  if (basename(interp) === "env" || basename(realInterp) === "env") {
    const target = resolveEnvCommandTarget(tokens.slice(1));
    if (target === null) {
      return false;
    }
    if (target.includes("/") || (platform === "win32" && target.includes("\\"))) {
      if (!isSafeExecutable(target, forbidden, platform)) {
        return false;
      }
      return isLauncherInterpreterTrusted(
        target,
        trustedPathDirs,
        forbidden,
        platform,
        depth + 1,
      );
    }
    const resolved = resolveExecutableInTrustedPath(target, trustedPathDirs, platform);
    if (resolved === null || !isSafeExecutable(resolved, forbidden, platform)) {
      return false;
    }
    return isLauncherInterpreterTrusted(
      resolved,
      trustedPathDirs,
      forbidden,
      platform,
      depth + 1,
    );
  }
  return isLauncherInterpreterTrusted(
    interp,
    trustedPathDirs,
    forbidden,
    platform,
    depth + 1,
  );
}

function isAsciiDigit(code: number): boolean {
  return code >= 0x30 && code <= 0x39;
}

function isAsciiAlpha(code: number): boolean {
  return (code >= 0x41 && code <= 0x5a) || (code >= 0x61 && code <= 0x7a);
}

function isAsciiAlnum(code: number): boolean {
  return isAsciiDigit(code) || isAsciiAlpha(code);
}

function isVersionStartBoundary(text: string, idx: number): boolean {
  if (idx === 0) {
    return true;
  }
  const prev = text.charCodeAt(idx - 1);
  return !isAsciiAlnum(prev) && prev !== 0x2e && prev !== 0x2d;
}

function readDigitsEnd(text: string, start: number): number {
  let idx = start;
  while (idx < text.length && isAsciiDigit(text.charCodeAt(idx))) {
    idx += 1;
  }
  return idx;
}

export function extractFirstVersion(text: string): string | null {
  const len = text.length;
  for (let i = 0; i < len; i += 1) {
    if (!isVersionStartBoundary(text, i)) {
      continue;
    }
    const ch = text[i]!;
    let numStart = -1;
    if ((ch === "v" || ch === "V") && i + 1 < len && isAsciiDigit(text.charCodeAt(i + 1))) {
      numStart = i + 1;
    } else if (isAsciiDigit(text.charCodeAt(i))) {
      numStart = i;
    } else {
      continue;
    }

    const majorEnd = readDigitsEnd(text, numStart);
    if (majorEnd === numStart || majorEnd >= len || text.charCodeAt(majorEnd) !== 0x2e) {
      continue;
    }
    const minorStart = majorEnd + 1;
    const minorEnd = readDigitsEnd(text, minorStart);
    if (minorEnd === minorStart || minorEnd >= len || text.charCodeAt(minorEnd) !== 0x2e) {
      continue;
    }
    const patchStart = minorEnd + 1;
    const patchEnd = readDigitsEnd(text, patchStart);
    if (patchEnd === patchStart) {
      continue;
    }

    let end = patchEnd;
    if (end < len) {
      const next = text.charCodeAt(end);
      if (next === 0x2d && end + 1 < len && isAsciiAlnum(text.charCodeAt(end + 1))) {
        let p = end + 1;
        while (p < len) {
          const c = text.charCodeAt(p);
          if (!isAsciiAlnum(c) && c !== 0x2e && c !== 0x2d) {
            break;
          }
          p += 1;
        }
        while (p > end + 1 && (text.charCodeAt(p - 1) === 0x2e || text.charCodeAt(p - 1) === 0x2d)) {
          p -= 1;
        }
        if (p < len) {
          const after = text.charCodeAt(p);
          if (isAsciiAlnum(after) || after === 0x2e || after === 0x2d) {
            continue;
          }
        }
        end = p;
      } else if (isAsciiAlnum(next) || next === 0x2e) {
        continue;
      }
    }

    return text.slice(numStart, end);
  }
  return null;
}

function probeHostVersion(
  binPath: string,
  env: Readonly<Record<string, string | undefined>>,
  trustedPathDirs: readonly string[],
): string | null {
  const childEnv: NodeJS.ProcessEnv = {};
  const keys = Object.keys(env);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const val = env[key];
    if (typeof val === "string") {
      childEnv[key] = val;
    }
  }
  childEnv.PATH = trustedPathDirs.join(delimiter);
  const res = spawnSync(binPath, ["--version"], {
    env: childEnv,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: false,
    timeout: VERSION_PROBE_TIMEOUT_MS,
    windowsHide: true,
  });
  if (res.error !== undefined || res.status !== 0) {
    return null;
  }
  const out = typeof res.stdout === "string" ? res.stdout : "";
  const fromStdout = extractFirstVersion(out);
  if (fromStdout !== null) {
    return fromStdout;
  }
  const err = typeof res.stderr === "string" ? res.stderr : "";
  return extractFirstVersion(err);
}

function collectExistingPrincipals(
  lsHome: string,
  realWorkspace: string,
  ns: string,
): readonly PrincipalRecord[] {
  const records: PrincipalRecord[] = [];

  const mcpPath = mcpConfigPathFor(lsHome);
  const mcpRead = readRegularUtf8FileIfExists(mcpPath);
  if (mcpRead.ok && mcpRead.content !== null) {
    try {
      const parsed: unknown = JSON.parse(mcpRead.content);
      if (isPlainObject(parsed) && parsed.schemaVersion === 1 && Array.isArray(parsed.workspaces)) {
        for (let i = 0; i < parsed.workspaces.length; i += 1) {
          const item = parsed.workspaces[i];
          if (
            !isPlainObject(item) ||
            typeof item.path !== "string" ||
            typeof item.authenticatedPrincipal !== "string"
          ) {
            continue;
          }
          const canonicalEntry = canonicalizeExistingOrParent(item.path) ?? resolve(item.path);
          const principal = item.authenticatedPrincipal.trim();
          if (canonicalEntry === realWorkspace && principal.length > 0) {
            records.push({ source: "mcp", path: mcpPath, principal });
          }
        }
      }
    } catch {
      // Malformed mcp.json is surfaced by planMcpConfigUpdate during MCP preview.
    }
  }

  for (const host of SUPPORTED_HOSTS) {
    const cfgPath = hookConfigPathFor(lsHome, host, ns);
    const cfgRead = readRegularUtf8FileIfExists(cfgPath);
    if (!cfgRead.ok || cfgRead.content === null) {
      continue;
    }
    try {
      const parsed: unknown = JSON.parse(cfgRead.content);
      if (!isPlainObject(parsed) || !isNonEmptyAbsolutePath(parsed.workspace)) {
        continue;
      }
      const canonicalWs = canonicalizeExistingOrParent(parsed.workspace) ?? resolve(parsed.workspace);
      if (canonicalWs !== realWorkspace) {
        continue;
      }
      if (typeof parsed.authenticatedPrincipal === "string") {
        const principal = parsed.authenticatedPrincipal.trim();
        if (principal.length > 0) {
          records.push({ source: host, path: cfgPath, principal });
        }
      }
    } catch {
      // Malformed hook config is surfaced by that host's preview.
    }
  }

  return records;
}

function resolveSetupPrincipal(input: {
  readonly flagPrincipal?: string;
  readonly lsHome: string;
  readonly realWorkspace: string;
  readonly ns: string;
}):
  | { readonly ok: true; readonly principal: string; readonly principalSource: SetupPrincipalSource }
  | {
      readonly ok: false;
      readonly error: "principal_invalid" | "principal_conflict";
      readonly principals?: readonly string[];
      readonly conflicts?: readonly PrincipalRecord[];
    } {
  if (input.flagPrincipal !== undefined) {
    if (!isValidPrincipal(input.flagPrincipal)) {
      return { ok: false, error: "principal_invalid" };
    }
    return { ok: true, principal: input.flagPrincipal, principalSource: "flag" };
  }

  const records = collectExistingPrincipals(input.lsHome, input.realWorkspace, input.ns);
  const distinct: string[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < records.length; i += 1) {
    const p = records[i]!.principal;
    if (!seen.has(p)) {
      seen.add(p);
      distinct.push(p);
    }
  }
  if (distinct.length === 0) {
    return { ok: true, principal: "owner", principalSource: "default" };
  }
  if (distinct.length === 1) {
    return { ok: true, principal: distinct[0]!, principalSource: "existing" };
  }
  return {
    ok: false,
    error: "principal_conflict",
    principals: distinct,
    conflicts: records,
  };
}

function resolveTargetBinaryPath(
  lsHome: string,
  platform: string,
  explicitBin?: string,
): string {
  if (explicitBin !== undefined) {
    return explicitBin;
  }
  if (platform === "win32") {
    if (isStandaloneBinary()) {
      return join(lsHome, "bin", "learning-scientist.exe");
    }
    const winJsPath = join(lsHome, "bin", "cli.mjs");
    try {
      if (statSync(winJsPath).isFile()) {
        return winJsPath;
      }
    } catch {
      // fall through to default executable path
    }
    return join(lsHome, "bin", "learning-scientist.exe");
  }
  return defaultBinaryPathFor(lsHome);
}

function isTargetBinaryRunnable(binPath: string, platform: string): boolean {
  if (!isNonEmptyAbsolutePath(binPath)) {
    return false;
  }
  try {
    const st = statSync(binPath);
    if (!st.isFile()) {
      return false;
    }
  } catch {
    return false;
  }
  if (platform !== "win32") {
    try {
      accessSync(binPath, constants.X_OK);
    } catch {
      return false;
    }
  }
  return true;
}

function isExistingDirectory(dirPath: string): boolean {
  try {
    return statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function quotePosixArg(value: string): string {
  const quoted = shellQuotePath(value);
  if (quoted !== null) {
    return quoted;
  }
  return `'${value.split("'").join("'\\''")}'`;
}

function isWin32UnquotedSafeChar(code: number): boolean {
  if (code >= 0x41 && code <= 0x5a) return true;
  if (code >= 0x61 && code <= 0x7a) return true;
  if (code >= 0x30 && code <= 0x39) return true;
  return (
    code === 0x2f ||
    code === 0x5c ||
    code === 0x3a ||
    code === 0x2e ||
    code === 0x5f ||
    code === 0x2d
  );
}

function isWin32DoubleQuotedSafeChar(code: number): boolean {
  if (isWin32UnquotedSafeChar(code)) {
    return true;
  }
  return (
    code === 0x20 ||
    code === 0x2c ||
    code === 0x2b ||
    code === 0x3d ||
    code === 0x40 ||
    code === 0x23 ||
    code === 0x7e ||
    code === 0x5b ||
    code === 0x5d ||
    code === 0x7b ||
    code === 0x7d
  );
}

function quoteWin32Arg(value: string): string | null {
  if (value.length === 0 || hasControlChar(value)) {
    return null;
  }
  let allUnquoted = true;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (!isWin32DoubleQuotedSafeChar(code)) {
      return null;
    }
    if (!isWin32UnquotedSafeChar(code)) {
      allUnquoted = false;
    }
  }
  return allUnquoted ? value : `"${value}"`;
}

function formatCliArgForPlatform(
  value: string,
  placeholder: string,
  platform: string,
  unsafePlaceholders: string[],
): string {
  if (platform === "win32") {
    const winQuoted = quoteWin32Arg(value);
    if (winQuoted === null) {
      if (!unsafePlaceholders.includes(placeholder)) {
        unsafePlaceholders.push(placeholder);
      }
      return placeholder;
    }
    return winQuoted;
  }
  return quotePosixArg(value);
}

function buildNextSteps(opts: {
  readonly applied: boolean;
  readonly workspace: string;
  readonly principal: string;
  readonly principalSource: SetupPrincipalSource;
  readonly explicitHosts: boolean;
  readonly hosts: readonly SupportedHost[];
  readonly bin?: string;
  readonly hasCodex: boolean;
  readonly binaryMissing: boolean;
  readonly platform: string;
}): string[] {
  const unsafePlaceholders: string[] = [];
  const qWs = formatCliArgForPlatform(
    opts.workspace,
    "<workspace>",
    opts.platform,
    unsafePlaceholders,
  );
  const qPrincipal = formatCliArgForPlatform(
    opts.principal,
    "<principal>",
    opts.platform,
    unsafePlaceholders,
  );
  const steps: string[] = [];

  if (!opts.applied) {
    if (opts.binaryMissing) {
      if (opts.bin !== undefined) {
        steps.push(
          "Fix --bin to point to an executable learning-scientist binary, or omit --bin to use the default binary.",
        );
      } else {
        steps.push("learning-scientist self-install");
      }
    }
    const parts = ["learning-scientist", "setup", "--workspace", qWs];
    if (opts.principalSource === "flag") {
      parts.push("--principal", qPrincipal);
    }
    if (opts.explicitHosts) {
      parts.push("--host", opts.hosts.join(","));
    }
    if (opts.bin !== undefined) {
      const qBin = formatCliArgForPlatform(opts.bin, "<bin>", opts.platform, unsafePlaceholders);
      parts.push("--bin", qBin);
    }
    parts.push("--apply");
    steps.push(parts.join(" "));
  }

  steps.push(
    `learning-scientist remember --workspace ${qWs} --principal ${qPrincipal} --key project.rule --summary "Describe your verified project rule." --tags rule --apply`,
  );
  steps.push("learning-scientist doctor");
  if (opts.hasCodex) {
    steps.push("Confirm hook trust inside Codex before Codex executes hooks.");
  }
  if (unsafePlaceholders.length > 0) {
    steps.push(
      `Windows note: replace ${unsafePlaceholders.join(", ")} with the exact value(s) from the JSON output above because Windows shells cannot safely quote them.`,
    );
  }
  return steps;
}

function toStringArray(value: unknown): readonly string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item === "string") {
      out.push(item);
    }
  }
  return out;
}

function buildMcpStep(parsed: Record<string, unknown>, ok: boolean, error?: string): SetupStepResult {
  return {
    host: "mcp",
    ok,
    ...(typeof parsed.mcpConfigPath === "string" ? { mcpConfigPath: parsed.mcpConfigPath } : {}),
    ...(typeof parsed.mcpConfigChange === "string"
      ? { mcpConfigChange: parsed.mcpConfigChange }
      : {}),
    notes: toStringArray(parsed.notes),
    ...(error !== undefined ? { error } : {}),
  };
}

function buildHostStep(
  host: SupportedHost,
  parsed: Record<string, unknown>,
  ok: boolean,
  error?: string,
): SetupStepResult {
  return {
    host,
    ok,
    ...(typeof parsed.hostConfigPath === "string" ? { hostConfigPath: parsed.hostConfigPath } : {}),
    ...(typeof parsed.hostConfigChange === "string"
      ? { hostConfigChange: parsed.hostConfigChange }
      : {}),
    notes: toStringArray(parsed.notes),
    ...(error !== undefined ? { error } : {}),
  };
}

export function runSetupCommand(input: SetupCommandInput): CliCommandOutput {
  const effectivePlatform = input.platform !== undefined ? input.platform : process.platform;
  const effectiveForbidden =
    input.forbiddenRoots !== undefined
      ? input.forbiddenRoots
      : defaultForbiddenRoots(input.env);

  const realWorkspace = resolveValidWorkspace(input.workspace);
  if (realWorkspace === null) {
    return {
      exitCode: 2,
      stdout: jsonStdout({ action: "setup", error: "workspace_invalid", applied: false }),
      stderr: "learning-scientist setup: workspace_invalid\n",
    };
  }

  const userHome = resolveUserHome(input.env);
  const lsHome = resolveLearningHome(input.env, userHome);
  if (
    !isNonEmptyAbsolutePath(lsHome) ||
    trustedStorageRoot({ root: lsHome, forbiddenRoots: effectiveForbidden }, realWorkspace) === null
  ) {
    return {
      exitCode: 2,
      stdout: jsonStdout({
        action: "setup",
        error: "storage_root_invalid",
        applied: false,
        workspace: realWorkspace,
      }),
      stderr: "learning-scientist setup: storage_root_invalid\n",
    };
  }

  const ns = workspaceNamespaceFor(realWorkspace);
  const principalRes = resolveSetupPrincipal({
    ...(input.principal !== undefined ? { flagPrincipal: input.principal } : {}),
    lsHome,
    realWorkspace,
    ns,
  });
  if (!principalRes.ok) {
    const conflictDetail =
      principalRes.principals !== undefined ? ` (${principalRes.principals.join(", ")})` : "";
    return {
      exitCode: 2,
      stdout: jsonStdout({
        action: "setup",
        error: principalRes.error,
        applied: false,
        workspace: realWorkspace,
        ...(principalRes.principals !== undefined ? { principals: principalRes.principals } : {}),
        ...(principalRes.conflicts !== undefined ? { conflicts: principalRes.conflicts } : {}),
        detected: [],
        skipped: [],
        steps: [],
        clientConfigs: null,
        nextSteps: [],
      }),
      stderr: `learning-scientist setup: ${principalRes.error}${conflictDetail}\n`,
    };
  }

  const { principal, principalSource } = principalRes;
  const rawForbiddenRoots: string[] = [realWorkspace, input.workspace, ...effectiveForbidden];
  if (input.forbiddenRoots === undefined && isNonEmptyAbsolutePath(input.env.TMPDIR)) {
    rawForbiddenRoots.push(input.env.TMPDIR);
  }
  const forbiddenContext = buildForbiddenRootContext(rawForbiddenRoots, effectivePlatform);
  const trustedPathDirs = filterTrustedPathDirs(
    input.env.PATH,
    forbiddenContext,
    effectivePlatform,
  );

  const detected: SetupDetectedHost[] = [];
  const skipped: SetupSkippedHost[] = [];
  const candidates: Array<{ readonly host: SupportedHost; readonly version: string }> = [];

  for (const host of input.hosts) {
    if (effectivePlatform === "win32") {
      skipped.push({ host, reason: "hooks_unsupported_on_windows" });
      continue;
    }
    const binPath = findHostBinary(
      host,
      trustedPathDirs,
      input.env,
      forbiddenContext,
      effectivePlatform,
    );
    if (binPath === null) {
      skipped.push({ host, reason: "not_found" });
      continue;
    }
    if (
      !isLauncherInterpreterTrusted(
        binPath,
        trustedPathDirs,
        forbiddenContext,
        effectivePlatform,
      )
    ) {
      skipped.push({ host, reason: "interpreter_untrusted" });
      continue;
    }
    const version = probeHostVersion(binPath, input.env, trustedPathDirs);
    if (version === null) {
      skipped.push({ host, reason: "version_unreadable" });
      continue;
    }
    detected.push({ host, version, path: binPath });
    candidates.push({ host, version });
  }

  // Preview MCP first; if MCP preview fails, fail overall with zero writes.
  const mcpPreviewRes = runInstallMcpCommand({
    workspace: realWorkspace,
    principal,
    ...(input.bin !== undefined ? { bin: input.bin } : {}),
    apply: false,
    env: input.env,
    forbiddenRoots: effectiveForbidden,
    ...(input.now !== undefined ? { now: input.now } : {}),
    platform: effectivePlatform,
  });
  const mcpPreviewJson = parseCliJson(mcpPreviewRes);
  if (mcpPreviewRes.exitCode !== 0 || mcpPreviewJson === null) {
    const mcpErr = extractCliError(mcpPreviewRes);
    return {
      exitCode: mcpPreviewRes.exitCode !== 0 ? mcpPreviewRes.exitCode : 2,
      stdout: jsonStdout({
        action: "setup",
        error: mcpErr,
        applied: false,
        workspace: realWorkspace,
        principal,
        principalSource,
        detected,
        skipped,
        steps: [{ host: "mcp", ok: false, error: mcpErr, notes: [] }],
        clientConfigs: null,
        nextSteps: [],
      }),
      stderr:
        mcpPreviewRes.stderr.length > 0
          ? mcpPreviewRes.stderr
          : `learning-scientist setup: ${mcpErr}\n`,
    };
  }

  const clientConfigs = isPlainObject(mcpPreviewJson.clientConfigs)
    ? mcpPreviewJson.clientConfigs
    : null;
  const mcpPreviewStep = buildMcpStep(mcpPreviewJson, true);

  // Preview each detected host; host preview failure skips only that host.
  const plannedHosts: PlannedHostStep[] = [];
  for (let i = 0; i < candidates.length; i += 1) {
    const item = candidates[i]!;
    const hostPreviewRes = runInstallCommand({
      host: item.host,
      workspace: realWorkspace,
      principal,
      hostVersion: item.version,
      ...(input.bin !== undefined ? { bin: input.bin } : {}),
      apply: false,
      env: input.env,
      forbiddenRoots: effectiveForbidden,
      ...(input.now !== undefined ? { now: input.now } : {}),
      platform: effectivePlatform,
    });
    const hostPreviewJson = parseCliJson(hostPreviewRes);
    if (hostPreviewRes.exitCode !== 0 || hostPreviewJson === null) {
      skipped.push({ host: item.host, reason: extractCliError(hostPreviewRes) });
      continue;
    }
    if (item.host === "codex") {
      const codexHome = resolveCodexHome(input.env, userHome);
      if (!isExistingDirectory(codexHome)) {
        skipped.push({ host: "codex", reason: "codex_home_missing" });
        continue;
      }
    }
    if (item.host === "agy") {
      const hookCfg = isPlainObject(hostPreviewJson.hookConfig)
        ? hostPreviewJson.hookConfig
        : null;
      const agyDataDir = hookCfg !== null ? hookCfg.agyDataDir : undefined;
      if (typeof agyDataDir !== "string" || checkExistingAgyDataDir(agyDataDir) !== "ok") {
        skipped.push({ host: "agy", reason: "agy_data_dir_missing" });
        continue;
      }
    }
    plannedHosts.push({
      host: item.host,
      version: item.version,
      preview: hostPreviewJson,
    });
  }

  const targetBinPath = resolveTargetBinaryPath(lsHome, effectivePlatform, input.bin);
  const binaryMissing = !isTargetBinaryRunnable(targetBinPath, effectivePlatform);
  const namedHostSkipped = input.explicitHosts && skipped.length > 0;
  const nextSteps = buildNextSteps({
    applied: input.apply && !(namedHostSkipped && plannedHosts.length === 0) && !binaryMissing,
    workspace: realWorkspace,
    principal,
    principalSource,
    explicitHosts: input.explicitHosts,
    hosts: input.hosts,
    ...(input.bin !== undefined ? { bin: input.bin } : {}),
    hasCodex: plannedHosts.some((h) => h.host === "codex"),
    binaryMissing,
    platform: effectivePlatform,
  });

  if (input.apply && binaryMissing) {
    const previewSteps: SetupStepResult[] = [
      mcpPreviewStep,
      ...plannedHosts.map((h) => buildHostStep(h.host, h.preview, true)),
    ];
    return {
      exitCode: 2,
      stdout: jsonStdout({
        action: "setup",
        error: "binary_missing",
        applied: false,
        workspace: realWorkspace,
        principal,
        principalSource,
        detected,
        skipped,
        steps: previewSteps,
        clientConfigs,
        nextSteps,
      }),
      stderr:
        input.bin !== undefined
          ? "learning-scientist setup: binary_missing (fix --bin to point to an executable binary, or omit --bin)\n"
          : "learning-scientist setup: binary_missing (run `learning-scientist self-install` first, or pass an executable `--bin`)\n",
    };
  }

  if (!input.apply || (namedHostSkipped && plannedHosts.length === 0)) {
    const previewSteps: SetupStepResult[] = [
      mcpPreviewStep,
      ...plannedHosts.map((h) => buildHostStep(h.host, h.preview, true)),
    ];
    return {
      exitCode: namedHostSkipped ? 2 : 0,
      stdout: jsonStdout({
        action: "setup",
        applied: false,
        workspace: realWorkspace,
        principal,
        principalSource,
        detected,
        skipped,
        steps: previewSteps,
        clientConfigs,
        nextSteps,
      }),
      stderr: namedHostSkipped
        ? `learning-scientist setup: skipped named host(s): ${skipped.map((s) => `${s.host} (${s.reason})`).join(", ")}\n`
        : "",
    };
  }

  // Apply: MCP first, then each planned host sequentially; stop on first failure.
  const appliedSteps: SetupStepResult[] = [];
  const completed: string[] = [];
  const incomplete: string[] = ["mcp", ...plannedHosts.map((h) => h.host)];

  const mcpApplyRes = runInstallMcpCommand({
    workspace: realWorkspace,
    principal,
    ...(input.bin !== undefined ? { bin: input.bin } : {}),
    apply: true,
    env: input.env,
    forbiddenRoots: effectiveForbidden,
    ...(input.now !== undefined ? { now: input.now } : {}),
    platform: effectivePlatform,
  });
  const mcpApplyJson = parseCliJson(mcpApplyRes);
  if (mcpApplyRes.exitCode !== 0 || mcpApplyJson === null) {
    const mcpErr = extractCliError(mcpApplyRes);
    appliedSteps.push({ host: "mcp", ok: false, error: mcpErr, notes: [] });
    for (let i = 0; i < plannedHosts.length; i += 1) {
      const rem = plannedHosts[i]!;
      appliedSteps.push({
        ...buildHostStep(rem.host, rem.preview, false),
        pending: true,
      });
    }
    return {
      exitCode: mcpApplyRes.exitCode !== 0 ? mcpApplyRes.exitCode : 2,
      stdout: jsonStdout({
        action: "setup",
        error: mcpErr,
        applied: false,
        workspace: realWorkspace,
        principal,
        principalSource,
        detected,
        skipped,
        steps: appliedSteps,
        completed,
        incomplete,
        clientConfigs,
        nextSteps,
      }),
      stderr:
        mcpApplyRes.stderr.length > 0
          ? mcpApplyRes.stderr
          : `learning-scientist setup: ${mcpErr}\n`,
    };
  }

  appliedSteps.push(buildMcpStep(mcpApplyJson, true));
  completed.push("mcp");
  incomplete.shift();

  let applyError: string | null = null;
  let applyStderr = "";
  for (let i = 0; i < plannedHosts.length; i += 1) {
    const item = plannedHosts[i]!;
    const hostApplyRes = runInstallCommand({
      host: item.host,
      workspace: realWorkspace,
      principal,
      hostVersion: item.version,
      ...(input.bin !== undefined ? { bin: input.bin } : {}),
      apply: true,
      env: input.env,
      forbiddenRoots: effectiveForbidden,
      ...(input.now !== undefined ? { now: input.now } : {}),
      platform: effectivePlatform,
    });
    const hostApplyJson = parseCliJson(hostApplyRes);
    if (hostApplyRes.exitCode !== 0 || hostApplyJson === null) {
      applyError = extractCliError(hostApplyRes);
      applyStderr =
        hostApplyRes.stderr.length > 0
          ? hostApplyRes.stderr
          : `learning-scientist setup: ${item.host} failed (${applyError})\n`;
      appliedSteps.push({
        ...buildHostStep(item.host, item.preview, false, applyError),
      });
      for (let j = i + 1; j < plannedHosts.length; j += 1) {
        const rem = plannedHosts[j]!;
        appliedSteps.push({
          ...buildHostStep(rem.host, rem.preview, false),
          pending: true,
        });
      }
      break;
    }
    appliedSteps.push(buildHostStep(item.host, hostApplyJson, true));
    completed.push(item.host);
    incomplete.shift();
  }

  if (applyError !== null) {
    return {
      exitCode: 2,
      stdout: jsonStdout({
        action: "setup",
        error: applyError,
        applied: true,
        workspace: realWorkspace,
        principal,
        principalSource,
        detected,
        skipped,
        steps: appliedSteps,
        completed,
        incomplete,
        clientConfigs,
        nextSteps,
      }),
      stderr: applyStderr,
    };
  }

  return {
    exitCode: namedHostSkipped ? 2 : 0,
    stdout: jsonStdout({
      action: "setup",
      applied: true,
      workspace: realWorkspace,
      principal,
      principalSource,
      detected,
      skipped,
      steps: appliedSteps,
      clientConfigs,
      nextSteps,
    }),
    stderr: namedHostSkipped
      ? `learning-scientist setup: skipped named host(s): ${skipped.map((s) => `${s.host} (${s.reason})`).join(", ")}\n`
      : "",
  };
}
