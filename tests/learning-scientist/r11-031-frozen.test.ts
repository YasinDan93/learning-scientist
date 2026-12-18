// 0.3.1 frozen acceptance (design group, 0 model calls). Spec: r11-031-spec.md.
// Implementers must not edit this file.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { runCodexHookEntry } from "../../src/learning-scientist/host/codex/hook-entry.ts";
import { assessCodexVersion } from "../../src/learning-scientist/host/codex/version-matrix.ts";
import { assessAgyVersion } from "../../src/learning-scientist/host/agy/version-matrix.ts";
import { assessClaudeCodeVersion } from "../../src/learning-scientist/host/claude-code/version-matrix.ts";
import { createTrustedHostCapabilities } from "../../src/learning-scientist/host/trusted-intake.ts";
import { externalWorkspaceDir, withLearningStorage } from "../../src/learning-scientist/session/storage-locator.ts";

const REPO = resolve(import.meta.dir, "../..");
const PROMPT = "release checklist";
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

function makeEnv() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "r031-")));
  dirs.push(base);
  const ws = join(base, "ws");
  const root = join(base, "home", ".learning-scientist");
  const fakeTmp = join(base, "sandbox-tmp");
  for (const d of [ws, fakeTmp, join(root, "config")]) mkdirSync(d, { recursive: true });
  mkdirSync(externalWorkspaceDir(root, ws), { recursive: true });
  return { base, ws, root, fakeTmp };
}
type Env = ReturnType<typeof makeEnv>;
const inStore = <T>(e: Env, fn: () => T): T => withLearningStorage({ root: e.root, forbiddenRoots: [e.fakeTmp] }, fn);

function seedOne(e: Env): void {
  inStore(e, () => {
    const caps = createTrustedHostCapabilities({ workspace: e.ws, authenticatedPrincipal: "owner" });
    expect(caps.userTurn.recordUserDecision({ eventId: "ev-1", claimKey: "rule.a", summary: "Release checklist: count rows first.", conditions: "Within this repository.", tags: ["release", "checklist"] }).accepted).toBe(true);
  });
}

function codexHook(e: Env, version: string, event: Record<string, unknown>) {
  const home = join(e.base, "codex-home");
  mkdirSync(home, { recursive: true });
  const cfg = join(e.base, "codex.json");
  writeFileSync(cfg, JSON.stringify({ schemaVersion: 1, workspace: e.ws, authenticatedPrincipal: "owner", codexHome: home, codexVersion: version, tagTable: true, textPrefetch: true }));
  return runCodexHookEntry({
    argv: ["--config", cfg],
    stdinText: JSON.stringify({ session_id: "s-031", turn_id: "t-031", cwd: e.ws, model: "m", permission_mode: "default", transcript_path: null, ...event }),
    forbiddenRoots: [e.fakeTmp],
    env: { LEARNING_SCIENTIST_HOME: e.root },
  });
}
const PROMPT_EVENT = { hook_event_name: "UserPromptSubmit", prompt: PROMPT };
const TOOL_EVENT = { hook_event_name: "PostToolUse", tool_name: "Bash", tool_input: { command: "echo ok" }, tool_response: "ok", tool_use_id: "call-1" };
// Owner 2026-12-18: all hosts are forward compatible; a minor upgrade must not disable the hook.
const NEWER = ["0.174.0-alpha.17", "0.175.0-alpha.0", "0.175.0", "0.179.0-alpha.5.1", "0.179.0-alpha.5", "0.180.0-alpha.1", "0.200.3", "0.999.0"];
const REFUSED = ["0.173.0", "0.174.0-alpha.16", "1.0.0", "0.179.0-beta.1", "0.179", "0.179.0-alpha.", "0.179.0-alpha.x", "newest"];

