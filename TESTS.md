# Running and Reading the Test Suite

## Prerequisites

- **Bun 1.3.14+** (runs the TypeScript test suite, builds binaries, and provides `bun:sqlite`)
- **Node 24+** (used by tests that verify `--experimental-strip-types` module loading and `node:sqlite` compatibility)
- **`lsof`** on macOS (used by `tests/learning-scientist/r11-handle-release.test.ts` to verify that closed SQLite database files are no longer held open; Linux inspects `/proc/self/fd` and Windows verifies directory rename)

## How to Run

From the repository root:

```sh
bun install
bun run typecheck
bun run test
```

To run a single test file:

```sh
bun test tests/learning-scientist/<file>.test.ts
```

## Isolation Guarantee

All tests run offline with zero external model or network calls, never invoke real host binaries, and operate exclusively inside temporary directories under the system temp folder. They never read or modify your real `~/.learning-scientist` directory or host configuration files.

## Test File Names and Test IDs

Files under `tests/learning-scientist/` are named after the milestone or subsystem they cover:

- **`r11-` prefix** (for example, `tests/learning-scientist/r11-o1-internal.test.ts`, `tests/learning-scientist/r11-h1-internal.test.ts`, `tests/learning-scientist/r11-phase1b-acceptance.test.ts`): tests introduced across the v0.1 and v0.2 development milestones, including CLI/install/release (`o1*`), host hooks (`h1`/`h2`), external notebook storage (`ma`), the MCP server (`mb`), container checks, core memory phases (`phase1*`), and v0.2 schema/consolidation/injection/review-fix suites (`tests/learning-scientist/r11-n1-internal.test.ts`, `tests/learning-scientist/r11-n3-internal.test.ts` including N6/pn6 and N6.2/pn62 atomic claim-publish-finalize/abort recovery, strict pending-plan guards, and disjoint receipt-bound identity, `tests/learning-scientist/r11-n4-internal.test.ts`, `tests/learning-scientist/r11-n5a-internal.test.ts`, `tests/learning-scientist/r11-n5b-internal.test.ts`). Earlier files (`r9-`, `review-regressions`, `phase1-`) cover regression and kernel behavior carried forward into v0.1 and v0.2.
- **`-INT-` test IDs** (for example, `H2-INT-05`, `O1-INT-07`): internal unit and integration test cases written alongside each module. Some earlier files number their cases as `Gate <n>` instead (for example, `Gate 7.6`).
- **`P1B-` test IDs** (for example, `P1B-01` through `P1B-24`): core trust-tier, provenance, and in-transaction supersession cases covering proof tiers (`user_decided`, `execution_witnessed`, `artifact_bound`, `unverified`) and fail-closed demotion.

Some test comments reference internal specification section numbers (such as `Spec §3` or `W-9`). Those internal working specifications are not published in this repository; each test case is self-contained and documents its expected behavior directly through its assertions.

## Handle-Release Verification

`tests/learning-scientist/r11-handle-release.test.ts` runs on all platforms without platform skips. It opens a file-backed database through `openSqliteDatabase`, executes many distinct statements across the bounded statement pool, closes the connection, and verifies that no files in the temporary database directory remain held open by the process (`/proc/self/fd` on Linux, `lsof` on macOS, and directory rename on Windows).

## Platform-Specific Skips on Windows

Tests that rely on POSIX-only filesystem semantics (such as `chmod` permission enforcement on directories or files, POSIX symlinks, or host hooks that are unsupported on Windows) are skipped or narrowed on Windows using `test.skipIf(process.platform === "win32")` or `process.platform !== "win32"` guards inside a test. Platform-neutral tests—including SQLite storage, MCP tools, CLI workflows, and Node type-stripping checks—run on Linux, macOS, and Windows.
