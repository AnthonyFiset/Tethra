// Find in a terminal.
//
// It looks in what is seen: the rows as they are drawn and, where a header
// covers the rows a command was typed on, the command in that header. The prompt
// under it is text that nobody can see. xterm's own search reads the rows alone.

import type { IBufferLine, IDecoration, IMarker, Terminal } from "@xterm/xterm";
import { columnOf, type CoveredRows } from "./shownRows";
import type { SearchDecorations } from "./theme";

/** Rows of the terminal's buffer. `to` is the last one. */
export interface Rows {
  from: number;
  to: number;
}

/** A match, in cells. */
export interface FindMatch {
  row: number;
  col: number;
  /** To the end of the match. Over the end of a row it goes on in the first
   * cell of the next one. */
  cells: number;
  /** A header stands on its row, and marks it. */
  covered: boolean;
}

export interface FindSource {
  terminal: Terminal;
  covered(first: number, last: number): CoveredRows[];
  colours(): SearchDecorations;
  /** The rows to look in; null: in none. */
  rows?: () => Rows | null;
  /** Which match it is at, from 0 on, and how many there are. */
  found(at: number, count: number): void;
  /** Marks on rows that a header covers are others now. */
  marked(): void;
}

/** After output that came while a text is looked for. Output that does not end
 * is looked at now and then all the same. */
const AGAIN_MS = 200;
const AGAIN_AT_LEAST_MS = 1000;
/** Screens above and below what is shown whose matches are marked. */
const MARKED_SCREENS = 2;

/** `text` without its letters being large or small, and as long as it was. */
function folded(text: string): string {
  const lower = text.toLowerCase();
  if (lower.length === text.length) return lower;
  return Array.from(text, (one) => {
    const small = one.toLowerCase();
    return small.length === one.length ? small : one;
  }).join("");
}

/** Every character of it has one cell. */
const ONE_CELL_EACH = /^[ -ÿ]*$/;

/** The cell that the character at the string index `at` of a row is in. */
function cellAt(line: IBufferLine, text: string, at: number): number {
  if (ONE_CELL_EACH.test(text)) return at;
  let index = 0;
  for (let col = 0; col < line.length; col++) {
    const cell = line.getCell(col);
    if (!cell || cell.getWidth() === 0) continue;
    if (index >= at) return col;
    index += cell.getChars().length || 1;
  }
  return line.length;
}

/** Where `what` is in `text`: no two matches have a character in common. */
function* placesOf(text: string, what: string): Generator<number> {
  for (let at = text.indexOf(what); at >= 0; at = text.indexOf(what, at + what.length)) yield at;
}

/** The row that has the character at a string index of the whole line. */
function rowAt<R extends { from: number }>(rows: readonly R[], at: number): R {
  let low = 0;
  let high = rows.length;
  // A file without a line break is one line of thousands of rows.
  while (high - low > 1) {
    const middle = (low + high) >> 1;
    if (rows[middle].from <= at) low = middle;
    else high = middle;
  }
  return rows[low];
}

/** All matches on rows `rows.from` to `rows.to`, top to bottom. */
export function matchesOf(
  terminal: Terminal,
  covered: readonly CoveredRows[],
  query: string,
  caseSensitive: boolean,
  rows: Rows,
): FindMatch[] {
  const found: FindMatch[] = [];
  if (query === "") return found;
  const { cols } = terminal;
  const buffer = terminal.buffer.active;
  const what = caseSensitive ? query : folded(query);
  const read = (text: string): string => (caseSensitive ? text : folded(text));
  const distance = (row: number, col: number, endRow: number, endCol: number): number =>
    (endRow - row) * cols + endCol - col;

  let next = 0;
  const last = Math.min(rows.to, buffer.length - 1);
  for (let row = Math.max(0, rows.from); row <= last; row++) {
    while (next < covered.length && covered[next].last < row) next += 1;
    const over = covered[next];
    if (over && over.first <= row) {
      const { header } = over;
      if (header && row === Math.max(over.first, rows.from)) {
        for (const at of placesOf(read(header.words), what)) {
          const end = at + what.length;
          const starts = header.lines.find((line) => line.from <= at && at < line.to);
          const ends = header.lines.find((line) => line.from < end && end <= line.to);
          if (!starts || !ends) continue;
          const col = columnOf(starts, at);
          const cells = distance(starts.row, col, ends.row, columnOf(ends, end));
          found.push({ row: over.first + starts.row, col, cells, covered: true });
        }
      }
      row = Math.min(over.last, last);
      continue;
    }
    // A line with the rows that the terminal broke it onto.
    const lines: { row: number; line: IBufferLine; text: string; from: number }[] = [];
    let text = "";
    for (let at = row; at <= last && !(over && at >= over.first); at++) {
      const line = buffer.getLine(at);
      if (!line || (at > row && !line.isWrapped)) break;
      const own = line.translateToString(false);
      lines.push({ row: at, line, text: own, from: text.length });
      text += own;
    }
    row += Math.max(0, lines.length - 1);
    for (const at of placesOf(read(text.trimEnd()), what)) {
      const end = at + what.length;
      const starts = rowAt(lines, at);
      const ends = rowAt(lines, end - 1);
      const col = cellAt(starts.line, starts.text, at - starts.from);
      const endCol = cellAt(ends.line, ends.text, end - ends.from);
      const cells = distance(starts.row, col, ends.row, endCol);
      found.push({ row: starts.row, col, cells, covered: false });
    }
  }
  return found;
}

