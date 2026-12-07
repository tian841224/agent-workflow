import { randomUUID } from "node:crypto";
import { spawnSync } from "node:child_process";
import { existsSync, linkSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir, uptime } from "node:os";
import { dirname, join, resolve } from "node:path";

export type ScratchKind = "run" | "task" | "session";
export type Scratch = { root: string; id: string; temp: string };
type Owner = { version: 1; id: string; kind: ScratchKind; owner: string; taskPath?: string; pid: number; pids?: number[]; launching?: boolean; uptime: number; pending: boolean; error?: string };
export type CleanupResult = { deleted: boolean; pending: boolean; error?: string };
const ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function defaultRoot(): string { return resolve(process.env.AGENT_WORKFLOW_SCRATCH_ROOT || process.env.AGENT_WORKFLOW_STATE_ROOT || join(homedir(), ".agent-workflow")); }

// Refuses a link anywhere from `path` up to and including the registry root, so a redirected registry
// never leads deletion outside it; child links are unlinked by the cleaner itself. Ancestors above the
// root belong to the system or the user who chose the root (macOS keeps temp under the `/var` link).
function checkedDirectory(path: string, root: string): void {
  const top = resolve(root);
  for (let current = resolve(path); ; current = dirname(current)) {
    if (existsSync(current) && lstatSync(current).isSymbolicLink()) throw new Error(`scratch root contains a link: ${current}`);
    if (current === top || dirname(current) === current) break;
  }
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
  if (value.version !== 1 || value.id !== scope.id || !["run", "task", "session"].includes(value.kind) || typeof value.owner !== "string" || !value.owner || !Number.isSafeInteger(value.pid) || value.pid < 0 || !Number.isFinite(value.uptime) || value.uptime < 0 || typeof value.pending !== "boolean" || (value.taskPath !== undefined && typeof value.taskPath !== "string") || (value.pids !== undefined && (!Array.isArray(value.pids) || value.pids.some((pid) => !Number.isSafeInteger(pid) || pid <= 0)))) throw new Error("invalid scratch owner");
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
export function createScratch(options: { root?: string; kind: ScratchKind; owner: string; taskPath?: string; pid?: number }): Scratch {
  if (!["run", "task", "session"].includes(options.kind) || typeof options.owner !== "string" || !options.owner || (options.pid !== undefined && (!Number.isSafeInteger(options.pid) || options.pid < 0))) throw new Error("invalid scratch owner options");
  const taskPath = options.taskPath ? canonicalTask(options.taskPath) : undefined;
  if (options.kind === "task" && !taskPath) throw new Error("task scratch requires taskPath");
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
  writeOwner(scope, { version: 1, id, kind: options.kind, owner: options.owner, ...(taskPath ? { taskPath } : {}), pid: options.pid ?? process.pid, uptime: uptime(), pending: false });
  mkdirChild(dir);
  mkdirChild(scope.temp);
  return scope;
}

export function scratchEnv(scope: Scratch, env: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  readOwner(scope);
  const temp = join(directory(scope), "temp");
  return { ...env, TEMP: temp, TMP: temp, TMPDIR: temp };
}

export function reuseSessionScratch(scope: Scratch, root: string, expectedOwner: string): Scratch | undefined {
  try {
    if (resolve(scope.root) !== resolve(root)) return undefined;
    const owner = readOwner(scope), dir = directory(scope), temp = join(dir, "temp");
    if (owner.kind !== "session" || owner.owner !== expectedOwner || owner.pending || existsSync(join(dirname(dir), `${scope.id}.ended`)) || !lstatSync(temp).isDirectory()) return undefined;
    return { root: resolve(root), id: scope.id, temp };
  } catch { return undefined; }
}

// A completed command releases its process lease; task scratch remains until terminal lifecycle.
export function releaseScratch(scope: Scratch, cleanup = true, options: { deadline?: number; owner?: string } = {}): CleanupResult {
  try {
    const owner = readOwner(scope);
    if (options.owner !== undefined && owner.owner !== options.owner) throw new Error("scratch owner mismatch");
    if (owner.launching) return { deleted: false, pending: true, error: "scratch command launch is uncertain" };
    if ((owner.pids || []).some((pid) => pid !== process.pid && pidAlive(pid))) return { deleted: false, pending: true, error: "scratch command is still running" };
    if (owner.pid !== process.pid && alive(owner) && !(owner.kind === "session" && options.owner === owner.owner)) return { deleted: false, pending: true, error: "scratch is in use" };
    owner.pid = 0;
    owner.pids = [];
    owner.pending = cleanup;
    writeOwner(scope, owner);
    return cleanup ? cleanupScratch(scope, options) : { deleted: false, pending: false };
  } catch (error) { return { deleted: false, pending: true, error: String((error as Error).message) }; }
}

// UUID scopes are never reused. Concurrent cleaners only remove, and preserve provenance until
// the data is gone; they never rewrite metadata or reclaim a potentially live writer's scope.
export function cleanupScratch(scope: Scratch, options: { deadline?: number } = {}): CleanupResult {
  try {
    const dir = directory(scope);
    const ended = `${metadata(scope).slice(0, -5)}.ended`;
    if (!existsSync(dir) && !existsSync(metadata(scope))) {
      try { unlinkSync(ended); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
      return { deleted: true, pending: false };
    }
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
    try { unlinkSync(ended); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; }
    return { deleted: true, pending: false };
  } catch (error) {
    try { if (!existsSync(directory(scope)) && !existsSync(metadata(scope)) && !existsSync(`${metadata(scope).slice(0, -5)}.ended`)) return { deleted: true, pending: false }; } catch { /* invalid root remains pending */ }
    return { deleted: false, pending: true, error: String((error as Error).message) };
  }
}

export function sweepScratch(root = defaultRoot(), options: { owner?: string; taskPath?: string; deadline?: number; endSession?: boolean } = {}): { deleted: string[]; pending: number; errors: string[] } {
  const result = { deleted: [] as string[], pending: 0, errors: [] as string[] };
  const base = join(resolve(root), "scratch");
  try {
    checkedDirectory(base, root);
    if (!existsSync(base)) return result;
    const names = readdirSync(base);
    const ids = [...new Set(names.map((name) => name.replace(/\.(json|ended)$/, "")))].filter((id) => ID.test(id));
    const marked = new Set<string>();
    const invalid = new Set<string>();
    // End proof is a separate first phase: a slow first deletion must not consume the
    // cleanup budget before a duplicate scope receives its durable end marker.
    if (options.endSession && options.owner) for (const id of ids) {
      try {
        const scope = { root: resolve(root), id, temp: join(base, id, "temp") };
        if (!existsSync(directory(scope)) && !existsSync(metadata(scope))) continue;
        const owner = readOwner(scope);
        if (owner.kind !== "session" || owner.owner !== options.owner) continue;
        try { writeFileSync(join(base, `${id}.ended`), "", { flag: "wx" }); }
        catch (error) { if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error; }
        marked.add(id);
      } catch (error) { invalid.add(id); result.pending++; result.errors.push(String((error as Error).message)); }
    }
    // Atomic-update remnants encode the writer PID and UUID; never touch a live writer.
    for (const name of names) {
      if (Date.now() >= (options.deadline ?? Infinity)) break;
      const match = /^([0-9a-f-]+)\.json\.(\d+)\.([0-9a-f-]+)\.tmp$/.exec(name);
      if (!match || !ID.test(match[1]) || !ID.test(match[3]) || pidAlive(Number(match[2]))) continue;
      try { unlinkSync(join(base, name)); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") result.errors.push(String((error as Error).message)); }
    }
    for (const id of ids) {
      if (Date.now() >= (options.deadline ?? Infinity)) { result.pending += marked.size; break; }
      marked.delete(id);
      if (invalid.has(id)) continue;
      if (!ID.test(id)) continue;
      const scope = { root: resolve(root), id, temp: join(base, id, "temp") };
      try {
        if (!existsSync(directory(scope)) && !existsSync(metadata(scope))) {
          const cleaned = cleanupScratch(scope, options);
          if (cleaned.pending) { result.pending++; if (cleaned.error) result.errors.push(cleaned.error); }
          continue;
        }
        const owner = readOwner(scope);
        if (options.owner !== undefined && owner.owner !== options.owner) continue;
        if (options.taskPath !== undefined && owner.taskPath !== canonicalTask(options.taskPath)) continue;
        const ended = join(base, `${id}.ended`);
        if (options.endSession && (!options.owner || owner.kind !== "session")) continue;
        if (owner.kind === "session" && existsSync(ended) && lstatSync(ended).isFile()) {
          const cleaned = releaseScratch(scope, true, { owner: owner.owner, deadline: options.deadline });
          if (cleaned.deleted) result.deleted.push(scope.temp);
          else { result.pending++; if (cleaned.error) result.errors.push(cleaned.error); }
          continue;
        }
        if (owner.launching || alive(owner)) continue;
        // A shell-mediated hook's direct parent can exit while the session remains active.
        // Only an explicit end release proves this session scope is eligible for retry.
        if (owner.kind === "session" && !owner.pending) continue;
        let terminal = false;
        if (owner.kind === "task") {
          if (!owner.taskPath) continue;
          try {
            const task = JSON.parse(readFileSync(owner.taskPath, "utf8")) as { lifecycle?: { status?: string } };
            terminal = task.lifecycle?.status === "closed" || task.lifecycle?.status === "superseded";
          } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
            // Missing or relocated task state cannot prove terminal lifecycle.
            terminal = false;
          }
          if (!terminal) continue;
        }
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
const SUPERVISOR = `const fs=require('node:fs'),cp=require('node:child_process');
const c=JSON.parse(fs.readFileSync(0,'utf8'));
const owner=JSON.parse(fs.readFileSync(c.meta,'utf8'));
function publish(){const p=c.outcome+'.owner.tmp';fs.writeFileSync(p,JSON.stringify(owner));fs.renameSync(p,c.meta)}
owner.pids=[...(owner.pids||[]),process.pid];publish();
const child=cp.spawn(c.file,c.args,{cwd:c.cwd,stdio:'inherit',windowsVerbatimArguments:c.verbatim,windowsHide:true});
let error,timedOut=false,timer;
if(c.timeoutMs>0){timer=setTimeout(()=>{timedOut=true;error={message:'command timed out after '+Math.round(c.timeoutMs/1000)+'s',code:'ETIMEDOUT'};if(process.platform==='win32'&&child.pid){try{cp.spawnSync('taskkill',['/pid',String(child.pid),'/T','/F'],{stdio:'ignore',windowsHide:true})}catch{}}try{child.kill('SIGTERM')}catch{}setTimeout(()=>{try{child.kill('SIGKILL')}catch{}},2000).unref()},c.timeoutMs);timer.unref()}
child.on('error',e=>{error={message:e.message,code:e.code}});
child.on('close',(status,signal)=>{if(timer)clearTimeout(timer);fs.writeFileSync(c.outcome,JSON.stringify({status:timedOut?124:status,signal,error}));process.exitCode=timedOut?124:(status===null?1:status)});
try{if(child.pid)owner.pids.push(child.pid);owner.launching=false;publish()}
catch(e){error={message:e.message,code:e.code};child.kill('SIGKILL')}
`;

export function runScratchCommand(scope: Scratch, options: { file: string; args: string[]; cwd: string; env?: NodeJS.ProcessEnv; maxBuffer?: number; verbatim?: boolean; inherit?: boolean; timeoutMs?: number }): { status: number | null; stdout: Buffer; stderr: Buffer; error?: Error } {
  const dir = directory(scope);
  const owner = readOwner(scope);
  const script = join(dir, "supervisor.cjs"), outcome = join(dir, "outcome.json");
  const cwd = resolve(options.cwd);
  writeFileSync(script, SUPERVISOR);
  const input = JSON.stringify({ file: options.file, args: options.args, cwd, verbatim: options.verbatim, ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}), meta: metadata(scope), outcome });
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
    const observed = JSON.parse(readFileSync(outcome, "utf8")) as { status: number | null; error?: { message: string; code?: string } };
    const finished = readOwner(scope);
    writeOwner(scope, { ...finished, launching: false });
    return { status: observed.error ? (observed.status || 1) : observed.status, stdout, stderr, ...(observed.error ? { error: Object.assign(new Error(observed.error.message), { code: observed.error.code }) } : {}) };
  } catch (error) { return { status: result.status || 1, stdout, stderr, error: new Error(`scratch command result unavailable: ${String((error as Error).message)}`) }; }
}

export function canonicalTask(path: string): string { return realpathSync(path); }
