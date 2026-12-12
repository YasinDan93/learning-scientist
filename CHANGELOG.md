# Changelog

## 0.1.3 - 2026-12-11

### Fixed

- Reclaim empty, half-written, unparseable, or non-object `m2-state.lock` files immediately under the kernel mutex so a writer killed between creating and populating the lock file no longer stalls subsequent writes until `staleLockMs` or fails with `sidecar_lock_timeout` (locks held by live processes remain protected regardless of age, and valid JSON locks without a valid `pid` continue to use `staleLockMs`).
- Synchronize in-memory pending event sequences with durable `ingested_events` metadata across duplicate `ingest`, `inspectRecoveryStatus`, read-view compilation, and `settleWithRetry`, and release settled in-memory entries by event ID without cursor eviction on head-aligned commits so another writer's or handle's head-aligned renumbering neither evicts uncommitted in-memory bodies nor reports spurious recovery gaps while never resurrecting settled events into memory.
- Require non-empty matching per-event digests (`eventPayloadDigests`) on head-aligned settlement replays (`alignToHead: true`), returning `conflict` / `event_id_payload_mismatch` when a digest is missing or mismatched while leaving default non-head-aligned replay behavior unchanged.

### Changed

- Commit `bun.lock` pinned to the public npm registry and install dependencies with `bun install --frozen-lockfile` in the three-platform GitHub Actions CI workflow.

### Known issues

- When another process holds the notebook write lock for more than about 1.6 seconds, concurrent commands, hooks, or MCP calls may return `storage_unavailable` or `busy_exhausted`; the notebook remains intact and retrying succeeds.
- These issues affect only the library API used directly from code. The command line, MCP tools and host hooks built into the release binaries open a fresh handle for every call and are not known to be affected (this is based on reading the code, not on a test of every path).
  - Overlapping library capture or variant-lifecycle writes: when the second write starts after the first has begun committing, it is rejected (for example with `non_contiguous_prefix` or `stale_snapshot`) and retrying succeeds. A capture that starts earlier, before the other write's event is recorded, is not protected this way: the library capture API checks whether a new observation contradicts existing evidence before recording its event, so two captures that start at the same time and read the same existing evidence can both be accepted even if they contradict each other. This has been the case since earlier releases.
  - A handle that keeps uncommitted events in memory while another process writes to the same notebook can lose the body of one of those events when it later commits a different event without head alignment; if the event has no replay source it is then reported as unrecoverable. This has been the case since earlier releases.
- If a replacement write is interrupted before committing, the pending replacement can temporarily mask the prior rule until the write completes or is recovered.
- On Windows, legacy files left inside `<workspace>/.learning-scientist/` after `learning-scientist migrate` keep the read-only attribute; removing them manually may require forced deletion.

## 0.1.2 - 2026-12-11

### Added

- Add a three-platform GitHub Actions CI workflow (`.github/workflows/ci.yml` for Ubuntu, macOS, and Windows, with actions pinned to full commit SHAs), a cross-platform SQLite handle-release test (`tests/learning-scientist/r11-handle-release.test.ts`), and [TESTS.md](TESTS.md) documenting how to run the test suite and interpret test IDs.

### Fixed

