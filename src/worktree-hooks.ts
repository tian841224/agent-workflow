// v8 session and stop hooks. The session hook establishes or keeps the worktree baseline and reports
// what an earlier session left unfinished; the stop hook is the single enforcement point that lets
// the agent finish only after condition A (checked and reviewed) or condition B (a recorded pause).
import { existsSync, rmSync } from "node:fs";
import { resolve } from "node:path";
import { collectCommitContext } from "./commit-context.js";
import { JsonObject, LockBusyError, git, hookCwd, hookInvocationNum, hookSessionId, commitMarkerPath, localeMarkerPath, memoryMarkerPath, normal, now, output, readJson, sha256, stableId, withFileLock, writeJson } from "./core.js";
import { collectLocaleContext } from "./locale-hooks.js";
import { collectMemoryContext } from "./memory.js";
import { ANY_SESSION, Evaluation, Missing, WorktreeState, busyCounterPath, displayText, evaluate, peekWorktreeState, pendingElsewhere, quoteArg, rebaseline, registeredWorktrees, remedyCommand, resolveShellProbe, reviewsInProgress, statePath, tellOnce, withWorktreeState, worktreeRoot } from "./worktree-state.js";

const LIST_LIMIT = 20;
export const MAX_CONSECUTIVE_BLOCKS = 5;
const HANDOFF = `連續第 ${MAX_CONSECUTIVE_BLOCKS} 次擋下，轉人工處理。停止自動重試，向使用者回報上述問題、已嘗試的處理、未完成事項及需要的協助，等待使用者決定。不得宣告完成。`;
const REPORTED = `已連續擋下 ${MAX_CONSECUTIVE_BLOCKS} 次，轉人工處理。工作未完成，基準未推進。`;
// How long a hook waits for another process holding the worktree state. Well inside the shortest
// platform timeout (Codex Stop, 15 s), so the hook answers itself instead of the timeout deciding.
const HOOK_LOCK_WAIT_MS = 5000;
const listed = (paths: string[], limit = LIST_LIMIT): string => `${paths.slice(0, limit).map(displayText).join("、")}${paths.length > limit ? ` 等 ${paths.length} 個` : ""}`;
const baselineWarning = (paths: string[]): string => `基準遺失，無法判斷下列程式變更是否屬於本次工作，請核對修改範圍：${listed(paths)}`;

function missingLines(evaluation: Evaluation, includeRemedy = true): string[] {
  const label = { check: "檢查", review: "review", baseline: "基準", worktree: "工作樹" } as const;
  return evaluation.missing.map((item) => `- ${label[item.item]}：${item.detail}${includeRemedy ? `\n  補救：${item.remedy}` : ""}`);
}

// Names only the kinds of item actually missing, e.g. a passed review is not reported as unfinished.
function missingSummary(evaluation: Evaluation): string {
  const kinds = new Set(evaluation.missing.map((item) => item.item));
  return [kinds.has("worktree") ? "工作樹不一致" : "", kinds.has("baseline") ? "基準遺失" : "", kinds.has("check") ? "檢查尚未通過" : "", kinds.has("review") ? "尚未完成 review" : ""].filter(Boolean).join("、");
}

