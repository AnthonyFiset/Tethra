// Decisions of the blocks UI that need no DOM: they read terminal rows and the
// block snapshot and return plain values, so they can be checked under Node
// against a real xterm buffer. The tracker (blocks.ts) places commands with
// them and the overlay draws what `planChrome` returns.

import type { Terminal } from "@xterm/xterm";
import type { BlockChromeEntry, BlockChromeSnapshot, BlocksText, BlockText } from "./blocks";
import { cellsOf, charactersOf } from "./pure/characters";
import { displaySafe } from "./pure/displaySafe";

/** Where a block's label came from. */
export type LabelSource =
  /** The shell reported it and the rows after the prompt show it. */
  | "shell"
  /** The shell reported it; the screen shows it on a later row (a history
   * expansion echoed before it ran). */
  | "shellRelocated"
  /** Read from the rows after the end of the prompt. */
  | "screen"
  | "none";

export interface GridCell {
  /** "" for a cell nothing was written to. Both cells of a character two
   * cells wide hold that character. */
  chars: string;
  inverse: boolean;
  bold: boolean;
}

/**
 * The terminal's normal screen with its scrollback, read by absolute row (the
 * numbering markers use). Never the alternate screen: a full-screen program's
 * rows say nothing about where a prompt or a command is.
 */
export interface GridReader {
  readonly cols: number;
  /** Rows that exist, scrollback included. */
  readonly rowCount: number;
  /**
   * Text of a row from `fromCol` (default 0) up to `endCol` (default: the
   * width). With `trimRight` (the default) trailing blanks are dropped,
   * whether the cells were never written or hold spaces a program printed.
   */
  rowText(row: number, fromCol?: number, trimRight?: boolean, endCol?: number): string;
  /** The row continues the row above it (the terminal wrapped the line). */
  isWrapped(row: number): boolean;
  /** Nothing at all is to be seen on the row: no text, and no bar of colour
   * that a program or a prompt drew with blanks. */
  isEmpty(row: number): boolean;
  cell(row: number, col: number): GridCell | null;
}

export function gridOf(terminal: Terminal): GridReader {
  const buf = terminal.buffer.normal;
  return {
    get cols() {
      return terminal.cols;
    },
    get rowCount() {
      return buf.length;
    },
    rowText(row, fromCol = 0, trimRight = true, endCol) {
      const text = buf.getLine(row)?.translateToString(false, fromCol, endCol) ?? "";
      return trimRight ? text.trimEnd() : text;
    },
    isWrapped: (row) => Boolean(buf.getLine(row)?.isWrapped),
    isEmpty(row) {
      const line = buf.getLine(row);
      if (!line || line.translateToString(true).trim() !== "") return false;
      const cell = buf.getNullCell();
      for (let col = 0; col < line.length; col++) {
        const { length } = line.getCell(col, cell)?.getChars() ?? "";
        if (cell.isInverse() || !cell.isBgDefault()) return false;
        if (length > 0 && (cell.isUnderline() || cell.isStrikethrough())) return false;
      }
      return true;
    },
    cell(row, col) {
      const line = buf.getLine(row);
      let cell = line?.getCell(col);
      if (cell?.getWidth() === 0 && col > 0) cell = line?.getCell(col - 1);
      if (!cell) return null;
      return {
        chars: cell.getChars(),
        inverse: cell.isInverse() !== 0,
        bold: cell.isBold() !== 0,
      };
    },
  };
}

/** A grid that reads every row once. */
export interface CachedGrid extends GridReader {
  /** The rows may read differently now: read them again. */
  forget(): void;
}

/**
 * Keeps what was read from a grid. Scrolling, and a pointer that moves, ask
 * for the same rows again in every frame while none of them changed, so only
 * rows that came into view are read. Whoever sees the terminal parse something
 * or lay its rows out anew has to call `forget`.
 */
export function cachedGrid(grid: GridReader): CachedGrid {
  const texts = new Map<string, string>();
  const wraps = new Map<number, boolean>();
  const empty = new Map<number, boolean>();
  const cells = new Map<string, GridCell | null>();
  return {
    get cols() {
      return grid.cols;
    },
    get rowCount() {
      return grid.rowCount;
    },
    rowText(row, fromCol = 0, trimRight = true, endCol) {
      const key = `${row} ${fromCol} ${trimRight} ${endCol}`;
      let text = texts.get(key);
      if (text === undefined) {
        text = grid.rowText(row, fromCol, trimRight, endCol);
        texts.set(key, text);
      }
      return text;
    },
    isWrapped(row) {
      let wrapped = wraps.get(row);
      if (wrapped === undefined) {
        wrapped = grid.isWrapped(row);
        wraps.set(row, wrapped);
      }
      return wrapped;
    },
    isEmpty(row) {
      let nothing = empty.get(row);
      if (nothing === undefined) {
        nothing = grid.isEmpty(row);
        empty.set(row, nothing);
      }
      return nothing;
    },
    cell(row, col) {
      const key = `${row} ${col}`;
      let cell = cells.get(key);
      if (cell === undefined) {
        cell = grid.cell(row, col);
        cells.set(key, cell);
      }
      return cell;
    },
    forget() {
      texts.clear();
      wraps.clear();
      empty.clear();
      cells.clear();
    },
  };
}

function isBlankCell(cell: GridCell | null): boolean {
  return !cell || cell.chars === "" || cell.chars === " ";
}

/**
 * Whether a typed line goes on from the row above onto `row`: the terminal
 * wrapped it there, or the row above is written up to its last cell, if only
 * with a space (a line editor that breaks long lines itself leaves no wrap
 * flag).
 */
export function lineContinues(grid: GridReader, row: number): boolean {
  if (grid.isWrapped(row)) return true;
  const last = grid.cell(row - 1, grid.cols - 1);
  return last !== null && last.chars !== "";
}

/**
 * A command line as it is compared with screen rows: without white space and
 * without `;`. zle breaks a long line itself, a right prompt follows the
 * command, continuation prompts precede the later rows, and bash reports a
 * compound command with its lines joined by `; `.
 */
export function squeeze(text: string): string {
  return text.replace(/[\s;]+/g, "");
}

function withoutSpace(text: string): string {
  return text.replace(/\s+/g, "");
}

/**
 * Where a right prompt starts on a row, looked for from `fromCol` on: text
 * that ends at the right margin (zsh keeps one cell free there) behind the
 * widest gap of the row. null: there is none.
 */
export function rightPromptCol(
  grid: GridReader,
  row: number,
  fromCol: number,
  freeCells = 1,
): number | null {
  let last = grid.cols - 1;
  while (last >= fromCol && isBlankCell(grid.cell(row, last))) last -= 1;
  if (last < fromCol || last < grid.cols - 1 - freeCells) return null;
  let start: number | null = null;
  let widest = 0;
  let gap = 0;
  for (let col = fromCol; col <= last; col++) {
    gap = isBlankCell(grid.cell(row, col)) ? gap + 1 : 0;
    if (gap <= widest) continue;
    widest = gap;
    start = col + 1;
  }
  return start;
}

/** A right prompt: its text, and how many cells from the right margin it
 * starts (it stays there when the window's width changes). */
export interface RightPrompt {
  text: string;
  fromRight: number;
}

/**
 * The right prompt on the row a prompt ends on, as long as nothing else
 * follows the prompt: text that ends at the right margin, or a few cells
 * before it (its own spaces), well apart from the prompt. What a program
 * prints starts at the cursor; what was typed ahead is nearer to the prompt
 * than to the right prompt.
 */
export function rightPromptAt(grid: GridReader, row: number, endCol: number): RightPrompt | null {
  const col = rightPromptCol(grid, row, endCol, 3);
  if (col === null || col - endCol < 4 || grid.rowText(row, endCol, true, col) !== "") return null;
  return { text: grid.rowText(row, col), fromRight: grid.cols - col };
}

/**
 * Where the typed text on a row has to end because `right` still stands there;
 * undefined: it does not. zsh takes the right prompt away when the line comes
 * near it, so behind a single blank the same text is more likely typed.
 */
export function beforeRightPrompt(
  grid: GridReader,
  row: number,
  fromCol: number,
  right: RightPrompt | null | undefined,
  gap = 2,
): number | undefined {
  if (!right) return undefined;
  const col = grid.cols - right.fromRight;
  if (col - gap < fromCol || grid.rowText(row, col - gap, true, col) !== "") return undefined;
  return grid.rowText(row, col) === right.text ? col : undefined;
}

/** The ways the text of a row may be read as part of a command line; none
 * for a blank row. */
function readingsOf(
  grid: GridReader,
  row: number,
  fromCol: number,
  right: RightPrompt | null | undefined,
): string[] {
  const all = squeeze(grid.rowText(row, fromCol));
  if (all === "") return [];
  const readings = [all];
  const end = beforeRightPrompt(grid, row, fromCol, right, 1) ?? rightPromptCol(grid, row, fromCol);
  if (end !== null) readings.push(squeeze(grid.rowText(row, fromCol, true, end)));
  // bash joins lines that end in a backslash and reports them without it.
  if (all.endsWith("\\")) readings.push(all.slice(0, -1));
  return readings;
}

/** A continuation prompt, or a prompt drawn again in a short form, is not
 * longer than this (white space not counted). */
const SHORT_PROMPT = 24;

/** The places in the squeezed `text` where white space or `;` was left out. */
function gapsOf(text: string): Set<number> {
  const gaps = new Set<number>();
  let at = 0;
  for (const part of text.split(/[\s;]+/)) {
    at += part.length;
    gaps.add(at);
  }
  return gaps;
}

/**
 * `text` as the row `shown` has it. zsh writes the code of a character it
 * cannot draw between angle brackets, `<200d>` inside many an emoji, with eight
 * digits above ffff. Which ones those are depends on the zsh, so only what the
 * row shows in that way is taken for it, and only in the place of that very
 * character. The row can end in the middle of it.
 */
