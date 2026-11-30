import { spawnSync } from "node:child_process";
import { cpSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, symlinkSync, unlinkSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { homedir, tmpdir } from "node:os";
import { fileURLToPath } from "node:url";
import { createInterface } from "node:readline/promises";
import { stdin as input, stdout as outputStream } from "node:process";
import { schemaErrors } from "./lifecycle/task-schema.js";
import { Frontmatter, Json, JsonObject, PRODUCT_VERSION, canonicalJson, frontmatterBody, now, output, parseFrontmatter, projectIdentity, readJson, sha256, stateRoot, writeAtomic, writeJson } from "./core.js";

type Platform = "Claude" | "Codex" | "Antigravity";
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
function linkedAncestor(path: string): boolean {
  for (let current = resolve(path); ; current = dirname(current)) {
    if (lstatSync(current, { throwIfNoEntry: false })?.isSymbolicLink()) return true;
    if (dirname(current) === current) return false;
  }
}
function pathKey(path: string): string { return process.platform === "win32" ? resolve(path).toLowerCase() : resolve(path); }
function rootIdentity(path: string): string {
  let parent = resolve(path); const suffix: string[] = [];
  while (!existsSync(parent) && dirname(parent) !== parent) { suffix.unshift(basename(parent)); parent = dirname(parent); }
  return pathKey(join(existsSync(parent) ? realpathSync.native(parent) : parent, ...suffix));
}
function linkMatches(path: string, target: string): boolean {
  return Boolean(lstatSync(path, { throwIfNoEntry: false })?.isSymbolicLink()) && rootIdentity(resolve(dirname(path), readlinkSync(path))) === rootIdentity(target) && existsSync(target);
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
function unchangedSkill(directory: string, previous: JsonObject, kind: string): boolean {
  try {
    const tree = [...skillEntries(directory)];
    const entries = tree.filter(([, digest]) => digest !== "directory");
    const recorded = (Array.isArray(previous.files) ? previous.files : []).filter((item): item is JsonObject =>
      Boolean(item && typeof item === "object" && !Array.isArray(item) && item.kind === kind && typeof item.path === "string" && pathKey(item.path).startsWith(pathKey(directory) + sep)));
    return tree.every(([path, digest]) => digest !== "directory" || entries.some(([file]) => file.startsWith(path + sep))) && entries.length > 0 && entries.length === recorded.length && entries.every(([path, digest]) =>
      recorded.some((item) => pathKey(String(item.path)) === pathKey(join(directory, path)) && item.sha256 === digest));
  } catch { return false; }
}
function linkSkill(target: string, destination: string, backup: string, records: FileRecord[], dryRun: boolean): void {
  if (linkedAncestor(dirname(destination))) throw new Error(`skills root must be an ordinary directory: ${dirname(destination)}`);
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
}
function npmBinDirectory(options: InstallOptions): string | undefined {
  if (process.env.AGENT_WORKFLOW_CLI_DIR) return process.env.AGENT_WORKFLOW_CLI_DIR;
  if (stateRoot(options.root) !== stateRoot()) return undefined;
  const result = spawnSync("npm prefix -g", { encoding: "utf8", shell: true });
  const prefix = result.status === 0 ? String(result.stdout || "").trim() : "";
  if (!prefix) return undefined;
  return process.platform === "win32" ? prefix : join(prefix, "bin");
}
function installCliShims(runtimeBundle: string, options: InstallOptions, records: FileRecord[]): string | undefined {
  const binDirectory = npmBinDirectory(options);
  if (!binDirectory || !existsSync(binDirectory)) return undefined;
  const staged: FileRecord[] = [];
  try {
    copyFile(runtimeBundle, join(binDirectory, "agent-workflow"), staged, "cli-shim", options.dryRun);
    if (process.platform === "win32") {
      const shim = `@echo off\r\nsetlocal EnableExtensions DisableDelayedExpansion\r\n"${process.execPath}" "%~dp0agent-workflow" %*\r\nexit /b %ERRORLEVEL%\r\n`;
      if (!options.dryRun) writeAtomic(join(binDirectory, "agent-workflow.cmd"), Buffer.from(shim));
      staged.push({ path: join(binDirectory, "agent-workflow.cmd"), sha256: sha256(Buffer.from(shim)), kind: "cli-shim" });
    }
    return binDirectory;
  } catch {
    return undefined;
  } finally {
    records.push(...staged);
  }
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
const MANAGED_ASSET_KINDS = new Set(["canonical-skill", "platform-skill", "platform-skill-link", "canonical-template", "platform-agent", "platform-rule", "platform-entrypoint"]);
type AgentPlatformConfig = { tools?: string; model?: string; effort?: string; sandbox_mode?: string; model_reasoning_effort?: string; instructions_source?: string };
type NativeAgentDefinition = { id: string; description: string; body: string; config: AgentPlatformConfig };
function managedSourceFile(source: string, value: Json | undefined, label: string): string {
  if (typeof value !== "string" || !value.trim() || isAbsolute(value) || /[\\:]/.test(value) || value.split("/").some((part) => part === ".." || !part)) throw new Error(`invalid ${label}: expected a repository-relative file path`);
  const path = resolve(source, value);
  if (!existsSync(path) || !lstatSync(path).isFile()) throw new Error(`${label} is missing: ${path}`);
  const delta = relative(realpathSync(source), realpathSync(path));
  if (isAbsolute(delta) || delta === ".." || delta.startsWith(`..${sep}`)) throw new Error(`invalid ${label}: path leaves the source repository`);
  return path;
}
function codexSourceFile(source: string, value: Json | undefined, label: string): string {
  const path = managedSourceFile(source, value, label);
  const delta = relative(realpathSync(join(source, "adapters", "codex")), realpathSync(path));
  if (isAbsolute(delta) || delta === ".." || delta.startsWith(`..${sep}`)) throw new Error(`invalid ${label}: path leaves the Codex adapter`);
  return path;
}
// `configs` holds each selected platform's own adapter configuration (adapters/<platform>/managed-config.json); an agent listed there belongs to that platform alone.
function nativeAgentDefinitions(source: string, selected: Platform[], configs: Partial<Record<Platform, JsonObject>>): Record<Platform, NativeAgentDefinition[]> {
  const definitions: Record<Platform, NativeAgentDefinition[]> = { Claude: [], Codex: [], Antigravity: [] };
  for (const platform of selected.filter((value) => value !== "Antigravity")) {
    const agents = configs[platform]?.agents ?? {};
    if (!agents || typeof agents !== "object" || Array.isArray(agents)) throw new Error(`invalid ${platform} agents: expected an object`);
    for (const [name, settings] of Object.entries(agents)) {
      if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || !settings || typeof settings !== "object" || Array.isArray(settings)) throw new Error(`invalid agent definition: ${name}`);
      const config = settings as AgentPlatformConfig;
      if (config.model_reasoning_effort !== undefined && !["none", "minimal", "low", "medium", "high", "xhigh", "max", "ultra"].includes(config.model_reasoning_effort)) throw new Error(`invalid reasoning effort for agent ${name} (${platform})`);
      const sourceFile = platform === "Codex" ? codexSourceFile : managedSourceFile;
      const sourcePath = settings.source === undefined ? managedSourceFile(source, `.agents/agents/${name}.md`, `agent source for ${name}`) : sourceFile(source, settings.source, `agent source for ${name}`);
      const raw = readFileSync(sourcePath, "utf8");
      let body = frontmatterBody(raw).trim();
      if (config.instructions_source !== undefined) body += `\n\n${readFileSync(sourceFile(source, config.instructions_source, `agent instructions source for ${name} (${platform})`), "utf8").trim()}`;
      if (!body.trim()) throw new Error(`agent source for ${name} has no instructions`);
      if (platform === "Codex" && body.includes("'''")) throw new Error(`${sourcePath} contains ''' and cannot be embedded in a TOML literal string`);
      definitions[platform].push({ id: `agent-workflow-${name}`, description: String(parseFrontmatter(raw).description || name), body, config });
    }
  }
  return definitions;
}
// Native platforms discover generated role files; canonical bodies may have platform-specific supplements.
function installAgents(definitions: NativeAgentDefinition[], platform: Platform, platformRoot: string, state: string, records: FileRecord[], dryRun: boolean): void {
  if (platform === "Antigravity") return;
  const directory = join(platformRoot, "agents");
  // Temp files a previous generator left behind would otherwise sit next to the real definitions forever.
  if (!dryRun && existsSync(directory)) for (const name of readdirSync(directory)) if (/^\.agent-workflow-.*\.tmp$/.test(name)) rmSync(join(directory, name), { force: true });
  for (const { id, description, body, config } of definitions) {
    let destination: string; let content: string;
    if (platform === "Claude") {
      destination = join(directory, `${id}.md`);
      content = `---\nname: ${id}\ndescription: ${description}\n${config.tools ? `tools: ${config.tools}\n` : ""}${config.model ? `model: ${config.model}\n` : ""}${config.effort ? `effort: ${config.effort}\n` : ""}---\n\n${body}\n`;
    } else {
      destination = join(directory, `${id}.toml`);
      content = `# agent-workflow managed agent\nname = ${JSON.stringify(id)}\ndescription = ${JSON.stringify(description)}\n${config.sandbox_mode ? `sandbox_mode = ${JSON.stringify(config.sandbox_mode)}\n` : ""}${config.model_reasoning_effort ? `model_reasoning_effort = ${JSON.stringify(config.model_reasoning_effort)}\n` : ""}developer_instructions = '''\n${body}\n'''\n`;
    }
    if (!dryRun) writeAtomic(destination, content);
    records.push({ path: destination, sha256: sha256(content), kind: "platform-agent" });
  }
}
// Path of a platform's delegation rule relative to that platform's root; the entry file imports it by this path.
const PLATFORM_DELEGATION = ["agent-workflow", "delegation.md"];
// Installs a platform's delegation rule into that platform's root, the only location that holds it, so no
// other platform's entrypoint, skill directory or agent definition leads to it.
function installPlatformDelegation(sourcePath: string, platformRoot: string, records: FileRecord[], dryRun: boolean): void {
  const destination = join(platformRoot, ...PLATFORM_DELEGATION);
  const content = readFileSync(sourcePath, "utf8");
  if (!dryRun) writeAtomic(destination, content);
  records.push({ path: destination, sha256: sha256(content), kind: "platform-rule" });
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
// rules this install added are recorded so uninstall removes those and leaves the user's own.
function ensureClaudeAskRules(settingsPath: string, rules: string[], recorded: string[], dryRun: boolean): string[] {
  const current = existsSync(settingsPath) ? readJson(settingsPath) : {};
  const permissions = current.permissions && typeof current.permissions === "object" && !Array.isArray(current.permissions) ? current.permissions as JsonObject : {};
  const listed = Array.isArray(permissions.ask) ? permissions.ask as Json[] : [];
  const added = rules.filter((rule) => !listed.includes(rule));
  if (added.length && !dryRun) writeJson(settingsPath, { ...current, permissions: { ...permissions, ask: [...listed, ...added] } });
  return [...new Set([...recorded, ...added])];
}
function pruneManagedAssets(previous: JsonObject, records: FileRecord[], canonical: string, selected: Platform[], targetRoots: Record<Platform, string>, rewrittenSkillRoots: string[], dryRun: boolean): void {
  const keep = new Set(records.filter((record) => MANAGED_ASSET_KINDS.has(record.kind)).map((record) => pathKey(record.path)));
  const managedRoots = [canonical, ...selected.map((platform) => targetRoots[platform])].map(pathKey);
  const rewritten = rewrittenSkillRoots.map(pathKey);
  for (const item of Array.isArray(previous.files) ? previous.files : []) {
    if (!item || typeof item !== "object") continue;
    const record = item as JsonObject;
    if (typeof record.kind !== "string" || !MANAGED_ASSET_KINDS.has(record.kind)) continue;
    if (typeof record.path !== "string" || typeof record.sha256 !== "string") continue;
    const path = resolve(record.path);
    const key = pathKey(path);
    if (keep.has(key) || !managedRoots.some((root) => key === root || key.startsWith(root + sep))) continue;
    // A canonical skill rewritten this run has every source file in `records`, so a record outside
    // that list is a file deleted from the source. Other canonical skills keep their recovery copy.
    const skillRoot = record.kind === "canonical-skill" ? rewritten.find((root) => key.startsWith(root + sep)) : undefined;
    if (record.kind === "canonical-skill" && !skillRoot) continue;
    if (record.kind === "platform-skill-link") {
      if (typeof record.target === "string" && safeSkillLink(record, previous) && linkMatches(path, record.target) && !dryRun) unlinkSync(path);
      continue;
    }
    if (record.kind === "platform-entrypoint") {
      // Let removal failures stop installation before target metadata advances, so Repair can retry.
      removeManagedEntryBlock(path, record.sha256, dryRun);
      continue;
    }
    if (linkedAncestor(path) || !existsSync(path)) continue;
    try {
      if (sha256(readFileSync(path)) !== record.sha256 || dryRun) continue;
      rmSync(path);
      // An emptied directory would keep the skill digest different from the source on every install.
      if (skillRoot) for (let directory = dirname(path); pathKey(directory).startsWith(skillRoot + sep) && readdirSync(directory).length === 0; directory = dirname(directory)) rmdirSync(directory);
    } catch { /* preserve files that cannot be checked or removed */ }
  }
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
function safeSkillLink(record: JsonObject, managed: JsonObject): boolean {
  if (typeof record.path !== "string" || typeof record.target !== "string") return false;
  const name = basename(record.path);
  if (!/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) || rootIdentity(record.target) !== rootIdentity(join(home(), ".agents", "skills", name)) || linkedAncestor(record.target)) return false;
  const targets = (managed.targets || {}) as JsonObject;
  return (Object.keys(platforms) as Platform[]).some((platform) => typeof targets[platform] === "string" && pathKey(record.path as string) === pathKey(join(resolve(targets[platform] as string), ...platforms[platform].skills, name)) && !linkedAncestor(dirname(record.path as string)));
}
function requiredSkills(value: Record<string, JsonObject>): string[] { return Object.entries(value).filter(([, meta]) => meta.required === true).map(([name]) => name); }
async function selectSkills(value: Record<string, JsonObject>, options: InstallOptions, previous: JsonObject): Promise<string[]> {
  let requested = options.skills;
  const previousSelection = Array.isArray(previous.selected_skills)
    ? previous.selected_skills.filter((x): x is string => typeof x === "string" && Boolean(value[x]))
    : [];
  if (!requested && options.action === "Repair" && Array.isArray(previous.selected_skills)) {
    requested = previousSelection.length ? previousSelection.join(",") : requiredSkills(value).join(",");
  }
  if (!requested && !options.nonInteractive && input.isTTY && outputStream.isTTY) {
    const names = Object.keys(value);
    process.stdout.write("請選擇要安裝的 optional skills（可輸入編號並以逗號分隔，0=全部）：\n");
    names.forEach((name, index) => process.stdout.write(`[${index + 1}] ${name}${value[name].required === true ? "（必裝）" : ""}：${String(value[name].description || "無說明")}\n`));
    const reader = createInterface({ input, output: outputStream });
    const answer = (await reader.question("選擇：")).trim(); reader.close();
    requested = answer === "0" ? "all" : answer.split(",").map((item) => names[Number(item.trim()) - 1]).filter(Boolean).join(",");
  }
  // "all" installs every optional skill. With no request at all, a re-install keeps whatever the
  // previous install selected, because dropping to the required set here would silently uninstall
  // optional skills the user already had. Only a genuinely fresh install falls back to the
  // manifest's required set, instead of pulling in every optional skill's reference tree.
  const fallback = previousSelection.length ? previousSelection : requiredSkills(value);
  const names = requested === "all" ? Object.keys(value) : !requested ? fallback : requested.split(",").map((item) => item.trim()).filter(Boolean);
  const unknown = names.filter((name) => !value[name]);
  if (unknown.length) throw new Error(`unknown skill(s): ${unknown.join(", ")}`);
  return [...new Set([...names, ...requiredSkills(value)])].sort();
}
const OWN_HOOK_MARKER = "[agent-workflow managed:";
const MANAGED_HOOK_ACTIONS = new Set(["git-guard", "locale-lint", "locale-reminder", "locale-context", "memory-context",
  "session-start", "session-cleanup", "task-reminder", "edit-reminder", "skill-guard"]);
const LEGACY_PYTHON_HOOK_ACTIONS = new Set(["git-guard", "memory-context", "role-guard", "skill-guard"]);

function hookArguments(command: string): string[] {
  return Array.from(command.matchAll(/"([^"]*)"|([^\s"]+)/g), (match) => match[1] ?? match[2]);
}

