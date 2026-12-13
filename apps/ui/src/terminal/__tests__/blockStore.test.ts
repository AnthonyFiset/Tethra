import assert from "node:assert/strict";
import { test } from "node:test";
import { Terminal } from "@xterm/xterm";
import { MarkerCheck, ScrollbackRows, type RowAnchor } from "../blockStore";
import { putRows } from "../scrollbackRows";

const write = (terminal: Terminal, data: string): Promise<void> =>
  new Promise((done) => terminal.write(data, done));

function open(cols: number, rows: number, scrollback = 1000): Terminal {
  return new Terminal({ cols, rows, scrollback, allowProposedApi: true });
}

const textAt = (terminal: Terminal, row: number): string =>
  terminal.buffer.normal.getLine(row)?.translateToString(true) ?? "";

/** The same numbers on every run. */
function numbers(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) % below;
  };
}

test("a held row is where its text is, through long output, rows that are put in, every width and every height", async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const next = numbers(seed);
    const terminal = open(40, 10, 60 + next(200));
    const rows = new ScrollbackRows(terminal);
    const check = new MarkerCheck(terminal);
    const held: Array<{ anchor: RowAnchor; text: string }> = [];
    let line = 0;
    for (let step = 0; step < 40; step++) {
      const what = next(12);
      const above = terminal.buffer.normal.baseY;
      if (what >= 10 && above > 2) {
        const source = open(terminal.cols, 5);
        const some = 1 + next(80);
        for (let n = 0; n < some; n++) await write(source, `+${"y".repeat(next(90))}\r\n`);
        const at = 1 + next(above - 1);
        // Never into a line of text.
        if (!terminal.buffer.normal.getLine(at)?.isWrapped) {
          const { baseY, cursorY } = source.buffer.normal;
          const end = baseY + cursorY;
          const places = rows.places();
          const now = putRows(terminal, source, [{ gap: { from: at, to: at }, from: 0, to: end }]);
          for (const [row, was] of places) places.set(row, was < 0 ? -1 : now(was));
          rows.moveTo(places);
          const { baseY: base, length } = terminal.buffer.normal;
          assert.equal(base, length - terminal.rows);
          assert.ok(length <= terminal.options.scrollback! + terminal.rows);
        }
        source.dispose();
      } else if (what < 6) {
        for (let n = 1 + next(12); n > 0; n--) {
          await write(terminal, `<${line++}>${"x".repeat(next(90))}\r\n`);
        }
        check.follow();
      } else if (what < 10) {
        terminal.resize(20 + next(50), 5 + next(20));
        rows.shift(check.missing());
        // As the block list does: what may be on the screen again is let go.
        const { baseY } = terminal.buffer.normal;
        while (held.length && held[held.length - 1].anchor.line >= baseY) held.pop()?.anchor.dispose();
        rows.retreat();
      }
      const { baseY } = terminal.buffer.normal;
      const newest = Math.max(-1, ...held.map((h) => h.anchor.line));
      for (let row = newest + 1; row < baseY; row++) {
        const text = /^<\d+>/.exec(textAt(terminal, row))?.[0];
        if (!text || next(3) > 0) continue;
        const anchor = rows.hold(row);
        assert.ok(anchor, `seed ${seed} step ${step}: row ${row} can be held`);
        held.push({ anchor, text });
      }
      const all = new Set<string>();
      for (let row = 0; row < terminal.buffer.normal.length; row++) {
        const text = /^<\d+>/.exec(textAt(terminal, row))?.[0];
        if (text) all.add(text);
      }
      for (const { anchor, text } of held) {
        const at = `seed ${seed} step ${step} ${text}`;
        assert.equal(anchor.isDisposed, !all.has(text), at);
        if (!anchor.isDisposed) assert.ok(textAt(terminal, anchor.line).startsWith(text), at);
      }
    }
    assert.ok(terminal.markers.length <= 2, "one marker follows them all, one is on the cursor");
    terminal.dispose();
  }
});

test("a selection stays on its text when rows are put in above it, and goes when they go into it", async () => {
  for (const [first, last, stays] of [[30, 33, true], [3, 5, true], [8, 12, false], [10, 14, true], [8, 9, true]] as const) {
    const terminal = open(20, 10);
    for (let n = 0; n < 60; n++) await write(terminal, `row ${n}\r\n`);
    const source = open(20, 10);
    await write(source, "a\r\nb\r\nc");
    // As the one of an open terminal, which needs a page.
    const model = { selectionStart: [0, first], selectionEnd: [3, last] } as {
      selectionStart?: [number, number];
      selectionEnd?: [number, number];
    };
    const core = (terminal as unknown as { _core: Record<string, unknown> })._core;
    core._selectionService = { _model: model, dispose: () => undefined };
    terminal.clearSelection = () => {
      model.selectionStart = undefined;
      model.selectionEnd = undefined;
    };
    terminal.getSelectionPosition = () =>
      model.selectionStart && model.selectionEnd
        ? { start: { x: model.selectionStart[0], y: model.selectionStart[1] }, end: { x: model.selectionEnd[0], y: model.selectionEnd[1] } }
        : undefined;
    const label = `${first} to ${last}`;
    putRows(terminal, source, [{ gap: { from: 10, to: 10 }, from: 0, to: 3 }]);
    assert.equal(textAt(terminal, 13), "row 10");
    if (stays) {
      assert.equal(textAt(terminal, model.selectionStart![1]), `row ${first}`, label);
      assert.equal(textAt(terminal, model.selectionEnd![1]), `row ${last}`, label);
    } else assert.equal(model.selectionStart, undefined, label);
    terminal.dispose();
    source.dispose();
  }
});

test("more rows than the terminal holds are put in up to its top, and markers stay on their rows", async () => {
  const terminal = open(20, 10, 40);
  for (let n = 0; n < 60; n++) await write(terminal, `row ${n}\r\n`);
  const source = open(20, 10, 9000);
  for (let n = 0; n < 5000; n++) await write(source, `new ${n}\r\n`);
  const at = textAt(terminal, 0);
  assert.equal(at, "row 11");
  const marker = terminal.registerMarker(-2);
  const old = terminal.registerMarker(-45);
  assert.equal(textAt(terminal, old.line), "row 15");
  const now = putRows(terminal, source, [{ gap: { from: 30, to: 30 }, from: 0, to: 5000 }]);
  const all = Array.from({ length: terminal.buffer.normal.length }, (_, row) => textAt(terminal, row));
  assert.deepEqual(all, [
    ...Array.from({ length: 30 }, (_, n) => `new ${4970 + n}`),
    ...Array.from({ length: 19 }, (_, n) => `row ${41 + n}`),
    "",
  ]);
  assert.deepEqual([now(29), now(30), now(49)], [-1, 30, 49]);
  assert.equal(textAt(terminal, marker.line), "row 58");
  assert.ok(old.isDisposed);
  await write(terminal, "more\r\n");
  assert.equal(textAt(terminal, marker.line), "row 58");
});
