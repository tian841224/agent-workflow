---
name: project-docs
description: "改動會讓專案 `docs/` 失準、新增功能流程、對外 API 或難以逆轉的決策，或需要依路徑找專案文件時使用。"
---

# Project Docs

目標 repo 的 `docs/` 回答「這塊 code 是什麼、流程怎麼走、業務規則是什麼、為什麼這樣決定」。這套做法不依賴任何任務紀錄。小修改（定義見 `AGENTS.md`）不做第 1 節的手動 Lookup 與動手前評估，規範條目與分層交給 reviewer 的架構檢查；改完後文件記錄的事實不再成立時，仍依第 2 節更新。

## 1. 動手前：Lookup 與評估

對本次要動的路徑執行 Lookup。Claude／Codex 第一次編輯某目錄的程式檔時，hook 會在那次編輯時附上全部相關文件與收尾順序，需要時讀這些文件。用 shell 修改、Antigravity，或要看完整結果時，自行執行 Lookup 指令：

```text
agent-workflow project-doc --action Lookup --repo-root <repo-root> --paths '<本次要動的路徑>'
```

回傳的結果分三種狀態，各有對應動作：

| 狀態 | 欄位 | 動作 |
|---|---|---|
| 已關聯 | `docs`：`covers` 命中的文件（缺 `description` 時以文件標題代替，並標 `description_missing: true`） | 依 `description` 判斷這份文件是否在說明要動的程式，是就讀 |
| 未關聯 | `related_unindexed`：沒有卡片（定義見 [doc-types.md](references/doc-types.md#卡片)）、但內文提到這些路徑、所在目錄或目錄名稱的文件 | 依 `title` 與 `matched` 判斷後讀；確認它在說明這段程式就補卡片（見第 2 節），只加卡片，不改格式與內文 |
| 沒有文件 | `uncovered`：沒有任何文件涵蓋的路徑 | 先用模組名稱搜尋 `docs/` 與 README；仍找不到，值得寫文件（模組、流程、業務規則）才依 doc_type 新建（見第 2 節） |

另有 `overview_candidates`：repo 層級的總覽（`architecture`、`glossary`），影響面需要時才讀。`related_unindexed` 只留前 5 筆（`related_unindexed_truncated` 是省略的筆數）；`related_unindexed_incomplete: true` 表示 repo 太大、結果不完整，此時自己用模組名稱搜尋。

文件與現況程式不一致時以程式為準，並把差異列入這次要更新的文件；規範條目例外：以文件為準，程式不符代表該處尚未遷移，本次新增與修改的程式照文件寫，不沿用。

### 動手前評估

讀完本次要修改的程式後、動手前，檢查兩件事：

- 要修改的程式是否違反命中文件的規範條目，或 `docs/architecture.md` 的分層。評估時一律讀 `architecture.md` 的分層區塊。
- 本次要寫的那件事（例如錯誤處理、資料存取、log）是否有兩種以上寫法。範圍是要修改的檔案所在的目錄：對那件事搜尋一次同目錄的既有寫法，不擴及其他目錄。

任一成立時，在該模組文件的 `## Invariants and gotchas` 補一條規範條目（格式見 [doc-types.md](references/doc-types.md#規範條目)）；沒有發現時不寫。文件或既有決策已能判定目標寫法時直接記錄；無法判定時列出兩種寫法的位置與差異，由使用者決定後再記錄。本次只讓新增與修改的程式符合目標寫法，其餘位置的舊寫法留在條目中，不在本次修改。


### 目標 repo 沒有任何專案文件

Lookup 的 `docs`、`overview_candidates` 與 `related_unindexed` 都是空的，且自行搜尋也找不到，代表沒有可快速理解專案的入口。先建立 `docs/architecture.md` 再開始修改。其餘文件類型依第 2 節按需建立，不批次補齊。這裡只建立讓本次修改能進行的最小入口，不萃取編碼規範；使用者要求初始化或補齊開發規範時，改依 [project-bootstrap](../project-bootstrap/SKILL.md)。

- 內容來自一次讀取 repo 頂層目錄、entrypoint、設定檔與既有 README，區塊規格見 [doc-types.md](references/doc-types.md#architecture)。
- 追不出用途的部分寫進 `## Unverified`，不用推測填空。

## 2. Review 前：更新文件

專案入口已指定共用規格、商業規則或 OpenAPI 來源時，直接核對受影響條目。已選裝 [knowledge-management](../knowledge-management/SKILL.md) 時，依該技能分析版本影響。下列 flow 與 API 文件對共用部分只引用該版本和位置，保留 repo 自身實作說明，避免兩處維護同一契約。

實作完成後、送 review 前，依 Lookup 結果處理：

| 查詢結果 | 處理 |
|---|---|
| 命中，且本次改動沒有改變文件記錄的事實 | 不改寫 |
| 命中，但入口、流程骨架、業務規則、共用狀態、契約或假設已與文件不符 | 原地更新受影響的區塊 |
| `uncovered` | 符合下方判準才建立文件；不符合就不寫 |

判準是「文件記錄的事實是否仍成立」，不是「有沒有改到檔案」：只動不影響流程骨架的實作細節時，正確結果就是不改。

`uncovered` 只有符合下列其中之一才建立文件：

- 跨模組流程
- 公開 API／契約
- 共用狀態或不變量（invariant）
- 不直觀但重要的 entrypoint
- 難以逆轉的架構決策
- 只看程式碼很難快速恢復的脈絡

單純的 local bug fix、單一函式行為、簡單 CRUD 或 implementation detail 都不符合；長期重複改同一小模組仍逐次判斷。

依改動內容對應的文件：

- **新功能或功能行為改變**：更新或建立 `docs/flows/<功能>.md`，確認過的業務規則（規格中的具體例子）整理進 `## Business rules`。
- **新增或修改對外端點**：`docs/api/<slug>.md` 沒有就建立、已有就核對 request／response／errors 是否仍正確。
- **新的取捨**：符合 decision 三條件時建立 `docs/decisions/<slug>.md`。
- **跨模組共用的框架慣例**（錯誤封裝、transaction、ORM 用法等）：寫進 `docs/conventions/<主題>.md` 或共用基礎設施的 module 文件。
- **同一概念用了不同詞，或同一個詞指涉兩件事**：在 `docs/glossary.md` 補一則。

單一文件只放單一主題，內容變大時拆成多份。要建立或改寫文件時才讀 [doc-types.md](references/doc-types.md)：`docs/` 佈局、卡片欄位、各類型的區塊，以及 `Check`／`Stale`／`Index`。

### 卡片與索引

卡片的欄位與判定見 [doc-types.md](references/doc-types.md#卡片)。

- 專案原有的文件（沒有 `doc_type`，或沿用專案自己的格式）建立關聯時只加 `description` 與 `covers`，內文不動，照原本的格式更新；它描述的程式被這次改動改變時才更新。
- workflow 新建的文件有完整卡片，加上 `doc_type`，照 doc-types 規範。
- 新增、刪除卡片或改了 `description`／`covers` 後執行 `agent-workflow project-doc --action Index`；不手動維護文件索引。需要確認一份文件符合 doc-types 時執行 `agent-workflow project-doc --action Check --doc <path>`（結束 hook 不檢查文件格式）。

## 3. Review 時

reviewer 依第 2 節的同一套判準核對（檢查表的「文件」列見 [review-checklists](../workflow/review-checklists.md)）；brief 的相關文件只是參考清單，不必逐條回覆。
