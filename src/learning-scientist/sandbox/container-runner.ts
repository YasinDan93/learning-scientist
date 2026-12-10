// r11 A pure hardened container check runner (Spec §2 R-1..R-5).
// Imports ONLY node:* built-ins so it can be reused standalone.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex sites. Zero domain vocabulary.

import { spawnSync } from "node:child_process";
import { isAbsolute } from "node:path";

export const CONTAINER_OUTPUT_LIMIT_BYTES = 2048;
export const CONTAINER_TIMEOUT_MIN_MS = 1000;
export const CONTAINER_TIMEOUT_MAX_MS = 50000;

const PROBE_TIMEOUT_MAX_MS = 5000;
const KILL_TIMEOUT_MS = 5000;
const PROBE_BUFFER_BYTES = 65_536;
const RUN_BUFFER_BYTES = 524_288;
const MAX_IMAGE_CHARS = 256;
const MAX_ARGV_ITEMS = 32;
const MAX_ARG_BYTES = 1024;
const MAX_ID_CHARS = 64;
const MAX_HIDDEN_SUBDIRS = 8;
const MAX_SUBDIR_CHARS = 255;
const SHA256_PREFIX = "sha256:";
const SHA256_HEX_LEN = 64;

export interface ContainerProcessResult {
  readonly status: number | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly spawnError: "not_found" | "other" | null;
}

export type ContainerProcessExecutor = (
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly maxBufferBytes: number },
) => ContainerProcessResult;

export interface ContainerRunRequest {
  readonly image: string;
  readonly workspaceHostPath: string;
  readonly argv: readonly string[];
  readonly timeoutMs: number;
  readonly containerName: string;
  readonly hiddenSubdirs?: readonly string[];
}

export type ContainerRunFailureReason =
  | "invalid_request"
  | "docker_unavailable"
  | "container_start_failed"
  | "timeout"
  | "internal_error";

export type ContainerRunOutcome =
  | { readonly ok: true; readonly exitCode: number; readonly outputExcerpt: string; readonly truncated: boolean; readonly durationMs: number }
  | { readonly ok: false; readonly reason: ContainerRunFailureReason };

function hasControlChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) return true;
  }
  return false;
}

export function isPinnedImageRef(value: unknown): value is string {
  if (typeof value !== "string" || value.length === 0 || value.length > MAX_IMAGE_CHARS) return false;
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x20 || code === 0x7f || value[i]!.trim().length === 0) return false;
  }
  const at = value.indexOf("@");
  if (at <= 0 || value.indexOf("@", at + 1) !== -1 || value.charCodeAt(0) === 0x2d) return false;
  const digest = value.slice(at + 1);
  if (!digest.startsWith(SHA256_PREFIX)) return false;
  const hex = digest.slice(SHA256_PREFIX.length);
  if (hex.length !== SHA256_HEX_LEN) return false;
  for (let i = 0; i < hex.length; i += 1) {
    const c = hex.charCodeAt(i);
    if (!((c >= 0x30 && c <= 0x39) || (c >= 0x61 && c <= 0x66))) return false;
  }
  return true;
}

export function isValidCheckArgv(value: unknown): value is readonly string[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_ARGV_ITEMS) return false;
  for (let i = 0; i < value.length; i += 1) {
    const item = value[i];
    if (typeof item !== "string" || item.length === 0) return false;
    if (hasControlChar(item) || Buffer.byteLength(item, "utf8") > MAX_ARG_BYTES) return false;
  }
  const first = value[0] as string;
  return first.trim().length > 0 && !first.startsWith("-");
}

export function isValidCheckId(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_ID_CHARS) return false;
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (!((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x5f || c === 0x2d)) return false;
  }
  return true;
}

function isValidContainerName(value: unknown): value is string {
  if (typeof value !== "string" || value.length < 1 || value.length > MAX_ID_CHARS || value.charCodeAt(0) === 0x2d) {
    return false;
  }
  for (let i = 0; i < value.length; i += 1) {
    const c = value.charCodeAt(i);
    if (!((c >= 0x61 && c <= 0x7a) || (c >= 0x30 && c <= 0x39) || c === 0x2d)) return false;
  }
  return true;
}

function isValidHiddenSubdirs(value: unknown): value is readonly string[] | undefined {
  if (value === undefined) return true;
  if (!Array.isArray(value) || value.length > MAX_HIDDEN_SUBDIRS) return false;
  for (const item of value) {
    if (typeof item !== "string" || item.length < 1 || item.length > MAX_SUBDIR_CHARS) return false;
    if (item === "." || item === ".." || hasControlChar(item)) return false;
    if (item.includes("/") || item.includes("\\") || item.includes(",")) return false;
  }
  return true;
}

function isValidRequest(req: unknown): req is ContainerRunRequest {
  if (typeof req !== "object" || req === null || Array.isArray(req)) return false;
  const r = req as Record<string, unknown>;
  if (!isPinnedImageRef(r["image"]) || !isValidCheckArgv(r["argv"])) return false;
  const timeoutMs = r["timeoutMs"];
  if (typeof timeoutMs !== "number" || !Number.isInteger(timeoutMs) || timeoutMs < CONTAINER_TIMEOUT_MIN_MS || timeoutMs > CONTAINER_TIMEOUT_MAX_MS) {
    return false;
  }
  const ws = r["workspaceHostPath"];
  if (typeof ws !== "string" || ws.length === 0 || !isAbsolute(ws) || ws.includes(",") || hasControlChar(ws)) {
    return false;
  }
  return isValidContainerName(r["containerName"]) && isValidHiddenSubdirs(r["hiddenSubdirs"]);
}

