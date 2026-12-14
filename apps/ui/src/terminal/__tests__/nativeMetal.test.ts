// The native Metal controller (../nativeMetal.ts) decides which engine a new
// tab gets and tells the native side where each pane is. Nothing here needs a
// DOM: a pane's element is stood in for by an object that answers
// getBoundingClientRect and closest, which is all the controller asks of it.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  mockNativeInputWritten,
  mockNativePaste,
  mockNativeTerminalFrames,
  mockNativeTerminalVisibility,
  mockPumpEvent,
  type NativeClipboardNotice,
  type NativePasteOutcome,
  type NativeTerminalAction,
} from "../../lib/ipc.mock";
import {
  setTerminalBlocksUi,
  setTerminalEnginePref,
  type TerminalEnginePref,
} from "../../lib/prefs";
import {
  attachNativeMetalSession,
  bindNativeGlobalHandlers,
  currentNativeTerminalConfig,
  disposeNativeMetalSession,
  getNativeMetalCwd,
  getNativeMetalGitBranch,
  handleNativeTerminalEvent,
  hideNativeMetalSession,
  isNativeMetalFocusedInWindow,
  nativeFrameStep,
  pasteNativeMetalText,
  registerNativeMetalSession,
  resolveTerminalEngine,
  setNativeClipboardNoticeHandler,
  setNativeInputErrorHandler,
  setNativeMetalSafetyPrefsSource,
  setNativePasteConfirm,
  shouldUseNativeMetal,
  syncNativeMetalFrame,
  type EngineResolution,
  type NativePasteQuestion,
} from "../nativeMetal";
import { dismissNotice, getNotices, pushNotice } from "../notices";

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

// ---------------------------------------------------------------- pasting

/** Held: the text is what would be written, without the last line end. */
const HELD: NativePasteOutcome = {
  kind: "needsConfirm",
  text: "id\nwhoami",
  lines: 2,
  bytes: 9,
  removed: 0,
  reasons: ["multiline"],
};
const SENT: NativePasteOutcome = { kind: "sent", bytes: 21 };

/** A registered session, with the paste mock and the question handler cleared. */
function pasteSession(sessionId: string): string {
  registerNativeMetalSession(sessionId, {
    onInput: () => undefined,
    onResize: () => undefined,
  });
  mockNativePaste.calls.length = 0;
  mockNativePaste.answers.length = 0;
  mockNativeInputWritten.calls.length = 0;
  mockNativeInputWritten.answers.length = 0;
  setNativePasteConfirm(null);
  return sessionId;
}

test("a paste the engine holds back is put to the user and sent when they agree", async () => {
  const id = pasteSession("paste-1");
  const asked: NativePasteQuestion[] = [];
  setNativePasteConfirm((question) => {
    asked.push(question);
    return true;
  });
  mockNativePaste.answers.push(HELD, SENT);

  const outcome = await pasteNativeMetalText(id, "id\x03\nwhoami\n");

  assert.deepEqual(outcome, SENT);
  assert.deepEqual(asked, [
    { sessionId: id, text: "id\nwhoami", lines: 2, bytes: 9, removed: 0, reasons: ["multiline"] },
  ]);
  // The second call carries the text they were shown and what they agreed to.
  assert.deepEqual(mockNativePaste.calls, [
    { sessionId: id, text: "id\x03\nwhoami\n", confirmed: [] },
    { sessionId: id, text: "id\nwhoami", confirmed: ["multiline"] },
  ]);
});

test("a held paste is not sent when the user says no, or cannot be asked properly", async () => {
  const answers: Array<() => boolean | Promise<boolean>> = [
    () => false,
    () => Promise.resolve(false),
    () => {
      throw new Error("the dialog failed");
    },
    () => Promise.reject(new Error("the dialog failed")),
    // Only true is a yes.
    () => "yes" as unknown as boolean,
  ];
  for (const [index, answer] of answers.entries()) {
    const id = pasteSession(`paste-no-${index}`);
    setNativePasteConfirm(answer);
    mockNativePaste.answers.push(HELD, SENT);

    const outcome = await pasteNativeMetalText(id, "id\nwhoami\n");

    assert.deepEqual(outcome, HELD, `answer ${index}`);
    assert.equal(mockNativePaste.calls.length, 1, `answer ${index}`);
  }
});

