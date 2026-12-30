import { spawnSync } from "node:child_process";
import { accessSync, chmodSync, constants, cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, symlinkSync, unlinkSync } from "node:fs";
import { basename, delimiter, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as outputStream } from "node:process";
import { linkedWithin } from "./path-guard.js";
import { prepareMcp } from "./installer-mcp.js";
import { Json, JsonObject, PRODUCT_VERSION, canonicalJson, now, output, readJson, sha256, stateRoot, writeAtomic, writeJson } from "./core.js";

export type Platform = "Claude" | "Codex" | "Antigravity";
type FileRecord = { path: string; sha256: string; kind: string; target?: string };
type InstallOptions = { action: "Install" | "Repair" | "Verify" | "Uninstall"; target: string; root: string; skills?: string; integrations: string[]; nonInteractive: boolean; dryRun: boolean; claude: string; codex: string; antigravity: string; };

const platforms: Record<Platform, { entrypoint: string; hook: string[]; skills: string[] }> = {
  Claude: { entrypoint: "CLAUDE.md", hook: ["settings.json"], skills: ["skills"] },
  Codex: { entrypoint: "AGENTS.md", hook: ["hooks.json"], skills: ["skills"] },
  Antigravity: { entrypoint: "GEMINI.md", hook: ["config", "hooks.json"], skills: ["config", "skills"] }
};

function sourceRoot(): string {
  const bundleDirectory = dirname(fileURLToPath(import.meta.url));
  const packageRoot = resolve(bundleDirectory, "..");
  if (existsSync(join(packageRoot, "adapters", "managed-manifest.json"))) return packageRoot;
  const state = stateRoot();
  const managed = join(state, "managed-runtime.json");
  if (existsSync(managed)) {
    const recorded = readJson(managed).source;
    if (typeof recorded === "string" && existsSync(join(recorded, "adapters", "managed-manifest.json"))) return resolve(recorded);
  }
  throw new Error("installed runtime has no valid recorded source; run Repair from a source checkout");
}

// An integration marked "clone" is fetched into a throwaway directory and installed with the
// upstream repo's own install command ($checkout is that clone); the clone is removed afterwards,
// so this repo only records where the upstream lives.
function installUpstreamIntegration(name: string, source: string, selected: Platform[], options: InstallOptions): JsonObject {
  const manifest = readJson(join(source, "adapters", "upstream-manifest.json"));
  const integration = (manifest.integrations as JsonObject)?.[name] as JsonObject | undefined;
  if (!integration || typeof integration.source !== "string" || typeof integration.ref !== "string") throw new Error(`upstream manifest has no valid ${name} entry`);
  const commands = integration.platforms as JsonObject;
  const executables = (integration.executables || {}) as JsonObject;
  const results: Json[] = [];
  // A step that names $checkout needs the upstream tree; steps that pass $source leave the fetching to the upstream tool.
  const clone = selected.some((platform) => JSON.stringify(commands[platform] ?? []).includes("$checkout"));
  const workdir = clone ? (options.dryRun ? join(tmpdir(), `agent-workflow-${name}-XXXXXX`) : mkdtempSync(join(tmpdir(), `agent-workflow-${name}-`))) : "";
  const checkout = clone ? join(workdir, name) : "";
  const summary = (): JsonObject => ({ source: integration.source, ref: integration.ref, results });
  try {
    if (clone) {
      const cloneArgs = ["clone", "--depth", "1", "--branch", integration.ref as string, integration.source as string, checkout];
      const command = ["git", ...cloneArgs].join(" ");
      if (options.dryRun) results.push({ command, status: "planned" });
      else {
        const result = spawnSync("git", cloneArgs, { encoding: "utf8" });
        results.push({ command, status: result.status === 0 ? "installed" : "failed", exit_code: result.status ?? 1, output: `${result.stdout || ""}${result.stderr || ""}`.trim() });
        if (result.status !== 0) return summary();
      }
    }
    for (const platform of selected) {
      const executable = typeof executables[platform] === "string" ? executables[platform] as string : platform === "Claude" ? "claude" : platform === "Codex" ? "codex" : "agy";
      const steps = commands[platform] as Json[] | undefined;
      if (!Array.isArray(steps)) continue;
      for (const step of steps) {
        if (!Array.isArray(step) || !step.every((value) => typeof value === "string")) throw new Error(`invalid ${name} command for ${platform}`);
        const args = (step as string[]).map((value) => value.replaceAll("$source", integration.source as string).replaceAll("$ref", integration.ref as string).replaceAll("$checkout", checkout));
        const command = [executable, ...args].join(" ");
        if (options.dryRun) { results.push({ platform, command, status: "planned" }); continue; }
        const cwd = clone ? checkout : undefined;
        // On Windows, npm-installed CLIs (npx, claude, codex, agy) are .cmd shims that spawnSync cannot start without a shell; the arguments are manifest constants and the clone path.
        const shellCommand = [executable, ...args.map((value) => /\s/.test(value) ? `"${value}"` : value)].join(" ");
        const result = process.platform === "win32" ? spawnSync(shellCommand, { encoding: "utf8", shell: true, cwd }) : spawnSync(executable, args, { encoding: "utf8", cwd });
        results.push({ platform, command, status: result.status === 0 ? "installed" : "failed", exit_code: result.status ?? 1, output: `${result.stdout || ""}${result.stderr || ""}`.trim() });
        if (result.status !== 0) return summary();
      }
    }
    return summary();
  } finally {
    if (clone) {
      if (!options.dryRun) rmSync(workdir, { recursive: true, force: true });
      results.push({ command: `remove ${workdir}`, status: options.dryRun ? "planned" : "removed" });
    }
  }
}


function home(): string { return homedir(); }
function targetPlatforms(value: string): Platform[] {
  if (value === "Both") return ["Claude", "Codex"];
  if (value === "All") return ["Claude", "Codex", "Antigravity"];
  if (value === "Claude" || value === "Codex" || value === "Antigravity") return [value];
  throw new Error(`unknown target agent: ${value}`);
}
function roots(options: InstallOptions): Record<Platform, string> { return { Claude: resolve(options.claude), Codex: resolve(options.codex), Antigravity: resolve(options.antigravity) }; }
function filesAt(root: string): string[] {
  if (!existsSync(root)) return [];
  const result: string[] = [];
  for (const entry of readdirSync(root, { withFileTypes: true })) {
    const path = join(root, entry.name);
    if (entry.isDirectory()) result.push(...filesAt(path)); else if (entry.isFile()) result.push(path);
  }
  return result;
}
function copyFile(source: string, destination: string, records: FileRecord[], kind: string, dryRun: boolean): void {
  const digest = sha256(readFileSync(source));
  if (!dryRun) { mkdirSync(dirname(destination), { recursive: true }); writeAtomic(destination, readFileSync(source)); }
  records.push({ path: destination, sha256: digest, kind });
}
function copyTree(source: string, destination: string, records: FileRecord[], kind: string, dryRun: boolean): void {
  for (const file of filesAt(source)) copyFile(file, join(destination, relative(source, file)), records, kind, dryRun);
}
function pathKey(path: string): string { return process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path); }
// The path with every existing ancestor resolved through its links; the missing tail is kept as written.
function realTarget(path: string): string {
  let parent = resolve(path); const suffix: string[] = [];
  while (!existsSync(parent) && dirname(parent) !== parent) { suffix.unshift(basename(parent)); parent = dirname(parent); }
  return join(existsSync(parent) ? realpathSync.native(parent) : parent, ...suffix);
}
function rootIdentity(path: string): string { return pathKey(realTarget(path)); }
function recordedTargets(previous: JsonObject): Record<string, string> {
  const targets = previous.targets && typeof previous.targets === "object" && !Array.isArray(previous.targets) ? previous.targets as JsonObject : {};
  return Object.fromEntries(Object.entries(targets).filter(([, value]) => typeof value === "string").map(([name, value]) => [name, resolve(value as string)]));
}
// The roots whose ancestors are not checked for links (see linkedWithin): the home directory, the
// state root, the targets this run was asked to install into, and a previously installed target
// only while it still resolves to the real path recorded when it was installed. A target whose
// parent was swapped for a link since then is checked all the way up, like any unknown path.
function managedRoots(state: string, previous: JsonObject, requested: string[] = []): string[] {
  const recordedReal = previous.target_realpaths && typeof previous.target_realpaths === "object" && !Array.isArray(previous.target_realpaths) ? previous.target_realpaths as JsonObject : {};
  const verified = Object.entries(recordedTargets(previous))
    .filter(([name, path]) => typeof recordedReal[name] === "string" && pathKey(recordedReal[name] as string) === rootIdentity(path))
    .map(([, path]) => path);
  return [home(), state, ...requested, ...verified];
}
// True when `path` or an ancestor up to the outermost managed root containing it is a link.
function linkedAncestor(path: string, roots: string[]): boolean { return linkedWithin(path, roots) !== undefined; }
function linkPointsTo(path: string, target: string): boolean {
  return Boolean(lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) && rootIdentity(resolve(dirname(path), readlinkSync(path))) === rootIdentity(target);
}
function linkMatches(path: string, target: string): boolean {
  return linkPointsTo(path, target) && existsSync(target);
}
function skillEntries(directory: string): Map<string, string> {
  const entries = new Map<string, string>();
  const visit = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const child = join(path, entry.name);
      if (entry.isSymbolicLink()) throw new Error(`nested skill link requires manual migration: ${child}`);
      entries.set(relative(directory, child), entry.isDirectory() ? "directory" : sha256(readFileSync(child)));
      if (entry.isDirectory()) visit(child);
    }
  };
  visit(directory);
  return entries;
}
function skillDigest(directory: string): string { return sha256(JSON.stringify([...skillEntries(directory)])); }
function unchangedSkill(directory: string, previous: JsonObject, kind: string, recordedDirectory = directory): boolean {
  try {
    const tree = [...skillEntries(directory)];
    const entries = tree.filter(([, digest]) => digest !== "directory");
    const recorded = (Array.isArray(previous.files) ? previous.files : []).filter((item): item is JsonObject =>
      Boolean(item && typeof item === "object" && !Array.isArray(item) && item.kind === kind && typeof item.path === "string" && pathKey(item.path).startsWith(pathKey(recordedDirectory) + sep)));
    return tree.every(([path, digest]) => digest !== "directory" || entries.some(([file]) => file.startsWith(path + sep))) && entries.length > 0 && entries.length === recorded.length && entries.every(([path, digest]) =>
      recorded.some((item) => pathKey(String(item.path)) === pathKey(join(recordedDirectory, path)) && item.sha256 === digest));
  } catch { return false; }
}

