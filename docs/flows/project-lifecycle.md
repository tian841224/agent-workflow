---
doc_type: flow
description: 從產品討論、跨 repo 規格與排程到任務接手、設計驗收及合併對帳
covers:
  - .agents/skills/project-planning/
  - .agents/skills/project-bootstrap/
  - .agents/skills/knowledge-management/
  - .agents/skills/project-management/
  - .agents/skills/design-management/
  - .agents/skills/task-execution/
  - .agents/skills/project-docs/
---

# 產品開發流程

## Trigger

選裝 [AI 驅動的專案生命週期管理系統](../installation.md#ai-驅動的專案生命週期管理系統) 後，可依需求從產品規劃、建立專案、維護共用規格或接手 Issue 開始。一般開發與補齊專案規範只需核心技能，無須建立 GitHub Project。

在對話中確認目標和方案後，AI 依[專案協作規則](../../.agents/skills/workflow/SKILL.md#真實環境)直接呼叫對應的 MCP，讀回並回報連結或 ID。說「先只討論」就保留草案。已經定案的範圍無須再下同步指令。

## Steps

| 可以這樣說 | 交付結果 |
|---|---|
| 根據訂單取消的討論規劃第一版 | [產品規劃](../../.agents/skills/project-planning/SKILL.md)整理需求、未決問題與里程碑。 |
| 幫前後端建立共用的產品入口 | [初始化](../../.agents/skills/project-bootstrap/references/manifest.md)讓兩個 repo 指向同一份專案資源與共用 OpenAPI。 |
| 已出貨不可取消，找出受影響的工作 | [知識管理](../../.agents/skills/knowledge-management/SKILL.md)從 BR-008 找出 REQ-012、前後端任務與驗收影響。 |
| 建立訂單詳情頁的設計與任務 | [設計交付](../../.agents/skills/design-management/SKILL.md)固定核准版本，[專案管理](../../.agents/skills/project-management/SKILL.md)安排依賴和 Issue。 |
| 接手目前可開發的任務並持續處理 | [任務執行](../../.agents/skills/task-execution/SKILL.md)逐件檢查、認領、開發、驗收與交接，沿用 [workflow](../../.agents/skills/workflow/SKILL.md) 的 review 和最後檢查。 |

### 訂單詳情頁從討論到驗收

1. 新產品先確認要使用的 GitHub 帳號、repo、Project 與 Penpot 檔案。AI 查找現有資源，必要時在確認的範圍內建立缺少的資源，將核對過的關聯記入 `project.yaml`。
2. 討論過桌機、手機版面與取消訂單的成功、拒絕情境後，說「訂單詳情頁就照這版」。AI 透過 Penpot MCP 建立或更新原生畫板，提供預覽供你確認。
3. 說「核准這版設計」後，AI 保存同版快照及規格。若尚未授權提交與推送，只需補足缺少的授權。取得可讀的規格 SHA 後，AI 透過 GitHub MCP 建立或更新對應 Issue、設計引用與 Project 欄位，回報可查核的結果。
4. 說「接手這張 Issue」後，AI 核對依賴並認領。開發完成後，透過 Playwright MCP 在一次性環境操作畫面，與核准快照比對，將驗收結果與進度同步回 GitHub。僅排程時不會認領或開始開發。

### 以庫存管理系統為例

三份 YAML 可搭配使用。建立專案時，將示例的 owner、ID、SHA、檔案與路由換成已確認的實際值。

| 位置 | 契約與範例 | 如何銜接 |
|---|---|---|
| 共通知識 repo 根目錄 `project.yaml` | [Schema](../../.agents/skills/project-bootstrap/references/project.schema.json) · [範例](../../.agents/skills/project-bootstrap/references/project.example.yaml) | 前後端的 `AGENTS.md` 都指向 `example/inventory-specs@main:project.yaml`。 |
| 此例的 `docs/knowledge.yaml` | [Schema](../../.agents/skills/knowledge-management/references/knowledge.schema.json) · [範例](../../.agents/skills/knowledge-management/references/knowledge.example.yaml) | UI-001 指向設計核准紀錄，REQ-012 與 BR-008 共用一份流程文件。 |
| GitHub Issue 本文 | [Schema](../../.agents/skills/project-management/references/task.schema.json) · [範例](../../.agents/skills/project-management/references/task.example.yaml) | 指定共通知識 commit、前置工作、驗收例子與設計快照。狀態和優先順序在 Project 維護。 |

## Business rules

- 規格或具體例子仍待確認 → 不進 Ready。前後端皆以同一版 OpenAPI 驗收。
- 前端取得核准設計 → 依[驗收步驟](../../.agents/skills/design-management/references/verification.md)檢查功能、響應式排版、視覺差異及回歸。
- PR 尚未合併 → 不標 Done，等待審查的工作不重複認領。合併後先核對必要的人工審查、檢查和驗收結果。

## Failure modes

- 規格變更影響目前工作 → 保留進度，轉 Needs Replan，核准後只調整受影響項目。
- 工具不可用或寫入結果不明 → 回報阻礙與最後確認的狀態，恢復後讀回再補差異。
- 工作中斷 → 從 Issue、分支、PR、規格版本與驗收證據接手，確認負責人，不重複認領。

## Unverified

安裝器只補齊 MCP 設定。實際連線、權限與目標在操作時核對。例如 Penpot 外掛尚未連接，AI 會指出需要連線的檔案，恢復後先查現況再補缺。流程在對話中執行，沒有背景同步。
