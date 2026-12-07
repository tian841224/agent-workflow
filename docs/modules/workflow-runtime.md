---
doc_type: module
covers:
  - src/lifecycle/
  - src/misc.ts
  - src/workflow-policy.ts
  - src/project-doc.ts
  - src/task-context.ts
  - src/task-report.ts
  - src/procedures.ts
  - scripts/run-tests.mjs
  - schemas/task.schema.json
  - schemas/workflow-policy.json
  - schemas/cli-output.schema.json
---

# Workflow runtime

## Responsibility

The runtime owns task classification, lifecycle transitions, compiled workflow plans, evidence freshness, project-document checks, and generated task reports. It does not decide whether an agent's initial risk classification is truthful; it enforces the declared plan and rejects stale or incomplete evidence.

## Entrypoints

The command registry is `commandOptions` in `src/cli.ts`; the managed lifecycle uses the commands in the workflow skill's command card.

## Flow

Managed development follows the Plan mode and user specification approval procedure in [workflow](../../.agents/skills/workflow/SKILL.md), using [implementation-spec](../../.agents/skills/implementation-spec/SKILL.md) before entering the runtime; other managed tasks keep the goal/scope/completion-criteria path. Native mode switching and user approval are agent procedures, not guarantees enforced by the runtime gate.

`Plan mode (managed development) > implementation-spec > user specification approval > task.md (Goal/Scope/Completion criteria + Given/When/Then acceptance cases) > task-init --paths --confirmed-by <source> --as-user (records the approval; returns compiled plan, readiness, context, next) > selected procedures`

`focused: implementation > focused feedback > evidence-run acceptance cases and proofs > Reviewer (code tasks except mechanical) > close-task (evaluates gate)`

`expanded: ordered slice (goal/scope/acceptance/local verification/dependencies) > local feedback > next dependent slice > all slices complete > evidence-run acceptance cases and proofs > task-level Reviewer > close-task (evaluates gate)`

Subagent decisions follow the `Subagent` section of [AGENTS.md](../../AGENTS.md). When it dispatches,
the coordinator uses available platform subagent tools and assigns goals, file scopes and acceptance directly.
Isolation and worker count are task-specific. After integration, the parent executes all acceptance cases and proofs before the task-level
Reviewer. Review timing is owned by [workflow review procedure](../../.agents/skills/workflow/review.md).

`task-init` 與 `task-write` 共用 procedure resolver；在本 repo checkout 執行時回傳 `.agents/skills/...` 相對路徑，已安裝的 runtime 回傳 home 目錄下 `.agents/skills/...` 的絕對路徑，讓其他專案也解析得到（未安裝的選裝技能會回退至預設 `evidence.md`）。focused task 取得 selected capability 的文件，expanded task 另加入對應的探索文件，`doc_gap` 成立時加入 `project-docs`。一次 gate evaluation 對同一個 repository snapshot 只建立一份 delivery snapshot，所有 execution evidence 共用它做 freshness 檢查。

`pre-review > reviewer > review-record`：`pre-review` 一次回傳 `git diff --check` 結果與該工作樹的 `workspace_sha256`；帶 `--task-path` 時另外回傳這一輪的 review brief（第一輪是完整 delivery，之後只有上一輪之後內容有變動的路徑，並附上一輪的結論、驗收案例與 checklist；每一輪都另外帶 `anchors`，內容是 task.md `## Review anchors` 的清單項目，沒有該章節時是空陣列），且 `git diff --check` 只檢查該輪的交付路徑，不被工作樹中無關檔案的換行或空白警告擋下。`review-record` 可接受這個 transient `--expected-workspace-sha256`；若工作樹（或 `--ignore-preexisting` 任務的交付範圍）已變更就拒絕寫入，review 欄位與每個路徑的 digest 仍由 runtime 依目前 diff 計算。

每個 task 指令的輸出都附上 `next`：由 gate 的缺口（intent、分類、專案文件、驗收案例、proofs、Reviewer）推出補上缺口的完整指令，全部滿足時指向 `close-task`。專案文件排在所有 run 之前，因為修改文件會改變 delivery 並使 receipt 失效；多個待驗收項目與 proofs 會合併成單一 `evidence-run` 建議，在 Finalization 一次執行完畢。

`project-doc Lookup/Check/Remember > document metadata and section validation > project_docs task state`

`task.json + task.md > task-report > disposable Markdown view`

`task-report` renders execution command, cwd, exit code, observed result and evidence validity from a single gate evaluation with optional per-receipt assessments. The report shares that evaluation's intent, plan and lazy delivery snapshot; ordinary gate calls do not evaluate extra historical receipts. Receipt validity includes schema shape, intent, applicable plan identity and delivery freshness. A newer observation supersedes an older receipt for the same requirement. Attested analysis is `NOT EXECUTED`; legacy records or invalid exit codes are `UNVERIFIED`, with original status and notes retained. A valid receipt is not a claim that the whole task can close: waivers, required coverage and other task-level checks remain in the Gate section. Fingerprints are supporting details rather than validity labels. Markdown table values escape pipes, HTML and line breaks so command text stays inside its cell.

