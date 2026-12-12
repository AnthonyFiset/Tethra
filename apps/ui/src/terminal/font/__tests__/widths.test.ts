// A column has the same place in every row, whatever is drawn in it
// (../widths.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import { readStylesheet } from "../../../__tests__/stylesheet";
import { createAppearance } from "../../theme/apply";
import { TETHRA_DARK } from "../../theme/themes/tethra-dark";
import { alignColumns } from "../widths";

/** Widths of one character, in em. JetBrains Mono is a hair narrower than it says. */
const JETBRAINS = 0.6 * (1 - 2 ** -16);
const MENLO = 1233 / 2048;
const SF_MONO = 0.618;
const LINES = 0.6;

/** What the glyph font draws. */
const LINE = /[─-▟]/;

/** The font sizes the settings offer. */
const SIZES = Array.from({ length: 29 }, (_, index) => 10 + index / 2);

/** The usual display scales. A Mac has the first and the last. */
const SCALES = [1, 1.25, 1.5, 1.75, 2];

interface Browser {
  /** An element is as wide as whole steps of this, in CSS pixels, on a display of that scale. */
  readonly step: (scale: number) => number;
  readonly print: (width: number) => string;
}
const WEBKIT: Browser = { step: () => 1 / 64, print: String };
const CHROMIUM: Browser = {
  step: (scale) => 1 / 64 / scale,
  print: (width) => String(Number(width.toPrecision(6))),
};

/** Browsers round up; sums are off by less than this. */
const roundUp = (width: number, step: number) => Math.ceil(width / step - 1e-6) * step;

/**
 * One of the elements xterm measures text in. It is laid out as wide as its
 * text is, and reports that as a whole number of pixels.
 */
class MeasuringElement {
  textContent = "";
  displayed = true;
  /** In place of the widths that follow from the fonts: of 32 times W, and 32 times anything else. */
  widths: { W: number; other: number } | undefined;
  constructor(
    readonly fontSize: number,
    readonly text: number,
    readonly step: number,
  ) {}
  /** How wide one character is. */
  advance(character: string): number {
    if (this.widths) return (character === "W" ? this.widths.W : this.widths.other) / 32;
    return (LINE.test(character) ? LINES : this.text) * this.fontSize;
  }
  get laidOut(): number {
    return roundUp(this.textContent.length * this.advance(this.textContent[0]), this.step);
  }
  get offsetWidth(): number {
    return this.displayed ? Math.round(this.laidOut) : 0;
  }
}

/** A character's width as xterm measures it. */
function measured(element: MeasuringElement, character: string): number {
  element.textContent = character.repeat(32);
  return element.offsetWidth / 32;
}

interface Setting {
  fontSize: number;
  /** The width of the text font, in em. */
  text?: number;
  fontWeightBold?: string | number;
  cols?: number;
  browser?: Browser;
  scale?: number;
}

