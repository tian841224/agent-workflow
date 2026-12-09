---
doc_type: module
description: 各平台 hook 的註冊、安裝與清理、Claude 的 permissions.ask；改 adapters 或 hook 模板前先讀
covers:
  - adapters/claude/
  - adapters/codex/
  - adapters/antigravity/
  - src/locale-hooks.ts
  - src/review-guard.ts
  - tests-node/adapters/
  - tests-node/locale-hooks.test.mjs
  - tests-node/review-guard.test.mjs
  - tests-node/review-brief.test.mjs
---

# Platform hooks

## Responsibility

平台 hook templates 把 runtime 接到三個平台：session 開始時建立或沿用工作樹基準（`session-start`），agent 結束時檢查是否可以結束（`stop-check`），以及在 agent 寫回覆前注入臺灣用詞清單（`locale-context`）與其他平台的原生記憶（`memory-context`）。`stop-check` 是唯一會擋下 agent 結束的 hook，三個平台都註冊；`review-guard`（Claude 與 Codex 的 `PreToolUse`）擋下 reviewer subagent 的非唯讀呼叫，在 Claude 把主 agent 派 reviewer 的 prompt 換成系統產生的 brief，並在主 agent 第一次編輯某目錄的程式檔案時擋下，由 hook 自己對該目錄執行 Lookup，把結果放進擋下訊息，重試即放行；`review-capture`（Claude 的 `PostToolUse`）收下 reviewer 的回報；其餘只注入 context。這些指令的行為見 [workflow runtime](workflow-runtime.md)。

`review-guard` 讓 `code-reviewer` 與 `security-reviewer` 兩種 subagent 唯讀。reviewer 的唯讀判斷只看 payload，不讀狀態檔、不取鎖、不跑 git；主 agent 其他工具呼叫維持這條快速路徑，只有「主 agent 派 reviewer」這一種呼叫與編輯程式檔案的檢查會讀狀態：`agent_type` 不是這兩種（含缺少）、輸入讀不到或解析不了、其他平台，一律不對 reviewer 做限制；主 agent 的編輯工具（Claude `Edit`／`Write`／`MultiEdit`／`NotebookEdit`、Codex `apply_patch`）則會透過 `worktreeRoot` 與工作樹狀態檔中的 `lookup_dirs` 檢查該程式目錄是否已查過：沒有時，hook 對缺少的目錄執行 Lookup（`docs`、`related_unindexed` 前 10 筆、`uncovered`），以 `lookup_dirs` 記錄這些目錄，並以 `permissionDecision: "deny"` 回傳含結果的訊息，結尾要求先讀相關文件再重試；同目錄的下一次編輯放行。Lookup 執行出錯時，訊息退回只附 `project-doc --action Lookup` 指令。編輯目標與 cwd 都先轉成實際路徑再比對（目標不存在時取最近存在的上層目錄），`project-doc --action Lookup` 記錄目錄時也從實際路徑解析，避免 macOS 的 `/var` 與 `/private/var` 這類 symlink 路徑造成比對失敗。用 shell 修改或 Antigravity 沒有這道檢查，要自行執行 Lookup 指令。Claude 的 reviewer 只放行 `Read`、`Grep`、`Glob`，其餘工具輸出 `permissionDecision: "deny"`。Codex 的 reviewer 擋下 `apply_patch`、`mcp__*`、`spawn_agent`，`Bash` 只放行唯讀白名單（`git --no-pager` 加 `diff`、`show`、`log`、`blame`、`status`、`ls-files`，以及 `cat`、`ls`、`rg`、`grep`、`head`、`tail`、`wc`、`sed -n`、`find`），其他工具（例如 `view_image`）放行。reviewer 的 agent 定義檔與安裝見 [managed skill installation](managed-skill-installation.md)。

Git 操作的使用者授權由 [AGENTS.md](../../AGENTS.md) 的規則管理，不註冊 Git guard hook。Claude 另由安裝器把破壞性 Git 指令（強制 push、`reset --hard`、`clean -f`、`branch -D` 等，Bash 與 PowerShell）寫進 `permissions.ask`，由平台跳出確認。

## Entrypoints

