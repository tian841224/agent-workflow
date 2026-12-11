---
status: historical
---

# Workflow 重新設計討論紀錄（2026-12）

本文件記錄 agent-workflow 重新設計的討論脈絡、設計概念與當時的決定。內容已實作，現行行為以 [workflow runtime](../modules/workflow-runtime.md) 為準。

---

## 1. 設計初衷

### 1.1 最初的七個目標

1. 先討論要開發的功能規格、商業邏輯、驗收標準，並確保開發任務的完成判斷條件與前面制定的功能相符。
2. 確保每一次的任務輸出品質和內容一致，避免因不同模型產生不同的結果或風格。
3. 避免 legacy code 不斷堆疊：開發功能時不在不理想的架構下持續堆疊，造成日後重構困難。要先判斷目前的方法或架構是否不合理（例如依賴方向、過度拆分、單一檔案過大、架構不明確），以最小幅度修改，慢慢導向乾淨、可維護性高、耦合度低的架構。
4. 確保每次開發完都經過測試，包含單元測試與整合測試。
5. 確保每次開發完都有獨立的 agent 進行 code review 與資安檢查（security review）。
6. 確保專案有必要文件，例如架構文件、商業邏輯文件、決策文件、框架文件，讓 agent 能快速了解專案，也能遵循應有的架構開發，保持一致性。
7. 避免模糊不清的需求，確保 agent 理解使用者的需求，且方向一致。

整體目標：在不同模型底下，輸出差異最小，並保有一樣的品質。

### 1.2 討論中補充的設計概念

- **保留靈活性**：原本的設計就是要讓 agent 可以自行判斷，不要做成過度機械化的流程。
- **能機械化的地方機械化，該判斷的地方讓 agent 判斷**。例如單元測試、整合測試、AC 測試，絕大多數都能寫成測試檔執行，不需要由 agent 判斷結果，agent 只需要在出錯時找出問題。
- **越輕越快越好**：整個開發流程以輕量、快速為目標，但不犧牲品質。

### 1.3 外部分析：目前 workflow 的三個主要缺點

使用者另外整理的分析（來自其他 AI 的評估）：

1. **無法保證 AI 產出的結果正確（最嚴重）**：AI 可能誤解需求，卻依照錯誤的規格完成開發，最後測試、review 全部通過。流程正確，不代表結果正確。
2. **Workflow 太複雜，增加維護成本**：任務分類、規格制定、policy、evidence、review、lifecycle 等環節太多。原本只需要 AI 修改幾個檔案，現在卻要維護整套流程。管理 AI 的成本，可能比開發本身還高。
3. **太依賴 AI 自己遵守規則**：部分規則只寫在 prompt 或 skill 裡，無法透過程式強制執行。

---

## 2. 核心原則：分界線

討論中確立、後續所有決定都依循的原則：**結果能不能「不靠理解」就判定對錯。**

| 類型 | 項目 | 誰負責 |
|---|---|---|
| 可機械判定 | 測試有沒有通過；lint、型別、格式；review 看的是不是最新的程式 | 程式自動執行，agent 只在失敗時找原因 |
| 需要理解 | 規格怎麼寫；架構合不合理、要不要先重構；測什麼、怎麼測；review 發現了什麼；風險如何處理 | agent 判斷 |
| 需要決策 | 需求的意思對不對；取捨要選哪個 | 使用者確認 |

推論：

- 不要把判斷包裝成機械檢查。由 agent 自己宣告、再由程式檢查「有沒有宣告」，檢查的是填表而不是結果，只會增加複雜度。
- 不要把機械工作交給 agent 執行再回報。這會衍生出 receipt、證據時效、執行順序等額外機制。

---

## 3. 對現有 workflow 的分析（討論起點）

### 3.1 七個目標的覆蓋度

| 目標 | 現況機制 | 主要缺口 |
|---|---|---|
| 1. 規格與完成條件一致 | task.md 的 Given/When/Then 驗收案例、`evidence-run`、gate | Verify 只看 exit 0，不知道測試在修改前是否會失敗 |
| 2. 跨模型一致 | 大量文字規則與 skill 觸發條件 | 最容易因模型而異的決策，都交給模型自由判斷 |
| 3. 避免 legacy 堆疊 | 硬護欄「最小正確變更」、規範條目、reviewer 閱讀 architecture.md | 沒有可執行的架構檢查；沒有「先整理再加功能」的分支 |
| 4. 測試 | 驗收案例的 Verify 指令 | `tdd` 只是建議，不進 gate；沒有單元與整合測試的分工 |
| 5. Code review 與 security review | 單一 `reviewer` 角色 | security 只在有風險標記時看，而且只是 checklist |
| 6. 必要文件 | project-docs 的 8 種文件類型、`covers` Lookup | 沒有商業邏輯文件，規格結案後就沉進 task 歷史 |
| 7. 避免模糊需求 | Plan mode、規格確認、假設清單 | 入口判斷本身可能被跳過 |

### 3.2 主要問題

- **最容易因模型而異的決策交給模型自由判斷**：入口閘門 `managed_change`、8 個分類維度、約 20 條「X 時讀 Y」的文字觸發條件。
- **成本與保證不對稱**：一個最小的程式修改需要約 7 次 CLI 呼叫，加上 Plan mode 與 reviewer。`intent_hash`、`plan_hash`、waiver 等機制的信任邊界，最後還是 agent 自己加上 `--as-user`。任何修改（包括改文件）都會讓全部證據失效。
- **測試保證比看起來弱**：一般程式修改唯一會被 gate 要求執行的測試，就是驗收案例的 Verify 指令；修 bug、局部功能的 gate 只要求 reviewer。
- **security review 沒有獨立**：一位 reviewer 要同時看正確性、架構、文件、註解、refactor 與資安。
- **架構治理停留在提醒**：沒有可自動執行的架構檢查；`architecture-review` 沒有接進流程。
- **規格只活在 task 裡**：業務規則與驗收案例結案後就變成歷史。
- **認知負荷高**：詞彙多、交叉引用深、中英混寫。
- **與目標關聯弱的子系統**：記憶系統、review-cause、retrospective、每週記憶檢視等，都是固定或半固定成本。

值得保留的設計：Given/When/Then 的具體例子、gate 輸出 `next`、review 的 delta 範圍與 anchors、fix-convergence、規範條目、`covers` 路徑 Lookup、Framework 變更政策。

### 3.3 逐步檢查現有流程

依分界線檢查一個 managed 程式修改會經過的步驟後，可刪減的成本歸成三類：

1. **用機械手段包裝判斷**：核准紀錄（`--as-user`、`approve-intent`、`intent_hash`）、8 個分類欄位編譯成 checklist 與 proofs、`reclassify`／`waive`、文件的 `updated`／`unchanged`／`not_warranted` 宣告。程式記錄的是 agent 自己的宣告，gate 檢查的是有沒有填表。
2. **機械工作交給 agent 執行**：`project-resolver` 後再 `task-init`、agent 逐項 `evidence-run` 並記錄 receipt。由 agent 執行，才衍生出證據時效與執行順序的規則。
3. **放錯時間點**：動手前就要求寫 reviewer 才用得到的 Review anchors、在知道最後改了什麼之前就先建模組文件。

---

## 4. 討論過程與被否決的方案

保留這一節，是為了讓後續討論知道哪些方向已經考慮過、為什麼沒有採用。

### 4.1 第一版設計：以路徑分級與固定 gate 取代判斷（否決）

內容：由敏感路徑與 diff 規模自動分成 Lite／Standard／Deep 三級，搭配固定的 gate 項目、架構檢查的固定答案、reviewer 的 JSON 輸出格式。

否決原因：太機械化，失去靈活性。使用者的原始設計就是要讓 agent 能自行判斷。這一版把判斷換成了規則，違反設計初衷。

### 4.2 AC 的定位

在另一段討論中得出的結論，之後在本次討論中確認：

- **AC（Acceptance Criteria）的一般定義**：需求被視為完成並被接受時必須滿足、從業務角度可觀察的條件。它同時有兩個用途：開發前對齊理解、開發後判定完成。
- **AC 只保留「對齊理解」，不當驗收機制**。動手前用具體例子（Given/When/Then 或「條件 → 結果」）加上假設清單請使用者確認方向。這是唯一能抓到「需求誤解，但測試和 review 全過」的防線。
- 「用 AC 判定完成」和測試、獨立 review 重疊，屬於多餘的成本。
- 測試照專案慣例命名，只描述行為，**不寫 AC 編號**，不留開發過程的痕跡。
- 小修改不必寫正式 AC，一句「改完後會變成什麼」請使用者確認即可。
- 結案後業務規則整理進功能的商業邏輯文件，task 裡的 AC 只留作歷史紀錄。

核對實際檔案時發現：**AC 是一般程式修改唯一會被 gate 要求執行的測試**。一般修 bug、局部功能的 gate 只要求 `role.reviewer`（`tests-node/fixtures/policy-scenarios/normal-bugfix.json`），`docs/modules/workflow-runtime.md` 也寫明「A code task's minimal runtime proof is its acceptance cases」。所以拿掉 AC 的驗收角色時，必須另外補上測試的強制機制。這個問題後來由「結束 hook」解決（見 5.10）。當時討論的「用 BV2 或 RV3 補 proof」已不適用。

### 4.3 Review 的時機與同時修改（多次修正）

1. **結案時又 review 一次？** 是流程圖畫得不清楚。review 只做一次，結案時只是比對 review 的程式和要交付的程式是否相同。
2. **只審自己的修改**：使用者確認 review 只需要審本次開發產生的部分。
3. **如何分辨自己的修改**：提出「agent 第一次編輯檔案前由 hook 存快照」的機制。
4. **有人同時修改時**：使用者希望 review 前發現有其他人在改就先停下來，等對方改完再 review。提出了偵測、停止、由使用者告知改完、重跑測試、併入基準的流程。
5. **使用者否決上述機械流程**：為了 review 的時機做了太多事。
6. **改為交給判斷或隔離**：平常由 agent 自己知道改了什麼；多人並行時用 git worktree 隔離。
7. **最終決定**：使用者直接改變使用習慣，不讓問題發生。同一個專案同一時間只有一個 agent 在改，使用者也不在 agent 工作時同時修改。

### 4.4 Task 的去留

- 小修改不建 task。
- 大型開發原本打算保留精簡的 task（3 個指令、task.md 加上程式記錄的開發起點與 review 狀態）。
- 使用者提問「task 的作用和實用性還大嗎」。評估後發現，在前面的決定之下，task 剩下的用途都能被取代：規格與進度可以寫成 markdown 筆記；開發起點可以用工作樹快照；review 狀態可以由結束 hook 的程式碼指紋處理。
- 結論：拿掉 runtime 管理的 task，改成跨 session 時才建立的開發紀錄。使用者的條件：**在確保品質的情況下**可以接受。

### 4.5 結束 hook 的強度

- 第一版「同一份程式碼只擋一次」被否決：無法確保開發完畢後一定有跑對應的測試。
- 改成每次結束都檢查，只有「開發完畢」或「明確宣告暫停」才放行（見 5.10）。
- 提交時由 CI 檢查是唯一能百分之百保證的方式，列為之後可以再加的項目，不影響本次設計。

### 4.6 第二輪檢查：獨立審查與省略項目盤點

第一版紀錄完成後，回到七個目標重新檢查。這一輪由一個唯讀的 subagent 做獨立審查，主對話逐項核對依據後合併；另外盤點了「現有 workflow 有、但新方案既沒保留也沒刪除」的項目。使用者決定**全部依建議調整**，結果已反映在第 5 節。

主要發現：

- **會讓目標落空的缺口**：具體例子和測試之間沒有對應（目標 1）；驗證缺口沒有在結束時交給使用者確認（目標 1）；reviewer 是 subagent，看不到對話中的原始需求（目標 1、7）；架構只有實作者檢查，小修改完全沒人看架構（目標 3）；結束 hook 只在 Claude 確定能擋下，其他平台可能退回靠自律（目標 2、4、5）。
- **特定情況才出問題**：「這個 session 改過程式」沒有可靠的判斷來源；測試紀錄太容易滿足；文件同步排在 review 之後，卻要 reviewer 核對文件；「只改文件不算改程式」在本 repo 不成立；testing 規則在改程式之後才注入，TDD 卻需要事前知道；「小修改」沒有共同定義；跨平台記憶在 Antigravity 沒有訊息可比對；沒有 subagent 的平台如何 review 沒有定義；reviewer 不看缺了哪些文件；結束回報沒有格式；機械檢查沒提 lint、格式、型別。
- **被省略的項目**：保留使用者既有修改、先指出使用者做法的問題、規格變更要重新確認、規格階段唯讀、先診斷再寫規格、UI 用瀏覽器驗證、共用 helper 檢查、第二輪起沿 anchors 走完整流程、無文件時先建 architecture.md、API 文件規則、秘密不寫入記憶、主動查詢記憶、`permissions.ask`、測試逾時等。

標為「使用者決定」的三項，依主對話的建議定案：

