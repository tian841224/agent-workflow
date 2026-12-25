import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { readdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { blocked, finalCheckTask, hookBundle, sandbox } from "./helpers/worktree.mjs";

// Which editing sessions and which linked worktrees a Stop holds.

// A session that never edited code is let through while another session's unfinished changes stay in the worktree.
const edit = (box, sessionId, file = "src/app.js") => box.hook("lookup-context", { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(box.repo, file) }, session_id: sessionId });
const editors = (box) => JSON.parse(readFileSync(box.stateFile(), "utf8")).editor_sessions;

test("only a session that edited code is blocked; another session is let through with a one-line note", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  edit(box, "editor");
  edit(box, "editor", "src/other.js");
  assert.deepEqual(editors(box), ["editor"], "a session is listed once");
  const other = box.stop({ session_id: "reader" });
  assert.equal(blocked(other), false);
  assert.match(other.systemMessage, /這個 session 未修改/);
  assert.equal(blocked(box.stop({ session_id: "editor" })), true);
  assert.equal(blocked(box.stop({ session_id: "reader" })), false, "the reader is let through again, not counted as a block");
});

test("a second editing session is listed and blocked too, and a pause is not consumed by a session that did not edit", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  edit(box, "first");
  edit(box, "second");
  assert.deepEqual(editors(box), ["first", "second"]);
  assert.equal(blocked(box.stop({ session_id: "second" })), true);
  assert.equal(box.cli(["pause", "--reason", "等使用者決定"]).status, 0);
  assert.equal(blocked(box.stop({ session_id: "third" })), false);
  const paused = box.stop({ session_id: "first" });
  assert.equal(blocked(paused), false);
  assert.match(paused.systemMessage, /等使用者決定/);
});

test("without a usable editor list every session is blocked as before", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(blocked(box.stop({ session_id: "anyone" })), true, "no editor recorded");
  edit(box, "editor");
  assert.equal(blocked(box.stop({ session_id: "" })), true, "no session id in the payload");
  assert.equal(box.stop({ conversationId: "reader", terminationReason: "NO_TOOL_CALL", session_id: undefined }, "Antigravity").decision, "continue", "Antigravity keeps the current behaviour");
  for (const broken of ["not a list", [1, null]]) {
    const state = JSON.parse(readFileSync(box.stateFile(), "utf8"));
    writeFileSync(box.stateFile(), JSON.stringify({ ...state, editor_sessions: broken }));
    assert.equal(blocked(box.stop({ session_id: "reader" })), true, JSON.stringify(broken));
  }
});

test("a Codex apply_patch records its session as an editor, and a reviewer subagent does not", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const patch = { hook_event_name: "PreToolUse", tool_name: "apply_patch", tool_input: { input: "*** Begin Patch\n*** Update File: src/app.js\n@@\n-x\n+y\n*** End Patch" } };
  box.hook("review-guard", { ...patch, session_id: "reviewer", agent_type: "code-reviewer" }, "Codex");
  assert.equal(editors(box), undefined);
  box.hook("review-guard", { ...patch, session_id: "codex-editor" }, "Codex");
  assert.deepEqual(editors(box), ["codex-editor"]);
  assert.equal(blocked(box.stop({ session_id: "other" }, "Codex")), false);
  assert.equal(blocked(box.stop({ session_id: "codex-editor" }, "Codex")), true);
});

// A shell command has no edit tool to record; a session whose shell command changed code is listed when the next hook runs.
const shell = (box, sessionId, tool = "Bash", command = "node format.js") => box.hook("review-guard", { hook_event_name: "PreToolUse", tool_name: tool, tool_input: { command }, session_id: sessionId });

test("a session whose shell command changed code is blocked at Stop; one whose shell command changed nothing is not", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  edit(box, "editor");
  shell(box, "scripted", "PowerShell");
  box.write("src/generated.js", "export const generated = true;\n");
  shell(box, "inspector");
  assert.equal(blocked(box.stop({ session_id: "scripted" })), true, "its command changed code after the probe");
  assert.deepEqual(editors(box).sort(), ["editor", "scripted"]);
  assert.equal(blocked(box.stop({ session_id: "inspector" })), false, "the inspector's command ran after the change and changed nothing");
  assert.equal(blocked(box.stop({ session_id: "reader" })), false);
});

