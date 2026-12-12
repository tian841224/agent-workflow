---
doc_type: module
description: 各平台 hook 的註冊、安裝與清理、Claude 的 permissions.ask；改 adapters 或 hook 模板前先讀
covers:
  - adapters/claude/
  - adapters/codex/
  - adapters/antigravity/
  - src/commit-context.ts
  - src/locale-hooks.ts
  - src/review-guard.ts
  - tests-node/adapters/
  - tests-node/commit-context.test.mjs
  - tests-node/locale-hooks.test.mjs
  - tests-node/review-guard.test.mjs
  - tests-node/review-brief.test.mjs
---

# Platform hooks

## Responsibility

平台 hook templates 把 runtime 接到三個平台：session 開始時建立或沿用工作樹基準（`session-start`），agent 結束時檢查是否可以結束（`stop-check`），以及在 agent 寫回覆前注入臺灣用詞清單（`locale-context`）與其他平台的原生記憶（`memory-context`），訊息提到 commit、push、PR／MR 或改寫歷史時另注入 git-commit skill（`commit-context`，Claude 與 Codex）。`stop-check` 是唯一會擋下 agent 結束的 hook，三個平台都註冊；`review-guard`（Claude 與 Codex 的 `PreToolUse`）擋下 reviewer subagent 的非唯讀呼叫，在 Claude 把主 agent 派 reviewer 的 prompt 換成系統產生的 brief，並在 Codex 主 agent 第一次編輯某目錄的程式檔案時放行並附上相關文件；`security-boundary`（Claude 的 `PostToolUse`）讀 code reviewer 回報最後一行的資安邊界判斷；`lookup-context`（Claude 的 `PostToolUse`）在 Claude 主 agent 第一次編輯某目錄的程式檔案時，於工具結果旁附上相關文件；其餘只注入 context。這些指令的行為見 [workflow runtime](workflow-runtime.md)。

`review-guard` 讓 `code-reviewer` 與 `security-reviewer` 兩種 subagent 唯讀。reviewer 的唯讀判斷只看 payload，不讀狀態檔、不取鎖、不跑 git；主 agent 其他工具呼叫維持這條快速路徑，只有「主 agent 派 reviewer」這一種呼叫（Claude）與 Codex 編輯程式檔案的提示會讀狀態：`agent_type` 不是這兩種（含缺少）、輸入讀不到或解析不了、其他平台，一律不對 reviewer 做限制。Claude 的 reviewer 只放行 `Read`、`Grep`、`Glob` 與交回報告用的 `SubagentHandback`，其餘工具輸出 `permissionDecision: "deny"`。Codex 的 reviewer 擋下 `apply_patch`、`mcp__*`、`spawn_agent`，`Bash` 只放行唯讀白名單（`git --no-pager` 加 `diff`、`show`、`log`、`blame`、`status`、`ls-files`，以及 `cat`、`ls`、`rg`、`grep`、`head`、`tail`、`wc`、`sed -n`、`find`），其他工具（例如 `view_image`）放行。reviewer 的 agent 定義檔與安裝見 [managed skill installation](managed-skill-installation.md)。

編輯時的 Lookup 提示不擋編輯，並把編輯過程式檔的 session id 記進狀態檔 `editor_sessions`（基準重建時清空），Stop 據此只擋修改過的 session（shell 指令改程式的 session 另由 `review-guard` 的 `shell_probe` 記入：Claude 的 `Bash`／`PowerShell` 與 Codex 的 shell 呼叫前記下程式指紋，下一次 hook 或 Stop 發現程式有變就把該 session 記為編輯者；每次 shell 呼叫多算一次指紋）：主 agent 的編輯工具（Claude `Edit`／`Write`／`MultiEdit`／`NotebookEdit`、Codex `apply_patch`）經 `worktreeRoot` 與工作樹狀態檔中的 `lookup_dirs` 檢查該程式目錄是否已查過；沒有時，hook 記錄這些目錄，並輸出 `additionalContext`：全部相關文件（`covers` 命中的在前，再補提到該路徑但沒有卡片的）與一行「收尾順序：review → final-check → 結束。」。Claude 由 `lookup-context` 以 `PostToolUse` 的 `hookSpecificOutput.additionalContext` 附在那次編輯的結果旁；Codex 由 `review-guard` 以 `PreToolUse` 的 `additionalContext` 在套用 patch 前附上，兩者都不輸出 `permissionDecision`。根目錄的檔案與沒有任何文件涵蓋的目錄不附訊息，但仍記錄已查過；任何錯誤都不輸出（不影響編輯）。編輯目標與 cwd 都先轉成實際路徑再比對（目標不存在時取最近存在的上層目錄），`project-doc --action Lookup` 記錄目錄時也從實際路徑解析，避免 macOS 的 `/var` 與 `/private/var` 這類 symlink 路徑造成比對失敗。用 shell 修改或 Antigravity 沒有這道提示，要自行執行 Lookup 指令。

