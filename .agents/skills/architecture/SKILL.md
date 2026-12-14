---
name: architecture
description: "設計或診斷模組結構時使用：實作前要新增檔案、模組或依賴，改變公開介面或依賴方向，修改已經很大的檔案，或改動處有規範條目時做設計檢查；reviewer 或使用者要判斷既有架構時做診斷。"
---

# Architecture

共同判準見下。實作前讀「設計」，reviewer 依檢查表核對相關條目。使用者要求評估既有架構時直接讀 [診斷](diagnosis.md)，略過實作步驟。

## 術語

一律使用下列用語，不替換成其他說法：

- **Module**：任何有 interface 與 implementation 的東西，不限尺度（函式、類別、套件、跨層的一段功能）。不用 unit、component、service。
- **Interface**：呼叫端正確使用 module 需要知道的一切，含型別簽章、不變式、順序限制、錯誤模式、必要設定與效能特性。不用 API 或 signature。
- **Implementation**：module 背後的程式碼。
- **Depth**：interface 提供的槓桿。小 interface 藏大量行為是 **deep**；interface 和 implementation 一樣複雜是 **shallow**。
- **Seam**：不必改它本身就能替換行為的位置，也就是 module interface 所在的地方。不用 boundary。
- **Adapter**：在某個 seam 上滿足 interface 的具體實作；描述的是**角色**，不是內容。

## 判準

- **Depth 是 interface 的性質。** module 可以同時有外部 seam 與內部 seam（只供自身實作與測試），只有外部的需要 deep。
- **Delete test**：想像整個刪掉這個 module。複雜度跟著消失，代表它只是 pass-through，刪掉；複雜度在 N 個呼叫端重新長出來，代表它值得存在。
- **一個 adapter 只是假設的 seam，兩個才是真的。** 有東西實際在那裡變化之前，不引入 seam。
- **檔案大小只是線索**；真正的問題是責任混雜、局部性差、缺少 seam 或難以驗證。
- **最小正確變更以修改後的結構衡量，不以 diff 行數衡量。**

## 設計：實作者的設計檢查

### 觸發條件

下列任一成立時，動手前做設計檢查；非小修改的結論寫進規格的 Scope（小修改依 `AGENTS.md` 跳過設計檢查，由 reviewer 或自查涵蓋）：

- 新增檔案、模組或依賴
- 改變 module 的 interface、依賴方向或模組邊界
- 要修改的檔案已經很大
- 要改的地方有規範條目

### 檢查內容

- 新程式放哪個既有 module；依賴方向是否符合 `docs/architecture.md` 的分層。
- 會不會新增只轉呼叫的包裝（用 delete test 判斷）。
- 規範條目是否指定了目標寫法。
- 本次要改的共用 helper 是否出現下列任一情況：得新增 pass-through 變體才能不動既有簽章或呼叫端、得另寫一套流程繞過它、得手動複製既有型別的欄位，或會讓同一件事出現第二種錯誤語意或驗證層級。

專案有依賴方向檢查工具時，把它和測試一起交給 `final-check --command` 執行。

### 結論三選一

1. **直接做**：放進既有結構不會新增包裝、繞道或第二種寫法。
2. **先做一次整理用的重構**：
   - **同目錄／同模組內的局部整理**（抽 helper、消除 pass-through 包裝、拆小過大的函式）：在同一次修改內先重構，跑既有測試確認全數通過，再疊上新功能與新測試，最後合併做一次 review。共用 helper 出現上一節的情況、且不符合第 3 項的條件時，就屬於這一類：直接修改該 helper，並更新同一目錄內的呼叫端。需要拆成兩個 commit 時，由使用者授權拆分。
   - **跨模組或改公開 interface 的重構**：拆成獨立的一次修改，先請使用者確認；重構單獨完成檢查與 review 後，再開始功能。
3. **回報使用者決定**：呼叫端在其他目錄、碰到對外契約、需要一併收斂本次需求沒碰到的既有變體，或會改到使用者未提交修改的檔案時，先向使用者說明下列三項再動手：
   - 現況問題與依據
   - 局部修補與結構修正各自的成本與風險
   - 建議做法

## 診斷

- **Reviewer 的架構檢查**：每次 review 都做，項目見 [review-checklists](../workflow/review-checklists.md) 的「架構」列；只對本次變更提出 finding。

## 規範條目

規範條目是 module 文件裡「該怎麼寫」的規定，用來漸進遷移；以文件為準、只讓新增與修改的程式照目標寫法，格式、建立時機與判定不了時的處理依 [project-docs](../project-docs/SKILL.md)。
