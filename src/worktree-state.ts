// Per-worktree enforcement state for the v8 stop hook: the baseline snapshot every change is
// measured against, the check/review/pause records, and the pass/block evaluation built on them.
// State is keyed by worktree, not by session, because check-run, review-mark and pause run from a
// shell and never see a hook payload's session id.
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, readlinkSync, rmSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join, posix, relative, resolve } from "node:path";
import { JsonObject, git, isWithin, normal, now, parseFrontmatter, projectIdentity, readJson, sha256, stableId, stateRoot, withFileLock, writeAtomic, writeJson } from "./core.js";
import type { MentionToken } from "./doc-index.js";
import { cardKey, cardOf, checkDocument, docTypeOf, formatIssues, indexOutdated, isDocExemptPath, lookupDocs, pathMention, relatedUnindexed, removedMentions, removedTokens } from "./doc-index.js";

export type FileClass = "code" | "doc" | "other";
export type Digests = Record<string, string>;
export type Snapshot = { head_sha: string; file_digests: Digests };
export type CheckRecord =
  | { kind: "run"; command: string[]; cwd: string; exit_code: number; passed: boolean; fingerprint: string; at: string }
  | { kind: "none"; reason: string; fingerprint: string; at: string }
  | { kind: "withdrawn"; command: string[]; cwd: string; reason: string; at: string };
export type RunRecord = Extract<CheckRecord, { kind: "run" }>;
// Only a "pass" review satisfies condition A; a "fail" review is kept as the next round's delta base.
export type ReviewResult = "pass" | "fail";
export type ReviewRole = "code" | "security";
export type ReviewRecord =
  | { kind: "review"; result: ReviewResult; role?: ReviewRole; summary: string; fingerprint: string; file_digests: Digests; at: string }
  | { kind: "skip"; reason: string; fingerprint: string; at: string };
