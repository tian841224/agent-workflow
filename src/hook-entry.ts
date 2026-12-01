// Hook-only entrypoint. locale-context runs with every submitted prompt, and bundling it with the
// rest of the CLI would make each run pay for loading installer, lifecycle, knowledge and policy
// code it never calls. session-start and session-cleanup bound session bookkeeping and temp sweeps;
// task-reminder and edit-reminder add one-shot reminders.
import { option, parseArgs, stateRoot, stdinJson } from "./core.js";
import { runLocaleContext } from "./locale-hooks.js";
import { runSessionCleanup, runSessionStart } from "./session-cleanup.js";
import { runEditReminder, runTaskReminder } from "./work-reminders.js";

const [command, ...rest] = process.argv.slice(2);
const HOOK_COMMANDS = new Set(["locale-context", "session-start", "session-cleanup", "task-reminder", "edit-reminder"]);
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
    // A hook that cannot read its payload still has to answer, so an unreadable stdin becomes an
    // empty event rather than an exception the platform would read as "no opinion".
    let payload = {}; try { payload = stdinJson(); } catch { payload = {}; }
    if (command === "locale-context") runLocaleContext(payload, root, option(parsed.values, "platform", "Claude"));
    else if (command === "session-start") runSessionStart(payload, root, option(parsed.values, "platform", "Claude"));
    else if (command === "session-cleanup") runSessionCleanup(payload, root, option(parsed.values, "platform", "Claude"));
    else if (command === "task-reminder") runTaskReminder(payload, root, option(parsed.values, "platform", "Claude"));
    else runEditReminder(payload, root);
  }
}
