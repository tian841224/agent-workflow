import assert from "node:assert/strict";
import { readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { blocked, sandbox } from "./helpers/worktree.mjs";

// What a review settles once the spec it was made against changed, and what the next brief tells the reviewer.

const prepare = (box, spec, ...args) => box.cli(["review-mark", "--prepare", ...(spec === undefined ? [] : ["--spec", spec]), ...args]);
const record = (box, result = "pass", role = "code", boundary = "no") => box.cli(["review-mark", "--result", result, "--summary", "[High] 舊規格的待修項目", ...(role === "security" ? ["--role", "security"] : ["--security-boundary", boundary])]);
const ok = (result, note) => { assert.equal(result.status, 0, `${note ?? ""} ${result.stdout}${result.stderr}`); return result; };
const refused = (result, message, note) => { assert.notEqual(result.status, 0, `${note ?? ""} ${result.stdout}`); assert.match(result.stdout, message, note); };
const brief = (prepared) => prepared.json.briefs[0].text;
const marked = (prepared) => [prepared.json.spec_changed === true, /^spec_changed: true$/m.test(brief(prepared))];
const paths = (box, prepared) => box.filesOf(prepared).map((file) => file.path);
const patchOf = (prepared) => {
  const value = (name) => brief(prepared).split("\n").find((line) => line.startsWith(`${name}: `))?.slice(name.length + 2);
  const name = value("patch");
  return readFileSync(/[\\/]/.test(name) ? name : `${value("base_dir")}/${name}`, "utf8");
};
const bothPassed = (box, spec) => {
  ok(prepare(box, spec));
  ok(prepare(box, undefined, "--role", "security"));
  ok(record(box, "pass", "code", "yes"));
  ok(record(box, "pass", "security"));
};
const started = (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  return box;
};

test("a changed spec sends the whole change to the reviewer, not only the files edited since the last round", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const canEdit = (role) => role !== \"member\";\n");
  box.write("src/pages/room.jsx", "export const Edit = ({ role }) => role !== \"member\" && <button />;\n");
  ok(prepare(box, "房間設定\n管理員也能改\n成員唯讀"));
  ok(record(box, "fail"));
  box.write("src/app.js", "export const canEdit = (role) => role === \"owner\";\n");
  const next = ok(prepare(box, "房間設定\n只有房主能改\n成員唯讀"));
  assert.equal(next.json.scope, "full");
  assert.deepEqual(paths(box, next), ["src/app.js", "src/pages/room.jsx"]);
  assert.match(patchOf(next), /role === "owner"/);
  assert.match(patchOf(next), /role !== "member" && <button/);
  assert.deepEqual(marked(next), [true, true]);
  assert.match(brief(next), /只有房主能改/);
  assert.doesNotMatch(brief(next), /管理員也能改|舊規格的待修項目|上一輪/);
  ok(record(box, "fail"));
  box.write("src/app.js", "export const canEdit = (role) => role === \"owner\" || false;\n");
  const later = ok(prepare(box));
  assert.equal(later.json.scope, "delta", "the next round under the same spec covers only what changed");
  assert.deepEqual(paths(box, later), ["src/app.js"]);
  assert.deepEqual(marked(later), [false, false]);
  assert.match(brief(later), /上一輪/);
});

test("the UI verification record, line endings and trailing blanks are not part of the spec that is compared", (t) => {
  const box = started(t);
  const ui = "## UI 驗證紀錄\n```sh\n# 開啟首頁\nnpm run dev\n```\n結果：正常";
  for (const [before, after, changed, note] of [
    ["只有房主能改\n成員唯讀", "只有房主能改  \r\n成員唯讀\r\n\r\n", false, "line endings and trailing blanks"],
    ["只有房主能改", `只有房主能改\n\n${ui}`, false, "a record added"],
    [`只有房主能改\n\n${ui}`, "只有房主能改\n\n## UI 驗證紀錄\n第二次操作：正常", false, "a record rewritten"],
    [`只有房主能改\n\n${ui}`, `只有房主能改\n\n${ui.replace("npm run dev", "npm run preview").replace("正常", "按鈕偏移")}`, false, "what follows a comment in the record's code block"],
    [`# 規格\n${ui}\n### 截圖\n一張`, `# 規格\n${ui}\n### 截圖\n兩張`, false, "a deeper heading inside the record"],
    [`# 規格\n${ui}\n## 權限規則\n管理員能改`, `# 規格\n${ui}\n## 權限規則\n只有房主能改`, true, "a section after the record"],
    [`${ui}\n# 規格\n管理員能改`, `${ui}\n# 規格\n只有房主能改`, true, "a higher heading after the record"],
    ["## UI 驗證紀錄\n```sh\nnpm run dev\n## 權限規則\n管理員能改", "## UI 驗證紀錄\n```sh\nnpm run dev\n## 權限規則\n只有房主能改", true, "a section after a code block that was never closed"],
    ["送審附上 UI 驗證紀錄\n管理員能改", "送審附上 UI 驗證紀錄\n只有房主能改", true, "a sentence that names the record"]
  ]) {
    ok(prepare(box, before), note);
    ok(record(box), note);
    const next = ok(prepare(box, after), note);
    assert.deepEqual(marked(next), [changed, changed], note);
    assert.equal(next.json.scope, changed ? "full" : "delta", note);
    assert.ok(brief(next).includes(after), `${note}: the brief carries the latest text in full`);
    ok(record(box), note);
  }
});

