// pure/copyText.ts: what is left out of a copy from the terminal.
import assert from "node:assert/strict";
import { test } from "node:test";

import { cleanCopiedText } from "../copyText";

test("spaces at the end of a line and empty lines at the end of the text go", () => {
  const cases: Array<[string, string]> = [
    ["ls -la", "ls -la"],
    ["ls   ", "ls"],
    ["a  \nb \n", "a\nb"],
    ["a\n\n\n   \n", "a"],
    ["   \n\n", ""],
    ["", ""],
    // Everything else stays: an empty line in the middle or at the start,
    // indentation, tabs, and blanks that are not spaces.
    ["\n\na\n\nb", "\n\na\n\nb"],
    ["  if x:  \n\treturn\t", "  if x:\n\treturn\t"],
    ["a\u3000", "a\u3000"],
    // Rows joined with CR LF.
    ["a  \r\n\r\nb \r\n  \r\n", "a\r\n\r\nb"],
  ];
  for (const [text, expected] of cases) {
    assert.equal(cleanCopiedText(text), expected, JSON.stringify(text));
    assert.equal(cleanCopiedText(expected), expected, "cleaning twice changes nothing more");
  }
});

test("long runs of blanks take time in proportion to their length", () => {
  // Not at the end of the line, where a pattern with a search would look at
  // every blank again from each of them.
  const text = `${`${" ".repeat(50_000)}x`.repeat(20)}\n`.repeat(4);
  const start = performance.now();
  assert.equal(cleanCopiedText(text).length, text.length - 1);
  const took = performance.now() - start;
  assert.ok(took < 500, `${text.length} characters took ${took.toFixed(0)} ms`);
});
