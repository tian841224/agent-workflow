import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { blocked, GIT_ENV, lockPath, sandbox } from "./helpers/worktree.mjs";

// Which files count as a change, and the baseline they are compared with: a missing or damaged one, a HEAD move,
// and what a session inherits.

test("missing SessionStart blocks dirty code until a new session, with a pause and no ownership guess", (t) => {
  const box = sandbox(t);
  box.write("src/unknown.js", "unknown\n");
  box.write("notes.md", "docs\n");
  const first = box.stop({}, "Codex");
  assert.equal(first.decision, "block");
  assert.match(first.reason, /基準遺失.*src\/unknown\.js/);
  assert.doesNotMatch(first.reason, /notes\.md|review-mark|final-check/);
  assert.match(first.reason, /pause/);
  box.start({ source: "compact" });
  assert.equal(box.stop({ terminationReason: "NO_TOOL_CALL" }, "Antigravity").decision, "continue");
  assert.equal(box.cli(["pause", "--reason", "確認異動範圍"]).status, 0);
  assert.match(box.stop().systemMessage, /確認異動範圍/);
  box.write("src/unknown.js", "unknown, edited again\n");
  assert.equal(blocked(box.stop()), true, "the edit ended the pause");
  box.write("src/unknown.js", "unknown\n");
  assert.equal(blocked(box.stop()), true);
  assert.match(box.start().hookSpecificOutput.additionalContext, /基準遺失.*src\/unknown\.js/);
  assert.equal(blocked(box.stop()), false);
});

test("missing SessionStart is remembered when a CLI command created the state, and later edits stay in scope", (t) => {
  const box = sandbox(t);
  box.write("src/unknown.js", "unknown\n");
  box.prepare();
  assert.equal(blocked(box.stop()), true);
  box.write("src/later.js", "new\n");
  assert.match(box.start().hookSpecificOutput.additionalContext, /基準遺失/);
  assert.deepEqual(box.filesOf(box.prepare()).map((item) => item.path), ["src/later.js"]);
  const released = box.stop();
  assert.equal(blocked(released), false, "a prepared review for the remaining scope counts as in progress");
  assert.match(released.systemMessage, /review 進行中/);
});

test("missing SessionStart allows docs alone and respects the consecutive block limit for unconfirmed code", (t) => {
  const box = sandbox(t);
  box.write("notes.md", "docs\n");
  assert.equal(blocked(box.stop()), false);
  const dirty = sandbox(t);
  dirty.write("src/app.js", "new\n");
  for (let index = 1; index <= 5; index++) {
    const held = dirty.stop();
    assert.equal(held.decision, "block");
    if (index === 5) assert.match(held.reason, /轉人工處理/);
  }
  const report = dirty.stop();
  assert.equal(blocked(report), false);
  assert.match(report.systemMessage, /基準遺失/);
  assert.match(dirty.stop().reason, /連續第 1 次擋下/);
});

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
  assert.match(result.reason, /final-check/);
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