// Stop can run in the launch directory even when a tool ran in another worktree of the project, and only a matching session id
// is evidence there. `open` holds the stop; `notes` are read when it is let through: a pause recorded there, a self review that
// finished the work there, or a review or a background final check under way there. The other states are read, never written,
// so their pauses and baselines stay as they are.
function unfinishedElsewhere(root: string, repo: string, state: WorktreeState, payload: JsonObject): { open: Missing[]; notes: (() => string | undefined)[] } {
  const open: Missing[] = [], notes: (() => string | undefined)[] = [];
  const session = hookSessionId(payload);
  if (!session || session === ANY_SESSION) return { open, notes };
  for (const tree of registeredWorktrees(repo)) {
    if (normal(tree.path) === normal(repo)) continue;
    try {
      const recorded = peekWorktreeState(root, tree.path);
      const found = recorded && pendingElsewhere(root, tree.path, recorded, session);
      if (!found) continue;
      const { state: other, evaluation: pending } = found;
      const place = `分支 ${displayText(tree.branch)}（${displayText(tree.path)}）`;
      const { pause } = other;
      const { selfReview } = pending;
      if (pause?.fingerprint === pending.checkFingerprint) { notes.push(() => tellOnce(state, payload, pause.at, `${place}${pauseNotice(pause)}`)); continue; }
      if (selfReview && pending.passed && !other.unconfirmed_paths) { notes.push(() => tellOnce(state, payload, selfReview.at, `${place}${selfReviewNotice(selfReview)}`)); continue; }
      const waiting = reviewsInProgress(other, pending);
      if (waiting.length) { notes.push(() => `${place}的 ${waiting.join("、")} review 進行中，任務未完成；不要宣告完成。`); continue; }
      if (finalCheckRunning(payload, pending)) { notes.push(() => `${place}的 final-check 執行中，任務未完成；不要宣告完成。`); continue; }
      open.push({
        item: "worktree",
        detail: `本對話在${place}仍有未完成的變更，目前 Hook 位於 ${displayText(repo)}。`,
        remedy: `請在該工作樹核對分支，完成審查與最後檢查。不要用其他工作樹的結果結案。需詢問使用者時執行 ${remedyCommand(root, "pause", '--cwd <該工作樹路徑> --reason "<理由>"')}`
      });
    } catch { /* A broken sibling state must not suppress this worktree's own checks. */ }
  }
  return { open, notes };
}

// What still keeps the change from being finished. The stop and a commit made before it are held to the same answer.
function judge(root: string, repo: string, state: WorktreeState): Evaluation {
  const evaluation = evaluate(root, repo, state);
  if (state.unconfirmed_paths) {
    evaluation.missing.unshift({
      item: "baseline", detail: baselineWarning(state.unconfirmed_paths),
      remedy: "請先確認哪些修改屬於本次工作，保留使用者的修改。記錄暫停並向使用者說明未驗證的範圍，重新開啟 session 後再繼續。"
    });
    evaluation.passed = false;
  }
  return evaluation;
}

const COMMIT_LOCK_WAIT_MS = 3000;
// Why the agent may not commit in this worktree yet, or undefined. Once committed, the changes leave the baseline and no
// review can be prepared for them, so this is the last moment to ask. Unlike the stop, which only ends a turn, a commit
// does not go ahead while a review or a final check is under way. A worktree no hook or command has recorded has nothing to
// judge by, and the commit that concludes a merge, squash, cherry-pick or revert holds what other branches brought in.
export function commitRefusal(payload: JsonObject, root: string, repo: string): string | undefined {
  if (!existsSync(statePath(root, repo))) return undefined;
  const evaluation = withWorktreeState(root, repo, (state) => {
    const found = judge(root, repo, state);
    return found.passed || state.pause?.fingerprint === found.checkFingerprint || isForeignSession(state, payload, false) ? undefined : found;
  }, { waitMs: COMMIT_LOCK_WAIT_MS });
  if (!evaluation) return undefined;
  if (["MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD"].some((ref) => git(repo, ["rev-parse", "-q", "--verify", ref]).status === 0)) return undefined;
  // A squash leaves a file and no ref.
  const squash = git(repo, ["rev-parse", "--git-path", "SQUASH_MSG"]);
  if (squash.status === 0 && existsSync(resolve(repo, squash.stdout.trim()))) return undefined;
  const here = worktreeRoot(hookCwd(payload));
  const branch = git(repo, ["branch", "--show-current"]).stdout.trim();
  return [
    `agent-workflow commit 前檢查：${branch ? `分支 ${displayText(branch)}` : "detached HEAD"}（${displayText(repo)}）${missingSummary(evaluation)}。commit 之後這些修改就無法再送審，先補齊下列項目：`,
    ...missingLines(evaluation),
    `使用者要求先 commit 未完成的修改，或這些是使用者自己的修改時，先單獨執行 ${remedyCommand(root, "pause", '--reason "<理由>"')}，再 commit。`,
    ...(here && normal(here) === normal(repo) ? [] : [`上列指令都加上 --cwd ${quoteArg(repo)}。`])
  ].join("\n");
}

