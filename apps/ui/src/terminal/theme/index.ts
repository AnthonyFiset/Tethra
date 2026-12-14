// Terminal themes: what the rest of the app uses.
//
// A theme is plain data (themes/), resolved once into everything drawn from
// it (resolve.ts). This module holds the one appearance of this window: the
// theme the stored choice selects, written into the document as `--term-*`
// custom properties and kept on every attached terminal.
import type { ITheme, Terminal } from "@xterm/xterm";

import { getPref, PREFS, setPref, subscribePref } from "../../lib/prefs";
import { onTerminalFontChange } from "../font";
import { onFacesArrived } from "../font/arrivals";
import {
  createAppearance,
  liveSearchDecorations,
  type AppearanceDebugState,
  type SearchDecorations,
} from "./apply";
import {
  chooseMode,
  chooseTheme,
  modeOf,
  themeInUse,
  withKnownPair,
  type AppearanceMode,
  type ThemeChoice,
} from "./choice";
import { createOwnThemes, isOwnTheme, ownTheme, OWN_THEMES_MAX, storedOwnThemes, themeNameOf } from "./ownThemes";
import type { TerminalPalette } from "./palette";
import { readThemeBytes } from "./readThemeFile";
import { BUILT_IN_THEMES } from "./themes";
import type { ResolvedTheme, TerminalThemeDef } from "./types";

export { THEME_STYLE_ID } from "./apply";
export type { AppearanceMode } from "./choice";
export type { AppearanceDebugState, SearchDecorations } from "./apply";
export type { TerminalPalette } from "./palette";
export { TERM_VAR_NAMES } from "./types";
export type {
  Hex,
  ResolvedTheme,
  SearchColors,
  TermDerivedVar,
  TermVarName,
  TerminalThemeDef,
} from "./types";

/**
 * Whether macOS is dark. A web view answers with the appearance of its window,
 * which is the system's as long as the app has not set one of its own
 * (lib/windowFrame.ts).
 */
const systemDark =
  typeof matchMedia === "function" ? matchMedia("(prefers-color-scheme: dark)") : undefined;
// Dark where nothing can be asked, as the app has always been.
const systemIsDark = () => systemDark?.matches ?? true;

const CHOICE = [
  "followSystemTheme",
  "terminalTheme",
  "terminalThemeDark",
  "terminalThemeLight",
] as const satisfies readonly (keyof ThemeChoice)[];

const readOwnThemes = createOwnThemes();
let offered: { own: readonly TerminalThemeDef[]; all: readonly TerminalThemeDef[] } = {
  own: [],
  all: BUILT_IN_THEMES,
};

/** The app's themes and the user's own, in the order to list them. The same array while neither changes. */
function allThemes(): readonly TerminalThemeDef[] {
  const own = readOwnThemes(getPref("ownThemes"));
  if (own !== offered.own) offered = { own, all: [...BUILT_IN_THEMES, ...own] };
  return offered.all;
}

const storedChoice = (): ThemeChoice =>
  withKnownPair(
    {
      followSystemTheme: getPref("followSystemTheme"),
      terminalTheme: getPref("terminalTheme"),
      terminalThemeDark: getPref("terminalThemeDark"),
      terminalThemeLight: getPref("terminalThemeLight"),
    },
    allThemes(),
  );

const appearance = createAppearance({
  get themes() {
    return allThemes();
  },
  themeId: () => themeInUse(storedChoice(), systemIsDark()),
  contrast: () => getPref("contrast"),
  document: () => (typeof document === "undefined" ? undefined : document),
});

// The choice changed, in this window or in another one.
subscribePref([...CHOICE, "ownThemes"], () => appearance.refresh());
// macOS went from light to dark, or back.
systemDark?.addEventListener?.("change", () => appearance.refresh());
subscribePref("contrast", () => appearance.refresh());
onTerminalFontChange(() => appearance.refresh());

if (typeof document !== "undefined" && document.fonts) {
  onFacesArrived(document.fonts, () => appearance.remeasure());
}

const findColours = liveSearchDecorations(() => appearance.currentTheme());

// The document carries the theme from the moment this module is loaded, which
// is before the first frame: chrome that reads `--term-*` never sees them
// undefined, whether or not a terminal exists yet. Without a document (unit
// tests) this does nothing.
appearance.applyToDocument();

function store(change: Partial<ThemeChoice>): void {
  // What is in use goes last: the pair is settled by the time it is drawn.
  for (const name of ["terminalThemeDark", "terminalThemeLight", "terminalTheme"] as const) {
    const id = change[name];
    if (id !== undefined) setPref(name, id);
  }
  if (change.followSystemTheme !== undefined) setPref("followSystemTheme", change.followSystemTheme);
}

/** Whether the app is light, dark, or as the system has it. */
export function appearanceMode(): AppearanceMode {
  return modeOf(storedChoice(), appearance.currentTheme().def.appearance);
}

/** Make the whole app light, dark, or as the system has it, each with the theme last chosen for it. */
export function setAppearanceMode(mode: AppearanceMode): void {
  store(chooseMode(storedChoice(), appearance.currentTheme().def, mode));
}

