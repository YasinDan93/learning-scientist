# Changelog

## 0.10.0 - 2026-12-26

### Added

- **One-command setup (`learning-scientist setup [--workspace W] [--principal P] [--host h1,h2|all] [--bin B] [--apply]`)**:
  - Detects installed host binaries (`claude`, `codex`, `agy`, `opencode`) in absolute `PATH` directories (ignoring relative entries, workspace-local files, and forbidden roots) plus macOS `.app` bundles (`ChatGPT.app` for Codex CLI and `OpenCode.app` for OpenCode, honoring `LEARNING_SCIENTIST_APP_DIR`).
  - Probes `<bin> --version` directly without a shell (5-second timeout), extracts the first version number (stripping `v` and preserving prerelease suffixes), and passes it to `install --host <H> --host-version`.
  - Resolves `principal` from `--principal`, or reuses a unique existing workspace `principal` across `mcp.json` and hook configs (defaulting to `owner`, or failing with `principal_conflict` and zero writes when multiple distinct principals exist).
  - Dry-run preview by default (zero writes): previews `install --host mcp` first (failing overall on MCP preview error) and every detected host (recording per-host failures in `skipped`), then `--apply` runs `mcp` followed by each planned host sequentially (stopping on first failure and listing completed and incomplete steps). On Windows, configures MCP only and marks hook hosts as `hooks_unsupported_on_windows`.
  - Outputs structured JSON (`detected`, `skipped`, `steps`, `clientConfigs`, `nextSteps`) without writing notes, granting workspace authorization, or editing any MCP client config.

### Fixed

- **OpenCode 2.x prompt deduplication across >1024 messages**: message IDs that still retain delivered text or are still waiting for their hook response are no longer evicted from the per-session deduplication set by the `1024` entry cap.
- **Unparseable OpenCode version strings**: CLI `--host-version` values whose major version cannot be parsed are rejected with `host_version_unsupported` (zero writes), while unparseable stored `opencodeVersion` values in existing hook configs are treated as undeclared by both `install` (preserving the existing plugin shape) and `doctor` (reporting `opencode_host_version_undeclared` instead of `opencode_plugin_api_mismatch`).

## 0.9.1 - 2026-12-26

### Fixed

- **OpenCode 2.x hooks**: v0.9.0 generated only the OpenCode 1.x function-export plugin, which failed to load on OpenCode 2.x so hooks never triggered. `install --host opencode` now determines the OpenCode version in order: (1) CLI `--host-version`, (2) `opencodeVersion` in the existing hook config, (3) neither declared—if neither is declared and the workspace already has a managed 1.x plugin, it keeps 1.x (`notes` includes `opencode_host_version_undeclared`); otherwise it generates the 2.x plugin (`export default { id: "learning-scientist", async setup(ctx) }`) using `ctx.session.hook("prompt" | "context")` and `ctx.tool.hook("execute.after")` (session map capped at 256; per-session delivered text capped at 32 KiB, dropping oldest; prompt order preserved and same `messageID` delivered once per session; late results for evicted/rebuilt sessions dropped). Major `< 2` keeps 1.x unchanged; major `>= 2` writes 2.x.
- **Upgrading from 0.9.0 without a declared version on OpenCode 2.x**: users who installed in v0.9.0 without `--host-version` and are now using OpenCode 2.x **must** pass `--host-version` (for example `--host-version 2.6.7`) when reinstalling `learning-scientist install --host opencode --workspace <W> --principal <P> --host-version 2.6.7 --apply`, otherwise `install` keeps the existing 1.x plugin.

### Added

- `doctor` checks whether the installed OpenCode plugin API matches the major version declared in the hook config: when `opencodeVersion` is declared and mismatches, it exits non-zero with `opencode_plugin_api_mismatch` and the reinstall command; when undeclared, it does not report a mismatch and keeps 1.x healthy (`exitCode: 0`) with `opencode_host_version_undeclared`, the plugin API shape, and guidance to check `opencode --version` first before reinstalling with `--host-version`.
- `install --host mcp` adds `clientConfigs.opencodeV2` (`{ mcp: { servers: { "learning-scientist": { type: "local", command, environment? } } } }`) while keeping `clientConfigs.opencode` unchanged.

## 0.9.0 - 2026-12-22

### Changed

