import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DEFAULT_CONTEXT_BYTES, MAX_CONTEXT_BYTES } from "../../src/domain/delivery-snapshot.ts";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { TAG_CATALOGUE_HEADER, type TagCatalogueEntry } from "../../src/learning-scientist/core/tag-catalogue.ts";
import { loadAgyHookConfig, runAgyHookEntry } from "../../src/learning-scientist/host/agy/hook-entry.ts";
import { loadClaudeHookConfig } from "../../src/learning-scientist/host/claude-code/hook-entry.ts";
import { loadCodexHookConfig, runCodexHookEntry } from "../../src/learning-scientist/host/codex/hook-entry.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import {
  clampContextBudgetBytes,
  composeHookInjection,
  fitTagTable,
} from "../../src/learning-scientist/session/recall-pipeline.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const TMP_DIRS: string[] = [];

afterEach(() => {
  while (TMP_DIRS.length > 0) {
    rmSync(TMP_DIRS.pop()!, { recursive: true, force: true });
  }
});

function makeSandbox(wsOpts: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ls-n5a-int-")));
  TMP_DIRS.push(root);
  const ws = join(root, "ws");
  const home = join(root, "home");
  const lsHome = join(root, "ls-home");
  const cfgPath = join(root, "mcp.json");
  mkdirSync(ws, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(lsHome, { recursive: true });
  const env = { HOME: home, LEARNING_SCIENTIST_HOME: lsHome, PATH: process.env.PATH ?? "" };
  const writeMcpCfg = (extra: Record<string, unknown> = wsOpts) => {
    writeFileSync(
      cfgPath,
      JSON.stringify({
        schemaVersion: 1,
        storageRoot: lsHome,
        workspaces: [{ path: ws, authenticatedPrincipal: "owner", ...extra }],
      }),
    );
  };
  writeMcpCfg();

  const cli = (argv: readonly string[], extraEnv: Record<string, string> = {}) =>
    runLearningScientistCli({
      argv,
      env: { ...env, ...extraEnv },
      forbiddenRoots: [],
      confirm: () => "yes",
    });

  const remember = (key: string, summary: string, tags: string, conditions?: string) => {
    const argv = [
      "remember",
      "--workspace",
      ws,
      "--principal",
      "owner",
      "--key",
      key,
      "--summary",
      summary,
      "--tags",
      tags,
      ...(conditions ? ["--conditions", conditions] : []),
      "--apply",
    ];
    const r = cli(argv);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    return JSON.parse(r.stdout).revisionId as string;
  };

  const mcpCall = (name: string, args: Record<string, unknown>) => {
    const server = createLearningMcpServer({
      configPath: cfgPath,
      workspace: ws,
      forbiddenRoots: [],
      env,
    });
    expect(server.state).toBe("ready");
    const raw = JSON.parse(
      server.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      )!,
    );
    return raw;
  };

  return { root, ws, home, lsHome, cfgPath, env, writeMcpCfg, cli, remember, mcpCall };
}

