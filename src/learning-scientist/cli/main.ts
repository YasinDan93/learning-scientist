// r11 O1 unified learning-scientist CLI entry point (Spec §1 C-1..C-5, §7 B-2).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { lstatSync, readFileSync, readSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runAgyHookEntry } from "../host/agy/hook-entry.ts";
import {
  AGY_VERSION_MATRIX_REVISION,
  SUPPORTED_AGY_VERSIONS,
} from "../host/agy/version-matrix.ts";
import { runClaudeHookEntry } from "../host/claude-code/hook-entry.ts";
import {
  CLAUDE_CODE_VERSION_MATRIX_REVISION,
  SUPPORTED_CLAUDE_CODE_VERSIONS,
} from "../host/claude-code/version-matrix.ts";
import { runCodexHookEntry } from "../host/codex/hook-entry.ts";
import {
  CODEX_VERSION_MATRIX_REVISION,
  SUPPORTED_CODEX_CLI_VERSIONS,
} from "../host/codex/version-matrix.ts";
import { runOpencodeHookEntry } from "../host/opencode/hook-entry.ts";
import { runLearningMcpBin } from "../mcp/bin.ts";
import { runStorageMigrationCli } from "../session/storage-migration.ts";
import { runDoctorCommand } from "./doctor.ts";
import { runInstallCommand, runInstallMcpCommand, runUninstallCommand } from "./install.ts";
import {
  runHistoryCommand,
  runProposalsConfirmCommand,
  runProposalsListCommand,
  runProposalsRejectCommand,
  runRememberCommand,
  runRevokeCommand,
  type ConfirmFn,
} from "./memory.ts";
import {
  isSupportedHost,
  resolveLearningHome,
  resolveUserHome,
  SUPPORTED_HOSTS,
  type SupportedHost,
} from "./paths.ts";
import { runSetupCommand } from "./setup.ts";
import { runRecallCommand } from "./recall.ts";
import {
  runReviewConfirmCommand,
  runReviewCorrectCommand,
  runReviewRejectCommand,
  runReviewSummaryCommand,
  runReviewUndoCommand,
} from "./review.ts";
import {
  runSelfInstallCommand,
  runUpdateCommand,
} from "./self-update.ts";
import {
  DEFAULT_AGY_STATE_MAX_AGE_DAYS,
  DEFAULT_AUDIT_MAX_BYTES,
  MIN_AGY_STATE_MAX_AGE_DAYS,
  MIN_AUDIT_MAX_BYTES,
  runTrimCommand,
} from "./trim.ts";
import { runUiCliForeground } from "../ui/server.ts";

export const LEARNING_SCIENTIST_VERSION = "0.10.0";

export interface LearningScientistCliInput {
  readonly argv: readonly string[];
  readonly stdinText?: string;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd?: string;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly confirm?: ConfirmFn;
  readonly platform?: string;
  readonly selfPath?: string;
}

export interface LearningScientistCliResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

const USAGE_TEXT = [
  "usage: learning-scientist <command> [options]",
  "  version | --version",
  "  update",
  "  self-install",
  "  hook <claude-code|codex|agy|opencode> [hook-args...]",
  "  setup [--workspace <W>] [--principal <P>] [--host <H1,H2|all>] [--bin <B>] [--apply]",
  "  install --host <H> --workspace <W> --principal <P> [--host-version <V>] [--agy-data-dir <D>] [--bin <B>] [--apply]",
  "  install --host mcp --workspace <W> --principal <P> [--bin <B>] [--apply]",
  "  uninstall --host <H> --workspace <W> [--apply]",
  "  doctor [--host <H> --workspace <W>]",
  "  trim [--audit-max-bytes <N>] [--agy-state-max-age-days <D>] [--apply]",
  "  remember --workspace <W> --principal <P> --key <K> --summary <S> [--summary-zh-CN <S>] [--summary-zh-TW <S>] [--conditions <C>] [--tags <T>] [--in-workspace] [--apply]",
  "  revoke --workspace <W> --principal <P> [--apply]",
  "  proposals list --workspace <W>",
  "  proposals confirm --workspace <W> --principal <P> --id <ID> [--summary <S>] [--summary-zh-CN <S>] [--summary-zh-TW <S>] [--conditions <C>] [--apply]",
  "  proposals reject --workspace <W> --principal <P> --id <ID> --reason <R> [--apply]",
  "  review --workspace <W> [--principal <P>] [--text]",
  "  review confirm --workspace <W> --principal <P> --id <ID> [--apply]",
  "  review reject --workspace <W> --principal <P> --id <ID> --reason <R> [--apply]",
  "  review correct --workspace <W> --principal <P> --id <ID> --field <F> --text <T> --reason <R> [--apply]",
  "  review undo --workspace <W> --principal <P> --run <RUN> [--apply]",
  "  history --workspace <W> [--limit <N>]",
  "  recall --workspace <W> --principal <P> [--query <Q>] [--tags <T>] [--expand <K>]",
  "  ui [--port <N>] [--no-open]",
  "  mcp --config <path> [--workspace <path>]",
  "  migrate --workspace <path>",
].join("\n") + "\n";

