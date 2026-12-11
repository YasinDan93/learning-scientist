import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, extname, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import * as learningSession from "../../src/learning-scientist/host/learning-session.ts";
import * as phase1cLedger from "../../src/learning-scientist/session/phase1c-ledger.ts";
import type {
  ArtifactLearningCaptureInput,
  CaptureHostMessage,
  ExtractedOperatingCondition,
  FallbackFetchReceipt,
  LearningCaptureInput,
  LearningSolveInput,
  RecordExecutionInput,
  RecordRecurrenceInput,
  RecordVariantInput,
  ResolveDisputeInput,
} from "../../src/learning-scientist/host/learning-session.ts";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const LS_ROOT = join(REPO_ROOT, "src/learning-scientist");

// Exact patterns from frozen docs/learning-scientist/fixtures/r11-phase0/phase0-acceptance.ts
const REGEX_SITES =
  /_RE\s*=|new RegExp\(|\/[dgimsuy]*\.(?:test|exec)\(|\.(?:match|matchAll|replace|split|search)\(\s*\//g;
const DOMAIN = /\b(?:spindle|pulses?|cycles?|quiet mode|thermal|bench|winding|coil)\b/gi;
const CJK = /[\u3400-\u9fff]/;

const FORBIDDEN_CORE_SPECIFIERS = new Set([
  "fs",
  "node:fs",
  "fs/promises",
  "node:fs/promises",
  "child_process",
  "node:child_process",
  "os",
  "node:os",
  "net",
  "node:net",
  "http",
  "node:http",
  "https",
  "node:https",
  "tls",
  "node:tls",
  "dns",
  "node:dns",
  "dgram",
  "node:dgram",
  "vm",
  "node:vm",
  "worker_threads",
  "node:worker_threads",
  "bun:sqlite",
]);

const MODULE_EXTENSIONS = new Set([".ts", ".mts", ".mjs", ".js"]);
const R10_REGEX_BASELINE = 76;
const R10_DOMAIN_BASELINE = 39;

function walkModuleFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const st = statSync(full);
    if (st.isDirectory()) {
      out.push(...walkModuleFiles(full));
    } else if (st.isFile() && MODULE_EXTENSIONS.has(extname(full))) {
      out.push(full);
    }
  }
  return out.sort();
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  const ext = extname(filePath).toLowerCase();
  return ext === ".mjs" || ext === ".js" ? ts.ScriptKind.JS : ts.ScriptKind.TS;
}

/**
 * Extracts all static, dynamic, CommonJS, and type-level module specifiers
 * using the TypeScript compiler AST (handles .ts, .mts, .mjs, and .js).
 */
function extractModuleSpecifiersAst(filePath: string, sourceText: string): string[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true, scriptKindFor(filePath));
  const specs: string[] = [];

  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      specs.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node)) {
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === "require";
      if ((isDynamicImport || isRequire) && node.arguments.length >= 1) {
        const arg0 = node.arguments[0]!;
        if (ts.isStringLiteral(arg0) || ts.isNoSubstitutionTemplateLiteral(arg0)) {
          specs.push(arg0.text);
        }
      }
    } else if (
      ts.isImportTypeNode(node) &&
      ts.isLiteralTypeNode(node.argument) &&
      ts.isStringLiteral(node.argument.literal)
    ) {
      specs.push(node.argument.literal.text);
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return specs;
}

function findCycles(graph: ReadonlyMap<string, readonly string[]>): string[] {
  const state = new Map<string, 0 | 1 | 2>();
  const cycles: string[] = [];

  const visit = (node: string, stack: string[]): void => {
    state.set(node, 1);
    for (const next of graph.get(node) ?? []) {
      const s = state.get(next) ?? 0;
      if (s === 1) {
        const startIdx = stack.indexOf(next);
        const loop = startIdx >= 0 ? [...stack.slice(startIdx), node, next] : [node, next];
        cycles.push(loop.join(" -> "));
      } else if (s === 0 && graph.has(next)) {
        visit(next, [...stack, node]);
      }
    }
    state.set(node, 2);
  };

  for (const node of graph.keys()) {
    if ((state.get(node) ?? 0) === 0) {
      visit(node, []);
    }
  }
  return cycles;
}

