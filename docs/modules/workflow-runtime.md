---
doc_type: module
description: 工作樹狀態、final-check、review-mark、pause、session-start、stop-check、scratch、記憶與專案文件的 Lookup、檢查與索引；改 runtime 程式與其測試前先讀
covers:
  - src/cli.ts
  - src/hook-entry.ts
  - src/worktree-state.ts
  - src/worktree-commands.ts
  - src/review-brief.ts
  - src/review-scope.ts
  - src/worktree-hooks.ts
  - src/scratch.ts
  - src/test-plan.ts
  - tests-node/test-plan.test.mjs
  - src/path-guard.ts
  - src/core.ts
  - src/memory.ts
  - src/native-memory.ts
  - src/project-doc.ts
  - src/doc-index.ts
  - src/contract-lint.ts
  - tests-node/worktree-enforcement.test.mjs
  - tests-node/review-brief.test.mjs
  - tests-node/memory.test.mjs
  - tests-node/scratch.test.mjs
  - tests-node/project-doc.test.mjs
  - tests-node/cli-contract.test.mjs
---

# Workflow runtime

## Responsibility

runtime 只做能機械判定的事：以工作樹為單位保存基準快照與檢查、review、暫停紀錄，並由結束 hook（`stop-check`）判斷改過程式的工作能不能結束。另外提供專案文件的 Lookup、格式檢查與索引、其他平台原生記憶的讀取與注入，以及驗證文件引用的 `contract-lint`。

規格是否確認、選了哪些檢查、review 是否真的由獨立 agent 執行、暫停理由是否合理，都不由 runtime 判斷，交給 [workflow](../../.agents/skills/workflow/SKILL.md) 的規則、reviewer 與使用者。

## Entrypoints

兩個 bundle，指令與選項以 `src/cli.ts` 的 `commandOptions` 與 `src/hook-entry.ts` 的 `HOOK_COMMANDS` 為準：

| Bundle | 指令 | 用途 |
|---|---|---|
| `agent-workflow-hook.mjs` | `session-start`、`stop-check`、`locale-context`、`review-guard`、`review-capture` | 平台 hook；只接受 `--platform` 與 `--state-root`，payload 從 stdin 讀取，讀不到時當成空物件 |
| `agent-workflow.mjs` | `final-check` | 只在 review 條件已成立時執行：依專案設定檔或推算的計畫（`src/test-plan.ts`），透過 scratch supervisor 與平台 shell 從 repo 根目錄依序執行指令，任一失敗即停止，並以程式碼指紋記錄結果 |
| | `review-mark` | `--prepare --spec <檔案>` 輸出 review 範圍、檢查項目與 reviewer 的 brief，並記下當時的完整指紋（含 `security_review_required`；非 Go 專案沒有 `.agent-workflow.json`、或設定檔不能用時，另有 `final_check_note` 提醒 `final-check` 需要它）；`--report <檔案> --role code\|security [--part <序號>]` 交回 reviewer 的回報全文（沒有 `review-capture` hook 的平台使用）；`--result pass\|fail --summary [--decline <編號>:<理由>]` 記錄一輪 review（`--role code\|security`，預設 `code`），只在目前的完整指紋與最近一次 `--prepare` 相同時接受；`--skip-reason` 記錄純非邏輯變更的略過理由 |
| | `pause` | `--reason` 記錄一次性暫停 |
| | `project-doc` | `--action Lookup\|Check\|List\|Stale\|Index`（`Index` 可加 `--dry-run`；`Lookup` 支援 `--state-root` 並把已查詢目錄記進狀態檔 `lookup_dirs`，供 `review-guard` 判斷；結束時不檢查 Lookup） |
| | `memory-context` | `--event` 由 hook 注入記憶；`--query` 主動查詢 |
| | `contract-lint` | 檢查 `.agents/`、`adapters/`、`docs/`、`README.md`、`AGENTS.md` 引用的指令、選項、本機連結與已移除名稱 |
| | `install`／`repair`／`verify`／`uninstall` | 見 [managed skill installation](managed-skill-installation.md) |

`final-check`、`review-mark`、`pause` 以 `--cwd`（預設目前目錄）找工作樹；`--cwd` 先解析為實際路徑（symlink、Windows 8.3 短名）再找 repo 根目錄，`final-check` 的指令一律從 repo 根目錄執行。`--state-root` 預設 `AGENT_WORKFLOW_STATE_ROOT` 或 `~/.agent-workflow`。沒有指令時執行 `install`。

## Flow

`session-start > 讀取工作樹狀態 > 沒有狀態：建立基準 | 有未通過的變更：沿用舊基準並列出缺少項目 | 已通過：以目前工作樹重建基準並清除暫停 > 沒有內容可說：Claude／Codex 不輸出，Antigravity 輸出 { injectSteps: [] }`

