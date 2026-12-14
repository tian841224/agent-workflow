import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";

const cli = join(process.cwd(), "dist", "agent-workflow.mjs");
// install writes canonical skills under the home directory, so each install gets its own.
const isolatedHome = (root) => ({ ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home") });
let installedRoot;
let policy;
test.before(() => {
  installedRoot = fixtureTemp("agent-workflow-locale-hooks-");
  const install = spawnSync(process.execPath, [cli, "install", "--non-interactive", "--state-root", join(installedRoot, "state"), "--claude-target", join(installedRoot, "claude"), "--codex-target", join(installedRoot, "codex"), "--antigravity-target", join(installedRoot, "gemini")], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(installedRoot) });
  assert.equal(install.status, 0, install.stderr);
  policy = JSON.parse(readFileSync(join(installedRoot, "state", "runtime", "localization-tw-policy.json"), "utf8"));
  assert.deepEqual(Object.keys(policy), ["terms"], "the core rules stay in AGENTS.md; the policy carries only the vocabulary");
  assert.ok(policy.terms.length > 0);
});

function assertPolicy(context) {
  for (const term of policy.terms) assert.ok(context.includes(`${term.avoid}→${term.use}`));
  assert.doesNotMatch(context, /使用臺灣慣用繁體中文|全形標點/, "core rules are not injected");
}

function hookContext(root, platform, payload, command = "locale-context", env = process.env) {
  return spawnSync(process.execPath, [join(process.cwd(), "dist", "agent-workflow-hook.mjs"), command, "--platform", platform, "--state-root", join(root, "state")], { cwd: process.cwd(), encoding: "utf8", input: JSON.stringify(payload), env });
}

test("locale-context injects the installed policy on a submitted prompt", () => {
  const claude = hookContext(installedRoot, "Claude", { hook_event_name: "UserPromptSubmit", prompt: "改一下 README" });
  assert.equal(claude.status, 0, claude.stderr);
  const output = JSON.parse(claude.stdout).hookSpecificOutput;
  assert.equal(output.hookEventName, "UserPromptSubmit");
  assertPolicy(output.additionalContext);
  assert.equal(JSON.parse(hookContext(installedRoot, "Codex", {}).stdout).hookSpecificOutput.hookEventName, "UserPromptSubmit");
});

const uniqueSession = (label) => `locale-${label}-${process.pid}-${Date.now()}`;
const promptOf = (session) => ({ hook_event_name: "UserPromptSubmit", ...(session ? { session_id: session } : {}) });

test("locale-context injects only the vocabulary, and only on the first prompt of a session", () => {
  const session = uniqueSession("once");
  const first = hookContext(installedRoot, "Claude", promptOf(session));
  assert.equal(first.status, 0, first.stderr);
  assertPolicy(JSON.parse(first.stdout).hookSpecificOutput.additionalContext);
  const second = hookContext(installedRoot, "Claude", promptOf(session));
  assert.equal(second.status, 0, second.stderr);
  assert.equal(second.stdout.trim(), "");
  assertPolicy(JSON.parse(hookContext(installedRoot, "Claude", promptOf(uniqueSession("other"))).stdout).hookSpecificOutput.additionalContext);
});

test("locale-context keeps injecting when the payload carries no session id", () => {
  for (let i = 0; i < 2; i += 1) assertPolicy(JSON.parse(hookContext(installedRoot, "Claude", promptOf()).stdout).hookSpecificOutput.additionalContext);
});

test("locale-context on Codex also injects only on the first prompt of a session", () => {
  const session = uniqueSession("codex");
  assertPolicy(JSON.parse(hookContext(installedRoot, "Codex", promptOf(session)).stdout).hookSpecificOutput.additionalContext);
  assert.equal(hookContext(installedRoot, "Codex", promptOf(session)).stdout.trim(), "");
});

test("locale-context keeps injecting when the session marker cannot be written", () => {
  const missing = join(fixtureTemp("agent-workflow-locale-notmp-"), "missing");
  const env = { ...process.env, TEMP: missing, TMP: missing, TMPDIR: missing };
  const session = uniqueSession("nomarker");
  for (let i = 0; i < 2; i += 1) {
    const result = hookContext(installedRoot, "Claude", promptOf(session), "locale-context", env);
    assert.equal(result.status, 0, result.stderr);
    assertPolicy(JSON.parse(result.stdout).hookSpecificOutput.additionalContext);
  }
});

test("a compaction session-start makes the next prompt inject the vocabulary again", () => {
  const session = uniqueSession("compact");
  const noRepo = fixtureTemp("agent-workflow-locale-compact-cwd-");
  assert.notEqual(hookContext(installedRoot, "Claude", promptOf(session)).stdout.trim(), "");
  assert.equal(hookContext(installedRoot, "Claude", promptOf(session)).stdout.trim(), "");
  const start = hookContext(installedRoot, "Claude", { hook_event_name: "SessionStart", source: "compact", session_id: session, cwd: noRepo }, "session-start");
  assert.equal(start.status, 0, start.stderr);
  assertPolicy(JSON.parse(start.stdout).hookSpecificOutput.additionalContext);
  assertPolicy(JSON.parse(hookContext(installedRoot, "Claude", promptOf(session)).stdout).hookSpecificOutput.additionalContext);
});

test("session-start injects the vocabulary directly on Claude, Codex, and Antigravity", () => {
  const noRepo = fixtureTemp("agent-workflow-locale-session-cwd-");
  for (const platform of ["Claude", "Codex"]) {
    const res = hookContext(installedRoot, platform, { hook_event_name: "SessionStart", source: "startup", session_id: uniqueSession(platform), cwd: noRepo }, "session-start");
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout).hookSpecificOutput;
    assert.equal(out.hookEventName, "SessionStart");
    assertPolicy(out.additionalContext);
  }
  const anti = hookContext(installedRoot, "Antigravity", { conversationId: uniqueSession("anti"), workspacePaths: [noRepo] }, "session-start");
  assert.equal(anti.status, 0, anti.stderr);
  assertPolicy(JSON.parse(anti.stdout).injectSteps.map((s) => s.systemMessage.systemMessage).join("\n"));
});

