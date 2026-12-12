// The glyph rig (scripts/glyph-rig) is not a step of the gate. These tests draw
// a picture it would call right, spoil it, and see that it says so: a rig that
// cannot fail would prove nothing when somebody runs it.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, test } from "node:test";
import { deflateSync } from "node:zlib";

import { measureCaps, measureColours, measureColumns, measureDirections, measureJoins } from "../../../../scripts/glyph-rig/measure.mjs";
import { readPng } from "../../../../scripts/glyph-rig/png.mjs";
import type { Measured, Picture, Report } from "../../../../scripts/glyph-rig/measure.mjs";

const CELL: [number, number] = [8, 17];
const wrong = (found: Measured[]) => found.filter((entry) => !entry.ok);

function blank(cols: number, rows: number): Picture {
  const [width, height] = [cols * CELL[0] * 2, rows * CELL[1] * 2];
  return { width, height, channels: 4, data: new Uint8Array(width * height * 4).fill(13) };
}
function fill(picture: Picture, x: number, y: number, width: number, height: number, colour: number[]): void {
  for (let row = y; row < y + height; row++) {
    for (let col = x; col < x + width; col++) picture.data.set(colour, (row * picture.width + col) * 4);
  }
}
const rowsOf = (count: number) => Array.from({ length: count }, (_, row) => ({ x: 0, y: row * CELL[1], h: CELL[1] }));
const report = (shot: object): Report => ({ dpr: 2, ink: [13, 238], family: "x", shots: { one: { size: 13, cell: CELL, ...shot } } }) as Report;

describe("what the glyph rig measures", () => {
  test("a line that stands half a pixel aside in one row is a moved column", () => {
    const lines = (aside: boolean) => {
      const picture = blank(20, 5);
      for (let row = 0; row < 5; row++) {
        for (let col = 0; col < 20; col += 2) {
          const x = col * 16 + 7;
          fill(picture, x, row * 34, 2, 34, [238, 238, 238]);
          if (aside && row === 3 && col === 6) {
            fill(picture, x, row * 34, 1, 34, [125, 125, 125]);
            fill(picture, x + 2, row * 34, 1, 34, [125, 125, 125]);
          }
        }
      }
      return measureColumns(report({ count: 9, first: 0, rows: rowsOf(5) }), { one: picture });
    };
    assert.deepEqual(wrong(lines(false)), []);
    assert.deepEqual(wrong(lines(true)).map((entry) => entry.value), [1]);
  });

  test("a line that is in no row is never passed over", () => {
    const columns = (picture: Picture) => measureColumns(report({ count: 9, first: 0, rows: rowsOf(5) }), { one: picture });
    assert.throws(() => columns(blank(20, 5)), /no line in the first column/);
    const first = blank(20, 5);
    fill(first, 7, 0, 2, first.height, [238, 238, 238]);
    assert.deepEqual(wrong(columns(first)).map((entry) => entry.value), [8]);
  });

  test("a sheet on which nothing is drawn has no joins and no seams that are right", () => {
    const lines = readFileSync("apps/ui/tests/replay/fixtures/programs/home/glyphs.txt", "utf8").trimEnd().split("\n");
    const sheet = { ...report({ cols: 120, rows: rowsOf(10), lineHeight: 1 }), loaded: true, separator: 7.5 };
    const right = [...measureJoins(sheet, { one: blank(120, 10) }, lines), ...measureCaps(sheet, { one: blank(120, 10) })].filter((entry) => entry.ok && entry.shot === "one");
    assert.deepEqual(right.map((entry) => entry.what), []);
  });

  test("a darker seam between a separator and its segment is an error of colour", () => {
    const seam = (colour: number[]) => {
      const picture = blank(120, 4);
      fill(picture, 0, 0, picture.width, picture.height, [80, 160, 80]);
      fill(picture, 3 * 16, 0, 1, 34, colour);
      return measureCaps(report({ cols: 120, rows: rowsOf(4) }), { one: picture });
    };
    assert.deepEqual(wrong(seam([80, 160, 80])), []);
    assert.deepEqual(wrong(seam([80, 130, 80])).map((entry) => entry.value), [30]);
  });

  test("borders out of their columns, too few borders and a text of another colour", () => {
    const table = (lines: number, off: number) => measureDirections({ tables: [{ name: "mixed", size: 13, state: "plain", lines, wrong: Array(off).fill("row 1") }] } as unknown as Report);
    assert.deepEqual([table(100, 0), table(100, 1), table(12, 0)].map((found) => found[0].ok), [true, false, false]);
    const colours = (...row: string[]) => measureColours({ colours: { 1: row } } as unknown as Report)[0].ok;
    assert.deepEqual([colours("grey", "grey"), colours("grey", "black"), colours("", "")], [true, false, false]);
  });
});

test("the rig empties no folder that it has not made", (t) => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "glyph-rig-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = path.join(dir, "holiday.txt");
  writeFileSync(file, "keep");
  // Not a port to listen on, so that no rig starts whatever the answer is.
  const done = spawnSync(process.execPath, ["scripts/glyph-rig/rig.mjs", "joins", "--port", "0", "--out", dir], { encoding: "utf8", timeout: 60000 });
  assert.equal(done.status, 2, done.stdout);
  assert.match(done.stdout, /holds files that the rig did not write/);
  assert.equal(readFileSync(file, "utf8"), "keep");
});

test("a picture is read as it was written, whatever way its rows are stored", () => {
  // Two pixels a row, three channels, and one row for each way to store one:
  // as it is, less the pixel to the left, less the one above, less the mean of
  // both, less the best guess from three neighbours.
  const rows = [[10, 20, 30, 40, 50, 60], [11, 21, 31, 45, 55, 65], [12, 22, 32, 47, 57, 67], [90, 80, 70, 60, 50, 40], [5, 250, 5, 250, 5, 250]];
  const stored = rows.flatMap((row, kind) => [
    kind,
    ...row.map((value, i) => {
      const left = i >= 3 ? row[i - 3] : 0;
      const up = kind > 0 ? rows[kind - 1][i] : 0;
      const corner = i >= 3 && kind > 0 ? rows[kind - 1][i - 3] : 0;
      const guess = left + up - corner;
      const near = [left, up, corner].sort((a, b) => Math.abs(guess - a) - Math.abs(guess - b))[0];
      return (value - [0, left, up, (left + up) >> 1, near][kind] + 512) % 256;
    }),
  ]);
  const chunk = (name: string, data: Buffer) => {
    const size = Buffer.alloc(4);
    size.writeUInt32BE(data.length);
    return Buffer.concat([size, Buffer.from(name), data, Buffer.alloc(4)]);
  };
  const header = (depth: number) => Buffer.from([0, 0, 0, 2, 0, 0, 0, 5, depth, 2, 0, 0, 0]);
  const file = (depth: number) =>
    Buffer.concat([Buffer.from("89504e470d0a1a0a", "hex"), chunk("IHDR", header(depth)), chunk("IDAT", deflateSync(Buffer.from(stored))), chunk("IEND", Buffer.alloc(0))]);
  const picture = readPng(file(8));
  assert.deepEqual([picture.width, picture.height, picture.channels], [2, 5, 3]);
  assert.deepEqual([...picture.data], rows.flat());
  assert.throws(() => readPng(file(16)), /another kind/);
  assert.throws(() => readPng(Buffer.from("GIF89a")), /not a PNG/);
});
