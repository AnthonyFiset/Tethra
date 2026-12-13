/**
 * The wheel over a full-screen program that does not take the mouse itself
 * (less, man, vim without `mouse`): it gets one arrow key for every row that
 * the wheel or the trackpad has moved by, as far as a page's text would move.
 * xterm sends one for each event that moves by a row or more, so a quick turn
 * went no further than a slow one.
 *
 * A trackpad sends many events of a few pixels. What is left over from a whole
 * row counts for the next event, so it moves as far as the fingers do and no
 * further. A turn the other way starts anew.
 *
 * Everywhere else xterm goes on as before: programs that take the mouse get
 * their reports, and where there is scrollback the wheel scrolls it. In a tab
 * that runs in tmux xterm does not see that a program has the other screen
 * (takenScreen.ts), and there is scrollback above it.
 */

import type { FeatureContext } from "./features";
import { pixels } from "./sizeReports";
import { hasOtherScreen } from "./takenScreen";

const ESC = "\u001b";
const LINES = 1;
const PAGES = 2;

export type Turn = Pick<WheelEvent, "deltaY" | "deltaMode">;

export interface Wheel {
  /** The whole rows that an event completes; less than 0 is up. */
  turn(event: Turn, cellHeight: number, rows: number): number;
  reset(): void;
}

export function createWheel(): Wheel {
  let left = 0;
  return {
    turn({ deltaY, deltaMode }, cellHeight, rows) {
      const by =
        deltaMode === LINES ? deltaY : deltaMode === PAGES ? deltaY * rows : deltaY / cellHeight;
      if (by * left < 0) left = 0;
      left += by;
      const whole = Math.trunc(left) || 0;
      left -= whole;
      // No event moves by more than what is in view.
      return Math.max(-rows, Math.min(rows, whole));
    },
    reset() {
      left = 0;
    },
  };
}

export function installWheel({ sessionId, terminal, onDispose }: FeatureContext): void {
  const wheel = createWheel();
  onDispose(terminal.buffer.onBufferChange(() => wheel.reset()));
  terminal.attachCustomWheelEventHandler((event) => {
    const { mouseTrackingMode, applicationCursorKeysMode } = terminal.modes;
    const takesTheMouse = mouseTrackingMode !== "none" && mouseTrackingMode !== "x10";
    const scrolls = terminal.buffer.active.type === "normal" && !hasOtherScreen(sessionId);
    if (takesTheMouse || scrolls) return true;
    const height = pixels(terminal)?.cell.height;
    // With Shift the wheel goes sideways.
    if (!height || event.shiftKey || event.deltaY === 0) return true;
    event.preventDefault();
    event.stopPropagation();
    const { fastScrollSensitivity = 5, scrollSensitivity = 1 } = terminal.options;
    const faster = event.altKey || event.ctrlKey ? fastScrollSensitivity : 1;
    const { deltaMode } = event;
    const deltaY = event.deltaY * faster * scrollSensitivity;
    const rows = wheel.turn({ deltaY, deltaMode }, height, terminal.rows);
    const arrow = `${ESC}${applicationCursorKeysMode ? "O" : "["}${rows < 0 ? "A" : "B"}`;
    if (rows !== 0) terminal.input(arrow.repeat(Math.abs(rows)), true);
    return false;
  });
}
