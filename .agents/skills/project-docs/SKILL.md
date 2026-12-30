---
name: project-docs
description: "改動會讓專案 `docs/` 失準、新增功能流程、對外 API 或難以逆轉的決策，或需要依路徑找專案文件時使用。"
---

# Project Docs

目標 repo 的 `docs/` 回答「這塊 code 是什麼、流程怎麼走、業務規則是什麼、為什麼這樣決定」。小修改（見 `AGENTS.md`）不做第 1 節的事前 Lookup 與動手前評估，改完後文件事實不再成立時仍依第 2 節更新。

## 1. 動手前：Lookup 與評估

Claude／Codex 編輯時依實際程式檔案提示相關文件。已查過且未變動的內容沿用。規格探索、用 shell 修改或 Antigravity 上，先依預計改動的檔案路徑一次查詢：

```text
agent-workflow project-doc --action Lookup --repo-root <repo-root> --paths '<本次要動的路徑>'
```

| 狀態 | 欄位 | 動作 |
|---|---|---|
| 已關聯 | `docs`（`covers` 命中的文件） | 依 `description` 判斷是否在說明要動的程式，是就讀 |
| 未關聯 | `related_unindexed`（提到該路徑或目錄的文件） | 依 `title` 與 `matched` 判斷後讀；確認說明該程式就補卡片（只加卡片，不改內文） |
| 沒有文件 | `uncovered` | 用模組名稱搜尋 `docs/` 與 README；仍找不到且符合建立判準才依 [doc-types.md](references/doc-types.md) 新建 |

另有 `overview_candidates`（`architecture`、`glossary`），影響面需要時才讀。`related_unindexed_incomplete: true` 表示 repo 太大、結果不完整，改用模組名稱搜尋。

已核准的產品規則與程式不符時，列出差異，保留核准規則並依規格處理。文件與現況程式不一致時以程式為準，並把差異列入更新；**規範條目例外**：以文件為準，程式不符代表尚未遷移，本次新增與修改照文件寫。

### 動手前評估

讀完要修改的程式後，對照命中文件的規範條目與 `docs/architecture.md` 分層；僅在引入新模式或發現同一件事（錯誤處理、資料存取、log）同目錄有歧義寫法時，搜尋同目錄既有寫法並於該模組 `## Invariants and gotchas` 補一條規範條目（無法判定目標寫法時由使用者決定）。無任何專案文件時依 [doc-types.md](references/doc-types.md#無任何專案文件時建立入口) 建立最小 `docs/architecture.md`。

## 2. Review 前：更新文件

專案入口已指定共用規格、商業規則或 OpenAPI 來源時，直接核對受影響條目（已選裝 [knowledge-management](../knowledge-management/SKILL.md) 時依其分析版本影響）；共用 OpenAPI 契約與 flow 對共用部分只引用來源版本和位置，不兩處維護，本端規則依下方「已關聯產品的本地商業規則」記錄。

| 查詢結果 | 處理 |
|---|---|
| 命中，且文件記錄的事實仍成立 | 不改寫（只動實作細節時不改） |
| 命中，但入口、流程骨架、業務規則、共用狀態、契約或假設不符 | 原地更新受影響區塊 |
| `uncovered` | 符合跨模組流程、公開契約、共用狀態、重要入口、決策或難恢復脈絡才新建；單純 bug fix、簡單 CRUD 或實作細節不建 |

公開行為、選項、預設值、錯誤結果或流程改變時，用新舊名稱、選項名或行為關鍵字搜尋 `docs/` 與 README，同步 Lookup 沒列出、仍有效的其他敘述。同範圍已有有效的搜尋結果就沿用。

要新建或大幅改寫文件時，只讀 [doc-types.md](references/doc-types.md) 的路由、卡片、檢查與索引、建立與關聯細節，另讀目標類型的章節。新增、刪除卡片或改了 `description`／`covers` 後執行 `agent-workflow project-doc --action Index`。

### 已關聯產品的本地商業規則

初始化與行為變更時，在各元件的 `docs/flows/<功能>.md` 的 `## Business rules` 或既有對應文件寫明本端的條件、限制值、成功與失敗結果，附共用規格 ID 與完整版本（Git commit SHA 或 YouTrack 索引文章 ID 與 SHA-256）。文件要能獨立解釋本端行為。前端涵蓋互動、欄位驗證與錯誤顯示，後端涵蓋獨立驗證、API 錯誤與資料異動。只記錄本端相關內容，沿用唯一 OpenAPI。變更時同步本地規則、實作與測試，區分待實作與現況。

### 已知問題

`docs/known-issues.md` 記錄審查時發現、本次不修的舊問題，第一次需要時才建立。寫入時機與例外依 [review](../workflow/review.md#舊問題)。每筆格式：

```markdown
## <一句話標題>

- 等級：Medium
- 位置：`src/export.js` 的 `buildFileName`
- 觸發情境：<誰在什麼情況下做了什麼>
- 影響：<得到什麼錯誤結果>
- 發現日期：YYYY-MM-DD
```

- 位置寫檔案與函式名稱，不寫行號，程式移動後才找得到。
- 不加卡片：檔案內容提到要改的路徑時，Lookup 會在 `related_unindexed` 列出它。
- 動手前 Lookup 列出這份文件時，讀提到該路徑的項目。影響本次規格或具體例子的納入本次範圍，其餘不處理。
- 修好後刪除該筆。已記錄的問題變嚴重時，更新等級、觸發情境與影響。

## 3. Review 時

reviewer 依第 2 節同一套判準核對；brief 的相關文件只是參考清單，不必逐條回覆。
