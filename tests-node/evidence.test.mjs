import { gate as runGate, fingerprint as runFingerprint, sourceModule } from "./source-module.mjs";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { compile } from "./policy-compiler.mjs";
import { fixtureTemp } from "./helpers/temp.mjs";

const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8" });
const vcs = (repo, args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });

function validTask(overrides = {}) {
  return {
    schema_version: 7,
    id: "20260101-000000-evidence-test",
    project_id: "0123456789abcdef",
    worktree_id: "0123456789abcdef",
    code_change: true,
    managed_change: true,
    risk_flags: [],
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    state_revision: 1,
    plan_revision: 1,
    lifecycle: { status: "in_progress", transitions: [{ at: "2026-01-01T00:00:00.000Z", action: "create", from: "new", to: "in_progress", actor: "test" }] },
    evidence: [],
    waivers: [],
    ...overrides
  };
}

test("role evidence survives a commit of the reviewed work and goes stale when the reviewed diff changes", () => {
  const root = fixtureTemp("agent-workflow-role-freshness-");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  vcs(repo, ["init", "-q"]);
  vcs(repo, ["config", "user.email", "t@e.com"]);
  vcs(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "reviewed.txt"), "one");
  writeFileSync(join(repo, "unrelated.txt"), "one");
  vcs(repo, ["add", "."]);
  vcs(repo, ["commit", "-q", "-m", "init"]);
  const head = vcs(repo, ["rev-parse", "HEAD"]).stdout.trim();
  // The task directory lives in the state root, outside the repo, exactly as a real one does.
  const task = join(root, "state", "task");
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Freshness\n\n## Goal\n\nVerify diff-scoped role evidence.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] fixture is valid\n\n### Acceptance cases\n\n- **AC1** reviewed change\n  - Given a reviewed delivery\n  - When the gate runs\n  - Then the review is judged against its own diff\n  - Verify: `node -e 0`\n");
  const path = join(task, "task.json");
  // managed_change: true with the task's acceptance case waived for this role-freshness fixture,
  // so the only thing left to go stale is role.reviewer.
  const classification = { managed_change: true, workflow_request: ["reviewer"], impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "high", task_type: "fix", base_commit: head, project_docs: { not_warranted: [{ path: "reviewed.txt", reason: "fixture" }, { path: "unrelated.txt", reason: "fixture" }] } };
  const reviewedPaths = "reviewed.txt,unrelated.txt";
  const scopedDigest = () => JSON.parse(runFingerprint(["--path", repo, "--base", head, "--paths", reviewedPaths]).stdout).reviewed_diff_sha256;
  writeFileSync(path, JSON.stringify(validTask(classification)));
  const planHash = compile(validTask(classification)).plan_hash;
  const intentHash = JSON.parse(run(["approve-intent", "--task-path", path, "--confirmed-by", "test"]).stdout).intent_hash;
  writeFileSync(join(repo, "reviewed.txt"), "two");
  const evidence = [
    { kind: "role", id: "role.reviewer", result: "pass", at: "2026-01-01T00:00:00.000Z", plan_hash: planHash, intent_hash: intentHash, plan_revision: 1, reviewed_base: head, reviewed_paths: reviewedPaths.split(","), reviewed_diff_sha256: scopedDigest(), delivery_hash: "0".repeat(64) }
  ];
  const waiver = { at: "2026-01-01T00:00:00.000Z", actor: "test", confirmed_by_user: "test", requirement_id: "acceptance.AC1", plan_hash: planHash, plan_revision: 1, intent_hash: intentHash };
  writeFileSync(path, JSON.stringify(validTask({ ...classification, evidence, waivers: [waiver] })));
  const gate = () => JSON.parse(runGate(["--task-path", path, "--repo-root", repo]).stdout);
  assert.equal(gate().valid, true, JSON.stringify(gate().errors));
  // Committing the reviewed work leaves the tree identical to what was reviewed. A HEAD-based
  // workspace fingerprint invalidated on the commit itself; a reviewed_base digest does not.
  vcs(repo, ["add", "."]);
  vcs(repo, ["commit", "-q", "-m", "deliver"]);
  assert.equal(gate().valid, true, "committing the reviewed work must not invalidate the review");
  writeFileSync(join(repo, "reviewed.txt"), "three");
  const stale = gate();
  assert.equal(stale.valid, false);
  assert.ok(stale.errors.some((error) => /reviewed diff changed/.test(error)), stale.errors.join("; "));
});

