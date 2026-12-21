// r11 O1 CLI path resolution, shell quoting, and command builders (Spec §2 P-1..P-6).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { homedir } from "node:os";
import { join } from "node:path";
import { hasControlChar, isNonEmptyAbsolutePath } from "../host/codex/trusted-paths.ts";
import {
  defaultLearningStorageRoot,
  STORAGE_HOME_ENV,
  workspaceProjectNamespace,
} from "../session/storage-locator.ts";

export type SupportedHost = "claude-code" | "codex" | "agy" | "opencode";

export const SUPPORTED_HOSTS: readonly SupportedHost[] = Object.freeze([
  "claude-code",
  "codex",
  "agy",
  "opencode",
]);

export function isSupportedHost(value: unknown): value is SupportedHost {
  return (
    value === "claude-code" ||
    value === "codex" ||
    value === "agy" ||
    value === "opencode"
  );
}

// P-1: User home directory from env.HOME (or env.USERPROFILE on Windows) when absolute, else os.homedir().
export function resolveUserHome(
  env: Readonly<Record<string, string | undefined>>,
): string {
  if (process.platform === "win32") {
    const winProfile = env.USERPROFILE;
    if (isNonEmptyAbsolutePath(winProfile)) {
      return winProfile;
    }
  }
  const envHome = env.HOME;
  if (isNonEmptyAbsolutePath(envHome)) {
    return envHome;
  }
  return homedir();
}

// P-2: Storage root from signed-off defaultLearningStorageRoot.
export function resolveLearningHome(
  env: Readonly<Record<string, string | undefined>>,
  userHome: string,
): string {
  return defaultLearningStorageRoot(env, userHome);
}

export function hasLearningHomeOverride(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const override = env[STORAGE_HOME_ENV];
  return typeof override === "string" && override.trim().length > 0;
}

// P-3: Derived paths from LS_HOME and workspace namespace.
export function workspaceNamespaceFor(realWorkspace: string): string {
  return workspaceProjectNamespace(realWorkspace);
}

export function hookConfigPathFor(
  lsHome: string,
  host: SupportedHost,
  ns: string,
): string {
  return join(lsHome, "config", `${host}-${ns}.json`);
}

export function auditLogPathFor(
  lsHome: string,
  host: SupportedHost,
  ns: string,
): string {
  return join(lsHome, "logs", `${host}-${ns}.jsonl`);
}

export function agyStateDirFor(lsHome: string, ns: string): string {
  return join(lsHome, "state", `agy-${ns}`);
}

export function mcpConfigPathFor(lsHome: string): string {
  return join(lsHome, "config", "mcp.json");
}

export function defaultBinaryPathFor(lsHome: string): string {
  const name = process.platform === "win32" ? "learning-scientist.exe" : "learning-scientist";
  return join(lsHome, "bin", name);
}

// P-4: Host config locations.
export function resolveCodexHome(
  env: Readonly<Record<string, string | undefined>>,
  userHome: string,
): string {
  if (isNonEmptyAbsolutePath(env.CODEX_HOME)) {
    return env.CODEX_HOME;
  }
  return join(userHome, ".codex");
}

export function resolveHostConfigPath(
  host: SupportedHost,
  env: Readonly<Record<string, string | undefined>>,
  userHome: string,
  realWorkspace: string | null,
): string | null {
  if (host === "claude-code") {
    const dir = isNonEmptyAbsolutePath(env.CLAUDE_CONFIG_DIR)
      ? env.CLAUDE_CONFIG_DIR
      : join(userHome, ".claude");
    return join(dir, "settings.json");
  }
  if (host === "codex") {
    return join(resolveCodexHome(env, userHome), "config.toml");
  }
  if (realWorkspace === null) {
    return null;
  }
  if (host === "opencode") {
    return join(realWorkspace, ".opencode", "plugins", "learning-scientist.js");
  }
  return join(realWorkspace, ".agents", "hooks.json");
}

export function defaultAgyDataDirFor(userHome: string, hostVersion: string): string {
  const folder = hostVersion.startsWith("1.") ? "antigravity-cli" : "antigravity";
  return join(userHome, ".gemini", folder);
}