test("a shell change is attributed when another session's shell command starts, before any Stop", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  edit(box, "editor");
  shell(box, "first");
  box.write("src/app.js", "export const value = 3;\n");
  shell(box, "second");
  assert.deepEqual(editors(box).sort(), ["editor", "first"]);
});

function singleScanHook(box, command, payload) {
  const trace = join(box.base, "git-events.json");
  writeFileSync(trace, "");
  const result = spawnSync(process.execPath, [hookBundle, command, "--platform", "Codex", "--state-root", box.state], {
    cwd: box.repo, encoding: "utf8", env: { ...box.env, GIT_TRACE2_EVENT: trace },
    input: JSON.stringify({ cwd: box.repo, ...payload })
  });
  assert.equal(result.status, 0, result.stderr);
  const starts = readFileSync(trace, "utf8").trim().split("\n").map(line => JSON.parse(line)).filter(e => e.event === "start");
  assert.equal(starts.filter(e => e.argv.includes("status")).length, 1);
  assert.equal(starts.filter(e => e.argv.includes("--show-toplevel")).length, 1);
  return result.stdout.trim() ? JSON.parse(result.stdout) : {};
}

test("consecutive shell probes and a following Codex edit each need only one working tree scan", (t) => {
  const box = sandbox(t);
  box.start();
  shell(box, "first");
  singleScanHook(box, "review-guard", { tool_name: "Bash", tool_input: { command: "ls" }, session_id: "second" });
  box.write("src/app.js", "export const value = 2;\n");
  singleScanHook(box, "review-guard", { tool_name: "apply_patch", tool_input: { path: "src/app.js" }, session_id: "third" });
  assert.deepEqual(editors(box).sort(), ["second", "third"]);
});

test("Stop attributes the last shell edit in a single scan before deciding which sessions to block", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  edit(box, "first");
  shell(box, "last");
  box.write("src/generated.js", "export const generated = 1;\n");
  assert.equal(blocked(singleScanHook(box, "stop-check", { hook_event_name: "Stop", session_id: "last" })), true);
  assert.deepEqual(editors(box).sort(), ["first", "last"]);
  shell(box, "reader", "Bash", "ls");
  assert.equal(blocked(singleScanHook(box, "stop-check", { hook_event_name: "Stop", session_id: "reader" })), false);
  assert.equal(blocked(box.stop({ session_id: "first" })), true);
});

test("a shell command that only changes documents does not make its session an editor", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  edit(box, "editor");
  shell(box, "docs-only");
  box.write("notes.md", "docs\n");
  assert.equal(blocked(box.stop({ session_id: "docs-only" })), false);
  assert.deepEqual(editors(box), ["editor"]);
});

test("shell_probe is skipped for a session already recorded as an editor and for reviewer read-only calls", (t) => {
  const box = sandbox(t);
  box.start();
  edit(box, "editor");
  shell(box, "editor", "Bash", "npm test");
  assert.equal(JSON.parse(readFileSync(box.stateFile(), "utf8")).shell_probe, undefined, "known editor needs no shell_probe");
  box.hook("review-guard", { hook_event_name: "PreToolUse", agent_type: "code-reviewer", tool_name: "Read", tool_input: { file_path: join(box.repo, "src/app.js") }, session_id: "rev" });
  assert.equal(JSON.parse(readFileSync(box.stateFile(), "utf8")).shell_probe, undefined);
});

test("an edit by a subagent keeps every session blocked, since its parent cannot be told from its session id", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.hook("lookup-context", { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(box.repo, "src/app.js") }, session_id: "child-session", agent_id: "worker-1", agent_type: "general-purpose" });
  assert.equal(blocked(box.stop({ session_id: "parent-session" })), true, "the parent delegated the edit");
  assert.equal(blocked(box.stop({ session_id: "child-session" })), true);
});