test("role evidence that skips a delivered path is rejected even when its own digest still matches", () => {
  const root = fixtureTemp("agent-workflow-role-coverage-");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  vcs(repo, ["init", "-q"]);
  vcs(repo, ["config", "user.email", "t@e.com"]);
  vcs(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "reviewed.txt"), "one");
  writeFileSync(join(repo, "skipped.txt"), "one");
  vcs(repo, ["add", "."]);
  vcs(repo, ["commit", "-q", "-m", "init"]);
  const head = vcs(repo, ["rev-parse", "HEAD"]).stdout.trim();
  const task = join(root, "state", "task");
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Coverage\n\n## Goal\n\nVerify the reviewed scope must cover the delivery.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] fixture is valid\n");
  const path = join(task, "task.json");
  const classification = { workflow_request: ["reviewer"], impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "high", task_type: "fix" };
  writeFileSync(path, JSON.stringify(validTask(classification)));
  const planHash = compile(validTask(classification)).plan_hash;
  const intentHash = JSON.parse(run(["approve-intent", "--task-path", path, "--confirmed-by", "test"]).stdout).intent_hash;
  writeFileSync(join(repo, "skipped.txt"), "two");
  const digest = JSON.parse(runFingerprint(["--path", repo, "--base", head, "--paths", "reviewed.txt"]).stdout).reviewed_diff_sha256;
  writeFileSync(path, JSON.stringify(validTask({
    ...classification,
    evidence: [{ kind: "role", id: "role.reviewer", result: "pass", at: "2026-01-01T00:00:00.000Z", plan_hash: planHash, intent_hash: intentHash, plan_revision: 1, reviewed_base: head, reviewed_paths: ["reviewed.txt"], reviewed_diff_sha256: digest, delivery_hash: "0".repeat(64) }]
  })));
  const gated = JSON.parse(runGate(["--task-path", path, "--repo-root", repo]).stdout);
  assert.equal(gated.valid, false);
  assert.ok(gated.errors.some((error) => /does not cover every changed path.*skipped\.txt/.test(error)), gated.errors.join("; "));
});

// Role evidence carries an explicit pass/fail verdict, so it is what exercises "the newest entry for
// a requirement wins, even when it is worse than an earlier one".
test("a later failing role evidence entry overrides an earlier passing one for the same requirement", () => {
  const root = fixtureTemp("agent-workflow-latest-evidence-");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  const vcsHere = (args) => spawnSync("git", ["-C", repo, ...args], { encoding: "utf8" });
  vcsHere(["init", "-q"]); vcsHere(["config", "user.email", "t@e.com"]); vcsHere(["config", "user.name", "t"]);
  writeFileSync(join(repo, "reviewed.txt"), "one");
  vcsHere(["add", "."]); vcsHere(["commit", "-q", "-m", "init"]);
  const head = vcsHere(["rev-parse", "HEAD"]).stdout.trim();
  const task = join(root, "state", "task");
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Latest evidence\n\n## Goal\n\nVerify newest-wins evidence selection.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] fixture is valid\n");
  const path = join(task, "task.json");
  const classification = { workflow_request: ["reviewer"], impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "high", task_type: "fix" };
  writeFileSync(path, JSON.stringify(validTask(classification)));
  const planHash = compile(validTask(classification)).plan_hash;
  const digest = JSON.parse(runFingerprint(["--path", repo, "--base", head, "--paths", "reviewed.txt"]).stdout).reviewed_diff_sha256;
  const role = (result, at) => ({ kind: "role", id: "role.reviewer", result, at, plan_hash: planHash, intent_hash: "1".repeat(64), plan_revision: 1, reviewed_base: head, reviewed_paths: ["reviewed.txt"], reviewed_diff_sha256: digest, delivery_hash: "0".repeat(64) });
  writeFileSync(path, JSON.stringify(validTask({ ...classification, evidence: [role("pass", "2026-01-01T00:00:00.000Z"), role("fail", "2026-01-02T00:00:00.000Z")] })));
  const gated = JSON.parse(runGate(["--task-path", path, "--repo-root", repo]).stdout);
  assert.ok(gated.errors.some((error) => error.includes("role.reviewer")), gated.errors.join("; "));
});

