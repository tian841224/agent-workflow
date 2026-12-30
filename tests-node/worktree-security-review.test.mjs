import assert from "node:assert/strict";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { blocked, MODULE_DOC, sandbox } from "./helpers/worktree.mjs";

// The security review, and who has to review a correction made after it.

test("the Claude flow end to end: the hook reads the code reviewer's reply, a yes asks for a security review, and a no does not", (t) => {
  const dispatch = (box, type) => box.hook("review-guard", { hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: type, prompt: "my own notes", run_in_background: true } }).hookSpecificOutput.updatedInput.prompt;
  const reply = (box, type, prompt, text) => box.hook("security-boundary", { hook_event_name: "PostToolUse", tool_name: "Agent", tool_input: { subagent_type: type, prompt }, tool_response: { content: [{ type: "text", text }] } });
  const yes = sandbox(t);
  yes.start();
  yes.write("src/app.js", "export const value = 2;\n");
  assert.equal(yes.prepare().status, 0);
  reply(yes, "code-reviewer", dispatch(yes, "code-reviewer"), "## Findings\nPASS\n資安邊界：是，改動權限檢查\n");
  const passed = yes.cli(["review-mark", "--result", "pass", "--summary", "ok"]);
  assert.equal(passed.status, 0, JSON.stringify(passed.json));
  assert.equal(passed.json.security_boundary, "yes");
  assert.match(passed.json.next, /--prepare --role security/);
  assert.match(yes.stop().reason, /code reviewer 判斷這次改動涉及資安邊界/);
  assert.equal(yes.prepare(["--role", "security"]).status, 0);
  assert.match(dispatch(yes, "security-reviewer"), /^review-brief: [0-9a-f]{12}-security\n/);
  reply(yes, "security-reviewer", "x", "資安邊界：否");
  assert.equal(yes.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "沒有 finding"]).status, 0);
  assert.equal(yes.pass().status, 0);
  assert.equal(blocked(yes.stop()), false);
  const no = sandbox(t);
  no.start();
  no.write("src/app.js", "export const value = 2;\n");
  assert.equal(no.prepare().status, 0);
  reply(no, "code-reviewer", dispatch(no, "code-reviewer"), "## Findings\nPASS\n資安邊界：否，只改常數\n");
  assert.equal(no.cli(["review-mark", "--result", "pass", "--summary", "ok"]).status, 0);
  assert.equal(no.pass().status, 0);
  assert.equal(blocked(no.stop()), false);
});

test("a judgement the hook has read outlives another prepare of the same change", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.prepare().status, 0);
  const brief = box.hook("review-guard", { hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: "code-reviewer", prompt: "x" } }).hookSpecificOutput.updatedInput.prompt;
  box.hook("security-boundary", { hook_event_name: "PostToolUse", tool_name: "Agent", tool_input: { subagent_type: "code-reviewer", prompt: brief }, tool_response: { content: [{ type: "text", text: "PASS\n資安邊界：是，改動權限檢查" }] } });
  assert.equal(box.prepare(["--brief-output", "file"]).status, 0);
  const recorded = box.cli(["review-mark", "--result", "pass", "--summary", "ok"]);
  assert.equal(recorded.status, 0, "neither the dispatch nor the judgement has to be repeated");
  assert.equal(recorded.json.security_boundary, "yes");
});

test("a code review that judges the change to touch the security boundary requires a security review before the stop", (t) => {
  const box = sandbox(t);
  box.write("src/auth.js", "export const login = () => true;\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "auth");
  box.start();
  box.write("src/auth.js", "export const login = () => false;\n");
  const invalidRole = box.cli(["review-mark", "--result", "pass", "--role", "other", "--summary", "ok"]);
  assert.notEqual(invalidRole.status, 0);
  assert.match(invalidRole.json.errors[0], /--role 必須是 code 或 security/);
  assert.match(invalidRole.json.errors[0], /\n用法範例：agent-workflow review-mark /);
  assert.equal(box.review("code ok", "pass", "yes").status, 0);
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /--role security/);
  assert.match(held.reason, /code reviewer 判斷這次改動涉及資安邊界/);
  assert.match(held.reason, /修正後依修正內容派 reviewer/);
  assert.match(held.reason, /--result pass --role security --summary/);
  const refused = box.pass();
  assert.notEqual(refused.status, 0, "the final check waits for the security review too");
  assert.match(refused.json.errors[0], /缺少：security/);
  const secPrepare = box.prepare(["--role", "security"]);
  assert.equal(secPrepare.status, 0, secPrepare.stdout + secPrepare.stderr);
  assert.equal(secPrepare.json.scope, "full", "security review gets the full scope even after the code review passed");
  assert.deepEqual(box.filesOf(secPrepare).map((file) => file.path), ["src/auth.js"]);
  const secOnly = box.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "security ok"]);
  assert.equal(secOnly.status, 0, secOnly.stdout + secOnly.stderr);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("a path that looks like a security boundary asks for nothing when the code reviewer judged otherwise", (t) => {
  const box = sandbox(t);
  box.write("src/auth.js", "export const login = () => true;\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "auth");
  box.start();
  box.write("src/auth.js", "export const login = () => false;\n");
  box.write("adapters/claude/settings.json", "{}\n");
  box.write(".github/workflows/ci.yml", "name: ci\n");
  assert.equal(box.review("only a rename", "pass", "no").status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("a security finding is fixed through the ordinary flow: a delta code review, then a delta security review of the fix", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review("code ok", "pass", "yes").status, 0);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  assert.equal(box.cli(["review-mark", "--result", "fail", "--role", "security", "--summary", "[High] F1 value 沒有驗證"]).status, 0, "the reviewer's findings are recorded first");
  box.write("src/app.js", "export const value = 3; // the fix for the security finding\n");
  const unreviewed = box.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "修了 value 的驗證"]);
  assert.notEqual(unreviewed.status, 0, "the fix has not been seen by any reviewer");
  assert.match(unreviewed.json.errors[0], /code or documents changed after the last review-mark --prepare/);
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /- review：/);
  const codeRound = box.prepare();
  assert.equal(codeRound.json.scope, "delta");
  assert.deepEqual(box.filesOf(codeRound).map((file) => file.path), ["src/app.js"]);
  assert.equal(box.cli(["review-mark", "--result", "pass", "--summary", "fix ok", "--security-boundary", "no"]).status, 0);
  const securityRound = box.prepare(["--role", "security"]);
  assert.equal(securityRound.status, 0);
  assert.equal(securityRound.json.scope, "delta");
  assert.match(securityRound.json.briefs[0].text, /F1 value 沒有驗證/, "the security reviewer checks its own findings against the fix");
  assert.equal(box.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "F1 已修正"]).status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("a security pass on code that changed after the security prepare is refused when no security finding was recorded, so the code review cannot be bypassed", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review("code ok", "pass", "yes").status, 0);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  box.write("src/app.js", "export const value = 3; // never seen by any reviewer\n");
  const refused = box.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "沒有 finding"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.json.errors[0], /code or documents changed after the last review-mark --prepare/);
  assert.notEqual(box.pass().status, 0, "the unreviewed code still has no review");
  const retried = box.cli(["review-mark", "--result", "fail", "--role", "security", "--summary", "[High] late"]);
  assert.notEqual(retried.status, 0, "a fail record is bound to what was prepared too");
});

