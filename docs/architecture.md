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
| 最後檢查的 CI 設定檔清單 | `src/test-plan.ts` |
| 技能 catalog、必裝與退役清單 | `adapters/managed-manifest.json` |
| 各平台 hook 註冊 | `adapters/<platform>/` 的 templates |
| 給 agent 讀的流程 | `.agents/skills/` 與 `AGENTS.md` |

`contract-lint` 以 `commandOptions` 為真相來源，檢查 `.agents/`、`adapters/`、`docs/`、`README.md` 與 `AGENTS.md` 引用的指令與選項是否存在、本機連結是否有目標，以及是否還提到已移除的指令、hook 或 skill。日期化的歷史、討論與計畫文件（`docs/history.md`、`docs/discussions/`、`docs/plans/`）描述的是當時的契約，不在檢查範圍。

Node.js 22 以上是唯一 runtime（`package.json` 的 `engines.node`），沒有 runtime 相依套件。`src/` 是 TypeScript 原始碼，建置成兩個 ESM bundle：`dist/agent-workflow.mjs` 是完整 CLI，`dist/agent-workflow-hook.mjs` 只含 `session-start`、`stop-check`、`prompt-context`、`locale-context`、`review-guard`、`security-boundary`、`lookup-context`、`commit-context` 需要的程式，讓每次 session 開始、結束、訊息與工具呼叫不必載入安裝器。完整 CLI 在確認指令與選項後才動態載入對應模組。

已安裝的 hooks 只執行 managed state 記錄的 Node 絕對路徑與這兩個 bundle，不依賴 repo、`node_modules` 或 npx cache。安裝另把 `agent-workflow.mjs` 原封不動複製到 npm 全域目錄成為 `agent-workflow`（Windows 另加 `.cmd` 包裝），安裝紀錄與 Verify 以 SHA-256 核對。

## 架構設計方向

以「可機械判定的交給程式、需要理解的交給 agent、需要決策的交給使用者」為分界線：

- **程式**只做能機械判定的事：決定最後檢查的時機（review 通過後才執行），親自執行 agent 給的檢查指令並記錄結果與程式碼指紋、review 與暫停紀錄，並以這些紀錄決定放行。程式強制點有兩個時機，共用同一組條件：agent 結束時（`stop-check`，三個平台），以及 agent 執行 `git commit` 前（`review-guard`，Claude 與 Codex）。
- **agent** 判斷規格要寫多深、開發中與最後要跑哪些測試、改哪些文件、碰到哪些風險；判斷類規則寫成原則，由獨立 reviewer 檢查結果。
- **使用者**確認高影響修改的規格與具體例子（範圍見 [AGENTS.md](../AGENTS.md) 的「硬護欄」）、授權 Git 操作、在結束回報中看到驗證缺口與暫停理由。

在不降低輸出品質、正確性、必要安全邊界與可驗證性的前提下，選擇 token 與執行時間最少的完整路徑；沒有改變決策或增加證據的步驟不執行。

不為了滿足某條需求而做高成本、低效益的設計。一個機制花費的時間、token 或維護成本過高時，先找成本較低、能達到相近效果的替代做法；找不到時，明確做出取捨並寫下犧牲了什麼，不為了完整而保留。

採用漸進式揭露：所有場景共用的短規則留在 `AGENTS.md`；只適用於特定場景的流程放進 skill，由明確的 trigger 指向並在需要時讀取。不為少數場景把不相關內容放進每次 session 的常駐 context。

## 責任邊界

### Subagent 與責任範圍

主對話是單一 agent loop：讀取、規劃、實作與驗證預設由它自己完成，只有 [AGENTS.md](../AGENTS.md) 的「Subagent」段落列出的情況才派平台原生 subagent。何時派、怎麼派（模型級別、brief、核對回報）皆由該段落決定，三個平台採用同一套規則；模型由主 agent 依任務需要的判斷量選擇，runtime 不記錄也不檢查是否委派或用了哪個模型。

主 agent 負責整合、記錄檢查與派工。需要獨立審查時，每輪、每個角色都要另派全新的 reviewer。

`code-reviewer` 與 `security-reviewer` 是 Claude Code 與 Codex 的原生 agent 類型，Installer 只安裝這兩個 reviewer 定義檔，由 `review-guard` 的 `PreToolUse` hook 強制唯讀，見 [platform hooks](modules/platform-hooks.md)。Antigravity 沒有定義檔與強制，以 brief 的唯讀要求約束。

### 工作樹狀態

工作樹狀態放在 `~/.agent-workflow/worktrees/`，以工作樹為單位而不是以 session 為單位：`final-check`、`review-mark`、`pause` 是 agent 從 shell 呼叫的 CLI，拿不到 hook payload 的 session id，只能依工作樹找到狀態。狀態只能經由 runtime 寫入；指紋與變更範圍一律由 runtime 依目前工作樹重算，不接受呼叫端傳入。欄位與放行條件見 [workflow runtime](modules/workflow-runtime.md)。