test("runtime evidence becomes stale when the delivered worktree changes after validation", () => {
  const root = fixtureTemp("agent-workflow-delivery-freshness-");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  vcs(repo, ["init", "-q"]); vcs(repo, ["config", "user.email", "t@e.com"]); vcs(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "tracked.txt"), "one");
  vcs(repo, ["add", "."]); vcs(repo, ["commit", "-q", "-m", "init"]);
  const head = vcs(repo, ["rev-parse", "HEAD"]).stdout.trim();
  const task = join(root, "state", "task"); mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Delivery freshness\n\n## Goal\n\nVerify runtime evidence follows the delivered diff.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] stale delivery is rejected\n\n### Acceptance cases\n\n- **AC1** targeted delivery check\n  - Given a delivered change\n  - When the check runs\n  - Then it passes\n  - Verify: `node -e 0`\n");
  const path = join(task, "task.json");
  const classification = { code_change: true, managed_change: true, task_type: "fix", impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "high", risk_flags: [], workflow_request: [], base_commit: head, project_docs: { not_warranted: [{ path: "tracked.txt", reason: "fixture" }] } };
  writeFileSync(path, JSON.stringify(validTask(classification)));
  writeFileSync(join(repo, "tracked.txt"), "two");
  const recorded = run(["evidence-run", "--task-path", path, "--cwd", repo, "--requirement-id", "acceptance.AC1", "--summary", "targeted delivery check", "--", process.execPath, "-e", "process.stdout.write('ok')"]);
  assert.equal(recorded.status, 0, recorded.stdout || recorded.stderr);
  // The code task always draws the reviewer; waive it so the acceptance run is the only gate item.
  const waived = run(["waive", "--task", path, "--confirmed-by-user", "user said skip reviewer", "--requirement-id", "role.reviewer"]);
  assert.equal(waived.status, 0, waived.stderr);
  const gate = () => JSON.parse(runGate(["--task-path", path, "--repo-root", repo]).stdout);
  assert.equal(gate().valid, true, JSON.stringify(gate().errors));
  writeFileSync(join(repo, "tracked.txt"), "three");
  const stale = gate();
  assert.equal(stale.valid, false);
  assert.ok(stale.errors.some((error) => /execution evidence is stale/.test(error)), stale.errors.join("; "));
  writeFileSync(join(repo, "added.txt"), "new");
  assert.ok(gate().errors.some((error) => /execution evidence is stale/.test(error)));
});

test("a code task cannot close while a doc covering its delivery is neither updated nor recorded unchanged", () => {
  const root = fixtureTemp("agent-workflow-doc-gate-");
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src", "auth"), { recursive: true });
  mkdirSync(join(repo, "docs", "modules"), { recursive: true });
  vcs(repo, ["init", "-q"]); vcs(repo, ["config", "user.email", "t@e.com"]); vcs(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "src", "auth", "login.ts"), "one");
  writeFileSync(join(repo, "docs", "modules", "auth.md"), "---\ndoc_type: module\ncovers:\n  - src/auth/\n---\n\n# Auth\n");
  writeFileSync(join(repo, "docs", "architecture.md"), "---\ndoc_type: architecture\ncovers:\n  - src/\n---\n\n# Architecture\n");
  vcs(repo, ["add", "."]); vcs(repo, ["commit", "-q", "-m", "init"]);
  const head = vcs(repo, ["rev-parse", "HEAD"]).stdout.trim();
  const task = join(root, "state", "task"); mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Doc gate\n\n## Goal\n\nVerify covering docs are settled.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] fixture is valid\n");
  const path = join(task, "task.json");
  const fresh = () => writeFileSync(path, JSON.stringify(validTask({ task_type: "fix", impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "high", workflow_request: [], base_commit: head })));
  const gate = () => JSON.parse(runGate(["--task-path", path, "--repo-root", repo]).stdout);
  const docErrors = (result) => result.errors.filter((error) => /project doc covers delivered paths/.test(error));
  fresh();
  writeFileSync(join(repo, "src", "auth", "login.ts"), "two");

  const unsettled = gate();
  assert.equal(docErrors(unsettled).length, 1, unsettled.errors.join("; "));
  assert.match(docErrors(unsettled)[0], /docs\/modules\/auth\.md/);
  assert.ok(unsettled.next.some((action) => action.command.includes(`{"project_docs":{"unchanged":["docs/modules/auth.md"]}}`)), JSON.stringify(unsettled.next));

  // `unchanged` merges across writes, so a later `next` adding one doc keeps the earlier ones.
  for (const doc of ["docs/other.md", "docs/modules/auth.md"]) {
    const written = spawnSync(process.execPath, ["dist/agent-workflow.mjs", "task-write", "--task-path", path, "--repo-root", repo], { cwd: process.cwd(), encoding: "utf8", input: JSON.stringify({ project_docs: { unchanged: [doc] } }) });
    assert.equal(written.status, 0, written.stdout || written.stderr);
  }
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).project_docs.unchanged, ["docs/other.md", "docs/modules/auth.md"]);
  assert.deepEqual(docErrors(gate()), []);

  fresh();
  writeFileSync(join(repo, "docs", "modules", "auth.md"), "---\ndoc_type: module\ncovers:\n  - src/auth/\n---\n\n# Auth\n\nUpdated.\n");
  assert.deepEqual(docErrors(gate()), [], "a doc edited in the delivery is settled");
});

