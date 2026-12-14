// The capability flags (../capabilities.ts). Their values change as the
// behaviours are built, so no value is pinned here: only the names other
// modules are written against, and that a flag is a plain boolean.
import assert from "node:assert/strict";
import { test } from "node:test";

import { PREFS } from "../../lib/prefs";
import { TERMINAL_CAPS } from "../capabilities";

test("the flags other modules are written against exist under these names", () => {
  assert.deepEqual(Object.keys(TERMINAL_CAPS).sort(), [
    "bell",
    "blockSpacing",
    "blockStickyHeader",
    "clearTerminalsOnLock",
    "closeRunning",
    "closeTabOnExit",
    "confirmPaste",
    "fileEditor",
    "inputCompletionMenu",
    "inputSuggestions",
    "kittyKeyboard",
    "linkOpen",
    "newTabFolder",
    "optionKey",
    "osc52",
    "outputPlace",
    "promptCaretStyle",
    "restoreHistoryRows",
    "restoreWorkspace",
    "screenReaderMode",
  ]);
});

test("a flag is true or false, nothing else", () => {
  for (const [name, value] of Object.entries(TERMINAL_CAPS)) {
    assert.equal(typeof value, "boolean", name);
  }
});

test("a flag answers for a preference that exists", () => {
  // Three flags are not named after their preference.
  const preference: Record<string, readonly string[]> = {
    confirmPaste: ["confirmMultilinePaste"],
    bell: ["bellMode"],
    promptCaretStyle: ["cursorStyle", "cursorBlink"],
  };
  for (const flag of Object.keys(TERMINAL_CAPS)) {
    for (const name of preference[flag] ?? [flag]) {
      assert.ok(name in PREFS, `${flag}: no preference "${name}"`);
    }
  }
});
