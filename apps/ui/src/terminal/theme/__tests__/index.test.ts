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
import { ITERM_LIGHT_COLOURS, iTermPreset, WARP_DARK } from "./themeFiles";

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
      "addThemeFile",
      "appearanceDebugState",
      "appearanceMode",
      "applyAppearanceToDocument",
      "attachTerminalAppearance",
      "currentPalette",
      "currentTheme",
      "currentXtermTheme",
      "isOwnTheme",
      "listThemes",
      "onAppearanceChange",
      "onPaletteChange",
      "refreshTerminalAppearance",
      "removeOwnTheme",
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

const bytes = (text: string) => new TextEncoder().encode(text);

function ownThemesAreGone(t: TestContext): void {
  t.after(() => {
    for (const name of [
      "terminalTheme", "terminalThemeDark", "terminalThemeLight", "followSystemTheme", "ownThemes",
    ] as const) {
      resetPref(name);
    }
  });
}

test("a theme from a file is used at once, by the document, by terminals and by the native engine", (t) => {
  ownThemesAreGone(t);
  const terminal = createTerminal(t);
  t.after(theme.attachTerminalAppearance(terminal));
  const palettes: string[] = [];
  t.after(theme.onPaletteChange(({ background }) => void palettes.push(background)));
  const added = theme.addThemeFile("Harbour Night.yaml", bytes(WARP_DARK));
  assert.ok(added.ok && added.inUse && !added.replaced);
  assert.equal(theme.currentTheme().def.name, "Harbour Night");
  assert.equal(theme.themePair().dark, added.def.id);
  assert.match(carrier().textContent ?? "", /--term-bg: #10202b;/);
  assert.equal(terminal.options.theme?.background, "#10202b");
  assert.deepEqual(theme.listThemes().slice(0, -1), BUILT_IN_THEMES);

  // The file was changed and is added again: the colours follow, the theme stays one.
  const again = theme.addThemeFile("Harbour Night.yaml", bytes(WARP_DARK.replace("#10202b", "#201015")));
  assert.ok(again.ok && again.replaced && again.def.id === added.def.id);
  assert.equal(terminal.options.theme?.background, "#201015");
  assert.equal(theme.listThemes().length, BUILT_IN_THEMES.length + 1);
  assert.deepEqual(palettes, ["#10202b", "#201015"]);
});

test("a theme for the other side waits there, and does not turn the app over", (t) => {
  ownThemesAreGone(t);
  const added = theme.addThemeFile("paper.itermcolors", bytes(iTermPreset(ITERM_LIGHT_COLOURS)));
  assert.ok(added.ok && !added.inUse);
  assert.equal(theme.currentTheme(), DARK);
  theme.setAppearanceMode("light");
  assert.equal(theme.currentTheme().def.name, "paper");
});

test("a theme that is removed while it is used gives way to the app's own of its side", (t) => {
  ownThemesAreGone(t);
  const light = theme.addThemeFile("paper.itermcolors", bytes(iTermPreset(ITERM_LIGHT_COLOURS)));
  const dark = theme.addThemeFile("Harbour.yaml", bytes(WARP_DARK));
  assert.ok(light.ok && dark.ok);
  theme.setAppearanceMode("light");
  const seen: string[] = [];
  t.after(theme.onAppearanceChange(({ def }) => void seen.push(def.id)));
  theme.removeOwnTheme(light.def.id);
  // Not for a moment to a dark one.
  assert.deepEqual(seen, ["tethra-light"]);
  assert.equal(theme.themePair().dark, dark.def.id);
  theme.removeOwnTheme(dark.def.id);
  assert.equal(getPref("terminalThemeDark"), "tethra-dark");
  assert.deepEqual(theme.listThemes(), BUILT_IN_THEMES);
  assert.equal(getPref("ownThemes"), "");
  // None of the app's own can be removed.
  theme.removeOwnTheme("dracula");
  assert.deepEqual(theme.listThemes(), BUILT_IN_THEMES);
});

test("the list of a user's own themes has an end, and a file that is refused changes nothing", (t) => {
  ownThemesAreGone(t);
  for (let index = 0; index < 24; index++) {
    assert.ok(theme.addThemeFile(`n${index}.yaml`, bytes(WARP_DARK)).ok);
  }
  const before = getPref("ownThemes");
  const more = theme.addThemeFile("one more.yaml", bytes(WARP_DARK));
  assert.ok(!more.ok && /24 themes of yours/.test(more.reason));
  assert.ok(!theme.addThemeFile("broken.yaml", bytes("terminal_colors:")).ok);
  assert.equal(getPref("ownThemes"), before);
  // One that is there can still be replaced.
  assert.ok(theme.addThemeFile("n3.yaml", bytes(WARP_DARK)).ok);
});
