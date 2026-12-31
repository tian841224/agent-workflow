// v8 CLI records for the stop hook: final-check, review-mark and pause. Each one locates the worktree
// from --cwd and computes fingerprints itself; no fingerprint is ever taken from input.
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { flag, git, inClaudeSession, now, option, output, readText, runShell, safeToOpen, sha256, stateRoot, writeAtomic, type JsonObject, type OptionValue } from "./core.js";
import { BriefContext, ScopeFile, buildRoleRun, countLevels, namesOpenLevel, readChecklist } from "./review-brief.js";
import { ciOnlyFiles } from "./test-plan.js";
import { USAGE_CARRY, USAGE_CARRY_RESULT, USAGE_FAIL, USAGE_FAIL_SECURITY, USAGE_FINAL, USAGE_PREPARE, USAGE_RECONFIRMED, USAGE_RESULT, USAGE_SKIP } from "./usage.js";
import {
  Change, DELETED, Evaluation, WorktreeState, MAX_FAILED_ROUNDS, PRIOR_SECURITY_REVIEW, ReviewEntry, ReviewEvidence, ReviewResult, ReviewRole, SecurityAnswer, baselineCopies, blobDirectory, blobPath, awaitingReview, captureBlobs, carryCodeBlock, changedSinceReview, classify, codeSettlement, currentReviews, displayText, evaluate, failedAt, failedRounds, failedVersions, FailedRound, fixSteps, newlyReviewed, passedOver, prepareHint, programUnchanged, protectedPath, REMIND_ROUNDS, redesignDue, redesignNotice, relatedDocs, remedyCommand, reviewsOf, securitySettled, specBody, specUnreviewed, withSelfReview, workflowDirectory, withWorktreeState, worktreeKey, worktreeRoot
} from "./worktree-state.js";

type Options = Map<string, OptionValue>;

function context(values: Options): { root: string; cwd: string; repo: string | undefined } {
  // git reports the worktree root as a real path, so cwd has to be one too (symlinks, Windows 8.3 short names);
  // otherwise relative(repo, cwd) escapes the root and the recorded cwd differs per spelling.
  const given = resolve(option(values, "cwd", process.cwd()));
  let cwd = given;
  try { cwd = realpathSync.native(given); } catch { /* a missing directory is reported as not inside a work tree */ }
  return { root: option(values, "state-root", stateRoot()), cwd, repo: worktreeRoot(cwd) };
}

function refuse(message: string, details: JsonObject = {}): number {
  output({ valid: false, errors: [message], ...details });
  return 1;
}

// A refusal for a wrong argument ends with one line showing the right way to call it.
function refuseUsage(message: string, usage: string): number {
  return refuse(`${message}\n用法範例：${usage}`);
}

const LIST_LIMIT = 20;

// The failed versions an answer asks the agent to judge, from the version on that starts asking.
const roundsToJudge = (state: WorktreeState): { failed_rounds?: FailedRound[] } => failedVersions(state) >= REMIND_ROUNDS ? { failed_rounds: failedRounds(state) } : {};

// Paths whose content differs between two evaluations against the same baseline.
function rewritten(before: Change[], after: Change[]): string[] {
  const then = new Map(before.map((change) => [change.path, change.digest]));
  const current = new Map(after.map((change) => [change.path, change.digest]));
  return [...new Set([...then.keys(), ...current.keys()])].filter((path) => then.get(path) !== current.get(path)).sort();
}

