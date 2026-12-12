// Which colour text is drawn in (../textColours.ts), held over every theme the
// app ships and every background of its own that a theme puts behind text.
import assert from "node:assert/strict";
import { test } from "node:test";

import { contrastRatio, luminance, mix } from "../color";
import { paletteOf } from "../palette";
import { resolveTheme } from "../resolve";
import { BACKGROUND_INK, DEFAULT_INK, textColours, type Glyph } from "../textColours";
import { BUILT_IN_THEMES } from "../themes";
import { TETHRA_DARK } from "../themes/tethra-dark";
import { TETHRA_LIGHT } from "../themes/tethra-light";
import type { Hex, ResolvedTheme, TerminalThemeDef } from "../types";

const number = (hex: string): number => Number.parseInt(hex.slice(1), 16);

/** The colour of an ink of `theme`; 16 is the default text. */
const inkOf = ({ def }: ResolvedTheme, ink: number): Hex =>
  ink === DEFAULT_INK ? def.foreground : def.ansi[ink];

/** A character in an ink of `theme`, on `back`. */
function glyph(theme: ResolvedTheme, ink: number, back: string, change: Partial<Glyph> = {}): Glyph {
  return {
    colour: number(inkOf(theme, ink)),
    ink,
    back: number(back),
    dim: false,
    shape: false,
    ...change,
  };
}

/** The five backgrounds a theme puts behind text. */
function backsOf({ def, vars, search }: ResolvedTheme): Record<string, Hex> {
  return {
    background: def.background,
    selection: def.selection,
    "inactive selection": vars["--term-selection-inactive"] as Hex,
    "find match": search.match,
    "active find match": search.active,
  };
}

/** Every ink of every theme on every background of its own. */
function everyPair(visit: (theme: ResolvedTheme, ink: number, back: Hex, name: string) => void): void {
  for (const def of BUILT_IN_THEMES) {
    const theme = resolveTheme(def);
    for (const [where, back] of Object.entries(backsOf(theme))) {
      for (let ink = 0; ink <= DEFAULT_INK; ink += 1) {
        visit(theme, ink, back, `${def.id}: ${ink === DEFAULT_INK ? "text" : `colour ${ink}`} on ${where}`);
      }
    }
  }
}

test("every named colour can be read on every background of its theme", () => {
  const unreadable: string[] = [];
  everyPair((theme, ink, back, name) => {
    const drawn = textColours(theme, "named").colourOf(glyph(theme, ink, back));
    const ratio = contrastRatio(drawn, back);
    const own = contrastRatio(theme.def.foreground, theme.def.background);
    const least = ink === DEFAULT_INK ? Math.min(4.5, own) : 3;
    if (ratio < least) unreadable.push(`${name} has ${ratio.toFixed(2)}`);
  });
  assert.deepEqual(unreadable, []);
});

test("dim text can be read too, and is never as strong as the same text at full strength", () => {
  const wrong: string[] = [];
  everyPair((theme, ink, back, name) => {
    const { colourOf } = textColours(theme, "named");
    const full = contrastRatio(colourOf(glyph(theme, ink, back)), back);
    const dim = contrastRatio(colourOf(glyph(theme, ink, back, { dim: true })), back);
    if (dim < Math.min(3, 0.7 * full)) wrong.push(`${name} dim has ${dim.toFixed(2)} of ${full.toFixed(2)}`);
    if (dim > 0.95 * full) wrong.push(`${name} dim has ${dim.toFixed(2)}, like ${full.toFixed(2)}`);
  });
  assert.deepEqual(wrong, []);
});

test("in Tethra's own themes every named colour has the contrast of text on the background", () => {
  for (const def of [TETHRA_DARK, TETHRA_LIGHT]) {
    const theme = resolveTheme(def);
    for (let ink = 0; ink <= DEFAULT_INK; ink += 1) {
      const drawn = textColours(theme, "named").colourOf(glyph(theme, ink, def.background));
      const ratio = contrastRatio(drawn, def.background);
      assert.ok(ratio >= 4.5, `${def.id}: colour ${ink} has ${ratio.toFixed(2)}`);
    }
    const dim = textColours(theme, "named").colourOf(
      glyph(theme, DEFAULT_INK, def.background, { dim: true }),
    );
    assert.ok(contrastRatio(dim, def.background) >= 4.5, `${def.id}: dim text`);
  }
});

test("black on a dark theme and white on a light one have inks of their own", () => {
  const dark = resolveTheme(TETHRA_DARK);
  assert.equal(contrastRatio("#1b1b1b", "#0d0d0d").toFixed(2), "1.13");
  assert.equal(textColours(dark, "named").colourOf(glyph(dark, 0, "#0d0d0d")), "#7a7c82");
  const light = resolveTheme(TETHRA_LIGHT);
  assert.equal(textColours(light, "named").colourOf(glyph(light, 7, "#fbfbfc")), "#4f5259");
  assert.equal(textColours(light, "named").colourOf(glyph(light, 15, "#fbfbfc")), "#1c1d21");
});

