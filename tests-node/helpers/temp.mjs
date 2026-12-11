import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";

// Fixture directories live under the run's temporary root (scripts/run-tests.mjs) and are removed
// when the test file finishes, so a failing test does not leave them behind either.
const fixtures = [];

after(() => {
  const failures = [];
  for (const path of fixtures) {
    try { rmSync(path, { recursive: true, force: true }); } catch (error) { failures.push(`${path}: ${error.message}`); }
  }
  if (failures.length > 0) throw new Error(`Could not clean test fixtures:\n${failures.join("\n")}`);
});

export function fixtureTemp(prefix) {
  const parent = join(process.env.AGENT_WORKFLOW_TEST_STATE_ROOT || join(tmpdir(), "agent-workflow-test-state"), "fixtures");
  mkdirSync(parent, { recursive: true });
  const path = mkdtempSync(join(parent, prefix));
  fixtures.push(path);
  return path;
}
