---
name: project-management
description: "管理 GitHub Projects、Issues、任務依賴與進度，或核對合併狀態時使用。"
---

# GitHub 專案與任務

## 建立與同步

1. 依[專案入口](../project-bootstrap/references/manifest.md)核對產品與目標。使用者定案後，依 [workflow 真實環境規則](../workflow/real-env.md) 直接呼叫 GitHub MCP 執行[對帳與同步](references/github.md)。排程定案不授權認領或開發。
2. 每個產品共用一個 Project。依 [project-planning](../project-planning/SKILL.md) 的里程碑拆 Epic 和 Issue。同一需求的前端與後端分開。先查所有狀態的相關 Issue，依產品、需求 ID、元件和交付範圍重用既有工作。已完成工作的新變更另建關聯 Issue。
3. 在 Issue 本文用一個標為 `yaml` 的程式碼區塊保存[任務契約](references/task.schema.json)，見[範例](references/task.example.yaml)。只更新受管區塊並保留其他內容，有多個候選區塊先釐清。Issue 標題與契約一致，進度、優先順序和負責人從平台讀取。依賴使用完整的 `owner/repo#編號`。
4. 資料不足的草案留在 Draft。前端或涉及畫面的工作須等[核准設計與快照](../design-management/SKILL.md#版本與任務)在指定的規格版本可讀，才補齊契約並排程。其餘工作照常同步。依下表設定 Project 狀態並讀回。

## 認領條件

轉 Ready 和實際認領前都查一次。下列任一條不成立，回報具體原因與待辦。

- 契約有效，`project_id` 相符，`component` 指向實作 repo，範圍、具體驗收例子與驗證方式已確認。未確認的規格與例子依 [spec](../spec/SKILL.md) 補齊。
- [知識與 API](../knowledge-management/SKILL.md) 的版本可重現且已核准。對照最新核准版本檢查實質差異。使用 OpenAPI 時納入 `contract_test`，跨 repo 的契約另填 `specification.contract_revision`。
- 前端或涉及畫面時，核對設計版本、路由、快照、UI ID 與驗收方法。依元件的 `type` 和實際範圍判斷，包括元件鍵不是 `frontend` 的情況。
- 依賴清單與平台關聯一致，沒有循環、自己依賴自己、未完成或取消的前置工作。關閉但未完成的 Issue 不算已滿足。

## 狀態與恢復

| 狀態 | 轉入條件與下一步 |
|---|---|
| Draft → Backlog | 已整理出可排程範圍，尚待排入開發。 |
| Ready | 上述條件都成立，供 [task-execution](../task-execution/SKILL.md) 認領。 |
| In Progress | 單一執行者認領後，讀回確認負責人與狀態。Review 有明確待修事項時，原負責人重查版本與依賴後才可恢復工作。 |
| Review | 驗收、獨立 review、最後檢查通過且已取得對應 PR。 |
| Done | 已確認對應目標分支的所有必要 PR 合併，必要審查、CI 與驗收均通過。`policy.merge: human_review` 要有涵蓋合併版本的人工核准紀錄，機器人或 agent 的 review 無法代替。證據不足時保留未完成狀態。 |
| Blocked | 依賴、工具、權限或證據缺漏。記錄阻礙及解除條件，解除後重查認領條件。 |
| Needs Replan | 規格、契約或設計變更影響工作。待新版核准後，更新引用、依賴與驗收條件，再判斷 Ready。 |
| Cancelled | 使用者明確取消，保留歷程並重查下游任務。 |

中斷、重送或 PR 合併後狀態未同步時，依[GitHub 操作](references/github.md)核對再補寫。無法讀回時標明「尚未確認」，不可聲稱已更新。