function findLayerViolations(graph: ReadonlyMap<string, readonly string[]>): string[] {
  const violations: string[] = [];
  for (const [from, targets] of graph.entries()) {
    for (const to of targets) {
      if (from.startsWith("core/")) {
        if (to.startsWith("extraction/") || to.startsWith("session/") || to.startsWith("host/")) {
          violations.push(`${from} -> ${to}`);
        }
      } else if (from.startsWith("extraction/")) {
        if (to.startsWith("session/") || to.startsWith("host/")) {
          violations.push(`${from} -> ${to}`);
        }
      } else if (from.startsWith("session/")) {
        if (to === "host/learning-session.ts" || to === "host/product-cli.mjs") {
          violations.push(`${from} -> ${to}`);
        }
      }
    }
  }
  return violations;
}

function buildImportGraph(rootDir: string): {
  readonly graph: Map<string, string[]>;
  readonly unresolved: string[];
} {
  const files = walkModuleFiles(rootDir);
  const graph = new Map<string, string[]>();
  const unresolved: string[] = [];

  for (const file of files) {
    const rel = relative(rootDir, file).replace(/\\/g, "/");
    const text = readFileSync(file, "utf8");
    const targets: string[] = [];

    for (const spec of extractModuleSpecifiersAst(file, text)) {
      if (!spec.startsWith(".")) continue;
      const resolved = resolve(dirname(file), spec);
      if (!existsSync(resolved)) {
        unresolved.push(`${rel} -> ${spec}`);
        continue;
      }
      const relTarget = relative(rootDir, resolved).replace(/\\/g, "/");
      if (!relTarget.startsWith("..")) {
        targets.push(relTarget);
      }
    }
    graph.set(rel, targets);
  }

  return { graph, unresolved };
}

function canReach(
  graph: ReadonlyMap<string, readonly string[]>,
  start: string,
  target: string,
): boolean {
  const seen = new Set<string>();
  const queue: string[] = [start];
  while (queue.length > 0) {
    const cur = queue.shift()!;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of graph.get(cur) ?? []) {
      if (next === target) return true;
      if (!seen.has(next)) queue.push(next);
    }
  }
  return false;
}

