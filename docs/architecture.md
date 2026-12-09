---
doc_type: architecture
description: agents、skills、hooks、runtime 與 workflow contract 的架構原則與模組文件索引；修改這些之前先讀
covers:
  - AGENTS.md
  - .agents/
  - src/
  - adapters/
---

# Agent workflow architecture

本文件是 agents、skills、hooks、runtime 與 workflow contract 的穩定架構原則唯一 owner。指令的行為、欄位與操作步驟以各自的 skill 與 module 文件為準。

## Contract owner

每一份 machine contract 只有一個 owner：

| Contract | Owner |
|---|---|
| CLI 指令與各指令接受的選項 | `src/cli.ts` 的 `commandOptions` |
| hook 指令 | `src/hook-entry.ts` 的 `HOOK_COMMANDS` |
| 工作樹狀態、檔案分類、指紋與放行條件 | `src/worktree-state.ts` |
| 專案文件的類型、必要區塊與 Lookup | `src/doc-index.ts` |
| 專案設定檔 `.agent-workflow.json`、最後檢查指令的偵測與計畫 | `src/test-plan.ts` |
| 技能 catalog、必裝與退役清單 | `adapters/managed-manifest.json` |
| 各平台 hook 註冊 | `adapters/<platform>/` 的 templates |
| 給 agent 讀的流程 | `.agents/skills/` 與 `AGENTS.md` |

`contract-lint` 以 `commandOptions` 為真相來源，檢查 `.agents/`、`adapters/`、`docs/`、`README.md` 與 `AGENTS.md` 引用的指令與選項是否存在、本機連結是否有目標，以及是否還提到已移除的指令、hook 或 skill。日期化的歷史、討論與計畫文件（`docs/history.md`、`docs/discussions/`、`docs/plans/`）描述的是當時的契約，不在檢查範圍。

Node.js 20 以上是唯一 runtime（`package.json` 的 `engines.node`），沒有 runtime 相依套件。`src/` 是 TypeScript 原始碼，建置成兩個 ESM bundle：`dist/agent-workflow.mjs` 是完整 CLI，`dist/agent-workflow-hook.mjs` 只含 `session-start`、`stop-check`、`locale-context`、`review-guard`、`security-boundary`、`lookup-context` 需要的程式，讓每次 session 開始、結束與提交訊息不必載入安裝器或記憶讀取器。完整 CLI 在確認指令與選項後才動態載入對應模組。

已安裝的 hooks 只執行 managed state 記錄的 Node 絕對路徑與這兩個 bundle，不依賴 repo、`node_modules` 或 npx cache。安裝另把 `agent-workflow.mjs` 原封不動複製到 npm 全域目錄成為 `agent-workflow`（Windows 另加 `.cmd` 包裝），安裝紀錄與 Verify 以 SHA-256 核對。

## 架構設計方向

以「可機械判定的交給程式、需要理解的交給 agent、需要決策的交給使用者」為分界線：

- **程式**只做能機械判定的事：決定最後檢查的指令與時機（專案設定，或偵測專案自己的 `make check`、`npm test`、`go test ./...`；review 通過後才執行）並記錄結果與程式碼指紋、review 與暫停紀錄，並在結束時以這些紀錄決定放行。結束 hook（`stop-check`）是唯一的程式強制點。
- **agent** 判斷規格要寫多深、開發中跑哪些測試、改哪些文件、碰到哪些風險；判斷類規則寫成原則，由獨立 reviewer 檢查結果。
- **使用者**確認規格與具體例子、授權 Git 操作、在結束回報中看到驗證缺口與暫停理由。

在不降低輸出品質、正確性、必要安全邊界與可驗證性的前提下，選擇 token 與執行時間最少的完整路徑；沒有改變決策或增加證據的步驟不執行。

不為了滿足某條需求而做高成本、低效益的設計。一個機制花費的時間、token 或維護成本過高時，先找成本較低、能達到相近效果的替代做法；找不到時，明確做出取捨並寫下犧牲了什麼，不為了完整而保留。

