// 0.9.1 OpenCode zero-dependency plugin templates (1.x and 2.x), ownership check, and metadata inspector.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

export const OPENCODE_PLUGIN_HEADER =
  "// learning-scientist opencode plugin (managed; do not edit)";

export type OpencodePluginApiVersion = 1 | 2;

export interface RenderOpencodePluginInput {
  readonly binPath: string;
  readonly hookConfigPath: string;
  readonly lsHome?: string;
  readonly hostVersion?: string | null;
  readonly apiVersion?: OpencodePluginApiVersion;
}

export function parseOpencodeMajorVersion(raw: string | null | undefined): number | null {
  if (typeof raw !== "string") {
    return null;
  }
  let trimmed = raw.trim();
  if (trimmed.length === 0) {
    return null;
  }
  if (trimmed[0] === "v" || trimmed[0] === "V") {
    trimmed = trimmed.slice(1);
  }
  let end = 0;
  while (end < trimmed.length) {
    const code = trimmed.charCodeAt(end);
    if (code < 0x30 || code > 0x39) {
      break;
    }
    end += 1;
  }
  if (end === 0) {
    return null;
  }
  if (end < trimmed.length) {
    const next = trimmed[end]!;
    if (next !== "." && next !== "-" && next !== "+") {
      return null;
    }
  }
  const parsed = Number.parseInt(trimmed.slice(0, end), 10);
  return Number.isSafeInteger(parsed) ? parsed : null;
}

export function resolveOpencodePluginApiVersion(
  hostVersion?: string | null,
): OpencodePluginApiVersion {
  const major = parseOpencodeMajorVersion(hostVersion);
  if (major !== null && major < 2) {
    return 1;
  }
  return 2;
}

export function hasOpencodePluginOwnershipMarker(rawText: string): boolean {
  const nlIdx = rawText.indexOf("\n");
  const firstLineRaw = nlIdx >= 0 ? rawText.slice(0, nlIdx) : rawText;
  const firstLine = firstLineRaw.endsWith("\r") ? firstLineRaw.slice(0, -1) : firstLineRaw;
  return firstLine === OPENCODE_PLUGIN_HEADER;
}

function parsePluginStringConst(rawText: string, constName: string): string | null {
  const prefix = `const ${constName} = `;
  const lines = rawText.split("\n");
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (!line.startsWith(prefix) || !line.endsWith(";")) {
      continue;
    }
    const rhs = line.slice(prefix.length, -1);
    try {
      const parsed: unknown = JSON.parse(rhs);
      if (typeof parsed === "string" && parsed.length > 0) {
        return parsed;
      }
    } catch {
      return null;
    }
  }
  return null;
}

export function detectOpencodePluginApiVersion(rawText: string): OpencodePluginApiVersion | null {
  const lines = rawText.split("\n");
  let hasV1 = false;
  let hasV2Export = false;
  let hasV2Id = false;
  let hasV2Setup = false;
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i]!;
    const trimmed = (rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine).trim();
    if (
      trimmed.startsWith("export default async function") ||
      trimmed.startsWith("export default function")
    ) {
      hasV1 = true;
    } else if (trimmed.startsWith("export default {")) {
      hasV2Export = true;
    }
    if (trimmed.includes('id: "learning-scientist"')) {
      hasV2Id = true;
    }
    if (trimmed.includes("setup(")) {
      hasV2Setup = true;
    }
  }
  const hasV2 = hasV2Export && hasV2Id && hasV2Setup;
  if (hasV1 && !hasV2) {
    return 1;
  }
  if (hasV2 && !hasV1) {
    return 2;
  }
  return null;
}

export function inspectOpencodePlugin(
  rawText: string,
  expectedConfigPath: string,
): { readonly binPath: string; readonly apiVersion: OpencodePluginApiVersion | null } | null {
  if (!hasOpencodePluginOwnershipMarker(rawText)) {
    return null;
  }
  const configPath = parsePluginStringConst(rawText, "CONFIG");
  const binPath = parsePluginStringConst(rawText, "BIN");
  if (configPath === null || binPath === null || configPath !== expectedConfigPath) {
    return null;
  }
  return { binPath, apiVersion: detectOpencodePluginApiVersion(rawText) };
}

