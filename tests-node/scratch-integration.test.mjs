import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { createScratch, releaseScratch, sweepScratch } from "../dist/agent-workflow-scratch.mjs";
import { fixtureTemp } from "./helpers/temp.mjs";
import { sourceModule } from "./source-module.mjs";

const cli = resolve("dist/agent-workflow.mjs");
function taskFixture() {
  const base = fixtureTemp("scratch-lifecycle-");
  const registry = join(base, "state");
  const task = join(base, "20260101-000000-scratch"); mkdirSync(task);
  writeFileSync(join(task, "task.md"), "# Scratch\n\n## Goal\n\nTest cleanup.\n\n## Scope\n\nFixture only.\n\n## Completion criteria\n\n- preserves deliverables\n\n### Acceptance cases\n\n- **AC1** command temporaries\n  - Given a command\n  - When it runs\n  - Then it inherits scratch\n  - Verify: `node -e 0`\n");
  const env = { ...process.env, AGENT_WORKFLOW_SCRATCH_ROOT: registry };
  const run = (args, input) => spawnSync(process.execPath, [cli, ...args], { env, input, encoding: "utf8" });
  const initialized = run(["task-init", "--task-path", task, "--repo-root", process.cwd(), "--state-root", registry], JSON.stringify({ managed_change: false, code_change: false }));
  assert.equal(initialized.status, 0, initialized.stdout + initialized.stderr);
  return { base, registry, task, path: join(task, "task.json"), run };
}

test("AC1 evidence-run preserves scratch until close-task, which preserves receipts and deliverables", () => {
  const f = taskFixture();
  const output = join(f.base, "command-output.json");
  const code = 'const fs=require("fs"),os=require("os"),path=require("path");fs.writeFileSync(path.join(os.tmpdir(),"temp-data"),"scratch");fs.writeFileSync(process.argv[1],JSON.stringify({temp:os.tmpdir()}))';
  const run = f.run(["evidence-run", "--task-path", f.task, "--requirement-id", "acceptance.AC1", "--summary", "scratch inheritance", "--cwd", process.cwd(), "--", process.execPath, "-e", code, output]);
  assert.equal(run.status, 0, run.stdout + run.stderr);
  const temp = JSON.parse(readFileSync(output)).temp;
  assert.ok(temp.startsWith(f.registry));
  assert.ok(existsSync(join(temp, "temp-data")));
  const before = JSON.parse(readFileSync(f.path));
  assert.ok(before.evidence.length > 0);
  const close = f.run(["close-task", "--task-path", f.task, "--repo-root", process.cwd()]);
  assert.equal(close.status, 0, close.stdout + close.stderr);
  assert.equal(existsSync(temp), false);
  assert.ok(existsSync(output));
  assert.deepEqual(JSON.parse(readFileSync(f.path)).evidence, before.evidence);
});