function ownHookIdentity(item: Json, needle: string): string | undefined {
  if (!item || typeof item !== "object" || Array.isArray(item)) return undefined;
  if (typeof item.prompt === "string" && item.prompt.toLowerCase().includes(OWN_HOOK_MARKER)) return "prompt";
  if (typeof item.command !== "string") return undefined;
  const args = hookArguments(item.command.replaceAll("\\", "/").toLowerCase());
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
// The skill's own core rules travel with the vocabulary, so the per-prompt injection is the skill
// itself rather than a lookup table; locale.md stays their single source.
function localeCoreRules(source: string): string[] {
  const path = join(source, ".agents", "skills", "localization-tw", "locale.md");
  if (!existsSync(path)) throw new Error(`locale rules source missing: ${path}`);
  const section = readFileSync(path, "utf8").match(/^## Core rules\s*\r?\n([\s\S]*?)(?=^## |(?![\s\S]))/m);
  if (!section) throw new Error("localization-tw locale.md has no '## Core rules' section");
  return section[1].split(/\r?\n/).map((line) => line.trim()).filter((line) => line.startsWith("- ")).map((line) => line.slice(2).trim());
}
function writeLocalizationPolicy(source: string, runtime: string, records: FileRecord[], dryRun: boolean): void {
  const content = `${JSON.stringify({ rules: localeCoreRules(source), terms: localeLintTerms(source) }, null, 2)}\n`;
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

function renderHook(fragment: JsonObject, runtime: string, state: string, node: string, platform: Platform): JsonObject {
  const templated = JSON.stringify(fragment)
    .replaceAll("{{RUNTIME_DIR}}", () => runtime.replaceAll("\\", "\\\\"))
    .replaceAll("{{STATE_ROOT}}", () => state.replaceAll("\\", "\\\\"));
  return normalizeHookCommands(JSON.parse(templated) as JsonObject, platform, node) as JsonObject;
}

function mergeHook(fragment: JsonObject, destination: string, runtime: string, state: string, node: string, dryRun: boolean, platform: Platform): void {
  const normalizedReplaced = renderHook(fragment, runtime, state, node, platform);
  let current: JsonObject = {};
  if (existsSync(destination)) current = readJson(destination);
  if (platform !== "Codex") current = removeOwnHooks(current, runtime) as JsonObject;
  const topLevel = platform === "Antigravity";
  const merged = topLevel ? { ...current, ...normalizedReplaced } : {
    ...current,
    hooks: mergeHookEvents((current.hooks || {}) as JsonObject, (normalizedReplaced.hooks || {}) as JsonObject, platform === "Codex" ? runtime : undefined)
  };
  if (!dryRun) writeJson(destination, merged);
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
function managedEntryBlock(value: string): string | undefined {
  return value.match(/<!-- agent-workflow v[4567] managed:start -->[\s\S]*?<!-- agent-workflow v[4567] managed:end -->/)?.[0];
}
function removeManagedEntryBlock(path: string, digest: string, dryRun: boolean): boolean {
  if (linkedAncestor(path) || !existsSync(path)) return false;
  const raw = readFileSync(path, "utf8"); const block = managedEntryBlock(raw);
  if (!block || sha256(block) !== digest) return false;
  if (!dryRun) writeAtomic(path, raw.replace(block, "").trim());
  return true;
}
// `imports` maps a destination to the lines that replace the copied body in its managed block: an
// import line for a platform that can include the canonical file, or a pointer line telling the agent
// to read it for a platform that cannot. Only a destination without an entry carries the body itself.
function managedEntrypoint(source: string, canonical: string, destinations: { path: string; instructions?: string }[], records: FileRecord[], dryRun: boolean, presentSkills: string[], imports: Map<string, string[]> = new Map()): void {
  const begin = "<!-- agent-workflow v7 managed:start -->", end = "<!-- agent-workflow v7 managed:end -->";
  const strip = (value: string) => value.replace(/\r?\n?<!-- agent-workflow v[4567] managed:start -->[\s\S]*?<!-- agent-workflow v[4567] managed:end -->\r?\n?/g, "").trim();
  const body = installedEntryBody(readFileSync(source, "utf8").trim(), presentSkills);
  for (const { path, instructions } of [{ path: canonical, instructions: undefined }, ...destinations]) {
    const managed = imports.get(path)?.join("\n") ?? body;
    const block = `${begin}\n${managed}${instructions ? `\n\n${instructions}` : ""}\n${end}`;
    // Each file preserves its own unmanaged content, so platform-specific rules stay at their source.
    if (!dryRun) {
      const own = existsSync(path) ? strip(readFileSync(path, "utf8")) : "";
      writeAtomic(path, `${own ? `${own}\n\n` : ""}${block}\n`);
    }
    if (instructions !== undefined) records.push({ path, sha256: sha256(block), kind: "platform-entrypoint" });
  }
}
const workflowFrontmatterKeys = ["project_id", "worktree_id", "code_change", "workflow_mode", "task_type", "risk_flags", "impact_scope", "impact_effect", "impact_confidence", "workflow_request"];
function workflowFieldsFromFrontmatter(fields: Frontmatter): JsonObject {
  const result: JsonObject = {};
  for (const key of workflowFrontmatterKeys) if (fields[key] !== undefined) result[key] = fields[key] as Json;
  if (typeof fields.workflow_facts === "string" && fields.workflow_facts.trim()) {
    try { result.workflow_facts = JSON.parse(fields.workflow_facts); } catch { return result; }
  }
  return result;
}
function taskMigration(root: string, backup: string): number {
  let migrated = 0;
  for (const taskMd of filesAt(join(root, "projects")).filter((path) => basename(path) === "task.md")) {
    const directory = dirname(taskMd); const taskJson = join(directory, "task.json");
    if (existsSync(taskJson)) continue;
    const legacy = readFileSync(taskMd, "utf8");
    const fields = parseFrontmatter(legacy);
    const id = typeof fields.id === "string" ? fields.id : basename(directory);
    // Python 時代的 done 表示已完成，對應 schema 內的 closed。
    const rawStatus = typeof fields.status === "string" && fields.status ? fields.status : "in_progress";
    const status = rawStatus === "done" ? "closed" : rawStatus;
    writeJson(taskJson, {
      schema_version: 2, id, ...workflowFieldsFromFrontmatter(fields),
      lifecycle: { status, transitions: [{ at: now(), action: "migrate", from: "legacy", to: status, actor: "migration" }], ...(typeof fields.frozen_at === "string" && fields.frozen_at ? { frozen_at: fields.frozen_at } : {}) },
      evidence: [{ kind: "legacy-unverified", verified: false, note: "Imported from Python task.md; requires a new gate verification." }]
    });
    const backupTarget = join(backup, "tasks", relative(join(root, "projects"), taskMd)); mkdirSync(dirname(backupTarget), { recursive: true }); writeAtomic(backupTarget, legacy);
    writeAtomic(taskMd, frontmatterBody(legacy));
    migrated += 1;
  }
  return migrated;
}
function taskSchemaV1toV2Migration(root: string): number {
  let migrated = 0;
  for (const taskJson of filesAt(join(root, "projects")).filter((path) => basename(path) === "task.json")) {
    const state = readJson(taskJson);
    if (state.schema_version !== 1) continue;
    const directory = dirname(taskJson); const taskMd = join(directory, "task.md");
    if (typeof state.intent === "string" && state.intent.trim() && !existsSync(taskMd)) writeAtomic(taskMd, state.intent);
    delete state.intent; delete state.required_evidence; state.schema_version = 2;
    writeJson(taskJson, state);
    migrated += 1;
  }
  return migrated;
}
function taskSchemaV2toV3Migration(root: string): number {
  let migrated = 0;
  for (const taskJson of filesAt(join(root, "projects")).filter((path) => basename(path) === "task.json")) {
    const state = readJson(taskJson);
    if (state.schema_version !== 2) continue;
    const directory = dirname(taskJson); const taskMd = join(directory, "task.md");
    const lifecycle = (state.lifecycle && typeof state.lifecycle === "object" ? state.lifecycle : {}) as JsonObject;
    if (lifecycle.status === "frozen") lifecycle.status = "in_progress";
    const frozenAt = lifecycle.frozen_at;
    state.intent_approval = typeof frozenAt === "string" && frozenAt && existsSync(taskMd)
      ? { intent_sha256: sha256(readFileSync(taskMd)), confirmed_at: frozenAt, confirmed_by_user: "migrated" }
      : null;
    delete lifecycle.frozen_at;
    if (!Array.isArray(lifecycle.transitions) || !lifecycle.transitions.length) lifecycle.transitions = [{ at: now(), action: "migrate", from: "legacy", to: String(lifecycle.status || "in_progress"), actor: "migrate-state" }];
    state.lifecycle = lifecycle;
    state.state_revision = 1; state.plan_revision = 1;
    delete state.compiled;
    for (const retired of ["change_kind", "complexity_hint", "roles_waived", "stop_reason", "frozen_at", "required_evidence", "intent"]) delete state[retired];
    const carried = (Array.isArray(state.evidence) ? state.evidence : []).length + (Array.isArray(state.waivers) ? state.waivers : []).length;
    state.evidence = carried ? [{ kind: "legacy-unverified", verified: false, note: `Imported from schema v2; ${carried} evidence/waiver record(s) predate the v3 contract and need re-verification.` }] : [];
    state.waivers = [];
    for (const [key, fallback] of [["code_change", false], ["risk_flags", []], ["created_at", now()], ["updated_at", now()]] as [string, Json][]) if (state[key] === undefined) state[key] = fallback;
    const hexId = (value: Json | undefined) => typeof value === "string" && /^[a-f0-9]{16}$/.test(value);
    if (!hexId(state.project_id) || !hexId(state.worktree_id)) { const identity = projectIdentity(directory); if (!hexId(state.project_id)) state.project_id = identity.projectId; if (!hexId(state.worktree_id)) state.worktree_id = identity.worktreeId; }
    if (typeof state.id !== "string" || !/^[0-9]{8}-[0-9]{6}-[a-z0-9-]+$/.test(state.id)) state.id = basename(directory);
    state.schema_version = 3;
    writeJson(taskJson, state);
    migrated += 1;
  }
  return migrated;
}
function taskSchemaV3toV4Migration(root: string): number {
  let migrated = 0;
  for (const taskJson of filesAt(join(root, "projects")).filter((path) => basename(path) === "task.json")) {
    const state = readJson(taskJson);
    if (state.schema_version !== 3) continue;
    const carried = (Array.isArray(state.evidence) ? state.evidence : []).length;
    state.evidence = carried ? [{ kind: "legacy-unverified", status: "needs_reverification", note: `Imported from schema v3; ${carried} evidence record(s) predate the v4 hash model and need re-verification via evidence-run/review-record.` }] : [];
    state.waivers = [];
    if (state.intent_approval !== null && state.intent_approval !== undefined) state.intent_approval = null;
    if (state.managed_change === undefined) state.managed_change = true;
    delete state.model_profile;
    state.schema_version = 4;
    writeJson(taskJson, state);
    migrated += 1;
  }
  return migrated;
}
function taskSchemaV4toV5Migration(root: string, backup: string, dryRun = false): number {
  let migrated = 0;
  for (const taskJson of filesAt(join(root, "projects")).filter((path) => basename(path) === "task.json")) {
    const state = readJson(taskJson);
    if (state.schema_version !== 4) continue;
    if (!dryRun) {
      const backupTarget = join(backup, "tasks", relative(join(root, "projects"), taskJson));
      mkdirSync(dirname(backupTarget), { recursive: true });
      writeAtomic(backupTarget, readFileSync(taskJson));
      for (const item of Array.isArray(state.evidence) ? state.evidence : []) {
        if (!item || typeof item !== "object" || Array.isArray(item)) continue;
        delete (item as JsonObject).started_at;
        delete (item as JsonObject).duration_ms;
      }
      state.schema_version = 5;
      writeJson(taskJson, state);
    }
    migrated += 1;
  }
  return migrated;
}
// workflow_mode, model_profile and validation_profile were legacy-compatibility or inert fields
// with no active plan_hash/gate consumer; dropping them here rather than carrying them forever
// keeps the active contract free of fields nothing reads.
function taskSchemaV5toV6Migration(root: string, backup: string, dryRun = false): number {
  let migrated = 0;
  for (const taskJson of filesAt(join(root, "projects")).filter((path) => basename(path) === "task.json")) {
    const state = readJson(taskJson);
    if (state.schema_version !== 5) continue;
    if (!dryRun) {
      // A distinct subdirectory from the v4->v5 backup: a task migrated in the same call already
      // has a "tasks" backup entry there, and writing this step's backup to that same relative path
      // would silently overwrite the pre-v5 snapshot (losing the fields v4->v5 stripped) instead of
      // adding a second one.
      const backupTarget = join(backup, "tasks-v6", relative(join(root, "projects"), taskJson));
      mkdirSync(dirname(backupTarget), { recursive: true });
      writeAtomic(backupTarget, readFileSync(taskJson));
      delete state.workflow_mode; delete state.model_profile; delete state.validation_profile;
      state.schema_version = 6;
      writeJson(taskJson, state);
    }
    migrated += 1;
  }
  return migrated;
}
// execution_platform and codex_delegation existed only for the retired Codex delegation gate; with
// that gate gone nothing reads them, so they are dropped rather than carried as inert fields.
function taskSchemaV6toV7Migration(root: string, backup: string, dryRun = false): number {
  let migrated = 0;
  for (const taskJson of filesAt(join(root, "projects")).filter((path) => basename(path) === "task.json")) {
    const state = readJson(taskJson);
    if (state.schema_version !== 6) continue;
    if (!dryRun) {
      // Its own subdirectory for the same reason as tasks-v6: an earlier step in the same call may
      // already hold this task's backup at the shared relative path.
      const backupTarget = join(backup, "tasks-v7", relative(join(root, "projects"), taskJson));
      mkdirSync(dirname(backupTarget), { recursive: true });
      writeAtomic(backupTarget, readFileSync(taskJson));
      delete state.execution_platform; delete state.codex_delegation;
      for (const retired of ["independence", "subtask_role", "parent_task_id", "file_ownership", "delivery_status", "integration_status"]) delete state[retired];
      state.schema_version = 7;
      writeJson(taskJson, state);
    }
    migrated += 1;
  }
  return migrated;
}
const TASK_STATUSES = ["in_progress", "paused", "blocked", "superseded", "closed"];
// 早期遷移把舊 task.md 的 done 原樣寫入 lifecycle.status，不在 schema 內。與版本標記無關，每次都檢查，所以重複執行回報 0。
// 只處理 done；其他不在列舉內的值不猜意思，列出路徑交給使用者判斷。
function normalizeDoneStatus(root: string, backup: string, dryRun: boolean): { normalized: number; unrecognized: string[]; invalid: string[] } {
  const result = { normalized: 0, unrecognized: [] as string[], invalid: [] as string[] };
  for (const taskJson of filesAt(join(root, "projects")).filter((path) => basename(path) === "task.json")) {
    const state = readJson(taskJson); const lifecycle = state.lifecycle as JsonObject | undefined;
    const status = lifecycle?.status;
    if (typeof status !== "string" || TASK_STATUSES.includes(status)) continue;
    if (status !== "done" || !lifecycle || !Array.isArray(lifecycle.transitions)) { result.unrecognized.push(taskJson); continue; }
    lifecycle.status = "closed";
    lifecycle.transitions.push({ at: now(), action: "migrate", from: "done", to: "closed", actor: "migrate-state" });
    // 舊 task 缺少其他必填欄位（project_id 等），這裡不補；只要求 lifecycle 本身合法。
    const errors = schemaErrors(state).filter((error) => error.startsWith("task.json/lifecycle"));
    if (errors.length) { result.invalid.push(`${taskJson}: ${errors.join("; ")}`); continue; }
    if (!dryRun) {
      const backupTarget = join(backup, "tasks-status", relative(join(root, "projects"), taskJson));
      mkdirSync(dirname(backupTarget), { recursive: true });
      writeAtomic(backupTarget, readFileSync(taskJson));
      writeJson(taskJson, state);
    }
    result.normalized += 1;
  }
  return result;
}
export function migrateState(root = stateRoot(), dryRun = false): JsonObject {
  const state = resolve(root); const managedPath = join(state, "managed-runtime.json"); const existing = existsSync(managedPath) ? readJson(managedPath) : {};
  const migrations = (existing.migrations && typeof existing.migrations === "object" ? existing.migrations : {}) as JsonObject;
  const alreadyPythonMigrated = existing.runtime_kind === "node" && migrations.python_to_node;
  const alreadySchemaV2Migrated = migrations.v1_to_v2_task_schema;
  const alreadySchemaV3Migrated = migrations.v2_to_v3_task_schema;
  const alreadySchemaV4Migrated = migrations.v3_to_v4_task_schema;
  const alreadySchemaV5Migrated = migrations.v4_to_v5_task_schema;
  const alreadySchemaV6Migrated = migrations.v5_to_v6_task_schema;
  const alreadySchemaV7Migrated = migrations.v6_to_v7_task_schema;
  const stamp = now().replace(/[:.]/g, "-"); const backup = join(state, "migrations", `python-v6-${stamp}`);
  if (alreadyPythonMigrated && alreadySchemaV2Migrated && alreadySchemaV3Migrated && alreadySchemaV4Migrated && alreadySchemaV5Migrated && alreadySchemaV6Migrated && alreadySchemaV7Migrated) {
    const status = normalizeDoneStatus(state, backup, dryRun);
    return { migrated: false, reason: "already-migrated", normalized: status.normalized, unrecognized_status: status.unrecognized, invalid_status: status.invalid };
  }
  if (!dryRun) { mkdirSync(backup, { recursive: true }); if (existsSync(managedPath)) writeAtomic(join(backup, "managed-runtime.json"), readFileSync(managedPath)); }
  const migratedTasks = dryRun || alreadyPythonMigrated ? 0 : taskMigration(state, backup);
  const migratedSchemaV2 = dryRun || alreadySchemaV2Migrated ? 0 : taskSchemaV1toV2Migration(state);
  const migratedSchemaV3 = dryRun || alreadySchemaV3Migrated ? 0 : taskSchemaV2toV3Migration(state);
  const migratedSchemaV4 = dryRun || alreadySchemaV4Migrated ? 0 : taskSchemaV3toV4Migration(state);
  const migratedSchemaV5 = alreadySchemaV5Migrated ? 0 : taskSchemaV4toV5Migration(state, backup, dryRun);
  const migratedSchemaV6 = alreadySchemaV6Migrated ? 0 : taskSchemaV5toV6Migration(state, backup, dryRun);
  const migratedSchemaV7 = alreadySchemaV7Migrated ? 0 : taskSchemaV6toV7Migration(state, backup, dryRun);
  const status = normalizeDoneStatus(state, backup, dryRun);
  return { migrated: true, backup, normalized: status.normalized, unrecognized_status: status.unrecognized, invalid_status: status.invalid, migrated_tasks: migratedTasks, migrated_schema_v2: migratedSchemaV2, migrated_schema_v3: migratedSchemaV3, migrated_schema_v4: migratedSchemaV4, migrated_schema_v5: migratedSchemaV5, migrated_schema_v6: migratedSchemaV6, migrated_schema_v7: migratedSchemaV7, preserved: ["selected_skills", "knowledge", "review-causes", "skill-drafts"] };
}
export async function install(options: InstallOptions): Promise<number> {
  const state = stateRoot(options.root); const runtime = join(state, "runtime"); const source = sourceRoot(); const managedPath = join(state, "managed-runtime.json"); const previous = existsSync(managedPath) ? readJson(managedPath) : {};
  if (options.action === "Verify") return verify(options);
  if (options.action === "Uninstall") return uninstall(options);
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
  const selected = targetPlatforms(options.target); const selectedSkills = await selectSkills(skillCatalog, options, previous); const records: FileRecord[] = [];
  const codex = selected.includes("Codex") ? readJson(codexSourceFile(source, "adapters/codex/managed-config.json", "Codex configuration source")) : undefined;
  const claude = selected.includes("Claude") ? readJson(managedSourceFile(source, "adapters/claude/managed-config.json", "Claude configuration source")) : undefined;
  const agents = nativeAgentDefinitions(source, selected, { Claude: claude, Codex: codex });
  let codexInstructions: string | undefined;
  if (codex) {
    codexInstructions = readFileSync(codexSourceFile(source, codex.coordinator_source, "Codex coordinator source"), "utf8").trim();
    if (!codexInstructions) throw new Error("Codex coordinator source has no instructions");
  }
  const canonical = join(home(), ".agents"); const sharedSkills = join(canonical, "skills"); const targetRoots = roots(options);
  const skillBackup = join(state, "migrations", `skills-${now().replace(/[:.]/g, "-")}-${process.pid}`);
  const imports = new Map<string, string[]>();
  const materializedSkills = new Set(selectedSkills);
  const exposures: { platform: Platform; name: string; destination: string }[] = [];
  const retirements: { platform: Platform; name: string; path: string; status: string }[] = [];
  const retirementActions: (() => void)[] = [];
  const platformSkillRoots = selected.map((platform) => rootIdentity(join(targetRoots[platform], ...platforms[platform].skills))); const sharedIdentity = rootIdentity(sharedSkills);
  if (new Set(platformSkillRoots).size !== platformSkillRoots.length || platformSkillRoots.some((root) => root === sharedIdentity || root.startsWith(sharedIdentity + sep) || sharedIdentity.startsWith(root + sep))) throw new Error("platform skills roots must be distinct and outside the shared skills directory");
  if (linkedAncestor(sharedSkills)) throw new Error(`shared skills root must be an ordinary directory: ${sharedSkills}`);
  // Preflight every exposure before writing: unknown skills have no authoritative version to pick.
  for (const platform of selected) {
    const skillRoot = join(targetRoots[platform], ...platforms[platform].skills);
    if (linkedAncestor(skillRoot)) throw new Error(`skills root must be an ordinary directory: ${skillRoot}`);
    for (const name of retiredSkills as string[]) {
      const destination = join(skillRoot, name); const shared = join(sharedSkills, name);
      const existing = lstatSync(destination, { throwIfNoEntry: false });
      if (!existing) continue;
      const oldRecords = (Array.isArray(previous.files) ? previous.files : []).filter((item): item is FileRecord => Boolean(item && typeof item === "object" && !Array.isArray(item) && typeof item.path === "string" && (pathKey(item.path) === pathKey(destination) || pathKey(item.path).startsWith(pathKey(destination) + sep))));
      const link = oldRecords.find((item) => item.kind === "platform-skill-link" && pathKey(item.path) === pathKey(destination));
      const safeLink = Boolean(link && safeSkillLink(link, previous) && link.target === resolve(shared) && link.sha256 === sha256(resolve(shared)) && linkMatches(destination, shared) && unchangedSkill(shared, previous, "canonical-skill"));
      const safeCopy = Boolean(!existing.isSymbolicLink() && existing.isDirectory() && unchangedSkill(destination, previous, "platform-skill"));
      const safe = safeLink || safeCopy;
      retirements.push({ platform, name, path: destination, status: safe ? (options.dryRun ? "planned" : "retired") : "preserved" });
      if (safe) retirementActions.push(() => {
        if (safeLink) unlinkSync(destination);
        else { const backup = join(skillBackup, platform, name); mkdirSync(dirname(backup), { recursive: true }); renameSync(destination, backup); }
      });
      // Prevent generic pruning from deleting a preserved, user-modified retirement candidate.
      if (!safe) records.push(...oldRecords);
    }
    const names = new Set(selectedSkills.filter((skill) => !Array.isArray(skillCatalog[skill].platforms) || (skillCatalog[skill].platforms as Json[]).includes(platform)));
    const recordedLinks = new Set(
      (Array.isArray(previous.files) ? previous.files : [])
        .filter((item): item is FileRecord => Boolean(item && typeof item === "object" && !Array.isArray(item) && item.kind === "platform-skill-link" && typeof item.path === "string"))
        .map((item) => pathKey(item.path))
    );
    if (existsSync(skillRoot)) for (const name of readdirSync(skillRoot)) {
      const destination = join(skillRoot, name);
      if (recordedLinks.has(pathKey(destination))) continue;
      const allowed = skillCatalog[name]?.platforms;
      if (!retiredSkills.includes(name) && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(name) && (!Array.isArray(allowed) || allowed.includes(platform)) && existsSync(join(destination, "SKILL.md"))) names.add(name);
    }
    for (const name of names) {
      if (skillCatalog[name]) materializedSkills.add(name);
      const destination = join(skillRoot, name); const shared = join(sharedSkills, name); const existing = lstatSync(destination, { throwIfNoEntry: false });
      if (linkedAncestor(shared)) throw new Error(`shared skill must be an ordinary directory: ${shared}`);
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
    if (linkedAncestor(shared)) throw new Error(`shared skill must be an ordinary directory: ${shared}`);
    if (existsSync(shared)) skillDigest(shared);
  }
  const migration = migrateState(state, options.dryRun);
  if (!options.dryRun) for (const retire of retirementActions) retire();
  copyFile(join(source, "dist", "agent-workflow.mjs"), join(runtime, "agent-workflow.mjs"), records, "runtime", options.dryRun);
  copyFile(join(source, "dist", "agent-workflow-hook.mjs"), join(runtime, "agent-workflow-hook.mjs"), records, "runtime", options.dryRun);
  // Only adapters/'s top-level manifests are shared; every adapters/<platform>/ subtree (hook templates, settings,
  // instructions) is read from the source at install time and lands only in that platform's own root.
  for (const folder of ["adapters", "schemas"]) {
    for (const file of existsSync(join(source, folder)) ? filesAt(join(source, folder)) : []) {
      const inside = relative(join(source, folder), file);
      if (folder === "adapters" && /[\\/]/.test(inside)) continue;
      copyFile(file, join(runtime, folder, inside), records, "runtime", options.dryRun);
    }
  }
  pruneRuntime(runtime, records, options.dryRun);
  if (selectedSkills.includes("localization-tw")) writeLocalizationPolicy(source, runtime, records, options.dryRun);
  const cliDirectory = installCliShims(join(source, "dist", "agent-workflow.mjs"), options, records);
  // Templates are agent-facing reference documents, not runtime inputs, so they belong beside the
  // canonical skills every agent reads rather than in the runtime tree next to the bundle.
  if (existsSync(join(source, "templates"))) copyTree(join(source, "templates"), join(canonical, "templates"), records, "canonical-template", options.dryRun);
  if (!options.dryRun) for (const [name, originals] of imports) for (const original of originals) cpSync(original, join(sharedSkills, name), { recursive: true, force: false });
  for (const skill of materializedSkills) {
    const sourceSkill = join(source, ".agents", "skills", skill); const shared = join(sharedSkills, skill);
    if (!options.dryRun && existsSync(shared) && skillDigest(sourceSkill) !== skillDigest(shared)) cpSync(shared, join(skillBackup, "canonical", skill), { recursive: true, errorOnExist: true, force: false });
    copyTree(sourceSkill, shared, records, "canonical-skill", options.dryRun);
  }
  for (const exposure of exposures) linkSkill(join(sharedSkills, exposure.name), exposure.destination, join(skillBackup, exposure.platform, exposure.name), records, options.dryRun);
  const destinations = selected.map((platform) => ({ path: join(targetRoots[platform], platforms[platform].entrypoint), instructions: platform === "Codex" ? codexInstructions : undefined }));
  const entrySource = existsSync(join(source, "AGENTS.md")) ? join(source, "AGENTS.md") : join(runtime, "AGENTS.md");
  const previousTargets = previous.targets && typeof previous.targets === "object" && !Array.isArray(previous.targets) ? previous.targets as JsonObject : {};
  const previousRoots = { ...targetRoots, ...Object.fromEntries(Object.entries(previousTargets).filter(([, value]) => typeof value === "string").map(([name, value]) => [name, resolve(value as string)])) };
  const retainedPlatformSkills = (Array.isArray(previous.files) ? previous.files : [])
    .filter((item): item is FileRecord => Boolean(item && typeof item === "object" && !Array.isArray(item) && item.kind === "platform-skill-link" && typeof item.path === "string"))
    .filter((record) => !selected.some((platform) => pathKey(record.path).startsWith(pathKey(previousRoots[platform]) + sep) || pathKey(record.path).startsWith(pathKey(targetRoots[platform]) + sep)))
    .map((record) => basename(record.path));
  const presentSkills = [...new Set([...exposures.map((exposure) => exposure.name), ...retainedPlatformSkills])];
  // Claude and Antigravity import the canonical rules and their own delegation rule. Codex has no import
  // syntax and loads a single global file, so its block tells the agent to read the canonical file and
  // then carries only the Codex instructions.
  const delegationSources = new Map<Platform, string>();
  const entryImports = new Map<string, string[]>();
  if (selected.includes("Codex")) entryImports.set(join(targetRoots.Codex, platforms.Codex.entrypoint), [`開始任何工作前，先完整讀取 \`${join(canonical, "AGENTS.md")}\` 並遵守其中的共用規則；本檔只補充 Codex 專屬規則。`]);
  for (const platform of ["Claude", "Antigravity"] as const) {
    if (!selected.includes(platform)) continue;
    const rule = join(source, "adapters", platform.toLowerCase(), "delegation.md");
    if (existsSync(rule)) delegationSources.set(platform, rule);
    const entry = join(targetRoots[platform], platforms[platform].entrypoint);
    // Claude expands the home directory; Antigravity resolves a reference against the rule file's own directory.
    const shared = platform === "Claude" ? "@~/.agents/AGENTS.md" : `@${relative(dirname(entry), join(canonical, "AGENTS.md")).replaceAll("\\", "/")}`;
    entryImports.set(entry, [shared, ...(delegationSources.has(platform) ? [`@${PLATFORM_DELEGATION.join("/")}`] : [])]);
  }
  if (existsSync(entrySource)) managedEntrypoint(entrySource, join(canonical, "AGENTS.md"), destinations, records, options.dryRun, presentSkills, entryImports);
  // Written after the entrypoints, so a failed entrypoint write leaves the installed rule matching its record.
  for (const [platform, rule] of delegationSources) installPlatformDelegation(rule, targetRoots[platform], records, options.dryRun);
  const node = process.execPath;
  let claudeAskRecorded: string[] = Array.isArray(((previous.claude_permissions || {}) as JsonObject).ask) ? ((previous.claude_permissions as JsonObject).ask as string[]).map(String) : [];
  for (const platform of selected) {
    const root = targetRoots[platform];
    const fragment = readJson(join(source, "adapters", platform.toLowerCase(), platform === "Claude" ? "settings.hooks.json" : "hooks.json"));
    mergeHook(fragment, join(root, ...platforms[platform].hook), runtime, state, node, options.dryRun, platform);
    installAgents(agents[platform], platform, root, state, records, options.dryRun);
    if (platform === "Claude") {
      pruneClaudeOrchestrationDirectory(join(root, ...platforms[platform].hook), state, options.dryRun);
      const rules = readJson(join(source, "adapters", "claude", "settings.permissions.json")).permissions as JsonObject;
      claudeAskRecorded = ensureClaudeAskRules(join(root, ...platforms[platform].hook), (rules.ask as string[]) || [], claudeAskRecorded, options.dryRun);
    }
  }
  const rewrittenSkillRoots = [...materializedSkills].map((skill) => join(sharedSkills, skill));
  pruneManagedAssets(previous, records, canonical, selected, previousRoots, rewrittenSkillRoots, options.dryRun);
  // A single-platform repair must keep the other platforms visible to Verify and Uninstall.
  for (const item of Array.isArray(previous.files) ? previous.files : []) {
    if (!item || typeof item !== "object") continue;
    const record = item as FileRecord;
    if (typeof record.path !== "string" || records.some((current) => pathKey(current.path) === pathKey(record.path))) continue;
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
  if (!options.dryRun) writeJson(managedPath, { schema_version: 7, product_version: PRODUCT_VERSION, runtime_kind: "node", node, runtime_hash: sha256(readFileSync(join(runtime, "agent-workflow.mjs"))), installed_at: now(), source, targets: { ...previousTargets, ...Object.fromEntries(selected.map((name) => [name, targetRoots[name]])) }, selected_skills: selectedSkills, claude_permissions: { ask: claudeAskRecorded }, files: records, migrations: { ...((previous.migrations || {}) as JsonObject), python_to_node: migration, ...(migration.migrated ? { v1_to_v2_task_schema: true, v2_to_v3_task_schema: true, v3_to_v4_task_schema: true, v4_to_v5_task_schema: true, v5_to_v6_task_schema: true, v6_to_v7_task_schema: true } : {}) } });
  const integrations = options.integrations;
  const native = integrations.length ? integrations.map((name) => installUpstreamIntegration(name, source, selected, options)) : null;
  const failed = native?.some((item) => (item.results as Json[]).some((result) => (result as JsonObject).status === "failed")) || false;
  output({ ok: !failed, action: options.action, runtime, cli: cliDirectory || null, selected_skills: selectedSkills, retired_skills: retirements, native, migration, skill_backup: !options.dryRun && existsSync(skillBackup) ? skillBackup : null }); return failed ? 1 : 0;
}
function codexHookErrors(source: string, target: string, state: string, runtime: string, node: string): string[] {
  const path = join(target, ...platforms.Codex.hook);
  const template = join(source, "adapters", "codex", "hooks.json");
  try {
    if (!existsSync(path)) return [`managed Codex hooks are missing: ${path}`];
    if (!existsSync(template)) return [`managed Codex hook template is missing: ${template}`];
    const expected = (renderHook(readJson(template), runtime, state, node, "Codex").hooks ?? {}) as JsonObject;
    const actual = (readJson(path).hooks ?? {}) as JsonObject;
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
      .map((event) => `managed Codex hook mismatch (${event}): ${path}`);
  } catch {
    return [`managed Codex hooks cannot be verified: ${path}`];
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
    if (managed.runtime_kind !== "node") errors.push("managed runtime is not Node");
    const bundle = join(runtime, "agent-workflow.mjs");
    if (!existsSync(bundle)) errors.push("runtime bundle is missing"); else if (managed.runtime_hash !== sha256(readFileSync(bundle))) errors.push("runtime bundle hash mismatch");
    const source = typeof managed.source === "string" ? managed.source : "";
    if (!source || !existsSync(join(source, "dist", "agent-workflow.mjs"))) errors.push("recorded source bundle is missing");
    else if (existsSync(bundle) && sha256(readFileSync(join(source, "dist", "agent-workflow.mjs"))) !== sha256(readFileSync(bundle))) errors.push("source and installed runtime bundle differ");
    const codex = (managed.targets as JsonObject | undefined)?.Codex;
    if (source && typeof codex === "string" && typeof managed.node === "string") errors.push(...codexHookErrors(source, codex, state, runtime, managed.node));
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
          if (!safeSkillLink(record, managed) || typeof record.target !== "string" || record.sha256 !== sha256(resolve(record.target)) || !linkMatches(record.path, record.target)) errors.push(`managed skill link mismatch: ${record.path}`);
        } else if (record.kind === "platform-entrypoint") {
          if (!existsSync(record.path) || sha256(managedEntryBlock(readFileSync(record.path, "utf8")) || "") !== record.sha256) errors.push(`managed entrypoint block mismatch: ${record.path}`);
        } else if (!existsSync(record.path)) errors.push(`managed file is missing: ${record.path}`);
        else if (sha256(readFileSync(record.path)) !== record.sha256) errors.push(`managed file hash mismatch: ${record.path}`);
        else if (codex && Object.hasOwn(catalog, skill) && record.path.endsWith(".md")) errors.push(...skillReferenceErrors(record.path, optionalSkills));
      } catch { errors.push(`managed path cannot be verified: ${record.path}`); }
    }
  }
  output({ valid: errors.length === 0, runtime_root: runtime, node: process.execPath, errors }); return errors.length ? 1 : 0;
}
export function uninstall(options: InstallOptions): number {
  const state = stateRoot(options.root); const managedPath = join(state, "managed-runtime.json"); if (!existsSync(managedPath)) { output({ ok: true, removed: 0 }); return 0; }
  const managed = readJson(managedPath); let removed = 0;
  for (const item of Array.isArray(managed.files) ? managed.files : []) {
    if (!item || typeof item !== "object") continue;
    const record = item as JsonObject;
    // Uninstall leaves the entrypoints in place, so the rule CLAUDE.md imports stays with them.
    if (typeof record.path !== "string" || typeof record.sha256 !== "string" || record.kind === "canonical-skill" || record.kind === "platform-rule") continue;
    if (record.kind === "platform-skill-link") {
      if (safeSkillLink(record, managed) && typeof record.target === "string" && linkMatches(record.path, record.target)) { if (!options.dryRun) unlinkSync(record.path); removed += 1; }
      continue;
    }
    if (linkedAncestor(record.path)) continue;
    if (record.kind === "platform-entrypoint") {
      if (removeManagedEntryBlock(record.path, record.sha256, options.dryRun)) removed += 1;
      continue;
    }
    if (existsSync(record.path) && sha256(readFileSync(record.path)) === record.sha256) { if (!options.dryRun) rmSync(record.path); removed += 1; }
  }
  // Hooks go before the runtime they point at; each platform's hook file is read and written once, and only when something of ours was in it.
  const targets = managed.targets && typeof managed.targets === "object" && !Array.isArray(managed.targets) ? managed.targets as JsonObject : {};
  for (const platform of Object.keys(platforms) as Platform[]) {
    const root = targets[platform]; if (typeof root !== "string") continue;
    const hookFile = join(root, ...platforms[platform].hook);
    if (linkedAncestor(hookFile) || !existsSync(hookFile)) continue;
    const current = readJson(hookFile); const cleaned = removeOwnHooks(current, join(state, "runtime")) as JsonObject; const permissions = cleaned.permissions as JsonObject | undefined;
    if (platform === "Claude" && permissions && Array.isArray(permissions.additionalDirectories)) permissions.additionalDirectories = permissions.additionalDirectories.filter((item) => resolve(String(item)) !== resolve(join(state, "orchestration")));
    const addedAsk = new Set(Array.isArray(((managed.claude_permissions || {}) as JsonObject).ask) ? ((managed.claude_permissions as JsonObject).ask as string[]).map(String) : []);
    if (platform === "Claude" && permissions && Array.isArray(permissions.ask) && addedAsk.size) permissions.ask = permissions.ask.filter((item) => !addedAsk.has(String(item)));
    if (!options.dryRun && JSON.stringify(cleaned) !== JSON.stringify(current)) writeJson(hookFile, cleaned);
  }
  if (!options.dryRun && existsSync(join(state, "runtime"))) rmSync(join(state, "runtime"), { recursive: true, force: true });
  output({ ok: true, removed, preserved: ["projects", "knowledge", "skills", "migrations"] }); return 0;
}
