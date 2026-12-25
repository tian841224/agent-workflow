// The paths the hooks look at before the user has approved anything: those a tool call names and those of the worktree itself.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test } from "node:test";
import { recordPaths, sandbox } from "./helpers/worktree.mjs";
import { sourceModule } from "./source-module.mjs";

const windows = process.platform === "win32";
const NETWORK = ["\\\\host.invalid\\share\\notes.js", "//host.invalid/share/notes.js", "\\\\?\\UNC\\host.invalid\\share\\notes.js", "\\\\.\\UNC\\host.invalid\\share\\notes.js"];
// What a link to another host may read as. Windows adds what follows the link, so a host alone is enough to connect to it, and
// Node returns a device path the way Windows stores it.
const LINK_TARGETS = ["\\\\host.invalid\\share", "\\\\host.invalid", "\\??\\GLOBALROOT\\Device\\Mup\\host.invalid\\share", "\\??\\Global\\UNC\\host.invalid\\share"];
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
  for (const target of LINK_TARGETS) {
    const opened = recordPaths(box, { link: docs, target });
    assert.deepEqual(guard(box, "Codex", "apply_patch", { path: "src/app.js" }), {});
    assert.deepEqual(followed(opened(), ["docs"]), [], target);
  }
});

// A directory of the worktree that this session worked in, and that is a link by the time the hooks look again.
const replaced = (t, target) => {
  const box = sandbox(t);
  for (const [path, body] of [["lib/a.js", "export const a = 1;\n"], ["lib/deep/b.js", "export const b = 1;\n"], ["lib/notes.md", "# Notes\n"]]) box.write(path, body);
  box.git("add", "-A");
  box.git("commit", "-qm", "lib");
  box.start();
  for (const path of ["lib/a.js", "lib/deep/b.js", "lib/notes.md"]) box.write(path, "changed\n");
  assert.match(box.stop().reason, /lib\/a\.js/);
  const lib = join(box.repo, "lib");
  mkdirSync(join(box.base, "elsewhere"));
  target?.(lib, join(box.base, "elsewhere"));
  rmSync(lib, { recursive: true });
  symlinkSync(join(box.base, "elsewhere"), lib, "junction");
  return { box, lib };
};
// A review tells a file that was read from one that counts as deleted.
const statuses = (box) => Object.fromEntries(box.filesOf(box.prepare()).map(({ path, status }) => [path, status]));
const everyHook = (box) => [
  ["the stop", () => box.stop()],
  ["a commit", () => guard(box, "Claude", "Bash", { command: "git commit -m x" }, "s1")],
  ["a shell call", () => guard(box, "Codex", "Bash", { command: "node check.js" }, "s2")],
  ["an edit", () => guard(box, "Codex", "apply_patch", { path: "src/app.js" }, "s2")],
  ["a new session", () => box.start({ session_id: "s3" })]
];
const looked = (paths, name) => paths.some(({ path }) => path.split(/[\\/]/).at(-1) === name);

test("a directory of the worktree that became a link to a network path counts as deleted and is not followed", { skip: !windows && "a network path is a Windows notion" }, (t) => {
  const { box, lib } = replaced(t);
  for (const target of LINK_TARGETS) {
    const opened = recordPaths(box, { link: lib, target });
    assert.deepEqual(statuses(box), { "lib/a.js": "deleted", "lib/deep/b.js": "deleted", "lib/notes.md": "deleted" }, target);
    box.stop();
    const paths = opened();
    assert.ok(looked(paths, "lib"), "the link itself was looked at");
    assert.deepEqual(followed(paths, ["lib"]), [], target);
  }
  const opened = recordPaths(box, { link: lib });
  for (const [name, call] of everyHook(box)) {
    call();
    assert.deepEqual(followed(opened(), ["lib"]), [], name);
  }
});

