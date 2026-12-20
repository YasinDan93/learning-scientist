// r11 0.5.0 self-install and update commands.
// Spec: docs/learning-scientist/product/r11-050-spec.md (§5, §10.5, §19, §20).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  chmodSync,
  closeSync,
  constants,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  renameSync,
  statSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import { isNonEmptyAbsolutePath } from "../host/codex/trusted-paths.ts";
import type { CliCommandOutput } from "./install.ts";
import { AGENT_ENV_MARKERS, type ConfirmFn } from "./memory.ts";
import { resolveLearningHome, resolveUserHome } from "./paths.ts";

export interface UpdateCommandInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly confirm?: ConfirmFn;
  readonly platform?: string;
}

export interface SelfInstallCommandInput {
  readonly currentVersion: string;
  readonly selfPath?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly confirm?: ConfirmFn;
  readonly platform?: string;
}

const UPDATE_CONFIRMED_ENV = "LEARNING_SCIENTIST_UPDATE_CONFIRMED";

// ---- Helpers ----------------------------------------------------------------------------------

function detectAgentMarkers(
  env: Readonly<Record<string, string | undefined>>,
): readonly string[] {
  const hits: string[] = [];
  for (let i = 0; i < AGENT_ENV_MARKERS.length; i += 1) {
    const key = AGENT_ENV_MARKERS[i]!;
    const val = env[key];
    if (typeof val === "string" && val.length > 0) {
      hits.push(key);
    }
  }
  return hits;
}

function checkWriteGate(
  env: Readonly<Record<string, string | undefined>>,
  confirm?: ConfirmFn,
): {
  readonly canWrite: boolean;
  readonly hasConfirm: boolean;
  readonly agentMarkers: readonly string[];
} {
  const agentMarkers = detectAgentMarkers(env);
  const hasConfirm = typeof confirm === "function";
  return {
    canWrite: hasConfirm && agentMarkers.length === 0,
    hasConfirm,
    agentMarkers,
  };
}

function promptConfirm(confirm: ConfirmFn, prompt: string): string | null {
  try {
    const raw = confirm(prompt);
    return typeof raw === "string" ? raw : null;
  } catch {
    return null;
  }
}

function isAffirmative(raw: string | null | undefined): boolean {
  if (typeof raw !== "string") {
    return false;
  }
  const lower = raw.trim().toLowerCase();
  return lower === "y" || lower === "yes";
}

function buildChildEnv(
  env: Readonly<Record<string, string | undefined>>,
): NodeJS.ProcessEnv {
  const out: NodeJS.ProcessEnv = {};
  const keys = Object.keys(env);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i]!;
    const val = env[key];
    if (typeof val === "string") {
      out[key] = val;
    }
  }
  return out;
}

