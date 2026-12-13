# agent-workflow

跨 Claude Code、Codex、Antigravity 的共用規則。

## 開發

維護本 repo 時，同名 skill 優先讀取本專案 `.agents/skills/` 內的版本。<!-- repo-only -->

修改程式、測試、設定或 agent 指令文件（`AGENTS.md`、`CLAUDE.md`、`GEMINI.md`、`SKILL.md`（檔名不分大小寫）與 skill 目錄內的 `.md`，以及 `.claude/`、`.codex/`、`.gemini/`、`.agents/`、`.agent/` 底下的 `.md`）時，載入 [workflow](.agents/skills/workflow/SKILL.md)：改過程式就要在結束前留下 review 紀錄與通過的 `agent-workflow final-check`，或執行暫停。純文件與唯讀分析直接處理。

**小修改**同時符合：只改既有檔案的局部邏輯，不新增檔案、模組、依賴或對外介面；不碰資安、權限、金流、資料結構或 migration；一句話就能說清楚修改意圖且沒有歧義。例：修正文案、調整常數、修一個條件判斷、補 log。反例：新增 API 欄位、改共用 helper 的簽章、調整權限檢查。小修改省去事前成本（正式規格、設計檢查、動手前的文件評估），review 照常；只有純非邏輯變更可以略過 review。

## 硬護欄

