// The native Metal controller (../nativeMetal.ts) decides which engine a new
// tab gets and tells the native side where each pane is. Nothing here needs a
// DOM: a pane's element is stood in for by an object that answers
// getBoundingClientRect and closest, which is all the controller asks of it.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  mockNativeTerminalFrames,
  mockNativeTerminalVisibility,
} from "../../lib/ipc.mock";
import {
  setTerminalBlocksUi,
  setTerminalEnginePref,
  type TerminalEnginePref,
} from "../../lib/prefs";
import {
  attachNativeMetalSession,
  hideNativeMetalSession,
  nativeFrameStep,
  registerNativeMetalSession,
  resolveTerminalEngine,
  shouldUseNativeMetal,
  syncNativeMetalFrame,
  type EngineResolution,
} from "../nativeMetal";

const PREFS: TerminalEnginePref[] = ["auto", "native-metal", "xterm"];
const NATIVE: EngineResolution = { engine: "native-metal", reason: "ok" };
const CHOSE_XTERM: EngineResolution = { engine: "xterm", reason: "pref-xterm" };
const BLOCKS_ON: EngineResolution = { engine: "xterm", reason: "blocks-on" };
const UNAVAILABLE: EngineResolution = { engine: "xterm", reason: "unavailable" };

test("the engine of a new tab and the reason for it, for every setting", () => {
  // preference, command bar and block headers on, Metal available
  const rows: Array<[TerminalEnginePref, boolean, boolean, EngineResolution]> = [
    ["auto", false, true, NATIVE],
    ["native-metal", false, true, NATIVE],
    ["xterm", false, true, CHOSE_XTERM],
    ["auto", true, true, BLOCKS_ON],
    // Blocks win over a preference that names the native engine.
    ["native-metal", true, true, BLOCKS_ON],
    ["xterm", true, true, CHOSE_XTERM],
    ["auto", false, false, UNAVAILABLE],
    ["native-metal", false, false, UNAVAILABLE],
    ["xterm", false, false, UNAVAILABLE],
    ["auto", true, false, UNAVAILABLE],
    ["native-metal", true, false, UNAVAILABLE],
    ["xterm", true, false, UNAVAILABLE],
  ];
  for (const [pref, blocksOn, available, expected] of rows) {
    assert.deepEqual(
      resolveTerminalEngine(pref, blocksOn, available),
      expected,
      `preference ${pref}, blocks ${blocksOn}, available ${available}`,
    );
  }
});

test("the resolver picks the engine new tabs always got", () => {
  // The rule as it stood before it gave a reason.
  const before = (pref: TerminalEnginePref, blocksOn: boolean, available: boolean) =>
    available && !blocksOn && pref !== "xterm";
  for (const pref of PREFS) {
    for (const blocksOn of [true, false]) {
      for (const available of [true, false]) {
        assert.equal(
          resolveTerminalEngine(pref, blocksOn, available).engine === "native-metal",
          before(pref, blocksOn, available),
          `preference ${pref}, blocks ${blocksOn}, available ${available}`,
        );
      }
    }
  }
});

test("left to itself the resolver reads the stored settings", (t) => {
  t.after(() => localStorage.clear());

  // Nothing stored: the command bar and block headers are on.
  assert.deepEqual(resolveTerminalEngine(undefined, undefined, true), BLOCKS_ON);

  setTerminalBlocksUi(false);
  assert.deepEqual(resolveTerminalEngine(undefined, undefined, true), NATIVE);

  setTerminalEnginePref("xterm");
  assert.deepEqual(resolveTerminalEngine(undefined, undefined, true), CHOSE_XTERM);

  // The test backend has no native engine, like a machine without Metal, so
  // with nothing passed in every new tab is a standard one.
  setTerminalEnginePref("native-metal");
  assert.deepEqual(resolveTerminalEngine(), UNAVAILABLE);
  assert.equal(shouldUseNativeMetal(), false);
});

