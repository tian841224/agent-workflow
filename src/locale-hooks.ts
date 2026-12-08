// Puts the localization-tw vocabulary in front of the model before it writes. The hook reads the
// vocabulary policy the installer generates, so the terms stay single-sourced in the skill reference.
// The core language rules are not injected: they stay resident in AGENTS.md.
import { existsSync } from "node:fs";
import { join } from "node:path";
import { hookInvocationNum, JsonObject, output, readJson } from "./core.js";

export type LocaleTerm = { avoid: string; use: string; exceptions: string[] };
export type LocalePolicy = { terms: LocaleTerm[] };

export function readLocalePolicy(root: string): LocalePolicy | undefined {
  const path = join(root, "runtime", "localization-tw-policy.json");
  if (!existsSync(path)) return undefined;
  const parsed = readJson(path);
  if (!Array.isArray(parsed.terms)) return undefined;
  return parsed as unknown as LocalePolicy;
}

// Injected with every submitted prompt so the list sits right before the reply. There is no
// after-reply check: a reply is already on screen by then, and correcting it only repeats it.
export function localeContext(policy: LocalePolicy): string {
  const pairs = policy.terms.map((term) => `${term.avoid}→${term.use}${term.exceptions.length ? `（${term.exceptions.join("、")}除外）` : ""}`).join("、");
  return `localization-tw 用詞清單（輸出任何中文前先讀完，並照此撰寫；核心規則見 AGENTS.md）：下列中國用語一律改用右側的臺灣用語：${pairs}`;
}

export function runLocaleContext(payload: JsonObject, root: string, platform = "Claude"): void {
  const policy = readLocalePolicy(root);
  const antigravity = platform.toLowerCase() === "antigravity";
  const invocationNum = hookInvocationNum(payload);
  // Antigravity's SessionStart omits invocationNum; legacy PreInvocation payloads skip after invocation 0.
  if (antigravity && invocationNum !== undefined && invocationNum !== 0) { output({ injectSteps: [] }); return; }
  if (!policy || !policy.terms.length) { if (antigravity) output({ injectSteps: [] }); return; }
  const context = localeContext(policy);
  if (antigravity) output({ injectSteps: [{ systemMessage: { systemMessage: context } }] });
  else output({ hookSpecificOutput: { hookEventName: typeof payload.hook_event_name === "string" ? payload.hook_event_name : "UserPromptSubmit", additionalContext: context } });
}
