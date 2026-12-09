import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { sourceModule } from "./source-module.mjs";

// v8 enforcement point: session-start / stop-check hooks plus the check-run, review-mark and pause
// commands, observed only through the built bundles against a throwaway git repository.
const cliBundle = join(process.cwd(), "dist", "agent-workflow.mjs");
const hookBundle = join(process.cwd(), "dist", "agent-workflow-hook.mjs");
const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1" };

const MODULE_DOC = `---
doc_type: module
covers:
  - src/app.js
---
# App

## Responsibility
x
## Entrypoints
x
## Flow
x
## Shared state
x
## Invariants and gotchas
x
## Unverified
x
`;

function sandbox(t) {
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-v8-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const state = join(base, "state");
  const env = { ...process.env, ...GIT_ENV, HOME: join(base, "home"), AGENT_WORKFLOW_STATE_ROOT: state };
  const git = (...args) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (path, content) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); };
  const read = (path) => readFileSync(join(repo, path), "utf8");
  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main");
  write("src/app.js", "export const value = 1;\n");
  write("README.md", "# Fixture\n");
  write("docs/modules/app.md", MODULE_DOC);
  write(".gitignore", "ignored/\n");
  write("AGENTS.md", "# Rules\n");
  write(".agents/skills/demo/SKILL.md", "---\nname: demo\n---\n# Demo\n");
  write(".agents/skills/demo/references/guide.md", "# Guide\n");
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  const hook = (command, payload = {}, platform = "Claude") => {
    const result = spawnSync(process.execPath, [hookBundle, command, "--platform", platform, "--state-root", state], { encoding: "utf8", env, input: JSON.stringify({ cwd: repo, session_id: "s1", ...payload }) });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout.trim().split("\n").pop()) : {};
  };
  const cli = (args, options = {}) => {
    const result = spawnSync(process.execPath, [cliBundle, ...args], { cwd: options.cwd || repo, encoding: "utf8", env: { ...env, ...options.env }, timeout: 60000 });
    const last = result.stdout.trim().split("\n").pop();
    let json; try { json = JSON.parse(last); } catch { json = undefined; }
    return { ...result, json };
  };
  return {
    base, repo, state, git, write, read, hook, cli,
    start: (payload = {}) => hook("session-start", { hook_event_name: "SessionStart", source: "startup", ...payload }),
    stop: (payload = {}, platform = "Claude") => hook("stop-check", { hook_event_name: "Stop", ...payload }, platform),
    pass: (args = []) => cli(["check-run", ...args, "--", process.execPath, "-e", ""]),
    fail: () => cli(["check-run", "--", process.execPath, "-e", "process.exit(3)"]),
    prepare: () => cli(["review-mark", "--prepare"]),
    lookup: (dir = "src/") => cli(["project-doc", "--action", "Lookup", "--repo-root", repo, "--paths", dir]),
    record: (name = "feature.md") => { const recDir = cli(["review-mark", "--prepare"]).json.records_directory; mkdirSync(recDir, { recursive: true }); writeFileSync(join(recDir, name), "---\ntitle: test\nstatus: in_progress\n---\n"); },
    // A review is recorded against the scope --prepare handed out, so the helper prepares first.
    review: (summary = "reviewed", result = "pass") => { cli(["review-mark", "--prepare"]); return cli(["review-mark", "--result", result, "--summary", summary]); },
    securityReview: (summary = "security ok", result = "pass") => { cli(["review-mark", "--prepare"]); return cli(["review-mark", "--result", result, "--role", "security", "--summary", summary]); },
    stateFile: () => join(state, "worktrees", readdirSync(join(state, "worktrees")).find((name) => name.endsWith(".json")))
  };
}

const blocked = (result) => result.decision === "block";

test("an untracked code file is a change; ignored files, images, VCS config and plain docs are not", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("ignored/build.js", "x\n");
  box.write("assets/logo.png", "png");
  box.write(".gitignore", "ignored/\ncoverage/\n");
  box.write("notes/plan.md", "anything at all\n");
  box.write("README.md", "# Fixture\n\nmore\n");
  assert.equal(blocked(box.stop()), false, "non-code changes alone must not block");
  box.write("src/new.js", "export const added = true;\n");
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /src\/new\.js/);
  assert.match(result.reason, /check-run/);
  assert.match(result.reason, /review-mark/);
  assert.doesNotMatch(result.reason, /修正後用同一個指令重跑/, "no run is recorded yet, so there is no failed command to rerun");
});

test("agent-instruction markdown counts as code", (t) => {
  for (const path of ["AGENTS.md", ".agents/skills/demo/SKILL.md", ".agents/skills/demo/references/guide.md", "CLAUDE.md"]) {
    const box = sandbox(t);
    box.start();
    box.write(path, "# changed\n");
    assert.equal(blocked(box.stop()), true, `${path} must be treated as code`);
  }
});

test("condition A needs at least one passing check; --none counts only when no check ran", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  assert.equal(box.review().status, 0);
  let result = box.stop();
  assert.equal(result.decision, "block", "a review without any check must not pass");
  assert.match(result.reason, /- 檢查：/);
  assert.doesNotMatch(result.reason, /- review：/);
  const none = box.cli(["check-run", "--none", "--reason", "this fixture has no runnable check"]);
  assert.equal(none.status, 0, none.stdout + none.stderr);
  assert.equal(none.json.none, true);
  result = box.stop();
  assert.equal(blocked(result), false);
});

test("--none cannot stand in for a check that already ran", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.pass().status, 0);
  box.write("src/app.js", "export const value = 3;\n");
  box.cli(["check-run", "--none", "--reason", "skip"]);
  box.review();
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /- 檢查：目前的程式碼沒有通過的 check-run 紀錄/);
  assert.match(result.reason, /檢查失敗時，修正後用同一個指令重跑/);
  assert.doesNotMatch(result.reason, /只用 check-run 跑改到的部分/);
});

test("a command that passed at an older fingerprint does not need a rerun once another command passes at the current one", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  assert.equal(box.pass().status, 0);
  box.write("src/app.js", "export const value = 3;\n");
  assert.equal(box.cli(["check-run", "--", process.execPath, "-e", "0"]).status, 0);
  box.review();
  assert.equal(blocked(box.stop()), false);
});

test("a failing check blocks until that same command passes, even after another command passes", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const failed = box.fail();
  assert.equal(failed.json.valid, false);
  assert.equal(failed.json.exit_code, 3);
  assert.equal(box.pass().status, 0);
  box.review();
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /process\.exit\(3\)" 最近一次失敗（exit 3）/);
  assert.match(result.reason, /補救：agent-workflow check-run -- .*process\.exit\(3\)/);
});

test("a check run through a symlinked --cwd is recorded relative to the real repository root", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const link = join(box.base, "repo-link");
  symlinkSync(box.repo, link, process.platform === "win32" ? "junction" : "dir");
  const failed = box.cli(["check-run", "--cwd", link, "--", process.execPath, "-e", "process.exit(3)"]);
  assert.equal(failed.json.exit_code, 3, failed.stdout + failed.stderr);
  box.review();
  const result = box.stop();
  assert.equal(result.decision, "block");
  const remedy = [...result.reason.matchAll(/補救：(.*)/g)].map((m) => m[1]).find((line) => /process\.exit\(3\)/.test(line));
  assert.ok(remedy, result.reason);
  assert.doesNotMatch(remedy, /--cwd/, remedy);
  assert.match(remedy, /^agent-workflow check-run -- .*process\.exit\(3\)/);
  const withdrawn = box.cli(["check-run", "--cwd", link, "--withdraw", "--reason", "指令打錯", "--", process.execPath, "-e", "process.exit(3)"]);
  assert.equal(withdrawn.status, 0, withdrawn.stdout + withdrawn.stderr);
  assert.equal(withdrawn.json.cwd, ".");
});

test("arguments after -- reach the checked command unchanged; -h before -- still shows help", (t) => {
  const box = sandbox(t);
  box.start();
  const script = join(box.base, "print-args.cjs");
  const received = join(box.base, "args.json");
  writeFileSync(script, `require("node:fs").writeFileSync(${JSON.stringify(received)}, JSON.stringify(process.argv.slice(2)));\n`);
  const result = box.cli(["check-run", "--", process.execPath, script, "-h", "--help"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.json.valid, true);
  assert.deepEqual(JSON.parse(readFileSync(received, "utf8")), ["-h", "--help"]);
  const help = box.cli(["check-run", "-h"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: agent-workflow check-run/);
});

test("withdrawing a mistyped check lets another passing check satisfy condition A", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  box.fail();
  box.pass();
  box.review();
  assert.equal(blocked(box.stop()), true);
  const withdrawn = box.cli(["check-run", "--withdraw", "--reason", "指令打錯", "--", process.execPath, "-e", "process.exit(3)"]);
  assert.equal(withdrawn.status, 0, withdrawn.stdout + withdrawn.stderr);
  assert.equal(withdrawn.json.valid, true);
  assert.match(withdrawn.json.withdrawn, /process\.exit\(3\)/);
  const prepared = box.cli(["review-mark", "--prepare"]).json;
  assert.deepEqual(prepared.withdrawn_checks.map((entry) => entry.reason), ["指令打錯"]);
  assert.match(prepared.withdrawn_checks[0].command, /process\.exit\(3\)/);
  assert.ok(prepared.checks.every((check) => !/process\.exit\(3\)/.test(check.command || "")), "a withdrawn command is no longer listed as a check");
  assert.equal(blocked(box.stop()), false);
});

test("a withdrawal cannot replace the passing check condition A requires", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.fail();
  box.cli(["check-run", "--withdraw", "--reason", "typo", "--", process.execPath, "-e", "process.exit(3)"]);
  box.review();
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /- 檢查：目前的程式碼沒有任何 check-run 紀錄/);
});

test("a withdrawal cannot replace a pass at the current code when only stale passes remain", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.pass();
  box.fail();
  box.write("src/app.js", "export const value = 3;\n");
  box.cli(["check-run", "--withdraw", "--reason", "typo", "--", process.execPath, "-e", "process.exit(3)"]);
  box.review();
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /- 檢查：目前的程式碼沒有通過的 check-run 紀錄/);
});

test("a withdrawn command that runs again takes part in condition A again", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.fail();
  box.cli(["check-run", "--withdraw", "--reason", "typo", "--", process.execPath, "-e", "process.exit(3)"]);
  box.pass();
  box.fail();
  box.pass();
  box.review();
  assert.match(box.stop().reason, /process\.exit\(3\)" 最近一次失敗（exit 3）/);
});

