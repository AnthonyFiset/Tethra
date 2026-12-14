// The native engine colours text by itself, in Rust. It must give every
// character the colour textColours.ts gives it, so both are held to one file:
// what this code answers for every theme, contrast preference, ink and
// background. The test in crates/terminal-metal/src/text_colors.rs asks the
// other side the same. After a change here that is meant, write the file anew:
//
//   UPDATE_TEXT_COLORS=1 npm --prefix apps/ui test
//
// and bring text_colors.rs after it.
import assert from "node:assert/strict";
import { readFileSync, writeFileSync } from "node:fs";
import { test } from "node:test";

import { mockNativeTerminalConfigs, setMockNativeTerminalAvailable } from "../../lib/ipc.mock";
import { setPref, type ContrastPref } from "../../lib/prefs";
import {
  currentNativeTerminalConfig,
  initNativeMetalSupport,
  nativePalette,
  type NativeMetalConfig,
} from "../nativeMetal";
import { currentPalette, setTheme } from "../theme";
import { paletteOf } from "../theme/palette";
import { resolveTheme } from "../theme/resolve";
import { BACKGROUND_INK, DEFAULT_INK, textColours } from "../theme/textColours";
import { BUILT_IN_THEMES } from "../theme/themes";
import type { Hex, TerminalThemeDef } from "../theme/types";

// Tests run from the repository's root.
const FILE = "crates/terminal-metal/tests/fixtures/text_colors.json";

const CONTRASTS: readonly ContrastPref[] = ["named", "all", "off"];

/** Colours a program picked, and a background that is none of the theme's. */
const PICKED: readonly Hex[] = ["#336699", "#102030", "#ffffff", "#808080", "#d29922"];
const ELSEWHERE: Hex = "#336699";

const rgb = (hex: string): number => Number.parseInt(hex.slice(1), 16);

function answers(def: TerminalThemeDef, contrast: ContrastPref) {
  const theme = resolveTheme(def);
  const palette = nativePalette(paletteOf(theme, contrast));
  const { colourOf } = textColours(theme, contrast);

  const inks: Array<{ colour: string; ink?: number }> = [
    ...palette.ansi.map((colour, ink) => ({ colour, ink })),
    { colour: palette.foreground, ink: DEFAULT_INK },
    { colour: palette.background, ink: BACKGROUND_INK },
    ...PICKED.map((colour) => ({ colour })),
  ];
  const backs: Array<{ back: string; on?: number }> = [
    { back: palette.background },
    { back: palette.selection },
    { back: palette.selectionInactive },
    { back: palette.searchMatch },
    { back: palette.searchActive },
    { back: ELSEWHERE },
    ...palette.ansi.map((back, on) => ({ back, on })),
  ];
  // One line per ink: its colour on each background, as text at full strength
  // and dim, then as a shape at full strength and dim. A colour that stays as
  // it was asked for is a dot.
  const text = inks.map(({ colour, ink }) =>
    [false, true]
      .flatMap((shape) =>
        [false, true].flatMap((dim) =>
          // Shapes are never moved, so one background says it.
          (shape ? backs.slice(0, 1) : backs).map(({ back, on }) => {
            const drawn = colourOf({ colour: rgb(colour), ink, back: rgb(back), on, dim, shape });
            return drawn === colour ? "." : drawn.slice(1);
          }),
        ),
      )
      .join(" "),
  );
  return { theme: def.id, contrast, palette, text };
}

test("the native engine is held to the colours of text this engine draws", () => {
  const themes = BUILT_IN_THEMES.flatMap((def) =>
    CONTRASTS.map((contrast) => answers(def, contrast)),
  );
  const written = `${JSON.stringify({ picked: PICKED, elsewhere: ELSEWHERE, themes }, null, 1)}\n`;
  if (process.env.UPDATE_TEXT_COLORS) writeFileSync(FILE, written);
  assert.ok(
    readFileSync(FILE, "utf8") === written,
    "text_colors.json is not what textColours.ts answers; the head of this file says what to do",
  );
});

test("native terminals follow the theme and the contrast, and new ones start with them", async () => {
  setMockNativeTerminalAvailable(true);
  assert.equal(await initNativeMetalSupport(), true);
  const sent = () =>
    mockNativeTerminalConfigs
      .splice(0)
      .map((config) => (config as Partial<NativeMetalConfig>).palette?.background);
  const opensWith = () => currentNativeTerminalConfig().palette;
  sent();

  assert.deepEqual(opensWith(), nativePalette(currentPalette()));
  assert.equal(opensWith().background, "#0d0d0d");
  const light = BUILT_IN_THEMES.find(({ id }) => id === "tethra-light");
  assert.ok(light);
  setTheme(light);
  assert.deepEqual(sent(), [light.background]);
  assert.equal(opensWith().background, light.background);

  setPref("contrast", "all");
  assert.deepEqual(sent(), [light.background]);
  assert.equal(opensWith().minimumContrast, 4.5);
  setPref("contrast", "all");
  assert.deepEqual(sent(), [], "nothing has changed");
});
