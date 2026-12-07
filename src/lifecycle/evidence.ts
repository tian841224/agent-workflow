import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { changedPaths, diffFingerprint, JsonObject, mutateJsonState, now, output, projectIdentity, runCommand, stateRoot, workspaceFingerprint } from "../core.js";
import { acceptanceCases, intentHash } from "../intent.js";
import { compilePlanForTaskPath, CompiledWorkflowPlan } from "../workflow-policy.js";
import { skillHints } from "../procedures.js";
import { recordReviewCause, ReviewCauseInput, roundIsValid } from "../records.js";
import { covers } from "./ownership.js";
import { nextForState } from "./task-gate.js";
import { schemaErrors } from "./task-schema.js";
import { assertMutable, RUNNING_STATUSES, task, taskPath } from "./task-store.js";
import { fileDigest, pathDigests } from "./worktree-lease.js";

export { pathDigests };

// Reads the sibling task.md's current intent_hash so evidence can be stamped with the requirement
// version it was actually recorded against, not just the policy plan.
function currentIntentHash(taskJsonPath: string): string {
  const taskMd = join(dirname(taskJsonPath), "task.md");
  if (!existsSync(taskMd)) throw new Error("sibling task.md is missing; cannot determine intent_hash");
  return intentHash(readFileSync(taskMd, "utf8"));
}

// The newest entry wins outright: an older PASS must never mask a later FAIL for the same
// requirement, which a "first verified entry" lookup would happily do.
export function latestEvidence(evidence: JsonObject[], key: string): JsonObject | undefined {
  const matches = evidence.filter((entry) => String(entry.id || entry.kind || "") === key);
  // Parsed, not compared as strings: an RFC 3339 offset timestamp sorts wrong lexicographically, so
  // "2026-01-01T09:00:00+08:00" would beat the later "2026-01-01T05:00:00Z".
  const instant = (entry: JsonObject): number => { const parsed = Date.parse(String(entry.at || "")); return Number.isNaN(parsed) ? -Infinity : parsed; };
  return matches.length ? matches.reduce((best, entry) => instant(entry) >= instant(best) ? entry : best) : undefined;
}
export type DeliverySnapshot = { mode: "base" | "workspace"; base?: string; paths: string[]; fingerprint: string };
export type DeliveryObservation = { snapshot?: DeliverySnapshot; error?: string };

// Role evidence goes stale only when the diff it actually reviewed changes, or when the task's
// classification moved under it — not when some unrelated file elsewhere in the repo is touched.
export function roleFreshnessErrors(item: JsonObject, key: string, repoRoot: string, liveSnapshot?: DeliverySnapshot, state?: JsonObject): string[] {
  const paths = Array.isArray(item.reviewed_paths) ? item.reviewed_paths.map(String) : [];
  const base = String(item.reviewed_base || "");
  try {
    // A digest over a scope the reviewer chose freely proves nothing on its own: pointing
    // reviewed_paths at an untouched file yields a constant digest that never goes stale, so the
    // review has to cover every path this task delivers.
    const livePaths = liveSnapshot && String(liveSnapshot.base || "") === base ? liveSnapshot.paths : state ? deliveredPaths(repoRoot, base, state) : changedPaths(repoRoot, base);
    const uncovered = livePaths.filter((changed) => !covers(paths, changed));
    if (uncovered.length) return [`role evidence does not cover every changed path (${uncovered.slice(0, 3).join(", ")}${uncovered.length > 3 ? `, +${uncovered.length - 3} more` : ""}), re-review required: ${key}`];
    const reviewedPaths = [...new Set(paths.map((value) => value.trim()).filter(Boolean))].sort();
    const liveReviewedPaths = [...new Set(livePaths.map((value) => value.trim()).filter(Boolean))].sort();
    // Workspace-mode snapshots have no diffFingerprint comparable to a review's, so only base mode reuses one.
    const currentFingerprint = liveSnapshot && liveSnapshot.mode === "base" && String(liveSnapshot.base || "") === base && JSON.stringify(reviewedPaths) === JSON.stringify(liveReviewedPaths)
      ? liveSnapshot.fingerprint
      : diffFingerprint(repoRoot, base, paths);
    if (currentFingerprint !== String(item.reviewed_diff_sha256 || "")) return [`role evidence is stale (reviewed diff changed since review), re-review required: ${key}`];
  } catch (error) { return [`role evidence freshness cannot be recomputed for ${key}: ${String((error as Error).message || error)}`]; }
  return [];
}

