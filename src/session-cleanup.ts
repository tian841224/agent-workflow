// Session hooks reclaim registered scratch and known markers without scanning shared OS temp.
// Cleanup failures stay recorded for a later attempt and never block the platform end event.
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { hookInvocationNum, hookSessionId, Json, JsonObject, output, readJson, sha256, writeJson } from "./core.js";

import { createScratch, reuseSessionScratch, sweepScratch, type Scratch } from "./scratch.js";

type Platform = "claude" | "codex" | "antigravity";
// created is the start time in epoch ms where the platform reports it cheaply (Windows).
type ProcessInfo = { pid: number; ppid: number; name: string; created?: number };
type SessionRecord = { platform: Platform; started_ms: number; idle?: boolean; transcript_path?: string; scratchpad_dir?: string; scratch?: Scratch };
type Cleaned = { pid: number; name: string };

// A session whose transcript (or record, when there is no transcript) is older than this is treated
// as gone: its end event never ran, so it must not hold back other sessions' cleanup forever.
const ACTIVE_WINDOW_MS = 12 * 60 * 60 * 1000;
const LOG_ROTATE_BYTES = 1024 * 1024;
const SHELLS = new Set(["cmd", "powershell", "pwsh", "bash", "sh", "zsh", "dash", "fish", "conhost"]);
// Temp sweep time budgets for the platforms that use it.
const BUDGET_MS = { claude: 20000, codex: 2000, antigravity: 10000 };

function platformOf(value: string): Platform {
  const lower = value.toLowerCase();
  return lower === "codex" || lower === "antigravity" ? lower : "claude";
}

function recordPath(root: string, platform: Platform, sessionId: string): string {
  return join(root, "sessions", `${platform}-${sha256(sessionId).slice(0, 16)}.json`);
}

function sessionMarkers(hash: string): string[] {
  const base = tmpdir();
  return [join(base, `agent-workflow-locale-${hash}`), join(base, `agent-workflow-memory-${hash}.json`), join(base, `agent-workflow-reminder-${hash}.json`)];
}

export function runSessionStart(payload: JsonObject, root: string, platformName: string): void {
  const platform = platformOf(platformName);
  const invocationNum = hookInvocationNum(payload);
  const sessionId = hookSessionId(payload);
  const file = sessionId ? recordPath(root, platform, sessionId) : "";
  const existing = file ? readRecord(file) : undefined;
  // PreInvocation fires on every model call, and compaction continues the same session: only the
  // first call, a new turn after an idle Stop, or a real start moves the recorded origin.
  const compacted = platform !== "antigravity" && payload.source === "compact";
  const skip = platform === "antigravity" ? invocationNum !== 0 && !(existing && existing.idle === true) : compacted;
  // Compaction drops what the session's one-shot hooks injected, so their markers are cleared and
  // the next prompt carries the locale rules, matching memory and reminders again.
  if (compacted && sessionId) for (const marker of sessionMarkers(sha256(sessionId).slice(0, 16))) {
    try { rmSync(marker, { force: true }); } catch { /* a marker that stays only suppresses a repeat */ }
  }
  const deadline = Date.now() + BUDGET_MS[platform];
  if (!skip && sessionId) {
    try {
      const transcript = typeof payload.transcript_path === "string" ? payload.transcript_path : (typeof payload.transcriptPath === "string" ? payload.transcriptPath : undefined);
      const scratch = typeof payload.scratchpad_dir === "string" ? payload.scratchpad_dir : undefined;
      let owned = existing?.scratch ? reuseSessionScratch(existing.scratch, root, `${platform}:${sessionId}`) : undefined;
      if (!owned || !existsSync(owned.temp)) {
        // The direct parent is cheap to identify; never delay session registration for CIM.
        owned = createScratch({ root, kind: "session", owner: `${platform}:${sessionId}`, pid: process.ppid });
      }
      const startedMs = existing && !existing.idle ? existing.started_ms : Date.now();
      writeJson(file, { platform, started_ms: startedMs, ...(transcript ? { transcript_path: transcript } : {}), ...(scratch ? { scratchpad_dir: scratch } : {}), scratch: owned });
      sweepScratch(root, { deadline });
      if (process.env.AGENT_WORKFLOW_SCRATCH_ROOT && resolve(process.env.AGENT_WORKFLOW_SCRATCH_ROOT) !== resolve(root)) sweepScratch(process.env.AGENT_WORKFLOW_SCRATCH_ROOT, { deadline });
    } catch { /* no record only means the end event skips the temp sweep */ }
  }
  if (platform === "antigravity") output({ injectSteps: [] });
}

