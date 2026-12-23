import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import fs, { existsSync, mkdirSync, mkdtempSync, readFileSync, readlinkSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { syncBuiltinESMExports } from "node:module";
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { sourceModule } from "./source-module.mjs";
import { blocked, cliBundle, GIT_ENV, hookBundle, lockPath, sandbox } from "./helpers/worktree.mjs";

// The state lock itself, and how a Stop counts its blocks while the state or its busy counter stays locked.

test("a state lock whose owner process is gone, or that never recorded an owner, is reclaimed at once", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  const lock = lockPath(box);
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "gone", pid: Number(dead.stdout), hostname: hostname(), acquired_at: new Date().toISOString() }));
  let started = Date.now();
  assert.equal(box.stop().decision, "block");
  assert.ok(Date.now() - started < 4000, "a dead owner's lock is not waited out");
  assert.equal(existsSync(lock), false);
  mkdirSync(lock);
  const past = new Date(Date.now() - 60000);
  utimesSync(lock, past, past);
  started = Date.now();
  assert.equal(box.cli(["review-mark", "--skip-reason", "comment only"]).status, 0);
  assert.ok(Date.now() - started < 4000, "an ownerless lock older than a few seconds is left over");
});

test("a waiter that judged a lock left over does not remove the lock another waiter took in the meantime", async (t) => {
  const { withFileLock, LockBusyError } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const owner = join(lock, "owner");
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lock);
  writeFileSync(owner, JSON.stringify({ token: "gone", pid: Number(dead.stdout), hostname: hostname(), acquired_at: new Date().toISOString() }));
  // Right after this waiter reads the dead owner, a second waiter reclaims the lock and takes it.
  const original = fs.readFileSync;
  let swapped = false;
  fs.readFileSync = function (path, ...rest) {
    const content = original.call(this, path, ...rest);
    if (!swapped && String(path) === owner) {
      swapped = true;
      rmSync(lock, { recursive: true, force: true });
      mkdirSync(lock);
      writeFileSync(owner, JSON.stringify({ token: "successor", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
    }
    return content;
  };
  syncBuiltinESMExports();
  let entered = false;
  try {
    assert.throws(() => withFileLock(lock, () => { entered = true; }, { waitMs: 300 }), (error) => error instanceof LockBusyError);
  } finally { fs.readFileSync = original; syncBuiltinESMExports(); }
  assert.equal(swapped, true);
  assert.equal(entered, false, "both waiters would be inside the critical section");
  assert.equal(JSON.parse(readFileSync(owner, "utf8")).token, "successor");
});

// Windows keeps a deleted directory "delete pending" while another process still holds a handle inside it (a waiter
// reading the owner record), and creating the same name meanwhile fails with EPERM or EACCES instead of EEXIST.
async function withWindowsFaults(t, faults, run) {
  const { withFileLock } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const originals = { mkdirSync: fs.mkdirSync, writeFileSync: fs.writeFileSync };
  const left = { ...faults };
  fs.mkdirSync = function (path, ...rest) {
    if (String(path) === lock && left.mkdir?.length) { const code = left.mkdir.shift(); throw Object.assign(new Error(`${code}: simulated`), { code }); }
    return originals.mkdirSync.call(this, path, ...rest);
  };
  fs.writeFileSync = function (path, ...rest) {
    if (String(path).startsWith(join(lock, "owner")) && left.owner?.length) { const code = left.owner.shift(); throw Object.assign(new Error(`${code}: simulated`), { code }); }
    return originals.writeFileSync.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  const platform = Object.getOwnPropertyDescriptor(process, "platform");
  Object.defineProperty(process, "platform", { ...platform, value: faults.platform ?? "win32" });
  try { return run(withFileLock, lock, left); }
  finally {
    Object.defineProperty(process, "platform", platform);
    Object.assign(fs, originals);
    syncBuiltinESMExports();
  }
}

test("on Windows a lock directory that cannot be created yet (EPERM, EACCES, EBUSY while the last one is still being deleted) is waited for, not an error", async (t) => {
  await withWindowsFaults(t, { mkdir: ["EPERM", "EACCES", "EBUSY"] }, (withFileLock, lock, left) => {
    assert.equal(withFileLock(lock, () => "entered", { waitMs: 2000 }), "entered");
    assert.deepEqual(left.mkdir, [], "every simulated failure was retried");
    assert.equal(existsSync(lock), false, "the lock is released afterwards");
  });
});

test("on Windows an owner record that cannot be written right after the lock directory was created is retried, and no ownerless lock is left behind", async (t) => {
  await withWindowsFaults(t, { owner: ["EPERM"] }, (withFileLock, lock, left) => {
    const started = Date.now();
    assert.equal(withFileLock(lock, () => JSON.parse(readFileSync(join(lock, "owner"), "utf8")).pid, { waitMs: 2000 }), process.pid);
    assert.deepEqual(left.owner, []);
    assert.ok(Date.now() - started < 1500, "the retry did not wait for an ownerless lock to age out");
    assert.equal(existsSync(lock), false);
  });
});

test("elsewhere a lock directory that cannot be created for lack of permission fails at once, as before", async (t) => {
  await withWindowsFaults(t, { mkdir: ["EACCES"], platform: "linux" }, (withFileLock, lock) => {
    const started = Date.now();
    assert.throws(() => withFileLock(lock, () => "entered", { waitMs: 2000 }), (error) => error.code === "EACCES");
    assert.ok(Date.now() - started < 1000, "a permanent permission error is not waited out");
  });
});

test("a lock whose pid now belongs to a process started later, or to an earlier boot, is reclaimed", { skip: process.platform !== "linux" && "process start time and boot id are read from Linux /proc" }, async (t) => {
  const { withFileLock } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const bootId = readFileSync("/proc/sys/kernel/random/boot_id", "utf8").trim();
  const recorded = withFileLock(lock, () => JSON.parse(readFileSync(join(lock, "owner"), "utf8")));
  assert.equal(recorded.boot_id, bootId);
  assert.match(recorded.start_time, /^\d+$/);
  for (const stale of [{ start_time: "1", boot_id: bootId }, { start_time: recorded.start_time, boot_id: "00000000-0000-0000-0000-000000000000" }]) {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), JSON.stringify({ token: "reused", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString(), ...stale }));
    assert.equal(withFileLock(lock, () => "entered", { waitMs: 300 }), "entered", JSON.stringify(stale));
  }
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "live", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString(), start_time: recorded.start_time, boot_id: bootId }));
  assert.throws(() => withFileLock(lock, () => "entered", { waitMs: 300 }), /held by another/);
});

