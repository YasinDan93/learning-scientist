// 0.7.0 OpenCode zero-dependency plugin template, ownership check, and metadata inspector.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

export const OPENCODE_PLUGIN_HEADER =
  "// learning-scientist opencode plugin (managed; do not edit)";

export interface RenderOpencodePluginInput {
  readonly binPath: string;
  readonly hookConfigPath: string;
  readonly lsHome?: string;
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

export function inspectOpencodePlugin(
  rawText: string,
  expectedConfigPath: string,
): { readonly binPath: string } | null {
  if (!hasOpencodePluginOwnershipMarker(rawText)) {
    return null;
  }
  const configPath = parsePluginStringConst(rawText, "CONFIG");
  const binPath = parsePluginStringConst(rawText, "BIN");
  if (configPath === null || binPath === null || configPath !== expectedConfigPath) {
    return null;
  }
  return { binPath };
}

export function renderOpencodePlugin(input: RenderOpencodePluginInput): string {
  const binLiteral = JSON.stringify(input.binPath);
  const configLiteral = JSON.stringify(input.hookConfigPath);
  const lsHomeLiteral =
    typeof input.lsHome === "string" && input.lsHome.length > 0
      ? JSON.stringify(input.lsHome)
      : "null";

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
