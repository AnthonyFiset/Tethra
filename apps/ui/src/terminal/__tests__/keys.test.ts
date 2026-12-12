// What a key press or a click in the terminal sends to the program: real
// xterm.js behind Tethra's own key handler, with the events a Mac's web view
// makes of real keyboard layouts (pure/__tests__/optionKeyVectors.json).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { resetPref, setPref } from "../../lib/prefs";
import { chordEvent, isMeta, OPTION_CHORDS, OPTION_SETTINGS } from "../pure/__tests__/optionVectors";
import { optionKeyAction } from "../pure/optionKey";
import { createTerminal, disposeTerminal, suppressTerminalUserInput } from "../registry";
import { ESC, openSession, type Session } from "./ptySession";
import { holdOption, openKeyboard, press, pressMouse, type KeyPress } from "./xtermKeys";

async function open(t: TestContext): Promise<Session> {
  const session = await openSession(t);
  openKeyboard(session.terminal);
  t.after(() => resetPref("optionKey"));
  return session;
}

/** What the last key press typed, taken off the record. */
function typed(session: Session): string {
  return session.log
    .splice(0)
    .map((write) => write[1] ?? "")
    .join("");
}

const OPTION = { altKey: true } as const;

for (const setting of OPTION_SETTINGS) {
  for (const side of ["left", "right"] as const) {
    test(`optionKey ${setting}, ${side} Option key: every chord of the shared table`, async (t) => {
      const session = await open(t);
      setPref("optionKey", setting);
      for (const chord of OPTION_CHORDS) {
        const meta = chord.always || isMeta(setting, side);
        // Otherwise macOS types the character. A dead key has none yet: the web
        // view starts an accent.
        const character = chord.key === "Dead" ? "" : chord.key;
        const sends = meta ? (chord.xterm ?? chord.meta) : chord.compose;

        holdOption(session.terminal, side, true);
        const { prevented } = press(session.terminal, chordEvent(chord));
        holdOption(session.terminal, side, false);
        assert.equal(typed(session), sends ?? character, chord.name);
        assert.equal(prevented, sends !== undefined, `${chord.name}: who handles the key`);
      }
    });
  }
}

test("an accent that has begun is dropped when the Option key is Meta, and stays when it composes", async (t) => {
  // WebKit puts the accent in xterm's text field and only then tells of the
  // key. Left there, it would go into the next letter: Option+U, U typed "ü".
  const { terminal, log } = await open(t);
  const field = terminal.textarea;
  assert.ok(field);
  const optionE: KeyPress = { key: "Dead", code: "KeyE", keyCode: 229, isComposing: true, ...OPTION };

  field.value = "ls \u00b4";
  assert.equal(press(terminal, optionE).prevented, true);
  assert.equal(field.value, "", "emptying the field is what ends an accent");
  assert.deepEqual(log.splice(0), [["user", `${ESC}e`]]);

  // Any other chord leaves the field to xterm.
  field.value = "ls ";
  press(terminal, { key: "@", code: "KeyL", keyCode: 76, ...OPTION });
  assert.equal(field.value, "ls ");
  assert.deepEqual(log.splice(0), [["user", "@"]]);

  // Where the key has no letter xterm knows nothing to send.
  press(terminal, { ...optionE, code: "Backquote" });
  assert.deepEqual(log.splice(0), [["user", `${ESC}\``]]);

  setPref("optionKey", "compose");
  field.value = "ls \u00b4";
  assert.equal(press(terminal, optionE).prevented, false);
  assert.equal(field.value, "ls \u00b4");
  assert.deepEqual(log, []);

  // An accent on a key of its own, without Option, is never Meta.
  setPref("optionKey", "meta");
  assert.equal(press(terminal, { ...optionE, code: "Equal", altKey: false }).prevented, false);
  assert.equal(field.value, "ls \u00b4");
  assert.deepEqual(log, []);
});

test("a key with a name sends the same under every Option setting", async (t) => {
  const session = await open(t);
  const keys: Array<[KeyPress, string]> = [
    [{ key: "Enter", code: "Enter", keyCode: 13 }, `${ESC}\r`],
    [{ key: "Escape", code: "Escape", keyCode: 27 }, `${ESC}${ESC}`],
    [{ key: "ArrowUp", code: "ArrowUp", keyCode: 38 }, `${ESC}[1;3A`],
    [{ key: "Delete", code: "Delete", keyCode: 46 }, `${ESC}[3;3~`],
    [{ key: "F5", code: "F5", keyCode: 116 }, `${ESC}[15;3~`],
  ];
  for (const setting of OPTION_SETTINGS) {
    setPref("optionKey", setting);
    for (const [key, bytes] of keys) {
      press(session.terminal, { ...key, ...OPTION });
      assert.equal(typed(session), bytes, `${setting}: Option+${key.key}`);
    }
  }
});

