/**
 * Puts rows into the scrollback of a terminal.
 *
 * xterm has no call for that. This goes into its buffer, the way its own layout
 * for another width does: the list of rows tells the markers what moved, and
 * everything else that counts rows is put right here. Where an xterm has
 * another inside, nothing is done.
 */

import type { Terminal } from "@xterm/xterm";

interface Line {
  isWrapped: boolean;
  clone(): Line;
}

interface Lines {
  readonly length: number;
  readonly maxLength: number;
  get(row: number): Line | undefined;
  set(row: number, line: Line): void;
  splice(at: number, remove: number, ...lines: Line[]): void;
}

interface NormalBuffer {
  lines: Lines;
  ybase: number;
  ydisp: number;
  y: number;
}

type Cell = [number, number];

interface Core {
  buffers?: { normal?: NormalBuffer };
  /** A row leaves the screen upwards, and an empty one of that look comes in below. */
  scroll?(look: unknown): void;
  _inputHandler?: { _eraseAttrData?(): unknown };
  _bufferService?: { isUserScrolling?: boolean; _onScroll?: { fire(row: number): void } };
  _selectionService?: {
    _model?: { selectionStart?: Cell; selectionEnd?: Cell; isSelectAllActive?: boolean };
    clearSelection?(): void;
  };
  _onCursorMove?: { fire(): void };
}

const coreOf = (terminal: Terminal): Core | undefined =>
  (terminal as unknown as { _core?: Core })._core;

/** The normal screen with its scrollback, as xterm keeps it. */
function bufferOf(terminal: Terminal): NormalBuffer | null {
  const buffer = coreOf(terminal)?.buffers?.normal;
  const fits =
    typeof buffer?.lines?.splice === "function" &&
    typeof buffer.lines.set === "function" &&
    typeof buffer.lines.maxLength === "number" &&
    typeof buffer.ybase === "number" &&
    typeof buffer.ydisp === "number";
  return fits ? buffer : null;
}

/** Whether rows can be put into this terminal. */
export const takesRows = (terminal: Terminal): boolean => bufferOf(terminal) !== null;

/** The margins of the screen. */
export function marginsOf(terminal: Terminal): { top: number; bottom: number } {
  const buffer = coreOf(terminal)?.buffers?.normal as { scrollTop?: number; scrollBottom?: number } | undefined;
  return { top: buffer?.scrollTop ?? 0, bottom: buffer?.scrollBottom ?? terminal.rows - 1 };
}

/** Lets that many rows go from the top of the screen into the scrollback. The
 * cursor stays in its line. */
export function pushRows(terminal: Terminal, count: number): void {
  const core = coreOf(terminal);
  const buffer = bufferOf(terminal);
  const look = core?._inputHandler?._eraseAttrData?.();
  if (!core?.scroll || !buffer || look === undefined) return;
  for (let left = Math.min(count, buffer.y); left > 0; left--) {
    core.scroll(look);
    buffer.y -= 1;
  }
}

/** Rows `from` up to `to` of the other terminal. They take the place of rows
 * `gap.from` up to `gap.to`, and what is left of them goes below those. */
export interface RowsToPut {
  gap: { from: number; to: number };
  from: number;
  to: number;
  /** All of them go below, and nothing is written over. */
  over?: boolean;
}

/**
 * Takes rows `from` up to `to` out of the scrollback; none of them is on the
 * screen. The rows in view stay, if they are no others than those, and a
 * selection stays on its text or goes. Returns where a row of before is now;
 * for one that went, that is the row which is in its place.
 */
export function takeRowsOut(terminal: Terminal, from: number, to: number): (row: number) => number {
  const core = coreOf(terminal);
  const buffer = bufferOf(terminal);
  const count = to - from;
  if (!core || !buffer || count <= 0) return (row) => row;
  const now = (row: number): number => (row < from ? row : Math.max(from, row - count));
  const atBottom = buffer.ydisp >= buffer.ybase;
  const selection = core._selectionService?._model;
  const ends = [selection?.selectionStart, selection?.selectionEnd].filter((end) => end !== undefined);
  const last = terminal.getSelectionPosition()?.end.y ?? -1;
  if (ends.some((end) => end[1] < to) && Math.max(last, ...ends.map((end) => end[1])) >= from) {
    terminal.clearSelection();
  } else if (selection?.isSelectAllActive === true) terminal.clearSelection();
  else for (const end of ends) end[1] = now(end[1]);
  buffer.lines.splice(from, count);
  buffer.ybase -= count;
  buffer.ydisp = atBottom ? buffer.ybase : Math.min(now(buffer.ydisp), buffer.ybase);
  moved(terminal, core, buffer);
  return now;
}

