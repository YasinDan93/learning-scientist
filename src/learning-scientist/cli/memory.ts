// r11 O1.1 user memory commands: remember, revoke, proposals (list, confirm, reject), and history.
// Contract: docs/learning-scientist/product/r11-o11-spec.md (§2..§6).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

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
  realpathSync,
  statSync,
  writeSync,
} from "node:fs";
import { isAbsolute, join } from "node:path";
import {
  ENTRY_TRUST_HEADER_PREFIX,
  MEMORY_ENTRY_META_PREFIX,
  parseMemoryEntryMeta,
} from "../core/entry-taxonomy.ts";
import { defaultForbiddenRoots } from "../host/codex/trusted-paths.ts";
import { createTrustedHostCapabilities } from "../host/trusted-intake.ts";
import {
  MAX_TRANSLATION_SUMMARY_CHARS,
  readRevisionTranslations,
  saveDisplayTranslations,
  validateTranslationText,
  type DisplayTranslationEntry,
  type RevisionTranslations,
} from "../session/display-translations.ts";
import {
  resolveLearningStorage,
  trustedStorageRoot,
  withLearningStorage,
  workspaceProjectNamespace,
} from "../session/storage-locator.ts";
import { migrateWorkspaceStorage } from "../session/storage-migration.ts";
import {
  inspectWorkspaceNotebook,
  openWorkspaceKernel,
} from "../session/workspace-store.ts";
import type { SqliteScientistRepository } from "../store/sqlite-repository.ts";
import type { CliCommandOutput } from "./install.ts";
import { resolveLearningHome, resolveUserHome } from "./paths.ts";

export const AGENT_ENV_MARKERS: readonly string[] = Object.freeze([
  "CLAUDECODE",
  "CLAUDE_CODE_ENTRYPOINT",
  "CODEX_SANDBOX",
  "CODEX_THREAD_ID",
  "CODEX_TOOL_CALL_ID",
  "ANTIGRAVITY_AGENT",
  "ANTIGRAVITY_CONVERSATION_ID",
  "AI_AGENT",
]);

export type ConfirmFn = (prompt: string) => string | null;

export interface MemoryCommandBaseInput {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly confirm?: ConfirmFn;
}

export interface RememberCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
  readonly principal: string;
  readonly key: string;
  readonly summary: string;
  readonly summaryZhCN?: string;
  readonly summaryZhTW?: string;
  readonly conditions?: string;
  readonly tags?: string;
  readonly inWorkspace: boolean;
  readonly apply: boolean;
}

export interface RevokeCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
  readonly principal: string;
  readonly apply: boolean;
}

export interface ProposalsListCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
}

export interface ProposalsConfirmCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
  readonly principal: string;
  readonly id: string;
  readonly summary?: string;
  readonly summaryZhCN?: string;
  readonly summaryZhTW?: string;
  readonly conditions?: string;
  readonly apply: boolean;
}

export interface ProposalsRejectCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
  readonly principal: string;
  readonly id: string;
  readonly reason: string;
  readonly apply: boolean;
}

export interface HistoryCommandInput extends MemoryCommandBaseInput {
  readonly workspace: string;
  readonly limit: number;
}

export type MemoryActionName =
  | "remember"
  | "revoke"
  | "proposals.list"
  | "proposals.confirm"
  | "proposals.reject"
  | "history"
  | "review"
  | "review.confirm"
  | "review.reject"
  | "review.correct"
  | "review.undo";

export type AuditActionName =
  | "remember"
  | "revoke"
  | "proposals.confirm"
  | "proposals.reject"
  | "review.confirm"
  | "review.reject"
  | "review.correct"
  | "review.undo";

type AuditOutcome = "agent_environment" | "no_terminal" | "declined" | "applied" | "failed";

interface OpenProposalView {
  readonly revisionId: string;
  readonly claimKey: string;
  readonly summary: string;
  readonly tags: readonly string[];
  readonly createdAt: string;
}

interface CliAuditRecord {
  readonly ts: string;
  readonly action: AuditActionName;
  readonly workspace: string;
  readonly principal: string;
  readonly outcome: AuditOutcome;
  readonly claimKey: string | null;
  readonly targetRevisionId: string | null;
  readonly revisionId: string | null;
  readonly agentMarkers: readonly string[];
}

const DEFAULT_CONDITIONS = "Within this project.";
const CONFIRM_SUFFIX = 'Type "yes" to continue: ';
const MAX_PROPOSAL_DETAIL_CHARS = 4096;
const FORBIDDEN_PROPOSAL_DETAIL_MARKERS: readonly string[] = Object.freeze([
  MEMORY_ENTRY_META_PREFIX,
  ENTRY_TRUST_HEADER_PREFIX,
]);

// ---- G-2 & G-4 text validation and terminal-safe JSON escaping --------------------------------

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function hasUnsafeChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      return true;
    }
  }
  return false;
}

function hasWhitespaceChar(value: string): boolean {
  for (let i = 0; i < value.length; i += 1) {
    if (value[i]!.trim().length === 0) {
      return true;
    }
  }
  return false;
}

function isEscapedTerminalControl(code: number): boolean {
  return (
    (code >= 0x7f && code <= 0x9f) ||
    code === 0x061c ||
    code === 0x200e ||
    code === 0x200f ||
    (code >= 0x202a && code <= 0x202e) ||
    (code >= 0x2066 && code <= 0x2069)
  );
}

export function escapeTerminalControls(text: string): string {
  let out = "";
  let last = 0;
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (isEscapedTerminalControl(code)) {
      out += text.slice(last, i);
      out += `\\u${code.toString(16).padStart(4, "0")}`;
      last = i + 1;
    }
  }
  return last === 0 ? text : out + text.slice(last);
}

export function formatJsonStdout(obj: Record<string, unknown>): string {
  return escapeTerminalControls(`${JSON.stringify(obj, null, 2)}\n`);
}