test("check-run --withdraw needs a reason and a recorded command run from the same directory", (t) => {
  const box = sandbox(t);
  box.start();
  box.fail();
  const missing = box.cli(["check-run", "--withdraw", "--reason", "x", "--", process.execPath, "-e", "process.exit(4)"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.json.errors[0], /no recorded check-run/);
  mkdirSync(join(box.repo, "src", "nested"), { recursive: true });
  const elsewhere = box.cli(["check-run", "--withdraw", "--reason", "x", "--", process.execPath, "-e", "process.exit(3)"], { cwd: join(box.repo, "src") });
  assert.notEqual(elsewhere.status, 0, "the command is matched together with the directory it ran in");
  assert.notEqual(box.cli(["check-run", "--withdraw", "--", process.execPath, "-e", "process.exit(3)"]).status, 0, "a reason is required");
  assert.notEqual(box.cli(["check-run", "--withdraw", "--reason", "x"]).status, 0, "the command is required");
  const twice = () => box.cli(["check-run", "--withdraw", "--reason", "x", "--", process.execPath, "-e", "process.exit(3)"]);
  assert.equal(twice().status, 0);
  assert.notEqual(twice().status, 0, "an already withdrawn command has no active record left");
});

test("check-run refuses a missing command, --none without a reason", (t) => {
  const box = sandbox(t);
  box.start();
  assert.notEqual(box.cli(["check-run"]).status, 0);
  assert.notEqual(box.cli(["check-run", "--none"]).status, 0);
});

test("editing a document after review keeps the check but invalidates the review", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  box.pass();
  box.review();
  box.write("README.md", "# Fixture\n\nUpdated after review.\n");
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.doesNotMatch(result.reason, /- 檢查：/, "a document edit must not invalidate the check");
  assert.match(result.reason, /- review：上次 review 之後程式或文件又改過/);
  box.review("re-reviewed the README");
  assert.equal(blocked(box.stop()), false);
});

test("a project document with doc_type that breaks its format is blocked; plain markdown is not checked", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("docs/notes.md", "no frontmatter, no sections\n");
  assert.equal(blocked(box.stop()), false);
  box.write("docs/modules/app.md", MODULE_DOC.replace("## Shared state\nx\n", ""));
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /- 文件格式：docs\/modules\/app\.md：missing required section: ## shared state/);
  box.write("docs/modules/app.md", MODULE_DOC);
  assert.equal(blocked(box.stop()), false);
});

test("a pause lets exactly the next stop through and is then spent", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const paused = box.cli(["pause", "--reason", "需要使用者決定 API 欄位名稱"]);
  assert.equal(paused.status, 0, paused.stdout + paused.stderr);
  const released = box.stop();
  assert.equal(blocked(released), false);
  assert.match(released.systemMessage, /需要使用者決定 API 欄位名稱/);
  assert.equal(blocked(box.stop()), true);
  assert.notEqual(box.cli(["pause"]).status, 0, "a pause needs a reason");
});

test("passing condition A advances the baseline so later rounds in the same session start clean", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  box.pass();
  box.review();
  assert.equal(blocked(box.stop()), false);
  assert.equal(blocked(box.stop()), false, "a follow-up turn with no new change must not be blocked by the earlier diff");
  box.write("README.md", "# Fixture\n\ndocs only\n");
  assert.equal(blocked(box.stop()), false, "a docs-only follow-up must not be blocked");
  box.write("src/other.js", "export const other = 1;\n");
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /src\/other\.js/);
  assert.doesNotMatch(result.reason, /src\/app\.js/, "the passed round is part of the new baseline");
});

test("a new session keeps a baseline whose changes have not passed, and rebuilds it otherwise", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  const resumed = box.start({ session_id: "s2", source: "startup" });
  assert.match(resumed.hookSpecificOutput.additionalContext, /沿用先前的基準：src\/app\.js/);
  assert.equal(blocked(box.stop({ session_id: "s2" })), true, "the earlier session's unchecked change must still be enforced");
  box.pass();
  box.review();
  const finished = box.start({ session_id: "s3", source: "resume" });
  assert.doesNotMatch(finished.hookSpecificOutput.additionalContext, /沿用先前的基準/);
  box.write("src/third.js", "export const third = 3;\n");
  const result = box.stop({ session_id: "s3" });
  assert.equal(result.decision, "block");
  assert.doesNotMatch(result.reason, /src\/app\.js/, "a passed change becomes part of the next session's baseline");
});

test("session-start prints the records directory and lists only in-progress records", (t) => {
  const box = sandbox(t);
  const first = box.start().hookSpecificOutput.additionalContext;
  const directory = first.match(/開發紀錄目錄：(.+)/)[1].trim();
  assert.match(directory, /projects[\\/][0-9a-f]{16}[\\/]records$/);
  assert.ok(directory.startsWith(box.state), "records live under the state root");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "login.md"), "---\ntitle: 登入流程改寫\nstatus: in_progress\n---\n# notes\n");
  writeFileSync(join(directory, "old.md"), "---\ntitle: 已完成的工作\nstatus: done\n---\n");
  writeFileSync(join(directory, "loose.md"), "free-form notes without frontmatter\n");
  const listed = box.start({ session_id: "s2" }).hookSpecificOutput.additionalContext;
  assert.match(listed, /- 登入流程改寫（.*login\.md）/);
  assert.doesNotMatch(listed, /已完成的工作|loose\.md/);
});

test("a HEAD move rebuilds the baseline and reports the unpassed changes it absorbed exactly once", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write("src/left.js", "export const left = 1;\n");
  // A committed path is reported only when a review record names it; the still-dirty file always is.
  box.review("P1 left open", "fail");
  box.git("add", "src/app.js");
  box.git("commit", "-q", "-m", "user commit");
  const first = box.stop();
  assert.equal(blocked(first), false, "the user's commit is not the agent's change to check");
  assert.match(first.systemMessage, /HEAD 已從 .* 移動到/);
  assert.match(first.systemMessage, /src\/app\.js/);
  assert.match(first.systemMessage, /src\/left\.js/);
  assert.equal(box.stop().systemMessage, undefined, "the notice is shown once");
  box.write("src/after.js", "export const after = 1;\n");
  const next = box.stop();
  assert.equal(next.decision, "block");
  assert.doesNotMatch(next.reason, /src\/left\.js/, "changes present at the rebuild are part of the new baseline");
});

test("a HEAD move over changes that already passed produces no notice", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  box.pass();
  box.review();
  box.git("commit", "-q", "-am", "commit reviewed work");
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.equal(result.systemMessage, undefined);
});

test("a HEAD move seen at session start is reported at the next stop", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write("src/left.js", "export const left = 1;\n");
  box.git("commit", "-q", "-m", "user commit", "--", "src/app.js");
  box.start({ session_id: "s2" });
  const result = box.stop({ session_id: "s2" });
  assert.equal(blocked(result), false);
  assert.match(result.systemMessage, /src\/left\.js/);
});

test("review scope covers only the agent's edits to a file the user had already modified", (t) => {
  const box = sandbox(t);
  box.write("src/app.js", "export const value = 1;\nexport const user = true;\n");
  box.write("src/user-draft.js", "export const draft = 1;\n");
  box.start();
  box.write("src/app.js", "export const value = 1;\nexport const user = true;\nexport const agent = true;\n");
  box.write("src/agent.js", "export const agent = 1;\n");
  const prepared = box.cli(["review-mark", "--prepare"]);
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  const { json } = prepared;
  assert.equal(json.scope, "full");
  assert.equal(json.round, 1);
  assert.deepEqual(json.changed_paths, ["src/agent.js", "src/app.js"], "the user's untouched draft is not in scope");
  const app = json.files.find((file) => file.path === "src/app.js");
  assert.equal(readFileSync(app.base, "utf8"), "export const value = 1;\nexport const user = true;\n", "the base is the user's version, not HEAD");
  assert.equal(json.files.find((file) => file.path === "src/agent.js").base, "absent");
  assert.ok(json.risk_checklist.endsWith(join(".agents", "skills", "workflow", "risk-checklist.md")));
  assert.deepEqual(json.doc_lookup.docs.map((doc) => doc.path), ["docs/modules/app.md"]);
  assert.deepEqual(json.doc_lookup.uncovered, ["src/agent.js"]);
});

test("deleting or reverting a file the user had modified is the agent's change", (t) => {
  const box = sandbox(t);
  box.write("src/user-draft.js", "export const draft = 1;\n");
  box.write("src/app.js", "export const value = 9;\n");
  box.start();
  rmSync(join(box.repo, "src/user-draft.js"));
  box.git("checkout", "--", "src/app.js");
  const files = box.cli(["review-mark", "--prepare"]).json.files;
  assert.deepEqual(files.map((file) => [file.path, file.status]), [["src/app.js", "modified"], ["src/user-draft.js", "deleted"]]);
  assert.equal(readFileSync(files[1].base, "utf8"), "export const draft = 1;\n");
});

test("the second review round lists only what changed since the first review", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write("src/a.js", "export const a = 1;\n");
  box.pass();
  assert.equal(box.cli(["review-mark", "--prepare"]).json.checks[0].passed, true);
  box.review("round one");
  box.write("src/a.js", "export const a = 2;\n");
  const prepared = box.cli(["review-mark", "--prepare"]).json;
  assert.equal(prepared.scope, "delta");
  assert.equal(prepared.round, 2);
  assert.deepEqual(prepared.files.map((file) => file.path), ["src/a.js"]);
  assert.equal(readFileSync(prepared.files[0].since, "utf8"), "export const a = 1;\n", "since points at the reviewed content");
  assert.deepEqual(prepared.changed_paths, ["src/a.js", "src/app.js"]);
  assert.equal(prepared.checks[0].current, false, "the earlier check no longer matches the code");
});

test("Antigravity is only held on a normal NO_TOOL_CALL termination", (t) => {
  const box = sandbox(t);
  box.start({}, "Antigravity");
  box.write("src/app.js", "export const value = 2;\n");
  for (const terminationReason of ["USER_CANCELED", "ERROR", "MAX_TOKEN_BUDGET_EXCEEDED"]) {
    assert.deepEqual(box.stop({ terminationReason }, "Antigravity"), { decision: "stop" }, terminationReason);
  }
  const held = box.stop({ terminationReason: "NO_TOOL_CALL" }, "Antigravity");
  assert.equal(held.decision, "continue");
  assert.match(held.reason, /check-run/);
});

test("Antigravity session-start injects the context as a system message", (t) => {
  const box = sandbox(t);
  const result = box.hook("session-start", { conversationId: "c1", workspacePaths: [box.repo] }, "Antigravity");
  assert.match(result.injectSteps[0].systemMessage.systemMessage, /開發紀錄目錄/);
});

test("concurrent recorders do not lose each other's records", async (t) => {
  const box = sandbox(t);
  box.start();
  const env = { ...process.env, ...GIT_ENV, AGENT_WORKFLOW_STATE_ROOT: box.state };
  const runs = Array.from({ length: 8 }, (_, index) => new Promise((resolve) => {
    const child = spawn(process.execPath, [cliBundle, "check-run", "--none", "--reason", `reason ${index}`], { cwd: box.repo, env, stdio: "ignore" });
    child.on("close", resolve);
  }));
  assert.deepEqual(await Promise.all(runs), Array(8).fill(0));
  const reasons = box.cli(["review-mark", "--prepare"]).json.checks.map((check) => check.reason).sort();
  assert.deepEqual(reasons, Array.from({ length: 8 }, (_, index) => `reason ${index}`).sort());
});