test("a colour that can be read is left as the theme has it", () => {
  const theme = resolveTheme(TETHRA_DARK);
  const { colourOf } = textColours(theme, "named");
  for (let ink = 1; ink <= DEFAULT_INK; ink += 1) {
    assert.equal(colourOf(glyph(theme, ink, "#0d0d0d")), inkOf(theme, ink));
  }
});

test("a colour the program chose, and text on a cell it filled, are the program's affair", () => {
  for (const def of BUILT_IN_THEMES) {
    const theme = resolveTheme(def);
    const { colourOf } = textColours(theme, "named");
    // Almost the background, as 24-bit colour.
    const faint = mix(def.foreground, def.background, 0.05);
    assert.equal(
      colourOf({ colour: number(faint), ink: undefined, back: number(def.background), dim: false, shape: false }),
      faint,
    );
    // Black on a blue cell.
    assert.equal(colourOf(glyph(theme, 0, "#3a5f9e")), def.ansi[0]);
  }
});

test("a line, a block or a separator keeps its colour, so that it meets the fill beside it", () => {
  everyPair((theme, ink, back, name) => {
    const { colourOf } = textColours(theme, "named");
    assert.equal(colourOf(glyph(theme, ink, back, { shape: true })), inkOf(theme, ink), name);
    // Dim, it is thinned like text, but not lifted.
    assert.equal(
      colourOf(glyph(theme, ink, back, { shape: true, dim: true })),
      mix(inkOf(theme, ink), back, theme.dim),
      name,
    );
  });
});

test("dim is one opaque colour on any background, 24-bit colours included", () => {
  const theme = resolveTheme(TETHRA_DARK);
  const { colourOf } = textColours(theme, "named");
  const at = (colour: string, back: string, ink?: number) =>
    colourOf({ colour: number(colour), ink, back: number(back), dim: true, shape: false });
  assert.equal(at("#ededee", "#0d0d0d", DEFAULT_INK), "#7d7d7e");
  // What xterm leaves at full strength.
  assert.equal(at("#78c8ff", "#0d0d0d"), "#436b86");
  assert.equal(at("#ffffff", "#e5544b"), mix("#ffffff", "#e5544b", 0.5));
});

test("with contrast for everything, every text has 4.5:1 on anything", () => {
  const backs = ["#0d0d0d", "#fbfbfc", "#808080", "#3a5f9e", "#ffff00", "#000000", "#ffffff"];
  for (const def of BUILT_IN_THEMES) {
    const theme = resolveTheme(def);
    const { colourOf } = textColours(theme, "all");
    for (const back of [...backs, ...Object.values(backsOf(theme))]) {
      for (const colour of [...backs, "#123456", "#c0ffee", ...def.ansi]) {
        const ink = def.ansi.indexOf(colour as Hex);
        const drawn = colourOf({
          colour: number(colour),
          ink: ink < 0 ? undefined : ink,
          back: number(back),
          dim: false,
          shape: false,
        });
        const ratio = contrastRatio(drawn, back as Hex);
        assert.ok(ratio >= 4.5, `${def.id}: ${colour} on ${back} is drawn ${drawn}, ${ratio.toFixed(2)}`);
      }
    }
  }
});

test("with contrast off every colour is the theme's, and dim still opaque", () => {
  everyPair((theme, ink, back, name) => {
    const { colourOf } = textColours(theme, "off");
    assert.equal(colourOf(glyph(theme, ink, back)), inkOf(theme, ink), name);
    assert.equal(
      colourOf(glyph(theme, ink, back, { dim: true })),
      mix(inkOf(theme, ink), back, theme.dim),
      name,
    );
  });
});

test("colours are worked out once, and a gradient without end does not pile them up", () => {
  const theme = resolveTheme(TETHRA_DARK);
  const colours = textColours(theme, "named");
  assert.equal(textColours(theme, "named"), colours);
  assert.notEqual(textColours(theme, "all"), colours);
  for (let colour = 0; colour < 10_000; colour += 1) {
    const drawn = colours.colourOf({ colour, ink: undefined, back: 0, dim: false, shape: false });
    assert.equal(drawn, `#${colour.toString(16).padStart(6, "0")}`);
  }
});

