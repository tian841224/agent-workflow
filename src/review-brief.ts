// The reviewer's brief and the bookkeeping around it. review-mark --prepare builds one or more briefs per
// role from the stored spec, the check items (review-scope.ts), the checklist file and the report format; the
// Claude hooks put a brief in place of the main agent's prompt (review-guard) and file the reply under it
// (review-capture); review-mark --result accepts a pass only when every item was reported and every finding
// has a disposition. Everything the reviewer sees comes from here, so the main agent cannot add its own
// account of the implementation. Runs inside the hook bundle too, so it imports no scanning code.
import { existsSync, readFileSync } from "node:fs";
import type { ReviewRole } from "./worktree-state.js";
import { displayText, reviewChecklistsPath } from "./worktree-state.js";

export type ReviewItem = { id: string; kind: "H" | "U" | "D"; path: string; detail: string };
export type ReviewLevel = "P1" | "P2" | "P3";
export type ReviewFinding = { id: string; level: ReviewLevel; text: string; declined?: string };
// source: "hook" is a reply the PostToolUse hook filed under a brief it had dispatched; "report" is a text the main
// agent handed over with --report, which nothing proves a reviewer wrote. problems lists what the report format
// requires and the text did not do; such a report covers nothing and its findings are not counted.
export type ReportSource = "hook" | "report";
export type ReviewReport = { part: string; covered: Record<string, string>; findings: ReviewFinding[]; at: string; source?: ReportSource; problems?: string[] };
export type ScopeFile = { path: string; class: string; status: string; base: string; since?: string };
// Everything a brief is rendered from, kept in the state so a hook can render a supplement without the repository.
export type BriefContext = {
  role: ReviewRole;
  fp12: string;
  spec: string;
  base_commit: string;
  round: number;
  scope: "full" | "delta";
  diff_hint: string;
  risk_checklist: string;
  files: ScopeFile[];
  checklist: string;
  checklist_missing?: string;
  doc_lookup?: unknown;
  removed_mentions?: unknown;
  previous: ReviewFinding[];
  truncated: { upstream: number; downstream: number };
};
export type RoleRun = {
  context: BriefContext;
  items: ReviewItem[];
  parts: { id: string; items: string[]; text: string }[];
  // Brief ids already handed to a reviewer, supplements included.
  dispatched: string[];
  // The text of every supplement ("missing") brief handed out: its items depend on what was reported at the
  // time, so a reply can only be matched against what was actually sent.
  supplements?: string[];
  reports: ReviewReport[];
};

export const PART_LIMIT = 60;
export const BRIEF_FIRST_LINE = /^review-brief: ([0-9a-f]{12})-(code|security)-(\d+\/\d+|missing)$/;

const REPORT_FORMAT = [
  "## 涵蓋",
  "- H1：已檢查，無問題",
  "- U2：已檢查，見 F1",
  "## Findings",
  "- F1 [P2] 路徑:行 — 依據；影響；最小修正方向"
].join("\n");

// A section of the checklist file: from its `## <title>` heading to the next `## ` heading, headings demoted.
function section(source: string, title: string): string | undefined {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `## ${title}`);
  if (start < 0) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return [`### ${title}`, ...(end < 0 ? rest : rest.slice(0, end))].join("\n").trim();
}

// The role's checklist and the severity levels, or the reason they are missing. A missing or unreadable file
// never stops --prepare; the brief says so and the reviewer works from the rest.
export function readChecklist(role: ReviewRole): { checklist: string; missing?: string } {
  const path = reviewChecklistsPath();
  try {
    if (!existsSync(path)) return { checklist: "", missing: `找不到 ${path}` };
    const source = readFileSync(path, "utf8");
    const parts = [section(source, `${role === "code" ? "code" : "security"}-reviewer 檢查表`), section(source, "P1～P3 定義")];
    if (parts.some((part) => part === undefined)) return { checklist: "", missing: `${path} 缺少「${role}-reviewer 檢查表」或「P1～P3 定義」段落` };
    return { checklist: parts.join("\n\n") };
  } catch (error) {
    return { checklist: "", missing: `無法讀取 ${path}：${(error as Error).message}` };
  }
}

// File names come from the repository, so every name shown in a brief is escaped: a name holding a line break
// could otherwise start a forged section or item line.
function fileLine(file: ScopeFile): string {
  return `- ${displayText(file.path)}（${file.class}，${file.status}）base: ${displayText(file.base)}${file.since === undefined ? "" : `；since: ${displayText(file.since)}`}`;
}