// Shared skills are discoverable even without a platform link. Include user aliases when checking
// whether the last reference has gone, and leave the recovery copy alone if a root cannot be checked.
function remainingSkillTargets(directories: Set<string>, roots: string[], planned: Set<string>): Set<string> | undefined {
  const targets = new Set<string>();
  const visit = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const path = join(directory, entry.name);
      if (entry.isSymbolicLink()) {
        if (!planned.has(pathKey(path))) targets.add(rootIdentity(path));
      } else if (entry.isDirectory()) visit(path);
    }
  };
  try {
    for (const directory of directories) {
      if (linkedAncestor(directory, roots)) return undefined;
      if (existsSync(directory)) visit(directory);
    }
    return targets;
  } catch { return undefined; }
}

function skillReferenced(shared: string, references: Set<string> | undefined): boolean {
  if (!references) return true;
  const key = rootIdentity(shared);
  return [...references].some((target) => target === key || target.startsWith(key + sep));
}

function linkSkill(target: string, destination: string, backup: string, records: FileRecord[], dryRun: boolean, roots: string[]): (() => void) | undefined {
  if (linkedAncestor(dirname(destination), roots)) throw new Error(`skills root must be an ordinary directory: ${dirname(destination)}`);
  const existing = lstatSync(destination, { throwIfNoEntry: false });
  if (existing?.isSymbolicLink() && !linkMatches(destination, target)) throw new Error(`unexpected skill link: ${destination}; expected ${target}`);
  if (existing && !existing.isSymbolicLink() && !existing.isDirectory()) throw new Error(`skill path is not a directory: ${destination}`);
  if (!dryRun && !existing?.isSymbolicLink()) {
    mkdirSync(dirname(destination), { recursive: true });
    if (existing) { mkdirSync(dirname(backup), { recursive: true }); renameSync(destination, backup); }
    try { symlinkSync(resolve(target), destination, process.platform === "win32" ? "junction" : "dir"); }
    catch (error) { if (existing) renameSync(backup, destination); throw error; }
  }
  records.push({ path: destination, target: resolve(target), sha256: sha256(resolve(target)), kind: "platform-skill-link" });
  if (dryRun || existing?.isSymbolicLink()) return;
  return () => {
    if (linkedAncestor(dirname(destination), roots) || (existing && linkedAncestor(backup, roots))) throw new Error("skill path redirected");
    if (lstatSync(destination, { throwIfNoEntry: false })) {
      if (!linkPointsTo(destination, target)) throw new Error("skill link replaced");
      unlinkSync(destination);
    }
    if (existing) renameSync(backup, destination);
  };
}
function npmBinDirectory(options: InstallOptions): string | undefined {
  const override = process.env.AGENT_WORKFLOW_CLI_DIR;
  // An isolated --state-root only installs a CLI into an explicitly provisioned directory.
  if (stateRoot(options.root) !== stateRoot() && (!override || !existsSync(override))) return undefined;
  if (override) return resolve(override);
  const result = spawnSync("npm prefix -g", { encoding: "utf8", shell: true });
  const prefix = result.status === 0 ? String(result.stdout || "").trim() : "";
  if (!isAbsolute(prefix)) throw new Error("CLI installation failed: npm prefix -g did not return an absolute directory");
  return process.platform === "win32" ? prefix : join(prefix, "bin");
}
function installCliShims(runtimeBundle: string, options: InstallOptions, records: FileRecord[]): string | undefined {
  const binDirectory = npmBinDirectory(options);
  if (!binDirectory) return undefined;
  try {
    const cli = join(binDirectory, "agent-workflow");
    copyFile(runtimeBundle, cli, records, "cli-shim", options.dryRun);
    // writeAtomic leaves the file 0644; without the execute bit a POSIX shell cannot run the command by name.
    // The recorded sha256 is of the content, so the mode change does not affect it.
    if (process.platform !== "win32" && !options.dryRun) chmodSync(cli, 0o755);
    if (process.platform === "win32") {
      const shim = `@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\n"${process.execPath}" "%~dp0agent-workflow" %*\r\nexit /b %ERRORLEVEL%\r\n`;
      if (!options.dryRun) writeAtomic(join(binDirectory, "agent-workflow.cmd"), Buffer.from(shim));
      records.push({ path: join(binDirectory, "agent-workflow.cmd"), sha256: sha256(Buffer.from(shim)), kind: "cli-shim" });
    }
    return binDirectory;
  } catch (error) {
    throw new Error(`CLI installation failed in ${binDirectory}: ${(error as Error).message}`);
  }
}

function executableFile(path: string): boolean {
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch { return false; }
}

// Resolve the first executable without running a potentially unrelated command from PATH.
function executableOnPath(name: string): string | undefined {
  const extensions = process.platform === "win32" ? (process.env.PATHEXT || ".COM;.EXE;.BAT;.CMD").split(";") : [""];
  for (const directory of (process.env.PATH || "").split(delimiter)) {
    for (const extension of extensions) {
      const candidate = join(directory.replace(/^"|"$/g, ""), name + extension);
      if (executableFile(candidate)) return candidate;
    }
  }
  return undefined;
}