test("a code task cannot close while a delivered path has no covering doc and no not_warranted reason", () => {
  const root = fixtureTemp("agent-workflow-doc-gap-");
  const repo = join(root, "repo");
  mkdirSync(join(repo, "src", "billing"), { recursive: true });
  mkdirSync(join(repo, "docs"), { recursive: true });
  vcs(repo, ["init", "-q"]); vcs(repo, ["config", "user.email", "t@e.com"]); vcs(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "src", "billing", "pay.ts"), "one");
  writeFileSync(join(repo, "docs", "architecture.md"), "---\ndoc_type: architecture\n---\n\n# Architecture\n");
  vcs(repo, ["add", "."]); vcs(repo, ["commit", "-q", "-m", "init"]);
  const head = vcs(repo, ["rev-parse", "HEAD"]).stdout.trim();
  const task = join(root, "state", "task"); mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Doc gap\n\n## Goal\n\nVerify uncovered paths are settled.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] fixture is valid\n");
  const path = join(task, "task.json");
  const fresh = () => writeFileSync(path, JSON.stringify(validTask({ task_type: "fix", impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "high", workflow_request: [], base_commit: head })));
  const gate = () => JSON.parse(runGate(["--task-path", path, "--repo-root", repo]).stdout);
  const gapErrors = (result) => result.errors.filter((error) => /delivered path has no project doc/.test(error));
  const write = (patch) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", "task-write", "--task-path", path, "--repo-root", repo], { cwd: process.cwd(), encoding: "utf8", input: JSON.stringify(patch) });
  fresh();
  writeFileSync(join(repo, "src", "billing", "pay.ts"), "two");
  writeFileSync(join(repo, "docs", "architecture.md"), "---\ndoc_type: architecture\n---\n\n# Architecture\n\nEdited.\n");

  const blocked = gate();
  assert.equal(gapErrors(blocked).length, 1, "only the code path counts; a delivered doc is never uncovered: " + blocked.errors.join("; "));
  assert.match(gapErrors(blocked)[0], /src\/billing\/pay\.ts/);
  assert.ok(blocked.next.some((action) => action.command.includes(`"not_warranted":[{"path":"src/billing/pay.ts"`)), JSON.stringify(blocked.next));

  // not_warranted merges by path, so a second write keeps the first entry and replaces a repeated reason.
  for (const reason of ["first", "local fix only"]) assert.equal(write({ project_docs: { not_warranted: [{ path: "src/billing/pay.ts", reason }, ...(reason === "first" ? [{ path: "src/other.ts", reason: "x" }] : [])] } }).status, 0);
  assert.deepEqual(JSON.parse(readFileSync(path, "utf8")).project_docs.not_warranted, [{ path: "src/billing/pay.ts", reason: "local fix only" }, { path: "src/other.ts", reason: "x" }]);
  assert.deepEqual(gapErrors(gate()), []);
  assert.notEqual(write({ project_docs: { not_warranted: [{ path: "src/billing/pay.ts" }] } }).status, 0, "a waiver needs a reason");

  fresh();
  mkdirSync(join(repo, "docs", "modules"), { recursive: true });
  writeFileSync(join(repo, "docs", "modules", "billing.md"), "---\ndoc_type: module\ncovers:\n  - src/billing/\n---\n\n# Billing\n");
  assert.deepEqual(gapErrors(gate()), [], "a module doc written in the delivery covers the path");
});

