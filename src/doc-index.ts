// Project-document cards, index and format rules shared by `project-doc` and the stop hook, which
// runs a document Check from the lightweight hook bundle. A card is the frontmatter that makes a
// Markdown file findable (`covers`, with a `description`); `doc_type` is optional and only opts the document
// in to the workflow's section format.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { basename, dirname, join, posix, relative, resolve } from "node:path";
import { JsonObject, isWithin, normalizeRepoPath, sha256 } from "./core.js";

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

const FRONTMATTER = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/;
// A folded or literal block scalar is read as one line: its indented lines joined by spaces.
function descriptionOf(header: string): string {
  const lines = header.split(/\r?\n/);
  const at = lines.findIndex((line) => line.startsWith("description:"));
  if (at < 0) return "";
  let value = lines[at].slice("description:".length).trim();
  if (/^[>|][+-]?$/.test(value)) {
    const block: string[] = [];
    for (const line of lines.slice(at + 1)) { if (!/^\s+\S/.test(line)) break; block.push(line.trim()); }
    value = block.join(" ");
  }
  return value.replace(/^(["'])(.*)\1$/, "$2").trim();
}

export type Card = { docType?: string; description: string; covers: string[]; title: string; historical: boolean };

// The card of a Markdown file, or undefined when its frontmatter has neither doc_type nor covers: a
// `description` alone is what documentation sites put there and does not make a project document. `title` is the first heading outside a code fence, which stands in for a missing description.
export function cardOf(content: string): Card | undefined {
  const header = content.match(FRONTMATTER)?.[1];
  if (header === undefined || !/^(?:doc_type|covers):/m.test(header)) return undefined;
  return {
    docType: header.match(/^doc_type:\s*(.+)$/m)?.[1].trim().replace(/^['"]|['"]$/g, "") || undefined,
    description: descriptionOf(header), covers: coversOf(header), title: titleOf(content.split(/\r?\n/)),
    historical: /^status:\s*['"]?historical['"]?\s*$/m.test(header)
  };
}

// The frontmatter doc_type that opts a file in to the workflow's section format; undefined otherwise.
export function docTypeOf(content: string): string | undefined {
  return cardOf(content)?.docType;
}

// Equal keys mean a card change that moves nothing in the index; an absent or non-card file has the empty key.
export function cardKey(content: string | undefined): string {
  const card = content === undefined ? undefined : cardOf(content);
  return card ? JSON.stringify(card) : "";
}

export function cardWarnings(body: string): string[] {
  const card = cardOf(body);
  return card && !card.description ? ["missing description: one sentence on what the document covers and when to read it"] : [];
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
        const card = cardOf(readFileSync(next, "utf8"));
        if (!card) continue;
        const item: JsonObject = { path: next, ...(card.docType ? { doc_type: card.docType } : {}), covers: card.covers, description: card.description, title: card.title || basename(next, ".md") };
        if (card.historical) historical.add(item);
        found.push(item);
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

// The format rules a document's own content decides: frontmatter, covers, and, for a document that
// declares a doc_type, the type and its sections. The stop hook runs it on a document's baseline content
// to tell a document that once met the format from one that never did.
export function formatIssues(body: string): string[] {
  const headerMatch = body.match(FRONTMATTER);
  if (!headerMatch) return ["missing or invalid frontmatter"];
  const header = headerMatch[1];
  const rawType = header.match(/^doc_type:\s*(.+)$/m)?.[1].trim().replace(/^['"]|['"]$/g, "") || "";
  const issues: string[] = [];
  if (rawType && !DOC_TYPES.has(rawType)) issues.push(`doc_type must be one of: ${[...DOC_TYPES].join(", ")}`);
  const coverValues = coversOf(header);
  // Overview types may leave covers empty; a card without a doc_type needs it to be found at all.
  if ((!rawType || ["flow", "module", "api", "decision"].includes(rawType)) && !coverValues.length) issues.push(rawType ? `${rawType} documents require a non-empty covers list` : "a document card requires a non-empty covers list");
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
    return { item, matchedBy };
  }).filter(({ item, matchedBy }) => !OVERVIEW_TYPES.includes(String(item.doc_type)) && matchedBy.length > 0).sort((left, right) => right.matchedBy.length - left.matchedBy.length)
    .map(({ item, matchedBy }) => ({
      path: item.path, ...(item.doc_type ? { doc_type: String(item.doc_type) } : {}), covers: item.covers,
      description: item.description || item.title, ...(item.description ? {} : { description_missing: true }), matched_by: matchedBy
    }));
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

// Project documents that predate the workflow have no card, so `covers` never routes an agent to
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

const isUnindexedCandidate = (name: string, next: string, base: string): boolean => name.endsWith(".md") && (isWithin(next, base) || name.toLowerCase() === "readme.md");

// The doc root is walked first so a stop part-way still covers docs/; the rest of the repository
// follows for READMEs. Entries are visited in name order so the result does not depend on the filesystem.
function unindexedCandidates(root: string, docRoot: string, visitLimit: number, accept: (name: string, next: string, base: string) => boolean = isUnindexedCandidate): { files: string[]; incomplete: boolean } {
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
      if (entry.isFile() && accept(entry.name, next, base)) found.add(next);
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
function tierPattern(keys: string[], boundary = "A-Za-z0-9_", flags = "i"): RegExp | undefined {
  if (!keys.length) return undefined;
  const alternatives = [...keys].sort((left, right) => right.length - left.length).map((key) => `${key.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}${key.endsWith("/") ? "" : `(?![${boundary}])`}`);
  return new RegExp(`(?<![${boundary}])(?:${alternatives.join("|")})`, flags);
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
  const patterns = tiers.map((keys) => tierPattern(keys));
  const byLower = tiers.map((keys) => new Map(keys.map((key) => [key.toLowerCase(), key])));
  const scan = patterns.some(Boolean) ? unindexedCandidates(root, docRoot, visitLimit) : { files: [], incomplete: false };
  const hits: { path: string; title: string; matched: string; matched_by: string; tier: number }[] = [];
  for (const file of scan.files) {
    let body: string;
    try { if (statSync(file).size > UNINDEXED_FILE_LIMIT_BYTES) continue; body = readFileSync(file, "utf8"); } catch { continue; }
    if (cardOf(body)) continue;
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

// Lines of `before` (trimmed, without blanks, in order) that do not appear in `after`: what a change took away.
export function removedLines(before: string, after: string): string[] {
  const kept = new Set(after.split(/\r?\n/).map((line) => line.trim()));
  return [...new Set(before.split(/\r?\n/).map((line) => line.trim()).filter((line) => line && !kept.has(line)))];
}

// What a removed line may have been naming: inline code, a path (has a slash, or a file extension) or a
// command such as `make <target>`. Words shorter than 4 characters, ubiquitous file names and commands,
// and generic directory names say nothing about the change and are skipped.
const MENTION_LIMIT = 50;
const MENTION_TOKEN_LIMIT = 300;
const MENTION_MIN_LENGTH = 4;
const MENTION_MAX_LENGTH = 80;
const GENERIC_TOKENS = new Set(["package.json", "package-lock.json", "tsconfig.json", "readme.md", "agents.md", "claude.md", "gemini.md", "skill.md", "go.mod", "go.sum", ".gitignore", "node_modules", "make test", "make build", "make lint", "npm test", "npm run test", "npm run build", "npm run lint"]);
const NON_FILE_EXTENSIONS = new Set(["com", "org", "net", "io", "dev", "co"]);
const COMMAND_TOKEN = /(?<![\w-])(?:make|npm run|pnpm run|yarn|just)[ \t]+[A-Za-z0-9][\w:./-]*/g;
const INSTRUCTION_FILE_NAMES = new Set(["readme.md", "agents.md", "claude.md", "gemini.md", "skill.md"]);
const AGENT_DIRECTORY_NAMES = new Set([".claude", ".codex", ".gemini", ".agents", ".agent"]);

function usableToken(raw: string, fromCode: boolean): string | undefined {
  const token = raw.trim().replace(/^\.\//, "").replace(/[.,;:)]+$/, "");
  if (token.length < MENTION_MIN_LENGTH || token.length > MENTION_MAX_LENGTH || !/[A-Za-z]/.test(token)) return undefined;
  if (GENERIC_TOKENS.has(token.toLowerCase()) || GENERIC_NAMES.has(token.replace(/\/+$/, "").toLowerCase())) return undefined;
  // A plain word in backticks (`value`, `true`) is a name for anything; one with structure is specific.
  if (fromCode && !/[/.\-_:\s]|[a-z][A-Z]/.test(token)) return undefined;
  return token;
}

// `strong` marks what is named on purpose: inline code and a deleted file's own path. Bare words are weak.
export type MentionToken = { token: string; strong: boolean };

function mentionTokens(line: string): MentionToken[] {
  const found: MentionToken[] = [];
  const add = (raw: string, strong: boolean, fromCode = false): void => { const token = usableToken(raw, fromCode); if (token) found.push({ token, strong }); };
  for (const span of line.matchAll(/`([^`\n]+)`/g)) add(span[1], true, true);
  const plain = line.replace(/`[^`\n]*`/g, " ").replace(/\b[a-z][a-z0-9+.-]*:\/\/\S+/gi, " ");
  for (const command of plain.matchAll(COMMAND_TOKEN)) add(command[0].replace(/\s+/g, " "), false);
  for (const word of plain.matchAll(/[\w@~./-]+/g)) {
    const text = word[0].replace(/[.,;:)]+$/, "");
    const extension = /^[\w-][\w.-]*[\w-]\.([A-Za-z][A-Za-z0-9]{0,5})$/.exec(text)?.[1];
    const slashes = text.split("/").length - 1;
    const pathLike = slashes > 0 && !text.startsWith("//") && (slashes > 1 || text.endsWith("/") || extension !== undefined || text.length >= 8);
    if (pathLike || (extension !== undefined && !NON_FILE_EXTENSIONS.has(extension.toLowerCase()))) add(text, false);
  }
  return found;
}

// A deleted file's path is a token whatever its shape (Makefile, a/b.sh); only length and the generic list apply.
export function pathMention(path: string): MentionToken | undefined {
  const token = usableToken(path, false);
  return token ? { token, strong: true } : undefined;
}

// Tokens named by the lines `before` has and `after` lacks, minus those `after` still names anywhere: a
// reworded line that keeps its token removed nothing. Only prose (documents) is read for tokens; the lines
// of a code file are identifiers and string literals, whose names say nothing about what a document mentions.
export function removedTokens(before: string, after: string, prose: boolean): MentionToken[] {
  if (!prose) return [];
  const kept = new Set(after.split(/\r?\n/).flatMap((line) => mentionTokens(line).map((item) => item.token)));
  const result = new Map<string, MentionToken>();
  for (const line of removedLines(before, after)) for (const item of mentionTokens(line)) {
    if (kept.has(item.token)) continue;
    const known = result.get(item.token);
    if (!known) result.set(item.token, item); else if (item.strong) known.strong = true;
  }
  return [...result.values()];
}

// Documents that still mention something a change removed from a file: every Markdown under the doc root,
// plus README/AGENTS/CLAUDE/GEMINI/SKILL files anywhere and any Markdown inside an agent configuration
// directory. The file a token was removed from is not listed for that token (its own remaining text is
// part of the change under review).
export function removedMentions(root: string, docRoot: string, removed: { path: string; tokens: MentionToken[] }[], visitLimit = UNINDEXED_VISIT_LIMIT): JsonObject {
  const origins = new Map<string, Set<string>>();
  const strong = new Set<string>();
  for (const { path, tokens } of removed) for (const { token, strong: named } of tokens) {
    (origins.get(token) ?? origins.set(token, new Set()).get(token)!).add(path);
    if (named) strong.add(token);
  }
  // One alternation over every token costs time in proportion to tokens x document lines, so a change that
  // removes thousands of lines searches the strong tokens first and a bounded number in all.
  const ordered = [...origins.keys()].sort((left, right) => Number(strong.has(right)) - Number(strong.has(left)));
  const tokenCut = ordered.length > MENTION_TOKEN_LIMIT;
  const pattern = tierPattern(ordered.slice(0, MENTION_TOKEN_LIMIT), "A-Za-z0-9_-", "g");
  if (!pattern) return { removed_mentions: [] };
  const accept = (name: string, next: string, base: string): boolean => name.endsWith(".md") && (isWithin(next, base) || INSTRUCTION_FILE_NAMES.has(name.toLowerCase()) || relative(root, next).split(/[\\/]/).some((segment) => AGENT_DIRECTORY_NAMES.has(segment)));
  const scan = unindexedCandidates(root, docRoot, visitLimit, accept);
  const hits: { token: string; path: string; line: number; text: string }[] = [];
  for (const file of scan.files) {
    let body: string;
    try { if (statSync(file).size > UNINDEXED_FILE_LIMIT_BYTES) continue; body = readFileSync(file, "utf8"); } catch { continue; }
    const path = relative(root, file).replaceAll("\\", "/");
    body.split(/\r?\n/).forEach((text, index) => {
      for (const token of new Set([...text.matchAll(pattern)].map((match) => match[0]))) {
        if (origins.get(token)?.has(path)) continue;
        const trimmed = text.trim();
        hits.push({ token, path, line: index + 1, text: trimmed.length > UNINDEXED_MATCH_LENGTH ? `${trimmed.slice(0, UNINDEXED_MATCH_LENGTH)}…` : trimmed });
      }
    });
  }
  const order = (left: string, right: string): number => (left < right ? -1 : left > right ? 1 : 0);
  hits.sort((left, right) => order(left.path, right.path) || left.line - right.line || order(left.token, right.token));
  return { removed_mentions: hits.slice(0, MENTION_LIMIT), ...(hits.length > MENTION_LIMIT ? { removed_mentions_truncated: hits.length - MENTION_LIMIT } : {}), ...(scan.incomplete || tokenCut ? { removed_mentions_incomplete: true } : {}) } as unknown as JsonObject;
}

// The index block in the architecture document is generated from the cards, so it is never edited by
// hand and is replaced as a whole.
export const INDEX_START = "<!-- agent-workflow:doc-index:start -->";
export const INDEX_END = "<!-- agent-workflow:doc-index:end -->";

// Documents that declare doc_type: architecture. More than one is a format error reported elsewhere;
// callers decide what to do with it.
export function architectureDocs(entries: JsonObject[]): string[] {
  return entries.filter((item) => item.doc_type === "architecture" && !historical.has(item)).map((item) => String(item.path)).sort();
}

const linkTarget = (path: string): string => path.replace(/[ ()%<>]/g, (character) => `%${character.charCodeAt(0).toString(16).toUpperCase().padStart(2, "0")}`);

// Text from a document goes into a generated Markdown line: line breaks become spaces, angle brackets
// are entities (so a marker or HTML in a description cannot close the block), and square brackets are
// escaped so a title or description cannot open a link of its own.
const plain = (text: string): string => text.replace(/\s+/g, " ").trim().replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/[\\[\]]/g, "\\$&");

// One line per current card other than the architecture document itself, sorted by path. Links are
// relative to the architecture document, or to the repository root when there is none yet.
export function indexLines(root: string, entries: JsonObject[], architecture: string): string[] {
  return entries.filter((item) => !historical.has(item) && String(item.path) !== architecture)
    .map((item) => ({ path: String(item.path), relativePath: relative(root, String(item.path)).replaceAll("\\", "/"), item }))
    .sort((left, right) => (left.relativePath < right.relativePath ? -1 : left.relativePath > right.relativePath ? 1 : 0))
    .map(({ path, item }) => {
      const link = linkTarget(relative(architecture ? dirname(architecture) : root, path).replaceAll("\\", "/"));
      const covers = Array.isArray(item.covers) ? item.covers.map(String) : [];
      return `- [${plain(String(item.title))}](${link})：${plain(String(item.description || item.title))}${covers.length ? `（covers: ${covers.map(plain).join(", ")}）` : ""}`;
    });
}

// Offset of the end of the architecture document's `## Documents` section, or undefined without one.
function documentsSectionEnd(body: string): number | undefined {
  let fenced = false; let offset = 0; let inside = false;
  for (const line of body.split("\n")) {
    const text = line.replace(/\r$/, "");
    if (/^\s*(```|~~~)/.test(text)) fenced = !fenced;
    else if (!fenced && /^##\s/.test(text)) { if (inside) return offset; inside = /^##\s+Documents\s*$/i.test(text); }
    offset += line.length + 1;
  }
  return inside ? body.length : undefined;
}

// The architecture document's content with its index block set to `lines`; everything outside the
// block is untouched. A missing block goes at the end of the `## Documents` section, or into a new
// one at the end of the document. Throws on markers that do not pair up, rather than guess which text to replace.
export function applyIndex(body: string, lines: string[]): string {
  const eol = body.includes("\r\n") ? "\r\n" : "\n";
  const starts = body.split(INDEX_START).length - 1; const ends = body.split(INDEX_END).length - 1;
  const start = body.indexOf(INDEX_START); const end = body.indexOf(INDEX_END);
  if (starts > 1 || ends > 1 || starts !== ends || (starts === 1 && end < start)) throw new Error(`doc-index markers are malformed: expected at most one ${INDEX_START} followed by one ${INDEX_END}`);
  const block = [INDEX_START, ...lines, INDEX_END].join(eol);
  if (starts === 1) return `${body.slice(0, start)}${block}${body.slice(end + INDEX_END.length)}`;
  if (!lines.length) return body;
  const section = documentsSectionEnd(body);
  if (section === undefined) return `${body.replace(/\s+$/, "")}${eol}${eol}## Documents${eol}${eol}${block}${eol}`;
  const tail = body.slice(section);
  return `${body.slice(0, section).replace(/\s+$/, "")}${eol}${eol}${block}${eol}${tail ? eol + tail : ""}`;
}

// The architecture document (repo-relative) whose index block no longer matches the cards, with a digest
// of the index it should hold, or undefined when it matches or there is no single architecture document.
// The digest tells two stale states apart, so a reminder is not silenced by an earlier one. Scans the whole doc root, so callers run
// it only after a card changed.
export function indexOutdated(root: string, docRoot: string): { path: string; digest: string } | undefined {
  const entries = docs(root, docRoot);
  const architecture = architectureDocs(entries);
  if (architecture.length !== 1) return undefined;
  const body = readFileSync(architecture[0], "utf8");
  const lines = indexLines(root, entries, architecture[0]);
  let current: boolean;
  try { current = applyIndex(body, lines) === body; } catch { current = false; }
  return current ? undefined : { path: relative(root, architecture[0]).replaceAll("\\", "/"), digest: sha256(lines.join("\n")) };
}
