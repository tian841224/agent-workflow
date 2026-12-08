# 使用指南

[回到首頁](../README.md)

安裝後照常用自然語言提出需求。agent 依 [AGENTS.md](../AGENTS.md) 與 [workflow](../.agents/skills/workflow/SKILL.md) 進行；下面說明一次開發怎麼走，以及使用者會在哪些地方被詢問。

## 一次開發如何完成

```text
需求
 |
 +-- 規格確認 ---- 小修改且意圖明確：直接做；有歧義時一句話確認
 |                 非小修改：依 spec 寫規格與具體例子，使用者確認後才動手，
 |                 並寫進開發紀錄
 |
 +-- 實作與測試 -- 新行為先寫會失敗的測試；外部服務用一次性環境
 |
 +-- 文件同步 ---- 更新涵蓋改動路徑的 docs/
 |
 +-- review ------ review-mark --prepare 取得範圍 -> 獨立 reviewer
 |                 有要修的 finding：修正（只跑改到的部分）-> 下一輪只審 delta
 |                 沒有：review-mark --result pass --summary "<結論>"
 |
 +-- 最後的檢查 -- agent-workflow check-run -- <lint、全部單元測試...>，只跑一次
 |                 失敗：修正後用同一個指令重跑，再審這次修正
 |
 +-- 結束回報 ---- 改了什麼、檢查與結果、review 結果、驗證缺口、暫停原因
 |
 +-- 結束 -------- stop-check：開發完畢或已暫停才放行
```

「小修改」的定義與例子在 [AGENTS.md](../AGENTS.md)。小修改省去正式規格、設計檢查與開發紀錄，但 review 照常；只有純非邏輯變更（文案、註解、log 文字、排版）可以用 `review-mark --skip-reason` 略過。

## 結束 hook 會檢查什麼

agent 要結束工作時，結束 hook 比對工作樹與基準快照。只改了文件或沒有改東西時直接放行；改過程式（含 `AGENTS.md`、`SKILL.md` 這類 agent 指令文件）時，要符合下列其一：

- **開發完畢**：以目前的程式至少 1 筆 `check-run` 通過，跑過的每個檢查最近一次都通過，改過的專案文件格式不退步（新建的、基準時通過的文件必須通過；專案原有、本來就不符合格式的文件不檢查），而且有 `pass` 的 review 紀錄（或純非邏輯變更的略過理由）。
- **暫停**：agent 執行過 `agent-workflow pause --reason "<理由>"`。暫停只對下一次結束有效，理由會寫在結束回報裡。

都不符合時，hook 擋下 agent 並列出缺少的項目與補救指令，agent 會接著補完。同一組缺少項目連續擋下 8 次後放行一次，結束回報會說明還缺什麼。

基準在 session 開始時建立；前一個 session 留下未完成的變更時沿用舊基準，所以中斷或暫停的工作不會被當成新的起點。使用者 commit、切換分支或 pull 後，以新的 HEAD 重建基準，不要求替這些 commit 補檢查。

## 使用者會被詢問的時機

- 非小修改動手前：確認規格、具體例子與假設。確認後規格又有實質變更時，會再確認一次。
- 開發中途發現規格缺口、需要決策，或卡在缺少的環境、權限時：agent 先記錄暫停再詢問。
- commit、push、rebase、merge 之前：一律先取得授權。
- 結束回報的驗證缺口：無法自動驗證、需要在真實環境確認的項目。

## 開發紀錄

非小修改在規格確認後，agent 會在 `~/.agent-workflow/projects/<project_id>/records/` 建立一份開發紀錄，保存原始需求原文、確認過的具體例子、進度與每輪 review 的摘要。session 開始時會列出進行中的紀錄，換 session 或 context 壓縮後可以從這裡接續。

## 派原生 subagent

何時派 subagent 只看 [AGENTS.md](../AGENTS.md) 的「Subagent」段落；其餘工作由主對話自己完成，避免交接遺失細節。review 一律以 `code-reviewer` agent 類型派 subagent，碰到資安邊界時同時派 `security-reviewer`；這兩種類型由 hook 限制為唯讀，主對話改用其他類型派 reviewer 時沒有這個限制。沒有原生 subagent 的平台由主 agent 另開一次只讀的 review，並在結束回報標明。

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

在任一平台提交訊息時 --> 自動帶出其他平台原生記憶的少量全文與標題索引
需要全文時 --> agent-workflow memory-context --query "<關鍵字>" --cwd <repo>

同一類更正第二次出現 --> 寫成專案文件的規則
```

秘密、token、密碼、連線字串與個資不寫進任何記憶或文件。

## 驗證 skill 修改

修改 skill 的觸發或重要判斷時，維護者可依 [skill 行為驗證](../.agents/skills/writing-for-agents/behavior-validation.md) 比較修改前後的實際結果；這是修改時的按需實驗，不是每次開發的固定步驟。