test("AC3 pause and block retain task scratch, supersede cleans only the terminal task", () => {
  const f = taskFixture();
  const scope = createScratch({ root: f.registry, kind: "task", owner: f.path, taskPath: f.path });
  releaseScratch(scope, false);
  for (const action of ["pause", "block"]) {
    const result = f.run([action, "--task", f.task]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.deepEqual(sweepScratch(f.registry).deleted, []);
    assert.ok(existsSync(scope.temp));
  }
  const other = createScratch({ root: f.registry, kind: "run", owner: "another live task" });
  const result = f.run(["supersede", "--task", f.task]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(existsSync(scope.temp), false);
  assert.ok(existsSync(other.temp));
  releaseScratch(other);
});

test("AC2 a failing standalone test still clears fixtures and reports failure", () => {
  const base = fixtureTemp("scratch-failed-test-");
  const state = join(base, "registry");
  const testFile = join(base, "failure.test.mjs");
  const helper = pathToFileURL(resolve("tests-node/helpers/temp.mjs")).href;
  writeFileSync(testFile, `import {test} from 'node:test';import {fixtureTemp} from ${JSON.stringify(helper)};import {writeFileSync} from 'node:fs';import {join} from 'node:path';test('fails after fixture creation',()=>{const dir=fixtureTemp('failure-');writeFileSync(join(dir,'test-data'),'x');throw new Error('intentional failure')});`);
  const env = { ...process.env, AGENT_WORKFLOW_TEST_STATE_ROOT: state };
  delete env.NODE_TEST_CONTEXT;
  const result = spawnSync(process.execPath, ["--test", testFile], { env, encoding: "utf8" });
  assert.notEqual(result.status, 0, result.stdout + result.stderr);
  assert.match(result.stdout + result.stderr, /intentional failure/);
  assert.deepEqual(readdirSync(join(state, "scratch")), []);
});

test("runCommand inherits scratch environment and leaves no run scope on command failure", async () => {
  const base = fixtureTemp("scratch-command-failure-");
  const core = await sourceModule("src/core.ts");
  const result = core.runCommand([process.execPath, "-e", 'require("fs").writeFileSync(require("path").join(require("os").tmpdir(),"temp"),"x");process.exit(7)'], process.cwd(), { root: base });
  assert.equal(result.status, 7);
  assert.deepEqual(readdirSync(join(base, "scratch")), []);
});

test("a task becoming terminal while its command runs is cleaned after command exit", async () => {
  const f = taskFixture(), core = await sourceModule("src/core.ts");
  const code = 'const fs=require("fs");const p=process.argv[1],t=JSON.parse(fs.readFileSync(p));t.lifecycle.status="superseded";fs.writeFileSync(p,JSON.stringify(t))';
  const result = core.runCommand([process.execPath, "-e", code, f.path], process.cwd(), { root: f.registry, taskPath: f.path });
  assert.equal(result.status, 0);
  assert.deepEqual(readdirSync(join(f.registry, "scratch")), []);
});

test("scratch-run resolves relative cwd once", () => {
  const f = taskFixture();
  const result = f.run(["scratch-run", "--cwd", relative(process.cwd(), f.base), "--", process.execPath, "-e", "console.log(process.cwd())"]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  assert.equal(JSON.parse(result.stdout).stdout.trim(), f.base);
});

test("scratch-run supports deployment commands, cwd and task binding without forging evidence", () => {
  const f = taskFixture();
  const code = 'const fs=require("fs"),path=require("path"),os=require("os");fs.writeFileSync(path.join(os.tmpdir(),"deployment-temp"),"x");console.log(JSON.stringify({cwd:process.cwd(),temp:os.tmpdir()}))';
  const result = f.run(["scratch-run", "--task-path", f.task, "--cwd", f.base, "--", process.execPath, "-e", code]);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  const observed = JSON.parse(JSON.parse(result.stdout).stdout);
  assert.equal(observed.cwd, f.base);
  assert.ok(existsSync(join(observed.temp, "deployment-temp")));
  assert.equal(JSON.parse(readFileSync(f.path)).evidence.length, 0);
  const end = f.run(["supersede", "--task", f.task]);
  assert.equal(end.status, 0, end.stdout + end.stderr);
  assert.equal(existsSync(observed.temp), false);
  const rejected = f.run(["scratch-run", "--task-path", f.task, "--", process.execPath, "-e", "process.exit(0)"]);
  assert.notEqual(rejected.status, 0, "a terminal task cannot produce more scratch");
});

test("scratch-run without a task cleans immediately and propagates a failing exit code", () => {
  const base = fixtureTemp("deployment-unbound-");
  const output = join(base, "path.txt");
  const env = { ...process.env, AGENT_WORKFLOW_SCRATCH_ROOT: join(base, "registry") };
  const code = 'require("fs").writeFileSync(process.argv[1],require("os").tmpdir());process.exit(7)';
  const result = spawnSync(process.execPath, [cli, "scratch-run", "--cwd", base, "--", process.execPath, "-e", code, output], { env, encoding: "utf8" });
  assert.equal(result.status, 7);
  assert.equal(JSON.parse(result.stdout).exit_code, 7);
  assert.equal(existsSync(readFileSync(output, "utf8")), false);
});