const unprivileged = process.platform === "win32" || process.getuid?.() === 0;
test("an unreadable file is still a change: the stop is blocked and final-check and review-mark keep working", { skip: unprivileged && "file permissions do not apply to root or Windows; CI runs this as a regular user" }, (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/secret.js", "export const secret = 1;\n");
  box.lookup();
  chmodSync(join(box.repo, "src/secret.js"), 0o000);
  const held = box.stop();
  assert.equal(held.decision, "block", JSON.stringify(held));
  assert.match(held.reason, /src\/secret\.js/);
  const prepared = box.prepare();
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  assert.match(prepared.json.briefs[0].text, /- src\/secret\.js（code，added）/);
  box.review();
  assert.equal(box.pass().status, 0);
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
  box.review();
  box.pass();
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

test("a corrupt state under a persistent lock still reaches the fifth busy block", (t) => {
  const box = sandbox(t);
  box.start();
  const file = box.stateFile();
  const lock = lockPath(box);
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "live", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
  writeFileSync(file, "{");
  for (let n = 1; n <= 4; n++) assert.match(box.stop().reason, new RegExp(`連續第 ${n} 次擋下`));
  assert.match(box.stop().reason, /轉人工處理/);
  assert.match(box.stop().systemMessage, /未完成/);
  assert.equal(readFileSync(file, "utf8"), "{");
});

test("switching branches does not count the other branch's files, and the agent's unreviewed file carried over stays tracked", (t) => {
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
  assert.equal(result.decision, "block", "the agent's file is still unreviewed after the switch");
  assert.match(result.reason, /src\/mine\.js/);
  assert.doesNotMatch(result.reason, /src\/app\.js|src\/feature\.js/);
});
test("a fast-forward pull does not count the pulled files as the agent's changes, and the agent's own unreviewed file stays tracked", (t) => {
  const box = sandbox(t);
  const upstream = join(box.base, "upstream");
  const env = box.env;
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
  assert.equal(result.decision, "block", "the agent's unreviewed file is still tracked after the pull");
  assert.match(result.reason, /src\/mine\.js/);
  assert.doesNotMatch(result.reason, /src\/more\.js|src\/pulled\.js|src\/app\.js/);
});

test("content copies no longer referenced are removed when condition A advances the baseline", (t) => {
  const box = sandbox(t);
  box.write("src/app.js", "export const value = 1;\nexport const user = true;\n");
  box.start();
  box.write("src/app.js", "export const value = 2;\nexport const user = true;\n");
  box.write("src/new.js", "export const added = 1;\n");
  box.lookup();
  box.review();
  box.pass();
  const blobs = join(box.state, "worktrees", box.stateFile().replace(/^.*[\\/]/, "").replace(/\.json$/, ""), "blobs");
  assert.equal(readdirSync(blobs).length, 3, "the user's version plus the two reviewed files");
  assert.equal(blocked(box.stop()), false);
  const kept = readdirSync(blobs).map((name) => readFileSync(join(blobs, name), "utf8")).sort();
  assert.deepEqual(kept, ["export const added = 1;\n", "export const value = 2;\nexport const user = true;\n"], "only the new baseline's dirty files keep a copy");
});

test("a state file written by an earlier version, with fields of the removed mechanisms, is read without error", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.prepare().status, 0);
  const file = box.stateFile();
  const state = JSON.parse(readFileSync(file, "utf8"));
  // The shapes an earlier version wrote: coverage-era briefs and reports, a final-check record with the removed lists,
  // review records with findings and report sources, and fields no version reads any more.
  state.prepared.roles = { code: { context: { role: "code" }, items: [{ id: "H1", kind: "H", path: "src/app.js", detail: "x" }], parts: [{ id: "x-code-1/1", items: ["H1"], text: "old brief" }], dispatched: [], reports: [] } };
  state.final_check = { fingerprint: "f".repeat(64), passed: true, commands: [{ command: "node check.js", exit_code: 0 }], ci_only_files: [], unverified_build_files: ["Makefile"], untested_files: ["a.txt"], at: "2026-01-01T00:00:00.000Z" };
  state.reviews = [{ kind: "review", result: "fail", role: "code", summary: "old", fingerprint: "e".repeat(64), file_digests: {}, findings: [{ id: "F1", level: "P2", text: "x" }], report_sources: ["hook"], at: "2026-01-01T00:00:00.000Z" }];
  state.legacy_noted = "oops";
  state.strict_docs = ["docs/design/02.md"];
  writeFileSync(file, JSON.stringify(state));
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /- 檢查：目前的程式碼沒有通過的 final-check 紀錄/);
  assert.match(held.reason, /補救：agent-workflow review-mark --prepare（規格有改才加 --spec <完整規格>，更新 UI 驗證紀錄也算）/);
  const dispatch = box.hook("review-guard", { hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: "code-reviewer", prompt: "x" } });
  assert.equal(dispatch.hookSpecificOutput.permissionDecision, "deny", "an old-shape brief is not handed to a reviewer");
  assert.match(dispatch.hookSpecificOutput.permissionDecisionReason, /--prepare/);
  box.hook("security-boundary", { hook_event_name: "PostToolUse", tool_name: "Agent", tool_input: { subagent_type: "code-reviewer", prompt: "old brief" }, tool_response: { content: [{ type: "text", text: "資安邊界：是，x" }] } });
  assert.equal(box.review().status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
  const after = JSON.parse(readFileSync(box.stateFile(), "utf8"));
  assert.equal(after.legacy_noted, undefined);
  assert.equal(after.strict_docs, undefined);
});

test("passing condition A advances the baseline so later rounds in the same session start clean", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review().status, 0);
  assert.equal(box.pass().status, 0);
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
  const resumed = box.start({ session_id: "s2", source: "startup" });
  assert.match(resumed.hookSpecificOutput.additionalContext, /沿用先前的基準：src\/app\.js/);
  assert.equal(blocked(box.stop({ session_id: "s2" })), true, "the earlier session's unfinished change must still be enforced");
  assert.equal(box.review().status, 0);
  assert.equal(box.pass().status, 0);
  const finished = box.start({ session_id: "s3", source: "resume" });
  assert.deepEqual(finished, {}, "a passed change leaves nothing to report");
  box.write("src/third.js", "export const third = 3;\n");
  const result = box.stop({ session_id: "s3" });
  assert.equal(result.decision, "block");
  assert.doesNotMatch(result.reason, /src\/app\.js/, "a passed change becomes part of the next session's baseline");
});