function readRecord(path: string): SessionRecord | undefined {
  try {
    const parsed = readJson(path);
    return typeof parsed.started_ms === "number" ? parsed as unknown as SessionRecord : undefined;
  } catch { return undefined; }
}

function isActive(path: string, record: SessionRecord, nowMs: number): boolean {
  const probe = record.transcript_path && existsSync(record.transcript_path) ? record.transcript_path : path;
  try { return nowMs - statSync(probe).mtimeMs < ACTIVE_WINDOW_MS; } catch { return false; }
}

function pruneStaleBookkeeping(root: string, ownFile: string, nowMs: number): SessionRecord[] {
  const dir = join(root, "sessions");
  const active: SessionRecord[] = [];
  let names: string[] = [];
  try { names = readdirSync(dir); } catch { names = []; }
  for (const name of names) {
    const path = join(dir, name);
    if (path === ownFile || !name.endsWith(".json")) continue;
    const record = readRecord(path);
    if (record && isActive(path, record, nowMs)) {
      // An Antigravity session that already settled its turn has no running work to protect in tmpdir.
      if (!record.idle) active.push(record);
    } else {
      const hash = /^(?:claude|codex|antigravity)-([a-f0-9]{16})\.json$/.exec(name)?.[1];
      for (const target of [path, ...(hash ? sessionMarkers(hash) : [])]) {
        try { rmSync(target, { force: true }); } catch { /* stale bookkeeping is only clutter */ }
      }
    }
  }
  try {
    const base = tmpdir();
    for (const name of readdirSync(base)) {
      if (!/^agent-workflow-(?:locale|memory|reminder)-[a-f0-9]{16}(?:\.json)?$/.test(name)) continue;
      const target = join(base, name);
      try { if (nowMs - statSync(target).mtimeMs >= ACTIVE_WINDOW_MS) rmSync(target, { force: true }); } catch { /* ignore concurrent removal */ }
    }
  } catch { /* tmpdir unreadable */ }
  return active;
}

function processTable(): ProcessInfo[] {
  if (process.platform === "win32") {
    const script = "Get-CimInstance Win32_Process -Property ProcessId,ParentProcessId,Name,CreationDate | Select-Object ProcessId,ParentProcessId,Name,@{n='Created';e={if ($_.CreationDate) { ([DateTimeOffset]$_.CreationDate).ToUnixTimeMilliseconds() } else { 0 }}} | ConvertTo-Json -Compress";
    const raw = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", timeout: 8000, windowsHide: true });
    type Row = { ProcessId: number; ParentProcessId: number; Name: string; Created: number | null };
    const parsed = JSON.parse(raw) as Row[] | Row;
    return (Array.isArray(parsed) ? parsed : [parsed]).map((p) => ({ pid: p.ProcessId, ppid: p.ParentProcessId, name: p.Name, ...(p.Created ? { created: p.Created } : {}) }));
  }
  const raw = execFileSync("ps", ["-A", "-o", "pid=,ppid=,comm="], { encoding: "utf8", timeout: 8000 });
  return raw.split(/\r?\n/).flatMap((line) => {
    const match = /^\s*(\d+)\s+(\d+)\s+(.+?)\s*$/.exec(line);
    return match ? [{ pid: Number(match[1]), ppid: Number(match[2]), name: basename(match[3]) }] : [];
  });
}