function asSpelled(text: string, shown: string): string {
  for (let at = 0; at < shown.length && at < text.length; at++) {
    if (text[at] === shown[at]) continue;
    const code = text.codePointAt(at) ?? 0;
    const word = `<${code.toString(16).padStart(code > 0xffff ? 8 : 4, "0")}>`;
    const there = shown.slice(at, at + word.length);
    if (code < 0x80 || !word.startsWith(there)) return text;
    text = text.slice(0, at) + word + text.slice(at + String.fromCodePoint(code).length);
    at += word.length - 1;
  }
  return text;
}

/**
 * Whether the rows from (startRow, startCol) down to maxRow show the command
 * line `text` and nothing else. Returns the last row holding part of it, or
 * null.
 *
 * Passed over are a short prefix on every row after the first (a continuation
 * prompt such as `for> `), a right prompt, and on the first row what `before`
 * accepts (the prompt, where its end is not known). The line may break
 * between two rows only where it has white space, where the row is full, or
 * after a backslash. With `cut`, `text` is only the beginning of the line and
 * the row it ends on may go on.
 */
export function flowMatch(
  grid: GridReader,
  startRow: number,
  startCol: number,
  maxRow: number,
  text: string,
  before: ((prefix: string) => boolean) | null,
  cut = false,
  right?: RightPrompt | null,
): number | null {
  const gaps = gapsOf(text);
  const total = squeeze(text).length;
  let rest = squeeze(text);
  let mayBreak = true;
  for (let row = startRow; row <= maxRow; row++) {
    const first = row === startRow;
    const readings = readingsOf(grid, row, first ? startCol : 0, right);
    if (readings.length === 0) {
      if (first && !before) return null;
      continue;
    }
    if (!mayBreak && !lineContinues(grid, row)) return null;
    let matched: string | null = null;
    for (const shown of readings) {
      const maxSkip = first && !before ? 0 : Math.min(first ? shown.length : SHORT_PROMPT, shown.length - 1);
      for (let skip = 0; skip <= maxSkip && matched === null; skip++) {
        if (first && before && skip > 0 && !before(shown.slice(0, skip))) continue;
        const tail = shown.slice(skip);
        const spelled = asSpelled(rest, tail);
        if (spelled !== rest && (spelled.startsWith(tail) || tail.startsWith(spelled))) rest = spelled;
        if (tail === rest || (cut && tail.startsWith(rest))) return row;
        if (rest.startsWith(tail)) matched = tail;
      }
      if (matched !== null) break;
    }
    if (matched === null) return null;
    rest = rest.slice(matched.length);
    mayBreak = gaps.has(total - rest.length) || readings[0].endsWith("\\");
  }
  return null;
}

/**
 * The last row of the typed line `text`, which starts at `from` and has several
 * lines, or null where the rows show another one. Lines at its start and its
 * end can have nothing on them yet, and behind it can be what the shell
 * suggests.
 */
export function endOfLines(
  grid: GridReader,
  from: { row: number; col: number },
  text: string,
  right: RightPrompt | null,
): number | null {
  const lines = text.split("\n").map((line) => line.trim() !== "");
  const last = lines.length - 1;
  const blank = lines.includes(true) ? lines.indexOf(true) : lines.length;
  for (let i = 0; i < blank; i++) {
    const row = from.row + i;
    if (screenInput(grid, row, i === 0 ? from.col : 0, row, right).text !== "") return null;
  }
  if (blank > last) return from.row + last;
  const col = blank === 0 ? from.col : 0;
  const end = flowMatch(grid, from.row + blank, col, grid.rowCount - 1, text, null, true, right);
  return end === null ? null : end + last - lines.lastIndexOf(true);
}

/** The last row of the typed line that is on `row` too. */
export function endOfTyped(grid: GridReader, row: number): number {
  while (row + 1 < grid.rowCount && lineContinues(grid, row + 1)) row += 1;
  return row;
}

/**
 * What the screen shows from (row, col) to the end of the typed line: that
 * row, joined with the rows the line goes on over, without the right prompt.
 */
export function screenInput(
  grid: GridReader,
  row: number,
  col: number,
  maxRow: number,
  right?: RightPrompt | null,
): { text: string; end: number } {
  let end = row;
  const until = beforeRightPrompt(grid, row, col, right);
  let text = grid.rowText(row, col, false, until);
  if (until !== undefined) return { text: text.trimEnd(), end };
  while (end + 1 <= maxRow && lineContinues(grid, end + 1)) {
    end += 1;
    text += grid.rowText(end, 0, false);
  }
  return { text: text.trimEnd(), end };
}

/**
 * The line being typed, from the end of the prompt to its own end, wherever
 * the cursor is in it. Spaces up to the cursor are part of it ("cd " before
 * Tab). null when the cursor is not on that line (a later line of a command
 * of several lines, a question the shell asks below).
 */
export function typedLine(
  grid: GridReader,
  from: { row: number; col: number },
  cursor: { row: number; col: number },
  right: RightPrompt | null,
): string | null {
  if (cursor.row < from.row) return null;
  let text = "";
  let toCursor = 0;
  for (let row = from.row, more = true; more; row++) {
    const start = row === from.row ? from.col : 0;
    let until = row === from.row ? beforeRightPrompt(grid, row, start, right) : undefined;
    // The cursor is beyond its start: the same text was typed there.
    if (until !== undefined && row === cursor.row && cursor.col > until) until = undefined;
    more = until === undefined && row + 1 < grid.rowCount && lineContinues(grid, row + 1);
    let end = until ?? grid.cols;
    // zsh fills the cell a wide character did not fit with an inverse space.
    const last = more ? grid.cell(row, end - 1) : null;
    if (last?.inverse && last.chars === " ") end -= 1;
    if (row === cursor.row) {
      toCursor = text.length + grid.rowText(row, start, false, Math.min(Math.max(start, cursor.col), end)).length;
    }
    if (!more && row < cursor.row) return null;
    text += grid.rowText(row, start, false, end);
  }
  return text.slice(0, Math.max(text.trimEnd().length, toCursor));
}

export interface PlacementInput {
  /** Where the shell said its prompt starts. */
  aRow: number;
  aCol: number;
  /** Where the shell said its prompt ends, when that position can be used. */
  b: { row: number; col: number } | null;
  /** The row the cursor was on when the command started, when it can be used. */
  cRow: number | null;
  /** The last row that exists. */
  lastRow: number;
  /** What the prompt read when the shell had drawn it (`regionText`); null or
   * left out when that is not known. */
  prompt?: readonly string[] | null;
  /** The right prompt that was drawn with it, when there was one. */
  right?: RightPrompt | null;
  /** The command line the shell reported; null when it reported none. */
  text: string | null;
  /** The reported text was cut at the hook's length limit. */
  cut?: boolean;
}

export interface Placement {
  label: string;
  source: LabelSource;
  /** Last row of the prompt region [aRow, end]; null: no row may be replaced. */
  end: number | null;
  /**
   * Which rule decided. "shell": the text follows the end of the prompt.
   * "prefix": it follows what is left of the prompt. "relocated": it is the
   * expansion of what was typed, echoed below. "screen": what the rows show
   * after the prompt became the label. "empty": they show nothing yet.
   * "none": nothing could be placed.
   */
  rule: "shell" | "prefix" | "relocated" | "screen" | "empty" | "none";
  /** The shell reported a text and the rows show another one. */
  disagrees: boolean;
}

/** What zsh asks, below the typed line, about a word it does not know. */
const CORRECTION = /^zsh: correct .* \[nyae\]\?/;
/** A line the shell may have expanded from its history: `!!`, `!$`, `^a^b`. */
const FROM_HISTORY = /!|^\^/;

/**
 * Finds the rows a command's prompt and typed line occupy, and its label.
 *
 * The label is the shell's own text whenever it reported one. The region
 * starts on the row the shell marked as the start of its prompt, never
 * reaches the row the command started on, and is given only where every row
 * in it is accounted for: the prompt, the typed line, a right prompt. Rows
 * that show anything else (what a job in the background printed, a line the
 * shell reported only in part) are not replaced.
 *
 * One label is not the shell's text: zsh may run a corrected line after it
 * has asked. The header then says what the row it replaces says, the line as
 * it was typed, and the question below it stays.
 */
export function placeCommand(grid: GridReader, input: PlacementInput): Placement {
  const { aRow, aCol, cRow } = input;
  const cut = input.cut ?? false;
  const prompt = input.prompt ?? null;
  const reported = input.text !== null && input.text.trim() !== "" ? input.text : null;
  const label = reported ?? "";
  const unplaced = (disagrees: boolean): Placement => ({
    label,
    source: reported === null ? "none" : "shell",
    end: null,
    rule: "none",
    disagrees,
  });
  // A prompt that starts in the middle of a row shares it with the output
  // before it: replacing the row would hide that output.
  if (aCol !== 0) return unplaced(false);
  // An end-of-prompt position at or below the row the command started on is
  // left over from a prompt that was drawn again in fewer rows.
  const marked =
    input.b && input.b.row >= aRow && (cRow === null || input.b.row < cRow) ? input.b : null;
  const maxRow = cRow !== null ? cRow - 1 : Math.min(input.lastRow, (marked?.row ?? aRow) + 40);
  if (maxRow < aRow) return unplaced(false);
  // It is used while the prompt before it still reads as it was drawn. A
  // prompt that fills its row ends there, and the typed line starts below.
  let b =
    marked && (prompt === null || verifyRegion(grid, aRow, prompt, true) === marked.row)
      ? marked
      : null;
  if (b && b.col >= grid.cols && b.row < maxRow) b = { row: b.row + 1, col: 0 };

  if (reported !== null) {
    const placed = (end: number, rule: "shell" | "prefix"): Placement => {
      let last = end;
      while (cut && last < maxRow && lineContinues(grid, last + 1)) last += 1;
      return { label, source: "shell", end: last, rule, disagrees: false };
    };
    // Where the prompt stands the typed line follows its end. Where it was
    // drawn again in another form, or its end is not known, the line is on
    // the prompt's first row, behind what is there of a prompt.
    const end = b
      ? flowMatch(grid, b.row, b.col, maxRow, reported, null, cut, input.right)
      : flowMatch(
          grid,
          aRow,
          0,
          maxRow,
          reported,
          (prefix) => prompt === null || prefix.length <= SHORT_PROMPT,
          cut,
          input.right,
        );
    if (end !== null) return placed(end, b ? "shell" : "prefix");
  }

  const typed = screenInput(grid, b?.row ?? aRow, b?.col ?? 0, maxRow, input.right);
  // A history expansion is echoed below the typed line before it runs.
  if (
    reported !== null &&
    cRow !== null &&
    FROM_HISTORY.test(typed.text) &&
    flowMatch(grid, typed.end + 1, 0, maxRow, reported, null) === maxRow
  ) {
    return { label, source: "shellRelocated", end: maxRow, rule: "relocated", disagrees: false };
  }
  if (!b) return unplaced(false);
  if (typed.text === "") {
    if (reported === null) return unplaced(false);
    return { label, source: "shell", end: b.row, rule: "empty", disagrees: false };
  }
  if (
    reported === null ||
    (typed.end < maxRow && CORRECTION.test(grid.rowText(typed.end + 1)))
  ) {
    return {
      label: typed.text,
      source: "screen",
      end: typed.end,
      rule: "screen",
      disagrees: reported !== null,
    };
  }
  return unplaced(true);
}