- npm now publishes a single pure JavaScript package (`learning-scientist`, Node.js >= 22.18) across macOS, Linux, and Windows; `learning-scientist-windows-x64` and `optionalDependencies` are removed. Standalone binaries (including Windows `.exe`) continue to be published on GitHub Releases.
- On Windows, `self-install` from the JS distribution writes `%LS_HOME%\bin\cli.mjs` and a CRLF `%LS_HOME%\bin\learning-scientist.cmd` launcher (refusing cmd-unsafe paths with `path_unsupported_for_cmd` before writing). Any existing `learning-scientist.exe` is left untouched and noted as no longer updated.
- `install --host mcp` launches `.mjs` targets through Node (`process.execPath`) across all client config formats (`mcpServers`, `vscode`, `opencode`, `grok`), and defaults to `%LS_HOME%\bin\cli.mjs` on Windows when present.

## 0.8.1 - 2026-12-22

### Fixed

- Bidirectional control characters are escaped in prompts and CLI output.
- Storage migration names a damaged translation lock (`translation_lock_unavailable`).

## 0.8.0 - 2026-12-22

### Changed

- The npm package ships a pure JavaScript bundle for macOS/Linux (Node.js >= 22.18); only `learning-scientist-windows-x64` remains as a platform package. `self-install` writes a launcher at the unchanged stable path.

### Fixed

- `proposals confirm` keeps the proposal's `detail`.

## 0.7.1 - 2026-12-22

### Added

- Optional note translations: `noteLanguages` setting (default off), `translations` on `ls_propose` when enabled, `--summary-zh-CN` / `--summary-zh-TW` on `remember` and `proposals confirm`. Stored in `display-translations.json`; recall never reads it.

### Fixed

- Changelog wording for the OpenCode hook command.

## 0.7.0 - 2026-12-22

### Added

- **OpenCode hooks** (`install`, `uninstall` and `doctor` accept `--host opencode`; the hook command is `hook opencode`): a zero-dependency workspace plugin injects matching notes once per prompt and records `bash` exit codes as receipts, using the same recall, authorization and budget rules as the Claude Code hook. No host version ceiling.
- `install --host mcp` prints a Grok Build `config.toml` snippet (`clientConfigs.grok`).

### Fixed

- The Claude Code hook stays silent when executed by Grok Build.
- The settings view notes that values shown beside an unsaved draft may be outdated.

## 0.6.1 - 2026-12-21

### Fixed

- **UI commands use the running program's full path**: `startUiServer` accepts optional `program?: readonly string[]` (defaulting to `[process.execPath]` for compiled binaries or `[process.execPath, <cli/main.ts>]` when run from source), `learning-scientist ui` passes its own executable path, and all UI-generated commands (`pending` confirm/reject, `health.hosts[].fix`, `/command`) quote every segment via `quoteCliArg` so pasted commands work without `learning-scientist` on `PATH` (external tool commands such as `claude mcp list` are unchanged). `/api/session` exposes `program: string[]`, which Windows itemized argument views display in the **Program** row.
- **Selecting another item preserves search, filters, and drafts**: self-initiated URL hash updates use `history.pushState` / `history.replaceState` with tracked hash state so changing the selected note/record/proposal/health item in the same project and tab no longer triggers an external navigation reload; search text, tag/channel filters, and open **Remember** drafts are preserved without re-fetching the list, while browser back/forward, reload, and manual hash edits still restore state accurately.
- **Unsubmitted UI inputs are preserved and isolated**: **Remember** drafts (per project), **Correct this note** drafts (per project and revision ID), **Reject reason** inputs (per project and proposal ID), and unsaved **Settings** edits survive language switches, manual refreshes, and returning to the page without leaking to other projects or notes.

### Changed

- No storage schema change, no hook or MCP config content change, and zero new dependencies.

## 0.6.0 - 2026-12-20

### Added

