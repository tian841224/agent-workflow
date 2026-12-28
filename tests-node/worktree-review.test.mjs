import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { sourceModule } from "./source-module.mjs";
import { blocked, GIT_ENV, MODULE_DOC, sandbox } from "./helpers/worktree.mjs";

// The review records and the brief: scope, related documents, rounds, and the changes a self review may cover.

// Component files and tests in these places hold no configuration or migration, whatever their directory or name says.
for (const path of ["src/shared/ui/theme-settings.tsx", "src/app/settings/page.tsx", "src/views/Config.vue", "src/shared/ui/theme-settings.test.tsx", "src/config/env.test.ts", "db/migrations/lists_integration_test.go", "apps/api/cmd/migrate/run_test.go"]) {
  test("a self review covers " + path, (t) => {
    const box = sandbox(t);
    box.start();
    box.write(path, "change\n");
    assert.match(box.stop().reason, /--skip-reason/);
    const skip = box.cli(["review-mark", "--skip-reason", "調整文案"]);
    assert.equal(skip.status, 0, JSON.stringify(skip.json));
    assert.equal(box.pass().status, 0);
    assert.equal(blocked(box.stop()), false);
  });
}

for (const path of ["docs/upgrade/sql/create.SQL", "db/migrations/001.ts", "docs/upgrade/config/GS/config.yaml", "config/app.json", ".github/workflows/deploy.yml", "vite.config.ts", ".env.local", "Jenkinsfile"]) {
  test("review skip refuses protected path " + path, (t) => {
    const box = sandbox(t);
    box.start();
    box.write("README.md", "# Upgrade guide\n");
    box.write(path, "change\n");
    const skip = box.cli(["review-mark", "--skip-reason", "只改升級說明"]);
    assert.notEqual(skip.status, 0);
    assert.equal(skip.json.valid, false);
    assert.ok(skip.json.errors[0].includes(path));
    assert.match(skip.json.errors[0], /review-mark --prepare/);
    assert.notEqual(box.pass().status, 0);
    const held = box.stop();
    assert.equal(held.decision, "block");
    assert.doesNotMatch(held.reason, /--skip-reason/);
    assert.equal(box.review().status, 0);
    assert.equal(box.pass().status, 0);
    assert.equal(blocked(box.stop()), false);
  });
}

test("review skip refuses common rc files, jsconfig, migrate paths, and configuration or migrations that look like components or tests", (t) => {
  const box = sandbox(t);
  box.start();
  const accepted = [];
  for (const path of [".npmrc", ".prettierrc.json", "jsconfig.json", "db/migrate/202612210001_create_users.rb", "vercel.json", "app.json", "firebase.json", "infra/main.tf", "infra/prod.tfvars", "infra/prod.tfvars.json", "sanity.config.tsx", "webpack.config.test.js", "e2e/vite.config.ts", "tests/seed.sql", "db/migrate/20261221_add_ab_test.rb", "db/migrations/versions/ab12_add_ab_test.py"]) {
    box.write(path, "change\n");
    const skip = box.cli(["review-mark", "--skip-reason", "只改文件"]);
    if (skip.status === 0 || !skip.json.errors[0].includes(path)) accepted.push(path);
    rmSync(join(box.repo, path));
  }
  assert.deepEqual(accepted, []);
});

