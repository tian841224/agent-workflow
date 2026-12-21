// v8 CLI records for the stop hook: final-check, review-mark and pause. Each one locates the worktree
// from --cwd and computes fingerprints itself; no fingerprint is ever taken from input.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { flag, now, option, output, readText, runShell, sha256, stateRoot, writeAtomic, type JsonObject, type OptionValue } from "./core.js";
import { BriefContext, ScopeFile, buildRoleRun, readChecklist } from "./review-brief.js";
import { ciOnlyFiles } from "./test-plan.js";
import { USAGE_FAIL, USAGE_FINAL, USAGE_PREPARE, USAGE_RESULT, USAGE_SKIP } from "./usage.js";
import {
  Change, DELETED, PRIOR_SECURITY_REVIEW, ReviewEntry, ReviewResult, ReviewRole, SecurityAnswer, baselineCopies, blobDirectory, blobPath, captureBlobs, classify, codeReviewPassed, displayText, evaluate, relatedDocs, remedyCommand, workflowDirectory, withWorktreeState, worktreeRoot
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

function refuse(message: string): number {
  output({ valid: false, errors: [message] });
  return 1;
}

// A refusal for a wrong argument ends with one line showing the right way to call it.
function refuseUsage(message: string, usage: string): number {
  return refuse(`${message}\n用法範例：${usage}`);
}

const LIST_LIMIT = 20;

// Paths whose content differs between two evaluations against the same baseline.
function rewritten(before: Change[], after: Change[]): string[] {
  const then = new Map(before.map((change) => [change.path, change.digest]));
  const current = new Map(after.map((change) => [change.path, change.digest]));
  return [...new Set([...then.keys(), ...current.keys()])].filter((path) => then.get(path) !== current.get(path)).sort();
}

// The last check before the work is handed back. The agent names the commands, the project's full check with its integration
// tests (choosing them takes reading the project, see test-plan.ts); the system runs them itself, through the platform shell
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
  if (given === undefined || declared.some((command) => !command)) return refuseUsage("final-check: 用 --command 給要執行的指令，每個都不能是空的；給專案完整的檢查（CI 或專案文件寫的那一組），包含整合測試，多個指令就重複 --command，依序執行", USAGE_FINAL);
  const reviewMissing = (missing: string[]): string => `final-check: review 還沒有全部通過，缺少：${missing.join("、")}。final-check 只在 review 通過後執行；${remedyCommand(root, "review-mark", "--prepare --spec <規格檔或文字>")} 取得 brief 並完成 review 後再執行（修正後要先做 delta review）`;
  // The baseline has to exist before the commands run, or their own effects would become the baseline.
  const start = withWorktreeState(root, repo, (state): { refused: string } | { ciFiles: string[]; before: Change[] } => {
    const evaluation = evaluate(root, repo, state);
    if (evaluation.missingReviewRoles.length) return { refused: reviewMissing(evaluation.missingReviewRoles) };
    return { ciFiles: ciOnlyFiles(evaluation.code.map((change) => change.path)), before: [...evaluation.code, ...evaluation.docs] };
  });
  if ("refused" in start) return refuse(start.refused);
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
    if (changed.length) return { fingerprint, stable: false, changed };
    state.final_check = { fingerprint, passed, commands, ci_only_files: ciFiles, at: now() };
    return { fingerprint, stable: true, changed };
  });
  const listed = `${recorded.changed.slice(0, LIST_LIMIT).map(displayText).join(", ")}${recorded.changed.length > LIST_LIMIT ? ` and ${recorded.changed.length - LIST_LIMIT} more` : ""}`;
  if (!recorded.stable) errors.push(`final-check: 執行期間程式被改寫，這次結果不記錄。文件被改寫也算（結果只在執行前後的工作樹相同時記錄）。執行期間被改寫的檔案：${listed}。formatter 或 generator 再執行一次同樣的指令就會穩定；若符合略過審查條件且改寫只動空白、換行、引號或 import 排序，可用 ${remedyCommand(root, "review-mark", "--skip-reason \"<理由>\"")} 記錄，改到邏輯（例如 lint --fix）時先做 delta review；每次執行都會改寫的產出檔（coverage、junit 報告、log）永遠不會穩定，要加進 .gitignore，或告知使用者`);
  output({ valid: passed && recorded.stable, passed, recorded: recorded.stable, fingerprint: recorded.fingerprint, commands, ci_only_files: ciFiles, ...(errors.length ? { errors } : {}) });
  if (passed && recorded.stable) return 0;
  return commands.find((entry) => entry.exit_code !== 0)?.exit_code || 1;
}