function cliErrors(managed: JsonObject, state: string): string[] {
  const shims = (Array.isArray(managed.files) ? managed.files : [])
    .filter((item): item is FileRecord => !!item && typeof item === "object" && !Array.isArray(item) && item.kind === "cli-shim" && typeof item.path === "string");
  if (!shims.length && state !== stateRoot()) return [];
  const cli = shims.find((record) => basename(record.path) === "agent-workflow");
  if (!cli) return ["managed CLI record is missing"];
  const windows = process.platform === "win32";
  const command = windows ? cli.path + ".cmd" : cli.path;
  if (windows && !shims.some((record) => pathKey(record.path) === pathKey(command))) return ["managed CLI launcher record is missing"];
  const nodeAvailable = windows ? typeof managed.node === "string" && executableFile(managed.node) : executableOnPath("node");
  if (!nodeAvailable) return ["managed CLI Node executable is missing or inaccessible"];
  if (!executableFile(command)) return [`managed CLI is not executable: ${command}`];
  if (!process.env.AGENT_WORKFLOW_CLI_DIR) {
    const found = executableOnPath("agent-workflow");
    if (!found || rootIdentity(found) !== rootIdentity(command)) return [`PATH does not resolve to the managed CLI: ${command}`];
  }
  return [];
}
function pruneRuntime(runtime: string, records: FileRecord[], dryRun: boolean): void {
  if (dryRun) return;
  const managed = new Set(records.filter((record) => record.kind === "runtime").map((record) => resolve(record.path)));
  for (const file of filesAt(runtime)) if (!managed.has(resolve(file))) rmSync(file, { force: true });
  const removeEmptyDirectories = (directory: string): void => {
    for (const entry of readdirSync(directory, { withFileTypes: true })) if (entry.isDirectory()) removeEmptyDirectories(join(directory, entry.name));
    if (directory !== runtime && readdirSync(directory).length === 0) rmSync(directory, { recursive: true, force: true });
  };
  removeEmptyDirectories(runtime);
}
// "platform-agent" and "platform-rule" are no longer produced; they stay so Install and Repair remove the files an
// earlier install recorded.
const MANAGED_ASSET_KINDS = new Set(["canonical-skill", "platform-skill", "platform-skill-link", "canonical-template", "platform-agent", "platform-reviewer", "platform-rule", "platform-entrypoint"]);
// Temp files a previous generator left behind would otherwise sit in the agents directory forever.
function removeStaleAgentTemps(directory: string): void {
  if (existsSync(directory)) for (const name of readdirSync(directory)) if (/^\.agent-workflow-.*\.tmp$/.test(name)) rmSync(join(directory, name), { force: true });
}
// The reviewer definitions live in the platform's own agents directory next to the user's agents, so a file is
// written only when it is absent, already identical, or still the bytes an earlier install recorded. Anything
// else is the user's, stays untouched and carries no record, so Uninstall leaves it too. The platform-agent kind
// stays retired: it names the removable worker definitions of an earlier version.
function installReviewerAgents(sourceDirectory: string, destinationDirectory: string, previous: JsonObject, records: FileRecord[], notices: string[], dryRun: boolean, roots: string[]): void {
  const recorded = new Map((Array.isArray(previous.files) ? previous.files : [])
    .filter((item): item is FileRecord => Boolean(item && typeof item === "object" && !Array.isArray(item) && item.kind === "platform-reviewer" && typeof item.path === "string"))
    .map((item) => [pathKey(item.path), item.sha256]));
  // A linked agents directory belongs to wherever it points (often a dotfiles repository); the definitions are
  // optional, so the install skips them instead of failing as it does for the skills root.
  if (linkedAncestor(destinationDirectory, roots)) { notices.push(`${destinationDirectory} 是連結，未安裝 reviewer 定義檔；請改在連結目標管理，或把它換成一般目錄後重新 Repair`); return; }
  for (const file of filesAt(sourceDirectory)) {
    const destination = join(destinationDirectory, relative(sourceDirectory, file));
    const digest = sha256(readFileSync(file));
    const existing = lstatSync(destination, { throwIfNoEntry: false });
    const current = existing?.isFile() ? sha256(readFileSync(destination)) : undefined;
    const ours = !existing || (current !== undefined && (current === digest || current === recorded.get(pathKey(destination))));
    if (!ours) { notices.push(`保留既有的 reviewer 定義檔，未覆寫：${destination}；這個 agent 類型仍會被 review-guard 限制為唯讀`); continue; }
    copyFile(file, destination, records, "platform-reviewer", dryRun);
  }
}
function pruneClaudeOrchestrationDirectory(settingsPath: string, state: string, dryRun: boolean): void {
  if (!existsSync(settingsPath)) return;
  const directory = resolve(join(state, "orchestration"));
  const current = readJson(settingsPath);
  const permissions = current.permissions && typeof current.permissions === "object" && !Array.isArray(current.permissions) ? current.permissions as JsonObject : undefined;
  if (!permissions || !Array.isArray(permissions.additionalDirectories)) return;
  const filtered = permissions.additionalDirectories.filter((item) => resolve(String(item)) !== directory);
  if (filtered.length !== permissions.additionalDirectories.length && !dryRun) {
    writeJson(settingsPath, { ...current, permissions: { ...permissions, additionalDirectories: filtered } });
  }
}
// Claude asks before it commits, pushes, rebases or merges, whatever the user's allow list says. The
// rules this install added are recorded so uninstall removes those and leaves the user's own. `obsolete`
// names recorded rules this install no longer wants (the allow rule is spelled from the state root and the home directory, so it can change under the same state root).
function ensureClaudeRules(settingsPath: string, list: "ask" | "allow", rules: string[], recorded: string[], dryRun: boolean, obsolete = false): string[] {
  const current = existsSync(settingsPath) ? readJson(settingsPath) : {};
  const permissions = current.permissions && typeof current.permissions === "object" && !Array.isArray(current.permissions) ? current.permissions as JsonObject : {};
  const stale = obsolete ? recorded.filter((rule) => !rules.includes(rule)) : [];
  const listed = (Array.isArray(permissions[list]) ? permissions[list] as Json[] : []).filter((rule) => !stale.includes(String(rule)));
  const added = rules.filter((rule) => !listed.includes(rule));
  if ((added.length || stale.length) && !dryRun) writeJson(settingsPath, { ...current, permissions: { ...permissions, [list]: [...listed, ...added] } });
  return [...new Set([...recorded.filter((rule) => !stale.includes(rule)), ...added])];
}
// Claude's permission system refuses a subagent's Read outside the project, and the review copies live in the
// state root. The rule covers only the copies directories; ~ marks a path under the home directory and a
// leading // an absolute one.
function reviewCopyReadRule(state: string): string {
  const inHome = relative(home(), state);
  const root = inHome && !inHome.startsWith("..") && !isAbsolute(inHome)
    ? `~/${inHome.replaceAll("\\", "/")}`
    : `/${state.replaceAll("\\", "/").replace(/^([A-Za-z]):/, (_, drive: string) => `/${drive.toLowerCase()}`)}`;
  return `Read(${root}/worktrees/*/blobs/**)`;
}
function pruneManagedAssets(previous: JsonObject, records: FileRecord[], canonical: string, selected: Platform[], targetRoots: Record<Platform, string>, rewrittenSkillRoots: string[], retiredSkills: string[], dryRun: boolean, roots: string[]): Set<string> {
  const plannedLinks = new Set<string>();
  const keep = new Set(records.filter((record) => MANAGED_ASSET_KINDS.has(record.kind)).map((record) => pathKey(record.path)));
  const pruneScope = [canonical, ...selected.map((platform) => targetRoots[platform])].map(pathKey);
  const rewritten = rewrittenSkillRoots.map(pathKey);
  // Only whole-skill retirement may move legacy copies. Per-file pruning would lose the
  // recovery copy at a former target and could split a user-edited directory.
  const retiredCopies = selected.flatMap((platform) => retiredSkills.map((name) => pathKey(join(targetRoots[platform], ...platforms[platform].skills, name)) + sep));
  for (const item of Array.isArray(previous.files) ? previous.files : []) {
    if (!item || typeof item !== "object") continue;
    const record = item as JsonObject;
    if (typeof record.kind !== "string" || !MANAGED_ASSET_KINDS.has(record.kind)) continue;
    if (typeof record.path !== "string" || typeof record.sha256 !== "string") continue;
    const path = resolve(record.path);
    const key = pathKey(path);
    if (keep.has(key) || !pruneScope.some((root) => key === root || key.startsWith(root + sep))) continue;
    // A canonical skill rewritten this run has every source file in `records`, so a record outside
    // that list is a file deleted from the source. Other canonical skills keep their recovery copy.
    const skillRoot = record.kind === "canonical-skill" ? rewritten.find((root) => key.startsWith(root + sep)) : undefined;
    if (record.kind === "canonical-skill" && !skillRoot) continue;
    if (record.kind === "platform-skill" && retiredCopies.some((prefix) => key.startsWith(prefix))) continue;
    if (record.kind === "platform-skill-link") {
      if (typeof record.target === "string" && safeSkillLink(record, previous, roots) && linkPointsTo(path, record.target)) {
        if (dryRun) plannedLinks.add(key);
        else unlinkSync(path);
      }
      continue;
    }
    if (record.kind === "platform-entrypoint") {
      // Let removal failures stop installation before target metadata advances, so Repair can retry.
      removeManagedEntryBlock(path, record.sha256, dryRun, roots);
      continue;
    }
    if (linkedAncestor(path, roots) || !existsSync(path)) continue;
    try {
      if (sha256(readFileSync(path)) !== record.sha256 || dryRun) continue;
      rmSync(path);
      // An emptied directory would keep the skill digest different from the source on every install.
      if (skillRoot) for (let directory = dirname(path); pathKey(directory).startsWith(skillRoot + sep) && readdirSync(directory).length === 0; directory = dirname(directory)) rmdirSync(directory);
      // ~/.agents/templates held only the retired task template; an emptied directory is removed with it.
      if (record.kind === "canonical-template" && readdirSync(dirname(path)).length === 0 && pathKey(dirname(path)) === pathKey(join(canonical, "templates"))) rmdirSync(dirname(path));
    } catch { /* preserve files that cannot be checked or removed */ }
  }
  return plannedLinks;
}
function catalog(root: string): Record<string, JsonObject> {
  const value = readJson(join(root, "adapters", "managed-manifest.json")).skills;
  if (!value || Array.isArray(value) || typeof value !== "object") throw new Error("managed manifest has no skills catalog");
  for (const [name, meta] of Object.entries(value as Record<string, JsonObject>)) {
    if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || !meta || typeof meta !== "object" || Array.isArray(meta)) throw new Error(`invalid skill entry: ${name}`);
    if (meta.platforms !== undefined && (!Array.isArray(meta.platforms) || !meta.platforms.length || meta.platforms.some((platform) => typeof platform !== "string" || !Object.hasOwn(platforms, platform)))) {
      throw new Error(`invalid platforms for skill ${name}: expected a non-empty list of Claude, Codex or Antigravity`);
    }
  }
  return value as Record<string, JsonObject>;
}
function safeSkillLink(record: JsonObject, managed: JsonObject, roots: string[]): boolean {
  if (typeof record.path !== "string" || typeof record.target !== "string") return false;
  const name = basename(record.path);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || rootIdentity(record.target) !== rootIdentity(join(home(), ".agents", "skills", name)) || linkedAncestor(record.target, roots)) return false;
  const targets = (managed.targets || {}) as JsonObject;
  return (Object.keys(platforms) as Platform[]).some((platform) => typeof targets[platform] === "string" && pathKey(record.path as string) === pathKey(join(resolve(targets[platform] as string), ...platforms[platform].skills, name)) && !linkedAncestor(dirname(record.path as string), roots));
}
function requiredSkills(value: Record<string, JsonObject>): string[] { return Object.entries(value).filter(([, meta]) => meta.required === true).map(([name]) => name); }
const sdlcBundle = "agentic-sdlc";

async function askSdlc(enabled: number, total: number): Promise<boolean | undefined> {
  const hint = enabled === 0 ? "y/N" : enabled === total ? "Y/n" : "y/n，Enter 沿用各平台選擇";
  const reader = createInterface({ input, output: outputStream });
  try {
    outputStream.write("選裝包含 5 個 skill，並設定 GitHub、Penpot、Playwright MCP。\n");
    for (;;) {
      const answer = (await reader.question(`是否安裝 AI 驅動的專案生命週期管理系統？[${hint}] `)).trim().toLowerCase();
      if (!answer) return undefined;
      if (["y", "yes", "是"].includes(answer)) return true;
      if (["n", "no", "否"].includes(answer)) return false;
      outputStream.write("請輸入 y 或 n，或按 Enter 使用預設選擇。\n");
    }
  } finally { reader.close(); }
}

