// The size of a cell outlives the window it was measured in (../cellMemory.ts).
import assert from "node:assert/strict";
import { beforeEach, test } from "node:test";

import { setPref } from "../../lib/prefs";
import { cellsByMemory, keepCell } from "../cellMemory";

const stored = new Map<string, string>();
let writes = 0;
const store = {
  getItem: (key: string) => stored.get(key) ?? null,
  setItem: (key: string, value: string) => {
    writes += 1;
    stored.set(key, value);
  },
  removeItem: (key: string) => void stored.delete(key),
};
const page = globalThis as unknown as { localStorage: unknown; devicePixelRatio: number };

const CELL = { width: 7.5, height: 17 };
const MARGIN = { width: 42, height: 16 };
const ROOM = { width: 1042, height: 696 };

beforeEach(() => {
  stored.clear();
  writes = 0;
  page.localStorage = store;
  page.devicePixelRatio = 2;
});

test("the first terminal of a window is told by the last one of any window", () => {
  assert.equal(cellsByMemory("xterm", ROOM), null, "nothing has been drawn yet");
  keepCell("xterm", { cell: CELL, margin: MARGIN });
  assert.deepEqual(cellsByMemory("xterm", ROOM), { cols: 133, rows: 40 });
  assert.deepEqual(cellsByMemory("xterm", { width: 600, height: 400 }), { cols: 74, rows: 22 });
  assert.equal(cellsByMemory("xterm", { width: 0, height: 0 }), null, "a pane that is not laid out");
  assert.equal(cellsByMemory("native", ROOM), null, "the other engine has cells of its own");
});

test("it counts for the font it was measured with, and no other", (t) => {
  t.after(() => setPref("fontSize", 12.5));
  keepCell("xterm", { cell: CELL, margin: MARGIN });
  setPref("fontSize", 16);
  assert.equal(cellsByMemory("xterm", ROOM), null);
  setPref("fontSize", 12.5);
  assert.notEqual(cellsByMemory("xterm", ROOM), null);
  page.devicePixelRatio = 1;
  assert.equal(cellsByMemory("xterm", ROOM), null, "on another display");
});

test("the same measure is written once", () => {
  for (let i = 0; i < 5; i++) keepCell("xterm", { cell: { ...CELL }, margin: MARGIN });
  assert.equal(writes, 1);
});

test("what cannot be a measure is not kept, and not believed", () => {
  for (const cell of [{ width: Number.NaN, height: 17 }, { width: 0, height: 17 }, { width: Infinity, height: 17 }]) {
    keepCell("xterm", { cell, margin: MARGIN });
  }
  assert.equal(writes, 0);
  keepCell("xterm", { cell: CELL, margin: MARGIN });
  const [[key, good]] = [...stored];
  for (const bad of ["", "{", "null", "7", good.replace("7.5", "-1"), good.replace("7.5", '"7.5"'), good.replace('"margin"', '"m"')]) {
    stored.set(key, bad);
    assert.equal(cellsByMemory("xterm", ROOM), null, bad);
  }
});

test("without a storage nothing breaks", () => {
  const no = (): never => {
    throw new Error("the storage is off");
  };
  page.localStorage = { getItem: no, setItem: no };
  keepCell("xterm", { cell: CELL, margin: MARGIN });
  assert.equal(cellsByMemory("xterm", ROOM), null);
});
