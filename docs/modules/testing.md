---
doc_type: module
covers:
  - tests-node/
  - scripts/run-tests.mjs
  - package.json
---

# 程式測試

## Responsibility

測試只驗證程式行為與機器契約，涵蓋 hook、安裝器、CLI、狀態轉換、資料讀寫、schema 與錯誤處理。
文件措辭、skill 清單、文件連結與原始碼文字結構於修改時檢查，不維護成固定測試。

## Entrypoints

- `npm test`：建置後執行全部程式測試。
- `npm run test:node -- --profile affected tests-node/<name>.test.mjs`：執行指定測試。
- `npm run ci`：型別檢查、lint、建置與測試、套件封裝檢查。
- `npm run lint:contract`：修改相關文件時按需執行，不列入固定 CI。

## Flow

建置 CLI、hook 與共用 scratch library → runner 選取測試並建立批次 scratch → Node test runner 繼承暫存環境 → finally 清理並以 exit code 回報結果。
指定路徑不存在或沒有選到測試時失敗，不偷偷改跑全套。

## Shared state

測試透過暫存 fixture 驗證檔案、任務與安裝狀態；安裝測試使用獨立 home 與平台目錄。fixture 統一使用 `tests-node/helpers/temp.mjs`，測試檔結束的 after 以共用 scratch 清理器清除；單獨以 node --test 執行也適用。來源 bundle helper 保留 .mjs 副檔名。

## Invariants and gotchas

同一案例混有文件檢查時，只移除文件斷言，保留程式輸出、副作用與失敗路徑驗證。
驗證安裝產物與來源一致屬於程式測試；驗證來源必須包含某句話則不屬於。
測試不得寫入真實 state root 與全域 CLI 目錄：`scripts/run-tests.mjs` 為測試子行程設定暫存的 `AGENT_WORKFLOW_STATE_ROOT` 與 `AGENT_WORKFLOW_CLI_DIR`，結束後移除；測試自己設定的值照常覆蓋。直接執行 `node --test` 不受這項保護，所以把 `AGENT_WORKFLOW_STATE_ROOT` 設成安裝用 state root 的測試要一併設定 `AGENT_WORKFLOW_CLI_DIR`。
文件檢查器自身的解析、錯誤偵測與輸出契約仍是程式行為，使用 fixture 驗證；不把現有 repo 的文件品質當成測試通過條件。

scratch 拒絕路徑中任何一層是 symlink，所以測試預設的 scratch 根目錄取 `tmpdir()` 的 `realpathSync.native`（macOS 的 `/var` 指向 `/private/var`，Windows 的 8.3 短檔名 `RUNNER~1` 也會展開，與 project-doc 以 native realpath 比對路徑一致）；runner 與 `tests-node/helpers/temp.mjs` 兩處都要維持這個處理。

清理失敗會讓測試失敗，不能把殘留當成成功。測試 runner 以獨立 `AGENT_WORKFLOW_TEST_STATE_ROOT` 管理批次與 fixture，保留命令失敗的 exit code；異常中止的 scope 由後續啟動補清。細節見 [暫存清理](scratch-cleanup.md)。

## Unverified

程式測試不證明模型會遵循 skill 的自然語言指示；重要指示的實際效果於修改時按需求驗證。