// `label` is "<part>/<parts>" or "missing" (a supplement for items nobody reported).
export function renderBrief(context: BriefContext, items: ReviewItem[], label: string): string {
  const paths = new Set(items.filter((item) => item.kind === "H").map((item) => item.path));
  const files = context.files.filter((file) => paths.has(file.path) || (file.class === "doc" && (label === "1" || label.startsWith("1/"))));
  const lines = [
    `review-brief: ${context.fp12}-${context.role}-${label}`,
    `你是唯讀 reviewer（${context.role}）：只回報，不修改任何檔案，也不執行會寫入的指令。這份 brief 由系統產生，是你唯一的派工內容；派工者沒有另外加入實作說明，不要向他索取。`,
    ...(label === "missing" ? ["這是補看：先前的回報沒有涵蓋下列項目，只檢查這些項目。"] : []),
    "",
    "## 需求與規格",
    context.spec,
    "",
    "## 範圍",
    `base_commit: ${context.base_commit}`,
    `round: ${context.round}（scope: ${context.scope}）`,
    `diff_hint: ${context.diff_hint}`,
    `risk_checklist: ${context.risk_checklist}`,
    ...(files.length ? ["files:", ...files.map(fileLine)] : ["files: （這一份沒有附檔案副本）"]),
    "",
    "## 檢查項目",
    ...(items.length ? items.map((item) => `- ${item.id}：${displayText(item.detail)}`) : ["（這次範圍沒有檢查項目；回報 PASS，或回報你看到的 finding）"]),
    ...(label !== "missing" && (context.truncated.upstream || context.truncated.downstream) ? [`註：上游項目另有 ${context.truncated.upstream} 項（含超過查詢上限而未查的名稱）、下游項目另有 ${context.truncated.downstream} 項因數量上限未列出；項目由文字比對產生，會漏抓也會誤抓，需要時自行追上下游。`] : []),
    ...(context.doc_lookup === undefined ? [] : ["", "## doc_lookup", JSON.stringify(context.doc_lookup)]),
    ...(context.removed_mentions === undefined ? [] : ["", "## removed_mentions", JSON.stringify(context.removed_mentions)]),
    ...(context.previous.length ? ["", "## 上一輪 findings", ...context.previous.map((finding) => `- ${finding.id} [${finding.level}] ${displayText(finding.text)}${finding.declined ? `（不修：${displayText(finding.declined)}）` : "（待修）"}`), "檢查上一輪待修的項目是否已修正、不修的理由是否成立，並沿檢查項目從入口走完整條流程，確認歷次修正累積後仍符合原始需求；偏離時列為 finding，指出應回到哪個起因修正。"] : []),
    "",
    "## 檢查表",
    context.checklist || `檢查表缺失：${context.checklist_missing ?? "未知原因"}。依需求、正確性、測試與架構自行判斷，P1～P3 的意思是：P1 結果錯誤、資料損壞、安全漏洞或不符規格；P2 特定邊界才出錯或明顯的維護風險；P3 風格與可讀性。`,
    "",
    "## 回報格式",
    "逐字遵守下列格式。每個檢查項目都要出現在「涵蓋」，不能因為 finding 多就停止檢查。系統只讀「## 涵蓋」與「## Findings」兩個段落（各到下一個二級標題為止），格式不符的回報整份退回、不計涵蓋也不計 finding，要重新回報：",
    "- 涵蓋段落：每個非空行都寫成「- <編號>：已檢查，…」。",
    "- Findings 段落：沒有 finding 時整段只寫一行 PASS；有 finding 時不寫 PASS，每個 finding 一行「- F<n> [P1|P2|P3] …」，需要換行時下一行以空白縮排接續，不用子標題、編號列表或表格。",
    "- 其他任何寫法（空的 Findings、PASS 與 finding 並存、PASS 或 finding 寫在 Findings 之外、缺少任一段落）都不收。",
    "```",
    REPORT_FORMAT,
    "```",
    "finding 固定包含等級、位置（repo 相對路徑與行號）、依據、影響與最小修正方向。"
  ];
  return lines.join("\n");
}

// Items that share a file stay together where the limit allows; a group longer than the limit is cut.
export function splitItems(items: ReviewItem[]): string[][] {
  const groups: ReviewItem[][] = [];
  for (const item of items) {
    const last = groups.at(-1);
    if (item.kind === "H" && last && last[0].kind === "H" && last[0].path === item.path) last.push(item);
    else groups.push([item]);
  }
  const parts: string[][] = [[]];
  for (const group of groups) {
    if (group.length <= PART_LIMIT && parts.at(-1)!.length + group.length > PART_LIMIT) parts.push([]);
    for (const item of group) {
      if (parts.at(-1)!.length >= PART_LIMIT) parts.push([]);
      parts.at(-1)!.push(item.id);
    }
  }
  return parts;
}

