---
doc_type: module
description: 技能與入口檔的安裝、升級、驗證與解除安裝；改 installer 或 managed manifest 前先讀
covers:
  - adapters/managed-manifest.json
  - adapters/codex/
  - src/installer.ts
  - src/installer-mcp.ts
  - tests-node/installer.test.mjs
  - tests-node/installer-mcp.test.mjs
  - tests-node/cli-install.test.mjs
  - tests-node/skills.test.mjs
  - tests-node/claude-delegation.test.mjs
  - tests-node/reviewer-agents.test.mjs
  - tests-node/antigravity-delegation.test.mjs
  - tests-node/entrypoint-content.test.mjs
  - tests-node/platform-isolation.test.mjs
  - README.md
---

# Managed skill installation

## Responsibility

安裝器依 managed manifest 選取 repo 內的技能，實體只放在 `~/.agents/skills/<name>`；各平台技能目錄以逐技能 Junction（Windows）或 symlink（其他系統）指向該實體。上游框架另見 [upstream integrations](upstream-integrations.md)。

## Entrypoints

`install` 與 `repair` 共用 `src/installer.ts` 的安裝流程。入口檔由 repo 的 `AGENTS.md` 產生：帶 `<!-- repo-only -->` 的行與指向未安裝 skill 的 `<!-- skill:<name> -->` 行不寫入，`.agents/` 連結改寫成 `~/.agents/`，在任何專案都解析得到。`required: true` 的技能自動加入選取清單，不受 `--skills` 省略影響。Manifest 的 unmanaged_skills 清單列出留在 repo、但不在 catalog 也不安裝的技能，只在編輯本 repo 時讀取；已安裝過的同名技能另列進 retired_skills，repair 時移除。

產生的內容只寫入 `~/.agents/AGENTS.md`，各平台入口檔不複製這份內文。Claude 的 `CLAUDE.md` 支援 `@~/...` 引入語法，managed 區塊只引入共用入口。Antigravity 的 `GEMINI.md` 支援 `@[label](path)` 引入語法並以規則檔所在位置解析相對路徑，所以共用入口採 installer 依 `GEMINI.md` 所在目錄算出的相對路徑（例如 `@[AGENTS.md](../.agents/AGENTS.md)`）。

平台專屬的設定放在 `adapters/<platform>/`。三個平台都沒有專屬的派工設定，也不設定預設模型；模型由主 agent 依 [AGENTS.md](../../AGENTS.md) 逐次判斷。

Codex 的全域入口 `~/.codex/AGENTS.md` 以絕對路徑指向 `~/.agents/AGENTS.md`。開始工作前先讀共用入口，只有在能確認本次對話已載入該檔目前的完整內容（含自訂文字）時才沿用。僅有相同版本號、專案規則或區塊雜湊，都無法證明已載入全文。

安裝產物與 Verify 不證明一次任務實際有沒有派 subagent。

## Flow