function formatCompactJsonLine(obj: Record<string, unknown>): string {
  return escapeTerminalControls(`${JSON.stringify(obj)}\n`);
}

export function rejectResult(
  action: MemoryActionName,
  error: string,
  extra: Record<string, unknown> = {},
  exitCode = 1,
): CliCommandOutput {
  return {
    exitCode,
    stdout: formatJsonStdout({ action, error, ...extra }),
    stderr: `learning-scientist ${action}: ${error}\n`,
  };
}

export function validateWorkspace(raw: string): string | null {
  if (typeof raw !== "string" || raw.length === 0 || hasUnsafeChar(raw) || !isAbsolute(raw)) {
    return null;
  }
  try {
    const real = realpathSync(raw);
    if (hasUnsafeChar(real)) {
      return null;
    }
    return statSync(real).isDirectory() ? real : null;
  } catch {
    return null;
  }
}

export function validatePrincipal(raw: string): string | null {
  if (
    typeof raw !== "string" ||
    raw.length < 1 ||
    raw.length > 128 ||
    raw.trim() !== raw ||
    hasUnsafeChar(raw)
  ) {
    return null;
  }
  return raw;
}

export function validateIdentifier(raw: string): string | null {
  if (
    typeof raw !== "string" ||
    raw.length < 1 ||
    raw.length > 128 ||
    hasUnsafeChar(raw) ||
    hasWhitespaceChar(raw) ||
    raw.includes(",")
  ) {
    return null;
  }
  return raw;
}

export function validateTrimmedText(raw: string, maxLen: number): string | null {
  if (
    typeof raw !== "string" ||
    raw.length < 1 ||
    raw.length > maxLen ||
    raw.trim() !== raw ||
    hasUnsafeChar(raw)
  ) {
    return null;
  }
  return raw;
}

function extractProposalDetailBody(rawDetail: string): string {
  const lastNewline = rawDetail.lastIndexOf("\n");
  if (lastNewline === -1) {
    if (
      rawDetail.startsWith(MEMORY_ENTRY_META_PREFIX) &&
      parseMemoryEntryMeta(rawDetail).kind === "valid"
    ) {
      return "";
    }
    return rawDetail;
  }
  const lastLine = rawDetail.slice(lastNewline + 1);
  if (
    lastLine.startsWith(MEMORY_ENTRY_META_PREFIX) &&
    parseMemoryEntryMeta(lastLine).kind === "valid"
  ) {
    return rawDetail.slice(0, lastNewline);
  }
  return rawDetail;
}

function validateProposalDetail(raw: string): string | null {
  if (typeof raw !== "string" || raw.length < 1 || raw.length > MAX_PROPOSAL_DETAIL_CHARS) {
    return null;
  }
  for (let i = 0; i < FORBIDDEN_PROPOSAL_DETAIL_MARKERS.length; i += 1) {
    if (raw.includes(FORBIDDEN_PROPOSAL_DETAIL_MARKERS[i]!)) {
      return null;
    }
  }
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code <= 0x1f || (code >= 0x7f && code <= 0x9f)) {
      if (code === 0x0a || code === 0x09) {
        continue;
      }
      return null;
    }
  }
  const trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  return trimmed;
}

export function validateTags(raw: string | undefined): readonly string[] | null {
  if (raw === undefined) {
    return [];
  }
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  const parts = raw.split(",");
  if (parts.length < 1 || parts.length > 16) {
    return null;
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (
      part.length < 1 ||
      part.length > 64 ||
      hasUnsafeChar(part) ||
      hasWhitespaceChar(part) ||
      seen.has(part)
    ) {
      return null;
    }
    seen.add(part);
    out.push(part);
  }
  return out;
}

// ---- G-1, G-7, G-8 helpers --------------------------------------------------------------------

export function resolveStorageContext(input: MemoryCommandBaseInput): {
  readonly lsHome: string;
  readonly forbiddenRoots: readonly string[];
  readonly nowMs: number;
} {
  const userHome = resolveUserHome(input.env);
  const lsHome = resolveLearningHome(input.env, userHome);
  const forbiddenRoots =
    input.forbiddenRoots !== undefined
      ? input.forbiddenRoots
      : defaultForbiddenRoots(input.env);
  const nowMs = input.now ? input.now() : Date.now();
  return { lsHome, forbiddenRoots, nowMs };
}

export function makeCliEventId(name: string): string {
  return `cli-${name}-${randomBytes(12).toString("hex")}`;
}

