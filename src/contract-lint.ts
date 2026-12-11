// Checks that the documents agents read name only what the runtime provides: every documented
// `agent-workflow <command> --option` against the CLI option registry (src/cli.ts commandOptions),
// every relative Markdown link against the file tree, and no retired v7 command, hook or skill name.
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { dirname, join, relative, resolve } from "node:path";
import { output } from "./core.js";

// Names v8 removed. A v8 document that names one is pointing agents at something that no longer
// exists; each entry says what replaced it so the finding is actionable without the git history.
const RETIRED: { pattern: RegExp; replacement: string }[] = [
  { pattern: /\btask-(?:init|write|report)\b/, replacement: "the spec skill and the spec confirmed in the conversation; the stop hook replaces the task gate" },
  { pattern: /\bclose-task\b/, replacement: "stop-check condition A (review-mark + final-check)" },
  { pattern: /\bapprove-intent\b/, replacement: "confirming the spec with the user before editing (spec skill)" },
  { pattern: /\bevidence-run\b/, replacement: "agent-workflow final-check" },
  { pattern: /\bcheck-run\b/, replacement: "agent-workflow final-check, which runs the project's declared or inferred final check once the review has passed" },
  { pattern: /\breview-record\b/, replacement: "agent-workflow review-mark --result pass|fail --summary" },
  { pattern: /\bpre-review\b/, replacement: "agent-workflow review-mark --prepare" },
  { pattern: /\breclassify\b/, replacement: "nothing: v8 has no task classification" },
  { pattern: /\bproject-resolver\b/, replacement: "the spec skill and the spec confirmed in the conversation" },
  { pattern: /\bmigrate-state\b/, replacement: "nothing: v8 does not migrate v7 task state" },
  { pattern: /\bscratch-run\b/, replacement: "agent-workflow final-check, which runs each command in its own scratch" },
  { pattern: /\bpolicy-matrix\b|\bworkflow-policy\.json\b/, replacement: "nothing: v8 has no workflow policy" },
  { pattern: /\bskill-draft\b|\bmemory-review\b|\breview-cause\b/, replacement: "the learn skill and the platform's native memory" },
  { pattern: /agent-workflow\s+(?:knowledge|learn)\b/, replacement: "agent-workflow memory-context --query" },
  { pattern: /\bpause-mark\b/, replacement: "agent-workflow pause" },
  { pattern: /\bsession-baseline\b/, replacement: "the session-start hook" },
  { pattern: /\b(?:session-cleanup|task-reminder|edit-reminder)\b/, replacement: "nothing: v8 hooks are session-start, stop-check, locale-context and memory-context" },
  { pattern: /\bmanaged_change\b/, replacement: "the workflow skill's rule: every code change ends with checks and review" },
  { pattern: /\b(?:implementation-spec|codebase-design|architecture-review|root-cause|operational-verification|task-retrospective)\b/, replacement: "the v8 skills: spec, architecture, diagnosing-bugs, testing or workflow" },
  { pattern: /skills\/(?:planning|tdd)\b|skill:(?:planning|tdd)\b/, replacement: "the spec or testing skill" },
  { pattern: /\breview-capture\b/, replacement: "the security-boundary hook, which only reads the code reviewer's closing 資安邊界 line" },
  { pattern: /\b(?:removed_mentions|unverified_build_files|untested_files|integration_marker|report_sources)\b/, replacement: "nothing: the coverage, removed-mention, Go-inference and build-file mechanisms were removed (see docs/discussions/2026-12-workflow-redesign.md)" }
];
const SCANNED = [".agents", "adapters", "docs", "README.md", "AGENTS.md"];
// Dated history, discussion, plan and review records describe the contract as it was when written.
const SKIPPED = ["docs/history", "docs/reviews", "docs/discussions", "docs/plans", "node_modules", "dist", ".git"];

type Finding = { file: string; line: number; rule: string; detail: string };

