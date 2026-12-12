// Which fonts this machine has. A browser does not say: a family it does not
// know is drawn in the next one of the list without a word.
import { quoteFamily } from "./family";

/** Letters, digits and signs whose widths tell one font from another. */
const SAMPLE = "mmmmmmmmmmlli WwQq@#0O 1Il|";

/** Characters that differ most in width where a font gives each its own. */
const WIDE_AND_NARROW = ["i", "l", ".", "W", "m", "0", "@"];

/** Measures `text` in a font list, in pixels. */
export type MeasureText = (families: string, text: string) => number;

/**
 * Whether `family` is drawn as itself: it then has one width whatever family
 * comes after it, where a missing one takes the width of the next.
 */
export function isFontInstalled(family: string, measure: MeasureText): boolean {
  const first = quoteFamily(family);
  if (first === '""') return false;
  const mono = measure(`${first}, monospace`, SAMPLE);
  const serif = measure(`${first}, serif`, SAMPLE);
  return Math.abs(mono - serif) < 0.01;
}

/** Whether the system has a fixed-width font of its own to give for the keyword. */
export function hasSystemMono(measure: MeasureText): boolean {
  return (
    Math.abs(measure("ui-monospace, monospace", SAMPLE) - measure("ui-monospace, serif", SAMPLE)) < 0.01
  );
}

/** Whether every character of an installed `family` is as wide as the next. */
export function isFixedWidth(family: string, measure: MeasureText): boolean {
  const families = quoteFamily(family);
  const [first, ...others] = WIDE_AND_NARROW.map((character) =>
    measure(families, character.repeat(10)),
  );
  return others.every((width) => Math.abs(width - first) < 0.1);
}

let canvas: CanvasRenderingContext2D | null | undefined;

/** Measures in this document; undefined where there is none to measure in. */
export function documentMeasure(): MeasureText | undefined {
  if (typeof document === "undefined") return undefined;
  canvas ??= document.createElement("canvas").getContext("2d");
  const context = canvas;
  if (!context) return undefined;
  return (families, text) => {
    context.font = `72px ${families}`;
    return context.measureText(text).width;
  };
}