- **Local read-only web UI (`learning-scientist ui [--port <N>] [--no-open]`)**:
  - Starts a foreground loopback-only HTTP server (`127.0.0.1`) with a per-session random token (`http://127.0.0.1:<port>/?t=<token>`), strict `Host` validation, `Content-Security-Policy` blocking external sources, `Cache-Control: no-store`, and a self-contained single-file page embedded directly into the standalone binary.
  - Project list discovered from `config/mcp.json`, hook configs, and the current directory (when authorized), deduplicated by canonical path with the current project listed first and per-project `pendingCount` badges.
  - Per-project read-only views: **Recalls** (up to 200 recent deliveries showing the exact revision summary delivered, source channel, and `omittedCount`), **Notes** (server-side `?q=` search across keys/summaries/details/conditions/tags with `total` count, tag filter, progressive disclosure from summary to full detail, version history, links, corrections with `originalText`/`correctedBy`, localized kind/field labels, source pointers, and read-only terminal command builders via `GET /api/projects/<id>/command`), **Pending** (open proposals with customizable shell-quoted `?reason=` reject command and conflicts with `count` and note jump links), and **Health** (dedicated **Memory server config** row for `mcp.json`, installed hosts with copyable `fix` commands when unhealthy, uninstalled hosts collapsed under **Other supported integrations**, `opencode` MCP read from `opencode.json` and Claude Code/Codex/AGY MCP marked unchecked with terminal check commands, localized read-only doctor details, read-only notebook self-check, read-only `revoke` command builder with risk warning, and secondary **Export issue report** JSON download without note bodies).
  - URL hash routing (`location.hash` + `hashchange`) with a top-bar **Refresh** button so browser back/forward, refresh, and multiple tabs stay independent, plus accessible `:focus-visible` outlines, wrapped command blocks, sticky desktop note detail, and mobile back-to-list navigation.
  - Independent **Settings** view (`GET`/`PUT /api/settings`) persisted atomically to `~/.learning-scientist/ui-settings.json` (`language`, `theme`, `homePage`, `openLastProject`, `lastProject`, `recallBudgetBytes`, `tagTable`, `projects`) with trilingual UI (`zh-CN`, `zh-TW`, `en`), light/dark/system theme, before/after change preview, 64 KiB serialized file-size guard (`PUT` returns `400` without modifying disk if exceeded), and read-only fallback inside coding-agent environments (`PUT` returns `403`).
  - **Windows command-line limitation**: POSIX shell quoting is not applied on Windows (`win32`); `/api/session` reports `copyableCommands: false`, `pending` / `command` return unescaped `args` arrays with `commands` / `command: null`, `health.hosts[].fix` is `null`, and the page renders itemized arguments with no copyable command strings or Copy buttons.
- **Recall settings (`ui-settings.json`)**: optional global and per-project (`projects.<id>`) `recallBudgetBytes` (integer `2000`–`16000` or `null`, tighten-only: `min(existingBudget, setting)`) and `tagTable` (`false` removes tag tables on all recall paths; `true` or unset preserves original behavior). Read on every recall by CLI `recall`, MCP `ls_recall`, and Claude Code / Codex / AGY hooks without restarting or modifying host configs; missing, corrupted, or invalid files leave 0.5.0 output unchanged.
  - Optional display-only translations sidecar (`<notebook-dir>/display-translations.json`, `schema: 1`) matched strictly by `revisionId`, labeled as translation with an instant toggle to view original text; original notes and recall never read or alter this file.
  - Strictly read-only on all `GET` requests: never creates files or directories, never writes delivery receipts, never upgrades outdated SQLite schemas (reports them as `unavailable`), and never exposes note content for revoked projects.
- **CLI `--help` / `-h` / `help`**: prints usage text (including `ui [--port <N>] [--no-open]`) to `stdout` with exit code `0`.

### Changed

- No storage schema change, no hook or MCP config content change, and zero new dependencies; default recall output (without `ui-settings.json` overrides) remains byte-for-byte identical to 0.5.0.

## 0.5.0 - 2026-12-20

### Added

- **npm package distribution** (`npm/learning-scientist/` and `npm/build-packages.mjs`): main `learning-scientist` Node launcher package plus five optional platform packages (`darwin-arm64`, `darwin-x64`, `linux-arm64`, `linux-x64`, `windows-x64`) with no npm lifecycle scripts (npm publishing is performed manually, not in `release.yml`).
- **`learning-scientist update` and `self-install`**: manual upgrade via `npm install -g learning-scientist@latest` (requires both the main package and platform packages on npm) followed by atomic replacement of `~/.learning-scientist/bin/learning-scientist` (`self-install`) so existing hook and host configs remain byte-for-byte unchanged. `self-install` refuses coding-agent environments, requires terminal confirmation unless invoked by a confirmed `update`, and rejects symlinked target paths before probing or writing. `update` is the only command that accesses the network.

