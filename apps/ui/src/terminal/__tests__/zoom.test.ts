// The size of the terminal's text: the zoom keys work wherever the keyboard is
// in the window, the menu can ask for the same step, and one press is one step.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import { vaultLock, vaultUnlock } from "../../lib/ipc";
import { getPref, resetPref } from "../../lib/prefs";

type Listener = (event: KeyboardEvent) => void;

// A page's window, as far as the terminal uses it. It has to stand before the
// modules load: they listen on it from the start.
const listeners: Array<{ type: string; listener: Listener; capture: boolean }> = [];
const page = globalThis as unknown as {
  addEventListener(type: string, listener: Listener, options?: boolean | { capture?: boolean }): void;
  removeEventListener(type: string, listener: Listener): void;
  document?: { hasFocus(): boolean; activeElement: null };
};
page.addEventListener = (type, listener, options) => {
  listeners.push({ type, listener, capture: typeof options === "object" ? options.capture === true : options === true });
};
page.removeEventListener = (type, listener) => {
  const at = listeners.findIndex((entry) => entry.type === type && entry.listener === listener);
  if (at >= 0) listeners.splice(at, 1);
};

const registry = await import("../registry");
const native = await import("../nativeMetal");

// Before there is a page: a native view's own watch on the page's dialogs
// wants more of a document than this one.
const NATIVE_PANE = "zoom-native";
native.registerNativeMetalSession(NATIVE_PANE, { onInput: () => undefined, onResize: () => undefined });

let windowInUse = true;
page.document = { hasFocus: () => windowInUse, activeElement: null };

let created = 0;

function open(t: TestContext): Terminal {
  const sessionId = `zoom-${++created}`;
  const { terminal } = registry.createTerminal(sessionId, {
    onInput: (bytes) => assert.fail(`a zoom key was typed: ${[...bytes]}`),
    onResize: () => undefined,
  });
  t.after(() => {
    registry.disposeTerminal(sessionId);
    resetPref("fontSize");
    windowInUse = true;
  });
  return terminal;
}

/** Let the change of the preference reach the terminals. */
const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

/** Time enough between two presses that they are two. */
const apart = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 12));

interface Press {
  taken: boolean;
  /** It went on to what has the keyboard: the prompt box, a field, xterm. */
  passedOn: boolean;
}

/** Press a key somewhere in the page that is not the terminal. */
async function pressInPage(key: string, extra: Partial<KeyboardEvent> = {}): Promise<Press> {
  await apart();
  let stopped = false;
  const event = {
    type: "keydown",
    key,
    code: "",
    metaKey: true,
    ctrlKey: false,
    altKey: false,
    shiftKey: false,
    isComposing: false,
    defaultPrevented: false,
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation: () => {
      stopped = true;
    },
    ...extra,
  };
  // The listeners of the window that see an event before its target does.
  for (const entry of [...listeners]) {
    if (entry.type === "keydown" && entry.capture) entry.listener(event as unknown as KeyboardEvent);
  }
  await settled();
  return { taken: event.defaultPrevented, passedOn: !stopped };
}

test("the zoom keys work while the prompt box has the keyboard, one step per press, in every terminal", async (t) => {
  const terminals = [open(t), open(t)];
  const sizes: unknown[] = [];
  for (const key of ["=", "+", "-", "0"]) {
    assert.deepEqual(await pressInPage(key), { taken: true, passedOn: false }, `Cmd+${key}`);
    sizes.push(terminals.map(({ options }) => options.fontSize));
  }
  assert.deepEqual(sizes, [
    [13.5, 13.5],
    [14.5, 14.5],
    [13.5, 13.5],
    [12.5, 12.5],
  ]);
  // On a US keyboard the plus sign needs Shift.
  await pressInPage("+", { shiftKey: true });
  assert.equal(getPref("fontSize"), 13.5);
});

test("every other chord goes on to what has the keyboard", async (t) => {
  open(t);
  const others: Array<[string, Partial<KeyboardEvent>]> = [
    ["=", { metaKey: false }],
    ["0", { metaKey: false, ctrlKey: true }],
    ["0", { altKey: true }],
    ["0", { ctrlKey: true }],
    ["1", {}],
    ["a", {}],
    ["-", { isComposing: true }],
    // Somebody before the terminal has dealt with it.
    ["-", { defaultPrevented: true } as Partial<KeyboardEvent>],
  ];
  for (const [key, extra] of others) {
    const { passedOn } = await pressInPage(key, extra);
    assert.equal(passedOn, true, JSON.stringify([key, extra]));
    assert.equal(getPref("fontSize"), 12.5, JSON.stringify([key, extra]));
  }
});

test("behind the lock screen a zoom key does nothing, and the screen gets it", async (t) => {
  // The terminals live on there, and the window hears every key.
  open(t);
  t.after(() => vaultUnlock(""));
  await vaultLock();
  assert.deepEqual(await pressInPage("="), { taken: false, passedOn: true });
  assert.equal(getPref("fontSize"), 12.5);
  await vaultUnlock("");
  assert.deepEqual(await pressInPage("="), { taken: true, passedOn: false });
  assert.equal(getPref("fontSize"), 13.5);
});

test("a menu command changes the size only in the window in use, and not again for the same key press", async (t) => {
  open(t);
  // The app's menu speaks to every window, and the size is one for all.
  // A moment after the test before, or this would count as its key press.
  await apart();
  windowInUse = false;
  registry.zoomTerminal(1);
  assert.equal(getPref("fontSize"), 12.5);
  windowInUse = true;

  await apart();
  registry.zoomTerminal(1);
  registry.zoomTerminal(1);
  assert.equal(getPref("fontSize"), 13.5, "one press that arrives as a key and as a menu command");
  // The other direction is never the same press.
  registry.zoomTerminal(-1);
  assert.equal(getPref("fontSize"), 12.5);

  // A key that is held repeats, but not as fast as this.
  for (let i = 0; i < 3; i++) {
    await apart();
    registry.zoomTerminal(1);
  }
  assert.equal(getPref("fontSize"), 15.5);
  await apart();
  registry.zoomTerminal(0);
  assert.equal(getPref("fontSize"), 12.5);
});

test("the window is in use, too, while a native view in it has the keyboard", async (t) => {
  // The page has lost the keyboard to the view, and says so.
  windowInUse = false;
  t.after(() => {
    resetPref("fontSize");
    windowInUse = true;
  });
  await apart();
  registry.zoomTerminal(1);
  assert.equal(getPref("fontSize"), 12.5, "another window is in use");

  native.handleNativeTerminalEvent({ kind: "focused", sessionId: NATIVE_PANE });
  registry.zoomTerminal(1);
  assert.equal(getPref("fontSize"), 13.5);

  await apart();
  native.handleNativeTerminalEvent({ kind: "blurred", sessionId: NATIVE_PANE });
  registry.zoomTerminal(1);
  assert.equal(getPref("fontSize"), 13.5, "the view has lost it, too");
});