採用漸進式揭露：所有場景共用的短規則留在 `AGENTS.md`；只適用於特定場景的流程放進 skill，由明確的 trigger 指向並在需要時讀取。不為少數場景把不相關內容放進每次 session 的常駐 context。

## 責任邊界

### Subagent 與責任範圍

主對話是單一 agent loop：讀取、規劃、實作與驗證預設由它自己完成，只有 [AGENTS.md](../AGENTS.md) 的「Subagent」段落列出的情況才派平台原生 subagent。何時派、怎麼派只有該段落一個 owner，三個平台採用同一套規則；角色、模型與 effort 交由各平台原生能力決定，runtime 不記錄也不檢查是否委派。

唯讀派工只蒐集可查證的事實。實作 worker 接受主 agent 指派的目標、檔案範圍與驗證方式，保留其他人的修改，回報實際驗證結果與 blocker；整合、檢查紀錄與 review 由主 agent 負責。沒有可用原生 subagent 的平台循序執行。

`code-reviewer` 與 `security-reviewer` 是 Claude Code 與 Codex 的原生 agent 類型，Installer 只安裝這兩個 reviewer 定義檔，由 `review-guard` 的 `PreToolUse` hook 強制唯讀，見 [platform hooks](modules/platform-hooks.md)。Antigravity 沒有定義檔與強制，以 brief 的唯讀要求約束。

### 工作樹狀態

工作樹狀態放在 `~/.agent-workflow/worktrees/`，以工作樹為單位而不是以 session 為單位：`final-check`、`review-mark`、`pause` 是 agent 從 shell 呼叫的 CLI，拿不到 hook payload 的 session id，只能依工作樹找到狀態。狀態只能經由 runtime 寫入；指紋與變更範圍一律由 runtime 依目前工作樹重算，不接受呼叫端傳入。欄位與放行條件見 [workflow runtime](modules/workflow-runtime.md)。

只適用單一平台的設定放在 `adapters/<platform>/`，只安裝到該平台自己的目錄；共用位置（`~/.agents/`、`~/.agent-workflow/runtime/`）只放跨平台共用的內容，見 [managed skill installation](modules/managed-skill-installation.md)。

## 判斷與確認的 trust boundary

三件事本框架明確不保證：

- **規格是否經使用者確認**：規格確認留在對話裡，runtime 不記錄核准。「非小修改未確認前不動手」是 `AGENTS.md` 的規則。`review-mark --prepare --spec` 的檔案或文字由主 agent 提供，系統不驗證它是不是使用者的原文；reviewer 拿到的需求與規格，可信度就是主 agent 抄錄的誠實程度。
- **Reviewer 的獨立性與資安判斷**：`review-mark` 由主 agent 提交，runtime 不檢查這一輪是否真的派了獨立 subagent，也不檢查 reviewer 回報了什麼或有沒有看完。runtime 保證的是 review 紀錄綁定當下程式與文件的指紋，之後再改就失效；reviewer 的輸入由系統產生（brief），Claude 的 hook 在派工時把 prompt 換成 brief。唯一讀回 reviewer 回報的是 code reviewer 的最後一行「資安邊界：是／否＋依據」，它決定結束前是否要多一次 security review：Claude 上 `security-boundary` hook 從回報讀到的判斷優先（只收自 hook 換入的 brief 的那次派工）；hook 沒讀到時仍接受主 agent 在 `--result pass` 帶的 `--security-boundary yes|no`（Codex 與 Antigravity 一律如此），這條路徑要相信主 agent 照實填，兩者衝突時以 hook 讀到的為準。犧牲兩處：漏派 security review 取決於 code reviewer 的判斷；security 有 finding 時，主 agent 先記 `--result fail --role security`、修正後再記 `--result pass --role security`（沒有 fail 紀錄就改了程式，pass 會被拒絕），這段修正沒有 reviewer 看過，只靠 `final-check`。沒有 subagent 的平台由主 agent 執行並在結束回報標明。
- **暫停理由是否合理**：`pause` 只記錄理由並讓下一次結束放行一次，不過濾內容。哪些不算暫停寫在 workflow skill，理由寫進結束回報由使用者判斷。agent 在開發完畢時宣告暫停是已知的漏洞，百分之百的保證要靠提交時的 CI。

