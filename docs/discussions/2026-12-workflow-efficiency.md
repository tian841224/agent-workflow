---
status: historical
---

# 開發流程精簡規格

**狀態：三方已於 2026-12-30 確認規格並實作。** G1 的 `src/review-guard.ts` 由使用者另外確認後納入。現行行為以 [workflow runtime](../modules/workflow-runtime.md)、[platform hooks](../modules/platform-hooks.md)、[native memory](../modules/native-memory.md)、[project doc runtime](../modules/project-doc-runtime.md) 與各 skill 為準。

內容來自三個獨立評估者（Codex、Claude Code、Antigravity）對流程、skill 與 hook 的評估。三方互相審核四輪達成共識，再審核這份規格三輪。只收錄三方都同意的項目。沒有一致的項目不做，見[不採用的項目](#不採用的項目)。

## Goal

減少開發流程中重複、用不到或會互相矛盾的步驟，同時維持現有的強制檢查。完成後：

- Claude Code 的 hook 不再經過 shell 啟動，每次少開一個 shell，也不會因為找到錯誤的 shell 而失敗。
- 修正後該由誰審查，只有一套判斷來源。純文件的 repo 不再要求獨立 reviewer。
- 改單一模組時，不必連帶讀進無關的長篇文件。
- 修正兩個會讓流程出錯的缺口：重建基準後帶回舊的審查資料，以及更新 UI 驗證紀錄後 reviewer 仍看到舊內容。

## Scope

一次修改涵蓋全部項目，依「程式 → skill → 文件」的順序進行，最後做一次獨立審查。G1 改變 reviewer 唯讀限制所依賴的 hook 的啟動方式，所以列為碰到資安邊界，第一輪同時做 security review。

### 1. 程式

| 編號 | 檔案 | 修改 |
|---|---|---|
| G1 | `adapters/claude/settings.hooks.json` | 7 個 handler 改成 `"command": "{{NODE_EXE}}"`，其餘逐項放進 `args`：腳本路徑、子指令、`--platform`、`Claude`、`--state-root`、`{{STATE_ROOT}}`。事件、matcher、timeout 不變，不設 `onFailure` |
| G1 | `src/installer.ts` 的 `ownHookIdentity` | `args` 是字串陣列時，以 `[command, ...args]` 辨識自有 hook。沒有 `args` 時照舊解析字串。`args` 存在但不是字串陣列時，不視為自有 hook |
| G1 | `src/review-guard.ts` 的 `commitDirectories` | 直接啟動的 hook 沒有 shell 補上的 `HOME` 與 `PWD`。展開指令中的 `HOME` 時，環境沒有設定就用使用者的家目錄。展開 `PWD` 時一律用指令執行到該處的目錄，不看 hook 的環境變數。PowerShell 的變數名稱不分大小寫 |
| G4 | `src/worktree-commands.ts` 的 `--prepare` | 上一次準備的內容若標記 `baseline_rebuilt`，就不沿用其中的角色資料 |
| G10 | `src/worktree-commands.ts` 的 `SPEC_HELP`、`src/worktree-state.ts` 的 `prepareHint` | 提示寫明更新 UI 驗證紀錄也要帶 `--spec` |
| G11 | `src/doc-index.ts` 的 `unindexedCandidates` | 走訪到 `<repo 根目錄>/.claude/worktrees/<名稱>`，而且其中的 `.git` 是一般檔案時略過。用 `lstat` 判斷，不跟隨連結，不啟動 Git |

設計檢查結論：直接做。都放進既有函式，不新增模組、依賴、CLI 選項或狀態欄位。

測試範圍：G1 的 adapter、installer 與 commit 前檢查測試、G4 的跨基準審查回歸測試、G10 的規格與提示文字測試、G11 的文件搜尋測試。Claude 的執行測試直接傳入 `command` 與 `args`，其他平台維持原有執行方式。既有斷言因參數移到 `args` 或提示文字改變而失敗時，改成新的預期值，不減少檢查項目。

### 2. skill 文字

以下路徑省略 `.agents/skills/`。

| 編號 | 位置 | 修改後的內容 |
|---|---|---|
| G2 | `workflow/review.md`「修正後的審查」 | 以輸出的 `next` 為準，依實際改動取第一個符合的。`next` 的 `--prepare` 沒寫輸出方式時，依「每一輪」第 2 步加上。「規格有改變時全部重審」保留。「所有必要審查都通過後只改純文件，沿用通過紀錄」單獨成句。只有在沒有 `next` 時，才依清單判斷，清單留兩項：「只改文件、測試、註解、文案或 log 文字」與「其他」。刪除和「多次未通過」重複的一項 |
| G2 | `workflow/review.md`「資安 review」 | 句尾加：以 `--carry-code` 準備，而 hook 沒有讀到判斷（或使用 Codex、Antigravity）時，照 reviewer 回報的最後一行加 `--code-review yes\|no` |
| G3 | `workflow/review.md`「多次未通過」表格的「1、2」列 | 首次修正依 diagnosing-bugs 的「做法」查同一起因的路徑後修正。同一任務已有修正紀錄時，先依「多次修正收斂」判斷與前次的關係 |
| G5 | `workflow/review.md` 的 Low 處理方式 | 這一輪有要修正的 Critical～Medium，而且一併修不會增加必要的審查角色時才一併修正（例如只剩純文件或測試要改時，不修會動到產品程式的 Low）。其餘不處理，也不影響通過 |
| G10 | `workflow/review.md`「每一輪」第 1 步 | 相同基準下，第一次、規格改變或更新 UI 驗證紀錄時帶 `--spec`。只更新 UI 驗證紀錄不算規格改變，也不因此另外重新準備 |
| G7 | `project-docs/SKILL.md` 第 2 節，表格之後 | 公開行為、選項、預設值、錯誤結果或流程改變時，用新舊名稱、選項名或行為關鍵字搜尋 `docs/` 與 README，同步 Lookup 沒列出、仍有效的其他敘述。同範圍已有有效的搜尋結果就沿用 |
| G8 | `task-execution/SKILL.md` 開頭段落 | 轉入 Review 前每個改過程式的 repo 都需要獨立 review，接手時就安排，首次審查不能以一般小修改自查替代 |
| G8 | `task-execution/SKILL.md`「執行一件工作」 | 每個改過程式的 repo 各自完成獨立 review 與最後檢查，整批只改純文件的 repo 依 `AGENTS.md` 只跑文件檢查 |
| G8 | `project-management/SKILL.md` 的 Review 狀態 | 驗收，以及各 repo 適用的獨立 review 與最後檢查通過，且已取得對應 PR／MR |
| G9 | `project-bootstrap/SKILL.md` 開頭 | 只補開發規範或測試時，直接走下方流程，不建立產品資源。單純修正失準文件依 project-docs 處理，不走下方流程 |
| G9 | `project-bootstrap/SKILL.md` 第 4 節最後一項 | 這些都是程式修改，依 workflow 處理，是否先請使用者確認依 `AGENTS.md`。加入專案原本沒有的測試框架或相依套件前，先取得使用者同意 |
| G12 | `task-execution/SKILL.md`「選取與接手」第 4 步 | 只把「逐件查核認領條件，列出跳過原因。唯讀查詢到此回報。」換成「依序查核認領條件，列出跳過原因。唯讀查詢列出候選與阻礙後回報，開發時找到第一件符合的就停止往下查。」候選合併、排序、退回修正與第 5 步的完整重查都保留 |

「純文件」與「程式」沿用 `AGENTS.md` 與 workflow 的現有定義。agent 指令文件、程式會讀取的文件、測試、執行與建置設定按程式修改處理，版控、編輯器設定與靜態圖片維持現有分類。

### 3. 專案文件

| 編號 | 檔案 | 修改 |
|---|---|---|
| G6 | `docs/modules/native-memory.md`（新增） | 移入 `workflow-runtime.md` 的記憶說明，涵蓋 `src/memory.ts`、`src/native-memory.ts`、`tests-node/memory.test.mjs` |
| G6 | `docs/modules/project-doc-runtime.md`（新增） | 移入專案文件的 Lookup、Check、Stale、Index 說明，涵蓋 `src/project-doc.ts`、`src/doc-index.ts`、`tests-node/project-doc.test.mjs` |
| G6 | `docs/modules/workflow-runtime.md`、`platform-hooks.md`、`docs/architecture.md` | 逐段去除重複。平台事件、matcher 與 payload 歸 `platform-hooks.md`，狀態與放行條件歸 `workflow-runtime.md`，其他位置只留摘要與連結。`contract-lint` 留在 `workflow-runtime.md`。更新連結並重跑 `project-doc --action Index` |
| G1 | `README.md`、`docs/installation.md` 的需求清單 | 加上 Claude Code 2.1.139 以上 |
| G1 | `docs/installation.md`、`docs/modules/platform-hooks.md` | 見[要寫進文件的限制](#要寫進文件的限制) |
| G12 | `docs/flows/project-lifecycle.md` 的接手說明 | 改成：優先恢復自己可繼續的 In Progress 任務。沒有時，合併本人負責且明確退回待修的未合併 Review 與未指派的 Ready 任務，依排序查核，找到第一件符合條件的就停止往下查。退回修正由原負責人恢復，不重新指派。主需求即使誤標 Ready 也跳過 |
| G1 | `platform-hooks.md` 與 `parity.test.mjs` 的註解 | 保留 matcher `*` 的理由改成現行依據：任何非 reviewer 的工具呼叫都會先結算上一個 shell 指令的修改，縮小 matcher 會把修改記到錯的對話 |
| G11 | `docs/architecture.md`、`project-doc-runtime.md` | 查找相關文件時，略過的範圍加上 `.claude/worktrees/` |

`docs/discussions/` 內指向舊位置的連結是歷史紀錄，不改。

## 具體例子

### G1：hook 直接啟動

| 條件 | 結果 |
|---|---|
| 全新安裝 | `settings.json` 的 7 個 hook 都是 Node 絕對路徑加 `args`，實際執行得到和原本相同的輸出 |
| Node、runtime 或 state root 的路徑含空白 | 每個路徑各是一個完整參數，hook 正常執行 |
| POSIX | 腳本路徑用 `/`，不殘留 `\` |
| 已安裝舊的字串格式，執行 `repair` | 換成新格式，每個受管 hook 只有一份，使用者的 hook 內容與彼此的相對順序不變 |
| 新格式重複執行 `repair` | 檔案內容不變 |
| 手動刪掉或改掉 `args` 的任一參數後 `verify` | 回報該事件的 hook 不符 |
| `uninstall` | 新舊兩種格式都移除，使用者的 hook 保留 |
| 使用者自己的 hook 也用 Node 啟動，有 `args` 但腳本不是本工具的 | 不移除、不修改 |
| 使用者的 hook 的 `args` 不是陣列，或含非字串的值 | 不移除，安裝不中斷 |
| Codex 與 Antigravity | 產生的內容完全不變，Codex 不需要重新核准 |
| hook 的環境沒有 `HOME`，未審查時執行 `cd "$HOME/專案" && git commit -m x` | 辨識到家目錄下的該工作樹，擋下 |
| hook 的環境有 `HOME` | 沿用該值 |
| hook 的環境沒有 `PWD`，或 `PWD` 是別的目錄，未審查時執行 `git -C "$PWD" commit -m x` | 以對話所在的工作樹判斷，擋下 |
| `cd <另一個目錄> && git -C "$PWD" commit -m x` | 以切換後的目錄判斷 |
| 同一個指令先設定 `HOME` 或 `PWD` 再使用 | 沿用指令內設定的值 |
| Node 執行檔不存在、hook 失敗或逾時 | Claude Code 顯示 hook 失敗，工具照常執行 |

### G4：重建基準後的審查資料

| 條件 | 結果 |
|---|---|
| 準備 code 與 security 而且 security 已派工，HEAD 因無關的 commit 移動，待審內容與指紋不變，以完整 `--spec` 只重新準備 code | security 沒有 brief：派工被擋下，記錄 security 結果因沒有 brief 被拒絕 |
| 接著記錄 code 通過，而且資安邊界為「是」 | `stop-check` 擋下並指出缺少 security 審查，不當成審查進行中放行 |
| 再重新準備 security | 正常派工與記錄 |
| 同一基準、同一規格、同一份內容，先準備 code 再準備 security | 兩份 brief 都保留 |
| 同一份準備重複執行，而 hook 已讀到判斷 | 判斷保留 |
| HEAD 移動後沒有重新準備就記錄結果 | 維持原本「基準已重建」的拒絕訊息 |
| 升級前的狀態檔已留有 `baseline_rebuilt` 與舊角色資料 | 下一次準備時不沿用 |

### G10：更新 UI 驗證紀錄

| 條件 | 結果 |
|---|---|
| 該角色在目前規格下已有可供差異審查的紀錄，修正後需要重新準備，規格正文沒變，重傳更新過 UI 驗證紀錄的完整 `--spec` | brief 含新的紀錄，範圍維持差異，不標示規格改變，未通過的版本數不重算。和一般重新準備一樣，記錄這一輪結果才算通過 |
| 該角色只有舊規格的審查紀錄 | 維持全部重審 |
| 必要審查都已通過，只更新 UI 驗證紀錄，程式與文件都沒改 | 不重新準備，沿用通過紀錄 |
| 規格正文改變 | 全部重審 |
| 已有儲存的規格，訊息由 `prepareHint` 或 `SPEC_HELP` 產生 | 同時提到規格改變與更新 UI 驗證紀錄。其他補救指令的文字不變 |

### G11：文件搜尋

| 條件 | 結果 |
|---|---|
| `.claude/worktrees/feature/` 內的 `.git` 是一般檔案，README 提到要改的路徑 | 不列出 |
| `.claude/worktrees/notes/` 沒有 `.git` | 照常搜尋 |
| 其他位置的 `worktrees/` 目錄，或 `.claude/` 底下其他 README | 照常搜尋 |
| `.git` 是目錄或連結，或 `lstat` 失敗而無法確認類型 | 照常搜尋，不報錯。不讀取 `.git` 的內容 |
| 對話就在 `.claude/worktrees/feature/` 內，以它為 repo 根目錄查詢 | 自己的 README 照常列出 |

### skill 規則

| 條件 | 結果 |
|---|---|
| review 未通過，修好後 `next` 列出三種方式 | 依實際改動取第一個符合的，不另外對照清單 |
| 所有必要審查都通過後只改純文件 | 沿用通過紀錄 |
| 第一輪未通過，任務先前沒有修正過 | 依 diagnosing-bugs 找起因後修正，不讀 `convergence.md` |
| 送審前已為同一問題修過一次，第一輪又未通過 | 修正前先讀 `convergence.md` |
| 規格沒變，必要審查都已回報，只剩測試要補，另有一條要改產品程式的 Low | 補測試並驗證後自審，不修 Low，在 `--skip-reason` 寫明 |
| `next` 列出可沿用 code review，實際只需修漏洞本身，另有一條會動到共用函式的 Low | 不修 Low，依 `--carry-code` 派 security reviewer |
| 有一條 Medium 要改產品程式，另有一條在範圍內、不會增加必要審查角色的 Low | 一併修正 |
| 產品任務中，A repo 改程式、B repo 只改 README | A 做獨立審查與最後檢查，B 只跑文件檢查，兩者都完成才能轉入 Review |
| B repo 改的是 `SKILL.md` 或產品執行設定檔 | 算程式，照樣需要獨立審查 |
| 「幫我修正 `docs/architecture.md` 過時的描述」 | 依 project-docs 直接改，不盤點也不執行測試基礎建設 |
| 用既有工具串成一條測試指令 | 列出規格與例子後直接做 |
| 需要加入專案沒有的測試框架 | 先詢問使用者 |
| 連續開發，佇列有 5 件，第 1 件不符、第 2 件符合 | 列出第 1 件的跳過原因，接手第 2 件，不查第 3 到 5 件 |
| 第 2 件在認領前重查時已被他人認領 | 停止認領並對帳（現行規則） |
| 「下一個任務是什麼」 | 列出候選與阻礙，不認領 |

### G6：文件拆分

| 條件 | 結果 |
|---|---|
| Lookup `src/memory.ts` | 列出 `native-memory.md`，不列 `workflow-runtime.md` |
| Lookup `src/doc-index.ts` | 列出 `project-doc-runtime.md`，不列 `workflow-runtime.md` |
| Lookup `src/worktree-state.ts` 或 `src/contract-lint.ts` | 列出 `workflow-runtime.md` |
| 去除重複之後 | 只寫在一處的限制、理由與 `Unverified` 項目都還在 |

### 三類必答情況

- **操作途中狀態改變**：HEAD 在準備審查後移動見 G4。安裝沿用現行的寫入與恢復流程，每次寫入設定檔都是原子替換。中斷時已寫入的設定可能保留，重跑 `repair` 不會重複註冊。
- **讀取失敗或還沒讀完**：G11 無法判斷 `.git` 時照常搜尋，寧可多列也不漏列。
- **送出後沒收到結果**：不適用，沒有新增對外送出的操作。

### 濫用案例

安裝器會改寫使用者的 `settings.json`。某個 hook 的 `args` 裡含有本工具的腳本路徑，但 `command` 不是 Node，或腳本路徑不在第一個參數時，不視為自有 hook，不移除。

## 契約變更

- Claude Code 的 hook 需要 **2.1.139 以上**。Codex 與 Antigravity 沒有變更。
- 沒有 Git Bash 的 Windows 上，Claude 的 `PreToolUse` hook 啟動失敗時，由擋下工具變成放行。
- 不新增相依套件、CLI 指令、選項、狀態欄位或 hook。

### 要寫進文件的限制

- 低於 2.1.139 的 Claude Code 不支援 `args`，hook 不會正常執行。版本需求寫在 `docs/installation.md` 的需求清單。
- hook 只有 Claude Code 行程本身的環境變數。`git` 不在系統 PATH（例如只在 Git Bash 可用）時，檢查會略過而沒有提示，所以需求清單要寫明 `git` 在系統 PATH。
- 舊版安裝器不認得新格式。改裝回舊版前，先用新版執行 `uninstall`，否則會重複註冊。
- `PreToolUse` hook 無法啟動、失敗或逾時時，Claude Code 顯示失敗提示，工具照常執行。這時沒有派 reviewer 時換入 brief，也沒有 commit 前檢查。安裝器寫入的 reviewer 定義檔另以工具清單限制唯讀，使用者保留自己的同名定義檔時，工具範圍依該檔。

## 非目標

- 不改強制檢查的條件：基準、指紋、code 與 security 審查、`final-check`、3 版與 5 版停修門檻。
- 不改 `PreToolUse` 的 matcher `*`，不減少 hook 種類。
- 不更新使用者本機已安裝的版本，不 commit，不調整套件版本號。
- 不修改 `docs/discussions/` 的其他文件。

## 必須維持的行為

- 規格改變後全部重審，舊規格的通過紀錄不能沿用。
- 沒有記錄結果的必要審查，自審或純文件修改都不能抵免。
- 同一則回應可以同時派 code 與 security 兩個 reviewer。
- `stop-check` 出錯時放行並顯示原因，正常缺項時擋下。
- `security-boundary` 與 `lookup-context` 仍讀得到 reviewer 報告與編輯路徑。
- `.worktrees/` 下的其他工作樹照樣略過。

## 驗證缺口

- Claude Code 實機：以隔離的設定目錄安裝，從 Git Bash 與 PowerShell 各啟動一次，確認 SessionStart、PreToolUse、Stop 正常執行。需要使用者登入的部分交由使用者確認。
- Claude 直接啟動的測試在所有平台執行，包含路徑含空白的情況。只有 POSIX 的路徑分隔與 Antigravity 的 shell 測試在 Windows 略過，由 CI 的 Linux 與 macOS 執行。
- 低於 2.1.139 的 Claude Code、沒有安裝 Git Bash 的 Windows、hook 無法啟動或逾時時 Claude Code 的處理，以及改裝回舊版後的重複註冊，依官方文件與程式推論，不實測。
- skill 規則由 agent 判斷，沒有自動化測試，以審查與文件檢查確認。

## 不採用的項目

| 項目 | 不採用的理由 |
|---|---|
| `PreToolUse` 設定 `onFailure: "block"` | matcher 是 `*`，Node 路徑失效時會擋下所有工具，agent 連修復指令都不能執行，也和「hook 出錯就放行」的立場相反 |
| `PreToolUse` 排除 `Read`、`Grep`、`Glob` | 任何非 reviewer 的工具呼叫都要先結算上一個 shell 指令的修改，略過會把別人的修改記到錯的對話 |
| Claude 預設使用 `--brief-output hook` | skill 已指定，紀錄中幾乎沒有退回全文。環境變數也不能證明派工 hook 真的有作用 |
| 差異審查先篩選檔案，再讀基準副本 | 只在 `--prepare` 執行，本來就是批次讀取，沒有耗時量測，又牽涉多種正確性分支 |
| 用檔案系統判斷工作樹，少啟動 `git` | 本機 140 筆審查紀錄有 78 筆在獨立工作樹執行，只對單一工作樹有效的捷徑效益不大，判斷錯誤還會讓強制檢查失效 |
| 同一次 Lookup 共用文件分類結果 | 實測只省約 3.65 毫秒 |
| 自審不必讀檢查表 | 很少在首次審查就自審，幾乎省不到。只補測試時仍要檢查斷言有沒有弱化 |
| 文件索引不列 `covers` | 每次約省 420～670 token，但會改變所有專案的索引格式，要改多處測試與文件 |
| 沒有畫面變動的前端任務不強制設計驗收 | 現行契約一律要求 frontend 任務提供設計與驗收資料。直接移除條件會讓漏填全部 UI 欄位的畫面任務也通過，而且沒有實際受阻的案例 |
| 日常讀取契約時不重讀完整 JSON Schema | 幾乎沒有使用紀錄，也不是規則矛盾 |
| `knowledge-management` 對小修改免事前查閱 | 可能漏查共用規格 |
| 同一次知識查核中，引用只展開一次 | 正文已有去重規則，沒有重複讀取的實際紀錄 |
| 另寫一段區分需求討論、唯讀查詢與平台寫入 | 現有規則合讀已足夠界定，沒有誤寫入的實例 |
| `model-upgrade` 同一個實體檔案只分析一次 | 很少執行，也沒有重複分析的實際紀錄 |
| 限定 `project-bootstrap` 何時實際執行測試指令 | 三方沒有一致。兩方認為初始化時仍要確認既有指令能跑，沿用同版結果已寫在 testing，一方認為應該限定 |

## Framework 變更理由

- **trigger**：gate-cost（G2、G3、G5、G6、G7、G8、G9、G11、G12）、platform-contract（G1）、regression（G4、G10）。
- **evidence**：三方四輪評估中逐項核對的檔案位置與實測。hook 每次啟動多花一個 shell 的時間，並在部分啟動環境出現 `ParserError`。文件搜尋曾在一個專案列出 28 份其他工作樹的 README。準備 code 後仍帶回重建基準前的 security 資料。
- **minimal_change**：每項都改在既有函式或既有段落，沒有新增機制。
- **non_goals**：見[非目標](#非目標)與[不採用的項目](#不採用的項目)。