async function selectSkills(value: Record<string, JsonObject>, options: InstallOptions, previous: JsonObject, selected: Platform[]) {
  const members = Object.keys(value).filter(name => value[name].bundle === sdlcBundle);
  const previousSelection = Array.isArray(previous.selected_skills)
    ? previous.selected_skills.filter((x): x is string => typeof x === "string" && Object.hasOwn(value, x))
    : [];
  const requested = options.skills;
  const names = requested === "all" ? Object.keys(value) : requested ? requested.split(",").map(item => item.trim()).filter(Boolean) : previousSelection;
  const unknown = names.filter(name => !Object.hasOwn(value, name));
  if (unknown.length) throw new Error(`unknown skill(s): ${unknown.join(", ")}`);

  // The shared selection is a union. The recorded links distinguish prior choices after a single-platform install.
  const targets = recordedTargets(previous);
  const links = new Set((Array.isArray(previous.files) ? previous.files : []).flatMap(item =>
    item && typeof item === "object" && !Array.isArray(item) && item.kind === "platform-skill-link" && typeof item.path === "string" ? [pathKey(item.path)] : []));
  const includesBundle = members.some(name => names.includes(name));
  let enabled = selected.filter(platform => {
    if (requested || !targets[platform]) return includesBundle;
    return members.some(name => links.has(pathKey(join(targets[platform], ...platforms[platform].skills, name))));
  });
  if (!requested && members.length && options.action === "Install" && !options.nonInteractive && input.isTTY && outputStream.isTTY) {
    const choice = await askSdlc(enabled.length, selected.length);
    if (choice !== undefined) enabled = choice ? selected : [];
  }
  const skills = new Set([...names.filter(name => !members.includes(name)), ...requiredSkills(value)]);
  if (enabled.length) for (const name of members) skills.add(name);
  return { selectedSkills: [...skills].sort(), enabled };
}
const OWN_HOOK_MARKER = "[agent-workflow managed:";
// Every hook action an install has ever written: the current ones are replaced in place and the
// retired ones (session-cleanup, task-reminder, edit-reminder, ...) are removed on upgrade.
const MANAGED_HOOK_ACTIONS = new Set(["session-start", "stop-check", "prompt-context", "locale-context", "memory-context", "review-guard", "security-boundary", "lookup-context", "commit-context",
  "review-capture", "git-guard", "locale-lint", "locale-reminder", "session-cleanup", "session-baseline", "task-reminder", "edit-reminder", "skill-guard"]);
// Codex runs a new or changed hook only after the user approves it again in its hook review.
const CODEX_REVIEW_NOTICE = "Codex 的 agent-workflow hooks 已新增或變更：在 Codex 執行 /hooks 重新核准，否則這些 hooks（含結束檢查 stop-check）不會執行。";
const CODEX_REVIEW_REMINDER = "Codex 的 agent-workflow hooks 新增或變更後，在 Codex 執行 /hooks 重新核准，否則這些 hooks（含結束檢查 stop-check）不會執行。";
const LEGACY_PYTHON_HOOK_ACTIONS = new Set(["git-guard", "memory-context", "role-guard", "skill-guard"]);

function hookArguments(command: string): string[] {
  return Array.from(command.matchAll(/"([^"]*)"|([^\s"]+)/g), (match) => match[1] ?? match[2]);
}

// The handler's argv, from `command` with an `args` list or from a command string; undefined when `args` is anything else.
function handlerArguments(item: JsonObject): string[] | undefined {
  if (typeof item.command !== "string") return undefined;
  if (item.args === undefined) return hookArguments(item.command);
  return Array.isArray(item.args) && item.args.every((value) => typeof value === "string") ? [item.command, ...item.args as string[]] : undefined;
}

function ownHookIdentity(item: Json, needle: string): string | undefined {
  if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
  if (typeof item.prompt === "string" && item.prompt.toLowerCase().includes(OWN_HOOK_MARKER)) return "prompt";
  const args = handlerArguments(item)?.map((value) => value.replaceAll("\\", "/").toLowerCase());
  if (!args) return undefined;
  const runner = args[0]?.split("/").at(-1);
  if (!runner) return undefined;
  const [, file, action] = args;
  if (/^node(?:\.exe)?$/.test(runner)) {
    const managedScript = file === `${needle}/agent-workflow.mjs` || file === `${needle}/agent-workflow-hook.mjs`;
    return managedScript && MANAGED_HOOK_ACTIONS.has(action) ? action : undefined;
  }
  if (/^python(?:\d+(?:\.\d+)*)?(?:\.exe)?$/.test(runner)
    && args[1] === "-x" && args[2] === "utf8" && args[3] === "-u"
    && args[4] === `${needle}/agent_workflow.py` && LEGACY_PYTHON_HOOK_ACTIONS.has(args[5])) return args[5];
  return undefined;
}
function hasEmptyHooks(item: Json): boolean {
  if (!item || typeof item !== "object" || Array.isArray(item)) return false;
  const hooks = (item as JsonObject).hooks;
  return Array.isArray(hooks) && hooks.length === 0;
}
function removeOwnHooks(value: Json, marker: string): Json {
  const needle = marker.replaceAll("\\", "/").toLowerCase();
  if (Array.isArray(value)) {
    return value.map((item) => removeOwnHooks(item, marker)).filter((item) => !ownHookIdentity(item, needle))
      // a hook group left with no hooks (ours just removed, or already stale) does nothing; drop it
      // instead of letting empty {"hooks":[]} groups accumulate across repeated installs.
      .filter((item) => !hasEmptyHooks(item));
  }
  if (!value || typeof value !== "object") return value;
  const record = value as JsonObject;
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(record)) if (!key.startsWith("agent-workflow-")) result[key] = removeOwnHooks(item, marker);
  return result;
}
type LocaleTerm = { avoid: string; use: string; exceptions: string[] };
// Only the <!-- lint:start/end --> block feeds the injected locale context; the rest of vocabulary.md is human reference.
function localeLintTerms(source: string): LocaleTerm[] {
  const path = join(source, ".agents", "skills", "localization-tw", "references", "vocabulary.md");
  if (!existsSync(path)) throw new Error(`locale lint source missing: ${path}`);
  const match = readFileSync(path, "utf8").match(/<!-- lint:start -->([\s\S]*?)<!-- lint:end -->/);
  if (!match) throw new Error("localization-tw vocabulary.md has no <!-- lint:start/end --> block");
  const terms: LocaleTerm[] = [];
  for (const row of match[1].split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("|")).slice(2)) {
    const cells = row.split("|").slice(1, -1).map((cell) => cell.trim());
    if (cells.length < 2) continue;
    const avoids = cells[0].split("/").map((cell) => cell.trim()).filter(Boolean);
    const uses = cells[1].split("/").map((cell) => cell.trim());
    const exceptions = (cells[2] || "").split(/、|,/).map((cell) => cell.trim()).filter(Boolean);
    avoids.forEach((avoid, index) => terms.push({ avoid, use: uses[index] || uses[0], exceptions }));
  }
  // Longer terms must be checked first so a shorter substring (數據 inside 數據庫) doesn't fire twice.
  return terms.sort((a, b) => b.avoid.length - a.avoid.length);
}
// The policy carries only the vocabulary; the core language rules stay resident in AGENTS.md.
function writeLocalizationPolicy(source: string, runtime: string, records: FileRecord[], dryRun: boolean): void {
  const content = `${JSON.stringify({ terms: localeLintTerms(source) }, null, 2)}\n`;
  const destination = join(runtime, "localization-tw-policy.json");
  if (!dryRun) writeAtomic(destination, content);
  records.push({ path: destination, sha256: sha256(content), kind: "runtime" });
}
function mergeHookEvents(current: JsonObject, replaced: JsonObject, codexRuntime?: string): JsonObject {
  if (codexRuntime) {
    const needle = codexRuntime.replaceAll("\\", "/").toLowerCase();
    return Object.fromEntries([...new Set([...Object.keys(current), ...Object.keys(replaced)])].map((event) => {
      const previous = Array.isArray(current[event]) ? current[event] as Json[] : [];
      const additions = Array.isArray(replaced[event]) ? structuredClone(replaced[event]) as JsonObject[] : [];
      const updated = previous.map((group) => {
        if (!group || typeof group !== "object" || Array.isArray(group) || !Array.isArray(group.hooks)) return group;
        const hooks = group.hooks.flatMap((item) => {
          const identity = ownHookIdentity(item, needle);
          if (!identity) return [item];
          const replacement = additions.find((candidate) =>
            (candidate.matcher ?? null) === (group.matcher ?? null)
            && Array.isArray(candidate.hooks) && candidate.hooks.some((hook) => ownHookIdentity(hook, needle) === identity));
          if (!replacement) return [];
          const handlers = replacement.hooks as Json[];
          const index = handlers.findIndex((hook) => ownHookIdentity(hook, needle) === identity);
          return handlers.splice(index, 1);
        });
        return { ...group, hooks };
      });
      // Unchanged user groups and in-place replacements keep the indexes used by Codex hook trust.
      return [event, [...updated, ...additions.filter((group) => !hasEmptyHooks(group))]];
    }));
  }
  const merged: JsonObject = { ...current };
  for (const [event, groups] of Object.entries(replaced)) {
    const existingGroups = Array.isArray(current[event]) ? current[event] as Json[] : [];
    merged[event] = [...existingGroups, ...(Array.isArray(groups) ? groups : [])];
  }
  return merged;
}
let cachedNodeOnPath: boolean | undefined;
function isNodeOnPath(): boolean {
  if (cachedNodeOnPath !== undefined) return cachedNodeOnPath;
  try {
    const probe = spawnSync("node", ["--version"], { encoding: "utf8", windowsHide: true });
    cachedNodeOnPath = probe.status === 0;
  } catch {
    cachedNodeOnPath = false;
  }
  return cachedNodeOnPath;
}

function normalizeHookCommand(command: string, platform: Platform, node: string): string {
  if (platform === "Antigravity") {
    if (isNodeOnPath()) {
      return command.replace(/^"\{\{NODE_EXE\}\}"\s*/, "node ").replace(/^\{\{NODE_EXE\}\}\s*/, "node ");
    }
    const withNode = command.replaceAll("{{NODE_EXE}}", () => node);
    return process.platform === "win32" ? `"${withNode}"` : withNode;
  }
  return command.replaceAll("{{NODE_EXE}}", () => node);
}

