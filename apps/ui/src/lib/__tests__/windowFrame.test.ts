// The whole window over a change of appearance: the attribute the stylesheet
// waits for, the frame, the colour behind the page, and macOS itself changing.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { mockWindowFrame } from "../ipc.mock";

// The modules look at the document and at the system while they load.
const properties: Record<string, string> = {};
const root = {
  dataset: {} as Record<string, string>,
  style: {
    setProperty: (name: string, value: string) => void (properties[name] = value),
    removeProperty: (name: string) => void delete properties[name],
  },
};
const elements: Array<{ id: string; textContent: string }> = [];
const system = {
  matches: false,
  changed: () => {},
  addEventListener(_type: string, listener: () => void) {
    this.changed = listener;
  },
};
Object.assign(globalThis, {
  matchMedia: () => system,
  document: {
    documentElement: root,
    body: { style: {} },
    head: { appendChild: (node: (typeof elements)[number]) => elements.push(node) },
    createElement: () => ({ id: "", textContent: "" }),
    getElementById: (id: string) => elements.find((node) => node.id === id) ?? null,
  },
});

const { followAppearance } = await import("../windowFrame");
const { setAppearanceMode, currentTheme } = await import("../../terminal/theme");
const { resetPref, setPref } = await import("../prefs");

/** What the window looks like, piece by piece. */
const look = () => ({
  page: root.dataset.appearance,
  theme: currentTheme().def.id,
  ...mockWindowFrame,
});

test("the window, its frame and the terminal change together, and macOS is followed only on request", (t) => {
  t.after(followAppearance());
  const DARK = { page: "dark", theme: "tethra-dark", background: "#0d0d0d" };
  const LIGHT = { page: "light", theme: "tethra-light", background: "#f3f4f6" };
  // Dark as shipped, on a light system.
  assert.deepEqual(look(), { ...DARK, appearance: "dark" });

  setAppearanceMode("light");
  assert.deepEqual(look(), { ...LIGHT, appearance: "light" });
  setAppearanceMode("dark");
  assert.deepEqual(look(), { ...DARK, appearance: "dark" });

  // The frame is given back to the system, which is light.
  setAppearanceMode("system");
  assert.deepEqual(look(), { ...LIGHT, appearance: null });
  system.matches = true;
  system.changed();
  assert.deepEqual(look(), { ...DARK, appearance: null });

  // Fixed again at what it was: only the frame has anything to do.
  setAppearanceMode("dark");
  assert.deepEqual(look(), { ...DARK, appearance: "dark" });
  system.matches = false;
  system.changed();
  assert.deepEqual(look(), { ...DARK, appearance: "dark" });
});

test("a see-through window has the surfaces of its side", (t) => {
  t.after(() => resetPref("material"));
  t.after(followAppearance());
  setPref("material", "vibrant");
  setAppearanceMode("light");
  assert.match(properties["--color-surface"], /^rgba\(250, 250, 251, /);
  setAppearanceMode("dark");
  assert.match(properties["--color-surface"], /^rgba\(20, 20, 20, /);
  setPref("material", "opaque");
  setAppearanceMode("light");
  assert.deepEqual(properties, {});
});

test("the app starts on its appearance, with the real italics of its font", () => {
  const main = readFileSync("apps/ui/src/main.tsx", "utf8");
  const at = (text: string) => {
    assert.ok(main.includes(text), `main.tsx lacks ${text.trim()}`);
    return main.indexOf(text);
  };
  // Before the window is shown, or it opens in the colors of the other side.
  assert.ok(at("\nfollowAppearance();") < at("await activateWindowChrome();"));
  at('import "@fontsource-variable/jetbrains-mono/wght-italic.css";');
});
