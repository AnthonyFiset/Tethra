// Who gets the keyboard (../focus.ts). The decisions are pure functions and
// are checked here in full; picking a session's input target is checked with
// stand-ins for the editor's textarea and for the terminal registry. What the
// listeners do with the events of a page is checked in focusNet.test.ts.
import assert from "node:assert/strict";
import { afterEach, test } from "node:test";

import {
  focusSessionInput,
  focusSessionInputAfterEvent,
  heldKeyDecision,
  isSessionKey,
  netDecision,
  registerEditor,
  releaseSessionFocus,
  setTerminalAccess,
  settleDecision,
  type NetState,
  type SettleState,
} from "../focus";

const BOOLS = [true, false];

test("the net gives focus back only when nobody has it and nothing speaks against it", () => {
  let restores = 0;
  for (const activeIsBody of BOOLS)
    for (const overlayOpen of BOOLS)
      for (const metaKey of BOOLS)
        for (const pageSelection of BOOLS)
          for (const rememberedUsable of BOOLS)
            for (const activePanel of [true, false, undefined])
              for (const heldKey of [true, false, undefined]) {
                const state: NetState = {
                  activeIsBody,
                  overlayOpen,
                  metaKey,
                  pageSelection,
                  rememberedUsable,
                  activePanel,
                  heldKey,
                };
                const expected =
                  activeIsBody &&
                  !overlayOpen &&
                  !metaKey &&
                  !pageSelection &&
                  heldKey !== true &&
                  (rememberedUsable || activePanel === true)
                    ? "restore"
                    : "skip";
                assert.equal(netDecision(state), expected, JSON.stringify(state));
                if (expected === "restore") restores += 1;
              }
  // 2 x 2 x 2 x 2 x 2 x 3 x 3 rows; 8 of them restore.
  assert.equal(restores, 8);
});

test("the net: each reason to stay out, one at a time", () => {
  const lost: NetState = {
    activeIsBody: true,
    overlayOpen: false,
    metaKey: false,
    pageSelection: false,
    rememberedUsable: true,
  };
  assert.equal(netDecision(lost), "restore");
  // A field, a button or the terminal has the keyboard.
  assert.equal(netDecision({ ...lost, activeIsBody: false }), "skip");
  // A dialog, a menu, the palette or a password field is on screen.
  assert.equal(netDecision({ ...lost, overlayOpen: true }), "skip");
  // A Command chord: Cmd+C must still copy what is selected.
  assert.equal(netDecision({ ...lost, metaKey: true }), "skip");
  // Text is selected in the page; focusing a textarea would drop the selection.
  assert.equal(netDecision({ ...lost, pageSelection: true }), "skip");
  // The Escape that closed a bar is still held and repeats: it must not be typed into the session.
  assert.equal(netDecision({ ...lost, heldKey: true }), "skip");
  assert.equal(netDecision({ ...lost, heldKey: false }), "restore");
  // The lock screen, the home view: nothing to give focus to.
  assert.equal(netDecision({ ...lost, rememberedUsable: false }), "skip");
  assert.equal(netDecision({ ...lost, rememberedUsable: false, activePanel: false }), "skip");
  // No element is remembered, but the visible session has a panel.
  assert.equal(netDecision({ ...lost, rememberedUsable: false, activePanel: true }), "restore");
});

test("a key belongs to a session on its own input, or on the page with nothing open", () => {
  for (const overlayOpen of BOOLS)
    for (const barOpen of BOOLS) {
      // Its editor or its terminal has the keyboard: the key is its own.
      assert.equal(isSessionKey({ aim: "session", overlayOpen, barOpen }), true);
      // A button, a field, a tab has it: never the session's.
      assert.equal(isSessionKey({ aim: "elsewhere", overlayOpen, barOpen }), false);
    }
  // Nothing has it: typing for the session, unless something open has the better claim.
  const page = { aim: "page", overlayOpen: false, barOpen: false } as const;
  assert.equal(isSessionKey(page), true);
  // Settings, the palette, a menu, the lock screen.
  assert.equal(isSessionKey({ ...page, overlayOpen: true }), false);
  // Find or Assist, while its field is switched off.
  assert.equal(isSessionKey({ ...page, barOpen: true }), false);
  assert.equal(isSessionKey({ ...page, overlayOpen: true, barOpen: true }), false);
});

test("only the repeats of a key that went down elsewhere are kept from a session", () => {
  for (const repeat of BOOLS)
    for (const beganInSession of BOOLS)
      for (const aimedAtSession of BOOLS) {
        const state = { repeat, beganInSession, aimedAtSession };
        const expected = repeat && !beganInSession && aimedAtSession ? "drop" : "type";
        assert.equal(heldKeyDecision(state), expected, JSON.stringify(state));
      }
  // Escape held in Find: the first key-down closed it, the session has the keyboard.
  assert.equal(
    heldKeyDecision({ repeat: true, beganInSession: false, aimedAtSession: true }),
    "drop",
  );
});