// Excludes preexisting dirty paths that remained byte-identical to their snapshot at activation.
// Any preexisting path modified again during this task re-enters delivery automatically.
export function hasPreexistingDirtyBaseline(state: JsonObject): boolean {
  const ignored = state.preexisting_dirty_digests;
  return Boolean(ignored && typeof ignored === "object" && !Array.isArray(ignored) && Object.keys(ignored).length > 0);
}

export function deliveredPaths(repoRoot: string, base: string, state: JsonObject): string[] {
  const all = changedPaths(repoRoot, base);
  if (!hasPreexistingDirtyBaseline(state)) return all;
  const baseline = state.preexisting_dirty_digests as Record<string, string>;
  return all.filter((path) => !Object.prototype.hasOwnProperty.call(baseline, path) || fileDigest(repoRoot, path) !== baseline[path]);
}

// Execution evidence is tied to the complete delivery visible from the task's repository. Code
// tasks use their immutable activation baseline; managed non-code tasks fall back to the current
// HEAD/worktree fingerprint because they do not acquire a code-task lease.
export function deliverySnapshot(repoRoot: string, state: JsonObject): DeliverySnapshot {
  const base = String(state.base_commit || "");
  if (base) {
    const paths = deliveredPaths(repoRoot, base, state);
    return { mode: "base", base, paths, fingerprint: diffFingerprint(repoRoot, base, paths) };
  }
  const head = gitHead(repoRoot);
  const paths = head ? deliveredPaths(repoRoot, head, state) : [];
  return { mode: "workspace", ...(head ? { base: head } : {}), paths, fingerprint: workspaceFingerprint(repoRoot) };
}

function gitHead(repoRoot: string): string | undefined {
  try {
    const result = projectIdentity(repoRoot);
    // projectIdentity confirms the path is a repository; rev-parse is still kept separate so a
    // repository with no commit fails closed instead of producing a fake baseline.
    const probe = spawnSync("git", ["-C", result.root, "rev-parse", "HEAD"], { encoding: "utf8" });
    return probe.status === 0 ? String(probe.stdout || "").trim() || undefined : undefined;
  } catch { return undefined; }
}

export function executionFreshnessErrors(item: JsonObject, key: string, repoRoot: string, state: JsonObject, liveSnapshot?: DeliverySnapshot): string[] {
  if (item.evidence_kind !== "execution" && item.trust_level !== "runtime") return [];
  const recorded = String(item.delivery_fingerprint || "");
  const mode = String(item.delivery_mode || "");
  const paths = Array.isArray(item.delivery_paths) ? item.delivery_paths.map(String) : [];
  if (!recorded || !["base", "workspace"].includes(mode) || !Array.isArray(item.delivery_paths)) return [`execution evidence is missing delivery freshness fields, re-run required: ${key}`];
  try {
    const live = liveSnapshot || deliverySnapshot(repoRoot, state);
    const recordedBase = String(item.delivery_base || "");
    const liveBase = String(live.base || "");
    if (mode !== live.mode || recordedBase !== liveBase || recorded !== live.fingerprint || JSON.stringify(paths) !== JSON.stringify(live.paths)) {
      return [`execution evidence is stale (delivered worktree changed since validation), re-run required: ${key}`];
    }
  } catch (error) { return [`execution evidence freshness cannot be recomputed for ${key}: ${String((error as Error).message || error)}`]; }
  return [];
}

