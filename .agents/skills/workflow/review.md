# Review

凡涉及執行邏輯的程式修改都要 review，包含邏輯類小修改（條件判斷、控制流）。只有純非邏輯變更（文案、註解、log 文字、排版）可以略過：`agent-workflow review-mark --skip-reason "<理由>"`，理由寫進結束回報。

review（與需要時的 security review）都通過之後的修正：只改文件時沿用通過紀錄，不必重審；只改程式註解等非邏輯內容時用 `--skip-reason` 記錄，security review 的通過也一併沿用。改到邏輯照常 review。

文件同步後做一次，時機與檢查的先後依 [testing](../testing/SKILL.md) 的測試流程。範圍只有本次開發產生的變更（含文件），不含使用者原有的修改或其他人的 commit；reviewer 可以讀任何需要的程式判斷影響，沒改到的呼叫端因本次修改而出錯，仍算本次的 finding。順帶看到的既有問題附帶一提，不算 finding。

reviewer 只看系統產生的 brief：需求與規格、改動的檔案與修改前副本、前 5 筆相關文件、檢查表（[review-checklists.md](review-checklists.md)）、回報格式。派工時不寫實作說明、不轉述需求，也不替 reviewer 預先判斷。

## 每一輪

1. 準備：`agent-workflow review-mark --prepare --spec "<需求與規格>"`。`--spec` 的內容是使用者的原始需求原文與確認過的規格（從對話複製，不轉述）；內容長時存成檔案、`--spec` 給檔案路徑（不是存在的檔案時，整個值就是規格文字）。同一個基準下第一次 `--prepare` 必須帶 `--spec`，之後沿用，需求或規格有變動時帶新的；系統不驗證它是不是使用者的原文，抄錄要完整。`--prepare` 不寫 review 紀錄，輸出 `round`、`scope`（第一輪 `full`，之後是上一輪紀錄後的 `delta`）、`base_commit`、`briefs`（每份的 `role` 與全文）。
2. 派 reviewer：
   - **Claude Code**：以 `code-reviewer` agent 類型派 subagent，`prompt` 隨便寫（hook 會換成 brief）。hook 要求前景執行，但 desktop app 仍可能在背景執行 reviewer。等待期間結束回合時，結束 hook 判為 review 進行中而放行；這時只說明在等 reviewer，不宣告完成，完成通知回來後再記錄結果。
   - **Codex、Antigravity**：把 `briefs` 的 `text` 原封不動貼給 reviewer（Codex 用 `code-reviewer` 類型，Antigravity 用一般 subagent 並要求只讀）。
   - 沒有原生 subagent 的平台：主 agent 另開一次 review，只讀 brief 列出的範圍與判斷所需的程式，不沿用實作時的推論；`--summary` 與結束回報都標明「這次 review 不是由獨立 agent 執行」。
   - reviewer 唯讀由 hook 強制；比對修改前後用 brief 列出的 `base`／`since` 副本與目前的檔案。
3. reviewer 只回報 findings：每個 finding 一行 `- F<n> [P1|P2|P3] 路徑:行 — 依據；影響；最小修正方向`，沒有 finding 時寫 `PASS`。code reviewer 的回報最後一行固定寫「資安邊界：是／否＋依據」，沒有 finding 時 `PASS` 之後仍要有這一行。
4. 主 agent 逐項核對 finding 是否成立，依 `AGENTS.md` 的等級規則決定哪些要修。最後再核對一次 reviewer 缺乏脈絡而判斷不了的部分：與既有慣例是否一致、是否和既有功能重複或互相覆蓋。
5. 記錄這一輪：
   - 沒有要修的 finding：`agent-workflow review-mark --result pass --summary "<結論>"`；不修的 finding 把理由寫進 `--summary`（P1 不修須先取得使用者同意，結束回報寫明）。
   - 有要修的 finding：`--result fail --summary "<要修的 findings>"`，修正後進下一輪；summary 會帶進下一輪的 brief，reviewer 據此檢查是否已修正。`fail` 也要記錄，下一輪的 delta 以最後一筆紀錄為比對點。
   - code 的 `--result pass` 要有資安邊界判斷：Claude 上 hook 讀到的判斷優先（不必另填）；hook 沒讀到（回報的最後一個非空行不是「資安邊界：是／否」，或在 Codex、Antigravity 上），仍接受主 agent 加 `--security-boundary yes|no`，照 reviewer 的判斷填。這條路徑信任主 agent 照實填；兩者衝突時以 hook 讀到的為準。
   - 只有 `pass` 能讓結束 hook 放行，而且要所有必要的角色都記錄 `pass` 後才能執行 `final-check`。從第 1 步到記錄之間不可再改程式或文件，否則記錄會被拒絕，回到第 1 步重新 `--prepare`。
6. 有要修的 finding：第二輪起，修正前先依 [fix-convergence](../fix-convergence/SKILL.md) 判斷歷次修正是否同一個起因 → 修正，修正後的測試依 [testing](../testing/SKILL.md) 的測試流程 → 回到第 1 步。修正改變了指紋，結束 hook 會要求下一輪 review。

## 資安 review

code reviewer 判斷「資安邊界：是」時，code review 全部通過後、結束前要做一次 security review；判斷「否」不需要。這一輪的判斷會留到這個基準結束：之後只看 delta 的 code review 回報「否」也不會取消。

1. `agent-workflow review-mark --prepare --role security`：只有目前的程式與文件已經記錄 code 的 `pass` 才能執行。brief 獨立，不附 code review 的結果。
2. 派 `security-reviewer`（Codex、Antigravity 照第 2 步貼 brief）。
3. 沒有 finding：`agent-workflow review-mark --result pass --role security --summary "<結論>"`（程式沒有在 `--prepare --role security` 之後改過）。有 finding：先在修正前記 `--result fail --role security --summary "<findings>"`，修正後再記 `--result pass --role security --summary "<修了什麼>"`，不必重新 prepare，也不再做第二階段 review。只有 security 的 `fail` 已記錄在 prepare 當時的程式上，這個 `pass` 才可以記在其後修改過的程式上，code 的通過延續到修正後的狀態；沒有 `fail` 紀錄卻改了程式，`pass` 會被拒絕（那些修改沒有任何 reviewer 看過）。資安修正本身沒有 reviewer 看過，只靠 `final-check` 把關。
4. 之後若又改了其他程式，照一般規則重新 review。
