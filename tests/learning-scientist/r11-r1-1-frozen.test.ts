// R1.1 frozen acceptance tests (design group, 0 model calls). Spec: docs/learning-scientist/product/r11-r1-1-spec.md.
// Implementers must not edit this file. Some tests FAIL on c6d4d31 by design; the rest are regression guards.

import { afterEach, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runLearningScientistCli } from "../../src/learning-scientist/cli/main.ts";
import { TEXT_PREFETCH_DEFAULTS, withInjectionDefaultLevelScope } from "../../src/learning-scientist/core/text-prefetch.ts";
import { renderCompiledNoteSegmentForHost } from "../../src/learning-scientist/host/codex/codex-adapter.ts";
import { createLearningMcpServer } from "../../src/learning-scientist/mcp/server.ts";
import { makeR1Fixture, type R1Note } from "./r1-fixture.ts";

const SUMMARY = "Check the retry helper before editing sync jobs.";
const META = "MEMORY_ENTRY_META_JSON:";
const HEADER = "MEMORY_ENTRY_HEADER_JSON:";

// Repeated lines, repeated blank lines and indentation inside fences.
const CODE = [
  "```ts",
  "if (first) {",
  "  run();",
  "}",
  "",
  "",
  "if (second) {",
  "  run();",
  "}",
  "```",
  "Then verify both targets:",
  "```sh",
  "make test",
  "```",
].join("\n");

const YAML = ["primary:", "  retries: 3", "  timeout: 5", "secondary:", "  retries: 3", "  timeout: 5"].join("\n");

const tempDirs: string[] = [];
afterEach(() => {
  while (tempDirs.length > 0) rmSync(tempDirs.pop()!, { recursive: true, force: true });
});

/** Renders one note at detail level through the kernel and the host renderer. */
function renderDetail(detail: string, extra: Partial<R1Note> = {}): string {
  const note: R1Note = {
    claimKey: "r11.note",
    label: "r11 note",
    summary: SUMMARY,
    conditions: "Applies to sync jobs.",
    tags: ["sync"],
    detailToken: "unused",
    ...extra,
  };
  const f = makeR1Fixture([note]);
  const rev = (f.repo as any).revisions.get(f.revisionIds.get(note.claimKey)!);
  rev.effectiveContent.detail = detail;
  const res = withInjectionDefaultLevelScope("summary", () =>
    f.kernel.compile({
      coords: f.coords,
      principal: "owner",
      grantId: f.grant.grantId,
      input: "sync jobs",
      tags: ["sync"],
      budgetBytes: 16_384,
      textPrefetch: TEXT_PREFETCH_DEFAULTS,
      read: { claimKey: note.claimKey, level: "detail" },
      nowMs: f.now() + 5000,
    } as never),
  ) as any;
  expect(res.status).toBe("ready");
  const seg = [...res.payload.mandatory, ...res.payload.history].find((s: any) => s.claimKey === note.claimKey);
  expect(seg.level).toBe("detail");
  return renderCompiledNoteSegmentForHost(seg);
}
const count = (text: string, line: string) => text.split("\n").filter((l) => l === line).length;

describe("R1.1 frozen: body text is preserved", () => {
  test("1. fenced code blocks come out byte-identical", () => {
    const out = renderDetail(`${SUMMARY}\nFix:\n${CODE}`);
    expect(out).toContain(CODE);
  });

  test("2. repeated lines inside an unfenced body are all kept", () => {
    const out = renderDetail(`${SUMMARY}\n${YAML}`);
    expect(out).toContain(YAML);
    expect(count(out, "  retries: 3")).toBe(2);
  });

  test("3. a body line repeating the summary is dropped, a fenced one is kept", () => {
    const fenced = ["```", SUMMARY, "```"].join("\n");
    const out = renderDetail(`${SUMMARY}\n[PROPOSED / UNVERIFIED] ${SUMMARY}\nTail.\n${fenced}`);
    expect(out).toContain(fenced);
    expect(out).toContain("Tail.");
    expect(out.split(SUMMARY).length - 1).toBe(2); // header summary + fenced copy
  });

  test("4. tilde fences, longer fences and an unclosed fence are preserved", () => {
    const tilde = ["~~~", "a", "a", "~~~"].join("\n");
    const nested = ["````md", "```", "x", "```", "```", "x", "```", "````"].join("\n");
    const open = ["```py", "pass", "pass"].join("\n");
    const out = renderDetail(`${SUMMARY}\n${tilde}\n${nested}\n${open}`);
    expect(out).toContain(tilde);
    expect(out).toContain(nested);
    expect(out).toContain(open);
  });
});