function usageError(): LearningScientistCliResult {
  return { exitCode: 2, stdout: "", stderr: USAGE_TEXT };
}

export function versionText(): string {
  return [
    `learning-scientist ${LEARNING_SCIENTIST_VERSION}`,
    `claude-code ${CLAUDE_CODE_VERSION_MATRIX_REVISION}: ${SUPPORTED_CLAUDE_CODE_VERSIONS.join(", ")}`,
    `codex ${CODEX_VERSION_MATRIX_REVISION}: ${SUPPORTED_CODEX_CLI_VERSIONS.join(", ")}`,
    `agy ${AGY_VERSION_MATRIX_REVISION}: ${SUPPORTED_AGY_VERSIONS.join(", ")}`,
  ].join("\n") + "\n";
}

function parseStrictDecimalInt(raw: string): number | null {
  if (raw.length === 0) {
    return null;
  }
  for (let i = 0; i < raw.length; i += 1) {
    const code = raw.charCodeAt(i);
    if (code < 0x30 || code > 0x39) {
      return null;
    }
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value)) {
    return null;
  }
  return value;
}

function parseFlags(
  args: readonly string[],
  valueFlags: ReadonlySet<string>,
  boolFlags: ReadonlySet<string>,
): { readonly values: Map<string, string>; readonly bools: Set<string> } | null {
  const values = new Map<string, string>();
  const bools = new Set<string>();
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (boolFlags.has(arg)) {
      if (bools.has(arg)) {
        return null;
      }
      bools.add(arg);
      i += 1;
      continue;
    }
    if (valueFlags.has(arg)) {
      if (values.has(arg) || i + 1 >= args.length) {
        return null;
      }
      const val = args[i + 1]!;
      values.set(arg, val);
      i += 2;
      continue;
    }
    return null;
  }
  return { values, bools };
}

function dispatchHook(
  host: SupportedHost,
  hookArgv: readonly string[],
  input: LearningScientistCliInput,
): LearningScientistCliResult {
  const fallbackStdout = host === "agy" ? "{}" : "";
  try {
    const common = {
      argv: hookArgv,
      stdinText: input.stdinText ?? "",
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    };
    if (host === "claude-code") {
      const res = runClaudeHookEntry(common);
      return { exitCode: 0, stdout: res.stdout, stderr: "" };
    }
    if (host === "codex") {
      const res = runCodexHookEntry(common);
      return { exitCode: 0, stdout: res.stdout, stderr: "" };
    }
    if (host === "opencode") {
      const res = runOpencodeHookEntry(common);
      return { exitCode: 0, stdout: res.stdout, stderr: "" };
    }
    const res = runAgyHookEntry(common);
    return {
      exitCode: 0,
      stdout: res.stdout.length > 0 ? res.stdout : "{}",
      stderr: "",
    };
  } catch {
    return { exitCode: 0, stdout: fallbackStdout, stderr: "" };
  }
}

