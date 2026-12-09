// PreToolUse and PostToolUse hooks around the code-reviewer and security-reviewer subagents. The agent
// definition files already limit Claude reviewers to Read, Grep and Glob; the read-only check below is the
// second layer, and the only one Codex has. That check (reviewGuardReason) answers from the payload alone, with
// no state file, lock or git call, because it runs before every tool call of the main agent too.
//
// The rest of this file does read state or take the worktree lock: a reviewer dispatch swaps the prompt for the
// next brief from the stored prepare (reviewerDispatch), runReviewCapture files the reply under its brief, and
// the first edit of a code directory runs Lookup and records it (lookupGuardReason). Each of those runs only for
// its own tool call (an Agent/Task reviewer dispatch, the reply to one, an edit of a code file), so ordinary
// tool calls never touch the state.
//
// Not a security boundary: Codex commands are judged by their text, and a reviewer that the main
// agent did not start as one of these two agent types is never matched. The text is never parsed as
// shell: a command may contain only characters that the shell treats literally, so quoting, expansion,
// redirection and chaining cannot occur, and what is left is split on spaces and checked word by word.
import { posix, relative, resolve } from "node:path";
import { JsonObject, LockBusyError, hookCwd, isWithin, now, output, readJson, realPathOf, stateRoot } from "./core.js";
import { briefIdOf, dispatchedLabel, nextBrief, parseReport, recordDispatch, storeReport } from "./review-brief.js";
import { WorktreeState, classify, displayText, docLookup, evaluate, isDirCoveredByLookup, peekWorktreeState, quoteArg, recordLookupDirs, remedyCommand, statePath, withWorktreeState, worktreeRoot } from "./worktree-state.js";

