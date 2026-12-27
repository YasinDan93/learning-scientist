// r11 O1 internal test suite (Handoff §4.9).
// Offline, zero external model calls, never runs real hosts, never touches real home configs.
// Secret test markers are assembled by concatenation so OSS leak-scan stays clean on exported tests.

import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { writeBackupFile } from "../../src/learning-scientist/cli/fs-write.ts";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import {
  artifactName,
  hostTarget,
  RELEASE_TARGETS,
  runOssBuild,
} from "../../src/learning-scientist/release/build.ts";
import {
  parsePrivateTerms,
  scanForLeaks,
} from "../../src/learning-scientist/release/leak-scan.ts";
import {
  withLearningStorage,
  workspaceProjectNamespace,
} from "../../src/learning-scientist/session/storage-locator.ts";
import { openWorkspaceKernel } from "../../src/learning-scientist/session/workspace-store.ts";
import { removeDirWithRetry } from "./helpers.ts";

const ROOT = resolve(import.meta.dir, "../..");
const LS = join(ROOT, "src/learning-scientist");
const NOW = Date.UTC(2026, 11, 8, 12, 30, 45);
const CC_V = "2.1.340";
const CX_V = "0.174.0-alpha.17";
const AGY_V = "2.39.0";

const cleanupDirs: string[] = [];
afterEach(() => {
  while (cleanupDirs.length > 0) {
    removeDirWithRetry(cleanupDirs.pop()!);
  }
});

interface TestSandbox {
  readonly root: string;
  readonly home: string;
  readonly ws: string;
  readonly fakeTmp: string;
  readonly lsHome: string;
  readonly ccDir: string;
  readonly cxDir: string;
  readonly agyData: string;
  readonly bin: string;
  readonly env: Record<string, string>;
}

function makeSandbox(tag: string): TestSandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `o1-int-${tag}-`)));
  cleanupDirs.push(root);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const fakeTmp = join(root, "sandbox-tmp");
  const lsHome = join(root, "ls-home");
  const ccDir = join(root, "claude-cfg");
  const cxDir = join(root, "codex-home");
  const agyData = join(root, "agy-data");
  const binDir = join(lsHome, "bin");
  for (const d of [home, ws, fakeTmp, lsHome, ccDir, cxDir, agyData, binDir]) {
    mkdirSync(d, { recursive: true });
  }
  const bin = join(binDir, "learning-scientist");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  const env: Record<string, string> = {
    HOME: home,
    LEARNING_SCIENTIST_HOME: lsHome,
    CLAUDE_CONFIG_DIR: ccDir,
    CODEX_HOME: cxDir,
  };
  return { root, home, ws, fakeTmp, lsHome, ccDir, cxDir, agyData, bin, env };
}

function runCli(
  sb: TestSandbox,
  argv: readonly string[],
  opts: { readonly stdinText?: string; readonly envOver?: Record<string, string | undefined>; readonly nowMs?: number } = {},
) {
  const mergedEnv: Record<string, string | undefined> = { ...sb.env, ...(opts.envOver ?? {}) };
  return runLearningScientistCli({
    argv,
    ...(opts.stdinText !== undefined ? { stdinText: opts.stdinText } : {}),
    env: mergedEnv,
    forbiddenRoots: [sb.fakeTmp],
    now: () => opts.nowMs ?? NOW,
  });
}

function dirSnapshot(root: string): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string): void => {
    for (const name of readdirSync(join(root, rel)).sort()) {
      const r = rel.length > 0 ? `${rel}/${name}` : name;
      const full = join(root, r);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        out[r] = "link";
      } else if (st.isDirectory()) {
        out[r] = "dir";
        walk(r);
      } else {
        out[r] = readFileSync(full, "utf8");
      }
    }
  };
  walk("");
  return out;
}

function seedAndOptionallyRevoke(sb: TestSandbox, principal: string, revoke: boolean): void {
  withLearningStorage({ root: sb.lsHome, forbiddenRoots: [sb.fakeTmp] }, () => {
    const caps = createTrustedHostCapabilities({ workspace: sb.ws, authenticatedPrincipal: principal });
    const res = caps.userTurn.recordUserDecision({
      eventId: "seed-o1",
      claimKey: "release.rule.seed-o1",
      summary: "Always run the release checklist before merging.",
      conditions: "Within this project.",
      tags: ["release", "checklist", "merge"],
    });
    expect(res.accepted).toBe(true);
    if (revoke) {
      const h = openWorkspaceKernel(sb.ws, { requireExistingGrant: true });
      try {
        h.repo.revokeGrant(h.grant.grantId, NOW);
      } finally {
        h.close();
      }
    }
  });
}

