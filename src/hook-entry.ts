// Hook-only entrypoint. These hooks run on every session start, stop and submitted prompt, so they
// are bundled apart from the CLI and never pay for loading the installer or the memory reader.
// session-start keeps or creates the worktree baseline; stop-check is the single enforcement point.
import { option, parseArgs, stateRoot, stdinJson } from "./core.js";
import { runLocaleContext } from "./locale-hooks.js";
import { runSessionStart, runStopCheck } from "./worktree-hooks.js";

const [command, ...rest] = process.argv.slice(2);
const HOOK_COMMANDS = new Set(["session-start", "stop-check", "locale-context"]);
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
    if (command === "locale-context") runLocaleContext(payload, root, platform);
    else if (command === "session-start") runSessionStart(payload, root, platform);
    else runStopCheck(payload, root, platform);
  }
}
