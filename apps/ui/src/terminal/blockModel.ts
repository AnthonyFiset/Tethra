// Decisions of the blocks UI that need no DOM: they read terminal rows and the
// block snapshot and return plain values, so they can be checked under Node
// against a real xterm buffer. The tracker (blocks.ts) places commands with
// them and the overlay draws what `planChrome` returns.

import type { Terminal } from "@xterm/xterm";
import { formatDuration } from "./blockChrome";
import type { BlockChromeEntry, BlockChromeSnapshot } from "./blocks";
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
 * Whether the rows from (startRow, startCol) down to maxRow show `text` (a
 * squeezed command line), read greedily. Returns the last row holding part of
 * it, or null.
 *
 * A short prefix may be skipped on every row after the first (a continuation
 * prompt such as `for> `); with `freeFirst`, any prefix of the first row too
 * (the prompt itself, when the end of the prompt is not known). The rest of
 * the row on which the text ends may hold something else (a right prompt).
 */
export function flowMatch(
  grid: GridReader,
  startRow: number,
  startCol: number,
  maxRow: number,
  text: string,
  freeFirst: boolean,
): number | null {
  let rest = text;
  let last = -1;
  for (let row = startRow; row <= maxRow && rest !== ""; row++) {
    const shown = squeeze(grid.rowText(row, row === startRow ? startCol : 0));
    if (shown === "") {
      if (row === startRow && !freeFirst) return null;
      continue;
    }
    const maxSkip =
      row === startRow ? (freeFirst ? shown.length - 1 : 0) : Math.min(24, shown.length - 1);
    let matched = false;
    for (let skip = 0; skip <= maxSkip; skip++) {
      const tail = skip === 0 ? shown : shown.slice(skip);
      if (rest.startsWith(tail)) {
        rest = rest.slice(tail.length);
        matched = true;
        break;
      }
      if (tail.startsWith(rest)) {
        rest = "";
        matched = true;
        break;
      }
    }
    if (!matched) return null;
    last = row;
  }
  return rest === "" && last >= 0 ? last : null;
}

/**
 * What the screen shows from (row, col) to the end of the typed line: that
 * row, joined with the rows the line goes on over.
 */
export function screenInput(
  grid: GridReader,
  row: number,
  col: number,
  maxRow: number,
): { text: string; end: number } {
  let end = row;
  let text = grid.rowText(row, col, false);
  while (end + 1 <= maxRow && lineContinues(grid, end + 1)) {
    end += 1;
    text += grid.rowText(end, 0, false);
  }
  return { text: text.trimEnd(), end };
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
  /** The command line the shell reported; null when it reported none. */
  text: string | null;
  /** The reported text is not the whole line (cut, or only its first part). */
  incomplete: boolean;
  /** Reported after the command ran: the rows above cRow hold its output too. */
  late: boolean;
}

export interface Placement {
  label: string;
  source: LabelSource;
  /** Last row of the prompt region [aRow, end]; null: no row may be replaced. */
  end: number | null;
  /**
   * Which rule decided. "shell": the text follows the end of the prompt.
   * "prefix": it follows something on the prompt's row. "relocated": it is on
   * a later row. "screen": the rows after the prompt show other text, which
   * became the label. "empty": they show nothing yet. "none": nothing could
   * be placed.
   */
  rule: "shell" | "prefix" | "relocated" | "screen" | "empty" | "none";
  /** The shell reported a text and the label is not it. */
  disagrees: boolean;
}

/**
 * Finds the rows a command's prompt and typed line occupy, and its label.
 *
 * The label is the shell's own text whenever the screen does not contradict
 * it. The region always starts on the row the shell marked as the start of
 * its prompt and never reaches the row the command started on.
 */