function resolveExecutableInPath(
  cmdName: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: string,
): string | null {
  const rawPath =
    platform === "win32"
      ? (env.PATH ?? env.Path ?? "")
      : (env.PATH ?? "");
  if (rawPath.length === 0) {
    return null;
  }
  const sep = platform === "win32" ? ";" : delimiter;
  const dirs = rawPath.split(sep);
  const winExts =
    platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((e) => e.trim())
          .filter((e) => e.length > 0)
      : [""];

  for (let i = 0; i < dirs.length; i += 1) {
    const dir = dirs[i]!;
    if (dir.length === 0) {
      continue;
    }
    if (platform === "win32") {
      const candidates: string[] = [join(dir, cmdName)];
      for (let j = 0; j < winExts.length; j += 1) {
        candidates.push(join(dir, `${cmdName}${winExts[j]!}`));
      }
      for (let j = 0; j < candidates.length; j += 1) {
        const candidate = candidates[j]!;
        try {
          if (statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {
          // Continue searching.
        }
      }
    } else {
      const candidate = join(dir, cmdName);
      try {
        const st = statSync(candidate);
        if (st.isFile() && (st.mode & 0o111) !== 0) {
          return candidate;
        }
      } catch {
        // Continue searching.
      }
    }
  }
  return null;
}

interface SubprocessResult {
  readonly ok: boolean;
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
}

function runSubprocess(
  executablePath: string,
  args: readonly string[],
  options: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly platform: string;
    readonly timeoutMs?: number;
    readonly allowWinBatch?: boolean;
  },
): SubprocessResult {
  const lower = executablePath.toLowerCase();
  const isWinBatch =
    options.allowWinBatch !== false &&
    options.platform === "win32" &&
    (lower.endsWith(".cmd") || lower.endsWith(".bat"));
  const res = spawnSync(executablePath, [...args], {
    env: buildChildEnv(options.env),
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
    shell: isWinBatch,
    timeout: options.timeoutMs ?? 30_000,
  });
  const stdout = typeof res.stdout === "string" ? res.stdout : "";
  const stderr = typeof res.stderr === "string" ? res.stderr : "";
  const ok = res.error === undefined && res.status === 0;
  return {
    ok,
    status: res.status,
    stdout,
    stderr,
  };
}

type VersionProbeResult =
  | { readonly ok: true; readonly version: string; readonly firstLine: string }
  | { readonly ok: false; readonly detail: string };

function isValidVersionToken(raw: string): boolean {
  if (raw.length === 0 || raw.length > 64) {
    return false;
  }
  const first = raw.charCodeAt(0);
  if (first < 0x30 || first > 0x39) {
    return false;
  }
  for (let i = 0; i < raw.length; i += 1) {
    const c = raw.charCodeAt(i);
    const isDigit = c >= 0x30 && c <= 0x39;
    const isLower = c >= 0x61 && c <= 0x7a;
    const isUpper = c >= 0x41 && c <= 0x5a;
    const isPunct = c === 0x2e || c === 0x2d || c === 0x2b;
    if (!isDigit && !isLower && !isUpper && !isPunct) {
      return false;
    }
  }
  return true;
}

function probeExecutableVersion(
  executablePath: string,
  options: {
    readonly env: Readonly<Record<string, string | undefined>>;
    readonly platform: string;
    readonly allowWinBatch?: boolean;
  },
): VersionProbeResult {
  try {
    const st = statSync(executablePath);
    if (!st.isFile()) {
      return { ok: false, detail: "not a regular file" };
    }
  } catch {
    return { ok: false, detail: "not found or unreadable" };
  }

  const probeEnv: Record<string, string | undefined> = { ...options.env };
  delete probeEnv[UPDATE_CONFIRMED_ENV];

  const res = runSubprocess(executablePath, ["--version"], {
    env: probeEnv,
    platform: options.platform,
    timeoutMs: 10_000,
    ...(options.allowWinBatch !== undefined ? { allowWinBatch: options.allowWinBatch } : {}),
  });
  if (!res.ok) {
    const detail =
      res.status !== null
        ? `exited with status ${res.status}`
        : "could not be executed";
    return { ok: false, detail };
  }
  const rawFirstLine = res.stdout.replaceAll("\r\n", "\n").split("\n")[0] ?? "";
  const firstLine = rawFirstLine.endsWith("\r") ? rawFirstLine.slice(0, -1) : rawFirstLine;
  if (!firstLine.startsWith("learning-scientist ")) {
    return {
      ok: false,
      detail: firstLine.length > 0 ? `reported "${firstLine}"` : "produced no version output",
    };
  }
  const version = firstLine.slice("learning-scientist ".length);
  if (!isValidVersionToken(version)) {
    return {
      ok: false,
      detail: `reported invalid version "${firstLine}"`,
    };
  }
  return { ok: true, version, firstLine };
}

// ---- Stable binary placement (Spec §5.2 & §10.5) ----------------------------------------------

function stableBinaryPathFor(lsHome: string, platform: string): string {
  const name = platform === "win32" ? "learning-scientist.exe" : "learning-scientist";
  return join(lsHome, "bin", name);
}

type StablePathCheckResult =
  | { readonly ok: true; readonly targetExists: boolean }
  | { readonly ok: false; readonly error: string };

// Spec §10.5: Validate lsHome, bin directory, and target binary before any version probe,
// content read/compare, chmod, or replacement.
function validateStableBinaryPaths(
  lsHome: string,
  stablePath: string,
): StablePathCheckResult {
  try {
    const homeStat = lstatSync(lsHome);
    if (homeStat.isSymbolicLink() || !homeStat.isDirectory()) {
      return { ok: false, error: "home_dir_unsafe" };
    }
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { ok: true, targetExists: false };
    }
    return { ok: false, error: "home_dir_unsafe" };
  }

  const binDir = dirname(stablePath);
  try {
    const binStat = lstatSync(binDir);
    if (binStat.isSymbolicLink() || !binStat.isDirectory()) {
      return { ok: false, error: "bin_dir_unsafe" };
    }
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { ok: true, targetExists: false };
    }
    return { ok: false, error: "bin_dir_unsafe" };
  }

  try {
    const targetStat = lstatSync(stablePath);
    if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
      return { ok: false, error: "target_not_regular_file" };
    }
    return { ok: true, targetExists: true };
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { ok: true, targetExists: false };
    }
    return { ok: false, error: "target_stat_failed" };
  }
}

