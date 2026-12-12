// Key presses and mouse reports for a terminal without a DOM. xterm's own
// handlers are called in the order a browser calls them, so a test sees the
// bytes xterm makes of a chord and not only what Tethra's handler, which runs
// in front of them, does with it. What open() would have set up is stood in
// for here; if xterm renames a part, the helper fails instead of testing
// nothing.
import assert from "node:assert/strict";
import type { Terminal } from "@xterm/xterm";

/** One key press, as the fields of its DOM event. */
export interface KeyPress {
  key: string;
  code?: string;
  keyCode?: number;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  isComposing?: boolean;
}

interface Core {
  _keyDown(event: KeyboardEvent): unknown;
  _keyPress(event: KeyboardEvent): unknown;
  _keyUp(event: KeyboardEvent): unknown;
  _compositionHelper?: unknown;
  browser: { isMac: boolean };
  element?: unknown;
  textarea?: { value: string; focus(): void };
  coreMouseService: {
    triggerMouseEvent(event: Record<string, unknown>): boolean;
  };
}

function core(terminal: Terminal): Core {
  const found = (terminal as unknown as { _core?: Core })._core;
  for (const name of ["_keyDown", "_keyPress", "_keyUp"] as const) {
    assert.equal(typeof found?.[name], "function", `xterm keeps ${name} in _core`);
  }
  return found as Core;
}

/** Make the terminal take keys as it does in the app's web view on a Mac. */
export function openKeyboard(terminal: Terminal): void {
  const c = core(terminal);
  c.browser = { ...c.browser, isMac: true };
  // What xterm's own does: a key of the input method is not for the encoder.
  c._compositionHelper = { keydown: (event: KeyboardEvent) => event.keyCode !== 229 };
  c.element = { classList: { add: () => undefined, remove: () => undefined, contains: () => false } };
  c.textarea = { value: "", focus: () => undefined };
}

export interface Pressed {
  /** The key was kept from everything after the terminal. */
  prevented: boolean;
}

/** Press and release a key. Returns whether the press was taken. */
export function press(terminal: Terminal, chord: KeyPress): Pressed {
  const c = core(terminal);
  const event = (type: string, extra: object = {}) => {
    const made = {
      type,
      code: "",
      keyCode: 0,
      charCode: 0,
      altKey: false,
      ctrlKey: false,
      metaKey: false,
      shiftKey: false,
      isComposing: false,
      ...chord,
      ...extra,
      defaultPrevented: false,
      preventDefault: () => {
        made.defaultPrevented = true;
      },
      stopPropagation: () => undefined,
      getModifierState: () => false,
    };
    return made;
  };
  const down = event("keydown");
  c._keyDown(down as unknown as KeyboardEvent);
  // A keydown that nobody took is followed by a keypress with the character,
  // unless an input method has the key (key code 229).
  const composing = chord.isComposing === true || chord.keyCode === 229;
  if (!down.defaultPrevented && chord.key.length === 1 && !chord.metaKey && !chord.ctrlKey && !composing) {
    const charCode = chord.key.charCodeAt(0);
    c._keyPress(event("keypress", { charCode, which: charCode, keyCode: charCode }) as unknown as KeyboardEvent);
  }
  c._keyUp(event("keyup") as unknown as KeyboardEvent);
  return { prevented: down.defaultPrevented };
}

/** Put an Option key down or let it go, as the events a Mac sends for that. */
export function holdOption(terminal: Terminal, side: "left" | "right", down: boolean): void {
  const c = core(terminal);
  const event = {
    type: down ? "keydown" : "keyup",
    key: "Alt",
    code: side === "left" ? "AltLeft" : "AltRight",
    keyCode: 18,
    charCode: 0,
    altKey: down,
    ctrlKey: false,
    metaKey: false,
    shiftKey: false,
    isComposing: false,
    preventDefault: () => undefined,
    stopPropagation: () => undefined,
    getModifierState: () => false,
  } as unknown as KeyboardEvent;
  if (down) c._keyDown(event);
  else c._keyUp(event);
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
