// Colour arithmetic for themes (../color.ts): hex parsing, mixing, WCAG
// contrast, and the contrast adjustment that must equal xterm.js's own.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  contrastRatio,
  ensureContrast,
  isHex,
  luminance,
  mix,
  parseHex,
  toHex,
  withAlpha,
} from "../color";

test("a colour is six lower-case hex digits after a hash, and nothing else", () => {
  assert.equal(isHex("#0d0d0d"), true);
  assert.equal(isHex("#ABCDEF"), false, "upper case would compare unequal to the same colour");
  assert.equal(isHex("#fff"), false);
  assert.equal(isHex("#0d0d0d80"), false, "theme colours are opaque");
  assert.equal(isHex("0d0d0d"), false);
  assert.equal(isHex("rgb(13, 13, 13)"), false);
  assert.equal(isHex("#0d0d0d; color: red"), false);
  assert.equal(isHex(0x0d0d0d), false);
  assert.equal(isHex(undefined), false);
});

test("hex text and channel bytes convert both ways", () => {
  assert.deepEqual(parseHex("#0a141e"), [10, 20, 30]);
  assert.equal(toHex([10, 20, 30]), "#0a141e");
  assert.equal(toHex([300, -4, 127.5]), "#ff0080", "channels are rounded and held within a byte");
  assert.throws(() => parseHex("#fff"), /not a "#rrggbb" colour: "#fff"/);
  assert.throws(() => parseHex("rgba(0, 0, 0, 0.5)"), /not a "#rrggbb" colour/);
});

test("mix lays one colour over another at a share, rounding halves up", () => {
  assert.equal(mix("#ededee", "#0d0d0d", 1), "#ededee");
  assert.equal(mix("#ededee", "#0d0d0d", 0), "#0d0d0d");
  // 237 * 0.5 + 13 * 0.5 = 125; 238 * 0.5 + 13 * 0.5 = 125.5, which rounds up.
  assert.equal(mix("#ededee", "#0d0d0d", 0.5), "#7d7d7e");
  // 44, 74, 117 at 55% over 13: 30.05, 46.55, 70.2.
  assert.equal(mix("#2c4a75", "#0d0d0d", 0.55), "#1e2f46");
});

test("a colour with an opacity is written as CSS rgba", () => {
  assert.equal(withAlpha("#0d0d0d", 0.18), "rgba(13, 13, 13, 0.18)");
  assert.equal(withAlpha("#2c4a75", 1), "rgba(44, 74, 117, 1)");
});

test("luminance runs from 0 for black to 1 for white", () => {
  assert.equal(luminance("#000000"), 0);
  assert.equal(luminance("#ffffff"), 1);
  assert.equal(luminance("#808080").toFixed(4), "0.2159");
});

test("contrast ratios are the WCAG ones", () => {
  const ratio = (a: `#${string}`, b: `#${string}`) => contrastRatio(a, b).toFixed(2);
  assert.equal(ratio("#000000", "#ffffff"), "21.00");
  // The well-known pair either side of the 4.5 line on white.
  assert.equal(ratio("#767676", "#ffffff"), "4.54");
  assert.equal(ratio("#777777", "#ffffff"), "4.48");
  assert.equal(ratio("#0000ff", "#ffffff"), "8.59");
  assert.equal(ratio("#ff0000", "#ffffff"), "4.00");
  assert.equal(ratio("#0d0d0d", "#0d0d0d"), "1.00");
  // The order of the two colours does not matter.
  assert.equal(contrastRatio("#ededee", "#0d0d0d"), contrastRatio("#0d0d0d", "#ededee"));
  assert.equal(ratio("#ededee", "#0d0d0d"), "16.61");
});

test("a colour that already has the contrast is returned as it is", () => {
  assert.equal(ensureContrast("#0d0d0d", "#ededee", 4.5), "#ededee");
  assert.equal(ensureContrast("#0d0d0d", "#3d8ef0", 3), "#3d8ef0");
  assert.equal(ensureContrast("#ffffff", "#767676", 4.5), "#767676");
});

// Each expected value is what xterm.js 6.0.0's own rgba.ensureContrastRatio
// returns for the same background, colour and ratio.
const AS_XTERM: Array<[background: `#${string}`, colour: `#${string}`, ratio: number, result: `#${string}`]> = [
  // Lighter than a dark background: stepped towards white.
  ["#0d0d0d", "#1b1b1b", 4.5, "#7a7a7a"],
  ["#0d0d0d", "#1b1b1b", 3, "#6b6b6b"],
  ["#2c4a75", "#e5544b", 3, "#eb766e"],
  ["#2c4a75", "#3d8ef0", 3, "#519af2"],
  ["#2c4a75", "#8b8d93", 3, "#97999e"],
  ["#002b36", "#073642", 3, "#5d7d84"],
  // Darker than a light background: stepped towards black.
  ["#fbfbfc", "#d9dbe0", 4.5, "#717375"],
  ["#fdf6e3", "#eee8d5", 3, "#8a877b"],
  // Lighter than a light background: white is not enough, so the other way.
  ["#fbfbfc", "#ffffff", 3, "#868686"],
  ["#808080", "#818181", 4.5, "#171717"],
  // Darker than the background by a hair: towards black.
  ["#808080", "#7f7f7f", 4.5, "#161616"],
  // Darker than a dark background: black is not enough, so the other way.
  ["#2c4a75", "#1b1b1b", 3, "#9f9f9f"],
  // The same colour as the background counts as not darker: towards white first.
  ["#3d8ef0", "#3d8ef0", 3, "#ecf6ff"],
  ["#000000", "#000000", 21, "#ffffff"],
  // A ratio neither direction reaches: the better of the two ends.
  ["#777777", "#777777", 7, "#000000"],
  ["#767676", "#808080", 21, "#000000"],
  ["#ffffff", "#ffffff", 21, "#000000"],
];

test("a colour short of the contrast is moved exactly as xterm.js moves it", () => {
  for (const [background, colour, ratio, result] of AS_XTERM) {
    assert.equal(
      ensureContrast(background, colour, ratio),
      result,
      `${colour} on ${background} at ${ratio}`,
    );
  }
});

test("the moved colour reaches the ratio wherever one of black and white can", () => {
  const greys = [0x00, 0x0d, 0x33, 0x66, 0x80, 0x99, 0xcc, 0xf2, 0xff];
  const grey = (v: number) => toHex([v, v, v]);
  for (const b of greys) {
    for (const c of greys) {
      for (const ratio of [3, 4.5]) {
        const background = grey(b);
        const moved = ensureContrast(background, grey(c), ratio);
        const reachable =
          Math.max(contrastRatio(background, "#000000"), contrastRatio(background, "#ffffff")) >= ratio;
        assert.equal(
          contrastRatio(background, moved) >= ratio,
          reachable,
          `${grey(c)} on ${background} at ${ratio} became ${moved}`,
        );
      }
    }
  }
});