export function placeCommand(grid: GridReader, input: PlacementInput): Placement {
  const { aRow, aCol, cRow } = input;
  const reported = input.text !== null && input.text.trim() !== "" ? input.text : null;
  const want = reported === null ? "" : squeeze(reported);
  const unplaced: Placement = {
    label: reported ?? "",
    source: reported === null ? "none" : "shell",
    end: null,
    rule: "none",
    disagrees: false,
  };
  // A prompt that starts in the middle of a row shares it with the output
  // before it: replacing the row would hide that output.
  if (aCol !== 0) return unplaced;
  // An end-of-prompt position at or below the row the command started on is
  // left over from a prompt that was drawn again in fewer rows.
  const b =
    input.b && input.b.row >= aRow && (cRow === null || input.b.row < cRow) ? input.b : null;
  const maxRow = cRow !== null ? cRow - 1 : Math.min(input.lastRow, (b ? b.row : aRow) + 40);
  if (maxRow < aRow) return unplaced;

  const widen = (end: number): number => {
    if (!input.incomplete) return end;
    // The rest of the line is on the rows before the command started.
    if (cRow !== null && !input.late) return maxRow;
    let last = end;
    while (last + 1 <= maxRow && lineContinues(grid, last + 1)) last += 1;
    return last;
  };

  if (reported !== null && want !== "") {
    if (b) {
      const end = flowMatch(grid, b.row, b.col, maxRow, want, false);
      if (end !== null) {
        return { label: reported, source: "shell", end: widen(end), rule: "shell", disagrees: false };
      }
    }
    const from = b ? b.row : aRow;
    if (from === aRow || cRow !== null) {
      const end = flowMatch(grid, from, 0, maxRow, want, true);
      if (end !== null) {
        return { label: reported, source: "shell", end: widen(end), rule: "prefix", disagrees: false };
      }
    }
    if (cRow !== null) {
      // A history expansion is echoed on its own row before it runs. All
      // rows up to the command's start were drawn before it ran.
      for (let row = aRow; row <= maxRow; row++) {
        const end = flowMatch(grid, row, 0, maxRow, want, true);
        if (end === null) continue;
        let blankBelow = true;
        for (let y = end + 1; y <= maxRow; y++) {
          if (grid.rowText(y) !== "") {
            blankBelow = false;
            break;
          }
        }
        if (blankBelow) {
          return {
            label: reported,
            source: "shellRelocated",
            end: maxRow,
            rule: "relocated",
            disagrees: false,
          };
        }
      }
    }
  }
  if (b) {
    const shown = screenInput(grid, b.row, b.col, maxRow);
    if (shown.text !== "") {
      return {
        label: shown.text,
        source: "screen",
        end: shown.end,
        rule: "screen",
        disagrees: reported !== null,
      };
    }
    if (reported !== null) {
      return { label: reported, source: "shell", end: b.row, rule: "empty", disagrees: false };
    }
  }
  return unplaced;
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

/**
 * Whether the rows from `first` still read as `expected` (from `regionText`).
 * Returns the last row of the region as it is laid out now, or null when the
 * rows show something else. With `lastIsPrefix` the last line only has to
 * start with the expected text (a prompt with typed text after it).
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
    const want = expected[i];
    let got = withoutSpace(grid.rowText(row));
    let end = row;
    while (got.length < want.length && grid.isWrapped(end + 1)) {
      end += 1;
      got += withoutSpace(grid.rowText(end));
    }
    const prefix = lastIsPrefix && i === expected.length - 1;
    if (prefix ? !got.startsWith(want) : got !== want) return null;
    row = end + 1;
  }
  return row - 1;
}

/** A prompt taller than this is not believed. */
export const PROMPT_MAX_ROWS = 8;

/**
 * First row of a prompt that was drawn again and now ends on `endRow`.
 * `before` is what the prompt read until then. Where it reads the same it is
 * found by its text; where its own text changed (a clock, the mode of the line
 * editor) it is taken to have as many lines as it had. It never starts above
 * `floor`: what is there was on screen before the prompt was.
 */
export function redrawnPromptTop(
  grid: GridReader,
  before: readonly string[],
  endRow: number,
  floor: number,
): number {
  for (let top = endRow; top >= Math.max(floor, endRow - PROMPT_MAX_ROWS); top--) {
    if (verifyRegion(grid, top, before, true) === endRow) return top;
  }
  let top = endRow;
  for (let lines = before.length; top > floor; top--) {
    if (!grid.isWrapped(top)) lines -= 1;
    if (lines === 0) break;
  }
  return top;
}

/**
 * A command's output as text: rows outStart..dRow-1, plus the part of row
 * dRow left of dCol when the output did not end its last line. Rows the
 * terminal wrapped are joined into their line, the mark zsh prints after an
 * unfinished last line (a bold, inverse `%` or `#`) is dropped, and so are
 * trailing blanks and trailing blank lines. At most the last `maxRows` rows
 * are read.
 */
export function joinOutput(
  grid: GridReader,
  outStart: number,
  dRow: number,
  dCol: number,
  maxRows = 20_000,
): string {
  const lastRow = dCol > 0 ? dRow : dRow - 1;
  if (outStart < 0 || lastRow < outStart) return "";
  const from = Math.max(outStart, lastRow - maxRows + 1);
  const lines: string[] = [];
  for (let row = from; row <= lastRow; row++) {
    let endCol = row === dRow && dCol > 0 ? dCol : grid.cols;
    if (row === lastRow) {
      let x = endCol - 1;
      while (x >= 0 && isBlankCell(grid.cell(row, x))) x -= 1;
      const cell = x >= 0 ? grid.cell(row, x) : null;
      if (cell && (cell.chars === "%" || cell.chars === "#") && cell.inverse && cell.bold) {
        endCol = x;
      }
    }
    const continues = row < lastRow && grid.isWrapped(row + 1);
    const text = grid.rowText(row, 0, !continues, endCol);
    if (row > from && grid.isWrapped(row)) lines[lines.length - 1] += text;
    else lines.push(text);
  }
  while (lines.length > 0 && lines[lines.length - 1].trim() === "") lines.pop();
  return lines.join("\n");
}

const LABEL_MAX = 160;
const TITLE_LINE_MAX = 200;
const TITLE_LINES = 24;
const LINE_BREAK = /\r\n|[\n\r\v\f\u0085\u2028\u2029]/;

/** Whether inserting the text at a prompt would press Enter for the user. */
export function hasLineBreak(text: string): boolean {
  return LINE_BREAK.test(text);
}

export interface BlockLabel {
  /** One line, safe to draw in chrome. */
  text: string;
  /** Lines of the command the label does not show. */
  moreLines: number;
  /** The lines after the one in `text` (up to a cap), each safe to draw. */
  rest: string[];
  /** Every line (up to a cap that is stated), each safe to draw. */
  title: string;
}

/**
 * How a command is shown in chrome. The text was chosen by a program: every
 * part passes the display filter, so nothing in it is invisible or reorders
 * what is around it. A command of several lines shows its first line and
 * says how many more there are; a label that is not the whole command says so.
 */
export function labelOf(command: string, incomplete = false): BlockLabel {
  const lines = command.split(LINE_BREAK);
  while (lines.length > 1 && lines[lines.length - 1].trim() === "") lines.pop();
  const shownIndex = Math.max(0, lines.findIndex((line) => line.trim() !== ""));
  let text = displaySafe(lines[shownIndex].trim(), LABEL_MAX);
  if (incomplete && !text.endsWith("…")) text += "…";
  const titleLines = lines.slice(0, TITLE_LINES).map((line) => displaySafe(line, TITLE_LINE_MAX));
  if (lines.length > TITLE_LINES) {
    titleLines.push(`… and ${lines.length - TITLE_LINES} more lines`);
  }
  const rest = titleLines.slice(shownIndex + 1, TITLE_LINES);
  if (incomplete) titleLines.push("(the shell reported only part of this command)");
  return { text, moreLines: lines.length - 1, rest, title: titleLines.join("\n") };
}

/** How a command ended, in words: what its status rail is called and what
 * its tooltip says. "" for an entry that ran nothing. */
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
        ? `Running for ${formatDuration(now - startedAt)}`
        : "Running";
    case "ok":
      return took ? `Succeeded in ${took}` : "Succeeded";
    case "failed":
      return took
        ? `Failed with exit status ${block.exitCode} after ${took}`
        : `Failed with exit status ${block.exitCode}`;
    case "unknown":
      return "Ended. The shell did not report an exit status.";
    default:
      return "";
  }
}

