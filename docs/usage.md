# 使用指南

[回到首頁](../README.md)

安裝後照常用自然語言提出需求。agent 依 [AGENTS.md](../AGENTS.md) 與 [workflow](../.agents/skills/workflow/SKILL.md) 進行；下面說明一次開發怎麼走，以及使用者會在哪些地方被詢問。

## 一次開發如何完成

```text
需求
 |
 +-- 純文件 ------ 整批只有純文件：直接修改並跑專案規定的文件檢查，不走以下步驟
 |
 +-- 規格確認 ---- 小修改且意圖明確：直接做；有歧義時一句話確認
 |                 非小修改：依 spec 列出規格與例子後直接實作，附有入口對照表時先審規格
 |                 涉及契約、資料、資安、權限、金流、不可逆操作或有歧義：先確認，已確認的沿用
 |
 +-- 實作與測試 -- 新行為先寫會失敗的測試；外部服務用一次性環境
 |
 +-- 文件同步 ---- 更新涵蓋改動路徑的 docs/
 |
 +-- review ------ review-mark --prepare --spec <需求與規格> -> 系統產生 brief -> 獨立 reviewer 回報 findings
 |                 小修改或不改變行為的修改：主對話自審，用 --skip-reason 留下紀錄
 |                 有要修的 finding：--result fail --summary "<待修問題>" --security-boundary yes|no，修正（只跑改到的部分）-> 依修正內容決定誰審，只審 delta
 |                 沒有：review-mark --result pass --summary "<結論>" --security-boundary yes|no（兩種結果在 Claude hook 已讀到判斷時皆可省略）
 |                 規格已標明資安邊界：第一輪同時做 security review；否則由 code reviewer 判斷，涉及時結束前再做一次
 |
 +-- 最後的檢查 -- review 全部通過後 agent-workflow final-check，只跑一次
 |                 agent 依整批修改選輕量或完整檢查，用 --command 給指令，系統執行並記錄
 |                 失敗：修正後先審這次修正（delta review），再重跑 final-check
 |
 +-- 結束回報 ---- 改了什麼、檢查與結果、review 結果、驗證缺口；暫停時加上暫停原因
 |
 +-- commit ------ 使用者授權後執行；Claude 與 Codex 先核對審查、檢查與暫停狀態
 |
 +-- 結束 -------- stop-check：核對審查、檢查與暫停狀態
```

「小修改」的定義與例子在 [AGENTS.md](../AGENTS.md)。小修改省去正式規格、設計檢查與動手前的文件評估，並可由主對話依檢查表自審，用 `review-mark --skip-reason` 留下紀錄；測試、註解、文案這類不改產品行為的修改，以及和它們一起改的文件亦同。整批只有純文件時不需要紀錄。結束時會顯示「自審，未經獨立 reviewer」與理由。其他修改，以及含 SQL、migration、設定檔、CI 或觸及資安邊界的修改，仍須獨立 review。

## 最後的檢查怎麼決定