test("a security pass needs a security prepare, and that prepare needs a code review that passed or is under way", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const early = box.prepare(["--role", "security"]);
  assert.notEqual(early.status, 0);
  assert.match(early.json.errors[0], /code review 還沒有通過/);
  assert.equal(box.prepare().status, 0);
  const unprepared = box.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "ok"]);
  assert.notEqual(unprepared.status, 0);
  assert.match(unprepared.json.errors[0], /--prepare --role security/);
  assert.equal(box.cli(["review-mark", "--result", "pass", "--summary", "ok", "--security-boundary", "yes"]).status, 0);
  assert.notEqual(box.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "ok"]).status, 0, "still no security prepare");
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  assert.equal(box.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "ok"]).status, 0);
});

// A spec that already names a security boundary sends the first version to both reviewers at once.
const firstRound = (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/auth.js", "export const login = () => false;\n");
  assert.equal(box.prepare().status, 0);
  const prepared = box.prepare(["--role", "security"]);
  assert.equal(prepared.status, 0, prepared.stdout);
  assert.equal(prepared.json.scope, "full");
  const code = (result, boundary) => box.cli(["review-mark", "--result", result, "--summary", "[High] 一般結論", "--security-boundary", boundary]);
  const security = (result) => box.cli(["review-mark", "--result", result, "--role", "security", "--summary", "[High] 資安結論"]);
  return { ...box, code, security };
};