| 項目 | 決定 | 理由 |
|---|---|---|
| Framework 變更政策 | 保留，只用於維護本 repo | 防止 framework 因推測而持續膨脹，與「越輕越好」一致 |
| 依修改路徑找相關記憶 | 不保留 | 原生記憶沒有路徑資訊；與路徑相關的知識由文件的 Lookup 處理 |
| 改了程式沒改測試要記錄理由 | 拿掉 | reviewer 本來就檢查測試涵蓋範圍；這項接近第 2 節否定的填表檢查 |

### 4.7 其他被否決或取代的方案

| 方案 | 結果 | 原因 |
|---|---|---|
| 商業邏輯獨立成一種文件類型（`docs/business/`） | 否決 | 同一個功能會有兩份文件，agent 還要判斷該寫在哪份 |
| 保留共用記憶庫 `~/.agent-workflow` | 否決 | 專案知識已寫進 `docs/`，各平台有原生記憶，這是第三份來源 |
| 記憶注入維持 6 筆、800 字上限 | 否決 → 修正 | 原先打算完全不設上限，第四輪評估後改成兩層（極短全文＋極簡索引，總量壓在 1,500 字內），避免大量命中時灌入雜訊（見 5.12） |
| 測試規則留在 `tdd` | 否決 | `tdd` 只在新增行為時觸發，測試策略卻是每次改程式都需要 |
| 每次都派兩位 reviewer（code 與 security） | 否決 | 成本高；改成碰到資安／權限／外部輸入邊界時才平行加派（見 5.7） |
| 小修改另做一個不需要 task 的檢查指令 | 取代 | 由結束 hook 處理 |
| 「檔案過大」用行數門檻做機械檢查 | 否決 | 檔案大小只是線索，不是缺陷；用門檻判斷又回到被否決的機械化方向 |
| 每次修改都做設計檢查 | 取代 | 一行的修正不需要；改成特定情況才做，其餘由 reviewer 的架構檢查涵蓋 |
| 第一次修改程式後才注入 testing 規則 | 取代 | TDD 需要在寫實作前就知道；原打算在 session 開始時用 hook 注入，第四輪簡化為濃縮 3～4 行常駐 `AGENTS.md`，省去獨立 hook |
| 用 `git stash create` 存工作樹快照 | 否決 | 不支援未追蹤檔案、懸空 commit 可能被 GC 回收，且同一 session 多輪對話會基準漂移；改用 JSON 檔案摘要快照並於放行時推進基準（見 5.10） |

### 4.8 第四輪檢視：技術細節、架構破口與實證修正

針對第三輪定案進行實作可行性與七大目標覆核，並實地查證本機環境（Antigravity `hooks.md`、`src/native-memory.ts`、`src/scratch.ts`），修正以下項目（結果已反映在第 5、8、9 節）：

- **技術陷阱修正**：`git stash create` 改為 `{ head_sha, file_digests }` JSON 快照並於放行時推進基準；條件 A 補上「至少 1 筆檢查通過」避免空集合漏洞；調整 9.2 實作階段順序避免過渡期新舊規則打架；釐清只刪除 `~/.agent-workflow` 內的記憶子系統而非整個 state root。
- **架構與流程收斂**：收緊「小修改略過 review」為僅限「純非邏輯變更」；碰到資安邊界時改由主 agent 直接平行派出 `code-reviewer` 與 `security-reviewer`；同目錄局部重構允許與功能合併走一次 review；非小修改一律寫入輕量開發紀錄防止 context 壓縮遺失規格；記憶注入改為兩層（極短全文＋極簡索引，1,500 字內）；testing 核心鐵律常駐 `AGENTS.md`、省去獨立注入 hook。
- **實證確認三項待確認事項**：Antigravity 的 `Stop` hook 確認可擋下（須檢查 `terminationReason === "NO_TOOL_CALL"`）；Gemini／Antigravity 原生記憶改讀既有原生位置且不再掃描 `brain/`；`scratch` 僅保留提供獨立 `TEMP` 的 `run` 模式 supervisor。

### 4.9 第五輪檢視：對照程式碼的可行性修正

對照兩份文件（本紀錄與 [v8 開發計畫](../plans/2026-12-workflow-v8-plan.md)）與實際程式碼，找出會讓強制點失效、無法照計畫實作，或兩份文件互相矛盾的地方。使用者決定全部依建議調整，結果已反映在第 5、6、8、9 節與開發計畫。

**會讓強制點失效或無法實作**

- **CLI 找不到 session 狀態**：狀態原本存在 `sessions/<session_id>.json`，但 session id 只出現在 hook 的 payload 裡（`src/core.ts`），agent 透過 shell 呼叫的 `check-run`、`review-mark`、`pause` 拿不到。改成以工作樹為單位存放狀態。
- **跨 session 會繞過強制點**：`session-start` 每次重建基準，前一個 session 暫停或中斷時留下的修改，會被新 session 當成基準，不必檢查與 review 就能放行。改成有未通過的變更時沿用舊基準。
- **HEAD 移動時的比對沒有定義**：使用者 commit、切換分支或 pull 之後，相對基準的差異會包含別人的 commit。改成以新 HEAD 重建基準，下一次結束時提示一次仍未通過的變更。

**兩份文件矛盾或特定情況才出錯**

- 文件格式檢查排在文件同步之前，指紋又不含文件，之後把文件改壞仍會放行：改由 `stop-check` 自動檢查。
- 「沒有可執行檢查時記錄理由」沒有對應指令：新增 `check-run --none --reason`。
- `pause` 由程式過濾理由，與分界線矛盾：程式只記錄，理由合不合理由規則與使用者判斷。
- 開發紀錄是自由格式，hook 卻要依狀態列出：規定最小的 frontmatter（`title`、`status`）。
- `code-reviewer`、`security-reviewer` 寫成具名 agent，但安裝器不產生原生 agent 定義：明定為派工指示裡的角色。
- 刪除 `build:scratch` 會讓 `scripts/run-tests.mjs` 無法執行：階段 3 一併改寫。
- 階段 2 刪除舊 skill、替換本 repo 的 `AGENTS.md`，會讓在本 repo 工作的 agent 讀到指向不存在 skill 的規則；階段 2 也沒要求 CI 通過：舊 skill 的刪除與 `AGENTS.md` 的替換移到階段 3，階段 2 同步改寫內容測試。
- Codex 在 8.0 的狀態沒有定義：明定為「有規則、沒有強制點」，安裝與 `verify` 時顯示。
- 「通用個人偏好一律納入」沒有判斷依據：依記憶的來源範圍判斷，並排除安裝器寫入的區塊。
- 快照只存雜湊，改到開發前已髒的檔案時，算不出相對基準的差異：替這類檔案另存內容副本。
- 本 repo 的 `.gitignore` 有 `docs/*`，新的 decision、flow、conventions 文件會被忽略：階段 4 移除這條規則。

**更精確或更輕**

- 記憶上限從範圍改成單一數字，並以字元計。
- 「skill 目錄內的參考文件」定義為上層目錄含有 `SKILL.md` 的 `.md`；`.vscode/` 改稱「編輯器的工作區設定」，與「以檔案類型判斷」一致。
- pre-commit 統一寫成「尚未實作」。
- 原本建議把 `review-mark`、`pause` 與「沒有可執行檢查的理由」合成一個指令。第四輪後 `review-mark` 已有明確的「準備／記錄 review」語意（`--prepare`），硬把暫停併進去反而不好理解，所以不合併：沒有檢查的理由歸到 `check-run --none`，`pause` 維持獨立。

---

## 5. 目前決定

### 5.1 開發流程總覽

```
需求
 │
 ├─ 釐清與規格 ──── agent 判斷要多深；使用者確認方向
 │                   （意圖明確無假設的小修改可直接做，有歧義才一句話確認）
 │                   特定情況做設計檢查
 │
 ├─ 實作 + 測試 ─── agent 判斷寫什麼、測什麼；新行為依 TDD 順序
 │
 ├─ 跑對應的檢查 ── 測試，以及專案有的 lint、格式、型別檢查
 │                   agent 選擇指令，透過紀錄指令執行，程式記錄結果
 │
 ├─ 文件同步 ────── agent 更新文件
 │
 ├─ review ──────── 獨立 reviewer，只審本次的變更（含文件）
 │                   碰到資安邊界時平行加派專職 security reviewer
 │                   僅純非邏輯變更可略過，要寫理由
 │
 ├─ 結束回報 ────── 固定格式；列出驗證缺口請使用者確認
 │
 └─ 結束 ────────── 結束 hook 檢查：開發完畢或明確宣告暫停，才放行
```

- 測試核心鐵律（3～4 行）與語言核心規則常駐 `AGENTS.md`，不另設 testing 注入 hook，也不在 session 開始重複注入語言核心規則；用詞清單維持由 hook 注入。
- 非小修改於規格確認後寫入輕量開發紀錄 markdown（見 5.11），避免單一 session 觸發 context 壓縮或跨 session 時遺失原始需求與具體例子。
- review 有 finding 時：修正 → 重跑受影響的檢查 → 只審新增的部分（第二輪起另沿 anchors 走完整流程，見 5.7）。

### 5.2 需求與規格

**規格確認**

- **取消強制 Plan mode，保留「未確認不動手」強規則**：Plan mode 改為完全選用，不強制切換；但於 `AGENTS.md` 與規格 skill 明確規定**非小修改在規格與具體例子未經使用者明確確認前，禁止開始修改程式、測試或設定**。
- **規格確認留在對話與輕量開發紀錄裡**，拿掉 runtime 的核准紀錄（`intent_approval`、`intent_hash`、`approve-intent`、`--as-user`）。非小修改在確認後順手寫進開發紀錄 markdown（見 5.11），防止單一 session 觸發 context 自動壓縮後遺失原始需求原文與具體例子。
- **小修改**：意圖已完全明確且無隱藏假設時可直接實作；有任何歧義或假設時，一句「改完後會變成什麼」請使用者確認。「小修改」的定義見 5.14。
- **規格確認後有實質變更**（行為、範圍、對外契約、具體例子），要重新請使用者確認，再繼續實作。
- 使用者只要求規格時，交付後等待確認，不開始實作。

**規格內容**

- 使用者的原始需求原文
- Goal、Scope
- 具體例子：條件 → 結果，與原本的「商業邏輯」段落合併
- 假設：**全部列出請使用者確認**。原本 `planning` 的「低風險時自行假設並繼續」，與使用者「不明確就先問」的偏好有落差
- 對外契約或資料結構的變更、新增的相依套件、不可逆或對外的操作（有涉及才寫）
- 非目標
- 驗證缺口：無法自動驗證、要請使用者確認的項目

**規格階段的行為規則**

- 規格階段只做唯讀探索，不修改程式、測試或設定。
- 實際行為與預期不符、原因尚未確認時，先依 diagnosing-bugs 診斷，再寫規格。
- 規格含不可逆操作、資料遷移、權限變更，或建立在未驗證的假設上時，先做 pressure-testing：從風險最高的問題開始，一次問一題，附上建議的答案與理由。

**其他**

- **AC**：只用於對齊理解；開發後作為 reviewer 對照方向的基準，不當驗收項目。
- **業務規則**：結束後整理進 `docs/flows/<功能>.md` 的 `## Business rules` 區塊。
- `planning` 與 `implementation-spec` 合併成一個規格 skill，`expansion.md` 保留為大型開發的選用段落。

### 5.3 架構與避免 legacy 堆疊（目標 3）

兩道檢查，一前一後，由不同的 agent 做：

**1. 實作者的設計檢查（特定情況才做）**

觸發條件：新增檔案或模組、新增依賴、修改的檔案已經很大、要改的地方有規範條目。一行的修正不需要。

檢查內容：新程式放哪、依賴方向對不對、有沒有新增只轉呼叫的包裝、有沒有規範條目指定目標寫法。

結論三選一：

- 直接做
- **先做一次整理用的重構**：
  - **同目錄／同模組內的局部結構整理**（抽 helper、消除 pass-through 包裝、拆小過大函式）：在同一次任務內先重構並跑既有測試確認綠燈，再疊上新功能與新測試，最後合併做一次 review（需要拆成兩個 commit 時由使用者授權拆分）
  - **跨模組或改公開介面的大型重構**：拆成獨立的一次修改（獨立測試 → review），並先請使用者確認
- 回報使用者決定（例如需要改到其他目錄的呼叫端、碰到對外契約）

**2. reviewer 的架構檢查（每次 review 都做，含邏輯類小修改）**

- 依賴方向、分層規則（`docs/architecture.md`）
- 有沒有新增只轉呼叫的包裝
- 修改碰到共用 helper 時，一起讀同目錄的同類 helper，檢查是否疊加出多餘的包裝層
- 新程式是否符合規範條目的目標寫法
- 實作者做過設計檢查時，判斷結論是否成立

**其他**

- 專案有依賴方向檢查工具時，和測試一起執行。
- 規範條目（目標寫法、舊寫法、舊寫法不沿用）保留，作為漸進遷移的機制。
- `codebase-design` 與 `architecture-review` 合併成一個架構 skill，分「設計」與「診斷」兩種用法。AGENTS.md 硬護欄中「最小正確變更」的長段落搬進這個 skill，入口只留一句原則。