function invokeHookLines(): string[] {
  return [
    "function invokeHook(payload) {",
    "  return new Promise((done) => {",
    "    let settled = false;",
    "    let timer = null;",
    "    const finish = (out) => {",
    "      if (settled) return;",
    "      settled = true;",
    "      if (timer !== null) clearTimeout(timer);",
    "      done(out);",
    "    };",
    "    let child = null;",
    "    try {",
    "      const env = LS_HOME ? { ...process.env, LEARNING_SCIENTIST_HOME: LS_HOME } : process.env;",
    '      child = spawn(BIN, ["hook", "opencode", "--config", CONFIG], {',
    '        stdio: ["pipe", "pipe", "ignore"],',
    "        windowsHide: true,",
    "        env,",
    "      });",
    "    } catch {",
    '      finish("");',
    "      return;",
    "    }",
    "",
    "    timer = setTimeout(() => {",
    '      try { child.kill("SIGKILL"); } catch {}',
    '      finish("");',
    "    }, TIMEOUT_MS);",
    '    if (typeof timer.unref === "function") timer.unref();',
    "",
    "    const chunks = [];",
    "    let totalBytes = 0;",
    "    let exceeded = false;",
    "",
    '    child.on("error", () => finish(""));',
    "    if (child.stdout) {",
    '      child.stdout.on("data", (chunk) => {',
    "        if (settled || exceeded) return;",
    "        const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);",
    "        totalBytes += buf.length;",
    "        if (totalBytes > MAX_STDOUT_BYTES) {",
    "          exceeded = true;",
    '          try { child.kill("SIGKILL"); } catch {}',
    '          finish("");',
    "          return;",
    "        }",
    "        chunks.push(buf);",
    "      });",
    "    }",
    '    child.on("close", (code) => {',
    "      if (exceeded || code !== 0) {",
    '        finish("");',
    "        return;",
    "      }",
    "      try {",
    '        finish(Buffer.concat(chunks).toString("utf8"));',
    "      } catch {",
    '        finish("");',
    "      }",
    "    });",
    "",
    "    try {",
    "      if (child.stdin) {",
    '        child.stdin.on("error", () => {});',
    '        child.stdin.end(JSON.stringify(payload), "utf8");',
    "      }",
    "    } catch {",
    '      try { child.kill("SIGKILL"); } catch {}',
    '      finish("");',
    "    }",
    "  });",
    "}",
  ];
}

