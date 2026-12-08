import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";
import { sourceModule } from "./source-module.mjs";

const cli = join(process.cwd(), "dist", "agent-workflow.mjs");
const run = (args, options = {}) => spawnSync(process.execPath, [cli, ...args], { cwd: process.cwd(), encoding: "utf8", ...options });

function fixture(name, files) {
  const root = fixtureTemp(`agent-workflow-${name}-`);
  for (const [path, body] of Object.entries(files)) {
    const full = join(root, path);
    mkdirSync(full.replace(/[\\/][^\\/]+$/, ""), { recursive: true });
    writeFileSync(full, body);
  }
  return root;
}

const lookup = (root, paths) => JSON.parse(run(["project-doc", "--action", "Lookup", "--repo-root", root, "--paths", paths]).stdout);

// A flow-style covers list used to parse as empty, which never errors: the document simply stops
// matching every path and disappears from Lookup with nothing to notice it by.
test("covers is read from both the block and the flow YAML sequence styles", () => {
  const root = fixture("covers-styles", {
    "docs/modules/block.md": "---\ndoc_type: module\ncovers:\n  - src/block/\n  - \"src/quoted.ts\"\n---\n\n# block\n",
    "docs/modules/flow.md": "---\ndoc_type: module\ncovers: [\"src/flow/\", 'src/single.ts']\n---\n\n# flow\n"
  });

  const block = lookup(root, "src/block/thing.ts");
  assert.deepEqual(block.docs.map((doc) => doc.covers), [["src/block/", "src/quoted.ts"]]);
  assert.deepEqual(block.uncovered, []);

  const quoted = lookup(root, "src/quoted.ts");
  assert.deepEqual(quoted.uncovered, [], "a quoted block entry keeps its path once the quotes are stripped");

  const flow = lookup(root, "src/flow/thing.ts");
  assert.deepEqual(flow.docs.map((doc) => doc.covers), [["src/flow/", "src/single.ts"]]);
  assert.deepEqual(flow.uncovered, []);

  assert.deepEqual(lookup(root, "src/single.ts").uncovered, []);
});

test("an empty covers list leaves the document unmatched instead of failing", () => {
  const root = fixture("covers-empty", { "docs/modules/none.md": "---\ndoc_type: module\ncovers: []\n---\n\n# none\n" });
  const result = lookup(root, "src/anything.ts");
  assert.deepEqual(result.docs, []);
  assert.deepEqual(result.uncovered, ["src/anything.ts"]);
});

test("Lookup applies repository path case rules instead of lowercasing every platform", () => {
  const root = fixture("covers-case", {
    "docs/modules/case.md": "---\ndoc_type: module\ncovers: [src/Foo.ts]\n---\n\n# case\n"
  });
  const result = lookup(root, "src/foo.ts");
  if (process.platform === "win32") {
    assert.deepEqual(result.uncovered, []);
    assert.equal(result.docs[0].matched_by[0], "src/foo.ts");
  } else {
    assert.deepEqual(result.docs, []);
    assert.deepEqual(result.uncovered, ["src/foo.ts"]);
  }
});

// Need-driven doc types grow without bound, so returning the unmatched ones would make every
// Lookup cost scale with the size of docs/ rather than with the paths being changed.
test("Lookup returns matched docs and lazy overview candidates, not the whole docs tree", () => {
  const root = fixture("covers-scope", {
    "docs/architecture.md": "---\ndoc_type: architecture\ncovers: []\n---\n\n# arch\n",
    "docs/glossary.md": "---\ndoc_type: glossary\ncovers: []\n---\n\n# glossary\n",
    "docs/modules/hit.md": "---\ndoc_type: module\ncovers:\n  - src/hit/\n---\n\n# hit\n",
    "docs/modules/miss.md": "---\ndoc_type: module\ncovers:\n  - src/miss/\n---\n\n# miss\n",
    "docs/api/miss.md": "---\ndoc_type: api\ncovers:\n  - src/api/\n---\n\n# miss\n",
    "docs/decisions/miss.md": "---\ndoc_type: decision\ncovers:\n  - src/decided/\n---\n\n# miss\n"
  });

  const result = lookup(root, "src/hit/thing.ts");
  assert.deepEqual(result.docs.map((doc) => doc.doc_type).sort(), ["module"]);
  assert.deepEqual(result.overview_candidates.map((doc) => doc.doc_type).sort(), ["architecture", "glossary"]);
  assert.doesNotMatch(JSON.stringify(result), /digest|content_sha256|exploration profile/, "Lookup carries no read-tracking state");
});

