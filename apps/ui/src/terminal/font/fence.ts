// Keeps text that reads from right to left between the lines drawn around it.
//
// A terminal places every character in a column. A browser does not: it orders
// the text of an element for reading, and between two Hebrew words, or a
// Hebrew word and a number, everything in between runs from right to left as
// well. xterm's DOM renderer puts neighbouring cells into one element when
// they look alike and their characters are as wide as a cell, which all of the
// glyph font's are. A plain table row is then a single element, and around its
// borders the cells would trade places: a number under the heading of a name.
//
// One element is never reordered against another. So where a row has text that
// reads from right to left, every line in it starts an element of its own.
import type { Terminal } from "@xterm/xterm";

/**
 * A character that reads from right to left, or a mark that makes others do
 * so: Hebrew, Arabic and the scripts beside them, their presentation forms,
 * and the direction controls.
 */
const RIGHT_TO_LEFT =
  /[\u0590-\u08ff\u200f\u202b\u202e\u2067\ufb1d-\ufdff\ufe70-\ufefc\u{10800}-\u{10fff}\u{1e800}-\u{1efff}]/u;

/**
 * Neighbouring characters of the glyph font (lines, blocks and separators),
 * and a space that begins or ends a piece.
 *
 * A row arrives in pieces of one look each. While they are selected, xterm
 * draws pieces that differ only in their background as one element: a
 * highlighted cell and its borders. The space around its text keeps it apart
 * from them.
 */
const EDGES = /^ |[\u2500-\u259f\ue0a0-\ue0a3\ue0b0-\ue0b7]+| $/g;

/**
 * Where a piece of a row has to be divided: at the first character of every
 * line in it and at a space on either end, as ranges of string indexes.
 * Nowhere, if all of it reads from left to right.
 */
export function fences(text: string): Array<[start: number, end: number]> {
  if (!RIGHT_TO_LEFT.test(text)) return [];
  return Array.from(text.matchAll(EDGES), ({ index }) => [index, index + 1]);
}

/**
 * Keep right-to-left text in `terminal` between the lines around it. Returns
 * the way to stop.
 *
 * xterm draws each range a character joiner names as one element, apart from
 * its neighbours. That is meant for ligatures; a range of one character is
 * simply set apart. Before a terminal is open it draws nothing, and xterm
 * takes no joiner.
 */
export function fenceLines(terminal: Terminal): () => void {
  if (!terminal.element) return () => {};
  const joiner = terminal.registerCharacterJoiner((text) => {
    const ranges = fences(text);
    return ranges.length > 0 && drawsElements(terminal) ? ranges : [];
  });
  return () => terminal.deregisterCharacterJoiner(joiner);
}

/**
 * Whether the DOM renderer is the one at work; it alone has a row container.
 * The WebGL renderer draws cell by cell, so nothing is reordered. It must not
 * be given ranges either: after one that has not changed since the last frame,
 * it takes every cell that follows for the same character.
 */
function drawsElements(terminal: Terminal): boolean {
  return Boolean(terminal.element?.querySelector(".xterm-rows"));
}
