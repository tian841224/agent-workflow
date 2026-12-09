// v8 CLI records for the stop hook: final-check, review-mark and pause. Each one locates the worktree
// from --cwd and computes fingerprints itself; no fingerprint is ever taken from input.
import { existsSync, realpathSync, statSync } from "node:fs";
import { resolve } from "node:path";
import { flag, now, option, output, readText, runShell, stateRoot } from "./core.js";
import { BriefContext, RoleRun, ScopeFile, buildRoleRun, readChecklist } from "./review-brief.js";
import { FinalSource, TestPlan, buildPlan, configNote, detectFinal, loadConfig } from "./test-plan.js";
import { USAGE_FINAL, USAGE_PREPARE, USAGE_RESULT, USAGE_SKIP } from "./usage.js";
import {
  Change, DELETED, ReviewEntry, ReviewResult, ReviewRole, SecurityAnswer, baselineCopies, blobPath, captureBlobs, classify, codeReviewPassed, displayText, evaluate, relatedDocs, remedyCommand, reviewsOf, riskChecklistPath, withWorktreeState, worktreeRoot
} from "./worktree-state.js";

type Options = Map<string, string | boolean | string[]>;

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

const SOURCE_LABEL: Record<FinalSource, string> = {
  config: "專案的 .agent-workflow.json 宣告的 final",
  Makefile: "偵測到 Makefile 的 check 目標",
  "package.json": "偵測到 package.json 的 test 腳本",
  "go.mod": "偵測到 go.mod",
  agent: "agent 提出的指令"
};

