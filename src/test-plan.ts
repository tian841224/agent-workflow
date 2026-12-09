// What final-check runs. The first of these that applies decides, and each is a command the project already has:
//   1. `final` in the repository's .agent-workflow.json (optional; overrides the detection)
//   2. a `check` target in the Makefile                  -> make check
//   3. a `test` script in package.json                    -> npm test
//   4. a go.mod                                           -> go test ./...
//   5. nothing found: the agent proposes a command with a reason (final-check --command ... --reason ...), which the
//      output names as the agent's own so the final report can say so.
// Narrowing the run to what changed is left to the language tools (the Go test cache, `vitest related` and the like): a
// declared `final` may name the changed files or their directories with {changed_files} and {changed_dirs}. The detected
// commands can be slower than that, and a go.mod project does not run build-tagged integration tests; a declared
// `final` replaces them.
//
// Trust boundary: the declared commands come from a file inside the repository and run with the user's rights, so a
// repository someone else wrote can run anything through final-check. The whole plan is printed before the first
// command (see worktree-commands.ts), and `env` cannot redirect what commands load.
import { existsSync, readFileSync } from "node:fs";
import { join, posix } from "node:path";

export const CONFIG_FILE = ".agent-workflow.json";

export type ProjectConfig = {
  final?: string[];
  env?: Record<string, string>;
};
export type FinalSource = "config" | "Makefile" | "package.json" | "go.mod" | "agent";
export type Detected = { source: Exclude<FinalSource, "agent">; commands: string[] };
export type PlanFile = { path: string; status: string };
export type TestPlan = { commands: string[]; skipped: { command: string; reason: string }[]; ci_only_files: string[]; note?: string };

const EXAMPLE = '{"final": ["npm test"]}';
// Variables that change which program, library, module or configuration every later command loads or how git and
// the toolchains behave. A command that needs one writes it in its own command line, where the plan shows it.
const FORBIDDEN_ENV = /^(?:PATH|PATHEXT|COMSPEC|NODE_OPTIONS|NODE_PATH|BASH_ENV|ENV|GOFLAGS|GOROOT|GOTOOLCHAIN|PYTHONPATH|RUBYOPT|PERL5OPT|JAVA_TOOL_OPTIONS|LD_.*|DYLD_.*|GIT_.*)$/i;

const isStringList = (value: unknown): value is string[] => Array.isArray(value) && value.length > 0 && value.every((item) => typeof item === "string" && item.trim() !== "");

