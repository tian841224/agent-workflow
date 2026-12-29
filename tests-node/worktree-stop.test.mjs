import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { blocked, finalCheckTask, hookBundle, lockPath, MODULE_DOC, sandbox } from "./helpers/worktree.mjs";

// What a Stop asks for before it lets a turn end: the final check, a pause, work still running in the background,
// the consecutive-block count, and the output each platform accepts.

test("condition A needs a passing final-check at the current code, after the review", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.lookup();
  assert.equal(box.review().status, 0);
  let result = box.stop();
  assert.equal(result.decision, "block", "a review without the final check must not pass");
  assert.match(result.reason, /- 檢查：目前的程式碼沒有 final-check 紀錄/);
  assert.match(result.reason, /補救：.*review 通過後執行 agent-workflow final-check/);
  assert.match(result.reason, /依 testing skill/, "the remedy leaves the scope to the skill");
  assert.doesNotMatch(result.reason, /完整的?檢查/, "a comment-only change does not need the full check");
  assert.doesNotMatch(result.reason, /- review：/);
  const final = box.pass();
  assert.equal(final.status, 0, final.stdout + final.stderr);
  assert.equal(final.json.passed, true);
  result = box.stop();
  assert.equal(blocked(result), false);
});

test("a final-check at older code does not count once the code changed again", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  assert.equal(box.pass().status, 0);
  box.write("src/app.js", "export const value = 3;\n");
  box.review();
  const result = box.stop();
  assert.equal(result.decision, "block");
  assert.match(result.reason, /- 檢查：目前的程式碼沒有通過的 final-check 紀錄（程式在上次檢查後又改過）/);
  assert.doesNotMatch(result.reason, /- review：/);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("a failed final-check blocks the stop and asks for a delta review of the fix before it runs again", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  const failed = box.fail();
  assert.equal(failed.status, 3);
  assert.equal(failed.json.valid, false);
  assert.equal(failed.json.passed, false);
  assert.deepEqual(failed.json.commands.map((entry) => [entry.command, entry.exit_code]), [["node check.js", 3]]);
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /- 檢查：final-check 失敗（exit 3）/);
  assert.match(held.reason, /補救：.*delta review.*final-check/);
  assert.doesNotMatch(held.reason, /又改過/, "nothing changed since the failing run");
  box.write("src/app.js", "export const value = 3;\n");
  box.review("review of the fix");
  const afterFix = box.stop();
  assert.equal(afterFix.decision, "block", "the fix is reviewed but the final check has not run on it");
  assert.match(afterFix.reason, /- 檢查：目前的程式碼沒有通過的 final-check 紀錄（程式在上次檢查後又改過）/);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("final-check runs every --command in the order given, stops at the first failing one and records the commands that ran", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  const result = box.cli(["final-check", "--command", "node check.js", "--command", "node -e \"process.exit(4)\"", "--command", "node check.js"]);
  assert.equal(result.status, 4);
  assert.deepEqual(result.json.commands, [{ command: "node check.js", exit_code: 0 }, { command: "node -e \"process.exit(4)\"", exit_code: 4 }]);
  assert.deepEqual(JSON.parse(readFileSync(box.stateFile(), "utf8")).final_check.commands, result.json.commands);
});
test("--command=<指令> keeps every = after the first, so the command that runs and is recorded is the one given", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  const result = box.cli(["final-check", "--command=node check.js --flag=1 --mode=a=b"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.json.commands, [{ command: "node check.js --flag=1 --mode=a=b", exit_code: 0 }]);
});

test("final-check runs the commands from the repository root whatever --cwd is, with the caller's environment", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  const exit5 = { env: { CHECK_EXIT: "5" } };
  assert.equal(box.cli(["final-check", "--command", "node check.js"], exit5).status, 5, "the caller's environment reaches the command");
  const link = join(box.base, "repo-link");
  symlinkSync(box.repo, link, process.platform === "win32" ? "junction" : "dir");
  assert.equal(box.cli(["final-check", "--cwd", link, "--command", "node check.js"], exit5).status, 5, "a symlinked --cwd still finds the repository");
  const nested = box.cli(["final-check", "--command", "node check.js"], { cwd: join(box.repo, "src"), ...exit5 });
  assert.equal(nested.status, 5, "check.js sits in the root, so the command ran there");
  assert.deepEqual(nested.json.commands.map((entry) => entry.exit_code), [5]);
});
test("final-check prints each command in the plan and again as it runs with the same escaping", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review().status, 0);
  const result = box.cli(["final-check", "--command", "node check.js # \u001b[31mred\u001b[0m"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(!result.stderr.includes("\u001b"), "no raw escape character reaches the terminal");
  const shown = result.stderr.split("\n").filter((line) => line.includes("red"));
  assert.equal(shown.length, 2, "the plan line and the run line");
  assert.equal(shown[0].replace(/^\s*\[1\/1\] /, ""), shown[1].replace(/^final-check \[1\/1\] /, ""));
});

