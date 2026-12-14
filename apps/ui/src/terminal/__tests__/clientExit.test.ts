// What is on the screen when tmux's client has gone (../clientExit.ts). The
// bytes are those of tmux 3.7.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { setSessionMux } from "../missingRows";
import { createTerminal, disposeTerminal, writeTerminal } from "../registry";
import { advance, mockClock } from "./ptySession";

const ROWS = 6;
const ERASES = "\x1b[1;0r\x1b(B\x1b[m\x1b[?1l\x1b>\x1b[H\x1b[2J";
const LEAVES = `${ERASES}\x1b[?12l\x1b[?25h\x1b[?1000l\x1b[?1002l\x1b[?1003l\x1b[?1006l\x1b[?1005l\x1b[?2004l\x1b[?1004l\x1b[?2031l`;
const RMCUP = "\x1b[?1l\x1b>";

let opened = 0;

function open(t: TestContext, mux: string | null = "rig") {
  const sessionId = `exit-${++opened}`;
  const { terminal } = createTerminal(sessionId, { onInput: () => undefined, onResize: () => undefined });
  terminal.resize(40, ROWS);
  setSessionMux(sessionId, mux);
  t.after(() => disposeTerminal(sessionId));
  return async (...parts: string[]): Promise<string[]> => {
    for (const part of parts) {
      writeTerminal(sessionId, new TextEncoder().encode(part));
      await advance(t, 20);
    }
    const { normal } = terminal.buffer;
    const rows = Array.from({ length: normal.length }, (_, y) => normal.getLine(y)?.translateToString(true) ?? "");
    while (rows.at(-1) === "") rows.pop();
    return rows;
  };
}

test("the last words of a program stay when its session of tmux has ended", async (t) => {
  mockClock(t);
  assert.deepEqual(await open(t)("one\r\nRESULT: 3 failed\r\n", `${LEAVES}[exited]\r\n`), [
    "one",
    "RESULT: 3 failed",
    "[exited]",
  ]);
  // A screen that is full, with more above it, and the word in a part of its own.
  const rows = Array.from({ length: 9 }, (_, n) => `row ${n}`);
  const full = `${rows.join("\r\n")}`;
  assert.deepEqual(await open(t)(full, LEAVES, "[server exi", "ted]\r\n"), [...rows, "[server exited]"]);
  assert.deepEqual(await open(t)(`${LEAVES}[exited]\r\n`), ["[exited]"]);
});

test("the screen is empty where somebody detached, and where it is no client that erases", async (t) => {
  mockClock(t);
  const before = "one\r\ntwo\r\n";
  assert.deepEqual(await open(t)(before, `${LEAVES}[detached (from session rig)]\r\n`), ["[detached (from session rig)]"]);
  // A pager in a local shell gives the keypad back as well, and `clear` follows.
  assert.deepEqual(await open(t, null)(before, `${RMCUP}\x1b[H\x1b[2J$ `), ["$ "]);
  // tmux draws for a program that erases.
  assert.deepEqual(await open(t)(before, "\x1b[H\x1b[2J$ "), ["$ "]);
  assert.deepEqual(await open(t)(before, `${RMCUP}\x1b[3;1H\x1b[H\x1b[2J$ `), ["$ "]);
});
