// Terminal themes: what the rest of the app uses.
//
// A theme is plain data (themes/), resolved once into everything drawn from
// it (resolve.ts). This module holds the one appearance of this window: the
// theme the stored choice selects, written into the document as `--term-*`
// custom properties and kept on every attached terminal.
import type { ITheme, Terminal } from "@xterm/xterm";

import { getPref, setPref, subscribePref } from "../../lib/prefs";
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
  type AppearanceMode,
  type ThemeChoice,
} from "./choice";
import type { TerminalPalette } from "./palette";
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

const storedChoice = (): ThemeChoice => ({
  followSystemTheme: getPref("followSystemTheme"),
  terminalTheme: getPref("terminalTheme"),
  terminalThemeDark: getPref("terminalThemeDark"),
  terminalThemeLight: getPref("terminalThemeLight"),
});

const appearance = createAppearance({
  themes: BUILT_IN_THEMES,
  themeId: () => themeInUse(storedChoice(), systemIsDark()),
  contrast: () => getPref("contrast"),
  document: () => (typeof document === "undefined" ? undefined : document),
});

// The choice changed, in this window or in another one.
subscribePref(CHOICE, () => appearance.refresh());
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
  // The one in use is shown as chosen also when the stored id names no theme.
  const known = (id: string, side: "light" | "dark") =>
    BUILT_IN_THEMES.find((theme) => theme.id === id && theme.appearance === side)?.id ??
    BUILT_IN_THEMES.find((theme) => theme.appearance === side)?.id ??
    def.id;
  return {
    light: def.appearance === "light" ? def.id : known(terminalThemeLight, "light"),
    dark: def.appearance === "dark" ? def.id : known(terminalThemeDark, "dark"),
  };
}

/** Choose a theme: for its side of the pair, and for now unless the system decides. */
export function setTheme(def: TerminalThemeDef): void {
  store(chooseTheme(storedChoice(), def));
}

/** Every theme the app ships, in the order to list them. */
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
