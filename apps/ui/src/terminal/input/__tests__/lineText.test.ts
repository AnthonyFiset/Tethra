// What may be typed into the shell's line, and the keys that change it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitizePtyText } from "../../pure/ptyText";
import { asTyped, edited, editBetween, editKeys, type LineEdit } from "../lineText";

test("no control character can be typed, wherever it stands", () => {
  for (let code = 0; code < 0xa0; code += 1) {
    const ch = String.fromCharCode(code);
    const control = code < 0x20 || code >= 0x7f;
    for (const text of [ch, `ls ${ch}`, `${ch}ls`, `a${ch}b`]) {
      assert.equal(asTyped(text), control ? null : text, `U+${code.toString(16)} in ${JSON.stringify(text)}`);
    }
  }
});

test("what can be typed is what cleaning leaves as it is", () => {
  for (const text of ["ls -la", "日本", "👩\u200d💻", "é", "\u00a0", "\u3000", "$(touch f)"]) {
    assert.equal(asTyped(text), text);
    assert.deepEqual([sanitizePtyText(text).text, sanitizePtyText(text).removed], [text, 0]);
  }
  for (const text of [": a\ntouch f\n", "a\rb", "x\u0007\u001b[7701~p", "\u001b[201~", "a\tb", "\u009b1~"]) {
    assert.equal(asTyped(text), null, JSON.stringify(text));
  }
  assert.equal(asTyped(""), null);
});

/** A shell's line editor, as far as Backspace and typing go. */
function press(line: string, caret: number, edit: LineEdit): string | null {
  const keys = editKeys(line, caret, edit);
  if (!keys) return null;
  const front = [...line.slice(0, caret)];
  assert.ok(keys.erase <= front.length);
  return front.slice(0, front.length - keys.erase).join("") + keys.text + line.slice(caret);
}

test("the keys make exactly the change, and no more of them than it takes", () => {
  const cases: [string, number, LineEdit, number][] = [
    // The accent menu, at the end of the line and in front of other text.
    ["echo cafe", 9, { start: 8, end: 9, text: "é" }, 1],
    ["echo naivecafe", 10, { start: 9, end: 10, text: "ë" }, 1],
    // Dictation corrects itself: only what differs is typed again.
    ["echo helo wrld", 14, { start: 5, end: 14, text: "hello world" }, 6],
    ["print it", 8, { start: 0, end: 5, text: "printf" }, 3],
    ["one two", 7, { start: 0, end: 7, text: "" }, 7],
    ["ab🎉c", 5, { start: 2, end: 4, text: "x" }, 2],
    ["same", 4, { start: 0, end: 4, text: "same" }, 0],
    ["ab", 2, { start: 2, end: 2, text: "c" }, 0],
  ];
  for (const [line, caret, edit, erase] of cases) {
    assert.equal(press(line, caret, edit), edited(line, edit), line);
    assert.equal(editKeys(line, caret, edit)?.erase, erase, line);
  }
});

test("a change that the keys could get wrong is not made", () => {
  const no = (line: string, caret: number, edit: LineEdit) =>
    assert.equal(editKeys(line, caret, edit), null, JSON.stringify([line, caret, edit]));
  // Behind the caret.
  no("echo cafe", 5, { start: 8, end: 9, text: "é" });
  no("echo cafe", 5, { start: 4, end: 6, text: "" });
  // Backspace takes more or less than one of these, depending on the shell.
  no("a👍🏽", 5, { start: 1, end: 5, text: "x" });
  no("a👩\u200d💻", 6, { start: 1, end: 6, text: "x" });
  no("a🇫🇷", 5, { start: 0, end: 5, text: "x" });
  no("cafe\u0301", 5, { start: 4, end: 5, text: "" });
  no("cafe\u0301", 5, { start: 3, end: 5, text: "é" });
  // A mark that is taken away or added stays with its letter.
  no("e\u0301", 2, { start: 0, end: 2, text: "e" });
  assert.deepEqual(editKeys("e", 1, { start: 0, end: 1, text: "e\u0301" }), { erase: 1, text: "e\u0301" });
  // Offsets that are none.
  no("ab", 2, { start: 2, end: 1, text: "x" });
  no("ab", 3, { start: 0, end: 1, text: "x" });
});

test("the difference of two texts is one edit", () => {
  const pairs = [
    ["", "ls"], ["ls", ""], ["echo", "echo 🎉"], ["a🎉b", "a👍b"], ["aaa", "aa"], ["cafe", "café"], ["one two", "one 2 two"],
  ];
  for (const [before, after] of pairs) {
    const edit = editBetween(before, after);
    assert.ok(edit);
    assert.equal(edited(before, edit), after);
  }
  assert.equal(editBetween("same", "same"), null);
  assert.deepEqual(editBetween("a🎉b", "a👍b"), { start: 1, end: 3, text: "👍" });
});