/** The box of something laid out at `left`, `top`, as the browser gives it. */
function boxAt(left: number, top: number, width: number, height: number) {
  return { left, top, width, height, right: left + width, bottom: top + height };
}

/** A stand-in for a pane's element, laid out at `width` x `height`. */
function pane(width: number, height: number) {
  const box = boxAt(224, 68, width, height);
  let measured = 0;
  const element = {
    getBoundingClientRect: () => {
      measured += 1;
      return box;
    },
    // It is in no pane of a split.
    closest: () => null,
  } as unknown as HTMLElement;
  return {
    element,
    /** How often the controller has measured the element. */
    measured: () => measured,
    /** What the element measures once it has left the page: nothing. */
    leaveThePage: () => {
      Object.assign(box, boxAt(0, 0, 0, 0));
    },
  };
}

/** An element that has left the page, or is not displayed. */
function gone(): HTMLElement {
  const left = pane(608, 717);
  left.leaveThePage();
  return left.element;
}

/** Registers a native session and attaches it to a pane of 608 x 717. */
function attachedSession(sessionId: string) {
  const at = pane(608, 717);
  registerNativeMetalSession(sessionId, {
    onInput: () => undefined,
    onResize: () => undefined,
  });
  attachNativeMetalSession(sessionId, at.element, true, 0);
  return at;
}

const rect = (width: number, height: number) => ({ x: 224, y: 68, width, height });

/** What the native side was told about a session's view, in order. */
function framesOf(sessionId: string) {
  return mockNativeTerminalFrames
    .filter((sent) => sent.sessionId === sessionId)
    .map(({ call, rect: at, visible }) => [call, at, visible]);
}

test("a frame sync attaches first, then sends frames", () => {
  assert.equal(nativeFrameStep(false, true, rect(608, 717)), "attach");
  assert.equal(nativeFrameStep(false, false, rect(0, 0)), "attach");
  assert.equal(nativeFrameStep(true, true, rect(608, 717)), "frame");
});

test("a hidden pane that measures nothing is hidden, not given an empty frame", () => {
  assert.equal(nativeFrameStep(true, false, rect(0, 0)), "hide");
  assert.equal(nativeFrameStep(true, false, rect(608, 0)), "hide");
  assert.equal(nativeFrameStep(true, false, rect(0, 717)), "hide");
  assert.equal(nativeFrameStep(true, false, rect(Number.NaN, Number.NaN)), "hide");
});

test("a hidden pane that still has a size keeps following its frame", () => {
  // A background tab tracks a window resize.
  assert.equal(nativeFrameStep(true, false, rect(900, 500)), "frame");
});

test("a visible pane always sends its frame, however small", () => {
  // The native view must not stay over what is beside a pane that shrank.
  assert.equal(nativeFrameStep(true, true, rect(0, 0)), "frame");
  assert.equal(nativeFrameStep(true, true, rect(608, 12)), "frame");
});

test("hiding a session asks for its view to be hidden and measures nothing", () => {
  const at = attachedSession("hide-1");
  assert.equal(at.measured(), 1);
  assert.equal(mockNativeTerminalVisibility.has("hide-1"), false);

  hideNativeMetalSession("hide-1");

  assert.equal(mockNativeTerminalVisibility.get("hide-1"), false);
  assert.equal(at.measured(), 1);
  assert.deepEqual(framesOf("hide-1"), [["attach", rect(608, 717), true]]);
});

test("hiding a session that has no native view yet asks for nothing", () => {
  registerNativeMetalSession("hide-2", {
    onInput: () => undefined,
    onResize: () => undefined,
  });

  hideNativeMetalSession("hide-2");
  hideNativeMetalSession("never-registered");

  assert.equal(mockNativeTerminalVisibility.has("hide-2"), false);
  assert.equal(mockNativeTerminalVisibility.has("never-registered"), false);
  assert.deepEqual(framesOf("hide-2"), []);
});

