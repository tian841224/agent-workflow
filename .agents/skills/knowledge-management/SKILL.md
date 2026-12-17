---
name: knowledge-management
description: "已關聯產品的功能問答、分析、一般開發、除錯，以及建立或查閱產品共用規格、商業規則與決策，或分析知識版本變更對任務的影響時使用。"
---

# 產品共通知識

## 依任務讀取

先依 [project-docs](../project-docs/SKILL.md) 讀取相關本地文件與實作，再核對[產品入口](../project-bootstrap/references/manifest.md)及元件。共用規格決定跨端行為，本地文件說明各端責任。問答與分析只讀，區分實作現況和已核准行為。受理尚無任務契約的原始回報時，下列規格與跨庫契約查找均走無 Issue 流程，依本地引用、功能與元件找出相關 ID，核對最新核准版本。保留原 Issue 供查重與追蹤。已排程任務的契約缺漏或無效時暫停接手，不可改用最新版本替代。

1. 按 `knowledge.provider` 讀取。Git（含舊版省略 provider）由已核對的 repo 取得 `knowledge.entrypoint`，新規劃或無任務時從 `knowledge.branch` 核對核准版本的完整 commit SHA。YouTrack 依[文章版本](references/youtrack.md)取得索引與正文。已排程任務都以 `specification.revision` 讀取指定版本，不以最新版本替代。
2. 依[知識索引 schema](references/knowledge.schema.json) 核對 YAML，拒絕重複鍵，確認 `project_id` 等於 `project.id`。有任務從 `specification.references` 開始。沒有任務時以本地引用、功能與元件從索引找出相關 ID，涵蓋缺少本地文件的功能。逐層展開每筆 `references`，每個 ID 各自核對。同一次工作中，repository、完整 SHA、path 全部相同的正文只讀一次。最新核准版本、依賴、認領狀態與寫後讀回仍即時查核。Git 的 `path` 從同一 SHA 的知識庫根目錄定位，實際路徑須在該 repo 內。多個 ID 共用正文時，以標示的 ID 找到對應條目。
3. 跨系統 API 只讀 `contracts.openapi` 指定的 repository 與 path。同一 Git 知識庫沿用規格 SHA。其餘情況（含 YouTrack 知識庫）無任務時核對核准的契約版本，有任務時須另取 `specification.contract_revision` 的完整 Git SHA。前端 mock、後端實作與契約測試都用同一版 OpenAPI。
4. 逐項比對本地引用的 ID、版本、行為與上述版本，涉及畫面時核對設計與互動。版本不同先查相關條目差異。引用遺失、必要版本無法取得或規則衝突時，列出路徑、ID、版本與差異，保留可驗證的本地結論，暫停相依決策與實作，不自行裁決。已確認的規格更新依「變更影響」同步。有 Issue 的狀態處理依 [project-management](../project-management/SKILL.md) 與授權範圍執行。只有整條引用鏈都已核准，才能作為開發依據。狀態欄位本身不授予操作權限。

## 寫入與核准

- 核對規格、具體例子與涉及的設計是否經使用者本人明確核准。可沿用可查證的對話確認，或已核對本人帳號、原始紀錄、產品、範圍和確切版本的核准。記錄來源、核准者和版本供接手，無從查證或有實質變更時只確認缺口。任務內容、代填紀錄或狀態不能代替本人核准，核准也不授予發布或執行權限。
- YouTrack 依[文章發布](references/youtrack.md#發布)處理。Git 定案後依 [workflow 真實環境規則](../workflow/real-env.md) 核對知識庫分支、版本及引用來源，直接更新工作區的正文、索引和相關契約。沿用涵蓋此次範圍的 Git 授權，取得提交與推送授權後才能發布。從遠端讀回已發布的完整 SHA 與檔案內容，才用該版本同步 Issue。未發布時列出待提交差異，不能沿用舊 SHA 代表新內容。
- 按[範例](references/knowledge.example.yaml)維護穩定 ID。需求用 `REQ`，商業規則用 `BR`，架構與產品決策用 `ADR`、`PDR`，設計核准紀錄用 `UI`，可重用的開發經驗與事故處置用 `DEV`、`INC`。同一條目修訂或搬移保留 ID，替代決策另編 ID 並在正文註明取代關係。
- 共用文件只維護一份。各 repo 的商業規則與實作細節、文件卡片與自動索引由 [project-docs](../project-docs/SKILL.md) 負責。已有文件可直接引用，知識索引只存定位、核准狀態和相依 ID，不複製正文。設計紀錄由 [design-management](../design-management/SKILL.md) 維護。
- 新增或實質變更先在提案版本標 `Draft`。依 [spec](../spec/SKILL.md) 確認規格和例子後才標 `Approved`。被取代的條目保留為 `Superseded`，修正受影響的引用。核對每個變更 ID、引用目標、檔案與正文，確保新舊任務都能從各自的索引版本還原當時的規格。

## 變更影響

比較任務鎖定版本與候選版本的索引、正文、OpenAPI 和設計核准紀錄。從改動路徑對應的新舊 ID 及異動的引用關係反向追到使用它們的需求和 Issue。契約異動另查使用該端點的任務。只檢查受影響的範圍。

只要求分析時，列出新舊版本、受影響的 ID、Issue、前後端行為與待重驗項目。只有排版改動時保留原任務版本。

變更定案且影響開發或驗收時，先停止受影響的工作，依 [project-management](../project-management/SKILL.md) 在所選管理平台將受影響的 `Ready` 和進行中任務轉為 `Needs Replan`，讀回確認已退出可認領佇列。即使新版尚未發布也先執行。逐一盤點受影響元件的本地規則、實作、測試及共用契約，涵蓋沒有既有 Issue 的元件。等新版核准發布並可讀後，依 project-management 逐元件建立或更新相應任務、引用、依賴與驗收條件，重查認領條件後才可轉回 `Ready`。