// The last check before the work is handed back. The agent names the commands, at the scope the testing skill sets for the
// whole change (choosing them takes reading the project, see test-plan.ts); the system runs them itself, through the platform shell
// from the repository root, once the review has passed, and records the result against the code, so a pass is evidence it
// produced rather than the agent's word. The commands are settled first, so a call without one is told so before any review
// is asked for. The whole plan is printed before the first command, so the person watching sees what is about to run with
// their rights. One short lock reads the evaluation, confirms the review has passed and takes the change list; the code and
// document fingerprints are taken again after the run: a result is recorded only when both agree, because a run that
// rewrote the code (a formatter, a generator) or a document checked something other than what is left behind. A
// refused result names the rewritten paths, since a file every run rewrites keeps it from ever counting.
export function finalCheck(values: Options): number {
  const { root, cwd, repo } = context(values);
  if (!repo) return refuse(`final-check: ${cwd} is not inside a git work tree`);
  const given = values.get("command");
  const declared = (Array.isArray(given) ? given : [given]).map((command) => (typeof command === "string" ? command.trim() : ""));
  if (given === undefined || declared.some((command) => !command)) return refuseUsage("final-check: 用 --command 給要執行的指令，每個都不能是空的；範圍依 testing skill 選擇，多個指令就重複 --command，依序執行", USAGE_FINAL);
  const reviewMissing = (missing: string[], state: WorktreeState): string => `final-check: review 還沒有全部通過，缺少：${missing.join("、")}。final-check 只在 review 通過後執行；${prepareHint(root, state)} 取得 brief 並完成 review 後再執行（修正後要先做 delta review）`;
  // The baseline has to exist before the commands run, or their own effects would become the baseline.
  const start = withWorktreeState(root, repo, (state): { refused: string; rounds: JsonObject } | { ciFiles: string[]; before: Change[] } => {
    const evaluation = evaluate(root, repo, state);
    if (evaluation.missingReviewRoles.length) return redesignDue(state) ? { refused: `final-check: ${redesignNotice(root, state, evaluation.reviewFingerprint)}`, rounds: roundsToJudge(state) }
      : { refused: reviewMissing(evaluation.missingReviewRoles, state), rounds: {} };
    state.pause = null;
    return { ciFiles: ciOnlyFiles(evaluation.code.map((change) => change.path)), before: [...evaluation.code, ...evaluation.docs] };
  });
  if ("refused" in start) return refuse(start.refused, start.rounds);
  const { ciFiles, before } = start;
  const commands: { command: string; exit_code: number }[] = [];
  const errors: string[] = [];
  process.stderr.write([
    `final-check 計畫：在 ${displayText(repo)} 依序執行 ${declared.length} 個指令`,
    ...declared.map((command, index) => `  [${index + 1}/${declared.length}] ${displayText(command)}`),
    ""
  ].join("\n"));
  for (const [index, command] of declared.entries()) {
    process.stderr.write(`final-check [${index + 1}/${declared.length}] ${displayText(command)}\n`);
    const result = runShell(command, repo, { root, inherit: true });
    const exitCode = result.status ?? 1;
    commands.push({ command, exit_code: exitCode });
    if (result.error) errors.push(result.error.message);
    if (exitCode !== 0 || result.error) break;
  }
  const passed = commands.every((entry) => entry.exit_code === 0) && !errors.length;
  const recorded = withWorktreeState(root, repo, (state) => {
    const evaluation = evaluate(root, repo, state);
    const fingerprint = evaluation.checkFingerprint;
    const changed = rewritten(before, [...evaluation.code, ...evaluation.docs]);
    const guidance = !passed && state.reviews.some((record) => record.kind === "review") ? { ...roundsToJudge(state), next: fixSteps(root, state, evaluation) } : {};
    if (changed.length) return { fingerprint, stable: false, changed, guidance };
    state.final_check = { fingerprint, passed, commands, ci_only_files: ciFiles, at: now() };
    return { fingerprint, stable: true, changed, guidance };
  });
  const listed = `${recorded.changed.slice(0, LIST_LIMIT).map(displayText).join(", ")}${recorded.changed.length > LIST_LIMIT ? ` and ${recorded.changed.length - LIST_LIMIT} more` : ""}`;
  if (!recorded.stable) errors.push(`final-check: 執行期間程式被改寫，這次結果不記錄。文件被改寫也算（結果只在執行前後的工作樹相同時記錄）。執行期間被改寫的檔案：${listed}。formatter 或 generator 再執行一次同樣的指令就會穩定；若符合略過審查條件且改寫只動空白、換行、引號或 import 排序，可用 ${remedyCommand(root, "review-mark", "--skip-reason \"<理由>\"")} 記錄，改到邏輯（例如 lint --fix）時先做 delta review；每次執行都會改寫的產出檔（coverage、junit 報告、log）永遠不會穩定，要加進 .gitignore，或告知使用者`);
  output({ valid: passed && recorded.stable, passed, recorded: recorded.stable, fingerprint: recorded.fingerprint, commands, ci_only_files: ciFiles, ...(errors.length ? { errors } : {}), ...recorded.guidance });
  if (passed && recorded.stable) return 0;
  return commands.find((entry) => entry.exit_code !== 0)?.exit_code || 1;
}

type FileEntry = ScopeFile;

// Told before the reviewers are dispatched, so a fix the user turns down costs no review.
function scopeCheck(root: string, added: string[]): string {
  const listed = `${added.slice(0, LIST_LIMIT).map(displayText).join("、")}${added.length > LIST_LIMIT ? " 等" : ""}`;
  return `有 ${added.length} 個產品檔先前各輪都沒審過：${listed}。規格 Scope 已涵蓋時照常派 reviewer。有改到 Scope 以外的功能或共用模組，而使用者還沒同意時，先不派工，執行 ${remedyCommand(root, "pause", '--reason "<超出範圍的修正與待決定的選項>"')} 後依 review 的「詢問使用者」單獨詢問使用者`;
}

const DIFF_HINT = "patch 只有檔名時在 base_dir 下。base／since 為 absent 表示當時不存在，unavailable／HEAD 表示無副本，請核對現有檔案。";
const SPEC_HELP = "--spec <檔案或文字>：目前完整的需求、規格與具體例子，不能只寫路徑與章節；同一個基準下第一次 --prepare 必須帶，之後沿用，規格有改或更新 UI 驗證紀錄才重送";
const MAX_PATCH_BYTES = 128 * 1024;
const portable = (path: string): string => path.replaceAll("\\", "/");

function formatFileDiff(raw: string, safePath: string, leftIsEmpty: boolean, rightIsEmpty: boolean): string {
  const lines = raw.split(/\r?\n/);
  const out: string[] = [];
  let inHeader = true;
  for (const line of lines) {
    if (inHeader) {
      if (line.startsWith("@@")) {
        inHeader = false;
        out.push(line);
      } else if (line.startsWith("diff --git ")) {
        out.push(`diff --git a/${safePath} b/${safePath}`);
      } else if (line.startsWith("--- ")) {
        out.push(leftIsEmpty ? "--- /dev/null" : `--- a/${safePath}`);
      } else if (line.startsWith("+++ ")) {
        out.push(rightIsEmpty ? "+++ /dev/null" : `+++ b/${safePath}`);
      } else if (line.startsWith("Binary files ")) {
        out.push(`Binary files ${leftIsEmpty ? "/dev/null" : `a/${safePath}`} and ${rightIsEmpty ? "/dev/null" : `b/${safePath}`} differ`);
      } else if (leftIsEmpty && line.startsWith("index ")) {
        out.push("new file mode 100644");
        out.push(line);
      } else if (rightIsEmpty && line.startsWith("index ")) {
        out.push("deleted file mode 100644");
        out.push(line);
      } else {
        out.push(line);
      }
    } else {
      out.push(line);
    }
  }
  const joined = out.join("\n").trimEnd();
  return joined ? `${joined}\n` : "";
}

function patchFileName(fp12: string, role: ReviewRole): string {
  return `review-${fp12}-${role}.patch`;
}

