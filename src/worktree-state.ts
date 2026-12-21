// Per-worktree enforcement state for the v8 stop hook: the baseline snapshot every change is
// measured against, the check/review/pause records, and the pass/block evaluation built on them.
// State is keyed by worktree, not by session, because final-check, review-mark and pause run from a
// shell and never see a hook payload's session id.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join, posix, relative, resolve } from "node:path";
import { JsonObject, git, normal, now, readJson, sha256, stableId, stateRoot, withFileLock, writeAtomic, writeJson } from "./core.js";
import type { DocRef, RoleRun } from "./review-brief.js";
import { lookupDocs, relatedUnindexed } from "./doc-index.js";
import { isCiFile } from "./test-plan.js";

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
export type ReviewRecord =
  // security_boundary: the code reviewer's judgement of whether the change hits one of the touch points review-checklists.md
  // lists (authorization, secrets or personal data, money, unguarded external input, a loosened check); "yes" makes a
  // security review necessary once the code review has passed.
  // check_fingerprint: the code alone (no documents) when the record was made, so a later change that touched only
  // documents can be matched to it; records from before this field never match.
  | { kind: "review"; result: ReviewResult; role?: ReviewRole; summary: string; fingerprint: string; file_digests: Digests; security_boundary?: SecurityAnswer; check_fingerprint?: string; at: string }
  | { kind: "skip"; reason: string; fingerprint: string; check_fingerprint?: string; at: string };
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
  pause: { reason: string; at: string } | null;
  // The full fingerprint the last review-mark --prepare handed to the reviewer; a review result is
  // accepted only while the worktree still matches it. baseline_rebuilt marks a --prepare taken
  // against a baseline that has since been rebuilt, which no result can use any more.
  // roles holds the briefs of this --prepare and the code reviewer's security-boundary answer (see review-brief.ts).
  prepared: { fingerprint: string; at: string; baseline_rebuilt?: true; roles?: Partial<Record<ReviewRole, RoleRun>> } | null;
  // The user's original request and confirmed spec, copied verbatim into every reviewer brief; kept for the
  // lifetime of the baseline, so only the first --prepare against a baseline has to supply it.
  review_spec?: { text: string; at: string };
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
    if (knownSkills.has(directory) || hasSkillFile(join(repo, directory))) return true;
    if (directory === "." || directory === "/") return false;
  }
}
// A skill file under any spelling of SKILL.md, also on a case-sensitive filesystem.
function hasSkillFile(directory: string): boolean {
  try { return readdirSync(directory, { withFileTypes: true }).some((item) => item.isFile() && item.name.toLowerCase() === "skill.md"); } catch { return false; }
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
function readContent(repo: string, path: string): { digest: string; content?: Buffer } {
  const absolute = join(repo, path);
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
  // True when a code review of this baseline judged that the change touches the security boundary.
  securityReviewRequired: boolean;
  requiredReviewPath?: string;
  reviewSkipped: boolean;
  missing: Missing[];
  // Roles whose review is still missing for the current code and documents; empty when nothing is required.
  missingReviewRoles: ReviewRole[];
  // True when nothing blocks the stop: no code change, or condition A.
  passed: boolean;
};

const isReview = (record: ReviewRecord): record is ReviewEntry => record.kind === "review";
export const reviewsOf = (state: WorktreeState, role: ReviewRole): ReviewEntry[] => state.reviews.filter(isReview).filter((record) => (record.role ?? "code") === role);

// The code role has passed for a fingerprint: its last record there is a pass.
export function codeReviewPassed(state: WorktreeState, fingerprint: string): boolean {
  return reviewsOf(state, "code").filter((record) => record.fingerprint === fingerprint).at(-1)?.result === "pass";
}

const securityPassedAt = (state: WorktreeState, fingerprint: string): boolean =>
  reviewsOf(state, "security").filter((record) => record.fingerprint === fingerprint).at(-1)?.result === "pass";

// A --skip-reason (a non-logic fix, such as a comment, by the agent's own word) keeps the security pass only when it follows
// one directly: the last review recorded before the skip sits where both the code and the security review passed. A code
// pass or a security fail in between means logic changed after the security review, so the skip carries nothing.
function skipCarriesSecurity(state: WorktreeState, fingerprint: string): boolean {
  const at = state.reviews.findLastIndex((record) => record.fingerprint === fingerprint);
  if (at < 0 || state.reviews[at].kind !== "skip") return false;
  const before = state.reviews.slice(0, at).filter(isReview).at(-1);
  return !!before && codeReviewPassed(state, before.fingerprint) && securityPassedAt(state, before.fingerprint);
}

// Every review the change needs has passed at this fingerprint: the code review (or a skip) and, when required, the security review.
function reviewsSatisfied(state: WorktreeState, fingerprint: string, securityRequired: boolean): boolean {
  const latest = state.reviews.filter((record) => record.fingerprint === fingerprint).at(-1);
  if (latest?.kind !== "skip" && !codeReviewPassed(state, fingerprint)) return false;
  return !securityRequired || securityPassedAt(state, fingerprint) || skipCarriesSecurity(state, fingerprint);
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
// cannot break the line it is shown on.
export function quoteArg(value: string): string {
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

export const PRIOR_SECURITY_REVIEW = "本輪修正未涉及新的資安變更。先前審查已判定本次任務涉及資安邊界，仍須完成 Security Review。";

const REVIEW_REMEDY_PREPARE = "--prepare --spec <規格檔或文字>";

function requiresReview({ path }: Change): boolean {
  const name = posix.basename(path).toLowerCase();
  return isCiFile(path)
    || /(?:^|\/)(?:migrate|migrations?|configs?|settings)\//i.test(path)
    || /\.(?:sql|ya?ml|toml|ini|conf|cfg|properties)$/i.test(path)
    || /^(?:\.env|\.[\w-]+rc|dockerfile|(?:.*[.-])?(?:config|settings|appsettings|tsconfig|jsconfig))(?:\..*)?$/.test(name)
    || name === "package.json";
}

function evaluateChanges(root: string, state: WorktreeState, changes: Change[]): Evaluation {
  const code = changes.filter((change) => change.class === "code");
  const docs = changes.filter((change) => change.class === "doc");
  const requiredReviewPath = code.find(requiresReview)?.path;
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
          : `review 通過後執行 ${remedyCommand(root, "final-check", '--command "<專案完整檢查的指令>"')}`
      });
    }
  }
  // Whether a security review follows is the code reviewer's judgement, recorded with its result; one "yes" in this
  // baseline's rounds keeps it required, since a later round that only sees a delta may not repeat it.
  const securityRequired = code.length > 0 && reviewsOf(state, "code").some((record) => record.security_boundary === "yes");
  // A change that touched only documents after every required review passed keeps those passes: the last record was made on
  // the same code, every review it needs had passed there, and documents carry no logic. A record at the current fingerprint
  // (a fail recorded after the document edit, say) is the latest one, so it is judged by the ordinary rules instead.
  const last = state.reviews.at(-1);
  const carried = code.length > 0 && !!last && (!requiredReviewPath || last.kind !== "skip") && last.fingerprint !== reviewFingerprint && last.check_fingerprint === checkFingerprint && reviewsSatisfied(state, last.fingerprint, securityRequired);
  // The latest record at the current fingerprint decides.
  const currentReviews = code.length && !carried ? state.reviews.filter((record) => record.fingerprint === reviewFingerprint) : [];
  const latest = currentReviews.at(-1);
  const reviewSkipped = !requiredReviewPath && (carried ? last : latest)?.kind === "skip";
  const missingReviewRoles: ReviewRole[] = [];
  if (code.length && !carried) {
    const codeOk = reviewSkipped || codeReviewPassed(state, reviewFingerprint);
    if (!codeOk) {
      const codeReview = currentReviews.filter(isReview).filter((record) => (record.role ?? "code") === "code").at(-1);
      missingReviewRoles.push("code");
      missing.push({
        item: "review",
        detail: requiredReviewPath && latest?.kind === "skip" ? `${displayText(requiredReviewPath)} 不可略過 review，舊紀錄無效` : codeReview ? "目前的變更最近一次 review 結果是 fail，修正後要再 review" : state.reviews.length ? "上次 review 之後程式或文件又改過" : "目前的變更沒有 review 紀錄",
        remedy: `${remedyCommand(root, "review-mark", REVIEW_REMEDY_PREPARE)} 取得 brief，派 reviewer 後用 ${remedyCommand(root, "review-mark", '--result pass --summary "<摘要>" --security-boundary yes|no')} 記錄，有待修項目用 --result fail${requiredReviewPath || securityRequired || codeReview ? "" : '。符合自查或純非邏輯條件才可用 --skip-reason "<理由>"'}`
      });
    } else if (securityRequired) {
      const securityReview = currentReviews.filter(isReview).filter((record) => record.role === "security").at(-1);
      if (securityReview?.result !== "pass" && !(reviewSkipped && skipCarriesSecurity(state, reviewFingerprint))) {
        const inherited = currentReviews.filter(isReview).filter(record => (record.role ?? "code") === "code").at(-1)?.security_boundary === "no";
        missingReviewRoles.push("security");
        missing.push({
          item: "review",
          detail: securityReview ? "目前的變更最近一次 security review 結果是 fail，修正後要再審查" : inherited ? PRIOR_SECURITY_REVIEW : "code reviewer 判斷這次改動涉及資安邊界，缺少 security-reviewer（--role security）的審查紀錄",
          remedy: !codeReviewPassed(state, reviewFingerprint)
            ? `目前的變更只有 --skip-reason、沒有 code review 的 pass 紀錄，而 security 的 prepare 要在 code review 通過後才能執行：先做 code review（${remedyCommand(root, "review-mark", REVIEW_REMEDY_PREPARE)}，派 code-reviewer 後記錄 --result pass），再執行 ${remedyCommand(root, "review-mark", "--prepare --role security")}`
            : `${remedyCommand(root, "review-mark", "--prepare --role security")} 後派 security-reviewer，執行 ${remedyCommand(root, "review-mark", '--result pass --role security --summary "<摘要>"')}，有待修項目用 --result fail，修正後照一般流程重新 review`
        });
      }
    }
  }
  return { changes, code, docs, checkFingerprint, reviewFingerprint, securityReviewRequired: securityRequired, requiredReviewPath, reviewSkipped, missing, missingReviewRoles, passed: missing.length === 0 };
}