test("review skip from a previous version cannot clear SQL even after a document edit", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("db/change.sql", "ALTER TABLE users ADD name TEXT;\n");
  assert.equal(box.review().status, 0);
  assert.equal(box.pass().status, 0);
  const state = JSON.parse(readFileSync(box.stateFile(), "utf8"));
  const { fingerprint, check_fingerprint, at } = state.reviews[0];
  state.reviews = [{ kind: "skip", reason: "舊版略過", fingerprint, check_fingerprint, at }];
  delete state.review_prepared_at;
  writeFileSync(box.stateFile(), JSON.stringify(state));
  assert.notEqual(box.pass().status, 0);
  assert.match(box.stop().reason, /不可略過 review/);
  state.prepared = null;
  writeFileSync(box.stateFile(), JSON.stringify(state));
  assert.equal(box.stop().decision, "block");
  assert.equal(box.prepare().status, 0);
  assert.match(box.stop().systemMessage, /code review 進行中/);
  box.write("progress.md", "done\n");
  assert.notEqual(box.pass().status, 0);
  assert.equal(box.stop().decision, "block");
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
  const unprepared = box.cli(["review-mark", "--result", "pass", "--summary", "ok"]);
  assert.notEqual(unprepared.status, 0);
  assert.match(unprepared.json.errors[0], /--prepare/);
  assert.equal(box.prepare().status, 0);
  box.write("README.md", "# Fixture\n\nchanged after prepare\n");
  const stale = box.cli(["review-mark", "--result", "pass", "--summary", "ok"]);
  assert.notEqual(stale.status, 0, "a change after --prepare is outside what the reviewer saw");
  assert.match(stale.json.errors[0], /--prepare/);
  assert.equal(blocked(box.stop()), true);
  const again = box.prepare();
  assert.equal(again.status, 0);
  const recorded = box.cli(["review-mark", "--result", "pass", "--summary", "ok", "--security-boundary", "no"]);
  assert.equal(recorded.status, 0, recorded.stdout + recorded.stderr);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

// One round of review that found something to fix, on a new version of the code.
const failedRound = (box, n) => { box.write("src/app.js", `export const value = ${n};\n`); const prepared = box.cli(["review-mark", "--prepare", "--spec", box.specFile]); assert.equal(prepared.status, 0, prepared.stdout); return box.cli(["review-mark", "--result", "fail", "--security-boundary", "no", "--summary", `[High] finding ${n}`]); };

test("after five failed rounds the next review needs a spec the user has confirmed again", (t) => {
  const box = sandbox(t);
  box.start();
  for (const n of [2, 3, 4]) assert.doesNotMatch(failedRound(box, n).json.next ?? "", /停止修補/);
  assert.doesNotMatch(failedRound(box, 5).json.next ?? "", /停止修補/);
  assert.match(failedRound(box, 6).json.next, /5 個版本.*停止修補.*使用者/);
  const held = box.stop().reason;
  assert.match(held, /停止修補/);
  assert.match(held, /pause/);
  box.write("src/app.js", "export const value = 7;\n");
  assert.match(box.stop().reason, /停止修補/, "another fix changes nothing");
  const redesigned = join(box.base, "redesigned.md");
  writeFileSync(redesigned, "使用者重新確認的規格\n");
  for (const [args, message] of [
    [["--prepare"], /停止修補/],
    [["--prepare", "--spec", redesigned], /停止修補/],
    [["--prepare", "--reconfirmed", "使用者同意改用新設計"], /--spec/],
    [["--prepare", "--spec", box.specFile, "--reconfirmed", "使用者同意改用新設計"], /相同/],
    [["--prepare", "--spec", redesigned, "--reconfirmed", " "], /--reconfirmed/]
  ]) {
    const refused = box.cli(["review-mark", ...args]);
    assert.notEqual(refused.status, 0, args.join(" "));
    assert.match(refused.stdout, message, args.join(" "));
  }
  assert.equal(box.cli(["pause", "--reason", "說明共同原因，等使用者決定方案"]).status, 0);
  assert.equal(blocked(box.stop()), false);
  const accepted = box.cli(["review-mark", "--prepare", "--spec", redesigned, "--reconfirmed", "使用者同意改用新設計"]);
  assert.equal(accepted.status, 0, accepted.stdout);
  assert.match(accepted.json.briefs[0].text, /使用者重新確認的規格/);
  assert.equal(box.cli(["review-mark", "--result", "fail", "--security-boundary", "no", "--summary", "[High] f1"]).status, 0);
  writeFileSync(box.specFile, "使用者重新確認的規格\n");
  for (const n of [8, 9, 10]) assert.doesNotMatch(failedRound(box, n).json.next, /停止修補/, "the count started over");
  assert.match(failedRound(box, 11).json.next, /停止修補/);
  assert.notEqual(box.cli(["review-mark", "--prepare"]).status, 0);
});

test("two reviewers that fail the same version count as one round, and a passed round does not count", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review("ok", "pass", "yes").status, 0);
  assert.equal(box.securityReview("[High] hole", "fail").status, 0);
  for (const n of [3, 4, 5, 6]) {
    box.write("src/app.js", `export const value = ${n};\n`);
    assert.equal(box.prepare().status, 0);
    assert.equal(box.prepare(["--role", "security"]).status, 0);
    const code = box.cli(["review-mark", "--result", "fail", "--security-boundary", "yes", "--summary", "[High] f"]);
    const security = box.cli(["review-mark", "--result", "fail", "--role", "security", "--summary", "[High] s"]);
    for (const result of [code, security]) assert.equal(result.status, 0, result.stdout);
    assert.equal(/停止修補/.test(security.json.next ?? ""), n === 6, `version ${n}`);
  }
});

