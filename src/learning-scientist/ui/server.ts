// 0.6.0 local read-only HTTP server and CLI foreground runner (Spec §1..§4).
// Uses node:http so both Node.js and Bun can run it with zero external dependencies.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { existsSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { MAX_UI_SETTINGS_BYTES } from "../session/recall-settings.ts";
import {
  buildProjectCommand,
  createUiContext,
  discoverProjects,
  getProjectHealth,
  getProjectNoteDetail,
  getProjectNotes,
  getProjectPending,
  getProjectRecords,
  getProjectReport,
} from "./data.ts";
import { UI_PAGE_HTML } from "./page.ts";
import {
  isAgentEnvironment,
  readUiSettings,
  SETTINGS_TOO_LARGE_ERROR,
  uiSettingsPathFor,
  validateUiSettingsPatch,
  writeUiSettings,
} from "./settings.ts";

export interface StartUiServerOptions {
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly port?: number;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly platform?: string;
  readonly program?: readonly string[];
}

export interface UiServerHandle {
  readonly url: string;
  readonly port: number;
  readonly token: string;
  close(): Promise<void>;
}

const CSP_HEADER =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; connect-src 'self'; img-src data:; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
const MAX_SETTINGS_BODY_BYTES = MAX_UI_SETTINGS_BYTES;

function constantTimeEquals(a: string, b: string): boolean {
  const bufA = Buffer.from(a, "utf8");
  const bufB = Buffer.from(b, "utf8");
  if (bufA.length !== bufB.length) {
    return false;
  }
  return timingSafeEqual(bufA, bufB);
}

function isAllowedHostHeader(rawHost: string | undefined, port: number): boolean {
  if (typeof rawHost !== "string" || rawHost.length === 0) {
    return false;
  }
  const lower = rawHost.trim().toLowerCase();
  return lower === `127.0.0.1:${port}` || lower === `localhost:${port}`;
}

function applySecurityHeaders(res: ServerResponse): void {
  res.setHeader("content-security-policy", CSP_HEADER);
  res.setHeader("cache-control", "no-store");
  res.setHeader("x-content-type-options", "nosniff");
  res.setHeader("referrer-policy", "no-referrer");
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: unknown,
  isHead: boolean,
  extraHeaders?: Readonly<Record<string, string>>,
): void {
  applySecurityHeaders(res);
  res.setHeader("content-type", "application/json; charset=utf-8");
  if (extraHeaders !== undefined) {
    for (const [k, v] of Object.entries(extraHeaders)) {
      res.setHeader(k, v);
    }
  }
  const text = `${JSON.stringify(body)}\n`;
  res.setHeader("content-length", String(Buffer.byteLength(text, "utf8")));
  res.statusCode = status;
  if (isHead) {
    res.end();
  } else {
    res.end(text);
  }
}

function sendHtml(res: ServerResponse, html: string, isHead: boolean): void {
  applySecurityHeaders(res);
  res.setHeader("content-type", "text/html; charset=utf-8");
  res.setHeader("content-length", String(Buffer.byteLength(html, "utf8")));
  res.statusCode = 200;
  if (isHead) {
    res.end();
  } else {
    res.end(html);
  }
}

function safeDecodeSegment(raw: string): string | null {
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

function readRequestBody(req: IncomingMessage, maxBytes: number): Promise<string | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = [];
    let total = 0;
    let tooLarge = false;
    req.on("data", (chunk: Buffer | string) => {
      if (tooLarge) return;
      const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
      total += buf.length;
      if (total > maxBytes) {
        tooLarge = true;
        return;
      }
      chunks.push(buf);
    });
    req.on("end", () => {
      if (tooLarge) {
        resolve(null);
        return;
      }
      resolve(Buffer.concat(chunks).toString("utf8"));
    });
    req.on("error", reject);
  });
}

export interface UiRequestHandlerHandle {
  readonly token: string;
  readonly handle: (req: IncomingMessage, res: ServerResponse) => Promise<void>;
  setPort(port: number): void;
}

