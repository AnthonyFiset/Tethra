// What the project launcher types into the host shell after an agent exits
// (../launch.ts, RESET_AFTER_TUI). That shell may have no hooks, and nothing
// knows what is on the screen around the cursor at that moment, so the
// command may turn modes off and do nothing else. Its bytes are fed to the
// real xterm.js here.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import { RESET_AFTER_TUI } from "../launch";

const ESC = "\u001b";

/** Every sequence the command may send, in the order it sends them. */
const MODE_RESETS = [
  "[0m", // colours and attributes
  "[?25h", // show the cursor
  "[?1000l", // mouse reporting ...
  "[?1002l",
  "[?1003l",
  "[?1006l",
  "[?1015l",
  "[?1004l", // focus reporting
  "[>4m", // modifyOtherKeys
  "[<u", // kitty keyboard protocol
  "[?2026l", // synchronized output
];

const PRINTF_ESCAPES: Record<string, string> = { r: "\r", n: "\n", t: "\t", a: "\u0007", "\\": "\\" };

/** The bytes `printf '<format>'` writes, for a format without conversions. */
function printedBy(command: string): string {
  const match = /^printf '([^'%]*)'$/.exec(command);
  assert.ok(match, `not a printf of one quoted format without conversions: ${command}`);
  return match[1].replace(/\\([0-7]{1,3}|.)/g, (escape, body: string) => {
    if (/^[0-7]+$/.test(body)) return String.fromCharCode(parseInt(body, 8));
    const char = PRINTF_ESCAPES[body];
    assert.ok(char !== undefined, `unknown printf escape ${escape}`);
    return char;
  });
}

/** A terminal that exists only as a parser and a buffer, disposed with the test. */
function createTerminal(t: TestContext, cols: number, rows: number): Terminal {
  const terminal = new Terminal({ cols, rows, scrollback: 100, allowProposedApi: true });
  t.after(() => terminal.dispose());
  return terminal;
}

/** Resolves once xterm has parsed `data` into the buffer. */
function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

/** Every line of the buffer, scrollback first, and where the cursor is. */
function snapshot(terminal: Terminal): { lines: string[]; cursor: [number, number] } {
  const buffer = terminal.buffer.active;
  const lines: string[] = [];
  for (let i = 0; i < buffer.length; i++) lines.push(buffer.getLine(i)?.translateToString(true) ?? "");
  return { lines, cursor: [buffer.cursorX, buffer.baseY + buffer.cursorY] };
}

test("the command sends mode resets and nothing else", () => {
  const sequences = printedBy(RESET_AFTER_TUI).split(ESC);
  assert.equal(sequences.shift(), "", "nothing is printed before the first escape sequence");
  assert.deepEqual(sequences, MODE_RESETS);
  // Each of these erased an agent's output or moved the prompt into it.
  assert.ok(!RESET_AFTER_TUI.includes("1049"), "it does not leave the alternate screen");
  assert.ok(!RESET_AFTER_TUI.includes("[J"), "it does not erase");
  assert.ok(!RESET_AFTER_TUI.includes("\\r"), "it does not return the carriage");
});

test("what an agent printed is still there after the command, and the cursor has not moved", async (t) => {
  const terminal = createTerminal(t, 40, 10);
  await write(terminal, "$ agent --print\r\n");
  for (let i = 1; i <= 6; i++) await write(terminal, `AGENT-LINE-${i}\r\n`);
  const before = snapshot(terminal);
  assert.deepEqual(before.lines.slice(0, 7), [
    "$ agent --print",
    "AGENT-LINE-1",
    "AGENT-LINE-2",
    "AGENT-LINE-3",
    "AGENT-LINE-4",
    "AGENT-LINE-5",
    "AGENT-LINE-6",
  ]);

  await write(terminal, printedBy(RESET_AFTER_TUI));

  assert.deepEqual(snapshot(terminal), before);
});

test("output is kept when an alternate-screen program ran earlier in the tab", async (t) => {
  const terminal = createTerminal(t, 40, 10);
  // A pager: enters the alternate screen from the first row, then leaves it.
  await write(terminal, `$ pager\r\n${ESC}[?1049h${ESC}[2J${ESC}[Hpage${ESC}[?1049l`);
  await write(terminal, "$ agent --print\r\nAGENT-LINE-1\r\nAGENT-LINE-2\r\n");
  const before = snapshot(terminal);

  await write(terminal, printedBy(RESET_AFTER_TUI));

  assert.deepEqual(snapshot(terminal), before);
});

test("a line that fills its row keeps its last cell", async (t) => {
  const terminal = createTerminal(t, 20, 6);
  const fullRow = `${"-".repeat(19)}Z`;
  await write(terminal, fullRow); // the cursor waits on the last cell, about to wrap

  await write(terminal, printedBy(RESET_AFTER_TUI));
  await write(terminal, "$ ");

  assert.deepEqual(snapshot(terminal).lines.slice(0, 2), [fullRow, "$ "]);
});

test("the command turns off what an agent can leave on", async (t) => {
  const terminal = createTerminal(t, 40, 10);
  await write(
    terminal,
    `${ESC}[?1003h${ESC}[?1006h${ESC}[?1004h${ESC}[?2026h${ESC}[?25l${ESC}[31;1mred`,
  );
  assert.equal(terminal.modes.mouseTrackingMode, "any");
  assert.equal(terminal.modes.sendFocusMode, true);
  assert.equal(terminal.modes.synchronizedOutputMode, true);

  await write(terminal, printedBy(RESET_AFTER_TUI));
  await write(terminal, "x");

  assert.equal(terminal.modes.mouseTrackingMode, "none");
  assert.equal(terminal.modes.sendFocusMode, false);
  assert.equal(terminal.modes.synchronizedOutputMode, false);
  const cell = terminal.buffer.active.getLine(0)?.getCell(3);
  assert.equal(cell?.getChars(), "x");
  assert.equal(cell?.isFgDefault(), true, "the colour is back to the default");
  assert.equal(cell?.isBold(), 0, "bold is off");
});
