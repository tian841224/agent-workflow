// One example invocation per way of calling review-mark and final-check. A refusal for a wrong argument ends with the
// matching line, so the caller sees the right way to call it without reading the docs again.
export const USAGE_PREPARE = "agent-workflow review-mark --prepare --spec \"<使用者的需求原文與確認過的規格，或檔案路徑>\"";
export const USAGE_RESULT = "agent-workflow review-mark --result pass --summary \"<結論>\" --security-boundary yes|no";
export const USAGE_SKIP = "agent-workflow review-mark --skip-reason \"<純非邏輯變更的理由>\"";
export const USAGE_FINAL = "agent-workflow final-check --command \"<指令>\" --reason \"<理由>\"";

// For an option the command does not accept, before the command's own code runs.
export const COMMAND_USAGE: Record<string, string> = {
  "review-mark": `${USAGE_PREPARE} 或 ${USAGE_RESULT} 或 ${USAGE_SKIP}`,
  "final-check": `agent-workflow final-check（提出指令時：${USAGE_FINAL}）`
};
