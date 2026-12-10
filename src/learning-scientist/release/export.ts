// r11 O1 open-source repository exporter with SHA-256 manifest (Spec §6 X-1..X-4).
// Copies only the explicit allowlist, skips all symlinks, refuses overlapping or non-empty destinations.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { createHash } from "node:crypto";
import {
  copyFileSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  canonicalizeExistingOrParent,
  isEqualOrWithin,
  isNonEmptyAbsolutePath,
} from "../host/codex/trusted-paths.ts";
import { parsePrivateTerms, scanForLeaks, type LeakFinding } from "./leak-scan.ts";

export interface OssExportOptions {
  readonly privateTerms?: readonly string[];
}

export type OssExportResult =
  | { readonly ok: true; readonly files: readonly string[] }
  | { readonly ok: false; readonly reason: "out_invalid" | "out_not_empty" | "source_missing" }
  | {
      readonly ok: false;
      readonly reason: "leak_scan_failed";
      readonly findings: readonly LeakFinding[];
    };

const CLOSURE_FILES: readonly string[] = Object.freeze([
  "src/adapter-contract/contracts.ts",
  "src/adapter-contract/hook-emission.ts",
  "src/adapter-contract/parse-user-prompt-submit.ts",
  "src/adapters/claude-code/user-prompt-submit.ts",
  "src/adapters/codex/user-prompt-submit.ts",
  "src/domain/delivery-snapshot.ts",
  "src/domain/ids.ts",
  "src/shared/canonical-json.ts",
]);

const EXCLUDED_TESTS = new Set<string>([
  "tests/learning-scientist/r11-phase0-coverage.test.ts",
  "tests/learning-scientist/r11-phase0-gates.test.ts",
]);

const REQUIRED_OSS_ROOT_FILES: readonly string[] = Object.freeze([
  "LICENSE",
  "NOTICE",
  "README.md",
  "README.zh-CN.md",
  "README.zh-TW.md",
  "SECURITY.md",
  "CHANGELOG.md",
  "package.json",
  "tsconfig.json",
  ".gitignore",
]);

interface CopyPlanEntry {
  readonly srcPath: string;
  readonly destRel: string;
}

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function collectTreeRegularFiles(
  srcBaseDir: string,
  destRelPrefix: string,
  excludeRelPaths?: ReadonlySet<string>,
): CopyPlanEntry[] | null {
  let rootStat: ReturnType<typeof lstatSync>;
  try {
    rootStat = lstatSync(srcBaseDir);
  } catch {
    return null;
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return null;
  }

  const out: CopyPlanEntry[] = [];
  const walk = (relDir: string): void => {
    const absDir = relDir.length > 0 ? join(srcBaseDir, relDir) : srcBaseDir;
    const names = readdirSync(absDir).sort(compareCodeUnit);
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i]!;
      const relPath = relDir.length > 0 ? `${relDir}/${name}` : name;
      const fullPath = join(absDir, name);
      const st = lstatSync(fullPath);
      if (st.isSymbolicLink()) {
        continue;
      }
      if (st.isDirectory()) {
        walk(relPath);
        continue;
      }
      if (!st.isFile()) {
        continue;
      }
      const destRel = destRelPrefix.length > 0 ? `${destRelPrefix}/${relPath}` : relPath;
      if (excludeRelPaths !== undefined && excludeRelPaths.has(destRel)) {
        continue;
      }
      out.push({ srcPath: fullPath, destRel });
    }
  };

  walk("");
  return out;
}