test("a reason that turns up while the user reads is asked about too", async () => {
  const id = pasteSession("paste-again");
  const asked: string[][] = [];
  setNativePasteConfirm((question) => {
    asked.push(question.reasons);
    return true;
  });
  const large: NativePasteOutcome = { ...HELD, reasons: ["large"] };
  const controls: NativePasteOutcome = { ...HELD, reasons: ["multiline", "controlsRemoved", "tab"] };
  mockNativePaste.answers.push(large, controls, SENT);

  assert.deepEqual(await pasteNativeMetalText(id, "text"), SENT);
  assert.deepEqual(asked, [["large"], ["multiline", "controlsRemoved", "tab"]]);
  assert.deepEqual(
    mockNativePaste.calls.map((call) => call.confirmed),
    [[], ["large"], ["large", "multiline", "controlsRemoved", "tab"]],
  );

  // An engine that never stops asking is given up on.
  const stuck = pasteSession("paste-stuck");
  let questions = 0;
  setNativePasteConfirm(() => {
    questions += 1;
    return true;
  });
  mockNativePaste.answers.push(HELD, HELD, HELD, HELD, HELD, HELD);
  assert.deepEqual(await pasteNativeMetalText(stuck, "text"), HELD);
  assert.equal(questions, 3);
  assert.equal(mockNativePaste.calls.length, 4);
});

test("what the user agreed to for a text before it came here is not asked again", async () => {
  const id = pasteSession("paste-agreed");
  const asked: string[][] = [];
  setNativePasteConfirm((question) => {
    asked.push(question.reasons);
    return false;
  });
  // Frozen: what is handed over belongs to whoever handed it over.
  const agreedTo = Object.freeze(["multiline", "tab"] as const);
  mockNativePaste.answers.push(SENT);
  assert.deepEqual(await pasteNativeMetalText(id, "id\nwhoami", agreedTo), SENT);
  assert.deepEqual(asked, []);
  assert.deepEqual(mockNativePaste.calls, [
    { sessionId: id, text: "id\nwhoami", confirmed: ["multiline", "tab"] },
  ]);

  // A reason they have not heard is still theirs to answer, and their no holds.
  mockNativePaste.calls.length = 0;
  const large: NativePasteOutcome = { ...HELD, reasons: ["large"] };
  mockNativePaste.answers.push(large, SENT);
  assert.deepEqual(await pasteNativeMetalText(id, "id\nwhoami", agreedTo), large);
  assert.deepEqual(asked, [["large"]]);
  assert.equal(mockNativePaste.calls.length, 1);

  // Nobody can have agreed to the clipboard, which only the engine has read.
  mockNativePaste.calls.length = 0;
  mockNativePaste.answers.length = 0;
  mockNativePaste.answers.push(HELD);
  assert.deepEqual(await pasteNativeMetalText(id, undefined, agreedTo), HELD);
  assert.deepEqual(mockNativePaste.calls, [{ sessionId: id, text: null, confirmed: [] }]);
});

test("with nothing named to ask, a held paste goes ahead with its reasons", async () => {
  const id = pasteSession("paste-unasked");
  mockNativePaste.answers.push(HELD, SENT);

  assert.deepEqual(await pasteNativeMetalText(id, "id\nwhoami\n"), SENT);
  assert.deepEqual(mockNativePaste.calls[1], {
    sessionId: id,
    text: "id\nwhoami",
    confirmed: ["multiline"],
  });
});

