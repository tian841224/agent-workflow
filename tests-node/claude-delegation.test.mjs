import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";

// Canonical skills always land under the user's home, so every install gets its own home.
const isolatedHome = (root) => ({ ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home") });
const SHARED_RULE = /硬護欄/;
// The file name, the title and two body phrases that no shared document uses.
const DELEGATION_TRACE = /delegation\.md|派工規則|保留這些工作|主對話直接處理/;
const IMPORTS = ["@~/.agents/AGENTS.md"];

function fixture(label) {
  const root = fixtureTemp(`agent-workflow-claude-delegation-${label}-`);
  const paths = { root, state: join(root, "state"), claude: join(root, "claude"), codex: join(root, "codex"), gemini: join(root, "gemini"), canonical: join(root, "home", ".agents") };
  const run = (action, extra = [], claude = paths.claude) => spawnSync(process.execPath, [join(process.cwd(), "dist", "agent-workflow.mjs"), action, "--non-interactive", "--state-root", paths.state,
    "--claude-target", claude, "--codex-target", paths.codex, "--antigravity-target", paths.gemini, ...extra],
  { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  return { ...paths, run, claudeEntry: join(paths.claude, "CLAUDE.md") };
}
const ok = (result) => { assert.equal(result.status, 0, result.stdout + result.stderr); return result; };
function installed(label, extra = []) {
  const target = fixture(label);
  ok(target.run("install", extra));
  return target;
}
// Follows links, because a platform skills directory exposes the shared skills through junctions.
function files(directory) {
  if (!existsSync(directory)) return [];
  return readdirSync(directory).flatMap((name) => {
    const full = join(directory, name);
    return statSync(full).isDirectory() ? files(full) : [full];
  });
}
const managedLines = (entry) => {
  const block = readFileSync(entry, "utf8").match(/<!-- agent-workflow v8 managed:start -->\n([\s\S]*?)\n<!-- agent-workflow v8 managed:end -->/);
  assert.ok(block, `${entry} has no managed block`);
  return block[1].split("\n").filter(Boolean);
};

// The Codex block is a pointer to the canonical file; it carries no shared rule text.
function assertCodexEntrypoint(entry, canonicalFile) {
  const pointer = `開始任何工作前，先完整讀取 \`${canonicalFile}\` 並遵守其中的共用規則。僅當能確認本次對話已載入該檔目前的完整內容（含自訂文字）時才可沿用，版本號相同不足以判定。code-reviewer 與 security-reviewer 不讀該檔，只依自己的定義與收到的 review brief 審查。`;
  assert.equal(entry, `<!-- agent-workflow v8 managed:start -->\n${pointer}\n<!-- agent-workflow v8 managed:end -->\n`);
  assert.doesNotMatch(entry, SHARED_RULE);
}

test("AC1 the Claude entrypoint imports the canonical rules instead of carrying a copy", () => {
  const target = installed("ac1");
  assert.deepEqual(managedLines(target.claudeEntry), IMPORTS);
  assert.doesNotMatch(readFileSync(target.claudeEntry, "utf8"), SHARED_RULE);
  assert.match(readFileSync(join(target.canonical, "AGENTS.md"), "utf8"), SHARED_RULE);
});

test("AC2 the install lays down no delegation rule and only the Codex reviewer definitions", () => {
  const target = installed("ac2");
  assert.deepEqual(files(target.root).filter((file) => /delegation\.md$/.test(file)), []);
  // Canonical retains the shared body; Codex points at it.
  assert.match(readFileSync(join(target.canonical, "AGENTS.md"), "utf8"), SHARED_RULE);
  assertCodexEntrypoint(readFileSync(join(target.codex, "AGENTS.md"), "utf8"), join(target.canonical, "AGENTS.md"));
  assert.deepEqual(files(join(target.codex, "agents")).map((file) => file.slice(join(target.codex, "agents").length + 1)).sort(), ["code-reviewer.toml", "security-reviewer.toml"]);
});

test("AC3 a Codex-only install lays down no Claude delegation rule", () => {
  const target = installed("ac3", ["--target-agent", "Codex"]);
  assert.deepEqual(files(target.root).filter((file) => /delegation\.md$/.test(file)), []);
  assert.equal(existsSync(target.claudeEntry), false);
  const entry = readFileSync(join(target.codex, "AGENTS.md"), "utf8");
  assertCodexEntrypoint(entry, join(target.canonical, "AGENTS.md"));
  for (const heading of [/^## 分流$/m, /^## 硬護欄$/m, /^## 程式碼註解$/m]) assert.doesNotMatch(entry, heading);
  assert.doesNotMatch(entry, DELEGATION_TRACE);
});

test("AC4 Claude installs no fixed subagent roles or model settings", () => {
  const target = installed("ac4");
  assert.equal(existsSync(join(target.claude, "agents", "agent-workflow-worker.md")), false);
  assert.equal(existsSync(join(target.claude, "agents", "agent-workflow-reader.md")), false);
});

test("AC6 repair keeps the user's own Claude rules and does not repeat the imports", () => {
  const target = installed("ac6");
  appendFileSync(target.claudeEntry, "\n## My rules\n\n- my own claude rule\n");
  for (let round = 0; round < 2; round += 1) ok(target.run("repair"));
  const entry = readFileSync(target.claudeEntry, "utf8");
  assert.equal(entry.match(/my own claude rule/g).length, 1);
  assert.equal(entry.match(/^@~\/\.agents\/AGENTS\.md$/gm).length, 1);
  assert.deepEqual(managedLines(target.claudeEntry), IMPORTS);
  for (const path of [join(target.codex, "AGENTS.md"), join(target.gemini, "GEMINI.md"), join(target.canonical, "AGENTS.md")]) {
    assert.ok(!readFileSync(path, "utf8").includes("my own claude rule"), path);
  }
});

test("uninstall removes the Claude import and keeps personal instructions", () => {
  const target = installed("uninstall");
  appendFileSync(target.claudeEntry, "personal rules\n");
  ok(target.run("uninstall"));
  assert.equal(readFileSync(target.claudeEntry, "utf8"), "personal rules\n");
  assert.equal(existsSync(join(target.claude, "agents", "agent-workflow-worker.md")), false);
});

test("a Codex-only repair keeps the installed Claude entrypoint", () => {
  const target = installed("single-platform");
  ok(target.run("repair", ["--target-agent", "Codex"]));
  assert.deepEqual(managedLines(target.claudeEntry), IMPORTS);
  assert.match(target.run("verify").stdout, /"valid":true/);
});

test("moving the Claude target installs the entrypoint in the new root", () => {
  const target = installed("relocation");
  const moved = join(target.root, "claude-moved");
  ok(target.run("repair", [], moved));
  assert.deepEqual(managedLines(join(moved, "CLAUDE.md")), IMPORTS);
  assert.match(target.run("verify").stdout, /"valid":true/);
});

test("a dry run writes no Claude entrypoint", () => {
  const target = fixture("dry-run");
  ok(target.run("install", ["--dry-run"]));
  assert.equal(existsSync(target.claudeEntry), false);
});

test("an entrypoint that carries a copied body is rewritten to the imports", () => {
  const target = fixture("upgrade");
  mkdirSync(target.claude, { recursive: true });
  writeFileSync(target.claudeEntry, "<!-- agent-workflow v7 managed:start -->\n# agent-workflow\n\ncopied shared body\n<!-- agent-workflow v7 managed:end -->\n");
  ok(target.run("install"));
  assert.deepEqual(managedLines(target.claudeEntry), IMPORTS);
  assert.doesNotMatch(readFileSync(target.claudeEntry, "utf8"), /copied shared body/);
  assert.equal(readFileSync(target.claudeEntry, "utf8").match(/managed:start/g).length, 1);
});

test("AC4 repair removes a Codex agent definition an earlier install recorded", () => {
  const target = installed("dropped-agent");
  const retired = join(target.codex, "agents", "agent-workflow-worker.toml");
  const body = "earlier worker\n";
  mkdirSync(join(target.codex, "agents"), { recursive: true });
  writeFileSync(retired, body);
  const statePath = join(target.state, "managed-runtime.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  state.files.push({ path: retired, sha256: createHash("sha256").update(body).digest("hex"), kind: "platform-agent" });
  writeFileSync(statePath, JSON.stringify(state));
  ok(target.run("repair"));
  assert.equal(existsSync(retired), false);
  assert.match(target.run("verify").stdout, /"valid":true/);
});
