// The check items of a review round, found by text matching, not by a language server:
//   H  every changed block of every code file (current line range; baseline range for a deletion)
//   U  upstream: files this change does not edit that mention a name it touched (declared on a changed line,
//      or the nearest declaration above one); a file the change edits is already read through its own H items
//   D  downstream: names called on changed lines whose declaration sits in a file the change does not touch
// Declarations are recognised by line patterns (Go `func`/`type`; JS and TS `function`, `class`, `export
// const|let|var|type|interface|enum`, class methods), and references by whole-word `git grep`. This misses what
// the patterns do not describe (multi-line signatures, arrow functions that are not exported, dynamic calls,
// reflection) and matches by name alone, so an unrelated function with the same name is a false hit. The items
// are where a reviewer starts, not a call graph; the brief says so. U and D are capped at ITEM_LIMIT each.
import { existsSync, readFileSync, statSync } from "node:fs";
import { posix } from "node:path";
import { git } from "./core.js";
import type { ReviewItem, ScopeFile } from "./review-brief.js";
import { classify, displayText } from "./worktree-state.js";

export const ITEM_LIMIT = 40;
const NAME_LIMIT = 120;
const LINES_LISTED = 10;
const READ_LIMIT_BYTES = 8 * 1024 * 1024;
const JS_EXTENSIONS = new Set([".js", ".jsx", ".mjs", ".cjs", ".ts", ".tsx", ".mts", ".cts"]);
// Files whose text is not source code: their blocks are items, but no declaration or call is read from them.
const PROSE_EXTENSIONS = new Set([".md", ".mdx", ".txt", ".rst", ".adoc", ".json", ".jsonc", ".yml", ".yaml", ".toml", ".ini", ".lock", ".html", ".css", ".svg", ".csv", ".xml"]);

