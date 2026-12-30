import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, statSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { test } from "node:test";
import { commandLine, commandLines } from "./helpers/hooks.mjs";
import { fixtureTemp } from "./helpers/temp.mjs";

// Install always writes canonical skills under the user's home regardless of the --*-target flags,
// so every spawned install/repair gets its own home instead of racing on the developer's ~/.agents.
const isolatedHome = (root) => ({ ...process.env, HOME: join(root, "home"), USERPROFILE: join(root, "home") });

function delegationFixture(copySource = false, prefix) {
  const temp = fixtureTemp("agent-workflow-delegation-");
  const root = prefix ? join(temp, prefix) : temp;
  const source = copySource ? join(root, "source") : process.cwd();
  if (copySource) {
    mkdirSync(join(source, "dist"), { recursive: true });
    for (const bundle of ["agent-workflow.mjs", "agent-workflow-hook.mjs"]) copyFileSync(join("dist", bundle), join(source, "dist", bundle));
    for (const folder of ["adapters", ".agents"]) cpSync(folder, join(source, folder), { recursive: true });
    copyFileSync("AGENTS.md", join(source, "AGENTS.md"));
  }
  const run = (action, target = "All", extra = [], bundle = join(source, "dist", "agent-workflow.mjs"), node = process.execPath) => spawnSync(node, [bundle, action, "--non-interactive", "--target-agent", target, "--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini"), ...extra], { cwd: source, encoding: "utf8", env: { ...isolatedHome(root), AGENT_WORKFLOW_STATE_ROOT: join(root, "state"), AGENT_WORKFLOW_CLI_DIR: join(root, "cli") } });
  return { root, source, run, manifestPath: join(source, "adapters", "managed-manifest.json") };
}

const sdlcSkills = ["design-management", "knowledge-management", "project-management", "project-planning", "task-execution"];

test("a fresh install only exposes core skills and leaves MCP alone", () => {
  const { root, run } = delegationFixture();
  const installed = run("install");
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(JSON.parse(installed.stdout).selected_skills.length, 12);
  for (const name of sdlcSkills) {
    assert.equal(existsSync(join(root, "home", ".agents", "skills", name)), false);
    assert.ok(!readFileSync(join(root, "home", ".agents", "AGENTS.md"), "utf8").includes("skills/" + name + "/"));
  }
  for (const path of [["claude", ".claude.json"], ["codex", "config.toml"], ["gemini", "config", "mcp_config.json"]]) {
    assert.equal(existsSync(join(root, ...path)), false);
  }
  assert.equal(run("verify").status, 0);
});

test("one selected member installs all lifecycle skills and contracts on all three platforms", () => {
  const { root, run } = delegationFixture();
  const installed = run("install", "All", ["--skills", "project-planning"]);
  assert.equal(installed.status, 0, installed.stderr);
  const selected = JSON.parse(installed.stdout).selected_skills;
  const contracts = {
    "project-bootstrap": "project", "knowledge-management": "knowledge", "project-management": "task"
  };
  for (const platform of ["claude", "codex", join("gemini", "config")]) {
    const skills = join(root, platform, "skills");
    for (const name of ["project-planning", "design-management", "task-execution", ...Object.keys(contracts)]) {
      assert.ok(selected.includes(name), name);
      assert.ok(existsSync(join(skills, name, "SKILL.md")), platform + "/" + name);
    }
    for (const [name, base] of Object.entries(contracts)) {
      for (const suffix of [".schema.json", ".example.yaml", ".youtrack.yaml"]) {
        const asset = join(name, "references", base + suffix);
        assert.deepEqual(readFileSync(join(skills, asset)), readFileSync(join(".agents", "skills", asset)));
      }
    }
    for (const asset of [
      "project-bootstrap/references/preferences.schema.json",
      "project-bootstrap/references/preferences.example.yaml",
      "knowledge-management/references/youtrack.md",
      "project-management/references/youtrack.md",
      "design-management/references/image-generation.md",
      "design-management/references/penpot.md"
    ]) {
      assert.deepEqual(readFileSync(join(skills, asset)), readFileSync(join(".agents", "skills", asset)));
    }
  }
  assert.ok(existsSync(join(root, "codex", "config.toml")));
});

test("interactive setup asks once, defaults to no, remembers yes and preserves MCP on opt-out", () => {
  const { root, run } = delegationFixture();
  const state = join(root, "state");
  const config = join(root, "home", ".codex", "config.toml");
  const tty = "process.stdin.isTTY = process.stdout.isTTY = true";
  function prompt(answer, expectedCount) {
    const result = spawnSync(process.execPath, [
      "--import", "data:text/javascript," + encodeURIComponent(tty), "dist/agent-workflow.mjs", "install",
      "--target-agent", "Codex", "--state-root", state
    ], {
      env: { ...isolatedHome(root), AGENT_WORKFLOW_STATE_ROOT: state, AGENT_WORKFLOW_CLI_DIR: join(root, "cli") },
      encoding: "utf8", input: answer + "\n", timeout: 15000
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.split("是否安裝 AI 驅動的專案生命週期管理系統").length, 2, result.stdout);
    assert.equal(JSON.parse(readFileSync(join(state, "managed-runtime.json"), "utf8")).selected_skills.length, expectedCount);
  }
  prompt("", 12);
  assert.equal(existsSync(config), false);
  prompt("y", 17);
  const configured = readFileSync(config, "utf8");
  prompt("", 17);
  prompt("n", 12);
  for (const name of sdlcSkills) assert.equal(existsSync(join(root, "home", ".codex", "skills", name)), false);
  assert.equal(readFileSync(config, "utf8"), configured);
  assert.equal(run("verify").status, 0);
});

test("repair respects separate platform choices and leaves unrelated skills in place", () => {
  const { root, run } = delegationFixture();
  assert.equal(run("install", "All", ["--skills", "all"]).status, 0);
  const disabled = run("install", "Codex", ["--skills", "workflow"]);
  assert.equal(disabled.status, 0, disabled.stderr);
  for (const name of sdlcSkills) assert.equal(existsSync(join(root, "codex", "skills", name)), false);
  const custom = join(root, "codex", "skills", "task-execution");
  mkdirSync(custom);
  writeFileSync(join(custom, "SKILL.md"), "user skill");
  const repaired = run("repair");
  assert.equal(repaired.status, 0, repaired.stderr);
  for (const name of sdlcSkills) {
    assert.ok(existsSync(join(root, "claude", "skills", name, "SKILL.md")), name);
    assert.ok(existsSync(join(root, "gemini", "config", "skills", name, "SKILL.md")), name);
    if (name !== "task-execution") assert.equal(existsSync(join(root, "codex", "skills", name)), false);
  }
  assert.equal(readFileSync(join(custom, "SKILL.md"), "utf8"), "user skill");
  assert.equal(run("verify").status, 0);
});

test("an MCP edit during setup cannot leave unrecorded skill links after a core-only retry", () => {
  const { root, run } = delegationFixture();
  const config = join(root, "codex", "config.toml");
  mkdirSync(join(root, "codex"));
  writeFileSync(config, "# initial");
  const edit = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const read = fs.readFileSync;
    fs.readFileSync = (path, ...args) => {
      const original = read(path, ...args);
      if (path === process.env.TEST_CONFIG && original === "# initial") fs.writeFileSync(path, "# edited");
      return original;
    };
    syncBuiltinESMExports();
  `;
  const failed = spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(edit), "dist/agent-workflow.mjs",
    "install", "--skills", "all", "--target-agent", "Codex", "--codex-target", join(root, "codex")
  ], {
    encoding: "utf8", env: {
      ...isolatedHome(root), TEST_CONFIG: config,
      AGENT_WORKFLOW_STATE_ROOT: join(root, "state"), AGENT_WORKFLOW_CLI_DIR: join(root, "cli")
    }
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /MCP configuration changed/);
  assert.equal(readFileSync(config, "utf8"), "# edited");
  assert.equal(run("install", "Codex", ["--skills", "workflow"]).status, 0);
  for (const name of sdlcSkills) assert.equal(existsSync(join(root, "codex", "skills", name)), false, name);
});

test("invalid platform hooks stop setup before any MCP or skill writes", () => {
  const { root, run } = delegationFixture();
  const hooks = join(root, "codex", "hooks.json");
  mkdirSync(join(root, "codex"));
  writeFileSync(hooks, "{");
  const first = run("install", "All", ["--skills", "all"]);
  assert.notEqual(first.status, 0);
  assert.ok(first.stderr.includes(hooks), first.stderr);
  assert.equal(existsSync(join(root, "claude", ".claude.json")), false);
  writeFileSync(hooks, "{}");
  assert.equal(run("install", "All", ["--skills", "workflow"]).status, 0);
  for (const name of sdlcSkills) assert.equal(existsSync(join(root, "codex", "skills", name)), false);
});

test("opting out removes a dangling managed link before another platform restores its target", () => {
  const { root, run } = delegationFixture();
  assert.equal(run("install", "Codex", ["--skills", "all"]).status, 0);
  const directory = join(root, "home", ".agents", "skills", "design-management");
  renameSync(directory, directory + ".saved");
  assert.equal(run("install", "Codex", ["--skills", "workflow"]).status, 0);
  assert.equal(run("install", "Claude", ["--skills", "all"]).status, 0);
  assert.equal(existsSync(join(root, "codex", "skills", "design-management")), false);
});

test("a dangling shared link cannot silently become active after another platform opts in", () => {
  const { root, run } = delegationFixture();
  const custom = join(root, "codex", "skills", "design-management");
  const shared = join(root, "home", ".agents", "skills", "design-management");
  mkdirSync(join(root, "codex", "skills"), { recursive: true });
  mkdirSync(shared, { recursive: true });
  symlinkSync(shared, custom, process.platform === "win32" ? "junction" : "dir");
  rmSync(shared, { recursive: true });
  const core = run("install", "Codex", ["--skills", "workflow"]);
  assert.notEqual(core.status, 0);
  assert.ok(core.stderr.includes(custom), core.stderr);
  assert.ok(lstatSync(custom).isSymbolicLink());
  unlinkSync(custom);
  assert.equal(run("install", "Codex", ["--skills", "workflow"]).status, 0);
  assert.equal(run("install", "Claude", ["--skills", "all"]).status, 0);
  assert.equal(existsSync(custom), false);
});

for (const action of ["intact", "removed", "replaced", "redirected-backup", "missing-target"]) test(`a failed state write restores a user's directory when safe (link ${action})`, () => {
  const { root, run } = delegationFixture();
  const custom = join(root, "codex", "skills", "design-management");
  mkdirSync(custom, { recursive: true });
  writeFileSync(join(custom, "SKILL.md"), "private skill");
  const fail = `
    import fs from "node:fs";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.renameSync;
    let backup;
    fs.renameSync = (from, to) => {
      if (from === process.env.LINK) backup = to;
      if (to.endsWith("managed-runtime.json")) {
        if (process.env.ACTION === "missing-target") {
          const target = fs.realpathSync(process.env.LINK);
          rename(target, target + ".saved");
        } else if (process.env.ACTION !== "intact") fs.unlinkSync(process.env.LINK);
        if (process.env.ACTION === "replaced") fs.mkdirSync(process.env.LINK);
        if (process.env.ACTION === "redirected-backup") {
          rename(backup, backup + ".original");
          fs.symlinkSync(backup + ".original", backup, process.platform === "win32" ? "junction" : "dir");
        }
        throw new Error("state write interrupted");
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `;
  const result = spawnSync(process.execPath, [
    "--import", "data:text/javascript," + encodeURIComponent(fail), "dist/agent-workflow.mjs", "install",
    "--skills", "all", "--target-agent", "Codex", "--codex-target", join(root, "codex")
  ], {
    encoding: "utf8", env: {
      ...isolatedHome(root), LINK: custom, ACTION: action,
      AGENT_WORKFLOW_STATE_ROOT: join(root, "state"), AGENT_WORKFLOW_CLI_DIR: join(root, "cli")
    }
  });
  assert.match(result.stderr, /state write interrupted/);
  if (action === "redirected-backup") {
    assert.ok(result.stderr.includes(custom), result.stderr);
    assert.equal(lstatSync(custom, { throwIfNoEntry: false }), undefined);
    const migrations = join(root, "state", "migrations");
    const backup = join(migrations, readdirSync(migrations)[0], "Codex", "design-management");
    assert.ok(lstatSync(backup).isSymbolicLink());
    assert.equal(readFileSync(join(backup + ".original", "SKILL.md"), "utf8"), "private skill");
    assert.equal(existsSync(join(root, "codex", "skills", "project-management")), false);
    return;
  }
  assert.equal(lstatSync(custom).isSymbolicLink(), false);
  if (action === "replaced") {
    assert.ok(result.stderr.includes(custom), result.stderr);
    assert.deepEqual(readdirSync(custom), []);
  } else assert.equal(readFileSync(join(custom, "SKILL.md"), "utf8"), "private skill");
  assert.equal(run("install", "Codex", ["--skills", "workflow"]).status, 0);
  assert.equal(existsSync(join(root, "codex", "skills", "project-management")), false);
});

for (const blocked of [false, true]) {
  test(`Claude link failure preserves permission ownership and attempts every rollback (blocked=${blocked})`, () => {
    const { root, run } = delegationFixture();
    const target = join(root, "claude");
    const retained = join(target, "skills", "task-execution");
    const fail = `
      import fs from "node:fs";
      import { syncBuiltinESMExports } from "node:module";
      const { symlinkSync, unlinkSync } = fs;
      fs.symlinkSync = (source, dest, type) => {
        if (dest.endsWith("workflow")) throw new Error("link interrupted");
        return symlinkSync(source, dest, type);
      };
      fs.unlinkSync = path => {
        if (path === process.env.BLOCKED_LINK) throw new Error("locked");
        return unlinkSync(path);
      };
      syncBuiltinESMExports();
    `;
    const failed = spawnSync(process.execPath, [
      "--import", "data:text/javascript," + encodeURIComponent(fail), "dist/agent-workflow.mjs", "install",
      "--skills", "all", "--target-agent", "Claude", "--claude-target", target
    ], {
      encoding: "utf8", env: {
        ...isolatedHome(root), BLOCKED_LINK: blocked ? retained : "",
        AGENT_WORKFLOW_STATE_ROOT: join(root, "state"), AGENT_WORKFLOW_CLI_DIR: join(root, "cli")
      }
    });
    assert.match(failed.stderr, /link interrupted/);
    if (blocked) {
      assert.ok(failed.stderr.includes(retained), failed.stderr);
      const retry = run("install", "Claude", ["--skills", "workflow"]);
      assert.notEqual(retry.status, 0);
      assert.ok(retry.stderr.includes(retained), retry.stderr);
      assert.ok(lstatSync(retained).isSymbolicLink());
    }
    assert.equal(existsSync(join(target, "skills", "design-management")), false);
    assert.equal(run("install", "Claude", ["--skills", "all"]).status, 0);
    assert.equal(run("uninstall", "Claude").status, 0);
    const permissions = JSON.parse(readFileSync(join(target, "settings.json"), "utf8")).permissions;
    assert.deepEqual(permissions?.ask ?? [], []);
    assert.deepEqual(permissions?.allow ?? [], []);
  });
}

test("adding platforms follows the most recent selection without changing installed platforms", () => {
  const { root, run } = delegationFixture();
  assert.equal(run("install", "Claude", ["--skills", "all"]).status, 0);
  assert.equal(run("install", "Codex").status, 0);
  assert.ok(existsSync(join(root, "codex", "config.toml")));
  for (const name of sdlcSkills) assert.ok(existsSync(join(root, "codex", "skills", name)));
  assert.equal(run("install", "Codex", ["--skills", "workflow"]).status, 0);
  assert.equal(run("install", "Antigravity").status, 0);
  assert.equal(existsSync(join(root, "gemini", "config", "mcp_config.json")), false);
  for (const name of sdlcSkills) {
    assert.ok(existsSync(join(root, "claude", "skills", name)));
    assert.equal(existsSync(join(root, "gemini", "config", "skills", name)), false);
  }
});

test("verify rejects missing Node metadata even for an isolated install", () => {
  const { root, run } = delegationFixture();
  assert.equal(run("install", "Claude").status, 0);
  const file = join(root, "state", "managed-runtime.json");
  const managed = JSON.parse(readFileSync(file, "utf8"));
  delete managed.node;
  writeFileSync(file, JSON.stringify(managed));
  const checked = run("verify");
  assert.equal(checked.status, 1);
  assert.match(checked.stdout, /Node.*record/);
});

test("uninstall followed by a single platform install verifies only the new targets", () => {
  const { root, run } = delegationFixture();
  assert.equal(run("install").status, 0);
  const directory = join(root, "state", "review-history");
  mkdirSync(directory, { recursive: true });
  writeFileSync(join(directory, "a.jsonl"), "{}\n");
  const uninstalled = run("uninstall");
  assert.equal(uninstalled.status, 0);
  assert.ok(existsSync(join(directory, "a.jsonl")), "the review history outlives the runtime");
  assert.ok(JSON.parse(uninstalled.stdout).preserved.includes("review-history"));
  assert.equal(run("install", "Claude").status, 0);
  const result = run("verify");
  assert.equal(result.status, 0, result.stdout.slice(0, 400));
  assert.deepEqual(JSON.parse(result.stdout).notices, []);
});

test("removing a managed block keeps adjacent personal rules on separate lines", () => {
  const { root, run } = delegationFixture();
  const path = join(root, "claude", "CLAUDE.md");
  mkdirSync(join(root, "claude"));
  writeFileSync(path, "規則甲");
  assert.equal(run("install", "Claude").status, 0);
  writeFileSync(path, readFileSync(path, "utf8") + "規則乙\n");
  assert.equal(run("repair", "Claude").status, 0);
  assert.equal(run("uninstall").status, 0);
  assert.equal(readFileSync(path, "utf8"), "規則甲\n規則乙\n");
});

test("repair and uninstall retain indented Markdown and trailing whitespace around managed rules", () => {
  const { root, run } = delegationFixture();
  const path = join(root, "claude", "CLAUDE.md");
  mkdirSync(join(root, "claude"));
  const before = "    code  \r\n";
  const after = "    example  \n";
  writeFileSync(path, before);
  assert.equal(run("install", "Claude").status, 0);
  writeFileSync(path, readFileSync(path, "utf8") + after);
  assert.equal(run("repair", "Claude").status, 0);
  assert.equal(run("uninstall").status, 0);
  assert.equal(readFileSync(path, "utf8"), before + after);
});

test("verify reports missing shared and platform rules and missing Stop handlers together", () => {
  const { root, run } = delegationFixture();
  assert.equal(run("install").status, 0);
  const shared = join(root, "home", ".agents", "AGENTS.md");
  const claude = join(root, "claude", "settings.json");
  const gemini = join(root, "gemini", "config", "hooks.json");
  const settings = JSON.parse(readFileSync(claude, "utf8"));
  const hooks = JSON.parse(readFileSync(gemini, "utf8"));
  settings.hooks.Stop.push({ hooks: [{ type: "command", command: "user-hook" }] });
  hooks.other = { Stop: [{ type: "command", command: "user-hook" }] };
  writeFileSync(claude, JSON.stringify(settings));
  writeFileSync(gemini, JSON.stringify(hooks));
  assert.equal(run("verify").status, 0);
  settings.hooks.Stop.shift();
  delete hooks["agent-workflow-stop-check"];
  writeFileSync(claude, JSON.stringify(settings));
  writeFileSync(gemini, JSON.stringify(hooks));
  const entries = [shared, join(root, "claude", "CLAUDE.md"), join(root, "gemini", "GEMINI.md")];
  for (const path of entries) unlinkSync(path);
  const checked = run("verify");
  assert.equal(checked.status, 1, checked.stdout);
  const { errors } = JSON.parse(checked.stdout);
  for (const path of [...entries, claude, gemini]) assert.ok(errors.some(error => error.includes(path)), path);
  assert.equal(run("repair").status, 0);
  assert.equal(run("verify").status, 0);
  writeFileSync(shared, "personal rules\n" + readFileSync(shared, "utf8"));
  assert.equal(run("uninstall").status, 0);
  assert.equal(readFileSync(shared, "utf8"), "personal rules\n");
});

test("verify checks skill references without a Codex installation", () => {
  const { source, run } = delegationFixture(true);
  const path = join(source, ".agents", "skills", "workflow", "SKILL.md");
  writeFileSync(path, readFileSync(path, "utf8") + "\n[missing](./broken.md)\n");
  assert.equal(run("install", "Claude").status, 0);
  const result = run("verify", "Claude");
  assert.equal(result.status, 1);
  assert.match(result.stdout, /broken\.md/);
});

test("verify identifies missing or changed Codex handlers while accepting user hooks", () => {
  const { root, run } = delegationFixture();
  const installed = run("install", "Codex");
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const path = join(root, "codex", "hooks.json");
  let config = JSON.parse(readFileSync(path, "utf8"));
  const userHooks = [
    { type: "command", command: `node "${join(root, "state", "runtime-tools", "custom.mjs")}"` },
    { type: "command", command: "user-owned-context", statusMessage: join(root, "state", "runtime", "user-message") },
    { type: "command", command: `node "inspect.js" "${join(root, "state", "runtime", "adapters", "managed-manifest.json")}"` }
  ];
  config.hooks.UserPromptSubmit[0].hooks.push(...userHooks);
  const userGroup = { hooks: [{ type: "command", command: "outer-user-group" }] };
  config.hooks.UserPromptSubmit.push(userGroup);
  writeFileSync(path, JSON.stringify(config));
  const repaired = run("repair", "Codex");
  assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
  config = JSON.parse(readFileSync(path, "utf8"));
  // User handlers stay behind however many managed handlers the template declares.
  const managedCount = JSON.parse(readFileSync("adapters/codex/hooks.json", "utf8")).hooks.UserPromptSubmit[0].hooks.length;
  assert.deepEqual(config.hooks.UserPromptSubmit[0].hooks.slice(managedCount), userHooks);
  assert.deepEqual(config.hooks.UserPromptSubmit[1], userGroup);
  const good = run("verify", "Codex");
  assert.equal(good.status, 0, good.stdout + good.stderr);
  config.hooks.Stop[0].matcher = "unmatched";
  config.hooks.UserPromptSubmit[0].hooks.splice(0, 1);
  writeFileSync(path, JSON.stringify(config));
  const bad = run("verify", "Codex");
  assert.equal(bad.status, 1, bad.stdout + bad.stderr);
  const errors = JSON.parse(bad.stdout).errors;
  assert.ok(errors.some((error) => error.includes("(Stop)") && error.includes("hooks.json")), errors);
  assert.ok(errors.some((error) => error.includes("UserPromptSubmit") && error.includes("hooks.json")), errors);
});

test("the installed Windows Codex handler passes its payload through PowerShell", { skip: process.platform !== "win32" }, () => {
  const { root, run } = delegationFixture(false, "agent-workflow-Dev’ $& Team-");
  const installed = run("install", "Codex");
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const hooks = JSON.parse(readFileSync(join(root, "codex", "hooks.json"), "utf8")).hooks;
  const startCmd = hooks.SessionStart[0].hooks[0].commandWindows;
  assert.ok(startCmd, "Windows Codex must select an explicit launcher");
  const startResult = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", startCmd], {
    cwd: root, encoding: "utf8", input: JSON.stringify({ hook_event_name: "SessionStart", source: "startup" })
  });
  assert.equal(startResult.status, 0, startResult.stderr);
  const startContext = JSON.parse(startResult.stdout).hookSpecificOutput;
  assert.equal(startContext.hookEventName, "SessionStart");
  assert.match(startContext.additionalContext, /臺灣/);

  const promptCmd = hooks.UserPromptSubmit[0].hooks[0].commandWindows;
  assert.ok(promptCmd);
  const promptResult = spawnSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", promptCmd], {
    cwd: root, encoding: "utf8", input: JSON.stringify({ hook_event_name: "UserPromptSubmit", prompt: "hello" })
  });
  assert.equal(promptResult.status, 0, promptResult.stderr);
});