test("Check rejects malformed module docs and accepts a complete one", () => {
  const root = fixture("check-structure", {
    "docs/modules/bad.md": "---\ndoc_type: module\ncovers: []\n---\n\n# bad\n",
    "docs/modules/good.md": "---\ndoc_type: module\ncovers:\n  - src/good/\n---\n\n# good\n\n## Responsibility\n\nDoes one thing.\n\n## Entrypoints\n\nCLI.\n\n## Flow\n\nA > B.\n\n## Shared state\n\nnone.\n\n## Invariants and gotchas\n\nnone.\n\n## Unverified\n\nnone.\n"
  });
  const bad = run(["project-doc", "--action", "Check", "--repo-root", root, "--doc", "docs/modules/bad.md"]);
  assert.notEqual(bad.status, 0);
  assert.match(JSON.parse(bad.stdout)[0].issues.join(";"), /require a non-empty covers|missing required section/);
  const good = run(["project-doc", "--action", "Check", "--repo-root", root, "--doc", "docs/modules/good.md"]);
  assert.equal(good.status, 0, good.stdout || good.stderr);
  assert.deepEqual(JSON.parse(good.stdout)[0].issues, []);
});

test("Check rejects a document outside the configured doc-root", () => {
  const root = fixture("check-boundary", { "outside.md": "---\ndoc_type: module\ncovers: [src/]\n---\n\n# outside\n" });
  const result = run(["project-doc", "--action", "Check", "--repo-root", root, "--doc", "outside.md"]);
  assert.notEqual(result.status, 0);
  assert.match(JSON.parse(result.stdout)[0].issues[0], /outside the configured doc-root/);
});

test("Check rejects duplicate singleton overview documents", () => {
  const root = fixture("check-duplicate-overview", {
    "docs/architecture.md": "---\ndoc_type: architecture\ncovers: []\n---\n\n# architecture\n",
    "docs/extra.md": "---\ndoc_type: architecture\ncovers: []\n---\n\n# duplicate\n"
  });
  const result = run(["project-doc", "--action", "Check", "--repo-root", root, "--doc", "docs/architecture.md"]);
  assert.notEqual(result.status, 0);
  assert.match(JSON.parse(result.stdout)[0].issues.join(";"), /duplicate singleton/);
});

const check = (root, doc) => { const result = run(["project-doc", "--action", "Check", "--repo-root", root, "--doc", doc]); return { status: result.status, issues: JSON.parse(result.stdout)[0].issues }; };

test("Check knows the six v8 doc types: architecture needs no section, a flow's Business rules is optional", () => {
  const flow = "---\ndoc_type: flow\ncovers: [src/checkout/]\n---\n\n# checkout\n\n## Trigger\n\nPOST.\n\n## Steps\n\nA > B.\n\n## Failure modes\n\nnone.\n\n## Unverified\n\nnone.\n";
  const root = fixture("check-v8-types", {
    "docs/architecture.md": "---\ndoc_type: architecture\n---\n\n# Architecture\n\nFree-form overview.\n",
    "docs/flows/checkout.md": flow,
    "docs/flows/refund.md": flow.replace("## Unverified", "## Business rules\n\n- amount > 0 → refund\n\n## Unverified"),
    "docs/flows/broken.md": flow.replace("## Steps\n\nA > B.\n\n", ""),
    "docs/structure.md": "---\ndoc_type: structure\n---\n\n# retired\n",
    "docs/dataflow.md": "---\ndoc_type: dataflow\n---\n\n# retired\n"
  });
  assert.deepEqual(check(root, "docs/architecture.md"), { status: 0, issues: [] });
  assert.deepEqual(check(root, "docs/flows/checkout.md"), { status: 0, issues: [] });
  assert.deepEqual(check(root, "docs/flows/refund.md"), { status: 0, issues: [] });
  assert.deepEqual(check(root, "docs/flows/broken.md").issues, ["missing required section: ## steps"]);
  for (const retired of ["docs/structure.md", "docs/dataflow.md"]) {
    assert.match(check(root, retired).issues.join(";"), /doc_type must be one of: architecture, flow, module, api, decision, glossary$/);
  }
});

test("project-doc has no Remember action and no --task-path option", () => {
  const root = fixture("no-remember", { "docs/architecture.md": "---\ndoc_type: architecture\n---\n" });
  const remember = run(["project-doc", "--action", "Remember", "--repo-root", root, "--paths", "docs/architecture.md"]);
  assert.notEqual(remember.status, 0);
  assert.match(remember.stderr, /unsupported project-doc action: Remember/);
  const taskPath = run(["project-doc", "--action", "Lookup", "--repo-root", root, "--task-path", root, "--paths", "src/a.ts"]);
  assert.equal(taskPath.status, 2);
  assert.match(taskPath.stderr, /Unknown option\(s\) for project-doc: --task-path/);
});

