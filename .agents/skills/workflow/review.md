# Review

是否需要獨立審查依 [workflow](SKILL.md#流程)。進入獨立審查後，每輪、每個角色都新開一個唯讀 subagent，不接續舊 reviewer，也不繼承主對話（Codex 設 `fork_turns: "none"`）。無法獨立派工時，該輪維持未完成，依 [暫停](SKILL.md#暫停) 處理，主對話不得代審放行。

所有必要審查通過後，只改純文件可沿用通過紀錄。若又改了程式，先依 [workflow](SKILL.md#流程) 判斷本次全部變更是否可略過，符合條件才用 `--skip-reason`。其餘變更照常 review。

文件同步後做一次，時機與檢查的先後依 [testing](../testing/SKILL.md) 的測試流程。範圍只有本次開發產生的變更（含文件），不含使用者原有的修改或其他人的 commit；reviewer 可以讀任何需要的程式判斷影響，沒改到的呼叫端因本次修改而出錯，仍算本次的 finding。順帶看到的既有問題附帶一提，不算 finding。

reviewer 只看系統產生的 brief（需求與規格、`.patch` unified diff 與檔案副本、相關文件、依改動裁剪後的檢查表 [review-checklists.md](review-checklists.md)、回報格式）。派工時不寫實作說明、不轉述需求，也不替 reviewer 預先判斷。

已關聯產品在 `--spec` 附上相關本地文件、共用規格 ID、完整版本（Git SHA 或 YouTrack 索引文章 ID 與 SHA-256）與 reviewer 可唯讀查閱的對應版本正文或摘錄，涵蓋本次驗收條件。

UI 變更由主 agent 在送審前用瀏覽器實際操作。在 `--spec` 的內容後另列「UI 驗證紀錄」，寫明操作、預期與實際結果，以及無法驗證的項目。UI 有變更時更新紀錄，保留原本的需求與規格。

## 每一輪

1. 準備 `agent-workflow review-mark --prepare --spec "<目標與規格章節>"`，依下一步選擇輸出方式。已有規格寫一句目標、路徑與章節。規格只在對話中時才寫規格與具體例子，長文可給檔案路徑。相同基準下僅第一次或規格變動時帶 `--spec`。
2. 派 reviewer：
   - **Claude Code**：確認派工 hook 啟用時加 `--brief-output hook`，以 `code-reviewer` 派工。hook 會換入全文，但不會清除 `resume`，派工時省略該欄位。背景執行時可先結束回合等通知，不宣告完成。
   - **Codex、Antigravity**：可讀本機檔案時加 `--brief-output file`。只交付 `briefs` 中的角色、識別碼和路徑，要求唯讀、核對首行並讀完該檔。Codex 用指定 reviewer 類型，Antigravity 用一般 subagent。無法讀取、識別不符或額外往返不划算時，重新準備並改用預設全文。
   - **全文**：輸出含 `text` 時原樣交給 reviewer。舊版不支援選項時移除該選項。所有模式都要讀完整 brief，優先讀 patch，漏列的差異再比對副本。
3. 主 agent 逐項核對 finding 是否成立（等級定義見 [review-checklists.md](review-checklists.md)），成立的依等級處理：

   | 等級 | 處理 |
   |---|---|
   | P1 | 修正；要保留不修須經使用者同意 |
   | P2 | 預設修正；不修時寫明理由 |
   | P3 | 這一輪有要修正的 P1／P2 時一併修正，否則不處理，也不影響通過 |

   記 `pass` 時，每條不修的 finding 都要在 `--summary` 寫明理由。最後再核對一次 reviewer 缺乏脈絡而判斷不了的部分：與既有慣例是否一致、是否和既有功能重複或互相覆蓋。
4. 記錄這一輪（從第 1 步到記錄之間不可再改程式或文件）：
   - 沒有要修的 finding：`agent-workflow review-mark --result pass --summary "<結論>"`。Codex、Antigravity，或 Claude 上 hook 沒讀到 reviewer 回報最後一行的資安邊界判斷（reviewer 在背景執行時常見）時，另加 `--security-boundary yes|no`，照 reviewer 回報的最後一行填。
   - 有要修的 finding：`--result fail --summary "<要修的 findings>"`（資安邊界同上）。按起因簡列位置、觸發條件與預期行為，保留各項等級。同角色下一輪的 brief 會帶入這份摘要與上輪以來的差異。
5. 記錄 `fail` 後，依 [diagnosing-bugs](../diagnosing-bugs/SKILL.md#做法) 查同一起因影響的路徑。再次修正前先依 [多次修正收斂](../diagnosing-bugs/convergence.md) 判斷與前次的關係。處理完本輪所有要修的項目，依 [testing](../testing/SKILL.md#測試流程) 驗證後再回第 1 步。依 finding 決定是否繼續，不設輪數上限。

## 資安 review

code reviewer 判斷「資安邊界：是」時，code review 通過後、結束前要做 security review；判斷「否」不需要。「是」會留到這個基準結束，之後只看修正部分的 code review 回報「否」也不會取消。

1. `agent-workflow review-mark --prepare --role security`，依上面第 2 步選擇輸出方式，派 `security-reviewer`。
2. 沒有 finding：`agent-workflow review-mark --result pass --role security --summary "<結論>"`。
3. 有 finding：修正前先記 `--result fail --role security --summary "<findings>"`。依上面第 5 步修正與驗證，先做 code review，通過後再 `--prepare --role security` 做 security review，核對上輪資安問題與修正的影響。
