# 文件佈局與各 doc_type 的區塊規格

## doc_type 路由

```text
docs/
├─ architecture.md          系統總覽：分層、依賴方向、新檔案放置規則與文件索引（一份）
├─ flows/<slug>.md          功能流程與業務規則（以功能為單位、可跨模組）
├─ modules/<slug>.md        模組文件
├─ conventions/<topic>.md   跨模組共用的框架慣例（doc_type: module）
├─ api/<slug>.md            API 規格（新增或修改對外端點時建立）
├─ decisions/<slug>.md      決策記錄
└─ glossary.md              詞彙表（一份）
```

**一份文件只裝一個 doc_type、一個主題。** 內容變長時依 `covers` 或功能邊界拆成多份各自內聚的文件，讓 Lookup 只回傳相關的那幾份。不設行數上限：腐化的來源是「記了會過期的細節」，不是長度。

repo 已有 docs 慣例時沿用既有位置與命名，只補卡片。

## 卡片

卡片是文件 frontmatter 的欄位，有 `covers` 或 `doc_type` 其中之一就是有卡片的文件；只有 `description` 不算（文件網站也用這個欄位），該文件視為未關聯，Lookup 會列在 `related_unindexed`，補上 `covers` 才建立關聯：

```yaml
---
description: 結帳流程的觸發、扣款順序與失敗補償；改到 checkout 時先讀
covers:
  - game/gameList/Seth_10017/
  - game/commonLogic/checkSeries/
doc_type: architecture | flow | module | api | decision | glossary
---
```

| 欄位 | 必填 | 內容 |
|---|---|---|
| `description` | 建議（缺少時 `stop-check` 提醒、`Check` 列為 warning，不擋） | 一句話說明文件講什麼、何時要讀；Lookup 與索引都用它，缺少時以文件的第一個 `# ` 標題代替 |
| `covers` | 有卡片就必填（`architecture`、`glossary` 除外） | 對應的程式路徑 |
| `doc_type` | 選填 | 有寫才套用本文件下方各類型的區塊格式；沒寫的文件不檢查區塊，內文維持原樣 |

專案原有的文件建立關聯時只加 `description` 與 `covers`；workflow 新建的文件有完整卡片，並加上 `doc_type`。

`covers` 兩種 YAML 清單寫法都可以，行內的 `covers: ["a", "b"]` 等價於上面每行一項的寫法。`description` 寫成單行；`>`、`|` 的多行寫法會以空白串成一行。

`covers` 路徑為 repo-relative、`/` 分隔、不含 `..`／`[`／`]`／反斜線：以 `/` 結尾為目錄前綴，否則為精確檔案。建置、CI 與部署這類工具類文件可以直接列 `Makefile`、`.github/workflows/` 等根目錄檔案與設定目錄。`architecture.md`／`glossary.md` 是全 repo 唯一的總覽，`covers` 不參與比對（Lookup 一律列進 `overview_candidates`），可留空；其餘文件的 `covers` 必填。

## Check、Stale 與 Index

```text
agent-workflow project-doc --action Check --doc docs/flows/checkout.md   # 卡片／doc_type 的格式與必要區塊／總覽唯一；缺 description 只列 warning
agent-workflow project-doc --action Stale                                 # covers 路徑比文件本身更新的文件
agent-workflow project-doc --action Index [--dry-run]                     # 把有卡片的文件索引寫進 architecture 文件的索引區塊
```

`stop-check` 會對本次改過、有卡片的文件自動執行 Check，手動執行只用於提前確認。v7 的 `structure`、`dataflow` 不在 6 種 `doc_type` 之內，改到這類舊文件時 Check 會拒絕：併入 `architecture.md` 後刪除，或改成 6 種之一（跨模組資料流通常改成 `flow`）。下文各類型表格列出的區塊都是 Check 對該 `doc_type` 要求的必要區塊，標「選用」的除外；`architecture` 的區塊是建立時的結構，Check 不要求。

