# GitHub 操作與對帳

## 建立與更新

先查目前 GitHub MCP 提供的操作與權限。依[讀回與恢復](../SKILL.md#讀回與恢復)逐項比對，只寫入定案範圍內的差異。

- 依 `management.owner`、`project_number` 核對目標。尚無編號時先查 owner 下含產品 ID 的 Project 與關聯 repo，只有確認不存在才建立，並將產品 ID 寫入簡介。名稱相同但識別不明時交使用者選定。讀回編號後才回填入口。
- 查既有欄位和選項 ID，依[狀態表](../SKILL.md#狀態與恢復)對應 Status，補齊 Priority、Component、Phase、Iteration、Risk。沿用原生 Repository、Assignees、Milestone 和 Issue 關聯。依產品階段同步各 repo 的里程碑。
- 依需要建立或更新 Roadmap、Backlog、Agent Queue（Ready 且未指派）、按元件與狀態分組的檢視。
- 既有 Issue 核對原位置，不自動搬移。新開單時先沿用元件已確認的開單位置，GitHub 元件預設在自己的 repo 開單。只有其他平台且尚無開單位置的元件才用 `management.issue_repository`。缺少時首次確認後記入產品入口，例如 `management: {provider: github, owner: example, project_number: 23, issue_repository: example/inventory-issues}`。保留 `component` 指向實作位置。全產品改址須另行確認範圍。
- 取得 Issue 編號後查是否已加入 Project，補入缺少的項目。用該 Project 的 item ID 設欄位，分別同步 Epic 的子任務和契約中的前置依賴。逐項核對並保留 URL 與 ID。例如 Issue 已建立但加入 Project 失敗，保留 Issue URL，只補加入與後續欄位。