test("verify resolves installed skill references and identifies missing targets", () => {
  const { root, source, run } = delegationFixture(true);
  const skill = join(source, ".agents", "skills", "diagnosing-bugs", "SKILL.md");
  const body = readFileSync(skill, "utf8");
  writeFileSync(skill, body + "\n[Missing document](./missing-installed-reference.md)\n");
  const installed = run("install", "Codex");
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const checked = run("verify", "Codex");
  assert.equal(checked.status, 1, checked.stdout + checked.stderr);
  assert.ok(JSON.parse(checked.stdout).errors.some((error) =>
    error.includes("diagnosing-bugs") && error.includes("missing-installed-reference.md")), checked.stdout);
  assert.equal(existsSync(join(root, "state", "runtime", "schemas")), false, "v8 installs no schemas");
});

test("verify accepts a user-edited retired canonical skill without discarding its recovery record", () => {
  const { root, run } = delegationFixture();
  assert.equal(run("install", "Codex").status, 0);
  const statePath = join(root, "state", "managed-runtime.json");
  const state = JSON.parse(readFileSync(statePath, "utf8"));
  const skill = join(root, "home", ".agents", "skills", "writing-for-agents", "SKILL.md");
  mkdirSync(join(skill, ".."), { recursive: true });
  writeFileSync(skill, "User-retained notes");
  const recovery = { kind: "canonical-skill", path: skill, sha256: createHash("sha256").update("old backup").digest("hex") };
  state.files.push(recovery);
  writeFileSync(statePath, JSON.stringify(state));
  const checked = run("verify", "Codex");
  assert.equal(checked.status, 0, checked.stdout + checked.stderr);
  assert.deepEqual(JSON.parse(readFileSync(statePath, "utf8")).files.at(-1), recovery);
});