test("a paste that needs no question is one call, and no session is no call", async () => {
  const id = pasteSession("paste-plain");
  let questions = 0;
  setNativePasteConfirm(() => {
    questions += 1;
    return true;
  });
  mockNativePaste.answers.push(SENT);
  assert.deepEqual(await pasteNativeMetalText(id, "ls"), SENT);
  // No text means the clipboard, which the engine reads itself.
  mockNativePaste.answers.push(SENT);
  assert.deepEqual(await pasteNativeMetalText(id), SENT);
  assert.deepEqual(mockNativePaste.calls, [
    { sessionId: id, text: "ls", confirmed: [] },
    { sessionId: id, text: null, confirmed: [] },
  ]);
  assert.equal(questions, 0);

  mockNativePaste.calls.length = 0;
  assert.deepEqual(await pasteNativeMetalText("paste-unknown", "ls"), { kind: "noSession" });
  assert.equal(mockNativePaste.calls.length, 0);
});

test("a paste is over when the PTY has taken it", async () => {
  const id = pasteSession("paste-taken");
  let taken = (): void => undefined;
  mockNativeInputWritten.answers.push(
    () => new Promise<void>((resolve) => (taken = resolve)),
  );
  mockNativePaste.answers.push(SENT);
  let over = false;
  const paste = pasteNativeMetalText(id, "make").then((outcome) => {
    over = true;
    return outcome;
  });
  await new Promise((resolve) => setTimeout(resolve, 0));
  // The engine has sent it, but an Enter that goes straight to the PTY now
  // would get there first.
  assert.equal(mockNativePaste.calls.length, 1);
  assert.equal(over, false);
  taken();
  assert.deepEqual(await paste, SENT);
  assert.deepEqual(mockNativeInputWritten.calls, [id]);

  // A paste the PTY did not take is not `sent`: no Enter may follow it.
  mockNativePaste.answers.push(SENT);
  mockNativeInputWritten.answers.push(() => Promise.reject(new Error("the PTY is gone")));
  await assert.rejects(pasteNativeMetalText(id, "make"), /the PTY is gone/);
});

test("only a paste that was sent is waited for", async () => {
  const id = pasteSession("paste-unsent");
  setNativePasteConfirm(() => false);
  const unsent: NativePasteOutcome[] = [
    HELD,
    { kind: "empty" },
    { kind: "noSession" },
    { kind: "tooLarge", bytes: 67_108_865 },
  ];
  for (const outcome of unsent) {
    mockNativePaste.answers.push(outcome);
    assert.deepEqual(await pasteNativeMetalText(id, "make"), outcome);
  }
  assert.deepEqual(mockNativeInputWritten.calls, []);
});

test("an empty text pastes nothing, and never the clipboard instead", async () => {
  const id = pasteSession("paste-empty");
  mockNativePaste.answers.push(SENT);
  assert.deepEqual(await pasteNativeMetalText(id, ""), { kind: "empty" });
  assert.deepEqual(mockNativePaste.calls, []);
});

test("a paste the view held back from its context menu is asked about here", async () => {
  const id = pasteSession("paste-menu");
  const forwarded: string[] = [];
  bindNativeGlobalHandlers({ onAction: (_session, action) => forwarded.push(action.kind) });
  const asked: NativePasteQuestion[] = [];
  setNativePasteConfirm((question) => {
    asked.push(question);
    return true;
  });
  mockNativePaste.answers.push(HELD, SENT);

  handleNativeTerminalEvent({ kind: "action", sessionId: id, action: { kind: "paste" } });
  handleNativeTerminalEvent({ kind: "action", sessionId: id, action: { kind: "find" } });
  await new Promise((resolve) => setTimeout(resolve, 0));

  assert.deepEqual(forwarded, ["find"]);
  assert.equal(asked.length, 1);
  assert.deepEqual(mockNativePaste.calls, [
    { sessionId: id, text: null, confirmed: [] },
    { sessionId: id, text: "id\nwhoami", confirmed: ["multiline"] },
  ]);
  bindNativeGlobalHandlers({});
});

