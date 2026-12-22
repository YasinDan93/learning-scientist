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

function runJsBundle() {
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

runJsBundle();
