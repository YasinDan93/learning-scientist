// r11 O1.2 internal boundary tests (Handoff §4.9).
// Offline, zero model calls, zero network access, never runs real hosts, never touches real home dirs.
// Self-contained so all tests pass both in the main repo and in the exported OSS package.

import { Database } from "bun:sqlite";
import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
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
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative, resolve } from "node:path";
import { mergeHostConfig, removeHostConfig } from "../../src/learning-scientist/cli/host-config.ts";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import type { ConfirmFn } from "../../src/learning-scientist/cli/memory.ts";
import { validateToolCall } from "../../src/learning-scientist/mcp/tools.ts";
import { runOssBuild } from "../../src/learning-scientist/release/build.ts";
import { runOssExport } from "../../src/learning-scientist/release/export.ts";
import { proposeEntry } from "../../src/learning-scientist/session/proposals.ts";
import {
  externalWorkspaceDir,
  resolveLearningStorage,
  withLearningStorage,
  workspaceProjectNamespace,
} from "../../src/learning-scientist/session/storage-locator.ts";
import { migrateWorkspaceStorage } from "../../src/learning-scientist/session/storage-migration.ts";
import { inspectWorkspaceNotebook } from "../../src/learning-scientist/session/workspace-store.ts";
import {
  assertSqliteFilesNotLinked,
  openSqliteDatabase,
  registerSqliteQueryObserver,
} from "../../src/learning-scientist/store/sqlite-compat.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";
import { removeDirWithRetry } from "./helpers.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const EXPORT_SCRIPT = join(REPO_ROOT, "src/learning-scientist/release/export.ts");
const BUILD_SCRIPT = join(REPO_ROOT, "src/learning-scientist/release/build.ts");
const NOW_MS = Date.UTC(2026, 11, 9, 12, 0, 0);

const createdDirs: string[] = [];
afterEach(() => {
  while (createdDirs.length > 0) {
    const d = createdDirs.pop()!;

    removeDirWithRetry(d);
  }
});

interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly ws: string;
  readonly lsHome: string;
  readonly fakeTmp: string;
  readonly env: Record<string, string>;
}

function makeSandbox(tag: string): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `o12-int-${tag}-`)));
  createdDirs.push(root);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const fakeTmp = join(root, "forbidden-tmp");
  const lsHome = join(home, ".learning-scientist");
  mkdirSync(join(lsHome, "bin"), { recursive: true });
  mkdirSync(ws, { recursive: true });
  mkdirSync(fakeTmp, { recursive: true });
  const bin = join(lsHome, "bin", "learning-scientist");
  writeFileSync(bin, "#!/bin/sh\nexit 0\n");
  chmodSync(bin, 0o755);
  return {
    root,
    home,
    ws,
    lsHome,
    fakeTmp,
    env: {
      HOME: home,
      CLAUDE_CONFIG_DIR: join(home, ".claude"),
      LEARNING_SCIENTIST_HOME: lsHome,
    },
  };
}

function runCli(
  sb: Sandbox,
  argv: readonly string[],
  opts?: { readonly confirm?: ConfirmFn; readonly extraEnv?: Record<string, string>; readonly nowMs?: number },
) {
  return runLearningScientistCli({
    argv,
    env: { ...sb.env, ...(opts?.extraEnv ?? {}) },
    forbiddenRoots: [sb.fakeTmp],
    now: () => opts?.nowMs ?? NOW_MS,
    ...(opts?.confirm !== undefined ? { confirm: opts.confirm } : {}),
  });
}

function makeConfirmer(answer: string | null): ConfirmFn & { readonly prompts: string[] } {
  const prompts: string[] = [];
  const fn = ((prompt: string) => {
    prompts.push(prompt);
    return answer;
  }) as ConfirmFn & { readonly prompts: string[] };
  (fn as { prompts: string[] }).prompts = prompts;
  return fn;
}

function shaFile(filePath: string): string {
  return createHash("sha256").update(readFileSync(filePath)).digest("hex");
}

function snapshotTree(rootDir: string, ignoreShm = true): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (rel: string) => {
    const abs = rel.length > 0 ? join(rootDir, rel) : rootDir;
    for (const name of readdirSync(abs).sort()) {
      const childRel = rel.length > 0 ? `${rel}/${name}` : name;
      const full = join(abs, name);
      const st = lstatSync(full);
      if (st.isSymbolicLink()) {
        out[childRel] = "link";
      } else if (st.isDirectory()) {
        out[childRel] = "dir";
        walk(childRel);
      } else {
        out[childRel] =
          ignoreShm && name.endsWith("-shm")
            ? "shm-present"
            : `${(st.mode & 0o777).toString(8)}:${shaFile(full)}`;
      }
    }
  };
  walk("");
  return out;
}

