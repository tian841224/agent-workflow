import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { JsonObject } from "../core.js";
import type { CompiledWorkflowPlan } from "../workflow-policy.js";

// Named references only — pointers to real documents this repo ships, never invented ones.
// Capabilities without a dedicated skill fall back to the compact evidence procedure;
// workflow-policy.json remains the source of truth for capability selection and step titles.
export const PROCEDURE_POINTERS: Record<string, string> = {
  codebase_design: ".agents/skills/codebase-design/SKILL.md",
  bug_diagnosis: ".agents/skills/diagnosing-bugs/SKILL.md",
  tdd: ".agents/skills/tdd/SKILL.md",
  refactor_sweep: ".agents/skills/refactor-sweep/SKILL.md",
  operational_verification: ".agents/skills/operational-verification/SKILL.md",
  reviewer: ".agents/skills/workflow/review.md"
};
export const DEFAULT_PROCEDURE = ".agents/skills/workflow/evidence.md";
export const PROFILE_PROCEDURES = {
  expanded: ".agents/skills/workflow/elevated.md",
  projectDocs: ".agents/skills/project-docs/SKILL.md"
} as const;

// The pointers above are repo-relative, which resolves only inside this package's checkout. An
// installed bundle runs from any project, so there they name the canonical copy under the home directory.
let packageCheckout: boolean | undefined;
function procedureLocation(pointer: string): string {
  packageCheckout ??= existsSync(join(dirname(fileURLToPath(import.meta.url)), "..", ".agents", "skills"));
  return packageCheckout ? pointer : join(homedir(), pointer);
}
// An optional skill may not be installed; naming a document that is not there sends the agent to a missing file.
function skillInstalled(pointer: string): boolean {
  const location = procedureLocation(pointer);
  return existsSync(packageCheckout ? join(dirname(fileURLToPath(import.meta.url)), "..", location) : location);
}

// A suggestion never enters the gate, so the only thing that makes it actionable is the document
// it names. tdd is dropped from the output of a call that adopts an existing diff: the
// implementation it would have driven is already written. The adoption is not recorded on the task,
// so a later call without the flag lists tdd again.
export function suggestedSkills(suggested: JsonObject[], adoptedDiff = false): JsonObject[] {
  return suggested.filter((entry) => !(adoptedDiff && entry.name === "tdd"))
    .map((entry) => { const pointer = PROCEDURE_POINTERS[String(entry.name)]; return pointer && skillInstalled(pointer) ? { ...entry, skill: procedureLocation(pointer) } : entry; });
}

// Skills a command names when a recorded condition holds, alongside (never inside) the gate's next
// actions. Empty when the skill is not installed.
export function skillHints(name: string, why: string): JsonObject {
  const pointer = `.agents/skills/${name}/SKILL.md`;
  return skillInstalled(pointer) ? { skills: [{ skill: procedureLocation(pointer), why }] } : {};
}

// Resolve every agent-facing procedure from the compiled plan. Profile documents are added only
// when their context is present, so focused tasks do not pay for expanded guidance.
export function resolveProcedures(plan: Pick<CompiledWorkflowPlan, "order" | "exploration_profile">, task: JsonObject = {}, docGap = false): string[] {
  // managed_change:false is the explicit workflow bypass. Keep the output free of workflow
  // procedures even if a caller supplies stale metadata alongside that classification.
  if (task.managed_change === false) return [];
  const procedures = plan.order.map((name) => {
    const pointer = PROCEDURE_POINTERS[name];
    return pointer && skillInstalled(pointer) ? pointer : DEFAULT_PROCEDURE;
  });
  if (plan.exploration_profile === "expanded" && skillInstalled(PROFILE_PROCEDURES.expanded)) procedures.push(PROFILE_PROCEDURES.expanded);
  if (docGap && skillInstalled(PROFILE_PROCEDURES.projectDocs)) procedures.push(PROFILE_PROCEDURES.projectDocs);
  return [...new Set(procedures.filter(skillInstalled))].sort().map(procedureLocation);
}
