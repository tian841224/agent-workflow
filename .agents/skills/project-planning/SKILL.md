---
name: project-planning
description: "討論產品需求、商業規則、架構取捨或 Roadmap，以及需求、畫面或排程定案時使用。"
---

# 產品規劃

1. 先分清是新產品、現有產品變更或單次開發需求。與產品規劃無關的單次修改交給 [spec](../spec/SKILL.md)。已有產品時，從 [專案入口](../project-bootstrap/references/manifest.md) 找出相關決策與規格，列出本次差異。
2. 從討論整理使用者、要完成的操作、範圍、非目標、商業限制與可觀察的成功及失敗例子。列出會改變資料、權限、跨服務契約或 UI 的未決事項與建議。只有使用者確認的範圍與例子能作為開發依據，其餘保留 Draft。
3. 依 [knowledge-management](../knowledge-management/SKILL.md) 將需求、規則與決策分配固定 ID。跨端先定義共用狀態、錯誤語意、OpenAPI 來源與整合驗收。牽涉畫面時列出路由、互動和需要核准的狀態，交給 [design-management](../design-management/SKILL.md)。
4. 按可驗收的產品成果排 Roadmap。每個里程碑列優先順序、Epic、前置決策與完成條件。每個 Issue 指定一個主要元件、範圍、引用、依賴、驗收情境和驗證方式。先排契約與設計，再排實作和跨端驗收。

例如訂單取消，REQ-012 依 BR-008 拒絕已出貨訂單。核准取消契約後，後端實作與依 UI-001 開發的前端可分別進行，前端先依契約 mock。兩端完成後再以真實的一次性測試環境驗收，確認拒絕時庫存不變、畫面顯示原因。

## 定案後接續執行

依對話判斷使用者確認的是哪一版、哪些項目。「就照這版」指向唯一方案時，依 [workflow 真實環境規則](../workflow/real-env.md) 在本輪執行以下適用步驟，不等另一句「幫我同步」。僅討論或有多個候選版本時，交付草案與待決問題。

- 產品範圍定案後，由 [project-bootstrap](../project-bootstrap/SKILL.md) 補齊缺少的專案關聯。依 knowledge-management 更新已確認的規格與影響範圍。
- 畫面需求定案後，直接依 design-management 呼叫 Penpot MCP 製作可編輯的設計稿並交付預覽。使用者核准預覽後才固定快照與版本，接續同步設計引用。
- 已定案的工作依 [project-management](../project-management/SKILL.md) 呼叫 GitHub MCP 建立或更新 Issue 和 Project 排程。只同步受影響項目。設計待核准時，其他已具備條件的工作可先排程。
- 要求開發或接手時才依 [task-execution](../task-execution/SKILL.md) 認領、實作、驗收與回寫進度。只要求排程就停在排程結果。
