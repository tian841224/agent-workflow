import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";
import { blocked, sandbox } from "./helpers/worktree.mjs";

// How many versions of a change failed their review: what the agent is told at the third, what is refused from the fifth on,
// and how the count starts over.

const SPEC = "只有房主能改\n成員唯讀";
const prepare = (box, spec, ...args) => box.cli(["review-mark", "--prepare", ...(spec === undefined ? [] : ["--spec", spec]), ...args]);
const record = (box, result, role, summary, boundary = "no") => box.cli(["review-mark", "--result", result, "--summary", summary, ...(role === "security" ? ["--role", "security"] : ["--security-boundary", boundary])]);
const ok = (result, note) => { assert.equal(result.status, 0, `${note ?? ""} ${result.stdout}${result.stderr}`); return result; };
const refused = (result, message, note) => { assert.notEqual(result.status, 0, `${note ?? ""} ${result.stdout}`); assert.match(result.stdout, message, note); };
const edit = (box, n) => box.write("src/app.js", `export const value = ${n};\n`);
const started = (t) => { const box = sandbox(t); box.start(); edit(box, 0); ok(prepare(box, SPEC)); return box; };
// Version n of the code fails its code review.
const fail = (box, n, boundary) => { edit(box, n); ok(prepare(box)); return ok(record(box, "fail", "code", `[High] 起因 ${n}`, boundary)).json; };
const failed = (t, count, boundary) => { const box = started(t); let last; for (let n = 1; n <= count; n += 1) last = fail(box, n, boundary); return { box, last }; };
const STOP = /停止修補/;
// The question to the user stands alone, tells how it came to this, and offers replacing the design next to what each option costs and touches.
const ASKED = /單獨詢問使用者[^。]*前因後果[^。]*根本原因[^。]*代價[^。]*範圍[^。]*換掉出問題的設計[^。]*拆成另一個 PR/;
const SELF = /只剩[^；。]*文件或測試[^；。]*--skip-reason/;

test("the first two failed versions name the ways to review a fix, the third adds every summary and asks for a judgement, and none blocks the next review", (t) => {
  const box = started(t);
  for (const n of [1, 2]) {
    const answer = fail(box, n);
    assert.equal(answer.failed_rounds, undefined, `version ${n}`);
    assert.match(answer.next, /^修正並驗證後/, `version ${n}`);
  }
  const third = fail(box, 3);
  assert.deepEqual(third.failed_rounds.map(({ role, summary }) => [role, summary]), [["code", "[High] 起因 1"], ["code", "[High] 起因 2"], ["code", "[High] 起因 3"]]);
  assert.equal(new Set(third.failed_rounds.map((item) => item.version)).size, 3);
  assert.match(third.next, /3 個版本未通過.*同一起因.*3 個版本.*pause.*詢問使用者/);
  assert.match(third.next, ASKED);
  assert.match(third.next, /換掉設計[^；]*縮小範圍後不再包含[^；]*--prepare --spec <[^>]+> --reconfirmed[^；]*；沿用現有設計[^。]*縮小範圍後仍保留[^。]*--prepare --spec <[^>]+>，次數照舊累計/);
  assert.match(third.next, /只改文件、測試、註解、文案或 log 文字：自審後執行.*--skip-reason/);
  assert.match(third.next, /執行 agent-workflow review-mark --prepare[^；]*派 code-reviewer/, "a fix can still be sent on");
  assert.doesNotMatch(third.next, STOP);
  const fourth = fail(box, 4);
  assert.equal(fourth.failed_rounds.length, 4);
  assert.match(fourth.next, /4 個版本未通過/);
  edit(box, 5);
  ok(prepare(box), "the fifth version is reviewed as usual");
});

test("from the fifth failed version on, another review and a self review of the product are refused, and documents or tests alone still close", (t) => {
  const { box, last } = failed(t, 5);
  assert.equal(last.failed_rounds.length, 5);
  assert.match(last.next, /5 個版本未通過.*停止修補.*pause/);
  assert.match(last.next, ASKED);
  assert.match(last.next, SELF);
  assert.match(box.stop().reason, STOP);
  assert.match(box.pass().stdout, STOP);
  refused(prepare(box), STOP);
  refused(prepare(box, "管理員也能改"), STOP, "a new spec alone does not lift the stop");
  edit(box, 6);
  refused(prepare(box), STOP);
  refused(box.cli(["review-mark", "--skip-reason", "改好了"]), STOP);
  edit(box, 5);
  box.write("docs/codes.md", "# 錯誤代碼\n");
  box.write("tests/app.test.js", "// 邊界\n");
  ok(box.cli(["review-mark", "--skip-reason", "只補文件與測試"]));
  ok(box.pass());
  assert.equal(blocked(box.stop()), false);
});