export function evidenceSatisfied(item: JsonObject, runtimeRequired = false): boolean {
  if (item.kind === "step") {
    if (item.status !== "recorded") return false;
    // An agent-reported claim is never proof that a command ran, so a runtime_execution step only
    // counts when evidence-run observed the process itself.
    if (runtimeRequired && item.trust_level !== "runtime") return false;
    // A recorded execution that exited non-zero is a failure that was written down, not a pass.
    if (item.evidence_kind === "execution" && item.exit_code !== 0) return false;
    return true;
  }
  if (item.kind === "role") return item.result === "pass";
  return false;
}

export function evidenceValidityErrors(item: JsonObject | undefined, key: string, plan: CompiledWorkflowPlan, liveIntentHash: string | undefined, repoRoot: string, state: JsonObject, readDelivery: () => DeliveryObservation): string[] {
  const isAcceptance = key.startsWith("acceptance.");
  if (!item || !evidenceSatisfied(item, !key.startsWith("role."))) return [`required evidence is not recorded/passed${isAcceptance ? "" : " or waived"}: ${key}`];
  if (!isAcceptance && String(item.plan_hash || "") !== plan.plan_hash) return [`evidence was recorded against a different plan, re-verification required: ${key}`];
  if (!isAcceptance && Number(item.plan_revision || 0) !== Number(state.plan_revision || 0)) return [`evidence predates the current plan revision, re-verification required: ${key}`];
  if (String(item.intent_hash || "") !== liveIntentHash) return [`evidence was recorded against a different intent (task.md Goal/Scope/Completion criteria changed), re-verification required: ${key}`];
  const delivery = readDelivery();
  if (key.startsWith("role.")) return roleFreshnessErrors(item, key, repoRoot, delivery.snapshot, state);
  return delivery.error ? [`execution evidence freshness cannot be recomputed for ${key}: ${delivery.error}`] : executionFreshnessErrors(item, key, repoRoot, state, delivery.snapshot);
}

export type ExecutionProof = { command: string; cwd: string; exitCode: number; outputDigest: string };

function requirementIds(value: string | string[]): string[] {
  const values = Array.isArray(value) ? value : [value];
  return [...new Set(values.flatMap((item) => String(item).split(",")).map((item) => item.trim()).filter(Boolean))];
}

// The ids a run may prove: the plan's runtime proofs plus every acceptance case task.md declares.
function runnableEvidenceIds(plan: ReturnType<typeof compilePlanForTaskPath>, taskJsonPath: string): Set<string> {
  const taskMd = join(dirname(taskJsonPath), "task.md");
  const cases = existsSync(taskMd) ? acceptanceCases(readFileSync(taskMd, "utf8")).cases : [];
  return new Set([...plan.proofs.map((step) => step.id), ...cases.map((item) => `acceptance.${item.id}`)]);
}

// Per-path content digests of a reviewed delivery, so the next review round can be scoped to the
// paths that changed since this one instead of re-reviewing the whole delivery.
// (pathDigests is shared with worktree-lease.ts and re-exported above.)

// Without the cause an agent re-runs the same command blind; a command that writes build or test
// output into the delivery fails the same way every time.
function deliveryChange(before: DeliverySnapshot, after?: DeliverySnapshot): string {
  if (!after) return "delivery could not be recomputed";
  if (String(before.base || "") !== String(after.base || "")) return `base moved from ${before.base || "(none)"} to ${after.base || "(none)"}`;
  const added = after.paths.filter((item) => !before.paths.includes(item));
  const removed = before.paths.filter((item) => !after.paths.includes(item));
  if (added.length || removed.length) return `paths added: ${added.join(", ") || "(none)"}; removed: ${removed.join(", ") || "(none)"}`;
  return "the command modified delivered files; gitignore its build/test output or run it outside the repository";
}

