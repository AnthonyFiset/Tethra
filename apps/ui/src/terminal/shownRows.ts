// What stands in place of the terminal's own rows, for who reads the terminal:
// a selection that is copied, and Find. Where a header covers the rows a
// command was typed on, the command is what is seen there, and the prompt under
// it is not.

import type { Terminal } from "@xterm/xterm";
import { getTerminalBlocksUi } from "../lib/prefs";
import {
  HEADER_TEXT_COL,
  cachedGrid,
  chromeViewOf,
  gridOf,
  headerText,
  headerWords,
  planChrome,
  saysPlaceAbove,
  type BlockChrome,
  type HeaderLine,
  type HeaderText,
} from "./blockModel";
import {
  getBlockChromeView,
  rowsAreTaken,
  type BlockChromeEntry,
} from "./blocks";
import { charactersOf } from "./pure/characters";

/** Rows of the terminal that something else is drawn over. */
export interface CoveredRows {
  first: number;
  last: number;
  /** null: nothing is seen there. */
  header: ShownCommand | null;
}

/** A command in its header, as it is drawn. */
export interface ShownCommand {
  blockId: string;
  /** All of the command, as it was typed. */
  command: string;
  /** What the header shows of it. */
  words: string;
  lines: readonly HeaderLine[];
}

export function shownCommand(block: BlockChromeEntry, text: HeaderText): ShownCommand {
  return { blockId: block.id, command: block.commandText, words: headerWords(text), lines: text.lines };
}

/** The covered rows from `first` to `last`, top to bottom. */
export function coveredRows(
  sessionId: string,
  terminal: Terminal,
  first: number,
  last: number,
): CoveredRows[] {
  if (!getTerminalBlocksUi() || terminal.buffer.active.type !== "normal" || rowsAreTaken(sessionId)) return [];
  const snapshot = getBlockChromeView(sessionId, first, last);
  if (!snapshot) return [];
  const grid = cachedGrid(gridOf(terminal));
  const view = {
    ...chromeViewOf(terminal, false, grid),
    viewportStart: first,
    viewportEnd: last,
    screenRows: terminal.rows,
  };
  const blocks = new Map(snapshot.blocks.map((block) => [block.id, block]));
  const now = Date.now();
  return planChrome(view, snapshot).flatMap((plan: BlockChrome): CoveredRows[] => {
    const { cover } = plan;
    const block = blocks.get(plan.blockId);
    if (!cover || !block || cover.lastRow < first || cover.firstRow > last) return [];
    const rows = { first: cover.firstRow, last: cover.lastRow };
    if (cover.kind !== "header") return [{ ...rows, header: null }];
    const text = headerText(
      block,
      cover.lastRow - cover.firstRow + 1,
      terminal.cols,
      now,
      saysPlaceAbove(grid, plan),
    );
    return [{ ...rows, header: shownCommand(block, text) }];
  });
}

/** Where in a row of the header the string index `at` of its words is drawn. */
export function columnOf(line: HeaderLine, at: number): number {
  let column = HEADER_TEXT_COL;
  for (const { from, cells } of charactersOf(line.text)) {
    if (line.from + from >= at) break;
    column += cells;
  }
  return column;
}

/** The characters of a header's row that stand from one column up to another, as
 * string indexes of its words; null: there is none. */
export function wordsBetween(
  line: HeaderLine,
  from: number,
  to: number,
): { from: number; to: number } | null {
  let column = HEADER_TEXT_COL;
  let found: { from: number; to: number } | null = null;
  for (const character of charactersOf(line.text)) {
    const end = column + character.cells;
    // A character belongs to the cell it starts in, and one that has none to the
    // character it is drawn with.
    if (column >= from && column < to) {
      found ??= { from: line.from + character.from, to: 0 };
      found.to = line.from + character.to;
    }
    column = end;
  }
  return found;
}