// P-5: Shell quoting for paths.
function isSafeUnquotedChar(code: number): boolean {
  if (code >= 0x41 && code <= 0x5a) return true; // A-Z
  if (code >= 0x61 && code <= 0x7a) return true; // a-z
  if (code >= 0x30 && code <= 0x39) return true; // 0-9
  return code === 0x2f || code === 0x2e || code === 0x5f || code === 0x2d; // slash, dot, underscore, hyphen
}

export function shellQuotePath(rawPath: string): string | null {
  if (rawPath.length === 0 || hasControlChar(rawPath)) {
    return null;
  }
  let allSafe = true;
  for (let i = 0; i < rawPath.length; i += 1) {
    const code = rawPath.charCodeAt(i);
    if (code === 0x27) {
      return null; // single quote is unquotable per P-5
    }
    if (!isSafeUnquotedChar(code)) {
      allSafe = false;
    }
  }
  return allSafe ? rawPath : `'${rawPath}'`;
}

// P-6: Hook command strings and ownership marker.
export function buildHookMarker(host: SupportedHost, quotedHookConfigPath: string): string {
  return ` hook ${host} --config ${quotedHookConfigPath}`;
}

export function buildHookCommands(input: {
  readonly host: SupportedHost;
  readonly binPath: string;
  readonly hookConfigPath: string;
  readonly lsHome: string;
  readonly includeLsHomePrefix: boolean;
}): { readonly ok: true; readonly commands: readonly string[]; readonly marker: string } | { readonly ok: false } {
  const qBin = shellQuotePath(input.binPath);
  const qCfg = shellQuotePath(input.hookConfigPath);
  if (qBin === null || qCfg === null) {
    return { ok: false };
  }
  let prefix = "";
  if (input.includeLsHomePrefix) {
    const qLs = shellQuotePath(input.lsHome);
    if (qLs === null) {
      return { ok: false };
    }
    prefix = `${STORAGE_HOME_ENV}=${qLs} `;
  }
  const marker = buildHookMarker(input.host, qCfg);
  const base = `${prefix}${qBin}${marker}`;
  if (input.host === "agy") {
    return {
      ok: true,
      commands: [`${base} --event PreInvocation`, `${base} --event Stop`],
      marker,
    };
  }
  return { ok: true, commands: [base], marker };
}

// D-2 helper: Extract the executable path from a registered command string, skipping LEARNING_SCIENTIST_HOME= prefix.
function readShellToken(text: string, startIndex: number): { readonly token: string; readonly nextIndex: number } | null {
  let i = startIndex;
  while (i < text.length && (text[i] === " " || text[i] === "\t")) {
    i += 1;
  }
  if (i >= text.length) {
    return null;
  }
  let out = "";
  while (i < text.length) {
    const ch = text[i]!;
    if (ch === " " || ch === "\t") {
      break;
    }
    if (ch === "'") {
      i += 1;
      const closeIdx = text.indexOf("'", i);
      if (closeIdx === -1) {
        return null;
      }
      out += text.slice(i, closeIdx);
      i = closeIdx + 1;
      continue;
    }
    if (ch === '"') {
      i += 1;
      let closed = false;
      while (i < text.length) {
        const c = text[i]!;
        if (c === "\\" && i + 1 < text.length) {
          out += text[i + 1]!;
          i += 2;
          continue;
        }
        if (c === '"') {
          i += 1;
          closed = true;
          break;
        }
        out += c;
        i += 1;
      }
      if (!closed) {
        return null;
      }
      continue;
    }
    out += ch;
    i += 1;
  }
  return { token: out, nextIndex: i };
}

export function extractBinaryFromCommand(command: string): string | null {
  const first = readShellToken(command, 0);
  if (first === null) {
    return null;
  }
  if (first.token.startsWith(`${STORAGE_HOME_ENV}=`)) {
    const second = readShellToken(command, first.nextIndex);
    return second !== null && second.token.length > 0 ? second.token : null;
  }
  return first.token.length > 0 ? first.token : null;
}
