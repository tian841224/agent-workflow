// Per-worktree enforcement state for the v8 stop hook: the baseline snapshot every change is
// measured against, the check/review/pause records, and the pass/block evaluation built on them.
// State is keyed by worktree, not by session, because final-check, review-mark and pause run from a
// shell and never see a hook payload's session id.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, posix, relative, resolve } from "node:path";
import { JsonObject, git, gitAccepts, hookSessionId, normal, now, readJson, safeToOpen, sha256, stableId, stateRoot, withFileLock, writeAtomic, writeJson } from "./core.js";
import type { DocRef, RoleRun } from "./review-brief.js";
import { lookupDocs, relatedUnindexed } from "./doc-index.js";
import { isCiFile, isTestFile, isTestSource } from "./test-plan.js";

export type FileClass = "code" | "doc" | "other";
export type Digests = Record<string, string>;
export type Snapshot = { head_sha: string; file_digests: Digests };
// The latest final-check: the code fingerprint it ran against, the commands it ran (the agent's, in the order given) up to
// the first failure, and the changed CI files it could not exercise.
export type FinalCheckRecord = { fingerprint: string; passed: boolean; commands: { command: string; exit_code: number }[]; ci_only_files: string[]; at: string };
// Only a "pass" review satisfies condition A; a "fail" review is kept as the next round's delta base.
export type ReviewResult = "pass" | "fail";
export type ReviewRole = "code" | "security";
export type SecurityAnswer = "yes" | "no";
// report: a hook read the reviewer's report. dispatched: a reviewer was dispatched but its report was not read. unverified:
// the platform has no hook that sees a dispatch, so the result rests on the main agent's word.
export type ReviewEvidence = "report" | "dispatched" | "unverified";
export type ReviewRecord =
  // security_boundary: the code reviewer's judgement of whether the change hits one of the touch points review-checklists.md
  // lists (authorization, secrets or personal data, money, unguarded external input, a loosened check); "yes" makes a
  // security review necessary once the code review has passed.
  // check_fingerprint: the code alone (no documents) when the record was made, so a later change that touched only
  // documents can be matched to it; records from before this field never match.
  // evidence: what the hooks saw of the reviewer behind this result (see ReviewEvidence).
  // carried_code: on a security review of a fix the main agent judged to be security alone, its reason for carrying the
  // passed code review over, and whether the security reviewer asked for a code review after all.
  | { kind: "review"; result: ReviewResult; role?: ReviewRole; summary: string; fingerprint: string; file_digests: Digests; security_boundary?: SecurityAnswer; check_fingerprint?: string; evidence?: ReviewEvidence; carried_code?: { reason: string; needed: SecurityAnswer }; at: string }
  // A self review by the main agent. paths: the changed files it covered, which tell a commit of a part of them from a pull.
  // program_unchanged: since the last review only documents and tests had changed.
  | { kind: "skip"; reason: string; fingerprint: string; paths?: string[]; check_fingerprint?: string; program_unchanged?: boolean; at: string };
export type ReviewEntry = Extract<ReviewRecord, { kind: "review" }>;
export type WorktreeState = {
  version: 1;
  worktree: string;
  baseline: Snapshot & { created_at: string; origin: string };
  unconfirmed_paths?: string[];
  // Sessions that edited code since the baseline; Stop lets through a session that is not in it (see isForeignSession).
  editor_sessions?: string[];
  // The last shell command seen before it ran: the session that ran it and the code fingerprint at that moment. The next
  // hook compares it with the worktree; a change makes that session an editor (see resolveShellProbe).
  shell_probe?: { session: string; fingerprint: string; file_digests?: Digests };
  final_check?: FinalCheckRecord;
  reviews: ReviewRecord[];
  // fingerprint: the code when the pause was recorded. It holds for every stop until that code changes or the review or
  // the final check is taken up again. reasons_told: what tellOnce has already told a session.
  pause: { reason: string; at: string; fingerprint: string } | null;
  reasons_told?: { key: string; session: string }[];
  // When each role's review was last prepared against this baseline. It has to be answered by a result recorded since, on
  // whatever version, even after a later --prepare replaced that brief.
  review_prepared_at?: Partial<Record<ReviewRole, string>>;
  // The full fingerprint the last review-mark --prepare handed to the reviewer; a review result is
  // accepted only while the worktree still matches it. baseline_rebuilt marks a --prepare taken
  // against a baseline that has since been rebuilt, which no result can use any more.
  // roles holds the briefs of this --prepare and the code reviewer's security-boundary answer (see review-brief.ts).
  prepared: { fingerprint: string; at: string; baseline_rebuilt?: true; roles?: Partial<Record<ReviewRole, RoleRun>> } | null;
  // The full spec with its examples, copied verbatim into every reviewer brief; kept for the lifetime of the baseline, so only
  // the first --prepare against a baseline has to supply it. changes: how many records `reviews` held at each change of its
  // content (see specBody); the reviews before the last one were made against an earlier spec.
  review_spec?: { text: string; at: string; changes?: number[] };
  // The user decided how to go on after REMIND_ROUNDS failed versions or more; the count starts over from here.
  reconfirmed?: { text: string; at: string };
  // One-shot messages for the next stop-check, e.g. that a HEAD move absorbed unpassed changes.
  notices: string[];
  // Consecutive stop-check blocks over the same missing items; cleared whenever a stop is let through.
  stop_blocks: { count: number; signature: string } | null;
  // Only needed while a completed state read could not remove the interrupted busy streak.
  busy_seen_at?: string;
  // An exact path can match a card that its directory or a sibling did not. Only shown documents are shared across paths.
  lookups?: Record<string, { files: string[]; docs: string[] }>;
  updated_at: string;
};
export type ChangeStatus = "added" | "modified" | "deleted";
export type Change = { path: string; class: FileClass; status: ChangeStatus; digest: string };

// Digest sentinels for paths that have no file content to hash.
export const DELETED = "deleted";
const DIRECTORY = "directory";
// Larger files keep a digest but no content copy, so a review sees them only as "changed".
const COPY_LIMIT_BYTES = 8 * 1024 * 1024;
export const DOC_ROOT = "docs";

const DOC_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".rst", ".adoc"]);
const INSTRUCTION_NAMES = new Set(["agents.md", "agents.override.md", "claude.md", "claude.local.md", "gemini.md", "skill.md"]);
// Platform configuration directories: any markdown inside them (commands, prompts, rules) steers an
// agent. `.agent` is where Antigravity keeps workspace rules and workflows (not checked against its
// documentation; counting it as code only makes the check stricter).
const AGENT_DIRECTORIES = new Set([".claude", ".codex", ".gemini", ".agents", ".agent"]);
// Build and dependency manifests that happen to use the .txt extension, including pip's
// requirements/<name>.txt layout.
const MANIFEST_TXT = /^(cmakelists\.txt|requirements.*\.txt|constraints.*\.txt)$/;
const MANIFEST_TXT_DIRECTORY = "requirements";
const VCS_EDITOR_NAMES = new Set([".gitignore", ".gitattributes", ".editorconfig"]);
const EDITOR_DIRECTORIES = new Set([".vscode", ".idea"]);
const EDITOR_SUFFIXES = [".code-workspace", ".sublime-project", ".sublime-workspace"];
const IMAGE_EXTENSIONS = new Set([".png", ".jpg", ".jpeg", ".gif", ".svg", ".webp", ".ico", ".bmp", ".avif", ".tif", ".tiff"]);

// Classifies by file type, not by project configuration: docs, VCS/editor settings and images are
// not code; markdown that steers an agent (entry files, platform directories, skills and a skill's
// reference files) is, and so is a build manifest named .txt. Names compare case-insensitively.
// `knownSkills` (from skillDirectories) lets a SKILL.md that was just deleted still mark its
// directory as a skill.
export function classify(repo: string, path: string, knownSkills: Set<string> = new Set()): FileClass {
  const name = posix.basename(path).toLowerCase();
  const extension = posix.extname(name);
  const directories = path.split("/").slice(0, -1).map((segment) => segment.toLowerCase());
  if (INSTRUCTION_NAMES.has(name)) return "code";
  if (extension === ".txt" && (MANIFEST_TXT.test(name) || directories.at(-1) === MANIFEST_TXT_DIRECTORY)) return "code";
  if (extension === ".md" && directories.some((segment) => AGENT_DIRECTORIES.has(segment))) return "code";
  if (DOC_EXTENSIONS.has(extension)) return extension === ".md" && insideSkill(repo, path, knownSkills) ? "code" : "doc";
  if (VCS_EDITOR_NAMES.has(name) || IMAGE_EXTENSIONS.has(extension) || EDITOR_SUFFIXES.some((suffix) => name.endsWith(suffix))) return "other";
  if (directories.some((segment) => EDITOR_DIRECTORIES.has(segment))) return "other";
  return "code";
}