// The last check before the work is handed back, decided by the system rather than the agent: the project's declared final,
// or the command detected from the project's own files, or, when there is none, the one the agent proposes with a reason
// (see test-plan.ts), runs through the platform shell from the repository root, once the review has passed. The config
// and the plan are settled first, so a project without a usable command is told so before any review is asked for. The
// whole plan is printed before the first command: the commands come from a file in the repository (or from the agent), and
// the person watching sees what is about to run with their rights. One short lock reads the evaluation, confirms the review
// has passed and builds the plan; the code and document fingerprints are taken again after the run: a result is recorded only
// when both agree, because a run that rewrote the code (a formatter, a generator) or a reviewed document checked something
// other than what is left behind. A refused result names the rewritten paths, since a file every run rewrites keeps it from
// ever counting.
export function finalCheck(values: Options): number {
  const { root, cwd, repo } = context(values);
  if (!repo) return refuse(`final-check: ${cwd} is not inside a git work tree`);
  const loaded = loadConfig(repo);
  if ("error" in loaded) return refuse(`final-check: ${loaded.error}`);
  const { config } = loaded;
  const detected = detectFinal(repo, config);
  const proposed = values.has("command") || values.has("reason");
  let source: FinalSource;
  let declared: string[];
  let reason: string | undefined;
  if (proposed) {
    const command = option(values, "command").trim();
    reason = option(values, "reason").trim();
    if (!command || !reason) return refuseUsage("final-check: --command 和 --reason 要一起給，而且都不能是空的（指令與提出這個指令的理由）", USAGE_FINAL);
    if (detected) return refuseUsage(`final-check: 已經找到要執行的指令（${SOURCE_LABEL[detected.source]}：${detected.commands.map(displayText).join("、")}），不接受 --command；要換成別的指令，在 .agent-workflow.json 宣告 final`, "agent-workflow final-check");
    source = "agent";
    declared = [command];
  } else if (detected) {
    source = detected.source;
    declared = detected.commands;
  } else return refuseUsage(`final-check: ${configNote(repo) ?? "找不到要執行的指令"}`, USAGE_FINAL);
  const reviewMissing = (missing: string[]): string => `final-check: review 還沒有全部通過，缺少：${missing.join("、")}。final-check 只在 review 通過後執行；${remedyCommand(root, "review-mark", "--prepare --spec <規格檔或文字>")} 取得 brief 並完成 review 後再執行（修正後要先做 delta review）`;
  // The baseline has to exist before the commands run, or their own effects would become the baseline.
  const start = withWorktreeState(root, repo, (state): { refused: string } | { plan: TestPlan; before: Change[] } => {
    const evaluation = evaluate(root, repo, state);
    if (evaluation.missingReviewRoles.length) return { refused: reviewMissing(evaluation.missingReviewRoles) };
    return { plan: buildPlan(evaluation.code.map((change) => ({ path: change.path, status: change.status })), declared), before: [...evaluation.code, ...evaluation.docs] };
  });
  if ("refused" in start) return refuse(start.refused);
  const { plan, before } = start;
  const commands: { command: string; exit_code: number }[] = [];
  const errors: string[] = [];
  const envNames = Object.keys(config.env ?? {});
  process.stderr.write([
    `final-check 計畫：在 ${displayText(repo)} 依序執行 ${plan.commands.length} 個指令（來源：${SOURCE_LABEL[source]}）`,
    ...(reason === undefined ? [] : [`  這是 agent 提出的指令，理由：${displayText(reason)}`]),
    ...plan.commands.map((command, index) => `  [${index + 1}/${plan.commands.length}] ${displayText(command)}`),
    ...plan.skipped.map((entry) => `  略過：${displayText(entry.command)}（${displayText(entry.reason)}）`),
    ...(envNames.length ? [`  附加環境變數：${envNames.map(displayText).join("、")}`] : []),
    ""
  ].join("\n"));
  for (const [index, command] of plan.commands.entries()) {
    process.stderr.write(`final-check [${index + 1}/${plan.commands.length}] ${displayText(command)}\n`);
    const result = runShell(command, repo, { root, inherit: true, ...(config.env ? { env: config.env } : {}) });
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
    state.final_check = { fingerprint, passed, source, ...(reason === undefined ? {} : { reason }), commands, ci_only_files: plan.ci_only_files, at: now() };
    return { fingerprint, stable: true, changed };
  });
  const listed = `${recorded.changed.slice(0, LIST_LIMIT).map(displayText).join(", ")}${recorded.changed.length > LIST_LIMIT ? ` and ${recorded.changed.length - LIST_LIMIT} more` : ""}`;
  if (!recorded.stable) errors.push(`final-check: 執行期間程式被改寫，這次結果不記錄。文件被改寫也算（改寫文件會讓已通過的 review 失效）。執行期間被改寫的檔案：${listed}。formatter 或 generator 再執行一次同樣的指令就會穩定；每次執行都會改寫的產出檔（coverage、junit 報告、log）永遠不會穩定，要加進 .gitignore，或告知使用者`);
  output({
    valid: passed && recorded.stable, passed, recorded: recorded.stable, fingerprint: recorded.fingerprint, source, commands, ci_only_files: plan.ci_only_files,
    ...(plan.skipped.length ? { skipped: plan.skipped } : {}),
    ...(reason === undefined ? {} : { proposed_by: "agent", reason, report: "這是 agent 提出的指令與理由，結束回報要寫明" }),
    ...(plan.note ? { note: plan.note } : {}), ...(errors.length ? { errors } : {})
  });
  if (passed && recorded.stable) return 0;
  return commands.find((entry) => entry.exit_code !== 0)?.exit_code || 1;
}

type FileEntry = ScopeFile;

const DIFF_HINT = "base/since 是內容副本路徑時：Claude reviewer 用 Read 讀副本與目前的檔案比對，Codex reviewer 用 cat（或 git --no-pager diff --no-index -- <副本> <檔案>）；absent 表示當時檔案不存在，直接讀全文；unavailable（超過 8 MiB）或 HEAD（例如 submodule）表示取不到基準內容，無從比對，請依改動的檔案讀目前的檔案";
const SPEC_HELP = "--spec <檔案或文字>：內容是使用者的原始需求原文與確認過的規格（從對話複製，不轉述）；同一個基準下第一次 --prepare 必須帶，之後沿用，帶了新的就更新";
const portable = (path: string): string => path.replaceAll("\\", "/");

