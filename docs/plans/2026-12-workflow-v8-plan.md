---
status: historical
---

# agent-workflow v8 開發計畫

> 這是 v8 動工時的計畫，保留作為紀錄。之後的設計變更（例如以 `final-check` 取代 `check-run`、HEAD 移動後繼續追蹤工作樹中未通過的修改）記在 [討論紀錄](../discussions/2026-12-workflow-redesign.md) 的決定表，與本文件不同時以決定表為準；現行行為見 [workflow runtime](../modules/workflow-runtime.md)。

本計畫依 [2026-12-workflow-redesign.md](../discussions/2026-12-workflow-redesign.md) 的第四、五輪定案整理（兩者不同時以第五輪為準），將討論結論轉為可直接執行的模組規格、介面契約、分階段任務與驗收清單。

---

## 1. 目標與範圍

### 1.1 目標

以「**可機械判定的交給程式、需要理解的交給 agent、需要決策的交給使用者**」為分界線，將 v7 精簡為 v8：

- **唯一的程式強制點**：以結束 hook（`stop-check`）把關所有程式修改，確認檢查通過且完成 review（或合法宣告暫停）才放行。
- **跨模型輸出一致**：縮短入口 `AGENTS.md`，將 skill 從約 19 個整併為 13 個，固定 review 與結束回報格式，凡邏輯變更一律經獨立 review。
- **輕量與零 runtime 依賴**：移除 task lifecycle、policy compiler、共用記憶庫、`schemas/` 與 `ajv` 依賴，維持快速啟動與低維護成本。

### 1.2 非目標（本次不做）

- 不遷移 v7 既有的 task 資料夾（保留原樣、不再讀取）與共用記憶庫資料。
- 先不實作 `git pre-commit` 備援（待驗證 Codex `Stop` hook 能否擋下後再決定）。8.0 中 Codex 的狀態是「有 v8 規則、沒有程式強制點」，安裝與 `verify` 時明確顯示。
- 不處理多人或多個 agent 同時修改同一工作樹的競爭控制。
- 不檢查 TDD 執行順序，也不以機械規則審查測試覆蓋率或檔案行數門檻。

### 1.3 v8 精簡架構

```text
~/.agent-workflow/
├── runtime/
│   ├── agent-workflow.mjs        # 主 CLI（安裝、檢查/review/暫停紀錄、文件查詢、記憶查詢、contract-lint）
│   └── agent-workflow-hook.mjs   # 輕量 Hook 入口（session-start、stop-check、locale-context、memory-context）
├── worktrees/<路徑雜湊>.json     # 以工作樹為單位：基準快照、已髒檔案內容副本、檢查結果、review/略過紀錄、暫停狀態
└── projects/<project_id>/
    └── records/<slug>.md         # 非小修改的輕量開發紀錄（frontmatter 只固定 title、status，其餘自由撰寫，無 runtime gate）
```

---

## 2. 介面與資料契約

### 2.1 輕量 Hook 入口（`src/hook-entry.ts` → `dist/agent-workflow-hook.mjs`）

| 指令 | 觸發時機 | 行為契約 |
|---|---|---|
| `session-start` | Session 開始（含 `--resume` 與壓縮後重新觸發） | 1. 讀取這個工作樹的狀態檔。有未通過條件 A 的程式變更時，**沿用舊基準**，並提示 agent 先讀開發紀錄、補齊檢查與 review；沒有時才掃描工作樹，寫入新的基準快照 JSON（`{ head_sha, file_digests }`，涵蓋已追蹤異動與未追蹤檔案，並替已有未提交修改的檔案另存內容副本）。<br>2. 印出本專案的開發紀錄目錄路徑（`~/.agent-workflow/projects/<project_id>/records/`）與 frontmatter `status: in_progress` 的紀錄清單（`title` 與路徑）。 |
| `stop-check` | Agent 結束工作 | 1. Antigravity 須先檢查 stdin `terminationReason === "NO_TOOL_CALL"`，非正常結束一律直接放行。<br>2. 目前的 HEAD 與基準快照記錄的 HEAD 不同時（使用者 commit、切換分支或 pull），以新 HEAD 和目前工作樹重建基準；重建當下仍有未通過條件 A 的變更時，提示一次。<br>3. 對本次改過的文件自動執行 `project-doc Check`。<br>4. 比對目前工作樹與基準快照；無「程式類」變更且文件檢查通過時直接放行。<br>5. 有程式類變更時，檢驗條件 A（開發完畢）或條件 B（明確暫停）：符合 A 則將基準快照推進為當前狀態並放行；符合 B 則消耗一次性暫停並放行；兩者皆不符則擋下並輸出缺少項目、精確補救指令，以及只讀的文件 `Lookup` 提醒（命中既有文件與未涵蓋路徑，不設填表 gate）。 |
| `locale-context` | 每次提交訊息 | 僅注入臺灣慣用詞表（核心語言規則常駐 `AGENTS.md`，不再於 SessionStart 重複注入）。 |
| `memory-context` | 每次提交訊息（Antigravity 為 Session 開始） | 讀取**其他平台**的原生記憶，依兩層上限（總量 1,500 字元）注入。 |