/** The themes of the pair: what the app looks like while it is light, and while it is dark. */
export function themePair(): { readonly light: string; readonly dark: string } {
  const { def } = appearance.currentTheme();
  const { terminalThemeLight, terminalThemeDark } = storedChoice();
  // The one in use is shown as chosen also when it is not the stored one.
  return {
    light: def.appearance === "light" ? def.id : terminalThemeLight,
    dark: def.appearance === "dark" ? def.id : terminalThemeDark,
  };
}

/** Choose a theme: for its side of the pair, and for now unless the system decides. */
export function setTheme(def: TerminalThemeDef): void {
  store(chooseTheme(storedChoice(), def));
}

/** What became of a theme file. */
export type AddedTheme =
  | {
      readonly ok: true;
      readonly def: TerminalThemeDef;
      /** A theme of that name was there, and this one has its place. */
      readonly replaced: boolean;
      /** It is what the app looks like from now on; a theme for the other side waits there. */
      readonly inUse: boolean;
      /** What was left out of the file or changed, each a sentence. */
      readonly notes: readonly string[];
    }
  | { readonly ok: false; readonly reason: string };

/**
 * Add the theme in a file, under the name of the file, and choose it for its
 * side. A theme for the other side than the one the app is on does not turn
 * the app over.
 */
export function addThemeFile(fileName: string, bytes: ArrayBuffer | Uint8Array): AddedTheme {
  const read = readThemeBytes(bytes);
  if (!read.ok) return read;
  const def = ownTheme(themeNameOf(fileName), read.colours);
  const own = readOwnThemes(getPref("ownThemes"));
  const at = own.findIndex(({ id }) => id === def.id);
  if (at === -1 && own.length >= OWN_THEMES_MAX) {
    return {
      ok: false,
      reason: `There are ${OWN_THEMES_MAX} themes of yours already. Remove one to add another.`,
    };
  }
  setPref("ownThemes", storedOwnThemes(at === -1 ? [...own, def] : own.map((each, index) => (index === at ? def : each))));
  const choice = storedChoice();
  if (choice.followSystemTheme || def.appearance === appearance.currentTheme().def.appearance) {
    setTheme(def);
  } else {
    store({ [def.appearance === "light" ? "terminalThemeLight" : "terminalThemeDark"]: def.id });
  }
  const inUse = appearance.currentTheme().def.id === def.id;
  return { ok: true, def, replaced: at !== -1, inUse, notes: read.notes };
}

/** Whether a theme came from a file, and can be removed. */
export { isOwnTheme };

/** Remove a theme that came from a file. Where it was chosen, the app's own takes its place. */
export function removeOwnTheme(id: string): void {
  const own = readOwnThemes(getPref("ownThemes"));
  const gone = own.find((def) => def.id === id);
  if (!gone) return;
  // The choice goes first: without its theme it would fall back to a dark one.
  const standard = PREFS[gone.appearance === "light" ? "terminalThemeLight" : "terminalThemeDark"].def;
  const change: { -readonly [K in keyof ThemeChoice]?: ThemeChoice[K] } = {};
  for (const name of ["terminalThemeDark", "terminalThemeLight", "terminalTheme"] as const) {
    if (getPref(name) === id) change[name] = standard;
  }
  store(change);
  setPref("ownThemes", storedOwnThemes(own.filter((def) => def !== gone)));
}

/** Every theme there is to choose, the app's first, in the order to list them. */
export function listThemes(): readonly TerminalThemeDef[] {
  return appearance.listThemes();
}

/** The theme in use, resolved: its xterm theme, custom properties and find colours. */
export function currentTheme(): ResolvedTheme {
  return appearance.currentTheme();
}

/**
 * The value for a terminal's `theme` option. The same object for as long as
 * the theme stays the same.
 */
export function currentXtermTheme(): ITheme {
  return appearance.currentTheme().xterm;
}

/**
 * The colours in use as plain data, for an engine that is not xterm: the
 * theme's, and how the contrast preference wants text held to them. The same
 * object for as long as neither changes.
 */
export function currentPalette(): TerminalPalette {
  return appearance.currentPalette();
}

/** Call `listener` after the palette has changed; returns the way to stop. */
export function onPaletteChange(listener: (palette: TerminalPalette) => void): () => void {
  return appearance.onPaletteChange(listener);
}

/**
 * The colours of find matches, in the shape the search addon takes. Matches
 * that are on screen follow when the theme changes.
 */
export function searchDecorations(): SearchDecorations {
  return findColours;
}

/** Write the theme into the document again. Done at load; harmless to repeat. */
export function applyAppearanceToDocument(): void {
  appearance.applyToDocument();
}

/**
 * Keep `terminal` on the theme in use, now and whenever the choice changes,
 * its text in colours that can be read on what is behind it, its right-to-left
 * text between the lines drawn around it, and its columns straight from row to row. Call it once the terminal is open; call the
 * returned function when the terminal is disposed. Attaching the same terminal
 * again is harmless.
 */
export function attachTerminalAppearance(terminal: Terminal): () => void {
  return appearance.attach(terminal);
}

/** Bring the document and every attached terminal to the theme in use. */
export function refreshTerminalAppearance(): void {
  appearance.refresh();
}

/** Call `listener` after the theme in use has changed; returns the way to stop. */
export function onAppearanceChange(listener: (theme: ResolvedTheme) => void): () => void {
  return appearance.onChange(listener);
}

/** For the dev bridge: what this window's appearance is right now. */
export function appearanceDebugState(): AppearanceDebugState {
  return appearance.debugState();
}