`final-check > 讀 .agent-workflow.json（格式錯誤或 env 含 PATH、NODE_OPTIONS、LD_*、DYLD_*、GIT_* 等會改變載入內容的變數：拒絕並指出欄位）> 短鎖取得改動的檔案、review 條件與指紋後放鎖 > 在鎖外依設定或推算建立計畫（Go 專案的 `go list` 在這裡跑，不套用設定檔的 `env`；沒有設定檔的非 Go 專案且有需要測試的改動：拒絕並附範例；設定與計畫都在 review 條件之前處理，沒有設定檔的專案不必先做完 review 才被拒）> 算 review 條件：缺少任何必要角色的 pass（略過紀錄算成立）則拒絕並列出缺的角色 > 先把完整計畫（每個指令與附加的環境變數名稱，不含值）印到 stderr > 再短鎖一次：review 條件仍成立、指紋與取計畫時相同才往下（否則拒絕、不執行任何指令），並記下執行前的程式與文件指紋 > 依序以 runShell（獨立 TEMP、套用 env）執行，輸出即時顯示，任一失敗即停止 > 算執行後的指紋 > 相同：記錄 final_check | 不同（程式或文件被改寫）：不記錄，列出執行期間被改寫的路徑並要求重跑 > 輸出 JSON 摘要（含 ci_only_files、unverified_build_files、untested_files）`

`review-mark --prepare --spec > 第一次沒有 --spec：拒絕；有則存進狀態檔 review_spec > 記下目前的完整指紋 > 第一輪列出相對基準的全部變更，之後只列上一筆 review 紀錄後的 delta > review-scope 算出檢查項目 H／U／D > review-brief 依角色（code，命中資安邊界或 --role security 時加 security）產生一份或多份 brief，連同派出與回報紀錄存進狀態檔 prepared.roles > 輸出 files、items、briefs、doc_lookup（含 related_unindexed）、removed_mentions、risk_checklist、base_commit（基準 commit，供在修改前的版本重跑測試）、diff_hint`

`review-guard（PreToolUse）> 主 agent 以 Agent／Task 派 code-reviewer／security-reviewer > 在狀態鎖之外讀狀態並算目前的完整指紋，鎖內只比對指紋與記錄派出 > 沒有對應目前指紋的 prepare：擋下 | 狀態檔讀不到、鎖等了 5 秒仍被占用或其他例外：擋下並要求重試，不放行主 agent 自己寫的 prompt（只有 cwd 不在工作樹內才原樣放行）| 把 prompt 換成該角色下一份尚未派出的 brief 並記錄已派出（補看 brief 另存全文），全部派過仍有項目沒被回報時換成只含缺漏項目的補看 brief；全部都有回報時擋下`

`review-capture（PostToolUse，Claude）> 從 tool_input.prompt 第一行取 brief id、從 tool_response 取回報全文 > 指紋與最近一次 prepare 不符、角色與 subagent_type 不符、解析不出涵蓋與 findings，或 prompt 不是與某份已記錄派出的 brief（或補看 brief）逐字相同的全文：忽略 > 否則存進該角色該 part 的 reports，來源記為 hook；review-mark --report 走同一個解析與儲存，來源記為 report，格式不符時直接拒絕不收下`

`review-mark --result pass|fail --summary > 沒有 --prepare、--prepare 之後基準已重建，或目前的完整指紋與最近一次 --prepare 不同：拒絕（三種情況的訊息不同）> pass：該角色沒有任何回報、有檢查項目沒出現在涵蓋、有 finding 沒有 --decline 處置，或 --decline 指到不存在的 finding：拒絕並列出缺漏的 ID 與未處置的 finding > 保存本輪內容副本與 file_digests（下一輪 delta 的比對點）與 findings（含處置）> 以 review 指紋記錄結果`

`stop-check > Antigravity 只在 terminationReason 為 NO_TOOL_CALL 時檢查，其餘直接放行並重設連續擋下計數 > 取得狀態檔鎖（最多等 5 秒，逾時擋下）> HEAD 移動時重建基準 > 比對工作樹與基準、分類檔案、對改過的專案文件（有卡片的）執行 Check > 通過：有程式變更就推進基準並放行 | 有暫停紀錄：消耗並放行 | 否則擋下，列出缺少項目、補救指令與只讀的文件 Lookup 提醒`

條件 A（開發完畢）需要同時成立：

