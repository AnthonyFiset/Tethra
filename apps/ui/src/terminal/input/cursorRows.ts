// Where the cursor stands on the grid, and what is around it.
//
// Rows are counted from the top of the scrollback, like an xterm marker's
// `line`. A line that is longer than the grid is wide takes several of them.

import type { IBufferCell, Terminal } from "@xterm/xterm";
import type { Gap } from "./lineModel";

/** How many rows of a program's last line are looked at. */
const OUTPUT_ROWS = 4;
/** The most rows a command line is followed over. Output can wrap onto thousands. */
const LINE_ROWS = 64;

export function cursorRow(terminal: Terminal): number {
  const buffer = terminal.buffer.active;
  return buffer.baseY + buffer.cursorY;
}

/**
 * The text in front of the cursor on its row, together with the rows that
 * row wraps from: what a program printed last without ending the line.
 */
export function textBeforeCursor(terminal: Terminal): string {
  const buffer = terminal.buffer.active;
  let y = cursorRow(terminal);
  let line = buffer.getLine(y);
  if (!line) return "";
  let text = line.translateToString(false, 0, buffer.cursorX);
  for (let joined = 0; line.isWrapped && joined < OUTPUT_ROWS; joined++) {
    y -= 1;
    line = buffer.getLine(y);
    if (!line) break;
    text = line.translateToString(false) + text;
  }
  return text;
}

/** What stands on the cursor's row from column `from` on, without blanks at the end. */
export function cursorRowText(terminal: Terminal, from = 0): string {
  const line = terminal.buffer.active.getLine(cursorRow(terminal));
  return line?.translateToString(false, from).trimEnd() ?? "";
}

/** A prompt that the shell draws at the right edge of the row its line begins on. */
export interface EdgePrompt {
  text: string;
  /** How many columns before the edge it begins. */
  columns: number;
}

/** What stands behind the cursor on its row, when that many blanks or more set it off. */
export function edgePrompt(terminal: Terminal, blanks: number): EdgePrompt | null {
  const { cursorX } = terminal.buffer.active;
  const behind = cursorRowText(terminal, cursorX);
  const text = behind.trimStart();
  const before = behind.length - text.length;
  if (text === "" || before < blanks) return null;
  return { text, columns: terminal.cols - cursorX - before };
}

/**
 * The column at which one of `edges` stands on row `y`, or null. The shell
 * takes it away before the line gets there. So the same words in another place,
 * right behind others or in front of the cursor, were typed.
 */
function edgeColumn(
  terminal: Terminal,
  y: number,
  edges: readonly EdgePrompt[],
): number | null {
  const line = terminal.buffer.active.getLine(y);
  const cursor = y === cursorRow(terminal) ? terminal.buffer.active.cursorX : 0;
  for (const { text, columns } of edges) {
    const at = terminal.cols - columns;
    if (!line || at <= cursor) continue;
    if (line.translateToString(false, at).trimEnd() !== text) continue;
    if (line.translateToString(false, at - 1, at) === " ") return at;
  }
  return null;
}

/** A line with the cursor on it, and all the rows it takes. */
export interface CursorLine {
  rows: number;
  /** Its text. Blanks at the end count as far as the cursor. */
  text: string;
  /** The part of it behind the cursor, without blanks at the end. */
  behind: string;
  /** How much of `behind`, at its end, is drawn fainter than the rest of the line. */
  faint: number;
  /** What begins right behind the cursor looks like what stands right in front of it. */
  alike: boolean;
  /** Where a blank may have been typed at the end of a row, and is not in `text`. */
  gaps: readonly Gap[];
}

/**
 * The line that begins on row `from`, without a prompt at the right edge that
 * is one of `edges`. Null when the cursor is on another line, or when the line
 * goes on for longer than anybody's command.
 */
