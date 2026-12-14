# Review

邏輯修改原則上由獨立 reviewer 審查。以下兩種情況可直接記錄 `agent-workflow review-mark --skip-reason "<理由>"` 並寫進結束回報，免派獨立 subagent：

- **純非邏輯變更**：文案、註解、log 文字、排版，或僅修正型別標註／lint／格式且不改邏輯的微調。
- **低風險邏輯小修改**：單檔局部邏輯（符合 `AGENTS.md` 小修改定義，不碰資安、權限、金流、資料結構或對外契約）且已有紅轉綠測試，由主 agent 依 [review-checklists.md](review-checklists.md) 自查無誤後，在 `--skip-reason` 簡述自查結論與測試結果。

所有需要的 review 都通過之後：只改文件時沿用通過紀錄，不必重審；只改程式註解等非邏輯內容時用 `--skip-reason` 記錄；改到邏輯照常 review。

文件同步後做一次，時機與檢查的先後依 [testing](../testing/SKILL.md) 的測試流程。範圍只有本次開發產生的變更（含文件），不含使用者原有的修改或其他人的 commit；reviewer 可以讀任何需要的程式判斷影響，沒改到的呼叫端因本次修改而出錯，仍算本次的 finding。順帶看到的既有問題附帶一提，不算 finding。

reviewer 只看系統產生的 brief（需求與規格、`.patch` unified diff 與檔案副本、相關文件、依改動裁剪後的檢查表 [review-checklists.md](review-checklists.md)、回報格式）。派工時不寫實作說明、不轉述需求，也不替 reviewer 預先判斷。

UI 變更由主 agent 在送審前用瀏覽器實際操作。在 `--spec` 的內容後另列「UI 驗證紀錄」，寫明操作、預期與實際結果，以及無法驗證的項目。UI 有變更時更新紀錄，保留原本的需求與規格。

## 每一輪

1. 準備：`agent-workflow review-mark --prepare --spec "<需求與規格>"`。`--spec` 寫一句需求目標，加上規格文件的路徑與章節（例如「實作 roadmap 3.3，規格見 docs/design/03-party.md §11」），reviewer 自己讀文件；不貼使用者的流程指示，也不重抄已寫在文件裡的決定。規格還沒寫成文件時（口頭確認），才寫確認過的規格與具體例子，內容長時存成檔案、給檔案路徑。同一個基準下第一次 `--prepare` 必須帶，之後沿用，需求或規格有變動時帶新的。輸出的 `briefs` 是要交給 reviewer 的全文（含產生的 `.patch` 路徑，reviewer 優先讀 patch）。
2. 派 reviewer：
   - **Claude Code**：以 `code-reviewer` agent 類型派 subagent，`prompt` 隨便寫（hook 會換成 brief）。reviewer 在背景執行時，可以先結束回合等完成通知，這時不宣告完成。
   - **Codex、Antigravity**：把 brief 原封不動貼給 reviewer（Codex 用 `code-reviewer` 類型，Antigravity 用一般 subagent 並要求只讀）。
   - 沒有原生 subagent 的平台：主 agent 另開一次 review，只讀 brief 列出的範圍與判斷所需的程式，不沿用實作時的推論；`--summary` 與結束回報都標明「這次 review 不是由獨立 agent 執行」。
3. 主 agent 逐項核對 finding 是否成立（等級定義見 [review-checklists.md](review-checklists.md)），成立的依等級處理：

   | 等級 | 處理 |
   |---|---|
   | P1 | 修正；要保留不修須經使用者同意 |
   | P2 | 預設修正；不修時寫明理由 |
   | P3 | 這一輪有要修正的 P1／P2 時一併修正，否則不處理，也不影響通過 |

   記 `pass` 時，每條不修的 finding 都要在 `--summary` 寫明理由。最後再核對一次 reviewer 缺乏脈絡而判斷不了的部分：與既有慣例是否一致、是否和既有功能重複或互相覆蓋。
4. 記錄這一輪（從第 1 步到記錄之間不可再改程式或文件）：
   - 沒有要修的 finding：`agent-workflow review-mark --result pass --summary "<結論>"`。Codex、Antigravity，或 Claude 上 hook 沒讀到 reviewer 回報最後一行的資安邊界判斷（reviewer 在背景執行時常見）時，另加 `--security-boundary yes|no`，照 reviewer 回報的最後一行填。
   - 有要修的 finding：`--result fail --summary "<要修的 findings>"`（資安邊界判斷與 `pass` 相同：hook 讀到的，或 `--security-boundary yes|no`），修正後回到第 1 步；summary 會帶進下一輪的 brief，下一輪只審修正的部分。
5. 第二輪起，修正前先依 [多次修正收斂](../diagnosing-bugs/convergence.md) 判斷歷次修正是否同一個起因；修正後的測試依 [testing](../testing/SKILL.md) 的測試流程。

## 資安 review

code reviewer 判斷「資安邊界：是」時，code review 通過後、結束前要做 security review；判斷「否」不需要。「是」會留到這個基準結束，之後只看修正部分的 code review 回報「否」也不會取消。

1. `agent-workflow review-mark --prepare --role security`，派 `security-reviewer`（Codex、Antigravity 照上面第 2 步貼 brief）。
2. 沒有 finding：`agent-workflow review-mark --result pass --role security --summary "<結論>"`。
3. 有 finding：修正前先記 `--result fail --role security --summary "<findings>"`。修正後照一般流程重新 review：先做一輪 code review（只審修正），通過後再 `--prepare --role security` 做一輪 security review，security reviewer 會核對自己的 findings 是否已修正。