/** The exit status as short text, for a failed command that has no header
 * to say it in. "" otherwise. */
export function exitTag(block: BlockChromeEntry): string {
  return block.status === "failed" ? `exit ${block.exitCode}` : "";
}

/** Whether the last `cells` cells of a row are blank, so that text drawn
 * over them hides nothing. */
export function tailBlank(grid: GridReader, row: number, cells: number): boolean {
  if (cells <= 0 || cells > grid.cols) return false;
  return grid.rowText(row, grid.cols - cells) === "";
}

export type BlockActionId = "copyCommand" | "copyOutput" | "shareBlock" | "rerun";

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
  const noOutput = block.running
    ? "The command is still running."
    : block.outputText === ""
      ? "This command printed nothing."
      : null;
  items.push({ id: "copyOutput", label: "Copy output", blocked: noOutput });
  if (known) {
    items.push({
      id: "shareBlock",
      label: "Share block",
      blocked: block.running ? "The command is still running." : null,
    });
    items.push({ id: "rerun", label: "Re-run", blocked: block.rerunBlocked });
  }
  return {
    items,
    note: known
      ? null
      : "The shell did not say which command ran here, so it cannot be copied or run again.",
  };
}

// ---------------------------------------------------------------------------
// What is drawn where.

export interface ChromeView {
  /** First and last row on screen. */
  viewportStart: number;
  viewportEnd: number;
  /** Row the cursor is on in the normal screen. */
  cursorRow: number;
  grid: GridReader;
  /** A full-screen program owns the session. */
  screenApp: boolean;
}