describe("R1.1 frozen: only whole metadata lines are removed", () => {
  test("5. a mid-line mention of a marker name is kept, in detail and in summary", () => {
    const d = `Never expose the ${META} line to the model.`;
    const h = `The ${HEADER} prefix is internal.`;
    const out = renderDetail(`${d}\n${h}`, { summary: `Hide ${META} lines from hosts.` });
    expect(out).toContain(d);
    expect(out).toContain(h);
    expect(out).toContain(`Hide ${META} lines from hosts.`);
  });

  test("6. a real appended metadata line is still removed and stays readable", () => {
    const meta = {
      schemaVersion: 1,
      entryKind: "worked_error",
      workedError: { wrongJudgment: "WJ-11", rootCause: "RC-11", checkCriterion: "CC-11" },
      requestDigest: "sha256:" + "d".repeat(64),
    };
    const out = renderDetail(`Body.\n${META}${JSON.stringify(meta)}`);
    expect(out).not.toContain(META);
    expect(out).not.toContain('"schemaVersion"');
    for (const s of ["Wrong judgment: WJ-11", "Root cause: RC-11", "Check: CC-11"]) expect(out).toContain(s);
  });

  test("7. a malformed metadata line is removed, indented or not", () => {
    const out = renderDetail(`Body.\n${META}{broken\n   ${META}{also-broken\n  ${HEADER}{x\nTail.`);
    expect(out).not.toContain(META);
    expect(out).not.toContain(HEADER);
    expect(out).toContain("Body.");
    expect(out).toContain("Tail.");
  });
});

describe("R1.1 frozen: real path (MCP ls_propose -> ls_recall expand -> ls_inspect)", () => {
  test("8. code block survives both read surfaces", () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "r11-real-")));
    tempDirs.push(root);
    const [home, ws, ls, bin] = ["home", "ws", "lsh", "bin"].map((n) => join(root, n)) as [string, string, string, string];
    for (const d of [home, ws]) mkdirSync(d, { recursive: true });
    writeFileSync(bin, "#!/bin/sh\nexit 0\n");
    chmodSync(bin, 0o755);
    const env = { HOME: home, USERPROFILE: home, LEARNING_SCIENTIST_HOME: ls };
    const inst = runLearningScientistCli({
      argv: ["install", "--host", "mcp", "--workspace", ws, "--principal", "owner", "--bin", bin, "--apply"],
      env,
      forbiddenRoots: [],
      confirm: () => "yes",
    });
    expect(inst.exitCode).toBe(0);
    const seed = runLearningScientistCli({
      argv: ["remember", "--workspace", ws, "--principal", "owner", "--key", "seed.rule", "--summary", "Seed rule.", "--tags", "seed", "--apply"],
      env,
      forbiddenRoots: [],
      confirm: () => "yes",
    });
    expect(seed.exitCode).toBe(0);
    const server = createLearningMcpServer({
      configPath: JSON.parse(inst.stdout).mcpConfigPath,
      workspace: ws,
      env,
      forbiddenRoots: [],
    });
    let id = 0;
    const rpc = (method: string, params: unknown) =>
      JSON.parse(server.handleLine(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }))!);
    rpc("initialize", { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "1" } });
    const call = (name: string, args: Record<string, unknown>) => rpc("tools/call", { name, arguments: args }).result;

    const p = call("ls_propose", {
      claimKey: "sync.retry",
      summary: SUMMARY,
      detail: `${SUMMARY}\nFix:\n${CODE}`,
      tags: ["sync"],
    }).structuredContent;
    expect(p.status).toBe("proposed");

    const recalled = call("ls_recall", { query: "retry helper sync jobs", tags: ["sync"], expand: "sync.retry" });
    const text = recalled.content.map((c: { text: string }) => c.text).join("\n");
    expect(text).toContain("level=detail");
    // The recall surface already drops blank lines (hook runtime, pre-R1); only non-blank lines are compared.
    expect(text).toContain(CODE.split("\n").filter((l) => l !== "").join("\n"));

    const rev = /rev=([^ |\]\\"]+)/.exec(text)![1]!;
    const insp = call("ls_inspect", { revisionId: rev }).structuredContent;
    const rendered = insp.renderedDetail as string;
    expect(rendered).toContain(CODE);
    expect(rendered.split("\n").some((l) => l.trimStart().startsWith(META))).toBe(false);
  });
});