// Encode the installer's argv so both PowerShell and cmd pass it through unchanged.
function codexWindowsHook(command: string): string {
  const args = hookArguments(command);
  const encodedArgv = Buffer.from(JSON.stringify(args), "utf8").toString("base64");
  const script = `$ProgressPreference = 'SilentlyContinue'; [Console]::OutputEncoding = [Text.UTF8Encoding]::new($false); $argv = ConvertFrom-Json ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${encodedArgv}'))); $program = $argv[0]; $arguments = $argv[1..($argv.Count - 1)]; & $program @arguments; exit $LASTEXITCODE`;
  return `powershell.exe -NoProfile -NonInteractive -OutputFormat Text -EncodedCommand ${Buffer.from(script, "utf16le").toString("base64")}`;
}

function normalizeHookCommands(value: Json, platform: Platform, node: string): Json {
  if (Array.isArray(value)) return value.map((item) => normalizeHookCommands(item, platform, node));
  if (!value || typeof value !== "object") return value;
  const record = value as JsonObject;
  const result: JsonObject = {};
  for (const [key, item] of Object.entries(record)) {
    if (key === "command" && typeof item === "string") {
      result[key] = normalizeHookCommand(item, platform, node);
    } else {
      result[key] = normalizeHookCommands(item, platform, node);
    }
  }
  if (platform === "Codex" && process.platform === "win32" && typeof result.command === "string") {
    result.commandWindows ??= codexWindowsHook(result.command);
  }
  return result;
}

// Templates join the runtime directory and the bundle name with a backslash. On POSIX a shell keeps
// that backslash inside double quotes and Node reads it as part of the file name, so it becomes "/".
function renderHook(fragment: JsonObject, runtime: string, state: string, node: string, platform: Platform): JsonObject {
  const separator = process.platform === "win32" ? "\\\\" : "/";
  const templated = JSON.stringify(fragment)
    .replaceAll("{{RUNTIME_DIR}}\\\\", () => `${runtime.replaceAll("\\", "\\\\")}${separator}`)
    .replaceAll("{{RUNTIME_DIR}}", () => runtime.replaceAll("\\", "\\\\"))
    .replaceAll("{{STATE_ROOT}}", () => state.replaceAll("\\", "\\\\"));
  return normalizeHookCommands(JSON.parse(templated) as JsonObject, platform, node) as JsonObject;
}