test("a phase change takes focus only from the session itself or from nobody", () => {
  let takes = 0;
  for (const active of BOOLS)
    for (const focusIsOwn of BOOLS)
      for (const focusIsNowhere of BOOLS)
        for (const overlayOpen of BOOLS)
          for (const pageSelection of BOOLS)
            for (const activated of [false, undefined])
              for (const focusInOtherField of [true, false, undefined]) {
                const state: SettleState = {
                  active,
                  focusIsOwn,
                  focusIsNowhere,
                  overlayOpen,
                  pageSelection,
                  activated,
                  focusInOtherField,
                };
                const expected =
                  active && (focusIsOwn || (focusIsNowhere && !overlayOpen && !pageSelection))
                    ? "take"
                    : "leave";
                assert.equal(settleDecision(state), expected, JSON.stringify(state));
                if (expected === "take") takes += 1;
              }
  // 9 of the 32 focus situations, each asked 6 ways.
  assert.equal(takes, 54);
});

test("a pane that has just become the active one also takes focus from another session and from a button", () => {
  let takes = 0;
  for (const active of BOOLS)
    for (const focusIsOwn of BOOLS)
      for (const focusIsNowhere of BOOLS)
        for (const overlayOpen of BOOLS)
          for (const pageSelection of BOOLS)
            for (const focusInOtherField of BOOLS) {
              const state: SettleState = {
                active,
                focusIsOwn,
                focusIsNowhere,
                overlayOpen,
                pageSelection,
                activated: true,
                focusInOtherField,
              };
              let expected: "take" | "leave";
              if (!active) expected = "leave";
              else if (focusIsOwn) expected = "take";
              else if (overlayOpen) expected = "leave";
              else if (focusIsNowhere) expected = pageSelection ? "leave" : "take";
              else expected = focusInOtherField ? "leave" : "take";
              assert.equal(settleDecision(state), expected, JSON.stringify(state));
              if (expected === "take") takes += 1;
            }
  // 16 with its own focus, 2 from nobody, 2 from something on screen that is not a field.
  assert.equal(takes, 20);

  // Something else on screen has focus when the pane is chosen.
  const chosen: SettleState = {
    active: true,
    focusIsOwn: false,
    focusIsNowhere: false,
    overlayOpen: false,
    pageSelection: false,
    activated: true,
    focusInOtherField: false,
  };
  // Another session's terminal, a tab, a button: choosing the pane is choosing where to type.
  assert.equal(settleDecision(chosen), "take");
  // The user is typing in Find, in Assist, in a form: that field keeps the keyboard.
  assert.equal(settleDecision({ ...chosen, focusInOtherField: true }), "leave");
  // A dialog, a menu, the palette or a password field is on screen.
  assert.equal(settleDecision({ ...chosen, overlayOpen: true }), "leave");
  // The same situation at a phase change: the other session keeps the keyboard.
  assert.equal(settleDecision({ ...chosen, activated: false }), "leave");
});

test("a phase change never takes focus from another field", () => {
  // Focus is in the Find field, the Assist field, a form: not the session's own, not nowhere.
  const elsewhere: SettleState = {
    active: true,
    focusIsOwn: false,
    focusIsNowhere: false,
    overlayOpen: false,
    pageSelection: false,
  };
  assert.equal(settleDecision(elsewhere), "leave");
  assert.equal(settleDecision({ ...elsewhere, overlayOpen: true }), "leave");
  // The session's own editor or terminal has it: moving between the two is the session's business.
  assert.equal(settleDecision({ ...elsewhere, focusIsOwn: true }), "take");
  assert.equal(settleDecision({ ...elsewhere, focusIsOwn: true, overlayOpen: true }), "take");
  // Nobody has it, but a dialog is open or text is selected: leave it.
  assert.equal(settleDecision({ ...elsewhere, focusIsNowhere: true }), "take");
  assert.equal(settleDecision({ ...elsewhere, focusIsNowhere: true, overlayOpen: true }), "leave");
  assert.equal(settleDecision({ ...elsewhere, focusIsNowhere: true, pageSelection: true }), "leave");
  // A pane that is not the active one never claims the keyboard.
  assert.equal(settleDecision({ ...elsewhere, active: false, focusIsOwn: true }), "leave");
  assert.equal(settleDecision({ ...elsewhere, active: false, focusIsNowhere: true }), "leave");
});

// ---- picking a session's input target, with stand-ins ----------------------

