---
doc_type: module
description: 專案文件的 Lookup、Check、Stale 與 Index 的輸出欄位、搜尋範圍與上限；改 project-doc 或文件搜尋前先讀
covers:
  - src/project-doc.ts
  - src/doc-index.ts
  - tests-node/project-doc.test.mjs
---

# Project doc runtime

## Responsibility

依文件卡片與內文找出和路徑相關的專案文件、檢查文件格式、列出可能過期的文件，並產生文件索引。文件該寫什麼、何時更新由 [project-docs](../../.agents/skills/project-docs/SKILL.md) 規定，不由這裡判斷。

## Entrypoints

- `agent-workflow project-doc --action Lookup|Check|List|Stale|Index`，選項見 [workflow runtime](workflow-runtime.md#entrypoints)。
- `review-mark --prepare` 與編輯提示共用同一個搜尋，把相關文件附進 brief 與提示。同一對話提示過的文件如何記錄見 [workflow runtime](workflow-runtime.md)。

## Flow

`Lookup > 以路徑比對有卡片文件的 covers > 以同一批路徑搜尋沒有卡片的文件 > 輸出 docs、related_unindexed、uncovered 與總覽文件 overview_candidates`

`Index > 讀取有卡片的文件 > 產生索引行 > 取代 architecture 文件的索引區塊`

## Shared state

索引寫進 `architecture` 文件的索引區塊，沒有其他寫入者。Lookup 有 session 識別碼時，把回傳的文件記進工作樹狀態，供編輯提示略過。

## Invariants and gotchas

- **Check**：驗證 frontmatter、`covers`（有卡片就要非空，`architecture`／`glossary` 除外），有 `doc_type` 時再驗證它與各類型的必要區塊，以及 `architecture`／`glossary` 只有一份；輸出 `[{ path, issues, warnings }]`，缺 `description` 只進 `warnings`、不影響結束碼，所以原本通過的文件不會因為缺 `description` 變成不通過。結束 hook 不執行 Check，格式只在手動執行時驗證。
- **Lookup 的輸出**：`Lookup` 不回傳 `status: historical` 的文件，輸出三種狀態：`docs`（`covers` 命中的文件，有沒有 `doc_type` 都算；每筆有 `path`、`description`、`covers`、`matched_by`，有 `doc_type` 才有該欄位，缺 `description` 時以文件的第一個 code fence 外的 `# ` 標題代替並標 `description_missing: true`）、`related_unindexed`、`uncovered`。
- **沒有卡片的文件**：`related_unindexed`（最多 5 筆，超過時 `related_unindexed_truncated` 為省略筆數）：掃描 `docs/` 底下所有 `.md` 與 repo 內任何位置的 `README.md`／`readme.md`（略過 `.git`、`node_modules`、`vendor`、`dist`、`build`、`.worktrees` 等目錄、`.claude/worktrees/` 下的其他工作樹、有卡片的文件、frontmatter 標記 `status: historical` 的文件（沒有卡片也算）與超過 256 KiB 的檔案），以本次路徑的完整路徑、所在目錄路徑、目錄名稱（長度小於 4 或 `src`、`lib`、`internal`、`cmd`、`test`、`docs` 等通用名稱不用，名稱以單字邊界、不分大小寫比對）找出命中的那一行；完整路徑命中排在目錄路徑之前、再排在名稱之前。
- **其他工作樹**：`.claude/worktrees/<名稱>` 內的 `.git` 是一般檔案時才算其他工作樹而略過。只看檔案類型，不跟隨連結、不讀內容，也不啟動 Git。無法確認時照常搜尋，寧可多列也不漏列。以工作樹自己為根目錄查詢時，自己的文件照常列出。
- **搜尋上限**：走訪的目錄項目超過 20,000 個就停止（先走 `docs/` 再走其餘部分），輸出加 `related_unindexed_incomplete: true`。目錄路徑輸入（結尾 `/` 或實際是目錄）當成目錄本身，連到目錄的連結視為檔案、不跟進，根目錄檔案不作為比對 key；`title` 取第一個 code fence 外的 `# ` 標題並截到 120 字元；比對每個層級（完整路徑、目錄路徑、名稱）合成一條 alternation regex，每個檔案最多 3 條 regex；輸入路徑超過 200 個時只取前 200 個，並輸出 `related_unindexed_incomplete: true`；`--prepare` 在釋放狀態鎖之後才執行這個搜尋。
- **使用端**：brief 列全部相關文件，編輯提示列該 session 尚未收到的文件，筆數不設上限（`docs` 在前、再補 `related_unindexed`，每筆一行；後者只列路徑與標記；brief 再扣掉已列在範圍的檔案）。`Lookup` 指令本身的 `related_unindexed` 仍只留前 5 筆；`related_unindexed` 不放進 `stop-check` 的擋下訊息。
- **Stale**：只比較提交時間。
- **Index**：`project-doc --action Index` 讀取 `docs/` 底下所有有卡片的文件（不含 `architecture` 文件本身與 `status: historical`），依 repo 相對路徑排序，每份一行 `- [標題](相對 architecture 文件的連結)：description（covers: 路徑, ...）`（沒有 `description` 用標題代替；連結中的空白、括號、`%`、`<`、`>` 以 `%XX` 跳脫），寫進 `architecture` 文件中 `<!-- agent-workflow:doc-index:start -->` 與 `<!-- agent-workflow:doc-index:end -->` 包住的區塊，區塊外的內容不動、重複執行不產生差異。沒有區塊時加在 `## Documents` 區塊的結尾（索引屬於這一節，且不碰既有內容），沒有該區塊則在文件末端新增 `## Documents`；沒有任何卡片也沒有區塊時不寫。標記沒有成對、重複或順序顛倒時拒絕（結束碼 1），不猜要取代哪一段。有多份 `architecture` 文件時拒絕；沒有時只輸出索引並提示建立。寫入前檢查檔案在 repo 內且路徑上沒有符號連結（`src/path-guard.ts` 的 `linkedWithin`），`--dry-run` 只輸出。輸出 `{ architecture, written, changed, index }`。索引行中 description、標題與 covers 的換行壓成空白，`<`、`>` 轉成 `&lt;`、`&gt;`（description 裡的結束標記無法提前關閉區塊），`[`、`]` 加反斜線（無法夾帶連結）。`--dry-run` 只要出現就是 dry-run，不看值，`--dry-run=false` 也不寫入。

## Unverified

none
