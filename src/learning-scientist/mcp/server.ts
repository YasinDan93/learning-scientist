// r11 M-b standard stdio MCP JSON-RPC 2.0 protocol server (Spec §2 P-2..P-4).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero external dependencies.

import { isAbsolute } from "node:path";
import type { ContainerProcessExecutor } from "../sandbox/container-runner.ts";
import { readNoteLanguages } from "../session/recall-settings.ts";
import {
  defaultForbiddenStorageRoots,
  defaultLearningStorageRoot,
} from "../session/storage-locator.ts";
import {
  bindWorkspace,
  loadLearningMcpConfig,
  type LearningMcpConfig,
  type LearningMcpWorkspaceBinding,
} from "./config.ts";
import {
  executeValidatedToolCall,
  listMcpTools,
  toolErrorResult,
  validateToolCall,
} from "./tools.ts";

export const SERVER_NAME = "learning-scientist-mcp";
export const SERVER_VERSION = "0.10.0";
export const DEFAULT_PROTOCOL_VERSION = "2025-06-18";
export const SUPPORTED_PROTOCOL_VERSIONS = [
  "2025-11-25",
  "2025-06-18",
  "2025-03-26",
  "2024-11-05",
] as const;

const SUPPORTED_VERSION_SET = new Set<string>(SUPPORTED_PROTOCOL_VERSIONS);
const SERVER_INSTRUCTIONS =
  "Call ls_recall at task start. Before processing a batch of instructions, put what you need to look up for each target into queries in a single ls_recall call (up to 8 {query, tags?} items). When any query misses or when using a single query, a tag table is appended so you can retry with tags picked from it. To read full detail, pass every claimKey you need in one call as expandKeys. Recall results already carry trust status. Use ls_propose for unverified proposals.";

export type LearningMcpServerState = "ready" | "config_invalid" | "workspace_not_bound";

export interface LearningMcpServerOptions {
  readonly configPath: string;
  readonly workspace?: string;
  readonly forbiddenRoots?: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
  readonly containerExecutor?: ContainerProcessExecutor;
}

export interface LearningMcpServer {
  readonly state: LearningMcpServerState;
  readonly boundWorkspace: string | null;
  handleLine(line: string): string | null;
}

type JsonRpcId = string | number;

function isPlainObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function isValidRequestId(v: unknown): v is JsonRpcId {
  return typeof v === "string" || (typeof v === "number" && Number.isFinite(v));
}

function jsonRpcResult(id: JsonRpcId, result: unknown): string {
  return JSON.stringify({ jsonrpc: "2.0", id, result });
}

function jsonRpcError(id: JsonRpcId | null, code: number, message: string): string {
  return JSON.stringify({ jsonrpc: "2.0", id, error: { code, message } });
}

function negotiateProtocolVersion(params: unknown): string {
  if (isPlainObject(params) && typeof params.protocolVersion === "string") {
    if (SUPPORTED_VERSION_SET.has(params.protocolVersion)) {
      return params.protocolVersion;
    }
  }
  return DEFAULT_PROTOCOL_VERSION;
}

function resolveEnvUserHome(
  env: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (process.platform === "win32") {
    const winProfile = env.USERPROFILE;
    if (typeof winProfile === "string" && winProfile.length > 0 && isAbsolute(winProfile)) {
      return winProfile;
    }
  }
  const envHome = env.HOME;
  if (typeof envHome === "string" && envHome.length > 0 && isAbsolute(envHome)) {
    return envHome;
  }
  return undefined;
}

