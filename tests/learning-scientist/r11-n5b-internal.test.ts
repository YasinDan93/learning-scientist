import { afterEach, describe, expect, test } from "bun:test";
import { spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import {
  similarTagHints,
  type TagCatalogueEntry,
} from "../../src/learning-scientist/core/tag-catalogue.ts";
import { runAgyHookEntry } from "../../src/learning-scientist/host/agy/hook-entry.ts";
import { createCodexHookRuntime } from "../../src/learning-scientist/host/codex/hook-runtime.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { ScientistKernel } from "../../src/learning-scientist/kernel.ts";
import {
  composeHookInjection,
  fitPressure,
  pressureLineFor,
} from "../../src/learning-scientist/session/recall-pipeline.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { InMemoryScientistRepository } from "../../src/learning-scientist/store/memory-repository.ts";
import { SqliteScientistRepository } from "../../src/learning-scientist/store/sqlite-repository.ts";
import {
  PROTOCOL_SCHEMA_VERSION,
  syncCanonicalSha256,
  type WorkspaceCoordinates,
} from "../../src/learning-scientist/store/types.ts";
import { initGitStream, makeGrant, makeLifecycle, makeRevision } from "./helpers.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const TMP_DIRS: string[] = [];

afterEach(() => {
  while (TMP_DIRS.length > 0) {
    rmSync(TMP_DIRS.pop()!, { recursive: true, force: true });
  }
});

function makeSandbox(wsOpts: Record<string, unknown> = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ls-n5b-int-")));
  TMP_DIRS.push(root);
  const ws = join(root, "ws");
  const home = join(root, "home");
  const lsHome = join(root, "ls-home");
  const cfgPath = join(root, "mcp.json");
  mkdirSync(ws, { recursive: true });
  mkdirSync(home, { recursive: true });
  mkdirSync(lsHome, { recursive: true });
  const env = { HOME: home, LEARNING_SCIENTIST_HOME: lsHome, PATH: process.env.PATH ?? "" };
  let clk = Date.UTC(2026, 11, 30, 10);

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

  const cli = (argv: readonly string[]) =>
    runLearningScientistCli({
      argv,
      env,
      forbiddenRoots: [],
      now: () => (clk += 60_000),
      confirm: () => "yes",
    });

  const remember = (key: string, summary: string, tags: string) => {
    const r = cli([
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
      "--apply",
    ]);
    expect(r.exitCode, r.stdout + r.stderr).toBe(0);
    return JSON.parse(r.stdout).revisionId as string;
  };

  const mcpCall = (name: string, args: Record<string, unknown>) => {
    const server = createLearningMcpServer({
      configPath: cfgPath,
      workspace: ws,
      forbiddenRoots: [],
      env,
      now: () => (clk += 1000),
    });
    expect(server.state).toBe("ready");
    return JSON.parse(
      server.handleLine(
        JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }),
      )!,
    );
  };

  return { root, ws, home, lsHome, cfgPath, env, writeMcpCfg, cli, remember, mcpCall };
}