只適用單一平台的設定放在 `adapters/<platform>/`，只安裝到該平台自己的目錄；共用位置（`~/.agents/`、`~/.agent-workflow/runtime/`）只放跨平台共用的內容，見 [managed skill installation](modules/managed-skill-installation.md)。

## 判斷與確認的 trust boundary

下列事項本框架明確不保證：

- **規格是否經使用者確認**：規格確認留在對話裡，runtime 不記錄核准。哪些修改須先確認是 `AGENTS.md` 的規則。`review-mark --prepare --spec` 的檔案或文字由主 agent 提供，系統不驗證它是不是使用者的原文，只比對正文有沒有改變，改變時先前的審查全部失效；reviewer 拿到的需求與規格，可信度就是主 agent 抄錄的誠實程度。
- **Reviewer 的獨立性與資安判斷**：`review-mark` 由主 agent 提交。Claude 上沒有派工紀錄時拒絕記錄結果，Codex 與 Antigravity 沒有派工紀錄，結果標為未驗證。runtime 不檢查 reviewer 回報了什麼或有沒有看完。runtime 保證的是 review 紀錄綁定當下程式與文件的指紋，之後再改就失效；reviewer 的輸入由系統產生（brief）。只讀回報告最後一行的判斷：code reviewer 判斷是否要做 security review，只審資安修正的 security reviewer 判斷是否要補 code review。沒有讀回時改信主 agent 帶的選項，系統無法驗證。犧牲一處：規格沒有標明資安邊界時，漏派 security review 取決於 code reviewer 的判斷。判斷來源與 security finding 後的流程見 [workflow runtime](modules/workflow-runtime.md)。無法派獨立 reviewer 時，依 [review](../.agents/skills/workflow/review.md) 保留未完成狀態。
- **自審與沿用的理由是否合理**：小修改與非程式修改由主 agent 自審並留下理由，結束時顯示給使用者。SQL、migration、設定檔與 CI 由程式依路徑判定，不能自審。review 之後只改文件或測試，由程式比對檔案摘要確認。是否真的是小修改、是否只改漏洞本身、能不能只跑輕量檢查，由主 agent 判斷。
- **多次未通過是否同一起因**：同一份修改有 3 個版本的 review 未通過時，runtime 附上歷次摘要並提示 agent 判斷起因，不檢查判斷是否正確。滿 5 個版本時不論起因都拒絕送審，避免 agent 一直把同一個問題當成不同起因。
- **修正是否超出規格的範圍**：`review-mark --prepare` 列出先前各輪都沒審過的產品檔，讓範圍擴大看得見。是否在規格的 Scope 內由主 agent 判斷，runtime 不擋下送審。
- **使用者是否決定如何繼續**：停止後要附上寫入決定的規格與 `--reconfirmed` 才能再送審，runtime 不驗證使用者是否真的確認。
- **暫停理由是否合理**：`pause` 只記錄理由，在程式改變前持續放行，不過濾內容。哪些不算暫停寫在 workflow skill，理由寫進結束回報由使用者判斷。agent 在開發完畢時宣告暫停是已知的漏洞，百分之百的保證要靠提交時的 CI。

