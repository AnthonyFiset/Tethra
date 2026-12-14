// Putting a theme to use (../apply.ts): the document's style element, and the
// terminals kept on the theme. The terminals are real xterm.js ones, never
// opened; the document is a stand-in with the few members the code touches.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import { SearchAddon } from "@xterm/addon-search";
import { Terminal, type IDecorationOptions } from "@xterm/xterm";

import {
  createAppearance,
  liveSearchDecorations,
  searchDecorationsFor,
  THEME_STYLE_ID,
  writeThemeStyle,
} from "../apply";
import { resolveTheme } from "../resolve";
import { TETHRA_DARK } from "../themes/tethra-dark";
import type { ResolvedTheme, TerminalThemeDef } from "../types";

const PAPER: TerminalThemeDef = {
  ...TETHRA_DARK,
  id: "paper",
  name: "Paper",
  appearance: "light",
  background: "#fbfbfc",
  foreground: "#1c1d21",
  selection: "#cfe0f8",
  // Too pale to read on paper: the theme in use has a darker one.
  accent: "#8bb8ff",
  ui: undefined,
};

interface FakeElement {
  tagName: string;
  id: string;
  textContent: string | null;
}

/** A document that can hold style elements in its head, and counts text writes. */
function fakeDocument() {
  const children: FakeElement[] = [];
  const state = { writes: 0, created: 0 };
  const element = (tagName: string): FakeElement => {
    let text: string | null = "";
    return {
      tagName: tagName.toUpperCase(),
      id: "",
      get textContent() {
        return text;
      },
      set textContent(value: string | null) {
        state.writes += 1;
        text = value;
      },
    };
  };
  const doc = {
    head: {
      appendChild(node: FakeElement) {
        children.push(node);
        return node;
      },
    },
    createElement(tagName: string) {
      state.created += 1;
      return element(tagName);
    },
    getElementById(id: string) {
      return children.find((child) => child.id === id) ?? null;
    },
  };
  return { doc: doc as unknown as Document, children, state, element };
}

/** A terminal that is only a parser, a buffer and its options; disposed with the test. */
function createTerminal(t: TestContext): Terminal {
  const terminal = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
  t.after(() => terminal.dispose());
  return terminal;
}

/** An appearance over two themes whose choice and document the test controls. */
function setup(options: { document?: Document } = {}) {
  const choice = { id: "tethra-dark" };
  const appearance = createAppearance({
    themes: [TETHRA_DARK, PAPER],
    themeId: () => choice.id,
    contrast: () => "named",
    document: () => options.document,
  });
  return { appearance, choice };
}

test("the theme is written into one style element in the head, made on first use", () => {
  const { doc, children, state } = fakeDocument();
  writeThemeStyle(doc, ":root { --term-bg: #0d0d0d; }");
  assert.equal(children.length, 1);
  assert.equal(children[0].tagName, "STYLE");
  assert.equal(children[0].id, THEME_STYLE_ID);
  assert.equal(children[0].id, "tethra-theme");
  assert.equal(children[0].textContent, ":root { --term-bg: #0d0d0d; }");

  // Another theme replaces the text of the same element.
  writeThemeStyle(doc, ":root { --term-bg: #fbfbfc; }");
  assert.equal(children.length, 1);
  assert.equal(state.created, 1);
  assert.equal(children[0].textContent, ":root { --term-bg: #fbfbfc; }");
});

test("writing the text the element already has touches nothing", () => {
  const { doc, state } = fakeDocument();
  writeThemeStyle(doc, ":root { --term-bg: #0d0d0d; }");
  const writes = state.writes;
  writeThemeStyle(doc, ":root { --term-bg: #0d0d0d; }");
  writeThemeStyle(doc, ":root { --term-bg: #0d0d0d; }");
  assert.equal(state.writes, writes, "a style element was rewritten with its own text");
  assert.equal(state.created, 1);
});

