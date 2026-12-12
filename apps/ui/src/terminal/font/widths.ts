// Makes a box as wide as the text in it, whatever font the text is set in.
//
// xterm's DOM renderer keeps characters in their columns by letter spacing:
// the width of a cell less the width of the character, which it measures over
// 32 copies and as a whole number of pixels. What that rounds away, up to 1/64
// pixel, adds up along the row. Every row of one font is off by the same, so
// nothing shows. But the glyph font's lines are a font of their own, and off
// by something else: beside Menlo at 13 px, the right-hand corners of a box
// 110 columns wide stood 3 pixels inside the line they belong to.
//
// The elements xterm measures in are part of the document, and the browser
// knows to 1/64 pixel how wide it laid them out.
import type { Terminal } from "@xterm/xterm";

/** The elements xterm measures in, one each for plain, bold, italic and both. */
const MEASURING = ".xterm-width-cache-measure-container > .xterm-char-measure-element";

/** What xterm measures before anything else, in the first of them: plain text. */
const TEXT = "W".repeat(32);

/** The step widths are kept in, in CSS pixels: the one WebKit lays text out in. */
const UNIT = 1 / 64;

/**
 * The width `element` is laid out with; 0 when it is not displayed, which is
 * what xterm expects then.
 *
 * This is the computed width because a transform on anything around the
 * terminal leaves it alone. It is rounded because Chromium prints six digits
 * of it, and xterm keeps the widths of plain ASCII text as 32-bit numbers and
 * all others as 64-bit ones. On this step both are exact, and equal widths
 * stay equal.
 */
function laidOutWidth(element: HTMLElement): number {
  const width = Number.parseFloat(getComputedStyle(element).width);
  return width > 0 ? Math.round(width / UNIT) * UNIT : 0;
}

/**
 * Have `terminal` measure its characters exactly from now on. Returns the way
 * to stop; what has been measured by then stays in use until the font changes.
 * Before a terminal is open it has nothing to measure in, and is left alone.
 */
export function measureExactly(terminal: Terminal): () => void {
  const elements = [...(terminal.element?.querySelectorAll<HTMLElement>(MEASURING) ?? [])];
  if (elements.length === 0) return () => {};
  let text = 0;
  for (const element of elements) {
    Object.defineProperty(element, "offsetWidth", {
      configurable: true,
      get() {
        const width = laidOutWidth(element);
        if (element === elements[0] && element.textContent === TEXT) text = width;
        // Fonts of one width can be laid out a unit apart. xterm draws
        // neighbours as one element only where their widths are equal, and a
        // page of tables takes it nearly twice as long where they are not.
        return Math.abs(width - text) <= UNIT ? text : width;
      },
    });
  }
  // What xterm has measured so far, it forgets when a font option changes.
  const { fontWeightBold } = terminal.options;
  terminal.options.fontWeightBold = fontWeightBold === 600 ? 700 : 600;
  terminal.options.fontWeightBold = fontWeightBold;
  return () => {
    for (const element of elements) Reflect.deleteProperty(element, "offsetWidth");
  };
}