// A malformed file is refused with the field named: a typo silently ignored would turn the declared
// final check into a detected one.
export function loadConfig(repo: string): { config: ProjectConfig } | { error: string } {
  const file = join(repo, CONFIG_FILE);
  if (!existsSync(file)) return { config: {} };
  let raw: unknown;
  try { raw = JSON.parse(readFileSync(file, "utf8").replace(/^\uFEFF/, "")); }
  catch (error) { return { error: `${CONFIG_FILE} 不是合法的 JSON：${(error as Error).message}` }; }
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return { error: `${CONFIG_FILE} 必須是 JSON 物件，例如 ${EXAMPLE}` };
  const input = raw as Record<string, unknown>;
  const unknown = Object.keys(input).filter((key) => !["final", "env"].includes(key));
  if (unknown.length) return { error: `${CONFIG_FILE} 有不認得的欄位：${unknown.join("、")}；可用的欄位是 final、env` };
  const config: ProjectConfig = {};
  if (input.final !== undefined) {
    const list = typeof input.final === "string" ? [input.final] : input.final;
    if (!isStringList(list)) return { error: `${CONFIG_FILE} 的 final 必須是非空字串，或是至少一個非空字串的陣列` };
    config.final = list;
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
const isCiFile = (path: string): boolean => CI_PATHS.some((pattern) => pattern.test(path.toLowerCase()));

// `npm init` writes this placeholder, which fails by design; it is not a project's test.
const NPM_PLACEHOLDER = /no test specified/i;
const CHECK_TARGET = /^check[ \t]*::?(?!=)/m;

function readOrUndefined(path: string): string | undefined {
  try { return readFileSync(path, "utf8"); } catch { return undefined; }
}

export function detectFinal(repo: string, config: ProjectConfig): Detected | undefined {
  if (config.final) return { source: "config", commands: config.final };
  const makefile = readOrUndefined(join(repo, "Makefile"));
  if (makefile !== undefined && CHECK_TARGET.test(makefile)) return { source: "Makefile", commands: ["make check"] };
  const manifest = readOrUndefined(join(repo, "package.json"));
  if (manifest !== undefined) {
    try {
      const test = (JSON.parse(manifest) as { scripts?: { test?: unknown } }).scripts?.test;
      if (typeof test === "string" && test.trim() && !NPM_PLACEHOLDER.test(test)) return { source: "package.json", commands: ["npm test"] };
    } catch { /* an unreadable package.json names no script */ }
  }
  if (existsSync(join(repo, "go.mod"))) return { source: "go.mod", commands: ["go test ./..."] };
  return undefined;
}

// For review-mark --prepare to say before the work is done what final-check will need: nothing when a final is found;
// otherwise that the agent has to propose one, or why the config that exists cannot be used.
export function configNote(repo: string): string | undefined {
  const loaded = loadConfig(repo);
  if ("error" in loaded) return `final-check 讀不了設定：${loaded.error}`;
  if (detectFinal(repo, loaded.config)) return undefined;
  return `final-check 找不到要執行的指令：沒有 ${CONFIG_FILE} 的 final、Makefile 的 check 目標、package.json 的 test 腳本或 go.mod。review 通過後用 final-check --command "<指令>" --reason "<理由>" 提出（輸出會標明這是 agent 提出的指令，結束回報要寫明），或在 repo 根目錄建立 ${CONFIG_FILE}，例如 ${EXAMPLE}`;
}

// One path as a single shell word for the platform shell final-check uses (cmd.exe on Windows, sh elsewhere), or
// undefined when it cannot be quoted safely there (cmd.exe expands %name% even inside double quotes).
function shellQuote(path: string): string | undefined {
  const word = path.startsWith("-") ? `./${path}` : path;
  if (/^[A-Za-z0-9_@+=,./-]+$/.test(word)) return word;
  if (process.platform === "win32") return /["%\r\n]/.test(word) ? undefined : `"${word}"`;
  return `'${word.replaceAll("'", "'\\''")}'`;
}

const dirOf = (path: string): string => posix.dirname(path);

// {changed_files} and {changed_dirs} become the code files this change added or modified, or their directories, as paths
// relative to the repository root, quoted for the shell. A deleted file is no argument a tool can open, so it is left
// out. A command that names one of them while there is nothing to name is skipped and listed with the reason.
export function buildPlan(files: PlanFile[], commands: string[]): TestPlan {
  const paths = files.map((file) => file.path);
  const present = files.filter((file) => file.status !== "deleted").map((file) => file.path.replaceAll("\\", "/")).sort();
  const quoted = present.map((path) => [path, shellQuote(path)] as const);
  const unquotable = quoted.filter(([, word]) => word === undefined).map(([path]) => path);
  const fileWords = quoted.flatMap(([, word]) => word === undefined ? [] : [word]);
  const dirWords = [...new Set(quoted.flatMap(([path, word]) => word === undefined ? [] : [dirOf(path)]))].sort().map((dir) => shellQuote(dir)).filter((word): word is string => word !== undefined);
  const planned: string[] = [];
  const skipped: { command: string; reason: string }[] = [];
  for (const command of commands) {
    const wantsFiles = command.includes("{changed_files}");
    const wantsDirs = command.includes("{changed_dirs}");
    if ((wantsFiles && !fileWords.length) || (wantsDirs && !dirWords.length)) {
      skipped.push({ command, reason: unquotable.length ? `沒有可以安全加引號的改動檔案（無法加引號：${unquotable.join("、")}）` : "這次沒有新增或修改的程式檔，沒有東西可以代入" });
      continue;
    }
    // One pass with a function replacer: a substituted file name is never scanned again for the other template, and "$&" in a name stays literal.
    planned.push(command.replace(/\{changed_(files|dirs)\}/g, (_match, kind: string) => (kind === "files" ? fileWords : dirWords).join(" ")));
  }
  const ci = paths.filter(isCiFile).sort();
  return { commands: planned, skipped, ci_only_files: ci, ...(planned.length ? {} : { note: `沒有需要執行的測試${skipped.length ? "：宣告的指令都因為沒有可代入的改動檔而略過，見 skipped" : ""}` }) };
}
