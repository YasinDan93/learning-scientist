// R1 frozen acceptance tests (design group, 0 model calls). Spec: docs/learning-scientist/product/r11-r1-spec.md.
// Implementers must not edit this file or r1-fixture.ts. Expected to FAIL on the 0.2.0 baseline (see spec §4).

import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { TEXT_PREFETCH_DEFAULTS, withInjectionDefaultLevelScope } from "../../src/learning-scientist/core/text-prefetch.ts";
import { runClaudeHookEntry } from "../../src/learning-scientist/host/claude-code/hook-entry.ts";
import { renderCompiledNoteSegmentForHost } from "../../src/learning-scientist/host/codex/codex-adapter.ts";
import { inspectEntryWithTrust } from "../../src/learning-scientist/host/trusted-intake.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { runRecallPipeline } from "../../src/learning-scientist/session/recall-pipeline.ts";
import { withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";
import { makeR1Fixture, R1_NOTES } from "./r1-fixture.ts";

const REPO_ROOT = resolve(import.meta.dir, "../..");
const BASELINE_DEFAULT_BYTES = 12_813; // 0.2.0 default render of the 12-note fixture (all at level=detail)
const ALL_TAGS = ["pagination", "timezone", "retry", "config", "cache", "logging", "queue", "secrets", "batch", "flags", "disk", "限流"];
const META_MARKERS = ["MEMORY_ENTRY_META_JSON", "MEMORY_ENTRY_HEADER_JSON"];
const bytes = (s: string) => Buffer.byteLength(s, "utf8");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});
const tmp = (p: string) => {
  const d = realpathSync(mkdtempSync(join(tmpdir(), p)));
  tempDirs.push(d);
  return d;
};

type Seg = { claimKey: string; level: string; text: string };
function compileAll(f: ReturnType<typeof makeR1Fixture>, extra: Record<string, unknown> = {}) {
  const res = (extra.__legacy === true ? (fn: () => unknown) => fn() : (fn: () => unknown) => withInjectionDefaultLevelScope("summary", fn as never))(() =>
    f.kernel.compile({
      coords: f.coords,
      principal: "owner",
      grantId: f.grant.grantId,
      input: "How do we paginate sync jobs?",
      tags: ALL_TAGS,
      budgetBytes: 16_384,
      textPrefetch: TEXT_PREFETCH_DEFAULTS,
      nowMs: f.now() + 5000,
      ...Object.fromEntries(Object.entries(extra).filter(([k]) => k !== "__legacy")),
    } as never),
  ) as ReturnType<typeof f.kernel.compile>;
  if (res.status !== "ready") throw new Error(`compile status ${res.status}`);
  const segs = [...res.payload.mandatory, ...res.payload.history] as unknown as Seg[];
  const rendered = new Map<string, string>();
  for (const s of segs) rendered.set(s.claimKey, renderCompiledNoteSegmentForHost(s as never));
  return { res, segs, rendered };
}
const headerTokens = (rendered: string): string[] =>
  rendered.split("\n")[0]!.replace(/^\[/, "").replace(/\]$/, "").split(" | ");
const trustTokens = (rendered: string): string[] =>
  headerTokens(rendered).filter((t) => !t.startsWith("level=") && !t.startsWith("evidence=") && !t.startsWith("date=")).sort();

// Trust header expected per claim (baseline 0.2.0 header minus level= and evidence=), frozen.
const EXPECTED_TRUST: Record<string, string[]> = {
  "r1.mandatory.secrets": ["status=current", "validity=supported_in_context", "rev=rev-r1-7", "scope=project", "claim=r1.mandatory.secrets", "mandatory=true", "pinned=true"],
  "r1.auto.logging": ["status=conditional", "validity=proposed", "rev=rev-r1-6", "scope=project", "claim=r1.auto.logging", "requires_inspection=true", "proof=unverified"],
  "r1.conditions.only": ["status=current", "validity=supported_in_context", "rev=rev-r1-12", "scope=project", "claim=r1.conditions.only"],
  "r1.err.timezone": ["status=conditional", "validity=proposed", "rev=rev-r1-2", "scope=project", "claim=r1.err.timezone", "requires_inspection=true", "proof=unverified"],
  "r1.filler.a": ["status=current", "validity=supported_in_context", "rev=rev-r1-10", "scope=project", "claim=r1.filler.a"],
  "r1.filler.b": ["status=current", "validity=supported_in_context", "rev=rev-r1-11", "scope=project", "claim=r1.filler.b"],
  "r1.invalidated.queue": ["status=stale_requires_inspection", "validity=supported_in_context", "rev=rev-r1-8", "scope=project", "claim=r1.invalidated.queue", "requires_inspection=true", "invalidation=superseded_by_v2_migration"],
  "r1.legacy.config": ["status=current", "validity=supported_in_context", "rev=rev-r1-4", "scope=project", "claim=r1.legacy.config"],
  "r1.principle.retry": ["status=conditional", "validity=proposed", "rev=rev-r1-3", "scope=project", "claim=r1.principle.retry", "requires_inspection=true", "proof=unverified"],
  "r1.proposal.cache": ["status=conditional", "validity=proposed", "rev=rev-r1-5", "scope=project", "claim=r1.proposal.cache", "requires_inspection=true"],
  "r1.rule.pagination": ["status=conditional", "validity=proposed", "rev=rev-r1-1", "scope=project", "claim=r1.rule.pagination", "requires_inspection=true", "proof=unverified"],
  "r1.zh.limit": ["status=current", "validity=supported_in_context", "rev=rev-r1-9", "scope=project", "claim=r1.zh.limit"],
};
for (const k of Object.keys(EXPECTED_TRUST)) EXPECTED_TRUST[k]!.sort();
const EXPECTED_BANNER: Record<string, string> = {
  "r1.auto.logging": "[AUTO / NOT USER-CONFIRMED]",
  "r1.err.timezone": "[PROPOSED / UNVERIFIED]",
  "r1.principle.retry": "[PROPOSED / UNVERIFIED]",
  "r1.proposal.cache": "[PROPOSED / UNVERIFIED]",
  "r1.rule.pagination": "[PROPOSED / UNVERIFIED]",
};

