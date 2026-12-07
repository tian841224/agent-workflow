# agent-workflow v8 開發計畫

本計畫依 [2026-12-workflow-redesign.md](../discussions/2026-12-workflow-redesign.md) 的第四輪定案整理，將討論結論轉為可直接執行的模組規格、介面契約、分階段任務與驗收清單。

---

## 1. 目標與範圍

### 1.1 目標

以「**可機械判定的交給程式、需要理解的交給 agent、需要決策的交給使用者**」為分界線，將 v7 精簡為 v8：

- **唯一的程式強制點**：以結束 hook（`stop-check`）把關所有程式修改，確認檢查通過且完成 review（或合法宣告暫停）才放行。
- **跨模型輸出一致**：縮短入口 `AGENTS.md`，將 skill 從約 19 個整併為 13 個，固定 review 與結束回報格式，凡邏輯變更一律經獨立 review。
- **輕量與零 runtime 依賴**：移除 task lifecycle、policy compiler、共用記憶庫、`schemas/` 與 `ajv` 依賴，維持快速啟動與低維護成本。

### 1.2 非目標（本次不做）

- 不遷移 v7 既有的 task 資料夾（保留原樣、不再讀取）與共用記憶庫資料。
- 先不實作 `git pre-commit` 備援（待驗證 Codex `Stop` hook 能否擋下後再決定）。
- 不處理多人或多個 agent 同時修改同一工作樹的競爭控制。
- 不檢查 TDD 執行順序，也不以機械規則審查測試覆蓋率或檔案行數門檻。

### 1.3 v8 精簡架構

```text
~/.agent-workflow/
├── runtime/
│   ├── agent-workflow.mjs        # 主 CLI（安裝、檢查/review/暫停紀錄、文件查詢、記憶查詢、contract-lint）
│   └── agent-workflow-hook.mjs   # 輕量 Hook 入口（session-start、stop-check、locale-context、memory-context）
├── sessions/<session_id>.json    # 工作樹快照、檢查結果、review/略過紀錄、暫停狀態
└── projects/<project_id>/
    └── records/<slug>.md         # 非小修改的輕量開發紀錄（自由格式 markdown，無 runtime gate）
```

---

## 2. 介面與資料契約

### 2.1 輕量 Hook 入口（`src/hook-entry.ts` → `dist/agent-workflow-hook.mjs`）

| 指令 | 觸發時機 | 行為契約 |
|---|---|---|
| `session-start` | Session 開始 | 1. 掃描工作樹並寫入初始快照 JSON（`{ head_sha, file_digests }`，涵蓋已追蹤異動與未追蹤檔案）。<br>2. 印出本專案的開發紀錄目錄路徑（`~/.agent-workflow/projects/<project_id>/records/`）與狀態為進行中的紀錄清單（標題與路徑）。 |
| `stop-check` | Agent 結束工作 | 1. Antigravity 須先檢查 stdin `terminationReason === "NO_TOOL_CALL"`，非正常結束一律直接放行。<br>2. 比對目前工作樹與基準快照；無「程式類」變更直接放行。<br>3. 有程式類變更時，檢驗條件 A（開發完畢）或條件 B（明確暫停）：符合 A 則將基準快照推進為當前狀態並放行；符合 B 則消耗一次性暫停並放行；兩者皆不符則擋下並輸出缺少項目、精確補救指令，以及只讀的文件 `Lookup` 提醒（命中既有文件與未涵蓋路徑，不設填表 gate）。 |
| `locale-context` | 每次提交訊息 | 僅注入臺灣慣用詞表（核心語言規則常駐 `AGENTS.md`，不再於 SessionStart 重複注入）。 |
| `memory-context` | 每次提交訊息（Antigravity 為 Session 開始） | 讀取**其他平台**的原生記憶，依兩層上限（總量 1,500 字內）注入。 |

### 2.2 主 CLI 入口（`src/cli.ts` → `dist/agent-workflow.mjs`）