Git 操作的使用者授權由 [AGENTS.md](../../AGENTS.md) 的規則管理，不註冊 Git guard hook。Claude 另由安裝器把破壞性 Git 指令（強制 push、`reset --hard`、`clean -f`、`branch -D` 等，Bash 與 PowerShell）寫進 `permissions.ask`，由平台跳出確認。

## Entrypoints

| 平台 | 設定檔 | SessionStart | Stop | UserPromptSubmit | PreToolUse |
|---|---|---|---|---|---|
| Claude Code | `settings.json`（`adapters/claude/settings.hooks.json`） | `session-start` | `stop-check`（逾時 30 秒） | `locale-context`、`memory-context`、`commit-context` | `review-guard`（matcher `*`）；`PostToolUse` 的 `security-boundary`（matcher `Agent\|Task`）與 `lookup-context`（matcher `Edit\|Write\|MultiEdit\|NotebookEdit`），逾時各 15 秒 |
| Codex | `hooks.json`（`adapters/codex/hooks.json`） | `session-start` | `stop-check`（逾時 15 秒） | `locale-context`、`memory-context`、`commit-context` | `review-guard`（matcher `Bash\|apply_patch\|mcp__.*\|spawn_agent`） |
| Antigravity | `config/hooks.json`（`adapters/antigravity/hooks.json`） | `session-start`、`locale-context`、`memory-context` | `stop-check`（逾時 30 秒） | 沒有這個事件 | 不註冊 |

`memory-context` 執行完整 CLI `agent-workflow.mjs`，其餘執行輕量的 `agent-workflow-hook.mjs`。payload 的 session id、工作目錄與 `invocationNum` 由 `src/core.ts` 的 `hookSessionId`／`hookCwd`／`hookInvocationNum` 解析。Antigravity 以 `injectSteps` 的 `systemMessage` 注入，`invocationNum` 不是 0 時不重複注入。

`locale-context` 讀取安裝時由 localization-tw 的 `vocabulary.md` 產生的 `runtime/localization-tw-policy.json`，注入用詞清單：Claude 與 Codex 只在每個 session 第一次提交訊息時注入，已注入的 session 以暫存目錄的標記檔記錄（`localeMarkerPath`），payload 沒有 session id 或標記檔寫不進去時每次都注入；壓縮後的 `session-start`（`source: compact`）移除標記，下一則訊息再注入一次。Claude 與 Codex 壓縮後都會送 `source: compact`（Codex 依 openai/codex commit 3ce49ef 的 `codex-rs/core/src/session/mod.rs` 查證，壓縮發生在一輪中途時，該輪剩下的部分要到下一則訊息才重新注入）；Antigravity 在 session 開始時注入一次。核心語言規則常駐 `AGENTS.md`，不由 hook 注入。