test("after five failed rounds a fix of documents or tests alone can still be reviewed by the main agent", (t) => {
  const box = sandbox(t);
  box.start();
  for (const n of [2, 3, 4, 5, 6]) failedRound(box, n);
  assert.match(box.pass().stdout, /停止修補/);
  box.write("src/app.js", "export const value = 7;\n");
  const program = box.cli(["review-mark", "--skip-reason", "改好了"]);
  assert.notEqual(program.status, 0);
  assert.match(program.stdout, /停止修補/);
  box.write("src/app.js", "export const value = 6;\n");
  box.write("tests/app.test.js", "// covers the boundary\n");
  assert.equal(box.cli(["review-mark", "--skip-reason", "只補測試"]).status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("--reconfirmed is refused before three rounds have failed, and outside --prepare", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const early = box.cli(["review-mark", "--prepare", "--spec", box.specFile, "--reconfirmed", "使用者同意"]);
  assert.notEqual(early.status, 0);
  assert.match(early.stdout, /還沒有 3 個版本未通過/);
  assert.match(box.cli(["review-mark", "--skip-reason", "x", "--reconfirmed", "使用者同意"]).stdout, /只用於 --prepare/);
});

test("review-mark --prepare gives a clean tracked file's pre-edit content as a copy, so a reader without git can compare", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write("src/fresh.js", "export const fresh = 1;\n");
  rmSync(join(box.repo, "README.md"));
  const prepared = box.prepare();
  const files = box.filesOf(prepared);
  const entry = (path) => files.find((file) => file.path === path);
  assert.equal(readFileSync(entry("src/app.js").base, "utf8"), "export const value = 1;\n", "the copy holds the committed text, not the edit");
  assert.ok(entry("src/app.js").base.startsWith(join(box.state, "worktrees").replaceAll("\\", "/")), "the copy sits in the worktree's blobs directory");
  assert.doesNotMatch(entry("src/app.js").base, /\\/, "copy paths use forward slashes so a Codex reviewer's allow list accepts them on Windows");
  assert.equal(entry("src/fresh.js").base, "absent");
  assert.equal(readFileSync(entry("README.md").base, "utf8"), "# Fixture\n", "a deleted file's base is its committed content");
  const brief = prepared.json.briefs[0].text;
  assert.match(brief, /^diff_hint: .*patch.*base_dir.*absent.*unavailable.*HEAD/m);
  const patch = /^patch: (\S+\.patch)$/m.exec(brief)?.[1];
  assert.ok(patch);
  const diff = readFileSync(join(dirname(entry("src/app.js").base), patch), "utf8");
  assert.match(diff, /^-export const value = 1;$/m);
  assert.match(diff, /^\+export const value = 2;$/m);
  assert.doesNotMatch(prepared.json.briefs[0].text, /git diff HEAD/);
  // The copy is content-addressed: preparing again names the same path.
  assert.equal(box.filesOf(box.prepare()).find((file) => file.path === "src/app.js").base, entry("src/app.js").base);
});

test("review-mark --prepare reports a clean file over the copy limit as unavailable, not HEAD", (t) => {
  const box = sandbox(t);
  box.write("src/big.js", `// ${"x".repeat(9 * 1024 * 1024)}\n`);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "big");
  box.start();
  box.write("src/big.js", "// small\n");
  box.write("src/app.js", "export const value = 2;\n");
  const files = box.filesOf(box.prepare());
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
  const files = box.filesOf(box.prepare());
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
  const files = box.filesOf(box.prepare());
  assert.equal(files.find((file) => file.path === "src/a\\nb.js").base, "HEAD", "no copy for a name that cannot be requested");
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

test("digestsAtCommit and baselineCopies answer for every file and submodule also when asked for names that git does not check out", async (t) => {
  const box = sandbox(t);
  const { baselineCopies, digestsAtCommit, DELETED } = await sourceModule("src/worktree-state.ts");
  const blob = box.git("rev-parse", "HEAD:src/app.js");
  const entries = [`100644 blob ${blob}\ta.js`, `160000 commit ${"1".repeat(40)}\tsub`, ""];
  const made = spawnSync("git", ["-C", box.repo, "mktree", "-z"], { encoding: "utf8", input: entries.join("\0") });
  assert.equal(made.status, 0, made.stderr);
  const commit = box.git("commit-tree", made.stdout.trim(), "-m", "names");
  const absent = ["../outside.js", "../repo/a.js", "src/../../repo/a.js", "src/..", ".git/config", ":(x)a.js", "none\n.js", ...process.platform === "win32" ? ["..\\repo\\a.js", "C:x.js", "éé:x.js", "\\\\host.invalid\\share\\x.js"] : ["/outside.js"]];
  // Each on its own, since one such name can hide what another does.
  for (const name of absent) {
    const digests = digestsAtCommit(box.repo, commit, [name, "a.js", "sub"]);
    assert.equal(digests.get(name), DELETED, name);
    // sha256 of "export const value = 1;\n", and of "gitlink:<commit>:" followed by the sha256 of nothing
    assert.equal(digests.get("a.js"), "5d8f65d2774e206bc9f7a7a4ad39ca2dc563b5c31e46ab57ef4874961237ce29", name);
    assert.equal(digests.get("sub"), "c6afc9ae4b8069e43fbe4719245b929f5d62eaa9232b4a531db90967a9d1accd", name);
    const copies = baselineCopies(box.state, box.repo, commit, [name, "a.js"]);
    assert.deepEqual([...copies.keys()], ["a.js"], name);
    assert.equal(readFileSync(copies.get("a.js"), "utf8"), "export const value = 1;\n", name);
  }
});

test("a document that only mentions the changed path is listed in the brief, and the stop-check block does not carry it", (t) => {
  const box = sandbox(t);
  box.write("docs/design/03-party.md", "# 03 Party\n\nOwner of internal/party/ package.\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "party doc");
  box.start();
  box.write("internal/party/service.go", "package party\n");
  const stop = box.stop();
  assert.equal(stop.decision, "block");
  assert.doesNotMatch(stop.reason, /03-party|related_unindexed/);
  assert.match(box.prepare().json.briefs[0].text, /^- docs\/design\/03-party\.md（提到這次改動的路徑、沒有卡片）$/m);
});

// Document cards: a card is a frontmatter with covers or doc_type (a description alone is not one). Only a doc_type opts a
// document in to the section format; a card always needs covers, and a missing description is a reminder.
const PARTY_CARD_DOC = "---\ndescription: 玩家組隊流程，改到 party 套件前先讀\ncovers:\n  - internal/party/\n---\n\n# 03 Party\n\n概述\n";
const NO_DESCRIPTION_LINE = /^資訊：docs\/design\/02\.md：缺少 description（一句話說明這份文件講什麼、何時要讀）$/m;

test("a Docusaurus-style document with only a description is not a card: editing it is not blocked and it stays among the documents that only mention a path", (t) => {
  const box = sandbox(t);
  const doc = "---\ndescription: 組隊\nsidebar_position: 3\n---\n\n# 03 Party\n\nOwner of internal/party/ package.\n";
  box.write("docs/design/03-party.md", doc);
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "site doc");
  box.start();
  box.write("docs/design/03-party.md", doc.replace("Owner", "Maintainer"));
  const result = box.stop();
  assert.equal(blocked(result), false);
  assert.equal(result.systemMessage, undefined);
  box.write("internal/party/service.go", "package party\n");
  // The edited document is in the review scope, so it is listed once, as a changed file, not again as a related document.
  const text = box.prepare().json.briefs[0].text;
  assert.match(text, /^- docs\/design\/03-party\.md（doc，modified）/m);
  assert.doesNotMatch(text, /^- docs\/design\/03-party\.md（提到/m);
});

test("the brief lists a carded document with its description before a document that only mentions the path", (t) => {
  const box = sandbox(t);
  box.write("docs/design/03-party.md", PARTY_CARD_DOC.replace("概述\n", "Owner of internal/party/ package.\n"));
  box.write("docs/design/04-plain.md", "# 04 Plain\n\nAlso about internal/party/ things.\n");
  box.git("add", "-A");
  box.git("commit", "-q", "-m", "party docs");
  box.start();
  box.write("internal/party/service.go", "package party\n");
  const listed = box.prepare().json.briefs[0].text.split("\n").filter((line) => line.startsWith("- docs/"));
  assert.deepEqual(listed, ["- docs/design/03-party.md：玩家組隊流程，改到 party 套件前先讀", "- docs/design/04-plain.md（提到這次改動的路徑、沒有卡片）"]);
});

test("the brief falls back to the title for a carded document that has no description", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.match(box.prepare().json.briefs[0].text, /^- docs\/modules\/app\.md：App$/m);
});

const LOCAL_DOC = "# 本機環境\n\n沒有 Docker 時執行 `scripts/local-postgres.sh`\n其他說明\n";

test("review-mark --prepare gives the baseline commit", (t) => {
  const box = sandbox(t);
  box.start();
  const head = box.git("rev-parse", "HEAD");
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.prepare().json.base_commit, head);
});