test("files reviewed before are not looked for through a link to a network path that another commit brought", { skip: !windows && "a network path is a Windows notion" }, (t) => {
  const { box, lib } = replaced(t);
  assert.equal(box.review("F1 [High] lib/a.js", "fail").status, 0);
  // Git lists nothing below lib any more, so only the review still names the files there.
  box.git("rm", "-rq", "--cached", "lib");
  box.write(".gitignore", "ignored/\nlib\n");
  box.git("add", ".gitignore");
  box.git("commit", "-qm", "link");
  assert.equal(box.git("status", "--porcelain"), "");
  const opened = recordPaths(box, { link: lib });
  // What left the worktree unreviewed is reported once.
  assert.match(JSON.stringify(box.stop()), /lib\/a\.js/);
  const paths = opened();
  assert.ok(looked(paths, "lib"), "the files of the review were looked for");
  assert.deepEqual(followed(paths, ["lib"]), []);
  for (const [name, call] of everyHook(box)) {
    call();
    assert.deepEqual(followed(opened(), ["lib"]), [], name);
  }
});

// Moves to a commit with these file names. It cannot be checked out, but git still lists its files, as deleted.
const listed = (box, names) => {
  const tree = (entries) => {
    const made = spawnSync("git", ["-C", box.repo, "mktree", "-z"], { encoding: "utf8", input: entries.map((entry) => `${entry}\0`).join("") });
    assert.equal(made.status, 0, made.stderr);
    return made.stdout.trim();
  };
  const blob = box.git("rev-parse", "HEAD:src/app.js");
  const entry = (name) => name.split("/").reduceRight((inner, part) => `${inner ? `040000 tree ${tree([inner])}` : `100644 blob ${blob}`}\t${part}`, "");
  box.git("update-ref", "HEAD", box.git("commit-tree", tree(names.map(entry)), "-m", "names"));
  box.git("read-tree", "--empty");
  const status = box.git("status", "--porcelain=v1", "-z").split("\0");
  for (const name of names) assert.ok(status.includes(`D  ${name}`), name);
};

// What the hooks recorded for these names at the commit HEAD is on now.
const baselineOf = (box, names) => {
  const { baseline } = JSON.parse(readFileSync(box.stateFile(), "utf8"));
  assert.equal(baseline.head_sha, box.git("rev-parse", "HEAD"));
  return names.map((name) => baseline.file_digests[name]);
};

test("a name is refused only when git refuses it too, and always when it leads out of the worktree or into git's directory", async (t) => {
  const box = sandbox(t);
  const { gitAccepts } = await sourceModule("src/core.ts");
  const blob = box.git("rev-parse", "HEAD:src/app.js");
  const inGit = (name) => spawnSync("git", ["-C", box.repo, "update-index", "--add", "--replace", "--cacheinfo", "100644", blob, name], { encoding: "utf8", env: box.env }).status === 0;
  const accepted = ["src/a.js", "..inside.js", ".github/a.yml", ".gitignore", ".gitmodules", "a..b.js", "a b.js", "中文.js", "[id].js", "x.git/a.js", "git~2/a.js"];
  const refused = ["../outside.js", "../repo/a.js", "src/../../outside.js", "src/../a.js", "src/..", "./a.js", "/etc/x", "a//b.js", ".git/config", ".GIT/config", "sub/.git/config", ".git./config", ".git /config", "git~1/config", "git~1 /config"];
  // Characters and endings that only Windows reads as something else than a part of the name.
  (windows ? refused : accepted).push("..\\outside.js", "a\\b.js", "C:x.js", "éé:x.js", "\\\\host.invalid\\share\\x.js", "lib./a.js", "lib /a.js", "a.js.", "a\nb.js", "a\rb.js");
  for (const name of accepted) assert.deepEqual([gitAccepts(name), inGit(name)], [true, true], name);
  for (const name of refused) assert.deepEqual([gitAccepts(name), inGit(name)], [false, false], name);
});

