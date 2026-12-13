// Works out everything the app draws from a theme: the xterm theme, the
// custom properties and the find colours. Pure: no DOM and no preferences, so
// the same theme always gives the same result, under Node as in the app.
import type { ITheme } from "@xterm/xterm";

import { contrastRatio, ensureContrast, mix, withAlpha } from "./color";
import {
  TERM_VAR_NAMES,
  type Hex,
  type ResolvedTheme,
  type SearchColors,
  type TermDerivedVar,
  type TermVarName,
  type TerminalThemeDef,
} from "./types";
import { themeProblems } from "./validate";

/**
 * Width of the bar cursor, in CSS pixels: what xterm is told (apply.ts) and
 * what the native engine draws. A caret drawn beside the grid reads it from
 * `--term-cursor-width`. It lies on the cell and takes no room from it.
 */
export const CURSOR_BAR_WIDTH = 2;

/** Text needs this contrast with what it is on; a shape needs less. */
const TEXT_CONTRAST = 4.5;
const SHAPE_CONTRAST = 3;

/**
 * Opacity of the veil over the panes of a split that do not take the keys. It
 * has to tell the panes apart and no more: what runs in the others is still
 * read, and a veil three times as strong takes grey text below 4.5:1.
 */
const PANE_VEIL = 0.06;

/**
 * The share dim text keeps of its colour. With these, default text in Tethra
 * Dark and Tethra Light has the same contrast when it is dim, 4.7:1.
 */
const DIM_SHARE = { dark: 0.5, light: 0.62 } as const;

/** An inactive selection that differs less than this from the background cannot be seen. */
const SELECTION_CONTRAST = 1.15;

/** xterm's name for each ANSI colour, by index. */
const ANSI_KEYS = [
  "black",
  "red",
  "green",
  "yellow",
  "blue",
  "magenta",
  "cyan",
  "white",
  "brightBlack",
  "brightRed",
  "brightGreen",
  "brightYellow",
  "brightBlue",
  "brightMagenta",
  "brightCyan",
  "brightWhite",
] as const satisfies readonly (keyof ITheme)[];

const resolved = new WeakMap<TerminalThemeDef, ResolvedTheme>();

/** `colour`, with at least `ratio` contrast to every one of `backs`. */
function readableOn(backs: readonly Hex[], colour: Hex, ratio: number): Hex {
  return backs.reduce((moved, back) => ensureContrast(back, moved, ratio), colour);
}

/**
 * The text colour at `share` over the background, thinner where text would
 * lose too much on it: text keeps 4.5:1, or nearly all the contrast it has on
 * the background where a theme has less.
 */
function surface(def: TerminalThemeDef, share: number): Hex {
  const { foreground: fg, background: bg } = def;
  const least = Math.min(TEXT_CONTRAST, 0.95 * contrastRatio(fg, bg));
  let thinned = share;
  while (thinned > 0.01 && contrastRatio(fg, mix(fg, bg, thinned)) < least) thinned -= 0.01;
  return mix(fg, bg, Math.max(thinned, 0.01));
}

/** The share of its contrast that text keeps on the ground of a failed command. */
export const FAIL_CONTRAST_SHARE = 0.95;

/**
 * The ground under a failed command: the background, gone red. Every colour a
 * program can print stands on it, so it gets its hue and hardly any of red's
 * lightness: once mixed it is moved back, to black in a dark theme and to white
 * in a light one, until text has as good as the contrast it had.
 */
function failGround(danger: Hex, { background: bg, appearance }: TerminalThemeDef): Hex {
  const end: Hex = appearance === "dark" ? "#000000" : "#ffffff";
  const text: Hex = appearance === "dark" ? "#ffffff" : "#000000";
  const least = FAIL_CONTRAST_SHARE * contrastRatio(text, bg);
  for (let share = 0.16; share > 0.01; share -= 0.01) {
    const red = mix(danger, bg, share);
    for (let back = 0; back < 0.6; back += 0.02) {
      const ground = mix(end, red, back);
      if (contrastRatio(text, ground) >= least) return ground;
    }
  }
  return bg;
}

