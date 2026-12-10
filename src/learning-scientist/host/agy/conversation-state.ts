// r11 H2 AGY per-conversation state store (Spec §5 S-1..S-4).
// Stores only schemaVersion, conversationId, lastFingerprint, and scanFrom.
// Atomic exclusive temp-file writes with cleanup on failure.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { createHash, randomBytes } from "node:crypto";
import {
  closeSync,
  constants,
  lstatSync,
  openSync,
  readFileSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { join, sep } from "node:path";

export interface AgyConversationState {
  readonly schemaVersion: 1;
  readonly conversationId: string;
  readonly lastFingerprint: string | null;
  readonly scanFrom: number;
}

export type LoadAgyConversationStateResult =
  | { readonly status: "ok"; readonly state: AgyConversationState }
  | { readonly status: "missing" }
  | { readonly status: "invalid" };

export type SaveAgyConversationStateResult =
  | { readonly ok: true }
  | { readonly ok: false };

const MAX_STATE_BYTES = 4096;

const ALLOWED_STATE_KEYS = new Set<string>([
  "schemaVersion",
  "conversationId",
  "lastFingerprint",
  "scanFrom",
]);

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function agyStateFileName(conversationId: string): string {
  const hex = createHash("sha256").update(conversationId, "utf8").digest("hex");
  return `agy-conversation-${hex.slice(0, 32)}.json`;
}

export function packetFingerprint(packet: string): string {
  const hex = createHash("sha256").update(packet, "utf8").digest("hex");
  return `sha256:${hex}`;
}

export function loadAgyConversationState(
  stateDir: string,
  conversationId: string,
): LoadAgyConversationStateResult {
  const filePath = join(stateDir, agyStateFileName(conversationId));
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(filePath);
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code === "ENOENT") {
      return { status: "missing" };
    }
    return { status: "invalid" };
  }

  if (st.isSymbolicLink() || !st.isFile() || st.size > MAX_STATE_BYTES) {
    return { status: "invalid" };
  }

  let fd: number | null = null;
  let rawText: string;
  try {
    fd = openSync(filePath, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
    rawText = readFileSync(fd, "utf8");
  } catch {
    return { status: "invalid" };
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }

  if (Buffer.byteLength(rawText, "utf8") > MAX_STATE_BYTES) {
    return { status: "invalid" };
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(rawText);
  } catch {
    return { status: "invalid" };
  }

  if (!isPlainObject(parsed)) {
    return { status: "invalid" };
  }

  const keys = Object.keys(parsed);
  if (keys.length !== ALLOWED_STATE_KEYS.size) {
    return { status: "invalid" };
  }
  for (let i = 0; i < keys.length; i += 1) {
    if (!ALLOWED_STATE_KEYS.has(keys[i]!)) {
      return { status: "invalid" };
    }
  }

  if (parsed.schemaVersion !== 1) {
    return { status: "invalid" };
  }
  if (parsed.conversationId !== conversationId) {
    return { status: "invalid" };
  }
  if (parsed.lastFingerprint !== null && typeof parsed.lastFingerprint !== "string") {
    return { status: "invalid" };
  }
  if (
    typeof parsed.scanFrom !== "number" ||
    !Number.isInteger(parsed.scanFrom) ||
    parsed.scanFrom < 0
  ) {
    return { status: "invalid" };
  }

  return {
    status: "ok",
    state: {
      schemaVersion: 1,
      conversationId,
      lastFingerprint: parsed.lastFingerprint,
      scanFrom: parsed.scanFrom,
    },
  };
}

export function saveAgyConversationState(
  stateDir: string,
  state: AgyConversationState,
): SaveAgyConversationStateResult {
  if (
    state.schemaVersion !== 1 ||
    typeof state.conversationId !== "string" ||
    (state.lastFingerprint !== null && typeof state.lastFingerprint !== "string") ||
    typeof state.scanFrom !== "number" ||
    !Number.isInteger(state.scanFrom) ||
    state.scanFrom < 0
  ) {
    return { ok: false };
  }

  const serialized = JSON.stringify({
    schemaVersion: 1,
    conversationId: state.conversationId,
    lastFingerprint: state.lastFingerprint,
    scanFrom: state.scanFrom,
  });
  if (Buffer.byteLength(serialized, "utf8") > MAX_STATE_BYTES) {
    return { ok: false };
  }

  let trimmedDir = stateDir;
  while (trimmedDir.length > 1 && (trimmedDir.endsWith("/") || trimmedDir.endsWith(sep))) {
    trimmedDir = trimmedDir.slice(0, -1);
  }
  try {
    const dirStat = lstatSync(trimmedDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
      return { ok: false };
    }
  } catch {
    return { ok: false };
  }

  const targetPath = join(stateDir, agyStateFileName(state.conversationId));
  try {
    const existingStat = lstatSync(targetPath);
    if (existingStat.isSymbolicLink() || !existingStat.isFile()) {
      return { ok: false };
    }
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return { ok: false };
    }
  }

  const tmpName = `.agy-state-${process.pid}-${randomBytes(8).toString("hex")}.tmp`;
  const tmpPath = join(stateDir, tmpName);
  let fd: number | null = null;
  let createdTmp = false;

  try {
    const flags =
      constants.O_WRONLY |
      constants.O_CREAT |
      constants.O_EXCL |
      (constants.O_NOFOLLOW ?? 0);
    fd = openSync(tmpPath, flags, 0o600);
    createdTmp = true;
    writeSync(fd, serialized, undefined, "utf8");
    closeSync(fd);
    fd = null;

    try {
      const targetStat = lstatSync(targetPath);
      if (targetStat.isSymbolicLink() || !targetStat.isFile()) {
        throw new Error("invalid_state_target");
      }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") {
        throw err;
      }
    }

    renameSync(tmpPath, targetPath);
    createdTmp = false;
    return { ok: true };
  } catch {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
    if (createdTmp) {
      try {
        unlinkSync(tmpPath);
      } catch {
        // Ignore cleanup errors.
      }
    }
    return { ok: false };
  }
}
