import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { sourceModule } from "./source-module.mjs";
import { fixtureTemp } from "./helpers/temp.mjs";

const { buildPlan, loadConfig } = await sourceModule("src/test-plan.ts");
const hasGo = spawnSync("go", ["version"], { encoding: "utf8" }).status === 0;
// A machine without Go may skip the Go tests, but CI (the CI variable is set) must not: there the tests run and fail.
const needsGo = !hasGo && !process.env.CI && "needs the go toolchain";

function repoWith(files) {
  const repo = fixtureTemp("agent-workflow-plan-");
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(repo, path)), { recursive: true });
    writeFileSync(join(repo, path), content);
  }
  return repo;
}
const changed = (...paths) => paths.map((path) => ({ path, status: "modified" }));

const GO_FILES = {
  "go.mod": "module example.com/fixture\n\ngo 1.21\n",
  "core/core.go": "package core\n\nfunc Value() int { return 1 }\n",
  "store/store.go": 'package store\n\nimport "example.com/fixture/core"\n\nfunc Load() int { return core.Value() }\n',
  "store/store_integration_test.go": '//go:build integration\n\npackage store\n\nimport "testing"\n\nfunc TestLoad(t *testing.T) { _ = Load() }\n',
  "api/api.go": 'package api\n\nimport "example.com/fixture/store"\n\nfunc Handle() int { return store.Load() }\n',
  // Reaches core only through an import in a test file that builds under the integration tag.
  "consumer/consumer.go": "package consumer\n",
  "consumer/consumer_integration_test.go": '//go:build integration\n\npackage consumer_test\n\nimport (\n\t"testing"\n\n\t"example.com/fixture/core"\n)\n\nfunc TestConsume(t *testing.T) { _ = core.Value() }\n',
  "unrelated/unrelated.go": "package unrelated\n\nfunc Nothing() {}\n"
};
const PKG = "example.com/fixture/";

test("CI must have the Go toolchain: a missing go is a failure there, not a skip", () => {
  if (process.env.CI) assert.ok(hasGo, "the Go tests cannot be skipped in CI; install go");
});

test("loadConfig reads every field and treats a missing file as an empty config", () => {
  assert.deepEqual(loadConfig(repoWith({ "a.txt": "x" })), { config: {} });
  const repo = repoWith({ ".agent-workflow.json": JSON.stringify({ final: "make check", unit: "go test {packages}", integration: "go test -tags e2e {packages}", integration_marker: "//go:build e2e", always: ["./outbox"], env: { A: "1" } }) });
  assert.deepEqual(loadConfig(repo), { config: { final: ["make check"], unit: "go test {packages}", integration: "go test -tags e2e {packages}", integration_marker: "//go:build e2e", always: ["./outbox"], env: { A: "1" } } });
});

test("a declared final is the whole plan, covers build files, and still leaves CI files listed", () => {
  const plan = buildPlan(repoWith({}), changed("src/app.ts", "Makefile", ".github/workflows/ci.yml"), { final: ["make check", "npm run e2e"] });
  assert.deepEqual(plan, { plan: { commands: ["make check", "npm run e2e"], ci_only_files: [".github/workflows/ci.yml"], unverified_build_files: [], untested_files: [] } });
});

test("CI configuration and build or run configuration are told apart when no final is declared", () => {
  const ci = [".github/workflows/ci.yml", ".gitlab-ci.yml", "azure-pipelines.yml"];
  const build = ["Makefile", "rules.mk", "Dockerfile", "Dockerfile.dev", "docker-compose.yml", "compose.yaml", "scripts/run.sh", "db/migrations/001_init.sql"];
  const result = buildPlan(repoWith({}), changed(...ci, ...build), {});
  assert.deepEqual(result.plan.commands, []);
  assert.deepEqual(result.plan.ci_only_files, [...ci].sort());
  assert.deepEqual(result.plan.unverified_build_files, [...build].sort());
  assert.match(result.plan.note, /沒有需要執行的測試/);
});

test("a change that needs tests but has neither a config nor a Go module is refused with an example config", () => {
  const result = buildPlan(repoWith({}), changed("src/app.ts"), {});
  assert.match(result.error, /\.agent-workflow\.json/);
  assert.match(result.error, /\{"final": \["npm test"\]\}/);
});

test("agent instruction documents and the config file alone leave nothing to run", () => {
  const result = buildPlan(repoWith({}), changed("AGENTS.md", ".agents/skills/demo/SKILL.md", ".agent-workflow.json"), {});
  assert.deepEqual(result, { plan: { commands: [], ci_only_files: [], unverified_build_files: [], untested_files: [], note: result.plan.note } });
  assert.match(result.plan.note, /沒有需要執行的測試/);
});

test("Go: the unit tests cover the changed package and its transitive reverse dependencies, even through an integration-tagged test import", { skip: needsGo }, () => {
  const repo = repoWith(GO_FILES);
  const result = buildPlan(repo, changed("core/core.go"), {});
  assert.deepEqual(result.plan.commands, [
    `go test ${PKG}api ${PKG}consumer ${PKG}core ${PKG}store`,
    `go test -tags integration ${PKG}consumer ${PKG}store`
  ]);
});

test("Go: a package with no dependency on the change is not tested, and always adds packages to the integration run", { skip: needsGo }, () => {
  const repo = repoWith(GO_FILES);
  assert.deepEqual(buildPlan(repo, changed("unrelated/unrelated.go"), {}).plan.commands, [`go test ${PKG}unrelated`]);
  const always = buildPlan(repo, changed("unrelated/unrelated.go"), { always: ["./store", `${PKG}consumer`] });
  assert.deepEqual(always.plan.commands, [`go test ${PKG}unrelated`, `go test -tags integration ${PKG}consumer ${PKG}store`]);
});

