# learning-scientist

Languages: English | [简体中文](README.zh-CN.md) | [繁體中文](README.zh-TW.md)

`learning-scientist` is a local-first project memory tool for coding agents. It works with **any local stdio MCP client** (MCP is a standard protocol, though so far only dsh and opencode have been tested end to end; templates for VS Code, opencode, and other MCP-compatible clients live in `templates/mcp/`), and provides hook integration for **Claude Code**, **Codex**, and **Antigravity (AGY)**.

It stores verified project rules, decisions, execution receipts, and worked-error notes locally (see [Notebook Storage Location](#notebook-storage-location)) and delivers relevant project memory through either a local stdio MCP server or thin host hooks.

## Platform Support

| Platform | CLI & MCP | Host Hooks | Standalone Binary Status |
|---|---|---|---|
| macOS | Supported | Supported (Claude Code, Codex, AGY) | `darwin-arm64` verified locally; `darwin-x64` cross-compiled |
| Linux | Supported | Supported (Claude Code, Codex, AGY) | `linux-x64` and `linux-arm64` cross-compiled; not yet verified on a real Linux machine |
| Windows | Supported (`install --host mcp`) | Not supported (`hooks_unsupported_on_windows`) | Windows 11 MCP route tested with dsh and opencode; VS Code configuration has not been tested |

## Two Ways to Use It

- **MCP mode (macOS, Linux, Windows)**: works with any local stdio MCP client (such as dsh, VS Code, or opencode). In MCP mode the model **does not call recall by itself**; add the instructions in `templates/mcp/rules.md` to your client or project rules so the model calls `ls_recall` at task start and `ls_propose` for new proposals.
- **Hook mode (macOS, Linux)**: installs thin hooks for **Claude Code**, **Codex**, or **Antigravity (AGY)** so relevant project memory is injected automatically on each turn and command execution receipts are captured.

## Privacy & Trust Boundary

- **Local only**: runs completely on your machine and uploads nothing.
- **No reading by default**: blank workspaces are never provisioned or read automatically by hooks, `doctor`, or `proposals list`.
- **AGY exception**: once you install the AGY hook for a workspace, on every turn after the first in a conversation the hook reads that conversation's transcript from the AGY data directory even if the workspace is blank or revoked; anything read while unauthorized is never saved, never injected, and never imported retroactively if you authorize later (see [Known Limitations](#known-limitations-v013)).
- **Explicit folder authorization**: each workspace requires an explicit owner grant (created on your first confirmed `learning-scientist remember`) before memory is written or injected.
- **Zero telemetry**: no background network calls or external model calls.

## Supported Hosts & Version Ranges (Hook Mode)

Hooks check the host version **you declared at install time** (`--host-version`) against the compatible ranges below. They do not detect the version of the host that is actually running. After upgrading a host, run `learning-scientist install` again with the new version; if that version is outside the supported range, `install` refuses it, and you should run `learning-scientist uninstall --apply` for that host until a matrix revision supports it. Otherwise the hooks keep running against the newer host.

| Host | Matrix Revision | Compatible Range | Verified Versions |
|---|---|---|---|
| Claude Code | `claude-code-matrix-2026-12-10-v2` | `>= 2.1.340` and `< 3.0.0` | `2.1.340` |
| Codex CLI | `codex-cli-matrix-2026-12-10-v2` | `>= 0.174.0-alpha.17` and `< 0.175.0` (`-alpha.N` suffix only) | `0.174.0-alpha.17` |
| Antigravity (AGY) | `agy-matrix-2026-12-10-v2` | `>= 1.4.10` and `< 2.0.0`, or `>= 2.39.0` and `< 3.0.0` | `1.4.10`, `2.39.0` |

Check the compiled matrix at any time:

```sh
learning-scientist --version
```

## Installation

1. Download the standalone binary for your platform (`darwin-arm64`, `darwin-x64`, `linux-x64`, `linux-arm64`, or `windows-x64`) and place it at:
   - POSIX: `~/.learning-scientist/bin/learning-scientist` (`chmod +x`)
   - Windows: `%USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`
   - Add `~/.learning-scientist/bin` to your `PATH` (for example, `export PATH="$HOME/.learning-scientist/bin:$PATH"`), or invoke it by full path; examples below assume it is on your `PATH`.
   - Run from source: Bun `>= 1.3.14` (`bun src/learning-scientist/cli/main.ts ...`) or Node.js `>= 22.18` (`node src/learning-scientist/cli/main.ts ...`); installation via npm is not supported.
   - Build from source yourself: run `bun run build`; output binaries are written to `../learning-scientist-dist/` beside the source directory.

### Option A: MCP-Only Setup (macOS, Linux, Windows)

Use `learning-scientist install --host mcp` to register a workspace in `mcp.json` and print ready-to-paste client configs (`mcpServers`, `vscode`, and `opencode`) without touching any host hook configuration:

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

2. Paste the matching entry from `clientConfigs` (`mcpServers`, `vscode`, or `opencode`) into your MCP client configuration (also add the recall prompt from `templates/mcp/rules.md`).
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
- **MCP registration**: `install` prints `mcpServerCommand` (`[bin, "mcp", "--config", mcpConfigPath]`) and writes `~/.learning-scientist/config/mcp.json`, but does not edit your host's MCP server list automatically. Register the printed command manually in your host (see `templates/mcp/` for examples). Unless your host starts the MCP server inside the project directory, append `"--workspace", "/abs/path/to/project"` to the end of the arguments. If you set `LEARNING_SCIENTIST_HOME`, configure the same value in the MCP server's environment variables.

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

Agents can submit unverified proposals (for example through MCP `ls_propose`), which are never promoted automatically. Review and decide on open proposals in your own terminal:

```sh
# Read-only list of open proposals
learning-scientist proposals list --workspace /abs/path/to/project

# Confirm a proposal (optional --summary rewrites the wording before promotion)
learning-scientist proposals confirm \
  --workspace /abs/path/to/project \
  --principal owner \
  --id <revision-id> \
  --summary "Confirmed wording." \
  --apply

# Reject a proposal with a reason
learning-scientist proposals reject \
  --workspace /abs/path/to/project \
  --principal owner \
  --id <revision-id> \
  --reason "Not applicable to this project." \
  --apply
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
  - `config/`: per-workspace hook configs and `mcp.json`
  - `logs/`: minimal JSONL hook and CLI audit logs (no prompt, command, output, or note bodies)
  - `state/`: per-conversation AGY cursor and fingerprint files
  - `workspaces/`: external SQLite notebooks and sidecars (`~/.learning-scientist/workspaces/`)

## Known Limitations (v0.1.3)

- **Transient lock-wait errors under concurrent writes**: if another process holds the notebook write lock for more than about 1.6 seconds, a concurrent call may return `storage_unavailable` or `busy_exhausted`; the notebook is intact and retrying the call succeeds.

- **Declared host version**: hooks trust the host version declared at install time (`--host-version`) and do not detect host upgrades; after upgrading, run `learning-scientist install` again, or run `learning-scientist uninstall --apply` if the new version is not in the matrix.
- **AGY transcript reads**: on every turn after the first in an AGY conversation (the first turn only records the starting cursor), the hook reads that conversation's transcript from the AGY data directory to advance its scan cursor, even when the workspace is not yet authorized or has been revoked; content read while unauthorized is never saved or injected.
- **Host config edits during install**: `install --apply` and `uninstall --apply` hold an exclusive lock file, `~/.learning-scientist/config/install.lock`, while they write, so two of these commands never write at the same time; the second one stops with `install_in_progress` and names the lock file. If no install or uninstall is running (for example, after a crash), delete that file and re-run. Before writing they also re-read the host config and fail with `host_config_changed` if it changed since planning (just re-run the command); on any failure, `install` also puts back the hook config and `mcp.json` it had already replaced (and its install record), leaving alone any file whose content has changed since. The lock does not cover other programs: a change another program makes to the host config in the short window between the final re-read and the replacement can still be overwritten. The timestamped backup preserves the version that was read.
- **Codex hook block**: `install` manages the lines between `# >>> learning-scientist` and `# <<< learning-scientist` in Codex `config.toml`; anything added inside that block is replaced on reinstall and deleted on uninstall.
- **Injected notes are plain text**: notes are delivered to the model as plain text, and proposal wording is shown as written with a proposal label. This formatting is not a security boundary against prompt injection, and injected text includes internal metadata lines visible to the model; read proposals carefully before confirming them.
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
- **Keyword-based recall**: prompt recall matches extracted tags and currently works better for English prompts than other languages.

See [TESTS.md](TESTS.md) for instructions on running the test suite and reading test IDs.

## License

Licensed under the **Apache-2.0** License. See [LICENSE](LICENSE) and [NOTICE](NOTICE).