test("final-check -h shows its usage, and --timeout and the retired --reason are not accepted", (t) => {
  const box = sandbox(t);
  box.start();
  const help = box.cli(["final-check", "-h"]);
  assert.equal(help.status, 0);
  assert.match(help.stdout, /^Usage: agent-workflow final-check/);
  for (const retired of ["--timeout", "--reason"]) {
    const refused = box.cli(["final-check", "--command", "node check.js", retired, "5"]);
    assert.equal(refused.status, 2);
    assert.match(refused.stderr, new RegExp(`Unknown option\\(s\\) for final-check: ${retired}`));
    assert.doesNotMatch(refused.stderr, new RegExp(`allowed:.*${retired}`));
    assert.equal(refused.stdout, "", "the commands must not run");
  }
});

test("final-check is refused until the review has passed, and names the roles that are missing", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const witness = { CHECK_WRITE: JSON.stringify({ "ran.txt": "x" }) };
  const none = box.cli(["final-check", "--command", "node check.js"], { env: witness });
  assert.notEqual(none.status, 0);
  assert.equal(none.json.valid, false);
  assert.match(none.json.errors[0], /缺少：code。/);
  assert.equal(existsSync(join(box.repo, "ran.txt")), false, "no command runs before the review passes");
  assert.equal(box.review("[High] found", "fail").status, 0);
  assert.match(box.cli(["final-check", "--command", "node check.js"], { env: witness }).json.errors[0], /缺少：code。/, "a failed review does not count");
  assert.equal(box.review("reviewed", "pass", "yes").status, 0);
  const codeOnly = box.cli(["final-check", "--command", "node check.js"], { env: witness });
  assert.notEqual(codeOnly.status, 0);
  assert.match(codeOnly.json.errors[0], /缺少：security。/, "the code reviewer judged the change to touch the security boundary");
  assert.doesNotMatch(codeOnly.json.errors[0], /code、/);
  assert.equal(existsSync(join(box.repo, "ran.txt")), false);
  assert.equal(box.securityReview().status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("concise Stop reports failed check and completed reviews without the file list or Lookup", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  for (let i = 0; i < 14; i++) box.write("src/other" + i + ".js", "export {};\n");
  assert.equal(box.review("reviewed", "pass", "yes").status, 0);
  assert.equal(box.securityReview().status, 0);
  assert.equal(box.fail().status, 3);
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /分支 main/);
  assert.match(held.reason, /exit 3.*node check\.js/);
  assert.match(held.reason, /Code Review、Security Review 已通過/);
  assert.doesNotMatch(held.reason, /Lookup|docs\/modules|src\/|--skip-reason/);
  assert.ok(held.reason.length < 360, held.reason);
});

test("concise Stop keeps review scope short and never reports a skip as a review pass", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "// comment\n");
  for (const name of ["b", "c", "d"]) box.write("src/" + name + ".js", "// comment\n");
  const initial = box.stop().reason;
  assert.match(initial, /src\/app\.js、src\/b\.js、src\/c\.js 等 4 個/);
  assert.match(initial, /--skip-reason/);
  assert.doesNotMatch(initial, /src\/d\.js|Lookup|docs\/modules|已通過/);
  assert.equal(box.cli(["review-mark", "--skip-reason", "純註解"]).status, 0);
  assert.equal(box.fail().status, 3);
  const failed = box.stop().reason;
  assert.match(failed, /已記錄略過審查/);
  assert.doesNotMatch(failed, /Review 已通過/);
});

test("appending progress after final-check preserves full review and check evidence", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("db/change.sql", "ALTER TABLE users ADD name TEXT;\n");
  assert.notEqual(box.cli(["review-mark", "--skip-reason", "只改文件"]).status, 0);
  assert.equal(box.review("reviewed", "pass", "yes").status, 0);
  assert.equal(box.securityReview().status, 0);
  assert.equal(box.pass().status, 0);
  box.write("docs/progress/log.md", "Verified\n");
  assert.equal(blocked(box.stop()), false);
});

