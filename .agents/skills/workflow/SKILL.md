---
name: workflow
description: "修改程式、測試、設定或 agent 指令文件時使用；涵蓋規格確認、檢查紀錄、文件同步、review、結束回報與暫停。"
---

# Workflow

結束 hook（`stop-check`）比對工作樹的基準快照：session 開始時建立，有未完成的變更時沿用舊基準，開發完畢放行後推進到目前狀態。相對基準改過程式時，只有符合下列其一才能結束：

- **開發完畢**：以目前的程式，至少 1 筆 `check-run` 通過，且跑過的每個檢查最近一次都通過；本次改過的專案文件格式正確；有結果為 `pass` 的 review 紀錄，或（僅限純非邏輯變更）略過理由。
- **暫停**：已執行 `agent-workflow pause --reason "<理由>"`。

「程式」指純文件（`.md`、`.mdx`、`.txt`、`.rst`、`.adoc`）、版控與編輯器設定檔、靜態圖片以外的所有檔案。下列也算程式：`AGENTS.md`、`AGENTS.override.md`、`CLAUDE.md`、`CLAUDE.local.md`、`GEMINI.md`、`SKILL.md`（不分大小寫）、skill 目錄（含有任何大小寫的 `SKILL.md`）內的 `.md`、`.claude/`、`.codex/`、`.gemini/`、`.agents/`、`.agent/` 底下的 `.md`，以及 `CMakeLists.txt`、`requirements*.txt`、`constraints*.txt` 與 `requirements/` 目錄內的 `.txt`。被擋下時，輸出會列出缺少的項目與補救指令。同一組缺少項目連續擋下 8 次後，hook 放行這一次並列出仍缺的項目，結束回報要告知使用者哪些未完成；基準不推進，下次結束照常檢查。

## 流程

1. **規格確認**
   - 小修改（定義見 `AGENTS.md`）：意圖明確且沒有假設時直接做；有歧義或假設時，用一句「改完後會變成什麼」請使用者確認。
   - 非小修改：依 [spec](../spec/SKILL.md) 寫規格與具體例子，取得使用者明確確認後才動手，確認前只做唯讀探索；確認後立刻建立[開發紀錄](#開發紀錄)。
   - 確認後規格有實質變更（行為、範圍、對外契約、具體例子）時，先更新開發紀錄並重新取得確認。
2. **實作與測試**：依 [testing](../testing/SKILL.md)；新增檔案、模組或依賴，修改已經很大的檔案，或要改的地方有規範條目時，先依 [architecture](../architecture/SKILL.md) 做設計檢查。
3. **檢查**：`agent-workflow check-run [--cwd <目錄>] -- <指令>` 執行對應的測試，以及專案有的 lint、格式、型別、依賴方向、secret scanning 與相依套件弱點檢查。程式記錄 exit code 與程式碼指紋，之後再改程式就要重跑。指令執行前後的指紋不同（例如 formatter 改寫了檔案）時這次結果不算數，輸出會列出執行期間被改寫的檔案，再跑一次同一個指令。每次執行都會改寫的產出檔（例如 coverage、junit 報告、log）重跑也不會穩定，要加進 `.gitignore`，或告知使用者。除錯期間可以直接跑原生指令取得快速回饋，收尾再用 `check-run` 記錄。
   - 專案沒有任何可執行的檢查：`check-run --none --reason "<理由>"`，只在還沒跑過任何檢查時算數。
   - 打錯或已不適用的指令：`check-run --withdraw --reason "<理由>" -- <原指令>`，`--cwd` 與指令要和原本的紀錄一致。因程式錯誤而失敗的檢查要修到通過，不能撤回。
4. **文件同步**：review 前依 [project-docs](../project-docs/SKILL.md) 更新涵蓋改動路徑的文件，reviewer 會核對。格式檢查由結束 hook 自動執行。
5. **Review**：依 [review.md](review.md)。`review-mark --result` 只接受最近一次 `--prepare` 之後沒有再改過程式與文件的狀態；`--prepare` 之後改了任何東西，就重新 `--prepare` 並把新的範圍交給 reviewer。
6. **結束回報**：固定包含下列 5 項，沒有內容的項目寫「無」：
   1. 改了什麼
   2. 跑了哪些檢查指令與結果
   3. review 結果；略過時寫明理由；不是由獨立 agent 執行時標明
   4. 驗證缺口：無法自動驗證、需要使用者確認的項目
   5. 暫停時：暫停的原因

## 開發紀錄

非小修改在規格確認後建立，用來在 context 壓縮或換 session 後找回原始需求與確認過的具體例子。

- 位置：session 開始時印出的開發紀錄目錄（`~/.agent-workflow/projects/<project_id>/records/<slug>.md`），不放進專案 repo。
- 開頭的 frontmatter 是唯一的固定格式，session 開始時依它列出進行中的紀錄：

  ```markdown
  ---
  title: <標題>
  status: in_progress
  ---
  ```

  結束回報後改成 `status: done`。
- 內容自由撰寫，建議包含：使用者原始需求原文、Goal 與 Scope（具體例子、假設、非目標）、設計（需要時）、進度、每輪 review 的摘要與 anchors。
- 影響後續開發的決定寫進專案的 `docs/decisions/`（依 project-docs），開發紀錄只放連結。
- session 開始時列出進行中的紀錄，或提示有未完成檢查與 review 的變更時，先讀對應的紀錄再繼續。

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