// Corrections after a review that leave the product as it was reviewed.
test("a fail corrected in documents and tests alone is closed by a self review, even when the change holds SQL", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write("db/change.sql", "ALTER TABLE users ADD name TEXT;\n");
  assert.equal(box.review("[High] F1 缺少邊界測試、F2 文件沒更新", "fail").status, 0);
  assert.match(box.cli(["review-mark", "--skip-reason", "沒有修改"]).json.errors[0], /db\/change\.sql/, "nothing was corrected yet");
  box.write("src/app.test.js", "// 邊界測試\n");
  box.write("tests/helpers/data.js", "export const rows = [];\n");
  box.write("docs/modules/app.md", `${MODULE_DOC}\n補充\n`);
  assert.match(box.stop().reason, /--skip-reason/);
  const skip = box.cli(["review-mark", "--skip-reason", "F1 已補邊界測試，F2 已更新文件"]);
  assert.equal(skip.status, 0, JSON.stringify(skip.json));
  assert.equal(box.pass().status, 0);
  const released = box.stop();
  assert.equal(blocked(released), false);
  assert.match(released.systemMessage, /修正由主對話自審，未再派 reviewer：F1 已補邊界測試，F2 已更新文件/);
  assert.deepEqual(box.stop(), {}, "said once");
});

