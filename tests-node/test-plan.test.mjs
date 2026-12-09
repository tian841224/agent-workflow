import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { sourceModule } from "./source-module.mjs";
import { fixtureTemp } from "./helpers/temp.mjs";

const { buildPlan, configNote, detectFinal, loadConfig } = await sourceModule("src/test-plan.ts");

function repoWith(files) {
  const repo = fixtureTemp("agent-workflow-plan-");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  return repo;
}
const changed = (...paths) => paths.map((path) => ({ path, status: "modified" }));
const win = process.platform === "win32";
// One path as a single word for the shell final-check uses: cmd.exe on Windows, sh elsewhere.
const word = (path) => win ? `"${path}"` : `'${path}'`;

test("loadConfig reads final (a string or a list) and env, and treats a missing file as an empty config", () => {
  assert.deepEqual(loadConfig(repoWith({ "a.txt": "x" })), { config: {} });
  assert.deepEqual(loadConfig(repoWith({ ".agent-workflow.json": JSON.stringify({ final: "make check", env: { A: "1" } }) })), { config: { final: ["make check"], env: { A: "1" } } });
  assert.deepEqual(loadConfig(repoWith({ ".agent-workflow.json": JSON.stringify({ final: ["npm run lint", "npm test"] }) })), { config: { final: ["npm run lint", "npm test"] } });
});

test("loadConfig refuses the fields of the removed Go inference and names them with the fields that remain", () => {
  for (const field of ["unit", "integration", "integration_marker", "always"]) {
    const result = loadConfig(repoWith({ ".agent-workflow.json": JSON.stringify({ final: ["true"], [field]: "x" }) }));
    assert.match(result.error ?? "", new RegExp(`不認得的欄位：${field}；可用的欄位是 final、env`), field);
  }
});

test("env refuses the variables that change what every later command loads: PATH, NODE_OPTIONS, LD_* and DYLD_*, interpreter and toolchain search paths, shell start-up files and GIT_*", () => {
  const names = ["PATH", "Path", "NODE_OPTIONS", "LD_PRELOAD", "LD_LIBRARY_PATH", "DYLD_INSERT_LIBRARIES", "ld_preload",
    "BASH_ENV", "ENV", "GOFLAGS", "GOROOT", "GOTOOLCHAIN", "NODE_PATH", "PYTHONPATH", "RUBYOPT", "PERL5OPT", "JAVA_TOOL_OPTIONS", "PATHEXT", "COMSPEC",
    "GIT_DIR", "GIT_SSH_COMMAND", "GIT_CONFIG_COUNT", "git_exec_path"];
  for (const name of names) {
    const result = loadConfig(repoWith({ ".agent-workflow.json": JSON.stringify({ final: ["true"], env: { [name]: "x" } }) }));
    assert.match(result.error ?? "", new RegExp(`env.*${name}`), name);
  }
  assert.deepEqual(loadConfig(repoWith({ ".agent-workflow.json": JSON.stringify({ final: ["true"], env: { CI: "1", GOCACHE_NOTE: "x", GITHUB_TOKEN_NAME: "y" } }) })).config.env, { CI: "1", GOCACHE_NOTE: "x", GITHUB_TOKEN_NAME: "y" });
});

const ALL = {
  ".agent-workflow.json": JSON.stringify({ final: ["npm run verify"] }),
  Makefile: "check:\n\ttrue\n",
  "package.json": JSON.stringify({ scripts: { test: "node --test" } }),
  "go.mod": "module example.com/fixture\n\ngo 1.21\n"
};

test("detection takes the first hit: .agent-workflow.json, then the Makefile's check target, then package.json's test script, then go.mod", () => {
  const configOf = (repo) => loadConfig(repo).config;
  let repo = repoWith(ALL);
  assert.deepEqual(detectFinal(repo, configOf(repo)), { source: "config", commands: ["npm run verify"] });
  const { ".agent-workflow.json": _config, ...withoutConfig } = ALL;
  repo = repoWith(withoutConfig);
  assert.deepEqual(detectFinal(repo, configOf(repo)), { source: "Makefile", commands: ["make check"] });
  const { Makefile: _makefile, ...withoutMake } = withoutConfig;
  repo = repoWith(withoutMake);
  assert.deepEqual(detectFinal(repo, configOf(repo)), { source: "package.json", commands: ["npm test"] });
  const { "package.json": _manifest, ...onlyGo } = withoutMake;
  repo = repoWith(onlyGo);
  assert.deepEqual(detectFinal(repo, configOf(repo)), { source: "go.mod", commands: ["go test ./..."] });
  repo = repoWith({ "src/app.js": "x" });
  assert.equal(detectFinal(repo, configOf(repo)), undefined);
});

test("a Makefile counts only with a check target of its own", () => {
  const found = (makefile) => detectFinal(repoWith({ Makefile: makefile }), {});
  for (const makefile of ["check:\n\ttrue\n", "build:\n\ttrue\n\ncheck : build\n\ttrue\n", "check::\n\ttrue\n", ".PHONY: check\ncheck:\n\ttrue\n"]) assert.deepEqual(found(makefile), { source: "Makefile", commands: ["make check"] }, makefile);
  for (const makefile of [".PHONY: check\n", "check_all:\n\ttrue\n", "all: check\n\ttrue\n", "check := 1\n", "\tcheck:\n", "# check:\n"]) assert.equal(found(makefile), undefined, makefile);
});

test("package.json counts only with a real test script: the npm init placeholder, a missing script and an unreadable file do not", () => {
  const found = (manifest) => detectFinal(repoWith({ "package.json": manifest }), {});
  assert.deepEqual(found(JSON.stringify({ scripts: { test: "vitest run" } })), { source: "package.json", commands: ["npm test"] });
  assert.equal(found(JSON.stringify({ scripts: { test: "echo \"Error: no test specified\" && exit 1" } })), undefined);
  assert.equal(found(JSON.stringify({ scripts: { build: "tsc" } })), undefined);
  assert.equal(found(JSON.stringify({ scripts: { test: "" } })), undefined);
  assert.equal(found("{ not json"), undefined);
});

