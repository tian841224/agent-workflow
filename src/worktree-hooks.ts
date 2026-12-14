// v8 session and stop hooks. The session hook establishes or keeps the worktree baseline and reports
// what an earlier session left unfinished; the stop hook is the single enforcement point that lets
// the agent finish only after condition A (checked and reviewed) or condition B (a recorded pause).
import { existsSync, rmSync } from "node:fs";
import { collectCommitContext } from "./commit-context.js";
import { JsonObject, LockBusyError, hookCwd, hookInvocationNum, hookSessionId, isSubagentNotification, commitMarkerPath, localeMarkerPath, memoryMarkerPath, now, output, readJson, sha256, stableId, writeJson } from "./core.js";
import { collectLocaleContext } from "./locale-hooks.js";
import { collectMemoryContext } from "./memory.js";
import { ANY_SESSION, Evaluation, WorktreeState, busyCounterPath, displayText, docLookup, evaluate, rebaseline, remedyCommand, resolveShellProbe, reviewsInProgress, statePath, withWorktreeState, worktreeRoot } from "./worktree-state.js";

const LIST_LIMIT = 20;
// Claude Code stops re-invoking a blocking Stop hook after 8 consecutive blocks; Codex has no such
// limit and keeps stop_hook_active true for the rest of the turn once a stop was blocked, so the cap
// is counted here and applied the same way on every platform.
export const MAX_CONSECUTIVE_BLOCKS = 8;
// How long a hook waits for another process holding the worktree state. Well inside the shortest
// platform timeout (Codex Stop, 15 s), so the hook answers itself instead of the timeout deciding.
const HOOK_LOCK_WAIT_MS = 5000;
const listed = (paths: string[]): string => `${paths.slice(0, LIST_LIMIT).map(displayText).join("、")}${paths.length > LIST_LIMIT ? ` 等 ${paths.length} 個` : ""}`;
const baselineWarning = (paths: string[]): string => `基準遺失，無法判斷下列程式變更是否屬於本次工作，請核對修改範圍：${listed(paths)}`;

function missingLines(evaluation: Evaluation): string[] {
  const label = { check: "檢查", review: "review", baseline: "基準" } as const;
  return evaluation.missing.flatMap((item) => [`- ${label[item.item]}：${item.detail}`, `  補救：${item.remedy}`]);
}

// Names only the kinds of item actually missing, e.g. a passed review is not reported as unfinished.
function missingSummary(evaluation: Evaluation): string {
  const kinds = new Set(evaluation.missing.map((item) => item.item));
  return [kinds.has("baseline") ? "基準遺失" : "", kinds.has("check") ? "檢查尚未通過" : "", kinds.has("review") ? "尚未完成 review" : ""].filter(Boolean).join("、");
}

// A session with an id that is missing from a non-empty, readable editor list did not edit the code that is unfinished.
// Every other case (listed, no list, a damaged list, no session id, Antigravity) keeps the blocking behaviour.
function isForeignSession(state: WorktreeState, payload: JsonObject, antigravity: boolean): boolean {
  const sessionId = hookSessionId(payload);
  const list = state.editor_sessions;
  if (antigravity || !sessionId || !Array.isArray(list) || !list.length || list.some((item) => typeof item !== "string")) return false;
  return !list.includes(sessionId) && !list.includes(ANY_SESSION);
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
  // Compaction drops the memory, the vocabulary list and the git-commit files the prompt hooks already injected, so
  // this session may receive them again.
  const sessionId = hookSessionId(payload);
  if (payload.source === "compact" && sessionId) for (const marker of [memoryMarkerPath(sessionId), localeMarkerPath(sessionId), commitMarkerPath(sessionId)]) try { rmSync(marker, { force: true }); } catch { /* scratch only */ }
  try {
    const repo = worktreeRoot(cwd);
    // A worktree whose changes have not passed keeps its baseline, so work left by an interrupted or
    // paused session is still checked and reviewed instead of becoming the new baseline.
    // Antigravity's stop release cannot carry a message, so what it kept back is shown here.
    const result = repo ? withWorktreeState(root, repo, (state, created): { pending?: Evaluation; notices: string[] } => {
      const notices = antigravity ? state.notices.splice(0) : [];
      if (payload.source === "compact" && sessionId && state.lookups) delete state.lookups[stableId(sessionId)];
      if (state.unconfirmed_paths) {
        notices.push(baselineWarning(state.unconfirmed_paths));
        if (payload.source !== "compact") delete state.unconfirmed_paths;
      }
      if (created) return { notices };
      const evaluation = evaluate(root, repo, state);
      if (!evaluation.passed) return { pending: evaluation, notices };
      rebaseline(root, repo, state, "session-start");
      state.pause = null;
      return { notices };
    }, { waitMs: HOOK_LOCK_WAIT_MS, sessionStart: payload.source !== "compact" }) : undefined;
    if (result?.pending) {
      const paths = [...result.pending.code, ...result.pending.docs].map((change) => change.path);
      lines.push(`這個工作樹有${missingSummary(result.pending)}的變更，沿用先前的基準：${listed(paths)}。補齊下列項目後再結束：`, ...missingLines(result.pending));
    }
    if (result?.notices.length) lines.push(...result.notices);
  } catch (error) {
    lines.push(error instanceof LockBusyError
      ? `agent-workflow ${lockBusyMessage(error)}，這次沒有讀取工作樹基準；結束時會再檢查。`
      : `agent-workflow 無法讀取或建立工作樹基準：${displayText((error as Error).message)}`);
  }
  const locale = collectLocaleContext(root);
  if (locale) lines.push(locale);
  if (antigravity) {
    const memory = collectMemoryContext({ platform: platformName, event: "SessionStart", payload });
    if (memory) lines.push(memory);
  }
  if (!lines.length) { if (antigravity) output({ injectSteps: [] }); return; }
  const context = lines.join("\n\n");
  if (antigravity) output({ injectSteps: [{ systemMessage: { systemMessage: context } }] });
  else output({ hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: context } });
}