function createFakeRepo(root: string, extraReadmeText = "Apache-2.0\n"): string {
  const repo = join(root, "fake-repo");
  const files: Record<string, string> = {
    "src/learning-scientist/cli/main.ts": "export const v = 1;\n",
    "src/adapter-contract/contracts.ts": "export {};\n",
    "src/adapter-contract/hook-emission.ts": "export {};\n",
    "src/adapter-contract/parse-user-prompt-submit.ts": "export {};\n",
    "src/adapters/claude-code/user-prompt-submit.ts": "export {};\n",
    "src/adapters/codex/user-prompt-submit.ts": "export {};\n",
    "src/domain/delivery-snapshot.ts": "export {};\n",
    "src/domain/ids.ts": "export {};\n",
    "src/shared/canonical-json.ts": "export {};\n",
    "tests/learning-scientist/sample.test.ts": "export {};\n",
    "docs/learning-scientist/oss/root/LICENSE": "Apache License\n",
    "docs/learning-scientist/oss/root/NOTICE": "Notice\n",
    "docs/learning-scientist/oss/root/README.md": extraReadmeText,
    "docs/learning-scientist/oss/root/README.zh-CN.md": extraReadmeText,
    "docs/learning-scientist/oss/root/README.zh-TW.md": extraReadmeText,
    "docs/learning-scientist/oss/root/SECURITY.md": "Security\n",
    "docs/learning-scientist/oss/root/CHANGELOG.md": "Changelog\n",
    "docs/learning-scientist/oss/root/package.json": '{"name":"learning-scientist","version":"0.1.0"}\n',
    "docs/learning-scientist/oss/root/tsconfig.json": "{}\n",
    "docs/learning-scientist/oss/root/.gitignore": "node_modules/\n",
    "docs/learning-scientist/oss/templates/mcp/rules.md": "# rules\n",
  };
  for (const [rel, content] of Object.entries(files)) {
    const full = join(repo, rel);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, "utf8");
  }
  return repo;
}