export function createUiRequestHandler(
  options: StartUiServerOptions,
): UiRequestHandlerHandle {
  const ctx = createUiContext({
    env: options.env,
    cwd: options.cwd,
    ...(options.forbiddenRoots !== undefined ? { forbiddenRoots: options.forbiddenRoots } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    ...(options.platform !== undefined ? { platform: options.platform } : {}),
    ...(options.program !== undefined ? { program: options.program } : {}),
  });
  const token = randomBytes(24).toString("hex");
  let sessionLastProject: string | null = null;
  let actualPort = options.port ?? 0;

  const handle = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const method = (req.method ?? "GET").toUpperCase();
    const isHead = method === "HEAD";

    // 1. Strict Host validation (127.0.0.1:<port> or localhost:<port>)
    if (!isAllowedHostHeader(req.headers.host, actualPort)) {
      sendJson(res, 403, { error: "forbidden_host" }, isHead);
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? "/", `http://127.0.0.1:${actualPort}`);
    } catch {
      sendJson(res, 400, { error: "bad_request" }, isHead);
      return;
    }

    const pathname = parsedUrl.pathname;

    // 2. Method allowlist: GET/HEAD everywhere, PUT only on /api/settings
    const isSettingsPath = pathname === "/api/settings";
    if (method !== "GET" && method !== "HEAD") {
      if (method === "PUT" && isSettingsPath) {
        // Allowed; continues to token + agent-env checks.
      } else {
        const allow = isSettingsPath ? "GET, HEAD, PUT" : "GET, HEAD";
        sendJson(res, 405, { error: "method_not_allowed" }, false, { allow });
        return;
      }
    }

    // 3. Token check
    if (pathname === "/") {
      const qToken = parsedUrl.searchParams.get("t");
      if (qToken === null || !constantTimeEquals(qToken, token)) {
        sendJson(res, 401, { error: "unauthorized" }, isHead);
        return;
      }
      sendHtml(res, UI_PAGE_HTML, isHead);
      return;
    }

    if (pathname.startsWith("/api/")) {
      const rawHeader = req.headers["x-ls-token"];
      const headerToken = typeof rawHeader === "string" ? rawHeader : "";
      if (headerToken.length === 0 || !constantTimeEquals(headerToken, token)) {
        sendJson(res, 401, { error: "unauthorized" }, isHead);
        return;
      }
    } else {
      const rawHeader = req.headers["x-ls-token"];
      const headerToken = typeof rawHeader === "string" ? rawHeader : "";
      const qToken = parsedUrl.searchParams.get("t") ?? "";
      const authed =
        (headerToken.length > 0 && constantTimeEquals(headerToken, token)) ||
        (qToken.length > 0 && constantTimeEquals(qToken, token));
      if (!authed) {
        sendJson(res, 401, { error: "unauthorized" }, isHead);
        return;
      }
      sendJson(res, 404, { error: "not_found" }, isHead);
      return;
    }

    // 4. API Routes
    if (pathname === "/api/projects") {
      const { projects, currentProject } = discoverProjects(ctx);
      sendJson(res, 200, { projects, currentProject }, isHead);
      return;
    }

    if (pathname === "/api/session") {
      sendJson(
        res,
        200,
        {
          lastProject: sessionLastProject,
          copyableCommands: ctx.copyableCommands,
          program: ctx.program,
        },
        isHead,
      );
      return;
    }

    if (pathname === "/api/settings") {
      if (method === "PUT") {
        if (isAgentEnvironment(ctx.env)) {
          sendJson(res, 403, { error: "agent_environment_detected" }, false);
          return;
        }
        const rawBody = await readRequestBody(req, MAX_SETTINGS_BODY_BYTES);
        if (rawBody === null) {
          sendJson(res, 400, { error: "payload_too_large" }, false);
          return;
        }
        let parsedBody: unknown;
        try {
          parsedBody = JSON.parse(rawBody);
        } catch {
          sendJson(res, 400, { error: "invalid_json" }, false);
          return;
        }
        const validated = validateUiSettingsPatch(parsedBody);
        if (!validated.ok) {
          sendJson(res, 400, { error: validated.error }, false);
          return;
        }
        try {
          const updated = writeUiSettings(ctx.lsHome, validated.patch);
          sendJson(res, 200, updated, false);
        } catch (err) {
          if (err instanceof Error && err.message === SETTINGS_TOO_LARGE_ERROR) {
            sendJson(res, 400, { error: SETTINGS_TOO_LARGE_ERROR }, false);
            return;
          }
          sendJson(res, 500, { error: "settings_write_failed" }, false);
        }
        return;
      }

      const currentSettings = readUiSettings(ctx.lsHome);
      if (
        currentSettings.noteLanguages.length === 0 &&
        !existsSync(uiSettingsPathFor(ctx.lsHome))
      ) {
        const { noteLanguages: _omit, ...legacyDefault } = currentSettings;
        sendJson(res, 200, legacyDefault, isHead);
        return;
      }
      sendJson(res, 200, currentSettings, isHead);
      return;
    }

    const projectPrefix = "/api/projects/";
    if (pathname.startsWith(projectPrefix)) {
      const tail = pathname.slice(projectPrefix.length);
      const segments = tail.split("/");
      if (segments.length < 2 || segments[0]!.length === 0) {
        sendJson(res, 404, { error: "not_found" }, isHead);
        return;
      }
      const projectId = safeDecodeSegment(segments[0]!);
      if (projectId === null || projectId.length === 0) {
        sendJson(res, 404, { error: "project_not_found" }, isHead);
        return;
      }
      const discovered = discoverProjects(ctx);
      const project = discovered.byId.get(projectId);
      if (project === undefined) {
        sendJson(res, 404, { error: "project_not_found" }, isHead);
        return;
      }

      sessionLastProject = project.id;
      const resource = segments[1]!;

      if (resource === "notes" && segments.length === 2) {
        const lang = parsedUrl.searchParams.get("lang");
        const q = parsedUrl.searchParams.get("q");
        sendJson(res, 200, getProjectNotes(ctx, project, lang, q), isHead);
        return;
      }

      if (resource === "notes" && segments.length >= 3) {
        const encodedKey = segments.slice(2).join("/");
        const claimKey = safeDecodeSegment(encodedKey);
        if (claimKey === null || claimKey.length === 0) {
          sendJson(res, 404, { error: "note_not_found" }, isHead);
          return;
        }
        const lang = parsedUrl.searchParams.get("lang");
        const detail = getProjectNoteDetail(ctx, project, claimKey, lang);
        if (detail === null) {
          sendJson(res, 404, { error: "note_not_found" }, isHead);
          return;
        }
        sendJson(res, 200, detail, isHead);
        return;
      }

      if (resource === "records" && segments.length === 2) {
        sendJson(res, 200, getProjectRecords(ctx, project), isHead);
        return;
      }

      if (resource === "pending" && segments.length === 2) {
        const reason = parsedUrl.searchParams.get("reason");
        sendJson(res, 200, getProjectPending(ctx, project, reason), isHead);
        return;
      }

      if (resource === "health" && segments.length === 2) {
        sendJson(res, 200, getProjectHealth(ctx, project), isHead);
        return;
      }

      if (resource === "report" && segments.length === 2) {
        sendJson(res, 200, getProjectReport(ctx, project), isHead);
        return;
      }

      if (resource === "command" && segments.length === 2) {
        const built = buildProjectCommand(ctx, project, parsedUrl.searchParams);
        if (!built.ok) {
          sendJson(res, 400, { error: built.error }, isHead);
          return;
        }
        sendJson(res, 200, { command: built.command, args: built.args }, isHead);
        return;
      }

      sendJson(res, 404, { error: "not_found" }, isHead);
      return;
    }

    sendJson(res, 404, { error: "not_found" }, isHead);
  };

  return {
    token,
    handle,
    setPort(port: number): void {
      actualPort = port;
    },
  };
}