// Inline spans plus whole lines inside a fenced block. Scanning inline spans alone made the
// command rule blind to exactly where commands are written: most invocations in this repo's skills
// live in a ```text fence with no backticks of their own.
function codeSpans(text: string, insideFence: boolean): string[] {
  return insideFence ? [text] : [...text.matchAll(/`([^`]+)`/g)].map((match) => match[1]);
}

function scannedFiles(root: string, target: string): string[] {
  const full = join(root, target);
  if (!existsSync(full)) return [];
  if (statSync(full).isFile()) return [full];
  const result: string[] = [];
  for (const entry of readdirSync(full, { withFileTypes: true })) {
    const child = join(target, entry.name);
    if (SKIPPED.some((skip) => child.replaceAll("\\", "/").startsWith(skip))) continue;
    if (entry.isDirectory()) result.push(...scannedFiles(root, child));
    else if (/\.(md|json)$/i.test(entry.name)) result.push(join(root, child));
  }
  return result;
}

export function contractLint(rootValue: string, commandOptions: Record<string, string[]>): number {
  const root = resolve(rootValue);
  const findings: Finding[] = [];
  const commandSet = new Set(Object.keys(commandOptions));
  // Only literal invocations count: prose like "the agent-workflow runtime" is not a command. Both
  // spellings are checked, since `node <path>/agent-workflow.mjs <verb>` is how the installed bundle
  // is invoked. Inside a fence the whole line is the span, so the token has to sit where a command
  // starts; otherwise a directory-tree diagram mentioning the name reads as an invocation.
  const fenced = /^\s*(?:[$>]\s+)?(?:node\s+)?(?:\S*[\\/])?agent-workflow(?:\.mjs)?\s+([a-z][a-z-]*)/;
  const inline = /agent-workflow(?:\.mjs)?\s+([a-z][a-z-]*)/;

  for (const file of SCANNED.flatMap((target) => scannedFiles(root, target))) {
    const relativePath = relative(root, file).replaceAll("\\", "/");
    const directory = dirname(file);
    let insideFence = false;
    readFileSync(file, "utf8").split(/\r?\n/).forEach((text, index) => {
      const line = index + 1;
      if (/^\s*```/.test(text)) { insideFence = !insideFence; return; }
      // A changelog or migration note has to name what was removed; the marker names the one rule it
      // silences, so it cannot quietly disable the others on the same line.
      const allowed = text.match(/contract-lint:allow(?:=([a-z-]+))?/);
      const suppresses = (rule: string) => !!allowed && (!allowed[1] || allowed[1] === rule);
      // The manifest's retired_skills list is where the installer learns which old skills to remove.
      if (!suppresses("retired-name") && relativePath !== "adapters/managed-manifest.json") for (const entry of RETIRED) if (entry.pattern.test(text)) findings.push({ file: relativePath, line, rule: "retired-name", detail: `${entry.pattern.source} is retired; use ${entry.replacement}` });
      for (const span of codeSpans(text, insideFence)) {
        for (const match of span.matchAll(new RegExp(insideFence ? fenced.source : inline.source, "g"))) {
          const command = match[1];
          if (!commandSet.has(command)) {
            if (!suppresses("unknown-command")) findings.push({ file: relativePath, line, rule: "unknown-command", detail: `'agent-workflow ${command}' is not a CLI command` });
            continue;
          }
          // Options are checked per invocation, so a flag that belongs to another command is a finding
          // too, not just a flag no command reads at all. A span holding two invocations is split.
          if (suppresses("unknown-option")) continue;
          const rest = span.slice((match.index ?? 0) + match[0].length).split(/agent-workflow(?:\.mjs)?\s/)[0];
          for (const flag of rest.matchAll(/(?<=\s|^)--([a-z][a-z0-9-]*)/g)) if (!commandOptions[command].includes(flag[1])) findings.push({ file: relativePath, line, rule: "unknown-option", detail: `'agent-workflow ${command}' does not accept --${flag[1]}` });
        }
      }
      // Relative Markdown links are contract pointers too: a moved or never-committed target is drift
      // nothing else reports. Code spans are stripped so documented syntax is not read as a link;
      // targets with a URI scheme, anchor-only links and images are out of scope.
      if (file.endsWith(".md") && !suppresses("missing-local-link")) for (const match of text.replace(/`[^`]*`/g, "").matchAll(/(?<!!)\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g)) {
        const target = match[1].split("#")[0];
        if (!target || /^[a-z][a-z0-9+.-]*:/i.test(target)) continue;
        let decoded = target;
        try { decoded = decodeURIComponent(target); } catch { /* keep the raw target */ }
        if (!existsSync(resolve(directory, decoded))) findings.push({ file: relativePath, line, rule: "missing-local-link", detail: `${match[1]} does not exist` });
      }
    });
  }

  output({ valid: findings.length === 0, root, scanned: SCANNED, findings });
  return findings.length ? 1 : 0;
}
