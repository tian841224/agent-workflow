import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cleanupScratch, createScratch, releaseScratch, runScratchCommand, scratchEnv, sweepScratch } from "../dist/agent-workflow-scratch.mjs";

function box(t) {
  const root = mkdtempSync(join(tmpdir(), "owned-scratch-test-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  return root;
}

test("AC1 environment redirects nested child temporaries, never delivery files", (t) => {
  const root = box(t);
  const scope = createScratch({ root, kind: "run", owner: "test" });
  const delivery = join(root, "delivery.txt");
  writeFileSync(delivery, "keep");
  const child = spawnSync(process.execPath, ["-e", 'require("fs").writeFileSync(require("path").join(require("os").tmpdir(),"from-child"), "temp")'], { env: scratchEnv(scope) });
  assert.equal(child.status, 0);
  assert.ok(existsSync(join(scope.temp, "from-child")));
  assert.equal(releaseScratch(scope).deleted, true);
  assert.equal(existsSync(scope.temp), false);
  assert.equal(readFileSync(delivery, "utf8"), "keep");
});

test("AC3 independent owners do not reclaim an active task or another scope", (t) => {
  const root = box(t);
  const task = join(root, "task.json");
  writeFileSync(task, JSON.stringify({ lifecycle: { status: "paused" } }));
  const a = createScratch({ root, kind: "task", owner: "A", taskPath: task });
  const b = createScratch({ root, kind: "run", owner: "B" });
  releaseScratch(a, false);
  assert.deepEqual(sweepScratch(root, { taskPath: task }).deleted, []);
  assert.ok(existsSync(a.temp));
  assert.equal(releaseScratch(b).deleted, true);
  assert.ok(existsSync(a.temp));
  writeFileSync(task, JSON.stringify({ lifecycle: { status: "closed" } }));
  assert.deepEqual(sweepScratch(root, { taskPath: task }).deleted, [a.temp]);
});

test("AC4 interrupted creator is recovered, and a live creator is protected", async (t) => {
  const root = box(t);
  const module = new URL("../dist/agent-workflow-scratch.mjs", import.meta.url).href;
  const child = spawn(process.execPath, ["--input-type=module", "-e", `import {createScratch} from ${JSON.stringify(module)}; console.log(JSON.stringify(createScratch({root:process.argv[1],kind:'run',owner:'child'})));setInterval(()=>{},1000)`, root], { stdio: ["ignore", "pipe", "inherit"] });
  t.after(() => { try { child.kill(); } catch { /* already exited */ } });
  const scope = await new Promise((resolve, reject) => {
    let text = "";
    child.stdout.on("data", (chunk) => { text += chunk; if (text.includes("\n")) resolve(JSON.parse(text)); });
    child.on("error", reject);
  });
  assert.deepEqual(sweepScratch(root).deleted, []);
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill(); await exited;
  assert.deepEqual(sweepScratch(root).deleted, [scope.temp]);
});

test("AC4 deadline keeps pending owner metadata and retry removes remaining data", (t) => {
  const root = box(t);
  const scope = createScratch({ root, kind: "run", owner: "retry" });
  for (let i = 0; i < 200; i++) writeFileSync(join(scope.temp, String(i)), "x");
  assert.equal(releaseScratch(scope, true, { deadline: Date.now() - 1 }).pending, true);
  const record = JSON.parse(readFileSync(join(root, "scratch", `${scope.id}.json`)));
  assert.equal(record.pending, true);
  assert.equal(record.pid, 0);
  assert.deepEqual(sweepScratch(root).deleted, [scope.temp]);
});

test("AC4 a Windows locked file stays registered until the lock is released", { skip: process.platform !== "win32" }, async (t) => {
  const root = box(t);
  const scope = createScratch({ root, kind: "run", owner: "locked" });
  const file = join(scope.temp, "locked-file"); writeFileSync(file, "x");
  const script = '$f=[IO.File]::Open($env:LOCKED_FILE,[IO.FileMode]::Open,[IO.FileAccess]::ReadWrite,[IO.FileShare]::None);Write-Output READY;[Console]::ReadLine()|Out-Null;$f.Dispose()';
  const child = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { env: { ...process.env, LOCKED_FILE: file }, stdio: ["pipe", "pipe", "inherit"], windowsHide: true });
  t.after(() => { try { child.kill(); } catch { /* already exited */ } });
  await new Promise((resolve, reject) => { child.stdout.once("data", resolve); child.once("error", reject); });
  assert.equal(releaseScratch(scope).pending, true);
  assert.ok(existsSync(file));
  assert.equal(JSON.parse(readFileSync(join(root, "scratch", `${scope.id}.json`))).pending, true);
  const exited = new Promise((resolve) => child.once("exit", resolve)); child.stdin.end("\n"); await exited;
  assert.deepEqual(sweepScratch(root).deleted, [scope.temp]);
});

test("AC5 child links and a redirected temp root preserve outside data", (t) => {
  const root = box(t);
  const outside = join(root, "outside"); mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "keep");
  const a = createScratch({ root, kind: "run", owner: "link" });
  symlinkSync(outside, join(a.temp, "external"), process.platform === "win32" ? "junction" : "dir");
  assert.equal(releaseScratch(a).deleted, true);
  const b = createScratch({ root, kind: "run", owner: "root-link" });
  rmSync(b.temp, { recursive: true });
  symlinkSync(outside, b.temp, process.platform === "win32" ? "junction" : "dir");
  assert.equal(releaseScratch(b).deleted, true);
  assert.equal(readFileSync(join(outside, "keep"), "utf8"), "keep");
});

