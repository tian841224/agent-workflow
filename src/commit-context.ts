// Match requests for writing guidance separately from mentions. Neither grants permission to run Git.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { commitMarkerPath, hookSessionId, isSubagentNotification, JsonObject, output } from "./core.js";

// Uppercase abbreviations avoid matching "Mr." and lowercase "pr" in prose.
const MENTION = /\b(?:commits?|push|rebase|squash|reword|pull request|merge request)\b|提交|推送|推上去|改寫歷史/i;
const REMOTE_PUSH = /推[^，。；！？,;!?\n]{0,80}(?:到|上)\s*(?:遠端|remote|origin|github|gitlab)/i;
const PR_OR_MR = /\b(?:PR|MR)s?\b/;
const WRITE_PR = /^(?:開|建立|發起|撰寫|寫|更新|修改|編輯|草擬|open|create|write|draft|update|edit)\s*(?:一個|(?:an?|the)\s+)?(?:PR|MR|pull request|merge request)\b/i;
const WRITE_COMMIT = /^(?:撰寫|寫|拆分|規劃|write|draft|split)\s*(?:a\s+)?commits?\b/i;
const COMMIT_OR_PUSH = /^(?:(?:git\s+)?(?:commit|push)\b|提交|推送)\s*(?:$|這(?:次|個|段)|變更|修改|分支|到|吧|一次|[-/]|(?:this|these|the|all|changes|origin|push)\b)|^推上去/i;
const REWRITE = /^(?:git\s+)?(?:rebase|squash|reword)\b|^(?:整理|重整)\s*commit|^改寫歷史/i;

export function commitFiles(prompt: string): string[] {
  const files: string[] = [];
  // A question can cover all joined actions. A separate request to explain something or
  // a restriction ends that group, so its wording does not cancel an earlier instruction.
  const requests: string[] = [];
  for (const clause of prompt.split(/[，。；！,;!\n]|(?<=[？?])|但是?|\bbut\b/i)) {
    const group: string[] = [];
    for (const part of clause.split(/然後|並且?|以及|\band\b/i)) {
      const action = part.trim().replace(/^(?:(?:請|麻煩|幫我|直接|再|先|順便|please\b)\s*)+/i, "");
      if (/不要|不用|不必|禁止|別|\b(?:not|never|don't)\b|^(?:說明|解釋|告訴我|explain\b)/i.test(action)) break;
      group.push(action);
    }
    if (!group.some((action) => /[？?]|什麼|哪些|如何|怎麼|是否|嗎/.test(action))) requests.push(...group);
  }
  const pullRequest = requests.some((part) => WRITE_PR.test(part));
  const rewrite = requests.some((part) => REWRITE.test(part));
  const commit = requests.some((part) => WRITE_COMMIT.test(part) || COMMIT_OR_PUSH.test(part) || (part.startsWith("推") && REMOTE_PUSH.test(part)));
  if (commit || pullRequest || rewrite) files.push("SKILL.md");
  if (pullRequest) files.push("pull-request.md");
  if (rewrite) files.push("rewrite-history.md");
  return files;
}

// The files of this list not yet injected in the session, recorded as injected. Without a session id, or when the record
// cannot be written, every file is returned: repeating the rules beats losing them.
function notYetInjected(sessionId: string | undefined, files: string[]): string[] {
  if (!sessionId || !files.length) return files;
  const marker = commitMarkerPath(sessionId);
  let injected: string[] = [];
  try { const parsed: unknown = JSON.parse(readFileSync(marker, "utf8")); if (Array.isArray(parsed)) injected = parsed.filter((item): item is string => typeof item === "string"); } catch { /* no record yet */ }
  const fresh = files.filter((file) => !injected.includes(file));
  if (!fresh.length) return [];
  try { writeFileSync(marker, JSON.stringify([...injected, ...fresh])); } catch { return files; }
  return fresh;
}

export function collectCommitContext(payload: JsonObject, platform = "Claude"): string | undefined {
  if (platform.toLowerCase() === "antigravity") return undefined;
  const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
  if (isSubagentNotification(prompt)) return undefined;
  if (!MENTION.test(prompt) && !PR_OR_MR.test(prompt) && !REMOTE_PUSH.test(prompt)) return undefined;
  const skill = join(homedir(), ".agents", "skills", "git-commit");
  const files = commitFiles(prompt);
  if (!files.length) return existsSync(join(skill, "SKILL.md"))
    ? "需要撰寫提交訊息、PR／MR 或執行 Git 操作時才讀 git-commit，授權依 AGENTS.md。"
    : undefined;
  const installed = files.filter((file) => existsSync(join(skill, file)));
  const parts = notYetInjected(hookSessionId(payload), installed).map((file) => `### ${file}\n\n${readFileSync(join(skill, file), "utf8").trim()}`);
  if (!parts.length) return undefined;
  return `git-commit skill（這則訊息提到 commit、push、PR／MR 或改寫歷史：照下列規範撰寫 commit 訊息、拆分與 PR／MR 內文；執行授權仍依 AGENTS.md 的硬護欄）：\n\n${parts.join("\n\n")}`;
}

export function runCommitContext(payload: JsonObject, platform = "Claude"): void {
  const context = collectCommitContext(payload, platform);
  if (!context) return;
  output({ hookSpecificOutput: { hookEventName: typeof payload.hook_event_name === "string" ? payload.hook_event_name : "UserPromptSubmit", additionalContext: context } });
}
