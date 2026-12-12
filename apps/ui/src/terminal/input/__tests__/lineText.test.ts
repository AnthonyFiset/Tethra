// What may be typed into the shell's line, and the keys that change it.

import assert from "node:assert/strict";
import { test } from "node:test";
import { sanitizePtyText } from "../../pure/ptyText";
import { asTyped, edited, editBetween } from "../lineText";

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
