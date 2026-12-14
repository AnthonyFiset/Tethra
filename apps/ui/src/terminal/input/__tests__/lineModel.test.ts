// How far one key goes, and what the terminal can be showing.

import assert from "node:assert/strict";
import { test } from "node:test";
import { characterBeside, editedAt, plainBefore, plainBehind, shows, steps, typedAt } from "../lineModel";

test("typing and editing take the cursor along", () => {
  assert.deepEqual(typedAt({ text: "ac", caret: 1 }, "b漢"), { text: "ab漢c", caret: 3 });
  assert.deepEqual(editedAt({ text: "a漢c", caret: 3 }, { start: 1, end: 2, text: "bb" }), {
    text: "abbc",
    caret: 3,
  });
});

test("the terminal shows a line, but for the blanks at its end", () => {
  const line = { text: "cd src ", caret: 7 };
  assert.equal(shows(line, line), true);
  assert.equal(shows({ text: "cd src", caret: 6 }, line), false);
  assert.equal(shows({ text: "cd src", caret: 2 }, { ...line, caret: 2 }), true);
  // Blanks in front of the cursor are there to be seen.
  assert.equal(shows({ text: "a  b", caret: 1 }, { text: "a b", caret: 1 }), false);
  assert.equal(shows({ text: "a", caret: 1 }, { text: "b", caret: 1 }), false);
  assert.equal(shows({ text: "cd src", caret: 2 }, { ...line, caret: 2 }, true), false);
});

test("a character that goes by itself, on either side of the cursor", () => {
  const at = { text: "a漢😀b", caret: 4 };
  assert.deepEqual([plainBefore(at), plainBehind(at)], ["😀", "b"]);
  assert.deepEqual([plainBefore({ text: "a", caret: 0 }), plainBehind({ text: "a", caret: 1 })], [null, null]);
  // A mark, a skin tone, a flag, an emoji of two, and one half of a pair.
  for (const text of ["e\u0301", "👍🏽", "🇸🇪", "👩\u200d💻", "\u1112\u1161"]) {
    assert.equal(plainBefore({ text, caret: text.length }), null, text);
    assert.equal(plainBehind({ text, caret: 0 }), null, text);
  }
  assert.equal(plainBefore({ text: "😀", caret: 1 }), null);
});

test("what a person takes for one character, on either side of the cursor", () => {
  for (const one of ["a", "\n", "😀", "👍🏽", "🇨🇦", "👩\u200d👩\u200d👧", "1\ufe0f\u20e3", "e\u0301"]) {
    const text = `x${one}${one}y`;
    const caret = 1 + one.length;
    assert.equal(characterBeside({ text, caret }, true), one, `in front: ${one}`);
    assert.equal(characterBeside({ text, caret }, false), one, `behind: ${one}`);
  }
  // Inside of one.
  const inside = { text: "a👍🏽b", caret: 3 };
  assert.deepEqual([characterBeside(inside, true), characterBeside(inside, false)], [null, null]);
  assert.equal(characterBeside({ text: "a", caret: 0 }, true), null);
  assert.equal(characterBeside({ text: "a", caret: 1 }, false), null);
});

test("as many keys as it certainly takes, and whether that is enough", () => {
  const cases: [string, number, number, number, boolean][] = [
    ["echo hi", 0, 7, 7, true],
    ["echo hi", 3, 3, 0, true],
    ["a漢é字", 1, 4, 3, true],
    // Between 1 key and as many as there are parts.
    ["aéb", 0, 4, 3, false],
    ["a👍🏽", 1, 5, 1, false],
    ["👍🏽", 2, 4, 1, false],
    // Blanks may be a tab. One by itself as well, but that is one key too.
    ["a b", 0, 3, 3, true],
    ["a  b", 0, 4, 3, false],
    ["a         b", 0, 11, 4, false],
    // Half a tab cannot be told from a blank.
    ["a  b", 2, 4, 2, false],
    // What cannot be shown is shown as something else.
    ["a^Cb", 0, 4, 3, false],
    ["a<0301>b", 0, 8, 3, false],
    ["z\\303\\251a", 0, 10, 4, false],
    ["\\n \\30", 0, 6, 6, true],
    ["a<b> c", 0, 6, 6, true],
    ["a < b", 0, 5, 5, true],
  ];
  for (const [text, start, end, least, exact] of cases) {
    assert.deepEqual(steps(text, start, end), { least, exact }, `${text} ${start}-${end}`);
  }
});