| 指令 | 職責 | 備註 |
|---|---|---|
| `install`／`repair`／`verify`／`uninstall` | 跨平台安裝、修復、驗證、解除安裝 | 移除舊版 hooks／`templates/`／`schemas/`；依 `retired_skills` 自動清理 8 個舊 skill。 |
| `check-run` | 執行測試／lint／型別／文件檢查並記錄結果與程式碼指紋 | 內部沿用 `src/scratch.ts` 的 `run` 模式 supervisor，支援跨平台逾時終止（含 Windows 子行程樹）與獨立 `TEMP` 自動清理。 |
| `review-mark` | 1. `--prepare`（唯讀）：自動輸出本次全量／第二輪後 delta 變更清單、已通過的 `check-run` 摘要、只讀文件 `Lookup` 提醒（命中既有文件與未涵蓋路徑）與 `workflow/risk-checklist.md` 路徑提示。<br>2. 記錄模式：記錄本次 review 結果（含程式＋文件指紋），或記錄「純非邏輯變更」的略過理由 | 程式自動重算當下指紋與多輪 delta，不接受外部偽造指紋；檔案提醒為只讀參考、無填表 gate。 |
| `pause` | 記錄開發中途的合法暫停理由（一次性，下一次結束即失效） | 拒絕無效理由（如「詢問是否跑測試」或「回報已完成」）。 |
| `project-doc` | `Lookup`、`Check`、按需 `Stale` | 剝除 `--task-path` 與 `Remember` action。 |
| `memory-context` | 主動查詢跨平台原生記憶 | 與 hook 共用查詢引擎。 |
| `contract-lint` | 驗證文件、skills、adapters 與 CLI option registry 一致性 | 隨 v8 精簡規則，移除 task／policy 檢查。 |

### 2.3 工作樹快照與檔案分類規則

- **快照格式**：`{ head_sha, file_digests: Record<repo_relative_path, sha256> }`，同時涵蓋已追蹤異動與未追蹤檔案；每次符合條件 A 放行時推進為新基準，避免同一 session 多輪對話誤擋。
- **指紋計算**：
  - 檢查指令指紋：僅涵蓋「程式類」變更路徑（修改文件不會讓測試失效）。
  - Review 指紋：涵蓋「程式類＋文件類」所有變更路徑。
- **檔案分類**：
  - **非程式（不觸發 `stop-check`）**：純文件（`.md`、`.mdx`、`.txt`、`.rst`、`.adoc`）、純版控與編輯器設定（`.gitignore`、`.gitattributes`、`.editorconfig`、`.vscode/` 等）、靜態圖片資產。
  - **視同程式（觸發 `stop-check`）**：上述以外的所有原始碼與行為設定檔（`.json`、`.yaml`、`.toml` 等），以及**會改變 agent 行為的 markdown**（`AGENTS.md`、`CLAUDE.md`、`SKILL.md` 與 skill 目錄內的參考文件）。
- **條件 A（開發完畢）**：以目前程式碼指紋，**至少有 1 筆** `check-run` 通過紀錄（專案無任何可執行檢查時須記錄理由），且跑過的每個檢查指令最近一次都通過；且以目前完整指紋，有 `review-mark` 通過紀錄或（僅限純非邏輯變更）略過理由。

### 2.4 跨平台原生記憶契約

- **讀取來源（僅注入其他平台，不重複注入當前平台）**：
  - Claude Code：`~/.claude/memory`、`~/.claude/projects/<slug>/memory`（實作前核對現行格式）。
  - Codex：`~/.codex/memories`、`~/.codex/memory`（實作前核對現行格式）。
  - Gemini／Antigravity：`~/.gemini/antigravity/knowledge`（若存在）與 `~/.gemini/GEMINI.md`（僅擷取 `## Gemini Added Memories` 區塊）；**不再掃描 `~/.gemini/antigravity/brain`**。
- **兩層注入上限（總量 1,500 字以內，排除高頻停用詞）**：
  - **層 1（全文，最多 3～5 筆／約 1,000～1,200 字）**：通用個人偏好（一律納入）＋ 命中目前專案與訊息關鍵字的記憶，排序採**相關度優先、同分或相近時以最新更新時間勝出**。
  - **層 2（純標題索引，最多 10 筆／約 300 字）**：其餘命中或最近更新的記憶，每筆一行 `[日期] 標題（路徑）`。

---

## 3. 前置驗證項目（開工前確認）

1. **Codex `Stop` hook 能力**：確認 Codex 是否支援 Stop 事件擋下並要求繼續；若不支援，將 `git pre-commit` 備援列入後續任務。
2. **Claude Code 與 Codex 原生記憶現況**：核對目前本機實際檔案位置與結構（Antigravity 已驗證完成）。