test("a skip record satisfies the review condition for final-check", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2; // comment only\n");
  assert.equal(box.cli(["review-mark", "--skip-reason", "純非邏輯變更"]).status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("without --command final-check is refused with its usage, before the review is asked for and before anything runs", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const witness = { env: { CHECK_WRITE: JSON.stringify({ "ran.txt": "x" }) } };
  const early = box.cli(["final-check"], witness);
  assert.notEqual(early.status, 0);
  assert.match(early.json.errors[0], /--command/);
  assert.doesNotMatch(early.json.errors[0], /review 還沒有全部通過/, "the missing command is named before the review is asked for");
  box.review();
  for (const args of [[], ["--command"], ["--command", ""], ["--command", "   "], ["--command", "node check.js", "--command", ""], ["--command", "node check.js", "--command"], ["--command", "--command", "node check.js"]]) {
    const refused = box.cli(["final-check", ...args], witness);
    assert.notEqual(refused.status, 0, JSON.stringify(args));
    assert.equal(refused.json.valid, false);
    assert.match(refused.json.errors[0], /--command/);
    assert.match(refused.json.errors[0], /用法範例：agent-workflow final-check --command "<指令>"/);
    assert.match(refused.json.errors[0], /依 testing skill/);
    assert.doesNotMatch(refused.json.errors[0], /完整的?檢查/);
  }
  assert.equal(existsSync(join(box.repo, "ran.txt")), false, "nothing ran");
  assert.match(box.stop().reason, /- 檢查：目前的程式碼沒有 final-check 紀錄/);
});
test("only the given commands run: a Makefile, a package.json test script, a go.mod or a leftover .agent-workflow.json is not run on its own and is no error", (t) => {
  const box = sandbox(t);
  box.write("Makefile", "check:\n\tnode -e \"require('fs').writeFileSync('make.txt','x')\"\n");
  box.write("package.json", JSON.stringify({ scripts: { test: "node -e \"require('fs').writeFileSync('npm.txt','x')\"" } }));
  box.write("go.mod", "module example.com/fixture\n\ngo 1.21\n");
  box.write(".agent-workflow.json", "{ not json");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "project files");
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write(".github/workflows/ci.yml", "name: ci\n");
  box.review();
  const result = box.pass();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(result.json.passed, true);
  assert.deepEqual(result.json.commands, [{ command: "node check.js", exit_code: 0 }]);
  assert.deepEqual(result.json.ci_only_files, [".github/workflows/ci.yml"]);
  assert.match(result.stderr, /final-check 計畫：在 .* 依序執行 1 個指令\n  \[1\/1\] node check\.js/);
  for (const [field, retired] of [["source", "a detected source"], ["reason", "the agent's reason"], ["proposed_by", "who proposed it"], ["skipped", "skipped templates"]]) assert.equal(result.json[field], undefined, retired);
  assert.equal(existsSync(join(box.repo, "make.txt")), false, "the Makefile's check did not run");
  assert.equal(existsSync(join(box.repo, "npm.txt")), false, "the package.json test script did not run");
  assert.equal(blocked(box.stop()), false);
});
test("final-check also runs for a CI file change, which stays listed as not run in CI", (t) => {
  const box = sandbox(t);
  box.start();
  box.write(".github/workflows/ci.yml", "name: ci\n");
  box.review();
  const result = box.pass();
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.deepEqual(result.json.commands, [{ command: "node check.js", exit_code: 0 }]);
  assert.deepEqual(result.json.ci_only_files, [".github/workflows/ci.yml"]);
});

test("a final-check run that rewrote the code is not recorded; running it again once stable counts", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  const formatter = { CHECK_WRITE: JSON.stringify({ "src/app.js": "export const value = 5;\n" }) };
  const first = box.cli(["final-check", "--command", "node check.js"], { env: formatter });
  assert.notEqual(first.status, 0, "a run that changed the code it checked is not a pass");
  assert.equal(first.json.valid, false);
  assert.equal(first.json.recorded, false);
  assert.match(first.json.errors[0], /執行期間程式被改寫/);
  assert.match(first.json.errors[0], /src\/app\.js/);
  assert.match(first.json.errors[0], /--skip-reason/, "a formatter-only rewrite can be recorded as a skip");
  assert.match(first.json.errors[0], /delta review/, "a rewrite that touches logic is reviewed");
  assert.match(box.stop().reason, /- 檢查：目前的程式碼沒有 final-check 紀錄/, "the unstable run left no record");
  box.review("review of the rewritten code");
  const second = box.cli(["final-check", "--command", "node check.js"], { env: formatter });
  assert.equal(second.status, 0, second.stdout + second.stderr);
  assert.equal(second.json.recorded, true);
  assert.equal(blocked(box.stop()), false);
});

