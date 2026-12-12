// How large a cell was in the last terminal that each engine has drawn.
//
// The first tab of a window has no other terminal to measure. How many columns
// the last one had says little: its window may have been wider, and then zsh
// leaves a "%" above its first prompt. The size of a cell is the same in every
// window, for as long as the font is.
import { currentTerminalFont } from "./font";
import { cellsIn, type Box, type Cells } from "./pure/cellsIn";

export type CellEngine = "xterm" | "native";

/** A cell, and what the terminal keeps free on both sides together. */
export interface Measured {
  readonly cell: Box;
  readonly margin: Box;
}

const storageKey = (engine: CellEngine): string => `tethra.terminal.cell.${engine}`;

/** All that the size of a cell depends on. */
const fontNow = (): string => JSON.stringify([currentTerminalFont(), globalThis.devicePixelRatio]);

const isBox = (value: unknown, least: number): value is Box => {
  const { width, height } = (value ?? {}) as Partial<Box>;
  return [width, height].every((side) => Number.isFinite(side) && side! >= least && side! < 1000);
};

/** Keeps what a terminal measures now. */
export function keepCell(engine: CellEngine, { cell, margin }: Measured): void {
  if (!isBox(cell, 1) || !isBox(margin, 0)) return;
  try {
    const note = JSON.stringify({ font: fontNow(), cell, margin });
    if (localStorage.getItem(storageKey(engine)) !== note) localStorage.setItem(storageKey(engine), note);
  } catch {
    // Without a storage the first tab has the size of the last one.
  }
}

/** How many cells a terminal has in `room`, if one with this font has been drawn before. */
export function cellsByMemory(engine: CellEngine, room: Box): Cells | null {
  try {
    const { font, cell, margin } = JSON.parse(localStorage.getItem(storageKey(engine)) ?? "null") ?? {};
    if (font !== fontNow() || !isBox(cell, 1) || !isBox(margin, 0)) return null;
    return cellsIn(room, margin, cell);
  } catch {
    return null;
  }
}
