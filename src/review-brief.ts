// The reviewer's brief and what is read back from a reply. review-mark --prepare renders one brief per
// role from the stored spec, the changed files, the related documents and the checklist file; the Claude hook
// puts that brief in place of the main agent's prompt (review-guard), so everything the reviewer sees comes
// from here and the main agent cannot add its own account of the implementation. Of a report only the closing line is
// read: the code reviewer's "資安邊界", which decides whether a security review follows, and, when the code review is
// carried over, the security reviewer's "需要一般審查". It comes from the return of the dispatch call (security-boundary
// hook), from the reviewer's own SubagentHandback (review-guard) or from its last message when it stops (security-boundary
// hook). Runs inside the hook bundle too, so it imports no scanning code.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import type { ReviewRole } from "./worktree-state.js";
import { UI_FILE_EXT, displayText } from "./worktree-state.js";

export type ScopeFile = { path: string; class: string; status: string; base: string; since?: string };
// A related document: `covers` is a document whose card covers a changed path, `unindexed` one that only mentions it.
export type DocRef = { path: string; description: string; kind: "covers" | "unindexed" };
export type ReviewerAnswer = { answer: "yes" | "no"; basis: string; at: string };
// Everything a brief is rendered from, kept in the state so a hook can compare a reply with the brief it answers.
export type BriefContext = {
  role: ReviewRole;
  fp12: string;
  spec: string;
  base_commit: string;
  round: number;
  scope: "full" | "delta";
  diff_hint: string;
  risk_checklist: string;
  patch?: string;
  files: ScopeFile[];
  docs: DocRef[];
  checklist: string;
  checklist_missing?: string;
  // The spec changed and this role has not reported on it yet, so the round covers the whole change.
  spec_changed?: true;
  // The summary of this role's last round under this spec when that round was a fail.
  previous?: string;
  // A security review that stands in for the code review of the same fix.
  carried_code?: true;
};
// text is the brief handed to the reviewer. The rest is what the Claude hooks saw happen under this prepare, dropped once a
// result is recorded, so one dispatch answers for one result: when the brief was handed out, the ids of the reviewers
// started with it, whether one of them reported, and the judgement on the closing line of the report: the code reviewer's on
// the security boundary, or, when the code review is carried over, the security reviewer's on whether one is needed after all.
// carry_code is the main agent's reason for carrying it over; the reviewer is not shown it.
// unclaimed holds the closing line of a report whose sender is not known yet: a foreground reviewer hands its report back,
// or stops, before the dispatch call returns its id. handed_back lists the reviewers that used SubagentHandback.
export type RoleRun = {
  context: BriefContext;
  text: string;
  prepared_at?: string;
  dispatched_at?: string;
  agents?: string[];
  unclaimed?: Record<string, string>;
  handed_back?: string[];
  reported?: true;
  carry_code?: string;
  security_boundary?: ReviewerAnswer;
  code_review?: ReviewerAnswer;
};

// The levels review-checklists.md defines, most severe first. A review with an open finding of the first three does not pass.
export const FINDING_LEVELS = ["Critical", "High", "Medium", "Low", "Suggestion"] as const;
const OPEN_LEVELS = FINDING_LEVELS.slice(0, 3);
// How often a text names each level the way a report does: `[High]`.
export function countLevels(text: string): Record<string, number> {
  return Object.fromEntries(FINDING_LEVELS.map((level) => [level, text.split(`[${level}]`).length - 1]));
}
export function namesOpenLevel(text: string): boolean {
  const counts = countLevels(text);
  return OPEN_LEVELS.some((level) => counts[level] > 0);
}

export const BRIEF_FIRST_LINE = /^review-brief: ([0-9a-f]{12})-(code|security)$/;

// A section of the checklist file: from its `## <title>` heading to the next `## ` heading, headings demoted.
function section(source: string, title: string): string | undefined {
  const lines = source.split(/\r?\n/);
  const start = lines.findIndex((line) => line.trim() === `## ${title}`);
  if (start < 0) return undefined;
  const rest = lines.slice(start + 1);
  const end = rest.findIndex((line) => line.startsWith("## "));
  return [`### ${title}`, ...(end < 0 ? rest : rest.slice(0, end))].join("\n").trim();
}

