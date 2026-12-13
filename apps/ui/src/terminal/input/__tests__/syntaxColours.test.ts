// The parts of a command line can be read in every theme, and told apart.

import assert from "node:assert/strict";
import { test } from "node:test";
import { contrastRatio } from "../../theme/color";
import { paletteOf } from "../../theme/palette";
import { resolveTheme } from "../../theme/resolve";
import { BUILT_IN_THEMES } from "../../theme/themes";
import { syntaxColours } from "../syntaxColours";

test("each part has a colour of its own that can be read on the theme's background", () => {
  for (const def of BUILT_IN_THEMES) {
    const palette = paletteOf(resolveTheme(def), "off");
    const colours = Object.entries(syntaxColours(palette));
    assert.equal(colours.length, 6);
    assert.equal(new Set(colours.map(([, colour]) => colour)).size, 6, def.id);
    for (const [name, colour] of colours) {
      assert.ok(contrastRatio(palette.background, colour as `#${string}`) >= 4.5, `${def.id} ${name}`);
    }
  }
});

test("a colour that can be read is the theme's own", () => {
  const dark = BUILT_IN_THEMES.find(({ id }) => id === "tethra-dark");
  assert.ok(dark);
  const colours = syntaxColours(paletteOf(resolveTheme(dark), "named"));
  assert.equal(colours["--tin-command"], dark.ansi[4]);
  assert.equal(colours["--tin-string"], dark.ansi[3]);
});