test("evidence-run spawn: a .cmd shim such as npm runs as typed and verbose output still records its exit code", async () => {
  const root = fixtureTemp("agent-workflow-evidence-spawn-");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  vcs(repo, ["init", "-q"]); vcs(repo, ["config", "user.email", "t@e.com"]); vcs(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "tracked.txt"), "one");
  vcs(repo, ["add", "."]); vcs(repo, ["commit", "-q", "-m", "init"]);
  const task = join(root, "state", "task"); mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Spawn\n\n## Goal\n\nRun Verify commands as typed.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] commands run\n\n### Acceptance cases\n\n- **AC1** runs\n  - Given a task\n  - When the command runs\n  - Then it exits 0\n  - Verify: `npm --version`\n");
  const path = join(task, "task.json");
  writeFileSync(path, JSON.stringify(validTask({ task_type: "fix", impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "high", workflow_request: [], base_commit: vcs(repo, ["rev-parse", "HEAD"]).stdout.trim() })));
  const record = (...command) => {
    const result = run(["evidence-run", "--task-path", path, "--cwd", repo, "--requirement-id", "acceptance.AC1", "--summary", "s", "--", ...command]);
    const state = JSON.parse(readFileSync(path, "utf8"));
    return { result, exit: state.evidence.at(-1)?.exit_code };
  };
  const npm = record("npm", "--version");
  assert.equal(npm.result.status, 0, npm.result.stdout);
  assert.equal(npm.exit, 0);
  // Node's default 1 MiB spawn buffer would turn this into a failed (null status) run.
  const verbose = record(process.execPath, "-e", "process.stdout.write('x'.repeat(2 * 1024 * 1024))");
  assert.equal(verbose.result.status, 0, verbose.result.stdout);
  assert.equal(verbose.exit, 0);
  if (process.platform === "win32") {
    // cmd.exe re-parses the line, so an argument with a space or metacharacter must arrive intact.
    writeFileSync(join(repo, "expect.cmd"), "@if \"%~1\"==\"a b&c\" (exit /b 0) else (exit /b 3)\r\n");
    const quoted = record(join(repo, "expect.cmd"), "a b&c");
    assert.equal(quoted.exit, 0, quoted.result.stdout);
    // A forward-slash launcher path resolves, and a trailing backslash survives the shim's %* hand-off.
    mkdirSync(join(repo, "sub"));
    writeFileSync(join(repo, "sub", "forward.cmd"), String.raw`@node -e "process.exit(process.argv[1] === 'C:\\a b\\' && process.argv[2] === 'next' ? 0 : 3)" %*` + "\r\n");
    const forwarded = record("sub/forward.cmd", "C:\\a b\\", "next");
    assert.equal(forwarded.exit, 0, forwarded.result.stdout);
    // Without an extension the launcher is resolved against --cwd, not the recorder's own directory.
    assert.equal(record("sub/forward", "C:\\a b\\", "next").exit, 0);
    // Delayed expansion is forced off, so !VAR! is as inert as the rest of a quoted argument even on
    // a machine whose registry enables it.
    writeFileSync(join(repo, "bang.cmd"), "@if \"%~1\"==\"x!PATH!&y\" (exit /b 0) else (exit /b 3)\r\n");
    assert.equal(record(join(repo, "bang.cmd"), "x!PATH!&y").exit, 0);
    const { windowsShim } = await sourceModule("src/core.ts");
    assert.ok(windowsShim([join(repo, "bang.cmd"), "a"], repo).args.includes("/v:off"));
    // cmd.exe expands %VAR% even inside quotes, which could rewrite the run; such an argument is refused.
    const before = JSON.parse(readFileSync(path, "utf8")).evidence.length;
    const expanded = run(["evidence-run", "--task-path", path, "--cwd", repo, "--requirement-id", "acceptance.AC1", "--summary", "s", "--", join(repo, "expect.cmd"), "%CMDCMDLINE:~-1%&exit /b 0&"]);
    assert.equal(expanded.status, 1);
    assert.match(JSON.parse(expanded.stdout).errors[0], /cannot pass/);
    assert.equal(JSON.parse(readFileSync(path, "utf8")).evidence.length, before, "a refused command records nothing");
  }
});

test("task-write refuses to write evidence at all — it is not a classification field", () => {
  const root = fixtureTemp("agent-workflow-evidence-shape-");
  const task = join(root, "task");
  mkdirSync(task, { recursive: true });
  const path = join(task, "task.json");
  writeFileSync(path, JSON.stringify(validTask()));
  const result = spawnSync(process.execPath, ["dist/agent-workflow.mjs", "task-write", "--task-path", path], {
    cwd: process.cwd(), encoding: "utf8", input: JSON.stringify({ evidence: [{ kind: "role", id: "role.reviewer", result: "pass" }] })
  });
  assert.equal(result.status, 1);
  assert.match(result.stdout, /not writable via task-write/);
});

test("task-gate rejects a task.json whose evidence entry does not match any evidence shape", () => {
  const root = fixtureTemp("agent-workflow-evidence-shape-gate-");
  const task = join(root, "task");
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Shape\n\n## Goal\n\nVerify a malformed evidence entry fails schema at gate time.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] fixture is valid\n");
  const path = join(task, "task.json");
  writeFileSync(path, JSON.stringify(validTask({ evidence: [{ kind: "role", id: "role.reviewer", verified: true }] })));
  const gated = JSON.parse(runGate(["--task-path", path]).stdout);
  assert.equal(gated.valid, false);
  assert.ok(gated.errors.some((error) => /task\.json/.test(error)), gated.errors.join("; "));
});

test("an undeclared impact_scope reports an incomplete classification instead of silently forcing every capability", () => {
  const plan = compile({ workflow_request: [], code_change: false, risk_flags: [], task_type: "fix", impact_effect: "local_behavior", impact_confidence: "high" });
  assert.equal(plan.required.includes("reviewer"), false);
  const incomplete = plan.classification_incomplete.find((entry) => entry.name === "reviewer");
  assert.ok(incomplete, JSON.stringify(plan.classification_incomplete));
  assert.deepEqual(incomplete.missing, ["impact_scope"]);
});