function buildReviewPatch(root: string, repo: string, fp12: string, role: ReviewRole, files: ScopeFile[]): string | undefined {
  if (!files.length) return undefined;
  const blobs = blobDirectory(root, repo);
  mkdirSync(blobs, { recursive: true });
  for (const name of readdirSync(blobs)) {
    if (/^review-[0-9a-f]{12}-(?:code|security)\.patch$/.test(name) && !name.startsWith(`review-${fp12}-`)) {
      rmSync(join(blobs, name), { force: true });
    }
  }
  const patchPath = join(blobs, patchFileName(fp12, role));
  const tempDir = mkdtempSync(join(tmpdir(), "agent-workflow-patch-"));
  const emptyFile = join(tempDir, "empty");
  writeFileSync(emptyFile, "");
  let body = "";
  try {
    for (const file of files) {
      const ref = file.since ?? file.base;
      const safePath = displayText(file.path);
      const appendIfFits = (chunk: string, fallbackNote: string): void => {
        if (Buffer.byteLength(body, "utf8") + Buffer.byteLength(chunk, "utf8") <= MAX_PATCH_BYTES) {
          body += chunk;
        } else if (Buffer.byteLength(body, "utf8") + Buffer.byteLength(fallbackNote, "utf8") <= MAX_PATCH_BYTES + 512) {
          body += fallbackNote;
        }
      };
      if (ref === "unavailable" || ref === "HEAD") {
        appendIfFits(`# ${safePath}: 無法產生 diff（${ref}），請直接讀目前檔案\n`, "");
        continue;
      }
      const leftIsEmpty = ref === "absent";
      const leftPath = leftIsEmpty ? emptyFile : ref;
      if (!leftIsEmpty && !existsSync(leftPath)) {
        appendIfFits(`# ${safePath}: 找不到比對副本，請直接讀目前檔案\n`, "");
        continue;
      }
      const rightAbs = safeToOpen(repo, file.path) ?? join(tempDir, "missing");
      let rightIsEmpty = false;
      let rightIsSymlink = false;
      try {
        const st = lstatSync(rightAbs);
        rightIsSymlink = st.isSymbolicLink();
        rightIsEmpty = !rightIsSymlink && !st.isFile();
      } catch { rightIsEmpty = true; }
      if (rightIsSymlink) {
        appendIfFits(`# ${safePath}: 符號連結不產生 diff，請直接檢查目標或 git 狀態\n`, "");
        continue;
      }
      if (leftIsEmpty && rightIsEmpty) continue;
      const result = spawnSync("git", ["diff", "--no-index", "--no-color", "--no-ext-diff", "--", leftPath, rightIsEmpty ? emptyFile : rightAbs], {
        cwd: repo, encoding: "utf8", maxBuffer: 2 * 1024 * 1024, windowsHide: true
      });
      if (result.error || (result.status !== 0 && result.status !== 1)) {
        appendIfFits(`# ${safePath}: 無法產生 diff，請以 base/since 副本與目前檔案比對\n`, "");
        continue;
      }
      if (!result.stdout) continue;
      const formatted = formatFileDiff(result.stdout, safePath, leftIsEmpty, rightIsEmpty);
      if (!formatted) continue;
      appendIfFits(formatted, `# ${safePath}: diff 超過大小上限，略過；請以 base/since 副本與目前檔案比對\n`);
    }
  } finally {
    rmSync(tempDir, { recursive: true, force: true });
  }
  if (!body.trim()) return undefined;
  writeAtomic(patchPath, body);
  return portable(patchPath);
}

// Only a missing file needs the path/text heuristic. A drive prefix can include a colon, and explicit paths can contain spaces.
const MISSING_SPEC_PATH = /^(?:[^\s，。；：、！？「」『』,:;!?]+|(?:[A-Za-z]:[\\/]|\.{1,2}[\\/]|[\\/])[^\r\n，。；：、！？「」『』,:;!?]+)\.(?:md|txt)$/i;
function specText(cwd: string, value: string): { text: string } | { error: string } {
  const trimmed = value.trim();
  const path = resolve(cwd, trimmed);
  try {
    if (existsSync(path) && statSync(path).isFile()) return { text: readText(path) };
  } catch {
    // Treating the filename as new spec text would invalidate earlier reviews.
    return { error: `無法讀取檔案 ${displayText(portable(path))}` };
  }
  return MISSING_SPEC_PATH.test(trimmed) ? { error: `找不到檔案 ${displayText(portable(path))}` } : { text: value };
}

// A new spec can produce a different brief for the same worktree fingerprint.
function briefPath(root: string, repo: string, text: string): string {
  return join(blobDirectory(root, repo), `review-${sha256(text)}.brief.md`);
}

function deliverBrief(mode: string, root: string, repo: string, role: ReviewRole, text: string): JsonObject {
  const id = text.slice(0, text.indexOf("\n"));
  if (mode === "hook") return { role, id, delivery: "hook" };
  if (mode === "file") {
    const path = portable(briefPath(root, repo, text));
    // Codex reviewers cannot quote paths. Fall back to inline delivery if the file cannot be handed off.
    if (/^[\p{L}\p{N}_./:+-]+$/u.test(path)) {
      try {
        mkdirSync(blobDirectory(root, repo), { recursive: true });
        if (!existsSync(path)) writeFileSync(path, text, { flag: "wx", mode: 0o600 });
        if (lstatSync(path).isFile() && readText(path) === text) return { role, id, path };
      } catch { /* The stored brief is still available. */ }
    }
  }
  return { role, text };
}

function carryCodeHint(root: string, state: WorktreeState, evaluation: Evaluation): string {
  return redesignDue(state) || carryCodeBlock(state, evaluation) ? ""
    : `；只改漏洞本身時，改用 ${remedyCommand(root, "review-mark", '--prepare --role security --carry-code "<理由>"')} 派 security-reviewer`;
}

