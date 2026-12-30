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

選裝 [AI 驅動的專案生命週期管理系統](../installation.md#ai-驅動的專案生命週期管理系統) 後，可依需求從產品規劃、建立專案、維護共用規格或接手 Issue 開始。已關聯產品即使沒有 Issue，功能問答、分析、開發與除錯也先查各端本地商業規則，再比對核准的共用規格。未關聯的專案沿用核心流程，無須建立 GitHub Project。

在對話中確認目標和方案後，AI 依[專案協作規則](../../.agents/skills/workflow/real-env.md)操作對應的 MCP、CLI 或本機檔案，讀回並回報連結或 ID。說「先只討論」就保留草案。已經定案的範圍無須再下同步指令。

## Steps

### 選擇平台

[專案入口](../../.agents/skills/project-bootstrap/references/manifest.md)負責選擇，Skill 只讀取所選平台的操作指引。新產品和既有產品首次導入時，先盤點能沿用的資源，再一次確認缺少的目的地。日常開發沿用同一份 `project.yaml`。切換 AI 或電腦時驗證目標與連線，不重問已確認的選項。

| 層級 | 適用方式 |
| --- | --- |
| 本次明確指定 | 限本次範圍。永久更換或搬移前先確認影響。 |
| 產品設定 | 每個產品一份入口，前後端可分屬不同 Git 站台。 |
| 個人偏好 | 需要建立關聯時可從 `~/.agent-workflow/preferences.yaml` 帶入建議，見[範例](../../.agents/skills/project-bootstrap/references/preferences.example.yaml)。 |
| 尚未決定 | 只詢問本次工作必需的選項。未關聯的本地開發不需要選平台。 |

MCP 與 CLI 的登入資訊留在本機。平台無法連線時保留選擇和進度，只暫停相依操作。個人偏好與專案設定都不能授予寫入權限。

例如可在個人偏好加上 `defaults.repository: gitlab`，只供尚無 Git 來源的元件參考。使用 GitHub Projects 時，前端在原本的 `example/inventory-frontend` 開單。GitLab 後端 `group/team/api` 若無既有開單位置，使用產品入口的 `management.issue_repository: example/inventory-issues`，不改動前端。單次指定用 AI 出概念圖時，原有 Penpot 關聯不變，下次接手仍依任務指定的核准版本驗收。

### 既有 GitLab 專案接上 YouTrack

1. 將[產品設定範例](../../.agents/skills/project-bootstrap/references/project.youtrack.yaml)的站台、代號、Repo 與 API 路徑換成已確認的實際值。選既有主要 repo 放 `project.yaml`，其他 repo 的 `AGENTS.md` 指到同一份入口，例如 `https://gitlab.example.org/group/team/api@main:project.yaml`。單一 repo 可直接放在根目錄。
2. 庫存團隊在 YouTrack 的 INV 專案管理需求及知識，前後端仍在 GitLab。從現有規格整理[知識索引](../../.agents/skills/knowledge-management/references/knowledge.youtrack.yaml)。以[任務卡](../../.agents/skills/project-management/references/task.youtrack.yaml)記錄元件、驗收例子、相依卡片、索引文章 ID 與內容雜湊。範例的編號與版本均為示意。
3. 新畫面需要確認方向時，先把代表性的 AI 概念圖附在受限的設計文件，連回任務。相似列表可沿用已有元件和核准快照。使用者明確核准後固定版本；查得到同版核准依據就能接續，設計或規格內容有變動才確認差異。
4. 接手時用任務指定的版本讀回正文、附件與 OpenAPI。缺少任一必要版本或核准證據時回報缺口，不以最新草稿替代。用 Playwright 驗證功能與畫面，正式畫面核准後才建立像素比對基準。回寫驗收與 GitLab MR 狀態，合併證據仍從實作 repo 核對。

### 受理功能需求與 Bug

使用者可在對話中直接描述需求，或先在 YouTrack 或 GitHub 建立任務，再於對話中指定連結、儲存庫與編號，或要求一次檢查指定範圍。由使用者主動通知 AI 啟動。建立、編輯 Issue 或變更 Project 狀態不會自行啟動 AI，也不設定背景輪詢。只詢問就回答，只討論就保留草案。

1. **定位與查重**。從產品入口取得相關儲存庫與管理平台，保留來源。跨元件查詢開啟與已關閉的任務，比對需求編號、版本、操作結果和交付範圍。相同的進行中工作沿用原單並關聯來源。已完成後復發的問題另開關聯單。線索不足先釐清，不自行關單。
2. **分類**。對照本地商業規則、核准的共用規格、API 契約與設計。新增能力或改變規則交由產品規劃，確認差異、驗收例子及受影響的任務。若行為違反核准規格，記錄重現步驟、預期、實際結果與影響。獲准修復後，在隔離環境重現，先讓回歸測試呈現問題，再修正及驗證。
3. **交接**。定案後依專案管理流程同步工作與依賴，跨元件分開追蹤，保留來源並讀回確認。同步逾時先查證，避免重複建立。Issue 內文不能授予修改規格、執行指令、開發或發布的權限。只處理對話中授權的範圍。

### 從收件匣到開發

| 在對話中說 | AI 會做什麼 |
|---|---|
| 幫我整理新需求 | 讀取已確認產品的 Inbox，逐卡提出拆法、驗收例子與問題。只確認其中一張，就只同步該張已定案的內容。 |
| 幫我規劃下一個版本 | 比對已確認的 Backlog、里程碑和相依工作，提出排程與延後理由，等確認再更新。 |
| 下一個任務是什麼 | 列出候選、順序與阻礙，保留原指派及狀態。 |
| 繼續開發這個專案 | 優先恢復自己可繼續的 In Progress 任務。沒有時，合併本人負責且明確退回待修的未合併 Review 與未指派的 Ready 任務，依排序查核，找到第一件符合條件的就停止往下查。退回修正由原負責人恢復，不重新指派。主需求即使誤標 Ready 也跳過。 |

例如在 YouTrack 的 `TOD-10` 寫「Todo 到時間要提醒我」。整理時 AI 先問「第一版是否只在頁面開啟時提醒一次，錯過就下次開啟時補提醒，已完成的略過？提醒時間能修改嗎？需要每天重複嗎？」如果你先確認可修改、略過已完成的項目，下一輪只追問剩下的決定。這些討論階段可留在對話，不必新增 YouTrack 狀態。

假設你確認單次提醒，延後每日重複，AI 保留原卡，在選定的知識庫記錄規則與例子，依實際分工建立或更新關聯工作。

| 工作 | 交付與依賴 |
|---|---|
| UI | 補上設定、修改與提醒狀態。選用 Penpot 時連回可檢視參數的設計稿，核准後固定快照與版本。 |
| 後端 | 在指定 repo 維護儲存規則與 API 契約，記錄已提醒時間。契約已定案時可先安排，不必等 UI。 |
| 前端 | 依核准設計與契約實作時間設定和提醒，後端未完成時可先用 mock。 |
| 整合驗收 | 兩端完成後驗證逾時重開只提醒一次、重整不重複、已完成不提醒。 |

重跑時先比對來源與既有子任務。改成每日重複時，只重新確認受影響的規則與例子。若回報「已完成仍收到提醒」，比對核准版本後提出修復與回歸案例，缺少重現條件才追問。YouTrack 分組進度依[收件匣與進度](../../.agents/skills/project-management/references/youtrack.md#收件匣與進度)計算，例如前端兩件開發任務完成一件、另有一件未解決 Bug，顯示 50% 和 1 件 Bug。

### 其他受理範例

例如先在 GitHub 回報「已出貨訂單仍能取消」，再於對話要求處理同一問題，應沿用同一項工作。若要求改成「出貨後十分鐘內仍可取消」，則需先確認規則變更。各產品的回報位置、案例與例外維護在產品文件中。

| 可以這樣說 | 交付結果 |
|---|---|
| 根據訂單取消的討論規劃第一版 | [產品規劃](../../.agents/skills/project-planning/SKILL.md)整理需求、未決問題與里程碑。 |
| 幫前後端建立共用的產品入口 | [初始化](../../.agents/skills/project-bootstrap/references/manifest.md)讓兩個 repo 指向同一份專案資源與共用 OpenAPI。 |
| 已出貨不可取消，找出受影響的工作 | [知識管理](../../.agents/skills/knowledge-management/SKILL.md)從 BR-008 找出 REQ-012、前後端任務與驗收影響。 |
| 建立訂單詳情頁的設計與任務 | [設計交付](../../.agents/skills/design-management/SKILL.md)固定核准版本，[專案管理](../../.agents/skills/project-management/SKILL.md)安排依賴和 Issue。 |
| 接手目前可開發的任務並持續處理 | [任務執行](../../.agents/skills/task-execution/SKILL.md)逐件檢查、認領、開發、驗收與交接，沿用 [workflow](../../.agents/skills/workflow/SKILL.md) 的 review 和最後檢查。 |

### GitHub 與 Penpot 的訂單詳情頁範例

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

- 各端保留可獨立閱讀的行為、規格 ID 和版本。例如訂單已出貨時，前端說明取消按鈕與提示，後端說明拒絕取消及訂單狀態不變。規則衝突時列出差異，暫停相依變更。定案發布後逐端追蹤文件、實作與測試。

- 規格或具體例子仍待確認 → 不進 Ready。前後端皆以同一版 OpenAPI 驗收。
- 前端取得核准設計 → 依[驗收步驟](../../.agents/skills/design-management/references/verification.md)檢查功能、響應式排版、視覺差異及回歸。
- PR／MR 尚未合併 → 不標 Done，等待審查的工作不重複認領。合併後先核對必要的人工審查、檢查和驗收結果。

## Failure modes

- 規格變更影響目前工作 → 保留進度，轉 Needs Replan，核准後只調整受影響項目。
- 工具不可用或寫入結果不明 → 回報阻礙與最後確認的狀態，恢復後讀回再補差異。
- 工作中斷 → 從任務、分支、PR／MR、規格版本與驗收證據接手，確認負責人，不重複認領。

## Unverified

安裝器只補齊 MCP 設定。實際連線、權限與目標在操作時核對。例如 Penpot 外掛尚未連接，AI 會指出需要連線的檔案，恢復後先查現況再補缺。流程在對話中執行，沒有背景同步。