function detectAgentMarkers(env: Readonly<Record<string, string | undefined>>): readonly string[] {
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

export function writeCliAuditRecord(
  trustedRoot: string | null,
  ns: string,
  record: CliAuditRecord,
): void {
  if (trustedRoot === null) {
    return;
  }
  let fd: number | null = null;
  try {
    try {
      const rootStat = lstatSync(trustedRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return;
      }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") {
        return;
      }
      mkdirSync(trustedRoot, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        chmodSync(trustedRoot, 0o700);
      }
    }

    const logsDir = join(trustedRoot, "logs");
    try {
      const logsStat = lstatSync(logsDir);
      if (logsStat.isSymbolicLink() || !logsStat.isDirectory()) {
        return;
      }
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") {
        return;
      }
      mkdirSync(logsDir, { recursive: true, mode: 0o700 });
      if (process.platform !== "win32") {
        chmodSync(logsDir, 0o700);
      }
    }

    const auditPath = join(logsDir, `cli-${ns}.jsonl`);
    let existed = false;
    try {
      const st = lstatSync(auditPath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return;
      }
      existed = true;
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code !== "ENOENT") {
        return;
      }
    }

    const flags =
      constants.O_WRONLY |
      constants.O_APPEND |
      constants.O_CREAT |
      (constants.O_NOFOLLOW ?? 0);
    fd = openSync(auditPath, flags, 0o600);
    writeSync(fd, formatCompactJsonLine(record as unknown as Record<string, unknown>), undefined, "utf8");
    if (!existed && process.platform !== "win32") {
      try {
        chmodSync(auditPath, 0o600);
      } catch {
        // Best-effort mode enforcement.
      }
    }
  } catch {
    // G-8: Ignore audit write failures without changing command outcome.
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

function promptFieldLine(label: string, value: unknown): string {
  return `  ${label}: ${escapeTerminalControls(JSON.stringify(value))}`;
}

export function buildConfirmationPrompt(
  action: AuditActionName,
  fields: ReadonlyArray<readonly [string, unknown]>,
  noteLine?: string,
): string {
  const lines: string[] = [`learning-scientist ${action}`];
  for (let i = 0; i < fields.length; i += 1) {
    const [label, value] = fields[i]!;
    lines.push(promptFieldLine(label, value));
  }
  if (noteLine !== undefined) {
    lines.push(escapeTerminalControls(noteLine));
  }
  lines.push(CONFIRM_SUFFIX);
  return lines.join("\n");
}

export function runConfirmationGate(input: {
  readonly action: AuditActionName;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly confirm?: ConfirmFn;
  readonly prompt: string;
  readonly trustedRoot: string | null;
  readonly ns: string;
  readonly nowMs: number;
  readonly workspace: string;
  readonly principal: string;
  readonly claimKey: string | null;
  readonly targetRevisionId: string | null;
}): { readonly ok: true } | { readonly ok: false; readonly output: CliCommandOutput } {
  const ts = new Date(input.nowMs).toISOString();
  const baseAudit = {
    ts,
    action: input.action,
    workspace: input.workspace,
    principal: input.principal,
    claimKey: input.claimKey,
    targetRevisionId: input.targetRevisionId,
    revisionId: null,
  };

  // G-5 step 0: Agent environment markers (from input.env only).
  const hitMarkers = detectAgentMarkers(input.env);
  if (hitMarkers.length > 0) {
    writeCliAuditRecord(input.trustedRoot, input.ns, {
      ...baseAudit,
      outcome: "agent_environment",
      agentMarkers: hitMarkers,
    });
    return {
      ok: false,
      output: rejectResult(
        input.action,
        "agent_environment_detected",
        { agentMarkers: hitMarkers },
        3,
      ),
    };
  }

  // G-5 step 1: Interactive confirm callback required.
  if (typeof input.confirm !== "function") {
    writeCliAuditRecord(input.trustedRoot, input.ns, {
      ...baseAudit,
      outcome: "no_terminal",
      agentMarkers: [],
    });
    return {
      ok: false,
      output: rejectResult(input.action, "interactive_confirmation_required", {}, 3),
    };
  }

  // G-5 step 2: Prompt exactly once; require exact case-sensitive "yes" after trim.
  let answer: string | null = null;
  try {
    const rawAnswer = input.confirm(input.prompt);
    answer = typeof rawAnswer === "string" ? rawAnswer : null;
  } catch {
    answer = null;
  }
  if (answer === null || answer.trim() !== "yes") {
    writeCliAuditRecord(input.trustedRoot, input.ns, {
      ...baseAudit,
      outcome: "declined",
      agentMarkers: [],
    });
    return {
      ok: false,
      output: rejectResult(input.action, "confirmation_declined", {}, 3),
    };
  }

  return { ok: true };
}

// ---- P-1 open proposal collector --------------------------------------------------------------

function collectOpenProposals(
  projectNamespace: string,
  repo: SqliteScientistRepository,
  detailMap?: Map<string, string>,
): OpenProposalView[] {
  const revIds = repo.listAllRevisionIds();
  const raw: Array<OpenProposalView & { readonly createdAtMs: number }> = [];
  for (let i = 0; i < revIds.length; i += 1) {
    const revId = revIds[i]!;
    const rev = repo.getRevision(revId);
    if (rev === null || rev.validity !== "proposed" || rev.projectNamespace !== projectNamespace) {
      continue;
    }
    if (repo.isRevisionSuperseded(projectNamespace, rev.revisionId)) {
      continue;
    }
    const lc = repo.getLifecycle(rev.revisionId);
    if (lc !== null && lc.retentionState !== "active") {
      continue;
    }
    if (detailMap !== undefined) {
      const body = extractProposalDetailBody(rev.effectiveContent.detail);
      if (body.length > 0 && body !== rev.effectiveContent.summary) {
        detailMap.set(rev.revisionId, body);
      }
    }
    raw.push({
      revisionId: rev.revisionId,
      claimKey: rev.claimKey,
      summary: rev.effectiveContent.summary,
      tags: [...rev.effectiveContent.tags],
      createdAt: new Date(rev.createdAt).toISOString(),
      createdAtMs: rev.createdAt,
    });
  }
  raw.sort((a, b) => {
    if (a.createdAtMs !== b.createdAtMs) {
      return a.createdAtMs - b.createdAtMs;
    }
    return compareCodeUnit(a.revisionId, b.revisionId);
  });
  return raw.map(({ revisionId, claimKey, summary, tags, createdAt }) => ({
    revisionId,
    claimKey,
    summary,
    tags,
    createdAt,
  }));
}

// ---- G-3 workspace status helper --------------------------------------------------------------

type WorkspaceStatusCheckResult =
  | {
      readonly ok: true;
      readonly status: "ok" | "blank";
      readonly openProposals?: readonly OpenProposalView[];
      readonly openProposalDetails?: ReadonlyMap<string, string>;
    }
  | { readonly ok: false; readonly error: string };

function mapUnavailableReason(reason: string): string {
  if (reason === "notebook_schema_outdated") {
    return "notebook_schema_outdated";
  }
  if (reason === "sqlite.wal_index_missing") {
    return "notebook_wal_index_missing";
  }
  return "storage_unavailable";
}

function inspectWorkspaceForWrite(input: {
  readonly realWs: string;
  readonly principal: string;
  readonly nowMs: number;
  readonly allowBlank: boolean;
  readonly revokedError: "grant_revoked" | "already_revoked";
  readonly collectProposals?: boolean;
}): WorkspaceStatusCheckResult {
  let opened: ReturnType<typeof inspectWorkspaceNotebook>;
  try {
    opened = inspectWorkspaceNotebook(input.realWs, { nowMs: input.nowMs });
  } catch {
    return { ok: false, error: "storage_unavailable" };
  }

  if (opened.status === "unavailable") {
    return { ok: false, error: mapUnavailableReason(opened.reason) };
  }
  if (opened.status === "blank") {
    if (!input.allowBlank) {
      return { ok: false, error: "workspace_blank" };
    }
    return { ok: true, status: "blank" };
  }
  if (opened.status === "revoked") {
    // G-3: Principal mismatch takes priority over revoked status.
    if (opened.grantPrincipal !== input.principal) {
      return { ok: false, error: "principal_mismatch" };
    }
    return { ok: false, error: input.revokedError };
  }

  try {
    if (opened.grant.principal !== input.principal) {
      return { ok: false, error: "principal_mismatch" };
    }
    let openProposals: readonly OpenProposalView[] | undefined;
    let openProposalDetails: ReadonlyMap<string, string> | undefined;
    if (input.collectProposals) {
      const detailMap = new Map<string, string>();
      openProposals = collectOpenProposals(opened.projectNamespace, opened.repo, detailMap);
      openProposalDetails = detailMap;
    }
    return {
      ok: true,
      status: "ok",
      ...(openProposals !== undefined ? { openProposals } : {}),
      ...(openProposalDetails !== undefined ? { openProposalDetails } : {}),
    };
  } catch {
    return { ok: false, error: "storage_unavailable" };
  } finally {
    opened.close();
  }
}

// ---- §3 remember ------------------------------------------------------------------------------

function validateCliSummaryTranslations(
  action: "remember" | "proposals.confirm",
  summaryZhCN: string | undefined,
  summaryZhTW: string | undefined,
):
  | { readonly ok: true; readonly translations: RevisionTranslations }
  | { readonly ok: false; readonly output: CliCommandOutput } {
  const out: Partial<Record<"zh-CN" | "zh-TW", DisplayTranslationEntry>> = {};
  if (summaryZhCN !== undefined) {
    const validated = validateTranslationText(summaryZhCN, MAX_TRANSLATION_SUMMARY_CHARS, true);
    if (validated === null) {
      return { ok: false, output: rejectResult(action, "summary_zh_cn_invalid") };
    }
    out["zh-CN"] = { summary: validated };
  }
  if (summaryZhTW !== undefined) {
    const validated = validateTranslationText(summaryZhTW, MAX_TRANSLATION_SUMMARY_CHARS, true);
    if (validated === null) {
      return { ok: false, output: rejectResult(action, "summary_zh_tw_invalid") };
    }
    out["zh-TW"] = { summary: validated };
  }
  return { ok: true, translations: out };
}

export function runRememberCommand(input: RememberCommandInput): CliCommandOutput {
  const { lsHome, forbiddenRoots, nowMs } = resolveStorageContext(input);

  // R-1 steps 1..6: Text validation in exact order.
  const realWs = validateWorkspace(input.workspace);
  if (realWs === null) return rejectResult("remember", "workspace_invalid");

  const principal = validatePrincipal(input.principal);
  if (principal === null) return rejectResult("remember", "principal_invalid");

  const claimKey = validateIdentifier(input.key);
  if (claimKey === null) return rejectResult("remember", "key_invalid");

  const summary = validateTrimmedText(input.summary, 1000);
  if (summary === null) return rejectResult("remember", "summary_invalid");

  const conditions =
    input.conditions !== undefined
      ? validateTrimmedText(input.conditions, 500)
      : DEFAULT_CONDITIONS;
  if (conditions === null) return rejectResult("remember", "conditions_invalid");

  const tags = validateTags(input.tags);
  if (tags === null) return rejectResult("remember", "tags_invalid");

  const trCheck = validateCliSummaryTranslations("remember", input.summaryZhCN, input.summaryZhTW);
  if (!trCheck.ok) return trCheck.output;
  const cliTranslations = trCheck.translations;

  const storageConfig = { root: lsHome, forbiddenRoots };
  const ns = workspaceProjectNamespace(realWs);
  const trustedRoot = trustedStorageRoot(storageConfig, realWs);

  return withLearningStorage(storageConfig, () => {
    // R-1 step 7: G-3 workspace status check.
    const wsCheck = inspectWorkspaceForWrite({
      realWs,
      principal,
      nowMs,
      allowBlank: true,
      revokedError: "grant_revoked",
    });
    if (!wsCheck.ok) {
      return rejectResult("remember", wsCheck.error);
    }

    // R-1 step 8 & R-2: Storage mode decision.
    const resolvedStorage = resolveLearningStorage(realWs, storageConfig);
    if (resolvedStorage.mode === "unavailable") {
      return rejectResult("remember", "storage_unavailable");
    }

    let storageMode: "external" | "workspace";
    let adoptsExternalStorage: boolean;
    let notebookDir: string;

    if (resolvedStorage.mode === "external") {
      storageMode = "external";
      adoptsExternalStorage = false;
      notebookDir = resolvedStorage.dir;
    } else if (
      wsCheck.status !== "blank" ||
      existsSync(join(realWs, ".learning-scientist", "notebook.sqlite")) ||
      input.inWorkspace
    ) {
      storageMode = "workspace";
      adoptsExternalStorage = false;
      notebookDir = join(realWs, ".learning-scientist");
    } else {
      if (trustedRoot === null) {
        return rejectResult("remember", "storage_root_invalid");
      }
      storageMode = "external";
      adoptsExternalStorage = true;
      notebookDir = join(trustedRoot, "workspaces", ns);
    }

    const authorizesWorkspace = wsCheck.status === "blank";
    const plan = {
      action: "remember" as const,
      applied: false,
      workspace: realWs,
      principal,
      authorizesWorkspace,
      storageMode,
      adoptsExternalStorage,
      notebookDir,
      entry: {
        claimKey,
        summary,
        conditions,
        tags,
      },
      notes: storageMode === "workspace" ? ["notebook_inside_workspace"] : [],
    };

    if (!input.apply) {
      return { exitCode: 0, stdout: formatJsonStdout(plan), stderr: "" };
    }

    // G-5 confirmation gate.
    const prompt = buildConfirmationPrompt(
      "remember",
      [
        ["workspace", realWs],
        ["principal", principal],
        ["key", claimKey],
        ["summary", summary],
        ["conditions", conditions],
        ["tags", tags],
        ["storage", storageMode],
      ],
      authorizesWorkspace ? "This authorizes this workspace for this principal." : undefined,
    );
    const gate = runConfirmationGate({
      action: "remember",
      env: input.env,
      confirm: input.confirm,
      prompt,
      trustedRoot,
      ns,
      nowMs,
      workspace: realWs,
      principal,
      claimKey,
      targetRevisionId: null,
    });
    if (!gate.ok) {
      return gate.output;
    }

    // R-4: Apply write with exception guard (G-6).
    const ts = new Date(nowMs).toISOString();
    try {
      if (adoptsExternalStorage) {
        const mig = migrateWorkspaceStorage({ workspace: realWs, nowMs });
        if (
          mig.status !== "adopted_empty" &&
          mig.status !== "migrated" &&
          mig.status !== "already_external"
        ) {
          writeCliAuditRecord(trustedRoot, ns, {
            ts,
            action: "remember",
            workspace: realWs,
            principal,
            outcome: "failed",
            claimKey,
            targetRevisionId: null,
            revisionId: null,
            agentMarkers: [],
          });
          return rejectResult("remember", "storage_adopt_failed");
        }
      }

      const caps = createTrustedHostCapabilities({
        workspace: realWs,
        authenticatedPrincipal: principal,
        now: () => nowMs,
      });
      const res = caps.userTurn.recordUserDecision({
        eventId: makeCliEventId("remember"),
        claimKey,
        summary,
        conditions,
        tags,
      });
      if (!res.accepted) {
        writeCliAuditRecord(trustedRoot, ns, {
          ts,
          action: "remember",
          workspace: realWs,
          principal,
          outcome: "failed",
          claimKey,
          targetRevisionId: null,
          revisionId: null,
          agentMarkers: [],
        });
        return rejectResult("remember", "write_rejected", { kernelReason: res.reason });
      }

      let translationWarning: string | undefined;
      if (Object.keys(cliTranslations).length > 0 && res.revisionId !== null) {
        const saved = saveDisplayTranslations(notebookDir, res.revisionId, cliTranslations);
        if (!saved.ok) {
          translationWarning = saved.warning;
        }
      }

      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "remember",
        workspace: realWs,
        principal,
        outcome: "applied",
        claimKey,
        targetRevisionId: null,
        revisionId: res.revisionId,
        agentMarkers: [],
      });
      return {
        exitCode: 0,
        stdout: formatJsonStdout({
          ...plan,
          applied: true,
          revisionId: res.revisionId,
          ...(translationWarning !== undefined ? { translationWarning } : {}),
        }),
        stderr: "",
      };
    } catch {
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "remember",
        workspace: realWs,
        principal,
        outcome: "failed",
        claimKey,
        targetRevisionId: null,
        revisionId: null,
        agentMarkers: [],
      });
      return rejectResult("remember", "write_failed");
    }
  });
}

