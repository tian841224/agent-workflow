import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { parse } from "smol-toml";
import { fixtureTemp } from "./helpers/temp.mjs";

function fixture() {
  const home = fixtureTemp("mcp-");
  const env = {
    ...process.env, HOME: home, USERPROFILE: home,
    AGENT_WORKFLOW_STATE_ROOT: join(home, "state"), AGENT_WORKFLOW_CLI_DIR: join(home, "cli")
  };
  const run = (target, ...args) => spawnSync(process.execPath, [
    "dist/agent-workflow.mjs", "install", "--non-interactive", "--target-agent", target, "--skills", "all", ...args
  ], { env, encoding: "utf8" });
  const uninstall = () => spawnSync(process.execPath, ["dist/agent-workflow.mjs", "uninstall", "--non-interactive"], { env, encoding: "utf8" });
  return { home, run, uninstall, claude: join(home, ".claude.json"), codex: join(home, ".codex", "config.toml"), gemini: join(home, ".gemini", "config", "mcp_config.json") };
}

test("opting in registers native MCP servers once and uninstall leaves their configuration intact", () => {
  const { run, uninstall, claude, codex, gemini } = fixture();
  const dry = run("All", "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  for (const file of [claude, codex, gemini]) assert.equal(existsSync(file), false);
  const install = run("All");
  assert.equal(install.status, 0, install.stderr);
  const raw = [claude, codex, gemini].map(path => readFileSync(path, "utf8"));
  const github = "https://api.githubcopilot.com/mcp/";
  const headers = { "X-MCP-Toolsets": "context,repos,issues,projects,pull_requests,actions" };
  const penpot = "http://127.0.0.1:4401/mcp";
  const playwright = { command: "npx", args: ["-y", "@playwright/mcp@0.0.87", "--isolated", "--headless"] };
  assert.deepEqual(JSON.parse(raw[0]).mcpServers, {
    github: { type: "http", url: github, headers }, penpot: { type: "http", url: penpot }, playwright: { type: "stdio", ...playwright }
  });
  assert.deepEqual(JSON.parse(JSON.stringify(parse(raw[1]).mcp_servers)), {
    github: { url: github, http_headers: headers }, penpot: { url: penpot }, playwright
  });
  assert.deepEqual(JSON.parse(raw[2]).mcpServers, {
    github: { serverUrl: github, headers }, penpot: { serverUrl: penpot }, playwright
  });
  const again = run("All");
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual([claude, codex, gemini].map(path => readFileSync(path, "utf8")), raw);
  const removed = uninstall();
  assert.equal(removed.status, 0, removed.stderr);
  assert.deepEqual([claude, codex, gemini].map(path => readFileSync(path, "utf8")), raw);
});

test("a server named after a default with a hyphen suffix, in any case, counts as that default", () => {
  const { run, codex } = fixture();
  // The first install also reports the Codex hook approval; only the MCP notice is under test.
  const mcpNotices = (result) => JSON.parse(result.stdout).notices.filter((text) => text.startsWith("Codex MCP"));
  mkdirSync(dirname(codex), { recursive: true });
  const own = '[mcp_servers.penpot-cloud]\nurl = "https://example.invalid/mcp"\n';
  writeFileSync(codex, own);
  const partial = run("Codex");
  assert.equal(partial.status, 0, partial.stderr);
  assert.deepEqual(mcpNotices(partial), ["Codex MCP：已新增 github、playwright"]);
  assert.deepEqual(Object.keys(parse(readFileSync(codex, "utf8")).mcp_servers).sort(), ["github", "penpot-cloud", "playwright"]);

  writeFileSync(codex, own + '\n[mcp_servers.GitHub-Enterprise]\nurl = "https://example.invalid/gh"\n\n[mcp_servers.playwright-custom]\ncommand = "custom"\n');
  const before = readFileSync(codex, "utf8");
  const covered = run("Codex");
  assert.equal(covered.status, 0, covered.stderr);
  assert.deepEqual(mcpNotices(covered), ["Codex MCP：沿用既有設定"]);
  assert.equal(readFileSync(codex, "utf8"), before);

  writeFileSync(codex, '[mcp_servers.penpotx]\nurl = "https://example.invalid/mcp"\n');
  const unrelated = run("Codex");
  assert.equal(unrelated.status, 0, unrelated.stderr);
  assert.deepEqual(mcpNotices(unrelated), ["Codex MCP：已新增 github、penpot、playwright"]);
});

test("MCP notices list only missing names and JSON merges preserve existing numeric literals", () => {
  const { run, claude } = fixture();
  const original = '{"id":9007199254740993,"mcpServers":{"github":{"command":"custom","limits":[9007199254740995,1e400,0.0000123400]}}}';
  writeFileSync(claude, original);
  const dry = run("Claude", "--dry-run");
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(JSON.parse(dry.stdout).notices, ["Claude MCP：預計新增 penpot、playwright"]);
  assert.equal(readFileSync(claude, "utf8"), original);
  const result = run("Claude");
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout).notices, ["Claude MCP：已新增 penpot、playwright"]);
  const saved = readFileSync(claude, "utf8");
  assert.match(saved, /"id"\s*:\s*9007199254740993/);
  assert.match(saved, /"limits"\s*:\s*\[\s*9007199254740995,\s*1e400,\s*0\.0000123400\s*\]/);
  assert.equal(JSON.parse(saved).mcpServers.github.command, "custom");
  const again = run("Claude");
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).notices, ["Claude MCP：沿用既有設定"]);
});