/** An open terminal with those elements in it. What it works out is what xterm's DOM renderer does. */
function openTerminal(
  t: TestContext,
  { fontSize, text = MENLO, fontWeightBold = "bold", cols = 80, browser = WEBKIT, scale = 2 }: Setting,
) {
  const step = browser.step(scale);
  const elements = [0, 1, 2, 3].map(() => new MeasuringElement(fontSize, text, step));
  const [plain] = elements;
  const page = {
    devicePixelRatio: scale,
    getComputedStyle: (element: MeasuringElement) => ({
      width: element.displayed ? `${browser.print(element.laidOut)}px` : "auto",
    }),
  };
  Object.assign(globalThis, page);
  t.after(() => {
    for (const name of Object.keys(page)) Reflect.deleteProperty(globalThis, name);
  });

  const css = { canvas: { width: 0 }, cell: { width: 0 } };
  const device = { cell: { width: 0 } };
  const weights: Array<string | number> = [];
  const terminal = {
    cols,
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
        sizeGrid();
        known.clear();
        width("W");
      },
    },
    registerDecoration: () => undefined,
    refresh: () => undefined,
    onRender: () => ({ dispose: () => undefined }),
    write: () => undefined,
    registerCharacterJoiner: () => 0,
    deregisterCharacterJoiner: () => undefined,
    _core: { _renderService: { dimensions: { css, device } } } as unknown,
  };

  // The grid gets a whole number of pixels, which the columns share.
  const sizeGrid = () => {
    device.cell.width = text * fontSize * scale;
    css.canvas.width = Math.round((device.cell.width * terminal.cols) / scale);
    css.cell.width = css.canvas.width / terminal.cols;
  };
  const resize = (columns: number) => {
    terminal.cols = columns;
    sizeGrid();
  };
  // A character is measured once. Widths of plain ASCII are kept in 32 bits.
  const known = new Map<string, number>();
  const width = (character: string) => {
    const before = known.get(character);
    if (before !== undefined) return before;
    const now = measured(plain, character);
    known.set(character, character < "Ā" ? Math.fround(now) : now);
    return known.get(character) ?? 0;
  };
  /** The letter spacing that keeps a character in its cell. */
  const spacing = (character: string) => css.cell.width - width(character);
  sizeGrid();
  width("W");

  /**
   * Where each column of a row begins. A new element starts where the spacing
   * changes, and wherever `starts` says a colour does.
   */
  const columns = (row: string, starts: (column: number) => boolean) => {
    const begins: number[] = [];
    let left = 0;
    let reach = 0;
    for (const [column, character] of [...row].entries()) {
      if (column > 0 && (starts(column) || spacing(row[column - 1]) !== spacing(character))) {
        left += roundUp(reach, step);
        reach = 0;
      }
      begins.push(left + reach);
      reach += plain.advance(character) + spacing(character);
    }
    return begins;
  };
  return { terminal: terminal as unknown as Terminal, elements, weights, css, resize, spacing, columns };
}

/** How far a row of lines is ahead of a row of text after `columns` of both. */
function lead(element: MeasuringElement, columns: number): number {
  const drift = (character: string) => element.advance(character) - measured(element, character);
  return columns * (drift("─") - drift("W"));
}

test("a box ends where its text does, in a text font of another width", (t) => {
  let worst = 0;
  for (const fontSize of SIZES) {
    const { terminal, elements } = openTerminal(t, { fontSize });
    worst = Math.max(worst, ...elements.map((element) => Math.abs(lead(element, 150))));
    alignColumns(terminal);
    for (const element of elements) {
      const ahead = lead(element, 150);
      assert.ok(Math.abs(ahead) < 0.1, `${fontSize} px: ${ahead} px ahead after 150 columns`);
    }
  }
  // The case is a real one: with whole pixels a corner is half a cell away.
  assert.ok(worst > 3.5, `${worst}`);
});

/**
 * Where an element starts in rows of one text. A row of one colour is one
 * element, a row of code has one for every word.
 */
const ways: Array<(column: number) => boolean> = [
  () => false,
  () => true,
  (column) => column % 2 === 0,
  (column) => column % 7 < 2,
];

test("a column begins at the same place in every row, whatever the row is made of", (t) => {
  /** How far a column moves between rows, at most. */
  const most = (setting: Pick<Setting, "browser" | "scale">, attach: boolean) => {
    let worst = 0;
    for (const text of [JETBRAINS, MENLO, SF_MONO]) {
      for (const fontSize of SIZES) {
        for (const cols of [139, 156]) {
          const { terminal, resize, columns } = openTerminal(t, { ...setting, text, fontSize, cols });
          if (attach) alignColumns(terminal);
          // Attached at another width than the one it has now.
          resize(cols - 1);
          const row = "│a b─".repeat(cols).slice(0, cols - 1);
          const [plain, ...others] = ways.map((starts) => columns(row, starts));
          for (const other of others) {
            for (const [column, begins] of other.entries()) worst = Math.max(worst, Math.abs(begins - plain[column]));
          }
        }
      }
    }
    return worst;
  };
  // The stylesheet begins every row 0.05 pixel in, so that less than that
  // never moves a character to another pixel.
  for (const browser of [WEBKIT, CHROMIUM]) {
    for (const scale of SCALES) {
      const worst = most({ browser, scale }, true);
      assert.ok(worst < 0.05, `${worst} px in ${browser === WEBKIT ? "WebKit" : "Chromium"} at ${scale}`);
    }
  }
  const alone = most({}, false);
  assert.ok(alone > 1, `${alone}`);
});

