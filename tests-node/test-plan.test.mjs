import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceModule } from "./source-module.mjs";

const { ciOnlyFiles } = await sourceModule("src/test-plan.ts");

test("CI configuration files among the changes are listed, sorted, whatever else changed", () => {
  assert.deepEqual(ciOnlyFiles(["src/app.ts", "Makefile", ".github/workflows/ci.yml", ".gitlab-ci.yml", "deploy/Jenkinsfile", "docs/ci.md"]), [".github/workflows/ci.yml", ".gitlab-ci.yml", "deploy/Jenkinsfile"]);
  assert.deepEqual(ciOnlyFiles(["src/app.ts"]), []);
});
