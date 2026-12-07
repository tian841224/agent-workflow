---
name: workflow
description: "需要判斷是否進入 managed workflow，或執行已編譯計畫要求的流程時使用；適用於影響行為、資料、契約、安全性、交付或驗證完整性的變更。"
---

# agent-workflow

欄位與選取規則以 `schemas/task.schema.json`、`schemas/workflow-policy.json` 與 runtime compiled plan 為準。

1. `managed_change: false` 直接處理。
2. **動手前先做診斷與方向釐清，Managed 開發任務再載入 [implementation-spec](../implementation-spec/SKILL.md) 進入平台原生 Plan mode。**
   - 實際行為與預期不符且原因尚未確認時，先依 [diagnosing-bugs](../diagnosing-bugs/SKILL.md) 建立重現證據並隔離原因，再寫規格。
   - 需求不足以定義完成條件，或有兩個以上可行方向而選擇會影響契約、資料或結構時，先依 [planning](../planning/SKILL.md) 與使用者釐清，直到目標與驗收標準明確；規格含不可逆操作、資料遷移或權限變更，或建立在尚未驗證的假設上時，交付確認前依同一份的 Pressure-testing 段落驗證（非開發類 managed 任務同樣適用）。
   - Plan 階段只做唯讀探索與平台允許的規格撰寫，不修改交付程式、測試、設定，也不執行部署或資料變更。
   - 平台無法由 agent 切換模式或沒有原生 Plan mode 時，明確告知限制，仍先交付規格並等待使用者確認，不宣稱已切換模式。
   - 單一檔案、局部行為、影響明確且不帶 [risk-flags.md](risk-flags.md) 任何 flag 的修改，可以不切換 Plan mode，直接在對話提出 Goal、Scope 與驗收案例請使用者確認；確認的要求與第 3 步相同。
