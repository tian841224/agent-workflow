import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";

const read = (...parts) => readFileSync(join(process.cwd(), ...parts), "utf8");

// The supported Node floor is stated in three places that must agree: what npm enforces, what esbuild compiles for,
// and what CI runs. One drifting leaves the package claiming a version it is not built or tested for.
test("the supported Node version is 22 in engines, the build target and every CI job", () => {
  const manifest = JSON.parse(read("package.json"));
  assert.equal(manifest.engines.node, ">=22");
  for (const script of ["build:cli", "build:hook"]) assert.match(manifest.scripts[script], /--target=node22\b/, script);
  const lock = JSON.parse(read("package-lock.json"));
  assert.equal(lock.packages[""].engines.node, ">=22");
  const ci = read(".github", "workflows", "ci.yml");
  assert.match(ci, /node-version: \[22\]/);
  assert.match(ci, /node-version: 22\b/);
  assert.doesNotMatch(ci, /node-version: (\[[^\]]*\b20\b|20\b)/);
});