// ---- §4 revoke --------------------------------------------------------------------------------

export function runRevokeCommand(input: RevokeCommandInput): CliCommandOutput {
  const { lsHome, forbiddenRoots, nowMs } = resolveStorageContext(input);

  // V-1 steps 1..2
  const realWs = validateWorkspace(input.workspace);
  if (realWs === null) return rejectResult("revoke", "workspace_invalid");

  const principal = validatePrincipal(input.principal);
  if (principal === null) return rejectResult("revoke", "principal_invalid");

  const storageConfig = { root: lsHome, forbiddenRoots };
  const ns = workspaceProjectNamespace(realWs);
  const trustedRoot = trustedStorageRoot(storageConfig, realWs);

  return withLearningStorage(storageConfig, () => {
    // V-1 step 3: G-3 status check.
    const wsCheck = inspectWorkspaceForWrite({
      realWs,
      principal,
      nowMs,
      allowBlank: false,
      revokedError: "already_revoked",
    });
    if (!wsCheck.ok) {
      return rejectResult("revoke", wsCheck.error);
    }

    const plan = {
      action: "revoke" as const,
      applied: false,
      workspace: realWs,
      principal,
      notes: ["revoke_is_final"],
    };

    if (!input.apply) {
      return { exitCode: 0, stdout: formatJsonStdout(plan), stderr: "" };
    }

    const prompt = buildConfirmationPrompt(
      "revoke",
      [
        ["workspace", realWs],
        ["principal", principal],
      ],
      "This revokes workspace authorization and cannot be undone in v0.1.",
    );
    const gate = runConfirmationGate({
      action: "revoke",
      env: input.env,
      confirm: input.confirm,
      prompt,
      trustedRoot,
      ns,
      nowMs,
      workspace: realWs,
      principal,
      claimKey: null,
      targetRevisionId: null,
    });
    if (!gate.ok) {
      return gate.output;
    }

    // V-3: Revoke grant via kernel.
    const ts = new Date(nowMs).toISOString();
    try {
      const handle = openWorkspaceKernel(realWs, { principal, requireExistingGrant: true });
      try {
        handle.kernel.revokeGrant(handle.grant.grantId, nowMs);
      } finally {
        handle.close();
      }
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "revoke",
        workspace: realWs,
        principal,
        outcome: "applied",
        claimKey: null,
        targetRevisionId: null,
        revisionId: null,
        agentMarkers: [],
      });
      return {
        exitCode: 0,
        stdout: formatJsonStdout({ ...plan, applied: true }),
        stderr: "",
      };
    } catch {
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "revoke",
        workspace: realWs,
        principal,
        outcome: "failed",
        claimKey: null,
        targetRevisionId: null,
        revisionId: null,
        agentMarkers: [],
      });
      return rejectResult("revoke", "write_failed");
    }
  });
}