test("the editor list starts over with a new baseline", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  edit(box, "editor");
  assert.equal(box.review().status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop({ session_id: "editor" })), false);
  assert.deepEqual(editors(box) ?? [], []);
});

function addLinkedTree(box, initial, name = "feature branch", branch = "feature") {
  const cwd = join(box.repo, ".worktrees", name);
  box.write(".gitignore", "ignored/\n/.worktrees/\n");
  box.git("worktree", "add", "-q", "-b", branch, cwd);
  if (initial) writeFileSync(join(cwd, "src/app.js"), initial);
  box.start();
  box.start({ cwd });
  return cwd;
}

test("a clean main Stop reports the same session's unfinished linked branch without consuming its pause", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  box.hook("review-guard", { cwd, tool_name: "apply_patch", tool_input: { path: "src/app.js" } }, "Codex");
  writeFileSync(join(cwd, "src/app.js"), "export const value = 7;\n");
  assert.equal(blocked(box.stop({ session_id: "unrelated" }, "Codex")), false);
  const wrong = box.stop({}, "Codex");
  assert.equal(wrong.decision, "block");
  assert.match(wrong.reason, /main/);
  assert.match(wrong.reason, /分支 feature\b/);
  assert.match(wrong.reason, /feature branch/);
  assert.equal(box.cli(["pause", "--reason", "feature-only"], { cwd }).status, 0);
  assert.match(box.stop({}, "Codex").systemMessage, /feature-only/, "the pause of that worktree is honoured from here");
  assert.deepEqual(box.stop({}, "Codex"), {}, "its reason is told once");
  assert.match(box.stop({ cwd }, "Codex").systemMessage, /feature-only/);
  assert.equal(box.cli(["review-mark", "--prepare", "--spec", box.specFile], { cwd }).status, 0);
  assert.equal(box.cli(["review-mark", "--result", "pass", "--security-boundary", "no", "--summary", "ok"], { cwd }).status, 0);
  assert.equal(box.cli(["final-check", "--command", "node check.js"], { cwd }).status, 0);
  assert.equal(blocked(box.stop({}, "Codex")), false);
});

// The session changes code in the linked worktree through the shell, while its hooks report the launch directory at the stop.
function changeLinked(box, cwd, content) {
  box.hook("review-guard", { cwd, hook_event_name: "PreToolUse", tool_name: "Bash", tool_input: { command: "node build.js" } });
  writeFileSync(join(cwd, "src/app.js"), content);
}

test("a pause in a linked worktree holds for the stop of the launch directory until the code there changes", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  changeLinked(box, cwd, "export const value = 7;\n");
  assert.match(box.stop().reason, /feature branch.*\n.*agent-workflow pause --cwd <該工作樹路徑> --reason/, "says where to record a pause");
  assert.equal(box.cli(["pause", "--reason", "launch directory only"]).status, 0);
  assert.match(box.stop().reason ?? "", /feature branch/, "a pause here does not cover the work there");
  assert.equal(box.cli(["pause", "--reason", "等使用者決定"], { cwd }).status, 0);
  assert.match(box.stop().systemMessage, /feature branch.*等使用者決定/);
  assert.equal(blocked(box.stop()), false);
  changeLinked(box, cwd, "export const value = 8;\n");
  assert.match(box.stop().reason ?? "", /feature branch/);
});

test("every unfinished linked worktree is listed beside the launch directory's own work, and a pause here covers only the latter", (t) => {
  const box = sandbox(t);
  const trees = [addLinkedTree(box), addLinkedTree(box, undefined, "second tree", "second")];
  box.hook("lookup-context", { tool_name: "Edit", tool_input: { file_path: join(box.repo, "src/app.js") } });
  box.write("src/app.js", "export const value = 2;\n");
  for (const cwd of trees) changeLinked(box, cwd, "export const value = 7;\n");
  const both = [/分支 feature（.*feature branch）/, /分支 second（.*second tree）/];
  const { reason } = box.stop();
  for (const place of [...both, /src\/app\.js/, /先執行 agent-workflow pause --reason/]) assert.match(reason, place);
  assert.equal(box.cli(["pause", "--reason", "啟動目錄先停"]).status, 0);
  const rest = box.stop().reason ?? "";
  for (const place of both) assert.match(rest, place);
  assert.doesNotMatch(rest, /src\/app\.js|先執行 agent-workflow pause --reason/, "its own part is paused");
});