test("the engine is told to ask about several lines unless that is switched off", () => {
  setNativeMetalSafetyPrefsSource(null);
  assert.equal(currentNativeTerminalConfig().confirmMultilinePaste, true);

  setNativeMetalSafetyPrefsSource(() => ({ confirmMultilinePaste: false }));
  assert.equal(currentNativeTerminalConfig().confirmMultilinePaste, false);

  // Anything but a stored false leaves the question on.
  for (const stored of [undefined, null, 0, "", "false", "no"]) {
    setNativeMetalSafetyPrefsSource(() => ({ confirmMultilinePaste: stored }));
    assert.equal(currentNativeTerminalConfig().confirmMultilinePaste, true, String(stored));
  }
  setNativeMetalSafetyPrefsSource(() => {
    throw new Error("the settings could not be read");
  });
  assert.equal(currentNativeTerminalConfig().confirmMultilinePaste, true);
  setNativeMetalSafetyPrefsSource(null);
});

// ------------------------------------------------------------- lost input

test("input that did not reach the PTY is passed on to be shown", (t) => {
  const id = pasteSession("input-1");
  const lost = { kind: "inputError", sessionId: id, message: "the PTY is gone" } as const;
  const logged = t.mock.method(console, "warn", (..._said: unknown[]) => undefined);

  // With nothing named to show it, it is not dropped without a word.
  setNativeInputErrorHandler(null);
  handleNativeTerminalEvent(lost);
  assert.equal(logged.mock.callCount(), 1);
  assert.ok(logged.mock.calls[0]!.arguments.includes("the PTY is gone"));

  const shown: Array<[string, string]> = [];
  setNativeInputErrorHandler((sessionId, message) => shown.push([sessionId, message]));
  handleNativeTerminalEvent(lost);
  // Every window hears it, and the one that shows the session tells the user.
  handleNativeTerminalEvent({ ...lost, sessionId: "input-elsewhere" });
  assert.deepEqual(shown, [[id, "the PTY is gone"]]);
  assert.equal(logged.mock.callCount(), 1);

  // A message that cannot be shown does not stop the events behind it.
  setNativeInputErrorHandler(() => {
    throw new Error("the message could not be shown");
  });
  handleNativeTerminalEvent(lost);
  setNativeInputErrorHandler(null);
});

test("a paste from the context menu that is too large is said to be", async () => {
  const id = pasteSession("input-2");
  const shown: Array<[string, string]> = [];
  setNativeInputErrorHandler((sessionId, message) => shown.push([sessionId, message]));
  const pastes: NativePasteOutcome[] = [
    { kind: "tooLarge", bytes: 67_108_865 },
    SENT,
    { kind: "empty" },
  ];
  for (const outcome of pastes) {
    mockNativePaste.answers.push(outcome);
    handleNativeTerminalEvent({ kind: "action", sessionId: id, action: { kind: "paste" } });
    await new Promise((resolve) => setTimeout(resolve, 0));
  }
  assert.deepEqual(shown, [[id, "the text on the clipboard is too large to paste"]]);
  setNativeInputErrorHandler(null);
});

// -------------------------------------------------------------- clipboard

test("programs may write the clipboard and not read it unless the setting says otherwise", () => {
  setNativeMetalSafetyPrefsSource(null);
  assert.equal(currentNativeTerminalConfig().osc52, "write");

  for (const stored of ["off", "write", "readWrite"]) {
    setNativeMetalSafetyPrefsSource(() => ({ osc52: stored }));
    assert.equal(currentNativeTerminalConfig().osc52, stored);
  }
  // A value that is none of the three never opens the clipboard to reading.
  for (const stored of ["readwrite", "READWRITE", "everything", "", true, 2, null, undefined, {}]) {
    setNativeMetalSafetyPrefsSource(() => ({ osc52: stored }));
    assert.equal(currentNativeTerminalConfig().osc52, "write", JSON.stringify(stored));
  }
  setNativeMetalSafetyPrefsSource(() => {
    throw new Error("the settings could not be read");
  });
  assert.equal(currentNativeTerminalConfig().osc52, "write");
  setNativeMetalSafetyPrefsSource(null);
});

