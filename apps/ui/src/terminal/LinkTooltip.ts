/**
 * The tooltip of the link under the pointer. It is plain DOM and stands in
 * the element that xterm.js owns, so whatever covers or hides the terminal,
 * the lock screen included, covers and hides it too. A program chose most of
 * what it says: that is set as text, never as markup.
 */

import type { TooltipLine } from "./pure/linkMessages";

/** What the tooltip belongs to, in window coordinates. */
export interface TooltipAnchor {
  /** The terminal's row that the pointer is on, */
  top: number;
  bottom: number;
  /** where the link begins on that row, */
  left: number;
  /** and how far along it the pointer is. */
  pointer: number;
}

interface Size {
  width: number;
  height: number;
}

/** Room between the row and the tooltip. */
const GAP = 6;
/** Room kept between the tooltip and an edge. */
const MARGIN = 8;
/** From the tooltip's own edge to its text: the border and the padding. */
const INSET = 9;

/**
 * Where a tooltip of that size goes: under the row, with its text starting
 * where the link does. Above the row when the terminal has no room below it.
 * Never so far from the pointer that it stands beside it, and never past an
 * edge of the window.
 */
export function placeTooltip(
  anchor: TooltipAnchor,
  size: Size,
  view: Size & { terminalBottom: number },
): { left: number; top: number } {
  const below = anchor.bottom + GAP;
  const above = anchor.top - GAP - size.height;
  const fitsBelow = below + size.height <= view.terminalBottom;
  const top = fitsBelow || above < MARGIN ? Math.min(below, view.height - MARGIN - size.height) : above;
  const atLink = anchor.left - INSET;
  const atPointer = anchor.pointer + MARGIN - size.width;
  const left = Math.min(Math.max(atLink, atPointer), view.width - MARGIN - size.width);
  return { left: Math.max(MARGIN, left), top: Math.max(MARGIN, top) };
}

// xterm-hover is xterm's name for an element the app puts over its screen. The
// pointer passes through: a tooltip below a row would otherwise keep it from
// the links on the next ones.
const BOX =
  "xterm-hover pointer-events-none fixed top-0 left-0 z-45 flex w-max max-w-[min(32rem,calc(100vw-16px))] flex-col gap-0.5 rounded-md border border-line-strong bg-elevated px-2 py-1.5 font-sans text-micro text-fg shadow-lg shadow-black/50";

const MONO = "font-mono [font-variant-ligatures:none]";

/** How each kind of line looks. */
export const TOOLTIP_LINE: Record<TooltipLine["kind"], string> = {
  host: `${MONO} break-all`,
  rest: `${MONO} truncate text-fg-muted`,
  // In logical order, left to right, whatever the script.
  target: `${MONO} line-clamp-3 break-all [direction:ltr] [unicode-bidi:bidi-override]`,
  warning: "flex items-start gap-1.5 text-fg-muted",
  hint: "text-fg-subtle",
};

function element(tag: string, className: string, text?: string): HTMLElement {
  const made = document.createElement(tag);
  made.className = className;
  if (text !== undefined) made.textContent = text;
  return made;
}

function lineElement({ kind, text }: TooltipLine): HTMLElement {
  if (kind !== "warning") return element("div", TOOLTIP_LINE[kind], text);
  const line = element("div", TOOLTIP_LINE.warning);
  const mark = element("span", "flex h-[1.4em] shrink-0 items-center");
  mark.append(element("span", "size-1.5 rounded-full bg-warning"));
  line.append(mark, element("span", "min-w-0 wrap-anywhere", text));
  return line;
}

export interface LinkTooltip {
  /** Show these lines in `terminal`, the element of the terminal they are about. */
  show(terminal: HTMLElement, lines: readonly TooltipLine[], anchor: TooltipAnchor): void;
  hide(): void;
}

export function createLinkTooltip(): LinkTooltip {
  let box: HTMLElement | undefined;
  const hide = (): void => {
    box?.remove();
    box = undefined;
  };
  return {
    hide,
    show(terminal, lines, anchor) {
      hide();
      box = element("div", BOX);
      box.setAttribute("role", "tooltip");
      box.append(...lines.map(lineElement));
      terminal.append(box);
      const { left, top } = placeTooltip(anchor, box.getBoundingClientRect(), {
        width: window.innerWidth,
        height: window.innerHeight,
        terminalBottom: terminal.getBoundingClientRect().bottom,
      });
      box.style.left = `${left}px`;
      box.style.top = `${top}px`;
    },
  };
}
