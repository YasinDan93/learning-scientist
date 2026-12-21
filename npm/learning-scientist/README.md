# learning-scientist

Local-first project memory for coding agents (Claude Code, Codex, Antigravity / AGY, OpenCode, and stdio MCP clients).

## Quick Start

```sh
npm install -g learning-scientist
learning-scientist self-install
learning-scientist update
```

1. `npm install -g learning-scientist` installs the pure JS CLI bundle on macOS/Linux (requires **Node.js `>= 22.18`**; zero dependencies and no npm lifecycle scripts) and installs `learning-scientist-windows-x64` via `optionalDependencies` on Windows. If you do not have Node.js `>= 22.18`, download the standalone binary from GitHub Releases instead.
2. `learning-scientist self-install` (in your own interactive terminal) atomically places `~/.learning-scientist/bin/cli.mjs` and the launcher at `~/.learning-scientist/bin/learning-scientist` on macOS/Linux (Windows: `%USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`).
3. Follow the `learning-scientist install` instructions in the project README, passing `--bin ~/.learning-scientist/bin/learning-scientist` (Windows: `--bin %USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`), and manually register the MCP server and copy `templates/mcp/rules.md` into your client or project rules (same as 0.4.1).
4. `learning-scientist update` upgrades the global npm package and atomically updates `~/.learning-scientist/bin/learning-scientist` (Windows requires `learning-scientist-windows-x64` on npm); existing hook, plugin, and MCP configurations stay byte-for-byte unchanged.

## Notes

- **Local only**: no telemetry, no background network calls, and no external model calls. `learning-scientist update` is the only command that accesses the network (the npm registry when you run and confirm it).
- **Platform support**: macOS and Linux (pure JS on Node.js `>= 22.18`, or standalone binaries from GitHub Releases; Linux hooks have not yet been verified with real tools), and Windows (`windows-x64`, MCP mode only; hooks are not supported on Windows).
- **No install scripts**: this package and `learning-scientist-windows-x64` contain no npm lifecycle scripts (`postinstall`, etc.).

Licensed under the Apache-2.0 License.