function renderOpencodePluginV1(
  binLiteral: string,
  configLiteral: string,
  lsHomeLiteral: string,
): string {
  return [
    OPENCODE_PLUGIN_HEADER,
    'import { spawn } from "node:child_process";',
    'import { randomBytes } from "node:crypto";',
    'import { isAbsolute, resolve } from "node:path";',
    "",
    `const BIN = ${binLiteral};`,
    `const CONFIG = ${configLiteral};`,
    `const LS_HOME = ${lsHomeLiteral};`,
    "const TIMEOUT_MS = 10000;",
    "const MAX_STDOUT_BYTES = 262144;",
    "const MAX_SESSIONS = 256;",
    "",
    ...invokeHookLines(),
    "",
    "export default async function learningScientistPlugin(ctx) {",
    "  try {",
    '    const workspaceDir = ctx && typeof ctx.directory === "string" && ctx.directory.length > 0 ? ctx.directory : null;',
    "    if (!workspaceDir) return {};",
    "    const lastMessageBySession = new Map();",
    "    const rememberTurn = (sessionID, messageID) => {",
    "      lastMessageBySession.delete(sessionID);",
    "      lastMessageBySession.set(sessionID, messageID);",
    "      if (lastMessageBySession.size > MAX_SESSIONS) {",
    "        const oldest = lastMessageBySession.keys().next().value;",
    "        if (oldest !== undefined) lastMessageBySession.delete(oldest);",
    "      }",
    "    };",
    "",
    "    return {",
    '      "chat.message": async (input, output) => {',
    "        try {",
    "          const msg =",
    '            output && typeof output === "object" && output.message && typeof output.message === "object"',
    "              ? output.message",
    "              : null;",
    '          if (msg && msg.role !== undefined && msg.role !== "user") return;',
    "          const sessionID =",
    '            input && typeof input.sessionID === "string" && input.sessionID.length > 0',
    "              ? input.sessionID",
    '              : msg && typeof msg.sessionID === "string" && msg.sessionID.length > 0',
    "                ? msg.sessionID",
    '                : "";',
    "          const rawMessageID =",
    '            msg && typeof msg.id === "string"',
    "              ? msg.id",
    '              : input && typeof input.messageID === "string"',
    "                ? input.messageID",
    '                : "";',
    '          const messageID = rawMessageID.length > 0 && rawMessageID.trim() === rawMessageID ? rawMessageID : "";',
    "          if (!sessionID) return;",
    "          if (!messageID) {",
    "            lastMessageBySession.delete(sessionID);",
    "            return;",
    "          }",
    "          rememberTurn(sessionID, messageID);",
    '          if (!output || typeof output !== "object" || !Array.isArray(output.parts)) return;',
    "",
    "          const textParts = [];",
    "          for (let i = 0; i < output.parts.length; i += 1) {",
    "            const p = output.parts[i];",
    "            if (",
    '              p && typeof p === "object" && p.type === "text" && p.synthetic !== true && typeof p.text === "string"',
    "            ) {",
    "              textParts.push(p.text);",
    "            }",
    "          }",
    "          if (textParts.length === 0) return;",
    '          const prompt = textParts.join("\\n");',
    "",
    "          const raw = await invokeHook({",
    '            event: "chat.message",',
    "            sessionId: sessionID,",
    "            messageId: messageID,",
    "            cwd: workspaceDir,",
    "            prompt,",
    "          });",
    "          if (!raw) return;",
    "          const parsed = JSON.parse(raw);",
    "          if (",
    '            !parsed || typeof parsed !== "object" || typeof parsed.text !== "string" || parsed.text.length === 0',
    "          ) {",
    "            return;",
    "          }",
    "          output.parts.push({",
    '            id: "prt_ls_" + randomBytes(8).toString("hex"),',
    "            sessionID,",
    "            messageID,",
    '            type: "text",',
    "            text: parsed.text,",
    "            synthetic: true,",
    "          });",
    "        } catch {}",
    "      },",
    '      "tool.execute.after": async (input, output) => {',
    "        try {",
    '          if (!input || typeof input !== "object" || input.tool !== "bash") return;',
    '          const sessionID = typeof input.sessionID === "string" ? input.sessionID : "";',
    '          const callID = typeof input.callID === "string" ? input.callID : "";',
    "          const messageID = sessionID ? lastMessageBySession.get(sessionID) : undefined;",
    "          if (!sessionID || !callID || !messageID) return;",
    '          const args = input.args && typeof input.args === "object" ? input.args : null;',
    '          const command = args && typeof args.command === "string" ? args.command : "";',
    "          if (!command.trim()) return;",
    "          const meta =",
    '            output && typeof output === "object" && output.metadata && typeof output.metadata === "object"',
    "              ? output.metadata",
    "              : null;",
    "          const exitCode = meta ? meta.exit : undefined;",
    '          if (typeof exitCode !== "number" || !Number.isInteger(exitCode)) return;',
    "          const outText =",
    '            output && typeof output === "object" && typeof output.output === "string"',
    "              ? output.output",
    '              : meta && typeof meta.output === "string"',
    "                ? meta.output",
    '                : "";',
    "          const rawWorkdir =",
    '            args && typeof args.workdir === "string" && args.workdir.length > 0',
    "              ? args.workdir",
    "              : workspaceDir;",
    "          const cwd = isAbsolute(rawWorkdir) ? rawWorkdir : resolve(workspaceDir, rawWorkdir);",
    "",
    "          await invokeHook({",
    '            event: "tool.execute.after",',
    "            sessionId: sessionID,",
    "            messageId: messageID,",
    "            callId: callID,",
    '            tool: "bash",',
    "            command,",
    "            exitCode,",
    "            output: outText,",
    "            cwd,",
    "          });",
    "        } catch {}",
    "      },",
    "    };",
    "  } catch {",
    "    return {};",
    "  }",
    "}",
    "",
  ].join("\n");
}