test("AC5 invalid ids, metadata and redirected registry roots are retained", (t) => {
  const root = box(t);
  const outside = join(root, "outside"); mkdirSync(outside);
  writeFileSync(join(outside, "keep"), "keep");
  assert.equal(cleanupScratch({ root, id: "../../outside", temp: outside }).deleted, false);
  const scope = createScratch({ root, kind: "run", owner: "valid" });
  const file = join(root, "scratch", `${scope.id}.json`);
  writeFileSync(file, "{}");
  assert.equal(cleanupScratch(scope).pending, true);
  assert.ok(existsSync(scope.temp));
  const invalid = sweepScratch(root, { owner: "valid", endSession: true });
  assert.equal(invalid.pending, 1);
  assert.equal(invalid.errors.length, 1);
  const redirected = join(root, "redirected"); mkdirSync(redirected);
  symlinkSync(outside, join(redirected, "scratch"), process.platform === "win32" ? "junction" : "dir");
  assert.throws(() => createScratch({ root: redirected, kind: "run", owner: "bad" }), /link/);
  assert.deepEqual(readdirSync(outside), ["keep"]);
});

test("AC5 a link above the registry root is accepted while a linked root is refused", (t) => {
  const root = box(t);
  const real = join(root, "real"); mkdirSync(real);
  const linked = join(root, "linked");
  symlinkSync(real, linked, process.platform === "win32" ? "junction" : "dir");
  const scope = createScratch({ root: join(linked, "state"), kind: "run", owner: "above-root-link" });
  assert.ok(existsSync(scope.temp));
  assert.equal(releaseScratch(scope).deleted, true);
  assert.equal(existsSync(scope.temp), false);
  assert.throws(() => createScratch({ root: linked, kind: "run", owner: "root-is-link" }), /link/);
});

test("AC6 repeated cleanup is idempotent and does not trust the supplied temp path", (t) => {
  const root = box(t);
  const scope = createScratch({ root, kind: "run", owner: "repeat" });
  const outside = join(root, "keep"); writeFileSync(outside, "keep");
  assert.equal(cleanupScratch({ ...scope, temp: outside }).deleted, true);
  assert.equal(cleanupScratch(scope).deleted, true);
  assert.ok(existsSync(outside));
});

