// One example invocation per way of calling review-mark and final-check. A refusal for a wrong argument ends with the
// matching line, so the caller sees the right way to call it without reading the docs again.
export const USAGE_PREPARE = "agent-workflow review-mark --prepare --spec \"<目標與規格章節，或確認過的規格與例子>\" [--brief-output inline|hook|file]";
export const USAGE_RESULT = "agent-workflow review-mark --result pass --summary \"<結論>\" --security-boundary yes|no";
export const USAGE_FAIL = "agent-workflow review-mark --result fail --summary \"F1 [High] <位置：觸發情境；預期行為>\" --security-boundary yes|no";
export const USAGE_FAIL_SECURITY = "agent-workflow review-mark --result fail --role security --summary \"F1 [High] <位置：觸發情境；預期行為>\"";
export const USAGE_SKIP = "agent-workflow review-mark --skip-reason \"<小修改或非程式修正的自審結論>\"";
export const USAGE_RECONFIRMED = "agent-workflow review-mark --prepare --spec <重新確認的規格> --reconfirmed \"<使用者確認的內容>\"";
export const USAGE_CARRY = "agent-workflow review-mark --prepare --role security --carry-code \"<這次只改漏洞本身的理由>\"";
export const USAGE_CARRY_RESULT = "agent-workflow review-mark --result pass --role security --summary \"<結論>\" --code-review yes|no";
export const USAGE_FINAL = "agent-workflow final-check --command \"<指令>\"（多個指令就重複 --command，依序執行）";

// For an option the command does not accept, before the command's own code runs.
export const COMMAND_USAGE: Record<string, string> = {
  "review-mark": `${USAGE_PREPARE} 或 ${USAGE_RESULT} 或 ${USAGE_SKIP}`,
  "final-check": USAGE_FINAL
};