interface FakeArea {
  el: HTMLTextAreaElement;
  focusCalls: Array<FocusOptions | undefined>;
  /** How many times the element was asked to give up focus. */
  blurs(): number;
  set(change: { connected?: boolean; displayed?: boolean; hiddenPane?: boolean; takesFocus?: boolean }): void;
}

/** One page: whichever stand-in was focused last is its active element. */
function fakePage(): { area(): FakeArea; active(): unknown } {
  let active: unknown = null;
  const page = { get activeElement() { return active; } };
  return {
    active: () => active,
    area() {
      const state = { connected: true, displayed: true, hiddenPane: false, takesFocus: true };
      const focusCalls: Array<FocusOptions | undefined> = [];
      let blurs = 0;
      const el = {
        ownerDocument: page,
        get isConnected() { return state.connected; },
        get offsetParent() { return state.displayed ? {} : null; },
        closest(selector: string) {
          assert.match(selector, /aria-hidden/);
          return state.hiddenPane ? {} : null;
        },
        focus(options?: FocusOptions) {
          focusCalls.push(options);
          if (state.takesFocus) active = el;
        },
        blur() {
          blurs += 1;
          if (active === el) active = null;
        },
      };
      return {
        el: el as unknown as HTMLTextAreaElement,
        focusCalls,
        blurs: () => blurs,
        set: (change) => Object.assign(state, change),
      };
    },
  };
}

/** A registry in which the named sessions have a terminal. */
function fakeTerminals(...sessions: string[]): { focused: string[]; restore: () => void } {
  const focused: string[] = [];
  const restore = setTerminalAccess({
    focus(sessionId) {
      if (!sessions.includes(sessionId)) return false;
      focused.push(sessionId);
      return true;
    },
    textarea: () => undefined,
  });
  return { focused, restore };
}

const cleanups: Array<() => void> = [];
afterEach(() => {
  while (cleanups.length > 0) cleanups.pop()?.();
});

test("a session without a panel gets its terminal, and an unknown session gets nothing", () => {
  const terminals = fakeTerminals("s1");
  cleanups.push(terminals.restore);
  assert.equal(focusSessionInput("s1"), "terminal");
  assert.deepEqual(terminals.focused, ["s1"]);
  assert.equal(focusSessionInput("nobody"), "none");
  assert.deepEqual(terminals.focused, ["s1"]);
});

test("at a prompt the editor gets the keyboard; otherwise the terminal does", () => {
  const terminals = fakeTerminals("s1");
  cleanups.push(terminals.restore);
  const page = fakePage();
  const area = page.area();
  let wantsKeys = true;
  cleanups.push(registerEditor("s1", area.el, () => wantsKeys));

  assert.equal(focusSessionInput("s1"), "editor");
  assert.equal(page.active(), area.el);
  assert.deepEqual(area.focusCalls, [{ preventScroll: true }]);
  assert.deepEqual(terminals.focused, []);

  // A command is running, a password is asked for, the session is offline.
  wantsKeys = false;
  assert.equal(focusSessionInput("s1"), "terminal");
  assert.deepEqual(terminals.focused, ["s1"]);
  assert.equal(area.focusCalls.length, 1);
});

test("an editor that cannot take focus hands over to the terminal", () => {
  for (const change of [
    { connected: false },
    { displayed: false },
    { hiddenPane: true },
    { takesFocus: false },
  ]) {
    const terminals = fakeTerminals("s1");
    const page = fakePage();
    const area = page.area();
    const unregister = registerEditor("s1", area.el, () => true);
    area.set(change);
    assert.equal(focusSessionInput("s1"), "terminal", JSON.stringify(change));
    assert.deepEqual(terminals.focused, ["s1"], JSON.stringify(change));
    unregister();
    terminals.restore();
  }
});

test("an editor in a hidden pane is not even tried", () => {
  const terminals = fakeTerminals("s1");
  cleanups.push(terminals.restore);
  const page = fakePage();
  const area = page.area();
  cleanups.push(registerEditor("s1", area.el, () => true));
  area.set({ hiddenPane: true });
  focusSessionInput("s1");
  assert.deepEqual(area.focusCalls, []);
});

test("sessions do not share an editor, and a removed editor is forgotten", () => {
  const terminals = fakeTerminals("s1", "s2");
  cleanups.push(terminals.restore);
  const page = fakePage();
  const one = page.area();
  const two = page.area();
  const unregisterOne = registerEditor("s1", one.el, () => true);
  cleanups.push(registerEditor("s2", two.el, () => true));

  assert.equal(focusSessionInput("s2"), "editor");
  assert.equal(page.active(), two.el);
  assert.equal(focusSessionInput("s1"), "editor");
  assert.equal(page.active(), one.el);

  unregisterOne();
  assert.equal(focusSessionInput("s1"), "terminal");
  assert.equal(focusSessionInput("s2"), "editor");
});