test("a declared impact_scope that clears the threshold still forces the capability", () => {
  const plan = compile({ workflow_request: [], managed_change: true, risk_flags: [], task_type: "fix", impact_scope: "cross_project", impact_effect: "local_behavior", impact_confidence: "high" });
  assert.ok(plan.required.includes("reviewer"));
  assert.deepEqual(plan.classification_incomplete, []);
});

test("task-gate blocks on an incomplete classification and names the missing field", () => {
  const root = fixtureTemp("agent-workflow-gate-incomplete-");
  const task = join(root, "task");
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Incomplete\n\n## Goal\n\nVerify the gate reports incomplete classification.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] fixture is valid\n");
  const path = join(task, "task.json");
  writeFileSync(path, JSON.stringify(validTask({ task_type: "fix", impact_effect: "local_behavior", impact_confidence: "high" })));
  const gated = JSON.parse(runGate(["--task-path", path]).stdout);
  assert.equal(gated.valid, false);
  assert.ok(gated.errors.some((error) => /classification is incomplete.*impact_scope/.test(error)), gated.errors.join("; "));
});

test("a waiver without a requirement id is refused", () => {
  const root = fixtureTemp("agent-workflow-waiver-id-");
  const task = join(root, "task");
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Waiver\n\n## Goal\n\nVerify waivers name a requirement.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] fixture is valid\n");
  const path = join(task, "task.json");
  writeFileSync(path, JSON.stringify(validTask({ workflow_request: ["reviewer"], impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "high", task_type: "fix" })));
  const result = run(["waive", "--task", path, "--confirmed-by-user", "user approved"]);
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /requirement-id/);
});

// A command that writes into the delivery fails the same way on every retry, so the refusal has to
// name what moved instead of only saying "re-run required".
test("evidence-run names the delivered paths its own command added or modified", () => {
  const root = fixtureTemp("agent-workflow-delivery-change-");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  vcs(repo, ["init", "-q"]); vcs(repo, ["config", "user.email", "t@e.com"]); vcs(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "a.txt"), "one");
  vcs(repo, ["add", "."]); vcs(repo, ["commit", "-q", "-m", "init"]);
  const head = vcs(repo, ["rev-parse", "HEAD"]).stdout.trim();
  const task = join(root, "state", "task");
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Delivery\n\n## Goal\n\nVerify the delivery change message.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] fixture is valid\n");
  const path = join(task, "task.json");
  // behavior_change selects RV3, a runtime proof that applies to a code task.
  writeFileSync(path, JSON.stringify(validTask({ workflow_request: [], impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "medium", task_type: "fix", risk_flags: ["behavior_change"], base_commit: head })));
  writeFileSync(join(repo, "a.txt"), "two");
  const evidenceRun = (script) => JSON.parse(run(["evidence-run", "--task-path", join(task, "task.md"), "--requirement-id", "regression_validation.RV3", "--summary", "s", "--cwd", repo, "--", process.execPath, "-e", script]).stdout);
  const added = evidenceRun("require('fs').writeFileSync('out.txt', 'x')");
  assert.equal(added.valid, false);
  assert.match(added.errors[0], /paths added: out\.txt; removed: \(none\)/);
  const modified = evidenceRun("require('fs').writeFileSync('a.txt', 'three')");
  assert.match(modified.errors[0], /the command modified delivered files/);
});

test("task-path accepts task.md, gate output carries only the plan identity, and transitions print a compact status", () => {
  const root = fixtureTemp("agent-workflow-compact-output-");
  const task = join(root, "task");
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Compact\n\n## Goal\n\nVerify compact outputs.\n\n## Scope\n\nTest fixture scope.\n\n## Completion criteria\n\n- [ ] fixture is valid\n");
  writeFileSync(join(task, "task.json"), JSON.stringify(validTask({ workflow_request: [], impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "medium", task_type: "fix", code_change: false })));
  const gate = JSON.parse(runGate(["--task-path", join(task, "task.md")]).stdout);
  assert.equal(gate.valid, false);
  assert.ok(gate.errors.some((error) => /baseline_validation\.BV2/.test(error)), gate.errors.join("; "));
  assert.deepEqual(Object.keys(gate.compiled).sort(), ["exploration_profile", "plan_hash", "policy_version"]);
  const superseded = JSON.parse(run(["supersede", "--task", task]).stdout);
  assert.deepEqual(superseded, { valid: true, task: "20260101-000000-evidence-test", status: "superseded", state_revision: 2 });
});

