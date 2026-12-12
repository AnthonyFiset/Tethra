// How xterm's renderer is brought to draw text in the theme's colours
// (../drawText.ts). The renderer needs a browser, so its row factory is a
// stand-in here, called the way xterm calls it; a test below holds the xterm
// in use to that.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Terminal } from "@xterm/xterm";

import { colourRows, keepTextColoured, type RowFactory } from "../drawText";
import { contrastRatio } from "../color";
import { resolveTheme } from "../resolve";
import { textColours, type TextColours } from "../textColours";
import { CATPPUCCIN_LATTE } from "../themes/catppuccin";
import { GRUVBOX_LIGHT } from "../themes/gruvbox";
import { TETHRA_DARK } from "../themes/tethra-dark";
import { TETHRA_LIGHT } from "../themes/tethra-light";
import type { Hex, ResolvedTheme } from "../types";

const DARK = resolveTheme(TETHRA_DARK);
const LIGHT = resolveTheme(TETHRA_LIGHT);

interface Colour {
  rgba: number;
}
const colour = (hex: string, alpha = 0xff): Colour => ({
  rgba: ((Number.parseInt(hex.slice(1), 16) << 8) | alpha) >>> 0,
});

/** An element with the members the renderer and the code under test use. */
class Element {
  className = "";
  textContent = "";
  private css = "";
  readonly style: { color: string; letterSpacing?: string };
  constructor() {
    const set = (value: string) => {
      this.css = `${this.css.replace(/color:[^;]*;/, "")}color:${value};`;
    };
    const get = () => /color:([^;]*);/.exec(this.css)?.[1] ?? "";
    this.style = {
      get color() {
        return get();
      },
      set color(value: string) {
        set(value);
      },
    };
  }
  getAttribute(): string | null {
    return this.css || null;
  }
  setAttribute(_name: string, value: string): void {
    this.css = value;
  }
  cloneNode(): Element {
    const copy = new Element();
    copy.className = this.className;
    copy.css = this.css;
    return copy;
  }
}

/** What a span of a row looks like to the renderer. */
interface Span {
  text: string;
  /** An ANSI colour, the default text (the default), or a 24-bit colour. */
  fg?: number | string;
  /** The cell's own background, an ANSI colour or a 24-bit one; the terminal's by default. */
  bg?: number | string;
  dim?: boolean;
  inverse?: boolean;
  /** An opaque highlight, and a text colour it states. */
  highlight?: string;
  highlightText?: string;
}

/** A stand-in for xterm's row factory on `theme`, and a way to draw spans with it. */
function renderer(theme: ResolvedTheme) {
  class Rows {
    _themeService = {
      colors: {
        foreground: colour(theme.def.foreground),
        background: colour(theme.def.background),
        ansi: Array.from({ length: 256 }, (_, i) => colour(theme.def.ansi[i] ?? "#875f00")),
      },
    };
    // What xterm does at a minimum contrast of 1.
    _applyMinimumContrast(..._args: unknown[]): boolean {
      return false;
    }
    createRow(spans: Span[]): Element[] {
      const { colors } = this._themeService;
      return spans.map((span) => {
        const element = new Element();
        let fg = typeof span.fg === "number" ? colors.ansi[span.fg] : colors.foreground;
        if (typeof span.fg === "string") fg = colour(span.fg);
        // Reversed, the cell's colours are the other way round; the default
        // text colour is passed all the same.
        let bg = span.inverse ? colors.foreground : colors.background;
        if (span.bg !== undefined) bg = typeof span.bg === "number" ? colors.ansi[span.bg] : colour(span.bg);
        let override = span.highlight ? colour(span.highlight) : undefined;
        if (!override && span.dim) override = { rgba: ((bg.rgba & 0xffffff00) | 0x80) >>> 0 };
        const cell = {
          getChars: () => [...span.text][0] ?? "",
          isDim: () => (span.dim ? 1 : 0),
          isInverse: () => (span.inverse ? 1 : 0),
          isBgDefault: () => span.bg === undefined || Boolean(span.inverse),
        };
        const stated = span.highlightText ? colour(span.highlightText) : undefined;
        if (!this._applyMinimumContrast(element, bg, fg, cell, override, stated)) {
          element.className = "xterm's own colour";
        }
        element.textContent = span.text;
        return element;
      });
    }
  }
  const rows = new Rows();
  const draw = (...spans: Span[]) =>
    rows.createRow(spans).map((element) => [element.textContent, element.style.color || element.className]);
  return { rows: rows as unknown as RowFactory, draw };
}