/** Tells xterm that its rows are others now. */
function moved(terminal: Terminal, core: Core, buffer: NormalBuffer): void {
  // New output brings the end into view again, unless the user went up.
  if (core._bufferService && buffer.ydisp >= buffer.ybase) core._bufferService.isUserScrolling = false;
  core._bufferService?._onScroll?.fire(buffer.ydisp);
  // Find keeps the text of rows until the cursor moves.
  core._onCursorMove?.fire();
  terminal.refresh(0, terminal.rows - 1);
}

/** As many at once as a call takes arguments. */
const AT_ONCE = 1000;

/**
 * Puts them in. The gaps are rows as they are before, from the top, and the
 * terminal shows its normal screen. The rows in view stay, a selection stays
 * on its text or goes. Returns where a row of before is now; below zero: the
 * terminal is full, and it was dropped.
 */
export function putRows(
  terminal: Terminal,
  source: Terminal,
  puts: readonly RowsToPut[],
): (row: number) => number {
  const core = coreOf(terminal);
  const buffer = bufferOf(terminal);
  const other = bufferOf(source);
  if (!core || !buffer || !other || puts.length === 0) return (row) => row;
  const { lines } = buffer;
  const inView = buffer.ydisp;
  const atBottom = buffer.ydisp >= buffer.ybase;
  const selection = core._selectionService?._model;
  const ends = [selection?.selectionStart, selection?.selectionEnd].filter((end) => end !== undefined);
  let changed = selection?.isSelectAllActive === true;
  if (ends.length > 0) {
    const first = Math.min(...ends.map((end) => end[1]));
    // One click can select a word that goes on in the next rows.
    const last = terminal.getSelectionPosition()?.end.y ?? Math.max(...ends.map((end) => end[1]));
    changed ||= puts.some(({ gap }) => gap.from <= last && gap.to > first);
  }
  if (changed) terminal.clearSelection();

  /** Where rows went in, as rows of before, and how many. */
  const put: { at: number; count: number }[] = [];
  let dropped = 0;
  for (const { gap, from, to, over } of [...puts].reverse()) {
    const written = over ? 0 : gap.to - gap.from;
    for (let i = 0; i < written; i++) {
      const row = gap.from + i - dropped;
      const line = other.lines.get(from + i);
      if (row >= 0 && line) lines.set(row, line.clone());
    }
    let count = 0;
    for (let end = to; end > from + written; ) {
      const at = gap.to - dropped;
      // No more than there is room for, with all that is above them gone.
      const room = lines.maxLength - lines.length + at;
      const start = Math.max(from + written, end - AT_ONCE, end - room);
      if (at < 0 || start >= end) break;
      const some: Line[] = [];
      for (let row = start; row < end; row++) {
        const line = other.lines.get(row);
        if (line) some.push(line.clone());
      }
      if (!changed) for (const cell of ends) if (cell[1] >= at) cell[1] += some.length;
      const tooMany = Math.max(0, lines.length + some.length - lines.maxLength);
      lines.splice(at, 0, ...some);
      dropped += tooMany;
      count += some.length;
      end = start;
    }
    put.push({ at: gap.to, count });
    // Whether the next row goes on with the one above it, only tmux knew.
    const next = lines.get(gap.to + count - dropped);
    const was = other.lines.get(to);
    if (next && was) next.isWrapped = was.isWrapped;
  }
  const now = (row: number): number =>
    Math.max(-1, put.reduce((at, one) => at + (one.at <= row ? one.count : 0), row) - dropped);

  buffer.ybase = Math.max(0, lines.length - terminal.rows);
  buffer.ydisp = atBottom ? buffer.ybase : Math.max(0, Math.min(now(inView), buffer.ybase));
  moved(terminal, core, buffer);
  return now;
}