export type WorktreeState = {
  version: 1;
  worktree: string;
  baseline: Snapshot & { created_at: string; origin: string };
  checks: CheckRecord[];
  reviews: ReviewRecord[];
  pause: { reason: string; at: string } | null;
  // The full fingerprint the last review-mark --prepare handed to the reviewer; a review result is
  // accepted only while the worktree still matches it. baseline_rebuilt marks a --prepare taken
  // against a baseline that has since been rebuilt, which no result can use any more.
  prepared: { fingerprint: string; at: string; baseline_rebuilt?: true } | null;
  // One-shot messages for the next stop-check, e.g. that a HEAD move absorbed unpassed changes.
  notices: string[];
  // Consecutive stop-check blocks over the same missing items; cleared whenever a stop is let through.
  stop_blocks: { count: number; signature: string } | null;
  // Legacy-format documents already reported under the current baseline, so a session that only
  // edits documents is not told the same thing at every stop.
  legacy_noted?: string[];
  // Repo-relative directories for which project-doc --action Lookup has already been run under this baseline.
  lookup_dirs?: string[];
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

// Information lines about changed documents that never block: a format that is not checked (the
// project's own layout, or a duplicate doc_type it already had), a card without a description, and an
// architecture document whose index block no longer matches the cards (`path` is that document).
export type LegacyDoc = { path: string; reason: "format" | "duplicate" | "description" | "index"; digest?: string };
export type Missing = { item: "check" | "doc" | "review" | "lookup" | "record"; detail: string; remedy: string };
export type Evaluation = {
  changes: Change[];
  code: Change[];
  docs: Change[];
  checkFingerprint: string;
  reviewFingerprint: string;
  docIssues: { path: string; issues: string[] }[];
  legacyDocs: LegacyDoc[];
  securityReviewRequired: boolean;
  missing: Missing[];
  // True when nothing blocks the stop: no code change and clean docs, or condition A.
  passed: boolean;
};

const SECURITY_BOUNDARY_PATH = /(?:^|[/_.-])(?:auth|oauth|session|login|token|jwt|acl|rbac|policy|permission|security|secret|crypto|cipher|hash|password|pin|payment|billing|checkout|wallet|migration|migrations|sql|queries|hook|hooks|guard|middleware|proxy|cors|csrf|ratelimit|rate-limit|rate_limit|webhook|path-guard|review-guard|installer)(?:[._/-]|$)/i;
const SECURITY_BOUNDARY_CAMEL = /(?:^|[/_.-]|(?<=[a-z]))(?:[Aa]uth|[Oo][Aa]uth|[Ss]ession|[Ll]ogin|[Tt]oken|[Jj]wt|[Pp]ermission|[Ss]ecurity|[Ss]ecret|[Cc]rypto|[Cc]ipher|[Pp]assword|[Pp]ayment|[Bb]illing|[Ww]allet|[Mm]igration|[Hh]ook|[Gg]uard|[Mm]iddleware|[Ww]ebhook|[Rr]ate[Ll]imit)(?:[._/-]|(?=[A-Z])|$)/;
const SECURITY_BOUNDARY_PREFIXES = [".github/workflows/", "adapters/", "db/migrations/", "db/queries/"];

export function securityReviewRequired(code: Change[]): boolean {
  return code.some((change) => {
    const posixPath = change.path.replaceAll("\\", "/");
    const normalized = posixPath.toLowerCase();
    return normalized.endsWith(".sql")
      || SECURITY_BOUNDARY_PREFIXES.some((prefix) => normalized.startsWith(prefix))
      || SECURITY_BOUNDARY_PATH.test(normalized)
      || SECURITY_BOUNDARY_CAMEL.test(posixPath);
  });
}

export function commandKey(record: { command: string[]; cwd: string }): string { return JSON.stringify([record.cwd, ...record.command]); }

// Runs still in force: a withdrawal drops every earlier run of the same command from the same
// directory, and a later run of that command counts again.
export function activeRuns(checks: CheckRecord[]): RunRecord[] {
  let active: RunRecord[] = [];
  for (const record of checks) {
    if (record.kind === "run") active.push(record);
    else if (record.kind === "withdrawn") active = active.filter((run) => commandKey(run) !== commandKey(record));
  }
  return active;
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

export function normalizeLookupDir(repo: string, rawPath: string): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  const normalized = trimmed.replaceAll("\\", "/");
  const isExplicitDir = normalized === "." || normalized === "./" || normalized.endsWith("/");
  const abs = resolve(repo, trimmed);
  if (!isWithin(abs, repo)) return undefined;
  const rel = relative(repo, abs).replaceAll("\\", "/");
  if (!rel || rel === ".") return ".";
  if (isExplicitDir) return rel.replace(/\/+$/, "");
  try {
    if (lstatSync(abs).isDirectory()) return rel.replace(/\/+$/, "");
  } catch { /* non-existent path is treated as a file path unless it ended with / */ }
  const dir = posix.dirname(rel);
  return dir === "." ? "." : dir;
}

export function isDirCoveredByLookup(dir: string, lookupDirs: string[] | undefined): boolean {
  if (!lookupDirs?.length) return false;
  const norm = (value: string): string => process.platform === "win32" ? value.toLowerCase() : value;
  const target = norm(dir);
  return lookupDirs.some((entry) => {
    const item = norm(entry);
    return target === item || target.startsWith(`${item}/`);
  });
}

export function recordLookupDirs(root: string, repo: string, rawPaths: string[]): void {
  const dirs = [...new Set(rawPaths.map((p) => normalizeLookupDir(repo, p)).filter((v): v is string => v !== undefined))];
  if (!dirs.length) return;
  withWorktreeState(root, repo, (state) => {
    const merged = new Set([...(state.lookup_dirs ?? []), ...dirs]);
    state.lookup_dirs = [...merged].sort();
  });
}

function hasActiveRecord(root: string, repo: string, baselineCreatedAt: string): boolean {
  const dir = recordsDirectory(root, repo);
  if (!existsSync(dir)) return false;
  const baselineMs = Date.parse(baselineCreatedAt) || 0;
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isFile() || !entry.name.endsWith(".md")) continue;
    const path = join(dir, entry.name);
    try {
      const fm = parseFrontmatter(readFileSync(path, "utf8"));
      if (fm.status === "in_progress") return true;
      if (fm.status === "done" && statSync(path).mtimeMs >= baselineMs) return true;
    } catch { /* ignore unreadable record */ }
  }
  return false;
}