test("the pause named for a linked worktree reaches the state a hook with its own state root reads", (t) => {
  const box = sandbox(t);
  changeLinked(box, addLinkedTree(box), "export const value = 7;\n");
  box.env.AGENT_WORKFLOW_STATE_ROOT = join(box.base, "default state");
  assert.match(box.stop().reason, /agent-workflow pause --state-root \S+ --cwd <該工作樹路徑> --reason/);
});

test("once the HEAD of a linked worktree moved, a review prepared there before no longer lets a stop through, while a pause still does", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  changeLinked(box, cwd, "export const value = 7;\n");
  assert.equal(box.cli(["review-mark", "--prepare", "--spec", box.specFile], { cwd }).status, 0);
  box.git("-C", cwd, "commit", "-q", "--allow-empty", "-m", "unrelated");
  assert.match(box.stop().reason ?? "", /feature branch/);
  assert.match(box.stop({ cwd }).reason ?? "", /src\/app\.js/, "as it does there");
  assert.equal(box.cli(["pause", "--reason", "等使用者決定"], { cwd }).status, 0);
  box.git("-C", cwd, "commit", "-q", "--allow-empty", "-m", "unrelated again");
  assert.match(box.stop().systemMessage ?? "", /等使用者決定/);
  assert.match(box.stop({ cwd }).systemMessage ?? "", /等使用者決定/);
});

test("the reason of a pause in a linked worktree is told at the stop that is let through, not used up by one that is held", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  changeLinked(box, cwd, "export const value = 7;\n");
  assert.equal(box.cli(["pause", "--reason", "等使用者決定"], { cwd }).status, 0);
  box.hook("lookup-context", { tool_name: "Edit", tool_input: { file_path: join(box.repo, "src/app.js") } });
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(blocked(box.stop()), true, "the launch directory is unfinished");
  assert.equal(box.review().status, 0);
  assert.equal(box.pass().status, 0);
  assert.match(box.stop().systemMessage, /feature branch.*等使用者決定/);
  assert.deepEqual(box.stop(), {});
});

test("a self review that finished a linked worktree is told once, and only to the session that worked there", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  changeLinked(box, cwd, "export const value = 1; // 初始值\n");
  assert.equal(box.cli(["review-mark", "--skip-reason", "只補註解"], { cwd }).status, 0);
  assert.equal(box.cli(["final-check", "--command", "node check.js"], { cwd }).status, 0);
  assert.deepEqual(box.stop({ session_id: "unrelated" }), {});
  assert.match(box.stop().systemMessage, /feature branch.*自審，未經獨立 reviewer：只補註解/);
  assert.deepEqual(box.stop(), {});
});

test("a review under way in a linked worktree lets the stop of the launch directory through as unfinished", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  changeLinked(box, cwd, "export const value = 7;\n");
  assert.equal(box.cli(["review-mark", "--prepare", "--spec", box.specFile], { cwd }).status, 0);
  const waiting = box.stop();
  assert.equal(blocked(waiting), false);
  assert.match(waiting.systemMessage, /feature branch.*code review 進行中.*不要宣告完成/);
  assert.equal(box.cli(["review-mark", "--result", "fail", "--security-boundary", "no", "--summary", "[High] F1"], { cwd }).status, 0);
  assert.match(box.stop().reason ?? "", /feature branch/);
});

test("shell probes on another worktree require a change by this session, never a wildcard editor alone", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  box.hook("review-guard", { cwd, tool_name: "apply_patch", agent_id: "worker", tool_input: { path: "src/app.js" } }, "Codex");
  writeFileSync(join(cwd, "src/app.js"), "other edit\n");
  assert.equal(blocked(box.stop()), false);
  const second = sandbox(t);
  const workdir = addLinkedTree(second);
  second.hook("review-guard", { cwd: workdir, tool_name: "Bash", tool_input: { command: "node build.js" } });
  assert.equal(blocked(second.stop()), false);
  writeFileSync(join(workdir, "src/app.js"), "changed\n");
  assert.match(second.stop().reason, /分支 feature\b/);
});