test("an unknown option lists the options the command accepts", () => {
  const result = run(["pre-review", "--bogus", "x"]);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /Unknown option\(s\) for pre-review: --bogus; allowed: --path, --task-path/);
});

test("task-init --slug, --task-md, and --ignore-preexisting isolate unrelated dirty files across evidence, docs, and pre-review", () => {
  const root = fixtureTemp("agent-workflow-ignore-preexisting-");
  const repo = join(root, "repo");
  const stateRoot = join(root, "state");
  mkdirSync(join(repo, "src", "feature"), { recursive: true });
  mkdirSync(join(repo, "docs", "modules"), { recursive: true });
  vcs(repo, ["init", "-q"]); vcs(repo, ["config", "user.email", "t@e.com"]); vcs(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "unrelated.txt"), "clean\n");
  writeFileSync(join(repo, "src", "feature", "main.ts"), "export const v = 1;\n");
  writeFileSync(join(repo, "docs", "modules", "feature.md"), "---\ndoc_type: module\ncovers:\n  - src/feature/\n---\n\n# Feature\n");
  vcs(repo, ["add", "."]); vcs(repo, ["commit", "-q", "-m", "init"]);

  // Preexisting dirty file with trailing whitespace (would fail whole-repo `git diff --check`).
  writeFileSync(join(repo, "unrelated.txt"), "dirty with trailing space   \n");
  const planFile = join(root, "plan.md");
  writeFileSync(planFile, "# Isolated\n\n## Goal\n\nIsolate preexisting dirty edits.\n\n## Scope\n\nsrc/feature/main.ts\n\n## Completion criteria\n\n- [ ] passes cleanly\n\n### Acceptance cases\n\n- **AC1** isolated check\n  - Given a shared dirty worktree\n  - When the task runs\n  - Then unrelated files stay excluded\n  - Verify: `node -e 0`\n");

  const cls = JSON.stringify({ code_change: true, managed_change: true, task_type: "fix", impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "high", risk_flags: [] });
  const both = spawnSync(process.execPath, ["dist/agent-workflow.mjs", "task-init", "--slug", "bad-mix", "--repo-root", repo, "--state-root", stateRoot, "--adopt-current-diff", "--ignore-preexisting"], { cwd: process.cwd(), encoding: "utf8", input: cls });
  assert.notEqual(both.status, 0);
  assert.match(both.stdout, /not both/);

  const badSlug = spawnSync(process.execPath, ["dist/agent-workflow.mjs", "task-init", "--slug", "Bad_Slug", "--repo-root", repo, "--state-root", stateRoot, "--ignore-preexisting"], { cwd: process.cwd(), encoding: "utf8", input: cls });
  assert.notEqual(badSlug.status, 0);
  assert.match(badSlug.stdout, /--slug must match/);

  const conflict = spawnSync(process.execPath, ["dist/agent-workflow.mjs", "task-init", "--slug", "ok", "--task-path", join(root, "x"), "--repo-root", repo, "--state-root", stateRoot, "--ignore-preexisting"], { cwd: process.cwd(), encoding: "utf8", input: cls });
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stdout, /either --task-path or --slug/);

  const init = spawnSync(process.execPath, ["dist/agent-workflow.mjs", "task-init", "--slug", "isolated-task", "--task-md", planFile, "--repo-root", repo, "--state-root", stateRoot, "--ignore-preexisting", "--confirmed-by", "user", "--as-user"], { cwd: process.cwd(), encoding: "utf8", input: cls });
  assert.equal(init.status, 0, init.stdout || init.stderr);
  const initBody = JSON.parse(init.stdout);
  assert.match(initBody.task, /[0-9]{8}-[0-9]{6}-isolated-task[\\/]task\.json$/);
  const taskPath = initBody.task;
  const saved = JSON.parse(readFileSync(taskPath, "utf8"));
  assert.ok(saved.preexisting_dirty_digests?.["unrelated.txt"], "preexisting dirty file digest must be recorded");

  // Edit task's own file + doc-exempt files (tests, generated, README, .github).
  writeFileSync(join(repo, "src", "feature", "main.ts"), "export const v = 2;\n");
  writeFileSync(join(repo, "src", "feature", "main_test.go"), "package feature\n");
  mkdirSync(join(repo, "internal", "mod", "sqlcgen"), { recursive: true });
  writeFileSync(join(repo, "internal", "mod", "sqlcgen", "models.go"), "package sqlcgen\n");
  mkdirSync(join(repo, ".github", "workflows"), { recursive: true });
  writeFileSync(join(repo, ".github", "workflows", "ci.yml"), "name: ci\n");
  writeFileSync(join(repo, "README.md"), "# readme\n");
  writeFileSync(join(repo, "docs", "modules", "feature.md"), "---\ndoc_type: module\ncovers:\n  - src/feature/\n---\n\n# Feature v2\n");

  const runRes = run(["evidence-run", "--task-path", taskPath, "--cwd", repo, "--requirement-id", "acceptance.AC1", "--summary", "ok", "--", process.execPath, "-e", "0"]);
  assert.equal(runRes.status, 0, runRes.stdout || runRes.stderr);
  const afterRun = JSON.parse(readFileSync(taskPath, "utf8"));
  assert.ok(!afterRun.evidence.at(-1).delivery_paths.includes("unrelated.txt"), "unchanged preexisting dirty file stays out of delivery");
  assert.ok(afterRun.evidence.at(-1).delivery_paths.includes("src/feature/main.ts"));

  // pre-review with --task-path ignores unrelated.txt's trailing whitespace and excludes it from review paths.
  const pre = run(["pre-review", "--path", repo, "--task-path", taskPath]);
  assert.equal(pre.status, 0, pre.stdout || pre.stderr);
  const preBody = JSON.parse(pre.stdout);
  assert.equal(preBody.valid, true);
  assert.ok(!preBody.review.paths.includes("unrelated.txt"));

  const rev = run(["review-record", "--task-path", taskPath, "--repo-root", repo, "--state-root", stateRoot, "--role", "reviewer", "--result", "pass", "--summary", "PASS", "--expected-workspace-sha256", preBody.workspace_sha256]);
  assert.equal(rev.status, 0, rev.stdout || rev.stderr);

  // Gate must have zero doc_gap errors (doc-exempt files and unrelated.txt do not block).
  const gate = JSON.parse(runGate(["--task-path", taskPath, "--repo-root", repo]).stdout);
  assert.equal(gate.valid, true, JSON.stringify(gate.errors));

  // Fail-closed: modifying unrelated.txt brings it back into delivery and invalidates evidence.
  writeFileSync(join(repo, "unrelated.txt"), "touched by task\n");
  const touchedGate = JSON.parse(runGate(["--task-path", taskPath, "--repo-root", repo]).stdout);
  assert.equal(touchedGate.valid, false);
  assert.ok(touchedGate.errors.some((error) => /execution evidence is stale/.test(error)), touchedGate.errors.join("; "));
});

