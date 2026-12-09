import { realpathSync } from "node:fs";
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
    // 與 scripts/run-tests.mjs 相同：scratch 拒絕含 symlink 的路徑，macOS 的 tmpdir() 需先取 realpath；用 native 版本才會展開 Windows 的 8.3 短檔名。
    root: process.env.AGENT_WORKFLOW_TEST_STATE_ROOT || join(realpathSync.native(tmpdir()), "agent-workflow-test-state"),
    kind: "run",
    owner: prefix
  });
  fixtures.push({ scope, prefix });
  return scope.temp;
}
