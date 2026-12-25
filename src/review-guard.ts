// Reviewer permission checks use only the payload. For non-reviewers we also settle any pending shell
// probe, hold a `git commit` of unfinished code, substitute the prepared brief on Claude, and attach document hints to edits
// by exact file path.
//
// Not a security boundary: a commit made by a script or another program is not seen, Codex commands are judged by their text,
// and a reviewer that the main agent did not start as one of these two agent types is never matched. A reviewer's commands are
// split on spaces without parsing shell syntax. Only a single rg search pattern may be quoted.
import { existsSync, lstatSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, parse, relative, resolve, sep } from "node:path";
import { UNINDEXED_PATH_LIMIT } from "./doc-index.js";
import { JsonObject, LockBusyError, hookCwd, hookSessionId, isWithin, normal, normalizeRepoPath, now, output, realPathOf, stateRoot } from "./core.js";
import { RoleRun, briefIdOf, receiveDispatchResult, receiveHandback, receiveLastMessage } from "./review-brief.js";
import { DOC_ROOT, ReviewRole, WorktreeState, classify, shellSnapshot, displayText, evaluate, lookupHistory, peekWorktreeState, ANY_SESSION, recordEditorSession, registeredWorktrees, relatedDocs, remedyCommand, resolveShellProbe, statePath, withWorktreeState, worktreeRoot } from "./worktree-state.js";
import { commitRefusal } from "./worktree-hooks.js";

const REVIEWER_TYPES = new Set(["code-reviewer", "security-reviewer"]);
// SubagentHandback only carries the report back. Claude Code offers it in auto mode, and a reviewer that has it but cannot
// call it ends with its report undelivered.
const CLAUDE_TOOLS = new Set(["Read", "Grep", "Glob", "SubagentHandback"]);
const READ_ONLY_COMMANDS = "git --no-pager diff／show／log／blame／status／ls-files、Get-Content -LiteralPath、cat、ls、rg、grep、head、tail、wc、sed -n、find";
// Without --no-pager a terminal pager can open, and a pager lets `!cmd` run a command that no hook sees.
const GIT_SUBCOMMANDS = new Set(["diff", "show", "log", "blame", "status", "ls-files"]);
const PLAIN_COMMANDS = new Set(["cat", "ls", "grep", "head", "tail", "wc"]);
// Letters, digits, spaces and the punctuation a path or option needs. Every quote, `$`, brace, parenthesis,
// `@`, backslash, `%`, `!`, redirection, pipe, `;`, `&`, backtick and control character (a tab and a newline
// included) falls outside it, which leaves the shell nothing to quote, expand, redirect or chain. Globs are out
// too: a repository file named like an option (`--output=x`, `-delete`) would be expanded into the arguments.
// `^` is out because cmd.exe drops it, so `--ou^tput` would reach git as `--output`.
const LITERAL_COMMAND = /^[\p{L}\p{N} _./:=,+\-~#]+$/u;
// Only flags that take no value belong here. The optional -e/--regexp must come last.
const RG_SEARCH_FLAG = /^(?:-[nisSwx]+|--(?:line-number|ignore-case|case-sensitive|smart-case|word-regexp|line-regexp))$/;
// Only double quotes protect a leading ^ in cmd.exe. "^" alone matches every line for rg -n.
const RG_QUOTED_PATTERN = /^(?!'\^)(["'])(?:\^|\^?[\p{L}\p{N}_.][\p{L}\p{N}_.*+-]*)\1$/u;
// Get-Content accepts provider paths and comma-separated arrays even with -LiteralPath.
const CONTENT_PATH = /^(?:[A-Za-z]:\/)?[\p{L}\p{N}_.][\p{L}\p{N}_./+-]*$/u;
const FIND_ACTIONS = new Set(["-exec", "-execdir", "-ok", "-okdir", "-delete", "-fprint", "-fprint0", "-fprintf", "-fls"]);
// sed -n with one print command over line numbers.
const SED_PRINT = /^\d+(?:,\d+)?p$/;
// PowerShell's common parameters on its `cat`/`ls` aliases: `-ErrorAction Inquire` (or `-ea 3`) prompts, and the
// prompt's Suspend opens a nested shell whose input no hook sees.
const POWERSHELL_PROMPTING = /^-(ea|wa|infa|db|err|war|inf|deb)/i;

