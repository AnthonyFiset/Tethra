// Why tmux is told to scroll with line feeds (`indn@` in ../tmuxConf.ts). It
// draws a session on the normal screen of the app's terminal, whose scrollback
// is then the one the user sees. That tmux does as told is tested with a real
// one in crates/core/tests/shell_local.rs.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

const ROWS = 10;

/** Rows 1 to 10 on the screen, then 90 more, five at a time. */
async function printed(t: TestContext, scroll: (rows: number) => string): Promise<string[]> {
  const terminal = new Terminal({ cols: 20, rows: ROWS, scrollback: 1000, allowProposedApi: true });
  t.after(() => terminal.dispose());
  const step = ROWS / 2;
  let stream = "";
  for (let i = 1; i <= ROWS; i++) stream += `\u001b[${i};1Hrow ${i}`;
  for (let i = ROWS; i < 100; i += step) {
    stream += `\u001b[${ROWS};1H${scroll(step)}`;
    for (let k = 1; k <= step; k++) stream += `\u001b[${ROWS - step + k};1Hrow ${i + k}`;
  }
  await new Promise<void>((done) => terminal.write(stream, done));
  const buffer = terminal.buffer.active;
  return Array.from({ length: buffer.length }, (_, i) => buffer.getLine(i)?.translateToString(true) ?? "");
}

test("rows that line feeds scroll off the screen are in the scrollback", async (t) => {
  const rows = await printed(t, (count) => "\n".repeat(count));
  assert.deepEqual(rows, Array.from({ length: 100 }, (_, i) => `row ${i + 1}`));
});

test("rows that a scroll of several rows takes off the screen are gone", async (t) => {
  // Should this ever fail, xterm.js keeps them and the setting is not needed.
  const rows = await printed(t, (count) => `\u001b[${count}S`);
  assert.deepEqual(rows, Array.from({ length: ROWS }, (_, i) => `row ${91 + i}`));
});
