---
doc_type: module
covers:
  - adapters/claude/
  - adapters/codex/
  - adapters/antigravity/
  - src/locale-hooks.ts
  - tests-node/adapters/
  - tests-node/locale-hooks.test.mjs
---

# Platform hooks

## Responsibility

平台 hook templates 把 runtime 接到三個平台：session 開始時建立或沿用工作樹基準（`session-start`），agent 結束時檢查是否可以結束（`stop-check`），以及在 agent 寫回覆前注入臺灣用詞清單（`locale-context`）與其他平台的原生記憶（`memory-context`）。`stop-check` 是唯一會擋下 agent 的 hook，三個平台都註冊；其餘只注入 context。這些指令的行為見 [workflow runtime](workflow-runtime.md)。

Git 操作的使用者授權由 [AGENTS.md](../../AGENTS.md) 的規則管理，不註冊 Git guard hook。Claude 另由安裝器把破壞性 Git 指令（強制 push、`reset --hard`、`clean -f`、`branch -D` 等，Bash 與 PowerShell）寫進 `permissions.ask`，由平台跳出確認。

## Entrypoints

| 平台 | 設定檔 | SessionStart | Stop | UserPromptSubmit |
|---|---|---|---|---|
| Claude Code | `settings.json`（`adapters/claude/settings.hooks.json`） | `session-start` | `stop-check`（逾時 30 秒） | `locale-context`、`memory-context` |
| Codex | `hooks.json`（`adapters/codex/hooks.json`） | `session-start` | `stop-check`（逾時 15 秒） | `locale-context`、`memory-context` |
| Antigravity | `config/hooks.json`（`adapters/antigravity/hooks.json`） | `session-start`、`locale-context`、`memory-context` | `stop-check`（逾時 30 秒） | 沒有這個事件 |

`memory-context` 執行完整 CLI `agent-workflow.mjs`，其餘執行輕量的 `agent-workflow-hook.mjs`。payload 的 session id、工作目錄與 `invocationNum` 由 `src/core.ts` 的 `hookSessionId`／`hookCwd`／`hookInvocationNum` 解析。Antigravity 以 `injectSteps` 的 `systemMessage` 注入，`invocationNum` 不是 0 時不重複注入。

`locale-context` 讀取安裝時由 localization-tw 的 `vocabulary.md` 產生的 `runtime/localization-tw-policy.json`，每次提交訊息都注入用詞清單；核心語言規則常駐 `AGENTS.md`，不由 hook 注入。

## Flow

`install / repair > renderHook（代入 Node、runtime 與 state root 路徑）> removeOwnHooks（Claude、Antigravity）> 合併使用者 hooks > 寫入平台設定`

`install / repair > ensureClaudeAskRules > settings.json permissions.ask`：補上 `adapters/claude/settings.permissions.json` 的規則，已存在的不重複，新增的記在 `managed-runtime.json` 的 `claude_permissions.ask`。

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
- `tests-node/adapters/parity.test.mjs` 檢查 templates 的跨平台契約與沒有已移除的 hook；installer tests 檢查舊 handler 清除及使用者 hooks 保留。

## Unverified

隔離的 install／repair 測試不證明使用者本機設定已更新，也不證明既有 session 已重新載入 hooks。Codex 的 Stop hook 能擋下 agent 是依原始碼查證，各平台壓縮時是否觸發帶 `source: compact` 的 `SessionStart`、Antigravity `Stop` payload 的實際欄位，需在實機確認。