`Index` 讀取 `docs/` 底下所有有卡片的文件（不含 `architecture` 文件本身與 `status: historical` 的文件），依路徑排序，每份一行寫成 `- [標題](相對 architecture 文件的連結)：description（covers: 路徑, ...）`，放進 architecture 文件中 `<!-- agent-workflow:doc-index:start -->` 與 `<!-- agent-workflow:doc-index:end -->` 包住的區塊。區塊外的內容不動，重複執行不產生差異；沒有區塊時加在 `## Documents` 區塊的結尾，沒有該區塊就在文件末端新增。description、標題與 covers 的換行壓成空白，`<`、`>` 轉成 `&lt;`、`&gt;`，`[`、`]` 加反斜線，文件內容不會夾帶標記或連結。沒有 `doc_type: architecture` 的文件時只輸出索引內容並提示建立；`--dry-run` 只輸出不寫入，不看值（`--dry-run=false` 也不寫入）。

`Stale` 只在需要時查，回報一種情況：涵蓋路徑最後一次提交的時間晚於文件本身最後一次提交的時間。判斷完全來自版本歷史比較；未提交的改動不會出現在結果中，未進版控的文件則因為文件側取不到提交時間而永遠被列為 stale。結果只當線索，一律以現況程式為準。

## Architecture

`docs/architecture.md` 保持精簡，只放高層結構：系統由哪些部分組成、怎麼分層、依賴往哪個方向、新檔案該放哪，以及其他文件的索引。單一功能的執行順序與跨模組的資料流細節寫在 flow 文件，模組內部寫在 module 文件。

| 區塊 | 記什麼 | 不記 |
|---|---|---|
| `## Layers` | 組成部分、分層與邊界、依賴方向、對外依賴；條目寫法見下方 | 單一功能的執行順序 |
| `## Layout` | 目錄樹，每個目錄一行職責 | 逐檔清單（`ls` 一次就有） |
| `## Placement rules` | 新檔案依類型該放哪個目錄、哪些目錄只放特定東西、命名慣例 | 語言通用慣例 |
| `## Documents` | 其餘文件的索引，由 `Index` 寫入區塊（見上方）；不手動維護 | 文件內容摘要 |
| `## Unverified` | 用途追不出來的部分與原因；無則 `none` | — |

目錄增刪、分層調整或放置規則改變時更新。

### 分層段落條目