export function chromeViewOf(terminal: Terminal, screenApp: boolean): ChromeView {
  const active = terminal.buffer.active;
  const normal = terminal.buffer.normal;
  return {
    viewportStart: active.viewportY,
    viewportEnd: active.viewportY + terminal.rows - 1,
    cursorRow: normal.baseY + normal.cursorY,
    grid: gridOf(terminal),
    screenApp: screenApp || active.type !== "normal",
  };
}

export interface BlockChrome {
  blockId: string;
  /**
   * Rows replaced by one opaque element. "header": a command's header.
   * "blank": a prompt that was left empty. "live": the prompt being typed at.
   */
  cover: { kind: "header" | "blank" | "live"; firstRow: number; lastRow: number } | null;
  /** Rows the status rail in the gutter runs along. It hides no cell. */
  rail: { firstRow: number; lastRow: number } | null;
}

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
  const screenRows = view.viewportEnd - view.viewportStart + 1;
  if (first > view.viewportEnd) return null;

  if (block.entry === "live") {
    if (!block.verified || !block.coverable || snapshot.uncoverLivePrompt) return null;
    if (!block.regionLogical) return null;
    const promptEnd = verifyRegion(view.grid, first, block.regionLogical, true);
    if (promptEnd === null || view.cursorRow < promptEnd) return null;
    if (view.cursorRow < view.viewportStart || view.cursorRow - first >= screenRows) return null;
    // Between the prompt and the cursor there is nothing but the typed line.
    for (let row = promptEnd + 1; row <= view.cursorRow; row++) {
      if (!lineContinues(view.grid, row)) return null;
    }
    return {
      blockId: block.id,
      cover: { kind: "live", firstRow: first, lastRow: view.cursorRow },
      rail: null,
    };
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

  let cover: BlockChrome["cover"] = null;
  if (
    block.verified &&
    block.coverable &&
    regionEnd !== null &&
    regionEnd <= last &&
    !cursorInside(regionEnd) &&
    regionEnd - first < screenRows
  ) {
    const empty = block.entry === "promptOnly" && block.commandText === "";
    cover = { kind: empty ? "blank" : "header", firstRow: first, lastRow: regionEnd };
  }
  let rail: BlockChrome["rail"] = null;
  if (block.entry === "command") {
    // While the command runs, nothing below its own prompt rows.
    const railEnd = block.running ? Math.min(regionEnd ?? block.commandLine, last) : last;
    if (railEnd >= first && !(block.running && cursorInside(railEnd))) {
      rail = { firstRow: first, lastRow: railEnd };
    }
  }
  if (!cover && !rail) return null;
  return { blockId: block.id, cover, rail };
}