test("the note says what final-check needs only when nothing was found, or why the config cannot be used", () => {
  assert.equal(configNote(repoWith({ "go.mod": "module x\n" })), undefined);
  assert.equal(configNote(repoWith({ ".agent-workflow.json": JSON.stringify({ final: ["true"] }) })), undefined);
  const none = configNote(repoWith({ "src/app.js": "x" }));
  assert.match(none, /--command "<指令>" --reason "<理由>"/);
  assert.match(none, /\.agent-workflow\.json/);
  assert.match(configNote(repoWith({ ".agent-workflow.json": "{ not json" })), /final-check 讀不了設定.*不是合法的 JSON/);
});

test("a command without a template runs as written, and CI files are listed whatever the commands are", () => {
  const plan = buildPlan(changed("src/app.ts", "Makefile", ".github/workflows/ci.yml"), ["make check", "npm run e2e"]);
  assert.deepEqual(plan, { commands: ["make check", "npm run e2e"], skipped: [], ci_only_files: [".github/workflows/ci.yml"] });
});

test("{changed_files} is the files this change added or modified, as sorted repository-relative paths, and a deleted file is left out", () => {
  const files = [{ path: "src/b.ts", status: "added" }, { path: "src/a.ts", status: "modified" }, { path: "pkg/gone.ts", status: "deleted" }, { path: "main.go", status: "modified" }];
  assert.deepEqual(buildPlan(files, ["eslint {changed_files}"]).commands, ["eslint main.go src/a.ts src/b.ts"]);
  assert.deepEqual(buildPlan(files, ["vitest related {changed_files} --run", "echo {changed_files}"]).commands, ["vitest related main.go src/a.ts src/b.ts --run", "echo main.go src/a.ts src/b.ts"]);
});

test("{changed_dirs} is the directories of those files without repeats, and the repository root is a dot", () => {
  const files = [{ path: "src/b.ts", status: "added" }, { path: "src/a.ts", status: "modified" }, { path: "src/deep/c.ts", status: "modified" }, { path: "main.go", status: "modified" }, { path: "pkg/gone.ts", status: "deleted" }];
  assert.deepEqual(buildPlan(files, ["go test {changed_dirs}"]).commands, ["go test . src src/deep"]);
});

test("a path with a space, a quote or a leading dash is one shell word, and the quoting is the platform shell's", () => {
  const files = [{ path: "my dir/my file.js", status: "modified" }, { path: "-x.js", status: "modified" }, { path: "it's.js", status: "modified" }];
  const expected = win
    ? [`./-x.js`, `"it's.js"`, `"my dir/my file.js"`]
    : [`./-x.js`, `'it'\\''s.js'`, `'my dir/my file.js'`];
  assert.deepEqual(buildPlan(files, ["lint {changed_files}"]).commands, [`lint ${expected.join(" ")}`]);
  assert.deepEqual(buildPlan(files, ["go test {changed_dirs}"]).commands, [`go test . ${word("my dir")}`]);
});

test("a changed file named like the other template is substituted once, not scanned again", () => {
  const files = [{ path: "{changed_dirs}/a.js", status: "modified" }, { path: "src/b.js", status: "modified" }];
  const plan = buildPlan(files, ["lint {changed_files} then {changed_dirs}"]);
  assert.deepEqual(plan.commands, [`lint src/b.js ${word("{changed_dirs}/a.js")} then src ${word("{changed_dirs}")}`]);
  assert.deepEqual(buildPlan([{ path: "{changed_files}.js", status: "modified" }], ["lint {changed_files}"]).commands, [`lint ${word("{changed_files}.js")}`]);
});

test("a changed file name with $& or $1 reaches the command as written, with its quotes unbroken", () => {
  const files = [{ path: "a$&b.js", status: "modified" }, { path: "c$1d.js", status: "modified" }, { path: "e$$f.js", status: "modified" }];
  const plan = buildPlan(files, ["lint {changed_files}"]);
  assert.deepEqual(plan.commands, [`lint ${word("a$&b.js")} ${word("c$1d.js")} ${word("e$$f.js")}`]);
});

test("a path the platform shell cannot quote safely is not substituted, and the command is skipped when nothing else is left", () => {
  const plan = buildPlan([{ path: "100%.js", status: "modified" }], ["lint {changed_files}"]);
  if (win) {
    assert.deepEqual(plan.commands, []);
    assert.deepEqual(plan.skipped.map((entry) => entry.command), ["lint {changed_files}"]);
    assert.match(plan.skipped[0].reason, /100%\.js/);
  } else assert.deepEqual(plan.commands, ["lint '100%.js'"]);
});

test("a command that names the changed files while none is left is skipped with the reason, and the plan says so", () => {
  const files = [{ path: "pkg/gone.ts", status: "deleted" }];
  const plan = buildPlan(files, ["eslint {changed_files}", "go test {changed_dirs}", "npm run build"]);
  assert.deepEqual(plan.commands, ["npm run build"]);
  assert.deepEqual(plan.skipped.map((entry) => entry.command), ["eslint {changed_files}", "go test {changed_dirs}"]);
  for (const entry of plan.skipped) assert.match(entry.reason, /沒有新增或修改的程式檔/);
  assert.equal(plan.note, undefined);
  const nothing = buildPlan([], ["eslint {changed_files}"]);
  assert.deepEqual(nothing.commands, []);
  assert.match(nothing.note, /沒有需要執行的測試.*skipped/);
});
