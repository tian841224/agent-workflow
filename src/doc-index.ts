// Project-document index and format rules shared by `project-doc` and the stop hook, which runs a
// document Check from the lightweight hook bundle.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, posix, relative, resolve } from "node:path";
import { JsonObject, isWithin, normalizeRepoPath } from "./core.js";

// Repo-wide overviews are candidates, not implicit reads: Lookup lists them without matching covers.
export const OVERVIEW_TYPES = ["architecture", "glossary"];
const DOC_TYPES = new Set(["architecture", "flow", "module", "api", "decision", "glossary"]);
// architecture has no required section; a flow's `## Business rules` is optional.
const REQUIRED_SECTIONS: Record<string, string[]> = {
  flow: ["trigger", "steps", "failure modes", "unverified"],
  module: ["responsibility", "entrypoints", "flow", "shared state", "invariants and gotchas", "unverified"],
  api: ["endpoint", "auth", "request", "response", "errors", "invariants and gotchas", "unverified"],
  decision: ["context", "decision", "alternatives", "consequences"],
  glossary: ["terms"]
};
// Both YAML sequence styles are accepted. Reading only the block form made a flow-style
// `covers: ["a", "b"]` parse as an empty list, which does not fail anywhere: the document simply
// stops matching any path and drops out of every Lookup without a single error to notice.
function coversOf(header: string): string[] {
  const flow = header.match(/^covers:[ \t]*\[([^\]]*)\]/m);
  const items = flow ? flow[1].split(",")
    : (header.match(/^covers:\s*\r?\n((?:\s*-.*\r?\n?)*)/m)?.[1] || "").split(/\r?\n/).map((line) => line.replace(/^\s*-\s*/, ""));
  return items.map((item) => item.trim().replace(/^(["'])(.*)\1$/, "$2").trim()).filter(Boolean);
}

// The frontmatter doc_type that makes a Markdown file a project document; undefined for any other file.
export function docTypeOf(content: string): string | undefined {
  const header = content.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)?.[1];
  return header?.match(/^doc_type:\s*(.+)$/m)?.[1].trim().replace(/^['"]|['"]$/g, "") || undefined;
}

// A dated review or retired plan still matches paths it once covered; marking it `status: historical`
// keeps it as evidence without letting Lookup route an agent to it as current context.
const historical = new WeakSet<JsonObject>();
export function docs(root: string, directory: string): JsonObject[] {
  const base = join(root, directory); if (!existsSync(base)) return [];
  const found: JsonObject[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const next = join(path, entry.name);
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile() && next.endsWith(".md")) {
        const body = readFileSync(next, "utf8");
        const header = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)?.[1];
        const type = docTypeOf(body);
        if (!type) continue;
        const entry: JsonObject = { path: next, doc_type: type, covers: coversOf(header || "") };
        if (/^status:\s*['"]?historical['"]?\s*$/m.test(header || "")) historical.add(entry);
        found.push(entry);
      }
    }
  };
  walk(base); return found;
}
export function checkDocument(root: string, docRoot: string, path: string, entries?: JsonObject[]): string[] {
  if (!existsSync(path)) return ["document does not exist"];
  // The tree walk only ever yields `.md` files, so every caller that reaches a document by name has
  // to reject a directory or a non-Markdown path here or read a file the walk would never list.
  if (!statSync(path).isFile()) return ["document is not a file"];
  if (!path.endsWith(".md")) return ["document must be a .md file"];
  if (!isWithin(path, join(root, docRoot))) return ["document is outside the configured doc-root"];
  const body = readFileSync(path, "utf8");
  const issues = formatIssues(body);
  const rawType = docTypeOf(body) || "";
  if (OVERVIEW_TYPES.includes(rawType)) {
    const siblings = (entries || docs(root, docRoot)).filter((item) => String(item.doc_type) === rawType && String(item.path) !== path);
    if (siblings.length) issues.push(`duplicate singleton doc_type '${rawType}': ${siblings.map((item) => String(item.path)).join(", ")}`);
  }
  return issues;
}

// The format rules a document's own content decides: frontmatter, doc_type, covers and sections. The
// stop hook runs it on a document's baseline content to tell a document that once met the format
// from one that never did.
export function formatIssues(body: string): string[] {
  const headerMatch = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/);
  if (!headerMatch) return ["missing or invalid frontmatter"];
  const header = headerMatch[1];
  const rawType = header.match(/^doc_type:\s*(.+)$/m)?.[1].trim().replace(/^['"]|['"]$/g, "") || "";
  const issues: string[] = [];
  if (!DOC_TYPES.has(rawType)) issues.push(`doc_type must be one of: ${[...DOC_TYPES].join(", ")}`);
  const coverValues = coversOf(header);
  if (["flow", "module", "api", "decision"].includes(rawType) && !coverValues.length) issues.push(`${rawType} documents require a non-empty covers list`);
  for (const cover of coverValues) {
    if (!cover || cover.includes("..") || cover.includes("[") || cover.includes("]") || cover.includes("\\") || cover.startsWith("/")) issues.push(`invalid covers path: ${cover}`);
  }
  const headings = new Set([...body.matchAll(/^##\s+(.+?)\s*$/gm)].map((match) => match[1].trim().toLowerCase()));
  for (const required of REQUIRED_SECTIONS[rawType] || []) if (!headings.has(required)) issues.push(`missing required section: ## ${required}`);
  return issues;
}

// Shared by `project-doc --action Lookup` and the review/stop reminders, so all of them route an
// agent to the same documents for the same paths.
export function lookupDocs(root: string, docRoot: string, requestedPaths: string[], known?: JsonObject[]): JsonObject {
  const result = known || docs(root, docRoot);
  const requested = requestedPaths.map((path) => path.replaceAll("\\", "/")); const normalizedRequested = requested.map(normalizeRepoPath); const matched = new Set<string>();
  const current = result.filter((item) => !historical.has(item));
  const mapped = current.map((item) => {
    const coverValues = Array.isArray(item.covers) ? item.covers.map(String) : [];
    const matchedBy = requested.filter((path, index) => coverValues.some((cover) => {
      const normalizedCover = normalizeRepoPath(cover);
      return normalizedRequested[index] === normalizedCover || (normalizedCover.endsWith("/") && normalizedRequested[index].startsWith(normalizedCover));
    }));
    matchedBy.forEach((path) => matched.add(normalizeRepoPath(path)));
    return { ...item, doc_type: String(item.doc_type), matched_by: matchedBy };
  }).filter((item) => !OVERVIEW_TYPES.includes(String(item.doc_type)) && item.matched_by.length > 0).sort((left, right) => Number(right.matched_by.length) - Number(left.matched_by.length));
  const overview_candidates = current.filter((item) => OVERVIEW_TYPES.includes(String(item.doc_type))).map((item) => ({ path: item.path, doc_type: item.doc_type, reason: "repo-wide overview; read when the change affects layering, placement or shared terms" }));
  return { docs: mapped, overview_candidates, uncovered: requested.filter((path) => !matched.has(normalizeRepoPath(path))) } as unknown as JsonObject;
}

// Paths that do not warrant a standalone module document: docs themselves, test suites, generated
// code/build output, agent/CI configuration, and root repository metadata/lockfiles.
const DOC_EXEMPT_PATTERNS: RegExp[] = [
  /^docs\//i,
  /(?:^|\/)(?:tests?|__tests__|tests-node)\//i,
  /(?:_test\.go|\.(?:test|spec)\.[a-z0-9]+)$/i,
  /(?:^|\/)(?:sqlcgen|generated|__generated__|dist|build)\//i,
  /\.pb\.go$/i,
  /(?:^|\/)\.(?:claude|codex|gemini|agents|github)\//i,
  /^(?:AGENTS|CLAUDE|README|CHANGELOG|LICENSE)\.md$/i,
  /^(?:Makefile|Dockerfile|sqlc\.yaml|go\.mod|go\.sum|package\.json|package-lock\.json|pnpm-lock\.yaml|yarn\.lock|tsconfig\.json|eslint\.config\.[a-z]+)$/i
];

export function isDocExemptPath(path: string): boolean {
  const normalized = path.replaceAll("\\", "/").replace(/^\.\//, "");
  return DOC_EXEMPT_PATTERNS.some((pattern) => pattern.test(normalized));
}

// Project documents that predate the workflow have no doc_type, so `covers` never routes an agent to
// them. Lookup lists the Markdown under docs/ and every README whose text names a changed path, its
// directory or the directory's name, and leaves it to the agent whether any of them matters.
const UNINDEXED_LIMIT = 20;
const UNINDEXED_FILE_LIMIT_BYTES = 256 * 1024;
const UNINDEXED_MATCH_LENGTH = 200;
const UNINDEXED_TITLE_LENGTH = 120;
const UNINDEXED_SKIPPED_DIRECTORIES = new Set([".git", "node_modules", "vendor", "dist", "build", "target", "coverage", ".venv", "venv", "__pycache__", ".next", ".cache"]);
// Directory names too common to say anything about the change; names under 4 characters are skipped as well.
const GENERIC_NAMES = new Set(["src", "lib", "internal", "cmd", "test", "tests", "docs", "pkg", "app", "apps", "main", "common", "util", "utils", "core", "build", "dist", "scripts", "config", "public", "assets", "packages", "modules", "module", "shared", "types", "services", "service", "components", "models", "model", "server", "client", "handlers", "handler", "controllers", "routes", "pages", "views", "helpers", "plugins", "tools", "examples", "static", "templates", "migrations", "middleware"]);
// Directory entries visited before the walk gives up. Lookup runs interactively and a monorepo can hold
// millions of entries; past this the result is partial and says so, and the agent searches by name itself.
const UNINDEXED_VISIT_LIMIT = 20000;
// Request paths turned into keys; more than this and the rest are not matched (the result says so).
const UNINDEXED_PATH_LIMIT = 200;

// The doc root is walked first so a stop part-way still covers docs/; the rest of the repository
// follows for READMEs. Entries are visited in name order so the result does not depend on the filesystem.
function unindexedCandidates(root: string, docRoot: string, visitLimit: number): { files: string[]; incomplete: boolean } {
  const base = join(root, docRoot);
  const found = new Set<string>(); let visited = 0; let incomplete = false;
  const walk = (directory: string): void => {
    let entries;
    try { entries = readdirSync(directory, { withFileTypes: true }).sort((left, right) => (left.name < right.name ? -1 : left.name > right.name ? 1 : 0)); } catch { return; }
    for (const entry of entries) {
      const next = join(directory, entry.name);
      if (entry.isDirectory() && (UNINDEXED_SKIPPED_DIRECTORIES.has(entry.name) || (directory !== base && resolve(next) === resolve(base)))) continue;
      if (incomplete) return;
      if (++visited > visitLimit) { incomplete = true; return; }
      if (entry.isDirectory()) { walk(next); continue; }
      if (entry.isFile() && entry.name.endsWith(".md") && (isWithin(next, base) || entry.name.toLowerCase() === "readme.md")) found.add(next);
    }
  };
  walk(base); walk(root);
  return { files: [...found].sort(), incomplete };
}

// Keys by tier: full paths, then directory paths, then directory names. A directory given as a path
// (trailing slash, or a directory on disk) is itself the directory, not a file in its parent.
// A root-level file has no directory to name, so it yields no key.
function unindexedKeys(root: string, requested: string[]): string[][] {
  const tiers: string[][] = [[], [], []];
  for (const raw of requested) {
    const path = posix.normalize(raw.replaceAll("\\", "/").replace(/^\.\//, ""));
    let isDirectory = raw.endsWith("/") || raw.endsWith("\\");
    if (!isDirectory) try { isDirectory = statSync(join(root, path)).isDirectory(); } catch { /* a path that no longer exists is a file */ }
    const directory = isDirectory ? path.replace(/\/+$/, "") : posix.dirname(path);
    if (directory === ".") continue;
    if (!isDirectory) tiers[0].push(path);
    const name = posix.basename(directory);
    const specific = name.length >= 4 && !GENERIC_NAMES.has(name.toLowerCase());
    // A top-level directory is its own name, so it gets the same filter as a name.
    if (!specific && !directory.includes("/")) continue;
    tiers[isDirectory ? 0 : 1].push(`${directory}/`, directory);
    if (specific) tiers[2].push(name);
  }
  return tiers.map((keys) => [...new Set(keys)]);
}

// One alternation per tier, longest key first so `a/b/` wins over `a/b` at the same place; a key ending
// in a slash needs no trailing boundary.
function tierPattern(keys: string[]): RegExp | undefined {
  if (!keys.length) return undefined;
  const alternatives = [...keys].sort((left, right) => right.length - left.length).map((key) => `${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${key.endsWith("/") ? "" : "(?![A-Za-z0-9_])"}`);
  return new RegExp(`(?<![A-Za-z0-9_])(?:${alternatives.join("|")})`, "i");
}

// First heading outside a code fence.
function titleOf(lines: string[]): string {
  let fenced = false;
  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) { fenced = !fenced; continue; }
    if (!fenced && line.startsWith("# ")) { const title = line.slice(2).trim(); return title.length > UNINDEXED_TITLE_LENGTH ? `${title.slice(0, UNINDEXED_TITLE_LENGTH)}…` : title; }
  }
  return "";
}

export function relatedUnindexed(root: string, docRoot: string, requested: string[], visitLimit = UNINDEXED_VISIT_LIMIT): JsonObject {
  const tiers = unindexedKeys(root, requested.slice(0, UNINDEXED_PATH_LIMIT));
  const patterns = tiers.map(tierPattern);
  const byLower = tiers.map((keys) => new Map(keys.map((key) => [key.toLowerCase(), key])));
  const scan = patterns.some(Boolean) ? unindexedCandidates(root, docRoot, visitLimit) : { files: [], incomplete: false };
  const hits: { path: string; title: string; matched: string; matched_by: string; tier: number }[] = [];
  for (const file of scan.files) {
    let body: string;
    try { if (statSync(file).size > UNINDEXED_FILE_LIMIT_BYTES) continue; body = readFileSync(file, "utf8"); } catch { continue; }
    if (docTypeOf(body)) continue;
    for (let tier = 0; tier < patterns.length; tier += 1) {
      const found = patterns[tier]?.exec(body);
      if (!found) continue;
      const start = body.lastIndexOf("\n", found.index) + 1;
      const end = body.indexOf("\n", found.index);
      const trimmed = body.slice(start, end < 0 ? undefined : end).trim();
      hits.push({
        path: relative(root, file).replaceAll("\\", "/"), title: titleOf(body.split(/\r?\n/)),
        matched: trimmed.length > UNINDEXED_MATCH_LENGTH ? `${trimmed.slice(0, UNINDEXED_MATCH_LENGTH)}…` : trimmed,
        matched_by: byLower[tier].get(found[0].toLowerCase()) ?? found[0], tier
      });
      break;
    }
  }
  hits.sort((left, right) => left.tier - right.tier || left.path.localeCompare(right.path));
  const related = hits.slice(0, UNINDEXED_LIMIT).map((hit) => ({ path: hit.path, title: hit.title, matched: hit.matched, matched_by: hit.matched_by }));
  return { related_unindexed: related, ...(hits.length > UNINDEXED_LIMIT ? { related_unindexed_truncated: hits.length - UNINDEXED_LIMIT } : {}), ...(scan.incomplete || requested.length > UNINDEXED_PATH_LIMIT ? { related_unindexed_incomplete: true } : {}) } as unknown as JsonObject;
}