test("both roles failing one version count once, and a repeated result neither counts nor replaces the first", (t) => {
  const { box } = failed(t, 1, "yes");
  edit(box, 2);
  ok(prepare(box));
  ok(prepare(box, undefined, "--role", "security"));
  ok(record(box, "fail", "code", "[High] 起因 code", "yes"));
  refused(record(box, "pass", "code", "ok", "yes"), /已經記錄過/);
  assert.equal(ok(record(box, "fail", "security", "[High] 起因 security")).json.failed_rounds, undefined, "two versions so far");
  const third = fail(box, 3, "yes");
  assert.deepEqual(third.failed_rounds.map(({ role, summary }) => [role, summary]), [["code", "[High] 起因 1"], ["code", "[High] 起因 code"], ["security", "[High] 起因 security"], ["code", "[High] 起因 3"]]);
  assert.equal(third.failed_rounds[1].version, third.failed_rounds[2].version);
});

test("the same code failing under a changed spec is another version, and one failing twice under the same spec is not", (t) => {
  const { box } = failed(t, 1);
  ok(prepare(box));
  ok(record(box, "fail", "code", "[High] 又一次"));
  ok(prepare(box, "管理員也能改"));
  assert.equal(ok(record(box, "fail", "code", "[High] 規格二")).json.failed_rounds, undefined, "two versions so far");
  ok(prepare(box, "只有房主與管理員能改"));
  const third = ok(record(box, "fail", "code", "[High] 規格三")).json;
  assert.deepEqual(third.failed_rounds.map((item) => item.summary), ["[High] 起因 1", "[High] 又一次", "[High] 規格二", "[High] 規格三"]);
  const versions = third.failed_rounds.map((item) => item.version);
  assert.equal(versions[0], versions[1]);
  assert.equal(new Set(versions).size, 3);
});

test("--reconfirmed with a changed spec starts the count over from the third failed version on, and reviews the whole change", (t) => {
  for (const [count, decision] of [[3, "換掉出問題的設計"], [5, "照原方案繼續"]]) {
    const { box } = failed(t, count);
    box.write("src/other.js", "export const other = 1;\n");
    const decided = `${SPEC}\n使用者決定：${decision}`;
    const next = ok(prepare(box, decided, "--reconfirmed", decision), `${count} versions`);
    assert.equal(next.json.spec_changed, true);
    assert.equal(next.json.scope, "full");
    assert.deepEqual(box.filesOf(next).map((file) => file.path), ["src/app.js", "src/other.js"]);
    const again = ok(record(box, "fail", "code", "[High] 重新計算")).json;
    assert.equal(again.failed_rounds, undefined);
    assert.match(again.next, /^修正並驗證後/);
    fail(box, 11);
    assert.deepEqual(fail(box, 12).failed_rounds.map((item) => item.summary), ["[High] 重新計算", "[High] 起因 11", "[High] 起因 12"]);
  }
});

test("a changed spec without --reconfirmed keeps the count, so settling the behaviour alone does not restart it", (t) => {
  const { box } = failed(t, 3);
  ok(prepare(box, `${SPEC}\n使用者決定：管理員也能改`));
  const fourth = ok(record(box, "fail", "code", "[High] 起因 4")).json;
  assert.deepEqual(fourth.failed_rounds.map((item) => item.summary), ["[High] 起因 1", "[High] 起因 2", "[High] 起因 3", "[High] 起因 4"]);
});