---

## 4. 分階段實作計畫

階段之間有嚴格先後順序。每個階段完成後先驗證、請使用者確認並提交，再進入下一階段。**新 hook 與新版 `AGENTS.md`／skills 統一在階段 3 一次性切換本機安裝，避免過渡期新舊規則打架。**

### 階段 1：實作新強制點模組與單元測試（尚不替換本機安裝）

**目標**：完成 v8 核心執行引擎並以自動化測試驗證，不影響目前本機使用中的 v7 環境。

**主要任務**：
- 新增 session 狀態與快照模組（例如 `src/session-state.ts`）：
  - 實作 `{ head_sha, file_digests }` 快照建立、差異計算、程式／文件分類、雙指紋計算與基準推進。
  - 實作檔案鎖寫入與 session 狀態讀寫（存於 `~/.agent-workflow/sessions/`）。
- 實作 `session-start`：建立初始快照、計算 `project_id`、輸出開發紀錄目錄路徑與進行中紀錄清單。
- 實作 `check-run`：接上 `src/scratch.ts` 的 `run` 模式 supervisor（跨平台逾時終止與獨立 `TEMP` 清理），記錄指令、exit code 與程式碼指紋。
- 實作 `review-mark` 與 `pause`：`review-mark --prepare` 自動輸出全量／第二輪 delta 變更清單、已跑檢查摘要、只讀文件 `Lookup` 提醒與風險檢查清單路徑提示；記錄模式保存 review 通過指紋／純非邏輯略過理由；`pause` 記錄一次性暫停理由（拒絕不合法理由）。
- 實作 `stop-check`：驗證條件 A（含「至少 1 筆檢查通過」與放行推進基準）與條件 B；擋下時附精確補救指令與只讀文件 `Lookup` 提醒；實作 Claude Code 與 Antigravity（檢查 `terminationReason === "NO_TOOL_CALL"`）的輸出格式。
- 接線至 `src/hook-entry.ts` 與 `src/cli.ts`（此階段先與舊指令並存）。
- 撰寫完整單元與整合測試（涵蓋：未追蹤檔案、同一 session 多輪基準推進、0 筆檢查漏洞、改文件不使測試失效但使 review 失效、agent 指令型 markdown 視同程式、Antigravity `USER_CANCELED`/`ERROR` 放行、逾時強制終止）。

**完成條件（DoD）**：
- `npm run typecheck`、`npm run lint`、`npm test` 全部通過。
- 本機全域安裝維持 v7 不受干擾。

---

### 階段 2：改寫 `AGENTS.md`、Skills 與升級清理設定

**目標**：完成所有 agent 入口規則與 13 個 skills 的精簡重寫（多支 skill 互不相依，可派 subagent 平行改寫）。

**主要任務**：
- **改寫 `AGENTS.md`**：
  - 移除 `managed_change` 入口閘門與 `scratch-run` pointer。
  - 硬護欄新增「開發時不碰真實環境」，以及「非小修改在規格與具體例子未經使用者確認前，不開始修改程式、測試或設定」（取消強制 Plan mode）。
  - 新增 3～4 行測試核心鐵律（TDD 先紅後綠、不碰真實環境、預期值不用正式演算法算）與「改過程式後若需停下來詢問使用者，先執行暫停紀錄指令再回覆」。
  - pointers 新增強制觸發：**涉及金流、schema／migration、認證／權限、對外契約或不可逆操作時，實作前與 review 前必讀 `workflow/risk-checklist.md`**。
  - 精簡「最小正確變更」為一句原則（細則移至架構 skill）。
  - 統一定義「小修改」（省去事前成本），並與「可略過 review（僅純非邏輯變更）」解耦。
  - 保留語言核心規則於此處（不再由 SessionStart 重複注入）。