// The plan/intent check and the pre-spawn `expected` comparison are repeated here against `current`
// (read inside the file lock) rather than trusting the pre-lock read: a task rewritten while the
// command ran must reject the write, not leave a stale entry in evidence history.
function appendRunEvidence(path: string, ids: string[], summary: string, actor: string, execution: ExecutionProof, expected: { plan_hash: string; intent_hash: string; delivery: DeliverySnapshot }, repoRootValue: string): number {
  const command = "evidence-run";
  try {
    const repoRoot = projectIdentity(repoRootValue).root;
    const state = mutateJsonState<JsonObject>(path, (current) => {
      assertMutable(current, command, RUNNING_STATUSES);
      const plan = compilePlanForTaskPath(current, path);
      const runnable = runnableEvidenceIds(plan, path);
      const invalid = ids.filter((id) => !runnable.has(id));
      if (invalid.length) throw new Error(`${command}: '${invalid.join(", ")}' is not an acceptance case or runtime proof of this task; expected one of: ${[...runnable].join(", ") || "(none)"}`);
      const intent_hash = currentIntentHash(path);
      const delivery = deliverySnapshot(repoRoot, current);
      if (expected.plan_hash !== plan.plan_hash || expected.intent_hash !== intent_hash) throw new Error(`${command}: task changed during evidence-run, re-run required`);
      if (expected.delivery.mode !== delivery.mode || String(expected.delivery.base || "") !== String(delivery.base || "") || expected.delivery.fingerprint !== delivery.fingerprint || JSON.stringify(expected.delivery.paths) !== JSON.stringify(delivery.paths)) throw new Error(`${command}: delivered worktree changed during evidence-run, re-run required; ${deliveryChange(expected.delivery, delivery)}`);
      const evidence = Array.isArray(current.evidence) ? current.evidence : [];
      const at = now();
      for (const id of ids) evidence.push({
        kind: "step", id, status: "recorded", at, plan_hash: plan.plan_hash, plan_revision: Number(current.plan_revision || 1), intent_hash, actor, summary, trust_level: "runtime",
        evidence_kind: "execution", command: execution.command, cwd: execution.cwd, exit_code: execution.exitCode, output_digest: execution.outputDigest, delivery_mode: delivery.mode, ...(delivery.base ? { delivery_base: delivery.base } : {}), delivery_paths: delivery.paths, delivery_fingerprint: delivery.fingerprint
      });
      current.evidence = evidence;
      current.updated_at = now();
      const errors = schemaErrors(current);
      if (errors.length) throw new Error(`${command}: resulting task.json fails schema: ${errors.join("; ")}`);
    });
    output({ valid: execution.exitCode === 0, task: path, ...(ids.length === 1 ? { id: ids[0] } : { ids }), exit_code: execution.exitCode, state_revision: state.state_revision, next: nextForState(state, path, repoRoot) });
    return execution.exitCode === 0 ? 0 : 1;
  } catch (error) { output({ valid: false, errors: [String((error as Error).message || error)] }); return 1; }
}