export function cursorLine(
  terminal: Terminal,
  from: number,
  edges: readonly EdgePrompt[] = [],
): CursorLine | null {
  const buffer = terminal.buffer.active;
  const cursor = cursorRow(terminal);
  if (from < 0 || from > cursor || cursor - from > LINE_ROWS) return null;
  let before = "";
  let behind = "";
  let y = from;
  let end = terminal.cols;
  const gaps: Gap[] = [];
  for (;;) {
    const line = buffer.getLine(y);
    if (!line) return null;
    end = edgeColumn(terminal, y, edges) ?? lineColumns(terminal, y);
    const split = y < cursor ? end : y > cursor ? 0 : Math.min(buffer.cursorX, end);
    before += line.translateToString(false, 0, split);
    behind += line.translateToString(false, split, end);
    if (leavesLastColumn(terminal, y)) {
      gaps.push({ at: before.length + behind.length, behind: y >= cursor });
    }
    if (!goesOn(terminal, y, y < cursor, edges)) break;
    y += 1;
  }
  if (y < cursor) return null;
  behind = behind.trimEnd();
  const faint = faintAtEnd(terminal, y, end, behind);
  const alike = behind !== "" && looksAlike(terminal, cursor);
  return { rows: y - from + 1, text: before + behind, behind, faint, alike, gaps };
}

/** The cells on both sides of the cursor on row `y` have something in them, drawn the same way. */
function looksAlike(terminal: Terminal, y: number): boolean {
  const buffer = terminal.buffer.active;
  const line = buffer.getLine(y);
  const after = line?.getCell(buffer.cursorX);
  let x = buffer.cursorX - 1;
  // The second column of a wide character has nothing of its own.
  if (line?.getCell(x)?.getWidth() === 0) x -= 1;
  const before = x < 0 ? undefined : line?.getCell(x);
  if (!before || !after || after.getChars().trim() === "") return false;
  return look(before) === look(after);
}

function look(cell: IBufferCell): string {
  return [
    cell.getFgColorMode(),
    cell.getFgColor(),
    cell.getBgColorMode(),
    cell.getBgColor(),
    cell.isBold(),
    cell.isDim(),
    cell.isItalic(),
    cell.isUnderline(),
    cell.isInverse(),
  ].join();
}

/**
 * Shells draw what they only suggest fainter than what was typed: dimmed, in
 * the palette's bright black, or in one of its greys.
 */
function isFaint(cell: IBufferCell): boolean {
  const color = cell.getFgColor();
  return (
    cell.isDim() !== 0 || (cell.isFgPalette() && (color === 8 || (color >= 232 && color <= 250)))
  );
}

/**
 * How many characters of `behind`, which ends on row `last` in front of column
 * `end`, are faint up to its end. None when the character in front of those is
 * faint as well: then the cursor stands within text of that colour.
 */
function faintAtEnd(terminal: Terminal, last: number, end: number, behind: string): number {
  const buffer = terminal.buffer.active;
  let faint = 0;
  let columns = end;
  for (let y = last; y >= 0; y--, columns = y < 0 ? 0 : lineColumns(terminal, y)) {
    const line = buffer.getLine(y);
    for (let x = columns - 1; line && x >= 0; x--) {
      const cell = line.getCell(x);
      const chars = cell?.getChars() ?? "";
      if (!cell || cell.getWidth() === 0) continue;
      if (faint === 0 && chars.trim() === "") continue;
      if (!isFaint(cell)) return faint;
      if (faint >= behind.length) return 0;
      faint += chars.length || 1;
    }
  }
  return 0;
}

/**
 * Whether the line on row `y` goes on in the next. xterm marks a row that the
 * one above wrapped onto, but zsh clears each row it reaches, and that takes
 * the mark off. It does so only when the row above is full to its last
 * column. `certain`: the cursor is further down, so there is a next row.
 */
function goesOn(
  terminal: Terminal,
  y: number,
  certain: boolean,
  edges: readonly EdgePrompt[],
): boolean {
  const next = terminal.buffer.active.getLine(y + 1);
  if (!next) return false;
  if (next.isWrapped) return true;
  if (!isFullRow(terminal, y, edges)) return false;
  return certain || next.translateToString(true).trim() !== "";
}

/** Something stands in the row's last column, and that is not a prompt. */
function isFullRow(terminal: Terminal, y: number, edges: readonly EdgePrompt[]): boolean {
  const last = terminal.buffer.active.getLine(y)?.getCell(terminal.cols - 1);
  if (!last || (last.getChars() === "" && last.getWidth() !== 0)) return false;
  return edgeColumn(terminal, y, edges) === null;
}

