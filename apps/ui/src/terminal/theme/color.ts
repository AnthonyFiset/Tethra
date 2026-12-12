// Colour arithmetic for terminal themes: opaque sRGB colours written
// "#rrggbb". Pure functions of their arguments, with no DOM access, so every
// theme can be checked under Node.
import type { Hex } from "./types";

type Rgb = readonly [number, number, number];

const HEX = /^#[0-9a-f]{6}$/;

/** Whether `value` is a colour as themes write them: "#rrggbb", lower case. */
export function isHex(value: unknown): value is Hex {
  return typeof value === "string" && HEX.test(value);
}

/** The red, green and blue bytes of a colour. Throws on anything but "#rrggbb". */
export function parseHex(hex: string): Rgb {
  if (!isHex(hex)) {
    throw new Error(`not a "#rrggbb" colour: ${JSON.stringify(hex)}`);
  }
  const value = Number.parseInt(hex.slice(1), 16);
  return [(value >> 16) & 0xff, (value >> 8) & 0xff, value & 0xff];
}

/** The colour of three bytes; each is rounded and held within 0 to 255. */
export function toHex(rgb: Rgb): Hex {
  const byte = (channel: number) =>
    Math.min(255, Math.max(0, Math.round(channel))).toString(16).padStart(2, "0");
  return `#${byte(rgb[0])}${byte(rgb[1])}${byte(rgb[2])}`;
}

/**
 * `a` laid over `b` at the given share (0 to 1), channel by channel in sRGB
 * bytes: what a translucent `a` looks like on `b`, as an opaque colour.
 */
export function mix(a: Hex, b: Hex, share: number): Hex {
  const over = parseHex(a);
  const under = parseHex(b);
  const channel = (i: 0 | 1 | 2) => Math.round(over[i] * share + under[i] * (1 - share));
  return toHex([channel(0), channel(1), channel(2)]);
}

/** A colour at the given opacity, as CSS. */
export function withAlpha(hex: Hex, alpha: number): string {
  const [r, g, b] = parseHex(hex);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

// Relative luminance and contrast as WCAG 2 defines them, with the constants
// xterm.js uses, so that a ratio computed here is the ratio xterm computes.
function luminanceOf([r, g, b]: Rgb): number {
  const linear = (channel: number) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
  };
  return linear(r) * 0.2126 + linear(g) * 0.7152 + linear(b) * 0.0722;
}

function ratioOf(l1: number, l2: number): number {
  return l1 < l2 ? (l2 + 0.05) / (l1 + 0.05) : (l1 + 0.05) / (l2 + 0.05);
}

/** WCAG relative luminance: 0 for black, 1 for white. */
export function luminance(hex: Hex): number {
  return luminanceOf(parseHex(hex));
}

/** WCAG contrast ratio of two colours: 1 (the same) to 21 (black on white). */
export function contrastRatio(a: Hex, b: Hex): number {
  return ratioOf(luminance(a), luminance(b));
}

/** Step `colour` a tenth of the way to black until it has `ratio` against `background`. */
function darken(background: Rgb, colour: Rgb, ratio: number): Rgb {
  const backgroundL = luminanceOf(background);
  let [r, g, b] = colour;
  while (ratioOf(luminanceOf([r, g, b]), backgroundL) < ratio && (r > 0 || g > 0 || b > 0)) {
    r -= Math.max(0, Math.ceil(r * 0.1));
    g -= Math.max(0, Math.ceil(g * 0.1));
    b -= Math.max(0, Math.ceil(b * 0.1));
  }
  return [r, g, b];
}

/** Step `colour` a tenth of the way to white until it has `ratio` against `background`. */
function lighten(background: Rgb, colour: Rgb, ratio: number): Rgb {
  const backgroundL = luminanceOf(background);
  let [r, g, b] = colour;
  while (ratioOf(luminanceOf([r, g, b]), backgroundL) < ratio && (r < 255 || g < 255 || b < 255)) {
    r = Math.min(255, r + Math.ceil((255 - r) * 0.1));
    g = Math.min(255, g + Math.ceil((255 - g) * 0.1));
    b = Math.min(255, b + Math.ceil((255 - b) * 0.1));
  }
  return [r, g, b];
}

/**
 * `colour`, moved away from `background` until the two have at least `ratio`
 * contrast; `colour` itself when they already do.
 *
 * This is the rule xterm.js applies for its `minimumContrastRatio` option,
 * step for step, so a colour adjusted here is the colour xterm would draw: a
 * colour darker than the background is stepped towards black, any other
 * towards white, and when that direction runs out before the ratio is met the
 * other direction is tried and the better of the two results kept.
 */
export function ensureContrast(background: Hex, colour: Hex, ratio: number): Hex {
  const bg = parseHex(background);
  const fg = parseHex(colour);
  const bgL = luminanceOf(bg);
  const fgL = luminanceOf(fg);

  // A colour that already has the ratio comes back from the first step as it
  // went in.
  const [first, second] = fgL < bgL ? [darken, lighten] : [lighten, darken];
  const a = first(bg, fg, ratio);
  const aRatio = ratioOf(bgL, luminanceOf(a));
  if (aRatio >= ratio) return toHex(a);
  const b = second(bg, fg, ratio);
  return toHex(aRatio > ratioOf(bgL, luminanceOf(b)) ? a : b);
}

/** Below this, the way to black or to white is too short to end in text that stands out. */
const ROOM = 4.5;

/**
 * `ink` as text on a fill that is a colour of its own: `ink` itself where the
 * two have `ratio`, moved away from the fill until they have `aim` otherwise.
 *
 * Unlike `ensureContrast` it turns back where the way ahead is short. Dark
 * text on a medium red gets its ratio just before it is black, and is hard to
 * read all the same; white has twice the contrast there.
 */
export function inkOnFill(fill: Hex, ink: Hex, ratio: number, aim = ratio): Hex {
  if (contrastRatio(fill, ink) >= ratio) return ink;
  const toBlack = contrastRatio(fill, "#000000");
  const toWhite = contrastRatio(fill, "#ffffff");
  const darker = luminance(ink) < luminance(fill);
  const ahead = darker ? toBlack : toWhite;
  const dark = ahead >= ROOM ? darker : toBlack > toWhite;
  const step = dark ? darken : lighten;
  return toHex(step(parseHex(fill), parseHex(ink), aim));
}
