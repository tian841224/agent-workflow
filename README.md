# agent-workflow

Claude Code、Codex 與 Antigravity 共用的 AI 開發工作流框架。以「可機械判定的交給程式、需要理解的交給 agent、需要決策的交給使用者」為分界線：高影響修改的規格由使用者確認，實作與判斷交給 agent，檢查與 review 是否完成由結束 hook 把關。

安裝後，照常用自然語言提出需求，agent 會依情境載入指引並執行工作。

選裝 [AI 驅動的專案生命週期管理系統](docs/flows/project-lifecycle.md) 並連接指定專案後，由各產品的 `project.yaml` 指定 YouTrack、GitHub Projects 或本機任務。AI 可產生概念圖、沿用設計或使用 Penpot，按核准版本實作與驗收。

## 主要功能

- **結束前把關**：改過程式時，要有 review 紀錄與通過的最後檢查（`final-check`），或明確宣告暫停，agent 才能結束；三個平台都由結束 hook 檢查。Claude Code 與 Codex 的 agent 執行 `git commit` 前也用同一組條件檢查。
- **規格先行**：非小修改先寫規格與具體例子。涉及對外契約、資料結構、資安、權限、金流、不可逆操作，或需求有歧義時，使用者確認後才動手。
- **獨立 review**：邏輯修改由唯讀 subagent 依系統產生的 `.patch` diff 與 brief review，小修改與非程式修改可由主對話自審並留下紀錄。規格已標明碰到資安邊界時同時做 security review，其餘由 code reviewer 判斷，碰到時結束前再加一次。第二輪起只審 delta，並依修正內容只派需要的 reviewer，規格改變時重審全部修改。同一起因 3 個版本未通過，或累計 5 個版本未通過就停止修補，和使用者重新討論方案。
- **跨平台記憶**：記憶寫進各平台自己的原生記憶，在任一平台工作時自動帶出其他平台的相關記憶。
- **按需載入 Skills**：依情境讀取規格、架構、測試、除錯等指引，入口規則保持精簡。

## 任務流程

```mermaid
flowchart TD
    A["提出需求"] --> A1{"唯讀分析或整批只有純文件？"}
    A1 -- 是 --> A2["直接處理，跑專案規定的文件檢查"]
    A1 -- 否 --> B{"小修改且意圖明確？"}
    B -- 是 --> E["實作與開發中驗證"]
    B -- 否 --> C["列出規格與具體例子"]
    C --> D{"涉及高影響修改或有歧義？"}
    D -- 是 --> F["使用者確認規格與例子"]
    D -- 否 --> E
    F --> E
    E --> G["同步受影響文件"]
    G --> H{"小修改或不改產品行為？"}
    H -- 是 --> I["主對話自審並記錄"]
    H -- 否 --> J["準備 brief，派獨立 reviewer"]
    J --> K{"需要 security review？"}
    K -- 規格已標明 --> L["code 與 security review"]
    K -- code reviewer 判定需要 --> M["code review 通過後做 security review"]
    K -- 不需要 --> N{"必要 review 通過？"}
    L --> N
    M --> N
    I --> O["依整批修改選輕量或完整範圍，執行 final-check"]
    N -- 否，有 finding --> P["修正後依範圍審查 delta"]
    P --> J
    N -- 是 --> O
    O -- 失敗或檢查期間改檔 --> P
    O -- 通過 --> Q["結束回報"]
    E -. 需要停下 .-> R["記錄 pause 並說明原因"]
    R --> S["stop-check 核對暫停狀態"]
    Q --> T{"要由 agent 執行 commit？"}
    T -- 是 --> U["取得使用者授權"]
    U --> V["Claude／Codex commit 前檢查"]
    V --> W["執行 commit"]
    T -- 否 --> X["agent 結束"]
    W --> X
    X --> Y["stop-check 核對 review、final-check 或 pause"]
    S --> Z["放行結束回合"]
    Y -- 缺項 --> E
    Y -- 完成條件成立 --> Z
```

結束 hook 以工作樹基準比對：改過程式時，須有通過的 review（或符合條件的自審紀錄）與通過的 `final-check`；涉及資安邊界時還要有 security review。已記錄且仍有效的 `pause` 也會放行結束回合。程式再修改，或重新執行 review、`final-check` 後，暫停紀錄失效。純文件與唯讀分析不經過這條流程，直接處理。

