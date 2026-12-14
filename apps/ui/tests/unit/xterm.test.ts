// The real xterm.js (its parser, buffer, markers and parser hooks) runs under
// Node without a DOM. This is how to test logic that needs a terminal:
//
//   - create it with `allowProposedApi: true` and never call open(): opening
//     is the only step that needs a document;
//   - write() is asynchronous: wait for its callback before reading the buffer;
//   - dispose() it when the test ends.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import { SyncClearFilter } from "@ui/terminal/syncFilter";

/** A terminal that exists only as a parser and a buffer, disposed with the test. */
function createTerminal(t: TestContext, cols: number, rows: number, scrollback = 1000): Terminal {
  const terminal = new Terminal({ cols, rows, scrollback, allowProposedApi: true });
  t.after(() => terminal.dispose());
  return terminal;
}

/** Resolves once xterm has parsed `data` into the buffer. */
function write(terminal: Terminal, data: string | Uint8Array): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

/** Text of one buffer line; line 0 is the oldest line still in the scrollback. */
function lineText(terminal: Terminal, line: number): string | undefined {
  return terminal.buffer.active.getLine(line)?.translateToString(true);
}

test("written text and control sequences land in the buffer", async (t) => {
  const terminal = createTerminal(t, 40, 6);
  await write(terminal, "one\r\ntwo\r\n\u001b[31mred\u001b[0m");

  assert.equal(lineText(terminal, 0), "one");
  assert.equal(lineText(terminal, 1), "two");
  assert.equal(lineText(terminal, 2), "red");
  assert.equal(terminal.buffer.active.cursorY, 2);
  assert.equal(terminal.buffer.active.cursorX, 3);
  const cell = terminal.buffer.active.getLine(2)?.getCell(0);
  assert.equal(cell?.isFgPalette(), true);
  assert.equal(cell?.getFgColor(), 1, "red is palette colour 1");
});

test("a marker follows its line while the screen scrolls, until the line is trimmed", async (t) => {
  const terminal = createTerminal(t, 20, 4, 6); // the buffer holds 4 rows + 6 lines of scrollback
  await write(terminal, "one\r\ntwo\r\nthree");
  const marker = terminal.registerMarker(-1); // one line above the cursor
  let disposed = false;
  marker.onDispose(() => (disposed = true));
  assert.equal(lineText(terminal, marker.line), "two");

  for (let i = 0; i < 6; i++) await write(terminal, `\r\nfill ${i}`);
  assert.ok(terminal.buffer.active.baseY > 0, "the screen has scrolled");
  assert.equal(lineText(terminal, marker.line), "two");
  assert.equal(disposed, false);

  for (let i = 6; i < 12; i++) await write(terminal, `\r\nfill ${i}`);
  assert.equal(disposed, true, "its line has left the scrollback");
  assert.equal(marker.line, -1);
});

test("an OSC handler runs in stream order, after the text before it and before the text after it", async (t) => {
  const terminal = createTerminal(t, 40, 4);
  const seen: Array<{ payload: string; lineSoFar: string | undefined }> = [];
  terminal.parser.registerOscHandler(133, (payload) => {
    seen.push({ payload, lineSoFar: lineText(terminal, 0) });
    return true;
  });

  // Both string terminators, and one mark cut in two by the end of a write.
  terminal.write("before\u001b]133;A\u0007after\u001b]13");
  await write(terminal, "3;C;key=value\u001b\\end");

  assert.deepEqual(seen, [
    { payload: "A", lineSoFar: "before" },
    { payload: "C;key=value", lineSoFar: "beforeafter" },
  ]);
  assert.equal(lineText(terminal, 0), "beforeafterend", "a handled mark leaves no text behind");
});

test("the synchronized-output filter keeps the scrollback through a full redraw", async (t) => {
  const encoder = new TextEncoder();
  // What a full-screen program sends to repaint: erase the screen and the
  // scrollback, then draw, all inside one synchronized frame.
  const redraw = "\u001b[?2026h\u001b[2J\u001b[3J\u001b[Hframe\u001b[?2026l";
  const history = Array.from({ length: 10 }, (_, i) => `line ${i}\r\n`).join("");

  const terminal = createTerminal(t, 20, 4);
  const filter = new SyncClearFilter();
  const feed = (text: string) => write(terminal, filter.push(encoder.encode(text)));

  await feed(history);
  const scrolledBy = terminal.buffer.active.baseY;
  assert.ok(scrolledBy > 0);

  await feed(redraw);
  assert.equal(terminal.buffer.active.baseY, scrolledBy, "the scrollback is still there");
  assert.equal(lineText(terminal, 0), "line 0");
  assert.equal(lineText(terminal, scrolledBy), "frame", "and the screen shows the new frame");

  // The same bytes without the filter: xterm obeys and the history is gone.
  const unfiltered = createTerminal(t, 20, 4);
  await write(unfiltered, history + redraw);
  assert.equal(unfiltered.buffer.active.baseY, 0);
  assert.equal(lineText(unfiltered, 0), "frame");

  // Outside a frame the filter lets the erase through (what `clear` sends).
  await feed("\u001b[3J");
  assert.equal(terminal.buffer.active.baseY, 0);
});
