// The glyph font as it ships, written by scripts/gen-blocks-font.py. It leads
// the terminal's font stack: a character it maps is never drawn by the user's
// own font, and its line is the height of every row.
import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULTS, PREFS } from "../../../lib/prefs";
import { readTrueType } from "./truetype";

// The runner starts every test in the repository root.
const font = readTrueType("apps/ui/src/assets/fonts/TethraBlocks.ttf");

const ADVANCE = 600;
/** Device pixels to a CSS pixel on a Retina display. */
const RETINA = 2;

function codePoints(first: number, last: number): number[] {
  return Array.from({ length: last - first + 1 }, (_, i) => first + i);
}

function name(code: number): string {
  return `U+${code.toString(16).toUpperCase().padStart(4, "0")}`;
}

/** The glyph of a character; a character without one fails the test. */
function glyph(code: number) {
  const index = font.characters.get(code);
  assert.ok(index !== undefined, `${name(code)} has no glyph`);
  return font.glyphs[index];
}

function extent(char: string) {
  const points = glyph(char.codePointAt(0)!).contours.flat();
  const xs = points.map((point) => point.x);
  const ys = points.map((point) => point.y);
  return {
    left: Math.min(...xs),
    right: Math.max(...xs),
    bottom: Math.min(...ys),
    top: Math.max(...ys),
  };
}

test("box, block and powerline characters are drawn here, and no others", () => {
  const drawn = [
    ...codePoints(0x2500, 0x259f),
    ...codePoints(0xe0a0, 0xe0a3),
    ...codePoints(0xe0b0, 0xe0b7),
  ];
  assert.deepEqual([...font.characters.keys()].sort((a, b) => a - b).map(name), drawn.map(name));
  for (const code of drawn) {
    assert.ok(glyph(code).contours.length > 0, `${name(code)} is blank`);
  }
});

test("the font keeps the text font's cell, so it moves no row and no column", () => {
  assert.equal(font.unitsPerEm, 1000);
  assert.deepEqual(font.hhea, { ascent: 1020, descent: -300, lineGap: 0 });
  assert.deepEqual(font.os2, {
    typoAscender: 1020,
    typoDescender: -300,
    typoLineGap: 0,
    winAscent: 1080,
    winDescent: 360,
  });
  assert.deepEqual(
    [...new Set(font.glyphs.map((each) => each.advance))],
    [ADVANCE],
    "every character is one cell wide",
  );
});

test("a glyph's left side bearing is where its ink starts", () => {
  // WebKit places an outline by its bearing: where the two differ, the whole
  // glyph is drawn that far to the side.
  for (const code of font.characters.keys()) {
    const each = glyph(code);
    const start = Math.min(...each.contours.flat().map((point) => point.x));
    assert.equal(each.leftSideBearing, start, name(code));
  }
});

/**
 * How far the tallest row the settings allow reaches above and below the
 * baseline, in font units. The browser rounds the font's ascent and descent to
 * whole pixels and puts the extra height of a taller line half above, half
 * below.
 */
function tallestRow(): { top: number; bottom: number } {
  const { min, max, step } = PREFS.fontSize;
  let [top, bottom] = [0, 0];
  for (let size = min; size <= max; size += step) {
    const ascent = Math.round((font.hhea.ascent * size) / font.unitsPerEm);
    const descent = Math.round((-font.hhea.descent * size) / font.unitsPerEm);
    const extra = ((ascent + descent) * (PREFS.lineHeight.max - 1)) / 2;
    top = Math.max(top, ((ascent + extra) * font.unitsPerEm) / size);
    bottom = Math.min(bottom, (-(descent + extra) * font.unitsPerEm) / size);
  }
  return { top, bottom };
}

test("lines and blocks reach the rows above and below, however tall a row is", () => {
  const row = tallestRow();
  for (const char of "│┃║└┘┴├┤┼╵╹╯╰┆█▀▌▐▔▒▓") {
    assert.ok(extent(char).top >= row.top, `${char} stops short of the row above`);
  }
  for (const char of "│┃║┌┐┬├┤┼╷╻╭╮┆█▄▌▐▁▒▓") {
    assert.ok(extent(char).bottom <= row.bottom, `${char} stops short of the row below`);
  }
});

test("lines and blocks run into the cells beside them, by half a device pixel at least", () => {
  // Cells start at fractions of a pixel. Two soft edges that only touch leave
  // a seam; half a pixel of overlap closes it.
  const overlap = (0.5 / (PREFS.fontSize.min * RETINA)) * font.unitsPerEm;
  for (const char of "─━═┐┘┤┬┼╴╸╮╯█▀▄▌▁") {
    assert.ok(extent(char).left <= -overlap, `${char} leaves a seam on its left`);
  }
  for (const char of "─━═┌└├┬┼╶╺╭╰█▀▄▐▁") {
    assert.ok(extent(char).right >= ADVANCE + overlap, `${char} leaves a seam on its right`);
  }
});

test("a cap that points left goes a whole device pixel into its segment, at every size", () => {
  // The segment's background is painted later. It begins on a whole pixel, up
  // to half a pixel after its cell, and the cap may be drawn half a pixel
  // early; less overlap than that leaves a dark line between the two.
  const devicePixel = (1 / PREFS.fontSize.min) * font.unitsPerEm;
  for (const code of [0xe0b2, 0xe0b6]) {
    const reach = extent(String.fromCodePoint(code)).right - ADVANCE;
    assert.ok(reach >= devicePixel, `${name(code)} ends ${reach} units into the segment`);
  }
});

test("the squares of a shade are shared by the cells they lie between", () => {
  // A square that ends at the side of the cell leaves a line there, darker or
  // lighter than the shade, wherever two cells lie a fraction of a pixel apart.
  for (const char of "░▒▓") {
    const { left, right } = extent(char);
    assert.ok(left < 0 && right > ADVANCE, `${char} ends at the side of its cell`);
    const sides = glyph(char.codePointAt(0)!).contours.flat().filter(({ x }) => x === 0 || x === ADVANCE);
    assert.deepEqual(sides, [], `${char} has an edge on the side of its cell`);
  }
});

test("at the default size on a Retina display, straight lines lie on whole device pixels", () => {
  const pixel = font.unitsPerEm / (DEFAULTS.fontSize * RETINA);
  const { ascent, descent } = font.hhea;
  const curvedOrDashed = new Set([
    ...codePoints(0x2504, 0x250b),
    ...codePoints(0x254c, 0x254f),
    ...codePoints(0x256d, 0x2573),
  ]);
  for (const code of codePoints(0x2500, 0x257f)) {
    if (curvedOrDashed.has(code)) continue;
    for (const { x, y } of glyph(code).contours.flat()) {
      // What lies outside the cell is cut off or covered, so only edges
      // inside it are seen.
      if (x > 0 && x < ADVANCE) assert.equal(x % pixel, 0, `${name(code)} has a soft edge at x ${x}`);
      if (y > descent && y < ascent) {
        assert.equal(y % pixel, 0, `${name(code)} has a soft edge at y ${y}`);
      }
    }
  }
});

test("upper and lower halves meet in the middle of the row, whatever its height", () => {
  const middle = (font.hhea.ascent + font.hhea.descent) / 2;
  assert.equal(extent("▀").bottom, middle);
  assert.equal(extent("▄").top, middle);
});
