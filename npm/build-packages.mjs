#!/usr/bin/env node
// Generates the single pure-JS learning-scientist npm package carrying dist/cli.mjs.

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

function parseArgs(argv) {
  let jsPath;
  let outDir;
  let i = 0;
  while (i < argv.length) {
    const flag = argv[i];
    if (flag === "--js" && i + 1 < argv.length && jsPath === undefined) {
      jsPath = argv[i + 1];
      i += 2;
      continue;
    }
    if (flag === "--out" && i + 1 < argv.length && outDir === undefined) {
      outDir = argv[i + 1];
      i += 2;
      continue;
    }
    return null;
  }
  if (!jsPath || !outDir) {
    return null;
  }
  return {
    jsPath: resolve(jsPath),
    outDir: resolve(outDir),
  };
}

function copyIfExists(src, dst) {
  if (existsSync(src)) {
    copyFileSync(src, dst);
  }
}

function isRegularFile(filePath) {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function main() {
  const parsed = parseArgs(process.argv.slice(2));
  if (!parsed) {
    process.stderr.write("usage: node npm/build-packages.mjs --js <cli.mjs> --out <dir>\n");
    process.exit(2);
  }

  const npmDir = dirname(fileURLToPath(import.meta.url));
  const ossRootDir = resolve(npmDir, "..");
  const mainSrcDir = join(npmDir, "learning-scientist");
  const mainPkgSrc = JSON.parse(readFileSync(join(mainSrcDir, "package.json"), "utf8"));
  const version = mainPkgSrc.version;
  if (typeof version !== "string" || version.length === 0) {
    process.stderr.write("build-packages.mjs: invalid version in npm/learning-scientist/package.json\n");
    process.exit(1);
  }

  if (!isRegularFile(parsed.jsPath)) {
    process.stderr.write(`build-packages.mjs: missing JS bundle ${parsed.jsPath}\n`);
    process.exit(1);
  }

  mkdirSync(parsed.outDir, { recursive: true });

  // Build main package (zero dependencies, never includes scripts).
  const mainOutDir = join(parsed.outDir, "learning-scientist");
  const mainBinOutDir = join(mainOutDir, "bin");
  const mainDistOutDir = join(mainOutDir, "dist");
  mkdirSync(mainBinOutDir, { recursive: true });
  mkdirSync(mainDistOutDir, { recursive: true });

  const mainPkgOut = {
    name: mainPkgSrc.name,
    version,
    description: mainPkgSrc.description,
    license: mainPkgSrc.license,
    bin: mainPkgSrc.bin,
    files: mainPkgSrc.files,
    engines: mainPkgSrc.engines,
  };
  writeFileSync(
    join(mainOutDir, "package.json"),
    `${JSON.stringify(mainPkgOut, null, 2)}\n`,
    "utf8",
  );

  const dstLauncher = join(mainBinOutDir, "learning-scientist.cjs");
  copyFileSync(join(mainSrcDir, "bin", "learning-scientist.cjs"), dstLauncher);
  if (process.platform !== "win32") {
    chmodSync(dstLauncher, 0o755);
  }
  copyFileSync(parsed.jsPath, join(mainDistOutDir, "cli.mjs"));
  copyFileSync(join(mainSrcDir, "README.md"), join(mainOutDir, "README.md"));
  copyIfExists(join(ossRootDir, "LICENSE"), join(mainOutDir, "LICENSE"));
  copyIfExists(join(ossRootDir, "NOTICE"), join(mainOutDir, "NOTICE"));
}

main();
