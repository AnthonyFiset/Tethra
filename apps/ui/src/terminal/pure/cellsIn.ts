/**
 * How many cells a terminal gets in the space it is given.
 *
 * xterm's fit addon works this out for a terminal that is on the page. This is
 * for one that is not there yet: its shell has to be started with a size.
 */

export interface Box {
  readonly width: number;
  readonly height: number;
}

export interface Cells {
  readonly cols: number;
  readonly rows: number;
}

/**
 * `margin` is what the terminal keeps free on both sides together. Null when
 * there is no room for a terminal, which is what a hidden pane measures.
 */
export function cellsIn(room: Box, margin: Box, cell: Box): Cells | null {
  const cols = Math.floor((Math.trunc(room.width) - margin.width) / cell.width);
  const rows = Math.floor((Math.trunc(room.height) - margin.height) / cell.height);
  return cols >= 2 && rows >= 1 ? { cols, rows } : null;
}

/**
 * The same, told by a terminal of which only the space and the cells in it are
 * known. A cell may then be a little smaller than it looks from here, never
 * larger, so the answer is at most what the terminal will have.
 */
export function cellsLike(room: Box, margin: Box, other: Box & Cells): Cells | null {
  const { width, height, cols, rows } = other;
  return cellsIn(room, margin, {
    width: (width - margin.width) / cols,
    height: (height - margin.height) / rows,
  });
}
