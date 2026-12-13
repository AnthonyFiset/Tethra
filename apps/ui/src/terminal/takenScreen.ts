/**
 * The screen that a full-screen program has taken, in a terminal that shows
 * what tmux draws.
 *
 * tmux does not say that a pager or an editor has gone to the other screen. It
 * draws all of the screen then, and it does that for other reasons, too. So
 * when it happens while a command runs, the first row of the screen is noted
 * here, and missingRows.ts asks the host. After the program it changes what that
 * has drawn for the rows of before (pure/givenBack.ts). Until then the wheel is
 * for the program (wheel.ts), and so is the room of the prompt box
 * (`sessionFullScreen`), also where the program is not known by its name: `git
 * commit` and `sudo -e` open an editor.
 */

import type { IMarker, Terminal } from "@xterm/xterm";

export interface TakenScreen {
  /** The row above the first one of the screen. null: there was none. */
  above: IMarker | null;
  /** So many rows that were above it came back to a taller screen. */
  moved: number;
  /** The command that was running. */
  by: { readonly running: boolean };
  /** It is known for taking the screen. */
  named: boolean;
  /** All of the screen was drawn since the host was asked. */
  unsure: boolean;
  /** The host has said that a program of this command has the other screen. */
  has: boolean;
  /** It has said later that none has it any more. */
  back: boolean;
  /** How many rows tmux had above its screen when a program took it. */
  history: number | null;
  /** That was the first one that did. Others can have come before the host was
   * asked. */
  exact: boolean;
  /** The width that they were counted at, and that the screen had. */
  cols: number;
  /** So many answers did not help to put the rows of before back. */
  tries: number;
}

interface Noted extends TakenScreen {
  /** It was drawn for a window of another size. */
  forSize: boolean;
}

const screens = new Map<string, Noted>();

const rowAbove = (terminal: Terminal): IMarker | null => {
  const { baseY, cursorY } = terminal.buffer.normal;
  return baseY > 0 ? terminal.registerMarker(-cursorY - 1) : null;
};

/** tmux is about to draw all of the screen while the command `by` runs.
 * `forSize`: because the window has another size, so it seems. Returns whether
 * the rows of now are those that will be put back. */
export function noteDrawnAnew(
  sessionId: string,
  terminal: Terminal,
  { by, named, forSize }: Pick<Noted, "by" | "named" | "forSize">,
): boolean {
  const screen = screens.get(sessionId);
  if (screen && (screen.has || (screen.by === by && (forSize || !screen.forSize)))) {
    // Until the rows are put right, what two programs have drawn begins where
    // the first one did.
    if (!forSize && screen.history === null) screen.exact = false;
    if (screen.by !== by) screen.named = named;
    Object.assign(screen, { by, unsure: true, tries: 0 });
    return false;
  }
  forgetScreen(sessionId);
  screens.set(sessionId, {
    above: rowAbove(terminal),
    moved: 0,
    by,
    named,
    forSize,
    unsure: true,
    has: false,
    back: false,
    history: null,
    exact: true,
    cols: terminal.cols,
    tries: 0,
  });
  return true;
}

/** The terminal has another size. A taller screen takes rows back that were
 * above it, in tmux as well. */
export function screenResized(sessionId: string, terminal: Terminal): void {
  const screen = screens.get(sessionId);
  if (!screen?.above || screen.above.isDisposed || terminal.buffer.active.type !== "normal") return;
  const more = screen.above.line + 1 - terminal.buffer.normal.baseY;
  if (more <= 0) return;
  screen.above.dispose();
  screen.above = rowAbove(terminal);
  screen.moved += more;
}

/** The host has dropped the rows above the screen that a program has, and the
 * terminal does, too. What is drawn from now on begins with the first row. */
export function noneAbove(sessionId: string): void {
  const screen = screens.get(sessionId);
  if (!screen) return;
  screen.above?.dispose();
  Object.assign(screen, { above: null, moved: 0, has: true, back: false, history: 0, exact: true });
}

export function screenTaken(sessionId: string): TakenScreen | null {
  return screens.get(sessionId) ?? null;
}

/** The rows of before are on the screen again, or will be in a moment. */
export function isGivenBack(screen: TakenScreen): boolean {
  return screen.back || !screen.by.running;
}

/** Whether a program has the other screen of tmux, as far as that is known. With
 * keys that are sent for it there has to be no doubt. */
export function hasOtherScreen(sessionId: string): boolean {
  const screen = screens.get(sessionId);
  if (!screen || isGivenBack(screen)) return false;
  return screen.unsure ? screen.named : screen.has;
}

/** Whether the host has said that one has it, and nothing since that it has
 * given it back. tmux draws all of the screen again for another size, and the
 * size is not to change with every doubt. */
export function keepsScreen(sessionId: string): boolean {
  const screen = screens.get(sessionId);
  return screen !== undefined && screen.has && !isGivenBack(screen);
}

export function forgetScreen(sessionId: string): void {
  screens.get(sessionId)?.above?.dispose();
  screens.delete(sessionId);
}