- Prevent interrupted or overlapping writes from wedging a notebook with `settle_conflict:non_contiguous_prefix` (an issue present since `0.1.0`): single-writer commits (`proposals`, user decisions, verified entries, and artifact-bound facts) now align their own uncommitted event to the stream head inside the commit transaction while preserving all other pending events and all grant/supersession/tombstone checks; notebooks already stuck under `0.1.0`/`0.1.1` recover automatically on the next write.
- Ignore entries that disappear (`ENOENT`, such as SQLite removing `-wal`/`-shm` when another process closes) during notebook directory symlink checks so concurrent access no longer reports spurious storage-unavailable errors; real symlinks and other filesystem errors remain refused.
- Bound live native `bun:sqlite` statements per connection and finalize them before `close()` so database files are released immediately when a notebook closes without retaining unbounded statements on long-lived connections; during `learning-scientist migrate`, intersect pre-migration and current file permissions before stripping write bits so legacy files are never left wider than their permissions before or during migration.
- Check `HOME`, `USERPROFILE`, and `os.homedir()` in container-check home-directory mount protection so a workspace containing any of them is refused with `workspace_not_mountable` (sibling directories that only share a name prefix remain allowed).
- Add a `hint` field to every `no_authorized_notebook` MCP tool response (`ls_recall`, `ls_status`, `ls_inspect`, `ls_propose`, and `ls_run_check`, including the second authorization check in `ls_run_check`) giving the full interactive `learning-scientist remember --workspace <path> --principal <principal> --key <key> --summary <text> --apply` command template without filling in local paths or principal names; all other statuses omit `hint`, and `ls_recall` keeps an empty `content[0].text` with no `context` field.
- Explain relative `--config` paths explicitly on `stderr` in `learning-scientist mcp` (`--config path must be an absolute path`) without writing anything to `stdout`.
- Improve cross-platform test portability with `file://` URLs for Node dynamic `import()`, normalized path separators, Windows-aware read-only directory checks, exact `MIGRATED.json` casing, bounded directory-removal retries, narrower platform guards, and 30 s timeouts on slow multi-round tests.

### Known issues

- On Windows, legacy files left inside `<workspace>/.learning-scientist/` after `learning-scientist migrate` keep the read-only attribute; removing them manually may require forced deletion.

## 0.1.1 - 2026-12-10

### Fixed

- **Unverified proposals and rejection records no longer displace confirmed decisions in recall** (affected `0.1.0`):
  - Previously, recall selected the latest revision per `(scope, claimKey)`. Submitting an agent proposal (`ls_propose`) on an already-confirmed key hid the confirmed decision behind the unverified proposal, and rejecting that proposal (`proposals reject`) left an archived rejection record (`validity = superseded` targeting the `proposed` entry) occupying the key so recall returned nothing.
  - Recall selection now keeps any readable confirmed entry (`validity !== "proposed"`) ahead of open proposals on the same key and excludes proposal-rejection records from key selection across both SQLite and in-memory repositories. Proposals on keys without a confirmed entry continue to be recalled as unverified, and `proposals confirm` / `remember` still replace prior decisions.
  - **Automatic recovery**: the fix takes effect on read without modifying stored data or the database schema. Notebooks already affected under `0.1.0` recover their confirmed decisions automatically after upgrading to `0.1.1`.

## 0.1.0 - 2026-12-10

Initial open-source release of `learning-scientist`.

### Documentation corrections after release

- `LICENSE` now contains the official Apache License 2.0 text. The file shipped in the `v0.1.0` tag had altered wording and no appendix; the project is licensed under Apache-2.0 as published by the Apache Software Foundation.
- Chinese quickstart examples now include Chinese tags, so a Chinese question can recall the example rule.
- `SECURITY.md` now points only to GitHub private vulnerability reporting.

No code or binary changes.

### Included

- Unified `learning-scientist` CLI (`version`, `hook`, `install`, `uninstall`, `doctor`, `trim`, `remember`, `revoke`, `proposals`, `history`, `mcp`, `migrate`).
- Local-first project memory store with external default storage (`~/.learning-scientist/workspaces/`, optional `--in-workspace`), explicit per-folder authorization on first confirmed `remember`, and fail-closed read-only checks.
- Interactive terminal confirmation (`yes`), coding-agent environment marker detection (`agent_environment_detected`), and minimal CLI write audit log (`history`).
- Layer-3 thin host hooks for:
  - Claude Code (`2.1.340`)
  - Codex CLI (`0.174.0-alpha.17`)
  - Antigravity / AGY (`1.4.10`, `2.39.0`)
- Safe `install` / `uninstall` with dry-run by default, atomic writes, timestamped backups before modifying host configs, and idempotent updates.
- Read-only `doctor` diagnostics and `trim` disk governance (audit log rotation and stale AGY conversation state cleanup).
- Stdio MCP server (`learning-scientist mcp`) and one-time legacy workspace storage migration (`learning-scientist migrate`).
- Standalone cross-platform binary build script (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, `windows-x64` experimental) and Apache-2.0 open-source export tooling.

