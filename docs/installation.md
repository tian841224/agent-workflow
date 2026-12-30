---
description: 各平台的安裝、更新與移除步驟，以及選裝技能與 MCP 設定
covers:
  - src/installer.ts
  - src/installer-mcp.ts
  - adapters/managed-manifest.json
---

# 安裝與維護

[回到首頁](../README.md)

## 快速安裝

### 需求

- Node.js **22 以上**與 npm。
- Git，而且 `git` 要在系統 PATH：結束 hook 以 git 比對工作樹，不在 git 工作樹內的目錄不做檢查。找不到 `git` 時也視為不在工作樹內，檢查會略過而沒有提示，所以 Windows 安裝 Git 時不要選只在 Git Bash 使用。
- 已安裝要使用的 Claude Code（**2.1.139 以上**）、Codex 或 Antigravity。較舊的 Claude Code 不支援 hook 的 `args`，hook 不會正常執行。

### 安裝步驟

1. 安裝相依套件並建置：

   ```powershell
   npm install
   npm run build
   ```

2. 執行安裝，依提示決定是否選裝 [AI 驅動的專案生命週期管理系統](#ai-驅動的專案生命週期管理系統)。

   ```powershell
   npm run setup
   ```

   只安裝單一平台時加上 `--target-agent`，例如只用 Codex：

   ```powershell
   npm run setup -- --target-agent Codex
   ```

3. 檢查安裝是否完整：

   ```powershell
   agent-workflow verify
   ```

一般安裝無法寫入 CLI 時會回報失敗。確認 npm 全域目錄可寫並加入 PATH 後重跑安裝。`verify` 會檢查 CLI、共用規則、各平台入口、hook 與技能參照。舊版若缺入口紀錄，請先對已安裝的平台執行 `repair`，再驗證或解除安裝。

安裝會依平台寫入下列內容：

| 平台 | 入口規則 | skills | hooks |
| --- | --- | --- | --- |
| Claude Code | `~/.claude/CLAUDE.md`（引入 `~/.agents/AGENTS.md`） | `~/.claude/skills` | `settings.json`（hooks 與 `permissions.ask`／`allow`） |
| Codex | `~/.codex/AGENTS.md`（指標指向 `~/.agents/AGENTS.md`） | `~/.codex/skills` | `hooks.json` |
| Antigravity | `~/.gemini/GEMINI.md`（引用 `~/.agents/AGENTS.md`） | `~/.gemini/config/skills` | `config/hooks.json` |

三個平台都註冊 `session-start`（含用詞清單，Antigravity 另含跨平台記憶）與 `stop-check`，Claude Code 與 Codex 另在 `UserPromptSubmit` 註冊 `prompt-context`（合併跨平台記憶與 commit／PR 規範）等 hook，事件對應見 [platform hooks](modules/platform-hooks.md)。**Codex 的 hooks 新增或變更後，要在 Codex 執行 `/hooks` 重新核准**，否則這些 hooks（含結束檢查）不會執行；install 與 verify 都會提醒。

Claude Code 的 `PreToolUse` hook 無法啟動、失敗或逾時時，畫面會顯示失敗提示，工具照常執行。這時沒有 commit 前檢查，派 reviewer 時也不會換入系統產生的 brief。安裝器寫入的 reviewer 定義檔仍限制唯讀，保留自己的同名定義檔時，工具範圍依該檔。

Claude Code 與 Codex 另安裝唯讀的 `code-reviewer`、`security-reviewer` 定義到各自的 `agents/`；派工時機與模型級別由 [AGENTS.md](../AGENTS.md) 的「Subagent」段落決定。各平台入口檔只有受管區塊由安裝器管理，區塊外的內容各自保留。

技能實體統一放在 `~/.agents/skills`，平台 skills 目錄內逐技能建立 Junction／symlink，同一技能的修改由所有適用平台共用。Repair 會備份普通副本後改為連結；非 catalog 技能內容衝突時保留原狀並回報。細節見 [managed skill installation](modules/managed-skill-installation.md)。

Install／Repair 會將未改動且已無技能連結引用的受管退役技能移出共用技能目錄。先用 `--dry-run` 查看計畫。需要還原時，確認原路徑空缺後，把輸出 `skill_backup` 下的 `canonical/<name>` 搬回 `~/.agents/skills/<name>`。重開工作階段後再確認技能清單。

## AI 驅動的專案生命週期管理系統

`npm run setup` 只問一次，選擇套用到本次指定的平台。首次安裝按 Enter 預設選否，重裝按 Enter 沿用上次選擇。`repair` 和非互動安裝不詢問，未指定 `--skills` 時沿用已存選擇。

- **否**（`n`）只安裝 12 個核心技能，包含 `project-bootstrap` 和 `project-docs`。重裝改選否時，移除所選平台上 5 個選裝技能的受管連結，保留共用技能檔案和 MCP 設定。
- **是**（`y`）一併安裝 `project-planning`、`knowledge-management`、`project-management`、`design-management`、`task-execution`，並補齊下表的 MCP 設定。使用範例見[產品開發流程](flows/project-lifecycle.md)。

需要明確指定時，`node dist/agent-workflow.mjs install --skills workflow` 只裝核心，`node dist/agent-workflow.mjs install --skills all` 安裝全部。指定組內任一技能也會選取整組。

| MCP | 新增的設定 | 使用前準備 |
| --- | --- | --- |
| GitHub | [官方遠端服務](https://github.com/github/github-mcp-server/blob/main/docs/remote-server.md)，包含 `projects` 工具組 | 在所用平台完成 GitHub 授權。 |
| Penpot | `http://127.0.0.1:4401/mcp` | 啟動[本機 MCP 服務](https://help.penpot.app/mcp/)，在設計檔內連接 Penpot 外掛。 |
| Playwright | `npx -y @playwright/mcp@0.0.87 --isolated --headless` | 確認平台可執行 `npx`，並備妥 [Playwright MCP](https://github.com/microsoft/playwright-mcp) 所需的瀏覽器。 |

上表是安裝器補齊的連線，實際選用方式由[產品設定](flows/project-lifecycle.md#選擇平台)決定。YouTrack 站台依產品而異，請在本機連接自己的 YouTrack MCP 或 CLI。使用 AI 概念圖時確認圖片生成工具可用，無須先開啟 Penpot。安裝器不建立或覆寫個人偏好。

安裝器保留既有 MCP 設定。名稱相同或以 `<名稱>-` 開頭（不分大小寫，例如 `penpot-cloud`）的設定視為已有，不另外新增預設項。若選取平台的 MCP 設定檔無法解析，安裝器會在寫入前停止並指出檔案，修正後即可重跑。`verify` 不測試 MCP 連線，請在平台的 MCP 清單確認工具可用。

## model-upgrade

Claude 推出新模型時用來檢查 Claude Code 設定的選裝技能，只裝在 Claude Code，`npm run setup` 不會詢問。`--skills` 是完整的選取清單，已裝生命週期管理系統時要一併列出，否則會被當成取消選裝：

```powershell
node dist/agent-workflow.mjs install --skills model-upgrade
```

```powershell
node dist/agent-workflow.mjs install --skills model-upgrade,project-planning
```

第一行適用只裝核心的情況，第二行會連同生命週期管理系統整組保留。之後的 `repair` 沿用選擇。檢查紀錄與備份放在 `~/.claude/backups/model-upgrade/`，安裝與更新都不會動到。

## 更新與移除

- 重跑 `npm run setup`（或 `agent-workflow repair`）即更新；`retired_skills` 列出的舊技能與舊版 hooks 會一併移除，使用者改過的檔案保留。
- 從舊版升級時，舊的 task 資料夾與共用記憶原樣保留、不再讀取，可以自行刪除。
- `agent-workflow uninstall` 移除未被修改的共用與平台入口受管區塊、平台連結、hooks 與 runtime，保留共用技能實體、工作樹狀態、審查紀錄與備份。
- 改裝回舊版前，先用目前的版本執行 `agent-workflow uninstall`。舊版安裝器不認得以 `args` 啟動的 Claude Code hook，直接覆蓋安裝會重複註冊。
- 加上 `--dry-run` 只列出會做的事，不寫入。

## 選用的上游整合

選用的原生整合由各自的上游 repo 安裝，不收進本 repo 的 skills：

- 可用的選項：`--ponytail`、`--design-and-refine`、`--hallmark`，或用 `--integration <名稱>` 安裝 `adapters/upstream-manifest.json` 內的任一條目。
- 需要本機目錄的指令會臨時 clone 到系統暫存目錄，跑完（含失敗時）就刪除。
- 重跑同一指令即更新，加 `--dry-run` 只列出步驟。
- 新增框架的方法見 [upstream integrations](modules/upstream-integrations.md)。

## 資料夾結構

```text
~/
|-- .agents/                  安裝後的共用入口規則（AGENTS.md）與 skills
|-- .claude/                  Claude Code：CLAUDE.md、skills、agents、settings.json
|-- .codex/                   Codex：AGENTS.md、skills、agents、hooks.json
|-- .gemini/                  Antigravity：GEMINI.md、config/skills、config/hooks.json
`-- .agent-workflow/          共用 runtime 與 workflow 狀態
    |-- managed-runtime.json 安裝版本、雜湊與受管檔案紀錄
    |-- runtime/             已安裝的 CLI 與 hook bundle、adapters manifest、用詞 policy
    |-- worktrees/           每個工作樹的基準快照、最後檢查、review 與暫停紀錄
    |-- review-history/      每次審查結果與自審的紀錄，不會自動刪除
    |-- scratch/             final-check 執行中的暫存目錄（結束即刪除）
    `-- migrations/          安裝時替換技能前的備份
```

開發本 repo 時的測試與驗證入口見[程式測試](modules/testing.md)。