// Runs the command itself and records the execution proof and delivery freshness it observed.
export function evidenceRun(value: string, requirementId: string | string[], summary: string, actor: string, argv: string[], cwdValue = process.cwd(), timeoutSeconds?: number): number {
  const path = taskPath(value);
  if (!existsSync(path)) { output({ valid: false, errors: [`task state is missing: ${path}`] }); return 1; }
  const ids = requirementIds(requirementId);
  if (!ids.length || !summary) { output({ valid: false, errors: ["evidence-run requires --requirement-id and --summary"] }); return 1; }
  if (!argv.length) { output({ valid: false, errors: ["evidence-run requires a command after `--`"] }); return 1; }
  let timeoutMs: number | undefined;
  if (timeoutSeconds !== undefined) {
    if (!Number.isFinite(timeoutSeconds) || timeoutSeconds <= 0) { output({ valid: false, errors: ["evidence-run: --timeout must be a positive number of seconds"] }); return 1; }
    timeoutMs = Math.round(timeoutSeconds * 1000);
  }
  let expected: { plan_hash: string; intent_hash: string; delivery: DeliverySnapshot };
  // Checked before the spawn as well as inside the lock: a task that can never accept the result has
  // no business running the command at all.
  try {
    const current = task(path);
    assertMutable(current, "evidence-run", RUNNING_STATUSES);
    const plan = compilePlanForTaskPath(current, path);
    const runnable = runnableEvidenceIds(plan, path);
    const invalid = ids.filter((id) => !runnable.has(id));
    if (invalid.length) throw new Error(`evidence-run: '${invalid.join(", ")}' is not an acceptance case or runtime proof of this task; expected one of: ${[...runnable].join(", ") || "(none)"}`);
    const repoRoot = projectIdentity(cwdValue).root;
    expected = { plan_hash: plan.plan_hash, intent_hash: currentIntentHash(path), delivery: deliverySnapshot(repoRoot, current) };
  }
  catch (error) { output({ valid: false, errors: [String((error as Error).message || error)] }); return 1; }
  // Nothing holds the task lock across the spawn: a long command must not block every other writer.
  // appendRunEvidence re-checks both hashes afterwards, so a task edited meanwhile is rejected.
  const result = runCommand(argv, cwdValue, { taskPath: path, ...(timeoutMs ? { timeoutMs } : {}) });
  if (result.error) { output({ valid: false, errors: [`evidence-run: ${(result.error as NodeJS.ErrnoException).code === "ETIMEDOUT" ? result.error.message : `command could not be started: ${String(result.error.message)}`}`] }); return 1; }
  const execution: ExecutionProof = {
    command: argv.join(" "), cwd: cwdValue, exitCode: result.status ?? 1,
    outputDigest: createHash("sha256").update(result.stdout).update(result.stderr).digest("hex")
  };
  return appendRunEvidence(path, ids, summary, actor, execution, expected, cwdValue);
}

