// Puts the localization-tw vocabulary in front of the model before it writes. The hook reads the
// vocabulary policy the installer generates, so the terms stay single-sourced in the skill reference.
// The core language rules are not injected: they stay resident in AGENTS.md.
import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { hookInvocationNum, hookSessionId, JsonObject, localeMarkerPath, output, readJson } from "./core.js";

export type LocaleTerm = { avoid: string; use: string; exceptions: string[] };
export type LocalePolicy = { terms: LocaleTerm[] };

export function readLocalePolicy(root: string): LocalePolicy | undefined {
  const path = join(root, "runtime", "localization-tw-policy.json");
  if (!existsSync(path)) return undefined;
  const parsed = readJson(path);
  if (!Array.isArray(parsed.terms)) return undefined;
  return parsed as unknown as LocalePolicy;
}

// Injected on the first submitted prompt of a session so the list sits before the first
// reply, then stays in the transcript. There is no after-reply check: a reply is already on screen by then, and
// correcting it only repeats it.
export function localeContext(policy: LocalePolicy): string {
  const pairs = policy.terms.map((term) => `${term.avoid}→${term.use}${term.exceptions.length ? `（${term.exceptions.join("、")}除外）` : ""}`).join("、");
  return `localization-tw 用詞清單（輸出任何中文前先讀完，並照此撰寫；核心規則見 AGENTS.md）：下列中國用語一律改用右側的臺灣用語：${pairs}`;
}

// True when this call should carry the list: the first call of a session, a payload without a
// session id, or a marker that could not be written (repeating the list beats losing it).
function firstInjectionOfSession(sessionId: string | undefined): boolean {
  if (!sessionId) return true;
  const marker = localeMarkerPath(sessionId);
  if (existsSync(marker)) return false;
  try { writeFileSync(marker, ""); } catch { return true; }
  return true;
}

export function collectLocaleContext(root: string): string | undefined {
  const policy = readLocalePolicy(root);
  return policy && policy.terms.length ? localeContext(policy) : undefined;
}

export function runLocaleContext(payload: JsonObject, root: string, platform = "Claude"): void {
  const antigravity = platform.toLowerCase() === "antigravity";
  const invocationNum = hookInvocationNum(payload);
  // Antigravity's SessionStart omits invocationNum; legacy PreInvocation payloads skip after invocation 0.
  if (antigravity && invocationNum !== undefined && invocationNum !== 0) { output({ injectSteps: [] }); return; }
  const context = collectLocaleContext(root);
  if (!context) { if (antigravity) output({ injectSteps: [] }); return; }
  // session-start clears the marker on SessionStart with source "compact", which Claude and Codex both send after a
  // compaction (Codex queues it in codex-rs/core/src/session/mod.rs, checked at openai/codex 3ce49ef).
  if (!antigravity && !firstInjectionOfSession(hookSessionId(payload))) return;
  if (antigravity) output({ injectSteps: [{ systemMessage: { systemMessage: context } }] });
  else output({ hookSpecificOutput: { hookEventName: typeof payload.hook_event_name === "string" ? payload.hook_event_name : "UserPromptSubmit", additionalContext: context } });
}
