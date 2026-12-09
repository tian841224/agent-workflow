---
name: testing
description: "新增或修改程式行為、撰寫或執行測試時使用；決定測試分層與要跑的檢查，建立一次性測試環境，限定 mock 範圍與預期值來源，並依 TDD 先紅後綠。"
---

# Testing

測試依專案既有的測試慣例、領域用語與公開介面撰寫。

## 測試分層

測試從 seam 觀察行為。seam 是呼叫端看得到的公開邊界，例如 HTTP endpoint、CLI 指令、公開 service 方法或事件入口。

- **整合測試**：從真實入口執行，涵蓋跨模組流程、資料存取、設定與序列化這類組合起來才會出錯的行為。主要行為由代表呼叫端的 seam 把關。
- **單元測試**：純粹、結果固定的計算與邊界條件。

單元測試不取代從真實入口執行的整合測試：每個單元都對，組起來仍可能錯在接線、設定或資料格式。行為要從真實入口才觀察得到時，就要有整合測試。

要守哪個 seam 本身有疑問時，依 [architecture](../architecture/SKILL.md) 判斷；主要介面或責任仍不明確時才問使用者。

## 測試流程

「改到的部分」是本次新寫的測試，加上涵蓋改動模組的既有測試。

| 階段 | 做法 |
|---|---|
| 開發中 | 只跑改到套件的單元測試（測試先行的紅綠燈），直接執行、不記錄；開發中不跑整合測試 |
| review | 審開發完的程式，這時還沒跑最後的檢查 |
| review 後修正 | 同「開發中」，只跑改到的部分 |
| 最後（review 全部通過後） | 執行 `agent-workflow final-check`，在背景執行並單次等待（見下） |
| 最後的檢查失敗 | 修正（同「開發中」）→ 對這次修正做 delta review → 再執行 `final-check` |
| 專案全部的整合測試 | 交給 PR／CI，本機不跑 |

最後的檢查不改程式，所以 review 紀錄仍有效；正常情況完整檢查只跑一次。

`final-check` 在背景執行，接著用單一等待指令等它完成：等輸出出現結束標記，一次最多等工具上限（例如 Claude Code Bash 的 timeout 上限 10 分鐘），不夠再等一次；等待期間不結束回合，也不每隔幾秒開新的工具呼叫。`final-check` 沒有逾時參數。

## 不在改動範圍內的測試失敗

| 情況 | 做法 |
|---|---|
| 失敗的測試在這次改動範圍內 | 修 |
| 不在改動範圍內 | 在修改前的版本跑同一個測試 |
| 修改前也失敗 | 既有問題：在結束回報寫明測試名稱與失敗訊息，不排查、不修 |
| 修改前會通過 | 這次改壞的，要修 |

環境造成的失敗也這樣分：修改前的版本也失敗，就是既有問題。

在修改前的版本跑測試時，用 `git worktree add <repo 之外的暫存目錄> <base_commit>`（`base_commit` 是 `review-mark --prepare` 的輸出），不碰目前工作樹：

- worktree 只有已提交的內容，依賴（例如 `node_modules`）要自行安裝；未提交的既有修改不在其中，判斷會受它影響時在結束回報說明。
- 跑完用 `git worktree remove --force <目錄>` 移除，並確認 `git worktree list` 沒有留下它。
- 不改動或丟失使用者與本次的修改。

## 最後的檢查（final-check）

最後要跑哪些檢查由系統決定，agent 不自己挑指令：

```bash
agent-workflow final-check [--cwd <目錄>]
```

- 先讀 `.agent-workflow.json` 並建立計畫：設定檔缺少或格式錯誤時直接拒絕，不必等 review。review 全部通過後才會執行；review 還沒通過時拒絕並列出缺少的角色。
- **信任邊界**：`final-check` 會執行 repo 內 `.agent-workflow.json` 宣告的指令（沒有宣告的 Go 專案則執行 `go test`），以你的權限執行。clone 他人的 repo 時，先看過這份設定再執行 `final-check`。執行前會先印出完整計畫（每個指令與附加環境變數的名稱）；`env` 不接受 `PATH`、`PATHEXT`、`COMSPEC`、`NODE_OPTIONS`、`NODE_PATH`、`BASH_ENV`、`ENV`、`GOFLAGS`、`GOROOT`、`GOTOOLCHAIN`、`PYTHONPATH`、`RUBYOPT`、`PERL5OPT`、`JAVA_TOOL_OPTIONS`、`LD_*`、`DYLD_*`、`GIT_*`，也不套用在推算套件用的 `go list`。
- 從 repo 根目錄依序執行計畫的指令，輸出即時顯示，任一失敗即停止；結果連同程式碼指紋記錄下來，結束時要求它在目前的程式碼下通過。
- 執行前後的程式與文件指紋不同（例如 formatter 改寫了程式或文件）時這次結果不算數，輸出會列出執行期間被改寫的檔案，再跑一次。每次執行都會改寫的產出檔（例如 coverage、junit 報告、log）重跑也不會穩定，要加進 `.gitignore`，或告知使用者。
- 卡住的測試由平台的指令逾時終止，`final-check` 不會留下紀錄，結束時仍會要求重跑；在沒有逾時的終端機手動執行時，卡住就自行 Ctrl+C。

### 計畫從哪裡來

專案設定檔 `.agent-workflow.json`（repo 根目錄，選填，提交進 repo）：