// Records one role capability's review result. The optional workspace digest only guards the
// review-start snapshot; all persisted review fields remain runtime-computed from the current tree.
export function reviewRecord(value: string, roleId: string, result: string, summary: string, repoRootValue = process.cwd(), cause?: Omit<ReviewCauseInput, "taskPath" | "root">, stateRootValue = stateRoot(), expectedWorkspaceSha256 = ""): number {
  const path = taskPath(value);
  if (!existsSync(path)) { output({ valid: false, errors: [`task state is missing: ${path}`] }); return 1; }
  if (!["pass", "fail"].includes(result)) { output({ valid: false, errors: ["review-record requires --result pass or fail"] }); return 1; }
  if (!summary) { output({ valid: false, errors: ["review-record requires --summary"] }); return 1; }
  if (cause && result !== "fail") { output({ valid: false, errors: ["review-record cause attribution is only valid for a failed review"] }); return 1; }
  if (cause && (!roundIsValid(cause.round, cause.cause) || !cause.cause || !cause.evidence)) { output({ valid: false, errors: ["review-record cause attribution requires --cause-round >= 2 (>= 1 when --cause regression), --cause, and --cause-evidence"] }); return 1; }
  if (cause?.cause === "regression" && !cause.missCategory) { output({ valid: false, errors: ["review-record cause attribution requires --cause-miss-category when --cause is regression"] }); return 1; }
  try {
    const roleKey = roleId.startsWith("role.") ? roleId : `role.${roleId}`;
    const repoRoot = projectIdentity(repoRootValue).root;
    // Selected-role check, base_commit, plan/intent stamping and the diff fingerprint are all
    // recomputed here against `current` (read fresh inside the file lock) rather than an earlier
    // pre-lock read: a task concurrently reclassified or re-activated between that read and this
    // callback running must reject the write, not record a review against state that already changed.
    const state = mutateJsonState<JsonObject>(path, (current) => {
      assertMutable(current, "review-record", RUNNING_STATUSES);
      const plan = compilePlanForTaskPath(current, path);
      const selectedRoles = new Set(plan.selected.filter((capability) => capability.kind === "role").map((capability) => `role.${String(capability.name)}`));
      if (!selectedRoles.has(roleKey)) throw new Error(`review-record: '${roleKey}' is not a selected role for this task; expected one of: ${[...selectedRoles].join(", ") || "(none)"}`);
      // A code task always gets base_commit from activation; a missing one there means activation was skipped, not something a HEAD fallback may paper over.
      if (current.code_change === true && !String(current.base_commit || "")) throw new Error("review-record: task has no base_commit; the code task was not correctly activated");
      // A managed non-code task never activates, so HEAD is its only baseline — the same fallback deliverySnapshot already uses for that case.
      const base = String(current.base_commit || "") || gitHead(repoRoot) || "";
      if (!base) throw new Error("review-record: repository has no HEAD commit to use as the reviewed baseline");
      const currentFingerprint = hasPreexistingDirtyBaseline(current) ? deliverySnapshot(repoRoot, current).fingerprint : workspaceFingerprint(repoRoot);
      if (expectedWorkspaceSha256 && currentFingerprint !== expectedWorkspaceSha256) throw new Error("review-record: workspace changed since the pre-review fingerprint; re-run the review");
      const paths = deliveredPaths(repoRoot, base, current);
      if (!paths.length) throw new Error(`review-record: no changed paths found between reviewed_base (${base}) and the working tree; nothing to review${String(current.base_commit || "") ? "" : " (this task has no base_commit, so its baseline is the current HEAD: a delivery that was already committed is no longer reviewable)"}`);
      const reviewedDiffSha256 = diffFingerprint(repoRoot, base, paths);
      const delivery = reviewedDiffSha256;
      const intent_hash = currentIntentHash(path);
      const evidence = Array.isArray(current.evidence) ? current.evidence : [];
      evidence.push({ kind: "role", id: roleKey, result, at: now(), plan_hash: plan.plan_hash, intent_hash, plan_revision: Number(current.plan_revision || 1), reviewed_base: base, reviewed_paths: paths, reviewed_diff_sha256: reviewedDiffSha256, reviewed_path_digests: pathDigests(repoRoot, paths), delivery_hash: delivery, summary });
      current.evidence = evidence;
      current.updated_at = now();
      const errors = schemaErrors(current);
      if (errors.length) throw new Error(`review-record: resulting task.json fails schema: ${errors.join("; ")}`);
    });
    const recorded = (state.evidence as JsonObject[]).at(-1) as JsonObject;
    const reviewCause = cause ? recordReviewCause({ ...cause, root: stateRootValue, taskPath: path }) : undefined;
    // The second failed round is the point where a fix gets stacked on an earlier fix, so that hint
    // comes first: it applies before the fix, root-cause after it.
    const failedRounds = (state.evidence as JsonObject[]).filter((item) => item.kind === "role" && item.id === roleKey && item.result === "fail").length;
    const hints = result !== "fail" ? [] : [
      ...(failedRounds >= 2 ? [skillHints("fix-convergence", `${failedRounds} failed review rounds; before fixing, check whether the fixes so far share one cause`)] : []),
      skillHints("root-cause", "a review round failed; once its findings are fixed, trace why they could be written and were not caught")
    ].flatMap((hint) => (hint.skills as JsonObject[] | undefined) || []);
    output({ valid: true, task: path, id: roleKey, result, reviewed_base: recorded.reviewed_base, reviewed_paths: recorded.reviewed_paths, delivery_hash: recorded.delivery_hash, state_revision: state.state_revision, ...(reviewCause ? { review_cause: reviewCause } : {}), ...(hints.length ? { skills: hints } : {}), next: nextForState(state, path, repoRoot) });
    return 0;
  } catch (error) { output({ valid: false, errors: [String((error as Error).message || error)] }); return 1; }
}