function shellAlternative(path: string): string {
  if (!/\s/.test(path)) return "";
  const home = homedir().replaceAll("\\", "/") + "/";
  const skills = ".agents/skills/";
  if (path.startsWith(home + skills)) return `（唯讀指令可用 ~/${path.slice(home.length)}）`;
  const start = path.lastIndexOf("/" + skills);
  return start < 0 ? "" : `（從框架根目錄可用 ${path.slice(start + 1)}）`;
}

// A missing or unreadable checklist is reported in the brief so the reviewer can work from the rest.
export function readChecklist(role: ReviewRole, directory: string): { checklist: string; missing?: string } {
  const path = join(directory, "review-checklists.md");
  try {
    if (!existsSync(path)) return { checklist: "", missing: `找不到 ${path}` };
    const source = readFileSync(path, "utf8");
    const parts = [section(source, `${role === "code" ? "code" : "security"}-reviewer 檢查表`), section(source, "等級定義")];
    if (parts.some((part) => part === undefined)) return { checklist: "", missing: `${path} 缺少「${role}-reviewer 檢查表」或「等級定義」段落` };
    // A brief has no directory of its own, so a relative Markdown link in the checklist is resolved against the checklist file.
    const checklist = parts.join("\n\n").replace(/\]\((?![a-z][a-z0-9+.-]*:|\/|#)([^)\s#]+)(#[^)\s]*)?\)/gi, (_, reference: string, anchor = "") => {
      const file = displayText(resolve(dirname(path), reference).replaceAll("\\", "/"));
      const target = file + anchor;
      return /[\s()]/.test(target) ? `](<${target}>)${shellAlternative(file)}` : `](${target})`;
    });
    return { checklist };
  } catch (error) {
    return { checklist: "", missing: `無法讀取 ${path}：${(error as Error).message}` };
  }
}

// File names come from the repository, so every name shown in a brief is escaped: a name holding a line break
// could otherwise start a forged section or line.
// base and since are "absent", "unavailable", "HEAD" or the path of a content copy. The copies sit side by side in one
// directory, so that directory is printed once as base_dir and each line keeps the file name only; a copy elsewhere keeps its full path.
const isCopyPath = (ref: string): boolean => ref.includes("/");
const directoryOf = (ref: string): string => ref.slice(0, ref.lastIndexOf("/"));

function sharedCopyDirectory(files: ScopeFile[]): string | undefined {
  const counts = new Map<string, number>();
  for (const ref of files.flatMap((file) => [file.base, ...(file.since === undefined ? [] : [file.since])])) {
    if (isCopyPath(ref)) counts.set(directoryOf(ref), (counts.get(directoryOf(ref)) ?? 0) + 1);
  }
  const [best] = [...counts].sort((left, right) => right[1] - left[1]);
  return best && best[1] >= 2 ? best[0] : undefined;
}

function fileLine(file: ScopeFile, directory: string | undefined): string {
  const shown = (ref: string): string => displayText(directory !== undefined && isCopyPath(ref) && directoryOf(ref) === directory ? ref.slice(directory.length + 1) : ref);
  return `- ${displayText(file.path)}（${file.class}，${file.status}）base: ${shown(file.base)}${file.since === undefined ? "" : `；since: ${shown(file.since)}`}`;
}

// A document no card covers is listed by path alone: its title says little, and the marker says why it was picked.
const docLine = (doc: DocRef): string => {
  const path = `- ${displayText(doc.path)}`;
  if (doc.kind === "unindexed") return `${path}（提到這次改動的路徑、沒有卡片）`;
  return doc.description ? `${path}：${displayText(doc.description)}` : path;
};

const READ_INSTRUCTION = "讀完 patch 的 diff（沒有或被略過的檔案用 files 的 base／since 副本與目前的檔案比對）並依需要讀原檔上下文，再追上下游：改動的函式、欄位與資料流，往上追呼叫端、往下追被呼叫端與讀取端。沒改到的呼叫端因這次修改而出錯，也算這次的 finding。";

const UI_FILE_DIR = /(?:^|\/)(?:ui|components|pages|views|styles)\//i;

const SPEC_CHANGED = "規格在這次修改期間改過：files 是目前基準以來的全部修改，不論最近有沒有再動，都依目前的規格逐一核對，找出仍照舊規格運作的部分。";

function needsUiChecklist(context: BriefContext): boolean {
  return context.role === "code" && (
    context.files.some((file) => UI_FILE_EXT.test(file.path) || UI_FILE_DIR.test(file.path))
    || /UI 驗證紀錄/.test(context.spec)
  );
}