test("removing an old registration leaves the newer one of the same session in place", () => {
  // A panel that mounts twice registers twice and removes the first registration last.
  const terminals = fakeTerminals("s1");
  cleanups.push(terminals.restore);
  const page = fakePage();
  const first = page.area();
  const second = page.area();
  const unregisterFirst = registerEditor("s1", first.el, () => true);
  const unregisterSecond = registerEditor("s1", second.el, () => true);
  unregisterFirst();
  assert.equal(focusSessionInput("s1"), "editor");
  assert.equal(page.active(), second.el);
  unregisterSecond();
  assert.equal(focusSessionInput("s1"), "terminal");
});

/** A registry in which each named session's terminal reads keys from the given stand-in. */
function fakeTerminalAreas(areas: Record<string, FakeArea>): () => void {
  return setTerminalAccess({
    focus(sessionId) {
      const area = areas[sessionId];
      if (!area) return false;
      area.el.focus();
      return true;
    },
    textarea: (sessionId) => areas[sessionId]?.el,
  });
}

test("a pane the user stops typing in lets go of the keyboard, on its editor or on its terminal", () => {
  const page = fakePage();
  const editor = page.area();
  const terminal = page.area();
  cleanups.push(fakeTerminalAreas({ s1: terminal }));
  let wantsKeys = true;
  cleanups.push(registerEditor("s1", editor.el, () => wantsKeys));

  // At a prompt the editor has it.
  assert.equal(focusSessionInput("s1"), "editor");
  assert.equal(releaseSessionFocus("s1"), true);
  assert.equal(page.active(), null);
  assert.deepEqual([editor.blurs(), terminal.blurs()], [1, 0]);

  // A program is running: the terminal has it.
  wantsKeys = false;
  assert.equal(focusSessionInput("s1"), "terminal");
  assert.equal(page.active(), terminal.el);
  assert.equal(releaseSessionFocus("s1"), true);
  assert.equal(page.active(), null);
  assert.deepEqual([editor.blurs(), terminal.blurs()], [1, 1]);

  // Nothing of the session has it any more: nothing to let go.
  assert.equal(releaseSessionFocus("s1"), false);
  assert.deepEqual([editor.blurs(), terminal.blurs()], [1, 1]);
});

test("a session without a panel lets go of its terminal", () => {
  // A full-screen program, or the panel turned off: no editor is registered.
  const page = fakePage();
  const terminal = page.area();
  cleanups.push(fakeTerminalAreas({ s1: terminal }));
  assert.equal(focusSessionInput("s1"), "terminal");
  assert.equal(releaseSessionFocus("s1"), true);
  assert.equal(page.active(), null);
  assert.equal(terminal.blurs(), 1);
});

test("letting go never takes the keyboard from another session or another field", () => {
  const page = fakePage();
  const editorOne = page.area();
  const terminalOne = page.area();
  const editorTwo = page.area();
  const terminalTwo = page.area();
  const field = page.area();
  cleanups.push(fakeTerminalAreas({ s1: terminalOne, s2: terminalTwo }));
  cleanups.push(registerEditor("s1", editorOne.el, () => true));
  let twoWantsKeys = true;
  cleanups.push(registerEditor("s2", editorTwo.el, () => twoWantsKeys));

  // The other session's editor, then its terminal, then a field of the page.
  assert.equal(focusSessionInput("s2"), "editor");
  assert.equal(releaseSessionFocus("s1"), false);
  assert.equal(page.active(), editorTwo.el);

  twoWantsKeys = false;
  assert.equal(focusSessionInput("s2"), "terminal");
  assert.equal(releaseSessionFocus("s1"), false);
  assert.equal(page.active(), terminalTwo.el);

  field.el.focus();
  assert.equal(releaseSessionFocus("s1"), false);
  assert.equal(releaseSessionFocus("s2"), false);
  assert.equal(page.active(), field.el);

  // A session nobody knows.
  assert.equal(releaseSessionFocus("nobody"), false);
  for (const area of [editorOne, terminalOne, editorTwo, terminalTwo, field]) {
    assert.equal(area.blurs(), 0);
  }
});

test("a handler can ask for focus once its event is over, and nothing moves before that", async () => {
  const terminals = fakeTerminals("s1");
  cleanups.push(terminals.restore);
  focusSessionInputAfterEvent("s1");
  // Still inside the handler: the rest of the key press must not find the terminal focused.
  assert.deepEqual(terminals.focused, []);
  await new Promise((resolve) => setTimeout(resolve, 0));
  assert.deepEqual(terminals.focused, ["s1"]);
});