test("an Option key that was down before the terminal had the keyboard counts as the left one", async (t) => {
  const session = await open(t);
  const optionB: KeyPress = { key: "∫", code: "KeyB", keyCode: 66, ...OPTION };
  setPref("optionKey", "leftMeta");
  press(session.terminal, optionB);
  assert.equal(typed(session), `${ESC}b`);

  // The right key is let go while another window has the keyboard. The next
  // key says that no Option is held, and that is what counts from then on.
  holdOption(session.terminal, "right", true);
  press(session.terminal, optionB);
  assert.equal(typed(session), "∫");
  press(session.terminal, { key: "a", code: "KeyA", keyCode: 65 });
  press(session.terminal, optionB);
  assert.equal(typed(session), `a${ESC}b`);
});

test("optionKeyAction answers as the terminal does, for every key of a US keyboard", async (t) => {
  // It is for the parts of the app that write the bytes themselves; here it is
  // held against what xterm does with the same event.
  const session = await open(t);
  const keys: Array<[string, number]> = [
    ...Array.from("ABCDEFGHIJKLMNOPQRSTUVWXYZ", (c): [string, number] => [`Key${c}`, c.charCodeAt(0)]),
    ...Array.from("0123456789", (c): [string, number] => [`Digit${c}`, c.charCodeAt(0)]),
    ["Semicolon", 186],
    ["Equal", 187],
    ["Comma", 188],
    ["Minus", 189],
    ["Period", 190],
    ["Slash", 191],
    ["Backquote", 192],
    ["BracketLeft", 219],
    ["Backslash", 220],
    ["BracketRight", 221],
    ["Quote", 222],
    ["Space", 32],
  ];
  for (const [code, keyCode] of keys) {
    for (const shiftKey of [false, true]) {
      // Some character that is not ASCII, as a US layout has on nearly every key.
      const chord = { key: "ø", code, keyCode, shiftKey, ...OPTION, ctrlKey: false, metaKey: false };
      press(session.terminal, chord);
      const inTerminal = typed(session);
      assert.match(inTerminal, /^\u001b.$/s, code);
      assert.deepEqual(
        optionKeyAction(chord, "meta"),
        { send: inTerminal },
        `${shiftKey ? "Shift+" : ""}${code}`,
      );
    }
  }
});

test("with Ctrl, an Option key that is not Meta changes nothing about a letter or Space", async (t) => {
  // With Ctrl held the event names the key, whatever the layout has on Option.
  const session = await open(t);
  const keys = [...Array.from("abcdefghijklmnopqrstuvwxyz", (c) => c), " "];
  const ctrl = (key: string): KeyPress => ({
    key,
    code: key === " " ? "Space" : `Key${key.toUpperCase()}`,
    keyCode: key.toUpperCase().charCodeAt(0),
    ctrlKey: true,
  });
  setPref("optionKey", "compose");
  for (const key of keys) {
    press(session.terminal, ctrl(key));
    const without = typed(session);
    assert.equal(without.length, 1, key);
    assert.equal(press(session.terminal, { ...ctrl(key), ...OPTION }).prevented, true, key);
    assert.equal(typed(session), without, key);
  }
  // The bracket of this key may be on Option, with another sign on the key
  // itself. Which of the two was meant cannot be told.
  press(session.terminal, { key: "5", code: "Digit5", keyCode: 53, ctrlKey: true, ...OPTION });
  assert.equal(typed(session), "");
});

test("away from a Mac, Alt is Meta whatever the setting, though it arrives with the key's own letter", async (t) => {
  const session = await open(t);
  (session.terminal as unknown as { _core: { browser: { isMac: boolean } } })._core.browser.isMac = false;
  const platform = Object.getOwnPropertyDescriptor(navigator, "platform");
  Object.defineProperty(navigator, "platform", { configurable: true, value: "Linux x86_64" });
  t.after(() => {
    if (platform) Object.defineProperty(navigator, "platform", platform);
    else Reflect.deleteProperty(navigator, "platform");
  });
  const altB = { key: "b", code: "KeyB", keyCode: 66, ...OPTION, isComposing: false };
  for (const setting of OPTION_SETTINGS) {
    setPref("optionKey", setting);
    press(session.terminal, altB);
    assert.equal(typed(session), `${ESC}b`, setting);
  }
});

