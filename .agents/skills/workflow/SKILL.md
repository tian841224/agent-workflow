---
name: workflow
description: "修改程式、測試、設定或 agent 指令文件時使用；涵蓋規格確認、檢查紀錄、文件同步、review、結束回報與暫停。"
---

# Workflow

結束 hook（`stop-check`）比對工作樹的基準快照。相對基準改過程式時，只有符合下列其一才能結束：

- **開發完畢**：有結果為 `pass` 的 review 紀錄（code reviewer 判斷涉及資安邊界時，另有 `--role security` 的 `pass`），或（僅限純非邏輯變更）略過理由；review 通過後，以目前的程式執行的 `agent-workflow final-check` 通過。
- **暫停**：已執行 `agent-workflow pause --reason "<理由>"`。

兩者都不符合、但缺少的 review 都已經在目前的程式與文件上 `--prepare`、還沒記錄結果時，hook 判為 review 進行中而放行這次結束：等 reviewer 回報時可以結束回合，但不宣告完成。

「程式」指純文件（`.md`、`.mdx`、`.txt`、`.rst`、`.adoc`）、版控與編輯器設定檔、靜態圖片以外的所有檔案；`AGENTS.md` 開頭列的 agent 指令文件，以及 `CMakeLists.txt`、`requirements*.txt` 這類依賴與建置檔也算。被擋下時，輸出會列出缺少的項目與補救指令。同一組缺少項目連續擋下 8 次後 hook 放行這一次，結束回報要告知使用者哪些未完成。

## 流程

1. **規格確認**：依 [spec](../spec/SKILL.md) 判斷要不要規格與確認；確認後規格有實質變更時，先更新規格並重新取得確認。
2. **實作與測試**：依 [testing](../testing/SKILL.md) 的測試流程；新增檔案、模組或依賴，修改已經很大的檔案，或要改的地方有規範條目時，先依 [architecture](../architecture/SKILL.md) 做設計檢查。
3. **文件同步**：review 前依 [project-docs](../project-docs/SKILL.md) 更新涵蓋改動路徑的文件，reviewer 會核對。
4. **Review**：依 [review.md](review.md)。
5. **最後的檢查**：review 全部通過後依 [testing](../testing/SKILL.md) 執行 `agent-workflow final-check --command "<專案完整的檢查>"`；失敗時修正、對修正做 delta review 後重跑。
6. **結束回報**：固定包含第 1～4 項，沒有內容的項目寫「無」；第 5 項只在暫停時寫：
   1. 改了什麼
   2. 跑了哪些檢查指令與結果
   3. review 結果；略過時寫明理由；不是由獨立 agent 執行時標明
   4. 驗證缺口：無法自動驗證、需要使用者確認的項目
   5. 暫停時：暫停的原因

## 暫停

`pause` 只對下一次結束有效，用過即失效；繼續開發後要再停，就再執行一次。理由寫進結束回報第 5 項。

- 合法理由：開發中途發現規格缺口或需要使用者決策；卡在缺少的環境、權限或憑證；使用者要求先停。理由寫出目前未完成的狀態，例如哪個檢查仍失敗。
- 不合法理由：詢問要不要跑檢查或 review、回報已完成。開發已完畢時跑完檢查與 review 再結束，不宣告暫停。

## 真實環境

任務本身要碰真實環境（部署、正式環境 migration、provisioning、外部服務設定）時，agent 不執行，只準備指令、步驟、預期結果、讀回確認的方式與回復方式交給使用者。

結束回報的驗證缺口列出本機驗證到哪一層、哪幾層要由使用者在真實環境確認。每一層只證明它自己：

| 層 | 證明 | 不證明 |
|---|---|---|
| 設定或 schema 解析 | 語法與宣告的設定 | 執行時是否載入與生效 |
| mock 或 fixture 測試 | mock 契約與本機處理 | 真實的認證或外部服務行為 |
| build、安裝或行程啟動 | 產物建立、行程啟動 | 健康狀態、migration 狀態、功能可用 |
| 本機 runtime 冒煙測試 | 測試過的本機環境中的行為 | 遠端部署或正式環境狀態 |