開發中的測試選得夠不夠、TDD 順序是否正確、碰到哪些風險，由 agent 判斷、reviewer 核對；最後的檢查由 runtime 決定範圍並確認通過。

## Hook trust boundary

`final-check` 會執行 repo 內 `.agent-workflow.json` 宣告的指令，沒有宣告時執行偵測到的 `make check`、`npm test` 或 `go test ./...`，都沒有時執行 agent 以 `--command` 提出的指令（輸出與紀錄標明這是 agent 提出的指令與理由），以使用者的權限執行；clone 他人的 repo 時要先看過這份設定與 `Makefile`、`package.json` 再執行 `final-check`。runtime 在執行前先印出完整計畫（每個指令與附加的環境變數名稱），並拒絕 `env` 設定 `PATH`、`PATHEXT`、`COMSPEC`、`NODE_OPTIONS`、`NODE_PATH`、`BASH_ENV`、`ENV`、`GOFLAGS`、`GOROOT`、`GOTOOLCHAIN`、`PYTHONPATH`、`RUBYOPT`、`PERL5OPT`、`JAVA_TOOL_OPTIONS`、`LD_*`、`DYLD_*`、`GIT_*`；這讓計畫看得見，不是沙箱。

`stop-check` 是唯一會擋下 agent 結束的 hook，三個平台都註冊。相對基準改過程式時，要符合「開發完畢」（`pass` 的 review 紀錄，且 code reviewer 判斷涉及資安邊界時另有 `security` 的 `pass`，或純非邏輯變更的略過理由；review 通過後以目前程式通過的 `final-check`）或「暫停」才放行；擋下時列出缺少的項目與可直接執行的補救指令。同一組缺少項目連續擋下 8 次後放行一次並列出仍缺的項目，避免 agent 卡死；Antigravity 只在 `terminationReason` 為 `NO_TOOL_CALL` 時檢查；hook 自身出錯時放行並說明原因。

`review-guard` 另外在 Claude 與 Codex 的 `PreToolUse` 擋下 `code-reviewer`、`security-reviewer` 兩種 subagent 的非唯讀工具呼叫，讓 reviewer 唯讀；這條快速路徑只看 payload，不讀狀態檔、不取鎖、不跑 git。其餘只有三種呼叫會讀工作樹狀態：Claude 的主 agent 以 `Agent`／`Task` 派 reviewer 時，把 `prompt` 換成 `review-mark --prepare` 產生的 brief（沒有對應目前指紋的 prepare 就擋下）；Claude 的 `PostToolUse` `security-boundary`（matcher `Agent|Task`，只處理 `code-reviewer`）讀回報最後一行的資安邊界判斷並存進狀態，不輸出；以及主 agent 第一次編輯某目錄的程式檔案時，Claude 的 `PostToolUse` `lookup-context`（matcher `Edit|Write|MultiEdit|NotebookEdit`）與 Codex 的 `PreToolUse` `review-guard` 不擋編輯，只在工具結果旁附上前 5 筆相關文件與一行收尾順序，結束時不檢查 Lookup。Codex 的 payload 欄位與工具名稱依 openai/codex 原始碼（commit a288a05）查證，尚未在實際 Codex 執行中驗證，見 [platform hooks](modules/platform-hooks.md)。其餘 hook 只注入 context，不阻擋操作：`session-start` 建立或沿用工作樹基準並提示未完成的變更，`locale-context` 在每次提交訊息時注入臺灣用詞清單（Antigravity 在 session 開始時），`memory-context` 注入其他平台的原生記憶。注入內容緊接在要寫的回覆之前，讓 agent 不必多一次工具往返；回覆送出後不再檢查或要求修正，因為那時回覆已經顯示給使用者。用詞清單每一輪都進 context，所以只收錄不需要例外就能判斷的中國用語（收錄條件在 vocabulary.md）；語言核心規則常駐 `AGENTS.md`，不由 hook 重複注入。

