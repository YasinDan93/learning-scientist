// r11 O1 disk and log governance command: trim (Spec §5 T-1..T-4).
// Dry-run by default; rotates oversized .jsonl logs and removes stale AGY conversation state files.
// Never follows symlinks. Purely erasable TypeScript (Node & Bun compatible). Zero regex literals.

import { lstatSync, readdirSync, renameSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { CliCommandOutput } from "./install.ts";
import { resolveLearningHome, resolveUserHome } from "./paths.ts";

export const DEFAULT_AUDIT_MAX_BYTES = 5_242_880;
export const MIN_AUDIT_MAX_BYTES = 4096;
export const DEFAULT_AGY_STATE_MAX_AGE_DAYS = 30;
export const MIN_AGY_STATE_MAX_AGE_DAYS = 1;

const MS_PER_DAY = 86_400_000;

export interface TrimCommandInput {
  readonly auditMaxBytes: number;
  readonly agyStateMaxAgeDays: number;
  readonly apply: boolean;
  readonly env: Readonly<Record<string, string | undefined>>;
  readonly now?: () => number;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function runTrimCommand(input: TrimCommandInput): CliCommandOutput {
  const nowMs = input.now ? input.now() : Date.now();
  const userHome = resolveUserHome(input.env);
  const lsHome = resolveLearningHome(input.env, userHome);

  const rotated: string[] = [];
  const removed: string[] = [];

  // T-2: Rotate regular, non-symlink *.jsonl files in <LS_HOME>/logs/ strictly larger than auditMaxBytes.
  const logsDir = join(lsHome, "logs");
  try {
    const logsStat = lstatSync(logsDir);
    if (!logsStat.isSymbolicLink() && logsStat.isDirectory()) {
      const names = readdirSync(logsDir).sort(compareCodeUnit);
      for (let i = 0; i < names.length; i += 1) {
        const name = names[i]!;
        if (!name.endsWith(".jsonl")) {
          continue;
        }
        const fullPath = join(logsDir, name);
        try {
          const st = lstatSync(fullPath);
          if (st.isSymbolicLink() || !st.isFile()) {
            continue;
          }
          if (st.size > input.auditMaxBytes) {
            rotated.push(fullPath);
            if (input.apply) {
              renameSync(fullPath, `${fullPath}.1`);
            }
          }
        } catch {
          // Ignore individual entry stat/rename errors.
        }
      }
    }
  } catch {
    // Missing logs directory is normal.
  }

  // T-3: Remove stale regular, non-symlink agy-conversation-*.json files in real <LS_HOME>/state/agy-*/ dirs.
  const stateRoot = join(lsHome, "state");
  const cutoffMs = nowMs - input.agyStateMaxAgeDays * MS_PER_DAY;
  try {
    const stateStat = lstatSync(stateRoot);
    if (!stateStat.isSymbolicLink() && stateStat.isDirectory()) {
      const subNames = readdirSync(stateRoot).sort(compareCodeUnit);
      for (let i = 0; i < subNames.length; i += 1) {
        const subName = subNames[i]!;
        if (!subName.startsWith("agy-")) {
          continue;
        }
        const subDir = join(stateRoot, subName);
        let subStat: ReturnType<typeof lstatSync>;
        try {
          subStat = lstatSync(subDir);
        } catch {
          continue;
        }
        if (subStat.isSymbolicLink() || !subStat.isDirectory()) {
          continue;
        }
        let entries: string[];
        try {
          entries = readdirSync(subDir).sort(compareCodeUnit);
        } catch {
          continue;
        }
        for (let j = 0; j < entries.length; j += 1) {
          const fileName = entries[j]!;
          if (!fileName.startsWith("agy-conversation-") || !fileName.endsWith(".json")) {
            continue;
          }
          const filePath = join(subDir, fileName);
          try {
            const fStat = lstatSync(filePath);
            if (fStat.isSymbolicLink() || !fStat.isFile()) {
              continue;
            }
            if (fStat.mtimeMs < cutoffMs) {
              removed.push(filePath);
              if (input.apply) {
                unlinkSync(filePath);
              }
            }
          } catch {
            // Ignore individual file errors.
          }
        }
      }
    }
  } catch {
    // Missing state directory is normal.
  }

  rotated.sort(compareCodeUnit);
  removed.sort(compareCodeUnit);

  return {
    exitCode: 0,
    stdout: `${JSON.stringify({ action: "trim", applied: input.apply, rotated, removed }, null, 2)}\n`,
    stderr: "",
  };
}