function evaluateChanges(root: string, repo: string, state: WorktreeState, changes: Change[], withDocs: boolean): Evaluation {
  const code = changes.filter((change) => change.class === "code");
  const docs = changes.filter((change) => change.class === "doc");
  const checkFingerprint = fingerprint(code);
  const reviewFingerprint = fingerprint([...code, ...docs]);
  const { issues: docIssues, legacy: legacyDocs } = withDocs ? documentIssues(root, repo, state, changes) : { issues: [], legacy: [] };
  const missing: Missing[] = [];
  if (code.length) {
    if ((code.length > 1 || code.some((change) => change.status === "added")) && !hasActiveRecord(root, repo, state.baseline.created_at)) {
      missing.push({
        item: "record",
        detail: "本次變更涉及多個程式檔案或新增程式檔案，尚未建立開發紀錄",
        remedy: `在 ${displayText(recordsDirectory(root, repo))} 建立 <slug>.md 開發紀錄（frontmatter 含 title 與 status: in_progress）`
      });
    }
    const missingLookupDirs = [...new Set(code.map((change) => {
      const dir = posix.dirname(change.path);
      return dir === "." ? "." : dir;
    }))].filter((dir) => !isDirCoveredByLookup(dir, state.lookup_dirs)).sort();
    if (missingLookupDirs.length) {
      const pathsArg = missingLookupDirs.map((dir) => dir === "." ? "." : `${dir}/`).join(",");
      missing.push({
        item: "lookup",
        detail: `下列程式目錄尚未執行 project-doc Lookup：${missingLookupDirs.map(displayText).join("、")}`,
        remedy: remedyCommand(root, "project-doc", `--action Lookup --repo-root ${quoteArg(repo)} --paths ${quoteArg(pathsArg)}`)
      });
    }
    const runs = activeRuns(state.checks);
    // --none stands in only while no run is in force, so it cannot hide a stale or failing run.
    const currentPass = runs.length
      ? runs.some((record) => record.passed && record.fingerprint === checkFingerprint)
      : state.checks.some((record) => record.kind === "none" && record.fingerprint === checkFingerprint);
    const stale = runs.some((record) => record.fingerprint !== checkFingerprint);
    if (!currentPass) missing.push({
      item: "check",
      detail: !runs.length ? "目前的程式碼沒有任何 check-run 紀錄" : stale ? "目前的程式碼沒有通過的 check-run 紀錄（程式在上次檢查後又改過）" : "目前的程式碼沒有通過的 check-run 紀錄",
      remedy: `${remedyCommand(root, "check-run", "-- <檢查指令>")}（專案沒有可執行的檢查時：${remedyCommand(root, "check-run", "--none --reason \"<理由>\"")}${runs.length ? "；檢查失敗時，修正後用同一個指令重跑" : ""}）`
    });
    // A failing run blocks until the same command passes, whichever fingerprint it ran at.
    const latest = new Map<string, RunRecord>();
    for (const record of runs) latest.set(commandKey(record), record);
    for (const record of latest.values()) if (!record.passed) {
      const target = `${record.cwd === "." ? "" : `--cwd ${quoteArg(join(repo, record.cwd))} `}-- ${record.command.map(quoteArg).join(" ")}`;
      missing.push({
        item: "check",
        detail: `${record.command.map(quoteArg).join(" ")} 最近一次失敗（exit ${record.exit_code}）`,
        remedy: `${remedyCommand(root, "check-run", target)}（指令本身打錯或不再適用時撤回：${remedyCommand(root, "check-run", `--withdraw --reason "<理由>" ${target}`)}）`
      });
    }
  }
  for (const entry of docIssues) missing.push({ item: "doc", detail: `${displayText(entry.path)}：${entry.issues.map(displayText).join("；")}`, remedy: docRemedy(entry) });
  const securityRequired = securityReviewRequired(code);
  // The latest record at the current fingerprint decides; when security boundary is touched, both code
  // and security roles must have a passing review and --skip-reason cannot bypass security review.
  const currentReviews = code.length ? state.reviews.filter((record) => record.fingerprint === reviewFingerprint) : [];
  const latest = currentReviews.at(-1);
  if (code.length) {
    if (latest?.kind !== "skip") {
      const codeReview = currentReviews.filter((record): record is Extract<ReviewRecord, { kind: "review" }> => record.kind === "review" && (record.role ?? "code") === "code").at(-1);
      if (!(codeReview && codeReview.result === "pass")) missing.push({
        item: "review",
        detail: codeReview ? "目前的變更最近一次 review 結果是 fail，修正後要再 review" : state.reviews.length ? "上次 review 之後程式或文件又改過" : "目前的變更沒有 review 紀錄",
        remedy: `${remedyCommand(root, "review-mark", "--prepare")} 取得 review 範圍，review 完成後 ${remedyCommand(root, "review-mark", "--result pass --summary \"<review 結果摘要>\"")}（有要修的 finding 時用 --result fail 記錄；僅限純非邏輯變更：${remedyCommand(root, "review-mark", "--skip-reason \"<理由>\"")}）`
      });
    }
    if (securityRequired) {
      const securityReview = currentReviews.filter((record): record is Extract<ReviewRecord, { kind: "review" }> => record.kind === "review" && record.role === "security").at(-1);
      if (!(securityReview && securityReview.result === "pass")) missing.push({
        item: "review",
        detail: securityReview ? "目前的變更最近一次 security review 結果是 fail，修正後要再審查" : "本次變更命中資安邊界，缺少 security-reviewer（--role security）的審查紀錄",
        remedy: `${remedyCommand(root, "review-mark", "--prepare --role security")} 後派出 security-reviewer 獨立審查，再執行 ${remedyCommand(root, "review-mark", "--result pass --role security --summary \"<security review 結果摘要>\"")}`
      });
    }
  }
  return { changes, code, docs, checkFingerprint, reviewFingerprint, docIssues, legacyDocs, securityReviewRequired: securityRequired, missing, passed: missing.length === 0 };
}