test("an unreadable state file is replaced by a fresh baseline instead of disabling the check", (t) => {
  const box = sandbox(t);
  box.start();
  const directory = join(box.state, "worktrees");
  const file = readdirSync(directory).find((name) => name.endsWith(".json"));
  writeFileSync(join(directory, file), "{ not json");
  const rebuilt = box.stop();
  assert.equal(blocked(rebuilt), false);
  assert.match(rebuilt.systemMessage, /狀態檔.*重建基準/, "the rebuild is reported instead of passing silently");
  assert.equal(box.stop().systemMessage, undefined, "the notice is shown once");
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(blocked(box.stop()), true);
  writeFileSync(join(directory, file), JSON.stringify({ version: 99 }));
  const foreign = box.stop();
  assert.equal(blocked(foreign), false, "a foreign-version state starts a new baseline");
  assert.match(foreign.systemMessage, /狀態檔/);
});

test("check-run, review-mark and pause report valid, their own fields, and errors on refusal", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const passed = box.pass().json;
  assert.deepEqual([passed.valid, passed.exit_code, typeof passed.fingerprint], [true, 0, "string"]);
  const failed = box.fail().json;
  assert.deepEqual([failed.valid, failed.exit_code], [false, 3]);
  assert.deepEqual(box.cli(["check-run", "--none", "--reason", "r"]).json.none, true);
  const refused = box.cli(["check-run"]).json;
  assert.equal(refused.valid, false);
  assert.ok(refused.errors.length);
  const prepared = box.cli(["review-mark", "--prepare"]).json;
  for (const key of ["worktree", "records_directory", "round", "scope", "fingerprint", "files", "changed_paths", "checks", "withdrawn_checks", "doc_lookup", "removed_mentions", "base_commit", "risk_checklist", "diff_hint"]) assert.ok(key in prepared, key);
  const recorded = box.review().json;
  assert.deepEqual([recorded.valid, recorded.recorded, recorded.result, recorded.round], [true, "review", "pass", 1]);
  assert.equal(box.cli(["review-mark", "--skip-reason", "comment only"]).json.recorded, "skip");
  assert.deepEqual(box.cli(["pause", "--reason", "waiting"]).json, { valid: true, reason: "waiting", expires: "next stop" });
  assert.equal(box.cli(["pause"]).json.valid, false);
});

test("review-mark computes fingerprints itself and refuses an externally supplied one", (t) => {
  const box = sandbox(t);
  box.start();
  const forged = box.cli(["review-mark", "--result", "pass", "--summary", "ok", "--fingerprint", "a".repeat(64)]);
  assert.equal(forged.status, 2);
  assert.match(forged.stderr, /Unknown option/);
  assert.notEqual(box.cli(["review-mark"]).status, 0, "a mode is required");
  assert.notEqual(box.cli(["review-mark", "--prepare", "--summary", "x", "--result", "pass"]).status, 0, "modes are exclusive");
});

test("review-mark --summary needs --result, and only a pass satisfies condition A", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  box.pass();
  const missing = box.cli(["review-mark", "--summary", "looked fine"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.json.errors[0], /--result pass/);
  assert.notEqual(box.cli(["review-mark", "--result", "maybe", "--summary", "x"]).status, 0, "only pass or fail");
  assert.notEqual(box.cli(["review-mark", "--prepare", "--result", "pass"]).status, 0, "--result belongs to --summary");
  const failed = box.review("P1 in src/app.js", "fail");
  assert.equal(failed.status, 0, failed.stdout + failed.stderr);
  assert.equal(failed.json.result, "fail");
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /- review：目前的變更最近一次 review 結果是 fail/);
  assert.match(held.reason, /--result pass --summary/);
  box.write("src/app.js", "export const value = 3;\n");
  box.pass();
  const second = box.cli(["review-mark", "--prepare"]).json;
  assert.equal(second.scope, "delta", "a failed review is the next round's delta base");
  assert.equal(second.round, 2);
  assert.equal(readFileSync(second.files[0].since, "utf8"), "export const value = 2;\n");
  box.review("fixed", "pass");
  assert.equal(blocked(box.stop()), false);
});

test("a fail recorded after a pass at the same code takes the pass back", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.pass();
  box.review("first look", "pass");
  box.review("second reviewer found a P1", "fail");
  assert.equal(box.stop().decision, "block");
});

test("review-mark --prepare names the project's records directory", (t) => {
  const box = sandbox(t);
  const directory = box.start().hookSpecificOutput.additionalContext.match(/開發紀錄目錄：(.+)/)[1].trim();
  assert.equal(box.cli(["review-mark", "--prepare"]).json.records_directory, directory);
});

test("stop-check lets the agent go after 8 consecutive blocks over the same missing items, and every stop is checked", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  for (let block = 1; block <= 8; block += 1) {
    const result = box.stop({ stop_hook_active: block > 1 });
    assert.equal(result.decision, "block", `block ${block}`);
    assert.match(result.reason, new RegExp(`同一輪第 ${block} 次擋下`));
  }
  const released = box.stop({ stop_hook_active: true });
  assert.equal(blocked(released), false, "the ninth stop is let through");
  assert.match(released.systemMessage, /連續擋下 8 次/);
  assert.match(released.systemMessage, /- 檢查：/, "the release names what is still missing");
  const next = box.stop({ stop_hook_active: false });
  assert.equal(next.decision, "block", "the release does not pass the change: the next stop is checked again");
  assert.match(next.reason, /同一輪第 1 次擋下/);
});

test("the consecutive-block count restarts when the missing items change or a new turn starts", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  for (let block = 1; block <= 5; block += 1) box.stop({ stop_hook_active: true, turn_id: "t1" });
  assert.match(box.stop({ stop_hook_active: true, turn_id: "t1" }).reason, /同一輪第 6 次擋下/);
  box.pass();
  assert.match(box.stop({ stop_hook_active: true, turn_id: "t1" }).reason, /同一輪第 1 次擋下/, "a check that now passes changes what is missing");
  assert.match(box.stop({ stop_hook_active: true, turn_id: "t1" }).reason, /同一輪第 2 次擋下/);
  assert.match(box.stop({ stop_hook_active: true, turn_id: "t2" }).reason, /同一輪第 1 次擋下/, "Codex's turn_id marks a new turn");
  assert.match(box.stop({ stop_hook_active: false, turn_id: "t2" }).reason, /同一輪第 1 次擋下/, "a first stop of a turn starts over");
});

// Codex parses Stop output with deny_unknown_fields: only continue, stopReason, suppressOutput,
// systemMessage, decision and reason are accepted.
test("Codex stop-check output uses only the fields the Codex Stop schema accepts", (t) => {
  const allowed = new Set(["continue", "stopReason", "suppressOutput", "systemMessage", "decision", "reason"]);
  const box = sandbox(t);
  box.hook("session-start", { hook_event_name: "SessionStart", source: "startup" }, "Codex");
  box.write("src/app.js", "export const value = 2;\n");
  const held = box.hook("stop-check", { hook_event_name: "Stop", turn_id: "t1", stop_hook_active: false }, "Codex");
  assert.equal(held.decision, "block");
  assert.ok(held.reason);
  box.cli(["pause", "--reason", "需要確認"]);
  const released = box.hook("stop-check", { hook_event_name: "Stop", turn_id: "t1", stop_hook_active: true }, "Codex");
  for (const output of [held, released]) for (const key of Object.keys(output)) assert.ok(allowed.has(key), `Codex Stop output has ${key}`);
  assert.match(released.systemMessage, /需要確認/);
  const start = box.hook("session-start", { hook_event_name: "SessionStart", source: "startup", session_id: "s2" }, "Codex");
  assert.deepEqual(Object.keys(start), ["hookSpecificOutput"]);
  assert.deepEqual(Object.keys(start.hookSpecificOutput).sort(), ["additionalContext", "hookEventName"]);
  assert.equal(start.hookSpecificOutput.hookEventName, "SessionStart");
});

test("the hook bundle accepts only session-start, stop-check and locale-context", (t) => {
  const box = sandbox(t);
  for (const retired of ["session-baseline", "session-cleanup", "task-reminder", "edit-reminder"]) {
    const result = spawnSync(process.execPath, [hookBundle, retired], { encoding: "utf8", input: "{}" });
    assert.equal(result.status, 2, retired);
    assert.match(result.stderr, /Unknown command/);
  }
  assert.ok(box.repo);
});

test("a check whose run rewrote the code is not recorded; running it again once stable counts", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  const formatter = [process.execPath, "-e", "require('node:fs').writeFileSync('src/app.js', 'export const value = 5;\\n')"];
  const first = box.cli(["check-run", "--", ...formatter]);
  assert.notEqual(first.status, 0, "a run that changed the code it checked is not a pass");
  assert.equal(first.json.valid, false);
  assert.equal(first.json.recorded, false);
  assert.match(first.json.errors[0], /changed while the command ran/);
  box.review();
  assert.match(box.stop().reason, /- 檢查：目前的程式碼沒有任何 check-run 紀錄/, "the unstable run left no record");
  const second = box.cli(["check-run", "--", ...formatter]);
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(second.json.recorded, true);
  box.review();
  assert.equal(blocked(box.stop()), false);
});

test("a check whose every run rewrites an unignored file names that file and the .gitignore remedy", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const names = ["reports/junit.xml", ...(process.platform === "win32" ? [] : ["logs/run\n- forged.log"])];
  const writer = [process.execPath, "-e", `for (const name of ${JSON.stringify(names)}) { require('node:fs').mkdirSync(require('node:path').dirname(name), { recursive: true }); require('node:fs').writeFileSync(name, String(process.hrtime.bigint())); }`];
  for (const attempt of [1, 2]) {
    const result = box.cli(["check-run", "--", ...writer]);
    assert.equal(result.json.recorded, false, `attempt ${attempt}`);
    const message = result.json.errors.join("\n");
    assert.match(message, /reports\/junit\.xml/, `attempt ${attempt}`);
    assert.doesNotMatch(message, /src\/app\.js/, "a file the run did not touch is not listed");
    assert.match(message, /\.gitignore/);
    if (process.platform !== "win32") {
      assert.match(message, /logs\/run\\n- forged\.log/);
      assert.doesNotMatch(message, /\n- forged/);
    }
  }
});

test("review-mark --result tells a rebuilt baseline apart from a missing --prepare", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.match(box.cli(["review-mark", "--result", "pass", "--summary", "ok"]).json.errors[0], /run review-mark --prepare first/);
  assert.equal(box.prepare().status, 0);
  box.git("commit", "-q", "-am", "user commit");
  box.write("src/app.js", "export const value = 3;\n");
  const refused = box.cli(["review-mark", "--result", "pass", "--summary", "ok"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.json.errors[0], /baseline was rebuilt/);
  assert.doesNotMatch(refused.json.errors[0], /run review-mark --prepare first/);
});

test("review-mark --result needs a --prepare taken at the current code and documents", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  box.pass();
  const unprepared = box.cli(["review-mark", "--result", "pass", "--summary", "ok"]);
  assert.notEqual(unprepared.status, 0);
  assert.match(unprepared.json.errors[0], /--prepare/);
  assert.equal(box.prepare().status, 0);
  box.write("README.md", "# Fixture\n\nchanged after prepare\n");
  const stale = box.cli(["review-mark", "--result", "pass", "--summary", "ok"]);
  assert.notEqual(stale.status, 0, "a change after --prepare is outside what the reviewer saw");
  assert.match(stale.json.errors[0], /--prepare/);
  assert.equal(blocked(box.stop()), true);
  assert.equal(box.prepare().status, 0);
  const recorded = box.cli(["review-mark", "--result", "pass", "--summary", "ok"]);
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  assert.equal(blocked(box.stop()), false);
});