- **重寫與整併 Skills（19 → 13，不含 `writing-for-agents`）**：
  - `workflow`：重寫成短版，保留並改寫 `review.md`（搭配 `review-mark --prepare`、聚焦 `code-reviewer` 核心清單＋碰到資安邊界平行派出 `security-reviewer`＋第二輪沿 anchors 走完整流程＋無 subagent 平台標註），新增集中式的 `risk-checklist.md`（金流／migration／權限／契約／不可逆操作必讀）；刪除 5 份舊子文件（`capability-selection`、`risk-flags`、`evidence`、`elevated`、`memory`）。
  - 規格 skill：合併 `planning`＋`implementation-spec`（保留 `expansion.md` 作為大型開發選用段落；非小修改寫入輕量開發紀錄 markdown；明確無假設小修改可直接做）。
  - 架構 skill：合併 `codebase-design`＋`architecture-review`（分設計與診斷兩種用法；同目錄局部重構與功能合併一次 review，跨模組／公開介面重構拆獨立任務）。
  - `testing`（新增）：整合測試分層、原生編譯與無 Docker 策略、一次性 Docker 環境、外部邊界 mock、預期值來源、完整性規範，並將 `tdd` 收進其中一節。
  - `diagnosing-bugs`：併入 `root-cause` 核心（補能擋住它的測試；同類問題第二次寫入文件規則）。
  - `project-docs`：簡化為 6 種文件類型（商業邏輯入 `docs/flows/<功能>.md` 的 `## Business rules`；跨模組框架慣例可放 `docs/conventions/` 並由 `architecture.md` 索引；移除 `updated`/`unchanged`/`not_warranted`、`doc_gap` gate、`Remember`；小修改不強制於無文件 repo 先建 `architecture.md`）。
  - `project-bootstrap`：補入「盤點並建立一條指令可跑的測試基礎建設（有外部服務依賴且環境有 Docker 時一次建好一次性整合測試環境）」。
  - `learn`：簡化為「專案決策寫進 `docs/`，其餘寫進當前平台原生記憶，禁寫秘密」。
  - 刪除：`task-retrospective`、`operational-verification`、`root-cause`（與舊被合併目錄）。
  - 更新 `.agents/skills/writing-for-agents/behavior-validation.md` 中的舊 skill 引用。
- **更新 `adapters/managed-manifest.json`**：
  - 更新 `skills` 目錄清單與 `schema_version: 8`。
  - 將 8 個刪除／更名的舊 skill（`planning`、`implementation-spec`、`codebase-design`、`architecture-review`、`tdd`、`root-cause`、`operational-verification`、`task-retrospective`）加入 `retired_skills`。

**完成條件（DoD）**：
- 所有 13 個 skill 與 `AGENTS.md` 皆與階段 1 新指令一致，無殘留舊 CLI 名稱或舊 skill 交叉引用。

---

### 階段 3：拆除舊 Runtime、改寫記憶與安裝器，並一次性切換上線

**目標**：拆除所有 v7 淘汰模組與依賴，接通跨平台記憶與安裝器，完成本機原子切換與端對端實測。

**主要任務**：
- **刪除舊 Runtime 模組與測試**：
  - 刪除 `src/lifecycle/*`（11 支）、`src/classification/change-classifier.ts`、`src/workflow-policy.ts`、`src/policy-matrix.ts`、`src/procedures.ts`、`src/intent.ts`、`src/task-context.ts`、`src/task-report.ts`、`src/misc.ts`、`src/knowledge.ts`、`src/learning.ts`、`src/memory-review.ts`、`src/records.ts`、`src/work-reminders.ts`、`src/session-cleanup.ts`。
  - 精簡 `src/scratch.ts`：僅保留 `run` 模式內部 supervisor，移除 `task`／`session` 模式與 Stop 清理。
  - 從 `src/cli.ts` 移除 20 個淘汰指令與 `project-resolver`、`migrate-state`、`scratch-run`。
  - 刪除 `schemas/`、`templates/task.md`、`scripts/weekly-memory-review.mjs` 與對應舊測試（含 `tests-node/migration.test.mjs`、`policy-*`、`lifecycle.test.mjs`、`knowledge.test.mjs`、`task-report.test.mjs`、`work-reminders.test.mjs` 等）。
- **清理 `package.json` 與 `managed-manifest.json`**：
  - 從 `package.json` 移除 `ajv`、`ajv-formats` 依賴（成為零 runtime 依賴）、移除 `build:scratch` 與 `memory-review` script、從 `files` 移除 `schemas/`、`templates/`、`scripts/weekly-memory-review.mjs`。
  - 從 `managed-manifest.json` 移除 `schemas/` 與 `canonical: ["templates/"]`。
