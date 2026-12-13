// terminal/input/shellKnows.ts: what only the shell knows about a line, and the places it is about.

import assert from "node:assert/strict";
import { test } from "node:test";
import { layerPieces } from "../caretLayer";
import { tokenize } from "../highlight";
import { KNOWS_NOTHING, learned, parseOlder, unknownAt } from "../shellKnows";

const at = (text: string, names: string[], rests = true) =>
  unknownAt(text, new Set(names), rests).map((start) => text.slice(start).split(/[\s;|&)]/)[0]);

test("a name counts only where the line has it as the name of a command", () => {
  for (const [line, names, marked] of [
    ["gti status", ["gti"], ["gti"]],
    ["gti", ["gti"], ["gti"]],
    ["echo gti", ["gti"], []],
    ["true; gti | gtj && (gtk)", ["gti", "gtj", "gtk"], ["gti", "gtj", "gtk"]],
    ["sudo gti; A=1 gtj", ["gti", "gtj"], ["gti", "gtj"]],
    ["sudo -Hu web gti; env -iu HOME gtj", ["gti", "gtj"], ["gti", "gtj"]],
    // The shell's word is another one than the line's.
    ["gti status", ["gt"], []],
    ["gti'x' a", ["gti"], []],
    ["x=gti", ["gti"], []],
    ["gti() { :; }", ["gti"], []],
    ["git status", [], []],
  ] as const) {
    assert.deepEqual(at(line, [...names]), marked, line);
  }
});

test("a name that may go on is left alone until nobody types", () => {
  assert.deepEqual(at("gti", ["gti"], false), []);
  assert.deepEqual(at("ls; gti", ["gti"], false), []);
  for (const line of ["gti ", "gti;", "gti|", "gti\n"]) {
    assert.deepEqual(at(line, ["gti"], false), ["gti"], JSON.stringify(line));
  }
});

test("what a shell reports is taken in, and nothing that it does not say", () => {
  const names = learned(KNOWS_NOTHING, "U;gti;a\\x3bb");
  assert.deepEqual([...(names?.unknown ?? [])], ["gti", "a;b"]);
  assert.equal(learned(names ?? KNOWS_NOTHING, "U;")?.unknown.size, 0);
  assert.deepEqual(learned(KNOWS_NOTHING, "S;echo a\\x3b \\\\"), {
    ...KNOWS_NOTHING,
    command: "echo a; \\",
  });
  const further = learned({ ...KNOWS_NOTHING, command: "old" }, "S;");
  assert.deepEqual([further?.command, further?.further], ["old", true]);
  for (const body of ["I;v=1", "C;0;0;0;0;", "L;-", "H;1;0;ls"]) {
    assert.equal(learned(KNOWS_NOTHING, body), null, body);
  }
});

test("commands of a history come without those that nobody could see as they are", () => {
  const older = parseOlder("H;7;1;git log;two\\x0alines; hidden;bell\\x07;");
  assert.deepEqual(
    [older?.number, older?.more, older?.commands.map(({ text }) => text)],
    [7, true, ["git log", "two\nlines"]],
  );
  assert.deepEqual(older?.commands[0].status, "older");
  for (const body of ["H;x;0", "H;1", "H;1;2;ls", "C;1;0;ls"]) assert.equal(parseOlder(body), null, body);
});

test("an unknown command is a piece of its own, also with the cursor in it", () => {
  const text = "gti x";
  const tokens = tokenize(text).map((part) =>
    part.start === 0 ? { ...part, kind: "unknown" as const } : part,
  );
  const pieces = layerPieces({ text, caret: 1, suggestion: "" }, tokens);
  assert.deepEqual(
    pieces.slice(0, 3).map(({ kind, text: piece }) => [kind, piece]),
    [["unknown", "g"], ["unknown", "t"], ["unknown", "i"]],
  );
});