// ---- §5 proposals list, confirm, and reject ---------------------------------------------------

export function runProposalsListCommand(input: ProposalsListCommandInput): CliCommandOutput {
  const { lsHome, forbiddenRoots, nowMs } = resolveStorageContext(input);

  const realWs = validateWorkspace(input.workspace);
  if (realWs === null) return rejectResult("proposals.list", "workspace_invalid");

  const storageConfig = { root: lsHome, forbiddenRoots };
  return withLearningStorage(storageConfig, () => {
    try {
      const opened = inspectWorkspaceNotebook(realWs, { nowMs });
      if (opened.status === "unavailable") {
        return rejectResult("proposals.list", mapUnavailableReason(opened.reason));
      }
      if (opened.status === "blank") {
        return {
          exitCode: 0,
          stdout: formatJsonStdout({
            action: "proposals.list",
            workspace: realWs,
            status: "blank",
            proposals: [],
          }),
          stderr: "",
        };
      }
      if (opened.status === "revoked") {
        return {
          exitCode: 0,
          stdout: formatJsonStdout({
            action: "proposals.list",
            workspace: realWs,
            status: "revoked",
            proposals: [],
          }),
          stderr: "",
        };
      }
      try {
        const proposals = collectOpenProposals(opened.projectNamespace, opened.repo);
        return {
          exitCode: 0,
          stdout: formatJsonStdout({
            action: "proposals.list",
            workspace: realWs,
            status: "ok",
            proposals,
          }),
          stderr: "",
        };
      } finally {
        opened.close();
      }
    } catch {
      return rejectResult("proposals.list", "storage_unavailable");
    }
  });
}

