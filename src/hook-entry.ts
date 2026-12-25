// Hook-only entrypoint. These hooks run on every session start, stop and submitted prompt, so they
// are bundled apart from the CLI to avoid loading the installer.
// session-start keeps or creates the worktree baseline; stop-check is the single enforcement point for
// finishing; review-guard holds a `git commit` of unfinished code by the same conditions, denies tool calls made by the two
// reviewer subagents, hands them their brief and reads the report they hand back; security-boundary names the dispatched
// reviewer and reads a report returned as text or left as the reviewer's last message (Claude PostToolUse and SubagentStop);
// lookup-context attaches unseen related documents for the edited files (Claude PostToolUse; Codex inside review-guard);
// commit-context distinguishes Git writing and operation requests from mentions.
import { runCommitContext } from "./commit-context.js";
import { option, parseArgs, stateRoot, stdinJson } from "./core.js";
import { runLocaleContext } from "./locale-hooks.js";
import { runLookupContext, runReviewGuard, runSecurityBoundary } from "./review-guard.js";
import { runPromptContext, runSessionStart, runStopCheck } from "./worktree-hooks.js";

const [command, ...rest] = process.argv.slice(2);
const HOOK_COMMANDS = new Set(["session-start", "stop-check", "prompt-context", "locale-context", "review-guard", "security-boundary", "lookup-context", "commit-context"]);
if (!HOOK_COMMANDS.has(command)) {
  process.stderr.write(`Unknown command: ${command}\n`);
  process.exitCode = 2;
} else {
  const parsed = parseArgs(rest);
  const allowed = new Set(["platform", "state-root"]);
  const unknown = [...parsed.values.keys()].filter((key) => !allowed.has(key));
  if (unknown.length) {
    process.stderr.write(`Unknown option(s) for ${command}: ${unknown.map((key) => `--${key}`).join(", ")}\n`);
    process.exitCode = 2;
  } else {
    const root = option(parsed.values, "state-root", stateRoot());
    const platform = option(parsed.values, "platform", "Claude");
    // A hook that cannot read its payload still has to answer, so an unreadable stdin becomes an
    // empty event rather than an exception the platform would read as "no opinion".
    let payload = {}; try { payload = stdinJson(); } catch { payload = {}; }
    if (command === "review-guard") runReviewGuard(payload, platform, root);
    else if (command === "security-boundary") runSecurityBoundary(payload, platform, root);
    else if (command === "lookup-context") runLookupContext(payload, platform, root);
    else if (command === "prompt-context") runPromptContext(payload, platform);
    else if (command === "locale-context") runLocaleContext(payload, root, platform);
    else if (command === "commit-context") runCommitContext(payload, platform);
    else if (command === "session-start") runSessionStart(payload, root, platform);
    else runStopCheck(payload, root, platform);
  }
}