const unindexedFiles = {
  "docs/design/03-party.md": "# 03 Party\n\n概述\nOwner of internal/party/ package.\n",
  "docs/notes.md": "# Notes\n\nunrelated\n"
};

test("Lookup lists unindexed project documents that mention the changed path or its directory", () => {
  const root = fixture("unindexed-path", unindexedFiles);
  assert.deepEqual(lookup(root, "internal/party/service.go").related_unindexed, [
    { path: "docs/design/03-party.md", title: "03 Party", matched: "Owner of internal/party/ package.", matched_by: "internal/party/" }
  ]);
});

test("Lookup ranks a directory-name hit in a README after a directory-path hit, on word boundaries only", () => {
  const root = fixture("unindexed-name", {
    ...unindexedFiles,
    "README.md": "# Project\n\n  The party module handles events.  \n",
    "pkg/README.md": "# Pkg\n\nSee partygoer for guests.\n",
    "node_modules/dep/README.md": "# Dep\n\nparty\n",
    "docs/modules/indexed.md": "---\ndoc_type: module\ncovers:\n  - internal/party/\n---\n\n# Indexed\n\ninternal/party/\n"
  });
  assert.deepEqual(lookup(root, "internal/party/service.go").related_unindexed, [
    { path: "docs/design/03-party.md", title: "03 Party", matched: "Owner of internal/party/ package.", matched_by: "internal/party/" },
    { path: "README.md", title: "Project", matched: "The party module handles events.", matched_by: "party" }
  ]);
});

test("Lookup ignores generic directory names", () => {
  const root = fixture("unindexed-generic", { "README.md": "# Project\n\nsource lives in src and lib; internal and cmd and test.\n" });
  assert.deepEqual(lookup(root, "src/a.go,lib/b.go,internal/c.go,cmd/d.go,test/e.go").related_unindexed, []);
});

test("Lookup caps related_unindexed at 20 and reports how many were left out", () => {
  const files = {};
  for (let index = 10; index < 35; index += 1) files[`docs/design/${index}.md`] = `# Doc ${index}\n\ninternal/party/\n`;
  const result = lookup(fixture("unindexed-cap", files), "internal/party/service.go");
  assert.equal(result.related_unindexed.length, 20);
  assert.equal(result.related_unindexed_truncated, 5);
  assert.equal(result.related_unindexed[0].path, "docs/design/10.md");
});

test("Lookup omits related_unindexed_truncated when nothing was cut", () => {
  const result = lookup(fixture("unindexed-nocut", unindexedFiles), "internal/party/service.go");
  assert.equal("related_unindexed_truncated" in result, false);
});

test("the repository walk stops at the visit limit and says the result is incomplete", async () => {
  const { relatedUnindexed } = await sourceModule("src/doc-index.ts");
  const files = { "docs/a.md": "# A\n\ninternal/party/\n" };
  for (let index = 0; index < 10; index += 1) files[`pkg${index}/README.md`] = "# Pkg\n\ninternal/party/\n";
  const root = fixture("unindexed-limit", files);
  const limited = relatedUnindexed(root, "docs", ["internal/party/x.go"], 5);
  assert.equal(limited.related_unindexed_incomplete, true);
  assert.equal(limited.related_unindexed[0].path, "docs/a.md", "docs/ is walked before the rest of the repository");
  assert.ok(limited.related_unindexed.length < 11);
  const full = relatedUnindexed(root, "docs", ["internal/party/x.go"]);
  assert.equal(full.related_unindexed.length, 11);
  assert.equal("related_unindexed_incomplete" in full, false);
});

const partyPaths = "internal/party/service.go";

test("Lookup ranks a full-path hit before a directory-path hit before a name hit", () => {
  const root = fixture("unindexed-tiers", {
    "docs/a-name.md": "# Name\n\nthe party\n",
    "docs/b-dir.md": "# Dir\n\nlives in internal/party/\n",
    "docs/c-full.md": "# Full\n\nsee internal/party/service.go for details\n"
  });
  assert.deepEqual(lookup(root, partyPaths).related_unindexed.map((doc) => [doc.path, doc.matched_by]), [
    ["docs/c-full.md", "internal/party/service.go"],
    ["docs/b-dir.md", "internal/party/"],
    ["docs/a-name.md", "party"]
  ]);
});

