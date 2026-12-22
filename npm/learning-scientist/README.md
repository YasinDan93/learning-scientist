# learning-scientist

Local-first project memory for coding agents (Claude Code, Codex, Antigravity / AGY, OpenCode, and stdio MCP clients).

## Quick Start

```sh
npm install -g learning-scientist
learning-scientist self-install
learning-scientist update
```

1. `npm install -g learning-scientist` installs the single pure JS CLI bundle on macOS, Linux, and Windows (requires **Node.js `>= 22.18`**; zero dependencies and no npm lifecycle scripts). If you do not have Node.js `>= 22.18`, download the standalone binary from GitHub Releases instead.
2. `learning-scientist self-install` (in your own interactive terminal) atomically places `~/.learning-scientist/bin/cli.mjs` and the launcher at `~/.learning-scientist/bin/learning-scientist` on macOS/Linux (Windows: `%USERPROFILE%\.learning-scientist\bin\cli.mjs` and `%USERPROFILE%\.learning-scientist\bin\learning-scientist.cmd`).
3. Follow the `learning-scientist install` instructions in the project README (on Windows, `learning-scientist install --host mcp` automatically uses `cli.mjs` when present), and manually register the MCP server and copy `templates/mcp/rules.md` into your client or project rules (same as 0.4.1).
4. `learning-scientist update` upgrades the global npm package and atomically updates the installed launcher and `cli.mjs`. On macOS/Linux, existing hook, plugin, and MCP configurations stay byte-for-byte unchanged. On Windows, if you previously installed via npm and your MCP client config points to `learning-scientist.exe`, that `.exe` stays at 0.8.x after upgrading; run `learning-scientist self-install` and update your MCP client config from the output of `learning-scientist install --host mcp`.

## Notes

- **Local only**: no telemetry, no background network calls, and no external model calls. `learning-scientist update` is the only command that accesses the network (the npm registry when you run and confirm it).
- **Platform support**: macOS, Linux, and Windows (pure JS on Node.js `>= 22.18`, or standalone binaries from GitHub Releases; Linux hooks have not yet been verified with real tools; Windows supports MCP mode only—hooks are not supported on Windows).
- **No install scripts**: this package contains no npm lifecycle scripts (`postinstall`, etc.).

Licensed under the Apache-2.0 License.
