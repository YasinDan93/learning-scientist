#!/usr/bin/env node
// Generates the Windows platform npm package and the main learning-scientist package
// (carrying dist/cli.mjs for macOS/Linux and optionalDependencies for Windows).

import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const PLATFORMS = [
  { target: "windows-x64", os: "win32", cpu: "x64", ext: ".exe" },
];

function parseArgs(argv) {
  let binariesDir;
  let jsPath;
  let outDir;
  let i = 0;
  while (i < argv.length) {
    const flag = argv[i];
    if (flag === "--binaries" && i + 1 < argv.length && binariesDir === undefined) {
      binariesDir = argv[i + 1];
      i += 2;
      continue;
    }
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
  if (!binariesDir || !jsPath || !outDir) {
    return null;
  }
  return {
    binariesDir: resolve(binariesDir),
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
    process.stderr.write("usage: node npm/build-packages.mjs --binaries <dir> --js <cli.mjs> --out <dir>\n");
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

  // Verify the required platform binary exists before writing output.
  for (const p of PLATFORMS) {
    const srcBin = join(parsed.binariesDir, `learning-scientist-${version}-${p.target}${p.ext}`);
    if (!isRegularFile(srcBin)) {
      process.stderr.write(`build-packages.mjs: missing binary ${srcBin}\n`);
      process.exit(1);
    }
  }

  mkdirSync(parsed.outDir, { recursive: true });

  const optionalDependencies = {};

  for (const p of PLATFORMS) {
    const pkgName = `learning-scientist-${p.target}`;
    optionalDependencies[pkgName] = version;

    const pkgOutDir = join(parsed.outDir, pkgName);
    const binOutDir = join(pkgOutDir, "bin");
    mkdirSync(binOutDir, { recursive: true });

    const srcBin = join(parsed.binariesDir, `learning-scientist-${version}-${p.target}${p.ext}`);
    const binFileName = `learning-scientist${p.ext}`;
    const dstBin = join(binOutDir, binFileName);
    copyFileSync(srcBin, dstBin);
    if (process.platform !== "win32") {
      chmodSync(dstBin, 0o755);
    }

    const platformPkgJson = {
      name: pkgName,
      version,
      description: `Platform binary for learning-scientist (${p.target}).`,
      license: "Apache-2.0",
      os: [p.os],
      cpu: [p.cpu],
      files: [`bin/${binFileName}`, "LICENSE", "NOTICE"],
    };
    writeFileSync(
      join(pkgOutDir, "package.json"),
      `${JSON.stringify(platformPkgJson, null, 2)}\n`,
      "utf8",
    );
    copyIfExists(join(ossRootDir, "LICENSE"), join(pkgOutDir, "LICENSE"));
    copyIfExists(join(ossRootDir, "NOTICE"), join(pkgOutDir, "NOTICE"));
  }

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
    optionalDependencies,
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
