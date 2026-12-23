import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

const customType = "edit-recovery";

// Pi has no match-error code. Accept only its complete single and batch diagnostics.
const ambiguous = [
  /^Found (?:[2-9]|[1-9]\d+) occurrences of the text in .+\. The text must be unique\. Please provide more context to make it unique\.$/,
  /^Found (?:[2-9]|[1-9]\d+) occurrences of edits\[\d+\] in .+\. Each oldText must be unique\. Please provide more context to make it unique\.$/,
];
const missing = [
  /^Could not find the exact text in .+\. The old text must match exactly including all whitespace and newlines\.$/,
  /^Could not find edits\[\d+\] in .+\. The oldText must match exactly including all whitespace and newlines\.$/,
];

export default function (pi: ExtensionAPI) {
  // Patching the result would make Pi render the original preview error twice.
  pi.on("turn_end", ({ outcome, toolResults, entries }) => {
    if (outcome !== "completed") return;
    if (entries.some((entry) => entry.type === "custom_message" && entry.customType === customType)) return;
    const hints = new Set<string>();
    for (const result of toolResults) {
      if (result.toolName !== "edit" || !result.isError) continue;
      // Pi omits duration for blocked or invalid calls that never executed.
      if (!("durationMs" in result) || typeof result.durationMs !== "number") continue;
      const [block] = result.content;
      if (result.content.length !== 1 || block.type !== "text") continue;
      if (ambiguous.some((pattern) => pattern.test(block.text))) {
        hints.add("Compare neighboring lines across matches to locate the intended change.");
      } else if (missing.some((pattern) => pattern.test(block.text))) {
        hints.add("Check whether the change is already present or the target has moved.");
      }
    }
    if (!hints.size) return;
    const content = [
      "Reread the affected regions before retrying.",
      ...hints,
      "Stop unless you can identify each intended target in the same fresh view.",
    ].join(" ");
    return {
      entries: [...entries, { type: "custom_message", customType, content, display: false }],
    };
  });
}
