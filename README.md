# learning-scientist

Languages: English | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md)

`learning-scientist` is a local-first project memory tool for coding agents. It works with **any local stdio MCP client** (MCP is a standard protocol; templates for VS Code, opencode, and other MCP-compatible clients live in `templates/mcp/`, and `install --host mcp` prints ready-to-paste snippets including **Grok Build**), and provides hook integration for **Claude Code**, **Codex**, **Antigravity (AGY)**, and **OpenCode**.

It stores verified project rules, decisions, execution receipts, and worked-error notes locally (see [Notebook Storage Location](#notebook-storage-location)) and delivers relevant project memory through either a local stdio MCP server or thin host hooks.

## Platform Support

| Platform | CLI & MCP | Host Hooks | Standalone Binary Status |
|---|---|---|---|
| macOS | Supported | Supported (Claude Code, Codex, AGY, OpenCode) | `darwin-arm64` verified locally; `darwin-x64` cross-compiled |
| Linux | Supported | Supported (Claude Code, Codex, AGY, OpenCode — hooks not yet verified with real tools on Linux) | `linux-x64` and `linux-arm64` cross-compiled; not yet verified on a real Linux machine |
| Windows | Supported (`install --host mcp`) | Not supported (`hooks_unsupported_on_windows`) | Windows 11 MCP route tested with dsh and opencode; VS Code configuration has not been tested |

## Two Ways to Use It

- **MCP mode (macOS, Linux, Windows)**: works with any local stdio MCP client (such as dsh, VS Code, opencode, or **Grok Build**). In MCP mode, a pure MCP host **does not recall or capture automatically** (the model does not call recall by itself); add the instructions in `templates/mcp/rules.md` to your client or project rules so the model calls `ls_recall` at task start, `ls_propose` / `ls_raw_add` when capturing observations, and `ls_consolidate` when consolidation is suggested. For **Grok Build**, connect via MCP (hooks are not installed for Grok); add a line to your project rules such as "Before starting a task, check project memory with the memory tool first."
- **Hook mode (macOS, Linux)**: installs thin hooks for **Claude Code**, **Codex**, **Antigravity (AGY)**, or **OpenCode** so relevant project memory (and, when `tagTable: true`, the tag table and any `Consolidation pending` hint) is injected automatically on each turn and command execution receipts are captured.

### Who Does What

- **User only (your own interactive terminal)**: authorize a workspace and record confirmed rules (`learning-scientist remember --apply`), confirm or reject proposals (`learning-scientist proposals confirm|reject --apply`), review, confirm, reject, correct, or undo consolidation runs (`learning-scientist review confirm|reject|correct|undo --apply`), and revoke grants (`learning-scientist revoke --apply`).
- **Agent (via MCP tools or read-only CLI)**: recall notes and browse tags (`ls_recall`, `ls_tags`, and read-only CLI `learning-scientist recall`), check session status only when resuming earlier work (`ls_status`), inspect note trust only for unconfirmed/disputed notes or when asked to verify (`ls_inspect`), submit unverified proposals (`ls_propose`), and run raw-ledger consolidation (`ls_raw_add`, `ls_consolidate`, `ls_consolidate_submit`).

## Privacy & Trust Boundary

- **Local only**: runs completely on your machine and uploads nothing.
- **No reading by default**: blank workspaces are never provisioned or read automatically by hooks, `doctor`, or `proposals list`.
- **AGY exception**: once you install the AGY hook for a workspace, on every turn after the first in a conversation the hook reads that conversation's transcript from the AGY data directory even if the workspace is blank or revoked; anything read while unauthorized is never saved, never injected, and never imported retroactively if you authorize later (see [Known Limitations](#known-limitations-v0100)).
- **Explicit folder authorization**: each workspace requires an explicit owner grant (created on your first confirmed `learning-scientist remember`) before memory is written or injected.
- **Zero telemetry**: no background network calls, no automatic update checks, and no external model calls. `learning-scientist update` is the only command that accesses the network (the npm registry, only when you run and confirm it manually).

## Supported Hosts & Version Ranges (Hook Mode)

Hooks check the host version **you declared at install time** (`--host-version`) against the compatible ranges below. They do not detect the version of the host that is actually running. Upgrades inside a supported range need nothing: the hooks keep working as installed. If a host moves outside its range (a new major version), run `learning-scientist uninstall --apply` for that host until a matrix revision supports it; otherwise the hooks keep running against the newer host.

Write `--host-version` as `MAJOR.MINOR.PATCH`, exactly as the host's own `--version` prints it, without a name or `v` prefix (Codex pre-releases keep their suffix, for example `0.179.0-alpha.5.1`).

| Host | Matrix Revision | Compatible Range | Verified Versions |
|---|---|---|---|
| Claude Code | `claude-code-matrix-2026-12-10-v2` | `>= 2.1.340` and `< 3.0.0` | `2.1.340` |
| Codex CLI | `codex-cli-matrix-2026-12-18-v3` | `>= 0.174.0-alpha.17` and `< 1.0.0` (stable or `-alpha` builds) | `0.174.0-alpha.17`, `0.179.0-alpha.5.1` |
| Antigravity (AGY) | `agy-matrix-2026-12-10-v2` | `>= 1.4.10` and `< 2.0.0`, or `>= 2.39.0` and `< 3.0.0` | `1.4.10`, `2.39.0` |

Check the compiled matrix at any time:

```sh
learning-scientist --version
```

## Installation

### Quick Start (`setup`)

```sh
npm install -g learning-scientist
learning-scientist self-install   # install to ~/.learning-scientist/bin/learning-scientist
learning-scientist setup          # detect installed tools, probe --version, and preview changes (setup writes zero files)
learning-scientist setup --apply  # write MCP and detected host hook configurations
```

`learning-scientist setup` detects installed coding tools (`claude`, `codex`, `agy`, `opencode` on `PATH` and macOS `.app` bundles) and runs each client's `--version` during preview to read its version (with workspace and forbidden-root directories/interpreters filtered out), reuses any existing workspace principal (defaulting to `owner`, or failing cleanly on conflict), previews `install --host mcp` and every detected host, and only writes files when `--apply` is passed ("zero writes" means `setup` itself writes nothing to disk; on Windows it configures MCP only and skips hooks with `hooks_unsupported_on_windows`). It prints ready-to-paste `clientConfigs` (including `opencodeV2`) and `nextSteps` (including your first `remember --apply` command and `doctor`).

### Quick Install (npm + `self-install` + `update`)

```sh
npm install -g learning-scientist
learning-scientist self-install   # install to ~/.learning-scientist/bin/learning-scientist
learning-scientist update         # upgrade later
```

- **Node.js requirement (npm install on macOS / Linux / Windows)**: `npm install -g learning-scientist` ships a single pure JS bundle for all three systems with zero dependencies and no npm lifecycle/install scripts; it requires **Node.js `>= 22.18`** (including on Windows). If you do not have Node.js `>= 22.18` (or prefer not to install Node), download the standalone binary from **GitHub Releases** below (standalone binaries continue to be published for all platforms, including Windows `.exe`).
- `learning-scientist self-install` (run in your own interactive terminal) atomically places `~/.learning-scientist/bin/cli.mjs` and the `~/.learning-scientist/bin/learning-scientist` launcher on macOS/Linux (Windows: `%USERPROFILE%\.learning-scientist\bin\cli.mjs` and `%USERPROFILE%\.learning-scientist\bin\learning-scientist.cmd`). Standalone binaries continue to copy themselves directly to `~/.learning-scientist/bin/learning-scientist` (Windows: `%USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`).
- **Next steps after `self-install`**: follow Option A (MCP-only) or Option B (host hooks, macOS/Linux only; Windows supports MCP only) below—on macOS/Linux pass `--bin ~/.learning-scientist/bin/learning-scientist`, and on Windows `learning-scientist install --host mcp` automatically defaults to `%USERPROFILE%\.learning-scientist\bin\cli.mjs` when present (otherwise `learning-scientist.exe`)—then configure your host's MCP server registration and copy `templates/mcp/rules.md` into your client/project rules manually (same as 0.4.1).
- `learning-scientist update` asks for confirmation, runs `npm install -g learning-scientist@latest`, and atomically updates the installed launcher and `cli.mjs` (`self-install`). On macOS/Linux, existing hook, plugin, and MCP configs stay byte-for-byte unchanged, so tools do not need to be re-installed or re-trusted (including when upgrading from 0.7.x / 0.8.x).
- **OpenCode 2.x exception (upgrading from 0.9.0 without `--host-version`)**: v0.9.0 only wrote the OpenCode 1.x plugin, so hooks did not load or trigger on OpenCode 2.x. If you installed in 0.9.0 without `--host-version` and are now using OpenCode 2.x, after upgrading to v0.9.1 you **must** pass `--host-version` when reinstalling (for example `learning-scientist install --host opencode --workspace <W> --principal <P> --host-version 2.6.7 --apply`); otherwise `install` keeps the existing managed 1.x plugin (`opencode_host_version_undeclared`).
- **Upgrading on Windows from 0.8.x npm installs**: if you previously installed via npm on Windows and your MCP client configuration points to `learning-scientist.exe`, upgrading leaves that `.exe` untouched at 0.8.x and no longer updates it. Run `learning-scientist self-install`, then run `learning-scientist install --host mcp --workspace <W> --principal <P>` and update your MCP client settings with the generated output. Windows still supports MCP mode only (hooks are not supported).
- **Linux notes**: install Node (`>= 22.18`), npm, and your coding tools inside the same Linux environment, and keep projects and notebooks on Linux's native filesystem rather than shared folders or `/mnt/c` (SQLite WAL is unreliable on cross-OS mounts). Linux hooks have not yet been verified with real tools (automated tests only so far).

### Standalone Binary (GitHub Releases, No Node Required) or From Source

1. If you do not have Node.js `>= 22.18` or prefer a standalone executable, download the GitHub Releases binary for your platform (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, or `windows-x64`) and place it at:
   - POSIX: `~/.learning-scientist/bin/learning-scientist` (`chmod +x`)
   - Windows: `%USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`
   - Or run `<downloaded-binary> self-install` to place it there atomically.
   - Add `~/.learning-scientist/bin` to your `PATH` (for example, `export PATH="$HOME/.learning-scientist/bin:$PATH"`), or invoke it by full path; examples below assume it is on your `PATH`.
   - Run from source: Bun `>= 1.3.14` (`bun src/learning-scientist/cli/main.ts ...`) or Node.js `>= 22.18` (`node src/learning-scientist/cli/main.ts ...`).
   - Build from source yourself: run `bun run build`; output binaries are written to `../learning-scientist-dist/` beside the source directory.

### Option A: MCP-Only Setup (macOS, Linux, Windows)

Use `learning-scientist install --host mcp` to register a workspace in `mcp.json` and print ready-to-paste client configs (`mcpServers`, `vscode`, `opencode`, `opencodeV2`, and `grok`) without touching any host hook configuration:

1. Preview first (writes zero files), then apply with `--apply`:

```sh
# macOS / Linux
learning-scientist install --host mcp --workspace /abs/path/to/project --principal owner
learning-scientist install --host mcp --workspace /abs/path/to/project --principal owner --apply
```

```powershell
# Windows PowerShell (single-line commands, no backslash continuation)
.\learning-scientist.exe install --host mcp --workspace C:\path\to\project --principal owner --bin C:\path\to\learning-scientist.exe
.\learning-scientist.exe install --host mcp --workspace C:\path\to\project --principal owner --bin C:\path\to\learning-scientist.exe --apply
```

2. Paste the matching entry from `clientConfigs` (`mcpServers`, `vscode`, `opencode`, `opencodeV2`, or `grok.toml` for `~/.grok/config.toml`) into your MCP client configuration (also add the recall prompt from `templates/mcp/rules.md`; for **Grok Build**, add a line in your project rules such as "Before starting a task, check project memory with the memory tool first.").
3. Authorize the workspace and write your first verified rule in your own interactive terminal (`remember --apply`, then type `yes`):

```powershell
.\learning-scientist.exe remember --workspace C:\path\to\project --principal owner --key release.checklist --summary "Always run lint and unit tests before merging." --tags release,checklist,merge --apply
```

4. Restart your MCP client so it loads the new server and workspace authorization.

### Option B: Host Hook Setup (macOS, Linux)

On Windows, hook installation is refused with `hooks_unsupported_on_windows`; use `learning-scientist install --host mcp` instead.

1. Preview the installation with a dry run first (writes **zero** files):

```sh
learning-scientist install \
  --host claude-code \
  --workspace /abs/path/to/project \
  --principal owner \
  --host-version 2.1.340
```

2. After inspecting the JSON plan, apply it with `--apply` (backs up any existing host config before writing):

```sh
learning-scientist install \
  --host claude-code \
  --workspace /abs/path/to/project \
  --principal owner \
  --host-version 2.1.340 \
  --apply
```

- **Codex**: after `learning-scientist install --host codex ... --apply`, you must manually confirm hook trust inside Codex before Codex executes the hook.
- **OpenCode**: run `learning-scientist install --host opencode --workspace /abs/path/to/project --principal owner --host-version 2.6.7 --apply` (check `opencode --version` first; passing `--host-version` is recommended so the plugin matches your OpenCode major version and `learning-scientist doctor` can verify it). Plugin shape is determined in this order: (1) CLI `--host-version`, then (2) `opencodeVersion` in the existing hook config, then (3) neither declared—when neither is declared, an existing managed 1.x plugin is kept as 1.x (`opencode_host_version_undeclared`), and otherwise 2.x is generated (major `< 2` such as `1.19.5` writes 1.x; major `>= 2` writes 2.x). It writes `<workspace>/.opencode/plugins/learning-scientist.js` and the external hook config.
  - **Important for 0.9.0 users on OpenCode 2.x who installed without `--host-version`**: in v0.9.0 OpenCode hooks did not work on OpenCode 2.x because only the 1.x plugin was generated. If your 0.9.0 install omitted `--host-version`, re-running `install` without `--host-version` keeps the existing 1.x plugin; you **must** pass `--host-version` (for example `--host-version 2.6.7`) when reinstalling (`learning-scientist doctor` only reports `opencode_plugin_api_mismatch` when a declared `opencodeVersion` disagrees with the plugin shape, and reports `opencode_host_version_undeclared` when undeclared).
- **Hook `tagTable` & upgrades**: new hook installs write `tagTable: true` into the per-workspace hook config; existing hook configs are not upgraded automatically—re-run `learning-scientist install ... --apply` (or set `"tagTable": true` in the hook config) to enable hook tag tables and pressure hints.
- **MCP registration**: `install` prints `mcpServerCommand` (`[bin, "mcp", "--config", mcpConfigPath]`) and writes `~/.learning-scientist/config/mcp.json`, but does not edit your host's MCP server list automatically. Register the printed command manually in your host (see `templates/mcp/` for examples). Unless your host starts the MCP server inside the project directory, append `"--workspace", "/abs/path/to/project"` to the end of the arguments. If you set `LEARNING_SCIENTIST_HOME`, configure the same value in the MCP server's environment variables.

## Recall, Tag Table, Expand & Budgets

- **Tag table & `tags`**: a single-query `ls_recall` response, or a batch in which some item matched nothing, appends a tag table of the notebook's retrievable tags when the remaining budget permits (browse overflow with `ls_tags`). If the initial query misses, the model can pick fitting tags—including in another language—and call `ls_recall` again with `tags`.
- **Several lookups at once (`queries`)**: `ls_recall` accepts up to 8 `{query, tags?}` items and returns their notes in one result, naming any item that matched nothing. Use it before working through a list of items.
- **Detail expansion (`expand`)**: pass `expand` with a note's `claimKey` to `ls_recall` (or `--expand <claimKey>` to `learning-scientist recall`) to read that note at detail level with its trust banners intact (`expanded.status` is `delivered`, `limited`, or `not_found`; this field is only visible to clients that receive structured results — Claude Code gets text only, where a note that does not fit is listed under `More matching notes` and an unknown key under `Not found`, or counted as `+N more` when names do not fit).
- **Notes are summaries by default**: every header shows `date=`; pass several `claimKey`s as `expandKeys` (up to 8) to read them in full; `expandKeys` alone, without a query, is enough. Hooks use a 4096-byte soft budget for optional notes unless `contextBudgetBytes` is set.
- **Related notes**: confirmed merges or replacements hide the older note (still expandable); unconfirmed ones appear beside it as `variant_of=`; conflicts are marked `conflicts_with=`. A key that would break the header line is shown as `rev:<revisionId>`, which `expand` accepts.
- **Context budget (`contextBudgetBytes`)**: configurable per workspace in `mcp.json` and in hook configs, clamped to `[0, 65536]` bytes (64 KB hard ceiling) with a default of `16384` bytes (16 KB). Notes have top priority, followed by the tag table (up to 8192 bytes), followed by the `Consolidation pending` pressure hint; anything that does not fit is omitted without crowding out higher-priority blocks. Hook hosts are the exception: when unset, optional notes are held to a 4096-byte soft budget. MCP `ls_recall` has its own ceiling on top of this: the text returned by one call is at most 7168 bytes (less if you configure less), with the tag table held to 1536 bytes when notes matched. When many notes match, only some keys are listed and the rest are counted as `(+N more)`. The 16384-byte figure applies to the CLI and the configured value, not to what one MCP call returns.
- **Read-only CLI `recall`** (usable by agents on hook hosts without MCP tools, fixed 16384-byte budget, no confirmation prompt):

```sh
learning-scientist recall --workspace /abs/path/to/project --principal owner --query "release checklist"
learning-scientist recall --workspace /abs/path/to/project --principal owner --tags release,merge --expand release.checklist
```

## Getting Started: Writing Your First Memory

A brand-new workspace starts blank and unauthorized. Your first confirmed `learning-scientist remember` command authorizes the workspace and writes the first verified project rule. Use the **same `--principal`** you passed to `learning-scientist install`.

Preview first (writes zero files), then run with `--apply` in your own interactive terminal and type `yes` at the prompt:

```sh
learning-scientist remember \
  --workspace /abs/path/to/project \
  --principal owner \
  --key release.checklist \
  --summary "Always run lint and unit tests before merging." \
  --tags release,checklist,merge

learning-scientist remember \
  --workspace /abs/path/to/project \
  --principal owner \
  --key release.checklist \
  --summary "Always run lint and unit tests before merging." \
  --tags release,checklist,merge \
  --apply
```

- Interactive confirmation prompts only appear on a real TTY (`stdin` and `stderr` are both TTYs); piped input cannot confirm writes.
- Running write commands inside a coding agent's shell is rejected before prompting with `agent_environment_detected`; run them directly in your own terminal instead.

## Reviewing Agent Proposals

Agents can submit unverified proposals through MCP `ls_propose` (when a proposed tag closely matches an existing tag, the response includes `similarTags` hints so the agent can reuse established tags), or use the raw-ledger consolidation pipeline (`ls_raw_add` → `ls_consolidate` → `ls_consolidate_submit`). `ls_raw_add` stores only a content hash, optional pointer, normalized tags, and channel-derived source trust (never the raw text); `ls_consolidate` returns a deterministic snapshot package with related notes, `recentCorrections` (up to 5 recent visible user corrections so consolidation avoids repeating fixed mistakes), tag table, and pressure metrics—it does not alter notes, though preparing a package may refresh raw-item pointer checks and lazily fade expired open raw items; and `ls_consolidate_submit` runs eight deterministic checks before claiming raw items and writing results without altering existing revisions.

- **Consolidation pressure hint (`Consolidation pending`)**: when open raw items or unconfirmed note bytes reach the configured thresholds (default 20 raw items or 32768 bytes), `ls_recall`, `learning-scientist recall`, and hooks with `tagTable: true` append a lowest-priority `Consolidation pending: ...` hint (and structured `pressure` on MCP/CLI) so the agent can call `ls_consolidate` while the original context is still available.
- **Auto-tier writes (off by default)**: optional per-workspace `autoWrite: { enabled, maxPerHour, maxPerRun }` in `mcp.json` defaults to `enabled: false` (`maxPerHour: 10` in 1..1000, `maxPerRun: 5` in 1..10). When enabled, only fully eligible `new` consolidation results are written as `trust_tier=auto`; excess results over per-run or rolling 60-minute caps are demoted to proposals (`autoDemoted: "rate_limited"`). Recalled `auto` notes always carry the `[AUTO / NOT USER-CONFIRMED]` banner (and unconfirmed proposals carry `[PROPOSED / UNVERIFIED]`), never gain confirmed authority, never displace a `confirmed` note on the same key, and can never be `mandatory`.
- **Protected corrections & held updates**: correcting a field with `review correct` marks that field protected across subsequent replacement chains; consolidation updates touching protected fields are `held` as proposals with `conflicts_with` links for your review.
- **Raw-item retention**: optional `consolidation: { softThresholdBytes, rawPendingThreshold, maxPackageBytes, rawRetentionDays }` in `mcp.json` lazily fades unconsolidated `new` raw items older than `rawRetentionDays` (1..365, default 30) during `ls_raw_add` and `ls_consolidate` without touching notes; re-registering the same item revives it to `new`.

Review open proposals, auto notes, held updates, corrections, and run undos in your own interactive terminal (no review, correction, or undo MCP tools exist):

```sh
# Read-only review summary (auto notes, held pending updates, proposal count, pressure, recent runs)
learning-scientist review --workspace /abs/path/to/project
learning-scientist review --workspace /abs/path/to/project --text

# Promote an open auto note to confirmed, or reject an auto note / held proposal
learning-scientist review confirm --workspace /abs/path/to/project --principal owner --id <auto-revision-id> --apply
learning-scientist review reject --workspace /abs/path/to/project --principal owner --id <revision-id> --reason "Not applicable." --apply

# Correct a specific field (label|summary|conditions|detail|tags) and protect it against future consolidation overwrites
learning-scientist review correct \
  --workspace /abs/path/to/project \
  --principal owner \
  --id <revision-id> \
  --field summary \
  --text "Corrected rule wording." \
  --reason "Clarify scope." \
  --apply

# Undo a consolidation run (retires open auto/proposal notes, keeps user-confirmed/corrected notes, restores raw items; does not refund rate quota)
learning-scientist review undo --workspace /abs/path/to/project --principal owner --run <run-id> --apply

# Read-only list / confirm / reject for open proposals
learning-scientist proposals list --workspace /abs/path/to/project
learning-scientist proposals confirm --workspace /abs/path/to/project --principal owner --id <revision-id> --summary "Confirmed wording." --apply
learning-scientist proposals reject --workspace /abs/path/to/project --principal owner --id <revision-id> --reason "Not applicable to this project." --apply
```

## Revoking Workspace Authorization

To stop all hooks and writes for a workspace, revoke its grant (preview first, then confirm with `--apply`):

```sh
learning-scientist revoke --workspace /abs/path/to/project --principal owner
learning-scientist revoke --workspace /abs/path/to/project --principal owner --apply
```

Revocation is **irreversible in v0.1**; notebook files are kept on disk, but hooks and MCP will no longer inject or write memory for that workspace.

## Notebook Storage Location

- **Default for new workspaces**: your first `learning-scientist remember --apply` adopts external storage under `~/.learning-scientist/workspaces/<namespace>/` and leaves only a `MIGRATED.json` marker inside `<workspace>/.learning-scientist/`.
- **In-workspace option**: pass `--in-workspace` to `learning-scientist remember` on a blank workspace to keep the notebook at `<workspace>/.learning-scientist`.
- **Recommended `.gitignore`**: in both modes, add `.learning-scientist/` to your repository's `.gitignore` so neither `MIGRATED.json` nor an in-workspace notebook is committed by accident.
- **Migrating legacy workspace notebooks**: if a workspace already has a notebook inside `<workspace>/.learning-scientist`, move it to `~/.learning-scientist/workspaces/` with:

```sh
learning-scientist migrate --workspace /abs/path/to/project
```

## Local Read-Only Page (`ui`)

Inspect your projects, recall records, active notes, pending proposals/conflicts, and integration health in a local browser page without invoking any AI model:

```sh
learning-scientist ui
learning-scientist ui --port 4310 --no-open
```

- Listens on `127.0.0.1` only with a per-session random token (`http://127.0.0.1:<port>/?t=<token>`), validates the `Host` header, blocks external resources via `Content-Security-Policy`, and runs in the foreground until `Ctrl+C`.
- **Strictly read-only**: opening the page and calling any `GET` endpoint never modifies notebooks, hook configs, or MCP configs, never writes delivery receipts, never upgrades older schemas (shown as `unavailable`), and hides all note content for revoked projects. The only writable file is `~/.learning-scientist/ui-settings.json` via `PUT /api/settings` (blocked with `403` inside coding-agent environments; rejected with `400` without modifying the file if the serialized file would exceed 64 KiB).
- **Windows limitation**: shell quoting in the UI targets POSIX shells only. On Windows (`win32`), the UI does not generate copyable command strings or Copy buttons; instead, `/api/session` reports `copyableCommands: false`, `pending` / `command` return unescaped argument lists (`args`) with `commands`/`command: null`, `health.hosts[].fix` is `null`, and the page lists the arguments item by item for manual entry in your terminal.
- **Views**: project picker (current directory first, with pending count badges), **Recalls** (up to 200 recent deliveries with exact delivered revision summaries and omitted counts), **Notes** (server-side keyword search across keys/summaries/details/conditions/tags, tag filter, summary → detail, version history, links, corrections with before/after text, sources, plus read-only terminal command builders for `remember` and `review correct`), **Pending** (proposals with custom reject reason input and copyable terminal commands, conflicts with count and jump to related notes), **Health** (memory server config row for `mcp.json`, installed hosts shown up front with copyable `doctor` fix commands when issues are detected and uninstalled hosts collapsed under **Other supported integrations**, `opencode` MCP checked from `opencode.json` while Claude Code/Codex/AGY MCP is marked unchecked with terminal commands such as `claude mcp list`, localized read-only `doctor` details, read-only self-check, a read-only `revoke` command builder with risk warning, and **Export issue report** without note bodies), and independent **Settings** (language, theme, start page, reopen last project, and recall settings). Generated `learning-scientist` commands use the full path of the running executable (independent of `PATH`). Navigation state is stored in `location.hash` with a top-bar **Refresh** button so browser back/forward, refresh, and multiple tabs stay independent, while unsubmitted form drafts stay isolated per project/revision and survive language switches and refreshes.
- **Recall settings (`ui-settings.json`)**: optionally tighten the recall byte cap (`recallBudgetBytes`: integer `2000`–`16000` or `null`, applied as `min(existingBudget, setting)`—can only tighten existing client/config limits, never raise them) and turn off tag tables across all recall paths (`tagTable: false`; `true` or unset keeps each path's original behavior), either globally or per project (`projects.<id>` overrides global; setting a project field to `null` reverts to global). CLI `recall`, MCP `ls_recall`, and all three host hooks read `~/.learning-scientist/ui-settings.json` on every recall without restarting or editing host configs; if the file is missing, corrupted, or invalid, recall output stays unchanged.
- **Optional display translations (`display-translations.json` & `noteLanguages`)**: notes are stored verbatim for recall (recall never reads translations). To generate web-display translations automatically when agents propose notes, enable `"zh-CN"` and/or `"zh-TW"` under **Note translation languages** in Settings (stored globally in `ui-settings.json` as `noteLanguages`, default `[]`; newly started MCP processes expose an optional `translations` parameter on `ls_propose` and instruct the model to write `summary` in English alongside those translations; when `noteLanguages` is empty, `ls_propose` adds zero extra tokens). You can also pass `--summary-zh-CN <S>` / `--summary-zh-TW <S>` directly to `learning-scientist remember` or `learning-scientist proposals confirm` without enabling the setting first. Confirming a proposal without `--summary` carries its translation to the confirmed revision; rewriting with `--summary` drops old translations unless new ones are supplied, and undo/correction revisions never inherit old translations. Translations are stored atomically (without following symlinks, up to 4 MiB) at `<notebook-dir>/display-translations.json` (next to `notebook.sqlite`):

```json
{
  "schema": 1,
  "translations": {
    "zh-CN": {
      "<revisionId>": {
        "summary": "Translated summary",
        "detail": "Translated detail"
      }
    }
  }
}
```

Translations match strictly by `<revisionId>` (outdated, missing, or malformed entries are ignored cleanly). Original note text is never changed, the UI labels translated notes with a toggle to view the original text, and recall never reads this file.

## Audit History, Diagnostics, Disk Governance & Uninstall

- **CLI write audit log (`history`)**: every confirmation-stage write attempt (including `agent_environment_detected`, non-TTY refusals, declines, applied writes, and failures) appends one minimal JSONL entry under `~/.learning-scientist/logs/cli-<namespace>.jsonl` without recording summary, conditions, tags, or reason text. Inspect it read-only:

```sh
learning-scientist history --workspace /abs/path/to/project --limit 50
```

If you see an unexpected write in `history`, revoke the workspace grant and recreate the notebook after investigating.

- **Self-check (read-only)**:

```sh
learning-scientist doctor
learning-scientist doctor --host claude-code --workspace /abs/path/to/project
```

- **Log rotation and AGY state cleanup** (dry-run by default; add `--apply` to execute):

```sh
learning-scientist trim
learning-scientist trim --audit-max-bytes 5242880 --agy-state-max-age-days 30 --apply
```

- **Uninstall** (dry-run by default; add `--apply` to remove only `learning-scientist` hook entries and hook config after backing up host config; preserves `mcp.json`, logs, state, and notebook data):

```sh
learning-scientist uninstall --host claude-code --workspace /abs/path/to/project
learning-scientist uninstall --host claude-code --workspace /abs/path/to/project --apply
```

- **Data locations** (under `~/.learning-scientist`, or `$LEARNING_SCIENTIST_HOME` when set):
  - `bin/`: stable `learning-scientist` (Windows: `learning-scientist.cmd`) launcher + `cli.mjs` (npm JS install) or standalone binary placed by `self-install`
  - `config/`: per-workspace hook configs and `mcp.json`
  - `logs/`: minimal JSONL hook and CLI audit logs (no prompt, command, output, or note bodies)
  - `state/`: per-conversation AGY cursor and fingerprint files
  - `workspaces/`: external SQLite notebooks and sidecars (`~/.learning-scientist/workspaces/`)
  - `ui-settings.json`: optional UI preferences and recall settings (`language`, `theme`, `homePage`, `openLastProject`, `lastProject`, `noteLanguages`, `recallBudgetBytes`, `tagTable`, `projects`)

## Known Limitations (v0.10.0)

- **OpenCode 2.x session resume after reload or restart**: after a plugin reload or OpenCode restart, resuming an older OpenCode 2.x session does not automatically re-inject notes that were delivered before the reload or restart.

- **Linux hooks not yet verified with real tools**: Linux hook integration is covered by automated tests, not yet verified against real Claude Code, Codex, or AGY installations on Linux.
- **`update` requires the npm package to be published**: `learning-scientist update` depends on `learning-scientist` being published on npm.

- **Transient lock-wait errors under concurrent writes**: if another process holds the notebook write lock for more than about 1.6 seconds, a concurrent call may return `storage_unavailable` or `busy_exhausted`; the notebook is intact and retrying the call succeeds.

- **Declared host version**: hooks trust the host version declared at install time (`--host-version`) and do not detect host upgrades; upgrades inside a supported range need nothing; after a new major host version, run `learning-scientist uninstall --apply` if it is not in the matrix.
- **AGY transcript reads**: on every turn after the first in an AGY conversation (the first turn only records the starting cursor), the hook reads that conversation's transcript from the AGY data directory to advance its scan cursor, even when the workspace is not yet authorized or has been revoked; content read while unauthorized is never saved or injected.
- **Host config edits during install**: `install --apply` and `uninstall --apply` hold an exclusive lock file, `~/.learning-scientist/config/install.lock`, while they write, so two of these commands never write at the same time; the second one stops with `install_in_progress` and names the lock file. If no install or uninstall is running (for example, after a crash), delete that file and re-run. Before writing they also re-read the host config and fail with `host_config_changed` if it changed since planning (just re-run the command); on any failure, `install` also puts back the hook config and `mcp.json` it had already replaced (and its install record), leaving alone any file whose content has changed since. The lock does not cover other programs: a change another program makes to the host config in the short window between the final re-read and the replacement can still be overwritten. The timestamped backup preserves the version that was read.
- **Codex hook block**: `install` manages the lines between `# >>> learning-scientist` and `# <<< learning-scientist` in Codex `config.toml` and rewrites them on reinstall; keep your own hooks outside that block.
- **Injected notes are plain text**: notes are delivered to the model as plain text, and proposal wording is shown as written with a proposal label. This formatting is not a security boundary against prompt injection, and each note carries a header line (status, date, revision id, claim key) visible to the model; read proposals carefully before confirming them.
- **Pre-release notebooks**: notebooks written by pre-release versions use an older schema; v0.1 leaves them untouched: the CLI, hooks and MCP tools all refuse them (the CLI reports `notebook_schema_outdated`, `doctor` shows `schema_outdated`, hooks inject nothing), and no automatic conversion is provided. Pre-release installs made with a custom `--bin` have no install record, so after reinstalling with a different `--bin` (or uninstalling), their old hook entry stays in the host config; check the host config and remove that entry by hand.
- **Notebook missing its WAL index**: if a notebook's `notebook.sqlite-wal` file holds unsaved changes but `notebook.sqlite-shm` is missing (for example, after copying only some of the files), every entry point refuses it without creating or modifying the notebook or its side files: CLI commands stop with `notebook_wal_index_missing` (`wal_index_missing` in `doctor`), and hooks and MCP tools report `notebook_wal_index_missing` and inject nothing (hooks still record the refusal reason in their audit log). An empty or absent `-wal` file is read normally without creating any files. To recover, copy back the complete set of notebook files (`notebook.sqlite`, `-wal` and `-shm`) if you still have it; otherwise, with no host session running, run `sqlite3 notebook.sqlite "PRAGMA wal_checkpoint(TRUNCATE);"` once in the notebook directory, then run `learning-scientist doctor`.
- **Revocation cannot be undone in v0.1**: there is no reauthorization command yet. To start over after a revoke, delete the workspace's notebook directory (`~/.learning-scientist/workspaces/<namespace>/` or `<workspace>/.learning-scientist`) and run `learning-scientist remember --apply` again.
- **Terminal confirmation is a safeguard, not a sandbox**: agent marker detection can be bypassed if a model strips environment variables or drives a pseudo-terminal, and in unsandboxed hosts a model can also edit `~/.learning-scientist` directly (including audit files). Do not enable auto-approval for agent commands that invoke `learning-scientist`, prefer host configurations with filesystem sandboxing, and review `learning-scientist history` periodically.
- **Moving or renaming a workspace directory**: workspace namespaces are derived from the canonical workspace path. While `mcp.json` still points to the old path, MCP reports `config_invalid`; after updating the entry to the new path, a workspace using external storage reports `migrated_store_missing` because its namespace changed. Moving the folder back to its original path recovers both; if you already changed the path in `mcp.json`, change it back too (v0.1 does not include a workspace relocation command).
- **Missing workspace directory in `mcp.json`**: if any workspace registered in `mcp.json` no longer exists on disk, the MCP server treats the whole config as `config_invalid` for every workspace; to recover, remove that entry from `mcp.json`.
- **Missing external notebook directory**: if a workspace is configured for external storage (`MIGRATED.json` is present) but its external notebook directory under `~/.learning-scientist/workspaces/` is missing, MCP reports `migrated_store_missing` and the CLI reports `storage_unavailable`; restore the missing directory to recover.
- **Windows hooks are not supported**: `install --host claude-code|codex|agy` returns `hooks_unsupported_on_windows` on Windows; use `learning-scientist install --host mcp` on Windows instead (`uninstall`, `doctor`, and `hook` remain available to inspect or clean up existing entries). On Windows 11, the MCP route has been tested with dsh and opencode; the VS Code configuration has not been tested on Windows yet.
- **AGY hook placement**: AGY hooks are written to `<workspace>/.agents/hooks.json`, which resides inside the workspace and could be modified by a model with file-write access.
- **Unsandboxed hosts**: in hosts without filesystem sandboxing around `~/.learning-scientist`, a model with shell or file tools could modify notebook files directly.
- **Keyword-based recall**: recall is based on normalized keyword tag matching (case-, outer-whitespace-, and Unicode NFC/NFD-insensitive) without semantic understanding; identifier-shaped tokens such as `API_PORT` are split into component words before matching. In MCP mode and in hooks with `tagTable: true`, responses append a tag table of the notebook's retrievable tags (MCP omits it when every item of a `queries` batch matched; browse with `ls_tags` when truncated), so the agent can pick fitting tags—including in another language—and call `ls_recall` (or `learning-scientist recall`) with `tags` or `expand`. With `tagTable` off, hook mode injects nothing when no tag matches; for Chinese queries with `tagTable` off, add Chinese tags to your notes.
- **Host context window & compaction**: `learning-scientist` does not sense the host's context window size or compaction state. If a host is right near its compaction threshold, memory injection can push it over, and hook injections accumulate across turns in conversation history; lower `contextBudgetBytes` in your hook or MCP config if your host runs close to its limit.
- **Unverified MCP `user_statement` claims**: raw items recorded through MCP `ls_raw_add` with `kind: "user_statement"` are agent-reported claims rather than independently verified user transcripts.
- **Existing hook configs & `tagTable`**: upgrading the binary does not modify previously installed hook configs; re-run `learning-scientist install ... --apply` to write `tagTable: true` into an existing hook config.
- **Distinguishable unauthorized status codes**: read and consolidation entry points return `no_authorized_notebook` for a blank workspace and `principal_mismatch` when a notebook belongs to a different principal; this distinction is kept intentionally for local diagnostics.
- **Schema v3-to-v4 upgrade on first read**: opening an existing v3 notebook for the first time through a read entry point may automatically upgrade its SQLite schema from v3 to v4 (after creating a pre-migration backup) before comparing principals.
- **Restoring from a `pre-v4` upgrade backup**: concurrent first-time v3-to-v4 upgrades serialize via an OS-held `BEGIN EXCLUSIVE` lock on `notebook.sqlite.upgrade-lock.sqlite` (retained on disk after release, with a 30-second wait timeout, ignoring any legacy `notebook.sqlite.upgrade.lock` file) and back up `notebook.sqlite` plus `-wal` (when present, omitting the `-shm` index) as `notebook.sqlite.pre-v4-<ms>` while holding a read-only SQLite snapshot. In WAL mode the read snapshot prevents checkpoints from truncating `-wal` during the copy; in DELETE journal mode the snapshot and file copy occur in the same process, so a race with an external legacy connection cannot be ruled out completely. Because `learning-scientist` refuses a notebook that has a non-empty `-wal` log without a `-shm` index, to restore from a backup copy `notebook.sqlite.pre-v4-<ms>` (and its `-wal` if present) into a temporary directory as `notebook.sqlite` (and `notebook.sqlite-wal`), open it with native SQLite and run `PRAGMA wal_checkpoint(TRUNCATE);` while no session is running, then copy the checkpointed `notebook.sqlite` back to the notebook directory.
- **Consolidation edge cases**: if a concurrent write lands between reading recent corrections and reading visible notes while assembling a consolidation package, `ls_consolidate_submit` may occasionally return `package_stale` once—fetch a fresh package with `ls_consolidate` and retry. If a workflow stream is parked while a consolidation run is still awaiting finalization, automatic recovery cannot complete that run; clear it with `learning-scientist review undo --run <run-id> --apply`.
- **Rare concurrency edge cases during consolidation**: if `review undo` runs at the exact moment the same submission is resent, notes published just before the undo can remain and require running `learning-scientist review undo` once more; two identical `ls_consolidate_submit` calls racing at the same instant can leave one returning `package_stale` (resending replays the finished run); previously faded raw items already referenced by an earlier active run remain excluded from raw-item restoration on later undos; and on a long-lived library handle, events left in memory after a failed recovery can cause a subsequent submission to overflow until a fresh handle is opened (CLI, MCP, and host hooks open a fresh handle per call).
- **Revocation does not retroactively cancel in-flight responses**: if a grant is revoked in the brief window between the final authorization check and returning the response, that single in-flight response can still carry content permitted at check time (the next call is refused). In addition, on a crash-interrupted database, hot rollback journals are rolled back before version checks (matching standard SQLite clients); a notebook marked at the current schema version while missing required v4 columns is refused untouched with `sqlite.schema_inconsistent`; a WAL pre-v4 backup may include full committed pages written after the read snapshot while remaining a consistent committed copy; and pre-creating the upgrade lock file in the same process under multithreading can release POSIX locks when its descriptor closes.

See [TESTS.md](TESTS.md) for instructions on running the test suite and reading test IDs.

## License

Licensed under the **Apache-2.0** License. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
