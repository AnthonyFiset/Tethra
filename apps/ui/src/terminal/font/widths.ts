// Gives a column the same place in every row, whatever font its characters are
// set in and however many elements the row is made of.
//
// xterm's DOM renderer keeps characters in their columns by letter spacing: the
// width of a cell less the width of the character. Two roundings spoil that.
//
// It measures a character over 32 copies and as a whole number of pixels. What
// that takes away adds up along a row, and differs from font to font. The glyph
// font's lines are a font of their own: beside Menlo at 13 px, the right-hand
// corners of a box 110 columns wide stood 3 pixels inside the line they belong
// to. Here characters are measured as exactly as the browser lays them out.
//
// And it gives the grid a whole number of pixels, which leaves a cell any
// fraction of one, while a browser rounds the width of every element up to its
// next step. A row of plain text is one element, a row of code one for every
// word: at 14 px a line beside them moved by up to a pixel from row to row. A
// cell is a whole number of those steps here, so there is nothing to round.
import type { Terminal } from "@xterm/xterm";

/** The elements xterm measures in, one each for plain, bold, italic and both. */
const MEASURING = ".xterm-width-cache-measure-container > .xterm-char-measure-element";

/** What xterm measures before anything else, in the first of them: plain text. */
const TEXT = "W".repeat(32);

/** The same of the glyph font. */
const LINES = "\u2500".repeat(32);

/** How many times those two are measured at once, to divide the rounding. */
const TIMES = 8;

/**
 * The step WebKit lays elements out in, in CSS pixels. It rounds up to it.
 * Chromium does the same with 1/64 of a device pixel.
 */
const STEP = 1 / 64;

/**
 * A cell is a whole number of these wide. That is a whole number of steps in
 * both browsers, at 125, 150 and 175 percent too. A single step would not do:
 * some columns would begin exactly where a glyph moves to the next fraction of
 * a device pixel. With four, the padding in front of every row keeps them all
 * clear of those places (`--term-row-bias` in styles.css).
 */
const CELL_STEP = 1 / 16;

/**
 * The width `element` is laid out with; 0 when it is not displayed, which is
 * what xterm expects then. This is the computed width because a transform on
 * anything around the terminal leaves it alone.
 */
function laidOutWidth(element: HTMLElement): number {
  return Number.parseFloat(getComputedStyle(element).width) || 0;
}

/**
 * A printed `width` in whole steps, never less than the real one.
 *
 * WebKit prints it exactly, Chromium only six digits of it. Below 1000 pixels
 * that is three decimals, enough to find the step again. From there on it is
 * two, which may fall short by a third of a step, and the next one is taken.
 *
 * Whole steps are exact in the 32 bits xterm keeps for plain ASCII text as well
 * as in the 64 it keeps for the rest, so equal widths stay equal.
 */
function inSteps(width: number): number {
  if (width === 0) return 0;
  const steps = width / STEP;
  const found = width < 1000 || Number.isInteger(steps);
  return Math.ceil(steps + (found ? -0.04 : 0.32)) * STEP;
}

/** The width of `characters`, 32 of them, in `element`, as closely as it can be had. */
function widthOf(characters: string, element: HTMLElement): number {
  const before = element.textContent;
  element.textContent = characters.repeat(TIMES);
  const width = inSteps(laidOutWidth(element)) / TIMES;
  element.textContent = before;
  return width;
}

/** Have xterm measure characters as exactly as they are laid out. Returns the way to stop. */
function measureExactly(elements: readonly HTMLElement[]): () => void {
  // The text font and the glyph font fill whole rows, so these two widths are
  // taken more closely than a step over 32 characters. They stand for every
  // character within a step of them, which therefore costs xterm no more to
  // measure than it did.
  let text = 0;
  let lines = 0;
  for (const element of elements) {
    Object.defineProperty(element, "offsetWidth", {
      configurable: true,
      get() {
        if (element === elements[0] && element.textContent === TEXT) {
          text = widthOf(TEXT, element);
          lines = widthOf(LINES, element);
          // Fonts of one width differ by a hair: JetBrains Mono is 1/8000 pixel
          // narrower than the glyph font. xterm draws neighbours as one element
          // only where their widths are equal, and a page of tables takes it
          // nearly twice as long where they are not. The wider one counts, so
          // that no element reaches past its last cell and is rounded up.
          if (Math.abs(lines - text) <= STEP) text = lines = Math.max(lines, text);
          return text;
        }
        const width = laidOutWidth(element);
        return [text, lines].find((known) => Math.abs(width - known) < STEP + 0.001) ?? inSteps(width);
      },
    });
  }
  return () => {
    for (const element of elements) Reflect.deleteProperty(element, "offsetWidth");
  };
}

/** What xterm's renderer has worked out about its grid, as far as it is used here. */
interface Dimensions {
  readonly css: { readonly canvas: { width: number } };
  readonly device: { readonly cell: { readonly width: number } };
}

/** Where xterm keeps that. Its own addon for fitting a terminal to a pane reads it there too. */
function dimensionsOf(terminal: Terminal): Dimensions | undefined {
  const { _core } = terminal as unknown as {
    _core?: { _renderService?: { dimensions?: Dimensions } };
  };
  return _core?._renderService?.dimensions;
}

/** Have xterm make its cells a whole number of steps wide. Returns the way to stop. */
function roundCells(terminal: Terminal): () => void {
  const dimensions = dimensionsOf(terminal);
  if (!dimensions) return () => {};
  const { canvas } = dimensions.css;
  let { width } = canvas;
  Object.defineProperty(canvas, "width", {
    configurable: true,
    enumerable: true,
    get: () => width,
    // xterm divides this by the columns for the width of a cell. It has rounded
    // what it passes here to a whole pixel, which is too coarse for a narrow
    // pane: at the default size, 63 columns would get another cell than 64.
    set() {
      const cell = dimensions.device.cell.width / devicePixelRatio;
      width = Math.round(cell / CELL_STEP) * CELL_STEP * terminal.cols;
    },
  });
  return () => {
    Object.defineProperty(canvas, "width", { configurable: true, enumerable: true, writable: true, value: width });
  };
}

/**
 * Have xterm forget the widths it has measured and size its grid again, which
 * it does when a font option changes.
 */
export function measureAgain(terminal: Terminal): void {
  const { fontWeightBold } = terminal.options;
  terminal.options.fontWeightBold = fontWeightBold === 600 ? 700 : 600;
  terminal.options.fontWeightBold = fontWeightBold;
}

/**
 * Keep the columns of `terminal` straight from now on. Returns the way to stop;
 * what has been worked out by then stays in use until the font or the size
 * changes. Before a terminal is open it has nothing to measure in, and is left
 * alone.
 */
export function alignColumns(terminal: Terminal): () => void {
  const elements = [...(terminal.element?.querySelectorAll<HTMLElement>(MEASURING) ?? [])];
  if (elements.length === 0) return () => {};
  const measureAsBefore = measureExactly(elements);
  const sizeAsBefore = roundCells(terminal);
  measureAgain(terminal);
  return () => {
    measureAsBefore();
    sizeAsBefore();
  };
}