export function runProposalsConfirmCommand(input: ProposalsConfirmCommandInput): CliCommandOutput {
  const { lsHome, forbiddenRoots, nowMs } = resolveStorageContext(input);

  // P-3 steps 1..5
  const realWs = validateWorkspace(input.workspace);
  if (realWs === null) return rejectResult("proposals.confirm", "workspace_invalid");

  const principal = validatePrincipal(input.principal);
  if (principal === null) return rejectResult("proposals.confirm", "principal_invalid");

  const id = validateIdentifier(input.id);
  if (id === null) return rejectResult("proposals.confirm", "id_invalid");

  let overrideSummary: string | undefined;
  if (input.summary !== undefined) {
    const validated = validateTrimmedText(input.summary, 1000);
    if (validated === null) return rejectResult("proposals.confirm", "summary_invalid");
    overrideSummary = validated;
  }

  const conditions =
    input.conditions !== undefined
      ? validateTrimmedText(input.conditions, 500)
      : DEFAULT_CONDITIONS;
  if (conditions === null) return rejectResult("proposals.confirm", "conditions_invalid");

  const trCheck = validateCliSummaryTranslations(
    "proposals.confirm",
    input.summaryZhCN,
    input.summaryZhTW,
  );
  if (!trCheck.ok) return trCheck.output;
  const cliTranslations = trCheck.translations;

  const storageConfig = { root: lsHome, forbiddenRoots };
  const ns = workspaceProjectNamespace(realWs);
  const trustedRoot = trustedStorageRoot(storageConfig, realWs);

  return withLearningStorage(storageConfig, () => {
    // P-3 step 6: G-3 status check.
    const wsCheck = inspectWorkspaceForWrite({
      realWs,
      principal,
      nowMs,
      allowBlank: false,
      revokedError: "grant_revoked",
      collectProposals: true,
    });
    if (!wsCheck.ok) {
      return rejectResult("proposals.confirm", wsCheck.error);
    }

    // P-3 step 7: Target must be an open proposal.
    const proposal = (wsCheck.openProposals ?? []).find((p) => p.revisionId === id);
    if (proposal === undefined) {
      return rejectResult("proposals.confirm", "proposal_not_open");
    }

    // P-3 step 8: Re-validate effective summary against G-2.
    const effectiveSummary = overrideSummary !== undefined ? overrideSummary : proposal.summary;
    if (validateTrimmedText(effectiveSummary, 1000) === null) {
      return rejectResult("proposals.confirm", "summary_invalid");
    }

    // Re-validate proposal detail against proposal intake rules when present.
    const rawDetail = wsCheck.openProposalDetails?.get(proposal.revisionId);
    let effectiveDetail: string | undefined;
    if (rawDetail !== undefined) {
      const validatedDetail = validateProposalDetail(rawDetail);
      if (validatedDetail === null) {
        return rejectResult("proposals.confirm", "detail_invalid");
      }
      effectiveDetail = validatedDetail;
    }

    const plan = {
      action: "proposals.confirm" as const,
      applied: false,
      workspace: realWs,
      principal,
      proposal,
      entry: {
        claimKey: proposal.claimKey,
        summary: effectiveSummary,
        conditions,
        ...(effectiveDetail !== undefined ? { detail: effectiveDetail } : {}),
        tags: proposal.tags,
      },
    };

    if (!input.apply) {
      return { exitCode: 0, stdout: formatJsonStdout(plan), stderr: "" };
    }

    const promptFields: Array<readonly [string, unknown]> = [
      ["workspace", realWs],
      ["principal", principal],
      ["proposal", proposal.revisionId],
      ["key", proposal.claimKey],
      ["summary", effectiveSummary],
      ["conditions", conditions],
    ];
    if (effectiveDetail !== undefined) {
      promptFields.push(["detail", effectiveDetail]);
    }
    const prompt = buildConfirmationPrompt("proposals.confirm", promptFields);
    const gate = runConfirmationGate({
      action: "proposals.confirm",
      env: input.env,
      confirm: input.confirm,
      prompt,
      trustedRoot,
      ns,
      nowMs,
      workspace: realWs,
      principal,
      claimKey: proposal.claimKey,
      targetRevisionId: proposal.revisionId,
    });
    if (!gate.ok) {
      return gate.output;
    }

    const ts = new Date(nowMs).toISOString();
    try {
      const caps = createTrustedHostCapabilities({
        workspace: realWs,
        authenticatedPrincipal: principal,
        now: () => nowMs,
      });
      const res = caps.userTurn.supersedeUserRule({
        eventId: makeCliEventId("confirm"),
        targetRevisionId: proposal.revisionId,
        claimKey: proposal.claimKey,
        summary: effectiveSummary,
        conditions,
        ...(effectiveDetail !== undefined ? { detail: effectiveDetail } : {}),
        tags: proposal.tags,
      });
      if (!res.accepted) {
        writeCliAuditRecord(trustedRoot, ns, {
          ts,
          action: "proposals.confirm",
          workspace: realWs,
          principal,
          outcome: "failed",
          claimKey: proposal.claimKey,
          targetRevisionId: proposal.revisionId,
          revisionId: null,
          agentMarkers: [],
        });
        return rejectResult("proposals.confirm", "write_rejected", { kernelReason: res.reason });
      }
      let translationWarning: string | undefined;
      if (res.revisionId !== null) {
        const resolvedStorage = resolveLearningStorage(realWs, storageConfig);
        const notebookDir =
          resolvedStorage.mode === "external" || resolvedStorage.mode === "legacy"
            ? resolvedStorage.dir
            : null;
        const hasExplicit = Object.keys(cliTranslations).length > 0;
        if (overrideSummary === undefined) {
          if (notebookDir === null) {
            if (hasExplicit) {
              translationWarning = "display_translations_storage_unavailable";
            }
          } else {
            const carried = readRevisionTranslations(notebookDir, proposal.revisionId);
            if (!carried.ok) {
              translationWarning = carried.warning;
            } else {
              const merged: Partial<Record<"zh-CN" | "zh-TW", DisplayTranslationEntry>> = {};
              for (const lang of ["zh-CN", "zh-TW"] as const) {
                const prev = carried.translations[lang];
                const explicit = cliTranslations[lang];
                const nextSummary = explicit?.summary ?? prev?.summary;
                const nextConditions =
                  input.conditions !== undefined ? undefined : prev?.conditions;
                const nextDetail = prev?.detail;
                if (
                  nextSummary !== undefined ||
                  nextConditions !== undefined ||
                  nextDetail !== undefined
                ) {
                  merged[lang] = {
                    ...(nextSummary !== undefined ? { summary: nextSummary } : {}),
                    ...(nextConditions !== undefined ? { conditions: nextConditions } : {}),
                    ...(nextDetail !== undefined ? { detail: nextDetail } : {}),
                  };
                }
              }
              if (Object.keys(merged).length > 0) {
                const saved = saveDisplayTranslations(notebookDir, res.revisionId, merged);
                if (!saved.ok) {
                  translationWarning = saved.warning;
                }
              }
            }
          }
        } else if (hasExplicit) {
          if (notebookDir === null) {
            translationWarning = "display_translations_storage_unavailable";
          } else {
            const saved = saveDisplayTranslations(notebookDir, res.revisionId, cliTranslations);
            if (!saved.ok) {
              translationWarning = saved.warning;
            }
          }
        }
      }

      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "proposals.confirm",
        workspace: realWs,
        principal,
        outcome: "applied",
        claimKey: proposal.claimKey,
        targetRevisionId: proposal.revisionId,
        revisionId: res.revisionId,
        agentMarkers: [],
      });
      return {
        exitCode: 0,
        stdout: formatJsonStdout({
          ...plan,
          applied: true,
          revisionId: res.revisionId,
          ...(translationWarning !== undefined ? { translationWarning } : {}),
        }),
        stderr: "",
      };
    } catch {
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "proposals.confirm",
        workspace: realWs,
        principal,
        outcome: "failed",
        claimKey: proposal.claimKey,
        targetRevisionId: proposal.revisionId,
        revisionId: null,
        agentMarkers: [],
      });
      return rejectResult("proposals.confirm", "write_failed");
    }
  });
}