修正 review finding 或 `final-check` 失敗後，依修正範圍重新 review；若只改文件或測試可由主對話自審。規格改變時，先前 review 失效並須重審。commit、push、rebase、merge 皆須先取得使用者授權；Claude Code 與 Codex 會在 agent 執行 commit 前檢查審查與檢查狀態。

## 安裝方式

需要 **Node.js 22 以上、npm、Git**（`git` 要在系統 PATH），以及要使用的 Claude Code（2.1.139 以上）、Codex 或 Antigravity。

```powershell
git clone https://github.com/tian841224/agent-workflow.git
cd agent-workflow
npm install
npm run build
npm run setup
agent-workflow verify
```

首次安裝按 Enter 只裝 12 個核心技能。選擇 `y` 會加裝 5 個技能，並補齊 GitHub、Penpot 與 Playwright 的 MCP 設定。只使用 Codex 時，最後兩步可改用以下指令。

```powershell
npm run setup -- --target-agent Codex
agent-workflow verify --target-agent Codex
```

Codex 的 hooks 新增或變更後，要在 Codex 執行 `/hooks` 重新核准才會生效。安裝位置、更新與選用整合（ponytail、design-and-refine、hallmark）見 [安裝與維護](docs/installation.md)。

## Skills

名稱可點開查看完整指引。必裝與選用項目以 [安裝清單](adapters/managed-manifest.json) 為準。