test("locale-context on Antigravity injects systemMessage on SessionStart and skips later invocations", () => {
  const sessionStart = JSON.parse(hookContext(installedRoot, "Antigravity", { hookEventName: "SessionStart" }).stdout);
  assertPolicy(sessionStart.injectSteps[0].systemMessage.systemMessage);
  const first = JSON.parse(hookContext(installedRoot, "Antigravity", { invocationNum: 0 }).stdout);
  assertPolicy(first.injectSteps[0].systemMessage.systemMessage);
  assert.deepEqual(JSON.parse(hookContext(installedRoot, "Antigravity", { invocationNum: 2 }).stdout), { injectSteps: [] });
});

test("there is no after-reply lint: the retired locale-lint hook command is rejected", () => {
  const result = hookContext(installedRoot, "Claude", { last_assistant_message: "運行服務器" }, "locale-lint");
  assert.equal(result.status, 2);
  assert.equal(result.stdout.trim(), "");
});

test("locale-context is a no-op with exit 0 when no localization policy is installed", () => {
  const root = fixtureTemp("agent-workflow-locale-none-");
  const state = join(root, "state");
  const install = spawnSync(process.execPath, [cli, "install", "--non-interactive", "--skills", "workflow", "--state-root", state, "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  assert.equal(install.status, 0, install.stderr);
  // localization-tw is a required skill, so every install writes the policy and no --skills value
  // can exclude it; deleting it is the only way to reach the state this degradation path covers.
  const policy = join(state, "runtime", "localization-tw-policy.json");
  assert.ok(existsSync(policy), "the installer is expected to write the policy for a required skill");
  rmSync(policy);
  const result = hookContext(root, "Claude", { hook_event_name: "UserPromptSubmit" });
  assert.equal(result.status, 0);
  assert.equal(result.stdout.trim(), "");
});