function ensureSafeDir(dirPath: string, mode: number, platform: string): boolean {
  try {
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return false;
    }
  }
  try {
    mkdirSync(dirPath, { recursive: true, mode });
    if (platform !== "win32") {
      chmodSync(dirPath, mode);
    }
    const st = lstatSync(dirPath);
    return !st.isSymbolicLink() && st.isDirectory();
  } catch {
    return false;
  }
}

function readStableVersion(
  lsHome: string,
  stablePath: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: string,
): string {
  const pathCheck = validateStableBinaryPaths(lsHome, stablePath);
  if (!pathCheck.ok) {
    return "unknown";
  }
  if (!pathCheck.targetExists) {
    return "none";
  }
  const res = runSubprocess(stablePath, ["--version"], {
    env,
    platform,
    timeoutMs: 5_000,
  });
  const firstLine = res.stdout.split("\n")[0]?.trim() ?? "";
  if (firstLine.length === 0) {
    return "unknown";
  }
  if (firstLine.startsWith("learning-scientist ")) {
    const rest = firstLine.slice("learning-scientist ".length).trim();
    if (rest.length > 0) {
      return rest;
    }
  }
  return firstLine;
}

type StableInstallResult =
  | { readonly ok: true; readonly stablePath: string; readonly changed: boolean }
  | { readonly ok: false; readonly error: string };