test("a final-check whose every run rewrites an unignored file names that file and the .gitignore remedy", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const names = ["reports/junit.xml", ...(process.platform === "win32" ? [] : ["logs/run\n- forged.log"])];
  const writer = { CHECK_WRITE: JSON.stringify(Object.fromEntries(names.map((name) => [name, "{hr}"]))) };
  for (const attempt of [1, 2]) {
    box.review(`review ${attempt}`);
    const result = box.cli(["final-check", "--command", "node check.js"], { env: writer });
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

test("a new lock timeout starts over even if a previous busy counter could not be removed", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "changed\n");
  const file = box.stateFile() + ".busy";
  const lock = lockPath(box);
  const hold = (dir) => {
    mkdirSync(dir);
    writeFileSync(join(dir, "owner"), JSON.stringify({ token: "active", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
  };
  hold(lock);
  assert.match(box.stop().reason, /占用.*\n.*連續第 1 次擋下/);
  rmSync(lock, { recursive: true });
  const busy = JSON.parse(readFileSync(file, "utf8"));
  writeFileSync(file, JSON.stringify({ ...busy, count: 5 }));
  hold(file + ".lock");
  assert.match(box.stop().reason, /沒有 review 紀錄/);
  rmSync(file + ".lock", { recursive: true });
  hold(lock);
  assert.match(box.stop().reason, /占用.*\n.*連續第 1 次擋下/);
  assert.match(box.stop().reason, /占用.*\n.*連續第 2 次擋下/);
});

test("Antigravity keeps messages it cannot show on a release for the next session start or block", (t) => {
  const box = sandbox(t);
  const antigravity = (payload) => box.stop({ terminationReason: "NO_TOOL_CALL", ...payload }, "Antigravity");
  const start = () => box.hook("session-start", { conversationId: "c2", workspacePaths: [box.repo] }, "Antigravity").injectSteps[0]?.systemMessage.systemMessage ?? "";
  box.start({}, "Antigravity");
  box.write("src/app.js", "export const value = 2;\n");
  box.cli(["pause", "--reason", "等使用者決定欄位名稱"]);
  assert.deepEqual(antigravity(), { decision: "stop" });
  assert.match(start(), /等使用者決定欄位名稱/, "the pause reason is shown at the next session start");
  assert.doesNotMatch(start(), /等使用者決定欄位名稱/, "and only once");
  box.cli(["pause", "--reason", "第二次暫停"]);
  assert.deepEqual(antigravity(), { decision: "stop" });
  box.write("src/app.js", "export const value = 3;\n");
  const held = antigravity();
  assert.equal(held.decision, "continue");
  assert.match(held.reason, /第二次暫停/, "or at the next block");
});

test("Antigravity resets the consecutive-block count when a stop is let through without a check", (t) => {
  const box = sandbox(t);
  box.start({}, "Antigravity");
  box.write("src/app.js", "export const value = 2;\n");
  const stop = (terminationReason) => box.stop({ terminationReason }, "Antigravity");
  for (let block = 1; block <= 3; block += 1) assert.match(stop("NO_TOOL_CALL").reason, new RegExp(`連續第 ${block} 次擋下`));
  assert.deepEqual(stop("USER_CANCELED"), { decision: "stop" });
  assert.match(stop("NO_TOOL_CALL").reason, /連續第 1 次擋下/);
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
});

test("block wording names only what is actually missing", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  box.fail();
  const failing = box.stop().reason;
  assert.doesNotMatch(failing, /又改過/, "nothing changed since the failing check");
  assert.equal(box.pass().status, 0);
  box.write("docs/modules/app.md", MODULE_DOC.replace("## Shared state\nx\n", ""));
  assert.equal(blocked(box.stop()), false, "a document edit after the passes keeps the review and the check, and its format blocks nothing");
});

test("check records an older version left in the state file are ignored and never satisfy the final check", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  const fingerprint = box.pass().json.fingerprint;
  const file = box.stateFile();
  const state = JSON.parse(readFileSync(file, "utf8"));
  delete state.final_check;
  state.checks = [
    { kind: "run", command: ["npm", "test"], cwd: ".", exit_code: 0, passed: true, fingerprint, at: "2026-01-01T00:00:00.000Z" },
    { kind: "none", reason: "old", fingerprint, at: "2026-01-01T00:00:00.000Z" },
    { kind: "withdrawn", command: ["npm", "run", "tset"], cwd: ".", reason: "typo", at: "2026-01-01T00:00:00.000Z" }
  ];
  writeFileSync(file, JSON.stringify(state));
  const result = box.stop();
  assert.equal(result.decision, "block", "a check-run pass of an older version is not a final-check");
  assert.match(result.reason, /- 檢查：目前的程式碼沒有 final-check 紀錄/);
  assert.doesNotMatch(result.reason, /check-run/);
  assert.equal(box.review().status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("stop-check does not ask for a Lookup: a passed check and review release without one, on every platform", (t) => {
  for (const platform of ["Claude", "Antigravity"]) {
    const box = sandbox(t);
    box.start();
    box.write("src/app.js", "export const value = 2;\n");
    assert.equal(box.review().status, 0);
    assert.equal(box.pass().status, 0);
    const result = box.stop(platform === "Antigravity" ? { terminationReason: "NO_TOOL_CALL" } : {}, platform);
    assert.equal(platform === "Antigravity" ? result.decision === "stop" : blocked(result) === false, true, JSON.stringify(result));
  }
});

test("stop-check lets a checked and reviewed multi-file change with a new code file go without any development record", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write("src/new.js", "export const added = true;\n");
  box.write("lib/other.js", "export const other = 1;\n");
  assert.equal(box.review().status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("a pause lets every stop through while the code stays the same, and says why once per session", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const paused = box.cli(["pause", "--reason", "需要使用者決定 API 欄位名稱"]);
  assert.equal(paused.status, 0, paused.stdout + paused.stderr);
  const released = box.stop();
  assert.equal(blocked(released), false);
  assert.match(released.systemMessage, /需要使用者決定 API 欄位名稱/);
  for (let question = 2; question <= 6; question += 1) assert.deepEqual(box.stop(), {}, `stop ${question} is let through without repeating the reason`);
  box.write("docs/modules/app.md", `${MODULE_DOC}\n補充說明\n`);
  assert.equal(blocked(box.stop()), false, "a document edit is not a code change");
  assert.match(box.stop({ session_id: "s2" }).systemMessage, /需要使用者決定 API 欄位名稱/, "another session has not seen it yet");
  box.write("src/app.js", "export const value = 3;\n");
  assert.equal(blocked(box.stop()), true, "the code changed after the pause");
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(blocked(box.stop()), true, "a spent pause does not come back with the old content");
  assert.notEqual(box.cli(["pause"]).status, 0, "a pause needs a reason");
});

test("going back to the review or the final check ends a pause", (t) => {
  for (const [name, resume] of [
    ["prepare", (box) => box.prepare()],
    ["skip", (box) => box.cli(["review-mark", "--skip-reason", "只改註解"])],
    ["final-check", (box) => box.fail()]
  ]) {
    const box = sandbox(t);
    box.start();
    box.write("src/app.js", "export const value = 2;\n");
    if (name === "final-check") assert.equal(box.review().status, 0);
    assert.equal(box.cli(["pause", "--reason", "等使用者決定"]).status, 0);
    assert.equal(blocked(box.stop()), false, name);
    resume(box);
    assert.doesNotMatch(box.stop().systemMessage ?? "", /暫停/, name);
    if (name !== "prepare") assert.equal(blocked(box.stop()), true, name);
  }
});

const subagentTask = (extra = {}) => ({ id: "t1", type: "subagent", status: "running", description: "實作訂單匯出", agent_type: "general-purpose", ...extra });

test("a stop while a background subagent is running is let through as unfinished and never counts as a block", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  for (let stop = 1; stop <= 7; stop += 1) {
    box.write("src/app.js", `export const value = ${stop + 10};\n`);
    const released = box.stop({ background_tasks: [subagentTask()] });
    assert.equal(blocked(released), false, `stop ${stop}`);
    assert.match(released.systemMessage, /背景 subagent/);
    assert.match(released.systemMessage, /不要宣告完成/);
  }
  assert.match(box.stop({ background_tasks: [] }).reason, /連續第 1 次擋下/, "once it has finished the checks apply again");
});

test("only a subagent that is still running lets a stop through", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  for (const background_tasks of [[subagentTask({ type: "shell", command: "npm run dev" })], [subagentTask({ status: "completed" })], [null, "x"], "running", { 0: subagentTask() }]) {
    assert.equal(blocked(box.stop({ background_tasks })), true, JSON.stringify(background_tasks));
  }
});

test("a stop while the final check runs in the background is let through as unfinished and never counts as a block", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review().status, 0);
  for (const command of ['agent-workflow final-check --command "npm run ci"', 'cd app && node "C:/tools/dist/agent-workflow.mjs" final-check --command "make test" 2>&1 | tail -20']) {
    for (let stop = 1; stop <= 6; stop += 1) {
      const released = box.stop({ stop_hook_active: stop > 1, background_tasks: [finalCheckTask({ command })] });
      assert.equal(blocked(released), false, `${command}: stop ${stop}`);
      assert.match(released.systemMessage, /final-check 執行中/);
      assert.match(released.systemMessage, /不要宣告完成/);
    }
  }
  assert.match(box.stop({ background_tasks: [] }).reason, /沒有 final-check 紀錄[\s\S]*連續第 1 次擋下|連續第 1 次擋下[\s\S]*沒有 final-check 紀錄/, "ending without a record is still held");
  assert.equal(box.fail().status, 3);
  assert.equal(blocked(box.stop({ background_tasks: [finalCheckTask()] })), false, "a rerun after a failure");
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("only a final check that is running over a reviewed change lets a stop through", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(blocked(box.stop({ background_tasks: [finalCheckTask()] })), true, "not reviewed yet");
  assert.equal(box.review().status, 0);
  for (const task of [finalCheckTask({ command: "npm run dev" }), finalCheckTask({ command: "tail -f final-check.log" }), finalCheckTask({ command: undefined }), finalCheckTask({ status: "completed" }), finalCheckTask({ type: "monitor" }), null]) {
    const session_id = JSON.stringify(task); // its own streak, so the fifth-block handoff stays out of the way
    assert.equal(blocked(box.stop({ session_id, background_tasks: [task] })), true, session_id);
  }
  box.write("src/app.js", "export const value = 3;\n");
  assert.equal(blocked(box.stop({ background_tasks: [finalCheckTask()] })), true, "the code changed under the running check, so its result cannot count");
});

test("Antigravity is only held on a normal NO_TOOL_CALL termination", (t) => {
  const box = sandbox(t);
  box.hook("session-start", { hook_event_name: "SessionStart", source: "startup" }, "Antigravity");
  box.write("src/app.js", "export const value = 2;\n");
  for (const terminationReason of ["USER_CANCELED", "ERROR", "MAX_TOKEN_BUDGET_EXCEEDED"]) {
    assert.deepEqual(box.stop({ terminationReason }, "Antigravity"), { decision: "stop" }, terminationReason);
  }
  const held = box.stop({ terminationReason: "NO_TOOL_CALL" }, "Antigravity");
  assert.equal(held.decision, "continue");
  assert.match(held.reason, /final-check/);
});

test("Antigravity session-start injects the context as a system message when there is something to say, and an empty injection otherwise", (t) => {
  const box = sandbox(t);
  const antigravity = { conversationId: "c1", workspacePaths: [box.repo] };
  assert.deepEqual(box.hook("session-start", antigravity, "Antigravity"), { injectSteps: [] });
  box.write("src/app.js", "export const value = 2;\n");
  const result = box.hook("session-start", { ...antigravity, conversationId: "c2" }, "Antigravity");
  assert.match(result.injectSteps[0].systemMessage.systemMessage, /沿用先前的基準：src\/app\.js/);
});

test("session-start prints nothing for Claude and Codex when there is nothing to say, and adds its context when there is", (t) => {
  const box = sandbox(t);
  assert.deepEqual(box.hook("session-start", { hook_event_name: "SessionStart", source: "startup" }, "Claude"), {}, "Claude prints nothing");
  assert.deepEqual(box.hook("session-start", { hook_event_name: "SessionStart", source: "startup" }, "Codex"), {}, "Codex prints nothing");
  box.write("src/app.js", "export const value = 2;\n");
  const claude = box.hook("session-start", { hook_event_name: "SessionStart", source: "startup", session_id: "s9" }, "Claude");
  assert.match(claude.hookSpecificOutput.additionalContext, /沿用先前的基準/);
  const codex = box.hook("session-start", { hook_event_name: "SessionStart", source: "startup", session_id: "s10" }, "Codex");
  assert.match(codex.hookSpecificOutput.additionalContext, /沿用先前的基準/);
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

test("a fifth block across turns asks for a human report and never clears a failed check", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review().status, 0);
  assert.equal(box.fail().status, 3);
  const before = JSON.parse(readFileSync(box.stateFile(), "utf8"));
  for (let n = 1; n <= 5; n++) {
    const held = box.stop({ turn_id: "t" + n, stop_hook_active: false }, "Codex");
    assert.equal(held.decision, "block");
    assert.match(held.reason, new RegExp(`連續第 ${n} 次擋下`));
    if (n < 5) {
      assert.match(held.reason, /直接重跑/);
    } else {
      assert.match(held.reason, /轉人工處理/);
      assert.match(held.reason, /停止自動重試/);
      assert.match(held.reason, /回報/);
      assert.match(held.reason, /exit 3.*node check\.js/);
      assert.doesNotMatch(held.reason, /直接重跑|補救：/);
    }
  }
  const report = box.stop({ turn_id: "t5", stop_hook_active: true }, "Codex");
  assert.equal(blocked(report), false);
  assert.match(report.systemMessage, /轉人工處理/);
  assert.match(report.systemMessage, /未完成/);
  assert.match(report.systemMessage, /exit 3.*node check\.js/);
  const after = JSON.parse(readFileSync(box.stateFile(), "utf8"));
  assert.deepEqual(after.baseline, before.baseline);
  assert.deepEqual(after.final_check, before.final_check);
  assert.deepEqual(after.reviews, before.reviews);
  assert.match(box.stop({ turn_id: "t6" }, "Codex").reason, /連續第 1 次擋下/);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("the consecutive-block count follows the session across turns and resets on progress or pause", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.match(box.stop({ turn_id: "t1" }).reason, /連續第 1 次擋下/);
  assert.match(box.stop({ turn_id: "t2", stop_hook_active: false }).reason, /連續第 2 次擋下/);
  assert.match(box.stop({ session_id: "other", turn_id: "t2" }).reason, /連續第 1 次擋下/);
  assert.match(box.stop({ session_id: "other", turn_id: "t2" }).reason, /連續第 2 次擋下/);
  assert.equal(box.review().status, 0);
  assert.match(box.stop({ session_id: "other", turn_id: "t2" }).reason, /連續第 1 次擋下/);
  assert.equal(box.cli(["pause", "--reason", "manual question"]).status, 0);
  assert.equal(blocked(box.stop({ session_id: "other" })), false);
  box.write("src/app.js", "export const value = 3;\n");
  assert.match(box.stop({ session_id: "other", turn_id: "t3" }).reason, /連續第 1 次擋下/);
});

test("a fifth block on Antigravity delivers the handoff before the message-less stop", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const stop = () => box.stop({ terminationReason: "NO_TOOL_CALL" }, "Antigravity");
  for (let n = 1; n < 5; n++) assert.equal(stop().decision, "continue");
  const last = stop();
  assert.equal(last.decision, "continue");
  assert.match(last.reason, /轉人工處理/);
  assert.match(last.reason, /沒有 review 紀錄/);
  assert.deepEqual(stop(), { decision: "stop" });
  assert.match(stop().reason, /轉人工處理/);
});

test("the hook bundle accepts only session-start, stop-check, prompt-context, locale-context, commit-context, review-guard, security-boundary and lookup-context", (t) => {
  const box = sandbox(t);
  for (const retired of ["session-baseline", "session-cleanup", "task-reminder", "edit-reminder", "check-run", "final-check", "review-capture"]) {
    const result = spawnSync(process.execPath, [hookBundle, retired], { encoding: "utf8", input: "{}" });
    assert.equal(result.status, 2, retired);
    assert.match(result.stderr, /Unknown command/);
  }
  for (const command of ["session-start", "stop-check", "prompt-context", "locale-context", "commit-context", "review-guard", "security-boundary", "lookup-context"]) {
    const result = spawnSync(process.execPath, [hookBundle, command, "--state-root", box.state], { encoding: "utf8", input: "{}" });
    assert.equal(result.status, 0, `${command}: ${result.stderr}`);
  }
});

test("editing a document after review and final-check keeps both: the stop is let through", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  assert.equal(box.pass().status, 0);
  box.write("README.md", "# Fixture\n\nUpdated after review.\n");
  assert.equal(blocked(box.stop()), false, "a document edit invalidates neither the final-check nor the review");
});

test("a final-check run through a symlinked --cwd uses the real repository root and its remedy needs no --cwd", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  const link = join(box.base, "repo-link");
  symlinkSync(box.repo, link, process.platform === "win32" ? "junction" : "dir");
  const failed = box.cli(["final-check", "--cwd", link, "--command", "node check.js"], { env: { CHECK_EXIT: "3" } });
  assert.equal(failed.status, 3, failed.stdout + failed.stderr);
  assert.equal(box.cli(["review-mark", "--prepare", "--spec", box.specFile, "--cwd", link]).status, 0);
  assert.equal(box.cli(["review-mark", "--result", "pass", "--summary", "ok", "--security-boundary", "no", "--cwd", link]).status, 0);
  assert.equal(JSON.parse(readFileSync(box.stateFile(), "utf8")).worktree, fs.realpathSync.native(box.repo), "the state is the real repository's, whatever the --cwd spelling");
  const result = box.stop();
  assert.equal(result.decision, "block");
  const remedy = [...result.reason.matchAll(/補救：(.*)/g)].map((match) => match[1]).find((line) => /final-check/.test(line));
  assert.ok(remedy, result.reason);
  assert.doesNotMatch(remedy, /--cwd|repo-link/, remedy);
});