### 2.2 主 CLI 入口（`src/cli.ts` → `dist/agent-workflow.mjs`）

| 指令 | 職責 | 備註 |
|---|---|---|
| `install`／`repair`／`verify`／`uninstall` | 跨平台安裝、修復、驗證、解除安裝 | 移除舊版 hooks／`templates/`／`schemas/`；依 `retired_skills` 自動清理 8 個舊 skill。 |
| `check-run` | 執行測試／lint／型別檢查並記錄結果與程式碼指紋；`--none --reason` 記錄專案沒有可執行檢查的理由 | 內部沿用 `src/scratch.ts` 的 `run` 模式 supervisor，提供獨立 `TEMP` 與自動清理。文件格式檢查不由 `check-run` 執行，改由 `stop-check` 自動處理。 |
| `review-mark` | 1. `--prepare`（唯讀）：自動輸出本次全量／第二輪後 delta 變更清單、已通過的 `check-run` 摘要、只讀文件 `Lookup` 提醒（命中既有文件與未涵蓋路徑）與 `workflow/risk-checklist.md` 路徑提示。<br>2. 記錄模式：記錄本次 review 結果（含程式＋文件指紋），或記錄「純非邏輯變更」的略過理由 | 程式自動重算當下指紋與多輪 delta，不接受外部偽造指紋；檔案提醒為只讀參考、無填表 gate。 |
| `pause` | 記錄開發中途的暫停理由（一次性，下一次結束即失效） | 不以程式過濾理由內容：理由是否合理屬於判斷，由 `AGENTS.md` 的規則與使用者在結束回報中判斷。 |
| `project-doc` | `Lookup`、`Check`、按需 `Stale` | 剝除 `--task-path` 與 `Remember` action。 |
| `memory-context` | 主動查詢跨平台原生記憶 | 與 hook 共用查詢引擎。 |
| `contract-lint` | 驗證文件、skills、adapters 與 CLI option registry 一致性 | 隨 v8 精簡規則，移除 task／policy 檢查。 |

### 2.3 工作樹快照與檔案分類規則

- **狀態存放單位**：以工作樹為單位，存在 `~/.agent-workflow/worktrees/<工作樹路徑雜湊>.json`。`check-run`、`review-mark`、`pause` 由 agent 透過 shell 呼叫，拿不到 hook payload 的 session id，只能依目前工作樹找到狀態。
- **快照格式**：`{ head_sha, file_digests: Record<repo_relative_path, sha256> }`，同時涵蓋已追蹤異動與未追蹤檔案。建立快照時已有未提交修改的檔案（含未追蹤檔案）另存一份內容副本，讓 review 範圍只包含 agent 的修改。
- **基準推進**：只在符合條件 A 放行時推進為新基準，避免同一 session 多輪對話誤擋。
- **跨 session**：新 session 開始時，工作樹仍有未通過條件 A 的變更，就沿用舊基準；否則前一個 session 暫停或中斷時留下的修改會被當成基準而繞過檢查。
- **HEAD 移動**：基準快照記錄的 HEAD 與目前 HEAD 不同時（使用者 commit、切換分支或 pull），以新 HEAD 和目前工作樹重建基準；重建當下仍有未通過的變更時，下一次結束提示一次。
- **指紋計算**：
  - 檢查指令指紋：僅涵蓋「程式類」變更路徑（修改文件不會讓測試失效）。
  - Review 指紋：涵蓋「程式類＋文件類」所有變更路徑。