test("what a program did with the clipboard is passed on to be shown", () => {
  const id = pasteSession("clipboard-1");
  const shown: Array<[string, NativeClipboardNotice]> = [];
  const notices: NativeClipboardNotice[] = [
    { kind: "written", chars: 5, bytes: 5 },
    { kind: "writeRefused", bytes: 5 },
    { kind: "writeTooLarge", bytes: 10_000_000 },
    { kind: "writeFailed", bytes: 5 },
    { kind: "read", bytes: 6 },
    { kind: "readTooLarge", bytes: 2_000_000 },
    { kind: "readRefused" },
  ];

  // With nothing named to show it, an event is taken and goes no further.
  setNativeClipboardNoticeHandler(null);
  handleNativeTerminalEvent({ kind: "clipboard", sessionId: id, notice: notices[0] });

  setNativeClipboardNoticeHandler((sessionId, notice) => shown.push([sessionId, notice]));
  for (const notice of notices) {
    handleNativeTerminalEvent({ kind: "clipboard", sessionId: id, notice });
  }
  // A session this window does not show is another window's to tell about.
  handleNativeTerminalEvent({ kind: "clipboard", sessionId: "clipboard-elsewhere", notice: notices[0] });
  assert.deepEqual(shown, notices.map((notice) => [id, notice]));

  // A notice that cannot be shown does not stop the events behind it.
  setNativeClipboardNoticeHandler(() => {
    throw new Error("the notice could not be shown");
  });
  handleNativeTerminalEvent({ kind: "clipboard", sessionId: id, notice: notices[0] });
  setNativeClipboardNoticeHandler(null);
});

// ---------------------------------------------------------------- actions

test("a native session has the directory and the branch its shell reports", () => {
  const id = "native-place";
  const told: string[] = [];
  registerNativeMetalSession(id, {
    onInput: () => {},
    onResize: () => {},
    onCwd: (cwd) => told.push(`in ${cwd}`),
    onGitBranch: (branch) => told.push(`on ${branch || "no branch"}`),
  });
  const cwd = (path: string) =>
    mockPumpEvent(id, { kind: "cwd", host: "mac", path, verified: true });
  const branch = (name: string | null) =>
    mockPumpEvent(id, { kind: "branch", name, detached: false, verified: true });

  cwd("/srv/app");
  branch("main");
  assert.deepEqual(told.splice(0), ["in /srv/app", "on main"]);
  assert.equal(getNativeMetalCwd(id), "/srv/app");
  assert.equal(getNativeMetalGitBranch(id), "main");

  // The engine says it in its own words.
  handleNativeTerminalEvent({ kind: "cwd", sessionId: id, cwd: "/srv" });
  handleNativeTerminalEvent({ kind: "gitBranch", sessionId: id, branch: "dev" });
  assert.deepEqual(told.splice(0), ["in /srv", "on dev"]);

  // Out of the repository: the label goes.
  branch(null);
  assert.deepEqual(told.splice(0), ["on no branch"]);
  assert.equal(getNativeMetalGitBranch(id), "");

  // A session of the other engine is not this module's.
  mockPumpEvent("not-native", { kind: "cwd", host: "", path: "/", verified: false });
  assert.deepEqual(told, []);
});

test("what is chosen in a view happens only in the window that shows it", () => {
  const id = "action-1";
  registerNativeMetalSession(id, {
    onInput: () => undefined,
    onResize: () => undefined,
  });
  const actions: NativeTerminalAction[] = [
    { kind: "assist", selection: null },
    { kind: "find" },
    { kind: "splitRight" },
    { kind: "splitDown" },
    { kind: "closeTab" },
    { kind: "zoomDelta", delta: 1 },
    { kind: "zoomReset" },
    { kind: "switchTab", index: 2 },
  ];
  const acted: Array<[string, string]> = [];
  bindNativeGlobalHandlers({
    onAction: (sessionId, action) => acted.push([sessionId, action.kind]),
  });
  try {
    for (const action of actions) {
      handleNativeTerminalEvent({ kind: "action", sessionId: id, action });
      // The same event as another window's view sends it. Closing a tab
      // there must not close the tab that is in front here.
      handleNativeTerminalEvent({ kind: "action", sessionId: "action-elsewhere", action });
    }
    assert.deepEqual(acted, actions.map((action) => [id, action.kind]));
  } finally {
    bindNativeGlobalHandlers({});
  }
});