### 5.4 測試（目標 4）

**新增獨立的 testing skill，TDD 收進其中一節**：

| 段落 | 內容 |
|---|---|
| 測試分層 | 哪些行為用整合測試、哪些用單元測試；單元測試不能取代從真實入口執行的整合測試 |
| 對應的測試 | 新寫的測試，加上涵蓋改動模組的既有測試；無法判斷時跑全部 |
| 測試環境 | 一次性環境，優先用 Docker，由測試本身建立和清除；沒有 Docker 時的替代方案與驗證缺口 |
| 外部邊界 | 只在外部系統邊界用 mock；無法做成一次性環境的外部服務列為驗證缺口 |
| 測試寫法 | 預期值不能用正式程式碼的演算法算出來；只驗證公開介面看得到的結果 |
| 測試完整性 | 不刪除、不弱化既有斷言，不 skip 既有測試 |
| TDD 流程 | 新增或修改行為時，先寫測試並實際跑一次確認它失敗，再寫最少的實作讓它通過，最後重構 |

**確保每次開發都遵循（三層）**：

| 層 | 內容 | 保證程度 |
|---|---|---|
| 讓 agent 知道 | 將測試核心鐵律（TDD 先紅後綠、不碰真實環境、預期值不用正式演算法算）濃縮為 3～4 行常駐 `AGENTS.md`，改程式時再讀 `testing` skill；不另增 SessionStart 注入 hook | 一定會看到；TDD 順序不檢查 |
| 機械檢查 | 結束 hook：至少有 1 筆對應目前程式碼指紋的檢查指令通過紀錄（專案無可執行檢查時須記錄理由），且跑過的每個檢查指令最近一次都通過 | 一定會執行 |
| 判斷檢查 | reviewer 檢查：測試層級、涵蓋範圍、每個具體例子是否都有測試、預期值來源、既有測試是否被弱化、跑了哪些指令是否足夠 | 獨立判斷 |

- 編譯、型別檢查、lint、單元測試與不依賴外部服務的整合測試，直接用語言原生工具鏈執行，不需要 Docker。
- TDD「先寫失敗測試」的順序無法保證，但要讓 agent 知道。核心規則要說明原因：測試在實作前就通過，代表它沒有驗證到這次的行為。
- 測試的紀錄指令沿用 `scratch` 的 `run` 模式 supervisor 提供獨立 `TEMP` 與清理；卡住的測試由平台的指令逾時終止。
- 專案有 lint、格式、型別檢查時，和測試一起執行與記錄。這也是目標 2 中「風格一致」的機械部分。

### 5.5 環境

- **開發時不碰真實環境**。「真實環境」定義為：不是這次建立、用完不會刪除的環境，包含共用的 dev／staging 資料庫。
- 需要測試外部服務（如 PostgreSQL、Redis、Kafka）時建立一次性測試環境，用完清除；**有 Docker 時優先用 Docker**。
- 清除交給工具，不靠 agent 記得：例如 testcontainers、`docker run --rm`、compose 的 `down -v`。
- **沒有 Docker 時**，直接以原生工具鏈編譯執行單元測試與本機替代品（記憶體資料庫、暫存目錄），無法代表真實外部服務行為的部分列為驗證缺口。
- **`project-bootstrap` 補強**：專案導入規範時，一併盤點並建立一條指令可跑的測試基礎建設（專案有外部 DB／服務依賴且環境有 Docker 時，一次建好一次性整合測試環境）。
- 任務本身要碰真實環境時（部署、正式環境 migration），agent 不執行，只準備好指令、步驟與回復方式交給使用者。
- `operational-verification` 縮成 workflow 裡的幾行：回報本機驗證到哪一層、哪些要由使用者在真實環境確認。

### 5.6 風險處理

- runtime 不再強制各類風險的檢查項目。原本的風險 flag 是 agent 自己標的，標漏了什麼都不會觸發，強制只管得到「標了以後要做的事」。
- 能驗證的風險寫成測試，在一次性環境中執行（例如 migration 的執行與回滾、權限被拒、金額守恆）。
- **reviewer 自己獨立判斷這次修改碰到哪些風險**，不沿用實作者的判斷。從「一個判斷 + checklist」變成「兩個互相獨立的判斷」。
- 依風險主動推翻假設，寫進 reviewer 的風險判斷：
  - 金流、資料寫入、schema、migration、不可逆操作：資料來源、回滾路徑、不變式
  - 資安、權限：trust boundary 與權限假設
  - 對外契約：consumer 的相容性
  - UI：用瀏覽器實際驗證，不以閱讀程式碼代替
- 現有 policy 中各類風險的檢查項目不刪除，集中搬進 `workflow/risk-checklist.md`。
- **確保高風險情境必讀 skill**：於 `AGENTS.md` pointers 與 `workflow/review.md` 明確訂定觸發條件——凡變更涉及**金流、schema／migration、認證／權限、對外契約或不可逆操作**，實作者動手前與 reviewer 審查前**必須先讀取** `workflow/risk-checklist.md`；`review-mark --prepare` 輸出亦固定附上該檔案路徑提示，不設填表 gate 但確保雙邊都不漏讀。

### 5.7 Review（目標 5）

**範圍與時機**

- **凡涉及執行邏輯的程式修改一律 review**（包含邏輯類小修改，如修改條件判斷、控制流）。僅**純非邏輯變更**（純文案、註解、log 文字、排版）可以由 agent 判斷略過；略過時要記錄理由，並寫進結束回報。
- 開發完成、檢查通過、文件同步後，做**一次** review。
- **只審本次開發產生的變更**（含文件），不審使用者原有的修改或其他人的 commit。
- finding 只針對本次的變更，但 reviewer 可以閱讀任何需要的程式來判斷影響（例如改了回傳值導致沒改到的呼叫端出錯，仍算本次的 finding）。
- 順帶看到的既有問題只附帶一提，不算 finding，不擋結束。
- 同時修改由使用習慣避免，不做任何時機相關的機制。

**review 指示的必要內容（搭配 `review-mark --prepare` 自動組裝）**

reviewer 是 subagent，看不到對話。主 agent 派工前先執行 `review-mark --prepare`（唯讀），由程式從工作樹狀態的基準快照自動輸出客觀清單，避免長對話或壓縮後漏列檔案：

- 本次變更檔案清單（第一輪為相對快照的全量變更；**第二輪起自動計算上一輪 review 後的 delta 檔案清單**）
- 已通過的 `check-run` 指令與結果摘要
- 本次改動路徑命中的專案文件與未涵蓋路徑（只讀 `Lookup` 提醒，無填表 gate）
- 高風險檢查指引路徑提示（`workflow/risk-checklist.md`，涉及金流／migration／權限／契約時必讀）

主 agent 派工時將上述輸出連同以下內容一起附上：

- 使用者的原始需求原文與確認過的規格
- 第二輪起：上一輪的 findings 與 anchors

**code-reviewer 的核心檢查項目**（聚焦核心，避免單一 reviewer 清單疲勞）

| 項目 | 內容 |
|---|---|
| 需求 | 對照原始需求，找出「規格是否誤解需求」；這是針對外部分析第 1 點的防線 |
| 正確性與風險 | 改動的欄位與資料流往上下游追；數值、邊界、併發行為沒有測試涵蓋時，列為測試缺口；獨立判斷 5.6 的風險假設 |
| 測試 | 見 5.4 的判斷檢查 |
| 架構 | 見 5.3 的 reviewer 架構檢查 |
| 文件 | 既有文件是否仍正確；新功能是否缺 flow 文件、新的取捨是否缺 decision 文件、新增或修改的對外 API 是否缺 `docs/api/` 文件 |
| 條件觸發收尾 | 僅在改名或移除識別字時依 refactor-sweep 檢查殘留引用；註解僅在有明顯事實錯誤或契約失準時依 clean-comments 核對，不作為每次固定檢查清單 |

**security review（平行派工）**：當本次變更碰到**外部輸入邊界（API／CLI／Webhook）、認證授權、SQL／檔案路徑／指令執行、金流或敏感資料**時，主 agent 在 review 階段**直接平行派出** `code-reviewer` 與專職的 `security-reviewer`（檢查認證授權、輸入信任邊界、秘密處理、指令注入、路徑邊界與權限繞過），兩者唯讀並行不增加等待時間。一般不涉資安邊界的內部邏輯變更，由 `code-reviewer` 附帶把關即可；若 `code-reviewer` 發現潛在資安邊界再補派。專案有 secret scanning、相依套件弱點檢查時，和測試一起執行。

`code-reviewer` 與 `security-reviewer` 是**寫在派工指示裡的角色**，用一般的唯讀 subagent 執行，不是平台的具名 agent 定義。這與 `docs/architecture.md`「Installer 不產生原生 agent 定義」一致，也不需要替三個平台各維護一份 agent 設定。

**回報與處理**

- 每個 finding 標 P1～P3 等級，固定包含：位置、依據、影響、最小修正方向。等級定義與處理規則沿用 AGENTS.md。
- 主 agent 修正前，先核對每個 finding 是否成立。
- 主 agent 最後再核對一次 reviewer 缺乏脈絡而判斷不了的部分：與既有慣例是否一致、是否和既有功能重複或互相覆蓋。

**多輪 review**

- 第一輪 reviewer 回報這次修改經過的入口、呼叫端與共用狀態，作為 anchors。
- 第二輪起：檢查上一輪的 findings 是否已修正、新增的修改，並**沿 anchors 走完整條流程**，確認多次修正累積後仍符合原始需求。每個修正單看都合理，疊加後偏離原設計，只有看整條流程才看得出來。
- 第二輪起，修正前依 fix-convergence 判斷歷次修正是否同一個起因。

**沒有原生 subagent 的平台**

主 agent 另開一次只讀變更、不沿用實作推論的 review，回報時標明「這次 review 不是由獨立 agent 執行」。

### 5.8 文件同步（目標 6）

| 做法 | 決定 |
|---|---|
| 依 `covers` 找出相關文件（Lookup） | 保留 |
| 文件格式檢查（Check） | 保留，由 `stop-check` 對本次改過的文件自動執行（見 5.10） |
| 文件內容是否仍正確 | agent 在 review 前更新，reviewer 核對 |
| 缺了哪些文件 | reviewer 檢查（見 5.7） |
| `updated`／`unchanged`／`not_warranted` 宣告與 gate | 刪除 |
| 每個沒有文件涵蓋的路徑都要補文件或寫理由（`doc_gap` gate） | 刪除填表 gate；改在 `review-mark --prepare` 與 `stop-check` 輸出時附帶一次**只讀 `Lookup` 提示**（列出命中既有文件與未涵蓋路徑），由實作者與 reviewer 依 project-docs 判準判斷 |
| 開發前先建模組文件 | 移到開發後 |
| 記錄讀過哪些文件（Remember、digest） | 刪除 |
| Stale 檢查 | 移出流程，需要時再查 |
| 動手前評估規範條目與分層 | 保留，結果寫進規格 |
| 專案完全沒有文件時，先建立 `docs/architecture.md` 再開始修改 | 保留（小修改不強制先建，避免在無 `docs/` 的 repo 修單點問題過重） |
| 新增或修改對外 API 時，建立或核對 `docs/api/` 文件 | 保留 |
| decision 文件的三個建立條件、glossary 的建立時機 | 保留在 project-docs |
| 文件與程式不一致時以程式為準；規範條目例外，以文件為準 | 保留 |

**文件類型從 8 種合併成 6 種**：architecture（併入 structure 與 dataflow 的總覽部分，保持精簡只放高層分層、依賴方向與文件索引）、flow、module、api、decision、glossary。

**商業邏輯與框架慣例**：商業邏輯寫在 `docs/flows/<功能>.md` 的 `## Business rules` 區塊，一個功能一份文件；跨模組共用的框架慣例與寫法規範（如錯誤封裝、transaction、ORM／sqlc 用法）獨立放在 `docs/conventions/<主題>.md`（或歸入共用基礎設施的 `module` 文件）並由 `architecture.md` 索引，避免 `architecture.md` 過度膨脹。

整套流程不依賴 task，小修改同樣適用。

### 5.9 結束回報

結束時給使用者的回報固定包含：

1. 改了什麼
2. 跑了哪些檢查指令與結果
3. review 結果；略過時寫明理由
4. **驗證缺口**：無法自動驗證、需要使用者確認的項目
5. 暫停時：暫停的原因

固定格式讓不同模型的回報一致，也讓略過理由、驗證缺口與暫停理由一定會被使用者看到。

### 5.10 結束 hook（唯一的程式強制點）

**「改過程式」的判斷**

**狀態以工作樹為單位**

- 基準快照、檢查紀錄、review 紀錄與暫停紀錄存在 `~/.agent-workflow/worktrees/<工作樹路徑雜湊>.json`，不以 session 為單位。`check-run`、`review-mark`、`pause` 是 agent 透過 shell 呼叫的 CLI，拿不到 hook payload 裡的 session id，只能依目前工作樹找到狀態。這也符合「同一個工作樹同一時間只有一個 agent」的使用習慣（5.7）。