- **檔案分類**：
  - **非程式（不要求檢查與 review）**：純文件（`.md`、`.mdx`、`.txt`、`.rst`、`.adoc`）、版控與編輯器設定檔（`.gitignore`、`.gitattributes`、`.editorconfig`、編輯器的工作區設定）、靜態圖片資產。純文件仍由 `stop-check` 做格式檢查。
  - **視同程式（要求檢查與 review）**：上述以外的所有原始碼與行為設定檔（`.json`、`.yaml`、`.toml` 等），以及**會改變 agent 行為的 markdown**：檔名是 `AGENTS.md`、`CLAUDE.md`、`SKILL.md`，或上層目錄含有 `SKILL.md` 的 `.md`。
- **條件 A（開發完畢）**：以目前程式碼指紋，**至少有 1 筆** `check-run` 通過紀錄（專案無任何可執行檢查時以 `check-run --none --reason` 記錄理由），且跑過的每個檢查指令最近一次都通過；本次改過的文件通過 `stop-check` 的格式檢查；且以目前完整指紋，有 `review-mark` 通過紀錄或（僅限純非邏輯變更）略過理由。

### 2.4 跨平台原生記憶契約

- **讀取來源（僅注入其他平台，不重複注入當前平台）**：
  - Claude Code：`~/.claude/memory`、`~/.claude/projects/<slug>/memory`（實作前核對現行格式）。
  - Codex：`~/.codex/memories`、`~/.codex/memory`（實作前核對現行格式）。
  - Gemini／Antigravity：`~/.gemini/antigravity/knowledge`（若存在）與 `~/.gemini/GEMINI.md`（僅擷取 `## Gemini Added Memories` 區塊）；**不再掃描 `~/.gemini/antigravity/brain`**。
- **兩層注入上限（總量 1,500 字元，排除高頻停用詞；上限一律以字元計，中英文相同）**：
  - **層 1（全文，最多 5 筆、1,200 字元）**：通用個人偏好（一律納入）＋ 命中目前專案與訊息關鍵字的記憶，排序採**相關度優先、同分時以最新更新時間勝出**。
  - **層 2（純標題索引，最多 10 筆、300 字元）**：其餘命中或最近更新的記憶，每筆一行 `[日期] 標題（路徑）`。
- **通用與專案依來源範圍判斷**：使用者層級的記憶來源（例如 `~/.gemini/GEMINI.md` 的 `## Gemini Added Memories`）算通用；綁定專案的記憶來源（例如 `~/.claude/projects/<slug>/memory`）算專案。
- **排除安裝器寫入的區塊**：各平台入口檔中由安裝器管理的區塊（v8 workflow 規則本身）不當成記憶注入。

---

## 3. 前置驗證項目（開工前確認）

1. **Codex `Stop` hook 能力**：確認 Codex 是否支援 Stop 事件擋下並要求繼續；若不支援，將 `git pre-commit` 備援列入後續任務。
2. **Claude Code 與 Codex 原生記憶現況**：核對目前本機實際檔案位置與結構（Antigravity 已驗證完成）。

---

## 4. 分階段實作計畫

階段之間有嚴格先後順序。每個階段完成後先驗證、請使用者確認並提交，再進入下一階段。**新 hook 與新版 `AGENTS.md`／skills 統一在階段 3 一次性切換本機安裝，避免過渡期新舊規則打架。**

安裝器把 skill 複製到共用目錄，各平台再連結到那份副本，所以改寫本 repo 的 skill 不會立即影響本機安裝。過渡期會受影響的只有在本 repo 內工作的 agent：本 repo 的 `AGENTS.md` 指向的 skill 若在階段 2 就刪除，就會找不到。因此階段 2 只新增與改寫 skill，**舊 skill 的刪除與本 repo `AGENTS.md` 的替換都在階段 3 的切換點進行**。每個階段結束時 `npm run ci` 都要通過。

### 階段 1：實作新強制點模組與單元測試（尚不替換本機安裝）

**目標**：完成 v8 核心執行引擎並以自動化測試驗證，不影響目前本機使用中的 v7 環境。

**主要任務**：
- 新增工作樹狀態與快照模組（例如 `src/worktree-state.ts`）：
  - 實作 `{ head_sha, file_digests }` 快照建立、已髒檔案的內容副本、差異計算、程式／文件分類、雙指紋計算與基準推進。
  - 實作 HEAD 移動時的基準重建，以及跨 session 沿用未通過的基準。
  - 實作檔案鎖寫入與工作樹狀態讀寫（存於 `~/.agent-workflow/worktrees/`）。