describe("r11 N5a internal edge cases", () => {
  test("clampContextBudgetBytes defaults to 16384 and clamps to [0, 65536]", () => {
    expect(clampContextBudgetBytes(undefined)).toBe(DEFAULT_CONTEXT_BYTES);
    expect(clampContextBudgetBytes(Number.NaN)).toBe(DEFAULT_CONTEXT_BYTES);
    expect(clampContextBudgetBytes("123")).toBe(DEFAULT_CONTEXT_BYTES);
    expect(clampContextBudgetBytes(-50)).toBe(0);
    expect(clampContextBudgetBytes(1234.9)).toBe(1234);
    expect(clampContextBudgetBytes(MAX_CONTEXT_BYTES + 1000)).toBe(MAX_CONTEXT_BYTES);
  });

  test("fitTagTable and composeHookInjection enforce exact byte bounds at every small budget", () => {
    const entries: TagCatalogueEntry[] = Array.from({ length: 25 }, (_, i) => ({
      tag: `tag-${String(i).padStart(2, "0")}`,
      display: `tag-${String(i).padStart(2, "0")}`,
      count: i + 1,
    }));
    for (let b = 0; b <= 300; b += 1) {
      const fitted = fitTagTable(entries, b);
      expect(Buffer.byteLength(fitted.text, "utf8")).toBeLessThanOrEqual(b);
      if (fitted.included) {
        expect(fitted.text.startsWith(TAG_CATALOGUE_HEADER)).toBe(true);
      } else {
        expect(fitted.text).toBe("");
      }
    }

    const notes = "Note body line.";
    const noteBytes = Buffer.byteLength(notes, "utf8");
    for (let b = noteBytes; b <= noteBytes + 250; b += 1) {
      const res = composeHookInjection({
        notesContext: notes,
        tagCatalogue: entries,
        budgetBytes: b,
        includeTagTable: true,
      });
      expect(res.reason).toBe("injected");
      expect(Buffer.byteLength(res.text, "utf8")).toBeLessThanOrEqual(b);
      if (res.tagTableIncluded) {
        expect(res.text.startsWith(TAG_CATALOGUE_HEADER)).toBe(true);
        expect(res.text.endsWith(`\n\n${notes}`)).toBe(true);
      } else {
        expect(res.text).toBe(notes);
      }
    }

    const tableOnly = composeHookInjection({
      notesContext: "",
      tagCatalogue: entries,
      budgetBytes: 200,
      includeTagTable: true,
    });
    expect(tableOnly.reason).toBe("tag_table_only");
    expect(tableOnly.tagTableIncluded).toBe(true);
    expect(Buffer.byteLength(tableOnly.text, "utf8")).toBeLessThanOrEqual(200);

    const off = composeHookInjection({
      notesContext: "",
      tagCatalogue: entries,
      budgetBytes: 200,
      includeTagTable: false,
    });
    expect(off).toEqual({ text: "", reason: "no_context", tagTableIncluded: false });
  });

  test("expand returns limited under tight budget when detail overflows but summary/cue fits", () => {
    const s = makeSandbox();
    s.remember("seed", "Seed workspace authorization.", "seed");
    const longDetail = `Detailed guidance: ${"detail payload segment ".repeat(120)}end.`;
    const propRes = s.mcpCall("ls_propose", {
      claimKey: "exp.big",
      summary: "Short summary for exp.big.",
      conditions: "Within this project.",
      detail: longDetail,
      tags: ["expandtest"],
    });
    const revId = propRes.result.structuredContent.revisionId as string;
    expect(propRes.result.structuredContent.status).toBe("proposed");

    // Full default budget delivers level=detail.
    const full = s.mcpCall("ls_recall", { query: "unrelated", expand: "exp.big" }).result;
    expect(full.structuredContent.expanded).toEqual({
      claimKey: "exp.big",
      revisionId: revId,
      status: "delivered",
    });
    expect(full.structuredContent.context).toContain("level=detail");
    expect(full.structuredContent.context).toContain("detail payload segment");

    // Tight budget (1200 bytes) cannot hold ~2.8KB detail JSON, so it downgrades to summary -> limited.
    s.writeMcpCfg({ contextBudgetBytes: 1200 });
    const tight = s.mcpCall("ls_recall", { query: "unrelated", expand: "exp.big" }).result;
    expect(tight.structuredContent.status).toBe("injected");
    expect(tight.structuredContent.expanded).toEqual({
      claimKey: "exp.big",
      revisionId: revId,
      status: "limited",
    });
    expect(tight.structuredContent.context).toContain("Short summary for exp.big.");
    expect(tight.structuredContent.context).not.toContain("level=detail");
  });

  test("expand delivers auto-tier note with [AUTO / NOT USER-CONFIRMED] banner and hides rejected notes as not_found", () => {
    const s = makeSandbox({
      autoWrite: { enabled: true },
      consolidation: { rawPendingThreshold: 1 },
    });
    s.remember("seed.note", "Seed project decision.", "seed");

    const rawAdd = s.mcpCall("ls_raw_add", {
      kind: "user_statement",
      text: "Auto candidate observation about build caches.",
      tags: ["cache"],
    }).result.structuredContent;
    expect(rawAdd.status).toBe("ok");

    const pkgResp = s.mcpCall("ls_consolidate", { maxRawItems: 5 }).result.structuredContent;
    expect(pkgResp.status).toBe("ok");
    const pkg = pkgResp.package as { packageId: string; rawItems: { rawId: string }[] };
    const rawId = pkg.rawItems[0]!.rawId;

    const submit = s.mcpCall("ls_consolidate_submit", {
      packageId: pkg.packageId,
      rawIds: [rawId],
      results: [
        {
          action: "new",
          rawIds: [rawId],
          reason: "single observation agreed",
          confidence: 0.85,
          notes: [
            {
              claimKey: "auto.cache",
              kind: "decision",
              label: "Platform cache key",
              summary: "Cache keys should include the target platform to prevent cross-arch corruption.",
              conditions: "Applies to all build caches in this project.",
              detail:
                "Rule: include target platform in every build cache key. Method: prefix keys with os and arch. Example: darwin-arm64-v1.",
              tags: ["cache"],
            },
          ],
        },
      ],
    }).result.structuredContent;
    expect(submit.status, JSON.stringify(submit)).toBe("ok");
    const autoRevId = (submit.results as { revisionIds: string[] }[])[0]!.revisionIds[0]!;

    const expanded = s.mcpCall("ls_recall", { query: "unrelated", expand: "auto.cache" }).result;
    expect(expanded.structuredContent.status).toBe("injected");
    expect(expanded.structuredContent.expanded).toEqual({
      claimKey: "auto.cache",
      revisionId: autoRevId,
      status: "delivered",
    });
    expect(expanded.structuredContent.context).toContain("[AUTO / NOT USER-CONFIRMED]");
    expect(expanded.structuredContent.context).toContain("level=detail");
    expect(expanded.structuredContent.context).toContain("Rule: include target platform in every build cache key.");

    // Reject the auto note -> expand returns not_found identical to unknown key.
    const rej = s.cli([
      "review",
      "reject",
      "--workspace",
      s.ws,
      "--principal",
      "owner",
      "--id",
      autoRevId,
      "--reason",
      "not needed",
      "--apply",
    ]);
    expect(rej.exitCode, rej.stdout + rej.stderr).toBe(0);

    const afterReject = s.mcpCall("ls_recall", { query: "unrelated", expand: "auto.cache" }).result;
    const unknown = s.mcpCall("ls_recall", { query: "unrelated", expand: "never.existed" }).result;
    expect(afterReject.structuredContent.expanded).toEqual({
      claimKey: "auto.cache",
      revisionId: null,
      status: "not_found",
    });
    expect(unknown.structuredContent.expanded).toEqual({
      claimKey: "never.existed",
      revisionId: null,
      status: "not_found",
    });
  });

  test("all three hook config loaders strictly validate tagTable boolean values", () => {
    const s = makeSandbox();
    const codexHome = join(s.root, "codex-home");
    const agyDataDir = join(s.root, "agy-data");
    const agyStateDir = join(s.root, "agy-state");
    mkdirSync(codexHome, { recursive: true });
    mkdirSync(agyDataDir, { recursive: true });
    mkdirSync(agyStateDir, { recursive: true });

    const writeAndCheck = (
      name: string,
      doc: Record<string, unknown>,
      loader: (p: string) => { readonly ok: boolean },
    ) => {
      const p = join(s.root, name);
      writeFileSync(p, JSON.stringify(doc));
      return loader(p).ok;
    };

    for (const good of [true, false]) {
      expect(
        writeAndCheck(
          `claude-${String(good)}.json`,
          {
            schemaVersion: 1,
            workspace: s.ws,
            authenticatedPrincipal: "owner",
            claudeCodeVersion: "2.1.340",
            tagTable: good,
          },
          (p) => loadClaudeHookConfig(p, [], s.env),
        ),
      ).toBe(true);
      expect(
        writeAndCheck(
          `codex-${String(good)}.json`,
          {
            schemaVersion: 1,
            workspace: s.ws,
            authenticatedPrincipal: "owner",
            codexHome,
            codexVersion: "0.174.0-alpha.17",
            tagTable: good,
          },
          (p) => loadCodexHookConfig(p, []),
        ),
      ).toBe(true);
      expect(
        writeAndCheck(
          `agy-${String(good)}.json`,
          {
            schemaVersion: 1,
            workspace: s.ws,
            authenticatedPrincipal: "owner",
            agyVersion: "1.4.10",
            agyDataDir,
            stateDir: agyStateDir,
            tagTable: good,
          },
          (p) => loadAgyHookConfig(p, [], s.env),
        ),
      ).toBe(true);
    }

    for (const bad of ["yes", 1, null, "true", {}, []]) {
      expect(
        writeAndCheck(
          "claude-bad.json",
          {
            schemaVersion: 1,
            workspace: s.ws,
            authenticatedPrincipal: "owner",
            claudeCodeVersion: "2.1.340",
            tagTable: bad,
          },
          (p) => loadClaudeHookConfig(p, [], s.env),
        ),
      ).toBe(false);
      expect(
        writeAndCheck(
          "codex-bad.json",
          {
            schemaVersion: 1,
            workspace: s.ws,
            authenticatedPrincipal: "owner",
            codexHome,
            codexVersion: "0.174.0-alpha.17",
            tagTable: bad,
          },
          (p) => loadCodexHookConfig(p, []),
        ),
      ).toBe(false);
      expect(
        writeAndCheck(
          "agy-bad.json",
          {
            schemaVersion: 1,
            workspace: s.ws,
            authenticatedPrincipal: "owner",
            agyVersion: "1.4.10",
            agyDataDir,
            stateDir: agyStateDir,
            tagTable: bad,
          },
          (p) => loadAgyHookConfig(p, [], s.env),
        ),
      ).toBe(false);
    }

    // End-to-end Codex hook entry with tagTable: true vs false.
    s.remember("rel.rule", "Always run lint before merge.", "lint,merge");
    const codexOnPath = join(s.root, "codex-on.json");
    writeFileSync(
      codexOnPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: s.ws,
        authenticatedPrincipal: "owner",
        codexHome,
        codexVersion: "0.174.0-alpha.17",
        storageRoot: s.lsHome,
        tagTable: true,
      }),
    );
    const codexRes = runCodexHookEntry({
      argv: ["--config", codexOnPath],
      stdinText: JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: "sess-1",
        turn_id: "turn-1",
        cwd: s.ws,
        prompt: "totally unrelated words",
      }),
      forbiddenRoots: [],
      env: s.env,
    });
    expect(codexRes.reason).toBe("tag_table_only");
    expect(codexRes.deliveryId).toBeNull();
    expect(JSON.parse(codexRes.stdout).hookSpecificOutput.additionalContext).toContain(TAG_CATALOGUE_HEADER);

    // Invalid tagTable in AGY entry fails closed with config_invalid and "{}".
    const agyBadPath = join(s.root, "agy-entry-bad.json");
    writeFileSync(
      agyBadPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: s.ws,
        authenticatedPrincipal: "owner",
        agyVersion: "1.4.10",
        agyDataDir,
        stateDir: agyStateDir,
        tagTable: "yes",
      }),
    );
    const agyRes = runAgyHookEntry({
      argv: ["--config", agyBadPath, "--event", "PreInvocation"],
      stdinText: "{}",
      forbiddenRoots: [],
      env: s.env,
    });
    expect(agyRes.reason).toBe("config_invalid");
    expect(agyRes.stdout).toBe("{}");
  });

  test("CLI recall rejects whitespace-only query and control chars, and loads under Node strip-types", () => {
    const s = makeSandbox();
    s.remember("cli.k", "CLI recall test note.", "alpha");
    const base = ["recall", "--workspace", s.ws, "--principal", "owner"];

    expect(s.cli([...base, "--query", "   "]).exitCode).not.toBe(0);
    expect(s.cli([...base, "--expand", "bad\u0000key"]).exitCode).not.toBe(0);
    expect(s.cli([...base, "--tags", "MEMORY_ENTRY_META_JSON:x"]).exitCode).not.toBe(0);

    const ok = s.cli([...base, "--tags", "alpha", "--expand", "cli.k"], {
      CLAUDECODE: "1",
      CODEX_SANDBOX: "1",
      ANTIGRAVITY_AGENT: "1",
    });
    expect(ok.exitCode).toBe(0);
    const parsed = JSON.parse(ok.stdout);
    expect(parsed.status).toBe("injected");
    expect(parsed.expanded.status).toBe("delivered");

    const nodeCheck = spawnSync(
      "node",
      [
        "--experimental-strip-types",
        "-e",
        [
          'import * as p from "./src/learning-scientist/session/recall-pipeline.ts";',
          'import * as c from "./src/learning-scientist/cli/recall.ts";',
          'if (typeof p.runRecallPipeline !== "function" || typeof p.composeHookInjection !== "function" || typeof p.fitTagTable !== "function" || typeof p.readOnlyGate !== "function" || typeof c.runRecallCommand !== "function") process.exit(1);',
        ].join(" "),
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(nodeCheck.status, nodeCheck.stderr).toBe(0);
  });
});
