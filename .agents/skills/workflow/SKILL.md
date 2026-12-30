---
name: workflow
description: "修改程式、測試、設定或 agent 指令文件時使用；涵蓋規格確認、檢查紀錄、文件同步、review、結束回報與暫停。"
---

# Workflow

結束 hook（`stop-check`）比對工作樹的基準快照。相對基準改過程式（含 `AGENTS.md`、`SKILL.md` 等 agent 指令文件與依賴／建置檔，不含純文件、版控／編輯器設定與靜態圖片）時，須符合下列其一才能結束：

- **開發完畢**：有 `pass` 的 review 紀錄（涉及資安邊界時另有 `--role security` 的 `pass`）或主對話自審的 `--skip-reason` 紀錄，且以目前的程式執行的 `agent-workflow final-check` 通過。
- **暫停**：已執行 `agent-workflow pause --reason "<理由>"`。程式再修改，或重新執行 review、final-check 後失效，只涵蓋記錄暫停的那個工作樹。

review 已 `--prepare`、尚未記錄結果，或 Claude Code 的背景 subagent、背景 `final-check` 執行中時，hook 先放行回合，此時不宣告完成。

Claude Code 與 Codex 在 agent 執行 `git commit` 前用同一組條件檢查（`review-guard`），不符合就擋下，審查或檢查進行中也擋：commit 之後審查範圍會變成空的，無法補審。使用者要求先 commit 未完成的修改，或要 commit 的是使用者自己的修改時，先單獨執行 `pause` 並寫明原因，再 commit。

## 流程

同一分支與工作樹只由一個主對話及其 subagent 開發。不同修改要並行時，各用獨立分支，工作樹放在主專案內的 `.worktrees/<名稱>/`。建立前從主專案用 `git check-ignore` 確認路徑已忽略，在目標工作樹開啟對話，修改前確認 SessionStart 已建立或沿用該工作樹的基準。核對主對話、subagent（含 reviewer）與收尾指令都指向該分支及工作樹。不用 shell 切換目錄代替在目標工作樹開啟對話：Claude Code 主對話 `cd` 到專案內的目錄後，hook 的工作目錄會跟著改變，subagent 的 `cd` 則不延續，其他平台未必相同。若 Hook 列出不同工作樹，依提示核對目標分支與路徑，在實際修改的工作樹完成審查與檢查。

整批只有純文件時依 `AGENTS.md` 直接處理，不進入以下步驟。途中需要改程式時，從那時起進入流程。

1. **規格**：小修改依 `AGENTS.md` 直接做。其餘依 [spec](../spec/SKILL.md) 列出規格與例子，已確認的沿用。`AGENTS.md` 規定須確認的修改，缺漏或實質變更一併確認後才動手。
2. **實作**：非小修改符合 [architecture](../architecture/SKILL.md) 的觸發條件時先做設計檢查。依 [testing](../testing/SKILL.md) 開發與驗證。
3. **文件**：等所有實作人員與 subagent 完成修改，依 [project-docs](../project-docs/SKILL.md) 同步受影響的規格與文件。送審到記錄結果、執行最後檢查期間，工作樹保持不變。
4. **審查**：第一次審查依下列條件擇一，之後的修正依 [修正後的審查](review.md#修正後的審查)。
   - **自審**：小修改（含對應的測試），或文件、測試、註解、文案、log 文字、格式這類不改產品行為的修改。讀 [code 檢查表](review-checklists.md#code-reviewer-檢查表) 自查，通過後記錄 `agent-workflow review-mark --skip-reason "<自審結論與測試結果>"`。
   - **獨立 review**：其他變更，以及專案要求獨立 review、含 SQL、migration、設定檔或 CI（放在 `docs/` 下也算）、觸及資安邊界或自查有疑慮時，依 [review.md](review.md)。
5. **最後的檢查**：review 全部通過後由主對話依 [testing](../testing/SKILL.md#選擇範圍) 選擇範圍，執行 `agent-workflow final-check`。通過後再追加純進度紀錄，程式未變可沿用審查與檢查結果。
6. **結束回報**：逐項核對使用者的要求與更正、已確認的例子及實際結果。從使用者或呼叫端的入口驗證關鍵情境，依 [testing](../testing/SKILL.md#沿用開發期間的結果) 判斷能否沿用，漏做的先補上。小修改在內部核對，不輸出對照。簡單任務可合併敘述。
   - 說明變更、實際執行的檢查指令與結果。沿用、重跑、擴大範圍或略過檢查時，簡述範圍、理由與依據，區分本次實跑、沿用及待驗證的項目。只有案例明細可核對時才列案例數，否則按指令說明。
   - 說明 review 結果。自審標明「自審，未經獨立 reviewer」與理由，`review-mark` 輸出的 `evidence` 是「未讀到報告」或「未驗證」時一併標明。列出驗證缺口、未完成事項與影響。

## 暫停

同一問題跨回合連續被 `stop-check` 擋下 5 次時，停止自動重試，轉人工處理。向使用者回報失敗指令與錯誤、已嘗試的處理、未完成事項和需要的協助，等待使用者決定。交接後仍須通過原本的檢查。

- 同一起因累計 3 個版本未通過，或同一份修改累計 5 個版本未通過時停止修補，依 [多次未通過](review.md#多次未通過) 和使用者重新討論方案，不必先詢問的例外也見該節。
- 使用者要求停止時立即停下。否則，自選的方法行不通時，在已授權範圍內改用可行做法，維持原定成果與驗收標準。若要改交其他成果，先取得使用者確認。
- 規格、權限、安全限制或必要環境等問題只阻礙部分工作時，先完成不受影響的部分。可安全取得等價證據時繼續驗證。
- 剩餘工作確實受阻或使用者要求停止時，依 `AGENTS.md` 執行 `pause`，回報原因與未完成事項。
- 開發完成後直接跑完檢查與 review，不為詢問是否執行或回報完成而暫停。

## 真實環境與驗證分層

涉及部署、正式環境 migration、外部服務設定、專案協作 MCP 操作（`agentic-sdlc`）或需標註真實環境驗證分層時，先讀 [real-env.md](real-env.md)。