- `skills.<name>.platforms` 是可選的非空平台清單，值為 `Claude`、`Codex`、`Antigravity`；省略時適用所有平台。無效清單使安裝失敗，避免錯誤設定被當成全平台安裝。
- 選取的技能保存於 canonical `~/.agents/skills`；建立平台連結時套用清單，不連結整個 skills 根目錄。
- 三個平台共用 12 個必裝技能，包含 `prompt-context`（與 `commit-context`）hook 會讀的 `git-commit`。標記 `bundle: "agentic-sdlc"` 的 5 個技能整組選裝，操作方式見[安裝與維護](../installation.md#ai-驅動的專案生命週期管理系統)。`model-upgrade` 是單獨選裝的技能，以 `platforms` 限定 Claude；它的紀錄含個人設定，只寫在 `~/.claude/backups/model-upgrade/`，不放進技能目錄，更新時才不會隨技能搬移或進入 repo。
- Claude 的 install／repair 會把 `adapters/claude/settings.permissions.json` 的 `permissions.ask` 規則補進設定並記錄在 `managed-runtime.json`，uninstall 只移除記錄的規則；另補一條只涵蓋 review 內容副本目錄的 `permissions.allow` Read 規則，讓 Claude reviewer 讀得到副本；細節見 [platform hooks](platform-hooks.md)。
- `retired_skills` 列出的技能不進入 catalog 或既有技能匯入流程，明確指定其名稱時依未知技能處理。清單包含早期移除的技能、v8 整併的 8 個技能，以及之後整併進 `AGENTS.md` 與 `diagnosing-bugs` 的 `delegation`、`fix-convergence`；完整名單以 manifest 為準。
- Repair／Install 只處理選取平台的舊連結與普通副本。舊連結須符合前次納管路徑、目標及雜湊，且 canonical 完整內容未改動才移除。舊普通副本須所有檔案與目錄皆符合紀錄，才搬到 migrations 備份。使用者修改、額外內容、錯誤目標或未知來源保留，不重新匯入，輸出的 `retired_skills` 以 `preserved` 回報。dry-run 只回報 `planned`，未選取平台維持原狀。
- 退役的共用技能若仍符合全部納管紀錄，且共用與各平台技能目錄（含先前安裝位置）已無連結指向該技能或其子目錄，就搬到 `skill_backup` 下的 `canonical/<name>` 並移除原檔案紀錄。這也適用於先前只移除平台連結的安裝。逐層檢查普通子目錄，遇到連結只核對目標，不沿連結遞迴。目錄無法核對或備份路徑有連結時保留原檔，`notices` 列出預計或實際備份的路徑。
- 搬移其他退役共用技能或寫入安裝紀錄失敗時，依相反順序還原已搬移的共用技能。原路徑被占用、路徑遭重新導向、備份已變更或無法搬回時，保留現況並回報原路徑與備份位置。已移除的平台連結不重建，重試時仍可依原安裝紀錄核對共用技能。
- 自訂 `--state-root` 的備份位置若與共用、目前或先前的平台技能目錄實際路徑重疊，預覽和正式執行都會提示並保留需要搬移的退役技能原檔。可安全解除的受管連結照常移除。
- 退役技能的舊版實體副本只由退役流程整份備份。搬移平台時，舊位置的實體副本留在原處，避免一般清理逐檔刪除。
- 變更平台安裝位置時，舊位置若仍有連結引用退役技能，將該技能名稱寫入 `managed-runtime.json` 的 `retained_retired_skills`。舊位置無法核對時保守保留所有退役共用技能。若舊位置與備份位置重疊，另記 `retirement_backup_overlap`，同一份安裝紀錄下所有平台的退役副本與共用技能都保留。之後的 Repair 沿用這些紀錄，不再掃描已解除納管的舊位置。即使後來手動移除該連結，也不自動搬移這些共用技能。
- 寫入前檢查所有選取平台：技能根目錄與共用技能必須是普通目錄；拒絕指向其他目標的既有連結、巢狀連結與不同內容的非 catalog 技能。
- 「普通目錄」的連結檢查只涵蓋受管 root 本身與其下的路徑：家目錄、state root、本次安裝的各平台 target 目錄，以及實際路徑（realpath）仍與安裝時記錄相同的先前 target（記在 managed state 的 `target_realpaths`；實際路徑改變的舊 target 不算受管 root）。多個受管 root 巢狀時檢查到最外層，例如家目錄內的 target 一路檢查到家目錄。受管 root 以上的路徑屬於系統或使用者，不檢查，例如 macOS 的暫存目錄位於系統連結 `/var` 之下；不在任何受管 root 底下的路徑仍一路檢查到檔案系統根目錄。scratch 使用同一個檢查（`src/path-guard.ts`）。
- 選取平台內既有的有效技能（根目錄有 `SKILL.md` 且名稱合法）也轉為共用實體連結。已安裝的 catalog 技能以 repo 更新 canonical；這不會額外將未選取的 optional 技能加入其他平台。非 catalog 技能合併缺少的檔案，不覆寫既有檔案；同一路徑內容不同時失敗並保留原狀。`.system` 與 plugin cache 不在這個流程內。
- 普通平台目錄先改名保存到 state 的 `migrations/skills-<timestamp>-<pid>/<platform>/<name>`，再建立連結；連結建立失敗會還原原目錄，不退回副本。跨磁碟改名不支援時保留原目錄並失敗。
- repo 是 catalog 技能的更新來源；canonical 內容不同時先完整備份到同一批次的 `canonical/<name>`。既有額外檔案保留。來源已刪除的檔案在更新該技能時處理：雜湊與紀錄相同就從 canonical 移除，並移除因此變空的子目錄；使用者改過的保留為額外檔案；已不存在的不做檔案操作。三種情況的紀錄都從 managed state 移除；雜湊相同卻刪除失敗的檔案保留紀錄，下次安裝再試。回復時先停止安裝器操作，移除平台連結再將備份目錄搬回原路徑；需回復共用版本時使用 canonical 備份。

### AI 驅動的專案生命週期管理系統

互動式 `install` 未指定 `--skills` 時詢問一次。明確選是、`--skills all` 或指定組內任一技能會啟用整組並設定 MCP。選否或只指定核心技能會移除本次所選平台的套件受管連結，同名的個人技能不匯入，共用實體和 MCP 設定保留。共用入口包含任一平台仍在使用的技能指標，載入時以目前平台的技能連結判斷是否選裝。

按 Enter、非互動安裝與 `repair` 未指定技能時，已安裝的平台依 `managed-runtime.json` 的連結紀錄各自還原選擇。新增平台沿用 `selected_skills`，這是上次操作所選平台的技能聯集。沒有紀錄時只裝核心。

`src/installer-mcp.ts` 在安裝寫入前檢查所有啟用平台的設定，只補缺少的 `github`、`penpot`、`playwright`；名稱相同或以 `<名稱>-` 開頭（不分大小寫，例如 `penpot-cloud`）的既有設定視為已有。設定路徑含連結、解析失敗或無法合併時指出檔案。寫入前再次核對原文，若有變動就停止。各平台依序寫入，全部完成後才建立技能連結。中途失敗時已補入的 MCP 設定會保留，確認內容後可重跑。`--dry-run` 在 `notices` 列出預計新增的名稱。MCP 設定由各平台持有，解除安裝時保留。

| 平台 | 設定位置 | 合併方式 |
| --- | --- | --- |
| Claude Code | 預設 `~/.claude.json`，自訂目錄用 `<target>/.claude.json` | JSON 的 `mcpServers` |
| Antigravity | `<target>/config/mcp_config.json` | JSON 的 `mcpServers` |
| Codex | `<target>/config.toml` | 保留原文並附加缺少的 `[mcp_servers.<名稱>]` 區段，重新解析確認。若 `mcp_servers` 使用無法擴充的行內表格，請先改成分段寫法。 |

安裝器同時預檢各選取平台既有 hook 設定檔的 JSON 格式。技能連結建立後才更新平台權限。建立連結或儲存安裝紀錄失敗時，逐項撤回本次新建、目標仍相符的選裝技能連結。連結已消失且路徑安全時也會將原有技能目錄從備份搬回。回復失敗時一併列出原始錯誤與未復原的路徑。其他已完成的設定寫入保留。

只裝核心時，若有未納管的連結指向同名共用技能，即使目標不存在，安裝器也會停止並指出路徑。確認歸屬後，先將該連結移出平台技能目錄，再重試安裝。保留連結指向的共用目錄與備份。

### Native agents

安裝器只產生 reviewer 的定義檔，讓 `code-reviewer` 與 `security-reviewer` 成為可指定的 agent 類型，並由 [platform hooks](platform-hooks.md) 的 `review-guard` 強制唯讀：

| 平台 | 來源 | 安裝位置 |
|---|---|---|
| Claude Code | `adapters/claude/agents/*.md`（`tools: Read, Grep, Glob`、`model: inherit`；Claude Code v2.1.251 起定義檔的 `model` 優先於 `CLAUDE_CODE_SUBAGENT_MODEL`，複審不會被預設 subagent 模型降級，較舊版本由環境變數覆蓋全部，見 [Choose a model](https://code.claude.com/docs/en/sub-agents#choose-a-model)；v2.1.257 起設定 `CLAUDE_CODE_SUBAGENT_MODEL_FORCE=1` 會忽略定義檔的 `model`，複審也改用強制指定的模型，見 [Run every subagent on one model](https://code.claude.com/docs/en/sub-agents#run-every-subagent-on-one-model)） | `<claude target>/agents/` |
| Codex | `adapters/codex/agents/*.toml`（`developer_instructions`，不關閉 shell 工具） | `<codex target>/agents/` |
| Antigravity | 不安裝 | 沒有辨識 subagent 的 hook |

定義檔以 `platform-reviewer` 紀錄管理，與已退役的 `platform-agent` 分開：目標路徑不存在、內容與來源相同、或仍是前次安裝記錄的內容時才寫入；其他內容（使用者改過的檔案，或安裝前就存在的同名檔）原樣保留、不建立紀錄，Install／Repair 在輸出的 `notices` 回報，並說明該 agent 類型仍會被 `review-guard` 限制為唯讀。`<target>/agents` 是連結時不寫入，同樣以 `notices` 回報。Uninstall 只移除雜湊仍相符的定義檔，並移除因此變空的 `agents/` 目錄；使用者自己的 agent 檔不動。

舊版安裝產生的角色檔（Claude 與 Codex 的 `agents/agent-workflow-*`），由選取該平台的 Install／Repair 依 `platform-agent` 紀錄移除，使用者改過的檔案保留。

npm package 保留 `adapters/<platform>/` 原始來源，共用 runtime 只保存 `adapters/` 最上層的 manifest，不保存任何平台子目錄或專屬設定；Install／Repair 從 repo 或 `managed-runtime.json` 記錄的 package／repo 來源讀取，來源缺失時明確失敗。Verify 檢查已產生的受管檔案與雜湊。

## Shared state

managed-runtime.json 的 selected_skills 記錄 repo 選取結果，不代表每個平台皆有安裝；files 保存實體檔案雜湊與 `platform-skill-link` 紀錄（path、target、target 路徑雜湊）。單平台 Repair 保留其他平台的紀錄；Verify 同時檢查連結身分與共用檔案內容。Verify 檢查 Node 執行檔紀錄，並比對 Claude Code 與 Codex 受管 handler 的事件、matcher 與命令，以及 Antigravity 的受管事件設定，並檢查已納管 skill Markdown 的本機引用是否有目標。保留使用者 hook，不要求安裝未選取的選用 skill。退役的 canonical 副本是回復資料，仍以原紀錄判斷可否安全退役，Verify 只查核現行受管產物。既有 file 紀錄仍可讀，完成全平台 Repair 才會轉完所有平台。

共用入口與所有平台入口以 `platform-entrypoint` 只保存受管區塊雜湊，Verify 檢查該區塊而容許使用者修改區塊外的文字。單平台 Repair 保留其他平台紀錄。

## Invariants and gotchas

- Repair 僅移除不再適用且仍指向預期 canonical 的 managed 連結；不透過 Junction 刪除檔案。舊普通副本只清除雜湊未變的 managed 檔案，保留使用者修改及未納管檔案。
- 來源已刪除檔案的清理只套用在本次有重新寫入的 canonical 技能（選取的技能與選取平台上已存在的 catalog 技能）。未重新寫入且未退役的技能維持原狀。
- 若 hook 檔或其上層路徑改成連結，Uninstall 會在清理前停止並回報路徑，保留安裝紀錄與 runtime 供還原路徑後重試。Uninstall 成功時移除 `managed-runtime.json`，避免單平台重裝沿用已移除的目標。保留 canonical 技能實體與 migrations 備份，僅移除仍屬預期目標的 managed 平台連結。錯誤目標、使用者替換的目錄或未知連結保留。
- Uninstall 先讀取並解析所有記錄平台的 hook 設定檔，任一檔無法解析時整體失敗，受管檔案、連結、runtime 與安裝紀錄都保留，修好設定檔後可重試；全部解析成功才寫入 hook 清理結果並移除受管檔案與 runtime。對 `managed-runtime.json` 記錄的每個平台移除 agent-workflow 寫入的 hook（Claude `settings.json`、Codex `hooks.json`、Antigravity `config/hooks.json`），使用者自己的 hook 與設定原樣保留；Claude 的 orchestration `additionalDirectories` 項目在同一次讀寫中移除。內容沒有變化就不寫檔，dry-run 不寫檔。
- Claude 與 Antigravity 的共用規則來自引入，Codex 的來自入口檔的指標，指標要求 `code-reviewer` 與 `security-reviewer` 不讀共用入口，它們需要的規則都在自己的定義與 review brief 中。`~/.agents/AGENTS.md` 不存在時三者都讀不到共用規則。舊安裝缺少入口紀錄時 Verify 提示 Repair。
- 舊版安裝在 managed state 留有 `platform-rule` 紀錄（`agent-workflow/delegation.md`）。選取該平台的 Install／Repair 改寫入口並移除雜湊未變的規則檔，使用者改過的檔案保留；未選取的平台維持原狀。Uninstall 保留該檔，因為舊入口仍引用它。
- `tests-node/claude-delegation.test.mjs` 與 `tests-node/antigravity-delegation.test.mjs` 檢查平台入口的引入內容；`tests-node/platform-isolation.test.mjs` 檢查平台 adapter 檔案不進入共用 runtime。所有平台 adapter 的檔案（含設定與 hook template）亦不複製至 shared runtime，只有 `adapters/` 最上層的 manifest 在 runtime；hooks 從安裝來源產生於各自的平台根目錄。
- 每個入口檔在 managed 區塊以外保有自己的內容，Install 與 Repair 只替換區塊本身。區塊的起訖標記帶有版本號（目前是 `v8 managed:start`／`v8 managed:end`）；v4～v7 寫入的區塊也會被辨識並整段替換，升級後只剩一個 v8 區塊。內容不會在入口檔之間複製，也不會寫進 `~/.agents/AGENTS.md`，所以寫在某個平台入口檔的專屬規則只留在該平台。`~/.agents/AGENTS.md` 區塊以外的內容只會經由引入到達 Claude 與 Antigravity，或經由指標到達 Codex。之後才安裝的平台，入口檔一開始只有 managed 區塊。`tests-node/entrypoint-content.test.mjs` 檢查這些行為。
- 共用與平台入口的 Uninstall 僅移除與紀錄雜湊一致的受管區塊，保留使用者文字與入口檔；被使用者修改的區塊整段保留。未納管的舊入口保留。
- 變更平台 target 時，Repair 只移除舊入口中雜湊未變的受管區塊；區塊外文字保留，被修改的舊區塊保留為使用者內容並解除納管。移除失敗時安裝失敗，不更新 target 與 managed state，供下次 Repair 重試。
- 全域 CLI（`<npm prefix -g>/bin/agent-workflow`，測試以 `AGENT_WORKFLOW_CLI_DIR` 指定）是 runtime bundle 的複本，`cli-shim` 紀錄的雜湊取自內容。非 Windows 寫入後把檔案模式設為 0755，否則 shell 直接執行會 `Permission denied`；Windows 另寫呼叫 node 的 `agent-workflow.cmd`，不依賴執行權限。一般安裝無法寫入 CLI 時失敗。Verify 核對啟動檔與執行權限，未指定 CLI 目錄時另核對 PATH。隔離的 `--state-root` 只在明確指定已建立的 CLI 目錄時安裝 CLI。
- dry-run 會執行前置檢查，不更新 runtime、canonical、備份、連結或 managed state。
- 路徑邊界以實際根目錄身分檢查，Windows 忽略大小寫。變更平台 target 時清理舊 target 仍屬 managed 的連結與檔案，保留其他平台紀錄；使用者修改仍保留。
- `~/.agent-workflow/runtime/` 只保留兩個 bundle、`adapters/` 最上層的 manifest 與 localization-tw 的 policy，其餘檔案（例如舊版的 `schemas/`）在 Install 與 Repair 時刪除。舊版記錄的 `~/.agents/templates/` 任務樣板在雜湊未變時刪除，變空的目錄一併移除。
- installer 是循序更新，沒有新增跨程序鎖；安裝期間請勿同時執行其他技能安裝器。每個目錄遷移可重跑，備份保留，整批安裝不是檔案系統交易。

## Verification

`node scripts/run-tests.mjs --profile affected tests-node/installer.test.mjs tests-node/skills.test.mjs tests-node/cli-contract.test.mjs` 驗證隔離安裝、連結與相關契約，不代表使用者實際環境已 Repair。

## Unverified

隔離安裝測試只檢查 Claude 與 Antigravity 入口的引入行與檔案位置，不證明平台實際載入了被引入的檔案；需在各平台開新 session 確認。測試也不證明 Codex 實際讀取 `~/.agents/AGENTS.md`，需在新 session 確認。原生平台是否在目前 session 重新載入技能，需由該平台確認；本機連結與 runtime 檢查不證明原生平台已載入。plugin cache 的版本與生命週期維持由原生平台管理。

這是來源位置與一般安裝／載入範圍的隔離，不是作業系統讀取權限；其他 agent 若明確讀取 repo，仍可讀到 `adapters/codex/`。

隔離安裝測試與 Verify 只能證明產物、來源與受管紀錄一致。實際委派與獨立審查行為，需在目標 Codex consumer 另行驗證。
