// The terminal's font: what is chosen, as plain data for whatever draws text
// in it, as custom properties for the stylesheets, and on every terminal.
import type { Terminal } from "@xterm/xterm";

import {
  getPref,
  subscribePref,
  type FontWeightBoldPref,
  type FontWeightPref,
  type PrefName,
} from "../../lib/prefs";
import { familyName, gridFamilies, textFamilies } from "./family";

export { familyName } from "./family";

/** The font of the terminal. Plain data, the same object for as long as nothing changes. */
export interface TerminalFont {
  /** The family as it is stored, and as CSS finds it. */
  readonly family: string;
  /** The name the font goes by, also outside a web page: "JetBrains Mono" for the bundled one. */
  readonly name: string;
  /** A second family for symbols the first lacks; empty for none. */
  readonly fallback: string;
  /** CSS font list for text in the terminal's face: the prompt box, a header. */
  readonly textFamilies: string;
  /** CSS font list for the grid alone, led by the glyph font. */
  readonly gridFamilies: string;
  /** In CSS pixels. */
  readonly size: number;
  /** The height of a row as a multiple of the font's own. */
  readonly lineHeight: number;
  readonly weight: FontWeightPref;
  /** Always heavier than `weight`, so that bold text can be told from the rest. */
  readonly boldWeight: FontWeightBoldPref;
}

const PREFS_READ = [
  "fontFamily",
  "fontFallback",
  "fontSize",
  "lineHeight",
  "fontWeight",
  "fontWeightBold",
] as const satisfies readonly PrefName[];

let current: TerminalFont | undefined;

export function currentTerminalFont(): TerminalFont {
  const family = getPref("fontFamily");
  const fallback = getPref("fontFallback");
  const size = getPref("fontSize");
  const lineHeight = getPref("lineHeight");
  const weight = getPref("fontWeight");
  const bold = getPref("fontWeightBold");
  const boldWeight = weight >= 600 && bold < 800 ? 800 : bold;
  if (
    current?.family === family &&
    current.fallback === fallback &&
    current.size === size &&
    current.lineHeight === lineHeight &&
    current.weight === weight &&
    current.boldWeight === boldWeight
  ) {
    return current;
  }
  current = Object.freeze({
    family,
    name: familyName(family),
    fallback,
    textFamilies: textFamilies(family, fallback),
    gridFamilies: gridFamilies(family, fallback),
    size,
    lineHeight,
    weight,
    boldWeight,
  });
  return current;
}

/** The id of the style element that carries the font's custom properties. */
export const FONT_STYLE_ID = "tethra-font";

/**
 * The custom properties of `font`. The family is the one for text beside the
 * grid: the glyph font belongs to the grid alone.
 */
export function fontCss(font: TerminalFont): string {
  return [
    ":root {",
    `  --term-font-family: ${font.textFamilies};`,
    `  --term-font-size: ${font.size}px;`,
    `  --term-line-height: ${font.lineHeight};`,
    `  --term-font-weight: ${font.weight};`,
    `  --term-font-weight-bold: ${font.boldWeight};`,
    "}",
  ].join("\n");
}

function publish(font: TerminalFont): void {
  if (typeof document === "undefined") return;
  let element = document.getElementById(FONT_STYLE_ID);
  if (!element) {
    element = document.createElement("style");
    element.id = FONT_STYLE_ID;
    document.head.appendChild(element);
  }
  const css = fontCss(font);
  if (element.textContent !== css) element.textContent = css;
}

const listeners = new Set<(font: TerminalFont) => void>();

/** Call `listener` after the font has changed; returns the way to stop. */
export function onTerminalFontChange(listener: (font: TerminalFont) => void): () => void {
  const entry = (font: TerminalFont) => listener(font);
  listeners.add(entry);
  return () => {
    listeners.delete(entry);
  };
}

let announced = currentTerminalFont();
publish(announced);
subscribePref(PREFS_READ, () => {
  const font = currentTerminalFont();
  if (font === announced) return;
  announced = font;
  publish(font);
  for (const listener of [...listeners]) listener(font);
});

/** Give `terminal` the weights of the chosen font. The registry sets its family, size and line height. */
export function applyWeights(terminal: Terminal): void {
  const { weight, boldWeight } = currentTerminalFont();
  const { options } = terminal;
  // xterm measures everything anew for a font option that is set, changed or not.
  if (options.fontWeight !== weight) options.fontWeight = weight;
  if (options.fontWeightBold !== boldWeight) options.fontWeightBold = boldWeight;
}
