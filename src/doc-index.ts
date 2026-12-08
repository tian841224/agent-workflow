// Project-document index and format rules shared by `project-doc` and the stop hook, which runs a
// document Check from the lightweight hook bundle.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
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
  if (OVERVIEW_TYPES.includes(rawType)) {
    const siblings = (entries || docs(root, docRoot)).filter((item) => String(item.doc_type) === rawType && String(item.path) !== path);
    if (siblings.length) issues.push(`duplicate singleton doc_type '${rawType}': ${siblings.map((item) => String(item.path)).join(", ")}`);
  }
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
