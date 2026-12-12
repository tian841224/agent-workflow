# 安裝與維護

[回到首頁](../README.md)

## 快速安裝

### 需求

- Node.js **22 以上**與 npm。
- Git：結束 hook 以 git 比對工作樹，不在 git 工作樹內的目錄不做檢查。
- 已安裝要使用的 Claude Code、Codex 或 Antigravity。

### 安裝步驟

1. 安裝相依套件並建置：

   ```powershell
   npm install
   npm run build
   ```

2. 執行安裝，依提示選擇選用的 skills：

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

三個平台都註冊 `session-start`、`stop-check`、`locale-context` 與 `memory-context`，Claude Code 與 Codex 另註冊 `commit-context` 等 hook，事件對應見 [platform hooks](modules/platform-hooks.md)。**Codex 的 hooks 新增或變更後，要在 Codex 執行 `/hooks` 重新核准**，否則這些 hooks（含結束檢查）不會執行；install 與 verify 都會提醒。

Claude Code 與 Codex 另安裝唯讀的 `code-reviewer`、`security-reviewer` 定義到各自的 `agents/`；派工時機由 [AGENTS.md](../AGENTS.md) 的「Subagent」段落決定，模型由主 agent 依 delegation skill 判斷。各平台入口檔只有受管區塊由安裝器管理，區塊外的內容各自保留。

技能實體統一放在 `~/.agents/skills`，平台 skills 目錄內逐技能建立 Junction／symlink，同一技能的修改由所有適用平台共用。Repair 會備份普通副本後改為連結；非 catalog 技能內容衝突時保留原狀並回報。細節見 [managed skill installation](modules/managed-skill-installation.md)。

## 更新與移除

- 重跑 `npm run setup`（或 `agent-workflow repair`）即更新；`retired_skills` 列出的舊技能與舊版 hooks 會一併移除，使用者改過的檔案保留。
- 從舊版升級時，舊的 task 資料夾與共用記憶原樣保留、不再讀取，可以自行刪除。
- `agent-workflow uninstall` 移除未被修改的共用與平台入口受管區塊、平台連結、hooks 與 runtime，保留共用技能實體、工作樹狀態與備份。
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
    |-- scratch/             final-check 執行中的暫存目錄（結束即刪除）
    `-- migrations/          安裝時替換技能前的備份
```

開發本 repo 時的測試與驗證入口見[程式測試](modules/testing.md)。
