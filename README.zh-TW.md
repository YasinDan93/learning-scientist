# learning-scientist

語言：[English](README.md) | [简体中文](README.zh-CN.md) | 繁體中文

`learning-scientist` 是面向程式設計代理的本機優先專案記憶工具，支援**任意本機 stdio MCP 用戶端**（MCP 是標準協議；VS Code、opencode 等設定範本見 `templates/mcp/`，`install --host mcp` 亦會直接輸出含 **Grok Build** 在內的用戶端設定片段），並為 **Claude Code**、**Codex**、**Antigravity（AGY）** 與 **OpenCode** 提供鉤子適配。

它會將已核實的專案規則、決策紀錄、執行回執與錯題筆記儲存在本機目錄中（預設外置路徑與工作區內選項詳見下方「筆記本存放位置」一節），透過本機 stdio MCP 服務或薄宿主鉤子按需提供專案記憶。

## 平台支援

| 平台 | CLI 與 MCP | 宿主鉤子 | 單檔二進位狀態 |
|---|---|---|---|
| macOS | 支援 | 支援（Claude Code、Codex、AGY、OpenCode） | `darwin-arm64` 已本機驗證；`darwin-x64` 為交叉編譯 |
| Linux | 支援 | 支援（Claude Code、Codex、AGY、OpenCode；Linux 鉤子尚未用真實工具驗證） | `linux-x64`、`linux-arm64` 二進位未經真機驗證 |
| Windows | 支援（`install --host mcp`） | 暫不支援 Windows 鉤子（`hooks_unsupported_on_windows`） | Windows 11 上的 MCP 路線已用 dsh 和 opencode 實測；VS Code 設定尚未實測 |

## 兩種用法

- **MCP 模式（macOS、Linux、Windows）**：適用於任意本機 stdio MCP 用戶端（如 dsh、VS Code、opencode、**Grok Build**）。純 MCP 宿主**既不會自動召回也不會自動沉澱**，請把 `templates/mcp/rules.md` 裡的規則放進用戶端或專案規則中，指示模型於任務開始時呼叫 `ls_recall`、沉澱提議或原始線索時呼叫 `ls_propose` / `ls_raw_add`，並在提示積壓時呼叫 `ls_consolidate`。**Grok Build** 請以 MCP 接入（不安裝 Grok 鉤子），並建議在專案規則裡寫一句「開始任務前先用記憶工具查一下」。
- **鉤子模式（macOS、Linux）**：為 **Claude Code**、**Codex**、**Antigravity（AGY）** 或 **OpenCode** 安裝薄鉤子，在每輪對話自動按需注入專案記憶（當 `tagTable: true` 時一併附帶標籤表與 `Consolidation pending` 積壓提示）並記錄命令執行回執。

### 誰做什麼

- **必須由使用者在自己的互動式終端完成**：授權工作區並寫入已確認規則（`learning-scientist remember --apply`）、確認或駁回開放提議（`learning-scientist proposals confirm|reject --apply`）、複核/確認/駁回/矯正/撤銷整理執行（`learning-scientist review confirm|reject|correct|undo --apply`），以及撤銷授權（`learning-scientist revoke --apply`）。
- **模型可以執行（經 MCP 工具或唯讀命令列）**：召回筆記與瀏覽標籤（`ls_recall`、`ls_tags`、唯讀命令列 `learning-scientist recall`）、僅於續做跨工作階段任務時檢視狀態（`ls_status`）、僅對未確認或有爭議的筆記或被要求核查時檢視信任等級（`ls_inspect`）、提交未核實提議（`ls_propose`），以及走原始帳本整理流水線（`ls_raw_add`、`ls_consolidate`、`ls_consolidate_submit`）。

## 隱私與信任邊界