export async function startUiServer(
  options: StartUiServerOptions,
): Promise<UiServerHandle> {
  const requestedPort = options.port ?? 0;
  if (
    !Number.isInteger(requestedPort) ||
    requestedPort < 0 ||
    requestedPort > 65_535
  ) {
    throw new Error("ui.invalid_port");
  }

  const handler = createUiRequestHandler(options);

  const server = createServer((req, res) => {
    handler.handle(req, res).catch(() => {
      if (!res.headersSent) {
        sendJson(res, 500, { error: "internal_error" }, (req.method ?? "").toUpperCase() === "HEAD");
      } else {
        try {
          res.end();
        } catch {
          // Ignore end errors on failed response.
        }
      }
    });
  });

  await new Promise<void>((resolveListen, rejectListen) => {
    server.once("error", rejectListen);
    server.listen(requestedPort, "127.0.0.1", () => {
      server.removeListener("error", rejectListen);
      resolveListen();
    });
  });

  const addr = server.address();
  if (addr === null || typeof addr === "string") {
    server.close();
    throw new Error("ui.bind_failed");
  }
  const actualPort = (addr as AddressInfo).port;
  handler.setPort(actualPort);
  const url = `http://127.0.0.1:${actualPort}/?t=${handler.token}`;

  let closed = false;
  const close = (): Promise<void> => {
    if (closed) {
      return Promise.resolve();
    }
    closed = true;
    return new Promise((resolveClose) => {
      if (typeof server.closeAllConnections === "function") {
        server.closeAllConnections();
      }
      server.close(() => {
        resolveClose();
      });
    });
  };

  return {
    url,
    port: actualPort,
    token: handler.token,
    close,
  };
}

