/**
 * The elements of a terminal that move when its rows stand next to the prompt
 * box (see pure/rowsPlace.ts), and the room they have.
 *
 * Only the picture moves. xterm asks the page where its screen is each time it
 * has a place of the pointer to turn into a cell, and its field for input
 * methods is inside the screen, so both are right wherever the screen stands.
 * Its scrollbar is beside the screen and stays.
 */

import type { Terminal } from "@xterm/xterm";

export interface RowsStage {
  /** Height of a row in CSS pixels; null while there is none. */
  rowHeight(): number | null;
  /** How many rows the window has room for, with the part of a row that is
   * left; null while it is not laid out. */
  room(): number | null;
  /** Draws the rows that many pixels further down than the page has them. */
  put(down: number): void;
  /** An element under the text of the rows, in front of their background. */
  readonly ground: HTMLElement | null;
  dispose(): void;
}

interface RenderService {
  dimensions?: { css?: { cell?: { height?: number } } };
  _renderDebouncer?: {
    refresh?: (start: number, end: number, rows: number) => void;
    _innerRefresh?: () => void;
  };
}

const renderServiceOf = (terminal: Terminal): RenderService | undefined =>
  (terminal as unknown as { _core?: { _renderService?: RenderService } })._core?._renderService;

/** The renderer's own height of a row. */
export function rendererRowHeight(terminal: Terminal): number | null {
  const height = renderServiceOf(terminal)?.dimensions?.css?.cell?.height;
  return typeof height === "number" && height > 0 ? height : null;
}

/**
 * Has xterm draw now what it would draw in the next frame. After another size
 * the page shows the old rows on the new screen until then. Where xterm is
 * made otherwise than this expects, that frame is what there is. `all`: every
 * row, also while xterm holds its drawing back because it is out of sight.
 */
export function drawRowsNow(terminal: Terminal, all = false): void {
  const debouncer = renderServiceOf(terminal)?._renderDebouncer;
  if (all) debouncer?.refresh?.(0, terminal.rows - 1, terminal.rows);
  debouncer?._innerRefresh?.();
}

export function createRowsStage(terminal: Terminal): RowsStage {
  let padding: number | null = null;
  let ground: HTMLElement | null = null;

  function paddingOf(element: HTMLElement): number {
    if (padding === null) {
      const { paddingTop, paddingBottom } = getComputedStyle(element);
      padding = (Number.parseFloat(paddingTop) || 0) + (Number.parseFloat(paddingBottom) || 0);
    }
    return padding;
  }

  return {
    rowHeight: () => rendererRowHeight(terminal),
    room() {
      const { element } = terminal;
      const height = rendererRowHeight(terminal);
      if (!element || height === null || element.clientHeight === 0) return null;
      return Math.max(1, (element.clientHeight - paddingOf(element)) / height);
    },
    put(down) {
      const { element } = terminal;
      if (!element) return;
      const how = down === 0 ? "" : `translateY(${down}px)`;
      const screen = element.querySelector<HTMLElement>(".xterm-screen");
      // The rows as a screen reader has them. They come and go with a setting.
      const spoken = element.querySelector<HTMLElement>(".xterm-accessibility");
      for (const part of [screen, spoken, ground]) {
        if (part && part.style.transform !== how) part.style.transform = how;
      }
    },
    get ground() {
      const before = terminal.element?.querySelector(".xterm-viewport");
      if (!ground && before) {
        ground = document.createElement("div");
        ground.className = "tethra-block-ground";
        ground.setAttribute("aria-hidden", "true");
        before.after(ground);
      }
      return ground;
    },
    dispose() {
      this.put(0);
      ground?.remove();
      ground = null;
    },
  };
}