/**
 * Find colours come from the theme's yellow, so a match never looks like the
 * selection, and are bounded so default text stays readable on the active
 * match: the fill starts at half yellow and is thinned towards the background
 * until text has 4.5:1 on it (or 85% of the theme's own text contrast, where
 * the theme has less). Both borders are always drawn, because on a theme whose
 * yellow is close to its background the fill alone hardly shows.
 */
function searchColors(def: TerminalThemeDef): SearchColors {
  const { foreground: fg, background: bg } = def;
  const yellow = def.ansi[3];
  const target = Math.min(TEXT_CONTRAST, 0.85 * contrastRatio(fg, bg));
  let share = 0.5;
  while (share > 0.12 && contrastRatio(fg, mix(yellow, bg, share)) < target) share -= 0.02;
  return {
    match: mix(yellow, bg, share * 0.55),
    matchBorder: ensureContrast(bg, mix(yellow, bg, 0.6), SHAPE_CONTRAST),
    active: mix(yellow, bg, share),
    activeBorder: ensureContrast(bg, yellow, SHAPE_CONTRAST),
  };
}

/** The text of the document's theme style element. */
function styleText(vars: Readonly<Record<TermVarName, string>>): string {
  const lines = TERM_VAR_NAMES.map((name) => `  ${name}: ${vars[name]};`);
  // Rules written before themes existed read the terminal's background under
  // this name.
  lines.push("  --terminal-bg: var(--term-bg);");
  return `:root {\n${lines.join("\n")}\n}\n`;
}

/**
 * Everything the app draws from `def`. The result is worked out once per
 * theme object and shared: ask again and the same objects come back.
 *
 * Throws for a theme that breaks a rule of validate.ts, so nothing is ever
 * drawn, or written into a stylesheet, from a value that is not a colour.
 */
