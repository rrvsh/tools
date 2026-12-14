import assert from "node:assert/strict";
import test from "node:test";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";

import editRecovery from "./edit-recovery.ts";

const ambiguous =
  "Found 2 occurrences of the text in private. The text must be unique. Please provide more context to make it unique.";
const batchAmbiguous =
  "Found 12 occurrences of edits[0] in private. Each oldText must be unique. Please provide more context to make it unique.";
const missing =
  "Could not find the exact text in private. The old text must match exactly including all whitespace and newlines.";
const batchMissing =
  "Could not find edits[1] in private. The oldText must match exactly including all whitespace and newlines.";

const failure = (text: string) => ({
  toolName: "edit",
  isError: true,
  durationMs: 0,
  content: [{ type: "text", text }],
});

type Turn = { toolResults: unknown[]; entries: unknown[]; outcome: string };
let turnEnd: (event: Turn) => { entries: unknown[] } | undefined;
editRecovery({
  on(name: string, handler: typeof turnEnd) {
    assert.equal(name, "turn_end");
    turnEnd = handler;
  },
} as unknown as ExtensionAPI);

const compare = "Compare neighboring lines across matches to locate the intended change.";
const check = "Check whether the change is already present or the target has moved.";
const advice = (hint: string) => ({
  type: "custom_message",
  customType: "edit-recovery",
  content: `Reread the affected regions before retrying. ${hint} Stop unless you can identify each intended target in the same fresh view.`,
  display: false,
});

test("single and batch failures add only the relevant static advice, without a continuation", () => {
  for (const [text, hint] of [
    [ambiguous, compare],
    [batchAmbiguous, compare],
    [missing, check],
    [batchMissing, check],
  ]) {
    const event = {
      outcome: "completed",
      entries: [],
      toolResults: [
        {
          ...failure(text),
          get details(): never {
            throw new Error("Unexpected details access");
          },
        },
      ],
      get message(): never {
        throw new Error("Unexpected tool arguments access");
      },
    };
    assert.deepEqual(turnEnd(event), { entries: [advice(hint)] });
    assert.equal(event.toolResults[0].content[0].text, text);
    assert.deepEqual(event.entries, []);
  }
});

test("parallel failures share one hint per kind and preserve earlier proposals", () => {
  const prior = { type: "custom", customType: "other" };
  const event = {
    outcome: "completed",
    entries: [prior],
    toolResults: [ambiguous, batchAmbiguous, missing, batchMissing].map(failure),
  };
  const entries = [prior, advice(`${compare} ${check}`)];
  assert.deepEqual(turnEnd(event), { entries });
  assert.equal(turnEnd({ ...event, entries }), undefined);
});

test("success, read-only failure, unrelated errors and unconfirmed matches get no advice", () => {
  const lookalike = failure(missing);
  const results = [
    { ...failure("Successfully replaced 1 block(s) in private."), isError: false },
    { ...lookalike, isError: false },
    failure("Could not edit file: private. Error code: EROFS."),
    failure("Could not edit file: private. Error code: EACCES."),
    failure("edits[0] and edits[1] overlap in private. Merge them into one edit or target disjoint regions."),
    failure("No changes made to private. The replacements produced identical content."),
    failure("File not found: private"),
    failure(`Error: ${missing}`),
    failure(`${ambiguous} Reread the affected region.`),
    failure(ambiguous.replace("2", "1")),
    { ...lookalike, toolName: "read" },
    { ...lookalike, durationMs: undefined },
    { ...lookalike, content: [{ type: "image" }] },
    { ...lookalike, content: [...lookalike.content, ...failure(ambiguous).content] },
  ];
  assert.equal(turnEnd({ outcome: "completed", toolResults: results, entries: [] }), undefined);
  assert.equal(turnEnd({ outcome: "aborted", toolResults: [failure(missing)], entries: [] }), undefined);
});
