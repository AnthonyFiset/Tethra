import assert from "node:assert/strict";
import { test } from "node:test";

import { CommandEcho, ECHO_MS } from "../commandEcho";

test("one press that arrives both ways is one command, whichever way is first", () => {
  for (const [first, second] of [["keys", "menu"], ["menu", "keys"]] as const) {
    const echo = new CommandEcho();
    assert.equal(echo.accept("file.close_tab", first, 1000), true);
    assert.equal(echo.accept("file.close_tab", second, 1030), false);
    // The next press, as quick as it may be, counts again.
    assert.equal(echo.accept("file.close_tab", first, 1060), true);
    assert.equal(echo.accept("file.close_tab", second, 1080), false);
    // One echo is dropped for each press, not all that comes after it.
    assert.equal(echo.accept("file.close_tab", second, 1100), true);
  }
});

test("a held key, another command and a later choice in the menu all count", () => {
  const echo = new CommandEcho();
  assert.equal(echo.accept("file.close_tab", "keys", 0), true);
  assert.equal(echo.accept("file.close_tab", "keys", 30), true);
  assert.equal(echo.accept("view.split_right", "menu", 40), true);
  assert.equal(echo.accept("file.close_tab", "menu", 50), true);
  assert.equal(echo.accept("file.close_tab", "keys", 50 + ECHO_MS), true);
});
