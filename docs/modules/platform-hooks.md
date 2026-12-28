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
  - tests-node/commit-check.test.mjs
  - tests-node/commit-context.test.mjs
  - tests-node/locale-hooks.test.mjs
  - tests-node/review-guard.test.mjs
  - tests-node/review-brief.test.mjs
  - tests-node/tool-paths.test.mjs
---

# Platform hooks

## Responsibility

平台 hook templates 把 runtime 接到三個平台：session 開始時由單一 `session-start` 行程建立或沿用工作樹基準，並一併注入臺灣用詞清單（Antigravity 另合併注入其他平台的原生記憶）；agent 結束時由 `stop-check` 檢查是否可以結束（三個平台都註冊，唯一會擋下結束的 hook）；Claude 與 Codex 的 `UserPromptSubmit` 則由單一 `prompt-context` 行程注入其他平台的原生記憶，並依 Git 請求注入 `git-commit` 規範或簡短提示。`stop-check` 是唯一會擋下 agent 結束的 hook，三個平台都註冊；`review-guard`（Claude 與 Codex 的 `PreToolUse`）擋下 reviewer subagent 的非唯讀呼叫（並略過已知編輯者的 `shell_probe` 追蹤），在 agent（含一般 subagent）執行 `git commit` 前檢查審查與最後檢查是否完成，在 Claude 把主 agent 派 reviewer 的 prompt 換成系統產生的 brief，並在 Codex 主 agent 第一次編輯某個程式檔案時放行並附上相關文件；`security-boundary`（Claude 的 `PostToolUse` 與 `SubagentStop`）記下派出的 reviewer，並讀取以文字返回或結束時留下的報告；`lookup-context`（Claude 的 `PostToolUse`）在 Claude 主 agent 第一次編輯某個程式檔案時，於工具結果旁附上相關文件；其餘只注入 context。這些指令的行為見 [workflow runtime](workflow-runtime.md)。

`review-guard` 讓 `code-reviewer` 與 `security-reviewer` 兩種 subagent 唯讀。reviewer 的唯讀判斷只看 payload，不讀狀態檔、不取鎖、不跑 git；只有 Claude 的 reviewer 呼叫 `SubagentHandback` 時，另讀寫狀態檔記錄報告的最後一行，失敗也不擋交回。非 reviewer 呼叫會定位工作樹、讀取現有狀態以結算 shell 變更，另依工具處理派工與編輯提示。`agent_type` 不是這兩種（含缺少）、輸入讀不到或解析不了、其他平台，一律不對 reviewer 做限制。Claude 的 reviewer 只放行 `Read`、`Grep`、`Glob` 與交回報告用的 `SubagentHandback`，其餘工具輸出 `permissionDecision: "deny"`。Codex 的 reviewer 擋下 `apply_patch`、`mcp__*`、`spawn_agent`，`Bash` 只放行唯讀白名單（`git --no-pager` 加 `diff`、`show`、`log`、`blame`、`status`、`ls-files`，以及 `Get-Content -LiteralPath`、`cat`、`ls`、`rg`、`grep`、`head`、`tail`、`wc`、`sed -n`、`find`），其他工具（例如 `view_image`）放行。reviewer 的 agent 定義檔與安裝見 [managed skill installation](managed-skill-installation.md)。