// PowerShell splits a single-dash word at its first `.` (`-fprint./x` reaches find as `-fprint` and `./x`).
function option(arg: string): string {
  return arg.startsWith("-") && !arg.startsWith("--") ? arg.split(".")[0] : arg;
}

function denyReason(detail: string): string {
  return `reviewer 是唯讀的，${detail}。需要修改或執行的事項請寫進 finding，交給主對話處理。`;
}

// git accepts any unambiguous prefix of a long option, so every prefix of --output that is not also
// another option's prefix (--ou and longer) counts, and likewise --ext-diff from --ext.
function writesOrRuns(option: string): boolean {
  const name = option.split("=")[0];
  return name.length >= 4 && "--output".startsWith(name) || name.length >= 5 && "--ext-diff".startsWith(name);
}

function quotedRgSearch(args: string[]): boolean {
  let index = 0;
  while (index < args.length) {
    if (RG_SEARCH_FLAG.test(args[index])) index++;
    else if (/^-[ABC]$/.test(args[index]) && /^\d+$/.test(args[index + 1] ?? "")) index += 2;
    else break;
  }
  if (args[index] === "-e" || args[index] === "--regexp") index++;
  return RG_QUOTED_PATTERN.test(args[index] ?? "") && args.slice(index + 1).every(path => !path.startsWith("-") && LITERAL_COMMAND.test(path));
}

function readOnlyCommand(command: string): boolean {
  const [name, ...args] = command.split(/ +/).filter(Boolean);
  if (!LITERAL_COMMAND.test(command)) return name === "rg" && quotedRgSearch(args);
  if (name === "Get-Content") {
    if (args[0] !== "-LiteralPath" || !CONTENT_PATH.test(args[1] ?? "")) return false;
    return args.length === 2 || (args.length === 4 && (args[2] === "-TotalCount" || args[2] === "-Tail") && /^[1-9]\d*$/.test(args[3]));
  }
  if (name === "git") return args[0] === "--no-pager" && GIT_SUBCOMMANDS.has(args[1]) && !args.slice(2).some(writesOrRuns);
  if (name === "sed") return args[0] === "-n" && SED_PRINT.test(args[1] ?? "") && args.slice(2).every((arg) => !arg.startsWith("-"));
  if (name === "find") return !args.some((arg) => FIND_ACTIONS.has(option(arg)));
  if (name === "rg") return !args.some((arg) => arg.startsWith("--pre") || arg.startsWith("--hostname-bin"));
  return PLAIN_COMMANDS.has(name) && !args.some((arg) => POWERSHELL_PROMPTING.test(option(arg)));
}

export function reviewGuardReason(payload: JsonObject, platform: string): string | undefined {
  if (typeof payload.agent_type !== "string" || !REVIEWER_TYPES.has(payload.agent_type)) return undefined;
  const tool = payload.tool_name;
  if (typeof tool !== "string" || !tool) return undefined;
  const lower = platform.toLowerCase();
  if (lower === "claude") return CLAUDE_TOOLS.has(tool) ? undefined : denyReason(`只能用 Read、Grep、Glob 讀取、用 SubagentHandback 交回報告，不能使用 ${tool}`);
  if (lower !== "codex") return undefined;
  if (tool === "apply_patch" || tool === "spawn_agent" || tool.startsWith("mcp__")) return denyReason(`不能使用 ${tool}`);
  if (tool !== "Bash") return undefined;
  const input = payload.tool_input;
  const command = input && typeof input === "object" && !Array.isArray(input) ? input.command : undefined;
  if (typeof command === "string" && readOnlyCommand(command)) return undefined;
  return denyReason(`只能執行唯讀指令白名單（${READ_ONLY_COMMANDS}），這個指令不在白名單內`);
}

// Claude's Agent tool runs in the background unless run_in_background is false, and a reviewer left in the
// background makes the main agent end its turn while it waits, which stop-check blocks. The flag only asks for
// the foreground: the desktop app still runs the reviewer in the background. Returns the updated input for a
// reviewer dispatch from a non-reviewer caller.
function foregroundReviewerInput(payload: JsonObject): JsonObject | undefined {
  if (isReviewerType(payload.agent_type)) return undefined;
  if (payload.tool_name !== "Agent" && payload.tool_name !== "Task") return undefined;
  const input = payload.tool_input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  if (!isReviewerType(input.subagent_type)) return undefined;
  return { ...input, run_in_background: false };
}

