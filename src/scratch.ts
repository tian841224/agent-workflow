// Single-command scratch for final-check: each run gets its own TEMP directory, a supervisor that
// registers the command's PIDs, and an owner record so a later run can reclaim the directory of
// a run whose process died before cleaning up.
import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { dirname, join, resolve } from "node:path";
import { linkedWithin } from "./path-guard.js";

export type Scratch = { root: string; id: string; temp: string };
// v7 also wrote "task" and "session" scopes. They are still parsed so their records stay readable,
// but only "run" scopes are ever reclaimed: the others outlived their command on purpose.
type Owner = { version: 1; id: string; kind: string; owner: string; pid: number; pids?: number[]; launching?: boolean; uptime: number; pending: boolean };
export type CleanupResult = { deleted: boolean; pending: boolean; error?: string };
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function defaultRoot(): string { return resolve(process.env.AGENT_WORKFLOW_SCRATCH_ROOT || process.env.AGENT_WORKFLOW_STATE_ROOT || join(homedir(), ".agent-workflow")); }

// The registry root bounds the link check (see linkedWithin); child links are unlinked by the cleaner itself.
function checkedDirectory(path: string, root: string): void {
  const link = linkedWithin(path, [root]);
  if (link) throw new Error(`scratch root contains a link: ${link}`);
}
function directory(scope: Scratch): string {
  if (!ID.test(scope.id)) throw new Error("invalid scratch id");
  const base = join(resolve(scope.root), "scratch");
  checkedDirectory(base, scope.root);
  const dir = join(base, scope.id);
  checkedDirectory(dir, scope.root);
  return dir;
}
function metadata(scope: Scratch): string { return join(dirname(directory(scope)), `${scope.id}.json`); }
function readOwner(scope: Scratch): Owner {
  const sidecar = metadata(scope);
  const file = existsSync(sidecar) ? sidecar : join(directory(scope), "owner.json");
  if (lstatSync(file).isSymbolicLink()) throw new Error("scratch owner is a link");
  const value = JSON.parse(readFileSync(file, "utf8")) as Owner;
  if (value.version !== 1 || value.id !== scope.id || typeof value.kind !== "string" || typeof value.owner !== "string" || !value.owner || !Number.isSafeInteger(value.pid) || value.pid < 0 || !Number.isFinite(value.uptime) || value.uptime < 0 || typeof value.pending !== "boolean" || (value.pids !== undefined && (!Array.isArray(value.pids) || value.pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)))) throw new Error("invalid scratch owner");
  return value;
}
function writeOwner(scope: Scratch, owner: Owner): void {
  const file = metadata(scope);
  const temporary = `${file}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(temporary, JSON.stringify(owner), { flag: "wx" });
  try { renameSync(temporary, file); }
  catch (error) { try { unlinkSync(temporary); } catch { /* a later cleanup can retry */ } throw error; }
}
function alive(owner: Owner): boolean {
  if (uptime() < owner.uptime) return false;
  return [owner.pid, ...(owner.pids || [])].some(pidAlive);
}
function pidAlive(pid: number): boolean {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; }
  catch (error) { return (error as NodeJS.ErrnoException).code !== "ESRCH"; }
}

export function createScratch(options: { root?: string; owner: string; pid?: number }): Scratch {
  if (typeof options.owner !== "string" || !options.owner || (options.pid !== undefined && (!Number.isSafeInteger(options.pid) || options.pid < 0))) throw new Error("invalid scratch owner options");
  const root = resolve(options.root || defaultRoot());
  const id = randomUUID();
  const scope = { root, id, temp: join(root, "scratch", id, "temp") };
  const dir = directory(scope);
  mkdirSync(root, { recursive: true });
  const mkdirChild = (path: string): void => {
    try { mkdirSync(path); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST" || !lstatSync(path).isDirectory()) throw error; }
  };
  mkdirChild(dirname(dir));
  writeOwner(scope, { version: 1, id, kind: "run", owner: options.owner, pid: options.pid ?? process.pid, uptime: uptime(), pending: false });
  mkdirChild(dir);
  mkdirChild(scope.temp);
  return scope;
}

export function scratchEnv(scope: Scratch, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  readOwner(scope);
  const temp = join(directory(scope), "temp");
  return { ...env, TEMP: temp, TMP: temp, TMPDIR: temp };
}

// A completed command releases its process lease and removes its scratch.
export function releaseScratch(scope: Scratch, options: { deadline?: number } = {}): CleanupResult {
  try {
    const owner = readOwner(scope);
    if (owner.launching) return { deleted: false, pending: true, error: "scratch command launch is uncertain" };
    if ((owner.pids || []).some((pid) => pid !== process.pid && pidAlive(pid))) return { deleted: false, pending: true, error: "scratch command is still running" };
    if (owner.pid !== process.pid && alive(owner)) return { deleted: false, pending: true, error: "scratch is in use" };
    owner.pid = 0;
    owner.pids = [];
    owner.pending = true;
    writeOwner(scope, owner);
    return cleanupScratch(scope, options);
  } catch (error) { return { deleted: false, pending: true, error: String((error as Error).message) }; }
}

// UUID scopes are never reused. Concurrent cleaners only remove, and preserve provenance until
// the data is gone; they never rewrite metadata or reclaim a potentially live writer's scope.
export function cleanupScratch(scope: Scratch, options: { deadline?: number } = {}): CleanupResult {
  try {
    const dir = directory(scope);
    if (!existsSync(dir) && !existsSync(metadata(scope))) return { deleted: true, pending: false };
    const owner = readOwner(scope);
    if (owner.launching) return { deleted: false, pending: true, error: "scratch command launch is uncertain" };
    if ((owner.pid !== process.pid && alive(owner)) || (owner.pids || []).some((pid) => pid !== process.pid && pidAlive(pid))) return { deleted: false, pending: true, error: "scratch is in use" };
    if (!existsSync(metadata(scope))) {
      // Exclusive hard-link migration cannot publish after a concurrent cleaner removes the
      // legacy source, unlike a delayed write/rename that could resurrect a removed sidecar.
      try { linkSync(join(dir, "owner.json"), metadata(scope)); }
      catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
    }
    const deadline = options.deadline ?? Infinity;
    const remove = (path: string): void => {
      if (Date.now() >= deadline) throw new Error("scratch cleanup time budget reached");
      try {
        const stat = lstatSync(path);
        if (stat.isSymbolicLink()) { unlinkSync(path); return; }
        if (!stat.isDirectory()) { rmSync(path, { force: true }); return; }
        for (const name of readdirSync(path)) remove(join(path, name));
        rmdirSync(path);
      } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    };
    if (existsSync(dir)) remove(dir);
    // The owner sidecar outlives directory removal, preserving retry provenance after interruption.
    unlinkSync(metadata(scope));
    return { deleted: true, pending: false };
  } catch (error) {
    try { if (!existsSync(directory(scope)) && !existsSync(metadata(scope))) return { deleted: true, pending: false }; } catch { /* invalid root remains pending */ }
    return { deleted: false, pending: true, error: String((error as Error).message) };
  }
}

// Reclaims run scopes whose processes are gone (a killed final-check, a crashed supervisor) and dead
// atomic-update remnants. Scopes of any other kind and scopes with a live process are left alone.
export function sweepScratch(root = defaultRoot(), options: { deadline?: number } = {}): { deleted: string[]; pending: number; errors: string[] } {
  const result = { deleted: [] as string[], pending: 0, errors: [] as string[] };
  const base = join(resolve(root), "scratch");
  const deadline = options.deadline ?? Infinity;
  try {
    checkedDirectory(base, root);
    if (!existsSync(base)) return result;
    const names = readdirSync(base);
    // Atomic-update remnants encode the writer PID and UUID; never touch a live writer.
    for (const name of names) {
      if (Date.now() >= deadline) return result;
      const match = /^([0-9a-f-]+)\.json\.(\d+)\.([0-9a-f-]+)\.tmp$/.exec(name);
      if (!match || !ID.test(match[1]) || !ID.test(match[3]) || pidAlive(Number(match[2]))) continue;
      try { unlinkSync(join(base, name)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.errors.push(String((error as Error).message)); }
    }
    for (const id of [...new Set(names.map((name) => name.replace(/\.json$/, "")))].filter((value) => ID.test(value))) {
      if (Date.now() >= deadline) break;
      const scope = { root: resolve(root), id, temp: join(base, id, "temp") };
      try {
        const owner = readOwner(scope);
        if (owner.kind !== "run" || owner.launching || alive(owner)) continue;
        const cleaned = cleanupScratch(scope, options);
        if (cleaned.deleted) result.deleted.push(scope.temp);
        else { result.pending++; if (cleaned.error) result.errors.push(cleaned.error); }
      } catch (error) { result.pending++; result.errors.push(String((error as Error).message)); }
    }
  } catch (error) { result.errors.push(String((error as Error).message)); }
  return result;
}

// The supervisor stays alive while the command runs and registers the real child PID too.
// A killed CLI must not make its still-running command's temporary files eligible for recovery.
// The command stays in the caller's process group, so a platform that ends a tool call by killing
// that group ends the command too.
const SUPERVISOR = `const fs=require('node:fs'),cp=require('node:child_process');
const c=JSON.parse(fs.readFileSync(0,'utf8'));
const owner=JSON.parse(fs.readFileSync(c.meta,'utf8'));
function publish(){const p=c.outcome+'.owner.tmp';fs.writeFileSync(p,JSON.stringify(owner));fs.renameSync(p,c.meta)}
owner.pids=[...(owner.pids||[]),process.pid];publish();
const child=cp.spawn(c.file,c.args,{cwd:c.cwd,stdio:'inherit',windowsVerbatimArguments:c.verbatim,windowsHide:true});
let error;
child.on('error',e=>{error={message:e.message,code:e.code}});
child.on('close',(status,signal)=>{fs.writeFileSync(c.outcome,JSON.stringify({status,signal,error}));process.exitCode=status===null?1:status});
try{if(child.pid)owner.pids.push(child.pid);owner.launching=false;publish()}
catch(e){error={message:e.message,code:e.code};child.kill('SIGKILL')}
`;

export function runScratchCommand(scope: Scratch, options: { file: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv; maxBuffer?: number; verbatim?: boolean; inherit?: boolean }): { status: number | null; stdout: Buffer; stderr: Buffer; error?: Error } {
  const dir = directory(scope);
  const owner = readOwner(scope);
  const script = join(dir, "supervisor.cjs"), outcome = join(dir, "outcome.json");
  const cwd = resolve(options.cwd);
  writeFileSync(script, SUPERVISOR);
  const input = JSON.stringify({ file: options.file, args: options.args, cwd, verbatim: options.verbatim, meta: metadata(scope), outcome });
  // A crash between OS spawn and child PID publication cannot prove that no child survived.
  // Preserve that scope conservatively until a completed outcome resolves the uncertainty.
  writeOwner(scope, { ...owner, launching: true });
  const result = spawnSync(process.execPath, [script], { cwd, input, env: scratchEnv(scope, options.env), maxBuffer: options.maxBuffer, windowsHide: true, ...(options.inherit ? { stdio: ["pipe", "inherit", "inherit"] as ["pipe", "inherit", "inherit"] } : {}) });
  const stdout = result.stdout || Buffer.alloc(0), stderr = result.stderr || Buffer.alloc(0);
  if (result.error) {
    if (!result.pid) writeOwner(scope, { ...owner, launching: false });
    return { status: result.status || 1, stdout, stderr, error: result.error };
  }
  try {
    const observed = JSON.parse(readFileSync(outcome, "utf8")) as { status: number | null; error?: { message: string; code?: string }};
    const finished = readOwner(scope);
    writeOwner(scope, { ...finished, launching: false });
    return { status: observed.error ? (observed.status || 1) : observed.status, stdout, stderr, ...(observed.error ? { error: Object.assign(new Error(observed.error.message), { code: observed.error.code }) } : {}) };
  } catch (error) { return { status: result.status || 1, stdout, stderr, error: new Error(`scratch command result unavailable: ${String((error as Error).message)}`) }; }
}