export function truncateUtf8(
  text: string,
  maxBytes: number = CONTAINER_OUTPUT_LIMIT_BYTES,
): { readonly text: string; readonly truncated: boolean } {
  const limit = maxBytes < 0 ? 0 : Math.floor(maxBytes);
  let used = 0;
  let i = 0;
  while (i < text.length) {
    const cp = text.codePointAt(i)!;
    const step = cp > 0xffff ? 2 : 1;
    const bytes = cp <= 0x7f ? 1 : cp <= 0x7ff ? 2 : cp <= 0xffff ? 3 : 4;
    if (used + bytes > limit) return { text: text.slice(0, i), truncated: true };
    used += bytes;
    i += step;
  }
  return { text, truncated: false };
}

function stripOutputControlChars(raw: string): string {
  let out = "";
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if ((code <= 0x1f && code !== 0x09 && code !== 0x0a) || code === 0x7f) continue;
    out += raw[i]!;
  }
  return out;
}

export function buildDockerRunArgs(req: ContainerRunRequest): string[] {
  if (!isValidRequest(req)) throw new Error("invalid_request");
  const args: string[] = [
    "run", "--rm", "--init", "--pull=never", "--name", req.containerName,
    "--network=none", "--read-only", "--tmpfs", "/tmp:rw,noexec,nosuid,size=64m",
    "--cap-drop=ALL", "--security-opt=no-new-privileges", "--pids-limit=128",
    "--memory=512m", "--cpus=1", "--user", "65534:65534",
    "--mount", `type=bind,source=${req.workspaceHostPath},target=/workspace,readonly`,
  ];
  if (req.hiddenSubdirs) {
    for (const sub of req.hiddenSubdirs) args.push("--mount", `type=tmpfs,destination=/workspace/${sub},readonly`);
  }
  args.push("--workdir", "/workspace", "--entrypoint", req.argv[0]!, req.image, ...req.argv.slice(1));
  return args;
}

export function dockerCliExecutor(
  args: readonly string[],
  options: { readonly timeoutMs: number; readonly maxBufferBytes: number },
): ContainerProcessResult {
  const res = spawnSync("docker", args, {
    shell: false, encoding: "utf8", timeout: options.timeoutMs,
    killSignal: "SIGKILL", maxBuffer: options.maxBufferBytes, stdio: ["ignore", "pipe", "pipe"],
  });
  const code = (res.error as { readonly code?: string } | undefined)?.code;
  const stdout = typeof res.stdout === "string" ? res.stdout : "";
  const stderr = typeof res.stderr === "string" ? res.stderr : "";
  if (code === "ENOENT") return { status: null, stdout: "", stderr: "", timedOut: false, spawnError: "not_found" };
  if (code === "ETIMEDOUT") return { status: null, stdout, stderr, timedOut: true, spawnError: null };
  if (code === "ENOBUFS") return { status: null, stdout, stderr, timedOut: false, spawnError: null };
  if (res.error) return { status: null, stdout: "", stderr: "", timedOut: false, spawnError: "other" };
  return { status: typeof res.status === "number" ? res.status : null, stdout, stderr, timedOut: false, spawnError: null };
}

function tryKillContainer(executor: ContainerProcessExecutor, containerName: string): void {
  try {
    executor(["kill", containerName], { timeoutMs: KILL_TIMEOUT_MS, maxBufferBytes: PROBE_BUFFER_BYTES });
  } catch {
    // Best-effort cleanup; keep original failure reason.
  }
}

export function runContainerCheck(
  req: ContainerRunRequest,
  executor: ContainerProcessExecutor = dockerCliExecutor,
): ContainerRunOutcome {
  if (!isValidRequest(req)) return { ok: false, reason: "invalid_request" };
  const runArgs = buildDockerRunArgs(req);
  try {
    const probe = executor(["version", "--format", "{{.Server.Version}}"], {
      timeoutMs: Math.min(req.timeoutMs, PROBE_TIMEOUT_MAX_MS),
      maxBufferBytes: PROBE_BUFFER_BYTES,
    });
    if (probe.spawnError !== null || probe.timedOut || probe.status !== 0) {
      return { ok: false, reason: "docker_unavailable" };
    }
    const startedAt = Date.now();
    const res = executor(runArgs, { timeoutMs: req.timeoutMs, maxBufferBytes: RUN_BUFFER_BYTES });
    const durationMs = Math.max(0, Date.now() - startedAt);
    if (res.spawnError !== null) return { ok: false, reason: "docker_unavailable" };
    if (res.timedOut) {
      tryKillContainer(executor, req.containerName);
      return { ok: false, reason: "timeout" };
    }
    if (res.status === null || !Number.isInteger(res.status)) {
      tryKillContainer(executor, req.containerName);
      return { ok: false, reason: "internal_error" };
    }
    if (res.status === 125) return { ok: false, reason: "container_start_failed" };
    const cut = truncateUtf8(stripOutputControlChars(`${res.stdout ?? ""}${res.stderr ?? ""}`), CONTAINER_OUTPUT_LIMIT_BYTES);
    return { ok: true, exitCode: res.status, outputExcerpt: cut.text, truncated: cut.truncated, durationMs };
  } catch {
    return { ok: false, reason: "internal_error" };
  }
}
