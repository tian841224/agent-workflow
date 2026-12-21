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

test("Claude reviewers may only Read, Grep, Glob and hand back their report", () => {
  for (const agent of ["code-reviewer", "security-reviewer"]) {
    assertDenied(claude(agent, "Edit", { file_path: "a.ts" }), /Edit/);
    assertDenied(claude(agent, "Write"));
    assertDenied(claude(agent, "Bash", { command: "ls" }));
    assertDenied(claude(agent, "Task"));
    assertDenied(claude(agent, "mcp__fs__write"));
    for (const tool of ["Read", "Grep", "Glob"]) assert.equal(claude(agent, tool), undefined, tool);
    assert.equal(claude(agent, "SubagentHandback", { message: "PASS\n資安邊界：否，只改文案" }), undefined, "a background reviewer delivers its report only through SubagentHandback");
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

test("Codex reviewers may use a quoted rg pattern with literal paths", () => {
  assert.equal(codexBash('rg -n "func.*CreateTicket" src'), undefined);
  assert.equal(codexBash("rg 'func.*CreateTicket' src", "security-reviewer"), undefined);
  assert.equal(codexBash('rg -ni --word-regexp "建立.*票券" src tests/a.ts'), undefined);
  assert.equal(codexBash("rg --line-number -i 'foo.*bar'"), undefined);
  assert.equal(codexBash('rg -n -e "foo.*bar" src'), undefined);
  assert.equal(codexBash("rg --regexp 'foo.*bar' src"), undefined);
});

test("Codex reviewers may read numbered lines and context around a quoted rg anchor", () => {
  assert.equal(codexBash('rg -n -A 30 -e "^diff" file.patch'), undefined);
  assert.equal(codexBash('rg -n "^" src/a.ts', "security-reviewer"), undefined);
  assert.equal(codexBash('rg -B 2 -ni -A 0 "^func.*CreateTicket" src'), undefined);
  assert.equal(codexBash("rg -n -C 3 'func.*CreateTicket' src"), undefined);
  for (const command of [
    'rg -n -A 30 -e ^diff file.patch', "rg -n -e '^diff' file.patch", 'rg -e "diff^" src',
    'rg -A -1 "^diff" src', 'rg -B 1.5 "^diff" src', 'rg -C "^diff" src', 'rg -A --pre sh "^diff" src',
    'rg -C 3 "^--pre" src', 'rg -C 3 "^diff" --hostname-bin=sh', 'rg -n "^diff" src/*.ts',
    'rg -n "^diff" src | more', 'rg -n "^$(id)" src'
  ]) assertDenied(codexBash(command), /白名單/);
});

test("Codex reviewers may read one literal file with Get-Content and an optional line count", () => {
  assert.equal(codexBash("Get-Content -LiteralPath file.patch"), undefined);
  assert.equal(codexBash("Get-Content -LiteralPath C:/work/審查.patch -TotalCount 30", "security-reviewer"), undefined);
  assert.equal(codexBash("Get-Content -LiteralPath ./src/a.ts -Tail 20"), undefined);
  for (const command of [
    "Get-Content file.patch", "Get-Content -Path file.patch", "Get-Content -LiteralPath", "Get-Content -LiteralPath a b",
    "Get-Content -LiteralPath a,b", "Get-Content -LiteralPath src/*.ts", "Get-Content -LiteralPath env:PATH",
    "Get-Content -LiteralPath //host/share", "Get-Content -LiteralPath -ErrorAction Inquire", "Get-Content -LiteralPath a -ea 3",
    "Get-Content -LiteralPath a -Wait", "Get-Content -LiteralPath a -Tail 0", "Get-Content -LiteralPath a -TotalCount -1",
    "Get-Content -LiteralPath a -Tail 3 -TotalCount 1", "Get-Content -LiteralPath a | more", "Get-Content -LiteralPath a; ls"
  ]) assertDenied(codexBash(command), /白名單/);
});

test("Codex reviewers cannot use a quoted rg pattern to quote options, glob paths or run shell syntax", () => {
  assert.equal(codexBash('rg -n "func.*CreateTicket" src'), undefined);
  for (const command of [
    'rg -n func.*CreateTicket src', 'rg -n "func.*CreateTicket" src/*.ts', 'rg foo "src/*.ts"', 'rg foo "bar.*"',
    'rg --files "foo.*"', 'rg -g "foo.*" src', 'rg -e foo "bar.*"', 'rg -e -i "foo.*" src',
    'rg --pre sh "foo.*"', 'rg "foo.*" --hostname-bin=sh',
    'rg "--pre" sh foo', 'rg --p"re" sh foo', 'rg "foo.*" --host"name-bin" sh', "rg 'foo.* --pre sh' src",
    'rg "foo.*$(id)" src', 'rg "foo.*`id`" src', 'rg "foo.*%NAME%" src', 'rg "foo.*" src | sh',
    'rg "foo.*" src; ls', 'rg "foo.*" src > out', 'rg "foo.*" src\nls', '\trg "foo.*" src',
    'rg "foo.*"bar src', 'rg "foo.*\' src', 'grep -n "foo.*" src', 'git --no-pager diff "foo.*"'
  ]) assertDenied(codexBash(command), /白名單/);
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
function lookupFixture(t, { viaSymlink = false, extraCards = 0 } = {}) {
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lookup-guard-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const real = join(base, "real");
  const state = join(base, "state");
  mkdirSync(join(real, "repo", "src", "ledger"), { recursive: true });
  mkdirSync(join(real, "repo", "docs", "modules"), { recursive: true });
  const repo = viaSymlink ? join(base, "link", "repo") : join(real, "repo");
  if (viaSymlink) symlinkSync(real, join(base, "link"), process.platform === "win32" ? "junction" : "dir");
  const env = { ...process.env, AGENT_WORKFLOW_STATE_ROOT: state, GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid" };
  writeFileSync(join(repo, "src", "app.js"), "export const a = 1;\n");
  writeFileSync(join(repo, "src", "ledger", "entry.js"), "export const e = 1;\n");
  writeFileSync(join(repo, "README.md"), "# Doc\n");
  writeFileSync(join(repo, "docs", "modules", "app.md"), MODULE_CARD);
  writeFileSync(join(repo, "docs", "notes.md"), NOTE);
  for (let index = 1; index <= extraCards; index += 1) writeFileSync(join(repo, "docs", "modules", `extra${index}.md`), MODULE_CARD.replace("應用程式入口", `額外模組${index}`));
  assert.equal(spawnSync("git", ["-C", repo, "init", "-q", "-b", "main"], { env }).status, 0);
  assert.equal(spawnSync("git", ["-C", repo, "add", "-A"], { env }).status, 0);
  assert.equal(spawnSync("git", ["-C", repo, "commit", "-q", "-m", "init"], { env }).status, 0);
  const run = (command, platform, input) => {
    const result = spawnSync(process.execPath, [hook, command, "--platform", platform, "--state-root", state], { cwd: repo, env, encoding: "utf8", input: JSON.stringify({ cwd: repo, session_id: "lookup-session", ...input }) });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout) : undefined;
  };
  // What each platform does for an edit: Claude's PostToolUse hook answers with the result of the edit, Codex's PreToolUse guard before the patch.
  const edit = (platform, input) => platform === "Claude" ? run("lookup-context", "Claude", { hook_event_name: "PostToolUse", ...input }) : run("review-guard", "Codex", { hook_event_name: "PreToolUse", ...input });
  const lookup = (paths) => spawnSync(process.execPath, [cli, "project-doc", "--action", "Lookup", "--repo-root", repo, "--paths", paths, "--state-root", state], { cwd: repo, env: { ...env, CODEX_THREAD_ID: "lookup-session", CLAUDE_CODE_SESSION_ID: "" }, encoding: "utf8" });
  const cover = (name, path) => writeFileSync(join(repo, "docs", "modules", name + ".md"), MODULE_CARD.replace("  - src/", "  - " + path));
  return { repo, run, edit, lookup, cover };
}
const noteOf = (result) => result?.hookSpecificOutput?.additionalContext;
const patch = (path) => ({ tool_name: "apply_patch", tool_input: { patch: `*** Begin Patch\n*** Update File: ${path}\n@@\n-export const a = 1;\n+export const a = 2;\n*** End Patch` } });

test("the first code edit gets all related documents and later edits skip documents already shown in this session", (t) => {
  const { repo, edit, run } = lookupFixture(t);

  // Pure doc edit gets nothing.
  assert.equal(edit("Claude", { tool_name: "Edit", tool_input: { file_path: join(repo, "README.md") } }), undefined);

  const first = edit("Claude", { tool_name: "Edit", tool_input: { file_path: join(repo, "src", "ledger", "entry.js") } });
  assert.deepEqual(Object.keys(first), ["hookSpecificOutput"]);
  assert.deepEqual(Object.keys(first.hookSpecificOutput).sort(), ["additionalContext", "hookEventName"], "no permission decision: the edit is not held");
  assert.equal(first.hookSpecificOutput.hookEventName, "PostToolUse");
  const note = noteOf(first);
  assert.match(note, /^- docs\/modules\/app\.md：應用程式入口，改到 src 前先讀$/m);
  assert.match(note, /^- docs\/notes\.md（提到這個路徑、沒有卡片）$/m, "a document that only mentions the path is listed by path alone");
  assert.match(note.split("\n").at(-1), /^收尾順序：review → final-check → 結束。$/);

  // Subsequent edits match only documents that the session has already seen.
  assert.equal(edit("Claude", { tool_name: "Edit", tool_input: { file_path: join(repo, "src", "ledger", "entry.js") } }), undefined);
  assert.equal(edit("Claude", { tool_name: "Write", tool_input: { file_path: join(repo, "src", "ledger", "other.js") } }), undefined);
  assert.equal(edit("Codex", patch("src/ledger/entry.js")), undefined);
  assert.equal(edit("Claude", { tool_name: "Edit", tool_input: { file_path: join(repo, "src", "app.js") } }), undefined);
  assert.equal(run("review-guard", "Claude", { hook_event_name: "PreToolUse", tool_name: "Edit", tool_input: { file_path: join(repo, "src", "fresh", "x.js") } }), undefined, "Claude's PreToolUse never holds an edit");
});

test("Codex gets the note before the patch as PreToolUse additionalContext, without a permission decision", (t) => {
  const { edit } = lookupFixture(t);
  const first = edit("Codex", patch("src/ledger/entry.js"));
  assert.deepEqual(Object.keys(first.hookSpecificOutput).sort(), ["additionalContext", "hookEventName"]);
  assert.equal(first.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.match(noteOf(first), /docs\/modules\/app\.md：應用程式入口/);
  assert.match(noteOf(first), /收尾順序：review → final-check → 結束。/);
  assert.equal(edit("Codex", patch("src/ledger/entry.js")), undefined);
});

test("the note lists every related document without a cap, the ones whose card covers the path first", (t) => {
  const { edit } = lookupFixture(t, { extraCards: 6 });
  const note = noteOf(edit("Claude", { tool_name: "Edit", tool_input: { file_path: "src/ledger/entry.js" } }));
  const lines = note.split("\n").filter((line) => line.startsWith("- docs/"));
  assert.equal(lines.length, 8, "7 cards and the note that only mentions the path");
  assert.ok(lines.slice(0, 7).every((line) => /^- docs\/modules\//.test(line)), lines.join("\n"));
  assert.equal(lines[7], "- docs/notes.md（提到這個路徑、沒有卡片）");
  assert.doesNotMatch(note, /前 5 筆/);
});

test("exact file cards work at the root and uncovered files stay silent", (t) => {
  const { edit, cover } = lookupFixture(t);
  cover("top", "main.js");
  assert.equal(edit("Codex", patch("lib/new.js")), undefined);
  assert.match(noteOf(edit("Codex", patch("main.js"))), /modules\/top\.md/);
  assert.equal(edit("Codex", patch("lib/new.js")), undefined);
});

test("a move includes the destination file card without repeating shared documents", (t) => {
  const { edit, cover } = lookupFixture(t);
  cover("destination", "src/moved/entry.js");
  assert.match(noteOf(edit("Codex", patch("src/ledger/entry.js"))), /docs\/modules\/app\.md/);
  const move = edit("Codex", { tool_name: "apply_patch", tool_input: { patch: "*** Begin Patch\n*** Update File: src/ledger/entry.js\n*** Move to: src/moved/entry.js\n@@\n-export const a = 1;\n+export const a = 2;\n*** End Patch" } });
  assert.match(noteOf(move), /編輯 src\/moved/);
  assert.match(noteOf(move), /docs\/modules\/destination\.md/);
  assert.doesNotMatch(noteOf(move), /docs\/modules\/app\.md/);
});

test("a manual lookup of one file leaves its sibling's own card and unindexed note discoverable", (t) => {
  const { repo, edit, lookup, cover } = lookupFixture(t);
  cover("first", "src/app.js");
  cover("second", "src/second.js");
  writeFileSync(join(repo, "docs", "second-note.md"), "# Details\nSee src/second.js\n");
  const first = lookup("src/app.js");
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /first\.md/);
  const second = noteOf(edit("Codex", patch("src/second.js")));
  assert.match(second, /modules\/second\.md/);
  assert.match(second, /second-note\.md/);
  assert.doesNotMatch(second, /modules\/(?:app|first)\.md/);
  assert.match(noteOf(edit("Codex", { ...patch("src/app.js"), session_id: "another" })), /modules\/first\.md/);
});

test("one patch matches each exact file and lists their common card once", (t) => {
  const { edit, cover } = lookupFixture(t);
  cover("first", "src/app.js");
  cover("second", "src/second.js");
  const note = noteOf(edit("Codex", { tool_name: "apply_patch", tool_input: { patch: "*** Begin Patch\n*** Update File: src/app.js\n*** Add File: src/second.js\n*** End Patch" } }));
  assert.match(note, /modules\/first\.md/);
  assert.match(note, /modules\/second\.md/);
  assert.equal(note.match(/modules\/app\.md/g).length, 1);
});

test("a file beyond the unindexed lookup limit can still surface a note on the next edit", (t) => {
  const { edit, repo } = lookupFixture(t);
  writeFileSync(join(repo, "docs", "tail.md"), "# Tail\nSee src/file201.js\n");
  const entries = Array.from({ length: 201 }, (_, index) => `*** Add File: src/file${index + 1}.js\n+export {};`).join("\n");
  const initial = noteOf(edit("Codex", { tool_name: "apply_patch", tool_input: { patch: `*** Begin Patch\n${entries}\n*** End Patch` } }));
  assert.match(initial, /modules\/app\.md/);
  assert.doesNotMatch(initial, /docs\/tail\.md/);
  const later = noteOf(edit("Codex", patch("src/file201.js")));
  assert.match(later, /docs\/tail\.md/);
  assert.doesNotMatch(later, /modules\/app\.md/);
  assert.equal(edit("Codex", patch("src/file201.js")), undefined);
});

test("a pending change keeps its baseline but compaction clears the current session's lookup history", (t) => {
  const { edit, run, repo } = lookupFixture(t);
  run("session-start", "Codex", {});
  const target = patch("src/app.js");
  assert.match(noteOf(edit("Codex", target)), /modules\/app\.md/);
  writeFileSync(join(repo, "src", "app.js"), "export const a = 2;\n");
  const other = { ...target, session_id: "other" };
  assert.match(noteOf(edit("Codex", other)), /modules\/app\.md/);
  run("session-start", "Codex", { source: "compact" });
  assert.match(noteOf(edit("Codex", target)), /modules\/app\.md/);
  assert.equal(edit("Codex", other), undefined);
  assert.equal(run("stop-check", "Codex", {}).decision, "block");
});

test("a repository reached through a symbolic link gets one note, including when the CLI already listed the document", (t) => {
  const { repo, edit } = lookupFixture(t, { viaSymlink: true });
  const target = join(repo, "src", "app.js");
  const first = edit("Claude", { tool_name: "Edit", tool_input: { file_path: target } });
  assert.match(noteOf(first), /docs\/modules\/app\.md/, "the edit target path goes through the link while git reports the real path");
  assert.equal(edit("Claude", { tool_name: "Edit", tool_input: { file_path: target } }), undefined);

  const manual = lookupFixture(t, { viaSymlink: true });
  assert.equal(manual.lookup("src/").status, 0);
  assert.equal(manual.edit("Claude", { tool_name: "Edit", tool_input: { file_path: join(manual.repo, "src", "app.js") } }), undefined);
});

test("a file that does not exist yet under a linked repository gets the note for its nearest existing directory", (t) => {
  const { repo, edit } = lookupFixture(t, { viaSymlink: true });
  const note = noteOf(edit("Claude", { tool_name: "Write", tool_input: { file_path: join(repo, "src", "deep", "fresh.js") } }));
  assert.match(note, /docs\/modules\/app\.md/);
});

test("a Lookup of the repository root, a root-level file or an empty --paths does not count for a subdirectory", (t) => {
  for (const paths of [".", "README.md", ""]) {
    const { repo, edit, lookup } = lookupFixture(t);
    lookup(paths);
    const note = noteOf(edit("Claude", { tool_name: "Edit", tool_input: { file_path: join(repo, "src", "app.js") } }));
    assert.match(note ?? "", /docs\/modules\/app\.md/, `--paths ${JSON.stringify(paths)} must not cover src/`);
  }
});

test("an edit that cannot be judged gets no note and no error: no repository, an unreadable payload, another tool, or Antigravity", (t) => {
  const { run } = lookupFixture(t);
  assert.equal(run("lookup-context", "Claude", { hook_event_name: "PostToolUse", cwd: tmpdir(), tool_name: "Edit", tool_input: { file_path: join(tmpdir(), "x.js") } }), undefined);
  assert.equal(run("lookup-context", "Claude", { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: "nope" }), undefined);
  assert.equal(run("lookup-context", "Claude", { hook_event_name: "PostToolUse", tool_name: "Read", tool_input: { file_path: "src/app.js" } }), undefined);
  assert.equal(run("lookup-context", "Antigravity", { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: "src/app.js" } }), undefined);
});