// ------------------------------------------------------------------ focus

test("a native pane counts as focused from the view's word, whatever the page says", () => {
  const id = "focus-1";
  registerNativeMetalSession(id, {
    onInput: () => undefined,
    onResize: () => undefined,
  });
  bindNativeGlobalHandlers({});
  // What WebKit tells the page while a native view beside the web view has
  // the keyboard: the page is not focused, though its window is the one the
  // user is working in. The menu commands of that window rest on this answer.
  const page = globalThis as { document?: unknown };
  page.document = { activeElement: null, body: null, hasFocus: () => false };
  try {
    assert.equal(isNativeMetalFocusedInWindow(), false);
    handleNativeTerminalEvent({ kind: "focused", sessionId: id });
    assert.equal(isNativeMetalFocusedInWindow(), true);

    // The view says so when it loses the keyboard, also when its window does:
    // a menu command chosen in another window is not for this one.
    handleNativeTerminalEvent({ kind: "blurred", sessionId: id });
    assert.equal(isNativeMetalFocusedInWindow(), false);

    // Every window hears of every view. One this window does not show is
    // not its own, and losing it does not take the keyboard from its own.
    handleNativeTerminalEvent({ kind: "focused", sessionId: "focus-elsewhere" });
    assert.equal(isNativeMetalFocusedInWindow(), false);
    handleNativeTerminalEvent({ kind: "focused", sessionId: id });
    handleNativeTerminalEvent({ kind: "blurred", sessionId: "focus-elsewhere" });
    assert.equal(isNativeMetalFocusedInWindow(), true);
    handleNativeTerminalEvent({ kind: "blurred", sessionId: id });
  } finally {
    delete page.document;
  }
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

test("a terminal that can no longer be drawn is told of once", () => {
  const sessionId = "native-render-fault";
  registerNativeMetalSession(sessionId, { onInput() {}, onResize() {} });
  const said = () => getNotices(sessionId).map(({ key, tone }) => `${key} ${tone}`);

  handleNativeTerminalEvent({ kind: "renderFault", sessionId });
  assert.deepEqual(said(), ["render-fault warning"]);
  dismissNotice(sessionId, "render-fault");
  // It is tried again after a change of size, and may fail again.
  handleNativeTerminalEvent({ kind: "renderFault", sessionId });
  assert.deepEqual(said(), []);

  // Every window hears the event; only the one that shows the terminal says it.
  handleNativeTerminalEvent({ kind: "renderFault", sessionId: "somewhere-else" });
  assert.deepEqual(getNotices("somewhere-else"), []);
  disposeNativeMetalSession(sessionId);
});

test("what nobody saw before does not crowd out that a terminal is no longer drawn", () => {
  const sessionId = "native-old-notices";
  registerNativeMetalSession(sessionId, { onInput() {}, onResize() {} });
  // The native view covers the page, so these wait for as long as it is drawn.
  for (const key of ["osc52-read", "osc52-write"]) {
    pushNotice({ sessionId, key, tone: "info", text: "A program used the clipboard" });
  }
  handleNativeTerminalEvent({ kind: "renderFault", sessionId });
  assert.deepEqual(
    getNotices(sessionId).map(({ key }) => key),
    ["render-fault"],
  );
  disposeNativeMetalSession(sessionId);
  assert.deepEqual(getNotices(sessionId), []);
});

test("what is said of a native terminal goes with it", () => {
  const sessionId = "native-notices";
  registerNativeMetalSession(sessionId, { onInput() {}, onResize() {} });
  pushNotice({ sessionId, key: "osc52-read", tone: "info", text: "A program read the clipboard" });
  assert.equal(getNotices(sessionId).length, 1);
  disposeNativeMetalSession(sessionId);
  assert.deepEqual(getNotices(sessionId), []);
  pushNotice({ sessionId, key: "osc52-read", tone: "info", text: "A program read the clipboard" });
  assert.deepEqual(getNotices(sessionId), []);
});
