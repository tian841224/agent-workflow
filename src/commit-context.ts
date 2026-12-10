// Puts the git-commit skill in front of the model when the user's prompt asks for a commit, a push, a PR/MR or a history
// rewrite, the same way locale-context puts the localization vocabulary there. A commit or PR always follows a prompt
// that authorizes it (AGENTS.md requires explicit permission), so the prompt is the mechanical trigger; the text comes
// from the installed skill, so the rules stay single-sourced. Only Claude Code and Codex have a per-prompt hook.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { JsonObject, output } from "./core.js";

// Whole words for the English keywords, so "committee", "print" or "pushover" do not count.
const COMMIT = /\bcommits?\b|提交/i;
const PULL_REQUEST = /\bpush\b|\bprs?\b|\bmrs?\b|pull request|merge request|推送/i;
const REWRITE = /\brebase\b|\bsquash\b|\breword\b|(?:整理|重整)\s*commit|改寫歷史/i;

export function commitFiles(prompt: string): string[] {
  const files: string[] = [];
  const pullRequest = PULL_REQUEST.test(prompt);
  const rewrite = REWRITE.test(prompt);
  if (COMMIT.test(prompt) || pullRequest || rewrite) files.push("SKILL.md");
  if (pullRequest) files.push("pull-request.md");
  if (rewrite) files.push("rewrite-history.md");
  return files;
}

export function runCommitContext(payload: JsonObject, platform = "Claude"): void {
  if (platform.toLowerCase() === "antigravity") return;
  const prompt = typeof payload.prompt === "string" ? payload.prompt : "";
  const skill = join(homedir(), ".agents", "skills", "git-commit");
  const parts = commitFiles(prompt).filter((file) => existsSync(join(skill, file))).map((file) => `### ${file}\n\n${readFileSync(join(skill, file), "utf8").trim()}`);
  if (!parts.length) return;
  const context = `git-commit skill（這則訊息提到 commit、push、PR／MR 或改寫歷史：照下列規範撰寫 commit 訊息、拆分與 PR／MR 內文；執行授權仍依 AGENTS.md 的硬護欄）：\n\n${parts.join("\n\n")}`;
  output({ hookSpecificOutput: { hookEventName: typeof payload.hook_event_name === "string" ? payload.hook_event_name : "UserPromptSubmit", additionalContext: context } });
}