test("the palette for another engine holds the same colours as plain data", () => {
  for (const def of BUILT_IN_THEMES) {
    const theme = resolveTheme(def);
    const palette = paletteOf(theme, "named");
    assert.equal(paletteOf(theme, "named"), palette, "the same object until something changes");
    assert.deepEqual(JSON.parse(JSON.stringify(palette)), palette);
    assert.deepEqual(palette.ansi, def.ansi);
    assert.equal(palette.cursor, theme.xterm.cursor);
    assert.equal(palette.cursorText, theme.xterm.cursorAccent);
    assert.equal(palette.selectionInactive, theme.xterm.selectionInactiveBackground);
    assert.equal(palette.searchActive, theme.search.active);
    assert.equal(palette.minimumContrast, 3);
  }
  const dark = paletteOf(resolveTheme(TETHRA_DARK), "named");
  assert.equal(dark.ansi[0], "#1b1b1b");
  assert.equal(dark.ansiText[0], "#7a7c82");
  assert.equal(paletteOf(resolveTheme(TETHRA_DARK), "off").ansiText[0], "#1b1b1b");
  assert.equal(paletteOf(resolveTheme(TETHRA_DARK), "off").minimumContrast, 1);
  assert.equal(paletteOf(resolveTheme(TETHRA_DARK), "all").minimumContrast, 4.5);
});

test("a theme without inks of its own has its colours lifted", () => {
  const plain: TerminalThemeDef = { ...TETHRA_DARK, id: "plain", textSubstitutes: undefined };
  const theme = resolveTheme(plain);
  const drawn = textColours(theme, "named").colourOf(glyph(theme, 0, "#0d0d0d"));
  assert.notEqual(drawn, "#1b1b1b");
  assert.ok(contrastRatio(drawn, "#0d0d0d") >= 3);
});

/** `ink` on the named colour `on` of `theme`, as the default contrast draws it. */
function onFill(theme: ResolvedTheme, ink: number, on: number): { asked: Hex; drawn: Hex; fill: Hex } {
  const asked = ink === BACKGROUND_INK ? theme.def.background : inkOf(theme, ink);
  const fill = theme.def.ansi[on];
  const drawn = textColours(theme, "named").colourOf(
    glyph(theme, 0, fill, { colour: number(asked), ink, on }),
  );
  return { asked, drawn, fill };
}

test("text can be read on a background that is a named colour too, in every pair of every theme", () => {
  const wrong: string[] = [];
  for (const def of BUILT_IN_THEMES) {
    const theme = resolveTheme(def);
    for (let on = 0; on < DEFAULT_INK; on += 1) {
      // The sixteen colours, the default text, and the default text in reverse video.
      for (let ink = 0; ink <= BACKGROUND_INK; ink += 1) {
        const { asked, drawn, fill } = onFill(theme, ink, on);
        const name = `${def.id}: ${ink} on ${on}`;
        const own = contrastRatio(asked, fill);
        const ratio = contrastRatio(drawn, fill);
        if (ink === on) {
          if (drawn !== asked) wrong.push(`${name} is meant not to be seen`);
        } else if (own >= 3) {
          if (drawn !== asked) wrong.push(`${name} could be read and was moved`);
        } else if (ratio < 3) wrong.push(`${name} has ${ratio.toFixed(2)}`);
      }
    }
  }
  assert.deepEqual(wrong, []);
});

test("the badges of test runners stand out in every theme", () => {
  // What jest, vitest, nextest and eslint print, as named colours and in
  // reverse video. The way to white or black is taken that has room.
  const white = 15;
  for (const def of BUILT_IN_THEMES) {
    const theme = resolveTheme(def);
    for (const [badge, ink, on] of [
      ["FAIL", white, 1],
      ["PASS", 0, 2],
      ["PASS", white, 2],
      ["WARN", 0, 3],
      ["FAIL", BACKGROUND_INK, 1],
      ["PASS", BACKGROUND_INK, 2],
      ["WARN", BACKGROUND_INK, 3],
    ] as const) {
      const { asked, drawn, fill } = onFill(theme, ink, on);
      const name = `${def.id}: ${badge} in ${ink}, ${drawn} on ${fill}`;
      const least = drawn === asked ? 3 : 4.5;
      assert.ok(contrastRatio(drawn, fill) >= least, name);
      if (drawn === asked) continue;
      const end = luminance(drawn) < luminance(fill) ? "#000000" : "#ffffff";
      assert.ok(contrastRatio(end, fill) >= 4.5, `${name} went the short way`);
    }
  }
});

test("a pair of named colours is left alone when contrast is off, and in lines and blocks", () => {
  for (const def of BUILT_IN_THEMES) {
    const theme = resolveTheme(def);
    for (let on = 0; on < DEFAULT_INK; on += 1) {
      for (let ink = 0; ink < DEFAULT_INK; ink += 1) {
        const cell = glyph(theme, ink, def.ansi[on], { on });
        assert.equal(textColours(theme, "off").colourOf(cell), def.ansi[ink]);
        assert.equal(textColours(theme, "named").colourOf({ ...cell, shape: true }), def.ansi[ink]);
      }
    }
  }
});