test("evidence-run --timeout terminates hung commands and rejects invalid timeout values", () => {
  const root = fixtureTemp("agent-workflow-timeout-");
  const repo = join(root, "repo");
  mkdirSync(repo, { recursive: true });
  vcs(repo, ["init", "-q"]); vcs(repo, ["config", "user.email", "t@e.com"]); vcs(repo, ["config", "user.name", "t"]);
  writeFileSync(join(repo, "a.txt"), "one\n");
  vcs(repo, ["add", "."]); vcs(repo, ["commit", "-q", "-m", "init"]);
  const head = vcs(repo, ["rev-parse", "HEAD"]).stdout.trim();
  const task = join(root, "state", "task");
  mkdirSync(task, { recursive: true });
  writeFileSync(join(task, "task.md"), "# Timeout\n\n## Goal\n\nBound hung runs.\n\n## Scope\n\nOne file.\n\n## Completion criteria\n\n- [ ] timeout works\n\n### Acceptance cases\n\n- **AC1** timeout\n  - Given a hung command\n  - When --timeout expires\n  - Then it aborts\n  - Verify: `node -e 0`\n");
  const path = join(task, "task.json");
  writeFileSync(path, JSON.stringify(validTask({ task_type: "fix", impact_scope: "file", impact_effect: "local_behavior", impact_confidence: "high", workflow_request: [], base_commit: head })));

  for (const bad of ["0", "-5", "abc"]) {
    const res = run(["evidence-run", "--task-path", path, "--cwd", repo, "--requirement-id", "acceptance.AC1", "--summary", "s", "--timeout", bad, "--", process.execPath, "-e", "0"]);
    assert.equal(res.status, 1);
    assert.match(res.stdout, /--timeout must be a positive number/);
  }

  const started = Date.now();
  const timedOut = run(["evidence-run", "--task-path", path, "--cwd", repo, "--requirement-id", "acceptance.AC1", "--summary", "s", "--timeout", "1", "--", process.execPath, "-e", "setTimeout(() => {}, 30000)"]);
  const elapsed = Date.now() - started;
  assert.equal(timedOut.status, 1);
  assert.match(timedOut.stdout, /command timed out/);
  assert.ok(elapsed < 10000, `expected timeout to abort quickly, took ${elapsed}ms`);
});