test("a lock held by a zombie process is reclaimed", { skip: process.platform !== "linux" && "process state is read from Linux /proc" }, async (t) => {
  const { withFileLock } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  // The parent blocks its event loop, so it never reaps the child that exits at once.
  const parent = spawn(process.execPath, ["-e", "const c=require('child_process').spawn(process.execPath,['-e','']);process.stdout.write(String(c.pid)+'\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,30000)"], { stdio: ["ignore", "pipe", "ignore"] });
  t.after(() => parent.kill("SIGKILL"));
  const zombie = await new Promise((resolve) => parent.stdout.once("data", (chunk) => resolve(Number(String(chunk).trim()))));
  for (let i = 0; i < 100 && !/^\d+ \(.*\) Z/s.test(readFileSync(`/proc/${zombie}/stat`, "utf8")); i++) await new Promise((resolve) => setTimeout(resolve, 50));
  assert.match(readFileSync(`/proc/${zombie}/stat`, "utf8"), /^\d+ \(.*\) Z/s, "the holder must be a zombie");
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "zombie", pid: zombie, hostname: hostname(), acquired_at: new Date().toISOString() }));
  assert.equal(withFileLock(lock, () => "entered", { waitMs: 300 }), "entered");
});

test("a lock from another pid namespace is judged by age, not by whether its pid exists here", { skip: process.platform !== "linux" && "the pid namespace is read from Linux /proc" }, async (t) => {
  const { withFileLock, LockBusyError } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const namespace = readlinkSync("/proc/self/ns/pid");
  assert.match(namespace, /^pid:\[\d+\]$/);
  assert.equal(withFileLock(lock, () => JSON.parse(readFileSync(join(lock, "owner"), "utf8")).pid_ns), namespace);
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "elsewhere", pid: Number(dead.stdout), hostname: hostname(), pid_ns: "pid:[1]", acquired_at: new Date().toISOString() }));
  assert.throws(() => withFileLock(lock, () => "entered", { waitMs: 300 }), (error) => error instanceof LockBusyError, "a pid that does not exist here may be alive in its own namespace");
  const past = new Date(Date.now() - 6 * 60 * 1000);
  utimesSync(lock, past, past);
  assert.equal(withFileLock(lock, () => "entered", { waitMs: 300 }), "entered", "past 5 minutes age decides");
});