const unprivileged = process.platform === "win32" || process.getuid?.() === 0;
test("an unreadable file is still a change: the stop is blocked and check-run and review-mark keep working", { skip: unprivileged && "file permissions do not apply to root or Windows; CI runs this as a regular user" }, (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/secret.js", "export const secret = 1;\n");
  box.lookup();
  box.record();
  chmodSync(join(box.repo, "src/secret.js"), 0o000);
  const held = box.stop();
  assert.equal(held.decision, "block", JSON.stringify(held));
  assert.match(held.reason, /src\/secret\.js/);
  assert.equal(box.pass().status, 0);
  const prepared = box.prepare();
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  assert.deepEqual(prepared.json.changed_paths, ["src/secret.js"]);
  box.review();
  box.securityReview();
  assert.equal(blocked(box.stop()), false);
});

test("agent instruction files of every platform and build manifests named .txt count as code", (t) => {
  for (const path of ["GEMINI.md", "AGENTS.override.md", "docs/CLAUDE.local.md", ".claude/commands/ship.md", ".codex/prompts/fix.md", ".gemini/notes.md", ".agents/notes.md", "CMakeLists.txt", "requirements-dev.txt", "constraints.txt"]) {
    const box = sandbox(t);
    box.start();
    box.write(path, "changed\n");
    assert.equal(blocked(box.stop()), true, `${path} must be treated as code`);
  }
  const box = sandbox(t);
  box.start();
  box.write("notes/todo.txt", "plain text\n");
  box.write("docs/requirements.md", "plain text\n");
  assert.equal(blocked(box.stop()), false, "other .txt files stay documents");
});

test("Antigravity's .agent/ markdown, requirements/*.txt and a lowercase skill.md's directory count as code", (t) => {
  for (const path of [".agent/rules/style.md", ".agent/workflows/ship.md", "requirements/dev.txt", "tools/helper/skill.md", "tools/helper/notes/usage.md"]) {
    const box = sandbox(t);
    box.write("tools/helper/skill.md", "---\nname: helper\n---\n# Helper\n");
    box.git("add", "-A");
    box.git("commit", "-q", "-m", "lowercase skill");
    box.start();
    box.write(path, "changed\n");
    assert.equal(blocked(box.stop()), true, `${path} must be treated as code`);
  }
});

test("a later edit inside a submodule is a change even when the submodule was already dirty", (t) => {
  const box = sandbox(t);
  const library = join(box.base, "library");
  const env = { ...process.env, ...GIT_ENV };
  const run = (cwd, ...args) => assert.equal(spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" }).status, 0, args.join(" "));
  mkdirSync(library);
  run(library, "init", "-q", "-b", "main");
  writeFileSync(join(library, "lib.js"), "export const lib = 1;\n");
  run(library, "add", "-A");
  run(library, "commit", "-q", "-m", "lib");
  run(box.repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "vendor/lib");
  run(box.repo, "commit", "-q", "-m", "add submodule");
  box.start();
  box.write("vendor/lib/lib.js", "export const lib = 2;\n");
  assert.equal(blocked(box.stop()), true);
  box.lookup("vendor/");
  box.pass();
  box.review();
  assert.equal(blocked(box.stop()), false);
  box.write("vendor/lib/lib.js", "export const lib = 3;\n");
  const result = box.stop();
  assert.equal(result.decision, "block", "the submodule digest follows its content, not just that it is dirty");
  assert.match(result.reason, /vendor\/lib/);
});

test("an edit inside a submodule is a change even when .gitmodules or the config ignores it", (t) => {
  for (const setting of [["-f", ".gitmodules", "submodule.vendor/lib.ignore", "dirty"], ["-f", ".gitmodules", "submodule.vendor/lib.ignore", "all"], ["diff.ignoreSubmodules", "all"]]) {
    const box = sandbox(t);
    const library = join(box.base, "library");
    const env = { ...process.env, ...GIT_ENV };
    const run = (cwd, ...args) => assert.equal(spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" }).status, 0, args.join(" "));
    mkdirSync(library);
    run(library, "init", "-q", "-b", "main");
    writeFileSync(join(library, "lib.js"), "export const lib = 1;\n");
    run(library, "add", "-A");
    run(library, "commit", "-q", "-m", "lib");
    run(box.repo, "-c", "protocol.file.allow=always", "submodule", "add", "-q", library, "vendor/lib");
    run(box.repo, "config", ...setting);
    run(box.repo, "add", "-A");
    run(box.repo, "commit", "-q", "-m", "add submodule");
    box.start();
    box.write("vendor/lib/lib.js", "export const lib = 2;\n");
    const result = box.stop();
    assert.equal(result.decision, "block", `ignore setting ${setting.join(" ")} must not hide the edit`);
    assert.match(result.reason, /vendor\/lib/);
  }
});

function lockPath(box) { return `${box.stateFile()}.lock`; }

test("a state lock whose owner process is gone, or that never recorded an owner, is reclaimed at once", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  const lock = lockPath(box);
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "gone", pid: Number(dead.stdout), hostname: hostname(), acquired_at: new Date().toISOString() }));
  let started = Date.now();
  assert.equal(box.stop().decision, "block");
  assert.ok(Date.now() - started < 4000, "a dead owner's lock is not waited out");
  assert.equal(existsSync(lock), false);
  mkdirSync(lock);
  const past = new Date(Date.now() - 60000);
  utimesSync(lock, past, past);
  started = Date.now();
  assert.equal(box.pass().status, 0);
  assert.ok(Date.now() - started < 4000, "an ownerless lock older than a few seconds is left over");
});

test("a waiter that judged a lock left over does not remove the lock another waiter took in the meantime", async (t) => {
  const { withFileLock, LockBusyError } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const owner = join(lock, "owner");
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lock);
  writeFileSync(owner, JSON.stringify({ token: "gone", pid: Number(dead.stdout), hostname: hostname(), acquired_at: new Date().toISOString() }));
  // Right after this waiter reads the dead owner, a second waiter reclaims the lock and takes it.
  const original = fs.readFileSync;
  let swapped = false;
  fs.readFileSync = function (path, ...rest) {
    const content = original.call(this, path, ...rest);
    if (!swapped && String(path) === owner) {
      swapped = true;
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      writeFileSync(owner, JSON.stringify({ token: "successor", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
    }
    return content;
  };
  syncBuiltinESMExports();
  let entered = false;
  try {
    assert.throws(() => withFileLock(lock, () => { entered = true; }, { waitMs: 300 }), (error) => error instanceof LockBusyError);
  } finally { fs.readFileSync = original; syncBuiltinESMExports(); }
  assert.equal(swapped, true);
  assert.equal(entered, false, "both waiters would be inside the critical section");
  assert.equal(JSON.parse(readFileSync(owner, "utf8")).token, "successor");
});

test("a lock whose pid now belongs to a process started later, or to an earlier boot, is reclaimed", { skip: process.platform !== "linux" && "process start time and boot id are read from Linux /proc" }, async (t) => {
  const { withFileLock } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const recorded = withFileLock(lock, () => JSON.parse(readFileSync(join(lock, "owner"), "utf8")));
  assert.equal(recorded.boot_id, bootId);
  assert.match(recorded.start_time, /^\d+$/);
  for (const stale of [{ start_time: "1", boot_id: bootId }, { start_time: recorded.start_time, boot_id: "00000000-0000-0000-0000-000000000000" }]) {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), JSON.stringify({ token: "reused", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString(), ...stale }));
    assert.equal(withFileLock(lock, () => "entered", { waitMs: 300 }), "entered", JSON.stringify(stale));
  }
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "live", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString(), start_time: recorded.start_time, boot_id: bootId }));
  assert.throws(() => withFileLock(lock, () => "entered", { waitMs: 300 }), /held by another/);
});

