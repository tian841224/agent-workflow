import assert from "node:assert/strict";
import { test } from "node:test";
import { sourceModule } from "./source-module.mjs";

const { ciOnlyFiles } = await sourceModule("src/test-plan.ts");

test("CI configuration files among the changes are listed, sorted, whatever else changed", () => {
  assert.deepEqual(ciOnlyFiles(["src/app.ts", "Makefile", ".github/workflows/ci.yml", ".gitlab-ci.yml", "deploy/Jenkinsfile", "docs/ci.md"]), [".github/workflows/ci.yml", ".gitlab-ci.yml", "deploy/Jenkinsfile"]);
  assert.deepEqual(ciOnlyFiles(["src/app.ts"]), []);
});

test("test files are told from product files by their name or directory", async () => {
  const { isTestFile } = await sourceModule("src/test-plan.ts");
  for (const path of ["pkg/order_test.go", "src/app.test.ts", "src/app.spec.jsx", "web/login.test.mjs", "app/test_views.py", "app/views_test.py", "conftest.py", "tests/helpers/data.js", "tests-node/a.mjs", "src/__tests__/a.ts", "pkg/testdata/in.json", "src/test/java/com/x/Helper.java", "Shop/OrderTests.cs", "spec/models/user_spec.rb", "e2e/login.ts"]) assert.equal(isTestFile(path), true, path);
  for (const path of ["src/app.ts", "src/latest.go", "src/contest.php", "src/Latest.java", "src/test-drive/book.ts", "src/testing.py", "api/spec/openapi.json", "src/attestation.go", "pkg/order_tester.go"]) assert.equal(isTestFile(path), false, path);
});