// A security review waits for a settled code review, or goes out beside the code review of the same version (whose brief is
// prepared first): for the first version when the spec already names a security boundary, later when a fix concerns both.
// A fix the main agent judges to be about the vulnerability alone goes to the security reviewer with the passed code review
// carried over.
function securityPrepareRefusal(root: string, state: WorktreeState, evaluation: Evaluation, carryCode: boolean): string | undefined {
  const prepareCode = remedyCommand(root, "review-mark", "--prepare");
  const both = `先後執行 ${prepareCode} 與 ${remedyCommand(root, "review-mark", "--prepare --role security")}，再同時派兩個 reviewer`;
  const reviewed = currentReviews(state, "security").length > 0;
  const fingerprint = evaluation.reviewFingerprint;
  if (!carryCode) {
    if (evaluation.codeSettled || awaitingReview(state, "code", fingerprint) || (reviewed && state.prepared?.fingerprint === fingerprint && !state.prepared.baseline_rebuilt && state.prepared.roles?.code)) return undefined;
    const next = reviewed ? `${both}${carryCodeHint(root, state, evaluation)}` : `規格已標明碰到資安邊界時${both}；否則先完成 code review，再 --prepare --role security`;
    return `review-mark --prepare --role security: code review 還沒有通過，目前的版本也沒有準備中的 code review。${next}`;
  }
  const block = carryCodeBlock(state, evaluation);
  if (!block) return undefined;
  if (block === "first") return "review-mark --carry-code: 只用於 security review 之後的修正；第一次與規格改變後的第一次 security review 改用不帶 --carry-code 的 --prepare --role security";
  if (block === "unanswered") return `review-mark --carry-code: 準備過的 code review 還沒有記錄結果，不能沿用先前的審查；${awaitingReview(state, "code", fingerprint) ? "等它的結果，security 改用不帶 --carry-code 的 --prepare --role security" : both}`;
  if (block === "failed") return `review-mark --carry-code: 最近一次審查時 code review 沒有通過，不能沿用；先做 code review：${prepareCode}`;
  return `review-mark --carry-code: ${displayText(block.path)} 有變更，不能沿用 code review；${both}`;
}

// A self review that would leave the code review open is refused, instead of being recorded and found wanting by the final check.
// So is one that would pass over a reviewer still at work.
function selfReviewRefusal(root: string, state: WorktreeState, evaluation: Evaluation, unchanged: boolean): string | undefined {
  const fingerprint = evaluation.reviewFingerprint;
  const recorded = withSelfReview(state, fingerprint, unchanged);
  const waiting = passedOver(state, recorded, fingerprint);
  if (!waiting && codeSettlement(recorded, fingerprint)) return undefined;
  const carryHint = carryCodeHint(root, state, evaluation);
  if (waiting) {
    const security = remedyCommand(root, "review-mark", "--prepare --role security");
    const ways = waiting === "security" ? ` 與 ${security}` : evaluation.securityReviewRequired ? `，碰到資安邊界時再執行 ${security}` : "";
    return `review-mark --skip-reason：${waiting}-reviewer 的結果還沒有記錄，不能以自審代替。等它回報後先記錄再修正；程式或文件已經改過就重新準備並派 reviewer：${remedyCommand(root, "review-mark", "--prepare")}${ways}${carryHint}`;
  }
  return `review-mark --skip-reason：這次不能自審。規格改變後還沒有重新審查，security-reviewer 判斷需要一般審查，或涉及資安邊界而 code review 或 security review 沒有通過（後者只有純文件與測試的修正能自審）。請執行 ${remedyCommand(root, "review-mark", "--prepare")} 派 code-reviewer${carryHint}`;
}

