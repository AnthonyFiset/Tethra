/**
 * Terminals that are not on show.
 *
 * Every session of a window stays in the page while another one is in front.
 * Such a terminal is parked: the browser leaves its contents out of layout
 * and painting, so xterm, which watches whether it can be seen, stops drawing
 * rows that nobody sees. It keeps its size, its output and its scrollback,
 * and it shows the latest rows when it comes back.
 *
 * A parked terminal cannot hold the keyboard either. Whoever gives the
 * keyboard to a session that is about to be shown does so before the page has
 * changed, so that request waits here for the moment it can be met.
 */

import type { Terminal } from "@xterm/xterm";

/** The classes of an element whose terminal is parked; they go with `PARKED_ATTR`. */
export const PARKED_CLASS = "pointer-events-none opacity-0 [content-visibility:hidden]";

/** Marks that element, for code that has only the terminal to go by. */
export const PARKED_ATTR = "data-parked";

/** How long a terminal may take to come on show before the keyboard is no longer waiting for it. */
const FOCUS_WAIT_MS = 1000;

/** Whether the terminal is in the page and not on show. */
export function isParked(terminal: Terminal): boolean {
  return terminal.element?.closest(`[${PARKED_ATTR}]`) != null;
}

let pendingFrame: number | undefined;

/** Whoever else asks for the keyboard takes the place of a request that waits. */
export function cancelPendingFocus(): void {
  if (pendingFrame !== undefined) cancelAnimationFrame(pendingFrame);
  pendingFrame = undefined;
}

/**
 * Give a parked terminal the keyboard as soon as it is on show. The request
 * lapses after a second, when another one is made, and when something else
 * has taken the keyboard in the meantime.
 */
export function focusWhenShown(terminal: Terminal): void {
  cancelPendingFocus();
  const since = performance.now();
  const holder = document.activeElement;
  const look = (): void => {
    pendingFrame = undefined;
    const now = document.activeElement;
    if (now !== holder && now !== null && now !== document.body) return;
    if (!isParked(terminal)) {
      // It may have been closed while it waited.
      if (terminal.element?.isConnected) terminal.focus();
      return;
    }
    if (performance.now() - since < FOCUS_WAIT_MS) pendingFrame = requestAnimationFrame(look);
  };
  pendingFrame = requestAnimationFrame(look);
}

interface SelectionRenderer {
  handleSelectionChanged(start: unknown, end: unknown, columns: boolean): void;
}

/**
 * Keep xterm from drawing every row twice while output scrolls, and from
 * drawing the rows of a parked terminal at all.
 *
 * After each scroll xterm tells its renderer that the selection may have
 * moved, and the renderer draws the whole screen again, also when nothing is
 * selected and while it is paused. The call is left out when there is no
 * selection and there was none at the call before it, when it changes nothing.
 *
 * This reaches into xterm, so it says whether it found what it looks for.
 * Where it did not, everything is drawn as xterm would draw it.
 */
export function installSelectionRenderGuard(terminal: Terminal): boolean {
  const renderer = (
    terminal as unknown as {
      _core?: { _renderService?: { _renderer?: { value?: Partial<SelectionRenderer> } } };
    }
  )._core?._renderService?._renderer?.value;
  const draw = renderer?.handleSelectionChanged;
  if (!renderer || typeof draw !== "function") return false;
  let had = false;
  renderer.handleSelectionChanged = (start, end, columns) => {
    const has = Boolean(start && end);
    if (!has && !had) return;
    had = has;
    draw.call(renderer, start, end, columns);
  };
  return true;
}