test("--reconfirmed is refused before the third failed version and without a changed spec, and changes nothing", (t) => {
  const { box } = failed(t, 2);
  refused(prepare(box, "管理員也能改", "--reconfirmed", "同意"), /3 個版本.*拿掉/);
  fail(box, 3);
  for (const spec of [SPEC, `${SPEC}  \r\n`, `${SPEC}\n\n## UI 驗證紀錄\n正常`]) refused(prepare(box, spec, "--reconfirmed", "同意"), /規格相同.*未滿 5 個版本而沿用現有設計.*拿掉/, spec);
  refused(prepare(box, undefined, "--reconfirmed", "同意"), /--spec/);
  refused(prepare(box, "管理員也能改", "--reconfirmed", " "), /--reconfirmed/);
  const kept = ok(prepare(box));
  assert.equal(kept.json.spec_changed, undefined);
  assert.match(kept.json.briefs[0].text, /只有房主能改/);
  assert.doesNotMatch(kept.json.briefs[0].text, /正常$/m);
  assert.equal(ok(record(box, "fail", "code", "[High] 同一版")).json.failed_rounds.length, 4, "the count went on");
});

test("a spec sent again with only its UI record updated keeps the count of failed versions", (t) => {
  const { box } = failed(t, 2);
  edit(box, 3);
  const again = ok(prepare(box, `${SPEC}\n\n## UI 驗證紀錄\n首頁正常`));
  assert.equal(again.json.spec_changed, undefined);
  assert.equal(again.json.scope, "delta");
  const third = ok(record(box, "fail", "code", "[High] 起因 3")).json;
  assert.deepEqual(third.failed_rounds.map((item) => item.summary), ["[High] 起因 1", "[High] 起因 2", "[High] 起因 3"]);
});

test("a reviewer still at work is heard before the stop, and its result is recorded after the fifth failed version", (t) => {
  const { box } = failed(t, 4, "yes");
  edit(box, 5);
  ok(prepare(box));
  ok(prepare(box, undefined, "--role", "security"));
  const first = ok(record(box, "fail", "code", "[High] 起因 5", "yes")).json;
  assert.match(first.next, /^等 security-reviewer 回報/);
  assert.equal(first.failed_rounds.length, 5);
  for (const held of [box.pass(), prepare(box)]) refused(held, /先等 security-reviewer 回報並記錄結果.*停止修補/);
  const second = ok(record(box, "fail", "security", "[High] 起因 5 資安")).json;
  assert.equal(second.failed_rounds.length, 6);
  assert.match(second.next, /5 個版本未通過.*停止修補/);
});

test("every answer that asks to judge the cause carries the failed versions: a failed or refused final check, and the other role's pass", (t) => {
  const summaries = (result) => result.json.failed_rounds?.map((item) => item.summary);
  const broken = (box) => box.cli(["final-check", "--command", 'node -e "process.exit(3)"']);
  for (const [count, expected] of [[2, undefined], [3, ["[High] 起因 1", "[High] 起因 2", "[High] 起因 3"]]]) {
    const { box } = failed(t, count);
    edit(box, 9);
    ok(prepare(box));
    assert.equal(summaries(ok(record(box, "pass", "code", "ok"))), undefined, "a version that passed has nothing to judge");
    const check = broken(box);
    assert.equal(check.status, 3);
    assert.deepEqual(summaries(check), expected, `${count} versions`);
    assert.equal(/先依歷次摘要判斷起因/.test(check.json.next), expected !== undefined);
    assert.equal(summaries(ok(box.pass())), undefined, "a check that passed has nothing to judge");
  }
  const stopped = failed(t, 5).box.pass();
  refused(stopped, STOP);
  assert.deepEqual(summaries(stopped), ["[High] 起因 1", "[High] 起因 2", "[High] 起因 3", "[High] 起因 4", "[High] 起因 5"]);
  const { box } = failed(t, 2, "yes");
  edit(box, 3);
  ok(prepare(box));
  ok(prepare(box, undefined, "--role", "security"));
  ok(record(box, "fail", "code", "[High] 起因 3", "yes"));
  const other = ok(record(box, "pass", "security", "ok"));
  assert.match(other.json.next, /先依歷次摘要判斷起因/);
  assert.deepEqual(summaries(other), ["[High] 起因 1", "[High] 起因 2", "[High] 起因 3"]);
});

