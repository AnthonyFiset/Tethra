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
 * Width of the bar cursor the grid draws, in CSS pixels. The terminal is
 * created without a `cursorWidth` option, so this is xterm's default; a caret
 * drawn beside the grid reads it from `--term-cursor-width` to match.
 */
const CURSOR_BAR_WIDTH = 1;

/** Text on a surface needs this contrast; a shape or a status colour needs less. */
const TEXT_CONTRAST = 4.5;
const SHAPE_CONTRAST = 3;

/**
 * Opacity of the veil over the panes of a split that do not take the keys. It
 * has to tell the panes apart and no more: what runs in the others is still
 * read, and a veil three times as strong takes grey text below 4.5:1.
 */
const PANE_VEIL = 0.06;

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
    matchBorder: mix(yellow, bg, 0.6),
    active: mix(yellow, bg, share),
    activeBorder: yellow,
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
  vars["--term-cursor"] = def.cursor;
  vars["--term-cursor-accent"] = def.cursorAccent ?? bg;
  def.ansi.forEach((colour, index) => {
    vars[`--term-ansi-${index}` as TermVarName] = colour;
  });

  // Chrome drawn on the terminal's background: text, surfaces and lines are
  // the text colour thinned towards the background.
  derived("--term-fg-muted", () => ensureContrast(bg, mix(fg, bg, 0.72), TEXT_CONTRAST));
  derived("--term-fg-subtle", () => ensureContrast(bg, mix(fg, bg, 0.55), TEXT_CONTRAST));
  derived("--term-surface", () => mix(fg, bg, 0.05));
  derived("--term-surface-hover", () => mix(fg, bg, 0.09));
  derived("--term-line", () => mix(fg, bg, 0.14));
  derived("--term-line-strong", () => mix(fg, bg, 0.24));

  const accent = derived("--term-accent", () =>
    ensureContrast(bg, def.accent ?? def.ansi[4], SHAPE_CONTRAST),
  );
  derived("--term-accent-fg", () =>
    contrastRatio(bg, accent) >= contrastRatio(fg, accent) ? bg : fg,
  );
  derived("--term-accent-soft", () => ensureContrast(bg, mix(accent, fg, 0.5), TEXT_CONTRAST));
  derived("--term-success", () => ensureContrast(bg, def.ansi[2], SHAPE_CONTRAST));
  const danger = derived("--term-danger", () => ensureContrast(bg, def.ansi[1], SHAPE_CONTRAST));
  derived("--term-warning", () => ensureContrast(bg, def.ansi[3], SHAPE_CONTRAST));
  const selectionInactive = derived("--term-selection-inactive", () => mix(def.selection, bg, 0.55));

  // Command blocks. Fills are opaque so they can sit over scrolling text. A
  // failed block is marked by its edge alone: it has no fill.
  derived("--term-block-active-bg", () => mix(accent, bg, 0.07));
  derived("--term-block-active-edge", () => accent);
  derived("--term-block-active-outline", () => mix(accent, bg, 0.5));
  derived("--term-block-hover-bg", () => mix(fg, bg, 0.04));
  derived("--term-block-divider", () => mix(fg, bg, 0.1));
  derived("--term-block-fail-edge", () => danger);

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
    cursor: def.cursor,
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
  });
  resolved.set(def, result);
  return result;
}
