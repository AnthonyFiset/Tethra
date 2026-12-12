// What a click in the terminal sends to the program: real xterm.js behind
// Tethra's own handlers.
import assert from "node:assert/strict";
import { test } from "node:test";

import { createTerminal, disposeTerminal, suppressTerminalUserInput } from "../registry";
import { ESC, openSession } from "./ptySession";
import { pressMouse } from "./xtermKeys";

test("Option+click moves no cursor, and Option+drag selects while a program has the mouse", async (t) => {
  // With xterm's default the distance to the click is typed as arrow keys:
  // hundreds of them, and at a prompt they walk through the history.
  const { terminal } = await openSession(t);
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
