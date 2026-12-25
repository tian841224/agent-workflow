import { createHash } from "node:crypto";
import { spawnSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { homedir, hostname, tmpdir } from "node:os";
import { basename, dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { createScratch, releaseScratch, runScratchCommand, sweepScratch } from "./scratch.js";

export type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
export type JsonObject = { [key: string]: Json };

export const PRODUCT_VERSION = "8.0.0";

export function stateRoot(value?: string): string {
  return resolve(value || process.env.AGENT_WORKFLOW_STATE_ROOT || join(homedir(), ".agent-workflow"));
}

export function now(): string {
  return new Date().toISOString();
}

export function sha256(value: Buffer | string): string {
  return createHash("sha256").update(value).digest("hex");
}

export function readText(path: string): string {
  return readFileSync(path, "utf8").replace(/^\uFEFF/, "");
}

export function writeAtomic(path: string, value: string | Buffer): void {
  mkdirSync(dirname(path), { recursive: true });
  const temporary = `${path}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(temporary, value);
  // Windows fails the rename with EPERM/EBUSY while another process still holds a handle on the
  // destination — a scanner, or a concurrent reader — so the swap is retried briefly before giving up.
  for (let attempt = 0; ; attempt += 1) {
    try { renameSync(temporary, path); return; } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (attempt >= 10 || (code !== "EPERM" && code !== "EBUSY" && code !== "EACCES")) { try { rmSync(temporary, { force: true }); } catch { /* the rename failure is what matters */ } throw error; }
      const until = Date.now() + 20; while (Date.now() < until) { /* brief spin: renameSync is sync, so there is no tick to await */ }
    }
  }
}

export function readJson(path: string): JsonObject {
  const parsed: unknown = JSON.parse(readText(path));
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error(`JSON object required: ${path}`);
  return parsed as JsonObject;
}

export function writeJson(path: string, value: Json): void {
  writeAtomic(path, `${JSON.stringify(value, null, 2)}\n`);
}

export function stdinJson(): JsonObject {
  const raw = readFileSync(0, "utf8").replace(/^\uFEFF/, "");
  if (!raw.trim()) throw new Error("this command requires a JSON object piped on stdin, e.g. echo '{}' | agent-workflow <command> ...");
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch (error) { throw new Error(`invalid JSON on stdin: ${(error as Error).message}`); }
  if (!parsed || Array.isArray(parsed) || typeof parsed !== "object") throw new Error("JSON object stdin required");
  return parsed as JsonObject;
}

// Hook payload fields differ by platform: Claude and Codex send `session_id` and `cwd`; Antigravity
// sends `conversationId`, `workspacePaths` and a per-conversation `invocationNum`.
// Claude Code delivers a background subagent's completion as a prompt that opens with <task-notification>, or, when the
// subagent handed its report back, as an <agent-message> that opens with [Subagent hand-back]. The desktop app sends CI
// results and finished sessions as <ci-monitor-event> and <side-sessions-event>. All of these are reports, not the user asking.
const NOTIFICATION = /^(?:<(?:task-notification|ci-monitor-event|side-sessions-event)>|(?:Another Claude session sent a message:\s*)?<agent-message\b[^>]*>\s*\[Subagent hand-back\])/;
// Reminders the app puts in front of a message, the user's own included.
const LEADING_REMINDERS = /^(?:\s*<system-reminder>[\s\S]*?<\/system-reminder>)+/;
// The user's words in a prompt, for the hooks that react to them; empty when the prompt is a notification.
export function userPrompt(payload: JsonObject): string {
  const text = typeof payload.prompt === "string" ? payload.prompt.replace(LEADING_REMINDERS, "").trimStart() : "";
  return NOTIFICATION.test(text) ? "" : text;
}
// Whether this process was started by a Claude Code session, whose hooks record every reviewer dispatch. A Codex session
// started from a Claude shell inherits the variable but not the hooks, so its own thread id rules it out.
export function inClaudeSession(): boolean {
  return process.env.CLAUDECODE === "1" && !process.env.CODEX_THREAD_ID;
}
export function hookSessionId(payload: JsonObject): string | undefined {
  for (const value of [payload.session_id, payload.conversationId]) if (typeof value === "string" && value) return value;
  return undefined;
}
export function hookCwd(payload: JsonObject): string {
  if (typeof payload.cwd === "string" && payload.cwd) return payload.cwd;
  const workspace = Array.isArray(payload.workspacePaths) ? payload.workspacePaths[0] : undefined;
  return typeof workspace === "string" && workspace ? workspace : process.cwd();
}
export function hookInvocationNum(payload: JsonObject): number | undefined {
  for (const value of [payload.invocationNum, payload.invocation_num]) if (typeof value === "number") return value;
  return undefined;
}

// Per-session record of the memory memory-context already injected. It lives in the OS temp
// directory because it only matters while the session's context still holds that memory.
export function memoryMarkerPath(sessionId: string): string {
  return join(tmpdir(), `agent-workflow-memory-${sha256(sessionId).slice(0, 16)}.json`);
}

// Per-session record that locale-context already injected the vocabulary; session-start removes it
// on compaction, when the context that held the list is gone.
export function localeMarkerPath(sessionId: string): string {
  return join(tmpdir(), `agent-workflow-locale-${sha256(sessionId).slice(0, 16)}`);
}

// Per-session record of the git-commit files commit-context already injected; session-start removes it on compaction too.
export function commitMarkerPath(sessionId: string): string {
  return join(tmpdir(), `agent-workflow-commit-${sha256(sessionId).slice(0, 16)}.json`);
}

export function output(value: Json): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

export function stableId(value: string): string {
  return sha256(value).slice(0, 16);
}

export type ProjectIdentity = { projectId: string; worktreeId: string; root: string };

// Matches the pre-Node project_id formula exactly (git-common-dir + remote + root-commit
// fingerprint) so existing ~/.agent-workflow/projects/<id> directories keep resolving.
// A short-lived process can ask for the same path more than once, so the three git calls below run
// once per path.
const identityCache = new Map<string, ProjectIdentity>();
export function projectIdentity(path: string): ProjectIdentity {
  const resolvedPath = resolve(path);
  const cached = identityCache.get(resolvedPath);
  if (cached) return cached;
  const identity = resolveProjectIdentity(resolvedPath);
  identityCache.set(resolvedPath, identity);
  return identity;
}
function resolveProjectIdentity(resolvedPath: string): ProjectIdentity {
  const probe = git(resolvedPath, ["rev-parse", "--is-inside-work-tree", "--show-toplevel", "--git-common-dir"]);
  const lines = probe.stdout.split(/\r?\n/);
  if (probe.status !== 0 || (lines[0] || "").trim().toLowerCase() !== "true") {
    return { projectId: stableId(`${normal(resolvedPath)}||`), worktreeId: stableId(normal(resolvedPath)), root: resolvedPath };
  }
  const root = resolve(lines[1].trim());
  const commonRaw = lines[2].trim();
  const commonDir = isAbsolute(commonRaw) ? resolve(commonRaw) : resolve(root, commonRaw);
  const remoteResult = git(resolvedPath, ["config", "--get", "remote.origin.url"]);
  const remote = remoteResult.status === 0 ? (remoteResult.stdout.split(/\r?\n/)[0] || "").trim().toLowerCase() : "";
  const rootsResult = git(resolvedPath, ["rev-list", "--max-parents=0", "HEAD"]);
  const fingerprint = rootsResult.status === 0
    ? [...new Set(rootsResult.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean))].sort().join(",").toLowerCase()
    : "";
  return { projectId: stableId(`${normal(commonDir)}|${remote}|${fingerprint}`), worktreeId: stableId(normal(root)), root };
}

export function normal(path: string): string {
  const normalized = resolve(path).replaceAll("\\", "/").replace(/\/+$/, "");
  // Case-sensitive filesystems (ext4, APFS) treat two spellings as distinct files; folding there would merge real identities
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}

// The path with every symbolic link resolved. A path that does not exist yet (a file about to be created)
// takes the real path of its nearest existing ancestor and keeps the rest as written, so it compares
// equal to the real paths git reports (macOS reaches /var through /private/var).
export function realPathOf(path: string): string {
  // Keep alias/.. intact until the filesystem has followed the alias.
  const absolute = isAbsolute(path) ? path : resolve(path);
  const rest: string[] = [];
  for (let current = absolute; ; current = dirname(current)) {
    try { return join(realpathSync.native(current), ...rest); } catch { /* not there yet: try the parent */ }
    if (dirname(current) === current) return absolute;
    rest.unshift(basename(current));
  }
}

// `\\host\share` and its device spellings, but not a local drive or volume spelled that way (`\\?\C:\`).
const NETWORK_ROOT = /^[\\/]{2}(?![?.][\\/](?:[a-z]:|volume\{))/i;
// As many as Windows follows in one path, the most of the supported systems.
const MAX_LINKS = 63;

// Whether a path is on a network share other than the one `from` is on, so that opening it would connect to its host. Only
// Windows has such paths: elsewhere two slashes in front are the same as one.
function onOtherShare(path: string, from: string): boolean {
  if (process.platform !== "win32" || !NETWORK_ROOT.test(path)) return false;
  const { root } = parse(path);
  return !NETWORK_ROOT.test(root) || normal(root) !== normal(parse(from).root);
}

// The real path of one that a tool call names, or that lies in a worktree whose content is not to be trusted. A hook may run
// before the user has approved anything, so each part is checked for a link before anything below it is opened, and a path on
// a share other than that of `cwd` is not opened but returned as written. With entryOnly the last part is left alone, so
// removing a link checks its entry, not its destination. Undefined when no system would follow that many links. The path alone
// does not tell whether it was opened: a drive the user mapped to a share is, and becomes one.
export function namedPath(cwd: string, path: string, entryOnly = false): { path: string; opened: boolean } | undefined {
  const windows = process.platform === "win32";
  // Windows drops `alias/..` before it looks at the disk. Elsewhere the alias is followed first, so `..` has to stay.
  // A path to another share stays as written, since resolving one that names only a host makes a local path of it. A link may
  // hold `\\?\` the way Windows stores it, as `\??\`.
  const against = (from: string, to: string): string => {
    if (!windows) return isAbsolute(to) ? to : from + sep + to;
    const target = to.replace(/^\\\?\?\\/, "\\\\?\\");
    return onOtherShare(target, cwd) ? target : resolve(from, target);
  };
  let written = against(cwd, path);
  for (let links = 0; links <= MAX_LINKS; links += 1) {
    if (onOtherShare(written, cwd)) return { path: resolve(written), opened: false };
    let at = parse(written).root, target: string | undefined;
    // Names are read without the dots and spaces they end in, since Windows may drop them: `link.` can open `link`.
    let rest = written.slice(at.length).split(sep).map((part) => windows ? part.replace(/[. ]+$/, "") : part).filter((part) => part && part !== ".");
    while (target === undefined && rest.length > (entryOnly ? 1 : 0)) {
      const [part, ...after] = rest;
      if (part === "..") at = dirname(at);
      else {
        try { target = readlinkSync(join(at, part)); }
        catch (error) {
          // EINVAL: it is there and not a link. A part that is missing or cannot be looked at ends the walk.
          if ((error as NodeJS.ErrnoException).code !== "EINVAL") break;
          at = join(at, part);
        }
      }
      rest = after;
    }
    // No link is left on the way to `at`, so this only settles its spelling (letter case, Windows short names).
    if (target === undefined) return { path: join(realPathOf(at), ...rest), opened: true };
    written = [against(at, target), ...rest].join(sep);
  }
  return undefined;
}

// Whether git lets a file have this name. A commit can hold others (`../x`, `src/..`, `.git/config`, a network path on Windows):
// git does not check them out, but still lists them as deleted. Such a name leads out of the worktree or into git's own directory,
// and one of them can end a git query for many files without an answer, so it is neither opened nor handed to git. The name alone
// decides, as it does for git, not where it would lead. Only Windows gives a backslash, a colon, or a dot or space at the end of a
// part another meaning. Git refuses a few more names there (`aux.js`, `a*b`), which lead nowhere.
const GIT_DIRECTORY = /^(?:\.git|git~1)[. ]*$/i;
export function gitAccepts(path: string): boolean {
  const windows = process.platform === "win32";
  if (windows && /[\\:\r\n]/.test(path)) return false;
  return path.split("/").every((part) => part !== "" && part !== "." && part !== ".." && !GIT_DIRECTORY.test(part) && !(windows && /[. ]$/.test(part)));
}

// The full path of a file in the worktree, or undefined when it is not to be opened: git does not accept its name, or a link on the
// way to it leads to another network share. The path is not replaced by the place its links lead to: a link made on a file server
// names a drive of the server. Hardly any path has a link, so only those that do are walked.
export function safeToOpen(repo: string, path: string): string | undefined {
  if (!gitAccepts(path)) return undefined;
  const written = join(repo, path);
  let at = repo;
  for (const part of path.split("/").slice(0, -1)) {
    at = join(at, part);
    if (isLink(at)) return namedPath(repo, written, true)?.opened ? written : undefined;
  }
  return written;
}
function isLink(path: string): boolean {
  try { return lstatSync(path).isSymbolicLink(); } catch { return false; }
}

export function isWithin(path: string, parent: string): boolean {
  const delta = relative(resolve(parent), resolve(path));
  return delta === "" || (!delta.startsWith(`..${sep}`) && delta !== ".." && !isAbsolute(delta));
}

// Node's default 1 MiB cap makes spawnSync fail with ENOBUFS (status null → 1) on large repos, e.g. status/ls-files/diff output
const GIT_MAX_BUFFER = 256 * 1024 * 1024;

export function git(cwd: string, args: string[], options: { input?: Buffer; env?: NodeJS.ProcessEnv } = {}): { status: number; stdout: string; stderr: string } {
  const result = spawnSync("git", ["-C", cwd, ...args], {
    encoding: "utf8",
    input: options.input,
    env: options.env ? { ...process.env, ...options.env } : process.env,
    maxBuffer: GIT_MAX_BUFFER
  });
  return { status: result.status ?? 1, stdout: result.stdout || "", stderr: result.stderr || "" };
}

// Node spawns without a shell, and on Windows only .exe/.com files resolve that way. npm, npx and
// most package-manager entry points are .cmd shims, so a Verify command such as `npm test` fails
// with ENOENT unless it is routed through cmd.exe the way Node itself does with `shell: true`.
export function windowsShim(argv: string[], cwd: string): { file: string; args: string[]; verbatim: boolean } {
  const plain = { file: argv[0], args: argv.slice(1), verbatim: false };
  if (process.platform !== "win32") return plain;
  const extensions = (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";").filter(Boolean).map((item) => item.toLowerCase());
  const named = argv[0].toLowerCase();
  // An extensionless file (npm ships a POSIX script beside npm.cmd) is not runnable on Windows.
  // A launcher named by path is looked up where it will run, not where this process started.
  const candidates = (/[\\/]/.test(argv[0]) ? [cwd] : (process.env.PATH || "").split(";").filter(Boolean))
    .flatMap((directory) => extensions.map((extension) => resolve(cwd, directory, `${argv[0]}${extension}`)));
  const found = extensions.some((extension) => named.endsWith(extension)) ? argv[0] : candidates.find((candidate) => { try { return statSync(candidate).isFile(); } catch { return false; } });
  if (!found || !/\.(cmd|bat)$/i.test(found)) return plain;
  // cmd.exe expands %VAR% even inside quotes, and an expansion can unbalance the quoting and start a
  // second command, so the recorded argv would no longer be what ran. Such arguments are refused
  // rather than escaped: there is no quoting that survives both cmd.exe and the shim's own %*.
  // The resolved launcher is checked too: a PATH directory can carry the same characters.
  const unsafe = [found, ...argv.slice(1)].find((value) => /[%"\r\n]/.test(value));
  if (unsafe !== undefined) throw new Error(`${argv[0]} is a .cmd/.bat launcher run through cmd.exe, which cannot pass ${JSON.stringify(unsafe)} unchanged; remove %, quotes and line breaks from the arguments or call the underlying .exe/.js directly`);
  // A backslash right before the closing quote would escape it once the shim forwards %* to a CRT
  // program, so trailing backslashes are doubled inside the quotes.
  const quote = (value: string): string => value && !/[\s&|<>^()!,;=]/.test(value) ? value : `"${value.replace(/(\\+)$/, "$1$1")}"`;
  const launcher = `"${found.replaceAll("/", "\\")}"`;
  // /v:off because a registry DelayedExpansion setting would otherwise expand !VAR! inside quotes
  // the same way % does; /d skips AutoRun commands.
  return { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/v:off", "/s", "/c", `"${[launcher, ...argv.slice(1).map(quote)].join(" ")}"`], verbatim: true };
}

// Runs a command in its own scratch (isolated TEMP). Its output is streamed or discarded, never parsed, so the buffer cap only has to be
// large enough that a verbose run is not misreported as a failure. With inherit, the command writes
// straight to this process's stdout/stderr and the returned buffers are empty. env is added to this process's environment.
type RunContext = { root?: string; inherit?: boolean; env?: Record<string, string> };
type RunResult = { status: number | null; stdout: Buffer; stderr: Buffer; error?: Error };

function runInScratch(shim: { file: string; args: string[]; verbatim: boolean }, cwd: string, context: RunContext): RunResult {
  const { file, args, verbatim } = shim;
  const root = stateRoot(context.root || process.env.AGENT_WORKFLOW_SCRATCH_ROOT);
  sweepScratch(root, { deadline: Date.now() + 100 });
  const scratch = createScratch({ root, owner: `command:${process.pid}` });
  try {
    return runScratchCommand(scratch, { file, args, cwd, maxBuffer: GIT_MAX_BUFFER, verbatim, ...(context.env ? { env: { ...process.env, ...context.env } } : {}), ...(context.inherit ? { inherit: true } : {}) });
  } finally {
    releaseScratch(scratch);
  }
}

export function runCommand(argv: string[], cwd: string, context: RunContext = {}): RunResult {
  let shim: ReturnType<typeof windowsShim>;
  try { shim = windowsShim(argv, cwd); }
  catch (error) { return { status: null, stdout: Buffer.alloc(0), stderr: Buffer.from(String((error as Error).message)), error: error as Error }; }
  return runInScratch(shim, cwd, context);
}

// A command line as the project wrote it, run by the platform shell the way Node's `shell: true` does
// (cmd.exe /d /s /c "..." on Windows, sh -c elsewhere), so pipes, && and environment expansion work.
export function runShell(command: string, cwd: string, context: RunContext = {}): RunResult {
  const shim = process.platform === "win32"
    ? { file: process.env.ComSpec || "cmd.exe", args: ["/d", "/s", "/c", `"${command}"`], verbatim: true }
    : { file: "/bin/sh", args: ["-c", command], verbatim: false };
  return runInScratch(shim, cwd, context);
}

export type Frontmatter = Record<string, string | boolean | string[]>;

function parseScalar(value: string): string | boolean | string[] {
  const trimmed = value.trim();
  if (trimmed === "true") return true;
  if (trimmed === "false") return false;
  if (trimmed.startsWith("[") && trimmed.endsWith("]")) {
    const body = trimmed.slice(1, -1).trim();
    return body ? body.split(",").map((item) => item.trim().replace(/^['"]|['"]$/g, "")) : [];
  }
  return trimmed.replace(/^['"]|['"]$/g, "");
}

export function parseFrontmatter(content: string): Frontmatter {
  const match = content.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!match) return {};
  const data: Frontmatter = {};
  for (const line of match[1].split(/\r?\n/)) {
    const separator = line.indexOf(":");
    if (separator <= 0) continue;
    data[line.slice(0, separator).trim()] = parseScalar(line.slice(separator + 1));
  }
  return data;
}

export function frontmatterBody(content: string): string {
  return content.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "");
}

export type OptionValue = string | boolean | (string | boolean)[];

// A repeated flag is collected into an array instead of overwriting, so `option` can refuse the
// repetition rather than silently keep only the last value. A bare flag stays `true` inside the array, so a repeated
// option that takes text can tell a missing value from the text "true".
export function parseArgs(argv: string[]): { positionals: string[]; values: Map<string, OptionValue> } {
  const positionals: string[] = [];
  const values = new Map<string, OptionValue>();
  const add = (key: string, value: string | boolean): void => {
    const existing = values.get(key);
    if (existing === undefined) values.set(key, value);
    else values.set(key, [...(Array.isArray(existing) ? existing : [existing]), value]);
  };
  for (let index = 0; index < argv.length; index += 1) {
    const item = argv[index];
    if (!item.startsWith("--")) {
      positionals.push(item);
      continue;
    }
    // Only the first "=" separates the name: a value such as `--command=go test -run=X ./...` keeps the rest whole.
    const body = item.slice(2);
    const equals = body.indexOf("=");
    if (equals !== -1) {
      add(body.slice(0, equals), body.slice(equals + 1));
      continue;
    }
    const key = body;
    // An empty argument ("") is a value, so `--summary ""` is an empty summary rather than a bare flag.
    const next = argv[index + 1];
    if (next === undefined || next.startsWith("--")) {
      add(key, true);
    } else {
      add(key, next);
      index += 1;
    }
  }
  return { positionals, values };
}

// A single-value option refuses to guess which repetition was meant, rather than picking one.
export function option(values: Map<string, OptionValue>, name: string, fallback = ""): string {
  const value = values.get(name);
  if (Array.isArray(value)) throw new Error(`duplicate option --${name} (given ${value.length} times); --${name} takes a single value`);
  return typeof value === "string" ? value : fallback;
}

export function flag(values: Map<string, OptionValue>, name: string): boolean {
  return values.get(name) === true;
}

export function canonicalJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  return JSON.stringify(value);
}

// Lock dir create is atomic on NTFS and POSIX alike (mkdirSync throws EEXIST if held), so this
// needs no extra dependency. Atomics.wait gives a real synchronous sleep between retries.
// The lock dir carries an "owner" record file (token, pid, hostname, and on Linux the process start
// time, boot id and pid namespace). Release only removes the dir while its token is still ours, so a slow owner
// whose lock was reclaimed cannot delete a newer claimant's lock.
export class LockBusyError extends Error {
  constructor(readonly lockPath: string, waitedMs: number) {
    super(`${lockPath} is held by another agent-workflow process (waited ${Math.round(waitedMs / 1000)}s)`);
  }
}

// The owner record is written right after mkdir, so a lock without one for this long was left by a
// process that died in between.
const ORPHAN_LOCK_MS = 3000;
// A reclaim holds its guard only between two reads and a rename, so a guard this old was left by a
// waiter that died mid-reclaim. Kept below the hooks' 5-second wait so a leftover guard expires
// before they give up.
const RECLAIM_GUARD_MS = 2000;

// Identifies one run of a process beyond its pid, which the OS reuses. Linux only: field 22 of
// /proc/<pid>/stat is the start time in clock ticks since boot, and boot_id changes on every boot.
// Elsewhere both are undefined and a live pid counts as the owner.
function processStat(pid: number): string[] | undefined {
  try { return readFileSync(`/proc/${pid}/stat`, "utf8").replace(/^.*\)\s+/s, "").split(" "); } catch { return undefined; }
}
function processStart(pid: number): string | undefined { return processStat(pid)?.[19] || undefined; }
// Field 3 of /proc/<pid>/stat: Z (zombie) and X (dead) mean the process has ended and only awaits reaping.
function processEnded(pid: number): boolean { return /^[ZX]$/.test(processStat(pid)?.[0] ?? ""); }
// The same pid names different processes in different pid namespaces (containers sharing a state root
// and hostname), so a pid is only meaningful where the namespace matches.
function pidNamespace(): string | undefined {
  try { return readlinkSync("/proc/self/ns/pid") || undefined; } catch { return undefined; }
}
function bootId(): string | undefined {
  try { return readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim() || undefined; } catch { return undefined; }
}

// A same-machine lock is reclaimed as soon as its owner process is confirmed gone: the pid no longer
// exists or is a zombie, or on Linux it now belongs to a process with another start time or the
// record is from an earlier boot. A record from another pid namespace cannot be checked by pid, so it
// is judged by age like another host's. A live owner is never reclaimed, however old: a timeout cannot tell a slow holder
// from a crashed one. Another host's liveness is unknowable here, so only there does age alone decide.
function lockIsStale(lockPath: string, ownerFile: string, staleMs: number): boolean {
  const age = Date.now() - statSync(lockPath).mtimeMs;
  let record: JsonObject;
  try { record = readJson(ownerFile); } catch { return age > ORPHAN_LOCK_MS; }
  if (String(record.hostname || "") !== hostname()) return age > staleMs;
  const namespace = pidNamespace();
  if (typeof record.pid_ns === "string" && record.pid_ns !== namespace) return age > staleMs;
  const pid = Number(record.pid);
  if (!Number.isInteger(pid) || pid <= 0) return age > ORPHAN_LOCK_MS;
  try { process.kill(pid, 0); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== "EPERM") return true; } // EPERM: alive, just not ours to signal
  const differs = (recorded: Json | undefined, current: string | undefined): boolean => typeof recorded === "string" && current !== undefined && recorded !== current;
  return processEnded(pid) || differs(record.boot_id, bootId()) || differs(record.start_time, processStart(pid));
}

// Two waiters can judge the same lock left over at once; without a guard the slower one would move
// away the lock the faster one has just taken. The guard serialises reclaims, and the lock is judged
// again inside it before it is moved aside. The guard carries its creator's token so a waiter that
// judged it left over removes it only while it is still the same guard, and only its creator removes
// it afterwards. A guard replaced between the final token read and the removal is not detectable.
function reclaimStaleLock(lockPath: string, ownerFile: string, staleMs: number): boolean {
  const guard = `${lockPath}.reclaim`, tokenFile = join(guard, "token"), token = randomUUID();
  const guardToken = (): string => { try { return readFileSync(tokenFile, "utf8"); } catch { return ""; } };
  try { mkdirSync(guard); } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    const seen = guardToken();
    if (Date.now() - statSync(guard).mtimeMs > RECLAIM_GUARD_MS && guardToken() === seen) rmSync(guard, { recursive: true, force: true });
    return false;
  }
  try {
    writeFileSync(tokenFile, token);
    if (!lockIsStale(lockPath, ownerFile, staleMs)) return false;
    const stale = `${lockPath}.stale.${process.pid}.${randomUUID()}`;
    renameSync(lockPath, stale); // atomic hand-off: any late original owner now targets an orphaned path
    rmSync(stale, { recursive: true, force: true });
    return true;
  } finally { if (guardToken() === token) rmSync(guard, { recursive: true, force: true }); }
}

// Windows keeps a removed directory "delete pending" while any process still has a handle inside it (a waiter reading
// the owner record as the holder releases), and creating or writing under that name meanwhile fails with EPERM, EACCES
// or EBUSY rather than EEXIST. There it is the lock being handed over, so it is waited for like a held lock; elsewhere
// those codes are a real permission problem and fail at once.
const windowsBusy = (code: string | undefined): boolean => process.platform === "win32" && (code === "EPERM" || code === "EACCES" || code === "EBUSY");

// waitMs bounds how long a caller waits for a live holder before LockBusyError; a hook passes a
// value well inside its platform timeout so it can answer instead of being killed.
export function withFileLock<T>(lockPath: string, fn: () => T, options: { waitMs?: number; staleMs?: number } = {}): T {
  const waitMs = options.waitMs ?? 30 * 1000;
  const staleMs = options.staleMs ?? 5 * 60 * 1000;
  const owner = randomUUID();
  const ownerFile = join(lockPath, "owner");
  mkdirSync(dirname(lockPath), { recursive: true }); // the lock can be the first thing ever written under a fresh state root
  const started = Date.now();
  const start = processStart(process.pid), boot = bootId();
  const namespace = pidNamespace();
  const identity = { ...(start ? { start_time: start } : {}), ...(boot ? { boot_id: boot } : {}), ...(namespace ? { pid_ns: namespace } : {}) };
  for (;;) {
    let created = false;
    try { mkdirSync(lockPath); created = true; writeJson(ownerFile, { token: owner, pid: process.pid, hostname: hostname(), ...identity, acquired_at: now() }); break; }
    catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      // A directory this call just made without an owner record is nobody's lock; leaving it would make every waiter
      // wait for it to age out as an orphan.
      if (created) try { rmSync(lockPath, { recursive: true, force: true }); } catch { /* left for the orphan rule */ }
      if (code !== "EEXIST" && !windowsBusy(code)) throw error;
      if (code === "EEXIST") try {
        if (lockIsStale(lockPath, ownerFile, staleMs) && reclaimStaleLock(lockPath, ownerFile, staleMs)) continue;
      } catch { /* another process cleared, reclaimed, or re-acquired it first */ }
      if (Date.now() - started >= waitMs) throw new LockBusyError(lockPath, Date.now() - started);
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 5 + Math.floor(Math.random() * 20));
    }
  }
  try { return fn(); }
  finally {
    try { if (readJson(ownerFile).token === owner) rmSync(lockPath, { recursive: true, force: true }); }
    catch { /* lock was reclaimed as stale while we held it; nothing left of ours to remove */ }
  }
}

export function normalizeRepoPath(value: string): string {
  const normalized = value.replaceAll("\\", "/");
  return process.platform === "win32" ? normalized.toLowerCase() : normalized;
}