test("a self review is refused when the correction reaches the product or a protected file", (t) => {
  for (const [name, path, content] of [
    ["product code beside SQL", "src/app.js", "export const value = 3;\n"],
    ["the SQL itself", "db/change.sql", "ALTER TABLE users ADD nickname TEXT;\n"],
    ["a configuration file among the tests", "tests/config/app.yaml", "debug: true\n"]
  ]) {
    const box = sandbox(t);
    box.start();
    box.write("src/app.js", "export const value = 2;\n");
    box.write("db/change.sql", "ALTER TABLE users ADD name TEXT;\n");
    assert.equal(box.review("[High] F1", "fail").status, 0);
    box.write("src/app.test.js", "// test\n");
    box.write(path, content);
    assert.notEqual(box.cli(["review-mark", "--skip-reason", "只補測試"]).status, 0, name);
    assert.notEqual(box.pass().status, 0, name);
  }
});

test("a first change closed by a self review says so when it finishes, and a reviewed one says nothing", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 1; // 初始值\n");
  assert.equal(box.cli(["review-mark", "--skip-reason", "只補註解，自查無邏輯變更"]).status, 0);
  assert.equal(box.pass().status, 0);
  assert.match(box.stop().systemMessage, /自審，未經獨立 reviewer：只補註解，自查無邏輯變更/);
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.review().status, 0);
  assert.equal(box.pass().status, 0);
  assert.deepEqual(box.stop(), {});
});

test("a review prepared at the current change and not yet recorded lets the stop through as in progress, on every stop until a result is recorded", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.prepare().status, 0);
  for (let stop = 1; stop <= 10; stop += 1) {
    const released = box.stop({ stop_hook_active: stop > 1 });
    assert.equal(blocked(released), false, `stop ${stop} waits for the reviewer instead of being held`);
    assert.match(released.systemMessage, /code review 進行中/);
    assert.match(released.systemMessage, /不要宣告完成/);
  }
  assert.equal(box.cli(["review-mark", "--result", "pass", "--summary", "ok", "--security-boundary", "no"]).status, 0);
  const held = box.stop();
  assert.equal(held.decision, "block", "with the review recorded, only the final check is missing, which is not in progress");
  assert.match(held.reason, /連續第 1 次擋下/);
});