export function buildRoleRun(context: BriefContext, items: ReviewItem[]): RoleRun {
  const split = splitItems(items);
  const parts = split.map((ids, index) => {
    const label = `${index + 1}/${split.length}`;
    return { id: `${context.fp12}-${context.role}-${label}`, items: ids, text: renderBrief(context, items.filter((item) => ids.includes(item.id)), label) };
  });
  return { context, items, parts, dispatched: [], reports: [] };
}

export function briefIdOf(prompt: unknown): { fp12: string; role: ReviewRole; label: string } | undefined {
  if (typeof prompt !== "string") return undefined;
  const found = BRIEF_FIRST_LINE.exec(prompt.split(/\r?\n/, 1)[0].trim());
  return found ? { fp12: found[1], role: found[2] as ReviewRole, label: found[3] } : undefined;
}

// The report is read with a strict grammar, so a way of writing it that nobody thought of cannot pass as "no
// findings": only the two sections below are read, and anything in them that does not fit is a problem, never
// skipped.
//   ## 涵蓋     every non-blank line is `- <ID>：<text>`; the item counts when <text> starts with 已檢查
//   ## Findings either one line `PASS`, or lines that are `- F<n> [P1|P2|P3] <text>` each followed by any number of
//               indented continuation lines that belong to it
// A section runs from its `## ` heading to the next `## ` heading or the end of the text; text before the first
// heading and under other headings is not read, except that a line of just PASS outside the Findings section is a
// problem (a PASS the grammar would not count).
const FINDING_LINE = /^- (F\d+) \[(P[123])\] (\S.*)$/;
const COVERED_LINE = /^- ([HUD]\d+)[：:]\s*(.*)$/;
const LOOSE_COVERED_LINE = /^\s*(?:[-*]|\d+[.)])?\s*\**[HUD]\d+\**\s*[：:|]/;
const SECTION_HEADING = /^## (.*?)\s*$/;
const CONTINUATION_LINE = /^[ \t]+\S/;
const CHECKED = "已檢查";
export type ParsedReport = { covered: Record<string, string>; findings: ReviewFinding[]; problems: string[] };

const quote = (line: string): string => `「${displayText(line.trim()).slice(0, 80)}」`;

// Reads the report format the brief asks for. A text with no `## 涵蓋` or `## Findings` heading and no coverage-like
// line is not a report (a refusal, an error message) and parses to undefined. Any other text comes back with its
// `problems` when it breaks the grammar, and a report with problems covers nothing and counts no finding.
export function parseReport(text: string): ParsedReport | undefined {
  const lines = text.split(/\r?\n/);
  const covered: Record<string, string> = {};
  const findings: ReviewFinding[] = [];
  const problems: string[] = [];
  let section: "coverage" | "findings" | "other" | undefined;
  let coverageSections = 0; let findingsSections = 0; let sawShape = false;
  const findingBody: string[] = [];
  let findingLines = 0; let passLines = 0; let current: ReviewFinding | undefined;
  for (const line of lines) {
    const heading = SECTION_HEADING.exec(line);
    if (heading) {
      const title = heading[1];
      if (title === "涵蓋") { section = "coverage"; coverageSections += 1; sawShape = true; }
      else if (/^findings$/i.test(title)) { section = "findings"; findingsSections += 1; sawShape = true; }
      else section = "other";
      current = undefined;
      continue;
    }
    if (!sawShape && LOOSE_COVERED_LINE.test(line)) sawShape = true;
    if (!line.trim()) continue;
    if (section === "coverage") {
      const item = COVERED_LINE.exec(line);
      if (!item) { problems.push(`涵蓋段落有不符格式的行 ${quote(line)}（每行要寫成 - H1：已檢查，無問題）`); continue; }
      if (item[2].startsWith(CHECKED)) covered[item[1]] = item[2].trim();
    } else if (section === "findings") {
      findingBody.push(line);
      if (line.trimEnd() === "PASS") { passLines += 1; current = undefined; continue; }
      const finding = FINDING_LINE.exec(line);
      if (finding) {
        findingLines += 1;
        if (findings.some((entry) => entry.id === finding[1])) problems.push(`Findings 裡 ${finding[1]} 出現不只一次`);
        current = { id: finding[1], level: finding[2] as ReviewLevel, text: finding[3].trimEnd() };
        findings.push(current);
      } else if (current && CONTINUATION_LINE.test(line)) current.text = `${current.text} ${line.trim()}`;
      else problems.push(`Findings 段落有不符格式的行 ${quote(line)}（finding 的格式是 - F1 [P2] 路徑:行 — 依據；影響；最小修正方向，換行要縮排；沒有 finding 時整段只寫 PASS）`);
    } else if (line.trim() === "PASS") problems.push("PASS 出現在 ## Findings 段落之外，不算數（PASS 要單獨寫在 ## Findings 底下）");
    // A finding written anywhere else is still a finding the reviewer reported; dropping it would let a pass through.
    else if (FINDING_LINE.test(line)) problems.push(`finding 寫在 ## Findings 段落之外：${quote(line)}（所有 finding 都要寫在 ## Findings 底下）`);
  }
  if (!sawShape) return undefined;
  if (coverageSections !== 1) problems.push(coverageSections ? "有不只一個 ## 涵蓋 段落" : "沒有 ## 涵蓋 段落");
  if (findingsSections !== 1) problems.push(findingsSections ? "有不只一個 ## Findings 段落" : "沒有 ## Findings 段落（沒有 finding 時要寫 ## Findings 與單獨一行 PASS）");
  else if (!findingBody.length) problems.push("## Findings 段落是空的（沒有 finding 時要寫單獨一行 PASS）");
  else if (passLines && (findingLines || findingBody.length > 1)) problems.push("## Findings 裡 PASS 不能與其他內容並存（有 finding 就不寫 PASS，沒有 finding 時整段只寫 PASS）");
  const known = new Set(findings.map((finding) => finding.id));
  for (const [id, note] of Object.entries(covered)) for (const ref of new Set(note.match(/\bF\d+\b/g) ?? [])) if (!known.has(ref)) problems.push(`${id} 的涵蓋行引用 ${ref}，但 Findings 裡沒有 ${ref}`);
  return { covered, findings, problems };
}