describe("R1 frozen: kernel-level default level, bytes, trust fidelity, META removal", () => {
  test("1. default (no explicit read): every note is summary level, no detail body leaks, mandatory flags kept", () => {
    const f = makeR1Fixture();
    const { segs, rendered } = compileAll(f);
    try {
      expect(segs.length).toBe(R1_NOTES.length);
      for (const n of R1_NOTES) {
        const seg = segs.find((s) => s.claimKey === n.claimKey)!;
        expect(seg.level, n.claimKey).toBe("summary");
        expect(rendered.get(n.claimKey)!, n.claimKey).not.toContain(n.detailToken);
        expect(rendered.get(n.claimKey)!, n.claimKey).toContain(n.summary);
      }
    } finally {
      f.repo.close?.();
    }
  });

  test("2. explicit read upgrades only that note to detail; the others stay summary", () => {
    const f = makeR1Fixture();
    const { res, segs, rendered } = compileAll(f, { read: { claimKey: "r1.err.timezone", level: "detail" } });
    try {
      expect((res as { readStatus?: string }).readStatus).toBe("delivered");
      for (const n of R1_NOTES) {
        const seg = segs.find((s) => s.claimKey === n.claimKey)!;
        if (n.claimKey === "r1.err.timezone") {
          expect(seg.level).toBe("detail");
          expect(rendered.get(n.claimKey)!).toContain(n.detailToken);
        } else {
          expect(seg.level, n.claimKey).toBe("summary");
          expect(rendered.get(n.claimKey)!, n.claimKey).not.toContain(n.detailToken);
        }
      }
    } finally {
      f.repo.close?.();
    }
  });

  test("3. default render is at most 50% of the 0.2.0 baseline bytes", () => {
    const f = makeR1Fixture();
    const { rendered } = compileAll(f);
    try {
      const total = bytes([...rendered.values()].join("\n"));
      expect(total).toBeLessThanOrEqual(Math.floor(BASELINE_DEFAULT_BYTES / 2));
    } finally {
      f.repo.close?.();
    }
  });

  test("3b. direct kernel callers outside the injection scope keep the 0.2.0 default (detail)", () => {
    const f = makeR1Fixture();
    try {
      const { segs } = compileAll(f, { __legacy: true });
      expect(segs.length).toBe(R1_NOTES.length);
      for (const s of segs) expect(s.level, s.claimKey).toBe("detail");
    } finally {
      f.repo.close?.();
    }
  });

  test("4. no META/HEADER marker or raw meta JSON in any rendering (default and detail)", () => {
    const f = makeR1Fixture();
    try {
      const d = compileAll(f);
      const x = compileAll(f, { read: { claimKey: "r1.err.timezone", level: "detail" } });
      const y = compileAll(f, { read: { claimKey: "r1.principle.retry", level: "detail" } });
      for (const set of [d, x, y]) {
        for (const [k, text] of set.rendered) {
          for (const m of META_MARKERS) expect(text, `${k} ${m}`).not.toContain(m);
          expect(text, k).not.toContain('"schemaVersion"');
          expect(text, k).not.toContain("requestDigest");
        }
      }
    } finally {
      f.repo.close?.();
    }
  });

  test("5. detail rendering keeps worked-error and principle payload as readable text (no information lost by removing META)", () => {
    const f = makeR1Fixture();
    try {
      const we = compileAll(f, { read: { claimKey: "r1.err.timezone", level: "detail" } }).rendered.get("r1.err.timezone")!;
      expect(we).toContain("Assumed server midnight equals tenant midnight.");
      expect(we).toContain("Date truncation used the process timezone.");
      expect(we).toContain("Aggregate a tenant at UTC+9 and confirm the first bucket starts at their local midnight.");
      const pr = compileAll(f, { read: { claimKey: "r1.principle.retry", level: "detail" } }).rendered.get("r1.principle.retry")!;
      expect(pr).toContain("Retries that outlive the caller waste capacity.");
      expect(pr).toContain("Bound retries by time budget.");
      expect(pr).toContain("Call is idempotent and has a deadline.");
      expect(pr).toContain("Streaming uploads cannot be replayed.");
    } finally {
      f.repo.close?.();
    }
  });

  test("6. trust header fidelity: every trust token kept, banners kept, evidence only at detail level", () => {
    const f = makeR1Fixture();
    try {
      const d = compileAll(f);
      for (const [k, text] of d.rendered) {
        expect(trustTokens(text), k).toEqual(EXPECTED_TRUST[k]!);
        expect(headerTokens(text).some((t) => t.startsWith("evidence=")), `${k} evidence at summary`).toBe(false);
        if (EXPECTED_BANNER[k]) expect(text, k).toContain(EXPECTED_BANNER[k]!);
      }
      const x = compileAll(f, { read: { claimKey: "r1.legacy.config", level: "detail" } });
      const dh = x.rendered.get("r1.legacy.config")!;
      expect(headerTokens(dh).some((t) => t.startsWith("evidence="))).toBe(true);
      expect(trustTokens(dh)).toEqual(EXPECTED_TRUST["r1.legacy.config"]!);
    } finally {
      f.repo.close?.();
    }
  });

  test("7. no segment repeats the same non-empty line (detail level and summary level)", () => {
    const f = makeR1Fixture();
    try {
      const sets = [
        compileAll(f),
        compileAll(f, { read: { claimKey: "r1.legacy.config", level: "detail" } }),
        compileAll(f, { read: { claimKey: "r1.err.timezone", level: "detail" } }),
      ];
      const stripBanner = (l: string) => l.replace(/^(\[[A-Z][A-Za-z \/\-]+\]\s*)+/, "");
      for (const set of sets) {
        for (const [k, text] of set.rendered) {
          const lines = text.split("\n").slice(1).map((l) => stripBanner(l.trim())).filter((l) => l.length > 0);
          expect(new Set(lines).size, `${k} duplicate line`).toBe(lines.length);
        }
      }
    } finally {
      f.repo.close?.();
    }
  });

  test("8. text prefetch matches on conditions even when applicability differs", () => {
    const f = makeR1Fixture();
    try {
      const res = withInjectionDefaultLevelScope("summary", () =>
        f.kernel.compile({
          coords: f.coords,
          principal: "owner",
          grantId: f.grant.grantId,
          input: "quarantine mount",
          tags: [],
          budgetBytes: 16_384,
          textPrefetch: TEXT_PREFETCH_DEFAULTS,
          nowMs: f.now() + 5000,
        } as never),
      );
      expect(res.status).toBe("ready");
      if (res.status !== "ready") return;
      const keys = new Set([...res.payload.mandatory, ...res.payload.history].map((s) => s.claimKey));
      expect(keys.has("r1.conditions.only")).toBe(true);
      // and an unrelated query does not pull it in
      const none = f.kernel.compile({
        coords: f.coords,
        principal: "owner",
        grantId: f.grant.grantId,
        input: "completely unrelated gardening question",
        tags: [],
        budgetBytes: 16_384,
        textPrefetch: TEXT_PREFETCH_DEFAULTS,
        nowMs: f.now() + 6000,
      } as never);
      if (none.status === "ready") {
        const k2 = new Set([...none.payload.mandatory, ...none.payload.history].map((s) => s.claimKey));
        expect(k2.has("r1.conditions.only")).toBe(false);
      }
    } finally {
      f.repo.close?.();
    }
  });
});