### Fixed before release (independent review)

- Refuse to open workspace or external notebooks through symlinks at both directory and SQLite file layers (`notebook.sqlite` and WAL/SHM/journal sidecars).
- Make read-only commands (`proposals list`, dry-run previews, refused writes, `doctor`, `history`) open SQLite strictly read-only without calling `observeWorkspace` or modifying notebook bytes or permissions; also apply `PRAGMA busy_timeout` to the schema-version probe connection.
- Preserve user hooks sharing a group with `learning-scientist` during Claude Code and AGY reinstall and uninstall, removing only `learning-scientist` entries.
- Reject AGY `install` and `uninstall` when `<workspace>/.agents` is a symlink or non-directory.
- Preserve existing read permissions on legacy files during storage migration by only stripping write bits (`mode & 0o555`).
- Validate `ls_propose` text fields at the MCP boundary against control characters and internal metadata markers, and ship open-source MCP templates pointing to `learning-scientist mcp`.
- Enforce leak scanning inside `export.ts` (deleting the exported directory on failure), resolve relative `--out` paths in `build.ts` so `bun run build` works out of the box, and raise `engines.node` to `>=22.18`.

### Fixed after the independent re-review

- Allow AGY `install` to merge into an existing `learning-scientist` hook group containing preserved user entries (rejecting only invalid group or event shapes), and make AGY `uninstall` return `unchanged` when no tool entries remain.
- Match owned Claude Code and AGY hook entries strictly via `isOwnHookCommand` (absolute binary path + optional `LEARNING_SCIENTIST_HOME=` prefix + exact hook marker boundary) instead of substring matching.
- Re-read host configs immediately before writing backups or updates during `install --apply` and `uninstall --apply`, failing closed with `host_config_changed` if the file changed concurrently.
- Refuse to write `MIGRATED.json` through a symlinked or non-directory `<workspace>/.learning-scientist` when an external store already exists.
- Open idle SQLite notebooks without `-wal` or `-journal` side files via `file://...?immutable=1` for read-only inspection and schema probes, so both Bun and Node read cleanly without creating side files and subsequent writes succeed.
- Report pre-release older notebook schemas (`1 <= version < 3`) explicitly as `notebook_schema_outdated` in CLI memory commands and `schema_outdated` in `doctor`.
- Preserve a caller-created empty export directory (clearing only exported files inside it) when `export.ts` fails leak scanning, while still removing newly created output directories.

### Fixed after the second re-review

- Replace shape-based hook ownership matching with verbatim equality against exact recorded install commands stored under `~/.learning-scientist/config/installed/` (falling back to the default binary command for pre-record installs) across Claude Code and AGY `install`, `uninstall`, and `doctor`.
- Check the host config before creating directories or writing files during `install --apply`, snapshot `mcp.json`, and roll back both the hook config and `mcp.json` if the host config changes before the final write (`host_config_changed`).
- Read idle notebooks with a 0-byte `-wal` file cleanly without creating files, and fail closed with `notebook_wal_index_missing` (`wal_index_missing` in `doctor`) before opening SQLite when a non-empty `-wal` exists without `-shm`.
- Share the outdated-schema gate (`workspaceNotebookSchemaOutdated`) across CLI, host hooks, and MCP openers so pre-release v1/v2 notebooks are refused untouched across all entry points.

### Fixed after the third re-review

- Write Claude Code and AGY install records under `~/.learning-scientist/config/installed/` before modifying the host config during `install --apply`, and roll back the install record (and newly created `installed/` directory), `mcp.json`, and hook config on any failure so failed installs never leave unrecognized host registrations behind.
- Open read-only schema-gate probes with `mainFileOnly: true` (`?immutable=1`) instead of plain read-only fallback when a notebook has a non-empty `-wal` without `-shm`, so older notebooks are refused by hooks and MCP without writing any side files; restore the missing WAL index via `restoreWalIndexForWriter` only on writer openers after the schema gate passes.