// Returns whether the hook file's content changes, which Codex treats as hooks to review again.
function mergeHook(fragment: JsonObject, destination: string, runtime: string, state: string, node: string, dryRun: boolean, platform: Platform): boolean {
  const normalizedReplaced = renderHook(fragment, runtime, state, node, platform);
  const original: JsonObject = existsSync(destination) ? readJson(destination) : {};
  const current = platform === "Codex" ? original : removeOwnHooks(original, runtime) as JsonObject;
  const topLevel = platform === "Antigravity";
  const merged = topLevel ? { ...current, ...normalizedReplaced } : {
    ...current,
    hooks: mergeHookEvents((current.hooks || {}) as JsonObject, (normalizedReplaced.hooks || {}) as JsonObject, platform === "Codex" ? runtime : undefined)
  };
  if (!dryRun) writeJson(destination, merged);
  return canonicalJson(original.hooks ?? null) !== canonicalJson(merged.hooks ?? null);
}
// Turns the repository's AGENTS.md into the canonical entrypoint installed for every project (only
// ~/.agents/AGENTS.md carries this body; platform entrypoints import or point at it): lines that only
// apply inside this repository or name a skill that is not installed are dropped, and links into
// .agents/ point at the canonical home copy, the one place they resolve from another project.
function installedEntryBody(body: string, presentSkills: string[]): string {
  return body.split(/\r?\n/).filter((line) => {
    if (/<!--\s*repo-only\s*-->/i.test(line)) return false;
    const marker = line.match(/<!--\s*skill:([a-z0-9-]+)\s*-->/i); return !marker || presentSkills.includes(marker[1]);
  }).join("\n").replaceAll("](.agents/", "](~/.agents/");
}
// Blocks written by v4 through v8 are recognized, so an upgrade replaces an older block instead of
// adding a second one beside it.
const MANAGED_ENTRY_BLOCK = /<!-- agent-workflow v[45678] managed:start -->[\s\S]*?<!-- agent-workflow v[45678] managed:end -->/;
function managedEntryBlock(value: string): string | undefined {
  return value.match(MANAGED_ENTRY_BLOCK)?.[0];
}
function withoutManagedRules(value: string, firstOnly = false): string {
  // The installer surrounds its block with two leading LF characters and one trailing LF.
  const blocks = new RegExp(String.raw`(?:\n\n)?${MANAGED_ENTRY_BLOCK.source}\r?\n?`, firstOnly ? "" : "g");
  return value.replace(blocks, (match, offset: number) => {
    const end = offset + match.length;
    return offset && end < value.length && !/[\r\n]/.test(value[offset - 1] + value[end]) ? "\n" : "";
  });
}
function removeManagedEntryBlock(path: string, digest: string, dryRun: boolean, roots: string[]): boolean {
  if (linkedAncestor(path, roots) || !existsSync(path)) return false;
  const raw = readFileSync(path, "utf8"); const block = managedEntryBlock(raw);
  if (!block || sha256(block) !== digest) return false;
  if (!dryRun) writeAtomic(path, withoutManagedRules(raw, true));
  return true;
}
// `imports` maps a destination to the lines that replace the copied body in its managed block: an
// import line for a platform that can include the canonical file, or a pointer line telling the agent
// to read it for a platform that cannot. Only a destination without an entry carries the body itself.
function managedEntrypoint(source: string, canonical: string, records: FileRecord[], dryRun: boolean, presentSkills: string[], imports: Map<string, string>): void {
  const begin = "<!-- agent-workflow v8 managed:start -->", end = "<!-- agent-workflow v8 managed:end -->";
  const body = installedEntryBody(readFileSync(source, "utf8").trim(), presentSkills);
  for (const path of [canonical, ...imports.keys()]) {
    const managed = imports.get(path) ?? body;
    const block = `${begin}\n${managed}\n${end}`;
    // Each file preserves its own unmanaged content, so platform-specific rules stay at their source.
    if (!dryRun) {
      const own = existsSync(path) ? withoutManagedRules(readFileSync(path, "utf8")) : "";
      writeAtomic(path, `${own ? `${own}\n\n` : ""}${block}\n`);
    }
    records.push({ path, sha256: sha256(block), kind: "platform-entrypoint" });
  }
}
export async function install(options: InstallOptions): Promise<number> {
  if (options.action === "Verify") return verify(options);
  if (options.action === "Uninstall") return uninstall(options);
  const state = stateRoot(options.root); const runtime = join(state, "runtime"); const source = sourceRoot(); const managedPath = join(state, "managed-runtime.json"); const previous = existsSync(managedPath) ? readJson(managedPath) : {};
  const guardRoots = managedRoots(state, previous, Object.values(roots(options)));
  for (const bundle of ["agent-workflow.mjs", "agent-workflow-hook.mjs"]) {
    if (!existsSync(join(source, "dist", bundle))) throw new Error(`distribution bundle ${bundle} is missing; run npm run build before installing from a clone`);
  }
  if (options.integrations.length) {
    const known = (readJson(join(source, "adapters", "upstream-manifest.json")).integrations || {}) as JsonObject;
    const unknown = options.integrations.filter((name) => !known[name]);
    // Fail before anything is written, so a typo does not leave a half-finished install.
    if (unknown.length) throw new Error(`unknown integration: ${unknown.join(", ")} (known: ${Object.keys(known).join(", ")})`);
  }
  const skillCatalog = catalog(source);
  const manifest = readJson(join(source, "adapters", "managed-manifest.json"));
  const retiredSkills = manifest.retired_skills || [];
  if (!Array.isArray(retiredSkills) || retiredSkills.some((name) => typeof name !== "string" || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || skillCatalog[name])) throw new Error("invalid retired_skills: expected non-catalog skill names");
  const selected = targetPlatforms(options.target);
  const { selectedSkills, enabled } = await selectSkills(skillCatalog, options, previous, selected);
  const records: FileRecord[] = []; const notices: string[] = [];
  const canonical = join(home(), ".agents"); const sharedSkills = join(canonical, "skills"); const targetRoots = roots(options);
  const mcpPlans = enabled.map(platform => ({ platform, ...prepareMcp(platform, targetRoots[platform], guardRoots) }));
  const skillBackup = join(state, "migrations", `skills-${now().replace(/[:.]/g, "-")}-${process.pid}`);
  const previousTargets = recordedTargets(previous);
  const previousRoots = { ...targetRoots, ...previousTargets };
  const directories = new Set([sharedSkills]);
  const relocated = new Set<string>();
  for (const platform of Object.keys(platforms) as Platform[]) {
    directories.add(join(targetRoots[platform], ...platforms[platform].skills));
    const old = join(previousRoots[platform], ...platforms[platform].skills);
    if (!selected.includes(platform)) directories.add(old);
    else if (pathKey(previousRoots[platform]) !== pathKey(targetRoots[platform])) relocated.add(old);
  }
  // A custom state root can put the backup itself in a platform's discovery path.
  const backupRoot = rootIdentity(skillBackup);
  const overlapsBackup = (directory: string): boolean => {
    const root = rootIdentity(directory);
    return backupRoot === root || backupRoot.startsWith(root + sep) || root.startsWith(backupRoot + sep);
  };
  // The old target leaves the registry after relocation. Its discovery path still applies
  // to every platform that shares this backup location on subsequent repairs.
  const oldOverlap = previous.retirement_backup_overlap === true || [...relocated].some(overlapsBackup);
  const preserveBackups = oldOverlap || [...directories].some(overlapsBackup);
  if (preserveBackups) notices.push("--state-root 的備份位置與技能目錄重疊，保留需要搬移的退役技能原檔。");
  const imports = new Map<string, string[]>();
  const materializedSkills = new Set(selectedSkills);
  const exposures: { platform: Platform; name: string; destination: string }[] = [];
  const retirements: { platform: Platform; name: string; path: string; status: string }[] = [];
  const retirementActions: (() => void)[] = [];
  const platformSkillRoots = selected.map((platform) => rootIdentity(join(targetRoots[platform], ...platforms[platform].skills))); const sharedIdentity = rootIdentity(sharedSkills);
  if (new Set(platformSkillRoots).size !== platformSkillRoots.length || platformSkillRoots.some((root) => root === sharedIdentity || root.startsWith(sharedIdentity + sep) || sharedIdentity.startsWith(root + sep))) throw new Error("platform skills roots must be distinct and outside the shared skills directory");
  if (linkedAncestor(sharedSkills, guardRoots)) throw new Error(`shared skills root must be an ordinary directory: ${sharedSkills}`);
  // Preflight every exposure before writing: unknown skills have no authoritative version to pick.
  for (const platform of selected) {
    const skillRoot = join(targetRoots[platform], ...platforms[platform].skills);
    const hookPath = join(targetRoots[platform], ...platforms[platform].hook);
    if (existsSync(hookPath)) {
      try { readJson(hookPath); }
      catch { throw new Error(`Cannot read hook configuration: ${hookPath}`); }
    }
    if (linkedAncestor(skillRoot, guardRoots)) throw new Error(`skills root must be an ordinary directory: ${skillRoot}`);
    for (const name of retiredSkills as string[]) {
      const destination = join(skillRoot, name); const shared = join(sharedSkills, name);
      const existing = lstatSync(destination, { throwIfNoEntry: false });
      if (!existing) continue;
      const oldRecords = (Array.isArray(previous.files) ? previous.files : []).filter((item): item is FileRecord => Boolean(item && typeof item === "object" && !Array.isArray(item) && typeof item.path === "string" && (pathKey(item.path) === pathKey(destination) || pathKey(item.path).startsWith(pathKey(destination) + sep))));
      const link = oldRecords.find((item) => item.kind === "platform-skill-link" && pathKey(item.path) === pathKey(destination));
      const safeLink = Boolean(link && safeSkillLink(link, previous, guardRoots) && link.target === resolve(shared) && link.sha256 === sha256(resolve(shared)) && linkMatches(destination, shared) && unchangedSkill(shared, previous, "canonical-skill"));
      const safeCopy = Boolean(!preserveBackups && !existing.isSymbolicLink() && existing.isDirectory() && unchangedSkill(destination, previous, "platform-skill"));
      const safe = safeLink || safeCopy;
      retirements.push({ platform, name, path: destination, status: safe ? (options.dryRun ? "planned" : "retired") : "preserved" });
      if (safe) retirementActions.push(() => {
        if (safeLink) unlinkSync(destination);
        else { const backup = join(skillBackup, platform, name); mkdirSync(dirname(backup), { recursive: true }); renameSync(destination, backup); }
      });
      // Prevent generic pruning from deleting a preserved, user-modified retirement candidate.
      if (!safe) records.push(...oldRecords);
    }
    const names = new Set(selectedSkills.filter(skill =>
      (skillCatalog[skill].bundle !== sdlcBundle || enabled.includes(platform)) &&
      (!Array.isArray(skillCatalog[skill].platforms) || (skillCatalog[skill].platforms as Json[]).includes(platform))));
    const recordedLinks = new Set(
      (Array.isArray(previous.files) ? previous.files : [])
        .filter((item): item is FileRecord => Boolean(item && typeof item === "object" && !Array.isArray(item) && item.kind === "platform-skill-link" && typeof item.path === "string"))
        .map((item) => pathKey(item.path))
    );
    if (existsSync(skillRoot)) for (const name of readdirSync(skillRoot)) {
      const destination = join(skillRoot, name);
      if (recordedLinks.has(pathKey(destination))) continue;
      if (skillCatalog[name]?.bundle === sdlcBundle) {
        if (!names.has(name) && linkPointsTo(destination, join(sharedSkills, name))) {
          throw new Error(`Unrecorded skill link: ${destination}. Confirm ownership and move the link aside before retrying.`);
        }
        continue;
      }
      const allowed = skillCatalog[name]?.platforms;
      if (!retiredSkills.includes(name) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && (!Array.isArray(allowed) || allowed.includes(platform)) && existsSync(join(destination, "SKILL.md"))) names.add(name);
    }
    for (const name of names) {
      if (skillCatalog[name]) materializedSkills.add(name);
      const destination = join(skillRoot, name); const shared = join(sharedSkills, name); const existing = lstatSync(destination, { throwIfNoEntry: false });
      if (linkedAncestor(shared, guardRoots)) throw new Error(`shared skill must be an ordinary directory: ${shared}`);
      if (existing?.isSymbolicLink()) {
        if (!linkMatches(destination, shared)) throw new Error(`unexpected skill link: ${destination}; expected ${shared}`);
      } else if (existing) {
        if (!existing.isDirectory()) throw new Error(`skill path is not a directory: ${destination}`);
        const entries = skillEntries(destination);
        if (!skillCatalog[name]) {
          const originals = imports.get(name) || [];
          for (const authority of [...(existsSync(shared) ? [shared] : []), ...originals]) {
            const authoritativeEntries = skillEntries(authority);
            if ([...entries].some(([path, digest]) => authoritativeEntries.has(path) && authoritativeEntries.get(path) !== digest)) throw new Error(`conflicting shared skill ${name}: ${destination} differs from ${authority}; originals preserved`);
          }
          imports.set(name, [...originals, destination]);
        }
      }
      exposures.push({ platform, name, destination });
    }
  }
  for (const skill of materializedSkills) {
    const sourceSkill = join(source, ".agents", "skills", skill); const shared = join(sharedSkills, skill);
    if (!existsSync(join(sourceSkill, "SKILL.md"))) throw new Error(`skill source is missing: ${sourceSkill}`);
    skillDigest(sourceSkill);
    if (linkedAncestor(shared, guardRoots)) throw new Error(`shared skill must be an ordinary directory: ${shared}`);
    if (existsSync(shared)) skillDigest(shared);
  }
  for (const plan of mcpPlans) {
    if (!options.dryRun) plan.apply();
    notices.push(`${plan.platform} MCP：${plan.added.length ? (options.dryRun ? "預計新增 " : "已新增 ") + plan.added.join("、") : "沿用既有設定"}`);
  }
  if (!options.dryRun) for (const retire of retirementActions) retire();
  copyFile(join(source, "dist", "agent-workflow.mjs"), join(runtime, "agent-workflow.mjs"), records, "runtime", options.dryRun);
  copyFile(join(source, "dist", "agent-workflow-hook.mjs"), join(runtime, "agent-workflow-hook.mjs"), records, "runtime", options.dryRun);
  // Only adapters/'s top-level manifests are shared; every adapters/<platform>/ subtree (hook templates, settings,
  // instructions) is read from the source at install time and lands only in that platform's own root.
  for (const file of filesAt(join(source, "adapters"))) {
    const inside = relative(join(source, "adapters"), file);
    if (!/[\\/]/.test(inside)) copyFile(file, join(runtime, "adapters", inside), records, "runtime", options.dryRun);
  }
  pruneRuntime(runtime, records, options.dryRun);
  if (selectedSkills.includes("localization-tw")) writeLocalizationPolicy(source, runtime, records, options.dryRun);
  const cliDirectory = installCliShims(join(source, "dist", "agent-workflow.mjs"), options, records);
  if (!options.dryRun) for (const [name, originals] of imports) for (const original of originals) cpSync(original, join(sharedSkills, name), { recursive: true, force: false });
  for (const skill of materializedSkills) {
    const sourceSkill = join(source, ".agents", "skills", skill); const shared = join(sharedSkills, skill);
    if (!options.dryRun && existsSync(shared) && skillDigest(sourceSkill) !== skillDigest(shared)) cpSync(shared, join(skillBackup, "canonical", skill), { recursive: true, errorOnExist: true, force: false });
    copyTree(sourceSkill, shared, records, "canonical-skill", options.dryRun);
  }
  const entrySource = existsSync(join(source, "AGENTS.md")) ? join(source, "AGENTS.md") : join(runtime, "AGENTS.md");
  const retainedPlatformSkills = (Array.isArray(previous.files) ? previous.files : [])
    .filter((item): item is FileRecord => Boolean(item && typeof item === "object" && !Array.isArray(item) && item.kind === "platform-skill-link" && typeof item.path === "string"))
    .filter((record) => !selected.some((platform) => pathKey(record.path).startsWith(pathKey(previousRoots[platform]) + sep) || pathKey(record.path).startsWith(pathKey(targetRoots[platform]) + sep)))
    .map((record) => basename(record.path));
  const presentSkills = [...new Set([...exposures.map((exposure) => exposure.name), ...retainedPlatformSkills])];
  // Claude and Antigravity import the canonical rules. Codex has no import syntax and loads a single global
  // file, so its block tells the agent to read the canonical file. A reviewer gets every rule it needs from its definition and brief.
  const entryImports = new Map<string, string>();
  if (selected.includes("Codex")) entryImports.set(join(targetRoots.Codex, platforms.Codex.entrypoint), `開始任何工作前，先完整讀取 \`${join(canonical, "AGENTS.md")}\` 並遵守其中的共用規則。僅當能確認本次對話已載入該檔目前的完整內容（含自訂文字）時才可沿用，版本號相同不足以判定。code-reviewer 與 security-reviewer 不讀該檔，只依自己的定義與收到的 review brief 審查。`);
  for (const platform of ["Claude", "Antigravity"] as const) {
    if (!selected.includes(platform)) continue;
    const entry = join(targetRoots[platform], platforms[platform].entrypoint);
    // Claude expands `@~/...`; Antigravity expands `@[label](path)` relative to the rule file's directory.
    const shared = platform === "Claude"
      ? "@~/.agents/AGENTS.md"
      : `@[AGENTS.md](${relative(dirname(entry), join(canonical, "AGENTS.md")).replaceAll("\\", "/")})`;
    entryImports.set(entry, shared);
  }
  const skillRollbacks: { destination: string; undo: () => void }[] = [];
  try {
    for (const { name, platform, destination } of exposures) {
      const undo = linkSkill(join(sharedSkills, name), destination, join(skillBackup, platform, name), records, options.dryRun, guardRoots);
      if (undo && skillCatalog[name]?.bundle === sdlcBundle) skillRollbacks.push({ destination, undo });
    }
    if (existsSync(entrySource)) managedEntrypoint(entrySource, join(canonical, "AGENTS.md"), records, options.dryRun, presentSkills, entryImports);
    // On Windows execPath has the casing of whichever PATH entry started Node. Keeping the recorded one leaves the hooks
    // unchanged, so Codex does not ask to approve them again.
    const node = typeof previous.node === "string" && pathKey(previous.node) === pathKey(process.execPath) ? previous.node : process.execPath;
    const recordedRules = (list: string): string[] => Array.isArray(((previous.claude_permissions || {}) as JsonObject)[list]) ? ((previous.claude_permissions as JsonObject)[list] as string[]).map(String) : [];
    let claudeAskRecorded = recordedRules("ask"); let claudeAllowRecorded = recordedRules("allow");
    for (const platform of selected) {
      const root = targetRoots[platform];
      const fragment = readJson(join(source, "adapters", platform.toLowerCase(), platform === "Claude" ? "settings.hooks.json" : "hooks.json"));
      const hooksChanged = mergeHook(fragment, join(root, ...platforms[platform].hook), runtime, state, node, options.dryRun, platform);
      if (platform === "Codex" && hooksChanged) notices.push(CODEX_REVIEW_NOTICE);
      if (!options.dryRun && platform !== "Antigravity") removeStaleAgentTemps(join(root, "agents"));
      if (platform !== "Antigravity") installReviewerAgents(join(source, "adapters", platform.toLowerCase(), "agents"), join(root, "agents"), previous, records, notices, options.dryRun, guardRoots);
      if (platform === "Claude") {
        pruneClaudeOrchestrationDirectory(join(root, ...platforms[platform].hook), state, options.dryRun);
        const rules = readJson(join(source, "adapters", "claude", "settings.permissions.json")).permissions as JsonObject;
        claudeAskRecorded = ensureClaudeRules(join(root, ...platforms[platform].hook), "ask", (rules.ask as string[]) || [], claudeAskRecorded, options.dryRun);
        claudeAllowRecorded = ensureClaudeRules(join(root, ...platforms[platform].hook), "allow", [reviewCopyReadRule(state)], claudeAllowRecorded, options.dryRun, true);
      }
    }
    const rewrittenSkillRoots = [...materializedSkills].map((skill) => join(sharedSkills, skill));
    const planned = pruneManagedAssets(previous, records, canonical, selected, previousRoots, rewrittenSkillRoots, retiredSkills as string[], options.dryRun, guardRoots);
    // Preserve names affected by old links after dropping the old target.
    const retained = new Set((retiredSkills as string[]).filter((name) => Array.isArray(previous.retained_retired_skills) && previous.retained_retired_skills.includes(name)));
    if (relocated.size) {
      const oldReferences = remainingSkillTargets(relocated, guardRoots, planned);
      for (const name of retiredSkills as string[]) {
        if (skillReferenced(join(sharedSkills, name), oldReferences)) retained.add(name);
      }
    }
    const archived = new Set<string>();
    const candidates = (retiredSkills as string[]).filter((name) => {
      const shared = join(sharedSkills, name);
      return !preserveBackups && !retained.has(name) && !linkedAncestor(shared, guardRoots) && existsSync(shared) && unchangedSkill(shared, previous, "canonical-skill");
    });
    if (candidates.length) {
      const references = remainingSkillTargets(directories, guardRoots, planned);
      for (const name of candidates) {
        const shared = join(sharedSkills, name);
        const backup = join(skillBackup, "canonical", name);
        if (skillReferenced(shared, references)) continue;
        if (linkedAncestor(backup, guardRoots) || existsSync(backup)) continue;
        if (!options.dryRun) {
          mkdirSync(dirname(backup), { recursive: true });
          renameSync(shared, backup);
          skillRollbacks.push({
            destination: `${shared} (backup: ${backup})`,
            undo: () => {
              if (linkedAncestor(shared, guardRoots) || linkedAncestor(backup, guardRoots) || lstatSync(shared, { throwIfNoEntry: false })
                || !unchangedSkill(backup, previous, "canonical-skill", shared)) throw new Error("skill path or backup changed");
              renameSync(backup, shared);
            }
          });
          archived.add(pathKey(shared));
        }
        notices.push(`${options.dryRun ? "預計備份" : "已備份"}退役共用技能 ${name} 至 ${backup}`);
      }
    }
    // A single-platform repair must keep the other platforms visible to Verify and Uninstall.
    for (const item of Array.isArray(previous.files) ? previous.files : []) {
      if (!item || typeof item !== "object") continue;
      const record = item as FileRecord;
      if (typeof record.path !== "string" || records.some((current) => pathKey(current.path) === pathKey(record.path))) continue;
      if (record.kind === "canonical-skill" && [...archived].some((root) => pathKey(record.path).startsWith(root + sep))) continue;
      // `records` already holds the full file list of every canonical skill rewritten this run. A
      // source-deleted file still on disk with its recorded hash could not be removed; keeping its
      // record lets the next run retry.
      if (record.kind === "canonical-skill" && rewrittenSkillRoots.some((root) => pathKey(record.path).startsWith(pathKey(root) + sep))) {
        let removalPending = false;
        try { removalPending = existsSync(record.path) && sha256(readFileSync(record.path)) === record.sha256; } catch { /* an unreadable file is not retried */ }
        if (!removalPending) continue;
      }
      const inSelectedPlatform = selected.some((platform) => pathKey(record.path).startsWith(pathKey(previousRoots[platform]) + sep) || pathKey(record.path).startsWith(pathKey(targetRoots[platform]) + sep));
      if (!inSelectedPlatform && record.kind !== "runtime" && record.kind !== "cli-shim" && record.kind !== "canonical-template") records.push(record);
    }
    const targets = { ...previousTargets, ...Object.fromEntries(selected.map((name) => [name, targetRoots[name]])) } as Record<string, string>;
    // Recorded after this run wrote into the targets, so the real path is the one Verify and Uninstall
    // compare against to decide whether a recorded target can still be trusted as a managed root.
    const targetRealpaths = Object.fromEntries(Object.entries(targets).filter(([, path]) => typeof path === "string").map(([name, path]) => [name, realTarget(path)]));
    if (!options.dryRun) writeJson(managedPath, {
      schema_version: 8, product_version: PRODUCT_VERSION, runtime_kind: "node", node,
      runtime_hash: sha256(readFileSync(join(runtime, "agent-workflow.mjs"))), installed_at: now(), source,
      targets, target_realpaths: targetRealpaths, selected_skills: selectedSkills,
      ...(oldOverlap ? { retirement_backup_overlap: true } : {}),
      ...(retained.size ? { retained_retired_skills: [...retained] } : {}),
      claude_permissions: { ask: claudeAskRecorded, allow: claudeAllowRecorded }, files: records
    });
  } catch (error) {
    const incomplete: string[] = [];
    for (const { destination, undo } of skillRollbacks.reverse()) {
      try { undo(); }
      catch { incomplete.push(destination); }
    }
    if (incomplete.length) throw new Error(`${(error as Error).message}\nCould not restore: ${incomplete.join(", ")}`, { cause: error });
    throw error;
  }
  const integrations = options.integrations;
  const native = integrations.length ? integrations.map((name) => installUpstreamIntegration(name, source, selected, options)) : null;
  const failed = native?.some((item) => (item.results as Json[]).some((result) => (result as JsonObject).status === "failed")) || false;
  output({ ok: !failed, action: options.action, runtime, cli: cliDirectory || null, selected_skills: selectedSkills, retired_skills: retirements, native, notices, skill_backup: !options.dryRun && existsSync(skillBackup) ? skillBackup : null }); return failed ? 1 : 0;
}
function platformHookErrors(platform: Platform, source: string, target: string, state: string, runtime: string, node: string): string[] {
  const path = join(target, ...platforms[platform].hook);
  const template = join(source, "adapters", platform.toLowerCase(), platform === "Claude" ? "settings.hooks.json" : "hooks.json");
  try {
    if (!existsSync(path)) return [`managed ${platform} hooks are missing: ${path}`];
    if (!existsSync(template)) return [`managed ${platform} hook template is missing: ${template}`];
    const rendered = renderHook(readJson(template), runtime, state, node, platform);
    const config = readJson(path);
    if (platform === "Antigravity") {
      return Object.keys(rendered)
        .filter(key => canonicalJson(rendered[key]) !== canonicalJson(config[key] ?? null))
        .map(key => `managed Antigravity hook mismatch (${key}): ${path}`);
    }
    const expected = (rendered.hooks ?? {}) as JsonObject;
    const actual = (config.hooks ?? {}) as JsonObject;
    const needle = runtime.replaceAll("\\", "/").toLowerCase();
    function handlers(groups: Json | undefined, managedOnly: boolean): string[] {
      if (!Array.isArray(groups)) return [];
      return groups.flatMap((group) => {
        if (!group || typeof group !== "object" || Array.isArray(group) || !Array.isArray(group.hooks)) return [];
        return group.hooks
          .filter((item) => !managedOnly || ownHookIdentity(item, needle))
          .map((item) => canonicalJson({ matcher: group.matcher ?? null, hook: item }));
      }).sort();
    }
    return [...new Set([...Object.keys(expected), ...Object.keys(actual)])]
      .filter((event) => canonicalJson(handlers(expected[event], false)) !== canonicalJson(handlers(actual[event], true)))
      .map((event) => `managed ${platform} hook mismatch (${event}): ${path}`);
  } catch {
    return [`managed ${platform} hooks cannot be verified: ${path}`];
  }
}

