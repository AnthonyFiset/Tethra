// What every test bundle gets in place of src/terminal/blockOverlay.ts (the
// DOM layer of the blocks UI). The block model calls into the overlay; under
// test those calls are recorded here and nothing is drawn.
//
// A test reads the record by importing this file directly:
//
//   import { overlayCalls, resetOverlayCalls } from "@tests/stubs/blockOverlay";
//
// An export that the real module has and this file lacks is filled in by
// scripts/ui-test.mjs with a function that does nothing (it prints a note).

import type { Terminal } from "@xterm/xterm";

export interface OverlayCall {
  fn:
    | "setBlockOverlayHost"
    | "placeTerminalRows"
    | "syncBlockOverlayNow"
    | "scheduleBlockOverlaySync"
    | "disposeBlockOverlay";
  sessionId: string;
}

/** Every call made into the overlay since the last reset, in order. */
export const overlayCalls: OverlayCall[] = [];

export function resetOverlayCalls(): void {
  overlayCalls.length = 0;
}

export function setBlockOverlayHost(
  sessionId: string,
  _root: HTMLElement | null,
  _terminal: Terminal | null,
): void {
  overlayCalls.push({ fn: "setBlockOverlayHost", sessionId });
}

export function placeTerminalRows(sessionId: string, _covered?: number): void {
  overlayCalls.push({ fn: "placeTerminalRows", sessionId });
}

/** Nothing is drawn, so the pointer is never over a command. */
export function blockForMenu(_sessionId: string, _y?: number): null {
  return null;
}

export function syncBlockOverlayNow(sessionId: string): void {
  overlayCalls.push({ fn: "syncBlockOverlayNow", sessionId });
}

export function scheduleBlockOverlaySync(sessionId: string): void {
  overlayCalls.push({ fn: "scheduleBlockOverlaySync", sessionId });
}

export function disposeBlockOverlay(sessionId: string): void {
  overlayCalls.push({ fn: "disposeBlockOverlay", sessionId });
}
