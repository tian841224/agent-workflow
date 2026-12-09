import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";

const cli = join(process.cwd(), "dist", "agent-workflow.mjs");
const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: process.cwd(), encoding: "utf8", ...options });

const V8_COMMANDS = ["install", "repair", "verify", "uninstall", "final-check", "review-mark", "pause", "project-doc", "memory-context", "contract-lint"];

test("the CLI exposes exactly the v8 commands and rejects the retired ones", () => {
  const help = run(["--help"]);
  assert.equal(help.status, 0, help.stderr);
  assert.deepEqual(help.stdout.split("Commands:\n")[1].trim().split("\n").map((line) => line.trim()), V8_COMMANDS);
  for (const retired of ["task-init", "task-write", "reclassify", "task-report", "close-task", "block", "resume", "supersede", "waive", "approve-intent", "evidence-run", "review-record", "learn", "knowledge", "skill-draft", "memory-review", "review-cause", "project-resolver", "pre-review", "policy-matrix", "migrate-state", "scratch-run", "pause-mark", "next", "check-run"]) {
    const result = run([retired]);
    assert.equal(result.status, 2, retired);
    assert.match(result.stderr, new RegExp(`Unknown command: ${retired}`));
  }
});

test("a repeated single-value option is an error rather than a silent overwrite", () => {
  const result = run(["project-doc", "--action", "Lookup", "--paths", "a", "--paths", "b", "--repo-root", fixtureTemp("agent-workflow-dup-")]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /duplicate option --paths/);
});

test("an unknown option lists the options the command accepts", () => {
  const result = run(["pause", "--task", "x"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown option\(s\) for pause: --task; allowed: --cwd, --reason, --state-root/);
});

test("the focused test runner rejects missing or outside paths instead of silently running the full suite", () => {
  const missing = spawnSync(process.execPath, ["scripts/run-tests.mjs", "tests-node/no-such-test.test.mjs"], { cwd: process.cwd(), encoding: "utf8" });
  assert.notEqual(missing.status, 0);
  assert.match(missing.stderr, /no requested test files found/);
  const outside = spawnSync(process.execPath, ["scripts/run-tests.mjs", "package.json"], { cwd: process.cwd(), encoding: "utf8" });
  assert.notEqual(outside.status, 0);
  assert.match(outside.stderr, /no requested test files found/);
});

test("the validation runner exposes deterministic focused, affected, regression, and full profiles", () => {
  const focused = spawnSync(process.execPath, ["scripts/run-tests.mjs", "--profile", "focused", "--", "tests-node/skills.test.mjs"], { cwd: process.cwd(), encoding: "utf8" });
  assert.equal(focused.status, 0, focused.stderr);
  assert.match(focused.stderr, /profile=focused files=1/);
  const affected = spawnSync(process.execPath, ["scripts/run-tests.mjs", "--profile=affected", "--", "tests-node/skills.test.mjs"], { cwd: process.cwd(), encoding: "utf8" });
  assert.equal(affected.status, 0, affected.stderr);
  assert.match(affected.stderr, /profile=affected files=1/);
  const fullWithPath = spawnSync(process.execPath, ["scripts/run-tests.mjs", "--profile", "full", "--", "tests-node/skills.test.mjs"], { cwd: process.cwd(), encoding: "utf8" });
  assert.notEqual(fullWithPath.status, 0);
  assert.match(fullWithPath.stderr, /full profile does not accept explicit paths/);
  const unknown = spawnSync(process.execPath, ["scripts/run-tests.mjs", "--profile", "unknown"], { cwd: process.cwd(), encoding: "utf8" });
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /unknown validation profile/);
});

function lintFixture(files) {
  const root = fixtureTemp("agent-workflow-lint-fixture-");
  for (const [path, lines] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), Array.isArray(lines) ? lines.join("\n") : lines);
  }
  return root;
}
const findings = (root) => JSON.parse(run(["contract-lint", "--root", root]).stdout).findings;

test("contract-lint checks documented commands and options against the CLI registry", () => {
  const root = lintFixture({
    ".agents/skills/demo/SKILL.md": [
      "```text",
      "agent-workflow review-mark --result pass --summary \"ok\"",
      "agent-workflow review-mark --task-path <path>",
      "agent-workflow task-init --slug x",
      "```",
      "Run `agent-workflow pause --reason \"x\"` and `agent-workflow final-check`."
    ]
  });
  const result = findings(root).map((finding) => `${finding.line}:${finding.rule}:${finding.detail}`);
  assert.ok(result.includes("3:unknown-option:'agent-workflow review-mark' does not accept --task-path"), JSON.stringify(result));
  assert.ok(result.some((line) => line.startsWith("4:unknown-command:'agent-workflow task-init'")), JSON.stringify(result));
  assert.equal(result.filter((line) => line.startsWith("2:") || line.startsWith("6:")).length, 0, JSON.stringify(result));
});

test("contract-lint flags retired v7 commands, hooks and skills, and honours a rule-scoped allow marker", () => {
  const root = lintFixture({
    "AGENTS.md": [
      "Record it with evidence-run, then close-task.",
      "The session-cleanup and task-reminder hooks are gone.",
      "Load [planning](.agents/skills/planning/SKILL.md) or implementation-spec.",
      "Use pause-mark before asking. <!-- contract-lint:allow=retired-name -->",
      "Set managed_change: true.",
      "Finish with check-run -- npm test."
    ]
  });
  const result = findings(root);
  const retired = result.filter((finding) => finding.rule === "retired-name").map((finding) => finding.line);
  assert.deepEqual([...new Set(retired)].sort(), [1, 2, 3, 5, 6]);
  assert.ok(result.some((finding) => finding.rule === "missing-local-link" && finding.line === 3), "the allow marker silences only the named rule");
});

test("contract-lint points retired task commands and project-resolver at the spec skill, not at development records", () => {
  const root = lintFixture({ "AGENTS.md": ["Run task-init first.", "Ask project-resolver for the path."] });
  const details = findings(root).filter((finding) => finding.rule === "retired-name").map((finding) => finding.detail);
  assert.equal(details.length, 2, JSON.stringify(details));
  for (const detail of details) {
    assert.match(detail, /spec skill/);
    assert.doesNotMatch(detail, /development record|records directory/);
  }
});

test("contract-lint reports a relative Markdown link whose target does not exist", () => {
  const root = lintFixture({
    "README.md": [
      "[gone](docs/decisions/missing-plan.md) and [ok](docs/real.md#goal)",
      "[web](https://example.com/x.md) [anchor](#top) ![img](missing.png) `[code](missing.md)`"
    ],
    "docs/real.md": "# Real\n"
  });
  assert.deepEqual(findings(root).filter((finding) => finding.rule === "missing-local-link").map((finding) => finding.detail), ["docs/decisions/missing-plan.md does not exist"]);
});

test("contract-lint lets the manifest name retired skills and skips dated records", () => {
  const root = lintFixture({
    "adapters/managed-manifest.json": JSON.stringify({ retired_skills: ["implementation-spec", "root-cause"] }, null, 2),
    "docs/discussions/2026-redesign.md": "We dropped evidence-run and task-init.\n",
    "docs/plans/v8.md": "Delete `agent-workflow scratch-run`.\n"
  });
  assert.deepEqual(findings(root), []);
});

test("contract-lint passes on this repository's agent-facing files", () => {
  const result = findings(process.cwd()).filter((finding) => !finding.file.startsWith("docs/") && finding.file !== "README.md");
  assert.deepEqual(result, []);
});
