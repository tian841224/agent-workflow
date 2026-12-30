import assert from "node:assert/strict";
import { mkdirSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { spawnSync } from "node:child_process";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { MODULE_DOC, blocked, lockPath, recordPaths, sandbox } from "./helpers/worktree.mjs";

const committing = (box, command = "git commit -m x", { platform = "Claude", tool = "Bash", input = {}, ...payload } = {}) =>
  box.hook("review-guard", { hook_event_name: "PreToolUse", tool_name: tool, tool_input: { command, ...input }, ...payload }, platform);
const held = (result) => result.hookSpecificOutput?.permissionDecision === "deny";
const reason = (result) => result.hookSpecificOutput?.permissionDecisionReason ?? "";
// A worktree is recorded under its real path, and the temporary directory may be reached through an alias (macOS /var, a
// Windows short name).
const slashed = (path) => realpathSync.native(path).replaceAll("\\", "/");

const changed = (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  return box;
};

test("a commit of code that was neither reviewed nor checked is held, naming what is missing and how to go on", (t) => {
  const box = changed(t);
  for (const platform of ["Claude", "Codex"]) {
    const result = committing(box, "git commit -m x", { platform });
    assert.equal(held(result), true, platform);
    assert.match(reason(result), /分支 main/);
    assert.match(reason(result), /final-check/);
    assert.match(reason(result), /review-mark .*--prepare/);
    assert.match(reason(result), /pause .*--reason/);
  }
});

test("a commit goes through once the review and the final check passed, also when it is split", (t) => {
  const box = changed(t);
  box.write("src/other.js", "export const other = 1;\n");
  box.write("src/third.js", "export const third = 1;\n");
  assert.equal(box.review().status, 0);
  assert.equal(held(committing(box)), true, "the final check is still missing");
  assert.equal(box.pass().status, 0);
  for (const path of ["src/app.js", "src/other.js", "src/third.js"]) {
    assert.equal(held(committing(box)), false, path);
    box.git("add", path);
    box.git("commit", "-q", "-m", path);
  }
  assert.equal(blocked(box.stop()), false);
});

test("a change closed by a self review can be split into commits too", (t) => {
  const small = changed(t);
  small.write("src/other.js", "export const other = 1;\n");
  small.write("src/third.js", "export const third = 1;\n");
  assert.equal(small.cli(["review-mark", "--skip-reason", "小修改"]).status, 0);
  const reviewed = changed(t);
  assert.equal(reviewed.review().status, 0);
  reviewed.write("src/other.test.js", "// test\n");
  reviewed.write("src/third.test.js", "// test\n");
  assert.equal(reviewed.cli(["review-mark", "--skip-reason", "只補測試"]).status, 0);
  for (const [box, paths] of [[small, ["src/app.js", "src/other.js", "src/third.js"]], [reviewed, ["src/other.test.js", "src/third.test.js", "src/app.js"]]]) {
    assert.equal(box.pass().status, 0);
    for (const path of paths) {
      assert.equal(held(committing(box)), false, path);
      box.git("add", path);
      box.git("commit", "-q", "-m", path);
    }
    assert.equal(blocked(box.stop()), false);
  }
});

test("a commit after the turn that finished the change goes through, and one more edit holds it again", (t) => {
  const box = changed(t);
  assert.equal(box.review().status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
  assert.equal(held(committing(box)), false);
  box.write("src/app.js", "export const value = 3;\n");
  assert.equal(held(committing(box)), true);
});

test("a review or a final check still under way does not let a commit through, though it lets the turn end", (t) => {
  const box = changed(t);
  assert.equal(box.prepare().status, 0);
  assert.equal(blocked(box.stop()), false);
  assert.match(reason(committing(box)), /code review 還沒有記錄結果/);
});

test("a recorded pause lets unfinished code be committed until the code changes again", (t) => {
  const box = changed(t);
  assert.equal(box.cli(["pause", "--reason", "使用者要求先 commit 半成品"]).status, 0);
  assert.equal(held(committing(box)), false);
  box.write("src/app.js", "export const value = 3;\n");
  assert.equal(held(committing(box)), true);
  box.write("src/other.js", "export const other = 1;\n");
  assert.equal(box.cli(["pause", "--reason", "分次 commit 半成品"]).status, 0);
  assert.equal(held(committing(box)), false);
  box.git("add", "src/other.js");
  box.git("commit", "-qm", "part");
  assert.equal(held(committing(box)), true, "what is left is a different change, so the pause no longer covers it");
});

test("documents alone, a session that edited nothing and an unknown worktree are not held", (t) => {
  const docs = sandbox(t);
  docs.start();
  docs.write("docs/modules/app.md", `${MODULE_DOC}\n說明\n`);
  assert.equal(held(committing(docs)), false);

  const other = sandbox(t);
  other.start();
  other.hook("lookup-context", { hook_event_name: "PostToolUse", tool_name: "Edit", tool_input: { file_path: join(other.repo, "src/app.js") } });
  other.write("src/app.js", "export const value = 2;\n");
  assert.equal(held(committing(other, "git commit -m x", { session_id: "s2" })), false);
  assert.equal(held(committing(other)), true, "the session that edited is held");
  assert.equal(held(committing(other, "git commit -m x", { session_id: "s2", agent_id: "a1", agent_type: "general-purpose" })), false);

  const unknown = sandbox(t);
  unknown.write("src/app.js", "export const value = 2;\n");
  assert.deepEqual(committing(unknown), {}, "nothing was ever recorded there");
});

test("a commit is recognised in the forms an agent writes it", (t) => {
  const box = changed(t);
  for (const command of [
    "git commit",
    "git add -A && git commit -m 'done'",
    "git add -A; git commit -m done; git status",
    "git status\ngit commit -am x",
    "git -c user.name=x --no-pager commit -m x",
    "GIT_AUTHOR_DATE=2026-01-01 git commit -m x",
    "if git diff --cached --quiet; then echo none; else git commit -m x; fi",
    `git commit -m "$(cat <<'EOF'\nfix: it's "done"\n\nCo-Authored-By: a <a@example.invalid>\nEOF\n)"`,
    "git.exe commit --amend --no-edit",
    "git \\\n  commit -m x"
  ]) assert.equal(held(committing(box, command)), true, command);
  for (const command of [
    "& git commit -m x",
    "git add .; if ($?) { git commit -m x }",
    "$out = git commit -m x 2>&1; $out | Select-Object -Last 3",
    "git commit -m @'\nsubject\n\nbody; it's\n'@",
    "git `\n  commit -m x",
    ...(process.platform === "win32" ? [`git -C "${realpathSync.native(box.repo)}\\" commit -m x`] : [])
  ]) assert.equal(held(committing(box, command, { tool: "PowerShell" })), true, command);
});

test("a command that only mentions a commit is not held", (t) => {
  const box = changed(t);
  for (const command of [
    "git log --grep commit",
    "git show commit",
    "echo git commit",
    "echo 'x; git commit -m y'",
    'grep -rn "git commit" docs',
    "git commit-tree HEAD^{tree}",
    "cat > notes.md <<'EOF'\ngit commit -m x\nEOF",
    "npm run commit",
    "git help commit",
    'out="$(git commit -m x)"'
  ]) assert.equal(held(committing(box, command)), false, command);
  assert.equal(held(committing(box, "Set-Content notes.md @'\ngit commit -m x\n'@", { tool: "PowerShell" })), false);
  assert.equal(held(committing(box, "git commit -m x", { tool: "Write" })), false, "not a shell call");
});

test("the worktree that is committed to is the one judged", (t) => {
  const box = changed(t);
  const tree = join(box.repo, "ignored", "side");
  box.git("worktree", "add", "-q", "-b", "side", tree);
  const start = () => box.hook("session-start", { hook_event_name: "SessionStart", source: "startup", cwd: tree });
  start();
  const path = slashed(tree);
  const ways = [`git -C "${path}" commit -m x`, `cd "${path}" && git commit -m x`, "cd ignored && cd side && git commit -m x", "git -C ignored -C side commit -m x",
    `T="${path}"\ncd "$T" && git commit -m x`, `S=ignored; export T="$S/side"; git -C "\${T}" commit -m x`];
  if (process.platform === "win32") ways.push(`cd "/${path[0].toLowerCase()}${path.slice(2)}" && git commit -m x`);
  for (const command of ways) assert.equal(held(committing(box, command)), false, command);
  const viaPowerShell = `$wt = "${path}"; git -C $wt commit -m x`;
  assert.equal(held(committing(box, viaPowerShell, { tool: "PowerShell" })), false);
  assert.equal(held(committing(box, "git commit -m x", { input: { workdir: path } })), false);
  assert.equal(held(committing(box)), true, "the worktree the hook runs in is still unfinished");
  writeFileSync(join(tree, "src", "app.js"), "export const value = 9;\n");
  assert.match(reason(committing(box, viaPowerShell, { tool: "PowerShell" })), /分支 side/);
  for (const command of ways) {
    const result = committing(box, command);
    assert.equal(held(result), true, command);
    assert.match(reason(result), /分支 side/);
    assert.match(reason(result), /--cwd/, "its records are written from here with --cwd");
  }
});

test("the way out is spelled so that no shell expands the path of the worktree", (t) => {
  const box = changed(t);
  // Single quotes keep `$` and backticks as they are, but cannot hold what a shell reads as a single quote.
  for (const [branch, name, quote] of [["one", "a $(date) `b`", (path) => `'${path}'`], ["two", "it's $5", JSON.stringify], ["three", "it\u2019s $5", JSON.stringify], ["four", "a \u201db\u201d", (path) => `'${path}'`]]) {
    const tree = join(box.repo, "ignored", name);
    box.git("worktree", "add", "-q", "-b", branch, tree);
    box.hook("session-start", { hook_event_name: "SessionStart", source: "startup", cwd: tree });
    writeFileSync(join(tree, "src", "app.js"), "export const value = 9;\n");
    const told = reason(committing(box, "git commit -m x", { input: { workdir: realpathSync.native(tree) } }));
    assert.ok(told.includes(`--cwd ${quote(realpathSync.native(tree))}。`), told);
  }
});

test("a commit in a directory only the shell can work out, or outside any worktree, is not held", (t) => {
  const box = changed(t);
  for (const command of [
    'D=$(mktemp -d); cd "$D" && git init -q && git commit -m x',
    'git -C "$AGENT_WORKFLOW_NO_SUCH_VARIABLE" commit -m x',
    'cd "$(mktemp -d)" && git commit -m x',
    `cd "${box.base.replaceAll("\\", "/")}" && git commit -m x`
  ]) assert.deepEqual(committing(box, command), {}, command);
  for (const command of [
    "$d = (New-Item -ItemType Directory $p).FullName; git init $d; git -C $d commit -m x",
    "Set-Location (Join-Path $env:TEMP repo); git init; git commit -m x"
  ]) assert.deepEqual(committing(box, command, { tool: "PowerShell" }), {}, command);
});

// A hook started without a shell has only what the platform's own process has: on Windows often no HOME, and a PWD that is
// missing or still names the directory that process was started in.
test("$HOME and $PWD are read as the shell will read them, whatever the environment of the hook holds", (t) => {
  const box = changed(t), other = sandbox(t);
  other.start();
  const home = join(realpathSync.native(box.base), "home");
  if (process.platform === "win32") { delete box.env.HOME; box.env.USERPROFILE = home; } else box.env.HOME = home;
  for (const stale of [undefined, slashed(other.repo)]) {
    if (stale) box.env.PWD = stale; else delete box.env.PWD;
    for (const [command, tool] of [
      ['cd "$HOME/../repo" && git commit -m x'], ["git -C ${HOME}/../repo commit -m x"], ['Set-Location "$home/../repo"; git commit -m x', "PowerShell"],
      ['git -C "$PWD" commit -m x'], ['cd src && git -C "$PWD/.." commit -m x'], ["git -C $pwd commit -m x", "PowerShell"]
    ]) assert.equal(held(committing(box, command, { tool })), true, `${command} (PWD ${stale})`);
  }
  box.env.PWD = slashed(box.repo);
  for (const command of [
    `cd "${slashed(other.repo)}" && git -C "$PWD" commit -m x`, `PWD="${slashed(other.repo)}"; git -C "$PWD" commit -m x`, `HOME="${slashed(other.base)}"; cd "$HOME/repo" && git commit -m x`,
    'cd "$(mktemp -d)" && git -C "$PWD" commit -m x'
  ]) assert.equal(held(committing(box, command)), false, command);
});

test("PowerShell variables set in the command are read back in any case, and $env:HOME is not $HOME", (t) => {
  const box = changed(t), other = sandbox(t);
  other.start();
  const mine = slashed(box.repo), home = slashed(box.base), elsewhere = slashed(other.base);
  for (const [command, expected] of [
    [`$env:HOME = '${home}'; Set-Location "$env:HOME/repo"; git commit -m x`, true], [`$env:HOME='${home}'; git -C "\${Env:Home}/repo" commit -m x`, true],
    [`$Repo = '${mine}'; git -C $repo commit -m x`, true], [`$pwd = '${mine}'; git -C $PWD commit -m x`, true],
    [`$env:HOME = '${elsewhere}'; Set-Location "$env:HOME/repo"; git commit -m x`, false], [`$env:Target = '${mine}'; git -C $target commit -m x`, false]
  ]) assert.equal(held(committing(box, command, { tool: "PowerShell", cwd: other.repo })), expected, command);
});

test("a HOME the environment does hold is the one that counts", (t) => {
  const box = changed(t);
  box.env.HOME = join(realpathSync.native(box.base), "elsewhere", "home");
  assert.equal(held(committing(box, 'cd "$HOME/../../repo" && git commit -m x')), true);
  assert.equal(held(committing(box, 'cd "$HOME/../repo" && git commit -m x')), false);
});

test("a directory left again does not decide which worktree is judged", (t) => {
  const box = changed(t);
  const outside = box.base.replaceAll("\\", "/");
  for (const command of [
    `(cd "${outside}" && ls) && git commit -m x`,
    `root=$(cd "${outside}" && pwd); git commit -m x`,
    `pushd "${outside}" && ls && popd && git commit -m x`
  ]) assert.equal(held(committing(box, command)), true, command);
  assert.equal(held(committing(box, `Push-Location "${outside}"; ls; Pop-Location; git commit -m x`, { tool: "PowerShell" })), true);
  assert.equal(held(committing(box, `(cd "${outside}" && git commit -m x)`)), false);
  assert.deepEqual(committing(box, "cd - && git commit -m x"), {}, "where that goes is not known");
});

test("only a recorded worktree is looked into: the hook runs before the user approves the command", (t) => {
  const box = changed(t);
  const outside = join(box.base, "elsewhere");
  mkdirSync(outside);
  const opened = recordPaths(box);
  const network = ["//host.invalid/share", "\\\\host.invalid\\share", "\\??\\UNC\\host.invalid\\share", "//$USERNAME.host.invalid/share"];
  for (const path of [...network, slashed(outside)]) {
    for (const command of [`git -C '${path}' commit -m x`, `git -C "${path}" commit -m x`, `cd "${path}" && git commit -m x`, `P="${path}"; git -C "$P" commit -m x`]) {
      assert.deepEqual(committing(box, command), {}, command);
    }
  }
  for (const input of [{ workdir: network[0] }, { workdir: network[1] }, { cwd: network[0] }, { workdir: outside }]) {
    assert.deepEqual(committing(box, "git commit -m x", { platform: "Codex", input }), {}, JSON.stringify(input));
    assert.equal(held(committing(box, `git -C "${slashed(box.repo)}" commit -m x`, { platform: "Codex", input })), true, "the worktree is named outright");
  }
  const paths = opened();
  assert.ok(paths.some(({ path }) => /repo/.test(path)), "the recorder is in place");
  // The directory a shell tool names is also looked at to attribute edits, which may open a local one. Outside Windows all of
  // these are local.
  const unwanted = ({ call, path }) => call === "git" ? /host\.invalid|elsewhere/.test(path) : process.platform === "win32" && /host\.invalid/.test(path);
  assert.deepEqual(paths.filter(unwanted), []);
});

test("a directory below a recorded worktree is judged with it, unless a link or a repository of its own stands between", (t) => {
  const box = changed(t);
  assert.equal(held(committing(box, "cd src && git commit -m x")), true);
  box.write("ignored/nested/file.txt", "x\n");
  assert.equal(held(committing(box, "cd ignored/nested && git commit -m x")), true);
  box.git("init", "-q", "ignored/nested");
  assert.deepEqual(committing(box, "cd ignored/nested && git commit -m x"), {}, "a repository of its own");
  box.write("ignored/odd/file.txt", "x\n");
  symlinkSync(join(box.base, "nowhere"), join(box.repo, "ignored", "odd", ".git"), "junction");
  assert.deepEqual(committing(box, "cd ignored/odd && git commit -m x"), {}, "a .git that is a link counts as one, wherever it leads");
  assert.deepEqual(committing(box, "mkdir ignored/new && cd ignored/new && git init -q && git commit -m x"), {}, "not there yet");
  const link = join(box.repo, "ignored", "link");
  symlinkSync(join(box.repo, "src"), link, "junction");
  assert.deepEqual(committing(box, "cd ignored/link && git commit -m x"), {}, "where a link leads is not followed");
  const alias = join(box.base, "alias");
  symlinkSync(box.repo, alias, "junction");
  assert.deepEqual(committing(box, `git -C "${slashed(box.base)}/alias" commit -m x`), {}, "recorded under its real path only");
  assert.deepEqual(committing(box, "git commit -m x", { platform: "Codex", input: { workdir: `${slashed(box.base)}/alias` } }), {}, "also when the tool names it");
  assert.equal(held(committing(box, "git commit -m x", { cwd: alias })), true, "the directory the session runs in is resolved");
});

test("the commit that concludes a merge is not held", (t) => {
  const box = sandbox(t);
  box.git("checkout", "-q", "-b", "side");
  box.write("src/app.js", "export const value = 2;\n");
  box.git("commit", "-qam", "side");
  box.git("checkout", "-q", "main");
  box.write("src/other.js", "export const other = 1;\n");
  box.git("add", "-A");
  box.git("commit", "-qm", "main");
  box.start();
  box.git("merge", "-q", "--no-ff", "--no-commit", "side");
  assert.equal(held(committing(box)), false);
  box.git("merge", "--abort");
  box.git("merge", "-q", "--squash", "side");
  assert.equal(held(committing(box)), false, "squashed");
  box.git("reset", "-q", "--hard");
  for (const command of ["cherry-pick", "revert"]) {
    box.write("src/app.js", `export const value = "${command}";\n`);
    box.git("commit", "-qam", command);
    const target = command === "revert" ? box.git("rev-parse", "HEAD~1") : box.git("rev-parse", "side");
    spawnSync("git", ["-C", box.repo, command, "--no-edit", target], { env: box.env });
    box.write("src/app.js", "export const value = 4;\n");
    assert.equal(held(committing(box)), false, command);
    box.git(command, "--abort");
  }
});

test("a damaged state holds the commit as it holds the stop", (t) => {
  const box = changed(t);
  writeFileSync(box.stateFile(), "{broken");
  assert.match(reason(committing(box)), /基準遺失/);
});

test("a commit goes through when the check itself fails, and the cause is shown", (t) => {
  const box = changed(t);
  mkdirSync(lockPath(box));
  writeFileSync(join(lockPath(box), "owner"), JSON.stringify({ token: "live", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
  for (const platform of ["Claude", "Codex"]) {
    const result = committing(box, "git commit -m x", { platform });
    assert.equal(held(result), false, platform);
    assert.match(result.systemMessage ?? "", /commit 前檢查無法判斷，已放行：.*占用/, platform);
  }
});

test("a held commit leaves the records as they are, and the edits of the shell command are still tracked", (t) => {
  const box = sandbox(t);
  box.start();
  committing(box, "node build.js && git commit -m x");
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(held(committing(box)), true);
  assert.equal(held(committing(box, "git commit -m x", { session_id: "s2" })), false, "the first session was recorded as the editor");
});