test("a wildcard editor does not hide a later explicit shell edit by the main session", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  box.hook("review-guard", { cwd, agent_id: "worker", tool_name: "apply_patch", tool_input: { path: "src/app.js" } }, "Codex");
  writeFileSync(join(cwd, "src/app.js"), "worker\n");
  box.hook("review-guard", { tool_name: "Bash", tool_input: { workdir: cwd, command: "node build.js" } }, "Codex");
  assert.equal(blocked(box.stop()), false);
  writeFileSync(join(cwd, "src/app.js"), "worker and parent\n");
  assert.match(box.stop().reason, /分支 feature\b/);
});

test("linked branch commits drop clean edits and preserve pending edits without mutating sibling state", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box, "local baseline\n");
  box.hook("review-guard", { cwd, tool_name: "apply_patch", tool_input: { path: "src/app.js" } }, "Codex");
  writeFileSync(join(cwd, "src/app.js"), "feature\n");
  assert.match(box.stop().reason, /分支 feature\b/);
  box.git("-C", cwd, "commit", "-qam", "feature change");
  const directory = join(box.state, "worktrees");
  const worktree = fs.realpathSync.native(cwd);
  const file = readdirSync(directory).map(name => join(directory, name)).find(path =>
    path.endsWith(".json") && JSON.parse(readFileSync(path, "utf8")).worktree === worktree);
  const before = readFileSync(file, "utf8");
  assert.equal(blocked(box.stop()), false);
  writeFileSync(join(cwd, "src/new.js"), "pending\n");
  assert.match(box.stop().reason, /分支 feature\b/);
  assert.equal(readFileSync(file, "utf8"), before);
});

test("a partial commit cannot revive a previous pass in a linked worktree", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  box.hook("review-guard", { cwd, tool_name: "apply_patch", tool_input: { path: "src/app.js" } }, "Codex");
  writeFileSync(join(cwd, "src/app.js"), "feature\n");
  const review = result => {
    assert.equal(box.cli(["review-mark", "--prepare", "--spec", box.specFile], { cwd }).status, 0);
    assert.equal(box.cli(["review-mark", "--result", result, "--security-boundary", "no", "--summary", "[High] reviewed"], { cwd }).status, 0);
  };
  review("pass");
  assert.equal(box.cli(["final-check", "--command", "node check.js"], { cwd }).status, 0);
  writeFileSync(join(cwd, "src/second.js"), "extra\n");
  review("fail");
  box.git("-C", cwd, "add", "src/second.js");
  box.git("-C", cwd, "commit", "-qm", "second only");
  assert.match(box.stop().reason, /分支 feature\b/);
  assert.equal(blocked(box.stop({ cwd })), true);
});

test("a partial commit alone cannot turn a read-only shell probe into a linked edit", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  box.hook("review-guard", { cwd, agent_id: "worker", tool_name: "apply_patch", tool_input: { path: "src/app.js" } }, "Codex");
  writeFileSync(join(cwd, "src/app.js"), "first\n");
  writeFileSync(join(cwd, "src/second.js"), "second\n");
  box.hook("review-guard", { cwd, tool_name: "Bash", tool_input: { command: "ls" } });
  box.git("-C", cwd, "commit", "-qam", "first only");
  assert.equal(blocked(box.stop()), false);
  writeFileSync(join(cwd, "src/second.js"), "changed\n");
  assert.match(box.stop().reason, /分支 feature\b/);
});

test("a linked editor survives rebuilding the baseline before the next shell call", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  const probe = command => box.hook("review-guard", { cwd, tool_name: "Bash", tool_input: { command } });
  probe("node build.js");
  writeFileSync(join(cwd, "src/app.js"), "first\n");
  writeFileSync(join(cwd, "src/second.js"), "pending\n");
  box.git("-C", cwd, "commit", "-qam", "first only");
  probe("ls");
  assert.match(box.stop().reason, /分支 feature\b/);
  box.git("-C", cwd, "add", "src/second.js");
  box.git("-C", cwd, "commit", "-qm", "remaining");
  probe("ls");
  assert.equal(blocked(box.stop()), false);
});

