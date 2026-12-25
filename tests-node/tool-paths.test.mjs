// The paths a tool call names, as the hooks look at them before the user has approved the call.
import assert from "node:assert/strict";
import { mkdirSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { recordPaths, sandbox } from "./helpers/worktree.mjs";

const windows = process.platform === "win32";
const NETWORK = ["\\\\host.invalid\\share\\notes.js", "//host.invalid/share/notes.js", "\\\\?\\UNC\\host.invalid\\share\\notes.js", "\\\\.\\UNC\\host.invalid\\share\\notes.js"];
// A session of its own each time, since documents are looked up once for a file and a session.
let sessions = 0;
const guard = (box, platform, tool, input, session = `s${sessions += 1}`) => box.hook("review-guard", { hook_event_name: "PreToolUse", session_id: session, tool_name: tool, tool_input: input }, platform);
const denied = (result) => result.hookSpecificOutput?.permissionDecision === "deny";

// Two worktrees, so that the guard has a reason to find out where an edit leads.
const linked = (t) => {
  const box = sandbox(t);
  const tree = join(box.repo, "ignored", "side");
  box.git("worktree", "add", "-q", "-b", "side", tree);
  box.start();
  return { box, tree };
};

// Every way a tool names a path.
const ways = (path) => [
  ["Claude", "Write", { file_path: path }],
  ["Claude", "Edit", { file_path: path }],
  ["Claude", "NotebookEdit", { notebook_path: path }],
  ["Codex", "apply_patch", { input: `*** Begin Patch\n*** Update File: ${path}\n@@\n-x\n+y\n*** End Patch` }],
  ["Codex", "apply_patch", { patch: `*** Update File: src/app.js\n*** Move to: ${path}` }],
  ["Codex", "apply_patch", { patch: `*** Update File: ${path}\n*** Move to: moved.js` }],
  ["Codex", "apply_patch", { patch: `*** Delete File: ${path}` }],
  ["Codex", "apply_patch", { path }],
  ["Codex", "Bash", { command: "node check.js", workdir: path }],
  ["Codex", "Bash", { command: "node check.js", cwd: path }]
];

test("a network path a tool names is not opened before the call is approved", { skip: !windows && "a network path is a Windows notion" }, (t) => {
  const { box } = linked(t);
  const opened = recordPaths(box);
  for (const path of NETWORK) {
    for (const [platform, tool, input] of ways(path)) {
      assert.equal(denied(guard(box, platform, tool, input)), false, `${tool} ${path}`);
      const paths = opened();
      assert.ok(paths.length, "the recorder is in place");
      assert.deepEqual(paths.filter((item) => /host\.invalid/.test(item.path)), [], `${tool} ${JSON.stringify(input)}`);
    }
  }
});

// A link is only ever read itself: nothing opens what it leads to, or anything below it.
const followed = (paths, links) => paths.filter(({ call, path }) => {
  const parts = path.split(/[\\/]/);
  return /host\.invalid/.test(path) || links.some((name) => parts.slice(0, -1).includes(name) || (parts.at(-1) === name && !["readlinkSync", "lstatSync"].includes(call)));
});

test("a link that leads to a network path is not followed before the call is approved", { skip: !windows && "a network path is a Windows notion" }, (t) => {
  const { box } = linked(t);
  mkdirSync(join(box.base, "elsewhere"));
  const link = join(box.repo, "ignored", "out");
  symlinkSync(join(box.base, "elsewhere"), link, "junction");
  // A second local link in front, since a link may lead to a link.
  const front = join(box.repo, "ignored", "front");
  symlinkSync(link, front, "junction");
  const opened = recordPaths(box, { link });
  for (const path of [link, front, join(link, "notes.js"), join(front, "sub", "notes.md"), "ignored/out/notes.js", "ignored/out./notes.js"]) {
    for (const [platform, tool, input] of ways(path)) {
      guard(box, platform, tool, input);
      assert.deepEqual(followed(opened(), ["out", "front", "out."]), [], `${tool} ${JSON.stringify(input)}`);
    }
  }
});

test("more links than any system follows are left alone, wherever the last one leads", { skip: !windows && "a network path is a Windows notion" }, (t) => {
  const { box } = linked(t);
  mkdirSync(join(box.base, "elsewhere"));
  const names = Array.from({ length: 66 }, (_, index) => `link${index}`);
  for (const [index, name] of names.entries()) symlinkSync(index ? join(box.repo, "ignored", names[index - 1]) : join(box.base, "elsewhere"), join(box.repo, "ignored", name), "junction");
  const opened = recordPaths(box, { link: join(box.repo, "ignored", names[0]) });
  // The last ones resolve to a path in this repository when the walk stops part-way.
  for (const path of names.slice(-3).flatMap((name) => [`ignored/${name}/notes.js`, `ignored/${name}/notes.md`])) {
    for (const [platform, tool, input] of ways(path)) {
      guard(box, platform, tool, input);
      assert.deepEqual(followed(opened(), names), [], `${tool} ${JSON.stringify(input)}`);
    }
  }
});

test("no document is looked up for an edit when the documents are a link to a network path", { skip: !windows && "a network path is a Windows notion" }, (t) => {
  const { box } = linked(t);
  mkdirSync(join(box.base, "elsewhere"));
  const docs = join(box.repo, "docs");
  rmSync(docs, { recursive: true });
  symlinkSync(join(box.base, "elsewhere"), docs, "junction");
  const opened = recordPaths(box, { link: docs });
  assert.deepEqual(guard(box, "Codex", "apply_patch", { path: "src/app.js" }), {});
  assert.deepEqual(followed(opened(), ["docs"]), []);
});

test("a drive the user mapped to a share is local, although its real path is on the share", { skip: !windows && "a mapped drive is a Windows notion" }, (t) => {
  const { box, tree } = linked(t);
  mkdirSync(join(box.base, "mapped"));
  const mapped = realpathSync.native(join(box.base, "mapped"));
  symlinkSync(join(tree, "src"), join(mapped, "alias"), "junction");
  renameSync(join(box.repo, "docs"), join(mapped, "docs"));
  symlinkSync(join(mapped, "docs"), join(box.repo, "docs"), "junction");
  recordPaths(box, { mapped });
  for (const path of [join(mapped, "alias"), join(mapped, "alias", "app.js")]) {
    assert.equal(denied(guard(box, "Claude", "Write", { file_path: path })), true, path);
    assert.equal(denied(guard(box, "Codex", "apply_patch", { path })), true, path);
  }
  assert.match(guard(box, "Codex", "apply_patch", { path: "src/app.js" }).hookSpecificOutput?.additionalContext ?? "", /docs\/modules\/app\.md/);
});

test("a local path is still resolved through its links, whatever way it is spelled", (t) => {
  const { box, tree } = linked(t);
  symlinkSync(join(tree, "src"), join(box.repo, "ignored", "one"), "junction");
  symlinkSync(join(box.repo, "ignored", "one"), join(box.repo, "ignored", "two"), "junction");
  const spelled = [join(tree, "src", "app.js"), "ignored/side/src/app.js", "ignored/one/app.js", "ignored/two/app.js", "ignored/two/new/deep.js", join(box.repo, "docs", "..", "ignored", "two", "app.js")];
  if (windows) spelled.push(`\\\\?\\${join(tree, "src", "app.js")}`, "ignored/one./app.js", "ignored/two /app.js");
  for (const path of spelled) {
    assert.equal(denied(guard(box, "Claude", "Write", { file_path: path })), true, path);
    assert.equal(denied(guard(box, "Codex", "apply_patch", { path })), true, path);
  }
  for (const path of ["src/app.js", "src/new/deep.js", "ignored/plain.js"]) assert.equal(denied(guard(box, "Claude", "Write", { file_path: path })), false, path);
});

test("a shell edit in a directory reached through a link is attributed to the worktree the link leads to", (t) => {
  const { box, tree } = linked(t);
  box.start({ cwd: tree });
  const link = join(box.base, "alias");
  symlinkSync(tree, link, "junction");
  guard(box, "Codex", "Bash", { command: "node build.js", workdir: link }, "s1");
  writeFileSync(join(tree, "src", "app.js"), "export const value = 7;\n");
  const stopped = box.stop({}, "Codex");
  assert.equal(stopped.decision, "block");
  assert.match(stopped.reason, /side/);
});