const OWN = "xterm's own colour";

/** A renderer whose text is coloured for `theme`. */
function coloured(theme: ResolvedTheme, colours: TextColours = textColours(theme, "named")) {
  const { rows, draw } = renderer(theme);
  const stop = colourRows(rows, () => colours);
  return { rows, draw, stop };
}

test("black text on a dark theme is drawn in a colour that can be read", () => {
  const { draw } = coloured(DARK);
  assert.deepEqual(draw({ text: "black", fg: 0 }), [["black", "#7a7c82"]]);
  assert.deepEqual(draw({ text: "red", fg: 1 }), [["red", OWN]]);
  assert.deepEqual(draw({ text: "plain" }), [["plain", OWN]]);
  assert.deepEqual(coloured(LIGHT).draw({ text: "white", fg: 15 }), [["white", "#1c1d21"]]);
});

test("words behind a border of the same colour can be read, and the border keeps its colour", () => {
  const { draw } = coloured(DARK);
  // xterm draws cells that look alike as one element, coloured by its first.
  assert.deepEqual(draw({ text: "│ name ││ size │", fg: 0 }), [
    ["│", "#1b1b1b"],
    [" name ", "#7a7c82"],
    ["││", "#1b1b1b"],
    [" size ", "#7a7c82"],
    ["│", "#1b1b1b"],
  ]);
  // The other way round as well: a separator behind a word.
  assert.deepEqual(draw({ text: "main", fg: 0 }), [
    ["main", "#7a7c82"],
    ["", "#1b1b1b"],
  ]);
  // Nothing is taken apart where one colour does for both.
  assert.deepEqual(draw({ text: "│ name │", fg: 2 }), [["│ name │", OWN]]);
  assert.deepEqual(draw({ text: "│ name │", dim: true }), [["│ name │", "#7d7d7e"]]);
});

test("what an element has besides its colour goes to every part of it", () => {
  const { rows } = coloured(DARK);
  const { createRow } = rows as unknown as { createRow: (spans: Span[]) => Element[] };
  const parts = createRow.call(rows, [{ text: "│dim│", fg: 0, dim: true }]);
  assert.equal(parts.length, 3);
  assert.equal(new Set(parts).size, 3);
  for (const part of parts) assert.equal(part.className, parts[0].className);
});

test("dim text is one opaque colour, whatever it is drawn on", () => {
  const { draw } = coloured(DARK);
  assert.deepEqual(draw({ text: "dim", dim: true }), [["dim", "#7d7d7e"]]);
  assert.deepEqual(draw({ text: "──", dim: true }), [["──", "#7d7d7e"]]);
  assert.deepEqual(draw({ text: "24-bit", fg: "#78c8ff", dim: true }), [["24-bit", "#436b86"]]);
  assert.deepEqual(draw({ text: "on red", fg: "#ffffff", bg: "#e5544b", dim: true }), [
    ["on red", "#f2aaa5"],
  ]);
  // Reversed: the background colour on the text colour.
  assert.deepEqual(draw({ text: "reversed", inverse: true, dim: true }), [["reversed", "#7d7d7e"]]);
});

test("a colour a program chose, and text on a cell it filled, are drawn as they are", () => {
  const { draw } = coloured(DARK);
  assert.deepEqual(draw({ text: "24-bit", fg: "#101010" }), [["24-bit", OWN]]);
  assert.deepEqual(draw({ text: "black on red", fg: 0, bg: "#e5544b" }), [["black on red", OWN]]);
  assert.deepEqual(draw({ text: "reversed", inverse: true }), [["reversed", OWN]]);
});