要跑哪些指令由 agent 判斷。整批只改註解、文案、log 文字、格式或 agent 指令文件時跑輕量檢查，其他修改或無法確定時跑專案完整的檢查，包含整合測試。一起改的純文件不影響範圍，另加專案規定的文件檢查。agent 讀專案的 CI 設定、README、`Makefile` 或 `package.json` 找出指令，用 `final-check --command "<指令>"` 執行，多個指令就重複 `--command`。系統負責實際執行、判定結果並連同程式碼指紋記錄，所以「檢查通過」是系統產生的證據，不是 agent 的自我回報；結束回報會列出跑了哪些指令。專案不需要任何框架專屬的設定檔。範圍的判斷方式見 [testing](../.agents/skills/testing/SKILL.md#選擇範圍)。CI 設定會列在結束回報裡，說明沒有在 CI 實跑。

## 結束 hook 會檢查什麼

agent 要結束工作時，結束 hook 比對工作樹與基準快照。只改了文件或沒有改東西時直接放行；改過程式（含 `AGENTS.md`、`SKILL.md` 這類 agent 指令文件）時，要符合下列其一：

- **開發完畢**：有 `pass` 的 review 紀錄（或主對話自審的紀錄），review 通過後以目前的程式執行的 `agent-workflow final-check` 通過（`final-check` 以使用者的權限執行 agent 給的指令，clone 他人的 repo 時要先看過要跑的目標或腳本）；涉及資安邊界時，另有 security review 的 `pass`。
- **暫停**：agent 執行過 `agent-workflow pause --reason "<理由>"`。程式沒有再改就持續有效，理由只顯示一次；程式再修改，或重新執行 review、最後檢查後失效。

review 已經 `review-mark --prepare`、還沒記錄結果，或 Claude 的背景 subagent、背景 `final-check` 還在執行時，hook 先放行，讓 agent 結束回合等通知；這不算完成。

同一個起因讓 3 個版本的 review 未通過，或全部累計 5 個版本未通過時，agent 停止修補，單獨向你說明前因後果、根本原因、從頭設計會怎麼做、各選項的代價與會改到的範圍，以及建議。你決定後，agent 把決定寫進規格再送審。換掉出問題的設計，或把問題移出這個 PR（包含縮小範圍後不再包含它）時，次數重新計算；沿用現有設計（包含縮小範圍後仍保留它），或只確認產品行為時照舊累計。滿 5 個版本仍決定沿用時，程式的次數會重新計算，但同一個起因再有一個版本未通過就會再停下來。修正會改到規格範圍以外的功能或共用模組時，不論次數都會先說明原因、不處理的影響、各選項的代價與會改到的範圍，以及建議，再請你決定。只剩文件或測試要改時，agent 直接修正並自審，不會先詢問。

其他都不符合的情況，hook 擋下 agent，顯示分支、缺少的項目與補救指令。審查已完成但檢查失敗時，顯示審查狀態、失敗指令與退出碼。同一對話、同一工作樹的相同問題跨回合累計。第 5 次擋下時停止自動重試，向使用者回報問題、已嘗試的處理、未完成事項與需要的協助，等待人工處理。交接後仍須完成原有檢查。並行開發時，每個主對話和它的 subagent 使用各自的分支與工作樹，新增的工作樹放在主專案已忽略的 `.worktrees/<名稱>/`。若仍有多個 session 共用同一個工作樹，只有編輯過程式檔的 session 會被擋，沒有編輯過的 session 結束時會放行並提示未修改。

若首次建立基準時已錯過 SessionStart 且工作樹已有程式變更，Stop 會要求核對範圍並提示如何暫停及重新開始 session。

基準在 session 開始時建立；前一個 session 留下未完成的變更時沿用舊基準，所以中斷或暫停的工作不會被當成新的起點。使用者 commit、切換分支或 pull 後，以新的 HEAD 重建基準，不要求替這些 commit 補檢查；工作樹裡還沒 review 的修改繼續追蹤，已被 commit 的才不再追蹤，下一次結束時提示一次。

### commit 之前

Claude Code 與 Codex 的 agent 執行 `git commit` 前，hook 用同一組條件檢查。還沒審查、檢查沒過，或審查還在進行時擋下，列出缺少的項目，因為 commit 之後就無法補審。全部通過後拆成幾個 commit 都放行。

你要 agent 先 commit 半成品，或代為 commit 你自己改的程式時，agent 會先記錄暫停並寫明原因。你自己在終端機或 Git 軟體 commit 不受影響。Antigravity 沒有這項檢查。

## 使用者會被詢問的時機

- 涉及對外契約、資料結構或 migration、資安、權限、金流、不可逆操作，或需求有歧義的修改動手前：確認規格、具體例子與影響結果的未決假設。後續只確認實質變更。其餘非小修改會先列出規格再直接實作，附有入口對照表時先由 subagent 審過規格，不等待確認。
- 開發中途發現規格缺口、需要決策，或卡在缺少的環境、權限時：先完成已授權且不受影響的工作。若仍需停下詢問，修改過程式時先記錄暫停。
- commit、push、rebase、merge 之前：一律先取得授權。
- 結束回報的驗證缺口：無法自動驗證、需要在真實環境確認的項目。

## 編輯前的 Lookup

Claude 與 Codex 的編輯 hook 依程式檔實際路徑提示相關文件。同一對話已提示的文件不再重列，編輯同目錄其他檔案仍會查詢。附有卡片的文件優先，其他只列路徑。探索階段、用 shell 修改或使用 Antigravity 時，agent 自行執行 Lookup。提示不擋編輯，結束時不檢查 Lookup。

## 派原生 subagent

依 [AGENTS.md](../AGENTS.md) 的「Subagent」段落決定何時派工與選用的模型。進入[獨立審查](../.agents/skills/workflow/review.md)後，每輪、每個角色都新開一個不繼承主對話的 reviewer。無法派工時保留未完成狀態，主對話不得代審。Claude 與 Codex 用 `code-reviewer`、`security-reviewer`，由 hook 限制唯讀。Antigravity 用一般 subagent，靠 brief 要求唯讀。

reviewer 只接收 `review-mark --prepare` 產生的 brief。Claude 的 hook 換入 brief、記錄派工，並讀回報告最後一行的判斷；沒有派工就記錄結果會被拒絕。Codex 與 Antigravity 可交付任務檔識別碼與路徑或原樣傳遞全文，由主 agent 依 reviewer 的判斷填寫 `--security-boundary yes|no`，系統無法驗證這個值。

涉及對外契約、資料結構、資安、權限、金流或不可逆操作的規格，以及附有入口對照表（同一條規則影響多個入口）的規格，先由唯讀 subagent 審一次，找出矛盾、漏掉的入口與規則，以及其他解讀。需要使用者確認的在確認前審完，其餘在動手前審完，見 [spec](../.agents/skills/spec/SKILL.md#獨立規格審查)。

finding 分為 Critical、High、Medium、Low、Suggestion 五級，前三級未處理時不通過，定義見 [review-checklists](../.agents/skills/workflow/review-checklists.md#等級定義)。修正若需要新增產品檔案、模組、依賴或規格沒提到的檢查機制，agent 會先說明影響與代價，等使用者決定。

審查時看到修改前就存在、又不影響這次功能的問題，會記錄在 `docs/known-issues.md`，結束時提一次，不影響通過。之後再看到同一個問題就略過，修好後從文件刪除。repo 公開或無法確認時，資安漏洞只在對話告知，不寫進文件。

每次審查結果都會附加到 `~/.agent-workflow/review-history/`，每個工作樹一個檔案，可用來統計輪數與各等級的 finding 數量。

規格已標明觸及資安邊界時，第一輪同時做 code review 與 security review。其他情況由 code reviewer 判斷，觸及時在 code review 通過後再做 security review。之後的修正依內容分工：只改文件或測試由主對話自審，只改漏洞本身只派 `security-reviewer`，沒碰到資安的一般修正只派 `code-reviewer`，兩者都碰到就同時派。review 或 `final-check` 未通過時，輸出的 `next` 會列出這次可用的做法與指令。每個角色只從自己上次審查的版本開始比對。規格改變時先前的審查全部失效，所有必要的角色都重審全部修改。

## 記憶

```text
使用者的決策、更正、可重用結論
        |
        v
      learn
        |
        +-- 專案決策、業務規則、寫法規範 --> 專案 docs/（decision、flow、module 文件）
        |
        +-- 個人偏好、對 agent 做法的更正 --> 目前平台的原生記憶

每則訊息時（Antigravity 在 session 開始時）--> 自動帶出其他平台原生記憶的少量全文與標題索引
需要全文時 --> agent-workflow memory-context --query "<關鍵字>" --cwd <repo>

同一類更正第二次出現 --> 寫成專案文件的規則
```

秘密、token、密碼、連線字串與個資不寫進任何記憶或文件。

## 驗證 skill 修改

修改 skill 的觸發或重要判斷時，維護者可依 [skill 行為驗證](../.agents/skills/writing-for-agents/behavior-validation.md) 比較修改前後的實際結果；這是修改時的按需實驗，不是每次開發的固定步驟。