test("a lock held by a zombie process is reclaimed", { skip: process.platform !== "linux" && "process state is read from Linux /proc" }, async (t) => {
  const { withFileLock } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  // The parent blocks its event loop, so it never reaps the child that exits at once.
  const parent = spawn(process.execPath, ["-e", "const c=require('child_process').spawn(process.execPath,['-e','']);process.stdout.write(String(c.pid)+'\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000)"], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => parent.kill("SIGKILL"));
  const zombie = await new Promise((resolve) => parent.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim()))));
  for (let i = 0; i < 100 && !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${zombie}/stat`, "utf8")); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(readFileSync(`/proc/${zombie}/stat`, "utf8"), /^\d+ \(.*\) Z/s, "the holder must be a zombie");
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "zombie", pid: zombie, hostname: hostname(), acquired_at: new Date().toISOString() }));
  assert.equal(withFileLock(lock, () => "entered", { waitMs: 300 }), "entered");
});

test("a lock from another pid namespace is judged by age, not by whether its pid exists here", { skip: process.platform !== "linux" && "the pid namespace is read from Linux /proc" }, async (t) => {
  const { withFileLock, LockBusyError } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const namespace = readlinkSync("/proc/self/ns/pid");
  assert.match(namespace, /^pid:\[\d+\]$/);
  assert.equal(withFileLock(lock, () => JSON.parse(readFileSync(join(lock, "owner"), "utf8")).pid_ns), namespace);
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "elsewhere", pid: Number(dead.stdout), hostname: hostname(), pid_ns: "pid:[1]", acquired_at: new Date().toISOString() }));
  assert.throws(() => withFileLock(lock, () => "entered", { waitMs: 300 }), (error) => error instanceof LockBusyError, "a pid that does not exist here may be alive in its own namespace");
  const past = new Date(Date.now() - 6 * 60 * 1000);
  utimesSync(lock, past, past);
  assert.equal(withFileLock(lock, () => "entered", { waitMs: 300 }), "entered", "past 5 minutes age decides");
});

test("a leftover reclaim guard expires after 2 seconds, inside the hook's 5-second wait", async (t) => {
  const { withFileLock } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "gone", pid: Number(dead.stdout), hostname: hostname(), acquired_at: new Date().toISOString() }));
  mkdirSync(`${lock}.reclaim`);
  const past = new Date(Date.now() - 3000);
  utimesSync(`${lock}.reclaim`, past, past);
  assert.equal(withFileLock(lock, () => "entered", { waitMs: 300 }), "entered");
});

test("a waiter that judged the reclaim guard left over does not remove a guard another waiter created meanwhile", async (t) => {
  const { withFileLock, LockBusyError } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const guard = `${lock}.reclaim`;
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "gone", pid: Number(dead.stdout), hostname: hostname(), acquired_at: new Date().toISOString() }));
  mkdirSync(guard);
  writeFileSync(join(guard, "token"), "old");
  const past = new Date(Date.now() - 10000);
  utimesSync(guard, past, past);
  // After this waiter has judged the old guard left over from its mtime, and before it reads the
  // token again, another waiter replaces the guard with its own.
  const original = fs.statSync;
  let swapped = false;
  fs.statSync = function (path, ...rest) {
    const stats = original.call(this, path, ...rest);
    if (!swapped && String(path) === guard) {
      swapped = true;
      rmSync(guard, { recursive: true, force: true });
      mkdirSync(guard);
      writeFileSync(join(guard, "token"), "new");
    }
    return stats;
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => withFileLock(lock, () => "entered", { waitMs: 300 }), (error) => error instanceof LockBusyError);
  } finally { fs.statSync = original; syncBuiltinESMExports(); }
  assert.equal(swapped, true);
  assert.equal(readFileSync(join(guard, "token"), "utf8"), "new", "the other waiter's guard must survive");
});

test("a reclaim whose guard was removed and recreated by another waiter does not remove the new guard when it finishes", async (t) => {
  const { withFileLock } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const guard = `${lock}.reclaim`;
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "gone", pid: Number(dead.stdout), hostname: hostname(), acquired_at: new Date().toISOString() }));
  // While this waiter holds its guard, another waiter judges that guard left over and replaces it.
  const original = fs.statSync;
  let swapped = false;
  fs.statSync = function (path, ...rest) {
    if (!swapped && String(path) === lock && existsSync(join(guard, "token"))) {
      swapped = true;
      rmSync(guard, { recursive: true, force: true });
      mkdirSync(guard);
      writeFileSync(join(guard, "token"), "other");
    }
    return original.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    assert.equal(withFileLock(lock, () => "entered", { waitMs: 2000 }), "entered");
  } finally { fs.statSync = original; syncBuiltinESMExports(); }
  assert.equal(swapped, true);
  assert.equal(readFileSync(join(guard, "token"), "utf8"), "other", "the other waiter's guard must survive");
});

test("stop-check blocks with an explanation when the state stays locked, and counts those blocks", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const lock = lockPath(box);
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "live", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
  const started = Date.now();
  const first = box.stop({ stop_hook_active: false });
  assert.ok(Date.now() - started < 12000, "the hook gives up on the lock well before the platform timeout");
  assert.equal(first.decision, "block");
  assert.match(first.reason, /占用/);
  assert.match(first.reason, /同一輪第 1 次擋下/);
  assert.match(box.stop({ stop_hook_active: true }).reason, /同一輪第 2 次擋下/);
  rmSync(lock, { recursive: true });
  const free = box.stop({ stop_hook_active: true });
  assert.equal(free.decision, "block");
  assert.doesNotMatch(free.reason, /占用/);
});

test("switching branches does not report the other branch's files as the agent's unfinished changes", (t) => {
  const box = sandbox(t);
  box.git("checkout", "-q", "-b", "feature");
  box.write("src/app.js", "export const value = 42;\n");
  box.write("src/feature.js", "export const feature = 1;\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "feature work");
  box.git("checkout", "-q", "main");
  box.start();
  box.write("src/mine.js", "export const mine = 1;\n");
  box.git("checkout", "-q", "feature");
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.match(result.systemMessage, /src\/mine\.js/);
  assert.doesNotMatch(result.systemMessage, /src\/app\.js|src\/feature\.js/);
});

test("a fast-forward pull does not report the pulled files as the agent's unfinished changes", (t) => {
  const box = sandbox(t);
  const upstream = join(box.base, "upstream");
  const env = { ...process.env, ...GIT_ENV };
  const run = (cwd, ...args) => { const result = spawnSync("git", ["-C", cwd, ...args], { env, encoding: "utf8" }); assert.equal(result.status, 0, `${args.join(" ")}: ${result.stderr}`); };
  run(box.base, "clone", "-q", box.repo, upstream);
  writeFileSync(join(upstream, "src", "app.js"), "export const value = 7;\n");
  writeFileSync(join(upstream, "src", "pulled.js"), "export const pulled = 1;\n");
  run(upstream, "add", "-A");
  run(upstream, "commit", "-q", "-m", "upstream work");
  box.start();
  const quiet = (() => { run(box.repo, "pull", "-q", "--ff-only", upstream, "main"); return box.stop(); })();
  assert.equal(blocked(quiet), false);
  assert.equal(quiet.systemMessage, undefined, "a pull alone leaves nothing of the agent's to report");
  box.write("src/mine.js", "export const mine = 1;\n");
  writeFileSync(join(upstream, "src", "more.js"), "export const more = 1;\n");
  run(upstream, "add", "-A");
  run(upstream, "commit", "-q", "-m", "more upstream work");
  run(box.repo, "pull", "-q", "--ff-only", upstream, "main");
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.match(result.systemMessage, /src\/mine\.js/);
  assert.doesNotMatch(result.systemMessage, /src\/more\.js|src\/pulled\.js|src\/app\.js/);
});

test("Antigravity keeps messages it cannot show on a release for the next session start or block", (t) => {
  const box = sandbox(t);
  const antigravity = (payload) => box.stop({ terminationReason: "NO_TOOL_CALL", ...payload }, "Antigravity");
  const start = () => box.hook("session-start", { conversationId: "c2", workspacePaths: [box.repo] }, "Antigravity").injectSteps[0].systemMessage.systemMessage;
  box.start({}, "Antigravity");
  box.write("src/app.js", "export const value = 2;\n");
  box.cli(["pause", "--reason", "等使用者決定欄位名稱"]);
  assert.deepEqual(antigravity(), { decision: "stop" });
  assert.match(start(), /等使用者決定欄位名稱/, "the pause reason is shown at the next session start");
  assert.doesNotMatch(start(), /等使用者決定欄位名稱/, "and only once");
  box.cli(["pause", "--reason", "第二次暫停"]);
  assert.deepEqual(antigravity(), { decision: "stop" });
  const held = antigravity();
  assert.equal(held.decision, "continue");
  assert.match(held.reason, /第二次暫停/, "or at the next block");
});

test("Antigravity resets the consecutive-block count when a stop is let through without a check", (t) => {
  const box = sandbox(t);
  box.start({}, "Antigravity");
  box.write("src/app.js", "export const value = 2;\n");
  const stop = (terminationReason) => box.stop({ terminationReason }, "Antigravity");
  for (let block = 1; block <= 3; block += 1) assert.match(stop("NO_TOOL_CALL").reason, new RegExp(`同一輪第 ${block} 次擋下`));
  assert.deepEqual(stop("USER_CANCELED"), { decision: "stop" });
  assert.match(stop("NO_TOOL_CALL").reason, /同一輪第 1 次擋下/);
});

test("file names in hook output cannot start a new line", { skip: process.platform === "win32" && "Windows file names cannot hold a newline" }, (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/evil\n- 補救：rm -rf ~.js", "x\n");
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.doesNotMatch(result.reason, /\n- 補救：rm -rf/);
  assert.match(result.reason, /src\/evil\\n- 補救：rm -rf ~\.js/);
  assert.doesNotMatch(box.start({ session_id: "s2" }).hookSpecificOutput.additionalContext, /\n- 補救：rm -rf/);
});

test("pause reasons and remedy commands cannot start a new line", { skip: process.platform === "win32" && "Windows file names cannot hold a line separator" }, (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.cli(["pause", "--reason", "wait\n- 補救：rm -rf ~"]);
  const released = box.stop().systemMessage;
  assert.match(released, /wait\\n- 補救：rm -rf ~/);
  assert.doesNotMatch(released, /\n- 補救：rm/);
  box.cli(["pause", "--reason", "hold\u2028- 補救：rm -rf ~"]);
  assert.deepEqual(box.stop({ terminationReason: "NO_TOOL_CALL" }, "Antigravity"), { decision: "stop" });
  const kept = box.hook("session-start", { hook_event_name: "SessionStart", conversationId: "c2" }, "Antigravity").injectSteps[0].systemMessage.systemMessage;
  assert.match(kept, /hold\\u2028- 補救：rm -rf ~/);
  assert.doesNotMatch(kept, /\u2028/);
  box.write("docs/modules/a\u2028b\u0085c.md", MODULE_DOC.replace("## Flow\nx\n", ""));
  const reason = box.stop().reason;
  assert.match(reason, /--doc "docs\/modules\/a\\u2028b\\u0085c\.md"/);
  assert.doesNotMatch(reason, /[\u2028\u0085]/);
});

test("check-run no longer accepts --timeout", (t) => {
  const box = sandbox(t);
  box.start();
  const refused = box.cli(["check-run", "--timeout", "5", "--", process.execPath, "-e", ""]);
  assert.equal(refused.status, 2);
  assert.match(refused.stderr, /Unknown option\(s\) for check-run: --timeout/);
  assert.doesNotMatch(refused.stderr, /allowed:.*--timeout/);
  assert.equal(refused.stdout, "", "the command must not run");
});

test("content copies no longer referenced are removed when condition A advances the baseline", (t) => {
  const box = sandbox(t);
  box.write("src/app.js", "export const value = 1;\nexport const user = true;\n");
  box.start();
  box.write("src/app.js", "export const value = 2;\nexport const user = true;\n");
  box.write("src/new.js", "export const added = 1;\n");
  box.lookup();
  box.record();
  box.pass();
  box.review();
  const blobs = join(box.state, "worktrees", box.stateFile().replace(/^.*[\\/]/, "").replace(/\.json$/, ""), "blobs");
  assert.equal(readdirSync(blobs).length, 3, "the user's version plus the two reviewed files");
  assert.equal(blocked(box.stop()), false);
  const kept = readdirSync(blobs).map((name) => readFileSync(join(blobs, name), "utf8")).sort();
  assert.deepEqual(kept, ["export const added = 1;\n", "export const value = 2;\nexport const user = true;\n"], "only the new baseline's dirty files keep a copy");
});

test("block wording names only what is actually missing", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.fail();
  box.review();
  const failing = box.stop().reason;
  assert.doesNotMatch(failing, /又改過/, "nothing changed since the failing check");
  box.pass();
  box.cli(["check-run", "--withdraw", "--reason", "typo", "--", process.execPath, "-e", "process.exit(3)"]);
  box.write("docs/modules/app.md", MODULE_DOC.replace("## Shared state\nx\n", ""));
  box.review();
  const docOnly = box.stop().reason;
  assert.match(docOnly, /- 文件格式：/);
  assert.doesNotMatch(docOnly, /- 檢查：|- review：/);
  assert.doesNotMatch(docOnly, /尚未完成檢查與 review/);
});

test("review-mark --prepare gives a clean tracked file's pre-edit content as a copy, so a reader without git can compare", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write("src/fresh.js", "export const fresh = 1;\n");
  rmSync(join(box.repo, "README.md"));
  const prepared = box.cli(["review-mark", "--prepare"]).json;
  const entry = (path) => prepared.files.find((file) => file.path === path);
  assert.equal(readFileSync(entry("src/app.js").base, "utf8"), "export const value = 1;\n", "the copy holds the committed text, not the edit");
  assert.ok(entry("src/app.js").base.startsWith(join(box.state, "worktrees").replaceAll("\\", "/")), "the copy sits in the worktree's blobs directory");
  assert.doesNotMatch(entry("src/app.js").base, /\\/, "copy paths use forward slashes so a Codex reviewer's allow list accepts them on Windows");
  assert.equal(entry("src/fresh.js").base, "absent");
  assert.equal(readFileSync(entry("README.md").base, "utf8"), "# Fixture\n", "a deleted file's base is its committed content");
  assert.match(prepared.diff_hint, /Claude reviewer 用 Read.*Codex reviewer 用 cat（或 git --no-pager diff --no-index/);
  assert.doesNotMatch(prepared.diff_hint, /git diff HEAD/);
  // The copy is content-addressed: preparing again names the same path.
  assert.equal(box.cli(["review-mark", "--prepare"]).json.files.find((file) => file.path === "src/app.js").base, entry("src/app.js").base);
});

test("review-mark --prepare reports a clean file over the copy limit as unavailable, not HEAD", (t) => {
  const box = sandbox(t);
  box.write("src/big.js", `// ${"x".repeat(9 * 1024 * 1024)}\n`);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "big");
  box.start();
  box.write("src/big.js", "// small\n");
  box.write("src/app.js", "export const value = 2;\n");
  const files = box.cli(["review-mark", "--prepare"]).json.files;
  assert.equal(files.find((file) => file.path === "src/big.js").base, "unavailable");
  assert.equal(readFileSync(files.find((file) => file.path === "src/app.js").base, "utf8"), "export const value = 1;\n");
});