test("text in reverse video can be read where it is selected or found", () => {
  const { draw } = coloured(DARK);
  for (const highlight of [DARK.def.selection, DARK.search.match]) {
    // xterm would draw it in the background colour, 2.2 and 1.6:1.
    assert.deepEqual(draw({ text: "reversed", inverse: true, highlight }), [["reversed", "#ededee"]]);
  }
  assert.deepEqual(draw({ text: "red", fg: 1, highlight: DARK.def.selection }), [["red", "#eb766e"]]);
});

test("a decoration that states a text colour keeps it", () => {
  const { draw } = coloured(DARK);
  const { active } = DARK.search;
  const found = { text: "match", fg: 0, highlight: active, highlightText: "#ededee" };
  assert.deepEqual(draw(found, { ...found, dim: true }), [
    ["match", OWN],
    ["match", OWN],
  ]);
});

test("the colours follow when the theme or the contrast changes, and stop when asked", () => {
  const { rows, draw } = renderer(DARK);
  let colours = textColours(DARK, "named");
  const stop = colourRows(rows, () => colours);
  assert.deepEqual(draw({ text: "black", fg: 0 }), [["black", "#7a7c82"]]);
  colours = textColours(DARK, "off");
  assert.deepEqual(draw({ text: "black", fg: 0 }), [["black", OWN]]);
  colours = textColours(DARK, "all");
  assert.deepEqual(draw({ text: "24-bit", fg: "#101010" })[0][1] === OWN, false);

  // For another theme xterm puts new colours into the object it has.
  colours = textColours(LIGHT, "named");
  Object.assign(rows._themeService.colors, renderer(LIGHT).rows._themeService.colors);
  assert.deepEqual(draw({ text: "white", fg: 7 }), [["white", "#4f5259"]]);

  stop();
  assert.deepEqual(draw({ text: "white", fg: 7 }), [["white", OWN]]);
  assert.deepEqual(Object.keys(rows), ["_themeService"]);
});

/** What a terminal that is open has, as far as it is used; its renderer can be replaced. */
function openTerminal(rows: RowFactory | undefined) {
  const state = { refreshes: 0, render: () => undefined as void, renderer: rows };
  const terminal = {
    element: {},
    rows: 24,
    options: { minimumContrastRatio: 1 },
    refresh: () => void (state.refreshes += 1),
    onRender(listener: () => void) {
      state.render = listener;
      return { dispose: () => void (state.render = () => undefined) };
    },
    _core: {
      _renderService: {
        _renderer: {
          get value() {
            return state.renderer ? { _rowFactory: state.renderer } : {};
          },
        },
      },
    },
  };
  return { terminal: terminal as unknown as Terminal, state };
}

test("another renderer gets xterm's own minimum contrast, and the first one its colours back", () => {
  const { rows, draw } = renderer(DARK);
  const { terminal, state } = openTerminal(rows);
  let colours = textColours(DARK, "named");
  const keeper = keepTextColoured(terminal, () => colours);
  assert.equal(keeper.how(), "each colour");
  assert.equal(terminal.options.minimumContrastRatio, 1);
  assert.deepEqual(draw({ text: "black", fg: 0 }), [["black", "#7a7c82"]]);

  // WebGL takes over: it has no elements to colour.
  state.renderer = undefined;
  state.render();
  assert.equal(keeper.how(), "xterm's minimum contrast");
  assert.equal(terminal.options.minimumContrastRatio, 3);
  colours = textColours(DARK, "all");
  keeper.update();
  assert.equal(terminal.options.minimumContrastRatio, 4.5);
  colours = textColours(DARK, "off");
  keeper.update();
  assert.equal(terminal.options.minimumContrastRatio, 1);

  // And gives way again when its context is lost, to a new renderer.
  const next = renderer(DARK);
  state.renderer = next.rows;
  colours = textColours(DARK, "named");
  state.render();
  assert.equal(keeper.how(), "each colour");
  assert.deepEqual(next.draw({ text: "black", fg: 0 }), [["black", "#7a7c82"]]);

  keeper.stop();
  assert.deepEqual(next.draw({ text: "black", fg: 0 }), [["black", OWN]]);
});

