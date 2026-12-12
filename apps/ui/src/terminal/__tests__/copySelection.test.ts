// What a copy from the terminal puts on the clipboard.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import { readClipboardText, writeClipboardText } from "../../lib/ipc";
import { resetPref, setPref } from "../../lib/prefs";
import {
  copyTerminalSelection,
  createTerminal,
  disposeTerminal,
  getTerminalSelectionForCopy,
  selectAllInTerminal,
} from "../registry";

// The mock backend keeps its clipboard in the page's, which Node has none of.
let clipboard = "";
Object.defineProperty(navigator, "clipboard", {
  configurable: true,
  value: {
    readText: () => Promise.resolve(clipboard),
    writeText: (text: string) => {
      clipboard = text;
      return Promise.resolve();
    },
  },
});

let created = 0;

/** A terminal, and a way to select in it what a drag of the mouse would. */
function open(t: TestContext): { sessionId: string; select(text: string): void } {
  const sessionId = `copy-${++created}`;
  const { terminal } = createTerminal(sessionId, { onInput: () => undefined, onResize: () => undefined });
  t.after(() => {
    disposeTerminal(sessionId);
    resetPref("copyOnSelect");
  });
  const core = (terminal as unknown as { _core: { _onSelectionChange: { fire(): void } } })._core;
  assert.equal(typeof core._onSelectionChange.fire, "function", "xterm tells of a selection through _core");
  return {
    sessionId,
    select: (text) => {
      (terminal as Terminal).getSelection = () => text;
      core._onSelectionChange.fire();
    },
  };
}

const settled = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

// A screen as "Select all" reads it: rows filled up with printed blanks, and
// the empty rows below the last output.
const SCREEN = "$ ls   \nREADME.md      \n\n  indented\tas printed  \n$       \n\n\n\n";
const CLEAN = "$ ls\nREADME.md\n\n  indented\tas printed\n$";

test("a copy leaves out the blanks that fill up a row and the empty rows at the end", async (t) => {
  const { sessionId, select } = open(t);
  select(SCREEN);
  assert.equal(getTerminalSelectionForCopy(sessionId), CLEAN);
  assert.equal(await copyTerminalSelection(sessionId), true);
  assert.equal(await readClipboardText(), CLEAN);
});

test("a selection copied as it is made is copied the same way", async (t) => {
  const { select } = open(t);
  setPref("copyOnSelect", true);
  select(SCREEN);
  await settled();
  assert.equal(await readClipboardText(), CLEAN);
});

test("a selection that holds nothing but blanks leaves the clipboard alone", async (t) => {
  const { sessionId, select } = open(t);
  setPref("copyOnSelect", true);
  await writeClipboardText("kept");
  select("     \n   \n");
  await settled();
  assert.equal(await copyTerminalSelection(sessionId), false);
  assert.equal(await readClipboardText(), "kept");
});

test("Select all is for the session it is asked of, and nothing where there is no such terminal", (t) => {
  const selected: string[] = [];
  const ids = [1, 2].map((n) => {
    const sessionId = `select-all-${n}`;
    const { terminal } = createTerminal(sessionId, { onInput: () => undefined, onResize: () => undefined });
    terminal.selectAll = () => selected.push(sessionId);
    t.after(() => disposeTerminal(sessionId));
    return sessionId;
  });
  selectAllInTerminal(ids[1]);
  assert.deepEqual(selected, [ids[1]]);
  selectAllInTerminal("no-such-session");
  assert.deepEqual(selected, [ids[1]]);
});