| 平台 | 設定檔 | SessionStart | Stop | UserPromptSubmit | PreToolUse |
|---|---|---|---|---|---|
| Claude Code | `settings.json`（`adapters/claude/settings.hooks.json`） | `session-start` | `stop-check`（逾時 30 秒） | `locale-context`、`memory-context` | `review-guard`（matcher `*`）；`PostToolUse` 的 `review-capture`（matcher `Agent\|Task`，逾時 15 秒） |
| Codex | `hooks.json`（`adapters/codex/hooks.json`） | `session-start` | `stop-check`（逾時 15 秒） | `locale-context`、`memory-context` | `review-guard`（matcher `Bash\|apply_patch\|mcp__.*\|spawn_agent`） |
| Antigravity | `config/hooks.json`（`adapters/antigravity/hooks.json`） | `session-start`、`locale-context`、`memory-context` | `stop-check`（逾時 30 秒） | 沒有這個事件 | 不註冊 |

`memory-context` 執行完整 CLI `agent-workflow.mjs`，其餘執行輕量的 `agent-workflow-hook.mjs`。payload 的 session id、工作目錄與 `invocationNum` 由 `src/core.ts` 的 `hookSessionId`／`hookCwd`／`hookInvocationNum` 解析。Antigravity 以 `injectSteps` 的 `systemMessage` 注入，`invocationNum` 不是 0 時不重複注入。

`locale-context` 讀取安裝時由 localization-tw 的 `vocabulary.md` 產生的 `runtime/localization-tw-policy.json`，每次提交訊息都注入用詞清單；核心語言規則常駐 `AGENTS.md`，不由 hook 注入。

## Flow

`install / repair > renderHook（代入 Node、runtime 與 state root 路徑）> removeOwnHooks（Claude、Antigravity）> 合併使用者 hooks > 寫入平台設定`

`install / repair > ensureClaudeRules > settings.json permissions.ask／allow`：`ask` 補上 `adapters/claude/settings.permissions.json` 的規則；`allow` 補上一條只涵蓋副本目錄的 `Read(<state root>/worktrees/*/blobs/**)`（state root 在家目錄下寫成 `~/…`，否則寫成 `//` 開頭的絕對路徑），讓 Claude reviewer 在一般權限模式下讀得到 `review-mark --prepare` 的內容副本，同一 state root 下規則字串改變（例如家目錄變動）時移除舊規則。已存在的規則不重複，新增的記在 `managed-runtime.json` 的 `claude_permissions.ask`／`allow`，uninstall 只移除記錄的規則。

`uninstall > removeOwnHooks > 寫入平台設定`（每個記錄的平台，在刪除 runtime 之前）：只移除 agent-workflow 寫入的 hook 與記錄的 `permissions.ask` 規則，使用者的 hook 與設定保留；沒有變化時不寫檔。

## Shared state

平台設定檔保存已安裝的 hooks；`managed-runtime.json` 保存 runtime 路徑、Node 路徑與 Claude 新增的 ask 規則。

## Invariants and gotchas

