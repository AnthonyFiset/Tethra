// The text of a selection, as it is seen: for a header that stands on rows of
// it the command, and nothing of the prompt that is under it or of what the
// header says beside the command.

import type { IBufferRange, Terminal } from "@xterm/xterm";
import { coveredRows, wordsBetween, type CoveredRows, type ShownCommand } from "./shownRows";

/** xterm's own number for a selection of columns, which Option and a drag make. */
const COLUMNS = 3;

/** Whether the selection is a rectangle. xterm does not say it. */
export function selectsColumns(terminal: Terminal): boolean {
  const own = terminal as { _core?: { _selectionService?: { _activeSelectionMode?: number } } };
  return own._core?._selectionService?._activeSelectionMode === COLUMNS;
}

/** The columns of a row that a selection takes in; null: none. */
export function selectedColumns(
  { start, end }: IBufferRange,
  row: number,
  cols: number,
  columns: boolean,
): { from: number; to: number } | null {
  if (row < start.y || row > end.y) return null;
  const from = columns || row === start.y ? start.x : 0;
  const to = columns || row === end.y ? end.x : cols;
  return from < to ? { from, to } : null;
}

export function selectedText(sessionId: string, terminal: Terminal): string {
  const range = terminal.getSelectionPosition();
  if (!range) return terminal.getSelection();
  const covered = coveredRows(sessionId, terminal, range.start.y, range.end.y);
  if (covered.length === 0) return terminal.getSelection();
  const { start, end } = range;
  const columns = selectsColumns(terminal);
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  let next = 0;
  for (let row = start.y; row <= end.y; row++) {
    while (next < covered.length && covered[next].last < row) next += 1;
    const over: CoveredRows | undefined = covered[next];
    if (over && over.first <= row) {
      const last = Math.min(over.last, end.y);
      if (over.header) lines.push(...commandIn(over.header, over.first, range, terminal.cols, columns));
      else for (let at = row; at <= last; at++) lines.push("");
      row = last;
      continue;
    }
    const at = selectedColumns(range, row, terminal.cols, columns);
    const line = buffer.getLine(row);
    const text = at && line ? line.translateToString(true, at.from, at.to) : "";
    // A row that the terminal broke off the one above it.
    if (!columns && row > start.y && line?.isWrapped && lines.length > 0) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines.join("\n").replace(/ /g, " ");
}

/** The lines of a command that are selected in its header, which begins on row
 * `first`. Where all that the header shows is, it is all of the command. */
function commandIn(
  { command, words, lines }: ShownCommand,
  first: number,
  range: IBufferRange,
  cols: number,
  columns: boolean,
): string[] {
  const text: string[] = [];
  let whole = true;
  let before: { to: number } | null = null;
  for (const line of lines) {
    const at = selectedColumns(range, first + line.row, cols, columns);
    const part = at && wordsBetween(line, at.from, at.to);
    whole &&= line.from === line.to || (part?.from === line.from && part.to === line.to);
    // Above the selection or below it.
    if (first + line.row < range.start.y || first + line.row > range.end.y) continue;
    const shown = part ? words.slice(part.from, part.to) : "";
    const goesOn = !columns && before !== null && before.to === line.from;
    if (goesOn) text[text.length - 1] += shown;
    else text.push(shown);
    before = line;
  }
  return whole ? command.split("\n") : text;
}