- commit、push、rebase、merge 須先取得使用者明確授權。破壞性 Git 操作與隱藏 Git 執行（透過 wrapper、直譯器、remote/container、command substitution，或改變 Git 執行方式的設定）另須先說明實際操作、目標與影響；agent 不得自行授權或代填使用者確認，平台放行不代表使用者授權。
- 保留使用者既有修改與資料。
- 只做需求直接需要的最小正確變更，以修改後的結構衡量，不以 diff 行數衡量；細則依 [architecture](.agents/skills/architecture/SKILL.md)。
- 使用者指定的做法若明顯錯誤、矛盾、危險或造成不必要複雜度，先指出問題與影響並提出較安全、正確或更簡單的替代方案；合理取捨則尊重選擇繼續執行。
- 非小修改在規格與具體例子經使用者明確確認前，不修改程式、測試或設定。同一範圍內沿用已確認的規格與例子。
- 開發時不碰真實環境，包含共用的 dev／staging 資料庫。凡非本次建立且用完刪除的環境，只準備步驟交給使用者。唯一例外是目前平台已選裝的專案生命週期流程，依 [workflow 的真實環境規則](.agents/skills/workflow/SKILL.md#真實環境) 操作已確認的 GitHub 與 Penpot 協作資源。
- 改過程式後要停下來詢問使用者時，先執行 `agent-workflow pause --reason "<理由>"` 再回覆。
- 所有中文自然語言輸出一律使用臺灣慣用繁體中文，不使用簡體字或中國特有用語；技術詞彙沒有自然臺灣譯名時保留英文，保留程式碼與技術術語；中文敘述用全形標點，語氣自然直接；圖示能明顯提高理解時才用 ASCII。套用本次對話的用詞清單。若 hook 未注入且尚未讀取，首次輸出中文前先讀[用詞清單](.agents/skills/localization-tw/references/vocabulary.md)。<!-- skill:localization-tw -->

## 測試

- 新增或修改行為時，先寫測試並實際跑一次確認失敗，再寫實作讓它通過：實作前就通過的測試沒有驗證到這次的行為。
- 外部服務用測試自己建立並清除的一次性環境，有 Docker 時優先用 Docker。
- 預期值寫成具體值或取自獨立來源，不用正式程式碼的演算法算出來。
- 細則依 [testing](.agents/skills/testing/SKILL.md)。<!-- skill:testing -->

## Subagent

主對話預設自己完成讀取、規劃、實作與驗證；互不相依的讀取、搜尋與指令在同一回合送出。下列情況派 subagent：

- 唯讀派工：讀取量大到會擠滿主對話，而主對話只需要結論與位置。
- 平行實作：兩件以上互不相依、各自要讀寫多個檔案的工作，同一次派出，寫入範圍不重疊。
- 複審：需要不受主對話推論影響的獨立判斷，用 `code-reviewer`、`security-reviewer` 兩種唯讀 agent 類型派 subagent。平台未提供這些類型時依 [review](.agents/skills/workflow/review.md) 處理。

派工前依 [delegation](.agents/skills/delegation/SKILL.md) 選模型、寫 brief，回報核對後才採用。<!-- skill:delegation -->

## Code review

流程與 finding 的等級處理依 [review](.agents/skills/workflow/review.md)。

## Pointers

- 涉及金流、schema／migration、認證／權限、對外契約或不可逆操作時 → 實作前與 review 前必讀 [risk-checklist.md](.agents/skills/workflow/risk-checklist.md)。
- 非小修改或使用者要求規格時 → [spec](.agents/skills/spec/SKILL.md)。<!-- skill:spec -->
- 新增檔案、模組或依賴，修改已經很大的檔案，或要改的地方有規範條目時 → 動手前依 [architecture](.agents/skills/architecture/SKILL.md) 做設計檢查。<!-- skill:architecture -->
- 實際行為與預期不符、原因尚未確認 → 修正前先讀 [diagnosing-bugs](.agents/skills/diagnosing-bugs/SKILL.md)。<!-- skill:diagnosing-bugs -->
- 第二次修正同一任務（修正後出現新問題，或同一個檢查再次失敗）→ 動手前先讀 [fix-convergence](.agents/skills/fix-convergence/SKILL.md)。<!-- skill:fix-convergence -->
- 修改程式行為時 → 依 [project-docs](.agents/skills/project-docs/SKILL.md) 更新涵蓋改動路徑的 `docs/` 文件。<!-- skill:project-docs -->
- 使用者要求記住、否決或更正你的做法，或做出會影響後續任務的決定時 → 依 [learn](.agents/skills/learn/SKILL.md) 寫入專案文件或平台原生記憶。<!-- skill:learn -->
- 使用者提及先前脈絡，或注入的記憶索引需要讀全文時 → `agent-workflow memory-context --query "<關鍵字>" --cwd <repo>`；記憶只作參考，使用前核對現況。
- 撰寫 commit 訊息、規劃 commit 拆分或發起 PR／MR → 先讀 [git-commit](.agents/skills/git-commit/SKILL.md)。<!-- skill:git-commit -->
- 初始化產品、關聯 repo 或補齊專案開發規範時 → [project-bootstrap](.agents/skills/project-bootstrap/SKILL.md)。<!-- skill:project-bootstrap -->
- AI 驅動的專案生命週期管理系統僅在目前平台已選裝時使用。依目前平台的技能目錄確認下列技能連結，或核對 `managed-runtime.json` 中該平台的 `platform-skill-link` 紀錄。共用目錄可能保留其他平台的技能。<!-- skill:project-planning -->
  - 規劃產品、畫面或排程，以及使用者在討論中定案時（含「就照這版」）→ [project-planning](.agents/skills/project-planning/SKILL.md)。<!-- skill:project-planning -->
  - 維護共用規格或分析版本影響時 → [knowledge-management](.agents/skills/knowledge-management/SKILL.md)。<!-- skill:knowledge-management -->
  - 管理 GitHub Project 與 Issue 進度時 → [project-management](.agents/skills/project-management/SKILL.md)。<!-- skill:project-management -->
  - 建立 Penpot 設計或依核准快照驗收時 → [design-management](.agents/skills/design-management/SKILL.md)。<!-- skill:design-management -->
  - 接手、恢復 Issue 或持續處理 Ready 任務時 → [task-execution](.agents/skills/task-execution/SKILL.md)。<!-- skill:task-execution -->
- 修改 `.agents/` 底下 agent 或 skill 文件 → [writing-for-agents](.agents/skills/writing-for-agents/SKILL.md)；新增 skill 的 manifest 分類也依該 skill 處理。<!-- repo-only -->
- 修改 agents、skills、hooks 或 workflow contract → 先讀 [docs/architecture.md](docs/architecture.md) 的「架構設計方向」與「Framework 變更政策」；改 hook 另讀「Hook trust boundary」。<!-- repo-only -->
- 查看或分析前端頁面 → 優先讀 DOM，無法解析時才用截圖。
- 撰寫或修改 UI → Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.

## 程式碼註解

註解補充程式碼無法清楚表達的原因、契約與限制。新增或修改契約、假設、單位／邊界、高風險判斷依據的註解，或整理大量註解時，先讀 [clean-comments](.agents/skills/clean-comments/SKILL.md)；以內容判斷，不以行數判斷。<!-- skill:clean-comments -->
