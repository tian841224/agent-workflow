// `project-doc`: Lookup routes paths to the project documents that cover them, Check validates one
// document's format, List and Stale inspect the whole docs tree, Index rewrites the generated index
// block of the architecture document. Lookup can mark the returned documents as seen in this session.
import { readFileSync } from "node:fs";
import { relative, resolve } from "node:path";
import { git, gitAccepts, isWithin, option, output, realPathOf, stateRoot, writeAtomic, type OptionValue } from "./core.js";
import { applyIndex, architectureDocs, cardWarnings, checkDocument, docs, indexLines, lookupDocs, relatedUnindexed } from "./doc-index.js";
import { linkedWithin } from "./path-guard.js";
import { lookupHistory, withWorktreeState, worktreeRoot } from "./worktree-state.js";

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
  if (action === "Stale") { output(result.filter((item) => { const rel = relative(root, String(item.path)); const covered = Array.isArray(item.covers) ? item.covers.map(String).filter((cover) => gitAccepts(cover.replace(/\/$/, ""))) : []; const docTime = Number(git(root, ["log", "-1", "--format=%ct", "--", rel]).stdout || 0); const codeTime = covered.length ? Number(git(root, ["log", "-1", "--format=%ct", "--", ...covered]).stdout || 0) : 0; return codeTime > docTime; })); return 0; }
  const requested = paths(options);
  const found = { ...lookupDocs(root, docRoot, requested, result), ...relatedUnindexed(root, docRoot, requested) };
  // Without a session identity a manual lookup must not silence another editor's hints. Only mark returned
  // documents, since the CLI can truncate related_unindexed and a later edit may find more.
  const session = process.env.CLAUDE_CODE_SESSION_ID || process.env.CODEX_THREAD_ID;
  if (session && requested.length) {
    const listed = [...found.docs as { path: string }[], ...found.related_unindexed as { path: string }[]];
    const repo = listed.length && worktreeRoot(realPathOf(root));
    if (repo) {
      const shown = listed.map(doc => realPathOf(resolve(root, doc.path))).filter(path => isWithin(path, repo))
        .map(path => relative(repo, path).replaceAll("\\", "/"));
      withWorktreeState(resolve(option(options, "state-root", stateRoot())), repo, state => {
        const history = lookupHistory(state, session);
        history.docs = [...new Set([...history.docs, ...shown])];
      });
    }
  }
  output(found); return 0;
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