### Fixed

- **Strict UTF-8 validation on host configs**: `install` and `uninstall` validate existing host configs as strict UTF-8 before writing or backing up, leaving non-UTF-8 files untouched.
- **Lossless JSON preservation check**: `install` and `uninstall` verify that untouched JSON values (exact decimal numbers, no duplicate keys, prototype-safe keys) remain identical before rewriting existing host JSON configs or `mcp.json`.
- **Reinstalls preserve project config settings and `agyDataDir`**: re-running `install --apply` merges into existing hook project configs (preserving `contextBudgetBytes`, `tagTable`, `textPrefetch`, `auditLog`, `storageRoot`, and an existing `agyDataDir` unless `--agy-data-dir` is explicitly given) and refuses invalid or unfaithful existing project configs without modifying any files.
- **Codex MCP server registration survives hook reinstalls**: non-hook TOML tables (such as `[mcp_servers.learning-scientist]` inserted by `codex mcp add` before `# <<< learning-scientist`) are preserved outside the managed hook block when `install --host codex --apply` or `uninstall --host codex --apply` runs.

### Changed

- No storage schema change, no hook config content change, and no change to the rules text.

## 0.4.1 - 2026-12-20

### Fixed

- Claude Code (client name `claude-code`) receives `ls_recall` results as text only, so the 7168-byte limit holds there too; it used to show the model the uncapped `structuredContent`. A call with no note to show says so in the text, and unknown expand keys are listed as `Not found: …`. Requested keys that do not fit are always named or counted (`+N more`).
- `ls_recall` accepts `expandKeys` or `expand` without a query and returns those notes plus the mandatory ones.
- The receipt under a returned `deliveryId` lists exactly the note revisions shown in the text.
- No storage schema change, no hook config change, no change to the rules text.

## 0.4.0 - 2026-12-19

### Added

- `ls_recall` accepts `queries`: up to 8 `{query, tags?}` lookups in one call, with each note returned once and unmatched items named.

### Changed

- `ls_recall` results are compact: the text of one call is at most 7168 bytes, one line stating the default header values, shorter note headers (`[claimKey | rev= | date= | non-default fields]`), `proof=unrecorded` on records that carry no proof, and a `More matching notes (use expandKeys): …` line, with a `(+N more)` count when not every key fits, so nothing matched is dropped silently. CLI `recall` and hook injection keep their format.
- Server instructions, the `ls_recall` description and `templates/mcp/rules.md`: look up a list of items together, and keep this conversation's pending items out of project memory. **If you pasted the rules into your project, paste the new file again.**
- No storage schema change and no hook config change.

## 0.3.1 - 2026-12-18

### Changed

- Codex hook: newer 0.x releases of the Codex CLI are supported (`>= 0.174.0-alpha.17` and `< 1.0.0`), for both note injection and execution receipts. 0.3.0 did nothing on anything newer than 0.174.x. Claude Code (2.x) and AGY already accepted newer minor versions.
- Release workflow: the release notes of the tag are now attached (a tag without them fails instead of publishing generated text); actions moved to Node 24.

## 0.3.0 - 2026-12-18

### Changed

- Hosts and `ls_recall` now receive notes at summary level by default; full detail is read on demand. Raw entry-metadata JSON no longer appears in model-visible text, and repeated lines across a note's blocks are removed (lines inside one block and inside code fences are kept).
- Hook injections have a 4096-byte soft budget for optional notes (tag table capped at 1536 bytes) when `contextBudgetBytes` is not set. Mandatory notes are not subject to the soft budget; they must still fit the hard budget. Set `contextBudgetBytes` to choose your own budget.
- `ls_recall` accepts `expandKeys` (up to 8) to read several notes in one call.
- Every note header shows `date=YYYY-MM-DD`.
- Recall follows recorded note relations: a user-confirmed note that supersedes or merges older notes replaces them (they can still be expanded by `claimKey`); a replacement that does not fit the budget, or whose dependencies are invalidated, does not hide the older note; unconfirmed results never hide a note and are listed next to it as `variant_of=`; conflicting notes are placed together with `conflicts_with=`.
- A claim key that would break a header line (`|`, `[`, `]`, `,`, control characters, or a leading `rev:`) is shown as `claim=rev:<revisionId>`; pass that to `expand` / `expandKeys`. Other header values are percent-encoded where needed.
- `expand` / `expandKeys` accept claim keys up to 256 characters.
- Text prefetch also matches on a note's conditions.
- Revised MCP server instructions, tool descriptions and `templates/mcp/rules.md`, including how to handle notes that disagree. **If you pasted the rules into your project, paste the new file again.**
- No storage schema change.