test("an element that is already in the document is used, not doubled", () => {
  const { doc, children, state, element } = fakeDocument();
  // As after a reload of the module that wrote it.
  const existing = element("style");
  existing.id = THEME_STYLE_ID;
  existing.textContent = ":root { --term-bg: #000000; }";
  children.push(existing);

  writeThemeStyle(doc, ":root { --term-bg: #0d0d0d; }");
  assert.equal(children.length, 1);
  assert.equal(state.created, 0);
  assert.equal(existing.textContent, ":root { --term-bg: #0d0d0d; }");
});

test("an appearance needs a theme", () => {
  assert.throws(
    () => createAppearance({ themes: [], themeId: () => "x", contrast: () => "named", document: () => undefined }),
    /at least one theme/,
  );
});

test("the theme in use is the stored choice, or the first theme when the choice names none", () => {
  const { appearance, choice } = setup();
  assert.deepEqual(appearance.listThemes(), [TETHRA_DARK, PAPER]);
  assert.equal(appearance.currentTheme(), resolveTheme(TETHRA_DARK));
  choice.id = "paper";
  assert.equal(appearance.currentTheme(), resolveTheme(PAPER));
  choice.id = "a-theme-removed-since";
  assert.equal(appearance.currentTheme(), resolveTheme(TETHRA_DARK));
  // The stored choice is reported as it is, not rewritten.
  assert.equal(appearance.debugState().storedThemeId, "a-theme-removed-since");
  assert.equal(appearance.debugState().themeId, "tethra-dark");
});

