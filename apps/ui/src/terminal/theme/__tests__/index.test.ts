// The app's one appearance (../index.ts, imported as terminal/theme): what
// loading it does to the document, how it follows the stored choice, and the
// functions the rest of the app is given.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import { getPref, resetPref, setPref } from "../../../lib/prefs";
import { resolveTheme } from "../resolve";
import { BUILT_IN_THEMES } from "../themes";
import { TETHRA_DARK } from "../themes/tethra-dark";

// The module writes to the document while it loads, so a document has to be
// there first: a stand-in with a head that holds style elements. This is the
// only test file that gives the module one, which is why the module is
// imported below it and not at the top.
interface FakeElement {
  tagName: string;
  id: string;
  textContent: string | null;
}
const head: FakeElement[] = [];
/** The element that carries the theme. */
const carrier = (): FakeElement => head.find(({ id }) => id === "tethra-theme")!;
Object.defineProperty(globalThis, "document", {
  configurable: true,
  value: {
    head: {
      appendChild(node: FakeElement) {
        head.push(node);
        return node;
      },
    },
    createElement: (tagName: string): FakeElement => ({
      tagName: tagName.toUpperCase(),
      id: "",
      textContent: "",
    }),
    getElementById: (id: string) => head.find((node) => node.id === id) ?? null,
  },
});

const theme = await import("../../theme");
const DARK = resolveTheme(TETHRA_DARK);

function createTerminal(t: TestContext): Terminal {
  const terminal = new Terminal({ cols: 20, rows: 4, allowProposedApi: true });
  t.after(() => terminal.dispose());
  return terminal;
}

test("loading the module is enough for the document to carry the theme", () => {
  // The other one holds the font (terminal/font).
  assert.deepEqual(head.map(({ id }) => id).sort(), ["tethra-font", "tethra-theme"]);
  assert.equal(carrier().tagName, "STYLE");
  assert.equal(carrier().id, theme.THEME_STYLE_ID);
  assert.equal(carrier().textContent, DARK.css);
});

test("the module gives the rest of the app these functions", () => {
  assert.deepEqual(
    Object.keys(theme)
      .filter((name) => typeof (theme as Record<string, unknown>)[name] === "function")
      .sort(),
    [
      "appearanceDebugState",
      "appearanceMode",
      "applyAppearanceToDocument",
      "attachTerminalAppearance",
      "currentPalette",
      "currentTheme",
      "currentXtermTheme",
      "listThemes",
      "onAppearanceChange",
      "onPaletteChange",
      "refreshTerminalAppearance",
      "searchDecorations",
      "setAppearanceMode",
      "setTheme",
      "themeFromAppTokens",
      "themePair",
    ],
  );
  assert.deepEqual(theme.listThemes(), BUILT_IN_THEMES);
  assert.equal(theme.currentTheme(), DARK);
  assert.equal(theme.currentXtermTheme(), DARK.xterm);
  assert.deepEqual(theme.searchDecorations(), {
    matchBackground: "#433413",
    matchBorder: "#83611a",
    matchOverviewRuler: "#83611a",
    activeMatchBackground: "#705318",
    activeMatchBorder: "#d29922",
    activeMatchColorOverviewRuler: "#d29922",
  });
  assert.equal(theme.TERM_VAR_NAMES.includes("--term-bg"), true);
});

test("a terminal attached to the app's appearance is on the theme, until it is detached", (t) => {
  const terminal = createTerminal(t);
  const before = theme.appearanceDebugState().terminals;
  const detach = theme.attachTerminalAppearance(terminal);
  assert.equal(terminal.options.theme, DARK.xterm);
  assert.equal(theme.appearanceDebugState().terminals, before + 1);
  detach();
  assert.equal(theme.appearanceDebugState().terminals, before);
});

test("an open terminal takes another weight at once", (t) => {
  t.after(() => resetPref("fontWeight"));
  const terminal = createTerminal(t);
  t.after(theme.attachTerminalAppearance(terminal));
  assert.equal(terminal.options.fontWeight, 400);
  setPref("fontWeight", 600);
  assert.equal(terminal.options.fontWeight, 600);
  assert.equal(terminal.options.fontWeightBold, 800);
});

test("a stored choice that names no theme is left alone and Tethra Dark is used", () => {
  const heard: string[] = [];
  const stop = theme.onAppearanceChange((changed) => heard.push(changed.def.id));
  setPref("terminalTheme", "not-shipped-yet");
  assert.equal(getPref("terminalTheme"), "not-shipped-yet");
  assert.equal(theme.currentTheme(), DARK);
  assert.deepEqual(theme.appearanceDebugState(), {
    themeId: "tethra-dark",
    storedThemeId: "not-shipped-yet",
    appearance: "dark",
    contrast: "named",
    textColouring: "not open",
    vars: { bg: "#0d0d0d", fg: "#ededee", accent: "#3d8ef0" },
    styleElement: "current",
    terminals: 0,
    listeners: 1,
  });
  assert.deepEqual(heard, [], "the theme in use did not change");
  stop();
  assert.equal(theme.appearanceDebugState().listeners, 0);
  setPref("terminalTheme", "tethra-dark");
});

test("light is light also when the light theme that was chosen is not there any more", (t) => {
  t.after(() => {
    for (const name of ["terminalTheme", "terminalThemeDark", "terminalThemeLight", "followSystemTheme"] as const) {
      resetPref(name);
    }
  });
  for (const gone of ["not-shipped-yet", "dracula"]) {
    setPref("terminalThemeLight", gone);
    theme.setAppearanceMode("light");
    assert.equal(theme.appearanceMode(), "light", gone);
    assert.equal(theme.currentTheme().def.id, "tethra-light", gone);
    assert.equal(theme.themePair().light, "tethra-light", gone);
    theme.setAppearanceMode("dark");
    assert.equal(theme.currentTheme(), DARK);
  }
});

test("a listener is registered with the app's appearance until it is stopped", () => {
  const before = theme.appearanceDebugState().listeners;
  const stop = theme.onAppearanceChange(() => undefined);
  assert.equal(theme.appearanceDebugState().listeners, before + 1);
  stop();
  assert.equal(theme.appearanceDebugState().listeners, before);
});

test("a change of the stored choice brings the document back to the theme", () => {
  carrier().textContent = "/* something else */";
  assert.equal(theme.appearanceDebugState().styleElement, "stale");
  // Reading the theme does not write.
  theme.currentTheme();
  theme.currentXtermTheme();
  assert.equal(carrier().textContent, "/* something else */");

  setPref("terminalTheme", "some-other-theme");
  assert.equal(carrier().textContent, DARK.css);
  assert.equal(head.length, 2);
  setPref("terminalTheme", "tethra-dark");
});

test("refreshing and applying both write the theme again when the document lost it", () => {
  carrier().textContent = "";
  theme.refreshTerminalAppearance();
  assert.equal(carrier().textContent, DARK.css);

  carrier().textContent = "";
  theme.applyAppearanceToDocument();
  assert.equal(carrier().textContent, DARK.css);

  // An element removed from the document is made again.
  head.length = 0;
  theme.applyAppearanceToDocument();
  assert.equal(head.length, 1);
  assert.equal(carrier().textContent, DARK.css);
});