- **更新保留模組**：
  - `src/project-doc.ts`：剝除 `--task-path` 與 `Remember`，保留 `Lookup`、`Check`、按需 `Stale`。
  - `src/native-memory.ts`：Gemini／Antigravity 改讀 `~/.gemini/antigravity/knowledge` 與 `~/.gemini/GEMINI.md`（僅 `## Gemini Added Memories`），不再掃 `brain/`；實作排除停用詞與兩層注入上限（全文 3～5 筆約 1,000～1,200 字＋索引 10 筆約 300 字，總量 1,500 字內）。
  - `src/locale-hooks.ts`：移除 SessionStart 核心規則重複注入，僅保留用詞清單注入。
  - `src/installer.ts` 與 `adapters/{claude,codex,antigravity}/*`：移除 `migrateState`；更新 hooks 模板為 `session-start`、`stop-check`、`locale-context`、`memory-context`；確保升級時移除舊 hooks 並依 `retired_skills` 清理舊 skill。
  - `src/contract-lint.ts`：移除 task／policy／schema 規則，改驗證 v8 CLI 指令、option registry、skills 與文件引用。
- **改寫測試並實測上線**：
  - 更新 `tests-node/` 覆蓋所有保留模組、安裝器升級清理與 `contract-lint`。
  - 執行 `npm run ci` 與 `npm run lint:contract` 驗證。
  - 執行 `npm run setup` **一次性切換本機安裝**，分別在 Claude Code 與 Antigravity 實測完整開發循環（小修改、非小修改、資安邊界平行 review、中途暫停、多輪不 commit 續聊）。

**完成條件（DoD）**：
- `npm run ci` 與 `npm run lint:contract` 全綠，`npm pack --dry-run` 不含已刪除目錄與零 runtime 依賴。
- 本機 `install`／`verify` 正常，8 個舊 skill 已從三個平台自動清理。
- Claude Code 與 Antigravity 端對端情境實測通過。

---

### 階段 4：文件重寫、殘留清理與版本發布（`8.0.0`）

**目標**：讓所有專案文件與版本號對齊 v8，並清理歷史殘留檔案。

**主要任務**：
- 刪除殘留檔案：`.claude/settings.local.json`（並加入 `.gitignore`）、`install.cmd` 與根目錄舊版 `.cmd` 包裝腳本、根目錄 `agent-workflow`、`runtime/README.md`、`docs/release-verification.md`、`docs/weekly-memory-review.md`、`docs/modules/scratch-cleanup.md`，並清理 `.gitignore` 中不存在的目錄條目（`bench/`、`tests/fixtures/`、`.tmp-a/`、`.tmp-c/`、`__pycache__/`、`*.pyc`）。
- 重寫核心文件：`README.md`、`docs/architecture.md`、`docs/usage.md`、`docs/installation.md`、`docs/modules/workflow-runtime.md`、`docs/modules/platform-hooks.md`、`docs/modules/managed-skill-installation.md`、`docs/modules/testing.md`。
- `docs/history.md` 新增 v8 變更紀錄。
- 版本號更新為 `8.0.0`（`package.json`、`src/core.ts`）。
- 跑完整驗證：`npm run ci`、`npm run lint:contract`、`agent-workflow project-doc --action Check`。

**完成條件（DoD）**：
- 所有文件與實際程式碼 100% 對齊，無過時指令或殘留檔案，CI 全綠。

---

## 5. 風險與檢核重點

| 風險 | 防護措施 |
|---|---|
| 階段切換期新舊規則打架 | 階段 1 不替換本機全域安裝；階段 3 連同新版 `AGENTS.md`／skills 與新 hooks 一次性切換 |
| 升級後舊 skill 殘留造成重複觸發 | 8 個淘汰／合併 skill 全部列入 `retired_skills`，並於階段 3 用 `installer.test.mjs` 驗證升級清理 |
| Antigravity `Stop` hook 在取消或錯誤時死鎖 | `stop-check` 明確檢查 `terminationReason === "NO_TOOL_CALL"`，非正常結束直接放行 |
| 誤刪 `~/.agent-workflow/` state root | 僅移除共用記憶相關程式與子目錄，保留 `runtime/`、`sessions/`、`projects/` 與既有歷史 task 目錄 |
| 單一 session 壓縮後遺失原始需求 | 非小修改於規格確認後立即寫入 `records/<slug>.md`，reviewer 直接讀取原文與具體例子 |
