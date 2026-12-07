import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join, relative, resolve } from "node:path";
import { JsonObject, git, isWithin, normalizeRepoPath, output, readJson, sha256 } from "./core.js";
import { taskWrite } from "./lifecycle/transitions.js";
type Options = Map<string, string | boolean | string[]>;
const text = (o: Options, n: string, f = "") => typeof o.get(n) === "string" ? o.get(n) as string : f;
const paths = (o: Options) => text(o, "paths").split(",").map((v) => v.trim()).filter(Boolean);
// Repo-wide overviews are candidates, not implicit reads. Returning their digest lets an agent
// reuse a document already read in the same session without reopening every overview on each lookup.
const OVERVIEW_TYPES = ["architecture", "structure", "dataflow", "glossary"];
const DOC_TYPES = new Set(["architecture", "structure", "dataflow", "flow", "module", "api", "decision", "glossary"]);
const REQUIRED_SECTIONS: Record<string, string[]> = {
  structure: ["layout", "placement rules", "unverified"],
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
// A dated review or retired plan still matches paths it once covered; marking it `status: historical`
// keeps it as evidence without letting Lookup route an agent to it as current context.
const historical = new WeakSet<JsonObject>();
function docs(root: string, directory: string): JsonObject[] {
  const base = join(root, directory); if (!existsSync(base)) return [];
  const found: JsonObject[] = [];
  const walk = (path: string): void => {
    for (const entry of readdirSync(path, { withFileTypes: true })) {
      const next = join(path, entry.name);
      if (entry.isDirectory()) walk(next);
      else if (entry.isFile() && next.endsWith(".md")) {
        const body = readFileSync(next, "utf8");
        const header = body.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?/)?.[1];
        const type = header?.match(/^doc_type:\s*(.+)$/m)?.[1].trim().replace(/^['"]|['"]$/g, "");
        if (!type) continue;
        const entry: JsonObject = { path: next, doc_type: type, covers: coversOf(header || ""), content_sha256: sha256(body) };
        if (/^status:\s*['"]?historical['"]?\s*$/m.test(header || "")) historical.add(entry);
        found.push(entry);
      }
    }
  };
  walk(base); return found;
}
function checkDocument(root: string, docRoot: string, path: string, entries?: JsonObject[]): string[] {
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

function taskStatePath(value: string): string {
  const candidate = resolve(value);
  return candidate.toLowerCase().endsWith(".json") ? candidate : join(candidate, "task.json");
}

function projectDocPath(root: string, path: string): string {
  return relative(root, path).replaceAll("\\", "/");
}

type ProjectDocState = { read: Set<string>; digests: Map<string, string> };
function projectDocState(root: string, taskValue: string): ProjectDocState {
  if (!taskValue) return { read: new Set(), digests: new Map() };
  const state = readJson(taskStatePath(taskValue)) as JsonObject;
  const project = state.project_docs && typeof state.project_docs === "object" ? state.project_docs as JsonObject : {};
  const read = new Set((Array.isArray(project.read) ? project.read : []).map((value) => String(value).replaceAll("\\", "/")));
  const digests = new Map<string, string>();
  for (const item of Array.isArray(project.digests) ? project.digests : []) {
    if (!item || typeof item !== "object") continue;
    const entry = item as JsonObject;
    if (typeof entry.path === "string" && typeof entry.content_sha256 === "string") digests.set(entry.path.replaceAll("\\", "/"), entry.content_sha256);
  }
  return { read, digests };
}

function digestStatus(root: string, item: JsonObject, state: ProjectDocState, taskValue: string): string {
  if (!taskValue) return "untracked";
  const path = projectDocPath(root, String(item.path));
  if (!state.read.has(path)) return "unread";
  const recorded = state.digests.get(path);
  if (!recorded) return "digest_missing";
  return recorded === String(item.content_sha256) ? "reusable" : "stale";
}

function remember(options: Options): number {
  const taskValue = text(options, "task-path");
  if (!taskValue) throw new Error("project-doc Remember requires --task-path");
  const root = resolve(text(options, "repo-root", process.cwd()));
  const docRoot = text(options, "doc-root", "docs");
  const requested = paths(options);
  if (!requested.length) throw new Error("project-doc Remember requires --paths");
  const remembered: JsonObject[] = [];
  const issues: string[] = [];
  for (const requestedPath of requested) {
    const absolute = resolve(root, requestedPath);
    const documentIssues = checkDocument(root, docRoot, absolute);
    if (documentIssues.length) { issues.push(`${requestedPath}: ${documentIssues.join("; ")}`); continue; }
    // Lookup compares this path verbatim against the tree walk's, which a case-insensitive
    // filesystem would otherwise let drift.
    const real = realpathSync.native(absolute);
    // A realpath outside doc-root means a symlinked tree the walk reports unresolved.
    remembered.push({ path: projectDocPath(root, isWithin(real, join(root, docRoot)) ? real : absolute), content_sha256: sha256(readFileSync(absolute, "utf8")) });
  }
  if (issues.length) { output({ valid: false, errors: issues }); return 1; }
  const state = readJson(taskStatePath(taskValue)) as JsonObject;
  const current = state.project_docs && typeof state.project_docs === "object" ? state.project_docs as JsonObject : {};
  const read = new Set((Array.isArray(current.read) ? current.read : []).map((value) => String(value).replaceAll("\\", "/")));
  const digestMap = new Map<string, string>();
  for (const item of Array.isArray(current.digests) ? current.digests : []) {
    if (!item || typeof item !== "object") continue;
    const entry = item as JsonObject;
    if (typeof entry.path === "string" && typeof entry.content_sha256 === "string") digestMap.set(entry.path.replaceAll("\\", "/"), entry.content_sha256);
  }
  for (const item of remembered) { read.add(String(item.path)); digestMap.set(String(item.path), String(item.content_sha256)); }
  const nextProject: JsonObject = {
    read: [...read].sort(),
    ...(Array.isArray(current.updated) ? { updated: current.updated.map(String).sort() } : {}),
    ...(Array.isArray(current.unchanged) ? { unchanged: current.unchanged } : {}),
    ...(Array.isArray(current.not_warranted) ? { not_warranted: current.not_warranted } : {}),
    digests: [...digestMap.entries()].sort(([left], [right]) => left.localeCompare(right)).map(([path, content_sha256]) => ({ path, content_sha256 }))
  };
  const previous = JSON.stringify(current); const next = JSON.stringify(nextProject);
  let stateRevision = Number(state.state_revision || 0);
  if (previous !== next) {
    const code = taskWrite(taskValue, { project_docs: nextProject }, undefined, root, false, undefined, false, true);
    if (code !== 0) { output({ valid: false, errors: ["project-doc Remember could not update task state"] }); return code; }
    stateRevision = Number((readJson(taskStatePath(taskValue)) as JsonObject).state_revision || stateRevision);
  }
  output({ valid: true, task: taskStatePath(taskValue), state_revision: stateRevision, remembered });
  return 0;
}

export function projectDoc(options: Options): number {
  const action = text(options, "action"); const root = resolve(text(options, "repo-root", process.cwd())); const docRoot = text(options, "doc-root", "docs");
  // Only the whole-tree actions pay for a whole-tree walk; Check and Remember address named
  // documents, and checkDocument reaches for siblings itself when a singleton doc_type needs them.
  if (action === "Check") { const path = resolve(root, text(options, "doc")); const issues = checkDocument(root, docRoot, path); output([{ path, issues }]); return issues.length ? 1 : 0; }
  if (action === "Remember") return remember(options);
  const result = docs(root, docRoot);
  if (action === "List") { output(result); return 0; }
  if (action === "Stale") { output(result.filter((item) => { const rel = relative(root, String(item.path)); const covered = Array.isArray(item.covers) ? item.covers.map(String) : []; const docTime = Number(git(root, ["log", "-1", "--format=%ct", "--", rel]).stdout || 0); const codeTime = covered.length ? Number(git(root, ["log", "-1", "--format=%ct", "--", ...covered]).stdout || 0) : 0; return codeTime > docTime; })); return 0; }
  if (action !== "Lookup") throw new Error(`unsupported project-doc action: ${action}`);
  output(lookupDocs(root, docRoot, paths(options), text(options, "task-path"), result)); return 0;
}

// Shared by `project-doc --action Lookup` and task-init's context, so both route an agent to the
// same documents for the same paths.
export function lookupDocs(root: string, docRoot: string, requestedPaths: string[], taskValue = "", known?: JsonObject[]): JsonObject {
  const result = known || docs(root, docRoot);
  const prior = projectDocState(root, taskValue);
  const requested = requestedPaths.map((path) => path.replaceAll("\\", "/")); const normalizedRequested = requested.map(normalizeRepoPath); const matched = new Set<string>();
  const current = result.filter((item) => !historical.has(item));
  const mapped = current.map((item) => {
    const coverValues = Array.isArray(item.covers) ? item.covers.map(String) : [];
    const matchedBy = requested.filter((path, index) => coverValues.some((cover) => {
      const normalizedCover = normalizeRepoPath(cover);
      return normalizedRequested[index] === normalizedCover || (normalizedCover.endsWith("/") && normalizedRequested[index].startsWith(normalizedCover));
    }));
    matchedBy.forEach((path) => matched.add(normalizeRepoPath(path)));
    return { ...item, doc_type: String(item.doc_type), matched_by: matchedBy, digest_status: digestStatus(root, item, prior, taskValue) };
  }).filter((item) => !OVERVIEW_TYPES.includes(String(item.doc_type)) && item.matched_by.length > 0).sort((left, right) => Number(right.matched_by.length) - Number(left.matched_by.length));
  const overview_candidates = current.filter((item) => OVERVIEW_TYPES.includes(String(item.doc_type))).map((item) => ({ path: item.path, doc_type: item.doc_type, content_sha256: item.content_sha256, reason: "repo-wide overview; read when the compiled exploration profile or task impact requires it", digest_status: digestStatus(root, item, prior, taskValue) }));
  return { docs: mapped, overview_candidates, uncovered: requested.filter((path) => !matched.has(normalizeRepoPath(path))) } as unknown as JsonObject;
}

// The close gate's doc check: a doc that Lookup routes the delivered paths to must be edited in the
// delivery or named in project_docs.updated/unchanged, so a stale doc needs an explicit decision.
// ponytail: `unchanged` is not bound to the delivery fingerprint, so code changed after the
// confirmation is not re-demanded; the Reviewer's doc check covers it until binding is worth the cost.
export function unsettledDocs(root: string, deliveryPaths: string[], projectDocs: JsonObject = {}): string[] {
  if (!deliveryPaths.length) return [];
  const strings = (value: unknown): string[] => Array.isArray(value) ? value.map(String) : [];
  const settled = new Set([...deliveryPaths, ...strings(projectDocs.updated), ...strings(projectDocs.unchanged)].map((path) => projectDocPath(root, resolve(root, path))));
  return (lookupDocs(root, "docs", deliveryPaths).docs as JsonObject[]).map((doc) => projectDocPath(root, String(doc.path))).filter((path) => !settled.has(path));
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

// The close gate's other doc check: a delivered path no doc covers must get a doc or an explicit
// not_warranted reason, so task-init's doc_gap cannot be skipped silently. Docs, tests, generated
// files, agent/CI config, and root metadata files are exempt.
export function uncoveredPaths(root: string, deliveryPaths: string[], projectDocs: JsonObject = {}): string[] {
  const candidates = deliveryPaths.filter((path) => !isDocExemptPath(path));
  if (!candidates.length) return [];
  const waived = new Set((Array.isArray(projectDocs.not_warranted) ? projectDocs.not_warranted : []).map((item) => normalizeRepoPath(String((item as JsonObject)?.path || "").replaceAll("\\", "/"))));
  return (lookupDocs(root, "docs", candidates).uncovered as string[]).filter((path) => !waived.has(normalizeRepoPath(path)));
}
