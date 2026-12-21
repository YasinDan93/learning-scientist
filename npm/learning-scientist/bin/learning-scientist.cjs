#!/usr/bin/env node
"use strict";

const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");

const MIN_NODE_MAJOR = 22;
const MIN_NODE_MINOR = 18;

function parseNodeVersion(raw) {
  if (typeof raw !== "string" || raw.length === 0) {
    return null;
  }
  const parts = raw.split(".");
  if (parts.length < 2) {
    return null;
  }
  const major = Number(parts[0]);
  const minor = Number(parts[1]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || major < 0 || minor < 0) {
    return null;
  }
  return { major, minor };
}

function isSupportedNodeVersion(raw) {
  const parsed = parseNodeVersion(raw);
  if (!parsed) {
    return false;
  }
  return (
    parsed.major > MIN_NODE_MAJOR ||
    (parsed.major === MIN_NODE_MAJOR && parsed.minor >= MIN_NODE_MINOR)
  );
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

function runWindowsPlatformBinary() {
  const WINDOWS_PACKAGES = {
    "win32:x64": { pkg: "learning-scientist-windows-x64", bin: "bin/learning-scientist.exe" },
  };
  const targetKey = `${process.platform}:${process.arch}`;
  const target = WINDOWS_PACKAGES[targetKey];

  if (!target) {
    process.stderr.write(
      `learning-scientist: unsupported platform ${process.platform} (${process.arch}).\n` +
        "Supported Windows architecture: x64 (learning-scientist-windows-x64).\n",
    );
    process.exit(1);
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
}

function runPosixJsBundle() {
  const nodeVersionRaw = process.versions && typeof process.versions.node === "string"
    ? process.versions.node
    : "";
  if (!isSupportedNodeVersion(nodeVersionRaw)) {
    const current = process.version || (nodeVersionRaw.length > 0 ? `v${nodeVersionRaw}` : "unknown");
    process.stderr.write(
      `learning-scientist: Node.js >=${MIN_NODE_MAJOR}.${MIN_NODE_MINOR} is required (current: ${current}). ` +
        "Upgrade Node.js or download the standalone binary from GitHub Releases.\n",
    );
    process.exit(1);
  }

  const cliPath = path.join(__dirname, "..", "dist", "cli.mjs");
  let cliIsFile = false;
  try {
    cliIsFile = fs.statSync(cliPath).isFile();
  } catch {
    cliIsFile = false;
  }
  if (!cliIsFile) {
    process.stderr.write(
      `learning-scientist: CLI bundle not found at ${cliPath}.\n` +
        "Please reinstall learning-scientist (npm install -g learning-scientist), or download the standalone binary from GitHub Releases.\n",
    );
    process.exit(1);
  }

  const result = spawnSync(
    process.execPath,
    ["--disable-warning=ExperimentalWarning", cliPath, ...process.argv.slice(2)],
    { stdio: "inherit" },
  );
  if (result.error) {
    process.stderr.write(`learning-scientist: failed to start ${cliPath}: ${result.error.message}\n`);
    process.exit(1);
  }
  if (result.signal) {
    process.kill(process.pid, result.signal);
    process.exit(1);
  }
  process.exit(result.status === null ? 1 : result.status);
}

if (process.platform === "win32") {
  runWindowsPlatformBinary();
} else {
  runPosixJsBundle();
}
