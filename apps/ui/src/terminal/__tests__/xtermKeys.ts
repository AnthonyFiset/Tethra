// Mouse reports for a terminal without a DOM, made by xterm itself. What
// open() would have set up is stood in for here; if xterm renames a part, the
// helper fails instead of testing nothing.
import assert from "node:assert/strict";
import type { Terminal } from "@xterm/xterm";

interface Core {
  coreMouseService: {
    triggerMouseEvent(event: Record<string, unknown>): boolean;
  };
}

function core(terminal: Terminal): Core {
  const found = (terminal as unknown as { _core?: Core })._core;
  assert.equal(typeof found?.coreMouseService?.triggerMouseEvent, "function", "xterm keeps its mouse service in _core");
  return found as Core;
}

/** Press the left mouse button over a cell (from 0), as xterm reports it to the program. */
export function pressMouse(terminal: Terminal, col: number, row: number): boolean {
  return core(terminal).coreMouseService.triggerMouseEvent({
    col,
    row,
    x: 0,
    y: 0,
    button: 0,
    action: 1,
    ctrl: false,
    alt: false,
    shift: false,
  });
}