test("a linked editor with unconfirmed paths is still reported after a document commit", (t) => {
  const box = sandbox(t);
  const cwd = join(box.base, "linked");
  box.git("worktree", "add", "-q", "-b", "feature", cwd);
  box.start();
  const path = join(cwd, "src/app.js");
  writeFileSync(path, "pending\n");
  box.hook("lookup-context", { cwd, tool_name: "Edit", tool_input: { file_path: path } });
  writeFileSync(join(cwd, "README.md"), "# Updated\n");
  box.git("-C", cwd, "commit", "-qm", "docs", "--", "README.md");
  assert.match(box.stop().reason, /分支 feature\b/);
  assert.match(box.stop({ cwd }).reason, /基準遺失/);
  assert.match(box.stop().reason, /分支 feature\b/);
});

test("an explicit shell workdir is checked against the actual linked branch and permits read-only probes", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  const probe = (workdir) => box.hook("review-guard", { tool_name: "Bash", tool_input: { workdir, command: "node check.js" } }, "Codex");
  probe(cwd);
  assert.equal(blocked(box.stop()), false);
  probe(join(cwd, "src"));
  writeFileSync(join(cwd, "src/app.js"), "changed\n");
  assert.match(box.stop().reason, /分支 feature\b/);
});

test("a linked mismatch cannot consume the launch worktree editor's pause or reveal its contents", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  const apply = (cwd, session_id, path) => box.hook("review-guard", { cwd, session_id, tool_name: "apply_patch", tool_input: { path } }, "Codex");
  // The marker must not be a word that a temporary path can hold: on macOS the real one starts with /private.
  apply(box.repo, "A", "confidential.js");
  box.write("confidential.js", "main\n");
  assert.equal(box.cli(["pause", "--reason", "confidential-owner-note"]).status, 0);
  apply(cwd, "B", "src/app.js");
  writeFileSync(join(cwd, "src/app.js"), "feature\n");
  const wrong = box.stop({ session_id: "B" }, "Codex");
  assert.equal(wrong.decision, "block");
  assert.match(wrong.reason, /分支 feature\b/);
  assert.doesNotMatch(wrong.reason, /confidential/);
  assert.doesNotMatch(wrong.reason, /pause --reason/);
  assert.match(box.stop({ session_id: "A" }, "Codex").systemMessage, /confidential-owner-note/);
});

test("a wildcard alongside a different editor does not authorize a linked pause", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  const edit = target => box.hook("review-guard", { tool_name: "apply_patch", tool_input: { path: "src/app.js" }, ...target }, "Codex");
  edit({ session_id: "A" });
  edit({ session_id: "child", agent_id: "worker" });
  box.write("src/app.js", "main\n");
  assert.equal(box.cli(["pause", "--reason", "confidential"]).status, 0);
  edit({ cwd, session_id: "B" });
  writeFileSync(join(cwd, "src/app.js"), "feature\n");
  const blockedStop = box.stop({ session_id: "B" }, "Codex");
  assert.equal(blockedStop.decision, "block");
  assert.match(blockedStop.reason, /分支 feature\b/);
  assert.doesNotMatch(blockedStop.reason, /confidential|pause --reason/);
  assert.match(box.stop({ session_id: "A" }, "Codex").systemMessage, /confidential/);
});

test("a dangling symlink to another worktree cannot be written through but may be deleted locally", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  symlinkSync(join(box.repo, "new-file"), join(cwd, "dangling"), process.platform === "win32" ? "junction" : "file");
  const decision = action => box.hook("review-guard", { cwd, tool_name: "apply_patch", tool_input: { patch: "*** " + action + " File: dangling" } }, "Codex").hookSpecificOutput?.permissionDecision;
  assert.equal(decision("Add"), "deny");
  assert.notEqual(decision("Delete"), "deny");
});

