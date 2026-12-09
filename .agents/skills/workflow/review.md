# Review

凡涉及執行邏輯的程式修改都要 review，包含邏輯類小修改（條件判斷、控制流）。只有純非邏輯變更（文案、註解、log 文字、排版）可以略過：`agent-workflow review-mark --skip-reason "<理由>"`，理由寫進結束回報。

文件同步後做一次，時機與檢查的先後依 [testing](../testing/SKILL.md) 的測試流程。範圍只有本次開發產生的變更（含文件），不含使用者原有的修改或其他人的 commit；reviewer 可以讀任何需要的程式判斷影響，沒改到的呼叫端因本次修改而出錯，仍算本次的 finding。順帶看到的既有問題附帶一提，不算 finding。

## 每一輪

1. 執行 `agent-workflow review-mark --prepare`。它不寫 review 紀錄，只記下這次交給 reviewer 的範圍。輸出 `round`、`scope`（第一輪 `full`，之後是上一輪紀錄後的 `delta`）、`files`（含比對點 `base`／`since`，比對方式見 `diff_hint`）、`checks`、`doc_lookup`（命中的文件、沒有文件涵蓋的路徑與 `related_unindexed` 提到這些路徑但還沒有卡片的專案原有文件）、`removed_mentions`（範圍內被刪除的行提到的路徑、指令或行內程式碼，仍出現在其他文件的位置）、`security_review_required`、`risk_checklist` 與 `records_directory`（開發紀錄目錄）。
2. 以 `code-reviewer` 這個 agent 類型派 subagent。本次變更碰到資安邊界（外部輸入邊界如 API／CLI／Webhook、認證授權、SQL／檔案路徑／指令執行、金流、敏感資料）時，同一則回應中一併派出 `security-reviewer` 類型；`code-reviewer` 回報潛在資安邊界時再補派。兩個 reviewer 在同一則回應中派出，會同時執行。Claude Code 由 hook 強制前景執行，主代理在原地等結果；Codex 派出後等結果回來再繼續。等待期間不結束回合：結束回合會觸發結束檢查，而 review 紀錄要等 reviewer 回報後才寫得出來，只會被擋下。這兩種類型由安裝器提供，hook 限制它們唯讀（Claude 只能 Read、Grep、Glob，比對 `--prepare` 的 `base`／`since` 副本時用 Read 讀副本與目前檔案；Codex 只能執行唯讀白名單指令（不含引號、`$`、括號、管線等 shell 語法），用 `cat` 讀副本，或 `git --no-pager diff --no-index -- <副本> <檔案>`，git 指令一律帶 `--no-pager`。`base` 是 `unavailable`（超過 8 MiB）或 `HEAD`（例如 submodule）時取不到基準內容，在派工指示附上該檔案修改前的內容）。改用其他類型派 reviewer 時沒有這個限制，派工指示要寫明只讀。派工指示附上：
   - 使用者原始需求原文與確認過的規格（非小修改從開發紀錄複製原文，不轉述）
   - `--prepare` 的完整輸出
   - 該角色的檢查表（見下節）
   - `AGENTS.md`「Code review」段落的 P1～P3 定義
   - 第二輪起：上一輪的 findings 與 anchors