test("a file name that git does not check out is not opened", (t) => {
  const box = sandbox(t);
  box.start();
  const repo = realpathSync.native(box.repo), inside = "..inside.js";
  const kept = ["../outside.js", ".git/config"].map((path) => resolve(repo, path).toLowerCase());
  writeFileSync(join(repo, "..", "outside.js"), "outside\n");
  box.write(inside, "inside\n");
  const names = ["../outside.js", "../repo/..inside.js", "src/../../outside.js", ".git/config", "src/.git/config"];
  const read = [inside];
  if (windows) names.push("..\\outside.js", "src\\..\\..\\outside.js", ".git\\config", "git~1/config");
  else {
    // Elsewhere a backslash is part of the name, so this is a file in the worktree.
    read.push("..\\outside.js");
    box.write("..\\outside.js", "inside\n");
  }
  listed(box, [...names, ...read]);
  const opened = recordPaths(box);
  for (const [hook, call] of [...everyHook(box), ["a review", () => box.prepare()]]) {
    call();
    const paths = opened();
    if (hook === "a new session") for (const path of read) assert.ok(paths.some((item) => item.path === join(repo, path)), path);
    assert.deepEqual(paths.filter(({ call: by, path }) => by === "git" ? names.includes(path) : kept.includes(resolve(repo, path).toLowerCase())), [], hook);
  }
  assert.deepEqual(baselineOf(box, names), names.map(() => "deleted"));
  assert.deepEqual(Object.keys(statuses(box)).filter((path) => names.includes(path)), [], "missing in the old commit and in the worktree, so not a change");
});

test("a file name that stands for the worktree itself does not send the hooks round in circles", (t) => {
  const box = sandbox(t);
  box.start();
  const names = ["src/..", "../repo", ...windows ? ["src\\.."] : []];
  listed(box, names);
  for (const [name, call] of everyHook(box)) assert.doesNotThrow(call, name);
  assert.deepEqual(baselineOf(box, names), names.map(() => "deleted"));
});

test("a file name that is a network path is not handed to git, which would look for it there", { skip: !windows && "a network path is a Windows notion" }, (t) => {
  const box = sandbox(t);
  box.start();
  listed(box, ["\\\\host.invalid\\share\\x.js", "\\\\host.invalid\\share\\odd\r.js"]);
  const opened = recordPaths(box);
  for (const [hook, call] of [...everyHook(box), ["a review", () => box.prepare()]]) {
    call();
    assert.deepEqual(opened().filter(({ path }) => path.includes("host.invalid")), [], hook);
  }
});

test("a file name that Windows reads as one below a link to a network path does not get the link followed", { skip: !windows && "elsewhere these characters are part of the name" }, (t) => {
  const { box, lib } = replaced(t);
  const names = ["lib\\a.js", "lib\\deep\\notes.md", "lib./b.js"];
  listed(box, names);
  const opened = recordPaths(box, { link: lib });
  for (const [name, call] of everyHook(box)) {
    call();
    assert.deepEqual(followed(opened(), ["lib", "lib."]), [], name);
  }
  assert.deepEqual(baselineOf(box, names), names.map(() => "deleted"));
});

test("a local link in front of one that leads to a network path does not get it followed either", { skip: !windows && "a network path is a Windows notion" }, (t) => {
  const { box } = replaced(t, (lib, elsewhere) => cpSync(lib, elsewhere, { recursive: true }));
  const deep = join(box.base, "elsewhere", "deep");
  rmSync(deep, { recursive: true });
  mkdirSync(join(box.base, "further"));
  symlinkSync(join(box.base, "further"), deep, "junction");
  const opened = recordPaths(box, { link: deep });
  assert.deepEqual(statuses(box), { "lib/a.js": "modified", "lib/deep/b.js": "deleted", "lib/notes.md": "modified" });
  assert.deepEqual(followed(opened(), ["deep"]), []);
});