export function createLearningMcpServer(options: LearningMcpServerOptions): LearningMcpServer {
  const effectiveEnv = options.env !== undefined ? options.env : process.env;
  const effectiveForbiddenRoots =
    options.forbiddenRoots !== undefined
      ? [...options.forbiddenRoots]
      : [...defaultForbiddenStorageRoots(effectiveEnv)];
  const targetWorkspace = options.workspace !== undefined ? options.workspace : process.cwd();

  let state: LearningMcpServerState = "config_invalid";
  let loadedConfig: LearningMcpConfig | null = null;
  let binding: LearningMcpWorkspaceBinding | null = null;
  let clientName: string | null = null;

  const cfgRes = loadLearningMcpConfig(options.configPath, effectiveForbiddenRoots, effectiveEnv);
  if (cfgRes.ok) {
    loadedConfig = cfgRes.config;
    const matched = bindWorkspace(cfgRes.config, targetWorkspace);
    if (matched !== null) {
      binding = matched;
      state = "ready";
    } else {
      state = "workspace_not_bound";
    }
  }
  const effectiveLsHome =
    loadedConfig !== null && loadedConfig.storageRoot !== undefined
      ? loadedConfig.storageRoot
      : defaultLearningStorageRoot(effectiveEnv, resolveEnvUserHome(effectiveEnv));
  const noteLanguages = readNoteLanguages(effectiveLsHome);

  return {
    state,
    boundWorkspace: binding !== null ? binding.path : null,

    handleLine(line: string): string | null {
      if (typeof line !== "string" || line.trim().length === 0) return null;

      let parsed: unknown;
      try {
        parsed = JSON.parse(line);
      } catch {
        return jsonRpcError(null, -32700, "parse_error");
      }

      if (!isPlainObject(parsed)) {
        return jsonRpcError(null, -32600, "invalid_request");
      }

      const hasId = Object.prototype.hasOwnProperty.call(parsed, "id");
      const validId = hasId && isValidRequestId(parsed.id) ? parsed.id : null;

      if (parsed.jsonrpc !== "2.0" || typeof parsed.method !== "string") {
        return jsonRpcError(validId, -32600, "invalid_request");
      }

      if (!hasId) {
        return null;
      }

      if (validId === null) {
        return jsonRpcError(null, -32600, "invalid_request");
      }

      const method = parsed.method;
      const params = parsed.params;

      if (method === "initialize") {
        if (
          isPlainObject(params) &&
          isPlainObject(params.clientInfo) &&
          typeof params.clientInfo.name === "string"
        ) {
          clientName = params.clientInfo.name;
        } else {
          clientName = null;
        }
        return jsonRpcResult(validId, {
          protocolVersion: negotiateProtocolVersion(params),
          capabilities: { tools: { listChanged: false } },
          serverInfo: { name: SERVER_NAME, version: SERVER_VERSION },
          instructions: SERVER_INSTRUCTIONS,
        });
      }

      if (method === "ping") {
        return jsonRpcResult(validId, {});
      }

      if (method === "tools/list") {
        return jsonRpcResult(validId, {
          tools: listMcpTools(state === "ready" ? binding : null, noteLanguages),
        });
      }

      if (method === "tools/call") {
        if (!isPlainObject(params)) {
          return jsonRpcError(validId, -32602, "invalid_params: params must be an object");
        }
        if (
          params.name === "ls_run_check" &&
          (state !== "ready" || binding === null || !binding.checks || binding.checks.length === 0)
        ) {
          return jsonRpcError(validId, -32602, "invalid_params: unknown tool ls_run_check");
        }
        const validated = validateToolCall(params.name, params.arguments, noteLanguages);
        if (!validated.ok) {
          return jsonRpcError(validId, -32602, validated.message);
        }
        if (state !== "ready" || loadedConfig === null || binding === null) {
          return jsonRpcResult(validId, toolErrorResult(state));
        }
        const isClaudeCode = clientName === "claude-code";
        const toolResult = executeValidatedToolCall(validated.call, {
          config: loadedConfig,
          binding,
          forbiddenRoots: effectiveForbiddenRoots,
          env: effectiveEnv,
          now: options.now,
          containerExecutor: options.containerExecutor,
          ...(isClaudeCode ? { textOnlyRecall: true } : {}),
        });
        if (isClaudeCode && validated.call.name === "ls_recall" && !toolResult.isError) {
          return jsonRpcResult(validId, {
            content: toolResult.content,
            isError: toolResult.isError,
          });
        }
        return jsonRpcResult(validId, toolResult);
      }

      return jsonRpcError(validId, -32601, "method_not_found");
    },
  };
}
