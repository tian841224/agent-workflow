// What final-check runs: the project's own declaration (.agent-workflow.json) or, for a Go module, the
// packages the changed files can break. Everything else is reported rather than guessed: CI files and
// build or run files that no command here can verify, and changed files no test run covers, are listed in the
// plan instead of passing silently.
//
// Trust boundary: the declared commands come from a file inside the repository and run with the user's
// rights, so a repository someone else wrote can run anything through final-check. The whole plan is printed
// before the first command (see worktree-commands.ts), and `env` cannot redirect what commands load.
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, posix, relative } from "node:path";

export const CONFIG_FILE = ".agent-workflow.json";

export type ProjectConfig = {
  final?: string[];
  unit?: string;
  integration?: string;
  integration_marker?: string;
  always?: string[];
  env?: Record<string, string>;
};
export type TestPlan = { commands: string[]; ci_only_files: string[]; unverified_build_files: string[]; untested_files: string[]; note?: string };
export type ChangedFile = { path: string; status: string };

const DEFAULT_UNIT = "go test {packages}";
const DEFAULT_INTEGRATION = "go test -tags integration {packages}";
const DEFAULT_MARKER = "//go:build integration";
const EMPTY_NOTE = "沒有需要執行的測試";
const EXAMPLE = '{"final": ["npm test"]}';
// Variables that change which program, library, module or configuration every later command loads or how git and
// the toolchains behave. A command that needs one writes it in its own command line, where the plan shows it.
const FORBIDDEN_ENV = /^(?:PATH|PATHEXT|COMSPEC|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|GOFLAGS|GOROOT|GOTOOLCHAIN|PYTHONPATH|RUBYOPT|PERL5OPT|JAVA_TOOL_OPTIONS|LD_.*|DYLD_.*|GIT_.*)$/i;
// What a Go import path may hold to be written into a shell command unquoted.
const SAFE_IMPORT_PATH = /^[A-Za-z0-9_][A-Za-z0-9_./~-]*$/;

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.trim() !== "");
const isTemplate = (value: unknown): value is string => typeof value === "string" && value.includes("{packages}");

// A malformed file is refused with the field named: a typo silently ignored would turn the declared
// final check into an inferred one.
export function loadConfig(repo: string): { config: ProjectConfig } | { error: string } {
  const file = join(repo, CONFIG_FILE);
  if (!existsSync(file)) return { config: {} };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch (error) { return { error: `${CONFIG_FILE} 不是合法的 JSON：${(error as Error).message}` }; }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { error: `${CONFIG_FILE} 必須是 JSON 物件，例如 ${EXAMPLE}` };
  const input = raw as Record<string, unknown>;
  const unknown = Object.keys(input).filter((key) => !["final", "unit", "integration", "integration_marker", "always", "env"].includes(key));
  if (unknown.length) return { error: `${CONFIG_FILE} 有不認得的欄位：${unknown.join("、")}；可用的欄位是 final、unit、integration、integration_marker、always、env` };
  const config: ProjectConfig = {};
  if (input.final !== undefined) {
    const list = typeof input.final === "string" ? [input.final] : input.final;
    if (!isStringList(list)) return { error: `${CONFIG_FILE} 的 final 必須是非空字串，或是至少一個非空字串的陣列` };
    config.final = list;
  }
  for (const key of ["unit", "integration"] as const) {
    if (input[key] === undefined) continue;
    if (!isTemplate(input[key])) return { error: `${CONFIG_FILE} 的 ${key} 必須是含有 {packages} 的指令樣板，例如 ${key === "unit" ? DEFAULT_UNIT : DEFAULT_INTEGRATION}` };
    config[key] = input[key];
  }
  if (input.integration_marker !== undefined) {
    if (typeof input.integration_marker !== "string" || !input.integration_marker.trim()) return { error: `${CONFIG_FILE} 的 integration_marker 必須是非空字串，例如 ${DEFAULT_MARKER}` };
    config.integration_marker = input.integration_marker;
  }
  if (input.always !== undefined) {
    if (!Array.isArray(input.always) || !input.always.every((item) => typeof item === "string" && item.trim() !== "")) return { error: `${CONFIG_FILE} 的 always 必須是套件字串的陣列` };
    config.always = input.always as string[];
  }
  if (input.env !== undefined) {
    const env = input.env as Record<string, unknown>;
    if (typeof env !== "object" || env === null || Array.isArray(env) || Object.values(env).some((value) => typeof value !== "string")) return { error: `${CONFIG_FILE} 的 env 必須是「變數名稱: 字串值」的物件` };
    const forbidden = Object.keys(env).filter((name) => FORBIDDEN_ENV.test(name));
    if (forbidden.length) return { error: `${CONFIG_FILE} 的 env 不可設定 ${forbidden.join("、")}：PATH、PATHEXT、COMSPEC、NODE_OPTIONS、NODE_PATH、BASH_ENV、ENV、GOFLAGS、GOROOT、GOTOOLCHAIN、PYTHONPATH、RUBYOPT、PERL5OPT、JAVA_TOOL_OPTIONS、LD_*、DYLD_*、GIT_* 會改變每個指令載入的程式或設定；需要時寫在 final 的指令裡` };
    config.env = env as Record<string, string>;
  }
  return { config };
}

