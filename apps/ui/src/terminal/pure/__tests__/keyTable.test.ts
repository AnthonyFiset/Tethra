// pure/keyTable.ts: the chords Tethra decides about before xterm sees them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { keyAction, zoomStep, type ChordEvent } from "../keyTable";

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
