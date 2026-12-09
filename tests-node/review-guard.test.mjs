import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";

const cli = join(process.cwd(), "dist", "agent-workflow.mjs");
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

test("the review guard leaves other Agent calls and tools alone, and a reviewer's own calls are not dispatches", () => {
  assert.equal(claude(undefined, "Agent", { subagent_type: "general-purpose", run_in_background: true }), undefined);
  assert.equal(claude(undefined, "Bash", { subagent_type: "code-reviewer", command: "ls" }), undefined);
  assertDenied(claude("code-reviewer", "Agent", { subagent_type: "code-reviewer", run_in_background: true }));
  assert.equal(guard("Codex", { tool_name: "spawn_agent", tool_input: { subagent_type: "code-reviewer" } }), undefined);
});

const MODULE_CARD = "---\ndescription: 應用程式入口，改到 src 前先讀\ncovers:\n  - src/\n---\n# App\n";
const NOTE = "# 應用程式筆記\n\n記錄 src/ledger/entry.js 的歷史背景。\n";

// A repository whose path may go through a symbolic link, the way macOS reaches /var/folders through /private/var.
function lookupFixture(t, { viaSymlink = false } = {}) {
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lookup-guard-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const real = join(base, "real");
  const state = join(base, "state");
  mkdirSync(join(real, "repo", "src", "ledger"), { recursive: true });
  mkdirSync(join(real, "repo", "docs", "modules"), { recursive: true });
  const repo = viaSymlink ? join(base, "link", "repo") : join(real, "repo");
  if (viaSymlink) symlinkSync(real, join(base, "link"), "dir");
  const env = { ...process.env, AGENT_WORKFLOW_STATE_ROOT: state, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  writeFileSync(join(repo, "src", "app.js"), "export const a = 1;\n");
  writeFileSync(join(repo, "src", "ledger", "entry.js"), "export const e = 1;\n");
  writeFileSync(join(repo, "README.md"), "# Doc\n");
  writeFileSync(join(repo, "docs", "modules", "app.md"), MODULE_CARD);
  writeFileSync(join(repo, "docs", "notes.md"), NOTE);
  assert.equal(spawnSync("git", ["-C", repo, "init", "-q", "-b", "main"], { env }).status, 0);
  assert.equal(spawnSync("git", ["-C", repo, "add", "-A"], { env }).status, 0);
  assert.equal(spawnSync("git", ["-C", repo, "commit", "-q", "-m", "init"], { env }).status, 0);
  const runGuard = (platform, input) => {
    const result = spawnSync(process.execPath, [hook, "review-guard", "--platform", platform, "--state-root", state], { cwd: repo, env, encoding: "utf8", input: JSON.stringify({ cwd: repo, hook_event_name: "PreToolUse", ...input }) });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
  };
  const lookup = (paths) => spawnSync(process.execPath, [cli, "project-doc", "--action", "Lookup", "--repo-root", repo, "--paths", paths, "--state-root", state], { cwd: repo, env, encoding: "utf8" });
  return { repo, runGuard, lookup };
}
const reasonOf = (result) => result.hookSpecificOutput.permissionDecisionReason;
const patch = (path) => ({ tool_name: "apply_patch", tool_input: { patch: `*** Begin Patch\n*** Update File: ${path}\n@@\n-export const a = 1;\n+export const a = 2;\n*** End Patch` } });

test("the first edit of a code file directory is held with the Lookup result, and the retry goes through", (t) => {
  const { repo, runGuard } = lookupFixture(t);

  // Pure doc edit is allowed without Lookup.
  assert.equal(runGuard("Claude", { tool_name: "Edit", tool_input: { file_path: join(repo, "README.md") } }), undefined);

  const denied = runGuard("Claude", { tool_name: "Edit", tool_input: { file_path: join(repo, "src", "ledger", "entry.js") } });
  assert.equal(denied.hookSpecificOutput.permissionDecision, "deny");
  const reason = reasonOf(denied);
  assert.match(reason, /docs\/modules\/app\.md：應用程式入口，改到 src 前先讀/);
  assert.match(reason, /docs\/notes\.md：應用程式筆記/);
  assert.match(reason, /先讀與這次修改相關的文件，再重試這次編輯/);

  // The hook recorded the directory itself, so the retry and any other file in it are not held again.
  assert.equal(runGuard("Claude", { tool_name: "Edit", tool_input: { file_path: join(repo, "src", "ledger", "entry.js") } }), undefined);
  assert.equal(runGuard("Claude", { tool_name: "Write", tool_input: { file_path: join(repo, "src", "ledger", "other.js") } }), undefined);
  assert.equal(runGuard("Codex", patch("src/ledger/entry.js")), undefined);
  assert.equal(runGuard("Claude", { tool_name: "Edit", tool_input: { file_path: join(repo, "src", "app.js") } }).hookSpecificOutput.permissionDecision, "deny", "a sibling directory has not been looked up");
});

test("a directory that no document covers is listed as uncovered in the hold, and Codex apply_patch is held the same way", (t) => {
  const { runGuard } = lookupFixture(t);
  const held = runGuard("Codex", patch("lib/new.js"));
  assert.equal(held.hookSpecificOutput.permissionDecision, "deny");
  assert.match(reasonOf(held), /lib\//);
  assert.match(reasonOf(held), /沒有文件涵蓋/);
  assert.equal(runGuard("Codex", patch("lib/new.js")), undefined);
});

test("moving a file into an unlooked-up directory is held on the destination directory", (t) => {
  const { runGuard } = lookupFixture(t);
  assert.equal(runGuard("Codex", patch("src/app.js")).hookSpecificOutput.permissionDecision, "deny");
  const move = runGuard("Codex", { tool_name: "apply_patch", tool_input: { patch: "*** Begin Patch\n*** Update File: src/app.js\n*** Move to: lib/moved.js\n@@\n-export const a = 1;\n+export const a = 2;\n*** End Patch" } });
  assert.equal(move.hookSpecificOutput.permissionDecision, "deny");
  assert.match(reasonOf(move), /lib\//);
});

test("a repository reached through a symbolic link is held by the guard and unlocked by the Lookup command", (t) => {
  const { repo, runGuard, lookup } = lookupFixture(t, { viaSymlink: true });
  const target = join(repo, "src", "app.js");
  const denied = runGuard("Claude", { tool_name: "Edit", tool_input: { file_path: target } });
  assert.equal(denied?.hookSpecificOutput.permissionDecision, "deny", "the edit target path goes through the link while git reports the real path");
  assert.match(reasonOf(denied), /docs\/modules\/app\.md/);
  assert.equal(runGuard("Claude", { tool_name: "Edit", tool_input: { file_path: target } }), undefined);

  const manual = lookupFixture(t, { viaSymlink: true });
  assert.equal(manual.lookup("src/").status, 0);
  assert.equal(manual.runGuard("Claude", { tool_name: "Edit", tool_input: { file_path: join(manual.repo, "src", "app.js") } }), undefined, "project-doc --action Lookup run through the link records the real directory");
});

test("a file that does not exist yet under a linked repository is held on its nearest existing directory", (t) => {
  const { repo, runGuard } = lookupFixture(t, { viaSymlink: true });
  const denied = runGuard("Claude", { tool_name: "Write", tool_input: { file_path: join(repo, "src", "deep", "fresh.js") } });
  assert.equal(denied?.hookSpecificOutput.permissionDecision, "deny");
});

test("a Lookup of the repository root, a root-level file or an empty --paths does not unlock a subdirectory", (t) => {
  for (const paths of [".", "README.md", ""]) {
    const { repo, runGuard, lookup } = lookupFixture(t);
    lookup(paths);
    const denied = runGuard("Claude", { tool_name: "Edit", tool_input: { file_path: join(repo, "src", "app.js") } });
    assert.equal(denied?.hookSpecificOutput.permissionDecision, "deny", `--paths ${JSON.stringify(paths)} must not cover src/`);
  }
});
