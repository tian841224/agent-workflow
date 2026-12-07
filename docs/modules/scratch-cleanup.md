---
doc_type: module
covers:
  - src/scratch.ts
  - src/path-guard.ts
  - src/session-cleanup.ts
  - src/core.ts
---

# 暫存擁有權與清理

## Responsibility

`src/scratch.ts` 是 runtime、session 與測試共用的暫存建立、擁有權及刪除實作。只清理已登記的專屬範圍，不以檔案建立時間推測共用 Temp 的歸屬。

## Entrypoints

- `createScratch` 建立 `<root>/scratch/<UUID>.json` 擁有權 sidecar 與 `<UUID>/temp/`。
- `scratchEnv` 回傳繼承環境並將 `TEMP`、`TMP`、`TMPDIR` 指向該 scope 的 `temp/`。
- `reuseSessionScratch` 只重用同 root、同 owner 且未 pending／ended 的 session，回傳可信路徑；已結束或無效的 scope 配置新 UUID。
- `releaseScratch` 解除執行程序 lease；run 可立即清理，task 保留到終端狀態。
- `cleanupScratch` 只處理指定 scope；`sweepScratch` 依擁有權、程序及 task 終端狀態補清。
- `runCommand` 與 `evidence-run` 傳入子程序環境；`close-task`／`supersede` 在狀態成功寫入後清理該 task。
- `scratch-run --task-path <task> --cwd <repo> -- <command>` 執行一般測試／建置／部署指令，透過同一個 `runCommand` 管理暫存，不建立假的 evidence；無 task 時省略 task 選項，指令結束即清理。終端或暫停中的 task 不接受新指令。
- `scripts/run-tests.mjs` 管理執行批次，`tests-node/helpers/temp.mjs` 管理每個測試檔內建立的 fixture。

## Flow

建立 owner sidecar → 建立 temp → supervisor 與實際指令 PID 登記 → 子程序繼承環境 → 完成後解除 lease → 刪除資料目錄 → 刪除 sidecar。

owner sidecar 保存版本、scope UUID、種類、擁有者、選用 task 路徑、建立者 PID、supervisor／指令 PID、建立時系統 uptime、pending 與選用錯誤。資料路徑由可信 root 和 UUID 算出，不採用 caller 傳入的 temp 路徑或 owner 紀錄中的任意刪除路徑。UUID 不重用；清理期間不改寫 sidecar，各層刪除容忍其他清理器已移除同一項目，不建立可能遺留或接管競爭的 lock。原子更新暫存檔依已登記格式及死亡 writer PID 回收。

既有 scope 內的 owner.json 經相同驗證後，以排他的 hard link 建立 sidecar，再開始刪除；來源已被其他清理器移除時，不會透過晚到的 rename 重建紀錄。指令參數透過 stdin 傳給 supervisor，不寫入暫存設定檔；相對 cwd 在外層解析一次。

正常測試結束（包含斷言失敗）由 Node test `after` 清理 fixture。測試 runner 在 `finally` 清理批次，並回收已無程序使用的 run scope。task scope 在 pause／block 或 task 檔案缺失時保留，closed／superseded 後才由終端流程、指令退出後的再次檢查或後續 sweep 清除。session scope 與 task scope 各自擁有資料，session 結束不把 task 判定為結案。SessionStart 先以直接 parent PID 登記 session，再於同一時間預算內補清 state root 與另設的 scratch root，不在登記前查詢 CIM。

## Shared state

root 預設使用 `AGENT_WORKFLOW_SCRATCH_ROOT`，未設定時使用 `AGENT_WORKFLOW_STATE_ROOT` 或 `~/.agent-workflow`；顯式 root 優先。測試以 `AGENT_WORKFLOW_TEST_STATE_ROOT` 隔離 registry，runner 同時傳入 `AGENT_WORKFLOW_SCRATCH_ROOT`，並將測試的預設 state root 設在本次執行的暫存目錄內。

scope 的 owner sidecar 保留到資料目錄刪除完成；鎖定與逾時會保留 pending，後續 session start、command 或測試 runner 啟動重試。無法解析的 owner 不自動修復或接管。

## Invariants and gotchas

- 建立與刪除共用同一模組；任何寫入暫存的測試必須使用 fixture helper 或擁有等效 teardown 的明確隔離環境。
- 從 registry root 本身到 `scratch` 目錄與 scope 目錄，任何一層是符號連結時拒絕操作，避免被導向 root 以外的位置刪除。root 以上的路徑屬於系統或選定 root 的使用者，不檢查，例如 macOS 的暫存目錄位於系統連結 `/var` 之下；安裝器使用同一個檢查（`src/path-guard.ts`）。資料內的 symlink／junction 只移除連結本身，不遍歷目標。
- 刪除逐項檢查 deadline；pending 不代表 task 驗收失敗，也不會改寫 evidence。hook 的平台輸出維持既有契約。
- 活躍 PID 或無法確認的程序保守保留，不因一段時間沒有更新便視為死亡。PID 被重用時可能延後回收；確認 PID 已不存在後才補清。uptime 降低可確認重新開機，不能用系統時間變更推測程序死亡。
- spawn 前持久化 `launching`；指令 PID 成功發布後才解除。發布失敗會終止指令並等待退出；若程序在無法確認子程序 PID 的空窗中止，scope 保守保留供人工確認，不宣稱可自動清空所有異常殘留。
- session 的 parent 可能只是短命 shell；global sweep 不因 parent 死亡便回收未收到 end release 的 session。明確 end release 後的 pending 可補清；缺失的 end event 需後續同 session 結束或人工確認。
- SessionEnd 依精確 owner 尋找 registry，而非依賴可能已被修剪的 session record；先以 UUID 專屬 `.ended` marker 保存結束證明，owner 更新失敗或重複 start 留下多個 scope 時仍能補清。新 UUID 不繼承舊 marker，marker 在資料與 owner 移除後才刪除；沒有資料與 owner 的孤立 marker 也會補清。
- End proof 在獨立的第一階段寫入所有已驗證的同 owner scope，再執行有 deadline 的刪除與其他 session 掃描。第一個 scope 耗盡刪除預算時，其他 scope 的結束證明仍已保存；缺乏可信擁有權或標記寫入本身失敗時保守保留並回報錯誤。
- 暫存是一次性資源；交付成果與要保留的失敗證據必須寫到 scope 外。正式測試輸出、任務 state 與 evidence 本身不放在待刪除 temp。
- 刪除依賴同使用者權限下的非惡意檔案操作；不是抵抗其他同權限程序在檢查後替換路徑的 sandbox。

## Unverified

原生工具若繞過 runner，不會因 session-start 自動繼承其子程序環境；透過 scratch-run 執行才會自動管理。這是 AGENTS 執行規則，不是強制攔截原生工具的 sandbox。脫離已登記指令的背景工作必須另有明確資源歸屬，不能靠時間掃描或一般父子程序樹推測。

Windows 檔案鎖定、junction、程序中止、逾時重試與 CLI 任務終端狀態由行為測試驗證；使用者實際平台 session 是否觸發 hook，仍需安裝後從實機清理紀錄確認。此變更不自動安裝到使用者環境。
