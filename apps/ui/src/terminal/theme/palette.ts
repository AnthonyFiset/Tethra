// The colours of a terminal as plain data, for whatever draws one without
// xterm: the native engine, a preview. Nothing in it refers to xterm or to the
// document.
import type { ContrastPref } from "../../lib/prefs";
import { FULL_CONTRAST, NAMED_CONTRAST } from "./textColours";
import type { Hex, ResolvedTheme } from "./types";

/** Everything needed to draw a terminal in a theme. Every colour is opaque, "#rrggbb". */
export interface TerminalPalette {
  /** The theme's id and whether it is light on dark or dark on light. */
  readonly themeId: string;
  readonly appearance: "dark" | "light";
  readonly background: Hex;
  readonly foreground: Hex;
  readonly cursor: Hex;
  /** The character under a block cursor. */
  readonly cursorText: Hex;
  /** Behind selected text, with and without the keyboard. */
  readonly selection: Hex;
  readonly selectionInactive: Hex;
  /** Behind a find match, and behind the one the user is on. */
  readonly searchMatch: Hex;
  readonly searchActive: Hex;
  readonly scrollbarThumb: Hex;
  /** Sixteen colours: 0 to 7 normal, 8 to 15 bright. As fills they are used as they are. */
  readonly ansi: readonly Hex[];
  /**
   * The sixteen as text: a theme's own ink where an ANSI colour is meant as a
   * fill, the same colour otherwise.
   */
  readonly ansiText: readonly Hex[];
  /** The share of its colour dim text keeps on its background. */
  readonly dim: number;
  /** The contrast preference, and the ratio it asks for; 1 asks for nothing. */
  readonly contrast: ContrastPref;
  readonly minimumContrast: number;
}

const made = new WeakMap<ResolvedTheme, Map<ContrastPref, TerminalPalette>>();

/** The palette of a theme at a contrast preference. The same object for the same two. */
export function paletteOf(theme: ResolvedTheme, contrast: ContrastPref): TerminalPalette {
  const known = made.get(theme)?.get(contrast);
  if (known) return known;
  const { def, vars, search } = theme;
  const substitutes = contrast === "off" ? undefined : def.textSubstitutes;
  const palette: TerminalPalette = Object.freeze({
    themeId: def.id,
    appearance: def.appearance,
    background: def.background,
    foreground: def.foreground,
    cursor: vars["--term-cursor"] as Hex,
    cursorText: vars["--term-cursor-accent"] as Hex,
    selection: def.selection,
    selectionInactive: vars["--term-selection-inactive"] as Hex,
    searchMatch: search.match,
    searchActive: search.active,
    scrollbarThumb: vars["--term-scrollbar-thumb"] as Hex,
    ansi: Object.freeze([...def.ansi]),
    ansiText: Object.freeze(def.ansi.map((colour, index) => substitutes?.[index] ?? colour)),
    dim: theme.dim,
    contrast,
    minimumContrast: contrast === "off" ? 1 : contrast === "all" ? FULL_CONTRAST : NAMED_CONTRAST,
  });
  const ofTheme = made.get(theme) ?? new Map<ContrastPref, TerminalPalette>();
  made.set(theme, ofTheme.set(contrast, palette));
  return palette;
}