3. **依 implementation-spec 產出規格，交由使用者確認後才開始開發。**
   - 查閱相關程式、文件與測試後，依該 skill 的確認階段寫出 task.md：做什麼、動哪裡、怎麼驗；實作設計留到核准後展開。
   - 探索時對要修改的路徑依 [project-docs](../project-docs/SKILL.md) 的「動手前評估」處理，結果寫進 Scope。
   - Plan mode 限制寫入時，先用平台允許的計畫檔或對話交付這份規格，確認後再將同一份內容保存為 task.md；有計畫檔時用檔案複製，不重新輸出內容。
   - 確認須對應這份規格；最初的開發請求、只確認需求方向或沒有回覆，都不算規格核准。首次建立時，取得明確確認後才退出 Plan mode、執行 `task-init`（帶 `--confirmed-by <確認來源> --as-user`）與實作；已建立 task 後若規格有影響行為、範圍、對外契約或驗收的變更，先更新 `task.md` 重新取得使用者確認，再執行 `approve-intent --confirmed-by <確認來源> --as-user`（只有任務目標根本改變時才 `supersede` 舊 task 另建新 task），不重跑 `task-init`。
   - 其餘 managed 任務維持目標、範圍與完成條件流程；帶有 [risk-flags.md](risk-flags.md) freeze-required flag 時，同樣須取得使用者確認並以 `--as-user` 記錄 `intent_approval`。
   - 樣板是 `~/.agents/templates/task.md`，必要的二級標題為 `## Goal`／`## Scope`／`## Completion criteria`。`code_change: true` 時，在 Completion criteria 下寫 `### Acceptance cases`，每條包含 Given／When／Then 與一行 Verify 指令（放在 code span 內）。UI 行為的驗證方式見 [evidence.md](evidence.md#validation-command)。
4. 用 `task-init --paths <這次會碰到的路徑>` 建立 task；task 目錄建在 `agent-workflow project-resolver --path <repo>` 回傳的 `task_root` 底下。回傳內容：
   - plan（含 `suggested`）、`procedures`、`readiness`、`next`
   - 開發前先讀回傳的 `procedures` 文件，以及 `context` 列出的相關專案文件、記憶與改過同一批路徑的已結案 task
   - `suggested` 的項目不進 gate；開始它涵蓋的工作前，先讀該項的 `skill`

   Managed 開發任務在建立 task 時一併記錄剛取得的規格確認，參數與適用條件依 [risk-flags.md](risk-flags.md#意圖確認)。

   `readiness.ready` 為 false 時先處理 blockers。`code_change: true` 時，動手修改前依 [evidence.md](evidence.md#shared-analysis) 把這次流程經過的檔案與方法標記在 task.md 的 `## Review anchors`。

   跨模組，或涉及契約、資料、狀態與失敗恢復的修改，接著依 [expansion.md](../implementation-spec/expansion.md) 把規格展開到可直接實作。若發現規格缺口，先補 task.md，必要時更新分類；實質規格變更依第 3 步重新取得確認並執行 `approve-intent --as-user`。

   有 `doc_gap` 時，依 [project-docs](../project-docs/SKILL.md) 為這次碰到的模組補一份文件。分類補充（含 `task_type: mechanical` 的適用條件）見 [capability-selection.md](capability-selection.md#task_type-mechanical)。
5. 實作由主 agent 進行；符合入口文件「Subagent」段落的工作才使用平台原生 subagent，明確分配責任範圍，由主 agent 整合並驗證結果；worker 數量與隔離方式由 agent 依任務及平台能力決定。複審依 [review.md](review.md)。plan 的 `checklist` 是實作與 review 都要涵蓋的分析項目；`proofs` 和驗收案例一樣，要用 `evidence-run` 實際執行。註解依入口文件的「程式碼註解」觸發規則；worker 的指派範圍符合條件時，訊息附上 [clean-comments](../clean-comments/SKILL.md) 路徑；plan 的 `suggested` 含 `tdd` 且指派範圍包含行為變更時，訊息附上 [tdd](../tdd/SKILL.md) 路徑。安裝、同步、部署、migration、provisioning 或外部整合時，另讀 [operational-verification](../operational-verification/SKILL.md)。
6. bug 修好或 review 確認問題時，依 [root-cause](../root-cause/SKILL.md) 追查起因；使用者做的決策、更正與可重用結論，依 [learn](../learn/SKILL.md) 分流。凡是會修改本 repo 測試、專案 `docs/` 或規範文件的補強，在進入 [Finalization](evidence.md#finalization) 前完成，一併納入驗證與複審。
7. 照每個指令輸出的 `next` 補上 gate 缺口，輸出附上 `skills` 時先讀所列的 skill；驗證、Reviewer 與結案順序依 [Finalization](evidence.md#finalization)，證據有效性依同檔的 freshness 說明。`close-task` 後只執行不改動交付檔案的共用記憶與 `review-cause` 記錄。

## 指令卡

task 狀態一律經由下列指令寫入。`<task>` 是 task 目錄，也可以給其中的 task.md。參數錯誤時，錯誤訊息會列出合法參數。

- 建立（自動依 `--slug` 在 `task_root` 建目錄，或自行指定 `--task-path <task>`）：`echo '<分類 JSON>' | agent-workflow task-init --slug <name> --task-md <計畫檔> --repo-root <repo> --paths <path1,path2>`。使用者已確認規格時加上 `--confirmed-by <確認來源> --as-user`。共用工作樹已有無關未提交異動時加 `--ignore-preexisting`（只追蹤本任務改動的檔案），要納入既有 diff 則加 `--adopt-current-diff`。
- intent 變動後重新確認：`agent-workflow approve-intent --task-path <task> --confirmed-by <確認來源> --as-user`
- 補分類、加 flag 或調高 confidence：`echo '{...}' | agent-workflow task-write --task-path <task>`。移除 flag 或降級只能用 `reclassify --confirmed-by-user <文字> --reason <文字>`。
- 驗收案例與 proof（開發除錯期直接跑原生測試；收尾定稿後再執行，可合併成單一指令一次滿足多筆）：`agent-workflow evidence-run --task-path <task> --requirement-id acceptance.AC1,acceptance.AC2,regression_validation.RV3 --timeout <秒數> --summary <結論> --cwd <repo> -- <command>`
  - 「改壞後測試變紅」這類 proof：用一支放在 repo 外的腳本，在同一個 command 內完成改壞 → 跑測試 → 以檔案複本還原，測試失敗時回傳 0。還原不要用 git，交付檔也要回到原樣。
- Reviewer：`agent-workflow pre-review --path <repo> --task-path <task>` 回傳這一輪的 review 範圍與 `workspace_sha256`；review 完成後執行 `agent-workflow review-record --task-path <task> --role reviewer --result <pass|fail> --summary <text> --expected-workspace-sha256 <sha>`。
- 結案：`agent-workflow close-task --task-path <task>`。它會自己執行 gate；失敗時的輸出已附 `next`。
- 生命週期：`agent-workflow supersede --task <task>`，pause／block／resume 的寫法相同。

## 分支入口

- expanded exploration 與 ordered slices：[elevated.md](elevated.md)
- 分類、reclassify 與 freeze-required intent：[capability-selection.md](capability-selection.md)、[risk-flags.md](risk-flags.md)
- 記憶的讀取與寫入：[memory.md](memory.md)