function installStableBinary(input: {
  readonly selfPath: string;
  readonly lsHome: string;
  readonly platform: string;
}): StableInstallResult {
  const stablePath = stableBinaryPathFor(input.lsHome, input.platform);

  // Spec §10.5: Check lsHome, bin directory, and target BEFORE reading/comparing/chmod/replacing.
  const preCheck = validateStableBinaryPaths(input.lsHome, stablePath);
  if (!preCheck.ok) {
    return { ok: false, error: preCheck.error };
  }

  let srcBytes: Buffer;
  try {
    const srcStat = statSync(input.selfPath);
    if (!srcStat.isFile()) {
      return { ok: false, error: "source_not_regular_file" };
    }
    srcBytes = readFileSync(input.selfPath);
  } catch {
    return { ok: false, error: "source_unreadable" };
  }

  let existingStat: ReturnType<typeof lstatSync> | null = null;
  if (preCheck.targetExists) {
    try {
      existingStat = lstatSync(stablePath);
      if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
        return { ok: false, error: "target_not_regular_file" };
      }
      const existingBytes = readFileSync(stablePath);
      if (existingBytes.equals(srcBytes)) {
        const recheck = validateStableBinaryPaths(input.lsHome, stablePath);
        if (!recheck.ok) {
          return { ok: false, error: recheck.error };
        }
        if (input.platform !== "win32" && (existingStat.mode & 0o111) === 0) {
          chmodSync(stablePath, 0o755);
        }
        return { ok: true, stablePath, changed: false };
      }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") {
        return { ok: false, error: "target_stat_failed" };
      }
    }
  }

  if (!ensureSafeDir(input.lsHome, 0o700, input.platform)) {
    return { ok: false, error: "home_dir_unsafe" };
  }
  const binDir = dirname(stablePath);
  if (!ensureSafeDir(binDir, 0o700, input.platform)) {
    return { ok: false, error: "bin_dir_unsafe" };
  }

  const postDirCheck = validateStableBinaryPaths(input.lsHome, stablePath);
  if (!postDirCheck.ok) {
    return { ok: false, error: postDirCheck.error };
  }

  const tmpPath = join(
    binDir,
    `.ls-bin-${process.pid}-${randomBytes(8).toString("hex")}.tmp`,
  );
  let fd: number | null = null;
  let createdTmp = false;
  let movedOldPath: string | null = null;

  try {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0);
    fd = openSync(tmpPath, flags, 0o755);
    createdTmp = true;
    let offset = 0;
    while (offset < srcBytes.length) {
      const written = writeSync(fd, srcBytes, offset, srcBytes.length - offset);
      if (written <= 0) {
        throw new Error("short_write");
      }
      offset += written;
    }
    closeSync(fd);
    fd = null;
    if (input.platform !== "win32") {
      chmodSync(tmpPath, 0o755);
    }

    const preRenameCheck = validateStableBinaryPaths(input.lsHome, stablePath);
    if (!preRenameCheck.ok) {
      throw new Error(preRenameCheck.error);
    }

    try {
      renameSync(tmpPath, stablePath);
      createdTmp = false;
    } catch (renameErr) {
      if (input.platform === "win32" && existingStat !== null) {
        // Spec §5.2: On Windows, rename the running executable out of the way before placing the new file.
        const backupOld = `${stablePath}.old-${process.pid}-${randomBytes(4).toString("hex")}`;
        renameSync(stablePath, backupOld);
        movedOldPath = backupOld;
        renameSync(tmpPath, stablePath);
        createdTmp = false;
        try {
          unlinkSync(backupOld);
        } catch {
          // Best-effort cleanup; Windows may keep the old binary locked until process exit.
        }
        movedOldPath = null;
      } else {
        throw renameErr;
      }
    }

    return { ok: true, stablePath, changed: true };
  } catch {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    if (movedOldPath !== null) {
      try {
        renameSync(movedOldPath, stablePath);
      } catch {
        // Best-effort restore.
      }
    }
    if (createdTmp) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
    return { ok: false, error: "install_failed" };
  }
}

// ---- self-install (Spec §5.2 & §10.5) ---------------------------------------------------------

export function runSelfInstallCommand(input: SelfInstallCommandInput): CliCommandOutput {
  const effectivePlatform = input.platform !== undefined ? input.platform : process.platform;
  const agentMarkers = detectAgentMarkers(input.env);
  if (agentMarkers.length > 0) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `learning-scientist self-install: refused in coding agent environment (${agentMarkers.join(", ")})\n`,
    };
  }

  const updateConfirmed = input.env[UPDATE_CONFIRMED_ENV] === "1";
  if (!updateConfirmed && typeof input.confirm !== "function") {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "learning-scientist self-install: interactive terminal confirmation is required\n",
    };
  }

  const userHome = resolveUserHome(input.env);
  const lsHome = resolveLearningHome(input.env, userHome);
  if (!isNonEmptyAbsolutePath(lsHome)) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "learning-scientist self-install: invalid storage home directory\n",
    };
  }
  const selfPath =
    input.selfPath !== undefined && input.selfPath.length > 0
      ? input.selfPath
      : process.execPath;
  const stablePath = stableBinaryPathFor(lsHome, effectivePlatform);

  // Spec §10.5: Validate lsHome, bin dir, and target before any version probe, read, chmod, or replace.
  const pathCheck = validateStableBinaryPaths(lsHome, stablePath);
  if (!pathCheck.ok) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `learning-scientist self-install: ${pathCheck.error}\n`,
    };
  }

  // Spec §20.1: Verify the source executable reports "learning-scientist <currentVersion>"
  // before writing or changing permissions.
  const expectedLine = `learning-scientist ${input.currentVersion}`;
  const srcProbe = probeExecutableVersion(selfPath, {
    env: input.env,
    platform: effectivePlatform,
    allowWinBatch: false,
  });
  if (!srcProbe.ok || srcProbe.firstLine !== expectedLine) {
    const detail = srcProbe.ok ? `reported "${srcProbe.firstLine}"` : srcProbe.detail;
    return {
      exitCode: 1,
      stdout: "",
      stderr:
        `learning-scientist self-install: refusing to install "${selfPath}" ` +
        `(expected "${expectedLine}", ${detail}). ` +
        "Build the standalone binary or run a released learning-scientist executable instead of running from source.\n",
    };
  }

  if (!updateConfirmed) {
    const ans = promptConfirm(
      input.confirm!,
      `Install learning-scientist binary to ${stablePath}? [y/N] `,
    );
    if (!isAffirmative(ans)) {
      return {
        exitCode: 0,
        stdout: "Self-install cancelled.\n",
        stderr: "",
      };
    }
  }

  const oldVersion = readStableVersion(lsHome, stablePath, input.env, effectivePlatform);

  const installed = installStableBinary({
    selfPath,
    lsHome,
    platform: effectivePlatform,
  });
  if (!installed.ok) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: `learning-scientist self-install: ${installed.error}\n`,
    };
  }

  const lines = [
    `Previous version: ${oldVersion}`,
    `Current version: ${input.currentVersion}`,
    `Installed: ${installed.stablePath} (${installed.changed ? "updated" : "unchanged"})`,
  ];
  return {
    exitCode: 0,
    stdout: `${lines.join("\n")}\n`,
    stderr: "",
  };
}