describe("r11 O1.2 internal tests", () => {
  test.skipIf(process.platform === "win32")("O12-INT-01 S-1 rejects symlinks/dangling/non-dir in both modes, allows normal subdirs, refuses before confirm & audit", () => {
    const sb = makeSandbox("01");
    const cfg = { root: sb.lsHome, forbiddenRoots: [sb.fakeTmp] };
    const decoy = join(sb.root, "decoy.txt");
    writeFileSync(decoy, "untouched");

    // Workspace mode: regular file at .learning-scientist -> unavailable (legacy_store_invalid).
    const legacyDir = join(sb.ws, ".learning-scientist");
    writeFileSync(legacyDir, "not-a-dir");
    expect(resolveLearningStorage(sb.ws, cfg).mode).toBe("unavailable");
    const c1 = makeConfirmer("yes");
    const r1 = runCli(
      sb,
      ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k1", "--summary", "Safe rule.", "--apply"],
      { confirm: c1 },
    );
    expect([r1.exitCode, JSON.parse(r1.stdout).error, c1.prompts.length]).toEqual([1, "storage_unavailable", 0]);
    expect(existsSync(join(sb.lsHome, "logs"))).toBe(false);
    rmSync(legacyDir);

    // Workspace mode: .learning-scientist itself is a symlink -> unavailable.
    const realTarget = join(sb.root, "real-target");
    mkdirSync(realTarget);
    symlinkSync(realTarget, legacyDir);
    expect(resolveLearningStorage(sb.ws, cfg)).toMatchObject({ mode: "unavailable", reason: "legacy_store_invalid" });
    rmSync(legacyDir);

    // Workspace mode: ordinary subdirectory is allowed; live symlink & dangling symlink inside dir are refused.
    mkdirSync(join(legacyDir, "ordinary-subdir"), { recursive: true });
    expect(resolveLearningStorage(sb.ws, cfg).mode).toBe("legacy");

    symlinkSync(decoy, join(legacyDir, "linked-entry"));
    expect(resolveLearningStorage(sb.ws, cfg)).toMatchObject({ mode: "unavailable", reason: "legacy_store_invalid" });
    rmSync(join(legacyDir, "linked-entry"));

    symlinkSync(join(sb.root, "does-not-exist"), join(legacyDir, "dangling-link"));
    expect(resolveLearningStorage(sb.ws, cfg)).toMatchObject({ mode: "unavailable", reason: "legacy_store_invalid" });
    rmSync(join(legacyDir, "dangling-link"));
    rmSync(legacyDir, { recursive: true, force: true });

    // External mode: authorize externally, verify ordinary subdir ok, symlink/dangling/file/link-dir refused.
    const auth = runCli(
      sb,
      ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k1", "--summary", "Safe rule.", "--apply"],
      { confirm: makeConfirmer("yes") },
    );
    expect(auth.exitCode).toBe(0);
    const extDir = externalWorkspaceDir(sb.lsHome, sb.ws);
    mkdirSync(join(extDir, "subdir-ok"), { recursive: true });
    expect(resolveLearningStorage(sb.ws, cfg).mode).toBe("external");

    for (const [linkName, target] of [
      ["live-link", decoy],
      ["dangling-link", join(sb.root, "missing-target")],
    ] as const) {
      symlinkSync(target, join(extDir, linkName));
      expect(resolveLearningStorage(sb.ws, cfg)).toMatchObject({ mode: "unavailable", reason: "external_store_invalid" });
      const c = makeConfirmer("yes");
      const beforeAudit = readFileSync(join(sb.lsHome, "logs", `cli-${workspaceProjectNamespace(sb.ws)}.jsonl`), "utf8");
      const res = runCli(
        sb,
        ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k2", "--summary", "Other rule.", "--apply"],
        { confirm: c },
      );
      expect([res.exitCode, JSON.parse(res.stdout).error, c.prompts.length]).toEqual([1, "storage_unavailable", 0]);
      expect(readFileSync(join(sb.lsHome, "logs", `cli-${workspaceProjectNamespace(sb.ws)}.jsonl`), "utf8")).toBe(beforeAudit);
      rmSync(join(extDir, linkName));
    }

    // External dir itself replaced with symlink or file -> unavailable.
    const extBackup = join(sb.root, "ext-backup");
    mkdirSync(extBackup);
    rmSync(extDir, { recursive: true, force: true });
    symlinkSync(extBackup, extDir);
    expect(resolveLearningStorage(sb.ws, cfg)).toMatchObject({ mode: "unavailable", reason: "external_store_invalid" });
    rmSync(extDir);
    writeFileSync(extDir, "not-a-dir");
    expect(resolveLearningStorage(sb.ws, cfg)).toMatchObject({ mode: "unavailable", reason: "external_store_invalid" });
  });

  test.skipIf(process.platform === "win32")("O12-INT-02 S-2 rejects symlinks and directories across all four SQLite file names, allows missing & :memory:", () => {
    const sb = makeSandbox("02");
    const baseDb = join(sb.root, "db-dir", "notebook.sqlite");
    mkdirSync(dirname(baseDb), { recursive: true });

    // Missing files and :memory: are allowed.
    expect(() => assertSqliteFilesNotLinked(":memory:")).not.toThrow();
    expect(() => assertSqliteFilesNotLinked(baseDb)).not.toThrow();

    const decoy = join(sb.root, "decoy.db");
    writeFileSync(decoy, "decoy");

    const suffixes = ["", "-wal", "-shm", "-journal"] as const;
    for (const suffix of suffixes) {
      const targetPath = `${baseDb}${suffix}`;

      // Symlink -> throws sqlite.unsafe_path via helper, openSqliteDatabase, and SqliteScientistRepository.
      symlinkSync(decoy, targetPath);
      expect(() => assertSqliteFilesNotLinked(baseDb)).toThrow("sqlite.unsafe_path");
      expect(() => openSqliteDatabase(baseDb, { readonly: true })).toThrow("sqlite.unsafe_path");
      expect(() => new SqliteScientistRepository({ dbPath: baseDb, readOnly: true })).toThrow("sqlite.unsafe_path");
      rmSync(targetPath);

      // Directory -> throws sqlite.unsafe_path.
      mkdirSync(targetPath);
      expect(() => assertSqliteFilesNotLinked(baseDb)).toThrow("sqlite.unsafe_path");
      expect(() => openSqliteDatabase(baseDb, { readonly: true })).toThrow("sqlite.unsafe_path");
      rmSync(targetPath, { recursive: true, force: true });
    }
  });

  test.skipIf(process.platform === "win32")("O12-INT-03 S-3 & S-5 read-only repo, busy_timeout on probe, inspectWorkspaceNotebook states, and byte/mode invariance", () => {
    const sb = makeSandbox("03");

    // Read-only repo error guards.
    expect(() => new SqliteScientistRepository({ dbPath: ":memory:", readOnly: true })).toThrow(
      "sqlite.read_only_requires_file",
    );

    const wrongSchemaPath = join(sb.root, "wrong-schema.sqlite");
    const rawDb = new Database(wrongSchemaPath, { create: true });
    rawDb.exec("CREATE TABLE schema_migrations (version INTEGER PRIMARY KEY, applied_at INTEGER NOT NULL);");
    rawDb.exec("INSERT INTO schema_migrations (version, applied_at) VALUES (2, 1);");
    rawDb.close();
    expect(() => new SqliteScientistRepository({ dbPath: wrongSchemaPath, readOnly: true })).toThrow(
      "sqlite.read_only_schema_mismatch:2",
    );

    // Blank workspace inspection -> blank, zero files created.
    const cfg = { root: sb.lsHome, forbiddenRoots: [sb.fakeTmp] };
    withLearningStorage(cfg, () => {
      const blank = inspectWorkspaceNotebook(sb.ws, { nowMs: NOW_MS });
      expect(blank.status).toBe("blank");
    });
    expect(existsSync(join(sb.ws, ".learning-scientist"))).toBe(false);

    // Valid schema DB without grant -> blank (no grant provisioned).
    const sbNoGrant = makeSandbox("03-ng");
    const ngDb = join(sbNoGrant.ws, ".learning-scientist", "notebook.sqlite");
    const tmpRepo = new SqliteScientistRepository({ dbPath: ngDb });
    tmpRepo.close();
    withLearningStorage({ root: sbNoGrant.lsHome, forbiddenRoots: [sbNoGrant.fakeTmp] }, () => {
      expect(inspectWorkspaceNotebook(sbNoGrant.ws, { nowMs: NOW_MS }).status).toBe("blank");
    });

    // Authorize workspace in-workspace, add a proposal, and install claude-code hook.
    expect(
      runCli(
        sb,
        ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "r1", "--summary", "Keep tests fast.", "--in-workspace", "--apply"],
        { confirm: makeConfirmer("yes") },
      ).exitCode,
    ).toBe(0);
    const propId = withLearningStorage(cfg, () => {
      const p = proposeEntry({ workspace: sb.ws, eventId: "p-int-1", claimKey: "r2", summary: "Proposal text.", tags: ["perf"] });
      expect(p.accepted).toBe(true);
      return p.revisionId!;
    });
    expect(
      runCli(sb, ["install", "--host", "claude-code", "--workspace", sb.ws, "--principal", "owner", "--host-version", "2.1.340", "--apply"]).exitCode,
    ).toBe(0);

    // Set 0640 on notebook.sqlite and verify read-only open does NOT chmod it and only executes busy_timeout + SELECT.
    const nbDir = join(sb.ws, ".learning-scientist");
    const dbPath = join(nbDir, "notebook.sqlite");
    chmodSync(dbPath, 0o640);

    const observedSql: string[] = [];
    const unsub = registerSqliteQueryObserver(dbPath, (sql) => observedSql.push(sql.trim()));
    try {
      const ro = new SqliteScientistRepository({ dbPath, readOnly: true, busyTimeoutMs: 321 });
      try {
        expect(ro.listAllRevisionIds().length).toBeGreaterThan(0);
      } finally {
        ro.close();
      }
    } finally {
      unsub();
    }
    expect(lstatSync(dbPath).mode & 0o777).toBe(0o640);
    expect(observedSql.some((s) => s.includes("PRAGMA busy_timeout = 321"))).toBe(true);
    expect(observedSql.some((s) => s.includes("journal_mode") || s.includes("foreign_keys") || s.includes("secure_delete"))).toBe(false);

    // Snapshot before every observable read-only CLI operation (mode 0640 + exact sha256).
    const before = snapshotTree(nbDir, true);
    const readOnlyCalls: Array<[string[], ConfirmFn | undefined, Record<string, string> | undefined]> = [
      [["proposals", "list", "--workspace", sb.ws], undefined, undefined],
      [["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "r3", "--summary", "Preview."], undefined, undefined],
      [["revoke", "--workspace", sb.ws, "--principal", "owner"], undefined, undefined],
      [["proposals", "confirm", "--workspace", sb.ws, "--principal", "owner", "--id", propId], undefined, undefined],
      [["proposals", "reject", "--workspace", sb.ws, "--principal", "owner", "--id", propId, "--reason", "No."], undefined, undefined],
      [["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "r3", "--summary", "Refused.", "--apply"], makeConfirmer("no"), undefined],
      [["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "r3", "--summary", "No tty.", "--apply"], undefined, undefined],
      [["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "r3", "--summary", "Agent.", "--apply"], makeConfirmer("yes"), { CLAUDECODE: "1" }],
      [["doctor", "--host", "claude-code", "--workspace", sb.ws], undefined, undefined],
      [["history", "--workspace", sb.ws], undefined, undefined],
    ];
    for (const [argv, confirm, extraEnv] of readOnlyCalls) {
      runCli(sb, argv, { ...(confirm ? { confirm } : {}), ...(extraEnv ? { extraEnv } : {}) });
      expect([argv.slice(0, 2).join(" "), snapshotTree(nbDir, true)]).toEqual([argv.slice(0, 2).join(" "), before]);
    }

    // S-5: RW open schema-version probe also issues PRAGMA busy_timeout before main open.
    const rwSql: string[] = [];
    const unsubRw = registerSqliteQueryObserver(dbPath, (sql) => rwSql.push(sql.trim()));
    try {
      const rw = new SqliteScientistRepository({ dbPath, busyTimeoutMs: 432 });
      rw.close();
    } finally {
      unsubRw();
    }
    const timeoutHits = rwSql.filter((s) => s.includes("PRAGMA busy_timeout = 432"));
    expect(timeoutHits.length).toBeGreaterThanOrEqual(2);

    // Revoked state via inspectWorkspaceNotebook and proposals list (preserves revoked status and exact bytes).
    expect(
      runCli(sb, ["revoke", "--workspace", sb.ws, "--principal", "owner", "--apply"], { confirm: makeConfirmer("yes") }).exitCode,
    ).toBe(0);
    chmodSync(dbPath, 0o640);
    const revBefore = snapshotTree(nbDir, true);
    withLearningStorage(cfg, () => {
      const rev = inspectWorkspaceNotebook(sb.ws, { nowMs: NOW_MS });
      expect(rev.status).toBe("revoked");
      if (rev.status === "revoked") {
        expect(rev.grantPrincipal).toBe("owner");
      }
    });
    const listRev = runCli(sb, ["proposals", "list", "--workspace", sb.ws]);
    expect([listRev.exitCode, JSON.parse(listRev.stdout).status, JSON.parse(listRev.stdout).proposals]).toEqual([0, "revoked", []]);
    expect(snapshotTree(nbDir, true)).toEqual(revBefore);
  });

  test.skipIf(process.platform === "win32")("O12-INT-04 S-4 migrate strips only write bits across distinct initial permissions without widening read bits", () => {
    const sb = makeSandbox("04");
    const cfg = { root: sb.lsHome, forbiddenRoots: [sb.fakeTmp] };
    expect(
      runCli(
        sb,
        ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "m1", "--summary", "Migrate me.", "--in-workspace", "--apply"],
        { confirm: makeConfirmer("yes") },
      ).exitCode,
    ).toBe(0);

    const legacyDir = join(sb.ws, ".learning-scientist");
    const modePlan: Array<[string, number, number]> = [
      ["notebook.sqlite", 0o600, 0o400],
      ["extra-640.txt", 0o640, 0o440],
      ["extra-644.txt", 0o644, 0o444],
      ["extra-750.sh", 0o750, 0o550],
      ["extra-660.txt", 0o660, 0o440],
    ];
    for (const [name, mode] of modePlan) {
      const p = join(legacyDir, name);
      if (!existsSync(p)) writeFileSync(p, `content-${name}`);
      chmodSync(p, mode);
    }

    const res = withLearningStorage(cfg, () => migrateWorkspaceStorage({ workspace: sb.ws, nowMs: NOW_MS }));
    expect(res.status).toBe("migrated");
    for (const [name, , expectedMode] of modePlan) {
      expect([name, lstatSync(join(legacyDir, name)).mode & 0o777]).toEqual([name, expectedMode]);
    }
  });

  test.skipIf(process.platform === "win32")("O12-INT-05 H-1 preserves user hooks, flat/non-object/empty/custom fields for Claude Code and AGY, and stays idempotent", () => {
    const ccMarker = " hook claude-code --config /tmp/ls/config/claude-code-proj-1234.json";
    const ccCmd = `/tmp/ls/bin/learning-scientist${ccMarker}`;

    // Claude Code: mixed group + custom field, legacy flat group, non-object group, user empty group.
    const rawClaude = `${JSON.stringify(
      {
        theme: "dark",
        hooks: {
          UserPromptSubmit: [
            "raw-non-object-group",
            { command: ccCmd }, // legacy flat group
            { matcher: "Read", hooks: [] }, // user's pre-existing empty group (no marker)
          ],
          PostToolUse: [
            {
              matcher: "Bash",
              customTag: "preserve-me",
              hooks: [
                { type: "command", command: ccCmd, timeout: 10 },
                { type: "command", command: "/usr/local/bin/my-audit" },
              ],
            },
          ],
          PostToolUseFailure: [{ matcher: "Bash", hooks: [{ type: "command", command: ccCmd, timeout: 10 }] }],
        },
      },
      null,
      2,
    )}\n`;

    const m1 = mergeHostConfig({ host: "claude-code", rawText: rawClaude, ns: "proj-1234", commands: [ccCmd], marker: ccMarker });
    expect(m1.ok).toBe(true);
    if (!m1.ok) return;
    expect(m1.change).toBe("updated");
    const doc1 = JSON.parse(m1.nextText!) as Record<string, any>;
    expect(doc1.hooks.UserPromptSubmit).toEqual([
      "raw-non-object-group",
      { matcher: "Read", hooks: [] },
      { hooks: [{ type: "command", command: ccCmd, timeout: 10 }] },
    ]);
    expect(doc1.hooks.PostToolUse).toEqual([
      { matcher: "Bash", customTag: "preserve-me", hooks: [{ type: "command", command: "/usr/local/bin/my-audit" }] },
      { matcher: "Bash", hooks: [{ type: "command", command: ccCmd, timeout: 10 }] },
    ]);
    expect(doc1.hooks.PostToolUseFailure).toEqual([
      { matcher: "Bash", hooks: [{ type: "command", command: ccCmd, timeout: 10 }] },
    ]);

    // Second install is strictly unchanged.
    const m2 = mergeHostConfig({ host: "claude-code", rawText: m1.nextText, ns: "proj-1234", commands: [ccCmd], marker: ccMarker });
    expect(m2.ok && m2.change).toBe("unchanged");

    // Uninstall removes only our entries, keeps user entries/custom fields/non-object/empty groups, deletes emptied event keys.
    const rm1 = removeHostConfig({ host: "claude-code", rawText: m1.nextText, ns: "proj-1234", marker: ccMarker, ownedCommands: [ccCmd] });
    expect(rm1.ok && rm1.change).toBe("removed");
    if (!rm1.ok) return;
    const docRemoved = JSON.parse(rm1.nextText!) as Record<string, any>;
    expect(docRemoved.hooks.UserPromptSubmit).toEqual(["raw-non-object-group", { matcher: "Read", hooks: [] }]);
    expect(docRemoved.hooks.PostToolUse).toEqual([
      { matcher: "Bash", customTag: "preserve-me", hooks: [{ type: "command", command: "/usr/local/bin/my-audit" }] },
    ]);
    expect(docRemoved.hooks.PostToolUseFailure).toBeUndefined();

    // Removing when only our hooks exist deletes hooks key altogether.
    const onlyOurs = mergeHostConfig({ host: "claude-code", rawText: '{"theme":"dark"}\n', ns: "proj-1234", commands: [ccCmd], marker: ccMarker });
    expect(onlyOurs.ok).toBe(true);
    if (!onlyOurs.ok) return;
    const onlyOursRemoved = removeHostConfig({ host: "claude-code", rawText: onlyOurs.nextText, ns: "proj-1234", marker: ccMarker, ownedCommands: [ccCmd] });
    expect(onlyOursRemoved.ok && onlyOursRemoved.change).toBe("removed");
    if (onlyOursRemoved.ok) {
      expect(JSON.parse(onlyOursRemoved.nextText!)).toEqual({ theme: "dark" });
    }

    // AGY: user entries + non-array key + custom array key + full key deletion when empty.
    const agyMarker = " hook agy --config /tmp/ls/config/agy-proj-1234.json";
    const agyCmds = [
      `/tmp/ls/bin/learning-scientist${agyMarker} --event PreInvocation`,
      `/tmp/ls/bin/learning-scientist${agyMarker} --event Stop`,
    ];
    const userAgy = { type: "command", command: "/usr/local/bin/user-pre" };
    const rawAgy = `${JSON.stringify(
      {
        "other-group": { PreInvocation: [{ type: "command", command: "/bin/true" }] },
        "learning-scientist": {
          PreInvocation: [{ type: "command", command: agyCmds[0], timeout: 20 }, userAgy],
          Stop: [{ type: "command", command: agyCmds[1], timeout: 20 }],
          CustomEvent: [{ type: "command", command: "/bin/custom" }],
          note: "keep-non-array",
        },
      },
      null,
      2,
    )}\n`;

    const am1 = mergeHostConfig({ host: "agy", rawText: rawAgy, ns: "proj-1234", commands: agyCmds, marker: agyMarker });
    expect(am1.ok && am1.change).toBe("updated");
    if (!am1.ok) return;
    const adoc1 = JSON.parse(am1.nextText!) as Record<string, any>;
    expect(adoc1["learning-scientist"]).toEqual({
      PreInvocation: [userAgy, { type: "command", command: agyCmds[0], timeout: 20 }],
      Stop: [{ type: "command", command: agyCmds[1], timeout: 20 }],
      CustomEvent: [{ type: "command", command: "/bin/custom" }],
      note: "keep-non-array",
    });

    // Second AGY install is strictly unchanged.
    const am2 = mergeHostConfig({ host: "agy", rawText: am1.nextText, ns: "proj-1234", commands: agyCmds, marker: agyMarker });
    expect(am2.ok && am2.change).toBe("unchanged");

    // Uninstall keeps user entries, custom array, and non-array key, deletes empty Stop array.
    const arm1 = removeHostConfig({ host: "agy", rawText: am1.nextText, ns: "proj-1234", marker: agyMarker, ownedCommands: agyCmds });
    expect(arm1.ok && arm1.change).toBe("removed");
    if (arm1.ok) {
      expect(JSON.parse(arm1.nextText!)["learning-scientist"]).toEqual({
        PreInvocation: [userAgy],
        CustomEvent: [{ type: "command", command: "/bin/custom" }],
        note: "keep-non-array",
      });
    }

    // Uninstall when only our entries exist deletes the entire learning-scientist key.
    const agyOnlyOurs = mergeHostConfig({ host: "agy", rawText: "{}\n", ns: "proj-1234", commands: agyCmds, marker: agyMarker });
    expect(agyOnlyOurs.ok).toBe(true);
    if (agyOnlyOurs.ok) {
      const agyGone = removeHostConfig({ host: "agy", rawText: agyOnlyOurs.nextText, ns: "proj-1234", marker: agyMarker, ownedCommands: agyCmds });
      expect(agyGone.ok && agyGone.change).toBe("removed");
      if (agyGone.ok) {
        expect(JSON.parse(agyGone.nextText!)).toEqual({});
      }
    }

    // AGY conflict when PreInvocation is not an array (O1.3 A-1).
    const agyConflict = mergeHostConfig({
      host: "agy",
      rawText: '{"learning-scientist":{"PreInvocation":"not-an-array"}}\n',
      ns: "proj-1234",
      commands: agyCmds,
      marker: agyMarker,
    });
    expect(agyConflict).toEqual({ ok: false, error: "host_config_conflict" });
  });

  test.skipIf(process.platform === "win32")("O12-INT-06 H-2 refuses AGY .agents symlink (in/out of workspace) and file on dry/apply; Claude symlink config dir still works", () => {
    for (const kind of ["outside-link", "inside-link", "file"] as const) {
      const sb = makeSandbox(`06-${kind}`);
      const agyData = join(sb.root, "agy-data");
      mkdirSync(agyData);
      const agentsPath = join(sb.ws, ".agents");
      if (kind === "outside-link") {
        const outDir = join(sb.root, "outside");
        mkdirSync(outDir);
        symlinkSync(outDir, agentsPath);
      } else if (kind === "inside-link") {
        const inDir = join(sb.ws, "real-agents");
        mkdirSync(inDir);
        symlinkSync(inDir, agentsPath);
      } else {
        writeFileSync(agentsPath, "plain file");
      }

      for (const argv of [
        ["install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", "1.4.10", "--agy-data-dir", agyData],
        ["install", "--host", "agy", "--workspace", sb.ws, "--principal", "owner", "--host-version", "1.4.10", "--agy-data-dir", agyData, "--apply"],
        ["uninstall", "--host", "agy", "--workspace", sb.ws],
        ["uninstall", "--host", "agy", "--workspace", sb.ws, "--apply"],
      ]) {
        const r = runCli(sb, argv);
        expect([kind, argv[0], r.exitCode, JSON.parse(r.stdout).error]).toEqual([kind, argv[0], 2, "host_config_not_regular"]);
      }
      expect(existsSync(join(sb.lsHome, "config"))).toBe(false);
    }

    // Claude Code config directory as a symlink (dotfiles style) MUST still work!
    const sbCc = makeSandbox("06-cc-link");
    const dotfilesClaude = join(sbCc.root, "dotfiles-claude");
    mkdirSync(dotfilesClaude);
    symlinkSync(dotfilesClaude, join(sbCc.home, ".claude"));
    const inst = runCli(sbCc, [
      "install", "--host", "claude-code", "--workspace", sbCc.ws, "--principal", "owner", "--host-version", "2.1.340", "--apply",
    ]);
    expect(inst.exitCode).toBe(0);
    expect(existsSync(join(dotfilesClaude, "settings.json"))).toBe(true);
    const uninst = runCli(sbCc, ["uninstall", "--host", "claude-code", "--workspace", sbCc.ws, "--apply"]);
    expect(uninst.exitCode).toBe(0);
  });

  test("O12-INT-07 P-1 validates every ls_propose field against C0, DEL, C1, CR, and metadata markers while allowing \\n/\\t in multiline", () => {
    const base = { claimKey: "db.pool", summary: "Keep pool bounded." };

    // Allowed: multiline detail/workedError/principle with \n and \t, plus U+2028 and CJK.
    expect(
      validateToolCall("ls_propose", {
        ...base,
        summary: "中文摘要\u2028继续",
        conditions: "Within project.",
        tags: ["数据库", "pool"],
        detail: "line1\n\tline2",
        entryKind: "worked_error",
        workedError: {
          wrongJudgment: "a\nb",
          rootCause: "c\td",
          checkCriterion: "e\n\tf",
          counterexample: "g\nh",
        },
        principle: {
          clue: "c1\nc2",
          abstraction: "a1\ta2",
          carryConditions: "k1\nk2",
          failureBoundary: "b1\tb2",
        },
      }).ok,
    ).toBe(true);

    // Rejected across every field and every disallowed class (C0, DEL, C1, CR, both markers).
    const badPayloads: Array<[string, Record<string, unknown>]> = [
      ["claimKey-C0", { ...base, claimKey: "k\u0001" }],
      ["claimKey-DEL", { ...base, claimKey: "k\u007f" }],
      ["claimKey-LF", { ...base, claimKey: "k\n2" }],
      ["claimKey-META", { ...base, claimKey: "MEMORY_ENTRY_META_JSON:{}" }],
      ["summary-C1", { ...base, summary: "s\u009b[31m" }],
      ["summary-CR", { ...base, summary: "s\rx" }],
      ["summary-HEADER", { ...base, summary: "MEMORY_ENTRY_HEADER_JSON:{}" }],
      ["conditions-TAB", { ...base, conditions: "c\tx" }],
      ["conditions-C1", { ...base, conditions: "c\u0080x" }],
      ["tags-LF", { ...base, tags: ["ok", "bad\ntag"] }],
      ["tags-META", { ...base, tags: ["MEMORY_ENTRY_META_JSON:"] }],
      ["detail-CR", { ...base, detail: "line1\r\nline2" }],
      ["detail-C0", { ...base, detail: "line1\u001b[0m" }],
      ["detail-DEL", { ...base, detail: "line1\u007f" }],
      ["detail-C1", { ...base, detail: "line1\u009f" }],
      ["detail-HEADER", { ...base, detail: "prefix\nMEMORY_ENTRY_HEADER_JSON:{}" }],
      ["we-wrongJudgment-CR", { ...base, workedError: { wrongJudgment: "a\rb", rootCause: "r", checkCriterion: "c" } }],
      ["we-rootCause-C0", { ...base, workedError: { wrongJudgment: "a", rootCause: "r\u0000", checkCriterion: "c" } }],
      ["we-checkCriterion-C1", { ...base, workedError: { wrongJudgment: "a", rootCause: "r", checkCriterion: "c\u0085" } }],
      ["we-counterexample-META", { ...base, workedError: { wrongJudgment: "a", rootCause: "r", checkCriterion: "c", counterexample: "MEMORY_ENTRY_META_JSON:{}" } }],
      ["pr-clue-DEL", { ...base, principle: { clue: "a\u007f", abstraction: "b", carryConditions: "c", failureBoundary: "d" } }],
      ["pr-abstraction-CR", { ...base, principle: { clue: "a", abstraction: "b\r", carryConditions: "c", failureBoundary: "d" } }],
      ["pr-carryConditions-HEADER", { ...base, principle: { clue: "a", abstraction: "b", carryConditions: "MEMORY_ENTRY_HEADER_JSON:", failureBoundary: "d" } }],
      ["pr-failureBoundary-C0", { ...base, principle: { clue: "a", abstraction: "b", carryConditions: "c", failureBoundary: "d\u0007" } }],
    ];
    for (const [label, args] of badPayloads) {
      const res = validateToolCall("ls_propose", args);
      expect([label, res.ok]).toEqual([label, false]);
    }
  });

  test("O12-INT-08 E-1 & B-1 export leak-scan cleanup/CLI forms and build relative --out resolution + overlap refusal", () => {
    const sb = makeSandbox("08");
    const fakeRepo = createFakeRepo(sb.root, "Apache-2.0 sentinelterm\n");

    // Pre-existing empty outDir is emptied and kept when leak scan fails (O1.3 E-2); findings have exact keys [category, file].
    const outFail = join(sb.root, "preexisting-empty");
    mkdirSync(outFail);
    const rFail = runOssExport(fakeRepo, outFail, { privateTerms: ["sentinelterm"] });
    expect(rFail.ok).toBe(false);
    if (!rFail.ok && rFail.reason === "leak_scan_failed") {
      expect(rFail.findings.length).toBeGreaterThan(0);
      for (const f of rFail.findings) {
        expect(Object.keys(f).sort()).toEqual(["category", "file"]);
      }
    } else {
      throw new Error(`expected leak_scan_failed, got ${JSON.stringify(rFail)}`);
    }
    expect(lstatSync(outFail).isDirectory()).toBe(true);
    expect(readdirSync(outFail)).toEqual([]);

    // Clean export succeeds.
    const outOk = join(sb.root, "clean-out");
    expect(runOssExport(fakeRepo, outOk).ok).toBe(true);
    expect(existsSync(join(outOk, "MANIFEST.sha256"))).toBe(true);

    // Export CLI bad argument forms -> exit 2, nothing created.
    const untouchedOut = join(sb.root, "never-created");
    for (const badArgv of [
      [],
      ["--out"],
      ["--out", untouchedOut, "--unknown", "x"],
      ["--private-terms", join(sb.root, "t.txt"), "--out", untouchedOut],
      ["--out", untouchedOut, "--private-terms"],
      ["--out", untouchedOut, "--private-terms", join(sb.root, "missing-terms.txt")],
    ]) {
      const p = spawnSync(process.execPath, [EXPORT_SCRIPT, ...badArgv], { encoding: "utf8" });
      expect([badArgv.join(" "), p.status, existsSync(untouchedOut)]).toEqual([badArgv.join(" "), 2, false]);
    }

    // Export CLI exit 0 (clean) and exit 1 (leak_scan_failed) when running inside full repo.
    if (existsSync(join(REPO_ROOT, "docs/learning-scientist/oss/root"))) {
      const cliCleanOut = join(sb.root, "cli-clean");
      const pClean = spawnSync(process.execPath, [EXPORT_SCRIPT, "--out", cliCleanOut], { encoding: "utf8" });
      expect([pClean.status, JSON.parse(pClean.stdout).ok, existsSync(cliCleanOut)]).toEqual([0, true, true]);

      const termsPath = join(sb.root, "terms.txt");
      writeFileSync(termsPath, "# comment\napache\n");
      const cliFailOut = join(sb.root, "cli-fail");
      const pFail = spawnSync(process.execPath, [EXPORT_SCRIPT, "--out", cliFailOut, "--private-terms", termsPath], {
        encoding: "utf8",
      });
      expect([pFail.status, JSON.parse(pFail.stdout).reason, existsSync(cliFailOut)]).toEqual([1, "leak_scan_failed", false]);
    }

    // B-1: runOssBuild directly still refuses relative outDir.
    expect(runOssBuild(REPO_ROOT, "relative-dist", ["darwin-arm64"])).toEqual({ ok: false, reason: "out_invalid" });

    // B-1 CLI: relative --out overlapping repo is still refused (out_invalid, exit 1).
    const pInside = spawnSync(process.execPath, [BUILD_SCRIPT, "--out", "dist", "--targets", "host"], {
      cwd: REPO_ROOT,
      encoding: "utf8",
    });
    expect([pInside.status, JSON.parse(pInside.stdout).reason]).toEqual([1, "out_invalid"]);

    // B-1 CLI: relative --out outside repo resolves against cwd (reaches out_not_empty when non-empty, proving resolution works).
    const nonEmptySibling = join(sb.root, "existing-dist");
    mkdirSync(nonEmptySibling);
    writeFileSync(join(nonEmptySibling, "keep"), "x");
    const relFromRoot = relative(sb.root, nonEmptySibling);
    const pRel = spawnSync(process.execPath, [BUILD_SCRIPT, "--out", relFromRoot, "--targets", "host"], {
      cwd: sb.root,
      encoding: "utf8",
    });
    expect([pRel.status, JSON.parse(pRel.stdout).reason]).toEqual([1, "out_not_empty"]);
  });
});