export function runProposalsRejectCommand(input: ProposalsRejectCommandInput): CliCommandOutput {
  const { lsHome, forbiddenRoots, nowMs } = resolveStorageContext(input);

  // P-4 steps 1..4
  const realWs = validateWorkspace(input.workspace);
  if (realWs === null) return rejectResult("proposals.reject", "workspace_invalid");

  const principal = validatePrincipal(input.principal);
  if (principal === null) return rejectResult("proposals.reject", "principal_invalid");

  const id = validateIdentifier(input.id);
  if (id === null) return rejectResult("proposals.reject", "id_invalid");

  const reason = validateTrimmedText(input.reason, 500);
  if (reason === null) return rejectResult("proposals.reject", "reason_invalid");

  const storageConfig = { root: lsHome, forbiddenRoots };
  const ns = workspaceProjectNamespace(realWs);
  const trustedRoot = trustedStorageRoot(storageConfig, realWs);

  return withLearningStorage(storageConfig, () => {
    // P-4 step 5: G-3 status check.
    const wsCheck = inspectWorkspaceForWrite({
      realWs,
      principal,
      nowMs,
      allowBlank: false,
      revokedError: "grant_revoked",
      collectProposals: true,
    });
    if (!wsCheck.ok) {
      return rejectResult("proposals.reject", wsCheck.error);
    }

    // P-4 step 6: Target must be an open proposal.
    const proposal = (wsCheck.openProposals ?? []).find((p) => p.revisionId === id);
    if (proposal === undefined) {
      return rejectResult("proposals.reject", "proposal_not_open");
    }

    const plan = {
      action: "proposals.reject" as const,
      applied: false,
      workspace: realWs,
      principal,
      proposal,
      reason,
    };

    if (!input.apply) {
      return { exitCode: 0, stdout: formatJsonStdout(plan), stderr: "" };
    }

    const prompt = buildConfirmationPrompt("proposals.reject", [
      ["workspace", realWs],
      ["principal", principal],
      ["proposal", proposal.revisionId],
      ["key", proposal.claimKey],
      ["summary", proposal.summary],
      ["reason", reason],
    ]);
    const gate = runConfirmationGate({
      action: "proposals.reject",
      env: input.env,
      confirm: input.confirm,
      prompt,
      trustedRoot,
      ns,
      nowMs,
      workspace: realWs,
      principal,
      claimKey: proposal.claimKey,
      targetRevisionId: proposal.revisionId,
    });
    if (!gate.ok) {
      return gate.output;
    }

    const ts = new Date(nowMs).toISOString();
    try {
      const caps = createTrustedHostCapabilities({
        workspace: realWs,
        authenticatedPrincipal: principal,
        now: () => nowMs,
      });
      const res = caps.userTurn.rejectProposal({
        eventId: makeCliEventId("reject"),
        targetProposalRevisionId: proposal.revisionId,
        rejectedReason: reason,
      });
      if (!res.accepted) {
        writeCliAuditRecord(trustedRoot, ns, {
          ts,
          action: "proposals.reject",
          workspace: realWs,
          principal,
          outcome: "failed",
          claimKey: proposal.claimKey,
          targetRevisionId: proposal.revisionId,
          revisionId: null,
          agentMarkers: [],
        });
        return rejectResult("proposals.reject", "write_rejected", { kernelReason: res.reason });
      }
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "proposals.reject",
        workspace: realWs,
        principal,
        outcome: "applied",
        claimKey: proposal.claimKey,
        targetRevisionId: proposal.revisionId,
        revisionId: res.revisionId,
        agentMarkers: [],
      });
      return {
        exitCode: 0,
        stdout: formatJsonStdout({ ...plan, applied: true, revisionId: res.revisionId }),
        stderr: "",
      };
    } catch {
      writeCliAuditRecord(trustedRoot, ns, {
        ts,
        action: "proposals.reject",
        workspace: realWs,
        principal,
        outcome: "failed",
        claimKey: proposal.claimKey,
        targetRevisionId: proposal.revisionId,
        revisionId: null,
        agentMarkers: [],
      });
      return rejectResult("proposals.reject", "write_failed");
    }
  });
}