test("AC4 missing task state and uncertain command launch preserve recovery data", (t) => {
  const root = box(t), task = join(root, "task.json");
  writeFileSync(task, JSON.stringify({ lifecycle: { status: "paused" } }));
  const taskScope = createScratch({ root, kind: "task", taskPath: task, owner: "paused", pid: 0 });
  rmSync(task);
  assert.deepEqual(sweepScratch(root).deleted, []);
  assert.ok(existsSync(taskScope.temp));
  const scope = createScratch({ root, kind: "run", owner: "uncertain", pid: 0 });
  const file = join(root, "scratch", `${scope.id}.json`);
  writeFileSync(file, JSON.stringify({ ...JSON.parse(readFileSync(file)), launching: true }));
  assert.equal(cleanupScratch(scope).pending, true);
  assert.deepEqual(sweepScratch(root).deleted, []);
  assert.ok(existsSync(scope.temp));
});

test("AC4 dead atomic-update remnants are recovered without touching a live writer", (t) => {
  const root = box(t), scope = createScratch({ root, kind: "run", owner: "updates" });
  const base = join(root, "scratch", `${scope.id}.json`);
  const suffix = "12345678-1234-4234-8234-123456789abc.tmp";
  const dead = `${base}.0.${suffix}`, live = `${base}.${process.pid}.${suffix}`;
  writeFileSync(dead, "partial"); writeFileSync(live, "partial");
  sweepScratch(root);
  assert.equal(existsSync(dead), false); assert.ok(existsSync(live));
  rmSync(live); releaseScratch(scope);
});

test("session parent exit does not prove session end", (t) => {
  const root = box(t), scope = createScratch({ root, kind: "session", owner: "shell-mediated", pid: 0 });
  assert.deepEqual(sweepScratch(root).deleted, []);
  assert.ok(existsSync(scope.temp));
  assert.equal(releaseScratch(scope, true, { owner: "shell-mediated" }).deleted, true);
});

test("explicit session end survives routing loss, duplicate starts and owner write failure", (t) => {
  const root = box(t), owner = "codex:ended";
  const a = createScratch({ root, kind: "session", owner }), b = createScratch({ root, kind: "session", owner });
  const other = createScratch({ root, kind: "session", owner: "codex:active" });
  const original = fs.renameSync;
  fs.renameSync = () => { throw new Error("injected ownership write failure"); }; syncBuiltinESMExports();
  try {
    assert.equal(sweepScratch(root, { owner, endSession: true }).pending, 2);
    for (const scope of [a, b]) {
      assert.ok(existsSync(join(root, "scratch", `${scope.id}.ended`)));
      assert.equal(JSON.parse(readFileSync(join(root, "scratch", `${scope.id}.json`))).pending, false);
    }
  } finally { fs.renameSync = original; syncBuiltinESMExports(); }
  assert.equal(sweepScratch(root).deleted.length, 2);
  assert.ok(existsSync(other.temp));
  releaseScratch(other, true, { owner: "codex:active" });
});

test("all duplicate session scopes retain end proof when first deletion consumes deadline", (t) => {
  const root = box(t), owner = "codex:slow-end";
  const scopes = [createScratch({ root, kind: "session", owner }), createScratch({ root, kind: "session", owner })];
  for (const scope of scopes) writeFileSync(join(scope.temp, "slow-data"), "data");
  const originalNow = Date.now, originalRead = fs.readdirSync; let clock = 0;
  Date.now = () => clock;
  fs.readdirSync = (...args) => { const value = originalRead(...args); if (scopes.some(scope => scope.temp === args[0])) clock = 100; return value; };
  syncBuiltinESMExports();
  try {
    const result = sweepScratch(root, { owner, endSession: true, deadline: 50 });
    assert.equal(result.pending, 2);
    for (const scope of scopes) assert.ok(existsSync(join(root, "scratch", `${scope.id}.ended`)));
  } finally { Date.now = originalNow; fs.readdirSync = originalRead; syncBuiltinESMExports(); }
  assert.equal(sweepScratch(root).deleted.length, 2);
  assert.deepEqual(readdirSync(join(root, "scratch")), []);
});