const CI_PATHS = [/^\.github\/workflows\//, /^\.circleci\//, /^\.buildkite\//, /(?:^|\/)\.gitlab-ci\.ya?ml$/, /(?:^|\/)azure-pipelines\.ya?ml$/, /(?:^|\/)bitbucket-pipelines\.yml$/, /(?:^|\/)\.travis\.yml$/, /(?:^|\/)\.drone\.yml$/, /(?:^|\/)jenkinsfile$/];
const BUILD_PATHS = [/(?:^|\/)(?:gnumakefile|makefile)$/, /\.mk$/, /(?:^|\/)dockerfile(?:\.[^/]*)?$/, /\.dockerfile$/, /(?:^|\/)(?:docker-)?compose(?:\.[^/]*)?\.ya?ml$/, /\.sh$/, /(?:^|\/)migrations?\//, /(?:^|\/)db\/migrate\//];
const isCiFile = (path: string): boolean => CI_PATHS.some((pattern) => pattern.test(path.toLowerCase()));
const isBuildFile = (path: string): boolean => BUILD_PATHS.some((pattern) => pattern.test(path.toLowerCase()));
// Agent instruction Markdown and this tool's own config carry no behavior a test could cover.
const isUntestable = (path: string): boolean => path.toLowerCase().endsWith(".md") || path === CONFIG_FILE;

// What the plan says to a project that has no .agent-workflow.json and is not a Go module, for review-mark --prepare
// to show before the work is done; or why the file that exists cannot be used.
export function configNote(repo: string): string | undefined {
  const loaded = loadConfig(repo);
  if ("error" in loaded) return `final-check 讀不了設定：${loaded.error}`;
  if (existsSync(join(repo, CONFIG_FILE)) || existsSync(join(repo, "go.mod"))) return undefined;
  return `final-check 需要 ${CONFIG_FILE}：這個專案沒有它，也不是 Go 專案（沒有 go.mod），final-check 會拒絕執行。在 repo 根目錄建立，例如 ${EXAMPLE}`;
}

const isRootGoModule = (path: string): boolean => path === "go.mod" || path === "go.sum";
const inTestdata = (path: string): boolean => path.split("/").includes("testdata");

export function buildPlan(repo: string, files: ChangedFile[], config: ProjectConfig): { plan: TestPlan } | { error: string } {
  const paths = files.map((file) => file.path);
  const ci = paths.filter(isCiFile).sort();
  if (config.final) return { plan: { commands: config.final, ci_only_files: ci, unverified_build_files: [], untested_files: [] } };
  const build = paths.filter((path) => !isCiFile(path) && isBuildFile(path)).sort();
  const golang = existsSync(join(repo, "go.mod")) || config.unit !== undefined || config.integration !== undefined;
  let commands: string[] = [];
  let untested: string[] = [];
  let note: string | undefined;
  if (golang) {
    const goFiles = paths.filter((path) => path.endsWith(".go"));
    // Test data sits next to the package whose tests read it. Anything else that is neither Go, CI, a build file
    // nor a document has no test this plan could name.
    const dataFiles = paths.filter((path) => !path.endsWith(".go") && !isCiFile(path) && !isBuildFile(path) && !isUntestable(path) && !isRootGoModule(path));
    const packageFiles = [...goFiles, ...dataFiles.filter(inTestdata)];
    untested = dataFiles.filter((path) => !inTestdata(path));
    const everything = paths.some(isRootGoModule);
    if (packageFiles.length || everything) {
      const planned = goCommands(repo, packageFiles, everything, config);
      if ("error" in planned) return planned;
      commands = planned.commands;
      untested = [...untested, ...planned.untested];
      if (!commands.length) note = `${EMPTY_NOTE}：改動的 Go 檔沒有對應的套件`;
    }
  } else if (paths.some((path) => !isCiFile(path) && !isBuildFile(path) && !isUntestable(path))) {
    return { error: `沒有 ${CONFIG_FILE}，專案也不是 Go 專案（沒有 go.mod），無法決定最後要跑哪些檢查。在 repo 根目錄建立 ${CONFIG_FILE}，例如 ${EXAMPLE}；final 是依序執行的指令，填專案提交前的完整檢查（例如 make check）。` };
  }
  const untestedFiles = [...new Set(untested)].sort();
  const empty = `${note ?? EMPTY_NOTE}${untestedFiles.length ? "；有改動的檔案沒有任何測試涵蓋，見 untested_files" : ""}`;
  return { plan: { commands, ci_only_files: ci, unverified_build_files: build, untested_files: untestedFiles, ...(commands.length ? {} : { note: empty }) } };
}

type GoPackage = { dir: string; importPath: string; imports: string[] };

// Directory and import path of every package with the imports of its code and of its tests; the
// integration tag is on so that imports from integration-tagged test files are part of the graph. The config
// `env` is not applied: it belongs to the planned commands, and go list runs before the plan is shown.
function listPackages(repo: string, tag: string): { packages: GoPackage[] } | { error: string } {
  const format = ["{{.Dir}}", "{{.ImportPath}}", '{{join .Imports " "}}', '{{join .TestImports " "}}', '{{join .XTestImports " "}}'].join("\t");
  const listed = spawnSync("go", ["list", "-e", "-tags", tag, "-f", format, "./..."], { cwd: repo, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  if (listed.error) return { error: `無法執行 go list：${listed.error.message}；推算受影響的套件需要 go 指令，或在 ${CONFIG_FILE} 宣告 final` };
  if (listed.status !== 0) return { error: `go list 失敗（exit ${listed.status}）：${listed.stderr.trim() || "沒有錯誤訊息"}` };
  const root = realpathSync(repo);
  const packages = listed.stdout.split(/\r?\n/).filter(Boolean).map((line): GoPackage => {
    const [dir, importPath, imports, testImports, xtestImports] = line.split("\t");
    const real = (() => { try { return realpathSync(dir); } catch { return dir; } })();
    return { dir: relative(root, real).replaceAll("\\", "/") || ".", importPath, imports: [imports, testImports, xtestImports].flatMap((part) => (part || "").split(" ").filter(Boolean)) };
  });
  return { packages };
}

function hasMarker(repo: string, dir: string, marker: string): boolean {
  try {
    return readdirSync(join(repo, dir), { withFileTypes: true }).some((entry) => entry.isFile() && entry.name.endsWith("_test.go") && readFileSync(join(repo, dir, entry.name), "utf8").includes(marker));
  } catch { return false; }
}

// Unit tests for the packages that contain a changed file or import one (transitively, test imports
// included); integration tests for the affected packages whose test files carry the marker, plus `always`.
// A changed go.mod or go.sum (`everything`) can change every package's build. A file that belongs to no
// package of the module (a nested module, a directory `go list` skips) is returned as untested.
function goCommands(repo: string, goFiles: string[], everything: boolean, config: ProjectConfig): { commands: string[]; untested: string[] } | { error: string } {
  const integration = config.integration ?? DEFAULT_INTEGRATION;
  const tag = /-tags[= ]"?([A-Za-z0-9_.,]+)/.exec(integration)?.[1] ?? "integration";
  const listed = listPackages(repo, tag);
  if ("error" in listed) return listed;
  const byDir = new Map(listed.packages.map((entry) => [entry.dir, entry]));
  const byPath = new Map(listed.packages.map((entry) => [entry.importPath, entry]));
  // A file in testdata or another directory without its own package belongs to the nearest package above it.
  const changed = new Set<string>(everything ? listed.packages.map((entry) => entry.importPath) : []);
  const untested: string[] = [];
  const filesOf = new Map<string, string[]>();
  for (const file of goFiles) {
    let owned = false;
    for (let dir = posix.dirname(file); ; dir = posix.dirname(dir)) {
      const found = byDir.get(dir);
      if (found) { changed.add(found.importPath); filesOf.set(found.importPath, [...(filesOf.get(found.importPath) ?? []), file]); owned = true; break; }
      // A nested module is not part of ./...; climbing past its go.mod would blame an unrelated package.
      if (dir === "." || existsSync(join(repo, dir, "go.mod"))) break;
    }
    if (!owned) untested.push(file);
  }
  const dependents = new Map<string, string[]>();
  for (const entry of listed.packages) for (const imported of entry.imports) if (byPath.has(imported) && imported !== entry.importPath) dependents.set(imported, [...(dependents.get(imported) ?? []), entry.importPath]);
  const affected = new Set(changed);
  for (const pending = [...changed]; pending.length;) for (const dependent of dependents.get(pending.pop()!) ?? []) if (!affected.has(dependent)) { affected.add(dependent); pending.push(dependent); }
  // An import path is written into a shell command; one with other characters is not run, and its changed files
  // (or its directory, when only a dependency reached it) are reported as untested instead.
  for (const importPath of [...affected].filter((candidate) => !SAFE_IMPORT_PATH.test(candidate))) {
    affected.delete(importPath);
    untested.push(...(filesOf.get(importPath) ?? [byPath.get(importPath)!.dir]));
  }
  if (!affected.size) return { commands: [], untested };
  const marker = config.integration_marker ?? DEFAULT_MARKER;
  // `always` names a package by import path or by directory (./store).
  const always = (config.always ?? []).map((name) => byPath.get(name)?.importPath ?? byDir.get(name.replace(/^\.\//, "").replace(/\/+$/, "") || ".")?.importPath ?? name);
  const integrated = new Set([...[...affected].filter((importPath) => hasMarker(repo, byPath.get(importPath)!.dir, marker)), ...always.filter((name) => SAFE_IMPORT_PATH.test(name))]);
  untested.push(...(config.always ?? []).filter((_, index) => !SAFE_IMPORT_PATH.test(always[index])));
  const render = (template: string, packages: Iterable<string>): string => template.replaceAll("{packages}", [...packages].sort().join(" "));
  return { commands: [render(config.unit ?? DEFAULT_UNIT, affected), ...(integrated.size ? [render(integration, integrated)] : [])], untested };
}
