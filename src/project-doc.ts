// `project-doc`: Lookup routes paths to the project documents that cover them, Check validates one
// document's format, List and Stale inspect the whole docs tree. Nothing here records state.
import { relative, resolve } from "node:path";
import { git, option, output } from "./core.js";
import { checkDocument, docs, lookupDocs, relatedUnindexed } from "./doc-index.js";

type Options = Map<string, string | boolean | string[]>;
const paths = (o: Options) => option(o, "paths").split(",").map((v) => v.trim()).filter(Boolean);

export function projectDoc(options: Options): number {
  const action = option(options, "action"); const root = resolve(option(options, "repo-root", process.cwd())); const docRoot = option(options, "doc-root", "docs");
  // Only the whole-tree actions pay for a whole-tree walk; Check addresses one named document, and
  // checkDocument reaches for siblings itself when a singleton doc_type needs them.
  if (action === "Check") { const path = resolve(root, option(options, "doc")); const issues = checkDocument(root, docRoot, path); output([{ path, issues }]); return issues.length ? 1 : 0; }
  if (!["Lookup", "List", "Stale"].includes(action)) throw new Error(`unsupported project-doc action: ${action || "(none)"}; expected Lookup, Check, List or Stale`);
  const result = docs(root, docRoot);
  if (action === "List") { output(result); return 0; }
  if (action === "Stale") { output(result.filter((item) => { const rel = relative(root, String(item.path)); const covered = Array.isArray(item.covers) ? item.covers.map(String) : []; const docTime = Number(git(root, ["log", "-1", "--format=%ct", "--", rel]).stdout || 0); const codeTime = covered.length ? Number(git(root, ["log", "-1", "--format=%ct", "--", ...covered]).stdout || 0) : 0; return codeTime > docTime; })); return 0; }
  const requested = paths(options); output({ ...lookupDocs(root, docRoot, requested, result), ...relatedUnindexed(root, docRoot, requested) }); return 0;
}
