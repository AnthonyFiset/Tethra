// sizeReports.ts in the app's own terminal: what goes to the PTY when output
// asks for the size, and when nothing does.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import { setSessionMultiplexed } from "../paste";
import {
  createTerminal,
  disposeTerminal,
  scheduleFlushBlockPhases,
  suppressTerminalUserInput,
  writeTerminal,
} from "../registry";

const ESC = "\u001b";
const SIZE = `${ESC}[18t`;
let opened = 0;

interface Bench {
  id: string;
  terminal: Terminal;
  sent: string[];
  print(data: string): void;
  mark(phase: "promptStart" | "outputStart" | "commandEnd"): void;
  wait(ms?: number): Promise<void>;
}

function bench(t: TestContext): Bench {
  const id = `size-reports-${++opened}`;
  const sent: string[] = [];
  const { terminal } = createTerminal(id, {
    onInput: (data) => sent.push(new TextDecoder().decode(data)),
    onResize: () => undefined,
  });
  terminal.resize(100, 30);
  t.after(() => disposeTerminal(id));
  return {
    id,
    terminal,
    sent,
    print: (data) => writeTerminal(id, new TextEncoder().encode(data)),
    mark: (phase) => scheduleFlushBlockPhases(id, { phase }),
    wait: (ms = 90) => new Promise((done) => setTimeout(done, ms)),
  };
}

/** Sizes in pixels, which xterm has only in a page. */
function measured(terminal: Terminal): void {
  const core = (terminal as unknown as { _core: Record<string, unknown> })._core;
  core._renderService = {
    dimensions: { css: { canvas: { width: 750.4, height: 510 }, cell: { width: 7.5, height: 17 } } },
    refreshRows: () => undefined,
    handleCursorMove: () => undefined,
    handleResize: () => undefined,
    dispose: () => undefined,
  };
}

test("a running program hears the size of the terminal", async (t) => {
  const { terminal, sent, print, mark, wait } = bench(t);
  mark("outputStart");
  print(SIZE);
  await wait();
  assert.deepEqual(sent, [`${ESC}[8;30;100t`]);

  // Without a page there are no pixels to tell, and nothing is made up.
  sent.length = 0;
  print(`${ESC}[14t${ESC}[16t`);
  await wait();
  assert.deepEqual(sent, []);

  measured(terminal);
  print(`${ESC}[14t${ESC}[16t${SIZE}`);
  await wait();
  // In one write: tmux, for one, types out an answer that comes in pieces.
  assert.deepEqual(sent, [`${ESC}[4;510;750t${ESC}[6;17;8t${ESC}[8;30;100t`]);
});

test("the size told is the one the terminal has when it is told", async (t) => {
  const { terminal, sent, print, mark, wait } = bench(t);
  mark("outputStart");
  print(SIZE);
  await wait(10);
  terminal.resize(80, 24);
  await wait();
  assert.deepEqual(sent, [`${ESC}[8;24;80t`]);
});

test("nothing arrives at a prompt", async (t) => {
  const { sent, print, mark, wait } = bench(t);
  // The command that asked has ended before the answer is due.
  mark("outputStart");
  print(SIZE);
  mark("commandEnd");
  mark("promptStart");
  await wait();
  // Output at the prompt, from a job in the background.
  print(SIZE);
  await wait();
  assert.deepEqual(sent, []);
});

test("nothing is sent while the app types a command for the user", async (t) => {
  const { id, sent, print, mark, wait } = bench(t);
  mark("outputStart");
  suppressTerminalUserInput(id, 300);
  print(SIZE);
  await wait();
  assert.deepEqual(sent, []);
  // The window is the same for every session, the next test's too.
  await wait(250);
});

test("the app's tmux gets no answer, any other multiplexer does", async (t) => {
  const { id, sent, print, wait } = bench(t);
  setSessionMultiplexed(id, true);
  print(`${SIZE}${ESC}[14t`);
  await wait();
  assert.deepEqual(sent, []);
  print(`${ESC}[?1049h${SIZE}`);
  await wait();
  assert.deepEqual(sent, [`${ESC}[8;30;100t`]);
});

test("a title is put away and back, and never told; no other window report is answered", async (t) => {
  const { terminal, sent, print, mark, wait } = bench(t);
  const titles: string[] = [];
  terminal.onTitleChange((title) => titles.push(title));
  mark("outputStart");
  print(`${ESC}]2;rm -rf x\u0007${ESC}[22;0t${ESC}]2;other\u0007${ESC}[23;0t`);
  print([11, 13, 14.5, 15, 19, 20, 21].map((n) => `${ESC}[${String(n).replace(".5", ";2")}t`).join(""));
  // Nor does output move or size the window.
  print(`${ESC}[8;10;20t${ESC}[3;0;0t${ESC}[4;100;100t`);
  await wait();
  assert.deepEqual(titles, ["rm -rf x", "other", "rm -rf x"]);
  assert.deepEqual(sent, []);
  assert.deepEqual([terminal.cols, terminal.rows], [100, 30]);
});
