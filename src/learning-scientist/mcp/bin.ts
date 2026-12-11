// r11 M-b stdio MCP server CLI entry point (Spec §2 P-1, §4 C-3/C-5).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { isAbsolute, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createLearningMcpServer } from "./server.ts";

interface ParsedCliArgs {
  readonly configPath: string;
  readonly workspace?: string;
}

const USAGE_LINE = "Usage: learning-scientist-mcp --config <path> [--workspace <path>]\n";

export function parseMcpCliArgs(argv: readonly string[]): ParsedCliArgs | null {
  let configPath: string | undefined;
  let workspace: string | undefined;
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (typeof value !== "string" || value.length === 0) return null;
    if (flag === "--config") {
      if (configPath !== undefined) return null;
      configPath = value;
    } else if (flag === "--workspace") {
      if (workspace !== undefined) return null;
      workspace = value;
    } else {
      return null;
    }
  }
  if (configPath === undefined) return null;
  return workspace !== undefined ? { configPath, workspace } : { configPath };
}

export function runLearningMcpBin(argv: readonly string[] = process.argv.slice(2)): void {
  const parsed = parseMcpCliArgs(argv);
  if (parsed === null) {
    process.stderr.write(USAGE_LINE);
    process.exitCode = 2;
    return;
  }
  const server = createLearningMcpServer({
    configPath: parsed.configPath,
    workspace: parsed.workspace !== undefined ? parsed.workspace : process.cwd(),
    env: process.env,
  });
  if (server.state !== "ready") {
    if (server.state === "config_invalid" && !isAbsolute(parsed.configPath)) {
      process.stderr.write(
        `learning-scientist-mcp: config_invalid (--config path must be an absolute path; got "${parsed.configPath}")\n`,
      );
    } else {
      process.stderr.write(`learning-scientist-mcp: ${server.state}\n`);
    }
  }

  let buffer = "";
  const emit = (rawLine: string): void => {
    const clean = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    const response = server.handleLine(clean);
    if (response !== null) process.stdout.write(`${response}\n`);
  };
  process.stdin.setEncoding("utf8");
  process.stdin.on("data", (chunk: string) => {
    buffer += chunk;
    let idx = buffer.indexOf("\n");
    while (idx !== -1) {
      emit(buffer.slice(0, idx));
      buffer = buffer.slice(idx + 1);
      idx = buffer.indexOf("\n");
    }
  });
  process.stdin.on("end", () => {
    if (buffer.length > 0) emit(buffer);
    process.exitCode = 0;
  });
  process.stdin.resume();
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" && resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isEntryPoint) runLearningMcpBin();