test("custom targets keep unrelated keys, comments, existing MCP entries and private file permissions", () => {
  const { home, run, claude, codex, gemini } = fixture();
  const target = join(home, "custom");
  mkdirSync(target);
  const json = join(target, ".claude.json");
  const codexTarget = join(home, "custom-codex");
  mkdirSync(codexTarget);
  const toml = join(codexTarget, "config.toml");
  const existing = { github: { command: "my-github" }, extra: { command: "own" } };
  writeFileSync(json, JSON.stringify({ theme: "dark", mcpServers: existing }), { mode: 0o600 });
  const prefix = '# keep\n[mcp_servers."playwright"]\nenabled = false\ncommand = "mine"';
  writeFileSync(toml, prefix, { mode: 0o600 });
  const result = run("Both", "--claude-target", target, "--codex-target", codexTarget);
  assert.equal(result.status, 0, result.stderr);
  const saved = JSON.parse(readFileSync(json, "utf8"));
  assert.equal(saved.theme, "dark");
  assert.deepEqual(saved.mcpServers.github, existing.github);
  assert.deepEqual(saved.mcpServers.extra, existing.extra);
  assert.equal(saved.mcpServers.penpot.url, "http://127.0.0.1:4401/mcp");
  const updated = readFileSync(toml, "utf8");
  assert.ok(updated.startsWith(prefix));
  assert.deepEqual({ ...parse(updated).mcp_servers.playwright }, { enabled: false, command: "mine" });
  assert.equal(parse(updated).mcp_servers.github.url, "https://api.githubcopilot.com/mcp/");
  if (process.platform !== "win32") for (const path of [toml, json]) assert.equal(statSync(path).mode & 0o777, 0o600);
  for (const path of [claude, codex, gemini]) assert.equal(existsSync(path), false);
});

for (const [client, reason, invalid] of [
  ["claude", "a null server", '{"mcpServers":{"github":null},"secret":"private-marker"}'],
  ["gemini", "a numeric server", '{"mcpServers":{"penpot":9007199254740993},"secret":"private-marker"}'],
  ["codex", "malformed TOML", '[mcp_servers]\nabc = "private-marker'],
  ["codex", "a closed inline table", 'mcp_servers = { github = { command = "private-marker" } }'],
  ["gemini", "an array of servers", '{"mcpServers":[1],"secret":"private-marker"}']
]) {
  test(`${client} MCP setup stops before writing and reports only the path for ${reason}`, () => {
    const paths = fixture();
    const path = paths[client];
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, invalid);
    const result = paths.run("All");
    assert.notEqual(result.status, 0);
    assert.ok(result.stderr.includes(path), result.stderr);
    assert.doesNotMatch(result.stdout + result.stderr, /private-marker/);
    assert.equal(readFileSync(path, "utf8"), invalid);
    assert.equal(existsSync(client === "claude" ? paths.codex : paths.claude), false);
    assert.equal(existsSync(join(paths.home, "state", "runtime")), false);
  });
}

test("MCP setup refuses redirected configuration paths", () => {
  const { home, run, gemini } = fixture();
  const outside = join(home, "other");
  mkdirSync(outside);
  mkdirSync(join(home, ".gemini", "config"), { recursive: true });
  symlinkSync(outside, gemini, process.platform === "win32" ? "junction" : "dir");
  const result = run("Antigravity");
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /mcp_config\.json/);
  assert.ok(statSync(gemini).isDirectory());
});