/**
 * The text of rows first..last as it is compared later: one string per
 * logical line (a row with the rows the terminal wrapped it onto), without
 * white space, so that a reflow or trailing blanks change nothing. With
 * `lastEndCol` the last row is read up to that column only.
 */
export function regionText(
  grid: GridReader,
  first: number,
  last: number,
  lastEndCol?: number,
): string[] {
  const lines: string[] = [];
  for (let row = first; row <= last; row++) {
    const text = withoutSpace(
      grid.rowText(row, 0, true, row === last ? lastEndCol : undefined),
    );
    if (row > first && grid.isWrapped(row)) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  return lines;
}

/** So many rows with text on them do not read like others by chance. */
const ROWS_THAT_TELL = 3;

/**
 * Whether a screen still shows `before`, the rows of one that was drawn earlier:
 * on their rows, or further up with the first ones gone.
 */
export function showsTheRest(before: readonly string[], now: readonly string[]): boolean {
  const told = before.reduce((count, row) => count + (row === "" ? 0 : 1), 0);
  const enough = Math.min(told, ROWS_THAT_TELL);
  for (let up = 0, left = told; enough > 0 && left >= enough; up++) {
    if (before.every((row, at) => at < up || now[at - up] === row)) return true;
    if (before[up] !== "") left -= 1;
  }
  return false;
}

/**
 * Whether the rows from `first` still read as `expected` (from `regionText`).
 * Returns the last row of the region as it is laid out now, or null when the
 * rows show something else. With `lastIsPrefix` the last line only has to
 * start with the expected text (a prompt with typed text after it).
 *
 * Where one line ends and the next begins may have changed. A line editor
 * breaks a long line itself, so nothing says that its rows are one line; tmux
 * keeps that break in a wider window, or takes it for the end of a full row and
 * joins the two. The text stays the same, in the same order, and nothing else
 * stands on its rows.
 */
export function verifyRegion(
  grid: GridReader,
  first: number,
  expected: readonly string[],
  lastIsPrefix = false,
): number | null {
  if (first < 0 || expected.length === 0) return null;
  let row = first;
  for (let i = 0; i < expected.length; i++) {
    if (row >= grid.rowCount) return null;
    let want = expected[i];
    let got = withoutSpace(grid.rowText(row));
    let end = row;
    for (;;) {
      if (got.length < want.length && end + 1 < grid.rowCount && want.startsWith(got)) {
        const more = withoutSpace(grid.rowText(end + 1));
        // An empty row ends a line, unless the terminal says otherwise.
        if (got === "" || (more === "" && !grid.isWrapped(end + 1))) return null;
        end += 1;
        got += more;
      } else if (want !== "" && got.length > want.length && got.startsWith(want)) {
        if (i + 1 >= expected.length || expected[i + 1] === "") break;
        i += 1;
        want += expected[i];
      } else break;
    }
    const prefix = lastIsPrefix && i === expected.length - 1;
    if (prefix ? !got.startsWith(want) : got !== want) return null;
    row = end + 1;
  }
  return row - 1;
}

/**
 * The row on which the line starts that a command was typed on, in a region
 * that reads as `expected` from row `first` on (see `verifyRegion`): the
 * `headLines` lines before it are the prompt's alone.
 */
export function typedLineRow(
  grid: GridReader,
  first: number,
  expected: readonly string[],
  headLines: number,
): number {
  const head = Math.min(headLines, expected.length - 1);
  if (head <= 0) return first;
  const end = verifyRegion(grid, first, expected.slice(0, head));
  return end === null ? first : end + 1;
}

/**
 * First row of the last `lines` lines that end on `endRow`; the rows the
 * terminal wrapped a line onto count as one. A prompt that is drawn again has
 * as many lines as it had, also where its own text changed (a clock, the mode
 * of the line editor). Never above `floor`: what is there was on screen before
 * the prompt was.
 */
export function topOfLines(grid: GridReader, endRow: number, lines: number, floor: number): number {
  let top = endRow;
  for (let left = lines; top > floor; top--) {
    if (!grid.isWrapped(top)) left -= 1;
    if (left <= 0) break;
  }
  return top;
}

/** How far apart two rows are. */
export interface Distance {
  /** In rows, in a terminal of `cols` columns. */
  rows: number;
  cols: number;
  /** In lines of text, which are as many at every width. */
  lines: number;
  /** The text between them: the same however its rows are broken. null where
   * that is too far to read. */
  text: Print | null;
}

/** Rows whose text is read for a distance. A taller screen is not expected. */
const PRINT_ROWS = 500;

/**
 * Stands for a text without its white space: how long it is, and a number made
 * of its characters. The prints of two texts give the print of both.
 */
export interface Print {
  length: number;
  sum: number;
}

const BASE = 31;
const NOTHING: Print = { length: 0, sum: 0 };

export function printOf(text: string): Print {
  const plain = withoutSpace(text);
  let sum = 0;
  for (let i = 0; i < plain.length; i++) sum = (Math.imul(sum, BASE) + plain.charCodeAt(i)) | 0;
  return { length: plain.length, sum };
}

/** What the sum of a text becomes when `length` characters follow it. */
function moved(sum: number, length: number): number {
  let [by, base] = [1, BASE];
  for (let left = length; left > 0; left >>>= 1) {
    if (left & 1) by = Math.imul(by, base);
    base = Math.imul(base, base);
  }
  return Math.imul(sum, by);
}

const joined = (one: Print, other: Print): Print => ({
  length: one.length + other.length,
  sum: (moved(one.sum, other.length) + other.sum) | 0,
});

/** The print of what follows `start` in `all`; null when `all` is shorter. */
export function printAfter(all: Print, start: Print): Print | null {
  const length = all.length - start.length;
  return length < 0 ? null : { length, sum: (all.sum - moved(start.sum, length)) | 0 };
}

const printOn = (grid: GridReader, row: number): Print => printOf(grid.rowText(row));

export function distanceBetween(grid: GridReader, from: number, to: number): Distance {
  let lines = 0;
  for (let row = from + 1; row <= to; row++) if (!grid.isWrapped(row)) lines += 1;
  let text: Print | null = null;
  if (to - from <= PRINT_ROWS) {
    text = NOTHING;
    for (let row = from; row < to; row++) text = joined(text, printOn(grid, row));
  }
  return { rows: to - from, cols: grid.cols, lines, text };
}

/** Both distances one after the other. */
export function together(one: Distance, other: Distance): Distance {
  // Rows of two widths do not add up, and no terminal has 0 columns.
  const cols = one.cols === other.cols ? one.cols : 0;
  const text = one.text && other.text && joined(one.text, other.text);
  return { rows: one.rows + other.rows, cols, lines: one.lines + other.lines, text };
}

/** The row that is `distance` above `row`; null when that is above the first
 * one. At another width than it was measured at: the first row of the line. */
export function rowAbove(grid: GridReader, row: number, distance: Distance): number | null {
  let at = row;
  if (distance.cols === grid.cols) at -= distance.rows;
  else {
    for (let left = distance.lines; ; left--, at--) {
      while (at > 0 && grid.isWrapped(at)) at -= 1;
      if (left === 0 || at < 0) break;
    }
  }
  return at < 0 ? null : at;
}

/**
 * The lowest row from which on down to `row` stands what `text` is the print
 * of, not above `floor`. null when there is none.
 */
export function rowAtText(
  grid: GridReader,
  row: number,
  text: Print,
  floor: number,
): number | null {
  let at = row;
  let seen = NOTHING;
  while (seen.length < text.length && at > floor) {
    at -= 1;
    seen = joined(printOn(grid, at), seen);
  }
  return seen.length === text.length && seen.sum === text.sum ? at : null;
}

/** The first row below the text that begins on row `row` and that `text` is the
 * print of; null when it does not stand there above row `floor`. */
export function rowAfterText(
  grid: GridReader,
  row: number,
  text: Print,
  floor: number,
): number | null {
  let at = row;
  let seen = NOTHING;
  for (; seen.length < text.length && at < floor; at++) seen = joined(seen, printOn(grid, at));
  return seen.length === text.length && seen.sum === text.sum ? at : null;
}

/** What is left of a prompt region whose first rows are not there any more. */
export interface RegionRest {
  /** Its last row. */
  end: number;
  /** See `regionText`. */
  lines: string[];
  /** How many of these lines are the prompt's alone. */
  headLines: number;
}

/**
 * The end of a prompt region that reads as `expected`, from row `top` on, with
 * the text of `after` between it and row `below`. tmux keeps the rows above its
 * screen to itself, so the first row of the screen can be the middle of a
 * command. null when the rows there are not the end of it, or nothing but that.
 */
export function restOfRegion(
  grid: GridReader,
  top: number,
  below: number,
  after: Print,
  expected: readonly string[],
  headLines: number,
): RegionRest | null {
  let end = rowAtText(grid, below, after, top);
  if (end === null) return null;
  do end -= 1;
  while (end >= top && grid.rowText(end) === "");
  if (end < top) return null;
  const lines = regionText(grid, top, end);
  const whole = expected.join("");
  const rest = lines.join("");
  // All of the text can be there, where what went is the empty row above it.
  if (rest === "" || !whole.endsWith(rest)) return null;
  let head = expected.slice(0, headLines).join("").length - (whole.length - rest.length);
  let left = 0;
  for (; head > 0 && left < lines.length - 1; left++) head -= lines[left].length;
  return { end, lines, headLines: left };
}

/** A prompt taller than this is not believed. */
export const PROMPT_MAX_ROWS = 8;

/** Where a command's output stands. */
export interface OutputRows {
  /** Its first row. */
  from: number;
  /** The row it ends on and how far it goes there. 0: the row above is its last. */
  endRow: number;
  endCol: number;
}

/**
 * The mark zsh prints after an unfinished last line: a bold, inverse `%` or
 * `#`, with nothing but blanks behind it up to where the output ends. The
 * blanks can have rows of their own since the window was made narrower.
 */
function unfinishedLineMark(
  grid: GridReader,
  { from, endRow, endCol }: OutputRows,
): { row: number; col: number } | null {
  for (let row = endCol > 0 ? endRow : endRow - 1; row >= from; row--) {
    let col = (row === endRow ? endCol : grid.cols) - 1;
    while (col >= 0 && isBlankCell(grid.cell(row, col))) col -= 1;
    const cell = col >= 0 ? grid.cell(row, col) : null;
    if (cell) {
      const mark = (cell.chars === "%" || cell.chars === "#") && cell.inverse && cell.bold;
      return mark ? { row, col } : null;
    }
    if (!grid.isWrapped(row)) return null;
  }
  return null;
}

/**
 * A command's output as text. Rows the terminal wrapped are joined into their
 * line. Trailing blanks, trailing blank lines and, once the command has
 * `ended`, zsh's mark for an unfinished line are dropped.
 */
export function joinOutput(grid: GridReader, output: OutputRows, ended = true): string {
  const { from, endRow, endCol } = output;
  const last = endCol > 0 ? endRow : endRow - 1;
  const mark = ended ? unfinishedLineMark(grid, output) : null;
  const lines: string[] = [];
  let line = "";
  for (let row = from; row <= last; row++) {
    let to = row === mark?.row ? mark.col : row === endRow ? endCol : grid.cols;
    const continues = row < last && grid.isWrapped(row + 1);
    // A character two cells wide did not fit into the last cell and went on to
    // the next row: the cell it left is not a space.
    if (continues && to === grid.cols && grid.cell(row, to - 1)?.chars === "") to -= 1;
    line += grid.rowText(row, 0, !continues, to);
    if (continues) continue;
    lines.push(line.trimEnd());
    line = "";
  }
  while (lines.length > 0 && lines[lines.length - 1] === "") lines.pop();
  return lines.join("\n");
}

// ---------------------------------------------------------------------------
// What chrome says, in words.

/** Times of day by minute. The system is slow to word one, and every block on
 * screen asks for its own in every frame. */
const timesOfDay = new Map<number, string>();

export function formatBlockTime(ms: number): string {
  const minute = Math.floor(ms / 60_000);
  let text = timesOfDay.get(minute);
  if (text === undefined) {
    text = new Date(ms).toLocaleTimeString(undefined, { hour: "numeric", minute: "2-digit" });
    if (timesOfDay.size > 1000) timesOfDay.clear();
    timesOfDay.set(minute, text);
  }
  return text;
}

export function formatDuration(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.floor(seconds / 60);
  const rem = seconds % 60;
  if (minutes < 60) return rem > 0 ? `${minutes}m ${rem}s` : `${minutes}m`;
  const hours = Math.floor(minutes / 60);
  const mrem = minutes % 60;
  return mrem > 0 ? `${hours}h ${mrem}m` : `${hours}h`;
}

/** What a clock shows that was started then: the seconds that are over. */
export const runningFor = (startedAt: number, now: number): string =>
  formatDuration(Math.floor((now - startedAt) / 1000) * 1000);

/** How long until that clock shows another second. Every clock of a command
 * waits for it, so that two of them never differ. */
export const untilNextSecond = (startedAt: number, now: number): number =>
  1005 - (Math.max(0, now - startedAt) % 1000);

/** Room a path gets in a block header, in characters. */
const HEADER_PATH_MAX = 32;

/**
 * A directory for a block header. A long path loses its start, not its end:
 * the directory the shell is in is named last, and what follows the path on
 * the line (branch, exit status, times) must stay in view. The cut is made
 * at a separator where there is one.
 */
export function headerPath(cwd: string | undefined): string {
  const chars = Array.from(cwd ?? "");
  if (chars.length <= HEADER_PATH_MAX) return chars.join("");
  let tail = chars.slice(chars.length - (HEADER_PATH_MAX - 1));
  const separator = tail.indexOf("/");
  if (separator > 0 && separator < tail.length - 1) tail = tail.slice(separator);
  return `…${tail.join("")}`;
}

/** Characters of a command's line that are shown where it has no rows of its
 * own, and how much of the command a tooltip lists. */
const LABEL_MAX = 160;
const TITLE_LINE_MAX = 200;
const TITLE_LINES = 24;
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

/**
 * Whether the text holds a control character besides tabs and line breaks.
 * Nothing that puts text on a command line writes one: the shell would get
 * another command than the one that ran.
 */
export function holdsControls(text: string): boolean {
  return /[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/.test(text);
}

export interface BlockLabel {
  /** One line, safe to draw in chrome. */
  text: string;
  /** Lines of the command after the one in `text`. */
  moreLines: number;
  /** The lines after the one in `text`, one for each row below it (without
   * `room`, up to a cap), each safe to draw. */
  rest: string[];
  /** Every line (up to a cap that is stated), each safe to draw. */
  title: string;
}

/**
 * How a command is shown in chrome. The text was chosen by a program: every
 * part passes the display filter, so nothing in it is invisible or reorders
 * what is around it. A command of several lines shows its first line and
 * says how many more there are; a label that is not the whole command says so.
 *
 * `room` is the rows a header replaces. The command was typed on them and is
 * on screen nowhere else, so the label is not cut short of what they hold.
 */
export function labelOf(
  command: string,
  incomplete = false,
  room?: { rows: number; cols: number },
): BlockLabel {
  const lines = command.split(LINE_BREAK);
  while (lines.length > 1 && lines[lines.length - 1].trim() === "") lines.pop();
  const shownIndex = Math.max(0, lines.findIndex((line) => line.trim() !== ""));
  const cells = room ? room.rows * room.cols : 0;
  let text = displaySafe(lines[shownIndex].trim(), Math.max(LABEL_MAX, cells));
  if (incomplete && !text.endsWith("…")) text += "…";
  const titleLines = lines.slice(0, TITLE_LINES).map((line) => displaySafe(line, TITLE_LINE_MAX));
  if (lines.length > TITLE_LINES) {
    titleLines.push(`… and ${lines.length - TITLE_LINES} more lines`);
  }
  const rest = room
    ? lines
        .slice(shownIndex + 1, shownIndex + Math.max(1, room.rows))
        .map((line) => displaySafe(line, Math.max(TITLE_LINE_MAX, cells)))
    : titleLines.slice(shownIndex + 1, TITLE_LINES);
  if (incomplete) titleLines.push("(the shell reported only part of this command)");
  return { text, moreLines: lines.length - 1, rest, title: titleLines.join("\n") };
}

/** How a command ended, in words: what its status rail is called and what
 * its tooltip says. "" for the prompt being typed at. */
export function statusText(block: BlockChromeEntry, now: number): string {
  const { startedAt, endedAt } = block.meta;
  // A command that took no time to speak of is not timed.
  const took =
    startedAt != null && endedAt != null && endedAt - startedAt >= 1000
      ? formatDuration(endedAt - startedAt)
      : null;
  switch (block.status) {
    case "running":
      return startedAt != null && now - startedAt >= 1000
        ? `Running for ${runningFor(startedAt, now)}`
        : "Running";
    case "ok":
      return took ? `Succeeded in ${took}` : "Succeeded";
    case "failed":
      return took
        ? `Failed with exit status ${block.exitCode} after ${took}`
        : `Failed with exit status ${block.exitCode}`;
    case "stopped":
      return took ? `Stopped with Ctrl+C after ${took}` : "Stopped with Ctrl+C";
    case "unknown":
      return "Ended. The shell did not report an exit status.";
    default:
      return block.entry === "promptOnly" ? "Not run" : "";
  }
}

/** How a command ended that did not go well, as short text. "" otherwise. */
export function exitTag(block: BlockChromeEntry): string {
  if (block.status === "stopped") return "stopped";
  return block.status === "failed" ? `exit ${block.exitCode}` : "";
}

/** A terminal of fewer columns is narrow: what stands at the end of a row says
 * how a command ended, not when. */
export const NARROW_COLS = 40;

/** Columns of what a header says beside its command, in characters of its own
 * size, none of which is wider than a cell. The stylesheet has the same
 * numbers: times stand under each other, and the buttons stand in one place on
 * every block, over where it ran. */
const META = { gap: 2, dot: 2, place: 16, took: 7, at: 8 };
const TIMES = META.gap + META.took + META.gap + META.at;

/** The glyph's columns, and the room between a command and what follows it. */
const GLYPH_CELLS = 2;
const COMMAND_GAP = 2;

/** What a header says beside the command; "" for what it does not say. */
export interface HeaderMeta {
  /** The exit status of a command that failed. */
  status: string;
  /** Where it ran. A program chose both, so they pass the display filter. */
  cwd: string;
  branch: string;
  /** How long it took, or has been running. */
  took: string;
  /** When it ended, or that it has not. */
  at: string;
}

/** Everything there is to say beside a command. A command that took no time to
 * speak of is not timed, and a prompt has no duration. */
export function headerMeta(block: BlockChromeEntry, now: number): HeaderMeta {
  const said: HeaderMeta = { status: exitTag(block), cwd: "", branch: "", took: "", at: "" };
  if (block.entry !== "command") return said;
  const { cwd, shownCwd, gitBranch, startedAt, endedAt } = block.meta;
  said.cwd = displaySafe(headerPath(shownCwd ?? cwd), 80);
  said.branch = displaySafe(gitBranch ?? "", 28);
  const until = block.running ? now : endedAt;
  if (startedAt != null && until != null && until - startedAt >= 1000) {
    // A clock counts the seconds that are over.
    said.took = block.running ? runningFor(startedAt, now) : formatDuration(until - startedAt);
  }
  if (block.running) said.at = "running";
  else if (endedAt != null) said.at = formatBlockTime(endedAt);
  return said;
}

/** Cells a command has at least, beside how it ended. */
const LEAST_CELLS = 4;

/** What a header says. */
export interface HeaderText {
  /** How the command ended. Its glyph has another colour and, where it failed,
   * another shape. */
  tone: "active" | "ok" | "failed" | "none";
  /** What it says beside the command, where there is room for it. */
  meta: HeaderMeta;
  /** The first of the rows is the meta's own; the command is on the last. */
  ownRow: boolean;
  /** null: the glyph stands alone. */
  label: BlockLabel | null;
  /** In words, how many lines of the command the header may not show. */
  more: string;
  /** Every line of the command, where the header may not show all of it, and
   * what there was no room for. */
  title: string;
  /** Characters of the meta that stay to the right of the block's buttons. */
  afterTools: number;
  /** The rows of the command as they are drawn, top to bottom: what is selected
   * and what is found goes by them. */
  lines: HeaderLine[];
}

/** One row of a command in its header. */
export interface HeaderLine {
  /** Which of the header's rows it is, from 0 on. */
  row: number;
  /** The part of the label it shows, as string indexes into `headerWords`. */
  from: number;
  to: number;
  text: string;
  /** Something follows that there is no row for. */
  cut: boolean;
}

/** The command as a header shows it: the lines of its label. */
export const headerWords = ({ label }: HeaderText): string =>
  label ? [label.text, ...label.rest].join("\n") : "";

/** The first column of a command in its header. */
export const HEADER_TEXT_COL = 2;

/** Cells a text takes, or fewer than this: what may be wide counts as two. */
function cellsAtMost(text: string): number {
  let cells = 0;
  for (const ch of text) cells += ch > "\u00ff" ? 2 : 1;
  return cells;
}

const widthOf = (text: string): number => (text === "" ? 0 : cellsAtMost(text) + META.gap);

const placeWidth = ({ cwd, branch }: HeaderMeta): number =>
  cwd === "" && branch === "" ? 0 : Math.max(META.place + META.gap, widthOf(cwd) + widthOf(branch));

const statusCells = ({ status }: HeaderMeta): number =>
  status === "" ? 0 : widthOf(status) + META.dot;

/** Beside the command. */
const metaWidth = (meta: HeaderMeta): number =>
  statusCells(meta) + placeWidth(meta) + (meta.at === "" ? 0 : TIMES);

/** In a row of its own, with the buttons between the place and the times. */
const rowWidth = (meta: HeaderMeta): number =>
  metaWidth(meta) - placeWidth(meta) + widthOf(meta.cwd) + widthOf(meta.branch) + META.place;

/**
 * `text` broken into rows of `width` cells, at any character, as the terminal
 * breaks a line. `rows` are there for it, and the last of them says when that is
 * not enough.
 */
function breakLines(text: string, width: number, rows: number): HeaderLine[] {
  const lines: HeaderLine[] = [];
  let from = 0;
  for (const line of text.split("\n")) {
    let start = 0;
    let cells = 0;
    for (const { from: at, cells: wide } of charactersOf(line)) {
      if (cells > 0 && cells + wide > width) {
        lines.push({ row: 0, from: from + start, to: from + at, text: line.slice(start, at), cut: false });
        start = at;
        cells = 0;
      }
      cells += wide;
    }
    lines.push({ row: 0, from: from + start, to: from + line.length, text: line.slice(start), cut: false });
    from += line.length + 1;
    if (lines.length > rows) break;
  }
  const shown = lines.slice(0, Math.max(1, rows));
  if (lines.length > shown.length) {
    const last = shown[shown.length - 1];
    last.cut = true;
    // The sign for it takes a cell.
    if (cellsOf(last.text) >= width) {
      last.text = last.text.slice(0, charactersOf(last.text).at(-1)?.from ?? 0);
      last.to = last.from + last.text.length;
    }
  }
  shown.forEach((line, at) => (line.row = at));
  return shown;
}

/** Rows that lines take in a column of `width` cells, broken at any character. */
function rowsTaken(lines: readonly string[], width: number): number {
  let rows = 0;
  for (const line of lines) rows += Math.max(1, Math.ceil(cellsAtMost(line) / Math.max(1, width)));
  return rows;
}

/**
 * The text of a header over `rows` rows of a terminal `cols` wide.
 *
 * The command comes first: it was typed on these rows and is on screen nowhere
 * else. What else there is to say goes beside it, or on the first row where the
 * command leaves that free. Where there is too little room the directory goes
 * first, then the branch, the time and the duration. Nothing is cut short, and
 * the tooltip has what is left out. How a failed command ended always stays.
 */
export function headerText(
  block: BlockChromeEntry,
  rows: number,
  cols: number,
  now: number,
  /** Where it ran is said right above, by the prompt itself. */
  placeSaid = false,
): HeaderText {
  const label =
    block.commandText.trim() === ""
      ? null
      : labelOf(block.commandText, block.incomplete, { rows, cols });
  let tone: HeaderText["tone"] = "none";
  if (block.running) tone = "active";
  else if (block.status === "ok" || block.status === "failed") tone = block.status;

  const all = headerMeta(block, now);
  const meta = { ...all };
  if (placeSaid) meta.cwd = meta.branch = "";
  const lines = label ? [label.text, ...label.rest] : [];
  const width = cols - GLYPH_CELLS;
  const ownRow = rows > Math.max(1, rowsTaken(lines, width));
  const cut = label ? lines.length <= label.moreLines : false;
  const moreCells = cut ? "+99 lines".length + COMMAND_GAP : 0;
  const besideMeta = (): number => {
    const taken = metaWidth(meta);
    return width - (taken > 0 ? taken + COMMAND_GAP : 0);
  };
  const beside = (): number => besideMeta() - moreCells;
  const fits = (): boolean =>
    ownRow ? rowWidth(meta) <= cols : rowsTaken(lines, beside()) <= rows;
  for (const item of ["cwd", "branch", "at", "took"] as const) {
    if (fits()) break;
    meta[item] = "";
    // How long it took has no column without the time.
    if (item === "at") meta.took = "";
  }
  // A header without its command says nothing. The glyph says that it failed.
  if (label && !ownRow && beside() < Math.min(LEAST_CELLS, cellsAtMost(label.text))) meta.status = "";

  let left = label?.moreLines ?? 0;
  // What has rows of its own is there to read, unless one of the lines may take
  // the row of another.
  if (label && rowsTaken(lines, ownRow ? width - moreCells : beside()) <= (ownRow ? rows - 1 : rows)) {
    left -= label.rest.length;
  }
  const more = left === 0 ? "" : left === 1 ? "+1 line" : `+${left} lines`;
  const title: string[] = [];
  if (label) {
    // The buttons may stand over the end of a long line.
    const long = cellsAtMost(label.text) + COMMAND_GAP + TIMES + META.place > width;
    if (long || label.title !== label.text) title.push(label.title);
  }
  const missing = (["status", "cwd", "branch", "took", "at"] as const).filter((item) => all[item] !== meta[item]);
  if (missing.length > 0) title.push(missing.map((item) => all[item]).join("  "));
  // The buttons stand over the directory. Where that is not shown they stand
  // over the times, and else before the exit status. On a row of its own the
  // exit status is at the other end.
  let afterTools = 0;
  if (meta.at !== "" && (ownRow || placeWidth(meta) > 0)) afterTools = TIMES;
  else if (meta.at === "" && !ownRow) afterTools = statusCells(meta);
  const cells = Math.max(1, (ownRow ? width : besideMeta()) - (more === "" ? 0 : moreCells));
  const words = label ? lines.join("\n") : "";
  let broken = label ? breakLines(words, cells, ownRow ? rows - 1 : rows) : [];
  // What is said about the command has the first row, and the command the last.
  if (ownRow) broken = broken.map((line) => ({ ...line, row: line.row + rows - broken.length }));
  return { tone, meta, ownRow, label, more, title: title.join("\n"), afterTools, lines: broken };
}

/** The first column of a row from which on there is nothing on it. */
export function blankFrom(grid: GridReader, row: number): number {
  let low = 0;
  let high = grid.cols;
  while (low < high) {
    const middle = (low + high) >> 1;
    if (grid.rowText(row, middle) === "") high = middle;
    else low = middle + 1;
  }
  // The second cell of a wide character reads as nothing.
  return low < grid.cols && !isBlankCell(grid.cell(row, low)) ? low + 1 : low;
}

export type BlockActionId = "copyCommand" | "copyOutput" | "copyBlock" | "rerun";

export interface BlockAction {
  id: BlockActionId;
  label: string;
  /** Why it cannot be used now; null: it can. */
  blocked: string | null;
}

export interface BlockActions {
  items: BlockAction[];
  /** Said once, where actions are missing because the command is not known. */
  note: string | null;
}

/**
 * What can be done with a block, for its buttons and its menu. An action on
 * the command's text exists only where the text is known, which it never is
 * in a session whose shell cannot prove its marks.
 */
export function blockActions(block: BlockChromeEntry): BlockActions {
  if (block.entry === "live") return { items: [], note: null };
  const known = block.commandText.trim() !== "";
  const items: BlockAction[] = [];
  if (known) items.push({ id: "copyCommand", label: "Copy command", blocked: null });
  if (block.entry !== "command") return { items, note: null };
  const unreadable =
    block.output === "unreadable" ? "This output can no longer be read from the terminal." : null;
  const nothing = block.running
    ? "This command has printed nothing yet."
    : "This command printed nothing.";
  items.push({
    id: "copyOutput",
    label: block.running ? "Copy output so far" : "Copy output",
    blocked: unreadable ?? (block.output === "none" ? nothing : null),
  });
  if (known) {
    items.push({ id: "copyBlock", label: "Copy block", blocked: unreadable });
    items.push({ id: "rerun", label: "Re-run", blocked: block.rerunBlocked });
  }
  return {
    items,
    note: known
      ? null
      : "The shell did not say which command ran here, so it cannot be copied or run again.",
  };
}

/** What can be done with several blocks together. Nothing is inserted from more
 * than one: that would be a script nobody wrote. */
export function severalActions(blocks: readonly BlockChromeEntry[]): BlockActions {
  const { length } = blocks;
  const known = blocks.some((block) => block.commandText.trim() !== "");
  const some = blocks.some((block) => block.output === "some");
  const items: BlockAction[] = [];
  if (known) items.push({ id: "copyCommand", label: `Copy ${length} commands`, blocked: null });
  const nothing = "There is no output of these commands to copy.";
  items.push({ id: "copyOutput", label: `Copy ${length} outputs`, blocked: some ? null : nothing });
  if (known) items.push({ id: "copyBlock", label: `Copy ${length} blocks`, blocked: null });
  return { items, note: null };
}

/** Rows up to which the lines of an output are counted. Above it every row
 * counts as one. */
const COUNTED_ROWS = 2000;

/** Lines a command has printed: rows that only go on with the row above them
 * are no lines of their own. null when that cannot be told any more. */
export function outputLines(grid: GridReader, block: BlockChromeEntry): number | null {
  if (block.output !== "some") return block.output === "none" ? 0 : null;
  const first = Math.max(0, block.commandLine + 1);
  const rows = block.endLine - first + 1;
  if (rows > COUNTED_ROWS) return rows;
  let lines = 0;
  for (let row = first; row <= block.endLine; row += 1) {
    if (row === first || !grid.isWrapped(row)) lines += 1;
  }
  return lines;
}

/**
 * What a block is called in the list, for a person who hears it: the command,
 * how it ended and how much it printed. `lines` as `outputLines` says.
 */
export function describeBlock(block: BlockChromeEntry, lines: number | null): string {
  const label = labelOf(block.commandText, block.incomplete);
  const parts = [block.commandText.trim() === "" ? "Command not known" : label.text];
  if (label.moreLines === 1) parts.push("1 more line");
  if (label.moreLines > 1) parts.push(`${label.moreLines} more lines`);
  const ended: Record<BlockChromeEntry["status"], string> = {
    running: "running",
    ok: "finished",
    failed: `failed with exit status ${block.exitCode}`,
    stopped: "stopped with Ctrl+C",
    unknown: "ended, exit status not known",
    none: "not run",
  };
  parts.push(ended[block.status]);
  if (block.entry === "command" && !block.running && lines !== null) {
    const count = lines === 1 ? "1 line of output" : `${lines.toLocaleString()} lines of output`;
    parts.push(lines === 0 ? "no output" : count);
  }
  if (block.entry === "command") {
    const { shownCwd, cwd, gitBranch } = block.meta;
    const where = displaySafe(headerPath(shownCwd ?? cwd), 80);
    if (where !== "") parts.push(`in ${where}`);
    if (gitBranch) parts.push(`branch ${displaySafe(gitBranch, 28)}`);
  }
  return parts.join(", ");
}

/** A command that ended after this long is worth saying so. */
const LONG_MS = 10_000;

/** What is said of a command that just ended; null when nobody has to be told:
 * one that was over at once and went well speaks for itself. */
export function endedText(block: BlockChromeEntry): string | null {
  const { startedAt, endedAt } = block.meta;
  const took = startedAt != null && endedAt != null ? endedAt - startedAt : 0;
  if (block.running || (block.status !== "failed" && took < LONG_MS)) return null;
  const { text } = labelOf(block.commandText, block.incomplete);
  return `${text === "" ? "Command" : text}. ${statusText(block, 0)}`;
}

/** What is said once text of a block is on the clipboard. `whole` is false
 * where that is not all there is of it, or was: the text says what is left out. */
export function copiedText({ command, output }: BlockText): { text: string; whole: boolean } {
  const { lines, soFar, startGone, endGone, gaps } = output ?? NO_OUTPUT;
  const growing = soFar && lines > 0;
  const copied: string[] = [];
  if (command === "whole") copied.push("the command");
  if (command === "part") copied.push("the part of the command that the shell reported");
  if (lines > 0) {
    const count = lines === 1 ? "1 line" : `${lines.toLocaleString()} lines`;
    copied.push(command || growing ? `${count} of output` : count);
  }
  let text = `Copied ${copied.join(" and ")}`;
  if (growing) text += " so far";
  if (startGone) text += "; older lines have left scrollback";
  if (endGone) text += "; the lines after them were cleared";
  if (gaps) text += "; some lines between them did not arrive here";
  return { text, whole: command !== "part" && !growing && !startGone && !endGone && !gaps };
}

/** What is said once the text of several blocks is on the clipboard. */
export function copiedTexts(
  { blocks, without, partly, soFar }: BlocksText,
  what: "command" | "output" | "both",
): { text: string; whole: boolean } {
  const count = (noun: string): string => (blocks === 1 ? `1 ${noun}` : `${blocks} ${noun}s`);
  let text = `Copied ${count(what === "both" ? "block" : what)}`;
  if (soFar) text += " so far";
  if (without > 0) text += `; ${without} could not be read in full`;
  if (partly) text += "; some of it is missing";
  return { text, whole: without === 0 && !partly && !soFar };
}

const NO_OUTPUT = { lines: 0, soFar: false, startGone: false, endGone: false, gaps: false };

/** A button of the toolbar. "more" opens the block's menu. */
export interface BlockTool {
  id: "copyCommand" | "copyOutput" | "rerun" | "more";
  label: string;
  /** Why it cannot be used now; null: it can. */
  blocked: string | null;
}

/** Whether the menu has a way back to the agent that runs in the session. */
const ofAgent = (context: BlockChromeSnapshot["context"]): boolean =>
  Boolean(context.isAgentSession && context.onJumpToAgent);

/**
 * The toolbar's buttons for a block, in their order. The menu has everything
 * they do and what is left out here. None for a block nothing can be done with.
 */
export function blockTools(
  block: BlockChromeEntry,
  context: BlockChromeSnapshot["context"],
): BlockTool[] {
  const tools: BlockTool[] = [];
  for (const { id, label, blocked } of blockActions(block).items) {
    if (id !== "copyBlock") tools.push({ id, label, blocked });
  }
  if (tools.length === 0 && !ofAgent(context)) return [];
  return [...tools, { id: "more", label: "More", blocked: null }];
}

// ---------------------------------------------------------------------------
// What is drawn where.

export interface ChromeView {
  /** First and last row on screen. */
  viewportStart: number;
  viewportEnd: number;
  /** First row of the screen the program draws on; what is above it has left
   * that screen and is never written again. */
  screenStart: number;
  /** Row the cursor is on in the normal screen. */
  cursorRow: number;
  grid: GridReader;
  /** A full-screen program owns the session. */
  screenApp: boolean;
  /** Rows of the screen, where the view is of more or fewer of them than that. */
  screenRows?: number;
}

export function chromeViewOf(
  terminal: Terminal,
  screenApp: boolean,
  grid: GridReader = gridOf(terminal),
): ChromeView {
  const active = terminal.buffer.active;
  const normal = terminal.buffer.normal;
  return {
    viewportStart: active.viewportY,
    viewportEnd: active.viewportY + terminal.rows - 1,
    screenStart: normal.baseY,
    cursorRow: normal.baseY + normal.cursorY,
    grid,
    screenApp: screenApp || active.type !== "normal",
  };
}

export interface BlockChrome {
  blockId: string;
  /** Its first row: where its prompt starts. */
  firstRow: number;
  /**
   * Where the space before it is cut in two, in rows: 4 is the upper edge of
   * row 4 and 4.5 the middle of it. The line between two blocks stands there:
   * in the middle of the row that is empty at that place, which the shell left
   * above its prompt or which the prompt starts with, and where both are,
   * between the two. Without one the line is on the edge of the first row.
   */
  start: number;
  /**
   * Rows replaced by one opaque element. "header": a command's header.
   * "blank": a prompt that was left empty. Both are the line the command was
   * typed on; the rows a prompt has above that one stay as the shell drew them.
   * "live": the prompt being typed at, all of its rows. The box shows what is
   * typed at it and where it is, and nothing of it is said twice.
   */
  cover: { kind: "header" | "blank" | "live"; firstRow: number; lastRow: number } | null;
  /** Rows the status rail in the gutter runs along. It hides no cell. */
  rail: { firstRow: number; lastRow: number } | null;
}

/** Where the line above a block stands whose prompt starts on row `first` and
 * whose typed line ends on row `last` (see `BlockChrome.start`). */
function startOf(grid: GridReader, first: number, last: number): number {
  const above = first > 0 && grid.isEmpty(first - 1) ? 1 : 0;
  const below = startsEmpty(grid, first, last) ? 1 : 0;
  return first + (below - above) / 2;
}

/** Whether the prompt says where the command ran in rows of its own above the
 * typed line, which stay: the header does not say it again. */
export function saysPlaceAbove(grid: GridReader, { cover, firstRow }: BlockChrome): boolean {
  if (cover?.kind !== "header") return false;
  return cover.firstRow > (startsEmpty(grid, firstRow, cover.firstRow) ? firstRow + 1 : firstRow);
}

/** A prompt that starts with an empty row: space, not a part of the command. */
const startsEmpty = (grid: GridReader, first: number, last: number): boolean =>
  first < last && grid.isEmpty(first);

/**
 * Everything the overlay draws for a snapshot, oldest block first.
 *
 * Rows are replaced only where a shell that proved who it is said its prompt
 * is, and only while those rows still read as they did then. A row that
 * merely looks like a prompt is output: a nested shell after `sudo -i`,
 * `docker exec` or `ssh`, a pasted transcript, a row drawn by a shell that
 * cannot prove anything.
 *
 * - Nothing is drawn while a full-screen program owns the session.
 * - While a command runs nothing is drawn below its own header.
 * - The row the cursor is on belongs to the live prompt only.
 * - The live prompt is replaced because the prompt box shows what is typed at
 *   it. Rows the box does not show stay: the earlier lines of a command of
 *   several lines, what a program left running printed, a question the shell
 *   asks before it runs a line.
 * - A block whose rows were drawn over by something newer gets nothing.
 */
export function planChrome(view: ChromeView, snapshot: BlockChromeSnapshot): BlockChrome[] {
  if (view.screenApp) return [];
  const planned: BlockChrome[] = [];
  // Rows from here down belong to something newer than the block looked at.
  let floor = Number.POSITIVE_INFINITY;
  for (let i = snapshot.blocks.length - 1; i >= 0; i--) {
    const block = snapshot.blocks[i];
    if (block.promptLine < 0 || block.promptLine >= floor) continue;
    const item = planBlock(view, snapshot, block, floor);
    floor = block.promptLine;
    if (item) planned.push(item);
  }
  return planned.reverse();
}

function planBlock(
  view: ChromeView,
  snapshot: BlockChromeSnapshot,
  block: BlockChromeEntry,
  floor: number,
): BlockChrome | null {
  const first = block.promptLine;
  const screenRows = view.screenRows ?? view.viewportEnd - view.viewportStart + 1;
  if (first > view.viewportEnd) return null;
  const place = (end: number): Omit<BlockChrome, "cover" | "rail"> => ({
    blockId: block.id,
    firstRow: first,
    start: startOf(view.grid, first, end),
  });

  if (block.startGone) {
    // Rows of its output are left, from the first row of the scrollback on.
    // Its header has no rows of its own: it stands at the top of the screen
    // (see `staysInView`).
    const railEnd = Math.min(block.endLine, floor - 1, view.cursorRow - 1);
    if (railEnd < view.viewportStart) return null;
    const rail = block.running ? null : { firstRow: first, lastRow: railEnd };
    return { blockId: block.id, firstRow: first, start: first, cover: null, rail };
  }

  if (block.entry === "live") {
    if (!block.verified || !block.coverable || snapshot.uncoverLivePrompt) return null;
    if (!block.regionLogical) return null;
    const promptEnd = verifyRegion(view.grid, first, block.regionLogical, true);
    if (promptEnd === null || view.cursorRow < promptEnd) return null;
    // Between the prompt and the cursor there is nothing but the typed line.
    const { from, to } = block.boxed ?? { from: first, to: endOfTyped(view.grid, promptEnd) };
    if (view.cursorRow < from || view.cursorRow > to) return null;
    if (to < view.viewportStart || to - from >= screenRows) return null;
    return { ...place(promptEnd), cover: { kind: "live", firstRow: from, lastRow: to }, rail: null };
  }

  let last = Math.min(block.endLine, floor - 1);
  if (last < view.viewportStart) return null;
  let regionEnd: number | null = null;
  if (block.regionLogical) {
    regionEnd = verifyRegion(view.grid, first, block.regionLogical);
    // The rows no longer show this block's prompt and command.
    if (regionEnd === null) return null;
  }
  const cursorInside = (to: number): boolean => view.cursorRow >= first && view.cursorRow <= to;
  if (!block.running && cursorInside(last)) last = view.cursorRow - 1;
  if (last < view.viewportStart || last < first) return null;

  const typed = block.regionLogical
    ? typedLineRow(view.grid, first, block.regionLogical, block.headLines)
    : first;
  let cover: BlockChrome["cover"] = null;
  if (
    block.verified &&
    block.coverable &&
    regionEnd !== null &&
    regionEnd <= last &&
    !cursorInside(regionEnd) &&
    regionEnd - typed < screenRows
  ) {
    const empty = block.entry === "promptOnly" && block.commandText === "";
    cover = { kind: empty ? "blank" : "header", firstRow: typed, lastRow: regionEnd };
  }
  const end = regionEnd ?? block.commandLine;
  const railStart = startsEmpty(view.grid, first, end) ? first + 1 : first;
  let rail: BlockChrome["rail"] = null;
  if (block.entry === "command") {
    // While the command runs, nothing below its own prompt rows.
    const railEnd = block.running ? Math.min(regionEnd ?? block.commandLine, last) : last;
    if (railEnd >= railStart && !(block.running && cursorInside(railEnd))) {
      rail = { firstRow: railStart, lastRow: railEnd };
    }
  } else if (cover?.kind === "header") {
    // A line that was typed and left: there is something to do with it, and
    // the rail is how the keyboard gets there.
    rail = { firstRow: railStart, lastRow: cover.lastRow };
  }
  if (!cover && !rail) return null;
  return { ...place(end), cover, rail };
}

/**
 * The first row of the prompt that waits while the prompt box has the shell's
 * line, or null: the terminal shows nothing from there on. Prompts right above
 * it that were left empty say nothing either and count with it.
 */
export function waitingFrom(view: ChromeView, snapshot: BlockChromeSnapshot): number | null {
  const { blocks } = snapshot;
  const live = blocks[blocks.length - 1];
  if (live?.entry !== "live") return null;
  // Asked of the screen the shell draws on, wherever the reader has scrolled to.
  const rows = view.viewportEnd - view.viewportStart;
  const screen = { ...view, viewportStart: view.screenStart, viewportEnd: view.screenStart + rows };
  const waits = view.screenApp ? null : planBlock(screen, snapshot, live, Number.POSITIVE_INFINITY);
  if (!waits?.cover) return null;
  // The shell lists under its line what there is to choose from.
  for (let row = waits.cover.lastRow + 1; row <= screen.viewportEnd; row++) {
    if (!view.grid.isEmpty(row)) return null;
  }
  // The first lines of a command are not in the box once they were sent.
  if (waits.cover.firstRow > live.promptLine) return waits.cover.firstRow;
  let from = live.promptLine;
  for (let i = blocks.length - 2; i >= 0; i--) {
    const block = blocks[i];
    if (block.entry !== "promptOnly" || block.commandText !== "" || block.promptLine < 0) break;
    const plan = planBlock(screen, snapshot, block, from);
    if (plan?.cover?.kind !== "blank") break;
    const { firstRow, lastRow } = plan.cover;
    const quiet = (top: number, end: number): boolean => {
      for (let row = top; row < end; row++) if (!view.grid.isEmpty(row)) return false;
      return true;
    };
    if (!quiet(lastRow + 1, from)) break;
    // The rows above its line that say something stay, and it ends with them.
    const all = quiet(block.promptLine, firstRow);
    from = all ? block.promptLine : firstRow;
    if (!all) break;
  }
  return from;
}

/** The status of a command that Ctrl+C ended: 128 and the number of the signal. */
export const STOPPED = 130;

/**
 * What is drawn for one block. Rows are counted from the top of the screen.
 */
export interface BlockDrawing {
  block: BlockChromeEntry;
  /**
   * Where it starts and ends on screen, in rows, the fraction included (see
   * `BlockChrome.start`). Blocks with nothing but space between them meet in
   * the middle of it: that is where the line between them stands, which half
   * of the space the pointer has to be on for either, and how far each is
   * chosen.
   */
  top: number;
  bottom: number;
  /** A line stands at `top`, between it and what is above it. */
  divided: boolean;
  /** The first and the last of its rows on screen, its output included. */
  firstRow: number;
  lastRow: number;
  /** The first row on screen that says what the command is: its header's, or
   * the first row where its rows stay. What is said about it stands there. The
   * last row of the screen while that one is below it. */
  row: number;
  /** Its prompt has rows of its own above the typed line. They say where it
   * ran, so its header does not. */
  ownPlace: boolean;
  /** Whether rows of it are above the screen, and below it. */
  cut: { above: boolean; below: boolean };
  /** What stands in place of its typed line, from `row` on. It takes `rows` rows,
   * and `above` of them are above the screen. */
  cover: { kind: "header" | "live" | "blank"; lastRow: number; rows: number; above: number } | null;
  /** Its header stands on the first row of the screen, over its output: the
   * rows it was typed on are above (see `staysInView`). */
  sticky: boolean;
  /** Rows the status rail runs along. */
  rail: { firstRow: number; lastRow: number } | null;
  /**
   * Width in pixels at the end of `row` that something can be written
   * on: the row stays, the command has ended, and nothing is there. 0: none.
   */
  room: number;
}

/**
 * Whether the header of a block whose prompt rows are above the screen stays at
 * the top of it, over a row of its output.
 *
 * That row has to be readable without the header: one step up in the
 * scrollback brings it out from under it, so the block's own rows have to be
 * there still. A command that runs may be drawing on the program's screen, and
 * what it put on the first row of it is then not to be covered. Output that
 * just goes on pushes the start of the command further and further up: one
 * screen above the program's own, nothing but that has happened, unless it
 * went back to the first row since.
 *
 * Where the rows it was typed on have left the scrollback, the first row that is
 * left can come out from under it no more. Without the header nothing would say
 * what all the others are.
 */
function staysInView(
  view: ChromeView,
  painted: boolean,
  block: BlockChromeEntry,
  plan: BlockChrome,
): boolean {
  if (block.entry !== "command" || block.commandText.trim() === "") return false;
  if (block.startGone) {
    if (!block.verified) return false;
  } else if (plan.cover?.kind !== "header" || plan.cover.lastRow >= view.viewportStart) return false;
  if (view.cursorRow === view.viewportStart) return false;
  if (painted && view.viewportStart >= view.screenStart) return false;
  const screenRows = view.viewportEnd - view.viewportStart + 1;
  return (
    !block.running ||
    block.startGone ||
    view.viewportStart < view.screenStart ||
    (plan.cover?.firstRow ?? 0) <= view.screenStart - screenRows
  );
}

/** The plan as it is seen on screen: cut to the rows in view, top to bottom.
 * `sticky`: the header of a long command stays in view. */
export function drawingsOf(
  view: ChromeView,
  snapshot: BlockChromeSnapshot,
  cellWidth: number,
  sticky = false,
  plans: readonly BlockChrome[] = planChrome(view, snapshot),
): BlockDrawing[] {
  const blocks = new Map(snapshot.blocks.map((block) => [block.id, block]));
  const onScreen = (row: number): number => Math.min(row, view.viewportEnd) - view.viewportStart;
  const drawings: BlockDrawing[] = [];
  for (const item of plans) {
    const block = blocks.get(item.blockId);
    if (!block) continue;
    const { cover, rail } = item;
    const firstRow = Math.max(onScreen(item.firstRow), 0);
    // The rows of a block end where the next one starts, and the space between
    // two belongs to each of them by half.
    const top = Math.max(0, item.start - view.viewportStart);
    const before = drawings[drawings.length - 1];
    if (before) {
      before.lastRow = Math.min(before.lastRow, firstRow - 1);
      const between = firstRow - before.lastRow - 1;
      const meets = between === 0 || (between === 1 && view.grid.isEmpty(item.firstRow - 1));
      before.bottom = meets ? top : before.lastRow + 1;
    }
    const coverRow = cover ? onScreen(cover.lastRow) : -1;
    const railRow = rail ? onScreen(rail.lastRow) : -1;
    const stands = sticky || (block.startGone && view.viewportStart === 0);
    const stays = stands && staysInView(view, snapshot.painted, block, item);
    // What ends above the screen is not drawn.
    if (coverRow < 0 && railRow < 0 && !stays) continue;
    const textRow = cover?.firstRow ?? rail?.firstRow ?? item.firstRow;
    // Of a tall prompt the first rows can be in view alone, at the foot of the
    // screen: nothing stands over them in place of a line that is below it.
    const begins = cover !== null && cover.firstRow <= view.viewportEnd;
    const row = stays ? 0 : Math.max(onScreen(textRow), 0);
    // A command whose rows stay has no header. How it ended is said at the end
    // of the row it was typed on, one cell from the text there.
    const inView = textRow >= view.viewportStart && textRow <= view.viewportEnd;
    const ownRow = !cover && !block.running && !block.startGone && inView;
    const blank = ownRow ? view.grid.cols - blankFrom(view.grid, textRow) - 1 : 0;
    const lastRow = Math.max(firstRow, coverRow, railRow, onScreen(block.endLine));
    // The first of its rows with something on it.
    const seen = startsEmpty(view.grid, item.firstRow, textRow) ? item.firstRow + 1 : item.firstRow;
    drawings.push({
      block,
      top,
      bottom: lastRow + 1,
      // The first row of the screen has nothing above it. A prompt that nothing
      // was run at has a line only where there is something of it to be seen.
      // The prompt that waits under the box has none: nothing of it shows.
      divided:
        Math.floor(top) > 0 &&
        cover?.kind !== "live" &&
        (block.entry !== "promptOnly" || textRow > seen),
      firstRow,
      lastRow,
      row,
      ownPlace: saysPlaceAbove(view.grid, item),
      cut: { above: item.firstRow < view.viewportStart, below: block.endLine > view.viewportEnd },
      cover:
        begins && coverRow >= 0
          ? {
              kind: cover.kind,
              lastRow: coverRow,
              rows: cover.lastRow - cover.firstRow + 1,
              above: Math.max(0, view.viewportStart - cover.firstRow),
            }
          : null,
      sticky: stays,
      rail:
        rail && railRow >= 0 && rail.firstRow <= view.viewportEnd
          ? { firstRow: Math.max(onScreen(rail.firstRow), 0), lastRow: railRow }
          : null,
      room: Math.max(0, blank * cellWidth),
    });
  }
  // Of a single row of output nothing would be left.
  const first = drawings[0];
  if (first?.sticky && first.lastRow === first.firstRow) first.sticky = false;
  return drawings.filter(({ cover, rail, sticky, divided }) => cover || rail || sticky || divided);
}

/** The block at a height of the screen, in rows as `BlockDrawing.top` is. */
export function drawingAt(drawings: readonly BlockDrawing[], at: number): BlockDrawing | null {
  return drawings.find((drawing) => drawing.top <= at && at < drawing.bottom) ?? null;
}

/** Sizes of what stands at the end of a row, in pixels. Text there is in a
 * fixed-width font of `metaSize` pixels, and none of those has characters wider
 * than 7 at 11. */
const ROW_END = { character: 7 / 11, dot: 12, button: 24, gap: 10, padding: 12 };

/**
 * Size of what chrome says beside a command, for a terminal whose text is
 * `fontSize` pixels: somewhat smaller, no smaller than the app's smallest text,
 * and never larger than the terminal's own.
 */
export function metaSize(fontSize: number): number {
  return Math.min(fontSize, Math.max(11, Math.round(fontSize * 1.76) / 2));
}

const textWidth = (text: string, size: number): number =>
  cellsAtMost(text) * ROW_END.character * size;
const statusWidth = (text: string, size: number): number =>
  text === "" ? 0 : textWidth(text, size) + ROW_END.dot;
const toolsWidth = (count: number): number =>
  count === 0 ? 0 : count * ROW_END.button + ROW_END.gap;

/** What is written at the end of a command's own row; "" for what is not. */
export interface RowEnd {
  /** The exit status of a command that failed. */
  status: string;
  took: string;
  at: string;
}

/**
 * What the end of a drawing's own row has room for beside `tools` buttons,
 * with text of `size` pixels.
 * Where there is too little, the time goes first and then how long the command
 * took; nothing is cut short. null: there is nothing to write.
 */
export function rowEnd(drawing: BlockDrawing, tools: number, cols: number, size = 11): RowEnd | null {
  const { startedAt, endedAt } = drawing.block.meta;
  let room = drawing.room - ROW_END.padding - toolsWidth(tools);
  const status = exitTag(drawing.block);
  if (statusWidth(status, size) > room) return null;
  const end: RowEnd = { status, took: "", at: "" };
  if (status !== "") room -= statusWidth(status, size) + ROW_END.gap;

  if (cols >= NARROW_COLS && endedAt != null) {
    // A command that took no time to speak of is not timed.
    const timed = startedAt != null && endedAt - startedAt >= 1000;
    const took = timed ? formatDuration(endedAt - startedAt) : "";
    const at = formatBlockTime(endedAt);
    if (took !== "" && textWidth(took, size) <= room) {
      end.took = took;
      room -= textWidth(took, size) + ROW_END.gap;
    }
    if (end.took === took && textWidth(at, size) <= room) end.at = at;
  }
  return end.status || end.took || end.at ? end : null;
}

export interface ToolsPlace {
  drawing: BlockDrawing;
  tools: BlockTool[];
  /** Nobody is at the block: the toolbar is there because an agent's session
   * offers something at all times. */
  resting: boolean;
}

/**
 * The block the one toolbar of a terminal stands on.
 *
 * `held`: the block whose menu is open, or one of whose buttons is pressed or
 * has the focus. It keeps the toolbar whatever moves under the pointer, so that
 * a button never acts on another block than the one it was pressed for.
 * `asking`: the blocks the pointer and the keyboard are at, the later one first.
 */
export function toolsPlace(
  drawings: readonly BlockDrawing[],
  context: BlockChromeSnapshot["context"],
  held: string | null,
  asking: readonly (string | null)[],
  size = 11,
): ToolsPlace | null {
  const on = (drawing: BlockDrawing | undefined, resting: boolean): ToolsPlace | null => {
    if (!drawing || drawing.cover?.kind === "blank" || drawing.block.entry === "live") return null;
    const tools = blockTools(drawing.block, context);
    if (tools.length === 0) return null;
    // Where the rows stay the buttons stand on a blank end of the first one,
    // beside the exit status. Without the room the rail's menu has them.
    const needed = ROW_END.padding + toolsWidth(tools.length) + statusWidth(exitTag(drawing.block), size);
    if (!drawing.cover && !drawing.sticky && drawing.room < needed) return null;
    return { drawing, tools, resting };
  };
  const byId = (id: string | null) => drawings.find((drawing) => drawing.block.id === id);
  if (held !== null) return on(byId(held), false);
  for (const id of asking) {
    const place = on(byId(id), false);
    if (place) return place;
  }
  // Nobody is at a block. In an agent's session the way back to the agent is
  // there all the same, on the newest command.
  if (!ofAgent(context)) return null;
  return on(drawings.filter(({ block }) => block.entry === "command").pop(), true);
}

/**
 * Those of `tools` that have room in the header of a drawing without standing
 * over how the command ended. The last one, the menu, has what all of them do:
 * it always stays, and the ones farthest from it go first. `cell` is the width
 * of a cell and `character` that of one character beside the command.
 */
export function toolsInHeader(
  { drawing, tools }: ToolsPlace,
  cols: number,
  cell: number,
  character: number,
  now: number,
): BlockTool[] {
  const { block, cover, sticky } = drawing;
  if (!cover && !sticky) return tools;
  const { meta, ownRow, afterTools } = headerText(block, sticky ? 1 : cover!.rows, cols, now);
  let room = cols * cell - afterTools * character;
  // On a row of its own the exit status is at the start of it, and beside a
  // command in front of where it ran and of the times.
  if (ownRow) room -= statusCells(meta) * character;
  else if (meta.status !== "" && meta.at !== "") {
    room = (metaWidth(meta) - statusCells(meta) - afterTools) * character;
  }
  const fit = Math.floor(room / ROW_END.button);
  return tools.slice(-Math.max(1, fit));
}

/** Room between the text and the banner, and between the banner and the end
 * of the terminal. */
const BANNER_GAP = 4;
const BANNER_FOOT = 2;

/**
 * Where the banner stands that says an agent waits: under the last row of the
 * block it is about. Where there is no room for it under that row it moves up,
 * but only over rows with nothing on them; else it reaches into the space
 * under the terminal. `bottomOf` is the bottom edge of a row and `isBlank`
 * whether nothing is on it, both for rows from `first` to `last`.
 */
export function placeBanner(
  first: number,
  last: number,
  bottomOf: (row: number) => number,
  isBlank: (row: number) => boolean,
  height: number,
): { top: number; compact: boolean } {
  const under = bottomOf(last) + BANNER_GAP;
  const compact = height - under < 44;
  const own = compact ? 28 : 40;
  const lowest = height - own - BANNER_FOOT;
  let top = under;
  if (under > lowest) {
    let row = last;
    while (row >= first && bottomOf(row) + BANNER_GAP > lowest && isBlank(row)) row -= 1;
    if (row >= first && bottomOf(row) + BANNER_GAP <= lowest) top = lowest;
  }
  return { top, compact };
}