| 欄位 | 內容 |
|---|---|
| `final` | 字串或字串陣列：最後檢查的指令（例如 `make check`）。宣告後只依序執行這些指令，不做推算 |
| `unit`、`integration` | 指令樣板，`{packages}` 代入以空白分隔的套件清單；預設 `go test {packages}` 與 `go test -tags integration {packages}` |
| `integration_marker` | 測試檔含這個字串的套件才跑整合測試；預設 `//go:build integration` |
| `always` | 一律納入整合測試的套件，給透過資料庫或事件耦合、沒有 import 關係的模組 |
| `env` | 執行計畫指令時加上的環境變數；不可設定 `PATH`、`PATHEXT`、`COMSPEC`、`NODE_OPTIONS`、`NODE_PATH`、`BASH_ENV`、`ENV`、`GOFLAGS`、`GOROOT`、`GOTOOLCHAIN`、`PYTHONPATH`、`RUBYOPT`、`PERL5OPT`、`JAVA_TOOL_OPTIONS`、`LD_*`、`DYLD_*`、`GIT_*` |

沒有宣告 `final` 時：

- **Go 專案**（有 `go.mod`，或設定檔宣告了 `unit`、`integration`）：單元測試跑改動 `.go` 檔所在的套件，加上遞移的反向依賴（含測試檔的 import）；整合測試跑其中測試檔含 `integration_marker` 的套件，加上 `always`。`go.mod`、`go.sum` 改動時視為全部套件受影響。沒有 `.go` 改動就沒有 Go 測試。
- **其他專案**：沒有設定檔而有需要測試的程式改動時，`final-check` 拒絕；先建立 `.agent-workflow.json`，例如 `{"final": ["npm test"]}`。
- 計畫是空的（例如只改了 agent 指令文件或 CI 檔）時，記錄為通過並註明沒有需要執行的測試。

### 計畫之外的檔案

輸出的 JSON 把推算不到的檔案列出來，結束回報要交代：

- `ci_only_files`：CI 設定（例如 `.github/workflows/`、`.gitlab-ci.yml`）只在 CI 執行，結束回報寫「沒有在 CI 實跑」。
- `untested_files`：沒有宣告 `final` 的 Go 專案中，沒有任何測試涵蓋的改動：非 `.go`、非 CI、非建置檔、非文件的檔案（`.proto`、`.sql`、`.yaml`、embed 資源等），找不到所屬套件的 `.go`（例如巢狀 module），以及 import path 含 `[A-Za-z0-9_./~-]` 以外字元而不執行的套件所改動的檔案。不會默默通過；`untested_files` 要寫進結束回報，說明哪些改動沒有測試涵蓋。
- `unverified_build_files`：沒有宣告 `final` 時，建置與執行設定（`Makefile`、`Dockerfile`、compose 檔、`*.sh`、migration 目錄等）沒有測試覆蓋；被改到的指令要實際跑過一次，結果寫進結束回報。

## 測試環境

開發時不碰真實環境。真實環境是指不是這次建立、用完不會刪除的環境，包含共用的 dev／staging 資料庫與既有的容器、資料庫和 volume。

- 測試需要 PostgreSQL、Redis、Kafka 這類外部服務時，建立一次性環境，有 Docker 時優先用 Docker。
- 建立與清除由測試本身或工具負責，不靠 agent 記得收尾，例如 testcontainers、`docker run --rm`、compose 的 `down -v`。
- 編譯、型別檢查、lint、單元測試與不依賴外部服務的整合測試，直接用語言原生工具鏈執行。
- 沒有 Docker 時，外部服務改用本機替代品（記憶體資料庫、暫存目錄）。替代品代表不了真實服務的部分（例如 SQL 方言、交易隔離、broker 的投遞語意）列為驗證缺口。

## 外部邊界

mock 或 fake 只用在外部系統邊界：第三方 API、email、時間、亂數，以及做不成一次性環境的外部服務。自己的模組用真實實作，否則測試驗證的是 mock 的設定，不是程式的行為。

- 每個外部操作給一個專用的 mock 介面，回傳一種具體的資料形狀；一個靠條件分支應付各種情況的通用 mock，本身就會藏錯。
- 做不成一次性環境、只能 mock 的外部服務，列為驗證缺口。

## 測試寫法

- 預期值來自規格、具體例子或獨立的已知正確常值。用正式程式碼的演算法算出預期值，測試必然通過，驗證不到任何事。
- 只驗證呼叫端透過公開介面看得到的結果。檢查私有方法、呼叫次數與順序，或直接讀內部資料表與狀態，會讓不改行為的重構也弄壞測試。
- 規格的每個具體例子都要有對應的測試；寫不出來的列為驗證缺口。
- 只涵蓋目前需求支援的行為；未來的功能出現後再測。
- 測試名稱描述行為，不寫需求編號或開發過程，讓測試在規格不在手邊時仍讀得懂。

## 測試完整性

不刪除既有測試、不弱化既有斷言（放寬比對、改成只檢查不丟錯、降低數量門檻、大量重寫 snapshot 或 fixture）、不 skip 或停用既有測試。這些做法會讓紅燈變綠燈，行為卻沒修好。

需求改變讓既有斷言不再正確時，改成新需求的預期值，並在 review 資料與結束回報寫明改了哪個測試、依據哪條需求。分不清是需求改變還是本次修改弄壞時，當成弄壞處理。

## TDD 流程

新增或修改行為時，以垂直切片推進：一次一個 seam、一個行為。

1. **紅燈**：先寫測試並實際跑一次，確認它失敗，而且失敗原因是缺少這次的行為，不是語法錯誤或環境問題。實作前就通過的測試，代表它沒有驗證到這次的行為。
2. **綠燈**：寫最少的實作讓它通過。
3. **重構**：測試保持通過，整理結構，不改變已驗證的行為。

一次寫完整批測試再實作，會把測試鎖在還沒搞懂的內部形狀上。紅燈那次直接執行。

修 bug 時，重現缺陷的測試就是紅燈，依 [diagnosing-bugs](../diagnosing-bugs/SKILL.md) 建立。
