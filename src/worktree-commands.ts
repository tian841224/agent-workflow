// v8 CLI records for the stop hook: final-check, review-mark and pause. Each one locates the worktree
// from --cwd and computes fingerprints itself; no fingerprint is ever taken from input.
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { now, option, output, readText, runShell, stateRoot, flag } from "./core.js";
import { BriefContext, ReportSource, ReviewFinding, RoleRun, ScopeFile, buildRoleRun, findingsOf, missingItems, parseReport, readChecklist, rejectedReports, reportSources, storeReport } from "./review-brief.js";
import { collectItems } from "./review-scope.js";
import { buildPlan, configNote, loadConfig } from "./test-plan.js";
import {
  Change, DELETED, ReviewRecord, ReviewResult, ReviewRole, baselineCopies, blobPath, captureBlobs, classify, displayText, docLookup, evaluate, remedyCommand, removedMentionsOf, riskChecklistPath, withWorktreeState, worktreeRoot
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

const LIST_LIMIT = 20;

// Paths whose content differs between two evaluations against the same baseline.
function rewritten(before: Change[], after: Change[]): string[] {
  const then = new Map(before.map((change) => [change.path, change.digest]));
  const current = new Map(after.map((change) => [change.path, change.digest]));
  return [...new Set([...then.keys(), ...current.keys()])].filter((path) => then.get(path) !== current.get(path)).sort();
}

// The last check before the work is handed back, decided by the system rather than the agent: the
// project's declared final (or the packages inferred from the changed files, see test-plan.ts) runs
// through the platform shell from the repository root, once the review has passed. The config and the plan
// are settled first, so a project without a usable config is told so before any review is asked for. The
// whole plan is printed before the first command: the commands come from a file in the repository, and the
// person watching sees what is about to run with their rights. The plan is built (go list can take a while)
// outside the state lock: a short lock reads the evaluation, the plan is built and printed, and a second short
// lock confirms that the review still stands and the code is the code the plan was built for before anything
// runs. The code and document fingerprints are taken before and after the run: a result is recorded only when
// both agree, because a run that rewrote the code (a formatter, a generator) or a reviewed document checked
// something other than what is left behind. A refused result names the rewritten paths, since a file every run
// rewrites keeps it from ever counting.
export function finalCheck(values: Options): number {
  const { root, cwd, repo } = context(values);
  if (!repo) return refuse(`final-check: ${cwd} is not inside a git work tree`);
  const loaded = loadConfig(repo);
  if ("error" in loaded) return refuse(`final-check: ${loaded.error}`);
  const { config } = loaded;
  const reviewMissing = (missing: string[]): string => `final-check: review 還沒有全部通過，缺少：${missing.join("、")}。final-check 只在 review 通過後執行；${remedyCommand(root, "review-mark", "--prepare --spec <規格檔>")} 取得 brief 並完成 review 後再執行（修正後要先做 delta review）`;
  // The baseline has to exist before the commands run, or their own effects would become the baseline.
  const first = withWorktreeState(root, repo, (state) => {
    const evaluation = evaluate(root, repo, state);
    return { files: evaluation.code.map((change) => ({ path: change.path, status: change.status })), missing: evaluation.missingReviewRoles, fingerprint: evaluation.checkFingerprint, review: evaluation.reviewFingerprint };
  });
  const planned = buildPlan(repo, first.files, config);
  if ("error" in planned) return refuse(`final-check: ${planned.error}`);
  if (first.missing.length) return refuse(reviewMissing(first.missing));
  const { plan } = planned;
  const commands: { command: string; exit_code: number }[] = [];
  const errors: string[] = [];
  const envNames = Object.keys(config.env ?? {});
  process.stderr.write([
    `final-check 計畫：在 ${displayText(repo)} 依序執行 ${plan.commands.length} 個指令（來源：${config.final ? "專案的 .agent-workflow.json 宣告的 final" : "依改動的檔案推算"}）`,
    ...plan.commands.map((command, index) => `  [${index + 1}/${plan.commands.length}] ${displayText(command)}`),
    ...(envNames.length ? [`  附加環境變數：${envNames.map(displayText).join("、")}`] : []),
    ""
  ].join("\n"));
  const start = withWorktreeState(root, repo, (state): { refused: string } | { before: Change[] } => {
    const evaluation = evaluate(root, repo, state);
    if (evaluation.missingReviewRoles.length) return { refused: reviewMissing(evaluation.missingReviewRoles) };
    if (evaluation.checkFingerprint !== first.fingerprint || evaluation.reviewFingerprint !== first.review) return { refused: "final-check: 建立計畫期間程式或文件被改動，這份計畫不再對應目前的內容，沒有執行任何指令；review 要涵蓋目前的內容後，再執行一次 final-check" };
    return { before: [...evaluation.code, ...evaluation.docs] };
  });
  if ("refused" in start) return refuse(start.refused);
  const { before } = start;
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
    state.final_check = { fingerprint, passed, commands, ci_only_files: plan.ci_only_files, unverified_build_files: plan.unverified_build_files, untested_files: plan.untested_files, at: now() };
    return { fingerprint, stable: true, changed };
  });
  const listed = `${recorded.changed.slice(0, LIST_LIMIT).map(displayText).join(", ")}${recorded.changed.length > LIST_LIMIT ? ` and ${recorded.changed.length - LIST_LIMIT} more` : ""}`;
  if (!recorded.stable) errors.push(`final-check: 執行期間程式被改寫，這次結果不記錄。文件被改寫也算（改寫文件會讓已通過的 review 失效）。執行期間被改寫的檔案：${listed}。formatter 或 generator 再執行一次同樣的指令就會穩定；每次執行都會改寫的產出檔（coverage、junit 報告、log）永遠不會穩定，要加進 .gitignore，或告知使用者`);
  output({
    valid: passed && recorded.stable, passed, recorded: recorded.stable, fingerprint: recorded.fingerprint, commands, ci_only_files: plan.ci_only_files, unverified_build_files: plan.unverified_build_files, untested_files: plan.untested_files,
    ...(plan.note ? { note: plan.note } : {}), ...(errors.length ? { errors } : {})
  });
  if (passed && recorded.stable) return 0;
  return commands.find((entry) => entry.exit_code !== 0)?.exit_code || 1;
}