test("a spec that names a missing file or holds only the UI verification record is refused and changes nothing", (t) => {
  const box = started(t);
  refused(prepare(box, "docs/typo-spec.md"), /找不到.*docs[\\/]+typo-spec\.md/, "the first spec of a baseline");
  ok(prepare(box, "只有房主能改"));
  ok(record(box));
  ok(box.pass());
  refused(prepare(box, "docs/typo-spec.md"), /找不到.*docs[\\/]+typo-spec\.md/);
  refused(prepare(box, " ../notes/SPEC.TXT "), /找不到/);
  refused(prepare(box, "./my typo spec.md"), /找不到/);
  refused(prepare(box, "/missing dir/spec.md"), /找不到/);
  refused(prepare(box, "C:\\missing dir\\spec.md"), /找不到/);
  refused(prepare(box, "## UI 驗證紀錄\n開啟首頁，正常"), /UI 驗證紀錄/);
  ok(box.pass(), "the pass under the kept spec still holds");
  const kept = ok(prepare(box));
  assert.deepEqual(marked(kept), [false, false]);
  assert.match(brief(kept), /只有房主能改/);
  const existing = join(box.base, "my spec.md");
  writeFileSync(existing, "含空白路徑的規格\n");
  assert.match(brief(ok(prepare(box, existing))), /含空白路徑的規格/, "an existing path with spaces is still read");
  assert.match(brief(ok(prepare(box, "修正索引規則，同步更新 README.md"))), /同步更新 README\.md/, "a single-line sentence ending in .md is inline spec text");
  assert.match(brief(ok(prepare(box, "同步更新，見README.md"))), /見README\.md/, "a single-line sentence with punctuation and no spaces is inline spec text");
  assert.match(brief(ok(prepare(box, "更新 README.md"))), /更新 README\.md/, "a short sentence naming a .md file is inline spec text");
  for (const text of ["同步更新,見README.md", "規格:README.txt"]) {
    assert.ok(brief(ok(prepare(box, text))).includes(text), text);
  }
  assert.match(brief(ok(prepare(box, "規格見下\n細節在 docs/typo-spec.md"))), /細節在 docs\/typo-spec\.md/, "a text of several lines is never a path");
});

