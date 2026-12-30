---
name: project-bootstrap
description: "初始化產品與 project.yaml、建立或補齊專案開發規範與測試入口時使用。"
---

# Project Bootstrap

只補開發規範或測試時，直接走下方流程，不建立產品資源。單純修正失準文件依 [project-docs](../project-docs/SKILL.md) 處理，不走下方流程。

建立產品、串聯多個 repo 或補齊平台關聯時，先確認目前平台是否已選裝「AI 驅動的專案生命週期管理系統」。

僅補既有產品的關聯且已選裝時，直接依[專案入口](references/manifest.md)核對已定案的目標、權限、差異與寫後讀回。只驗證受影響的入口和關聯。涉及開發規範或測試入口變更時再做下方盤點。

- 已選裝且需求未定時，先交給 [project-planning](../project-planning/SKILL.md)。產品範圍定案並完成下方探索與決策後，依[專案入口](references/manifest.md)按產品選擇平台，建立或沿用協作資源，讀回後建立或更新 `project.yaml`。
- 未選裝時，說明缺少的選裝項目，先完成可獨立處理的開發規範與測試工作。

## 1. 探索與審查（先唯讀）

- 先讀目標 repo 的入口規則、README、目錄、建置設定、現有 docs、Formatter／Linter／CI 與測試設定；以有代表性的入口、模組及測試判斷既有慣例。已讀過且未改變的資料不重讀。
- 有現有架構時，依 [架構評估](../architecture/diagnosis.md) 區分靜態事實、假設與實際驗證；不要因為偏好某種架構就要求改寫。
- 空白專案只根據已確認的語言、框架、需求與部署條件提出可支援的規範；無證據的細節列為未確認，不虛構既有實作。
- 檢查是否已有相同用途的規則；保留合理的原有慣例，避免新增第二份 authority。
- 盤點測試基礎建設：測試、lint、格式與型別檢查各用什麼指令執行，能不能用一條指令全部跑完；程式依賴哪些外部服務（資料庫、cache、queue 等），目前怎麼測；環境有沒有 Docker。
- 初始化時一併盤點專案既有的密鑰掃描、相依套件弱點掃描與靜態程式碼安全分析（SAST）。核對完整檢查實際執行哪些掃描，只列出可在本機另跑且尚未包含的指令與用途，讓使用者決定哪些要加入每次交付前的完整檢查。未選定前維持原流程，不阻擋初始化。僅限 CI 的掃描留在 CI，沒有工具時不安裝。

## 2. 決策閘門

將發現分類為：
- **blocking**：互相衝突的核心契約、無法判定的正式架構，或缺少會直接決定規範內容的必要選擇。提出檔案／symbol 證據、影響、最小建議與替代方案，等待使用者決定受影響部分。
- **improvement**：有證據的非阻擋性改善；依 [doc-types](../project-docs/references/doc-types.md#規範條目) 寫成對應模組文件的規範條目，直接沿用現有合理慣例建立文件。
- **informational**：可選偏好；不阻擋初始化。

不把尚未全面檢查、單純缺少文件、或與個人偏好不同視為 blocking。沒有 blocking 時直接進入文件建立，不要求額外核准。

## 3. 建立或補齊契約

以下針對個別實作 repo。已有共用產品規格或 OpenAPI 時，保留來源與版本引用，共用契約只引用，各端依 [project-docs](../project-docs/SKILL.md) 完整記錄本端適用的商業規則與實作細節。

- 使用 [project-docs](../project-docs/SKILL.md) 的單一文件來源及 [doc-types](../project-docs/references/doc-types.md) 的 docs 佈局、frontmatter、covers 與索引；優先建立或補齊 `docs/architecture.md`。
- 依已確認事實按需補充 module、flow、api、decision 文件；不要批次建立空白範本。Decision 文件僅在符合 doc-types 的三項條件時建立。
- **編碼一致性必須落成可讀的規範**：從實際程式萃取專案特有的命名、錯誤處理、logging、分層依賴、測試命名與 mock 慣例。分層依賴放 `docs/architecture.md` 的 `## Layers`，檔案放置與命名放 `## Placement rules`；跨模組共用的框架寫法放 `docs/conventions/<主題>.md`；驗證指令放入精簡的 `AGENTS.md`。不重述 gofmt／ESLint 等工具已強制的通用規則。
- **文件數量預算**：初次初始化以 `AGENTS.md`、`docs/architecture.md` 為預設上限；有明確且無法在這兩份中清楚表達的獨立主題，才依 doc-types 的判準增加文件。不要因每個 module／handler／API 都存在就批次建立文件；公開 API 仍依 project-docs 的新增或修改端點規則處理。
- 規範只寫進 doc-types 定義的六種文件類型；`coding-standards.md`、`testing-standards.md`、`patterns/` 這類 Lookup 與 Check 認不得的檔案不新增。範例實作優先引用既有程式路徑，不複製大段程式碼。
- 每一條規範需能回答「何時適用、要求什麼、如何檢查」；不確定或只出現一次的偶然寫法不得升級為強制規則。
- 專案根目錄已有 `AGENTS.md` 時只增補必要的精簡 pointer；沒有時建立精簡入口，指向適用的專案文件及可執行檢查，不複製全域 agent-workflow 規則。
- 命名、錯誤處理、分層與測試慣例應引用實際程式或明確核准的決策；無足夠證據的項目標記 `Unverified`。
- 現有文件仍正確時不改寫；已存在但互相衝突的文件先依決策閘門處理。
- 不修改業務程式碼；不為建立文件而新增抽象層、範例 CRUD 或無依據的 Pattern。

## 4. 測試基礎建設

目標是一條指令就能跑完專案的測試與既有的 lint、格式、型別檢查，讓之後每次修改都有可記錄的檢查指令。

- 已有這樣的指令時只把它寫進 `AGENTS.md`，不重建。
- 沒有時，用專案既有的工具（例如 package script、Makefile target）把既有檢查串成一條指令。
- 程式依賴外部服務且環境有 Docker 時，一次建好一次性整合測試環境：由測試指令本身建立與清除，做法依 [testing 測試環境規則](../testing/references/edge-cases.md#測試環境)。沒有 Docker 時以原生工具鏈與本機替代品執行，無法代表真實服務行為的部分在 `AGENTS.md` 標成驗證缺口。
- 補 Formatter、Linter 或 CI 只在使用者要求且專案確有對應工具時進行。
- 這些都是程式修改，依 [workflow](../workflow/SKILL.md) 處理，是否先請使用者確認依 `AGENTS.md`。加入專案原本沒有的測試框架或相依套件前，先取得使用者同意。

## 5. 驗證與交付

- 驗證文件連結、卡片（description／covers）與 doc_type、重複權威來源與文件所述架構是否與已查證程式相符。需要確認文件格式時執行 `agent-workflow project-doc --action Check --doc <path>`。
- 規範文件需能由 `project-doc Lookup` 依路徑找到；不另外建立 context discovery、記憶或 review 機制。
- 實際執行一次測試基礎建設的指令，確認能從乾淨狀態跑完並清除一次性環境。
- 重跑時先比對現有文件，只新增缺口或修正失準內容；保留使用者修改。已確認的長期決策依 [learn](../learn/SKILL.md) 的分流保存。
- 回報掃描範圍、blocking／improvement、建立或更新的檔案、測試指令與實際執行結果、未驗證部分；沒有變更時明確回報 no-op。
