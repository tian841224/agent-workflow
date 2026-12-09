import { PRODUCT_VERSION, JsonObject, flag, option, parseArgs, stateRoot, stdinJson } from "./core.js";
import { homedir } from "node:os";
import { join } from "node:path";

// The options each command accepts, declared here rather than discovered by reading every module's
// inline reads. This is the registry contract-lint validates documented invocations against, so a
// documented flag that no command reads is a finding instead of a silently ignored argument.
// Shorthand for --integration <name>; any other entry of adapters/upstream-manifest.json is reached through --integration.
const INTEGRATION_FLAGS = ["ponytail", "design-and-refine", "hallmark"];
const INSTALL_OPTIONS = ["target-agent", "agent", "state-root", "skills", "integration", "ponytail", "design-and-refine", "hallmark", "non-interactive", "dry-run", "claude-target", "codex-target", "antigravity-target"];
export const commandOptions: Record<string, string[]> = {
  install: INSTALL_OPTIONS, repair: INSTALL_OPTIONS, verify: INSTALL_OPTIONS, uninstall: INSTALL_OPTIONS,
  "check-run": ["cwd", "none", "withdraw", "reason", "state-root"],
  "review-mark": ["cwd", "prepare", "result", "role", "summary", "skip-reason", "state-root"],
  pause: ["cwd", "reason", "state-root"],
  "project-doc": ["action", "paths", "doc", "doc-root", "repo-root", "dry-run", "state-root"],
  "memory-context": ["platform", "event", "query", "cwd"],
  "contract-lint": ["root"]
};
const commands = Object.keys(commandOptions);

function commandHelp(command: string, options: Set<string>): string {
  return `${[`Usage: agent-workflow ${command} [options]`, "", "Options:", ...[...options].map((name) => `  --${name}`)].join("\n")}\n`;
}

function usage(): void {
  process.stdout.write(`agent-workflow ${PRODUCT_VERSION}\n\nUsage: agent-workflow [command] [options]\n\nCommands:\n${commands.map((command) => `  ${command}`).join("\n")}\n`);
}

async function main(): Promise<void> {
  const [providedCommand, ...rest] = process.argv.slice(2);
  if (providedCommand === "--help" || providedCommand === "-h") {
    usage();
    return;
  }
  // The package is intentionally an installer when npx invokes its sole bin
  // without a subcommand: `npx --yes @tian/agent-workflow`.
  const command = providedCommand || "install";
  if (!commands.includes(command)) {
    process.stderr.write(`Unknown command: ${command}\n`);
    process.exitCode = 2;
    return;
  }
  // Everything after a bare `--` is the command check-run executes, not this CLI's own options.
  const separator = rest.indexOf("--");
  const trailing = separator === -1 ? [] : rest.slice(separator + 1);
  const own = separator === -1 ? rest : rest.slice(0, separator);
  const parsed = parseArgs(own);
  const allowedOptions = new Set(commandOptions[command]);
  if (parsed.values.has("help") || own.includes("-h")) {
    process.stdout.write(commandHelp(command, allowedOptions));
    return;
  }
  const unknown = [...parsed.values.keys()].filter((key) => !allowedOptions.has(key));
  if (unknown.length) {
    process.stderr.write(`Unknown option(s) for ${command}: ${unknown.map((key) => `--${key}`).join(", ")}; allowed: ${[...allowedOptions].map((key) => `--${key}`).join(", ") || "(none)"}\n`);
    process.exitCode = 2;
    return;
  }
  const installOptions = (action: "Install" | "Repair" | "Verify" | "Uninstall") => ({
    action,
    target: option(parsed.values, "target-agent", option(parsed.values, "agent", "All")),
    root: option(parsed.values, "state-root", stateRoot()),
    skills: option(parsed.values, "skills") || undefined,
    integrations: [...new Set([...INTEGRATION_FLAGS.filter((name) => flag(parsed.values, name)), ...option(parsed.values, "integration", "").split(",").map((name) => name.trim()).filter(Boolean)])],
    nonInteractive: flag(parsed.values, "non-interactive"),
    dryRun: flag(parsed.values, "dry-run"),
    claude: option(parsed.values, "claude-target", join(homedir(), ".claude")),
    codex: option(parsed.values, "codex-target", join(homedir(), ".codex")),
    antigravity: option(parsed.values, "antigravity-target", join(homedir(), ".gemini"))
  });
  if (command === "install") process.exitCode = await (await import("./installer.js")).install(installOptions("Install"));
  else if (command === "repair") process.exitCode = await (await import("./installer.js")).install(installOptions("Repair"));
  else if (command === "verify") process.exitCode = await (await import("./installer.js")).install(installOptions("Verify"));
  else if (command === "uninstall") process.exitCode = await (await import("./installer.js")).install(installOptions("Uninstall"));
  else if (command === "check-run") process.exitCode = (await import("./worktree-commands.js")).checkRun(parsed.values, trailing);
  else if (command === "review-mark") process.exitCode = (await import("./worktree-commands.js")).reviewMark(parsed.values);
  else if (command === "pause") process.exitCode = (await import("./worktree-commands.js")).pause(parsed.values);
  else if (command === "project-doc") process.exitCode = (await import("./project-doc.js")).projectDoc(parsed.values);
  else if (command === "contract-lint") process.exitCode = (await import("./contract-lint.js")).contractLint(option(parsed.values, "root", parsed.positionals[0] || process.cwd()), commandOptions);
  else {
    const requested = option(parsed.values, "event");
    if (requested && requested !== "SessionStart" && requested !== "UserPromptSubmit") throw new Error("memory-context: --event must be SessionStart or UserPromptSubmit");
    const event = requested ? requested as "SessionStart" | "UserPromptSubmit" : undefined;
    // A hook that cannot read its payload still answers (with nothing) instead of failing the prompt.
    let payload: JsonObject = {};
    if (event) { try { payload = stdinJson(); } catch { payload = {}; } }
    process.exitCode = (await import("./memory.js")).memoryContext({ platform: option(parsed.values, "platform") || undefined, event, query: option(parsed.values, "query"), cwd: option(parsed.values, "cwd") || undefined, payload });
  }
}

main().catch((error: unknown) => {
  process.stderr.write(`${(error as Error).message || error}\n`);
  process.exitCode = 1;
});
