// terminal/input/shellLine.ts: what a shell says of its line, read.

import assert from "node:assert/strict";
import { test } from "node:test";
import { charactersIn, isTold, parseCan, parseLine } from "../shellLine";

test("what a line editor can do is what it says, and no more", () => {
  const none = {
    completes: false,
    tells: false,
    escape: 0,
    escapes: false,
    remembers: false,
    redoes: false,
    redraws: false,
  };
  assert.deepEqual(parseCan("I;v=1;s=zsh;sv=5.9;c=1;esc=400;two=1;l=1;h=1"), {
    completes: true,
    tells: true,
    escape: 400,
    escapes: true,
    remembers: true,
    redoes: true,
    redraws: false,
  });
  // The report of a hook from before these were said.
  assert.deepEqual(parseCan("I;v=1;s=zsh;sv=5.9;c=0"), { ...none, redoes: true });
  assert.equal(parseCan("I;v=1;s=zsh;sv=5.9;c=0;h=0")?.remembers, false);
  assert.deepEqual(parseCan("I;v=1;s=bash;c=0;esc=-1;two=;l=10;x=l=1"), { ...none, redraws: true });
});

/** A black flag, and letters without a shape that say which one. */
const tagged = (letters: string): string =>
  `\u{1f3f4}${[...letters].map((letter) => String.fromCodePoint(0xe0000 + letter.charCodeAt(0))).join("")}\u{e007f}`;
const ENGLAND = tagged("gbeng");

test("a line is told that the terminal cannot show", () => {
  for (const text of ["a\nb", "\tls", "a 👍🏽", "🇨🇦", "👩\u200d👧 b", "❤\ufe0f", "1\ufe0f\u20e3", ENGLAND]) {
    assert.equal(isTold(text), true, JSON.stringify(text));
  }
  for (const text of ["", "ls", "a 👍", "漢字", "e\u0301", "❤"]) assert.equal(isTold(text), false, text);
});

test("a line is told with its ends and its cursor", () => {
  const line = parseLine("L;3;1;\\x09漢👍\\x0aa\\x3b\\\\x0a; -l;7");
  assert.deepEqual(line, { text: "\t漢👍\na;\\x0a", caret: 4, suggestion: " -l", obeys: true, number: 7 });
  assert.equal(charactersIn("\t漢👍\na", 4), 3);
  assert.equal(charactersIn("a👩‍👧"), 4, "as the shell counts");
});

test("what cannot be read is no line, and what nobody could see is not shown", () => {
  for (const body of ["L;", "L;1;0;a", "L;1;0;a;", "L;2;0;a;;0", "L;-1;0;a;;0", "L;1;0;a;b;c", "C;1;0;a;;0"]) {
    assert.equal(parseLine(body), null, body);
  }
  for (const text of ["a\\x1b[31m", "a\\x0d", "a\u202eb", "a\u2028b", "a\u200bb"]) {
    assert.equal(parseLine(`L;0;0;${text};;0`), "unshown", JSON.stringify(text));
  }
  assert.equal(parseLine("L;-"), "unshown");
  // Two people in one picture, and the same in what is suggested.
  assert.notEqual(parseLine("L;0;0;👩‍👧;;0"), "unshown");
  // The flags that there are, and nothing else that can be said with such letters.
  for (const flag of [ENGLAND, tagged("gbsct"), tagged("gbwls")]) {
    assert.notEqual(parseLine(`L;0;0;a ${flag}${flag};;0`), "unshown");
  }
  for (const text of [tagged("rm-rf"), `${ENGLAND.slice(0, -2)}`, `a${ENGLAND.slice(2)}`, `${ENGLAND}\u{e0061}`]) {
    assert.equal(parseLine(`L;0;0;${text};;0`), "unshown", JSON.stringify(text));
  }
  const line = parseLine("L;1;0;a;b\\x1b;0");
  assert.ok(line && line !== "unshown" && line.suggestion === "");
});
