import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fixtureTemp } from "./helpers/temp.mjs";
import { recordPaths, sandbox } from "./helpers/worktree.mjs";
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
    ".worktrees/other/README.md": "# Other branch\n\ninternal/party/service.go\n",
    "docs/modules/indexed.md": "---\ndoc_type: module\ncovers:\n  - internal/party/\n---\n\n# Indexed\n\ninternal/party/\n"
  });
  assert.deepEqual(lookup(root, "internal/party/service.go").related_unindexed, [
    { path: "docs/design/03-party.md", title: "03 Party", matched: "Owner of internal/party/ package.", matched_by: "internal/party/" },
    { path: "README.md", title: "Project", matched: "The party module handles events.", matched_by: "party" }
  ]);
});

test("Lookup skips the documents of another Claude worktree, told by its .git file, and nothing else that looks like one", () => {
  const mention = (title) => `# ${title}\n\ninternal/party/service.go\n`;
  const root = fixture("unindexed-claude-worktrees", {
    "internal/party/service.go": "package party\n",
    ".claude/README.md": mention("Settings"),
    ".claude/worktrees/feature/.git": "gitdir: /repo/.git/worktrees/feature\n",
    ".claude/worktrees/feature/README.md": mention("Other branch"),
    ".claude/worktrees/feature/pkg/README.md": mention("Other branch package"),
    ".claude/worktrees/notes/README.md": mention("Notes"),
    ".claude/worktrees/clone/.git/HEAD": "ref: refs/heads/main\n",
    ".claude/worktrees/clone/README.md": mention("Clone"),
    "tools/worktrees/feature/.git": "gitdir: /repo/.git/worktrees/feature\n",
    "tools/worktrees/feature/README.md": mention("Tool")
  });
  const found = (at) => lookup(at, "internal/party/service.go").related_unindexed.map((doc) => doc.path).sort();
  assert.deepEqual(found(root), [".claude/README.md", ".claude/worktrees/clone/README.md", ".claude/worktrees/notes/README.md", "tools/worktrees/feature/README.md"]);
  assert.deepEqual(found(join(root, ".claude", "worktrees", "feature")), ["README.md", "pkg/README.md"], "a worktree still finds its own documents");
});

test("Lookup searches a directory whose .git is a link, which is not how a worktree is marked", { skip: process.platform === "win32" }, () => {
  const root = fixture("unindexed-git-link", {
    "internal/party/service.go": "package party\n",
    "marker": "gitdir: /repo/.git/worktrees/feature\n",
    ".claude/worktrees/linked/README.md": "# Linked\n\ninternal/party/service.go\n"
  });
  symlinkSync(join(root, "marker"), join(root, ".claude", "worktrees", "linked", ".git"));
  assert.deepEqual(lookup(root, "internal/party/service.go").related_unindexed.map((doc) => doc.path), [".claude/worktrees/linked/README.md"]);
});

test("Lookup ignores generic directory names", () => {
  const root = fixture("unindexed-generic", { "README.md": "# Project\n\nsource lives in src and lib; internal and cmd and test.\n" });
  assert.deepEqual(lookup(root, "src/a.go,lib/b.go,internal/c.go,cmd/d.go,test/e.go").related_unindexed, []);
});

test("Lookup leaves out a document marked status: historical even when it has no card", () => {
  const root = fixture("unindexed-historical", {
    "internal/party/service.go": "package party\n",
    "docs/plan.md": "---\nstatus: historical\n---\n# Old plan\n\nEdit internal/party/service.go first.\n",
    "docs/current.md": "# Current\n\nSee internal/party/service.go.\n"
  });
  assert.deepEqual(lookup(root, "internal/party/service.go").related_unindexed.map((doc) => doc.path), ["docs/current.md"]);
});