test("a POSIX link resolves a directory alias before .. and cyclic links terminate", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  const check = path => box.hook("review-guard", { cwd, tool_name: "apply_patch", tool_input: { path } }, "Codex").hookSpecificOutput?.permissionDecision;
  if (process.platform !== "win32") {
    symlinkSync(join(box.repo, "src"), join(cwd, "alias"), "dir");
    symlinkSync("alias/../new.js", join(cwd, "indirect"));
    assert.equal(check("indirect"), "deny");
    assert.equal(check("alias/../new.js"), "deny");
  }
  const kind = process.platform === "win32" ? "junction" : "file";
  symlinkSync(join(cwd, "cycle-b"), join(cwd, "cycle-a"), kind);
  symlinkSync(join(cwd, "cycle-a"), join(cwd, "cycle-b"), kind);
  assert.notEqual(check("cycle-a"), "deny");
});

test("a symlink entry belongs to its parent on deletion or move and its target matters on write", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  const link = join(cwd, "local-link");
  const windows = process.platform === "win32";
  symlinkSync(join(box.repo, windows ? "src" : "src/app.js"), link, windows ? "junction" : "file");
  const check = (cwd, patch) => box.hook("review-guard", { cwd, tool_name: "apply_patch", tool_input: { patch } }, "Codex").hookSpecificOutput?.permissionDecision;
  assert.equal(check(box.repo, "*** Delete File: " + link), "deny");
  assert.equal(check(box.repo, "*** Update File: " + link + "\n*** Move to: moved.js"), "deny");
  assert.notEqual(check(cwd, "*** Delete File: local-link"), "deny");
  for (const patch of ["*** Delete File: local-link", "*** Update File: local-link\n*** Move to: moved.js"]) {
    const response = box.hook("review-guard", { cwd, tool_name: "apply_patch", tool_input: { file_path: link, patch } }, "Codex");
    assert.notEqual(response.hookSpecificOutput?.permissionDecision, "deny");
  }
  assert.equal(check(cwd, "*** Update File: local-link"), "deny");
});

test("explicit edits cannot target a different linked worktree from the hook directory", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  const move = "*** Begin Patch\n*** Update File: src/app.js\n*** Move to: .worktrees/feature branch/new/file.js\n@@\n-x\n+y\n*** End Patch";
  for (const [platform, fields] of [
    ["Codex", { tool_name: "apply_patch", tool_input: { input: move } }],
    ["Codex", { tool_name: "apply_patch", tool_input: { file_path: "src/app.js", patch: move } }],
    ["Claude", { tool_name: "Write", agent_id: "worker", tool_input: { file_path: join(cwd, "new", "file.js") } }],
    ["Codex", { cwd, tool_name: "apply_patch", tool_input: { path: join(box.repo, "src", "app.js") } }]
  ]) {
    const decision = box.hook("review-guard", { hook_event_name: "PreToolUse", ...fields }, platform).hookSpecificOutput;
    assert.equal(decision?.permissionDecision, "deny");
    assert.match(decision.permissionDecisionReason, /main/);
    assert.match(decision.permissionDecisionReason, /feature/);
  }
  const local = box.hook("review-guard", { cwd: join(cwd, "src"), tool_name: "apply_patch", tool_input: { path: "app.js" } }, "Codex");
  assert.notEqual(local.hookSpecificOutput?.permissionDecision, "deny");
});

test("a final check running for a linked worktree lets the stop of the launch directory through as unfinished", (t) => {
  const box = sandbox(t);
  const cwd = addLinkedTree(box);
  changeLinked(box, cwd, "export const value = 7;\n");
  assert.equal(blocked(box.stop({ background_tasks: [finalCheckTask()] })), true, "not reviewed yet");
  assert.equal(box.cli(["review-mark", "--skip-reason", "調整常數"], { cwd }).status, 0);
  const waiting = box.stop({ background_tasks: [finalCheckTask()] });
  assert.equal(blocked(waiting), false);
  assert.match(waiting.systemMessage, /feature branch.*final-check 執行中.*不要宣告完成/);
  assert.match(box.stop().reason ?? "", /feature branch/);
});
