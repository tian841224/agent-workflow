import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readdirSync, statSync, writeFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";

// Follows links, because a platform skills directory exposes the shared skills through junctions.
function files(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).flatMap((name) => {
    const full = join(directory, name);
    return statSync(full).isDirectory() ? files(full) : [full];
  });
}

function fixture(label) {
  const root = fixtureTemp(`agent-workflow-platform-isolation-${label}-`);
  const paths = { root, state: join(root, "state"), claude: join(root, "claude"), codex: join(root, "codex"), gemini: join(root, "gemini"), home: join(root, "home") };
  const env = { ...process.env, HOME: paths.home, USERPROFILE: paths.home };
  const run = (action, extra = []) => spawnSync(process.execPath, [join(process.cwd(), "dist", "agent-workflow.mjs"), action, "--non-interactive", "--state-root", paths.state,
    "--claude-target", paths.claude, "--codex-target", paths.codex, "--antigravity-target", paths.gemini, ...extra],
  { cwd: process.cwd(), encoding: "utf8", env });
  return { ...paths, canonical: join(paths.home, ".agents"), runtimeAdapters: join(paths.state, "runtime", "adapters"), run };
}
function installed(label, extra = []) {
  const target = fixture(label);
  const result = target.run("install", extra);
  assert.equal(result.status, 0, result.stdout + result.stderr);
  return target;
}

test("the shared runtime keeps common manifests without private Codex adapter files", () => {
  const target = installed("runtime");
  assert.ok(existsSync(target.runtimeAdapters), "the shared runtime holds adapters");
  assert.deepEqual(files(target.runtimeAdapters).filter((file) => /\.md$/i.test(file)), []);
  assert.ok(existsSync(join(target.runtimeAdapters, "managed-manifest.json")));
  assert.equal(existsSync(join(target.runtimeAdapters, "codex")), false);
  assert.ok(existsSync(join(target.codex, "hooks.json")));
});

test("a Claude-only install leaves nothing in the Codex root", () => {
  const target = installed("claude-only", ["--target-agent", "Claude"]);
  assert.ok(files(target.claude).length, "Claude was installed");
  assert.equal(existsSync(target.codex), false);
});

test("repair removes an instruction Markdown copy that an earlier install left in the shared runtime", () => {
  const target = installed("stale");
  const stale = join(target.runtimeAdapters, "codex", "coordinator.md");
  mkdirSync(dirname(stale), { recursive: true });
  writeFileSync(stale, "earlier instructions\n");
  assert.ok(existsSync(stale));
  const repaired = target.run("repair");
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
  assert.equal(existsSync(stale), false);
  assert.match(target.run("verify").stdout, /"valid":true/);
});
