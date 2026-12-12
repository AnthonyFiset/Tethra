import assert from "node:assert/strict";
import { test } from "node:test";
import { focusButton, pressFocusedButton } from "../blockKeys";

test("a button is found by its name, and no other one takes the focus in its place", () => {
  const focused: string[] = [];
  const root = {
    querySelectorAll: () =>
      ["block-1 rail", "tool more", "block-2 rail"].map((name) => ({
        dataset: { button: name },
        focus: () => focused.push(name),
      })),
  } as unknown as HTMLElement;
  focusButton(root, "tool more");
  assert.deepEqual(focused, ["tool more"]);
  // Its block scrolled away while the menu was open.
  focusButton(root, "block-9 rail");
  assert.deepEqual(focused, ["tool more"]);
});

/** Sends one key-down and says what became of it. */
function keyDown(key: string, on: "button" | "elsewhere", over: Partial<KeyboardEvent> = {}): string {
  const seen: string[] = [];
  const button = { click: () => seen.push("pressed") };
  pressFocusedButton({
    key,
    code: key === " " ? "Space" : key,
    repeat: false,
    metaKey: false,
    ctrlKey: false,
    altKey: false,
    ...over,
    target: {
      closest: (selector: string) => (on === "button" && selector === "button[data-button]" ? button : null),
    },
    preventDefault: () => seen.push("handled"),
    stopImmediatePropagation: () => seen.push("stopped"),
  } as unknown as KeyboardEvent);
  return seen.join(" ");
}

test("Enter and Space press a focused button; every other key goes to the prompt", () => {
  for (const key of ["Enter", " "]) {
    assert.equal(keyDown(key, "button"), "handled pressed", key);
    assert.equal(keyDown(key, "elsewhere"), "", `${key} elsewhere`);
    for (const held of ["metaKey", "ctrlKey", "altKey"]) {
      assert.equal(keyDown(key, "button", { [held]: true }), "", `${held} and ${key}`);
    }
  }
  for (const key of ["x", "Tab", "Backspace", "Escape", "ArrowUp"]) {
    assert.equal(keyDown(key, "button"), "", key);
  }
});

test("a key that is held presses a button once, wherever the focus went since", () => {
  assert.equal(keyDown("Enter", "button"), "handled pressed");
  assert.equal(keyDown("Enter", "button", { repeat: true }), "handled stopped");
  assert.equal(keyDown("Enter", "elsewhere", { repeat: true }), "handled stopped");
  // Let go and pressed again: meant for what has the focus now.
  assert.equal(keyDown("Enter", "elsewhere"), "");
  assert.equal(keyDown("Enter", "elsewhere", { repeat: true }), "");

  // Another key went down meanwhile: only that one repeats.
  assert.equal(keyDown(" ", "button"), "handled pressed");
  assert.equal(keyDown("x", "elsewhere"), "");
  assert.equal(keyDown("x", "elsewhere", { repeat: true }), "");
  // Held since before the button had the focus: it was not meant for it.
  assert.equal(keyDown("Enter", "button", { repeat: true }), "");
});
