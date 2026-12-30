// A handler as one command line, whether the platform keeps it as a string or as `command` with `args`.
export const commandLine = (handler) => Array.isArray(handler.args)
  ? [handler.command, ...handler.args].map((value) => /^[\w-]+$/.test(value) ? value : `"${value}"`).join(" ")
  : handler.command ?? "";

export const commandLines = (groups = []) => groups.flatMap((group) => group.hooks ?? [group]).map(commandLine);