// --prepare lists what the reviewer must read and remembers the full fingerprint it listed; a later
// --result is refused unless the worktree still matches it, so a pass cannot cover code or documents
// the reviewer never saw. Round 1 and the first round under a changed spec list every change against the baseline; the
// others list only what changed since the last review of that role. It builds the brief (review-brief.ts) from the stored spec and keeps
// it in the state, where the Claude hooks find it. When a security brief may be prepared is securityPrepareRefusal's call.
// base/since name the comparison point: "absent", a content-copy path, "unavailable" when the file was too
// large to copy, or "HEAD" when a file clean at baseline has no readable blob (a submodule, a failed git).
// The baseline commit equals HEAD here: withWorktreeState reconciles a moved HEAD before the callback runs.
// The state lock is held for the fingerprint and the file lists only; the related-document search walks the
// repository, so it runs between two short locks.
function prepareReview(values: Options, root: string, cwd: string, repo: string, role: ReviewRole, carry: string | undefined): number {
  let spec: string | undefined;
  if (values.has("spec")) {
    const given = specText(cwd, option(values, "spec"));
    if ("error" in given) return refuseUsage(`review-mark --prepare: --spec ${given.error}，原規格與審查紀錄不變；${SPEC_HELP}`, USAGE_PREPARE);
    spec = given.text;
    if (!specBody(spec)) return refuseUsage(`review-mark --prepare: --spec 是空的，或除了 UI 驗證紀錄沒有其他內容；${SPEC_HELP}`, USAGE_PREPARE);
  }
  const reconfirmed = values.has("reconfirmed") ? option(values, "reconfirmed").trim() : undefined;
  if (reconfirmed !== undefined && (!reconfirmed || spec === undefined)) return refuseUsage("review-mark --reconfirmed: 寫明使用者的決定，並以 --spec 附上寫入決定的完整規格", USAGE_RECONFIRMED);
  const directory = workflowDirectory(root, repo);
  const first = withWorktreeState(root, repo, (state) => {
    if (spec === undefined && !state.review_spec) return `review-mark --prepare 缺少 --spec：這個基準下還沒有需求與規格。${SPEC_HELP}\n用法範例：${USAGE_PREPARE}`;
    const kept = state.review_spec;
    const changed = spec !== undefined && kept !== undefined && specBody(spec) !== specBody(kept.text);
    const evaluation = evaluate(root, repo, state);
    if (reconfirmed === undefined && redesignDue(state)) return `review-mark --prepare: ${redesignNotice(root, state, evaluation.reviewFingerprint)}`;
    if (reconfirmed !== undefined && failedVersions(state) < REMIND_ROUNDS) return `review-mark --reconfirmed: 上次重新確認之後還沒有 ${REMIND_ROUNDS} 個版本未通過，不需要；拿掉這個選項再執行`;
    if (reconfirmed !== undefined && !changed) return `review-mark --reconfirmed: --spec 和目前的規格相同（UI 驗證紀錄與行尾空白不算）；把使用者的決定寫入規格再送審。未滿 ${MAX_FAILED_ROUNDS} 個版本而沿用現有設計時，拿掉這個選項`;
    if (role === "security" && changed) return `review-mark --prepare --role security: --spec 和目前的規格不同。規格改變後全部重審，先以 ${remedyCommand(root, "review-mark", "--prepare --spec <規格檔或文字>")} 準備 code review，再執行不帶 --spec 的 --prepare --role security；原規格與審查紀錄不變`;
    const refusal = role === "security" ? securityPrepareRefusal(root, state, evaluation, carry !== undefined) : undefined;
    if (refusal) return refusal;
    const changes = [...(kept?.changes ?? []), ...(changed ? [state.reviews.length] : [])];
    if (spec !== undefined) state.review_spec = { text: spec, at: now(), ...(changes.length ? { changes } : {}) };
    if (reconfirmed !== undefined) state.reconfirmed = { text: reconfirmed, at: now() };
    state.pause = null;
    // Briefs made before the baseline was rebuilt answer for a scope that is gone, also when the fingerprint comes out the same.
    const previous = state.prepared?.baseline_rebuilt ? null : state.prepared;
    const preparedAt = now();
    state.prepared = { fingerprint: evaluation.reviewFingerprint, at: preparedAt };
    const reviewed = [...evaluation.code, ...evaluation.docs].sort((left, right) => left.path.localeCompare(right.path));
    const copy = (digest: string): string => digest === DELETED ? "absent" : portable(blobPath(root, repo, digest) ?? "unavailable");
    const own = currentReviews(state, role);
    // A security review that carried the code review over stands for one here too, so the next code review starts after it.
    const carriedOver = role === "code" ? currentReviews(state, "security").filter((record) => record.carried_code?.needed === "no") : [];
    const last = state.reviews.filter((record): record is ReviewEntry => record.kind === "review" && (own.includes(record) || carriedOver.includes(record))).at(-1);
    // Files clean at baseline have no recorded copy; their baseline content comes from the commit, one git call for all of them.
    const cleanPaths = [...new Set([...reviewed.map((change) => change.path), ...Object.keys(last?.file_digests ?? {})])].filter((path) => state.baseline.file_digests[path] === undefined);
    const committed = baselineCopies(root, repo, state.baseline.head_sha, cleanPaths);
    const baseOf = (path: string, status: string): string => {
      const digest = state.baseline.file_digests[path];
      return digest === undefined ? (status === "added" ? "absent" : portable(committed.get(path) ?? "HEAD")) : copy(digest);
    };
    let files: FileEntry[];
    if (!last) files = reviewed.map((change) => ({ path: change.path, class: change.class, status: change.status, base: baseOf(change.path, change.status) }));
    else {
      const current = new Map(reviewed.map((change) => [change.path, change]));
      const paths = [...new Set([...current.keys(), ...Object.keys(last.file_digests)])].sort();
      files = paths.flatMap((path): FileEntry[] => {
        const change = current.get(path);
        const then = last.file_digests[path];
        if (change?.digest === then) return [];
        const fileClass = change?.class ?? classify(repo, path);
        if (fileClass === "other") return [];
        const status = change?.status ?? "reverted";
        return [{ path, class: fileClass, status, base: baseOf(path, change?.status ?? "modified"), since: then === undefined ? baseOf(path, status) : copy(then) }];
      });
    }
    return {
      fingerprint: evaluation.reviewFingerprint,
      preparedAt,
      previous: previous && { fingerprint: previous.fingerprint, roles: previous.roles },
      spec: state.review_spec!.text,
      respecified: changed,
      spec_changed: specUnreviewed(state, role),
      base_commit: state.baseline.head_sha,
      files,
      scope_paths: new Set(reviewed.map((change) => change.path)),
      round: reviewsOf(state, role).length + 1,
      scope: last ? "delta" as const : "full" as const,
      // Only a round that failed leaves something to carry; the pass of an earlier round has nothing to fix.
      lastFail: own.at(-1)?.result === "fail" ? own.at(-1)!.summary : undefined,
      added: newlyReviewed(state, evaluation),
      lookup_paths: [...new Set([...evaluation.code.map((change) => change.path), ...files.filter(file => file.class === "code").map(file => file.path)])]
    };
  });
  if (typeof first === "string") return refuse(first);
  const checklist = readChecklist(role, directory);
  const fp12 = first.fingerprint.slice(0, 12);
  const patch = buildReviewPatch(root, repo, fp12, role, first.files);
  const expand = first.scope === "delta" ? new Set(first.files.map(file => file.path)) : undefined;
  const brief: BriefContext = {
    role, fp12, spec: first.spec, base_commit: first.base_commit, round: first.round, scope: first.scope, diff_hint: DIFF_HINT, risk_checklist: displayText(portable(resolve(directory, "risk-checklist.md"))),
    ...(patch ? { patch } : {}),
    files: first.files, docs: relatedDocs(repo, first.lookup_paths, expand).filter((doc) => !first.scope_paths.has(doc.path)), checklist: checklist.checklist, ...(checklist.missing ? { checklist_missing: checklist.missing } : {}),
    ...(first.spec_changed ? { spec_changed: true as const } : {}),
    ...(first.lastFail === undefined ? {} : { previous: first.lastFail }),
    ...(carry === undefined ? {} : { carried_code: true as const })
  };
  const built = buildRoleRun(brief);
  const kept = withWorktreeState(root, repo, (state) => {
    // A prepare that ran in between owns the state; this one's brief is stale.
    if (!state.prepared || state.prepared.baseline_rebuilt || state.prepared.at !== first.preparedAt || state.prepared.fingerprint !== first.fingerprint) return;
    const old = !first.respecified && first.previous?.fingerprint === first.fingerprint ? first.previous.roles ?? {} : {};
    // The same prepare repeated keeps what the hook read from the reviewer's reply; the other role's brief of the same code
    // stays too, unless it was written for an earlier spec.
    const run = { ...(old[role]?.text === built.text ? old[role]! : built), prepared_at: first.preparedAt, ...(carry === undefined ? {} : { carry_code: carry }) };
    state.prepared.roles = { ...old, [role]: run };
    state.review_prepared_at = { ...state.review_prepared_at, [role]: first.preparedAt };
    const previous = first.previous?.roles?.[role];
    if (previous && previous.text !== run.text) rmSync(briefPath(root, repo, previous.text), { force: true });
    return deliverBrief(option(values, "brief-output"), root, repo, role, run.text);
  });
  if (!kept) return refuse("review-mark: 基準或準備中的審查已變動，請重新 --prepare");
  output({
    valid: true,
    round: first.round,
    scope: first.scope,
    ...(first.spec_changed ? { spec_changed: true } : {}),
    base_commit: first.base_commit,
    briefs: [kept],
    ...(first.added.length ? { next: scopeCheck(root, first.added) } : {})
  });
  return 0;
}

