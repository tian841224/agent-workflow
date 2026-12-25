import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { blocked, sandbox } from "./helpers/worktree.mjs";

// The history keeps every recorded review after the worktree state has dropped it.
const historyDirectory = (box) => join(box.state, "review-history");
const history = (box) => existsSync(historyDirectory(box))
  ? readdirSync(historyDirectory(box)).flatMap((name) => readFileSync(join(historyDirectory(box), name), "utf8").trimEnd().split("\n").map((line) => JSON.parse(line)))
  : [];
const samePath = (left, right) => assert.equal(realpathSync.native(left), realpathSync.native(right));

test("every round stays in the history after a passed change rebuilds the baseline", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review("F1 [Medium] src/app.js:1 空值時回傳錯誤；F2 [High] src/app.js:1 數值少一；F3 [Low] 命名", "fail").status, 0);
  box.write("src/app.js", "export const value = 3;\n");
  assert.equal(box.review("F1、F2 已修正").status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
  assert.deepEqual(JSON.parse(readFileSync(box.stateFile(), "utf8")).reviews, [], "the state itself starts over");

  const [first, second, ...rest] = history(box);
  assert.equal(rest.length, 0);
  assert.deepEqual([first.kind, first.role, first.result, first.round], ["review", "code", "fail", 1]);
  assert.deepEqual([second.kind, second.role, second.result, second.round], ["review", "code", "pass", 2]);
  assert.deepEqual(first.levels, { Critical: 0, High: 1, Medium: 1, Low: 1, Suggestion: 0 });
  assert.match(first.summary, /空值時回傳錯誤/);
  assert.equal(first.file_count, 1);
  assert.equal(first.branch, "main");
  assert.equal(first.security_boundary, "no");
  assert.equal(first.evidence, "unverified");
  samePath(first.project, box.repo);
  samePath(first.worktree, box.repo);
  assert.equal(first.baseline_at, second.baseline_at, "both rounds belong to the same change");
  assert.notEqual(first.version, second.version);
  assert.match(first.at, /^\d{4}-\d\d-\d\dT/);
});

test("two reviewers of the same version, and a self review, each leave one line", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review("ok", "pass", "yes").status, 0);
  assert.equal(box.securityReview("ok").status, 0);
  box.write("src/app.test.js", "// test\n");
  assert.equal(box.cli(["review-mark", "--skip-reason", "只補測試"]).status, 0);
  const [code, security, self, ...rest] = history(box);
  assert.equal(rest.length, 0);
  assert.deepEqual([code.role, security.role], ["code", "security"]);
  assert.deepEqual([code.round, security.round], [1, 1], "rounds are counted per reviewer");
  assert.equal(code.version, security.version);
  assert.equal(self.kind, "skip");
  assert.equal(self.summary, "只補測試");
  assert.equal(self.role, undefined);
});

test("a review of work that was committed before it passed, or whose state is gone, is still in the history", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review("F1 [High] 數值錯誤", "fail").status, 0);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "work in progress");
  box.stop();
  rmSync(join(box.state, "worktrees"), { recursive: true, force: true });
  assert.deepEqual(history(box).map((entry) => entry.result), ["fail"]);
});

test("a linked worktree is recorded under its main project and its own branch", (t) => {
  const box = sandbox(t);
  const linked = join(box.base, "linked");
  box.git("worktree", "add", "-q", "-b", "feature/x", linked);
  box.hook("session-start", { hook_event_name: "SessionStart", source: "startup", cwd: linked });
  writeFileSync(join(linked, "src", "app.js"), "export const value = 2;\n");
  assert.equal(box.cli(["review-mark", "--prepare", "--spec", box.specFile], { cwd: linked }).status, 0);
  assert.equal(box.cli(["review-mark", "--result", "pass", "--summary", "ok", "--security-boundary", "no"], { cwd: linked }).status, 0);
  const [entry] = history(box);
  samePath(entry.project, box.repo);
  samePath(entry.worktree, linked);
  assert.equal(entry.branch, "feature/x");
});

test("a history that cannot be written is told and changes no result", (t) => {
  const box = sandbox(t);
  box.start();
  writeFileSync(resolve(historyDirectory(box)), "a file where the directory belongs");
  box.write("src/app.js", "export const value = 2;\n");
  const recorded = box.review();
  assert.equal(recorded.status, 0, recorded.stdout);
  assert.equal(recorded.json.valid, true);
  assert.match(recorded.json.warnings.join("\n"), /審查紀錄檔無法寫入/);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("a refused result leaves no line", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.notEqual(box.cli(["review-mark", "--result", "pass", "--summary", "ok", "--security-boundary", "no"]).status, 0, "nothing was prepared");
  assert.deepEqual(history(box), []);
});