// The remedy follows the kinds of issue found; pause is ruled out because it lets one stop through
// and the same document is checked again at the next.
function docRemedy(entry: { path: string; issues: string[] }): string {
  const isCovers = (issue: string): boolean => /non-empty covers list$/.test(issue);
  const sections = entry.issues.some((issue) => issue.startsWith("missing required section"));
  const duplicate = entry.issues.some((issue) => issue.startsWith("duplicate singleton"));
  const covers = entry.issues.some(isCovers);
  const other = entry.issues.some((issue) => !issue.startsWith("missing required section") && !issue.startsWith("duplicate singleton") && !isCovers(issue));
  const steps = [
    sections ? "補上缺少的章節，把既有內容整理進對應章節" : "",
    covers ? "補上 covers（這份文件對應的程式路徑，例如 covers: [src/party/]）" : "",
    other ? "修正 frontmatter（doc_type、covers）" : "",
    duplicate ? "同一個 doc_type 只能有一份，合併或移除重複的文件" : ""
  ].filter(Boolean).join("；");
  return `直接修正這份文件：依 ${displayText(docTypesPath())} ${steps}。不要用 pause 跳過，pause 只放行這一次，下一次結束仍會檢查這份文件（驗證：agent-workflow project-doc --action Check --doc ${quoteArg(entry.path)}）`;
}