const ROLE_OF_TYPE = { "code-reviewer": "code", "security-reviewer": "security" } as const;
const isReviewerType = (type: unknown): type is keyof typeof ROLE_OF_TYPE => typeof type === "string" && REVIEWER_TYPES.has(type);
const DISPATCH_WAIT_MS = 5000;

// The one call that reads the worktree state before running: a reviewer dispatch. The prompt is replaced by the
// stored brief of that role, so the reviewer sees only what review-mark --prepare generated; the dispatch is held
// until a prepare matches the current code. The fingerprint is computed outside the state lock (it scans the
// worktree); the lock only compares it. A cwd outside any worktree has no review to protect and is left alone.
// Anything else that goes wrong (a state that cannot be read, a lock held past the wait) is a denial, never a
// pass-through: letting the main agent's own prompt through would hand the reviewer its account of the implementation.
function reviewerDispatch(payload: JsonObject, root: string): { deny: string } | { input: JsonObject } | undefined {
  const base = foregroundReviewerInput(payload);
  if (!base) return undefined;
  const type = base.subagent_type as keyof typeof ROLE_OF_TYPE;
  const role = ROLE_OF_TYPE[type];
  const prepare = remedyCommand(root, "review-mark", `--prepare${role === "security" ? " --role security" : ""} --spec <規格檔或文字>`);
  const hold = (detail: string): { deny: string } => ({ deny: `${detail}。reviewer 收到的 brief 由系統產生，不必自己寫派工內容；先執行 ${prepare}（寫目標與規格章節，或已確認的規格與例子；同一個基準下第二次起可省略 --spec），再派 ${type}。` });
  const retry = (detail: string): { deny: string } => ({ deny: `${detail}，這次沒有派出 ${type}（reviewer 的 brief 必須由系統換入，不能放行自己寫的派工內容）。稍後重試同一個派工；持續失敗時先執行 ${prepare}。` });
  let repo: string | undefined;
  try { repo = worktreeRoot(realPathOf(hookCwd(payload))); } catch { repo = undefined; }
  if (!repo) return { input: base };
  const worktree = repo;
  try {
    const peeked = peekWorktreeState(root, worktree);
    const fingerprint = peeked ? evaluate(root, worktree, peeked).reviewFingerprint : undefined;
    return withWorktreeState(root, worktree, (state) => {
      const prepared = state.prepared;
      if (!prepared || prepared.baseline_rebuilt) return hold("還沒有對目前的基準執行 review-mark --prepare");
      if (prepared.fingerprint !== fingerprint) return hold("程式或文件在最近一次 review-mark --prepare 之後又改過");
      const run = prepared.roles?.[role];
      if (!run) return hold(role === "security" ? "還沒有 security 的 brief（code review 已準備或已通過才能 --prepare --role security）" : `最近一次 review-mark --prepare 沒有產生 ${role} 的 brief`);
      run.dispatched_at = now();
      return { input: { ...base, prompt: run.text } };
    }, { waitMs: DISPATCH_WAIT_MS });
  } catch (error) {
    return retry(error instanceof LockBusyError ? "工作樹狀態檔被其他 agent-workflow 程序占用" : `無法讀取工作樹狀態（${displayText((error as Error).message)}）`);
  }
}

function responseText(response: unknown): string {
  if (typeof response === "string") return response;
  if (!response || typeof response !== "object" || Array.isArray(response)) return "";
  const record = response as JsonObject;
  if (Array.isArray(record.content)) return record.content.map((part) => part && typeof part === "object" && !Array.isArray(part) && typeof part.text === "string" ? part.text : "").filter(Boolean).join("\n");
  return typeof record.text === "string" ? record.text : "";
}

