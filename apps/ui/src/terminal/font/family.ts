// Font names as CSS takes them, and the lists a terminal's text is set in.
// Pure text work: nothing here asks a browser.
import { DEFAULTS, plainFontName } from "../../lib/prefs";

/** The font that comes with the app, by the name its faces are declared under. */
export const BUNDLED_FAMILY = DEFAULTS.fontFamily;

/** What people call it. Variable and static files of one font have different names. */
export const BUNDLED_NAME = "JetBrains Mono";

/** The generated font of lines, blocks and separators (scripts/gen-blocks-font.py). */
const GLYPHS = "Tethra Blocks";

/**
 * The signs that prompt themes and file lists draw with characters no standard
 * gives a meaning to. It is whichever font for them is installed (styles.css),
 * holds those characters alone, and none where there is no such font.
 */
const ICONS = "Tethra Icons";

/**
 * The fixed-width font of macOS itself. A page cannot use it by this name,
 * only as the keyword ui-monospace.
 */
export const SYSTEM_MONO = "SF Mono";

/** The name to show for a family. */
export const familyName = (family: string): string =>
  family === BUNDLED_FAMILY ? BUNDLED_NAME : family;

/**
 * A family name as a CSS string. Names come from storage and from a text
 * field and may hold anything, so what could end the string is taken out.
 */
export function quoteFamily(family: string): string {
  return `"${plainFontName(family)}"`;
}

/**
 * The font list for text in the terminal's face: the chosen family, the one
 * for symbols it lacks, and the app's own behind them, so that a name that
 * means nothing still leaves the terminal its font. Icons stand behind those,
 * and before the fonts of the system: Menlo has two old ligatures in their
 * place.
 */
export function textFamilies(family: string, fallback = ""): string {
  const names = [family, fallback, BUNDLED_FAMILY, BUNDLED_NAME].map(quoteFamily);
  const list = [...new Set(names)].filter((name) => name !== '""');
  if (family === SYSTEM_MONO) list.splice(1, 0, "ui-monospace");
  return [...new Set([...list, quoteFamily(ICONS), "ui-monospace", "Menlo", "monospace"])].join(", ");
}

/**
 * The font list of the grid, and of nothing else: the same, led by the glyph
 * font, so that lines and blocks join at every cell edge whatever font is
 * chosen, and so that a row is as tall with one as with another. The grid cuts
 * off what that font draws past a row; in any other text it would cover the
 * lines above and below.
 */
export function gridFamilies(family: string, fallback = ""): string {
  return `${quoteFamily(GLYPHS)}, ${textFamilies(family, fallback)}`;
}
