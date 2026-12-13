// Clear in a session that runs in tmux (../muxClear.ts). The host is played by
// a few lines that draw what tmux 3.6 draws when the app's script has cleared
// its session; the terminal is the real xterm.js and the registry.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { TerminalBlockPhase } from "../../lib/generated/TerminalBlockPhase";
import { mockKeptRows, mockMuxClear } from "../../lib/ipc.mock";
import { deliverBlockEvent } from "../blockEvents";
import { setSessionMux } from "../missingRows";
import { clearTerminal, clearTerminalViewport, createTerminal, disposeTerminal, writeTerminal } from "../registry";
import { noteDrawnAnew, screenTaken } from "../takenScreen";
import { seenBlocks } from "./blockInspect";
import { ESC, advance, mockClock } from "./ptySession";

const ROWS = 10;
const encoder = new TextEncoder();
let opened = 0;

function open(t: TestContext) {
  mockClock(t);
  const sessionId = `clear-${++opened}`;
  const { terminal } = createTerminal(sessionId, { onInput: () => undefined, onResize: () => undefined });
  terminal.resize(40, ROWS);
  setSessionMux(sessionId, "rig");
  mockKeptRows(() => null);
  t.after(() => {
    mockMuxClear(undefined);
    disposeTerminal(sessionId);
  });
  const output = (text: string): void => writeTerminal(sessionId, encoder.encode(text));
  const mark = (phase: TerminalBlockPhase): void =>
    deliverBlockEvent(sessionId, {
      kind: "block",
      phase,
      exit_code: phase === "commandEnd" ? 0 : null,
      command: null,
      integration: null,
    });
  const prompt = (text: string): void => {
    mark("promptStart");
    output(text);
    mark("commandStart");
  };
  return {
    sessionId,
    terminal,
    output,
    mark,
    prompt,
    /** Every row down to the last one with text. */
    rows: (): string[] => {
      const { normal } = terminal.buffer;
      const rows = Array.from({ length: normal.length }, (_, y) => normal.getLine(y)?.translateToString(true) ?? "");
      while (rows.at(-1) === "") rows.pop();
      return rows;
    },
    /** tmux scrolls until the row `keep` rows above the cursor is the first one. */
    scroll: (keep: number): void => {
      const { cursorX, cursorY } = terminal.buffer.active;
      const up = cursorY - keep;
      output(`${ESC}[1;${ROWS}r${ESC}[${ROWS};1H${"\n".repeat(up)}${ESC}[${cursorY - up + 1};${cursorX + 1}H`);
    },
  };
}

const lines = (from: number, to: number): string => {
  let text = "";
  for (let n = from; n <= to; n++) text += `old ${n}\r\n`;
  return text;
};

test("Clear keeps the prompt, and what was above it is gone here and at the host", async (t) => {
  const tab = open(t);
  tab.prompt("$ ");
  tab.output("cat secret\r\n");
  tab.mark("outputStart");
  tab.output(lines(1, 30));
  tab.mark("commandEnd");
  tab.prompt("$ ");
  tab.output("typed");
  await advance(t, 100);
  assert.equal(seenBlocks(tab.sessionId).length, 1);

  const kept: number[] = [];
  mockMuxClear((_, keep) => {
    kept.push(keep);
    setTimeout(() => tab.scroll(keep), 30);
    return true;
  });
  clearTerminal(tab.sessionId);
  await advance(t, 20);
  assert.equal(tab.rows().length, 32, "tmux has not drawn it yet, and here nothing is ahead of that");
  await advance(t, 100);
  assert.deepEqual(kept, [0], "no row of its prompt is above the cursor");
  assert.deepEqual(tab.rows(), ["$ typed"]);
  assert.deepEqual([tab.terminal.buffer.normal.baseY, tab.terminal.buffer.normal.cursorY], [0, 0]);
  assert.deepEqual(seenBlocks(tab.sessionId), []);

  // What tmux draws next is for this very screen.
  tab.output(`${ESC}[1;8H!`);
  await advance(t, 50);
  assert.deepEqual(tab.rows(), ["$ typed!"]);
  clearTerminalViewport(tab.sessionId);
  await advance(t, 1500);
  assert.deepEqual(tab.rows(), ["$ typed!"], "there is nothing to clear");
});

test("Clear while a program prints loses nothing of what it prints then", async (t) => {
  const tab = open(t);
  tab.prompt("$ ");
  tab.output("tail -f log\r\n");
  tab.mark("outputStart");
  tab.output(lines(1, 30));
  await advance(t, 100);
  mockMuxClear((_, keep) => {
    assert.equal(keep, 0);
    tab.scroll(0);
    tab.output(Array.from({ length: 2 * ROWS }, (_, n) => `new ${n}\r\n`).join(""));
    return true;
  });
  clearTerminal(tab.sessionId);
  await advance(t, 200);
  assert.deepEqual(tab.rows(), Array.from({ length: 2 * ROWS }, (_, n) => `new ${n}`));
});

test("Clear behind a program with the other screen leaves it what it has drawn", async (t) => {
  const tab = open(t);
  tab.output(lines(1, 30));
  tab.output(`${ESC}[H${ESC}[2Ja page of text`);
  await advance(t, 100);
  noteDrawnAnew(tab.sessionId, tab.terminal, { by: { running: true }, named: true, forSize: false });
  const screen = screenTaken(tab.sessionId);
  mockMuxClear(() => false);
  clearTerminal(tab.sessionId);
  await advance(t, 100);
  assert.deepEqual(tab.rows(), ["a page of text"]);
  // What it draws from here on begins with the first row, at the host as well.
  assert.equal(screenTaken(tab.sessionId), screen);
  assert.deepEqual([screen?.above, screen?.history, screen?.has, screen?.exact], [null, 0, true, true]);
});

test("Clear without an answer from the host, and without tmux, empties the terminal", async (t) => {
  const tab = open(t);
  tab.output(`${lines(1, 30)}$ `);
  await advance(t, 100);
  clearTerminal(tab.sessionId);
  await advance(t, 100);
  assert.deepEqual(tab.rows(), ["$ "]);
  setSessionMux(tab.sessionId, null);
  mockMuxClear(() => assert.fail("nobody to ask"));
  tab.output(`\r\n${lines(1, 30)}$ `);
  await advance(t, 100);
  clearTerminal(tab.sessionId);
  assert.deepEqual(tab.rows(), ["$ "]);
});
