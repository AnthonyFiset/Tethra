// terminal/layout.ts: which pane is beside another one.
import assert from "node:assert/strict";
import { test } from "node:test";

import { type LayoutNode, leaf, neighbourOf } from "../../layout";

const beside = (first: LayoutNode, second: LayoutNode, ratio = 0.5): LayoutNode => ({
  type: "split", id: "s", orientation: "horizontal", ratio, first, second,
});
const above = (first: LayoutNode, second: LayoutNode, ratio = 0.5): LayoutNode => ({
  type: "split", id: "s", orientation: "vertical", ratio, first, second,
});

/** Where each way leads from a pane, in the order left, right, up, down. */
const ways = (root: LayoutNode, from: string): string =>
  (["left", "right", "up", "down"] as const).map((way) => neighbourOf(root, from, way) ?? "-").join(" ");

test("the pane beside another one is the one that touches it, as drawn", () => {
  const a = leaf("a"), b = leaf("b"), c = leaf("c"), d = leaf("d");
  assert.equal(ways(a, "a"), "- - - -");
  assert.equal(ways(a, "gone"), "- - - -");

  // a | b
  //   | c
  const right = beside(a, above(b, c, 0.4));
  assert.equal(ways(right, "a"), "- c - -", "c has the longer border");
  assert.equal(ways(right, "b"), "a - - c");
  assert.equal(ways(right, "c"), "a - b -");

  // a b     two rows of two, split at different places
  // c d
  const grid = above(beside(a, b, 0.3), beside(c, d, 0.6));
  assert.equal(ways(grid, "a"), "- b - c");
  assert.equal(ways(grid, "b"), "a - - d");
  assert.equal(ways(grid, "c"), "- d a -", "a and b touch it alike: the left one");
  assert.equal(ways(grid, "d"), "c - b -");

  // Four in a row: one step at a time, also between splits of splits.
  const row = beside(beside(a, b, 0.33), beside(c, d, 0.77), 0.41);
  assert.equal(ways(row, "b"), "a c - -");
  assert.equal(ways(row, "c"), "b d - -");
});
