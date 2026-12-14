/**
 * Where the rows of a terminal stand in its window.
 *
 * A shell fills its screen from the top, and the app's prompt box is under the
 * last row: after a short command there would be an empty field between the
 * two. So the picture of the rows is moved down until the last row that says
 * something stands right above the box, and what is empty is at the top. The
 * rows stay what they are to the shell and to every program.
 *
 * Everything here is counted in rows, and `row` is a row of the whole buffer.
 */

/** What tells a row that says something from one that does not. */
export interface UsedRows {
  isEmpty(row: number): boolean;
}

export interface ProgramScreen {
  /** The first row of the screen that programs draw on, and how many it has. */
  top: number;
  rows: number;
  cols: number;
  cursorRow: number;
}

/**
 * How many rows at the foot of the screen are free. `hiddenFrom`: the prompt
 * box has the shell's line, and from this row on the terminal shows nothing.
 * Elsewhere the cursor's row is in use, also an empty one: the next thing to
 * happen happens there.
 */
export function freeRows(grid: UsedRows, screen: ProgramScreen, hiddenFrom: number | null): number {
  const last = screen.top + screen.rows - 1;
  let row = hiddenFrom === null ? last : Math.min(last, hiddenFrom - 1);
  const stop = hiddenFrom === null ? Math.max(screen.cursorRow, screen.top - 1) : screen.top - 1;
  while (row > stop && grid.isEmpty(row)) row -= 1;
  return Math.min(screen.rows, last - row);
}

/** The free rows that count, and the size of the screen they were counted on. */
export interface FreeRows {
  free: number;
  rows: number;
  cols: number;
}

/**
 * What counts after `now` was measured. While a command runs the rows only
 * ever move up: a progress bar or an agent's own box gets shorter and longer
 * many times a second, and the window must not jump with it. The shell's next
 * prompt, and a screen of another size, are measured anew.
 */
export function freeRowsThatCount(
  before: FreeRows | null,
  now: FreeRows,
  atPrompt: boolean,
): FreeRows {
  if (atPrompt || !before || before.rows !== now.rows || before.cols !== now.cols) return now;
  return now.free < before.free ? now : before;
}

/**
 * How many rows the picture is moved down. Scrolling back by some rows brings
 * as many into view from above, so it is moved by so many less: what stands at
 * the box stays there until the window is full. `room` is how many rows there
 * is room for now; the terminal gets them a moment later. The part of a row
 * that is left over goes to the top as well, so that the last row of a full
 * window is no further from the box than that of a short one.
 */
export function rowsDown(
  counted: FreeRows,
  view: { scrolledBack: number; rows: number; room: number },
): number {
  return Math.max(0, counted.free - view.scrolledBack) + (view.room - view.rows);
}