test("a code review once prepared has to be answered: neither a self review nor a later edit takes its place", (t) => {
  const waiting = /最近一次準備的 code review 還沒有記錄結果/;
  for (const [name, before, after] of [
    ["the first change", () => {}, (box) => box.write("src/app.js", "export const value = 3;\n")],
    ["after an earlier self review", (box) => { assert.equal(box.cli(["review-mark", "--skip-reason", "小修改"]).status, 0); box.write("src/app.js", "export const value = 4;\n"); }, (box) => box.write("src/app.js", "export const value = 5;\n")],
    ["after an earlier pass, on a document edit", (box) => { assert.equal(box.review().status, 0); box.write("docs/modules/app.md", `${MODULE_DOC}\n一\n`); }, (box) => box.write("docs/modules/app.md", `${MODULE_DOC}\n二\n`)],
    ["on the version it was prepared for", () => {}, () => {}],
    ["after an earlier pass on the same version", (box) => { assert.equal(box.review().status, 0); }, () => {}]
  ]) {
    const box = sandbox(t);
    box.start();
    box.write("src/app.js", "export const value = 2;\n");
    before(box);
    assert.equal(box.prepare().status, 0, name);
    after(box);
    const refused = box.cli(["review-mark", "--skip-reason", "小修改"]);
    assert.notEqual(refused.status, 0, name);
    assert.match(refused.json.errors[0], /code-reviewer 的結果還沒有記錄/, name);
    assert.doesNotMatch(refused.json.errors[0], /security|carry-code/, `${name}: no security review is involved`);
    assert.match(box.pass().json.errors[0], /缺少：code。/, name);
    assert.match(box.start({ source: "resume" }).hookSpecificOutput.additionalContext, waiting, name);
    assert.equal(box.review().status, 0, name);
    assert.equal(box.pass().status, 0, `${name}: its result settles it`);
    assert.equal(blocked(box.stop()), false, name);
  }
});

test("a prepared review no longer counts as in progress once the code or a document changed, or a result was recorded", (t) => {
  for (const after of [
    (box) => box.write("src/app.js", "export const value = 3;\n"),
    (box) => box.write("docs/modules/app.md", `${MODULE_DOC}\nmore\n`),
    (box) => assert.equal(box.cli(["review-mark", "--result", "fail", "--summary", "[High] F1 要修", "--security-boundary", "no"]).status, 0)
  ]) {
    const box = sandbox(t);
    box.start();
    box.write("src/app.js", "export const value = 2;\n");
    assert.equal(box.prepare().status, 0);
    after(box);
    const held = box.stop();
    assert.equal(held.decision, "block");
    assert.doesNotMatch(held.reason, /進行中/);
  }
});

test("Antigravity releases a stop while the review is in progress and shows the message at the next session start", (t) => {
  const box = sandbox(t);
  box.start({}, "Antigravity");
  box.write("src/app.js", "export const value = 2;\n");
  assert.equal(box.prepare().status, 0);
  assert.deepEqual(box.stop({ terminationReason: "NO_TOOL_CALL" }, "Antigravity"), { decision: "stop" });
  const start = box.hook("session-start", { conversationId: "c2", workspacePaths: [box.repo] }, "Antigravity").injectSteps[0]?.systemMessage.systemMessage ?? "";
  assert.match(start, /code review 進行中/);
});

test("review scope covers only the agent's edits to a file the user had already modified", (t) => {
  const box = sandbox(t);
  box.write("src/app.js", "export const value = 1;\nexport const user = true;\n");
  box.write("src/user-draft.js", "export const draft = 1;\n");
  box.start();
  box.write("src/app.js", "export const value = 1;\nexport const user = true;\nexport const agent = true;\n");
  box.write("src/agent.js", "export const agent = 1;\n");
  const prepared = box.prepare();
  assert.equal(prepared.status, 0, prepared.stdout + prepared.stderr);
  const { json } = prepared;
  assert.equal(json.scope, "full");
  assert.equal(json.round, 1);
  const files = box.filesOf(prepared);
  assert.deepEqual(files.map((file) => file.path), ["src/agent.js", "src/app.js"], "the user's untouched draft is not in scope");
  const app = files.find((file) => file.path === "src/app.js");
  assert.equal(readFileSync(app.base, "utf8"), "export const value = 1;\nexport const user = true;\n", "the base is the user's version, not HEAD");
  assert.equal(files.find((file) => file.path === "src/agent.js").base, "absent");
  assert.match(json.briefs[0].text, /^risk_checklist: .*risk-checklist\.md$/m);
  assert.ok(json.briefs[0].text.split("\n").some((line) => line.startsWith("risk_checklist: ") && line.endsWith(".agents/skills/workflow/risk-checklist.md")));
  assert.match(json.briefs[0].text, /^- docs\/modules\/app\.md：App$/m);
});