### Fixed after the fourth re-review

- Serialize `install --apply` and `uninstall --apply` with an exclusive `0600` lock file (`~/.learning-scientist/config/install.lock`, failing with `install_in_progress` and naming the lock path without deleting foreign locks, cleaning up empty dirs newly created by `uninstall --apply`), re-check host config and re-plan `mcp.json` under the lock, and guard install rollback so it only restores files whose content still matches what this run wrote.
- Refuse notebooks with non-empty `-wal` frames and a missing `-shm` index uniformly with `notebook_wal_index_missing` across CLI, hooks, MCP, and workspace openers without writing any files, removing automatic WAL index rebuilding and main-file-only schema probing.

### Fixed after the fifth re-review

- Recompute hook command ownership, host-config merge/removal plans, and (for uninstall) hook-config file state under `config/install.lock` before applying changes, so runs that planned before a concurrent failed install rolled back never act on stale records and report actual applied changes.
- Clarify the missing-WAL-index limitation in all three READMEs to state that notebooks and side files are neither created nor modified while hooks still record refusal reasons in their audit logs.

### Windows and MCP-only setup

- Open idle read-only SQLite `file:...?immutable=1` URIs under Bun with explicit numeric `SQLITE_OPEN_READONLY | SQLITE_OPEN_URI` flags so Windows standalone binaries read idle notebooks without creating `-shm` or retrying plain paths, and map unexpected open/grant-read failures in `openAuthorizedWorkspaceKernelReadOnly` to `unavailable:storage_unavailable` instead of `internal_error`.
- Add `learning-scientist install --host mcp` to register workspaces in `mcp.json` (serialized under `config/install.lock` with post-lock re-planning) and print ready-to-paste `mcpServers`, `vscode`, and `opencode` configs; refuse hook installation on Windows (`hooks_unsupported_on_windows`) while keeping `uninstall`, `doctor`, and `hook` available.
- Relax host version checks to compatible ranges (`claude-code-matrix-2026-12-10-v2`, `codex-cli-matrix-2026-12-10-v2`, `agy-matrix-2026-12-10-v2`) while keeping verified version lists unchanged, and update all three READMEs with platform status, MCP-only setup (including PowerShell single-line commands), and the moved-workspace `migrated_store_missing` limitation.

### Recall text for structured-content clients

- Include `context` (identical to `content[0].text`) in `ls_recall`'s `structuredContent` when and only when `status` is `"injected"` (`deliveryId !== null`), keeping non-injected responses strictly to `{ status, deliveryId, contextBytes }`.
- Document `mcp.json` missing-workspace `config_invalid` and missing external notebook directory (`migrated_store_missing` / `storage_unavailable`) limitations, update Windows 11 MCP test status (tested with dsh and opencode; VS Code configuration untested), and fix hook-setup step numbering in all three READMEs.

### Fixed after the Windows MCP review

- Preserve all existing fields, optional keys, and property ordering in `mcp.json` (including top-level `storageRoot` and per-workspace `contextBudgetBytes` and `checks`) when appending a workspace during `install --host mcp` or hook installation, leaving already-registered configs untouched.
- Reject `mcp.json` appends before writing any file (in both dry-run and `--apply`, including post-lock re-planning) with `mcp_config_full` when exceeding 64 workspaces or 65536 UTF-8 bytes, and with `storage_root_invalid` when an existing `storageRoot` is untrusted for the newly added workspace.
- Catch exceptions from `kernel.observeWorkspace` in `openAuthorizedWorkspaceKernelReadOnly`, closing the repository and returning `{ status: "unavailable", reason: "storage_unavailable" }` instead of leaking an open handle or raising `internal_error`.
- Clarify in all three READMEs that only dsh and opencode have been tested end to end over stdio MCP and explain both outcomes (`config_invalid` and `migrated_store_missing`) when moving or renaming a workspace directory.
