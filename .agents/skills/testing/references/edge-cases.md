# Testing 條件情境參考

## 不在改動範圍內的測試失敗

| 情況 | 做法 |
|---|---|
| 失敗的測試在這次改動範圍內 | 修 |
| 不在改動範圍內 | 在修改前的版本跑同一個測試 |
| 修改前也失敗（含環境造成的失敗） | 既有問題：在結束回報寫明測試名稱與失敗訊息，不排查、不修 |
| 修改前會通過 | 這次改壞的，要修 |

在修改前的版本跑測試時，用 `git worktree add <repo 之外的暫存目錄> <base_commit>`（`base_commit` 是 `review-mark --prepare` 的輸出），不碰目前工作樹。worktree 只有已提交的內容：依賴（例如 `node_modules`）要自行安裝，未提交的既有修改不在其中，判斷會受它影響時在結束回報說明。跑完用 `git worktree remove --force <目錄>` 移除，並確認 `git worktree list` 沒有留下它。

## UI

UI 的行為獨立驗證，不以閱讀程式碼代替：

| 情況 | 做法 |
|---|---|
| 專案已有 e2e（Playwright 等） | 規格中 UI 的具體例子寫成 e2e 測試，照 TDD 先紅後綠；整套 e2e 由 `final-check` 執行 |
| 專案沒有 e2e | 主 agent 實際用瀏覽器操作；結果寫進結束回報，沒驗到的列為驗證缺口。不自行加入 e2e 框架（新依賴），需要時先問使用者 |
| 外觀、排版等 e2e 驗不了的部分 | 列為驗證缺口，請使用者確認 |

## 測試環境

真實環境的定義依 `AGENTS.md`；既有的容器、資料庫和 volume 也算。

- 測試需要 PostgreSQL、Redis、Kafka 這類外部服務時，建立一次性環境，有 Docker 時優先用 Docker。
- 建立與清除由測試本身或工具負責（testcontainers、`docker run --rm`、compose 的 `down -v`），不靠 agent 記得收尾。
- 沒有 Docker 時，外部服務改用本機替代品（記憶體資料庫、暫存目錄）。替代品代表不了真實服務的部分（SQL 方言、交易隔離、broker 的投遞語意）列為驗證缺口。