test("a HEAD move over changes that already passed produces no notice, even when only part of them was committed", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write("src/other.js", "export const other = 1;\n");
  box.review();
  box.pass();
  box.git("commit", "-q", "-m", "commit part of the reviewed work", "--", "src/app.js");
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.equal(result.systemMessage, undefined);
  assert.equal(blocked(box.stop()), false, "the uncommitted reviewed file is part of the new baseline");
});
test("a HEAD move keeps tracking the unpassed changes still in the worktree and reports, once, the ones that were committed", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write("src/left.js", "export const left = 1;\n");
  // A committed path is reported only when a review record names it.
  box.review("[High] left open", "fail");
  box.git("add", "src/app.js");
  box.git("commit", "-q", "-m", "user commit");
  const first = box.stop();
  assert.equal(first.decision, "block", "the uncommitted unreviewed file is still the agent's change");
  assert.match(first.reason, /相對基準改了程式（程式 1 個、文件 0 個：src\/left\.js）/);
  assert.match(first.reason, /HEAD 已從 .* 移動到/);
  assert.match(first.reason, /已被 commit.*src\/app\.js/);
  assert.doesNotMatch(first.reason, /已被 commit[^\n]*src\/left\.js/, "a file still tracked is not reported as dropped");
  assert.doesNotMatch(box.stop().reason, /HEAD 已從/, "the notice is shown once");
});
test("a HEAD move seen at session start keeps the unreviewed file in the worktree tracked", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write("src/left.js", "export const left = 1;\n");
  box.git("commit", "-q", "-m", "user commit", "--", "src/app.js");
  box.start({ session_id: "s2" });
  const result = box.stop({ session_id: "s2" });
  assert.equal(result.decision, "block");
  assert.match(result.reason, /src\/left\.js/);
});

test("a file the agent adds after the user's commit, before any hook saw the commit, is still the agent's change", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("README.md", "# Fixture\n\nuser notes\n");
  box.git("commit", "-q", "-am", "user commit between turns");
  box.write("src/new.js", "export const added = 1;\n");
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /src\/new\.js/);
});

test("an edit after a commit in the same turn is reviewed against the new HEAD", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  assert.equal(box.pass().status, 0);
  box.git("commit", "-q", "-am", "reviewed work");
  box.write("src/app.js", "export const value = 3;\n");
  const prepared = box.prepare();
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  const files = box.filesOf(prepared);
  assert.deepEqual(files.map((file) => [file.path, file.status]), [["src/app.js", "modified"]]);
  assert.equal(readFileSync(files[0].base, "utf8"), "export const value = 2;\n", "the comparison point is the committed version");
  assert.equal(box.cli(["review-mark", "--result", "pass", "--summary", "ok", "--security-boundary", "no"]).status, 0);
  assert.equal(box.stop().decision, "block", "the final check before the commit does not cover the new edit");
});

test("a file the user had modified before the session and did not touch again stays part of the baseline across a commit", (t) => {
  const box = sandbox(t);
  box.write("src/draft.js", "export const draft = 1;\n");
  box.start();
  box.write("README.md", "# Fixture\n\nuser notes\n");
  box.git("commit", "-q", "-m", "user commit", "--", "README.md");
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.doesNotMatch(JSON.stringify(result), /src\/draft\.js/);
});

test("deleting or reverting a file the user had modified is the agent's change", (t) => {
  const box = sandbox(t);
  box.write("src/user-draft.js", "export const draft = 1;\n");
  box.write("src/app.js", "export const value = 9;\n");
  box.start();
  rmSync(join(box.repo, "src/user-draft.js"));
  box.git("checkout", "--", "src/app.js");
  const files = box.filesOf(box.prepare());
  assert.deepEqual(files.map((file) => [file.path, file.status]), [["src/app.js", "modified"], ["src/user-draft.js", "deleted"]]);
  assert.equal(readFileSync(files[1].base, "utf8"), "export const draft = 1;\n");
});

test("malformed unconfirmed paths do not let dirty code pass Stop", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "changed\n");
  for (const invalid of ["not an array", [null]]) {
    const state = JSON.parse(readFileSync(box.stateFile(), "utf8"));
    writeFileSync(box.stateFile(), JSON.stringify({ ...state, unconfirmed_paths: invalid }));
    const result = box.stop();
    assert.equal(blocked(result), true);
    assert.match(result.reason, /基準遺失/);
    assert.match(result.reason, /unconfirmed_paths/);
    assert.equal(blocked(box.stop()), true);
  }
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
  assert.equal(blocked(foreign), true, "a foreign-version state cannot establish a trusted baseline for dirty code at Stop");
  assert.match(foreign.reason, /狀態檔/);
  assert.match(foreign.reason, /基準遺失/);
});