function parseStrictPort(raw: string): number | null {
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
  if (!Number.isSafeInteger(value) || value < 0 || value > 65_535) {
    return null;
  }
  return value;
}

export function parseUiCliArgs(
  args: readonly string[],
): { readonly ok: true; readonly port: number; readonly noOpen: boolean } | { readonly ok: false } {
  let port = 0;
  let seenPort = false;
  let noOpen = false;
  let i = 0;
  while (i < args.length) {
    const arg = args[i]!;
    if (arg === "--no-open") {
      if (noOpen) return { ok: false };
      noOpen = true;
      i += 1;
      continue;
    }
    if (arg === "--port") {
      if (seenPort || i + 1 >= args.length) return { ok: false };
      const parsed = parseStrictPort(args[i + 1]!);
      if (parsed === null) return { ok: false };
      port = parsed;
      seenPort = true;
      i += 2;
      continue;
    }
    return { ok: false };
  }
  return { ok: true, port, noOpen };
}

function openBrowserBestEffort(url: string, platform = process.platform): void {
  try {
    let cmd: string;
    let args: string[];
    if (platform === "darwin") {
      cmd = "open";
      args = [url];
    } else if (platform === "win32") {
      cmd = "cmd";
      args = ["/c", "start", "", url];
    } else {
      cmd = "xdg-open";
      args = [url];
    }
    const child = spawn(cmd, args, {
      detached: true,
      stdio: "ignore",
    });
    child.on("error", () => {
      // Ignore browser launch failures on headless machines.
    });
    child.unref();
  } catch {
    // Ignore browser launch errors.
  }
}

export async function runUiCliForeground(input: {
  readonly args: readonly string[];
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly cwd: string;
  readonly usageText: string;
  readonly program?: readonly string[];
}): Promise<number> {
  const parsed = parseUiCliArgs(input.args);
  if (!parsed.ok) {
    process.stderr.write(input.usageText);
    return 2;
  }

  let handle: UiServerHandle;
  try {
    handle = await startUiServer({
      env: input.env,
      cwd: input.cwd,
      port: parsed.port,
      ...(input.program !== undefined ? { program: input.program } : {}),
    });
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    process.stderr.write(`learning-scientist ui: failed to start (${msg})\n`);
    return 1;
  }

  process.stdout.write(`${handle.url}\n`);
  if (!parsed.noOpen) {
    openBrowserBestEffort(handle.url);
  }

  await new Promise<void>((resolveDone) => {
    let stopping = false;
    const shutdown = (): void => {
      if (stopping) return;
      stopping = true;
      process.removeListener("SIGINT", shutdown);
      process.removeListener("SIGTERM", shutdown);
      handle.close().finally(resolveDone);
    };
    process.on("SIGINT", shutdown);
    process.on("SIGTERM", shutdown);
  });

  return 0;
}