function isShell(name: string): boolean {
  return SHELLS.has(name.toLowerCase().replace(/^-/, "").replace(/\.exe$/, ""));
}

// The hook's own chain (hook -> shell -> ... -> agent) is never a target: killing it would end the
// hook before it finishes, and the agent itself is not "something it started".
export function agentDescendants(table: ProcessInfo[], hookPid: number): { agent?: ProcessInfo; targets: ProcessInfo[] } {
  const byPid = new Map(table.map((p) => [p.pid, p]));
  const chain = new Set<number>([hookPid]);
  let agent: ProcessInfo | undefined;
  for (let current = byPid.get(hookPid); current; ) {
    const parent = byPid.get(current.ppid);
    if (!parent || chain.has(parent.pid)) break;
    chain.add(parent.pid);
    if (!isShell(parent.name)) { agent = parent; break; }
    current = parent;
  }
  if (!agent) return { targets: [] };
  const children = new Map<number, ProcessInfo[]>();
  for (const p of table) children.set(p.ppid, [...(children.get(p.ppid) || []), p]);
  const targets: ProcessInfo[] = [];
  const queue = [agent];
  while (queue.length) {
    const parent = queue.shift()!;
    for (const child of children.get(parent.pid) || []) {
      if (chain.has(child.pid) || child.pid === agent.pid) continue;
      // Windows keeps a dead parent's PID in its orphans' ppid. When a later process reuses that PID, the
      // orphan looks like its child, but a real child never starts before its parent.
      if (child.created && parent.created && child.created < parent.created) continue;
      targets.push(child);
      queue.push(child);
    }
  }
  return { agent, targets };
}

function sleep(ms: number): void { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); }
function alive(pid: number): boolean {
  try { process.kill(pid, 0); } catch { return false; }
  return !zombie(pid);
}

// A terminated child keeps its process-table entry until its parent reaps it, and kill(pid, 0) still
// succeeds for it; the parent here is often the agent blocked on this very hook, so it is counted as gone.
function zombie(pid: number): boolean {
  if (process.platform === "win32") return false;
  if (process.platform === "linux") {
    try { return zombieFromStatus(readFileSync(`/proc/${pid}/status`, "utf8")); } catch { return false; }
  }
  try { return execFileSync("ps", ["-o", "stat=", "-p", String(pid)], { encoding: "utf8", timeout: 2000 }).trim().startsWith("Z"); } catch { return false; }
}

// Linux also reports Z once a process's main thread exits while other threads keep running, so a
// zombie is gone only when it has a single thread left.
export function zombieFromStatus(status: string): boolean {
  const state = /^State:\s*(\S)/m.exec(status)?.[1];
  const threads = Number(/^Threads:\s*(\d+)/m.exec(status)?.[1] ?? NaN);
  return state === "Z" && threads === 1;
}

// Returns the targets that are gone afterwards; a survivor is reported by its absence from the list.
function killTargets(targets: ProcessInfo[]): Cleaned[] {
  if (process.platform === "win32") {
    // No /T: the target list already is the checked descendant set, and taskkill's own tree walk would
    // follow the stale parent links that list excludes.
    if (targets.length) {
      try { execFileSync("taskkill", ["/F", ...targets.flatMap((p) => ["/PID", String(p.pid)])], { stdio: "ignore", timeout: 8000, windowsHide: true }); } catch { /* some exited already or were refused; the alive check below reports it */ }
    }
  } else {
    for (const target of targets) try { process.kill(target.pid, "SIGTERM"); } catch { /* already gone */ }
    const deadline = Date.now() + 1000;
    while (Date.now() < deadline && targets.some((p) => alive(p.pid))) sleep(50);
    for (const target of targets) if (alive(target.pid)) try { process.kill(target.pid, "SIGKILL"); } catch { /* exited in between */ }
  }
  return targets.filter((p) => !alive(p.pid)).map((p) => ({ pid: p.pid, name: p.name }));
}

