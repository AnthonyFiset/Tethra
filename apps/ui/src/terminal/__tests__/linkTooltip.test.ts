// LinkTooltip.ts: where the tooltip of a link stands. What it says is tested
// with its words, and when it comes and goes with the links.
import assert from "node:assert/strict";
import { test } from "node:test";

import { placeTooltip, type TooltipAnchor } from "../LinkTooltip";

const VIEW = { width: 1000, height: 700, terminalBottom: 600 };
const SIZE = { width: 200, height: 60 };
/** A link that begins at 300 on the row from 100 to 116, with the pointer in it. */
const ROW: TooltipAnchor = { top: 100, bottom: 116, left: 300, pointer: 340 };

/** The same row further down. */
const rowAt = (top: number): TooltipAnchor => ({ ...ROW, top, bottom: top + 16 });

test("a tooltip stands under the row, its text in line with the link", () => {
  assert.deepEqual(placeTooltip(ROW, SIZE, VIEW), { left: 291, top: 122 });
});

test("near the end of the terminal it stands above the row, not over what follows the terminal", () => {
  assert.equal(placeTooltip(rowAt(518), SIZE, VIEW).top, 540, "it ends exactly with the terminal");
  assert.equal(placeTooltip(rowAt(519), SIZE, VIEW).top, 453, "its end is 6 above the row");
});

test("in a terminal too low for either it stands under the row, inside the window", () => {
  const low = { ...VIEW, terminalBottom: 130 };
  assert.equal(placeTooltip(rowAt(60), SIZE, low).top, 82);
  assert.equal(placeTooltip(rowAt(60), SIZE, { ...low, height: 130 }).top, 62);
});

test("it stays with the pointer on a link that is wider than the tooltip", () => {
  assert.equal(placeTooltip({ ...ROW, pointer: 483 }, SIZE, VIEW).left, 291);
  // From here on its right edge is 8 past the pointer.
  assert.equal(placeTooltip({ ...ROW, pointer: 484 }, SIZE, VIEW).left, 292);
  assert.equal(placeTooltip({ ...ROW, pointer: 700 }, SIZE, VIEW).left, 508);
});

test("it keeps 8 from the edges of the window, whatever its size", () => {
  assert.equal(placeTooltip({ ...ROW, left: 2, pointer: 10 }, SIZE, VIEW).left, 8);
  assert.equal(placeTooltip({ ...ROW, left: 950, pointer: 960 }, SIZE, VIEW).left, 792);
  const wide = { width: 984, height: 60 };
  assert.equal(placeTooltip(ROW, wide, VIEW).left, 8);
  const huge = { width: 1200, height: 900 };
  assert.deepEqual(placeTooltip(ROW, huge, VIEW), { left: 8, top: 8 }, "its beginning can be read");
});