test("the second review round lists only what changed since the first review", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.write("src/a.js", "export const a = 1;\n");
  assert.equal(box.review("round one").status, 0);
  assert.equal(box.pass().status, 0);
  box.write("src/a.js", "export const a = 2;\n");
  const second = box.prepare();
  assert.equal(second.json.scope, "delta");
  assert.equal(second.json.round, 2);
  const files = box.filesOf(second);
  assert.deepEqual(files.map((file) => file.path), ["src/a.js"]);
  assert.equal(readFileSync(files[0].since, "utf8"), "export const a = 1;\n", "since points at the reviewed content");
  assert.equal(box.cli(["review-mark", "--result", "pass", "--summary", "ok", "--security-boundary", "no"]).status, 0);
  assert.equal(box.stop().decision, "block", "the final-check at the earlier code no longer matches");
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

test("the options of the removed coverage mechanism are refused, and the refusal ends with a line showing how to call review-mark", (t) => {
  const box = sandbox(t);
  box.start();
  for (const option of ["--report", "--decline", "--part"]) {
    const refused = box.cli(["review-mark", option, "x"]);
    assert.equal(refused.status, 2, option);
    assert.match(refused.stderr, new RegExp(`Unknown option\\(s\\) for review-mark: ${option}`));
    assert.doesNotMatch(refused.stderr, new RegExp(`allowed:.*${option}`));
    assert.match(refused.stderr, /\n用法範例：agent-workflow review-mark --prepare --spec .* 或 agent-workflow review-mark --result pass --summary .* 或 agent-workflow review-mark --skip-reason /);
  }
  const allowed = box.cli(["review-mark", "-h"]);
  assert.equal(allowed.status, 0);
  for (const option of ["--prepare", "--spec", "--result", "--role", "--summary", "--security-boundary", "--skip-reason"]) assert.match(allowed.stdout, new RegExp(`${option}\\b`));
  assert.doesNotMatch(allowed.stdout, /--report|--decline|--part/);
});

test("review-mark --summary needs --result, and only a pass satisfies condition A", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const missing = box.cli(["review-mark", "--summary", "looked fine"]);
  assert.notEqual(missing.status, 0);
  assert.match(missing.json.errors[0], /--result pass/);
  assert.match(missing.json.errors[0], /\n用法範例：agent-workflow review-mark --result pass --summary/, "a wrong argument ends with the right way to call it");
  assert.notEqual(box.cli(["review-mark", "--result", "maybe", "--summary", "x"]).status, 0, "only pass or fail");
  assert.notEqual(box.cli(["review-mark", "--prepare", "--result", "pass"]).status, 0, "--result belongs to --summary");
  const failed = box.review("[High] in src/app.js", "fail");
  assert.equal(failed.status, 0, failed.stdout + failed.stderr);
  assert.equal(failed.json.result, "fail");
  const held = box.stop();
  assert.equal(held.decision, "block");
  assert.match(held.reason, /- review：目前的變更最近一次 review 結果是 fail/);
  assert.match(held.reason, /--result pass --summary/);
  box.write("src/app.js", "export const value = 3;\n");
  const second = box.prepare();
  assert.equal(second.json.scope, "delta", "a failed review is the next round's delta base");
  assert.equal(second.json.round, 2);
  assert.equal(readFileSync(box.filesOf(second)[0].since, "utf8"), "export const value = 2;\n");
  assert.equal(box.review("fixed", "pass").status, 0);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
});

test("a fail recorded after a pass at the same code takes the pass back", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  box.review("first look", "pass");
  box.review("[High] second reviewer found a hole", "fail");
  assert.notEqual(box.pass().status, 0, "final-check is refused once the latest review is a fail");
  assert.equal(box.stop().decision, "block");
});
