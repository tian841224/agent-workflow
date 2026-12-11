// `project-doc`: Lookup routes paths to the project documents that cover them, Check validates one
// document's format, List and Stale inspect the whole docs tree, Index rewrites the generated index
// block of the architecture document. Nothing here records state.
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { git, isWithin, option, output, realPathOf, stateRoot, writeAtomic, type OptionValue } from "./core.js";
import { applyIndex, architectureDocs, cardWarnings, checkDocument, docs, indexLines, lookupDocs, relatedUnindexed } from "./doc-index.js";
import { linkedWithin } from "./path-guard.js";
import { recordLookupDirs, worktreeRoot } from "./worktree-state.js";

type Options = Map<string, OptionValue>;
const paths = (o: Options) => option(o, "paths").split(",").map((v) => v.trim()).filter(Boolean);

export function projectDoc(options: Options): number {
  const action = option(options, "action"); const root = resolve(option(options, "repo-root", process.cwd())); const docRoot = option(options, "doc-root", "docs");
  // Only the whole-tree actions pay for a whole-tree walk; Check addresses one named document, and
  // checkDocument reaches for siblings itself when a singleton doc_type needs them.
  if (action === "Check") {
    const path = resolve(root, option(options, "doc")); const issues = checkDocument(root, docRoot, path);
    // Warnings never change the exit status: a document that passed must not start failing for lacking a description.
    let warnings: string[] = [];
    try { if (path.endsWith(".md")) warnings = cardWarnings(readFileSync(path, "utf8")); } catch { /* a missing or unreadable document is already an issue */ }
    output([{ path, issues, warnings }]); return issues.length ? 1 : 0;
  }
  if (action === "Index") return indexAction(root, docRoot, options.has("dry-run"));
  if (!["Lookup", "List", "Stale"].includes(action)) throw new Error(`unsupported project-doc action: ${action || "(none)"}; expected Lookup, Check, List, Stale or Index`);
  const result = docs(root, docRoot);
  if (action === "List") { output(result); return 0; }
  if (action === "Stale") { output(result.filter((item) => { const rel = relative(root, String(item.path)); const covered = Array.isArray(item.covers) ? item.covers.map(String) : []; const docTime = Number(git(root, ["log", "-1", "--format=%ct", "--", rel]).stdout || 0); const codeTime = covered.length ? Number(git(root, ["log", "-1", "--format=%ct", "--", ...covered]).stdout || 0) : 0; return codeTime > docTime; })); return 0; }
  const requested = paths(options);
  const repo = worktreeRoot(root);
  if (repo && requested.length) {
    // worktreeRoot is git's real path, so the requested paths are resolved from the real root too.
    const realRoot = realPathOf(root);
    const resolvedPaths = requested.map((p) => {
      const abs = resolve(realRoot, p);
      return /[\\/]$/.test(p) ? `${abs}/` : abs;
    });
    recordLookupDirs(resolve(option(options, "state-root", stateRoot())), repo, resolvedPaths);
  }
  output({ ...lookupDocs(root, docRoot, requested, result), ...relatedUnindexed(root, docRoot, requested) }); return 0;
}

// Writes the generated index into the architecture document. Without one the index is only printed,
// so a project that has not created its architecture document yet still sees what would go in it.
// `dryRun` is whether --dry-run was given at all: `--dry-run=false` must not turn a write command on.
function indexAction(root: string, docRoot: string, dryRun: boolean): number {
  const entries = docs(root, docRoot);
  const architecture = architectureDocs(entries);
  if (architecture.length > 1) throw new Error(`more than one doc_type: architecture document: ${architecture.map((path) => relative(root, path)).join(", ")}`);
  if (!architecture.length) {
    output({ architecture: null, written: false, changed: false, index: indexLines(root, entries, ""), hint: "no document with doc_type: architecture; create one following references/doc-types.md (Architecture), then run Index again" });
    return 0;
  }
  const path = architecture[0];
  const body = readFileSync(path, "utf8"); const lines = indexLines(root, entries, path); const next = applyIndex(body, lines);
  const changed = next !== body;
  if (changed && !dryRun) {
    // Only a file that is really inside the repository is rewritten: a link anywhere on the way to it could lead outside.
    const linked = linkedWithin(path, [root]);
    if (!isWithin(path, root) || linked) throw new Error(`refusing to write ${relative(root, path)}: ${linked ? `${linked} is a symbolic link` : "outside the repository"}`);
    writeAtomic(path, next);
  }
  output({ architecture: relative(root, path).replaceAll("\\", "/"), written: changed && !dryRun, changed, index: lines });
  return 0;
}
