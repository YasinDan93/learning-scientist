# learning-scientist

語言：[English](README.md) | [简体中文](README.zh-CN.md) | 繁體中文

`learning-scientist` 是面向程式設計代理的本機優先專案記憶工具，支援**任意本機 stdio MCP 用戶端**（MCP 是標準協議，但目前只有 dsh 和 opencode 做過完整實測；VS Code、opencode 等設定範本見 `templates/mcp/`），並為 **Claude Code**、**Codex** 與 **Antigravity（AGY）** 提供鉤子適配。

它會將已核實的專案規則、決策紀錄、執行回執與錯題筆記儲存在本機目錄中（預設外置路徑與工作區內選項詳見下方「筆記本存放位置」一節），透過本機 stdio MCP 服務或薄宿主鉤子按需提供專案記憶。

## 平台支援

| 平台 | CLI 與 MCP | 宿主鉤子 | 單檔二進位狀態 |
|---|---|---|---|
| macOS | 支援 | 支援（Claude Code、Codex、AGY） | `darwin-arm64` 已本機驗證；`darwin-x64` 為交叉編譯 |
| Linux | 支援 | 支援（Claude Code、Codex、AGY） | `linux-x64`、`linux-arm64` 二進位未經真機驗證 |
| Windows | 支援（`install --host mcp`） | 暫不支援 Windows 鉤子（`hooks_unsupported_on_windows`） | Windows 11 上的 MCP 路線已用 dsh 和 opencode 實測；VS Code 設定尚未實測 |

## 兩種用法

- **MCP 模式（macOS、Linux、Windows）**：適用於任意本機 stdio MCP 用戶端（如 dsh、VS Code、opencode）。MCP 模式下模型**不會自動召回**記憶，請參考 `templates/mcp/rules.md` 在用戶端或專案規則中指示模型於任務開始時呼叫 `ls_recall`、需要沉澱提議時呼叫 `ls_propose`。
- **鉤子模式（macOS、Linux）**：為 **Claude Code**、**Codex** 或 **Antigravity（AGY）** 安裝薄鉤子，在對話輪次中自動按需注入專案記憶並記錄命令執行回執。

## 隱私與信任邊界

