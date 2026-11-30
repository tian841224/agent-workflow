import { buildSync } from "esbuild";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { pathToFileURL } from "node:url";

// Some runtime internals have no CLI of their own (the policy compiler's plan reaches agents only
// through task-init/task-write), so their tests bundle the source module directly. import.meta.url
// is pinned inside dist/ so schemaPath() resolves this checkout's schemas/, not an installed copy.
const root = process.cwd();
const pinned = { "import.meta.url": JSON.stringify(pathToFileURL(join(root, "dist", "source-module.mjs")).href) };
let sequence = 0;
export async function sourceModule(relativePath) {
  const outfile = join(tmpdir(), `agent-workflow-source-${process.pid}-${sequence++}.mjs`);
  buildSync({ entryPoints: [join(root, relativePath)], bundle: true, platform: "node", format: "esm", outfile, logLevel: "error", define: pinned });
  return import(pathToFileURL(outfile).href);
}

// Read-only gate and fingerprint views over internals that no longer have a CLI command; tests call
// them to observe the gate without closing the task.
const probe = join(tmpdir(), `agent-workflow-probe-${process.pid}.mjs`);
buildSync({
  stdin: {
    resolveDir: root, sourcefile: "probe.ts", loader: "ts",
    contents: `
      import { changedPaths, diffFingerprint, git, output, sha256, workspaceFingerprint } from "./src/core.ts";
      import { evaluateTaskGate } from "./src/lifecycle/task-gate.ts";
      import { nextActions } from "./src/lifecycle/next.ts";
      import { task, taskPath } from "./src/lifecycle/task-store.ts";
      import { resolve } from "node:path";
      const [mode, ...rest] = process.argv.slice(2);
      const values = new Map<string, string[]>();
      for (let i = 0; i < rest.length; i += 2) values.set(rest[i].slice(2), [...(values.get(rest[i].slice(2)) || []), rest[i + 1]]);
      const one = (name: string, fallback = "") => values.get(name)?.[0] ?? fallback;
      if (mode === "gate") {
        try {
          const path = taskPath(one("task-path", one("task", ".")));
          const state = task(path);
          const repoRoot = one("repo-root", process.cwd());
          const gate = evaluateTaskGate(state, path, repoRoot);
          output({ valid: gate.valid, task: path, status: gate.status, compiled: gate.compiled, errors: gate.errors, next: nextActions(path, repoRoot, gate) });
          process.exitCode = gate.valid ? 0 : 1;
        } catch (error) { output({ valid: false, errors: [String(error)] }); process.exitCode = 1; }
      } else {
        const workspace = resolve(one("path", process.cwd())); const base = one("base");
        const paths = (values.get("paths") || []).flatMap((item) => item.split(",")).filter(Boolean);
        const head = git(workspace, ["rev-parse", "HEAD"]); const status = git(workspace, ["status", "--porcelain=v1"]);
        const reviewedBase = base || (head.status === 0 ? head.stdout.trim() : "");
        output({ workspace, head: head.status === 0 ? head.stdout.trim() : "", dirty_sha256: sha256(status.stdout), workspace_sha256: workspaceFingerprint(workspace), ...(paths.length ? { reviewed_base: reviewedBase, reviewed_paths: paths, reviewed_diff_sha256: diffFingerprint(workspace, reviewedBase, paths) } : {}) });
      }
    `
  },
  bundle: true, platform: "node", format: "esm", outfile: probe, logLevel: "error", define: pinned
});
const probeRun = (mode, args) => spawnSync(process.execPath, [probe, mode, ...args], { cwd: root, encoding: "utf8" });
export const gate = (args) => probeRun("gate", args);
export const fingerprint = (args) => probeRun("fingerprint", args);