test("a security brief from before the baseline was rebuilt does not come back when only the code review is prepared again", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const dispatch = (type) => box.hook("review-guard", { hook_event_name: "PreToolUse", tool_name: "Agent", tool_input: { subagent_type: type, prompt: "x" } }).hookSpecificOutput;
  const prepared = () => JSON.parse(readFileSync(box.stateFile(), "utf8")).prepared;
  assert.equal(box.prepare().status, 0);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  assert.equal(dispatch("security-reviewer").permissionDecision, "allow");
  const before = prepared().fingerprint;
  box.write("src/unrelated.js", "export const other = 1;\n");
  box.git("add", "src/unrelated.js");
  box.git("commit", "-q", "-m", "unrelated");
  assert.match(box.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "ok"]).json.errors[0], /baseline was rebuilt/);
  assert.equal(box.prepare().status, 0);
  assert.equal(prepared().fingerprint, before, "the change under review is the same one");
  const refused = dispatch("security-reviewer");
  assert.equal(refused.permissionDecision, "deny");
  assert.match(refused.permissionDecisionReason, /還沒有 security 的 brief/);
  assert.match(box.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "ok"]).json.errors[0], /沒有 security 的 brief/);
  assert.equal(box.cli(["review-mark", "--result", "pass", "--summary", "ok", "--security-boundary", "yes"]).status, 0);
  const held = box.stop();
  assert.equal(held.decision, "block", JSON.stringify(held));
  assert.match(held.reason, /--prepare --role security/);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  assert.equal(dispatch("security-reviewer").permissionDecision, "allow");
  assert.equal(box.cli(["review-mark", "--result", "pass", "--role", "security", "--summary", "ok"]).status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("the first version can go to both reviewers at once, and both have to pass, in either order", (t) => {
  for (const order of [["code", "security"], ["security", "code"]]) for (const boundary of ["yes", "no"]) {
    const box = firstRound(t);
    const record = { code: () => box.code("pass", boundary), security: () => box.security("pass") };
    const name = `${order.join(" then ")}, boundary ${boundary}`;
    assert.equal(record[order[0]]().status, 0, name);
    assert.match(box.pass().json.errors[0], new RegExp(`缺少：${order[1]}`), name);
    const waiting = box.stop();
    assert.equal(blocked(waiting), false, name);
    assert.match(waiting.systemMessage, new RegExp(`${order[1]} review 進行中`), name);
    assert.equal(record[order[1]]().status, 0, name);
    assert.equal(box.pass().status, 0, name);
    assert.equal(blocked(box.stop()), false, name);
  }
});

test("a security review once prepared has to be answered, whatever the code reviewer said and whatever changed since", (t) => {
  assert.match(firstRound(t).code("pass", "no").json.next, /仍須完成 Security Review。等 security-reviewer 回報後記錄結果/);
  for (const [name, goOn] of [
    ["a self review of added tests", (box) => {
      assert.equal(box.code("pass", "no").status, 0);
      box.write("src/auth.test.js", "// test\n");
      return box.cli(["review-mark", "--skip-reason", "只補測試"]);
    }],
    ["another code review of a changed program", (box) => {
      box.write("src/auth.js", "export const login = () => null;\n");
      assert.equal(box.prepare().status, 0);
      return box.code("pass", "no");
    }]
  ]) {
    const box = firstRound(t);
    assert.equal(goOn(box).status, 0, name);
    assert.match(box.pass().json.errors[0], /缺少：security/, name);
    const held = box.stop();
    assert.equal(blocked(held), true, name);
    assert.match(held.reason, /--prepare --role security/, name);
    assert.doesNotMatch(held.reason, /code reviewer 判斷這次改動涉及資安邊界/, "the code reviewer said no");
    assert.equal(box.prepare(["--role", "security"]).status, 0, name);
    assert.equal(box.security("pass").status, 0, name);
    assert.equal(box.pass().status, 0, name);
  }
});

test("an older security pass does not answer for a security review prepared after it", (t) => {
  const box = afterSecurity(t, "pass");
  box.write("src/upload.js", "export const unzip = (file, options) => file;\n");
  assert.equal(box.prepare().status, 0);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  assert.equal(box.code("pass", "no").status, 0);
  box.write("src/upload.js", "export const unzip = (file, options, limit) => file;\n");
  assert.equal(box.prepare().status, 0);
  assert.equal(box.code("pass", "no").status, 0);
  assert.match(box.pass().json.errors[0], /缺少：security/);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  assert.equal(box.security("pass").status, 0);
  assert.equal(box.pass().status, 0);
});

test("a self review does not stand in for the code review of a change a security review was prepared for", (t) => {
  const box = firstRound(t);
  box.write("src/auth.js", "export const login = () => null;\n");
  assert.equal(box.prepare().status, 0);
  const refused = box.cli(["review-mark", "--skip-reason", "小修改"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.json.errors[0], /code-reviewer 的結果還沒有記錄/);
});

test("a security review asked for after a valid self review leaves that self review standing", (t) => {
  for (const result of ["pass", "fail"]) {
    const box = sandbox(t);
    box.start();
    box.write("src/app.js", "export const value = 2;\n");
    assert.equal(box.review("[High] 註解與行為不符", "fail").status, 0);
    box.write("src/app.js", "// 兩倍\nexport const value = 2;\n");
    assert.equal(box.cli(["review-mark", "--skip-reason", "只改註解"]).status, 0);
    assert.equal(box.securityReview("[High] 結論", result).status, 0);
    if (result === "pass") { assert.equal(box.pass().status, 0); continue; }
    box.write("src/app.js", "// 兩倍\nexport const value = 3;\n");
    const carried = box.cli(["review-mark", "--prepare", "--role", "security", "--carry-code", "只改漏洞本身"]);
    assert.equal(carried.status, 0, carried.stdout);
  }
});

test("a first version both reviewers fail is one failed round, and its fix goes through the ordinary ways", (t) => {
  const box = firstRound(t);
  assert.match(box.code("fail", "yes").json.next, /等 security-reviewer 回報並記錄結果後再修正/);
  assert.match(box.security("fail").json.next, /同一則回應派 code-reviewer 與 security-reviewer/);
  box.write("src/auth.js", "export const login = () => null;\n");
  assert.equal(box.prepare().json.scope, "delta");
  assert.equal(box.prepare(["--role", "security"]).json.scope, "delta");
  assert.doesNotMatch(box.code("fail", "yes").json.next, /停止修補/, "two versions failed, not three");
  assert.equal(box.security("pass").status, 0);
});

test("a yes from an earlier round stays when the next round, which only sees the delta, says no", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.cli(["review-mark", "--prepare", "--spec", box.specFile]).status, 0);
  assert.equal(box.cli(["review-mark", "--result", "fail", "--summary", "[High] fix F1", "--security-boundary", "yes"]).status, 0);
  box.write("src/app.js", "export const value = 3;\n");
  const delta = box.review("fixed", "pass", "no");
  assert.equal(delta.status, 0);
  assert.equal(delta.json.security_boundary, "no");
  assert.match(delta.json.next, /本輪審查判定未涉及新的資安變更，但這次任務先前已列為需要資安審查，仍須完成 Security Review。/);
  assert.match(delta.json.next, /--prepare --role security/);
  assert.match(box.stop().reason, /這次任務先前已列為需要資安審查，仍須完成 Security Review/);
  const refused = box.pass();
  assert.notEqual(refused.status, 0);
  assert.match(refused.json.errors[0], /缺少：security/);
});

test("--skip-reason does not bypass a security review the code reviewer asked for", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/authHandler.ts", "export const verify = () => true;\n");
  assert.equal(box.cli(["review-mark", "--prepare", "--spec", box.specFile]).status, 0);
  assert.equal(box.cli(["review-mark", "--result", "fail", "--summary", "[High] needs a security look", "--security-boundary", "yes"]).status, 0);
  for (const change of [undefined, "export const verify = () => null;\n"]) {
    if (change) box.write("src/authHandler.ts", change);
    const refused = box.cli(["review-mark", "--skip-reason", "non-logic"]);
    assert.notEqual(refused.status, 0, "with or without a product change, the failed code review stays open");
    assert.match(refused.json.errors[0], /資安邊界/);
    assert.match(refused.json.errors[0], /review-mark --prepare/);
    assert.match(box.pass().json.errors[0], /缺少：code/);
    assert.equal(box.stop().decision, "block");
    assert.notEqual(box.prepare(["--role", "security"]).status, 0, "the first security review still waits for a passed code review");
  }
});

