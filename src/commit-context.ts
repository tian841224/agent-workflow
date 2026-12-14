// Puts the git-commit skill in front of the model when the user's prompt asks for a commit, a push, a PR/MR or a history
// rewrite, the same way locale-context puts the localization vocabulary there. A commit or PR always follows a prompt
// that authorizes it (AGENTS.md requires explicit permission), so the prompt is the mechanical trigger; the text comes
// from the installed skill, so the rules stay single-sourced. Only Claude Code and Codex have a per-prompt hook.
// An injected file stays in the transcript, so each file goes in once per session; session-start removes the record on
// compaction, when the context that held the files is gone.
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { commitMarkerPath, hookSessionId, isSubagentNotification, JsonObject, output } from "./core.js";

// Whole words for the English keywords, so "committee", "print" or "pushover" do not count. PR and MR count only in
// capitals, so "Mr." or a lowercase "pr" in prose does not count. 提交 and 推送 count anywhere, though they also name
// parts of form and notification features: no rule on Chinese text tells the Git request apart without missing common
// wording (幫我提交並推送), and a miss leaves the commit rules unread while a false match costs one injection a session.
// 推 or 提交 with a remote later in the same sentence (提交變更到 GitHub) is a push; a halfwidth period does not end the
// sentence, so a version such as v1.2 in between does not cut it.
const COMMIT = /\bcommits?\b|提交/i;
const PUSH = /\bpush\b|推送|(?:推|提交)[^，。；！？,;!?\n]*(?:到|上)\s*(?:遠端|remote|origin|github|gitlab)|推上去/i;
const PULL_REQUEST = /pull request|merge request/i;
const PR_OR_MR = /\b(?:PR|MR)s?\b/;
const REWRITE = /\brebase\b|\bsquash\b|\breword\b|(?:整理|重整)\s*commit|改寫歷史/i;

export function commitFiles(prompt: string): string[] {
  const files: string[] = [];
  const pullRequest = PULL_REQUEST.test(prompt) || PR_OR_MR.test(prompt);
  const rewrite = REWRITE.test(prompt);
  if (COMMIT.test(prompt) || PUSH.test(prompt) || pullRequest || rewrite) files.push("SKILL.md");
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
  const skill = join(homedir(), ".agents", "skills", "git-commit");
  const installed = commitFiles(prompt).filter((file) => existsSync(join(skill, file)));
  const parts = notYetInjected(hookSessionId(payload), installed).map((file) => `### ${file}\n\n${readFileSync(join(skill, file), "utf8").trim()}`);
  if (!parts.length) return undefined;
  return `git-commit skill（這則訊息提到 commit、push、PR／MR 或改寫歷史：照下列規範撰寫 commit 訊息、拆分與 PR／MR 內文；執行授權仍依 AGENTS.md 的硬護欄）：\n\n${parts.join("\n\n")}`;
}

export function runCommitContext(payload: JsonObject, platform = "Claude"): void {
  const context = collectCommitContext(payload, platform);
  if (!context) return;
  output({ hookSpecificOutput: { hookEventName: typeof payload.hook_event_name === "string" ? payload.hook_event_name : "UserPromptSubmit", additionalContext: context } });
}
