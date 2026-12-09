---
name: testing
description: "新增或修改程式行為、撰寫或執行測試時使用；決定測試分層與要跑的檢查，建立一次性測試環境，限定 mock 範圍與預期值來源，並依 TDD 先紅後綠。"
---

# Testing

測試依專案既有的測試慣例、領域用語與公開介面撰寫。

## 測試分層

測試從 seam（呼叫端看得到的公開邊界，例如 HTTP endpoint、CLI 指令、公開 service 方法）觀察行為。單元測試只管純粹、結果固定的計算與邊界條件；行為要從真實入口才觀察得到時（跨模組流程、資料存取、設定、序列化），要有從真實入口執行的整合測試，單元測試不能取代。

要守哪個 seam 本身有疑問時，依 [architecture](../architecture/SKILL.md) 判斷；主要介面或責任仍不明確時才問使用者。

## 測試流程

「改到的部分」是本次新寫的測試，加上涵蓋改動模組的既有測試。

| 階段 | 做法 |
|---|---|
| 開發中、review 後修正 | 只跑改到套件的單元測試，直接執行、不記錄；不跑整合測試 |
| review | 審開發完的程式，這時還沒跑最後的檢查 |
| 最後（review 全部通過後） | 執行 `agent-workflow final-check`，預設在前景直接執行；預期會超過工具逾時才改背景執行 |
| 最後的檢查失敗 | 修正（同「開發中」）→ 對這次修正做 delta review → 再執行 `final-check` |
| 專案全部的整合測試 | 交給 PR／CI，本機不跑 |

最後的檢查不改程式，所以 review 紀錄仍有效；正常情況完整檢查只跑一次。

## 不在改動範圍內的測試失敗

| 情況 | 做法 |
|---|---|
| 失敗的測試在這次改動範圍內 | 修 |
| 不在改動範圍內 | 在修改前的版本跑同一個測試 |
| 修改前也失敗（含環境造成的失敗） | 既有問題：在結束回報寫明測試名稱與失敗訊息，不排查、不修 |
| 修改前會通過 | 這次改壞的，要修 |

在修改前的版本跑測試時，用 `git worktree add <repo 之外的暫存目錄> <base_commit>`（`base_commit` 是 `review-mark --prepare` 的輸出），不碰目前工作樹。worktree 只有已提交的內容：依賴（例如 `node_modules`）要自行安裝，未提交的既有修改不在其中，判斷會受它影響時在結束回報說明。跑完用 `git worktree remove --force <目錄>` 移除，並確認 `git worktree list` 沒有留下它。

## 最後的檢查（final-check）

最後要跑哪些檢查由系統決定，agent 不自己挑指令：

```bash
agent-workflow final-check [--cwd <目錄>]
```

- 找不到指令、或 `.agent-workflow.json` 格式錯誤時直接拒絕；review 還沒通過時拒絕並列出缺少的角色。
- **信任邊界**：`final-check` 以你的權限執行 repo 內 `.agent-workflow.json` 宣告的指令，或偵測到的 `make check`、`npm test`、`go test ./...`。clone 他人的 repo 時，先看過這份設定與 `Makefile`、`package.json` 的對應指令再執行。執行前會先印出完整計畫；`env` 不接受會改變載入程式或設定的變數（`PATH`、`NODE_OPTIONS`、`GIT_*` 等，CLI 拒絕時會列出），這讓計畫看得見，不是沙箱。
- 從 repo 根目錄依序執行計畫的指令，任一失敗即停止；結果連同程式碼指紋記錄下來，結束時要求它在目前的程式碼下通過。
- 執行前後的程式與文件指紋不同（例如 formatter 改寫了檔案）時這次結果不算數，輸出會列出被改寫的檔案，再跑一次。每次執行都會改寫的產出檔（coverage、junit 報告、log）要加進 `.gitignore`，或告知使用者。
- 卡住的測試由平台的指令逾時終止，`final-check` 不會留下紀錄，結束時仍會要求重跑。

### 指令從哪裡來

第一個命中的就用：