test("Lookup skips directory names shorter than 4 characters and common names such as services", () => {
  const root = fixture("unindexed-short", { "docs/a.md": "# A\n\nabc and services and handlers\n" });
  assert.deepEqual(lookup(root, "xyz/abc/x.go,xyz/services/y.go,xyz/handlers/z.go").related_unindexed, []);
});

test("Lookup does not use a root-level file name as a key", () => {
  const root = fixture("unindexed-rootfile", { "docs/a.md": "# A\n\nedit package.json by hand\n" });
  assert.deepEqual(lookup(root, "package.json").related_unindexed, []);
});

test("Lookup skips documents over 256 KiB", () => {
  const root = fixture("unindexed-big", { "docs/big.md": `# Big\n\ninternal/party/\n${"x".repeat(300 * 1024)}\n`, "docs/small.md": "# Small\n\ninternal/party/\n" });
  assert.deepEqual(lookup(root, partyPaths).related_unindexed.map((doc) => doc.path), ["docs/small.md"]);
});

test("Lookup escapes regular expression characters in paths", () => {
  const root = fixture("unindexed-regex", {
    "docs/hit.md": "# Hit\n\nsee src/weird[1]/ here\n",
    "docs/miss.md": "# Miss\n\nsee src/weird1/ and src/weirdd/ here\n"
  });
  assert.deepEqual(lookup(root, "src/weird[1]/x.go").related_unindexed.map((doc) => [doc.path, doc.matched_by]), [["docs/hit.md", "src/weird[1]/"]]);
});

test("Lookup treats a directory path as the directory itself, not as a file inside its parent", () => {
  const files = { "docs/a.md": "# A\n\nsee services/billing/ handlers\n", "docs/b.md": "# B\n\nthe services layer\n", "docs/c.md": "# C\n\nbilling rules\n", "services/billing/x.go": "package billing\n" };
  for (const path of ["services/billing/", "services/billing"]) {
    const result = lookup(fixture("unindexed-dir", files), path);
    assert.deepEqual(result.related_unindexed.map((doc) => [doc.path, doc.matched_by]), [["docs/a.md", "services/billing/"], ["docs/c.md", "billing"]], path);
  }
});

test("Lookup takes the first heading outside code fences as the title and shortens a long one", () => {
  const root = fixture("unindexed-title", {
    "docs/a.md": "```\n# shell comment\n```\n# Real Title\n\ninternal/party/\n",
    "docs/b.md": `# ${"T".repeat(300)}\n\ninternal/party/\n`
  });
  const [first, second] = lookup(root, partyPaths).related_unindexed;
  assert.equal(first.title, "Real Title");
  assert.equal(second.title, `${"T".repeat(120)}…`);
});

test("Lookup finds documents when the doc root is spelled with a slash or a dot", () => {
  const root = fixture("unindexed-docroot", { "docs/a.md": "# A\n\ninternal/party/\n" });
  for (const docRoot of ["docs/", "./docs"]) {
    const result = JSON.parse(run(["project-doc", "--action", "Lookup", "--repo-root", root, "--doc-root", docRoot, "--paths", partyPaths]).stdout);
    assert.deepEqual(result.related_unindexed.map((doc) => doc.path), ["docs/a.md"], docRoot);
  }
});

test("the doc root is walked once: docs/ entries do not count twice against the visit limit", async () => {
  const { relatedUnindexed } = await sourceModule("src/doc-index.ts");
  const root = fixture("unindexed-once", { "docs/a.md": "# A\n\ninternal/party/\n", "docs/b.md": "# B\n", "docs/c.md": "# C\n", "README.md": "# R\n\ninternal/party/\n" });
  const result = relatedUnindexed(root, "docs", [partyPaths], 4);
  assert.equal("related_unindexed_incomplete" in result, false);
  assert.deepEqual(result.related_unindexed.map((doc) => doc.path), ["docs/a.md", "README.md"]);
});

test("Lookup takes at most 200 request paths and says the result is incomplete past that", async () => {
  const { relatedUnindexed } = await sourceModule("src/doc-index.ts");
  const root = fixture("unindexed-keys", { "docs/a.md": "# A\n\nsee pkg/zzzz199/ and pkg/zzzz200/\n" });
  const paths = Array.from({ length: 201 }, (_, index) => `pkg/zzzz${index}/x.go`);
  const result = relatedUnindexed(root, "docs", paths);
  assert.equal(result.related_unindexed_incomplete, true);
  assert.equal(result.related_unindexed[0].matched_by, "pkg/zzzz199/");
  assert.equal("related_unindexed_incomplete" in relatedUnindexed(root, "docs", paths.slice(0, 200)), false);
});
