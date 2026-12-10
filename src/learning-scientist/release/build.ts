// r11 O1 cross-platform single-file binary builder (Spec §7 B-1).
// Uses Bun --compile to produce standalone binaries and SHA256SUMS.
// Purely erasable TypeScript. Zero regex literals. Zero domain vocabulary.

import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LEARNING_SCIENTIST_VERSION } from "../cli/main.ts";
import {
  canonicalizeExistingOrParent,
  isEqualOrWithin,
  isNonEmptyAbsolutePath,
} from "../host/codex/trusted-paths.ts";

export const RELEASE_TARGETS = Object.freeze([
  "darwin-arm64",
  "darwin-x64",
  "linux-x64",
  "linux-arm64",
  "windows-x64",
] as const);

export type ReleaseTarget = (typeof RELEASE_TARGETS)[number];

export type OssBuildResult =
  | { readonly ok: true; readonly artifacts: readonly string[] }
  | { readonly ok: false; readonly reason: "out_invalid" | "out_not_empty" | "target_invalid" }
  | { readonly ok: false; readonly reason: "build_failed"; readonly target: string };

const TARGET_SET = new Set<string>(RELEASE_TARGETS);

export function hostTarget(): ReleaseTarget {
  const plat = process.platform;
  const arch = process.arch;
  if (plat === "darwin" && arch === "arm64") return "darwin-arm64";
  if (plat === "darwin" && arch === "x64") return "darwin-x64";
  if (plat === "linux" && arch === "x64") return "linux-x64";
  if (plat === "linux" && arch === "arm64") return "linux-arm64";
  if (plat === "win32" && arch === "x64") return "windows-x64";
  throw new Error(`unsupported_host_target:${plat}-${arch}`);
}

export function artifactName(target: ReleaseTarget): string {
  const ext = target.startsWith("windows-") ? ".exe" : "";
  return `learning-scientist-${LEARNING_SCIENTIST_VERSION}-${target}${ext}`;
}

export function runOssBuild(
  repoRoot: string,
  outDir: string,
  targets: readonly string[],
  bunPath?: string,
): OssBuildResult {
  if (!isNonEmptyAbsolutePath(outDir)) {
    return { ok: false, reason: "out_invalid" };
  }

  let realRepo: string;
  try {
    realRepo = realpathSync(repoRoot);
    if (!statSync(realRepo).isDirectory()) {
      return { ok: false, reason: "out_invalid" };
    }
  } catch {
    return { ok: false, reason: "out_invalid" };
  }

  const canonicalOut = canonicalizeExistingOrParent(outDir);
  if (
    canonicalOut === null ||
    isEqualOrWithin(canonicalOut, realRepo) ||
    isEqualOrWithin(realRepo, canonicalOut)
  ) {
    return { ok: false, reason: "out_invalid" };
  }

  try {
    const outStat = lstatSync(outDir);
    if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
      return { ok: false, reason: "out_invalid" };
    }
    if (readdirSync(outDir).length > 0) {
      return { ok: false, reason: "out_not_empty" };
    }
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return { ok: false, reason: "out_invalid" };
    }
  }

  if (!Array.isArray(targets) || targets.length === 0) {
    return { ok: false, reason: "target_invalid" };
  }
  const validatedTargets: ReleaseTarget[] = [];
  const seen = new Set<string>();
  for (let i = 0; i < targets.length; i += 1) {
    const t = targets[i]!;
    if (!TARGET_SET.has(t) || seen.has(t)) {
      return { ok: false, reason: "target_invalid" };
    }
    seen.add(t);
    validatedTargets.push(t as ReleaseTarget);
  }

  const entryFile = join(realRepo, "src", "learning-scientist", "cli", "main.ts");
  if (!existsSync(entryFile)) {
    return { ok: false, reason: "out_invalid" };
  }

  mkdirSync(outDir, { recursive: true });
  const bunBin = bunPath !== undefined && bunPath.length > 0 ? bunPath : process.execPath;
  const artifacts: string[] = [];
  const sumLines: string[] = [];

  for (let i = 0; i < validatedTargets.length; i += 1) {
    const target = validatedTargets[i]!;
    const name = artifactName(target);
    const outFile = join(outDir, name);
    const proc = spawnSync(
      bunBin,
      ["build", "--compile", `--target=bun-${target}`, entryFile, "--outfile", outFile],
      { cwd: realRepo, encoding: "utf8" },
    );
    if (proc.status !== 0 || !existsSync(outFile)) {
      return { ok: false, reason: "build_failed", target };
    }
    const sha = createHash("sha256").update(readFileSync(outFile)).digest("hex");
    sumLines.push(`${sha}  ${name}`);
    artifacts.push(name);
  }

  writeFileSync(join(outDir, "SHA256SUMS"), `${sumLines.join("\n")}\n`, "utf8");
  return { ok: true, artifacts };
}

function runBuildCli(): void {
  const argv = process.argv.slice(2);
  let outDir: string | undefined;
  let targetsArg = "host";

  let i = 0;
  while (i < argv.length) {
    const flag = argv[i]!;
    if (flag === "--out" && i + 1 < argv.length && outDir === undefined) {
      outDir = argv[i + 1]!;
      i += 2;
      continue;
    }
    if (flag === "--targets" && i + 1 < argv.length) {
      targetsArg = argv[i + 1]!;
      i += 2;
      continue;
    }
    process.stderr.write(
      "usage: bun src/learning-scientist/release/build.ts --out <dir> [--targets all|host|<t1,t2>]\n",
    );
    process.exitCode = 2;
    return;
  }

  if (outDir === undefined || outDir.length === 0) {
    process.stderr.write(
      "usage: bun src/learning-scientist/release/build.ts --out <dir> [--targets all|host|<t1,t2>]\n",
    );
    process.exitCode = 2;
    return;
  }

  let targets: readonly string[];
  if (targetsArg === "all") {
    targets = [...RELEASE_TARGETS];
  } else if (targetsArg === "host") {
    targets = [hostTarget()];
  } else {
    targets = targetsArg.split(",").filter((s) => s.length > 0);
  }

  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const res = runOssBuild(repoRoot, resolve(outDir), targets);
  process.stdout.write(`${JSON.stringify(res, null, 2)}\n`);
  process.exitCode = res.ok ? 0 : 1;
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      process.argv[1].length > 0 &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  runBuildCli();
}