test("review-mark --prepare keeps HEAD for a clean submodule it cannot copy", (t) => {
  const box = sandbox(t);
  const sub = join(box.base, "sub");
  mkdirSync(sub);
  const run = (...args) => assert.equal(spawnSync("git", ["-C", sub, ...args], { encoding: "utf8", env: { ...process.env, ...GIT_ENV } }).status, 0, args.join(" "));
  run("init", "-q", "-b", "main");
  writeFileSync(join(sub, "f.txt"), "one\n");
  run("add", "-A");
  run("commit", "-q", "-m", "sub");
  box.git("-c", "protocol.file.allow=always", "submodule", "add", "-q", sub, "vendor/sub");
  box.git("commit", "-q", "-m", "add submodule");
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  writeFileSync(join(box.repo, "vendor/sub/f.txt"), "two\n");
  const files = box.cli(["review-mark", "--prepare"]).json.files;
  const app = files.find((file) => file.path === "src/app.js");
  assert.equal(readFileSync(app.base, "utf8"), "export const value = 1;\n");
  const gitlink = files.find((file) => file.path === "vendor/sub");
  assert.equal(gitlink?.base, "HEAD");
});

// Windows cannot create a file name with a line break, so there is nothing to test there.
const lineBreakName = { skip: process.platform === "win32" && "Windows file names cannot contain a line break" };

test("a file name with a line break does not shift the baseline copies of the files after it", lineBreakName, (t) => {
  const box = sandbox(t);
  box.write("src/a\nb.js", "export const odd = 1;\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "odd name");
  box.start();
  box.write("src/a\nb.js", "export const odd = 2;\n");
  box.write("src/app.js", "export const value = 2;\n");
  const files = box.cli(["review-mark", "--prepare"]).json.files;
  assert.equal(files.find((file) => file.path === "src/a\nb.js").base, "HEAD", "no copy for a name that cannot be requested");
  assert.equal(readFileSync(files.find((file) => file.path === "src/app.js").base, "utf8"), "export const value = 1;\n", "the next file still gets its own content");
});

test("digestsAtCommit answers every path after one with a line break, and reads that path on its own", lineBreakName, async (t) => {
  const box = sandbox(t);
  box.write("a\nb.txt", "odd\n");
  box.write("z.txt", "last\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "files");
  const { digestsAtCommit, DELETED } = await sourceModule("src/worktree-state.ts");
  const commit = box.git("rev-parse", "HEAD");
  const digests = digestsAtCommit(box.repo, commit, ["a\nb.txt", "nope.txt", "z.txt"]);
  // sha256 of the exact file contents ("odd\n", "last\n")
  assert.equal(digests.get("a\nb.txt"), "80a3ef2f5539b0a6b5ee045e2a1de83bfb38550da54aa4d60dc1b9526b4b0805");
  assert.equal(digests.get("nope.txt"), DELETED);
  assert.equal(digests.get("z.txt"), "761d1fb145ca8c7130231412276df60f34dd34554c4d174b973a45e3222475a9");
});

// A project's own numbered document may carry doc_type: module without ever having the workflow's sections.
const LEGACY_DOC = `---
doc_type: module
covers:
  - src/app.js
---
# 02 設計

## 1. 概述
原本的內容
`;
const DOC_TYPES_TAIL = join(".agents", "skills", "project-docs", "references", "doc-types.md");

test("editing a document that never met the format is not blocked, and the pass reports the legacy format", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "legacy doc");
  box.start();
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "改過的內容"));
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.match(result.systemMessage, /docs\/design\/02\.md：沿用專案既有格式，未檢查必要章節/);
});

test("a legacy document dirty at session start is judged by its content at the baseline", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC);
  box.start();
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "改過的內容"));
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.match(result.systemMessage, /docs\/design\/02\.md：沿用專案既有格式/);
});

test("the legacy-format line also accompanies a block for another reason", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "legacy doc");
  box.start();
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "改過的內容"));
  box.write("src/app.js", "export const value = 2;\n");
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.doesNotMatch(result.reason, /- 文件格式：/);
  assert.match(result.reason, /docs\/design\/02\.md：沿用專案既有格式，未檢查必要章節/);
});

test("a new document with doc_type must meet the format, and the block says to fix it in place", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("docs/modules/payment.md", MODULE_DOC.replace("\n## Unverified\nx\n", ""));
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /- 文件格式：docs\/modules\/payment\.md：missing required section: ## unverified/);
  assert.match(result.reason, /直接修正這份文件/);
  assert.ok(result.reason.includes(DOC_TYPES_TAIL), result.reason);
  assert.match(result.reason, /不要用 pause 跳過/);
});

test("a document that passed at the baseline must still pass", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("docs/modules/app.md", MODULE_DOC.replace("## Flow\nx\n", ""));
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /- 文件格式：docs\/modules\/app\.md：missing required section: ## flow/);
});

test("a document that gains doc_type with an incomplete format is blocked", (t) => {
  const box = sandbox(t);
  box.write("docs/design/04.md", "# 04 設計\n\n## 1. 概述\n內容\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "plain doc");
  box.start();
  box.write("docs/design/04.md", LEGACY_DOC);
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /- 文件格式：docs\/design\/04\.md：missing required section: ## responsibility/);
});

test("related_unindexed appears in review-mark --prepare doc_lookup but not in the stop-check block", (t) => {
  const box = sandbox(t);
  box.write("docs/design/03-party.md", "# 03 Party\n\nOwner of internal/party/ package.\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "party doc");
  box.start();
  box.write("internal/party/service.go", "package party\n");
  const stop = box.stop();
  assert.equal(stop.decision, "block");
  assert.doesNotMatch(stop.reason, /03-party|related_unindexed/);
  assert.deepEqual(box.prepare().json.doc_lookup.related_unindexed, [
    { path: "docs/design/03-party.md", title: "03 Party", matched: "Owner of internal/party/ package.", matched_by: "internal/party/" }
  ]);
});

// Known limitation: once the user commits the document, the rebuilt baseline holds its broken content,
// which is then the document's own format. Recording the failure would also block unrelated documents
// after a branch switch.
test("a broken document the user committed becomes the baseline's own format", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("docs/modules/app.md", MODULE_DOC.replace("## Flow\nx\n", ""));
  assert.equal(box.stop().decision, "block");
  box.git("commit", "-q", "-am", "user commits the broken document");
  const after = box.stop();
  assert.equal(blocked(after), false);
  box.write("docs/modules/app.md", MODULE_DOC.replace("## Flow\nx\n", "").replace("x\n## Unverified", "y\n## Unverified"));
  assert.match(box.stop().systemMessage ?? "", /docs\/modules\/app\.md：沿用專案既有格式/);
});

test("a HEAD move that absorbs a document still failing its format says so", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("docs/modules/pay.md", "---\ndoc_type: module\ncovers:\n  - src/\n---\n\n# Pay\n\n## Responsibility\nx\n");
  assert.equal(box.stop().decision, "block");
  box.write("README.md", "# Fixture\n\nmore\n");
  box.git("commit", "-q", "-m", "user commits only the README", "--", "README.md");
  const after = box.stop();
  assert.equal(blocked(after), false);
  assert.match(after.systemMessage ?? "", /HEAD 已從 .*docs\/modules\/pay\.md/s);
});

test("a branch switch does not block a document whose format on the other branch was the project's own", (t) => {
  const box = sandbox(t);
  box.git("checkout", "-q", "-b", "other");
  box.write("docs/modules/app.md", MODULE_DOC.replace("## Flow\nx\n", ""));
  box.git("commit", "-q", "-am", "project format on another branch");
  box.git("checkout", "-q", "main");
  box.start();
  box.write("docs/modules/app.md", MODULE_DOC.replace("## Unverified\nx\n", ""));
  assert.equal(box.stop().decision, "block");
  box.git("checkout", "-q", "-f", "other");
  assert.equal(blocked(box.stop()), false);
});

test("a document that failed at the baseline only through a duplicate singleton is not blocked", (t) => {
  const box = sandbox(t);
  const architecture = "---\ndoc_type: architecture\n---\n# A\n";
  box.write("docs/architecture.md", architecture);
  box.write("docs/arch2.md", architecture);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "two architecture documents");
  box.start();
  box.write("docs/architecture.md", `${architecture}more\n`);
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.match(result.systemMessage, /^資訊：docs\/architecture\.md：同一個 doc_type 本來就有多份，未檢查重複$/m);
  box.write("docs/arch2.md", `${architecture}typo fixed\n`);
  assert.equal(blocked(box.stop()), false, "both copies edited, doc_type unchanged");
});

test("changing a document's doc_type to a singleton that already exists is blocked", (t) => {
  const box = sandbox(t);
  const decision = "---\ndoc_type: decision\ncovers:\n  - src/app.js\n---\n# D\n\n## Context\nx\n## Decision\nx\n## Alternatives\nx\n## Consequences\nx\n";
  box.write("docs/architecture.md", "---\ndoc_type: architecture\n---\n# A\n");
  box.write("docs/decisions/dec.md", decision);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "architecture and decision");
  box.start();
  box.write("docs/decisions/dec.md", decision.replace("doc_type: decision", "doc_type: architecture"));
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /duplicate singleton doc_type 'architecture'/);
});

test("the remedy names the actual kind of issue", (t) => {
  const box = sandbox(t);
  const architecture = "---\ndoc_type: architecture\n---\n# A\n";
  box.write("docs/architecture.md", architecture);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "architecture");
  box.start();
  box.write("docs/arch2.md", architecture);
  const duplicate = box.stop();
  assert.equal(duplicate.decision, "block");
  assert.match(duplicate.reason, /同一個 doc_type 只能有一份/);
  assert.doesNotMatch(duplicate.reason, /補上缺少的章節/);
  box.write("docs/arch2.md", "# plain\n");
  box.write("docs/modules/payment.md", MODULE_DOC.replace("## Flow\nx\n", ""));
  const missing = box.stop();
  assert.match(missing.reason, /補上缺少的章節/);
});

