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

function commitContext(prompt, { platform = "Claude", root = installedRoot } = {}) {
  const result = spawnSync(process.execPath, [hookBundle, "commit-context", "--platform", platform, "--state-root", join(root, "state")], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root), input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt }) });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout).hookSpecificOutput : undefined;
}

const has = (context, file) => context.includes(source(file));

test("a prompt that asks for a commit gets the git-commit skill, and only that", () => {
  for (const prompt of ["幫我 commit", "Commit this", "提交這次修改"]) {
    const output = commitContext(prompt);
    assert.equal(output?.hookEventName, "UserPromptSubmit", prompt);
    assert.ok(has(output.additionalContext, "SKILL.md"), prompt);
    assert.ok(!has(output.additionalContext, "pull-request.md"), prompt);
    assert.ok(!has(output.additionalContext, "rewrite-history.md"), prompt);
  }
});

test("a prompt that asks to push or for a PR or MR gets the skill and the PR rules", () => {
  for (const prompt of ["commit push", "開 PR", "open a pull request", "建立 MR", "merge request 的內文", "push 到遠端"]) {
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
  for (const prompt of ["修正這個 bug", "the committee meeting", "print the report", "pushover", "expression"]) assert.equal(commitContext(prompt), undefined, prompt);
});

test("Codex gets the same context on its UserPromptSubmit event", () => {
  const output = commitContext("commit", { platform: "Codex" });
  assert.equal(output.hookEventName, "UserPromptSubmit");
  assert.ok(has(output.additionalContext, "SKILL.md"));
});

test("without an installed git-commit skill the hook answers with nothing and no error", () => {
  assert.equal(commitContext("commit push", { root: fixtureTemp("agent-workflow-commit-context-empty-") }), undefined);
});
