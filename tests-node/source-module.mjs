import { buildSync } from "esbuild";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { fixtureTemp } from "./helpers/temp.mjs";

// Runtime internals without a CLI of their own (the scratch supervisor, the memory selector) are
// bundled straight from source. bundleSource returns the bundle's path, for tests that load it in a
// child process; sourceModule imports it.
const root = process.cwd();
export function bundleSource(relativePath) {
  const outfile = join(fixtureTemp("agent-workflow-source-"), "module.mjs");
  buildSync({ entryPoints: [join(root, relativePath)], bundle: true, platform: "node", format: "esm", outfile, logLevel: "error" });
  return outfile;
}
export async function sourceModule(relativePath) {
  return import(pathToFileURL(bundleSource(relativePath)).href);
}