// One line per recorded review, kept when the worktree state starts over, so rounds and findings can be counted later.
// Nothing reads it back, so a line that cannot be written is reported and changes no result.
function appendHistory(root: string, repo: string, entry: JsonObject): string | undefined {
  const probe = git(repo, ["rev-parse", "--git-common-dir", "--abbrev-ref", "HEAD"]);
  const [common, branch] = probe.stdout.split(/\r?\n/);
  const shared = resolve(repo, common || ".git");
  try {
    const directory = join(root, "review-history");
    mkdirSync(directory, { recursive: true });
    const line = { at: now(), project: basename(shared) === ".git" ? dirname(shared) : shared, worktree: repo, branch: probe.status === 0 ? branch : "", ...entry };
    appendFileSync(join(directory, `${worktreeKey(repo)}.jsonl`), `${JSON.stringify(line)}\n`, { mode: 0o600 });
  } catch (error) { return `審查紀錄檔無法寫入（${displayText((error as Error).message)}），這次結果已照常記錄`; }
}

const EVIDENCE_LABEL: Record<ReviewEvidence, string> = { report: "已讀到報告", dispatched: "未讀到報告", unverified: "未驗證" };

export function reviewMark(values: Options): number {
  const { root, cwd, repo } = context(values);
  if (!repo) return refuse(`review-mark: ${cwd} is not inside a git work tree`);
  const summary = option(values, "summary").trim();
  const skipReason = option(values, "skip-reason").trim();
  const prepare = flag(values, "prepare");
  const resultMode = values.has("summary") || values.has("result");
  const skipMode = values.has("skip-reason");
  const rawResult = values.has("result") ? option(values, "result") : undefined;
  const rawRole = values.has("role") ? option(values, "role") : undefined;
  const rawBoundary = values.has("security-boundary") ? option(values, "security-boundary") : undefined;
  const rawNeeded = values.has("code-review") ? option(values, "code-review") : undefined;
  const carry = values.has("carry-code") ? option(values, "carry-code").trim() : undefined;
  const usage = prepare ? USAGE_PREPARE : resultMode ? USAGE_RESULT : skipMode ? USAGE_SKIP : `${USAGE_PREPARE} 或 ${USAGE_RESULT} 或 ${USAGE_SKIP}`;
  if ([prepare, resultMode, skipMode].filter(Boolean).length !== 1) return refuseUsage("review-mark 要在 --prepare、--result 加 --summary、--skip-reason 三種用法中擇一", usage);
  if (resultMode && (!summary || (rawResult !== "pass" && rawResult !== "fail"))) return refuseUsage("review-mark --result 要搭配 --summary：--result pass（沒有要修的 finding）或 --result fail（有要修的 finding，記錄後作為下一輪 delta 的比對點），--summary 寫結論", USAGE_RESULT);
  if (rawResult === "fail" && !namesOpenLevel(summary)) return refuseUsage("review-mark --result fail: --summary 要標出每個要修的 finding 的等級，至少一個 [Critical]、[High] 或 [Medium]；只有 Low 或 Suggestion 時沒有要修的 finding，改用 --result pass 並寫明不修的項目", rawRole === "security" ? USAGE_FAIL_SECURITY : USAGE_FAIL);
  if (skipMode && !skipReason) return refuseUsage("review-mark --skip-reason 的理由不能是空的", USAGE_SKIP);
  if (rawRole !== undefined && skipMode) return refuseUsage("review-mark: --role 只用於 --prepare 或 --result 加 --summary", USAGE_SKIP);
  if (rawRole !== undefined && rawRole !== "code" && rawRole !== "security") return refuseUsage("review-mark: --role 必須是 code 或 security", usage);
  if (values.has("spec") && !prepare) return refuseUsage("review-mark: --spec 只用於 --prepare", usage);
  if (values.has("brief-output") && (!prepare || !["inline", "file", "hook"].includes(option(values, "brief-output")))) return refuseUsage("review-mark: --brief-output 只用於 --prepare，請指定 inline、file 或 hook", USAGE_PREPARE);
  if (rawBoundary !== undefined && !resultMode) return refuseUsage("review-mark: --security-boundary 只用於 --result 加 --summary", usage);
  if (rawBoundary !== undefined && rawBoundary !== "yes" && rawBoundary !== "no") return refuseUsage("review-mark: --security-boundary 必須是 yes 或 no", USAGE_RESULT);
  const result = rawResult as ReviewResult | undefined;
  const role: ReviewRole = (rawRole as ReviewRole | undefined) ?? "code";
  if (rawBoundary !== undefined && role !== "code") return refuseUsage("review-mark: --security-boundary 是 code reviewer 的判斷，只用於 --role code", USAGE_RESULT);
  if (carry !== undefined && (!prepare || role !== "security" || !carry)) return refuseUsage("review-mark: --carry-code 只用於 --prepare --role security，並寫明這次只改漏洞本身的理由", USAGE_CARRY);
  if (rawNeeded !== undefined && (!resultMode || role !== "security")) return refuseUsage("review-mark: --code-review 是 security-reviewer 的判斷，只用於 --result 加 --role security", USAGE_CARRY_RESULT);
  if (rawNeeded !== undefined && rawNeeded !== "yes" && rawNeeded !== "no") return refuseUsage("review-mark: --code-review 必須是 yes 或 no", USAGE_CARRY_RESULT);
  if (values.has("reconfirmed") && !prepare) return refuseUsage("review-mark: --reconfirmed 只用於 --prepare", USAGE_RECONFIRMED);
  const flagged = rawBoundary as SecurityAnswer | undefined;
  if (prepare) return prepareReview(values, root, cwd, repo, role, carry);
  const recorded = withWorktreeState(root, repo, (state): { refused: string } | { fingerprint: string; round: number; file_count: number; warnings: string[]; history: JsonObject; evidence?: string; security_boundary?: SecurityAnswer; failed_rounds?: FailedRound[]; next?: string } => {
    const evaluation = evaluate(root, repo, state);
    const unchanged = skipMode && programUnchanged(repo, state, evaluation);
    // A protected file taken back to its baseline content after a review is no longer among the changes, yet it changed.
    const required = evaluation.requiredReviewPath ?? protectedPath(state, changedSinceReview(state, evaluation) ?? []);
    if (skipMode && required && !unchanged) {
      return { refused: `review-mark --skip-reason：${displayText(required)} 不可略過審查${state.reviews.some((record) => record.kind === "review") ? "（上次 review 之後只改了文件或測試才能自審）" : ""}，請執行 ${prepareHint(root, state)}${carryCodeHint(root, state, evaluation)}` };
    }
    const reviewed = [...evaluation.code, ...evaluation.docs];
    const warnings: string[] = [];
    let boundary: SecurityAnswer | undefined;
    let evidence: ReviewEvidence | undefined;
    let carried: ReviewEntry["carried_code"];
    if (resultMode) {
      const prepared = state.prepared;
      if (!prepared) return { refused: "review-mark --result: run review-mark --prepare first; the result is recorded against the scope --prepare listed" };
      if (prepared.baseline_rebuilt) return { refused: "review-mark --result: the baseline was rebuilt after the last review-mark --prepare (HEAD moved, a new session started on passed changes, or the last round passed), so that scope no longer applies; run review-mark --prepare again and review the new scope before recording a result" };
      const run = prepared.roles?.[role];
      if (!run) return { refused: `review-mark --result: 沒有 ${role} 的 brief；先執行 review-mark --prepare${role === "security" ? " --role security" : ""}，派 ${role}-reviewer` };
      if (prepared.fingerprint !== evaluation.reviewFingerprint) return { refused: "review-mark --result: code or documents changed after the last review-mark --prepare, so the reviewer did not see them; run review-mark --prepare again and review the new scope before recording a result" };
      if (!awaitingReview(state, role, evaluation.reviewFingerprint)) return { refused: `review-mark --result: 這份 ${role} brief 的結果已經記錄過，每份只記錄一次。要再審查就重新 --prepare 並派全新的 ${role}-reviewer` };
      if (inClaudeSession() && !run.dispatched_at) return { refused: `review-mark --result: 沒有派出 ${role}-reviewer 的紀錄，不能記錄審查結果。用 Agent 派 ${role}-reviewer，等它回報後再記錄` };
      evidence = run.reported ? "report" : run.dispatched_at ? "dispatched" : "unverified";
      if (role === "code") {
        // What the hook read from the reviewer's reply wins over what the main agent says, since the flag is only as honest as its giver.
        const read = run.security_boundary?.answer;
        boundary = read ?? flagged;
        if (read && flagged && read !== flagged) warnings.push(`--security-boundary ${flagged} 與 hook 從 code-reviewer 回報讀到的「資安邊界：${read === "yes" ? "是" : "否"}」不同，以 hook 讀到的為準`);
        if (!boundary) return { refused: `review-mark --result ${result}: 還沒有 code reviewer 的資安邊界判斷。Claude 的 hook 會從 code-reviewer 回報的最後一行「資安邊界：是／否＋依據」讀取；hook 沒讀到，或在 Codex、Antigravity 上，照 reviewer 回報的判斷加 --security-boundary yes|no（要照實填，系統無法驗證）\n用法範例：${result === "fail" ? USAGE_FAIL : USAGE_RESULT}` };
      }
      if (run.carry_code !== undefined && role === "security") {
        const read = run.code_review?.answer;
        const needed = read ?? rawNeeded as SecurityAnswer | undefined;
        if (read && rawNeeded && read !== rawNeeded) warnings.push(`--code-review ${rawNeeded} 與 hook 從 security-reviewer 回報讀到的「需要一般審查：${read === "yes" ? "是" : "否"}」不同，以 hook 讀到的為準`);
        if (!needed) return { refused: `review-mark --result ${result} --role security: 這次沿用了 code review，還沒有 security-reviewer 對「需要一般審查」的判斷。照回報的最後一行加 --code-review yes|no（要照實填，系統無法驗證）\n用法範例：${USAGE_CARRY_RESULT}` };
        carried = { reason: run.carry_code, needed };
      } else if (rawNeeded !== undefined) return { refused: `review-mark: --code-review 只用於以 --carry-code 準備的 security review\n用法範例：${USAGE_CARRY_RESULT}` };
      // The reviewed content is kept so the next round can be reviewed as a delta against it.
      captureBlobs(root, repo, reviewed.filter((change) => change.digest !== DELETED).map((change) => change.path));
      rmSync(join(blobDirectory(root, repo), patchFileName(prepared.fingerprint.slice(0, 12), role)), { force: true });
      rmSync(briefPath(root, repo, run.text), { force: true });
      prepared.roles![role] = { context: run.context, text: run.text, prepared_at: run.prepared_at };
      state.reviews.push({ kind: "review", result: result as ReviewResult, role, summary, fingerprint: evaluation.reviewFingerprint, file_digests: Object.fromEntries(reviewed.map((change) => [change.path, change.digest])), ...(boundary ? { security_boundary: boundary } : {}), check_fingerprint: evaluation.checkFingerprint, evidence, ...(carried ? { carried_code: carried } : {}), at: now() });
    } else {
      const refusal = redesignDue(state) && !unchanged
        ? `review-mark --skip-reason：這次改了產品程式，不能以自審代替。${redesignNotice(root, state, evaluation.reviewFingerprint)}`
        : selfReviewRefusal(root, state, evaluation, unchanged);
      if (refusal) return { refused: refusal };
      state.reviews.push({ kind: "skip", reason: skipReason, fingerprint: evaluation.reviewFingerprint, paths: reviewed.map((change) => change.path), check_fingerprint: evaluation.checkFingerprint, program_unchanged: unchanged, at: now() });
      // The scope handed out before does not cover this version. A security review it was waiting on is still required.
      state.prepared = null;
    }
    state.pause = null;
    let next: string | undefined;
    const other: ReviewRole = role === "code" ? "security" : "code";
    // A fix made before the other reviewer answers would leave that report pointing at code that is gone.
    if (result && failedAt(state, evaluation.reviewFingerprint)) next = awaitingReview(state, other, evaluation.reviewFingerprint) ? `等 ${other}-reviewer 回報並記錄結果後再修正` : fixSteps(root, state, evaluation);
    else if (role === "code" && result !== "fail" && (boundary === "yes" || evaluation.securityReviewRequired) && !securitySettled(state, evaluation.reviewFingerprint)) {
      const message = boundary === "yes"
        ? "本輪審查判定涉及資安邊界，仍須完成 Security Review。"
        : PRIOR_SECURITY_REVIEW;
      next = `${message}${awaitingReview(state, "security", evaluation.reviewFingerprint) ? "等 security-reviewer 回報後記錄結果" : `請執行 ${remedyCommand(root, "review-mark", "--prepare --role security")}`}`;
    } else if (carried?.needed === "yes") next = `security-reviewer 判斷這次修正需要一般審查，請執行 ${remedyCommand(root, "review-mark", "--prepare")}`;
    const history: JsonObject = {
      baseline_at: state.baseline.created_at, version: evaluation.reviewFingerprint.slice(0, 12), file_count: reviewed.length,
      ...(result ? { kind: "review", role, round: reviewsOf(state, role).length, result, levels: countLevels(summary), summary, ...(boundary ? { security_boundary: boundary } : {}), ...(evidence ? { evidence } : {}) } : { kind: "skip", summary: skipReason })
    };
    return { fingerprint: evaluation.reviewFingerprint, round: state.reviews.filter((record) => record.kind === "review").length, file_count: reviewed.length, warnings, history, ...(evidence ? { evidence: EVIDENCE_LABEL[evidence] } : {}), ...(boundary ? { security_boundary: boundary } : {}), ...(result && failedAt(state, evaluation.reviewFingerprint) ? roundsToJudge(state) : {}), ...(next ? { next } : {}) };
  });
  if ("refused" in recorded) return refuse(recorded.refused);
  const { warnings, history, ...rest } = recorded;
  const unwritten = appendHistory(root, repo, history);
  const allWarnings = [...warnings, ...(unwritten ? [unwritten] : []), ...(recorded.file_count ? [] : ["no code or document change against the baseline"])];
  output({ valid: true, recorded: resultMode ? "review" : "skip", ...(result ? { result, role } : {}), ...rest, ...(allWarnings.length ? { warnings: allWarnings } : {}) });
  return 0;
}

// Condition B: a pause lets stops through while the code stays as it is now. The reason is stored as written; whether
// it is a legitimate pause is judged by the rules and by the user reading the final report.
export function pause(values: Options): number {
  const { root, cwd, repo } = context(values);
  if (!repo) return refuse(`pause: ${cwd} is not inside a git work tree`);
  const reason = option(values, "reason").trim();
  if (!reason) return refuse("pause requires --reason \"<why the work stops here>\"");
  withWorktreeState(root, repo, (state) => { state.pause = { reason, at: now(), fingerprint: evaluate(root, repo, state).checkFingerprint }; });
  output({ valid: true, reason, expires: "when the code changes, or the review or final-check is run again" });
  return 0;
}
