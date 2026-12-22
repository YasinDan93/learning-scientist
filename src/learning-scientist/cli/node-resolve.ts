// Locating a real Node.js for the JS distribution. A standalone (bun --compile) binary must never
// treat itself as node.
import { statSync } from "node:fs";
import { delimiter, join } from "node:path";
import { fileURLToPath } from "node:url";

export function resolveExecutableInPath(
  cmdName: string,
  env: Readonly<Record<string, string | undefined>>,
  platform: string,
): string | null {
  const rawPath =
    platform === "win32"
      ? (env.PATH ?? env.Path ?? "")
      : (env.PATH ?? "");
  if (rawPath.length === 0) {
    return null;
  }
  const sep = platform === "win32" ? ";" : delimiter;
  const dirs = rawPath.split(sep);
  const winExts =
    platform === "win32"
      ? (env.PATHEXT ?? ".COM;.EXE;.BAT;.CMD")
          .split(";")
          .map((e) => e.trim())
          .filter((e) => e.length > 0)
      : [""];

  for (let i = 0; i < dirs.length; i += 1) {
    const dir = dirs[i]!;
    if (dir.length === 0) {
      continue;
    }
    if (platform === "win32") {
      const candidates: string[] = [join(dir, cmdName)];
      for (let j = 0; j < winExts.length; j += 1) {
        candidates.push(join(dir, `${cmdName}${winExts[j]!}`));
      }
      for (let j = 0; j < candidates.length; j += 1) {
        const candidate = candidates[j]!;
        try {
          if (statSync(candidate).isFile()) {
            return candidate;
          }
        } catch {
          // Continue searching.
        }
      }
    } else {
      const candidate = join(dir, cmdName);
      try {
        const st = statSync(candidate);
        if (st.isFile() && (st.mode & 0o111) !== 0) {
          return candidate;
        }
      } catch {
        // Continue searching.
      }
    }
  }
  return null;
}

export function isVirtualBunPath(filePath: string): boolean {
  return (
    filePath.startsWith("/$bunfs/") ||
    filePath.includes("/$bunfs/") ||
    filePath.includes("\\$bunfs\\") ||
    filePath.includes("/~BUN/") ||
    filePath.includes("\\~BUN\\")
  );
}

export function isStandaloneBinary(): boolean {
  try {
    return isVirtualBunPath(fileURLToPath(import.meta.url));
  } catch {
    return isVirtualBunPath(import.meta.url);
  }
}

export function resolveNodeForJs(
  env: Readonly<Record<string, string | undefined>>,
  platform: string,
  standalone?: boolean,
): string | null {
  const isStandalone = standalone !== undefined ? standalone : isStandaloneBinary();
  if (isStandalone) {
    return resolveExecutableInPath("node", env, platform);
  }
  return process.execPath;
}

