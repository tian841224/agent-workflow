import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";

// Canonical skills always land under the user's home, so every install gets its own home.
const isolatedHome = (root) => ({ ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home") });
const SHARED_RULE = /硬護欄/;

function fixture(label) {
  const root = fixtureTemp(`agent-workflow-antigravity-delegation-${label}-`);
  const paths = { root, state: join(root, "state"), claude: join(root, "claude"), codex: join(root, "codex"), gemini: join(root, "gemini"), canonical: join(root, "home", ".agents") };
  const run = (action, extra = [], gemini = paths.gemini) => spawnSync(process.execPath, [join(process.cwd(), "dist", "agent-workflow.mjs"), action, "--non-interactive", "--state-root", paths.state,
    "--claude-target", paths.claude, "--codex-target", paths.codex, "--antigravity-target", gemini, ...extra],
  { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  return { ...paths, run, entry: join(paths.gemini, "GEMINI.md") };
}
const ok = (result) => { assert.equal(result.status, 0, result.stdout + result.stderr); return result; };
function installed(label, extra = []) {
  const target = fixture(label);
  ok(target.run("install", extra));
  return target;
}
const managedLines = (entry) => {
  const block = readFileSync(entry, "utf8").match(/<!-- agent-workflow v8 managed:start -->\n([\s\S]*?)\n<!-- agent-workflow v8 managed:end -->/);
  assert.ok(block, `${entry} has no managed block`);
  return block[1].split("\n").filter(Boolean);
};
// Antigravity expands `@[label](path)` against the rule file's directory, so the shared rules are named by a relative path.
const sharedImport = (entry, canonical) => `@[AGENTS.md](${relative(dirname(entry), join(canonical, "AGENTS.md")).replaceAll("\\", "/")})`;
const importTarget = (line) => {
  const match = line.match(/^@\[[^\]]+\]\(([^)]+)\)$/);
  assert.ok(match, `${line} is not an Antigravity @[label](path) include`);
  return match[1];
};

test("the Antigravity entrypoint references the canonical rules instead of carrying a copy", () => {
  const target = installed("entry");
  const lines = managedLines(target.entry);
  assert.deepEqual(lines, [sharedImport(target.entry, target.canonical)]);
  assert.doesNotMatch(readFileSync(target.entry, "utf8"), SHARED_RULE);
  for (const line of lines) assert.ok(statSync(resolve(dirname(target.entry), importTarget(line))).isFile(), `${line} resolves to a file`);
  assert.match(readFileSync(join(target.canonical, "AGENTS.md"), "utf8"), SHARED_RULE);
});

test("an install that leaves Antigravity out lays down no Antigravity entrypoint", () => {
  for (const platform of ["Claude", "Codex"]) {
    const target = installed(`without-${platform.toLowerCase()}`, ["--target-agent", platform]);
    assert.equal(existsSync(target.entry), false, platform);
  }
});

test("repair keeps the user's own Antigravity rules and does not repeat the references", () => {
  const target = installed("repair");
  appendFileSync(target.entry, "\n## My rules\n\n- my own antigravity rule\n");
  for (let round = 0; round < 2; round += 1) ok(target.run("repair"));
  const entry = readFileSync(target.entry, "utf8");
  assert.equal(entry.match(/my own antigravity rule/g).length, 1);
  assert.deepEqual(managedLines(target.entry), [sharedImport(target.entry, target.canonical)]);
  assert.equal(entry.match(/managed:start/g).length, 1);
  for (const path of [join(target.claude, "CLAUDE.md"), join(target.codex, "AGENTS.md"), join(target.canonical, "AGENTS.md")]) assert.ok(!readFileSync(path, "utf8").includes("my own antigravity rule"), path);
});

test("uninstall removes the Antigravity import and keeps personal instructions", () => {
  const target = installed("uninstall");
  appendFileSync(target.entry, "personal rules\n");
  ok(target.run("uninstall"));
  assert.equal(readFileSync(target.entry, "utf8"), "personal rules\n");
});

test("moving the Antigravity target installs a resolvable reference in the new root", () => {
  const target = installed("relocation");
  const moved = join(target.root, "nested", "gemini-moved");
  ok(target.run("repair", [], moved));
  const entry = join(moved, "GEMINI.md");
  const lines = managedLines(entry);
  assert.deepEqual(lines, [sharedImport(entry, target.canonical)]);
  for (const line of lines) assert.ok(statSync(resolve(dirname(entry), importTarget(line))).isFile(), `${line} resolves to a file`);
  assert.match(target.run("verify").stdout, /"valid":true/);
});
