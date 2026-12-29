---
doc_type: module
description: 工作樹狀態、final-check、review-mark、pause、session-start、stop-check、scratch、記憶與專案文件的 Lookup、檢查與索引；改 runtime 程式與其測試前先讀
covers:
  - src/cli.ts
  - src/hook-entry.ts
  - src/worktree-state.ts
  - src/worktree-commands.ts
  - src/review-brief.ts
  - src/worktree-hooks.ts
  - src/scratch.ts
  - src/test-plan.ts
  - src/usage.ts
  - tests-node/test-plan.test.mjs
  - src/path-guard.ts
  - src/core.ts
  - src/memory.ts
  - src/native-memory.ts
  - src/project-doc.ts
  - src/doc-index.ts
  - src/contract-lint.ts
  - tests-node/worktree-baseline.test.mjs
  - tests-node/worktree-lock.test.mjs
  - tests-node/worktree-review.test.mjs
  - tests-node/worktree-failed-rounds.test.mjs
  - tests-node/worktree-spec-change.test.mjs
  - tests-node/worktree-security-review.test.mjs
  - tests-node/worktree-sessions.test.mjs
  - tests-node/worktree-stop.test.mjs
  - tests-node/tool-paths.test.mjs
  - tests-node/helpers/worktree.mjs
  - tests-node/review-brief.test.mjs
  - tests-node/review-history.test.mjs
  - tests-node/memory.test.mjs
  - tests-node/scratch.test.mjs
  - tests-node/project-doc.test.mjs
  - tests-node/cli-contract.test.mjs
---

# Workflow runtime

## Responsibility

runtime 只做能機械判定的事：以工作樹為單位保存基準快照與檢查、review、暫停紀錄，並由結束 hook（`stop-check`）判斷改過程式的工作能不能結束。另外提供專案文件的 Lookup、手動的格式檢查與索引、其他平台原生記憶的讀取與注入，以及驗證文件引用的 `contract-lint`。

規格是否確認、選了哪些檢查、review 的內容是否確實、暫停與自審的理由是否合理，都不由 runtime 判斷，交給 [workflow](../../.agents/skills/workflow/SKILL.md) 的規則、reviewer 與使用者。

## Entrypoints

兩個 bundle，指令與選項以 `src/cli.ts` 的 `commandOptions` 與 `src/hook-entry.ts` 的 `HOOK_COMMANDS` 為準：

| Bundle | 指令 | 用途 |
|---|---|---|
| `agent-workflow-hook.mjs` | `session-start`、`stop-check`、`prompt-context`、`locale-context`、`commit-context`、`review-guard`、`security-boundary`、`lookup-context` | 平台 hook（預設流程使用 `session-start`、`stop-check`、`prompt-context`、`review-guard`、`security-boundary`、`lookup-context`）；只接受 `--platform` 與 `--state-root`，payload 從 stdin 讀取，讀不到時當成空物件 |
| `agent-workflow.mjs` | `final-check` | 只在 review 條件已成立時執行：指令由 agent 以 `--command "<指令>"` 給出（可重複），透過 scratch supervisor 與平台 shell 從 repo 根目錄依序執行指令，任一失敗即停止，並以程式碼指紋記錄結果 |
| | `review-mark` | `--prepare [--role code\|security] [--spec <檔案或文字>] [--reconfirmed "<使用者的決定>"] [--brief-output inline\|hook\|file]` 輸出 `round`、`scope`、`base_commit` 與該角色的 brief（規格改變後該角色還沒回報時另有 `spec_changed: true`，有先前各輪都沒審過的產品檔時以 `next` 列出，不含測試與文件，不擋送審），並記下當時的完整指紋；`--role security` 的接受條件與 `--carry-code "<理由>"` 見下方「資安審查與沿用」；`--result pass\|fail --summary "<…>" [--role code\|security] [--security-boundary yes\|no] [--code-review yes\|no]` 記錄一輪 review（`--role` 預設 `code`；code 的結果要有資安邊界判斷，沿用 code review 的 security 結果要有「需要一般審查」判斷，來自 hook 讀到的回報或對應選項），只在目前的完整指紋與最近一次 `--prepare` 相同，而且該角色的 brief 還沒記錄過結果時接受，輸出的 `evidence` 標明「已讀到報告」「未讀到報告」或「未驗證」，還有事要做時 `next` 列出下一步，目前這一版未通過而且滿 3 個版本時，以 `failed_rounds` 列出歷次的角色、版本與摘要；`--skip-reason` 記錄主對話自審的結論。 |
| | `pause` | `--reason` 記錄暫停，程式再修改或重新執行 review、final-check 後失效 |
| | `project-doc` | `--action Lookup\|Check\|List\|Stale\|Index`（`Index` 可加 `--dry-run`；`Lookup` 支援 `--state-root` ，有 `CLAUDE_CODE_SESSION_ID` 或 `CODEX_THREAD_ID` 時只記錄實際回傳的文件，讓同一 session 的編輯提示略過這些文件；結束時不檢查 Lookup） |
| | `memory-context` | `--event` 由 hook 注入記憶；`--query` 主動查詢 |
| | `contract-lint` | 檢查 `.agents/`、`adapters/`、`docs/`、`README.md`、`AGENTS.md` 引用的指令、選項、本機連結與已移除名稱 |
| | `install`／`repair`／`verify`／`uninstall` | 見 [managed skill installation](managed-skill-installation.md) |

`final-check`、`review-mark`、`pause` 以 `--cwd`（預設目前目錄）找工作樹；`--cwd` 先解析為實際路徑（symlink、Windows 8.3 短名）再找 repo 根目錄，`final-check` 的指令一律從 repo 根目錄執行。`--state-root` 預設 `AGENT_WORKFLOW_STATE_ROOT` 或 `~/.agent-workflow`。沒有指令時執行 `install`。 `review-mark` 與 `final-check` 因參數錯誤而拒絕時（包含 CLI 擋下不認得的選項），訊息最後一行附一行正確用法範例，範例集中在 `src/usage.ts`。

## Flow

`session-start > 讀取工作樹狀態 > 沒有狀態：建立基準 | 有未通過的變更：沿用舊基準並列出缺少項目 | 已通過：以目前工作樹重建基準並清除暫停 > 合併附加臺灣用詞清單（Antigravity 另合併跨平台記憶）> 沒有內容可說：Claude／Codex 不輸出，Antigravity 輸出 { injectSteps: [] }`

`prompt-context（UserPromptSubmit，Claude／Codex）> 取使用者寫的部分（userPrompt：去掉開頭的 <system-reminder>，通知類訊息視為沒有內容）> 單一行程合併取得跨平台記憶與 Git 規範或短提示（依 [platform hooks](platform-hooks.md) 分流）> 沒有內容可說：不輸出`

