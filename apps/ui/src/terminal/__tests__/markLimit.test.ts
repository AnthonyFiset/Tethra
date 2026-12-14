// ../markLimit.ts in the app's own terminal: how much text a cell takes.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import { createTerminal, disposeTerminal, writeTerminal } from "../registry";

const ACUTE = "́";
let opened = 0;

async function shown(t: TestContext, text: string): Promise<{ terminal: Terminal; cell(x: number): string }> {
  const id = `marks-${++opened}`;
  const { terminal } = createTerminal(id, { onInput: () => undefined, onResize: () => undefined });
  t.after(() => disposeTerminal(id));
  writeTerminal(id, new TextEncoder().encode(text));
  await new Promise<void>((done) => terminal.write("", done));
  return { terminal, cell: (x) => terminal.buffer.active.getLine(0)?.getCell(x)?.getChars() ?? "" };
}

test("thousands of marks on one letter stay few, and the next letter is beside it", async (t) => {
  const { terminal, cell } = await shown(t, `a${ACUTE.repeat(20_000)}b${ACUTE}${"\u{1d167}".repeat(500)}c`);
  assert.equal(cell(0), `a${ACUTE.repeat(31)}`);
  // Each of these takes two units, and none is cut in the middle.
  assert.equal(cell(1), `b${ACUTE}${"\u{1d167}".repeat(15)}`);
  assert.equal(cell(2), "c");
  assert.equal(terminal.buffer.active.cursorX, 3);
});

test("no text that somebody writes is shorter for it", async (t) => {
  const kiss = "👩🏿‍❤️‍💋‍👨🏾";
  const stacked = `o${"̧̣̂́̈".repeat(6)}`;
  const { terminal, cell } = await shown(t, `${stacked}x\r\n${kiss}`);
  assert.equal(cell(0), stacked);
  assert.equal(cell(1), "x");
  assert.equal(terminal.buffer.active.getLine(1)?.translateToString(true), kiss);
});

test("a letter in the place of one with many marks has none of them", async (t) => {
  const { cell } = await shown(t, `a${ACUTE.repeat(100)}\rb${ACUTE}`);
  assert.equal(cell(0), `b${ACUTE}`);
});
