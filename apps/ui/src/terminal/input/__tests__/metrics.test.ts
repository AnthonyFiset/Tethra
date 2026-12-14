// The editor line takes its row height from the terminal grid (../metrics.ts).
// Two sources give that height: a computation from the font before the
// terminal is opened, and the laid-out rows after. They must agree, or the
// panel would change height, and resize the PTY, just after a session opens.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { Terminal } from "@xterm/xterm";

import {
  cellHeightFromChar,
  readInputMetrics,
  sameMetrics,
  snapToDevicePixels,
  type InputMetrics,
} from "../metrics";

test("a row is the character rounded up to device pixels, times the line height, rounded down", () => {
  assert.equal(cellHeightFromChar(17, 2, 1), 17);
  assert.equal(cellHeightFromChar(16.5, 2, 1), 16.5);
  assert.equal(cellHeightFromChar(16.5, 1, 1), 17);
  // ceil(16.5 * 2) = 33 device pixels; 33 * 1.2 = 39.6, rounded down to 39.
  assert.equal(cellHeightFromChar(16.5, 2, 1.2), 19.5);
  // ceil(15.2 * 3) = 46 device pixels.
  assert.equal(cellHeightFromChar(15.2, 3, 1), 46 / 3);
});

test("a row height read back from the grid is put on the device pixel grid", () => {
  assert.equal(snapToDevicePixels(17, 2), 17);
  // 41 rows of 33 device pixels at 2x: the grid is round(676.5) = 677 px tall, each row 677 / 41.
  assert.equal(snapToDevicePixels(677 / 41, 2), 16.5);
  assert.equal(snapToDevicePixels(16.4, 1), 16);
});

test("both sources give the same row height, whatever the font, scale and number of rows", () => {
  let cases = 0;
  for (const dpr of [1, 1.25, 1.5, 2, 3]) {
    for (const lineHeight of [1, 1.1, 1.2, 1.5, 2]) {
      for (let charHeight = 11; charHeight <= 40; charHeight += 0.25) {
        for (const rows of [4, 5, 7, 24, 41, 57, 80, 133, 200]) {
          // What the DOM renderer writes on each row element.
          const deviceCell = Math.floor(Math.ceil(charHeight * dpr) * lineHeight);
          const rowStyleHeight = Math.round((deviceCell * rows) / dpr) / rows;

          const fromFont = cellHeightFromChar(charHeight, dpr, lineHeight);
          const fromRows = snapToDevicePixels(rowStyleHeight, dpr);
          assert.equal(
            fromRows,
            fromFont,
            `dpr ${dpr}, line height ${lineHeight}, character ${charHeight}, ${rows} rows`,
          );
          cases++;
        }
      }
    }
  }
  assert.ok(cases > 20_000);
});

test("metrics are compared by value", () => {
  const metrics: InputMetrics = { font: "monospace", size: 12.5, cell: 17, ligatures: "none" };
  assert.equal(sameMetrics(metrics, { ...metrics }), true);
  assert.equal(sameMetrics(null, null), true);
  assert.equal(sameMetrics(metrics, null), false);
  assert.equal(sameMetrics(null, metrics), false);
  assert.equal(sameMetrics(metrics, { ...metrics, size: 13.5 }), false);
  assert.equal(sameMetrics(metrics, { ...metrics, cell: 16.5 }), false);
  assert.equal(sameMetrics(metrics, { ...metrics, font: "serif" }), false);
  assert.equal(sameMetrics(metrics, { ...metrics, ligatures: "common-ligatures" }), false);
});

test("the editor's font list is the grid's without the glyph font", () => {
  const gridWith = (fontFamily: string) =>
    ({
      options: { fontFamily, fontSize: 12.5, lineHeight: 1 },
      element: {
        querySelector: () => ({ style: { height: "17px" } }),
        style: { fontVariantLigatures: "" },
      },
    }) as unknown as Terminal;

  const metrics = readInputMetrics(gridWith('"Tethra Blocks", "Menlo", "JetBrains Mono", monospace'));
  assert.deepEqual(metrics, {
    font: '"Menlo", "JetBrains Mono", monospace',
    size: 12.5,
    cell: 17,
    ligatures: "none",
  });
  assert.equal(readInputMetrics(gridWith('"Menlo", monospace'))?.font, '"Menlo", monospace');
});
