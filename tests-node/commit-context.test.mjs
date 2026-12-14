import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";

const cli = join(process.cwd(), "dist", "agent-workflow.mjs");
const hookBundle = join(process.cwd(), "dist", "agent-workflow-hook.mjs");
const isolatedHome = (root) => ({ ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home") });
// The skill text the hook must inject, read from the repository rather than from the hook's own output.
const source = (file) => readFileSync(join(".agents", "skills", "git-commit", file), "utf8").trim();

let installedRoot;
test.before(() => {
  installedRoot = fixtureTemp("agent-workflow-commit-context-");
  const install = spawnSync(process.execPath, [cli, "install", "--non-interactive", "--state-root", join(installedRoot, "state"), "--claude-target", join(installedRoot, "claude"), "--codex-target", join(installedRoot, "codex"), "--antigravity-target", join(installedRoot, "gemini")], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(installedRoot) });
  assert.equal(install.status, 0, install.stderr);
  assert.ok(JSON.parse(install.stdout).selected_skills.includes("git-commit"), "a default install includes git-commit");
});

function commitContext(prompt, { platform = "Claude", root = installedRoot, session, env = {} } = {}) {
  const result = spawnSync(process.execPath, [hookBundle, "commit-context", "--platform", platform, "--state-root", join(root, "state")], { cwd: process.cwd(), encoding: "utf8", env: { ...isolatedHome(root), ...env }, input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt, ...(session ? { session_id: session } : {}) }) });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : undefined;
}

const uniqueSession = (label) => `commit-${label}-${process.pid}-${Date.now()}`;

const has = (context, file) => context.includes(source(file));

test("a prompt that asks for a commit or push gets the git-commit skill only, without PR rules", () => {
  for (const prompt of ["幫我 commit", "Commit this", "提交這次修改", "幫我提交", "提交變更", "提交這個修改", "幫我提交。", "提交變更。再同步到遠端", "commit push", "push 到遠端", "推到遠端", "幫我推送", "推上去", "推送變更", "提交到 GitHub", "推送分支", "推上 GitHub", "推送修改", "推送這個 commit", "推送分支到 GitHub", "提交變更到遠端。", "推變更到遠端", "推上去了", "推 v1.2 到遠端", "提交並推到 origin"]) {
    const output = commitContext(prompt);
    assert.equal(output?.hookEventName, "UserPromptSubmit", prompt);
    assert.ok(has(output.additionalContext, "SKILL.md"), prompt);
    assert.ok(!has(output.additionalContext, "pull-request.md"), prompt);
    assert.ok(!has(output.additionalContext, "rewrite-history.md"), prompt);
  }
});

test("a prompt that asks for a PR or MR gets the skill and the PR rules", () => {
  for (const prompt of ["開 PR", "open a pull request", "建立 MR", "撰寫 merge request 的內文", "push 並開 PR", "更新 PR #42 內文", "draft a PR description"]) {
    const output = commitContext(prompt);
    assert.ok(output && has(output.additionalContext, "SKILL.md") && has(output.additionalContext, "pull-request.md"), prompt);
  }
});

test("a prompt that asks to reorganize commits gets the skill and the history rewrite steps", () => {
  for (const prompt of ["rebase 整理 commit", "squash 這幾個", "reword 舊的訊息", "改寫歷史"]) {
    const output = commitContext(prompt);
    assert.ok(output && has(output.additionalContext, "SKILL.md") && has(output.additionalContext, "rewrite-history.md"), prompt);
  }
});

test("a prompt about anything else, or a word that only contains a keyword, gets nothing", () => {
  for (const prompt of ["修正這個 bug", "the committee meeting", "print the report", "pushover", "expression", "請 Mr. Wang 看一下這段", "the pr value", "mr smith"]) assert.equal(commitContext(prompt), undefined, prompt);
});

test("an operation only receives the rules it needs, even when another clause mentions a PR", () => {
  for (const prompt of ["幫我提交並推送", "推送變更吧", "查 PR 狀態，然後幫我 commit", "撰寫 commit 訊息", "push，不要開 PR"]) {
    const context = commitContext(prompt)?.additionalContext ?? "";
    assert.ok(has(context, "SKILL.md"), prompt);
    assert.ok(!has(context, "pull-request.md"), prompt);
  }
});

for (const [prompt, needsPr] of [
  ["幫我提交並推送但不要開 PR", false],
  ["開 PR 並說明如何測試", true],
  ["不要提交並推送但開 PR", true],
  ["commit and push but do not open a PR", false]
]) test(`a later restriction or question keeps explicit requests: ${prompt}`, () => {
  const context = commitContext(prompt)?.additionalContext ?? "";
  assert.ok(has(context, "SKILL.md"));
  assert.equal(has(context, "pull-request.md"), needsPr);
});

test("questions about actions and application features are not direct Git operations", () => {
  for (const prompt of ["如何開 PR", "commit 是什麼？", "push notifications", "提交這份表單", "compare draft PR versions"]) {
    const context = commitContext(prompt)?.additionalContext ?? "";
    assert.match(context, /git-commit/, prompt);
    assert.ok(context.length < 150, prompt);
  }
});