平台模板的 `PreToolUse` 只註冊 `review-guard`，不註冊 Git guard；`PostToolUse` 只有 Claude 註冊 `security-boundary` 與 `lookup-context`。Git 操作授權由 [AGENTS.md](../AGENTS.md) 的規則管理，平台放行不代表使用者授權。Claude 另由 installer 把破壞性 Git 指令寫進 `permissions.ask`，讓平台跳出確認。平台權限由平台管理；agent 行為規則不是 shell sandbox。安裝與舊 hook 清理契約見 [platform hooks](modules/platform-hooks.md)。

## 文件路由

文件只摘要並指向 authority，不複製 workflow 規則或 contract。

`project-doc Lookup` 把 `covers` 命中的文件放在 `docs`（有沒有 `doc_type` 都算，附 `description`），把提到本次路徑但還沒有卡片的專案原有文件放在 `related_unindexed`（只出現在 Lookup、brief 與編輯時的提示），把 `architecture`／`glossary` 放在 `overview_candidates`，沒有文件涵蓋的路徑放在 `uncovered`。卡片是 frontmatter 的 `description` 與 `covers`，`doc_type` 選填；`project-doc Index` 由卡片產生本文件下方的索引區塊。`review-mark --prepare` 的 brief 與編輯時的提示只列前 5 筆相關文件（`docs` 在前，再補 `related_unindexed`；`related_unindexed` 本身也只留前 5 筆）；`stop-check` 的擋下訊息附帶 `docs`（路徑、`description` 與 `matched_by`）與 `uncovered`，都是只讀提醒，不含 `overview_candidates`；`uncovered` 排除測試、生成檔、`docs/` 本身與 repo metadata 這類不需要文件涵蓋的路徑。不要求回填，結束時也不檢查專案文件的格式；`project-doc --action Check` 供手動確認。文件類型與區塊依 [project-docs](../.agents/skills/project-docs/SKILL.md)。

修改 agents、skills、hooks 或 workflow contract 前，先讀本文件，再依目標路徑讀取其 owner 文件。

## Framework 變更政策

本 framework 只用於維護本 repo 的規則：任何對 agents、skills、hooks、runtime 或 workflow contract 的修改都要由證據驅動，不由推測驅動。修改的 PR 在理由中寫出下列四項，不另建 schema 或審查角色：

```text
trigger:        regression | gate-cost | platform-contract | contract-test
evidence:       實際的 session、regression、platform contract 或 failing test
minimal_change: 為什麼這是能解決該證據問題的最小修改
non_goals:      本次明確不順便處理的項目
```

四項都寫不出來時，代表還沒有值得改動 framework 的證據。

