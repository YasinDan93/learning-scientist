# learning-scientist

语言：[English](README.md) | 简体中文 | [繁體中文](README.zh-TW.md)

`learning-scientist` 是面向编程代理的本地优先项目记忆工具，支持**任意本地 stdio MCP 客户端**（MCP 是标准协议，但目前只有 dsh 和 opencode 做过完整实测；VS Code、opencode 等配置模板见 `templates/mcp/`），并为 **Claude Code**、**Codex** 与 **Antigravity（AGY）** 提供钩子适配。

它将已核实的项目规则、决策记录、执行回执与错题笔记保存在本机目录中（默认外置位置与工作区内选项详见下方“笔记本存放位置”一节），通过本地 stdio MCP 服务或薄宿主钩子按需提供项目记忆。

## 平台支持

| 平台 | CLI 与 MCP | 宿主钩子 | 单文件二进制状态 |
|---|---|---|---|
| macOS | 支持 | 支持（Claude Code、Codex、AGY） | `darwin-arm64` 已本机验证；`darwin-x64` 为交叉编译 |
| Linux | 支持 | 支持（Claude Code、Codex、AGY） | `linux-x64`、`linux-arm64` 二进制未经真机验证 |
| Windows | 支持（`install --host mcp`） | 暂不支持 Windows 钩子（`hooks_unsupported_on_windows`） | Windows 11 上的 MCP 路线已用 dsh 和 opencode 实测；VS Code 配置尚未实测 |

## 两种用法

- **MCP 模式（macOS、Linux、Windows）**：适用于任意本地 stdio MCP 客户端（如 dsh、VS Code、opencode）。MCP 模式下模型**不会自动召回**记忆，请参考 `templates/mcp/rules.md` 在客户端或项目规则中指示模型在任务开始时调用 `ls_recall`、需要沉淀提议时调用 `ls_propose`。
- **钩子模式（macOS、Linux）**：为 **Claude Code**、**Codex** 或 **Antigravity（AGY）** 安装薄钩子，在对话轮次中自动按需注入项目记忆并记录命令执行回执。

## 隐私与信任边界