**基準快照**

- 快照格式是 JSON（`{ head_sha, file_digests: Record<path, sha256> }`），同時涵蓋已追蹤異動與未追蹤檔案；不用 `git stash create`，避免漏記未追蹤檔案與懸空 commit 被 GC 回收。不會改動工作樹，agent 也不需要做任何事。
- **建立快照時已經有未提交修改的檔案（含未追蹤檔案），另存一份內容副本**。只有這類檔案需要，數量少。agent 之後若改到這些檔案，才算得出相對基準的內容差異，review 不會把使用者原有的修改一起審。
- **基準只在條件 A（開發完畢）放行時推進**，避免同一 session 尚未 commit 時，後續純問答或只改 `.md` 文件的回合被上一輪的程式 diff 誤擋。
- **新 session 不會重設未通過的基準**：session 開始時（包含 `--resume` 與 context 壓縮後重新觸發的 SessionStart），如果這個工作樹的狀態中還有未通過條件 A 的程式變更，就沿用舊基準，並提示 agent 先讀開發紀錄、補齊檢查與 review。否則前一個 session 暫停或中斷時留下的修改，會被新 session 當成基準，不必檢查與 review 就能放行。工作樹沒有未通過的變更時，才以目前狀態建立新基準。
- **HEAD 移動時以新 HEAD 重建基準**：使用者 commit、切換分支或 pull 之後，HEAD 改變。這些操作都需要使用者授權，所以視為使用者的操作，以新 HEAD 和目前工作樹重建基準，不要求替別人的 commit 跑檢查與 review。重建當下若仍有未通過條件 A 的變更，下一次結束時提示一次。
- 「改過什麼」與程式碼指紋都以目前基準快照計算。因此用 shell 修改的檔案也算得到，開發前就存在的未提交修改（含未追蹤檔案）也不會被算進本次。

**哪些檔案算程式**

- **以檔案類型判斷是否為「程式」，不以路徑判斷，也不需要專案設定檔**。純文件（`.md`、`.mdx`、`.txt`、`.rst`、`.adoc`）、版控與編輯器設定檔（`.gitignore`、`.gitattributes`、`.editorconfig`、編輯器的工作區設定）及靜態圖片資產除外，其餘檔案與行為設定檔（`.json`、`.yaml`、`.toml` 等）都算程式。
- **會改變 agent 行為的 markdown** 歸為「agent 指令」類型，**視同程式**，修改時觸發結束 hook（本 repo 可搭配 `contract-lint` 與 `tests-node` 檢查）。判斷規則：檔名是 `AGENTS.md`、`CLAUDE.md`、`SKILL.md`，或上層目錄含有 `SKILL.md` 的 `.md`（skill 的參考文件）。

**放行條件**

agent 要結束工作時，只要相對快照改過程式，**每次都檢查**，符合下列其中一項才放行：

| 放行條件 | 內容 |
|---|---|
| A. 開發完畢 | 以目前的程式碼指紋，**至少有 1 筆**檢查指令通過紀錄（專案無任何可執行檢查時，以 `check-run --none --reason` 記錄理由），且跑過的每個檢查指令最近一次都通過；本次改過的文件通過格式檢查；而且有 review 紀錄，或（僅限純非邏輯變更）已記錄略過 review 的理由 |
| B. 明確宣告暫停 | 記錄暫停的原因，例如開發中途發現規格缺口要問使用者，或卡在缺少的環境 |

都不符合時擋下，列出缺少的項目與精確的一行補救指令。

```
修改程式
  → agent 選擇對應的檢查指令，透過紀錄指令執行（程式記錄結果與程式碼指紋）
  → 文件同步
  → review（記錄指紋），或判定純非邏輯變更而略過（記錄理由）
  → 結束 ── hook 檢查 ─┬─ 符合 A（推進基準快照）或 B → 放行
                       └─ 都不符合 → 擋下，列出缺少的項目與補救指令（每次都擋）
```

- 跑哪些檢查由 agent 判斷；執行與結果由程式記錄。跑了哪些指令會列進 review 的指示，由 reviewer 判斷是否足夠。
- 檢查指令的指紋只算程式路徑，修改文件不會讓測試結果失效；review 的指紋涵蓋程式與文件。
- **文件格式檢查由 stop-check 自己執行**：對本次改過的文件跑 `project-doc Check`，不交給 agent 透過 `check-run` 執行。否則流程是「檢查 → 文件同步」，檢查指紋又不含文件，之後把文件改壞仍會放行。這是機械工作，agent 不需要另外操作。
- review 之後又修改時，指紋不同，hook 會要求把差異送 reviewer。這也解決了「context 壓縮後忘記 review 之後還改過東西」的問題。

**暫停的四個補強**

1. 規定哪些不算暫停：「詢問是否要跑測試或 review」「回報已完成」都不是合法的暫停理由。這是寫在 `AGENTS.md` 的規則，**`pause` 指令不以程式過濾理由**：理由是否合理屬於判斷，用關鍵字比對換個說法就能繞過，也可能誤擋合理的暫停。程式只負責記錄理由與「用過即失效」，理由由使用者在結束回報中看到。
2. 暫停只對下一次結束有效，用過就失效。
3. 暫停理由一定要寫在給使用者的訊息裡（結束回報第 5 項）。
4. `AGENTS.md` 明寫「改過程式後若需停下來詢問使用者，先執行暫停紀錄指令再回覆」，且被 hook 擋下時直接提示該指令，減少中途詢問多燒一輪的摩擦。

**已知的漏洞**：agent 明明開發完畢，卻宣告成暫停。可能出現在三種情況：把「要不要跑測試」當成問題來問；測試一直修不好想先交差；長時間開發接近 context 上限時想收尾。加上補強後，剩下的只有刻意編造理由。

**跨平台**

- **Claude Code**：結束 hook 確定可以擋下。
- **Antigravity**：已查證官方 `hooks.md`，`Stop` hook 可透過 exit `0` 與 stdout `{"decision": "continue", "reason": "..."}` 擋下並要求繼續。實作時**必須檢查 `terminationReason === "NO_TOOL_CALL"`** 才攔截（避免在 `USER_CANCELED`、`ERROR`、`MAX_TOKEN_BUDGET_EXCEEDED` 時卡死），並留意其預設 30 秒逾時與非 0 exit code 會 fail open。
- **Codex**：仍待驗證 Stop 事件能否擋下。擋不下的平台，後續再補 **git pre-commit hook** 作為備援（尚未實作）。**8.0 中 Codex 的狀態是「有 v8 規則、沒有程式強制點」**；安裝與 `verify` 時明確顯示這個平台未啟用強制點，避免使用者以為三個平台的保證相同。
- 提交時由 CI 檢查是唯一能百分之百保證的方式，列為之後可以再加的項目。

### 5.11 開發紀錄（取代 runtime 管理的 task）

- 小修改不建立任何紀錄。
- **非小修改一律在規格確認後建立輕量開發紀錄**（不只限跨 session），避免單一 session 內觸發 context 自動壓縮時遺失原始需求原文與確認過的具體例子。
- 開發紀錄是一份 agent 自由撰寫的 markdown，不由 runtime 管理、不進 gate，內容包含：原始需求原文、Goal 與 Scope（含具體例子、假設、非目標）、設計（需要時）、進度、review 摘要與 anchors。
- 唯一的固定格式是開頭的 frontmatter：`title` 與 `status`（`in_progress` 或 `done`）。`session-start` 依這兩個欄位列出進行中的紀錄，其餘內容維持自由撰寫。
- **存放位置：共用目錄** `~/.agent-workflow/projects/<專案>/records/`，不進專案 repo，三個平台都讀得到（`~/.agent-workflow/` state root 保留供 runtime、工作樹狀態與開發紀錄使用）。
- **確保 workflow 讀得到與建得出來**：session 開始時，`session-start` hook 自動印出**本專案的開發紀錄目錄路徑**（`~/.agent-workflow/projects/<project_id>/records/`）以及目前進行中的開發紀錄列表（標題與路徑），agent 不需另跑 `project-resolver` 即可新建或續寫。這是機械工作，不靠 agent 記得去找。
- 不另外維護 `templates/task.md`（連同 `templates/` 一併刪除），開發紀錄的建議區塊直接寫在 `workflow`／規格 skill 內。
- **決策紀錄放在專案目錄**：開發途中影響後續開發的決定，寫進專案的 `docs/decisions/`（decision 文件），不寫在開發紀錄裡。開發紀錄只保留指向決策文件的連結。

### 5.12 記憶

**刪除**

- `~/.agent-workflow` 內的共用記憶子系統（`knowledge`、`learning`、`memory` 目錄與相關指令：`learn` 的寫入、`knowledge`、`skill-draft`、`memory-review`、`review-cause`），以及每週記憶檢視。`~/.agent-workflow/` state root 本身保留給 runtime、工作樹狀態與開發紀錄使用。
- 依修改路徑找相關記憶，以及依路徑找出改過同一批檔案的過往任務。與路徑相關的知識由文件的 Lookup 處理。

**寫入**

- 記憶一律寫進各平台自己的原生記憶；專案決策與業務規則寫進 `docs/`。
- 秘密、token、密碼、連線字串與個資一律不寫入。
- `learn` skill 簡化：專案決策寫進 `docs/`，其餘寫進當下平台的原生記憶。

**跨平台載入**（使用者需求：在任一平台時，主動載入其他平台的原生記憶）

- 保留 `src/native-memory.ts` 讀取三個平台原生記憶的能力。Gemini／Antigravity 端改讀既有原生位置：`~/.gemini/antigravity/knowledge`（若存在）與 `~/.gemini/GEMINI.md`（僅擷取 `## Gemini Added Memories` 區塊），不再掃描 `~/.gemini/antigravity/brain`（該目錄存放單次對話的 artifacts、`scratch/` 與 `.system_generated/` 工具輸出暫存）。
- 注入來源是**其他平台**的原生記憶；自己平台的記憶由平台原生載入，不重複注入。
- 改採**「極短全文＋極簡索引」兩層結構**，總注入量上限 **1,500 字元**（排除通用高頻停用詞，如 `test`、`fix`、`error`、`檔案`、`修改`）。上限一律以字元計，中英文相同：
  - **層 1（帶全文，最多 5 筆、1,200 字元）**：通用個人偏好（一律納入）＋ 命中目前專案與訊息關鍵字的記憶。排序採**相關度優先，同分時以最新更新時間勝出**，兼顧長期重要記憶與近期脈絡。
  - **層 2（純標題索引，最多 10 筆、300 字元）**：其餘命中或最近更新的記憶，每筆只印一行「`[日期] 標題（路徑）`」，agent 看到有需要再用主動查詢讀全文。
- **「通用」與「專案」依記憶的來源範圍判斷**：原生記憶沒有種類標記，所以使用者層級的記憶來源（例如 `~/.gemini/GEMINI.md` 的 `## Gemini Added Memories`）算通用，綁定專案的記憶來源（例如 `~/.claude/projects/<slug>/memory`）算專案。
- **排除安裝器寫入的區塊**：各平台入口檔中由安裝器管理的區塊（v8 workflow 規則本身）不當成記憶注入，避免把同一份規則重複注入。
  - 只看目前專案的記憶與跨專案的通用記憶；同一 session 已帶出全文的不重複帶出。
- Antigravity 沒有提交訊息的事件，在 session 開始時以相同兩層上限注入通用偏好與目前專案的記憶。
- 保留**主動查詢**：自動注入沒帶出全文、但 agent 看到索引或認為需要時，可以明確查詢。
- 記憶只作參考，使用前核對現況。

### 5.13 Hooks

| Hook | 時機 | 決定 |
|---|---|---|
| 語言用詞注入（`locale-context`） | 每次提交訊息 | 保留（核心規則常駐 `AGENTS.md`，不再於 session 開始重複注入） |
| 記憶注入（`memory-context`） | 每次提交訊息（Antigravity 為 session 開始） | 保留，來源改為其他平台的原生記憶，採兩層（極短全文＋極簡索引，總量 1,500 字元） |
| session 起點（`session-start`） | session 開始 | 保留，建立或沿用工作樹狀態（有未通過的變更時沿用舊基準），並印出本專案的開發紀錄目錄路徑與進行中列表 |
| 結束 hook（`stop-check`） | agent 結束工作 | 新增，唯一的程式強制點（自動檢查改過的文件格式；HEAD 移動時重建基準；放行時推進基準；Antigravity 僅於 `NO_TOOL_CALL` 時攔截） |
| git pre-commit hook | 提交前 | 備援方案，待驗證 Codex 後決定是否需要 |
| 編輯提醒（`edit-reminder`） | — | 刪除 |
| 未結案 task 提醒（`task-reminder`） | — | 刪除 |
| scratch 暫存系統 | 指令執行期 | 保留單次指令即清理（`kind: "run"`）的 supervisor 供檢查指令使用獨立 `TEMP`；刪除 `task`／`session` 模式與 Stop 清理 |

另外保留：安裝器把破壞性 Git 指令寫進 Claude 的 `permissions.ask`，由平台跳出確認。

