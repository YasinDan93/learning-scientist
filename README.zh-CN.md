# learning-scientist

语言：[English](README.md) | 简体中文 | [繁體中文](README.zh-TW.md)

`learning-scientist` 是面向编程代理的本地优先项目记忆工具，支持**任意本地 stdio MCP 客户端**（MCP 是标准协议；VS Code、opencode 等配置模板见 `templates/mcp/`，`install --host mcp` 也会直接输出含 **Grok Build** 在内的客户端配置片段），并为 **Claude Code**、**Codex**、**Antigravity（AGY）** 与 **OpenCode** 提供钩子适配。

它将已核实的项目规则、决策记录、执行回执与错题笔记保存在本机目录中（默认外置位置与工作区内选项详见下方“笔记本存放位置”一节），通过本地 stdio MCP 服务或薄宿主钩子按需提供项目记忆。

## 平台支持

| 平台 | CLI 与 MCP | 宿主钩子 | 单文件二进制状态 |
|---|---|---|---|
| macOS | 支持 | 支持（Claude Code、Codex、AGY、OpenCode） | `darwin-arm64` 已本机验证；`darwin-x64` 为交叉编译 |
| Linux | 支持 | 支持（Claude Code、Codex、AGY、OpenCode；Linux 钩子尚未用真实工具验证） | `linux-x64`、`linux-arm64` 二进制未经真机验证 |
| Windows | 支持（`install --host mcp`） | 暂不支持 Windows 钩子（`hooks_unsupported_on_windows`） | Windows 11 上的 MCP 路线已用 dsh 和 opencode 实测；VS Code 配置尚未实测 |

## 两种用法

- **MCP 模式（macOS、Linux、Windows）**：适用于任意本地 stdio MCP 客户端（如 dsh、VS Code、opencode、**Grok Build**）。纯 MCP 宿主**既不会自动召回也不会自动沉淀**，请把 `templates/mcp/rules.md` 里的规则放进客户端或项目规则中，指示模型在任务开始时调用 `ls_recall`、沉淀提议或原始线索时调用 `ls_propose` / `ls_raw_add`，并在提示积压时调用 `ls_consolidate`。**Grok Build** 请用 MCP 接入（不安装 Grok 钩子），并建议在项目规则里写一句“开始任务前先用记忆工具查一下”。
- **钩子模式（macOS、Linux）**：为 **Claude Code**、**Codex**、**Antigravity（AGY）** 或 **OpenCode** 安装薄钩子，在每轮对话自动按需注入项目记忆（当 `tagTable: true` 时一并附带标签表与 `Consolidation pending` 积压提示）并记录命令执行回执。

### 谁做什么

- **必须由用户在自己的交互式终端完成**：授权工作区并写入已确认规则（`learning-scientist remember --apply`）、确认或驳回开放提议（`learning-scientist proposals confirm|reject --apply`）、复核/确认/驳回/矫正/撤销整理运行（`learning-scientist review confirm|reject|correct|undo --apply`），以及撤销授权（`learning-scientist revoke --apply`）。
- **模型可以执行（经 MCP 工具或只读命令行）**：召回笔记与浏览标签（`ls_recall`、`ls_tags`、只读命令行 `learning-scientist recall`）、仅在续做跨会话任务时查看状态（`ls_status`）、仅对未确认或有争议的笔记或被要求核查时查看信任等级（`ls_inspect`）、提交未核实提议（`ls_propose`），以及走原始账本整理流水线（`ls_raw_add`、`ls_consolidate`、`ls_consolidate_submit`）。

## 隐私与信任边界