`final-check --command <指令>... > 沒有 --command 或任一個是空的：拒絕並附用法（在 review 條件之前處理）> 短鎖取得改動的檔案與 review 條件 > 缺少任何必要角色的 pass（自審與沿用算成立）則拒絕並列出缺的角色 > 列出改動中的 CI 設定檔 > 先把完整計畫（每個指令）印到 stderr > 依序以 runShell（獨立 TEMP）執行，輸出即時顯示，任一失敗即停止 > 算執行後的指紋 > 與執行前相同：記錄 final_check | 不同（程式或文件被改寫）：不記錄，列出執行期間被改寫的路徑並要求重跑 > 輸出 JSON 摘要（commands、ci_only_files；沒有通過而且做過獨立 review 時附 next，滿 3 個版本未通過時一併附 failed_rounds；因停止修補而拒絕時也附）`

`review-mark --prepare [--spec] > --spec 指向現有檔案時讀取正文，讀取失敗就拒絕並保留原規格與審查紀錄。找不到檔案時，單行 .md／.txt 若不含空白且不含句讀標點，視為遺失路徑並拒絕。磁碟機、斜線、./、../ 開頭的路徑可含空白，磁碟機代號的冒號不算句讀。其餘視為行內文字，例如「規格:README.md」和「同步更新,見README.md」。扣掉 UI 驗證紀錄後若無正文也拒絕 > 第一次沒有 --spec：拒絕 > 滿 5 個版本未通過而沒有 --reconfirmed，或有 --reconfirmed 卻未滿 3 個版本、規格正文沒變：拒絕 > --role security 帶了不同的規格，或不符合接受條件：拒絕並說明改用哪個指令 > 存進狀態檔 review_spec，正文改變時記下當時的審查筆數 > 清除暫停並記下目前的完整指紋 > 第一輪與規格改變後的第一輪列出相對基準的全部變更，之後只列該角色上一筆 review 紀錄後的 delta > 取全部相關文件（排除已列在範圍的檔案，delta 只展開本輪命中的卡片描述，其餘保留路徑）> 以 git diff --no-index 產出 unified diff `.patch` 檔至 `blobs/`（總大小上限 128 KiB，超限單檔註記略過）> review-brief 產生該角色的一份 brief（無 UI 檔案且規格無 UI 驗證紀錄時省略 code-reviewer 檢查表的 UI 列），存進狀態檔 prepared.roles > 輸出 round、scope、base_commit、briefs`

`--brief-output` 只用於 `--prepare`。預設 `inline` 保留 `briefs[].role` 與 `text`。`hook` 回傳角色、首行識別碼 `id` 和 `delivery: "hook"`，供 Claude 派工 hook 從狀態取回全文。`file` 回傳角色、`id` 和 `path`，檔名含全文 SHA-256，規格更新會換路徑。路徑有空白等不適用唯讀指令的字元或無法交付時回傳全文。讀取端必須核對首行並讀完，無法確認時改用全文。

`review-guard（PreToolUse）> 主 agent 以 Agent／Task 派 code-reviewer／security-reviewer > 在狀態鎖之外讀狀態並算目前的完整指紋，鎖內只比對指紋 > 沒有對應目前指紋的 prepare、沒有該角色的 brief，或那份 brief 已記錄過結果：擋下 | 狀態檔讀不到、鎖等了 5 秒仍被占用或其他例外：擋下並要求重試，不放行主 agent 自己寫的 prompt（只有 cwd 不在工作樹內才原樣放行）| 記下派工時間，把 prompt 換成該角色的 brief，並把 run_in_background 設為 false`

讀回報告分三處，都只在 Claude，都不輸出：

- `security-boundary（PostToolUse，Agent／Task，兩種 reviewer）> tool_input.prompt 與目前工作樹最近一次 prepare 的 brief 逐字相同才處理 > 記下 tool_response.agentId > 這個 agent 先前交回的報告在此認領；否則 tool_response 的文字含 PASS 或 finding 行時當成報告`。背景派工（`status: async_launched`）的文字不是報告。
- `review-guard（PreToolUse，reviewer 自己的 SubagentHandback）> 已知 agent_id 屬於某份 brief 的派工：讀取報告 > 還不知道：最後一行暫存在目前工作樹同角色、已派工而未回報的 brief 下，等上一項認領`。前景派工時交回報告早於 Agent 呼叫返回。舊的一輪 reviewer 晚回來時 agent_id 對不上，不會記到目前這一輪。
- `security-boundary（SubagentStop，兩種 reviewer）> 這個 agent 已用 SubagentHandback 交回，或 last_assistant_message 不含 PASS 或 finding 行：不處理 > 已知 agent_id：讀取報告 > 還不知道：同上一項暫存`。涵蓋沒有 `SubagentHandback`、直接以文字結束的 reviewer。鎖等了 5 秒仍被占用時不記錄，之後由主 agent 填寫判斷；狀態檔損壞時重建基準，要重新 `--prepare`。兩種情況 reviewer 都照常結束。

報告只取最後一個非空行：code 是「資安邊界：是／否」，沿用 code review 的 security 是「需要一般審查：是／否」（「是／否」原樣照抄、「是否涉及…」的不算），以 `{ answer, basis, at }` 存進該角色的 `prepared.roles`，已存的「是」不被「否」覆寫。

`lookup-context（Claude）／review-guard（Codex）> 辨識實際編輯的程式檔與修改者 > 合併查詢該 session 尚未查過的完整檔案路徑 > 在鎖內合併 lookups 的檔案與文件紀錄 > 只輸出未提示的文件與收尾順序`。卡片比對涵蓋整批檔案，超出無卡片搜尋上限的路徑留待下次編輯再查。壓縮清除該 session 的提示紀錄，重建基準清除全部。無法辨識 session 時不跨呼叫省略文件，提示不影響放行。

`review-mark --result pass|fail --summary > fail 的 summary 沒有標出 [Critical]、[High] 或 [Medium]：拒絕 > 沒有 --prepare、--prepare 之後基準已重建，或目前的完整指紋與最近一次 --prepare 不同：拒絕（三種情況的訊息不同）> 沒有該角色的 brief，或那份 brief 已記錄過結果：拒絕，提示重新 --prepare > 在 Claude 對話中（CLAUDECODE=1 且沒有 CODEX_THREAD_ID）沒有這份 brief 的派工紀錄：拒絕，提示派工 > code：資安邊界取 hook 讀到的，否則 --security-boundary；兩者不同時以 hook 為準並附警告；兩者都沒有：拒絕。沿用 code review 的 security 對「需要一般審查」與 --code-review 比照辦理 > 保存本輪內容副本與 file_digests（下一輪 delta 的比對點），並刪除該輪的 `.patch` 檔 > 以 review 指紋記錄結果、summary、判斷與 evidence，清除這次派工的紀錄 > next：這一版有未通過的結果時，另一個角色還在審查就等它，否則列出修正後由誰審（fixSteps）；都通過時列出還缺的 review > 放開狀態檔鎖後把這次結果附加到 review-history，寫不進去只附警告`。自審同樣附加一筆。本輪回報 `no` 但仍需要 security review 時，CLI 與 Stop 說明原因。

