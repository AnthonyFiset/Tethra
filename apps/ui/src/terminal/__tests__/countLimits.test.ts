// countLimits.ts in the app's own terminal: how often xterm does what a
// sequence with a huge count asks. The counts here are small enough for a
// terminal without a limit to come to an end.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import { createTerminal, disposeTerminal } from "../registry";

const ESC = "\u001b";
const COLS = 20;
const ROWS = 6;
const MANY = 20_000;
let opened = 0;

interface Bench {
  terminal: Terminal;
  print(data: string): Promise<void>;
  rows(): string[];
}

function bench(t: TestContext): Bench {
  const id = `counts-${++opened}`;
  const { terminal } = createTerminal(id, { onInput: () => undefined, onResize: () => undefined });
  terminal.resize(COLS, ROWS);
  t.after(() => disposeTerminal(id));
  return {
    terminal,
    print: (data) => new Promise((done) => terminal.write(data, done)),
    rows: () => {
      const { active } = terminal.buffer;
      return Array.from({ length: active.length }, (_, y) => active.getLine(y)!.translateToString(true));
    },
  };
}

/** Counts the calls of a method of xterm's buffer. */
function calls(terminal: Terminal, of: "rows" | "stops"): () => number {
  type Counted = Record<string, (...args: unknown[]) => unknown>;
  const buffer = (terminal as unknown as { _core: { buffers: { normal: { lines: Counted } & Counted } } })._core
    .buffers.normal;
  const target: Counted = of === "rows" ? buffer.lines : buffer;
  let count = 0;
  for (const name of of === "rows" ? ["splice"] : ["nextStop", "prevStop"]) {
    const own = target[name].bind(target);
    target[name] = (...args) => {
      count += 1;
      return own(...args);
    };
  }
  return () => count;
}

const SCREEN = ["one", "two", "three", "four", "five", "six"].join("\r\n");

for (const [name, final] of [["scrolled up", "S"], ["scrolled down", "T"], ["put in", "L"], ["taken out", "M"]]) {
  test(`rows are ${name} no more often than the screen has rows`, async (t) => {
    const few = bench(t);
    await few.print(`${SCREEN}${ESC}[3;2H${ESC}[${ROWS}${final}`);
    const many = bench(t);
    await many.print(`${SCREEN}${ESC}[3;2H`);
    const count = calls(many.terminal, "rows");
    await many.print(`${ESC}[${MANY}${final}`);

    assert.ok(count() <= 2 * ROWS, `${count()} changes of the rows`);
    assert.deepEqual(many.rows(), few.rows());
    assert.equal(many.terminal.buffer.active.cursorX, few.terminal.buffer.active.cursorX);
  });
}

test("the cursor goes over no more tab stops than the screen has columns", async (t) => {
  const { terminal, print } = bench(t);
  await print("abc");
  const count = calls(terminal, "stops");
  await print(`${ESC}[${MANY}I`);
  assert.equal(terminal.buffer.active.cursorX, COLS - 1);
  await print(`${ESC}[${MANY}Z`);
  assert.equal(terminal.buffer.active.cursorX, 0);
  assert.ok(count() <= 2 * COLS, `${count()} tab stops`);
});

test("a character is repeated for no more than a full screen", async (t) => {
  const { terminal, print, rows } = bench(t);
  await print(`x${ESC}[${MANY}b`);
  assert.ok(terminal.buffer.active.length <= 2 * ROWS, `${terminal.buffer.active.length} rows`);
  assert.equal(rows()[0], "x".repeat(COLS));
  // What comes after it is shown as ever.
  await print("\r\nafter");
  assert.equal(rows().at(-1), "after");
});

test("a count that fits is left as it is", async (t) => {
  const { terminal, print, rows } = bench(t);
  await print(`${SCREEN}${ESC}[2S${ESC}[1;1Hx${ESC}[4b${ESC}[2I`);
  assert.deepEqual(rows(), ["xxxxx", "four", "five", "six", "", ""]);
  assert.equal(terminal.buffer.active.cursorX, 16);
  await print(`${ESC}[Z`);
  assert.equal(terminal.buffer.active.cursorX, 8);
});
