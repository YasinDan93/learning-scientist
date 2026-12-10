// r11 smoke S0 Codex hook process wrapper (Spec §4 E-1, §2 C-5).
// Usage: bun hook-bin.ts --config <absolute-path>
// Always uses default forbidden roots (never allows env/arg override). Always exits 0 with empty stderr.
// Zero regex literals (I-3).

import { readFileSync } from "node:fs";
import { runCodexHookEntry } from "./hook-entry.ts";

export function runCodexHookBin(): void {
  try {
    const stdinText = readFileSync(0, "utf8");
    const result = runCodexHookEntry({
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
  runCodexHookBin();
}
