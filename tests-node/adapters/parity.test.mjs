import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { commandLines as commands } from "../helpers/hooks.mjs";

const read = (path) => JSON.parse(readFileSync(path, "utf8"));
const claude = read("adapters/claude/settings.hooks.json").hooks;
const codex = read("adapters/codex/hooks.json").hooks;
const antigravity = read("adapters/antigravity/hooks.json");

test("Claude and Codex register exactly the v8 hooks on SessionStart, Stop, UserPromptSubmit and PreToolUse, and Claude also PostToolUse and SubagentStop", () => {
  for (const [platform, hooks] of [["Claude", claude], ["Codex", codex]]) {
    assert.deepEqual(Object.keys(hooks).sort(), platform === "Claude" ? ["PostToolUse", "PreToolUse", "SessionStart", "Stop", "SubagentStop", "UserPromptSubmit"] : ["PreToolUse", "SessionStart", "Stop", "UserPromptSubmit"], platform);
    assert.deepEqual(commands(hooks.SessionStart).map((command) => command.match(/agent-workflow-hook\.mjs" (\S+)/)?.[1]), ["session-start"], platform);
    assert.deepEqual(commands(hooks.Stop).map((command) => command.match(/agent-workflow-hook\.mjs" (\S+)/)?.[1]), ["stop-check"], platform);
    const prompt = commands(hooks.UserPromptSubmit);
    assert.equal(prompt.length, 1, platform);
    assert.match(prompt[0], new RegExp(`agent-workflow-hook\\.mjs" prompt-context --platform ${platform} --state-root `));
  }
});

// On Claude any tool call that is not a reviewer's first settles what the last shell command changed, so the guard
// runs for every tool: past a narrower matcher, a later edit by someone else would be put down to the session that
// ran that command. Codex narrows it to the tools the guard can judge.
test("PreToolUse registers only review-guard, with the matcher each platform needs", () => {
  for (const [platform, hooks, matcher] of [["Claude", claude, "*"], ["Codex", codex, "Bash|apply_patch|mcp__.*|spawn_agent"]]) {
    assert.equal(hooks.PreToolUse.length, 1, platform);
    assert.equal(hooks.PreToolUse[0].matcher, matcher, platform);
    assert.equal(hooks.PreToolUse[0].hooks.length, 1, platform);
    assert.match(commands(hooks.PreToolUse)[0], new RegExp(`agent-workflow-hook\\.mjs" review-guard --platform ${platform} --state-root `), platform);
    assert.equal(hooks.PreToolUse[0].hooks[0].timeout, 15, platform);
  }
});

// Started without a shell: each argument reaches Node as written, and no shell has to be found first. A hook that cannot
// start leaves the tool call alone, because the guard's matcher covers the tools a repair needs.
test("Claude starts every hook directly, one argument per item, and sets no onFailure policy", () => {
  const handlers = Object.entries(claude).flatMap(([event, groups]) => groups.flatMap((group) => group.hooks.map((handler) => [event, handler])));
  assert.deepEqual(handlers.map(([event, handler]) => [event, handler.args?.[1]]), [
    ["PreToolUse", "review-guard"], ["PostToolUse", "security-boundary"], ["PostToolUse", "lookup-context"],
    ["SessionStart", "session-start"], ["Stop", "stop-check"], ["SubagentStop", "security-boundary"], ["UserPromptSubmit", "prompt-context"]
  ]);
  for (const [event, handler] of handlers) {
    assert.deepEqual(handler, {
      type: "command", command: "{{NODE_EXE}}",
      args: ["{{RUNTIME_DIR}}\\agent-workflow-hook.mjs", handler.args[1], "--platform", "Claude", "--state-root", "{{STATE_ROOT}}"],
      timeout: event === "Stop" ? 30 : 15
    }, event);
  }
});

// Only Claude's Agent tool result carries the reviewer's reply as text the hook can read, and only Claude's edit tools
// report their result to a PostToolUse hook; Codex gets its Lookup note from the PreToolUse guard instead.
test("PostToolUse registers security-boundary on Agent and Task calls and lookup-context on the edit tools, for Claude alone", () => {
  assert.equal(claude.PostToolUse.length, 2);
  assert.deepEqual(claude.PostToolUse.map((group) => group.matcher), ["Agent|Task", "Edit|Write|MultiEdit|NotebookEdit"]);
  for (const group of claude.PostToolUse) {
    assert.equal(group.hooks.length, 1);
    assert.equal(group.hooks[0].timeout, 15);
  }
  assert.match(commands(claude.PostToolUse)[0], /agent-workflow-hook\.mjs" security-boundary --platform Claude --state-root /);
  assert.match(commands(claude.PostToolUse)[1], /agent-workflow-hook\.mjs" lookup-context --platform Claude --state-root /);
  assert.equal(codex.PostToolUse, undefined);
});

// A reviewer without SubagentHandback, which Claude Code offers in auto mode only, leaves its report in its last message.
test("SubagentStop registers security-boundary for the two reviewers only, for Claude alone", () => {
  assert.equal(claude.SubagentStop.length, 1);
  assert.equal(claude.SubagentStop[0].matcher, "code-reviewer|security-reviewer");
  assert.equal(claude.SubagentStop[0].hooks.length, 1);
  assert.equal(claude.SubagentStop[0].hooks[0].timeout, 15);
  assert.match(commands(claude.SubagentStop)[0], /agent-workflow-hook\.mjs" security-boundary --platform Claude --state-root /);
  assert.equal(codex.SubagentStop, undefined);
});

// Codex gives a hook 600 seconds unless told otherwise; a slow stop check must not hold the turn
// that long. A failed or timed-out check fails open, so no onFailure policy is set.
test("Codex Stop has a short explicit timeout and fails open", () => {
  const stop = codex.Stop[0].hooks[0];
  assert.equal(stop.timeout, 15);
  assert.equal(stop.onFailure, undefined);
  assert.equal(JSON.stringify(codex).includes("onFailure"), false);
});

test("Antigravity starts sessions with consolidated session-start and checks on Stop", () => {
  assert.deepEqual(Object.keys(antigravity).sort(), ["agent-workflow-session-start", "agent-workflow-stop-check"]);
  const allowed = new Set(["SessionStart", "PreToolUse", "PostToolUse", "PreInvocation", "PostInvocation", "Stop"]);
  for (const [name, definition] of Object.entries(antigravity)) {
    for (const event of Object.keys(definition)) assert.ok(allowed.has(event), `${name} declares '${event}', which Antigravity does not support`);
    for (const handlers of Object.values(definition)) for (const handler of handlers) assert.equal(handler.type, "command", "handlers are declared directly, not wrapped in matcher/hooks");
  }
  assert.match(commands(antigravity["agent-workflow-session-start"].SessionStart)[0], /agent-workflow-hook\.mjs" session-start --platform Antigravity /);
  assert.match(commands(antigravity["agent-workflow-stop-check"].Stop)[0], /agent-workflow-hook\.mjs" stop-check --platform Antigravity /);
});

test("no adapter carries a retired hook or a Git guard, and only Claude registers PostToolUse", () => {
  for (const path of ["adapters/claude/settings.hooks.json", "adapters/codex/hooks.json", "adapters/antigravity/hooks.json"]) {
    const body = readFileSync(path, "utf8");
    assert.doesNotMatch(body, /session-cleanup|session-baseline|task-reminder|edit-reminder|locale-lint|git-guard|skill-guard|clean-comments|SessionEnd|PreInvocation|--auto|review-capture/, path);
    if (path !== "adapters/claude/settings.hooks.json") assert.doesNotMatch(body, /PostToolUse/, path);
  }
  assert.doesNotMatch(readFileSync("adapters/antigravity/hooks.json", "utf8"), /PreToolUse|review-guard/, "a hook cannot tell Antigravity subagents apart");
  assert.equal(read("adapters/managed-manifest.json").skills["localization-tw"].required, true);
});
