// The data model of terminal themes: what a theme states, and what the app
// works out from it. Types and name lists only, so anything may import it.
import type { ITheme } from "@xterm/xterm";

/** An opaque sRGB colour written "#rrggbb" in lower case. */
export type Hex = `#${string}`;

/** Variables that repeat a colour the theme states itself. */
const STATED_VARS = [
  "--term-bg",
  "--term-fg",
  "--term-selection",
  "--term-cursor",
  "--term-cursor-accent",
  // The sixteen ANSI colours: 0 to 7 normal, 8 to 15 bright.
  "--term-ansi-0",
  "--term-ansi-1",
  "--term-ansi-2",
  "--term-ansi-3",
  "--term-ansi-4",
  "--term-ansi-5",
  "--term-ansi-6",
  "--term-ansi-7",
  "--term-ansi-8",
  "--term-ansi-9",
  "--term-ansi-10",
  "--term-ansi-11",
  "--term-ansi-12",
  "--term-ansi-13",
  "--term-ansi-14",
  "--term-ansi-15",
] as const;

/**
 * Colours worked out from the theme's own (resolve.ts says how). A theme may
 * state any of them outright in `ui`.
 */
export const TERM_DERIVED_VARS = [
  // Text, surfaces and lines of chrome drawn on the terminal's background.
  "--term-fg-muted",
  "--term-fg-subtle",
  "--term-surface",
  "--term-surface-hover",
  "--term-line",
  "--term-line-strong",
  "--term-accent",
  "--term-accent-fg",
  "--term-accent-soft",
  "--term-success",
  "--term-danger",
  "--term-warning",
  "--term-selection-inactive",
  // Command blocks.
  "--term-block-active-bg",
  "--term-block-active-edge",
  "--term-block-active-outline",
  "--term-block-hover-bg",
  "--term-block-divider",
  "--term-block-fail-edge",
  "--term-block-fail-bg",
  // Panes.
  "--term-focus-ring",
  "--term-scrollbar-thumb",
  "--term-scrollbar-thumb-hover",
  "--term-scrollbar-thumb-active",
  // Find matches.
  "--term-search-match",
  "--term-search-match-border",
  "--term-search-active",
  "--term-search-active-border",
] as const;

/** Variables that are not an opaque colour: a length, and a colour with alpha. */
const MEASURE_VARS = ["--term-cursor-width", "--term-pane-inactive-veil"] as const;

/**
 * The custom properties a theme publishes on the document's root element, in
 * the order they are written. They are there for chrome drawn on or beside
 * the terminal (block headers, the input panel, the split focus ring) to
 * read, in place of colours of its own.
 */
export const TERM_VAR_NAMES = [...STATED_VARS, ...TERM_DERIVED_VARS, ...MEASURE_VARS] as const;

export type TermVarName = (typeof TERM_VAR_NAMES)[number];
export type TermDerivedVar = (typeof TERM_DERIVED_VARS)[number];
export type TermMeasureVar = (typeof MEASURE_VARS)[number];

export interface TerminalThemeDef {
  /** Kebab-case and stable: it is the value the theme preference stores. */
  readonly id: string;
  /** The name shown to the user. */
  readonly name: string;
  /** Whether the theme is light text on dark or dark text on light. */
  readonly appearance: "dark" | "light";
  /** Who drew the palette, and the licence it is used under. */
  readonly source: { readonly author: string; readonly licence: string; readonly url?: string };
  readonly background: Hex;
  readonly foreground: Hex;
  readonly cursor: Hex;
  /** The colour of the character under a block cursor. Default: the background. */
  readonly cursorAccent?: Hex;
  /** Selection background while the terminal has focus. */
  readonly selection: Hex;
  /** The sixteen ANSI colours: 0 to 7 normal, 8 to 15 bright. */
  readonly ansi: readonly Hex[];
  /** The colour of focus and of the active block. Default: ANSI blue. */
  readonly accent?: Hex;
  /**
   * The colour to write text in that asks for an ANSI colour, by index, where
   * the colour itself is a fill: black on a dark theme, white on a light one.
   */
  readonly textSubstitutes?: Readonly<Partial<Record<number, Hex>>>;
  /**
   * The share of its colour that dim text keeps on its background. Default:
   * half on a dark theme, a little more on a light one, where the same share
   * looks fainter.
   */
  readonly dim?: number;
  /**
   * Derived colours the theme states instead of leaving them to be worked
   * out. Tethra's own themes use it to stay on the app's design tokens.
   */
  readonly ui?: Readonly<Partial<Record<TermDerivedVar, Hex>>>;
}

/** The colours of find matches: every match, and the one the user is on. */
export interface SearchColors {
  readonly match: Hex;
  readonly matchBorder: Hex;
  readonly active: Hex;
  readonly activeBorder: Hex;
}

/** Everything the app draws from a theme, worked out once per theme. */
export interface ResolvedTheme {
  readonly def: TerminalThemeDef;
  /**
   * The value for `terminal.options.theme`. One object per theme: assigning it
   * to a terminal that already has it is not a change, and repaints nothing.
   */
  readonly xterm: ITheme;
  /** The value of every custom property the theme publishes. */
  readonly vars: Readonly<Record<TermVarName, string>>;
  /** The text of the document's theme style element. */
  readonly css: string;
  readonly search: SearchColors;
  /** The share of its colour that dim text keeps. */
  readonly dim: number;
}
