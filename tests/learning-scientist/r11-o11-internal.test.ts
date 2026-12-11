// r11 O1.1 internal test suite (Handoff §4.9).
// Offline, zero external model calls, zero network access, never runs real hosts, never touches real home dirs.

import { afterEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import {
  AGENT_ENV_MARKERS,
  escapeTerminalControls,
  type ConfirmFn,
} from "../../src/learning-scientist/cli/memory.ts";
import { proposeEntry } from "../../src/learning-scientist/session/proposals.ts";
import {
  withLearningStorage,
  workspaceProjectNamespace,
} from "../../src/learning-scientist/session/storage-locator.ts";
import { removeDirWithRetry } from "./helpers.ts";

const NOW_BASE = Date.UTC(2026, 11, 9, 1, 0, 0);
const cleanupDirs: string[] = [];

afterEach(() => {
  while (cleanupDirs.length > 0) {
    removeDirWithRetry(cleanupDirs.pop()!);
  }
});

interface Sandbox {
  readonly root: string;
  readonly home: string;
  readonly ws: string;
  readonly fakeTmp: string;
  readonly lsHome: string;
  readonly env: Record<string, string>;
}

function makeSandbox(tag: string): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), `o11-int-${tag}-`)));
  cleanupDirs.push(root);
  const home = join(root, "home");
  const ws = join(root, "ws");
  const fakeTmp = join(root, "sandbox-tmp");
  const lsHome = join(home, ".learning-scientist");
  for (const d of [home, ws, fakeTmp]) {
    mkdirSync(d, { recursive: true });
  }
  return { root, home, ws, fakeTmp, lsHome, env: { HOME: home } };
}

interface SpyConfirmer extends ConfirmFn {
  readonly prompts: string[];
}

function makeConfirmer(fn: (prompt: string) => string | null): SpyConfirmer {
  const prompts: string[] = [];
  const wrapped = ((prompt: string) => {
    prompts.push(prompt);
    return fn(prompt);
  }) as SpyConfirmer;
  (wrapped as { prompts: string[] }).prompts = prompts;
  return wrapped;
}

