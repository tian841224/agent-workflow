// Two one-shot reminders that keep an agent from drifting out of the managed workflow. Both only add
// context: the platform never waits on them, and any failure ends silently, so a broken reminder can
// never stop a prompt or an edit.
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { hookCwd, hookInvocationNum, hookSessionId, Json, JsonObject, output, projectIdentity, readJson, sha256, writeAtomic } from "./core.js";
import { OPEN_STATUSES } from "./lifecycle/task-store.js";

const EDIT_THRESHOLD = 5;
const DOCUMENT_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".rst", ".adoc"]);

type SessionState = { tasks?: boolean; edits?: boolean; files?: string[] };

// Per-session scratch lives in the OS temp directory beside the other session markers: it is only
// meaningful while the session runs, and session-cleanup removes it by name.
function stateFile(sessionId: string): string {
  return join(tmpdir(), `agent-workflow-reminder-${sha256(sessionId).slice(0, 16)}.json`);
}
function loadState(file: string): SessionState {
  try {
    const parsed = existsSync(file) ? JSON.parse(readFileSync(file, "utf8")) : {};
    // Anything but a plain object (a corrupted or edited file) is treated as no state.
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed as SessionState : {};
  } catch { return {}; }
}
// Atomic, so a hook that reads while another writes sees the old or the new state, never half a file.
// Returns false when the state could not be stored, so a caller can avoid repeating a reminder it cannot remember.
function saveState(file: string, state: SessionState): boolean {
  try { writeAtomic(file, JSON.stringify(state)); return true; } catch { return false; }
}

type OpenTask = { path: string; status: string };

// Tasks of the current worktree that are neither closed nor superseded. A task written by an older
// runtime may lack worktree_id, so it is counted rather than hidden.
function openTasks(root: string, cwd: string): OpenTask[] {
  try {
    const identity = projectIdentity(cwd);
    const directory = join(root, "projects", identity.projectId, "tasks");
    if (!existsSync(directory)) return [];
    const result: OpenTask[] = [];
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue;
      const file = join(directory, entry.name, "task.json");
      if (!existsSync(file)) continue;
      let task: JsonObject; try { task = readJson(file); } catch { continue; }
      const lifecycle = task.lifecycle && typeof task.lifecycle === "object" && !Array.isArray(task.lifecycle) ? task.lifecycle as JsonObject : {};
      const status = String(lifecycle.status || "");
      if (!OPEN_STATUSES.includes(status)) continue;
      if (task.worktree_id && task.worktree_id !== identity.worktreeId) continue;
      result.push({ path: join(directory, entry.name), status });
    }
    return result;
  } catch { return []; }
}

function context(event: string, text: string): Json {
  return { hookSpecificOutput: { hookEventName: event, additionalContext: text } };
}

// Unfinished work is easy to lose across prompts, so it is named once per session: on Claude and
// Codex with the first submitted prompt (and again after compaction), on Antigravity at SessionStart.
// Antigravity expects an injectSteps array in every SessionStart/PreInvocation answer.
export function runTaskReminder(payload: JsonObject, root: string, platform = "Claude"): void {
  const antigravity = platform.toLowerCase() === "antigravity";
  const invocationNum = hookInvocationNum(payload);
  const text = antigravity && invocationNum !== undefined && invocationNum !== 0 ? "" : taskReminderText(payload, root);
  if (antigravity) output({ injectSteps: text ? [{ systemMessage: { systemMessage: text } }] : [] });
  else if (text) output(context("UserPromptSubmit", text));
}

function taskReminderText(payload: JsonObject, root: string): string {
  const sessionId = hookSessionId(payload);
  if (!sessionId) return "";
  const file = stateFile(sessionId); const state = loadState(file);
  if (state.tasks) return "";
  state.tasks = true;
  if (!saveState(file, state)) return "";
  const open = openTasks(root, hookCwd(payload));
  if (!open.length) return "";
  // The path comes from the state directory; control characters and backticks are dropped so a name cannot reshape the message.
  const lines = open.map((task) => `- ${[...task.path].filter((char) => char.charCodeAt(0) > 31 && char !== "\u007f" && char !== "`").join("")} (${task.status})`).join("\n");
  return `agent-workflow: this worktree has unfinished task(s):\n${lines}\nFinish one with \`agent-workflow close-task --task-path <task>\`, park it with \`agent-workflow pause --task <task>\`, or drop it with \`agent-workflow supersede --task <task>\`. Skip this when the current request is unrelated to them.`;
}

// Claude names the edited file in tool_input.file_path. Codex edits through apply_patch, whose
// patch text names each file in a header line; the field that carries the text is not relied on.
const PATCH_FILE_HEADER = /^\*\*\* (?:(?:Add|Update|Delete) File|Move to): (.+)$/gm;
function editedPaths(input: Json | undefined): string[] {
  if (typeof input === "string") return [...input.matchAll(PATCH_FILE_HEADER)].map((match) => match[1].trim());
  if (!input || typeof input !== "object") return [];
  if (!Array.isArray(input) && typeof input.file_path === "string") return [input.file_path];
  return (Array.isArray(input) ? input : Object.values(input)).flatMap(editedPaths);
}

// PostToolUse (file edits): the entry gate for managed work is the agent's own judgment, so a session
// that has changed several source files without opening a task is asked to make that judgment again.
// Only the counter file is touched until the threshold is reached.
export function runEditReminder(payload: JsonObject, root: string): void {
  const sessionId = hookSessionId(payload);
  const cwd = hookCwd(payload);
  if (!sessionId) return;
  const counted = editedPaths(payload.tool_input).flatMap((target) => {
    if (DOCUMENT_EXTENSIONS.has(extname(target).toLowerCase())) return [];
    const inside = relative(resolve(cwd), resolve(cwd, target));
    return !inside || inside === ".." || inside.startsWith(`..${sep}`) || isAbsolute(inside) ? [] : [inside.replaceAll("\\", "/").toLowerCase()];
  });
  if (!counted.length) return;
  const file = stateFile(sessionId); const state = loadState(file);
  if (state.edits) return;
  const files = new Set([...(state.files || []), ...counted]);
  if (files.size < EDIT_THRESHOLD) { saveState(file, { ...state, files: [...files] }); return; }
  if (!saveState(file, { ...state, edits: true, files: [...files] })) return;
  if (openTasks(root, cwd).length) return;
  output(context("PostToolUse", `agent-workflow: ${files.size} source files were changed in this session and no task is open. Decide managed_change again per AGENTS.md: if the change affects behavior, data, contracts, security, delivery or verification, load the workflow skill and run task-init before continuing. If the user already said this work does not use the workflow, carry on.`));
}
