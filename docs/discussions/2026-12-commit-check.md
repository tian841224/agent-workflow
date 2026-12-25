# agent commit 前檢查規格

狀態：使用者於 2026-12-25 確認並已實作。現行行為見 [workflow runtime](../modules/workflow-runtime.md) 與 [platform hooks](../modules/platform-hooks.md)。

## Goal

agent 改過、但還沒通過審查與完整檢查的程式，在 agent 自己執行 `git commit` 前就被攔下。所有專案都適用，不需要 CI，也不需要在各專案安裝任何東西。

## 要解決的缺口

結束檢查只看還沒 commit 的修改。agent 改完沒送審就 commit，結束檢查不會再要求審查；沒送審過的檔案通常也不會提示。

commit 之後無法用正規流程補審：基準會以新的 commit 重建，這時執行 `review-mark --prepare`，審查範圍是空的。所以要在 commit 之前攔下。

## 做法

Claude Code 與 Codex 在 agent 執行每個 shell 指令前，已經會執行 `review-guard` hook。在這裡加一項：指令是 `git commit` 時，用和結束檢查相同的條件判斷目前的工作樹，沒通過就擋下，並列出缺少的項目與補救指令。

hook 在使用者核准指令前執行，所以只查看工具已有紀錄（有狀態檔）的工作樹。指令指到其他位置時不開啟，也不檢查。

放行條件與結束檢查一致，不另訂一套。

## 具體例子

| 條件 | 結果 |
|---|---|
| agent 改完程式，沒送審就執行 `git commit` | 擋下，列出缺少的審查與完整檢查 |
| 審查與完整檢查都通過後 commit | 放行 |
| 通過後分成三個 commit | 三個都放行 |
| 通過後 agent 又改一行程式才 commit | 擋下 |
| 使用者要求先 commit 半成品 | agent 先執行 `pause` 並寫明理由，之後放行 |
| 只改純文件 | 放行 |
| 只有其他對話改過程式，這個對話沒有 | 放行 |
| 使用者在對話期間自己改了程式，請 agent 代為 commit | 和結束檢查相同，分不出是誰改的就擋下。agent 執行 `pause` 寫明「使用者自己的修改」後放行 |
| 使用者自己在終端機或 Git 軟體 commit | 不檢查 |
| 狀態檔損毀 | 和結束檢查相同，列為基準遺失並擋下 |
| 判斷過程出錯，例如狀態檔一直被占用 | 放行，並當場顯示原因。commit 之後結束檢查不會再追蹤這些修改 |
| 在暫時的 repo commit，例如 `cd "$(mktemp -d)"` 之後 | 不檢查 |
| 指令指到沒有紀錄的位置，例如別的專案或網路路徑 | 不開啟、不檢查 |
| 在專案的子目錄 commit，例如 `cd src && git commit` | 和在專案根目錄相同 |

不新增 hook、狀態檔、CLI 指令或專案設定，只在既有 hook 多一個判斷。

## 影響的檔案

- `src/review-guard.ts`：辨識 `git commit` 並擋下。
- `src/worktree-hooks.ts`：把結束檢查的判斷抽成兩處共用。
- `docs/architecture.md`：「結束 hook 是唯一的程式強制點」改為結束與 commit 兩個時機、同一組條件。
- `docs/modules/platform-hooks.md`、`docs/modules/workflow-runtime.md`、`docs/usage.md`：同步行為。
- 對應的測試。

## 限制

- 防的是漏做，不是刻意繞過。用腳本或其他程式間接執行 `git commit`，或寫在 Bash 引號內的命令替換時，不會被辨識。
- 同一個指令先改檔再 commit 時，執行前還看不到修改，不會擋下。
- 目錄要由 shell 執行後才知道，或以別名、連結、Windows 短檔名指到時不檢查。工作樹以真實路徑記錄，只比對文字。
- Antigravity 沒有註冊執行前的 hook，仍只靠規則。
- 合併、rebase、cherry-pick 產生的內容不檢查，包含解完衝突後用 `git commit` 完成合併，以及 `git merge --squash` 之後的 commit。`git cherry-pick -n` 不留下可辨識的狀態，照樣檢查。

## 非目標

- 不檢查 `git push`。推送時才擋，內容已經 commit，無法補審；另外還要為每個分支與工作樹記錄通過的內容，並在每個專案安裝與移除 Git hook。
- 不檢查使用者自己的 commit。
- 不取代 commit 與推送前須取得授權的規則。
