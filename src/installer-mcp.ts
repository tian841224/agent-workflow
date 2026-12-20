import { randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, relative } from "node:path";
import { parse, stringify } from "smol-toml";
import type { Platform } from "./installer.js";
import { linkedWithin } from "./path-guard.js";

function configPath(platform: Platform, root: string): string {
  if (platform === "Codex") return join(root, "config.toml");
  if (platform === "Antigravity") return join(root, "config", "mcp_config.json");
  return join(relative(join(homedir(), ".claude"), root) ? root : homedir(), ".claude.json");
}

function defaults(platform: Platform) {
  const remote = (url: string) => {
    if (platform === "Claude") return { type: "http", url };
    if (platform === "Antigravity") return { serverUrl: url };
    return { url };
  };
  const headers = { "X-MCP-Toolsets": "context,repos,issues,projects,pull_requests,actions" };
  return {
    github: { ...remote("https://api.githubcopilot.com/mcp/"), [platform === "Codex" ? "http_headers" : "headers"]: headers },
    penpot: remote("http://127.0.0.1:4401/mcp"),
    playwright: {
      ...(platform === "Claude" ? { type: "stdio" } : {}),
      command: "npx", args: ["-y", "@playwright/mcp@0.0.87", "--isolated", "--headless"]
    }
  };
}

// Node 22 supplies the numeric token before rounding. The ES2023 declarations omit these JSON APIs.
const sourceJson = JSON as JSON & {
  rawJSON(source: string): unknown;
  isRawJSON(value: unknown): boolean;
};

function parseConfig(text: string): unknown {
  return JSON.parse(text, (_key, value: unknown, context?: { source: string }) => {
    if (typeof value !== "number") return value;
    if (!context) throw new Error("missing JSON number source");
    return sourceJson.rawJSON(context.source);
  });
}

function table(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value) || value instanceof Date || sourceJson.isRawJSON(value)) throw new Error("expected a table");
  return value as Record<string, unknown>;
}

function merge(platform: Platform, source: string | undefined) {
  const toml = platform === "Codex";
  const text = source?.replace(/^\uFEFF/, "");
  const config = table(toml ? parse(text ?? "", { integersAsBigInt: "asNeeded" }) : parseConfig(text ?? "{}"));
  const key = toml ? "mcp_servers" : "mcpServers";
  const servers = Object.hasOwn(config, key) ? table(config[key]) : {};
  for (const server of Object.values(servers)) table(server);
  // A user's own variant such as `penpot-cloud` already serves the default; adding the default beside it would
  // register a second, unwanted connection.
  const existing = Object.keys(servers).map((name) => name.toLowerCase());
  const covered = (name: string) => existing.some((own) => own === name || own.startsWith(`${name}-`));
  const additions = Object.fromEntries(Object.entries(defaults(platform)).filter(([name]) => !covered(name)));
  const added = Object.keys(additions);
  if (!added.length) return { added, content: source ?? "" };
  if (!toml) {
    config[key] = { ...servers, ...additions };
    return { added, content: JSON.stringify(config, null, 2) + "\n" };
  }
  // Append only new tables to preserve comments, then reject any conflict with inline TOML tables.
  const content = (source ? source + "\n\n" : "") + stringify({ mcp_servers: additions });
  parse(content.replace(/^\uFEFF/, ""), { integersAsBigInt: "asNeeded" });
  return { added, content };
}

export function prepareMcp(platform: Platform, root: string, guardRoots: string[]): { added: string[]; apply: () => void } {
  const path = configPath(platform, root);
  function readCurrent() {
    if (linkedWithin(path, guardRoots)) throw new Error(`MCP configuration path contains a link: ${path}`);
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (!file) return undefined;
    if (!file.isFile()) throw new Error(`MCP configuration must be a regular file: ${path}`);
    return readFileSync(path, "utf8");
  }
  const source = readCurrent();
  let plan;
  try { plan = merge(platform, source); }
  // Parser exceptions can include credentials from the surrounding lines.
  catch { throw new Error(`Cannot merge MCP configuration: ${path}`); }
  const { added, content } = plan;
  return {
    added,
    apply() {
      if (!added.length) return;
      if (readCurrent() !== source) throw new Error(`MCP configuration changed during installation: ${path}`);
      mkdirSync(dirname(path), { recursive: true });
      const temporary = `${path}.${randomUUID()}.tmp`;
      const mode = source === undefined ? 0o600 : lstatSync(path).mode & 0o600;
      writeFileSync(temporary, content, { mode, flag: "wx" });
      try { renameSync(temporary, path); }
      catch (error) { unlinkSync(temporary); throw error; }
    }
  };
}