新增或擴充 subsystem（例如新 CLI 指令、新固定 hook）前，先確認它是在擴充 [Contract owner](#contract-owner) 已列出的既有 authority，還是在建立第二個 authority；後者預設不允許。新的機械要求加進 `stop-check` 的放行條件，不另建平行的 gate。新 CLI 指令需說明既有指令為何無法擴充。

新增預設每次都執行的固定成本（固定 hook、每次都要做的步驟）時，需同時指出它取代了哪個既有步驟。

## 安裝與升級

Repo 內技能的必裝與平台範圍契約見 [managed skill installation](modules/managed-skill-installation.md)。其他框架（ponytail、hallmark、design-and-refine 等）不複製進本 repo，只在 `adapters/upstream-manifest.json` 記錄上游位置與各平台的安裝指令，見 [upstream integrations](modules/upstream-integrations.md)。

升級不遷移舊版資料：舊版的 task 資料夾與共用記憶原樣保留、不再讀取；舊的 hooks、runtime 檔案與 `retired_skills` 列出的技能在 Install／Repair 時移除，使用者改過的檔案保留。managed state 記錄 package version、runtime hash、Node 路徑、platform targets 與 selected skills。Repair 從目前的 repo checkout 取 source；只有已安裝的 runtime 自我 repair 時才使用記錄的 source。

## Memory 的有界選取

記憶一律寫進各平台自己的原生記憶，專案決策與業務規則寫進專案 `docs/`；`~/.agent-workflow` 不保存記憶。`memory-context` 只讀取，把其他平台的原生記憶注入目前平台：自己平台的記憶由平台原生載入，不重複注入。

自動注入分兩層，總量 1,500 字元：全文最多 5 筆、1,200 字元，標題索引最多 10 筆、300 字元。通用與專案記憶依來源範圍判斷，安裝器寫入入口檔的受管區塊不當成記憶。同一 session 已注入的記憶以 `os.tmpdir()` 的標記跳過，壓縮後重設。索引裡的項目需要全文時以 `memory-context --query` 主動查詢；詞彙比對不宣稱語意搜尋，也沒有持久索引。來源路徑與規則見 [workflow runtime](modules/workflow-runtime.md)。

## 模組文件索引

由 `agent-workflow project-doc --action Index` 依文件卡片產生，不手動編輯區塊內容。

<!-- agent-workflow:doc-index:start -->
- [Managed skill installation](modules/managed-skill-installation.md)：技能與入口檔的安裝、升級、驗證與解除安裝；改 installer 或 managed manifest 前先讀（covers: adapters/managed-manifest.json, adapters/codex/, src/installer.ts, tests-node/installer.test.mjs, tests-node/skills.test.mjs, tests-node/claude-delegation.test.mjs, tests-node/reviewer-agents.test.mjs, tests-node/antigravity-delegation.test.mjs, tests-node/entrypoint-content.test.mjs, tests-node/platform-isolation.test.mjs, README.md）
- [Platform hooks](modules/platform-hooks.md)：各平台 hook 的註冊、安裝與清理、Claude 的 permissions.ask；改 adapters 或 hook 模板前先讀（covers: adapters/claude/, adapters/codex/, adapters/antigravity/, src/locale-hooks.ts, src/review-guard.ts, tests-node/adapters/, tests-node/locale-hooks.test.mjs, tests-node/review-guard.test.mjs, tests-node/review-brief.test.mjs）
- [程式測試](modules/testing.md)：測試範圍、執行入口與 CI；改測試或 CI 設定前先讀（covers: tests-node/, scripts/run-tests.mjs, package.json, .github/workflows/ci.yml）
- [Upstream integrations](modules/upstream-integrations.md)：選用上游框架的安裝整合；改 upstream manifest 或 --integration 前先讀（covers: adapters/upstream-manifest.json, src/installer.ts, src/cli.ts）
- [Workflow runtime](modules/workflow-runtime.md)：工作樹狀態、final-check、review-mark、pause、session-start、stop-check、scratch、記憶與專案文件的 Lookup、檢查與索引；改 runtime 程式與其測試前先讀（covers: src/cli.ts, src/hook-entry.ts, src/worktree-state.ts, src/worktree-commands.ts, src/review-brief.ts, src/worktree-hooks.ts, src/scratch.ts, src/test-plan.ts, src/usage.ts, tests-node/test-plan.test.mjs, src/path-guard.ts, src/core.ts, src/memory.ts, src/native-memory.ts, src/project-doc.ts, src/doc-index.ts, src/contract-lint.ts, tests-node/worktree-enforcement.test.mjs, tests-node/review-brief.test.mjs, tests-node/memory.test.mjs, tests-node/scratch.test.mjs, tests-node/project-doc.test.mjs, tests-node/cli-contract.test.mjs）
<!-- agent-workflow:doc-index:end -->

## 使用文件索引

- [使用指南](usage.md)：開發流程、檢查、review、暫停與記憶。
- [安裝與維護](installation.md)：環境需求、安裝選項與本機資料位置。
- [版本演進](history.md)：完整歷史與各階段的改變。