- 實作 `session-start`：讀取或建立工作樹狀態、計算 `project_id`、輸出開發紀錄目錄路徑與 `status: in_progress` 的紀錄清單。
- 實作 `check-run`：接上 `src/scratch.ts` 的 `run` 模式 supervisor（獨立 `TEMP` 與清理），記錄指令、exit code 與程式碼指紋；`--none --reason` 記錄沒有可執行檢查的理由。
- 實作 `review-mark` 與 `pause`：`review-mark --prepare` 自動輸出全量／第二輪 delta 變更清單、已跑檢查摘要、只讀文件 `Lookup` 提醒與風險檢查清單路徑提示；記錄模式保存 review 通過指紋／純非邏輯略過理由；`pause` 記錄一次性暫停理由，不過濾理由內容。
- 實作 `stop-check`：HEAD 移動時重建基準；對本次改過的文件自動執行 `project-doc Check`；驗證條件 A（含「至少 1 筆檢查通過」與放行推進基準）與條件 B；擋下時附精確補救指令與只讀文件 `Lookup` 提醒；實作 Claude Code 與 Antigravity（檢查 `terminationReason === "NO_TOOL_CALL"`）的輸出格式。
- 接線至 `src/hook-entry.ts` 與 `src/cli.ts`（此階段先與舊指令並存）。
- 撰寫完整單元與整合測試（涵蓋：未追蹤檔案、已髒檔案的 review 範圍只含 agent 修改、同一 session 多輪基準推進、新 session 沿用未通過的基準、HEAD 移動後重建基準、0 筆檢查漏洞與 `--none`、改文件不使測試失效但使 review 失效、改壞文件被擋下、agent 指令型 markdown 視同程式、Antigravity `USER_CANCELED`/`ERROR` 放行）。

**完成條件（DoD）**：
- `npm run typecheck`、`npm run lint`、`npm test` 全部通過。
- 本機全域安裝維持 v7 不受干擾。

---

### 階段 2：新增與改寫 Skills、`AGENTS.md` 草稿與升級清理設定

**目標**：完成 13 個 skills 的精簡重寫與新版 `AGENTS.md` 草稿（多支 skill 互不相依，可派 subagent 平行改寫）。本 repo 的 `AGENTS.md` 與舊 skill 留在原處，到階段 3 切換時才替換與刪除。

**主要任務**：
- **撰寫新版 `AGENTS.md` 草稿**（放在開發紀錄或另一個暫存位置，階段 3 才替換本 repo 的 `AGENTS.md`）：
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
  - 要刪除的 `task-retrospective`、`operational-verification`、`root-cause` 與被合併的舊目錄，**留到階段 3 切換時才刪除**。
  - 更新 `.agents/skills/writing-for-agents/behavior-validation.md` 中的舊 skill 引用。
  - `code-reviewer`、`security-reviewer` 寫成派工指示裡的角色，不建立平台的具名 agent 定義。
- **同步改寫檢查 skill 內容的測試**（例如 `tests-node/skills.test.mjs`、`entrypoint-content.test.mjs`、`workflow-flow-contract.test.mjs`），維持 CI 通過。
- **更新 `adapters/managed-manifest.json`**：
  - 更新 `skills` 目錄清單與 `schema_version: 8`。
  - 將 8 個刪除／更名的舊 skill（`planning`、`implementation-spec`、`codebase-design`、`architecture-review`、`tdd`、`root-cause`、`operational-verification`、`task-retrospective`）加入 `retired_skills`。

**完成條件（DoD）**：
- 所有 13 個 skill 與 `AGENTS.md` 草稿皆與階段 1 新指令一致，無殘留舊 CLI 名稱或舊 skill 交叉引用。
- `npm run ci` 通過。

---

### 階段 3：拆除舊 Runtime、改寫記憶與安裝器，並一次性切換上線

**目標**：拆除所有 v7 淘汰模組與依賴，接通跨平台記憶與安裝器，完成本機原子切換與端對端實測。

