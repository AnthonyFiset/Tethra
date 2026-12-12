// Right-to-left text stays between the lines drawn around it (../fence.ts).
// The words are written as escapes: an editor would show a row of them in the
// very order this is about.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Terminal } from "@xterm/xterm";

import { createAppearance } from "../../theme/apply";
import { TETHRA_DARK } from "../../theme/themes/tethra-dark";
import { fenceLines, fences } from "../fence";
import { readTrueType } from "./truetype";

const DANIEL = "\u05d3\u05e0\u05d9\u05d0\u05dc"; // Hebrew
const HAIFA = "\u05d7\u05d9\u05e4\u05d4";
const MARYAM = "\u0645\u0631\u064a\u0645"; // Arabic
const CAIRO = "\u0627\u0644\u0642\u0627\u0647\u0631\u0629";

/** `row` divided as xterm draws it: each range is an element of its own. */
function elements(row: string): string[] {
  const parts: string[] = [];
  let end = 0;
  for (const range of fences(row)) {
    parts.push(row.slice(end, range[0]), row.slice(...range));
    end = range[1];
  }
  parts.push(row.slice(end));
  return parts.filter((part) => part !== "");
}

test("the cells of a table are drawn apart when one reads from right to left", () => {
  assert.deepEqual(elements(`│ ${DANIEL} │ ${HAIFA} │ 42 │`), [
    "│",
    ` ${DANIEL} `,
    "│",
    ` ${HAIFA} `,
    "│",
    " 42 ",
    "│",
  ]);
  assert.deepEqual(elements(`║${MARYAM}║${CAIRO}`), ["║", MARYAM, "║", CAIRO]);
});

test("a row that reads from left to right stays whole", () => {
  for (const row of [
    "│ name │ city │ 42 │",
    "├── src ─── 日本語 👍 é │ ✓",
    "███▒▒░ \ue0a0 main \ue0b0",
    "",
  ]) {
    assert.deepEqual(fences(row), [], row);
  }
});

test("a longer line is divided once, at its start", () => {
  // Nothing crosses the first character, so the rest can stay with the text
  // that follows.
  assert.deepEqual(elements(`┌── ${DANIEL} ───┐`), ["┌", `── ${DANIEL} `, "─", "──┐"]);
  assert.deepEqual(elements(`└── ${MARYAM}`), ["└", `── ${MARYAM}`]);
});

test("a cell with a background of its own keeps to itself", () => {
  // While it is selected, xterm draws it and its borders as one element.
  assert.deepEqual(elements(` ${DANIEL}   `), [" ", `${DANIEL}  `, " "]);
  assert.deepEqual(elements(` ${MARYAM} 42`), [" ", `${MARYAM} 42`]);
  // Letters at the end stay with the others: Arabic ones are joined.
  assert.deepEqual(elements(CAIRO), [CAIRO]);
  // And so does a character of two code units, which a range of its last one
  // would miss.
  assert.deepEqual(elements(`${HAIFA} \u{1f44d}`), [`${HAIFA} \u{1f44d}`]);
});

test("every character of the glyph font is a line, and no other", () => {
  const font = readTrueType("apps/ui/src/assets/fonts/TethraBlocks.ttf");
  const missed: string[] = [];
  const extra: string[] = [];
  for (let code = 0; code <= 0xffff; code++) {
    if (code >= 0xd800 && code <= 0xdfff) continue;
    const fenced = fences(DANIEL + String.fromCharCode(code) + HAIFA).length > 0;
    if (fenced === font.characters.has(code)) continue;
    (fenced ? extra : missed).push(code.toString(16));
  }
  assert.deepEqual({ missed, extra }, { missed: [], extra: [] });
});

test("every script that reads from right to left counts", () => {
  for (const [script, text] of Object.entries({
    Hebrew: HAIFA,
    Arabic: CAIRO,
    Syriac: "\u0710\u0712",
    Thaana: "\u0780\u0781",
    "N'Ko": "\u07ca\u07cb",
    "Arabic Extended-A": "\u08a0",
    "Hebrew presentation forms": "\ufb1d\ufb4f",
    "Arabic presentation forms": "\ufb50\ufefc",
    Adlam: "\u{1e922}\u{1e923}",
    Phoenician: "\u{10900}",
    "the right-to-left mark": "\u200f",
    "the right-to-left override": "\u202e",
  })) {
    assert.deepEqual(fences(`│${text}│`), [
      [0, 1],
      [1 + text.length, 2 + text.length],
    ], script);
  }
});

/** What attaching needs of an open terminal, and the joiners it was given. */
function openTerminal() {
  const joiners = new Map<number, (text: string) => Array<[number, number]>>();
  const renderer = { rows: true };
  let next = 0;
  const terminal = {
    element: {
      querySelector: (selector: string) => (renderer.rows && selector === ".xterm-rows" ? {} : null),
      querySelectorAll: () => [],
    },
    options: {},
    registerDecoration: () => undefined,
    refresh: () => undefined,
    onRender: () => ({ dispose: () => undefined }),
    write: () => undefined,
    registerCharacterJoiner(handler: (text: string) => Array<[number, number]>) {
      joiners.set(next, handler);
      return next++;
    },
    deregisterCharacterJoiner: (id: number) => void joiners.delete(id),
  };
  return { terminal: terminal as unknown as Terminal, joiners, renderer };
}

test("an attached terminal has its lines fenced, once, until it is detached", () => {
  const appearance = createAppearance({
    themes: [TETHRA_DARK],
    themeId: () => TETHRA_DARK.id,
    contrast: () => "named",
    document: () => undefined,
  });
  const { terminal, joiners } = openTerminal();
  const detach = appearance.attach(terminal);
  appearance.attach(terminal);
  assert.equal(joiners.size, 1);
  assert.deepEqual(joiners.get(0)!(`│${HAIFA}`), [[0, 1]]);

  detach();
  detach();
  assert.equal(joiners.size, 0);
  appearance.attach(terminal);
  assert.equal(joiners.size, 1);
});

test("only the DOM renderer is asked to fence", () => {
  const { terminal, joiners, renderer } = openTerminal();
  fenceLines(terminal);
  const join = joiners.get(0)!;
  // The WebGL renderer takes over after the terminal is attached, and may
  // hand back when its context is lost.
  renderer.rows = false;
  assert.deepEqual(join(`│${HAIFA}│`), []);
  renderer.rows = true;
  assert.deepEqual(join(`│${HAIFA}│`), [[0, 1], [5, 6]]);
});

test("a terminal that is not open is left as it is", (t) => {
  // xterm throws when a joiner is registered before that.
  const terminal = new Terminal({ allowProposedApi: true });
  t.after(() => terminal.dispose());
  assert.throws(() => terminal.registerCharacterJoiner(fences));
  fenceLines(terminal)();
});