describe("R1 frozen: real paths (CLI remember -> recall pipeline, Claude hook, ls_inspect)", () => {
  function setup() {
    const root = tmp("r1-real-");
    const home = join(root, "home");
    const ws = join(root, "ws");
    const ls = join(root, "lsh");
    mkdirSync(home, { recursive: true });
    mkdirSync(ws, { recursive: true });
    const env = { HOME: home, USERPROFILE: home, LEARNING_SCIENTIST_HOME: ls };
    let clk = Date.UTC(2026, 11, 30, 12);
    const cli = (argv: string[]) => runLearningScientistCli({ argv, env, forbiddenRoots: [], now: () => (clk += 60_000), confirm: () => "yes" });
    const r = cli([
      "remember", "--workspace", ws, "--principal", "owner", "--key", "backup.zstd",
      "--summary", "Use zstd compression level 3 for nightly backups.",
      "--conditions", "Applies to nightly backup jobs only.",
      "--tags", "backup,compression", "--apply",
    ]);
    expect(r.exitCode).toBe(0);
    return { root, ws, ls, env, cli, clk: () => clk };
  }
  const query = "How should we compress nightly backups?";

  test("9. runRecallPipeline default: summary level, no META, no repeated lines; expand gives detail without META", () => {
    const s = setup();
    withLearningStorage({ root: s.ls, forbiddenRoots: [] }, () => {
      const rp = runRecallPipeline({ workspace: s.ws, principal: "owner", query, textPrefetch: TEXT_PREFETCH_DEFAULTS, nowMs: s.clk() + 1000 });
      expect(rp.status).toBe("injected");
      expect(rp.context).toContain("level=summary");
      expect(rp.context).not.toContain("level=detail");
      expect(rp.context).not.toContain("MEMORY_ENTRY_META_JSON");
      expect(headerTokens(rp.context).some((t) => t.startsWith("evidence="))).toBe(false);
      const lines = rp.context.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
      expect(new Set(lines).size).toBe(lines.length);

      const ex = runRecallPipeline({ workspace: s.ws, principal: "owner", query, expand: "backup.zstd", textPrefetch: TEXT_PREFETCH_DEFAULTS, nowMs: s.clk() + 2000 });
      expect(ex.context).toContain("level=detail");
      expect(ex.context).not.toContain("MEMORY_ENTRY_META_JSON");
      const exLines = ex.context.split("\n").map((l) => l.trim()).filter((l) => l.length > 0);
      expect(new Set(exLines).size).toBe(exLines.length);
    });
  });

  test("10. Claude Code hook injection: summary level and no META", () => {
    const s = setup();
    const cfg = join(s.root, "cc.json");
    writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, workspace: s.ws, authenticatedPrincipal: "owner", claudeCodeVersion: "2.1.340", tagTable: true, textPrefetch: true }));
    const out = runClaudeHookEntry({
      argv: ["--config", cfg],
      stdinText: JSON.stringify({ session_id: "s-r1", prompt_id: "p-r1", cwd: s.ws, hook_event_name: "UserPromptSubmit", prompt: query }),
      forbiddenRoots: [],
      env: s.env,
    });
    const ctx = JSON.parse(out.stdout).hookSpecificOutput.additionalContext as string;
    expect(ctx).toContain("level=summary");
    expect(ctx).not.toContain("level=detail");
    expect(ctx).not.toContain("MEMORY_ENTRY_META_JSON");
  });

  test("11. ls_inspect rendered detail carries no META marker or raw meta JSON", () => {
    const s = setup();
    withLearningStorage({ root: s.ls, forbiddenRoots: [] }, () => {
      const rp = runRecallPipeline({ workspace: s.ws, principal: "owner", query, textPrefetch: TEXT_PREFETCH_DEFAULTS, nowMs: s.clk() + 1000 });
      const rev = /rev=([^ |\]]+)/.exec(rp.context)![1]!;
      const insp = inspectEntryWithTrust({ workspace: s.ws, revisionId: rev, principal: "owner", nowMs: s.clk() + 3000 });
      expect(insp.status).toBe("ok");
      const rendered = insp.renderedDetail ?? "";
      expect(rendered.length).toBeGreaterThan(0);
      for (const m of META_MARKERS) expect(rendered).not.toContain(m);
      expect(rendered).not.toContain('"schemaVersion"');
      expect(insp.trust).toBeDefined();
    });
  });
});

// R1.2 (2026-12-16) supersedes the two conditional ls_inspect/ls_status sentences; see r11-r1-2-spec.md §4.
describe("R1 frozen: usage guidance for ls_inspect / ls_status", () => {
  test("12. MCP server instructions: no unconditional ls_inspect/ls_status advice, core tools named", () => {
    const srv = createLearningMcpServer({ configPath: "/nonexistent/r1.json" });
    const init = JSON.parse(srv.handleLine(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }))!);
    const inst = init.result.instructions as string;
    expect(inst).not.toContain("ls_inspect for note trust");
    expect(inst).not.toContain("ls_status for checkpoints");
    expect(inst).toContain("ls_recall");
    expect(inst).toContain("ls_propose");
  });

  test("13. MCP rules template carries no unconditional checkpoint or trust-inspection rule", () => {
    const rules = readFileSync([join(REPO_ROOT, "docs/learning-scientist/oss/templates/mcp/rules.md"), join(REPO_ROOT, "templates/mcp/rules.md")].find(existsSync)!, "utf8");
    expect(rules).not.toContain("respect the active checkpoint (`ls_status`)");
    expect(rules).not.toContain("check their trust with `ls_inspect` before relying on them");
  });
});