Claude 和 Codex 的 `PreToolUse` 收到明確的編輯目標時，依 `git worktree list --porcelain -z` 比對同一 Git 儲存庫內已登記的工作樹。以實際路徑所在的最深一層為準，包含尚未建立的檔案及搬移目的地。刪除連結或從連結搬移時，依實際父目錄判斷該連結屬於哪個工作樹。寫入時也檢查連結指向的位置，包括目的檔案尚未建立的連結。這時使用者還沒核准，所以工具指定的路徑由 `namedPath` 逐一跟進連結：遇到 Windows 的網路路徑（包括連結指過去的），只有和對話所在目錄同一個共用位置才開啟，其他只以路徑文字比對，不連線到對方主機。使用者自己對應到網路的磁碟機代號（例如 `Z:\`）視為本機。登記在其他共用位置的工作樹要用登記的路徑指定才認得出來。若來源與目標工作樹不同，拒絕本次編輯，列出各自的路徑和分支，請使用者在目標工作樹開啟對話。

編輯提示與修改歸屬分別記錄。Claude 的 `Edit`、`Write`、`MultiEdit`、`NotebookEdit` 在執行後，Codex 的 `apply_patch` 在套用前，以實際工作樹內的程式檔路徑搜尋文件，包含根目錄檔案及搬移目的地。多檔合併查詢，先列 `covers` 命中，再補沒有卡片但提到該路徑的文件。同一基準下，已查檔案和已提示文件以 session 分開記錄，壓縮時清除該 session 的紀錄。沒有新文件時不輸出，有新文件時僅附 `additionalContext`，查詢失敗不擋編輯。`docs/` 是連到其他網路共用位置的連結時不查詢。使用 shell 編輯或在 Antigravity 上仍須執行 Lookup。

編輯工具會把修改者記入 `editor_sessions`，即使沒有新文件也要記錄。未列為修改者的 session 在 Claude 的 `Bash`、`PowerShell` 或 Codex 的 shell 呼叫前留下 `shell_probe`。下一次非 reviewer 工具呼叫或 Stop 若發現程式指紋不同，就把上次執行 shell 的 session 記為修改者。連續 shell 呼叫在同一把鎖內共用當次指紋，Stop 沿用當次檢查的程式指紋。Codex 編輯提示沿用當次查出的工作樹根目錄。跨次呼叫不沿用掃描結果。

Shell 工具提供 `tool_input.workdir` 或 `tool_input.cwd` 時，依該目錄所屬的已登記工作樹追蹤變更，目錄的解析方式和編輯目標相同。Stop 若在另一個工作樹觸發，只核對有本對話明確修改紀錄或同一對話 Shell 指紋改變的工作樹。發現未完成項目時列出每一個工作樹的分支與路徑，沿用五次交接規則。暫停只涵蓋記錄它的工作樹：目前工作樹的暫停不放行其他工作樹，其他工作樹的有效暫停在這裡採用。該處已由自審完成、review 進行中，或 review 已齊而 Claude 的 `final-check` 在背景執行時也不擋。放行時附說明，暫停與自審的理由對每個 session 只顯示一次。若 HEAD 已移動，依該工作樹重建基準時仍須追蹤的程式檔判斷，捨棄舊的審查紀錄與等待中的 review，保留暫停。Shell 在執行前將程式變更的逐檔摘要存入 `shell_probe.file_digests`，部分提交後只比對留下的檔案。只有其他工作樹未完成時，提示的 `pause` 指令要以 `--cwd` 指定該工作樹，不提示在目前目錄執行。若目前工作樹沒有本對話的明確修改紀錄（僅有 `*` 也不算），跨工作樹提醒不列出該修改者的檔案或暫停理由，也不使用其暫停。只讀其他工作樹的紀錄，不改動其暫停、不推進其基準。未提供對話 ID、只有 `*`、目錄未登記或指令自行切換目錄且工具沒有提供實際路徑時，無法據此認定跨工作樹修改。

Claude 的 `Bash`、`PowerShell` 與 Codex 的 shell 呼叫含有 `git commit` 時，`review-guard` 找出要 commit 的工作樹，用和 `stop-check` 相同的條件判斷，未完成就輸出 `permissionDecision: "deny"`，列出缺少的項目與補救指令（條件見 [workflow runtime](workflow-runtime.md)）。辨識方式是切出指令文字中的每個簡單指令：引號內的文字、heredoc 與 PowerShell here-string 的內容不算指令。目錄依 `tool_input.workdir`／`cwd`、同一指令中先前的 `cd` 類指令與 `git -C` 決定，能讀懂同一指令內設定的變數與環境變數，離開括號或 `popd` 時還原。要由 shell 執行後才知道的目錄（例如 `mktemp -d`、`cd -`）多半是暫時的 repo，不檢查。

這時使用者還沒核准指令，所以只依路徑文字往上找有狀態檔的工作樹（`recordedWorktree`），找不到就不檢查，也不開啟該目錄。中間有連結、目錄還不存在，或另有自己的 `.git` 時，不算上層工作樹的一部分。工作樹以真實路徑記錄，用別名、連結或 Windows 短檔名指到的目錄因此不檢查；對話所在的目錄會先解析成真實路徑，不受影響。判斷出錯時放行，以 `systemMessage` 顯示原因。

Git 操作的使用者授權由 [AGENTS.md](../../AGENTS.md) 的規則管理，commit 前檢查只看工作是否完成，不判斷授權，也不另外註冊 Git guard hook。Claude 另由安裝器把破壞性 Git 指令（強制 push、`reset --hard`、`clean -f`、`branch -D` 等，Bash 與 PowerShell）寫進 `permissions.ask`，由平台跳出確認。

## Entrypoints

| 平台 | 設定檔 | SessionStart | Stop | UserPromptSubmit | PreToolUse |
|---|---|---|---|---|---|
| Claude Code | `settings.json`（`adapters/claude/settings.hooks.json`） | `session-start` | `stop-check`（逾時 30 秒） | `prompt-context` | `review-guard`（matcher `*`）；`PostToolUse` 的 `security-boundary`（matcher `Agent\|Task`）與 `lookup-context`（matcher `Edit\|Write\|MultiEdit\|NotebookEdit`），以及 `SubagentStop` 的 `security-boundary`（matcher `code-reviewer\|security-reviewer`），逾時各 15 秒 |
| Codex | `hooks.json`（`adapters/codex/hooks.json`） | `session-start` | `stop-check`（逾時 15 秒） | `prompt-context` | `review-guard`（matcher `Bash\|apply_patch\|mcp__.*\|spawn_agent`） |
| Antigravity | `config/hooks.json`（`adapters/antigravity/hooks.json`） | `session-start` | `stop-check`（逾時 30 秒） | 沒有這個事件 | 不註冊 |

所有平台註冊的 hook 都執行輕量的 `agent-workflow-hook.mjs`（含合併後的 `session-start` 與 `prompt-context`）。payload 的 session id、工作目錄與 `invocationNum` 由 `src/core.ts` 的 `hookSessionId`／`hookCwd`／`hookInvocationNum` 解析。Antigravity 以 `injectSteps` 的 `systemMessage` 注入，`invocationNum` 不是 0 時不重複注入。

臺灣用詞清單讀取安裝時由 localization-tw 的 `vocabulary.md` 產生的 `runtime/localization-tw-policy.json`，於三個平台的 `session-start`（包含 Claude 與 Codex 壓縮後的 `source: compact`）一併注入，核心語言規則常駐 `AGENTS.md`，不由 hook 重複注入；獨立的 `locale-context`、`commit-context` 指令仍保留於 bundle 以維持直接呼叫相容性。

`prompt-context` 合併記憶注入與 `commit-context`。Claude、Codex 依訊息分句比對常見操作與撰寫請求。提交或推送讀取安裝後的 `~/.agents/skills/git-commit/SKILL.md`，建立或撰寫 PR／MR 另讀 `pull-request.md`，改寫歷史另讀 `rewrite-history.md`。只提到關鍵字而未命中請求時（例如「修正表單提交」「只分析 PR 42」），只提醒需要時讀取規範，不記入已注入的檔案。比對結果不代表授權。英文縮寫 PR、MR 限大寫。

同一 session 每份全文只注入一次。壓縮時 `session-start` 清除標記，之後可重新注入。沒有 session ID 或無法寫入標記時，符合條件就注入。未安裝 git-commit 時不附 Git 規範或提示。背景工作完成的 `<task-notification>`、subagent 交回報告的 `<agent-message>`，以及 desktop app 的 `<ci-monitor-event>` 與 `<side-sessions-event>`，略過記憶及 Git 注入。訊息開頭由 app 附上的 `<system-reminder>` 不參與比對。Antigravity 僅在 `session-start` 注入跨平台記憶。

## Flow

`install / repair > renderHook（代入 Node、runtime 與 state root 路徑）> removeOwnHooks（Claude、Antigravity）> 合併使用者 hooks > 寫入平台設定`

`install / repair > ensureClaudeRules > settings.json permissions.ask／allow`：`ask` 補上 `adapters/claude/settings.permissions.json` 的規則；`allow` 補上一條只涵蓋副本目錄的 `Read(<state root>/worktrees/*/blobs/**)`（state root 在家目錄下寫成 `~/…`，否則寫成 `//` 開頭的絕對路徑），讓 Claude reviewer 在一般權限模式下讀得到 `review-mark --prepare` 的內容副本，同一 state root 下規則字串改變（例如家目錄變動）時移除舊規則。已存在的規則不重複，新增的記在 `managed-runtime.json` 的 `claude_permissions.ask`／`allow`，uninstall 只移除記錄的規則。

`uninstall > removeOwnHooks > 寫入平台設定`（每個記錄的平台；先全部解析成功，才寫入並移除受管檔案與 runtime）：只移除 agent-workflow 寫入的 hook 與記錄的 `permissions.ask`／`allow` 規則，使用者的 hook 與設定保留；沒有變化時不寫檔。

## Shared state

平台設定檔保存已安裝的 hooks；`managed-runtime.json` 保存 runtime 路徑、Node 路徑與 Claude 新增的 ask／allow 規則。

## Invariants and gotchas

- 若首次建立工作樹狀態的是 Stop、CLI 或其他非正常啟動事件，當時已有的程式變更可能包含使用者的工作。Stop 會擋下並列出待核對的路徑。先確認修改範圍，必要時以 `pause` 暫停，向使用者說明無法驗證的部分。下一次正常 SessionStart 會提醒核對並解除基準警示，壓縮對話不會解除。暫存基準之後的新修改仍須通過 review 與最後檢查。只有文件變更時不擋，連續擋下的上限照常適用。

- 安裝器以 runtime 的 bundle 路徑與 hook 子指令辨識自有 handler；Antigravity 另以 `agent-workflow-` 開頭的頂層 key 辨識。升級時舊版的 handler（`git-guard`、`locale-lint`、`locale-reminder`、`skill-guard`、已改名的 `review-capture`，以及 v7 的 session 起點、清理與提醒 hook）一併移除，再寫入目前的註冊。 <!-- contract-lint:allow=retired-name -->
- commit 前檢查擋不到腳本或其他程式間接執行的 `git commit`，也看不到同一個指令中先改檔再 commit 的修改。Bash 引號內的命令替換（例如 `out="$(git commit -m x)"`）當成文字，不會辨識；PowerShell 的 `$out = git commit -m x` 等號兩側有空白時可以辨識。目標工作樹沒有狀態檔時不檢查。Codex 的 `PreToolUse` 輸出接受 `systemMessage` 是依 openai/codex 原始碼的 `codex-rs/hooks/src/schema.rs`，未在實機確認。
- templates 以反斜線連接 runtime 目錄與 bundle 名稱。POSIX 的 shell 在雙引號內保留反斜線，Node 會把它當成檔名的一部分，所以 `renderHook` 在 POSIX 改用 `/`，Windows 維持 `\`。
- Codex 只在原有群組與 handler 位置更新相符的 hook，缺少的才追加，保留使用者 hook 的位置供 Codex 對應信任狀態。Codex 對新增或變更的 hook 要在 `/hooks` 重新核准後才會執行，install 在 hooks 有變化時、verify 在已安裝 Codex 時都輸出這則提醒。重裝時 Node 仍是 `managed-runtime.json` 記錄的同一個路徑（Windows 不分大小寫）就沿用記錄的寫法，避免只因大小寫不同而要重新核准。
- Windows 的 Codex 安裝另產生 `commandWindows`，以編碼參數保留 Node 的絕對路徑與 stdin。
- Antigravity 的 `Stop` 在取消、錯誤與預算耗盡時也會觸發，`stop-check` 只在 `terminationReason` 為 `NO_TOOL_CALL` 時檢查，其餘直接放行並重設連續擋下計數；非 0 exit code 與逾時都會放行。已查證的 Stop 輸出只有 `{"decision":"continue","reason"}` 與 `{"decision":"stop"}`，放行時能否帶訊息未知，所以要給 agent 的訊息改在下一次 `session-start`（`injectSteps`）或擋下時顯示。
- Codex 的 Stop 逾時較短，逾時視為放行。三個平台都在同一問題連續第 5 次擋下時要求停止重試並回報使用者。Antigravity 在允許結束時無法帶出訊息，因此要在第 5 次擋下時就送出交接指示。
- `permissions.ask` 以規則字串比對指令：`git -C <dir> reset --hard`、經 wrapper 或變數組出的指令不保證被比對到；行為邊界由 AGENTS.md 的硬護欄約束。
- `review-guard` 對 reviewer 的限制：只對 Claude 以 `code-reviewer`／`security-reviewer` agent 類型、Codex 以同名 agent 派出的 subagent 生效；主 agent 不用這兩種類型派 reviewer 時 hook 不套用。Claude 的 reviewer 只放行 `Read`、`Grep`、`Glob` 與 `SubagentHandback`：Claude Code 只在 auto mode 提供 `SubagentHandback`，有這個工具的 reviewer 靠它交回報告，擋下它會讓審完的報告送不到主對話。Claude 的 matcher 用 `*`，由 hook 自己放行非 reviewer 的呼叫，因為沒有確認負向 matcher 的語法一定受支援。
- `review-guard` 在 Claude 的另一個行為：非 reviewer 的呼叫端以 `Agent` 或 `Task` 派 `code-reviewer`／`security-reviewer` 時，讀工作樹狀態並輸出 `permissionDecision: "allow"` 與 `updatedInput`：保留原 `tool_input` 的欄位，`run_in_background` 設為 `false`，`prompt` 換成該角色的 brief（結果記錄前重派得到同一份）。完整指紋在狀態鎖之外計算，鎖內只比對指紋。沒有對應目前指紋的 `review-mark --prepare`（或 prepare 後程式又改過）、沒有該角色的 brief，或那份 brief 已記錄過結果時改為 `deny` 並說明；狀態檔讀不到、鎖等了 5 秒仍被占用或發生其他例外時同樣改為 `deny` 並要求重試，不放行主 agent 自己寫的 prompt。只有 cwd 不在任何工作樹內時只設 `run_in_background`（沒有 review 可保護）。Agent 工具沒有指定時預設背景執行，所以要求前景，讓主 agent 在原地等結果；同一則回應派出的多個前景 subagent 仍同時執行，不失去平行。`run_in_background: false` 只是要求前景：desktop app 仍在背景執行 reviewer，主 agent 要等到完成通知才能記錄結果；等待期間結束回合時，`stop-check` 判為 review 進行中而放行（見 [workflow runtime](workflow-runtime.md)）。其他 subagent 類型與其他工具不輸出；Codex 沒有對應參數，不做。`allow` 會讓這次 Agent 呼叫略過權限詢問；Agent 工具原本通常不需要確認，但 Claude Code 對 hook allow 與使用者 `permissions.ask`／`deny` 規則的優先順序未查證，照實記錄。
- Claude 讀回 reviewer 報告的三個時機：`PostToolUse`（`security-boundary`，matcher `Agent|Task`）取得 `tool_response` 的 agent id 與前景返回的文字；reviewer 自己呼叫 `SubagentHandback` 時（`PreToolUse`，`review-guard`）讀 `tool_input.message`；reviewer 結束時（`SubagentStop`，`security-boundary`）讀 `last_assistant_message`。沒有 `SubagentHandback` 的背景 reviewer（例如 `bypassPermissions`）直接以文字結束，報告只在最後一個時機讀得到。交回報告之後的 `last_assistant_message` 可能只剩一句收尾，所以已用 `SubagentHandback` 交回的 reviewer 不再讀它。三者以 agent id 對應到同一份 brief，`tool_input.prompt` 必須與該 brief 逐字相同才算這次派工。讀取與採用規則見 [workflow runtime](workflow-runtime.md)。Codex 與 Antigravity 沒有對應的 hook，由主 agent 照回報填寫判斷。
- 保留使用者同名 agent 檔時，hook 仍依 `agent_type` 套用：使用者自己的 `code-reviewer`／`security-reviewer`（包含專案層 `.claude/agents/`、`.codex/agents/` 內的同名檔）也會被限制為唯讀。安裝器遇到這種檔案時在 `notices` 明講，使用者要避免就改用別的名稱。
- `<target>/agents` 是連結時，installer 不寫入、不記錄，並在 `notices` 說明；定義檔改由連結目標管理。
- Codex reviewer 可用 `rg -n "func.*CreateTicket" src`。搜尋式前限 `-n`、`-i`、`-s`、`-S`、`-w`、`-x`、對應長選項或短選項組合，也可用 `-A`、`-B`、`-C` 各接一個非負整數顯示前後文。最後可另加 `-e` 或 `--regexp` 緊接搜尋式。用成對單引號或雙引號包住單一搜尋式，首字限字母、數字、`_`、`.`，之後可再用 `*`、`+`、`-`。雙引號內另可用開頭的 `^`，例如 `rg -n -A 30 -e "^diff" file.patch`。用 `rg -n "^" file.patch` 列出每行及行號。cmd.exe 使用雙引號。後面只能接不以 `-` 開頭的一般路徑，路徑不接受萬用字元。
- Windows 可用 `Get-Content -LiteralPath src/a.ts`，路徑後可加 `-TotalCount 30` 或 `-Tail 30`。只接受一個以 `/` 分隔的相對或磁碟機絕對路徑，行數為正整數。
- Codex 的白名單比對指令文字，不解析 shell，也不提供沙箱。除上述 `rg` 形式外，指令只能由字母、數字、空白與 `_ . / : = , + - ~ #` 組成，含任何其他字元（所有引號、`$`、大括號、小括號、`@`、反斜線、`%`、`!`、重導向、管線、`;`、`&`、反引號、換行、Tab）就整條擋下，shell 因此沒有可引用、展開、串接的語法；glob（`*`、`?`）也擋，因為 repo 裡命名成選項的檔案（例如 `--output=x`、`-delete`）會被展開成參數；`rg` 雙引號搜尋式開頭以外的 `^` 也擋，因為 cmd.exe 會刪掉它，讓 `--ou^tput` 變回 `--output`。PowerShell 會把單一 `-` 開頭的參數在第一個 `.` 拆開，所以選項先取 `.` 之前的部分再比對；`cat`、`ls` 在 PowerShell 是別名，`-ErrorAction Inquire` 這類會跳出詢問、可經 Suspend 進入巢狀提示字元的參數一律擋。通過後依空白切 word 套用規則：指令只能是 `git`、`Get-Content`、`cat`、`ls`、`rg`、`grep`、`head`、`tail`、`wc`、`sed`、`find`；`git` 必須寫成 `git --no-pager <diff|show|log|blame|status|ls-files>`，避免 PTY 下開 pager 後用 `!cmd` 執行 `write_stdin` 不經 hook 的指令，其他 git 全域選項（`-C`、`-c`）一律拒絕；`git` 的 `--output`、`--ext-diff`（含可縮寫的前綴）、`rg` 的 `--pre`、`find` 的 `-exec`、`-delete` 等寫入或執行選項也擋；`sed` 只接受 `sed -n <行號>p`、`sed -n <行號>,<行號>p` 加檔案。
- brief 列出的副本路徑一律用正斜線，Windows 上 Codex reviewer 才能用白名單內的指令讀取；家目錄路徑含空白時（例如 `C:/Users/John Doe`），因為路徑不能加引號，Codex reviewer 仍讀不到副本，該檔的比對點視為無從比對，reviewer 讀目前的檔案。
- `git --no-pager status` 會更新 `.git/index` 的快取（不改內容）；本機或全域 git 設定（`diff.external`、`textconv`、`core.fsmonitor`）可以讓白名單內的 git 指令執行外部程式。這兩件事主代理自己跑 git 時同樣會發生，reviewer 沒有因此多拿到權限。
- `tests-node/adapters/parity.test.mjs` 檢查 templates 的跨平台契約與沒有已移除的 hook；installer tests 檢查舊 handler（含 `review-capture`）清除、新 hook 寫入及使用者 hooks 保留。 <!-- contract-lint:allow=retired-name -->

## Unverified

隔離的 install／repair 測試不證明使用者本機設定已更新，也不證明既有 session 已重新載入 hooks。Codex 的 Stop hook 能擋下 agent 是依原始碼查證；`review-guard` 假設的 Codex PreToolUse payload 欄位（`agent_type`、`tool_name`、`tool_input.command`）與工具名稱（`Bash`、`apply_patch`、`mcp__<server>__<tool>`、`spawn_agent`）出自 openai/codex 原始碼 main 分支 commit a288a05 的 `codex-rs/core/src/tools/hook_names.rs`、`codex-rs/core/src/hook_runtime.rs`、`codex-rs/core/src/tools/handlers/apply_patch.rs`，尚未在實際 Codex 執行中驗證；Claude 與 Codex 壓縮時觸發帶 `source: compact` 的 `SessionStart` 是依文件與原始碼，未在實機確認；Antigravity `Stop` payload 的實際欄位，需在實機確認。
