// Which colour a character is drawn in, so that it can be read on what is
// behind it. Pure: worked out from the theme and the contrast preference, with
// no DOM access, so every pair a theme draws can be checked under Node.
//
// A palette names colours for both inks and fills. "Black" is right for the
// segment of a prompt and cannot be read as text on a dark background, and a
// program that asks for black text did not choose that. Making the palette's
// black a grey would break the fills, and xterm's own minimum contrast changes
// every colour a program picked. So by default only the sixteen named colours
// and the default text are moved, only as text, and only on the theme's own
// backgrounds and on the named colours. Two named colours are a pair nobody
// looked at: a theme gives each of them its place beside the background. White
// on red is what test runners print for a failure, and a light theme's "white"
// is dark. The text moves there, never the fill.
//
// Dim text is drawn as one opaque colour here. xterm thins it with opacity, and
// neighbouring lines and blocks overlap by a hair so that they join: where two
// translucent ones overlap, the join shows. xterm also leaves a dim 24-bit
// colour at full strength.
import type { ContrastPref } from "../../lib/prefs";
import { contrastRatio, ensureContrast, inkOnFill, mix, toHex } from "./color";
import type { Hex, ResolvedTheme } from "./types";

/** The least contrast of a named colour as text: enough to be read, and the palette stays itself. */
export const NAMED_CONTRAST = 3;

/** The least contrast of every colour when the preference is "all", and of default text on a highlight. */
export const FULL_CONTRAST = 4.5;

/**
 * The least contrast of dim text, unless the same text at full strength is
 * hard to read itself. It then keeps this share of that contrast, so that the
 * two can still be told apart.
 */
export const DIM_CONTRAST = 3;
export const DIM_CONTRAST_SHARE = 0.7;

/** `ink` of a character in the theme's default text colour; 0 to 15 are the ANSI colours. */
export const DEFAULT_INK = 16;

/**
 * `ink` of default text in reverse video: the theme's background as a text
 * colour. It counts as an ink on a named colour only, where most test runners
 * use it: they print a badge as reversed red or green.
 */
export const BACKGROUND_INK = 17;

/** The inks without a hue: black, white, their bright kin and the theme's own two. */
const NEUTRAL: ReadonlySet<number> = new Set([0, 7, 8, 15, DEFAULT_INK, BACKGROUND_INK]);

/** What is known about a character. Colours are 0xrrggbb. */
export interface Glyph {
  /** The colour it is in. */
  readonly colour: number;
  /** Which of the theme's inks that is; undefined for any other colour. */
  readonly ink: number | undefined;
  /** What it is drawn on. */
  readonly back: number;
  /** Which of the sixteen ANSI colours that is, where a program named one as the background. */
  readonly on?: number;
  readonly dim: boolean;
  /**
   * Whether it is a line, a block or a separator. Those are fills, not text:
   * beside a cell of the same colour they have to keep it.
   */
  readonly shape: boolean;
}

export interface TextColours {
  readonly theme: ResolvedTheme;
  readonly contrast: ContrastPref;
  /** The colour to draw `glyph` in. */
  colourOf(glyph: Glyph): Hex;
}

const hexOf = (rgb: number): Hex => toHex([(rgb >> 16) & 0xff, (rgb >> 8) & 0xff, rgb & 0xff]);

/** Colours worked out per ink before they are forgotten: a 24-bit gradient has no end. */
const REMEMBERED = 4096;

function workOut(theme: ResolvedTheme, contrast: ContrastPref, own: ReadonlySet<Hex>, glyph: Glyph): Hex {
  const { def } = theme;
  const { ink, dim, shape, on } = glyph;
  const asked = hexOf(glyph.colour);
  const back = hexOf(glyph.back);
  const paired = contrast === "named" && !shape && ink !== undefined && on !== undefined;
  const named = ink !== undefined && on === undefined && own.has(back);

  /** The contrast to hold the glyph to; undefined where its colour is its own affair. */
  let least: number | undefined;
  if (shape || contrast === "off") least = undefined;
  else if (contrast === "all") least = FULL_CONTRAST;
  // A colour on itself is text that is meant not to be seen.
  else if (paired) least = ink === on ? undefined : NAMED_CONTRAST;
  else if (!named) least = undefined;
  else if (ink !== DEFAULT_INK) least = NAMED_CONTRAST;
  // Default text is as the theme has it. On a highlight it keeps that
  // contrast, as far as text needs it.
  else least = Math.min(FULL_CONTRAST, contrastRatio(def.foreground, def.background));

  const drawn = (least !== undefined && named && def.textSubstitutes?.[ink]) || asked;
  let full = drawn;
  if (least !== undefined && paired) {
    // Black or white that has to move goes on until it stands out; a hue goes
    // no further than it must.
    full = inkOnFill(back, drawn, least, NEUTRAL.has(ink) ? FULL_CONTRAST : least);
  } else if (least !== undefined) full = ensureContrast(back, drawn, least);
  if (!dim) return full;

  const thinned = mix(full, back, theme.dim);
  if (least === undefined) return thinned;
  return ensureContrast(
    back,
    thinned,
    Math.min(DIM_CONTRAST, DIM_CONTRAST_SHARE * contrastRatio(full, back)),
  );
}

const made = new WeakMap<ResolvedTheme, Map<ContrastPref, TextColours>>();

/** The colours of text on `theme` at a contrast preference. The same object for the same two. */
export function textColours(theme: ResolvedTheme, contrast: ContrastPref): TextColours {
  const known = made.get(theme)?.get(contrast);
  if (known) return known;

  const own: ReadonlySet<Hex> = new Set([
    theme.def.background,
    theme.def.selection,
    theme.vars["--term-selection-inactive"] as Hex,
    theme.search.match,
    theme.search.active,
  ]);
  // Two colours make 48 bits, which a number holds exactly; what else counts
  // picks the map.
  const remembered: Array<Map<number, Hex> | undefined> = [];
  const colours: TextColours = {
    theme,
    contrast,
    colourOf(glyph) {
      const inks = ((glyph.ink ?? -1) + 1) * (DEFAULT_INK + 1) + ((glyph.on ?? -1) + 1);
      const kind = inks * 4 + (glyph.dim ? 2 : 0) + (glyph.shape ? 1 : 0);
      const pair = glyph.colour * 0x1000000 + glyph.back;
      const pairs = (remembered[kind] ??= new Map());
      let colour = pairs.get(pair);
      if (colour === undefined) {
        colour = workOut(theme, contrast, own, glyph);
        if (pairs.size >= REMEMBERED) pairs.clear();
        pairs.set(pair, colour);
      }
      return colour;
    },
  };
  const ofTheme = made.get(theme) ?? new Map<ContrastPref, TextColours>();
  made.set(theme, ofTheme.set(contrast, colours));
  return colours;
}
