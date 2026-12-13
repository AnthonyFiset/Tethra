import assert from "node:assert/strict";
import { test } from "node:test";

import type { Terminal } from "@xterm/xterm";

import { promptKey } from "../blockKeys";
import { createEndButton, newsText } from "../endButton";
import { Page } from "./blockPage";

function open(mac = true) {
  const page = new Page().enter();
  const marker = { line: 40, isDisposed: false, dispose: () => {} };
  const buffer = { normal: { baseY: 30, cursorY: 10 } };
  const state = { went: 0, started: 0 };
  const button = createEndButton({
    surface: page.surface as unknown as HTMLElement,
    terminal: { registerMarker: () => marker, buffer } as unknown as Terminal,
    go: () => (state.went += 1),
    newest: () => 7,
    startedSince: (number) => (number === 7 ? state.started : Number.NaN),
    mac,
  });
  const found = () => page.surface.querySelectorAll("button")[0] ?? null;
  return { page, button, found, marker, buffer, state };
}

test("the way back is there only while the last row is out of view", () => {
  const { page, button, found, state } = open();
  button.show(true);
  assert.equal(found(), null);
  button.show(false);
  assert.equal(found().getAttribute("aria-label"), "Go to the last row");
  // The keyboard stays where it is when it is pressed.
  assert.equal(page.fire(found(), "mousedown").prevented, true);
  found().click();
  assert.equal(state.went, 1);
  button.show(true);
  assert.equal(found(), null);
});

test("it says what has come since the reader left, and starts anew the next time", () => {
  const { button, found, buffer, state, marker } = open();
  button.show(false);
  assert.equal(found().textContent, "");
  buffer.normal.baseY += 5;
  button.show(false);
  assert.equal(found().textContent, "New output");
  state.started = 1;
  button.show(false);
  assert.equal(found().textContent, "1 new command");
  state.started = 3;
  button.show(false);
  assert.equal(found().getAttribute("aria-label"), "Go to the last row. 3 new commands");
  button.show(true);
  state.started = 0;
  marker.line = 45;
  button.show(false);
  assert.equal(found().textContent, "");
  // Its place is gone from the scrollback: that much has come.
  marker.isDisposed = true;
  button.show(false);
  assert.equal(found().textContent, "New output");
  assert.equal(newsText(2, true), "2 new commands");
});

test("a button that goes away under the keyboard gives it to the session", () => {
  const { page, button, found, state } = open();
  button.show(false);
  found().focus();
  button.show(true);
  assert.equal(state.went, 1);
  assert.equal(page.activeElement === page.body, true);
});

test("the key its tooltip names goes to the end, and is the session's while the end is in view", () => {
  const down = { key: "ArrowDown", code: "ArrowDown", shiftKey: false, ctrlKey: false, altKey: false, metaKey: true };
  const other = { ...down, metaKey: false, ctrlKey: true, shiftKey: true };
  for (const [mac, key, name] of [
    [true, down, "⌘↓"],
    [false, other, "Ctrl+Shift+↓"],
  ] as const) {
    const { button, found } = open(mac);
    button.show(false);
    assert.equal((found() as unknown as { title: string }).title, `Go to the last row (${name})`);
    assert.deepEqual(promptKey(key as never, mac, false, true), { do: "end" });
    assert.equal(promptKey(key as never, mac, false, false), null);
    // With a block chosen it goes on to the next one.
    assert.equal(promptKey(key as never, mac, true, true)?.do, "step");
  }
});
