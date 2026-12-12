import assert from "node:assert/strict";
import { test } from "node:test";
import { focusButton, focusedButton, keepButtonKeys } from "../blockKeys";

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

test("Enter, Space and Tab on a focused button are the button's, other keys go to the prompt", () => {
  const kept = (key: string, on: "button" | "page", held: Partial<KeyboardEvent> = {}): boolean => {
    let stopped = false;
    let prevented = false;
    keepButtonKeys({
      key,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      ...held,
      target: { closest: (selector: string) => (on === "button" && selector === "button[data-button]" ? {} : null) },
      stopImmediatePropagation: () => {
        stopped = true;
      },
      preventDefault: () => {
        prevented = true;
      },
    } as unknown as KeyboardEvent);
    assert.equal(prevented, false, "the browser presses the button, so its part is never called off");
    return stopped;
  };
  for (const key of ["Enter", " ", "Tab"]) {
    assert.equal(kept(key, "button"), true, key);
    assert.equal(kept(key, "page"), false, `${key} elsewhere`);
    for (const held of ["metaKey", "ctrlKey", "altKey"]) {
      assert.equal(kept(key, "button", { [held]: true }), false, `${held} and ${key}`);
    }
  }
  for (const key of ["x", "Backspace", "Escape", "ArrowUp"]) {
    assert.equal(kept(key, "button"), false, key);
  }
});
