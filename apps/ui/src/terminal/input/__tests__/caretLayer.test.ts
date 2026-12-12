// How the line falls apart around the cursor that is drawn over it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { layerParts } from "../caretLayer";

const parts = (text: string, caret: number | null, suggestion = "") => {
  const { before, at, atSuggested, after, suggestion: rest } = layerParts({ text, caret, suggestion });
  // Nothing is lost, and nothing but a blank at the end is added.
  assert.equal((before + at + after + rest).trimEnd(), (text + suggestion).trimEnd());
  return [before, at, atSuggested ? "suggested" : "own", after, rest];
};

test("the cursor stands on a whole character", () => {
  assert.deepEqual(parts("echo", 1), ["e", "c", "own", "ho", ""]);
  assert.deepEqual(parts("a👍🏽b", 1), ["a", "👍🏽", "own", "b", ""]);
  assert.deepEqual(parts("e\u0301x", 0), ["", "e\u0301", "own", "x", ""]);
  assert.deepEqual(parts("漢字", 1), ["漢", "字", "own", "", ""]);
});

test("at the end it stands on a blank, or on the first character that is suggested", () => {
  assert.deepEqual(parts("ls", 2), ["ls", " ", "own", "", ""]);
  assert.deepEqual(parts("", 0), ["", " ", "own", "", ""]);
  assert.deepEqual(parts("git", 3, " status"), ["git", " ", "suggested", "", "status"]);
  assert.deepEqual(parts("git", 1, " status"), ["g", "i", "own", "t", " status"]);
});

test("there is none while an input method has its own", () => {
  assert.deepEqual(parts("echo に", null), ["echo に", "", "own", "", ""]);
});
