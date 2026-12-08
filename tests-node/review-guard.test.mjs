import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";

const hook = join(process.cwd(), "dist", "agent-workflow-hook.mjs");
function guard(platform, input) {
  const result = spawnSync(process.execPath, [hook, "review-guard", "--platform", platform], { cwd: process.cwd(), encoding: "utf8", input: typeof input === "string" ? input : JSON.stringify(input) });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
}
function assertDenied(result, pattern) {
  assert.equal(result.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(result.hookSpecificOutput.permissionDecision, "deny");
  assert.match(result.hookSpecificOutput.permissionDecisionReason, /reviewer 是唯讀的/);
  if (pattern) assert.match(result.hookSpecificOutput.permissionDecisionReason, pattern);
}
const claude = (agent_type, tool_name, tool_input = {}) => guard("Claude", { hook_event_name: "PreToolUse", agent_type, tool_name, tool_input });
const codexBash = (command, agent_type = "code-reviewer") => guard("Codex", { hook_event_name: "PreToolUse", agent_type, tool_name: "Bash", tool_input: { command } });
const codex = (tool_name, agent_type = "code-reviewer", tool_input = {}) => guard("Codex", { hook_event_name: "PreToolUse", agent_type, tool_name, tool_input });

test("Claude reviewers may only Read, Grep and Glob", () => {
  for (const agent of ["code-reviewer", "security-reviewer"]) {
    assertDenied(claude(agent, "Edit", { file_path: "a.ts" }), /Edit/);
    assertDenied(claude(agent, "Write"));
    assertDenied(claude(agent, "Bash", { command: "ls" }));
    assertDenied(claude(agent, "Task"));
    assertDenied(claude(agent, "mcp__fs__write"));
    for (const tool of ["Read", "Grep", "Glob"]) assert.equal(claude(agent, tool), undefined, tool);
  }
});

test("the guard stays silent for the main agent, other subagents and unreadable input", () => {
  assert.equal(claude("general-purpose", "Edit"), undefined);
  assert.equal(claude(undefined, "Edit"), undefined);
  assert.equal(codex("apply_patch", "worker"), undefined);
  assert.equal(guard("Codex", { tool_name: "apply_patch", tool_input: {} }), undefined);
  assert.equal(guard("Claude", "{not json"), undefined);
  assert.equal(guard("Claude", ""), undefined);
  assert.equal(guard("Claude", "[]"), undefined);
  assert.equal(guard("Claude", { agent_type: "code-reviewer" }), undefined, "no tool name is not a tool call");
});

test("Antigravity is not guarded", () => {
  assert.equal(guard("Antigravity", { agent_type: "code-reviewer", tool_name: "Edit" }), undefined);
});

test("Codex reviewers may run read-only commands", () => {
  for (const command of [
    "git --no-pager diff HEAD -- src/a.ts", "git --no-pager show HEAD:src/a.ts", "git --no-pager log --oneline -n 5", "git --no-pager status --short", "git --no-pager ls-files src", "git --no-pager blame -L 1,5 src/a.ts",
    "git --no-pager diff --no-index -- /tmp/copy src/a.ts", "cat src/a.ts", "ls -la src", "ls 中文目錄", "rg -n foo src", "grep -rn foo src", "head -n 20 a", "tail -n 20 a", "wc -l a",
    "sed -n 10,20p f", "sed -n 5p a", "find src -name a.ts -type f", "grep -i foo src", "grep -E foo src", "ls -d src", "git --no-pager log --oneline HEAD~1"
  ]) assert.equal(codexBash(command), undefined, command);
  assert.equal(codexBash("cat a", "security-reviewer"), undefined);
});

test("Codex reviewers are denied commands that write, execute or leave the allow list", () => {
  for (const command of [
    "cat src/*.ts", "find src -name *.ts -type f", "find . -maxdepth 0 -fprint./src/a.ts", "find . -delete.x", "find . -fls./x.y", "cat nosuch -ErrorAction Inquire", "cat nosuch -ea 3", "ls nosuch -ea:Inquire", "cat nosuch -WarningAction Inquire", "git --no-pager diff --ou^tput=x", "rg foo --p^re=sh", "find . -de^lete", "git --no-pager diff *", "rg foo ?", "git status --short", "git ls-files src", "git status", "git --no-pager diff -S\"'\" --out${x}put=$PWD/pwn -S\"'\"", "find d -name \"'\" -o -del${x}ete -o -name \"'\"", "cat \"'\" (Remove-Item y) \"'\"", "cat \u2018x' (Remove-Item y) \u2018z'", "cat \"it's\"", "cat 'a'", "cat\ta", "sed -n '$p' f", "sed -n '1,$p' f", "rg 'foo$' src", "sed -n 1,$p f", "git --no-pager diff --output pwn", "git --no-pager diff --ext a",
    "git diff HEAD -- src/a.ts", "git show HEAD", "git log --oneline", "git blame a", "git --no-pager -C x diff", "git --no-pager push", "git --no-pager -c core.pager=sh log", "git -C x push", "git -c core.pager=sh diff", "git push", "git commit -m x", "git checkout .", "git diff --output=out.txt", "git log --out=o", "git diff --ext-diff",
    "git", "sed -i s/a/b/ f", "sed s/a/b/ f", "sed -n -e p f", "sed -n 'w out' f", "sed -n '1e id' f", "sed -n p -i f",
    "cat a > b", "cat a >> b", "cat < a", "cat a | sh", "cat a; rm b", "cat a && rm b", "cat a & ", "cat $(rm b)", "cat `rm b`", "cat a\nrm b",
    "find . -delete", "find . -exec rm {} +", "find . -execdir rm {} +", "find . -ok rm {} ;", "find . -fprint out", "find . -fprintf out x", "find . -ex\"ec\" rm {} +", "find . -ex\\ec rm {} +",
    "rg --pre sh foo", "rg --pre=sh foo", "rg --hostname-bin sh foo",
    "git --no-pager diff --out${x}put=out2", "find d {-delete,-true}", "find . -ex${a}ec sh -c id {} +", "find . $'-\\x64elete'", "rg --p${x}re=sh x", "git --no-pager log -p --ext$@-diff",
    "cat (Set-Content pwned.txt hi)", "ls (Remove-Item a.txt)", "git --no-pager diff @(rm a)", "cat \"$HOME/x\"", "cat \\$HOME", "cat 'a", "cat a{b,c}", "echo",
    "bash -c ls", "sh -c ls", "node -e 1", "python -c 1", "rm a", "touch a", "tee a", "FOO=1 cat a", "env cat a", ""
  ]) assertDenied(codexBash(command), /白名單/);
});

test("Codex reviewers are denied patches, MCP tools and subagents; other tools pass", () => {
  assertDenied(codex("apply_patch"), /apply_patch/);
  assertDenied(codex("mcp__fs__write"), /mcp__fs__write/);
  assertDenied(codex("spawn_agent"));
  assertDenied(guard("Codex", { agent_type: "code-reviewer", tool_name: "Bash", tool_input: {} }), /白名單/);
  assert.equal(codex("view_image"), undefined);
  assert.equal(codex("apply_patch", "security-reviewer") === undefined, false);
  assert.equal(codex("apply_patch", "worker"), undefined);
  assert.equal(codexBash("git push", "worker"), undefined);
});

test("Claude main agent dispatching a reviewer is forced to run in the foreground", () => {
  const input = { subagent_type: "code-reviewer", run_in_background: true, prompt: "review it", description: "review" };
  assert.deepEqual(claude(undefined, "Agent", input), {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { subagent_type: "code-reviewer", run_in_background: false, prompt: "review it", description: "review" } }
  });
  assert.deepEqual(claude(undefined, "Task", { subagent_type: "security-reviewer", prompt: "check" }), {
    hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "allow", updatedInput: { subagent_type: "security-reviewer", prompt: "check", run_in_background: false } }
  });
  assert.equal(claude(undefined, "Agent", { subagent_type: "general-purpose", run_in_background: true }), undefined);
  assert.equal(claude(undefined, "Bash", { subagent_type: "code-reviewer", command: "ls" }), undefined);
  assert.equal(claude("general-purpose", "Agent", { subagent_type: "code-reviewer" })?.hookSpecificOutput.permissionDecision, "allow");
  assertDenied(claude("code-reviewer", "Agent", { subagent_type: "code-reviewer", run_in_background: true }));
  assert.equal(guard("Codex", { tool_name: "spawn_agent", tool_input: { subagent_type: "code-reviewer" } }), undefined);
});
