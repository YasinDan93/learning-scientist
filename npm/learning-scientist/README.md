# learning-scientist

Local-first project memory for coding agents (Claude Code, Codex, Antigravity / AGY, and stdio MCP clients such as opencode).

## Quick Start

```sh
npm install -g learning-scientist
learning-scientist self-install
learning-scientist update
```

1. `npm install -g learning-scientist` installs the Node launcher and your platform binary via `optionalDependencies` (no npm lifecycle scripts).
2. `learning-scientist self-install` (in your own interactive terminal) atomically places the executable at `~/.learning-scientist/bin/learning-scientist` (Windows: `%USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`).
3. Follow the `learning-scientist install` instructions in the project README, passing `--bin ~/.learning-scientist/bin/learning-scientist` (Windows: `--bin %USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`), and manually register the MCP server and copy `templates/mcp/rules.md` into your client or project rules (same as 0.4.1).
4. `learning-scientist update` upgrades the global npm package (requires both the main package and platform packages on npm) and replaces only `~/.learning-scientist/bin/learning-scientist`; existing hook and host configurations stay byte-for-byte unchanged.

## Notes

- **Local only**: no telemetry, no background network calls, and no external model calls. `learning-scientist update` is the only command that accesses the network (the npm registry when you run and confirm it).
- **Platform support**: macOS (`darwin-arm64`, `darwin-x64`), Linux (`linux-arm64`, `linux-x64`; Linux hooks have not yet been verified with real tools), and Windows (`windows-x64`, MCP mode only; hooks are not supported on Windows).
- **No install scripts**: this package and its platform binary packages contain no npm lifecycle scripts (`postinstall`, etc.).

Licensed under the Apache-2.0 License.