開發中的測試選得夠不夠、TDD 順序是否正確、碰到哪些風險，由 agent 判斷、reviewer 核對；最後的檢查由 agent 依 [testing](../.agents/skills/testing/SKILL.md#選擇範圍) 選擇範圍，runtime 執行並記錄是否通過。

## Hook trust boundary

`final-check` 執行 agent 以 `--command` 給的指令，以使用者的權限執行；要跑哪些指令需要讀懂這次的修改與專案（CI 設定、README、`Makefile`），所以交給 agent 判斷，不由 runtime 依建置工具偵測，也不讀框架專屬的設定檔。runtime 負責實際執行、判定結果並綁定程式碼指紋；犧牲的是指令由 agent 決定，系統不檢查選的範圍是否正確，也不檢查是否涵蓋全部的整合測試，漏掉時要靠結束回報列出的指令與 PR 的 CI 發現。執行前先印出完整計畫，這讓計畫看得見，不是沙箱。

`stop-check` 是唯一會擋下 agent 結束的 hook，三個平台都註冊：相對基準改過程式時，檢查是否已完成審查與驗證、已暫停或正在等待審查、背景 subagent 與背景 `final-check`。缺項時列出補救指令。同一對話在同一工作樹因同一問題連續被擋 5 次，改請 agent 回報問題並轉人工處理。允許結束回合交接，工作仍未完成。hook 自身出錯時放行，Claude Code 與 Codex 顯示原因，Antigravity 的放行回覆無法附帶訊息。放行條件與各平台差異見 [workflow runtime](modules/workflow-runtime.md)。

commit 前檢查補上 `stop-check` 看不到的缺口：commit 之後基準以新的 HEAD 重建，沒審過的修改不再被追蹤，也無法補審。它防的是漏做，不是刻意繞過：腳本或其他程式間接執行的 `git commit`、同一個指令先改檔再 commit、沒有狀態檔的工作樹、以別名或連結指到的目錄、要由 shell 執行後才知道的目錄，以及合併、rebase、cherry-pick 產生的內容都不檢查。它只看工作是否完成，不判斷使用者是否授權 commit。使用者自己執行的 commit 不經過 hook。無法判斷時放行並當場顯示原因。

`review-guard` 在 Claude 與 Codex 擋下 reviewer subagent 的非唯讀工具呼叫（讓 reviewer 唯讀）、編輯目標明確指向同一儲存庫其他工作樹的操作，以及未完成的 `git commit`，並在 Claude 把派 reviewer 的 prompt 換成系統產生的 brief；`security-boundary` 與 `review-guard` 讀回 reviewer 報告最後一行的判斷；`lookup-context`（Codex 由 `review-guard` 兼任）依實際編輯的程式路徑提示同一對話尚未顯示的相關文件，不擋編輯。其餘 hook 只注入 context，不阻擋操作：`session-start` 建立或沿用工作樹基準，並一併注入臺灣用詞清單（Antigravity 另併入其他平台的原生記憶）；`prompt-context`（Claude 與 Codex 的 `UserPromptSubmit`）在單一行程中依訊息注入相關原生記憶，區分 Git 提及與操作需求。用詞清單與記憶均於壓縮後重新注入，不重複帶出已注入的項目；語言核心規則常駐 `AGENTS.md`，不由 hook 重複注入。各 hook 的事件、matcher 與 payload 查證見 [platform hooks](modules/platform-hooks.md)。

平台模板的 `PreToolUse` 只註冊 `review-guard`，不註冊 Git guard；`PostToolUse` 只有 Claude 註冊 `security-boundary` 與 `lookup-context`，`SubagentStop` 也只有 Claude 對兩種 reviewer 註冊 `security-boundary`。Git 操作授權由 [AGENTS.md](../AGENTS.md) 的規則管理，平台放行不代表使用者授權。Claude 另由 installer 把破壞性 Git 指令寫進 `permissions.ask`，讓平台跳出確認。平台權限由平台管理；agent 行為規則不是 shell sandbox。安裝與舊 hook 清理契約見 [platform hooks](modules/platform-hooks.md)。

## 文件路由

文件只摘要並指向 authority，不複製 workflow 規則或 contract。

`project-doc Lookup` 依文件卡片（frontmatter 的 `description` 與 `covers`）找出涵蓋本次路徑的文件，`project-doc Index` 由卡片產生本文件下方的索引區塊；review brief 與編輯時的提示附帶相關文件供查閱。查找相關文件時略過 `.worktrees/` 下的其他工作樹。`stop-check` 不查詢文件。不要求回填，結束時也不檢查專案文件的格式；`project-doc --action Check` 供手動確認。輸出欄位與上限見 [workflow runtime](modules/workflow-runtime.md)，文件類型與區塊依 [project-docs](../.agents/skills/project-docs/SKILL.md)。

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

新增或擴充 subsystem（例如新 CLI 指令、新固定 hook）前，先確認它是在擴充 [Contract owner](#contract-owner) 已列出的既有 authority，還是在建立第二個 authority；後者預設不允許。新的機械要求加進 `stop-check` 與 commit 前檢查共用的放行條件，不另建平行的 gate。新 CLI 指令需說明既有指令為何無法擴充。

新增預設每次都執行的固定成本（固定 hook、每次都要做的步驟）時，需同時指出它取代了哪個既有步驟。

## 安裝與升級

Repo 內技能的必裝與平台範圍契約見 [managed skill installation](modules/managed-skill-installation.md)。其他框架（ponytail、hallmark、design-and-refine 等）不複製進本 repo，只在 `adapters/upstream-manifest.json` 記錄上游位置與各平台的安裝指令，見 [upstream integrations](modules/upstream-integrations.md)。

升級不遷移舊版資料：舊版的 task 資料夾與共用記憶原樣保留、不再讀取；舊的 hooks、runtime 檔案與 `retired_skills` 列出的技能在 Install／Repair 時移除，使用者改過的檔案保留。退役共用技能只有在內容可核對、未改動且無已知連結時才移至 migrations 的 canonical 備份。managed state 記錄 package version、runtime hash、Node 路徑、platform targets 與 selected skills。Repair 從目前的 repo checkout 取 source；只有已安裝的 runtime 自我 repair 時才使用記錄的 source。

## Memory 的有界選取

記憶一律寫進各平台自己的原生記憶，專案決策與業務規則寫進專案 `docs/`；`~/.agent-workflow` 不保存記憶。`memory-context` 只讀取，把其他平台的原生記憶注入目前平台：自己平台的記憶由平台原生載入，不重複注入。

自動注入有總量上限，分全文與標題索引兩層；同一 session 已注入的記憶不重複，索引裡的項目需要全文時以 `memory-context --query` 主動查詢。詞彙比對不宣稱語意搜尋，也沒有持久索引。上限、來源路徑與規則見 [workflow runtime](modules/workflow-runtime.md)。

## 模組文件索引

由 `agent-workflow project-doc --action Index` 依文件卡片產生，不手動編輯區塊內容。

<!-- agent-workflow:doc-index:start -->
- [產品開發流程](flows/project-lifecycle.md)：從產品討論、跨 repo 規格與排程到任務接手、設計驗收及合併對帳（covers: .agents/skills/project-planning/, .agents/skills/project-bootstrap/, .agents/skills/knowledge-management/, .agents/skills/project-management/, .agents/skills/design-management/, .agents/skills/task-execution/, .agents/skills/project-docs/）
- [安裝與維護](installation.md)：各平台的安裝、更新與移除步驟，以及選裝技能與 MCP 設定（covers: src/installer.ts, src/installer-mcp.ts, adapters/managed-manifest.json）
- [Managed skill installation](modules/managed-skill-installation.md)：技能與入口檔的安裝、升級、驗證與解除安裝；改 installer 或 managed manifest 前先讀（covers: adapters/managed-manifest.json, adapters/codex/, src/installer.ts, src/installer-mcp.ts, tests-node/installer.test.mjs, tests-node/installer-mcp.test.mjs, tests-node/cli-install.test.mjs, tests-node/skills.test.mjs, tests-node/claude-delegation.test.mjs, tests-node/reviewer-agents.test.mjs, tests-node/antigravity-delegation.test.mjs, tests-node/entrypoint-content.test.mjs, tests-node/platform-isolation.test.mjs, README.md）
- [Platform hooks](modules/platform-hooks.md)：各平台 hook 的註冊、安裝與清理、Claude 的 permissions.ask；改 adapters 或 hook 模板前先讀（covers: adapters/claude/, adapters/codex/, adapters/antigravity/, src/commit-context.ts, src/locale-hooks.ts, src/review-guard.ts, tests-node/adapters/, tests-node/commit-check.test.mjs, tests-node/commit-context.test.mjs, tests-node/locale-hooks.test.mjs, tests-node/review-guard.test.mjs, tests-node/review-brief.test.mjs, tests-node/tool-paths.test.mjs）
- [程式測試](modules/testing.md)：測試範圍、執行入口與 CI；改測試或 CI 設定前先讀（covers: tests-node/, scripts/run-tests.mjs, package.json, .github/workflows/ci.yml）
- [Upstream integrations](modules/upstream-integrations.md)：選用上游框架的安裝整合；改 upstream manifest 或 --integration 前先讀（covers: adapters/upstream-manifest.json, src/installer.ts, src/cli.ts）
- [Workflow runtime](modules/workflow-runtime.md)：工作樹狀態、final-check、review-mark、pause、session-start、stop-check、scratch、記憶與專案文件的 Lookup、檢查與索引；改 runtime 程式與其測試前先讀（covers: src/cli.ts, src/hook-entry.ts, src/worktree-state.ts, src/worktree-commands.ts, src/review-brief.ts, src/worktree-hooks.ts, src/scratch.ts, src/test-plan.ts, src/usage.ts, tests-node/test-plan.test.mjs, src/path-guard.ts, src/core.ts, src/memory.ts, src/native-memory.ts, src/project-doc.ts, src/doc-index.ts, src/contract-lint.ts, tests-node/worktree-baseline.test.mjs, tests-node/worktree-lock.test.mjs, tests-node/worktree-review.test.mjs, tests-node/worktree-failed-rounds.test.mjs, tests-node/worktree-spec-change.test.mjs, tests-node/worktree-security-review.test.mjs, tests-node/worktree-sessions.test.mjs, tests-node/worktree-stop.test.mjs, tests-node/tool-paths.test.mjs, tests-node/helpers/worktree.mjs, tests-node/review-brief.test.mjs, tests-node/review-history.test.mjs, tests-node/memory.test.mjs, tests-node/scratch.test.mjs, tests-node/project-doc.test.mjs, tests-node/cli-contract.test.mjs）
<!-- agent-workflow:doc-index:end -->

## 使用文件索引

- [使用指南](usage.md)：開發流程、檢查、review、暫停與記憶。
- [安裝與維護](installation.md)：環境需求、安裝選項與本機資料位置。
- [版本演進](history.md)：完整歷史與各階段的改變。
