import assert from "node:assert/strict";
import test from "node:test";

import { freeRows, freeRowsThatCount, rowsDown } from "../rowsPlace";

/** A screen of ten rows below `above` rows of scrollback; `text` is what its
 * first rows read. */
function screen(text: string[], cursorRow: number, above = 0) {
  const rows = [...Array<string>(above).fill("old"), ...text];
  return [
    { isEmpty: (row: number) => (rows[row] ?? "") === "" },
    { top: above, rows: 10, cols: 80, cursorRow: above + cursorRow },
  ] as const;
}

test("what is free is below the last row that says something, and below the cursor", () => {
  assert.equal(freeRows(...screen(["$ ls", "a", "b"], 2), null), 7);
  // The cursor's row is in use while it is empty: the next text comes there.
  assert.equal(freeRows(...screen(["$ ls", "a"], 4), null), 5);
  // A program's own box below the cursor is in use, too.
  assert.equal(freeRows(...screen(["$ agent", "| > |", "-- hints"], 1), null), 7);
  assert.equal(freeRows(...screen(Array(10).fill("x"), 9, 40), null), 0);
});

test("a prompt that the box shows is free, with the empty row above it", () => {
  const shown = ["$ ls", "a", "", "~/proj", "$"];
  assert.equal(freeRows(...screen(shown, 4), 2), 8);
  assert.equal(freeRows(...screen(shown, 4, 30), 32), 8);
  // Nothing but the prompt: nothing of the screen is in use, and no row above
  // it is asked for.
  assert.equal(freeRows(...screen(["$"], 0, 30), 30), 10);
});

test("while a command runs the free rows only get fewer", () => {
  const at = (free: number, rows = 10, cols = 80) => ({ free, rows, cols });
  assert.equal(freeRowsThatCount(at(6), at(8), false).free, 6, "a box that got shorter");
  assert.equal(freeRowsThatCount(at(6), at(2), false).free, 2);
  assert.equal(freeRowsThatCount(at(2), at(8), true).free, 8, "the next prompt");
  assert.equal(freeRowsThatCount(at(2), at(8, 12), false).free, 8, "another height");
  assert.equal(freeRowsThatCount(at(2), at(8, 10, 40), false).free, 8, "another width");
  assert.equal(freeRowsThatCount(null, at(4), false).free, 4);
});

test("scrolling back fills the empty part before anything at the box moves", () => {
  const free = { free: 6, rows: 10, cols: 80 };
  const down = (scrolledBack: number) => rowsDown(free, { scrolledBack, rows: 10, room: 10 });
  assert.deepEqual([0, 1, 5, 6, 7, 400].map(down), [6, 5, 1, 0, 0, 0]);
  // What stands on row 3 is at 3 + 6, and after one row back row 4 is at 4 + 5.
  assert.equal(3 + down(0), 4 + down(1));
});

test("before the terminal has its new size the last row is where it will be", () => {
  const free = { free: 2, rows: 10, cols: 80 };
  const down = (room: number) => rowsDown(free, { scrolledBack: 0, rows: 10, room });
  assert.equal(down(7), -1, "a lower pane: the first rows go out at the top");
  assert.equal(down(14), 6);
  assert.equal(down(10.5), 2.5, "half a row is left over");
});