### 5.14 AGENTS.md

**移除**

- `managed_change` 入口閘門與 `scratch-run` pointer。每個程式修改都由結束 hook 把關，規格寫多深由 agent 判斷；暫存由檢查紀錄指令內部自動處理。

**保留**

- Git 授權規則與破壞性操作規則。
- 保留使用者既有的修改與資料。
- 使用者指定的做法明顯錯誤、矛盾、危險或造成不必要的複雜度時，先指出問題與影響，提出替代方案。
- Subagent、Code review 等級（P1～P3）、程式碼註解規則。
- 查看前端頁面優先讀 DOM；撰寫 UI 時避免多餘的標籤與說明。
- 語言核心規則（只留此處，不於 SessionStart 重複注入）。

**新增或調整**

- 硬護欄新增「開發時不碰真實環境」，以及「非小修改在規格與具體例子未經使用者確認前，不開始修改程式、測試或設定」（取消強制 Plan mode，以明確規則取代）。
- 新增 3～4 行測試核心鐵律（TDD 先紅後綠、不碰真實環境、預期值不用正式演算法算），取代獨立的 testing SessionStart hook。
- 新增「改過程式後若需停下來詢問使用者，先執行暫停紀錄指令再回覆」。
- pointers 新增強制觸發條目：**涉及金流、schema／migration、認證／權限、對外契約或不可逆操作時，實作前與 review 前必讀 `workflow/risk-checklist.md`**。
- 「最小正確變更」的長段落搬進架構 skill，入口只留一句原則。入口越短，跨模型的差異越小。
- **定義「小修改」一次，並附例子**，並與「可略過 review」解耦：「小修改」用於省去事前成本（意圖明確無假設可直接做、不做事前設計檢查、不建開發紀錄、無 `docs/` 時不強制先建 `architecture.md`）；可略過 review 另限縮為「純非邏輯變更」（文案、註解、log 文字、排版）。
- pointers 依新的 skill 調整。

### 5.15 Skills

| 調整後 | 來源 |
|---|---|
| workflow | 重寫成短版；刪除 `capability-selection`、`risk-flags`、`evidence`、`elevated`、`memory` 子文件；保留並改寫 `review.md`，新增集中式的 `risk-checklist.md`（金流／migration／權限／契約／不可逆操作必讀） |
| 規格 skill | `planning` + `implementation-spec`（含 `expansion.md`） |
| 架構 skill | `codebase-design` + `architecture-review` |
| refactor-sweep | 保留 |
| testing | 新增；`tdd` 收進其中一節 |
| diagnosing-bugs | 保留，併入 `root-cause` 的核心：補一個能擋住它的測試；同類問題第二次出現就寫成文件規則 |
| fix-convergence | 保留 |
| project-docs | 保留，依 5.8 簡化 |
| project-bootstrap | 保留 |
| learn | 保留，依 5.12 簡化 |
| git-commit | 保留 |
| clean-comments | 保留 |
| localization-tw | 保留 |
| writing-for-agents | 保留（只用於維護本 repo） |

刪除：`task-retrospective`、`operational-verification`（縮進 workflow）、`root-cause`（併入 diagnosing-bugs）。總數從約 19 個減為 13 個（不含 writing-for-agents）。

**舊 skill 升級清理**：將刪除與合併更名的 8 個舊 skill（`planning`、`implementation-spec`、`codebase-design`、`architecture-review`、`tdd`、`root-cause`、`operational-verification`、`task-retrospective`）加入 `adapters/managed-manifest.json` 的 `retired_skills`，讓安裝器升級 v8 時自動移除舊資料夾與 symlink，避免新舊 skill 同時觸發。

### 5.16 Runtime 與 repo 維護

| 保留 | 刪除 |
|---|---|
| 安裝器與 adapters，含外部整合安裝（ponytail、hallmark 等）與 skill 的必裝、選裝、舊 skill 退役清理（`retired_skills`） | lifecycle（狀態轉換、gate、evidence、ownership、worktree lease）與 `migrate-state`（含 `tests-node/migration.test.mjs`） |
| 輕量 hook 入口（`src/hook-entry.ts` → `dist/agent-workflow-hook.mjs`）：`session-start`、`stop-check`、`locale-context`、`memory-context` | workflow policy、policy-matrix、分類與 `reclassify`／`waive` |
| 主 CLI 入口（`src/cli.ts` → `dist/agent-workflow.mjs`）：`install`／`repair`／`verify`／`uninstall`、`check-run`、`review-mark`、`pause`、`project-doc`、`memory-context`、`contract-lint` | `task-init`、`task-write`、`approve-intent`、`evidence-run`、`pre-review`、`review-record`、`close-task`、`task-report`、`project-resolver`、`scratch-run` 等舊指令 |
| `scratch` 單次執行（`run` 模式）內部 supervisor（供 `check-run` 使用獨立 `TEMP`） | `scratch` 的 `task`／`session` 模式、Stop 清理與獨立 `build:scratch` bundle（`dist/agent-workflow-scratch.mjs`）；`task-reminder`、`edit-reminder` |
| `project-doc` 的 `Lookup`、`Check` 與按需 `Stale`（剝除 `--task-path` 與 `Remember`） | `~/.agent-workflow` 內的共用記憶子系統（`knowledge`／`learning`／`memory`）、`scripts/weekly-memory-review.mjs` 與 `docs/weekly-memory-review.md` |
| 原生記憶讀取、注入與主動查詢 | `schemas/` 與 `package.json` 的 `ajv`／`ajv-formats` 依賴（改為零 runtime 依賴）；`templates/task.md`（與 `managed-manifest.json` 的 `canonical: ["templates/"]`） |
| Claude 的 `permissions.ask` | |
| 精簡後的 contract-lint | |
| 框架本身的測試（`tests-node`）與 CI，實作時大幅改寫 | |
| 工作樹狀態 `~/.agent-workflow/worktrees/`（新增，取代以 session 為單位的狀態） | |

**尚未實作**：git pre-commit 備援，待驗證 Codex 的結束 hook 後決定。

`scripts/run-tests.mjs` 目前直接 import `dist/agent-workflow-scratch.mjs`。刪除 `build:scratch` 時要一併改寫，否則本 repo 自己的測試會無法執行。

**Framework 變更政策**保留在 `docs/architecture.md`，只用於維護本 repo：修改 agents、skills、hooks 或 runtime 時，寫出 trigger、evidence、minimal_change、non_goals。

### 5.17 跨模型一致（目標 2）的做法彙整

- 入口變短，skill 從約 19 個減為 13 個，交叉引用減少。
- 測試核心鐵律與語言核心規則常駐 `AGENTS.md`，用詞清單由 hook 主動注入，不只依賴 skill 的觸發描述。
- 唯一的強制點由程式執行，與模型無關；凡涉及執行邏輯的變更一律經獨立 review，僅純非邏輯變更可略過。
- 「小修改」只定義一次並附例子，減少不同模型的判斷差異。
- reviewer 的指示內容、固定檢查項目、finding 格式，以及結束回報都有固定格式。
- lint、格式、型別檢查與測試一起執行，維持程式風格一致。
- 修改重要 skill 時，用既有的 `behavior-validation` 讓不同模型跑同幾個情境比較結果。

---

## 6. 決定與七個目標的對照

| 目標 | 由哪些決定達成 |
|---|---|
| 1. 規格與完成條件一致 | 規格確認與變更重新確認（5.2）；reviewer 檢查每個具體例子都有測試或列為驗證缺口（5.4、5.7）；結束回報列出驗證缺口請使用者確認（5.9）；結束 hook 把關（5.10） |
| 2. 跨模型一致 | 5.17 |
| 3. 避免 legacy 堆疊 | 實作者的設計檢查與 reviewer 的架構檢查（5.3） |
| 4. 測試 | testing skill 與三層遵循機制（5.4）；一次性測試環境（5.5）；結束 hook（5.10） |
| 5. Code review 與 security review | 5.7；無 subagent 平台的替代做法 |
| 6. 必要文件 | 文件同步、缺文件檢查、商業邏輯文件（5.8） |
| 7. 避免模糊需求 | 原始需求原文、假設全部列出、pressure-testing、reviewer 對照原始需求（5.2、5.7） |

外部分析的三個缺點：

| 缺點 | 對應 |
|---|---|
| 1. 無法保證結果正確 | 無法機械化。用規格確認、具體例子、假設清單，加上 reviewer 對照原始需求、檢查例子都有測試，以及結束時請使用者確認驗證缺口，及早抓到誤解 |
| 2. 太複雜 | 拿掉 task runtime、分類、核准紀錄、證據機制、共用記憶庫；指令與 skill 大幅減少 |
| 3. 太依賴 AI 遵守規則 | 結果類規則（檢查、review 紀錄、文件格式）由結束 hook 強制（Codex 在 8.0 尚無強制點，pre-commit 備援尚未實作）；判斷類規則寫成原則，由獨立 reviewer 檢查結果 |

---

## 7. 已知的取捨

- **測試的強制只在結束 hook**：存在「宣告成暫停」的漏洞（5.10），百分之百的保證要靠提交時的 CI。
- **風險處理依賴兩個獨立判斷**：runtime 不再強制風險檢查項目，改由實作者與 reviewer 各自判斷。
- **同時修改依賴使用習慣**：沒有任何機制處理多人或多個 agent 同時修改。
- **reviewer 的獨立性仍是 agent 的宣稱**：程式無法確認 review 真的由獨立的 subagent 執行；沒有 subagent 的平台，review 只能由主 agent 執行並標明。
- **TDD 順序不檢查**：只保證測試存在、跑過、通過。
- **測試選擇由 agent 判斷**：結束 hook 只確認跑過的指令都通過，不確認選得夠不夠；這部分由 reviewer 判斷。
- **平台依賴**：結束 hook 與跨平台記憶都依賴各平台的 hook 能力與原生記憶格式，平台改版時可能需要調整。

---

## 8. 待確認事項

**需要實際驗證**

1. 結束 hook 能否擋下：Claude Code 與 Antigravity 已確認可擋下（Antigravity 須檢查 `terminationReason === "NO_TOOL_CALL"`，見 5.10）；僅剩 Codex 尚未註冊結束 hook，須確認 Stop 事件能否擋下，擋不下時再評估 pre-commit 備援。
2. Claude Code 與 Codex 原生記憶目前的位置、格式與內容（Gemini／Antigravity 已確認改讀既有原生位置，不再掃描 `brain/`，見 5.12）。

**尚未決定**

3. pre-commit 備援的細節（僅在 Codex 結束 hook 無法擋下時才需要決定）：如何安裝到目標專案、與專案既有的 pre-commit 設定如何共存。

**已決定（2026-12 第三輪）**

| 項目 | 決定 |
|---|---|
| Plan mode | 改為選用，不強制；規格在對話中確認即可 |
| 「小修改」的定義 | 同時符合：只改既有檔案的局部邏輯（不新增檔案、模組、依賴或對外介面）；不碰資安、權限、金流、資料結構或 migration；一句話就能說清楚修改意圖且沒有歧義。例：修正文案、調整常數、修一個條件判斷、補 log。反例：新增 API 欄位、改共用 helper 的簽章、調整權限檢查 |
| 哪些檔案算程式 | 以檔案類型判斷（見 5.10），不用路徑與專案設定檔 |
| 開發紀錄與決策紀錄 | 開發紀錄放共用目錄並由 hook 列出；決策紀錄放專案的 `docs/decisions/`（見 5.11） |
| 舊版資料 | 不做遷移。v8 安裝時移除舊的 hooks 與指令；既有的 task 資料夾原樣保留，不再讀取 |
| pre-commit 備援 | 先不做。驗證 Codex 結束 hook 能否擋下之後再決定 |

**已決定（2026-12 第四輪）**