export function runOssExport(
  repoRoot: string,
  outDir: string,
  options?: OssExportOptions,
): OssExportResult {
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

  let outDirExistedBefore = false;
  try {
    const outStat = lstatSync(outDir);
    if (outStat.isSymbolicLink() || !outStat.isDirectory()) {
      return { ok: false, reason: "out_invalid" };
    }
    if (readdirSync(outDir).length > 0) {
      return { ok: false, reason: "out_not_empty" };
    }
    outDirExistedBefore = true;
  } catch (err) {
    const code = (err as { readonly code?: unknown } | null)?.code;
    if (code !== "ENOENT") {
      return { ok: false, reason: "out_invalid" };
    }
  }

  // Build complete copy plan and validate all allowlist sources before writing.
  const plan: CopyPlanEntry[] = [];

  const lsSrc = collectTreeRegularFiles(
    join(realRepo, "src", "learning-scientist"),
    "src/learning-scientist",
  );
  if (lsSrc === null || lsSrc.length === 0) {
    return { ok: false, reason: "source_missing" };
  }
  plan.push(...lsSrc);

  for (let i = 0; i < CLOSURE_FILES.length; i += 1) {
    const rel = CLOSURE_FILES[i]!;
    const abs = join(realRepo, rel);
    try {
      const st = lstatSync(abs);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { ok: false, reason: "source_missing" };
      }
      plan.push({ srcPath: abs, destRel: rel });
    } catch {
      return { ok: false, reason: "source_missing" };
    }
  }

  const lsTests = collectTreeRegularFiles(
    join(realRepo, "tests", "learning-scientist"),
    "tests/learning-scientist",
    EXCLUDED_TESTS,
  );
  if (lsTests === null || lsTests.length === 0) {
    return { ok: false, reason: "source_missing" };
  }
  plan.push(...lsTests);

  const ossRootDir = join(realRepo, "docs", "learning-scientist", "oss", "root");
  const ossRootFiles = collectTreeRegularFiles(ossRootDir, "");
  if (ossRootFiles === null) {
    return { ok: false, reason: "source_missing" };
  }
  const ossRootSet = new Set(ossRootFiles.map((entry) => entry.destRel));
  for (let i = 0; i < REQUIRED_OSS_ROOT_FILES.length; i += 1) {
    if (!ossRootSet.has(REQUIRED_OSS_ROOT_FILES[i]!)) {
      return { ok: false, reason: "source_missing" };
    }
  }
  plan.push(...ossRootFiles);

  const mcpTemplates = collectTreeRegularFiles(
    join(realRepo, "docs", "learning-scientist", "oss", "templates", "mcp"),
    "templates/mcp",
  );
  if (mcpTemplates === null || mcpTemplates.length === 0) {
    return { ok: false, reason: "source_missing" };
  }
  plan.push(...mcpTemplates);

  plan.sort((a, b) => compareCodeUnit(a.destRel, b.destRel));

  mkdirSync(outDir, { recursive: true });
  const manifestLines: string[] = [];
  const exportedFiles: string[] = [];

  for (let i = 0; i < plan.length; i += 1) {
    const entry = plan[i]!;
    const destAbs = join(outDir, entry.destRel);
    mkdirSync(dirname(destAbs), { recursive: true });
    copyFileSync(entry.srcPath, destAbs);
    const sha = createHash("sha256").update(readFileSync(destAbs)).digest("hex");
    manifestLines.push(`${sha}  ${entry.destRel}`);
    exportedFiles.push(entry.destRel);
  }

  writeFileSync(join(outDir, "MANIFEST.sha256"), `${manifestLines.join("\n")}\n`, "utf8");

  const rawFindings = scanForLeaks(outDir, options?.privateTerms);
  if (rawFindings.length > 0) {
    if (outDirExistedBefore) {
      const entries = readdirSync(outDir);
      for (let i = 0; i < entries.length; i += 1) {
        rmSync(join(outDir, entries[i]!), { recursive: true, force: true });
      }
    } else {
      rmSync(outDir, { recursive: true, force: true });
    }
    const findings: LeakFinding[] = rawFindings.map((f) => ({
      file: f.file,
      category: f.category,
    }));
    return { ok: false, reason: "leak_scan_failed", findings };
  }
  return { ok: true, files: exportedFiles };
}

function runExportCli(): void {
  const argv = process.argv.slice(2);
  let outDir: string | undefined;
  let termsFile: string | undefined;

  if (argv.length === 2 && argv[0] === "--out" && argv[1]!.length > 0) {
    outDir = argv[1]!;
  } else if (
    argv.length === 4 &&
    argv[0] === "--out" &&
    argv[1]!.length > 0 &&
    argv[2] === "--private-terms" &&
    argv[3]!.length > 0
  ) {
    outDir = argv[1]!;
    termsFile = argv[3]!;
  } else {
    process.stderr.write(
      "usage: bun src/learning-scientist/release/export.ts --out <dir> [--private-terms <file>]\n",
    );
    process.exitCode = 2;
    return;
  }

  let privateTerms: readonly string[] | undefined;
  if (termsFile !== undefined) {
    try {
      privateTerms = parsePrivateTerms(readFileSync(termsFile, "utf8"));
    } catch {
      process.stderr.write("learning-scientist export: unable to read private terms file\n");
      process.exitCode = 2;
      return;
    }
  }

  const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
  const res = runOssExport(
    repoRoot,
    outDir,
    privateTerms !== undefined ? { privateTerms } : undefined,
  );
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
  runExportCli();
}
