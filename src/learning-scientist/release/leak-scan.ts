// r11 O1 open-source leak scanner (Spec §6 L-1..L-3).
// Reports only (category, file); never prints any matched text.
// Secret markers are constructed by concatenation so this source does not match itself.
// Purely erasable TypeScript (Node & Bun compatible). Zero regex literals. Zero domain vocabulary.

import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export type LeakCategory =
  | "symlink"
  | "forbidden_path"
  | "forbidden_extension"
  | "oversize"
  | "secret_marker"
  | "private_term";

export interface LeakFinding {
  readonly file: string;
  readonly category: LeakCategory;
}

const MAX_FILE_BYTES = 2 * 1024 * 1024;

const FORBIDDEN_SEGMENTS = new Set<string>([
  ".git",
  "node_modules",
  "papers",
  "research",
  "private-blind",
  ".learning-scientist",
  "dist",
]);

const FORBIDDEN_EXTENSIONS: readonly string[] = Object.freeze([
  ".gguf",
  ".docx",
  ".pdf",
  ".sqlite",
  ".db",
  ".pb",
  ".pem",
  ".key",
  ".p12",
  ".zip",
]);

// Built by concatenation so the scanner source does not trigger itself (L-2).
const SECRET_MARKERS: readonly string[] = Object.freeze([
  ["-----BEGIN ", "PRIVATE KEY-----"].join(""),
  ["-----BEGIN RSA ", "PRIVATE KEY-----"].join(""),
  ["-----BEGIN EC ", "PRIVATE KEY-----"].join(""),
  ["-----BEGIN OPENSSH ", "PRIVATE KEY-----"].join(""),
  ["-----BEGIN DSA ", "PRIVATE KEY-----"].join(""),
  ["-----BEGIN ENCRYPTED ", "PRIVATE KEY-----"].join(""),
  ["sk-", "ant-"].join(""),
  ["gh", "p_"].join(""),
  ["github_", "pat_"].join(""),
  ["AK", "IA"].join(""),
  ["xo", "xb-"].join(""),
]);

function compareCodeUnit(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

export function parsePrivateTerms(rawText: string): readonly string[] {
  const lines = rawText.split("\n");
  const out: string[] = [];
  for (let i = 0; i < lines.length; i += 1) {
    const trimmed = lines[i]!.trim();
    if (trimmed.length < 3 || trimmed.startsWith("#")) {
      continue;
    }
    out.push(trimmed.toLowerCase());
  }
  return out;
}

function normalizePrivateTerms(terms: readonly string[] | undefined): readonly string[] {
  if (terms === undefined) {
    return [];
  }
  const out: string[] = [];
  for (let i = 0; i < terms.length; i += 1) {
    const trimmed = terms[i]!.trim();
    if (trimmed.length < 3 || trimmed.startsWith("#")) {
      continue;
    }
    out.push(trimmed.toLowerCase());
  }
  return out;
}

function hasForbiddenPathSegment(relPath: string): boolean {
  const segments = relPath.split("/");
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    if (FORBIDDEN_SEGMENTS.has(seg) || seg.startsWith("SUBMISSION")) {
      return true;
    }
  }
  return false;
}

function hasForbiddenExtension(relPath: string): boolean {
  const lower = relPath.toLowerCase();
  for (let i = 0; i < FORBIDDEN_EXTENSIONS.length; i += 1) {
    if (lower.endsWith(FORBIDDEN_EXTENSIONS[i]!)) {
      return true;
    }
  }
  return false;
}

export function containsSecretMarker(content: string): boolean {
  for (let i = 0; i < SECRET_MARKERS.length; i += 1) {
    if (content.includes(SECRET_MARKERS[i]!)) {
      return true;
    }
  }
  return false;
}

function containsPrivateTerm(
  relPathLower: string,
  contentLower: string,
  terms: readonly string[],
): boolean {
  for (let i = 0; i < terms.length; i += 1) {
    const term = terms[i]!;
    if (relPathLower.includes(term) || contentLower.includes(term)) {
      return true;
    }
  }
  return false;
}

export function scanForLeaks(
  root: string,
  privateTerms?: readonly string[],
): LeakFinding[] {
  const normalizedTerms = normalizePrivateTerms(privateTerms);
  const findings: LeakFinding[] = [];

  const walk = (relDir: string): void => {
    const absDir = relDir.length > 0 ? join(root, relDir) : root;
    const names = readdirSync(absDir).sort(compareCodeUnit);
    for (let i = 0; i < names.length; i += 1) {
      const name = names[i]!;
      const relPath = relDir.length > 0 ? `${relDir}/${name}` : name;
      const fullPath = join(absDir, name);
      const st = lstatSync(fullPath);

      if (st.isSymbolicLink()) {
        findings.push({ file: relPath, category: "symlink" });
        continue;
      }
      if (st.isDirectory()) {
        walk(relPath);
        continue;
      }
      if (!st.isFile()) {
        continue;
      }

      // First four categories: at most one finding per file (L-2).
      if (hasForbiddenPathSegment(relPath)) {
        findings.push({ file: relPath, category: "forbidden_path" });
        continue;
      }
      if (hasForbiddenExtension(relPath)) {
        findings.push({ file: relPath, category: "forbidden_extension" });
        continue;
      }
      if (st.size > MAX_FILE_BYTES) {
        findings.push({ file: relPath, category: "oversize" });
        continue;
      }

      // Last two categories may both fire on the same file (L-2).
      const content = readFileSync(fullPath, "utf8");
      if (containsSecretMarker(content)) {
        findings.push({ file: relPath, category: "secret_marker" });
      }
      if (
        normalizedTerms.length > 0 &&
        containsPrivateTerm(relPath.toLowerCase(), content.toLowerCase(), normalizedTerms)
      ) {
        findings.push({ file: relPath, category: "private_term" });
      }
    }
  };

  walk("");
  findings.sort((a, b) => {
    const byFile = compareCodeUnit(a.file, b.file);
    return byFile !== 0 ? byFile : compareCodeUnit(a.category, b.category);
  });
  return findings;
}

function runLeakScanCli(): void {
  const argv = process.argv.slice(2);
  let targetDir: string | undefined;
  let termsFile: string | undefined;

  if (argv.length === 1) {
    targetDir = argv[0];
  } else if (argv.length === 3 && argv[1] === "--private-terms") {
    targetDir = argv[0];
    termsFile = argv[2];
  } else {
    process.stderr.write("usage: bun src/learning-scientist/release/leak-scan.ts <dir> [--private-terms <file>]\n");
    process.exitCode = 2;
    return;
  }

  let terms: readonly string[] | undefined;
  if (termsFile !== undefined) {
    terms = parsePrivateTerms(readFileSync(termsFile, "utf8"));
  }
  const findings = scanForLeaks(targetDir!, terms);
  for (let i = 0; i < findings.length; i += 1) {
    const f = findings[i]!;
    process.stdout.write(`${f.category}\t${f.file}\n`);
  }
  if (findings.length === 0) {
    process.stdout.write("clean\n");
    process.exitCode = 0;
  } else {
    process.stdout.write(`findings ${findings.length}\n`);
    process.exitCode = 1;
  }
}

const isEntryPoint =
  typeof (import.meta as { readonly main?: unknown }).main === "boolean"
    ? (import.meta as { readonly main?: boolean }).main === true
    : typeof process.argv[1] === "string" &&
      process.argv[1].length > 0 &&
      resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isEntryPoint) {
  runLeakScanCli();
}