test("a leftover reclaim guard expires after 2 seconds, inside the hook's 5-second wait", async (t) => {
  const { withFileLock } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "gone", pid: Number(dead.stdout), hostname: hostname(), acquired_at: new Date().toISOString() }));
  mkdirSync(`${lock}.reclaim`);
  const past = new Date(Date.now() - 3000);
  utimesSync(`${lock}.reclaim`, past, past);
  assert.equal(withFileLock(lock, () => "entered", { waitMs: 300 }), "entered");
});

test("a waiter that judged the reclaim guard left over does not remove a guard another waiter created meanwhile", async (t) => {
  const { withFileLock, LockBusyError } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const guard = `${lock}.reclaim`;
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "gone", pid: Number(dead.stdout), hostname: hostname(), acquired_at: new Date().toISOString() }));
  mkdirSync(guard);
  writeFileSync(join(guard, "token"), "old");
  const past = new Date(Date.now() - 10000);
  utimesSync(guard, past, past);
  // After this waiter has judged the old guard left over from its mtime, and before it reads the
  // token again, another waiter replaces the guard with its own.
  const original = fs.statSync;
  let swapped = false;
  fs.statSync = function (path, ...rest) {
    const stats = original.call(this, path, ...rest);
    if (!swapped && String(path) === guard) {
      swapped = true;
      rmSync(guard, { recursive: true, force: true });
      mkdirSync(guard);
      writeFileSync(join(guard, "token"), "new");
    }
    return stats;
  };
  syncBuiltinESMExports();
  try {
    assert.throws(() => withFileLock(lock, () => "entered", { waitMs: 300 }), (error) => error instanceof LockBusyError);
  } finally { fs.statSync = original; syncBuiltinESMExports(); }
  assert.equal(swapped, true);
  assert.equal(readFileSync(join(guard, "token"), "utf8"), "new", "the other waiter's guard must survive");
});

test("a reclaim whose guard was removed and recreated by another waiter does not remove the new guard when it finishes", async (t) => {
  const { withFileLock } = await sourceModule("src/core.ts");
  const base = mkdtempSync(join(tmpdir(), "agent-workflow-lock-"));
  t.after(() => rmSync(base, { recursive: true, force: true }));
  const lock = join(base, "state.json.lock");
  const guard = `${lock}.reclaim`;
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "gone", pid: Number(dead.stdout), hostname: hostname(), acquired_at: new Date().toISOString() }));
  // While this waiter holds its guard, another waiter judges that guard left over and replaces it.
  const original = fs.statSync;
  let swapped = false;
  fs.statSync = function (path, ...rest) {
    if (!swapped && String(path) === lock && existsSync(join(guard, "token"))) {
      swapped = true;
      rmSync(guard, { recursive: true, force: true });
      mkdirSync(guard);
      writeFileSync(join(guard, "token"), "other");
    }
    return original.call(this, path, ...rest);
  };
  syncBuiltinESMExports();
  try {
    assert.equal(withFileLock(lock, () => "entered", { waitMs: 2000 }), "entered");
  } finally { fs.statSync = original; syncBuiltinESMExports(); }
  assert.equal(swapped, true);
  assert.equal(readFileSync(join(guard, "token"), "utf8"), "other", "the other waiter's guard must survive");
});

