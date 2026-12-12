// What a key press or a click in the terminal sends to the program: real
// xterm.js behind Tethra's own key handler.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { createTerminal, disposeTerminal, suppressTerminalUserInput } from "../registry";
import { ESC, openSession, type Session } from "./ptySession";
import { openKeyboard, press, pressMouse, type KeyPress } from "./xtermKeys";

async function open(t: TestContext): Promise<Session> {
  const session = await openSession(t);
  openKeyboard(session.terminal);
  return session;
}

/** What the last key press typed, taken off the record. */
function typed(session: Session): string {
  return session.log
    .splice(0)
    .map((write) => write[1] ?? "")
    .join("");
}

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
  for (const key of ["a", "c", "v", "k", "w", "1", "\\"]) {
    assert.equal(press(session.terminal, { key, metaKey: true }).prevented, false, `Cmd+${key}`);
    assert.equal(typed(session), "", `Cmd+${key}`);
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