// Updates the brief of `role` that a current prepare of the worktree the hook runs in holds, when it `matches`. A failure is
// left to review-mark --result, which asks for a judgement the hook did not read.
function updateRun(payload: JsonObject, root: string, role: ReviewRole, matches: (run: RoleRun) => boolean, update: (run: RoleRun) => void): void {
  try {
    const repo = worktreeRoot(realPathOf(hookCwd(payload)));
    if (!repo) return;
    withWorktreeState(root, repo, (state) => {
      const run = state.prepared && !state.prepared.baseline_rebuilt ? state.prepared.roles?.[role] : undefined;
      if (run && matches(run)) update(run);
    }, { waitMs: DISPATCH_WAIT_MS });
  } catch { /* see above */ }
}

// Files a report that comes from the reviewer itself, named by the agent id of the payload.
function recordReport(payload: JsonObject, root: string, message: unknown, receive: typeof receiveHandback): void {
  const agent = payload.agent_id;
  if (typeof message !== "string" || typeof agent !== "string" || !agent || !isReviewerType(payload.agent_type)) return;
  // A report whose sender no dispatch has named yet is kept until the dispatch call names it.
  updateRun(payload, root, ROLE_OF_TYPE[payload.agent_type], (run) => !!run.agents?.includes(agent) || (!!run.dispatched_at && !run.reported), (run) => receive(run, agent, message, now()));
}

// PostToolUse for Agent and Task (Claude): names the reviewer started with the current brief and, in the foreground, reads
// its report. Only a prompt identical to the stored brief counts; a prompt the main agent wrote or edited, or another
// subagent type, stores nothing. SubagentStop for a reviewer (Claude): reads its last message. Never answers, so a reviewer
// is never kept from stopping. The report is the reviewer's own word and the hook only carries it.
export function runSecurityBoundary(payload: JsonObject, platform = "Claude", root = stateRoot()): void {
  if (platform.toLowerCase() !== "claude") return;
  if (payload.hook_event_name === "SubagentStop") return recordReport(payload, root, payload.last_assistant_message, receiveLastMessage);
  if (payload.tool_name !== "Agent" && payload.tool_name !== "Task") return;
  const input = payload.tool_input;
  if (!input || typeof input !== "object" || Array.isArray(input) || !isReviewerType(input.subagent_type)) return;
  const role = ROLE_OF_TYPE[input.subagent_type];
  const id = briefIdOf(input.prompt);
  if (id?.role !== role) return;
  const response = payload.tool_response;
  const record = response && typeof response === "object" && !Array.isArray(response) ? response : {};
  const agent = typeof record.agentId === "string" ? record.agentId : undefined;
  const text = record.status === "async_launched" ? "" : responseText(response);
  updateRun(payload, root, role, (run) => run.text === input.prompt, (run) => receiveDispatchResult(run, agent, text, now()));
}

// PreToolUse for a reviewer's own SubagentHandback (Claude): the reviewer's last message may no longer hold the report.
function recordHandback(payload: JsonObject, root: string): void {
  if (payload.tool_name !== "SubagentHandback") return;
  const input = payload.tool_input;
  recordReport(payload, root, input && typeof input === "object" && !Array.isArray(input) ? input.message : undefined, receiveHandback);
}

