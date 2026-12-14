// The rules a theme must meet before anything is drawn with it. Pure: no DOM
// access, so every theme can be checked under Node.
import { contrastRatio, isHex, luminance } from "./color";
import { TERM_DERIVED_VARS, type TerminalThemeDef } from "./types";

// The same shape the theme preference accepts, so every id can be stored.
const THEME_ID = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const THEME_ID_MAX = 64;

/** Default text below this contrast on its own background is not a usable theme. */
const MIN_TEXT_CONTRAST = 4.0;

/** What is wrong with one theme; empty when it can be used. */
export function themeProblems(def: TerminalThemeDef): string[] {
  const problems: string[] = [];
  const colour = (what: string, value: unknown) => {
    if (!isHex(value)) problems.push(`${what} is ${JSON.stringify(value)}, not "#rrggbb" in lower case`);
  };

  if (typeof def.id !== "string" || def.id.length > THEME_ID_MAX || !THEME_ID.test(def.id)) {
    problems.push(`id ${JSON.stringify(def.id)} is not kebab-case of at most ${THEME_ID_MAX} characters`);
  }
  if (typeof def.name !== "string" || def.name.trim() === "") problems.push("name is empty");
  if (def.appearance !== "dark" && def.appearance !== "light") {
    problems.push(`appearance is ${JSON.stringify(def.appearance)}, not "dark" or "light"`);
  }
  if (!def.source || !def.source.author || !def.source.licence) {
    problems.push("source needs an author and a licence");
  }

  colour("background", def.background);
  colour("foreground", def.foreground);
  colour("cursor", def.cursor);
  if (def.cursorAccent !== undefined) colour("cursorAccent", def.cursorAccent);
  colour("selection", def.selection);
  if (def.accent !== undefined) colour("accent", def.accent);

  const ansi: readonly unknown[] = Array.isArray(def.ansi) ? def.ansi : [];
  if (ansi.length !== 16) problems.push(`ansi has ${ansi.length} colours, not 16`);
  ansi.forEach((value, index) => colour(`ansi[${index}]`, value));

  for (const [index, value] of Object.entries(def.textSubstitutes ?? {})) {
    if (!/^(?:[0-9]|1[0-5])$/.test(index)) {
      problems.push(`textSubstitutes has ${index}, which is not an ANSI colour`);
    }
    colour(`textSubstitutes[${index}]`, value);
  }
  if (def.dim !== undefined && !(def.dim > 0 && def.dim < 1)) {
    problems.push(`dim is ${JSON.stringify(def.dim)}, not a share between 0 and 1`);
  }

  for (const [name, value] of Object.entries(def.ui ?? {})) {
    if (!(TERM_DERIVED_VARS as readonly string[]).includes(name)) {
      problems.push(`ui states ${name}, which is not a derived theme variable`);
    }
    colour(`ui["${name}"]`, value);
  }

  if (isHex(def.background) && isHex(def.foreground)) {
    const ratio = contrastRatio(def.foreground, def.background);
    if (ratio < MIN_TEXT_CONTRAST) {
      problems.push(
        `text on background has contrast ${ratio.toFixed(2)}, below ${MIN_TEXT_CONTRAST.toFixed(1)}`,
      );
    }
    const drawnDark = luminance(def.background) < luminance(def.foreground);
    if (def.appearance === "dark" && !drawnDark) {
      problems.push('appearance is "dark" but the background is lighter than the text');
    }
    if (def.appearance === "light" && drawnDark) {
      problems.push('appearance is "light" but the background is darker than the text');
    }
  }
  return problems;
}

/** What is wrong with a set of themes, each problem led by its theme's id. */
export function themeSetProblems(themes: readonly TerminalThemeDef[]): string[] {
  const problems: string[] = [];
  if (themes.length === 0) problems.push("there is no theme");
  const seen = new Set<string>();
  for (const def of themes) {
    if (seen.has(def.id)) problems.push(`${def.id}: the id is used twice`);
    seen.add(def.id);
    for (const problem of themeProblems(def)) problems.push(`${def.id}: ${problem}`);
  }
  return problems;
}