// A session with an id that is missing from a non-empty, readable editor list did not edit the code that is unfinished.
// Every other case (listed, no list, a damaged list, no session id, Antigravity) keeps the blocking behaviour.
function isForeignSession(state: WorktreeState, payload: JsonObject, antigravity: boolean): boolean {
  const sessionId = hookSessionId(payload);
  const list = state.editor_sessions;
  if (antigravity || !sessionId || !Array.isArray(list) || !list.length || list.some((item) => typeof item !== "string")) return false;
  return !list.includes(sessionId) && !list.includes(ANY_SESSION);
}

// Claude lists the tasks still in flight in the Stop payload and resumes the turn when one ends; the other platforms send
// no such field, and nothing would resume them.
function runningTasks(payload: JsonObject, type: string): JsonObject[] {
  const tasks = payload.background_tasks;
  if (!Array.isArray(tasks)) return [];
  return tasks.filter((task): task is JsonObject => !!task && typeof task === "object" && !Array.isArray(task) && task.type === type && task.status === "running");
}

// A final check running in the background over a change whose review has passed: one started before that is refused at
// once, and a review missing now means the code changed under it, so its result will not count. The payload does not say
// which worktree it runs for; the turn resumes when it ends, and whatever is still open is held then.
function finalCheckRunning(payload: JsonObject, evaluation: Evaluation): boolean {
  return !evaluation.missingReviewRoles.length
    && runningTasks(payload, "shell").some((task) => /\bagent-workflow\S*\s+final-check\b/.test(String(task.command ?? "")));
}

const selfReviewNotice = (review: NonNullable<Evaluation["selfReview"]>): string =>
  `${review.corrected ? "review 後的修正由主對話自審，未再派 reviewer" : "自審，未經獨立 reviewer"}：${displayText(review.reason)}`;