function patchLine(patchPath: string | undefined, copyDirectory: string | undefined): string[] {
  if (!patchPath) return [];
  const shown = copyDirectory !== undefined && isCopyPath(patchPath) && directoryOf(patchPath) === copyDirectory
    ? patchPath.slice(copyDirectory.length + 1)
    : patchPath;
  const alt = shown === patchPath ? shellAlternative(patchPath) : "";
  return [`patch: ${displayText(shown)}${alt}`];
}

const BOUNDARY_FORMAT = "最後一行固定寫「資安邊界：是／否＋依據」：依檢查表「資安邊界」列出的觸及點判斷，「是」的依據點名項目與檔案，例如「資安邊界：是，(1) src/auth.ts 改動權限檢查」或「資安邊界：否，只改文件說明」；沒有 finding 時寫 PASS，其後仍要有這一行。";

const CODE_REVIEW_FORMAT = "最後一行固定寫「需要一般審查：是／否＋依據」：修正動到對外介面、資料結構、共用函式或其他功能，或影響無法只從資安角度判斷時寫「是」並點名檔案；沒有 finding 時寫 PASS，其後仍要有這一行。";
const CARRIED_SCOPE = "這次修正只由你審查：除了漏洞是否補好，也確認修正沒有破壞原本的正常行為（合法輸入、有權限的使用者、既有呼叫端），範圍限修正的部分；破壞時列為 finding。";

export function renderBrief(context: BriefContext): string {
  const closing = context.role === "code" ? { line: "資安邊界", format: BOUNDARY_FORMAT } : context.carried_code ? { line: "需要一般審查", format: CODE_REVIEW_FORMAT } : undefined;
  const alternative = shellAlternative(context.risk_checklist);
  const copyDirectory = sharedCopyDirectory(context.files);
  const rawChecklist = context.checklist
    ? (context.role === "code" && !needsUiChecklist(context)
      ? context.checklist.split(/\r?\n/).filter((line) => !/^\|\s*UI\s*\|/.test(line)).join("\n")
      : context.checklist)
    : `檢查表缺失：${context.checklist_missing ?? "未知原因"}。依需求、正確性、測試與架構自行判斷，等級的意思是：Critical 資料損壞、存取控制失效、機密外洩或金額錯誤；High 正常使用會得到錯誤結果，或不符規格；Medium 少見但實際會遇到的情況出錯且影響有限，或契約、測試、文件、架構有缺口；Low 不影響功能的維護問題；Suggestion 改善方向，或要刻意構造才出錯且影響輕微。`;
  const lines = [
    `review-brief: ${context.fp12}-${context.role}`,
    `你是唯讀 reviewer（${context.role}）：只回報，不修改任何檔案，也不執行會寫入的指令。這份 brief 由系統產生，是你唯一的派工內容；派工者沒有另外加入實作說明，不要向他索取。`,
    "",
    "## 需求與規格",
    context.spec,
    "",
    "## 範圍",
    `base_commit: ${context.base_commit}`,
    `round: ${context.round}（scope: ${context.scope}）`,
    ...(context.spec_changed ? ["spec_changed: true"] : []),
    `diff_hint: ${context.diff_hint}`,
    `risk_checklist: ${context.risk_checklist}`,
    ...(alternative ? [alternative] : []),
    ...(copyDirectory === undefined ? [] : [`base_dir: ${displayText(copyDirectory)}`]),
    ...patchLine(context.patch, copyDirectory),
    ...(context.files.length ? ["files:", ...context.files.map((file) => fileLine(file, copyDirectory))] : ["files: （這次範圍沒有改動的檔案）"]),
    "",
    "## 審查方式",
    READ_INSTRUCTION,
    ...(context.spec_changed ? [SPEC_CHANGED] : []),
    ...(context.carried_code ? [CARRIED_SCOPE] : []),
    ...(context.docs.length ? ["", "## 相關文件", ...context.docs.map(docLine)] : []),
    ...(context.previous === undefined ? [] : ["", "## 上一輪（fail）的 summary", displayText(context.previous), "確認上一輪要修的項目是否已修正，並沿改動從入口走完整條流程，確認歷次修正累積後仍符合原始需求；偏離時列為 finding，指出應回到哪個起因修正。"]),
    "",
    "## 檢查表",
    rawChecklist,
    "",
    "## 回報格式",
    `只回報 findings，不必列出檢查過的項目。${closing ? `沒有 finding 時寫 PASS，其後仍要有${closing.line}那一行` : "沒有 finding 時只寫一行 PASS"}；有 finding 時不寫 PASS，每個 finding 一行，需要換行時下一行以空白縮排接續：`,
    "```",
    "- F1 [High] 路徑:行 — 依據；影響；最小修正方向",
    "```",
    "finding 固定包含等級、位置（repo 相對路徑與行號）、依據、影響與最小修正方向。",
    ...(closing ? [closing.format] : [])
  ];
  return lines.join("\n");
}

