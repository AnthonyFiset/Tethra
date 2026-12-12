import type { Terminal } from "@xterm/xterm";

/**
 * The grid's type metrics, read from the session's terminal so the editor
 * line can be set in exactly the same face, size and row height.
 */
export interface InputMetrics {
  /** The grid's `font-family` list, without the glyph font. */
  font: string;
  /** The grid's font size, in CSS pixels. */
  size: number;
  /** Height of one grid row, in CSS pixels. */
  cell: number;
  /** The grid's `font-variant-ligatures`. */
  ligatures: string;
}

/**
 * Height of one grid row in CSS pixels, derived from the height of a
 * character the way the terminal's DOM renderer derives it: the character is
 * rounded up to whole device pixels, the line height is applied, and the
 * result is rounded down to whole device pixels.
 */
export function cellHeightFromChar(charHeight: number, dpr: number, lineHeight: number): number {
  return Math.floor(Math.ceil(charHeight * dpr) * lineHeight) / dpr;
}

/**
 * A row height read back from the grid, put on the device pixel grid. The
 * renderer sizes its rows as (rounded height of all rows) / (number of rows),
 * which is a hair off the true row height; snapping removes the difference, so
 * this value and `cellHeightFromChar` agree and the panel keeps its height
 * when one source replaces the other.
 */
export function snapToDevicePixels(cssPx: number, dpr: number): number {
  return Math.round(cssPx * dpr) / dpr;
}

export function sameMetrics(a: InputMetrics | null, b: InputMetrics | null): boolean {
  if (a === null || b === null) return a === b;
  return a.font === b.font && a.size === b.size && a.cell === b.cell && a.ligatures === b.ligatures;
}

type MeasureContext = Pick<CanvasRenderingContext2D, "font" | "measureText">;
let measureContext: MeasureContext | null | undefined;

/** Height of a character of this font, measured as the terminal measures it. */
function measureCharHeight(font: string, size: number): number {
  if (measureContext === undefined) {
    try {
      measureContext =
        typeof OffscreenCanvas === "undefined"
          ? document.createElement("canvas").getContext("2d")
          : new OffscreenCanvas(100, 100).getContext("2d");
    } catch {
      measureContext = null;
    }
  }
  if (!measureContext) return 0;
  measureContext.font = `${size}px ${font}`;
  const metrics = measureContext.measureText("W");
  return metrics.fontBoundingBoxAscent + metrics.fontBoundingBoxDescent;
}

/**
 * The glyph font that leads the grid's list. It draws lines and blocks far
 * past their row, and only the grid cuts its rows off: in the editor a block
 * would cover the text of the lines above and below.
 */
const GLYPH_FONT = /^"Tethra Blocks",\s*/;

/**
 * The metrics of `terminal`'s grid, or null when they cannot be known yet.
 *
 * The row height comes from the rows the terminal has laid out. Before the
 * terminal is opened there are no rows, and the height is computed from the
 * font instead, so the panel already has its final height when the terminal
 * is first fitted above it: a panel that changed height just after that would
 * resize the PTY a second time.
 */
export function readInputMetrics(terminal: Terminal | undefined): InputMetrics | null {
  if (!terminal) return null;
  const font = terminal.options.fontFamily ?? "";
  const size = terminal.options.fontSize ?? 0;
  if (!font || !(size > 0)) return null;

  const dpr = window.devicePixelRatio || 1;
  const row = terminal.element?.querySelector<HTMLElement>(".xterm-rows > div");
  const rowHeight = row ? Number.parseFloat(row.style.height) : Number.NaN;
  let cell: number;
  if (rowHeight > 0) {
    cell = snapToDevicePixels(rowHeight, dpr);
  } else {
    const charHeight = measureCharHeight(font, size);
    if (!(charHeight > 0)) return null;
    cell = cellHeightFromChar(charHeight, dpr, terminal.options.lineHeight ?? 1);
  }
  if (!(cell > 0)) return null;
  return {
    font: font.replace(GLYPH_FONT, ""),
    size,
    cell,
    ligatures: terminal.element?.style.fontVariantLigatures || "none",
  };
}