export function runPromptContext(payload: JsonObject, platformName: string): void {
  if (platformName.toLowerCase() === "antigravity") return;
  const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
  if (isSubagentNotification(prompt)) return;
  const parts = [
    collectMemoryContext({ platform: platformName, event: "UserPromptSubmit", payload }),
    collectCommitContext(payload, platformName) ?? ""
  ].filter(Boolean);
  if (!parts.length) return;
  output({
    hookSpecificOutput: {
      hookEventName: typeof payload.hook_event_name === "string" ? payload.hook_event_name : "UserPromptSubmit",
      additionalContext: parts.join("\n\n")
    }
  });
}

type Verdict = { allow: true; notices: string[] } | { allow: false; notices: string[]; evaluation: Evaluation; count: number };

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
      const evaluation = evaluate(root, worktree, state);
      resolveShellProbe(state, evaluation.checkFingerprint);
      if (state.unconfirmed_paths) {
        evaluation.missing.unshift({
          item: "baseline", detail: baselineWarning(state.unconfirmed_paths),
          remedy: "請先確認哪些修改屬於本次工作，保留使用者的修改。記錄暫停並向使用者說明未驗證的範圍，重新開啟 session 後再繼續。"
        });
        evaluation.passed = false;
      }
      // Before the pause is read: a session that is not the editor must not use up the editor's pause.
      if (!evaluation.passed && isForeignSession(state, payload, antigravity)) return release("agent-workflow stop-check：這個 session 未修改程式，工作樹的未完成變更由修改的 session 負責，已放行。");
      const pause = state.pause;
      state.pause = null;
      if (evaluation.passed) {
        state.stop_blocks = null;
        if (evaluation.code.length) rebaseline(root, worktree, state, "condition-a");
        return release();
      }
      if (pause) { state.stop_blocks = null; return release(`已依暫停紀錄放行（只對這一次結束有效）：${displayText(pause.reason)}`); }
      // A reviewer still working is not a skipped review: ending the turn to wait for it is let through without counting,
      // since a held stop cannot make the reviewer finish sooner.
      const waiting = reviewsInProgress(state, evaluation);
      if (waiting.length) {
        state.stop_blocks = null;
        return release(`agent-workflow stop-check：${waiting.join("、")} review 進行中（${state.prepared!.at} prepare），結果記錄前任務未完成。reviewer 回報後記錄結果，review 全部通過後執行 final-check 再做結束回報；不要宣告完成。`);
      }
      const signature = blockSignature(payload, evaluation);
      const previous = state.stop_blocks;
      const count = previous && previous.signature === signature && payload.stop_hook_active !== false ? previous.count + 1 : 1;
      if (count > MAX_CONSECUTIVE_BLOCKS) {
        state.stop_blocks = null;
        return release([`agent-workflow stop-check：同一輪已連續擋下 ${MAX_CONSECUTIVE_BLOCKS} 次且缺少的項目沒有變化，這次放行以免卡住；變更仍未完成（${missingSummary(evaluation)}），基準不推進，下次結束會再檢查。在結束回報中告知使用者下列未完成的項目：`, ...missingLines(evaluation)].join("\n"));
      }
      state.stop_blocks = { count, signature };
      return { allow: false, notices: state.notices.splice(0), evaluation, count };
    }, { waitMs: HOOK_LOCK_WAIT_MS });
    rmSync(busyCounterPath(root, worktree), { force: true });
  } catch (error) {
    if (error instanceof LockBusyError && repo) { busyBlock(payload, root, repo, antigravity, error, allow); return; }
    // An unreadable worktree must not trap the agent in a stop loop; the failure is surfaced instead.
    allow([`agent-workflow stop-check 無法檢查工作樹，已放行：${displayText((error as Error).message)}`]);
    return;
  }
  if (verdict.allow) { allow(verdict.notices); return; }
  const reason = blockReason(root, repo, verdict.evaluation, verdict.notices, verdict.count);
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

function blockReason(root: string, repo: string, evaluation: Evaluation, notices: string[], count: number): string {
  const changed = [...evaluation.code, ...evaluation.docs].map((change) => change.path);
  const lookup = evaluation.code.length ? docLookup(repo, evaluation.code.map((change) => change.path)) : { docs: [], uncovered: [] };
  const lookupParts = [
    lookup.docs.length ? `相關文件 ${lookup.docs.slice(0, LIST_LIMIT).map((doc) => `${displayText(doc.path)}（${doc.matched_by.map(displayText).join("、")}）`).join("、")}` : "",
    lookup.uncovered.length ? `沒有文件涵蓋：${listed(lookup.uncovered)}` : ""
  ].filter(Boolean);
  return [
    `agent-workflow stop-check：${evaluation.code.length ? `相對基準改了程式（程式 ${evaluation.code.length} 個、文件 ${evaluation.docs.length} 個：${listed(changed)}），` : ""}${missingSummary(evaluation)}，也沒有暫停紀錄。`,
    "缺少：",
    ...missingLines(evaluation),
    `需要停下來詢問使用者時，先執行 ${remedyCommand(root, "pause", "--reason \"<理由>\"")}，並在回覆中寫明暫停原因。`,
    ...(lookupParts.length ? [`文件 Lookup（只讀參考，不需回填）：${lookupParts.join("；")}`] : []),
    `（同一輪第 ${count} 次擋下；缺少的項目連續 ${MAX_CONSECUTIVE_BLOCKS} 次沒有變化時會放行並要求在結束回報說明。）`,
    ...notices
  ].join("\n");
}