// Directories of the SKILL.md files among `paths`, computed once per evaluation.
export function skillDirectories(paths: Iterable<string>): Set<string> {
  return new Set([...paths].filter((item) => posix.basename(item).toLowerCase() === "skill.md").map((item) => posix.dirname(item)));
}

function insideSkill(repo: string, path: string, knownSkills: Set<string>): boolean {
  for (let directory = posix.dirname(path); ; directory = posix.dirname(directory)) {
    if (knownSkills.has(directory) || hasSkillFile(repo, directory)) return true;
    if (directory === "." || directory === "/") return false;
  }
}
// A skill file under any spelling of SKILL.md, also on a case-sensitive filesystem.
function hasSkillFile(repo: string, directory: string): boolean {
  const file = safeToOpen(repo, posix.join(directory, "SKILL.md"));
  if (!file) return false;
  try { return readdirSync(dirname(file), { withFileTypes: true }).some((item) => item.isFile() && item.name.toLowerCase() === "skill.md"); } catch { return false; }
}

export function worktreeRoot(cwd: string): string | undefined {
  const result = git(cwd, ["rev-parse", "--show-toplevel"]);
  return result.status === 0 && result.stdout.trim() ? resolve(result.stdout.trim()) : undefined;
}

// Git emits NUL-delimited records, so spaces and newlines in a worktree path stay literal.
export function registeredWorktrees(repo: string): { path: string; branch: string }[] {
  const listing = git(repo, ["worktree", "list", "--porcelain", "-z"]);
  if (listing.status !== 0) return [];
  return listing.stdout.split("\0\0").flatMap(record => {
    const [entry, ...fields] = record.split("\0");
    if (!entry.startsWith("worktree ") || fields.includes("bare") || fields.some(field => /^prunable( |$)/.test(field))) return [];
    const branch = fields.find(field => field.startsWith("branch refs/heads/"))?.slice("branch refs/heads/".length);
    return [{ path: resolve(entry.slice("worktree ".length)), branch: branch ?? "detached HEAD" }];
  }).sort((a, b) => b.path.length - a.path.length);
}

export function headSha(repo: string): string {
  const result = git(repo, ["rev-parse", "--verify", "-q", "HEAD"]);
  return result.status === 0 ? result.stdout.trim() : "";
}

export function worktreeKey(repo: string): string { return stableId(normal(repo)); }
export function statePath(root: string, repo: string): string { return join(root, "worktrees", `${worktreeKey(repo)}.json`); }
export function blobDirectory(root: string, repo: string): string { return join(root, "worktrees", worktreeKey(repo), "blobs"); }

// A gitlink (a registered submodule) is identified by its checked-out commit plus its own dirty
// entries with their content digests. Status names alone would miss a second edit to a file that is
// already dirty. The same formula with no dirty entry stands for a commit's recorded gitlink.
export function gitlinkDigest(commit: string, dirty: string): string { return sha256(`gitlink:${commit}:${sha256(dirty)}`); }

function submoduleDigest(absolute: string): string {
  const probe = git(absolute, ["rev-parse", "--show-toplevel", "HEAD"]);
  const [top, commit] = probe.stdout.split(/\r?\n/);
  // A directory whose .git git does not accept as its own repository is not a submodule; git -C
  // would otherwise answer for the enclosing repository.
  if (probe.status !== 0 || normal(top || "") !== normal(absolute)) return DIRECTORY;
  try {
    const dirty = [...scanDirty(absolute)].map(([path, entry]) => `${path}\0${entry.digest}`).sort().join("\n");
    return gitlinkDigest(commit.trim(), dirty);
  } catch { return `unreadable:submodule:${commit.trim()}`; }
}

const missing = (error: unknown): boolean => ["ENOENT", "ENOTDIR"].includes(String((error as NodeJS.ErrnoException).code));

// A file that cannot be read (EACCES, EPERM, too large for one buffer) still gets a stable digest
// from its metadata, so one such file cannot make every evaluation throw and the stop fail open.
// A file below a link that leads to another network share counts as deleted, as git sees it below any symbolic link.
function readContent(repo: string, path: string): { digest: string; content?: Buffer } {
  const absolute = safeToOpen(repo, path);
  if (!absolute) return { digest: DELETED };
  let stat;
  try { stat = lstatSync(absolute); }
  catch (error) { return { digest: missing(error) ? DELETED : `unreadable:${String((error as NodeJS.ErrnoException).code || "error")}` }; }
  try {
    if (stat.isSymbolicLink()) return { digest: sha256(`symlink:${readlinkSync(absolute)}`) };
    if (stat.isDirectory()) return { digest: existsSync(join(absolute, ".git")) ? submoduleDigest(absolute) : DIRECTORY };
    const content = readFileSync(absolute);
    return { digest: sha256(content), content };
  } catch (error) {
    return { digest: missing(error) ? DELETED : `unreadable:${stat.size}:${stat.mtimeMs}` };
  }
}

// Content copies are addressed by digest, so a file captured twice is stored once.
function storeBlob(blobs: string, digest: string, content: Buffer | undefined): void {
  if (!content || content.length > COPY_LIMIT_BYTES) return;
  const target = join(blobs, digest);
  if (!existsSync(target)) writeAtomic(target, content);
}

export function captureBlobs(root: string, repo: string, paths: string[]): void {
  const blobs = blobDirectory(root, repo);
  for (const path of paths) { const { digest, content } = readContent(repo, path); storeBlob(blobs, digest, content); }
}

// The baseline commit's content of paths that were clean at baseline, stored like any other copy so a reader
// without git can open it. Only review-mark --prepare calls it, never a hook. A path maps to its copy, or to
// "unavailable" when the file is over the copy limit; a path that is not a readable blob (a gitlink, a missing
// path, a failed git, a name with a line break) is left out.
export function baselineCopies(root: string, repo: string, commit: string, paths: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const [path, found] of readCommitObjects(repo, commit, paths, COPY_LIMIT_BYTES)) {
    if (typeof found === "string" || found.type !== "blob") continue;
    if (!found.content) { result.set(path, "unavailable"); continue; }
    const digest = sha256(found.content);
    storeBlob(blobDirectory(root, repo), digest, found.content);
    const copy = blobPath(root, repo, digest);
    if (copy) result.set(path, copy);
  }
  return result;
}

export function blobPath(root: string, repo: string, digest: string): string | undefined {
  const path = join(blobDirectory(root, repo), digest);
  return existsSync(path) ? path : undefined;
}