// A numbered part is reported once (a later report replaces it); supplements add up.
export function storeReport(run: RoleRun, label: string, parsed: ParsedReport, at: string, source: ReportSource): void {
  const report: ReviewReport = { part: label, covered: parsed.covered, findings: parsed.findings, at, source, ...(parsed.problems.length ? { problems: parsed.problems } : {}) };
  const index = label === "missing" ? -1 : run.reports.findIndex((entry) => entry.part === label);
  if (index >= 0) run.reports[index] = report; else run.reports.push(report);
}

// Reports that broke the format cover nothing and bring no findings: the reviewer has to report again.
const accepted = (run: RoleRun): ReviewReport[] => run.reports.filter((report) => !report.problems?.length);
export const rejectedReports = (run: RoleRun): ReviewReport[] => run.reports.filter((report) => report.problems?.length);
export const reportSources = (run: RoleRun): ReportSource[] => [...new Set(accepted(run).map((report) => report.source ?? "hook"))].sort();

export function missingItems(run: RoleRun): ReviewItem[] {
  const covered = new Set(accepted(run).flatMap((report) => Object.keys(report.covered)));
  return run.items.filter((item) => !covered.has(item.id));
}

// Finding ids as the reviewer wrote them, qualified with the part (`F1@2`) when two reports used the same one,
// so --decline can name each finding exactly once.
export function findingsOf(run: RoleRun): ReviewFinding[] {
  const entries = accepted(run).flatMap((report) => report.findings.map((finding) => ({ finding, part: report.part.split("/")[0] === "missing" ? "m" : report.part.split("/")[0] })));
  const used = new Set<string>();
  return entries.map(({ finding, part }) => {
    const plain = entries.filter((entry) => entry.finding.id === finding.id).length === 1;
    let id = plain ? finding.id : `${finding.id}@${part}`;
    for (let copy = 2; used.has(id); copy += 1) id = `${finding.id}@${part}#${copy}`;
    used.add(id);
    return { ...finding, id };
  });
}

// The brief for the next reviewer of this role: the next part nobody was given, else a supplement for the items
// still unreported. undefined when everything is reported.
export function nextBrief(run: RoleRun): { id: string; text: string } | undefined {
  const next = run.parts.find((part) => !run.dispatched.includes(part.id));
  if (next) return { id: next.id, text: next.text };
  const missing = missingItems(run);
  if (!missing.length) return undefined;
  return { id: `${run.context.fp12}-${run.context.role}-missing`, text: renderBrief(run.context, missing, "missing") };
}

// Records that a brief went out. A supplement's text is kept, because the items it lists depend on the reports
// at that moment.
export function recordDispatch(run: RoleRun, brief: { id: string; text: string }): void {
  run.dispatched.push(brief.id);
  if (brief.id.endsWith("-missing")) (run.supplements ??= []).push(brief.text);
}

// A reply is filed only when the prompt it answers is, word for word, a brief this run's dispatch hook handed
// out: a stored part that was dispatched, or a supplement that was dispatched. A prompt the main agent wrote or
// edited, or a brief copied from --prepare that never went through the hook, is not.
export function dispatchedLabel(run: RoleRun, prompt: unknown): string | undefined {
  if (typeof prompt !== "string") return undefined;
  const part = run.parts.find((entry) => entry.text === prompt);
  if (part) return run.dispatched.includes(part.id) ? part.id.slice(part.id.lastIndexOf("-") + 1) : undefined;
  return (run.supplements ?? []).includes(prompt) ? "missing" : undefined;
}