test("a self review is no way to finish while a security review is missing, and the user's decision leads to both reviews", (t) => {
  const { box, last } = failed(t, 5, "yes");
  assert.match(last.next, STOP);
  assert.doesNotMatch(last.next, SELF);
  assert.match(last.next, /security review.*自審不能代替/);
  box.write("docs/codes.md", "# 錯誤代碼\n");
  assert.doesNotMatch(box.stop().reason, SELF);
  ok(box.cli(["review-mark", "--skip-reason", "只補文件"]));
  refused(box.pass(), /停止修補/);
  refused(prepare(box, undefined, "--role", "security"), STOP);
  ok(prepare(box, `${SPEC}\n使用者決定：照原方案繼續`, "--reconfirmed", "照原方案繼續"));
  ok(prepare(box, undefined, "--role", "security"));
  ok(record(box, "pass", "code", "ok", "no"));
  refused(box.pass(), /security/);
  ok(record(box, "pass", "security", "ok"));
  ok(box.pass());
  assert.equal(blocked(box.stop()), false);
});

test("a self review offered from the third failed version on says when a security review still has to follow", (t) => {
  const { last } = failed(t, 3, "yes");
  assert.match(last.next, /只改文件或測試：自審後執行[^；]*--skip-reason[^；]*之後仍要完成 security review/);
  assert.doesNotMatch(failed(t, 3).last.next, /之後仍要完成 security review/);
});

test("a reconfirmed prepare that was cut off is taken up by sending the same spec again, counted once", (t) => {
  const { box } = failed(t, 3);
  box.write("src/other.js", "export const other = 1;\n");
  const before = JSON.parse(readFileSync(box.stateFile(), "utf8"));
  const decided = `${SPEC}\n改用新方案`;
  ok(prepare(box, decided, "--reconfirmed", "改用新方案"));
  // What the state holds when the process ends between its two writes: the new spec, without the brief.
  const cut = JSON.parse(readFileSync(box.stateFile(), "utf8"));
  delete cut.prepared.roles;
  cut.review_prepared_at = before.review_prepared_at;
  writeFileSync(box.stateFile(), JSON.stringify(cut));
  assert.match(box.stop().reason, /規格改變後還沒有重新審查/);
  refused(record(box, "pass", "code", "ok"), /沒有 code 的 brief/);
  refused(box.cli(["review-mark", "--skip-reason", "沒動"]), /規格改變後還沒有重新審查/);
  refused(prepare(box, decided, "--reconfirmed", "改用新方案"), /3 個版本.*拿掉/);
  const next = ok(prepare(box, decided));
  assert.equal(next.json.spec_changed, true);
  assert.equal(next.json.scope, "full");
  assert.deepEqual(box.filesOf(next).map((file) => file.path), ["src/app.js", "src/other.js"]);
  const versions = [ok(record(box, "fail", "code", "[High] 一")).json, fail(box, 11), fail(box, 12)];
  assert.deepEqual(versions.map((item) => item.failed_rounds?.length), [undefined, undefined, 3]);
  assert.deepEqual(versions[2].failed_rounds.map((item) => /-(\w+)$/.exec(item.version)[1]), ["spec2", "spec2", "spec2"], "the spec changed once");
});

test("a prepare names the product files no earlier review covered, once, and still hands out the brief", (t) => {
  const box = sandbox(t);
  box.write("src/shared.js", "export const shared = 1;\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "shared");
  box.start();
  edit(box, 0);
  assert.equal(ok(prepare(box, SPEC)).json.next, undefined, "nothing was reviewed before");
  ok(record(box, "fail", "code", "[High] 起因 1"));

  edit(box, 1);
  box.write("src/shared.js", "export const shared = 2;\n");
  box.write("src/lock.js", "export const lock = 1;\n");
  box.write("tests/lock.test.js", "// 邊界\n");
  box.write("docs/lock.md", "# 鎖\n");
  const grown = ok(prepare(box)).json;
  assert.match(grown.next, /2 個產品檔先前各輪都沒審過：src\/lock\.js、src\/shared\.js。.*Scope.*pause.*詢問使用者/);
  assert.doesNotMatch(grown.next, /lock\.test\.js|lock\.md|app\.js/);
  assert.equal(grown.briefs.length, 1);
  ok(record(box, "fail", "code", "[High] 起因 2"));

  edit(box, 2);
  assert.equal(ok(prepare(box)).json.next, undefined, "each file is named in one round, app.js too after a round at its baseline content");
  ok(record(box, "fail", "code", "[High] 起因 3"));

  box.write("src/other.js", "export const other = 1;\n");
  assert.match(ok(prepare(box, "管理員也能改")).json.next, /1 個產品檔先前各輪都沒審過：src\/other\.js。/, "a changed spec does not hide the growth");
});