/** The last match on or above `row`, else the first one below it; -1 where there
 * is none. */
export function lastUpTo(matches: readonly FindMatch[], row: number): number {
  let low = 0;
  let high = matches.length;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (matches[middle].row <= row) low = middle + 1;
    else high = middle;
  }
  return low > 0 ? low - 1 : matches.length > 0 ? 0 : -1;
}

export interface TerminalFind {
  /** Looks for what was typed so far: from where the last step led to, or from
   * the end of what is on screen, upwards. Returns whether there is any. */
  look(query: string, caseSensitive: boolean): boolean;
  /** Goes to the next match, down (1) or up (-1), and over the last one to the
   * first. */
  step(query: string, caseSensitive: boolean, by: 1 | -1): boolean;
  /** The matches that a header on those rows marks, and the one it is at. */
  marksIn(first: number, last: number): { match: FindMatch; at: boolean }[];
  clear(): void;
  dispose(): void;
}

export function createFind(source: FindSource): TerminalFind {
  const { terminal } = source;
  let query = "";
  let caseSensitive = false;
  let matches: FindMatch[] = [];
  let at = -1;
  /** Follows the last row there was when the matches were looked up: what the
   * scrollback has lost since, they are too far down. */
  let foot: { marker: IMarker; row: number } | null = null;
  /** Where what is typed is looked for from. */
  let start: IMarker | null = null;
  /** The marks in the rows, by the match they are of. */
  const marks = new Map<number, IDecoration[]>();
  /** The rows that have their marks, as of `matches`. */
  let marked: Rows | null = null;
  let timer: number | undefined;
  let due = 0;

  const markerAt = (row: number): IMarker | null => {
    const { baseY, cursorY } = terminal.buffer.active;
    return terminal.registerMarker(row - baseY - cursorY) ?? null;
  };
  /** Rows that have gone above the matches. */
  const gone = (): number | null =>
    foot === null ? 0 : foot.marker.isDisposed ? null : foot.row - foot.marker.line;
  const endOfScreen = (): number => terminal.buffer.active.viewportY + terminal.rows - 1;

  function unmark(): void {
    for (const own of marks.values()) for (const mark of own) mark.dispose();
    marks.clear();
    marked = null;
  }

  /** Marks one match. A header marks its own. */
  function markOne(i: number, moved: number, colours: SearchDecorations): void {
    const match = matches[i];
    if (!match || match.covered) return;
    const { cols } = terminal;
    const active = i === at;
    const border = active ? colours.activeMatchBorder : colours.matchBorder;
    const own: IDecoration[] = [];
    let { row, col, cells } = match;
    for (; cells > 0; row += 1, col = 0) {
      const width = Math.min(cols - col, cells);
      cells -= width;
      const marker = markerAt(row - moved);
      const decoration =
        marker &&
        terminal.registerDecoration({
          marker,
          x: col,
          width,
          backgroundColor: active ? colours.activeMatchBackground : colours.matchBackground,
        });
      if (!marker || !decoration) continue;
      decoration.onDispose(() => marker.dispose());
      decoration.onRender((element) => {
        element.classList.add("tethra-find-match");
        element.style.outline = `1px solid ${border}`;
      });
      own.push(decoration);
    }
    marks.set(i, own);
  }

  /** Marks a match anew that is, or was, the one it is at. */
  function remark(i: number): void {
    const moved = gone();
    if (moved === null || !marks.has(i)) return;
    for (const mark of marks.get(i) ?? []) mark.dispose();
    markOne(i, moved, source.colours());
  }

  /** Marks the matches around what is on screen. */
  function mark(): void {
    const moved = gone();
    if (matches.length === 0 || moved === null) return;
    const { rows } = terminal;
    const top = terminal.buffer.active.viewportY + moved;
    const near = { from: top - rows, to: top + 2 * rows };
    if (marked && marked.from <= Math.max(0, near.from) && near.to <= marked.to) return;
    unmark();
    marked = { from: Math.max(0, top - MARKED_SCREENS * rows), to: top + (MARKED_SCREENS + 1) * rows };
    const colours = source.colours();
    for (let i = Math.max(0, lastUpTo(matches, marked.from - 1)); i < matches.length; i++) {
      if (matches[i].row > marked.to) break;
      markOne(i, moved, colours);
    }
  }

  /** Reads the rows anew. */
  function read(): void {
    unmark();
    foot?.marker.dispose();
    const row = terminal.buffer.active.length - 1;
    const marker = markerAt(row);
    foot = marker && { marker, row };
    const all = { from: 0, to: row };
    const rows = source.rows ? source.rows() : all;
    matches = rows
      ? matchesOf(terminal, source.covered(rows.from, rows.to), query, caseSensitive, rows)
      : [];
  }

  function go(to: number, scroll = true): boolean {
    const before = at;
    at = to;
    // After `read` there are no marks, and all of them are made below.
    remark(before);
    remark(to);
    const match = matches[to];
    if (match) {
      const row = match.row - (gone() ?? 0);
      terminal.select(match.col, row, match.cells);
      const top = terminal.buffer.active.viewportY;
      // The header of a long command may stand on the first row.
      const hidden = row < top || (row === top && top > 0) || row > endOfScreen();
      if (scroll && hidden) terminal.scrollLines(row - top - Math.floor(terminal.rows / 2));
    } else {
      terminal.clearSelection();
    }
    mark();
    source.found(at, matches.length);
    source.marked();
    return match !== undefined;
  }

  function again(): void {
    timer = undefined;
    due = 0;
    if (query === "") return;
    const moved = gone();
    const before = matches[at];
    read();
    if (!before || moved === null) at = before ? lastUpTo(matches, endOfScreen()) : -1;
    else {
      const row = before.row - moved;
      const same = matches.findIndex((match) => match.row === row && match.col === before.col);
      at = same >= 0 ? same : lastUpTo(matches, Math.max(0, row));
    }
    mark();
    source.found(at, matches.length);
    source.marked();
  }

  function changed(): void {
    if (query === "") return;
    const now = performance.now();
    due ||= now + AGAIN_AT_LEAST_MS;
    window.clearTimeout(timer);
    timer = window.setTimeout(again, Math.max(0, Math.min(AGAIN_MS, due - now)));
  }

  function clear(): void {
    window.clearTimeout(timer);
    timer = undefined;
    due = 0;
    query = "";
    matches = [];
    at = -1;
    unmark();
    foot?.marker.dispose();
    foot = null;
    start?.dispose();
    start = null;
    source.marked();
  }

  const heard = [
    terminal.onWriteParsed(changed),
    terminal.onResize(changed),
    terminal.onRender(mark),
  ];

  return {
    look(text, exact) {
      if (text === "") {
        clear();
        return false;
      }
      start ??= markerAt(endOfScreen());
      query = text;
      caseSensitive = exact;
      read();
      const from = !start || start.isDisposed ? endOfScreen() : start.line;
      return go(lastUpTo(matches, from));
    },
    step(text, exact, by) {
      if (text === "") return false;
      if (text !== query || exact !== caseSensitive || at < 0) return this.look(text, exact);
      if (matches.length === 0) return false;
      const there = go((at + by + matches.length) % matches.length);
      start?.dispose();
      start = markerAt(matches[at].row - (gone() ?? 0));
      return there;
    },
    marksIn(first, last) {
      const moved = gone();
      if (moved === null || matches.length === 0) return [];
      const found: { match: FindMatch; at: boolean }[] = [];
      for (let i = Math.max(0, lastUpTo(matches, first + moved - 1)); i < matches.length; i++) {
        const match = matches[i];
        const row = match.row - moved;
        if (row > last) break;
        if (match.covered && row >= first) found.push({ match: { ...match, row }, at: i === at });
      }
      return found;
    },
    clear,
    dispose() {
      clear();
      for (const one of heard) one.dispose();
    },
  };
}