// project-doc Check for changed project documents: Markdown under the doc root that has a card
// (doc_type or covers in the frontmatter). Other Markdown has no format contract and is
// never checked. A card needs covers; the section format applies only to a document that declares a
// doc_type, and that part must not get worse: one that is new, or had no doc_type at the baseline,
// must pass Check; one that passed at the baseline must still pass; one that already failed at the
// baseline is the project's own format and is only reported, except for a covers problem it did not
// have: that blocks, since the document would silently leave every Lookup. A duplicate singleton doc_type blocks
// only a document that is new or changed its doc_type; an existing document is not blamed for a copy
// that was already there. A baseline content that cannot be read is judged strictly. Only documents
// that fail Check have their baseline judged.
//
// Two reminders ride along and never block: a changed card without a description, and, only when some
// card was added, removed or edited, an architecture document whose index block no longer matches the
// cards. The index is compared only then because the comparison scans every document under the doc root.
function documentIssues(root: string, repo: string, state: WorktreeState, changes: Change[]): { issues: { path: string; issues: string[] }[]; legacy: LegacyDoc[] } {
  const paths = changes.filter((change) => change.path.endsWith(".md") && change.path.startsWith(`${DOC_ROOT}/`));
  const current = new Map<string, string>();
  for (const change of paths) {
    if (change.status === "deleted") continue;
    try { current.set(change.path, readFileSync(join(repo, change.path), "utf8")); } catch { /* unreadable: not judged */ }
  }
  const failing: { path: string; found: string[] }[] = [];
  for (const [path, content] of current) {
    if (!cardOf(content)) continue;
    const found = checkDocument(repo, DOC_ROOT, join(repo, path));
    if (found.length) failing.push({ path, found });
  }
  // A path dirty at baseline has a content copy keyed by its digest; a clean one comes from the baseline commit in one git call.
  const committed = paths.length ? readCommitObjects(repo, state.baseline.head_sha, paths.map((change) => change.path).filter((path) => state.baseline.file_digests[path] === undefined), COPY_LIMIT_BYTES) : new Map();
  const baselineOf = (path: string): string | undefined => {
    const digest = state.baseline.file_digests[path];
    if (digest !== undefined) {
      const copy = digest === DELETED ? undefined : blobPath(root, repo, digest);
      try { return copy ? readFileSync(copy, "utf8") : undefined; } catch { return undefined; }
    }
    const found = committed.get(path);
    return typeof found === "object" && found.type === "blob" && found.content ? found.content.toString("utf8") : undefined;
  };
  const issues: { path: string; issues: string[] }[] = []; const legacy: LegacyDoc[] = [];
  for (const { path, found } of failing) {
    const before = baselineOf(path);
    const typeBefore = before === undefined ? undefined : docTypeOf(before);
    if (before === undefined || !typeBefore) { issues.push({ path, issues: found }); continue; }
    const beforeIssues = formatIssues(before);
    if (beforeIssues.length) {
      // The baseline's own sections are the project's format, but a covers problem it did not have is new: the document would drop out of Lookup unnoticed.
      const isCovers = (issue: string): boolean => issue.includes("covers");
      const fresh = beforeIssues.some(isCovers) ? [] : found.filter(isCovers);
      if (fresh.length) issues.push({ path, issues: fresh }); else legacy.push({ path, reason: "format" });
      continue;
    }
    // The baseline passed its own format check, so what is left is a copy of a singleton type that was already there.
    const kept = typeBefore === docTypeOf(readFileSync(join(repo, path), "utf8")) ? found.filter((issue) => !issue.startsWith("duplicate singleton")) : found;
    if (kept.length) issues.push({ path, issues: kept });
    else legacy.push({ path, reason: "duplicate" });
  }
  let cardChanged = false;
  for (const { path } of paths) {
    const content = current.get(path);
    const card = content === undefined ? undefined : cardOf(content);
    if (card && !card.description) legacy.push({ path, reason: "description" });
    if (!cardChanged && cardKey(baselineOf(path)) !== cardKey(content)) cardChanged = true;
  }
  const outdated = cardChanged ? indexOutdated(repo, DOC_ROOT) : undefined;
  if (outdated) legacy.push({ ...outdated, reason: "index" });
  return { issues, legacy };
}

export function evaluate(root: string, repo: string, state: WorktreeState): Evaluation {
  return evaluateChanges(root, repo, state, diffAgainst(repo, state.baseline.file_digests, scanDirty(repo)), true);
}

function freshState(root: string, repo: string, origin: string): WorktreeState {
  return { version: 1, worktree: repo, baseline: { ...snapshot(root, repo), created_at: now(), origin }, checks: [], reviews: [], pause: null, prepared: null, notices: [], stop_blocks: null, updated_at: now() };
}

// Replaces the baseline with the current worktree and drops the records bound to the old one, and
// the content copies only those records referenced.
export function rebaseline(root: string, repo: string, state: WorktreeState, origin: string): void {
  state.baseline = { ...snapshot(root, repo), created_at: now(), origin };
  state.legacy_noted = [];
  state.lookup_dirs = [];
  state.checks = [];
  state.reviews = [];
  state.prepared = state.prepared && { ...state.prepared, baseline_rebuilt: true };
  state.stop_blocks = null;
  pruneBlobs(root, repo, state);
}

