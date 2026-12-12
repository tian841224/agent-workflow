import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";

function fixture() {
  const home = fixtureTemp("agent-workflow-cli-");
  const bin = join(home, "npm bin");
  const env = { ...process.env, HOME: home, USERPROFILE: home, AGENT_WORKFLOW_STATE_ROOT: join(home, "state"), AGENT_WORKFLOW_CLI_DIR: bin };
  const run = (command, ...args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", command, "--target-agent", "Codex", "--non-interactive", ...args], { encoding: "utf8", env });
  return { home, bin, env, run };
}

test("install and repair fail visibly when the CLI cannot be written", () => {
  const { bin, run } = fixture();
  writeFileSync(bin, "occupied");
  for (const action of ["install", "repair"]) {
    const result = run(action);
    assert.equal(result.status, 1, result.stdout + result.stderr);
    assert.match(result.stderr, /CLI.*npm bin/);
  }
});

test("verify reports a missing global CLI record but allows isolated installs", () => {
  const { home, env, run } = fixture();
  delete env.AGENT_WORKFLOW_CLI_DIR;
  const state = join(home, "isolated");
  assert.equal(run("install", "--state-root", state).status, 0);
  assert.equal(run("verify", "--state-root", state).status, 0);
  env.AGENT_WORKFLOW_STATE_ROOT = state;
  const result = run("verify");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /CLI/);
});

test("verify checks global CLI availability even when the file hash is unchanged", () => {
  const { bin, env, run } = fixture();
  mkdirSync(bin);
  assert.equal(run("install").status, 0);
  delete env.AGENT_WORKFLOW_CLI_DIR;
  const pathKey = Object.keys(env).find((key) => key.toUpperCase() === "PATH");
  const path = env[pathKey];
  env[pathKey] = bin + delimiter + path;
  const valid = run("verify");
  assert.equal(valid.status, 0, valid.stdout + valid.stderr);
  env[pathKey] = path;
  const missing = run("verify");
  assert.equal(missing.status, 1);
  assert.match(missing.stdout, /PATH/);
  if (process.platform !== "win32") {
    env[pathKey] = bin + delimiter + path;
    chmodSync(join(bin, "agent-workflow"), 0o644);
    assert.equal(run("verify").status, 1);
  }
});

test("verify checks the Node executable used by the CLI launcher", () => {
  const { bin, env, run } = fixture();
  assert.equal(run("install").status, 0);
  if (process.platform === "win32") {
    const file = join(env.AGENT_WORKFLOW_STATE_ROOT, "managed-runtime.json");
    const managed = JSON.parse(readFileSync(file, "utf8"));
    managed.node = bin;
    writeFileSync(file, JSON.stringify(managed));
  } else {
    env.PATH = bin;
  }
  const result = run("verify");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /CLI Node executable/);
});