| Skill | 用途 |
| --- | --- |
| [workflow](.agents/skills/workflow/SKILL.md) | 修改程式、測試、設定或 agent 指令文件時的流程：規格確認、最後的檢查、文件同步、review、結束回報與暫停。 |
| [spec](.agents/skills/spec/SKILL.md) | 非小修改動手前撰寫規格：Goal、具體例子、假設與非目標，須確認的修改經使用者確認後才動手。 |
| [architecture](.agents/skills/architecture/SKILL.md) | 實作前的設計檢查與 reviewer 的架構診斷：檔案放置、依賴方向、分層與避免多餘的包裝層。 |
| [testing](.agents/skills/testing/SKILL.md) | 測試分層、各階段跑哪些測試與最後的檢查、一次性測試環境、mock 範圍與預期值來源，並依 TDD 先紅後綠。 |
| [diagnosing-bugs](.agents/skills/diagnosing-bugs/SKILL.md) | 實際行為與預期不符、原因尚未確認，或第二次修正同一任務時，建立可重現證據、收斂根本原因並補上測試。 |
| [refactor-sweep](.agents/skills/refactor-sweep/SKILL.md) | 移除、合併、搬移或改名既有識別字時，追查引用與測試替身，確認文件和行為同步收斂。 |
| [project-docs](.agents/skills/project-docs/SKILL.md) | 依路徑找出專案文件，以卡片與自動索引關聯文件，依 6 種文件類型判斷何時建立與更新。 |
| [project-planning](.agents/skills/project-planning/SKILL.md) | 從討論整理需求、商業規則、驗收例子與 Roadmap。 |
| [project-bootstrap](.agents/skills/project-bootstrap/SKILL.md) | 建立專案資源入口、開發規範與測試入口。 |
| [knowledge-management](.agents/skills/knowledge-management/SKILL.md) | 維護共用規格、決策與版本引用，分析變更影響。 |
| [project-management](.agents/skills/project-management/SKILL.md) | 管理 YouTrack、GitHub Projects 或本機任務、依賴與進度。 |
| [design-management](.agents/skills/design-management/SKILL.md) | 管理 AI 概念圖、既有設計、Penpot、核准快照與 Playwright 視覺驗收。 |
| [task-execution](.agents/skills/task-execution/SKILL.md) | 接手指定 Issue 或依序處理 Ready 任務，保留交接與驗收證據。 |
| [learn](.agents/skills/learn/SKILL.md) | 使用者要求記住、更正做法或做出決定時，專案決策寫進 `docs/`，其餘寫進平台原生記憶。 |
| [git-commit](.agents/skills/git-commit/SKILL.md) | 整理提交訊息與 commit 拆分，或撰寫 PR／MR 說明。 |
| [clean-comments](.agents/skills/clean-comments/SKILL.md) | 精簡或補充註解，確保契約、假設、邊界及高風險判斷都有準確說明。 |
| [localization-tw](.agents/skills/localization-tw/SKILL.md) | 處理翻譯或臺灣用語疑義，統一使用自然的臺灣繁體中文。 |
| [model-upgrade](.agents/skills/model-upgrade/SKILL.md) | Claude 推出新模型時，查官方變更並檢查 Claude Code 設定是否過時。只裝在 Claude Code，需[另外指定](docs/installation.md#model-upgrade)。 |

維護本 repo 時另有未納入安裝清單的 [writing-for-agents](.agents/skills/writing-for-agents/SKILL.md)，用於撰寫 agent 與 skill 指引。

## 專案架構

```mermaid
flowchart TD
    P["Claude Code · Codex · Antigravity"] --> H["平台 hooks：session-start、stop-check、prompt-context、lookup-context、review-guard、security-boundary"]
    H --> R["共用 Node.js runtime / CLI"]
    S["AGENTS.md 與 Skills：依情境提供工作指引"] --> P
    R --> W["工作樹狀態：基準、最後檢查、review、暫停紀錄"]
    R --> M["專案文件 Lookup 與跨平台原生記憶"]
```

| 目錄 | 職責 |
| --- | --- |
| `.agents/` | 共用規則與 Skills |
| `adapters/` | 各平台的 hook templates 與安裝清單 |
| `src/` | CLI、hooks、工作樹狀態與安裝器 |
| `docs/` | 使用指南與架構文件 |

詳細設計見 [架構說明](docs/architecture.md)。

## 版本演進

| 階段 | 設計核心 | 主要演進 |
| --- | --- | --- |
| **初版：Claude Dev-Flow Kit** | 用角色指引與開發流程約束 AI 工作 | 建立 Claude 開發流程工具包；README 收錄完整流程。之後明確移除 agent 自行 commit 的做法，保留由使用者掌握 Git 操作的界線。 |
| **v2：規格先行、角色分工** | 以規格和角色責任控制交付 | 重寫流程總控與驗收規約，引入 PM、Architect、QA、Reviewer 等角色；加入 SDD/TDD、hooks 護欄和分層安裝。 |
| **v3：按任務大小調整流程** | 不同規模的任務走不同流程 | 增加微型、標準與重型流程，並設定平行工作的門檻；擴展 Codex、Antigravity 支援，開始把共用規則和平台差異分開。 |
| **v4：Skills 與流程按需載入** | 減少固定流程與常駐指引 | 改為依任務情境載入對應 Skills，簡化入口規則；後續補上條件式品質流程、TDD、獨立 Reviewer、專案文件與平行任務機制。 |
| **v5：runtime 與組合式 Planner** | 把流程選擇與任務狀態從文字規則移向程式管理 | 建立 Python runtime／CLI，加入組合式 Planner、任務狀態、驗收證據和跨平台記憶；開始支援選擇性安裝 Skills，並逐步合併固定角色的職責。 |
| **v6：以 Node.js／TypeScript 統一 runtime** | 讓 runtime 成為工作流程契約的執行者 | runtime 從 Python 移植到 Node.js／TypeScript；建立 task schema、policy、狀態轉換與安裝驗證。 |
| **v7：以 runtime 證據完成驗收，降低流程成本** | 讓完成狀態可驗證，同時依任務風險安排必要流程 | 加入可執行驗收案例、證據與交付內容的關聯、下一步指引及結案 gate，並強化契約與狀態管理。後續將 Review、品質能力和文件讀取改為依情境選用，記憶依任務相關性提供；平行工作使用平台原生 subagent，主對話負責規劃、實作與驗證，只在適合時委派。 |
| **v8：以分界線精簡流程** | 程式只把關能機械判定的事，判斷交給 agent 與獨立 reviewer，決策交給使用者 | 移除 task runtime、分類與 policy gate、證據機制與共用記憶庫；結束 hook 成為唯一的程式強制點，以工作樹基準檢查檢查紀錄與 review，三個平台都註冊。Skills 從約 19 個整併為 13 個（規格、架構、測試各一），記憶改為各平台原生記憶並跨平台注入；runtime 不再有相依套件。 |

[使用指南](docs/usage.md) · [架構說明](docs/architecture.md) · [完整版本歷史](docs/history.md)