`## Layers` 記層級規則：每條以層或目錄為主詞，一行寫可以或不可以做什麼；同一層同一件事只有一條。不記事件經過與違規位置；違規位置寫在該模組的[規範條目](#規範條目)，遷移完就刪。單一模組內的寫法放該模組的規範條目，不放這裡。

## Flow 文件

以**功能**為單位、可跨模組，回答「這個功能端到端怎麼走、遵守哪些業務規則」。一個功能一份文件，跨模組的功能流程寫成獨立 flow 文件，不塞進其中任一模組。`covers` 填這條流程實際經過的路徑（可涵蓋多個模組）。

| 區塊 | 記什麼 | 不記 |
|---|---|---|
| `## Trigger` | 誰或什麼事件啟動這條流程（使用者操作、HTTP route、cron、MQ） | 認證細節（在 api 文件） |
| `## Steps` | `A > B > C` 符號骨架，標出跨模組的交界 | 行號、函式簽名、參數型別 |
| `## Business rules`（選用） | 業務規則，每條一行寫成「條件 → 結果」，來源是規格中確認過的具體例子；功能有業務判斷時就寫 | 驗收編號、測試名稱、開發過程 |
| `## Failure modes` | 失敗、逾時、重送、補償與冪等行為 | 「這裡要小心」這類無資訊量句子 |
| `## Unverified` | 追不完的節點與原因；無則 `none` | — |

## Module 文件

以**模組**為單位，回答「這個模組做什麼」。

| 區塊 | 記什麼 | 不記 |
|---|---|---|
| `## Responsibility` | 負責什麼、不負責什麼（1–3 行） | 實作細節 |
| `## Entrypoints` | HTTP route／cron／MQ topic／被誰呼叫 | 呼叫端完整清單（反向搜尋一次就有） |
| `## Flow` | 模組內部的 `A > B > C` 符號骨架、重要錯誤／重送／並發分支 | 跨模組全程（那是 flow 文件）、行號、函式簽名 |
| `## Shared state` | 同 table／redis key／全域變數的其他寫入者 | schema 欄位逐條 |
| `## Invariants and gotchas` | 為什麼長這樣、不能動的假設、踩過的坑、規範條目 | 「這裡很重要」這類無資訊量句子 |
| `## Unverified` | 追不完的節點與原因；無則 `none` | — |

### 規範條目

「該怎麼寫」的規定，放在 `## Invariants and gotchas`。每條寫三件事：目標寫法與範本檔案路徑、舊寫法與所在路徑、舊寫法不沿用。舊寫法全部遷移完成後刪除該條。跨層的規則放[分層段落條目](#分層段落條目)。

### 跨模組框架慣例

錯誤封裝、transaction、ORM／查詢產生器用法這類跨模組共用的寫法，寫在 `docs/conventions/<主題>.md`，或歸入共用基礎設施模組的 module 文件。conventions 文件用 `doc_type: module`，`covers` 設為慣例適用的目錄，讓 Lookup 在改到這些目錄時回傳它；`## Responsibility` 寫這份慣例管什麼，規定寫成 `## Invariants and gotchas` 的規範條目，`## Entrypoints`、`## Flow`、`## Shared state` 不適用時寫 `none`。由 `Index` 寫進 `architecture.md` 的索引區塊。

## API 文件

`covers` 指向實作該端點的路由／handler 檔案，一個端點（或一組緊密相關的端點）一份文件；沒有對外 API 的專案不建立這個資料夾。跟 module 文件不同，這裡**刻意記錄完整 request／response schema**：API 是外部契約，變動必須讓呼叫端立刻看到差異。

| 區塊 | 記什麼 |
|---|---|
| `## Endpoint` | Method + path（例：`POST /api/exchange/prepare`），或等效的 RPC／訊息名稱 |
| `## Auth` | 認證／授權要求；無則寫 `none` |
| `## Request` | 完整參數（path／query／body）、型別、必填／選填 |
| `## Response` | 成功回應的完整 schema；沒有共用結構時逐一列出 |
| `## Errors` | 錯誤狀態碼與意義、觸發條件 |
| `## Invariants and gotchas` | 冪等性、速率限制、副作用等不寫在 schema 裡但呼叫端要知道的事 |
| `## Unverified` | 追不完的節點與原因；無則 `none` |

## Decision 文件

三個條件**同時成立**才建立：(1) 難以逆轉；(2) 沒有脈絡會讓未來讀者困惑「為什麼這樣做」；(3) 是真實 trade-off 的結果（有其他可行選項而選了這個）。三者缺一不建。

| 區塊 | 記什麼 |
|---|---|
| `## Context` | 當時的限制、需求或問題是什麼 |
| `## Decision` | 選了什麼 |
| `## Alternatives` | 考慮過的其他選項，及沒選它們的理由 |
| `## Consequences` | 這個決定帶來的取捨、之後要注意什麼 |

`covers` 指向被這個決策影響的程式路徑；程式一改就會被 Stale 標出，決策的有效性和程式碼綁在一起判斷。

## Glossary

第一次出現「同一概念在程式與對話裡用了不同詞」或「同一個詞指涉兩件事」時建立 `docs/glossary.md`，一次記一則，不批次補齊。只有一個 `## Terms` 區塊，逐則列出術語與定義。Review 判斷命名是否一致時以它為基準。

## 內容來源

寫文件時從這次已有的分析搬，不重新探索：

| 來源 | → 區塊 |
|---|---|
| 規格中確認過的具體例子 | flow 的 `## Business rules` |
| 規格的取捨與非目標 | decision 的 `## Decision`／`## Alternatives`／`## Consequences` |
| brief 的檢查項目與上一輪 findings（入口、呼叫端、共用狀態） | `## Entrypoints`／`## Trigger`／`## Flow`／`## Steps`／`## Shared state`，刪掉行號只留符號骨架 |
| 本次踩到的假設與限制 | `## Invariants and gotchas`／`## Failure modes`，一句話 |
| 追不完的節點 | `## Unverified` |