type FileEntry = ScopeFile;

const DIFF_HINT = "patch 只有檔名時在 base_dir 下。base／since 為 absent 表示當時不存在，unavailable／HEAD 表示無副本，請核對現有檔案。";
const SPEC_HELP = "--spec <檔案或文字>：一句需求目標加規格文件的路徑與章節（規格還沒寫成文件時，才寫確認過的規格與具體例子）；同一個基準下第一次 --prepare 必須帶，之後沿用，帶了新的就更新";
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
      const rightAbs = join(repo, file.path);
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

// --spec names a file whose content is the spec, or is the spec itself when it is not an existing file.
function specText(cwd: string, value: string): string {
  try {
    const path = resolve(cwd, value);
    if (existsSync(path) && statSync(path).isFile()) return readText(path);
  } catch { /* a value that cannot be a path (too long, a NUL) is the text */ }
  return value;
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

// --prepare lists what the reviewer must read and remembers the full fingerprint it listed; a later
// --result is refused unless the worktree still matches it, so a pass cannot cover code or documents
// the reviewer never saw. Round 1 lists every change against the baseline; later rounds list only
// what changed since the last review of that role. It builds the brief (review-brief.ts) from the stored spec and keeps
// it in the state, where the Claude hooks find it. A security brief is prepared only once the code review has passed.
// base/since name the comparison point: "absent", a content-copy path, "unavailable" when the file was too
// large to copy, or "HEAD" when a file clean at baseline has no readable blob (a submodule, a failed git).
// The baseline commit equals HEAD here: withWorktreeState reconciles a moved HEAD before the callback runs.
// The state lock is held for the fingerprint and the file lists only; the related-document search walks the
// repository, so it runs between two short locks.
function prepareReview(values: Options, root: string, cwd: string, repo: string, role: ReviewRole): number {
  let spec: string | undefined;
  if (values.has("spec")) {
    spec = specText(cwd, option(values, "spec"));
    if (!spec.trim()) return refuseUsage(`review-mark --prepare: --spec 是空的；${SPEC_HELP}`, USAGE_PREPARE);
  }
  const directory = workflowDirectory(root, repo);
  const first = withWorktreeState(root, repo, (state) => {
    if (spec === undefined && !state.review_spec) return `review-mark --prepare 缺少 --spec：這個基準下還沒有需求與規格。${SPEC_HELP}\n用法範例：${USAGE_PREPARE}`;
    const evaluation = evaluate(root, repo, state);
    if (role === "security" && !codeReviewPassed(state, evaluation.reviewFingerprint)) return `review-mark --prepare --role security: code review 還沒有通過：security 的 prepare 要在目前的程式與文件已經記錄 code 的 --result pass 之後執行（先完成 code review，再 --prepare --role security）`;
    if (spec !== undefined) state.review_spec = { text: spec, at: now() };
    const previous = state.prepared;
    const preparedAt = now();
    state.prepared = { fingerprint: evaluation.reviewFingerprint, at: preparedAt };
    const reviewed = [...evaluation.code, ...evaluation.docs].sort((left, right) => left.path.localeCompare(right.path));
    const copy = (digest: string): string => digest === DELETED ? "absent" : portable(blobPath(root, repo, digest) ?? "unavailable");
    const reviews = state.reviews.filter((record): record is ReviewEntry => record.kind === "review" && (record.role ?? "code") === role);
    const last = reviews.at(-1);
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
      base_commit: state.baseline.head_sha,
      files,
      scope_paths: new Set(reviewed.map((change) => change.path)),
      round: reviews.length + 1,
      scope: last ? "delta" as const : "full" as const,
      // Only a round that failed leaves something to carry; the pass of an earlier round has nothing to fix.
      lastFail: last?.result === "fail" ? last.summary : undefined,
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
    ...(first.lastFail === undefined ? {} : { previous: first.lastFail })
  };
  const built = buildRoleRun(brief);
  const kept = withWorktreeState(root, repo, (state) => {
    // A prepare that ran in between owns the state; this one's brief is stale.
    if (!state.prepared || state.prepared.baseline_rebuilt || state.prepared.at !== first.preparedAt || state.prepared.fingerprint !== first.fingerprint) return;
    const old = first.previous?.fingerprint === first.fingerprint ? first.previous.roles ?? {} : {};
    // The same prepare repeated keeps what the hook read from the reviewer's reply; the other role's brief of the same code stays too.
    const run = old[role]?.text === built.text ? old[role]! : built;
    state.prepared.roles = { ...old, [role]: run };
    const previous = first.previous?.roles?.[role];
    if (previous && previous.text !== run.text) rmSync(briefPath(root, repo, previous.text), { force: true });
    return deliverBrief(option(values, "brief-output"), root, repo, role, run.text);
  });
  if (!kept) return refuse("review-mark: 基準或準備中的審查已變動，請重新 --prepare");
  output({
    valid: true,
    round: first.round,
    scope: first.scope,
    base_commit: first.base_commit,
    briefs: [kept]
  });
  return 0;
}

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
  const usage = prepare ? USAGE_PREPARE : resultMode ? USAGE_RESULT : skipMode ? USAGE_SKIP : `${USAGE_PREPARE} 或 ${USAGE_RESULT} 或 ${USAGE_SKIP}`;
  if ([prepare, resultMode, skipMode].filter(Boolean).length !== 1) return refuseUsage("review-mark 要在 --prepare、--result 加 --summary、--skip-reason 三種用法中擇一", usage);
  if (resultMode && (!summary || (rawResult !== "pass" && rawResult !== "fail"))) return refuseUsage("review-mark --result 要搭配 --summary：--result pass（沒有要修的 finding）或 --result fail（有要修的 finding，記錄後作為下一輪 delta 的比對點），--summary 寫結論", USAGE_RESULT);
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
  const flagged = rawBoundary as SecurityAnswer | undefined;
  if (prepare) return prepareReview(values, root, cwd, repo, role);
  const recorded = withWorktreeState(root, repo, (state): { refused: string } | { fingerprint: string; round: number; file_count: number; warnings: string[]; security_boundary?: SecurityAnswer; next?: string } => {
    const evaluation = evaluate(root, repo, state);
    if (skipMode && evaluation.requiredReviewPath) {
      return { refused: `review-mark --skip-reason：${displayText(evaluation.requiredReviewPath)} 不可略過審查，請執行 ${remedyCommand(root, "review-mark", "--prepare --spec <規格檔或文字>")}` };
    }
    const reviewed = [...evaluation.code, ...evaluation.docs];
    const warnings: string[] = [];
    let boundary: SecurityAnswer | undefined;
    if (resultMode) {
      const prepared = state.prepared;
      if (!prepared) return { refused: "review-mark --result: run review-mark --prepare first; the result is recorded against the scope --prepare listed" };
      if (prepared.baseline_rebuilt) return { refused: "review-mark --result: the baseline was rebuilt after the last review-mark --prepare (HEAD moved, a new session started on passed changes, or the last round passed), so that scope no longer applies; run review-mark --prepare again and review the new scope before recording a result" };
      const run = prepared.roles?.[role];
      if (role === "security" && result === "pass" && !run) return { refused: "review-mark --result pass --role security: 沒有 security 的 brief；先執行 review-mark --prepare --role security，派 security-reviewer" };
      if (prepared.fingerprint !== evaluation.reviewFingerprint) return { refused: "review-mark --result: code or documents changed after the last review-mark --prepare, so the reviewer did not see them; run review-mark --prepare again and review the new scope before recording a result" };
      if (role === "code") {
        // What the hook read from the reviewer's reply wins over what the main agent says, since the flag is only as honest as its giver.
        const read = run?.security_boundary?.answer;
        boundary = read ?? flagged;
        if (read && flagged && read !== flagged) warnings.push(`--security-boundary ${flagged} 與 hook 從 code-reviewer 回報讀到的「資安邊界：${read === "yes" ? "是" : "否"}」不同，以 hook 讀到的為準`);
        if (!boundary) return { refused: `review-mark --result ${result}: 還沒有 code reviewer 的資安邊界判斷。Claude 的 hook 會從 code-reviewer 回報的最後一行「資安邊界：是／否＋依據」讀取；hook 沒讀到，或在 Codex、Antigravity 上，照 reviewer 回報的判斷加 --security-boundary yes|no（要照實填，系統無法驗證）\n用法範例：${result === "fail" ? USAGE_FAIL : USAGE_RESULT}` };
      }
      // The reviewed content is kept so the next round can be reviewed as a delta against it.
      captureBlobs(root, repo, reviewed.filter((change) => change.digest !== DELETED).map((change) => change.path));
      rmSync(join(blobDirectory(root, repo), patchFileName(prepared.fingerprint.slice(0, 12), role)), { force: true });
      if (run) rmSync(briefPath(root, repo, run.text), { force: true });
      state.reviews.push({ kind: "review", result: result as ReviewResult, role, summary, fingerprint: evaluation.reviewFingerprint, file_digests: Object.fromEntries(reviewed.map((change) => [change.path, change.digest])), ...(boundary ? { security_boundary: boundary } : {}), check_fingerprint: evaluation.checkFingerprint, at: now() });
    } else state.reviews.push({ kind: "skip", reason: skipReason, fingerprint: evaluation.reviewFingerprint, check_fingerprint: evaluation.checkFingerprint, at: now() });
    let next: string | undefined;
    if (role === "code" && result === "pass" && (boundary === "yes" || evaluation.securityReviewRequired)) {
      const message = boundary === "yes"
        ? "本輪審查判定涉及資安邊界，仍須完成 Security Review。"
        : PRIOR_SECURITY_REVIEW;
      next = `${message}請執行 ${remedyCommand(root, "review-mark", "--prepare --role security")}`;
    }
    return { fingerprint: evaluation.reviewFingerprint, round: state.reviews.filter((record) => record.kind === "review").length, file_count: reviewed.length, warnings, ...(boundary ? { security_boundary: boundary } : {}), ...(next ? { next } : {}) };
  });
  if ("refused" in recorded) return refuse(recorded.refused);
  const { warnings, ...rest } = recorded;
  const allWarnings = [...warnings, ...(recorded.file_count ? [] : ["no code or document change against the baseline"])];
  output({ valid: true, recorded: resultMode ? "review" : "skip", ...(result ? { result, role } : {}), ...rest, ...(allWarnings.length ? { warnings: allWarnings } : {}) });
  return 0;
}

// Condition B: a pause lets the next stop through once. The reason is stored as written; whether it
// is a legitimate pause is judged by the rules and by the user reading the final report.
export function pause(values: Options): number {
  const { root, cwd, repo } = context(values);
  if (!repo) return refuse(`pause: ${cwd} is not inside a git work tree`);
  const reason = option(values, "reason").trim();
  if (!reason) return refuse("pause requires --reason \"<why the work stops here>\"");
  withWorktreeState(root, repo, (state) => { state.pause = { reason, at: now() }; });
  output({ valid: true, reason, expires: "next stop" });
  return 0;
}