`stop-check > Antigravity 只在 terminationReason 為 NO_TOOL_CALL 時檢查，其餘直接放行並重設連續擋下計數 > 取得狀態檔鎖（最多等 5 秒，逾時擋下）> HEAD 移動時重建基準 > 比對工作樹與基準、分類檔案，若有待核對的程式路徑則列為缺少基準 > 同一對話在其他已登記工作樹有未完成的程式變更時，列出每一個工作樹與分支；該處有有效暫停、review 進行中、`final-check` 在背景執行或已由自審完成就不擋，放行時附說明，暫停與自審的理由對每個 session 只顯示一次（[辨識條件](platform-hooks.md)）> 其餘未通過時，有 session id 且不在非空 `editor_sessions` 裡的 session 放行並提示未修改（不消耗暫停、不計入連續擋下；名單為空或損毀、沒有 session id、Antigravity 照舊擋下；subagent 的編輯記為 `*`，分不出是哪個 session 派的，所以全部照舊擋下；shell 指令沒有編輯工具可記，`review-guard` 先放行 reviewer 唯讀呼叫後，對非 reviewer 且尚未列入 `editor_sessions` 的 session 在呼叫前（Claude 非 reviewer 工具、Codex 的 shell）先結算上一個 shell 指令的 `shell_probe`：程式相對指令前有變就把當時的 session 記進 `editor_sessions`，再為這次 shell 呼叫記下目前的程式指紋；`stop-check` 也先結算，所以最後一個 shell 指令的修改同樣算數）> 通過：有程式變更就推進基準並放行，由自審放行時顯示理由 | 有指紋相符的暫停：放行 | review 進行中，或 Claude 的 `background_tasks` 有執行中的 `final-check` 或 subagent：放行並說明，不計入連續擋下 | 否則擋下，列出目前分支、缺少項目與補救指令。缺 review 時最多列出三個變更路徑，審查完成時顯示通過或略過狀態，省略文件 Lookup`

`review-guard（PreToolUse，reviewer 以外的 agent 的 shell 呼叫含 git commit）> 依路徑文字找出要 commit 的工作樹 > 沒有狀態檔：不開啟該目錄，放行 | 取得狀態檔鎖（最多等 3 秒）> HEAD 移動時重建基準 > 條件 A 成立、有指紋相符的暫停，或這個 session 未修改程式：放行 | 正在完成合併（含 --squash）、cherry-pick 或 revert：放行 | 否則擋下並列出缺少項目`。與 `stop-check` 共用同一個判斷（`judge`），差別是 review 或 `final-check` 進行中不放行。條件 A 成立後拆成多個 commit 時，第一個 commit 重建基準會把其餘已通過的修改當成新的起點，所以都放行。暫停綁定指紋，分次 commit 未完成的修改時每次都要重新暫停。

條件 A（開發完畢）需要同時成立：

- 沒有因基準遺失而待核對的程式路徑。
- 以目前的程式碼指紋，最近一筆 `final-check` 紀錄通過；缺少或過期（程式在上次檢查後又改過）時補救文字是「review 通過後執行 `agent-workflow final-check`」，目前指紋下已失敗時分兩種：程式沒改就直接重跑 `final-check`，改了程式要先對修正做 delta review，通過後再重跑。檢查的範圍與時機由 testing skill 規定。
- 以目前的 review 指紋，code review 成立（`codeSettlement`，和下一項一樣，只有目前規格下的紀錄能作為通過依據）：最後一筆決定 code 的紀錄是 code 的 `pass`、判斷「需要一般審查：否」的沿用紀錄，或合法的自審。最近一次準備的 code review 還沒有結果時一律不成立（`unanswered`），先前的通過與自審都不能代替，之後改過程式或文件也一樣。security reviewer 判斷「需要一般審查：是」之後，自審不能代替 code review。需要 security review 而自審前 code review 還沒成立時，那一版要有 code 的結果，而且之後只改文件與測試（`program_unchanged`），自審才算成立。是否需要依自審當時判斷，之後才準備的 security review 不會讓它失效。同一版沒有決定 code 的紀錄、與前一版只差文件時，沿用前一版。同一基準下最近一次 security review 未通過時，即使規格已變，改到產品程式的自審仍不成立；沿用 code review 的 security 紀錄也不能蓋過同一版 code 的 `fail`。不能成立的自審，以及會略過審查中 reviewer 的自審（準備過而未回報的 code，或舊的通過會頂替的 security），`review-mark` 直接拒絕記錄。
- 需要 security review 時，它也成立（`securitySettled`）。這個基準下任何一筆 code 紀錄的 `security_boundary` 是 `yes`、已有任何 security 紀錄，或曾經準備過 security review（`review_prepared_at.security`），就需要。成立的情況是最近一次準備的 security review 已有結果，而且目前指紋的最後一筆 security 是 `pass`，或先前的結果仍適用：
  - 自審之後：自審前最後一次 review 時已成立，或那次就是 security review 本身而且之後只改了文件與測試（`program_unchanged`，由 CLI 比對檔案摘要，不採用 agent 的說法）。
  - 一般修正的 code review 之後：最後一次 security 是 `pass`，之後每次 code review 都判斷「否」，期間也沒有改到必須審查的檔案。
- 只改文件的沿用：review 與自審紀錄另存當時只算程式的指紋 `check_fingerprint`。目前的程式指紋與最後一筆紀錄相同、只差文件時，code 與 security 各自以那筆紀錄的完整指紋判斷：已通過的沿用，沒通過或還沒做的仍要補。最近一次準備的 code review 與 security review 都要等它有結果。沒有 `check_fingerprint` 的舊紀錄不沿用。

### 資安審查與沿用

| 情況 | `--prepare --role security` |
|---|---|
| 目前規格下還沒有 security 紀錄，包含規格剛改變時 | 不接受 `--carry-code`。code review 已成立，或目前的完整指紋已 `--prepare` code 而尚未記錄結果時接受。後者由兩個 reviewer 同時審查，用在規格已標明碰到資安邊界時，由主 agent 判斷 |
| 目前規格下已有 security 紀錄，目前的完整指紋已 `--prepare` code | 接受，兩個 reviewer 同時審查 |
| 目前規格下已有 security 紀錄，帶 `--carry-code "<理由>"` | 最近一次審查時 code review 成立，之後沒有改到必須審查的檔案，也沒有準備過而未回報的 code review 才接受。brief 要求 reviewer 一併確認正常行為，並以「需要一般審查：是／否」結尾。理由只留在紀錄，不放進 brief |