function pauseNotice(pause: NonNullable<WorktreeState["pause"]>): string {
  return `已依暫停紀錄放行（程式再修改，或重新執行 review、final-check 後恢復檢查）：${displayText(pause.reason)}`;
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

// A new turn or edit alone is not progress. Count the same unresolved items across turns of one
// session. The separate busy counter has no evaluation while the state lock is held.
function nextBlock(payload: JsonObject, previous: WorktreeState["stop_blocks"] | JsonObject | undefined, evaluation?: Evaluation) {
  const session = hookSessionId(payload);
  const scope = session ? ["session", session] : ["turn", payload.turn_id];
  const signature = sha256(JSON.stringify([scope, evaluation?.missing.map((item) => [item.item, item.detail])]));
  const continuing = session || payload.stop_hook_active !== false;
  const count = continuing && previous?.signature === signature && typeof previous.count === "number" ? previous.count + 1 : 1;
  return { count, signature };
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
    // A cancellation must not wait on the very state lock that caused a timeout. Mark the
    // interrupted streak for the next reader without taking a new baseline.
    try {
      const repo = worktreeRoot(hookCwd(payload));
      if (repo && (existsSync(statePath(root, repo)) || existsSync(busyCounterPath(root, repo)))) {
        updateBusyCounter(root, repo, "cancel");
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
      const elsewhere = unfinishedElsewhere(root, worktree, state, payload);
      const release = (message?: string): Verdict => {
        const told = [...elsewhere.notes.map((note) => note()), message].filter((item): item is string => !!item);
        if (!antigravity) return { allow: true, notices: [...state.notices.splice(0), ...told] };
        state.notices.push(...told.map((item) => `上一次結束時：${item}`));
        return { allow: true, notices: [] };
      };
      const busy = busyCounterPath(root, worktree);
      let busyAt: string | undefined;
      if (existsSync(busy)) {
        // A delayed cleanup must interrupt the previous streak once, not on every retry.
        const observe = () => {
          try { busyAt = String(readJson(busy).at ?? "unknown"); } catch { busyAt = "unknown"; }
          if (state.busy_seen_at !== busyAt) state.stop_blocks = null;
        };
        try {
          withFileLock(`${busy}.lock`, () => {
            observe();
            rmSync(busy, { force: true });
            busyAt = undefined;
          }, { waitMs: 500 });
        } catch { if (busyAt === undefined) observe(); }
      }
      state.busy_seen_at = busyAt;
      const evaluation = judge(root, worktree, state);
      resolveShellProbe(state, evaluation.checkFingerprint);
      // Before the pause is read: a session that is not the editor must not be told the editor's reason.
      const mismatch = elsewhere.open.length > 0;
      const foreign = isForeignSession(state, payload, antigravity);
      const session = hookSessionId(payload);
      const privateLaunch = mismatch && !(session && Array.isArray(state.editor_sessions) && state.editor_sessions.includes(session));
      const pause = !privateLaunch && state.pause?.fingerprint === evaluation.checkFingerprint ? state.pause : null;
      if (mismatch) {
        // Only what is open elsewhere is told when this worktree is not the session's own work, or is paused.
        if (privateLaunch || pause) {
          evaluation.missing = [];
          evaluation.missingReviewRoles = [];
          evaluation.code = [];
        }
        evaluation.missing.unshift(...elsewhere.open);
        evaluation.passed = false;
      } else if (!evaluation.passed && foreign) return release("agent-workflow stop-check：這個 session 未修改程式，工作樹的未完成變更由修改的 session 負責，已放行。");
      if (!privateLaunch) state.pause = evaluation.passed ? null : pause;
      if (evaluation.passed) {
        state.stop_blocks = null;
        if (evaluation.code.length) rebaseline(root, worktree, state, "condition-a");
        const { selfReview } = evaluation;
        return release(selfReview && `agent-workflow：${selfReviewNotice(selfReview)}`);
      }
      if (pause && !mismatch) { state.stop_blocks = null; return release(tellOnce(state, payload, pause.at, pauseNotice(pause))); }
      // A reviewer still working is not a skipped review: ending the turn to wait for it is let through without counting,
      // since a held stop cannot make the reviewer finish sooner.
      const waiting = mismatch ? [] : reviewsInProgress(state, evaluation);
      if (waiting.length) {
        state.stop_blocks = null;
        return release(`agent-workflow stop-check：${waiting.join("、")} review 進行中（${state.prepared!.at} prepare），結果記錄前任務未完成。reviewer 回報後記錄結果，review 全部通過後執行 final-check 再做結束回報；不要宣告完成。`);
      }
      if (!mismatch && finalCheckRunning(payload, evaluation)) {
        state.stop_blocks = null;
        return release("agent-workflow stop-check：final-check 執行中，任務未完成，已先放行。結束後確認結果再做結束回報；不要宣告完成。");
      }
      // A subagent still working keeps changing the code, so no record made now would hold; Claude resumes the turn when it ends.
      const running = runningTasks(payload, "subagent").length;
      if (running) {
        state.stop_blocks = null;
        return release(`agent-workflow stop-check：${running} 個背景 subagent 執行中，任務未完成，已先放行。完成後繼續檢查與 review；不要宣告完成。`);
      }
      const block = nextBlock(payload, state.stop_blocks, evaluation);
      const { count } = block;
      if (count > MAX_CONSECUTIVE_BLOCKS) {
        state.stop_blocks = null;
        const message = [`agent-workflow stop-check：${REPORTED}`, ...missingLines(evaluation, false)].join("\n");
        return privateLaunch ? { allow: true, notices: [message] } : release(message);
      }
      state.stop_blocks = block;
      return { allow: false, notices: privateLaunch ? [] : state.notices.splice(0), evaluation, count };
    }, { waitMs: HOOK_LOCK_WAIT_MS });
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

// A timeout interrupts the normal streak. Keep a zero-count marker after cancellation or
// handoff until the main state can be locked again. Concurrent timeouts share this short lock.
function updateBusyCounter(root: string, repo: string, action: JsonObject | "cancel"): number {
  const file = busyCounterPath(root, repo);
  return withFileLock(`${file}.lock`, () => {
    let previous: JsonObject | undefined;
    try { previous = readJson(file); } catch { /* No usable counter. */ }
    try {
      // A successful read of the worktree state breaks the busy streak even if cleanup failed.
      if (previous?.at && peekWorktreeState(root, repo)?.busy_seen_at === previous.at) previous = undefined;
    } catch { /* An unreadable main state does not invalidate the separate counter. */ }
    const block = action === "cancel" ? { count: 0 } : nextBlock(action, previous);
    writeJson(file, { ...(block.count > MAX_CONSECUTIVE_BLOCKS ? { count: 0 } : block), at: now() });
    return block.count;
  }, { waitMs: 500 });
}

function busyBlock(payload: JsonObject, root: string, repo: string, antigravity: boolean, error: LockBusyError, allow: (messages?: string[]) => void): void {
  let count: number;
  try { count = updateBusyCounter(root, repo, payload); }
  catch {
    allow([`agent-workflow stop-check：${lockBusyMessage(error)}，無法記錄連續次數。工作未完成，請回報問題並轉人工處理。`]);
    return;
  }
  const problem = `agent-workflow stop-check：${lockBusyMessage(error)}，無法確認變更是否完成檢查與 review。`;
  if (count > MAX_CONSECUTIVE_BLOCKS) {
    allow([`${problem}${REPORTED}`]);
    return;
  }
  output({
    decision: antigravity ? "continue" : "block",
    reason: [problem, count === MAX_CONSECUTIVE_BLOCKS ? HANDOFF :
      `等占用的程序結束後再試。（連續第 ${count} 次擋下，第 ${MAX_CONSECUTIVE_BLOCKS} 次轉人工處理。）`].join("\n")
  });
}

function blockReason(root: string, repo: string, evaluation: Evaluation, notices: string[], count: number): string {
  const branch = git(repo, ["branch", "--show-current"]).stdout.trim();
  const lines = [`agent-workflow stop-check：${branch ? `分支 ${displayText(branch)}，` : ""}${missingSummary(evaluation)}`];
  if (evaluation.missingReviewRoles.length) {
    const changed = [...evaluation.code, ...evaluation.docs].map((change) => change.path);
    lines.push(`相對基準改了程式（程式 ${evaluation.code.length} 個、文件 ${evaluation.docs.length} 個：${listed(changed, 3)}）`);
  } else if (evaluation.code.length) {
    lines.push(evaluation.selfReview ? "已記錄略過審查" : evaluation.securityReviewRequired ? "Code Review、Security Review 已通過" : "Code Review 已通過");
  }
  // The last block must request the report itself: Antigravity cannot show a message on release.
  if (count === MAX_CONSECUTIVE_BLOCKS) return [...lines, ...missingLines(evaluation, false), ...notices, HANDOFF].join("\n");
  return [
    ...lines,
    ...missingLines(evaluation),
    ...(evaluation.missing.every(item => item.item === "worktree") ? [] : [`需詢問使用者時先執行 ${remedyCommand(root, "pause", '--reason "<理由>"')} 並說明原因。`]),
    `（連續第 ${count} 次擋下，問題未變則第 ${MAX_CONSECUTIVE_BLOCKS} 次轉人工處理。）`,
    ...notices
  ].join("\n");
}