Runtime execution evidence is recorded only after the command exits. It keeps the command, cwd,
exit code, output digest, and delivery freshness; `evidence.at` is the record timestamp, not an
execution-time measurement. Pass `--timeout` on `evidence-run` to bound long-running test commands and terminate hung child trees cleanly. The pre-spawn snapshot and the in-lock post-command snapshot must agree
on plan hash, intent hash, and delivery fingerprint. Code tasks fingerprint every delivered path from
`base_commit` (excluding paths unchanged from `preexisting_dirty_digests` when initialized with `--ignore-preexisting`); managed non-code tasks fingerprint the current repository worktree.

`runCommand` 將已登記 scratch 的 TEMP/TMP/TMPDIR 傳給子程序；evidence-run 的 scope 綁定 canonical task 路徑，命令完成解除 process lease，close-task／supersede 成功寫入終端狀態後才清 task scratch。pause／block 保留資料；清理 pending 與 task evidence／gate 分開，後續啟動補清。未綁 task 的 run scope 在 finally 清理。詳見 [scratch cleanup](scratch-cleanup.md)。

## Shared state

`task.json` is the machine authority for lifecycle, classification, project document bookkeeping, evidence, plan revisions, waivers, and approvals. The sibling `task.md` is the human intent authority for Goal, Scope, and Completion criteria. `schemas/workflow-policy.json` selects capabilities and steps; `schemas/task.schema.json` validates persisted state.

## Invariants and gotchas

- A code task's minimal runtime proof is its acceptance cases; `baseline_validation.BV2` is a gate proof only for a managed task without code, which has no acceptance cases of its own.
- Capabilities backed by a skill (`tdd`, `bug_diagnosis`, `codebase_design`, `refactor_sweep`) list no steps in the policy; selecting one adds its skill to `procedures`. A suggested one is not selected, so `task-init`/`task-write` attach its document as `skill` on the `suggested` entry instead; the entry carries `skill` only when that skill is installed, and `tdd` is left out of the output of a call that passes `--adopt-current-diff` (the adoption is not recorded, so a later call lists it again).
- `review-record --result fail` and a `close-task` after two failed review rounds add a `skills` array naming `root-cause` and `task-retrospective` when those skills are installed; from the second failed round on, `review-record --result fail` lists `fix-convergence` ahead of `root-cause`. Like suggestions, these never enter the gate.
- Every acceptance case of a code-change managed task needs its own runtime receipt; the receipt binds `intent_hash` and the delivery fingerprint, not the plan, so reclassification leaves it valid.
- Only `runtime_execution` steps (the plan's `proofs`) and roles are gate items; analysis steps are the plan's `checklist`, an undecided `workflow_facts` condition keeps an analysis step on it, while an undecided runtime step stays a proof marked `undecided_by` until the fact is declared.
- Runtime evidence without a delivery fingerprint is stale and cannot satisfy a gate.
- `review-cause --action Resolve` 同步改寫 `review-causes/findings/<id>.md` frontmatter 的 `status`；找不到 md 時不報錯，列在 `missing_finding_files`。`close-task` 不接受 `--state-root`（task 路徑已決定 state）。
- `migrate-state` 每次執行（包含已遷移過的 state）都會把 `lifecycle.status` 為 `done` 的 task.json 改成 `closed` 並補一筆 `migrate` transition，改前備份到 `migrations/<本次>/tasks-status/`；其他不在 schema 列舉內的 status 不改，列在 `unrecognized_status`。舊 task 缺少其他必填欄位時不補，只檢查 `lifecycle` 合法。
- A non-zero command is recorded as a failed observation, not a passing receipt.
- `task-report` never writes task state and never changes gate results.
- Explicit test paths are validated; a missing path fails instead of silently running zero tests. `scripts/run-tests.mjs` makes the validation scope explicit: focused and affected require selected paths, regression accepts a selected subsystem or all tests, and full runs the complete suite.
- `project-doc Remember` records only documents that were actually checked and read; Lookup reports `reusable` only when both the path and current `content_sha256` are present in task state.
- A code task's gate requires every non-overview doc that Lookup routes the delivered paths to be edited in the delivery or named in `project_docs.updated`/`unchanged`. `unchanged` merges across `task-write` calls and is not bound to the delivery fingerprint, so the Reviewer's doc check is what catches a doc that drifted after it was recorded.
- `task-init` 支援 `--slug`（自動在 `task_root` 下建立符合 schema 的時間戳目錄，可搭配 `--task-md` 複製現有規格檔）與 `--ignore-preexisting`（將當下既有未提交檔案的內容雜湊存進 `preexisting_dirty_digests`，只要該檔未被本任務修改就不算進交付、文件檢查或 review；一旦被修改則自動重新納入）。
- A code task's gate also requires every non-exempt delivered path that no doc covers to gain a covering doc in the delivery or be named in `project_docs.not_warranted` with a reason; `next` asks for this before any run. `not_warranted` merges across `task-write` calls by path. Docs (`docs/`), test files/directories, generated code/build outputs, agent/CI directories, and standard root metadata/lockfiles are exempt from `doc_gap`.
- `review-record` never accepts persisted review scope or digest fields from the caller; `--expected-workspace-sha256` is only a pre-review freshness guard and is not stored as role evidence.
- Role evidence is fail-closed on scope: a changed path that `reviewed_paths` does not cover invalidates the review, so a delivery that grows after a PASS needs another review round.

## Unverified

Remote CI and installed platform copies require release verification after the source bundle is rebuilt.
