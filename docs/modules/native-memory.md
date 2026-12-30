---
doc_type: module
description: 其他平台原生記憶的讀取來源、選取上限與注入規則；改 memory-context 或記憶注入前先讀
covers:
  - src/memory.ts
  - src/native-memory.ts
  - tests-node/memory.test.mjs
---

# Native memory

## Responsibility

讀取各平台自己的原生記憶，把其他平台的部分注入目前平台。只讀取，不寫入：哪些內容該記、寫到哪裡由 [learn](../../.agents/skills/learn/SKILL.md) 規定。

## Entrypoints

- `agent-workflow memory-context`：`--event` 由 hook 注入，`--query` 主動查詢全文。
- `prompt-context`（Claude、Codex 的 `UserPromptSubmit`）與 Antigravity 的 `session-start` 在同一個行程中注入，事件與略過的訊息見 [platform hooks](platform-hooks.md)。

## Flow

`memory-context > 讀取各平台的原生記憶 > 排除目前平台 > 依訊息或 --query 的關鍵字選取 > 扣掉這個 session 已注入的 > 輸出全文與標題索引`

## Shared state

| 位置 | 內容 | 寫入者 |
|---|---|---|
| `os.tmpdir()` 的 `agent-workflow-memory-<hash>.json` | 這個 session 已注入過的記憶 | `memory-context`；壓縮時由 `session-start` 刪除 |

## Invariants and gotchas

- **記憶**：`memory-context` 只注入其他平台的原生記憶，目前平台由平台自己載入。來源與格式寫在 `src/native-memory.ts` 開頭：Claude 讀 `projects/<slug>/memory`（專案）與 `agent-memory/*/MEMORY.md`（通用）；Codex 讀 `memories` 與 `memories_v2` 的 `memory_summary.md`（通用）與 `MEMORY.md` 分塊（`applies_to: cwd=` 指向本 repo 的是專案，注入時只帶 `## User preferences` 與 `## Reusable knowledge`（`excerpt`），兩段都沒有時帶全文；其他專案只取 `## User preferences`，只供 `--query` 查詢，不自動注入）；Gemini 讀 `~/.gemini/antigravity/knowledge` 與 `~/.gemini/GEMINI.md` 的 `## Gemini Added Memories`（通用），不讀 `brain/`。各平台入口檔的受管區塊與超過 256 KiB 的檔案不讀。記憶原樣讀取，不過濾內容；秘密不寫入記憶的規則由 learn skill 在寫入端負責。注入時標題、內容與索引行的路徑中的換行與控制字元一律換成空白，檔名無法偽造新的一行。
- hook 注入分兩層，上限以字元計：全文最多 5 筆、1,200 字元，通用記憶一律入選，專案記憶要命中訊息的關鍵字（session 開始時沒有訊息，全部入選），相關度優先、同分取較新。標題索引最多 10 筆、300 字元。首次注入可列出未命中的記憶，後續只列出相關且未能帶出全文的記憶。高頻停用詞、Git 用語、應答詞與純數字不算關鍵字，超過三分之一（至少兩筆）的專案記憶都有的字詞（例如專案名稱）也不算。訊息沒有其他字詞時（例如「commit 並 push」「更新 MR 說明」）不注入。`--query` 要求每個關鍵字都命中，回傳全文，不受兩層上限限制。同一個 session 內，已帶出全文的記憶兩層都不再出現；只列在索引的記憶不再重複列入索引，但之後變相關時仍會以全文帶出；context 壓縮後重新計算。

## Unverified

- 原生記憶的目錄與檔案格式依目前版本查證；平台改版後可能需要調整讀取規則。