describe("0.3.1 Codex forward compatibility", () => {
  test("1. a newer Codex gets notes injected at prompt time", () => {
    const e = makeEnv();
    seedOne(e);
    for (const v of NEWER) {
      expect([v, assessCodexVersion(v).status]).toEqual([v, "supported"]);
      const res = codexHook(e, v, PROMPT_EVENT);
      expect([v, res.reason]).toEqual([v, "injected"]);
      expect(res.stdout, v).toContain("claim=rule.a");
    }
  });

  test("2. older, next-major and malformed versions stay refused", () => {
    const e = makeEnv();
    seedOne(e);
    for (const v of REFUSED) {
      const res = codexHook(e, v, PROMPT_EVENT);
      expect([v, res.reason, res.stdout]).toEqual([v, "unsupported_version", ""]);
    }
  });

  test("3. receipts are no longer gated on the minor version", () => {
    const e = makeEnv();
    seedOne(e);
    for (const v of NEWER) expect(codexHook(e, v, TOOL_EVENT).reason, v).not.toBe("unsupported_version");
    for (const v of REFUSED) expect([v, codexHook(e, v, TOOL_EVENT).reason]).toEqual([v, "unsupported_version"]);
  });

  test.skipIf(process.platform === "win32")("4. install and doctor accept a newer Codex", () => {
    const e = makeEnv();
    const home = join(e.base, "h");
    const codexHome = join(e.base, "codex-home");
    const bin = join(e.base, "ls-bin");
    for (const d of [home, codexHome]) mkdirSync(d, { recursive: true });
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o755);
    const env = { HOME: home, USERPROFILE: home, LEARNING_SCIENTIST_HOME: e.root, CODEX_HOME: codexHome };
    const cli = (argv: string[]) => runLearningScientistCli({ argv, env, forbiddenRoots: [], now: () => Date.UTC(2026, 11, 30), confirm: () => "yes" });
    const install = (version: string, extra: string[] = []) => cli(["install", "--host", "codex", "--workspace", e.ws, "--principal", "owner", "--host-version", version, "--bin", bin, ...extra]);
    expect(install("0.173.0").exitCode).not.toBe(0);
    expect(install("0.180.0-alpha.1", ["--apply"]).exitCode).toBe(0);
    const doc = JSON.parse(cli(["doctor", "--host", "codex", "--workspace", e.ws]).stdout) as { entries: { versionSupported: boolean }[] };
    expect(doc.entries[0]!.versionSupported).toBe(true);
  });

  test("7. the other two hosts already accept the next minor version", () => {
    expect(assessClaudeCodeVersion("2.9.0").status).toBe("supported");
    expect(assessAgyVersion("1.99.0").status).toBe("supported");
    expect(assessAgyVersion("2.99.0").status).toBe("supported");
  });
});

describe("0.3.1 release workflow", () => {
  const workflow = (name: string) => readFileSync([join(REPO, "docs/learning-scientist/oss/root/.github/workflows", name), join(REPO, ".github/workflows", name)].find(existsSync)!, "utf8").replaceAll("\r\n", "\n");

  test("5. the publish job checks out the notes and never falls back to generated notes", () => {
    const release = workflow("release.yml");
    const publish = release.slice(release.indexOf("\n  publish:"));
    expect(publish).toContain("actions/checkout@");
    expect(publish.indexOf("actions/checkout@")).toBeLessThan(publish.indexOf("actions/download-artifact@"));
    expect(publish).toContain("--notes-file");
    expect(release).not.toContain("--generate-notes");
  });

  test("6. actions are pinned to commits that run on Node 24", () => {
    const pins: Record<string, string> = {
      "actions/checkout": "3d3c42e5aac5ba805825da76410c181273ba90b1",
      "actions/setup-node": "8fccf151e3ba8038c300f83b40c8fd1e94f9c5ce",
      "actions/upload-artifact": "cf430e030ddbb5b0abf93d22962f4752f3646cd9",
      "actions/download-artifact": "9000827ccba6bdab643e8b6fd33ac0654aef8333",
      "oven-sh/setup-bun": "0c5077e51419868618aeaa5fe8019c62421857d6",
    };
    for (const name of ["ci.yml", "release.yml"]) {
      const uses = workflow(name).split("\n").filter((l) => l.trim().startsWith("uses:") || l.trim().startsWith("- uses:"));
      expect(uses.length, name).toBeGreaterThan(0);
      for (const line of uses) {
        const [action, ref] = line.slice(line.indexOf("uses:") + 5).trim().split(" ")[0]!.split("@");
        expect([name, action, ref]).toEqual([name, action, pins[action!]]);
      }
    }
  });
});
