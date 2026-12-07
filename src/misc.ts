import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { git, JsonObject, output, projectIdentity, stateRoot, workspaceFingerprint } from "./core.js";
import { acceptanceCases, reviewAnchors } from "./intent.js";
import { deliveredPaths, deliverySnapshot, hasPreexistingDirtyBaseline, latestEvidence, pathDigests } from "./lifecycle/evidence.js";
import { task, taskPath as resolveTaskPath } from "./lifecycle/task-store.js";
import { compilePlanForTaskPath } from "./workflow-policy.js";

export function projectResolver(path: string, root?: string): number { const identity = projectIdentity(resolve(path)); const state = stateRoot(root); output({ project_id: identity.projectId, root: identity.root, state_root: state, task_root: join(state, "projects", identity.projectId, "tasks") }); return 0; }

// The reviewer's brief for this round. Round 1 covers the whole delivery; a later round covers only
// the paths whose content changed since the previous review, plus that review's findings, so a fix
// is re-reviewed without re-reading everything that already passed. Every round also carries the
// anchors marked in task.md, because a delta alone cannot show whether successive fixes still add up
// to the flow the task set out to build.
function reviewScope(repoRoot: string, taskJsonPath: string): { brief: JsonObject; state: JsonObject; paths: string[] } {
  const state = task(taskJsonPath);
  const base = String(state.base_commit || "") || git(repoRoot, ["rev-parse", "HEAD"]).stdout.trim();
  const current = base ? deliveredPaths(repoRoot, base, state) : [];
  const reviews = (Array.isArray(state.evidence) ? state.evidence as JsonObject[] : []).filter((item) => item.kind === "role" && item.id === "role.reviewer");
  const previous = latestEvidence(reviews, "role.reviewer");
  const recorded = previous && previous.reviewed_path_digests && typeof previous.reviewed_path_digests === "object" ? previous.reviewed_path_digests as Record<string, string> : undefined;
  let scope: "full" | "delta" = "full";
  let paths = current;
  if (recorded) {
    const candidates = [...new Set([...current, ...Object.keys(recorded)])];
    const live = pathDigests(repoRoot, candidates);
    paths = candidates.filter((path) => live[path] !== recorded[path]).sort();
    scope = "delta";
  }
  const plan = compilePlanForTaskPath(state, taskJsonPath);
  const taskMd = join(dirname(taskJsonPath), "task.md");
  const markdown = existsSync(taskMd) ? readFileSync(taskMd, "utf8") : "";
  const acceptance = acceptanceCases(markdown).cases.map((item) => ({ id: item.id, given: item.given, when: item.when, then: item.then }));
  return {
    state,
    paths,
    brief: {
      round: reviews.length + 1, scope, base, paths, anchors: reviewAnchors(markdown),
      ...(previous ? { previous: { result: previous.result, summary: previous.summary } } : {}),
      acceptance,
      checklist: plan.checklist,
      risk_flags: Array.isArray(state.risk_flags) ? state.risk_flags : []
    }
  };
}

// Opens a review round: rejects an unreviewable diff, pins the tree the resulting PASS may cover and,
// given the task, returns the round's scope and the brief the reviewer prompt is built from.
export function preReview(path: string, taskValue = ""): number {
  const workspace = resolve(path);
  let review: JsonObject | undefined;
  let scopedState: JsonObject | undefined;
  let diffPaths: string[] | undefined;
  const errors: string[] = [];
  if (taskValue) {
    try {
      const resolved = reviewScope(projectIdentity(workspace).root, resolveTaskPath(taskValue));
      review = resolved.brief;
      scopedState = resolved.state;
      diffPaths = resolved.paths;
    } catch (error) { errors.push(String((error as Error).message || error)); }
  }
  const diff = diffPaths === undefined
    ? git(workspace, ["diff", "--check"])
    : diffPaths.length
      ? git(workspace, ["diff", "--check", "--", ...diffPaths])
      : { status: 0, stdout: "", stderr: "" };
  if (diff.status !== 0) errors.unshift(diff.stderr || diff.stdout);
  const fingerprint = scopedState && hasPreexistingDirtyBaseline(scopedState)
    ? deliverySnapshot(projectIdentity(workspace).root, scopedState).fingerprint
    : workspaceFingerprint(workspace);
  output({ valid: errors.length === 0, check: "git diff --check", errors, workspace_sha256: fingerprint, ...(review ? { review } : {}) });
  return errors.length ? 1 : 0;
}
