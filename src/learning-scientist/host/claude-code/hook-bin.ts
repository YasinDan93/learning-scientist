// r11 H1 Claude Code hook process wrapper (Spec §5 E-1).
// Always uses default forbidden roots (never overridable). Always exits 0 with empty stderr.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { readFileSync } from "node:fs";
import { runClaudeHookEntry } from "./hook-entry.ts";

export function runClaudeHookBin(): void {
  try {
    const stdinText = readFileSync(0, "utf8");
    const result = runClaudeHookEntry({
      argv: process.argv.slice(2),
      stdinText,
      env: process.env,
    });
    if (result.stdout.length > 0) {
      process.stdout.write(result.stdout);
    }
  } catch {
    // E-1: Never throw, never write stderr, always exit 0.
  }
  process.exitCode = 0;
}

if (import.meta.main) {
  runClaudeHookBin();
}