/**
 * The line of row `y` may go on in the next, as far as that row tells. Not when
 * it ends in blanks: zsh fills the row of unfinished output with them before it
 * draws its prompt below.
 */
export function mayGoOn(
  terminal: Terminal,
  y: number,
  edges: readonly EdgePrompt[] = [],
): boolean {
  const text = terminal.buffer.active.getLine(y)?.translateToString(false) ?? "";
  return isFullRow(terminal, y, edges) && !text.endsWith("  ");
}

/**
 * One of the `rows` rows from `from` on ends in blanks, and the next is taken to
 * carry it on. The command may as well have a line break there: where one is
 * put into a line that was wrapped, the shell writes blanks over the rest of
 * the row, and the next keeps the mark of a wrapped one.
 */
export function mayBreak(terminal: Terminal, from: number, rows: number): boolean {
  const buffer = terminal.buffer.active;
  for (let y = from; y < from + rows - 1; y++) {
    if (buffer.getLine(y)?.translateToString(false).endsWith("  ")) return true;
  }
  return false;
}

/**
 * A character that is two columns wide did not fit into the last one of the row.
 * The terminal leaves that column empty, and the shells fill it with a blank.
 * When the blank was typed there, zsh takes the mark of a wrapped row off.
 */
function leavesLastColumn(terminal: Terminal, y: number): boolean {
  const buffer = terminal.buffer.active;
  const last = buffer.getLine(y)?.getCell(terminal.cols - 1);
  const next = buffer.getLine(y + 1);
  if (!last || !next?.isWrapped || last.getWidth() !== 1) return false;
  return last.getChars() === "" || (last.getChars() === " " && next.getCell(0)?.getWidth() === 2);
}

/** How many columns of row `y` the line takes when it goes on in the next. */
function lineColumns(terminal: Terminal, y: number): number {
  return terminal.cols - (leavesLastColumn(terminal, y) ? 1 : 0);
}

/** How many rows above the cursor's row its line begins. */
export function rowsWrapped(terminal: Terminal): number {
  const buffer = terminal.buffer.active;
  const row = cursorRow(terminal);
  let first = row;
  while (first > 0 && row - first < LINE_ROWS && buffer.getLine(first)?.isWrapped) first -= 1;
  return row - first;
}

/**
 * The last row that starts with `text` and from which the line goes on to the
 * cursor, the cursor's own row included. Null when there is none.
 */
export function lastRowStarting(
  terminal: Terminal,
  text: string,
  edges: readonly EdgePrompt[] = [],
): number | null {
  const buffer = terminal.buffer.active;
  const cursor = cursorRow(terminal);
  for (let y = cursor; y >= 0 && cursor - y <= LINE_ROWS; y--) {
    if (y < cursor && !goesOn(terminal, y, true, edges)) return null;
    if (buffer.getLine(y)?.translateToString(false).startsWith(text)) return y;
  }
  return null;
}

/** Nothing is on the screen below the cursor's line: no menu and no picker. */
export function nothingBelow(
  terminal: Terminal,
  edges: readonly EdgePrompt[] = [],
): boolean {
  const buffer = terminal.buffer.active;
  const cursor = cursorRow(terminal);
  const below = cursor + (cursorLine(terminal, cursor, edges)?.rows ?? 1);
  for (let y = below; y < buffer.baseY + terminal.rows; y++) {
    if (buffer.getLine(y)?.translateToString(true).trim()) return false;
  }
  return true;
}

/**
 * How many rows the cursor stands below `row`. The rows that only carry on a
 * line from the row above are not counted. Negative when it stands above.
 */
export function rowsBelow(
  terminal: Terminal,
  row: number,
  edges: readonly EdgePrompt[] = [],
): number {
  const cursor = cursorRow(terminal);
  if (cursor <= row) return cursor - row;
  let count = 0;
  for (let y = row; y < cursor; y++) {
    if (!goesOn(terminal, y, true, edges)) count += 1;
  }
  return count;
}
