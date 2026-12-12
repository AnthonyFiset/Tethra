import assert from "node:assert/strict";
import { test } from "node:test";
import { focusButton, focusedButton, pressFocusedButton } from "../blockKeys";

/** As much of a page as the functions ask for: named buttons under a root, and
 * one element that has the focus. Drawing anew makes new elements. */
function page(names: string[]) {
  type Element = { dataset: { button?: string }; focus(): void };
  const body: Element = { dataset: {}, focus: () => undefined };
  const doc = { activeElement: body };
  Object.defineProperty(globalThis, "document", { value: doc, configurable: true });
  const make = (name: string): Element => {
    const button: Element = {
      dataset: { button: name },
      focus: () => {
        doc.activeElement = button;
      },
    };
    return button;
  };
  let buttons = names.map(make);
  const root = {
    contains: (element: Element) => buttons.includes(element),
    querySelectorAll: () => buttons,
  } as unknown as HTMLElement;
  return {
    root,
    draw(next: string[]) {
      if (buttons.includes(doc.activeElement)) doc.activeElement = body;
      buttons = next.map(make);
    },
    focused: () => doc.activeElement.dataset.button,
  };
}

test("a button that has the focus has it again after the overlay was drawn anew", () => {
  const p = page(["b1 rail", "b1 more", "b2 rail"]);
  assert.equal(focusedButton(p.root), undefined, "the focus is elsewhere");

  focusButton(p.root, "b1 more");
  const name = focusedButton(p.root);
  assert.equal(name, "b1 more");
  p.draw(["b1 rail", "b1 more", "b2 rail", "b3 rail"]);
  assert.equal(p.focused(), undefined, "the element that had it is gone");
  focusButton(p.root, name!);
  assert.equal(p.focused(), "b1 more");

  // Its block scrolled away: no other button takes the focus in its place.
  p.draw(["b2 rail", "b3 rail"]);
  focusButton(p.root, name!);
  assert.equal(p.focused(), undefined);
});

test("output in one pane leaves the focus on a button of another", () => {
  // Blocks are counted per session: both panes have buttons of these names.
  const p = page(["block-1 rail", "block-2 rail"]);
  focusButton(p.root, "block-1 rail");
  const otherPane = { contains: () => false } as unknown as HTMLElement;
  assert.equal(focusedButton(otherPane), undefined);
  assert.equal(focusedButton(p.root), "block-1 rail");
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