- 以目前的程式碼指紋，最近一筆 `final-check` 紀錄通過；缺少或過期（程式在上次檢查後又改過）時補救文字是「review 通過後執行 `agent-workflow final-check`」，目前指紋下已失敗時分兩種：程式沒改就直接重跑 `final-check`，改了程式要先對修正做 delta review，通過後再重跑。檢查的範圍與時機由 testing skill 規定。
- 本次改過、位於 `docs/` 且有卡片（frontmatter 有 `covers` 或 `doc_type` 任一；只有 `description` 的 frontmatter 是文件網站的慣例，不算卡片，該文件視為未關聯，不檢查）的文件格式不退步：卡片的 `covers` 必須非空且格式正確（`architecture`／`glossary` 除外），基準時沒有 `doc_type` 的卡片一律照此判斷，空白就擋下；帶 `doc_type` 的文件另外要通過區塊格式：基準時不存在或沒有 `doc_type` 的文件必須通過 `project-doc Check`；基準時存在且通過的必須仍通過；基準時已不通過的文件是專案自己的格式，不擋，但 `covers` 的問題（空清單、非清單、無效路徑）單獨判斷：基準時 `covers` 沒問題而現在有就擋，基準時就有 `covers` 問題的才放行。沒有 `doc_type` 的卡片不檢查區塊。重複的 `doc_type`（`architecture`／`glossary` 只能有一份）只擋這次新建或改了 `doc_type` 的文件，`doc_type` 沒變的既有文件不因重複擋下。不擋的文件附資訊行：缺章節、frontmatter 這類格式問題是「沿用專案既有格式，未檢查必要章節」，既有的重複是「同一個 doc_type 本來就有多份，未檢查重複」；改過的卡片缺 `description` 是「缺少 description（…）」；這次有卡片新增、刪除或改了 `description`／`covers`／標題，且 `architecture` 文件的索引區塊與目前的卡片不一致時，附「文件卡片有異動，… 的索引區塊與目前的卡片不一致，執行 agent-workflow project-doc --action Index 更新」。資訊行以「資訊：」開頭、獨立成段（擋下訊息中在缺少項目之後空一行；放行與 pause 放行的訊息中另起一段），同一基準下，格式與重複的資訊行每份文件只顯示一次，缺 description 的資訊行每份文件只顯示一次，索引的資訊行對每個「預期索引內容」只顯示一次（key 帶預期索引的 digest，所以跑過 Index 後再有卡片變動會再提醒）（狀態的 `legacy_noted`，重建基準時清除；Antigravity 放行時沒有訊息欄位，留到下次 `session-start` 或擋下時）。基準內容：對這次改過的 `docs/` Markdown 一次讀齊基準內容（基準時已髒的檔案取狀態中的內容副本，乾淨的以 `git cat-file --batch-check` 加一次 `--batch` 從基準 commit 讀），格式不通過的文件用它判斷不退步，所有改過的文件用它比對卡片有沒有變動；讀不到時按必須通過處理。索引只在卡片有變動時才比對：比對要走訪整個 `docs/`，所以沒有卡片變動的結束不做；沒有 `architecture` 文件或有多份時不提醒。擋下的補救文字依 issue 種類說明（缺章節、缺 `covers`、frontmatter、重複的 `doc_type`），指示直接修正該文件並指向安裝位置 `~/.agents/skills/project-docs/references/doc-types.md`；不用 `pause` 跳過，因為它只放行一次。
- 以目前的 review 指紋，最後一筆紀錄是 `pass` 的 review 或略過理由；若 `security_review_required` 為 `true` 且非 `skip`，須同時具備 `--role code` 與 `--role security` 的最新 `pass` 紀錄。

暫停（條件 B）只讓下一次結束放行一次，用過即清除。

## Shared state

| 位置 | 內容 | 寫入者 |
|---|---|---|
| `<state-root>/worktrees/<工作樹路徑雜湊>.json` | 基準快照 `{ head_sha, file_digests }`、最近一次 `final_check` 紀錄、review 紀錄（含 findings 與處置，以及回報來源 `report_sources`：`hook` 或 `report`）、基準下的需求與規格原文 `review_spec`、最近一次 `--prepare` 的完整指紋與各角色的 brief、派出紀錄與回報 `prepared.roles`、暫停、一次性通知、連續擋下計數 | `session-start`、`stop-check`、`final-check`、`review-mark`、`pause`，以及 `review-guard`（主 agent 派 reviewer 時）與 `review-capture`，都經同一個檔案鎖（同名 `.lock` 目錄） |
| `<state-root>/worktrees/<工作樹路徑雜湊>.json.busy` | 狀態檔鎖被占用時 `stop-check` 連續擋下的次數 | `stop-check`；取得鎖時刪除 |
| `<state-root>/worktrees/<工作樹路徑雜湊>/blobs/<sha256>` | 已有未提交修改的檔案在基準當下的內容副本、每輪 review 時的內容，以及 `--prepare` 為基準時乾淨的檔案從基準 commit 取出的內容；依內容雜湊存放 | 同上；條件 A 放行或其他原因重建基準時，刪除不再被基準或 review 紀錄引用的副本 |
| `<state-root>/scratch/<UUID>` 與 `<UUID>.json` | `final-check` 每個指令的 TEMP 目錄與擁有者紀錄 | `src/scratch.ts` |
| `os.tmpdir()` 的 `agent-workflow-memory-<hash>.json` | 這個 session 已注入過的記憶 | `memory-context`；壓縮時由 `session-start` 刪除 |

## Invariants and gotchas