| 項目 | 決定 |
|---|---|
| Gemini／Antigravity 原生記憶位置 | 改讀既有原生位置：`~/.gemini/antigravity/knowledge`（若存在）與 `~/.gemini/GEMINI.md` 的 `## Gemini Added Memories` 區塊，不再掃描 `brain/`（見 5.12） |
| 跨平台記憶注入上限 | 採兩層結構（總量 1,500 字內）：全文最多 3～5 筆約 1,000～1,200 字（相關度優先、時間決勝）＋純標題索引最多 10 筆約 300 字（見 5.12） |
| 工作樹快照與多輪基準 | 改用 `{ head_sha, file_digests }` JSON 快照取代 `git stash create`，並於每次開發完畢放行時推進基準（見 5.10） |
| 放行條件 A 與略過 review 邊界 | 條件 A 須至少 1 筆檢查指令通過（或記錄無檢查理由）；凡邏輯變更一律 review，僅純非邏輯變更可略過（見 5.7、5.10） |
| agent 指令型 markdown 與設定檔排除 | `AGENTS.md`、`CLAUDE.md`、`SKILL.md` 及 skill 參考文件視同程式；`.gitignore`、`.editorconfig`、`.vscode/` 與靜態圖片排除在程式之外（見 5.10） |
| 單一 session 規格保存 | 非小修改一律於規格確認後寫入輕量開發紀錄 markdown，防止 context 壓縮後遺失原始需求與具體例子（見 5.2、5.11） |
| 平行 Security Review 與局部重構 | 碰到資安／權限／外部輸入邊界時直接平行派 `code-reviewer` 與 `security-reviewer`（見 5.7）；同目錄局部重構允許與功能合併走一次 review（見 5.3） |
| testing 規則注入與 scratch 系統 | testing 核心鐵律改為 3～4 行常駐 `AGENTS.md`，不另設 SessionStart hook（見 5.4、5.13）；`scratch` 保留 `run` 模式 supervisor 供檢查指令使用獨立 `TEMP`，刪除 `task`／`session` 模式（見 5.13） |
| 無文件 repo、框架慣例與整合測試 | 小修改不強制先建 `architecture.md`；跨模組框架慣例可放 `docs/conventions/` 並由 `architecture.md` 索引（見 5.8）；無 Docker 時直接原生編譯測試，`project-bootstrap` 補齊有外部服務專案的一次性整合測試環境（見 5.5） |
| 原專案殘留與入口串聯 | `session-start` 直接印出本專案開發紀錄目錄路徑並刪除 `project-resolver`；刪除 `templates/task.md`、`migrate-state`、對外 `scratch-run` 與 `build:scratch`、`scripts/weekly-memory-review.mjs`、`schemas/` 與 `ajv` 依賴（零 runtime 依賴）；8 個舊 skill 加入 `retired_skills`；`project-doc` 剝除 `--task-path` 與 `Remember`；明確劃分 `hook-entry.ts` 與 `cli.ts` 指令介面（見 5.15、5.16） |
| 風險必讀、文件保鮮與自動 delta | 涉及金流／migration／權限／對外契約／不可逆操作時，於 `AGENTS.md` pointer 與 `review.md` 明確要求實作前與 review 前必讀 `workflow/risk-checklist.md`；`review-mark --prepare` 自動輸出全量／第二輪 delta 變更清單、已跑檢查摘要、只讀文件 `Lookup` 提醒（命中文件與未涵蓋路徑）與風險清單路徑；`stop-check` 同步附帶只讀文件提醒（無填表 gate）；取消強制 Plan mode，改以「非小修改未確認規格不動手」強規則把關（見 5.2、5.6、5.7、5.8） |

**已決定（2026-12 第五輪）**

第五輪的決定若與第四輪不同，以第五輪為準（討論脈絡見 4.9）。

| 項目 | 決定 |
|---|---|
| 狀態存放單位 | 以工作樹為單位，存在 `~/.agent-workflow/worktrees/<工作樹路徑雜湊>.json`，讓 CLI 不需要 session id 也能找到狀態（見 5.10） |
| 跨 session 的基準 | 工作樹有未通過條件 A 的變更時，新 session 沿用舊基準並提示；沒有時才建立新基準（見 5.10） |
| HEAD 移動 | commit、切換分支、pull 後以新 HEAD 重建基準；當下仍有未通過的變更時，下一次結束提示一次（見 5.10） |
| 已髒檔案 | 建立快照時已有未提交修改的檔案另存內容副本，讓 review 只看 agent 的修改（見 5.10） |
| 文件格式檢查 | 由 `stop-check` 對本次改過的文件自動執行，並列入條件 A（見 5.8、5.10） |
| 沒有可執行檢查的專案 | 以 `check-run --none --reason` 記錄理由（見 5.10） |
| `pause` | 程式只記錄理由與一次性失效，不過濾理由內容（見 5.10） |
| 開發紀錄格式 | 只固定 frontmatter 的 `title` 與 `status`，其餘自由撰寫（見 5.11） |
| reviewer 角色 | `code-reviewer`、`security-reviewer` 是派工指示裡的角色，不建立平台的具名 agent 定義（見 5.7） |
| 記憶注入 | 層 1 最多 5 筆、1,200 字元；層 2 最多 10 筆、300 字元；總量 1,500 字元；通用與專案依來源範圍判斷；排除安裝器寫入的區塊（見 5.12） |
| agent 指令型 markdown | 檔名是 `AGENTS.md`、`CLAUDE.md`、`SKILL.md`，或上層目錄含有 `SKILL.md` 的 `.md`（見 5.10） |
| Codex 在 8.0 | 有 v8 規則、沒有程式強制點；安裝與 `verify` 時顯示（見 5.10） |
| 階段切換 | 階段 2 只新增與改寫 skill，並維持 CI 通過；舊 skill 的刪除與本 repo `AGENTS.md` 的替換移到階段 3（見 9.2） |
| 本 repo 的 `.gitignore` | 階段 4 移除 `docs/*` 規則（見 9.2） |

**已決定（2026-12 實作）**

實作時相對計畫的變更。與前面各輪不同時，以這一節為準。