type FileEntry = ScopeFile;

const DIFF_HINT = "base/since 是內容副本路徑時：Claude reviewer 用 Read 讀副本與目前的檔案比對，Codex reviewer 用 cat（或 git --no-pager diff --no-index -- <副本> <檔案>）；absent 表示當時檔案不存在，直接讀全文；unavailable（超過 8 MiB）或 HEAD（例如 submodule）表示取不到基準內容，無從比對，請依檢查項目讀目前的檔案";
const SPEC_HELP = "--spec <檔案>：檔案內容是使用者的原始需求原文與確認過的規格（從對話複製，不轉述）；同一個基準下第一次 --prepare 必須帶，之後沿用，帶了新的就更新";
const portable = (path: string): string => path.replaceAll("\\", "/");
type ReviewRecordOf = Extract<ReviewRecord, { kind: "review" }>;

// --prepare lists what the reviewer must read and remembers the full fingerprint it listed; a later
// --result is refused unless the worktree still matches it, so a pass cannot cover code or documents
// the reviewer never saw. Round 1 lists every change against the baseline; later rounds list only
// what changed since the last review. It also builds the briefs (review-brief.ts) from the stored spec and
// keeps them in the state, where the Claude hooks and --report/--result find them.
// base/since name the comparison point: "absent", a content-copy path, "unavailable" when the file was too
// large to copy, or "HEAD" when a file clean at baseline has no readable blob (a submodule, a failed git).
// The baseline commit equals HEAD here: withWorktreeState reconciles a moved HEAD before the callback runs.
// The state lock is held for the fingerprint and the file lists only; the item search, the Lookup and the
// removed-mention search walk the repository, so they run between two short locks.
function prepareReview(values: Options, root: string, cwd: string, repo: string, requestedRole: ReviewRole): number {
  let spec: string | undefined;
  if (values.has("spec")) {
    const file = option(values, "spec");
    try { spec = readText(resolve(cwd, file)); } catch { return refuse(`review-mark --prepare: 讀不到 --spec 指定的檔案 ${displayText(file)}；${SPEC_HELP}`); }
    if (!spec.trim()) return refuse(`review-mark --prepare: --spec 指定的檔案是空的；${SPEC_HELP}`);
  }
  const first = withWorktreeState(root, repo, (state) => {
    if (spec === undefined && !state.review_spec) return `review-mark --prepare 缺少 --spec：這個基準下還沒有需求與規格。${SPEC_HELP}`;
    if (spec !== undefined) state.review_spec = { text: spec, at: now() };
    const evaluation = evaluate(root, repo, state);
    const previous = state.prepared;
    const preparedAt = now();
    state.prepared = { fingerprint: evaluation.reviewFingerprint, at: preparedAt };
    const reviewed = [...evaluation.code, ...evaluation.docs].sort((left, right) => left.path.localeCompare(right.path));
    const copy = (digest: string): string => digest === DELETED ? "absent" : portable(blobPath(root, repo, digest) ?? "unavailable");
    const reviewsOf = (role: ReviewRole): ReviewRecordOf[] => state.reviews.filter((record): record is ReviewRecordOf => record.kind === "review" && (record.role ?? "code") === role);
    const roles: ReviewRole[] = ["code", ...(evaluation.securityReviewRequired || requestedRole === "security" ? ["security" as const] : [])];
    // Files clean at baseline have no recorded copy; their baseline content comes from the commit, one git call for all of them.
    const cleanPaths = [...new Set([...reviewed.map((change) => change.path), ...roles.flatMap((role) => Object.keys(reviewsOf(role).at(-1)?.file_digests ?? {}))])].filter((path) => state.baseline.file_digests[path] === undefined);
    const committed = baselineCopies(root, repo, state.baseline.head_sha, cleanPaths);
    const baseOf = (path: string, status: string): string => {
      const digest = state.baseline.file_digests[path];
      return digest === undefined ? (status === "added" ? "absent" : portable(committed.get(path) ?? "HEAD")) : copy(digest);
    };
    const scopes = Object.fromEntries(roles.map((role) => {
      const reviews = reviewsOf(role);
      const last = reviews.at(-1);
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
      return [role, { files, round: reviews.length + 1, scope: last ? "delta" as const : "full" as const, previous: last?.findings ?? [] }];
    })) as Record<ReviewRole, { files: FileEntry[]; round: number; scope: "full" | "delta"; previous: ReviewFinding[] }>;
    return {
      fingerprint: evaluation.reviewFingerprint,
      preparedAt,
      previous: previous && { fingerprint: previous.fingerprint, roles: previous.roles },
      spec: state.review_spec!.text,
      base_commit: state.baseline.head_sha,
      roles,
      scopes,
      worktree: repo,
      lookup_paths: evaluation.code.map((change) => change.path),
      removal_files: reviewed.map((change) => ({ path: change.path, status: change.status, base: baseOf(change.path, change.status) })),
      security_review_required: evaluation.securityReviewRequired
    };
  });
  if (typeof first === "string") return refuse(first);
  const docLookup_ = docLookup(repo, first.lookup_paths, true);
  const removed = removedMentionsOf(repo, first.removal_files);
  const built = Object.fromEntries(first.roles.map((role) => {
    const scope = first.scopes[role];
    const { items, truncated } = collectItems(repo, scope.files);
    const checklist = readChecklist(role);
    const context: BriefContext = {
      role, fp12: first.fingerprint.slice(0, 12), spec: first.spec, base_commit: first.base_commit, round: scope.round, scope: scope.scope, diff_hint: DIFF_HINT, risk_checklist: riskChecklistPath(),
      files: scope.files, checklist: checklist.checklist, ...(checklist.missing ? { checklist_missing: checklist.missing } : {}), previous: scope.previous, truncated,
      ...(role === "code" ? { doc_lookup: docLookup_, removed_mentions: removed } : {})
    };
    return [role, buildRoleRun(context, items)];
  })) as Record<ReviewRole, RoleRun>;
  const kept = withWorktreeState(root, repo, (state) => {
    // A prepare that ran in between owns the state; this one's briefs are stale.
    if (!state.prepared || state.prepared.at !== first.preparedAt) return built;
    const old = first.previous?.fingerprint === first.fingerprint ? first.previous.roles ?? {} : {};
    const roles: Partial<Record<ReviewRole, RoleRun>> = { ...old };
    for (const role of first.roles) {
      const before = old[role];
      // The same prepare repeated keeps what was dispatched and reported; so does a role whose review is already recorded.
      const reuse = before && (JSON.stringify(before.parts.map((part) => part.text)) === JSON.stringify(built[role].parts.map((part) => part.text))
        || state.reviews.some((record) => record.kind === "review" && (record.role ?? "code") === role && record.fingerprint === first.fingerprint));
      roles[role] = reuse ? before : built[role];
    }
    state.prepared.roles = roles;
    return roles as Record<ReviewRole, RoleRun>;
  });
  const shown = first.scopes[requestedRole];
  const finalCheckNote = configNote(repo);
  output({
    valid: true,
    worktree: first.worktree,
    base_commit: first.base_commit,
    round: shown.round,
    scope: shown.scope,
    fingerprint: first.fingerprint,
    files: shown.files,
    changed_paths: [...new Set(first.removal_files.map((file) => file.path))],
    security_review_required: first.security_review_required,
    risk_checklist: riskChecklistPath(),
    diff_hint: DIFF_HINT,
    ...(finalCheckNote ? { final_check_note: finalCheckNote } : {}),
    items: Object.fromEntries(first.roles.map((role) => [role, kept[role].items])),
    briefs: first.roles.flatMap((role) => kept[role].parts.map((part) => ({ id: part.id, role, items: part.items, text: part.text }))),
    doc_lookup: docLookup_,
    ...removed
  } as unknown as Parameters<typeof output>[0]);
  return 0;
}