// ---- update (Spec §5.1 & §10.5) ---------------------------------------------------------------

export function runUpdateCommand(input: UpdateCommandInput): CliCommandOutput {
  const effectivePlatform = input.platform !== undefined ? input.platform : process.platform;
  const gate = checkWriteGate(input.env, input.confirm);

  if (!gate.canWrite) {
    const out: string[] = [
      "learning-scientist update (read-only preview)",
      "Would run: npm install -g learning-scientist@latest",
      "Then run the newly installed launcher with: self-install",
    ];
    if (gate.agentMarkers.length > 0) {
      out.push(
        `No changes made: coding agent environment detected (${gate.agentMarkers.join(", ")}). Run this command in your own interactive terminal.`,
      );
    } else {
      out.push(
        "No changes made: interactive terminal confirmation is required.",
      );
    }
    return { exitCode: 0, stdout: `${out.join("\n")}\n`, stderr: "" };
  }

  const ans = promptConfirm(
    input.confirm!,
    "Update learning-scientist from npm (npm install -g learning-scientist@latest) and update the stable binary? [y/N] ",
  );
  if (!isAffirmative(ans)) {
    return { exitCode: 0, stdout: "Update cancelled.\n", stderr: "" };
  }

  const npmExe = resolveExecutableInPath("npm", input.env, effectivePlatform);
  if (npmExe === null) {
    return {
      exitCode: 1,
      stdout: "",
      stderr: "learning-scientist update: npm not found in PATH\n",
    };
  }

  const installRes = runSubprocess(
    npmExe,
    ["install", "-g", "learning-scientist@latest"],
    {
      env: input.env,
      platform: effectivePlatform,
      timeoutMs: 300_000,
    },
  );
  if (!installRes.ok) {
    const code = installRes.status !== null && installRes.status !== 0 ? installRes.status : 1;
    const errText =
      installRes.stderr.trim().length > 0
        ? installRes.stderr
        : "learning-scientist update: npm install -g learning-scientist@latest failed\n";
    return {
      exitCode: code,
      stdout: installRes.stdout,
      stderr: errText,
    };
  }

  const prefixRes = runSubprocess(npmExe, ["prefix", "-g"], {
    env: input.env,
    platform: effectivePlatform,
    timeoutMs: 15_000,
  });
  const prefix = prefixRes.stdout.trim();
  if (!prefixRes.ok || prefix.length === 0) {
    return {
      exitCode: 1,
      stdout: installRes.stdout,
      stderr: "learning-scientist update: could not determine npm global prefix\n",
    };
  }

  let launcherPath: string;
  if (effectivePlatform === "win32") {
    const directWin = join(prefix, "learning-scientist.cmd");
    const binWin = join(prefix, "bin", "learning-scientist.cmd");
    launcherPath = existsSync(directWin) ? directWin : binWin;
  } else {
    launcherPath = join(prefix, "bin", "learning-scientist");
  }

  if (!existsSync(launcherPath)) {
    return {
      exitCode: 1,
      stdout: installRes.stdout,
      stderr: `learning-scientist update: installed launcher not found at ${launcherPath}\n`,
    };
  }

  // Spec §10.5: Pass LEARNING_SCIENTIST_UPDATE_CONFIRMED=1 so the updated launcher's self-install
  // proceeds after user confirmation in update (agent env markers still take priority).
  const selfInstallRes = runSubprocess(launcherPath, ["self-install"], {
    env: { ...input.env, [UPDATE_CONFIRMED_ENV]: "1" },
    platform: effectivePlatform,
    timeoutMs: 30_000,
  });
  if (!selfInstallRes.ok) {
    const code =
      selfInstallRes.status !== null && selfInstallRes.status !== 0
        ? selfInstallRes.status
        : 1;
    return {
      exitCode: code,
      stdout: selfInstallRes.stdout,
      stderr:
        selfInstallRes.stderr.trim().length > 0
          ? selfInstallRes.stderr
          : "learning-scientist update: newly installed launcher self-install failed\n",
    };
  }

  // Spec §20.1 & §20.3: Verify both the stable binary and new launcher versions
  // are readable and identical before reporting update success.
  const userHome = resolveUserHome(input.env);
  const lsHome = resolveLearningHome(input.env, userHome);
  if (!isNonEmptyAbsolutePath(lsHome)) {
    return {
      exitCode: 1,
      stdout: selfInstallRes.stdout,
      stderr: "learning-scientist update: invalid storage home directory\n",
    };
  }
  const stablePath = stableBinaryPathFor(lsHome, effectivePlatform);
  const stablePathCheck = validateStableBinaryPaths(lsHome, stablePath);
  if (!stablePathCheck.ok || !stablePathCheck.targetExists) {
    return {
      exitCode: 1,
      stdout: selfInstallRes.stdout,
      stderr: `learning-scientist update: installed binary verification failed at ${stablePath} (${stablePathCheck.ok ? "not found" : stablePathCheck.error})\n`,
    };
  }
  const stableProbe = probeExecutableVersion(stablePath, {
    env: input.env,
    platform: effectivePlatform,
    allowWinBatch: false,
  });
  if (!stableProbe.ok) {
    return {
      exitCode: 1,
      stdout: selfInstallRes.stdout,
      stderr: `learning-scientist update: installed binary at ${stablePath} failed version check (${stableProbe.detail})\n`,
    };
  }
  const launcherProbe = probeExecutableVersion(launcherPath, {
    env: input.env,
    platform: effectivePlatform,
    allowWinBatch: true,
  });
  if (!launcherProbe.ok) {
    return {
      exitCode: 1,
      stdout: selfInstallRes.stdout,
      stderr: `learning-scientist update: newly installed launcher at ${launcherPath} failed version check (${launcherProbe.detail})\n`,
    };
  }
  if (stableProbe.version !== launcherProbe.version) {
    return {
      exitCode: 1,
      stdout: selfInstallRes.stdout,
      stderr: `learning-scientist update: installed binary at ${stablePath} reported "${stableProbe.firstLine}", expected "${launcherProbe.firstLine}"\n`,
    };
  }

  const outParts: string[] = [];
  if (installRes.stdout.trim().length > 0) {
    outParts.push(installRes.stdout.trimEnd());
  }
  if (selfInstallRes.stdout.trim().length > 0) {
    outParts.push(selfInstallRes.stdout.trimEnd());
  }
  outParts.push("Update complete.");
  return {
    exitCode: 0,
    stdout: `${outParts.join("\n")}\n`,
    stderr: "",
  };
}
