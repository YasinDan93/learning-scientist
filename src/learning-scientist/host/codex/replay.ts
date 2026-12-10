// r11 smoke S0 offline hook event replay runner (Spec §6 R-1..R-3).
// Replays recorded hook inputs through runCodexHookEntry without extra privileges or raw stdout leakage.
// Zero regex literals (I-3).

import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import type { WorkspaceObservation } from "../../store/types.ts";
import { runCodexHookEntry, type CodexHookEventName } from "./hook-entry.ts";
import type { TranscriptRetryOptions } from "./tool-event-mapper.ts";

export interface CodexHookReplayInput {
  readonly configPath: string;
  readonly events: readonly string[];
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly forbiddenRoots?: readonly string[];
  readonly now?: () => number;
  readonly transcriptRetry?: TranscriptRetryOptions;
  readonly workspaceObservation?: WorkspaceObservation;
}

export interface CodexHookReplayResultItem {
  readonly index: number;
  readonly event: CodexHookEventName;
  readonly reason: string;
  readonly deliveryId: string | null;
  readonly receiptId: string | null;
  readonly stdoutSha256: string | null;
}

function sha256Utf8(text: string): string {
  return `sha256:${createHash("sha256").update(text, "utf8").digest("hex")}`;
}

export function replayCodexHookEvents(
  input: CodexHookReplayInput,
): CodexHookReplayResultItem[] {
  const results: CodexHookReplayResultItem[] = [];
  for (let i = 0; i < input.events.length; i += 1) {
    const res = runCodexHookEntry({
      argv: ["--config", input.configPath],
      stdinText: input.events[i],
      env: input.env,
      forbiddenRoots: input.forbiddenRoots,
      now: input.now,
      transcriptRetry: input.transcriptRetry,
      workspaceObservation: input.workspaceObservation,
    });
    results.push({
      index: i,
      event: res.event,
      reason: res.reason,
      deliveryId: res.deliveryId,
      receiptId: res.receiptId,
      stdoutSha256: res.stdout.length > 0 ? sha256Utf8(res.stdout) : null,
    });
  }
  return results;
}

function parseReplayCliArgs(
  argv: readonly string[],
): { readonly configPath: string; readonly eventsPath: string } | null {
  if (argv.length !== 4) {
    return null;
  }
  let configPath: string | null = null;
  let eventsPath: string | null = null;
  for (let i = 0; i < argv.length; i += 2) {
    const flag = argv[i];
    const value = argv[i + 1];
    if (typeof value !== "string" || value.length === 0) {
      return null;
    }
    if (flag === "--config") {
      if (configPath !== null) return null;
      configPath = value;
    } else if (flag === "--events") {
      if (eventsPath !== null) return null;
      eventsPath = value;
    } else {
      return null;
    }
  }
  if (configPath === null || eventsPath === null) {
    return null;
  }
  return { configPath, eventsPath };
}

export function runReplayCli(argv: readonly string[]): number {
  const parsed = parseReplayCliArgs(argv);
  if (parsed === null) {
    process.stderr.write("Usage: bun replay.ts --config <absolute-path> --events <file>\n");
    return 1;
  }
  let rawEvents: string;
  try {
    rawEvents = readFileSync(parsed.eventsPath, "utf8");
  } catch {
    process.stderr.write("Usage: bun replay.ts --config <absolute-path> --events <file>\n");
    return 1;
  }
  const events: string[] = [];
  for (const rawLine of rawEvents.split("\n")) {
    const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
    if (line.trim().length > 0) {
      events.push(line);
    }
  }
  const items = replayCodexHookEvents({
    configPath: parsed.configPath,
    events,
    env: process.env,
  });
  for (const item of items) {
    process.stdout.write(`${JSON.stringify(item)}\n`);
  }
  return 0;
}

if (import.meta.main) {
  process.exitCode = runReplayCli(process.argv.slice(2));
}