test("Lookup caps related_unindexed at 5 and reports how many were left out", () => {
  const files = {};
  for (let index = 10; index < 35; index += 1) files[`docs/design/${index}.md`] = `# Doc ${index}\n\ninternal/party/\n`;
  const result = lookup(fixture("unindexed-cap", files), "internal/party/service.go");
  assert.equal(result.related_unindexed.length, 5);
  assert.equal(result.related_unindexed_truncated, 20);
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
  assert.ok(limited.related_unindexed.length <= 5);
  const full = relatedUnindexed(root, "docs", ["internal/party/x.go"]);
  assert.equal(full.related_unindexed.length, 5);
  assert.equal(full.related_unindexed_truncated, 6);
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

test("Lookup treats a link to a directory as a file beside it, and does not follow it", () => {
  const root = fixture("unindexed-link", { "docs/a.md": "# A\n\nsee billing/current/ handlers\n", "docs/b.md": "# B\n\nthe billing layer\n", "docs/c.md": "# C\n\ncurrent rules\n", "billing/v2/x.go": "package billing\n" });
  symlinkSync(join(root, "billing", "v2"), join(root, "billing", "current"), process.platform === "win32" ? "junction" : "dir");
  assert.deepEqual(lookup(root, "billing/current").related_unindexed.map((doc) => [doc.path, doc.matched_by]), [["docs/a.md", "billing/current"], ["docs/b.md", "billing"]]);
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

// Document cards: `description` and `covers` in the frontmatter make a document findable; `doc_type`
// is optional and only opts the document in to the workflow's section format.
const PARTY_BODY = "# 03 Party\n\n概述\nOwner of internal/party/ package.\n";
const PARTY_CARD = "---\ndescription: 玩家組隊流程，改到 party 套件前先讀\ncovers:\n  - internal/party/\n---\n\n";
const SESSION_DOC = "---\ndoc_type: module\ncovers:\n  - internal/auth/\n  - internal/session/\n---\n\n# 02 — 身分與 Session\n\n內容\n";

test("a carded document moves from related_unindexed to docs and carries its description", () => {
  const plain = fixture("card-before", { "docs/design/03-party.md": PARTY_BODY });
  const before = lookup(plain, "internal/party/service.go");
  assert.deepEqual(before.docs, []);
  assert.deepEqual(before.related_unindexed.map((doc) => doc.path), ["docs/design/03-party.md"]);

  const carded = fixture("card-after", { "docs/design/03-party.md": PARTY_CARD + PARTY_BODY });
  const after = lookup(carded, "internal/party/service.go");
  assert.deepEqual(after.related_unindexed, []);
  assert.equal(after.docs.length, 1);
  assert.equal(after.docs[0].path, join(carded, "docs/design/03-party.md"));
  assert.equal(after.docs[0].description, "玩家組隊流程，改到 party 套件前先讀");
  assert.equal("doc_type" in after.docs[0], false, "a document without doc_type omits the key");
  assert.equal("description_missing" in after.docs[0], false);
  assert.deepEqual(after.uncovered, []);
});

test("a document whose frontmatter only has a description (Docusaurus or Jekyll style) is not a card and stays in related_unindexed", () => {
  const root = fixture("card-description-only", { "docs/design/03-party.md": `---\ndescription: 組隊\ntitle: Party\n---\n\n${PARTY_BODY}` });
  const result = lookup(root, "internal/party/service.go");
  assert.deepEqual(result.docs, []);
  assert.deepEqual(result.related_unindexed.map((doc) => [doc.path, doc.title]), [["docs/design/03-party.md", "03 Party"]]);
  const checked = JSON.parse(run(["project-doc", "--action", "Index", "--repo-root", root, "--dry-run"]).stdout);
  assert.deepEqual(checked.index, [], "not indexed either");
});

test("a document without a description is listed under its title and marked description_missing", () => {
  const root = fixture("card-description-missing", { "docs/design/02.md": SESSION_DOC });
  const result = lookup(root, "internal/auth/login.go");
  assert.equal(result.docs[0].description, "02 — 身分與 Session");
  assert.equal(result.docs[0].description_missing, true);
  assert.equal(result.docs[0].doc_type, "module");
});

test("the title for a missing description skips a heading inside a code fence", () => {
  const root = fixture("card-description-fence", { "docs/design/02.md": "---\ncovers: [internal/auth/]\n---\n\n```sh\n# not a title\n```\n\n# Real title\n" });
  assert.equal(lookup(root, "internal/auth/x.go").docs[0].description, "Real title");
});

test("a quoted or folded description is read as one line", () => {
  const root = fixture("card-description-styles", {
    "docs/a.md": "---\ndescription: \"quoted: text\"\ncovers: [src/a/]\n---\n# A\n",
    "docs/b.md": "---\ndescription: >\n  folded over\n  two lines\ncovers: [src/b/]\n---\n# B\n"
  });
  assert.equal(lookup(root, "src/a/x.ts").docs[0].description, "quoted: text");
  assert.equal(lookup(root, "src/b/x.ts").docs[0].description, "folded over two lines");
});

test("Check on a card without doc_type needs covers but no sections; a missing description is only a warning", () => {
  const root = fixture("card-check", {
    "docs/ok.md": `${PARTY_CARD}# Party\n`,
    "docs/no-description.md": "---\ncovers: [src/a/]\n---\n# A\n",
    "docs/empty-covers.md": "---\ndescription: x\ncovers: []\n---\n# A\n",
    "docs/bad-covers.md": "---\ndescription: x\ncovers: [../etc/]\n---\n# A\n",
    "docs/typed.md": "---\ndoc_type: module\ncovers: [src/a/]\n---\n# A\n"
  });
  const result = (doc) => JSON.parse(run(["project-doc", "--action", "Check", "--repo-root", root, "--doc", doc]).stdout)[0];
  assert.deepEqual([result("docs/ok.md").issues, result("docs/ok.md").warnings], [[], []]);
  assert.equal(run(["project-doc", "--action", "Check", "--repo-root", root, "--doc", "docs/no-description.md"]).status, 0);
  assert.deepEqual([result("docs/no-description.md").issues, result("docs/no-description.md").warnings], [[], ["missing description: one sentence on what the document covers and when to read it"]]);
  assert.deepEqual(result("docs/empty-covers.md").issues, ["a document card requires a non-empty covers list"]);
  assert.equal(run(["project-doc", "--action", "Check", "--repo-root", root, "--doc", "docs/empty-covers.md"]).status, 1);
  assert.deepEqual(result("docs/bad-covers.md").issues, ["invalid covers path: ../etc/"]);
  assert.match(result("docs/typed.md").issues.join(";"), /missing required section: ## responsibility/);
  assert.equal(result("docs/typed.md").warnings.length, 1);
});

const INDEX_START = "<!-- agent-workflow:doc-index:start -->";
const INDEX_END = "<!-- agent-workflow:doc-index:end -->";
const ARCHITECTURE = "---\ndoc_type: architecture\n---\n\n# Arch\n\n## Layers\n\nx\n\n## Documents\n\nManual intro.\n\n## Unverified\n\nnone\n";
const indexFiles = {
  "docs/architecture.md": ARCHITECTURE,
  "docs/design/03-party.md": PARTY_CARD + PARTY_BODY,
  "docs/design/02.md": SESSION_DOC,
  "docs/plain.md": "# Plain\n\nno frontmatter\n",
  "docs/old.md": "---\ndescription: retired\ncovers: [old/]\nstatus: historical\n---\n# Old\n"
};
const INDEX_BLOCK = `${INDEX_START}\n- [02 — 身分與 Session](design/02.md)：02 — 身分與 Session（covers: internal/auth/, internal/session/）\n- [03 Party](design/03-party.md)：玩家組隊流程，改到 party 套件前先讀（covers: internal/party/）\n${INDEX_END}`;
const index = (root, ...extra) => { const result = run(["project-doc", "--action", "Index", "--repo-root", root, ...extra]); return { status: result.status, stderr: result.stderr, json: result.stdout.trim() ? JSON.parse(result.stdout.trim().split("\n").pop()) : undefined }; };

test("Index writes the generated block at the end of the architecture Documents section, sorted by path", () => {
  const root = fixture("index-write", indexFiles);
  const result = index(root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.json.written, true);
  assert.equal(result.json.architecture, "docs/architecture.md");
  assert.deepEqual(result.json.index, INDEX_BLOCK.split("\n").slice(1, -1));
  assert.equal(readFileSync(join(root, "docs/architecture.md"), "utf8"), ARCHITECTURE.replace("Manual intro.\n", `Manual intro.\n\n${INDEX_BLOCK}\n`));
});

test("Index is idempotent and leaves everything outside the block alone", () => {
  const root = fixture("index-idempotent", indexFiles);
  index(root);
  const once = readFileSync(join(root, "docs/architecture.md"), "utf8");
  const again = index(root);
  assert.equal(again.json.written, false, "nothing to change");
  assert.equal(again.json.changed, false);
  assert.equal(readFileSync(join(root, "docs/architecture.md"), "utf8"), once);

  const edited = once.replace("Manual intro.", "Edited intro.").replace("none\n", "none\n\n## Tail\n\nafter the block\n");
  writeFileSync(join(root, "docs/architecture.md"), edited);
  writeFileSync(join(root, "docs/design/03-party.md"), (PARTY_CARD + PARTY_BODY).replace("組隊流程", "組隊與配對"));
  assert.equal(index(root).json.written, true);
  assert.equal(readFileSync(join(root, "docs/architecture.md"), "utf8"), edited.replace("組隊流程", "組隊與配對"));
});

test("Index replaces an existing block in place, wherever it sits", () => {
  const stale = `# Arch\n\n${INDEX_START}\n- stale line\n${INDEX_END}\n\ntrailer\n`;
  const root = fixture("index-replace", { ...indexFiles, "docs/architecture.md": `---\ndoc_type: architecture\n---\n\n${stale}` });
  index(root);
  assert.equal(readFileSync(join(root, "docs/architecture.md"), "utf8"), `---\ndoc_type: architecture\n---\n\n# Arch\n\n${INDEX_BLOCK}\n\ntrailer\n`);
});

test("Index appends a Documents section when the architecture document has none", () => {
  const root = fixture("index-append", { ...indexFiles, "docs/architecture.md": "---\ndoc_type: architecture\n---\n\n# Arch\n\nbody\n" });
  index(root);
  assert.equal(readFileSync(join(root, "docs/architecture.md"), "utf8"), `---\ndoc_type: architecture\n---\n\n# Arch\n\nbody\n\n## Documents\n\n${INDEX_BLOCK}\n`);
});

test("Index --dry-run prints the index without writing", () => {
  const root = fixture("index-dry-run", indexFiles);
  const result = index(root, "--dry-run");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.json.written, false);
  assert.equal(result.json.changed, true);
  assert.equal(result.json.index.length, 2);
  assert.equal(readFileSync(join(root, "docs/architecture.md"), "utf8"), ARCHITECTURE);
});

test("Index without an architecture document only prints the index and points at doc-types", () => {
  const { "docs/architecture.md": _unused, ...rest } = indexFiles;
  const root = fixture("index-no-architecture", rest);
  const result = index(root);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.json.architecture, null);
  assert.equal(result.json.written, false);
  assert.equal(result.json.index.length, 2);
  assert.match(result.json.hint, /doc_type: architecture/);
  assert.match(result.json.hint, /doc-types\.md/);
});

test("Index refuses a malformed block and an architecture document that is a link", { skip: process.platform === "win32" }, () => {
  const broken = fixture("index-malformed", { ...indexFiles, "docs/architecture.md": `${ARCHITECTURE}\n${INDEX_START}\nno end marker\n` });
  const failed = index(broken);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /doc-index/);

  const outside = fixture("index-link-target", { "real.md": ARCHITECTURE });
  const root = fixture("index-link", { ...indexFiles, "docs/architecture.md": "---\ndoc_type: module\ncovers: [x/]\n---\n" });
  rmSync(join(root, "docs/architecture.md"));
  symlinkSync(join(outside, "real.md"), join(root, "docs/architecture.md"));
  const result = index(root);
  assert.equal(result.json.written, false);
  assert.equal(result.json.architecture, null, "a linked architecture document is not followed");
  assert.equal(readFileSync(join(outside, "real.md"), "utf8"), ARCHITECTURE);
});

test("Index links are relative to the architecture document and escape characters that break Markdown links", () => {
  const root = fixture("index-links", {
    "docs/arch/architecture.md": "---\ndoc_type: architecture\n---\n# A\n",
    "docs/guide (v2)/my doc.md": "---\ndescription: d\ncovers: [src/]\n---\n# My [doc]\n"
  });
  const line = index(root, "--dry-run").json.index[0];
  assert.equal(line, "- [My \\[doc\\]](../guide%20%28v2%29/my%20doc.md)：d（covers: src/）");
});

test("Index neutralises markup in a title or description, so the block stays paired and the next run is not refused", () => {
  const root = fixture("index-injection", {
    "docs/architecture.md": "---\ndoc_type: architecture\n---\n# A\n",
    "docs/a.md": `---\ndescription: "x ${INDEX_END} y <b>z</b>"\ncovers: [src/a/]\n---\n# A](http://evil.example) [t](http://evil.example)\n`,
    "docs/b.md": "---\ndescription: >\n  line one\n  [link](http://evil.example)\ncovers: [src/b/]\n---\n# B\n",
    "docs/c.md": "---\ndescription: d\ncovers: [src/c/]\n---\n# C\\](http://evil.example)\n",
    "docs/d.md": "---\ndescription: d\ncovers: [src/d/]\n---\n# D\\\n"
  });
  const first = index(root);
  assert.equal(first.status, 0, first.stderr);
  const body = readFileSync(join(root, "docs/architecture.md"), "utf8");
  assert.equal(body.split(INDEX_END).length - 1, 1, "only the real end marker");
  assert.deepEqual(first.json.index, [
    "- [A\\](http://evil.example) \\[t\\](http://evil.example)](a.md)：x &lt;!-- agent-workflow:doc-index:end --&gt; y &lt;b&gt;z&lt;/b&gt;（covers: src/a/）",
    "- [B](b.md)：line one \\[link\\](http://evil.example)（covers: src/b/）",
    "- [C\\\\\\](http://evil.example)](c.md)：d（covers: src/c/）",
    "- [D\\\\](d.md)：d（covers: src/d/）"
  ]);
  const again = index(root);
  assert.equal(again.status, 0, again.stderr);
  assert.equal(again.json.changed, false);
  assert.equal(readFileSync(join(root, "docs/architecture.md"), "utf8"), body);
});

test("Index writes only when --dry-run is absent: any value of --dry-run, including false, only prints", () => {
  for (const flagText of ["--dry-run=false", "--dry-run=true", "--dry-run=0"]) {
    const root = fixture("index-dry-run-values", indexFiles);
    const result = index(root, flagText);
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.json.written, false, flagText);
    assert.equal(readFileSync(join(root, "docs/architecture.md"), "utf8"), ARCHITECTURE, flagText);
  }
});

test("a card that covers a root-level tool file such as Makefile is routed by Lookup", () => {
  const root = fixture("covers-makefile", { "docs/modules/build.md": "---\ndescription: 建置與檢查流程\ncovers:\n  - Makefile\n  - .github/workflows/\n---\n\n# Build\n" });
  assert.deepEqual(lookup(root, "Makefile").docs.map((doc) => doc.path.replaceAll("\\", "/").replace(/^.*\/docs\//, "docs/")), ["docs/modules/build.md"]);
  assert.equal(lookup(root, ".github/workflows/ci.yml").docs.length, 1);
});

test("Stale compares a document with the files it covers, and does not look for a path that leads out of the repository", (t) => {
  const box = sandbox(t);
  const card = (covers) => "---\ndoc_type: module\ncovers:\n" + covers.map((path) => "  - " + JSON.stringify(path) + "\n").join("") + "---\n\n# Module\n";
  // The last one is a network path on Windows, where git would connect to its host.
  const outside = ["../outside.js", ".git/config", "//host.invalid/share/x.js"];
  outside.forEach((path, index) => box.write("docs/modules/outside" + index + ".md", card([path, "src/"])));
  box.write("docs/modules/fresh.md", card(["check.js"]));
  const commit = (date) => { box.env.GIT_COMMITTER_DATE = date; box.git("add", "-A"); box.git("commit", "-qm", date); };
  commit("2031-01-01T00:00:00Z");
  box.write("src/app.js", "export const value = 2;\n");
  commit("2032-01-01T00:00:00Z");
  const opened = recordPaths(box);
  const listed = box.cli(["project-doc", "--action", "Stale", "--repo-root", box.repo]).json.map(({ path }) => path.split(/[\\/]/).at(-1));
  assert.deepEqual(listed.filter((name) => name !== "app.md").sort(), ["outside0.md", "outside1.md", "outside2.md"]);
  assert.deepEqual(opened().filter(({ path }) => outside.includes(path)), []);
});
