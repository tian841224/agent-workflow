// v8 session and stop hooks. The session hook establishes or keeps the worktree baseline and points
// the agent at its development records; the stop hook is the single enforcement point that lets
// the agent finish only after condition A (checked and reviewed) or condition B (a recorded pause).
import { existsSync, readdirSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { JsonObject, LockBusyError, hookCwd, hookInvocationNum, hookSessionId, memoryMarkerPath, now, output, parseFrontmatter, readJson, sha256, writeJson } from "./core.js";
import { Evaluation, busyCounterPath, displayText, docLookup, evaluate, rebaseline, recordsDirectory, remedyCommand, statePath, takeLegacyLines, withWorktreeState, worktreeRoot } from "./worktree-state.js";

const LIST_LIMIT = 20;
// Claude Code stops re-invoking a blocking Stop hook after 8 consecutive blocks; Codex has no such
// limit and keeps stop_hook_active true for the rest of the turn once a stop was blocked, so the cap
// is counted here and applied the same way on every platform.
export const MAX_CONSECUTIVE_BLOCKS = 8;
// How long a hook waits for another process holding the worktree state. Well inside the shortest
// platform timeout (Codex Stop, 15 s), so the hook answers itself instead of the timeout deciding.
const HOOK_LOCK_WAIT_MS = 5000;
const listed = (paths: string[]): string => `${paths.slice(0, LIST_LIMIT).map(displayText).join("、")}${paths.length > LIST_LIMIT ? ` 等 ${paths.length} 個` : ""}`;

// Development records are free-form Markdown; only the frontmatter title and status are read.
export function inProgressRecords(directory: string): { title: string; path: string }[] {
  if (!existsSync(directory)) return [];
  return readdirSync(directory, { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith(".md"))
    .map((entry) => { const path = join(directory, entry.name); return { path, frontmatter: parseFrontmatter(readFileSync(path, "utf8")) }; })
    .filter((record) => record.frontmatter.status === "in_progress")
    .map((record) => ({ title: typeof record.frontmatter.title === "string" && record.frontmatter.title ? record.frontmatter.title : record.path, path: record.path }))
    .sort((left, right) => left.path.localeCompare(right.path));
}

function missingLines(evaluation: Evaluation): string[] {
  const label = { check: "檢查", doc: "文件格式", review: "review", lookup: "Lookup", record: "開發紀錄" } as const;
  return evaluation.missing.flatMap((item) => [`- ${label[item.item]}：${item.detail}`, `  補救：${item.remedy}`]);
}

// Names only the kinds of item actually missing, e.g. a doc format problem alone is not reported as
// an unfinished check and review.
function missingSummary(evaluation: Evaluation): string {
  const kinds = new Set(evaluation.missing.map((item) => item.item));
  return [kinds.has("record") ? "缺少開發紀錄" : "", kinds.has("lookup") ? "尚未執行 Lookup" : "", kinds.has("check") ? "檢查尚未通過" : "", kinds.has("doc") ? "改過的專案文件沒有通過格式檢查" : "", kinds.has("review") ? "尚未完成 review" : ""].filter(Boolean).join("、");
}

function lockBusyMessage(error: LockBusyError): string {
  return `工作樹狀態檔被其他 agent-workflow 程序占用（等候 ${HOOK_LOCK_WAIT_MS / 1000} 秒仍未釋放；鎖定目錄：${displayText(error.lockPath)}）`;
}

export function runSessionStart(payload: JsonObject, root: string, platformName: string): void {
  const antigravity = platformName.toLowerCase() === "antigravity";
  const invocationNum = hookInvocationNum(payload);
  // Antigravity's SessionStart omits invocationNum; legacy PreInvocation payloads skip after invocation 0.
  if (antigravity && invocationNum !== undefined && invocationNum !== 0) { output({ injectSteps: [] }); return; }
  const cwd = hookCwd(payload);
  const lines: string[] = [];
  // Compaction drops the memory memory-context already injected, so this session may receive it again.
  const sessionId = hookSessionId(payload);
  if (payload.source === "compact" && sessionId) try { rmSync(memoryMarkerPath(sessionId), { force: true }); } catch { /* scratch only */ }
  try {
    const repo = worktreeRoot(cwd);
    const directory = recordsDirectory(root, repo || cwd);
    const records = inProgressRecords(directory);
    lines.push(`agent-workflow 開發紀錄目錄：${displayText(directory)}`);
    lines.push(records.length ? `進行中的開發紀錄：\n${records.map((record) => `- ${displayText(record.title)}（${displayText(record.path)}）`).join("\n")}` : "目前沒有進行中的開發紀錄。");
    // A worktree whose changes have not passed keeps its baseline, so work left by an interrupted or
    // paused session is still checked and reviewed instead of becoming the new baseline.
    // Antigravity's stop release cannot carry a message, so what it kept back is shown here.
    const result = repo ? withWorktreeState(root, repo, (state, created): { pending?: Evaluation; notices: string[] } => {
      const notices = antigravity ? state.notices.splice(0) : [];
      if (created) return { notices };
      const evaluation = evaluate(root, repo, state);
      if (!evaluation.passed) return { pending: evaluation, notices };
      rebaseline(root, repo, state, "session-start");
      state.pause = null;
      return { notices };
    }, { waitMs: HOOK_LOCK_WAIT_MS }) : undefined;
    if (result?.pending) {
      const paths = [...result.pending.code, ...result.pending.docs].map((change) => change.path);
      lines.push(`這個工作樹有${missingSummary(result.pending)}的變更，沿用先前的基準：${listed(paths)}。先讀進行中的開發紀錄，補齊下列項目後再結束：`, ...missingLines(result.pending));
    }
    if (result?.notices.length) lines.push(...result.notices);
  } catch (error) {
    lines.push(error instanceof LockBusyError
      ? `agent-workflow ${lockBusyMessage(error)}，這次沒有讀取工作樹基準；結束時會再檢查。`
      : `agent-workflow 無法讀取或建立工作樹基準：${displayText((error as Error).message)}`);
  }
  const context = lines.join("\n");
  if (antigravity) output({ injectSteps: [{ systemMessage: { systemMessage: context } }] });
  else output({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } });
}

type Verdict = { allow: true; notices: string[] } | { allow: false; notices: string[]; evaluation: Evaluation; count: number; legacy: string[] };

// Consecutive blocks are counted only while the same items stay missing in the same turn: progress
// (a different missing set), a new turn (Codex turn_id) or a first stop of a turn (stop_hook_active
// false) starts the count again. Fingerprints are left out on purpose, so editing code without ever
// completing it does not keep the agent held forever.
function blockSignature(payload: JsonObject, evaluation: Evaluation): string {
  const turn = typeof payload.turn_id === "string" ? payload.turn_id : "";
  return sha256(JSON.stringify([turn, evaluation.missing.map((item) => [item.item, item.detail])]));
}

// Output per platform. Claude Code and Codex hold the agent on {"decision":"block","reason"}; Codex
// parses Stop output with deny_unknown_fields, so nothing beyond continue, stopReason, suppressOutput,
// systemMessage, decision and reason may be written. Antigravity continues the agent on
// {"decision":"continue","reason"} and stops it on {"decision":"stop"}; it also fires Stop on
// cancellation, errors and budget exhaustion, which must never be held. Its documented Stop output
// has no field for a message on release, so messages meant for a release stay in the state's
// notices until the next session start or block.
export function runStopCheck(payload: JsonObject, root: string, platformName: string): void {
  const antigravity = platformName.toLowerCase() === "antigravity";
  const allow = (messages: string[] = []): void => {
    if (antigravity) output({ decision: "stop" });
    else if (messages.length) output({ systemMessage: messages.join("\n") });
  };
  if (antigravity && payload.terminationReason !== "NO_TOOL_CALL") {
    // A cancelled or failed run ends the agent's streak of blocked stops; an existing state is only
    // touched, never created, so a cancel cannot turn the agent's changes into a new baseline.
    try {
      const repo = worktreeRoot(hookCwd(payload));
      if (repo && existsSync(statePath(root, repo))) {
        withWorktreeState(root, repo, (state) => { state.stop_blocks = null; }, { waitMs: HOOK_LOCK_WAIT_MS });
        rmSync(busyCounterPath(root, repo), { force: true });
      }
    } catch { /* the release itself must not depend on the state */ }
    allow();
    return;
  }
  let repo: string | undefined;
  let verdict: Verdict;
  try {
    repo = worktreeRoot(hookCwd(payload));
    if (!repo) { allow(); return; }
    const worktree = repo;
    verdict = withWorktreeState(root, worktree, (state): Verdict => {
      const release = (message?: string): Verdict => {
        if (!antigravity) return { allow: true, notices: [...state.notices.splice(0), ...(message ? [message] : [])] };
        if (message) state.notices.push(`上一次結束時：${message}`);
        return { allow: true, notices: [] };
      };
      const pause = state.pause;
      state.pause = null;
      const evaluation = evaluate(root, worktree, state);
      const legacy = takeLegacyLines(state, evaluation);
      if (evaluation.passed) {
        state.stop_blocks = null;
        if (evaluation.code.length) rebaseline(root, worktree, state, "condition-a");
        return release(legacy.join("\n") || undefined);
      }
      if (pause) { state.stop_blocks = null; return release([`已依暫停紀錄放行（只對這一次結束有效）：${displayText(pause.reason)}`, legacy.join("\n")].filter(Boolean).join("\n\n")); }
      const signature = blockSignature(payload, evaluation);
      const previous = state.stop_blocks;
      const count = previous && previous.signature === signature && payload.stop_hook_active !== false ? previous.count + 1 : 1;
      if (count > MAX_CONSECUTIVE_BLOCKS) {
        state.stop_blocks = null;
        return release([`agent-workflow stop-check：同一輪已連續擋下 ${MAX_CONSECUTIVE_BLOCKS} 次且缺少的項目沒有變化，這次放行以免卡住；變更仍未完成（${missingSummary(evaluation)}），基準不推進，下次結束會再檢查。在結束回報中告知使用者下列未完成的項目：`, ...missingLines(evaluation)].join("\n") + (legacy.length ? `\n\n${legacy.join("\n")}` : ""));
      }
      state.stop_blocks = { count, signature };
      return { allow: false, notices: state.notices.splice(0), evaluation, count, legacy };
    }, { waitMs: HOOK_LOCK_WAIT_MS });
    rmSync(busyCounterPath(root, worktree), { force: true });
  } catch (error) {
    if (error instanceof LockBusyError && repo) { busyBlock(payload, root, repo, antigravity, error, allow); return; }
    // An unreadable worktree must not trap the agent in a stop loop; the failure is surfaced instead.
    allow([`agent-workflow stop-check 無法檢查工作樹，已放行：${displayText((error as Error).message)}`]);
    return;
  }
  if (verdict.allow) { allow(verdict.notices); return; }
  const reason = blockReason(root, repo, verdict.evaluation, verdict.notices, verdict.count, verdict.legacy);
  output({ decision: antigravity ? "continue" : "block", reason });
}

// A state held past the wait is blocked, not let through: the hook cannot tell whether the change
// passed. The streak is counted beside the state file under the same cap and turn rules.
function busyBlock(payload: JsonObject, root: string, repo: string, antigravity: boolean, error: LockBusyError, allow: (messages?: string[]) => void): void {
  const file = busyCounterPath(root, repo);
  const turn = typeof payload.turn_id === "string" ? payload.turn_id : "";
  let previous: JsonObject | undefined;
  try { previous = readJson(file); } catch { previous = undefined; }
  const count = previous && previous.turn === turn && payload.stop_hook_active !== false ? Number(previous.count) + 1 : 1;
  if (count > MAX_CONSECUTIVE_BLOCKS) {
    rmSync(file, { force: true });
    allow([`agent-workflow stop-check：${lockBusyMessage(error)}，已連續擋下 ${MAX_CONSECUTIVE_BLOCKS} 次，這次放行以免卡住。無法確認變更是否完成檢查與 review，在結束回報中告知使用者。`]);
    return;
  }
  try { writeJson(file, { count, turn, at: now() }); } catch { /* the block itself does not depend on the count */ }
  output({
    decision: antigravity ? "continue" : "block",
    reason: [
      `agent-workflow stop-check：${lockBusyMessage(error)}，無法確認變更是否完成檢查與 review，先擋下。`,
      "等占用的程序（例如另一個 agent-workflow 指令）結束後再結束；確認沒有其他 agent-workflow 程序在執行時，刪除上述鎖定目錄。",
      `（同一輪第 ${count} 次擋下；連續 ${MAX_CONSECUTIVE_BLOCKS} 次後會放行並要求在結束回報說明。）`
    ].join("\n")
  });
}

function blockReason(root: string, repo: string, evaluation: Evaluation, notices: string[], count: number, legacy: string[]): string {
  const changed = [...evaluation.code, ...evaluation.docs].map((change) => change.path);
  const lookup = docLookup(repo, evaluation.code.map((change) => change.path));
  const lookupParts = [
    lookup.docs.length ? `相關文件 ${lookup.docs.slice(0, LIST_LIMIT).map((doc) => `${displayText(doc.path)}（${doc.matched_by.map(displayText).join("、")}）`).join("、")}` : "",
    lookup.uncovered.length ? `沒有文件涵蓋：${listed(lookup.uncovered)}` : ""
  ].filter(Boolean);
  return [
    evaluation.code.length
      ? `agent-workflow stop-check：相對基準改了程式（程式 ${evaluation.code.length} 個、文件 ${evaluation.docs.length} 個：${listed(changed)}），${missingSummary(evaluation)}，也沒有暫停紀錄。`
      : `agent-workflow stop-check：專案文件沒有通過格式檢查。`,
    "缺少：",
    ...missingLines(evaluation),
    ...(legacy.length ? ["", ...legacy] : []),
    `需要停下來詢問使用者時，先執行 ${remedyCommand(root, "pause", "--reason \"<理由>\"")}，並在回覆中寫明暫停原因。`,
    ...(lookupParts.length ? [`文件 Lookup（只讀參考，不需回填）：${lookupParts.join("；")}`] : []),
    `（同一輪第 ${count} 次擋下；缺少的項目連續 ${MAX_CONSECUTIVE_BLOCKS} 次沒有變化時會放行並要求在結束回報說明。）`,
    ...notices
  ].join("\n");
}