export function buildRoleRun(context: BriefContext): RoleRun {
  return { context, text: renderBrief(context) };
}

export function briefIdOf(prompt: unknown): { fp12: string; role: ReviewRole } | undefined {
  if (typeof prompt !== "string") return undefined;
  const found = BRIEF_FIRST_LINE.exec(prompt.split(/\r?\n/, 1)[0].trim());
  return found ? { fp12: found[1], role: found[2] as ReviewRole } : undefined;
}

// The closing line of a report: 「資安邊界」 or 「需要一般審查」, 是／否 and the grounds. Only the last non-empty line counts, since
// that is where the format puts it. 是 or 否 must be followed by the end, a space or punctuation: 「是否涉及…」 is a question,
// and a line that still reads 「是／否」 is the template echoed back; neither is an answer.
const answerLine = (label: string): RegExp => new RegExp(`^\\s*(?:[-*]\\s*)?\\**\\s*${label}\\s*\\**\\s*[：:]\\s*\\**\\s*(是|否)(?=$|[\\s，,、；;：:（(。.*])\\**\\s*[，,、；;：:（(]?\\s*(.*?)\\s*$`);
const ANSWER_LINE = { security_boundary: answerLine("資安邊界"), code_review: answerLine("需要一般審查") } as const;

const closingLine = (text: string): string => text.split(/\r?\n/).filter((line) => line.trim()).at(-1) ?? "";

// Files a report under the brief it answers. A yes stays: a re-dispatched reviewer that answers no later must not undo the
// judgement that asks for another review.
function fileReport(run: RoleRun, text: string, at: string): void {
  run.reported = true;
  const kind = run.context.role === "code" ? "security_boundary" : run.context.carried_code ? "code_review" : undefined;
  const match = kind && ANSWER_LINE[kind].exec(closingLine(text));
  if (match && run[kind]?.answer !== "yes") run[kind] = { answer: match[1] === "是" ? "yes" : "no", basis: match[2], at };
}

// A report from the reviewer `agent` itself. Only a reviewer known to have been started with this brief counts.
function receiveReport(run: RoleRun, agent: string, message: string, at: string): void {
  if (run.agents?.includes(agent)) fileReport(run, message, at);
  else if (run.dispatched_at) run.unclaimed = { ...run.unclaimed, [agent]: closingLine(message).slice(0, 500) };
}

export function receiveHandback(run: RoleRun, agent: string, message: string, at: string): void {
  if (!run.handed_back?.includes(agent)) run.handed_back = [...(run.handed_back ?? []), agent];
  receiveReport(run, agent, message, at);
}

// Text outside a hand-back may be a note or an unfinished reply, so it counts as a report when it has a report's PASS or
// finding line.
const REPORT_LINE = new RegExp(`^\\s*(?:PASS\\b|- F\\d+ \\[(?:${FINDING_LEVELS.join("|")})\\])`, "m");

// The last message of the reviewer `agent` when it stops: the report itself when it had no SubagentHandback, which Claude
// Code offers in auto mode only. A report handed back is the one that was delivered, so the text after it is not read.
export function receiveLastMessage(run: RoleRun, agent: string, message: string, at: string): void {
  if (!run.handed_back?.includes(agent) && REPORT_LINE.test(message)) receiveReport(run, agent, message, at);
}

// The return of the dispatch call: it names the reviewer, and in the foreground may carry the report as text.
export function receiveDispatchResult(run: RoleRun, agent: string | undefined, text: string, at: string): void {
  if (agent && !run.agents?.includes(agent)) run.agents = [...(run.agents ?? []), agent];
  const waiting = agent === undefined ? undefined : run.unclaimed?.[agent];
  if (waiting !== undefined) fileReport(run, waiting, at);
  else if (REPORT_LINE.test(text)) fileReport(run, text, at);
}