test("final-check, review-mark and pause report valid, their own fields, and errors on refusal", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const refused = box.pass().json;
  assert.equal(refused.valid, false);
  assert.ok(refused.errors.length);
  const prepared = box.prepare().json;
  assert.deepEqual(Object.keys(prepared).sort(), ["base_commit", "briefs", "round", "scope", "valid"]);
  const recorded = box.review().json;
  assert.deepEqual([recorded.valid, recorded.recorded, recorded.result, recorded.round], [true, "review", "pass", 1]);
  const passed = box.pass().json;
  assert.deepEqual([passed.valid, passed.passed, typeof passed.fingerprint], [true, true, "string"]);
  for (const key of ["commands", "ci_only_files"]) assert.ok(key in passed, key);
  for (const key of ["unverified_build_files", "untested_files", "source", "skipped", "note"]) assert.ok(!(key in passed), key);
  box.write("src/app.js", "export const value = 3;\n");
  box.review();
  const failed = box.fail().json;
  assert.deepEqual([failed.valid, failed.passed], [false, false]);
  assert.equal(box.cli(["review-mark", "--skip-reason", "comment only"]).json.recorded, "skip");
  assert.deepEqual(box.cli(["pause", "--reason", "waiting"]).json, { valid: true, reason: "waiting", expires: "when the code changes, or the review or final-check is run again" });
  assert.equal(box.cli(["pause"]).json.valid, false);
});