test("legacy ownership is migrated before removal and survives failed rmdir", (t) => {
  const root = box(t), scope = createScratch({ root, kind: "run", owner: "legacy", pid: 0 });
  const sidecar = join(root, "scratch", `${scope.id}.json`), data = join(root, "scratch", scope.id);
  fs.renameSync(sidecar, join(data, "owner.json"));
  const original = fs.rmdirSync;
  fs.rmdirSync = (path, ...args) => { if (path === data) throw new Error("injected rmdir failure"); return original(path, ...args); };
  syncBuiltinESMExports();
  try { assert.equal(cleanupScratch(scope).pending, true); assert.ok(existsSync(sidecar)); }
  finally { fs.rmdirSync = original; syncBuiltinESMExports(); }
  assert.equal(cleanupScratch(scope).deleted, true);
});

test("known failed supervisor spawn is reclaimable and command argv is never persisted", (t) => {
  const root = box(t), scope = createScratch({ root, kind: "run", owner: "failed-spawn" });
  const result = runScratchCommand(scope, { file: process.execPath, args: ["-e", "0", "secret-token-fixture"], cwd: join(root, "missing") });
  assert.notEqual(result.status, 0); assert.ok(result.error);
  for (const name of readdirSync(join(root, "scratch", scope.id))) {
    const path = join(root, "scratch", scope.id, name);
    if (fs.statSync(path).isFile()) assert.equal(readFileSync(path, "utf8").includes("secret-token-fixture"), false);
  }
  assert.equal(releaseScratch(scope).deleted, true);
});

test("final ownership write failure cannot report a successful command", (t) => {
  const root = box(t), scope = createScratch({ root, kind: "run", owner: "final-write-failure" });
  const original = fs.renameSync; let writes = 0;
  fs.renameSync = (...args) => { if (++writes === 2) throw new Error("injected final write failure"); return original(...args); };
  syncBuiltinESMExports();
  try {
    const result = runScratchCommand(scope, { file: process.execPath, args: ["-e", "0"], cwd: process.cwd() });
    assert.notEqual(result.status, 0); assert.match(result.error?.message || "", /injected final write failure/);
  } finally { fs.renameSync = original; syncBuiltinESMExports(); }
  assert.equal(releaseScratch(scope).deleted, true);
});

test("AC6 simultaneous cleaners finish without locks or residual metadata", async (t) => {
  const root = box(t), scope = createScratch({ root, kind: "run", owner: "concurrent", pid: 0 });
  for (let i = 0; i < 300; i++) writeFileSync(join(scope.temp, String(i)), "data");
  const module = new URL("../dist/agent-workflow-scratch.mjs", import.meta.url).href;
  const code = `import {cleanupScratch} from ${JSON.stringify(module)};cleanupScratch(${JSON.stringify(scope)});`;
  await Promise.all([1, 2].map(() => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore" });
    child.once("error", reject); child.once("exit", status => status === 0 ? resolve() : reject(new Error("cleaner failed")));
  })));
  assert.deepEqual(readdirSync(join(root, "scratch")), []);
});

