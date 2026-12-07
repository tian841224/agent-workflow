---
doc_type: module
covers:
  - adapters/claude/
  - adapters/codex/
  - adapters/antigravity/
  - src/work-reminders.ts
  - src/session-cleanup.ts
  - tests-node/adapters/
---

# Platform context hooks

## Responsibility

平台 hook templates 提供語言規則與相關記憶的注入，以及 session 結束時的一次性資源清理（`src/session-cleanup.ts`）。Git 操作的使用者授權要求由 [AGENTS.md](../../AGENTS.md) 管理，安裝器不註冊自動 Git guard；Claude 另由 `permissions.ask` 讓平台在強制 push、`reset --hard`、`clean -f`、`branch -D` 等破壞性指令前跳出確認；commit、push、rebase、merge 等非破壞性指令只需使用者同意，平台不另外詢問。另有兩個一次性提醒（`src/work-reminders.ts`），避免 agent 在 session 中離開 managed workflow：未結案 task 的提醒三個平台都有，未開 task 的編輯提醒只有 Claude 與 Codex。

## Entrypoints

Claude／Codex 的 `UserPromptSubmit` 執行 `locale-context` 與 `memory-context`；Antigravity 的 `SessionStart` 提供語言規則與記憶導航（以 `systemMessage` 格式注入）。`src/installer.ts` 的 `mergeHook` 將 templates 寫入平台設定。

Claude 的 `memory-context --auto` 在記憶檢視逾期時，於 `<agent-memory>` 區塊之外附上每週提示（提示記憶檢視，並列出達升級門檻的 review 起因），記下提示時間，所以最多每 7 天一次；Codex 與 Antigravity 目前沒有這則提示，手動的 `--query` 也不附。

`task-reminder`：目前 worktree 有 `in_progress`、`paused` 或 `blocked` 的 task 時，每個 session 提醒一次（Claude／Codex 在 context 壓縮後重新提醒），列出 task 路徑與 `close-task`／`pause`／`supersede`。Claude／Codex 掛在 `UserPromptSubmit`；Antigravity 掛在 `SessionStart`，回傳 `injectSteps`（無未結案 task 時為空陣列）。

`edit-reminder`：session 工作目錄內累計修改 5 個不同的非文件檔案（`.md`、`.mdx`、`.txt`、`.rst`、`.adoc` 不算）、而且沒有未結案 task 時，提醒一次依 AGENTS.md 重新判斷 `managed_change`；context 壓縮後重新計數，達到門檻時再提醒。Claude 的 `PostToolUse` matcher 是 `Edit|Write|MultiEdit`，路徑取自 `tool_input.file_path`；Codex 的 matcher 是 `apply_patch|Edit|Write`，路徑取自 patch 的 `*** Add File:`／`*** Update File:`／`*** Delete File:`／`*** Move to:` 標頭，一次 patch 可計入多個檔案，改名時新舊路徑各算一個。Antigravity 沒有這個提醒。

兩者只注入 context，失敗一律靜默結束；沒有 session id 時不提醒。payload 的 session id、工作目錄與 `invocationNum` 由 `src/core.ts` 的 `hookSessionId`／`hookCwd`／`hookInvocationNum` 解析，各 hook 共用。

Session 清理：Claude／Codex 的 `SessionStart` 執行 `session-start`、`SessionEnd` 執行 `session-cleanup`；Antigravity 的首次 `PreInvocation` 執行 `session-start`、`Stop` 執行 `session-cleanup`。三者都走輕量的 `agent-workflow-hook.mjs`。Claude／Codex 的 `SessionStart` 在 `source` 為 `compact` 時不重設 session 起點，只移除該 session 的 locale、memory、reminder 三個暫存標記，讓下一次提交訊息重新注入核心規則、相符的記憶與提醒；edit 計數也從零重新累計。Windows 的 Codex 安裝會產生 `commandWindows`，以編碼參數保留 Node 的絕對路徑與 stdin。變更 handler 後，Codex 依自己的信任機制重新核對定義。

## Flow

`install / repair > removeOwnHooks > render platform template > merge user hooks > write settings`

安裝器以受管 runtime 的 bundle 與 hook 子命令辨識自有 handler。提示型 hook 使用受管標記，Antigravity 另使用 `agent-workflow-` key。Codex 在原有群組及 handler 位置更新相符的 hook，只追加缺少的定義，保留現有使用者 hook 的位置供 Codex 對應信任狀態。退役 handler 仍會清除，若同一群組因此有使用者 handler 改了位置，Codex 會重新要求確認。

`install / repair > ensureClaudeAskRules > settings.json permissions.ask`：把 `adapters/claude/settings.permissions.json` 的規則補進 Claude 設定，已存在的不重複，使用者自己的規則保留；新增的規則記在 `managed-runtime.json` 的 `claude_permissions.ask`。使用者手動刪掉其中一條後，下一次 repair 會補回；模板縮減時舊規則留到 uninstall 才移除。

`uninstall > removeOwnHooks > write settings`（對每個平台，先於刪除 runtime）

