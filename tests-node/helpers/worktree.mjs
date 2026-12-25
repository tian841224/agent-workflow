import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";

// v8 enforcement point: session-start / stop-check hooks plus the final-check, review-mark and pause
// commands, observed only through the built bundles against a throwaway git repository.
export const cliBundle = join(process.cwd(), "dist", "agent-workflow.mjs");
export const hookBundle = join(process.cwd(), "dist", "agent-workflow-hook.mjs");
export const GIT_ENV = { GIT_AUTHOR_NAME: "t", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "t", GIT_COMMITTER_EMAIL: "t@example.invalid", GIT_CONFIG_NOSYSTEM: "1" };

export const MODULE_DOC = `---
doc_type: module
covers:
  - src/app.js
---
# App

## Responsibility
x
## Entrypoints
x
## Flow
x
## Shared state
x
## Invariants and gotchas
x
## Unverified
x
`;

// The project's own final check: `node check.js` exits with CHECK_EXIT (default 0) and, when CHECK_WRITE
// holds a JSON object of path -> content, first writes those files ({hr} becomes a value that differs per run).
const CHECK_SCRIPT = `const fs = require("node:fs");
const path = require("node:path");
const writes = process.env.CHECK_WRITE ? JSON.parse(process.env.CHECK_WRITE) : {};
for (const [name, content] of Object.entries(writes)) {
  fs.mkdirSync(path.dirname(name), { recursive: true });
  fs.writeFileSync(name, content.replace("{hr}", String(process.hrtime.bigint())));
}
process.exit(Number(process.env.CHECK_EXIT || 0));
`;

// From here on, the hooks of this box write down every path they open; returns those recorded since the last call.
export function recordPaths(box, { link, target, mapped } = {}) {
  const log = join(box.base, "paths.log");
  box.env.NODE_OPTIONS = `--require "${join(import.meta.dirname, "path-recorder.cjs").replaceAll("\\", "/")}"`;
  box.env.PATH_RECORDER_LOG = log;
  if (link) box.env.PATH_RECORDER_LINK = link;
  if (target) box.env.PATH_RECORDER_TARGET = target;
  if (mapped) box.env.PATH_RECORDER_MAPPED = mapped;
  return () => {
    const lines = readFileSync(log, "utf8").trim().split("\n").map((line) => line.split("\t"));
    writeFileSync(log, "");
    return lines.map(([call, path]) => ({ call, path }));
  };
}

