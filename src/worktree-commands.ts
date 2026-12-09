// v8 CLI records for the stop hook: check-run, review-mark and pause. Each one locates the worktree
// from --cwd and computes fingerprints itself; no fingerprint is ever taken from input.
import { realpathSync } from "node:fs";
import { relative, resolve } from "node:path";
import { flag, now, option, output, runCommand, stateRoot } from "./core.js";
import {
  Change, DELETED, ReviewResult, ReviewRole, RunRecord, activeRuns, baselineCopies, blobPath, captureBlobs, classify, commandKey, displayText, docLookup, evaluate, quoteArg, recordsDirectory, removedMentionsOf, riskChecklistPath, withWorktreeState, worktreeRoot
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

// Code paths whose content differs between two evaluations against the same baseline.
function rewritten(before: Change[], after: Change[]): string[] {
  const then = new Map(before.map((change) => [change.path, change.digest]));
  const current = new Map(after.map((change) => [change.path, change.digest]));
  return [...new Set([...then.keys(), ...current.keys()])].filter((path) => then.get(path) !== current.get(path)).sort();
}

// Runs one check through the scratch supervisor (isolated TEMP) and records its exit code against the code fingerprint. The fingerprint is taken
// before and after the run: a result is recorded only when both agree, because a run that rewrote
// the code (a formatter, a generator) checked something other than what is left behind. A refused
// result names the rewritten paths, since a file every run rewrites keeps it from ever counting.
// --none records that the project has no runnable check; --withdraw takes a mistyped or obsolete
// command out of condition A until it runs again, but never stands in for a passing check.
export function checkRun(values: Options, argv: string[]): number {
  const { root, cwd, repo } = context(values);
  if (!repo) return refuse(`check-run: ${cwd} is not inside a git work tree`);
  const reason = option(values, "reason").trim();
  if (values.has("withdraw")) {
    if (!flag(values, "withdraw")) return refuse("check-run: --withdraw takes the command after --, e.g. agent-workflow check-run --withdraw --reason \"<why>\" -- npm run tset");
    if (flag(values, "none")) return refuse("check-run: --withdraw cannot be combined with --none");
    if (!argv.length) return refuse("check-run: --withdraw requires the recorded command after --");
    if (!reason) return refuse("check-run: --withdraw requires --reason \"<why the command is mistyped or no longer applies>\"");
    // Matched exactly as check-run records a run: the same argv from the same directory.
    const withdrawn = { kind: "withdrawn" as const, command: argv, cwd: relative(repo, cwd).replaceAll("\\", "/") || ".", reason, at: now() };
    const found = withWorktreeState(root, repo, (state) => {
      if (!activeRuns(state.checks).some((record) => commandKey(record) === commandKey(withdrawn))) return false;
      state.checks.push(withdrawn);
      return true;
    });
    if (!found) return refuse(`check-run --withdraw: no recorded check-run of ${argv.map(quoteArg).join(" ")} from ${withdrawn.cwd} against the current baseline (it may already be withdrawn); --cwd and the command must match the original run`);
    output({ valid: true, withdrawn: argv.map(quoteArg).join(" "), cwd: withdrawn.cwd, reason });
    return 0;
  }
  if (flag(values, "none")) {
    if (argv.length) return refuse("check-run: --none records that the project has no runnable check; do not pass a command with it");
    if (!reason) return refuse("check-run: --none requires --reason \"<why this project has no runnable check>\"");
    const recorded = withWorktreeState(root, repo, (state) => {
      const evaluation = evaluate(root, repo, state);
      const ran = activeRuns(state.checks).length > 0;
      state.checks.push({ kind: "none", reason, fingerprint: evaluation.checkFingerprint, at: now() });
      return { fingerprint: evaluation.checkFingerprint, ran };
    });
    output({ valid: true, none: true, reason, fingerprint: recorded.fingerprint, ...(recorded.ran ? { warnings: ["checks already ran against this baseline; --none counts only while no check has run"] } : {}) });
    return 0;
  }
  if (reason) return refuse("check-run: --reason is only used with --none");
  if (!argv.length) return refuse("check-run requires a command after --, e.g. agent-workflow check-run -- npm test; a project with no runnable check uses --none --reason \"<why>\"");
  // The baseline has to exist before the command runs, or its own effects would become the baseline.
  const before = withWorktreeState(root, repo, (state) => evaluate(root, repo, state).code);
  const result = runCommand(argv, cwd, { root, inherit: true });
  const exitCode = result.status ?? 1;
  const passed = !result.error && result.status === 0;
  const recorded = withWorktreeState(root, repo, (state) => {
    const evaluation = evaluate(root, repo, state);
    const fingerprint = evaluation.checkFingerprint;
    const changed = rewritten(before, evaluation.code);
    if (changed.length) return { fingerprint, stable: false, changed };
    state.checks.push({ kind: "run", command: argv, cwd: relative(repo, cwd).replaceAll("\\", "/") || ".", exit_code: exitCode, passed, fingerprint, at: now() });
    return { fingerprint, stable: true, changed };
  });
  const listed = `${recorded.changed.slice(0, LIST_LIMIT).map(displayText).join(", ")}${recorded.changed.length > LIST_LIMIT ? ` and ${recorded.changed.length - LIST_LIMIT} more` : ""}`;
  const errors = [
    ...(result.error ? [result.error.message] : []),
    ...(recorded.stable ? [] : [`check-run: the code changed while the command ran, so this result is not recorded. Changed during the run: ${listed}. A formatter or generator settles once the same command runs again; an output file every run rewrites (coverage, a junit report, a log) never does: add it to .gitignore, or tell the user`])
  ];
  output({ valid: passed && recorded.stable, recorded: recorded.stable, command: argv.map(quoteArg).join(" "), exit_code: exitCode, fingerprint: recorded.fingerprint, ...(errors.length ? { errors } : {}) });
  return passed && recorded.stable ? 0 : exitCode || 1;
}


type FileEntry = { path: string; class: string; status: string; base: string; since?: string };

// --prepare lists what the reviewer must read and remembers the full fingerprint it listed; a later
// --result is refused unless the worktree still matches it, so a pass cannot cover code or documents
// the reviewer never saw. Round 1 lists every change against the baseline; later rounds list only
// what changed since the last review.
// base/since name the comparison point: "absent", a content-copy path, "unavailable" when the file was too
// large to copy, or "HEAD" when a file clean at baseline has no readable blob (a submodule, a failed git).
// The baseline commit equals HEAD here: withWorktreeState reconciles a moved HEAD before the callback runs.
export function reviewMark(values: Options): number {
  const { root, cwd, repo } = context(values);
  if (!repo) return refuse(`review-mark: ${cwd} is not inside a git work tree`);
  const summary = option(values, "summary").trim();
  const skipReason = option(values, "skip-reason").trim();
  const prepare = flag(values, "prepare");
  const rawResult = values.has("result") ? option(values, "result") : undefined;
  const rawRole = values.has("role") ? option(values, "role") : undefined;
  if ([prepare, !!summary, !!skipReason].filter(Boolean).length !== 1) return refuse("review-mark takes exactly one of --prepare, --result pass|fail --summary \"<review result>\" or --skip-reason \"<why this is a purely non-logic change>\"");
  if (summary && rawResult !== "pass" && rawResult !== "fail") return refuse("review-mark --summary requires --result pass (no finding left to fix) or --result fail (findings to fix; recorded as the next round's delta base)");
  if (!summary && rawResult !== undefined) return refuse("review-mark: --result is only used with --summary");
  if (rawRole !== undefined && !summary && !prepare) return refuse("review-mark: --role is only used with --prepare or --result and --summary");
  if (rawRole !== undefined && rawRole !== "code" && rawRole !== "security") return refuse("review-mark: --role must be code or security");
  const result = rawResult as ReviewResult | undefined;
  const role: ReviewRole = (rawRole as ReviewRole | undefined) ?? "code";
  if (prepare) {
    // The Lookup and the removed-mention search walk the repository, so they run after the state lock is released.
    const prepared = withWorktreeState(root, repo, (state) => {
      const evaluation = evaluate(root, repo, state);
      state.prepared = { fingerprint: evaluation.reviewFingerprint, at: now() };
      const reviewed = [...evaluation.code, ...evaluation.docs].sort((left, right) => left.path.localeCompare(right.path));
      // Forward slashes: Windows accepts them, and a Codex reviewer's command allow list has no backslash.
      const portable = (path: string): string => path.replaceAll("\\", "/");
      const copy = (digest: string): string => digest === DELETED ? "absent" : portable(blobPath(root, repo, digest) ?? "unavailable");
      const reviews = state.reviews.filter((record): record is Extract<typeof record, { kind: "review" }> => record.kind === "review" && (record.role ?? "code") === role);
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
      const latest = new Map<string, RunRecord>();
      for (const record of activeRuns(state.checks)) latest.set(commandKey(record), record);
      const checks = [
        ...[...latest.values()].map((record) => ({ command: record.command.map(quoteArg).join(" "), cwd: record.cwd, exit_code: record.exit_code, passed: record.passed, current: record.fingerprint === evaluation.checkFingerprint, at: record.at })),
        ...state.checks.filter((record) => record.kind === "none").map((record) => ({ none: true, reason: record.kind === "none" ? record.reason : "", current: record.fingerprint === evaluation.checkFingerprint, at: record.at }))
      ];
      return {
        valid: true,
        worktree: repo,
        records_directory: recordsDirectory(root, repo),
        base_commit: state.baseline.head_sha,
        round: reviews.length + 1,
        scope: last ? "delta" : "full",
        fingerprint: evaluation.reviewFingerprint,
        files,
        changed_paths: reviewed.map((change) => change.path),
        checks,
        withdrawn_checks: state.checks.flatMap((record) => record.kind === "withdrawn" ? [{ command: record.command.map(quoteArg).join(" "), cwd: record.cwd, reason: record.reason, at: record.at }] : []),
        lookup_paths: evaluation.code.map((change) => change.path),
        removal_files: reviewed.map((change) => ({ path: change.path, status: change.status, base: baseOf(change.path, change.status) })),
        security_review_required: evaluation.securityReviewRequired,
        risk_checklist: riskChecklistPath(),
        diff_hint: "base/since 是內容副本路徑時：Claude reviewer 用 Read 讀副本與目前的檔案比對，Codex reviewer 用 cat（或 git --no-pager diff --no-index -- <副本> <檔案>）；absent 表示當時檔案不存在，直接讀全文；unavailable（超過 8 MiB）或 HEAD（例如 submodule）表示取不到基準內容，請主 agent 在派工指示提供內容"
      };
    });
    const { lookup_paths: lookupPaths, removal_files: removalFiles, ...rest } = prepared;
    output({ ...rest, doc_lookup: docLookup(repo, lookupPaths, true), ...removedMentionsOf(repo, removalFiles) } as unknown as Parameters<typeof output>[0]);
    return 0;
  }
  const recorded = withWorktreeState(root, repo, (state): { refused: string } | { fingerprint: string; round: number; file_count: number } => {
    const evaluation = evaluate(root, repo, state);
    const reviewed = [...evaluation.code, ...evaluation.docs];
    if (summary && !state.prepared) return { refused: "review-mark --result: run review-mark --prepare first; the result is recorded against the scope --prepare listed" };
    if (summary && state.prepared?.baseline_rebuilt) return { refused: "review-mark --result: the baseline was rebuilt after the last review-mark --prepare (HEAD moved, a new session started on passed changes, or the last round passed), so that scope no longer applies; run review-mark --prepare again and review the new scope before recording a result" };
    if (summary && state.prepared?.fingerprint !== evaluation.reviewFingerprint) return { refused: "review-mark --result: code or documents changed after the last review-mark --prepare, so the reviewer did not see them; run review-mark --prepare again and review the new scope before recording a result" };
    if (summary) {
      // The reviewed content is kept so the next round can be reviewed as a delta against it.
      captureBlobs(root, repo, reviewed.filter((change) => change.digest !== DELETED).map((change) => change.path));
      state.reviews.push({ kind: "review", result: result as ReviewResult, role, summary, fingerprint: evaluation.reviewFingerprint, file_digests: Object.fromEntries(reviewed.map((change) => [change.path, change.digest])), at: now() });
    } else state.reviews.push({ kind: "skip", reason: skipReason, fingerprint: evaluation.reviewFingerprint, at: now() });
    return { fingerprint: evaluation.reviewFingerprint, round: state.reviews.filter((record) => record.kind === "review").length, file_count: reviewed.length };
  });
  if ("refused" in recorded) return refuse(recorded.refused);
  output({ valid: true, recorded: summary ? "review" : "skip", ...(result ? { result, role } : {}), ...recorded, ...(recorded.file_count ? {} : { warnings: ["no code or document change against the baseline"] }) });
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