## 0.2.0 - 2026-12-13

### Fixed

- Release in-memory pending events strictly by event id for the events settled by the current `settle` commit rather than also evicting events by sequence cursor; previously, a long-lived library handle holding uncommitted events in memory while another writer renumbered them (for example via a head-aligned write) could evict an event that was still pending in storage and later report it as unrecoverable (an issue present since earlier releases, affecting only direct library API callers; the CLI, MCP tools, and host hooks open a fresh handle per call).
- Reconcile in-memory pending entries against durable ingested metadata during `ingest` before checking buffer capacity so entries already settled by another handle are dropped instead of filling the buffer and triggering spurious `backpressure_overflow` errors on long-lived library handles (affecting only direct library API callers; the CLI, MCP tools, and host hooks open a fresh handle per call).
- Filter consolidation package `recentCorrections` to corrections whose target revision is currently visible to the principal (`view.visibleRevisionIds`) in both `ls_consolidate` and `ls_consolidate_submit`, and re-check workspace authorization before returning a consolidation package (`grant_revoked` on late revoke).
- Make `ls_consolidate_submit` claim raw items atomically before publishing (`beginConsolidationRun` → idempotent `kernel.settle` → `finalizeConsolidationRun`, tracking pending plans inside `writes_json` without schema changes) and recover interrupted runs at the start of submission and `learning-scientist review undo --apply`, so competing submissions over the same raw items fail cleanly with `package_stale` and interrupted publishes finish cleanly on retry even after later user corrections change subsequent package IDs.
- Derive raw-item identity and `command_receipt` trust in `ls_raw_add` strictly from the verified `tool_execution` receipt record (`receiptId`, `command`, `exitCode`, `outputExcerpt`) while ignoring caller-supplied text; unknown or unverified receipt pointers remain `external`.
- Match `structuredContent.tagTable` in MCP `ls_recall` and CLI `learning-scientist recall` to the exact prefix of tags rendered in the budget-fitted tag table text.
- Add `core/injection-safety.ts` (`flattenLineBreaks` and `neutralizeNoticeLines`) to flatten Unicode line separators and control characters in tag display names and neutralize stored note lines imitating `Consolidation pending:` across MCP, CLI, and hook outputs without growing byte length, keeping program-generated pressure notices on the last line.
- Harden v0.2.0 consolidation, storage, and migration paths: preflight consolidation submission size using each planned event's full serialized JSON byte length plus 512 bytes overhead (32 KiB cap returning `submission_too_large` before claiming), persist workflow `coords` in `pendingPlan`, guard whole-package raw statuses (`guardRaw`), require all 7 `pendingPlan` fields in both write validation and application-level pending-run listing across SQLite and in-memory backends, require finalized `writes_json` to be a JSON object without `pendingPlan`, catch publish exceptions as `unavailable` while leaving interrupted runs pending for direct retry (re-reading the run record before publishing and rejecting missing/reverted runs with `run_reverted`, checking via a shared helper that `not_pending` finalization is neither reverted nor carrying residual `pendingPlan` nor unparseable before accepting it as completed, verifying during recovery that the revision ID set in `pendingPlan.newRevisions` equals the run record's `revisionIds` set or else refusing with `corrupt_pending_consolidation_run`, requiring every element in saved `results` to be a plain JSON object (rejecting `null`, primitives, or arrays as `corrupt_consolidation_run_record`), treating residual `pendingPlan` keys via `hasAnyPendingPlanKey` as `corrupt_consolidation_run_record`, and letting `learning-scientist review undo` run ordinary revert skipping unpublished planned revisions while restoring unowned raw items), isolate per-run recovery failures (`failedRunIds`; note that recovering another caller's already-claimed pending run before returning `package_stale` is intentional), persist raw pointer updates before reading corrections, visible revisions, and the tag table in `ls_consolidate` with live-clock/grant-generation verification (including empty-ledger responses), normalize unverified `command_receipt` caller text before applying the `caller-text:v1` prefix disjoint from `receipt-identity:v1`, extract stored tag lists via `json_quote(json_extract(effective_content_json, '$.tags'))` so only true JSON arrays count as tags (`null`, plain or array-shaped text, non-strings, or malformed JSON treated as empty/string-only) across recall, tag table, and consolidation while skipping C0/DEL/C1 controls and folding U+2028/U+2029 to space, sanitize offline `session/solve.ts` deliveries with `neutralizeNoticeLines`, clarify the two consolidation signals in `templates/mcp/rules.md`, refuse notebooks marked at the current schema version while missing required v4 columns untouched with `sqlite.schema_inconsistent:note_revisions` (both during probe and in-tx), and serialize concurrent first-time v3-to-v4 upgrades via an OS-held `BEGIN EXCLUSIVE` lock on `<db>.upgrade-lock.sqlite` (pre-created with `wx` at `0600` and `lstat`-verified as a regular file before any `chmod`, 30 s wait timeout, retained on disk, ignoring legacy `.upgrade.lock`) with hot rollback-journal recovery (`{ readwrite: true }` on `SQLITE_READONLY_ROLLBACK`), a locking read-snapshot backup (no `immutable` mode) of main + `-wal` only, and no file copy inside the write transaction (`sqlite.upgrade_backup_required`).

### Changed

- Upgrade the local SQLite notebook storage schema from v3 to v4: rebuild `note_revisions` with `trust_tier`, `level`, `lang`, `content_hash`, and `idx_note_revisions_hash` (moving `kind`, `validity`, and `trust_tier` validation to repository write boundaries while keeping the SQL `scope` check constraint), and add the `tag_registry`, `tag_aliases`, `revision_tags`, `note_links`, `note_corrections`, `raw_items`, `consolidation_runs`, and `note_usage` tables.
- Add transactional, idempotent v3-to-v4 migration with pre-migration `0600` backups (`<db>.pre-v4-<ms>` plus `-wal` when present, omitting `-shm`), ancestry-based `trust_tier` backfill, normalized `tag_registry`/`revision_tags` backfill, and automatic rollback on failure; workspace openers automatically migrate v3 notebooks while continuing to report schema versions `< 3` as `notebook_schema_outdated` without modifying files.
- Add deterministic content hashing and tag normalization (`core/content-hash.ts`) and trust-tier guards (`core/trust-tier.ts`), compute `content_hash` and register normalized tags at repository write time across both SQLite and in-memory repositories, enforce valid `(validity, trustTier)` pairings atomically, and clean up associated rows in the new tables (and orphaned namespace tags) during `eraseRevision`.
- Extend query tag extraction (`recallTagsForPrompt`) to split identifier-shaped tokens on `_`, `-`, `.`, `/` and camelCase boundaries (for example `API_PORT` into `api` and `port`, `maxRetryCount` into `max`, `retry`, `count`, and `HTTPServer` into `http`, `server`) after preserving all legacy tags in their original order, and match request and note tags using canonical `normalizeTag` forms across both hooks and MCP.
- Add an always-appended tag table (`tagTable` in `structuredContent` and a separate `content[1]` text block capped at 8192 UTF-8 bytes) and an optional `tags` parameter (up to 16 tags) to MCP `ls_recall`, computed in the same read view as the recalled notes via a shared visibility-checked eligibility predicate (`core/tag-catalogue.ts`), and add the read-only paged `ls_tags` tool (200 tags per page).
- Update MCP server instructions, tool descriptions, `templates/mcp/rules.md`, and READMEs to describe the tag table, model tag selection with `ls_recall(..., tags)`, and `ls_tags` pagination.
- Add the raw-ledger consolidation pipeline (`consolidation/{raw-ledger,package,verify,write}.ts`, `session/consolidation.ts`), three new MCP tools (`ls_raw_add`, read-only `ls_consolidate`, and `ls_consolidate_submit` in fixed tool-list order), optional per-workspace `consolidation` thresholds in `mcp.json`, single-read-view consolidation projection (`kernel.readConsolidationView`), and repository raw-ledger / `recordConsolidationRun` parity across SQLite and in-memory backends: raw text is hashed and never stored, consolidation packages are deterministically clustered and byte-capped, submissions are independently checked by eight verifiers, and accepted results commit atomically as proposal-tier revisions (`trust_tier=proposal`, `validity=proposed`) with idempotent replay and crash recovery.
- Add opt-in automatic-tier consolidation writes, authority boundaries, field-level corrections with protected inheritance, terminal review and undo commands, and lazy raw-item fading without adding any MCP tools or changing the v4 schema:
  - Add per-workspace `autoWrite: { enabled, maxPerHour, maxPerRun }` (default `enabled: false`, `maxPerHour: 10`, `maxPerRun: 5`) and `consolidation.rawRetentionDays` (1..365, default 30) to `mcp.json` with whole-config validation. When enabled, only fully eligible `new` consolidation results land at `trust_tier=auto`, `validity=supported_in_context`, `mandatory=false`; per-run and rolling 60-minute rate limits demote excess items to proposals with `autoDemoted: "rate_limited"` (undoing a run never refunds quota).
  - Enforce strict authority boundaries so `auto` revisions never gain confirmed authority: recall renders `[AUTO / NOT USER-CONFIRMED]` with `requiresInspectionBeforeAction=true`, `ls_inspect` reports `proofTier: "unverified"` with `demotionReason: "auto_tier_not_confirmed"`, `confirmed` always takes precedence over `auto` and `proposal` on the same `claimKey`, `mandatory` is refused at the repository boundary (`mandatory_requires_confirmed_tier`) for non-`confirmed` tiers, and cross-script review, rate-rule conflict checks, and solver paths require `trust_tier=confirmed`.
  - Add repository correction storage and replacement-chain protection inheritance (`recordCorrection`, `listCorrections`, chain-walking `listProtectedFieldsByRevisions`), and hold consolidation updates that touch protected fields (`verdict: "held"`, stored as proposals with `conflicts_with` links and raw items marked `consolidated`).
  - Add terminal-only `learning-scientist review` (read-only JSON/`--text` summary), `review confirm`, `review reject`, `review correct` (`label|summary|conditions|detail|tags`), and `review undo --run <run-id>` (retiring open `auto`/`proposal` outputs, keeping user-confirmed/corrected notes, restoring raw items, returning `already_reverted` on repeat undo, and returning `run_reverted` if a reverted run is re-submitted); all write subcommands require the interactive terminal confirmation gate.
  - Lazily fade unconsolidated `new` raw items older than `rawRetentionDays` during `ls_raw_add` and `ls_consolidate` without touching notes, reviving `faded` items back to `new` when re-registered with matching content.
- Raise the per-turn injection budget ceiling from 2400 bytes to `65536` bytes (`MAX_CONTEXT_BYTES`) with a default budget of `16384` bytes (`DEFAULT_CONTEXT_BYTES`) across MCP, CLI, and all three host hooks (`contextBudgetBytes` clamped to `[0, 65536]`), accounting for notes first, then the tag table (up to 8192 bytes), and then the consolidation pressure line.
- Add an opt-in boolean `tagTable` key to Claude Code, Codex, and AGY hook configs (default `false` in code to preserve existing configs; `learning-scientist install --apply` writes `tagTable: true` for new installs; emits `tag_table_only` with `deliveryId: null` when only the tag table or pressure line is injected).
- Add `expand` (by `claimKey`, detail-level read with trust banners and structured `expanded: { claimKey, revisionId, status }` where `status` is `delivered`, `limited`, or `not_found`) to `ls_recall`, and add the read-only `learning-scientist recall` CLI command (fixed `16384`-byte budget, usable from agent shells without confirmation, sharing `session/recall-pipeline.ts` with MCP `ls_recall`).
- Add a lowest-priority read-only consolidation pressure hint (`Consolidation pending: <n> raw items, <b> bytes of unconfirmed notes. When the original material is still in your context, call ls_consolidate.`) and structured `pressure: { rawPending, dynamicBytes, suggested: true }` when raw items or unconfirmed note bytes reach thresholds (MCP uses workspace config thresholds; `learning-scientist recall` and hooks with `tagTable: true` use default thresholds; omitted whenever it does not fit in remaining budget).
- Add `recentCorrections` (up to 5 recent active workspace corrections after `relatedNotes`, UTF-8 byte-truncated at 400/200 bytes without splitting characters, covered by `packageId`, shrunk after `relatedNotes` and before `tagTable`, and referenced in `guidance`) to consolidation packages via read-only `listRecentCorrections`.
- Add `similarTags` hints (up to 5 close existing tags by separator-stripped equality, prefix/substring, or edit distance <= 1, computed from the same visibility-checked read view as the tag table and omitted when empty) to accepted `ls_propose` responses, and finalize `templates/mcp/rules.md`, tool descriptions, trilingual READMEs, and `TESTS.md` for `0.2.0`.

### Known issues

- `learning-scientist` does not sense the host's context window or compaction threshold; injection near a host's compaction limit can push it over, and hook injections accumulate across turns in conversation history (lower `contextBudgetBytes` if needed).
- Raw items recorded via MCP `ls_raw_add` with `kind: "user_statement"` are agent-reported claims rather than independently verified user transcripts.
- Upgrading the binary does not automatically add `tagTable: true` to previously installed hook configs; re-run `learning-scientist install ... --apply` to enable hook tag tables on existing installations.
- Read and consolidation entry points return `no_authorized_notebook` on a blank workspace and `principal_mismatch` when a notebook belongs to another principal (intentional distinction for local diagnostics).
- Opening an existing v3 notebook for the first time through a read entry point may automatically upgrade its SQLite schema from v3 to v4 (with a pre-migration backup) before comparing principals.
- If a concurrent write occurs between reading recent corrections and reading visible notes during consolidation package assembly, `ls_consolidate_submit` may occasionally return `package_stale` once; fetching a fresh package and retrying succeeds.
- If a workflow stream is parked while an already-published consolidation run is still pending finalization, automatic recovery cannot complete it; clear it with `learning-scientist review undo --run <run-id> --apply`.
- Rare concurrency edge cases during consolidation: if `review undo` interleaves with resending the exact same submission, notes published just before the undo may remain and require running `learning-scientist review undo` again; two identical `ls_consolidate_submit` requests racing simultaneously can cause one to return `package_stale` (resending replays the finished run); previously faded raw items referenced by an earlier active run remain excluded from raw-item restoration on later undos; and on a long-lived library handle, failed recovery can leave pending events in memory until a fresh handle is opened.
- Revocation does not retroactively cancel an in-flight response if the grant is revoked in the brief window between the final check and returning the result (the next call is refused); on a crash-interrupted database, hot rollback journals are rolled back before version checks; notebooks marked at the current schema version while missing required v4 columns are refused untouched with `sqlite.schema_inconsistent`; a WAL pre-v4 backup may contain full committed pages written after the read snapshot while staying a consistent committed copy; and pre-creating the upgrade lock file in the same process under multithreading can release POSIX locks when its descriptor closes.
- During pre-v4 backup in DELETE journal mode, the read snapshot and file copy execute in the same process, so a race with an external legacy connection cannot be completely excluded (WAL mode is protected by the WAL read snapshot).

- When another process holds the notebook write lock for more than about 1.6 seconds, concurrent commands, hooks, or MCP calls may return `storage_unavailable` or `busy_exhausted`; the notebook remains intact and retrying succeeds.
- These issues affect only the library API used directly from code. The command line, MCP tools and host hooks built into the release binaries open a fresh handle for every call and are not known to be affected (this is based on reading the code, not on a test of every path).
  - Overlapping library capture or variant-lifecycle writes: when the second write starts after the first has begun committing, it is rejected (for example with `non_contiguous_prefix` or `stale_snapshot`) and retrying succeeds. A capture that starts earlier, before the other write's event is recorded, is not protected this way: the library capture API checks whether a new observation contradicts existing evidence before recording its event, so two captures that start at the same time and read the same existing evidence can both be accepted even if they contradict each other. This has been the case since earlier releases.
- If a replacement write is interrupted before committing, the pending replacement can temporarily mask the prior rule until the write completes or is recovered.
- On Windows, legacy files left inside `<workspace>/.learning-scientist/` after `learning-scientist migrate` keep the read-only attribute; removing them manually may require forced deletion.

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
