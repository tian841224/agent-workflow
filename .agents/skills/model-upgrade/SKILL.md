---
name: model-upgrade
description: "使用者說「新模型」，或要因應 Claude 推出新模型檢查 Claude Code 設定是否過時時使用；查官方變更、檢查自己的設定、備份後修正，並記錄改動與否決。"
---

# 新模型上線檢查

先讀紀錄檔 `~/.claude/backups/model-upgrade/log.md`，取得上次檢查到的版本、已改項目與使用者的決定；沒有這個檔案就是第一次檢查，結束時建立。紀錄含個人設定，只存在使用者的電腦。已否決或決定維持的項目不再詢問；官方文件或檔案現況改變、使原本的理由不成立時才重提，並說明變了什麼。

## 1. 查官方資料

只採用 Anthropic 官方來源，每個結論附連結：

- 最新模型：https://platform.claude.com/docs/en/models/overview
- 停用日期：https://platform.claude.com/docs/en/about-claude/model-deprecations
- 各模型的「What's new」與「Prompting」頁：網址含版本號，從 overview 或文件搜尋找目前的頁面
- Claude Code：https://code.claude.com/docs/en/ 下的 `changelog.md`、`model-config.md`、`settings-reference.md`。網址加 `.md` 可用 `curl` 下載到 scratchpad 再搜尋

changelog 要找新模型那一版的「Changed」，確認 effort、auto-compact 等設定會不會延續到新模型。

用白話向使用者說明：跟上一代比，下提示詞要改什麼、什麼不用改。Prompting 頁有些建議只給直接呼叫 API 的程式，要分開標示哪些適用於 Claude Code。

## 2. 檢查設定（唯讀）

找四類問題：寫死的舊模型名稱、不存在的路徑、已停用或將停用的功能、互相矛盾的規則。每項附 `檔案:行號` 與證據，找不到證據就不列為問題，沒問題的範圍直接說沒問題。

| 範圍 | 位置 | 額外要看的 |
| --- | --- | --- |
| 指令檔 | `~/.claude/CLAUDE.md` 與匯入的檔案、各專案的 `CLAUDE.md` 與 `AGENTS.md` | 兩者並存時 `CLAUDE.md` 有沒有用 `@AGENTS.md` 匯入 |
| Skill | `~/.agents/skills`、`~/.claude/skills`、各專案 `.claude/skills` | 用 `git log` 的作者判斷是不是使用者自己做的 |
| 子代理 | `~/.claude/agents`、各專案 `.claude/agents` | `model`、`tools` 的值是否仍存在 |
| 設定與 hook | `~/.claude/settings.json`、各專案 `.claude/settings*.json` | 設定鍵是否在官方文件內、hook 指令的檔案是否存在、`modelSettings` 有沒有新模型、權限規則內的失效路徑與明文憑證 |
| 排程 | `list_scheduled_tasks`、`CronList`、`RemoteTrigger` 的 `list` | 雲端排程的 `model` 欄位 |
| 記憶檔 | `~/.claude/projects/*/memory` | 索引指到不存在的檔案、已移除的工具名稱、與現行 `AGENTS.md` 或實際做法衝突的規則 |
| 安裝版本 | `which -a claude` 列出的每一份，加上桌面版使用的版本 | 是否舊到不支援新模型或已使用的設定鍵 |

- 各專案的路徑取自 `~/.claude.json` 的 `projects` 鍵，略過已不存在的目錄。
- 明文憑證只回報位置與前兩個字元，不顯示完整內容。
- 別人做的 skill（plugin、`~/.claude/skills/synced`、其他作者）只列名稱，不修改。
- 路徑掃描會有誤判：skill 裡的 `docs/architecture.md` 之類多半指目標專案，記憶檔裡的絕對路徑可能在遠端主機。逐項確認再列入。

## 3. 修改

先把會動到的檔案備份到 `~/.claude/backups/model-upgrade/<日期>/`，保留相對路徑，並核對備份內容一致。

- **直接改**：單純過時的事實，例如模型名稱、路徑、日期。
- **先問再改**：會改變做事方式、刪除檔案、動到權限等安全設定、改雲端排程、安裝或移除程式。用選擇題詢問，附建議與理由，等使用者決定。

模型一律寫系列名（`opus`、`sonnet`、`haiku`、`fable`）。只接受完整模型 ID 的欄位（`modelSettings` 的鍵、雲端排程的 `model`）例外；能用不分模型的設定達成時，優先用它，下次就不必再改。

雲端排程的模型請使用者到 `https://claude.ai/code/routines/<排程 ID>` 編輯。官方沒有說明 API 部分更新會不會保留 `job_config` 內的其他欄位，整包重送又容易抄錯提示詞。改完用 `RemoteTrigger` 的 `get` 確認模型已更新、提示詞未變。

`~/.agents/` 與 `~/.claude/agents/` 內由 agent-workflow 安裝的檔案是副本，直接改會在下次安裝時被覆蓋。來源 repo 的路徑在 `~/.agent-workflow/managed-runtime.json` 的 `source`，改那裡並依該 repo 的 `AGENTS.md` 流程走。

## 4. 驗證與紀錄

- 改過的 JSON 要能解析，並比對備份，確認只有預期的差異。
- 改過的路徑與連結要實際存在。
- 在紀錄檔最上方新增一筆，以日期為標題，依序記錄：當時的最新版與備份位置、已改、使用者的決定（表格：項目、決定、重提條件）、看過且判定不用改（附理由）、待處理與未驗證項目。憑證不寫進紀錄。
- 回報三件事：改了哪些、實際測過哪些、哪些還沒驗證。
- 回報的最後提示使用者可以輸入 `/doctor prompt-audit` 再檢查一次：它會找出為舊模型寫的指令、不存在的檔案和互相矛盾的規則，只提建議、不改檔案。這個指令只開放使用者親自輸入，不要用 `claude -p` 或其他 skill 代跑。

使用者在同一個對話執行後，把發現與這次的檢查結果、紀錄檔的決定比對，只回報新的問題，再依第 3 步處理。