describe("r11 O1 internal tests", () => {
  test.skipIf(process.platform === "win32")("O1-INT-01 every I-2 error code fails cleanly with exit 2 and zero writes", () => {
    const sb = makeSandbox("01");
    const baseCc = ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_V];

    const checkNoWrite = (
      argv: readonly string[],
      expectedError: string,
      envOver?: Record<string, string | undefined>,
    ): void => {
      const before = dirSnapshot(sb.root);
      const res = runCli(sb, argv, { envOver });
      expect(res.exitCode).toBe(2);
      expect(JSON.parse(res.stdout)).toEqual({ action: "install", error: expectedError });
      expect(res.stderr.length).toBeGreaterThan(0);
      expect(dirSnapshot(sb.root)).toEqual(before);
    };

    // 1. workspace_invalid
    checkNoWrite(["install", "--host", "claude-code", "--workspace", "relative/ws", "--principal", "owner", "--host-version", CC_V], "workspace_invalid");
    // 2. principal_invalid (blank, >128 chars, control char)
    checkNoWrite(["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "   ", "--host-version", CC_V], "principal_invalid");
    checkNoWrite(["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "a".repeat(129), "--host-version", CC_V], "principal_invalid");
    checkNoWrite(["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "own\ner", "--host-version", CC_V], "principal_invalid");
    // 3. host_version_unsupported
    checkNoWrite(["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", "0.0.1"], "host_version_unsupported");
    // 4. storage_root_invalid (inside workspace, containing workspace, inside forbidden root)
    checkNoWrite(baseCc, "storage_root_invalid", { LEARNING_SCIENTIST_HOME: join(sb.ws, "nested") });
    checkNoWrite(baseCc, "storage_root_invalid", { LEARNING_SCIENTIST_HOME: sb.root });
    checkNoWrite(baseCc, "storage_root_invalid", { LEARNING_SCIENTIST_HOME: join(sb.fakeTmp, "ls") });
    // 5. bin_invalid (relative, inside workspace, inside forbidden root, missing on --apply)
    checkNoWrite([...baseCc, "--bin", "bin/ls"], "bin_invalid");
    checkNoWrite([...baseCc, "--bin", join(sb.ws, "bin")], "bin_invalid");
    checkNoWrite([...baseCc, "--bin", join(sb.fakeTmp, "bin")], "bin_invalid");
    checkNoWrite([...baseCc, "--bin", join(sb.root, "no-such-bin"), "--apply"], "bin_invalid");
    // 6. agy_data_dir_invalid
    checkNoWrite(
      ["install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", AGY_V, "--agy-data-dir", "rel/data"],
      "agy_data_dir_invalid",
    );
    checkNoWrite(
      ["install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", AGY_V, "--agy-data-dir", `${sb.agyData}\u0007`],
      "agy_data_dir_invalid",
    );
    // 7. path_unquotable
    checkNoWrite(baseCc, "path_unquotable", { LEARNING_SCIENTIST_HOME: join(sb.root, "user's-home") });

    // 8. host_config_not_regular (symlink)
    const ccSettings = join(sb.ccDir, "settings.json");
    const dummy = join(sb.root, "dummy.json");
    writeFileSync(dummy, "{}");
    symlinkSync(dummy, ccSettings);
    checkNoWrite(baseCc, "host_config_not_regular");
    rmSync(ccSettings);

    // 9a. host_config_unparseable
    writeFileSync(ccSettings, "{not json");
    checkNoWrite(baseCc, "host_config_unparseable");
    // 9b. host_config_conflict (claude hooks not object, codex inline hooks=, agy foreign learning-scientist group)
    writeFileSync(ccSettings, JSON.stringify({ hooks: [] }));
    checkNoWrite(baseCc, "host_config_conflict");
    rmSync(ccSettings);

    const cxToml = join(sb.cxDir, "config.toml");
    writeFileSync(cxToml, "  hooks = {}\n");
    checkNoWrite(["install", "--host", "codex", "--workspace", sb.ws, "--principal", "owner", "--host-version", CX_V], "host_config_conflict");
    writeFileSync(cxToml, `# >>> learning-scientist ${workspaceProjectNamespace(sb.ws)} >>>\n`);
    checkNoWrite(["install", "--host", "codex", "--workspace", sb.ws, "--principal", "owner", "--host-version", CX_V], "host_config_conflict");
    rmSync(cxToml);

    mkdirSync(join(sb.ws, ".agents"), { recursive: true });
    writeFileSync(join(sb.ws, ".agents", "hooks.json"), JSON.stringify({ "learning-scientist": [] }));
    checkNoWrite(
      ["install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", AGY_V, "--agy-data-dir", sb.agyData],
      "host_config_conflict",
    );
    rmSync(join(sb.ws, ".agents"), { recursive: true, force: true });

    // 10a. mcp_config_not_regular
    mkdirSync(join(sb.lsHome, "config"), { recursive: true });
    const mcpPath = join(sb.lsHome, "config", "mcp.json");
    symlinkSync(dummy, mcpPath);
    checkNoWrite(baseCc, "mcp_config_not_regular");
    rmSync(mcpPath);
    // 10b. mcp_config_unparseable
    writeFileSync(mcpPath, JSON.stringify({ schemaVersion: 2, workspaces: [] }));
    checkNoWrite(baseCc, "mcp_config_unparseable");
    // 10c. principal_conflict
    writeFileSync(mcpPath, JSON.stringify({ schemaVersion: 1, workspaces: [{ path: sb.ws, authenticatedPrincipal: "alice" }] }));
    checkNoWrite(baseCc, "principal_conflict");
    rmSync(mcpPath);

    // 11. hook_config_rejected (--apply with nonexistent agyDataDir rolls back hook config and skips mcp/host writes)
    const rej = runCli(sb, [
      "install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner",
      "--host-version", AGY_V, "--agy-data-dir", join(sb.root, "missing-agy-data"), "--apply",
    ]);
    expect(rej.exitCode).toBe(2);
    expect(JSON.parse(rej.stdout)).toEqual({ action: "install", error: "hook_config_rejected" });
    const ns = workspaceProjectNamespace(sb.ws);
    expect(existsSync(join(sb.lsHome, "config", `agy-${ns}.json`))).toBe(false);
    expect(existsSync(mcpPath)).toBe(false);
    expect(existsSync(join(sb.ws, ".agents", "hooks.json"))).toBe(false);
  });

  test.skipIf(process.platform === "win32")("O1-INT-02 host config merge preserves third-party entries, Codex in-place replacement and CRLF", () => {
    const sb = makeSandbox("02");
    const ns = workspaceProjectNamespace(sb.ws);

    // Claude Code: preserves other settings and other hooks.
    const ccSettings = join(sb.ccDir, "settings.json");
    writeFileSync(
      ccSettings,
      JSON.stringify({
        model: "keep-me",
        hooks: {
          UserPromptSubmit: [{ hooks: [{ type: "command", command: "echo foreign-ups" }] }],
          PostToolUse: [{ matcher: "Write", hooks: [{ type: "command", command: "echo foreign-post" }] }],
        },
      }),
    );
    const rCc = runCli(sb, ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_V, "--apply"]);
    expect(rCc.exitCode).toBe(0);
    const ccDoc = JSON.parse(readFileSync(ccSettings, "utf8")) as Record<string, any>;
    expect(ccDoc.model).toBe("keep-me");
    expect(ccDoc.hooks.UserPromptSubmit[0]).toEqual({ hooks: [{ type: "command", command: "echo foreign-ups" }] });
    expect(ccDoc.hooks.PostToolUse[0]).toEqual({ matcher: "Write", hooks: [{ type: "command", command: "echo foreign-post" }] });
    expect(ccDoc.hooks.UserPromptSubmit.length).toBe(2);

    // AGY: preserves other groups.
    const agyHooks = join(sb.ws, ".agents", "hooks.json");
    mkdirSync(join(sb.ws, ".agents"), { recursive: true });
    writeFileSync(agyHooks, JSON.stringify({ customGroup: { PreInvocation: [{ type: "command", command: "echo other" }] } }));
    const rAgy = runCli(sb, [
      "install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner",
      "--host-version", AGY_V, "--agy-data-dir", sb.agyData, "--apply",
    ]);
    expect(rAgy.exitCode).toBe(0);
    const agyDoc = JSON.parse(readFileSync(agyHooks, "utf8")) as Record<string, any>;
    expect(agyDoc.customGroup).toEqual({ PreInvocation: [{ type: "command", command: "echo other" }] });
    expect(agyDoc["learning-scientist"].PreInvocation.length).toBe(1);
    expect(agyDoc["learning-scientist"].Stop.length).toBe(1);

    // Codex: preserves CRLF outside our block and performs in-place replacement between top & bottom sections.
    const cxToml = join(sb.cxDir, "config.toml");
    const topCrlf = 'model = "alpha"\r\n[section_a]\r\nkey = 1\r\n';
    const bottomCrlf = '[section_b]\r\nflag = true\r\n';
    const existingBlock = `# >>> learning-scientist ${ns} >>>\nold_line = 1\n# <<< learning-scientist ${ns} <<<\n`;
    writeFileSync(cxToml, `${topCrlf}${existingBlock}${bottomCrlf}`);

    const rCx = runCli(sb, ["install", "--host", "codex", "--workspace", sb.ws, "--principal", "owner", "--host-version", CX_V, "--apply"]);
    expect(rCx.exitCode).toBe(0);
    expect(JSON.parse(rCx.stdout).hostConfigChange).toBe("updated");
    const updatedToml = readFileSync(cxToml, "utf8");
    expect(updatedToml.startsWith(topCrlf)).toBe(true);
    expect(updatedToml.endsWith(bottomCrlf)).toBe(true);
    expect(updatedToml.includes("old_line = 1")).toBe(false);
    expect(updatedToml.includes("[[hooks.UserPromptSubmit.hooks]]")).toBe(true);

    // Uninstall removes only the marked block, restoring topCrlf + bottomCrlf verbatim with CRLF intact.
    const uCx = runCli(sb, ["uninstall", "--host", "codex", "--workspace", sb.ws, "--apply"]);
    expect(uCx.exitCode).toBe(0);
    expect(readFileSync(cxToml, "utf8")).toBe(`${topCrlf}${bottomCrlf}`);
  });

  test("O1-INT-03 backup naming handles same-timestamp collisions with -2 and -3 suffixes", () => {
    const sb = makeSandbox("03");
    const target = join(sb.root, "settings.json");
    writeFileSync(target, '{"a":1}\n');
    const b1 = writeBackupFile(target, '{"v":1}\n', NOW);
    const b2 = writeBackupFile(target, '{"v":2}\n', NOW);
    const b3 = writeBackupFile(target, '{"v":3}\n', NOW);
    expect(b1).toBe(`${target}.learning-scientist-backup-20261208T123045Z`);
    expect(b2).toBe(`${b1}-2`);
    expect(b3).toBe(`${b1}-3`);
    expect(readFileSync(b1, "utf8")).toBe('{"v":1}\n');
    expect(readFileSync(b2, "utf8")).toBe('{"v":2}\n');
    expect(readFileSync(b3, "utf8")).toBe('{"v":3}\n');
    if (process.platform !== "win32") {
      expect(statSync(b2).mode & 0o777).toBe(0o600);
    }
  });

  test.skipIf(process.platform === "win32")("O1-INT-04 doctor reports revoked, principal_mismatch on revoked, not_executable, and stays read-only", () => {
    const sb = makeSandbox("04");
    const r = runCli(sb, ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", CC_V, "--apply"]);
    expect(r.exitCode).toBe(0);

    // 1) Revoked grant with matching principal -> authorization: "revoked"
    seedAndOptionallyRevoke(sb, "owner", true);
    const dRev = runCli(sb, ["doctor", "--host", "claude-code", "--workspace", sb.ws]);
    expect(dRev.exitCode).toBe(1);
    const oRev = JSON.parse(dRev.stdout) as Record<string, any>;
    expect(oRev.ok).toBe(false);
    expect(oRev.entries[0].authorization).toBe("revoked");

    // 2) Non-executable binary -> binary: "not_executable"
    if (process.platform !== "win32") {
      chmodSync(sb.bin, 0o644);
      const dNonExec = runCli(sb, ["doctor", "--host", "claude-code", "--workspace", sb.ws]);
      expect(dNonExec.exitCode).toBe(1);
      expect(JSON.parse(dNonExec.stdout).entries[0].binary).toBe("not_executable");
      chmodSync(sb.bin, 0o755);
    }

    // 3) Revoked grant with DIFFERENT principal -> authorization: "principal_mismatch"
    const sb2 = makeSandbox("04b");
    seedAndOptionallyRevoke(sb2, "other-owner", true);
    expect(
      runCli(sb2, ["install", "--host", "claude-code", "--workspace", sb2.ws, "--principal", "owner", "--host-version", CC_V, "--apply"]).exitCode,
    ).toBe(0);
    const dMis = runCli(sb2, ["doctor"]);
    expect(dMis.exitCode).toBe(1);
    expect(JSON.parse(dMis.stdout).entries[0].authorization).toBe("principal_mismatch");
  });

  test.skipIf(process.platform === "win32")("O1-INT-05 trim never follows symlinks and respects strict > threshold and .1 overwrite", () => {
    const sb = makeSandbox("05");
    const logs = join(sb.lsHome, "logs");
    const stateRoot = join(sb.lsHome, "state");
    const realStateDir = join(stateRoot, "agy-proj-1111111111111111");
    const outsideDir = join(sb.root, "outside");
    for (const d of [logs, realStateDir, outsideDir]) {
      mkdirSync(d, { recursive: true });
    }

    // Exact threshold (4096) must NOT rotate; 4097 rotates and overwrites existing .1.
    const exactLog = join(logs, "exact.jsonl");
    const overLog = join(logs, "over.jsonl");
    const oldRot = join(logs, "over.jsonl.1");
    writeFileSync(exactLog, "a".repeat(4096));
    writeFileSync(overLog, "b".repeat(4097));
    writeFileSync(oldRot, "old-backup");

    // Symlinks in logs and state must never be followed, rotated, or deleted.
    const outsideBig = join(outsideDir, "huge.jsonl");
    const outsideOldState = join(outsideDir, "agy-conversation-outside.json");
    writeFileSync(outsideBig, "z".repeat(10_000));
    writeFileSync(outsideOldState, "{}");
    const oldSec = (NOW - 60 * 86_400_000) / 1000;
    utimesSync(outsideOldState, oldSec, oldSec);

    const symLog = join(logs, "linked.jsonl");
    symlinkSync(outsideBig, symLog);
    const symStateSubdir = join(stateRoot, "agy-proj-linked");
    symlinkSync(outsideDir, symStateSubdir);
    const symStateFile = join(realStateDir, "agy-conversation-sym.json");
    symlinkSync(outsideOldState, symStateFile);

    const realOldState = join(realStateDir, "agy-conversation-real.json");
    writeFileSync(realOldState, "{}");
    utimesSync(realOldState, oldSec, oldSec);

    const res = runCli(sb, ["trim", "--audit-max-bytes", "4096", "--agy-state-max-age-days", "30", "--apply"]);
    expect(res.exitCode).toBe(0);
    const parsed = JSON.parse(res.stdout) as Record<string, any>;
    expect(parsed.rotated).toEqual([overLog]);
    expect(parsed.removed).toEqual([realOldState]);

    expect(existsSync(exactLog)).toBe(true);
    expect(existsSync(overLog)).toBe(false);
    expect(readFileSync(oldRot, "utf8")).toBe("b".repeat(4097));
    expect(existsSync(realOldState)).toBe(false);
    // All symlink targets and symlinks remain untouched.
    expect(lstatSync(symLog).isSymbolicLink()).toBe(true);
    expect(existsSync(outsideBig)).toBe(true);
    expect(lstatSync(symStateSubdir).isSymbolicLink()).toBe(true);
    expect(lstatSync(symStateFile).isSymbolicLink()).toBe(true);
    expect(existsSync(outsideOldState)).toBe(true);
  });

  test("O1-INT-06 leak-scan covers all categories, combined secret+private, and private-terms parsing", () => {
    const sb = makeSandbox("06");
    const scanDir = join(sb.root, "scan");
    mkdirSync(join(scanDir, "research"), { recursive: true });
    mkdirSync(join(scanDir, "SUBMISSION_2026"), { recursive: true });

    writeFileSync(join(scanDir, "research", "x.md"), ["sk-", "ant-secret"].join(""));
    writeFileSync(join(scanDir, "SUBMISSION_2026", "doc.txt"), "hello");
    writeFileSync(join(scanDir, "CERT.PEM"), "x");
    writeFileSync(join(scanDir, "dual.txt"), `token ${["gh", "p_123456"].join("")} and CustomToken99`);
    writeFileSync(join(scanDir, "CustomToken99-file.txt"), "clean content");
    writeFileSync(join(scanDir, "aws.txt"), `id=${["AK", "IA1234567890"].join("")}`);
    writeFileSync(join(scanDir, "slack.txt"), `tok=${["xo", "xb-1234"].join("")}`);
    writeFileSync(join(scanDir, "pat.txt"), `tok=${["github_", "pat_abc"].join("")}`);
    writeFileSync(join(scanDir, "pem.txt"), ["-----BEGIN RSA ", "PRIVATE KEY-----"].join(""));
    if (process.platform !== "win32") {
      symlinkSync("/etc/hosts", join(scanDir, "sym"));
    }

    const terms = parsePrivateTerms("# comment\nab\n  CustomToken99  \n\n");
    expect(terms).toEqual(["customtoken99"]);

    const findings = scanForLeaks(scanDir, terms);
    expect(findings).toEqual([
      { file: "CERT.PEM", category: "forbidden_extension" },
      { file: "CustomToken99-file.txt", category: "private_term" },
      { file: "SUBMISSION_2026/doc.txt", category: "forbidden_path" },
      { file: "aws.txt", category: "secret_marker" },
      { file: "dual.txt", category: "private_term" },
      { file: "dual.txt", category: "secret_marker" },
      { file: "pat.txt", category: "secret_marker" },
      { file: "pem.txt", category: "secret_marker" },
      { file: "research/x.md", category: "forbidden_path" },
      { file: "slack.txt", category: "secret_marker" },
      ...(process.platform !== "win32" ? [{ file: "sym", category: "symlink" as const }] : []),
    ]);
  });

  test("O1-INT-07 Node type-stripping loads all non-build O1 modules and build.ts rejects invalid args", () => {
    const nodeModules = [
      "cli/paths.ts",
      "cli/fs-write.ts",
      "cli/host-config.ts",
      "cli/install.ts",
      "cli/doctor.ts",
      "cli/trim.ts",
      "cli/main.ts",
      "release/export.ts",
      "release/leak-scan.ts",
    ];
    for (const rel of nodeModules) {
      const fullPath = join(LS, rel);
      const p = spawnSync(
        "node",
        [
          "--experimental-strip-types",
          "--no-warnings",
          "-e",
          `import(${JSON.stringify(pathToFileURL(fullPath).href)}).then(()=>process.stdout.write("ok"),(e)=>process.stdout.write("FAIL "+e.message))`,
        ],
        { encoding: "utf8" },
      );
      expect(p.status).toBe(0);
      expect(p.stdout).toBe("ok");
    }

    const sb = makeSandbox("07");
    expect(RELEASE_TARGETS).toEqual(["darwin-arm64", "darwin-x64", "linux-x64", "linux-arm64", "windows-x64"]);
    expect(artifactName("windows-x64")).toBe("learning-scientist-0.10.0-windows-x64.exe");
    expect(artifactName("linux-x64")).toBe("learning-scientist-0.10.0-linux-x64");
    expect(runOssBuild(ROOT, "relative/out", [hostTarget()])).toEqual({ ok: false, reason: "out_invalid" });
    expect(runOssBuild(ROOT, join(ROOT, "inside-dist"), [hostTarget()])).toEqual({ ok: false, reason: "out_invalid" });
    const nonEmpty = join(sb.root, "non-empty");
    mkdirSync(nonEmpty);
    writeFileSync(join(nonEmpty, "a"), "1");
    expect(runOssBuild(ROOT, nonEmpty, [hostTarget()])).toEqual({ ok: false, reason: "out_not_empty" });
    expect(runOssBuild(ROOT, join(sb.root, "bad-t"), ["freebsd-x64"])).toEqual({ ok: false, reason: "target_invalid" });
    expect(runOssBuild(ROOT, join(sb.root, "fail-bin"), [hostTarget()], "/usr/bin/false")).toEqual({
      ok: false,
      reason: "build_failed",
      target: hostTarget(),
    });
  });
});