test("a hidden session stays hidden when its old element is synced again", () => {
  const at = attachedSession("hide-3");
  hideNativeMetalSession("hide-3");
  mockNativeTerminalVisibility.delete("hide-3");
  at.leaveThePage();

  // A refit of every terminal reaches this session with no new element.
  syncNativeMetalFrame("hide-3");

  assert.equal(mockNativeTerminalVisibility.get("hide-3"), false);
  assert.deepEqual(framesOf("hide-3"), [["attach", rect(608, 717), true]]);
});

test("the frame sync of an unmounted pane hides its view", () => {
  attachedSession("unmount-1");

  syncNativeMetalFrame("unmount-1", gone(), false, 0);

  assert.equal(mockNativeTerminalVisibility.get("unmount-1"), false);
  // An empty rectangle sent as a frame would cost the terminal its grid.
  assert.deepEqual(framesOf("unmount-1"), [["attach", rect(608, 717), true]]);
});

test("the frame sync of a laid-out pane sends its frame and does not hide its view", () => {
  attachedSession("resize-1");

  syncNativeMetalFrame("resize-1", pane(900, 500).element, true, 0);
  syncNativeMetalFrame("resize-1", pane(900, 500).element, false, 0);
  syncNativeMetalFrame("resize-1", gone(), true, 0);

  assert.deepEqual(framesOf("resize-1"), [
    ["attach", rect(608, 717), true],
    ["frame", rect(900, 500), true],
    ["frame", rect(900, 500), false],
    ["frame", { x: 0, y: 0, width: 0, height: 0 }, true],
  ]);
  assert.equal(mockNativeTerminalVisibility.has("resize-1"), false);
});

test("a session synced before it was attached is attached, once", () => {
  registerNativeMetalSession("late-1", {
    onInput: () => undefined,
    onResize: () => undefined,
  });

  syncNativeMetalFrame("late-1", pane(608, 717).element, true, 0);
  syncNativeMetalFrame("late-1", pane(608, 400).element, true, 0);

  assert.deepEqual(framesOf("late-1"), [
    ["attach", rect(608, 717), true],
    ["frame", rect(608, 400), true],
  ]);
});

type Box = ReturnType<typeof boxAt>;

/** A stand-in for a terminal's element inside a pane of a split. */
function inSplit(terminal: Box, splitPane: Box): HTMLElement {
  const marked = { getBoundingClientRect: () => splitPane };
  return {
    getBoundingClientRect: () => terminal,
    closest: (selector: string) =>
      selector === "[data-split-pane]" ? marked : null,
  } as unknown as HTMLElement;
}

test("in a split the view leaves the pane's outermost pixel to the line around it", () => {
  const splitPane = boxAt(224, 68, 608, 717);
  const sent = (terminal: Box, topInsetPx: number) => {
    syncNativeMetalFrame("split-1", inSplit(terminal, splitPane), true, topInsetPx);
    return mockNativeTerminalFrames.at(-1)?.rect;
  };
  attachedSession("split-1");

  assert.deepEqual(
    sent(splitPane, 0),
    { x: 225, y: 69, width: 606, height: 715 },
    "a terminal that fills its pane",
  );
  assert.deepEqual(
    sent(boxAt(224, 68, 608, 600), 0),
    { x: 225, y: 69, width: 606, height: 599 },
    "one with the prompt box under it gives up nothing at the bottom",
  );
  assert.deepEqual(
    sent(splitPane, 44),
    { x: 225, y: 112, width: 606, height: 672 },
    "one that starts below the find bar gives up nothing at the top",
  );
});

test("a terminal in a split that has left the page measures nothing", () => {
  attachedSession("split-2");

  const nowhere = boxAt(0, 0, 0, 0);
  syncNativeMetalFrame("split-2", inSplit(nowhere, nowhere), false, 0);

  assert.equal(mockNativeTerminalVisibility.get("split-2"), false);
  assert.equal(framesOf("split-2").length, 1);
});