test("once tests answered the code review and the security review passed, a comment is closed by a self review", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/auth.js", "export const login = () => false;\n");
  assert.equal(box.review("[High] F1 缺少測試", "fail", "yes").status, 0);
  box.write("src/auth.test.js", "// test\n");
  assert.equal(box.cli(["review-mark", "--skip-reason", "F1 已補測試"]).status, 0);
  assert.equal(box.securityReview().status, 0);
  box.write("src/auth.js", "// 登入一律失敗\nexport const login = () => false;\n");
  assert.equal(box.cli(["review-mark", "--skip-reason", "只補註解"]).status, 0);
  assert.equal(box.pass().status, 0);
});

test("a document-only fix after the code and security reviews passed keeps both passes: no second review", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/auth.js", "export const login = () => false;\n");
  assert.equal(box.review("code ok", "pass", "yes").status, 0);
  assert.equal(box.securityReview().status, 0);
  box.write("docs/modules/app.md", `${MODULE_DOC}\n補上登入失敗的說明。\n`);
  const checked = box.pass();
  assert.equal(checked.status, 0, "the documents changed after the passes, the code did not: " + checked.stdout + checked.stderr);
  assert.equal(blocked(box.stop()), false);
});

test("a self review of tests does not replace the first security review", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/auth.js", "export const login = () => false;\n");
  assert.equal(box.review("[High] F1 缺少測試", "fail", "yes").status, 0);
  box.write("src/auth.test.js", "// test\n");
  const marked = box.cli(["review-mark", "--skip-reason", "F1 已補測試"]);
  assert.equal(marked.status, 0);
  assert.match(marked.json.next, /--prepare --role security/);
  assert.match(box.pass().json.errors[0], /缺少：security/);
  assert.equal(box.securityReview().status, 0);
  assert.equal(box.pass().status, 0);
});

test("a security fail is closed by a self review only when the product stayed as it was", (t) => {
  for (const [path, content, status] of [["src/auth.test.js", "// 權限被拒的測試\n", 0], ["src/auth.js", "// 說明\nexport const login = () => false;\n", 1]]) {
    const box = sandbox(t);
    box.start();
    box.write("src/auth.js", "export const login = () => false;\n");
    assert.equal(box.review("code ok", "pass", "yes").status, 0);
    assert.equal(box.securityReview("[High] F1 缺少權限被拒的測試", "fail").status, 0);
    box.write(path, content);
    const marked = box.cli(["review-mark", "--skip-reason", "F1 已處理"]);
    assert.equal(marked.status, status, path);
    if (status) assert.match(marked.json.errors[0], /--carry-code/);
    assert.equal(box.pass().status, status, path);
    assert.equal(box.prepare(["--role", "security"]).status === 0, !status, "a product change goes to the reviewers of its kind");
  }
});

// After a security review, each correction goes to the reviewer of its kind.
const afterSecurity = (t, securityResult = "fail") => {
  const box = sandbox(t);
  box.start();
  box.write("src/upload.js", "export const unzip = (file) => file;\n");
  assert.equal(box.review("code ok", "pass", "yes").status, 0);
  assert.equal(box.securityReview("[High] F1 解壓沒有上限", securityResult).status, 0);
  const carry = (reason = "只加解壓上限") => box.cli(["review-mark", "--prepare", "--role", "security", "--carry-code", reason]);
  const security = (result, ...args) => box.cli(["review-mark", "--result", result, "--role", "security", "--summary", "[High] 資安結論", ...args]);
  const code = (result, boundary) => box.cli(["review-mark", "--result", result, "--summary", "[High] 一般結論", "--security-boundary", boundary]);
  return { ...box, carry, security, code };
};