// Paths that differ from HEAD (tracked edits and untracked files git does not ignore) with their
// current digest. A path absent from the map has HEAD's content. Nested repositories are skipped.
type Dirty = Map<string, { digest: string; inHead: boolean }>;
function scanDirty(repo: string, blobs?: string): Dirty {
  // --ignore-submodules=none: a submodule's ignore setting (.gitmodules or config) must not hide its edits.
  const result = git(repo, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--ignore-submodules=none"]);
  if (result.status !== 0) throw new Error(`git status failed in ${repo}: ${result.stderr.trim()}`);
  const dirty: Dirty = new Map();
  for (const entry of result.stdout.split("\0")) {
    if (entry.length < 4) continue;
    const code = entry.slice(0, 2); const path = entry.slice(3);
    if (path.endsWith("/")) continue;
    const { digest, content } = readContent(repo, path);
    if (blobs) storeBlob(blobs, digest, content);
    dirty.set(path, { digest, inHead: code[0] !== "?" && code[0] !== "A" });
  }
  return dirty;
}

function snapshot(root: string, repo: string): Snapshot {
  const head_sha = headSha(repo);
  const dirty = scanDirty(repo, blobDirectory(root, repo));
  return { head_sha, file_digests: Object.fromEntries([...dirty].map(([path, entry]) => [path, entry.digest]).sort(([left], [right]) => left.localeCompare(right))) };
}

// Changes relative to a baseline taken at the same HEAD.
function diffAgainst(repo: string, baseline: Digests, dirty: Dirty): Change[] {
  const paths = new Set([...Object.keys(baseline), ...dirty.keys()]);
  const skills = skillDirectories(paths);
  const changes: Change[] = [];
  for (const path of [...paths].sort()) {
    const before = baseline[path];
    const after = dirty.get(path);
    let digest: string; let status: ChangeStatus;
    if (after) {
      if (before === after.digest) continue;
      digest = after.digest;
      status = digest === DELETED ? "deleted" : before === DELETED || (before === undefined && !after.inHead) ? "added" : "modified";
    } else {
      // Dirty at baseline, no longer dirty: the file now matches HEAD, or it was an untracked file that is gone.
      digest = readContent(repo, path).digest;
      if (digest === before) continue;
      status = digest === DELETED ? "deleted" : before === DELETED ? "added" : "modified";
    }
    const fileClass = classify(repo, path, skills);
    if (fileClass !== "other") changes.push({ path, class: fileClass, status, digest });
  }
  return changes;
}

function fingerprint(changes: Change[]): string {
  return sha256(changes.map((change) => `${change.path}\0${change.digest}`).sort().join("\n"));
}

export type Missing = { item: "check" | "review" | "baseline" | "worktree"; detail: string; remedy: string };
export type Evaluation = {
  changes: Change[];
  code: Change[];
  docs: Change[];
  checkFingerprint: string;
  reviewFingerprint: string;
  // True when the change needs a security review: a code review of this baseline said so, or one was prepared or recorded.
  securityReviewRequired: boolean;
  // The first changed file no self review can cover (SQL, migrations, configuration, CI).
  requiredReviewPath?: string;
  // The code review is settled for the current code and documents, by a reviewer, a carried pass or a self review.
  codeSettled: boolean;
  // The self review that settled it; corrected when it followed a review instead of replacing the first one.
  selfReview?: { reason: string; corrected: boolean; at: string };
  missing: Missing[];
  // Roles whose review is still missing for the current code and documents; empty when nothing is required.
  missingReviewRoles: ReviewRole[];
  // True when nothing blocks the stop: no code change, or condition A.
  passed: boolean;
};

const isReview = (record: ReviewRecord): record is ReviewEntry => record.kind === "review";
export const reviewsOf = (state: WorktreeState, role: ReviewRole): ReviewEntry[] => state.reviews.filter(isReview).filter((record) => (record.role ?? "code") === role);

const roleOf = (record: ReviewEntry): ReviewRole => record.role ?? "code";

// The part of a spec that a review answers for: without the UI verification record, which runs from its `## ` heading to the
// next heading of that level or above, and without the line endings and trailing blanks that differ between tools. A `#` in a
// code block is no heading. A block that is never closed is read as text, so it cannot hide the sections after it.
export function specBody(text: string): string {
  const lines = text.split(/\r\n|\r|\n/).map((line) => line.trimEnd());
  const kept: string[] = [];
  let inRecord = false;
  for (let index = 0; index < lines.length; index += 1) {
    const fence = /^\s*(?:(`{3,})[^`]*|(~{3,}).*)$/.exec(lines[index]);
    const mark = fence?.[1] ?? fence?.[2];
    const close = mark === undefined ? -1 : lines.findIndex((line, at) => at > index && new RegExp(`^\\s*${mark[0]}{${mark.length},}$`).test(line));
    if (close < 0 && /^ {0,3}#{1,2}(?:\s|$)/.test(lines[index])) inRecord = /^ {0,3}##\s+UI 驗證紀錄$/.test(lines[index]);
    const block = lines.slice(index, Math.max(close, index) + 1);
    if (!inRecord) kept.push(...block);
    index += block.length - 1;
  }
  return kept.join("\n").trimEnd();
}

// Where the records made under the current spec start: a change of the spec voids every review before it.
const specStart = (state: WorktreeState): number => state.review_spec?.changes?.at(-1) ?? 0;
// The reviews that answer for the current spec. What the earlier ones asked for (a security review) and how often they failed
// is still read from all of them.
export const currentReviews = (state: WorktreeState, role: ReviewRole): ReviewEntry[] => reviewsOf({ ...state, reviews: state.reviews.slice(specStart(state)) }, role);
// The spec changed and this role has not reported on it yet.
export const specUnreviewed = (state: WorktreeState, role: ReviewRole): boolean => !!state.review_spec?.changes?.length && !currentReviews(state, role).length;

// From REMIND_ROUNDS failed versions on, the agent is asked whether they share a cause; at MAX_FAILED_ROUNDS patching stops
// whatever it answers, since it could call every failure a new cause.
export const REMIND_ROUNDS = 3;
export const MAX_FAILED_ROUNDS = 5;
export type FailedRound = { role: ReviewRole; version: string; summary: string };
// The failed reviews since the user last decided how to go on. A version is the worktree together with the spec it was reviewed
// against: two reviewers that fail the same one count once, and the same code failing under a changed spec counts again.
export function failedRounds(state: WorktreeState): FailedRound[] {
  const since = state.reconfirmed?.at ?? "";
  const specAt = (index: number): number => (state.review_spec?.changes ?? []).filter((start) => start <= index).length + 1;
  return state.reviews.flatMap((record, index) => isReview(record) && record.result === "fail" && record.at > since
    ? [{ role: roleOf(record), version: `${record.fingerprint.slice(0, 12)}-spec${specAt(index)}`, summary: record.summary }] : []);
}
export const failedVersions = (state: WorktreeState): number => new Set(failedRounds(state).map((round) => round.version)).size;
export const redesignDue = (state: WorktreeState): boolean => failedVersions(state) >= MAX_FAILED_ROUNDS;

// The product files no earlier review covered: a fix that reaches past the spec shows here first. Whether the spec covers
// them is the agent's to judge. Empty until the first review is recorded.
export function newlyReviewed(state: WorktreeState, evaluation: Pick<Evaluation, "code">): string[] {
  const reviews = state.reviews.filter(isReview);
  if (!reviews.length) return [];
  const seen = new Set(reviews.flatMap((record) => Object.keys(record.file_digests)));
  return evaluation.code.map((change) => change.path).filter((path) => !seen.has(path) && !isTestFile(path)).sort();
}

const pauseCommand = (root: string): string => remedyCommand(root, "pause", '--reason "<共同原因與待決定的方案>"');
const ASK_USER = "依 workflow review 的「停修報告」單獨詢問使用者，寫明前因後果、根本原因、建議，以及各選項的代價與會改到的範圍（選項包含換掉出問題的設計、沿用現有設計、縮小範圍與拆成另一個 PR）";
const reconfirmCommand = (root: string): string => remedyCommand(root, "review-mark", '--prepare --spec <寫入決定的完整規格> --reconfirmed "<使用者的決定>"');

// What is left to do once patching has to stop. A reviewer still at work on this version is heard first.
export function redesignNotice(root: string, state: WorktreeState, fingerprint: string): string {
  const waiting = (["code", "security"] as const).filter((role) => awaitingReview(state, role, fingerprint));
  const documents = selfReviewCloses(state) ? `只剩文件或測試要改時不必詢問，修正後自審並執行 ${remedyCommand(root, "review-mark", '--skip-reason "<各 finding 怎麼處理與測試結果>"')}`
    : waiting.length ? "" : "還缺必要的 code 或 security review，自審不能代替，只改文件或測試也要先詢問";
  return `${waiting.length ? `先等 ${waiting.map((role) => `${role}-reviewer`).join("、")} 回報並記錄結果。` : ""}review 已有 ${failedVersions(state)} 個版本未通過，停止修補。先執行 ${pauseCommand(root)}，再${ASK_USER}。使用者決定後，維持原方案也要把決定寫入規格再送審：${reconfirmCommand(root)}${documents && `。${documents}`}`;
}

// The role was prepared at this fingerprint and nothing recorded since answers it.
export function awaitingReview(state: WorktreeState, role: ReviewRole, fingerprint: string): boolean {
  const prepared = state.prepared;
  const run = prepared && !prepared.baseline_rebuilt && prepared.fingerprint === fingerprint ? prepared.roles?.[role] : undefined;
  if (!run) return false;
  const since = run.prepared_at ?? prepared!.at;
  return !state.reviews.some((record) => record.fingerprint === fingerprint && record.at >= since && (record.kind === "skip" || roleOf(record) === role));
}

// One "yes" in this baseline's code reviews keeps the security review required, since a later round that only sees a delta
// may not repeat it. A security review once prepared or recorded counts the same, so its findings cannot be left behind.
const needsSecurity = (state: WorktreeState): boolean => state.review_prepared_at?.security !== undefined || reviewsOf(state, "security").length > 0
  || reviewsOf(state, "code").some((record) => record.security_boundary === "yes");

// The role's review last prepared has no result yet, however often the change moved on since.
export const unanswered = (state: WorktreeState, role: ReviewRole): boolean => {
  const asked = state.review_prepared_at?.[role];
  return asked !== undefined && !reviewsOf(state, role).some((record) => record.at >= asked);
};

// The record that settles the code review at a fingerprint, or undefined while it is open. A code review once prepared has to
// be answered first: neither an older pass nor a self review takes its place. Then the latest one that speaks for the code
// decides: a code review by its result, a security review that carried the code review over by what its reviewer
// said, a self review by the main agent's word. A self review answers for the change it followed, not for a code review the
// security reviewer asked for, nor, in a change that needs a security review, for a code review that was still open unless
// it had answered and only documents and tests changed since, nor for a product change after a failed security review. A
// carried pass does not outrun one that failed. Where none of them was made, the version before decides if only documents
// changed since. Only the current spec can supply a pass. The last security failure in this baseline still bars a
// product self review across spec changes until a security review passes.
export function codeSettlement(state: WorktreeState, fingerprint: string): ReviewRecord | undefined {
  return unanswered(state, "code") ? undefined : settlingRecord(state, fingerprint);
}

function settlingRecord(state: WorktreeState, fingerprint: string): ReviewRecord | undefined {
  const start = specStart(state);
  const speaksForCode = (record: ReviewEntry): boolean => roleOf(record) === "code" || !!record.carried_code;
  const index = state.reviews.findLastIndex((record, at) => at >= start && record.fingerprint === fingerprint && (record.kind === "skip" || speaksForCode(record)));
  const record = state.reviews[index];
  if (!record) {
    const first = state.reviews.findIndex((item, at) => at >= start && item.fingerprint === fingerprint);
    const before = first > start ? state.reviews[first - 1] : undefined;
    if (!before?.check_fingerprint || before.check_fingerprint !== state.reviews[first].check_fingerprint) return undefined;
    return settlingRecord({ ...state, reviews: state.reviews.slice(0, first) }, before.fingerprint);
  }
  if (record.kind === "skip") {
    // What the self review had to answer for is judged as of its own time: a security review asked for later does not undo it.
    const asked = state.review_prepared_at?.security;
    const earlier = { ...state, reviews: state.reviews.slice(0, index), review_prepared_at: asked && asked <= record.at ? { security: asked } : undefined };
    const reviews = earlier.reviews.slice(start).filter(isReview);
    if (specUnreviewed(earlier, "code")) return undefined;
    if (reviews.filter(speaksForCode).at(-1)?.carried_code?.needed === "yes") return undefined;
    if (!needsSecurity(earlier)) return record;
    if (reviewsOf(earlier, "security").at(-1)?.result === "fail" && !record.program_unchanged) return undefined;
    const at = (reviews.at(-1) ?? earlier.reviews.at(-1))?.fingerprint;
    if (at === undefined) return undefined;
    const answered = record.program_unchanged && reviews.some((item) => item.fingerprint === at && speaksForCode(item));
    return answered || settlingRecord(earlier, at) ? record : undefined;
  }
  if (record.carried_code) {
    const failed = currentReviews(state, "code").filter((item) => item.fingerprint === fingerprint).at(-1)?.result === "fail";
    return record.carried_code.needed === "no" && !failed ? record : undefined;
  }
  return record.result === "pass" ? record : undefined;
}

// The security review holds at a fingerprint: the one last prepared has its result, and it passed there or an earlier outcome
// under the current spec still stands.
// - After a self review: the last review before it already held, or it was the security review itself and only documents
//   and tests changed since, so what that review found was corrected without touching the product.
// - After code reviews: the last security review passed, every code review since judged the change to miss the security
//   boundary, and no file that always needs a reviewer's eyes changed in between.
export function securitySettled(state: WorktreeState, fingerprint: string): boolean {
  if (unanswered(state, "security")) return false;
  const here = currentReviews(state, "security").filter((record) => record.fingerprint === fingerprint).at(-1);
  if (here) return here.result === "pass";
  const start = specStart(state);
  const index = state.reviews.findLastIndex((record, position) => position >= start && record.fingerprint === fingerprint);
  const record = state.reviews[index];
  const earlier = state.reviews.slice(0, Math.max(index, 0));
  const at = earlier.findLastIndex((item, position) => position >= start && isReview(item) && roleOf(item) === "security");
  const security = earlier[at] as ReviewEntry | undefined;
  if (!record || !security) return false;
  if (record.kind === "skip") {
    const before = earlier.filter(isReview).at(-1)!;
    return (!!record.program_unchanged && before.fingerprint === security.fingerprint) || securitySettled({ ...state, reviews: earlier, review_prepared_at: undefined }, before.fingerprint);
  }
  const since = [...earlier.slice(at + 1), record].filter(isReview).filter((item) => item.fingerprint !== security.fingerprint);
  return security.result === "pass" && since.every((item) => item.security_boundary === "no") && !protectedPath(state, changedPaths(security.file_digests, record.file_digests));
}

function changedPaths(before: Digests, after: Digests): string[] {
  return [...new Set([...Object.keys(before), ...Object.keys(after)])].filter((path) => before[path] !== after[path]);
}

// The first of these paths that always needs a reviewer. A document never does, whatever its name or directory.
export function protectedPath(state: WorktreeState, paths: string[]): string | undefined {
  const skills = skillDirectories(paths);
  return paths.find((path) => requiresReview(path) && classify(state.worktree, path, skills) === "code");
}

// The paths whose content differs from what the last recorded review saw; undefined when this baseline has no review yet.
export function changedSinceReview(state: WorktreeState, evaluation: Pick<Evaluation, "code" | "docs">): string[] | undefined {
  const last = state.reviews.filter(isReview).at(-1);
  return last && changedPaths(last.file_digests, Object.fromEntries([...evaluation.code, ...evaluation.docs].map((change) => [change.path, change.digest])));
}

// Both --carry-code and the hints that offer it compare protected files to the last review, not the baseline.
export function carryCodeBlock(state: WorktreeState, evaluation: Pick<Evaluation, "code" | "docs">): "first" | "unanswered" | "failed" | { path: string } | undefined {
  if (!currentReviews(state, "security").length) return "first";
  if (unanswered(state, "code")) return "unanswered";
  const last = state.reviews.filter(isReview).at(-1)!;
  if (!codeSettlement(state, last.fingerprint)) return "failed";
  const path = protectedPath(state, changedSinceReview(state, evaluation) ?? []);
  return path ? { path } : undefined;
}

// Only documents and tests changed since the last review. A test file that always needs a reviewer (a configuration file
// among the tests, say) counts as product.
export function programUnchanged(repo: string, state: WorktreeState, evaluation: Evaluation): boolean {
  const changed = changedSinceReview(state, evaluation);
  if (!changed?.length) return false;
  const skills = skillDirectories([...changed, ...evaluation.changes.map((change) => change.path)]);
  return changed.every((path) => classify(repo, path, skills) !== "code" || (isTestFile(path) && !requiresReview(path)));
}

// File names come from the repository, so control characters and line breaks are escaped before a
// name is shown in hook output, where a raw newline could forge an instruction line.
export function displayText(value: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, (character) => {
    const escaped = JSON.stringify(character).slice(1, -1);
    return escaped.startsWith("\\") ? escaped : `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`;
  });
}

// JSON quoting leaves C1 controls and U+2028/U+2029 raw, so they are escaped too: a quoted argument
// cannot break the line it is shown on. Bash and PowerShell expand `$` and backticks inside double quotes but not single ones.
// PowerShell also reads curly quotes as quotes, single or double.
export function quoteArg(value: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  if (/[$`\u201c-\u201e]/.test(value) && !/['\u2018-\u201b\u0000-\u001f\u007f-\u009f\u2028\u2029]/.test(value)) return `'${value}'`;
  return /^[A-Za-z0-9_\-./:=@%+,]+$/.test(value) ? value : JSON.stringify(value).replace(/[\u007f-\u009f\u2028\u2029]/g, (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

// A remedy line the agent can run as-is; --state-root is spelled out only when the hook runs against
// a state root the CLI would not pick by default.
export function remedyCommand(root: string, command: string, rest: string): string {
  return `agent-workflow ${command}${resolve(root) === stateRoot() ? "" : ` --state-root ${quoteArg(root)}`} ${rest}`.trim();
}

export const ANY_SESSION = "*";

export function lookupHistory(state: WorktreeState, session: string): { files: string[]; docs: string[] } {
  state.lookups ??= {};
  return state.lookups[stableId(session)] ??= { files: [], docs: [] };
}

export function recordEditorSession(state: WorktreeState, session: string): void {
  const listed = Array.isArray(state.editor_sessions) ? state.editor_sessions.filter((item): item is string => typeof item === "string") : [];
  if (!listed.includes(session)) state.editor_sessions = [...listed, session];
}

// A single observation settles the previous shell and, for consecutive commands, starts the next probe.
export function resolveShellProbe(state: WorktreeState, current: string): void {
  const probe = state.shell_probe;
  state.shell_probe = undefined;
  if (probe && probe.fingerprint !== current) recordEditorSession(state, probe.session);
}

export function shellSnapshot(repo: string, state: WorktreeState) {
  const code = diffAgainst(repo, state.baseline.file_digests, scanDirty(repo)).filter(change => change.class === "code");
  return { fingerprint: fingerprint(code), file_digests: Object.fromEntries(code.map(change => [change.path, change.digest])) };
}

// How to prepare the next review. The spec is kept once given, so it is named again only when its content changed.
export function prepareHint(root: string, state: WorktreeState | undefined): string {
  return state?.review_spec ? `${remedyCommand(root, "review-mark", "--prepare")}（規格有改才加 --spec <完整規格>，更新 UI 驗證紀錄也算）` : remedyCommand(root, "review-mark", "--prepare --spec <規格檔或文字>");
}

// Whether the last answer of either reviewer on this version is a fail.
export function failedAt(state: WorktreeState, fingerprint: string): boolean {
  return (["code", "security"] as const).some((role) => currentReviews(state, role).filter((record) => record.fingerprint === fingerprint).at(-1)?.result === "fail");
}

// The state as a self review recorded at this fingerprint would leave it, to ask what it would settle.
export function withSelfReview(state: WorktreeState, fingerprint: string, unchanged: boolean): WorktreeState {
  return { ...state, prepared: null, reviews: [...state.reviews, { kind: "skip", reason: "", fingerprint, program_unchanged: unchanged, at: now() }] };
}
// The reviewer still at work whom that self review would pass over: a code review once prepared, or a security review whose
// place an older pass would take.
export function passedOver(state: WorktreeState, recorded: WorktreeState, fingerprint: string): ReviewRole | undefined {
  if (unanswered(state, "code")) return "code";
  return awaitingReview(state, "security", state.prepared?.fingerprint ?? "") && securitySettled({ ...recorded, review_prepared_at: undefined }, fingerprint) ? "security" : undefined;
}

// Whether a self review of a fix in documents and tests alone would leave no review open.
function selfReviewCloses(state: WorktreeState): boolean {
  const recorded = withSelfReview(state, "", true);
  return !passedOver(state, recorded, "") && !!codeSettlement(recorded, "") && (!needsSecurity(state) || securitySettled(recorded, ""));
}

// Who reviews the fix that follows a failed review or final check: the first line that fits it. Which line fits is the
// agent's to judge; a line the records rule out is not listed, by the same settlement rules that would refuse it.
export function fixSteps(root: string, state: WorktreeState, evaluation: Pick<Evaluation, "requiredReviewPath" | "reviewFingerprint" | "code" | "docs">): string {
  if (redesignDue(state)) return redesignNotice(root, state, evaluation.reviewFingerprint);
  const failed = failedVersions(state);
  const reminder = failed < REMIND_ROUNDS ? "" : `review 已有 ${failed} 個版本未通過，先依歷次摘要判斷起因。還要改產品程式，而同一起因累計出現在 ${REMIND_ROUNDS} 個版本時，先執行 ${pauseCommand(root)}，再${ASK_USER}。把決定寫入規格後，換掉設計，或把問題移出這個 PR（包含縮小範圍後不再包含它）時執行 ${reconfirmCommand(root)}；沿用現有設計（包含縮小範圍後仍保留它），或只確認產品行為時執行 ${remedyCommand(root, "review-mark", "--prepare --spec <寫入決定的完整規格>")}，次數照舊累計。未達門檻就說明理由後繼續。`;
  const mark = (rest: string): string => remedyCommand(root, "review-mark", rest);
  const selfReview = (unchanged: boolean): boolean => { const recorded = withSelfReview(state, "", unchanged); return !passedOver(state, recorded, "") && !!codeSettlement(recorded, ""); };
  const security = currentReviews(state, "security").at(-1);
  const prepareCode = `執行 ${mark("--prepare")} 派 code-reviewer`;
  const steps: string[] = [];
  if (selfReview(true)) steps.push(`只改${!evaluation.requiredReviewPath && selfReview(false) ? "文件、測試、註解、文案或 log 文字" : "文件或測試"}：自審後執行 ${mark('--skip-reason "<各 finding 怎麼處理與測試結果>"')}${reminder && !selfReviewCloses(state) ? "，之後仍要完成 security review" : ""}`);
  if (!security) steps.push(`其他：${prepareCode}`);
  else {
    if (!carryCodeBlock(state, evaluation)) steps.push(`只改漏洞本身，沒動到介面、資料結構、共用函式、SQL、migration、設定檔或 CI：執行 ${mark('--prepare --role security --carry-code "<為什麼只影響漏洞本身>"')} 派 security-reviewer`);
    if (security.result === "pass" && !unanswered(state, "security")) steps.push(`沒碰到資安邊界，也沒改 SQL、migration、設定檔或 CI：${prepareCode}`);
    steps.push(`${steps.length ? "其他" : "所有修正"}：先後執行 ${mark("--prepare")} 與 ${mark("--prepare --role security")}，在同一則回應派 code-reviewer 與 security-reviewer`);
  }
  return `${reminder}修正並驗證後，依第一個符合的方式審查：${steps.map((step, index) => `（${index + 1}）${step}`).join("；")}`;
}

export const PRIOR_SECURITY_REVIEW = "本輪審查判定未涉及新的資安變更，但這次任務先前已列為需要資安審查，仍須完成 Security Review。";

export const UI_FILE_EXT = /\.(?:html|css|scss|sass|less|jsx|tsx|vue|svelte|astro)$/i;

// The paths a self review cannot cover, told by directory, extension or name. A component named theme-settings.tsx or kept
// in settings/ matches those too without configuring anything, and so does a test. A tool's configuration names itself with
// .config., so sanity.config.tsx and webpack.config.test.js still need the review.
function requiresReview(path: string): boolean {
  const name = posix.basename(path).toLowerCase();
  if (isCiFile(path)) return true;
  if (!name.includes(".config.") && (isTestSource(path) || UI_FILE_EXT.test(name))) return false;
  return /(?:^|\/)(?:migrate|migrations?|configs?|settings)\//i.test(path)
    || /\.(?:sql|ya?ml|toml|ini|conf|cfg|properties|tf|tfvars)$/i.test(path)
    || /\.(?:tf|tfvars)\.json$/i.test(path)
    || /^(?:\.env|\.[\w-]+rc|dockerfile|(?:.*[.-])?(?:config|settings|appsettings|tsconfig|jsconfig))(?:\..*)?$/.test(name)
    || ["package.json", "vercel.json", "app.json", "firebase.json"].includes(name);
}

function evaluateChanges(root: string, state: WorktreeState, changes: Change[]): Evaluation {
  const code = changes.filter((change) => change.class === "code");
  const docs = changes.filter((change) => change.class === "doc");
  const requiredReviewPath = code.find((change) => requiresReview(change.path))?.path;
  const checkFingerprint = fingerprint(code);
  const reviewFingerprint = fingerprint([...code, ...docs]);
  const missing: Missing[] = [];
  if (code.length) {
    const record = state.final_check;
    const current = record?.fingerprint === checkFingerprint;
    if (!record || !current || !record.passed) {
      const failed = record && current;
      const last = failed ? record.commands.at(-1) : undefined;
      missing.push({
        item: "check",
        detail: failed ? `final-check 失敗（exit ${last?.exit_code ?? 1}）：${displayText(last?.command ?? "")}` : !record ? "目前的程式碼沒有 final-check 紀錄" : "目前的程式碼沒有通過的 final-check 紀錄（程式在上次檢查後又改過）",
        remedy: failed
          ? `程式沒改就直接重跑 ${remedyCommand(root, "final-check", '--command "<同一組指令>"')}，改了程式先做 delta review 再跑 final-check`
          : `review 通過後執行 ${remedyCommand(root, "final-check", '--command "<依 testing skill 選定範圍的檢查指令>"')}`
      });
    }
  }
  const securityRequired = code.length > 0 && needsSecurity(state);
  // Documents carry no logic, so when only they changed since the last record, each review is judged at the version that
  // record was made on. A record at the current fingerprint (a fail recorded after the document edit, say) is the latest
  // one, so it is judged there instead.
  const last = state.reviews.at(-1);
  const edited = code.length > 0 && !!last && last.fingerprint !== reviewFingerprint && last.check_fingerprint === checkFingerprint;
  const judgedAt = edited ? last.fingerprint : reviewFingerprint;
  // A self review covers a protected file only when the CLI checked that the product stayed as the last review saw it.
  const settlementAt = (at: string): ReviewRecord | undefined => {
    const record = codeSettlement(state, at);
    return record?.kind === "skip" && requiredReviewPath && !record.program_unchanged ? undefined : record;
  };
  const settlement = code.length ? settlementAt(judgedAt) : undefined;
  const missingReviewRoles: ReviewRole[] = [];
  if (code.length) {
    const current = state.reviews.slice(specStart(state)).filter((record) => record.fingerprint === judgedAt);
    const latestOf = (role: ReviewRole): ReviewEntry | undefined => current.filter(isReview).filter((record) => roleOf(record) === role).at(-1);
    const codeReview = latestOf("code"), securityReview = latestOf("security");
    if (!settlement) missingReviewRoles.push("code");
    if (securityRequired && !securitySettled(state, judgedAt)) missingReviewRoles.push("security");
    const mark = (rest: string): string => remedyCommand(root, "review-mark", rest);
    // After a security review, a version that failed or a fix nobody reviewed has more than one way to go on.
    const fix = currentReviews(state, "security").length && (missingReviewRoles.length === 2 || failedAt(state, judgedAt))
      ? `${fixSteps(root, state, { requiredReviewPath, reviewFingerprint, code, docs })}。每份結果用 --result pass|fail 記錄` : undefined;
    if (!settlement) {
      const codeUnanswered = unanswered(state, "code");
      const respec = specUnreviewed(state, "code");
      const selfReview = codeUnanswered || respec ? "" : state.reviews.some(isReview)
        ? '。只改文件或測試的修正可由主對話自審，用 --skip-reason "<自審結論>" 記錄'
        : requiredReviewPath ? "" : '。小修改或非程式修改可以自審，用 --skip-reason "<自審結論>" 記錄';
      missing.push({
        item: "review",
        detail: codeUnanswered ? "最近一次準備的 code review 還沒有記錄結果"
          : respec ? "規格改變後還沒有重新審查"
          : requiredReviewPath && current.at(-1)?.kind === "skip" ? `${displayText(requiredReviewPath)} 不可略過 review，舊紀錄無效`
          : codeReview ? "目前的變更最近一次 review 結果是 fail，修正後要再 review"
          : securityReview?.carried_code?.needed === "yes" ? "security-reviewer 判斷這次修正需要一般審查，缺少 code review"
          : state.reviews.length ? "上次 review 之後程式或文件又改過" : "目前的變更沒有 review 紀錄",
        remedy: redesignDue(state) ? redesignNotice(root, state, reviewFingerprint)
          : fix ?? `${prepareHint(root, state)} 取得 brief，派 reviewer 後用 ${mark('--result pass --summary "<摘要>" --security-boundary yes|no')} 記錄，有待修項目用 --result fail${selfReview}`
      });
    } else if (missingReviewRoles.length) {
      missing.push({
        item: "review",
        detail: securityReview ? unanswered(state, "security") ? "最近一次準備的 security review 還沒有記錄結果" : "目前的變更最近一次 security review 結果是 fail，修正後要再審查"
          : codeReview?.security_boundary === "no" ? PRIOR_SECURITY_REVIEW
          : `${reviewsOf(state, "code").some((item) => item.security_boundary === "yes") ? "code reviewer 判斷這次改動涉及資安邊界" : "這次任務已列為需要資安審查"}，缺少 security-reviewer（--role security）的審查紀錄`,
        remedy: redesignDue(state) ? redesignNotice(root, state, reviewFingerprint) : fix ?? `${mark("--prepare --role security")} 後派 security-reviewer，執行 ${mark('--result pass --role security --summary "<摘要>"')}，有待修項目用 --result fail，修正後依修正內容派 reviewer`
      });
    }
  }
  const selfReview = settlement?.kind === "skip" ? { reason: settlement.reason, at: settlement.at, corrected: state.reviews.slice(0, state.reviews.indexOf(settlement)).some(isReview) } : undefined;
  return { changes, code, docs, checkFingerprint, reviewFingerprint, securityReviewRequired: securityRequired, requiredReviewPath, codeSettled: !!settlement, selfReview, missing, missingReviewRoles, passed: missing.length === 0 };
}

export function evaluate(root: string, repo: string, state: WorktreeState): Evaluation {
  return evaluateChanges(root, state, diffAgainst(repo, state.baseline.file_digests, scanDirty(repo)));
}

// The review roles the stop is waiting on: missing, prepared at the current change and without a result since. With two
// reviewers at work one may already have failed; the stop still waits for the other, because a fix made before both are
// recorded would leave its report without the code it read. Read from the CLI records alone, so it holds on every platform;
// it cannot tell whether a reviewer was actually dispatched, which leaves the agent no more than the pause it can always take.
export function reviewsInProgress(state: WorktreeState, evaluation: Evaluation): ReviewRole[] {
  return evaluation.missingReviewRoles.filter((role) => awaitingReview(state, role, evaluation.reviewFingerprint));
}

function freshState(root: string, repo: string, origin: string): WorktreeState {
  return { version: 1, worktree: repo, baseline: { ...snapshot(root, repo), created_at: now(), origin }, reviews: [], pause: null, prepared: null, notices: [], stop_blocks: null, updated_at: now() };
}

// Replaces the baseline with the current worktree and drops the records bound to the old one, and
// the content copies only those records referenced. A path in `tracked` is left out of the new baseline, so its
// comparison point is HEAD and its current content stays a change to review.
export function rebaseline(root: string, repo: string, state: WorktreeState, origin: string, tracked: ReadonlySet<string> = new Set()): void {
  const taken = snapshot(root, repo);
  for (const path of tracked) delete taken.file_digests[path];
  state.baseline = { ...taken, created_at: now(), origin };
  state.lookups = undefined;
  state.editor_sessions = undefined;
  state.shell_probe = undefined;
  state.review_spec = undefined;
  state.reconfirmed = undefined;
  state.review_prepared_at = undefined;
  state.final_check = undefined;
  state.reviews = [];
  state.prepared = state.prepared && { ...state.prepared, baseline_rebuilt: true };
  state.stop_blocks = null;
  pruneBlobs(root, repo, state);
}

function pruneBlobs(root: string, repo: string, state: WorktreeState): void {
  const directory = blobDirectory(root, repo);
  if (!existsSync(directory)) return;
  const keep = new Set([...Object.values(state.baseline.file_digests), ...state.reviews.flatMap((record) => record.kind === "review" ? Object.values(record.file_digests) : [])]);
  const activeFp12 = state.prepared && !state.prepared.baseline_rebuilt ? state.prepared.fingerprint.slice(0, 12) : undefined;
  for (const name of readdirSync(directory)) {
    if (!keep.has(name) && /^[a-f0-9]{64}$/.test(name)) rmSync(join(directory, name), { force: true });
    else if (/^review-[a-f0-9]{64}\.brief\.md$/.test(name)) rmSync(join(directory, name), { force: true });
    else if (/^review-[0-9a-f]{12}-(?:code|security)\.patch$/.test(name) && (!activeFp12 || !name.startsWith(`review-${activeFp12}-`))) rmSync(join(directory, name), { force: true });
  }
}

type CommitObject = { type: string; size: number; content?: Buffer };

// "<sha> <type> <size>" is a found object; a missing one echoes the request, which ends in "missing" and may hold spaces.
function objectHeader(line: string): { type: string; size: number } | undefined {
  const parts = line.split(" ");
  return parts.length === 3 && /^[0-9a-f]+$/.test(parts[0]) && /^\d+$/.test(parts[2]) ? { type: parts[1], size: Number(parts[2]) } : undefined;
}

// Objects `<commit>:<path>` read through one cat-file process, so a pull that touched many files does not spawn
// one git per path. With a copyLimit the sizes come first (--batch-check) and only blobs within the limit are
// read; a larger blob or a non-blob is reported without content. Requests are lines, so a path holding a line
// break is not sent (it would split the request and shift every answer after it) and comes back as "skipped".
// A gitlink's commit lives in the submodule, so it reads as "missing". So does a name git
// does not accept, which is not sent.
function readCommitObjects(repo: string, commit: string, paths: string[], copyLimit?: number): Map<string, CommitObject | "missing" | "skipped"> {
  const result = new Map<string, CommitObject | "missing" | "skipped">();
  const requests: string[] = [];
  for (const path of paths) {
    if (!gitAccepts(path)) result.set(path, "missing");
    else if (/[\r\n]/.test(path)) result.set(path, "skipped");
    else requests.push(path);
  }
  if (!commit) { for (const path of requests) result.set(path, "missing"); return result; }
  const run = (mode: "--batch-check" | "--batch", list: string[]): Buffer => {
    const done = spawnSync("git", ["-C", repo, "cat-file", mode], { input: list.map((path) => `${commit}:${path}\n`).join(""), maxBuffer: 1024 * 1024 * 1024 });
    return done.status === 0 && done.stdout ? done.stdout : Buffer.alloc(0);
  };
  let fetch = requests;
  if (copyLimit !== undefined && requests.length) {
    const lines = run("--batch-check", requests).toString("utf8").split("\n");
    fetch = [];
    requests.forEach((path, index) => {
      const found = objectHeader(lines[index] ?? "");
      if (!found) result.set(path, "missing");
      else if (found.type === "blob" && found.size <= copyLimit) fetch.push(path);
      else result.set(path, found);
    });
  }
  const output = fetch.length ? run("--batch", fetch) : Buffer.alloc(0);
  let offset = 0;
  for (const path of fetch) {
    const newline = output.indexOf(0x0a, offset);
    const found = newline < 0 ? undefined : objectHeader(output.subarray(offset, newline).toString("utf8"));
    if (newline >= 0) offset = newline + 1;
    if (!found) { result.set(path, "missing"); continue; }
    result.set(path, { ...found, content: found.type === "blob" ? output.subarray(offset, offset + found.size) : undefined });
    offset += found.size + 1;
  }
  return result;
}

// Content of a path at a commit, hashed the same way as a worktree file. A path with a line break cannot go
// through the batch, so it is read on its own: the digest stays right instead of reading as a deleted file.
export function digestsAtCommit(repo: string, commit: string, paths: string[]): Map<string, string> {
  const result = new Map<string, string>();
  for (const [path, found] of readCommitObjects(repo, commit, paths)) {
    if (found === "skipped") {
      const alone = spawnSync("git", ["-C", repo, "cat-file", "blob", `${commit}:${path}`], { maxBuffer: 1024 * 1024 * 1024 });
      result.set(path, commit && alone.status === 0 ? sha256(alone.stdout) : DELETED);
    } else if (found === "missing") result.set(path, DELETED);
    else result.set(path, found.content ? sha256(found.content) : DIRECTORY);
  }
  const unresolved = paths.filter((path) => result.get(path) === DELETED && gitAccepts(path));
  if (unresolved.length) {
    const listed = git(repo, ["--literal-pathspecs", "ls-tree", "-z", commit, "--", ...unresolved]);
    for (const entry of listed.status === 0 ? listed.stdout.split("\0") : []) {
      const match = /^160000 commit ([0-9a-f]+)\t(.*)$/s.exec(entry);
      if (match) result.set(match[2], gitlinkDigest(match[1], ""));
    }
  }
  return result;
}

// When HEAD moved (commit, branch switch, pull) the baseline is rebuilt at the new HEAD. Only paths the agent's round
// can own are judged: ones dirty now, dirty at the baseline, or named by a review or self review. Files a branch switch or
// pull brought in are none of these. When the old round had not passed, a path still dirty whose content differs from the old
// baseline was edited after that baseline, possibly after the move itself, before any hook saw it: it stays a tracked
// change, compared with HEAD, rather than becoming part of the new starting point. A dirty path the old baseline
// recorded with the same content was already there (the user's own edit) and is absorbed. Unpassed changes that left
// the worktree (committed) are dropped and reported once, at the next stop: an unreviewed agent edit the user
// committed cannot be told from a pull, which is the price of not mistaking a pull for the agent's work.
function changesAcrossHead(root: string, repo: string, state: WorktreeState) {
  const previous = state.baseline.head_sha;
  const dirty = scanDirty(repo);
  const reviewed = state.reviews.flatMap((record) => record.kind === "review" ? Object.keys(record.file_digests) : record.paths ?? []);
  const candidates = [...new Set([...Object.keys(state.baseline.file_digests), ...dirty.keys(), ...reviewed])].sort();
  const skills = skillDirectories(candidates);
  const relevant = candidates.filter((path) => classify(repo, path, skills) !== "other");
  const atPrevious = digestsAtCommit(repo, previous, relevant.filter((path) => state.baseline.file_digests[path] === undefined));
  const changes: Change[] = [];
  for (const path of relevant) {
    const before = state.baseline.file_digests[path] ?? atPrevious.get(path) ?? DELETED;
    const after = dirty.get(path)?.digest ?? readContent(repo, path).digest;
    if (before !== after) changes.push({ path, class: classify(repo, path, skills), status: after === DELETED ? "deleted" : before === DELETED ? "added" : "modified", digest: after });
  }
  const pending = evaluateChanges(root, state, changes);
  const unpassed = pending.code.length > 0 && pending.missing.length > 0;
  const tracked = new Set(unpassed ? changes.filter((change) => dirty.has(change.path) && dirty.get(change.path)!.digest !== state.baseline.file_digests[change.path]).map((change) => change.path) : []);
  const dropped = unpassed ? pending.code.filter((change) => !tracked.has(change.path)) : [];
  // A partial commit changes the whole fingerprint even when none of the remaining files changed.
  // Keep the same editor evidence whether this is a read-only Stop or an actual baseline rebuild.
  const remaining = pending.code.filter(change => tracked.has(change.path));
  const editors = new Set<string>();
  if (remaining.length || state.unconfirmed_paths?.length) {
    if (Array.isArray(state.editor_sessions)) for (const id of state.editor_sessions) editors.add(id);
    const probe = state.shell_probe;
    const before = probe?.file_digests;
    if (probe && before && remaining.some(change => before[change.path] !== change.digest)) editors.add(probe.session);
  }
  return { tracked, dropped, editors, remaining };
}

// What the session left in another worktree of the project: unfinished work, or work a self review finished, with the state it
// was judged by. Undefined when there is neither or the change is not this session's. Reads only: a Stop elsewhere must never
// rebuild that baseline or prune its blobs.
export function pendingElsewhere(root: string, repo: string, state: WorktreeState, session: string): { state: WorktreeState; evaluation: Evaluation } | undefined {
  const editor = Array.isArray(state.editor_sessions) && state.editor_sessions.includes(session);
  const probe = state.shell_probe;
  if (!editor && probe?.session !== session) return undefined;
  if (headSha(repo) !== state.baseline.head_sha) {
    const { editors, remaining } = changesAcrossHead(root, repo, state);
    if (!editors.has(session)) return undefined;
    // The next command run there rebuilds the baseline, which drops these records and keeps the pause.
    const rebuilt = { ...state, reviews: [], review_spec: undefined, prepared: null, final_check: undefined };
    return { state: rebuilt, evaluation: evaluateChanges(root, rebuilt, remaining) };
  }
  const pending = evaluate(root, repo, state);
  if (!editor && probe?.fingerprint === pending.checkFingerprint) return undefined;
  return !pending.passed || pending.selfReview || state.unconfirmed_paths?.length ? { state, evaluation: pending } : undefined;
}

const REASONS_KEPT = 20;
// Told once per session under a `key`: the reason of a standing pause or of a self review in another worktree, by the time of
// that record. Called only for what will be shown, since a held stop shows no reason.
export function tellOnce(state: WorktreeState, payload: JsonObject, key: string, message: string): string | undefined {
  const session = hookSessionId(payload) ?? "";
  const told = state.reasons_told ?? [];
  if (told.some((item) => item.key === key && item.session === session)) return undefined;
  state.reasons_told = [...told, { key, session }].slice(-REASONS_KEPT);
  return message;
}

export function syncHead(root: string, repo: string, state: WorktreeState): boolean {
  const head = headSha(repo);
  const previous = state.baseline.head_sha;
  if (head === previous) return false;
  const { tracked, dropped, editors } = changesAcrossHead(root, repo, state);
  if (dropped.length) {
    const listed = dropped.slice(0, 20).map((change) => displayText(change.path)).join("、");
    state.notices.push(`HEAD 已從 ${previous.slice(0, 7) || "(無 commit)"} 移動到 ${head.slice(0, 7) || "(無 commit)"}（commit、切換分支或 pull），已以新 HEAD 重建基準。下列未完成檢查或 review 的程式變更已被 commit，不再由結束檢查追蹤，請在結束回報中告知使用者：${listed}${dropped.length > 20 ? ` 等 ${dropped.length} 個檔案` : ""}。工作樹中仍未提交的變更照常追蹤。`);
  }
  rebaseline(root, repo, state, "head-moved", tracked);
  if (editors.size) state.editor_sessions = [...editors];
  return true;
}

// An unreadable or foreign-version state file is replaced by a fresh baseline, so one bad write
// cannot leave every later stop failing open on a parse error; the replacement is reported.
function readState(path: string): { state?: WorktreeState; problem?: string } {
  if (!existsSync(path)) return {};
  let parsed: WorktreeState;
  try { parsed = readJson(path) as unknown as WorktreeState; } catch (error) { return { problem: (error as Error).message }; }
  if (parsed.version !== 1 || !parsed.baseline || typeof parsed.baseline.file_digests !== "object") return { problem: `unsupported state version ${JSON.stringify(parsed.version ?? null)}` };
  if (parsed.unconfirmed_paths !== undefined && (!Array.isArray(parsed.unconfirmed_paths) || parsed.unconfirmed_paths.some(item => typeof item !== "string"))) {
    return { problem: "invalid unconfirmed_paths" };
  }
  // Fields an older version wrote and this one no longer reads are dropped, and so is a brief of the old shape: it
  // is not the text the hooks compare a reply with, so the next --prepare writes a new one.
  const kept = { ...parsed } as WorktreeState & { strict_docs?: unknown; checks?: unknown; legacy_noted?: unknown; lookup_dirs?: unknown };
  delete kept.lookup_dirs;
  delete kept.strict_docs;
  delete kept.checks;
  delete kept.legacy_noted;
  const prepared = parsed.prepared && typeof parsed.prepared === "object" && typeof parsed.prepared.fingerprint === "string" ? parsed.prepared : null;
  if (prepared?.roles) {
    const roles: Partial<Record<ReviewRole, RoleRun>> = {};
    for (const role of ["code", "security"] as const) {
      const run = prepared.roles[role] as Partial<RoleRun> | undefined;
      if (run && typeof run.text === "string" && run.context && typeof run.context === "object") roles[role] = run as RoleRun;
    }
    prepared.roles = roles;
  }
  return { state: { ...kept, reviews: Array.isArray(parsed.reviews) ? parsed.reviews : [], notices: Array.isArray(parsed.notices) ? parsed.notices : [], pause: parsed.pause || null, prepared, stop_blocks: parsed.stop_blocks || null } };
}

// An unlocked read of the state, for a hook that must not hold the lock while it scans the worktree. undefined when
// no state exists yet; throws when the file cannot be read.
export function peekWorktreeState(root: string, repo: string): WorktreeState | undefined {
  const { state, problem } = readState(statePath(root, repo));
  if (problem) throw new Error(problem);
  return state;
}

// Locked read-modify-write of a worktree's state. A missing state starts from a baseline of the
// current worktree; a moved HEAD is reconciled before the callback sees the state. waitMs bounds
// the wait for another process holding the state (LockBusyError past it).
export function withWorktreeState<T>(root: string, repo: string, fn: (state: WorktreeState, created: boolean) => T, options: { waitMs?: number; sessionStart?: boolean } = {}): T {
  const path = statePath(root, repo);
  return withFileLock(`${path}.lock`, () => {
    const { state: existing, problem } = readState(path);
    const state = existing || freshState(root, repo, "initial");
    if (!existing && !options.sessionStart) {
      const paths = Object.keys(state.baseline.file_digests);
      const skills = skillDirectories(paths);
      const code = paths.filter((path) => classify(repo, path, skills) === "code");
      if (code.length) state.unconfirmed_paths = code;
    }
    if (problem) state.notices.push(`agent-workflow 的工作樹狀態檔無法讀取（${displayText(problem)}），已以目前的工作樹重建基準；先前的檢查、review 與暫停紀錄都已失效，重建前尚未完成的變更不再追蹤，請在結束回報中告知使用者。`);
    if (existing) syncHead(root, repo, state);
    const result = fn(state, !existing);
    state.updated_at = now();
    writeJson(path, state as unknown as Parameters<typeof writeJson>[1]);
    return result;
  }, options.waitMs === undefined ? {} : { waitMs: options.waitMs });
}

// Consecutive stop-check blocks while the state lock stays held are counted beside the state file,
// since the state itself cannot be read then.
export function busyCounterPath(root: string, repo: string): string { return `${statePath(root, repo)}.busy`; }

export function workflowDirectory(root: string, repo: string): string {
  // Only the installation source may supply its own reviewer instructions.
  const managed = join(root, "managed-runtime.json");
  if (existsSync(managed)) {
    const source = readJson(managed).source;
    if (typeof source === "string" && isAbsolute(source) && relative(source, repo) === "") return join(repo, ".agents", "skills", "workflow");
  }
  return join(homedir(), ".agents", "skills", "workflow");
}

// Every document to read for changed paths, no cap: the ones whose card covers a path first, then documents that only
// mention it. What the brief lists and what a Claude or Codex edit gets next to its result.
export function relatedDocs(repo: string, paths: string[], expand?: ReadonlySet<string>): DocRef[] {
  const docs = lookupDocs(repo, DOC_ROOT, paths).docs as { path: string; description: string; matched_by: string[] }[];
  const unindexed = relatedUnindexed(repo, DOC_ROOT, paths, undefined, Infinity).related_unindexed as JsonObject[];
  return [
    ...docs.map((doc): DocRef => ({
      path: relative(repo, doc.path).replaceAll("\\", "/"), kind: "covers",
      description: !expand || doc.matched_by.some(path => expand.has(path)) ? doc.description : ""
    })),
    ...unindexed.map((doc): DocRef => ({ path: String(doc.path), description: String(doc.title), kind: "unindexed" }))
  ];
}
