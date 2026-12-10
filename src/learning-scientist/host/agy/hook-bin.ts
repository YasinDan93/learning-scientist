// r11 H2 AGY hook process wrapper (Spec §6 E-1).
// Always uses default forbidden roots (never overridable).
// Always exits 0 with empty stderr and valid JSON on stdout ("{}" when quiet).
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { readFileSync } from "node:fs";
import { runAgyHookEntry } from "./hook-entry.ts";

export function runAgyHookBin(): void {
  let stdout = "{}";
  try {
    const stdinText = readFileSync(0, "utf8");
    const result = runAgyHookEntry({
      argv: process.argv.slice(2),
      stdinText,
      env: process.env,
    });
    stdout = result.stdout.length > 0 ? result.stdout : "{}";
  } catch {
    stdout = "{}";
  }
  try {
    process.stdout.write(stdout);
  } catch {
    // E-1: Never throw, never write stderr, always exit 0.
  }
  process.exitCode = 0;
}

if (import.meta.main) {
  runAgyHookBin();
}