function pruneBlobs(root: string, repo: string, state: WorktreeState): void {
  const directory = blobDirectory(root, repo);
  if (!existsSync(directory)) return;
  const keep = new Set([...Object.values(state.baseline.file_digests), ...state.reviews.flatMap((record) => record.kind === "review" ? Object.values(record.file_digests) : [])]);
  for (const name of readdirSync(directory)) if (!keep.has(name) && /^[a-f0-9]{64}$/.test(name)) rmSync(join(directory, name), { force: true });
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

// When HEAD moved (commit, branch switch, pull) the baseline is rebuilt at the new HEAD. Changes
// that had not passed condition A by then are reported once, at the next stop. Only paths the
// agent's round can own are judged: ones dirty now, dirty at the baseline, or named by a review.
// Files a branch switch or pull brought in are none of these; an unreviewed agent edit the user
// committed is not either, which is the price of not mistaking a pull for the agent's work.
export function syncHead(root: string, repo: string, state: WorktreeState): boolean {
  const head = headSha(repo);
  const previous = state.baseline.head_sha;
  if (head === previous) return false;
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
  // Documents are checked too, so a document still failing its format is named before the rebuilt baseline
  // absorbs it as the project's own format; the notice changes no stop decision.
  const pending = evaluateChanges(root, repo, state, changes, true);
  if (pending.docIssues.length) {
    const listed = pending.docIssues.slice(0, 20).map((entry) => displayText(entry.path)).join("、");
    state.notices.push(`HEAD 已從 ${previous.slice(0, 7) || "(無 commit)"} 移動到 ${head.slice(0, 7) || "(無 commit)"}（commit、切換分支或 pull），已以新 HEAD 和目前的工作樹重建基準。重建前仍沒通過格式檢查的文件：${listed}${pending.docIssues.length > 20 ? ` 等 ${pending.docIssues.length} 份` : ""}；之後視為專案既有格式、不再檢查，請在結束回報中告知使用者。`);
  }
  if (pending.code.length && pending.missing.some((entry) => entry.item !== "doc")) {
    const listed = pending.code.slice(0, 20).map((change) => displayText(change.path)).join("、");
    state.notices.push(`HEAD 已從 ${previous.slice(0, 7) || "(無 commit)"} 移動到 ${head.slice(0, 7) || "(無 commit)"}（commit、切換分支或 pull），已以新 HEAD 和目前的工作樹重建基準。重建前仍有未完成檢查或 review 的程式變更：${listed}${pending.code.length > 20 ? ` 等 ${pending.code.length} 個檔案` : ""}；這些變更不再由結束檢查追蹤，請在結束回報中告知使用者。`);
  }
  rebaseline(root, repo, state, "head-moved");
  return true;
}

// An unreadable or foreign-version state file is replaced by a fresh baseline, so one bad write
// cannot leave every later stop failing open on a parse error; the replacement is reported.
function readState(path: string): { state?: WorktreeState; problem?: string } {
  if (!existsSync(path)) return {};
  let parsed: WorktreeState;
  try { parsed = readJson(path) as unknown as WorktreeState; } catch (error) { return { problem: (error as Error).message }; }
  if (parsed.version !== 1 || !parsed.baseline || typeof parsed.baseline.file_digests !== "object") return { problem: `unsupported state version ${JSON.stringify(parsed.version ?? null)}` };
  // Fields an older version wrote and this one no longer reads are dropped.
  const kept = { ...parsed } as WorktreeState & { strict_docs?: unknown };
  delete kept.strict_docs;
  return { state: { ...kept, legacy_noted: Array.isArray(kept.legacy_noted) ? kept.legacy_noted.filter((item) => typeof item === "string") : [], checks: parsed.checks || [], reviews: parsed.reviews || [], notices: parsed.notices || [], pause: parsed.pause || null, prepared: parsed.prepared || null, stop_blocks: parsed.stop_blocks || null } };
}

// Locked read-modify-write of a worktree's state. A missing state starts from a baseline of the
// current worktree; a moved HEAD is reconciled before the callback sees the state. waitMs bounds
// the wait for another process holding the state (LockBusyError past it).
export function withWorktreeState<T>(root: string, repo: string, fn: (state: WorktreeState, created: boolean) => T, options: { waitMs?: number } = {}): T {
  const path = statePath(root, repo);
  return withFileLock(`${path}.lock`, () => {
    const { state: existing, problem } = readState(path);
    const state = existing || freshState(root, repo, "initial");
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

// Development records live outside the repository, one directory per project (shared by its worktrees).
export function recordsDirectory(root: string, cwd: string): string {
  return join(root, "projects", projectIdentity(cwd).projectId, "records");
}

export function riskChecklistPath(): string { return join(homedir(), ".agents", "skills", "workflow", "risk-checklist.md"); }
export function docTypesPath(): string { return join(homedir(), ".agents", "skills", "project-docs", "references", "doc-types.md"); }

// The information paragraph's lines for each document not yet reported under this baseline. A format or
// duplicate note is kept once per document, the other kinds once per document and kind.
export function takeLegacyLines(state: WorktreeState, evaluation: Evaluation): string[] {
  const noted = state.legacy_noted ??= [];
  const keyOf = (entry: LegacyDoc): string => entry.reason === "description" ? `description:${entry.path}` : entry.reason === "index" ? `index:${entry.path}:${entry.digest}` : entry.path;
  const fresh = evaluation.legacyDocs.filter((entry) => !noted.includes(keyOf(entry)));
  noted.push(...fresh.map(keyOf));
  return fresh.map((entry) => {
    const path = displayText(entry.path);
    if (entry.reason === "description") return `資訊：${path}：缺少 description（一句話說明這份文件講什麼、何時要讀）`;
    if (entry.reason === "index") return `資訊：文件卡片有異動，${path} 的索引區塊與目前的卡片不一致，執行 agent-workflow project-doc --action Index 更新`;
    return `資訊：${path}：${entry.reason === "format" ? "沿用專案既有格式，未檢查必要章節" : "同一個 doc_type 本來就有多份，未檢查重複"}`;
  });
}
// Read-only Lookup reminder: project documents that cover the changed paths, and changed paths no
// document covers (tests, generated files and repository metadata excluded). Nothing is recorded.
// related_unindexed walks the repository for Markdown, so only callers that can afford it ask for it;
// the stop hook, which runs under a time budget, does not.
type Lookup = { docs: { path: string; description: string; doc_type?: string; description_missing?: true; matched_by: string[] }[]; uncovered: string[]; related_unindexed?: JsonObject[]; related_unindexed_truncated?: number };
export function docLookup(repo: string, paths: string[], withUnindexed = false): Lookup {
  const found = lookupDocs(repo, DOC_ROOT, paths) as unknown as Lookup;
  return {
    docs: found.docs.map(({ path, description, doc_type, description_missing, matched_by }) => ({ path: relative(repo, path).replaceAll("\\", "/"), description, ...(doc_type ? { doc_type } : {}), ...(description_missing ? { description_missing } : {}), matched_by })),
    uncovered: found.uncovered.filter((path) => !isDocExemptPath(path)),
    ...(withUnindexed ? (relatedUnindexed(repo, DOC_ROOT, paths) as unknown as Partial<Lookup>) : {})
  };
}

// What a review scope took away, as tokens for removedMentions: the path of every deleted file, and for prose
// files (documents, including agent instruction Markdown) the tokens of the lines they lost. `files` carries each
// file's baseline copy path (or a marker such as "absent") the way review-mark --prepare lists it.
export function removedMentionsOf(repo: string, files: { path: string; status: string; base: string }[]): JsonObject {
  const removed: { path: string; tokens: MentionToken[] }[] = [];
  for (const { path, status, base } of files) {
    const tokens: MentionToken[] = [];
    const named = status === "deleted" ? pathMention(path) : undefined;
    if (named) tokens.push(named);
    if (status !== "added" && !["absent", "unavailable", "HEAD"].includes(base)) {
      try {
        const before = readFileSync(base);
        const after = status === "deleted" ? Buffer.alloc(0) : readFileSync(join(repo, path));
        if (before.length <= COPY_LIMIT_BYTES && after.length <= COPY_LIMIT_BYTES && !before.includes(0)) tokens.push(...removedTokens(before.toString("utf8"), after.toString("utf8"), DOC_EXTENSIONS.has(posix.extname(path).toLowerCase())));
      } catch { /* an unreadable copy has nothing to compare */ }
    }
    if (tokens.length) removed.push({ path, tokens });
  }
  return removedMentions(repo, DOC_ROOT, removed);
}