test("applying writes the current theme's properties into the document", () => {
  const { doc, children, state } = fakeDocument();
  const { appearance, choice } = setup({ document: doc });
  assert.equal(children.length, 0, "making an appearance writes nothing");

  appearance.applyToDocument();
  assert.equal(children.length, 1);
  assert.equal(children[0].textContent, resolveTheme(TETHRA_DARK).css);
  assert.match(children[0].textContent ?? "", /^ {2}--term-bg: #0d0d0d;$/m);

  const writes = state.writes;
  appearance.applyToDocument();
  appearance.refresh();
  assert.equal(state.writes, writes, "the same theme was written again");

  choice.id = "paper";
  appearance.refresh();
  assert.equal(children.length, 1);
  assert.equal(children[0].textContent, resolveTheme(PAPER).css);
  assert.match(children[0].textContent ?? "", /^ {2}--term-bg: #fbfbfc;$/m);
});

test("without a document nothing is written and nothing fails", (t) => {
  const { appearance, choice } = setup();
  const terminal = createTerminal(t);
  appearance.applyToDocument();
  appearance.attach(terminal);
  choice.id = "paper";
  appearance.refresh();
  assert.equal(terminal.options.theme, resolveTheme(PAPER).xterm);
  assert.equal(appearance.debugState().styleElement, "no document");
});

test("an attached terminal gets the theme's one object, and follows the choice", (t) => {
  const { appearance, choice } = setup();
  const terminal = createTerminal(t);
  assert.notEqual(terminal.options.theme, resolveTheme(TETHRA_DARK).xterm);

  appearance.attach(terminal);
  assert.equal(terminal.options.theme, resolveTheme(TETHRA_DARK).xterm);
  assert.equal(terminal.options.theme?.background, "#0d0d0d");

  choice.id = "paper";
  assert.equal(terminal.options.theme, resolveTheme(TETHRA_DARK).xterm, "nothing moves until a refresh");
  appearance.refresh();
  assert.equal(terminal.options.theme, resolveTheme(PAPER).xterm);
  assert.equal(terminal.options.theme?.background, "#fbfbfc");

  choice.id = "tethra-dark";
  appearance.refresh();
  assert.equal(terminal.options.theme, resolveTheme(TETHRA_DARK).xterm);
});

test("attaching brings a new terminal to a choice that changed since the last refresh", (t) => {
  const { doc, children } = fakeDocument();
  const { appearance, choice } = setup({ document: doc });
  const first = createTerminal(t);
  appearance.attach(first);

  choice.id = "paper";
  const second = createTerminal(t);
  appearance.attach(second);
  assert.equal(second.options.theme, resolveTheme(PAPER).xterm);
  // The document and the terminal attached earlier are never left behind on
  // the old theme.
  assert.equal(first.options.theme, resolveTheme(PAPER).xterm);
  assert.equal(children[0].textContent, resolveTheme(PAPER).css);
});

test("a detached terminal keeps the theme it has and stops following", (t) => {
  const { appearance, choice } = setup();
  const kept = createTerminal(t);
  const released = createTerminal(t);
  appearance.attach(kept);
  const detach = appearance.attach(released);
  assert.equal(appearance.debugState().terminals, 2);

  detach();
  assert.equal(appearance.debugState().terminals, 1);
  choice.id = "paper";
  appearance.refresh();
  assert.equal(kept.options.theme, resolveTheme(PAPER).xterm);
  assert.equal(released.options.theme, resolveTheme(TETHRA_DARK).xterm);

  detach(); // Twice is harmless.
  assert.equal(appearance.debugState().terminals, 1);
});

test("attaching a terminal twice attaches it once", (t) => {
  const { appearance, choice } = setup();
  const terminal = createTerminal(t);
  const first = appearance.attach(terminal);
  const second = appearance.attach(terminal);
  assert.equal(second, first);
  assert.equal(appearance.debugState().terminals, 1);

  // One call releases it, and it can be attached again afterwards.
  first();
  assert.equal(appearance.debugState().terminals, 0);
  choice.id = "paper";
  appearance.refresh();
  assert.equal(terminal.options.theme, resolveTheme(TETHRA_DARK).xterm);
  const third = appearance.attach(terminal);
  assert.equal(appearance.debugState().terminals, 1);
  assert.equal(terminal.options.theme, resolveTheme(PAPER).xterm);

  // The first function has done its work: it does not end the attachment made
  // since.
  first();
  assert.equal(appearance.attach(terminal), third);
  assert.equal(appearance.debugState().terminals, 1);
});

test("a terminal disposed without being detached does not stop the others", (t) => {
  const { appearance, choice } = setup();
  const disposed = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
  const alive = createTerminal(t);
  appearance.attach(disposed);
  appearance.attach(alive);
  disposed.dispose();
  choice.id = "paper";
  appearance.refresh();
  assert.equal(alive.options.theme, resolveTheme(PAPER).xterm);
});

test("a terminal that is dropped without being detached is let go", async (t) => {
  // Node only hands out its collector when asked to.
  setFlagsFromString("--expose-gc");
  const collect = runInNewContext("gc") as () => void;

  const { appearance, choice } = setup();
  const kept = createTerminal(t);
  appearance.attach(kept);
  (() => {
    const dropped = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
    appearance.attach(dropped);
    dropped.dispose();
  })();
  assert.equal(appearance.debugState().terminals, 2);

  // An object that was just looked at through a weak reference stays until
  // the turn of the loop that looked has ended, so each try collects in a
  // later one.
  for (let tries = 0; tries < 20 && appearance.debugState().terminals > 1; tries++) {
    await new Promise((resolve) => setTimeout(resolve, 5));
    collect();
  }
  assert.equal(appearance.debugState().terminals, 1);

  choice.id = "paper";
  appearance.refresh();
  assert.equal(kept.options.theme, resolveTheme(PAPER).xterm);
});

test("listeners hear of a change once, after the document and the terminals have it", (t) => {
  const { doc, children } = fakeDocument();
  const { appearance, choice } = setup({ document: doc });
  const terminal = createTerminal(t);
  appearance.attach(terminal);

  const heard: Array<{ theme: ResolvedTheme; terminalHasIt: boolean; documentHasIt: boolean }> = [];
  const stop = appearance.onChange((theme) => {
    heard.push({
      theme,
      terminalHasIt: terminal.options.theme === theme.xterm,
      documentHasIt: children[0].textContent === theme.css,
    });
  });

  // Nothing changed: nothing to hear, however it is asked.
  appearance.refresh();
  appearance.applyToDocument();
  appearance.attach(createTerminal(t));
  assert.equal(heard.length, 0);

  choice.id = "paper";
  appearance.refresh();
  appearance.refresh();
  assert.deepEqual(heard, [
    { theme: resolveTheme(PAPER), terminalHasIt: true, documentHasIt: true },
  ]);

  // A choice that names no theme falls back: that is a change too.
  choice.id = "gone";
  appearance.refresh();
  assert.equal(heard.length, 2);
  assert.equal(heard[1].theme, resolveTheme(TETHRA_DARK));
  // From one unknown choice to another, the theme in use stays the same.
  choice.id = "also-gone";
  appearance.refresh();
  assert.equal(heard.length, 2);

  stop();
  choice.id = "paper";
  appearance.refresh();
  assert.equal(heard.length, 2, "a stopped listener was called");
});

test("one failing listener does not keep the others from hearing", (t) => {
  const errors = t.mock.method(console, "error", () => undefined);
  const { appearance, choice } = setup();
  const heard: string[] = [];
  appearance.onChange(() => {
    throw new Error("listener failure");
  });
  appearance.onChange((theme) => heard.push(theme.def.id));

  choice.id = "paper";
  appearance.refresh();
  assert.deepEqual(heard, ["paper"]);
  assert.equal(errors.mock.callCount(), 1);
  assert.match(String(errors.mock.calls[0].arguments[0]), /a theme listener threw/);
});

test("the same function can listen twice, and each registration stops on its own", () => {
  const { appearance, choice } = setup();
  let calls = 0;
  const listener = () => {
    calls += 1;
  };
  const stopFirst = appearance.onChange(listener);
  appearance.onChange(listener);
  choice.id = "paper";
  appearance.refresh();
  assert.equal(calls, 2);

  stopFirst();
  choice.id = "tethra-dark";
  appearance.refresh();
  assert.equal(calls, 3);
});

test("a listener stopped by an earlier listener in the same round is not called", () => {
  const { appearance, choice } = setup();
  const heard: string[] = [];
  let stopSecond = () => {};
  appearance.onChange(() => {
    heard.push("first");
    stopSecond();
  });
  stopSecond = appearance.onChange(() => heard.push("second"));
  choice.id = "paper";
  appearance.refresh();
  assert.deepEqual(heard, ["first"]);
});

test("when a listener changes the choice itself, the others are left with the theme in use", () => {
  const { appearance, choice } = setup();
  const last: Record<string, string> = {};
  let refuse = true;
  // The first time, paper is refused: back to the dark theme while the round
  // that announces paper is still going on.
  appearance.onChange((theme) => {
    last.first = theme.def.id;
    if (!refuse || theme.def.id !== "paper") return;
    refuse = false;
    choice.id = "tethra-dark";
    appearance.refresh();
  });
  appearance.onChange((theme) => {
    last.second = theme.def.id;
  });

  choice.id = "paper";
  appearance.refresh();
  assert.equal(appearance.currentTheme().def.id, "tethra-dark");
  assert.deepEqual(last, { first: "tethra-dark", second: "tethra-dark" });

  // The next change is announced to everyone as usual.
  choice.id = "paper";
  appearance.refresh();
  assert.deepEqual(last, { first: "paper", second: "paper" });
});

test("the debug state says which theme is in use and whether the document has it", (t) => {
  const { doc, children } = fakeDocument();
  const { appearance, choice } = setup({ document: doc });
  assert.deepEqual(appearance.debugState(), {
    themeId: "tethra-dark",
    contrast: "named",
    textColouring: "not open",
    storedThemeId: "tethra-dark",
    appearance: "dark",
    vars: { bg: "#0d0d0d", fg: "#ededee", accent: "#3d8ef0" },
    styleElement: "missing",
    terminals: 0,
    listeners: 0,
  });

  appearance.attach(createTerminal(t));
  assert.equal(appearance.debugState().styleElement, "current");
  assert.equal(appearance.debugState().terminals, 1);

  const stopFirst = appearance.onChange(() => undefined);
  const stopSecond = appearance.onChange(() => undefined);
  assert.equal(appearance.debugState().listeners, 2);
  stopFirst();
  stopFirst();
  assert.equal(appearance.debugState().listeners, 1);

  // The choice changed and nothing has refreshed yet.
  choice.id = "paper";
  assert.deepEqual(appearance.debugState(), {
    themeId: "paper",
    contrast: "named",
    textColouring: "not open",
    storedThemeId: "paper",
    appearance: "light",
    // The accent as resolved, not as the theme states it.
    vars: { bg: "#fbfbfc", fg: "#1c1d21", accent: "#6485b9" },
    styleElement: "stale",
    terminals: 1,
    listeners: 1,
  });
  appearance.refresh();
  assert.equal(appearance.debugState().styleElement, "current");
  assert.equal(children.length, 1);
  stopSecond();
  assert.equal(appearance.debugState().listeners, 0);
});

test("find colours reach the search addon as the six values it takes", () => {
  assert.deepEqual(searchDecorationsFor(resolveTheme(TETHRA_DARK)), {
    matchBackground: "#433413",
    matchBorder: "#83611a",
    matchOverviewRuler: "#83611a",
    activeMatchBackground: "#705318",
    activeMatchBorder: "#d29922",
    activeMatchColorOverviewRuler: "#d29922",
  });
  // The addon only takes "#rrggbb" for the two backgrounds.
  for (const def of [TETHRA_DARK, PAPER]) {
    const decorations = searchDecorationsFor(resolveTheme(def));
    assert.match(decorations.matchBackground ?? "", /^#[0-9a-f]{6}$/);
    assert.match(decorations.activeMatchBackground ?? "", /^#[0-9a-f]{6}$/);
  }
});

/**
 * A terminal holding `text`, with the search addon the app uses. A terminal
 * that is not open has no selection, so what the addon selects is noted.
 */
async function createSearchable(t: TestContext, text: string) {
  const terminal = createTerminal(t);
  const selected: string[] = [];
  terminal.select = (column, _row, length) => {
    selected.push(`${column}+${length}`);
  };
  const search = new SearchAddon();
  terminal.loadAddon(search);
  await new Promise<void>((resolve) => terminal.write(text, resolve));
  return { terminal, search, selected };
}

/** How xterm was asked to draw each find match it holds now, in the order they were made. */
function drawnMatches(terminal: Terminal) {
  const core = (
    terminal as unknown as {
      _core: { _decorationService: { decorations: Iterable<{ options: IDecorationOptions }> } };
    }
  )._core;
  return [...core._decorationService.decorations].map(({ options }) => ({
    at: `${options.x}+${options.width}`,
    fill: options.backgroundColor,
    text: options.foregroundColor,
    layer: options.layer,
  }));
}

test("the match the user is on is drawn over the selection, in the text colour its fill is made for", async (t) => {
  const { appearance, choice } = setup();
  const { terminal, search, selected } = await createSearchable(t, "one two one");
  appearance.attach(terminal);

  const find = () =>
    search.findNext("one", { decorations: searchDecorationsFor(appearance.currentTheme()) });
  const plain = (at: string, fill: string) => ({ at, fill, text: undefined, layer: undefined });
  assert.equal(find(), true);
  // The addon selects the match it goes to, and xterm paints a selection over
  // everything that is not on its top layer.
  assert.deepEqual(selected, ["0+3"]);
  assert.deepEqual(drawnMatches(terminal), [
    plain("0+3", "#433413"),
    plain("8+3", "#433413"),
    { at: "0+3", fill: "#705318", text: "#ededee", layer: "top" },
  ]);

  // Another theme, from the next search on.
  choice.id = "paper";
  appearance.refresh();
  search.clearDecorations();
  assert.deepEqual(drawnMatches(terminal), []);
  assert.equal(find(), true);
  const paper = resolveTheme(PAPER);
  const active = drawnMatches(terminal).filter(({ layer }) => layer === "top");
  assert.deepEqual(
    active.map(({ fill, text }) => ({ fill, text })),
    [{ fill: paper.search.active, text: PAPER.foreground }],
  );
});

test("no other decoration of an attached terminal is changed, and a detached one is left alone", async (t) => {
  const { appearance } = setup();
  const { terminal, search } = await createSearchable(t, "one two one");
  const detach = appearance.attach(terminal);

  const marker = terminal.registerMarker(0);
  const mine: IDecorationOptions = { marker, x: 4, width: 3, backgroundColor: "#123456" };
  const returned = terminal.registerDecoration(mine);
  assert.ok(returned, "the decoration is handed back to whoever made it");
  assert.equal(returned.marker, marker);
  assert.deepEqual(drawnMatches(terminal), [
    { at: "4+3", fill: "#123456", text: undefined, layer: undefined },
  ]);
  returned.dispose();

  detach();
  search.findNext("one", { decorations: searchDecorationsFor(appearance.currentTheme()) });
  assert.deepEqual(
    drawnMatches(terminal).map(({ fill, layer }) => ({ fill, layer })),
    [
      { fill: "#433413", layer: undefined },
      { fill: "#433413", layer: undefined },
      { fill: "#705318", layer: undefined },
    ],
  );
});

test("matches that are marked take the colours of the new theme by themselves", async (t) => {
  const { appearance, choice } = setup();
  const { terminal, search } = await createSearchable(t, "one two one");
  appearance.attach(terminal);
  const decorations = liveSearchDecorations(() => appearance.currentTheme());
  assert.equal(search.findNext("one", { decorations }), true);
  const before = drawnMatches(terminal);
  assert.equal(before.length, 3);

  choice.id = "paper";
  appearance.refresh();
  const { search: found } = resolveTheme(PAPER);
  // The addon waits a fifth of a second after a write before it looks again.
  for (let i = 0; i < 100 && drawnMatches(terminal)[0]?.fill === before[0].fill; i += 1) {
    await new Promise((done) => setTimeout(done, 50));
  }
  // Which match is the active one depends on the selection, which a terminal
  // that is not open does not have: only the colours are looked at.
  assert.deepEqual(
    drawnMatches(terminal).map(({ fill, text }) => ({ fill, text })),
    before.map(({ layer }) =>
      layer === "top"
        ? { fill: found.active, text: PAPER.foreground }
        : { fill: found.match, text: undefined },
    ),
  );
  assert.equal(terminal.buffer.active.getLine(0)?.translateToString(true), "one two one");
});

test("another contrast is heard of by those who draw the palette, and is no change of theme", () => {
  let contrast: "named" | "all" = "named";
  const appearance = createAppearance({
    themes: [TETHRA_DARK, PAPER],
    themeId: () => "tethra-dark",
    contrast: () => contrast,
    document: () => undefined,
  });
  const themes: string[] = [];
  const palettes: string[] = [];
  appearance.onChange((theme) => themes.push(theme.def.id));
  const stop = appearance.onPaletteChange((palette) => palettes.push(`${palette.themeId} ${palette.contrast}`));
  appearance.refresh();
  contrast = "all";
  appearance.refresh();
  appearance.refresh();
  assert.deepEqual(themes, []);
  assert.deepEqual(palettes, ["tethra-dark all"]);
  assert.equal(appearance.currentPalette().minimumContrast, 4.5);
  stop();
  contrast = "named";
  appearance.refresh();
  assert.equal(palettes.length, 1);
});

test("a bar cursor is as wide as the one the stylesheets are told of", (t) => {
  const { appearance } = setup();
  const terminal = createTerminal(t);
  assert.equal(terminal.options.cursorWidth, 1, "xterm's own");
  appearance.attach(terminal);
  assert.equal(`${terminal.options.cursorWidth}px`, appearance.currentTheme().vars["--term-cursor-width"]);
  assert.equal(terminal.options.cursorWidth, 2);
});