test("stop-check blocks with an explanation when the state stays locked, and counts those blocks", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const lock = lockPath(box);
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "live", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
  const started = Date.now();
  const first = box.stop({ stop_hook_active: false });
  assert.ok(Date.now() - started < 12000, "the hook gives up on the lock well before the platform timeout");
  assert.equal(first.decision, "block");
  assert.match(first.reason, /占用/);
  assert.match(first.reason, /連續第 1 次擋下/);
  for (let n = 2; n <= 5; n++) {
    const held = box.stop({ turn_id: "turn-" + n, stop_hook_active: false });
    assert.equal(held.decision, "block");
    assert.match(held.reason, new RegExp(`連續第 ${n} 次擋下`));
    if (n === 5) {
      assert.match(held.reason, /轉人工處理/);
      assert.match(held.reason, /占用/);
      assert.doesNotMatch(held.reason, /刪除/);
    }
  }
  const report = box.stop({ turn_id: "turn-5", stop_hook_active: true });
  assert.equal(blocked(report), false);
  assert.match(report.systemMessage, /轉人工處理/);
  assert.match(report.systemMessage, /占用/);
  assert.ok(existsSync(lock));
  rmSync(lock, { recursive: true });
  const free = box.stop({ stop_hook_active: true });
  assert.equal(free.decision, "block");
  assert.doesNotMatch(free.reason, /占用/);
});

test("a busy state interrupts the streak, including when canceled with the lock still held", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "changed\n");
  const stop = () => box.stop({ terminationReason: "NO_TOOL_CALL" }, "Antigravity");
  const lock = lockPath(box);
  for (const canceled of [false, true]) {
    assert.match(stop().reason, /連續第 1 次擋下/);
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), JSON.stringify({ token: "live", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
    assert.match(stop().reason, /占用.*\n.*連續第 1 次擋下/);
    if (canceled) {
      assert.deepEqual(box.stop({ terminationReason: "USER_CANCELED" }, "Antigravity"), { decision: "stop" });
      assert.match(stop().reason, /占用.*\n.*連續第 1 次擋下/);
    }
    rmSync(lock, { recursive: true });
  }
  assert.match(stop().reason, /連續第 1 次擋下/);
});

test("without a session id the turn bounds both ordinary and concurrent busy blocks", async (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "changed\n");
  const payload = { hook_event_name: "Stop", cwd: box.repo, session_id: undefined, turn_id: "one" };
  assert.match(box.stop(payload).reason, /連續第 1 次擋下/);
  assert.match(box.stop(payload).reason, /連續第 2 次擋下/);
  assert.match(box.stop({ ...payload, stop_hook_active: false }).reason, /連續第 1 次擋下/);
  assert.match(box.stop({ ...payload, turn_id: "two" }).reason, /連續第 1 次擋下/);
  const lock = lockPath(box);
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ token: "live", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
  const counts = await Promise.all(Array.from({ length: 4 }, () => new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [hookBundle, "stop-check", "--platform", "Codex", "--state-root", box.state], { env: box.env, cwd: box.repo });
    let out = "", err = "";
    child.stdout.on("data", chunk => { out += chunk; });
    child.stderr.on("data", chunk => { err += chunk; });
    child.on("error", reject);
    child.on("close", code => code === 0 ? resolve(out) : reject(new Error(err)));
    child.stdin.end(JSON.stringify(payload));
  })));
  assert.deepEqual(counts.map(out => JSON.parse(out).reason.match(/連續第 (\d+) 次擋下/)?.[1]).sort(), ["1", "2", "3", "4"]);
  assert.match(box.stop({ ...payload, turn_id: "two" }).reason, /占用.*\n.*連續第 1 次擋下/);
});