function appendLog(root: string, entry: JsonObject): void {
  const log = join(root, "logs", "session-cleanup.jsonl");
  try {
    mkdirSync(join(root, "logs"), { recursive: true });
    try { if (statSync(log).size > LOG_ROTATE_BYTES) renameSync(log, `${log}.1`); } catch { /* no log yet */ }
    appendFileSync(log, `${JSON.stringify(entry)}\n`);
  } catch { /* the cleanup result matters more than its record */ }
}

export function runSessionCleanup(payload: JsonObject, root: string, platformName: string): void {
  const platform = platformOf(platformName);
  const reason = typeof payload.reason === "string" ? payload.reason : (typeof payload.terminationReason === "string" ? payload.terminationReason : "");
  const sessionId = hookSessionId(payload);
  const nowMs = Date.now();
  const entry: JsonObject = { at: new Date(nowMs).toISOString(), platform, reason, session: sessionId ? sha256(sessionId).slice(0, 16) : "", killed: [], deleted: [], deleted_count: 0, skipped: 0, notes: [] };
  const notes = entry.notes as string[];
  const ownFile = sessionId ? recordPath(root, platform, sessionId) : "";
  try {
    const deadline = nowMs + BUDGET_MS[platform];
    const own = ownFile ? readRecord(ownFile) : undefined;
    // Antigravity's Stop fires after every run, and fullyIdle=false means background work still goes on.
    const settled = platform !== "antigravity" || payload.fullyIdle !== false;
    const sessionContinues = platform === "claude" && (reason === "clear" || reason === "resume");
    if (!settled) notes.push("background tasks still running; nothing cleaned");
    else {
      // Persist end eligibility before any potentially slow process-table probe.
      if (sessionId) {
        const swept = sweepScratch(root, { owner: `${platform}:${sessionId}`, endSession: true, deadline });
        entry.deleted = swept.deleted; entry.deleted_count = swept.deleted.length;
        entry.skipped = swept.pending;
        if (!swept.deleted.length && !swept.pending) notes.push("no registered session scratch");
        notes.push(...swept.errors);
        if (Date.now() >= deadline) notes.push("time budget reached; cleanup remains registered");
      } else notes.push("no session id; owned scratch cleanup skipped");
      if (platform === "codex") {
        pruneStaleBookkeeping(root, ownFile, nowMs);
        notes.push("shared Codex processes and temp files preserved");
        return;
      }
      const others = pruneStaleBookkeeping(root, ownFile, nowMs);
      const mayKill = platform === "claude" && !sessionContinues;
      if (mayKill) {
        try {
          const { agent, targets } = agentDescendants(processTable(), process.pid);
          if (!agent) notes.push("agent process not found; processes left alone");
          else {
            const gone = killTargets(targets);
            entry.killed = gone as unknown as Json;
            if (gone.length < targets.length) notes.push(`${targets.length - gone.length} process(es) survived`);
          }
        } catch (error) { notes.push(`process cleanup failed: ${(error as Error).message}`); }
      } else notes.push(platform === "antigravity" ? "antigravity: processes are never killed" : "session continues; processes left alone");
      if (platform === "antigravity" && ownFile && own) {
        try { writeJson(ownFile, { ...own, started_ms: Date.now(), idle: true }); } catch { /* record stays as written */ }
      }
      if (others.length) notes.push(`${others.length} other active session(s) remain protected`);
    }
  } catch (error) { notes.push(`cleanup failed: ${(error as Error).message}`); }
  finally {
    if (platform !== "antigravity" && sessionId) {
      const hash = sha256(sessionId).slice(0, 16);
      for (const file of [ownFile, ...sessionMarkers(hash)]) {
        try { rmSync(file, { force: true }); } catch { notes.push(`session bookkeeping could not be removed: ${basename(file)}`); }
      }
    }
    appendLog(root, entry);
  }
  if (platform === "antigravity") output({ decision: "stop" });
}