test("a line is drawn at the same place in every row, on both kinds of Mac display", (t) => {
  // WebKit draws a glyph at the half of a device pixel before the place where
  // it begins, and at the third of one where that is a whole CSS pixel. The
  // stylesheet begins every row a little way in.
  const css = readStylesheet();
  const retina = css.slice(css.indexOf("@media (-webkit-min-device-pixel-ratio: 2)"));
  /** Which columns are not, as a share of those in panes 1200 pixels wide. */
  const moved = (scale: number, rules: string, fractions: number, attach: boolean) => {
    const inset = Number(/--term-row-bias: ([\d.]+)px;/.exec(rules)?.[1]);
    const start = Math.floor(inset * 64) / 64;
    let all = 0;
    let elsewhere = 0;
    for (const text of [JETBRAINS, MENLO, SF_MONO]) {
      for (const fontSize of SIZES) {
        const cols = Math.floor(1200 / (text * fontSize));
        const { terminal, columns } = openTerminal(t, { fontSize, text, scale, cols });
        if (attach) alignColumns(terminal);
        const row = "\u2502a b\u2500".repeat(cols).slice(0, cols);
        const [plain, ...others] = ways.map((starts) =>
          columns(row, starts).map((begins) => Math.floor((start + begins) * fractions)),
        );
        all += cols;
        elsewhere += plain.filter((place, column) => others.some((other) => other[column] !== place)).length;
      }
    }
    return elsewhere / all;
  };
  assert.equal(moved(2, retina, 4, true), 0);
  // JetBrains Mono is drawn a hair narrower than it is measured, and at the end
  // of a long row of text that can still make the difference of a third.
  assert.ok(moved(1, css, 3, true) < 0.001, `${moved(1, css, 3, true)}`);
  assert.ok(moved(2, retina, 4, false) > 0.2, `${moved(2, retina, 4, false)}`);
});

test("at the default size a column is 7.5 pixels at every width, and nothing is added to it", (t) => {
  // 7.5 is a whole number of pixels on a Retina display. xterm alone made it
  // 7.4968 at 155 columns. Where spacing is not zero, CSS may end ligatures.
  for (const browser of [WEBKIT, CHROMIUM]) {
    for (const scale of SCALES) {
      for (const cols of [2, 21, 63, 80, 139, 155, 156]) {
        const { terminal, css, spacing } = openTerminal(t, { fontSize: 12.5, text: JETBRAINS, cols, browser, scale });
        alignColumns(terminal);
        assert.equal(css.cell.width, 7.5);
        assert.deepEqual([spacing("W"), spacing("a"), spacing("│")], [0, 0, 0]);
      }
    }
  }
});

test("rows are exactly as wide as their columns, and xterm sizes them alone again after", (t) => {
  // 7.827 pixels are 125.2 sixteenths.
  const cell = 125 / 16;
  for (const cols of [20, 80, 139, 300]) {
    const { terminal, css, resize } = openTerminal(t, { fontSize: 13, cols });
    const before = css.cell.width;
    const stop = alignColumns(terminal);
    assert.deepEqual([css.cell.width, css.canvas.width], [cell, cols * cell]);
    resize(cols + 1);
    assert.deepEqual([css.cell.width, css.canvas.width], [cell, (cols + 1) * cell]);
    stop();
    assert.equal(css.canvas.width, (cols + 1) * cell);
    resize(cols);
    assert.equal(css.cell.width, before);
  }
});

