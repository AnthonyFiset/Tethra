/**
 * Keeps the text of one cell short.
 *
 * A combining mark has no width, and xterm adds it to the character before it,
 * however many that has. Whoever shows a file with thousands of them on single
 * letters waits for WebKit to draw each of those as one character: the window
 * stands still for half a minute, and with more for longer. tmux has room for
 * 32 bytes in a cell and leaves out what does not fit. So does this, after more
 * than any script or emoji needs.
 */

import type { Terminal } from "@xterm/xterm";

/** In UTF-16 units. The longest emoji has 15, and Unicode itself allows 30
 * marks in a row where text has to be kept in pieces. */
const CELL_TEXT_MAX = 32;

interface Line {
  _combined: Record<number, string>;
  addCodepointToCell(index: number, codePoint: number, width: number): void;
}

const limited = new WeakSet<Line>();

/** For the rows of every terminal, once there is one. */
export function limitMarks(terminal: Terminal): void {
  const core = (terminal as unknown as { _core?: { buffer?: { lines?: { get(row: number): Line | undefined } } } })._core;
  const row = core?.buffer?.lines?.get(0);
  const lines = row && (Object.getPrototypeOf(row) as Line);
  if (!lines?.addCodepointToCell || limited.has(lines)) return;
  limited.add(lines);
  const add = lines.addCodepointToCell;
  lines.addCodepointToCell = function (this: Line, index, codePoint, width) {
    const before = this._combined[index];
    // The width counts all the same: it says how far the cursor goes.
    add.call(this, index, codePoint, width);
    if (before && this._combined[index].length > CELL_TEXT_MAX) this._combined[index] = before;
  };
}