`commit-context` 依使用者訊息的關鍵字，從安裝後的 `~/.agents/skills/git-commit/` 讀取檔案全文注入：提到 commit 或提交注入 `SKILL.md`；提到 push、PR、MR、pull request、merge request、推送、推到遠端或推上去，另加 `pull-request.md`；提到 rebase、squash、reword、整理 commit 或改寫歷史，另加 `rewrite-history.md`。英文關鍵字不分大小寫、只比對完整單字，只有 PR、MR 要大寫（避免「Mr.」與一般英文的 pr）。「提交」「推送」出現在任何位置都觸發，「推上去」與同一句中（以「，。；！？」、半形的「,;!?」與換行分句，半形句點不算，避免切開 v1.2 這類版本號）「推」或「提交」之後接「到」或「上」，再接遠端、remote、origin、GitHub、GitLab 也算推送。這兩個詞也是表單與通知功能的用語（「修正表單提交」「實作通知推送」也會注入），但收緊成固定片語會漏掉「幫我提交並推送」這類常見說法，漏判時 agent 沒讀規範就寫 commit 訊息，誤判只多注入一次（每個 session 每份檔案最多一次），所以中文採寬鬆比對。注入過的檔案留在對話紀錄裡，所以每個 session 每份檔案只注入一次（標記檔 `commitMarkerPath`，之後的訊息只補還沒注入的檔案）；壓縮後的 `session-start` 移除標記，下一則訊息再注入；payload 沒有 session id 或標記檔寫不進去時每次都注入。commit 與 PR 都要使用者在訊息中授權，所以以訊息作為觸發點；授權給在較早的訊息、之後的回合才執行時不會注入，仍靠 `AGENTS.md` 的指向。沒有安裝 git-commit 時不輸出。Claude 會把背景 subagent 的完成通知當成一則訊息送進來（開頭是 `<task-notification>`），那是平台回報而不是使用者的要求，`commit-context` 與 `memory-context` 都略過這種訊息，也不記入這個 session 已注入的紀錄。Antigravity 沒有每則訊息的 hook，不註冊。

## Flow

`install / repair > renderHook（代入 Node、runtime 與 state root 路徑）> removeOwnHooks（Claude、Antigravity）> 合併使用者 hooks > 寫入平台設定`

`install / repair > ensureClaudeRules > settings.json permissions.ask／allow`：`ask` 補上 `adapters/claude/settings.permissions.json` 的規則；`allow` 補上一條只涵蓋副本目錄的 `Read(<state root>/worktrees/*/blobs/**)`（state root 在家目錄下寫成 `~/…`，否則寫成 `//` 開頭的絕對路徑），讓 Claude reviewer 在一般權限模式下讀得到 `review-mark --prepare` 的內容副本，同一 state root 下規則字串改變（例如家目錄變動）時移除舊規則。已存在的規則不重複，新增的記在 `managed-runtime.json` 的 `claude_permissions.ask`／`allow`，uninstall 只移除記錄的規則。

`uninstall > removeOwnHooks > 寫入平台設定`（每個記錄的平台；先全部解析成功，才寫入並移除受管檔案與 runtime）：只移除 agent-workflow 寫入的 hook 與記錄的 `permissions.ask`／`allow` 規則，使用者的 hook 與設定保留；沒有變化時不寫檔。

## Shared state

平台設定檔保存已安裝的 hooks；`managed-runtime.json` 保存 runtime 路徑、Node 路徑與 Claude 新增的 ask／allow 規則。

## Invariants and gotchas

- 若首次建立工作樹狀態的是 Stop、CLI 或其他非正常啟動事件，當時已有的程式變更可能包含使用者的工作。Stop 會擋下並列出待核對的路徑。先確認修改範圍，必要時以 `pause` 暫停一次，向使用者說明無法驗證的部分。下一次正常 SessionStart 會提醒核對並解除基準警示，壓縮對話不會解除。暫存基準之後的新修改仍須通過 review 與最後檢查。只有文件變更時不擋，連續擋下的上限照常適用。