test("a cell is a whole number of steps in both browsers, at every usual scale, and close to the font", (t) => {
  // WebKit's step is 1/64 of a CSS pixel, Chromium's 1/64 of a device pixel.
  for (const scale of SCALES) {
    for (const fontSize of SIZES) {
      const { terminal, css } = openTerminal(t, { fontSize, text: JETBRAINS, scale });
      alignColumns(terminal);
      const steps = css.cell.width * 64;
      assert.ok(Number.isInteger(steps) && Number.isInteger(steps * scale), `${steps} steps at ${scale}`);
      assert.ok(Math.abs(css.cell.width - JETBRAINS * fontSize) <= 1 / 32, `${css.cell.width} at ${fontSize} px`);
    }
  }
});

test("where xterm's grid is not found, characters are measured all the same", (t) => {
  for (const _core of [undefined, {}, { _renderService: {} }]) {
    const { terminal, elements, css } = openTerminal(t, { fontSize: 13 });
    Object.assign(terminal, { _core });
    const { width } = css.cell;
    const stop = alignColumns(terminal);
    assert.ok(Math.abs(lead(elements[0], 150)) < 0.1);
    assert.equal(css.cell.width, width);
    stop();
  }
});

test("a character as wide as the text, but for the browser's rounding, is measured as wide", (t) => {
  // xterm draws neighbours together while their widths are equal. JetBrains
  // Mono and the glyph font are both 0.6 em wide, and at 14 px WebKit lays 32
  // characters of the one out 1/64 pixel wider than of the other.
  const { terminal, elements } = openTerminal(t, { fontSize: 14 });
  alignColumns(terminal);
  const [plain, bold] = elements;
  for (const [apart, same] of [[1, true], [-1, true], [2, false], [-2, false]] as const) {
    for (const element of elements) element.widths = { W: 268.75, other: 268.75 + apart / 64 };
    const text = measured(plain, "W");
    assert.equal(measured(plain, "─") === text, same, `${apart}/64 pixel apart`);
    assert.equal(measured(bold, "─") === text, same, `${apart}/64 pixel apart, bold`);
  }
  // The text is plain: a bold W of another width changes nothing.
  plain.widths = { W: 268.75 + 1 / 64, other: 268.75 };
  bold.widths = { W: 270, other: 270 };
  const text = measured(plain, "W");
  assert.ok(measured(bold, "W") > text);
  assert.equal(measured(plain, "─"), text);
});

test("a character met for the first time costs no more than xterm's own measuring", (t) => {
  // A page of Chinese text brings a thousand of them. Only the text and the
  // lines fill whole rows, and only those are worth a closer look.
  const { terminal, elements } = openTerminal(t, { fontSize: 14 });
  alignColumns(terminal);
  const [plain] = elements;
  const { getComputedStyle: layOut } = globalThis;
  const laid: string[] = [];
  globalThis.getComputedStyle = (element) => {
    laid.push(element.textContent ?? "");
    return layOut(element);
  };
  const met = ["中", "a", "│", "▁"];
  for (const character of met) measured(plain, character);
  assert.deepEqual(laid, met.map((character) => character.repeat(32)));
  // Measuring leaves what xterm put there.
  measured(plain, "W");
  assert.equal(plain.textContent, "W".repeat(32));
});

test("equal widths stay equal when they are printed short and kept in 32 bits", (t) => {
  // Chromium prints six digits of a width. Those of plain ASCII text xterm
  // keeps in a Float32Array, and all others as they are.
  for (const browser of [WEBKIT, CHROMIUM]) {
    for (const scale of SCALES) {
      for (const fontSize of SIZES) {
        const { terminal, spacing } = openTerminal(t, { fontSize, text: JETBRAINS, browser, scale });
        alignColumns(terminal);
        const widths = [spacing("W"), spacing("a"), spacing("─")];
        assert.equal(new Set(widths).size, 1, `${widths} at ${fontSize} px and ${scale}`);
      }
    }
  }
});