function runCli(
  sb: Sandbox,
  argv: readonly string[],
  opts: {
    readonly confirm?: ConfirmFn;
    readonly envOver?: Record<string, string | undefined>;
    readonly nowMs?: number;
  } = {},
) {
  return runLearningScientistCli({
    argv,
    env: { ...sb.env, ...(opts.envOver ?? {}) },
    forbiddenRoots: [sb.fakeTmp],
    now: () => opts.nowMs ?? NOW_BASE,
    ...(opts.confirm !== undefined ? { confirm: opts.confirm } : {}),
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

function rememberBase(sb: Sandbox, extra: readonly string[] = []): string[] {
  return [
    "remember",
    "--workspace", sb.ws,
    "--principal", "owner",
    "--key", "release.rule",
    "--summary", "Always run unit tests before merge.",
    "--tags", "release,tests",
    ...extra,
  ];
}

function auditFileFor(sb: Sandbox): string {
  const ns = workspaceProjectNamespace(realpathSync(sb.ws));
  return join(sb.lsHome, "logs", `cli-${ns}.jsonl`);
}

function createProposal(sb: Sandbox, eventId: string, key: string, summary: string, tags: string[]): string {
  const res = withLearningStorage({ root: sb.lsHome, forbiddenRoots: [sb.fakeTmp] }, () =>
    proposeEntry({ workspace: realpathSync(sb.ws), eventId, claimKey: key, summary, tags }),
  );
  expect(res.accepted).toBe(true);
  return res.revisionId!;
}

describe("r11 O1.1 internal tests", () => {
  test("O11-INT-01 every G-2 validation error fails with exit 1, zero confirm calls, zero writes", () => {
    const sb = makeSandbox("01");
    const cases: Array<[readonly string[], string, string]> = [
      [["remember", "--workspace", `${sb.ws}\u0085`, "--principal", "owner", "--key", "k", "--summary", "s", "--apply"], "remember", "workspace_invalid"],
      [["remember", "--workspace", sb.ws, "--principal", "a".repeat(129), "--key", "k", "--summary", "s", "--apply"], "remember", "principal_invalid"],
      [["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "bad\u00a0key", "--summary", "s", "--apply"], "remember", "key_invalid"],
      [["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k", "--summary", "bad\u009bsum", "--apply"], "remember", "summary_invalid"],
      [["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k", "--summary", "ok", "--conditions", "c".repeat(501), "--apply"], "remember", "conditions_invalid"],
      [["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k", "--summary", "ok", "--tags", "t".repeat(65), "--apply"], "remember", "tags_invalid"],
      [["proposals", "confirm", "--workspace", sb.ws, "--principal", "owner", "--id", "bad,id", "--apply"], "proposals.confirm", "id_invalid"],
      [["proposals", "reject", "--workspace", sb.ws, "--principal", "owner", "--id", "rev-1", "--reason", "r".repeat(501), "--apply"], "proposals.reject", "reason_invalid"],
    ];

    const before = dirSnapshot(sb.root);
    for (const [argv, action, code] of cases) {
      const c = makeConfirmer(() => "yes");
      const res = runCli(sb, argv, { confirm: c });
      expect([code, res.exitCode, JSON.parse(res.stdout), res.stderr, c.prompts.length]).toEqual([
        code,
        1,
        { action, error: code },
        `learning-scientist ${action}: ${code}\n`,
        0,
      ]);
    }
    expect(dirSnapshot(sb.root)).toEqual(before);

    // Boundary lengths (inclusive): 128-char principal/key, 1000-char summary, 500-char conditions, 16x64-char tags.
    const maxTags = Array.from({ length: 16 }, (_, i) => `t${String(i).padStart(2, "0")}${"x".repeat(61)}`).join(",");
    const okPlan = runCli(sb, [
      "remember",
      "--workspace", sb.ws,
      "--principal", "p".repeat(128),
      "--key", "k".repeat(128),
      "--summary", "s".repeat(1000),
      "--conditions", "c".repeat(500),
      "--tags", maxTags,
    ]);
    expect(okPlan.exitCode).toBe(0);
  });

  test("O11-INT-02 G-3 state matrix: unavailable, blank, principal_mismatch before revoked, grant_revoked, already_revoked", () => {
    const sb = makeSandbox("02");

    // 1) blank workspace refuses revoke, proposals confirm, proposals reject.
    for (const [argv, action] of [
      [["revoke", "--workspace", sb.ws, "--principal", "owner"], "revoke"],
      [["proposals", "confirm", "--workspace", sb.ws, "--principal", "owner", "--id", "rev-1"], "proposals.confirm"],
      [["proposals", "reject", "--workspace", sb.ws, "--principal", "owner", "--id", "rev-1", "--reason", "no"], "proposals.reject"],
    ] as const) {
      const r = runCli(sb, argv);
      expect([r.exitCode, JSON.parse(r.stdout)]).toEqual([1, { action, error: "workspace_blank" }]);
    }

    // 2) unavailable storage (MIGRATED.json pointing to missing external store) fails all commands with storage_unavailable.
    const sbUnavail = makeSandbox("02u");
    mkdirSync(join(sbUnavail.ws, ".learning-scientist"), { recursive: true });
    writeFileSync(
      join(sbUnavail.ws, ".learning-scientist", "MIGRATED.json"),
      JSON.stringify({ schemaVersion: 1, storage: "external", projectNamespace: workspaceProjectNamespace(sbUnavail.ws), migratedAt: NOW_BASE }),
    );
    for (const [argv, action] of [
      [rememberBase(sbUnavail), "remember"],
      [["revoke", "--workspace", sbUnavail.ws, "--principal", "owner"], "revoke"],
      [["proposals", "list", "--workspace", sbUnavail.ws], "proposals.list"],
      [["proposals", "confirm", "--workspace", sbUnavail.ws, "--principal", "owner", "--id", "rev-1"], "proposals.confirm"],
      [["proposals", "reject", "--workspace", sbUnavail.ws, "--principal", "owner", "--id", "rev-1", "--reason", "no"], "proposals.reject"],
    ] as const) {
      const r = runCli(sbUnavail, argv);
      expect([action, r.exitCode, JSON.parse(r.stdout)]).toEqual([action, 1, { action, error: "storage_unavailable" }]);
    }

    // 3) Authorized -> revoked: principal_mismatch takes priority over grant_revoked / already_revoked.
    expect(runCli(sb, rememberBase(sb, ["--apply"]), { confirm: makeConfirmer(() => "yes") }).exitCode).toBe(0);
    expect(
      runCli(sb, ["revoke", "--workspace", sb.ws, "--principal", "owner", "--apply"], { confirm: makeConfirmer(() => "yes") }).exitCode,
    ).toBe(0);

    // Wrong principal on revoked workspace -> principal_mismatch on ALL write commands.
    for (const [argv, action] of [
      [["remember", "--workspace", sb.ws, "--principal", "mallory", "--key", "k", "--summary", "s"], "remember"],
      [["revoke", "--workspace", sb.ws, "--principal", "mallory"], "revoke"],
      [["proposals", "confirm", "--workspace", sb.ws, "--principal", "mallory", "--id", "rev-1"], "proposals.confirm"],
      [["proposals", "reject", "--workspace", sb.ws, "--principal", "mallory", "--id", "rev-1", "--reason", "no"], "proposals.reject"],
    ] as const) {
      const r = runCli(sb, argv);
      expect([action, r.exitCode, JSON.parse(r.stdout)]).toEqual([action, 1, { action, error: "principal_mismatch" }]);
    }

    // Right principal on revoked workspace -> grant_revoked (remember/confirm/reject) and already_revoked (revoke).
    expect(JSON.parse(runCli(sb, rememberBase(sb)).stdout).error).toBe("grant_revoked");
    expect(JSON.parse(runCli(sb, ["proposals", "confirm", "--workspace", sb.ws, "--principal", "owner", "--id", "rev-1"]).stdout).error).toBe("grant_revoked");
    expect(JSON.parse(runCli(sb, ["proposals", "reject", "--workspace", sb.ws, "--principal", "owner", "--id", "rev-1", "--reason", "no"]).stdout).error).toBe("grant_revoked");
    expect(JSON.parse(runCli(sb, ["revoke", "--workspace", sb.ws, "--principal", "owner"]).stdout).error).toBe("already_revoked");
  });

  test("O11-INT-03 R-2 covers all four storage modes and ignores --in-workspace on non-blank external notebooks", () => {
    const sb = makeSandbox("03");
    const ns = workspaceProjectNamespace(sb.ws);

    // Case 4: Brand-new blank workspace -> external, adoptsExternalStorage: true.
    const planNew = JSON.parse(runCli(sb, rememberBase(sb)).stdout) as Record<string, any>;
    expect([planNew.storageMode, planNew.adoptsExternalStorage, planNew.notebookDir, planNew.notes]).toEqual([
      "external",
      true,
      join(sb.lsHome, "workspaces", ns),
      [],
    ]);

    // Case 4 with untrusted storage root -> storage_root_invalid; with --in-workspace -> succeeds without trusted root!
    const untrustedEnv = { LEARNING_SCIENTIST_HOME: join(sb.fakeTmp, "untrusted") };
    expect(JSON.parse(runCli(sb, rememberBase(sb), { envOver: untrustedEnv }).stdout).error).toBe("storage_root_invalid");
    const planInWsUntrusted = JSON.parse(runCli(sb, rememberBase(sb, ["--in-workspace"]), { envOver: untrustedEnv }).stdout) as Record<string, any>;
    expect([planInWsUntrusted.storageMode, planInWsUntrusted.adoptsExternalStorage, planInWsUntrusted.notes]).toEqual([
      "workspace",
      false,
      ["notebook_inside_workspace"],
    ]);

    // Apply external adoption -> Case 2: existing external store ignores --in-workspace.
    expect(runCli(sb, rememberBase(sb, ["--apply"]), { confirm: makeConfirmer(() => "yes") }).exitCode).toBe(0);
    const planExistingExt = JSON.parse(runCli(sb, rememberBase(sb, ["--in-workspace"])).stdout) as Record<string, any>;
    expect([planExistingExt.authorizesWorkspace, planExistingExt.storageMode, planExistingExt.adoptsExternalStorage, planExistingExt.notes]).toEqual([
      false,
      "external",
      false,
      [],
    ]);

    // Case 3: Existing workspace notebook stays workspace mode even without --in-workspace.
    const sbWs = makeSandbox("03w");
    expect(runCli(sbWs, rememberBase(sbWs, ["--in-workspace", "--apply"]), { confirm: makeConfirmer(() => "yes") }).exitCode).toBe(0);
    const planExistingWs = JSON.parse(runCli(sbWs, rememberBase(sbWs)).stdout) as Record<string, any>;
    expect([planExistingWs.authorizesWorkspace, planExistingWs.storageMode, planExistingWs.adoptsExternalStorage, planExistingWs.notes]).toEqual([
      false,
      "workspace",
      false,
      ["notebook_inside_workspace"],
    ]);
  });

  test("O11-INT-04 confirm outcomes (missing, declined, throwing, accepted) and prompt authorizes guard", () => {
    const sb = makeSandbox("04");

    // 1) Missing confirm -> exit 3, interactive_confirmation_required.
    expect([
      runCli(sb, rememberBase(sb, ["--apply"])).exitCode,
      JSON.parse(runCli(sb, rememberBase(sb, ["--apply"])).stdout).error,
    ]).toEqual([3, "interactive_confirmation_required"]);

    // 2) Declined -> exit 3, confirmation_declined.
    const declined = makeConfirmer(() => "nope");
    expect(JSON.parse(runCli(sb, rememberBase(sb, ["--apply"]), { confirm: declined }).stdout).error).toBe("confirmation_declined");
    expect(declined.prompts[0]).toContain("authorizes");

    // 3) Throwing confirm -> exit 3, confirmation_declined (never leaks stack).
    const throwing = makeConfirmer(() => {
      throw new Error("boom");
    });
    const resThrow = runCli(sb, rememberBase(sb, ["--apply"]), { confirm: throwing });
    expect([resThrow.exitCode, JSON.parse(resThrow.stdout).error, resThrow.stderr]).toEqual([
      3,
      "confirmation_declined",
      "learning-scientist remember: confirmation_declined\n",
    ]);

    // 4) Accepted with surrounding whitespace (" yes\n") -> exit 0, applied: true.
    const acc1 = makeConfirmer(() => " yes\n");
    expect(runCli(sb, rememberBase(sb, ["--apply"]), { confirm: acc1 }).exitCode).toBe(0);
    expect(acc1.prompts[0]).toContain("authorizes");

    // Second remember on already-authorized workspace MUST NOT mention "authorizes" in prompt (G-5.5).
    const acc2 = makeConfirmer(() => "yes");
    expect(
      runCli(sb, ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "second.rule", "--summary", "Keep docs synced.", "--apply"], {
        confirm: acc2,
      }).exitCode,
    ).toBe(0);
    expect(acc2.prompts[0]!.includes("authorizes")).toBe(false);
  });

  test("O11-INT-05 G-5 step 0 detects all 8 agent markers strictly from input.env, ignores empty strings", () => {
    const sb = makeSandbox("05");
    expect(AGENT_ENV_MARKERS.length).toBe(8);

    // Temporarily set a marker on process.env and confirm input.env alone governs detection (C-1).
    const prevAiAgent = process.env.AI_AGENT;
    process.env.AI_AGENT = "host-process-should-be-ignored";
    try {
      for (const marker of AGENT_ENV_MARKERS) {
        const c = makeConfirmer(() => "yes");
        const r = runCli(sb, rememberBase(sb, ["--apply"]), { confirm: c, envOver: { [marker]: "1" } });
        expect([marker, r.exitCode, JSON.parse(r.stdout), c.prompts.length]).toEqual([
          marker,
          3,
          { action: "remember", error: "agent_environment_detected", agentMarkers: [marker] },
          0,
        ]);
      }

      // Empty string does not count, and process.env.AI_AGENT is ignored when absent from input.env.
      const ok = runCli(sb, rememberBase(sb, ["--apply"]), {
        confirm: makeConfirmer(() => "yes"),
        envOver: { CLAUDECODE: "", AI_AGENT: "" },
      });
      expect(ok.exitCode).toBe(0);
    } finally {
      if (prevAiAgent === undefined) delete process.env.AI_AGENT;
      else process.env.AI_AGENT = prevAiAgent;
    }
  });

  test.skipIf(process.platform === "win32")("O11-INT-06 G-8 audit covers all outcomes, schema, privacy, 0600, symlink refusal, and untrusted root skip", () => {
    const sb = makeSandbox("06");
    const secretSummary = "SECRET-SUMMARY-TOKEN-4499";
    const secretCond = "SECRET-COND-TOKEN-5588";
    const secretReason = "SECRET-REASON-TOKEN-6677";

    // agent_environment, no_terminal, declined, applied
    runCli(sb, ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k1", "--summary", secretSummary, "--conditions", secretCond, "--apply"], {
      envOver: { CLAUDECODE: "1" },
      nowMs: NOW_BASE + 1000,
    });
    runCli(sb, ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k1", "--summary", secretSummary, "--apply"], {
      nowMs: NOW_BASE + 2000,
    });
    runCli(sb, ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k1", "--summary", secretSummary, "--apply"], {
      confirm: makeConfirmer(() => "no"),
      nowMs: NOW_BASE + 3000,
    });
    runCli(sb, ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k1", "--summary", secretSummary, "--apply"], {
      confirm: makeConfirmer(() => "yes"),
      nowMs: NOW_BASE + 4000,
    });

    // Reject proposal -> applied
    const propId = createProposal(sb, "p-aud-1", "k2", "Proposed text", ["tag1"]);
    runCli(sb, ["proposals", "reject", "--workspace", sb.ws, "--principal", "owner", "--id", propId, "--reason", secretReason, "--apply"], {
      confirm: makeConfirmer(() => "yes"),
      nowMs: NOW_BASE + 5000,
    });

    // Failed outcome: make workspace read-only (0500) so storage adoption fails writing MIGRATED.json after confirmation.
    const sbFail = makeSandbox("06f");
    const nsFail = workspaceProjectNamespace(sbFail.ws);
    mkdirSync(join(sbFail.lsHome, "workspaces"), { recursive: true });
    chmodSync(sbFail.ws, 0o500);
    let failRes: ReturnType<typeof runCli>;
    try {
      failRes = runCli(sbFail, rememberBase(sbFail, ["--apply"]), {
        confirm: makeConfirmer(() => "yes"),
        nowMs: NOW_BASE + 6000,
      });
    } finally {
      chmodSync(sbFail.ws, 0o700);
    }
    expect(failRes.exitCode).toBe(1);
    expect(["storage_adopt_failed", "write_failed"]).toContain(JSON.parse(failRes.stdout).error);
    const failLines = readFileSync(join(sbFail.lsHome, "logs", `cli-${nsFail}.jsonl`), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(failLines.map((l) => l.outcome)).toEqual(["failed"]);

    // Verify audit file contents, 9 exact keys, privacy, and mode 0600.
    const auditPath = auditFileFor(sb);
    const raw = readFileSync(auditPath, "utf8");
    for (const s of [secretSummary, secretCond, secretReason]) {
      expect(raw.includes(s)).toBe(false);
    }
    const entries = raw.trim().split("\n").map((l) => JSON.parse(l) as Record<string, unknown>);
    expect(entries.map((e) => e.outcome)).toEqual(["agent_environment", "no_terminal", "declined", "applied", "applied"]);
    for (const e of entries) {
      expect(Object.keys(e).sort()).toEqual([
        "action", "agentMarkers", "claimKey", "outcome", "principal", "revisionId", "targetRevisionId", "ts", "workspace",
      ]);
    }
    if (process.platform !== "win32") {
      expect(lstatSync(auditPath).mode & 0o777).toBe(0o600);
    }

    // Symlink audit file must NEVER be followed, and command still succeeds!
    const sbSym = makeSandbox("06s");
    const victim = join(sbSym.root, "victim.txt");
    writeFileSync(victim, "untouched");
    mkdirSync(join(sbSym.lsHome, "logs"), { recursive: true });
    symlinkSync(victim, auditFileFor(sbSym));
    const symRes = runCli(sbSym, rememberBase(sbSym, ["--apply"]), { confirm: makeConfirmer(() => "yes") });
    expect(symRes.exitCode).toBe(0);
    expect(readFileSync(victim, "utf8")).toBe("untouched");

    // Untrusted root + --in-workspace succeeds and skips audit cleanly.
    const sbUntrusted = makeSandbox("06u");
    const uHome = join(sbUntrusted.fakeTmp, "ls-untrusted");
    const uRes = runCli(sbUntrusted, rememberBase(sbUntrusted, ["--in-workspace", "--apply"]), {
      confirm: makeConfirmer(() => "yes"),
      envOver: { LEARNING_SCIENTIST_HOME: uHome },
    });
    expect(uRes.exitCode).toBe(0);
    expect(existsSync(uHome)).toBe(false);
  });

  test.skipIf(process.platform === "win32")("O11-INT-07 G-9 history ordering, --limit, malformed/other-workspace skipping, symlink empty, read-only", () => {
    const sb = makeSandbox("07");
    const auditPath = auditFileFor(sb);
    mkdirSync(join(sb.lsHome, "logs"), { recursive: true });
    const otherWs = join(sb.root, "other-ws");
    mkdirSync(otherWs);

    const mkLine = (outcome: string, ws: string, ts: string) =>
      JSON.stringify({
        ts,
        action: "remember",
        workspace: ws,
        principal: "owner",
        outcome,
        claimKey: "k",
        targetRevisionId: null,
        revisionId: null,
        agentMarkers: [],
      });

    writeFileSync(
      auditPath,
      [
        "not json",
        "[]",
        "42",
        mkLine("declined", realpathSync(sb.ws), "2026-12-09T01:00:01.000Z"),
        mkLine("applied", realpathSync(otherWs), "2026-12-09T01:00:02.000Z"),
        mkLine("no_terminal", realpathSync(sb.ws), "2026-12-09T01:00:03.000Z"),
        mkLine("applied", realpathSync(sb.ws), "2026-12-09T01:00:04.000Z"),
      ].join("\n") + "\n",
    );

    const before = dirSnapshot(sb.root);
    const hAll = runCli(sb, ["history", "--workspace", sb.ws]);
    expect(hAll.exitCode).toBe(0);
    expect(JSON.parse(hAll.stdout).entries.map((e: any) => e.outcome)).toEqual(["applied", "no_terminal", "declined"]);

    const hLim = runCli(sb, ["history", "--workspace", sb.ws, "--limit", "2"]);
    expect(JSON.parse(hLim.stdout).entries.map((e: any) => e.outcome)).toEqual(["applied", "no_terminal"]);
    expect(dirSnapshot(sb.root)).toEqual(before);

    // Untrusted storage root -> storage_root_invalid.
    const hBadRoot = runCli(sb, ["history", "--workspace", sb.ws], {
      envOver: { LEARNING_SCIENTIST_HOME: join(sb.fakeTmp, "bad") },
    });
    expect([hBadRoot.exitCode, JSON.parse(hBadRoot.stdout).error]).toEqual([1, "storage_root_invalid"]);

    // Symlinked audit file -> treated as empty entries.
    const sbSym = makeSandbox("07s");
    mkdirSync(join(sbSym.lsHome, "logs"), { recursive: true });
    const target = join(sbSym.root, "target.jsonl");
    writeFileSync(target, `${mkLine("applied", realpathSync(sbSym.ws), "2026-12-09T01:00:00.000Z")}\n`);
    symlinkSync(target, auditFileFor(sbSym));
    const hSym = runCli(sbSym, ["history", "--workspace", sbSym.ws]);
    expect([hSym.exitCode, JSON.parse(hSym.stdout).entries]).toEqual([0, []]);
  });

  test("O11-INT-08 proposals confirm/reject repeat refusal, G-4 C1 escaping, and full usage error table", () => {
    const sb = makeSandbox("08");
    expect(runCli(sb, rememberBase(sb, ["--apply"]), { confirm: makeConfirmer(() => "yes") }).exitCode).toBe(0);

    // Confirm with --summary override and verify repeat confirm/reject returns proposal_not_open.
    const p1 = createProposal(sb, "ev-c1", "api.timeout", "Old summary", ["api"]);
    const p2 = createProposal(sb, "ev-c2", "api.retry", "Retry 3 times", ["api"]);
    const c1 = runCli(sb, [
      "proposals", "confirm", "--workspace", sb.ws, "--principal", "owner",
      "--id", p1, "--summary", "Use 5s HTTP timeout.", "--conditions", "API clients only.", "--apply",
    ], { confirm: makeConfirmer(() => "yes") });
    expect([c1.exitCode, JSON.parse(c1.stdout).applied, JSON.parse(c1.stdout).entry.summary]).toEqual([
      0,
      true,
      "Use 5s HTTP timeout.",
    ]);
    expect(
      JSON.parse(runCli(sb, ["proposals", "confirm", "--workspace", sb.ws, "--principal", "owner", "--id", p1]).stdout).error,
    ).toBe("proposal_not_open");

    const r2 = runCli(sb, [
      "proposals", "reject", "--workspace", sb.ws, "--principal", "owner",
      "--id", p2, "--reason", "Outdated policy.", "--apply",
    ], { confirm: makeConfirmer(() => "yes") });
    expect([r2.exitCode, JSON.parse(r2.stdout).applied]).toEqual([0, true]);
    expect(
      JSON.parse(runCli(sb, ["proposals", "reject", "--workspace", sb.ws, "--principal", "owner", "--id", p2, "--reason", "again"]).stdout).error,
    ).toBe("proposal_not_open");

    // G-4 escaping for entire U+007F..U+009F range.
    let allC1 = "";
    for (let cp = 0x7f; cp <= 0x9f; cp += 1) {
      allC1 += String.fromCharCode(cp);
    }
    const escaped = escapeTerminalControls(JSON.stringify({ text: allC1 }));
    for (let i = 0; i < escaped.length; i += 1) {
      const code = escaped.charCodeAt(i);
      expect(code >= 0x7f && code <= 0x9f).toBe(false);
    }
    expect(escaped).toContain("\\u007f");
    expect(escaped).toContain("\\u0080");
    expect(escaped).toContain("\\u009b");
    expect(escaped).toContain("\\u009f");
    expect(JSON.parse(escaped)).toEqual({ text: allC1 });

    // Exhaustive C-4 usage errors (exit 2, empty stdout, usage stderr).
    const badInvocations: readonly (readonly string[])[] = [
      ["remember", "--principal", "owner", "--key", "k", "--summary", "s"],
      ["remember", "--workspace", sb.ws, "--key", "k", "--summary", "s"],
      ["remember", "--workspace", sb.ws, "--principal", "owner", "--summary", "s"],
      ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k"],
      ["remember", "--workspace", sb.ws, "--principal", "owner", "--key", "k", "--summary", "s", "--apply", "--apply"],
      ["revoke", "--workspace", sb.ws],
      ["revoke", "--principal", "owner"],
      ["proposals"],
      ["proposals", "unknown", "--workspace", sb.ws],
      ["proposals", "list"],
      ["proposals", "list", "--workspace", sb.ws, "--apply"],
      ["proposals", "confirm", "--workspace", sb.ws, "--principal", "owner"],
      ["proposals", "reject", "--workspace", sb.ws, "--principal", "owner", "--id", "r1"],
      ["history"],
      ["history", "--workspace", sb.ws, "--limit", "0"],
      ["history", "--workspace", sb.ws, "--limit", "1001"],
      ["history", "--workspace", sb.ws, "--limit", "-5"],
      ["history", "--workspace", sb.ws, "--limit", "abc"],
      ["history", "--workspace", sb.ws, "--apply"],
    ];
    for (const argv of badInvocations) {
      const res = runCli(sb, argv);
      expect([argv.join(" "), res.exitCode, res.stdout, res.stderr.startsWith("usage: learning-scientist")]).toEqual([
        argv.join(" "),
        2,
        "",
        true,
      ]);
      expect(res.stderr).toContain("history");
    }
  });
});
