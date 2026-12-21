// 0.6.0 self-contained single-file UI page HTML (embedded as TS string for single-binary builds).
// Security invariants:
// - Zero external resources or URLs.
// - All dynamic text rendered strictly via textContent (never raw HTML markup injection).
// - Trilingual UI strings (zh-CN, zh-TW, en); note text is never modified.

export const UI_PAGE_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>learning-scientist</title>
<style>
:root{color-scheme:light;--bg:#f7f7f5;--card:#fff;--ink:#1c1c1a;--dim:#6b6b66;--line:#e3e3de;--acc:#2f5d50;--warn:#8a5a00;--bad:#a1352b;--soft:#efefea}
@media (prefers-color-scheme:dark){:root:not([data-theme=light]){color-scheme:dark;--bg:#161615;--card:#1f1f1d;--ink:#ecece7;--dim:#9a9a93;--line:#33332f;--acc:#86c2ae;--warn:#e0b25c;--bad:#e07a72;--soft:#282825}}
:root[data-theme=dark]{color-scheme:dark;--bg:#161615;--card:#1f1f1d;--ink:#ecece7;--dim:#9a9a93;--line:#33332f;--acc:#86c2ae;--warn:#e0b25c;--bad:#e07a72;--soft:#282825}
*{box-sizing:border-box}[hidden]{display:none!important}
:focus-visible{outline:2px solid var(--acc);outline-offset:2px}
body{margin:0;background:var(--bg);color:var(--ink);font:14px/1.6 system-ui,-apple-system,sans-serif}
header{border-bottom:1px solid var(--line);background:var(--bg);position:sticky;top:0;z-index:10}
.header-inner{display:flex;gap:10px;align-items:center;flex-wrap:wrap;padding:12px 20px;max-width:1800px;margin:0 auto}
.brand{font-weight:700;font-size:15px;border:0;background:none;color:var(--ink);cursor:pointer;padding:2px 4px 2px 0;font-family:inherit}
select,button,input,textarea{font:inherit;color:var(--ink);background:var(--card);border:1px solid var(--line);border-radius:6px;padding:4px 9px}
input[type=checkbox]{padding:0;width:auto;vertical-align:middle}
.check-opt{display:inline-flex;align-items:center;gap:6px;font-weight:400!important;cursor:pointer}
textarea{resize:vertical;min-height:64px;width:100%}
button{cursor:pointer}
button:hover{border-color:var(--acc)}
button:disabled{opacity:0.5;cursor:not-allowed}
button:disabled:hover{border-color:var(--line)}
#proj{max-width:240px;min-width:0;overflow:hidden;text-overflow:ellipsis}
nav{display:flex;gap:4px;flex-wrap:wrap}
nav button,.nav-btn{border:1px solid transparent;background:none;color:var(--dim);padding:4px 9px;border-radius:6px;font-weight:600;display:inline-flex;align-items:center;gap:5px}
nav button[aria-current=true],.nav-btn[aria-current=true]{color:var(--acc);background:var(--card);border-color:var(--line)}
.end{margin-left:auto;display:flex;gap:8px;align-items:center;flex-wrap:wrap}
main{display:grid;grid-template-columns:clamp(280px,35vw,360px) minmax(0,1fr);gap:16px;padding:20px;max-width:1800px;margin:0 auto;align-items:start}
@media (min-width:1024px){
  main{grid-template-columns:clamp(360px,30vw,520px) minmax(0,1fr)}
}
@media (min-width:761px){
  main.layout-notes #detail{position:sticky;top:68px;max-height:calc(100vh - 88px);overflow-y:auto}
}
@media(max-width:760px){
  main{grid-template-columns:1fr;padding:14px}
  .header-inner{padding:10px 14px}
  #proj{max-width:100%}
  .mobile-back-btn{display:inline-flex}
}
.full-span{grid-column:1 / -1}
.mobile-back-btn{display:none;margin-bottom:10px;align-items:center;gap:4px}
.card{background:var(--card);color:var(--ink);border:1px solid var(--line);border-radius:10px;padding:12px 14px;margin-bottom:10px}
.card-title{font-size:16px;font-weight:700;line-height:1.4;margin:0}
.pick{cursor:pointer;display:block;width:100%;text-align:left}
.pick[aria-selected=true]{border-color:var(--acc);box-shadow:0 0 0 1px var(--acc)}
#pick{max-width:640px;margin:auto;padding:20px}
#pick .title{font-weight:700;margin-bottom:12px;font-size:17px}
small,.dim{color:var(--dim)}
.warn{color:var(--warn)}
.bad{color:var(--bad)}
.ok{color:var(--acc)}
code,pre{font:12px/1.5 ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;background:var(--bg);border-radius:4px}
code{padding:2px 5px;overflow-wrap:break-word}
pre{padding:8px 10px;margin:6px 0;white-space:pre-wrap;word-break:normal;overflow-wrap:anywhere;max-width:100%;border:1px solid var(--line)}
.source-code{display:inline-block;max-width:100%;overflow-x:auto;white-space:pre;vertical-align:middle}
.tag{display:inline-block;font-size:12px;border:1px solid var(--line);border-radius:99px;padding:1px 9px;margin:2px 4px 2px 0;color:var(--dim);background:var(--card);text-decoration:none}
.tag.active{border-color:var(--acc);color:var(--acc);font-weight:600}
.pill{display:inline-block;font-size:11px;padding:1px 7px;border-radius:99px;background:var(--soft);color:var(--dim);margin-left:6px;vertical-align:middle}
.pill.ok{color:var(--acc)}.pill.warn{color:var(--warn)}.pill.bad{color:var(--bad)}
.tab-badge{display:inline-block;min-width:18px;padding:0 5px;font-size:11px;line-height:17px;text-align:center;border-radius:99px;background:var(--warn);color:var(--bg);font-weight:700}
.status-dot{display:inline-block;width:8px;height:8px;border-radius:50%;background:var(--bad)}
.row{display:flex;gap:8px;align-items:center;flex-wrap:wrap}
.between{display:flex;justify-content:space-between;align-items:center;gap:8px;flex-wrap:wrap}
.bar{margin-bottom:10px;display:flex;flex-direction:column;gap:8px}
.search-row{display:flex;gap:8px;align-items:center}
.search{flex:1;min-width:0;padding:6px 10px}
.sec-title{font-size:12px;font-weight:600;color:var(--dim);margin:14px 0 6px;text-transform:none}
.body-text{white-space:pre-wrap;word-break:break-word;margin:8px 0;max-width:90ch}
.prose,#detail p{max-width:90ch}
.link-btn{border:0;background:none;color:var(--acc);padding:0;text-decoration:underline;font-size:inherit}
.primary{background:var(--acc);color:var(--bg);border-color:var(--acc);font-weight:600}
.primary:disabled:hover{border-color:var(--acc)}
.secondary{background:var(--card);color:var(--ink);border:1px solid var(--line);font-weight:500}
.cmd-row{display:flex;gap:8px;align-items:flex-start;margin-top:6px}
.cmd-row pre{flex:1;min-width:0;margin:0}
.cmd-row button{flex-shrink:0}
.args-box{border:1px solid var(--line);border-radius:8px;padding:10px 12px;background:var(--bg);margin-top:6px}
.args-box .kv{margin-top:6px}
.args-box code{white-space:pre-wrap;word-break:normal;overflow-wrap:anywhere}
.arg-stack{display:flex;flex-direction:column;gap:4px;align-items:flex-start}
.kv{display:grid;grid-template-columns:130px 1fr;gap:4px 10px;font-size:13px}
.field{display:flex;flex-direction:column;gap:4px;margin-bottom:10px}
.field label{font-weight:600;font-size:13px}
#detail .field input,#detail .field textarea,#detail .field select{max-width:90ch}
.diff-line{font-size:13px;padding:4px 0;border-bottom:1px dashed var(--line)}
.diff-line:last-child{border-bottom:0}
.banner{padding:10px 12px;border-radius:8px;border:1px solid var(--line);border-left:4px solid var(--line);background:var(--soft);margin-bottom:12px;font-size:13px}
.banner.warn{border-color:var(--warn);border-left:4px solid var(--warn)}
.banner.bad{border-color:var(--bad);border-left:4px solid var(--bad)}
.banner.ok{border-color:var(--acc);border-left:4px solid var(--acc)}
.collapsible{border:1px solid var(--line);border-radius:10px;padding:8px 12px;background:var(--card);margin-bottom:10px}
.collapsible summary{cursor:pointer;font-weight:600;color:var(--dim);padding:2px 0}
.collapsible .card{margin-top:8px;margin-bottom:0}
.inline-form{border:1px solid var(--line);border-radius:8px;padding:12px;background:var(--soft);margin-top:8px;margin-bottom:10px}
</style>
</head>
<body>
<header>
  <div class="header-inner">
    <button id="brand" class="brand" type="button">learning-scientist</button>
    <select id="proj" hidden></select>
    <nav id="nav" hidden></nav>
    <div class="end">
      <button id="refreshBtn" class="nav-btn" type="button"></button>
      <button id="settingsBtn" class="nav-btn" type="button"></button>
      <select id="lang"></select>
      <select id="theme"></select>
    </div>
  </div>
</header>
<div id="pick" hidden></div>
<main id="main" hidden>
  <div id="statusBanner" class="full-span" hidden></div>
  <section id="list"></section>
  <section id="detail"></section>
</main>
<script>
(() => {
  const T = {
    sys: ["跟随系统", "跟隨系統", "System"],
    light: ["浅色", "淺色", "Light"],
    dark: ["深色", "深色", "Dark"],
    lang: ["语言", "語言", "Language"],
    theme: ["外观", "外觀", "Appearance"],
    refresh: ["刷新", "重新整理", "Refresh"],
    choose: ["选择项目", "選擇專案", "Choose a project"],
    switchProj: ["切换项目…", "切換專案…", "Switch project…"],
    noProjects: ["尚未发现已配置或已授权的项目。", "尚未發現已設定或已授權的專案。", "No configured or authorized projects found yet."],
    currentDir: ["当前目录", "目前目錄", "Current dir"],
    notesN: ["条笔记", "則筆記", "notes"],
    noteOne: ["条笔记", "則筆記", "note"],
    noActivity: ["暂无活动", "暫無活動", "No activity"],
    today: ["今天", "今天", "Today"],
    yest: ["昨天", "昨天", "Yesterday"],
    records: ["召回记录", "召回紀錄", "Recalls"],
    notes: ["笔记", "筆記", "Notes"],
    pending: ["待确认", "待確認", "Pending"],
    health: ["健康", "健康狀態", "Health"],
    settings: ["设置", "設定", "Settings"],
    backBtn: ["← 返回", "← 返回", "← Back"],
    backToList: ["← 返回列表", "← 返回清單", "← Back to list"],
    noMatch: ["没有匹配的笔记", "沒有符合的筆記", "No matching notes"],
    noRecords: ["暂无召回记录。", "暫無召回紀錄。", "No recall records yet."],
    noNotes: ["暂无有效笔记", "暫無有效筆記", "No active notes yet"],
    noFilteredNotes: ["没有符合当前筛选条件的笔记", "沒有符合目前篩選條件的筆記", "No notes match the current filter"],
    clearFilters: ["清除筛选", "清除篩選", "Clear filters"],
    noPending: ["暂无待确认提议或冲突。", "暫無待確認提議或衝突。", "No pending proposals or conflicts."],
    searchPlaceholder: ["按关键词、键名、条件或标签筛选…", "按關鍵詞、鍵名、條件或標籤篩選…", "Filter by keyword, key, condition, or tag…"],
    allFilter: ["全部", "全部", "All"],
    hookSuffix: ["钩子", "鉤子", "hook"],
    viaCli: ["命令行", "命令列", "CLI"],
    viaMcp: ["MCP", "MCP", "MCP"],
    viaUnknown: ["未知来源", "未知來源", "Unknown"],
    confirmed: ["已确认", "已確認", "Confirmed"],
    autoTier: ["自动写入（未确认）", "自動寫入（未確認）", "Auto (unconfirmed)"],
    proposedTier: ["提议（未确认）", "提議（未確認）", "Proposed (unconfirmed)"],
    disputed: ["有争议", "有爭議", "Disputed"],
    providedTimes: ["已提供", "已提供", "Provided"],
    timesUnit: ["次", "次", "times"],
    timeOne: ["次", "次", "time"],
    viewCurrentNote: ["查看当前笔记", "檢視目前筆記", "Open current note"],
    viewRelatedNote: ["查看相关笔记", "檢視相關筆記", "Open related note"],
    trBadge: ["译文", "譯文", "Translation"],
    showOrig: ["看原文", "看原文", "Show original"],
    showTr: ["看译文", "看譯文", "Show translation"],
    conditionsTitle: ["适用条件", "適用條件", "Conditions"],
    detailTitle: ["全文", "全文", "Detail"],
    historyTitle: ["版本历史", "版本歷史", "Version history"],
    curVer: ["当前版本", "目前版本", "current"],
    oldVer: ["已被替换", "已被取代", "replaced"],
    linksTitle: ["关联与冲突", "關聯與衝突", "Links & conflicts"],
    correctionsTitle: ["纠正记录", "糾正紀錄", "Corrections"],
    sourcesTitle: ["来源", "來源", "Sources"],
    proposalLabel: ["提议", "提議", "Proposal"],
    conflictLabel: ["冲突", "衝突", "Conflict"],
    confirmInTerm: ["确认或驳回需要在终端里完成。", "確認或駁回需要在終端機完成。", "Confirm or reject in your terminal."],
    confirmCmd: ["确认命令", "確認命令", "Confirm command"],
    confirmArgsTitle: ["确认参数", "確認參數", "Confirm arguments"],
    confirmCmdHint: ["在终端执行后生效。", "在終端機執行後生效。", "Takes effect after running in your terminal."],
    rejectCmd: ["驳回命令", "駁回命令", "Reject command"],
    rejectArgsTitle: ["驳回参数", "駁回參數", "Reject arguments"],
    rejectReasonLabel: ["驳回原因", "駁回原因", "Reject reason"],
    rejectReasonPh: ["输入驳回原因", "輸入駁回原因", "Enter reject reason"],
    rejectReasonHint: ["不用保存，下面的命令会随输入更新；复制到终端执行后才生效。", "不用儲存，下面的命令會隨輸入更新；複製到終端機執行後才生效。", "No need to save — the command below updates as you type; copy and run it in your terminal to take effect."],
    rejectReasonHintWin: ["不用保存，下面的参数会随输入更新；请在终端里按下列参数自行填写执行后才生效。", "不用儲存，下面的參數會隨輸入更新；請在終端機裡依下列參數自行填寫執行後才生效。", "No need to save — the arguments below update as you type; enter and run them in your terminal to take effect."],
    copyRejectCmd: ["复制驳回命令", "複製駁回命令", "Copy reject command"],
    copy: ["复制", "複製", "Copy"],
    copied: ["已复制", "已複製", "Copied"],
    winNoCopyCmdNotice: ["Windows 暂不生成可复制命令，请在终端里按下列参数自行填写", "Windows 暫不產生可複製命令，請在終端機裡依下列參數自行填寫", "Copyable commands are not generated on Windows; enter the following arguments manually in your terminal."],
    argProgram: ["程序", "程式", "Program"],
    argSubcommand: ["子命令", "子命令", "Subcommand"],
    argFlag: ["开关", "開關", "Flag"],
    statusOk: ["正常", "正常", "OK"],
    statusBlank: ["未授权（空白）", "未授權（空白）", "Blank (unauthorized)"],
    statusRevoked: ["已撤销授权", "已撤銷授權", "Revoked"],
    statusUnavailable: ["不可用", "不可用", "Unavailable"],
    revokedBanner: ["该项目授权已撤销，不显示任何笔记内容。", "該專案授權已撤銷，不顯示任何筆記內容。", "Authorization for this project is revoked. No note content is shown."],
    blankBanner: ["该项目尚未授权，暂无笔记内容。", "該專案尚未授權，暫無筆記內容。", "This project is not authorized yet."],
    unavailBanner: ["该项目笔记库不可用（可能是旧版结构或文件异常），本页面不会修改或升级它。", "該專案筆記本不可用（可能是舊版結構或檔案異常），本頁面不會修改或升級它。", "This notebook is unavailable (outdated schema or unreadable). This page will not modify or upgrade it."],
    selfcheckTitle: ["笔记库自检", "筆記本自檢", "Notebook self-check"],
    selfcheckOk: ["笔记库可读（未调模型、未写回执）", "筆記本可讀（未呼叫模型、未寫回執）", "Notebook readable (no model call, no receipt written)"],
    selfcheckFail: ["笔记库当前不可读", "筆記本目前不可讀", "Notebook is currently not readable"],
    serverConfigTitle: ["记忆服务配置", "記憶服務設定", "Memory server config"],
    serverConfigYes: ["已包含本项目", "已包含此專案", "Includes this project"],
    serverConfigNo: ["未包含本项目", "未包含此專案", "Not included"],
    serverConfigDesc: ["检查 ~/.learning-scientist/config/mcp.json 是否登记了本项目；这不代表单个编程工具已完成 MCP 登记。", "檢查 ~/.learning-scientist/config/mcp.json 是否登記了此專案；這不代表單一程式設計工具已完成 MCP 登記。", "Checks whether this project is listed in ~/.learning-scientist/config/mcp.json; it does not verify per-tool MCP registration."],
    otherIntegrations: ["其他支持的接入方式", "其他支援的接入方式", "Other supported integrations"],
    needsFixBadge: ["需要检查", "需要檢查", "Needs check"],
    fixCmdTitle: ["诊断 / 修复命令", "診斷 / 修復命令", "Diagnostic / fix command"],
    exportReport: ["导出问题报告", "匯出問題報告", "Export issue report"],
    exported: ["已导出", "已匯出", "Exported"],
    hooksOn: ["钩子已装", "鉤子已裝", "Hooks on"],
    hooksOff: ["无钩子", "無鉤子", "No hooks"],
    mcpOn: ["MCP 已登记", "MCP 已登記", "MCP registered"],
    mcpOff: ["MCP 未登记", "MCP 未登記", "MCP not registered"],
    mcpUnchecked: ["MCP 未检查", "MCP 未檢查", "MCP unchecked"],
    mcpStatusTitle: ["MCP 登记状态", "MCP 登記狀態", "MCP registration"],
    mcpUncheckedDetail: ["未检查（本页面不起子进程查询工具配置）。可在终端运行以下命令自行查看：", "未檢查（本頁面不啟動子程序查詢工具設定）。可在終端機執行以下命令自行檢視：", "Unchecked (this page does not run subprocesses to query tool configs). Check in your terminal with:"],
    mcpUncheckedDetailWin: ["未检查（本页面不起子进程查询工具配置）。可在终端按下列参数自行查看：", "未檢查（本頁面不啟動子程序查詢工具設定）。可在終端機依下列參數自行檢視：", "Unchecked (this page does not run subprocesses to query tool configs). Check in your terminal with these arguments:"],
    mcpCheckCmd: ["查看命令", "檢視命令", "Check command"],
    mcpCheckArgsTitle: ["查看参数", "檢視參數", "Check arguments"],
    mcpOpencodeDetail: ["按项目目录中的 opencode.json 判断。", "依專案目錄中的 opencode.json 判斷。", "Determined from opencode.json in the project directory."],
    rulesOn: ["规则已加", "規則已加", "Rules added"],
    rulesOff: ["无规则块", "無規則區塊", "No rules block"],
    lastDelivery: ["最近提供", "最近提供", "Last delivery"],
    never: ["从未", "從未", "Never"],
    doctorTitle: ["诊断详情", "診斷詳情", "Doctor details"],
    statusField: ["状态", "狀態", "Status"],
    noteCountField: ["笔记数量", "筆記數量", "Note count"],
    docConfigValid: ["配置文件有效", "設定檔有效", "Config valid"],
    docHostVersion: ["声明的宿主版本", "宣告的宿主版本", "Declared host version"],
    docVersionSupported: ["版本兼容", "版本相容", "Version supported"],
    docRegistered: ["钩子已登记", "鉤子已登記", "Hook registered"],
    docBinary: ["程序文件", "程式檔案", "Binary"],
    docAuthorization: ["工作区授权", "工作區授權", "Workspace authorization"],
    yesVal: ["是", "是", "Yes"],
    noVal: ["否", "否", "No"],
    binOk: ["正常", "正常", "OK"],
    binMissing: ["缺失", "遺失", "Missing"],
    binNotExec: ["不可执行", "不可執行", "Not executable"],
    valUnknown: ["未知", "未知", "Unknown"],
    authMismatch: ["主体不匹配", "主體不符", "Principal mismatch"],
    authOutdated: ["旧版结构", "舊版結構", "Schema outdated"],
    authWalMissing: ["缺少 WAL 索引", "缺少 WAL 索引", "WAL index missing"],
    refusalsTitle: ["近期钩子拒绝记录", "近期鉤子拒絕紀錄", "Recent hook refusals"],
    noDoctorEntry: ["该工具未安装此项目的钩子配置。", "該工具未安裝此專案的鉤子設定。", "No hook config installed for this host in this project."],
    sHome: ["打开时的首页", "開啟時的首頁", "Start page"],
    sLast: ["启动时直接打开上次项目", "啟動時直接開啟上次專案", "Reopen last project on start"],
    sLastProject: ["上次记录的项目", "上次紀錄的專案", "Saved last project"],
    sNoteLanguages: ["笔记译文语言", "筆記譯文語言", "Note translation languages"],
    sNoteLanguagesHint: ["默认只记英文。勾选后，代理在提议新笔记时会附带所选语言的译文供网页查看（召回不读译文；新启动的 MCP 进程生效）。", "預設只記英文。勾選後，代理在提議新筆記時會附帶所選語言的譯文供網頁檢視（召回不讀譯文；新啟動的 MCP 程序生效）。", "Notes are recorded in English by default. When checked, agents provide translations in these languages for web display (recall never reads translations; applies to newly started MCP processes)."],
    recallSettingsTitle: ["召回设置", "召回設定", "Recall settings"],
    budgetTightenNote: ["上限只能调小：实际召回预算取各工具原本上限与此处设置值的较小者（整数 2000–16000 字节；留空表示跟随默认上限）。", "上限只能調小：實際召回預算取各工具原本上限與此處設定值的較小者（整數 2000–16000 位元組；留空表示跟隨預設上限）。", "Cap can only tighten: the effective recall budget is the smaller of each tool's existing limit and this value (integer 2000–16000 bytes; leave empty for default)."],
    sRecallBudget: ["召回预算上限（字节）", "召回預算上限（位元組）", "Recall budget cap (bytes)"],
    sRecallBudgetPh: ["默认（不额外收紧）", "預設（不額外收緊）", "Default (no extra cap)"],
    sTagTable: ["召回附带标签表", "召回附帶標籤表", "Include tag table in recall"],
    projectOverridesTitle: ["按项目覆盖", "依專案覆蓋", "Per-project overrides"],
    selectOverrideProject: ["选择项目", "選擇專案", "Project"],
    projBudgetLabel: ["本项目召回预算上限（字节）", "此專案召回預算上限（位元組）", "Project recall budget cap (bytes)"],
    projTagTableLabel: ["本项目标签表", "此專案標籤表", "Project tag table"],
    inheritGlobal: ["跟随全局", "跟隨全域", "Use global"],
    defaultVal: ["默认", "預設", "Default"],
    bytesUnit: ["字节", "位元組", "bytes"],
    budgetInvalidErr: ["召回预算上限必须是 2000 到 16000 之间的整数，或留空。", "召回預算上限必須是 2000 到 16000 之間的整數，或留空。", "Recall budget cap must be an integer between 2000 and 16000, or empty."],
    off: ["关闭", "關閉", "Off"],
    on: ["开启", "開啟", "On"],
    save: ["保存设置", "儲存設定", "Save settings"],
    reset: ["还原", "還原", "Reset"],
    saved: ["已保存", "已儲存", "Saved"],
    noChanges: ["当前没有未保存的改动。", "目前沒有未儲存的變動。", "No unsaved changes."],
    settingsRefreshUnsaved: ["有未保存的改动，当前显示的值可能已被别处更新；请先保存或还原再刷新。", "有未儲存的變動，目前顯示的值可能已被別處更新；請先儲存或還原再重新整理。", "You have unsaved changes; values shown here may have been updated elsewhere. Save or reset before refreshing."],
    diffTitle: ["即将保存的改动", "即將儲存的變動", "Pending changes"],
    settingsNote: ["仅修改 ~/.learning-scientist/ui-settings.json，不改动笔记库或任何工具配置；召回设置在下次召回时立即生效。", "僅修改 ~/.learning-scientist/ui-settings.json，不改動筆記本或任何工具設定；召回設定將於下次召回時立即生效。", "Only updates ~/.learning-scientist/ui-settings.json; notebooks and host configs are never modified. Recall settings take effect on the next recall."],
    agentNotice: ["当前处于代理环境中：设置改动仅在本次页面生效，不写入磁盘。", "目前處於代理環境中：設定變動僅在本次頁面生效，不寫入磁碟。", "Running inside an agent environment: setting changes apply only to this page session and are not saved to disk."],
    loading: ["加载中…", "載入中…", "Loading…"],
    loadError: ["加载失败", "載入失敗", "Load failed"],
    noneVal: ["无", "無", "None"],
    reasonLabel: ["原因", "原因", "Reason"],
    fieldLabel: ["字段", "欄位", "Field"],
    updatedLabel: ["更新于", "更新於", "Updated"],
    correctedByLabel: ["修改人", "修改人", "By"],
    origTextLabel: ["改前", "改前", "Before"],
    newTextLabel: ["改后", "改後", "After"],
    linkDerivedFrom: ["派生自", "派生自", "Derived from"],
    linkSupersedes: ["替代", "取代", "Supersedes"],
    linkMergedFrom: ["合并自", "合併自", "Merged from"],
    linkConflictsWith: ["冲突", "衝突", "Conflicts with"],
    srcChat: ["对话", "對話", "Chat"],
    srcCode: ["代码", "程式碼", "Code"],
    srcDocument: ["文档", "文件", "Document"],
    srcLocalWitness: ["本地实证", "本地實證", "Local witness"],
    srcToolResult: ["工具结果", "工具結果", "Tool result"],
    fieldLblLabel: ["标题", "標題", "Label"],
    fieldLblSummary: ["摘要", "摘要", "Summary"],
    fieldLblConditions: ["适用条件", "適用條件", "Conditions"],
    fieldLblDetail: ["全文", "全文", "Detail"],
    fieldLblTags: ["标签", "標籤", "Tags"],
    rememberBtn: ["+ 记一条", "+ 記一則", "+ Remember"],
    rememberTitle: ["生成记录命令", "產生記錄命令", "Build remember command"],
    rememberTitleWin: ["列出记录参数", "列出記錄參數", "List remember arguments"],
    keyLabel: ["键名（必填）", "鍵名（必填）", "Key (required)"],
    keyPh: ["例如：release.checklist", "例如：release.checklist", "e.g. release.checklist"],
    summaryReqLabel: ["摘要（必填）", "摘要（必填）", "Summary (required)"],
    summaryPh: ["要记住的规则或结论…", "要記住的規則或結論…", "Rule or takeaway to remember…"],
    conditionsOptLabel: ["适用条件（可选）", "適用條件（可選）", "Conditions (optional)"],
    tagsOptLabel: ["标签（可选，逗号分隔）", "標籤（可選，逗號分隔）", "Tags (optional, comma-separated)"],
    buildCmdBtn: ["生成命令", "產生命令", "Build command"],
    buildArgsBtn: ["列出参数", "列出參數", "List arguments"],
    cmdReadOnlyHint: ["不用保存，表单仅用于生成终端命令；复制到终端执行后才生效（此页面不会执行任何命令）。", "不用儲存，表單僅用於產生終端機命令；複製到終端機執行後才生效（此頁面不會執行任何命令）。", "No need to save — this form only builds a terminal command; copy and run it in your terminal to take effect (this page never executes commands)."],
    cmdReadOnlyHintWin: ["不用保存，表单仅用于列出终端参数；请在终端里按下列参数自行填写执行后才生效（此页面不会执行任何命令）。", "不用儲存，表單僅用於列出終端機參數；請在終端機裡依下列參數自行填寫執行後才生效（此頁面不會執行任何命令）。", "No need to save — this form only lists terminal arguments; enter and run them in your terminal to take effect (this page never executes commands)."],
    generatedCmdTitle: ["生成的终端命令", "產生的終端機命令", "Generated terminal command"],
    generatedArgsTitle: ["终端参数", "終端機參數", "Terminal arguments"],
    fillRequiredErr: ["请填写所有必填项。", "請填寫所有必填項。", "Please fill in all required fields."],
    correctThisBtn: ["纠正这条", "糾正這則", "Correct this note"],
    correctTitle: ["生成纠正命令", "產生糾正命令", "Build correction command"],
    correctTitleWin: ["列出纠正参数", "列出糾正參數", "List correction arguments"],
    correctTextLabel: ["修改后的内容（必填）", "修改後的內容（必填）", "New value (required)"],
    correctReasonLabel: ["纠正原因（必填）", "糾正原因（必填）", "Reason (required)"],
    revokeTitle: ["撤销授权", "撤銷授權", "Revoke authorization"],
    revokeSub: ["生成终端撤销命令（不可恢复）", "產生終端機撤銷命令（不可恢復）", "Build terminal revoke command (irreversible)"],
    revokeSubWin: ["列出终端撤销参数（不可恢复）", "列出終端機撤銷參數（不可恢復）", "List terminal revoke arguments (irreversible)"],
    revokeRiskBanner: ["风险提示：撤销本项目授权后，所有编程工具将立即停止读取或写入本项目的记忆笔记，本页面也将隐藏全部笔记内容。此操作仅生成终端命令，不会由页面执行。", "風險提示：撤銷此專案授權後，所有程式設計工具將立即停止讀取或寫入此專案的記憶筆記，本頁面也將隱藏全部筆記內容。此操作僅產生終端機命令，不會由頁面執行。", "Warning: Revoking authorization immediately stops all coding tools from reading or writing notes for this project and hides all note content on this page. This only builds a terminal command and never runs it."],
    revokeRiskBannerWin: ["风险提示：撤销本项目授权后，所有编程工具将立即停止读取或写入本项目的记忆笔记，本页面也将隐藏全部笔记内容。此操作仅列出终端参数，不会由页面执行。", "風險提示：撤銷此專案授權後，所有程式設計工具將立即停止讀取或寫入此專案的記憶筆記，本頁面也將隱藏全部筆記內容。此操作僅列出終端機參數，不會由頁面執行。", "Warning: Revoking authorization immediately stops all coding tools from reading or writing notes for this project and hides all note content on this page. This only lists terminal arguments and never runs anything."],
    buildRevokeBtn: ["生成撤销命令", "產生撤銷命令", "Build revoke command"],
    buildRevokeArgsBtn: ["列出撤销参数", "列出撤銷參數", "List revoke arguments"],
    usedBytesPrefix: ["用掉", "使用", "Used"],
    omittedPrefix: ["省略", "省略", "Omitted"],
    omittedZero: ["无省略", "無省略", "0 omitted"],
    itemsUnit: ["条", "則", ""],
    healthIssueAria: ["存在健康异常", "存在健康異常", "Health issue detected"],
  };

  const LANG_CODES = ["zh-CN", "zh-TW", "en"];
  const NOTE_LANG_OPTIONS = [
    ["zh-CN", "简体中文 (zh-CN)"],
    ["zh-TW", "繁體中文 (zh-TW)"],
  ];
  const VALID_TABS = new Set(["records", "notes", "pending", "health"]);
  const $ = (id) => document.getElementById(id);
  const TOKEN = new URLSearchParams(location.search).get("t") || "";

  let projects = [];
  let projectsLoaded = false;
  let currentDirProject = null;
  let settings = { language: "system", theme: "system", homePage: "records", openLastProject: false, lastProject: null, recallBudgetBytes: null, tagTable: true, noteLanguages: [], projects: {} };
  let draftSettings = null;
  let draftBaseNoteLanguages = [];
  let draftDirty = false;
  let draftBudgetRaw = "";
  let draftProjBudgetRaw = {};
  let selectedOverrideProjId = "";
  let copyableCommands = false;
  let sessionProgram = ["learning-scientist"];
  let agentReadOnly = false;
  let activeProjectId = null;
  let viewMode = "pick"; // "pick" | "project" | "settings"
  let activeTab = "records"; // "records" | "notes" | "pending" | "health"
  let selectedTag = "";
  let searchQuery = "";
  let selectedVia = "";
  let tabData = null; // null | { projectId, tab, lang, payload }
  let selectedItemKey = null;
  let activeNoteRevisionId = null;
  let noteDetailCache = new Map();
  let showingOriginal = new Set();
  let settingsFeedback = "";
  let settingsRefreshBlocked = false;
  let healthSummaryByProject = new Map();
  let proposalReasons = new Map();
  let proposalRejectCmdCache = new Map();
  let rememberDrafts = new Map(); // projectId -> { open, key, summary, conditions, tags }
  let correctDrafts = new Map(); // projectId + "\0" + revisionId -> { open, field, text, reason, textEdited }
  let currentListKeys = [];
  let pendingPreserve = null; // null | { projectId, tab, prevListKeys, scrollState }
  let inFlightLoad = null; // null | { epoch, projectId, tab, lang, reqSeq }
  let viewEpoch = 0;
  let initialized = false;
  let userNavigated = false;
  let pendingHashNavigation = false;
  let lastAutoRefreshAt = 0;
  let autoRefreshTimer = null;
  const AUTO_REFRESH_COOLDOWN_MS = 1000;
  let lastSyncedHash = location.hash || "";
  let searchTimer = null;
  let reasonTimer = null;
  let tabRequestSeq = 0;
  let notesRequestSeq = 0;
  let noteDetailReqSeq = 0;
  let healthBadgeReqSeq = 0;
  let rejectReqSeq = 0;
  let reportReqSeq = 0;
  let rememberCmdReqSeq = 0;
  let correctCmdReqSeq = 0;
  let revokeCmdReqSeq = 0;
  let langPutSeq = 0;
  let themePutSeq = 0;
  let lastProjectPutSeq = 0;
  let settingsSaveSeq = 0;
  let langPutInFlight = 0;
  let themePutInFlight = 0;
  let langLocalOnly = false;
  let themeLocalOnly = false;
  let projectsFetchSeq = 0;
  let settingsFetchSeq = 0;

  function wrapTabData(payload, projectId, tab, lang) {
    return { projectId, tab, lang, payload };
  }

  function hasMatchingTabData(expectedTab) {
    const tab = expectedTab || activeTab;
    return Boolean(
      viewMode === "project" &&
      activeProjectId !== null &&
      tabData !== null &&
      tabData.projectId === activeProjectId &&
      tabData.tab === tab &&
      tabData.lang === resolvedLangCode()
    );
  }

  function isLoadInFlightForCurrentView() {
    return Boolean(
      inFlightLoad !== null &&
      viewMode === "project" &&
      inFlightLoad.epoch === viewEpoch &&
      inFlightLoad.projectId === activeProjectId &&
      inFlightLoad.tab === activeTab &&
      inFlightLoad.lang === resolvedLangCode()
    );
  }

  function showLoadingState() {
    clearStatusBanner();
    $("main").classList.toggle("layout-notes", activeTab === "notes");
    renderHeader();
    $("pick").hidden = true;
    $("main").hidden = false;
    $("list").replaceChildren(el("div", "card dim", t("loading")));
    $("detail").replaceChildren();
  }

  function ensureMatchingTabData(expectedTab) {
    if (hasMatchingTabData(expectedTab)) {
      return tabData.payload;
    }
    if (viewMode === "project" && activeProjectId !== null) {
      if (!isLoadInFlightForCurrentView()) {
        reloadProjectView({ preserveSelection: true });
      } else {
        showLoadingState();
      }
    }
    return null;
  }

  function noteDetailCacheKey(projectId, claimKey, lang) {
    return String(projectId || "") + "\\u0000" + String(claimKey || "") + "\\u0000" + String(lang || "");
  }

  function showingOriginalKey(projectId, revisionId) {
    return String(projectId || "") + "\\u0000" + String(revisionId || "");
  }

  function proposalCacheKey(projectId, proposalId) {
    return String(projectId || "") + "\\u0000" + String(proposalId || "");
  }

  function correctDraftKey(projectId, revisionId) {
    return String(projectId || "") + "\\u0000" + String(revisionId || "");
  }

  function getOrCreateRememberDraft(projectId) {
    const key = String(projectId || "");
    let d = rememberDrafts.get(key);
    if (!d) {
      d = { open: false, key: "", summary: "", conditions: "", tags: "" };
      rememberDrafts.set(key, d);
    }
    return d;
  }

  function isRememberDraftOpenAndDirty(projectId) {
    if (!projectId) return false;
    const d = rememberDrafts.get(String(projectId));
    if (!d || !d.open) return false;
    return (
      d.key.trim().length > 0 ||
      d.summary.trim().length > 0 ||
      d.conditions.trim().length > 0 ||
      d.tags.trim().length > 0
    );
  }

  function isCorrectDraftOpenAndDirty(projectId, revisionId) {
    if (!projectId || !revisionId) return false;
    const d = correctDrafts.get(correctDraftKey(projectId, revisionId));
    if (!d || !d.open) return false;
    return d.reason.trim().length > 0 || d.textEdited || d.field !== "summary";
  }

  function sameStringArray(a, b) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i += 1) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function bumpViewEpoch() {
    viewEpoch += 1;
    rejectReqSeq += 1;
    if (searchTimer !== null) {
      clearTimeout(searchTimer);
      searchTimer = null;
    }
    if (reasonTimer !== null) {
      clearTimeout(reasonTimer);
      reasonTimer = null;
    }
  }

  function captureViewContext(overrides) {
    const ov = overrides || {};
    return {
      epoch: ov.epoch !== undefined ? ov.epoch : viewEpoch,
      mode: ov.mode !== undefined ? ov.mode : viewMode,
      projectId: ov.projectId !== undefined ? ov.projectId : activeProjectId,
      tab: ov.tab !== undefined ? ov.tab : activeTab,
      lang: ov.lang !== undefined ? ov.lang : resolvedLangCode(),
    };
  }

  function isCurrentView(snap, opts) {
    const o = opts || {};
    if (viewEpoch !== snap.epoch) return false;
    if (viewMode !== snap.mode) return false;
    if (activeProjectId !== snap.projectId) return false;
    if (o.checkTab !== false && activeTab !== snap.tab) return false;
    if (o.checkLang !== false && resolvedLangCode() !== snap.lang) return false;
    if (o.selectedKey !== undefined && selectedItemKey !== o.selectedKey) return false;
    return true;
  }

  function langIndex() {
    const raw = settings.language === "system" ? (navigator.language || "en") : settings.language;
    const lower = raw.toLowerCase();
    if (lower.startsWith("zh-tw") || lower.startsWith("zh-hk") || lower.startsWith("zh-mo") || lower.includes("hant")) return 1;
    if (lower.startsWith("zh")) return 0;
    return 2;
  }

  function resolvedLangCode() {
    return LANG_CODES[langIndex()];
  }

  function t(key) {
    const entry = T[key];
    return entry ? entry[langIndex()] : key;
  }

  function el(tag, className, text) {
    const node = document.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined && text !== null) node.textContent = String(text);
    return node;
  }

  function setOptions(selectEl, items, currentValue) {
    const nodes = items.map(([value, label, title]) => {
      const opt = new Option(label, value);
      if (title) opt.title = title;
      return opt;
    });
    selectEl.replaceChildren(...nodes);
    selectEl.value = currentValue;
  }

  function isNarrowScreen() {
    return typeof window !== "undefined" && typeof window.matchMedia === "function"
      ? window.matchMedia("(max-width: 760px)").matches
      : false;
  }

  function scrollToSection(sectionId) {
    const node = $(sectionId);
    if (node && typeof node.scrollIntoView === "function") {
      node.scrollIntoView({ behavior: "smooth", block: "start" });
    }
  }

  function makeMobileBackButton() {
    const btn = el("button", "secondary mobile-back-btn", t("backToList"));
    btn.type = "button";
    btn.onclick = () => scrollToSection("list");
    return btn;
  }

  function safeDecode(raw) {
    try {
      return decodeURIComponent(raw);
    } catch {
      return null;
    }
  }

  function buildHash() {
    if (viewMode === "pick") return "#/projects";
    if (viewMode === "settings") {
      return activeProjectId ? "#/settings/" + encodeURIComponent(activeProjectId) : "#/settings";
    }
    if (viewMode === "project" && activeProjectId) {
      let h = "#/p/" + encodeURIComponent(activeProjectId) + "/" + encodeURIComponent(activeTab);
      if (selectedItemKey !== null && selectedItemKey !== "") {
        h += "/" + encodeURIComponent(selectedItemKey);
      }
      return h;
    }
    return "#/projects";
  }

  function parseHash(rawHash) {
    const h = String(rawHash || "");
    if (!h.startsWith("#/")) return null;
    const parts = h.slice(2).split("/");
    if (parts[0] === "projects") {
      return { mode: "pick" };
    }
    if (parts[0] === "settings") {
      const pid = parts.length >= 2 && parts[1] ? safeDecode(parts[1]) : null;
      return { mode: "settings", projectId: pid };
    }
    if (parts[0] === "p" && parts.length >= 2 && parts[1]) {
      const pid = safeDecode(parts[1]);
      if (!pid) return null;
      const tab = parts.length >= 3 && VALID_TABS.has(parts[2]) ? parts[2] : null;
      const itemKey = parts.length >= 4 && parts[3] ? safeDecode(parts.slice(3).join("/")) : null;
      return { mode: "project", projectId: pid, tab, itemKey };
    }
    return null;
  }

  function syncHash(replace) {
    const nextHash = buildHash();
    lastSyncedHash = nextHash;
    if (location.hash === nextHash) return;
    const nextUrl = location.pathname + location.search + nextHash;
    if (typeof history !== "undefined") {
      if (replace && typeof history.replaceState === "function") {
        history.replaceState(null, "", nextUrl);
        return;
      }
      if (!replace && typeof history.pushState === "function") {
        history.pushState(null, "", nextUrl);
        return;
      }
    }
    location.hash = nextHash;
  }

  async function apiGet(path) {
    const res = await fetch(path, { headers: { "x-ls-token": TOKEN } });
    if (!res.ok) {
      const err = new Error("HTTP " + res.status);
      err.status = res.status;
      throw err;
    }
    return res.json();
  }

  async function apiPutSettings(patch) {
    const res = await fetch("/api/settings", {
      method: "PUT",
      headers: { "x-ls-token": TOKEN, "content-type": "application/json" },
      body: JSON.stringify(patch),
    });
    if (res.status === 403) {
      return { saved: false, agentBlocked: true, settings: null };
    }
    if (!res.ok) {
      throw new Error("HTTP " + res.status);
    }
    const updated = await res.json();
    return { saved: true, agentBlocked: false, settings: updated };
  }

  function pad2(n) {
    return n < 10 ? "0" + n : String(n);
  }

  function formatTime(iso) {
    if (!iso) return t("noActivity");
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return iso;
    const now = new Date();
    const hm = pad2(d.getHours()) + ":" + pad2(d.getMinutes());
    const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();
    if (sameDay(d, now)) return t("today") + " " + hm;
    const y = new Date(now.getTime() - 86400000);
    if (sameDay(d, y)) return t("yest") + " " + hm;
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + hm;
  }

  function formatVia(via) {
    if (via === "cli") return t("viaCli");
    if (via === "mcp") return t("viaMcp");
    if (via === "claude-code") return "Claude Code " + t("hookSuffix");
    if (via === "codex") return "Codex " + t("hookSuffix");
    if (via === "agy") return "AGY " + t("hookSuffix");
    if (via === "opencode") return "OpenCode " + t("hookSuffix");
    return t("viaUnknown");
  }

  function formatHostName(host) {
    if (host === "claude-code") return "Claude Code";
    if (host === "codex") return "Codex";
    if (host === "agy") return "AGY";
    if (host === "opencode") return "OpenCode";
    return host;
  }

  function formatStatus(status) {
    if (status === "ok") return t("statusOk");
    if (status === "blank") return t("statusBlank");
    if (status === "revoked") return t("statusRevoked");
    return t("statusUnavailable");
  }

  function formatNoteCount(count) {
    const n = Number(count) || 0;
    if (langIndex() === 2) {
      return n === 1 ? "1 note" : (n + " notes");
    }
    return n + " " + t("notesN");
  }

  function formatProvidedNotes(count) {
    const n = Number(count) || 0;
    if (langIndex() === 2) {
      return n === 1 ? "Provided 1 note" : ("Provided " + n + " notes");
    }
    if (langIndex() === 1) return "提供了 " + n + " 則筆記";
    return "提供了 " + n + " 条笔记";
  }

  function formatConflictCount(count) {
    const n = Number(count) || 0;
    if (langIndex() === 2) {
      return n === 1 ? "1 conflicting claim" : (n + " conflicting claims");
    }
    if (langIndex() === 1) return n + " 則衝突說法";
    return n + " 条冲突说法";
  }

  function formatPendingBadge(count) {
    const n = Number(count) || 0;
    if (langIndex() === 2) return n + " pending";
    return t("pending") + " " + n;
  }

  function formatProvidedTimes(count) {
    const n = Number(count) || 0;
    if (langIndex() === 2) {
      return t("providedTimes") + " " + n + " " + (n === 1 ? t("timeOne") : t("timesUnit"));
    }
    return t("providedTimes") + " " + n + " " + t("timesUnit");
  }

  function formatRecordMetrics(rec) {
    const parts = [];
    if (typeof rec.usedBytes === "number") {
      parts.push(t("usedBytesPrefix") + " " + rec.usedBytes + " " + t("bytesUnit"));
    }
    if (typeof rec.omittedCount === "number") {
      if (rec.omittedCount > 0) {
        if (langIndex() === 2) parts.push(rec.omittedCount + " omitted");
        else parts.push(t("omittedPrefix") + " " + rec.omittedCount + " " + t("itemsUnit"));
      } else {
        parts.push(t("omittedZero"));
      }
    }
    return parts.join(" · ");
  }

  function formatLinkKind(kind) {
    if (kind === "derived_from") return t("linkDerivedFrom");
    if (kind === "supersedes") return t("linkSupersedes");
    if (kind === "merged_from") return t("linkMergedFrom");
    if (kind === "conflicts_with") return t("linkConflictsWith");
    return kind;
  }

  function formatSourceKind(kind) {
    if (kind === "chat") return t("srcChat");
    if (kind === "code") return t("srcCode");
    if (kind === "document") return t("srcDocument");
    if (kind === "local_witness") return t("srcLocalWitness");
    if (kind === "tool_result") return t("srcToolResult");
    return kind;
  }

  function formatFieldName(field) {
    if (field === "label") return t("fieldLblLabel");
    if (field === "summary") return t("fieldLblSummary");
    if (field === "conditions") return t("fieldLblConditions");
    if (field === "detail") return t("fieldLblDetail");
    if (field === "tags") return t("fieldLblTags");
    return field;
  }

  function formatBinaryStatus(bin) {
    if (bin === "ok") return t("binOk");
    if (bin === "missing") return t("binMissing");
    if (bin === "not_executable") return t("binNotExec");
    return t("valUnknown");
  }

  function formatAuthStatus(auth) {
    if (auth === "ok") return t("statusOk");
    if (auth === "blank") return t("statusBlank");
    if (auth === "revoked") return t("statusRevoked");
    if (auth === "principal_mismatch") return t("authMismatch");
    if (auth === "schema_outdated") return t("authOutdated");
    if (auth === "wal_index_missing") return t("authWalMissing");
    if (auth === "unavailable") return t("statusUnavailable");
    return t("valUnknown");
  }

  function mcpCheckCommand(host) {
    if (host === "claude-code") return "claude mcp list";
    if (host === "codex") return "codex mcp list";
    if (host === "agy") return "agy mcp list";
    return "";
  }

  function mcpCheckArgs(host) {
    if (host === "claude-code") return { program: "claude", args: ["mcp", "list"] };
    if (host === "codex") return { program: "codex", args: ["mcp", "list"] };
    if (host === "agy") return { program: "agy", args: ["mcp", "list"] };
    return null;
  }

  function parentDirName(fullPath) {
    const normalized = String(fullPath || "").replaceAll("\\\\", "/");
    const segs = normalized.split("/").filter((s) => s.length > 0);
    return segs.length >= 2 ? segs[segs.length - 2] : "";
  }

  function formatProjectDropdownLabel(proj) {
    let dupCount = 0;
    for (const p of projects) {
      if (p.name === proj.name) dupCount += 1;
    }
    if (dupCount > 1) {
      const parent = parentDirName(proj.path);
      if (parent) return parent + "/" + proj.name;
    }
    return proj.name;
  }

  function cloneSettings(src) {
    const projs = {};
    const rawP = (src && src.projects && typeof src.projects === "object") ? src.projects : {};
    for (const k of Object.keys(rawP)) {
      if (rawP[k] && typeof rawP[k] === "object") {
        projs[k] = { ...rawP[k] };
      }
    }
    const rawNoteLangs = Array.isArray(src.noteLanguages) ? src.noteLanguages : [];
    const noteLanguages = [];
    for (const [code] of NOTE_LANG_OPTIONS) {
      if (rawNoteLangs.includes(code)) noteLanguages.push(code);
    }
    return {
      language: src.language || "system",
      theme: src.theme || "system",
      homePage: src.homePage || "records",
      openLastProject: Boolean(src.openLastProject),
      lastProject: src.lastProject ?? null,
      recallBudgetBytes: typeof src.recallBudgetBytes === "number" ? src.recallBudgetBytes : null,
      tagTable: typeof src.tagTable === "boolean" ? src.tagTable : true,
      noteLanguages,
      projects: projs,
    };
  }

  function initDraftSettings() {
    draftSettings = cloneSettings(settings);
    draftBaseNoteLanguages = [...draftSettings.noteLanguages];
    draftDirty = false;
    draftBudgetRaw = draftSettings.recallBudgetBytes === null ? "" : String(draftSettings.recallBudgetBytes);
    draftProjBudgetRaw = {};
    for (const id of Object.keys(draftSettings.projects)) {
      const ov = draftSettings.projects[id];
      if (ov && typeof ov.recallBudgetBytes === "number") {
        draftProjBudgetRaw[id] = String(ov.recallBudgetBytes);
      }
    }
    if (!selectedOverrideProjId) {
      if (activeProjectId) selectedOverrideProjId = activeProjectId;
      else if (projects.length > 0) selectedOverrideProjId = projects[0].id;
    }
    settingsRefreshBlocked = false;
  }

  function computeDraftSettingsState() {
    if (!draftSettings) {
      return { diffs: [], projectPatch: {}, hasValidationError: false };
    }
    let hasValidationError = false;
    if (!parseBudgetInput(draftBudgetRaw).ok) {
      hasValidationError = true;
    }
    for (const pid of Object.keys(draftProjBudgetRaw)) {
      if (!parseBudgetInput(draftProjBudgetRaw[pid]).ok) {
        hasValidationError = true;
      }
    }

    const keys = ["language", "theme", "homePage", "openLastProject", "recallBudgetBytes", "tagTable"];
    const diffs = [];
    for (const k of keys) {
      if (draftSettings[k] !== settings[k]) {
        diffs.push({ kind: "global", key: k, oldV: settings[k], newV: draftSettings[k] });
      }
    }
    if (!sameStringArray(draftSettings.noteLanguages || [], draftBaseNoteLanguages || [])) {
      diffs.push({
        kind: "global",
        key: "noteLanguages",
        oldV: [...(draftBaseNoteLanguages || [])],
        newV: [...(draftSettings.noteLanguages || [])],
      });
    }

    const allProjIds = [...new Set([
      ...Object.keys(settings.projects || {}),
      ...Object.keys(draftSettings.projects || {}),
    ])];
    const projectPatch = {};
    for (const pid of allProjIds) {
      const oldOv = (settings.projects && settings.projects[pid]) || {};
      const newOv = (draftSettings.projects && draftSettings.projects[pid]) || {};
      const oldB = typeof oldOv.recallBudgetBytes === "number" ? oldOv.recallBudgetBytes : null;
      const newB = typeof newOv.recallBudgetBytes === "number" ? newOv.recallBudgetBytes : null;
      const oldT = typeof oldOv.tagTable === "boolean" ? oldOv.tagTable : null;
      const newT = typeof newOv.tagTable === "boolean" ? newOv.tagTable : null;
      if (oldB !== newB) {
        diffs.push({ kind: "proj", pid, key: "recallBudgetBytes", oldV: oldB, newV: newB });
        projectPatch[pid] = { ...(projectPatch[pid] || {}), recallBudgetBytes: newB };
      }
      if (oldT !== newT) {
        diffs.push({ kind: "proj", pid, key: "tagTable", oldV: oldT, newV: newT });
        projectPatch[pid] = { ...(projectPatch[pid] || {}), tagTable: newT };
      }
    }
    return { diffs, projectPatch, hasValidationError };
  }

  function hasUnsavedSettingsChanges() {
    const state = computeDraftSettingsState();
    return state.diffs.length > 0 || state.hasValidationError;
  }

  function updateSettingsRefreshNotice() {
    const slot = $("settingsRefreshNotice");
    if (viewMode === "settings" && settingsRefreshBlocked && hasUnsavedSettingsChanges()) {
      if (slot) {
        slot.replaceChildren(el("div", "banner warn", t("settingsRefreshUnsaved")));
        slot.hidden = false;
      }
    } else {
      settingsRefreshBlocked = false;
      if (slot) {
        slot.replaceChildren();
        slot.hidden = true;
      }
    }
  }

  function parseBudgetInput(rawStr) {
    const trimmed = String(rawStr || "").trim();
    if (trimmed === "") return { ok: true, value: null };
    for (let i = 0; i < trimmed.length; i += 1) {
      const c = trimmed.charCodeAt(i);
      if (c < 48 || c > 57) return { ok: false, value: null };
    }
    const n = Number(trimmed);
    if (!Number.isInteger(n) || n < 2000 || n > 16000) return { ok: false, value: null };
    return { ok: true, value: n };
  }

  function statusClass(status) {
    if (status === "ok") return "ok";
    if (status === "blank") return "warn";
    return "bad";
  }

  function computeHealthHasIssue(health) {
    if (!health) return false;
    if (health.status !== "ok") return true;
    if (!health.selfcheck || !health.selfcheck.ok) return true;
    if ((health.hosts || []).some((h) => h.installed && h.fix !== null)) return true;
    if (health.doctor && (health.doctor.entries || []).length > 0 && !health.doctor.ok) return true;
    return false;
  }

  function isProjectHealthAlert(projectId) {
    if (!projectId) return false;
    const p = projects.find((x) => x.id === projectId);
    if (p && p.status !== "ok") return true;
    if (healthSummaryByProject.has(projectId)) {
      return Boolean(healthSummaryByProject.get(projectId));
    }
    return false;
  }

  async function prefetchHealthBadge(projectId, force, expectedSnap) {
    if (!projectId) return;
    if (!force && healthSummaryByProject.has(projectId)) return;
    const snap = expectedSnap || captureViewContext({ projectId });
    const reqSeq = ++healthBadgeReqSeq;
    try {
      const h = await apiGet("/api/projects/" + encodeURIComponent(projectId) + "/health");
      if (reqSeq !== healthBadgeReqSeq || !isCurrentView(snap)) return;
      healthSummaryByProject.set(projectId, computeHealthHasIssue(h));
      renderHeader();
    } catch {
      if (reqSeq !== healthBadgeReqSeq || !isCurrentView(snap)) return;
      // Ignore background health probe error.
    }
  }

  function pickSurvivingOrNextKey(prevKeys, prevSelectedKey, newKeys) {
    if (!newKeys || newKeys.length === 0) return null;
    if (prevSelectedKey && newKeys.includes(prevSelectedKey)) {
      return prevSelectedKey;
    }
    if (prevSelectedKey && Array.isArray(prevKeys) && prevKeys.length > 0) {
      const prevIdx = prevKeys.indexOf(prevSelectedKey);
      if (prevIdx !== -1) {
        const newSet = new Set(newKeys);
        for (let i = prevIdx + 1; i < prevKeys.length; i += 1) {
          if (newSet.has(prevKeys[i])) return prevKeys[i];
        }
        for (let i = prevIdx - 1; i >= 0; i -= 1) {
          if (newSet.has(prevKeys[i])) return prevKeys[i];
        }
      }
    }
    return newKeys[0];
  }

  function hasFilledTextInputs(container) {
    if (!container || container.hidden) return false;
    const fields = container.querySelectorAll("input, textarea");
    for (const f of fields) {
      if (String(f.value || "").trim().length > 0) return true;
    }
    return false;
  }

  function isUserTyping() {
    const active = document.activeElement;
    if (!active || active === document.body || active === document.documentElement) return false;
    const tag = String(active.tagName || "").toUpperCase();
    if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return true;
    if (active.isContentEditable) return true;
    return false;
  }

  function isCommandFormDirty() {
    if (viewMode !== "project" || !activeProjectId) return false;
    if (activeTab === "notes") {
      if (isRememberDraftOpenAndDirty(activeProjectId)) return true;
      if (activeNoteRevisionId && isCorrectDraftOpenAndDirty(activeProjectId, activeNoteRevisionId)) {
        return true;
      }
    }
    if (activeTab === "health" && selectedItemKey === "revoke") {
      if (hasFilledTextInputs($("revokeFormCard"))) return true;
    }
    return false;
  }

  function shouldSkipAutoRefresh() {
    if (!initialized) return true;
    if (document.visibilityState && document.visibilityState !== "visible") return true;
    if (viewMode === "settings") return true;
    if (isUserTyping()) return true;
    if (isCommandFormDirty()) return true;
    return false;
  }

  function captureScrollState() {
    const detailEl = $("detail");
    const listEl = $("list");
    return {
      winX: typeof window !== "undefined" ? (window.scrollX || 0) : 0,
      winY: typeof window !== "undefined" ? (window.scrollY || 0) : 0,
      detailTop: detailEl ? detailEl.scrollTop : 0,
      detailLeft: detailEl ? detailEl.scrollLeft : 0,
      listTop: listEl ? listEl.scrollTop : 0,
    };
  }

  function restoreScrollState(scrollState, sameSelection) {
    if (!scrollState) return;
    const detailEl = $("detail");
    const listEl = $("list");
    if (detailEl) {
      if (sameSelection) {
        detailEl.scrollTop = scrollState.detailTop;
        detailEl.scrollLeft = scrollState.detailLeft;
      } else {
        detailEl.scrollTop = 0;
        detailEl.scrollLeft = 0;
      }
    }
    if (listEl) {
      listEl.scrollTop = scrollState.listTop;
    }
    if (typeof window !== "undefined" && typeof window.scrollTo === "function") {
      window.scrollTo(scrollState.winX, scrollState.winY);
    }
  }

  function applyThemeAndLang() {
    const root = document.documentElement;
    root.lang = resolvedLangCode();
    if (settings.theme === "system") {
      root.removeAttribute("data-theme");
    } else {
      root.dataset.theme = settings.theme;
    }
    setOptions($("lang"), [
      ["system", "🌐 " + t("sys")],
      ["zh-CN", "简体中文"],
      ["zh-TW", "繁體中文"],
      ["en", "English"],
    ], settings.language);
    $("lang").setAttribute("aria-label", t("lang"));

    setOptions($("theme"), [
      ["system", "◐ " + t("sys")],
      ["light", "☀ " + t("light")],
      ["dark", "☾ " + t("dark")],
    ], settings.theme);
    $("theme").setAttribute("aria-label", t("theme"));
  }

  function renderHeader() {
    applyThemeAndLang();
    const inProject = viewMode === "project" && activeProjectId !== null;
    $("proj").hidden = !inProject;
    $("nav").hidden = !inProject;
    $("refreshBtn").textContent = "↻ " + t("refresh");
    $("refreshBtn").setAttribute("aria-label", t("refresh"));
    $("settingsBtn").textContent = t("settings");
    $("settingsBtn").setAttribute("aria-current", viewMode === "settings" ? "true" : "false");

    if (inProject) {
      const projOpts = projects.map((p) => [p.id, formatProjectDropdownLabel(p), p.path]);
      projOpts.push(["", t("switchProj"), ""]);
      setOptions($("proj"), projOpts, activeProjectId);
      const curProj = projects.find((p) => p.id === activeProjectId);
      $("proj").title = curProj ? curProj.path : "";

      const pendingCount = curProj ? (Number(curProj.pendingCount) || 0) : 0;
      const healthAlert = isProjectHealthAlert(activeProjectId);

      const tabs = ["records", "notes", "pending", "health"];
      $("nav").replaceChildren(...tabs.map((tabKey) => {
        const b = el("button", "");
        b.type = "button";
        b.append(document.createTextNode(t(tabKey)));
        if (tabKey === "pending" && pendingCount > 0) {
          b.append(el("span", "tab-badge", String(pendingCount)));
        }
        if (tabKey === "health" && healthAlert) {
          const dot = el("span", "status-dot");
          dot.setAttribute("aria-label", t("healthIssueAria"));
          b.append(dot);
        }
        b.setAttribute("aria-current", tabKey === activeTab ? "true" : "false");
        b.onclick = () => {
          userNavigated = true;
          switchTab(tabKey, { replaceHash: false });
        };
        return b;
      }));
    }
  }

  function clearStatusBanner() {
    const node = $("statusBanner");
    node.hidden = true;
    node.replaceChildren();
  }

  function setStatusBanner(status) {
    const node = $("statusBanner");
    node.replaceChildren();
    let banner = null;
    if (status === "revoked") banner = el("div", "banner bad", t("revokedBanner"));
    else if (status === "blank") banner = el("div", "banner warn", t("blankBanner"));
    else if (status === "unavailable") banner = el("div", "banner bad", t("unavailBanner"));
    if (banner) {
      node.append(banner);
      node.hidden = false;
      return true;
    }
    node.hidden = true;
    return false;
  }

  function enterProjectPicker(replaceHash) {
    bumpViewEpoch();
    tabData = null;
    pendingPreserve = null;
    activeNoteRevisionId = null;
    draftSettings = null;
    draftDirty = false;
    settingsFeedback = "";
    settingsRefreshBlocked = false;
    $("list").replaceChildren();
    $("detail").replaceChildren();
    renderProjectPicker(replaceHash);
  }

  function enterSettings(projectIdOpt, replaceHash) {
    bumpViewEpoch();
    tabData = null;
    pendingPreserve = null;
    activeNoteRevisionId = null;
    if (projectIdOpt && projects.some((p) => p.id === projectIdOpt)) {
      activeProjectId = projectIdOpt;
    }
    initDraftSettings();
    settingsFeedback = "";
    renderSettingsView(replaceHash);
  }

  function returnToProject(replaceHash) {
    draftSettings = null;
    draftDirty = false;
    settingsFeedback = "";
    settingsRefreshBlocked = false;
    if (activeProjectId) {
      viewMode = "project";
      syncHash(Boolean(replaceHash));
      return reloadProjectView({ preserveSelection: false });
    }
    enterProjectPicker(Boolean(replaceHash));
    return Promise.resolve();
  }

  function switchTab(tabKey, opts) {
    const o = opts || {};
    viewMode = "project";
    draftSettings = null;
    draftDirty = false;
    settingsFeedback = "";
    settingsRefreshBlocked = false;
    activeTab = VALID_TABS.has(tabKey) ? tabKey : (settings.homePage || "records");
    if (o.clearFilters) {
      selectedTag = "";
      searchQuery = "";
    }
    selectedItemKey = o.selectedKey !== undefined ? o.selectedKey : null;
    activeNoteRevisionId = null;
    syncHash(Boolean(o.replaceHash));
    return reloadProjectView({ preserveSelection: false });
  }

  function persistLanguage(val) {
    const seq = ++langPutSeq;
    langPutInFlight += 1;
    apiPutSettings({ language: val }).then((res) => {
      langPutInFlight = Math.max(0, langPutInFlight - 1);
      if (seq !== langPutSeq) return;
      if (res.agentBlocked) {
        agentReadOnly = true;
        langLocalOnly = true;
        if (viewMode === "settings") renderSettingsView(true);
      } else if (res.settings) {
        langLocalOnly = false;
        settings = { ...settings, language: res.settings.language };
        if (draftSettings && !draftDirty) draftSettings.language = settings.language;
      }
    }).catch(() => {
      langPutInFlight = Math.max(0, langPutInFlight - 1);
      if (seq === langPutSeq) langLocalOnly = true;
      // Keep local change active for current session; never affect content loading.
    });
  }

  function persistTheme(val) {
    const seq = ++themePutSeq;
    themePutInFlight += 1;
    apiPutSettings({ theme: val }).then((res) => {
      themePutInFlight = Math.max(0, themePutInFlight - 1);
      if (seq !== themePutSeq) return;
      if (res.agentBlocked) {
        agentReadOnly = true;
        themeLocalOnly = true;
        if (viewMode === "settings") renderSettingsView(true);
      } else if (res.settings) {
        themeLocalOnly = false;
        settings = { ...settings, theme: res.settings.theme };
        if (draftSettings && !draftDirty) draftSettings.theme = settings.theme;
      }
    }).catch(() => {
      themePutInFlight = Math.max(0, themePutInFlight - 1);
      if (seq === themePutSeq) themeLocalOnly = true;
      // Keep local change active for current session; never affect content loading.
    });
  }

  function persistLastProject(projectId) {
    const seq = ++lastProjectPutSeq;
    apiPutSettings({ lastProject: projectId }).then((res) => {
      if (seq !== lastProjectPutSeq) return;
      if (res.agentBlocked) {
        agentReadOnly = true;
        if (viewMode === "settings") renderSettingsView(true);
      } else if (res.settings) {
        settings = { ...settings, lastProject: res.settings.lastProject };
      }
    }).catch(() => {
      // Non-fatal; never affect content loading.
    });
  }

  function renderCurrentTabView() {
    if (!hasMatchingTabData()) {
      if (!isLoadInFlightForCurrentView()) {
        reloadProjectView({ preserveSelection: true });
      }
      return;
    }
    const scrollState = captureScrollState();
    renderHeader();
    if (activeTab === "records") renderRecordsView();
    else if (activeTab === "notes") renderNotesView();
    else if (activeTab === "pending") renderPendingView();
    else if (activeTab === "health") renderHealthView();
    restoreScrollState(scrollState, true);
  }

  function applySessionResponse(sessRes) {
    if (!sessRes || typeof sessRes !== "object") return;
    const nextCopyable = sessRes.copyableCommands === true;
    const nextProgram =
      Array.isArray(sessRes.program) && sessRes.program.length > 0
        ? sessRes.program.map((x) => String(x))
        : sessionProgram;
    const programChanged = !sameStringArray(nextProgram, sessionProgram);
    const changed = nextCopyable !== copyableCommands || programChanged;
    copyableCommands = nextCopyable;
    sessionProgram = nextProgram;
    if (programChanged) {
      proposalRejectCmdCache.clear();
    }
    if (!changed) return;
    if (viewMode === "project" && activeProjectId) {
      renderCurrentTabView();
    } else if (viewMode === "settings") {
      renderHeader();
    } else if (viewMode === "pick" && (userNavigated || initialized)) {
      renderProjectPicker(true);
    }
  }

  function applyServerSettingsFromFetch(rawSet, opts) {
    const o = opts || {};
    if (o.respectUserEdits && settingsSaveSeq > 0) {
      return;
    }
    const prevResolvedLang = resolvedLangCode();
    const incoming = cloneSettings(rawSet || settings);
    const keepLang = Boolean(o.respectUserEdits && langPutSeq > 0);
    const keepTheme = Boolean(o.respectUserEdits && themePutSeq > 0);
    const keepLastProj = Boolean(o.respectUserEdits && lastProjectPutSeq > 0);
    settings = {
      ...incoming,
      language: keepLang ? settings.language : incoming.language,
      theme: keepTheme ? settings.theme : incoming.theme,
      lastProject: keepLastProj ? settings.lastProject : incoming.lastProject,
    };
    applyThemeAndLang();
    const langChanged = resolvedLangCode() !== prevResolvedLang;

    if (viewMode === "settings") {
      if (!draftDirty) {
        initDraftSettings();
      }
      renderSettingsView(true);
    } else if (viewMode === "project" && activeProjectId) {
      if (langChanged) {
        reloadProjectView({ preserveSelection: true });
      } else {
        renderHeader();
      }
    } else if (viewMode === "pick" && (userNavigated || initialized)) {
      renderProjectPicker(true);
    }
  }

  function renderProjectPicker(replaceHash) {
    viewMode = "pick";
    currentListKeys = [];
    clearStatusBanner();
    $("main").classList.remove("layout-notes");
    renderHeader();
    syncHash(Boolean(replaceHash));
    $("pick").hidden = false;
    $("main").hidden = true;

    const container = $("pick");
    container.replaceChildren();
    container.append(el("div", "title", t("choose")));

    if (projects.length === 0) {
      container.append(el("div", "card dim", t("noProjects")));
      return;
    }

    for (const p of projects) {
      const btn = el("button", "card pick");
      btn.type = "button";
      const top = el("div", "between");
      const nameWrap = el("span");
      nameWrap.append(el("b", "", p.name));
      if (p.id === currentDirProject) {
        nameWrap.append(el("span", "pill ok", t("currentDir")));
      }
      if (p.status !== "ok") {
        nameWrap.append(el("span", "pill " + statusClass(p.status), formatStatus(p.status)));
      }
      if (p.status === "ok" && (Number(p.pendingCount) || 0) > 0) {
        nameWrap.append(el("span", "pill warn", formatPendingBadge(p.pendingCount)));
      }
      top.append(nameWrap);
      top.append(el("small", "", p.status === "ok" ? formatNoteCount(p.noteCount) : formatStatus(p.status)));
      btn.append(top);

      const meta = el("small", "", p.path + " · " + formatTime(p.lastActivity));
      btn.append(meta);
      btn.onclick = () => {
        userNavigated = true;
        openProject(p.id, true, null, false);
      };
      container.append(btn);
    }
  }

  function openProject(projectId, resetTab, explicitTab, replaceHash, explicitItemKey) {
    activeProjectId = projectId;
    viewMode = "project";
    draftSettings = null;
    draftDirty = false;
    settingsFeedback = "";
    settingsRefreshBlocked = false;
    if (explicitTab && VALID_TABS.has(explicitTab)) {
      activeTab = explicitTab;
    } else if (resetTab) {
      activeTab = settings.homePage || "records";
    }
    selectedTag = "";
    searchQuery = "";
    selectedVia = "";
    selectedItemKey = explicitItemKey !== undefined ? explicitItemKey : null;
    activeNoteRevisionId = null;
    showingOriginal = new Set();

    syncHash(Boolean(replaceHash));

    if (settings.openLastProject && !agentReadOnly && settings.lastProject !== projectId) {
      persistLastProject(projectId);
    }
    return reloadProjectView({ preserveSelection: false });
  }

  async function reloadProjectView(opts) {
    const options = opts || {};
    if (!activeProjectId) {
      enterProjectPicker(true);
      return;
    }

    const preserve = Boolean(options.preserveSelection);
    let prevSelectedKey = null;
    let prevListKeys = [];
    let scrollState = null;

    if (preserve) {
      const canReusePending = Boolean(
        pendingPreserve &&
        pendingPreserve.projectId === activeProjectId &&
        pendingPreserve.tab === activeTab
      );
      prevSelectedKey = options.prevSelectedKey !== undefined ? options.prevSelectedKey : selectedItemKey;
      prevListKeys = options.prevListKeys !== undefined
        ? options.prevListKeys
        : (canReusePending ? pendingPreserve.prevListKeys : currentListKeys.slice());
      scrollState = options.scrollState || (canReusePending ? pendingPreserve.scrollState : captureScrollState());
      pendingPreserve = {
        projectId: activeProjectId,
        tab: activeTab,
        prevListKeys: prevListKeys.slice(),
        scrollState,
      };
    } else {
      pendingPreserve = null;
    }

    viewMode = "project";
    bumpViewEpoch();
    tabData = null;
    noteDetailCache = new Map();
    activeNoteRevisionId = null;
    currentListKeys = [];
    showLoadingState();

    const snap = captureViewContext({
      mode: "project",
      projectId: activeProjectId,
      tab: activeTab,
      lang: resolvedLangCode(),
    });
    const reqSeq = ++tabRequestSeq;
    const listSeq = snap.tab === "notes" ? ++notesRequestSeq : notesRequestSeq;
    const querySnap = searchQuery;

    inFlightLoad = {
      epoch: snap.epoch,
      projectId: snap.projectId,
      tab: snap.tab,
      lang: snap.lang,
      reqSeq,
    };

    if (snap.tab !== "health") {
      prefetchHealthBadge(snap.projectId, Boolean(options.forceHealthBadge), snap);
    }

    const isStale = () => (
      reqSeq !== tabRequestSeq ||
      !isCurrentView(snap) ||
      (snap.tab === "notes" && (listSeq !== notesRequestSeq || searchQuery !== querySnap))
    );

    const base = "/api/projects/" + encodeURIComponent(snap.projectId);
    try {
      if (snap.tab === "records") {
        const nextData = await apiGet(base + "/records");
        if (isStale()) return;
        tabData = wrapTabData(nextData, snap.projectId, "records", snap.lang);
        if (preserve) {
          if (nextData.status === "ok") {
            const allRecords = nextData.records || [];
            const vias = [...new Set(allRecords.map((r) => r.via))];
            if (selectedVia && !vias.includes(selectedVia)) selectedVia = "";
            const filtered = selectedVia ? allRecords.filter((r) => r.via === selectedVia) : allRecords;
            selectedItemKey = pickSurvivingOrNextKey(prevListKeys, prevSelectedKey, filtered.map((r) => r.deliveryId));
          } else {
            selectedItemKey = null;
          }
        }
        pendingPreserve = null;
        clearStatusBanner();
        $("main").classList.remove("layout-notes");
        renderHeader();
        $("pick").hidden = true;
        $("main").hidden = false;
        renderRecordsView();
        if (preserve) {
          restoreScrollState(scrollState, selectedItemKey !== null && selectedItemKey === prevSelectedKey);
        }
      } else if (snap.tab === "notes") {
        const qs = new URLSearchParams({ lang: snap.lang });
        if (querySnap.trim().length > 0) qs.set("q", querySnap.trim());
        const nextData = await apiGet(base + "/notes?" + qs.toString());
        if (isStale()) return;

        const nextCache = new Map();
        if (preserve) {
          if (nextData.status === "ok") {
            const allNotes = nextData.notes || [];
            const filtered = selectedTag
              ? allNotes.filter((n) => (n.tags || []).includes(selectedTag))
              : allNotes;
            const nextKey = pickSurvivingOrNextKey(prevListKeys, prevSelectedKey, filtered.map((n) => n.claimKey));
            if (nextKey !== null) {
              try {
                const detailUrl = base + "/notes/" + encodeURIComponent(nextKey) + "?lang=" + encodeURIComponent(snap.lang);
                const detailNote = await apiGet(detailUrl);
                if (isStale()) return;
                nextCache.set(noteDetailCacheKey(snap.projectId, nextKey, snap.lang), detailNote);
              } catch {
                if (isStale()) return;
              }
            }
            selectedItemKey = nextKey;
          } else {
            selectedItemKey = null;
          }
        }
        pendingPreserve = null;
        noteDetailCache = nextCache;
        tabData = wrapTabData(nextData, snap.projectId, "notes", snap.lang);
        clearStatusBanner();
        $("main").classList.add("layout-notes");
        renderHeader();
        $("pick").hidden = true;
        $("main").hidden = false;
        renderNotesView();
        if (preserve) {
          restoreScrollState(scrollState, selectedItemKey !== null && selectedItemKey === prevSelectedKey);
        }
      } else if (snap.tab === "pending") {
        const nextData = await apiGet(base + "/pending");
        if (isStale()) return;
        tabData = wrapTabData(nextData, snap.projectId, "pending", snap.lang);
        const curProj = projects.find((p) => p.id === snap.projectId);
        if (curProj && nextData.status === "ok") {
          const nextCount = (nextData.proposals || []).length + (nextData.conflicts || []).length;
          if (curProj.pendingCount !== nextCount) {
            curProj.pendingCount = nextCount;
          }
        }
        if (preserve) {
          if (nextData.status === "ok") {
            const newKeys = [
              ...(nextData.proposals || []).map((p) => "p:" + p.id),
              ...(nextData.conflicts || []).map((c) => "c:" + c.claimKey),
            ];
            selectedItemKey = pickSurvivingOrNextKey(prevListKeys, prevSelectedKey, newKeys);
          } else {
            selectedItemKey = null;
          }
        }
        pendingPreserve = null;
        clearStatusBanner();
        $("main").classList.remove("layout-notes");
        renderHeader();
        $("pick").hidden = true;
        $("main").hidden = false;
        renderPendingView();
        if (preserve) {
          restoreScrollState(scrollState, selectedItemKey !== null && selectedItemKey === prevSelectedKey);
        }
      } else if (snap.tab === "health") {
        const nextData = await apiGet(base + "/health");
        if (isStale()) return;
        tabData = wrapTabData(nextData, snap.projectId, "health", snap.lang);
        healthSummaryByProject.set(snap.projectId, computeHealthHasIssue(nextData));
        if (preserve) {
          const allHosts = nextData.hosts || [];
          const installedHosts = allHosts.filter((h) => h.installed);
          const uninstalledHosts = allHosts.filter((h) => !h.installed);
          const newKeys = [
            "selfcheck",
            "serverConfig",
            ...installedHosts.map((h) => "host:" + h.host),
            ...uninstalledHosts.map((h) => "host:" + h.host),
            "revoke",
          ];
          selectedItemKey = pickSurvivingOrNextKey(prevListKeys, prevSelectedKey, newKeys);
        }
        pendingPreserve = null;
        clearStatusBanner();
        $("main").classList.remove("layout-notes");
        renderHeader();
        $("pick").hidden = true;
        $("main").hidden = false;
        renderHealthView();
        if (preserve) {
          restoreScrollState(scrollState, selectedItemKey !== null && selectedItemKey === prevSelectedKey);
        }
      }
    } catch (err) {
      if (isStale()) return;
      pendingPreserve = null;
      $("list").replaceChildren(el("div", "card bad", t("loadError") + ": " + String(err && err.message ? err.message : err)));
      $("detail").replaceChildren();
    } finally {
      if (inFlightLoad && inFlightLoad.reqSeq === reqSeq) {
        inFlightLoad = null;
      }
    }
  }

  function renderRecordsView() {
    const data = ensureMatchingTabData("records");
    if (!data) return;
    const ownerProjectId = tabData.projectId;
    const ownerLang = tabData.lang;
    const listEl = $("list");
    const detailEl = $("detail");
    listEl.replaceChildren();
    detailEl.replaceChildren();

    if (setStatusBanner(data.status)) {
      currentListKeys = [];
      selectedItemKey = null;
      syncHash(true);
      return;
    }

    const allRecords = data.records || [];
    if (allRecords.length === 0) {
      currentListKeys = [];
      selectedItemKey = null;
      syncHash(true);
      listEl.append(el("div", "card dim", t("noRecords")));
      return;
    }

    const vias = [...new Set(allRecords.map((r) => r.via))];
    if (selectedVia && !vias.includes(selectedVia)) {
      selectedVia = "";
    }
    if (vias.length > 1) {
      const bar = el("div", "bar");
      const row = el("div", "row");
      const allBtn = el("button", "tag" + (selectedVia === "" ? " active" : ""), t("allFilter"));
      allBtn.type = "button";
      allBtn.onclick = () => { selectedVia = ""; selectedItemKey = null; renderRecordsView(); };
      row.append(allBtn);
      for (const v of vias) {
        const b = el("button", "tag" + (selectedVia === v ? " active" : ""), formatVia(v));
        b.type = "button";
        b.onclick = () => { selectedVia = selectedVia === v ? "" : v; selectedItemKey = null; renderRecordsView(); };
        row.append(b);
      }
      bar.append(row);
      listEl.append(bar);
    }

    const filtered = selectedVia ? allRecords.filter((r) => r.via === selectedVia) : allRecords;
    if (filtered.length === 0) {
      currentListKeys = [];
      selectedItemKey = null;
      syncHash(true);
      listEl.append(el("div", "card dim", t("noRecords")));
      return;
    }
    currentListKeys = filtered.map((r) => r.deliveryId);

    let firstSelect = null;
    filtered.forEach((rec, idx) => {
      const card = el("button", "card pick");
      card.type = "button";
      card.dataset.key = rec.deliveryId;
      card.append(el("b", "", formatTime(rec.createdAt) + " · " + formatVia(rec.via)));
      card.append(document.createElement("br"));
      const subText = rec.notes.length > 0 ? formatProvidedNotes(rec.notes.length) : t("noMatch");
      const metricsText = formatRecordMetrics(rec);
      const line = el("small", "", metricsText ? (subText + " · " + metricsText) : subText);
      card.append(line);

      const select = (userClick) => {
        selectedItemKey = rec.deliveryId;
        listEl.querySelectorAll(".pick").forEach((x) => x.setAttribute("aria-selected", x === card ? "true" : "false"));
        syncHash(!userClick);
        renderRecordDetail(rec, ownerProjectId, ownerLang);
        if (userClick && isNarrowScreen()) scrollToSection("detail");
      };
      card.onclick = () => select(true);
      listEl.append(card);
      if (selectedItemKey === rec.deliveryId || (selectedItemKey === null && idx === 0)) {
        firstSelect = () => select(false);
      }
    });
    if (!firstSelect && filtered.length > 0) {
      selectedItemKey = filtered[0].deliveryId;
      const firstBtn = listEl.querySelector(".pick");
      if (firstBtn) firstBtn.setAttribute("aria-selected", "true");
      syncHash(true);
      renderRecordDetail(filtered[0], ownerProjectId, ownerLang);
    } else if (firstSelect) {
      firstSelect();
    }
  }

  function renderRecordDetail(rec, ownerProjectId, ownerLang) {
    if (
      viewMode !== "project" ||
      activeTab !== "records" ||
      (ownerProjectId && activeProjectId !== ownerProjectId) ||
      (ownerLang && resolvedLangCode() !== ownerLang)
    ) {
      ensureMatchingTabData("records");
      return;
    }
    const detailEl = $("detail");
    detailEl.replaceChildren();
    detailEl.append(makeMobileBackButton());

    const metaCard = el("div", "card");
    metaCard.append(el("div", "card-title", formatTime(rec.createdAt) + " · " + formatVia(rec.via)));
    const metaParts = [rec.notes.length > 0 ? formatProvidedNotes(rec.notes.length) : t("noMatch")];
    if (typeof rec.usedBytes === "number") {
      metaParts.push(t("usedBytesPrefix") + " " + rec.usedBytes + " " + t("bytesUnit"));
    }
    if (typeof rec.omittedCount === "number") {
      if (rec.omittedCount > 0) {
        metaParts.push(langIndex() === 2 ? (rec.omittedCount + " omitted") : (t("omittedPrefix") + " " + rec.omittedCount + " " + t("itemsUnit")));
      } else {
        metaParts.push(t("omittedZero"));
      }
    }
    const metaLine = el("small", rec.omittedCount > 0 ? "warn" : "", metaParts.join(" · "));
    metaCard.append(metaLine);
    detailEl.append(metaCard);

    if (!rec.notes || rec.notes.length === 0) {
      detailEl.append(el("div", "card dim", t("noMatch")));
      return;
    }
    for (const n of rec.notes) {
      const card = el("div", "card");
      const top = el("div", "between");
      top.append(el("b", "", n.claimKey));
      const jump = el("button", "link-btn", t("viewCurrentNote"));
      jump.type = "button";
      jump.onclick = () => {
        userNavigated = true;
        switchTab("notes", { selectedKey: n.claimKey, clearFilters: true, replaceHash: false });
      };
      top.append(jump);
      card.append(top);
      card.append(el("small", "", n.revisionId));
      card.append(el("p", "body-text", n.summary));
      detailEl.append(card);
    }
  }

  function renderNotesView() {
    const data = ensureMatchingTabData("notes");
    if (!data) return;
    const ownerProjectId = tabData.projectId;
    const listEl = $("list");
    const detailEl = $("detail");
    listEl.replaceChildren();
    detailEl.replaceChildren();
    activeNoteRevisionId = null;

    if (setStatusBanner(data.status)) {
      currentListKeys = [];
      selectedItemKey = null;
      syncHash(true);
      return;
    }

    const bar = el("div", "bar");
    const searchRow = el("div", "search-row");
    const input = el("input", "search");
    input.id = "notesSearchInput";
    input.type = "search";
    input.placeholder = t("searchPlaceholder");
    input.value = searchQuery;

    const remBtn = el("button", "secondary", t("rememberBtn"));
    remBtn.type = "button";
    const rememberPanel = el("div", "inline-form");
    rememberPanel.id = "rememberFormPanel";
    const initialRemDraft = getOrCreateRememberDraft(ownerProjectId);
    rememberPanel.hidden = !initialRemDraft.open;

    const renderRememberForm = () => {
      const draft = getOrCreateRememberDraft(ownerProjectId);
      rememberPanel.replaceChildren();
      rememberPanel.append(el("div", "card-title", copyableCommands ? t("rememberTitle") : t("rememberTitleWin")));
      const remHint = el("small", "dim prose", copyableCommands ? t("cmdReadOnlyHint") : t("cmdReadOnlyHintWin"));
      remHint.style.display = "block";
      remHint.style.marginBottom = "8px";
      rememberPanel.append(remHint);

      const addInput = (labelText, ph, isTextarea, fieldKey) => {
        const f = el("div", "field");
        f.append(el("label", "", labelText));
        const inp = el(isTextarea ? "textarea" : "input");
        if (!isTextarea) inp.type = "text";
        if (ph) inp.placeholder = ph;
        inp.value = draft[fieldKey] || "";
        inp.oninput = () => {
          draft[fieldKey] = inp.value;
        };
        f.append(inp);
        rememberPanel.append(f);
        return inp;
      };

      const keyInp = addInput(t("keyLabel"), t("keyPh"), false, "key");
      const sumInp = addInput(t("summaryReqLabel"), t("summaryPh"), true, "summary");
      const condInp = addInput(t("conditionsOptLabel"), "", false, "conditions");
      const tagsInp = addInput(t("tagsOptLabel"), "release,api", false, "tags");

      const errSlot = el("div", "bad");
      const outSlot = el("div");
      const btnRow = el("div", "row");
      const buildBtn = el("button", "primary", copyableCommands ? t("buildCmdBtn") : t("buildArgsBtn"));
      buildBtn.type = "button";
      buildBtn.onclick = async () => {
        errSlot.textContent = "";
        outSlot.replaceChildren();
        const k = keyInp.value.trim();
        const s = sumInp.value.trim();
        if (!k || !s) {
          errSlot.textContent = t("fillRequiredErr");
          return;
        }
        const snap = captureViewContext();
        const seq = ++rememberCmdReqSeq;
        const params = new URLSearchParams({ kind: "remember", key: k, summary: s });
        if (condInp.value.trim()) params.set("conditions", condInp.value.trim());
        if (tagsInp.value.trim()) params.set("tags", tagsInp.value.trim());
        try {
          const res = await apiGet("/api/projects/" + encodeURIComponent(snap.projectId) + "/command?" + params.toString());
          const curDraft = rememberDrafts.get(String(snap.projectId || ""));
          if (seq !== rememberCmdReqSeq || !isCurrentView(snap) || !curDraft || !curDraft.open) return;
          outSlot.replaceChildren(makeCommandBlock(t("generatedCmdTitle"), res.command, res.args, {
            winLabel: t("generatedArgsTitle"),
          }));
        } catch (err) {
          const curDraft = rememberDrafts.get(String(snap.projectId || ""));
          if (seq !== rememberCmdReqSeq || !isCurrentView(snap) || !curDraft || !curDraft.open) return;
          errSlot.textContent = t("loadError") + ": " + String(err && err.message ? err.message : err);
        }
      };
      btnRow.append(buildBtn);
      rememberPanel.append(btnRow, errSlot, outSlot);
    };

    if (initialRemDraft.open) renderRememberForm();
    remBtn.onclick = () => {
      const draft = getOrCreateRememberDraft(ownerProjectId);
      draft.open = !draft.open;
      rememberPanel.hidden = !draft.open;
      if (draft.open && rememberPanel.childNodes.length === 0) {
        renderRememberForm();
      }
    };

    searchRow.append(input, remBtn);
    bar.append(searchRow, rememberPanel);

    const tagsContainer = el("div", "row");
    bar.append(tagsContainer);
    listEl.append(bar);

    const listContainer = el("div");
    listEl.append(listContainer);

    const fetchNotesForQuery = async () => {
      const snap = captureViewContext();
      const querySnap = searchQuery;
      const seq = ++notesRequestSeq;
      const qs = new URLSearchParams({ lang: snap.lang });
      if (querySnap.trim().length > 0) qs.set("q", querySnap.trim());
      try {
        const nextData = await apiGet("/api/projects/" + encodeURIComponent(snap.projectId) + "/notes?" + qs.toString());
        if (seq !== notesRequestSeq || !isCurrentView(snap) || searchQuery !== querySnap) return;
        tabData = wrapTabData(nextData, snap.projectId, "notes", snap.lang);
        renderNotesTagsRow(tagsContainer, listContainer, detailEl);
        renderNotesListAndDetail(listContainer, detailEl, tagsContainer);
      } catch (err) {
        if (seq !== notesRequestSeq || !isCurrentView(snap) || searchQuery !== querySnap) return;
        listContainer.replaceChildren(el("div", "card bad", t("loadError") + ": " + String(err && err.message ? err.message : err)));
      }
    };

    input.oninput = () => {
      searchQuery = input.value;
      if (searchTimer !== null) clearTimeout(searchTimer);
      const scheduledSnap = captureViewContext();
      searchTimer = setTimeout(() => {
        searchTimer = null;
        if (!isCurrentView(scheduledSnap)) return;
        fetchNotesForQuery();
      }, 150);
    };
    input.onkeydown = (ev) => {
      if (ev.key === "Enter") {
        searchQuery = input.value;
        if (searchTimer !== null) { clearTimeout(searchTimer); searchTimer = null; }
        fetchNotesForQuery();
      }
    };

    renderNotesTagsRow(tagsContainer, listContainer, detailEl);
    renderNotesListAndDetail(listContainer, detailEl, tagsContainer);
  }

  function renderNotesTagsRow(tagsContainer, listContainer, detailEl) {
    const data = ensureMatchingTabData("notes");
    if (!data) return;
    tagsContainer.replaceChildren();
    const tags = data.tags || [];
    if (tags.length === 0 && !selectedTag) return;

    const allBtn = el("button", "tag" + (selectedTag === "" ? " active" : ""), t("allFilter"));
    allBtn.type = "button";
    allBtn.onclick = () => {
      selectedTag = "";
      renderNotesTagsRow(tagsContainer, listContainer, detailEl);
      renderNotesListAndDetail(listContainer, detailEl, tagsContainer);
    };
    tagsContainer.append(allBtn);

    let seenSelected = false;
    for (const item of tags) {
      if (item.tag === selectedTag) seenSelected = true;
      const b = el("button", "tag" + (selectedTag === item.tag ? " active" : ""), item.tag + " (" + item.count + ")");
      b.type = "button";
      b.onclick = () => {
        selectedTag = selectedTag === item.tag ? "" : item.tag;
        renderNotesTagsRow(tagsContainer, listContainer, detailEl);
        renderNotesListAndDetail(listContainer, detailEl, tagsContainer);
      };
      tagsContainer.append(b);
    }
    if (selectedTag && !seenSelected) {
      const b = el("button", "tag active", selectedTag + " (0)");
      b.type = "button";
      b.onclick = () => {
        selectedTag = "";
        renderNotesTagsRow(tagsContainer, listContainer, detailEl);
        renderNotesListAndDetail(listContainer, detailEl, tagsContainer);
      };
      tagsContainer.append(b);
    }
  }

  function trustLabel(trust, validity) {
    if (validity === "disputed") return { text: t("disputed"), cls: "warn" };
    if (trust === "confirmed") return { text: t("confirmed"), cls: "ok" };
    if (trust === "auto") return { text: t("autoTier"), cls: "warn" };
    return { text: t("proposedTier"), cls: "warn" };
  }

  function syncNotesLeftSelection(claimKey) {
    const cards = $("list").querySelectorAll(".pick[data-key]");
    let found = false;
    cards.forEach((x) => {
      const match = x.dataset.key === claimKey;
      if (match) found = true;
      x.setAttribute("aria-selected", match ? "true" : "false");
    });
    return found;
  }

  function renderNotesListAndDetail(listContainer, detailEl, tagsContainer) {
    const data = ensureMatchingTabData("notes");
    if (!data) return;
    listContainer.replaceChildren();
    const allNotes = data.notes || [];
    const totalNotes = typeof data.total === "number" ? data.total : allNotes.length;
    const filtered = selectedTag
      ? allNotes.filter((n) => (n.tags || []).includes(selectedTag))
      : allNotes;

    if (filtered.length === 0) {
      currentListKeys = [];
      selectedItemKey = null;
      syncHash(true);
      const hasFilter = searchQuery.trim().length > 0 || selectedTag !== "";
      const emptyCard = el("div", "card dim");
      if (totalNotes === 0 && !hasFilter) {
        emptyCard.textContent = t("noNotes");
      } else {
        emptyCard.append(el("div", "", t("noFilteredNotes")));
        const clr = el("button", "secondary", t("clearFilters"));
        clr.type = "button";
        clr.style.marginTop = "8px";
        clr.onclick = () => {
          searchQuery = "";
          selectedTag = "";
          selectedItemKey = null;
          reloadProjectView({ preserveSelection: false });
        };
        emptyCard.append(clr);
      }
      listContainer.append(emptyCard);
      detailEl.replaceChildren();
      return;
    }
    currentListKeys = filtered.map((n) => n.claimKey);

    let firstSelect = null;
    filtered.forEach((n, idx) => {
      const card = el("button", "card pick");
      card.type = "button";
      card.dataset.key = n.claimKey;
      const top = el("div", "between");
      const titleWrap = el("span");
      titleWrap.append(el("b", "", n.claimKey));
      if (n.translation && n.translation.summary) {
        titleWrap.append(el("span", "pill", t("trBadge")));
      }
      top.append(titleWrap);
      const badge = trustLabel(n.trust, n.validity);
      top.append(el("small", badge.cls, badge.text));
      card.append(top);

      const summaryText = (n.translation && n.translation.summary) ? n.translation.summary : n.summary;
      card.append(el("div", "dim", summaryText));

      const select = (userClick) => {
        const alreadyDisplayed = Boolean(
          userClick &&
          selectedItemKey === n.claimKey &&
          activeNoteRevisionId !== null &&
          detailEl.childNodes.length > 0
        );
        selectedItemKey = n.claimKey;
        syncNotesLeftSelection(n.claimKey);
        syncHash(!userClick);
        if (!alreadyDisplayed) {
          loadAndRenderNoteDetail(n.claimKey);
        }
        if (userClick && isNarrowScreen()) scrollToSection("detail");
      };
      card.onclick = () => select(true);
      listContainer.append(card);
      if (selectedItemKey === n.claimKey || (selectedItemKey === null && idx === 0)) {
        firstSelect = () => select(false);
      }
    });
    if (!firstSelect && filtered.length > 0) {
      const firstNote = filtered[0];
      selectedItemKey = firstNote.claimKey;
      syncNotesLeftSelection(firstNote.claimKey);
      syncHash(true);
      loadAndRenderNoteDetail(firstNote.claimKey);
    } else if (firstSelect) {
      firstSelect();
    }
  }

  async function loadAndRenderNoteDetail(claimKey) {
    if (!hasMatchingTabData("notes")) {
      ensureMatchingTabData("notes");
      return;
    }
    const detailEl = $("detail");
    const snap = captureViewContext();
    const reqSeq = ++noteDetailReqSeq;
    const cacheKey = noteDetailCacheKey(snap.projectId, claimKey, snap.lang);
    if (noteDetailCache.has(cacheKey)) {
      if (isCurrentView(snap, { selectedKey: claimKey }) && hasMatchingTabData("notes")) {
        renderNoteDetail(noteDetailCache.get(cacheKey), snap.projectId, snap.lang);
      }
      return;
    }
    activeNoteRevisionId = null;
    detailEl.replaceChildren(makeMobileBackButton(), el("div", "card dim", t("loading")));
    try {
      const url = "/api/projects/" + encodeURIComponent(snap.projectId) + "/notes/" + encodeURIComponent(claimKey) + "?lang=" + encodeURIComponent(snap.lang);
      const note = await apiGet(url);
      if (reqSeq !== noteDetailReqSeq || !isCurrentView(snap, { selectedKey: claimKey }) || !hasMatchingTabData("notes")) {
        return;
      }
      noteDetailCache.set(cacheKey, note);
      renderNoteDetail(note, snap.projectId, snap.lang);
    } catch (err) {
      if (reqSeq !== noteDetailReqSeq || !isCurrentView(snap, { selectedKey: claimKey }) || !hasMatchingTabData("notes")) {
        return;
      }
      detailEl.replaceChildren(makeMobileBackButton(), el("div", "card bad", t("loadError") + ": " + String(err && err.message ? err.message : err)));
    }
  }

  function renderNoteDetail(note, noteProjectId, noteLang) {
    const ownerProjectId = noteProjectId || activeProjectId;
    const ownerLang = noteLang || resolvedLangCode();
    if (
      viewMode !== "project" ||
      activeTab !== "notes" ||
      activeProjectId !== ownerProjectId ||
      resolvedLangCode() !== ownerLang
    ) {
      ensureMatchingTabData("notes");
      return;
    }
    const detailEl = $("detail");
    detailEl.replaceChildren();
    detailEl.append(makeMobileBackButton());
    activeNoteRevisionId = note.revisionId;

    const card = el("div", "card");
    const top = el("div", "between");
    top.append(el("div", "card-title", note.claimKey));
    const rightMeta = el("div", "row");
    const badge = trustLabel(note.trust, note.validity);
    rightMeta.append(el("small", badge.cls, badge.text));
    const correctBtn = el("button", "secondary", t("correctThisBtn"));
    correctBtn.type = "button";
    rightMeta.append(correctBtn);
    top.append(rightMeta);
    card.append(top);

    const metaParts = [t("updatedLabel") + " " + formatTime(note.updatedAt)];
    if (note.uses > 0) {
      metaParts.push(formatProvidedTimes(note.uses));
    }
    card.append(el("small", "", metaParts.join(" · ")));

    // Inline correction command builder (draft isolated per projectId + revisionId)
    const cKey = correctDraftKey(ownerProjectId, note.revisionId);
    const correctPanel = el("div", "inline-form");
    correctPanel.id = "correctFormPanel";
    const existingCorrectDraft = correctDrafts.get(cKey);
    correctPanel.hidden = !(existingCorrectDraft && existingCorrectDraft.open);
    const defaultCorrectFieldText = (field) => {
      if (field === "summary") return note.summary || "";
      if (field === "conditions") return note.conditions || "";
      if (field === "detail") return note.detail || "";
      if (field === "tags") return (note.tags || []).join(",");
      return "";
    };
    const getOrCreateCorrectDraft = () => {
      let d = correctDrafts.get(cKey);
      if (!d) {
        d = {
          open: false,
          field: "summary",
          text: defaultCorrectFieldText("summary"),
          reason: "",
          textEdited: false,
        };
        correctDrafts.set(cKey, d);
      }
      return d;
    };
    const renderCorrectForm = () => {
      const draft = getOrCreateCorrectDraft();
      correctPanel.replaceChildren();
      correctPanel.append(el("div", "card-title", copyableCommands ? t("correctTitle") : t("correctTitleWin")));
      const corHint = el("small", "dim prose", copyableCommands ? t("cmdReadOnlyHint") : t("cmdReadOnlyHintWin"));
      corHint.style.display = "block";
      corHint.style.marginBottom = "8px";
      correctPanel.append(corHint);

      const fieldWrap = el("div", "field");
      fieldWrap.append(el("label", "", t("fieldLabel")));
      const fieldSel = el("select");
      setOptions(fieldSel, [
        ["summary", formatFieldName("summary")],
        ["conditions", formatFieldName("conditions")],
        ["detail", formatFieldName("detail")],
        ["tags", formatFieldName("tags")],
        ["label", formatFieldName("label")],
      ], draft.field || "summary");
      fieldWrap.append(fieldSel);
      correctPanel.append(fieldWrap);

      const textWrap = el("div", "field");
      textWrap.append(el("label", "", t("correctTextLabel")));
      const textInp = el("textarea");
      textInp.value = draft.textEdited ? draft.text : defaultCorrectFieldText(fieldSel.value);
      textWrap.append(textInp);
      correctPanel.append(textWrap);

      const reasonWrap = el("div", "field");
      reasonWrap.append(el("label", "", t("correctReasonLabel")));
      const reasonInp = el("input");
      reasonInp.type = "text";
      reasonInp.value = draft.reason || "";
      reasonWrap.append(reasonInp);
      correctPanel.append(reasonWrap);

      fieldSel.onchange = () => {
        draft.field = fieldSel.value;
        draft.text = defaultCorrectFieldText(fieldSel.value);
        draft.textEdited = false;
        textInp.value = draft.text;
      };
      textInp.oninput = () => {
        draft.text = textInp.value;
        draft.textEdited = textInp.value !== defaultCorrectFieldText(fieldSel.value);
      };
      reasonInp.oninput = () => {
        draft.reason = reasonInp.value;
      };

      const errSlot = el("div", "bad");
      const outSlot = el("div");
      const genBtn = el("button", "primary", copyableCommands ? t("buildCmdBtn") : t("buildArgsBtn"));
      genBtn.type = "button";
      genBtn.onclick = async () => {
        errSlot.textContent = "";
        outSlot.replaceChildren();
        const textVal = textInp.value.trim();
        const reasonVal = reasonInp.value.trim();
        if (!textVal || !reasonVal) {
          errSlot.textContent = t("fillRequiredErr");
          return;
        }
        const snap = captureViewContext();
        if (snap.projectId !== ownerProjectId) return;
        const expectedRevId = note.revisionId;
        const seq = ++correctCmdReqSeq;
        const params = new URLSearchParams({
          kind: "correct",
          id: expectedRevId,
          field: fieldSel.value,
          text: textVal,
          reason: reasonVal,
        });
        try {
          const res = await apiGet("/api/projects/" + encodeURIComponent(snap.projectId) + "/command?" + params.toString());
          const curDraft = correctDrafts.get(correctDraftKey(snap.projectId, expectedRevId));
          if (seq !== correctCmdReqSeq || !isCurrentView(snap, { selectedKey: note.claimKey }) || !curDraft || !curDraft.open) {
            return;
          }
          outSlot.replaceChildren(makeCommandBlock(t("generatedCmdTitle"), res.command, res.args, {
            winLabel: t("generatedArgsTitle"),
          }));
        } catch (err) {
          const curDraft = correctDrafts.get(correctDraftKey(snap.projectId, expectedRevId));
          if (seq !== correctCmdReqSeq || !isCurrentView(snap, { selectedKey: note.claimKey }) || !curDraft || !curDraft.open) {
            return;
          }
          errSlot.textContent = t("loadError") + ": " + String(err && err.message ? err.message : err);
        }
      };
      correctPanel.append(genBtn, errSlot, outSlot);
    };
    if (existingCorrectDraft && existingCorrectDraft.open) renderCorrectForm();
    correctBtn.onclick = () => {
      const draft = getOrCreateCorrectDraft();
      draft.open = !draft.open;
      correctPanel.hidden = !draft.open;
      if (draft.open && correctPanel.childNodes.length === 0) {
        renderCorrectForm();
      }
    };
    card.append(correctPanel);

    const origKey = showingOriginalKey(ownerProjectId, note.revisionId);
    const hasTr = Boolean(note.translation && (note.translation.summary || note.translation.detail || note.translation.conditions));
    const showOrig = showingOriginal.has(origKey);
    if (hasTr) {
      const trBar = el("div", "row");
      trBar.style.marginTop = "6px";
      trBar.append(el("span", "pill", t("trBadge")));
      const toggle = el("button", "link-btn", showOrig ? t("showTr") : t("showOrig"));
      toggle.type = "button";
      toggle.onclick = () => {
        if (showingOriginal.has(origKey)) showingOriginal.delete(origKey);
        else showingOriginal.add(origKey);
        renderNoteDetail(note, ownerProjectId, ownerLang);
      };
      trBar.append(toggle);
      card.append(trBar);
    }

    const effectiveSummary = (hasTr && !showOrig && note.translation.summary) ? note.translation.summary : note.summary;
    const effectiveConditions = (hasTr && !showOrig && note.translation.conditions) ? note.translation.conditions : note.conditions;
    const effectiveDetail = (hasTr && !showOrig && note.translation.detail) ? note.translation.detail : note.detail;

    card.append(el("p", "body-text", effectiveSummary));

    if (effectiveConditions && effectiveConditions.trim().length > 0) {
      card.append(el("div", "sec-title", t("conditionsTitle")));
      card.append(el("div", "body-text dim", effectiveConditions));
    }

    if (effectiveDetail && effectiveDetail.trim().length > 0 && effectiveDetail.trim() !== effectiveSummary.trim()) {
      card.append(el("div", "sec-title", t("detailTitle")));
      card.append(el("div", "body-text", effectiveDetail));
    }

    if (note.tags && note.tags.length > 0) {
      const tagsRow = el("div", "row");
      tagsRow.style.marginTop = "8px";
      for (const tg of note.tags) {
        tagsRow.append(el("span", "tag", tg));
      }
      card.append(tagsRow);
    }

    if (note.history && note.history.length > 0) {
      card.append(el("div", "sec-title", t("historyTitle")));
      for (const h of note.history) {
        const line = el("div", "diff-line");
        const head = el("small", "", h.revisionId + " · " + formatTime(h.createdAt) + " · " + (h.current ? t("curVer") : t("oldVer")));
        line.append(head);
        if (!h.current && h.summary) {
          line.append(el("div", "dim prose", h.summary));
        }
        card.append(line);
      }
    }

    if (note.links && note.links.length > 0) {
      card.append(el("div", "sec-title", t("linksTitle")));
      for (const lk of note.links) {
        const row = el("div", "diff-line");
        row.append(el("span", "pill", formatLinkKind(lk.kind)));
        row.append(" ");
        const btn = el("button", "link-btn", lk.claimKey);
        btn.type = "button";
        btn.onclick = () => {
          selectedItemKey = lk.claimKey;
          syncHash(false);
          const foundInList = hasMatchingTabData("notes") && syncNotesLeftSelection(lk.claimKey);
          if (foundInList) {
            loadAndRenderNoteDetail(lk.claimKey);
            if (isNarrowScreen()) scrollToSection("detail");
          } else {
            selectedTag = "";
            searchQuery = "";
            reloadProjectView({ preserveSelection: false });
          }
        };
        row.append(btn);
        card.append(row);
      }
    }

    if (note.corrections && note.corrections.length > 0) {
      card.append(el("div", "sec-title", t("correctionsTitle")));
      for (const c of note.corrections) {
        const row = el("div", "diff-line");
        const headParts = [t("fieldLabel") + ": " + formatFieldName(c.field), formatTime(c.correctedAt)];
        if (c.correctedBy) headParts.push(t("correctedByLabel") + ": " + c.correctedBy);
        row.append(el("small", "", headParts.join(" · ")));
        if (c.originalText) {
          row.append(el("div", "dim prose", t("origTextLabel") + ": " + c.originalText));
          row.append(el("div", "prose", t("newTextLabel") + ": " + c.correctedText));
        } else {
          row.append(el("div", "prose", c.correctedText));
        }
        if (c.reason) row.append(el("small", "", t("reasonLabel") + ": " + c.reason));
        card.append(row);
      }
    }

    if (note.sources && note.sources.length > 0) {
      card.append(el("div", "sec-title", t("sourcesTitle")));
      for (const s of note.sources) {
        const row = el("div", "diff-line");
        row.append(el("span", "pill", formatSourceKind(s.kind)));
        row.append(" ");
        row.append(el("code", "source-code", s.pointer));
        card.append(row);
      }
    }

    detailEl.append(card);
  }

  function makeArgsBlock(label, args, options) {
    const opts = options || {};
    const programParts = Array.isArray(opts.program)
      ? opts.program
      : (typeof opts.program === "string" && opts.program.length > 0
          ? [opts.program]
          : sessionProgram);
    const wrap = el("div");
    wrap.append(el("div", "sec-title", label));
    wrap.append(el("div", "banner warn", t("winNoCopyCmdNotice")));
    if (opts.hint) {
      const hintEl = el("small", "dim prose", opts.hint);
      hintEl.style.display = "block";
      hintEl.style.marginBottom = "4px";
      wrap.append(hintEl);
    }
    const box = el("div", "args-box");
    const kv = el("div", "kv");
    box.append(kv);
    wrap.append(box);

    const fillRows = (list) => {
      kv.replaceChildren();
      const addRow = (k, v) => {
        kv.append(el("small", "", k));
        kv.append(el("code", "", v));
      };
      kv.append(el("small", "", t("argProgram")));
      if (programParts.length <= 1) {
        kv.append(el("code", "", programParts[0] || "learning-scientist"));
      } else {
        const stack = el("div", "arg-stack");
        for (const part of programParts) {
          stack.append(el("code", "", String(part)));
        }
        kv.append(stack);
      }
      const arr = Array.isArray(list) ? list : [];
      let i = 0;
      while (i < arr.length) {
        const cur = String(arr[i]);
        if (cur === "--apply") {
          addRow(t("argFlag"), cur);
          i += 1;
        } else if (cur.startsWith("--") && i + 1 < arr.length) {
          addRow(cur, String(arr[i + 1]));
          i += 2;
        } else if (cur.startsWith("--")) {
          addRow(t("argFlag"), cur);
          i += 1;
        } else {
          addRow(t("argSubcommand"), cur);
          i += 1;
        }
      }
    };

    fillRows(args);
    wrap.updateArgs = (nextArgs) => {
      fillRows(nextArgs);
    };
    return wrap;
  }

  function makeCommandBlock(label, command, args, options) {
    const opts = options || {};
    if (copyableCommands && typeof command === "string") {
      return makeCopyBlock(label, command, opts);
    }
    return makeArgsBlock(opts.winLabel || label, args || [], opts);
  }

  function makeCopyBlock(label, command, options) {
    const opts = options || {};
    const copyLabel = opts.copyLabel || t("copy");
    const wrap = el("div");
    wrap.append(el("div", "sec-title", label));
    if (opts.hint) {
      const hintEl = el("small", "dim prose", opts.hint);
      hintEl.style.display = "block";
      hintEl.style.marginBottom = "4px";
      wrap.append(hintEl);
    }
    const row = el("div", "cmd-row");
    const pre = el("pre", "", command);
    row.append(pre);
    let currentCommand = command;
    const btn = el("button", "secondary", copyLabel);
    btn.type = "button";
    btn.disabled = Boolean(opts.disabled);
    btn.onclick = async () => {
      if (btn.disabled) return;
      try {
        await navigator.clipboard.writeText(currentCommand);
        btn.textContent = t("copied");
        setTimeout(() => { btn.textContent = copyLabel; }, 1500);
      } catch {
        // Clipboard unavailable in restricted context.
      }
    };
    row.append(btn);
    wrap.append(row);
    wrap.updateCommand = (nextCmd) => {
      currentCommand = nextCmd;
      pre.textContent = nextCmd;
    };
    wrap.setCopyDisabled = (isDisabled) => {
      btn.disabled = Boolean(isDisabled);
    };
    return wrap;
  }

  function renderPendingView() {
    const data = ensureMatchingTabData("pending");
    if (!data) return;
    const ownerProjectId = tabData.projectId;
    const ownerLang = tabData.lang;
    const listEl = $("list");
    const detailEl = $("detail");
    listEl.replaceChildren();
    detailEl.replaceChildren();

    if (setStatusBanner(data.status)) {
      currentListKeys = [];
      selectedItemKey = null;
      syncHash(true);
      return;
    }

    const proposals = data.proposals || [];
    const conflicts = data.conflicts || [];
    const items = [
      ...proposals.map((p) => ({ kind: "proposal", key: "p:" + p.id, data: p })),
      ...conflicts.map((c) => ({ kind: "conflict", key: "c:" + c.claimKey, data: c })),
    ];

    if (items.length === 0) {
      currentListKeys = [];
      selectedItemKey = null;
      syncHash(true);
      listEl.append(el("div", "card dim", t("noPending")));
      return;
    }
    currentListKeys = items.map((x) => x.key);

    let firstSelect = null;
    items.forEach((item, idx) => {
      const card = el("button", "card pick");
      card.type = "button";
      card.dataset.key = item.key;
      if (item.kind === "proposal") {
        card.append(el("b", "", t("proposalLabel") + " " + item.data.claimKey));
        card.append(document.createElement("br"));
        card.append(el("small", "", item.data.summary));
      } else {
        card.append(el("b", "warn", t("conflictLabel") + " " + item.data.claimKey));
        card.append(document.createElement("br"));
        const count = typeof item.data.count === "number" ? item.data.count : (item.data.summaries || []).length;
        card.append(el("small", "", formatConflictCount(count)));
      }
      const select = (userClick) => {
        selectedItemKey = item.key;
        listEl.querySelectorAll(".pick").forEach((x) => x.setAttribute("aria-selected", x === card ? "true" : "false"));
        syncHash(!userClick);
        renderPendingDetail(item, ownerProjectId, ownerLang);
        if (userClick && isNarrowScreen()) scrollToSection("detail");
      };
      card.onclick = () => select(true);
      listEl.append(card);
      if (selectedItemKey === item.key || (selectedItemKey === null && idx === 0)) {
        firstSelect = () => select(false);
      }
    });
    if (!firstSelect && items.length > 0) {
      selectedItemKey = items[0].key;
      const firstBtn = listEl.querySelector(".pick");
      if (firstBtn) firstBtn.setAttribute("aria-selected", "true");
      syncHash(true);
      renderPendingDetail(items[0], ownerProjectId, ownerLang);
    } else if (firstSelect) {
      firstSelect();
    }
  }

  function renderPendingDetail(item, ownerProj, ownerLang) {
    const ownerProjectId = ownerProj || activeProjectId;
    if (
      viewMode !== "project" ||
      activeTab !== "pending" ||
      activeProjectId !== ownerProjectId ||
      (ownerLang && resolvedLangCode() !== ownerLang)
    ) {
      ensureMatchingTabData("pending");
      return;
    }
    rejectReqSeq += 1;
    if (reasonTimer !== null) {
      clearTimeout(reasonTimer);
      reasonTimer = null;
    }
    const detailEl = $("detail");
    detailEl.replaceChildren();
    detailEl.append(makeMobileBackButton());

    const card = el("div", "card");
    if (item.kind === "proposal") {
      const p = item.data;
      const propKey = proposalCacheKey(ownerProjectId, p.id);
      const head = el("div", "row");
      head.append(el("div", "card-title", p.claimKey));
      head.append(el("span", "pill warn", t("proposedTier")));
      card.append(head);
      card.append(el("p", "body-text", p.summary));
      if (p.conditions && p.conditions.trim().length > 0) {
        card.append(el("div", "sec-title", t("conditionsTitle")));
        card.append(el("div", "dim prose", p.conditions));
      }
      if (p.tags && p.tags.length > 0) {
        const row = el("div", "row");
        for (const tg of p.tags) row.append(el("span", "tag", tg));
        card.append(row);
      }
      card.append(el("p", "dim", t("confirmInTerm")));
      const defaultConfirmCmd = p.commands && p.commands.confirm ? p.commands.confirm : null;
      const defaultConfirmArgs = p.args && Array.isArray(p.args.confirm) ? p.args.confirm : [];
      card.append(makeCommandBlock(t("confirmCmd"), defaultConfirmCmd, defaultConfirmArgs, {
        winLabel: t("confirmArgsTitle"),
        hint: t("confirmCmdHint"),
      }));

      const reasonField = el("div", "field");
      reasonField.style.marginTop = "12px";
      const reasonLab = el("label", "", t("rejectReasonLabel"));
      const reasonInp = el("input");
      reasonInp.type = "text";
      reasonInp.placeholder = t("rejectReasonPh");
      const savedReason = proposalReasons.get(propKey) || "";
      reasonInp.value = savedReason;
      const reasonHint = el("small", "dim prose", copyableCommands ? t("rejectReasonHint") : t("rejectReasonHintWin"));
      reasonField.append(reasonLab, reasonInp, reasonHint);
      card.append(reasonField);

      const defaultRejectCmd = p.commands && p.commands.reject ? p.commands.reject : null;
      const defaultRejectArgs = p.args && Array.isArray(p.args.reject) ? p.args.reject : [];
      const cachedReject = proposalRejectCmdCache.get(propKey);
      const hasCachedReject = Boolean(
        savedReason.trim().length > 0 &&
        cachedReject &&
        cachedReject.reason === savedReason &&
        (copyableCommands ? Boolean(cachedReject.command) : Array.isArray(cachedReject.args))
      );
      const rejectBlock = makeCommandBlock(
        t("rejectCmd"),
        hasCachedReject ? cachedReject.command : defaultRejectCmd,
        hasCachedReject ? cachedReject.args : defaultRejectArgs,
        {
          winLabel: t("rejectArgsTitle"),
          copyLabel: t("copyRejectCmd"),
          disabled: !hasCachedReject,
        }
      );
      card.append(rejectBlock);

      const refreshRejectCmd = async (typedReason) => {
        const snap = captureViewContext();
        const expectedItemKey = "p:" + p.id;
        const seq = ++rejectReqSeq;
        if (snap.projectId !== ownerProjectId) return;
        if (typedReason.trim().length === 0) {
          proposalRejectCmdCache.delete(propKey);
          if (copyableCommands && defaultRejectCmd) {
            rejectBlock.updateCommand(defaultRejectCmd);
            rejectBlock.setCopyDisabled(true);
          } else if (typeof rejectBlock.updateArgs === "function") {
            rejectBlock.updateArgs(defaultRejectArgs);
          }
          return;
        }
        const base = "/api/projects/" + encodeURIComponent(snap.projectId) + "/pending";
        const url = base + "?reason=" + encodeURIComponent(typedReason);
        try {
          const updated = await apiGet(url);
          if (seq !== rejectReqSeq || !isCurrentView(snap, { selectedKey: expectedItemKey })) return;
          if ((proposalReasons.get(propKey) || "") !== typedReason) return;
          const found = (updated.proposals || []).find((x) => x.id === p.id);
          if (!found) return;
          if (copyableCommands && found.commands && found.commands.reject) {
            proposalRejectCmdCache.set(propKey, {
              reason: typedReason,
              command: found.commands.reject,
              args: found.args && Array.isArray(found.args.reject) ? found.args.reject : null,
            });
            rejectBlock.updateCommand(found.commands.reject);
            rejectBlock.setCopyDisabled(reasonInp.value.trim().length === 0);
          } else if (!copyableCommands && found.args && Array.isArray(found.args.reject)) {
            proposalRejectCmdCache.set(propKey, {
              reason: typedReason,
              command: null,
              args: found.args.reject,
            });
            if (typeof rejectBlock.updateArgs === "function") {
              rejectBlock.updateArgs(found.args.reject);
            }
          }
        } catch {
          if (seq !== rejectReqSeq || !isCurrentView(snap, { selectedKey: expectedItemKey })) return;
          // Keep previous command/args text and disabled state on transient error.
        }
      };

      if (savedReason.trim().length > 0) {
        refreshRejectCmd(savedReason);
      }

      reasonInp.oninput = () => {
        const val = reasonInp.value;
        proposalReasons.set(propKey, val);
        if (reasonTimer !== null) clearTimeout(reasonTimer);
        if (val.trim().length === 0) {
          reasonTimer = null;
          rejectReqSeq += 1;
          proposalRejectCmdCache.delete(propKey);
          if (copyableCommands && defaultRejectCmd) {
            rejectBlock.updateCommand(defaultRejectCmd);
            rejectBlock.setCopyDisabled(true);
          } else if (typeof rejectBlock.updateArgs === "function") {
            rejectBlock.updateArgs(defaultRejectArgs);
          }
          return;
        }
        if (typeof rejectBlock.setCopyDisabled === "function") {
          rejectBlock.setCopyDisabled(true);
        }
        const scheduledSnap = captureViewContext();
        const expectedItemKey = "p:" + p.id;
        reasonTimer = setTimeout(() => {
          reasonTimer = null;
          if (!isCurrentView(scheduledSnap, { selectedKey: expectedItemKey })) return;
          refreshRejectCmd(val);
        }, 160);
      };
    } else {
      const c = item.data;
      const top = el("div", "between");
      top.append(el("div", "card-title warn", t("conflictLabel") + " · " + c.claimKey));
      const jumpBtn = el("button", "link-btn", t("viewRelatedNote"));
      jumpBtn.type = "button";
      jumpBtn.onclick = () => {
        userNavigated = true;
        switchTab("notes", { selectedKey: c.claimKey, clearFilters: true, replaceHash: false });
      };
      top.append(jumpBtn);
      card.append(top);
      const count = typeof c.count === "number" ? c.count : (c.summaries || []).length;
      card.append(el("small", "dim", formatConflictCount(count)));
      for (const s of c.summaries) {
        const sc = el("div", "card");
        sc.style.marginTop = "8px";
        const body = el("div", "body-text", s);
        body.style.margin = "0";
        sc.append(body);
        card.append(sc);
      }
    }
    detailEl.append(card);
  }

  function renderHealthView() {
    const data = ensureMatchingTabData("health");
    if (!data) return;
    const ownerProjectId = tabData.projectId;
    const ownerLang = tabData.lang;
    const listEl = $("list");
    const detailEl = $("detail");
    const prevOtherDetails = listEl.querySelector("details.collapsible");
    const prevOtherOpen = Boolean(prevOtherDetails && prevOtherDetails.open);
    listEl.replaceChildren();
    detailEl.replaceChildren();

    setStatusBanner(data.status);

    const exportBar = el("div", "row");
    exportBar.style.marginBottom = "10px";
    const exportBtn = el("button", "secondary", t("exportReport"));
    exportBtn.type = "button";
    exportBtn.onclick = async () => {
      const snap = captureViewContext();
      const seq = ++reportReqSeq;
      try {
        const rep = await apiGet("/api/projects/" + encodeURIComponent(snap.projectId) + "/report");
        if (seq !== reportReqSeq || !isCurrentView(snap)) return;
        const proj = projects.find((p) => p.id === snap.projectId);
        const safeName = (proj ? proj.name : snap.projectId).replace(/[^a-zA-Z0-9._-]/g, "_");
        const blob = new Blob([JSON.stringify(rep, null, 2) + "\\n"], { type: "application/json" });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url;
        a.download = "learning-scientist-report-" + safeName + ".json";
        document.body.append(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
        exportBtn.textContent = t("exported");
        setTimeout(() => {
          if (isCurrentView(snap)) exportBtn.textContent = t("exportReport");
        }, 1500);
      } catch {
        if (seq !== reportReqSeq || !isCurrentView(snap)) return;
        exportBtn.textContent = t("loadError");
      }
    };
    exportBar.append(exportBtn);
    listEl.append(exportBar);

    const allHosts = data.hosts || [];
    const installedHosts = allHosts.filter((h) => h.installed);
    const uninstalledHosts = allHosts.filter((h) => !h.installed);

    const coreItems = [
      { key: "selfcheck", kind: "selfcheck", data: data.selfcheck },
      { key: "serverConfig", kind: "serverConfig", data: Boolean(data.serverConfig) },
      ...installedHosts.map((h) => ({ key: "host:" + h.host, kind: "host", data: h })),
    ];
    const otherItems = uninstalledHosts.map((h) => ({ key: "host:" + h.host, kind: "host", data: h }));
    const revokeItem = { key: "revoke", kind: "revoke", data: null };

    const allItems = [...coreItems, ...otherItems, revokeItem];
    currentListKeys = allItems.map((x) => x.key);
    let firstSelect = null;

    const buildCard = (item, idx) => {
      const card = el("button", "card pick");
      card.type = "button";
      card.dataset.key = item.key;
      if (item.kind === "selfcheck") {
        const sc = item.data;
        const top = el("div", "between");
        top.append(el("b", "", t("selfcheckTitle")));
        top.append(el("small", sc.ok ? "ok" : "bad", sc.ok ? (t("statusOk") + " · " + formatNoteCount(sc.noteCount)) : formatStatus(data.status)));
        card.append(top);
        card.append(el("small", "", sc.ok ? t("selfcheckOk") : t("selfcheckFail")));
      } else if (item.kind === "serverConfig") {
        const configured = item.data;
        const top = el("div", "between");
        top.append(el("b", "", t("serverConfigTitle")));
        top.append(el("small", configured ? "ok" : "dim", configured ? t("serverConfigYes") : t("serverConfigNo")));
        card.append(top);
        card.append(el("small", "", "mcp.json"));
      } else if (item.kind === "revoke") {
        const top = el("div", "between");
        top.append(el("b", "bad", t("revokeTitle")));
        card.append(top);
        card.append(el("small", "", copyableCommands ? t("revokeSub") : t("revokeSubWin")));
      } else {
        const h = item.data;
        const top = el("div", "between");
        const left = el("span");
        left.append(el("b", "", formatHostName(h.host)));
        if (h.installed && h.fix) {
          left.append(el("span", "pill bad", t("needsFixBadge")));
        }
        top.append(left);
        top.append(el("small", "", t("lastDelivery") + ": " + (h.lastDelivery ? formatTime(h.lastDelivery) : t("never"))));
        card.append(top);
        const badges = el("div", "row");
        badges.style.marginTop = "4px";
        badges.append(el("span", "pill " + (h.hooks ? "ok" : ""), h.hooks ? t("hooksOn") : t("hooksOff")));
        if (h.mcp === null) {
          badges.append(el("span", "pill", t("mcpUnchecked")));
        } else {
          badges.append(el("span", "pill " + (h.mcp ? "ok" : ""), h.mcp ? t("mcpOn") : t("mcpOff")));
        }
        badges.append(el("span", "pill " + (h.rules ? "ok" : ""), h.rules ? t("rulesOn") : t("rulesOff")));
        card.append(badges);
      }

      const select = (userClick) => {
        selectedItemKey = item.key;
        listEl.querySelectorAll(".pick").forEach((x) => x.setAttribute("aria-selected", x === card ? "true" : "false"));
        syncHash(!userClick);
        renderHealthDetail(item, data, ownerProjectId, ownerLang);
        if (userClick && isNarrowScreen()) scrollToSection("detail");
      };
      card.onclick = () => select(true);
      if (selectedItemKey === item.key || (selectedItemKey === null && idx === 0)) {
        firstSelect = () => select(false);
      }
      return card;
    };

    coreItems.forEach((item, idx) => {
      listEl.append(buildCard(item, idx));
    });

    if (otherItems.length > 0) {
      const details = el("details", "collapsible");
      if (prevOtherOpen || otherItems.some((x) => x.key === selectedItemKey)) {
        details.open = true;
      }
      details.append(el("summary", "", t("otherIntegrations") + " (" + otherItems.length + ")"));
      otherItems.forEach((item, i) => {
        details.append(buildCard(item, coreItems.length + i));
      });
      listEl.append(details);
    }

    listEl.append(buildCard(revokeItem, coreItems.length + otherItems.length));

    if (!firstSelect && allItems.length > 0) {
      selectedItemKey = allItems[0].key;
      const firstBtn = listEl.querySelector(".pick");
      if (firstBtn) firstBtn.setAttribute("aria-selected", "true");
      syncHash(true);
      renderHealthDetail(allItems[0], data, ownerProjectId, ownerLang);
    } else if (firstSelect) {
      firstSelect();
    }
  }

  function renderHealthDetail(item, healthData, ownerProjectId, ownerLang) {
    if (
      viewMode !== "project" ||
      activeTab !== "health" ||
      (ownerProjectId && activeProjectId !== ownerProjectId) ||
      (ownerLang && resolvedLangCode() !== ownerLang)
    ) {
      ensureMatchingTabData("health");
      return;
    }
    const detailEl = $("detail");
    detailEl.replaceChildren();
    detailEl.append(makeMobileBackButton());

    const card = el("div", "card");
    if (item.kind === "selfcheck") {
      const sc = item.data;
      card.append(el("div", "card-title", t("selfcheckTitle")));
      card.append(el("p", "", sc.ok ? t("selfcheckOk") : t("selfcheckFail")));
      const kv = el("div", "kv");
      const addRow = (k, v) => { kv.append(el("small", "", k)); kv.append(el("span", "", v)); };
      addRow(t("statusField"), formatStatus(healthData.status));
      addRow(t("noteCountField"), formatNoteCount(sc.noteCount));
      if (sc.reason) addRow(t("reasonLabel"), sc.reason);
      card.append(kv);
    } else if (item.kind === "serverConfig") {
      const configured = item.data;
      card.append(el("div", "card-title", t("serverConfigTitle")));
      card.append(el("p", "dim", t("serverConfigDesc")));
      const kv = el("div", "kv");
      const addRow = (k, v) => { kv.append(el("small", "", k)); kv.append(el("span", "", v)); };
      addRow(t("statusField"), configured ? t("serverConfigYes") : t("serverConfigNo"));
      card.append(kv);
    } else if (item.kind === "revoke") {
      card.id = "revokeFormCard";
      card.append(el("div", "card-title bad", t("revokeTitle")));
      card.append(el("div", "banner bad", copyableCommands ? t("revokeRiskBanner") : t("revokeRiskBannerWin")));
      const outSlot = el("div");
      const errSlot = el("div", "bad");
      const genBtn = el("button", "secondary", copyableCommands ? t("buildRevokeBtn") : t("buildRevokeArgsBtn"));
      genBtn.type = "button";
      genBtn.onclick = async () => {
        errSlot.textContent = "";
        outSlot.replaceChildren();
        const snap = captureViewContext();
        const seq = ++revokeCmdReqSeq;
        try {
          const res = await apiGet("/api/projects/" + encodeURIComponent(snap.projectId) + "/command?kind=revoke");
          if (seq !== revokeCmdReqSeq || !isCurrentView(snap, { selectedKey: "revoke" })) return;
          outSlot.replaceChildren(makeCommandBlock(t("generatedCmdTitle"), res.command, res.args, {
            winLabel: t("generatedArgsTitle"),
          }));
        } catch (err) {
          if (seq !== revokeCmdReqSeq || !isCurrentView(snap, { selectedKey: "revoke" })) return;
          errSlot.textContent = t("loadError") + ": " + String(err && err.message ? err.message : err);
        }
      };
      card.append(genBtn, errSlot, outSlot);
    } else {
      const h = item.data;
      card.append(el("div", "card-title", formatHostName(h.host)));
      if (copyableCommands && h.fix) {
        const fixBanner = el("div", "banner warn");
        fixBanner.style.marginTop = "10px";
        fixBanner.append(makeCopyBlock(t("fixCmdTitle"), h.fix));
        card.append(fixBanner);
      }

      card.append(el("div", "sec-title", t("mcpStatusTitle")));
      if (h.mcp === null) {
        if (copyableCommands) {
          card.append(el("div", "dim prose", t("mcpUncheckedDetail")));
          const cmd = mcpCheckCommand(h.host);
          if (cmd) {
            card.append(makeCopyBlock(t("mcpCheckCmd"), cmd));
          }
        } else {
          card.append(el("div", "dim prose", t("mcpUncheckedDetailWin")));
          const info = mcpCheckArgs(h.host);
          if (info) {
            card.append(makeArgsBlock(t("mcpCheckArgsTitle"), info.args, { program: info.program }));
          }
        }
      } else {
        const mcpKv = el("div", "kv");
        mcpKv.append(el("small", "", t("statusField")));
        mcpKv.append(el("span", "", h.mcp ? t("mcpOn") : t("mcpOff")));
        card.append(mcpKv);
        card.append(el("small", "dim", t("mcpOpencodeDetail")));
      }

      const docEntry = (healthData.doctor && healthData.doctor.entries || []).find((e) => e.host === h.host);
      card.append(el("div", "sec-title", t("doctorTitle")));
      if (!docEntry) {
        card.append(el("div", "dim", t("noDoctorEntry")));
      } else {
        const kv = el("div", "kv");
        const addRow = (k, v) => { kv.append(el("small", "", k)); kv.append(el("span", "", String(v))); };
        addRow(t("docConfigValid"), docEntry.configValid ? t("yesVal") : t("noVal"));
        addRow(t("docHostVersion"), docEntry.hostVersion || "-");
        addRow(t("docVersionSupported"), docEntry.versionSupported ? t("yesVal") : t("noVal"));
        addRow(t("docRegistered"), docEntry.registered ? t("yesVal") : t("noVal"));
        addRow(t("docBinary"), formatBinaryStatus(docEntry.binary));
        addRow(t("docAuthorization"), formatAuthStatus(docEntry.authorization));
        card.append(kv);
      }
      if (h.recentRefusals && h.recentRefusals.length > 0) {
        card.append(el("div", "sec-title", t("refusalsTitle")));
        for (const r of h.recentRefusals) {
          card.append(el("div", "diff-line", formatTime(r.ts) + " · " + r.reason));
        }
      }
    }
    detailEl.append(card);
  }

  function formatBudgetValue(val, isProject) {
    if (val === null || val === undefined) {
      return isProject ? t("inheritGlobal") : t("defaultVal");
    }
    return String(val) + " " + t("bytesUnit");
  }

  function formatTagTableValue(val, isProject) {
    if (val === null || val === undefined) {
      return isProject ? t("inheritGlobal") : t("on");
    }
    return t(val ? "on" : "off");
  }

  function formatSettingValue(key, val) {
    if (key === "language") {
      if (val === "system") return t("sys");
      if (val === "zh-CN") return "简体中文";
      if (val === "zh-TW") return "繁體中文";
      return "English";
    }
    if (key === "theme") return t(val === "system" ? "sys" : val);
    if (key === "homePage") return t(val === "notes" ? "notes" : "records");
    if (key === "openLastProject") return t(val ? "on" : "off");
    if (key === "recallBudgetBytes") return formatBudgetValue(val, false);
    if (key === "tagTable") return formatTagTableValue(val, false);
    if (key === "noteLanguages") {
      if (!Array.isArray(val) || val.length === 0) return t("noneVal");
      return val.map((code) => (code === "zh-CN" ? "简体中文" : code === "zh-TW" ? "繁體中文" : code)).join(", ");
    }
    return val === null ? t("noneVal") : String(val);
  }

  function renderSettingsView(replaceHash) {
    viewMode = "settings";
    clearStatusBanner();
    $("main").classList.remove("layout-notes");
    if (!draftSettings) {
      initDraftSettings();
    }
    renderHeader();
    syncHash(Boolean(replaceHash));
    $("pick").hidden = true;
    $("main").hidden = false;

    const listEl = $("list");
    const detailEl = $("detail");
    listEl.replaceChildren();
    detailEl.replaceChildren();

    const formCard = el("div", "card");
    const head = el("div", "between");
    head.append(el("div", "card-title", t("settings")));
    const backBtn = el("button", "link-btn", t("backBtn"));
    backBtn.type = "button";
    backBtn.onclick = () => {
      userNavigated = true;
      returnToProject(false);
    };
    head.append(backBtn);
    formCard.append(head);
    formCard.append(el("p", "dim", t("settingsNote")));

    if (agentReadOnly) {
      formCard.append(el("div", "banner warn", t("agentNotice")));
    }

    const refreshNoticeSlot = el("div");
    refreshNoticeSlot.id = "settingsRefreshNotice";
    formCard.append(refreshNoticeSlot);

    const addSelectField = (id, label, options, key) => {
      const f = el("div", "field");
      const lab = el("label", "", label);
      lab.htmlFor = id;
      const sel = el("select");
      sel.id = id;
      setOptions(sel, options, String(draftSettings[key]));
      sel.onchange = () => {
        draftDirty = true;
        draftSettings[key] = (key === "openLastProject" || key === "tagTable") ? sel.value === "true" : sel.value;
        settingsFeedback = "";
        settingsRefreshBlocked = false;
        updateSettingsRefreshNotice();
        renderSettingsDiffPanel(detailEl);
      };
      f.append(lab, sel);
      formCard.append(f);
    };

    addSelectField("set-lang", t("lang"), [
      ["system", t("sys")],
      ["zh-CN", "简体中文"],
      ["zh-TW", "繁體中文"],
      ["en", "English"],
    ], "language");

    addSelectField("set-theme", t("theme"), [
      ["system", t("sys")],
      ["light", t("light")],
      ["dark", t("dark")],
    ], "theme");

    addSelectField("set-home", t("sHome"), [
      ["records", t("records")],
      ["notes", t("notes")],
    ], "homePage");

    addSelectField("set-last", t("sLast"), [
      ["false", t("off")],
      ["true", t("on")],
    ], "openLastProject");

    const ro = el("div", "field");
    ro.append(el("label", "", t("sLastProject")));
    const lastName = settings.lastProject ? formatProjectName(settings.lastProject) : t("noneVal");
    ro.append(el("small", "", lastName));
    formCard.append(ro);

    const noteLangField = el("div", "field");
    noteLangField.append(el("label", "", t("sNoteLanguages")));
    const noteLangRow = el("div", "row");
    for (const [code, labelText] of NOTE_LANG_OPTIONS) {
      const optLabel = el("label", "check-opt");
      const cb = el("input");
      cb.type = "checkbox";
      cb.id = "set-note-lang-" + code;
      cb.checked = (draftSettings.noteLanguages || []).includes(code);
      cb.onchange = () => {
        draftDirty = true;
        const next = [];
        for (const [optCode] of NOTE_LANG_OPTIONS) {
          const curChecked = optCode === code ? cb.checked : (draftSettings.noteLanguages || []).includes(optCode);
          if (curChecked) next.push(optCode);
        }
        draftSettings.noteLanguages = next;
        settingsFeedback = "";
        settingsRefreshBlocked = false;
        updateSettingsRefreshNotice();
        renderSettingsDiffPanel(detailEl);
      };
      optLabel.append(cb, el("span", "", labelText));
      noteLangRow.append(optLabel);
    }
    noteLangField.append(noteLangRow, el("small", "dim", t("sNoteLanguagesHint")));
    formCard.append(noteLangField);

    // Recall settings section
    formCard.append(el("div", "sec-title", t("recallSettingsTitle")));
    formCard.append(el("div", "banner", t("budgetTightenNote")));

    const budgetField = el("div", "field");
    const budgetLab = el("label", "", t("sRecallBudget"));
    budgetLab.htmlFor = "set-recall-budget";
    const budgetInput = el("input");
    budgetInput.id = "set-recall-budget";
    budgetInput.type = "number";
    budgetInput.min = "2000";
    budgetInput.max = "16000";
    budgetInput.step = "1";
    budgetInput.placeholder = t("sRecallBudgetPh");
    budgetInput.value = draftBudgetRaw;
    budgetInput.oninput = () => {
      draftDirty = true;
      draftBudgetRaw = budgetInput.value;
      const parsed = parseBudgetInput(draftBudgetRaw);
      if (parsed.ok) {
        draftSettings.recallBudgetBytes = parsed.value;
      }
      settingsFeedback = "";
      settingsRefreshBlocked = false;
      updateSettingsRefreshNotice();
      renderSettingsDiffPanel(detailEl);
    };
    budgetField.append(budgetLab, budgetInput);
    formCard.append(budgetField);

    addSelectField("set-tag-table", t("sTagTable"), [
      ["true", t("on")],
      ["false", t("off")],
    ], "tagTable");

    // Per-project override section
    const overrideProjIds = [...new Set([
      ...projects.map((p) => p.id),
      ...Object.keys(settings.projects || {}),
      ...Object.keys(draftSettings.projects || {}),
    ])];
    if (overrideProjIds.length > 0) {
      if (!selectedOverrideProjId || !overrideProjIds.includes(selectedOverrideProjId)) {
        selectedOverrideProjId = overrideProjIds[0];
      }
      formCard.append(el("div", "sec-title", t("projectOverridesTitle")));

      const projSelField = el("div", "field");
      const projSelLab = el("label", "", t("selectOverrideProject"));
      projSelLab.htmlFor = "set-override-proj";
      const projSel = el("select");
      projSel.id = "set-override-proj";
      setOptions(projSel, overrideProjIds.map((id) => [id, formatProjectName(id)]), selectedOverrideProjId);
      projSel.onchange = () => {
        selectedOverrideProjId = projSel.value;
        renderSettingsView(true);
      };
      projSelField.append(projSelLab, projSel);
      formCard.append(projSelField);

      const curOv = draftSettings.projects[selectedOverrideProjId] || {};
      const rawProjB = Object.prototype.hasOwnProperty.call(draftProjBudgetRaw, selectedOverrideProjId)
        ? draftProjBudgetRaw[selectedOverrideProjId]
        : (typeof curOv.recallBudgetBytes === "number" ? String(curOv.recallBudgetBytes) : "");

      const pBudgetField = el("div", "field");
      const pBudgetLab = el("label", "", t("projBudgetLabel"));
      pBudgetLab.htmlFor = "set-proj-budget";
      const pBudgetInput = el("input");
      pBudgetInput.id = "set-proj-budget";
      pBudgetInput.type = "number";
      pBudgetInput.min = "2000";
      pBudgetInput.max = "16000";
      pBudgetInput.step = "1";
      pBudgetInput.placeholder = t("inheritGlobal");
      pBudgetInput.value = rawProjB;
      pBudgetInput.oninput = () => {
        draftDirty = true;
        draftProjBudgetRaw[selectedOverrideProjId] = pBudgetInput.value;
        const parsed = parseBudgetInput(pBudgetInput.value);
        if (parsed.ok) {
          const entry = { ...(draftSettings.projects[selectedOverrideProjId] || {}) };
          if (parsed.value === null) {
            delete entry.recallBudgetBytes;
          } else {
            entry.recallBudgetBytes = parsed.value;
          }
          if (entry.recallBudgetBytes === undefined && entry.tagTable === undefined) {
            delete draftSettings.projects[selectedOverrideProjId];
          } else {
            draftSettings.projects[selectedOverrideProjId] = entry;
          }
        }
        settingsFeedback = "";
        settingsRefreshBlocked = false;
        updateSettingsRefreshNotice();
        renderSettingsDiffPanel(detailEl);
      };
      pBudgetField.append(pBudgetLab, pBudgetInput);
      formCard.append(pBudgetField);

      const pTagField = el("div", "field");
      const pTagLab = el("label", "", t("projTagTableLabel"));
      pTagLab.htmlFor = "set-proj-tag-table";
      const pTagSel = el("select");
      pTagSel.id = "set-proj-tag-table";
      const curProjTagVal = typeof curOv.tagTable === "boolean" ? String(curOv.tagTable) : "";
      setOptions(pTagSel, [
        ["", t("inheritGlobal")],
        ["true", t("on")],
        ["false", t("off")],
      ], curProjTagVal);
      pTagSel.onchange = () => {
        draftDirty = true;
        const entry = { ...(draftSettings.projects[selectedOverrideProjId] || {}) };
        if (pTagSel.value === "") {
          delete entry.tagTable;
        } else {
          entry.tagTable = pTagSel.value === "true";
        }
        if (entry.recallBudgetBytes === undefined && entry.tagTable === undefined) {
          delete draftSettings.projects[selectedOverrideProjId];
        } else {
          draftSettings.projects[selectedOverrideProjId] = entry;
        }
        settingsFeedback = "";
        settingsRefreshBlocked = false;
        updateSettingsRefreshNotice();
        renderSettingsDiffPanel(detailEl);
      };
      pTagField.append(pTagLab, pTagSel);
      formCard.append(pTagField);
    }

    listEl.append(formCard);
    updateSettingsRefreshNotice();
    renderSettingsDiffPanel(detailEl);
  }

  function formatProjectName(id) {
    const p = projects.find((x) => x.id === id);
    return p ? (p.name + " (" + p.path + ")") : id;
  }

  function formatProjectShortName(id) {
    const p = projects.find((x) => x.id === id);
    return p ? p.name : id;
  }

  function renderSettingsDiffPanel(detailEl) {
    detailEl.replaceChildren();
    const card = el("div", "card");
    card.append(el("div", "card-title", t("diffTitle")));

    const { diffs, projectPatch, hasValidationError } = computeDraftSettingsState();

    if (hasValidationError) {
      card.append(el("div", "banner bad", t("budgetInvalidErr")));
    }

    if (diffs.length === 0) {
      card.append(el("p", "dim", settingsFeedback || t("noChanges")));
    } else {
      const labelMap = {
        language: t("lang"),
        theme: t("theme"),
        homePage: t("sHome"),
        openLastProject: t("sLast"),
        noteLanguages: t("sNoteLanguages"),
        recallBudgetBytes: t("sRecallBudget"),
        tagTable: t("sTagTable"),
      };
      for (const d of diffs) {
        if (d.kind === "global") {
          card.append(el("div", "diff-line", labelMap[d.key] + ": " + formatSettingValue(d.key, d.oldV) + " → " + formatSettingValue(d.key, d.newV)));
        } else {
          const prefix = formatProjectShortName(d.pid) + " · " + labelMap[d.key];
          const oldStr = d.key === "recallBudgetBytes" ? formatBudgetValue(d.oldV, true) : formatTagTableValue(d.oldV, true);
          const newStr = d.key === "recallBudgetBytes" ? formatBudgetValue(d.newV, true) : formatTagTableValue(d.newV, true);
          card.append(el("div", "diff-line", prefix + ": " + oldStr + " → " + newStr));
        }
      }
    }

    const actions = el("div", "row");
    actions.style.marginTop = "12px";
    const saveBtn = el("button", "primary", t("save"));
    saveBtn.type = "button";
    saveBtn.disabled = diffs.length === 0 || hasValidationError;
    saveBtn.onclick = async () => {
      settingsRefreshBlocked = false;
      updateSettingsRefreshNotice();
      const patch = {};
      for (const d of diffs) {
        if (d.kind === "global") patch[d.key] = d.newV;
      }
      if (Object.keys(projectPatch).length > 0) {
        patch.projects = projectPatch;
      }
      if (patch.openLastProject === true && activeProjectId) {
        patch.lastProject = activeProjectId;
      }
      const saveSeq = ++settingsSaveSeq;
      const langSeqAtSend = patch.language !== undefined ? ++langPutSeq : langPutSeq;
      const themeSeqAtSend = patch.theme !== undefined ? ++themePutSeq : themePutSeq;
      const lastProjSeqAtSend = patch.lastProject !== undefined ? ++lastProjectPutSeq : lastProjectPutSeq;
      const draftSnapshot = cloneSettings(draftSettings);
      if (patch.lastProject !== undefined) draftSnapshot.lastProject = patch.lastProject;
      const baseNoteLangs = [...draftBaseNoteLanguages];
      const draftNoteLangs = [...(draftSettings.noteLanguages || [])];
      const hasNoteLangChange = patch.noteLanguages !== undefined;

      try {
        if (hasNoteLangChange) {
          const latestRaw = await apiGet("/api/settings");
          if (saveSeq !== settingsSaveSeq) return;
          const latestNoteLangs = cloneSettings(latestRaw || settings).noteLanguages;
          const mergedNoteLangs = [];
          for (const [optCode] of NOTE_LANG_OPTIONS) {
            const wasChecked = baseNoteLangs.includes(optCode);
            const nowChecked = draftNoteLangs.includes(optCode);
            const finalChecked = nowChecked !== wasChecked ? nowChecked : latestNoteLangs.includes(optCode);
            if (finalChecked) mergedNoteLangs.push(optCode);
          }
          patch.noteLanguages = mergedNoteLangs;
        }
        const res = await apiPutSettings(patch);
        if (saveSeq !== settingsSaveSeq) return;
        const prevResolvedLang = resolvedLangCode();
        const baseSettings = res.agentBlocked ? draftSnapshot : cloneSettings(res.settings);
        if (res.agentBlocked) {
          agentReadOnly = true;
        }
        settings = {
          ...baseSettings,
          language: langPutSeq !== langSeqAtSend ? settings.language : baseSettings.language,
          theme: themePutSeq !== themeSeqAtSend ? settings.theme : baseSettings.theme,
          lastProject: lastProjectPutSeq !== lastProjSeqAtSend ? settings.lastProject : baseSettings.lastProject,
        };
        applyThemeAndLang();
        const langChanged = resolvedLangCode() !== prevResolvedLang;

        if (viewMode === "settings") {
          initDraftSettings();
          settingsFeedback = res.agentBlocked ? t("agentNotice") : t("saved");
          renderSettingsView(true);
        } else if (viewMode === "project" && activeProjectId) {
          if (langChanged || (!hasMatchingTabData() && !isLoadInFlightForCurrentView())) {
            reloadProjectView({ preserveSelection: true });
          } else {
            renderHeader();
          }
        } else if (viewMode === "pick") {
          renderProjectPicker(true);
        }
      } catch {
        if (saveSeq !== settingsSaveSeq) return;
        if (viewMode === "settings") {
          settingsFeedback = t("loadError");
          renderSettingsDiffPanel($("detail"));
        }
      }
    };

    const resetBtn = el("button", "secondary", t("reset"));
    resetBtn.type = "button";
    resetBtn.disabled = diffs.length === 0 && !hasValidationError;
    resetBtn.onclick = () => {
      initDraftSettings();
      settingsFeedback = "";
      renderSettingsView(true);
    };
    actions.append(saveBtn, resetBtn);
    card.append(actions);
    detailEl.append(card);
  }

  function selectItemInCurrentTab(itemKey) {
    if (!hasMatchingTabData()) return false;
    if (!itemKey) return true;
    const ownerProjectId = tabData.projectId;
    const ownerLang = tabData.lang;
    const data = tabData.payload;
    const listEl = $("list");

    const syncCardSelection = (key) => {
      let matched = null;
      listEl.querySelectorAll(".pick[data-key]").forEach((x) => {
        const isMatch = x.dataset.key === key;
        if (isMatch) matched = x;
        x.setAttribute("aria-selected", isMatch ? "true" : "false");
      });
      return matched;
    };

    if (activeTab === "notes") {
      if (currentListKeys.includes(itemKey)) {
        selectedItemKey = itemKey;
        syncNotesLeftSelection(itemKey);
        loadAndRenderNoteDetail(itemKey);
        return true;
      }
      return false;
    }

    if (activeTab === "records") {
      const allRecords = data.records || [];
      if (currentListKeys.includes(itemKey)) {
        const rec = allRecords.find((r) => r.deliveryId === itemKey);
        if (rec) {
          selectedItemKey = itemKey;
          syncCardSelection(itemKey);
          renderRecordDetail(rec, ownerProjectId, ownerLang);
          return true;
        }
      }
      if (allRecords.some((r) => r.deliveryId === itemKey)) {
        selectedVia = "";
        selectedItemKey = itemKey;
        renderRecordsView();
        return true;
      }
      return false;
    }

    if (activeTab === "pending") {
      if (currentListKeys.includes(itemKey)) {
        const proposals = data.proposals || [];
        const conflicts = data.conflicts || [];
        let found = null;
        if (itemKey.startsWith("p:")) {
          const p = proposals.find((x) => "p:" + x.id === itemKey);
          if (p) found = { kind: "proposal", key: itemKey, data: p };
        } else if (itemKey.startsWith("c:")) {
          const c = conflicts.find((x) => "c:" + x.claimKey === itemKey);
          if (c) found = { kind: "conflict", key: itemKey, data: c };
        }
        if (found) {
          selectedItemKey = itemKey;
          syncCardSelection(itemKey);
          renderPendingDetail(found, ownerProjectId, ownerLang);
          return true;
        }
      }
      return false;
    }

    if (activeTab === "health") {
      if (currentListKeys.includes(itemKey)) {
        let found = null;
        if (itemKey === "selfcheck") found = { key: "selfcheck", kind: "selfcheck", data: data.selfcheck };
        else if (itemKey === "serverConfig") found = { key: "serverConfig", kind: "serverConfig", data: Boolean(data.serverConfig) };
        else if (itemKey === "revoke") found = { key: "revoke", kind: "revoke", data: null };
        else if (itemKey.startsWith("host:")) {
          const h = (data.hosts || []).find((x) => "host:" + x.host === itemKey);
          if (h) found = { key: itemKey, kind: "host", data: h };
        }
        if (found) {
          selectedItemKey = itemKey;
          const card = syncCardSelection(itemKey);
          if (card && typeof card.closest === "function") {
            const det = card.closest("details.collapsible");
            if (det) det.open = true;
          }
          renderHealthDetail(found, data, ownerProjectId, ownerLang);
          return true;
        }
      }
      return false;
    }

    return false;
  }

  async function applyRouteFromHash() {
    const parsed = parseHash(location.hash);
    if (!parsed) return false;
    const hasProj = (id) => Boolean(id && projects.some((p) => p.id === id));
    if (parsed.mode === "pick") {
      enterProjectPicker(true);
      return true;
    }
    if (parsed.mode === "settings") {
      if (viewMode === "settings") {
        if (parsed.projectId && hasProj(parsed.projectId)) {
          activeProjectId = parsed.projectId;
        }
        renderSettingsView(true);
        return true;
      }
      enterSettings(parsed.projectId, true);
      return true;
    }
    if (parsed.mode === "project") {
      if (!projectsLoaded) {
        pendingHashNavigation = true;
        return true;
      }
      if (hasProj(parsed.projectId)) {
        const nextTab = parsed.tab || settings.homePage || "records";
        if (
          viewMode === "project" &&
          activeProjectId === parsed.projectId &&
          activeTab === nextTab &&
          hasMatchingTabData(nextTab)
        ) {
          if (selectItemInCurrentTab(parsed.itemKey || null)) {
            syncHash(true);
            return true;
          }
          if (nextTab === "notes") {
            selectedTag = "";
            searchQuery = "";
          } else if (nextTab === "records") {
            selectedVia = "";
          }
          selectedItemKey = parsed.itemKey || null;
          syncHash(true);
          await reloadProjectView({ preserveSelection: false });
          return true;
        }
        if (viewMode === "project" && activeProjectId === parsed.projectId && activeTab !== nextTab) {
          await switchTab(nextTab, { selectedKey: parsed.itemKey || null, replaceHash: true });
          return true;
        }
        await openProject(parsed.projectId, false, nextTab, true, parsed.itemKey || null);
        return true;
      }
    }
    return false;
  }

  async function refreshCurrentView(isAuto) {
    if (viewMode === "settings") {
      if (isAuto) return;
      if (hasUnsavedSettingsChanges()) {
        settingsFetchSeq += 1;
        settingsRefreshBlocked = true;
        updateSettingsRefreshNotice();
        return;
      }
      settingsRefreshBlocked = false;
      updateSettingsRefreshNotice();
    }
    lastAutoRefreshAt = Date.now();
    const scrollState = captureScrollState();

    // Always re-read session on refresh so copyableCommands stays current.
    const sessP = apiGet("/api/session").then((res) => {
      applySessionResponse(res);
    }).catch(() => {
      // Keep current copyableCommands on transient failure.
    });

    const projSeq = ++projectsFetchSeq;
    const projP = apiGet("/api/projects").then((res) => {
      if (projSeq !== projectsFetchSeq) return;
      projectsLoaded = true;
      projects = res.projects || [];
      currentDirProject = res.currentProject || null;
      if (viewMode === "pick") {
        renderProjectPicker(true);
        restoreScrollState(scrollState, true);
      } else if (viewMode === "project") {
        if (activeProjectId && !projects.some((p) => p.id === activeProjectId)) {
          activeProjectId = null;
          enterProjectPicker(true);
        } else {
          renderHeader();
        }
      } else if (viewMode === "settings") {
        renderSettingsView(true);
      }
    }).catch((err) => {
      if (projSeq !== projectsFetchSeq) return;
      if (viewMode === "pick") {
        $("pick").replaceChildren(el("div", "card bad", t("loadError") + ": " + String(err && err.message ? err.message : err)));
      }
    });

    if (viewMode === "project" && activeProjectId) {
      await Promise.allSettled([
        sessP,
        projP,
        reloadProjectView({ preserveSelection: true, forceHealthBadge: true, scrollState }),
      ]);
    } else if (viewMode === "settings") {
      const setSeq = ++settingsFetchSeq;
      const langSeqAtSend = langPutSeq;
      const themeSeqAtSend = themePutSeq;
      const lastProjSeqAtSend = lastProjectPutSeq;
      const saveSeqAtSend = settingsSaveSeq;
      const setP = apiGet("/api/settings").then((res) => {
        if (setSeq !== settingsFetchSeq) return;
        if (saveSeqAtSend !== settingsSaveSeq) return;
        if (viewMode !== "settings") return;
        if (hasUnsavedSettingsChanges()) return;
        const incoming = cloneSettings(res || settings);
        const keepLang = langPutSeq !== langSeqAtSend || langPutInFlight > 0 || langLocalOnly || agentReadOnly;
        const keepTheme = themePutSeq !== themeSeqAtSend || themePutInFlight > 0 || themeLocalOnly || agentReadOnly;
        settings = {
          ...incoming,
          language: keepLang ? settings.language : incoming.language,
          theme: keepTheme ? settings.theme : incoming.theme,
          lastProject: lastProjectPutSeq !== lastProjSeqAtSend ? settings.lastProject : incoming.lastProject,
        };
        applyThemeAndLang();
        initDraftSettings();
        settingsFeedback = "";
        renderSettingsView(true);
      }).catch((err) => {
        if (setSeq !== settingsFetchSeq) return;
        if (viewMode === "settings" && !hasUnsavedSettingsChanges()) {
          $("list").replaceChildren(el("div", "card bad", t("loadError") + ": " + String(err && err.message ? err.message : err)));
        }
      });
      await Promise.allSettled([sessP, projP, setP]);
    } else {
      await Promise.allSettled([sessP, projP]);
    }
    lastAutoRefreshAt = Date.now();
  }

  function scheduleAutoRefresh() {
    if (autoRefreshTimer !== null) return;
    autoRefreshTimer = setTimeout(() => {
      autoRefreshTimer = null;
      if (shouldSkipAutoRefresh()) return;
      if (Date.now() - lastAutoRefreshAt < AUTO_REFRESH_COOLDOWN_MS) return;
      lastAutoRefreshAt = Date.now();
      refreshCurrentView(true);
    }, 50);
  }

  function handlePageReturn() {
    if (initialized && viewMode === "settings" && hasUnsavedSettingsChanges()) {
      settingsRefreshBlocked = true;
      updateSettingsRefreshNotice();
      return;
    }
    scheduleAutoRefresh();
  }

  document.addEventListener("visibilitychange", () => {
    if (document.visibilityState === "visible") {
      handlePageReturn();
    }
  });

  window.addEventListener("focus", () => {
    handlePageReturn();
  });

  function handleExternalHashNavigation() {
    const curHash = location.hash || "";
    if (curHash === lastSyncedHash) return;
    lastSyncedHash = curHash;
    userNavigated = true;
    applyRouteFromHash();
  }

  window.addEventListener("hashchange", handleExternalHashNavigation);
  window.addEventListener("popstate", handleExternalHashNavigation);

  // Header interactions
  $("brand").onclick = () => {
    userNavigated = true;
    enterProjectPicker(false);
  };

  $("proj").onchange = (e) => {
    userNavigated = true;
    const next = e.target.value;
    if (!next) {
      enterProjectPicker(false);
    } else {
      openProject(next, false, activeTab, false, null);
    }
  };

  $("refreshBtn").onclick = () => {
    refreshCurrentView(false);
  };

  $("settingsBtn").onclick = () => {
    userNavigated = true;
    if (viewMode === "settings") {
      returnToProject(false);
    } else {
      enterSettings(null, false);
    }
  };

  $("lang").onchange = (e) => {
    const val = e.target.value;
    settings = { ...settings, language: val };
    if (draftSettings) draftSettings.language = val;
    applyThemeAndLang();
    persistLanguage(val);
    if (viewMode === "project" && activeProjectId) {
      reloadProjectView({ preserveSelection: true });
    } else if (viewMode === "settings") {
      renderSettingsView(true);
    } else if (viewMode === "pick" && (userNavigated || initialized)) {
      renderProjectPicker(true);
    }
  };

  $("theme").onchange = (e) => {
    const val = e.target.value;
    settings = { ...settings, theme: val };
    if (draftSettings) draftSettings.theme = val;
    applyThemeAndLang();
    persistTheme(val);
    if (viewMode === "settings") {
      renderSettingsView(true);
    }
  };

  async function init() {
    applyThemeAndLang();
    let sessRes = null;
    let projError = null;

    const sessP = apiGet("/api/session").then((res) => {
      sessRes = res;
      applySessionResponse(res);
    }).catch(() => {
      // Keep default copyableCommands = false on error.
    });

    const projSeq = ++projectsFetchSeq;
    const projP = apiGet("/api/projects").then((res) => {
      if (projSeq !== projectsFetchSeq) return;
      projectsLoaded = true;
      projects = res.projects || [];
      currentDirProject = res.currentProject || null;
      if (userNavigated) {
        if (pendingHashNavigation) {
          pendingHashNavigation = false;
          applyRouteFromHash();
        } else if (viewMode === "pick") {
          renderProjectPicker(true);
        } else if (viewMode === "project") {
          renderHeader();
        } else if (viewMode === "settings") {
          renderSettingsView(true);
        }
      }
    }).catch((err) => {
      if (projSeq !== projectsFetchSeq) return;
      projError = err;
    });

    const setSeq = ++settingsFetchSeq;
    const setP = apiGet("/api/settings").then((res) => {
      if (setSeq !== settingsFetchSeq) return;
      if (res && typeof res === "object") {
        applyServerSettingsFromFetch(res, { respectUserEdits: true });
      }
    }).catch(() => {
      // Keep default settings on error.
    });

    await Promise.allSettled([projP, sessP, setP]);
    initialized = true;
    lastAutoRefreshAt = Date.now();

    if (userNavigated) {
      if (pendingHashNavigation && projectsLoaded) {
        pendingHashNavigation = false;
        await applyRouteFromHash();
      }
      return;
    }

    if (projError && !projectsLoaded) {
      $("pick").hidden = false;
      $("pick").replaceChildren(el("div", "card bad", t("loadError") + ": " + String(projError && projError.message ? projError.message : projError)));
      return;
    }

    // Prefer URL hash so each browser tab keeps its own project/tab/selection independently.
    const restored = await applyRouteFromHash();
    if (restored) {
      return;
    }

    const hasProj = (id) => Boolean(id && projects.some((p) => p.id === id));
    if (sessRes && hasProj(sessRes.lastProject)) {
      await openProject(sessRes.lastProject, true, null, true);
    } else if (settings.openLastProject && hasProj(settings.lastProject)) {
      await openProject(settings.lastProject, true, null, true);
    } else {
      enterProjectPicker(true);
    }
  }

  init();
})();
</script>
</body>
</html>
`;