test("what is on the screen is drawn again when the colours change, and only then", () => {
  const { terminal, state } = openTerminal(renderer(DARK).rows);
  let colours = textColours(DARK, "named");
  const keeper = keepTextColoured(terminal, () => colours);
  const before = state.refreshes;
  keeper.update();
  state.render();
  assert.equal(state.refreshes, before);
  colours = textColours(DARK, "off");
  keeper.update();
  assert.equal(state.refreshes, before + 1);
});

test("a terminal that is not open is left as it is", (t) => {
  const terminal = new Terminal({ allowProposedApi: true });
  t.after(() => terminal.dispose());
  const keeper = keepTextColoured(terminal, () => textColours(DARK, "named"));
  assert.equal(keeper.how(), "not open");
  assert.equal(terminal.options.minimumContrastRatio, 1);
  keeper.stop();
});

test("the xterm in use colours its text the way this file expects", () => {
  const xterm = readFileSync("apps/ui/node_modules/@xterm/xterm/lib/xterm.mjs", "utf8");
  // Where the row factory is.
  for (const member of ["_renderService", "_renderer", "_rowFactory", "_themeService"]) {
    assert.ok(xterm.includes(member), member);
  }
  assert.match(xterm, /this\._rowFactory\.createRow\(/);
  // One call for each kind of colour, with the arguments in this order, and
  // xterm's own colour only where the answer is no.
  const calls = xterm.match(/this\._applyMinimumContrast\((?:[^()]|\[[^\]]*\])*\)/g) ?? [];
  assert.equal(calls.length, 3, calls.join("\n"));
  for (const call of calls) assert.equal(call.split(",").length, 6, call);
  assert.match(xterm, /this\._applyMinimumContrast\([^()]*\)\|\|/);
  // A dim cell comes with its background at half opacity.
  assert.match(xterm, /isDim\(\)&&\(\w+=\w+\.multiplyOpacity\(\w+,\.5\)\)/);
});

test("a badge in two named colours can be read, and one in the program's own colours is left alone", () => {
  const gruvbox = resolveTheme(GRUVBOX_LIGHT);
  const { draw } = coloured(gruvbox);
  const ratioOf = (theme: ResolvedTheme, span: Span & { bg: number }): number => {
    const [[, drawn]] = coloured(theme).draw(span);
    return contrastRatio(drawn as Hex, theme.def.ansi[span.bg]);
  };
  assert.ok(ratioOf(gruvbox, { text: " FAIL ", fg: 15, bg: 1 }) >= 3);
  // The same colours, where the program states them itself.
  const { ansi } = gruvbox.def;
  assert.deepEqual(draw({ text: " FAIL ", fg: ansi[15], bg: 1 }), [[" FAIL ", OWN]]);
  assert.deepEqual(draw({ text: " FAIL ", fg: 15, bg: ansi[1] }), [[" FAIL ", OWN]]);
  // Reversed red: the text is the theme's background, and can be read already.
  assert.deepEqual(draw({ text: " FAIL ", bg: 1, inverse: true }), [[" FAIL ", OWN]]);
  // Reversed yellow in Latte is too light for it.
  assert.ok(ratioOf(resolveTheme(CATPPUCCIN_LATTE), { text: " WARN ", bg: 3, inverse: true }) >= 3);
  // Meant not to be seen.
  assert.deepEqual(draw({ text: "secret", fg: 1, bg: 1 }), [["secret", OWN]]);
  // While it is selected it stands on the selection.
  assert.deepEqual(draw({ text: " FAIL ", fg: 15, bg: 1, highlight: gruvbox.def.selection }), [[" FAIL ", OWN]]);
});
