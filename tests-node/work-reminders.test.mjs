import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";

const hookBundle = join(process.cwd(), "dist", "agent-workflow-hook.mjs");
const cliBundle = join(process.cwd(), "dist", "agent-workflow.mjs");

// Session markers live in os.tmpdir(), so every sandbox points the hook at its own temp directory;
// otherwise one test's "already reminded" marker would silence another's.
function sandbox() {
  const base = fixtureTemp("agent-workflow-reminders-");
  const state = join(base, "state"); const temp = join(base, "tmp"); const cwd = join(base, "repo");
  for (const directory of [state, temp, cwd]) mkdirSync(directory, { recursive: true });
  const env = { ...process.env, TEMP: temp, TMP: temp, TMPDIR: temp };
  const hook = (command, platform, payload) => {
    const run = spawnSync(process.execPath, [hookBundle, command, "--platform", platform, "--state-root", state], { cwd, env, encoding: "utf8", input: JSON.stringify(payload) });
    assert.equal(run.status, 0, run.stderr);
    return run.stdout.trim() ? JSON.parse(run.stdout) : undefined;
  };
  const openTask = () => {
    const resolved = spawnSync(process.execPath, [cliBundle, "project-resolver", "--path", cwd, "--state-root", state], { cwd, env, encoding: "utf8" });
    assert.equal(resolved.status, 0, resolved.stderr);
    const directory = join(JSON.parse(resolved.stdout).task_root, "20260101-000000-open");
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, "task.json"), JSON.stringify({ id: "20260101-000000-open", lifecycle: { status: "in_progress" } }));
    return directory;
  };
  return { cwd, hook, openTask };
}

const context = (result) => result?.hookSpecificOutput?.additionalContext || "";
const patch = (...files) => ({ command: `*** Begin Patch\n${files.map((file) => `*** Update File: ${file}\n@@\n-old\n+new`).join("\n")}\n*** End Patch` });

test("AC1 Codex names an unfinished task once per session and parks it with pause", () => {
  for (const platform of ["Codex", "Claude"]) {
    const box = sandbox(); const directory = box.openTask();
    const payload = { session_id: `session-${platform}`, cwd: box.cwd, hook_event_name: "UserPromptSubmit" };
    const first = box.hook("task-reminder", platform, payload);
    assert.equal(first.hookSpecificOutput.hookEventName, "UserPromptSubmit", platform);
    assert.ok(context(first).includes(directory), context(first));
    assert.match(context(first), /agent-workflow pause --task/);
    assert.doesNotMatch(context(first), /park it with `agent-workflow resume/);
    assert.equal(box.hook("task-reminder", platform, payload), undefined, `${platform} repeats the reminder`);
  }
});

test("AC1 no unfinished task means no reminder", () => {
  const box = sandbox();
  assert.equal(box.hook("task-reminder", "Codex", { session_id: "quiet", cwd: box.cwd }), undefined);
});

test("AC2 Antigravity reminds at SessionStart with systemMessage and always answers with injectSteps", () => {
  const box = sandbox(); const directory = box.openTask();
  const payload = { conversationId: "conversation-1", workspacePaths: [box.cwd] };
  const first = box.hook("task-reminder", "Antigravity", { ...payload, hookEventName: "SessionStart" });
  assert.equal(first.injectSteps.length, 1);
  assert.ok(first.injectSteps[0].systemMessage.systemMessage.includes(directory));
  assert.deepEqual(box.hook("task-reminder", "Antigravity", { ...payload, invocationNum: 1 }), { injectSteps: [] });
  const quiet = sandbox();
  assert.deepEqual(quiet.hook("task-reminder", "Antigravity", { conversationId: "conversation-2", workspacePaths: [quiet.cwd], hookEventName: "SessionStart" }), { injectSteps: [] });
});

test("AC3 Codex apply_patch edits count toward the edit reminder; documents and outside paths do not", () => {
  const box = sandbox();
  const edit = (toolInput) => box.hook("edit-reminder", "Codex", { session_id: "codex-edits", cwd: box.cwd, hook_event_name: "PostToolUse", tool_name: "apply_patch", tool_input: toolInput });
  assert.equal(edit(patch("src/a.ts", "src/b.ts", "docs/notes.md")), undefined);
  assert.equal(edit(patch("src/a.ts", "../outside/c.ts", "src/c.ts")), undefined);
  assert.equal(edit({ command: "no patch headers here" }), undefined);
  assert.equal(edit(patch("src/d.ts")), undefined, "four source files stay below the threshold");
  const fifth = edit({ command: "*** Begin Patch\n*** Add File: src/e.ts\n+export {};\n*** End Patch" });
  assert.equal(fifth.hookSpecificOutput.hookEventName, "PostToolUse");
  assert.match(context(fifth), /5 source files were changed/);
  assert.equal(edit(patch("src/f.ts")), undefined, "the reminder is one-shot");
});

test("AC3 Claude file_path edits still count, and an open task suppresses the reminder", () => {
  const box = sandbox();
  const edit = (name, session = "claude-edits") => box.hook("edit-reminder", "Claude", { session_id: session, cwd: box.cwd, hook_event_name: "PostToolUse", tool_input: { file_path: join(box.cwd, name) } });
  for (const name of ["a.ts", "b.ts", "c.ts", "d.ts"]) assert.equal(edit(name), undefined);
  assert.match(context(edit("e.ts")), /5 source files were changed/);
  box.openTask();
  for (const name of ["a.ts", "b.ts", "c.ts", "d.ts", "e.ts"]) assert.equal(edit(name, "claude-with-task"), undefined);
});

test("AC4 a compacted session gets the core locale rules and the task reminder again; a resumed one does not", () => {
  for (const [source, repeats] of [["compact", true], ["resume", false]]) {
    const box = sandbox(); box.openTask();
    const payload = { session_id: `session-${source}`, cwd: box.cwd, hook_event_name: "UserPromptSubmit" };
    const rules = () => /使用臺灣慣用繁體中文/.test(context(box.hook("locale-context", "Claude", payload)));
    // The locale policy is an installed artifact; without it the hook is silent and this case would prove nothing.
    mkdirSync(join(box.cwd, "..", "state", "runtime"), { recursive: true });
    writeFileSync(join(box.cwd, "..", "state", "runtime", "localization-tw-policy.json"), JSON.stringify({ rules: ["使用臺灣慣用繁體中文"], terms: [{ avoid: "默認", use: "預設", exceptions: [] }] }));
    assert.equal(rules(), true, "first prompt carries the core rules");
    assert.equal(rules(), false, "second prompt carries the vocabulary only");
    assert.notEqual(box.hook("task-reminder", "Claude", payload), undefined);
    box.hook("session-start", "Claude", { ...payload, hook_event_name: "SessionStart", source });
    assert.equal(rules(), repeats, `core rules after ${source}`);
    assert.equal(box.hook("task-reminder", "Claude", payload) !== undefined, repeats, `task reminder after ${source}`);
  }
});