3. 每個 finding 固定包含等級、位置（repo 相對路徑、symbol 或 diff hunk）、依據、影響與最小修正方向；沒有 finding 時回傳單行 `PASS`。第一輪另外回報這次修改經過的入口、呼叫端與共用狀態，作為 anchors。
4. 主 agent 逐項核對 finding 是否成立，依 `AGENTS.md` 的等級規則決定哪些要修。最後再核對一次 reviewer 缺乏脈絡而判斷不了的部分：與既有慣例是否一致、是否和既有功能重複或互相覆蓋。
5. 記錄這一輪：`agent-workflow review-mark --result pass|fail --summary "<結論>"`。沒有要修的 finding 時記 `pass`，有要修的 finding 時記 `fail`；只有 `pass` 能讓結束 hook 放行。若 `security_review_required` 為 `true`，必須分別記錄 `--role code`（預設）與 `--role security` 兩份 `pass` 紀錄。結論寫要修的 findings、不修的 finding 與理由；非小修改另把摘要與 anchors 寫進開發紀錄。下一輪的 delta 以最後一筆紀錄為比對點，所以 `fail` 也要記錄。從第 1 步到記錄之間不可再改程式或文件：記錄時的內容與最近一次 `--prepare` 不同就會被拒絕，這時回到第 1 步重新 `--prepare`，讓 reviewer 看過新的範圍。
6. 有要修的 finding：第二輪起，修正前先依 [fix-convergence](../fix-convergence/SKILL.md) 判斷歷次修正是否同一個起因 → 修正，修正後的測試依 [testing](../testing/SKILL.md) 的測試流程 → 回到第 1 步。修正改變了指紋，結束 hook 會要求下一輪 review。

## code-reviewer 檢查表

| 項目 | 內容 |
|---|---|
| 需求 | 對照原始需求，找出規格是否誤解需求；每個具體例子都有對應的測試，或列為驗證缺口 |
| 正確性與風險 | 改動的欄位與資料流往上下游追；數值、邊界、併發行為沒有測試涵蓋時列為測試缺口並指出應補的案例；獨立判斷這次碰到哪些風險，不沿用實作者的判斷，碰到 `risk_checklist` 列出的情境時先讀它，主動推翻對應的假設 |
| 測試 | 測試層級是否恰當；預期值是否來自正式程式碼以外的來源；既有測試是否被刪除、弱化或 skip；結束回報或派工指示列出的測試是否涵蓋改動 |
| 架構 | 依賴方向與分層規則（`docs/architecture.md`）；有沒有新增只轉呼叫的包裝；碰到共用 helper 時一起讀同目錄的同類 helper，檢查是否疊出多餘的包裝層；新程式是否符合規範條目的目標寫法；實作者做過設計檢查時，判斷結論是否成立 |
| 文件 | 範圍限於 `--prepare` 的 `doc_lookup` 與 `removed_mentions`，不自行掃整個專案：`doc_lookup` 命中的文件與 `related_unindexed` 中描述被改程式的文件是否仍符合實作，`removed_mentions` 列出的位置是否仍指向已刪除或改名的東西；新功能是否缺 flow 文件、新的取捨是否缺 decision 文件、新增或修改的對外 API 是否缺 `docs/api/` 文件 |
| 條件觸發 | 改名或移除識別字時，依 [refactor-sweep](../refactor-sweep/SKILL.md) 檢查殘留引用；註解有明顯事實錯誤或契約失準時，依 [clean-comments](../clean-comments/SKILL.md) 核對 |
| UI | 用瀏覽器實際操作驗證，不以閱讀程式碼代替 |

## security-reviewer 檢查表

依 [risk-checklist.md](risk-checklist.md) 的「資安」段落：認證與授權邊界、輸入信任邊界與驗證、秘密與憑證的處理與外洩面、指令執行與注入、檔案系統路徑邊界、權限繞過。

## 第二輪起

檢查三件事：上一輪的 findings 是否已修正、`files` 列出的 delta，以及沿 anchors 從入口走完整條流程，確認歷次修正累積後仍符合原始需求。每個修正單看 delta 都合理，疊加後偏離原設計，只有看整條流程才看得出來；偏離時列為 finding，並指出應該回到哪個起因修正。修正需要改到 anchors 以外的檔案時，把它加進 anchors 並寫明原因；anchors 持續增加代表修正正在往外擴散，先確認是否有共同的起因。

## 沒有 reviewer 類型的平台

Antigravity 沒有這兩種 agent 類型，用一般 subagent 並在派工指示要求只讀、不修改檔案。

沒有原生 subagent 的平台，主 agent 另開一次 review：只讀 `--prepare` 列出的變更與判斷所需的程式，不沿用實作時的推論，依同一份檢查表回報。`--summary` 與結束回報都標明「這次 review 不是由獨立 agent 執行」。
