---
name: knowledge-management
description: "建立或查閱產品共用規格、商業規則與決策，或分析知識版本變更對任務的影響時使用。"
---

# 產品共通知識

## 依任務讀取

1. 從 [project-bootstrap](../project-bootstrap/SKILL.md) 建立的 `project.yaml` 取得 `knowledge.repository` 與 `knowledge.entrypoint`。新規劃從 `knowledge.branch` 取得已核准版本的完整 commit SHA。接手任務用 Issue 的 `specification.revision`，索引和正文都讀該 SHA，不能用最新分支代替。
2. 依 [知識索引 schema](references/knowledge.schema.json) 核對 YAML，拒絕重複鍵，確認 `project_id` 等於 `project.id`。從 `specification.references` 逐層展開每筆 `references`，每個 ID 各自核對。同一次工作中，repository、完整 SHA、path 全部相同的正文只讀一次。最新核准版本、依賴、認領狀態與寫後讀回仍即時查核。按 `path` 從知識庫根目錄定位文件，確認實際路徑仍在該 repo 內。多個 ID 共用一份文件時，以正文標示的 ID 找到對應條目。
3. 跨系統 API 只讀 `contracts.openapi` 指定的 repository 與 path。同一知識庫沿用規格 SHA，另一個 repo 須另取 `specification.contract_revision` 的完整 SHA。前端 mock、後端實作與契約測試都用同一版 OpenAPI。
4. 引用遺失、版本無法取得或內容衝突時列出受阻的 ID、版本或路徑，交給 [project-management](../project-management/SKILL.md) 處理。只有整條引用鏈都已核准，才能作為開發依據。狀態欄位本身不授予操作權限。

## 寫入與核准

- 定案後依 [workflow 真實環境規則](../workflow/real-env.md) 透過 GitHub MCP 核對知識庫分支、版本及引用來源，直接更新工作區的正文、索引和相關契約。沿用涵蓋此次範圍的 Git 授權，取得提交與推送授權後才能發布。從遠端讀回已發布的完整 SHA 與檔案內容，才用該版本同步 Issue。未發布時列出待提交差異，不能沿用舊 SHA 代表新內容。
- 按[範例](references/knowledge.example.yaml)維護穩定 ID。需求用 `REQ`，商業規則用 `BR`，架構與產品決策用 `ADR`、`PDR`，設計核准紀錄用 `UI`，可重用的開發經驗與事故處置用 `DEV`、`INC`。同一條目修訂或搬移保留 ID，替代決策另編 ID 並在正文註明取代關係。
- 共用文件只維護一份。各 repo 的實作細節、文件卡片與自動索引由 [project-docs](../project-docs/SKILL.md) 負責。已有文件可直接引用，知識索引只存定位、核准狀態和相依 ID，不複製正文。設計紀錄由 [design-management](../design-management/SKILL.md) 維護。
- 新增或實質變更先在提案版本標 `Draft`。依 [spec](../spec/SKILL.md) 確認規格和例子後才標 `Approved`。被取代的條目保留為 `Superseded`，修正受影響的引用。核對每個變更 ID、引用目標、檔案與正文，確保新舊任務都能從各自的 SHA 還原當時的規格。

## 變更影響

比較任務鎖定版本與候選版本的索引、正文、OpenAPI 和設計核准紀錄。從改動路徑對應的新舊 ID 及異動的引用關係反向追到使用它們的需求和 Issue。契約異動另查使用該端點的任務。只檢查受影響的範圍。

只要求分析時，列出新舊版本、受影響的 ID、Issue、前後端行為與待重驗項目。只有排版改動時保留原任務版本。

變更定案且影響開發或驗收時，先停止受影響的工作，依 project-management 呼叫 GitHub MCP 將受影響的 `Ready` 和進行中任務轉為 `Needs Replan`，讀回確認已退出可認領佇列。即使新版尚未發布也先執行。等新版核准並可讀後，更新任務引用、依賴與驗收條件，重查認領條件後才可轉回 `Ready`。
