---
name: design-management
description: "建立或修改 Penpot 原生設計稿、核准設計快照，或依設計版本驗收前端任務時使用。"
---

# Penpot 設計與交付

接手已有設計的 Issue 時，先核對下方「版本與任務」。只做前端驗收時直接讀[驗收步驟](references/verification.md)。

## 設計與核准

1. 畫面需求與目標定案後，依 [workflow 真實環境規則](../workflow/real-env.md) 直接呼叫 Penpot MCP，按工具指引讀取目前專案與開啟的檔案，核對 `project.yaml` 中 `design` 的 `provider: penpot`、`project_id` 與 `file_id`。連線失敗或無法確認目標一致時，暫停該設計的寫入。
2. 依路由、狀態、尺寸與既有頁面、畫板 ID 查重。沿用設計系統的色彩、字型、間距與元件實例，以可編輯的原生圖層建立或更新畫板，補齊操作流程與驗收條件所需的互動和狀態。
3. 讀回畫板、元件與尺寸，依畫板 ID 匯出各尺寸與狀態的預覽，連同可查證的設計版本交給使用者核准。核准前維持草稿。核准後重新讀回比對，若畫板有變動就重新匯出並請使用者確認變更。保存核准的同版匯出檔為快照，按版本、尺寸與狀態區分路徑，保留舊版供既有任務重現。

## 版本與任務

- 交付時依 [knowledge-management](../knowledge-management/SKILL.md) 在共通知識索引的 UI 條目所指文件（例如 `entries.UI-001.path`）記錄核准依據、路由、Penpot 檔案與畫板 ID、設計版本，以及各尺寸與狀態對應的快照路徑。快照存於共通知識 repo，使用測試資料。
- 取得含核准文件與快照的共通知識 commit 後，依 [project-management](../project-management/SKILL.md) 呼叫 GitHub MCP 關聯 Issue 並讀回核對。頂層填 `route`，`specification.references` 引用 UI ID，`specification.revision` 填該 commit 的完整 SHA。任務的 `design` 記錄 `provider`、`file_id`、`board_id`、`revision`（設計版本）和 `snapshot`（主要快照相對該 repo 根目錄的路徑）。ID、版本或匯出證據缺漏時保留待辦，不猜填或轉 Ready。
- 讀取時在指定 commit 核對 UI 條目已核准、上述欄位一致且快照可讀。符合時可離線使用，Penpot 中的新草稿不取代核准版。缺少必要證據時回報阻礙。新核准版本影響任務時，交由 project-management 重新規劃，再更新任務引用。
