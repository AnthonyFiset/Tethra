// The fonts to choose from for the terminal, and what to say to a name that is
// typed in. Pure: what is installed and how text is measured are passed in.
import { FONT_NAME_MAX, plainFontName } from "../../lib/prefs";
import { BUNDLED_FAMILY, BUNDLED_NAME, familyName, SYSTEM_MONO } from "./family";
import { hasSystemMono, isFixedWidth, isFontInstalled, type MeasureText } from "./installed";

export interface FontChoice {
  /** What is stored, and what CSS finds the font by. */
  readonly family: string;
  /** What it is called. */
  readonly label: string;
  /** The weights it has, as CSS counts them; undefined where nobody said. */
  readonly weights?: readonly number[];
  /** Whether it has italics of its own; undefined where nobody said. */
  readonly italic?: boolean;
}

/** A font as the system lists it. */
export interface ListedFont {
  readonly family: string;
  readonly weights: readonly number[];
  readonly italic: boolean;
}

/** Comes with the app, in every weight from 100 to 800. */
const BUNDLED: FontChoice = { family: BUNDLED_FAMILY, label: BUNDLED_NAME, italic: true };

/** Tried by name where the system does not list its fonts. */
const KNOWN = [
  "Andale Mono",
  "Cascadia Code",
  "Cascadia Mono",
  "Consolas",
  "Courier New",
  "DejaVu Sans Mono",
  "Fira Code",
  "Fira Mono",
  "Hack",
  "IBM Plex Mono",
  "Inconsolata",
  "Iosevka",
  "Liberation Mono",
  "Lucida Console",
  "Menlo",
  "Monaco",
  "MesloLGS NF",
  "PT Mono",
  "Roboto Mono",
  "SF Mono",
  "Source Code Pro",
  "Ubuntu Mono",
];

/**
 * The font of macOS itself, which no list of fonts has in it. Both engines
 * draw it: a page by the keyword textFamilies() adds, the native engine by
 * asking the system for its fixed-width font.
 */
const SYSTEM: FontChoice = { family: SYSTEM_MONO, label: SYSTEM_MONO };

/**
 * The app's own font first, then the others by name. A listed font is left
 * out when a page cannot draw its letters: some hold only signs, and some the
 * system keeps for itself.
 */
export function fontChoices(
  listed: readonly ListedFont[],
  measure: MeasureText | undefined,
): FontChoice[] {
  const has = (family: string) => measure !== undefined && isFontInstalled(family, measure);
  const others: FontChoice[] = listed.length
    ? listed.map(({ family, weights, italic }) => ({ family, label: family, weights, italic }))
    : KNOWN.map((family) => ({ family, label: family }));
  const there = others.filter(({ family }) => family !== BUNDLED_NAME && has(family));
  if (
    measure !== undefined &&
    hasSystemMono(measure) &&
    !there.some(({ family }) => family === SYSTEM_MONO)
  ) {
    const after = there.findIndex(({ label }) => label.toLowerCase() > SYSTEM.label.toLowerCase());
    there.splice(after < 0 ? there.length : after, 0, SYSTEM);
  }
  return [BUNDLED, ...there];
}

export type FontAnswer = { readonly family: string } | { readonly refused: string };

/**
 * What to do with a name somebody typed: the family to use, or why it cannot
 * be. Nothing that would leave the terminal in another font than the one named
 * is ever accepted.
 */
export function findFont(
  typed: string,
  choices: readonly FontChoice[],
  measure: MeasureText | undefined,
): FontAnswer {
  // As it will be stored: a name is measured without its quotes, and is not to
  // be kept with them.
  const name = plainFontName(typed);
  if (name === "") return { refused: "Type the name of a font." };
  const length = Array.from(name).length;
  if (length > FONT_NAME_MAX) {
    return {
      refused: `A font name can have up to ${FONT_NAME_MAX} characters, and this one has ${length}. The terminal keeps its font.`,
    };
  }
  const same = (other: string) => other.toLowerCase() === name.toLowerCase();
  const known = choices.find(({ family, label }) => same(family) || same(label));
  if (known) return { family: known.family };
  // A keyword such as ui-monospace means a font, but is the name of none: no
  // other program, and no other engine of this one, would find it.
  const keyword = /^(ui-|-apple-|system-ui$)/i.test(name);
  if (keyword || measure === undefined || !isFontInstalled(name, measure)) {
    return {
      refused: `${name} is not installed on this computer. The terminal keeps its font. Check the name in Font Book, or install the font first.`,
    };
  }
  if (!isFixedWidth(name, measure)) {
    return {
      refused: `The letters of ${name} differ in width. A terminal needs a fixed-width font, or its columns do not line up.`,
    };
  }
  return { family: name };
}

/** What the row says about the font in use; undefined when there is nothing to say. */
export function fontNote(
  stored: string,
  choices: readonly FontChoice[],
  measure: MeasureText | undefined,
): string | undefined {
  if (stored === SYSTEM_MONO && measure !== undefined && hasSystemMono(measure)) {
    return "The fixed-width font of macOS itself. Native Metal draws it too.";
  }
  const choice = choices.find(({ family }) => family === stored);
  if (!choice) {
    if (measure === undefined || isFontInstalled(stored, measure)) return undefined;
    return `${familyName(stored)} is not installed. The terminal uses ${BUNDLED_NAME} until it is.`;
  }
  if (choice.italic === false) {
    return `${choice.label} has no italics of its own. Italic text is slanted.`;
  }
  return undefined;
}

const WEIGHT_NAMES: Readonly<Record<number, string>> = {
  300: "Light",
  400: "Regular",
  500: "Medium",
  600: "Semibold",
};

/**
 * The weights to offer for a font, with their names: those it has, and the
 * stored one in any case. Every weight where nobody said what it has.
 */
export function weightChoices(
  weights: readonly number[],
  stored: number,
  choice: FontChoice | undefined,
): ReadonlyArray<{ readonly weight: number; readonly label: string }> {
  const has = (weight: number) => choice?.weights === undefined || choice.weights.includes(weight);
  return weights
    .filter((weight) => has(weight) || weight === stored)
    .map((weight) => ({
      weight,
      label: has(weight) ? WEIGHT_NAMES[weight] : `${WEIGHT_NAMES[weight]} (not in ${choice?.label})`,
    }));
}
