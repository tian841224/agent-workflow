---
doc_type: module
description: 測試範圍、執行入口與 CI；改測試或 CI 設定前先讀
covers:
  - tests-node/
  - scripts/run-tests.mjs
  - package.json
  - .github/workflows/ci.yml
---

# 程式測試

## Responsibility

測試只驗證程式行為與機器契約，包括產品設定、知識索引、任務格式、hook 輸出、工作樹狀態與結束判斷、CLI 指令與選項、安裝器、原生記憶讀取、文件檢查器與 scratch，以及 Node 版本下限在 `engines`、建置目標與 CI 之間的一致性。文件措辭、skill 內容與文件連結在修改時檢查，不維護成固定測試；`skills.test.mjs` 只檢查 skill 目錄與 managed manifest 的一致性。

## Entrypoints

- `npm test`：建置後執行全部測試。
- `npm run test:node -- --profile affected tests-node/<name>.test.mjs`：執行指定的測試檔或目錄。
- `npm run ci`：型別檢查、ESLint、建置與測試、`npm pack --dry-run`。
- `npm run lint:contract`：檢查文件與 skills 引用的指令、選項、本機連結與已移除名稱；修改文件、skills 或 CLI 選項時執行。
- `.github/workflows/ci.yml`：Windows、Ubuntu、macOS 與 Node 22 執行 `npm run ci`，另以打包後的套件執行 `--help` 與 `contract-lint`。只在推送到 `main` 與 pull request 時觸發，PR 分支上的推送只由 `pull_request` 跑一輪；沒有開 PR 的分支不跑 CI。

## Flow

`npm run build > scripts/run-tests.mjs 選取測試檔 > 建立本次執行的暫存 root > node --test（繼承暫存環境）> finally 刪除暫存 root，以 exit code 回報`

`--profile` 可選 `focused`、`affected`（兩者都需指定路徑）、`regression`（路徑可省略，省略時跑全部）、`full`（不接受路徑）；沒有指定時，有路徑用 `focused`，沒有路徑用 `full`。指定路徑不存在、在 `tests-node/` 以外或沒有選到測試時失敗，不改跑全套。

`project-lifecycle.test.mjs` 使用測試相依 js-yaml 和 Ajv 驗證 Draft 2020-12 契約及跨檔範例。安裝後由 agent 依技能選擇平台，測試工具不加入執行環境。

## Shared state

`scripts/run-tests.mjs` 為每次執行建立一個暫存 root，並把 `AGENT_WORKFLOW_STATE_ROOT`、`AGENT_WORKFLOW_CLI_DIR`、`AGENT_WORKFLOW_SCRATCH_ROOT`、`AGENT_WORKFLOW_TEST_STATE_ROOT` 與 `TEMP`／`TMP`／`TMPDIR` 指到其中，測試不會寫到真實的 `~/.agent-workflow` 或全域 CLI 目錄。測試檔內的 fixture 統一用 `tests-node/helpers/temp.mjs` 建立，測試檔結束時刪除；沒有 CLI 的內部模組（scratch supervisor、記憶選取）由 `tests-node/source-module.mjs` 從原始碼即時打包載入。`worktree-*.test.mjs` 共用 `tests-node/helpers/worktree.mjs`：每個測試建立自己的一次性 git repo、state root 與 home，並執行 `dist/` 的 bundle，所以單獨執行前要先建置。

## Invariants and gotchas

- 直接執行 `node --test` 不受 runner 的環境保護；把 `AGENT_WORKFLOW_STATE_ROOT` 設成安裝用 state root 的測試要一併設定 `AGENT_WORKFLOW_CLI_DIR`，否則安裝會寫入真實的 npm 全域目錄。
- 安裝測試以獨立的 home 與平台目錄執行，驗證安裝產物與來源一致；不驗證來源文件必須包含某句話。
- 清理失敗會讓測試失敗，不把殘留當成成功。
- `node --test` 以檔案為單位平行，同一檔內依序執行，最久的檔案決定整體時間。會等到真實逾時的測試（例如 hook 等待狀態鎖的 5 秒）分散在 `worktree-lock`、`worktree-stop` 與 `worktree-baseline`，新增這類測試時先看各檔耗時。
- Windows 專屬的情境（Codex `commandWindows`、檔案鎖定）以 `skip` 限定平台，由 CI 的 Windows 矩陣執行。

## Unverified

程式測試不證明模型會遵循 skill 的自然語言指示；重要指示的實際效果在修改時依 [skill 行為驗證](../../.agents/skills/writing-for-agents/behavior-validation.md) 按需比較。