- **僅在本機執行**：所有儲存、檢索、校驗與注入皆在本機完成，不上傳任何內容。
- **預設不讀取**：未授權的空白工作區不會被鉤子、`doctor` 或 `proposals list` 自動讀取或開通。
- **AGY 例外**：為某個工作區安裝 AGY 鉤子後，即使該工作區是空白的或已撤銷授權，鉤子在同一對話的第二輪起每輪都會從 AGY 資料目錄讀取目前對話的紀錄；未授權期間讀到的內容不會儲存、不會注入，之後授權了也不會補收（詳見[已知限制](#已知限制v013)）。
- **須由使用者主動授權資料夾**：必須由使用者透過確認後的首條 `learning-scientist remember` 明確授權工作區，才會寫入或注入記憶。
- **零遙測**：不發起背景網路連線，也不觸發外部模型呼叫。

## 支援的宿主與相容版本區間（鉤子模式）

鉤子會將你**在安裝時宣告的宿主版本**（`--host-version`）與下表相容區間核對，**不偵測**實際執行中的宿主版本。升級宿主後，請以新版本號重新執行 `learning-scientist install`；若新版本不在相容區間內，`install` 會拒絕安裝，此時請對該宿主執行 `learning-scientist uninstall --apply`，直到新版矩陣支援為止。否則鉤子會繼續在新版宿主下運作。

| 宿主 | 矩陣修訂號 | 相容區間 | 已實測版本 |
|---|---|---|---|
| Claude Code | `claude-code-matrix-2026-12-10-v2` | `>= 2.1.340` 且 `< 3.0.0` | `2.1.340` |
| Codex CLI | `codex-cli-matrix-2026-12-10-v2` | `>= 0.174.0-alpha.17` 且 `< 0.175.0`（後綴僅接受 `-alpha.N`） | `0.174.0-alpha.17` |
| Antigravity（AGY） | `agy-matrix-2026-12-10-v2` | `>= 1.4.10` 且 `< 2.0.0`，或 `>= 2.39.0` 且 `< 3.0.0` | `1.4.10`、`2.39.0` |

可隨時檢視內建版本矩陣：

```sh
learning-scientist --version
```

## 安裝

1. 下載對應平台的單檔二進位（`darwin-arm64`、`darwin-x64`、`linux-x64`、`linux-arm64` 或 `windows-x64`），放置於：
   - macOS / Linux：`~/.learning-scientist/bin/learning-scientist`（賦予可執行權限 `chmod +x`）
   - Windows：`%USERPROFILE%\.learning-scientist\bin\learning-scientist.exe`
   - 將 `~/.learning-scientist/bin` 加入 `PATH`（例如 `export PATH="$HOME/.learning-scientist/bin:$PATH"`），或以完整路徑呼叫；下文範例假定它已在 `PATH` 中。
   - 從原始碼執行：Bun `>= 1.3.14`（`bun src/learning-scientist/cli/main.ts ...`）或 Node.js `>= 22.18`（`node src/learning-scientist/cli/main.ts ...`）；不支援透過 npm 安裝。
   - 自行建置：執行 `bun run build`，產物會寫入原始碼目錄旁的 `../learning-scientist-dist/`。

### 方式一：僅 MCP 模式安裝（macOS、Linux、Windows）

使用 `learning-scientist install --host mcp` 僅登記 `mcp.json` 並輸出可直接貼上的用戶端設定（`mcpServers`、`vscode`、`opencode`），不讀寫任何宿主鉤子設定：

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

2. 將輸出的 `clientConfigs` 中對應片段（`mcpServers`、`vscode` 或 `opencode`）貼到用戶端設定中，並依 `templates/mcp/rules.md` 設定召回提示。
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
- **MCP 登記**：`install` 會寫入 `~/.learning-scientist/config/mcp.json` 並列印 `mcpServerCommand`，但不會自動修改宿主的 MCP 清單；請依列印出的命令手動登記（可參考 `templates/mcp/` 範本）。除非宿主會在專案目錄中啟動 MCP 服務，否則請在參數尾端追加 `"--workspace", "/abs/path/to/project"`。若你設定了 `LEARNING_SCIENTIST_HOME`，請在 MCP 服務的環境變數中設定相同的值。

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

代理提交的提議（例如透過 MCP `ls_propose` 寫入）始終維持未核實狀態，不會被自動提升。請於使用者終端檢視並決定開放提議：

```sh
# 唯讀列出目前開放提議
learning-scientist proposals list --workspace /abs/path/to/project

# 確認提議（可用 --summary 改寫最終生效的措辭）
learning-scientist proposals confirm \
  --workspace /abs/path/to/project \
  --principal owner \
  --id <revision-id> \
  --summary "確認後的規則敘述。" \
  --apply

# 駁回提議並記錄原因
learning-scientist proposals reject \
  --workspace /abs/path/to/project \
  --principal owner \
  --id <revision-id> \
  --reason "不適用於本專案。" \
  --apply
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
  - `config/`：各工作區鉤子設定與 `mcp.json`
  - `logs/`：最小鉤子與 CLI 稽核日誌（不含提示詞、命令、輸出與筆記正文）
  - `state/`：AGY 會話游標與指紋狀態
  - `workspaces/`：外置 SQLite 筆記本與附屬狀態檔案（`~/.learning-scientist/workspaces/`）

## 已知限制（v0.1.3）

- **並行寫入時的短暫鎖等待報錯**：另一個程序持有筆記本寫鎖超過約 1.6 秒時，並行呼叫可能回報 `storage_unavailable` 或 `busy_exhausted`；筆記本沒有問題，重試即可。

- **以宣告的宿主版本為準**：鉤子信任安裝時透過 `--host-version` 宣告的版本，不偵測宿主升級；升級後請重新執行 `learning-scientist install`，新版本不在矩陣內時請執行 `learning-scientist uninstall --apply`。
- **AGY 對話紀錄讀取**：同一對話第二輪起（第一輪僅記錄起始位置），鉤子都會從 AGY 資料目錄讀取該對話的紀錄以推進游標，即使工作區尚未授權或已撤銷授權；未授權時讀到的內容不會儲存，也不會注入。
- **安裝期間編輯宿主設定**：`install --apply` 與 `uninstall --apply` 寫入期間持有獨占鎖檔 `~/.learning-scientist/config/install.lock`，兩條這類命令不會同時寫入；後來的一條回報 `install_in_progress` 並給出鎖檔路徑。若確認沒有安裝或解除安裝正在執行（例如程序異常結束後），刪除該檔案再重新執行。寫入前還會重新讀取宿主設定，若內容已變動則回報 `host_config_changed`（重新執行即可）；任何一步失敗時，`install` 會還原它已替換的鉤子設定與 `mcp.json`（以及安裝記錄），但內容已被改動的檔案保持不動。鎖對其他程式無效：其他程式在最後一次重新讀取到替換檔案之間的短暫空窗內對宿主設定所做的修改仍可能被覆蓋；附時間戳記的備份保存的是讀取到的那個版本。
- **Codex 鉤子區塊**：`install` 管理 Codex `config.toml` 中 `# >>> learning-scientist` 與 `# <<< learning-scientist` 之間的行；在這段內新增的內容，重裝時會被取代、解除安裝時會被刪除。
- **注入的筆記為純文字**：筆記以純文字形式交給模型，提議的措辭原樣顯示並標註為提議；這種格式不是防範提示注入的安全邊界，且注入文字中帶有模型可以看到的內部中繼資料行；確認前請先仔細閱讀提議內容。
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
- **召回依賴關鍵詞**：召回依據關鍵詞標籤比對，不做語意理解。用中文提問時請為筆記加上中文標籤；提問中不含任何既有關鍵詞時會召回不到。

測試執行方式與測試編號說明見 [TESTS.md](TESTS.md)。

## 授權條款

本專案採用 **Apache-2.0** 授權條款，詳見 [LICENSE](LICENSE) 與 [NOTICE](NOTICE)。