test("Go: a changed integration test file selects its own package and the packages that import it", { skip: needsGo }, () => {
  const result = buildPlan(repoWith(GO_FILES), changed("store/store_integration_test.go"), {});
  assert.deepEqual(result.plan.commands, [`go test ${PKG}api ${PKG}store`, `go test -tags integration ${PKG}store`]);
});

test("Go: declared templates replace the defaults, and a change without Go files runs no Go test", { skip: needsGo }, () => {
  const repo = repoWith(GO_FILES);
  const templated = buildPlan(repo, changed("core/core.go"), { unit: "make unit PKGS='{packages}'", integration: "make integration PKGS='{packages}'", integration_marker: "//go:build integration" });
  assert.deepEqual(templated.plan.commands, [`make unit PKGS='${PKG}api ${PKG}consumer ${PKG}core ${PKG}store'`, `make integration PKGS='${PKG}consumer ${PKG}store'`]);
  const none = buildPlan(repo, changed("README.md", ".github/workflows/ci.yml"), {});
  assert.deepEqual(none.plan.commands, []);
  assert.deepEqual(none.plan.ci_only_files, [".github/workflows/ci.yml"]);
  assert.match(none.plan.note, /沒有需要執行的測試/);
});

test("Go: a file under testdata belongs to the nearest package above it", { skip: needsGo }, () => {
  const repo = repoWith({ ...GO_FILES, "core/testdata/sample.go": "package sample\n" });
  assert.match(buildPlan(repo, changed("core/testdata/sample.go"), {}).plan.commands[0], new RegExp(`^go test .*${PKG}core`));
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

test("Go: a change to go.mod or go.sum affects every package", { skip: needsGo }, () => {
  const repo = repoWith(GO_FILES);
  for (const file of ["go.mod", "go.sum"]) {
    const result = buildPlan(repo, changed(file), {});
    assert.deepEqual(result.plan.commands, [
      `go test ${PKG}api ${PKG}consumer ${PKG}core ${PKG}store ${PKG}unrelated`,
      `go test -tags integration ${PKG}consumer ${PKG}store`
    ], file);
    assert.deepEqual(result.plan.untested_files, [], file);
  }
});

test("Go: changed files that no test run covers are listed as untested instead of passing silently", { skip: needsGo }, () => {
  const repo = repoWith({ ...GO_FILES, "tools/go.mod": "module example.com/tools\n\ngo 1.21\n", "tools/main.go": "package main\n\nfunc main() {}\n", "api/schema.proto": "syntax = \"proto3\";\n", "db/query.sql": "select 1;\n", "config/app.yaml": "a: 1\n", "core/embedded.txt": "x\n" });
  const result = buildPlan(repo, changed("core/core.go", "api/schema.proto", "db/query.sql", "config/app.yaml", "core/embedded.txt", "tools/main.go", "tools/go.mod", "README.md", ".github/workflows/ci.yml", "Makefile"), {});
  assert.deepEqual(result.plan.untested_files, ["api/schema.proto", "config/app.yaml", "core/embedded.txt", "db/query.sql", "tools/go.mod", "tools/main.go"]);
  assert.match(result.plan.commands[0], /^go test /);
  const onlyData = buildPlan(repo, changed("config/app.yaml"), {});
  assert.deepEqual(onlyData.plan.commands, []);
  assert.deepEqual(onlyData.plan.untested_files, ["config/app.yaml"]);
  assert.match(onlyData.plan.note, /沒有需要執行的測試/);
  assert.deepEqual(buildPlan(repo, changed("config/app.yaml"), { final: ["make check"] }).plan.untested_files, [], "a declared final is the project's own answer");
});

test("Go: a package whose import path holds characters outside [A-Za-z0-9_./~-] is listed as untested and never reaches a command", { skip: needsGo }, () => {
  const repo = repoWith({ ...GO_FILES, "weird/c++/c.go": "package cpp\n", "weird/q$z/q.go": "package q\n" });
  const result = buildPlan(repo, changed("core/core.go", "weird/c++/c.go", "weird/q$z/q.go"), {});
  assert.deepEqual(result.plan.untested_files, ["weird/c++/c.go", "weird/q$z/q.go"]);
  assert.deepEqual(result.plan.commands, [`go test ${PKG}api ${PKG}consumer ${PKG}core ${PKG}store`, `go test -tags integration ${PKG}consumer ${PKG}store`]);
  const only = buildPlan(repo, changed("weird/c++/c.go"), {});
  assert.deepEqual(only.plan.commands, []);
  assert.deepEqual(only.plan.untested_files, ["weird/c++/c.go"]);
  const always = buildPlan(repo, changed("unrelated/unrelated.go"), { always: ["./weird/q$z", "example.com/fixture/x;y"] });
  assert.deepEqual(always.plan.commands, [`go test ${PKG}unrelated`]);
  assert.ok(always.plan.untested_files.length === 2, JSON.stringify(always.plan.untested_files));
});

test("Go: go list does not receive the config env, which belongs to the planned commands only", { skip: needsGo }, () => {
  const repo = repoWith(GO_FILES);
  // GOFLAGS=-badflag would make go list fail if it were applied.
  const result = buildPlan(repo, changed("core/core.go"), { env: { GOFLAGS: "-badflag" } });
  assert.ok(result.plan, JSON.stringify(result));
});