判斷「否」時，這份 security 紀錄也是下一輪 code review 的差異起點。

### 暫停（條件 B）

`pause` 記下當時的程式指紋，指紋相同就一直放行，理由對每個 session 只在實際放行時顯示一次（`reasons_told`）。程式改變、`--prepare`、`--result`、`--skip-reason` 或 `final-check` 開始執行後失效。

## Shared state

| 位置 | 內容 | 寫入者 |
|---|---|---|
| `<state-root>/worktrees/<工作樹路徑雜湊>.json` | 基準快照 `{ head_sha, file_digests }`、最近一次 `final_check` 紀錄、review 紀錄（結果、summary、檔案 digest、`evidence`、code 的資安邊界判斷 `security_boundary`、security 沿用 code review 的 `carried_code`、只算程式的 `check_fingerprint`）與自審紀錄（理由、涵蓋的檔案路徑 `paths`）、基準下的需求與規格原文 `review_spec`（`changes` 是每次正文改變時已有的審查與自審筆數）、停止修補後使用者的決定 `reconfirmed`、兩個角色最近一次準備審查的時間 `review_prepared_at`、最近一次 `--prepare` 的完整指紋，以及 `prepared.roles` 中各角色的 brief、派工時間、reviewer 的 agent id 與讀到的判斷、暫停與已顯示過的 session、基準遺失時待核對的程式路徑 `unconfirmed_paths`、編輯過程式的 session 名單 `editor_sessions`、一次性通知、連續擋下計數 | `session-start`、`stop-check`、`final-check`、`review-mark`、`pause`，以及 `review-guard`（派 reviewer、追蹤 shell 修改與 commit 前檢查時）、`security-boundary` 與 `lookup-context`，都經同一個檔案鎖（同名 `.lock` 目錄） |
| `<state-root>/worktrees/<工作樹路徑雜湊>.json.busy` | 狀態檔鎖被占用時 `stop-check` 連續擋下的次數 | `stop-check`；取得鎖時刪除 |
| `<state-root>/worktrees/<工作樹路徑雜湊>/blobs/<sha256>`（與 `review-<fp12>-<role>.patch`、`review-<sha256>.brief.md`） | 已有未提交修改的檔案在基準當下的內容副本、每輪 review 時的內容、`--prepare` 為基準時乾淨的檔案從基準 commit 取出的內容，以及 `--prepare` 產出的 unified diff `.patch` 檔與選用的 brief 全文 | 同上；`--result` 刪除當輪 `.patch` 和任務檔，條件 A 放行或其他原因重建基準時，刪除不再被基準、review 紀錄或目前 `prepared` 引用的檔案 |
| `<state-root>/review-history/<工作樹路徑雜湊>.jsonl` | 每次記錄審查結果或自審附加一行：時間、主專案與工作樹路徑、分支、基準時間、版本（完整指紋前 12 碼，同一版的兩個角色相同）、角色與該角色第幾輪、結果、summary 中各等級出現的次數、檔案數、summary、資安邊界判斷與 `evidence`。重建基準或清除狀態檔都不影響，不自動刪除，也不參與放行判斷 | `review-mark` |
| `<state-root>/scratch/<UUID>` 與 `<UUID>.json` | `final-check` 每個指令的 TEMP 目錄與擁有者紀錄 | `src/scratch.ts` |
| `os.tmpdir()` 的 `agent-workflow-memory-<hash>.json` | 這個 session 已注入過的記憶 | `memory-context`；壓縮時由 `session-start` 刪除 |
| `os.tmpdir()` 的 `agent-workflow-locale-<hash>` | 這個 session 已注入過用詞清單 | `locale-context`；壓縮時由 `session-start` 刪除 |
| `os.tmpdir()` 的 `agent-workflow-commit-<hash>.json` | 這個 session 已注入過的 git-commit 檔案 | `commit-context`；壓縮時由 `session-start` 刪除 |

## Invariants and gotchas

