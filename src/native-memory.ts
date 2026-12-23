// Reads each platform's own native memory store as a flat list of entries. Nothing here writes: a
// platform's memory is written by that platform, and agent-workflow only injects it into the others.
//
// Sources, by platform (checked against each platform's current on-disk format):
// - Claude Code: <CLAUDE_CONFIG_DIR or ~/.claude>/projects/<slug>/memory/*.md (project) and
//   <same config dir>/agent-memory/*/MEMORY.md (general). CLAUDE.md and rules/ are instructions, not memory.
// - Codex: $CODEX_HOME (default ~/.codex)/memories and /memories_v2. memory_summary.md is general; a
//   MEMORY.md `# Task Group:` block whose `applies_to: cwd=` names this repository is project memory,
//   and the `## User preferences` of any other block is other-project. Raw extraction output, rollout
//   summaries, skills and extensions are pipeline intermediates and are never read.
// - Gemini / Antigravity: ~/.gemini/antigravity/knowledge and the `## Gemini Added Memories` section
//   of ~/.gemini/GEMINI.md, both general. brain/ holds per-conversation artifacts and is not read.
import { existsSync, lstatSync, readdirSync, readFileSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, extname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { frontmatterBody, git, parseFrontmatter, sha256 } from "./core.js";

export type MemoryPlatform = "claude" | "codex" | "gemini";
export type MemoryEntry = { id: string; platform: MemoryPlatform; scope: "general" | "project" | "other-project"; title: string; body: string; excerpt?: string; path: string; updatedAt: string };

const MAX_FILE_BYTES = 256 * 1024;
const MAX_FILES_PER_ROOT = 256;
// The block the installer writes into each platform's entry file is the workflow rules themselves.
const MANAGED_BLOCK = /<!-- agent-workflow v\d+ managed:start -->[\s\S]*?<!-- agent-workflow v\d+ managed:end -->/g;

// The repository a memory belongs to. A linked worktree shares its main checkout's memory, so the
// root is the directory that holds the common git dir; outside git it is the working directory.
export function repositoryRoots(cwd: string): { main: string; worktree: string } {
  const probe = git(cwd, ["rev-parse", "--show-toplevel", "--git-common-dir"]);
  const [top, common] = probe.stdout.split(/\r?\n/).map((line) => line.trim());
  if (probe.status !== 0 || !top || !common) return { main: resolve(cwd), worktree: resolve(cwd) };
  const commonDir = isAbsolute(common) ? resolve(common) : resolve(top, common);
  return { main: dirname(commonDir), worktree: resolve(top) };
}

// Claude Code names a project's directory after its root with every non-alphanumeric character
// replaced by "-", e.g. /home/u/my.app -> -home-u-my-app.
export function claudeProjectSlug(root: string): string {
  return resolve(root).replace(/[^A-Za-z0-9]/g, "-");
}

function read(path: string): string | undefined {
  try {
    const stat = lstatSync(path);
    if (!stat.isFile() || stat.size > MAX_FILE_BYTES) return undefined;
    return readFileSync(path, "utf8").replace(/^\uFEFF/, "").replace(MANAGED_BLOCK, "");
  } catch { return undefined; }
}
function modified(path: string): string {
  try { return statSync(path).mtime.toISOString(); } catch { return ""; }
}
function markdownFiles(root: string, depth: number): string[] {
  if (!existsSync(root)) return [];
  const result: string[] = [];
  const walk = (directory: string, level: number): void => {
    let items;
    try { items = readdirSync(directory, { withFileTypes: true }); } catch { return; }
    for (const item of items.sort((a, b) => a.name.localeCompare(b.name))) {
      if (result.length >= MAX_FILES_PER_ROOT || item.isSymbolicLink() || item.name.startsWith(".")) continue;
      const path = join(directory, item.name);
      if (item.isDirectory() && level < depth) walk(path, level + 1);
      else if (item.isFile() && extname(item.name).toLowerCase() === ".md") result.push(path);
    }
  };
  walk(root, 0);
  return result;
}
// One line of injected text: line breaks (U+2028/U+2029 included) and C0/C1 control characters
// become spaces, so a title, body or file name cannot start a line of its own in the prompt.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
export const singleLine = (value: string): string => value.replace(/[\s\u0000-\u001f\u007f-\u009f]+/g, " ").trim();
function entry(platform: MemoryPlatform, scope: MemoryEntry["scope"], title: string, body: string, path: string, updatedAt: string): MemoryEntry | undefined {
  const text = singleLine(body);
  if (!text) return undefined;
  return { id: sha256(`${platform}\0${path}\0${title}\0${text}`).slice(0, 16), platform, scope, title: singleLine(title) || singleLine(basename(path)), body: text, path, updatedAt };
}
// Splits Markdown into sections at headings of exactly `level` (#, ## ...), keeping each heading's text.
function sections(content: string, level: number): { heading: string; body: string }[] {
  const marker = new RegExp(`^${"#".repeat(level)}\\s+(.+?)\\s*$`);
  const result: { heading: string; body: string }[] = [];
  let current: { heading: string; lines: string[] } | undefined;
  for (const line of content.split(/\r?\n/)) {
    const match = line.match(marker);
    if (match) { if (current) result.push({ heading: current.heading, body: current.lines.join("\n") }); current = { heading: match[1], lines: [] }; }
    else if (current) current.lines.push(line);
  }
  if (current) result.push({ heading: current.heading, body: current.lines.join("\n") });
  return result;
}
function firstHeading(content: string): string | undefined { return content.match(/^#{1,6}\s+(.+?)\s*$/m)?.[1]; }

function claudeEntries(cwd: string): MemoryEntry[] {
  const config = resolve(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"));
  const result: MemoryEntry[] = [];
  const project = join(config, "projects", claudeProjectSlug(repositoryRoots(cwd).main), "memory");
  const files = markdownFiles(project, 0);
  // MEMORY.md is the index of the topic files beside it; it is a memory of its own only when alone.
  const topics = files.filter((path) => basename(path) !== "MEMORY.md");
  for (const path of topics.length ? topics : files) {
    const content = read(path); if (content === undefined) continue;
    const fields = parseFrontmatter(content);
    const title = typeof fields.name === "string" && fields.name ? fields.name : firstHeading(frontmatterBody(content)) || basename(path, ".md");
    const description = typeof fields.description === "string" ? fields.description : "";
    const item = entry("claude", "project", title, `${description ? `${description} ` : ""}${frontmatterBody(content)}`, path, modified(path));
    if (item) result.push(item);
  }
  const agents = join(config, "agent-memory");
  let names: string[] = [];
  try { names = readdirSync(agents); } catch { names = []; }
  for (const name of names.sort()) {
    const path = join(agents, name, "MEMORY.md");
    const content = read(path); if (content === undefined) continue;
    const item = entry("claude", "general", `agent-memory/${name}`, frontmatterBody(content), path, modified(path));
    if (item) result.push(item);
  }
  return result;
}

function normalizedPath(value: string): string {
  const expanded = value.startsWith("~") ? join(homedir(), value.slice(1)) : value;
  const key = resolve(expanded).replaceAll("\\", "/").replace(/\/+$/, "");
  return process.platform === "win32" ? key.toLowerCase() : key;
}
// `applies_to: cwd=<dir or cwd family>; reuse_rule=...`. A family may end in a wildcard. The home
// directory and the filesystem root never count as a match: they would bind every project.
function appliesTo(header: string, roots: string[]): boolean {
  const raw = header.match(/^applies_to:\s*cwd=([^;\n]+)/m)?.[1]?.trim().replace(/^[`"']|[`"']$/g, "");
  if (!raw) return false;
  const family = raw.replace(/[*].*$/, "").trim();
  if (!family || !/^(?:~|\/|[A-Za-z]:[\\/])/.test(family)) return false;
  const target = normalizedPath(family);
  if (target === normalizedPath(homedir()) || target === normalizedPath("/") || /^[a-z]:$/i.test(target)) return false;
  return roots.map(normalizedPath).some((root) => root === target || root.startsWith(`${target}/`) || target.startsWith(`${root}/`));
}

function codexEntries(cwd: string): MemoryEntry[] {
  const home = resolve(process.env.CODEX_HOME || join(homedir(), ".codex"));
  const { main, worktree } = repositoryRoots(cwd);
  const result: MemoryEntry[] = [];
  for (const root of [join(home, "memories"), join(home, "memories_v2")]) {
    const summaryPath = join(root, "memory_summary.md");
    const summary = read(summaryPath);
    // The summary's first line is the schema marker `v1`; "What's in Memory" only indexes MEMORY.md.
    if (summary !== undefined) for (const section of sections(summary.replace(/^v\d+\s*\r?\n/, ""), 2)) {
      if (/^what's in memory$/i.test(section.heading.trim())) continue;
      const item = entry("codex", "general", section.heading, section.body, summaryPath, modified(summaryPath));
      if (item) result.push(item);
    }
    const memoryPath = join(root, "MEMORY.md");
    const memory = read(memoryPath);
    if (memory === undefined) continue;
    for (const block of sections(memory, 1)) {
      const group = block.heading.replace(/^Task Group:\s*/i, "");
      if (appliesTo(block.body, [main, worktree])) {
        const item = entry("codex", "project", group, block.body, memoryPath, modified(memoryPath));
        // The rest of a group (task titles, rollout paths, keywords) serves finding it, so the hook injects these two alone.
        const useful = sections(block.body, 2).filter((section) => /^(?:user preferences|reusable knowledge)$/i.test(section.heading.trim()));
        if (item) result.push(useful.length ? { ...item, excerpt: singleLine(useful.map((section) => `${section.heading}：${section.body.trim()}`).join("\n")) } : item);
        continue;
      }
      const preferences = sections(block.body, 2).find((section) => /^user preferences$/i.test(section.heading.trim()));
      const item = preferences && entry("codex", "other-project", `${group}：User preferences`, preferences.body, memoryPath, modified(memoryPath));
      if (item) result.push(item);
    }
  }
  // memories_v2 can mirror memories during a dual-write migration; one copy of each text is enough.
  const seen = new Set<string>();
  return result.filter((item) => { const key = `${item.scope}\0${item.title}\0${item.body}`; if (seen.has(key)) return false; seen.add(key); return true; });
}

function geminiEntries(): MemoryEntry[] {
  const home = join(homedir(), ".gemini");
  const result: MemoryEntry[] = [];
  const knowledge = join(home, "antigravity", "knowledge");
  for (const path of markdownFiles(knowledge, 3)) {
    const content = read(path); if (content === undefined) continue;
    const body = frontmatterBody(content);
    const item = entry("gemini", "general", firstHeading(body) || relative(knowledge, path).split(sep).join("/"), body, path, modified(path));
    if (item) result.push(item);
  }
  const instructions = join(home, "GEMINI.md");
  const content = read(instructions);
  const added = content === undefined ? undefined : sections(content, 2).find((section) => section.heading.trim() === "Gemini Added Memories");
  // Each bullet is one saved fact.
  if (added) for (const line of added.body.split(/\r?\n/)) {
    const fact = line.match(/^\s*[-*]\s+(.+)$/)?.[1];
    const item = fact && entry("gemini", "general", fact.length > 40 ? `${[...fact].slice(0, 40).join("")}…` : fact, fact, instructions, modified(instructions));
    if (item) result.push(item);
  }
  return result;
}

export const PLATFORM_OF: Record<string, MemoryPlatform> = { claude: "claude", codex: "codex", antigravity: "gemini", gemini: "gemini" };

// Every platform's entries except `exclude` (the platform the agent runs on loads its own memory).
export function nativeMemoryEntries(cwd: string, exclude?: MemoryPlatform): MemoryEntry[] {
  const readers: Record<MemoryPlatform, () => MemoryEntry[]> = { claude: () => claudeEntries(cwd), codex: () => codexEntries(cwd), gemini: geminiEntries };
  return (Object.keys(readers) as MemoryPlatform[]).filter((platform) => platform !== exclude).flatMap((platform) => readers[platform]());
}