test("Codex delegation installs only the reviewer definitions and leaves other platform instructions alone", () => {
  for (const target of ["All", "Codex"]) {
    const { root, run } = delegationFixture();
    const entries = [join(root, "home", ".agents", "AGENTS.md"), join(root, "claude", "CLAUDE.md"), join(root, "codex", "AGENTS.md"), join(root, "gemini", "GEMINI.md")];
    for (const path of entries) {
      mkdirSync(join(path, ".."), { recursive: true });
      writeFileSync(path, "User's shared instructions\n");
    }
    const configPath = join(root, "codex", "config.toml");
    writeFileSync(configPath, 'model = "user-selected-model"\n');
    mkdirSync(join(root, "codex", "agents"));
    const userAgent = join(root, "codex", "agents", "user-role.toml");
    writeFileSync(userAgent, 'name = "user-role"\n');
    let installed;
    for (const action of ["install", "repair", "repair"]) {
      const result = run(action, target);
      assert.equal(result.status, 0, result.stdout + result.stderr);
      const current = new Map();
      assert.deepEqual(readdirSync(join(root, "codex", "agents")).sort(), ["code-reviewer.toml", "security-reviewer.toml", "user-role.toml"]);
      for (const path of entries) {
        const body = readFileSync(path, "utf8");
        assert.match(body, /User's shared instructions/);
        if (path === entries[2]) {
          const block = body.match(/<!-- agent-workflow v8 managed:start -->[\s\S]*?<!-- agent-workflow v8 managed:end -->/)[0];
          assert.equal((block.match(/開始任何工作前，先完整讀取/g) || []).length, 1);
        } else {
          assert.doesNotMatch(body, /開始任何工作前，先完整讀取|agent-workflow-planner|最新可用 (?:Luna|Sol|Astra)/);
          if (target === "Codex" && path !== entries[0]) assert.equal(body, "User's shared instructions\n");
        }
        current.set(path, body);
      }
      assert.equal(readFileSync(configPath, "utf8"), 'model = "user-selected-model"\n');
      assert.equal(readFileSync(userAgent, "utf8"), 'name = "user-role"\n');
      assert.equal(existsSync(join(root, "claude", "agents", "agent-workflow-planner.md")), false);
      assert.equal(existsSync(join(root, "gemini", "agents")), false);
      if (target === "All") assert.deepEqual(readdirSync(join(root, "claude", "agents")).sort(), ["code-reviewer.md", "security-reviewer.md"]);
      else assert.equal(existsSync(join(root, "claude", "agents")), false);
      if (installed) assert.deepEqual(current, installed, "repair preserves generated bytes and user text");
      installed = current;
      assert.equal(existsSync(join(root, "state", "runtime", "adapters", "codex")), false);
      const sharedManifest = readFileSync(join(root, "state", "runtime", "adapters", "managed-manifest.json"), "utf8");
      assert.doesNotMatch(sharedManifest, /"codex"\s*:|coordinator_source|model_reasoning_effort|adapters\/codex|"planner"\s*:/);
      const records = JSON.parse(readFileSync(join(root, "state", "managed-runtime.json"), "utf8")).files;
      assert.deepEqual(records.filter((record) => record.kind === "platform-entrypoint").map((record) => record.path).sort(),
        (target === "All" ? [...entries] : [entries[0], entries[2]]).sort());
      assert.deepEqual(records.filter((record) => record.kind === "platform-agent"), []);
      const verified = run("verify", target);
      assert.equal(verified.status, 0, verified.stdout + verified.stderr);
    }
  }
});

test("a native agent recorded by an earlier install is pruned only when selected and unchanged", () => {
  for (const edited of [false, true]) {
    const { root, run } = delegationFixture();
    const installed = run("install");
    assert.equal(installed.status, 0, installed.stdout + installed.stderr);
    const oldWorker = join(root, "claude", "agents", "agent-workflow-worker.md");
    // The installer creates no native agents, so the fixture recreates a definition and its record from an earlier install.
    const body = "earlier worker\n";
    mkdirSync(join(root, "claude", "agents"), { recursive: true });
    writeFileSync(oldWorker, edited ? "user-modified worker\n" : body);
    const statePath = join(root, "state", "managed-runtime.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.files.push({ path: oldWorker, sha256: createHash("sha256").update(body).digest("hex"), kind: "platform-agent" });
    writeFileSync(statePath, JSON.stringify(state));
    assert.equal(run("repair", "Codex").status, 0);
    assert.ok(existsSync(oldWorker), "an unselected platform is preserved");
    const repaired = run("repair");
    assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
    assert.equal(existsSync(oldWorker), edited);
    if (edited) assert.equal(readFileSync(oldWorker, "utf8"), "user-modified worker\n");
    assert.equal(run("verify").status, 0);
  }
});

test("installed runtime repairs private Codex outputs from the recorded source and prunes old shared copies", () => {
  const { root, source, run } = delegationFixture(true);
  const installed = run("install");
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const runtime = join(root, "state", "runtime");
  const privateRuntime = join(runtime, "adapters", "codex");
  const entry = join(root, "codex", "AGENTS.md");
  const initialEntry = readFileSync(entry);
  cpSync(join(source, "adapters", "codex"), privateRuntime, { recursive: true });
  const oldManifestPath = join(runtime, "adapters", "managed-manifest.json");
  const oldManifest = JSON.parse(readFileSync(oldManifestPath, "utf8"));
  oldManifest.codex = { coordinator_source: "adapters/codex/coordinator.md" };
  writeFileSync(oldManifestPath, JSON.stringify(oldManifest));
  const runtimeBundle = join(runtime, "agent-workflow.mjs");
  const repairedClaude = run("repair", "Claude", [], runtimeBundle);
  assert.equal(repairedClaude.status, 0, repairedClaude.stdout + repairedClaude.stderr);
  assert.equal(existsSync(privateRuntime), false, "shared copies are removed even when Codex is not selected");
  assert.deepEqual(readFileSync(entry), initialEntry, "the unselected Codex installation is preserved");
  writeFileSync(entry, "User's private Codex text\n");
  const repairedCodex = run("repair", "Codex", [], runtimeBundle);
  assert.equal(repairedCodex.status, 0, repairedCodex.stdout + repairedCodex.stderr);
  assert.match(readFileSync(entry, "utf8"), /User's private Codex text[\s\S]*開始任何工作前/);
  assert.ok(existsSync(join(root, "codex", "hooks.json")), "Codex hook output still resolves from its source adapter");
  assert.equal(existsSync(privateRuntime), false);
  const sharedManifest = readFileSync(oldManifestPath, "utf8");
  assert.doesNotMatch(sharedManifest, /"codex"\s*:|coordinator_source|model_reasoning_effort|adapters\/codex/);
  const verified = run("verify", "All", [], runtimeBundle);
  assert.equal(verified.status, 0, verified.stdout + verified.stderr);
});

test("Codex entrypoint verification ignores user text and uninstall preserves modified managed blocks", () => {
  for (const changed of [false, true]) {
    const { root, run } = delegationFixture();
    const installed = run("install", "Codex");
    assert.equal(installed.status, 0, installed.stdout + installed.stderr);
    const path = join(root, "codex", "AGENTS.md");
    const userText = "User's independent instructions\n\n";
    writeFileSync(path, userText + readFileSync(path, "utf8"));
    assert.equal(run("verify", "Codex").status, 0, "unmanaged text is outside the verified block");
    if (changed) {
      writeFileSync(path, readFileSync(path, "utf8").replace("開始任何工作前", "user-modified pointer"));
      const verified = run("verify", "Codex");
      assert.notEqual(verified.status, 0);
      assert.match(verified.stdout, /managed entrypoint block mismatch/);
    }
    const before = readFileSync(path, "utf8");
    const dry = run("uninstall", "Codex", ["--dry-run"]);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.equal(readFileSync(path, "utf8"), before);
    const uninstalled = run("uninstall", "Codex");
    assert.equal(uninstalled.status, 0, uninstalled.stdout + uninstalled.stderr);
    assert.equal(readFileSync(path, "utf8"), changed ? before : userText.trim());
  }
});

test("Codex target relocation strips only unchanged old entrypoint blocks and keeps other platform records", () => {
  for (const changed of [false, true]) {
    const { root, source, run } = delegationFixture();
    const oldCodex = join(root, "codex"); const newCodex = join(root, "codex-next");
    const runAt = (action, target = "Codex", extra = []) => spawnSync(process.execPath, [join(source, "dist", "agent-workflow.mjs"), action, "--non-interactive", "--target-agent", target, "--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", newCodex, "--antigravity-target", join(root, "gemini"), ...extra], { cwd: source, encoding: "utf8", env: isolatedHome(root) });
    const installed = run("install");
    assert.equal(installed.status, 0, installed.stdout + installed.stderr);
    const oldEntry = join(oldCodex, "AGENTS.md");
    const userText = "Old target user's own text";
    writeFileSync(oldEntry, userText + "\n\n" + readFileSync(oldEntry, "utf8"));
    if (changed) writeFileSync(oldEntry, readFileSync(oldEntry, "utf8").replace("開始任何工作前", "user-modified pointer"));
    const before = readFileSync(oldEntry, "utf8");
    const statePath = join(root, "state", "managed-runtime.json");
    const oldState = readFileSync(statePath, "utf8");
    const otherRecords = JSON.parse(oldState).files.filter((record) => record.path.startsWith(join(root, "claude")) || record.path.startsWith(join(root, "gemini")));
    const dry = runAt("repair", "Codex", ["--dry-run"]);
    assert.equal(dry.status, 0, dry.stdout + dry.stderr);
    assert.equal(readFileSync(oldEntry, "utf8"), before);
    assert.equal(readFileSync(statePath, "utf8"), oldState);
    if (!changed) {
      rmSync(oldEntry);
      mkdirSync(oldEntry);
      const failed = runAt("repair");
      assert.notEqual(failed.status, 0, "an unreadable old entrypoint must fail relocation");
      assert.equal(readFileSync(statePath, "utf8"), oldState, "failure keeps the old target metadata for retry");
      rmSync(oldEntry, { recursive: true });
      writeFileSync(oldEntry, before);
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const repaired = runAt("repair");
      assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
      assert.equal(readFileSync(oldEntry, "utf8"), changed ? before : userText);
      assert.match(readFileSync(join(newCodex, "AGENTS.md"), "utf8"), /開始任何工作前/);
      const state = JSON.parse(readFileSync(statePath, "utf8"));
      assert.equal(state.targets.Codex, newCodex);
      assert.equal(state.files.some((record) => record.path.startsWith(oldCodex + (process.platform === "win32" ? "\\" : "/"))), false);
      for (const record of otherRecords) assert.ok(state.files.some((current) => current.path === record.path && current.sha256 === record.sha256));
      const verified = runAt("verify", "All");
      assert.equal(verified.status, 0, verified.stdout + verified.stderr);
    }
  }
});

function retirementFixture({ nestedState = false } = {}) {
  const root = fixtureTemp("agent-workflow-retirement-");
  const source = join(root, "source");
  mkdirSync(join(source, "dist"), { recursive: true });
  for (const bundle of ["agent-workflow.mjs", "agent-workflow-hook.mjs"]) copyFileSync(join("dist", bundle), join(source, "dist", bundle));
  for (const folder of ["adapters", ".agents"]) cpSync(folder, join(source, folder), { recursive: true });
  copyFileSync("AGENTS.md", join(source, "AGENTS.md"));
  const manifestPath = join(source, "adapters", "managed-manifest.json");
  const current = JSON.parse(readFileSync(manifestPath, "utf8"));
  const legacy = structuredClone(current);
  legacy.retired_skills = [];
  for (const name of current.retired_skills) {
    legacy.skills[name] = { required: false };
    mkdirSync(join(source, ".agents", "skills", name), { recursive: true });
    writeFileSync(join(source, ".agents", "skills", name, "SKILL.md"), `---\nname: ${name}\n---\nLegacy content\n`);
  }
  writeFileSync(manifestPath, JSON.stringify(legacy));
  const targets = { claude: join(root, "claude"), codex: join(root, "codex"), gemini: join(root, "gemini") };
  const state = nestedState ? join(targets.codex, "skills", ".state") : join(root, "state");
  const run = (action, target = "All", extra = [], nodeArgs = []) => spawnSync(process.execPath, [...nodeArgs, join(source, "dist", "agent-workflow.mjs"), action, "--non-interactive", "--target-agent", target, "--state-root", state, "--claude-target", targets.claude, "--codex-target", targets.codex, "--antigravity-target", targets.gemini, ...extra], { cwd: source, encoding: "utf8", env: isolatedHome(root) });
  assert.equal(run("install", "All", ["--skills", "all"]).status, 0);
  writeFileSync(manifestPath, JSON.stringify(current));
  return { root, run, targets };
}

for (const relocate of [false, true]) test(`retirement keeps backups outside platform skills (relocate=${relocate})`, () => {
  const { root, run, targets } = retirementFixture({ nestedState: true });
  const state = join(targets.codex, "skills", ".state", "managed-runtime.json");
  const legacy = legacyCopy(root, state);
  const other = legacyCopy(root, state, "claude");
  const before = readFileSync(legacy);
  if (relocate) targets.codex = join(root, "next-codex");
  const shared = join(root, "home", ".agents", "skills", "delegation", "SKILL.md");
  for (const extra of [["--dry-run"], [], ["--dry-run"], []]) {
    const result = run("repair", "All", extra);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    const { notices, skill_backup } = JSON.parse(result.stdout);
    assert.equal(skill_backup, null);
    assert.ok(existsSync(shared));
    assert.deepEqual(readFileSync(legacy), before);
    assert.deepEqual(readFileSync(other), before);
    assert.ok(notices.some((line) => line.includes("--state-root")), JSON.stringify(notices));
  }
});

test("relocation previews the same canonical backups as a full repair without dropping aliases", () => {
  const { root, run, targets } = retirementFixture();
  const shared = join(root, "home", ".agents", "skills");
  const oldSkills = join(targets.codex, "skills");
  const alias = join(oldSkills, "user-alias");
  symlinkSync(join(shared, "delegation"), alias, process.platform === "win32" ? "junction" : "dir");
  targets.codex = join(root, "next-codex");
  const dry = run("repair", "All", ["--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(lstatSync(join(oldSkills, "fix-convergence")).isSymbolicLink());
  assert.ok(existsSync(join(shared, "fix-convergence", "SKILL.md")));
  const planned = JSON.parse(dry.stdout).notices.flatMap((line) => line.split(/[\\/]canonical[\\/]/).slice(1));
  const repaired = run("repair");
  assert.equal(repaired.status, 0, repaired.stderr);
  const moved = readdirSync(join(JSON.parse(repaired.stdout).skill_backup, "canonical"));
  assert.ok(moved.includes("fix-convergence"));
  assert.ok(!moved.includes("delegation") && existsSync(join(alias, "SKILL.md")));
  assert.deepEqual(planned.sort(), moved.sort());
});

test("retirement keeps aliases under a relocated target across subsequent repairs", () => {
  const { root, run, targets } = retirementFixture();
  const canonical = join(root, "home", ".agents", "skills");
  const custom = join(targets.codex, "skills", "custom");
  mkdirSync(custom);
  const alias = join(custom, "references");
  symlinkSync(join(canonical, "delegation"), alias, process.platform === "win32" ? "junction" : "dir");
  const statePath = join(root, "state", "managed-runtime.json");
  const before = readFileSync(statePath);
  targets.codex = join(root, "next-codex");
  const dry = run("repair", "Codex", ["--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.deepEqual(readFileSync(statePath), before);
  for (const target of ["Codex", "All", "All"]) {
    const result = run("repair", target);
    assert.equal(result.status, 0, result.stderr);
    assert.ok(existsSync(join(alias, "SKILL.md")), target);
  }
  assert.ok(!existsSync(join(canonical, "fix-convergence")), "other retired skills can still be archived");
  assert.equal(run("verify").status, 0);
});

test("retired skills leave the catalog and repair removes only selected unchanged managed links", () => {
  const { root, run } = retirementFixture();
  const codex = join(root, "codex", "skills", "adhd-comms");
  const claude = join(root, "claude", "skills", "adhd-comms");
  const dry = run("repair", "Codex", ["--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(JSON.parse(dry.stdout).retired_skills[0].status, "planned");
  assert.ok(existsSync(codex));
  for (let i = 0; i < 2; i++) {
    const repaired = run("repair", "Codex");
    assert.equal(repaired.status, 0, repaired.stderr);
    assert.equal(existsSync(codex), false);
    assert.ok(existsSync(claude), "unselected platform remains installed");
    assert.ok(existsSync(join(root, "home", ".agents", "skills", "adhd-comms", "SKILL.md")), "recovery copy survives");
  }
  assert.equal(run("repair").status, 0);
  assert.equal(existsSync(claude), false);
  assert.equal(run("verify").status, 0);
  for (const name of ["adhd-comms", "humanizer"]) assert.match(run("install", "All", ["--skills", name]).stderr, /unknown skill/);
  const installed = run("install", "All", ["--skills", "all"]);
  assert.equal(installed.status, 0, installed.stderr);
  for (const name of ["adhd-comms", "humanizer"]) assert.equal(JSON.parse(installed.stdout).selected_skills.includes(name), false);
});

test("repair archives only unreferenced, unchanged canonical skills including ones left by earlier repairs", () => {
  const { root, run } = retirementFixture();
  const shared = join(root, "home", ".agents", "skills");
  const canonical = (name) => join(shared, name, "SKILL.md");
  const statePath = join(root, "state", "managed-runtime.json");
  const state = JSON.parse(readFileSync(statePath));
  for (const directory of [join(root, "claude", "skills"), join(root, "codex", "skills"), join(root, "gemini", "config", "skills")]) {
    const path = join(directory, "delegation");
    unlinkSync(path);
    state.files = state.files.filter((record) => record.path !== path);
  }
  const alias = join(shared, "user-alias");
  symlinkSync(join(shared, "humanizer"), alias, process.platform === "win32" ? "junction" : "dir");
  const custom = join(shared, "custom");
  mkdirSync(custom);
  symlinkSync(join(shared, "root-cause"), join(custom, "references"), process.platform === "win32" ? "junction" : "dir");
  symlinkSync(custom, join(custom, "loop"), process.platform === "win32" ? "junction" : "dir");
  state.files = state.files.filter((record) => record.path !== canonical("planning"));
  writeFileSync(statePath, JSON.stringify(state));
  const before = readFileSync(statePath);
  const dry = run("repair", "All", ["--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.ok(JSON.parse(dry.stdout).notices.some((line) => line.includes(join("canonical", "delegation"))));
  assert.ok(existsSync(canonical("delegation")));
  assert.deepEqual(readFileSync(statePath), before);
  const repaired = run("repair");
  assert.equal(repaired.status, 0, repaired.stderr);
  const { skill_backup } = JSON.parse(repaired.stdout);
  for (const name of ["delegation", "fix-convergence"]) {
    assert.equal(existsSync(canonical(name)), false, name);
    assert.equal(readFileSync(join(skill_backup, "canonical", name, "SKILL.md"), "utf8"), `---\nname: ${name}\n---\nLegacy content\n`);
    assert.ok(!JSON.parse(readFileSync(statePath)).files.some((record) => record.path === canonical(name)));
  }
  assert.ok(existsSync(canonical("planning")), "no matching canonical record");
  assert.ok(existsSync(join(alias, "SKILL.md")), "custom alias still refers to the shared skill");
  assert.ok(existsSync(join(custom, "references", "SKILL.md")), "nested alias still refers to the shared skill");
  assert.equal(run("verify").status, 0);
  assert.equal(run("repair").status, 0);
  assert.ok(existsSync(join(skill_backup, "canonical", "delegation", "SKILL.md")));
});

for (const failure of ["second move", "state", "occupied"]) test(`interrupted retirement restores canonical skills for retry or locates their backups (${failure})`, () => {
  const { root, run } = retirementFixture();
  const state = join(root, "state", "managed-runtime.json");
  const before = readFileSync(state);
  const fail = `
    import fs from "node:fs";
    import { basename, dirname, join } from "node:path";
    import { syncBuiltinESMExports } from "node:module";
    const rename = fs.renameSync;
    const failure = ${JSON.stringify(failure)};
    let first;
    fs.renameSync = (from, to) => {
      if (basename(dirname(to)) === "canonical") {
        if (first && failure === "second move") throw new Error("retirement interrupted");
        first ??= from;
      }
      if (to.endsWith("managed-runtime.json")) {
        if (failure === "occupied") {
          fs.mkdirSync(first);
          fs.writeFileSync(join(first, "SKILL.md"), "user replacement");
        }
        throw new Error("retirement interrupted");
      }
      return rename(from, to);
    };
    syncBuiltinESMExports();
  `;
  const failed = run("repair", "All", [], ["--import", "data:text/javascript," + encodeURIComponent(fail)]);
  assert.match(failed.stderr, /retirement interrupted/);
  assert.deepEqual(readFileSync(state), before);
  const shared = join(root, "home", ".agents", "skills");
  const first = join(shared, "adhd-comms");
  if (failure === "occupied") {
    const migrations = join(root, "state", "migrations");
    const backup = join(migrations, readdirSync(migrations)[0], "canonical", "adhd-comms");
    assert.ok(failed.stderr.includes(first) && failed.stderr.includes(backup), failed.stderr);
    assert.match(readFileSync(join(backup, "SKILL.md"), "utf8"), /Legacy content/);
    assert.equal(readFileSync(join(first, "SKILL.md"), "utf8"), "user replacement");
  } else {
    assert.match(readFileSync(join(first, "SKILL.md"), "utf8"), /Legacy content/);
  }
  assert.match(readFileSync(join(shared, "delegation", "SKILL.md"), "utf8"), /Legacy content/);
  const retry = run("repair");
  assert.equal(retry.status, 0, retry.stderr);
  assert.ok(existsSync(join(JSON.parse(retry.stdout).skill_backup, "canonical", "delegation", "SKILL.md")));
  assert.equal(existsSync(first), failure === "occupied");
  assert.equal(run("verify").status, 0);
});

test("upgrading to v8 retires the 8 merged or removed skills from every platform", () => {
  const { root, run } = retirementFixture();
  const v8Retired = ["planning", "implementation-spec", "codebase-design", "architecture-review", "tdd", "root-cause", "operational-verification", "task-retrospective"];
  const skillRoots = [join(root, "claude", "skills"), join(root, "codex", "skills"), join(root, "gemini", "config", "skills")];
  for (const name of v8Retired) for (const skills of skillRoots) assert.ok(lstatSync(join(skills, name)).isSymbolicLink(), `${name} was installed before the upgrade`);
  const repaired = run("repair");
  assert.equal(repaired.status, 0, repaired.stderr);
  const retired = JSON.parse(repaired.stdout).retired_skills;
  for (const name of v8Retired) {
    assert.deepEqual(retired.filter((entry) => entry.name === name).map((entry) => entry.status), ["retired", "retired", "retired"], name);
    for (const skills of skillRoots) assert.equal(existsSync(join(skills, name)), false, `${skills}/${name}`);
  }
  for (const skills of skillRoots) for (const name of ["spec", "architecture", "testing"]) assert.ok(lstatSync(join(skills, name)).isSymbolicLink(), `${skills}/${name}`);
  assert.equal(run("verify").status, 0);
});

test("retirement preserves changed shared content, unexpected targets, extras and unknown user skills", () => {
  const { root, run } = retirementFixture();
  writeFileSync(join(root, "home", ".agents", "skills", "adhd-comms", "SKILL.md"), "user-edited content");
  const codex = join(root, "codex", "skills", "humanizer");
  unlinkSync(codex);
  const wrong = join(root, "user-target"); mkdirSync(wrong);
  writeFileSync(join(wrong, "SKILL.md"), "user-owned target");
  symlinkSync(wrong, codex, process.platform === "win32" ? "junction" : "dir");
  const claude = join(root, "claude", "skills", "humanizer");
  unlinkSync(claude);
  cpSync(join(root, "home", ".agents", "skills", "humanizer"), claude, { recursive: true });
  writeFileSync(join(claude, "extra.md"), "user extra");
  for (let i = 0; i < 2; i++) {
    const repaired = run("repair");
    assert.equal(repaired.status, 0, repaired.stderr);
    assert.ok(JSON.parse(repaired.stdout).retired_skills.some((item) => item.status === "preserved"));
    assert.equal(readFileSync(join(root, "codex", "skills", "adhd-comms", "SKILL.md"), "utf8"), "user-edited content");
    assert.equal(realpathSync(codex), realpathSync(wrong));
    assert.equal(readFileSync(join(claude, "extra.md"), "utf8"), "user extra");
  }
  const statePath = join(root, "state", "managed-runtime.json");
  const state = JSON.parse(readFileSync(statePath));
  state.files = state.files.filter((item) => !item.path.startsWith(claude));
  writeFileSync(statePath, JSON.stringify(state));
  assert.equal(run("repair").status, 0, "unknown user skill is preserved without import");
  assert.equal(lstatSync(claude).isSymbolicLink(), false);
});

function legacyCopy(root, statePath, platform = "codex") {
  const directory = join(root, platform, "skills", "humanizer");
  const shared = join(root, "home", ".agents", "skills", "humanizer");
  unlinkSync(directory); cpSync(shared, directory, { recursive: true });
  const path = join(directory, "SKILL.md");
  const state = JSON.parse(readFileSync(statePath));
  state.files = state.files.filter((item) => item.path !== directory);
  state.files.push({ path, kind: "platform-skill", sha256: createHash("sha256").update(readFileSync(path)).digest("hex") });
  writeFileSync(statePath, JSON.stringify(state));
  return path;
}

test("retirement archives unchanged legacy copies and keeps their canonical recovery copy", () => {
  const { root, run } = retirementFixture();
  const directory = join(root, "codex", "skills", "humanizer");
  const shared = join(root, "home", ".agents", "skills", "humanizer");
  legacyCopy(root, join(root, "state", "managed-runtime.json"));
  const result = run("repair", "Codex");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(existsSync(directory), false);
  assert.ok(existsSync(join(JSON.parse(result.stdout).skill_backup, "Codex", "humanizer", "SKILL.md")));
  assert.ok(existsSync(join(shared, "SKILL.md")));
  assert.equal(run("repair", "Codex").status, 0);
});

test("install writes a standalone Node runtime and required skills", () => {
  const root = fixtureTemp("agent-workflow-test-");
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  const installed = run(["install", "--non-interactive", "--skills", "workflow", "--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")]);
  assert.equal(installed.status, 0, installed.stderr);
  assert.equal(JSON.parse(installed.stdout).ok, true);
  assert.ok(existsSync(join(root, "state", "runtime", "agent-workflow.mjs")));
  assert.ok(existsSync(join(root, "codex", "skills", "workflow", "SKILL.md")));
  for (const name of ["adhd-comms", "humanizer"]) assert.equal(existsSync(join(root, "codex", "skills", name)), false);
  assert.match(run(["verify", "--state-root", join(root, "state")]).stdout, /"valid":true/);
});

test("required spec installs on every platform on install and repair", () => {
  const root = fixtureTemp("agent-workflow-platform-skills-");
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  const targets = ["--target-agent", "All", "--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  for (const action of ["install", "repair"]) {
    const result = run([action, "--non-interactive", "--skills", "workflow", ...targets]);
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.ok(JSON.parse(result.stdout).selected_skills.includes("spec"));
    for (const platform of ["claude", "codex", "gemini"]) {
      const skills = platform === "gemini" ? join(root, platform, "config", "skills") : join(root, platform, "skills");
      assert.ok(existsSync(join(skills, "workflow", "SKILL.md")));
      assert.ok(lstatSync(join(skills, "workflow")).isSymbolicLink());
      assert.equal(realpathSync(join(skills, "workflow")), realpathSync(join(root, "home", ".agents", "skills", "workflow")));
      assert.equal(existsSync(join(skills, "spec", "SKILL.md")), true);
      assert.equal(lstatSync(join(skills, "spec")).isSymbolicLink(), true);
      assert.equal(realpathSync(join(skills, "spec")), realpathSync(join(root, "home", ".agents", "skills", "spec")));
    }
    const state = JSON.parse(readFileSync(join(root, "state", "managed-runtime.json"), "utf8"));
    for (const [platform, skillsPath] of [["claude", join(root, "claude", "skills")], ["codex", join(root, "codex", "skills")], ["gemini", join(root, "gemini", "config", "skills")]]) {
      assert.equal(state.files.some((record) => record.path === join(skillsPath, "spec") && record.kind === "platform-skill-link"), true, `${platform} link is recorded`);
    }
    const verified = run(["verify", "--state-root", join(root, "state")]);
    assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  }
});

test("platform restriction repairs prune only unchanged managed files and reject invalid platforms", () => {
  const root = fixtureTemp("agent-workflow-platform-repair-");
  const sandbox = join(root, "source");
  mkdirSync(join(sandbox, "dist"), { recursive: true });
  for (const bundle of ["agent-workflow.mjs", "agent-workflow-hook.mjs"]) copyFileSync(join("dist", bundle), join(sandbox, "dist", bundle));
  for (const folder of ["adapters", ".agents"]) cpSync(folder, join(sandbox, folder), { recursive: true });
  copyFileSync("AGENTS.md", join(sandbox, "AGENTS.md"));
  const manifestPath = join(sandbox, "adapters", "managed-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const allowed = ["Codex"];
  const claudeSkill = join(root, "claude", "skills", "spec", "SKILL.md");
  const run = (action) => spawnSync(process.execPath, [join(sandbox, "dist", "agent-workflow.mjs"), action, "--non-interactive", "--target-agent", "All", "--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")], { cwd: sandbox, encoding: "utf8", env: isolatedHome(root) });
  for (const edited of [false, true]) {
    delete manifest.skills["spec"].platforms;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const installed = run("install");
    assert.equal(installed.status, 0, installed.stdout + installed.stderr);
    assert.ok(existsSync(claudeSkill));
    const directory = join(root, "claude", "skills", "spec");
    unlinkSync(directory);
    cpSync(join(root, "home", ".agents", "skills", "spec"), directory, { recursive: true });
    const statePath = join(root, "state", "managed-runtime.json");
    const state = JSON.parse(readFileSync(statePath, "utf8"));
    state.files = state.files.filter((record) => record.path !== directory);
    state.files.push({ path: claudeSkill, sha256: createHash("sha256").update(readFileSync(claudeSkill)).digest("hex"), kind: "platform-skill" });
    writeFileSync(statePath, JSON.stringify(state));
    if (edited) writeFileSync(claudeSkill, "user-owned modification");
    manifest.skills["spec"].platforms = allowed;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const repaired = run("repair");
    assert.equal(repaired.status, 0, repaired.stdout + repaired.stderr);
    assert.ok(existsSync(join(root, "home", ".agents", "skills", "spec", "SKILL.md")), "platform cleanup preserves the shared target");
    assert.equal(existsSync(claudeSkill), edited);
    assert.equal(existsSync(join(root, "gemini", "config", "skills", "spec")), false, "restricted platforms are pruned");
    const codexSkill = join(root, "codex", "skills", "spec");
    assert.equal(existsSync(join(codexSkill, "SKILL.md")), true, "selected platform keeps the skill");
    assert.equal(realpathSync(codexSkill), realpathSync(join(root, "home", ".agents", "skills", "spec")));
    if (edited) assert.equal(readFileSync(claudeSkill, "utf8"), "user-owned modification");
  }
  for (const invalid of [[], ["codex"], "Codex", ["Claude", 1]]) {
    manifest.skills["spec"].platforms = invalid;
    writeFileSync(manifestPath, JSON.stringify(manifest));
    const result = run("repair");
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid platforms for skill spec/);
  }
});

test("Ponytail native install is opt-in and dry-run only plans upstream commands", () => {
  const root = fixtureTemp("agent-workflow-ponytail-");
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  const result = run(["install", "--non-interactive", "--skills", "workflow", "--ponytail", "--dry-run", "--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")]);
  assert.equal(result.status, 0, result.stderr);
  const native = JSON.parse(result.stdout).native;
  assert.equal(native.length, 1);
  assert.equal(native[0].results.every((item) => item.status === "planned"), true);
  assert.match(native[0].results.map((item) => item.command).join("\n"), /codex plugin add ponytail@ponytail/);
});

test("shared skill links migrate copies, preserve other platforms, and validate identity before uninstall", () => {
  const root = fixtureTemp("agent-workflow-links-");
  const shared = join(root, "home", ".agents", "skills", "workflow");
  const claude = join(root, "claude", "skills", "workflow");
  const codex = join(root, "codex", "skills", "workflow");
  const targets = ["--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  const run = (action, extra = []) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", action, "--non-interactive", ...targets, ...extra], { encoding: "utf8", env: isolatedHome(root) });
  const first = run("install", ["--target-agent", "All"]);
  assert.equal(first.status, 0, first.stderr);
  unlinkSync(codex);
  cpSync(shared, codex, { recursive: true });
  writeFileSync(join(codex, "custom.md"), "local content to preserve");
  const dry = run("repair", ["--target-agent", "Codex", "--dry-run"]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.equal(lstatSync(codex).isSymbolicLink(), false);
  const repaired = run("repair", ["--target-agent", "Codex"]);
  assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(readFileSync(join(JSON.parse(repaired.stdout).skill_backup, "Codex", "workflow", "custom.md"), "utf8"), "local content to preserve");
  assert.ok(lstatSync(codex).isSymbolicLink());
  const records = JSON.parse(readFileSync(join(root, "state", "managed-runtime.json"))).files;
  assert.ok(records.some((record) => record.path === claude && record.kind === "platform-skill-link"));
  assert.equal(run("verify").status, 0);
  writeFileSync(join(shared, "visible.md"), "shared change");
  assert.equal(readFileSync(join(claude, "visible.md"), "utf8"), "shared change");
  assert.equal(readFileSync(join(codex, "visible.md"), "utf8"), "shared change");
  unlinkSync(codex);
  cpSync(shared, codex, { recursive: true });
  assert.match(run("verify").stdout, /managed skill link mismatch/);
  rmSync(codex, { recursive: true });
  symlinkSync(join(root, "missing"), codex, process.platform === "win32" ? "junction" : "dir");
  assert.match(run("verify").stdout, /managed skill link mismatch/);
  assert.notEqual(run("repair", ["--target-agent", "Codex"]).status, 0);
  unlinkSync(codex);
  const wrong = join(root, "wrong"); mkdirSync(wrong);
  writeFileSync(join(wrong, "SKILL.md"), "do not delete");
  symlinkSync(wrong, codex, process.platform === "win32" ? "junction" : "dir");
  assert.notEqual(run("verify").status, 0);
  assert.notEqual(run("repair", ["--target-agent", "Codex"]).status, 0);
  const statePath = join(root, "state", "managed-runtime.json");
  const state = JSON.parse(readFileSync(statePath));
  const linkedFile = join(claude, "SKILL.md");
  state.files.unshift({ path: linkedFile, sha256: createHash("sha256").update(readFileSync(linkedFile)).digest("hex"), kind: "platform-skill" });
  writeFileSync(statePath, JSON.stringify(state));
  const removed = run("uninstall");
  assert.equal(removed.status, 0, removed.stderr);
  assert.ok(existsSync(join(shared, "SKILL.md")));
  assert.ok(existsSync(join(wrong, "SKILL.md")));
  assert.ok(lstatSync(codex).isSymbolicLink(), "unexpected links remain user-owned");
  assert.equal(existsSync(claude), false);
});

test("existing extra skills share one version and conflicts or linked roots fail before writes", () => {
  const root = fixtureTemp("agent-workflow-extra-");
  const claudeRoot = join(root, "claude", "skills"); const codexRoot = join(root, "codex", "skills");
  for (const directory of [claudeRoot, codexRoot]) {
    mkdirSync(join(directory, "local-skill"), { recursive: true });
    writeFileSync(join(directory, "local-skill", "SKILL.md"), "same content");
  }
  const targets = ["--target-agent", "All", "--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  const run = (action, extra = []) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", action, "--non-interactive", ...targets, ...extra], { encoding: "utf8", env: isolatedHome(root) });
  writeFileSync(join(codexRoot, "local-skill", "SKILL.md"), "different content");
  const conflict = run("install");
  assert.notEqual(conflict.status, 0);
  assert.match(conflict.stderr, /conflicting shared skill local-skill/);
  assert.equal(existsSync(join(root, "state")), false);
  assert.equal(readFileSync(join(codexRoot, "local-skill", "SKILL.md"), "utf8"), "different content");
  writeFileSync(join(codexRoot, "local-skill", "SKILL.md"), "same content");
  writeFileSync(join(codexRoot, "local-skill", "extra.md"), "preserve non-conflicting extra files");
  assert.equal(run("install", ["--dry-run"]).status, 0);
  assert.equal(existsSync(join(root, "state")), false);
  const installed = run("install"); assert.equal(installed.status, 0, installed.stderr);
  assert.equal(realpathSync(join(claudeRoot, "local-skill")), realpathSync(join(codexRoot, "local-skill")));
  assert.equal(readFileSync(join(claudeRoot, "local-skill", "extra.md"), "utf8"), "preserve non-conflicting extra files");
  assert.ok(readdirSync(JSON.parse(installed.stdout).skill_backup).includes("Codex"));
  assert.equal(run("repair").status, 0);
  const shared = join(root, "home", ".agents", "skills");
  rmSync(codexRoot, { recursive: true });
  symlinkSync(shared, codexRoot, process.platform === "win32" ? "junction" : "dir");
  assert.match(run("repair").stderr, /outside the shared skills directory/);
  assert.ok(existsSync(join(shared, "local-skill", "SKILL.md")));
});

test("managed roots under a linked ancestor install, while a linked managed root is still refused", () => {
  const root = fixtureTemp("agent-workflow-linked-ancestor-");
  const real = join(root, "real"); mkdirSync(real);
  const base = join(root, "linked");
  symlinkSync(real, base, process.platform === "win32" ? "junction" : "dir");
  const home = join(base, "home");
  const run = () => spawnSync(process.execPath, ["dist/agent-workflow.mjs", "install", "--non-interactive", "--target-agent", "All", "--state-root", join(base, "state"), "--claude-target", join(base, "claude"), "--codex-target", join(base, "codex"), "--antigravity-target", join(base, "gemini")], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  const installed = run();
  assert.equal(installed.status, 0, installed.stderr);
  assert.ok(lstatSync(join(base, "claude", "skills", "workflow")).isSymbolicLink());
  assert.ok(existsSync(join(home, ".agents", "AGENTS.md")));
  const elsewhere = join(root, "elsewhere"); mkdirSync(elsewhere);
  rmSync(join(home, ".agents", "skills"), { recursive: true });
  symlinkSync(elsewhere, join(home, ".agents", "skills"), process.platform === "win32" ? "junction" : "dir");
  const refused = run();
  assert.notEqual(refused.status, 0);
  assert.match(refused.stderr, /shared skills root must be an ordinary directory/);
  assert.deepEqual(readdirSync(elsewhere), []);
});

// The home directory is a managed root too, and nested managed roots are checked up to the outermost
// one: a target inside the home directory sits below a link that the target root alone would hide.
test("a target inside the home directory is refused when a directory between them is a link", () => {
  const root = fixtureTemp("agent-workflow-home-link-");
  const home = join(root, "home"); const real = join(root, "real-config");
  mkdirSync(home, { recursive: true }); mkdirSync(real, { recursive: true });
  symlinkSync(real, join(home, "linked"), process.platform === "win32" ? "junction" : "dir");
  const result = spawnSync(process.execPath, ["dist/agent-workflow.mjs", "install", "--non-interactive", "--target-agent", "Claude", "--state-root", join(root, "state"), "--claude-target", join(home, "linked", "claude")], { encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /skills root must be an ordinary directory/);
  assert.deepEqual(readdirSync(real), []);
});

// A previous target counts as a managed root only while it still resolves to the real path recorded
// at install time; once a parent is swapped for a link, Uninstall checks it like any unknown path.
test("uninstall leaves alone a directory that an old target's parent was relinked to", () => {
  const root = fixtureTemp("agent-workflow-relinked-target-");
  const home = join(root, "home"); const state = join(root, "state");
  const old = join(root, "outside", "old"); const claude = join(old, "claude");
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const run = (action, extra = []) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", action, "--non-interactive", "--target-agent", "Claude", "--state-root", state, ...extra], { encoding: "utf8", env });
  const installed = run("install", ["--claude-target", claude]);
  assert.equal(installed.status, 0, installed.stderr);
  const recorded = JSON.parse(readFileSync(join(state, "managed-runtime.json"), "utf8"));
  assert.equal(recorded.target_realpaths.Claude, realpathSync.native(claude), "the install records the target's real path");
  // The same tree, links and hashes included, now lives elsewhere and old/ points at it. A move keeps
  // the skill links as links; cpSync on Windows with Node 22 copies a junction as a plain directory.
  const elsewhere = join(root, "elsewhere");
  renameSync(old, elsewhere);
  symlinkSync(elsewhere, old, process.platform === "win32" ? "junction" : "dir");
  // Preconditions of the scenario, checked together so one run shows every one that does not hold.
  assert.deepEqual({
    movedSkillIsLink: lstatSync(join(elsewhere, "claude", "skills", "workflow")).isSymbolicLink(),
    relinkedParentIsLink: lstatSync(old).isSymbolicLink(),
    targetRealPathMoved: realpathSync.native(claude) !== recorded.target_realpaths.Claude,
  }, { movedSkillIsLink: true, relinkedParentIsLink: true, targetRealPathMoved: true }, "the relinked fixture is in place");
  const before = readFileSync(join(elsewhere, "claude", "settings.json"), "utf8");
  const uninstalled = run("uninstall");
  assert.equal(uninstalled.status, 1, uninstalled.stderr);
  assert.match(uninstalled.stdout, /settings\.json/);
  assert.ok(lstatSync(join(elsewhere, "claude", "skills", "workflow")).isSymbolicLink(), "skill links behind the relinked parent stay");
  assert.equal(readFileSync(join(elsewhere, "claude", "settings.json"), "utf8"), before, "hooks behind the relinked parent stay");
  assert.ok(existsSync(join(state, "runtime")), "keep the runtime available until hooks can be cleaned up");
  assert.ok(existsSync(join(state, "managed-runtime.json")));
  unlinkSync(old);
  renameSync(elsewhere, old);
  assert.equal(run("uninstall").status, 0);
  assert.doesNotMatch(readFileSync(join(claude, "settings.json"), "utf8"), /agent-workflow-hook\.mjs/);
  assert.equal(existsSync(join(state, "runtime")), false);
  assert.equal(existsSync(join(state, "managed-runtime.json")), false);
});

test("uninstall with an unparsable hook file fails before removing the runtime or the install record", () => {
  const root = fixtureTemp("agent-workflow-broken-hooks-");
  const home = join(root, "home"); const state = join(root, "state"); const claude = join(root, "claude");
  const env = { ...process.env, HOME: home, USERPROFILE: home };
  const run = (action) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", action, "--non-interactive", "--target-agent", "Claude", "--state-root", state, "--claude-target", claude], { encoding: "utf8", env });
  assert.equal(run("install").status, 0);
  writeFileSync(join(claude, "settings.json"), "{ not json");
  const entrypoint = join(claude, "CLAUDE.md");
  const entrypointBefore = existsSync(entrypoint) ? readFileSync(entrypoint, "utf8") : undefined;
  assert.notEqual(run("uninstall").status, 0);
  assert.ok(existsSync(join(state, "runtime")), "the runtime the hooks point at stays");
  assert.ok(existsSync(join(state, "managed-runtime.json")), "the install record stays so uninstall can be retried");
  assert.ok(lstatSync(join(claude, "skills", "workflow")).isSymbolicLink(), "managed links stay while hooks cannot be cleaned");
  if (entrypointBefore !== undefined) assert.equal(readFileSync(entrypoint, "utf8"), entrypointBefore);
});

test("platform target relocation removes old managed links and keeps other platform records", () => {
  const root = fixtureTemp("agent-workflow-relocate-");
  const state = join(root, "state"); const oldCodex = join(root, "codex-a"); const newCodex = join(root, "codex-b");
  const claude = join(root, "claude");
  const run = (action, platform, codex) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", action, "--non-interactive", "--state-root", state, "--target-agent", platform, "--claude-target", claude, "--codex-target", codex, "--antigravity-target", join(root, "gemini")], { encoding: "utf8", env: isolatedHome(root) });
  const installed = run("install", "All", oldCodex); assert.equal(installed.status, 0, installed.stderr);
  const repaired = run("repair", "Codex", newCodex); assert.equal(repaired.status, 0, repaired.stderr);
  assert.equal(existsSync(join(oldCodex, "skills", "workflow")), false);
  assert.ok(lstatSync(join(newCodex, "skills", "workflow")).isSymbolicLink());
  assert.ok(lstatSync(join(claude, "skills", "workflow")).isSymbolicLink());
  const records = JSON.parse(readFileSync(join(state, "managed-runtime.json"))).files;
  assert.equal(records.some((record) => record.path.startsWith(oldCodex)), false);
  const verified = run("verify", "All", newCodex); assert.equal(verified.status, 0, verified.stdout + verified.stderr);
  assert.equal(run("uninstall", "All", newCodex).status, 0);
  assert.equal(existsSync(join(newCodex, "skills", "workflow")), false);
  assert.ok(existsSync(join(root, "home", ".agents", "skills", "workflow", "SKILL.md")));
});

test("equivalent shared roots are rejected before writes and Windows link target casing is equivalent", () => {
  const root = fixtureTemp("agent-workflow-identity-");
  const sharedRoot = join(root, "home", ".agents"); const state = join(root, "state");
  const run = (action, codex) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", action, "--non-interactive", "--target-agent", "Codex", "--state-root", state, "--codex-target", codex], { encoding: "utf8", env: isolatedHome(root) });
  const rejected = run("install", process.platform === "win32" ? sharedRoot.toUpperCase() : sharedRoot);
  assert.notEqual(rejected.status, 0);
  assert.match(rejected.stderr, /outside the shared skills directory/);
  assert.equal(existsSync(state), false);
  const codex = join(root, "codex");
  const installed = run("install", codex); assert.equal(installed.status, 0, installed.stderr);
  if (process.platform === "win32") {
    const link = join(codex, "skills", "workflow"); const shared = join(sharedRoot, "skills", "workflow");
    unlinkSync(link); symlinkSync(shared.toUpperCase(), link, "junction");
    const verified = run("verify", codex); assert.equal(verified.status, 0, verified.stdout + verified.stderr);
    const aliasRejected = run("repair", sharedRoot.toUpperCase());
    assert.notEqual(aliasRejected.status, 0);
    assert.ok(existsSync(join(shared, "SKILL.md")));
  }
});

test("Design Lab installs Claude through the marketplace and Codex/Antigravity from a temporary clone", () => {
  const root = fixtureTemp("agent-workflow-design-lab-");
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  const result = run(["install", "--non-interactive", "--skills", "workflow", "--design-and-refine", "--dry-run", "--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")]);
  assert.equal(result.status, 0, result.stderr);
  const native = JSON.parse(result.stdout).native;
  assert.equal(native.length, 1);
  const commands = native[0].results.map((item) => item.command);
  assert.ok(commands.some((command) => command === "claude plugin marketplace add https://github.com/0xdesign/design-plugin"), "a marketplace install hands the URL to the tool, which keeps its own copy");
  assert.match(commands.find((command) => command.startsWith("git clone")), /https:\/\/github\.com\/0xdesign\/design-plugin /);
  for (const agent of ["codex", "antigravity"]) assert.ok(commands.some((command) => /^npx -y skills add \S*design-and-refine --skill design-lab --global --yes --agent /.test(command) && command.endsWith(agent)), commands.join("\n"));
  assert.match(commands.at(-1), /^remove /);
});

test("--integration installs any manifest entry, and an unknown name fails before anything is written", () => {
  const root = fixtureTemp("agent-workflow-integration-");
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  const targets = ["--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  const known = run(["install", "--non-interactive", "--skills", "workflow", "--integration", "hallmark,ponytail", "--dry-run", ...targets]);
  assert.equal(known.status, 0, known.stderr);
  assert.deepEqual(JSON.parse(known.stdout).native.map((item) => item.source), ["https://github.com/nutlope/hallmark", "https://github.com/DietrichGebert/ponytail"]);
  const unknown = run(["install", "--non-interactive", "--skills", "workflow", "--integration", "nope", ...targets]);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /unknown integration: nope \(known: ponytail, hallmark, design-and-refine\)/);
  assert.equal(existsSync(join(root, "state", "runtime")), false, "nothing is installed when a name is unknown");
});

test("Hallmark install is opt-in and plans a temporary clone, the upstream install command, and its removal", () => {
  const root = fixtureTemp("agent-workflow-hallmark-");
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  const targets = ["--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  const plain = JSON.parse(run(["install", "--non-interactive", "--skills", "workflow", "--dry-run", ...targets]).stdout);
  assert.equal(plain.native, null, "no native install without the flag");
  const result = run(["install", "--non-interactive", "--skills", "workflow", "--hallmark", "--dry-run", ...targets]);
  assert.equal(result.status, 0, result.stderr);
  const native = JSON.parse(result.stdout).native;
  assert.equal(native.length, 1);
  const commands = native[0].results.map((item) => item.command);
  assert.match(commands[0], /^git clone --depth 1 --branch main https:\/\/github\.com\/nutlope\/hallmark /);
  for (const agent of ["claude-code", "codex", "antigravity"]) assert.ok(commands.some((command) => /^npx -y skills add \S*hallmark --global --yes --agent /.test(command) && command.endsWith(`--agent ${agent}`)), commands.join("\n"));
  assert.match(commands.at(-1), /^remove /);
  assert.equal(existsSync(join(root, "state", "upstream")), false, "nothing is kept in the state root");
});

test("a cloned upstream is installed with its own command and the clone is removed afterwards, also on failure", () => {
  const root = fixtureTemp("agent-workflow-hallmark-clone-");
  const home = join(root, "home"); const state = join(root, "state"); const upstream = join(root, "upstream-repo"); const sandbox = join(root, "sandbox");
  const git = (cwd, args) => { const result = spawnSync("git", ["-c", "user.email=t@e.com", "-c", "user.name=t", ...args], { cwd, encoding: "utf8" }); assert.equal(result.status, 0, result.stderr); };
  mkdirSync(join(upstream, "skills", "hallmark"), { recursive: true });
  mkdirSync(join(upstream, "docs"), { recursive: true });
  writeFileSync(join(upstream, "skills", "hallmark", "SKILL.md"), "---\nname: hallmark\ndescription: fake\n---\n");
  writeFileSync(join(upstream, "docs", "recipes.md"), "recipes");
  git(root, ["init", "-q", "-b", "main", upstream]); git(upstream, ["add", "."]); git(upstream, ["commit", "-q", "-m", "init"]);

  // Run the bundle from a scratch package root so the manifest can point at the local upstream repo
  // and stand in for the upstream's install command with a script that only needs the clone.
  mkdirSync(join(sandbox, "dist"), { recursive: true });
  for (const bundle of ["agent-workflow.mjs", "agent-workflow-hook.mjs"]) copyFileSync(join("dist", bundle), join(sandbox, "dist", bundle));
  for (const folder of ["adapters", ".agents"]) cpSync(folder, join(sandbox, folder), { recursive: true });
  const manifestPath = join(sandbox, "adapters", "upstream-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  const installScript = "const fs=require('fs'),path=require('path');const [checkout,dest]=process.argv.slice(1);fs.cpSync(path.join(checkout,'skills','hallmark'),dest,{recursive:true});fs.writeFileSync(path.join(dest,'saw-docs'),String(fs.existsSync(path.join(checkout,'docs','recipes.md'))));";
  const agentSkill = (agent) => join(root, "installed", agent);
  manifest.integrations.hallmark = {
    source: upstream, ref: "main",
    executables: { Claude: "node", Codex: "node", Antigravity: "node" },
    platforms: Object.fromEntries(["Claude", "Codex", "Antigravity"].map((platform) => [platform, [["-e", installScript, "$checkout", agentSkill(platform)]]]))
  };
  writeFileSync(manifestPath, JSON.stringify(manifest));

  const install = () => spawnSync(process.execPath, [join(sandbox, "dist", "agent-workflow.mjs"), "install", "--non-interactive", "--skills", "workflow", "--hallmark", "--state-root", state, "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")], { cwd: sandbox, encoding: "utf8", env: { ...process.env, HOME: home, USERPROFILE: home } });
  const workdirOf = (stdout) => JSON.parse(stdout).native[0].results.find((item) => item.command.startsWith("remove ")).command.slice("remove ".length);

  const first = install();
  assert.equal(first.status, 0, first.stdout + first.stderr);
  for (const platform of ["Claude", "Codex", "Antigravity"]) {
    assert.ok(existsSync(join(agentSkill(platform), "SKILL.md")), `${platform} gets the skill through the install command`);
    assert.equal(readFileSync(join(agentSkill(platform), "saw-docs"), "utf8"), "true", "the install command ran against the full clone");
  }
  assert.equal(existsSync(workdirOf(first.stdout)), false, "the clone is removed after a successful install");
  assert.equal(existsSync(join(state, "upstream")), false);

  manifest.integrations.hallmark.platforms.Claude = [["-e", "process.exit(3)"]];
  writeFileSync(manifestPath, JSON.stringify(manifest));
  const failed = install();
  assert.notEqual(failed.status, 0, "a failing upstream install fails the install");
  assert.equal(existsSync(workdirOf(failed.stdout)), false, "the clone is removed even when the install command fails");
});

test("a global CLI shim resolves its recorded source from the managed state root", () => {
  const root = fixtureTemp("agent-workflow-global-cli-");
  const state = join(root, "state");
  const bin = join(root, "npm");
  mkdirSync(bin, { recursive: true });
  const env = { ...process.env, AGENT_WORKFLOW_STATE_ROOT: state, AGENT_WORKFLOW_CLI_DIR: bin, USERPROFILE: root, HOME: root };
  const setup = spawnSync(process.execPath, ["dist/agent-workflow.mjs", "install", "--non-interactive", "--skills", "workflow", "--state-root", state, "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")], {
    cwd: process.cwd(),
    env,
    encoding: "utf8"
  });
  assert.equal(setup.status, 0, setup.stderr);
  const cliRecords = JSON.parse(readFileSync(join(state, "managed-runtime.json"))).files.filter((record) => record.kind === "cli-shim");
  assert.ok(cliRecords.length);
  assert.ok(cliRecords.every((record) => record.path.startsWith(bin)));
  assert.ok(existsSync(join(bin, "agent-workflow")), "verify with the installed shim and its original file mode");
  const run = spawnSync(process.execPath, [join(bin, "agent-workflow"), "verify", "--non-interactive"], {
    cwd: root,
    env,
    encoding: "utf8"
  });
  assert.equal(run.status, 0, run.stdout + run.stderr);
  assert.match(run.stdout, /"valid":true/);
});

test("the installed global CLI file is executable on POSIX and keeps its recorded content hash", { skip: process.platform === "win32" ? "Windows has no execute bit; its agent-workflow.cmd shim calls node explicitly" : false }, () => {
  const root = fixtureTemp("agent-workflow-cli-mode-");
  const state = join(root, "state");
  const bin = join(root, "npm");
  mkdirSync(bin, { recursive: true });
  const env = { ...process.env, AGENT_WORKFLOW_STATE_ROOT: state, AGENT_WORKFLOW_CLI_DIR: bin, USERPROFILE: root, HOME: root };
  const install = (command) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", command, "--non-interactive", "--skills", "workflow", "--state-root", state, "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")], { cwd: process.cwd(), env, encoding: "utf8" });
  const cli = join(bin, "agent-workflow");
  const recorded = () => JSON.parse(readFileSync(join(state, "managed-runtime.json"))).files.find((record) => record.kind === "cli-shim" && record.path === cli);

  const setup = install("install");
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(statSync(cli).mode & 0o111, 0o111, "npm bin entries must be runnable by the shell, not only through `node <file>`");
  assert.equal(recorded().sha256, createHash("sha256").update(readFileSync(cli)).digest("hex"), "the recorded hash is of the content, so the mode change leaves it intact");

  // A later repair replaces the file through a fresh temp file, which must not drop the mode again.
  const repair = install("repair");
  assert.equal(repair.status, 0, repair.stderr);
  assert.equal(statSync(cli).mode & 0o111, 0o111);
});

test("repair removes legacy runtime files after replacing the bundle", () => {
  const root = fixtureTemp("agent-workflow-repair-");
  const state = join(root, "state");
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  assert.equal(run(["install", "--non-interactive", "--state-root", state, "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")]).status, 0);
  const stale = join(state, "runtime", "agent_workflow", "installer.py");
  mkdirSync(join(state, "runtime", "agent_workflow"), { recursive: true });
  writeFileSync(stale, "legacy python runtime");
  assert.equal(run(["repair", "--non-interactive", "--state-root", state, "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")]).status, 0);
  assert.ok(!existsSync(stale));
});

test("repeated repairs do not duplicate a platform's own managed hooks (Windows backslash paths)", () => {
  const root = fixtureTemp("agent-workflow-repair-dedupe-");
  const state = join(root, "state");
  const claudeTarget = join(root, "claude");
  const targets = ["--claude-target", claudeTarget, "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  assert.equal(run(["install", "--non-interactive", "--state-root", state, ...targets]).status, 0);
  assert.equal(run(["repair", "--non-interactive", "--state-root", state, ...targets]).status, 0);
  assert.equal(run(["repair", "--non-interactive", "--state-root", state, ...targets]).status, 0);
  const hooks = JSON.parse(readFileSync(join(claudeTarget, "settings.json"), "utf8")).hooks;
  assert.doesNotMatch(JSON.stringify(hooks.PreToolUse || []), /git-guard/);
  assert.equal(commandLines(hooks.PreToolUse).filter((line) => /review-guard --platform Claude/.test(line)).length, 1, "review-guard PreToolUse hook must not duplicate across repairs");
  assert.equal(commandLines(hooks.PostToolUse).filter((line) => /security-boundary --platform Claude/.test(line)).length, 1, "security-boundary PostToolUse hook must not duplicate across repairs");
  assert.equal(commandLines(hooks.SubagentStop).filter((line) => /security-boundary --platform Claude/.test(line)).length, 1, "security-boundary SubagentStop hook must not duplicate across repairs");
  assert.equal(commandLines(hooks.PostToolUse).filter((line) => /lookup-context --platform Claude/.test(line)).length, 1, "lookup-context PostToolUse hook must not duplicate across repairs");
  assert.doesNotMatch(JSON.stringify(hooks), /review-capture/);
  assert.ok(existsSync(join(isolatedHome(root).HOME, ".agents", "skills", "workflow", "review-checklists.md")), "the checklist file review-mark --prepare reads is installed");
  const prompt = JSON.stringify(hooks.UserPromptSubmit);
  assert.equal(commandLines(hooks.UserPromptSubmit).filter((line) => /prompt-context --platform Claude/.test(line)).length, 1);
  assert.doesNotMatch(prompt, /locale-context|memory-context|commit-context/);
});

test("v8 hooks install once per platform across repairs, an upgrade removes the v7 hooks, and uninstall removes them", () => {
  const root = fixtureTemp("agent-workflow-session-hooks-");
  const state = join(root, "state");
  const claudeTarget = join(root, "claude");
  const codexTarget = join(root, "codex");
  const geminiTarget = join(root, "gemini");
  const targets = ["--claude-target", claudeTarget, "--codex-target", codexTarget, "--antigravity-target", geminiTarget];
  const run = (action) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", action, "--non-interactive", "--state-root", state, ...targets], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  const hookBundle = join(state, "runtime", "agent-workflow-hook.mjs");
  const cliBundle = join(state, "runtime", "agent-workflow.mjs");
  // What a v7 install left in each platform's hook file, next to a user's own hook.
  const v7 = (platform) => ({
    SessionStart: [{ hooks: [{ type: "command", command: `node "${hookBundle}" session-start --platform ${platform} --state-root "${state}"` }] }],
    SessionEnd: [{ hooks: [{ type: "command", command: `node "${hookBundle}" session-cleanup --platform ${platform} --state-root "${state}"` }] }],
    UserPromptSubmit: [{
      hooks: [
        { type: "command", command: `node "${hookBundle}" locale-context --platform ${platform} --state-root "${state}"` },
        { type: "command", command: `node "${hookBundle}" task-reminder --platform ${platform} --state-root "${state}"` },
        { type: "command", command: `node "${cliBundle}" memory-context --platform ${platform} --state-root "${state}" --auto --event UserPromptSubmit` },
        { type: "command", command: "user-prompt-hook" }
      ]
    }],
    PostToolUse: [{ matcher: "Edit|Write", hooks: [{ type: "command", command: `node "${hookBundle}" edit-reminder --platform ${platform} --state-root "${state}"` }] }]
  });
  mkdirSync(claudeTarget, { recursive: true }); mkdirSync(codexTarget, { recursive: true }); mkdirSync(join(geminiTarget, "config"), { recursive: true });
  writeFileSync(join(claudeTarget, "settings.json"), JSON.stringify({ hooks: v7("Claude") }));
  writeFileSync(join(codexTarget, "hooks.json"), JSON.stringify({ hooks: v7("Codex") }));
  writeFileSync(join(geminiTarget, "config", "hooks.json"), JSON.stringify({
    "agent-workflow-session-cleanup": { PreInvocation: [{ type: "command", command: "session-start" }], Stop: [{ type: "command", command: "session-cleanup" }] },
    "agent-workflow-task-reminder": { SessionStart: [{ type: "command", command: "task-reminder" }] },
    "user-own-hook": { Stop: [{ type: "command", command: "user's own stop hook" }] }
  }));
  const files = [join(claudeTarget, "settings.json"), join(codexTarget, "hooks.json"), join(geminiTarget, "config", "hooks.json")];
  const count = (pattern) => files.map((file) => (readFileSync(file, "utf8").match(pattern) || []).length);
  const installed = run("install");
  assert.equal(installed.status, 0, installed.stderr);
  assert.deepEqual(JSON.parse(installed.stdout).notices, ["Codex 的 agent-workflow hooks 已新增或變更：在 Codex 執行 /hooks 重新核准，否則這些 hooks（含結束檢查 stop-check）不會執行。"]);
  for (const action of ["repair", "repair"]) {
    const repaired = run(action);
    assert.equal(repaired.status, 0, repaired.stderr);
    assert.deepEqual(JSON.parse(repaired.stdout).notices, [], "an unchanged Codex hook file needs no new approval");
  }
  const handlersIn = (value) => !value || typeof value !== "object" ? [] : value.type === "command" ? [value] : Object.values(value).flatMap(handlersIn);
  const registered = (pattern) => files.map((file) => handlersIn(JSON.parse(readFileSync(file, "utf8"))).filter((handler) => pattern.test(commandLine(handler))).length);
  assert.deepEqual(registered(/session-start --platform/), [1, 1, 1]);
  assert.deepEqual(registered(/stop-check --platform/), [1, 1, 1]);
  assert.deepEqual(registered(/prompt-context --platform/), [1, 1, 0]);
  assert.deepEqual(count(/locale-context|memory-context|commit-context/g), [0, 0, 0]);
  assert.deepEqual(count(/session-cleanup|task-reminder|edit-reminder|--auto/g), [0, 0, 0]);
  assert.deepEqual(count(/user-prompt-hook|user's own stop hook/g), [1, 1, 1]);
  const codex = JSON.parse(readFileSync(files[1], "utf8")).hooks;
  assert.equal(codex.Stop.flatMap((group) => group.hooks).find((hook) => /stop-check/.test(hook.command)).timeout, 15);
  const verified = run("verify");
  assert.equal(verified.status, 0, verified.stdout);
  assert.match(JSON.parse(verified.stdout).notices.join(""), /Codex 的 agent-workflow hooks 新增或變更後，在 Codex 執行 \/hooks 重新核准/);
  assert.equal(run("uninstall").status, 0);
  assert.deepEqual(count(/agent-workflow(?:-hook)?\.mjs/g), [0, 0, 0]);
  assert.deepEqual(count(/user-prompt-hook|user's own stop hook/g), [1, 1, 1]);
});

test("repair removes the review-capture registration of the coverage era and registers security-boundary and lookup-context, keeping a user's own PostToolUse hook", () => {
  const root = fixtureTemp("agent-workflow-coverage-era-hooks-");
  const state = join(root, "state");
  const claudeTarget = join(root, "claude");
  const codexTarget = join(root, "codex");
  const targets = ["--claude-target", claudeTarget, "--codex-target", codexTarget, "--antigravity-target", join(root, "gemini")];
  const run = (action) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", action, "--non-interactive", "--state-root", state, ...targets], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  const hookBundle = join(state, "runtime", "agent-workflow-hook.mjs");
  // What the version before this one left in Claude's settings: review-capture on Agent|Task next to a user's own hook, and no edit hook.
  mkdirSync(claudeTarget, { recursive: true });
  writeFileSync(join(claudeTarget, "settings.json"), JSON.stringify({
    hooks: {
      PostToolUse: [
        { matcher: "Agent|Task", hooks: [{ type: "command", command: `node "${hookBundle}" review-capture --platform Claude --state-root "${state}"`, timeout: 15 }] },
        { matcher: "Bash", hooks: [{ type: "command", command: "user-post-hook" }] }
      ]
    }
  }));
  const installed = run("repair");
  assert.equal(installed.status, 0, installed.stderr);
  const settings = readFileSync(join(claudeTarget, "settings.json"), "utf8");
  const hooks = JSON.parse(settings).hooks;
  assert.doesNotMatch(settings, /review-capture/, "the old registration is gone");
  assert.deepEqual(hooks.PostToolUse.map((group) => group.matcher), ["Bash", "Agent|Task", "Edit|Write|MultiEdit|NotebookEdit"], "the user's hook keeps its place and the new ones follow");
  assert.match(commandLine(hooks.PostToolUse[1].hooks[0]), /agent-workflow-hook\.mjs"? security-boundary --platform Claude/);
  assert.match(commandLine(hooks.PostToolUse[2].hooks[0]), /agent-workflow-hook\.mjs"? lookup-context --platform Claude/);
  assert.equal(hooks.PostToolUse[0].hooks[0].command, "user-post-hook");
  assert.equal(run("repair").status, 0);
  assert.equal(JSON.parse(readFileSync(join(claudeTarget, "settings.json"), "utf8")).hooks.PostToolUse.length, 3, "a second repair adds nothing");
  assert.deepEqual(hooks.SubagentStop.map((group) => group.matcher), ["code-reviewer|security-reviewer"], "the reviewers' end is read too");
  // Codex gets its Lookup note from the PreToolUse guard it already registers for apply_patch, and no PostToolUse hook.
  const codex = JSON.parse(readFileSync(join(codexTarget, "hooks.json"), "utf8")).hooks;
  assert.equal(codex.PostToolUse, undefined);
  assert.match(codex.PreToolUse[0].matcher, /apply_patch/);
  assert.equal(run("uninstall").status, 0);
  const left = readFileSync(join(claudeTarget, "settings.json"), "utf8");
  assert.doesNotMatch(left, /security-boundary|lookup-context/);
  assert.match(left, /user-post-hook/);
});

test("installed Antigravity hook commands run through a POSIX shell", { skip: process.platform === "win32" }, () => {
  const root = fixtureTemp("agent-workflow-hook-shell-");
  const state = join(root, "state");
  const targets = ["--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  assert.equal(spawnSync(process.execPath, ["dist/agent-workflow.mjs", "install", "--non-interactive", "--state-root", state, ...targets], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) }).status, 0);
  const antigravity = JSON.parse(readFileSync(join(root, "gemini", "config", "hooks.json"), "utf8"));
  const command = antigravity["agent-workflow-session-start"].SessionStart[0].command;
  assert.doesNotMatch(command, /runtime\\/, command);
  const result = spawnSync("/bin/sh", ["-c", command], { encoding: "utf8", input: JSON.stringify({ cwd: root, session_id: "shell", hook_event_name: "UserPromptSubmit", terminationReason: "NO_TOOL_CALL" }), env: isolatedHome(root) });
  assert.equal(result.status, 0, `${command}\n${result.stderr}`);
  assert.equal(result.stderr, "", command);
});

test("installed Claude hooks start without a shell from paths that hold spaces", () => {
  const root = join(fixtureTemp("agent-workflow-hook-direct-"), "Jane Doe");
  const state = join(root, "work state");
  const targets = ["--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  const installed = spawnSync(process.execPath, ["dist/agent-workflow.mjs", "install", "--non-interactive", "--state-root", state, ...targets], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  assert.equal(installed.status, 0, installed.stderr);
  const hooks = JSON.parse(readFileSync(join(root, "claude", "settings.json"), "utf8")).hooks;
  const outputs = {};
  for (const [event, groups] of Object.entries(hooks)) for (const { command, args } of groups.flatMap((group) => group.hooks)) {
    assert.deepEqual(args, [join(state, "runtime", "agent-workflow-hook.mjs"), args[1], "--platform", "Claude", "--state-root", state], event);
    const result = spawnSync(command, args, { encoding: "utf8", input: JSON.stringify({ cwd: root, session_id: "direct", hook_event_name: event, source: "startup" }), env: isolatedHome(root) });
    assert.equal(result.status, 0, `${event}: ${result.error ?? result.stderr}`);
    assert.equal(result.stderr, "", event);
    outputs[args[1]] = result.stdout;
  }
  assert.deepEqual(Object.keys(outputs).sort(), ["lookup-context", "prompt-context", "review-guard", "security-boundary", "session-start", "stop-check"]);
  assert.match(JSON.parse(outputs["session-start"]).hookSpecificOutput.additionalContext, /用詞清單/);
});

test("repair turns the string form of Claude's hooks into the direct form once, and never takes a user's hook for its own", () => {
  const root = fixtureTemp("agent-workflow-hook-forms-");
  const state = join(root, "state");
  const path = join(root, "claude", "settings.json");
  const run = (action) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", action, "--non-interactive", "--target-agent", "Claude", "--state-root", state, "--claude-target", join(root, "claude")], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  const bundle = join(state, "runtime", "agent-workflow-hook.mjs");
  const text = (action) => ({ type: "command", command: `"C:\\Program Files\\nodejs\\node.exe" "${bundle}" ${action} --platform Claude --state-root "${state}"`, timeout: 15 });
  const direct = (action) => ({ type: "command", command: "C:\\Program Files\\nodejs\\node.exe", args: [bundle, action, "--platform", "Claude", "--state-root", state], timeout: 15 });
  // Each looks like a managed hook in one respect only.
  const users = [
    { type: "command", command: process.execPath, args: [join(root, "mine.mjs"), "stop-check"] },
    { type: "command", command: process.execPath, args: [join(root, "mine.mjs"), bundle, "stop-check"] },
    { type: "command", command: "python", args: [bundle, "stop-check"] },
    { type: "command", command: process.execPath, args: [bundle, "my-own-action"] },
    { type: "command", command: process.execPath, args: `${bundle} stop-check` },
    { type: "command", command: process.execPath, args: [bundle, "stop-check", 5] },
    { type: "command", command: process.execPath, args: { 0: bundle, 1: "stop-check" } },
    { type: "command", command: "last user hook" }
  ];
  mkdirSync(join(root, "claude"), { recursive: true });
  writeFileSync(path, JSON.stringify({ hooks: {
    PreToolUse: [{ matcher: "*", hooks: [text("review-guard")] }],
    PostToolUse: [{ matcher: "Agent|Task", hooks: [text("security-boundary")] }, { matcher: "Edit|Write|MultiEdit|NotebookEdit", hooks: [text("lookup-context")] }],
    SessionStart: [{ hooks: [text("session-start")] }],
    Stop: [{ hooks: [users[0], text("stop-check"), ...users.slice(1, 4)] }, { hooks: [direct("stop-check"), ...users.slice(4)] }],
    SubagentStop: [{ matcher: "code-reviewer|security-reviewer", hooks: [text("security-boundary")] }],
    UserPromptSubmit: [{ hooks: [text("prompt-context")] }]
  } }));
  const repaired = run("repair");
  assert.equal(repaired.status, 0, repaired.stderr);
  const body = readFileSync(path, "utf8");
  const hooks = JSON.parse(body).hooks;
  const mine = (groups) => groups.flatMap((group) => group.hooks).filter((hook) => !users.some((user) => JSON.stringify(user) === JSON.stringify(hook)));
  assert.deepEqual(Object.fromEntries(Object.entries(hooks).map(([event, groups]) => [event, mine(groups).map((hook) => [hook.command, hook.args[1]])])), {
    PreToolUse: [[process.execPath, "review-guard"]],
    PostToolUse: [[process.execPath, "security-boundary"], [process.execPath, "lookup-context"]],
    SessionStart: [[process.execPath, "session-start"]],
    Stop: [[process.execPath, "stop-check"]],
    SubagentStop: [[process.execPath, "security-boundary"]],
    UserPromptSubmit: [[process.execPath, "prompt-context"]]
  });
  const kept = (value) => value.hooks.Stop.flatMap((group) => group.hooks).filter((hook) => !mine([{ hooks: [hook] }]).length);
  assert.deepEqual(kept({ hooks }), users, "every user hook stays, in the order it had");
  assert.equal(run("repair").status, 0);
  assert.equal(readFileSync(path, "utf8"), body, "a second repair changes nothing");
  assert.equal(run("verify").status, 0, "a user's hook that names the bundle is not reported");
  for (const change of [(args) => args.slice(0, 4), (args) => args.with(3, "Codex"), (args) => args.toSpliced(1, 1)]) {
    const broken = JSON.parse(body);
    const guard = broken.hooks.PreToolUse[0].hooks[0];
    guard.args = change(guard.args);
    writeFileSync(path, JSON.stringify(broken));
    const checked = run("verify");
    assert.equal(checked.status, 1, checked.stdout);
    assert.ok(JSON.parse(checked.stdout).errors.some((error) => error.includes("(PreToolUse)")), checked.stdout);
  }
  // What an uninstall meets on a machine that was never repaired: both forms side by side.
  const mixed = JSON.parse(body);
  mixed.hooks.Stop.push({ hooks: [text("stop-check")] });
  writeFileSync(path, JSON.stringify(mixed));
  assert.equal(run("uninstall").status, 0);
  const left = JSON.parse(readFileSync(path, "utf8"));
  assert.deepEqual(kept(left), users);
  assert.deepEqual(Object.values(left.hooks).flat().flatMap((group) => group.hooks), users, "nothing managed is left behind");
});

test("repair removes retired Git guards on all platforms while preserving mixed user hooks", () => {
  const root = fixtureTemp("agent-workflow-retire-git-policy-");
  const state = join(root, "state");
  const claudeTarget = join(root, "claude");
  const codexTarget = join(root, "codex");
  const geminiTarget = join(root, "gemini");
  const targets = ["--claude-target", claudeTarget, "--codex-target", codexTarget, "--antigravity-target", geminiTarget];
  const run = (action) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", action, "--non-interactive", "--state-root", state, ...targets], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  assert.equal(run("install").status, 0);
  const user = { type: "command", command: "echo user-git-policy" };
  for (const [platform, path] of [["Claude", join(claudeTarget, "settings.json")], ["Codex", join(codexTarget, "hooks.json")]]) {
    const current = JSON.parse(readFileSync(path, "utf8"));
    current.hooks.PreToolUse = [{
      matcher: "*", hooks: [
        { type: "command", command: `node "${join(state, "runtime", "agent-workflow-hook.mjs")}" git-guard --platform ${platform}` },
        { type: "command", command: `"python.exe" -X utf8 -u "${join(state, "runtime", "agent_workflow.py")}" role-guard --platform ${platform}` },
        { type: "command", command: `node "${join(state, "runtime", "agent-workflow-hook.mjs")}" locale-reminder --platform ${platform}` },
        user
      ]
    }];
    writeFileSync(path, JSON.stringify(current));
  }
  const antigravityPath = join(geminiTarget, "config", "hooks.json");
  const current = JSON.parse(readFileSync(antigravityPath, "utf8"));
  current["agent-workflow-git-guard"] = { PreToolUse: [{ matcher: "*", hooks: [{ type: "command", command: "legacy git-guard" }] }] };
  current["user-git-policy"] = { PreToolUse: [{ matcher: "*", hooks: [user] }] };
  writeFileSync(antigravityPath, JSON.stringify(current));
  for (let attempt = 0; attempt < 2; attempt++) {
    const repaired = run("repair");
    assert.equal(repaired.status, 0, repaired.stderr || repaired.stdout);
    for (const path of [join(claudeTarget, "settings.json"), join(codexTarget, "hooks.json"), antigravityPath]) {
      const body = readFileSync(path, "utf8");
      assert.doesNotMatch(body, /git-guard|locale-context|memory-context|commit-context/, path);
      assert.match(body, /user-git-policy/, path);
      assert.match(body, /session-start/, path);
      if (!path.includes("hooks.json") || path.includes("codex")) assert.match(body, /prompt-context/, path);
      const parsed = JSON.parse(body);
      const groups = parsed.hooks?.PreToolUse || parsed["user-git-policy"].PreToolUse;
      // The guard registered by this install sits beside the user's own group, once however often it repairs.
      const own = groups.filter((group) => JSON.stringify(group).includes("review-guard"));
      assert.deepEqual(groups.filter((group) => !own.includes(group)), [{ matcher: "*", hooks: [user] }]);
      assert.equal(own.length, parsed.hooks ? 1 : 0, path);
    }
  }
});

test("install keeps clean-comments out of runtime hooks while retaining locale lint", () => {
  const root = fixtureTemp("agent-workflow-clean-comments-");
  const state = join(root, "state");
  const claudeTarget = join(root, "claude");
  const targets = ["--claude-target", claudeTarget, "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  assert.equal(run(["install", "--non-interactive", "--state-root", state, ...targets]).status, 0);
  assert.equal(run(["repair", "--non-interactive", "--state-root", state, ...targets]).status, 0);
  const hooks = JSON.parse(readFileSync(join(claudeTarget, "settings.json"), "utf8")).hooks;
  const stop = JSON.stringify(hooks.Stop || []);
  const preToolUse = JSON.stringify(hooks.PreToolUse || []);
  assert.doesNotMatch(stop, /locale-lint/, "no after-reply lint is installed");
  assert.equal(commandLines(hooks.UserPromptSubmit).filter((line) => /prompt-context --platform Claude/.test(line)).length, 1, "prompt-context UserPromptSubmit hook must not duplicate across repairs");
  assert.doesNotMatch(stop, /\[agent-workflow managed: clean-comments\]|clean-comments\/SKILL\.md|\"type\":\"agent\"/);
  assert.doesNotMatch(preToolUse, /\[agent-workflow managed: clean-comments\]|clean-comments\/SKILL\.md|Edit\|Write/, "clean-comments must not run on every Edit/Write");
});

test("repair preserves a platform's own Stop hook beside the single stop-check", () => {
  const root = fixtureTemp("agent-workflow-stop-merge-");
  const state = join(root, "state");
  const claudeTarget = join(root, "claude");
  const targets = ["--claude-target", claudeTarget, "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  assert.equal(run(["install", "--non-interactive", "--state-root", state, ...targets]).status, 0);
  const settingsPath = join(claudeTarget, "settings.json");
  const settings = JSON.parse(readFileSync(settingsPath, "utf8"));
  settings.hooks.Stop = [...(settings.hooks.Stop || []), { hooks: [{ type: "agent", prompt: "user's own stop hook" }] }];
  writeFileSync(settingsPath, JSON.stringify(settings, null, 2));
  assert.equal(run(["repair", "--non-interactive", "--state-root", state, ...targets]).status, 0);
  const stopGroups = JSON.parse(readFileSync(settingsPath, "utf8")).hooks.Stop;
  const stopHooks = JSON.stringify(stopGroups);
  assert.match(stopHooks, /user's own stop hook/);
  assert.equal(commandLines(stopGroups).filter((line) => /stop-check --platform Claude/.test(line)).length, 1);
  assert.doesNotMatch(stopHooks, /locale-lint/, "no after-reply lint is installed");
});

test("repair sweeps retired Antigravity lifecycle hooks and keeps the user's own", () => {
  const root = fixtureTemp("agent-workflow-antigravity-sweep-");
  const state = join(root, "state");
  const antigravityTarget = join(root, "gemini");
  const targets = ["--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", antigravityTarget];
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  assert.equal(run(["install", "--non-interactive", "--state-root", state, ...targets]).status, 0);
  const hooksPath = join(antigravityTarget, "config", "hooks.json");
  // An install from a build that still targeted SessionStart/SessionEnd — events Antigravity no
  // longer supports. Repair has to sweep them without a dedicated migration, and without touching
  // whatever the user configured themselves.
  writeFileSync(hooksPath, JSON.stringify({
    "agent-workflow-memory-context": { SessionStart: [{ matcher: "*", hooks: [{ type: "command", command: "legacy memory-context" }] }] },
    "agent-workflow-git-guard": { SessionEnd: [{ matcher: "*", hooks: [{ type: "command", command: "legacy skill-guard --event SessionEnd" }] }] },
    "user-own-hook": { Stop: [{ matcher: "*", hooks: [{ type: "command", command: "user's own stop hook" }] }] }
  }, null, 2));
  assert.equal(run(["repair", "--non-interactive", "--state-root", state, ...targets]).status, 0);
  const repaired = JSON.parse(readFileSync(hooksPath, "utf8"));
  const managed = Object.fromEntries(Object.entries(repaired).filter(([name]) => name.startsWith("agent-workflow-")));
  for (const definition of Object.values(managed)) {
    assert.equal(definition.SessionEnd, undefined, "Antigravity must not declare SessionEnd");
  }
  assert.equal(repaired["agent-workflow-memory-context"], undefined, "legacy separate memory-context hook is swept");
  assert.equal(repaired["agent-workflow-locale-context"], undefined, "legacy separate locale-context hook is swept");
  assert.ok(repaired["agent-workflow-session-start"].SessionStart, "repair must install the consolidated SessionStart hook");
  assert.equal(repaired["agent-workflow-session-start"].SessionStart[0].type, "command", "SessionStart handler must use the flat command shape");
  assert.match(JSON.stringify(repaired["user-own-hook"]), /user's own stop hook/);
});

test("only the five Agentic SDLC skills and the Claude-only model-upgrade are optional", () => {
  const skills = JSON.parse(readFileSync("adapters/managed-manifest.json", "utf8")).skills;
  assert.deepEqual(Object.keys(skills).filter(name => !skills[name].required).sort(), ["design-management", "knowledge-management", "model-upgrade", "project-management", "project-planning", "task-execution"]);
  assert.equal(skills["git-commit"].required, true);
});

test("choosing model-upgrade adds it to Claude alone, and a repair keeps it and the user's record", () => {
  const { root, run } = delegationFixture();
  const installed = run("install", "All", ["--skills", "model-upgrade"]);
  assert.equal(installed.status, 0, installed.stderr);
  const claudeSkill = join(root, "claude", "skills", "model-upgrade");
  const record = join(root, "claude", "backups", "model-upgrade", "log.md");
  mkdirSync(join(root, "claude", "backups", "model-upgrade"), { recursive: true });
  writeFileSync(record, "user record");

  const repaired = run("repair");
  assert.equal(repaired.status, 0, repaired.stderr);
  // The repo is public and the record describes one person's settings, so it never ships with the skill.
  assert.deepEqual(readdirSync(claudeSkill), ["SKILL.md"]);
  assert.equal(readFileSync(record, "utf8"), "user record");
  assert.equal(existsSync(join(root, "codex", "skills", "model-upgrade")), false);
  assert.equal(existsSync(join(root, "gemini", "config", "skills", "model-upgrade")), false);
  for (const name of sdlcSkills) assert.equal(existsSync(join(root, "claude", "skills", name)), false, name);
  assert.equal(run("verify").status, 0);
});

test("a fresh non-interactive install with no --skills selects only required skills; --skills all selects every skill", () => {
  const root = fixtureTemp("agent-workflow-install-defaults-");
  const source = join(root, "source");
  packageCopy(source, ["git-commit"]);
  const targets = ["--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  const run = (args) => spawnSync(process.execPath, [join(source, "dist", "agent-workflow.mjs"), ...args], { cwd: source, encoding: "utf8", env: isolatedHome(root) });
  const manifest = JSON.parse(readFileSync(join(source, "adapters", "managed-manifest.json"), "utf8")).skills;
  const required = Object.entries(manifest).filter(([, meta]) => meta.required === true).map(([name]) => name).sort();
  const catalog = Object.keys(manifest).sort();
  assert.ok(catalog.length > required.length, "the copy needs at least one optional skill for this test to mean anything");

  const defaultInstall = run(["install", "--non-interactive", "--state-root", join(root, "state-default"), ...targets]);
  assert.equal(defaultInstall.status, 0, defaultInstall.stderr);
  assert.deepEqual(JSON.parse(defaultInstall.stdout).selected_skills, required);

  const allInstall = run(["install", "--non-interactive", "--skills", "all", "--state-root", join(root, "state-all"), "--claude-target", join(root, "claude2"), "--codex-target", join(root, "codex2"), "--antigravity-target", join(root, "gemini2")]);
  assert.equal(allInstall.status, 0, allInstall.stderr);
  assert.deepEqual(JSON.parse(allInstall.stdout).selected_skills, catalog);
});

test("a re-install with no --skills keeps the previous selection instead of dropping to required", () => {
  const root = fixtureTemp("agent-workflow-install-retention-");
  const state = join(root, "state");
  const targets = ["--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")];
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  const catalog = Object.keys(JSON.parse(readFileSync("adapters/managed-manifest.json", "utf8")).skills).sort();

  const first = run(["install", "--non-interactive", "--skills", "all", "--state-root", state, ...targets]);
  assert.equal(first.status, 0, first.stderr);
  assert.deepEqual(JSON.parse(first.stdout).selected_skills, catalog);

  const again = run(["install", "--non-interactive", "--state-root", state, ...targets]);
  assert.equal(again.status, 0, again.stderr);
  assert.deepEqual(JSON.parse(again.stdout).selected_skills, catalog);
});

test("the installed entrypoint drops repo-only lines and points .agents links at the canonical home copy", () => {
  const root = fixtureTemp("agent-workflow-entrypoint-");
  const sandbox = join(root, "source");
  mkdirSync(join(sandbox, "dist"), { recursive: true });
  for (const bundle of ["agent-workflow.mjs", "agent-workflow-hook.mjs"]) copyFileSync(join("dist", bundle), join(sandbox, "dist", bundle));
  for (const folder of ["adapters", ".agents"]) cpSync(folder, join(sandbox, folder), { recursive: true });
  writeFileSync(join(sandbox, "AGENTS.md"), [
    "# entry",
    "- shared rule → [workflow](.agents/skills/workflow/SKILL.md)",
    "- repository rule → [architecture](docs/architecture.md)<!-- repo-only -->",
    "- installed skill rule<!-- skill:workflow -->",
    "- absent skill rule<!-- skill:not-installed -->"
  ].join("\n"));
  const installed = spawnSync(process.execPath, [join(sandbox, "dist", "agent-workflow.mjs"), "install", "--non-interactive", "--target-agent", "All", "--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")], { cwd: sandbox, encoding: "utf8", env: isolatedHome(root) });
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  // Claude and Antigravity reference the canonical copy, so the filtered body reaches them through that file.
  const claudeEntry = readFileSync(join(root, "claude", "CLAUDE.md"), "utf8");
  assert.match(claudeEntry, /^@~\/\.agents\/AGENTS\.md$/m);
  assert.doesNotMatch(claudeEntry, /shared rule|repository rule|installed skill rule/);
  const geminiEntry = readFileSync(join(root, "gemini", "GEMINI.md"), "utf8");
  assert.match(geminiEntry, /^@\[AGENTS\.md\]\(\.\.\/home\/\.agents\/AGENTS\.md\)$/m);
  assert.doesNotMatch(geminiEntry, /shared rule|repository rule|installed skill rule/);
  {
    const entry = join(root, "home", ".agents", "AGENTS.md");
    const body = readFileSync(entry, "utf8");
    assert.match(body, /shared rule → \[workflow\]\(~\/\.agents\/skills\/workflow\/SKILL\.md\)/, entry);
    assert.doesNotMatch(body, /\]\(\.agents\//, `${entry} keeps a link that only resolves inside the repository`);
    assert.doesNotMatch(body, /repository rule|repo-only|docs\/architecture\.md/, entry);
    assert.match(body, /installed skill rule/, entry);
    assert.doesNotMatch(body, /absent skill rule/, entry);
  }
  // Codex has no import syntax, so its block names the canonical file instead of carrying the filtered body.
  const codexEntry = readFileSync(join(root, "codex", "AGENTS.md"), "utf8");
  assert.ok(codexEntry.includes(`\`${join(root, "home", ".agents", "AGENTS.md")}\``), "the Codex block points at the canonical copy");
  assert.doesNotMatch(codexEntry, /shared rule|repository rule|installed skill rule|absent skill rule/);
  assert.ok(existsSync(join(root, "home", ".agents", "skills", "workflow", "SKILL.md")), "the rewritten link names a file the install laid down");
});

test("doc-coauthoring is retired from the catalog", () => {
  const root = fixtureTemp("agent-workflow-retired-doc-coauthoring-");
  const run = (skills) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", "install", "--non-interactive", "--skills", skills, "--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini")], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  assert.match(run("doc-coauthoring").stderr, /unknown skill/);
  const installed = run("all");
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.equal(JSON.parse(installed.stdout).selected_skills.includes("doc-coauthoring"), false);
  assert.equal(existsSync(join(root, "home", ".agents", "skills", "doc-coauthoring")), false);
  assert.equal(existsSync(join(process.cwd(), ".agents", "skills", "doc-coauthoring")), false, "a retired skill has no source left in the repository");
});

// A sandbox copy of the repository is the install source, so a test can delete a skill file from
// the source after the first install without touching the real tree.
// Mark additional skills optional only in the sandbox.
function packageCopy(source, optionalSkills = []) {
  mkdirSync(join(source, "dist"), { recursive: true });
  for (const bundle of ["agent-workflow.mjs", "agent-workflow-hook.mjs"]) copyFileSync(join("dist", bundle), join(source, "dist", bundle));
  for (const folder of ["adapters", ".agents"]) cpSync(folder, join(source, folder), { recursive: true });
  copyFileSync("AGENTS.md", join(source, "AGENTS.md"));
  const manifestPath = join(source, "adapters", "managed-manifest.json");
  const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
  for (const name of optionalSkills) manifest.skills[name].required = false;
  writeFileSync(manifestPath, JSON.stringify(manifest, null, 2));
}

function staleCanonicalFixture(label, { skillName = "workflow", relativePath = ["references", "stale.md"], target = "All", installArgs = [], optionalSkills = [] } = {}) {
  const root = fixtureTemp(`agent-workflow-stale-canonical-${label}-`);
  const source = join(root, "source");
  packageCopy(source, optionalSkills);
  const sourceStale = join(source, ".agents", "skills", skillName, ...relativePath);
  mkdirSync(join(sourceStale, ".."), { recursive: true });
  writeFileSync(sourceStale, "reference removed from the source later\n");
  const run = (action, extra = [], agent = target) => spawnSync(process.execPath, [join(source, "dist", "agent-workflow.mjs"), action, "--non-interactive", "--target-agent", agent, "--state-root", join(root, "state"), "--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", join(root, "gemini"), ...extra], { cwd: source, encoding: "utf8", env: isolatedHome(root) });
  const installed = run("install", installArgs);
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  const skill = join(root, "home", ".agents", "skills", skillName);
  const stale = join(skill, ...relativePath);
  const statePath = join(root, "state", "managed-runtime.json");
  const recorded = () => JSON.parse(readFileSync(statePath, "utf8")).files.some((record) => record.path === stale);
  assert.ok(existsSync(stale));
  assert.equal(recorded(), true);
  return { run, skill, stale, statePath, recorded, removeFromSource: () => rmSync(join(source, ".agents", "skills", skillName, relativePath[0]), { recursive: true }) };
}

test("a canonical skill file deleted from the source is removed with its record when unchanged", () => {
  const { run, skill, stale, recorded, removeFromSource } = staleCanonicalFixture("unchanged");
  removeFromSource();
  const installed = run("install");
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(join(skill, "references")), false, "the directory emptied by the removal goes with it");
  assert.ok(existsSync(join(skill, "SKILL.md")));
  assert.equal(recorded(), false);
  assert.ok(existsSync(join(JSON.parse(installed.stdout).skill_backup, "canonical", "workflow", "references", "stale.md")), "the removed content stays recoverable");
  assert.equal(run("verify").status, 0);
  const again = run("install");
  assert.equal(again.status, 0, again.stdout + again.stderr);
  assert.equal(JSON.parse(again.stdout).skill_backup, null, "the cleaned skill matches the source, so a repeat install has nothing to back up");
});

test("removing a source-deleted canonical file stops at the first directory that still has content", () => {
  const { run, skill, stale, recorded, removeFromSource } = staleCanonicalFixture("nested", { relativePath: ["references", "deep", "stale.md"] });
  const notes = join(skill, "references", "notes.md");
  writeFileSync(notes, "user-owned notes");
  removeFromSource();
  const installed = run("install");
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.equal(existsSync(stale), false);
  assert.equal(existsSync(join(skill, "references", "deep")), false);
  assert.equal(readFileSync(notes, "utf8"), "user-owned notes");
  assert.ok(existsSync(join(skill, "SKILL.md")));
  assert.equal(recorded(), false);
  assert.equal(run("verify").status, 0);
});

test("a canonical skill that is not rewritten in this run keeps its source-deleted file and record", () => {
  const { run, stale, recorded, removeFromSource } = staleCanonicalFixture("not-rewritten", { skillName: "git-commit", target: "Claude", installArgs: ["--skills", "all"], optionalSkills: ["git-commit"] });
  removeFromSource();
  const installed = run("install", ["--skills", "workflow"], "Codex");
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.equal(JSON.parse(installed.stdout).selected_skills.includes("git-commit"), false);
  assert.ok(existsSync(stale));
  assert.equal(recorded(), true);
  assert.equal(run("verify").status, 0);
});

test("a user-edited canonical file deleted from the source is kept and no longer recorded", () => {
  const { run, stale, recorded, removeFromSource } = staleCanonicalFixture("edited");
  writeFileSync(stale, "user-owned modification");
  removeFromSource();
  const installed = run("install");
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.equal(readFileSync(stale, "utf8"), "user-owned modification");
  assert.equal(recorded(), false);
  assert.equal(run("verify").status, 0);
});

test("a record for a source-deleted canonical file that is already gone is dropped", () => {
  const { run, stale, recorded, removeFromSource } = staleCanonicalFixture("missing");
  rmSync(stale);
  assert.match(run("verify").stdout, /managed file is missing/);
  removeFromSource();
  const installed = run("install");
  assert.equal(installed.status, 0, installed.stdout + installed.stderr);
  assert.equal(recorded(), false);
  assert.equal(run("verify").status, 0);
});

test("a dry run leaves a source-deleted canonical file and the managed state untouched", () => {
  const { run, stale, statePath, removeFromSource } = staleCanonicalFixture("dry-run");
  removeFromSource();
  const before = readFileSync(statePath, "utf8");
  const planned = run("install", ["--dry-run"]);
  assert.equal(planned.status, 0, planned.stdout + planned.stderr);
  assert.ok(existsSync(stale));
  assert.equal(readFileSync(statePath, "utf8"), before);
});

test("Antigravity hook command assembly outputs clean node on Windows and avoids quote stripping", () => {
  const root = fixtureTemp("agent-workflow-antigravity-quotes-");
  const state = join(root, "state");
  const geminiTarget = join(root, "gemini");
  const targets = ["--claude-target", join(root, "claude"), "--codex-target", join(root, "codex"), "--antigravity-target", geminiTarget];
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  assert.equal(run(["install", "--non-interactive", "--state-root", state, ...targets]).status, 0);

  const hooksPath = join(geminiTarget, "config", "hooks.json");
  const config = JSON.parse(readFileSync(hooksPath, "utf8"));
  const startCmd = config["agent-workflow-session-start"].SessionStart[0].command;

  assert.match(startCmd, /^node\s+"/, "session-start hook must start with clean node invocation");
  assert.match(startCmd, /--platform Antigravity/);

  if (process.platform === "win32") {
    const result = spawnSync("cmd.exe", ["/c", startCmd], {
      windowsVerbatimArguments: true,
      encoding: "utf8",
      input: JSON.stringify({ invocationNum: 1 })
    });
    assert.equal(result.status, 0, `cmd /c execution failed: ${result.stderr || result.stdout}`);
  }
});

test("canonical shared entrypoint never inherits unmanaged content from platform destinations", () => {
  const root = fixtureTemp("agent-workflow-isolation-");
  const state = join(root, "state");
  const geminiTarget = join(root, "gemini");
  const claudeTarget = join(root, "claude");
  const codexTarget = join(root, "codex");
  mkdirSync(geminiTarget, { recursive: true });

  const geminiEntry = join(geminiTarget, "GEMINI.md");
  const antigravityCustomRule = "# Antigravity 派工與協同規則\n\n專屬 Gemini 協同規定。";
  writeFileSync(geminiEntry, antigravityCustomRule);

  const targets = ["--claude-target", claudeTarget, "--codex-target", codexTarget, "--antigravity-target", geminiTarget];
  const run = (args) => spawnSync(process.execPath, ["dist/agent-workflow.mjs", ...args], { cwd: process.cwd(), encoding: "utf8", env: isolatedHome(root) });
  assert.equal(run(["install", "--non-interactive", "--state-root", state, ...targets]).status, 0);

  const installedGemini = readFileSync(geminiEntry, "utf8");
  assert.match(installedGemini, /Antigravity 派工與協同規則/);
  assert.match(installedGemini, /agent-workflow v8 managed:start/);

  const canonicalEntry = join(root, "home", ".agents", "AGENTS.md");
  const installedCanonical = readFileSync(canonicalEntry, "utf8");
  assert.doesNotMatch(installedCanonical, /Antigravity 派工與協同規則/, "canonical ~/.agents/AGENTS.md must never contain Antigravity rules");
});

test("a reinstall keeps the hooks as they are when Node was only started through another casing of its path", { skip: process.platform !== "win32" && "only Windows paths ignore case" }, () => {
  const { root, run } = delegationFixture();
  const files = [join(root, "claude", "settings.json"), join(root, "codex", "hooks.json"), join(root, "gemini", "config", "hooks.json")];
  assert.equal(run("install").status, 0);
  const before = files.map((file) => readFileSync(file, "utf8"));
  for (const node of [process.execPath.toLowerCase(), process.execPath.toUpperCase()]) {
    const again = run("install", "All", [], undefined, node);
    assert.equal(again.status, 0, again.stderr);
    assert.deepEqual(JSON.parse(again.stdout).notices, [], node);
    assert.deepEqual(files.map((file) => readFileSync(file, "utf8")), before, node);
    assert.equal(run("verify").status, 0);
  }
});

test("a reinstall from another Node moves the hooks to it", () => {
  const { root, run } = delegationFixture();
  assert.equal(run("install").status, 0);
  const record = join(root, "state", "managed-runtime.json"); const hooks = join(root, "claude", "settings.json");
  const quoted = (path) => JSON.stringify(path).slice(1, -1);
  const old = join(root, "old-node", "node.exe");
  for (const file of [record, hooks]) writeFileSync(file, readFileSync(file, "utf8").replaceAll(quoted(process.execPath), quoted(old)));
  assert.equal(JSON.parse(readFileSync(record, "utf8")).node, old);
  assert.ok(readFileSync(hooks, "utf8").includes("old-node"));
  assert.equal(run("install").status, 0);
  assert.equal(JSON.parse(readFileSync(record, "utf8")).node, process.execPath);
  assert.ok(!readFileSync(hooks, "utf8").includes("old-node"));
  assert.equal(run("verify").status, 0);
});
