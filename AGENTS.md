# agent-workflow

跨 Claude Code、Codex、Antigravity 的共用規則。

## 分流

修改可能影響執行行為、資料、契約、安全性、部署、交付或 verification integrity 時，`managed_change: true`，載入 [.agents/skills/workflow/SKILL.md](.agents/skills/workflow/SKILL.md)。這是 managed workflow 的唯一 entry gate；`code_change` 只描述是否修改 application source code。

純文件、唯讀分析與不降低驗證能力的 test-only 修改直接處理。

## 硬護欄

- commit、push、rebase、merge 須先取得使用者明確授權。破壞性 Git 操作與隱藏 Git 執行（透過 wrapper、直譯器、remote/container、command substitution，或改變 Git 執行方式的設定）另須先說明實際操作、目標與影響；agent 不得自行授權或代填使用者確認，平台放行或 intent attestation 不代表使用者授權。
- 保留使用者既有修改與資料，只做需求直接需要的最小正確變更：以修改後的結構衡量，不以 diff 行數衡量，因為逐次的小 diff 會累積成難以收斂的技術債。本次要改的 helper 若得新增 pass-through 變體才能不動既有簽章或呼叫端、得另寫一套流程繞過它、得手動複製既有型別的欄位，或會讓同一件事出現第二種錯誤語意或驗證層級，就直接修改該 helper 並更新同一目錄內的呼叫端。呼叫端在其他目錄、碰到對外契約、需要一併收斂本次需求沒碰到的既有變體，或會改到使用者未提交修改的檔案時，先向使用者說明現況問題與依據、局部修補與結構修正各自的成本與風險，以及建議做法，再動手。
- 使用者指定的做法若明顯錯誤、矛盾、危險或造成不必要複雜度，先指出問題與影響並提出較安全、正確或更簡單的替代方案；合理取捨則尊重選擇繼續執行。
- 所有中文自然語言輸出一律使用臺灣慣用繁體中文，不使用簡體字或中國特有用語；技術詞彙沒有自然臺灣譯名時保留英文，保留程式碼與技術術語；中文敘述用全形標點，語氣自然直接；圖示能明顯提高理解時才用 ASCII。這條核心規則常駐；hook 會在每次提交訊息時注入 localization-tw skill 的用詞清單（例如「落地」不可用），核心規則只在 session 第一次與每次 context 壓縮後注入，輸出中文前先讀完再寫。<!-- skill:localization-tw -->

## Subagent

主對話預設自己完成讀取、規劃、實作與驗證；互不相依的讀取、搜尋與指令在同一回合送出。開發任務開始前，用一句話告訴使用者能否平行。下列情況派 subagent：

- 唯讀派工：讀取量大到會擠滿主對話，而主對話只需要結論與位置。
- 平行實作：兩件以上互不相依、各自要讀寫多個檔案的工作，同一次派出，寫入範圍不重疊。
- 複審：需要不受主對話推論影響的獨立判斷，派唯讀 subagent。

brief 寫明目標、範圍與要回報的項目；唯讀派工與複審限定只讀取，平行實作限定 Git 只讀、保留他人修改，需要改到範圍外時先回報。subagent 直接完成指派，不再轉派。回報的結論先以實際檔案或指令核對再採用。

## Code review

每個 finding 標示等級，派 reviewer 時把等級定義寫進 brief。核對成立後依等級處理：

| 等級 | 定義 | 處理 |
|---|---|---|
| P1 | 結果錯誤、資料損壞、安全漏洞、不符驗收案例 | 修正；要保留不修須經使用者同意 |
| P2 | 特定邊界條件才出錯，或明顯的維護風險 | 預設修正；不修時寫明理由 |
| P3 | 風格、命名、可讀性建議 | 這一輪有要修正的 P1／P2 時一併修正，否則不處理，也不影響通過 |

## 進入 workflow 前的 pointers

- 建立測試、建置或部署暫存時，透過 `agent-workflow scratch-run --task-path <task> --cwd <repo> -- <command>` 執行；無 task 時省略 `--task-path`，指令結束即清理。暫存使用繼承的 TEMP／TMP／TMPDIR，交付成果與驗證證據另存永久路徑。
- 修改 `.agents/` 底下 agent 或 skill 文件 → [writing-for-agents](.agents/skills/writing-for-agents/SKILL.md)；新增 skill 的 manifest 分類也依該 skill 處理。<!-- repo-only -->
- 使用 Plan mode 時 → 先載入 [implementation-spec](.agents/skills/implementation-spec/SKILL.md)，再依 skill 的適用範圍決定規格深度；短計畫不必擴寫成完整規格。
- 使用者要求記住、否決或更正你的做法，或做出會影響後續任務的決定時 → 依 [learn](.agents/skills/learn/SKILL.md) 分流寫入專案文件或 `~/.agent-workflow` 共用記憶；平台原生記憶只有該平台讀得到，要跨平台共用的內容寫共用記憶。<!-- skill:learn -->
- 實際行為與預期不符、原因尚未確認 → 修正前先讀 [diagnosing-bugs](.agents/skills/diagnosing-bugs/SKILL.md)。<!-- skill:diagnosing-bugs -->
- 第二次修正同一任務（修正後出現新問題，或同一個驗證再次失敗）→ 動手前先讀 [fix-convergence](.agents/skills/fix-convergence/SKILL.md)。<!-- skill:fix-convergence -->
- 修改程式行為時 → 依 [project-docs](.agents/skills/project-docs/SKILL.md) 更新涵蓋改動路徑的 `docs/` 文件；專案還沒有任何文件時先建立。<!-- skill:project-docs -->
- 修改 agents、skills、hooks 或 workflow contract → 先讀 [docs/architecture.md](docs/architecture.md) 的「架構設計方向」與「Framework 變更政策」；改 hook 另讀「Hook trust boundary」。<!-- repo-only -->
- 使用者提及先前脈絡、prompt 太短、影響面中途改變或平台沒有 prompt hook → 依 [memory.md](.agents/skills/workflow/memory.md) 明確查詢記憶；其餘情況直接使用 hook 注入的記憶。
- 查看或分析前端頁面 → 優先讀 DOM，無法解析時才用截圖。
- 撰寫或修改 UI → Avoid unnecessary secondary labels and descriptions. Let the layout do the explaining.
- 撰寫 commit 訊息、規劃 commit 拆分或發起 PR／MR → 先讀 [git-commit](.agents/skills/git-commit/SKILL.md)。<!-- skill:git-commit -->

- 初始化或補齊專案開發規範時 → [project-bootstrap](.agents/skills/project-bootstrap/SKILL.md)；先分析與提出必要調整，無阻擋性決策就直接建立文件。 <!-- skill:project-bootstrap -->

## 程式碼註解

註解補充程式碼無法清楚表達的原因、契約與限制。新增或修改契約、假設、單位／邊界、高風險判斷依據的註解，或整理大量註解時，先讀 [clean-comments](.agents/skills/clean-comments/SKILL.md)；以內容判斷，不以行數判斷。<!-- skill:clean-comments -->