for (const [prompt, action, file] of [
  ["不要提交並推送", "提交並推送", "SKILL.md"],
  ["提交並推送會發生什麼事？", "提交並推送", "SKILL.md"],
  ["開 PR 並更新 PR 需要哪些步驟", "開 PR", "pull-request.md"],
  ["commit and push?", "commit", "SKILL.md"],
  ["do not commit and push", "commit", "SKILL.md"],
  ["rebase 是什麼？", "rebase", "rewrite-history.md"],
  ["開 PR 需要哪些步驟？", "開 PR", "pull-request.md"],
  ["開 PR 需要哪些步驟", "開 PR", "pull-request.md"]
]) test(`a non-request leaves all files available for the next instruction: ${prompt}`, () => {
  const session = uniqueSession("non-request");
  const hint = commitContext(prompt, { session })?.additionalContext ?? "";
  assert.match(hint, /git-commit/);
  assert.ok(hint.length < 150);
  const later = commitContext(action, { session })?.additionalContext ?? "";
  assert.ok(has(later, "SKILL.md") && has(later, file));
});

test("mentions, read-only queries and negations get a short pointer without consuming the session's rules", () => {
  const session = uniqueSession("mentions");
  for (const prompt of ["修正表單提交", "實作通知推送", "只分析 PR 42，不要改", "比較兩個 commit", "不要 commit，先看 PR", "不要開 PR", "explain git rebase", "review this pull request", "merge request 的內文"]) {
    const context = commitContext(prompt, { session })?.additionalContext ?? "";
    assert.match(context, /git-commit/, prompt);
    assert.ok(context.length < 150, prompt);
    assert.ok(!has(context, "SKILL.md") && !has(context, "pull-request.md") && !has(context, "rewrite-history.md"), prompt);
  }
  const write = commitContext("開 PR", { session })?.additionalContext ?? "";
  assert.ok(has(write, "SKILL.md") && has(write, "pull-request.md"));
  assert.equal(commitContext("再開 PR", { session }), undefined);
  assert.ok(has(commitContext("rebase", { session }).additionalContext, "rewrite-history.md"));
});

test("within a session each file is injected once: a later prompt gets only the files not injected yet", () => {
  const session = uniqueSession("once");
  const first = commitContext("幫我 commit", { session });
  assert.ok(first && has(first.additionalContext, "SKILL.md"));
  assert.equal(commitContext("再 commit 一次", { session }), undefined);
  const pullRequest = commitContext("開 PR", { session });
  assert.ok(pullRequest && has(pullRequest.additionalContext, "pull-request.md"));
  assert.ok(!has(pullRequest.additionalContext, "SKILL.md"), "SKILL.md is already in this session's context");
  const other = commitContext("幫我 commit", { session: uniqueSession("other") });
  assert.ok(other && has(other.additionalContext, "SKILL.md"), "another session gets it again");
});

test("when the session record cannot be written, every prompt gets the files again", () => {
  const missing = join(fixtureTemp("agent-workflow-commit-notmp-"), "missing");
  const env = { TEMP: missing, TMP: missing, TMPDIR: missing };
  const session = uniqueSession("nomarker");
  for (let i = 0; i < 2; i += 1) {
    const output = commitContext("commit", { session, env });
    assert.ok(output && has(output.additionalContext, "SKILL.md"), `call ${i + 1}`);
  }
});

test("a compaction session-start makes the next prompt inject the files again", () => {
  const session = uniqueSession("compact");
  assert.ok(commitContext("commit", { session }));
  assert.equal(commitContext("commit", { session }), undefined);
  const start = spawnSync(process.execPath, [hookBundle, "session-start", "--platform", "Claude", "--state-root", join(installedRoot, "state")], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(installedRoot), input: JSON.stringify({ hook_event_name: "SessionStart", source: "compact", session_id: session, cwd: fixtureTemp("agent-workflow-commit-compact-cwd-") }) });
  assert.equal(start.status, 0, start.stderr);
  const again = commitContext("commit", { session });
  assert.ok(again && has(again.additionalContext, "SKILL.md"));
});

test("Codex gets the same context on its UserPromptSubmit event", () => {
  const output = commitContext("commit", { platform: "Codex" });
  assert.equal(output.hookEventName, "UserPromptSubmit");
  assert.ok(has(output.additionalContext, "SKILL.md"));
});

test("without an installed git-commit skill the hook answers with nothing and no error", () => {
  assert.equal(commitContext("commit push", { root: fixtureTemp("agent-workflow-commit-context-empty-") }), undefined);
});

// Claude delivers a subagent's completion as a prompt; a report that quotes commits or PRs is not a request for them.
test("a subagent completion notification injects nothing and leaves the session free to inject on the next real prompt", () => {
  const session = uniqueSession("notification");
  for (const prompt of ["<task-notification>\n<task-id>a1</task-id>\n<result>commit a288a05 and PR #8; push and rebase</result>\n</task-notification>", "\n  <task-notification><result>開 PR 並推送</result></task-notification>"]) {
    assert.equal(commitContext(prompt, { session }), undefined, prompt);
  }
  const output = commitContext("開 PR", { session });
  assert.ok(output && has(output.additionalContext, "SKILL.md") && has(output.additionalContext, "pull-request.md"));
});