test("AC4 failed child PID publication reports error and waits for the child to stop", (t) => {
  const root = box(t), scope = createScratch({ root, kind: "run", owner: "publish-failure" });
  const preload = join(root, "fail-publish.cjs");
  writeFileSync(preload, `const fs=require('fs');const rename=fs.renameSync;let count=0;fs.renameSync=function(from,to){if(String(from).endsWith('.owner.tmp')&&++count===2)throw Object.assign(new Error('injected publication failure'),{code:'EBUSY'});return rename.apply(this,arguments)};`);
  const result = runScratchCommand(scope, { file: process.execPath, args: ["-e", "setInterval(()=>{},1000)"], cwd: process.cwd(), env: { ...process.env, NODE_OPTIONS: `--require=${JSON.stringify(preload)}` } });
  assert.match(result.error?.message || "", /injected publication failure/);
  assert.notEqual(result.status, 0);
  const record = JSON.parse(readFileSync(join(root, "scratch", `${scope.id}.json`)));
  for (const pid of record.pids) assert.throws(() => process.kill(pid, 0), /./, "published child and supervisor exited");
  assert.equal(releaseScratch(scope).deleted, true);
});

test("AC4 failed directory removal leaves the owner sidecar available for retry", (t) => {
  const root = box(t);
  const scope = createScratch({ root, kind: "run", owner: "interrupted-rmdir" });
  writeFileSync(join(scope.temp, "data"), "x");
  const original = fs.rmdirSync;
  fs.rmdirSync = (path, ...args) => {
    if (path === join(root, "scratch", scope.id)) throw Object.assign(new Error("directory locked"), { code: "EBUSY" });
    return original(path, ...args);
  };
  syncBuiltinESMExports();
  try {
    assert.equal(releaseScratch(scope).pending, true);
    assert.ok(existsSync(join(root, "scratch", `${scope.id}.json`)));
    assert.equal(existsSync(scope.temp), false);
  } finally { fs.rmdirSync = original; syncBuiltinESMExports(); }
  assert.deepEqual(sweepScratch(root).deleted, [scope.temp]);
});

test("AC4 killing the CLI does not reclaim the surviving command's scratch", async (t) => {
  const root = box(t);
  const module = new URL("../dist/agent-workflow-scratch.mjs", import.meta.url).href;
  const ready = join(root, "ready.json"), descriptor = join(root, "scope.json");
  const command = `require('fs').writeFileSync(${JSON.stringify(ready)},JSON.stringify({pid:process.pid,temp:require('os').tmpdir()}));setInterval(()=>{},1000)`;
  const code = `import {createScratch,runScratchCommand} from ${JSON.stringify(module)};import {writeFileSync} from 'node:fs';const s=createScratch({root:${JSON.stringify(root)},kind:'run',owner:'orphan-cli'});writeFileSync(${JSON.stringify(descriptor)},JSON.stringify(s));runScratchCommand(s,{file:process.execPath,args:['-e',${JSON.stringify(command)}],cwd:process.cwd()});`;
  const parent = spawn(process.execPath, ["--input-type=module", "-e", code], { stdio: "ignore" });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  let childPid;
  t.after(() => { try { parent.kill(); } catch { /* exited */ } if (childPid) try { process.kill(childPid); } catch { /* exited */ } });
  for (let i = 0; i < 100 && !existsSync(ready); i++) await sleep(50);
  assert.ok(existsSync(ready), "the real command must have started");
  const scope = JSON.parse(readFileSync(descriptor));
  childPid = JSON.parse(readFileSync(ready)).pid;
  const owner = JSON.parse(readFileSync(join(root, "scratch", `${scope.id}.json`)));
  assert.ok(owner.pids.includes(childPid), "the real command PID is registered before reclamation");
  const exit = new Promise((resolve) => parent.once("exit", resolve)); parent.kill(); await exit;
  let surviving = true;
  try { process.kill(childPid, 0); } catch { surviving = false; }
  if (!surviving) {
    assert.deepEqual(sweepScratch(root).deleted, [scope.temp], "Windows may terminate the synchronous process job with its caller");
    return;
  }
  assert.deepEqual(sweepScratch(root).deleted, []);
  assert.ok(existsSync(scope.temp));
  process.kill(childPid);
  let deleted = false;
  for (let i = 0; i < 100 && !deleted; i++) { await sleep(50); deleted = sweepScratch(root).deleted.length > 0; }
  assert.ok(deleted, "scratch is reclaimed after the command and supervisor exit");
});