// The administrative share of this computer, the one network path that needs no other host.
const share = (path) => `\\\\localhost\\${path[0]}$${path.slice(2)}`;
test("a worktree on a share is tracked through a link to the same share", { skip: !(windows && existsSync(share(realpathSync.native(tmpdir())))) && "needs the administrative share of this computer" }, (t) => {
  const { box } = replaced(t, (lib, elsewhere) => cpSync(lib, elsewhere, { recursive: true }));
  Object.assign(box.env, { GIT_CONFIG_COUNT: "1", GIT_CONFIG_KEY_0: "safe.directory", GIT_CONFIG_VALUE_0: "*" });
  const cwd = share(realpathSync.native(box.repo)), file = join(cwd, "lib", "a.js");
  // A link made on the file server names a drive of the server, which this computer need not have.
  for (const [session, target] of [["s8", share(realpathSync.native(join(box.base, "elsewhere")))], ["s9", join(box.base, "only-on-the-server")]]) {
    const opened = recordPaths(box, { link: join(cwd, "lib"), target });
    rmSync(box.state, { recursive: true });
    box.start({ cwd, session_id: session });
    assert.ok(opened().some(({ call, path }) => call === "readFileSync" && path.toLowerCase() === file.toLowerCase()), target);
  }
});

test("a change that is a link itself counts by where it leads, not by what is there", { skip: windows && "making a symbolic link needs a permission on Windows" }, (t) => {
  const box = sandbox(t);
  box.start();
  const outside = join(box.base, "outside.js"), link = join(box.repo, "src", "link.js");
  writeFileSync(outside, "1\n");
  symlinkSync(outside, link);
  assert.match(box.stop().reason, /src\/link\.js/);
  assert.equal(box.cli(["pause", "--reason", "later"]).status, 0);
  writeFileSync(outside, "2\n");
  assert.notEqual(box.stop().decision, "block", "the content behind the link does not count");
  rmSync(link);
  symlinkSync(join(box.base, "other.js"), link);
  assert.equal(box.stop().decision, "block");
});

test("work in a directory that became a link to a local one is still tracked", { skip: !windows && "git reads a junction as a directory, but not a symbolic link" }, (t) => {
  const { box } = replaced(t, (lib, elsewhere) => cpSync(lib, elsewhere, { recursive: true }));
  const paused = () => {
    assert.equal(box.cli(["pause", "--reason", "later"]).status, 0);
    assert.notEqual(box.stop().decision, "block");
  };
  // A pause holds until the code changes, so being held again shows that the change below the link was seen.
  for (const [path, body] of [["a.js", "changed again\n"], ["new.js", "export const n = 1;\n"]]) {
    paused();
    writeFileSync(join(box.base, "elsewhere", path), body);
    assert.equal(box.stop().decision, "block", path);
  }
});

test("a file below a link that starts with two slashes is still read", { skip: windows && "two slashes start a network path on Windows" }, (t) => {
  const { box, lib } = replaced(t, (from, elsewhere) => cpSync(from, elsewhere, { recursive: true }));
  rmSync(lib);
  symlinkSync(`/${join(box.base, "elsewhere")}`, lib);
  assert.equal(statuses(box)["lib/a.js"], "modified");
});

test("work in a directory that became a link to a drive the user mapped is still tracked", { skip: !windows && "a mapped drive is a Windows notion" }, (t) => {
  const { box } = replaced(t, (lib, elsewhere) => cpSync(lib, elsewhere, { recursive: true }));
  recordPaths(box, { mapped: realpathSync.native(join(box.base, "elsewhere")) });
  assert.deepEqual(statuses(box), { "lib/a.js": "modified", "lib/deep/b.js": "modified", "lib/notes.md": "modified" });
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
  else {
    // A link in the root, or one that leads there, gives a path with two slashes in front. macOS reaches /tmp and /var that way.
    symlinkSync("/", join(box.repo, "ignored", "root"));
    symlinkSync(`/${join(tree, "src")}`, join(box.repo, "ignored", "slashes"));
    spelled.push(`ignored/root${realpathSync(box.repo)}/ignored/one/app.js`, "ignored/slashes/app.js");
  }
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