test("a key the input method has is not a chord: what it types reaches the program", async (t) => {
  const session = await open(t);
  const { terminal } = session;
  setPref("optionKey", "meta");
  // Accents and other scripts arrive as a composition. While one is open, and
  // for the key that ends it (key code 229), xterm reads the typed text.
  for (const key of [
    { key: "@", code: "KeyL", keyCode: 229, ...OPTION },
    { key: "@", code: "KeyL", keyCode: 76, isComposing: true, ...OPTION },
    { key: "Enter", code: "Enter", keyCode: 229, shiftKey: true },
  ]) {
    let handedOver = 0;
    (terminal as unknown as { _core: { _compositionHelper: unknown } })._core._compositionHelper = {
      keydown: () => {
        handedOver += 1;
        return false;
      },
    };
    assert.equal(press(terminal, key).prevented, false, key.key);
    assert.equal(handedOver, 1, `${key.key}: xterm's composition has it`);
    assert.equal(typed(session), "", "nothing is typed twice");
  }
});

test("Shift+Enter and the line-editing chords of macOS send what they always have", async (t) => {
  const session = await open(t);
  const cases: Array<[string, KeyPress, string]> = [
    ["Shift+Enter", { key: "Enter", code: "Enter", keyCode: 13, shiftKey: true }, `${ESC}\r`],
    ["Cmd+Backspace", { key: "Backspace", code: "Backspace", keyCode: 8, metaKey: true }, "\u0015"],
    ["Cmd+Left", { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37, metaKey: true }, "\u0001"],
    ["Cmd+Right", { key: "ArrowRight", code: "ArrowRight", keyCode: 39, metaKey: true }, "\u0005"],
    ["Enter", { key: "Enter", code: "Enter", keyCode: 13 }, "\r"],
    ["Shift+Tab", { key: "Tab", code: "Tab", keyCode: 9, shiftKey: true }, `${ESC}[Z`],
    ["Ctrl+C", { key: "c", code: "KeyC", keyCode: 67, ctrlKey: true }, "\u0003"],
  ];
  for (const [name, key, bytes] of cases) {
    assert.equal(press(session.terminal, key).prevented, true, name);
    assert.equal(typed(session), bytes, name);
  }
  // Everything else with Cmd is the app's: it is neither sent nor kept from it.
  for (const key of ["c", "v", "k", "w", "1", "\\"]) {
    assert.equal(press(session.terminal, { key, metaKey: true }).prevented, false, `Cmd+${key}`);
    assert.equal(typed(session), "", `Cmd+${key}`);
  }
});

test("Cmd+A selects everything in the terminal, and the app's own Select All is not asked as well", async (t) => {
  const session = await open(t);
  let selected = 0;
  session.terminal.selectAll = () => {
    selected += 1;
  };
  const a: KeyPress = { key: "a", code: "KeyA", keyCode: 65, metaKey: true };
  assert.equal(press(session.terminal, a).prevented, true);
  assert.equal(selected, 1, "once per key press");
  assert.equal(typed(session), "");
  // With another modifier it is another chord.
  for (const extra of [{ shiftKey: true }, { ctrlKey: true }, { altKey: true }]) {
    press(session.terminal, { ...a, ...extra });
    assert.equal(selected, 1, JSON.stringify(extra));
    typed(session);
  }
});

test("Option+click moves no cursor, and Option+drag selects while a program has the mouse", async (t) => {
  // With xterm's default the distance to the click is typed as arrow keys:
  // hundreds of them, and at a prompt they walk through the history.
  const { terminal } = await open(t);
  assert.equal(terminal.options.altClickMovesCursor, false);
  assert.equal(terminal.options.macOptionClickForcesSelection, true);
});

test("a click in the old mouse encoding reaches the program byte for byte", async (t) => {
  // Beyond column 95 such a report holds bytes that are not text. They must
  // not be encoded as text on their way.
  const sent: number[][] = [];
  const sessionId = "old-mouse";
  const { terminal } = createTerminal(sessionId, {
    onInput: (bytes) => sent.push([...bytes]),
    onResize: () => undefined,
  });
  t.after(() => disposeTerminal(sessionId));
  terminal.resize(130, 30);

  await new Promise<void>((resolve) => terminal.write(`${ESC}[?1000h`, resolve));
  assert.equal(pressMouse(terminal, 119, 20), true, "xterm reports the click");
  assert.deepEqual(sent, [[27, 91, 77, 32, 32 + 120, 32 + 21]]);

  // Like a key, it is dropped while a dialog that was just closed has the click.
  suppressTerminalUserInput(sessionId, 400);
  pressMouse(terminal, 5, 5);
  assert.equal(sent.length, 1);
});