- **檔案分類**以檔案類型判斷，不需要專案設定：`.md`、`.mdx`、`.txt`、`.rst`、`.adoc` 是文件；`.gitignore`、`.gitattributes`、`.editorconfig`、`.vscode/`、`.idea/`、編輯器工作區檔與圖片不追蹤；其餘都是程式。下列視同程式（檔名不分大小寫）：`AGENTS.md`、`AGENTS.override.md`、`CLAUDE.md`、`CLAUDE.local.md`、`GEMINI.md`、`SKILL.md`；上層目錄含有 `SKILL.md`（任何大小寫）的 `.md`；路徑中有 `.claude/`、`.codex/`、`.gemini/`、`.agents/`、`.agent/` 的 `.md`；建置或依賴宣告的 `.txt`（`CMakeLists.txt`、`requirements*.txt`、`constraints*.txt`，以及直接位於 `requirements/` 目錄內的 `.txt`）。`.agent/` 是 Antigravity 的 workspace rules／workflows 位置，未經官方文件查證；算成程式只會讓檢查更嚴格。git 忽略的檔案不算變更。
- **submodule**：`git status` 列出的 gitlink 路徑，digest 由該 submodule 的 `HEAD` 與它自己的未提交變更（路徑加內容 digest）算出，所以 submodule 已經是 dirty 時，之後在裡面的修改仍算得到。`git status` 一律帶 `--ignore-submodules=none`，`.gitmodules` 的 `ignore=dirty|all` 或 `diff.ignoreSubmodules` 不會讓 submodule 內的修改消失。沒有註冊成 submodule 的巢狀 repo 在 `git status` 只是一個未追蹤目錄，不算變更，裡面的修改不追蹤。
- **git 不接受的檔名**：commit 可以含有 git 自己不會 checkout 的檔名，`git status` 仍列為已刪除。這種檔名不讀取，也不交給 git 查詢，視為已刪除，因為它可能指向工作樹外、`.git` 內或網路位置，也可能讓整批查詢失敗。只依檔名本身判斷：任一段是空的、`.`、`..` 或 `.git`（不分大小寫，含 `git~1` 與結尾多出的點或空白）；Windows 另含有反斜線、冒號或換行，或某一段以點或空白結尾。Windows 的裝置名稱（`CON`、`aux.js`）與含 `*?"<>|` 的檔名 git 也不接受，但不會指向其他檔案，所以不在此列。`project-doc --action Stale` 對 `covers` 也略過這類路徑。
- **變成連結的目錄**：工作樹內的目錄換成連結後，連到本機或同一個共用位置時照常讀取底下的檔案。連到其他網路共用位置（Windows）時不經過它讀檔，因為 hook 執行時使用者還沒核准任何操作，底下的檔案視為已刪除，和 git 的看法相同。`review-mark --prepare` 產生 diff 時也是如此。`docs/` 本身連到其他網路共用位置時，編輯提示不查文件，但 `review-mark --prepare` 與 `project-doc` 這兩個指令仍會讀取。
- **讀不到的檔案**（EACCES、EPERM、超過單一 buffer 上限等）以 `unreadable:<大小>:<mtimeMs>` 當 digest，`lstat` 也失敗時用 `unreadable:<錯誤碼>`：仍算變更，而且不會讓整個檢查失敗而放行。這類檔案沒有內容副本，內容改了但大小與 mtime 都沒變時看不出來。
- **兩個指紋**：檢查指紋只算程式變更，改文件不會讓檢查失效；review 指紋涵蓋程式與文件。指紋一律由 runtime 依目前工作樹重算，不接受外部輸入。
- **基準遺失**：CLI、Stop 或壓縮對話時的 SessionStart（`source: compact`）首次建立狀態或重建損壞的狀態時，若已有程式變更，將相關路徑列為待核對。無法判定這些修改是否屬於本次工作，先保留現況作為暫時基準，繼續追蹤後續變更。Stop 會擋下並提示核對範圍，可用 `pause` 暫停，連續擋下上限照常適用。下一次正常 SessionStart 提醒核對範圍後解除此限制，後續未通過的變更仍須完成檢查。
- **基準只在條件 A 放行時推進**，所以同一個 session 之後只改文件或純問答的回合不會被上一輪的程式變更誤擋。新 session 遇到未通過的變更時沿用舊基準，暫停或中斷留下的修改不會變成新基準。
- **HEAD 移動**（commit、切換分支、pull）時以新 HEAD 與目前工作樹重建基準，清除舊的審查與最後檢查紀錄。仍有待審程式或待核對路徑時保留修改者名單。若 Shell 執行前記錄了逐檔摘要，僅對仍在追蹤且內容有變的程式檔補記該次 Shell 的修改者。只判斷目前 dirty、基準當下 dirty，或出現在 review 或自審紀錄中的路徑：切換分支或 pull 帶進來的檔案不會被當成 agent 的變更。舊基準下的改動已全部通過時，目前的工作樹整個成為新起點。沒有通過時，逐一看目前 dirty 的路徑：內容和舊基準記錄的相同，代表 HEAD 移動前就存在（例如使用者原有的修改），納入新基準；不同，代表是舊基準之後才改的（包括 commit 之後、hook 還沒察覺 HEAD 移動前的修改），不納入新基準，以 HEAD 為比對點繼續追蹤。已被 commit、不再 dirty 的未通過變更不再追蹤，下一次結束附一次通知；代價是 agent 改過、還沒有任何 review 或自審紀錄就被使用者 commit 的檔案不會出現在通知中，也分不出是不是 pull 帶進來的。使用者在 HEAD 移動後自己改的檔案也會被當成要 review 的變更；上一輪已通過的檔案與之後的新修改同時存在時，已通過的檔案會一起重審。
- **final-check 的指紋**在計畫的指令執行前後各算一次（程式與文件都比對，執行前後的工作樹相同才記錄），兩者相同才記錄結果。formatter 這類改檔指令第一次會被判定為「執行期間程式被改寫」而不記錄，重跑一次（已無可改）就會穩定；review 紀錄綁在被改寫前的內容：可以自審且改寫只動空白、換行、引號或 import 排序時以 `--skip-reason` 記錄，改到邏輯（例如 `lint --fix`）時先對改寫做 delta review，拒絕訊息會附上這兩種處理方式；testing skill 要求這類 formatter 在送 review 前就先執行。例外是每次執行都會改寫的未忽略產出檔（coverage、junit 報告、log 等）：重跑永遠不穩定，所以不記錄時輸出會列出前後 digest 不同的路徑（跳脫方式與 hook 輸出相同），提示加進 `.gitignore` 或告知使用者。
- **review 的範圍**：`--prepare` 記下當時的完整指紋（程式＋文件），`--result` 只在目前的完整指紋與它相同時接受，所以 `pass` 只能涵蓋 reviewer 看過的內容；`--prepare` 之後再改，或基準在那之後重建（HEAD 移動、條件 A 放行、新 session 重建），都要重新 `--prepare`；基準重建的情況以不同的拒絕訊息說明。指紋一律由 runtime 計算，不接受外部傳入。`--skip-reason` 不需要 `--prepare`。
- **不可略過的審查**涵蓋整批程式變更，含 `docs/` 下的程式。依路徑判定，包含 SQL、`migrate/`、`migration(s)/`、`config(s)/`、`settings/`、CI 設定、YAML、TOML、INI、CONF、CFG、properties，以及 `.env`、`.npmrc` 等 rc 檔、Dockerfile、`package.json`、`vercel.json`、`app.json`、`firebase.json`、Terraform 的 `.tf`／`.tfvars`、config、settings、appsettings、tsconfig、jsconfig 等常見設定檔名。只因目錄或檔名符合的 UI 檔（`UI_FILE_EXT`，例如 `settings/page.tsx`、`theme-settings.tsx`）與測試（`isTestSource`：`_test.go`、`.test.`／`.spec.` 的 JS／TS）不算，但檔名含 `.config.` 的仍算（例如 `sanity.config.tsx`、`webpack.config.test.js`）；`_test.rb`、`_test.py` 也可能是 migration 的檔名，所以照樣算。整批變更含這些檔案，或上次 review 之後把它們還原時，`review-mark` 拒絕自審，唯一例外是上次 review 之後只改了文件或測試（`program_unchanged`）。測試檔依常見命名與目錄辨識（`src/test-plan.ts` 的 `isTestFile`），測試目錄內的設定檔仍算必須審查。`final-check` 和 `stop-check` 也不接受沒有這項標記的舊紀錄，後續只改文件亦同。晚於派審的舊版略過紀錄結束該次等待，重新派審後才能再等待。
- **review 的輸入與資安判斷**：reviewer 只看系統產生的 brief（需求與規格、範圍與改動檔案、全部相關文件、檢查表、回報格式），主 agent 不能加入自己的實作說明；系統不讀 reviewer 回報的 findings，也不檢查它有沒有看完，只讀回報告的最後一行判斷。規格原文是主 agent 用 `--spec` 提供的，系統不驗證它是不是使用者的原文。brief 中的檔名與上一輪 summary 一律跳脫控制字元與換行，檔名無法插入偽造的段落。brief 沒有所在目錄，檢查表中的相對連結以 `review-checklists.md` 的所在目錄解析成完整路徑。判斷綁定當下的 prepare：存在 `prepared.roles` 裡，`--prepare` 之後的程式有任何變動就要重新 prepare；資安邊界判斷「是」之後一定要有 security review，後續只看 delta 的 code review 回報「否」不會取消。Claude 上 hook 讀到的判斷優先；hook 沒讀到時（包含 Codex 與 Antigravity 沒有 hook）仍接受主 agent 的 `--security-boundary`，系統無法驗證，兩者衝突時以 hook 讀到的為準。security 的結果和 code 一樣只能記在 prepare 當時的程式上，修正後由誰審查見 [review](../../.agents/skills/workflow/review.md#修正後的審查)，brief 帶該角色上一輪 `fail` 的 summary。舊版狀態檔中 security 紀錄的 `code_fingerprint` 欄位不再讀取。
- **規格改變就全部重審**（`specBody`、`currentReviews`）：比對的正文不含 `## UI 驗證紀錄` 到下一個同級或更高層標題之前的內容，程式碼區塊裡的 `#` 不算標題，換行格式與行尾、結尾空白也不算改變。沒有關閉的程式碼區塊當成一般文字，避免蓋住後面的段落。正文改變後，舊的 brief 失效。只有目前規格下的紀錄能作為審查通過、沿用、差異比對與上一輪 `fail` 摘要的依據。同一基準下是否需要 security review、最後一次 security review 的結果與未通過的版本數仍跨規格判斷。最近一次 security review 未通過時，換規格也不能自審產品程式的修改。先準備 code，仍需資安審查時再準備 security。目前規格下尚未做過 security review 時，不提示沿用 code review。輸出與 brief 標明 `spec_changed: true`，直到該角色回報為止。沒有 `changes` 的狀態檔視為規格沒有改變過。準備途中中斷時，用同一份規格重送就能接續，不會多算一次改變。
- 目前規格下，同一個指紋、同一角色有多筆 review 紀錄時以最後一筆為準，之後記的 `fail` 會蓋過先前的 `pass`。每份 brief 每個角色只記錄一次，要再記錄得重新 `--prepare`。
- 工作樹沿用一筆 `stop_blocks`。同一對話的缺項與原因相同就跨回合累計，換 `turn_id`、`stop_hook_active: false` 或單純編輯檔案都不重設。缺少對話識別碼時仍依 `turn_id` 與 `stop_hook_active` 區分回合。換對話或缺項改變時從 1 開始，通過、暫停放行、等待審查或重建基準會清除計數。第 5 次擋下時以人工處理指示取代補救指令，列出問題並要求停止自動重試。下一次 Stop 仍是同一問題時，允許結束回合回報並清除計數，保留基準與未通過的紀錄。後續結束會再次檢查。
- **多次未通過就停**（`failedVersions`、`redesignDue`）：以同一個基準、上次 `--reconfirmed` 之後記為 `fail` 的版本計數。版本是完整指紋加上當時的規格版次，同一版本的 code 與 security 都沒過算一次。滿 3 個版本起，目前這一版未通過時的 `--result`，以及指令失敗或因停止修補被拒絕的 `final-check`，都附上歷次摘要，`next` 提示先判斷是否同一起因，不阻擋送審。`stop-check` 的擋下文字會重複出現，不附摘要。滿 5 個版本時，`--prepare` 與改了產品程式的 `--skip-reason` 都拒絕，`stop-check` 與 `final-check` 的補救改成暫停並詢問使用者。已派出的 reviewer 仍可回報，提示會先要求等它。自審能補齊所有審查時才列出自審指令。滿 3 個版本後，`--prepare --spec <寫入決定的規格> --reconfirmed "<使用者的決定>"` 會重新計數，規格正文要和目前的不同。
- **修正後由誰審**（`fixSteps`）：未通過的 `--result`、未通過的 `final-check`，以及做過 security review 後這一版未通過或修正還沒審查時 `stop-check` 的補救，共用同一份清單，依紀錄列出自審、沿用 code review、只派 code reviewer、兩者同時審這幾種中會被接受的做法。能不能自審或沿用以 `codeSettlement` 與 `passedOver`（reviewer 尚未回報）試算，和記錄時的拒絕條件相同。修正屬於哪一種由 agent 判斷。
- **review 進行中**（`reviewsInProgress`）：沒有通過也沒有暫停紀錄，但有缺少的 review 角色已在目前的完整指紋上 `--prepare`（`prepared.roles` 有該角色的 brief、基準沒有在那之後重建），而且該角色在 prepare 之後沒有任何結果時，放行並說明「review 進行中，不要宣告完成」，清空連續擋下計數、不推進基準。兩個 reviewer 同時審查時，其中一個先 `fail` 仍等另一個，因為先修正會讓後到的報告對不上程式。判斷只讀 CLI 寫的紀錄，三個平台一致；它看不出 reviewer 是否真的派出，agent 因此能做的不超過原本隨時可用的 `pause`。用途是讓 desktop app 在背景跑 reviewer 時，主 agent 等完成通知不被反覆擋下；記下結果（`pass` 或 `fail`）或改了程式、文件之後就不再適用。
- **背景執行的 final-check**（`finalCheckRunning`）：Claude 的 Stop payload 中有執行中的 shell 工作，指令含 `agent-workflow final-check`，而且 review 已齊時，放行並說明「任務未完成」，清空連續擋下計數、不推進基準。缺 review 時照樣擋下，因為 review 未齊時 `final-check` 會直接拒絕，之後才缺代表執行期間程式改過，結果不會算數。payload 沒有指出它檢查的是哪個工作樹，本對話其他已登記工作樹只缺檢查時同樣放行；工作結束後 Claude 會繼續回合，仍缺的項目到時再擋。Codex 與 Antigravity 沒有這個欄位，也不會在背景工作結束後繼續回合，所以照樣擋下。
- 補救指令在 hook 的 state root 不是 CLI 預設值時，會自動帶上 `--state-root`。
- 讀不到、版本不符或 `unconfirmed_paths` 格式錯誤的狀態檔以目前工作樹建立新基準，並留下一則通知在下一次結束時顯示；`stop-check` 自身出錯時放行並以 `systemMessage` 說明原因，不讓 agent 卡在結束迴圈。
- **狀態檔鎖**是 `.lock` 目錄加 `owner` 紀錄（token、pid、hostname；Linux 另記 `/proc/<pid>/stat` 的程序啟動時間、boot id 與 `/proc/self/ns/pid` 的 pid namespace）。同一台機器上擁有者 pid 已不存在，或在 Linux 上 pid 雖存在但已是 zombie（`/proc/<pid>/stat` 狀態 `Z`／`X`）、啟動時間或 boot id 不同（pid 已被重用）時立即回收；紀錄的 pid namespace 與目前不同（或目前讀不到）時 pid 在本處沒有意義，改依存在時間判定，超過 5 分鐘才回收；其他平台只看 pid 是否存在；沒有 owner 紀錄超過 3 秒視為遺留；其他機器的鎖超過 5 分鐘才回收；pid 仍存在的鎖不因時間回收。回收前先以 `mkdir <鎖>.reclaim` 取得回收互斥，在互斥內重新判定一次再移走鎖，互斥已被某個等待者持有時其他等待者不會移走鎖；回收互斥內寫有建立者的 token，只有建立者自己移除它，超過 2 秒視為遺留，判定遺留後刪除前再核對 token，不同就不刪（核對與刪除之間仍有極短的空檔，無法完全排除）。Windows 上刪除中的鎖目錄（仍有其他程序開著裡面的檔案）會讓建立同名目錄或寫入 owner 紀錄回傳 EPERM、EACCES 或 EBUSY，這時當成鎖正在交接、照樣等待；其他平台這些錯誤代表權限問題，立即失敗。建好目錄卻寫不進 owner 紀錄時先移除自己建的目錄再重試，不留下沒有 owner 的鎖。hook（`session-start`、`stop-check`）最多等 5 秒，CLI 最多等 30 秒。`stop-check` 等不到時擋下並說明狀態檔被占用，不交給平台逾時決定；狀態檔被占用時用 `.busy` 另計次，更新與清除沿用 `withFileLock`，同樣在第 5 次要求轉人工處理。占用中取消或交接時先將次數歸零，恢復一般檢查時清除 `.busy` 並中斷原有的連續計數。計數檔清理失敗時仍依工作樹狀態判斷，並暫存該筆占用時間 `busy_seen_at`，避免重複重設或再次占用時接續舊次數。若主鎖逾時又無法記錄次數，依 hook 出錯的規則結束回合，保留未完成狀態。CLI 等不到時回報錯誤。
- Codex 解析 Stop 輸出時拒絕未知欄位，`stop-check` 只輸出 `decision`、`reason` 與 `systemMessage`；Antigravity 以 `{"decision":"continue"}` 擋下、`{"decision":"stop"}` 放行，取消、錯誤與預算耗盡一律放行並重設連續擋下計數。Antigravity 的 Stop 輸出沒有已知可在放行時帶訊息的欄位，所以放行時不消耗通知；暫停理由、人工交接摘要與 HEAD 移動等通知保留在狀態檔，於下一次 Antigravity `session-start` 或下一次擋下時顯示。
- hook 輸出中的檔名、紀錄標題與暫停理由會跳脫控制字元與換行（例如 `\n`、U+2028、C1 控制字元），補救指令中加引號的參數也一樣，無法偽造新的指示行。
- 內容副本超過 8 MiB 的檔案只保留雜湊，`--prepare` 的比對點顯示 `unavailable`。基準時乾淨的檔案，`--prepare` 先以 `git cat-file --batch-check` 取大小、再以一次 `--batch` 只讀不超過上限的 blob，從基準 commit（與當下 HEAD 相同，HEAD 移動時基準已重建）取出內容存成副本，讓沒有 git 的 reviewer 用 Read 比對；超過 8 MiB 的顯示 `unavailable`；submodule、git 失敗或路徑含換行（不能送進 batch）取不到時比對點維持 `HEAD`（與 `unavailable` 相同，都表示無從比對，reviewer 讀目前的檔案）。只有 `--prepare` 與 HEAD 移動時的基準比對執行 git cat-file，其餘 hook 不執行。副本保存的是使用者 dirty 檔案與 review 當下的原始內容（可能含尚未提交的敏感資料），存在 state root 下，檔案權限跟隨建立當下的 umask，不另外收緊。
- 當工作樹根目錄與 `managed-runtime.json` 記錄的安裝來源一致時，使用該專案 `.agents/skills/workflow/` 的兩份檢查表。其他專案使用 `~/.agents/skills/workflow/`。目錄含空白時另列唯讀指令可用的家目錄或專案相對路徑。產生 brief 時，檢查表中的 `./`、`../` 連結依檢查表目錄轉為絕對路徑，保留章節錨點。這些路徑和 `risk_checklist` 在 Windows 也使用正斜線。
- **final-check 的指令**：由 agent 以 `--command` 給出，可以重複，依序執行；runtime 不偵測建置工具，也不讀專案內的設定檔（舊版的 `.agent-workflow.json` 會被忽略）。指令以使用者的權限、透過平台 shell 執行（Windows 是 `cmd.exe /d /s /c`），執行前一律把完整計畫印出；這只讓計畫看得見，不是沙箱。CI 檔（`.github/workflows/`、`.gitlab-ci.yml` 等，清單在 `src/test-plan.ts`）只列進輸出的 `ci_only_files`。
- **scratch**：`final-check` 每個指令建立 UUID 目錄並把 `TEMP`、`TMP`、`TMPDIR` 指向其中的 `temp/`；supervisor 與實際指令的 PID 都登記在擁有者紀錄。指令留在呼叫端的 process group（不另建 group），平台以 process group 終止工具呼叫（逾時或取消）時，計畫的指令與它們的子孫會跟著結束，`final-check` 不會留下紀錄，`stop-check` 照常要求重跑；沒有逾時的終端機手動執行時要自行 Ctrl+C。指令結束即刪除；程序已不存在的 `run` 目錄由下一次 `final-check` 補清，仍有存活程序或啟動狀態不明的目錄保留。v7 留下的 `task`／`session` 目錄只讀取、不回收。從 state root 到 scratch 目錄的任何一層是連結時拒絕操作（`src/path-guard.ts`，安裝器共用同一個檢查）；資料內的連結只移除連結本身。
- **記憶**：`memory-context` 只注入其他平台的原生記憶，目前平台由平台自己載入。來源與格式寫在 `src/native-memory.ts` 開頭：Claude 讀 `projects/<slug>/memory`（專案）與 `agent-memory/*/MEMORY.md`（通用）；Codex 讀 `memories` 與 `memories_v2` 的 `memory_summary.md`（通用）與 `MEMORY.md` 分塊（`applies_to: cwd=` 指向本 repo 的是專案，注入時只帶 `## User preferences` 與 `## Reusable knowledge`（`excerpt`），兩段都沒有時帶全文；其他專案只取 `## User preferences`，只供 `--query` 查詢，不自動注入）；Gemini 讀 `~/.gemini/antigravity/knowledge` 與 `~/.gemini/GEMINI.md` 的 `## Gemini Added Memories`（通用），不讀 `brain/`。各平台入口檔的受管區塊與超過 256 KiB 的檔案不讀。記憶原樣讀取，不過濾內容；秘密不寫入記憶的規則由 learn skill 在寫入端負責。注入時標題、內容與索引行的路徑中的換行與控制字元一律換成空白，檔名無法偽造新的一行。
- hook 注入分兩層，上限以字元計：全文最多 5 筆、1,200 字元，通用記憶一律入選，專案記憶要命中訊息的關鍵字（session 開始時沒有訊息，全部入選），相關度優先、同分取較新。標題索引最多 10 筆、300 字元。首次注入可列出未命中的記憶，後續只列出相關且未能帶出全文的記憶。高頻停用詞、Git 用語、應答詞與純數字不算關鍵字，超過三分之一（至少兩筆）的專案記憶都有的字詞（例如專案名稱）也不算。訊息沒有其他字詞時（例如「commit 並 push」「更新 MR 說明」）不注入。`--query` 要求每個關鍵字都命中，回傳全文，不受兩層上限限制。同一個 session 內，已帶出全文的記憶兩層都不再出現；只列在索引的記憶不再重複列入索引，但之後變相關時仍會以全文帶出；context 壓縮後重新計算。
- `project-doc Check` 驗證 frontmatter、`covers`（有卡片就要非空，`architecture`／`glossary` 除外），有 `doc_type` 時再驗證它與各類型的必要區塊，以及 `architecture`／`glossary` 只有一份；輸出 `[{ path, issues, warnings }]`，缺 `description` 只進 `warnings`、不影響結束碼，所以原本通過的文件不會因為缺 `description` 變成不通過。結束 hook 不執行 Check，格式只在手動執行時驗證。`Lookup` 不回傳 `status: historical` 的文件，輸出三種狀態：`docs`（`covers` 命中的文件，有沒有 `doc_type` 都算；每筆有 `path`、`description`、`covers`、`matched_by`，有 `doc_type` 才有該欄位，缺 `description` 時以文件的第一個 code fence 外的 `# ` 標題代替並標 `description_missing: true`）、`related_unindexed`、`uncovered`。`related_unindexed`（最多 5 筆，超過時 `related_unindexed_truncated` 為省略筆數）：掃描 `docs/` 底下所有 `.md` 與 repo 內任何位置的 `README.md`／`readme.md`（略過 `.git`、`node_modules`、`vendor`、`dist`、`build` 等目錄、有卡片的文件、frontmatter 標記 `status: historical` 的文件（沒有卡片也算）與超過 256 KiB 的檔案），以本次路徑的完整路徑、所在目錄路徑、目錄名稱（長度小於 4 或 `src`、`lib`、`internal`、`cmd`、`test`、`docs` 等通用名稱不用，名稱以單字邊界、不分大小寫比對）找出命中的那一行；完整路徑命中排在目錄路徑之前、再排在名稱之前。走訪的目錄項目超過 20,000 個就停止（先走 `docs/` 再走其餘部分），輸出加 `related_unindexed_incomplete: true`。目錄路徑輸入（結尾 `/` 或實際是目錄）當成目錄本身，連到目錄的連結視為檔案、不跟進，根目錄檔案不作為比對 key；`title` 取第一個 code fence 外的 `# ` 標題並截到 120 字元；比對每個層級（完整路徑、目錄路徑、名稱）合成一條 alternation regex，每個檔案最多 3 條 regex；輸入路徑超過 200 個時只取前 200 個，並輸出 `related_unindexed_incomplete: true`；`--prepare` 在釋放狀態鎖之後才執行這個搜尋。brief 列全部相關文件，編輯提示列該 session 尚未收到的文件，筆數不設上限（`docs` 在前、再補 `related_unindexed`，每筆一行；後者只列路徑與標記；brief 再扣掉已列在範圍的檔案）。`Lookup` 指令本身的 `related_unindexed` 仍只留前 5 筆；`related_unindexed` 不放進 `stop-check` 的擋下訊息；`Stale` 只比較提交時間。
- **文件索引**：`project-doc --action Index` 讀取 `docs/` 底下所有有卡片的文件（不含 `architecture` 文件本身與 `status: historical`），依 repo 相對路徑排序，每份一行 `- [標題](相對 architecture 文件的連結)：description（covers: 路徑, ...）`（沒有 `description` 用標題代替；連結中的空白、括號、`%`、`<`、`>` 以 `%XX` 跳脫），寫進 `architecture` 文件中 `<!-- agent-workflow:doc-index:start -->` 與 `<!-- agent-workflow:doc-index:end -->` 包住的區塊，區塊外的內容不動、重複執行不產生差異。沒有區塊時加在 `## Documents` 區塊的結尾（索引屬於這一節，且不碰既有內容），沒有該區塊則在文件末端新增 `## Documents`；沒有任何卡片也沒有區塊時不寫。標記沒有成對、重複或順序顛倒時拒絕（結束碼 1），不猜要取代哪一段。有多份 `architecture` 文件時拒絕；沒有時只輸出索引並提示建立。寫入前檢查檔案在 repo 內且路徑上沒有符號連結（`src/path-guard.ts` 的 `linkedWithin`），`--dry-run` 只輸出。輸出 `{ architecture, written, changed, index }`。索引行中 description、標題與 covers 的換行壓成空白，`<`、`>` 轉成 `&lt;`、`&gt;`（description 裡的結束標記無法提前關閉區塊），`[`、`]` 加反斜線（無法夾帶連結）。`--dry-run` 只要出現就是 dry-run，不看值，`--dry-run=false` 也不寫入。

## Unverified

- 各平台 hook payload 的實際欄位（Codex 的 `turn_id`、`stop_hook_active`，Antigravity 的 `terminationReason`、`workspacePaths`）以平台文件與原始碼建構測試 payload，未在每個平台的每個版本實機確認。
- 原生記憶的目錄與檔案格式依目前版本查證；平台改版後可能需要調整讀取規則。
- Claude 上 runtime 確認有派出 reviewer，不確認它看了什麼。Codex 與 Antigravity 沒有派工紀錄，結果標為「未驗證」。runtime 也無法區分刻意編造的暫停、自審或沿用理由，不驗證 `--spec` 的內容是不是使用者的原文，更不讀 reviewer 回報了哪些 finding：`pass` 只代表主 agent 宣告這一輪沒有要修的 finding。hook 沒讀回判斷時採用主 agent 的 `--security-boundary` 或 `--code-review`，系統無法驗證那是不是 reviewer 的原話。
- Claude 的 `background_tasks` 依官方 hooks 文件建構測試 payload；`type`、`command` 欄位另以 Claude Code 2.1.354 執行檔內的欄位說明核對，未擷取實際 payload。`SubagentStop`、`SubagentHandback` 與背景派工的 `tool_response` 欄位另以 Claude Code 2.1.356 的 `claude -p` 實際 payload 核對，未在 desktop app 擷取。
- session 的工作目錄不在 git 工作樹內時沒有強制點：`session-start` 不建立基準，`stop-check` 直接放行。
- Antigravity 的 payload 只取 `workspacePaths` 的第一個路徑，多個 workspace 時其餘的工作樹不檢查。
- Antigravity Stop 輸出能否在放行時帶訊息未查證，目前一律不帶，改延到下一次 `session-start` 或擋下時顯示。
- 以自訂 `--state-root` 安裝時，hook 使用那個 state root；agent 直接執行 `agent-workflow final-check` 等指令則寫到預設 state root（`AGENT_WORKFLOW_STATE_ROOT` 或 `~/.agent-workflow`），hook 看不到。擋下訊息中的補救指令會帶上 `--state-root`，照著執行才會記到同一個地方。
