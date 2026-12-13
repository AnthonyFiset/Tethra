/**
 * The characters of a text that is drawn beside the terminal, in its font, and
 * the cells each of them takes there. In the terminal xterm gives every
 * character its cells; a page gives it what its font has, and another font's
 * characters are seldom as wide as one or two of them.
 */

export interface Character {
  /** Where it starts and ends, as string indexes. */
  from: number;
  to: number;
  cells: number;
}

/** Wide in every terminal: East Asian characters and emoji. */
const WIDE =
  /^(?:[ᄀ-ᅟ⺀-〾ぁ-㏿㐀-䶿一-鿿ꀀ-꓏ꥠ-꥿가-힣豈-﫿︰-﹯＀-｠￠-￦\u{20000}-\u{3fffd}]|\p{Emoji_Presentation}|.️)/u;
/** Drawn over or with the character before it. */
const WITH_THE_LAST = /^[\p{Mn}\p{Me}\p{Cf}]$/u;
const PLAIN = /^[ -ÿ]*$/;

let segmenter: Intl.Segmenter | undefined;

export function charactersOf(text: string): Character[] {
  const all: Character[] = [];
  if (PLAIN.test(text)) {
    for (let at = 0; at < text.length; at++) all.push({ from: at, to: at + 1, cells: 1 });
    return all;
  }
  segmenter ??= new Intl.Segmenter(undefined, { granularity: "grapheme" });
  for (const { segment, index } of segmenter.segment(text)) {
    const cells = WITH_THE_LAST.test(segment) ? 0 : WIDE.test(segment) ? 2 : 1;
    all.push({ from: index, to: index + segment.length, cells });
  }
  return all;
}

export function cellsOf(text: string): number {
  if (PLAIN.test(text)) return text.length;
  return charactersOf(text).reduce((cells, character) => cells + character.cells, 0);
}

/**
 * Pieces of `text` that are each drawn in a box as wide as their cells, and the
 * ones between them, which the terminal's font has in the right width: Latin
 * text, and the lines and blocks of the font that comes with the app.
 */
export function drawnPieces(text: string): { text: string; cells: number | null }[] {
  if (OWN_WIDTH.test(text)) return [{ text, cells: null }];
  const pieces: { text: string; cells: number | null }[] = [];
  for (const { from, to, cells } of charactersOf(text)) {
    const one = text.slice(from, to);
    const last = pieces[pieces.length - 1];
    if (!OWN_WIDTH.test(one)) pieces.push({ text: one, cells });
    else if (last && last.cells === null) last.text += one;
    else pieces.push({ text: one, cells: null });
  }
  return pieces;
}
const OWN_WIDTH = /^[ -ɏͰ-ϿЀ-ӿ‐-…─-▟]*$/;
