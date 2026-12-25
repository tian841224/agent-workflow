import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, readdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";

const ROLES = ["code-reviewer", "security-reviewer"];

// The default state root under home counts as a real install, so without a CLI directory of its own the fixture would
// overwrite the user's global agent-workflow command.
function fixture(label, homeState = false) {
  const root = fixtureTemp(`agent-workflow-reviewer-agents-${label}-`);
  const paths = { root, state: homeState ? join(root, "home", ".agent-workflow") : join(root, "state"), claude: join(root, "claude"), codex: join(root, "codex"), gemini: join(root, "gemini") };
  const run = (action, extra = []) => spawnSync(process.execPath, [join(process.cwd(), "dist", "agent-workflow.mjs"), action, "--non-interactive", "--state-root", paths.state,
    "--claude-target", paths.claude, "--codex-target", paths.codex, "--antigravity-target", paths.gemini, ...extra],
  { cwd: process.cwd(), encoding: "utf8", env: { ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home"), AGENT_WORKFLOW_CLI_DIR: join(root, "bin") } });
  const ok = (action, extra) => { const result = run(action, extra); assert.equal(result.status, 0, result.stdout + result.stderr); return result; };
  const claudeAgent = (role) => join(paths.claude, "agents", `${role}.md`);
  const codexAgent = (role) => join(paths.codex, "agents", `${role}.toml`);
  return { ...paths, run, ok, claudeAgent, codexAgent };
}

test("install writes the Claude reviewer definitions with read-only tools on the main conversation's model", () => {
  const target = fixture("claude");
  target.ok("install");
  for (const role of ROLES) {
    const body = readFileSync(target.claudeAgent(role), "utf8");
    // From Claude Code v2.1.251 `model: inherit` outranks CLAUDE_CODE_SUBAGENT_MODEL, so a lower default subagent model never downgrades review.
    assert.match(body, new RegExp(`^---\\nname: ${role}\\ndescription: .+\\ntools: Read, Grep, Glob\\nmodel: inherit\\n---\\n`));
    assert.match(body, /review-mark --prepare 產生的 brief/);
    assert.match(body, /依 brief 的「回報格式」逐字回報/);
    assert.equal(body, readFileSync(join("adapters", "claude", "agents", `${role}.md`), "utf8"));
  }
});

test("install writes the Codex reviewer definitions without disabling the shell tool", () => {
  const target = fixture("codex");
  target.ok("install");
  for (const role of ROLES) {
    const installed = readFileSync(target.codexAgent(role), "utf8");
    assert.equal(installed, readFileSync(join("adapters", "codex", "agents", `${role}.toml`), "utf8"), "copied byte for byte");
    // A Windows checkout may hand the source over with CRLF line ends; TOML reads either.
    const body = installed.replaceAll("\r\n", "\n");
    assert.match(body, new RegExp(`^name = "${role}"\\ndescription = ".+"\\ndeveloper_instructions = """\\n`));
    assert.match(body, /^description = ".*僅可執行允許清單內的唯讀指令/m);
    assert.match(body, /只能執行唯讀指令/);
    assert.doesNotMatch(body, /shell_tool|\[features\]/);
  }
  assert.equal(existsSync(join(target.gemini, "agents")), false, "Antigravity gets no reviewer definitions");
  assert.match(target.run("verify").stdout, /"valid":true/);
});

test("repair is idempotent and a single-platform repair keeps the other platform's definitions", () => {
  const target = fixture("repair");
  target.ok("install");
  target.ok("repair");
  target.ok("repair", ["--target-agent", "Codex"]);
  assert.deepEqual(readdirSync(join(target.claude, "agents")).sort(), ["code-reviewer.md", "security-reviewer.md"]);
  assert.deepEqual(readdirSync(join(target.codex, "agents")).sort(), ["code-reviewer.toml", "security-reviewer.toml"]);
  const files = JSON.parse(readFileSync(join(target.state, "managed-runtime.json"), "utf8")).files;
  assert.equal(files.filter((record) => record.kind === "platform-reviewer").length, 4);
  assert.match(target.run("verify").stdout, /"valid":true/);
});

test("uninstall removes the definitions and leaves the user's own agent files", () => {
  const target = fixture("uninstall");
  mkdirSync(join(target.claude, "agents"), { recursive: true });
  mkdirSync(join(target.codex, "agents"), { recursive: true });
  writeFileSync(join(target.claude, "agents", "mine.md"), "my claude agent\n");
  writeFileSync(join(target.codex, "agents", "mine.toml"), 'name = "mine"\n');
  target.ok("install");
  assert.equal(readFileSync(join(target.claude, "agents", "mine.md"), "utf8"), "my claude agent\n");
  target.ok("repair");
  target.ok("uninstall");
  for (const role of ROLES) { assert.equal(existsSync(target.claudeAgent(role)), false); assert.equal(existsSync(target.codexAgent(role)), false); }
  assert.deepEqual(readdirSync(join(target.claude, "agents")), ["mine.md"]);
  assert.deepEqual(readdirSync(join(target.codex, "agents")), ["mine.toml"]);
});

test("uninstall removes an agents directory that only held the definitions", () => {
  const target = fixture("empty-directory");
  target.ok("install");
  target.ok("uninstall");
  assert.equal(existsSync(join(target.claude, "agents")), false);
  assert.equal(existsSync(join(target.codex, "agents")), false);
});

test("a definition the user edited survives repair and uninstall", () => {
  const target = fixture("edited");
  target.ok("install");
  writeFileSync(target.claudeAgent("code-reviewer"), "my own reviewer\n");
  const repaired = JSON.parse(target.ok("repair").stdout);
  const notice = repaired.notices.find((text) => text.includes("code-reviewer.md"));
  assert.match(notice, /review-guard 限制為唯讀/, "the notice says the agent type is still restricted");
  assert.equal(readFileSync(target.claudeAgent("code-reviewer"), "utf8"), "my own reviewer\n");
  assert.ok(existsSync(target.claudeAgent("security-reviewer")));
  target.ok("uninstall");
  assert.equal(readFileSync(target.claudeAgent("code-reviewer"), "utf8"), "my own reviewer\n");
  assert.equal(existsSync(target.claudeAgent("security-reviewer")), false);
});

test("a same-named agent file that existed before the first install is never overwritten or removed", () => {
  const target = fixture("preexisting");
  mkdirSync(join(target.codex, "agents"), { recursive: true });
  writeFileSync(target.codexAgent("security-reviewer"), 'name = "security-reviewer"\n');
  target.ok("install");
  assert.equal(readFileSync(target.codexAgent("security-reviewer"), "utf8"), 'name = "security-reviewer"\n');
  assert.ok(existsSync(target.codexAgent("code-reviewer")));
  target.ok("uninstall");
  assert.equal(readFileSync(target.codexAgent("security-reviewer"), "utf8"), 'name = "security-reviewer"\n');
});

test("a dry run writes no definitions", () => {
  const target = fixture("dry-run");
  target.ok("install", ["--dry-run"]);
  assert.equal(existsSync(join(target.claude, "agents")), false);
  assert.equal(existsSync(join(target.codex, "agents")), false);
});

const allowRules = (target) => JSON.parse(readFileSync(join(target.claude, "settings.json"), "utf8")).permissions?.allow ?? [];

test("install lets Claude read the review copies, and uninstall removes only that rule", () => {
  const target = fixture("allow");
  mkdirSync(target.claude, { recursive: true });
  writeFileSync(join(target.claude, "settings.json"), JSON.stringify({ permissions: { allow: ["Bash(npm test)"] } }));
  // Claude Code matches Windows paths in POSIX form: C:\Users\x becomes /c/Users/x, written after the `//` absolute prefix.
  const posix = process.platform === "win32" ? target.state.replace(/^([A-Za-z]):/, (_, drive) => `/${drive.toLowerCase()}`).replaceAll("\\", "/") : target.state;
  const rule = `Read(/${posix}/worktrees/*/blobs/**)`;
  target.ok("install");
  target.ok("repair");
  assert.deepEqual(allowRules(target), ["Bash(npm test)", rule]);
  target.ok("uninstall");
  assert.deepEqual(allowRules(target), ["Bash(npm test)"]);
});

test("a rule the user already had is neither duplicated nor removed", () => {
  const target = fixture("allow-home", true);
  const rule = "Read(~/.agent-workflow/worktrees/*/blobs/**)";
  mkdirSync(target.claude, { recursive: true });
  writeFileSync(join(target.claude, "settings.json"), JSON.stringify({ permissions: { allow: [rule] } }));
  target.ok("install");
  assert.deepEqual(allowRules(target), [rule]);
  target.ok("uninstall");
  assert.deepEqual(allowRules(target), [rule]);
});

test("a state root under home gets a home-relative rule", () => {
  const target = fixture("allow-tilde", true);
  target.ok("install");
  assert.deepEqual(allowRules(target), ["Read(~/.agent-workflow/worktrees/*/blobs/**)"]);
});

test("an agents directory that is a link receives nothing and the install says why", () => {
  const target = fixture("linked");
  const elsewhere = join(target.root, "dotfiles-agents");
  mkdirSync(elsewhere, { recursive: true });
  mkdirSync(target.claude, { recursive: true });
  symlinkSync(elsewhere, join(target.claude, "agents"), process.platform === "win32" ? "junction" : "dir");
  const installed = JSON.parse(target.ok("install").stdout);
  assert.deepEqual(readdirSync(elsewhere), [], "nothing is written through the link");
  assert.ok(installed.notices.some((text) => text.includes(join(target.claude, "agents")) && /連結/.test(text)), installed.notices.join("\n"));
  assert.ok(existsSync(target.codexAgent("code-reviewer")), "other platforms are unaffected");
  const files = JSON.parse(readFileSync(join(target.state, "managed-runtime.json"), "utf8")).files;
  assert.equal(files.filter((record) => record.kind === "platform-reviewer" && record.path.startsWith(target.claude)).length, 0);
  target.ok("repair");
  target.ok("uninstall");
  assert.deepEqual(readdirSync(elsewhere), []);
  assert.equal(existsSync(target.codexAgent("code-reviewer")), false);
});