test("no width is less than it is, so that no element is rounded up past its last cell", (t) => {
  for (const browser of [WEBKIT, CHROMIUM]) {
    for (const scale of SCALES) {
      for (const text of [JETBRAINS, MENLO, SF_MONO]) {
        for (const fontSize of SIZES) {
          const { terminal, elements } = openTerminal(t, { fontSize, text, browser, scale });
          alignColumns(terminal);
          const [plain] = elements;
          // Full width: from a font that neither the text nor the lines are in.
          for (const character of ["W", "a", "─", "中"]) {
            plain.widths = character === "中" ? { W: 0, other: 32 * 0.992217 * fontSize } : undefined;
            const short = plain.advance(character) - measured(plain, character);
            assert.ok(short <= 0 && short > -2 / 64 / 32, `${character} by ${short} at ${fontSize} px and ${scale}`);
          }
        }
      }
    }
  }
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

test("xterm divides its grid by the columns, after it has worked out a cell in device pixels", () => {
  const xterm = readFileSync("apps/ui/node_modules/@xterm/xterm/lib/xterm.mjs", "utf8");
  const start = xterm.indexOf("_updateDimensions(){");
  const sizing = xterm.slice(start, xterm.indexOf("}", start)).replaceAll("this.dimensions.", "");
  const steps = [
    /\bdevice\.cell\.width=/,
    /\bcss\.canvas\.width=Math\.round\(/,
    /\bcss\.cell\.width=css\.canvas\.width\/this\._bufferService\.cols\b/,
  ].map((step) => sizing.search(step));
  assert.ok(steps[0] > 0 && steps[0] < steps[1] && steps[1] < steps[2], `${steps}`);
  // The addon that fits a terminal to its pane reads a cell in the same place.
  const fit = readFileSync("apps/ui/node_modules/@xterm/addon-fit/lib/addon-fit.mjs", "utf8");
  assert.match(fit, /\._core\._renderService\.dimensions\b/);
});

test("a terminal that another renderer draws keeps its own grid", (t) => {
  // The WebGL renderer draws each cell by itself and measures nothing in
  // elements. In a browser, outside the app, it is the one in use.
  const { terminal, css, weights, resize } = openTerminal(t, { fontSize: 13 });
  Object.assign(terminal, { element: { querySelectorAll: () => [] } });
  alignColumns(terminal)();
  resize(81);
  assert.equal(css.canvas.width, Math.round(81 * 13 * MENLO));
  assert.deepEqual(weights, []);
});

test("what xterm measured before is measured again, and no option is left changed", (t) => {
  // It forgets its measurements when a font option takes another value.
  for (const fontWeightBold of ["bold", "normal", "600", 600, 700, 1000]) {
    const { terminal, weights } = openTerminal(t, { fontSize: 13, fontWeightBold });
    alignColumns(terminal);
    assert.equal(weights.length, 2, String(fontWeightBold));
    assert.notEqual(weights[0], fontWeightBold);
    assert.equal(weights[1], fontWeightBold);
  }
});

test("a terminal that is not displayed measures nothing", (t) => {
  // xterm keeps a width only if it is above zero, and asks again later.
  const { terminal, elements } = openTerminal(t, { fontSize: 13 });
  alignColumns(terminal);
  for (const element of elements) {
    element.displayed = false;
    assert.equal(measured(element, "W"), 0);
    assert.equal(measured(element, "─"), 0);
    element.displayed = true;
    assert.ok(measured(element, "W") > 7.8);
  }
});

test("an attached terminal measures exactly until it is detached", (t) => {
  const appearance = createAppearance({
    themes: [TETHRA_DARK],
    themeId: () => TETHRA_DARK.id,
    contrast: () => "named",
    document: () => undefined,
  });
  const { terminal, elements, weights } = openTerminal(t, { fontSize: 13, fontWeightBold: 700 });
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
  alignColumns(terminal)();
  assert.equal(terminal.options.fontWeightBold, 600);
});