test("a locked busy counter cannot override a pause, a failed check or a pass", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "changed\n");
  assert.equal(box.review().status, 0);
  assert.equal(box.fail().status, 3);
  const file = box.stateFile() + ".busy";
  writeFileSync(file, JSON.stringify({ count: 1 }));
  mkdirSync(file + ".lock");
  writeFileSync(join(file + ".lock", "owner"), JSON.stringify({ token: "active", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
  assert.match(box.stop().reason, /exit 3.*node check\.js/);
  assert.equal(box.cli(["pause", "--reason", "waiting for details"]).status, 0);
  assert.match(box.stop().systemMessage, /waiting for details/);
  assert.equal(box.pass().status, 0);
  assert.equal(blocked(box.stop()), false);
  assert.ok(existsSync(file + ".lock"));
});

test("a delayed busy counter cleanup interrupts ordinary blocks exactly once", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "changed\n");
  for (let n = 1; n <= 4; n++) assert.equal(box.stop().decision, "block");
  const file = box.stateFile() + ".busy";
  writeFileSync(file, JSON.stringify({ count: 1, at: new Date().toISOString() }));
  mkdirSync(file + ".lock");
  writeFileSync(join(file + ".lock", "owner"), JSON.stringify({ token: "active", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
  assert.match(box.stop().reason, /連續第 1 次擋下/);
  assert.match(box.stop().reason, /連續第 2 次擋下/);
  rmSync(file + ".lock", { recursive: true });
  assert.match(box.stop().reason, /連續第 3 次擋下/);
  assert.equal(existsSync(file), false);
  assert.match(box.stop().reason, /連續第 4 次擋下/);
  assert.match(box.stop().reason, /停止自動重試/);
  assert.match(box.stop().systemMessage, /未完成/);
});

test("a locked busy counter and a busy worktree allow reporting an incomplete check", (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "changed\n");
  const before = readFileSync(box.stateFile(), "utf8");
  for (const lock of [lockPath(box), box.stateFile() + ".busy.lock"]) {
    mkdirSync(lock);
    writeFileSync(join(lock, "owner"), JSON.stringify({ token: "active", pid: process.pid, hostname: hostname(), acquired_at: new Date().toISOString() }));
  }
  const response = box.stop();
  assert.equal(blocked(response), false);
  assert.match(response.systemMessage, /占用.*無法記錄.*未完成/);
  assert.equal(readFileSync(box.stateFile(), "utf8"), before);
});

test("concurrent recorders do not lose each other's records", async (t) => {
  const box = sandbox(t);
  box.start();
  box.write("src/app.js", "export const value = 2;\n");
  const env = { ...process.env, ...GIT_ENV, AGENT_WORKFLOW_STATE_ROOT: box.state };
  const runs = Array.from({ length: 8 }, (_, index) => new Promise((resolve) => {
    const child = spawn(process.execPath, [cliBundle, "review-mark", "--skip-reason", `reason ${index}`], { cwd: box.repo, env, stdio: ["ignore", "ignore", "pipe"] });
    let stderr = "";
    child.stderr.on("data", (chunk) => { stderr += chunk; });
    child.on("close", (code) => resolve({ code, stderr }));
  }));
  const results = await Promise.all(runs);
  // A failing recorder's own error is the evidence of which race it lost, so it is part of the failure message.
  assert.deepEqual(results.map((result) => result.code), Array(8).fill(0), results.filter((result) => result.code !== 0).map((result) => result.stderr).join("\n---\n"));
  const reasons = JSON.parse(readFileSync(box.stateFile(), "utf8")).reviews.map((record) => record.reason).sort();
  assert.deepEqual(reasons, Array.from({ length: 8 }, (_, index) => `reason ${index}`).sort());
});
