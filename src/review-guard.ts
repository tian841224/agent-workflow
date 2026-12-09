// PreToolUse guard that keeps the code-reviewer and security-reviewer subagents read-only. The agent
// definition files already limit Claude reviewers to Read, Grep and Glob; this hook is the second
// layer, and the only one Codex has. It answers from the payload alone, with no state file, lock or
// git call, because it runs before every tool call of the main agent too.
//
// Not a security boundary: Codex commands are judged by their text, and a reviewer that the main
// agent did not start as one of these two agent types is never matched. The text is never parsed as
// shell: a command may contain only characters that the shell treats literally, so quoting, expansion,
// redirection and chaining cannot occur, and what is left is split on spaces and checked word by word.
import { realpathSync } from "node:fs";
import { posix, relative, resolve } from "node:path";
import { JsonObject, hookCwd, isWithin, output, readJson, stateRoot } from "./core.js";
import { WorktreeState, classify, isDirCoveredByLookup, quoteArg, remedyCommand, statePath, worktreeRoot } from "./worktree-state.js";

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

function lookupGuardReason(payload: JsonObject, platform: string, root: string): string | undefined {
  const targets = editedTargetPaths(payload, platform);
  if (!targets.length) return undefined;
  let cwd = resolve(hookCwd(payload));
  try { cwd = realpathSync.native(cwd); } catch { /* keep resolved cwd when path does not exist */ }
  const repo = worktreeRoot(cwd);
  if (!repo) return undefined;
  let state: WorktreeState | undefined;
  try { state = readJson(statePath(root, repo)) as WorktreeState; } catch { state = undefined; }
  const missingDirs: string[] = [];
  for (const rawTarget of targets) {
    const abs = resolve(cwd, rawTarget);
    if (!isWithin(abs, repo)) continue;
    const rel = relative(repo, abs).replaceAll("\\", "/");
    if (!rel || classify(repo, rel) !== "code") continue;
    const dir = posix.dirname(rel);
    const normalizedDir = dir === "." ? "." : dir;
    if (!isDirCoveredByLookup(normalizedDir, state?.lookup_dirs) && !missingDirs.includes(normalizedDir)) missingDirs.push(normalizedDir);
  }
  if (!missingDirs.length) return undefined;
  const pathsArg = missingDirs.map((dir) => dir === "." ? "." : `${dir}/`).join(",");
  return `編輯程式檔案前須先執行 project-doc Lookup 確認相關規範與設計文件：${remedyCommand(root, "project-doc", `--action Lookup --repo-root ${quoteArg(repo)} --paths ${quoteArg(pathsArg)}`)}`;
}

export function runReviewGuard(payload: JsonObject, platform = "Claude", root = stateRoot()): void {
  const reason = reviewGuardReason(payload, platform);
  if (reason) return output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
  const updatedInput = platform.toLowerCase() === "claude" ? foregroundReviewerInput(payload) : undefined;
  if (updatedInput) return output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput } });
  if (typeof payload.agent_type !== "string" || !REVIEWER_TYPES.has(payload.agent_type)) {
    const lookupReason = lookupGuardReason(payload, platform, root);
    if (lookupReason) return output({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: lookupReason } });
  }
}
