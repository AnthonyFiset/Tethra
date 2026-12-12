// Light, dark, or as the system has it, and which theme that means. Pure: the
// stored choice and the state of the system are passed in.
import type { TerminalThemeDef } from "./types";

/** What the user chose for the whole app. */
export type AppearanceMode = "system" | "light" | "dark";

/** The stored choice. The names are those of the preferences. */
export interface ThemeChoice {
  readonly followSystemTheme: boolean;
  /** The theme while the system is not followed. */
  readonly terminalTheme: string;
  /** The pair: one theme for each side, kept through every change of mode. */
  readonly terminalThemeDark: string;
  readonly terminalThemeLight: string;
}

/** The id of the theme in use. */
export function themeInUse(choice: ThemeChoice, systemIsDark: boolean): string {
  if (!choice.followSystemTheme) return choice.terminalTheme;
  return systemIsDark ? choice.terminalThemeDark : choice.terminalThemeLight;
}

/** The mode a choice stands for, where `terminalTheme` is on the side `appearance`. */
export function modeOf(choice: ThemeChoice, appearance: "light" | "dark"): AppearanceMode {
  return choice.followSystemTheme ? "system" : appearance;
}

/**
 * `choice` with a pair that can be used. A stored id may name a theme this
 * version does not have; falling back to a dark one would leave the window
 * dark for someone who asked for light.
 */
export function withKnownPair(choice: ThemeChoice, themes: readonly TerminalThemeDef[]): ThemeChoice {
  const known = (id: string, side: "light" | "dark") => {
    const ofSide = themes.filter((theme) => theme.appearance === side);
    return (ofSide.find((theme) => theme.id === id) ?? ofSide[0])?.id ?? id;
  };
  return {
    ...choice,
    terminalThemeLight: known(choice.terminalThemeLight, "light"),
    terminalThemeDark: known(choice.terminalThemeDark, "dark"),
  };
}

const sideKey = (side: "light" | "dark") =>
  side === "light" ? ("terminalThemeLight" as const) : ("terminalThemeDark" as const);

/**
 * What to store to change to `mode`. `current` is the theme in use: one that
 * was chosen without the pair is taken into it, so that going to the system
 * and back does not lose it.
 */
export function chooseMode(
  choice: ThemeChoice,
  current: TerminalThemeDef,
  mode: AppearanceMode,
): Partial<ThemeChoice> {
  const pair = choice.followSystemTheme ? {} : { [sideKey(current.appearance)]: current.id };
  if (mode === "system") return { ...pair, followSystemTheme: true };
  const theme = { ...choice, ...pair }[sideKey(mode)];
  return { ...pair, terminalTheme: theme, followSystemTheme: false };
}

/**
 * What to store for a theme that was picked. While the system is followed it
 * takes its side of the pair; otherwise it is put to use as well.
 */
export function chooseTheme(choice: ThemeChoice, def: TerminalThemeDef): Partial<ThemeChoice> {
  const pair = { [sideKey(def.appearance)]: def.id };
  return choice.followSystemTheme ? pair : { ...pair, terminalTheme: def.id };
}
