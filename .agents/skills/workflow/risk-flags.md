# Risk Flags

`risk_flags` 只能使用以下值，依實際風險加入，不為湊流程加 flag：

`behavior_change`、`ui`、`data_write`、`contract`、`schema`、`financial`、`authorization`、`cross_feature`、`migration`、`irreversible`、`unclear_requirements`、`test_integrity`、`security`、`operational`

flag 會讓 runtime 強制對應的 capability，實際結果以 `task-init`／`task-write` 回傳的 compiled plan 為準；觸發集合的 authority 是 `schemas/workflow-policy.json` 的 `require_when`，freeze 觸發集合是 `schemas/task.schema.json` 的 `x_agent_workflow`。

## 什麼情況標記

| Flag | 定義 |
|---|---|
| `behavior_change` | 使用者可觀察到的行為或輸出會改變 |
| `ui` | 修改畫面、互動或前端行為 |
| `data_write` | 會寫入或修改持久化資料 |
| `contract` | 修改對外 API、介面或函式簽章 |
| `schema` | 修改資料結構（DB schema、訊息格式、設定檔結構） |
| `financial` | 涉及金額、賠付、計費等金流邏輯 |
| `authorization` | 修改權限或存取控制邏輯 |
| `cross_feature` | 一次改動影響多個功能或模組 |
| `migration` | 需要資料或版本遷移 |
| `irreversible` | 改動無法簡單回滾（例如刪除資料、發送外部通知） |
| `unclear_requirements` | 需求本身不明確，需先與使用者釐清才能動工 |
| `test_integrity` | 刪除或弱化既有測試斷言、skip／disable 既有測試、或大量改動 snapshot／fixture |
| `security` | 修改認證、秘密處理、輸入信任邊界、指令執行或檔案路徑邊界 |
| `operational` | 修改部署、runtime 設定、服務啟動、網路或 CI/CD 執行路徑 |

## 單向宣告

flag 一旦填上就生效，沒有「補了某種證據就自動解除」這回事，capability 的執行結果也不會抑制它。判斷錯了要移除 flag，唯一路徑是 `agent-workflow reclassify --confirmed-by-user <文字> --reason <文字>`，runtime 會把這筆決定記進 `workflow_decision`；一般 `task-write` 會拒絕移除既有 `risk_flags`。

## Freeze-required

命中 `contract`、`schema`、`financial`、`authorization`、`cross_feature`、`migration`、`irreversible`、`unclear_requirements` 任一值時：

- 在 `## Scope` 下補 `### Non-goals and compatibility`；`### Acceptance cases` 本來就是每個 code task 都要寫的。這兩段位於 `intent_hash` 涵蓋的區域，使用者批准的非目標與驗收案例才不會在批准後被改掉而雜湊不變；影響面、方案與證據留在 task.json 的分類、plan 與 evidence。
- gate 比對 `intent_approval` 的 `intent_hash` 是否等於當下 task.md 的 Goal／Scope（含 Non-goals and compatibility）／Completion criteria（含 Acceptance cases）三段內容的雜湊，並要求 `intent_approval.source` 為 `"user"`；補證據、勾選 `-`／`*` 項目的 checkbox、只改空白或換行，以及修改其他段落都不受影響。這三段內任何非空白的內容修改（包括錯字）都會讓核准與既有 evidence 過期，必須重新取得使用者確認後執行 `approve-intent --confirmed-by <來源> --as-user` 並重新記錄 evidence，所以在記錄 evidence 前先把這三段定稿。
- 範圍、契約或驗收條件調整時更新前三段並重新 `approve-intent --as-user`；任務目標根本改變或放棄原方向時，才 `supersede` 舊 task 並建立新 task。

### 意圖確認

- 先寫好 task.md 再 `task-init`。task 建立時（或之後的 `task-write` 首次加上 freeze-required flag 時）若未帶 `--confirmed-by` 且 task.md intent 有效，runtime 先寫入 `source: cli-attestation`（`confirmed_by: agent`）記錄當下雜湊；`cli-attestation` 不能通過 freeze-required 任務的結案 gate，結案前必須取得使用者確認並以 `--as-user` 記錄 `source: user`。managed 開發任務的 Plan mode 與使用者確認依 [workflow](SKILL.md) 第 2–4 步；intent 無效時 `readiness` 會列出 blocker。
- 使用者在 task-init 前已確認規格時，task-init 帶 `--confirmed-by <來源> --as-user` 直接記錄為使用者確認。已存在的 `intent_approval` 不會自動更新；intent 變動後的重新確認一律明確執行 `approve-intent --confirmed-by <來源> --as-user`。只有使用者在訊息中實際確認過這份 intent 時才用 `--as-user`，`--confirmed-by` 註明來源（例如 `user message`、`plan approval`）。
- agent 提出的非目標、刻意接受的風險取捨（例如不回滾、不冪等）或範圍調整，寫進待確認規格；managed 開發任務中影響已核准規格的實質變更，依 workflow 重新取得確認後再實作。

## unclear_requirements

釐清與規格確認流程見 workflow skill 的第 2–4 步；使用者確認後的記錄方式依[意圖確認](#意圖確認)。