const GO_DECLARATIONS = [/^func\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)\s*[([]/, /^type\s+([A-Za-z_]\w*)/];
const JS_DECLARATIONS = [
  /^\s*(?:export\s+)?(?:default\s+)?(?:async\s+)?function\s*\*?\s*([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:export\s+)?(?:declare\s+)?(?:type|interface|enum)\s+([A-Za-z_$][\w$]*)/,
  /^\s*export\s+(?:declare\s+)?(?:const|let|var)\s+([A-Za-z_$][\w$]*)/,
  /^\s*(?:(?:public|private|protected|static|async|override|get|set)\s+)*([A-Za-z_$][\w$]*)\s*(?:<[^>]*>)?\([^)]*\)\s*(?::\s*[^={;]+)?\{\s*$/
];

// Language keywords, and built-in or ubiquitous names, whose call sites and declarations say nothing about the
// change. Names shorter than three characters are dropped as well.
const COMMON_NAMES = new Set((
  "if else for while switch case return function class new typeof instanceof void delete catch try finally do await async yield throw import export from as in of with let const var super this default break continue " +
  "func type struct interface map chan go defer select range package make len cap append copy panic recover print println require constructor main init test describe it expect " +
  "Array Object String Number Boolean Date Map Set WeakMap Promise Error JSON Math Symbol RegExp Buffer Proxy Reflect parseInt parseFloat isNaN isFinite console log warn info debug " +
  "push pop shift unshift slice splice filter reduce forEach find findIndex some every includes indexOf join split replace trim keys values entries assign freeze from isArray stringify parse " +
  "then catch finally toString valueOf hasOwnProperty call apply bind get set has add clear next resolve reject all race fmt Println Printf Sprintf Errorf Sprint Fprintf Fatal Fatalf Errorf New Is As Wrap"
).split(/\s+/));

function declarationName(line: string, path: string): string | undefined {
  const extension = posix.extname(path).toLowerCase();
  const patterns = extension === ".go" ? GO_DECLARATIONS : JS_EXTENSIONS.has(extension) ? JS_DECLARATIONS : [...GO_DECLARATIONS, ...JS_DECLARATIONS];
  for (const pattern of patterns) {
    const name = pattern.exec(line)?.[1];
    if (name && !COMMON_NAMES.has(name)) return name;
  }
  return undefined;
}

const usable = (name: string): boolean => name.length >= 3 && !COMMON_NAMES.has(name);
const wordPattern = (name: string): RegExp => new RegExp(`(?<![\\w$])${name.replaceAll("$", "\\$")}(?![\\w$])`);

type Hunk = { baseStart: number; baseCount: number; start: number; count: number };

// `git diff --no-index -U0`: the line ranges of both sides. A one-sided empty file stands for an absent one.
function hunksBetween(repo: string, before: string, after: string): Hunk[] | undefined {
  const result = git(repo, ["diff", "--no-index", "--no-color", "--no-ext-diff", "-U0", "--", before, after]);
  if (result.status > 1) return undefined;
  const hunks: Hunk[] = [];
  for (const line of result.stdout.split("\n")) {
    const found = /^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/.exec(line);
    if (found) hunks.push({ baseStart: Number(found[1]), baseCount: found[2] === undefined ? 1 : Number(found[2]), start: Number(found[3]), count: found[4] === undefined ? 1 : Number(found[4]) });
  }
  return hunks;
}

function readLines(path: string): string[] | undefined {
  try {
    if (statSync(path).size > READ_LIMIT_BYTES) return undefined;
    const text = readFileSync(path, "utf8");
    return text.includes("\0") ? undefined : text.split("\n");
  } catch { return undefined; }
}

// Declared names on lines [from, to] (1-based) plus the nearest declaration above `from`.
function namesAround(lines: string[], from: number, to: number, path: string): string[] {
  const names = new Set<string>();
  for (let number = from; number <= Math.min(to, lines.length); number += 1) {
    const name = declarationName(lines[number - 1], path);
    if (name) names.add(name);
  }
  for (let number = from - 1; number >= 1; number -= 1) {
    const name = declarationName(lines[number - 1], path);
    if (name) { names.add(name); break; }
  }
  return [...names];
}

// Called names on a changed line, strings and trailing comments dropped.
function calledNames(line: string, path: string): string[] {
  const code = line.replace(/\/\/.*$/, "").replace(/"(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`/g, "\"\"");
  const declared = declarationName(line, path);
  return [...code.matchAll(/([A-Za-z_$][\w$]*)\s*\(/g)].map((match) => match[1]).filter((name) => usable(name) && name !== declared);
}

type Hit = { path: string; line: number; text: string };

// Whole-word fixed-string matches of the names in the repository's tracked and untracked files, one git call
// per chunk of names.
function grepNames(repo: string, names: string[]): Hit[] {
  const hits: Hit[] = [];
  for (let index = 0; index < names.length; index += 40) {
    const chunk = names.slice(index, index + 40);
    const result = git(repo, ["grep", "-z", "-n", "-w", "-F", "-I", "--untracked", "--exclude-standard", "--no-color", ...chunk.flatMap((name) => ["-e", name]), "--"]);
    if (result.status > 1) continue;
    for (const entry of result.stdout.split("\n")) {
      const found = /^([^\0]*)\0(\d+)\0([\s\S]*)$/.exec(entry);
      if (found) hits.push({ path: found[1], line: Number(found[2]), text: found[3].slice(0, 400) });
    }
  }
  return hits;
}

type Changed = { file: ScopeFile; before: string[] | undefined; after: string[]; hunks: Hunk[] };

export function collectItems(repo: string, files: ScopeFile[]): { items: ReviewItem[]; truncated: { upstream: number; downstream: number } } {
  const blocks: ReviewItem[] = [];
  const changed: Changed[] = [];
  let heads = 0;
  // File names come from the repository, so every detail is escaped before it can reach a brief.
  const head = (path: string, detail: string): void => { heads += 1; blocks.push({ id: `H${heads}`, kind: "H", path, detail: displayText(detail) }); };
  for (const file of files.filter((entry) => entry.class === "code")) {
    const beforePath = file.since ?? file.base;
    const current = `${repo}/${file.path}`;
    const present = existsSync(current);
    if (beforePath === "unavailable" || beforePath === "HEAD") { head(file.path, `${file.path}（整檔：基準內容取不到，列為一個區塊）`); continue; }
    const hunks = hunksBetween(repo, beforePath === "absent" ? "/dev/null" : beforePath, present ? current : "/dev/null");
    if (!hunks?.length) { head(file.path, `${file.path}（整檔：無法逐行比對，可能是二進位檔或比對失敗）`); continue; }
    for (const hunk of hunks) {
      if (hunk.count > 0) head(file.path, `${file.path}:${hunk.start}-${hunk.start + hunk.count - 1}（改動區塊）`);
      else head(file.path, `${file.path}（刪除區塊，基準第 ${hunk.baseStart}-${hunk.baseStart + hunk.baseCount - 1} 行；目前檔案第 ${hunk.start} 行之後）`);
    }
    if (PROSE_EXTENSIONS.has(posix.extname(file.path).toLowerCase())) continue;
    changed.push({ file, before: beforePath === "absent" ? [] : readLines(beforePath), after: present ? readLines(current) ?? [] : [], hunks });
  }

  const touched = new Map<string, Set<string>>();
  const calls = new Map<string, Set<string>>();
  for (const { file, before, after, hunks } of changed) {
    for (const hunk of hunks) {
      const names = hunk.count > 0 ? namesAround(after, hunk.start, hunk.start + hunk.count - 1, file.path) : before ? namesAround(before, hunk.baseStart, hunk.baseStart + hunk.baseCount - 1, file.path) : [];
      for (const name of names) if (usable(name)) (touched.get(name) ?? touched.set(name, new Set()).get(name)!).add(file.path);
      for (let number = hunk.start; hunk.count > 0 && number < hunk.start + hunk.count; number += 1) {
        for (const name of calledNames(after[number - 1] ?? "", file.path)) (calls.get(name) ?? calls.set(name, new Set()).get(name)!).add(file.path);
      }
    }
  }

  const edited = new Set(changed.map((entry) => entry.file.path));
  const lookedUp = [...new Set([...touched.keys(), ...calls.keys()])];
  const skippedNames = Math.max(0, lookedUp.length - NAME_LIMIT);
  const hits = lookedUp.length ? grepNames(repo, lookedUp.slice(0, NAME_LIMIT)) : [];

  const upstream = new Map<string, { lines: number[]; names: Set<string> }>();
  for (const name of touched.keys()) {
    const pattern = wordPattern(name);
    for (const hit of hits) {
      if (!pattern.test(hit.text) || declarationName(hit.text, hit.path) === name) continue;
      if (classify(repo, hit.path) !== "code" || PROSE_EXTENSIONS.has(posix.extname(hit.path).toLowerCase())) continue;
      if (edited.has(hit.path)) continue;
      const entry = upstream.get(hit.path) ?? upstream.set(hit.path, { lines: [], names: new Set() }).get(hit.path)!;
      if (!entry.lines.includes(hit.line)) entry.lines.push(hit.line);
      entry.names.add(name);
    }
  }
  const upstreamItems = [...upstream].sort(([left], [right]) => left.localeCompare(right)).map(([path, entry], index): ReviewItem => {
    const lines = entry.lines.sort((left, right) => left - right);
    return { id: `U${index + 1}`, kind: "U", path, detail: displayText(`${path}（上游：引用 ${[...entry.names].join("、")}，行 ${lines.slice(0, LINES_LISTED).join("、")}${lines.length > LINES_LISTED ? ` 等 ${lines.length} 處` : ""}）`) };
  });

  const downstreamItems: ReviewItem[] = [];
  for (const [name, callers] of calls) {
    const pattern = wordPattern(name);
    const declared = hits.filter((hit) => pattern.test(hit.text) && declarationName(hit.text, hit.path) === name && !callers.has(hit.path) && classify(repo, hit.path) === "code");
    if (!declared.length) continue;
    const places = declared.slice(0, 3).map((hit) => `${hit.path}:${hit.line}`);
    downstreamItems.push({ id: `D${downstreamItems.length + 1}`, kind: "D", path: declared[0].path, detail: displayText(`${places.join("、")}（下游：${name}，由 ${[...callers].join("、")} 的改動行呼叫${declared.length > 3 ? `，另有 ${declared.length - 3} 處同名宣告` : ""}）`) });
  }

  return {
    items: [...blocks, ...upstreamItems.slice(0, ITEM_LIMIT), ...downstreamItems.slice(0, ITEM_LIMIT)],
    truncated: { upstream: Math.max(0, upstreamItems.length - ITEM_LIMIT) + skippedNames, downstream: Math.max(0, downstreamItems.length - ITEM_LIMIT) }
  };
}