export function sandbox(t) {
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-v8-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const repo = join(base, "repo");
  const state = join(base, "state");
  const home = join(base, "home");
  const env = { ...process.env, ...GIT_ENV, HOME: home, USERPROFILE: home, CODEX_HOME: join(home, ".codex"), CLAUDE_CONFIG_DIR: join(home, ".claude"), AGENT_WORKFLOW_STATE_ROOT: state, CLAUDECODE: "", CODEX_THREAD_ID: "" };
  const git = (...args) => {
    const result = spawnSync("git", ["-C", repo, ...args], { encoding: "utf8", env });
    assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
    return result.stdout.trim();
  };
  const write = (path, content) => { mkdirSync(dirname(join(repo, path)), { recursive: true }); writeFileSync(join(repo, path), content); };
  const read = (path) => readFileSync(join(repo, path), "utf8");
  mkdirSync(repo, { recursive: true });
  git("init", "-q", "-b", "main");
  write("src/app.js", "export const value = 1;\n");
  write("README.md", "# Fixture\n");
  write("docs/modules/app.md", MODULE_DOC);
  write(".gitignore", "ignored/\n");
  write("AGENTS.md", "# Rules\n");
  write(".agents/skills/demo/SKILL.md", "---\nname: demo\n---\n# Demo\n");
  write(".agents/skills/demo/references/guide.md", "# Guide\n");
  write("check.js", CHECK_SCRIPT);
  git("add", "-A");
  git("commit", "-q", "-m", "initial");
  const hook = (command, payload = {}, platform = "Claude") => {
    const result = spawnSync(process.execPath, [hookBundle, command, "--platform", platform, "--state-root", state], { encoding: "utf8", env, input: JSON.stringify({ cwd: repo, session_id: "s1", ...payload }), timeout: 60000 });
    assert.equal(result.status, 0, result.stderr);
    return result.stdout.trim() ? JSON.parse(result.stdout.trim().split("\n").pop()) : {};
  };
  const cli = (args, options = {}) => {
    const result = spawnSync(process.execPath, [cliBundle, ...args], { cwd: options.cwd || repo, encoding: "utf8", env: { ...env, ...options.env }, timeout: 60000 });
    const last = result.stdout.trim().split("\n").pop();
    let json; try { json = JSON.parse(last); } catch { json = undefined; }
    return { ...result, json };
  };
  const specFile = join(base, "spec.md");
  writeFileSync(specFile, "使用者的原始需求原文與確認過的規格\n");
  const box = {
    base, repo, state, env, git, write, read, hook, cli,
    start: (payload = {}) => hook("session-start", { hook_event_name: "SessionStart", source: "startup", ...payload }),
    stop: (payload = {}, platform = "Claude") => hook("stop-check", { hook_event_name: "Stop", ...payload }, platform),
    // The final check is refused until the review passes, so a test reviews before it calls these.
    pass: (args = []) => cli(["final-check", "--command", "node check.js", ...args]),
    fail: () => cli(["final-check", "--command", "node check.js"], { env: { CHECK_EXIT: "3" } }),
    specFile,
    // The files the brief lists: path (as shown, with control characters escaped), class, status, and the copy paths.
    // A copy named without a directory lives under the brief's base_dir, so it is resolved here to the path a reviewer would read.
    filesOf: (prepared) => {
      const lines = prepared.json.briefs[0].text.split("\n");
      const directory = lines.map((line) => /^base_dir: (.+)$/.exec(line)?.[1]).find(Boolean);
      const full = (value) => value === undefined || !directory || /[\\/]/.test(value) || ["absent", "unavailable", "HEAD"].includes(value) ? value : `${directory}/${value}`;
      return lines.flatMap((line) => { const found = /^- (.+?)（(\w+)，(\w+)）base: (.*?)(?:；since: (.*))?$/.exec(line); return found ? [{ path: found[1], class: found[2], status: found[3], base: full(found[4]), since: full(found[5]) }] : []; });
    },
    prepare: (extra = []) => cli(["review-mark", "--prepare", "--spec", specFile, ...extra]),
    lookup: (dir = "src/") => cli(["project-doc", "--action", "Lookup", "--repo-root", repo, "--paths", dir]),
    // A review is recorded against the scope --prepare handed out, so the helper prepares first. The judgement that the change
    // touches no security boundary comes from the flag, which is the path of a platform without the Claude hook.
    review: (summary = "reviewed", result = "pass", boundary = "no") => { cli(["review-mark", "--prepare", "--spec", specFile]); return cli(["review-mark", "--result", result, "--summary", summary, "--security-boundary", boundary]); },
    // The security review follows a code review that judged the change to touch the security boundary.
    securityReview: (summary = "security ok", result = "pass") => { cli(["review-mark", "--prepare", "--role", "security", "--spec", specFile]); return cli(["review-mark", "--result", result, "--role", "security", "--summary", summary]); },
    stateFile: () => join(state, "worktrees", readdirSync(join(state, "worktrees")).find((name) => name.endsWith(".json")))
  };
  return box;
}

export const blocked = (result) => result.decision === "block";

export function lockPath(box) { return `${box.stateFile()}.lock`; }

export const finalCheckTask = (extra = {}) => ({ id: "b1", type: "shell", status: "running", description: "完整檢查", command: 'agent-workflow final-check --command "npm run ci"', ...extra });