// ---- §2 G-9 history ---------------------------------------------------------------------------

export function runHistoryCommand(input: HistoryCommandInput): CliCommandOutput {
  const { lsHome, forbiddenRoots } = resolveStorageContext(input);

  const realWs = validateWorkspace(input.workspace);
  if (realWs === null) return rejectResult("history", "workspace_invalid");

  const storageConfig = { root: lsHome, forbiddenRoots };
  return withLearningStorage(storageConfig, () => {
    const trustedRoot = trustedStorageRoot(storageConfig, realWs);
    if (trustedRoot === null) return rejectResult("history", "storage_root_invalid");

    const ns = workspaceProjectNamespace(realWs);
    const logsDir = join(trustedRoot, "logs");
    const auditLog = join(logsDir, `cli-${ns}.jsonl`);

    const emptyHistory = (): CliCommandOutput => ({
      exitCode: 0,
      stdout: formatJsonStdout({
        action: "history",
        workspace: realWs,
        auditLog,
        entries: [],
      }),
      stderr: "",
    });

    let rawText: string | null = null;
    let fd: number | null = null;
    try {
      const rootStat = lstatSync(trustedRoot);
      if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
        return emptyHistory();
      }
      const logsStat = lstatSync(logsDir);
      if (logsStat.isSymbolicLink() || !logsStat.isDirectory()) {
        return emptyHistory();
      }
      const st = lstatSync(auditLog);
      if (st.isSymbolicLink() || !st.isFile()) {
        return emptyHistory();
      }
      fd = openSync(auditLog, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
      rawText = readFileSync(fd, "utf8");
    } catch (err) {
      const code = (err as { readonly code?: unknown } | null)?.code;
      if (code === "ENOENT" || code === "ELOOP") {
        return emptyHistory();
      }
      return rejectResult("history", "storage_unavailable");
    } finally {
      if (fd !== null) {
        try {
          closeSync(fd);
        } catch {
          // Ignore close errors.
        }
      }
    }

    const lines = rawText.split("\n");
    const matched: Record<string, unknown>[] = [];
    for (let i = 0; i < lines.length; i += 1) {
      const rawLine = lines[i]!;
      const trimmed = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
      if (trimmed.trim().length === 0) {
        continue;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        continue;
      }
      if (!isPlainObject(parsed) || parsed.workspace !== realWs) {
        continue;
      }
      matched.push(parsed);
    }

    const tail = matched.slice(-input.limit).reverse();
    return {
      exitCode: 0,
      stdout: formatJsonStdout({
        action: "history",
        workspace: realWs,
        auditLog,
        entries: tail,
      }),
      stderr: "",
    };
  });
}