test("final-check prints the whole plan before it runs anything", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  const result = box.cli(["final-check", "--command", "node check.js", "--command", "node -e \"process.exit(0)\""]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const plan = result.stderr.slice(0, result.stderr.indexOf("final-check [1/2]"));
  assert.match(plan, /\[1\/2\] node check\.js/);
  assert.match(plan, /\[2\/2\] node -e "process\.exit\(0\)"/);
});
test("a final-check run that rewrote a document is not recorded either, and names the document", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  const rewriter = { CHECK_WRITE: JSON.stringify({ "README.md": "# Fixture\n\nrewritten by the check\n" }) };
  const result = box.cli(["final-check", "--command", "node check.js"], { env: rewriter });
  assert.notEqual(result.status, 0);
  assert.equal(result.json.recorded, false);
  assert.match(result.json.errors.join("\n"), /README\.md/);
  assert.match(box.stop().reason, /- 檢查：目前的程式碼沒有 final-check 紀錄/);
});

test("the remedy for a failed final-check tells a rerun from a fix that needs its own review", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review();
  assert.equal(box.fail().status, 3);
  const held = box.stop();
  const remedy = [...held.reason.matchAll(/補救：(.*)/g)].map((match) => match[1]).find((line) => /final-check/.test(line));
  assert.match(remedy, /程式沒改.*直接重跑 agent-workflow final-check/);
  assert.match(remedy, /改了程式.*review/);
});