- **仅在本机运行**：所有存储、检索、校验与注入都在本机完成，不上传任何内容。
- **默认不读取**：未授权的空白工作区不会被钩子、`doctor` 或 `proposals list` 自动读取或开通。
- **AGY 例外**：为某个工作区安装 AGY 钩子后，即使该工作区是空白的或已撤销授权，钩子在同一会话的第二轮起每轮都会从 AGY 数据目录读取当前会话的记录；未授权期间读到的内容不保存、不注入，以后授权了也不会补收（详见[已知限制](#已知限制v013)）。
- **需由用户主动授权文件夹**：必须由用户通过确认后的首条 `learning-scientist remember` 显式授权工作区，才会写入或注入记忆。
- **零遥测**：不发起后台网络请求，也不触发外部模型调用。

## 支持的宿主与兼容版本区间（钩子模式）

钩子将你**在安装时声明的宿主版本**（`--host-version`）与下表兼容区间进行核对，**不检测**实际正在运行的宿主版本。升级宿主后，请使用新版本号重新运行 `learning-scientist install`；如果新版本不在兼容区间内，`install` 会拒绝安装，此时请对该宿主执行 `learning-scientist uninstall --apply`，直到新版矩阵提供支持。否则钩子将继续在新版本宿主下运行。

| 宿主 | 矩阵修订号 | 兼容区间 | 已实测版本 |
|---|---|---|---|
| Claude Code | `claude-code-matrix-2026-12-10-v2` | `>= 2.1.340` 且 `< 3.0.0` | `2.1.340` |
| Codex CLI | `codex-cli-matrix-2026-12-10-v2` | `>= 0.174.0-alpha.17` 且 `< 0.175.0`（后缀仅接受 `-alpha.N`） | `0.174.0-alpha.17` |
| Antigravity（AGY） | `agy-matrix-2026-12-10-v2` | `>= 1.4.10` 且 `< 2.0.0`，或 `>= 2.39.0` 且 `< 3.0.0` | `1.4.10`、`2.39.0` |

可随时查看当前内置版本矩阵：

```sh
learning-scientist --version
```

## 安装

1. 下载对应平台的单文件二进制（`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64` 或 `windows-x64`），放到：
   - macOS / Linux：`~/.learning-scientist/bin/learning-scientist`（赋予可执行权限 `chmod +x`）
   - Windows：`%USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`
   - 将 `~/.learning-scientist/bin` 加入 `PATH`（例如 `export PATH="$HOME/.learning-scientist/bin:$PATH"`），或使用完整路径调用；下文示例假定它已在 `PATH` 中。
   - 从源码运行：Bun `>= 1.3.14`（`bun src/learning-scientist/cli/main.ts ...`）或 Node.js `>= 22.18`（`node src/learning-scientist/cli/main.ts ...`）；不支持通过 npm 安装。
   - 自行构建：运行 `bun run build`，产物将写到源码目录旁边的 `../learning-scientist-dist/`。

### 方式一：仅 MCP 模式安装（macOS、Linux、Windows）

使用 `learning-scientist install --host mcp` 仅登记 `mcp.json` 并输出可直接粘贴的客户端配置（`mcpServers`、`vscode`、`opencode`），不读写任何宿主钩子配置：

1. 先空跑预览（零写入），确认后加 `--apply` 写入：

```sh
# macOS / Linux
learning-scientist install --host mcp --workspace /abs/path/to/project --principal owner
learning-scientist install --host mcp --workspace /abs/path/to/project --principal owner --apply
```

```powershell
# Windows PowerShell（单行命令，不使用 \ 续行）
.\learning-scientist.exe install --host mcp --workspace C:\path\to\project --principal owner --bin C:\path\to\learning-scientist.exe
.\learning-scientist.exe install --host mcp --workspace C:\path\to\project --principal owner --bin C:\path\to\learning-scientist.exe --apply
```

2. 将输出的 `clientConfigs` 中对应片段（`mcpServers`、`vscode` 或 `opencode`）粘贴到客户端配置中，并按 `templates/mcp/rules.md` 配置召回提示。
3. 在你自己的交互式终端中运行 `remember --apply` 并输入 `yes` 确认，完成工作区授权与首条规则写入：

```powershell
.\learning-scientist.exe remember --workspace C:\path\to\project --principal owner --key release.checklist --summary "合并前必须运行 lint 和单元测试。" --tags "release,checklist,merge,合并,检查" --apply
```

4. 重启 MCP 客户端以加载新配置与工作区授权。

### 方式二：宿主钩子模式安装（macOS、Linux）

在 Windows 上安装宿主钩子会以 `hooks_unsupported_on_windows` 被拒绝，请改用上方的 `learning-scientist install --host mcp`。

1. 先空跑 `learning-scientist install` 预览将要写入的内容（默认不写入任何文件）：

```sh
learning-scientist install \
  --host claude-code \
  --workspace /abs/path/to/project \
  --principal owner \
  --host-version 2.1.340
```

2. 确认输出无误后，加 `--apply` 实际写入（修改已有宿主配置前会自动备份）：

```sh
learning-scientist install \
  --host claude-code \
  --workspace /abs/path/to/project \
  --principal owner \
  --host-version 2.1.340 \
  --apply
```

- **Codex**：执行 `learning-scientist install --host codex ... --apply` 后，仍需在 Codex 内手动确认钩子信任，钩子才会生效。
- **MCP 登记**：`install` 会写入 `~/.learning-scientist/config/mcp.json` 并打印 `mcpServerCommand`，但不会自动修改宿主的 MCP 列表；请按打印出的命令手动登记（参考 `templates/mcp/` 模板）。除非宿主会在项目目录中启动 MCP 服务，否则请在参数末尾追加 `"--workspace", "/abs/path/to/project"`。如果你设置了 `LEARNING_SCIENTIST_HOME`，请在 MCP 服务的环境变量中设置相同的值。

## 上手：写入第一条记忆

全新工作区初始为空白且未授权。第一条经确认的 `learning-scientist remember` 会同时为该工作区开通授权并写入首条已确认规则。请确保 `--principal` 与 `learning-scientist install` 保持一致。

先空跑预览，再在自己的交互式终端中加 `--apply` 运行并输入 `yes` 确认：

```sh
learning-scientist remember \
  --workspace /abs/path/to/project \
  --principal owner \
  --key release.checklist \
  --summary "合并前必须运行 lint 和单元测试。" \
  --tags release,checklist,merge,合并,检查

learning-scientist remember \
  --workspace /abs/path/to/project \
  --principal owner \
  --key release.checklist \
  --summary "合并前必须运行 lint 和单元测试。" \
  --tags release,checklist,merge,合并,检查 \
  --apply
```

召回靠关键词匹配标签：用什么语言提问，就要加什么语言的标签。上例加了 `合并`、`检查`，问“合并前必须运行哪些检查？”能召回；换一种完全不含这些词的说法（如“提交代码之前要做什么”）仍可能召回不到。

- 确认提示只在真实交互式终端（`stdin` 与 `stderr` 均为 TTY）出现；管道输入不能完成确认。
- 在编程代理的 shell 中尝试写入会在提示前以 `agent_environment_detected` 被拒绝，请在用户自己的终端里运行。

## 审阅代理提出的提议

代理提交的提议（例如经 MCP `ls_propose` 写入）始终保持未核实状态，不会被自动提升。在用户终端中查看并处理开放提议：

```sh
# 只读列出当前开放提议
learning-scientist proposals list --workspace /abs/path/to/project

# 确认提议（可用 --summary 改写最终生效的措辞）
learning-scientist proposals confirm \
  --workspace /abs/path/to/project \
  --principal owner \
  --id <revision-id> \
  --summary "确认后的规则表述。" \
  --apply

# 驳回提议并记录原因
learning-scientist proposals reject \
  --workspace /abs/path/to/project \
  --principal owner \
  --id <revision-id> \
  --reason "不适用于本项目。" \
  --apply
```

## 撤销工作区授权

如需停止某工作区的钩子注入与后续写入，可撤销其授权（先预览，再加 `--apply` 确认）：

```sh
learning-scientist revoke --workspace /abs/path/to/project --principal owner
learning-scientist revoke --workspace /abs/path/to/project --principal owner --apply
```

在 v0.1 中撤销是**不可恢复**的；笔记本文件仍保留在磁盘上，但钩子与 MCP 不再对该工作区注入或写入记忆。

## 笔记本存放位置

- **全新工作区默认外置**：首次执行 `learning-scientist remember --apply` 时会自动启用外置存储，将笔记本存放在 `~/.learning-scientist/workspaces/<命名空间>/`，工作区内的 `<workspace>/.learning-scientist/` 只留一个 `MIGRATED.json` 标记文件。
- **保留在工作区内**：对空白工作区执行 `learning-scientist remember` 时加 `--in-workspace`，笔记本会存放在 `<workspace>/.learning-scientist`。
- **建议加入 `.gitignore`**：无论采用哪种模式，都建议把 `.learning-scientist/` 加入仓库的 `.gitignore`，避免误提交 `MIGRATED.json` 或工作区内笔记本。
- **迁移旧的工作区内笔记本**：如果笔记本已位于 `<workspace>/.learning-scientist`，可用以下命令迁移到 `~/.learning-scientist/workspaces/`：

```sh
learning-scientist migrate --workspace /abs/path/to/project
```

## 审计记录、自检、清理与卸载

- **CLI 写入审计记录（`history`）**：每次走到确认阶段的写入尝试（包括命中代理环境 `agent_environment_detected`、无终端、拒绝确认、成功写入与失败）都会在 `~/.learning-scientist/logs/cli-<命名空间>.jsonl` 追加一行最小记录，不含摘要、条件、标签或驳回原因正文。只读查看：

```sh
learning-scientist history --workspace /abs/path/to/project --limit 50
```

如在 `history` 中发现并非本人操作的写入，请立即撤销该工作区授权并排查后重来。

- **只读自检**：

```sh
learning-scientist doctor
learning-scientist doctor --host claude-code --workspace /abs/path/to/project
```

- **审计日志轮转与过期 AGY 状态清理**（默认空跑，加 `--apply` 执行）：

```sh
learning-scientist trim
learning-scientist trim --audit-max-bytes 5242880 --agy-state-max-age-days 30 --apply
```

- **卸载**（默认空跑，加 `--apply` 在备份宿主配置后仅移除本工具条目并删除对应钩子配置；保留 `mcp.json`、日志、状态与笔记本数据）：

```sh
learning-scientist uninstall --host claude-code --workspace /abs/path/to/project
learning-scientist uninstall --host claude-code --workspace /abs/path/to/project --apply
```

- **数据存放位置**（默认位于 `~/.learning-scientist`，设置 `LEARNING_SCIENTIST_HOME` 时取该路径）：
  - `config/`：各工作区钩子配置与 `mcp.json`
  - `logs/`：最小钩子与 CLI 审计日志（不含提示词、命令、输出和笔记正文）
  - `state/`：AGY 会话游标与指纹状态
  - `workspaces/`：外置 SQLite 笔记本与附属状态文件（`~/.learning-scientist/workspaces/`）

## 已知限制（v0.1.3）

- **并发写入时的短暂锁等待报错**：另一个进程持有笔记本写锁超过约 1.6 秒时，并发调用可能返回 `storage_unavailable` 或 `busy_exhausted`；笔记本没有问题，重试即可。

- **以声明的宿主版本为准**：钩子信任安装时通过 `--host-version` 声明的版本，不检测宿主升级；升级后请重新运行 `learning-scientist install`，新版本不在矩阵内时请运行 `learning-scientist uninstall --apply`。
- **AGY 会话记录读取**：同一会话第二轮起（第一轮只记录起始位置），钩子都会从 AGY 数据目录读取该会话的记录以推进游标，即使工作区尚未授权或已撤销授权；未授权时读到的内容不保存、不注入。
- **安装期间编辑宿主配置**：`install --apply` 与 `uninstall --apply` 写入期间持有独占锁文件 `~/.learning-scientist/config/install.lock`，两条这类命令不会同时写入；后来的一条报 `install_in_progress` 并给出锁文件路径。如果确认没有安装或卸载正在运行（例如进程异常退出后），删除该文件再重新运行。写入前还会重新读取宿主配置，内容变化则报 `host_config_changed`（重新运行即可）；任何一步失败时，`install` 会恢复它已替换的钩子配置和 `mcp.json`（以及安装记录），但内容已被改动的文件保持不动。锁对其他程序无效：其他程序在最后一次重新读取到替换文件之间的短暂窗口内对宿主配置所做的修改仍可能被覆盖；带时间戳的备份保存的是读取到的那个版本。
- **Codex 钩子块**：`install` 管理 Codex `config.toml` 中 `# >>> learning-scientist` 与 `# <<< learning-scientist` 之间的行；在这段内添加的内容，重装时会被替换、卸载时会被删除。
- **注入的笔记是纯文本**：笔记以纯文本形式交给模型，提议的措辞原样显示，并标注为提议；这种格式不是防范提示注入的安全边界，且注入文本中带有模型可以看到的内部元数据行；确认前请先仔细阅读提议内容。
- **预发布版的笔记本**：预发布版本写入的笔记本使用较旧的格式；v0.1 不改动它们：命令行、钩子和 MCP 工具都会拒绝（命令行报告 `notebook_schema_outdated`，`doctor` 显示 `schema_outdated`，钩子不注入内容），也不提供自动转换。预发布版用自定义 `--bin` 安装的，没有安装记录，因此换一个 `--bin` 重装（或卸载）后，旧的钩子条目会留在宿主配置里；请自行核对宿主配置并手动删除该条目。
- **笔记本缺少 WAL 索引**：如果笔记本的 `notebook.sqlite-wal` 中有尚未合并的修改，而 `notebook.sqlite-shm` 缺失（例如只复制了部分文件），所有入口都会拒绝，不创建或修改笔记本及其附属文件：命令行报 `notebook_wal_index_missing`（`doctor` 显示 `wal_index_missing`），钩子与 MCP 工具报告 `notebook_wal_index_missing`，不注入内容（钩子仍会在审计日志中记下拒绝原因）。`-wal` 为空或不存在时照常读取，不产生任何文件。恢复方法：如果还有完整的笔记本文件（`notebook.sqlite`、`-wal` 与 `-shm`），整组复制回来；否则在没有宿主会话运行时，于笔记本目录执行一次 `sqlite3 notebook.sqlite "PRAGMA wal_checkpoint(TRUNCATE);"`，再运行 `learning-scientist doctor`。
- **v0.1 中撤销不可恢复**：当前没有重新授权命令。如需在撤销后重新开始，需手动删除该工作区的笔记本目录（`~/.learning-scientist/workspaces/<命名空间>/` 或 `<workspace>/.learning-scientist`），再重新运行 `learning-scientist remember --apply`。
- **终端确认是防护，不是沙箱**：模型可通过清除环境变量或驱动伪终端绕过代理检测与交互确认；在无沙箱宿主中，模型也可能直接改写 `~/.learning-scientist`（含审计日志）。请不要对调用 `learning-scientist` 的代理命令开启自动批准，优先选用带文件系统沙箱的宿主配置，并定期运行 `learning-scientist history` 复查。
- **移动或重命名工作区目录**：工作区命名空间由规范化路径计算得到。`mcp.json` 仍指向旧路径时，MCP 报 `config_invalid`；将条目改为新路径后，使用外置存储的工作区会因命名空间变化而报 `migrated_store_missing`。把目录移回原处即可恢复；如果已经改过 `mcp.json` 里的路径，也要一并改回（v0.1 暂不提供重定位迁移命令）。
- **`mcp.json` 中存在不存在的工作区目录**：`mcp.json` 中登记的任一工作区目录不存在时，所有工作区的 MCP 都会报 `config_invalid`；解决办法是从 `mcp.json` 中删除该条目。
- **外置笔记本目录缺失**：工作区已设为外置存储（存在 `MIGRATED.json`）、但 `~/.learning-scientist/workspaces/` 下对应的外置笔记本目录缺失时，MCP 报 `migrated_store_missing`，命令行报 `storage_unavailable`；把目录恢复即可。
- **暂不支持 Windows 钩子**：Windows 上运行 `install --host claude-code|codex|agy` 会直接返回 `hooks_unsupported_on_windows`，请改用 `learning-scientist install --host mcp`（`uninstall`、`doctor` 与 `hook` 仍可用于清理旧条目）。Windows 11 上的 MCP 路线已用 dsh 和 opencode 实测，VS Code 配置尚未实测。
- **AGY 钩子位置**：AGY 的 `hooks.json` 位于工作区内的 `.agents/hooks.json`，具备写文件能力的模型有可能改写它。
- **无沙箱宿主**：在没有对 `~/.learning-scientist` 做文件系统隔离的宿主中，具备命令或写文件能力的模型有可能直接改写笔记本文件。
- **召回依赖关键词**：召回基于关键词标签匹配，不做语义理解。用中文提问时请给笔记加中文标签；提问里不含任何已有关键词时会召回不到。

测试运行方式与测试编号说明见 [TESTS.md](TESTS.md)。

## 许可证

本项目采用 **Apache-2.0** 许可证，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
