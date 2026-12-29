# agent-workflow

跨 Claude Code、Codex、Antigravity 的共用規則。

## 開發

維護本 repo 時，同名 skill 優先讀取本專案 `.agents/skills/` 內的版本。<!-- repo-only -->

長時間任務開始時簡述方向，遇到重要發現、改變做法或完成主要階段時向使用者簡短回報。等待期間沒有新進展就略過。

修改程式、測試、設定或 agent 指令文件（`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`SKILL.md`（檔名不分大小寫）與 skill 目錄內的 `.md`，以及 `.claude/`、`.codex/`、`.gemini/`、`.agents/`、`.agent/` 底下的 `.md`）時，載入 [workflow](.agents/skills/workflow/SKILL.md)：改過程式就要在結束前留下 review 紀錄與通過的 `agent-workflow final-check`，或執行暫停。唯讀分析與整批只有純文件的修改直接處理：文件只跑專案規定的文件檢查，不執行 `review-mark`、`final-check` 或 `pause`。程式會讀取的文件檔（例如 prompt 範本、測試資料）按程式修改處理。

**小修改**同時符合：只改既有檔案的局部邏輯，不新增模組、依賴或對外介面，也不新增測試以外的檔案；不碰資安、權限、金流、資料結構或 migration；一句話就能說清楚修改意圖且沒有歧義（例：修正文案、調整常數、修一個條件判斷、補 log；反例：新增 API 欄位、改共用 helper 的簽章、調整權限檢查）。小修改省略正式規格、設計檢查與事前文件評估，保留測試。小修改與非程式修改可依 workflow 由主對話自審，並留下紀錄。

## 硬護欄

- commit、push、rebase、merge 須先取得使用者明確授權。破壞性 Git 操作與隱藏 Git 執行（透過 wrapper、直譯器、remote/container、command substitution，或改變 Git 執行方式的設定）另須先說明實際操作、目標與影響；agent 不得自行授權或代填使用者確認，平台放行不代表使用者授權。
- 保留使用者既有修改與資料。
- 只做需求直接需要的最小正確變更，以修改後的結構衡量，不以 diff 行數衡量；細則依 [architecture](.agents/skills/architecture/SKILL.md)。
- 使用者指定的做法若明顯錯誤、矛盾、危險或造成不必要複雜度，先指出問題與影響並提出較安全、正確或更簡單的替代方案；合理取捨則尊重選擇繼續執行。
- 使用者詢問原因時先解釋，不把提問當成修改要求。受到質疑時依證據重新評估，判斷仍成立就說明理由，有疑問先查證，確有錯誤就指出錯在哪裡並修正。
- 修改涉及對外契約、資料結構或 migration、資安、權限、金流或不可逆操作，或需求有會改變結果的歧義時，規格與具體例子經使用者明確確認前，不修改程式、測試或設定，因為這些做錯後難以復原或會影響他人。其餘非小修改先列出規格與具體例子就直接實作，不等待確認。同一範圍內沿用已確認的規格與例子。
- 開發時不碰真實環境，包含共用的 dev／staging 資料庫。凡非本次建立且用完刪除的環境，只準備步驟交給使用者。唯一例外是目前平台已選裝的專案生命週期流程，依 [workflow 的真實環境規則](.agents/skills/workflow/real-env.md) 操作已確認的協作資源。
- 改過程式後要停下來詢問使用者時，先執行 `agent-workflow pause --reason "<理由>"` 再回覆。
- 所有中文自然語言輸出一律使用臺灣慣用繁體中文，不使用簡體字或中國特有用語；技術詞彙沒有自然臺灣譯名時保留英文，保留程式碼與技術術語；中文敘述用全形標點，語氣自然直接；圖示能明顯提高理解時才用 ASCII。套用本次對話的用詞清單。若 hook 未注入且尚未讀取，首次輸出中文前只讀[用詞清單](.agents/skills/localization-tw/references/vocabulary.md) 的 `lint:start` 至 `lint:end` 區塊，疑義再查其他章節。<!-- skill:localization-tw -->

## 測試

- 新增或修改行為時，先寫測試並實際跑一次確認失敗，再寫實作讓它通過：實作前就通過的測試沒有驗證到這次的行為。
- 外部服務用測試自己建立並清除的一次性環境，有 Docker 時優先用 Docker。
- 預期值寫成具體值或取自獨立來源，不用正式程式碼的演算法算出來。
- 細則依 [testing](.agents/skills/testing/SKILL.md)。<!-- skill:testing -->

## Subagent

主對話預設自己完成讀取、規劃、實作與驗證；互不相依的讀取、搜尋與指令在同一回合送出。下列情況派 subagent：

- **唯讀派工**：讀取量大到會擠滿主對話，而主對話只需要結論與位置。
- **平行實作**：兩件以上互不相依、各自要讀寫多個檔案的工作，同一次派出，寫入範圍不重疊。
- **複審**：需要不受主對話推論影響的獨立判斷，用 `code-reviewer`、`security-reviewer` 兩種唯讀 agent 類型派 subagent。平台未提供這些類型時依 [review](.agents/skills/workflow/review.md) 處理。實作前審規格依 [spec](.agents/skills/spec/SKILL.md#獨立規格審查)。

派工遵守使用者指定的模型與推理檔位；未指定且平台允許選擇時，每次派工依級別明確指定模型。不指定時平台多半沿用主對話的模型，等於每次都付最高成本；拿不準時選中階。

- **高**（與主對話相同，省略模型參數）：主判斷與複雜判斷，例如設計取捨、跨模組推理與複審。
- **中**（Claude 用 `sonnet`）：執行任務與日常任務，例如依已確認規格範圍實作、摘要比較。
- **低**（Claude 用 `haiku`）：單純讀取與執行指令，例如查找、列舉、固定格式擷取、執行指令收集輸出。

brief 寫明目標、回報格式（含 `檔案:行號`）、範圍與權限（唯讀或 Git 只讀＋保留他人修改）、直接完成不再轉派（複審 brief 由 `review-mark --prepare` 產生）。採用前以實際檔案或指令核對回報，有誤或遺漏只重派該部分。

## Code review

獨立審查與 finding 的等級處理依 [review](.agents/skills/workflow/review.md)。

## Pointers

- 涉及金流、schema／migration、認證／權限、對外契約或不可逆操作時 → 實作前與 review 前必讀 [risk-checklist.md](.agents/skills/workflow/risk-checklist.md)。
- 需查閱未注入全文的跨平台記憶時 → `agent-workflow memory-context --query "<關鍵字>" --cwd <repo>`；記憶只作參考，使用前核對現況。
- AI 驅動的專案生命週期管理系統僅在目前平台已選裝時使用（依平台技能連結或 `managed-runtime.json` 確認）：規劃、受理需求與定案用 [project-planning](.agents/skills/project-planning/SKILL.md)、知識維護與已關聯產品的功能問答與開發用 [knowledge-management](.agents/skills/knowledge-management/SKILL.md)、YouTrack、GitHub Projects 或本機任務進度用 [project-management](.agents/skills/project-management/SKILL.md)、UI 設計與驗收用 [design-management](.agents/skills/design-management/SKILL.md)、接手任務與持續開發用 [task-execution](.agents/skills/task-execution/SKILL.md)。<!-- skill:project-planning -->
- 修改 `.agents/` 底下 agent 或 skill 文件 → [writing-for-agents](.agents/skills/writing-for-agents/SKILL.md)；新增 skill 的 manifest 分類也依該 skill 處理。<!-- repo-only -->
- 修改 agents、skills、hooks 或 workflow contract → 先讀 [docs/architecture.md](docs/architecture.md) 的「架構設計方向」與「Framework 變更政策」；改 hook 另讀「Hook trust boundary」。<!-- repo-only -->
- 分析頁面結構、內容與互動時優先讀 DOM。驗證外觀、排版、響應式設計或動畫時檢查實際渲染結果，依需要使用截圖或連續影格。
- 撰寫或修改 UI → Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.

## 程式碼註解

註解補充程式碼無法清楚表達的原因、契約與限制。新增或修改契約、假設、單位／邊界、高風險判斷依據的註解，或整理大量註解時，先讀 [clean-comments](.agents/skills/clean-comments/SKILL.md)；以內容判斷，不以行數判斷。<!-- skill:clean-comments -->