1. repo 根目錄 `.agent-workflow.json` 的 `final`（選填，提交進 repo），覆蓋偵測。
2. `Makefile` 有 `check` 目標：`make check`。
3. `package.json` 有 `test` 腳本：`npm test`（`npm init` 產生的佔位腳本不算）。
4. 有 `go.mod`：`go test ./...`。
5. 都沒有：agent 提出，`agent-workflow final-check --command "<指令>" --reason "<理由>"`。輸出與紀錄標明這是 agent 提出的指令與理由，結束回報要寫明。前四項任何一項命中時不接受 `--command`；要換指令，在 `.agent-workflow.json` 宣告 `final`。

設定檔只有兩個欄位：`final`（字串或字串陣列，依序執行；可寫 `{changed_files}`、`{changed_dirs}`，系統代入本次新增或修改的程式檔或其目錄，代入後為空時略過該指令並在輸出的 `skipped` 註明）與 `env`（執行時加上的環境變數）。

「只跑受影響的部分」交給語言工具（Go 的測試快取、`vitest related`、`eslint {changed_files}` 這類），`final-check` 不自己推算。偵測到的指令可能比只跑受影響的部分慢；只有 `go.mod` 的專案不會跑 build tag 的整合測試。需要時在 `final` 寫專案提交前的完整檢查，例如 `{"final": ["npm run lint", "go test -tags integration ./..."]}`。

輸出的 `ci_only_files` 列出只在 CI 執行的設定（例如 `.github/workflows/`、`.gitlab-ci.yml`），結束回報寫「沒有在 CI 實跑」。計畫是空的（指令都被略過）時，記錄為通過並註明沒有需要執行的測試。

## 測試環境

開發時不碰真實環境。真實環境是指不是這次建立、用完不會刪除的環境，包含共用的 dev／staging 資料庫與既有的容器、資料庫和 volume。

- 測試需要 PostgreSQL、Redis、Kafka 這類外部服務時，建立一次性環境，有 Docker 時優先用 Docker。
- 建立與清除由測試本身或工具負責（testcontainers、`docker run --rm`、compose 的 `down -v`），不靠 agent 記得收尾。
- 沒有 Docker 時，外部服務改用本機替代品（記憶體資料庫、暫存目錄）。替代品代表不了真實服務的部分（SQL 方言、交易隔離、broker 的投遞語意）列為驗證缺口。

## 外部邊界

mock 或 fake 只用在外部系統邊界：第三方 API、email、時間、亂數，以及做不成一次性環境的外部服務。自己的模組用真實實作，否則測試驗證的是 mock 的設定，不是程式的行為。每個外部操作給一個專用的 mock 介面，回傳一種具體的資料形狀，不用靠條件分支應付各種情況的通用 mock。只能 mock 的外部服務列為驗證缺口。

## 測試寫法

- 預期值來自規格、具體例子或獨立的已知正確常值，不用正式程式碼的演算法算出來：那樣測試必然通過，驗證不到任何事。
- 只驗證呼叫端透過公開介面看得到的結果，不檢查私有方法、呼叫次數與順序，或直接讀內部狀態。
- 規格的每個具體例子都要有對應的測試；寫不出來的列為驗證缺口。
- 只涵蓋目前需求支援的行為；未來的功能出現後再測。
- 測試名稱描述行為，不寫需求編號或例子編號。

## 測試完整性

不刪除既有測試、不弱化既有斷言（放寬比對、改成只檢查不丟錯、降低數量門檻、大量重寫 snapshot 或 fixture）、不 skip 或停用既有測試：這些做法會讓紅燈變綠燈，行為卻沒修好。

需求改變讓既有斷言不再正確時，改成新需求的預期值，並在 review 資料與結束回報寫明改了哪個測試、依據哪條需求。分不清是需求改變還是本次修改弄壞時，當成弄壞處理。

## TDD 流程

新增或修改行為時，一次一個 seam、一個行為：先寫測試並實際跑一次，確認它失敗，而且失敗原因是缺少這次的行為，不是語法錯誤或環境問題；紅燈那次直接執行，不經 `final-check`；再寫最少的實作讓它通過；最後在測試保持通過下重構。

修 bug 時，重現缺陷的測試就是紅燈，依 [diagnosing-bugs](../diagnosing-bugs/SKILL.md) 建立。
