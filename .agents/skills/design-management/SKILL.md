---
name: design-management
description: "建立或修改 UI 設計、核准設計快照，或依設計版本驗收前端任務時使用。"
---

# UI 設計與交付

沒有畫面變動的後端工作跳過設計。接手已有設計的任務先核對[版本與任務](#版本與任務)。只做前端驗收時直接讀[驗收步驟](references/verification.md)。

## 設計與核准

畫面需求定案後，依[專案入口](../project-bootstrap/references/manifest.md)確認本次的 `design.provider`。先按路由、狀態與尺寸查既有核准設計，僅讀選定方式的指引。工具失效時依 [workflow 真實環境規則](../workflow/real-env.md) 處理，不自行改用其他平台。

- `image-generation` → 依[概念圖](references/image-generation.md)判斷是否出圖。
- `penpot` → 依[原生設計稿](references/penpot.md)更新畫板。
- `existing` → 沿用既有元件與核准快照。相似頁面或局部調整可引用同版元件範例，記錄適用路由、沿用範圍與差異。缺少快照時從一次性測試站擷取現有畫面，連同差異交使用者確認。無可沿用的設計時先釐清缺口。

用測試資料交付預覽，列出設計版本、各尺寸與狀態、互動規則和待決事項。依已確認的分享範圍附上預覽，核准前保留草稿。核對使用者明確核准的版本與內容，未變更且核准涵蓋本次範圍時沿用。內容變更時另存新版，只就差異重新確認，保留舊版供既有任務重現。

## 版本與任務

1. 依 [knowledge-management](../knowledge-management/SKILL.md) 在 UI 條目所指文件記錄核准依據、路由、來源、設計版本及各尺寸與狀態的快照。Git 知識庫按版本存檔，`snapshot` 填主要快照相對於知識庫根目錄的路徑。YouTrack 知識庫將圖片附在該版 UI 文件，記錄各圖的檔名、附件 ID 與 SHA-256，`snapshot` 填主要快照檔名，檔名在該文件內須唯一。
2. 規格與快照發布後依 [project-management](../project-management/SKILL.md) 關聯任務並讀回。頂層填 `route`，`specification.references` 引用 UI ID，`specification.revision` 鎖定知識版本。`design` 填實際來源 `provider`、設計版本 `revision` 和 `snapshot`，只有 Penpot 另填 `file_id`、`board_id`。
3. 接手時依指定知識版本核對 UI 條目已核准、欄位一致、各圖可讀且內容相符。YouTrack 附件須核對 ID，下載後比對檔案雜湊。已有完整核准快照可直接驗收，設計工具中的新草稿不取代核准版。證據缺漏或不符時暫停相依工作，不轉 Ready。新核准版本影響任務時交由 project-management 重新規劃。