**主要任務**：
- **切換入口與 skills**：以階段 2 的草稿替換本 repo 的 `AGENTS.md`；刪除 `task-retrospective`、`operational-verification`、`root-cause` 與被合併的舊 skill 目錄。
- **刪除舊 Runtime 模組與測試**：
  - 刪除 `src/lifecycle/*`（11 支）、`src/classification/change-classifier.ts`、`src/workflow-policy.ts`、`src/policy-matrix.ts`、`src/procedures.ts`、`src/intent.ts`、`src/task-context.ts`、`src/task-report.ts`、`src/misc.ts`、`src/knowledge.ts`、`src/learning.ts`、`src/memory-review.ts`、`src/records.ts`、`src/work-reminders.ts`、`src/session-cleanup.ts`。
  - 精簡 `src/scratch.ts`：僅保留 `run` 模式內部 supervisor，移除 `task`／`session` 模式與 Stop 清理。
  - 從 `src/cli.ts` 移除 20 個淘汰指令與 `project-resolver`、`migrate-state`、`scratch-run`。
  - 刪除 `schemas/`、`templates/task.md`、`scripts/weekly-memory-review.mjs` 與對應舊測試（含 `tests-node/migration.test.mjs`、`policy-*`、`lifecycle.test.mjs`、`knowledge.test.mjs`、`task-report.test.mjs`、`work-reminders.test.mjs` 等）。
- **清理 `package.json` 與 `managed-manifest.json`**：
  - 從 `package.json` 移除 `ajv`、`ajv-formats` 依賴（成為零 runtime 依賴）、移除 `build:scratch` 與 `memory-review` script、從 `files` 移除 `schemas/`、`templates/`、`scripts/weekly-memory-review.mjs`。
  - 改寫 `scripts/run-tests.mjs`：它目前直接 import `dist/agent-workflow-scratch.mjs`，移除 `build:scratch` 後要改用其他方式取得 `run` 模式的 supervisor，否則本 repo 的測試無法執行。
  - 從 `managed-manifest.json` 移除 `schemas/` 與 `canonical: ["templates/"]`。
- **更新保留模組**：
  - `src/project-doc.ts`：剝除 `--task-path` 與 `Remember`，保留 `Lookup`、`Check`、按需 `Stale`。
  - `src/native-memory.ts`：Gemini／Antigravity 改讀 `~/.gemini/antigravity/knowledge` 與 `~/.gemini/GEMINI.md`（僅 `## Gemini Added Memories`），不再掃 `brain/`；實作排除停用詞與兩層注入上限（全文最多 5 筆、1,200 字元＋索引最多 10 筆、300 字元，總量 1,500 字元）；依來源範圍判斷通用與專案記憶；排除各平台入口檔中由安裝器管理的區塊。
  - `src/locale-hooks.ts`：移除 SessionStart 核心規則重複注入，僅保留用詞清單注入。
  - `src/installer.ts` 與 `adapters/{claude,codex,antigravity}/*`：移除 `migrateState`；更新 hooks 模板為 `session-start`、`stop-check`、`locale-context`、`memory-context`；確保升級時移除舊 hooks 並依 `retired_skills` 清理舊 skill；Codex 在 8.0 沒有程式強制點，安裝與 `verify` 時明確顯示。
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
- `.gitignore` 移除 `docs/*` 規則與對應的白名單，讓 `docs/decisions/`、`docs/flows/`、`docs/conventions/` 的新文件能被追蹤；只忽略真正不需要追蹤的檔案。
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
| 階段切換期新舊規則打架 | 階段 1 不替換本機全域安裝；階段 2 只新增與改寫 skill，不刪舊 skill、不替換本 repo 的 `AGENTS.md`；階段 3 連同新版 `AGENTS.md`／skills 與新 hooks 一次性切換 |
| 跨 session 或 resume 繞過強制點 | 狀態以工作樹為單位跨 session 保存；有未通過的變更時新 session 沿用舊基準 |
| 使用者 commit、切分支或 pull 後被誤擋 | HEAD 移動時以新 HEAD 重建基準，不要求替別人的 commit 跑檢查與 review |
| 升級後舊 skill 殘留造成重複觸發 | 8 個淘汰／合併 skill 全部列入 `retired_skills`，並於階段 3 用 `installer.test.mjs` 驗證升級清理 |
| Antigravity `Stop` hook 在取消或錯誤時死鎖 | `stop-check` 明確檢查 `terminationReason === "NO_TOOL_CALL"`，非正常結束直接放行 |
| 誤刪 `~/.agent-workflow/` state root | 僅移除共用記憶相關程式與子目錄，保留 `runtime/`、`worktrees/`、`projects/` 與既有歷史 task 目錄 |
| 單一 session 壓縮後遺失原始需求 | 非小修改於規格確認後立即寫入 `records/<slug>.md`，reviewer 直接讀取原文與具體例子 |
