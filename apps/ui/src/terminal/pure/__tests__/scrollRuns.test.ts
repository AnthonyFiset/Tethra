import assert from "node:assert/strict";
import { test } from "node:test";

import { createScrollRuns, rowsPassedOver, type Stop } from "../scrollRuns";

const bytes = (text: string): Uint8Array => new TextEncoder().encode(text);
/** The stops in `text` when it comes in pieces of `size`, counted from its
 * start. */
function stopsIn(text: string, size = text.length, redraws = true): Stop[] {
  const runs = createScrollRuns();
  const all = bytes(text);
  const found: Stop[] = [];
  for (let at = 0; at < all.length; at += size) {
    for (const stop of runs.read(all.subarray(at, at + size), redraws)) {
      found.push({ ...stop, at: stop.at + at });
    }
  }
  return found;
}
const kinds = (stops: Stop[]): string[] => stops.map(({ kind }) => kind).filter((kind) => kind !== "rest");

test("one line feed at a time is no stop", () => {
  for (const size of [1, 3, 100]) assert.deepEqual(kinds(stopsIn("a\r\nb\r\nc\x1b[K\r\nd", size)), []);
});

test("several in a row are one, with the row they began on", () => {
  const text = "text\x1b[1;12r\x1b[12;1H\n\n\n\nmore";
  assert.deepEqual(stopsIn(text), [
    { kind: "rest", at: 4 },
    { kind: "scrolled", at: text.indexOf("more"), lines: 4, from: 11 },
  ]);
});

test("that is so wherever the output is cut", () => {
  const text = "text\x1b[12d\n\n\n\nmore\x1b[?25l\x1b[H$ ls\r\nfile\x1b[12d\n\n\nend";
  const scrolls = (stops: Stop[]): Stop[] => stops.filter(({ kind }) => kind === "scrolled");
  const whole = scrolls(stopsIn(text));
  assert.deepEqual(
    whole.map((stop) => stop.kind === "scrolled" && [stop.lines, stop.from]),
    [[4, 11], [3, 11]],
  );
  for (let size = 1; size < text.length; size++) {
    assert.deepEqual(scrolls(stopsIn(text, size)), whole, `pieces of ${size}`);
    assert.deepEqual(kinds(stopsIn(text, size)), ["scrolled", "redraw", "scrolled"], `pieces of ${size}`);
  }
});

test("the whole screen drawn again is a stop only where it is asked for", () => {
  const text = "a\x1b[?25l\x1b[Hb";
  assert.deepEqual(kinds(stopsIn(text)), ["redraw"]);
  assert.deepEqual(kinds(stopsIn(text, text.length, false)), []);
});

test("a screen that begins in colour is drawn again, too", () => {
  // What tmux 3.7b sends when the first character of the screen has a look.
  for (const look of ["\x1b[36m", "\x1b[1m\x1b[38:2::1:2:3m", "\x1b(0", "\x0e", "\x1b[4m\x1b]8;id=a;https://example.com/\x1b\\"]) {
    const text = `a\x1b[?25l${look}\x1b[Ha6\x1b[39m\x1b[K`;
    assert.deepEqual(stopsIn(text).filter(({ kind }) => kind === "redraw"), [{ kind: "redraw", at: 1 }], look);
    assert.deepEqual(kinds(stopsIn(text.replace("\x1b[H", "\x1b[2;1H"))), [], look);
  }
  const text = "a\x1b[?25l\x1b[1m\x1b[36m\x1b[Ha6";
  for (let size = 1; size < text.length; size++) assert.deepEqual(kinds(stopsIn(text, size)), ["redraw"], `pieces of ${size}`);
});

test("rows were passed over only where more went up than had been drawn", () => {
  const screen = { top: 0, bottom: 11 };
  // The cursor rested on the last row: eleven rows above it are complete.
  assert.equal(rowsPassedOver({ ...screen, rest: 11, from: 11, lines: 11 }), 0);
  assert.equal(rowsPassedOver({ ...screen, rest: 11, from: 11, lines: 14 }), 3);
  // From further up the first line feeds scroll nothing.
  assert.equal(rowsPassedOver({ ...screen, rest: 2, from: 2, lines: 11 }), 0);
  assert.equal(rowsPassedOver({ ...screen, rest: 2, from: 2, lines: 12 }), 1);
  // Between other margins nothing goes to the scrollback.
  assert.equal(rowsPassedOver({ rest: 11, from: 11, lines: 40, top: 1, bottom: 11 }), 0);
});