export function resolveTheme(def: TerminalThemeDef): ResolvedTheme {
  const known = resolved.get(def);
  if (known) return known;

  const problems = themeProblems(def);
  if (problems.length > 0) {
    throw new Error(`terminal theme ${JSON.stringify(def.id)}: ${problems.join("; ")}`);
  }

  const bg = def.background;
  const fg = def.foreground;
  const vars = {} as Record<TermVarName, string>;
  /** A derived colour: what the theme states for it, or else what `workOut` gives. */
  const derived = (name: TermDerivedVar, workOut: () => Hex): Hex => {
    const value = def.ui?.[name] ?? workOut();
    vars[name] = value;
    return value;
  };

  vars["--term-bg"] = bg;
  vars["--term-fg"] = fg;
  vars["--term-selection"] = def.selection;
  def.ansi.forEach((colour, index) => {
    vars[`--term-ansi-${index}` as TermVarName] = colour;
  });

  // Chrome drawn on the terminal's background. Surfaces and lines are the text
  // colour thinned towards the background, and what is written on them can be
  // read on every one.
  const accentAsked = def.ui?.["--term-accent"] ?? def.accent ?? def.ansi[4];
  const surfaces = [
    bg,
    derived("--term-surface", () => surface(def, 0.05)),
    derived("--term-surface-hover", () => surface(def, 0.09)),
    // Fills of command blocks, opaque so they can sit over scrolling text.
    derived("--term-block-hover-bg", () => surface(def, 0.04)),
    derived("--term-block-active-bg", () => {
      const tinted = mix(accentAsked, bg, 0.07);
      const least = Math.min(TEXT_CONTRAST, 0.95 * contrastRatio(fg, bg));
      return contrastRatio(fg, tinted) < least ? surface(def, 0.04) : tinted;
    }),
  ];
  derived("--term-fg-muted", () => readableOn(surfaces, mix(fg, bg, 0.72), TEXT_CONTRAST));
  derived("--term-fg-subtle", () => readableOn(surfaces, mix(fg, bg, 0.55), TEXT_CONTRAST));
  derived("--term-line", () => mix(fg, bg, 0.14));
  derived("--term-line-strong", () => mix(fg, bg, 0.24));

  const accent = derived("--term-accent", () =>
    readableOn(surfaces, accentAsked, SHAPE_CONTRAST),
  );
  derived("--term-accent-fg", () =>
    ensureContrast(
      accent,
      contrastRatio(bg, accent) >= contrastRatio(fg, accent) ? bg : fg,
      TEXT_CONTRAST,
    ),
  );
  derived("--term-accent-soft", () =>
    readableOn(surfaces, mix(accent, fg, 0.5), TEXT_CONTRAST),
  );
  // Status colours are dots and rails, which any surface can carry. On the
  // terminal's background they are words as well, or the other way round: a
  // fill with words in the background colour.
  const status = (index: number) =>
    readableOn(surfaces, ensureContrast(bg, def.ansi[index], TEXT_CONTRAST), SHAPE_CONTRAST);
  derived("--term-success", () => status(2));
  const danger = derived("--term-danger", () => status(1));
  derived("--term-warning", () => status(3));

  const selectionInactive = derived("--term-selection-inactive", () => {
    const thinned = mix(def.selection, bg, 0.55);
    return contrastRatio(thinned, bg) < SELECTION_CONTRAST ? def.selection : thinned;
  });

  // The cursor is the one mark nobody may lose sight of.
  const cursor = readableOn(surfaces, def.cursor, SHAPE_CONTRAST);
  vars["--term-cursor"] = cursor;
  vars["--term-cursor-accent"] =
    def.cursorAccent ?? (contrastRatio(bg, cursor) >= contrastRatio(fg, cursor) ? bg : fg);

  // Command blocks.
  derived("--term-block-active-edge", () => accent);
  derived("--term-block-active-outline", () => mix(accent, bg, 0.5));
  derived("--term-block-divider", () => mix(fg, bg, 0.1));
  derived("--term-block-fail-edge", () => danger);
  derived("--term-block-fail-bg", () => failGround(danger, def));

  // The accent itself. A focus line needs 3:1 against the background, and a
  // thinned accent loses it: at 55% Tethra Dark's has 2.5:1.
  derived("--term-focus-ring", () => accent);
  const thumb = derived("--term-scrollbar-thumb", () => mix(fg, bg, 0.22));
  const thumbHover = derived("--term-scrollbar-thumb-hover", () => mix(fg, bg, 0.34));
  const thumbActive = derived("--term-scrollbar-thumb-active", () => mix(fg, bg, 0.46));

  const found = searchColors(def);
  const search: SearchColors = {
    match: derived("--term-search-match", () => found.match),
    matchBorder: derived("--term-search-match-border", () => found.matchBorder),
    active: derived("--term-search-active", () => found.active),
    activeBorder: derived("--term-search-active-border", () => found.activeBorder),
  };

  vars["--term-cursor-width"] = `${CURSOR_BAR_WIDTH}px`;
  vars["--term-pane-inactive-veil"] = withAlpha(bg, PANE_VEIL);

  // No `selectionForeground`: it would flatten every colour inside a
  // selection to one.
  const xterm: ITheme = {
    background: bg,
    foreground: fg,
    cursor,
    cursorAccent: vars["--term-cursor-accent"],
    selectionBackground: def.selection,
    selectionInactiveBackground: selectionInactive,
    scrollbarSliderBackground: thumb,
    scrollbarSliderHoverBackground: thumbHover,
    scrollbarSliderActiveBackground: thumbActive,
  };
  ANSI_KEYS.forEach((key, index) => {
    xterm[key] = def.ansi[index];
  });

  const result: ResolvedTheme = Object.freeze({
    def,
    xterm: Object.freeze(xterm),
    vars: Object.freeze(vars),
    css: styleText(vars),
    search: Object.freeze(search),
    dim: def.dim ?? DIM_SHARE[def.appearance],
  });
  resolved.set(def, result);
  return result;
}
