import assert from "node:assert/strict";
import { test } from "node:test";
import { Terminal } from "@xterm/xterm";
import { MarkerCheck, ScrollbackRows, type RowAnchor } from "../blockStore";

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

test("a held row is where its text is, through long output, every width and every height", async () => {
  for (let seed = 1; seed <= 10; seed++) {
    const next = numbers(seed);
    const terminal = open(40, 10, 60 + next(200));
    const rows = new ScrollbackRows(terminal);
    const check = new MarkerCheck(terminal);
    const held: Array<{ anchor: RowAnchor; text: string }> = [];
    let line = 0;
    for (let step = 0; step < 40; step++) {
      const what = next(10);
      if (what < 6) {
        for (let n = 1 + next(12); n > 0; n--) {
          await write(terminal, `<${line++}>${"x".repeat(next(90))}\r\n`);
        }
        check.follow();
      } else if (what < 9) {
        terminal.resize(20 + next(50), 5 + next(20));
        rows.shift(check.missing() ?? 0);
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
