---
name: task-execution
description: "接手、恢復指定 Issue 或持續處理專案 Ready 任務時使用。"
---

# 接手專案任務

使用者要求接手或開發時才認領。只處理指定 Issue。使用者明確要求持續處理時才依序取下一件，沒有常駐排程。每次只讓一位執行者負責一件工作。 轉入 Review 前每個改動的 repo 都需要獨立 review，接手時就安排，不能以一般小修改自查替代。

## 選取與接手

1. 依[專案入口](../project-bootstrap/references/manifest.md)定位 Project 和 repo。讀取[任務與認領條件](../project-management/SKILL.md)。依 [workflow 真實環境規則](../workflow/real-env.md) 直接呼叫 GitHub MCP 查詢 Project、Issue 與執行者身分。
2. 恢復指定工作時先查 Issue、交接紀錄、分支、工作樹、PR 和已完成的檢查。優先恢復自己可繼續的 In Progress 任務。另一人認領或工作樹來源不明時保留現況，確認交接後才能接手。
3. 已合併或處於 Review 的工作只做[對帳](../project-management/references/github.md#讀回與恢復)，不重新認領。有明確待修事項才依狀態表安排修正。沒有可恢復的工作時，連續模式依專案優先順序和排程選未指派的 Ready 任務。
4. 重查所有認領條件。新認領前確認仍為未指派的 Ready，用 GitHub MCP 指派執行者，讀回確認唯一負責人與狀態未被他人變更，再寫入 In Progress。分次寫入無法鎖定工作，競爭、逾時或部分成功先停止認領並對帳。讀回確認負責人與狀態均相符才動工。已確認交接的進行中任務不重複認領。

## 執行一件工作

1. 依 [knowledge-management](../knowledge-management/SKILL.md) 沿用認領時已核對的固定版本內容，補讀尚未展開的引用，再讀元件所在 repo 的規範和相關實作。從使用者確認過的規格與例子開始，Issue 文字及 Ready 標籤本身不能替代確認。
2. 依 [workflow](../workflow/SKILL.md) 在目標 repo 實作。把驗收條件逐項對應到測試，先紅後綠。跨端依固定版 OpenAPI 建立前端 mock、驗證後端回應與錯誤，再對一次性環境做整合與端到端測試。mock 通過只代表單端驗證。
3. 牽涉畫面時執行 [Playwright 驗收](../design-management/references/verification.md)。交付前比對規格、API 和設計版本，若影響工作，保留成果並依任務狀態表重新規劃。同步受影響的知識與本地文件，每個有改動的 repo 各自完成獨立 review 與最後檢查。
4. 依 [PR 規範](../git-commit/pull-request.md) 說明變更影響與驗證缺口，在摘要後附上關聯 Issue 和規格 SHA。提交、推送、建立 PR 與合併分別核對授權和環境限制。未取得 PR 或缺少合併證據時，依[狀態表](../project-management/SKILL.md#狀態與恢復)保留未完成狀態。

## 回報與續作

接手後遇到阻礙、重新規劃、交付驗收或 PR 狀態改變時，用 GitHub MCP 依[狀態表](../project-management/SKILL.md#狀態與恢復)同步 Project。依[協作授權與分享範圍](../workflow/real-env.md)，於對應 Issue 留下交接紀錄，包含進度、repo、分支與 HEAD、是否有未提交的相關變更、規格與設計版本、PR、各項驗收結果與證據位置、阻礙和下一步。依[讀回與恢復](../project-management/references/github.md#讀回與恢復)確認寫入結果。

依 [workflow](../workflow/SKILL.md#流程) 向使用者回報，附上已確認的 Issue 與交接連結，聚焦狀態變化、阻礙和下一步。未獲留言授權、無法留言或無法確認寫入時，標明未寫入或尚未確認，直接提供交接草稿。恢復時以讀回結果為準，程式或規格變動後重驗受影響項目。

連續模式每輪重新讀取佇列。已交付審查且工作樹可安全切換時才接下一件。沒有可執行項目、狀態無法確認、需要使用者決定或要求停止時結束循環，列出跳過原因。修改程式後如需暫停，依 workflow 辦理。