Uninstall 也只移除 `claude_permissions.ask` 記錄的規則。Uninstall 以同一個 `removeOwnHooks` 清除 `managed-runtime.json` 記錄的 Claude、Codex、Antigravity hook 檔，使用者自己的 hook 與設定保留；沒有自有 hook 時不寫檔。清除後 Claude／Codex 留下各事件的空陣列（例如 `"UserPromptSubmit": []`）加上使用者內容，Antigravity 移除 `agent-workflow-` 開頭的頂層 key。hook template 只從安裝來源讀取，不存在於共用 runtime。

`session-start > create owned session scratch > write sessions/<platform>-<hash>.json（起點、transcript、scratchpad、scratch） > retry registered scratch within remaining deadline`

`session-cleanup > persist exact-owner end proof and reclaim registered session scratch > clean up Claude descendants when allowed > remove own known markers and record > append logs/session-cleanup.jsonl`

- agent 程序是 hook 往上第一個非 shell 的祖先；hook 自己的祖先鏈不會被終止。
- 已終止、但父程序尚未回收的 zombie 程序算已結束，會列進 `killed`：Linux 讀 `/proc/<pid>/status`，狀態為 `Z` 而且只剩一個執行緒才算（主執行緒結束、其他執行緒仍在跑的程序同樣顯示 `Z`，但仍存活），macOS 用 `ps -o stat=`。hook 執行期間，agent 常卡在等待 hook 結束，來不及回收自己的子程序，而 `kill(pid, 0)` 對 zombie 仍會成功。
- 子孫的判定排除 Windows 的 PID 重用：子程序的建立時間早於父程序，代表它是已結束父程序的孤兒，不是真正的子孫，不終止。終止時逐一指定 PID，不用 `taskkill /T`，避免它沿著同樣過期的父子連結走到不相干的程序。
- Claude `SessionEnd` 的 reason 為 `clear`／`resume` 時 agent 仍在執行，只清暫存檔、不終止程序。Codex 保留共用 app server 的程序與暫存檔。Antigravity 永不終止程序，且 `fullyIdle: false` 時什麼都不清。
- 暫存只處理指定 registry 中擁有者完全相符的 session scratch；結束證明保存在 UUID 專屬 marker，session record 被修剪或有重複 start 時仍可清理。不掃描共用 Temp，也不直接刪 payload 宣告的任意 scratchpad。其他 session 與 task 的資料保留。Antigravity 在 `Stop`（`fullyIdle !== false`）清完 scratch 後將紀錄推進並標記 `idle: true`，下一輪 `PreInvocation` 再重設起點；各平台清理流程會修剪 12 小時未更新的 session 紀錄與過期暫存標記。完整暫存契約見 [暫存擁有權與清理](scratch-cleanup.md)。

## Shared state

平台設定保存已安裝 hooks。`managed-runtime.json` 保存 runtime 路徑與安裝紀錄。

## Invariants and gotchas

- `edit-reminder` 在每次檔案編輯都會啟動一個 node 程序，但門檻之前只讀寫 `os.tmpdir()` 的計數檔，不解析專案、不掃描 task；兩個提醒的 session 狀態都放在同一類暫存標記，由 session 清理一併處理。
- `permissions.ask` 以規則字串比對指令：`git -C <dir> reset --hard`、經 wrapper 或變數組出的指令不保證被比對到，bypassPermissions 模式是否仍跳出確認未實機驗證；行為邊界由 AGENTS.md 的硬護欄約束。
- 自動 hooks 只注入 context 與清理 session 自己的一次性資源，不承擔 task 結案判定。
- `session-start`／`session-cleanup` 一律 exit 0，失敗只寫進清理紀錄；Antigravity `Stop` 回覆 `{"decision":"stop"}`，不阻止停止。
- Codex 的 `SessionEnd` 上限是 3 秒，因此執行路徑只處理當前 session 的暫存登記、紀錄與輕量的過期標記清理，省去程序查詢與共用暫存目錄掃描。
- 用 `Start-Process`、`nohup` 脫離父程序的程式，以及 session 異常中止後遺留的程序，不在清理範圍。
- `locale-context` 在 Claude／Codex 每次提交訊息都注入用詞清單（核心規則同一個 session 只在第一次與每次壓縮後注入）；Antigravity 在 `SessionStart` 以 `systemMessage` 注入核心規則與用詞清單。
- 平台放行或 agent intent attestation 不構成使用者 Git 授權；具體要求依 AGENTS.md。
- `tests-node/adapters/parity.test.mjs` 檢查 templates 的跨平台契約；installer tests 檢查舊 guard 清除及使用者 hooks 保留。

## Unverified

隔離 install／repair 測試不證明使用者本機設定已更新，也不證明既有 session 已重新載入 hooks。Claude 桌面版封存 session 或關閉 App 時是否觸發 `SessionEnd`，官方文件沒有記載，需看 `logs/session-cleanup.jsonl` 是否有紀錄；Codex 的 3 秒上限在 Windows 上是否足夠、Antigravity 的實際 hook 行為，也只能在實機確認。Codex 實際送出的 apply_patch tool_input 形狀、Antigravity `PreInvocation` payload 的 `workspacePaths`，以及兩個平台壓縮時是否觸發帶 `source: compact` 的 `SessionStart`，測試用的是依平台 schema 建構的 payload，未在實機確認。
