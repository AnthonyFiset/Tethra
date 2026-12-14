import assert from "node:assert/strict";
import test from "node:test";
import { cellsIn, cellsLike } from "../cellsIn";

// 8px 14px of padding and 14px that the fit addon leaves for the scrollbar.
const MARGIN = { width: 42, height: 16 };
const CELL = { width: 7.5, height: 17 };

test("counts the whole cells that fit between the margins", () => {
  assert.deepEqual(cellsIn({ width: 1042, height: 696 }, MARGIN, CELL), { cols: 133, rows: 40 });
  // One pixel less than 40 rows need.
  assert.deepEqual(cellsIn({ width: 1042, height: 695.9 }, MARGIN, CELL), { cols: 133, rows: 39 });
});

test("a pane that is not laid out has no size", () => {
  assert.equal(cellsIn({ width: 0, height: 0 }, MARGIN, CELL), null);
  assert.equal(cellsIn({ width: 50, height: 600 }, MARGIN, CELL), null);
});

test("what another terminal tells is never more than what fits, and hardly less", () => {
  for (let width = 300; width <= 2000; width += 7) {
    const whole = { width, height: 700 };
    const other = { ...whole, ...cellsIn(whole, MARGIN, CELL)! };
    for (const part of [0.2, 0.35, 0.5, 0.8, 1]) {
      const room = { width: width * part, height: 340 };
      const fits = cellsIn(room, MARGIN, CELL);
      const told = cellsLike(room, MARGIN, other);
      if (!fits) continue;
      assert.ok(told && told.cols <= fits.cols && told.rows <= fits.rows, `${width} * ${part}`);
      assert.ok(fits.cols - told.cols <= 1 && fits.rows - told.rows <= 1, `${width} * ${part}`);
    }
  }
});
