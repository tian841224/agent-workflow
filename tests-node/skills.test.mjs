import assert from "node:assert/strict";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

// v5 shipped a managed file that the installer's hard-coded list never learned about: the repo
// looked correct while a fresh install came out missing it. This keeps the catalog and the on-disk
// skill directories a strict parity set in both directions.
test("managed-manifest catalog and .agents/skills stay a parity set in both directions", () => {
  const manifest = JSON.parse(readFileSync(join(process.cwd(), "adapters", "managed-manifest.json"), "utf8"));
  const catalog = manifest.skills;
  const unmanaged = new Set(manifest.unmanaged_skills || []);

  for (const [name, meta] of Object.entries(catalog)) {
    assert.equal(typeof meta.required, "boolean", `${name} must declare required`);
    assert.ok(existsSync(join(process.cwd(), ".agents", "skills", name, "SKILL.md")), `manifest lists ${name} but .agents/skills/${name}/SKILL.md is missing`);
  }

  const onDisk = readdirSync(join(process.cwd(), ".agents", "skills"), { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(process.cwd(), ".agents", "skills", entry.name, "SKILL.md")))
    .map((entry) => entry.name);
  for (const name of onDisk) {
    assert.ok(catalog[name] || unmanaged.has(name), `.agents/skills/${name} is neither in the manifest catalog nor listed in unmanaged_skills`);
  }
  for (const name of unmanaged) {
    assert.equal(catalog[name], undefined, `${name} is listed both as unmanaged and in the catalog`);
    assert.ok(onDisk.includes(name), `unmanaged_skills lists ${name} but no such skill directory exists`);
  }
});


// v8 consolidated the skills; a retired name left in the catalog would install a second, outdated
// copy beside the skill that replaced it.
test("the v8 catalog includes the project lifecycle, retires merged skills and matches each SKILL.md", () => {
  const root = process.cwd();
  const manifest = JSON.parse(readFileSync(join(root, "adapters", "managed-manifest.json"), "utf8"));
  assert.equal(manifest.schema_version, 8);
  assert.deepEqual(Object.keys(manifest.skills).sort(), [
    "architecture", "clean-comments", "design-management", "diagnosing-bugs",
    "git-commit", "knowledge-management", "learn", "localization-tw", "model-upgrade", "project-bootstrap", "project-docs",
    "project-management", "project-planning", "refactor-sweep", "spec", "task-execution", "testing", "workflow"
  ]);
  for (const retired of ["planning", "implementation-spec", "codebase-design", "architecture-review", "tdd", "root-cause", "operational-verification", "task-retrospective", "delegation", "fix-convergence"]) {
    assert.ok(manifest.retired_skills.includes(retired), retired);
    assert.equal(existsSync(join(root, ".agents", "skills", retired)), false, retired);
  }
  assert.deepEqual(manifest.unmanaged_skills, ["writing-for-agents"]);
  assert.equal(manifest.canonical, undefined, "templates/ is gone");
  assert.doesNotMatch(JSON.stringify(manifest.runtime), /schemas/);
  for (const [name, meta] of Object.entries(manifest.skills)) {
    const description = readFileSync(join(root, ".agents", "skills", name, "SKILL.md"), "utf8").match(/^description:\s*"(.*)"\s*$/m)[1];
    assert.equal(meta.description, description, name);
  }
});
