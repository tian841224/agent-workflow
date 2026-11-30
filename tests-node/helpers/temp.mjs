import { tmpdir } from "node:os";
import { join } from "node:path";
import { after } from "node:test";
import { cleanupScratch, createScratch } from "../../dist/agent-workflow-scratch.mjs";

const fixtures = [];

after(() => {
  const failures = [];
  for (const { scope, prefix } of fixtures) {
    const result = cleanupScratch(scope);
    if (!result.deleted) failures.push(`${prefix} (${scope.temp}): ${result.error ?? "cleanup incomplete"}`);
  }
  if (failures.length > 0) throw new Error(`Could not clean test fixtures:\n${failures.join("\n")}`);
});

export function fixtureTemp(prefix) {
  const scope = createScratch({
    root: process.env.AGENT_WORKFLOW_TEST_STATE_ROOT || join(tmpdir(), "agent-workflow-test-state"),
    kind: "run",
    owner: prefix
  });
  fixtures.push({ scope, prefix });
  return scope.temp;
}
