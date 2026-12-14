// pure/keyTable.ts: the chords Tethra decides about before xterm sees them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { keyAction, paneStep, splitStep, zoomStep, type ChordEvent } from "../keyTable";

/** "Cmd+Shift+a" as the event it makes. */
function chord(text: string): ChordEvent {
  const parts = text.split("+");
  // The plus sign itself: "Cmd++" ends in two empty parts.
  const key = text.endsWith("+") ? "+" : parts[parts.length - 1];
  const has = (name: string): boolean => parts.slice(0, -1).includes(name);
  return { key, metaKey: has("Cmd"), ctrlKey: has("Ctrl"), altKey: has("Option"), shiftKey: has("Shift") };
}

const on = (mac: boolean) => (text: string): string => {
  const action = keyAction(chord(text), mac);
  return action.kind === "send" ? JSON.stringify(action.data) : action.kind;
};

test("the chords of the terminal on a Mac", () => {
  const mac = on(true);
  const table: Record<string, string> = {
    "Shift+Enter": JSON.stringify("\u001b\r"),
    "Cmd+Backspace": JSON.stringify("\u0015"),
    "Cmd+ArrowLeft": JSON.stringify("\u0001"),
    "Cmd+ArrowRight": JSON.stringify("\u0005"),
    "Cmd+a": "selectAll",
    "Cmd+A": "selectAll", // with Caps Lock on

    // xterm's own keys
    Enter: "terminal",
    "Ctrl+Shift+Enter": "terminal",
    "Option+Enter": "terminal",
    "Option+Shift+Enter": "terminal",
    Backspace: "terminal",
    "Option+Backspace": "terminal",
    "Ctrl+c": "terminal",
    "Ctrl+Shift+c": "terminal",
    a: "terminal",
    "Cmd+Ctrl+a": "terminal",
    "Cmd+Option+a": "terminal",

    // The app's: the terminal keeps its hands off.
    "Cmd+Shift+Enter": "app",
    "Cmd+Shift+Backspace": "app",
    "Cmd+Shift+ArrowLeft": "app",
    "Cmd+Shift+a": "app",
    "Cmd+c": "app",
    "Cmd+v": "app",
    "Cmd+k": "app",
    "Cmd+ArrowUp": "app",
    "Cmd+1": "app",
    "Cmd+=": "app",
  };
  for (const [text, expected] of Object.entries(table)) assert.equal(mac(text), expected, text);
});

test("away from a Mac only Shift+Enter is Tethra's, and Ctrl belongs to the shell", () => {
  const pc = on(false);
  assert.equal(pc("Shift+Enter"), JSON.stringify("\u001b\r"));
  for (const text of ["Cmd+a", "Cmd+Backspace", "Cmd+=", "Cmd+0", "Ctrl+a", "Ctrl+=", "Ctrl+-", "Ctrl+0"]) {
    assert.equal(pc(text), "terminal", text);
    assert.equal(zoomStep(chord(text), false), undefined, text);
  }
});

test("the zoom keys, with the Shift that the plus sign needs and no other modifier", () => {
  const table: Record<string, number | undefined> = {
    "Cmd+=": 1,
    "Cmd++": 1,
    "Cmd+Shift++": 1,
    "Cmd+Shift+=": 1, // a German keyboard
    "Cmd+-": -1,
    "Cmd+0": 0,
    "=": undefined,
    "-": undefined,
    "Ctrl+=": undefined,
    "Cmd+Ctrl+=": undefined,
    "Cmd+Option+-": undefined,
    "Cmd+1": undefined,
    "Cmd+_": undefined,
  };
  for (const [text, expected] of Object.entries(table)) {
    assert.equal(zoomStep(chord(text), true), expected, text);
  }
});

test("the keys of the panes of a tab, and no key that a shell or an editor has", () => {
  const says = (text: string, mac: boolean): string | undefined =>
    paneStep(chord(text), mac) ?? splitStep(chord(text), mac);
  const mac: Record<string, string | undefined> = {
    "Cmd+Option+ArrowLeft": "left",
    "Cmd+Option+ArrowRight": "right",
    "Cmd+Option+ArrowUp": "up",
    "Cmd+Option+ArrowDown": "down",
    "Cmd+d": "right",
    "Cmd+Shift+D": "down",
    "Cmd+\\": "right",
    "Cmd+Shift+|": "down",
    "Cmd+Shift+\\": "down",
    "Cmd+ArrowLeft": undefined,
    "Option+ArrowLeft": undefined,
    "Cmd+Option+Shift+ArrowLeft": undefined,
    "Cmd+Ctrl+Option+ArrowLeft": undefined,
    "Cmd+Option+d": undefined,
    "Ctrl+d": undefined,
    "Ctrl+\\": undefined,
    d: undefined,
  };
  const others: Record<string, string | undefined> = {
    "Ctrl+Option+ArrowLeft": "left",
    "Ctrl+Option+ArrowDown": "down",
    "Ctrl+Shift+D": "right",
    "Ctrl+Shift+E": "down",
    "Ctrl+\\": "right",
    "Ctrl+Shift+|": "down",
    "Ctrl+d": undefined, // ends a shell
    "Ctrl+e": undefined, // the end of the line
    "Option+ArrowLeft": undefined, // a word back
    "Ctrl+ArrowLeft": undefined,
    "Cmd+Option+ArrowLeft": undefined,
    "Cmd+d": undefined,
  };
  for (const [table, isMac] of [[mac, true], [others, false]] as const) {
    for (const [text, way] of Object.entries(table)) {
      assert.equal(says(text, isMac), way, `${text} ${isMac ? "on a Mac" : "elsewhere"}`);
      // None of them is for the program in the terminal.
      if (way) assert.equal(on(isMac)(text), "app", text);
    }
  }
});