describe("r11 Phase 1a/1b static guards: aggregated F1/F2, strict F3, AST DAG across all JS/TS modules, capability isolation, and export parity", () => {
  test("F1-agg & F2-agg: total regex sites and domain words across host/session/extraction (.ts/.mts/.mjs/.js) never exceed r10 baseline (76/39)", () => {
    const subdirs = ["host", "session", "extraction"];
    const files = subdirs.flatMap((d) => walkModuleFiles(join(LS_ROOT, d)));
    expect(files.some((f) => f.replaceAll("\\", "/").endsWith("host/product-cli.mjs"))).toBe(true);
    expect(files.length).toBeGreaterThanOrEqual(10);

    let totalRegex = 0;
    let totalDomain = 0;
    let nonExtractionDomain = 0;

    for (const file of files) {
      const rel = relative(LS_ROOT, file).replace(/\\/g, "/");
      const text = readFileSync(file, "utf8");
      const r = (text.match(REGEX_SITES) ?? []).length;
      const d = (text.match(DOMAIN) ?? []).length;
      totalRegex += r;
      totalDomain += d;
      if (!rel.startsWith("extraction/")) {
        nonExtractionDomain += d;
      }
    }

    expect(totalRegex).toBeLessThanOrEqual(R10_REGEX_BASELINE);
    expect(totalDomain).toBeLessThanOrEqual(R10_DOMAIN_BASELINE);
    expect(nonExtractionDomain).toBe(0);
  });

  test("F3-strict: src/learning-scientist/core/ has zero domain words, zero CJK, and zero IO/process imports (AST-verified)", () => {
    const coreFiles = walkModuleFiles(join(LS_ROOT, "core"));
    expect(coreFiles.length).toBeGreaterThanOrEqual(4);
    const coreRels = coreFiles.map((f) => relative(LS_ROOT, f).replace(/\\/g, "/"));
    expect(coreRels).toContain("core/session-gate.ts");
    expect(coreRels).toContain("core/experience-trials.ts");

    for (const file of coreFiles) {
      const text = readFileSync(file, "utf8");
      expect(text.match(DOMAIN)).toBeNull();
      expect(CJK.test(text)).toBe(false);
      const specs = extractModuleSpecifiersAst(file, text);
      for (const spec of specs) {
        expect(FORBIDDEN_CORE_SPECIFIERS.has(spec)).toBe(false);
      }
    }
  });

  test("DAG-check (AST): all src/learning-scientist modules (.ts/.mts/.mjs/.js, incl. product-cli.mjs) have zero unresolved imports, zero cycles, and strict layer order", () => {
    const { graph, unresolved } = buildImportGraph(LS_ROOT);
    expect(graph.size).toBeGreaterThanOrEqual(37);
    expect(graph.has("host/product-cli.mjs")).toBe(true);
    expect(graph.has("host/learning-session.ts")).toBe(true);
    expect(graph.has("extraction/legacy-rate-extractor.ts")).toBe(true);
    expect(graph.get("host/product-cli.mjs")).toContain("host/learning-session.ts");

    expect(unresolved).toEqual([]);
    expect(findLayerViolations(graph)).toEqual([]);
    expect(findCycles(graph)).toEqual([]);

    // Phase 1b/1c capability boundary isolation (P1B-03 / Phase 1c handoff §4.4):
    // Bare CLI, SimulatedHostAdapter, and thin learning-session facade MUST NEVER reach
    // host/trusted-intake.ts or host/phase1c-intake.ts!
    expect(graph.has("host/trusted-intake.ts")).toBe(true);
    expect(graph.has("host/phase1c-intake.ts")).toBe(true);
    expect(graph.has("session/phase1c-ledger.ts")).toBe(true);
    for (const entry of ["host/product-cli.mjs", "host/adapter-seam.ts", "host/learning-session.ts"]) {
      expect(canReach(graph, entry, "host/trusted-intake.ts")).toBe(false);
      expect(canReach(graph, entry, "host/phase1c-intake.ts")).toBe(false);
    }

    // Phase 1c write-module exclusivity: ONLY host/trusted-intake.ts may import host/phase1c-intake.ts!
    const phase1cIntakeImporters: string[] = [];
    for (const [from, targets] of graph.entries()) {
      if (targets.includes("host/phase1c-intake.ts")) {
        phase1cIntakeImporters.push(from);
      }
    }
    expect(phase1cIntakeImporters).toEqual(["host/trusted-intake.ts"]);

    // Phase 1c read-only ledger guard: session/phase1c-ledger.ts MUST export ONLY read/non-writing functions
    // and NEVER reach host/phase1c-intake.ts, host/trusted-intake.ts, or mutateM2SidecarLocked!
    expect(canReach(graph, "session/phase1c-ledger.ts", "host/phase1c-intake.ts")).toBe(false);
    expect(canReach(graph, "session/phase1c-ledger.ts", "host/trusted-intake.ts")).toBe(false);
    const ledgerSource = readFileSync(join(LS_ROOT, "session/phase1c-ledger.ts"), "utf8");
    expect(ledgerSource.includes("mutateM2SidecarLocked")).toBe(false);
    expect(ledgerSource.includes("writeFileSync")).toBe(false);
    const allowedReadLedgerExports = [
      "evaluateExecutionGate",
      "inspectDecision",
      "inspectExperience",
      "listRefutedDecisionOutcomeLinesFromSidecar",
      "readCheckpoint",
      "renderCheckpointLineFromSidecar",
    ];
    expect(Object.keys(phase1cLedger).sort()).toEqual(allowedReadLedgerExports);

    // Phase 1b sidecar lock exclusivity: unlocked `saveM2Sidecar` MUST NOT exist anywhere under src/learning-scientist!
    for (const file of walkModuleFiles(LS_ROOT)) {
      const text = readFileSync(file, "utf8");
      expect(text.includes("saveM2Sidecar")).toBe(false);
    }
  });

  test("DAG-check negative control: AST extractor, cycle/layer guards, and transitive capability isolation reject violations", () => {
    // Verify AST catches static import, re-export, dynamic import(), and require() in .mjs and .ts
    const mjsSpecs = extractModuleSpecifiersAst(
      "host/product-cli.mjs",
      `
        // comment mentioning import x from "./ignored.ts"
        import { a } from "./learning-session.ts";
        export { b } from "../session/capture.ts";
        const c = await import("../session/solve.ts");
        const d = require("../core/coverage.ts");
      `,
    );
    expect(mjsSpecs).toEqual([
      "./learning-session.ts",
      "../session/capture.ts",
      "../session/solve.ts",
      "../core/coverage.ts",
    ]);

    // Verify cycle detector rejects both direct cycles and cycles crossing .mjs entry points
    const cyclicGraph = new Map<string, readonly string[]>([
      ["host/product-cli.mjs", ["host/learning-session.ts"]],
      ["host/learning-session.ts", ["session/capture.ts"]],
      ["session/capture.ts", ["host/product-cli.mjs"]],
    ]);
    expect(findCycles(cyclicGraph).length).toBeGreaterThan(0);

    // Verify layer guard rejects upward imports across every protected boundary
    const badLayers = new Map<string, readonly string[]>([
      ["core/fail-closed-verifier.ts", ["session/types.ts"]],
      ["extraction/legacy-rate-extractor.ts", ["session/capture.ts"]],
      ["session/capture.ts", ["host/learning-session.ts"]],
    ]);
    expect(findLayerViolations(badLayers)).toEqual([
      "core/fail-closed-verifier.ts -> session/types.ts",
      "extraction/legacy-rate-extractor.ts -> session/capture.ts",
      "session/capture.ts -> host/learning-session.ts",
    ]);

    // Verify transitive reachability catches indirect smuggling from bare CLI to trusted-intake
    const smuggledGraph = new Map<string, readonly string[]>([
      ["host/product-cli.mjs", ["session/proposals.ts"]],
      ["session/proposals.ts", ["host/trusted-intake.ts"]],
      ["host/trusted-intake.ts", []],
    ]);
    expect(canReach(smuggledGraph, "host/product-cli.mjs", "host/trusted-intake.ts")).toBe(true);
  });

  test("Export parity & thin facade: host/learning-session.ts preserves all 14 functions and 10 public interfaces with zero logic", () => {
    const expectedFunctions = [
      "extractLinearRateFromText",
      "extractOperatingCondition",
      "openWorkspaceKernel",
      "parseLinearRateQuestion",
      "runArtifactLearningCapture",
      "runKernelBackedHostTurn",
      "runLearningCapture",
      "runLearningSolve",
      "runParkBlocker",
      "runRecordExecution",
      "runRecordRecurrence",
      "runRecordVariant",
      "runReopenArrival",
      "runResolveDispute",
    ];

    const actualKeys = Object.keys(learningSession).sort();
    expect(actualKeys).toEqual(expectedFunctions);
    for (const key of expectedFunctions) {
      expect(typeof (learningSession as Record<string, unknown>)[key]).toBe("function");
    }

    // Compile-time check that all 10 public interfaces remain exported from host/learning-session.ts
    type ExportedInterfacesCheck = [
      ArtifactLearningCaptureInput,
      CaptureHostMessage,
      ExtractedOperatingCondition,
      FallbackFetchReceipt,
      LearningCaptureInput,
      LearningSolveInput,
      RecordExecutionInput,
      RecordRecurrenceInput,
      RecordVariantInput,
      ResolveDisputeInput,
    ];
    const _typeAnchor: ExportedInterfacesCheck | null = null;
    expect(_typeAnchor).toBeNull();

    // Verify facade stays thin and contains zero local implementation logic (AST-verified)
    const facadePath = join(LS_ROOT, "host/learning-session.ts");
    const facadeText = readFileSync(facadePath, "utf8");
    const facadeLines = facadeText.trimEnd().split("\n");
    expect(facadeLines.length).toBeLessThanOrEqual(120);
    const sf = ts.createSourceFile(facadePath, facadeText, ts.ScriptTarget.Latest, true);
    for (const stmt of sf.statements) {
      expect(ts.isExportDeclaration(stmt)).toBe(true);
    }
    expect(facadeText.match(REGEX_SITES)).toBeNull();
    expect(facadeText.match(DOMAIN)).toBeNull();
  });
});