describe("r11 N5b internal edge cases", () => {
  test("listRecentCorrections has exact parity between SQLite and InMemory repositories", () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "ls-n5b-repo-")));
    TMP_DIRS.push(dir);
    const dbPath = join(dir, "notebook.sqlite");
    const sqlite = new SqliteScientistRepository({ dbPath });
    const mem = new InMemoryScientistRepository();

    try {
      const grantA = makeGrant({ grantId: "g-a", projectNamespace: "proj-a", updatedAt: 100 });
      const grantB = makeGrant({ grantId: "g-b", projectNamespace: "proj-b", updatedAt: 100 });

      for (const repo of [sqlite, mem]) {
        repo.putGrant(grantA);
        repo.putGrant(grantB);
        const kernel = new ScientistKernel({ repository: repo, now: () => 200 });
        const coordsA = initGitStream(kernel, grantA, repo, "wt-a", "refs/heads/main", "commit-a", 100);
        const coordsB = initGitStream(kernel, grantB, repo, "wt-b", "refs/heads/main", "commit-b", 100);

        const commitRev = (
          coords: WorkspaceCoordinates,
          grantId: string,
          eventId: string,
          rev: ReturnType<typeof makeRevision>,
          retentionState: "active" | "erased",
        ) => {
          const ing = kernel.ingest({
            schemaVersion: PROTOCOL_SCHEMA_VERSION,
            coords,
            principal: grantA.principal,
            grantId,
            eventId,
            intent: "observe",
            authority: "authorized_user",
            sourceKind: "chat",
            text: rev.effectiveContent.summary,
            observedAt: 200,
            tags: rev.effectiveContent.tags,
          });
          if (ing.status !== "accepted") throw new Error("ingest failed");
          const stream = repo.getStreamEpoch(coords)!;
          const disp = [
            {
              eventId,
              sequence: ing.event.sequence,
              kind: "published_revision" as const,
              publishedRevisionId: rev.revisionId,
            },
          ];
          const commitId = `commit-${eventId}`;
          const lc = makeLifecycle({
            revisionId: rev.revisionId,
            projectNamespace: rev.projectNamespace,
            updatedAt: 200,
          });
          const settled = kernel.settle({
            schemaVersion: PROTOCOL_SCHEMA_VERSION,
            coords,
            principal: grantA.principal,
            grantId,
            expectedGrantGeneration: 1,
            expectedSnapshotRevision: stream.snapshotRevision,
            commitId,
            writerId: "test-writer",
            dispositions: disp,
            payloadDigest: syncCanonicalSha256({ commitId, disp, rev }),
            eventPayloadDigests: { [eventId]: ing.event.payloadDigest },
            newRevisions: [rev],
            newLifecycles: [lc],
            newEvidenceEdges: [],
            alignToHead: true,
            nowMs: 200,
          });
          expect(settled.status).toBe("published");
          if (retentionState === "erased") {
            repo.eraseRevision({
              projectNamespace: rev.projectNamespace,
              revisionId: rev.revisionId,
              erasureMarker: "erased-by-test",
              nowMs: 250,
            });
          }
        };

        const revA1 = makeRevision({
          revisionId: "rev-a1",
          projectNamespace: "proj-a",
          grantId: "g-a",
          claimKey: "claim.a1",
          label: "A1",
          summary: "A1",
          conditions: "Within this project.",
          detail: "Detail A1",
          tags: ["deploy"],
        });
        const revA2 = makeRevision({
          revisionId: "rev-a2",
          projectNamespace: "proj-a",
          grantId: "g-a",
          claimKey: "claim.a2",
          label: "A2",
          summary: "A2",
          conditions: "Within this project.",
          detail: "Detail A2",
          tags: ["deploy"],
        });
        const revErased = makeRevision({
          revisionId: "rev-erased",
          projectNamespace: "proj-a",
          grantId: "g-a",
          claimKey: "claim.erased",
          label: "Erased",
          summary: "Erased",
          conditions: "Within this project.",
          detail: "Detail Erased",
          tags: ["deploy"],
        });
        const revB1 = makeRevision({
          revisionId: "rev-b1",
          projectNamespace: "proj-b",
          grantId: "g-b",
          claimKey: "claim.b1",
          label: "B1",
          summary: "B1",
          conditions: "Within this project.",
          detail: "Detail B1",
          tags: ["deploy"],
        });

        commitRev(coordsA, "g-a", "ev-a1", revA1, "active");
        commitRev(coordsA, "g-a", "ev-a2", revA2, "active");
        commitRev(coordsA, "g-a", "ev-erased", revErased, "erased");
        commitRev(coordsB, "g-b", "ev-b1", revB1, "active");

        // Same timestamp tie-break must order by correctionId ASC.
        repo.recordCorrection({
          correctionId: "corr-b",
          revisionId: "rev-a1",
          field: "summary",
          originalText: "old",
          correctedText: "fixed b",
          reason: "reason b",
          correctedBy: "owner",
          correctedAt: 2000,
          protected: true,
        });
        repo.recordCorrection({
          correctionId: "corr-a",
          revisionId: "rev-a2",
          field: "conditions",
          originalText: "old",
          correctedText: "fixed a",
          reason: "reason a",
          correctedBy: "owner",
          correctedAt: 2000,
          protected: true,
        });
        repo.recordCorrection({
          correctionId: "corr-old",
          revisionId: "rev-a1",
          field: "detail",
          originalText: "old",
          correctedText: "fixed old",
          reason: "reason old",
          correctedBy: "owner",
          correctedAt: 1000,
          protected: true,
        });
        repo.recordCorrection({
          correctionId: "corr-erased",
          revisionId: "rev-erased",
          field: "summary",
          originalText: "old",
          correctedText: "should be hidden",
          reason: "hidden",
          correctedBy: "owner",
          correctedAt: 9000,
          protected: true,
        });
        repo.recordCorrection({
          correctionId: "corr-other-ns",
          revisionId: "rev-b1",
          field: "summary",
          originalText: "old",
          correctedText: "other project",
          reason: "other",
          correctedBy: "owner",
          correctedAt: 9000,
          protected: true,
        });
      }

      const sqlRes = sqlite.listRecentCorrections("proj-a", 5);
      const memRes = mem.listRecentCorrections("proj-a", 5);
      expect(sqlRes).toEqual(memRes);
      expect(sqlRes.map((c) => c.correctionId)).toEqual(["corr-a", "corr-b", "corr-old"]);
      expect(sqlite.listRecentCorrections("proj-a", 2).map((c) => c.correctionId)).toEqual([
        "corr-a",
        "corr-b",
      ]);
      expect(sqlite.listRecentCorrections("proj-a", 0)).toEqual([]);
      expect(mem.listRecentCorrections("proj-a", 0)).toEqual([]);
    } finally {
      sqlite.close();
      mem.close();
    }
  });

  test("submitting a consolidation package after a new correction arrives returns package_stale", () => {
    const s = makeSandbox();
    const rev = s.remember("deploy.rule", "Deploy carefully.", "deploy");
    const add = s.mcpCall("ls_raw_add", {
      kind: "user_statement",
      text: "Observe deployment timeout issue.",
      tags: ["deploy"],
    }).result.structuredContent;
    expect(add.status).toBe("ok");

    const pkg = s.mcpCall("ls_consolidate", {}).result.structuredContent.package;
    const rawId = pkg.rawItems[0].rawId as string;

    // A user records a correction after package preparation.
    const corr = s.cli([
      "review",
      "correct",
      "--workspace",
      s.ws,
      "--principal",
      "owner",
      "--id",
      rev,
      "--field",
      "summary",
      "--text",
      "Deploy only during weekday business hours.",
      "--reason",
      "clarify schedule",
      "--apply",
    ]);
    expect(corr.exitCode, corr.stdout + corr.stderr).toBe(0);

    const submit = s.mcpCall("ls_consolidate_submit", {
      packageId: pkg.packageId,
      rawIds: [rawId],
      results: [{ action: "discard", rawIds: [rawId], reason: "not needed", confidence: 0.9 }],
    }).result.structuredContent;
    expect(submit.status).toBe("package_stale");
  });

  test("fitPressure and composeHookInjection handle exact boundaries and pressure-only tag_table_only", () => {
    const p = { rawPending: 20, dynamicBytes: 512, suggested: true as const };
    const line = pressureLineFor(p);
    const lineBytes = Buffer.byteLength(line, "utf8");
    expect(lineBytes).toBeLessThanOrEqual(240);

    for (let b = 0; b <= lineBytes + 10; b += 1) {
      const fitted = fitPressure(p, b);
      expect(Buffer.byteLength(fitted.text, "utf8")).toBeLessThanOrEqual(b);
      if (b < lineBytes) {
        expect(fitted.included).toBe(false);
        expect(fitted.text).toBe("");
      } else {
        expect(fitted.included).toBe(true);
        expect(fitted.text).toBe(line);
      }
    }

    // Pressure-only with no notes and empty tag table still emits reason tag_table_only.
    const pressureOnly = composeHookInjection({
      notesContext: "",
      tagCatalogue: [],
      budgetBytes: 500,
      includeTagTable: true,
      pressure: p,
    });
    expect(pressureOnly.reason).toBe("tag_table_only");
    expect(pressureOnly.text).toBe(line);
    expect(pressureOnly.pressureIncluded).toBe(true);
  });

  test("Codex and AGY hooks append the pressure line only when tagTable is true and respect budgets", () => {
    const s = makeSandbox();
    s.remember("rel.rule", "Always run lint before merge.", "release");
    for (let i = 0; i < 20; i += 1) {
      expect(
        s.mcpCall("ls_raw_add", { kind: "user_statement", text: `raw ${i}`, tags: ["release"] })
          .result.structuredContent.status,
      ).toBe("ok");
    }

    const V = { matrixRevision: "p2a-matrix", status: "supported", version: "0.50.0" } as const;
    const ev = (prompt: string, turn: string) =>
      JSON.stringify({
        hook_event_name: "UserPromptSubmit",
        session_id: "sess-1",
        turn_id: turn,
        cwd: s.ws,
        prompt,
      });

    withLearningStorage({ root: s.lsHome, forbiddenRoots: [] }, () => {
      const off = createCodexHookRuntime({
        workspace: s.ws,
        authenticatedPrincipal: "owner",
        versionAssessment: V,
      }).onUserPromptSubmit(ev("something unrelated", "t-off"));
      expect(off.emission.stdout).toBe("");

      const on = createCodexHookRuntime({
        workspace: s.ws,
        authenticatedPrincipal: "owner",
        versionAssessment: V,
        tagTable: true,
      }).onUserPromptSubmit(ev("something unrelated", "t-on"));
      expect(on.reason).toBe("tag_table_only");
      expect(on.deliveryId).toBeNull();
      const ctx = JSON.parse(on.emission.stdout).hookSpecificOutput.additionalContext as string;
      expect(ctx).toContain("Consolidation pending: 20 raw items, 0 bytes of unconfirmed notes.");
    });

    // AGY hook entry with tagTable: true vs false.
    const conv = "4323534f-0000-4000-8000-0000000n5b01";
    const dataDir = join(s.root, "agy-data");
    const stateDir = join(s.root, "agy-state");
    mkdirSync(join(dataDir, "brain", conv, ".system_generated", "logs"), { recursive: true });
    mkdirSync(stateDir, { recursive: true });
    writeFileSync(join(dataDir, "brain", conv, ".system_generated", "logs", "transcript_full.jsonl"), "");

    const agyCfgPath = join(s.root, "agy-on.json");
    writeFileSync(
      agyCfgPath,
      JSON.stringify({
        schemaVersion: 1,
        workspace: s.ws,
        authenticatedPrincipal: "owner",
        agyVersion: "1.4.10",
        agyDataDir: dataDir,
        stateDir,
        storageRoot: s.lsHome,
        tagTable: true,
      }),
    );
    const agyStdin = JSON.stringify({
      conversationId: conv,
      invocationNum: 0,
      initialNumSteps: 1,
      workspacePaths: [s.ws],
      lastUserInput: "totally unrelated prompt",
    });
    const agyRes = runAgyHookEntry({
      argv: ["--config", agyCfgPath, "--event", "PreInvocation"],
      stdinText: agyStdin,
      forbiddenRoots: [],
      env: s.env,
    });
    expect(agyRes.reason).toBe("tag_table_only");
    expect(agyRes.deliveryId).toBeNull();
    expect(agyRes.stdout).toContain("Consolidation pending: 20 raw items, 0 bytes of unconfirmed notes.");
  });

  test("similarTagHints respects length thresholds, deduplicates proposed tags, and handles Unicode", () => {
    const catalogue: TagCatalogueEntry[] = [
      { tag: "api", display: "api", count: 5 },
      { tag: "auth", display: "Auth", count: 4 },
      { tag: "rate-limit", display: "rate-limit", count: 3 },
      { tag: "caf\u00e9s", display: "caf\u00e9s", count: 2 },
    ];
    // "apix" vs "api" -> shorter len 3 < 4 (not substring), both len < 5 (not edit dist 1) -> no match.
    // "authz" vs "auth" -> prefix, shorter len 4 >= 4 -> matches "Auth".
    // Duplicate normalized proposed tags ("Rate_Limit", "rate_limit") -> single hint.
    // NFD "cafe\u0301" (len 4) vs "cafés" (len 5) -> prefix with shorter len 4 >= 4 -> matches "cafés".
    const hints = similarTagHints(["apix", "authz", "Rate_Limit", "rate_limit", "cafe\u0301"], catalogue);
    expect(hints).toEqual([
      { tag: "authz", similarTo: "Auth", count: 4 },
      { tag: "rate_limit", similarTo: "rate-limit", count: 3 },
      { tag: "caf\u00e9", similarTo: "caf\u00e9s", count: 2 },
    ]);
  });

  test("new and modified modules load cleanly under Node --experimental-strip-types", () => {
    const nodeCheck = spawnSync(
      "node",
      [
        "--experimental-strip-types",
        "-e",
        [
          'import * as t from "./src/learning-scientist/core/tag-catalogue.ts";',
          'import * as p from "./src/learning-scientist/consolidation/package.ts";',
          'import * as c from "./src/learning-scientist/session/consolidation.ts";',
          'import * as r from "./src/learning-scientist/session/recall-pipeline.ts";',
          'if (typeof t.similarTagHints !== "function" || typeof p.buildConsolidationPackage !== "function" || typeof c.readSuggestedPressure !== "function" || typeof r.fitPressure !== "function" || typeof r.pressureLineFor !== "function") process.exit(1);',
        ].join(" "),
      ],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    expect(nodeCheck.status, nodeCheck.stderr).toBe(0);
  });
});
