# 使用指南

[回到首頁](../README.md)

安裝後照常用自然語言提出需求。agent 依 [AGENTS.md](../AGENTS.md) 與 [workflow](../.agents/skills/workflow/SKILL.md) 進行；下面說明一次開發怎麼走，以及使用者會在哪些地方被詢問。

## 一次開發如何完成

```text
需求
 |
 +-- 規格確認 ---- 小修改且意圖明確：直接做；有歧義時一句話確認
 |                 非小修改：依 spec 寫規格與具體例子，使用者確認後才動手
 |
 +-- 實作與測試 -- 新行為先寫會失敗的測試；外部服務用一次性環境
 |
 +-- 文件同步 ---- 更新涵蓋改動路徑的 docs/
 |
 +-- review ------ review-mark --prepare --spec <需求與規格> -> 系統產生 brief -> 獨立 reviewer 回報 findings
 |                 有要修的 finding：--result fail --summary "<待修問題>" --security-boundary yes|no，修正（只跑改到的部分）-> 下一輪只審 delta
 |                 沒有：review-mark --result pass --summary "<結論>" --security-boundary yes|no（兩種結果在 Claude hook 已讀到判斷時皆可省略）
 |                 code reviewer 判斷涉及資安邊界：結束前再一次 security review
 |
 +-- 最後的檢查 -- review 全部通過後 agent-workflow final-check，只跑一次
 |                 agent 用 --command 給專案完整的檢查（含整合測試），系統執行並記錄
 |                 失敗：修正後先審這次修正（delta review），再重跑 final-check
 |
 +-- 結束回報 ---- 改了什麼、檢查與結果、review 結果、驗證缺口；暫停時加上暫停原因
 |
 +-- 結束 -------- stop-check：開發完畢或已暫停才放行
```

「小修改」的定義與例子在 [AGENTS.md](../AGENTS.md)。小修改省去正式規格、設計檢查與動手前的文件評估；低風險邏輯小修改（單檔局部、不碰資安／權限／金流／資料結構／對外契約且已有紅轉綠測試）可由主 agent 依檢查表自查後用 `review-mark --skip-reason` 略過獨立 subagent，純非邏輯變更亦同；其餘邏輯修改仍走獨立 review。

## 最後的檢查怎麼決定

要跑哪些指令由 agent 判斷：它讀專案的 CI 設定、README、`Makefile` 或 `package.json`，用 `final-check --command "<指令>"` 給出專案完整的檢查，包含整合測試，多個指令就重複 `--command`。系統負責實際執行、判定結果並連同程式碼指紋記錄，所以「檢查通過」是系統產生的證據，不是 agent 的自我回報；結束回報會列出跑了哪些指令。專案不需要任何框架專屬的設定檔。細節見 [testing](../.agents/skills/testing/SKILL.md)。CI 設定會列在結束回報裡，說明沒有在 CI 實跑。

## 結束 hook 會檢查什麼

agent 要結束工作時，結束 hook 比對工作樹與基準快照。只改了文件或沒有改東西時直接放行；改過程式（含 `AGENTS.md`、`SKILL.md` 這類 agent 指令文件）時，要符合下列其一：

- **開發完畢**：有 `pass` 的 review 紀錄（或純非邏輯變更、低風險邏輯小修改自查的略過理由），review 通過後以目前的程式執行的 `agent-workflow final-check` 通過（`final-check` 以使用者的權限執行 agent 給的指令，clone 他人的 repo 時要先看過要跑的目標或腳本）；code reviewer 判斷涉及資安邊界時，另有 security review 的 `pass`。
- **暫停**：agent 執行過 `agent-workflow pause --reason "<理由>"`。暫停只對下一次結束有效，理由會寫在結束回報裡。

缺少的 review 都已經 `review-mark --prepare`、還沒記錄結果時，hook 判為 review 進行中而放行，讓 agent 結束回合等 reviewer 回報；這不算完成。

其他都不符合的情況，hook 擋下 agent 並列出缺少的項目與補救指令，agent 會接著補完。同一組缺少項目連續擋下 8 次後放行一次，結束回報會說明還缺什麼。有多個 session 共用同一個工作樹時，只有編輯過程式檔的 session 會被擋，沒有編輯過的 session 結束時會放行並提示未修改。

若首次建立基準時已錯過 SessionStart 且工作樹已有程式變更，Stop 會要求核對範圍並提示如何暫停及重新開始 session。

基準在 session 開始時建立；前一個 session 留下未完成的變更時沿用舊基準，所以中斷或暫停的工作不會被當成新的起點。使用者 commit、切換分支或 pull 後，以新的 HEAD 重建基準，不要求替這些 commit 補檢查；工作樹裡還沒 review 的修改繼續追蹤，已被 commit 的才不再追蹤，下一次結束時提示一次。

## 使用者會被詢問的時機

- 非小修改動手前：確認規格、具體例子與影響結果的未決假設。後續只確認實質變更。
- 開發中途發現規格缺口、需要決策，或卡在缺少的環境、權限時：先完成已授權且不受影響的工作。若仍需停下詢問，修改過程式時先記錄暫停。
- commit、push、rebase、merge 之前：一律先取得授權。
- 結束回報的驗證缺口：無法自動驗證、需要在真實環境確認的項目。

## 編輯前的 Lookup

Claude 與 Codex 的 agent 第一次編輯某個目錄的程式檔時，hook 不擋編輯，在那次編輯的結果旁附上全部相關文件（命中的文件在前，再補提到該路徑但沒有卡片的文件，後者只列路徑）與一行收尾順序「review → final-check → 結束」，因此日常開發免去事前重複手動執行 Lookup；同一目錄之後的編輯不再附加，根目錄的檔案與沒有任何文件涵蓋的目錄不附訊息。探索階段、用 shell 修改或使用 Antigravity 時沒有這道提示，agent 自行執行 Lookup 指令。結束時不檢查 Lookup。

## 派原生 subagent

何時派 subagent、模型級別、brief 與核對回報依 [AGENTS.md](../AGENTS.md) 的「Subagent」段落；其餘工作由主對話自己完成，避免交接遺失細節。Claude 與 Codex 以 `code-reviewer` agent 類型派 reviewer，Antigravity 沒有這個類型，用一般 subagent 並在 brief 要求只讀；code reviewer 在回報最後一行寫「資安邊界：是／否＋依據」，判斷是「是」時，code review 通過後再以 `security-reviewer` 派一次。這兩種類型由 hook 限制為唯讀；改用其他類型（含 Antigravity 的一般 subagent）時沒有這個限制，只靠 brief 的要求。reviewer 只看 `review-mark --prepare` 產生的 brief（需求與規格原文、unified diff `.patch` 與修改前副本、相關文件、依改動裁剪後的檢查表、回報格式）：Claude 的 hook 把派工的 prompt 換成 brief 並讀取資安邊界那一行，Codex 與 Antigravity 把 brief 原封不動交給 reviewer，由主 agent 在記錄結果時用 `--security-boundary yes|no` 照 reviewer 的判斷填寫（系統無法驗證這個值）。security 有 finding 時，先記 `--result fail --role security`，修正後照一般流程再做 code 與 security 各一輪 delta review。沒有原生 subagent 的平台由主 agent 另開一次只讀的 review，並在結束回報標明。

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