test("a file that cannot be read never replaces the approved spec with its name", (t) => {
  const box = started(t);
  box.write("my spec.md", "新規格\n");
  bothPassed(box, "只有房主能改");
  ok(box.pass());
  // Simulate a sharing violation after stat succeeds, including on systems where chmod cannot deny a read.
  const locked = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => {
      if (path === process.env.LOCKED_SPEC) throw Object.assign(new Error("busy"), { code: "EBUSY" });
      return read(path, ...args);
    };
    syncBuiltinESMExports();
  `;
  const env = { LOCKED_SPEC: join(realpathSync.native(box.repo), "my spec.md"), NODE_OPTIONS: `--import=data:text/javascript,${encodeURIComponent(locked)}` };
  const before = readFileSync(box.stateFile(), "utf8");
  refused(box.cli(["review-mark", "--prepare", "--spec", "my spec.md"], { env }), /無法讀取.*my spec\.md/);
  assert.equal(readFileSync(box.stateFile(), "utf8"), before);
  ok(box.pass());
  assert.match(brief(ok(prepare(box))), /只有房主能改/);
});

test("a new spec while both reviewers are at work voids both briefs, and both new briefs say so until they are answered", (t) => {
  const box = started(t);
  ok(prepare(box, "管理員也能改"));
  ok(prepare(box, undefined, "--role", "security"));
  assert.deepEqual(marked(ok(prepare(box, "只有房主能改"))), [true, true], "nothing was recorded yet, and the briefs handed out are void all the same");
  for (const result of ["pass", "fail"]) refused(record(box, result, "security"), /security/, result);
  assert.deepEqual(marked(ok(prepare(box, "只有房主能改"))), [true, true], "a retry before the report");
  assert.deepEqual(marked(ok(prepare(box, undefined, "--role", "security"))), [true, true]);
  ok(record(box, "pass", "code", "no"));
  assert.match(box.stop().reason ?? box.stop().systemMessage, /security/);
  assert.deepEqual(marked(ok(prepare(box, undefined, "--role", "security"))), [true, true], "the code reviewer's answer is not the security reviewer's");
  ok(record(box, "pass", "security"));
  ok(box.pass());
  assert.equal(blocked(box.stop()), false);
});

test("a brief answers for one result: a second one for the same role is refused, and the other role can still report", (t) => {
  const box = started(t);
  ok(prepare(box, "只有房主能改"));
  ok(prepare(box, undefined, "--role", "security"));
  ok(record(box, "fail", "code", "yes"));
  for (const result of ["pass", "fail"]) refused(record(box, result, "code", "yes"), /code.*已經記錄過/, result);
  assert.match(box.stop().systemMessage, /security review 進行中/, "the first result stands");
  ok(record(box, "pass", "security"));
  refused(record(box, "fail", "security"), /security.*已經記錄過/);
  refused(box.pass(), /缺少：code/);
  ok(prepare(box));
  ok(record(box, "pass", "code", "yes"), "a new brief is answered anew");
  refused(record(started(t)), /--prepare/);
});

test("a new spec after every review passed asks both roles again although no file changed", (t) => {
  const box = started(t);
  box.write("src/other.js", "export const other = 1;\n");
  bothPassed(box, "管理員也能改");
  ok(box.pass());
  const next = ok(prepare(box, "只有房主能改"));
  assert.equal(next.json.scope, "full");
  assert.deepEqual(paths(box, next), ["src/app.js", "src/other.js"]);
  assert.match(patchOf(next), /value = 2/);
  assert.match(patchOf(next), /other = 1/);
  refused(box.cli(["review-mark", "--skip-reason", "程式沒動"]), /不能以自審代替/);
  refused(box.pass(), /code、security/);
  ok(record(box, "pass", "code", "no"));
  assert.match(box.stop().reason, /security/, "the security review answered for the earlier spec");
  box.write("docs/log.md", "# 紀錄\n");
  refused(box.pass(), /security/, "a document edit does not bring the earlier pass back");
  refused(prepare(box, undefined, "--role", "security", "--carry-code", "只補漏洞"), /--carry-code/);
  ok(prepare(box));
  const security = ok(prepare(box, undefined, "--role", "security"));
  assert.equal(security.json.scope, "full");
  assert.deepEqual(paths(box, security), ["docs/log.md", "src/app.js", "src/other.js"]);
  assert.deepEqual(marked(security), [true, true]);
  ok(record(box, "pass", "code", "no"));
  ok(record(box, "pass", "security"));
  box.write("docs/log.md", "# 紀錄\n今天完成\n");
  assert.equal(blocked(box.stop()), false, "the final check still answers for the same code, and the passes of the current spec outlast a document edit");
});

test("a new spec cannot go to the security reviewer first, whatever the code review stands at", (t) => {
  const unanswered = started(t);
  ok(prepare(unanswered, "管理員也能改"));
  const passed = started(t);
  bothPassed(passed, "管理員也能改");
  ok(passed.pass());
  for (const [box, args, note] of [[unanswered, [], "code under way"], [passed, [], "code passed"], [passed, ["--carry-code", "只補漏洞"], "carried"]]) {
    refused(prepare(box, "只有房主能改", "--role", "security", ...args), /規格.*先.*--prepare/, note);
    const kept = ok(prepare(box, undefined, "--role", "security"), note);
    assert.match(brief(kept), /管理員也能改/, note);
    assert.deepEqual(marked(kept), [false, false], note);
    if (box === passed) ok(record(box, "pass", "security"), note);
  }
  assert.equal(blocked(passed.stop()), false, "the passes of the kept spec still hold");
  ok(record(unanswered, "pass", "code", "yes"), "the code brief handed out before is still the current one");
});

test("a security review an earlier spec called for stays required when the reviewer of the new spec judges otherwise", (t) => {
  const box = started(t);
  ok(prepare(box, "管理員也能改"));
  ok(record(box, "fail", "code", "yes"));
  ok(prepare(box, "只有房主能改"));
  ok(record(box, "fail", "code", "no"));
  box.write("src/app.js", "export const value = 3;\n");
  refused(box.cli(["review-mark", "--skip-reason", "改好了"]), /不能自審/);
  ok(prepare(box));
  const passed = ok(record(box, "pass", "code", "no"));
  assert.match(passed.json.next, /--prepare --role security/);
  refused(box.pass(), /security/);
});

test("a product self review stays refused after a spec change when the last security review failed", (t) => {
  const box = started(t);
  ok(prepare(box, "管理員也能改"));
  ok(record(box, "pass", "code", "yes"));
  ok(prepare(box, undefined, "--role", "security"));
  ok(record(box, "fail", "security"));
  ok(prepare(box, "只有房主能改"));
  ok(record(box, "pass", "code", "no"));
  box.write("src/app.js", "export const value = 3;\n");
  const denied = box.cli(["review-mark", "--skip-reason", "小修產品程式"]);
  refused(denied, /不能自審.*--prepare/);
  assert.doesNotMatch(denied.json.errors[0], /--carry-code/);
  refused(prepare(box, undefined, "--role", "security"), /code review 還沒有通過/);
  // Reverted product with a test-only addition can still self-review code, while security stays required.
  box.write("src/app.js", "export const value = 2;\n");
  box.write("tests/app.test.js", "// test\n");
  ok(box.cli(["review-mark", "--skip-reason", "只補測試"]));
  refused(box.pass(), /security/);
  ok(prepare(box, undefined, "--role", "security"));
  ok(record(box, "pass", "security"));
  box.write("src/app.js", "// 註解\nexport const value = 2;\n");
  ok(box.cli(["review-mark", "--skip-reason", "安全審查通過後只補註解"]), "once security passes under the new spec, a comment self-review works again");
  ok(box.pass());
});

test("passes recorded before the state kept spec changes stay valid until the spec changes", (t) => {
  const box = started(t);
  bothPassed(box, "管理員也能改");
  ok(box.pass());
  const file = box.stateFile();
  const state = JSON.parse(readFileSync(file, "utf8"));
  state.review_spec = { text: state.review_spec.text, at: state.review_spec.at };
  writeFileSync(file, JSON.stringify(state));
  ok(box.pass());
  assert.deepEqual(marked(ok(prepare(box, "只有房主能改"))), [true, true]);
  ok(record(box, "pass", "code", "no"));
  assert.match(box.stop().reason, /security/);
});

test("the kept spec is used until --spec names it again, whatever happens to the file it came from", (t) => {
  const box = started(t);
  const file = join(box.base, "given.md");
  writeFileSync(file, "只有房主能改\n");
  ok(prepare(box, file));
  ok(record(box));
  writeFileSync(file, "管理員也能改\n");
  const kept = ok(prepare(box));
  assert.deepEqual(marked(kept), [false, false]);
  assert.match(brief(kept), /只有房主能改/);
  assert.deepEqual(marked(ok(prepare(box, file))), [true, true]);
});

test("once a spec is kept, the hints name --spec only for a changed one or a new UI verification record", (t) => {
  const box = started(t);
  assert.match(box.cli(["review-mark", "--prepare"]).json.errors[0], /規格有改或更新 UI 驗證紀錄才重送/);
  const dispatch = () => box.hook("review-guard", { hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: "code-reviewer", prompt: "x" } }).hookSpecificOutput.permissionDecisionReason;
  assert.match(dispatch(), /--prepare --spec </);
  assert.match(box.stop().reason, /--prepare --spec </);
  assert.match(box.pass().stdout, /--prepare --spec </);
  ok(prepare(box, "只有房主能改"));
  ok(record(box, "fail"));
  box.write("src/app.js", "export const value = 3;\n");
  for (const [name, text] of [["dispatch", dispatch()], ["stop", box.stop().reason], ["final check", box.pass().stdout]]) {
    assert.doesNotMatch(text, /--prepare --spec/, name);
    assert.match(text, /--prepare（規格有改才加 --spec <完整規格>，更新 UI 驗證紀錄也算）/, name);
  }
});