function declineMap(raw: string | boolean | string[] | undefined): Map<string, string> | string {
  const declines = new Map<string, string>();
  for (const entry of raw === undefined ? [] : Array.isArray(raw) ? raw : [String(raw)]) {
    const found = /^(F\d+(?:@\w+(?:#\d+)?)?)\s*[:：]\s*(\S[\s\S]*)$/.exec(entry);
    if (!found) return `--decline 的格式是 <編號>:<理由>（編號取自 reviewer 的 finding，例如 F2），收到 ${displayText(entry)}`;
    declines.set(found[1], found[2].trim());
  }
  return declines;
}

// --report: a reviewer's report handed over by the main agent, for platforms whose hooks cannot collect it.
// The report text is the main agent's word; nothing proves a reviewer wrote it, and on every platform, Claude
// included, the main agent can write one itself. Reports filed this way are marked "report" in the review record.
// A report that breaks the format is refused here rather than filed.
function reportReview(values: Options, root: string, cwd: string, repo: string, role: ReviewRole): number {
  const file = option(values, "report");
  let text: string;
  try { text = readText(resolve(cwd, file)); } catch { return refuse(`review-mark --report: 讀不到 ${displayText(file)}`); }
  const parsed = parseReport(text);
  if (!parsed) return refuse("review-mark --report: 回報裡沒有「## 涵蓋」的項目行（- H1：…）、finding（- F1 [P2] …）或 PASS；請原封不動交回 reviewer 的回報全文");
  if (parsed.problems.length) return refuse(`review-mark --report: 回報格式不符，沒有收下：${parsed.problems.join("；")}。要求 reviewer 依 brief 的「回報格式」重新回報（再派一次 reviewer，重貼 brief），再用 --report 交回新的回報全文`);
  const part = values.has("part") ? option(values, "part") : undefined;
  const recorded = withWorktreeState(root, repo, (state): { refused: string } | { label: string; missing: string[]; findings: number } => {
    const run = state.prepared?.roles?.[role];
    if (!state.prepared || state.prepared.baseline_rebuilt || !run) return { refused: `review-mark --report: 沒有 ${role} 的 brief；先執行 review-mark --prepare${role === "security" ? " --role security" : ""} --spec <檔案>` };
    const labels = run.parts.map((entry) => entry.id.slice(entry.id.lastIndexOf("-") + 1));
    let label: string | undefined;
    if (part === "missing") label = "missing";
    else if (part === undefined) label = labels.length === 1 ? labels[0] : undefined;
    else label = labels.find((candidate) => candidate.split("/")[0] === part);
    if (!label) return { refused: `review-mark --report: ${role} 有 ${labels.length} 份 brief（${labels.join("、")}），用 --part <序號> 指定這份回報屬於哪一份（補看的 brief 用 --part missing）` };
    storeReport(run, label, parsed, now(), "report");
    return { label, missing: missingItems(run).map((item) => item.id), findings: parsed.findings.length };
  });
  if ("refused" in recorded) return refuse(recorded.refused);
  output({ valid: true, recorded: "report", role, part: recorded.label, covered: Object.keys(parsed.covered).length, findings: recorded.findings, missing: recorded.missing });
  return 0;
}

const MODE_HELP = "review-mark takes exactly one of --prepare --spec <file>, --report <file> --role code|security [--part <n>], --result pass|fail --summary \"<review result>\" [--decline <id>:<reason>] or --skip-reason \"<why this is a purely non-logic change>\"";

export function reviewMark(values: Options): number {
  const { root, cwd, repo } = context(values);
  if (!repo) return refuse(`review-mark: ${cwd} is not inside a git work tree`);
  const summary = option(values, "summary").trim();
  const skipReason = option(values, "skip-reason").trim();
  const prepare = flag(values, "prepare");
  const report = values.has("report");
  const rawResult = values.has("result") ? option(values, "result") : undefined;
  const rawRole = values.has("role") ? option(values, "role") : undefined;
  if ([prepare, !!summary, !!skipReason, report].filter(Boolean).length !== 1) return refuse(MODE_HELP);
  if (summary && rawResult !== "pass" && rawResult !== "fail") return refuse("review-mark --summary requires --result pass (every item reported and every finding declined) or --result fail (findings to fix; recorded as the next round's delta base)");
  if (!summary && rawResult !== undefined) return refuse("review-mark: --result is only used with --summary");
  if (rawRole !== undefined && !summary && !prepare && !report) return refuse("review-mark: --role is only used with --prepare, --report or --result and --summary");
  if (rawRole !== undefined && rawRole !== "code" && rawRole !== "security") return refuse("review-mark: --role must be code or security");
  if (values.has("spec") && !prepare) return refuse("review-mark: --spec is only used with --prepare");
  if (values.has("part") && !report) return refuse("review-mark: --part is only used with --report");
  if (values.has("decline") && rawResult !== "pass") return refuse("review-mark: --decline is only used with --result pass; a finding to fix is recorded with --result fail");
  const result = rawResult as ReviewResult | undefined;
  const role: ReviewRole = (rawRole as ReviewRole | undefined) ?? "code";
  if (prepare) return prepareReview(values, root, cwd, repo, role);
  if (report) return reportReview(values, root, cwd, repo, role);
  const declines = declineMap(values.get("decline"));
  if (typeof declines === "string") return refuse(declines);
  const recorded = withWorktreeState(root, repo, (state): { refused: string } | { fingerprint: string; round: number; file_count: number; warnings: string[]; report_sources?: string[] } => {
    const evaluation = evaluate(root, repo, state);
    const reviewed = [...evaluation.code, ...evaluation.docs];
    const warnings: string[] = [];
    if (summary && !state.prepared) return { refused: "review-mark --result: run review-mark --prepare first; the result is recorded against the scope --prepare listed" };
    if (summary && state.prepared?.baseline_rebuilt) return { refused: "review-mark --result: the baseline was rebuilt after the last review-mark --prepare (HEAD moved, a new session started on passed changes, or the last round passed), so that scope no longer applies; run review-mark --prepare again and review the new scope before recording a result" };
    if (summary && state.prepared?.fingerprint !== evaluation.reviewFingerprint) return { refused: "review-mark --result: code or documents changed after the last review-mark --prepare, so the reviewer did not see them; run review-mark --prepare again and review the new scope before recording a result" };
    let findings: ReviewFinding[] | undefined;
    let sources: ReportSource[] = [];
    if (summary) {
      const run = state.prepared?.roles?.[role];
      sources = run ? reportSources(run) : [];
      findings = run ? findingsOf(run) : [];
      if (result === "pass") {
        if (!run) return { refused: `review-mark --result pass: 沒有 ${role} 的 brief，沒有回報可核對；先執行 review-mark --prepare${role === "security" ? " --role security" : ""} --spec <檔案>，派 reviewer` };
        if (!run.reports.length) return { refused: `review-mark --result pass: ${role} 還沒有收到任何 reviewer 的回報；派 reviewer（Claude 的 hook 會換入 brief 並收下回報；Codex 與 Antigravity 把 brief 原封不動交給 reviewer，再用 review-mark --report 交回回報）` };
        const missing = missingItems(run);
        const rejected = rejectedReports(run);
        const rejectedNote = rejected.length ? `；已退回回報格式不符的 ${rejected.length} 份（${[...new Set(rejected.flatMap((report) => report.problems ?? []))].map(displayText).join("；")}），要求 reviewer 依 brief 的「回報格式」重新回報` : "";
        if (missing.length) return { refused: `review-mark --result pass: ${role} 的回報沒有涵蓋這些檢查項目：${missing.map((item) => item.id).join("、")}（涵蓋行要寫「已檢查」才算）${rejectedNote}。再派一次 reviewer（hook 會只給缺漏項目的 brief；Codex 與 Antigravity 貼 review-mark --prepare 輸出的 brief 後用 --report 交回回報），涵蓋後再記 pass` };
        // A rejected report may hold findings the grammar could not read: with no accepted report at all there is nothing
        // to pass on, even when nothing is missing (a scope with no check items has nothing to miss).
        if (rejected.length === run.reports.length) return { refused: `review-mark --result pass: ${role} 有回報格式不符${rejectedNote}。再派一次 reviewer 重新回報後再記 pass` };
        const unknown = [...declines.keys()].filter((id) => !findings!.some((finding) => finding.id === id));
        if (unknown.length) return { refused: `review-mark --result pass: --decline 指到不存在的 finding：${unknown.join("、")}；現有的 finding 編號：${findings.map((finding) => finding.id).join("、") || "（無）"}` };
        const open = findings.filter((finding) => !declines.has(finding.id));
        if (open.length) return { refused: `review-mark --result pass: 這些 finding 還沒有處置：${open.map((finding) => `${finding.id} [${finding.level}] ${displayText(finding.text)}`).join("；")}。要修的記 --result fail、修正後進下一輪；不修的用 --decline <編號>:<理由> 寫明理由（可重複）` };
        findings = findings.map((finding) => ({ ...finding, declined: declines.get(finding.id)! }));
        for (const finding of findings) if (finding.level === "P1") warnings.push(`${finding.id} 是 P1 卻不修；P1 不修須經使用者同意，結束回報要寫明`);
      }
      // The reviewed content is kept so the next round can be reviewed as a delta against it.
      captureBlobs(root, repo, reviewed.filter((change) => change.digest !== DELETED).map((change) => change.path));
      state.reviews.push({ kind: "review", result: result as ReviewResult, role, summary, fingerprint: evaluation.reviewFingerprint, file_digests: Object.fromEntries(reviewed.map((change) => [change.path, change.digest])), ...(findings.length ? { findings } : {}), ...(sources.length ? { report_sources: sources } : {}), at: now() });
    } else state.reviews.push({ kind: "skip", reason: skipReason, fingerprint: evaluation.reviewFingerprint, at: now() });
    return { fingerprint: evaluation.reviewFingerprint, round: state.reviews.filter((record) => record.kind === "review").length, file_count: reviewed.length, warnings, ...(sources.length ? { report_sources: sources } : {}) };
  });
  if ("refused" in recorded) return refuse(recorded.refused);
  const { warnings, ...rest } = recorded;
  const allWarnings = [...warnings, ...(recorded.file_count ? [] : ["no code or document change against the baseline"])];
  output({ valid: true, recorded: summary ? "review" : "skip", ...(result ? { result, role } : {}), ...rest, ...(allWarnings.length ? { warnings: allWarnings } : {}) });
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
