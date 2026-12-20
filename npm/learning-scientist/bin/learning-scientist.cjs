#!/usr/bin/env node
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const PLATFORM_PACKAGES = {
  "darwin:arm64": { pkg: "learning-scientist-darwin-arm64", bin: "bin/learning-scientist" },
  "darwin:x64": { pkg: "learning-scientist-darwin-x64", bin: "bin/learning-scientist" },
  "linux:arm64": { pkg: "learning-scientist-linux-arm64", bin: "bin/learning-scientist" },
  "linux:x64": { pkg: "learning-scientist-linux-x64", bin: "bin/learning-scientist" },
  "win32:x64": { pkg: "learning-scientist-windows-x64", bin: "bin/learning-scientist.exe" },
};

const targetKey = `${process.platform}:${process.arch}`;
const target = PLATFORM_PACKAGES[targetKey];

if (!target) {
  process.stderr.write(
    `learning-scientist: unsupported platform ${process.platform} (${process.arch}).\n` +
      "Supported platforms: darwin-arm64, darwin-x64, linux-arm64, linux-x64, windows-x64.\n",
  );
  process.exit(1);
}

function readJsonFile(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? parsed
      : null;
  } catch {
    return null;
  }
}

const mainPkgPath = path.join(__dirname, "..", "package.json");
const mainPkg = readJsonFile(mainPkgPath);
if (!mainPkg || typeof mainPkg.version !== "string" || mainPkg.version.length === 0) {
  process.stderr.write(
    `learning-scientist: invalid launcher package metadata at ${mainPkgPath}.\n` +
      "Please reinstall learning-scientist (npm install -g learning-scientist).\n",
  );
  process.exit(1);
}
const expectedVersion = mainPkg.version;

function resolvePlatformPackage(pkgName, binRel) {
  try {
    const pkgJsonPath = require.resolve(`${pkgName}/package.json`);
    const pkgDir = path.dirname(pkgJsonPath);
    return { pkgJsonPath, binPath: path.join(pkgDir, binRel) };
  } catch {
    // Fall through to direct relative lookups.
  }

  const fallbackDirs = [
    path.join(__dirname, "..", "node_modules", pkgName),
    path.join(__dirname, "..", "..", pkgName),
  ];
  for (let i = 0; i < fallbackDirs.length; i += 1) {
    const pkgDir = fallbackDirs[i];
    const pkgJsonPath = path.join(pkgDir, "package.json");
    const binPath = path.join(pkgDir, binRel);
    if (fs.existsSync(pkgJsonPath) || fs.existsSync(binPath)) {
      return { pkgJsonPath, binPath };
    }
  }
  return null;
}

const resolved = resolvePlatformPackage(target.pkg, target.bin);
if (!resolved) {
  process.stderr.write(
    `learning-scientist: platform package "${target.pkg}" is not installed for ${process.platform} (${process.arch}).\n` +
      "Reinstall without --omit=optional (npm install -g learning-scientist), or download the standalone binary from GitHub Releases.\n",
  );
  process.exit(1);
}

const platformPkg = readJsonFile(resolved.pkgJsonPath);
if (!platformPkg) {
  process.stderr.write(
    `learning-scientist: platform package "${target.pkg}" is missing valid package.json at ${resolved.pkgJsonPath}.\n` +
      "Please reinstall learning-scientist (npm install -g learning-scientist).\n",
  );
  process.exit(1);
}

if (platformPkg.name !== target.pkg || platformPkg.version !== expectedVersion) {
  process.stderr.write(
    `learning-scientist: platform package mismatch at ${resolved.pkgJsonPath} ` +
      `(expected ${target.pkg}@${expectedVersion}, found ${String(platformPkg.name)}@${String(platformPkg.version)}).\n` +
      "Please reinstall learning-scientist (npm install -g learning-scientist).\n",
  );
  process.exit(1);
}

let binIsFile = false;
try {
  binIsFile = fs.statSync(resolved.binPath).isFile();
} catch {
  binIsFile = false;
}
if (!binIsFile) {
  process.stderr.write(
    `learning-scientist: platform binary not found at ${resolved.binPath}.\n` +
      "Please reinstall learning-scientist (npm install -g learning-scientist), or download the standalone binary from GitHub Releases.\n",
  );
  process.exit(1);
}

const result = spawnSync(resolved.binPath, process.argv.slice(2), { stdio: "inherit" });
if (result.error) {
  process.stderr.write(`learning-scientist: failed to start ${resolved.binPath}: ${result.error.message}\n`);
  process.exit(1);
}
if (result.signal) {
  process.kill(process.pid, result.signal);
  process.exit(1);
}
process.exit(result.status === null ? 1 : result.status);