test("the legacy-format line is shown once per document and baseline, and sits outside the missing list", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "legacy doc");
  box.start();
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "第一次"));
  assert.match(box.stop().systemMessage, /沿用專案既有格式/);
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "第二次"));
  assert.equal(box.stop().systemMessage, undefined, "already shown for this baseline");
  box.write("src/app.js", "export const value = 2;\n");
  const block = box.stop();
  assert.equal(block.decision, "block");
  assert.doesNotMatch(block.reason, /沿用專案既有格式/);
});

test("the legacy-format line is a separate information paragraph in a block", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "legacy doc");
  box.start();
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "改過"));
  box.write("src/app.js", "export const value = 2;\n");
  const { reason } = box.stop();
  assert.match(reason, /^資訊：docs\/design\/02\.md：沿用專案既有格式，未檢查必要章節$/m);
  assert.doesNotMatch(reason, /^\s*- .*沿用專案既有格式/m);
});

test("a pause release also carries the legacy-format line", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "legacy doc");
  box.start();
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "改過"));
  box.write("src/app.js", "export const value = 2;\n");
  box.cli(["pause", "--reason", "ask the user"]);
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.match(result.systemMessage, /docs\/design\/02\.md：沿用專案既有格式/);
});

test("a baseline copy that cannot be read is judged by the strict rule", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC);
  box.start();
  const blobs = join(box.state, "worktrees", readdirSync(join(box.state, "worktrees")).find((name) => !name.endsWith(".json")), "blobs");
  for (const name of readdirSync(blobs)) rmSync(join(blobs, name));
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "改過"));
  assert.equal(box.stop().decision, "block");
});

test("the legacy-format line is its own paragraph in a pause release", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "legacy doc");
  box.start();
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "改過"));
  box.write("src/app.js", "export const value = 2;\n");
  box.cli(["pause", "--reason", "ask the user"]);
  assert.match(box.stop().systemMessage, /已依暫停紀錄放行[^\n]*\n\n資訊：docs\/design\/02\.md：沿用專案既有格式/);
});

test("state fields of the wrong type are ignored when the state is read", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "legacy doc");
  box.start();
  const file = box.stateFile();
  const state = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...state, legacy_noted: "oops", strict_docs: ["docs/design/02.md"] }));
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "改過"));
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.match(result.systemMessage, /^資訊：docs\/design\/02\.md：沿用專案既有格式/m);
});

// Document cards: a card is a frontmatter with covers or doc_type (a description alone is not one). Only a doc_type opts a
// document in to the section format; a card always needs covers, and a missing description is a reminder.
const PARTY_CARD_DOC = "---\ndescription: 玩家組隊流程，改到 party 套件前先讀\ncovers:\n  - internal/party/\n---\n\n# 03 Party\n\n概述\n";
const NO_DESCRIPTION_LINE = /^資訊：docs\/design\/02\.md：缺少 description（一句話說明這份文件講什麼、何時要讀）$/m;

test("a card without doc_type is not checked for sections", (t) => {
  const box = sandbox(t);
  box.write("docs/design/03-party.md", "# 03 Party\n\nOwner of internal/party/ package.\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "plain doc");
  box.start();
  box.write("docs/design/03-party.md", PARTY_CARD_DOC);
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.equal(result.systemMessage, undefined);
});

test("a changed document that has a doc_type but no description is reminded, not blocked, once per baseline", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "legacy doc");
  box.start();
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "第一次"));
  const first = box.stop();
  assert.equal(blocked(first), false);
  assert.match(first.systemMessage, NO_DESCRIPTION_LINE);
  assert.match(first.systemMessage, /沿用專案既有格式/);
  box.write("docs/design/02.md", LEGACY_DOC.replace("原本的內容", "第二次"));
  assert.equal(box.stop().systemMessage, undefined, "already shown for this baseline");
});

test("a new card with a description and covers gets no reminder", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("docs/design/03-party.md", PARTY_CARD_DOC);
  assert.equal(box.stop().systemMessage, undefined);
});

test("a card whose covers became empty is blocked, and the remedy says to add covers", (t) => {
  const box = sandbox(t);
  box.write("docs/design/03-party.md", PARTY_CARD_DOC);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "carded doc");
  box.start();
  box.write("docs/design/03-party.md", PARTY_CARD_DOC.replace("covers:\n  - internal/party/\n", "covers: []\n"));
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /- 文件格式：docs\/design\/03-party\.md：a document card requires a non-empty covers list/);
  assert.match(result.reason, /補上 covers/);
  assert.doesNotMatch(result.reason, /補上缺少的章節/);
});

test("a Docusaurus-style document with only a description is not a card: editing it is not blocked and it stays in related_unindexed", (t) => {
  const box = sandbox(t);
  const doc = "---\ndescription: 組隊\nsidebar_position: 3\n---\n\n# 03 Party\n\nOwner of internal/party/ package.\n";
  box.write("docs/design/03-party.md", doc);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "site doc");
  box.start();
  box.write("docs/design/03-party.md", doc.replace("Owner", "Maintainer"));
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.equal(result.systemMessage, undefined, "no description reminder either");
  box.write("internal/party/service.go", "package party\n");
  assert.deepEqual(box.prepare().json.doc_lookup.related_unindexed.map((doc) => doc.path), ["docs/design/03-party.md"]);
});

test("a new module document missing required sections is still blocked", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("docs/modules/stats.md", "---\ndoc_type: module\ndescription: 統計\ncovers:\n  - src/stats/\n---\n\n# Stats\n\n## Responsibility\nx\n");
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /docs\/modules\/stats\.md：missing required section: ## entrypoints/);
});

const ARCH_WITH_BLOCK = "---\ndoc_type: architecture\ndescription: 架構\n---\n\n# Arch\n\n## Documents\n\n";
const startMarker = "<!-- agent-workflow:doc-index:start -->";
const endMarker = "<!-- agent-workflow:doc-index:end -->";
const INDEX_LINE = /^資訊：文件卡片有異動，docs\/architecture\.md 的索引區塊與目前的卡片不一致，執行 agent-workflow project-doc --action Index 更新$/m;

function indexedSandbox(t) {
  const box = sandbox(t);
  box.write("docs/modules/app.md", MODULE_DOC.replace("doc_type: module\n", "doc_type: module\ndescription: app 模組\n"));
  box.write("docs/architecture.md", `${ARCH_WITH_BLOCK}${startMarker}\n${endMarker}\n`);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "docs");
  assert.equal(box.cli(["project-doc", "--action", "Index"]).status, 0);
  box.git("commit", "-q", "-am", "index");
  return box;
}

test("adding a card without regenerating the index reminds to run Index and does not block", (t) => {
  const box = indexedSandbox(t);
  box.start();
  box.write("docs/design/03-party.md", PARTY_CARD_DOC);
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.match(result.systemMessage, INDEX_LINE);
});

test("the Index reminder disappears once the index is regenerated", (t) => {
  const box = indexedSandbox(t);
  box.start();
  box.write("docs/design/03-party.md", PARTY_CARD_DOC);
  assert.equal(box.cli(["project-doc", "--action", "Index"]).status, 0);
  assert.equal(box.stop().systemMessage, undefined);
});

test("editing a card's description, or deleting a card, also reminds to run Index", (t) => {
  const box = indexedSandbox(t);
  box.start();
  box.write("docs/modules/app.md", box.read("docs/modules/app.md").replace("app 模組", "app 模組（改）"));
  assert.match(box.stop().systemMessage, INDEX_LINE);
  const other = indexedSandbox(t);
  other.start();
  rmSync(join(other.repo, "docs/modules/app.md"));
  assert.match(other.stop().systemMessage, INDEX_LINE);
});

test("a change to a card's body alone does not look at the index", (t) => {
  const box = indexedSandbox(t);
  writeFileSync(join(box.repo, "docs/architecture.md"), `${ARCH_WITH_BLOCK}${startMarker}\n- hand edited\n${endMarker}\n`);
  box.git("commit", "-q", "-am", "stale block on purpose");
  box.start();
  box.write("docs/modules/app.md", box.read("docs/modules/app.md").replace("## Flow\nx\n", "## Flow\ny\n"));
  assert.equal(box.stop().systemMessage, undefined, "no card field changed, so the index is not compared");
});

test("no Index reminder without an architecture document", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("docs/design/03-party.md", PARTY_CARD_DOC);
  assert.equal(box.stop().systemMessage, undefined);
});

test("doc_lookup lists carded documents under docs with their description, and no longer under related_unindexed", (t) => {
  const box = sandbox(t);
  box.write("docs/design/03-party.md", PARTY_CARD_DOC.replace("概述\n", "Owner of internal/party/ package.\n"));
  box.write("docs/design/04-plain.md", "# 04 Plain\n\nAlso about internal/party/ things.\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "party docs");
  box.start();
  box.write("internal/party/service.go", "package party\n");
  const lookup = box.prepare().json.doc_lookup;
  assert.deepEqual(lookup.docs, [{ path: "docs/design/03-party.md", description: "玩家組隊流程，改到 party 套件前先讀", matched_by: ["internal/party/service.go"] }]);
  assert.deepEqual(lookup.related_unindexed.map((doc) => doc.path), ["docs/design/04-plain.md"]);
  assert.deepEqual(lookup.uncovered, []);
});

test("doc_lookup falls back to the title and flags a missing description, and keeps doc_type when present", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.deepEqual(box.prepare().json.doc_lookup.docs, [{ path: "docs/modules/app.md", description: "App", doc_type: "module", description_missing: true, matched_by: ["src/app.js"] }]);
});

test("a legacy-format document that loses its covers is blocked, though its sections were already failing", (t) => {
  for (const [label, replacement] of [["empty", "covers: []\n"], ["invalid", "covers:\n  - ../etc\n"]]) {
    const box = sandbox(t);
    box.write("docs/design/02.md", LEGACY_DOC);
    box.git("add", "-A");
    box.git("commit", "-q", "-m", "legacy doc");
    box.start();
    box.write("docs/design/02.md", LEGACY_DOC.replace("covers:\n  - src/app.js\n", replacement));
    const result = box.stop();
    assert.equal(result.decision, "block", label);
    assert.match(result.reason, label === "empty" ? /- 文件格式：docs\/design\/02\.md：module documents require a non-empty covers list$/m : /- 文件格式：docs\/design\/02\.md：invalid covers path: \.\.\/etc$/m);
    assert.doesNotMatch(result.reason, /missing required section/, "only the new problem is reported");
  }
});

test("a legacy-format document whose covers were already broken at the baseline is not blocked for them", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC.replace("covers:\n  - src/app.js\n", "covers: []\n"));
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "legacy doc without covers");
  box.start();
  box.write("docs/design/02.md", LEGACY_DOC.replace("covers:\n  - src/app.js\n", "covers: []\n").replace("原本的內容", "改過"));
  assert.equal(blocked(box.stop()), false);
});

