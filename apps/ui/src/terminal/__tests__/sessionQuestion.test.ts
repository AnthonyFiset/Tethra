// sessionQuestion.tsx: the two rules behind a question that is asked for one
// terminal. How the dialog handles the keyboard is checked in a real browser
// engine.
import assert from "node:assert/strict";
import { test } from "node:test";

import { CONFIRM_DELAY_MS } from "../paste";
import { mayConfirm, takesKeyboardBack } from "../sessionQuestion";

test("a yes counts only once the question has been up long enough to be read", () => {
  const shownAt = 1_000_000;
  assert.equal(CONFIRM_DELAY_MS, 350);
  assert.equal(mayConfirm(shownAt, 1_000_000), false);
  assert.equal(mayConfirm(shownAt, 1_000_349), false);
  assert.equal(mayConfirm(shownAt, 1_000_350), true);
  assert.equal(mayConfirm(shownAt, 1_005_000), true);
  // However long ago it was put, a question that is yet to be drawn was not read.
  assert.equal(mayConfirm(undefined, 1_005_000), false);
});

test("after a question the keyboard goes back, unless the user has gone to another terminal", () => {
  const inUse = { visible: true, active: true };
  const beside = { visible: true, active: false };
  const hidden = { visible: false, active: false };
  assert.equal(takesKeyboardBack(inUse, inUse), true);
  assert.equal(takesKeyboardBack(inUse, beside), false, "the other pane of a split has it now");
  assert.equal(takesKeyboardBack(inUse, hidden), false, "another tab has it, or the home screen");
  // A question can come up over a pane that is not in use, and leaves things as they were.
  assert.equal(takesKeyboardBack(beside, beside), true);
  assert.equal(takesKeyboardBack(beside, inUse), true);
  assert.equal(takesKeyboardBack(beside, hidden), false);
});