export function evaluate(root: string, repo: string, state: WorktreeState): Evaluation {
  return evaluateChanges(root, state, diffAgainst(repo, state.baseline.file_digests, scanDirty(repo)));
}

// The review roles the stop is waiting on: every role still missing was prepared at the current change and has no result
// since. The only other item that can be missing is the final check, which needs those results first. Read from the CLI
// records alone, so it holds on every platform; it cannot tell whether a reviewer was actually dispatched, which leaves the
// agent no more than the pause it can always take. Empty when the stop is not waiting on a review.
export function reviewsInProgress(state: WorktreeState, evaluation: Evaluation): ReviewRole[] {
  const prepared = state.prepared;
  const roles = evaluation.missingReviewRoles;
  if (!roles.length || !prepared || prepared.baseline_rebuilt || prepared.fingerprint !== evaluation.reviewFingerprint) return [];
  const answered = (role: ReviewRole): boolean => state.reviews.some((record) =>
    record.fingerprint === prepared.fingerprint && record.at >= prepared.at &&
    (record.kind === "skip" ? !!evaluation.requiredReviewPath : (record.role ?? "code") === role));
  return roles.every((role) => prepared.roles?.[role] && !answered(role)) ? roles : [];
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
// A gitlink's commit lives in the submodule, so it reads as "missing".
function readCommitObjects(repo: string, commit: string, paths: string[], copyLimit?: number): Map<string, CommitObject | "missing" | "skipped"> {
  const result = new Map<string, CommitObject | "missing" | "skipped">();
  const requests: string[] = [];
  for (const path of paths) { if (/[\r\n]/.test(path)) result.set(path, "skipped"); else requests.push(path); }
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
  const unresolved = paths.filter((path) => result.get(path) === DELETED);
  if (unresolved.length) {
    const listed = git(repo, ["ls-tree", "-z", commit, "--", ...unresolved]);
    for (const entry of listed.status === 0 ? listed.stdout.split("\0") : []) {
      const match = /^160000 commit ([0-9a-f]+)\t(.*)$/s.exec(entry);
      if (match) result.set(match[2], gitlinkDigest(match[1], ""));
    }
  }
  return result;
}

// When HEAD moved (commit, branch switch, pull) the baseline is rebuilt at the new HEAD. Only paths the agent's round
// can own are judged: ones dirty now, dirty at the baseline, or named by a review. Files a branch switch or pull brought
// in are none of these. When the old round had not passed, a path still dirty whose content differs from the old
// baseline was edited after that baseline, possibly after the move itself, before any hook saw it: it stays a tracked
// change, compared with HEAD, rather than becoming part of the new starting point. A dirty path the old baseline
// recorded with the same content was already there (the user's own edit) and is absorbed. Unpassed changes that left
// the worktree (committed) are dropped and reported once, at the next stop: an unreviewed agent edit the user
// committed cannot be told from a pull, which is the price of not mistaking a pull for the agent's work.
function changesAcrossHead(root: string, repo: string, state: WorktreeState) {
  const previous = state.baseline.head_sha;
  const dirty = scanDirty(repo);
  const reviewed = state.reviews.flatMap((record) => record.kind === "review" ? Object.keys(record.file_digests) : []);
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
  return { tracked, dropped, editors };
}

// Stop in another worktree may read this state but must never rebuild its baseline or prune its blobs.
export function linkedWorktreePending(root: string, repo: string, state: WorktreeState, session: string): boolean {
  const editor = Array.isArray(state.editor_sessions) && state.editor_sessions.includes(session);
  const probe = state.shell_probe;
  if (!editor && probe?.session !== session) return false;
  if (headSha(repo) !== state.baseline.head_sha) {
    return changesAcrossHead(root, repo, state).editors.has(session);
  }
  const pending = evaluate(root, repo, state);
  if (!editor && probe?.fingerprint === pending.checkFingerprint) return false;
  return !pending.passed || !!state.unconfirmed_paths?.length;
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