// --spec names a file whose content is the spec, or is the spec itself when it is not an existing file.
function specText(cwd: string, value: string): string {
  try {
    const path = resolve(cwd, value);
    if (existsSync(path) && statSync(path).isFile()) return readText(path);
  } catch { /* a value that cannot be a path (too long, a NUL) is the text */ }
  return value;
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
      round: reviews.length + 1,
      scope: last ? "delta" as const : "full" as const,
      // Only a round that failed leaves something to carry; the pass of an earlier round has nothing to fix.
      lastFail: last?.result === "fail" ? last.summary : undefined,
      lookup_paths: evaluation.code.map((change) => change.path)
    };
  });
  if (typeof first === "string") return refuse(first);
  const checklist = readChecklist(role);
  const brief: BriefContext = {
    role, fp12: first.fingerprint.slice(0, 12), spec: first.spec, base_commit: first.base_commit, round: first.round, scope: first.scope, diff_hint: DIFF_HINT, risk_checklist: riskChecklistPath(),
    files: first.files, docs: relatedDocs(repo, first.lookup_paths), checklist: checklist.checklist, ...(checklist.missing ? { checklist_missing: checklist.missing } : {}),
    ...(first.lastFail === undefined ? {} : { previous: first.lastFail })
  };
  const built = buildRoleRun(brief);
  const kept = withWorktreeState(root, repo, (state): RoleRun => {
    // A prepare that ran in between owns the state; this one's brief is stale.
    if (!state.prepared || state.prepared.at !== first.preparedAt) return built;
    const old = first.previous?.fingerprint === first.fingerprint ? first.previous.roles ?? {} : {};
    // The same prepare repeated keeps what the hook read from the reviewer's reply; the other role's brief of the same code stays too.
    const run = old[role]?.text === built.text ? old[role]! : built;
    state.prepared.roles = { ...old, [role]: run };
    return run;
  });
  const finalCheckNote = configNote(repo);
  output({
    valid: true,
    round: first.round,
    scope: first.scope,
    base_commit: first.base_commit,
    ...(finalCheckNote ? { final_check_note: finalCheckNote } : {}),
    briefs: [{ role, text: kept.text }]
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
  if (rawBoundary !== undefined && !resultMode) return refuseUsage("review-mark: --security-boundary 只用於 --result 加 --summary", usage);
  if (rawBoundary !== undefined && rawBoundary !== "yes" && rawBoundary !== "no") return refuseUsage("review-mark: --security-boundary 必須是 yes 或 no", USAGE_RESULT);
  const result = rawResult as ReviewResult | undefined;
  const role: ReviewRole = (rawRole as ReviewRole | undefined) ?? "code";
  if (rawBoundary !== undefined && role !== "code") return refuseUsage("review-mark: --security-boundary 是 code reviewer 的判斷，只用於 --role code", USAGE_RESULT);
  const flagged = rawBoundary as SecurityAnswer | undefined;
  if (prepare) return prepareReview(values, root, cwd, repo, role);
  const recorded = withWorktreeState(root, repo, (state): { refused: string } | { fingerprint: string; round: number; file_count: number; warnings: string[]; security_boundary?: SecurityAnswer; next?: string } => {
    const evaluation = evaluate(root, repo, state);
    const reviewed = [...evaluation.code, ...evaluation.docs];
    const warnings: string[] = [];
    let boundary: SecurityAnswer | undefined;
    let codeFingerprint: string | undefined;
    if (resultMode) {
      const prepared = state.prepared;
      if (!prepared) return { refused: "review-mark --result: run review-mark --prepare first; the result is recorded against the scope --prepare listed" };
      if (prepared.baseline_rebuilt) return { refused: "review-mark --result: the baseline was rebuilt after the last review-mark --prepare (HEAD moved, a new session started on passed changes, or the last round passed), so that scope no longer applies; run review-mark --prepare again and review the new scope before recording a result" };
      const run = prepared.roles?.[role];
      // A security pass may follow the fix of its own findings, so it is the one record that can be made after the code moved
      // on from what --prepare listed; the code review that passed at that earlier point carries over to it. Only a security
      // fail recorded on that prepared code (the reviewer did have findings) opens this: without one, the code is unreviewed.
      // It opens once: a later security pass carrying the same prepared code would let edits after the fix through unreviewed.
      if (role === "security" && result === "pass") {
        if (!run) return { refused: "review-mark --result pass --role security: 沒有 security 的 brief；先執行 review-mark --prepare --role security，派 security-reviewer" };
        if (!codeReviewPassed(state, prepared.fingerprint)) return { refused: "review-mark --result pass --role security: 這份 security prepare 對應的 code review 沒有通過紀錄；先完成 code review" };
        if (prepared.fingerprint !== evaluation.reviewFingerprint) {
          const securityRecords = reviewsOf(state, "security");
          const foundFindings = securityRecords.some((record) => record.fingerprint === prepared.fingerprint && record.result === "fail");
          const alreadyCarried = securityRecords.some((record) => record.result === "pass" && record.code_fingerprint === prepared.fingerprint);
          if (!foundFindings || alreadyCarried) return { refused: `review-mark --result pass --role security: code or documents changed after the last review-mark --prepare, and no security finding was recorded for what the reviewer saw. security reviewer 有 finding 時，先在修正前用 --result fail --role security --summary "<findings>" 記錄；沒有 finding 但程式又改過，重新 --prepare --role security 並重審` };
          codeFingerprint = prepared.fingerprint;
        }
      } else if (prepared.fingerprint !== evaluation.reviewFingerprint) return { refused: "review-mark --result: code or documents changed after the last review-mark --prepare, so the reviewer did not see them; run review-mark --prepare again and review the new scope before recording a result" };
      if (role === "code") {
        // What the hook read from the reviewer's reply wins over what the main agent says, since the flag is only as honest as its giver.
        const read = run?.security_boundary?.answer;
        boundary = read ?? flagged;
        if (read && flagged && read !== flagged) warnings.push(`--security-boundary ${flagged} 與 hook 從 code-reviewer 回報讀到的「資安邊界：${read === "yes" ? "是" : "否"}」不同，以 hook 讀到的為準`);
        if (result === "pass" && !boundary) return { refused: `review-mark --result pass: 還沒有 code reviewer 的資安邊界判斷。Claude 的 hook 會從 code-reviewer 回報的最後一行「資安邊界：是／否＋依據」讀取；hook 沒讀到，或在 Codex、Antigravity 上，照 reviewer 回報的判斷加 --security-boundary yes|no（要照實填，系統無法驗證）\n用法範例：${USAGE_RESULT}` };
      }
      // The reviewed content is kept so the next round can be reviewed as a delta against it.
      captureBlobs(root, repo, reviewed.filter((change) => change.digest !== DELETED).map((change) => change.path));
      state.reviews.push({ kind: "review", result: result as ReviewResult, role, summary, fingerprint: evaluation.reviewFingerprint, file_digests: Object.fromEntries(reviewed.map((change) => [change.path, change.digest])), ...(boundary ? { security_boundary: boundary } : {}), ...(codeFingerprint ? { code_fingerprint: codeFingerprint } : {}), at: now() });
    } else state.reviews.push({ kind: "skip", reason: skipReason, fingerprint: evaluation.reviewFingerprint, at: now() });
    const next = boundary === "yes" && result === "pass" ? `code reviewer 判斷這次改動涉及資安邊界：結束前還要一次 security review（${remedyCommand(root, "review-mark", "--prepare --role security")}）` : undefined;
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