- **檔案分類**以檔案類型判斷，不需要專案設定：`.md`、`.mdx`、`.txt`、`.rst`、`.adoc` 是文件；`.gitignore`、`.gitattributes`、`.editorconfig`、`.vscode/`、`.idea/`、編輯器工作區檔與圖片不追蹤；其餘都是程式。下列視同程式（檔名不分大小寫）：`AGENTS.md`、`AGENTS.override.md`、`CLAUDE.md`、`CLAUDE.local.md`、`GEMINI.md`、`SKILL.md`；上層目錄含有 `SKILL.md`（任何大小寫）的 `.md`；路徑中有 `.claude/`、`.codex/`、`.gemini/`、`.agents/`、`.agent/` 的 `.md`；建置或依賴宣告的 `.txt`（`CMakeLists.txt`、`requirements*.txt`、`constraints*.txt`，以及直接位於 `requirements/` 目錄內的 `.txt`）。`.agent/` 是 Antigravity 的 workspace rules／workflows 位置，未經官方文件查證；算成程式只會讓檢查更嚴格。git 忽略的檔案不算變更。
- **submodule**：`git status` 列出的 gitlink 路徑，digest 由該 submodule 的 `HEAD` 與它自己的未提交變更（路徑加內容 digest）算出，所以 submodule 已經是 dirty 時，之後在裡面的修改仍算得到。`git status` 一律帶 `--ignore-submodules=none`，`.gitmodules` 的 `ignore=dirty|all` 或 `diff.ignoreSubmodules` 不會讓 submodule 內的修改消失。沒有註冊成 submodule 的巢狀 repo 在 `git status` 只是一個未追蹤目錄，不算變更，裡面的修改不追蹤。
- **讀不到的檔案**（EACCES、EPERM、超過單一 buffer 上限等）以 `unreadable:<大小>:<mtimeMs>` 當 digest，`lstat` 也失敗時用 `unreadable:<錯誤碼>`：仍算變更，而且不會讓整個檢查失敗而放行。這類檔案沒有內容副本，內容改了但大小與 mtime 都沒變時看不出來。
- **兩個指紋**：檢查指紋只算程式變更，改文件不會讓檢查失效；review 指紋涵蓋程式與文件。指紋一律由 runtime 依目前工作樹重算，不接受外部輸入。
- **基準只在條件 A 放行時推進**，所以同一個 session 之後只改文件或純問答的回合不會被上一輪的程式變更誤擋。新 session 遇到未通過的變更時沿用舊基準，暫停或中斷留下的修改不會變成新基準。
- **HEAD 移動**（commit、切換分支、pull）時以新 HEAD 與目前工作樹重建基準，舊紀錄一併清除；重建當下仍有未通過的程式變更時，下一次結束附一次通知，這些變更之後不再追蹤。只判斷目前 dirty、基準當下 dirty 或出現在 review 紀錄中的路徑：切換分支或 pull 帶進來的檔案不會被當成 agent 的變更；代價是 agent 改過、還沒有任何 review 紀錄就被使用者 commit 的檔案也不會出現在通知中。
- **removed_mentions**：`review-mark --prepare` 對範圍內每個 `modified`、`deleted` 的檔案取基準內容與目前內容。`deleted` 的檔案，它自己的路徑直接成為 token（只套用長度至少 4 與通用名稱的略過，所以 `Makefile`、`a/b.sh` 也算）。內容只有文件類檔案（`.md`、`.mdx`、`.txt`、`.rst`、`.adoc`，含 `AGENTS.md`、`SKILL.md`）才抽 token，程式檔的行是識別字與字串常數，不抽。抽取對象是基準有、目前沒有的行（去除前後空白、不看順序），再扣掉目前內容仍抽得出的 token，所以改寫後仍保留該 token 的行不算刪除。token 有三種：反引號內的行內程式碼（4 到 80 字元，內含 `/`、`.`、`-`、`_`、`:`、空白或駝峰才算，單純的小寫單字如 `value` 不算）、行內程式碼以外含 `/` 或副檔名的詞（網址與 `.com` 這類網域後綴排除），以及 `make`、`npm run`、`pnpm run`、`yarn`、`just` 後接目標的指令。略過短於 4 字元、`package.json`、`README.md`、`make test` 這類到處都有的名稱，以及 `src`、`docs` 這類通用目錄名。搜尋最多 300 個不同的 token，超過時先保留刪除檔案的路徑與行內程式碼，並標 `removed_mentions_incomplete: true`。接著在 `docs/` 底下所有 Markdown、全 repo 的 `README.md`、`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`SKILL.md` 與 `.claude/`、`.codex/`、`.gemini/`、`.agents/`、`.agent/` 底下的 Markdown 找仍提到這些 token 的行（token 前後不是英數、`_`、`-`），輸出 `{ token, path, line, text }`，`text` 超過 200 字元截斷；該 token 是從哪個檔案刪除的，那個檔案不列。排序是 `path`、`line`、`token`，最多 50 筆，超過時 `removed_mentions_truncated` 是省略的筆數；走訪沿用 `related_unindexed` 的略過目錄與 20000 個項目上限，超過時同樣標 `removed_mentions_incomplete: true`。搜尋在狀態檔鎖之外執行。
- **final-check 的指紋**在計畫的指令執行前後各算一次（程式與文件都比對，改寫文件會讓已通過的 review 失效），兩者相同才記錄結果。formatter 這類改檔指令第一次會被判定為「執行期間程式被改寫」而不記錄，重跑一次（已無可改）就會穩定；review 紀錄綁在被改寫前的內容，改寫後要先對改寫做 delta review。例外是每次執行都會改寫的未忽略產出檔（coverage、junit 報告、log 等）：重跑永遠不穩定，所以不記錄時輸出會列出前後 digest 不同的路徑（跳脫方式與 hook 輸出相同），提示加進 `.gitignore` 或告知使用者。
- **review 的範圍**：`--prepare` 記下當時的完整指紋（程式＋文件），`--result` 只在目前的完整指紋與它相同時接受，所以 `pass` 只能涵蓋 reviewer 看過的內容；`--prepare` 之後再改，或基準在那之後重建（HEAD 移動、條件 A 放行、新 session 重建），都要重新 `--prepare`；基準重建的情況以不同的拒絕訊息說明。指紋一律由 runtime 計算，不接受外部傳入。`--skip-reason` 不需要 `--prepare`。
- **review 的輸入與涵蓋**：reviewer 只看系統產生的 brief（需求與規格原文、範圍與檢查項目、檢查表、回報格式），主 agent 不能加入自己的實作說明；`pass` 要求每個檢查項目都被回報、每條 finding 都有處置。規格原文是主 agent 用 `--spec` 提供的，系統不驗證它是不是使用者的原文。brief 中的檔名、項目說明與上一輪 finding 一律跳脫控制字元與換行，檔名無法插入偽造的段落。回報要符合格式才算。回報用嚴格文法解析：只讀「## 涵蓋」與「## Findings」兩個段落（各到下一個二級標題或文末），段落外的說明文字不讀，但寫在段落外的 finding 行或 `PASS` 會讓整份回報退回；涵蓋段落每個非空行都要是 `- <ID>：…`（開頭是「已檢查」才算涵蓋）；Findings 段落只能是單獨一行 `PASS`，或每個非空行都是 `- F<n> [P1|P2|P3] …` 的 finding 行（換行要以空白縮排接在該 finding 之後，併入它的文字）。其他任何形式都是格式錯誤：空的 Findings、子標題、編號列表、表格、PASS 與 finding 並存、PASS 寫在 Findings 之外、缺少任一段落、涵蓋段落有不符的行、重複的 finding 編號、涵蓋行引用不存在的 `F<n>`。格式錯誤的回報不涵蓋任何項目、它的 finding 也不計，等於沒有回報：`--result pass` 會拒絕並列出原因，要求 reviewer 依格式重新回報（再派一次，hook 會補發 brief）；`--report` 直接拒絕不收下。review 紀錄與 `--result` 的輸出都帶 `report_sources`，註記回報來自 `hook` 或 `report`。檢查表與 P1～P3 定義的單一來源是 [review-checklists.md](../../.agents/skills/workflow/review-checklists.md)，`--prepare` 從 `~/.agents/skills/workflow/review-checklists.md` 讀取，讀不到時照常輸出並在 brief 註明檢查表缺失。
- **檢查項目的限制**：`H` 是每個改動區塊；`U`（引用被改動宣告的其他檔案）與 `D`（改動行呼叫、宣告在其他檔案的名稱）由 `git grep -w` 與宣告行樣式（Go `func`／`type`，JS／TS `function`、`class`、`export const|let|var`、`type`／`interface`／`enum` 與類別方法）文字比對得出，會漏抓（多行簽章、未匯出的箭頭函式、動態呼叫）也會誤抓（同名的無關函式），上游與下游各最多 40 項，查詢的名稱最多 120 個，超過時 brief 註明被截斷的數量（名稱超過上限而未查的算進上游）。上游項目不含這一輪自己改動的檔案（那些檔案已經由各自的 `H` 項目涵蓋）。項目超過 60 項時切成多份 brief，同一檔案的 `H` 盡量在同一份。
- 同一個指紋有多筆 review 紀錄時以最後一筆為準，之後記的 `fail` 會蓋過先前的 `pass`。
- 連續擋下以「同一輪、同一組缺少項目」計數（Codex 另以 `turn_id` 區分輪次，`stop_hook_active: false` 重新計數）。第 8 次之後的結束放行一次並列出仍缺的項目，不推進基準。指紋刻意不納入計數，否則邊改邊不完成會一直卡住。
- 補救指令在 hook 的 state root 不是 CLI 預設值時，會自動帶上 `--state-root`。
- 讀不到或版本不符的狀態檔以目前工作樹建立新基準，並留下一則通知在下一次結束時顯示；`stop-check` 自身出錯時放行並以 `systemMessage` 說明原因，不讓 agent 卡在結束迴圈。
- **狀態檔鎖**是 `.lock` 目錄加 `owner` 紀錄（token、pid、hostname；Linux 另記 `/proc/<pid>/stat` 的程序啟動時間、boot id 與 `/proc/self/ns/pid` 的 pid namespace）。同一台機器上擁有者 pid 已不存在，或在 Linux 上 pid 雖存在但已是 zombie（`/proc/<pid>/stat` 狀態 `Z`／`X`）、啟動時間或 boot id 不同（pid 已被重用）時立即回收；紀錄的 pid namespace 與目前不同（或目前讀不到）時 pid 在本處沒有意義，改依存在時間判定，超過 5 分鐘才回收；其他平台只看 pid 是否存在；沒有 owner 紀錄超過 3 秒視為遺留；其他機器的鎖超過 5 分鐘才回收；pid 仍存在的鎖不因時間回收。回收前先以 `mkdir <鎖>.reclaim` 取得回收互斥，在互斥內重新判定一次再移走鎖，互斥已被某個等待者持有時其他等待者不會移走鎖；回收互斥內寫有建立者的 token，只有建立者自己移除它，超過 2 秒視為遺留，判定遺留後刪除前再核對 token，不同就不刪（核對與刪除之間仍有極短的空檔，無法完全排除）。hook（`session-start`、`stop-check`）最多等 5 秒，CLI 最多等 30 秒。`stop-check` 等不到時擋下並說明狀態檔被占用，不交給平台逾時決定；這種擋下另計次（`.busy`），同樣連續 8 次後放行。CLI 等不到時回報錯誤。
- Codex 解析 Stop 輸出時拒絕未知欄位，`stop-check` 只輸出 `decision`、`reason` 與 `systemMessage`；Antigravity 以 `{"decision":"continue"}` 擋下、`{"decision":"stop"}` 放行，取消、錯誤與預算耗盡一律放行並重設連續擋下計數。Antigravity 的 Stop 輸出沒有已知可在放行時帶訊息的欄位，所以放行時不消耗通知；暫停理由、連續 8 次放行的說明與 HEAD 移動等通知保留在狀態檔，於下一次 Antigravity `session-start` 或下一次擋下時顯示。
- hook 輸出中的檔名、紀錄標題與暫停理由會跳脫控制字元與換行（例如 `\n`、U+2028、C1 控制字元），補救指令中加引號的參數也一樣，無法偽造新的指示行。
- 內容副本超過 8 MiB 的檔案只保留雜湊，`--prepare` 的比對點顯示 `unavailable`。基準時乾淨的檔案，`--prepare` 先以 `git cat-file --batch-check` 取大小、再以一次 `--batch` 只讀不超過上限的 blob，從基準 commit（與當下 HEAD 相同，HEAD 移動時基準已重建）取出內容存成副本，讓沒有 git 的 reviewer 用 Read 比對；超過 8 MiB 的顯示 `unavailable`；submodule、git 失敗或路徑含換行（不能送進 batch）取不到時比對點維持 `HEAD`（與 `unavailable` 相同，都表示無從比對，reviewer 依檢查項目讀目前的檔案）。`stop-check` 的文件基準內容用同一個函式讀取，只對改過且帶 `doc_type` 的文件取，其餘 hook 不執行 git cat-file。副本保存的是使用者 dirty 檔案與 review 當下的原始內容（可能含尚未提交的敏感資料），存在 state root 下，檔案權限跟隨建立當下的 umask，不另外收緊。
- `risk_checklist` 一律指向安裝位置 `~/.agents/skills/workflow/risk-checklist.md`。
- **final-check 的信任邊界**：`final-check` 執行的指令來自 repo 內的 `.agent-workflow.json`，以使用者的權限執行，所以 clone 他人的 repo 後要先看這份設定再跑 `final-check`；沒有它的 Go 專案則執行 `go list` 與 `go test`，同樣會執行該 repo 的程式。執行前一律先把完整計畫（每個指令與附加環境變數的名稱）印出；`env` 拒絕 `PATH`、`PATHEXT`、`COMSPEC`、`NODE_OPTIONS`、`NODE_PATH`、`BASH_ENV`、`ENV`、`GOFLAGS`、`GOROOT`、`GOTOOLCHAIN`、`PYTHONPATH`、`RUBYOPT`、`PERL5OPT`、`JAVA_TOOL_OPTIONS`、`LD_*`、`DYLD_*`、`GIT_*`（不分大小寫），避免設定檔改掉每個指令載入的程式、模組或 git 行為；`env` 只套用在計畫裡的指令，`go list` 不套用。這只讓計畫看得見，不是沙箱。
- **測試計畫**（`src/test-plan.ts`）：設定檔欄位與推算規則的說明在 [testing skill](../../.agents/skills/testing/SKILL.md)。`go.mod`／`go.sum` 改動時視為全部套件受影響；沒有 `final` 的 Go 專案中，非 `.go`、非 CI、非建置檔、非文件的改動（`.proto`、`.sql`、`.yaml`、embed 資源等；`testdata` 底下的檔案歸給最近的套件）與找不到所屬套件的 `.go`（例如巢狀 module）列入輸出的 `untested_files`，結束回報要說明，不默默通過。Go 的對應用 `go list -e -tags <整合測試 tag> ./...` 取目錄、import path 與 Imports、TestImports、XTestImports，所以只在整合測試檔裡出現的 import 也算依賴；沒有自己套件的 `.go`（例如 `testdata`）歸給最近的上層套件。套件的 import path 要寫進 shell 指令，只含 `[A-Za-z0-9_./~-]`（開頭須為字母、數字或底線）才會進指令，其他的套件不執行，它改動的檔案列入 `untested_files`。`go list` 在鎖外執行，執行期間若程式又被改動，第二次取鎖時會發現並拒絕。設定檔有不認得的欄位時拒絕，避免拼錯的 `final` 被忽略後悄悄改成推算。每個指令透過平台 shell 執行（Windows 是 `cmd.exe /d /s /c`），指令字串照專案寫的原樣交給 shell。
- **scratch**：`final-check` 每個指令建立 UUID 目錄並把 `TEMP`、`TMP`、`TMPDIR` 指向其中的 `temp/`；supervisor 與實際指令的 PID 都登記在擁有者紀錄。指令留在呼叫端的 process group（不另建 group），平台以 process group 終止工具呼叫（逾時或取消）時，計畫的指令與它們的子孫會跟著結束，`final-check` 不會留下紀錄，`stop-check` 照常要求重跑；沒有逾時的終端機手動執行時要自行 Ctrl+C。指令結束即刪除；程序已不存在的 `run` 目錄由下一次 `final-check` 補清，仍有存活程序或啟動狀態不明的目錄保留。v7 留下的 `task`／`session` 目錄只讀取、不回收。從 state root 到 scratch 目錄的任何一層是連結時拒絕操作（`src/path-guard.ts`，安裝器共用同一個檢查）；資料內的連結只移除連結本身。
- **記憶**：`memory-context` 只注入其他平台的原生記憶，目前平台由平台自己載入。來源與格式寫在 `src/native-memory.ts` 開頭：Claude 讀 `projects/<slug>/memory`（專案）與 `agent-memory/*/MEMORY.md`（通用）；Codex 讀 `memories` 與 `memories_v2` 的 `memory_summary.md`（通用）與 `MEMORY.md` 分塊（`applies_to: cwd=` 指向本 repo 的是專案，其餘只取 `## User preferences`）；Gemini 讀 `~/.gemini/antigravity/knowledge` 與 `~/.gemini/GEMINI.md` 的 `## Gemini Added Memories`（通用），不讀 `brain/`。各平台入口檔的受管區塊與超過 256 KiB 的檔案不讀。記憶原樣讀取，不過濾內容；秘密不寫入記憶的規則由 learn skill 在寫入端負責。注入時標題、內容與索引行的路徑中的換行與控制字元一律換成空白，檔名無法偽造新的一行。
- hook 注入分兩層，上限以字元計：全文最多 5 筆、1,200 字元，通用記憶一律入選，專案記憶要命中訊息的關鍵字（session 開始時沒有訊息，全部入選），相關度優先、同分取較新；其餘列成標題索引，最多 10 筆、300 字元。高頻停用詞不算關鍵字。`--query` 要求每個關鍵字都命中，不受兩層上限限制。同一個 session 內，已帶出全文的記憶兩層都不再出現；只列在索引的記憶不再重複列入索引，但之後變相關時仍會以全文帶出；context 壓縮後重新計算。
- `project-doc Check` 驗證 frontmatter、`covers`（有卡片就要非空，`architecture`／`glossary` 除外），有 `doc_type` 時再驗證它與各類型的必要區塊，以及 `architecture`／`glossary` 只有一份；輸出 `[{ path, issues, warnings }]`，缺 `description` 只進 `warnings`、不影響結束碼，所以原本通過的文件不會因為缺 `description` 變成不通過，也不影響不退步的判斷（基準比對只看 `issues` 的規則）。`Lookup` 不回傳 `status: historical` 的文件，輸出三種狀態：`docs`（`covers` 命中的文件，有沒有 `doc_type` 都算；每筆有 `path`、`description`、`covers`、`matched_by`，有 `doc_type` 才有該欄位，缺 `description` 時以文件的第一個 code fence 外的 `# ` 標題代替並標 `description_missing: true`）、`related_unindexed`、`uncovered`；`review-mark --prepare` 的 `doc_lookup` 用同樣的欄位（不含 `covers`）。`related_unindexed`（最多 20 筆，超過時 `related_unindexed_truncated` 為省略筆數）：掃描 `docs/` 底下所有 `.md` 與 repo 內任何位置的 `README.md`／`readme.md`（略過 `.git`、`node_modules`、`vendor`、`dist`、`build` 等目錄、有卡片的文件與超過 256 KiB 的檔案），以本次路徑的完整路徑、所在目錄路徑、目錄名稱（長度小於 4 或 `src`、`lib`、`internal`、`cmd`、`test`、`docs` 等通用名稱不用，名稱以單字邊界、不分大小寫比對）找出命中的那一行；完整路徑命中排在目錄路徑之前、再排在名稱之前。走訪的目錄項目超過 20,000 個就停止（先走 `docs/` 再走其餘部分），輸出加 `related_unindexed_incomplete: true`。目錄路徑輸入（結尾 `/` 或實際是目錄）當成目錄本身，根目錄檔案不作為比對 key；`title` 取第一個 code fence 外的 `# ` 標題並截到 120 字元；比對每個層級（完整路徑、目錄路徑、名稱）合成一條 alternation regex，每個檔案最多 3 條 regex；輸入路徑超過 200 個時只取前 200 個，並輸出 `related_unindexed_incomplete: true`；`--prepare` 在釋放狀態鎖之後才執行這個 Lookup。它只出現在 `Lookup` 與 `review-mark --prepare` 的 `doc_lookup`，不放進 `stop-check` 的擋下訊息；`Stale` 只比較提交時間。
- **文件索引**：`project-doc --action Index` 讀取 `docs/` 底下所有有卡片的文件（不含 `architecture` 文件本身與 `status: historical`），依 repo 相對路徑排序，每份一行 `- [標題](相對 architecture 文件的連結)：description（covers: 路徑, ...）`（沒有 `description` 用標題代替；連結中的空白、括號、`%`、`<`、`>` 以 `%XX` 跳脫），寫進 `architecture` 文件中 `<!-- agent-workflow:doc-index:start -->` 與 `<!-- agent-workflow:doc-index:end -->` 包住的區塊，區塊外的內容不動、重複執行不產生差異。沒有區塊時加在 `## Documents` 區塊的結尾（索引屬於這一節，且不碰既有內容），沒有該區塊則在文件末端新增 `## Documents`；沒有任何卡片也沒有區塊時不寫。標記沒有成對、重複或順序顛倒時拒絕（結束碼 1），不猜要取代哪一段。有多份 `architecture` 文件時拒絕；沒有時只輸出索引並提示建立。寫入前檢查檔案在 repo 內且路徑上沒有符號連結（`src/path-guard.ts` 的 `linkedWithin`），`--dry-run` 只輸出。輸出 `{ architecture, written, changed, index }`。索引行中 description、標題與 covers 的換行壓成空白，`<`、`>` 轉成 `&lt;`、`&gt;`（description 裡的結束標記無法提前關閉區塊），`[`、`]` 加反斜線（無法夾帶連結）。`--dry-run` 只要出現就是 dry-run，不看值，`--dry-run=false` 也不寫入。

## Unverified

- 各平台 hook payload 的實際欄位（Codex 的 `turn_id`、`stop_hook_active`，Antigravity 的 `terminationReason`、`workspacePaths`）以平台文件與原始碼建構測試 payload，未在每個平台的每個版本實機確認。
- 文件格式只比對基準與目前，不記錄「曾經被要求通過」：HEAD 移動（commit、切換分支、pull）時，工作樹中的文件內容成為新基準，當時沒通過格式檢查的文件（新建或改壞的都算）之後視為專案既有格式，不再檢查。重建當下會留下一則通知列出這些文件，請 agent 在結束回報中告知使用者。記錄失敗路徑會在切換分支後擋下另一個分支上本來就不符合格式的文件，所以不做。
- 原生記憶的目錄與檔案格式依目前版本查證；平台改版後可能需要調整讀取規則。
- runtime 無法確認 review 真的由獨立 subagent 執行，也無法區分刻意編造的暫停理由，也不驗證 `--spec` 的內容是不是使用者的原文。`review-mark --report` 在所有平台都可被主 agent 偽造：它交回的是主 agent 的一段文字，系統只檢查格式與涵蓋，不檢查是誰寫的。Claude 的 hook 只提高偽造成本：回報只收自 hook 換入並記錄已派出的 brief 的那次派工，主 agent 不能直接寫進去，但仍可自己派一次 reviewer 後在 `--summary` 與結束回報裡不實陳述結果；review 紀錄與 `--result` 輸出的 `report_sources` 讓使用者看得出回報來自 `hook` 還是 `report`。Claude 平台不應使用 `--report`。
- session 的工作目錄不在 git 工作樹內時沒有強制點：`session-start` 不建立基準，`stop-check` 直接放行。
- Antigravity 的 payload 只取 `workspacePaths` 的第一個路徑，多個 workspace 時其餘的工作樹不檢查。
- Antigravity Stop 輸出能否在放行時帶訊息未查證，目前一律不帶，改延到下一次 `session-start` 或擋下時顯示。
- 以自訂 `--state-root` 安裝時，hook 使用那個 state root；agent 直接執行 `agent-workflow final-check` 等指令則寫到預設 state root（`AGENT_WORKFLOW_STATE_ROOT` 或 `~/.agent-workflow`），hook 看不到。擋下訊息中的補救指令會帶上 `--state-root`，照著執行才會記到同一個地方。
