# Review

凡涉及執行邏輯的程式修改都要 review，包含邏輯類小修改（條件判斷、控制流）。只有純非邏輯變更（文案、註解、log 文字、排版）可以略過：`agent-workflow review-mark --skip-reason "<理由>"`，理由寫進結束回報。

文件同步後做一次，時機與檢查的先後依 [testing](../testing/SKILL.md) 的測試流程。範圍只有本次開發產生的變更（含文件），不含使用者原有的修改或其他人的 commit；reviewer 可以讀任何需要的程式判斷影響，沒改到的呼叫端因本次修改而出錯，仍算本次的 finding。順帶看到的既有問題附帶一提，不算 finding。

reviewer 只看系統產生的 brief：需求與規格、範圍與檢查項目、檢查表（[review-checklists.md](review-checklists.md)）、回報格式。派工時不寫實作說明、不轉述需求，也不替 reviewer 預先判斷。

## 每一輪

1. 把使用者的原始需求原文與確認過的規格（從對話複製，不轉述）存成檔案，執行 `agent-workflow review-mark --prepare --spec <檔案>`。同一個基準下第一次 `--prepare` 必須帶 `--spec`，之後沿用，需求或規格有變動時帶新的檔案；系統不驗證這個檔案是不是使用者的原文，抄錄要完整。它不寫 review 紀錄，只記下這次交給 reviewer 的範圍並產生 brief。輸出 `round`、`scope`（第一輪 `full`，之後是上一輪紀錄後的 `delta`）、`files`、`items`（檢查項目）、`briefs`（每份的 `id`、涵蓋的項目與全文）、`doc_lookup`、`removed_mentions`、`security_review_required` 與 `risk_checklist`。
   - 檢查項目：`H` 是每個改動區塊，`U` 是引用被改動宣告的其他檔案，`D` 是改動行呼叫、宣告在其他檔案的名稱。`U`、`D` 由文字比對產生，會漏抓也會誤抓，數量有上限；它們是 reviewer 追上下游的起點，不是呼叫圖。
   - 項目超過 60 項時切成多份 brief，每份各派一個 reviewer。
2. 派 reviewer：
   - **Claude Code**：以 `code-reviewer` agent 類型派 subagent，`prompt` 隨便寫（hook 會換成下一份尚未派出的 brief；狀態讀不到或鎖逾時時 hook 會擋下並要求重試，不會放行你寫的 prompt）。不要用 `--report`：hook 只收自它換入並記錄已派出的 brief 的那次派工，`--report` 交回的是主 agent 自己的一段文字。碰到資安邊界（`security_review_required` 為 `true`；外部輸入邊界、認證授權、SQL／檔案路徑／指令執行、金流、敏感資料）時，同一則回應一併派 `security-reviewer`；`code-reviewer` 回報潛在資安邊界而 `--prepare` 沒有 security brief 時，`--prepare --role security` 後補派。多份 brief 就派多次。hook 強制前景執行並收下回報，主 agent 在原地等結果；等待期間不結束回合，結束回合會觸發結束檢查，而 review 紀錄要等 reviewer 回報後才寫得出來。
   - **Codex、Antigravity**：把 `briefs` 的 `text` 原封不動貼給 reviewer（Codex 用 `code-reviewer`／`security-reviewer` 類型，Antigravity 用一般 subagent 並要求只讀），reviewer 回報後把回報全文存成檔案，執行 `agent-workflow review-mark --report <檔案> --role code|security [--part <序號>]`。回報由主 agent 交回，系統無法證明它出自 reviewer；`--report` 在所有平台都可被偽造，review 紀錄會註記回報來源是 `report`。
   - 沒有原生 subagent 的平台：主 agent 另開一次 review，只讀 brief 列出的範圍與判斷所需的程式，不沿用實作時的推論，同樣用 `--report` 交回；`--summary` 與結束回報都標明「這次 review 不是由獨立 agent 執行」。
   - reviewer 唯讀由 hook 強制（Claude 只能 Read、Grep、Glob，用 Read 讀 `base`／`since` 副本與目前的檔案比對；Codex 只能執行唯讀白名單指令，用 `cat` 讀副本，或 `git --no-pager diff --no-index -- <副本> <檔案>`，git 指令一律帶 `--no-pager`）。
3. reviewer 對每個檢查項目回報「已檢查」（涵蓋行沒寫「已檢查」不算涵蓋），每個 finding 固定包含等級、位置、依據、影響與最小修正方向；沒有 finding 時 Findings 段落整段只寫一行 `PASS`；有 finding 時不寫 `PASS`，每個 finding 一行 `- F<n> [P1|P2|P3] …`，換行要縮排。系統只讀「## 涵蓋」與「## Findings」兩個段落，其他寫法（空的 Findings、子標題、編號列表、表格、PASS 與 finding 並存、PASS 或 finding 寫在 Findings 之外、缺少段落、涵蓋行引用不存在的 `F<n>`）都算格式不符，等於沒有回報，要求 reviewer 依格式重新回報（再派一次）。回報缺項目時，`--result pass` 會拒絕並列出缺漏的 ID：再派一次 reviewer，hook 這次只給缺漏項目的補看 brief（Codex、Antigravity 用 `--prepare` 輸出的 brief 重派，缺漏的項目自行挑出）。
4. 主 agent 逐項核對 finding 是否成立，依 `AGENTS.md` 的等級規則決定哪些要修。最後再核對一次 reviewer 缺乏脈絡而判斷不了的部分：與既有慣例是否一致、是否和既有功能重複或互相覆蓋。
5. 記錄這一輪：
   - 沒有要修的 finding：`agent-workflow review-mark --result pass --summary "<結論>" [--decline <編號>:<理由>]...`。`pass` 要求該角色的每個檢查項目都有回報，且每條 finding 都用 `--decline` 寫明不修的理由，否則拒絕並列出缺漏或沒處置的項目。P1 不修須先取得使用者同意，結束回報寫明。兩個 reviewer 的 finding 編號重複時，用拒絕訊息列出的編號（例如 `F1@2`）。
   - 有要修的 finding：`--result fail --summary "<要修的 findings>"`，修正後進下一輪；findings 會帶進下一輪的 brief。
   - 只有 `pass` 能讓結束 hook 放行，而且要所有必要的角色都記錄 `pass` 後才能執行 `final-check`。`security_review_required` 為 `true` 時，必須分別記錄 `--role code`（預設）與 `--role security` 兩份 `pass`。下一輪的 delta 以最後一筆紀錄為比對點，所以 `fail` 也要記錄。從第 1 步到記錄之間不可再改程式或文件：記錄時的內容與最近一次 `--prepare` 不同就會被拒絕，這時回到第 1 步重新 `--prepare`；Claude 的 hook 也會擋下 `--prepare` 之後又改過程式的派工。
6. 有要修的 finding：第二輪起，修正前先依 [fix-convergence](../fix-convergence/SKILL.md) 判斷歷次修正是否同一個起因 → 修正，修正後的測試依 [testing](../testing/SKILL.md) 的測試流程 → 回到第 1 步。修正改變了指紋，結束 hook 會要求下一輪 review。

## 第二輪起

brief 附上一輪該角色的 findings 與處置，reviewer 檢查它們是否已修正，並沿檢查項目從入口走完整條流程，確認歷次修正累積後仍符合原始需求。