- **仅在本机运行**：所有存储、检索、校验与注入都在本机完成，不上传任何内容。
- **默认不读取**：未授权的空白工作区不会被钩子、`doctor` 或 `proposals list` 自动读取或开通。
- **AGY 例外**：为某个工作区安装 AGY 钩子后，即使该工作区是空白的或已撤销授权，钩子在同一会话的第二轮起每轮都会从 AGY 数据目录读取当前会话的记录；未授权期间读到的内容不保存、不注入，以后授权了也不会补收（详见[已知限制](#已知限制v0100)）。
- **需由用户主动授权文件夹**：必须由用户通过确认后的首条 `learning-scientist remember` 显式授权工作区，才会写入或注入记忆。
- **零遥测、无后台联网**：不发起后台网络请求、无自动更新检查，也不触发外部模型调用。`learning-scientist update` 是唯一联网的命令（仅在你手动运行并确认后访问 npm 官方源）。

## 支持的宿主与兼容版本区间（钩子模式）

钩子将你**在安装时声明的宿主版本**（`--host-version`）与下表兼容区间进行核对，**不检测**实际正在运行的宿主版本。在兼容区间内升级宿主无需任何操作，已安装的钩子照常工作。若宿主超出区间（新的主版本号），请对该宿主执行 `learning-scientist uninstall --apply`，直到新版矩阵提供支持；否则钩子将继续在新版本宿主下运行。

`--host-version` 按宿主自身 `--version` 打印的版本号填写 `主.次.修订`，不带名称和 `v` 前缀（Codex 预发布版保留后缀，例如 `0.179.0-alpha.5.1`）。

| 宿主 | 矩阵修订号 | 兼容区间 | 已实测版本 |
|---|---|---|---|
| Claude Code | `claude-code-matrix-2026-12-10-v2` | `>= 2.1.340` 且 `< 3.0.0` | `2.1.340` |
| Codex CLI | `codex-cli-matrix-2026-12-18-v3` | `>= 0.174.0-alpha.17` 且 `< 1.0.0`（正式版或 `-alpha` 版） | `0.174.0-alpha.17`、`0.179.0-alpha.5.1` |
| Antigravity（AGY） | `agy-matrix-2026-12-10-v2` | `>= 1.4.10` 且 `< 2.0.0`，或 `>= 2.39.0` 且 `< 3.0.0` | `1.4.10`、`2.39.0` |

可随时查看当前内置版本矩阵：

```sh
learning-scientist --version
```

## 安装

### Quick Start（一键接入 `setup`）

```sh
npm install -g learning-scientist
learning-scientist self-install   # 安装到 ~/.learning-scientist/bin/learning-scientist
learning-scientist setup          # 自动检测已安装工具、运行 --version 并预览配置（setup 自身不落盘）
learning-scientist setup --apply  # 写入 MCP 与已检测宿主的钩子配置
```

`learning-scientist setup` 会自动检测已安装的编程工具（`PATH` 及 macOS `.app` 包中的 `claude`、`codex`、`agy`、`opencode`），并在预览阶段运行各客户端的 `--version` 读取其版本号（已过滤工作区、禁止根目录及不可信解释器），沿用当前工作区既有的唯一 `principal`（没有则默认 `owner`，存在多个不同值时以 `principal_conflict` 拒绝），依次对 `mcp` 与各已检测宿主做预览，仅在传入 `--apply` 时写入文件（文档中“零写入”指 `setup` 自身不向磁盘落盘；Windows 仅配置 MCP，钩子宿主记为 `hooks_unsupported_on_windows`），并输出可直接粘贴的 `clientConfigs`（含 `opencodeV2`）与 `nextSteps`（含首条 `remember --apply` 命令与 `doctor`）。

### 快速安装（npm + `self-install` + `update`）

```sh
npm install -g learning-scientist
learning-scientist self-install   # 安装到 ~/.learning-scientist/bin/learning-scientist
learning-scientist update         # 以后升级
```

- **Node.js 要求（三平台 npm 安装）**：`npm install -g learning-scientist` 在 macOS、Linux、Windows 上均为单一纯 JS 包（零依赖、不含任何 npm 安装脚本），三个系统都需要 **Node.js `>= 22.18`**。如果本机没有 Node.js（或版本低于 22.18），请改用下方 **GitHub Releases** 发布的单文件二进制（各平台单文件二进制含 Windows `.exe` 照旧发布）。
- `learning-scientist self-install`（需在你自己的交互式终端运行）从 npm 安装时会原子写入 `cli.mjs` 与固定位置启动脚本：macOS/Linux 为 `~/.learning-scientist/bin/learning-scientist`，Windows 为 `%USERPROFILE%\.learning-scientist\bin\learning-scientist.cmd`（与同目录 `cli.mjs`）；单文件二进制仍直接原子复制到固定位置（Windows 为 `%USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`）。
- **接入步骤**：完成 `self-install` 后，按下方“方式一（仅 MCP 模式）”或“方式二（宿主钩子，仅 macOS/Linux；Windows 仅支持 MCP）”执行 `learning-scientist install`：macOS/Linux 可指定 `--bin ~/.learning-scientist/bin/learning-scientist`，Windows 运行 `learning-scientist install --host mcp` 时如 `%USERPROFILE%\.learning-scientist\bin\cli.mjs` 存在会自动使用它（否则仍用 `learning-scientist.exe`）；MCP 服务登记与规则文本（`templates/mcp/` 与 `templates/mcp/rules.md`）沿用 0.4.1 的手动方式配置。
- `learning-scientist update` 经确认后执行 `npm install -g learning-scientist@latest`，再由新版本执行 `self-install` 原子替换已安装的启动脚本与 `cli.mjs`；macOS/Linux 上升级前后所有钩子、插件与 MCP 配置逐字节不变，无需重装或重新信任（从 0.7.x / 0.8.x 升级同样如此）。
- **OpenCode 2.x 升级例外（0.9.0 未带 `--host-version` 安装的用户）**：0.9.0 只生成 OpenCode 1.x 插件，钩子在 OpenCode 2.x 上不会加载也不触发。若你在 0.9.0 未带 `--host-version` 安装且现用 OpenCode 2.x，升级到 0.9.1 后重装时**必须**显式带上 `--host-version`（例如 `learning-scientist install --host opencode --workspace <W> --principal <P> --host-version 2.6.7 --apply`）；不带 `--host-version` 重装会保持既有受管的 1.x 插件（`opencode_host_version_undeclared`）。
- **Windows 旧版 npm 升级说明**：Windows 上若此前通过旧版 npm 安装且 MCP 客户端配置指向 `learning-scientist.exe`，升级后该 `.exe` 会停留在 0.8.x 且不再更新；请运行 `learning-scientist self-install`，再按 `learning-scientist install --host mcp --workspace <W> --principal <P>` 的输出重新填写客户端配置。Windows 仍只支持 MCP，不支持钩子。
- **Linux 说明**：请将 Node（`>= 22.18`）、npm 与所用编程工具安装在同一个 Linux 环境中，并将项目和笔记本放在 Linux 原生文件系统，不要放在共享文件夹或 `/mnt/c`（SQLite WAL 在跨系统挂载上不可靠）。Linux 钩子目前仅有自动化测试，尚未用真实工具验证。

### 单文件二进制（GitHub Releases，无需 Node）或从源码运行

1. 无 Node.js `>= 22.18` 或更偏好独立可执行文件时，从 GitHub Releases 下载对应平台的单文件二进制（`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64` 或 `windows-x64`），放到：
   - macOS / Linux：`~/.learning-scientist/bin/learning-scientist`（赋予可执行权限 `chmod +x`）
   - Windows：`%USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`
   - 也可运行 `<下载的二进制> self-install` 原子复制到上述固定位置。
   - 将 `~/.learning-scientist/bin` 加入 `PATH`（例如 `export PATH="$HOME/.learning-scientist/bin:$PATH"`），或使用完整路径调用；下文示例假定它已在 `PATH` 中。
   - 从源码运行：Bun `>= 1.3.14`（`bun src/learning-scientist/cli/main.ts ...`）或 Node.js `>= 22.18`（`node src/learning-scientist/cli/main.ts ...`）。
   - 自行构建：运行 `bun run build`，产物将写到源码目录旁边的 `../learning-scientist-dist/`。

### 方式一：仅 MCP 模式安装（macOS、Linux、Windows）

使用 `learning-scientist install --host mcp` 仅登记 `mcp.json` 并输出可直接粘贴的客户端配置（`mcpServers`、`vscode`、`opencode`、`opencodeV2`、`grok`），不读写任何宿主钩子配置：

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

2. 将输出的 `clientConfigs` 中对应片段（`mcpServers`、`vscode`、`opencode`、`opencodeV2` 或粘贴进 `~/.grok/config.toml` 的 `grok.toml`）粘贴到客户端配置中，并按 `templates/mcp/rules.md` 配置召回提示；使用 **Grok Build** 时，建议在项目规则里写一句“开始任务前先用记忆工具查一下”。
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
- **OpenCode**：建议先用 `opencode --version` 确认版本，再显式带 `--host-version` 安装，例如 `learning-scientist install --host opencode --workspace /abs/path/to/project --principal owner --host-version 2.6.7 --apply`，会在工作区写入 `<workspace>/.opencode/plugins/learning-scientist.js` 并在工作区外写入钩子配置。插件形态的版本确定顺序为：（1）命令行 `--host-version` →（2）已有钩子配置里的 `opencodeVersion` →（3）都没有；都没有时，若工作区已有受管的 1.x 插件则保持 1.x（`notes` 含 `opencode_host_version_undeclared`），否则生成 2.x（主版本 `< 2` 如 `1.19.5` 生成 1.x 插件，主版本 `>= 2` 生成 2.x 插件）。
  - **0.9.0 未带版本安装、现用 OpenCode 2.x 的用户必读**：0.9.0 仅生成 1.x 插件，在 OpenCode 2.x 上钩子不工作。若此前未带 `--host-version` 安装，升级后直接不带版本重装会保持 1.x 插件不变，因此重装时**必须**带上 `--host-version`（例如 `--host-version 2.6.7`）。`learning-scientist doctor` 仅在钩子配置声明了 `opencodeVersion` 且与插件形态不一致时才报 `opencode_plugin_api_mismatch`；未声明版本时保持健康并提示 `opencode_host_version_undeclared`。
- **钩子 `tagTable` 开关与升级**：新安装会向各宿主钩子配置写入 `tagTable: true`；已安装的旧配置不会自动升级，需重新运行 `learning-scientist install ... --apply`（或在钩子配置中手动添加 `"tagTable": true`）才会开启钩子标签表与积压提示。
- **MCP 登记**：`install` 会写入 `~/.learning-scientist/config/mcp.json` 并打印 `mcpServerCommand`，但不会自动修改宿主的 MCP 列表；请按打印出的命令手动登记（参考 `templates/mcp/` 模板）。除非宿主会在项目目录中启动 MCP 服务，否则请在参数末尾追加 `"--workspace", "/abs/path/to/project"`。如果你设置了 `LEARNING_SCIENTIST_HOME`，请在 MCP 服务的环境变量中设置相同的值。

## 召回、标签表、展开与预算

- **标签表与 `tags`**：单项 `ls_recall`，或批量中有某项没命中时，在预算允许的情况下返回会附带笔记本中可命中标签的标签表（超出时可用 `ls_tags` 翻页）。初次查询未命中时，模型可从标签表中挑选合适标签（支持跨语言）并带 `tags` 再次调用 `ls_recall`。
- **一次查多项（`queries`）**：`ls_recall` 可接收最多 8 个 `{query, tags?}`，一次返回合并后的笔记，并点名没有命中的项。处理一批事项前先用它。
- **展开详情（`expand`）**：给 `ls_recall` 传 `expand`（或在命令行 `learning-scientist recall` 传 `--expand <claimKey>`）可按 `claimKey` 读取该笔记的详情级正文并保留信任横幅（`expanded.status` 为 `delivered`、`limited` 或 `not_found`；该字段只有接收结构化结果的客户端能看到。Claude Code 只收到文本：放不下的笔记列在 `More matching notes`，不存在的键列在 `Not found`，列不下名称时只写 `+N more` 数量）。
- **默认只给便签摘要**：每条带 `date=`；用 `expandKeys`（最多 8 个 `claimKey`）一次读取多条全文；只传 `expandKeys`、不带查询即可。未设置 `contextBudgetBytes` 时，钩子对非必带笔记使用 4096 字节软上限。
- **有关系的笔记**：经确认的合并或取代会隐藏旧笔记（仍可展开）；未确认的以 `variant_of=` 排在旁边；矛盾的标 `conflicts_with=`。会破坏头部行的键显示为 `rev:<revisionId>`，`expand` 可直接使用。
- **总字节预算（`contextBudgetBytes`）**：可在 `mcp.json` 与钩子配置中按工作区设置，钳制在 `[0, 65536]` 字节（硬顶 64 KB），缺省为 `16384` 字节（16 KB）。优先级为笔记 > 标签表（至多 8192 字节）> `Consolidation pending` 积压提示行；超出剩余预算的较低优先级块会被整体省略，不会挤掉笔记。钩子宿主例外：未设置时，非必带笔记限制在 4096 字节软上限内。MCP 的 `ls_recall` 另有上限：单次调用返回的文本最多 7168 字节（配置得更小则取更小值），有笔记命中时标签表至多 1536 字节。命中很多时只列出部分键，其余以 `(+N more)` 计数。16384 字节的缺省值用于命令行和配置项，不是单次 MCP 调用的返回量。
- **只读命令行 `recall`**（供无 MCP 工具的钩子宿主模型主动查询，固定 16384 字节预算，不弹确认、不被代理环境变量拦截）：

```sh
learning-scientist recall --workspace /abs/path/to/project --principal owner --query "release checklist"
learning-scientist recall --workspace /abs/path/to/project --principal owner --tags release,merge --expand release.checklist
```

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

代理可通过 MCP `ls_propose` 提交提议（若提议标签与已有标签接近，返回会附带 `similarTags` 提示以减少标签碎片化），或通过原始内容账本与整理流水线（`ls_raw_add` → `ls_consolidate` → `ls_consolidate_submit`）提交整理结果：`ls_raw_add` 只保存内容哈希、可选指针、规范化标签与由通道决定的来源信任等级，不保存原文；`ls_consolidate` 按确定性聚簇返回整理包快照（附相近笔记、至多 5 条当前可见的近期用户矫正 `recentCorrections`、标签表与压力指标），它不修改任何笔记，但生成整理包时可能刷新原料指针核验并让过期未整理原料惰性淡出；`ls_consolidate_submit` 经八项验算后原子占位原料并幂等写入结果，不修改已有修订。

- **未整理积压提示（`Consolidation pending`）**：当未整理原料条数或未确认笔记字节达到阈值（缺省 20 条原料或 32768 字节）时，`ls_recall`、`learning-scientist recall` 以及开启 `tagTable: true` 的钩子会在末尾以最低优先级给出 `Consolidation pending: ...` 提示（MCP/命令行同时附结构化 `pressure`），提示模型在原件仍在上下文时调用 `ls_consolidate`。
- **自动层写入（默认关闭）**：可在 `mcp.json` 工作区条目中配置可选的 `autoWrite: { enabled, maxPerHour, maxPerRun }`，默认 `enabled: false`（`maxPerHour` 范围 1..1000 默认 10，`maxPerRun` 范围 1..10 默认 5）。开启后，仅全部验算通过且来源可信的 `new` 整理结果会以 `trust_tier=auto` 写入；超出单次或滚动 60 分钟上限的条目会自动降级为提议（`autoDemoted: "rate_limited"`）。召回中的自动层笔记始终带有 `[AUTO / NOT USER-CONFIRMED]` 横幅（未确认提议带有 `[PROPOSED / UNVERIFIED]` 横幅），不具备已确认权威，同键下不会覆盖已确认笔记，也永远不能成为 `mandatory`。
- **用户矫正与受保护字段**：使用 `review correct` 矫正的字段会标记受保护并沿后续取代链继承；整理提交若触及受保护字段，裁决为 `held`（以提议形式留存并建立 `conflicts_with` 链接待你审阅）。
- **原料保留期与淡出**：`mcp.json` 中的 `consolidation` 配置支持 `softThresholdBytes`、`rawPendingThreshold`、`maxPackageBytes` 与 `rawRetentionDays`（1..365，默认 30）；超过保留期仍未整理的 `new` 原料会在 `ls_raw_add` 和 `ls_consolidate` 时惰性淡出为 `faded`（不影响任何笔记），再次登记同内容原料会恢复为 `new`。

请在自己的交互式终端中复核自动层笔记、待看更新、开放提议、矫正字段或撤销整理运行（不提供任何复核/矫正/撤销类 MCP 工具）：

```sh
# 只读复核摘要（自动层笔记、待看更新、开放提议数、压力指标、近期整理运行）
learning-scientist review --workspace /abs/path/to/project
learning-scientist review --workspace /abs/path/to/project --text

# 确认自动层笔记升级为已确认，或驳回自动层笔记/待看更新
learning-scientist review confirm --workspace /abs/path/to/project --principal owner --id <auto-revision-id> --apply
learning-scientist review reject --workspace /abs/path/to/project --principal owner --id <revision-id> --reason "不适用于本项目。" --apply

# 矫正指定字段（label|summary|conditions|detail|tags）并标记受保护
learning-scientist review correct \
  --workspace /abs/path/to/project \
  --principal owner \
  --id <revision-id> \
  --field summary \
  --text "矫正后的规则表述。" \
  --reason "补充适用边界。" \
  --apply

# 一键撤销某次整理运行（撤回未确认的自动/提议笔记，保留已确认或已矫正的笔记，恢复原料为 new；不退还速率额度）
learning-scientist review undo --workspace /abs/path/to/project --principal owner --run <run-id> --apply

# 只读列出 / 确认 / 驳回开放提议
learning-scientist proposals list --workspace /abs/path/to/project
learning-scientist proposals confirm --workspace /abs/path/to/project --principal owner --id <revision-id> --summary "确认后的规则表述。" --apply
learning-scientist proposals reject --workspace /abs/path/to/project --principal owner --id <revision-id> --reason "不适用于本项目。" --apply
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

## 本地只读页面（`ui`）

在浏览器中直接查看项目记忆、召回记录、待确认提议与接入健康状态，无需调用任何 AI 模型：

```sh
learning-scientist ui
learning-scientist ui --port 4310 --no-open
```

- 仅监听 `127.0.0.1`，打印带随机令牌的本机地址（`http://127.0.0.1:<port>/?t=<token>`），校验 `Host` 请求头并通过 `Content-Security-Policy` 禁止外部资源；前台运行，按 `Ctrl+C` 退出。
- **严格只读**：打开页面和所有 `GET` 请求不修改笔记库、钩子或 MCP 配置，不写召回回执，不升级旧版笔记库结构（显示为不可用），已撤销授权的项目不返回任何笔记内容。唯一可写文件是 `~/.learning-scientist/ui-settings.json`（经 `PUT /api/settings` 原子写入；在编程代理环境中 `PUT` 返回 `403`；若最终序列化文件超过 64 KiB 则返回 `400` 且原文件不变）。
- **Windows 限制**：页面中的命令行转义仅面向 POSIX shell。在 Windows（`win32`）上，接口与页面不生成可直接执行的命令串或“复制”按钮（`/api/session` 返回 `copyableCommands: false`，`pending` 与 `command` 返回未转义的参数列表 `args` 且 `commands`/`command` 为 `null`，`health.hosts[].fix` 为 `null`），页面改为分项列出参数供用户在终端里自行填写。
- **页面视图**：项目列表（当前目录所在项目排第一，显示待确认数量角标）、**召回记录**（最多 200 条，展示当时那一版摘要与省略条数）、**笔记**（服务端跨键名/摘要/全文/条件/标签搜索、单标签筛选、摘要到全文、版本历史、关联与冲突、含改前改后与修改人的纠正记录、来源指针，以及只拼字符串不执行的“记一条”与“纠正这条”命令生成器）、**待确认**（提议支持输入驳回原因实时生成转义后的终端命令、冲突显示条数并可跳转相关笔记）、**健康**（单独显示“记忆服务配置”即 `mcp.json` 状态；已安装工具靠前展示并在异常时给出可复制的 `doctor` 修复命令，未安装工具折叠在“其他支持的接入方式”；`opencode` 按 `opencode.json` 判断 MCP，Claude Code / Codex / AGY 不起子进程查询而显示“未检查”并给出 `claude mcp list` 等查看命令；本地化只读 `doctor`、只读自检、带风险说明的只读“撤销授权”命令生成器以及不含笔记正文的“导出问题报告”），以及独立的**设置**页（界面语言、外观、默认首页、直达上次项目及召回设置）。页面生成的 `learning-scientist` 命令带当前运行程序的完整路径（不依赖 `PATH`）。当前项目、页签与选中项保存在地址栏 `location.hash` 中并配有顶栏“刷新”按钮，刷新、前进后退与多标签页互不干扰；未提交的表单草稿按项目与修订号隔离，在切语言与刷新后仍会保留。
- **召回设置（`ui-settings.json`）**：可在设置页或 `ui-settings.json` 中按全局或单项目配置 `recallBudgetBytes`（整数 `2000`–`16000` 或 `null`；**上限只能调小**，实际预算取原本上限与设置值的较小者，各客户端原有上限不变）与 `tagTable`（设为 `false` 时在所有召回路径去掉标签表，`true` 或缺省保持原行为，不会给原本没有的路径加上），以及按项目覆盖 `projects.<id>`（项目覆盖优先于全局，某字段传 `null` 即可回到全局值）。CLI `recall`、MCP `ls_recall` 与三种钩子每次召回时直接读取，无需重启或改动宿主配置；无设置文件、文件损坏或值非法时输出保持不变。
- **可选显示译文（`display-translations.json` 与 `noteLanguages`）**：笔记正文（召回读取的内容）一律按原样存储，召回从不读取译文。如需让代理在提议笔记时附带供网页显示的译文，可在设置页勾选“笔记译文语言”（全局存于 `ui-settings.json` 的 `noteLanguages`，`"zh-CN"`、`"zh-TW"` 子集，默认 `[]`；新启动的 MCP 进程会在 `ls_propose` 上增加可选参数 `translations`，要求英文写 `summary` 并附带所选语言译文；默认为空时零额外 token）。命令行 `learning-scientist remember` 与 `learning-scientist proposals confirm` 也支持显式传入 `--summary-zh-CN <S>`、`--summary-zh-TW <S>`（无需先勾设置）。确认提议时若未改正文，译文会跟到确认后的版本；用 `--summary` 改写正文则不沿用旧译文（可本次传入新译文），撤销与纠正产生的新版本不沿用旧译文。译文原子写入（不跟随符号链接、上限 4 MiB）到笔记库目录（`notebook.sqlite` 同级目录）的 `display-translations.json`：

```json
{
  "schema": 1,
  "translations": {
    "zh-CN": {
      "<revisionId>": {
        "summary": "译文摘要",
        "detail": "译文全文"
      }
    }
  }
}
```

译文严格按 `<revisionId>` 匹配（缺失、损坏或版本号不匹配时自动忽略）；原文字段永不变动，页面会标注“译文”并提供“看原文”切换；召回路径从不读取此文件。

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
  - `bin/`：由 `self-install` 放置的固定位置启动脚本（Windows 为 `learning-scientist.cmd`）与 `cli.mjs`（npm JS 安装）或单文件可执行程序
  - `config/`：各工作区钩子配置与 `mcp.json`
  - `logs/`：最小钩子与 CLI 审计日志（不含提示词、命令、输出和笔记正文）
  - `state/`：AGY 会话游标与指纹状态
  - `workspaces/`：外置 SQLite 笔记本与附属状态文件（`~/.learning-scientist/workspaces/`）
  - `ui-settings.json`：可选的本地页面界面与召回设置（`language`、`theme`、`homePage`、`openLastProject`、`lastProject`、`noteLanguages`、`recallBudgetBytes`、`tagTable`、`projects`）

## 已知限制（v0.10.0）

- **OpenCode 2.x 重载或重启后续接旧会话**：插件重载或宿主重启后续接旧的 OpenCode 2.x 会话时，此前投递的笔记不会重新出现。

- **Linux 钩子尚未用真实工具验证**：Linux 上的宿主钩子目前仅有自动化测试，尚未在真实 Linux 环境下用真实 Claude Code、Codex 或 AGY 验证。
- **`update` 依赖 npm 包已发布**：`learning-scientist update` 依赖 npm 上已发布主包 `learning-scientist`。

- **并发写入时的短暂锁等待报错**：另一个进程持有笔记本写锁超过约 1.6 秒时，并发调用可能返回 `storage_unavailable` 或 `busy_exhausted`；笔记本没有问题，重试即可。

- **以声明的宿主版本为准**：钩子信任安装时通过 `--host-version` 声明的版本，不检测宿主升级；区间内的升级无需操作，宿主出新的主版本且不在矩阵内时请运行 `learning-scientist uninstall --apply`。
- **AGY 会话记录读取**：同一会话第二轮起（第一轮只记录起始位置），钩子都会从 AGY 数据目录读取该会话的记录以推进游标，即使工作区尚未授权或已撤销授权；未授权时读到的内容不保存、不注入。
- **安装期间编辑宿主配置**：`install --apply` 与 `uninstall --apply` 写入期间持有独占锁文件 `~/.learning-scientist/config/install.lock`，两条这类命令不会同时写入；后来的一条报 `install_in_progress` 并给出锁文件路径。如果确认没有安装或卸载正在运行（例如进程异常退出后），删除该文件再重新运行。写入前还会重新读取宿主配置，内容变化则报 `host_config_changed`（重新运行即可）；任何一步失败时，`install` 会恢复它已替换的钩子配置和 `mcp.json`（以及安装记录），但内容已被改动的文件保持不动。锁对其他程序无效：其他程序在最后一次重新读取到替换文件之间的短暂窗口内对宿主配置所做的修改仍可能被覆盖；带时间戳的备份保存的是读取到的那个版本。
- **Codex 钩子块**：`install` 管理 Codex `config.toml` 中 `# >>> learning-scientist` 与 `# <<< learning-scientist` 之间的行，重装时会重写；自己的钩子请写在该块之外。
- **注入的笔记是纯文本**：笔记以纯文本形式交给模型，提议的措辞原样显示，并标注为提议；这种格式不是防范提示注入的安全边界，且每条笔记带有模型可以看到的头部行（状态、日期、修订号、claimKey）；确认前请先仔细阅读提议内容。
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
- **召回依赖关键词**：召回基于规范化关键词标签匹配（忽略大小写、首尾空白与 Unicode NFC/NFD 差异），不做语义理解；`API_PORT` 这类标识符会被拆分成词后再匹配。在 MCP 模式与开启 `tagTable: true` 的钩子下，返回都会附带可命中标签表（MCP 的 `queries` 批量查询各项全部命中时省略；被截断时可调用 `ls_tags` 翻页查看），代理可以从标签表中挑选合适标签（支持跨语言）并传入 `tags` 或 `expand` 再次调用 `ls_recall`（或命令行 `learning-scientist recall`）。关闭 `tagTable` 时，钩子在没有标签命中时不注入内容，中文提问需给笔记加中文标签。
- **不感知宿主上下文窗口与压缩临界点**：产品不感知宿主当前上下文窗口余量；当宿主恰在压缩临界点时，本工具的注入可能使其越线，且钩子每轮注入会留在对话历史中累积；若宿主接近压缩阈值，建议调小配置中的 `contextBudgetBytes`。
- **MCP 通道的“用户原话”是声明而非核实**：通过 MCP `ls_raw_add` 以 `kind: "user_statement"` 登记的原料属于代理声明，而非独立核实的用户原始对话记录。
- **旧钩子配置不会自动开启 `tagTable`**：升级二进制不会自动改写已安装的旧钩子配置；如需开启钩子标签表与积压提示，请重新运行 `learning-scientist install ... --apply`。
- **未授权状态码可区分**：空白工作区返回 `no_authorized_notebook`，笔记本属于其他主体时返回 `principal_mismatch`；该区分有意保留以便本机排障诊断。
- **首次打开 v3 笔记本可能先执行架构升级**：通过只读入口首次打开既有 v3 笔记本时，程序可能在比对主体前自动将 SQLite 架构从 v3 升级到 v4（升级前会先写备份）。
- **从升级前备份（`pre-v4`）恢复**：并发首次升级 v3 笔记本时会通过独立锁库 `notebook.sqlite.upgrade-lock.sqlite` 上的 `BEGIN EXCLUSIVE` 串行化（由操作系统持有并在持有者退出时自动释放，释放后锁库保留在原处，等待上限 30 秒，忽略旧版 `notebook.sqlite.upgrade.lock`），并在只读快照保护下将主文件与存在时的 `-wal` 备份为 `notebook.sqlite.pre-v4-<ms>`（不复制 `-shm` 索引文件）。WAL 模式下读快照可防止复制期间被检查点截断日志；DELETE 日志模式下快照与复制位于同一进程内，无法完全排除与外部旧连接的竞争。由于应用会拒绝“有非空 `-wal` 日志但缺少 `-shm` 索引”的文件，恢复时请先把备份主文件及 `-wal` 复制到临时目录并重命名为 `notebook.sqlite`（与 `notebook.sqlite-wal`），在无宿主会话运行时用原生 SQLite 打开并执行 `PRAGMA wal_checkpoint(TRUNCATE);`，再将合并后的 `notebook.sqlite` 复制回笔记本目录。
- **整理的并发与停放边界**：在读取近期矫正与读取可见笔记之间发生并发写入时，`ls_consolidate_submit` 偶发一次 `package_stale`，重新调用 `ls_consolidate` 取包即可；若某个工作流被停放且其下存在已发布但未收尾的整理运行，无法自动补完，请用 `learning-scientist review undo --run <run-id> --apply` 处理。
- **整理中的少见并发边界**：若 `review undo` 与同一份提交的重发恰好同时发生，稍早发布的笔记可能保留，需要再执行一次 `learning-scientist review undo`；两份完全相同的 `ls_consolidate_submit` 在同一瞬间并发提交时，其中一次可能返回 `package_stale`（重发即可重放已完成结果）；早先运行中已引用的 `faded` 原料记录仍计作原料占用，后续撤销不会将其退回；长生命周期库句柄在恢复失败后残留于内存缓冲中的事件，可能使后续提交溢出，改用新句柄即可（CLI、MCP 与钩子每次调用都会打开新句柄）。
- **撤销对已在返回途中的结果不追溯**：如果授权在最后一次检查与结果返回之间的瞬间被撤销，这一次已在返回途中的结果仍可能带着当时允许的内容，下一次调用会被拒绝。此外，异常中断留下的热回滚日志会在版本检查前完成热日志回滚（与常规 SQLite 客户端一致）；标记为当前架构版本却缺少 v4 列的笔记本会保持原样并报 `sqlite.schema_inconsistent`；WAL 升级前备份可能包含快照之后才提交的整页数据（仍为一致的已提交副本）；同进程多线程下预创建锁文件关闭描述符时可能释放 POSIX 锁。

测试运行方式与测试编号说明见 [TESTS.md](TESTS.md)。

## 许可证

本项目采用 **Apache-2.0** 许可证，详见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)。