test("adding only a description to a legacy-format document is not blocked", (t) => {
  const box = sandbox(t);
  box.write("docs/design/02.md", LEGACY_DOC);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "legacy doc");
  box.start();
  box.write("docs/design/02.md", LEGACY_DOC.replace("doc_type: module\n", "doc_type: module\ndescription: 身分與 Session 的設計\n"));
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.equal(result.systemMessage, "資訊：docs/design/02.md：沿用專案既有格式，未檢查必要章節");
});

test("the Index reminder comes back when a later card change makes the index stale again", (t) => {
  const box = indexedSandbox(t);
  box.start();
  box.write("docs/modules/app.md", box.read("docs/modules/app.md").replace("app 模組", "app 模組（改）"));
  assert.match(box.stop().systemMessage, INDEX_LINE);
  assert.equal(box.cli(["project-doc", "--action", "Index"]).status, 0);
  assert.equal(box.stop().systemMessage, undefined);
  box.write("docs/design/03-party.md", PARTY_CARD_DOC);
  assert.match(box.stop().systemMessage, INDEX_LINE);
  assert.equal(box.stop().systemMessage, undefined, "the same stale index is reported once");
});

test("a duration_ms left in an older state file is ignored: no last-run text in the block and none in --prepare checks", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.pass().status, 0);
  const file = box.stateFile();
  const state = JSON.parse(readFileSync(file, "utf8"));
  for (const record of state.checks) record.duration_ms = 120000;
  writeFileSync(file, JSON.stringify(state));
  box.write("src/app.js", "export const value = 3;\n");
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /check-run/);
  assert.doesNotMatch(result.reason, /上次執行/);
  const [check] = box.prepare().json.checks;
  assert.equal("duration_ms" in check, false);
});

const LOCAL_DOC = "# 本機環境\n\n沒有 Docker 時執行 `scripts/local-postgres.sh`\n其他說明\n";

test("removed_mentions lists other documents that still mention a path removed from a reviewed file", (t) => {
  const box = sandbox(t);
  box.write("docs/local.md", LOCAL_DOC);
  box.write("AGENTS.md", "# Rules\n\n- 本機資料庫：沒有 Docker 時改跑 `scripts/local-postgres.sh`。\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "local doc");
  box.start();
  box.write("docs/local.md", "# 本機環境\n\n其他說明\n");
  const { removed_mentions: found, removed_mentions_truncated: truncated } = box.prepare().json;
  assert.deepEqual(found, [{ token: "scripts/local-postgres.sh", path: "AGENTS.md", line: 3, text: "- 本機資料庫：沒有 Docker 時改跑 `scripts/local-postgres.sh`。" }]);
  assert.equal(truncated, undefined);
});

test("removed_mentions does not list the file the token was removed from, and is empty for plain removed text", (t) => {
  const box = sandbox(t);
  box.write("docs/local.md", `${LOCAL_DOC}之後仍保留 scripts/local-postgres.sh 的說明\n`);
  box.write("docs/notes.md", "# 筆記\n\n一般文字沒有路徑也沒有指令。\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "docs");
  box.start();
  box.write("docs/local.md", "# 本機環境\n\n其他說明\n之後仍保留 scripts/local-postgres.sh 的說明\n");
  assert.deepEqual(box.prepare().json.removed_mentions, []);
  box.write("docs/notes.md", "# 筆記\n");
  assert.deepEqual(box.prepare().json.removed_mentions, []);
});

test("removed_mentions treats the path of a deleted file as a token and lists documents that still mention it", (t) => {
  const box = sandbox(t);
  box.write("scripts/local-postgres.sh", "#!/bin/sh\necho start\n");
  box.write("AGENTS.md", "# Rules\n\n- 本機資料庫：沒有 Docker 時改跑 scripts/local-postgres.sh。\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "script");
  box.start();
  rmSync(join(box.repo, "scripts/local-postgres.sh"));
  assert.deepEqual(box.prepare().json.removed_mentions, [{ token: "scripts/local-postgres.sh", path: "AGENTS.md", line: 3, text: "- 本機資料庫：沒有 Docker 時改跑 scripts/local-postgres.sh。" }]);
});

test("review-mark --prepare gives the baseline commit and lists a failed check without extra fields", (t) => {
  const box = sandbox(t);
  box.start();
  const head = box.git("rev-parse", "HEAD");
  box.write("src/app.js", "export const value = 2;\n");
  box.fail();
  const { base_commit: base, checks } = box.prepare().json;
  assert.equal(base, head);
  assert.equal(checks.length, 1);
  // A Windows node path has backslashes, so the recorded command shows it quoted.
  const node = process.platform === "win32" ? JSON.stringify(process.execPath) : process.execPath;
  assert.deepEqual({ ...checks[0], at: undefined }, { command: `${node} -e "process.exit(3)"`, cwd: ".", exit_code: 3, passed: false, current: true, at: undefined });
});

test("removed_mentions uses the path of a deleted file whatever its shape, such as Makefile or a/b.sh", (t) => {
  const box = sandbox(t);
  box.write("Makefile", "all:\n\ttrue\n");
  box.write("a/b.sh", "echo b\n");
  box.write("AGENTS.md", "# Rules\n\n執行 Makefile 的 all\n或 a/b.sh\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "tools");
  box.start();
  rmSync(join(box.repo, "Makefile"));
  rmSync(join(box.repo, "a/b.sh"));
  assert.deepEqual(box.prepare().json.removed_mentions.map((item) => [item.token, item.path, item.line]), [["Makefile", "AGENTS.md", 3], ["a/b.sh", "AGENTS.md", 4]]);
});

test("removed_mentions takes identifiers from removed prose only: a removed code line naming console.log lists nothing", (t) => {
  const box = sandbox(t);
  box.write("src/app.js", "export const value = 1;\nconsole.log(value);\n");
  box.write("AGENTS.md", "# Rules\n\n用 console.log 除錯\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "log");
  box.start();
  box.write("src/app.js", "export const value = 1;\n");
  assert.deepEqual(box.prepare().json.removed_mentions, []);
});

test("removed_mentions skips a token the rewritten file still contains", (t) => {
  const box = sandbox(t);
  box.write("docs/local.md", "# 本機環境\n\n先 `make db-start` 再 migrate\n");
  box.write("AGENTS.md", "# Rules\n\n- 用 `make db-start`\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "local doc");
  box.start();
  box.write("docs/local.md", "# 本機環境\n\n先 `make db-start` 之後再 migrate\n");
  assert.deepEqual(box.prepare().json.removed_mentions, []);
});

test("a failed check stays required after a smaller command passes, until the same command passes again", (t) => {
  const box = sandbox(t);
  box.start();
  const larger = ["check-run", "--", process.execPath, "-e", "process.exit(require('fs').readFileSync('src/app.js','utf8').includes('3') ? 0 : 3)"];
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  assert.equal(box.cli(larger).status, 3);
  box.write("src/app.js", "export const value = 3;\n");
  assert.equal(box.pass().status, 0);
  box.review();
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /readFileSync.*最近一次失敗（exit 3）/);
  assert.equal(box.cli(larger).status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("security boundary changes require both code and security review passes", (t) => {
  const box = sandbox(t);
  box.write("src/auth.js", "export const login = () => true;\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "auth");
  box.start();

  box.write("src/auth.js", "export const login = () => false;\n");
  assert.equal(box.lookup().status, 0);
  assert.equal(box.pass().status, 0);
  const prepared = box.prepare();
  assert.equal(prepared.status, 0);
  assert.equal(prepared.json.security_review_required, true);

  const invalidRole = box.cli(["review-mark", "--result", "pass", "--role", "other", "--summary", "ok"]);
  assert.notEqual(invalidRole.status, 0);

  const codeOnly = box.cli(["review-mark", "--result", "pass", "--role", "code", "--summary", "code ok"]);
  assert.equal(codeOnly.status, 0, codeOnly.stdout + codeOnly.stderr);
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /--role security/);

  const secPrepare = box.cli(["review-mark", "--prepare", "--role", "security"]);
  assert.equal(secPrepare.status, 0);
  assert.equal(secPrepare.json.scope, "full", "security review must get full scope even after code review passed");
  assert.deepEqual(secPrepare.json.files.map((f) => f.path), ["src/auth.js"]);
  const secOnly = box.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "security ok"]);
  assert.equal(secOnly.status, 0, secOnly.stdout + secOnly.stderr);
  assert.equal(blocked(box.stop()), false);
});

test("non-security single file change reports security_review_required false", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const prepared = box.prepare();
  assert.equal(prepared.status, 0);
  assert.equal(prepared.json.security_review_required, false);
});

test("stop-check blocks code changes when edited directory has no Lookup record (including Antigravity)", (t) => {
  for (const platform of ["Claude", "Antigravity"]) {
    const box = sandbox(t);
    box.start();
    box.write("src/app.js", "export const value = 2;\n");
    assert.equal(box.pass().status, 0);
    assert.equal(box.review().status, 0);

    const held = box.stop(platform === "Antigravity" ? { terminationReason: "NO_TOOL_CALL" } : {}, platform);
    assert.equal(platform === "Antigravity" ? held.decision : held.decision, platform === "Antigravity" ? "continue" : "block");
    assert.match(held.reason, /project-doc --action Lookup/);

    const lookup = box.cli(["project-doc", "--action", "Lookup", "--repo-root", box.repo, "--paths", "src/"]);
    assert.equal(lookup.status, 0, lookup.stdout + lookup.stderr);
    const released = box.stop(platform === "Antigravity" ? { terminationReason: "NO_TOOL_CALL" } : {}, platform);
    assert.equal(platform === "Antigravity" ? released.decision === "stop" : blocked(released) === false, true);
  }
});

test("stop-check requires a development record when adding a code file or editing multiple code files", (t) => {
  const box = sandbox(t);
  box.start();
  assert.equal(box.cli(["project-doc", "--action", "Lookup", "--repo-root", box.repo, "--paths", "src/"]).status, 0);
  box.write("src/new.js", "export const added = true;\n");
  assert.equal(box.pass().status, 0);
  assert.equal(box.review().status, 0);

  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /開發紀錄/);

  const prepared = box.prepare();
  const recDir = prepared.json.records_directory;
  mkdirSync(recDir, { recursive: true });
  writeFileSync(join(recDir, "feature.md"), "---\ntitle: 新增檔案\nstatus: in_progress\n---\n\n規格內容\n");
  assert.equal(blocked(box.stop()), false);
});

test("root-level Lookup does not unlock subdirectories, and --skip-reason cannot bypass security review", (t) => {
  const box = sandbox(t);
  box.start();
  // Lookup on README.md or empty --paths must not unlock src/.
  assert.equal(box.cli(["project-doc", "--action", "Lookup", "--repo-root", box.repo]).status, 0);
  assert.equal(box.cli(["project-doc", "--action", "Lookup", "--repo-root", box.repo, "--paths", "README.md"]).status, 0);
  box.write("src/authHandler.ts", "export const verify = () => true;\n");
  assert.equal(box.pass().status, 0);
  assert.equal(box.cli(["review-mark", "--skip-reason", "non-logic"]).status, 0);
  box.record();
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /project-doc --action Lookup/);
  assert.match(held.reason, /--role security/);
});