- **僅在本機執行**：所有儲存、檢索、校驗與注入皆在本機完成，不上傳任何內容。
- **預設不讀取**：未授權的空白工作區不會被鉤子、`doctor` 或 `proposals list` 自動讀取或開通。
- **AGY 例外**：為某個工作區安裝 AGY 鉤子後，即使該工作區是空白的或已撤銷授權，鉤子在同一對話的第二輪起每輪都會從 AGY 資料目錄讀取目前對話的紀錄；未授權期間讀到的內容不會儲存、不會注入，之後授權了也不會補收（詳見[已知限制](#已知限制v0100)）。
- **須由使用者主動授權資料夾**：必須由使用者透過確認後的首條 `learning-scientist remember` 明確授權工作區，才會寫入或注入記憶。
- **零遙測、無背景聯網**：不發起背景網路連線、無自動更新檢查，也不觸發外部模型呼叫。`learning-scientist update` 是唯一聯網的命令（僅在你手動執行並確認後連線 npm 官方源）。

## 支援的宿主與相容版本區間（鉤子模式）

鉤子會將你**在安裝時宣告的宿主版本**（`--host-version`）與下表相容區間核對，**不偵測**實際執行中的宿主版本。在相容區間內升級宿主無需任何操作，已安裝的鉤子照常運作。若宿主超出區間（新的主版本號），請對該宿主執行 `learning-scientist uninstall --apply`，直到新版矩陣支援為止；否則鉤子會繼續在新版宿主下運作。

`--host-version` 依宿主自身 `--version` 印出的版本號填寫 `主.次.修訂`，不帶名稱與 `v` 前綴（Codex 預發布版保留後綴，例如 `0.179.0-alpha.5.1`）。

| 宿主 | 矩陣修訂號 | 相容區間 | 已實測版本 |
|---|---|---|---|
| Claude Code | `claude-code-matrix-2026-12-10-v2` | `>= 2.1.340` 且 `< 3.0.0` | `2.1.340` |
| Codex CLI | `codex-cli-matrix-2026-12-18-v3` | `>= 0.174.0-alpha.17` 且 `< 1.0.0`（正式版或 `-alpha` 版） | `0.174.0-alpha.17`、`0.179.0-alpha.5.1` |
| Antigravity（AGY） | `agy-matrix-2026-12-10-v2` | `>= 1.4.10` 且 `< 2.0.0`，或 `>= 2.39.0` 且 `< 3.0.0` | `1.4.10`、`2.39.0` |

可隨時檢視內建版本矩陣：

```sh
learning-scientist --version
```

## 安裝

### Quick Start（一鍵接入 `setup`）

```sh
npm install -g learning-scientist
learning-scientist self-install   # 安裝到 ~/.learning-scientist/bin/learning-scientist
learning-scientist setup          # 自動偵測已安裝工具、執行 --version 並預覽設定（setup 自身不落盤）
learning-scientist setup --apply  # 寫入 MCP 與已偵測宿主的鉤子設定
```

`learning-scientist setup` 會自動偵測已安裝的程式設計工具（`PATH` 與 macOS `.app` 套件中的 `claude`、`codex`、`agy`、`opencode`），並在預覽階段執行各用戶端的 `--version` 讀取其版本號（已過濾工作區、禁止根目錄及不可信直譯器），沿用目前工作區既有的唯一 `principal`（沒有則預設 `owner`，存在多個不同值時以 `principal_conflict` 拒絕），依序對 `mcp` 與各已偵測宿主做預覽，僅在傳入 `--apply` 時寫入檔案（文件中「零寫入」指 `setup` 自身不向磁碟落盤；Windows 僅設定 MCP，鉤子宿主記為 `hooks_unsupported_on_windows`），並輸出可直接貼上的 `clientConfigs`（含 `opencodeV2`）與 `nextSteps`（含首條 `remember --apply` 命令與 `doctor`）。

### 快速安裝（npm + `self-install` + `update`）

```sh
npm install -g learning-scientist
learning-scientist self-install   # 安裝到 ~/.learning-scientist/bin/learning-scientist
learning-scientist update         # 日後升級
```

- **Node.js 要求（三平台 npm 安裝）**：`npm install -g learning-scientist` 在 macOS、Linux、Windows 上均為單一純 JS 套件（零依賴、不含任何 npm 安裝腳本），三個系統都需要 **Node.js `>= 22.18`**。若本機沒有 Node.js（或版本低於 22.18），請改用下方 **GitHub Releases** 發布的單檔二進位（各平台單檔二進位含 Windows `.exe` 照舊發布）。
- `learning-scientist self-install`（須在自己的互動式終端執行）從 npm 安裝時會原子寫入 `cli.mjs` 與固定位置啟動腳本：macOS/Linux 為 `~/.learning-scientist/bin/learning-scientist`，Windows 為 `%USERPROFILE%\.learning-scientist\bin\learning-scientist.cmd`（與同目錄 `cli.mjs`）；單檔二進位仍直接原子複製到固定位置（Windows 為 `%USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`）。
- **接入步驟**：完成 `self-install` 後，依下方「方式一（僅 MCP 模式）」或「方式二（宿主鉤子，僅 macOS/Linux；Windows 僅支援 MCP）」執行 `learning-scientist install`：macOS/Linux 可指定 `--bin ~/.learning-scientist/bin/learning-scientist`，Windows 執行 `learning-scientist install --host mcp` 時若 `%USERPROFILE%\.learning-scientist\bin\cli.mjs` 存在會自動使用它（否則仍用 `learning-scientist.exe`）；MCP 服務登記與規則文本（`templates/mcp/` 與 `templates/mcp/rules.md`）沿用 0.4.1 的手動方式設定。
- `learning-scientist update` 經確認後執行 `npm install -g learning-scientist@latest`，再由新版本執行 `self-install` 原子替換已安裝的啟動腳本與 `cli.mjs`；macOS/Linux 上升級前後所有鉤子、外掛與 MCP 設定逐位元組不變，無需重裝或重新信任（從 0.7.x / 0.8.x 升級亦同）。
- **OpenCode 2.x 升級例外（0.9.0 未帶 `--host-version` 安裝的使用者）**：0.9.0 僅產生 OpenCode 1.x 外掛，鉤子在 OpenCode 2.x 上不會載入也不觸發。若你在 0.9.0 未帶 `--host-version` 安裝且現用 OpenCode 2.x，升級到 0.9.1 後重裝時**必須**明確帶上 `--host-version`（例如 `learning-scientist install --host opencode --workspace <W> --principal <P> --host-version 2.6.7 --apply`）；不帶 `--host-version` 重裝會維持既有受管的 1.x 外掛（`opencode_host_version_undeclared`）。
- **Windows 舊版 npm 升級說明**：Windows 上若先前透過舊版 npm 安裝且 MCP 用戶端設定指向 `learning-scientist.exe`，升級後該 `.exe` 會停留在 0.8.x 且不再更新；請執行 `learning-scientist self-install`，再依 `learning-scientist install --host mcp --workspace <W> --principal <P>` 的輸出重新填寫用戶端設定。Windows 仍僅支援 MCP，不支援鉤子。
- **Linux 說明**：請將 Node（`>= 22.18`）、npm 與所用程式設計工具安裝於同一個 Linux 環境，並將專案與筆記本放在 Linux 原生檔案系統，不要放在共用資料夾或 `/mnt/c`（SQLite WAL 在跨系統掛載上不可靠）。Linux 鉤子目前僅有自動化測試，尚未用真實工具驗證。

### 單檔二進位（GitHub Releases，無需 Node）或從原始碼執行

1. 無 Node.js `>= 22.18` 或偏好獨立可執行檔時，從 GitHub Releases 下載對應平台的單檔二進位（`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64` 或 `windows-x64`），放置於：
   - macOS / Linux：`~/.learning-scientist/bin/learning-scientist`（賦予可執行權限 `chmod +x`）
   - Windows：`%USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`
   - 也可執行 `<下載的二進位> self-install` 原子複製到上述固定位置。
   - 將 `~/.learning-scientist/bin` 加入 `PATH`（例如 `export PATH="$HOME/.learning-scientist/bin:$PATH"`），或以完整路徑呼叫；下文範例假定它已在 `PATH` 中。
   - 從原始碼執行：Bun `>= 1.3.14`（`bun src/learning-scientist/cli/main.ts ...`）或 Node.js `>= 22.18`（`node src/learning-scientist/cli/main.ts ...`）。
   - 自行建置：執行 `bun run build`，產物會寫入原始碼目錄旁的 `../learning-scientist-dist/`。

### 方式一：僅 MCP 模式安裝（macOS、Linux、Windows）

使用 `learning-scientist install --host mcp` 僅登記 `mcp.json` 並輸出可直接貼上的用戶端設定（`mcpServers`、`vscode`、`opencode`、`opencodeV2`、`grok`），不讀寫任何宿主鉤子設定：

1. 先空跑預覽（零寫入），確認後加上 `--apply` 寫入：

```sh
# macOS / Linux
learning-scientist install --host mcp --workspace /abs/path/to/project --principal owner
learning-scientist install --host mcp --workspace /abs/path/to/project --principal owner --apply
```

```powershell
# Windows PowerShell（單行命令，不使用 \ 續行）
.\learning-scientist.exe install --host mcp --workspace C:\path\to\project --principal owner --bin C:\path\to\learning-scientist.exe
.\learning-scientist.exe install --host mcp --workspace C:\path\to\project --principal owner --bin C:\path\to\learning-scientist.exe --apply
```

2. 將輸出的 `clientConfigs` 中對應片段（`mcpServers`、`vscode`、`opencode`、`opencodeV2` 或貼進 `~/.grok/config.toml` 的 `grok.toml`）貼到用戶端設定中，並依 `templates/mcp/rules.md` 設定召回提示；使用 **Grok Build** 時，建議在專案規則裡寫一句「開始任務前先用記憶工具查一下」。
3. 在自己的互動式終端執行 `remember --apply` 並輸入 `yes` 確認，完成工作區授權與首條規則寫入：

```powershell
.\learning-scientist.exe remember --workspace C:\path\to\project --principal owner --key release.checklist --summary "合併前必須執行 lint 與單元測試。" --tags "release,checklist,merge,合併,檢查" --apply
```

4. 重新啟動 MCP 用戶端以載入新設定與工作區授權。

### 方式二：宿主鉤子模式安裝（macOS、Linux）

在 Windows 上安裝宿主鉤子會以 `hooks_unsupported_on_windows` 被拒絕，請改用上方的 `learning-scientist install --host mcp`。

1. 先空跑 `learning-scientist install` 預覽將寫入的內容（預設不寫入任何檔案）：

```sh
learning-scientist install \
  --host claude-code \
  --workspace /abs/path/to/project \
  --principal owner \
  --host-version 2.1.340
```

2. 確認輸出無誤後，加上 `--apply` 實際寫入（修改既有宿主設定前會先自動備份）：

```sh
learning-scientist install \
  --host claude-code \
  --workspace /abs/path/to/project \
  --principal owner \
  --host-version 2.1.340 \
  --apply
```

- **Codex**：執行 `learning-scientist install --host codex ... --apply` 後，仍須於 Codex 內手動確認鉤子信任，鉤子才會啟用。
- **OpenCode**：建議先以 `opencode --version` 確認版本，再明確帶 `--host-version` 安裝，例如 `learning-scientist install --host opencode --workspace /abs/path/to/project --principal owner --host-version 2.6.7 --apply`，會在工作區寫入 `<workspace>/.opencode/plugins/learning-scientist.js` 並在工作區外寫入鉤子設定。外掛形態的版本決定順序為：（1）命令列 `--host-version` →（2）既有鉤子設定裡的 `opencodeVersion` →（3）都沒有；都沒有時，若工作區已有受管的 1.x 外掛則維持 1.x（`notes` 含 `opencode_host_version_undeclared`），否則產生 2.x（主版本 `< 2` 如 `1.19.5` 產生 1.x 外掛，主版本 `>= 2` 產生 2.x 外掛）。
  - **0.9.0 未帶版本安裝、現用 OpenCode 2.x 的使用者必讀**：0.9.0 僅產生 1.x 外掛，在 OpenCode 2.x 上鉤子無法運作。若先前未帶 `--host-version` 安裝，升級後直接不帶版本重裝會維持 1.x 外掛不變，因此重裝時**必須**帶上 `--host-version`（例如 `--host-version 2.6.7`）。`learning-scientist doctor` 僅在鉤子設定宣告了 `opencodeVersion` 且與外掛形態不一致時才回報 `opencode_plugin_api_mismatch`；未宣告版本時維持健康並提示 `opencode_host_version_undeclared`。
- **鉤子 `tagTable` 開關與升級**：新安裝會向各宿主鉤子設定寫入 `tagTable: true`；已安裝的舊設定不會自動升級，須重新執行 `learning-scientist install ... --apply`（或在鉤子設定中手動加入 `"tagTable": true`）才會啟用鉤子標籤表與積壓提示。
- **MCP 登記**：`install` 會寫入 `~/.learning-scientist/config/mcp.json` 並列印 `mcpServerCommand`，但不會自動修改宿主的 MCP 清單；請依列印出的命令手動登記（可參考 `templates/mcp/` 範本）。除非宿主會在專案目錄中啟動 MCP 服務，否則請在參數尾端追加 `"--workspace", "/abs/path/to/project"`。若你設定了 `LEARNING_SCIENTIST_HOME`，請在 MCP 服務的環境變數中設定相同的值。

## 召回、標籤表、展開與預算

- **標籤表與 `tags`**：單項 `ls_recall`，或批量中有某項沒命中時，在預算允許的情況下回應會附帶筆記本中可命中標籤的標籤表（超出時可用 `ls_tags` 翻頁）。初次查詢未命中時，模型可從標籤表中挑選合適標籤（支援跨語言）並帶 `tags` 再次呼叫 `ls_recall`。
- **一次查多項（`queries`）**：`ls_recall` 可接收最多 8 個 `{query, tags?}`，一次回傳合併後的筆記，並點名沒有命中的項目。處理一批事項前先用它。
- **展開詳情（`expand`）**：傳入 `expand` 給 `ls_recall`（或在命令列 `learning-scientist recall` 傳入 `--expand <claimKey>`）可依 `claimKey` 讀取該筆記的詳情級正文並保留信任橫幅（`expanded.status` 為 `delivered`、`limited` 或 `not_found`；該欄位只有接收結構化結果的用戶端能看到。Claude Code 只收到文字：放不下的筆記列在 `More matching notes`，不存在的鍵列在 `Not found`，列不下名稱時只寫 `+N more` 數量）。
- **預設只給便箋摘要**：每條帶 `date=`；用 `expandKeys`（最多 8 個 `claimKey`）一次讀取多條全文；只傳 `expandKeys`、不帶查詢即可。未設定 `contextBudgetBytes` 時，鉤子對非必帶筆記使用 4096 位元組軟上限。
- **有關係的筆記**：經確認的合併或取代會隱藏舊筆記（仍可展開）；未確認的以 `variant_of=` 排在旁邊；矛盾的標 `conflicts_with=`。會破壞標頭行的鍵顯示為 `rev:<revisionId>`，`expand` 可直接使用。
- **總位元組預算（`contextBudgetBytes`）**：可在 `mcp.json` 與鉤子設定中依工作區設定，鉗制於 `[0, 65536]` 位元組（硬頂 64 KB），預設為 `16384` 位元組（16 KB）。優先序為筆記 > 標籤表（至多 8192 位元組）> `Consolidation pending` 積壓提示行；超出剩餘預算的較低優先區塊會整塊省略，不會擠掉筆記。鉤子宿主例外：未設定時，非必帶筆記限制在 4096 位元組軟上限內。MCP 的 `ls_recall` 另有上限：單次呼叫回傳的文字最多 7168 位元組（設定得更小則取更小值），有筆記命中時標籤表至多 1536 位元組。命中很多時只列出部分鍵，其餘以 `(+N more)` 計數。16384 位元組的預設值用於命令列與設定項，不是單次 MCP 呼叫的回傳量。
- **唯讀命令列 `recall`**（供無 MCP 工具的鉤子宿主模型主動查詢，固定 16384 位元組預算，不彈確認、不被代理環境變數攔截）：

```sh
learning-scientist recall --workspace /abs/path/to/project --principal owner --query "release checklist"
learning-scientist recall --workspace /abs/path/to/project --principal owner --tags release,merge --expand release.checklist
```

## 上手：寫入第一條記憶

全新工作區初始為空白且未授權。第一條經確認的 `learning-scientist remember` 會同時為該工作區開通授權並寫入首條已確認規則。請確保 `--principal` 與 `learning-scientist install` 保持一致。

先空跑預覽，再於自己的互動式終端中加上 `--apply` 執行並輸入 `yes` 確認：

```sh
learning-scientist remember \
  --workspace /abs/path/to/project \
  --principal owner \
  --key release.checklist \
  --summary "合併前必須執行 lint 與單元測試。" \
  --tags release,checklist,merge,合併,檢查

learning-scientist remember \
  --workspace /abs/path/to/project \
  --principal owner \
  --key release.checklist \
  --summary "合併前必須執行 lint 與單元測試。" \
  --tags release,checklist,merge,合併,檢查 \
  --apply
```

召回靠關鍵詞比對標籤：用什麼語言提問，就要加什麼語言的標籤。上例加了 `合併`、`檢查`，問「合併前必須執行哪些檢查？」能召回；換一種完全不含這些詞的說法（如「提交程式碼之前要做什麼」）仍可能召回不到。

- 確認提示僅在真實互動式終端（`stdin` 與 `stderr` 皆為 TTY）出現；管線輸入無法完成確認。
- 在程式設計代理的 shell 中嘗試寫入會於提示前以 `agent_environment_detected` 被拒絕，請在使用者自己的終端執行。

## 審閱代理提出的提議

代理可透過 MCP `ls_propose` 提交提議（若提議標籤與既有標籤接近，回應會附帶 `similarTags` 提示以減少標籤碎片化），或透過原始內容帳本與整理流水線（`ls_raw_add` → `ls_consolidate` → `ls_consolidate_submit`）提交整理結果：`ls_raw_add` 僅儲存內容雜湊、選用指標、規範化標籤與由通道決定的來源信任等級，不儲存原文；`ls_consolidate` 依確定性聚簇回傳整理包快照（附相近筆記、至多 5 條目前可見的近期使用者矯正 `recentCorrections`、標籤表與壓力指標），它不修改任何筆記，但產生整理包時可能刷新原料指標核驗並讓過期未整理原料惰性淡出；`ls_consolidate_submit` 經八項驗算後原子占位原料並冪等寫入結果，不修改既有修訂。

- **未整理積壓提示（`Consolidation pending`）**：當未整理原料筆數或未確認筆記位元組達到門檻（預設 20 筆原料或 32768 位元組）時，`ls_recall`、`learning-scientist recall` 以及開啟 `tagTable: true` 的鉤子會在尾端以最低優先序給出 `Consolidation pending: ...` 提示（MCP/命令列同時附結構化 `pressure`），提示模型於原件仍在上下文時呼叫 `ls_consolidate`。
- **自動層寫入（預設關閉）**：可在 `mcp.json` 工作區項目中設定選用的 `autoWrite: { enabled, maxPerHour, maxPerRun }`，預設 `enabled: false`（`maxPerHour` 範圍 1..1000 預設 10，`maxPerRun` 範圍 1..10 預設 5）。開啟後，僅全部驗算通過且來源可信的 `new` 整理結果會以 `trust_tier=auto` 寫入；超出單次或滾動 60 分鐘上限的項目會自動降級為提議（`autoDemoted: "rate_limited"`）。召回中的自動層筆記一律帶有 `[AUTO / NOT USER-CONFIRMED]` 橫幅（未確認提議帶有 `[PROPOSED / UNVERIFIED]` 橫幅），不具備已確認權威，同鍵下不會覆蓋已確認筆記，也永遠不能成為 `mandatory`。
- **使用者矯正與受保護欄位**：使用 `review correct` 矯正的欄位會標記受保護並沿後續取代鏈繼承；整理提交若觸及受保護欄位，裁決為 `held`（以提議形式留存並建立 `conflicts_with` 連結待你審閱）。
- **原料保留期與淡出**：`mcp.json` 中的 `consolidation` 設定支援 `softThresholdBytes`、`rawPendingThreshold`、`maxPackageBytes` 與 `rawRetentionDays`（1..365，預設 30）；超過保留期仍未整理的 `new` 原料會在 `ls_raw_add` 與 `ls_consolidate` 時惰性淡出為 `faded`（不影響任何筆記），再次登記同內容原料會恢復為 `new`。

請在自己的互動式終端中複核自動層筆記、待看更新、開放提議、矯正欄位或撤銷整理執行（不提供任何複核/矯正/撤銷類 MCP 工具）：

```sh
# 唯讀複核摘要（自動層筆記、待看更新、開放提議數、壓力指標、近期整理執行）
learning-scientist review --workspace /abs/path/to/project
learning-scientist review --workspace /abs/path/to/project --text

# 確認自動層筆記升級為已確認，或駁回自動層筆記/待看更新
learning-scientist review confirm --workspace /abs/path/to/project --principal owner --id <auto-revision-id> --apply
learning-scientist review reject --workspace /abs/path/to/project --principal owner --id <revision-id> --reason "不適用於本專案。" --apply

# 矯正指定欄位（label|summary|conditions|detail|tags）並標記受保護
learning-scientist review correct \
  --workspace /abs/path/to/project \
  --principal owner \
  --id <revision-id> \
  --field summary \
  --text "矯正後的規則敘述。" \
  --reason "補充適用邊界。" \
  --apply

# 一鍵撤銷某次整理執行（撤回未確認的自動/提議筆記，保留已確認或已矯正的筆記，恢復原料為 new；不退還速率額度）
learning-scientist review undo --workspace /abs/path/to/project --principal owner --run <run-id> --apply

# 唯讀列出 / 確認 / 駁回開放提議
learning-scientist proposals list --workspace /abs/path/to/project
learning-scientist proposals confirm --workspace /abs/path/to/project --principal owner --id <revision-id> --summary "確認後的規則敘述。" --apply
learning-scientist proposals reject --workspace /abs/path/to/project --principal owner --id <revision-id> --reason "不適用於本專案。" --apply
```

## 撤銷工作區授權

如需停止某工作區的鉤子注入與後續寫入，可撤銷其授權（先預覽，再加 `--apply` 確認）：

```sh
learning-scientist revoke --workspace /abs/path/to/project --principal owner
learning-scientist revoke --workspace /abs/path/to/project --principal owner --apply
```

在 v0.1 中撤銷**不可恢復**；筆記本檔案仍保留於磁碟上，但鉤子與 MCP 不再對該工作區注入或寫入記憶。

## 筆記本存放位置

- **全新工作區預設外置**：首次執行 `learning-scientist remember --apply` 時會自動啟用外置儲存，將筆記本存放在 `~/.learning-scientist/workspaces/<命名空間>/`，工作區內的 `<workspace>/.learning-scientist/` 僅保留一個 `MIGRATED.json` 標記檔。
- **保留於工作區內**：對空白工作區執行 `learning-scientist remember` 時加上 `--in-workspace`，筆記本會存放在 `<workspace>/.learning-scientist`。
- **建議加入 `.gitignore`**：無論採用哪種模式，皆建議把 `.learning-scientist/` 加入專案的 `.gitignore`，避免誤提交 `MIGRATED.json` 或工作區內筆記本。
- **遷移舊的工作區內筆記本**：若筆記本已位於 `<workspace>/.learning-scientist`，可使用以下命令遷移至 `~/.learning-scientist/workspaces/`：

```sh
learning-scientist migrate --workspace /abs/path/to/project
```

## 本機唯讀頁面（`ui`）

在瀏覽器中直接檢視專案記憶、召回紀錄、待確認提議與接入健康狀態，無需呼叫任何 AI 模型：

```sh
learning-scientist ui
learning-scientist ui --port 4310 --no-open
```

- 僅監聽 `127.0.0.1`，列印附帶隨機權杖的本機網址（`http://127.0.0.1:<port>/?t=<token>`），驗證 `Host` 標頭並以 `Content-Security-Policy` 禁止外部資源；於前景執行，按 `Ctrl+C` 結束。
- **嚴格唯讀**：開啟頁面與所有 `GET` 請求不會修改筆記本、鉤子或 MCP 設定，不寫召回回執，不升級舊版筆記本結構（顯示為不可用），已撤銷授權的專案不回傳任何筆記內容。唯一可寫檔案是 `~/.learning-scientist/ui-settings.json`（透過 `PUT /api/settings` 原子寫入；在程式設計代理環境中 `PUT` 回傳 `403`；若最終序列化檔案超過 64 KiB 則回傳 `400` 且原檔案維持不變）。
- **Windows 限制**：頁面中的命令列跳脫僅適用於 POSIX shell。在 Windows（`win32`）上，介面與頁面不產生可直接執行的命令字串或「複製」按鈕（`/api/session` 回傳 `copyableCommands: false`，`pending` 與 `command` 回傳未跳脫的參數清單 `args` 且 `commands`/`command` 為 `null`，`health.hosts[].fix` 為 `null`），頁面改為分項列出參數供使用者在終端機裡自行填寫。
- **頁面檢視**：專案清單（目前目錄所在專案排第一，顯示待確認數量角標）、**召回紀錄**（最多 200 筆，顯示當時那一版摘要與省略筆數）、**筆記**（後端跨鍵名/摘要/全文/條件/標籤搜尋、單標籤篩選、摘要到全文、版本歷史、關聯與衝突、含改前改後與修改人的糾正紀錄、來源指標，以及僅組合字串不執行的「記一則」與「糾正這則」命令產生器）、**待確認**（提議支援輸入駁回原因即時產生跳脫後的終端機命令、衝突顯示筆數並可跳轉相關筆記）、**健康狀態**（單獨顯示「記憶服務設定」即 `mcp.json` 狀態；已安裝工具靠前展示並於異常時提供可複製的 `doctor` 修復命令，未安裝工具摺疊在「其他支援的接入方式」；`opencode` 依 `opencode.json` 判斷 MCP，Claude Code / Codex / AGY 不啟動子程序查詢而顯示「未檢查」並提供 `claude mcp list` 等檢視命令；在地化唯讀 `doctor`、唯讀自檢、附風險說明的唯讀「撤銷授權」命令產生器以及不含筆記正文的「匯出問題報告」），以及獨立的**設定**頁（介面語言、外觀、預設首頁、直達上次專案及召回設定）。頁面產生的 `learning-scientist` 命令會附帶目前執行程式的完整路徑（不依賴 `PATH`）。目前專案、頁籤與選取項目寫入網址列 `location.hash` 並附頂欄「重新整理」按鈕，重新整理、前進後退與多分頁互不干擾；未提交的表單草稿依專案與修訂號隔離，於切換語言與重新整理後仍會保留。
- **召回設定（`ui-settings.json`）**：可在設定頁或 `ui-settings.json` 中依全域或單一專案設定 `recallBudgetBytes`（整數 `2000`–`16000` 或 `null`；**上限只能調小**，實際預算取原本上限與設定值的較小者，各用戶端原有上限不變）與 `tagTable`（設為 `false` 時在所有召回路徑移除標籤表，`true` 或預設維持原行為，不會替原本沒有的路徑加上），以及依專案覆蓋 `projects.<id>`（專案覆蓋優先於全域，某欄位傳 `null` 即可回到全域值）。CLI `recall`、MCP `ls_recall` 與三種鉤子每次召回時直接讀取，無需重新啟動或改動宿主設定；無設定檔、檔案損壞或值非法時輸出維持不變。
- **選用顯示譯文（`display-translations.json` 與 `noteLanguages`）**：筆記正文（召回讀取的內容）一律按原樣儲存，召回從不讀取譯文。如需讓代理在提議筆記時附帶供網頁顯示的譯文，可在設定頁勾選「筆記譯文語言」（全域存於 `ui-settings.json` 的 `noteLanguages`，`"zh-CN"`、`"zh-TW"` 子集，預設 `[]`；新啟動的 MCP 程序會在 `ls_propose` 上增加選用參數 `translations`，要求英文寫 `summary` 並附帶所選語言譯文；預設為空時零額外 token）。命令列 `learning-scientist remember` 與 `learning-scientist proposals confirm` 亦支援明確傳入 `--summary-zh-CN <S>`、`--summary-zh-TW <S>`（無需先勾設定）。確認提議時若未改正文，譯文會跟到確認後的版本；用 `--summary` 改寫正文則不沿用舊譯文（可本次傳入新譯文），撤銷與糾正產生的新版本不沿用舊譯文。譯文原子寫入（不跟隨符號連結、上限 4 MiB）至筆記本目錄（`notebook.sqlite` 同層目錄）的 `display-translations.json`：

```json
{
  "schema": 1,
  "translations": {
    "zh-TW": {
      "<revisionId>": {
        "summary": "譯文摘要",
        "detail": "譯文全文"
      }
    }
  }
}
```

譯文嚴格依 `<revisionId>` 對應（缺失、損壞或版本號不符時自動忽略）；原文欄位永不變動，頁面會標示「譯文」並提供「看原文」切換；召回路徑從不讀取此檔案。

## 稽核紀錄、自檢、清理與解除安裝

- **CLI 寫入稽核紀錄（`history`）**：每次進入確認階段的寫入嘗試（包含命中代理環境 `agent_environment_detected`、無終端、拒絕確認、寫入成功與失敗）皆會於 `~/.learning-scientist/logs/cli-<命名空間>.jsonl` 追加一行最小紀錄，不含摘要、條件、標籤或駁回原因正文。唯讀檢視：

```sh
learning-scientist history --workspace /abs/path/to/project --limit 50
```

若於 `history` 發現非本人操作的寫入，請立即撤銷該工作區授權並排查後重來。

- **唯讀自檢**：

```sh
learning-scientist doctor
learning-scientist doctor --host claude-code --workspace /abs/path/to/project
```

- **稽核日誌輪轉與過期 AGY 狀態清理**（預設空跑，加 `--apply` 執行）：

```sh
learning-scientist trim
learning-scientist trim --audit-max-bytes 5242880 --agy-state-max-age-days 30 --apply
```

- **解除安裝**（預設空跑，加 `--apply` 於備份宿主設定後僅移除本工具條目並刪除對應鉤子設定；保留 `mcp.json`、日誌、狀態與筆記本資料）：

```sh
learning-scientist uninstall --host claude-code --workspace /abs/path/to/project
learning-scientist uninstall --host claude-code --workspace /abs/path/to/project --apply
```

- **資料存放位置**（預設位於 `~/.learning-scientist`，若設定 `LEARNING_SCIENTIST_HOME` 則取該路徑）：
  - `bin/`：由 `self-install` 放置的固定位置啟動腳本（Windows 為 `learning-scientist.cmd`）與 `cli.mjs`（npm JS 安裝）或單檔可執行檔
  - `config/`：各工作區鉤子設定與 `mcp.json`
  - `logs/`：最小鉤子與 CLI 稽核日誌（不含提示詞、命令、輸出與筆記正文）
  - `state/`：AGY 會話游標與指紋狀態
  - `workspaces/`：外置 SQLite 筆記本與附屬狀態檔案（`~/.learning-scientist/workspaces/`）
  - `ui-settings.json`：選用的本機頁面介面與召回設定（`language`、`theme`、`homePage`、`openLastProject`、`lastProject`、`noteLanguages`、`recallBudgetBytes`、`tagTable`、`projects`）

## 已知限制（v0.10.0）

- **OpenCode 2.x 重載或重啟後續接舊對話**：外掛重載或宿主重啟後續接舊的 OpenCode 2.x 對話時，此前投遞的筆記不會重新出現。

- **Linux 鉤子尚未用真實工具驗證**：Linux 上的宿主鉤子目前僅有自動化測試，尚未於真實 Linux 環境用真實 Claude Code、Codex 或 AGY 驗證。
- **`update` 依賴 npm 套件已發布**：`learning-scientist update` 依賴 npm 上已發布主套件 `learning-scientist`。

- **並行寫入時的短暫鎖等待報錯**：另一個程序持有筆記本寫鎖超過約 1.6 秒時，並行呼叫可能回報 `storage_unavailable` 或 `busy_exhausted`；筆記本沒有問題，重試即可。

- **以宣告的宿主版本為準**：鉤子信任安裝時透過 `--host-version` 宣告的版本，不偵測宿主升級；區間內的升級無需操作，宿主出新的主版本且不在矩陣內時請執行 `learning-scientist uninstall --apply`。
- **AGY 對話紀錄讀取**：同一對話第二輪起（第一輪僅記錄起始位置），鉤子都會從 AGY 資料目錄讀取該對話的紀錄以推進游標，即使工作區尚未授權或已撤銷授權；未授權時讀到的內容不會儲存，也不會注入。
- **安裝期間編輯宿主設定**：`install --apply` 與 `uninstall --apply` 寫入期間持有獨占鎖檔 `~/.learning-scientist/config/install.lock`，兩條這類命令不會同時寫入；後來的一條回報 `install_in_progress` 並給出鎖檔路徑。若確認沒有安裝或解除安裝正在執行（例如程序異常結束後），刪除該檔案再重新執行。寫入前還會重新讀取宿主設定，若內容已變動則回報 `host_config_changed`（重新執行即可）；任何一步失敗時，`install` 會還原它已替換的鉤子設定與 `mcp.json`（以及安裝記錄），但內容已被改動的檔案保持不動。鎖對其他程式無效：其他程式在最後一次重新讀取到替換檔案之間的短暫空窗內對宿主設定所做的修改仍可能被覆蓋；附時間戳記的備份保存的是讀取到的那個版本。
- **Codex 鉤子區塊**：`install` 管理 Codex `config.toml` 中 `# >>> learning-scientist` 與 `# <<< learning-scientist` 之間的行，重裝時會重寫；自己的鉤子請寫在該區塊之外。
- **注入的筆記為純文字**：筆記以純文字形式交給模型，提議的措辭原樣顯示並標註為提議；這種格式不是防範提示注入的安全邊界，且每條筆記帶有模型可以看到的標頭行（狀態、日期、修訂號、claimKey）；確認前請先仔細閱讀提議內容。
- **預發布版的筆記本**：預發布版本寫入的筆記本使用較舊的格式；v0.1 不改動它們：命令列、鉤子與 MCP 工具都會拒絕（命令列回報 `notebook_schema_outdated`，`doctor` 顯示 `schema_outdated`，鉤子不注入內容），也不提供自動轉換。預發布版以自訂 `--bin` 安裝的，沒有安裝記錄，因此換一個 `--bin` 重新安裝（或解除安裝）後，舊的鉤子條目會留在宿主設定中；請自行核對宿主設定並手動刪除該條目。
- **筆記本缺少 WAL 索引**：如果筆記本的 `notebook.sqlite-wal` 中有尚未合併的修改，而 `notebook.sqlite-shm` 遺失（例如只複製了部分檔案），所有入口都會拒絕，不建立或修改筆記本及其附屬檔案：命令列回報 `notebook_wal_index_missing`（`doctor` 顯示 `wal_index_missing`），鉤子與 MCP 工具回報 `notebook_wal_index_missing`，不注入內容（鉤子仍會在稽核日誌中記下拒絕原因）。`-wal` 為空或不存在時照常讀取，不產生任何檔案。復原方式：若仍有完整的筆記本檔案（`notebook.sqlite`、`-wal` 與 `-shm`），整組複製回來；否則在沒有宿主工作階段執行時，於筆記本目錄執行一次 `sqlite3 notebook.sqlite "PRAGMA wal_checkpoint(TRUNCATE);"`，再執行 `learning-scientist doctor`。
- **v0.1 中撤銷不可恢復**：目前尚無重新授權命令。若需於撤銷後重新開始，須手動刪除該工作區的筆記本目錄（`~/.learning-scientist/workspaces/<命名空間>/` 或 `<workspace>/.learning-scientist`），再重新執行 `learning-scientist remember --apply`。
- **終端確認是防護，不是沙箱**：模型可透過清除環境變數或驅動偽終端繞過代理偵測與互動確認；在無沙箱宿主中，模型也可能直接改寫 `~/.learning-scientist`（含稽核日誌）。請勿對呼叫 `learning-scientist` 的代理命令開啟自動核准，優先採用具備檔案系統沙箱的宿主設定，並定期執行 `learning-scientist history` 複查。
- **移動或重新命名工作區目錄**：工作區命名空間由規範化路徑計算取得。`mcp.json` 仍指向舊路徑時，MCP 回報 `config_invalid`；將項目改為新路徑後，使用外置儲存的工作區會因命名空間改變而回報 `migrated_store_missing`。將目錄移回原處即可復原；如果已經改過 `mcp.json` 裡的路徑，也要一併改回（v0.1 暫不提供重定位遷移命令）。
- **`mcp.json` 中存在不存在的工作區目錄**：`mcp.json` 中登記的任一工作區目錄不存在時，所有工作區的 MCP 都會回報 `config_invalid`；解決方式是從 `mcp.json` 中刪除該項目。
- **外置筆記本目錄遺失**：工作區已設為外置儲存（存在 `MIGRATED.json`）、但 `~/.learning-scientist/workspaces/` 下對應的外置筆記本目錄遺失時，MCP 回報 `migrated_store_missing`，命令列回報 `storage_unavailable`；將目錄復原即可。
- **暫不支援 Windows 鉤子**：Windows 上執行 `install --host claude-code|codex|agy` 會直接回報 `hooks_unsupported_on_windows`，請改用 `learning-scientist install --host mcp`（`uninstall`、`doctor` 與 `hook` 仍可用於清理舊條目）。Windows 11 上的 MCP 路線已用 dsh 和 opencode 實測，VS Code 設定尚未實測。
- **AGY 鉤子位置**：AGY 的 `hooks.json` 位於工作區內的 `.agents/hooks.json`，具備寫檔能力的模型有可能改寫它。
- **無沙箱宿主**：在未對 `~/.learning-scientist` 實施檔案系統隔離的宿主中，具備命令或寫檔能力的模型有可能直接改寫筆記本檔案。
- **召回依賴關鍵詞**：召回依據規範化關鍵詞標籤比對（忽略大小寫、首尾空白與 Unicode NFC/NFD 差異），不做語意理解；`API_PORT` 這類識別字會先拆成詞再比對。在 MCP 模式與開啟 `tagTable: true` 的鉤子下，回應皆會附帶可命中標籤表（MCP 的 `queries` 批量查詢各項全部命中時省略；被截斷時可呼叫 `ls_tags` 翻頁查看），代理可從標籤表中挑選合適標籤（支援跨語言）並傳入 `tags` 或 `expand` 再次呼叫 `ls_recall`（或命令列 `learning-scientist recall`）。關閉 `tagTable` 時，鉤子在沒有標籤命中時不注入內容，中文提問須為筆記加上中文標籤。
- **不感知宿主上下文視窗與壓縮臨界點**：產品不感知宿主目前上下文視窗餘量；當宿主恰處壓縮臨界點時，本工具的注入可能使其越線，且鉤子每輪注入會留在對話歷史中累積；若宿主接近壓縮門檻，建議調小設定中的 `contextBudgetBytes`。
- **MCP 通道的「使用者原話」為聲明而非核實**：透過 MCP `ls_raw_add` 以 `kind: "user_statement"` 登記的原料屬於代理聲明，而非獨立核實的使用者原始對話紀錄。
- **舊鉤子設定不會自動開啟 `tagTable`**：升級二進位不會自動改寫已安裝的舊鉤子設定；如需啟用鉤子標籤表與積壓提示，請重新執行 `learning-scientist install ... --apply`。
- **未授權狀態碼可區分**：空白工作區回報 `no_authorized_notebook`，筆記本屬於其他主體時回報 `principal_mismatch`；此區分有意保留以便本機排障診斷。
- **首次開啟 v3 筆記本可能先執行架構升級**：透過唯讀入口首次開啟既有 v3 筆記本時，程式可能在比對主體前自動將 SQLite 架構從 v3 升級到 v4（升級前會先寫備份）。
- **從升級前備份（`pre-v4`）復原**：並行首次升級 v3 筆記本時會透過獨立鎖庫 `notebook.sqlite.upgrade-lock.sqlite` 上的 `BEGIN EXCLUSIVE` 串行化（由作業系統持有並於持有者結束時自動釋放，釋放後鎖庫保留在原處，等待上限 30 秒，忽略舊版 `notebook.sqlite.upgrade.lock`），並在唯讀快照保護下將主檔與存在時的 `-wal` 備份為 `notebook.sqlite.pre-v4-<ms>`（不複製 `-shm` 索引檔）。WAL 模式下讀快照可防止複製期間被檢查點截斷日誌；DELETE 日誌模式下快照與複製位於同一程序內，無法完全排除與外部舊連線的競爭。由於應用會拒絕「有非空 `-wal` 日誌但缺少 `-shm` 索引」的檔案，復原時請先把備份主檔及 `-wal` 複製到暫存目錄並重新命名為 `notebook.sqlite`（與 `notebook.sqlite-wal`），在無宿主工作階段執行時用原生 SQLite 開啟並執行 `PRAGMA wal_checkpoint(TRUNCATE);`，再將合併後的 `notebook.sqlite` 複製回筆記本目錄。
- **整理的並行與停放邊界**：在讀取近期矯正與讀取可見筆記之間發生並行寫入時，`ls_consolidate_submit` 偶發一次 `package_stale`，重新呼叫 `ls_consolidate` 取包即可；若某個工作流被停放且其下存在已發布但未收尾的整理執行，無法自動補完，請用 `learning-scientist review undo --run <run-id> --apply` 處理。
- **整理中的少見並行邊界**：若 `review undo` 與同一份提交的重發恰好同時發生，稍早發布的筆記可能保留，需要再執行一次 `learning-scientist review undo`；兩份完全相同的 `ls_consolidate_submit` 在同一瞬間並行提交時，其中一次可能回報 `package_stale`（重發即可重放已完成結果）；早先執行中已引用的 `faded` 原料紀錄仍計作原料佔用，後續撤銷不會將其退回；長生命週期函式庫控制代碼在復原失敗後殘留於記憶體緩衝中的事件，可能使後續提交溢位，改用新控制代碼即可（CLI、MCP 與鉤子每次呼叫都會開啟新控制代碼）。
- **撤銷對已在返回途中的結果不追溯**：如果授權在最後一次檢查與結果返回之間的瞬間被撤銷，這一次已在返回途中的結果仍可能帶著當時允許的內容，下一次呼叫會被拒絕。此外，異常中斷留下的熱回滾日誌會在版本檢查前完成熱日誌回滾（與常規 SQLite 用戶端一致）；標記為目前架構版本卻缺少 v4 欄位的筆記本會保持原樣並報 `sqlite.schema_inconsistent`；WAL 升級前備份可能包含快照之後才提交的整頁資料（仍為一致的已提交副本）；同程序多執行緒下預先建立鎖檔關閉描述子時可能釋放 POSIX 鎖。

測試執行方式與測試編號說明見 [TESTS.md](TESTS.md)。

## 授權條款

本專案採用 **Apache-2.0** 授權條款，詳見 [LICENSE](LICENSE) 與 [NOTICE](NOTICE)。