function renderOpencodePluginV2(
  binLiteral: string,
  configLiteral: string,
  lsHomeLiteral: string,
): string {
  return [
    OPENCODE_PLUGIN_HEADER,
    'import { spawn } from "node:child_process";',
    'import { isAbsolute, resolve } from "node:path";',
    "",
    `const BIN = ${binLiteral};`,
    `const CONFIG = ${configLiteral};`,
    `const LS_HOME = ${lsHomeLiteral};`,
    "const TIMEOUT_MS = 10000;",
    "const MAX_STDOUT_BYTES = 262144;",
    "const MAX_SESSIONS = 256;",
    "const MAX_SESSION_BYTES = 32768;",
    "const MAX_SEEN_MESSAGES = 1024;",
    "",
    ...invokeHookLines(),
    "",
    "export default {",
    '  id: "learning-scientist",',
    "  async setup(ctx) {",
    "    try {",
    "      const workspaceDir =",
    '        ctx && typeof ctx === "object" && ctx.location && typeof ctx.location === "object" && typeof ctx.location.directory === "string" && ctx.location.directory.length > 0',
    "          ? ctx.location.directory",
    "          : null;",
    "      if (!workspaceDir) return;",
    "      const sessions = new Map();",
    "      const touchSession = (sessionID) => {",
    "        let state = sessions.get(sessionID);",
    "        if (state) {",
    "          sessions.delete(sessionID);",
    "          sessions.set(sessionID, state);",
    "          return state;",
    "        }",
    "        state = { lastMessageId: null, items: [], totalBytes: 0, seenMessageIds: new Set() };",
    "        sessions.set(sessionID, state);",
    "        if (sessions.size > MAX_SESSIONS) {",
    "          const oldest = sessions.keys().next().value;",
    "          if (oldest !== undefined) sessions.delete(oldest);",
    "        }",
    "        return state;",
    "      };",
    "      const removeSlot = (state, slot) => {",
    "        const idx = state.items.indexOf(slot);",
    "        if (idx >= 0) state.items.splice(idx, 1);",
    "      };",
    "      const hasItemMessageId = (state, messageID) => {",
    "        for (let i = 0; i < state.items.length; i += 1) {",
    "          if (state.items[i].messageId === messageID) return true;",
    "        }",
    "        return false;",
    "      };",
    "      const recordDeliveredSlot = (sessionID, state, slot, text) => {",
    "        if (sessions.get(sessionID) !== state) return;",
    '        const bytes = Buffer.byteLength(text, "utf8");',
    "        if (bytes === 0 || bytes > MAX_SESSION_BYTES) {",
    "          removeSlot(state, slot);",
    "          return;",
    "        }",
    "        if (state.items.indexOf(slot) < 0) return;",
    "        sessions.delete(sessionID);",
    "        sessions.set(sessionID, state);",
    "        slot.text = text;",
    "        slot.bytes = bytes;",
    "        state.totalBytes += bytes;",
    "        while (state.totalBytes > MAX_SESSION_BYTES) {",
    "          let dropIdx = -1;",
    "          for (let i = 0; i < state.items.length; i += 1) {",
    "            if (state.items[i].text !== null) {",
    "              dropIdx = i;",
    "              break;",
    "            }",
    "          }",
    "          if (dropIdx < 0) break;",
    "          const dropped = state.items.splice(dropIdx, 1)[0];",
    "          if (dropped) state.totalBytes -= dropped.bytes;",
    "        }",
    "      };",
    "",
    '      if (ctx.session && typeof ctx.session.hook === "function") {',
    '        await ctx.session.hook("prompt", async (e) => {',
    "          let activeState = null;",
    "          let slot = null;",
    '          let activeSessionID = "";',
    "          try {",
    '            if (!e || typeof e !== "object") return;',
    '            const sessionID = typeof e.sessionID === "string" && e.sessionID.length > 0 ? e.sessionID : "";',
    "            if (!sessionID) return;",
    "            activeSessionID = sessionID;",
    '            const rawMessageID = typeof e.messageID === "string" ? e.messageID : "";',
    '            const messageID = rawMessageID.length > 0 && rawMessageID.trim() === rawMessageID ? rawMessageID : "";',
    "            if (!messageID) {",
    "              const existing = sessions.get(sessionID);",
    "              if (existing) existing.lastMessageId = null;",
    "              return;",
    "            }",
    "            const state = touchSession(sessionID);",
    "            if (state.seenMessageIds.has(messageID) || hasItemMessageId(state, messageID)) return;",
    "            state.seenMessageIds.add(messageID);",
    "            if (state.seenMessageIds.size > MAX_SEEN_MESSAGES) {",
    "              const activeIds = new Set();",
    "              for (let i = 0; i < state.items.length; i += 1) {",
    "                activeIds.add(state.items[i].messageId);",
    "              }",
    "              for (const candidate of state.seenMessageIds) {",
    "                if (candidate !== messageID && !activeIds.has(candidate)) {",
    "                  state.seenMessageIds.delete(candidate);",
    "                  break;",
    "                }",
    "              }",
    "            }",
    "            state.lastMessageId = messageID;",
    "            const promptText =",
    '              e.prompt && typeof e.prompt === "object" && typeof e.prompt.text === "string"',
    "                ? e.prompt.text",
    '                : "";',
    "            if (!promptText) return;",
    "            activeState = state;",
    "            slot = { messageId: messageID, text: null, bytes: 0 };",
    "            state.items.push(slot);",
    "            const raw = await invokeHook({",
    '              event: "chat.message",',
    "              sessionId: sessionID,",
    "              messageId: messageID,",
    "              cwd: workspaceDir,",
    "              prompt: promptText,",
    "            });",
    "            if (sessions.get(sessionID) !== state) return;",
    "            if (!raw) {",
    "              removeSlot(state, slot);",
    "              return;",
    "            }",
    "            const parsed = JSON.parse(raw);",
    "            if (",
    '              !parsed || typeof parsed !== "object" || typeof parsed.text !== "string" || parsed.text.length === 0',
    "            ) {",
    "              removeSlot(state, slot);",
    "              return;",
    "            }",
    "            recordDeliveredSlot(sessionID, state, slot, parsed.text);",
    "          } catch {",
    "            if (activeState && slot && sessions.get(activeSessionID) === activeState) {",
    "              removeSlot(activeState, slot);",
    "            }",
    "          }",
    "        });",
    '        await ctx.session.hook("context", async (e) => {',
    "          try {",
    '            if (!e || typeof e !== "object" || !Array.isArray(e.system)) return;',
    '            const sessionID = typeof e.sessionID === "string" && e.sessionID.length > 0 ? e.sessionID : "";',
    "            if (!sessionID) return;",
    "            const state = sessions.get(sessionID);",
    "            if (!state || state.items.length === 0) return;",
    "            sessions.delete(sessionID);",
    "            sessions.set(sessionID, state);",
    "            for (let i = 0; i < state.items.length; i += 1) {",
    "              const item = state.items[i];",
    '              if (item && typeof item.text === "string" && item.text.length > 0) {',
    '                e.system.push({ type: "text", text: item.text });',
    "              }",
    "            }",
    "          } catch {}",
    "        });",
    "      }",
    "",
    '      if (ctx.tool && typeof ctx.tool.hook === "function") {',
    '        await ctx.tool.hook("execute.after", async (e) => {',
    "          try {",
    '            if (!e || typeof e !== "object") return;',
    '            if (e.tool !== "shell" && e.tool !== "bash") return;',
    '            if (e.status !== "completed") return;',
    '            const sessionID = typeof e.sessionID === "string" ? e.sessionID : "";',
    '            const callID = typeof e.id === "string" ? e.id : "";',
    "            const state = sessionID ? sessions.get(sessionID) : undefined;",
    '            const messageID = state && typeof state.lastMessageId === "string" ? state.lastMessageId : "";',
    "            if (!sessionID || !callID || !messageID) return;",
    '            const input = e.input && typeof e.input === "object" ? e.input : null;',
    '            const command = input && typeof input.command === "string" ? input.command : "";',
    "            if (!command.trim()) return;",
    '            const result = e.result && typeof e.result === "object" ? e.result : null;',
    "            if (!result) return;",
    '            const resOut = result.output && typeof result.output === "object" ? result.output : null;',
    '            const resMeta = result.metadata && typeof result.metadata === "object" ? result.metadata : null;',
    '            if (resOut && resOut.status !== undefined && resOut.status !== "completed") return;',
    '            if (resMeta && resMeta.status !== undefined && resMeta.status !== "completed") return;',
    "            const hasNonEmptyStr = (obj, key) =>",
    '              Boolean(obj && typeof obj[key] === "string" && obj[key].length > 0);',
    "            const hasSignalOrTimeout = (obj) =>",
    "              Boolean(",
    "                obj &&",
    '                  ((obj.signal !== undefined && obj.signal !== null && obj.signal !== "" && obj.signal !== false) ||',
    "                    obj.timedOut === true ||",
    "                    obj.timeout === true ||",
    "                    obj.aborted === true ||",
    "                    obj.killed === true),",
    "              );",
    "            const layers = [e, result, resOut, resMeta];",
    "            for (let i = 0; i < layers.length; i += 1) {",
    "              const obj = layers[i];",
    "              if (!obj) continue;",
    '              if (hasNonEmptyStr(obj, "shellID") || hasNonEmptyStr(obj, "shellId")) return;',
    "              if (hasSignalOrTimeout(obj)) return;",
    "            }",
    "            const hasOutExitField = Boolean(resOut && resOut.exitCode !== undefined);",
    "            const outExit = hasOutExitField ? resOut.exitCode : undefined;",
    "            const metaExit = resMeta ? resMeta.exit : undefined;",
    "            const hasMetaExit = metaExit !== undefined && metaExit !== null;",
    "            if (hasOutExitField) {",
    '              if (typeof outExit !== "number" || !Number.isInteger(outExit)) return;',
    "              if (",
    "                hasMetaExit &&",
    '                (typeof metaExit !== "number" || !Number.isInteger(metaExit) || outExit !== metaExit)',
    "              ) {",
    "                return;",
    "              }",
    "            } else {",
    '              if (!hasMetaExit || typeof metaExit !== "number" || !Number.isInteger(metaExit)) return;',
    "            }",
    "            const exitCode = hasOutExitField ? outExit : metaExit;",
    "            const outText =",
    '              resOut && typeof resOut.output === "string"',
    "                ? resOut.output",
    '                : resMeta && typeof resMeta.output === "string"',
    "                  ? resMeta.output",
    '                  : "";',
    "            const rawWorkdir =",
    '              input && typeof input.workdir === "string" && input.workdir.length > 0',
    "                ? input.workdir",
    "                : workspaceDir;",
    "            const cwd = isAbsolute(rawWorkdir) ? rawWorkdir : resolve(workspaceDir, rawWorkdir);",
    "            await invokeHook({",
    '              event: "tool.execute.after",',
    "              sessionId: sessionID,",
    "              messageId: messageID,",
    "              callId: callID,",
    '              tool: "bash",',
    "              command,",
    "              exitCode,",
    "              output: outText,",
    "              cwd,",
    "            });",
    "          } catch {}",
    "        });",
    "      }",
    "    } catch {}",
    "  },",
    "};",
    "",
  ].join("\n");
}

export function renderOpencodePlugin(input: RenderOpencodePluginInput): string {
  const binLiteral = JSON.stringify(input.binPath);
  const configLiteral = JSON.stringify(input.hookConfigPath);
  const lsHomeLiteral =
    typeof input.lsHome === "string" && input.lsHome.length > 0
      ? JSON.stringify(input.lsHome)
      : "null";
  const apiVersion = input.apiVersion ?? resolveOpencodePluginApiVersion(input.hostVersion);
  if (apiVersion === 1) {
    return renderOpencodePluginV1(binLiteral, configLiteral, lsHomeLiteral);
  }
  return renderOpencodePluginV2(binLiteral, configLiteral, lsHomeLiteral);
}