const REVIEWER_TYPES = new Set(["code-reviewer", "security-reviewer"]);
const CLAUDE_TOOLS = new Set(["Read", "Grep", "Glob"]);
const READ_ONLY_COMMANDS = "git --no-pager diff／show／log／blame／status／ls-files、cat、ls、rg、grep、head、tail、wc、sed -n、find";
// Without --no-pager a terminal pager can open, and a pager lets `!cmd` run a command that no hook sees.
const GIT_SUBCOMMANDS = new Set(["diff", "show", "log", "blame", "status", "ls-files"]);
const PLAIN_COMMANDS = new Set(["cat", "ls", "grep", "head", "tail", "wc"]);
// Letters, digits, spaces and the punctuation a path or option needs. Every quote, `$`, brace, parenthesis,
// `@`, backslash, `%`, `!`, redirection, pipe, `;`, `&`, backtick and control character (a tab and a newline
// included) falls outside it, which leaves the shell nothing to quote, expand, redirect or chain. Globs are out
// too: a repository file named like an option (`--output=x`, `-delete`) would be expanded into the arguments.
// `^` is out because cmd.exe drops it, so `--ou^tput` would reach git as `--output`.
const LITERAL_COMMAND = /^[\p{L}\p{N} _./:=,+\-~#]+$/u;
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

function readOnlyCommand(command: string): boolean {
  if (!LITERAL_COMMAND.test(command)) return false;
  const [name, ...args] = command.trim().split(/ +/);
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
  if (lower === "claude") return CLAUDE_TOOLS.has(tool) ? undefined : denyReason(`只能用 Read、Grep、Glob 讀取，不能使用 ${tool}`);
  if (lower !== "codex") return undefined;
  if (tool === "apply_patch" || tool === "spawn_agent" || tool.startsWith("mcp__")) return denyReason(`不能使用 ${tool}`);
  if (tool !== "Bash") return undefined;
  const input = payload.tool_input;
  const command = input && typeof input === "object" && !Array.isArray(input) ? input.command : undefined;
  if (typeof command === "string" && readOnlyCommand(command)) return undefined;
  return denyReason(`只能執行唯讀指令白名單（${READ_ONLY_COMMANDS}），這個指令不在白名單內`);
}

// Claude's Agent tool runs in the background unless run_in_background is false, and a reviewer left in the
// background makes the main agent end its turn while it waits, which stop-check blocks. Returns the
// updated input for a reviewer dispatch from a non-reviewer caller.
function foregroundReviewerInput(payload: JsonObject): JsonObject | undefined {
  if (typeof payload.agent_type === "string" && REVIEWER_TYPES.has(payload.agent_type)) return undefined;
  if (payload.tool_name !== "Agent" && payload.tool_name !== "Task") return undefined;
  const input = payload.tool_input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return undefined;
  const type = input.subagent_type;
  if (typeof type !== "string" || !REVIEWER_TYPES.has(type)) return undefined;
  return { ...input, run_in_background: false };
}

const ROLE_OF_TYPE = { "code-reviewer": "code", "security-reviewer": "security" } as const;
const DISPATCH_WAIT_MS = 5000;

// The one call that reads the worktree state before running: a reviewer dispatch. The prompt is replaced by the
// next brief of that role, so the reviewer sees only what review-mark --prepare generated; the dispatch is held
// until a prepare matches the current code. The fingerprint is computed outside the state lock (it scans the
// worktree); the lock only compares it and records what was dispatched. A cwd outside any worktree has no
// review to protect and is left alone. Anything else that goes wrong (a state that cannot be read, a lock held
// past the wait) is a denial, never a pass-through: letting the main agent's own prompt through would hand the
// reviewer its account of the implementation, and the reply could not back a pass anyway.
function reviewerDispatch(payload: JsonObject, root: string): { deny: string } | { input: JsonObject } | undefined {
  const base = foregroundReviewerInput(payload);
  if (!base) return undefined;
  const type = base.subagent_type as keyof typeof ROLE_OF_TYPE;
  const role = ROLE_OF_TYPE[type];
  const prepare = remedyCommand(root, "review-mark", `--prepare${role === "security" ? " --role security" : ""} --spec <規格檔>`);
  const hold = (detail: string): { deny: string } => ({ deny: `${detail}。reviewer 收到的 brief 由系統產生，不必自己寫派工內容；先執行 ${prepare}（規格檔是使用者原始需求原文與確認過的規格；同一個基準下第二次起可省略 --spec），再派 ${type}。` });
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
      if (!run) return hold(`最近一次 review-mark --prepare 沒有產生 ${role} 的 brief`);
      const next = nextBrief(run);
      if (!next) return { deny: `${role} 的檢查項目都已經有回報，不需要再派 ${type}；核對 findings 後用 review-mark --result 記錄。` };
      recordDispatch(run, next);
      return { input: { ...base, prompt: next.text } };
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

// PostToolUse for Agent and Task: files a reviewer's reply under the brief its prompt is. Only a prompt identical to
// a brief this prepare's dispatch hook handed out counts (a part that was dispatched, or a supplement that was);
// the id on its first line only finds the role and rules out an earlier prepare. A prompt the main agent wrote or
// edited, or a brief it copied from --prepare without going through the hook, files nothing. Never answers.
// This raises the cost of forging a report, it does not make one impossible: the main agent can still run a
// reviewer through the dispatch hook and write whatever it likes about the result in its own words, and
// --result trusts the reports it was given.
export function runReviewCapture(payload: JsonObject, platform = "Claude", root = stateRoot()): void {
  if (platform.toLowerCase() !== "claude" || (payload.tool_name !== "Agent" && payload.tool_name !== "Task")) return;
  const input = payload.tool_input;
  if (!input || typeof input !== "object" || Array.isArray(input)) return;
  const type = input.subagent_type;
  const id = briefIdOf(input.prompt);
  if (typeof type !== "string" || !(type in ROLE_OF_TYPE) || !id || ROLE_OF_TYPE[type as keyof typeof ROLE_OF_TYPE] !== id.role) return;
  const parsed = parseReport(responseText(payload.tool_response));
  if (!parsed) return;
  try {
    const repo = worktreeRoot(realPathOf(hookCwd(payload)));
    if (!repo) return;
    withWorktreeState(root, repo, (state) => {
      const prepared = state.prepared;
      const run = prepared?.roles?.[id.role];
      if (!prepared || prepared.baseline_rebuilt || !run || prepared.fingerprint.slice(0, 12) !== id.fp12) return;
      const label = dispatchedLabel(run, input.prompt);
      if (label === undefined || label !== id.label) return;
      storeReport(run, label, parsed, now(), "hook");
    }, { waitMs: DISPATCH_WAIT_MS });
  } catch { /* a report that cannot be filed leaves its items uncovered, which --result pass then names */ }
}

function editedTargetPaths(payload: JsonObject, platform: string): string[] {
  const tool = payload.tool_name;
  const input = payload.tool_input;
  if (typeof tool !== "string" || !input || typeof input !== "object" || Array.isArray(input)) return [];
  const lower = platform.toLowerCase();
  if (lower === "claude") {
    if (!["Edit", "Write", "MultiEdit", "NotebookEdit"].includes(tool)) return [];
    const target = typeof input.file_path === "string" ? input.file_path : typeof input.notebook_path === "string" ? input.notebook_path : undefined;
    return target ? [target] : [];
  }
  if (lower === "codex" && tool === "apply_patch") {
    if (typeof input.file_path === "string") return [input.file_path];
    if (typeof input.path === "string") return [input.path];
    const patch = typeof input.patch === "string" ? input.patch : typeof input.input === "string" ? input.input : "";
    return [...patch.matchAll(/^\*\*\*\s+(?:(?:Add|Update|Delete)\s+File|Move\s+to):\s+(.+)$/gm)].map((match) => match[1].trim()).filter(Boolean);
  }
  return [];
}

const LOOKUP_DOC_LIMIT = 20;
const LOOKUP_UNINDEXED_LIMIT = 10;

// The hold carries the Lookup result itself, so the agent reads the documents instead of running a command
// first. The directories are recorded as looked up before the hold is answered, which lets the retry through.
function lookupResult(root: string, repo: string, dirs: string[]): string {
  const paths = dirs.map((dir) => dir === "." ? "." : `${dir}/`);
  const found = docLookup(repo, paths, true);
  recordLookupDirs(root, repo, paths);
  const unindexed = (found.related_unindexed ?? []).slice(0, LOOKUP_UNINDEXED_LIMIT);
  return [
    `編輯程式檔案前先查專案文件：hook 已對 ${paths.map(displayText).join("、")} 執行 Lookup。`,
    ...(found.docs.length ? ["相關文件：", ...found.docs.slice(0, LOOKUP_DOC_LIMIT).map((doc) => `- ${displayText(doc.path)}：${displayText(doc.description)}`)] : []),
    ...(unindexed.length ? ["提到這些路徑但沒有卡片的文件：", ...unindexed.map((doc) => `- ${displayText(String(doc.path))}：${displayText(String(doc.title))}`)] : []),
    ...(found.uncovered.length ? [`沒有文件涵蓋：${found.uncovered.map(displayText).join("、")}`] : []),
    "先讀與這次修改相關的文件，再重試這次編輯。"
  ].join("\n");
}

function lookupGuardReason(payload: JsonObject, platform: string, root: string): string | undefined {
  const targets = editedTargetPaths(payload, platform);
  if (!targets.length) return undefined;
  const cwd = realPathOf(hookCwd(payload));
  const repo = worktreeRoot(cwd);
  if (!repo) return undefined;
  let state: WorktreeState | undefined;
  try { state = readJson(statePath(root, repo)) as WorktreeState; } catch { state = undefined; }
  const missingDirs: string[] = [];
  for (const rawTarget of targets) {
    const abs = realPathOf(resolve(cwd, rawTarget));
    if (!isWithin(abs, repo)) continue;
    const rel = relative(repo, abs).replaceAll("\\", "/");
    if (!rel || classify(repo, rel) !== "code") continue;
    const dir = posix.dirname(rel);
    const normalizedDir = dir === "." ? "." : dir;
    if (!isDirCoveredByLookup(normalizedDir, state?.lookup_dirs) && !missingDirs.includes(normalizedDir)) missingDirs.push(normalizedDir);
  }
  if (!missingDirs.length) return undefined;
  try { return lookupResult(root, repo, missingDirs); } catch {
    const pathsArg = missingDirs.map((dir) => dir === "." ? "." : `${dir}/`).join(",");
    return `編輯程式檔案前須先執行 project-doc Lookup 確認相關規範與設計文件：${remedyCommand(root, "project-doc", `--action Lookup --repo-root ${quoteArg(repo)} --paths ${quoteArg(pathsArg)}`)}`;
  }
}

export function runReviewGuard(payload: JsonObject, platform = "Claude", root = stateRoot()): void {
  const reason = reviewGuardReason(payload, platform);
  if (reason) return output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
  const dispatch = platform.toLowerCase() === "claude" ? reviewerDispatch(payload, root) : undefined;
  if (dispatch && "deny" in dispatch) return output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: dispatch.deny } });
  if (dispatch) return output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: dispatch.input } });
  if (typeof payload.agent_type !== "string" || !REVIEWER_TYPES.has(payload.agent_type)) {
    const lookupReason = lookupGuardReason(payload, platform, root);
    if (lookupReason) return output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: lookupReason } });
  }
}
