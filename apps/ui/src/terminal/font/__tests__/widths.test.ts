// Lines end where the text under them does, whatever font that is set in
// (../widths.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import { createAppearance } from "../../theme/apply";
import { TETHRA_DARK } from "../../theme/themes/tethra-dark";
import { measureExactly } from "../widths";

/** Widths of one character, in em. */
const MENLO = 1233 / 2048;
const LINES = 0.6;

/**
 * One of the elements xterm measures text in. It is laid out as wide as its
 * text is, and reports that as a whole number of pixels.
 */
class MeasuringElement {
  textContent = "";
  displayed = true;
  /** In place of the widths that follow from the fonts: that of a W, and of anything else. */
  widths: { W: number; other: number } | undefined;
  constructor(readonly fontSize: number) {}
  get laidOut(): number {
    if (this.widths) return this.textContent.startsWith("W") ? this.widths.W : this.widths.other;
    const em = /^[─-▟]/.test(this.textContent) ? LINES : MENLO;
    return Math.ceil(this.textContent.length * em * this.fontSize * 64) / 64;
  }
  get offsetWidth(): number {
    return this.displayed ? Math.round(this.laidOut) : 0;
  }
}

/** An open terminal with those elements in it. */
function openTerminal(t: TestContext, fontSize: number, fontWeightBold: string | number = "bold") {
  const elements = [0, 1, 2, 3].map(() => new MeasuringElement(fontSize));
  const weights: Array<string | number> = [];
  const terminal = {
    element: {
      querySelector: () => null,
      querySelectorAll: (selector: string) =>
        selector === ".xterm-width-cache-measure-container > .xterm-char-measure-element" ? elements : [],
    },
    options: {
      get fontWeightBold() {
        return weights.at(-1) ?? fontWeightBold;
      },
      set fontWeightBold(value: string | number) {
        weights.push(value);
      },
    },
    registerDecoration: () => undefined,
    registerCharacterJoiner: () => 0,
    deregisterCharacterJoiner: () => undefined,
  };
  Object.defineProperty(globalThis, "getComputedStyle", {
    configurable: true,
    value: (element: MeasuringElement) => ({ width: element.displayed ? `${element.laidOut}px` : "auto" }),
  });
  t.after(() => Reflect.deleteProperty(globalThis, "getComputedStyle"));
  return { terminal: terminal as unknown as Terminal, elements, weights };
}

/** A character's width as xterm measures it. */
function measured(element: MeasuringElement, character: string): number {
  element.textContent = character.repeat(32);
  return element.offsetWidth / 32;
}

/** How far a row of lines is ahead of a row of text after `columns` of both. */
function lead(element: MeasuringElement, columns: number): number {
  const drift = (character: string, em: number) => em * element.fontSize - measured(element, character);
  return columns * (drift("─", LINES) - drift("W", MENLO));
}

test("a box ends where its text does, in a text font of another width", (t) => {
  let worst = 0;
  for (let size = 10; size <= 24; size += 0.5) {
    const { terminal, elements } = openTerminal(t, size);
    worst = Math.max(worst, ...elements.map((element) => Math.abs(lead(element, 150))));
    measureExactly(terminal);
    for (const element of elements) {
      const ahead = lead(element, 150);
      assert.ok(Math.abs(ahead) < 0.1, `${size} px: ${ahead} px ahead after 150 columns`);
    }
  }
  // The case is a real one: with whole pixels a corner is half a cell away.
  assert.ok(worst > 3.5, `${worst}`);
});

test("a character as wide as the text, but for the browser's rounding, is measured as wide", (t) => {
  // xterm draws neighbours together while their widths are equal. JetBrains
  // Mono and the glyph font are both 0.6 em wide, and at 14 px WebKit lays 32
  // characters of the one out 1/64 pixel wider than of the other.
  const { terminal, elements } = openTerminal(t, 14);
  measureExactly(terminal);
  const [plain, bold] = elements;
  for (const [apart, same] of [[1, true], [-1, true], [2, false], [-2, false]] as const) {
    for (const element of elements) element.widths = { W: 268.75, other: 268.75 + apart / 64 };
    const text = measured(plain, "W");
    assert.equal(measured(plain, "\u2500") === text, same, `${apart}/64 pixel apart`);
    assert.equal(measured(bold, "\u2500") === text, same, `${apart}/64 pixel apart, bold`);
  }
  // The text is plain: a bold W of another width changes nothing.
  plain.widths = { W: 268.75, other: 268.75 + 1 / 64 };
  bold.widths = { W: 270, other: 270 };
  const text = measured(plain, "W");
  assert.ok(measured(bold, "W") > text);
  assert.equal(measured(plain, "\u2500"), text);
});

test("equal widths stay equal when they are printed short and kept in 32 bits", (t) => {
  // Chromium prints six digits of a width. Those of plain ASCII text xterm
  // keeps in a Float32Array, and all others as they are.
  const { terminal, elements } = openTerminal(t, 18);
  measureExactly(terminal);
  const [plain] = elements;
  plain.widths = { W: 345.602, other: 345.602 };
  assert.equal(Math.fround(measured(plain, "W")), measured(plain, "\u2500"));
});

test("xterm measures a character by the width these elements report", () => {
  const xterm = readFileSync("apps/ui/node_modules/@xterm/xterm/lib/xterm.mjs", "utf8");
  for (const name of ["xterm-width-cache-measure-container", "xterm-char-measure-element"]) {
    assert.ok(xterm.includes(`"${name}"`), name);
  }
  assert.match(xterm, /(\w+)\.textContent=\w+\.repeat\(32\),\1\.offsetWidth\/32/);
  // And the text's own width before any other: a plain W.
  assert.match(xterm, /_setDefaultSpacing\(\)\{[^}]*_widthCache\.get\("W",!1,!1\)/);
});

test("what xterm measured before is measured again, and no option is left changed", (t) => {
  // It forgets its measurements when a font option takes another value.
  for (const weight of ["bold", "normal", "600", 600, 700, 1000]) {
    const { terminal, weights } = openTerminal(t, 13, weight);
    measureExactly(terminal);
    assert.equal(weights.length, 2, String(weight));
    assert.notEqual(weights[0], weight);
    assert.equal(weights[1], weight);
  }
});

test("a terminal that is not displayed measures nothing", (t) => {
  // xterm keeps a width only if it is above zero, and asks again later.
  const { terminal, elements } = openTerminal(t, 13);
  measureExactly(terminal);
  for (const element of elements) {
    element.displayed = false;
    assert.equal(measured(element, "W"), 0);
    element.displayed = true;
    assert.ok(measured(element, "W") > 7.8);
  }
});

test("an attached terminal measures exactly until it is detached", (t) => {
  const appearance = createAppearance({
    themes: [TETHRA_DARK],
    themeId: () => TETHRA_DARK.id,
    document: () => undefined,
  });
  const { terminal, elements, weights } = openTerminal(t, 13);
  const whole = measured(elements[0], "W");
  const detach = appearance.attach(terminal);
  appearance.attach(terminal);
  assert.equal(weights.length, 2);
  assert.notEqual(measured(elements[0], "W"), whole);
  detach();
  assert.equal(measured(elements[0], "W"), whole);
});

test("a terminal that is not open is left as it is", (t) => {
  const terminal = new Terminal({ fontWeightBold: 600 });
  t.after(() => terminal.dispose());
  measureExactly(terminal)();
  assert.equal(terminal.options.fontWeightBold, 600);
});