export function runLearningScientistCli(
  input: LearningScientistCliInput,
): LearningScientistCliResult {
  const argv = input.argv;
  if (!Array.isArray(argv) || argv.length === 0) {
    return usageError();
  }

  const cmd = argv[0];
  const rest = argv.slice(1);

  if (cmd === "version" || cmd === "--version") {
    if (rest.length > 0) {
      return usageError();
    }
    return { exitCode: 0, stdout: versionText(), stderr: "" };
  }

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    if (rest.length > 0) {
      return usageError();
    }
    return { exitCode: 0, stdout: USAGE_TEXT, stderr: "" };
  }

  if (cmd === "update") {
    if (rest.length > 0) {
      return usageError();
    }
    return runUpdateCommand({
      env: input.env,
      ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "self-install") {
    if (rest.length > 0) {
      return usageError();
    }
    return runSelfInstallCommand({
      currentVersion: LEARNING_SCIENTIST_VERSION,
      ...(input.selfPath !== undefined ? { selfPath: input.selfPath } : {}),
      env: input.env,
      ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "hook") {
    if (rest.length < 1 || !isSupportedHost(rest[0])) {
      return usageError();
    }
    return dispatchHook(rest[0], rest.slice(1), input);
  }

  if (cmd === "setup") {
    const parsed = parseFlags(
      rest,
      new Set(["--workspace", "--principal", "--host", "--bin"]),
      new Set(["--apply"]),
    );
    if (parsed === null) {
      return usageError();
    }
    const workspace = parsed.values.get("--workspace") ?? input.cwd;
    if (workspace === undefined) {
      return usageError();
    }
    const rawHost = parsed.values.get("--host");
    let hosts: readonly SupportedHost[] = SUPPORTED_HOSTS;
    let explicitHosts = false;
    if (rawHost !== undefined && rawHost !== "all") {
      if (rawHost.length === 0) {
        return usageError();
      }
      const parts = rawHost.split(",");
      const picked: SupportedHost[] = [];
      const seen = new Set<SupportedHost>();
      for (let i = 0; i < parts.length; i += 1) {
        const part = parts[i]!;
        if (!isSupportedHost(part)) {
          return usageError();
        }
        if (!seen.has(part)) {
          seen.add(part);
          picked.push(part);
        }
      }
      if (picked.length === 0) {
        return usageError();
      }
      hosts = picked;
      explicitHosts = true;
    }
    return runSetupCommand({
      workspace,
      ...(parsed.values.has("--principal") ? { principal: parsed.values.get("--principal") } : {}),
      hosts,
      explicitHosts,
      ...(parsed.values.has("--bin") ? { bin: parsed.values.get("--bin") } : {}),
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "install") {
    const parsed = parseFlags(
      rest,
      new Set(["--host", "--workspace", "--principal", "--host-version", "--agy-data-dir", "--bin"]),
      new Set(["--apply"]),
    );
    if (parsed === null) {
      return usageError();
    }
    const rawHost = parsed.values.get("--host");
    const workspace = parsed.values.get("--workspace");
    if (rawHost === "mcp") {
      if (
        workspace === undefined ||
        parsed.values.has("--host-version") ||
        parsed.values.has("--agy-data-dir")
      ) {
        return usageError();
      }
      return runInstallMcpCommand({
        workspace,
        ...(parsed.values.has("--principal") ? { principal: parsed.values.get("--principal") } : {}),
        ...(parsed.values.has("--bin") ? { bin: parsed.values.get("--bin") } : {}),
        apply: parsed.bools.has("--apply"),
        env: input.env,
        ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
        ...(input.platform !== undefined ? { platform: input.platform } : {}),
      });
    }
    if (!isSupportedHost(rawHost) || workspace === undefined) {
      return usageError();
    }
    if (rawHost !== "agy" && parsed.values.has("--agy-data-dir")) {
      return usageError();
    }
    return runInstallCommand({
      host: rawHost,
      workspace,
      ...(parsed.values.has("--principal") ? { principal: parsed.values.get("--principal") } : {}),
      ...(parsed.values.has("--host-version") ? { hostVersion: parsed.values.get("--host-version") } : {}),
      ...(parsed.values.has("--agy-data-dir") ? { agyDataDir: parsed.values.get("--agy-data-dir") } : {}),
      ...(parsed.values.has("--bin") ? { bin: parsed.values.get("--bin") } : {}),
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.platform !== undefined ? { platform: input.platform } : {}),
    });
  }

  if (cmd === "uninstall") {
    const parsed = parseFlags(
      rest,
      new Set(["--host", "--workspace"]),
      new Set(["--apply"]),
    );
    if (parsed === null) {
      return usageError();
    }
    const rawHost = parsed.values.get("--host");
    const workspace = parsed.values.get("--workspace");
    if (!isSupportedHost(rawHost) || workspace === undefined) {
      return usageError();
    }
    return runUninstallCommand({
      host: rawHost,
      workspace,
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
  }

  if (cmd === "doctor") {
    const parsed = parseFlags(rest, new Set(["--host", "--workspace"]), new Set());
    if (parsed === null) {
      return usageError();
    }
    const hasHost = parsed.values.has("--host");
    const hasWorkspace = parsed.values.has("--workspace");
    if (hasHost !== hasWorkspace) {
      return usageError();
    }
    if (hasHost) {
      const rawHost = parsed.values.get("--host");
      if (!isSupportedHost(rawHost)) {
        return usageError();
      }
      return runDoctorCommand({
        host: rawHost,
        workspace: parsed.values.get("--workspace")!,
        env: input.env,
        ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
      });
    }
    return runDoctorCommand({
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
  }

  if (cmd === "trim") {
    const parsed = parseFlags(
      rest,
      new Set(["--audit-max-bytes", "--agy-state-max-age-days"]),
      new Set(["--apply"]),
    );
    if (parsed === null) {
      return usageError();
    }
    let auditMaxBytes = DEFAULT_AUDIT_MAX_BYTES;
    if (parsed.values.has("--audit-max-bytes")) {
      const n = parseStrictDecimalInt(parsed.values.get("--audit-max-bytes")!);
      if (n === null || n < MIN_AUDIT_MAX_BYTES) {
        return usageError();
      }
      auditMaxBytes = n;
    }
    let agyStateMaxAgeDays = DEFAULT_AGY_STATE_MAX_AGE_DAYS;
    if (parsed.values.has("--agy-state-max-age-days")) {
      const d = parseStrictDecimalInt(parsed.values.get("--agy-state-max-age-days")!);
      if (d === null || d < MIN_AGY_STATE_MAX_AGE_DAYS) {
        return usageError();
      }
      agyStateMaxAgeDays = d;
    }
    return runTrimCommand({
      auditMaxBytes,
      agyStateMaxAgeDays,
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
  }

  if (cmd === "remember") {
    const parsed = parseFlags(
      rest,
      new Set([
        "--workspace",
        "--principal",
        "--key",
        "--summary",
        "--summary-zh-CN",
        "--summary-zh-TW",
        "--conditions",
        "--tags",
      ]),
      new Set(["--in-workspace", "--apply"]),
    );
    if (parsed === null) {
      return usageError();
    }
    const workspace = parsed.values.get("--workspace");
    const principal = parsed.values.get("--principal");
    const key = parsed.values.get("--key");
    const summary = parsed.values.get("--summary");
    if (
      workspace === undefined ||
      principal === undefined ||
      key === undefined ||
      summary === undefined
    ) {
      return usageError();
    }
    return runRememberCommand({
      workspace,
      principal,
      key,
      summary,
      ...(parsed.values.has("--summary-zh-CN")
        ? { summaryZhCN: parsed.values.get("--summary-zh-CN") }
        : {}),
      ...(parsed.values.has("--summary-zh-TW")
        ? { summaryZhTW: parsed.values.get("--summary-zh-TW") }
        : {}),
      ...(parsed.values.has("--conditions") ? { conditions: parsed.values.get("--conditions") } : {}),
      ...(parsed.values.has("--tags") ? { tags: parsed.values.get("--tags") } : {}),
      inWorkspace: parsed.bools.has("--in-workspace"),
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
    });
  }

  if (cmd === "revoke") {
    const parsed = parseFlags(
      rest,
      new Set(["--workspace", "--principal"]),
      new Set(["--apply"]),
    );
    if (parsed === null) {
      return usageError();
    }
    const workspace = parsed.values.get("--workspace");
    const principal = parsed.values.get("--principal");
    if (workspace === undefined || principal === undefined) {
      return usageError();
    }
    return runRevokeCommand({
      workspace,
      principal,
      apply: parsed.bools.has("--apply"),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
      ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
    });
  }

  if (cmd === "proposals") {
    if (rest.length === 0) {
      return usageError();
    }
    const sub = rest[0];
    const subRest = rest.slice(1);
    if (sub === "list") {
      const parsed = parseFlags(subRest, new Set(["--workspace"]), new Set());
      if (parsed === null) {
        return usageError();
      }
      const workspace = parsed.values.get("--workspace");
      if (workspace === undefined) {
        return usageError();
      }
      return runProposalsListCommand({
        workspace,
        env: input.env,
        ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
      });
    }
    if (sub === "confirm") {
      const parsed = parseFlags(
        subRest,
        new Set([
          "--workspace",
          "--principal",
          "--id",
          "--summary",
          "--summary-zh-CN",
          "--summary-zh-TW",
          "--conditions",
        ]),
        new Set(["--apply"]),
      );
      if (parsed === null) {
        return usageError();
      }
      const workspace = parsed.values.get("--workspace");
      const principal = parsed.values.get("--principal");
      const id = parsed.values.get("--id");
      if (workspace === undefined || principal === undefined || id === undefined) {
        return usageError();
      }
      return runProposalsConfirmCommand({
        workspace,
        principal,
        id,
        ...(parsed.values.has("--summary") ? { summary: parsed.values.get("--summary") } : {}),
        ...(parsed.values.has("--summary-zh-CN")
          ? { summaryZhCN: parsed.values.get("--summary-zh-CN") }
          : {}),
        ...(parsed.values.has("--summary-zh-TW")
          ? { summaryZhTW: parsed.values.get("--summary-zh-TW") }
          : {}),
        ...(parsed.values.has("--conditions") ? { conditions: parsed.values.get("--conditions") } : {}),
        apply: parsed.bools.has("--apply"),
        env: input.env,
        ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
        ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
      });
    }
    if (sub === "reject") {
      const parsed = parseFlags(
        subRest,
        new Set(["--workspace", "--principal", "--id", "--reason"]),
        new Set(["--apply"]),
      );
      if (parsed === null) {
        return usageError();
      }
      const workspace = parsed.values.get("--workspace");
      const principal = parsed.values.get("--principal");
      const id = parsed.values.get("--id");
      const reason = parsed.values.get("--reason");
      if (
        workspace === undefined ||
        principal === undefined ||
        id === undefined ||
        reason === undefined
      ) {
        return usageError();
      }
      return runProposalsRejectCommand({
        workspace,
        principal,
        id,
        reason,
        apply: parsed.bools.has("--apply"),
        env: input.env,
        ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
        ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
      });
    }
    return usageError();
  }

  if (cmd === "review") {
    const first = rest[0];
    if (first === undefined || first.startsWith("--")) {
      const parsed = parseFlags(
        rest,
        new Set(["--workspace", "--principal"]),
        new Set(["--text"]),
      );
      if (parsed === null) {
        return usageError();
      }
      const workspace = parsed.values.get("--workspace");
      if (workspace === undefined) {
        return usageError();
      }
      return runReviewSummaryCommand({
        workspace,
        ...(parsed.values.has("--principal") ? { principal: parsed.values.get("--principal") } : {}),
        text: parsed.bools.has("--text"),
        env: input.env,
        ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
      });
    }
    const sub = first;
    const subRest = rest.slice(1);
    if (sub === "confirm") {
      const parsed = parseFlags(
        subRest,
        new Set(["--workspace", "--principal", "--id"]),
        new Set(["--apply"]),
      );
      if (parsed === null) {
        return usageError();
      }
      const workspace = parsed.values.get("--workspace");
      const principal = parsed.values.get("--principal");
      const id = parsed.values.get("--id");
      if (workspace === undefined || principal === undefined || id === undefined) {
        return usageError();
      }
      return runReviewConfirmCommand({
        workspace,
        principal,
        id,
        apply: parsed.bools.has("--apply"),
        env: input.env,
        ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
        ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
      });
    }
    if (sub === "reject") {
      const parsed = parseFlags(
        subRest,
        new Set(["--workspace", "--principal", "--id", "--reason"]),
        new Set(["--apply"]),
      );
      if (parsed === null) {
        return usageError();
      }
      const workspace = parsed.values.get("--workspace");
      const principal = parsed.values.get("--principal");
      const id = parsed.values.get("--id");
      const reason = parsed.values.get("--reason");
      if (
        workspace === undefined ||
        principal === undefined ||
        id === undefined ||
        reason === undefined
      ) {
        return usageError();
      }
      return runReviewRejectCommand({
        workspace,
        principal,
        id,
        reason,
        apply: parsed.bools.has("--apply"),
        env: input.env,
        ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
        ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
      });
    }
    if (sub === "correct") {
      const parsed = parseFlags(
        subRest,
        new Set(["--workspace", "--principal", "--id", "--field", "--text", "--reason"]),
        new Set(["--apply"]),
      );
      if (parsed === null) {
        return usageError();
      }
      const workspace = parsed.values.get("--workspace");
      const principal = parsed.values.get("--principal");
      const id = parsed.values.get("--id");
      const field = parsed.values.get("--field");
      const text = parsed.values.get("--text");
      const reason = parsed.values.get("--reason");
      if (
        workspace === undefined ||
        principal === undefined ||
        id === undefined ||
        field === undefined ||
        text === undefined ||
        reason === undefined
      ) {
        return usageError();
      }
      return runReviewCorrectCommand({
        workspace,
        principal,
        id,
        field,
        text,
        reason,
        apply: parsed.bools.has("--apply"),
        env: input.env,
        ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
        ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
      });
    }
    if (sub === "undo") {
      const parsed = parseFlags(
        subRest,
        new Set(["--workspace", "--principal", "--run"]),
        new Set(["--apply"]),
      );
      if (parsed === null) {
        return usageError();
      }
      const workspace = parsed.values.get("--workspace");
      const principal = parsed.values.get("--principal");
      const runId = parsed.values.get("--run");
      if (workspace === undefined || principal === undefined || runId === undefined) {
        return usageError();
      }
      return runReviewUndoCommand({
        workspace,
        principal,
        runId,
        apply: parsed.bools.has("--apply"),
        env: input.env,
        ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
        ...(input.now !== undefined ? { now: input.now } : {}),
        ...(input.confirm !== undefined ? { confirm: input.confirm } : {}),
      });
    }
    return usageError();
  }

  if (cmd === "history") {
    const parsed = parseFlags(rest, new Set(["--workspace", "--limit"]), new Set());
    if (parsed === null) {
      return usageError();
    }
    const workspace = parsed.values.get("--workspace");
    if (workspace === undefined) {
      return usageError();
    }
    let limit = 50;
    if (parsed.values.has("--limit")) {
      const n = parseStrictDecimalInt(parsed.values.get("--limit")!);
      if (n === null || n < 1 || n > 1000) {
        return usageError();
      }
      limit = n;
    }
    return runHistoryCommand({
      workspace,
      limit,
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
  }

  if (cmd === "recall") {
    const parsed = parseFlags(
      rest,
      new Set(["--workspace", "--principal", "--query", "--tags", "--expand"]),
      new Set(),
    );
    if (parsed === null) {
      return usageError();
    }
    const workspace = parsed.values.get("--workspace");
    const principal = parsed.values.get("--principal");
    const hasQuery = parsed.values.has("--query");
    const hasTags = parsed.values.has("--tags");
    const hasExpand = parsed.values.has("--expand");
    if (
      workspace === undefined ||
      principal === undefined ||
      (!hasQuery && !hasTags && !hasExpand)
    ) {
      return usageError();
    }
    return runRecallCommand({
      workspace,
      principal,
      ...(hasQuery ? { query: parsed.values.get("--query") } : {}),
      ...(hasTags ? { tags: parsed.values.get("--tags") } : {}),
      ...(hasExpand ? { expand: parsed.values.get("--expand") } : {}),
      env: input.env,
      ...(input.forbiddenRoots !== undefined ? { forbiddenRoots: input.forbiddenRoots } : {}),
      ...(input.now !== undefined ? { now: input.now } : {}),
    });
  }

  return usageError();
}

function readTerminalConfirmationLine(prompt: string): string | null {
  try {
    process.stderr.write(prompt);
    const single = Buffer.alloc(1);
    const bytes: number[] = [];
    const waitView = new Int32Array(new SharedArrayBuffer(4));
    while (bytes.length < 4096) {
      let readCount = 0;
      try {
        readCount = readSync(0, single, 0, 1, null);
      } catch (err) {
        const code = (err as { readonly code?: unknown } | null)?.code;
        if (code === "EINTR") {
          continue;
        }
        if (code === "EAGAIN") {
          Atomics.wait(waitView, 0, 0, 10);
          continue;
        }
        return null;
      }
      if (readCount === 0) {
        if (bytes.length === 0) {
          return null;
        }
        break;
      }
      const b = single[0]!;
      if (b === 0x0a) {
        break;
      }
      bytes.push(b);
    }
    return Buffer.from(bytes).toString("utf8");
  } catch {
    return null;
  }
}

function pathsMatchRealOrResolved(a: string, b: string): boolean {
  const ra = resolve(a);
  const rb = resolve(b);
  if (ra === rb) {
    return true;
  }
  try {
    return realpathSync(ra) === realpathSync(rb);
  } catch {
    return false;
  }
}

function resolveCliProgram(): readonly string[] {
  try {
    const selfFile = fileURLToPath(import.meta.url);
    const isVirtual =
      selfFile.startsWith("/$bunfs/") ||
      selfFile.includes("/$bunfs/") ||
      selfFile.includes("\\$bunfs\\") ||
      selfFile.includes("/~BUN/") ||
      selfFile.includes("\\~BUN\\");
    if (
      !isVirtual &&
      resolve(selfFile) !== resolve(process.execPath) &&
      statSync(selfFile).isFile()
    ) {
      if (process.platform !== "win32") {
        const userHome = resolveUserHome(process.env);
        const lsHome = resolveLearningHome(process.env, userHome);
        if (lsHome.length > 0) {
          const installedJs = join(lsHome, "bin", "cli.mjs");
          const stableLauncher = join(lsHome, "bin", "learning-scientist");
          if (pathsMatchRealOrResolved(selfFile, installedJs)) {
            try {
              const st = lstatSync(stableLauncher);
              if (!st.isSymbolicLink() && st.isFile()) {
                return [stableLauncher];
              }
            } catch {
              // Fall back below if the stable launcher is absent.
            }
          }
        }
        const selfDir = dirname(selfFile);
        if (basename(selfFile) === "cli.mjs" && basename(selfDir) === "bin") {
          const siblingLauncher = join(selfDir, "learning-scientist");
          try {
            const st = lstatSync(siblingLauncher);
            if (!st.isSymbolicLink() && st.isFile()) {
              const head = readFileSync(siblingLauncher, "utf8");
              if (head.startsWith("#!/bin/sh\n# learning-scientist launcher\n")) {
                return [siblingLauncher];
              }
            }
          } catch {
            // Fall back below if sibling launcher is unreadable.
          }
        }
      }
      return [process.execPath, selfFile];
    }
  } catch {
    // Compiled binary or non-file module URL: invoke process.execPath directly.
  }
  return [process.execPath];
}

export function runMainProcess(): void {
  const argv = process.argv.slice(2);
  if (argv[0] === "ui") {
    void runUiCliForeground({
      args: argv.slice(1),
      env: process.env,
      cwd: process.cwd(),
      usageText: USAGE_TEXT,
      program: resolveCliProgram(),
    }).then((code) => {
      process.exitCode = code;
    });
    return;
  }
  if (argv[0] === "mcp") {
    runLearningMcpBin(argv.slice(1));
    return;
  }
  if (argv[0] === "migrate") {
    process.exitCode = runStorageMigrationCli(argv.slice(1));
    return;
  }
  if (argv[0] === "hook" && isSupportedHost(argv[1])) {
    const host = argv[1];
    let stdinText = "";
    try {
      stdinText = readFileSync(0, "utf8");
    } catch {
      stdinText = "";
    }
    const res = runLearningScientistCli({ argv, stdinText, env: process.env });
    try {
      if (res.stdout.length > 0) {
        process.stdout.write(res.stdout);
      } else if (host === "agy") {
        process.stdout.write("{}");
      }
    } catch {
      // C-3: Never write stderr or fail exit code on hook dispatch.
    }
    process.exitCode = 0;
    return;
  }

  const interactiveConfirm =
    process.stdin.isTTY === true && process.stderr.isTTY === true
      ? readTerminalConfirmationLine
      : undefined;
  const res = runLearningScientistCli({
    argv,
    env: process.env,
    cwd: process.cwd(),
    ...(interactiveConfirm !== undefined ? { confirm: interactiveConfirm } : {}),
  });
  if (res.stdout.length > 0) {
    process.stdout.write(res.stdout);
  }
  if (res.stderr.length > 0) {
    process.stderr.write(res.stderr);
  }
  process.exitCode = res.exitCode;
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      process.argv[1].length > 0 &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  runMainProcess();
}