test("a fix of the security finding alone goes back to the security reviewer only, as often as it takes", (t) => {
  const box = afterSecurity(t);
  box.write("src/upload.js", "export const unzip = (file, limit = 10) => file;\n");
  assert.match(box.stop().reason, /--carry-code/);
  const prepared = box.carry();
  assert.equal(prepared.status, 0, JSON.stringify(prepared.json));
  assert.match(prepared.json.briefs[0].text, /正常行為/);
  assert.match(prepared.json.briefs[0].text, /需要一般審查：是／否/);
  assert.doesNotMatch(prepared.json.briefs[0].text, /只加解壓上限/, "the main agent's own account stays out of the brief");
  assert.match(box.stop().systemMessage, /security review 進行中/);
  const unanswered = box.security("fail");
  assert.notEqual(unanswered.status, 0);
  assert.match(unanswered.json.errors[0], /--code-review yes\|no/);
  assert.equal(box.security("fail", "--code-review", "no").status, 0);
  box.write("src/upload.js", "export const unzip = (file, limit = 5) => file;\n");
  assert.equal(box.carry("調整同一個上限").status, 0);
  assert.equal(box.security("pass", "--code-review", "no").status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("after a failed final check, an unchanged program is checked again directly and a security-only fix needs the security reviewer alone", (t) => {
  const box = afterSecurity(t, "pass");
  assert.notEqual(box.fail().status, 0);
  assert.equal(box.pass().status, 0, "nothing changed, so no review is asked for again");
  assert.notEqual(box.fail().status, 0);
  box.write("src/upload.js", "export const unzip = (file, limit = 10) => file;\n");
  assert.match(box.pass().json.errors[0], /review/);
  assert.equal(box.carry().status, 0);
  assert.equal(box.security("pass", "--code-review", "no").status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("a security reviewer that asks for a code review keeps it required, and a self review cannot answer it", (t) => {
  const box = afterSecurity(t);
  box.write("src/upload.js", "export const unzip = (file, limit = 10) => file;\n");
  assert.equal(box.carry().status, 0);
  const passed = box.security("pass", "--code-review", "yes");
  assert.equal(passed.status, 0, JSON.stringify(passed.json));
  assert.match(passed.json.next, /--prepare/);
  assert.match(box.pass().json.errors[0], /缺少：code/);
  assert.match(box.stop().reason, /security-reviewer 判斷/);
  const refused = box.cli(["review-mark", "--skip-reason", "沒有邏輯變更"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.json.errors[0], /需要一般審查/);
  assert.match(box.pass().json.errors[0], /缺少：code/);
  assert.equal(box.prepare().status, 0);
  assert.equal(box.code("pass", "no").status, 0);
  assert.equal(box.pass().status, 0);
});

test("a fix that reaches both kinds is reviewed by both at once, and both have to pass", (t) => {
  const box = afterSecurity(t);
  box.write("src/upload.js", "export const unzip = (file, options) => file;\n");
  assert.notEqual(box.prepare(["--role", "security"]).status, 0, "without a code review under way or a carried one");
  assert.equal(box.prepare().status, 0);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  assert.match(box.stop().systemMessage, /code、security review 進行中/);
  assert.equal(box.code("pass", "no").status, 0);
  assert.match(box.pass().json.errors[0], /缺少：security/, "the other reviewer has not answered");
  assert.match(box.stop().systemMessage, /security review 進行中/);
  assert.equal(box.security("pass").status, 0);
  assert.equal(box.pass().status, 0);
});

test("a self review cannot answer for the reviewer that has not reported while the other one has", (t) => {
  for (const result of ["pass", "fail"]) {
    const box = afterSecurity(t);
    box.write("src/upload.js", "export const unzip = (file, options) => file;\n");
    assert.equal(box.prepare().status, 0);
    assert.equal(box.prepare(["--role", "security"]).status, 0);
    assert.equal(box.security(result).status, 0);
    box.write("src/upload.test.js", "// test\n");
    const refused = box.cli(["review-mark", "--skip-reason", "已補測試"]);
    assert.notEqual(refused.status, 0, `security ${result}`);
    assert.match(refused.json.errors[0], /code-reviewer/);
    assert.match(box.pass().json.errors[0], /缺少：code/);
  }
  const box = afterSecurity(t, "pass");
  box.write("src/upload.js", "export const unzip = (file, options) => file;\n");
  assert.equal(box.prepare().status, 0);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  assert.equal(box.code("pass", "no").status, 0);
  box.write("docs/modules/app.md", `${MODULE_DOC}\n選項說明\n`);
  const refused = box.cli(["review-mark", "--skip-reason", "只補文件"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.json.errors[0], /security-reviewer/);
  assert.match(box.pass().json.errors[0], /缺少：.*security/);
});

test("a self review is refused while a review of the fix is under way, whether or not any reviewer has reported", (t) => {
  const FIX = "export const unzip = (file, limit = 10) => file;\n";
  for (const [name, securityResult, prepare, role] of [
    ["the security review alone", "pass", (box) => box.carry(), "security"],
    ["both, after a security pass", "pass", (box) => { box.prepare(); return box.prepare(["--role", "security"]); }, "code"],
    ["both, after a security fail", "fail", (box) => { box.prepare(); return box.prepare(["--role", "security"]); }, "code"]
  ]) {
    const box = afterSecurity(t, securityResult);
    box.write("src/upload.js", FIX);
    assert.equal(prepare(box).status, 0, name);
    box.write("src/upload.test.js", "// test\n");
    const refused = box.cli(["review-mark", "--skip-reason", "只補測試"]);
    assert.notEqual(refused.status, 0, name);
    assert.match(refused.json.errors[0], new RegExp(`${role}-reviewer 的結果還沒有記錄`), name);
    assert.notEqual(box.pass().status, 0, name);
  }
});

test("preparing again does not let a self review answer for a code review that never reported", (t) => {
  const box = afterSecurity(t, "pass");
  box.write("src/upload.js", "export const unzip = (file, options) => file;\n");
  assert.equal(box.prepare().status, 0);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  assert.equal(box.security("pass").status, 0);
  box.write("src/upload.test.js", "// test\n");
  assert.equal(box.prepare().status, 0);
  const refused = box.cli(["review-mark", "--skip-reason", "只補測試"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.json.errors[0], /code-reviewer 的結果還沒有記錄/);
});

test("a code review that never reported is not carried over by the security review of a later version", (t) => {
  const box = afterSecurity(t, "fail");
  box.write("src/upload.js", "export const unzip = (file, options) => file;\n");
  assert.equal(box.prepare().status, 0);
  box.write("src/upload.js", "export const unzip = (file, { limit }) => file;\n");
  const refused = box.carry();
  assert.notEqual(refused.status, 0);
  assert.match(refused.json.errors[0], /還沒有記錄結果，不能沿用/);
  assert.doesNotMatch(box.prepare(["--role", "security"]).json.errors[0], /--carry-code/);
  assert.doesNotMatch(box.stop().reason, /--carry-code/, "a way that would be refused is not listed");
});

test("a self review recorded before a code review was prepared does not outlast it", (t) => {
  const box = afterSecurity(t, "pass");
  box.write("src/upload.test.js", "// test\n");
  assert.equal(box.cli(["review-mark", "--skip-reason", "只補測試"]).status, 0);
  box.write("src/upload.js", "export const unzip = (file, options) => file;\n");
  assert.equal(box.prepare().status, 0);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  box.write("src/upload.js", "export const unzip = (file, { limit }) => file;\n");
  assert.equal(box.prepare().status, 0);
  assert.notEqual(box.cli(["review-mark", "--skip-reason", "小修改"]).status, 0);
  assert.match(box.pass().json.errors[0], /缺少：code、security/);
});

test("a code review under way on a document edit stays required after the security review beside it passed", (t) => {
  const box = afterSecurity(t, "pass");
  box.write("docs/modules/app.md", `${MODULE_DOC}\n上限說明\n`);
  assert.equal(box.prepare().status, 0);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  assert.equal(box.security("pass").status, 0);
  assert.match(box.pass().json.errors[0], /缺少：code/);
  assert.equal(box.code("pass", "no").status, 0);
  assert.equal(box.pass().status, 0);
});

test("tests added while the first security review is under way are closed by a self review, and the security review still comes", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/auth.js", "export const login = () => false;\n");
  assert.equal(box.review("code ok", "pass", "yes").status, 0);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  box.write("src/auth.test.js", "// test\n");
  assert.equal(box.cli(["review-mark", "--skip-reason", "只補測試"]).status, 0);
  assert.match(box.pass().json.errors[0], /缺少：security/);
  assert.equal(box.securityReview().status, 0);
  assert.equal(box.pass().status, 0);
});

test("a security review prepared after the passes has to be answered, with or without a document edit in between", (t) => {
  for (const [edited, result, note] of [[true, "pass", "沒有 finding"], [true, "fail", "[High] F1"], [false, "pass", "沒有 finding"], [false, "fail", "[High] F1"]]) {
    const box = afterSecurity(t, "pass");
    if (edited) box.write("docs/modules/app.md", `${MODULE_DOC}\n登入說明\n`);
    assert.equal(box.prepare(["--role", "security"]).status, 0);
    const early = box.pass();
    assert.notEqual(early.status, 0, "the reviewer has not reported");
    assert.match(early.json.errors[0], /缺少：security/);
    assert.doesNotMatch(early.json.errors[0], /缺少：code/, "the code review still holds");
    const resumed = box.start({ source: "resume" }).hookSpecificOutput.additionalContext;
    assert.match(resumed, /最近一次準備的 security review 還沒有記錄結果/);
    assert.doesNotMatch(resumed, /security review 結果是 fail/, "nothing failed");
    const waiting = box.stop();
    assert.equal(blocked(waiting), false);
    assert.match(waiting.systemMessage, /security review 進行中/);
    assert.equal(box.cli(["review-mark", "--result", result, "--role", "security", "--summary", note]).status, 0);
    assert.equal(box.pass().status === 0, result === "pass", result);
  }
});

test("a document edit made while the security review is under way leaves the passed code review standing", (t) => {
  const laterRound = (path, content) => {
    const box = afterSecurity(t, "pass");
    box.write(path, content);
    assert.equal(box.prepare().status, 0);
    assert.equal(box.prepare(["--role", "security"]).status, 0);
    return box;
  };
  for (const [name, box, boundary] of [
    ["the first round", firstRound(t), "yes"],
    ["a later round", laterRound("src/upload.js", "export const unzip = (file, options) => file;\n"), "no"],
    ["a later round on the boundary", laterRound("src/upload.js", "export const unzip = (file, options) => file;\n"), "yes"],
    ["a later round with a protected file", laterRound("db/schema.sql", "select 1;\n"), "no"]
  ]) {
    assert.equal(box.code("pass", boundary).status, 0, name);
    box.write("docs/modules/app.md", `${MODULE_DOC}\n登入說明\n`);
    assert.match(box.pass().json.errors[0], /缺少：security。/, `${name}: only the review that has not reported`);
    const prepared = box.prepare(["--role", "security"]);
    assert.equal(prepared.status, 0, `${name}: ${prepared.stdout}`);
    assert.equal(box.security("pass").status, 0, name);
    assert.equal(box.pass().status, 0, name);
  }
});

test("a document edit does not carry a code review that failed or that is under way again", (t) => {
  const failed = firstRound(t);
  assert.equal(failed.code("fail", "yes").status, 0);
  failed.write("docs/modules/app.md", `${MODULE_DOC}\n登入說明\n`);
  assert.match(failed.pass().json.errors[0], /缺少：code、security/);
  const again = firstRound(t);
  assert.equal(again.code("pass", "yes").status, 0);
  again.write("docs/modules/app.md", `${MODULE_DOC}\n登入說明\n`);
  assert.equal(again.prepare().status, 0);
  assert.match(again.pass().json.errors[0], /缺少：code、security/);
  const resumed = again.start({ source: "resume" }).hookSpecificOutput.additionalContext;
  assert.match(resumed, /最近一次準備的 code review 還沒有記錄結果/);
  assert.doesNotMatch(resumed, /結果是 fail/, "nothing failed");
});

test("another security review after a document edit does not reopen the passed code review", (t) => {
  for (const result of ["pass", "fail"]) {
    const box = afterSecurity(t, "pass");
    box.write("docs/modules/app.md", `${MODULE_DOC}\n登入說明\n`);
    assert.equal(box.securityReview("[High] F1", result).status, 0);
    if (result === "pass") { assert.equal(box.pass().status, 0); continue; }
    box.write("src/upload.js", "export const unzip = (file, limit = 10) => file;\n");
    const carried = box.carry();
    assert.equal(carried.status, 0, JSON.stringify(carried.json));
  }
});

test("a code review that fails first leaves the stop waiting for the security review beside it", (t) => {
  const box = afterSecurity(t);
  box.write("src/upload.js", "export const unzip = (file, options) => file;\n");
  assert.equal(box.prepare().status, 0);
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  assert.equal(box.code("fail", "no").status, 0);
  const waiting = box.stop();
  assert.equal(blocked(waiting), false);
  assert.match(waiting.systemMessage, /security review 進行中/);
  assert.equal(box.security("pass").status, 0);
  assert.equal(blocked(box.stop()), true, "with both answered the fail has to be corrected");
});

test("after a security pass an ordinary fix needs the code reviewer alone, unless the boundary or a protected file is touched", (t) => {
  for (const [name, path, boundary, missing] of [["ordinary", "src/sort.js", "no", undefined], ["boundary", "src/sort.js", "yes", "security"], ["configuration", "config/upload.yaml", "no", "security"]]) {
    const box = afterSecurity(t, "pass");
    box.write(path, "limit\n");
    assert.equal(box.prepare().status, 0, name);
    const passed = box.code("pass", boundary);
    assert.equal(passed.status, 0, name);
    const checked = box.pass();
    if (missing) {
      assert.match(passed.json.next, /--prepare --role security/, name);
      assert.match(checked.json.errors[0], /缺少：security/, name);
    } else {
      assert.equal(passed.json.next, undefined, name);
      assert.equal(checked.status, 0, name);
      assert.equal(blocked(box.stop()), false, name);
    }
  }
});

test("a self review on the very version a code review judged keeps every later check working, also across a commit", (t) => {
  for (const committed of [false, true]) {
    const box = afterSecurity(t, "pass");
    box.write("src/sort.js", "1\n");
    assert.equal(box.prepare().status, 0);
    assert.equal(box.code("pass", "no").status, 0);
    assert.equal(box.cli(["review-mark", "--skip-reason", "另外核對過文案"]).status, 0);
    if (committed) {
      box.git("add", "-A");
      box.git("commit", "-qm", "work");
    } else assert.equal(box.pass().status, 0);
    assert.doesNotMatch(box.stop().systemMessage ?? "", /無法檢查/);
    box.write("src/sort.js", "2\n");
    assert.equal(blocked(box.stop()), true, "the next change is checked from a rebuilt baseline");
  }
});

test("a document named like a configuration file neither repeats the security review nor stops a carried code review", (t) => {
  const ordinary = afterSecurity(t, "pass");
  ordinary.write("src/sort.js", "1\n");
  ordinary.write("docs/config.md", "# 設定說明\n");
  assert.equal(ordinary.prepare().status, 0);
  assert.equal(ordinary.code("pass", "no").json.next, undefined);
  assert.equal(ordinary.pass().status, 0);

  const security = afterSecurity(t);
  security.write("src/upload.js", "export const unzip = (file, limit = 10) => file;\n");
  security.write("docs/config.md", "# 設定說明\n");
  const carried = security.carry();
  assert.equal(carried.status, 0, JSON.stringify(carried.json));
});

test("a security pass that carried the code review does not cover a fail of the same version's code review", (t) => {
  const box = afterSecurity(t);
  box.write("src/upload.js", "export const unzip = (file, limit = 10) => file;\n");
  assert.equal(box.carry().status, 0);
  assert.equal(box.prepare().status, 0);
  assert.equal(box.code("fail", "no").status, 0);
  assert.equal(box.security("pass", "--code-review", "no").status, 0);
  assert.match(box.pass().json.errors[0], /缺少：code/);
  assert.equal(blocked(box.stop()), true);
});

test("taking a reviewed protected file back is a change a self review cannot cover", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/a.js", "1\n");
  box.write("config/access.yaml", "deny: all\n");
  assert.equal(box.review("code ok", "pass", "yes").status, 0);
  assert.equal(box.securityReview().status, 0);
  rmSync(join(box.repo, "config/access.yaml"));
  const refused = box.cli(["review-mark", "--skip-reason", "移除多餘設定"]);
  assert.notEqual(refused.status, 0);
  assert.match(refused.json.errors[0], /config\/access\.yaml/);
  assert.match(box.pass().json.errors[0], /缺少/);
});

test("a yes in any round after the security pass keeps the security review required", (t) => {
  const box = afterSecurity(t, "pass");
  box.write("src/sort.js", "1\n");
  assert.equal(box.prepare().status, 0);
  assert.equal(box.code("fail", "yes").status, 0);
  box.write("src/sort.js", "2\n");
  assert.equal(box.prepare().status, 0);
  assert.equal(box.code("pass", "no").status, 0);
  assert.match(box.pass().json.errors[0], /缺少：security/);
});

test("a code review is carried over only from a passed one, after a security review, and never across a protected file", (t) => {
  const first = sandbox(t);
  first.start();
  first.write("src/upload.js", "1\n");
  assert.equal(first.review("code ok", "pass", "yes").status, 0);
  first.write("src/upload.js", "2\n");
  assert.match(first.cli(["review-mark", "--prepare", "--role", "security", "--carry-code", "小改"]).json.errors[0], /第一次 security review/);

  const failed = afterSecurity(t);
  failed.write("src/upload.js", "export const unzip = null;\n");
  assert.equal(failed.prepare().status, 0);
  assert.equal(failed.code("fail", "no").status, 0);
  failed.write("src/upload.js", "export const unzip = (file) => [file];\n");
  assert.match(failed.carry().json.errors[0], /code review 沒有通過/);
  assert.doesNotMatch(failed.prepare(["--role", "security"]).json.errors[0], /--carry-code/);

  const migration = afterSecurity(t);
  migration.write("src/upload.js", "export const unzip = (file) => [file];\n");
  migration.write("db/migrations/002.sql", "SELECT 1;\n");
  const refused = migration.carry().json.errors[0];
  assert.match(refused, /db\/migrations\/002\.sql/);
  assert.match(refused, /同時派/);
  assert.doesNotMatch(migration.prepare(["--role", "security"]).json.errors[0], /--carry-code/);
  assert.doesNotMatch(migration.stop().reason, /--carry-code/);

  const both = afterSecurity(t);
  both.write("src/upload.js", "export const unzip = (file) => [file];\n");
  assert.equal(both.prepare().status, 0);
  assert.notEqual(both.carry().status, 0, "a code review of this version is already under way");
});

test("a reviewed migration does not hide the carry option for a subsequent security-only fix", (t) => {
  const box = afterSecurity(t);
  box.write("db/migrations/002.sql", "SELECT 1;\n");
  assert.equal(box.review("migration ok", "pass", "yes").status, 0);
  assert.equal(box.securityReview("[High] 仍須限制解壓大小", "fail").status, 0);
  box.write("src/upload.js", "export const unzip = (file, limit = 10) => file;\n");
  const denied = box.cli(["review-mark", "--skip-reason", "只修漏洞"]);
  assert.match(denied.json.errors[0], /不可略過審查.*--carry-code/);
  assert.match(box.prepare(["--role", "security"]).json.errors[0], /--carry-code/);
  assert.match(box.stop().reason, /--carry-code/);
  assert.equal(box.carry().status, 0);
});

test("after a carried code review the next code review covers only what came later", (t) => {
  const box = afterSecurity(t);
  box.write("src/upload.js", "export const unzip = (file, limit = 10) => file;\n");
  assert.equal(box.carry().status, 0);
  assert.equal(box.security("pass", "--code-review", "no").status, 0);
  box.write("docs/modules/app.md", `${MODULE_DOC}\n上限說明\n`);
  assert.equal(box.pass().status, 0, "a document edit keeps the carried review");
  box.write("src/sort.js", "1\n");
  const prepared = box.prepare();
  assert.deepEqual(box.filesOf(prepared).map((file) => file.path), ["docs/modules/app.md", "src/sort.js"]);
});

test("the options of a carried code review are refused where they mean nothing", (t) => {
  const box = afterSecurity(t);
  for (const args of [["--prepare", "--carry-code", "x"], ["--prepare", "--role", "security", "--carry-code", " "], ["--result", "pass", "--summary", "x", "--security-boundary", "no", "--code-review", "no"], ["--skip-reason", "x", "--carry-code", "y"], ["--prepare", "--role", "security", "--carry-code", "x", "--code-review", "no"]]) {
    const refused = box.cli(["review-mark", ...args]);
    assert.notEqual(refused.status, 0, args.join(" "));
    assert.match(refused.json.errors[0], /用法範例/, args.join(" "));
  }
  box.write("src/upload.js", "2\n");
  assert.equal(box.carry().status, 0);
  assert.match(box.security("pass", "--code-review", "maybe").json.errors[0], /yes 或 no/);
});

test("a code change after the passes is reviewed again even when documents changed too", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/auth.js", "export const login = () => false;\n");
  assert.equal(box.review("code ok", "pass", "yes").status, 0);
  assert.equal(box.securityReview().status, 0);
  box.write("docs/modules/app.md", `${MODULE_DOC}\n補上說明。\n`);
  box.write("src/auth.js", "export const login = () => null;\n");
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /上次 review 之後程式或文件又改過/);
});

test("a comment-only fix after the passes is recorded with --skip-reason and keeps the security pass", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/auth.js", "export const login = () => false;\n");
  assert.equal(box.review("code ok", "pass", "yes").status, 0);
  assert.equal(box.securityReview().status, 0);
  box.write("src/auth.js", "// 登入一律失敗，直到驗證服務上線\nexport const login = () => false;\n");
  assert.equal(box.cli(["review-mark", "--skip-reason", "只補註解"]).status, 0);
  const checked = box.pass();
  assert.equal(checked.status, 0, "the skip carries the earlier security pass: " + checked.stdout + checked.stderr);
  assert.equal(blocked(box.stop()), false);
});

test("a skip after a later code pass that the security review never saw keeps the security review missing", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/auth.js", "export const login = () => false;\n");
  assert.equal(box.review("code ok", "pass", "yes").status, 0);
  assert.equal(box.securityReview().status, 0);
  box.write("src/auth.js", "export const login = () => null;\n");
  assert.equal(box.review("logic changed", "pass", "yes").status, 0);
  box.write("src/auth.js", "// 尚未驗證\nexport const login = () => null;\n");
  assert.equal(box.cli(["review-mark", "--skip-reason", "只補註解"]).status, 0);
  const refused = box.pass();
  assert.notEqual(refused.status, 0, "the logic change after the security pass was never security reviewed");
  assert.match(refused.json.errors[0], /缺少：security/);
});

test("a fail recorded after a document-only edit is not covered by the earlier passes", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/auth.js", "export const login = () => false;\n");
  assert.equal(box.review("code ok", "pass", "no").status, 0);
  assert.equal(box.pass().status, 0);
  box.write("docs/modules/app.md", `${MODULE_DOC}\n與實作不符的說明。\n`);
  assert.equal(box.review("[High] the document contradicts the code", "fail").status, 0);
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /最近一次 review 結果是 fail/);
});

test("a security review prepared after the code review passed lets the stop through as in progress", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review("code ok", "pass", "yes").status, 0);
  assert.equal(box.stop().decision, "block", "the security review is missing and not prepared");
  assert.equal(box.prepare(["--role", "security"]).status, 0);
  const released = box.stop();
  assert.equal(blocked(released), false);
  assert.match(released.systemMessage, /security review 進行中/);
});