// `\\host\share` and its device spellings, but not a local drive or volume spelled that way (`\\?\C:\`).
const NETWORK_ROOT = /^[\\/]{2}(?![?.][\\/](?:[a-z]:|volume\{))/i;
// As many as Windows follows in one path, the most of the supported systems.
const MAX_LINKS = 63;

// Whether a path is on a network share other than the one `from` is on, so that opening it would connect to its host.
function onOtherShare(path: string, from: string): boolean {
  const { root } = parse(path);
  return NETWORK_ROOT.test(root) && normal(root) !== normal(parse(from).root);
}

// The real path of one that a tool call names. The hook may run before the user approves the call, so each part is checked for
// a link before anything below it is opened, and a path on another share is not opened but returned as written. With entryOnly
// the last part is left alone, so removing a link checks its entry, not its destination. Undefined when no system would follow
// that many links. The path alone does not tell whether it was opened: a drive the user mapped to a share is, and becomes one.
function namedPath(cwd: string, path: string, entryOnly = false): { path: string; opened: boolean } | undefined {
  const windows = process.platform === "win32";
  // Windows drops `alias/..` before it looks at the disk. Elsewhere the alias is followed first, so `..` has to stay.
  const against = (from: string, to: string): string => windows ? resolve(from, to) : isAbsolute(to) ? to : from + sep + to;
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

function editedTargetPaths(payload: JsonObject, platform: string): string[] {
  const tool = payload.tool_name;
  const input = payload.tool_input;
  if (typeof tool !== "string" || !input || typeof input !== "object" || Array.isArray(input)) return [];
  const lower = platform.toLowerCase();
  const cwd = realPathOf(hookCwd(payload));
  const paths = new Set<string>();
  const entryOf = (named: string): string | undefined => namedPath(cwd, named, true)?.path;
  const addTarget = (named: string, entryOnly = false) => {
    // Delete and move remove the directory entry. Writes can also affect the symlink target.
    for (const path of [entryOf(named), entryOnly ? undefined : namedPath(cwd, named)?.path]) if (path) paths.add(path);
  };
  if (lower === "claude") {
    if (!["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) return [];
    const target = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : undefined;
    if (target) addTarget(target);
  }
  if (lower === "codex" && tool === "apply_patch") {
    const listed = new Set<string>();
    for (const patch of [input.patch, input.input]) {
      if (typeof patch !== "string") continue;
      const lines = patch.split(/\r?\n/);
      for (const [i, line] of lines.entries()) {
        const match = /^\*\*\*\s+(Add\s+File|Update\s+File|Delete\s+File|Move\s+to):\s+(.+)$/.exec(line);
        if (!match) continue;
        const named = match[2].trim(), entry = entryOf(named);
        if (entry) listed.add(normal(entry));
        addTarget(named, match[1].startsWith("Delete") || (match[1].startsWith("Update") && /^\*\*\* Move to: /.test(lines[i + 1] ?? "")));
      }
    }
    for (const field of [input.file_path, input.path]) {
      if (typeof field !== "string" || !field) continue;
      const entry = entryOf(field);
      if (entry && !listed.has(normal(entry))) addTarget(field);
    }
  }
  return [...paths];
}

// Match the deepest registered root first: the main worktree also contains .worktrees/<name>/.
function editWorktreeMismatch(payload: JsonObject, platform: string, repo: string): string | undefined {
  const paths = editedTargetPaths(payload, platform);
  if (!paths.length) return;
  const trees = registeredWorktrees(repo);
  const source = trees.find(tree => normal(tree.path) === normal(repo));
  if (!source || trees.length < 2) return;
  for (const absolute of paths) {
    const target = trees.find(tree => isWithin(absolute, tree.path));
    if (target && target !== source) {
      return `目前 Hook 位於分支 ${displayText(source.branch)}（${displayText(repo)}），編輯目標位於分支 ${displayText(target.branch)}（${displayText(target.path)}）。請在目標工作樹開啟對話，確認基準後再修改。`;
    }
  }
}

function lookupNote(payload: JsonObject, platform: string, root: string, worktree?: string): string | undefined {
  const targets = editedTargetPaths(payload, platform);
  if (!targets.length) return undefined;
  const cwd = realPathOf(hookCwd(payload));
  const repo = worktree ?? worktreeRoot(cwd);
  if (!repo) return undefined;
  const paths = new Set<string>();
  for (const abs of targets) {
    if (!isWithin(abs, repo)) continue;
    const rel = relative(repo, abs).replaceAll("\\", "/");
    if (rel && classify(repo, rel) === "code") paths.add(rel);
  }
  if (!paths.size) return undefined;
  // A subagent's parent is unknown. Its edits count for all sessions but its hints cannot stand in for theirs.
  const subagent = typeof payload.agent_id === "string" || typeof payload.agent_type === "string";
  const session = subagent ? undefined : hookSessionId(payload);
  const editor = subagent ? ANY_SESSION : session;
  const state = peekWorktreeState(root, repo);
  const checked = new Set(session && state ? lookupHistory(state, session).files : []);
  const searched = [...paths].filter(path => !checked.has(normalizeRepoPath(path)));
  if (!searched.length && alreadyEditor(state, editor)) return undefined;
  // The documents may be a link themselves, and this may run before the edit is approved.
  const readable = namedPath(repo, DOC_ROOT)?.opened;
  // Search outside the lock, then merge against the latest history so simultaneous edits share one notice.
  let found: ReturnType<typeof relatedDocs> | undefined;
  try { found = searched.length && readable ? relatedDocs(repo, searched) : []; }
  catch { /* Keep the editor attribution and retry the document lookup on the next edit. */ }
  const fresh = withWorktreeState(root, repo, locked => {
    if (editor) recordEditorSession(locked, editor);
    if (!session || !found) return found ?? [];
    const history = lookupHistory(locked, session);
    // Cards cover the whole patch, but later paths still need a chance to find unindexed notes.
    const checkedPaths = searched.slice(0, UNINDEXED_PATH_LIMIT);
    history.files = [...new Set([...history.files, ...checkedPaths.map(normalizeRepoPath)])];
    const seen = new Set(history.docs);
    const unseen = found.filter(doc => !seen.has(doc.path));
    history.docs.push(...unseen.map(doc => doc.path));
    return unseen;
  });
  if (!fresh.length) return undefined;
  return [
    `編輯 ${searched.map(displayText).join("、")} 的程式檔案前後可以讀的相關文件：`,
    ...fresh.map((doc) => doc.kind === "covers" ? `- ${displayText(doc.path)}：${displayText(doc.description)}` : `- ${displayText(doc.path)}（提到這個路徑、沒有卡片）`),
    "收尾順序：review → final-check → 結束。"
  ].join("\n");
}

function lookupNoteSafe(payload: JsonObject, platform: string, root: string, repo?: string): string | undefined {
  try { return lookupNote(payload, platform, root, repo); } catch { return undefined; }
}

// PostToolUse for Claude's edit tools: the note rides on the result of the edit.
export function runLookupContext(payload: JsonObject, platform = "Claude", root = stateRoot()): void {
  if (platform.toLowerCase() !== "claude") return;
  const note = lookupNoteSafe(payload, platform, root);
  if (note) output({ hookSpecificOutput: { hookEventName: "PostToolUse", additionalContext: note } });
}

const SHELL_TOOLS = new Set(["Bash", "PowerShell"]);
const SHELL_PROBE_WAIT_MS = 5000;

function alreadyEditor(state: WorktreeState | undefined, session: string | undefined): boolean {
  if (!session || !Array.isArray(state?.editor_sessions)) return false;
  return state.editor_sessions.includes(session);
}

// Runs before every non-reviewer tool call (Codex: shell calls): settles the previous shell command's probe
// and, for a shell call by a session not yet recorded as an editor, arms a new one. Only an existing state
// is touched, and a failure here never holds the tool call.
function trackShellEdits(payload: JsonObject, root: string): string | undefined {
  let repo: string | undefined;
  try {
    const cwd = realPathOf(hookCwd(payload));
    repo = worktreeRoot(cwd);
    if (!repo) return;
    const shell = typeof payload.tool_name === "string" && SHELL_TOOLS.has(payload.tool_name);
    const input = payload.tool_input;
    if (shell && input && typeof input === "object" && !Array.isArray(input)) {
      const directory = input.workdir ?? input.cwd;
      if (typeof directory === "string" && directory) {
        const actual = namedPath(cwd, directory)?.path;
        const tree = actual && registeredWorktrees(repo).find(tree => isWithin(actual, tree.path));
        if (tree) repo = tree.path;
      }
    }
    if (!existsSync(statePath(root, repo))) return repo;
    const worktree = repo;
    const state = peekWorktreeState(root, worktree);
    const subagent = typeof payload.agent_id === "string" || typeof payload.agent_type === "string";
    const session = subagent ? ANY_SESSION : hookSessionId(payload);
    if (!state?.shell_probe && (!shell || !session || alreadyEditor(state, session))) return repo;
    withWorktreeState(root, worktree, (locked) => {
      const current = shellSnapshot(worktree, locked);
      resolveShellProbe(locked, current.fingerprint);
      if (shell && session && !alreadyEditor(locked, session)) locked.shell_probe = { session, ...current };
    }, { waitMs: SHELL_PROBE_WAIT_MS });
  } catch { /* an unreadable state is reported by the session and stop hooks */ }
  return repo;
}

// The words of each simple command in a shell text. Quotes group a word, and the body of a here-document or a PowerShell
// here-string is text. A parenthesis stands as a command of its own. This reads what an agent usually writes; it is not a
// shell parser.
function simpleCommands(text: string, powershell: boolean): string[][] {
  const source = text.replaceAll("\r\n", "\n")
    .replace(/<<-?[ \t]*(['"]?)([A-Za-z_]\w*)\1([^\n]*)\n(?:[^\n]*\n)*?[ \t]*\2[ \t]*(?=\n|$)/g, "$3")
    .replace(/@(['"])[ \t]*\n[\s\S]*?\n\1@/g, "''");
  const escape = powershell ? "`" : "\\";
  const commands: string[][] = [[]];
  let word: string | undefined, quote = "";
  const endWord = (): void => { if (word !== undefined) commands.at(-1)!.push(word); word = undefined; };
  for (let i = 0; i < source.length; i += 1) {
    const char = source[i], next = source[i + 1] ?? "";
    if (char === escape && next === "\n") i += 1;
    // A backslash before a letter is kept: it is how an unquoted Windows path reads.
    else if (char === escape && quote !== "'" && (quote ? /["$`\\]/ : /[\s"'$`\\;&|()]/).test(next)) { word = (word ?? "") + next; i += 1; }
    else if (quote) { if (char === quote) quote = ""; else word += char; }
    else if (char === "'" || char === '"') { quote = char; word ??= ""; }
    else if (char === "#" && word === undefined) while (i + 1 < source.length && source[i + 1] !== "\n") i += 1;
    else if (char === "{" ? word === undefined : char === "}" ? !word?.includes("{") : ";&|\n()".includes(char)) { endWord(); commands.push(...("()".includes(char) ? [[char], []] : [[]])); }
    else if (/\s/.test(char)) endWord();
    else word = (word ?? "") + char;
  }
  endWord();
  return commands;
}

const SHELL_KEYWORDS = new Set(["if", "then", "elif", "else", "while", "until", "do", "!", "time", "command"]);
const PUSH_DIRECTORY = new Set(["pushd", "push-location"]), POP_DIRECTORY = new Set(["popd", "pop-location"]);
const CHANGE_DIRECTORY = new Set(["cd", "chdir", "sl", "set-location", ...PUSH_DIRECTORY]);
const GIT_VALUE_OPTIONS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--attr-source"]);

// The directories in which a shell command runs `git commit`. One that only the shell can work out (`mktemp -d`, a variable set
// elsewhere) is left out: it is most often a throwaway repository, and holding its commit for this worktree would be wrong.
function commitDirectories(command: string, powershell: boolean, start: string): string[] {
  if (!/\bcommit\b/.test(command)) return [];
  const variables = new Map<string, string | undefined>();
  const expand = (text: string): string | undefined => {
    let known = true;
    const filled = text.replace(/\$(?:\{(?:env:)?(\w+)\}|(?:env:)?(\w+))/gi, (_, braced?: string, plain?: string) => {
      const name = (braced ?? plain)!, value = variables.has(name) ? variables.get(name) : process.env[name];
      known &&= value !== undefined;
      return value ?? "";
    });
    return known && !/[$`*]/.test(filled) ? filled : undefined;
  };
  const under = (directory: string | undefined, path: string): string | undefined => {
    // Git Bash writes a Windows drive as `/c/`.
    const drive = process.platform === "win32" ? /^\/([a-z])(?=\/|$)/i : /^(?!)/;
    const local = expand(path)?.replace(drive, "$1:/").replace(/^~(?=[\\/]|$)/, () => homedir());
    return local === undefined || (directory === undefined && !isAbsolute(local)) ? undefined : resolve(directory ?? "", local);
  };
  const found: string[] = [];
  let directory: string | undefined = start;
  const entered: (string | undefined)[] = [], pushed: (string | undefined)[] = [];
  for (const words of simpleCommands(command, powershell)) {
    // What a subshell changes ends with it.
    if (words[0] === "(") entered.push(directory);
    if (words[0] === ")" && entered.length) directory = entered.pop();
    const at = words.findIndex((word) => !SHELL_KEYWORDS.has(word) && !/^\w+=/.test(word));
    // PowerShell keeps what a command prints in `$out = git commit`.
    const [first, ...args] = at < 0 ? [] : words.slice(words[at].startsWith("$") && words[at + 1] === "=" ? at + 2 : at);
    const assigned = at < 0 ? words : first === "export" ? args : words[at].startsWith("$") ? [words.join(" ").slice(1)] : [];
    for (const word of assigned) {
      const [, variable, value] = /^(\w+)\s*=\s*(.*)$/s.exec(word) ?? [];
      if (variable) variables.set(variable, value ? expand(value) : undefined);
    }
    const name = first?.split(/[\\/]/).at(-1)!.toLowerCase().replace(/\.exe$/, "");
    if (name && PUSH_DIRECTORY.has(name)) pushed.push(directory);
    if (name && CHANGE_DIRECTORY.has(name)) {
      const to = args.find((arg) => !arg.startsWith("-"));
      directory = to && under(directory, to);
    }
    if (name && POP_DIRECTORY.has(name)) directory = pushed.pop();
    if (name !== "git") continue;
    let target = directory, index = 0;
    for (; args[index]?.startsWith("-"); index += GIT_VALUE_OPTIONS.has(args[index]) ? 2 : 1) if (args[index] === "-C") target = under(target, args[index + 1] ?? ".");
    if (args[index] === "commit" && target !== undefined) found.push(target);
  }
  return found;
}

// The recorded worktree that a directory named by a command belongs to. This runs before the user approves the command, so
// the directory is matched by its text and nothing outside a recorded worktree is opened: no network path, and not where a
// link leads. One that does not exist yet, or that a repository of its own has taken, does not belong to the worktree above it.
function recordedWorktree(root: string, directory: string): string | undefined {
  const below: string[] = [];
  let at = directory;
  for (; !existsSync(statePath(root, at)); at = dirname(at)) {
    if (dirname(at) === at) return undefined;
    below.unshift(at);
  }
  const elsewhere = below.some((path) => (lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink() ?? true) || !!lstatSync(join(path, ".git"), { throwIfNoEntry: false }));
  return elsewhere ? undefined : worktreeRoot(at);
}

// Holds a `git commit` of code the stop check would not let the agent finish with. A failure here lets the commit through
// and says so at once, since the stop no longer sees what was committed.
function commitCheck(payload: JsonObject, root: string): JsonObject | undefined {
  const { tool_name: tool, tool_input: input } = payload;
  if (typeof tool !== "string" || !SHELL_TOOLS.has(tool) || !input || typeof input !== "object" || Array.isArray(input) || typeof input.command !== "string") return undefined;
  try {
    const cwd = realPathOf(hookCwd(payload)), named = input.workdir ?? input.cwd;
    const directories = commitDirectories(input.command, tool === "PowerShell", typeof named === "string" ? resolve(cwd, named) : cwd);
    const repos = new Set(directories.map((directory) => recordedWorktree(root, directory)).filter((repo) => repo !== undefined));
    const refusals = [...repos].map((repo) => commitRefusal(payload, root, repo)).filter(Boolean);
    if (!refusals.length) return undefined;
    return { hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: refusals.join("\n\n") } };
  } catch (error) {
    const cause = error instanceof LockBusyError ? "工作樹狀態檔被其他 agent-workflow 程序占用" : displayText((error as Error).message);
    return { systemMessage: `agent-workflow commit 前檢查無法判斷，已放行：${cause}。commit 之後結束檢查不再追蹤這些修改，請確認審查與檢查是否完成。` };
  }
}

export function runReviewGuard(payload: JsonObject, platform = "Claude", root = stateRoot()): void {
  const reason = reviewGuardReason(payload, platform);
  if (reason) return output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
  if (isReviewerType(payload.agent_type)) {
    if (platform.toLowerCase() === "claude") recordHandback(payload, root);
    return;
  }
  const repo = trackShellEdits(payload, root);
  const mismatch = repo && editWorktreeMismatch(payload, platform, repo);
  if (mismatch) return output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: mismatch } });
  const commit = commitCheck(payload, root);
  if (commit) return output(commit);
  const dispatch = platform.toLowerCase() === "claude" ? reviewerDispatch(payload, root) : undefined;
  if (dispatch && "deny" in dispatch) return output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: dispatch.deny } });
  if (dispatch) return output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: dispatch.input } });
  if (repo && platform.toLowerCase() === "codex") {
    const note = lookupNoteSafe(payload, platform, root, repo);
    if (note) output({ hookSpecificOutput: { hookEventName: "PreToolUse", additionalContext: note } });
  }
}