- 安裝器以 runtime 的 bundle 路徑與 hook 子指令辨識自有 handler；Antigravity 另以 `agent-workflow-` 開頭的頂層 key 辨識。升級時舊版的 handler（`git-guard`、`locale-lint`、`locale-reminder`、`skill-guard`、已改名的 `review-capture`，以及 v7 的 session 起點、清理與提醒 hook）一併移除，再寫入目前的註冊。 <!-- contract-lint:allow=retired-name -->
- templates 以反斜線連接 runtime 目錄與 bundle 名稱。POSIX 的 shell 在雙引號內保留反斜線，Node 會把它當成檔名的一部分，所以 `renderHook` 在 POSIX 改用 `/`，Windows 維持 `\`。
- Codex 只在原有群組與 handler 位置更新相符的 hook，缺少的才追加，保留使用者 hook 的位置供 Codex 對應信任狀態。Codex 對新增或變更的 hook 要在 `/hooks` 重新核准後才會執行，install 在 hooks 有變化時、verify 在已安裝 Codex 時都輸出這則提醒。
- Windows 的 Codex 安裝另產生 `commandWindows`，以編碼參數保留 Node 的絕對路徑與 stdin。
- Antigravity 的 `Stop` 在取消、錯誤與預算耗盡時也會觸發，`stop-check` 只在 `terminationReason` 為 `NO_TOOL_CALL` 時檢查，其餘直接放行並重設連續擋下計數；非 0 exit code 與逾時都會放行。已查證的 Stop 輸出只有 `{"decision":"continue","reason"}` 與 `{"decision":"stop"}`，放行時能否帶訊息未知，所以要給 agent 的訊息改在下一次 `session-start`（`injectSteps`）或擋下時顯示。
- Codex 的 Stop 逾時較短，逾時視為放行；Claude Code 連續擋下 8 次後不再呼叫 Stop hook，所以 `stop-check` 自己在三個平台以同一個上限計數。
- `permissions.ask` 以規則字串比對指令：`git -C <dir> reset --hard`、經 wrapper 或變數組出的指令不保證被比對到；行為邊界由 AGENTS.md 的硬護欄約束。
- `review-guard` 的限制：只對 Claude 以 `code-reviewer`／`security-reviewer` agent 類型、Codex 以同名 agent 派出的 subagent 生效；主 agent 不用這兩種類型派 reviewer 時 hook 不套用。Claude 的 reviewer 只放行 `Read`、`Grep`、`Glob` 與 `SubagentHandback`：desktop app 實際仍在背景執行 reviewer（`run_in_background: false` 不保證前景），背景 subagent 只能經 `SubagentHandback` 交回報告，擋下它會讓審完的報告送不到主對話。Claude 的 matcher 用 `*`，由 hook 自己放行非 reviewer 的呼叫，因為沒有確認負向 matcher 的語法一定受支援。
- `review-guard` 在 Claude 的另一個行為：非 reviewer 的呼叫端以 `Agent` 或 `Task` 派 `code-reviewer`／`security-reviewer` 時，讀工作樹狀態並輸出 `permissionDecision: "allow"` 與 `updatedInput`：保留原 `tool_input` 的欄位，`run_in_background` 設為 `false`，`prompt` 換成該角色的 brief（重派得到同一份）。完整指紋在狀態鎖之外計算，鎖內只比對指紋。沒有對應目前指紋的 `review-mark --prepare`（或 prepare 後程式又改過）、或沒有該角色的 brief（security 要在 code review 通過後才 `--prepare --role security`）時改為 `deny` 並說明；狀態檔讀不到、鎖等了 5 秒仍被占用或發生其他例外時同樣改為 `deny` 並要求重試，不放行主 agent 自己寫的 prompt。只有 cwd 不在任何工作樹內時只設 `run_in_background`（沒有 review 可保護）。Agent 工具沒有指定時預設背景執行，所以要求前景，讓主 agent 在原地等結果；同一則回應派出的多個前景 subagent 仍同時執行，不失去平行。`run_in_background: false` 只是要求前景：desktop app 仍在背景執行 reviewer，主 agent 要等到完成通知才能記錄結果；等待期間結束回合時，`stop-check` 判為 review 進行中而放行（見 [workflow runtime](workflow-runtime.md)）。其他 subagent 類型與其他工具不輸出；Codex 沒有對應參數，不做。`allow` 會讓這次 Agent 呼叫略過權限詢問；Agent 工具原本通常不需要確認，但 Claude Code 對 hook allow 與使用者 `permissions.ask`／`deny` 規則的優先順序未查證，照實記錄。
- `security-boundary`（Claude 的 `PostToolUse`，matcher `Agent|Task`，只處理 `code-reviewer`）：從 `tool_input.prompt` 第一行取 brief id，從 `tool_response.content[].text` 取回報全文（payload 形狀以原型實測的 Claude PostToolUse 為準），只看回報的最後一個非空行，是「資安邊界：是」或「資安邊界：否」開頭（可帶項目符號、粗體或半形冒號；仍寫著「是／否」的範本原文、「是否涉及…」不算）才採用，存進狀態檔該 prepare 的 code brief（`security_boundary`，含依據文字）。`tool_input.prompt` 必須與目前 prepare 的 code brief 全文逐字相同、brief id 的指紋與最近一次 prepare 相符才收；回報裡沒有可用的那一行時不存；已存的是「是」時，後來的「否」不覆寫；不輸出。reviewer 在背景執行、報告經 `SubagentHandback` 交回時，Agent 的 `tool_response` 沒有報告全文，hook 讀不到這一行。hook 讀到的判斷優先；hook 沒讀到時仍接受主 agent 在 `review-mark --result pass` 帶的 `--security-boundary yes|no`（Codex 與 Antigravity 沒有這個 hook，Codex 的 hook 設定這次不改，一律走這條）；兩者衝突時以 hook 讀到的為準。
- 保留使用者同名 agent 檔時，hook 仍依 `agent_type` 套用：使用者自己的 `code-reviewer`／`security-reviewer`（包含專案層 `.claude/agents/`、`.codex/agents/` 內的同名檔）也會被限制為唯讀。安裝器遇到這種檔案時在 `notices` 明講，使用者要避免就改用別的名稱。
- `<target>/agents` 是連結時，installer 不寫入、不記錄，並在 `notices` 說明；定義檔改由連結目標管理。
- Codex 的白名單比對指令文字，不是安全邊界，也不解析 shell：指令只能由字母、數字、空白與 `_ . / : = , + - ~ #` 組成，含任何其他字元（所有引號、`$`、大括號、小括號、`@`、反斜線、`%`、`!`、重導向、管線、`;`、`&`、反引號、換行、Tab）就整條擋下，shell 因此沒有可引用、展開、串接的語法；glob（`*`、`?`）也擋，因為 repo 裡命名成選項的檔案（例如 `--output=x`、`-delete`）會被展開成參數；`^` 也擋，因為 cmd.exe 會刪掉它，讓 `--ou^tput` 變回 `--output`。PowerShell 會把單一 `-` 開頭的參數在第一個 `.` 拆開，所以選項先取 `.` 之前的部分再比對；`cat`、`ls` 在 PowerShell 是別名，`-ErrorAction Inquire` 這類會跳出詢問、可經 Suspend 進入巢狀提示字元的參數一律擋。通過後依空白切 word 套用規則：指令只能是 `git`、`cat`、`ls`、`rg`、`grep`、`head`、`tail`、`wc`、`sed`、`find`；`git` 必須寫成 `git --no-pager <diff|show|log|blame|status|ls-files>`，避免 PTY 下開 pager 後用 `!cmd` 執行 `write_stdin` 不經 hook 的指令，其他 git 全域選項（`-C`、`-c`）一律拒絕；`git` 的 `--output`、`--ext-diff`（含可縮寫的前綴）、`rg` 的 `--pre`、`find` 的 `-exec`、`-delete` 等寫入或執行選項也擋；`sed` 只接受 `sed -n <行號>p`、`sed -n <行號>,<行號>p` 加檔案。
- brief 列出的副本路徑一律用正斜線，Windows 上 Codex reviewer 才能用白名單內的指令讀取；家目錄路徑含空白時（例如 `C:/Users/John Doe`），因為指令不能加引號，Codex reviewer 仍讀不到副本，該檔的比對點視為無從比對，reviewer 讀目前的檔案。
- `git --no-pager status` 會更新 `.git/index` 的快取（不改內容）；本機或全域 git 設定（`diff.external`、`textconv`、`core.fsmonitor`）可以讓白名單內的 git 指令執行外部程式。這兩件事主代理自己跑 git 時同樣會發生，reviewer 沒有因此多拿到權限。
- `tests-node/adapters/parity.test.mjs` 檢查 templates 的跨平台契約與沒有已移除的 hook；installer tests 檢查舊 handler（含 `review-capture`）清除、新 hook 寫入及使用者 hooks 保留。 <!-- contract-lint:allow=retired-name -->

## Unverified

隔離的 install／repair 測試不證明使用者本機設定已更新，也不證明既有 session 已重新載入 hooks。Codex 的 Stop hook 能擋下 agent 是依原始碼查證；`review-guard` 假設的 Codex PreToolUse payload 欄位（`agent_type`、`tool_name`、`tool_input.command`）與工具名稱（`Bash`、`apply_patch`、`mcp__<server>__<tool>`、`spawn_agent`）出自 openai/codex 原始碼 main 分支 commit a288a05 的 `codex-rs/core/src/tools/hook_names.rs`、`codex-rs/core/src/hook_runtime.rs`、`codex-rs/core/src/tools/handlers/apply_patch.rs`，尚未在實際 Codex 執行中驗證；Claude 與 Codex 壓縮時觸發帶 `source: compact` 的 `SessionStart` 是依文件與原始碼，未在實機確認；Antigravity `Stop` payload 的實際欄位，需在實機確認。