- 安裝器以 runtime 的 bundle 路徑與 hook 子指令辨識自有 handler；Antigravity 另以 `agent-workflow-` 開頭的頂層 key 辨識。升級時舊版的 handler（`git-guard`、`locale-lint`、`locale-reminder`、`skill-guard`，以及 v7 的 session 起點、清理與提醒 hook）一併移除。
- templates 以反斜線連接 runtime 目錄與 bundle 名稱。POSIX 的 shell 在雙引號內保留反斜線，Node 會把它當成檔名的一部分，所以 `renderHook` 在 POSIX 改用 `/`，Windows 維持 `\`。
- Codex 只在原有群組與 handler 位置更新相符的 hook，缺少的才追加，保留使用者 hook 的位置供 Codex 對應信任狀態。Codex 對新增或變更的 hook 要在 `/hooks` 重新核准後才會執行，install 在 hooks 有變化時、verify 在已安裝 Codex 時都輸出這則提醒。
- Windows 的 Codex 安裝另產生 `commandWindows`，以編碼參數保留 Node 的絕對路徑與 stdin。
- Antigravity 的 `Stop` 在取消、錯誤與預算耗盡時也會觸發，`stop-check` 只在 `terminationReason` 為 `NO_TOOL_CALL` 時檢查，其餘直接放行並重設連續擋下計數；非 0 exit code 與逾時都會放行。已查證的 Stop 輸出只有 `{"decision":"continue","reason"}` 與 `{"decision":"stop"}`，放行時能否帶訊息未知，所以要給 agent 的訊息改在下一次 `session-start`（`injectSteps`）或擋下時顯示。
- Codex 的 Stop 逾時較短，逾時視為放行；Claude Code 連續擋下 8 次後不再呼叫 Stop hook，所以 `stop-check` 自己在三個平台以同一個上限計數。
- `permissions.ask` 以規則字串比對指令：`git -C <dir> reset --hard`、經 wrapper 或變數組出的指令不保證被比對到；行為邊界由 AGENTS.md 的硬護欄約束。
- `review-guard` 的限制：只對 Claude 以 `code-reviewer`／`security-reviewer` agent 類型、Codex 以同名 agent 派出的 subagent 生效；主 agent 不用這兩種類型派 reviewer 時 hook 不套用。Claude 的 matcher 用 `*`，由 hook 自己放行非 reviewer 的呼叫，因為沒有確認負向 matcher 的語法一定受支援。
- `review-guard` 在 Claude 的另一個行為：非 reviewer 的呼叫端以 `Agent` 或 `Task` 派 `code-reviewer`／`security-reviewer` 時，讀工作樹狀態並輸出 `permissionDecision: "allow"` 與 `updatedInput`：保留原 `tool_input` 的欄位，`run_in_background` 設為 `false`，`prompt` 換成該角色下一份尚未派出的 brief（依序分配、記錄已派出；全部派過但仍有項目沒被回報時換成只含缺漏項目的補看 brief，補看 brief 的全文也存進狀態檔）。完整指紋在狀態鎖之外計算，鎖內只比對指紋與記錄派出。沒有對應目前指紋的 `review-mark --prepare`（或 prepare 後程式又改過）、或該角色的項目都已回報時改為 `deny` 並說明；狀態檔讀不到、鎖等了 5 秒仍被占用或發生其他例外時同樣改為 `deny` 並要求重試，不放行主 agent 自己寫的 prompt。只有 cwd 不在任何工作樹內時只設 `run_in_background`（沒有 review 可保護）。Agent 工具沒有指定時預設背景執行，reviewer 跑到背景會讓主代理等待期間結束回合而被 `stop-check` 連續擋下；同一則回應派出的多個前景 subagent 仍同時執行，不失去平行。其他 subagent 類型與其他工具不輸出；Codex 沒有對應參數，不做。`allow` 會讓這次 Agent 呼叫略過權限詢問；Agent 工具原本通常不需要確認，但 Claude Code 對 hook allow 與使用者 `permissions.ask`／`deny` 規則的優先順序未查證，照實記錄。
- `review-capture`（Claude 的 `PostToolUse`，matcher `Agent|Task`，只處理 `code-reviewer`／`security-reviewer`）：從 `tool_input.prompt` 第一行取 brief id，從 `tool_response.content[].text` 取回報全文（payload 形狀以原型實測的 Claude PostToolUse 為準），依嚴格文法解析「涵蓋」（`- H1：已檢查…`）與 findings（`- F1 [P2] …`）後存進狀態檔該角色該 part，來源記為 `hook`；`tool_input.prompt` 必須與某份已記錄派出的 brief（含補看 brief，標籤 `missing` 也要查是否派出過）全文逐字相同，brief id 的指紋與最近一次 prepare 不符、角色與 `subagent_type` 不符、prompt 不是已派出的 brief、或回報解析不出內容時忽略，不輸出；回報格式不符（嚴格文法：只讀「## 涵蓋」與「## Findings」，Findings 只能是單獨一行 PASS 或全是 `- F<n> [P1|P2|P3] …` 的 finding 行加縮排的延續行，涵蓋段落每行都要是 `- <ID>：…`；空的 Findings、子標題、編號列表、表格、PASS 與 finding 並存等都算不符，涵蓋行引用不存在的 `F<n>` 也算）時照樣存下但標記問題，不涵蓋任何項目，`--result pass` 會拒絕並要求重新回報。Codex 與 Antigravity 沒有這個 hook（Codex 的 hook 設定這次不改），主 agent 把 `--prepare` 輸出的 brief 原封不動交給 reviewer，再用 `review-mark --report` 交回回報，來源記為 `report`；回報由主 agent 轉交，`--report` 在所有平台都可被偽造（Claude 上的 hook 只提高偽造成本），這條路徑只擋下漏填與格式錯誤，Claude 平台不應使用 `--report`。
- 保留使用者同名 agent 檔時，hook 仍依 `agent_type` 套用：使用者自己的 `code-reviewer`／`security-reviewer`（包含專案層 `.claude/agents/`、`.codex/agents/` 內的同名檔）也會被限制為唯讀。安裝器遇到這種檔案時在 `notices` 明講，使用者要避免就改用別的名稱。
- `<target>/agents` 是連結時，installer 不寫入、不記錄，並在 `notices` 說明；定義檔改由連結目標管理。
- Codex 的白名單比對指令文字，不是安全邊界，也不解析 shell：指令只能由字母、數字、空白與 `_ . / : = , + - ~ #` 組成，含任何其他字元（所有引號、`$`、大括號、小括號、`@`、反斜線、`%`、`!`、重導向、管線、`;`、`&`、反引號、換行、Tab）就整條擋下，shell 因此沒有可引用、展開、串接的語法；glob（`*`、`?`）也擋，因為 repo 裡命名成選項的檔案（例如 `--output=x`、`-delete`）會被展開成參數；`^` 也擋，因為 cmd.exe 會刪掉它，讓 `--ou^tput` 變回 `--output`。PowerShell 會把單一 `-` 開頭的參數在第一個 `.` 拆開，所以選項先取 `.` 之前的部分再比對；`cat`、`ls` 在 PowerShell 是別名，`-ErrorAction Inquire` 這類會跳出詢問、可經 Suspend 進入巢狀提示字元的參數一律擋。通過後依空白切 word 套用規則：指令只能是 `git`、`cat`、`ls`、`rg`、`grep`、`head`、`tail`、`wc`、`sed`、`find`；`git` 必須寫成 `git --no-pager <diff|show|log|blame|status|ls-files>`，避免 PTY 下開 pager 後用 `!cmd` 執行 `write_stdin` 不經 hook 的指令，其他 git 全域選項（`-C`、`-c`）一律拒絕；`git` 的 `--output`、`--ext-diff`（含可縮寫的前綴）、`rg` 的 `--pre`、`find` 的 `-exec`、`-delete` 等寫入或執行選項也擋；`sed` 只接受 `sed -n <行號>p`、`sed -n <行號>,<行號>p` 加檔案。
- `--prepare` 輸出的副本路徑一律用正斜線，Windows 上 Codex reviewer 才能用白名單內的指令讀取；家目錄路徑含空白時（例如 `C:/Users/John Doe`），因為指令不能加引號，Codex reviewer 仍讀不到副本，該檔的比對點視為無從比對，reviewer 依檢查項目讀目前的檔案。
- `git --no-pager status` 會更新 `.git/index` 的快取（不改內容）；本機或全域 git 設定（`diff.external`、`textconv`、`core.fsmonitor`）可以讓白名單內的 git 指令執行外部程式。這兩件事主代理自己跑 git 時同樣會發生，reviewer 沒有因此多拿到權限。
- `tests-node/adapters/parity.test.mjs` 檢查 templates 的跨平台契約與沒有已移除的 hook；installer tests 檢查舊 handler 清除及使用者 hooks 保留。

## Unverified

隔離的 install／repair 測試不證明使用者本機設定已更新，也不證明既有 session 已重新載入 hooks。Codex 的 Stop hook 能擋下 agent 是依原始碼查證；`review-guard` 假設的 Codex PreToolUse payload 欄位（`agent_type`、`tool_name`、`tool_input.command`）與工具名稱（`Bash`、`apply_patch`、`mcp__<server>__<tool>`、`spawn_agent`）出自 openai/codex 原始碼 main 分支 commit a288a05 的 `codex-rs/core/src/tools/hook_names.rs`、`codex-rs/core/src/hook_runtime.rs`、`codex-rs/core/src/tools/handlers/apply_patch.rs`，尚未在實際 Codex 執行中驗證；各平台壓縮時是否觸發帶 `source: compact` 的 `SessionStart`、Antigravity `Stop` payload 的實際欄位，需在實機確認。