function skillReferenceErrors(path: string, optionalSkills: Set<string>): string[] {
  const home = homedir();
  const skills = join(home, ".agents", "skills");
  const content = readFileSync(path, "utf8").replace(/^ {0,3}(`{3,}|~{3,})[^\r\n]*[\s\S]*?^ {0,3}\1[^\r\n]*$/gm, "");
  const errors = new Set<string>();
  for (const match of content.matchAll(/\]\(([^\s)#]+)(?:#[^)]*)?\)/g)) {
    const reference = match[1];
    if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(reference)) continue;
    const target = reference.startsWith("~/") ? resolve(home, reference.slice(2)) : resolve(dirname(path), reference);
    const fromSkills = relative(skills, target).split(sep);
    if (fromSkills.length > 1 && optionalSkills.has(fromSkills[0]) && !existsSync(join(skills, fromSkills[0], "SKILL.md"))) continue;
    if (!existsSync(target)) errors.add(`managed skill reference is missing: ${path} -> ${reference}`);
  }
  return [...errors];
}

export function verify(options: InstallOptions): number {
  const state = stateRoot(options.root); const runtime = join(state, "runtime"); const managedPath = join(state, "managed-runtime.json"); const errors: string[] = [];
  if (!existsSync(managedPath)) errors.push("managed state is missing"); else {
    const managed = readJson(managedPath);
    const guardRoots = managedRoots(state, managed);
    if (managed.runtime_kind !== "node") errors.push("managed runtime is not Node");
    errors.push(...cliErrors(managed, state));
    const bundle = join(runtime, "agent-workflow.mjs");
    if (!existsSync(bundle)) errors.push("runtime bundle is missing"); else if (managed.runtime_hash !== sha256(readFileSync(bundle))) errors.push("runtime bundle hash mismatch");
    const source = typeof managed.source === "string" ? managed.source : "";
    if (!source || !existsSync(join(source, "dist", "agent-workflow.mjs"))) errors.push("recorded source bundle is missing");
    else if (existsSync(bundle) && sha256(readFileSync(join(source, "dist", "agent-workflow.mjs"))) !== sha256(readFileSync(bundle))) errors.push("source and installed runtime bundle differ");
    const targets = recordedTargets(managed);
    if (typeof managed.node !== "string" || !isAbsolute(managed.node) || !executableFile(managed.node)) errors.push("invalid Node executable record");
    const entries = new Set([join(home(), ".agents", "AGENTS.md")]);
    for (const platform of Object.keys(platforms) as Platform[]) {
      const target = targets[platform];
      if (!target) continue;
      entries.add(join(target, platforms[platform].entrypoint));
      if (source && typeof managed.node === "string") errors.push(...platformHookErrors(platform, source, target, state, runtime, managed.node));
    }
    const manifest = join(runtime, "adapters", "managed-manifest.json");
    const optionalSkills = new Set<string>();
    const retiredSkills = new Set<string>();
    const skillsRoot = join(homedir(), ".agents", "skills");
    let catalog: JsonObject = {};
    if (existsSync(manifest)) {
      try {
        const contents = readJson(manifest);
        catalog = (contents.skills ?? {}) as JsonObject;
        for (const [name, skill] of Object.entries(catalog)) if (!(skill as JsonObject).required) optionalSkills.add(name);
        if (Array.isArray(contents.retired_skills)) for (const name of contents.retired_skills) if (typeof name === "string") retiredSkills.add(name);
      } catch { errors.push(`managed skill catalog cannot be read: ${manifest}`); }
    }
    for (const item of Array.isArray(managed.files) ? managed.files : []) {
      if (!item || typeof item !== "object") continue;
      const record = item as JsonObject;
      if (typeof record.path !== "string" || typeof record.sha256 !== "string") { errors.push("managed state contains an invalid file record"); continue; }
      const skill = record.kind === "canonical-skill" ? relative(skillsRoot, record.path).split(sep)[0] : "";
      if (retiredSkills.has(skill)) continue;
      try {
        if (record.kind === "platform-skill-link") {
          if (!safeSkillLink(record, managed, guardRoots) || typeof record.target !== "string" || record.sha256 !== sha256(resolve(record.target)) || !linkMatches(record.path, record.target)) errors.push(`managed skill link mismatch: ${record.path}`);
        } else if (record.kind === "platform-entrypoint") {
          entries.delete(record.path);
          if (!existsSync(record.path) || sha256(managedEntryBlock(readFileSync(record.path, "utf8")) || "") !== record.sha256) errors.push(`managed entrypoint block mismatch: ${record.path}`);
        } else if (!existsSync(record.path)) errors.push(`managed file is missing: ${record.path}`);
        else if (sha256(readFileSync(record.path)) !== record.sha256) errors.push(`managed file hash mismatch: ${record.path}`);
        else if (Object.hasOwn(catalog, skill) && record.path.endsWith(".md")) errors.push(...skillReferenceErrors(record.path, optionalSkills));
      } catch { errors.push(`managed path cannot be verified: ${record.path}`); }
    }
    for (const path of entries) errors.push(`missing managed entrypoint record, run repair: ${path}`);
  }
  // Verify cannot see Codex's own trust state, so a Codex install always carries the reminder.
  const codexInstalled = existsSync(managedPath) && typeof recordedTargets(readJson(managedPath)).Codex === "string";
  output({ valid: errors.length === 0, runtime_root: runtime, node: process.execPath, errors, notices: codexInstalled ? [CODEX_REVIEW_REMINDER] : [] }); return errors.length ? 1 : 0;
}
export function uninstall(options: InstallOptions): number {
  const state = stateRoot(options.root); const managedPath = join(state, "managed-runtime.json"); if (!existsSync(managedPath)) { output({ ok: true, removed: 0 }); return 0; }
  const managed = readJson(managedPath); let removed = 0;
  const guardRoots = managedRoots(state, managed);
  const targets = recordedTargets(managed);
  const hookFiles = new Map<Platform, string>();
  for (const platform of Object.keys(platforms) as Platform[]) {
    const root = targets[platform];
    if (!root) continue;
    const path = join(root, ...platforms[platform].hook);
    if (linkedAncestor(path, guardRoots)) {
      output({ ok: false, removed: 0, errors: [`Restore the original hook file and its parent directories before retrying uninstall: linked path ${path}`] });
      return 1;
    }
    hookFiles.set(platform, path);
  }
  // Every hook file is read and parsed before anything is removed, so an unreadable one fails the uninstall with the runtime, links and record intact for a retry. Each file is written once, and only when something of ours was in it.
  const hookWrites: Array<[string, JsonObject]> = [];
  for (const [platform, hookFile] of hookFiles) {
    if (linkedAncestor(hookFile, guardRoots)) throw new Error(`hook path changed during uninstall: ${hookFile}`);
    if (!existsSync(hookFile)) continue;
    const current = readJson(hookFile); const cleaned = removeOwnHooks(current, join(state, "runtime")) as JsonObject; const permissions = cleaned.permissions as JsonObject | undefined;
    if (platform === "Claude" && permissions && Array.isArray(permissions.additionalDirectories)) permissions.additionalDirectories = permissions.additionalDirectories.filter((item) => resolve(String(item)) !== resolve(join(state, "orchestration")));
    if (platform === "Claude" && permissions) for (const list of ["ask", "allow"]) {
      const added = new Set(Array.isArray(((managed.claude_permissions || {}) as JsonObject)[list]) ? ((managed.claude_permissions as JsonObject)[list] as string[]).map(String) : []);
      const rules = permissions[list];
      if (Array.isArray(rules) && added.size) permissions[list] = rules.filter((item) => !added.has(String(item)));
    }
    if (JSON.stringify(cleaned) !== JSON.stringify(current)) hookWrites.push([hookFile, cleaned]);
  }
  if (!options.dryRun) for (const [hookFile, cleaned] of hookWrites) writeJson(hookFile, cleaned);
  for (const item of Array.isArray(managed.files) ? managed.files : []) {
    if (!item || typeof item !== "object") continue;
    const record = item as JsonObject;
    // A user-edited or untracked entrypoint may still import a legacy platform rule.
    if (typeof record.path !== "string" || typeof record.sha256 !== "string" || record.kind === "canonical-skill" || record.kind === "platform-rule") continue;
    if (record.kind === "platform-skill-link") {
      if (safeSkillLink(record, managed, guardRoots) && typeof record.target === "string" && linkMatches(record.path, record.target)) { if (!options.dryRun) unlinkSync(record.path); removed += 1; }
      continue;
    }
    if (linkedAncestor(record.path, guardRoots)) continue;
    if (record.kind === "platform-entrypoint") {
      if (removeManagedEntryBlock(record.path, record.sha256, options.dryRun, guardRoots)) removed += 1;
      continue;
    }
    if (existsSync(record.path) && sha256(readFileSync(record.path)) === record.sha256) {
      if (!options.dryRun) {
        rmSync(record.path);
        // The agents directory the install created goes with its last definition; the user's own agents keep it.
        if (record.kind === "platform-reviewer" && readdirSync(dirname(record.path)).length === 0) rmdirSync(dirname(record.path));
      }
      removed += 1;
    }
  }
  if (!options.dryRun && existsSync(join(state, "runtime"))) rmSync(join(state, "runtime"), { recursive: true, force: true });
  if (!options.dryRun) rmSync(managedPath);
  output({ ok: true, removed, preserved: ["projects", "worktrees", "review-history", "skills", "migrations"] }); return 0;
}