| 項目 | 決定 |
|---|---|
| Codex 的結束 hook | 查證 Codex 原始碼：Stop hook 輸出 `{"decision":"block","reason":"..."}` 可以擋下並要求繼續，輸出欄位以 `deny_unknown_fields` 解析，只能用 `continue`、`stopReason`、`suppressOutput`、`systemMessage`、`decision`、`reason`。三個平台都註冊 `stop-check`，取代 5.10、5.16 的「Codex 在 8.0 沒有程式強制點」；第 8 節第 1、3 項結案，不實作 pre-commit 備援。安裝與 `verify` 改為提醒 Codex 的 hooks 變更後要在 `/hooks` 重新核准 |
| 連續擋下的上限 | 同一輪、同一組缺少項目連續擋下 8 次後，下一次結束放行並列出仍缺的項目，要求在結束回報告知使用者；基準不推進，下次結束照常檢查。Claude Code 本身在連續 8 次後不再呼叫 Stop hook，Codex 沒有上限，所以由 `stop-check` 自己計數、三平台一致。計數不納入指紋，避免邊改邊不完成時一直卡住 |
| review 結果 | `review-mark --summary` 必須帶 `--result pass\|fail`。只有 `pass` 滿足條件 A；有要修的 finding 時記 `fail`，作為下一輪 delta 的比對點。同一指紋有多筆紀錄時以最後一筆為準 |
| `review-mark --prepare` 的輸出 | 另外輸出 `records_directory`（開發紀錄目錄）與 `withdrawn_checks`，reviewer 與換 session 後的主 agent 不必另外找開發紀錄 |
| 撤回檢查指令 | 新增 `check-run --withdraw --reason "<理由>" -- <原指令>`：指令打錯或已不適用時，把它移出條件 A（以相同的 `--cwd` 與 argv 比對）。撤回不算通過，同一指令之後再跑會重新計入；理由列給 reviewer 看。否則一個打錯的指令會讓結束永遠擋下 |
| 跨平台記憶的實際讀取路徑 | 依各平台目前的檔案格式查證後，取代 2.4 的路徑：Claude 讀 `<CLAUDE_CONFIG_DIR 或 ~/.claude>/projects/<slug>/memory/*.md`（專案；有主題檔時 `MEMORY.md` 只是索引）與 `agent-memory/*/MEMORY.md`（通用），`CLAUDE.md` 與 `rules/` 是指示不是記憶；Codex 讀 `<CODEX_HOME 或 ~/.codex>` 的 `memories` 與 `memories_v2`，`memory_summary.md` 的各段算通用，`MEMORY.md` 依 `# Task Group:` 分塊，`applies_to: cwd=` 指向本 repo 的分塊算專案，其餘只取 `## User preferences` 算通用，抽取中間產物不讀；Gemini 讀 `~/.gemini/antigravity/knowledge` 與 `~/.gemini/GEMINI.md` 的 `## Gemini Added Memories`（每個項目一筆，通用） |
| POSIX 上的 hook 路徑 | hook templates 以反斜線連接 runtime 目錄與 bundle 名稱。POSIX 的 shell 在雙引號內保留反斜線，Node 會把它當成檔名的一部分而找不到 bundle；安裝器在 POSIX 改用 `/`，Windows 維持 `\` |
| 檢查指令的 `-h` | CLI 只在 `--` 之前解析 `--help`／`-h`；`--` 之後是 `check-run` 要執行的指令，其中的 `-h` 原樣傳下去，不再被攔截成顯示說明 |
| 檢查結果的指紋時點 | `check-run` 在執行前後各算一次程式碼指紋，相同才記錄；不同時不算數並要求重跑。formatter 這類改檔指令重跑一次就會穩定 |
| review 結果的範圍 | `review-mark --prepare` 記下當時的完整指紋（程式＋文件）；`--result` 在沒有 `--prepare` 或目前指紋與它不同時拒絕，要求重新 `--prepare`。`--skip-reason` 不受影響 |
| 哪些檔案算程式（補充） | 取代 5.10 的判斷規則：指令檔名另加 `GEMINI.md`、`AGENTS.override.md`、`CLAUDE.local.md`（不分大小寫）；`.claude/`、`.codex/`、`.gemini/`、`.agents/` 底下的 `.md` 一律算程式；`.txt` 中 `CMakeLists.txt`、`requirements*.txt`、`constraints*.txt` 算程式。`.vscode/` 使用者已決定維持不算程式 |
| 讀不到的檔案與 submodule | 讀不到的檔案以 `unreadable:<大小>:<mtimeMs>` 當 digest，不讓檢查失敗而放行；submodule 以它的 `HEAD` 與內部未提交變更（路徑加內容 digest）算 digest。只用 `git status` 的輸出看不出已 dirty 檔案的再次修改，所以納入內容 digest |
| HEAD 移動的通知範圍 | 只判斷目前 dirty、基準當下 dirty 或 review 紀錄中出現過的路徑，切換分支或 pull 帶進來的檔案不再列為 agent 未完成的變更 |
| 狀態檔鎖 | 擁有者 pid 已不存在立即回收，沒有 owner 紀錄超過 3 秒視為遺留；hook 最多等 5 秒，`stop-check` 等不到時擋下（連續 8 次上限同樣適用），CLI 最多等 30 秒後回報錯誤 |
| Antigravity 放行時的訊息 | 已查證的 Stop 輸出沒有放行時帶訊息的欄位，放行時不消耗通知，暫停理由與連續擋下的說明保留到下一次 `session-start` 或擋下時顯示 |
| 跨平台記憶的憑證過濾 | 跨平台記憶不過濾憑證，原樣讀取（使用者決定；寫入端由 learn skill 禁止寫入秘密）。注入時標題、內容與索引行路徑中的換行與控制字元換成空白 |
| 專案原有文件與格式檢查 | 文件格式檢查改為不退步：新建或剛加上 `doc_type` 的文件、基準時已通過的文件必須通過；基準時已不通過的專案原有文件只提示「沿用專案既有格式」。`Lookup` 與 `review-mark --prepare` 的 `doc_lookup` 新增 `related_unindexed`，列出 `docs/` 與 README 中提到本次路徑的無 `doc_type` 文件，不放進 `stop-check` 擋下訊息。reviewer 派出後在前景等待回報，不在等待期間結束回合（結束會觸發結束檢查並被擋下） |
| 文件卡片與自動索引 | 文件以 frontmatter 的 `description`（何時要讀）與 `covers` 當卡片，`doc_type` 改為選填，有寫才套用區塊格式；frontmatter 有 `covers` 或 `doc_type` 任一才算有卡片，只有 `description`（Docusaurus、Jekyll 等文件網站的 frontmatter）不算，視為未關聯文件，`stop-check` 不檢查。`Lookup` 與 `doc_lookup` 分三種狀態：`docs`（`covers` 命中，不論有無 `doc_type`，缺 `description` 以標題代替並標 `description_missing`）、`related_unindexed`（排除有卡片的文件）、`uncovered`。`stop-check` 只看這次改過的文件：卡片 `covers` 空白或格式錯誤擋下，缺 `description` 與索引區塊過期只附資訊行。新增 `project-doc --action Index`，把卡片產生的索引寫進 `architecture` 文件由標記包住的區塊，取代手動維護的文件索引。索引只在這次有卡片變動時才比對，避免每次結束都走訪 `docs/` |
| 狀態檔鎖的回收（補充） | 回收前以 `mkdir <鎖>.reclaim` 取得回收互斥，在互斥內重新判定是否遺留再移走，避免兩個等待者一方移走另一方剛取得的鎖；回收互斥超過 5 秒視為遺留。Linux 的 owner 紀錄另記程序啟動時間與 boot id，pid 存在但兩者之一不同時視為 pid 已被重用而回收；其他平台維持只看 pid |
| submodule 的 ignore 設定 | `git status` 一律帶 `--ignore-submodules=none`，`.gitmodules` 的 `ignore=dirty\|all` 與 `diff.ignoreSubmodules` 不影響偵測 |
| 哪些檔案算程式（第二次補充） | `.agent/` 底下的 `.md` 算程式（Antigravity 的 workspace rules／workflows，路徑未經官方查證，算成程式只會更嚴格）；直接位於 `requirements/` 目錄內的 `.txt` 算程式；skill 判斷不分大小寫，小寫 `skill.md` 所在目錄下的 `.md` 也算程式 |
| 移除 `check-run --timeout` | 三個平台（Claude Code、Codex、Antigravity）執行指令時都有自己的逾時，到時會以 process group 終止工具呼叫；`check-run` 不另建 process group，指令和子孫會跟著結束。`--timeout` 是重做平台已有的功能，而跨平台列舉子孫程序（`/proc`、`ps`、可信度判定、PID 重用）的邊界情況修不完，因此移除。卡住的測試由平台逾時終止，`check-run` 不留下紀錄，`stop-check` 照常擋下要求重跑；在沒有逾時的終端機手動執行時要自行 Ctrl+C |
| 每次執行都改寫的產出檔 | 「檢查結果的指紋時點」的例外：每次執行都會改寫的未忽略產出檔（coverage、junit 報告、log）重跑也不會穩定。`check-run` 不記錄時列出前後 digest 不同的路徑（經過與 hook 輸出相同的跳脫），提示加進 `.gitignore` 或告知使用者 |
| 狀態檔鎖的存活判斷（第三次補充） | Linux 上 owner pid 的 `/proc/<pid>/stat` 狀態為 `Z`／`X`（zombie）視為已結束；owner 紀錄加入 `/proc/self/ns/pid`，紀錄的 namespace 與目前不同（或目前讀不到）時 pid 無法對照，改依存在時間判定（超過 5 分鐘才回收）；回收互斥改為內含建立者 token，判定遺留後刪除前再核對 token；回收互斥的遺留門檻從 5 秒降到 2 秒，小於 hook 的等待上限 |
| 輸出跳脫（補充） | 暫停理由（含 Antigravity 保留到下一次顯示的通知）與補救指令中加引號的參數，也跳脫換行、U+2028、U+2029 與 C1 控制字元 |
| `review-mark --result` 的拒絕訊息 | `--prepare` 之後基準重建（HEAD 移動、條件 A 放行、新 session 重建）時，訊息說明基準已重建、要重新 `--prepare`，與從未執行 `--prepare` 區分 |
| reviewer 唯讀強制（取代第五輪的「reviewer 角色」） | reviewer 唯讀由 agent 定義檔加 PreToolUse hook 強制：Claude 與 Codex 安裝 `code-reviewer`、`security-reviewer` 的 agent 定義檔，`review-guard` hook 依 payload 的 `agent_type` 判斷，Claude 只放行 `Read`、`Grep`、`Glob`；Codex 沒有 shell 以外的讀檔工具，改以指令白名單放行唯讀指令，白名單比對指令文字，不是安全邊界。Antigravity 未做：hook 無法辨識 subagent，讀取工具名稱也未查證，仍以派工指示要求唯讀。主 agent 不以這兩種 agent 類型派 reviewer 時 hook 不套用 |
| reviewer 強制前景執行 | Claude Code 的 Agent 工具未帶 `run_in_background: false` 時預設背景執行，reviewer 跑到背景，主代理等待期間結束回合被 `stop-check` 連續擋下。`review-guard` 對非 reviewer 呼叫端以 `Agent`／`Task` 派 reviewer 的呼叫輸出 `allow` 加 `updatedInput`（只把 `run_in_background` 設為 `false`）；本機實測 `run_in_background: true` 的呼叫會改成前景，且同一則回應派出的兩個前景 subagent 同時執行。Codex 沒有對應參數，不做 |
| 測試流程 | 開發中只直接跑改到的套件／模組；實作完成、review 前用 `check-run` 跑一次完整檢查；review 後修正只用 `check-run` 跑改到的部分，改到共用程式碼或跨模組介面時才再跑完整檢查；完整檢查在前景設長逾時，預期超時才放背景並只等一次。實測一次完整 `make check` 在開發中、結束前與 review 後各跑一次，測試時間 14.6 分鐘（無 workflow 對照 4.4 分鐘）。規則集中在 testing skill，條件 A 不變，stop-check 補救文字補一句提醒 |
| 測試流程（取代上一列） | 完整檢查改到程式不再修改後、review 之後才跑一次；開發中與 review 後修正只跑改到的部分。最後的檢查失敗時，修正後用同一個 `check-run` 指令重跑（`check-run` 要求失敗的指令以同一指令通過，不拆指令、不改機制），再對這次修正做一輪只審修正的 review；最後的檢查一律在背景執行並用單一等待指令等完成。實測：Go 專案的完整檢查約 5.7 分鐘（負載下 6–10 分鐘），在 review 前跑會被 10 分鐘的工具逾時中斷而重跑，前後共 4 次。曾評估記錄執行時間（`duration_ms`）據以判斷前景或背景，使用者決定只用於實測、不加進 workflow。不在改動範圍的測試失敗先在修改前的 commit 重跑（`review-mark --prepare` 輸出 `base_commit`），修改前也失敗就列為既有問題。`review-mark --prepare` 另輸出 `removed_mentions`，列出範圍內被刪除的檔案路徑與文件類檔案被刪除的行所提到的路徑、指令與行內程式碼仍出現在哪些文件，讓 reviewer 只看這份清單與 `doc_lookup` 檢查文件殘留；卡片的 `covers` 可列 `Makefile`、`.github/workflows/` 這類工具類檔案 |
| 淘汰開發紀錄（取代 5.11） | 移除開發紀錄與 `session-start` 列出紀錄、結束時要求多檔案變更先有紀錄的檢查，`review-mark --prepare` 不再輸出 `records_directory`。實測多次都在結束被擋下後才補寫，沒有實際讀者；規格留在對話，長期內容寫進專案 `docs/`。使用者既有的紀錄檔不讀取也不刪除 |
| 最後檢查改由系統決定（取代上面兩列的 `check-run`） | 最後的檢查改為 `agent-workflow final-check`：只在 review 全部通過後執行，範圍由專案的 `.agent-workflow.json`（`final` 或 Go 的單元／整合樣板、`integration_marker`、`always`、`env`）或改動的 `.go` 檔推算（遞移反向依賴；整合測試只跑有標記的套件與 `always`），沒有設定檔的非 Go 專案拒絕並附範例；CI 設定與沒有測試覆蓋的建置檔列在輸出與結束回報。移除 `check-run`（含 `--none`、`--withdraw`）與 `--prepare` 的 `checks`、`withdrawn_checks`；結束條件改為 `final-check` 在目前程式指紋下通過，失敗時修正後先做 delta review 再重跑。原因：agent 自己挑檢查指令時範圍時大時小，指令打錯還要撤回；範圍與時機交給系統可以機械判定，也讓開發中不必記錄任何指令 |
| 移除 review 涵蓋率機制（取代 5.7 的逐項涵蓋、切份與 `--report`） | 移除檢查項目 H／U／D、嚴格的回報文法、補看 brief、60 項切份、`--decline`、`--report`、`--part`、回報來源註記與 `review-capture` 的涵蓋擷取。保留系統產生的 brief、Claude 派 reviewer 時 hook 換入 brief、Codex 與 Antigravity 貼 brief；brief 改為需求與規格原文、改動檔案與修改前副本、「讀完 diff 並追上下游呼叫端」的指示、前 5 筆相關文件、該角色檢查表與等級定義，回報只要 findings（沒有就 `PASS`）；第二輪起附上一輪 `fail` 的 summary。理由（bench8，同一份 4 項修正任務）：框架版 69 回合、$1.72、628 秒，無框架 33 回合、$0.50、484 秒；多出來的回合大部分花在涵蓋率：前兩份 code 回報因為涵蓋段落多一行沒有編號的文字被工具退回，第三份由主 agent 刪掉一行再用 `--report` 交回。格式把關擋下的是寫法，不是漏看；reviewer 找到的 finding 才有價值，逐項涵蓋要用大量回合換來沒被證明的效益 |
| 資安 review 改由 code reviewer 判斷、結束前派一次（取代 5.7 與 5.10 的路徑關鍵字判定） | 移除 `SECURITY_BOUNDARY_*` 與依路徑判斷的 `securityReviewRequired`。code reviewer 檢查表加一項：這次改動是否涉及認證授權、金流、密鑰、外部輸入，回報最後一行固定「資安邊界：是／否＋依據」。Claude 由 `PostToolUse`（matcher `Agent\|Task`，只處理 `code-reviewer`）的 `security-boundary` hook 讀這一行並存進狀態（綁定當下 prepare 的指紋）；Codex 與 Antigravity 由主 agent 在 code 的 `--result pass` 帶 `--security-boundary yes\|no`（必填，除非 hook 已讀到；兩者衝突以 hook 為準；這條路徑要相信主 agent 照實填）。判斷為「是」時，code review 通過後結束前要有一次 security review，`--prepare --role security` 只能在 code review 通過後執行，brief 不附 code review 結果；security 有 finding 時修正後以 `--result pass --role security --summary "<修了什麼>"` 記錄完成，不再做第二階段 review，code 的通過延續到這個指紋。一輪判斷為「是」就沿用到這個基準結束（後續只看 delta 的一輪不會清掉它）。理由（使用者決定採用 code reviewer 判斷）：路徑關鍵字只看檔名、不看改了什麼，bench8 的任務同時改了通知寫入的 session 重驗、CI 檔與 `Makefile`，哪一項碰到資安邊界要讀過程式才分得出來；第二階段 review 把修正再審一次，成本接近第一階段，效益沒被證明（使用者決定修正後不再做第二階段 review）。犧牲：漏派取決於 code reviewer 的判斷；資安修正本身沒有 reviewer 看過，只靠 `final-check` |
| `final-check` 自動偵測，設定檔選用（取代 `final-check` 的 Go 推算） | 偵測順序，第一個命中就用：`.agent-workflow.json` 的 `final`、`Makefile` 的 `check` 目標（`make check`）、`package.json` 的 `test` 腳本（`npm test`，`npm init` 的預設占位腳本不算）、`go.mod`（`go test ./...`）；都沒有時由 agent 以 `final-check --command "<指令>" --reason "<理由>"` 提出，輸出與紀錄標明這是 agent 提出的指令。`final` 可寫 `{changed_files}`、`{changed_dirs}`，系統代入本次新增或修改的程式檔（刪除的不算）或其目錄，加引號；代入後為空時略過該指令並註明。移除 `go list` 推算、`unit`／`integration`／`integration_marker`／`always`、`untested_files`、`unverified_build_files`；CI 檔仍列 `ci_only_files`。「只跑受影響部分」交給語言工具（Go 測試快取、`vitest related` 等）。理由（使用者決定「拿掉 Go 推算」、「A 加上 C，B 當選項」、「採用自動偵測」）：bench8 的 `final-check` 推算出 11 個套件並跑單元與整合測試，推算要維護遞移依賴、build tag、testdata、巢狀 module 一長串例外，而「只跑受影響部分」本來就是語言工具擅長的事；`unverified_build_files` 把 `Makefile` 與 `scripts/check-generated.sh` 列為未驗證，主 agent 只能在結束回報寫「手動驗證過」，沒有任何機制可以讓它轉成已驗證。取捨：偵測到的指令可能較慢，只有 `go.mod` 的專案不會跑 build tag 的整合測試，需要時用設定檔覆蓋 |
| `final-check` 的指令改由 agent 給（取代上一列的自動偵測與設定檔） | `final-check --command "<指令>"` 為必填、可重複、依序執行，不再接受 `--reason`；移除 `.agent-workflow.json`（`final`、`env`）、`{changed_files}`／`{changed_dirs}` 與 `Makefile`／`package.json`／`go.mod` 的偵測，舊的設定檔直接忽略；`--prepare` 不再輸出 `final_check_note`。系統仍負責：review 通過後才能跑、親自執行並判定結果、綁定程式碼指紋、執行期間程式被改寫不記錄、列出 CI 設定檔。testing skill 寫明選指令的規則：用 CI 或專案文件寫的完整檢查，跑整套，含全部的整合測試與 lint，不縮小範圍（使用者決定：「已經 final-check 代表全部開發完了，不該全部都跑嗎」；取代原本「全部的整合測試交給 CI、本機不跑」），需要真實環境或部署的步驟不跑並在結束回報寫明。理由（使用者決定「乾脆就讓 agent 自己判斷，依賴語言自己的測試套件」）：偵測只認得三種建置工具，判斷專案完整的檢查需要讀 CI 設定與文件，屬於需要理解的判斷；設定檔要每個專案各放一份；`{changed_dirs}` 在 Go 專案會帶入沒有 `.go` 檔的目錄而失敗；Go 的測試快取讓整套指令只重跑受影響的套件，不需要框架縮小範圍。取捨：指令由 agent 決定，系統不檢查是否含整合測試，漏掉時靠結束回報列出的指令與 PR 的 CI 發現 |
| HEAD 移動後繼續追蹤工作樹中未通過的修改（取代「重建當下未通過的變更之後不再追蹤」） | 重建基準時，舊基準下的改動已全部通過就整個工作樹成為新起點（不變）；沒有通過時，目前 dirty 且內容與舊基準記錄不同的路徑不納入新基準，以 HEAD 為比對點繼續追蹤，內容相同的（使用者原有的修改）照舊納入；已被 commit 的未通過變更不再追蹤，通知改為只列這些。理由（使用者決定採用）：commit 之後、hook 察覺 HEAD 移動之前的修改（使用者在兩個回合之間 commit 後 agent 才改檔，或 agent 同一回合先 commit 再改檔）原本會被當成新起點，不經 review 就能結束；實際發生在這次 session，brief 列出的檔案是空的。取捨：使用者在 HEAD 移動後自己改的檔案也要 review；上一輪已通過的檔案與之後的新修改並存時會一起重審，避免它要逐檔追蹤 final-check，成本太高；已被 commit 的未 review 修改仍分不出是不是 pull 帶進來的，維持只通知 |
| commit 與 PR 前由 hook 注入 git-commit skill，git-commit 改為必裝 | 參考 localization-tw 的 `locale-context`：Claude 與 Codex 的 `UserPromptSubmit` 新增 `commit-context`，使用者訊息提到 commit／提交時注入 `SKILL.md`，提到 push、PR、MR、pull request、merge request、推送時另加 `pull-request.md`，提到 rebase、squash、reword、整理 commit、改寫歷史時另加 `rewrite-history.md`；內容讀自安裝後的 `~/.agents/skills/git-commit/`。manifest 的 git-commit 改為 `required: true`。理由（使用者決定「參考 main 分支的作法」「要預設安裝這個 skill」）：只靠 `AGENTS.md` 的指向時 agent 會憑印象寫 commit 訊息，這次 session 就漏讀並違反格式、內文與 PR 內文的規範；commit 與 PR 都要使用者在訊息中授權，訊息是可機械判定的觸發點。取捨：授權給在較早訊息、之後回合才執行時不會注入；Antigravity 沒有每則訊息的 hook，只靠 `AGENTS.md` 的指向 |
| Lookup 改為放行並附資訊（取代 5.8 與先前「擋下一次、重試放行」） | 第一次編輯某目錄的程式檔時不擋：Claude 由 `PostToolUse`（matcher `Edit\|Write\|MultiEdit\|NotebookEdit`）的 `lookup-context` 在工具結果後附 `additionalContext`，Codex 由 `PreToolUse` 的 `review-guard` 放行並帶 `additionalContext`；內容是前 5 筆相關文件（命中的文件在前，再補 `related_unindexed`）加一行收尾順序「review → final-check → 結束」。根目錄的檔案與沒有任何文件涵蓋的目錄不附訊息，但仍記錄已查過。理由：擋下再重試讓每個新目錄多一次失敗的工具呼叫與一輪回合；放行並附上同樣的資訊，模型一樣看得到（原型實測），少一次往返 |
| 刪減文件比對與格式檢查（取代 `doc_lookup` 的 `removed_mentions` 與結束時的文件格式不退步檢查） | 移除 `removed_mentions`、結束時對改過文件的格式不退步檢查（`documentIssues`）、索引過期與 legacy 提醒，以及專案原有格式的基準判斷；`related_unindexed` 只留前 5 筆；`project-doc --action Check`、`Index` 保留給手動使用。code reviewer 檢查表「文件」一列改成：被改的行為，用關鍵字搜尋 `docs/` 有沒有其他敘述需要同步。理由（使用者決定刪減）：這組比對與基準判斷要處理專案原有格式、重複的 singleton、基準讀不到、HEAD 移動等情況，維護成本高，而文件是否同步，reviewer 用關鍵字搜尋 `docs/` 就能核對 |
| 等級定義補兩條下限 | `review-checklists.md` 的 P1～P3 定義加上：確認過的具體例子沒有測試，或測試驗不到該行為 → 至少 P2；文件敘述與實作不符 → 至少 P2。理由：bench8 的 review 提出的兩條 P3 正是這兩類：「撤銷測試裡沒有已讀通知，已讀刪除的斷言驗不到刪除行為」（測試驗不到該行為）與「設計文件沒補寫四個通知寫入端點撤銷後的結果」（文件與實作不符），主 agent 因為是 P3 而沒有處理；前者讓規格裡的例子沒有保證，後者讓下一個讀文件的人被誤導，都不該只是風格建議 |
| `review-mark` 精簡 | 只剩 `--prepare [--role code\|security] [--spec <檔案或文字>]`、`--result pass\|fail --summary "<…>" [--role] [--security-boundary yes\|no]`、`--skip-reason`。`--spec` 不是存在的檔案路徑時當作文字；`--prepare` 的輸出只有 `round`、`scope`、`base_commit`、各角色 brief 與必要時的 `final_check_note`；參數錯誤時訊息附一行正確用法範例。理由：選項與輸出欄位隨涵蓋率機制移除而減少，剩下的三種用法很短；bench8 的 reviewer 回報被退回後要靠 `--report` 交回，這條路徑隨機制移除；參數錯誤時附上範例，不必再回頭讀文件 |
| 用詞清單每個 session 只注入一次（取代 5.13 每次提交訊息注入） | `locale-context` 只在每個 session 的第一則訊息注入；壓縮後的 `session-start`（`source: compact`，Claude 與 Codex 都會送）移除標記，下一則訊息再注入；Antigravity 在 session 開始時注入 |
| git-commit skill 每個 session 每份檔案只注入一次（補充上面的 commit-context 列） | 注入過的檔案留在對話紀錄裡，之後的訊息只補還沒注入的檔案；壓縮後重新注入；沒有 session id 或標記寫不進去時每次都注入 |
| 資安修正改走一般流程（取代「資安 review 改由 code reviewer 判斷」列中修正後直接記 security pass、code 通過延續的部分） | security 有 finding 時先記 `--result fail --role security`，修正後做一輪 code 的 delta review，通過後再做一輪 security 的 delta review（brief 帶上一輪 security fail 的 summary）。在 prepare 後改過的程式上記 security pass 一律拒絕；runtime 移除 `code_fingerprint` 延續路徑，資安修正因此有 reviewer 看過 |
| 開發中的整合測試與 UI 驗證（補充「測試流程」列） | 開發中跑改到套件的單元測試；整合測試只跑本次新寫或能精準對應改動行為的那幾個（TDD 紅綠燈），其餘留到 review 後的 `final-check`。UI 行為獨立驗證：專案有 e2e 時具體例子寫成 e2e；沒有時主 agent 實際用瀏覽器操作，沒驗到的列驗證缺口，不自行加入 e2e 框架 |
| 歷史文件不進入 Lookup | frontmatter 標記 `status: historical` 的文件（沒有卡片也算）不列進 `related_unindexed`，不會出現在 brief 與編輯時的提示；本文件、v8 開發計畫與 `docs/history.md` 都標記為歷史文件 |
| brief 的檢查表連結改為完整路徑 | brief 沒有所在目錄，`review-mark --prepare` 把檢查表中的相對連結換成安裝位置的完整路徑，reviewer 才開得到 |
| formatter 在送 review 前執行 | 會改寫檔案的 formatter 在開發階段、送 review 前執行；`final-check` 仍改寫檔案時，只動空白、換行、引號或 import 排序的改寫以 `--skip-reason` 記錄，改到邏輯時先做 delta review |
| 小修改跳過動手前的文件評估 | 小修改不做 project-docs 的手動 Lookup 與動手前評估，由 reviewer 的架構檢查涵蓋；文件記錄的事實改變時仍更新文件 |
| 入口與結束回報精簡 | 移除 `AGENTS.md`「開發任務開始前說明能否平行」；結束回報第 5 項「暫停原因」只在暫停時寫 |
| commit-context 關鍵字：PR／MR 只認大寫、中文寬鬆比對（補充 git-commit 注入的列） | PR、MR 只認大寫，「Mr.」與英文小寫 pr 不再注入；「提交」「推送」維持任何位置都觸發，另加「推上去」與「推／提交…到遠端」算推送。理由：曾改成只認固定片語，四輪 review 在漏判（「幫我提交並推送」）與誤判（「提交修改後的表單」）之間來回，起因是用正規表示式判斷中文意圖；使用者選擇寬鬆比對（「A」），因為每個 session 每份檔案只注入一次，誤判的代價有上限，漏判則讓 agent 沒讀規範就寫 commit 訊息 |
| 規格不列原始需求（取代 5.2 規格內容的「使用者的原始需求原文」） | 給使用者確認的規格不再列需求原文，原文只在準備 review 時放進 `--spec`。理由（使用者決定「我不需要看到這個」）：原文是使用者自己說的話，只有看不到對話的 reviewer 需要 |
| 支援的 Node 版本提高到 22 以上 | `engines.node` 改為 `>=22`，esbuild 目標改為 node22，CI 只測 Node 22（三個作業系統加 package-smoke）。理由（使用者決定）：Node 20 已結束支援，只留一個版本讓 PR 的 CI job 從 7 個降到 4 個，降低 macOS runner 排不到的機會。取捨：Node 20 使用者安裝時只會看到 engines 警告，不保證能跑 |

---

## 9. v8 實作計畫

### 9.1 與 workflow 無關或隨 v8 淘汰、要刪除的內容

| 檔案 | 理由 |
|---|---|
| `.claude/settings.local.json` | 個人本機權限設定，內容指向舊的 Python 版；刪除並加進 `.gitignore` |
| `install.cmd`、`agent_workflow.cmd` | 沒有任何引用；安裝方式是 `npm run setup` <!-- contract-lint:allow=retired-name --> |
| 根目錄的 `agent-workflow` | `package.json` 的 `bin` 已直接指向 `dist/`；刪除前確認測試與安裝器沒有用到 |
| `runtime/README.md` | 沒有任何引用，是舊版遷移時期的殘留 |
| `docs/release-verification.md` | 沒有任何引用的 npm 發布檢查清單 |
| `scripts/weekly-memory-review.mjs`、`docs/weekly-memory-review.md` | 隨每週記憶檢視刪除；同步移除 `package.json` 的 `files` 與 `"memory-review"` script |
| `templates/task.md` | 隨 runtime 管理的 task 刪除；同步移除 `managed-manifest.json` 的 `canonical: ["templates/"]` 與 `package.json` 的 `templates/` |
| `docs/modules/scratch-cleanup.md` | 隨 `scratch` 的 `session` 清理移除，併入 `workflow-runtime.md` 或刪除 |
| `.gitignore` 的 `bench/`、`tests/fixtures/`、`.tmp-a/`、`.tmp-c/`、`__pycache__/`、`*.pyc` | 對應的目錄都不存在 |

保留：localization-tw 的參考資料與抓取腳本、外部整合安裝（ponytail、hallmark、design-and-refine）。

### 9.2 階段

階段之間有先後關係，每個階段完成後先請使用者確認並提交，再進行下一個。新 hook 與新版入口／skills 須在同一個切換點啟用，避免過渡期新舊規則打架。

| 階段 | 內容 |
|---|---|
| 1. 新強制點模組 | 實作以工作樹為單位的狀態、JSON 快照（含已髒檔案的內容副本）、跨 session 沿用未通過的基準、HEAD 移動時重建基準、`session-start`（含印出開發紀錄目錄路徑與進行中列表）、`stop-check`（含自動文件格式檢查）、`check-run`（含 `--none --reason`）、`review-mark`、`pause`、`scratch` `run` 模式內部 supervisor，接進 `hook-entry.ts`／`cli.ts` 並完成自動化測試（**尚不替換本機全域安裝**） |
| 2. 新 Skills | **新增與改寫** skill：`workflow`（含 `risk-checklist.md`）、規格、架構、`testing`；簡化 `project-docs`、`project-bootstrap`、`learn`、`diagnosing-bugs`；更新 `writing-for-agents/behavior-validation.md` 的舊 skill 引用；將 8 個舊 skill 加入 `managed-manifest.json` 的 `retired_skills`；同步改寫檢查 skill 內容的測試，維持 `npm run ci` 通過。新版 `AGENTS.md` 先完成草稿，**本 repo 的 `AGENTS.md` 與舊 skill 留在原處**，避免在本 repo 工作的 agent 讀到指向已刪除 skill 的規則。多個 skill 可派 subagent 平行改寫 |
| 3. 拆除舊 runtime 並切換上線 | 替換本 repo 的 `AGENTS.md`，刪除舊 skill；刪除 lifecycle、policy、task 指令、`project-resolver`、`migrate-state`、對外 `scratch-run`、`~/.agent-workflow` 共用記憶子系統（`knowledge`／`learning`／`memory`）、`schemas/`、`ajv`／`ajv-formats` 依賴與 `build:scratch`（同時改寫 `scripts/run-tests.mjs`）；`project-doc` 剝除 `--task-path` 與 `Remember`；改寫跨平台記憶注入（含 Gemini／Antigravity 路徑、來源範圍判斷與兩層上限）；更新安裝器（含 Codex 未啟用強制點的提示）與 contract-lint；**一次性切換本機安裝並在 Claude Code 與 Antigravity 實測新流程** |
| 4. 文件與版本 | 改寫 README、`docs/architecture.md`、`usage.md`、`docs/modules/workflow-runtime.md` 等模組文件；`history.md` 新增 v8；版本改為 `8.0.0`；刪除 9.1 的檔案；`.gitignore` 移除 `docs/*` 規則，讓 `docs/decisions/`、`docs/flows/`、`docs/conventions/` 的新文件能被追蹤 |
