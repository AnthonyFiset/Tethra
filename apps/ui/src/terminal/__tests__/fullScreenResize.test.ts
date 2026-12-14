// The size of a terminal while a full-screen program takes the screen and
// gives it back. The app's input box goes and comes with the program, so the
// terminal gets more or less room in the moment the program starts. Here the
// app's side of that is played by a few lines, and the program by one that
// behaves like vim; the terminal is the real xterm.js and the registry.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import type { TerminalBlockPhase } from "../../lib/generated/TerminalBlockPhase";
import { deliverBlockEvent } from "../blockEvents";
import { noteSubmittedCommand, sessionScreenApp, subscribeBlockChanges } from "../blocks";
import { setSessionMultiplexed } from "../paste";
import { applyTerminalPrefs, createTerminal, disposeTerminal, fitTerminal, writeTerminal } from "../registry";
import { createSizeHold } from "../sizeHold";
import { ESC, advance, mockClock } from "./ptySession";

/** The rows there is room for, with the input box under the terminal and without it. */
const WITH_BOX = 46;
const WITHOUT_BOX = 49;
/** The box is drawn anew, the page laid out, and the terminal asked to fit. */
const LAYOUT_MS = 16;

const encoder = new TextEncoder();
let opened = 0;

interface Stage {
  sessionId: string;
  terminal: Terminal;
  /** The rows the PTY was told, and how long after the terminal had changed to them. */
  told: { rows: number; late: number }[];
  /** Give the terminal other room, as a window that is resized does. */
  room(rows: number, cols?: number): void;
  output(text: string): void;
  mark(phase: TerminalBlockPhase): void;
  /** The shell runs what the user has sent. */
  run(command: string): void;
  /** A program starts. It learns the rows there are, and is called when they change. */
  program(resized?: (rows: number) => void): { rows: number };
}

/** A terminal that is not yet on a page, so nothing has asked it to fit. */
function create(t: TestContext): Stage {
  const sessionId = `full-screen-${++opened}`;
  const told: Stage["told"] = [];
  let rows = 24;
  let changedAt = 0;
  let resized: ((rows: number) => void) | undefined;
  const record = createTerminal(sessionId, {
    onInput: () => undefined,
    onResize: (_cols, next) => {
      told.push({ rows: next, late: Date.now() - changedAt });
      if (next === rows) return; // a program is signalled only of a change
      rows = next;
      setTimeout(() => resized?.(next), 2);
    },
  });
  const { terminal } = record;
  // As opened on a page: there is an element, and the addon measures it.
  let room = { cols: 80, rows: WITH_BOX };
  Object.defineProperty(terminal, "element", { configurable: true, value: { style: {}, querySelector: () => null } });
  record.fit.proposeDimensions = () => room;
  record.fit.fit = () => {
    if (terminal.cols !== room.cols || terminal.rows !== room.rows) changedAt = Date.now();
    terminal.resize(room.cols, room.rows);
  };

  // The app takes the box away while a program has the screen.
  let boxed = true;
  const stop = subscribeBlockChanges(sessionId, () => {
    const next = !sessionScreenApp(sessionId);
    if (next === boxed) return;
    boxed = next;
    setTimeout(() => stage.room(next ? WITH_BOX : WITHOUT_BOX), LAYOUT_MS);
  });
  t.after(() => {
    stop();
    disposeTerminal(sessionId);
  });

  const stage: Stage = {
    sessionId,
    terminal,
    told,
    room: (next, cols = room.cols) => {
      room = { cols, rows: next };
      fitTerminal(sessionId);
    },
    output: (text) => writeTerminal(sessionId, encoder.encode(text)),
    mark: (phase) =>
      deliverBlockEvent(sessionId, { kind: "block", phase, exit_code: phase === "commandEnd" ? 0 : null, command: null, integration: null }),
    run: (command) => {
      noteSubmittedCommand(sessionId, command);
      stage.output(`${command}\r\n`);
      stage.mark("outputStart");
    },
    program: (next) => {
      resized = next;
      return { rows };
    },
  };
  return stage;
}

/** A terminal on its page, its shell at the prompt. */
async function open(t: TestContext): Promise<Stage> {
  mockClock(t);
  const stage = create(t);
  fitTerminal(stage.sessionId);
  assert.deepEqual(stage.told.splice(0), [{ rows: WITH_BOX, late: 0 }], "the first size is told at once");
  prompt(stage);
  await advance(t, 100);
  return stage;
}

function prompt(stage: Stage): void {
  stage.mark("promptStart");
  stage.output("$ ");
  stage.mark("commandStart");
}

/** A screenful of lines, written the way vim writes one: no region is set again. */
function screenful(rows: number): string {
  const lines = Array.from({ length: rows - 1 }, (_, i) => `line ${i + 1} of the screen`);
  return `${ESC}[H${ESC}[2J${ESC}[1;1H${lines.join("\r\n")}${ESC}[1;1H`;
}

/**
 * Start a program that reads the size once, and scrolls only the rows it has
 * read. `settings` is the time it takes before it switches the screen, `gap`
 * the time from there to its first drawing.
 */
async function startEditor(t: TestContext, stage: Stage, { settings = 0, gap = 0 } = {}): Promise<void> {
  const { rows } = stage.program((next) => stage.output(screenful(next)));
  await advance(t, settings);
  stage.output(`${ESC}[?1049h`);
  await advance(t, gap);
  stage.output(`${ESC}[1;${rows}r${screenful(rows)}`);
}

function quitEditor(stage: Stage): void {
  stage.output(`${ESC}[r${ESC}[?1049l`);
}

/** The shell reports the end of the command and shows its prompt. */
function endCommand(stage: Stage): void {
  stage.mark("commandEnd");
  prompt(stage);
}

function assertWhole({ terminal }: Stage, message: string): void {
  const { active } = terminal.buffer;
  const rows = Array.from({ length: terminal.rows }, (_, y) => active.getLine(active.baseY + y)?.translateToString(true));
  assert.deepEqual(rows, [...Array.from({ length: WITHOUT_BOX - 1 }, (_, i) => `line ${i + 1} of the screen`), ""], message);
}

test("a program that takes a moment after it has switched the screen still gets its first rows", async (t) => {
  const stage = await open(t);
  stage.run("./editor");
  for (const gap of [0, 20, 100, 700, 1500]) {
    await startEditor(t, stage, { gap });
    await advance(t, 1000);
    assertWhole(stage, `${gap} ms between the switch and the first drawing`);
    quitEditor(stage);
    await advance(t, 1000);
    assert.equal(stage.terminal.rows, WITH_BOX, "the box is back");
  }
});

test("a program known by its name may take its time before it switches the screen", async (t) => {
  const stage = await open(t);
  for (const settings of [5, 30, 300, 1500]) {
    stage.run("vim notes.txt"); // the box goes now
    await startEditor(t, stage, { settings });
    await advance(t, 1000);
    assertWhole(stage, `${settings} ms between the start and the switch`);
    quitEditor(stage);
    endCommand(stage);
    await advance(t, 1000);
    assert.equal(stage.terminal.rows, WITH_BOX, "the box is back");
  }
});

test("a program that starts right after another finds the size it draws for", async (t) => {
  const stage = await open(t);
  stage.run("./editor; sleep 0.04; ./editor");
  for (const pause of [0, 20, 40, 70]) {
    await startEditor(t, stage);
    await advance(t, 1000);
    quitEditor(stage);
    stage.program();
    await advance(t, pause);
    await startEditor(t, stage);
    await advance(t, 1000);
    assertWhole(stage, `${pause} ms after the first program`);
    quitEditor(stage);
    await advance(t, 1000);
  }
});

test("the program hears of its new size at the moment the terminal has it, and once", async (t) => {
  const stage = await open(t);
  stage.run("vim notes.txt");
  await startEditor(t, stage);
  await advance(t, 1000);
  assert.deepEqual(stage.told.splice(0), [{ rows: WITHOUT_BOX, late: 0 }]);
  quitEditor(stage);
  endCommand(stage);
  await advance(t, 1000);
  assert.deepEqual(stage.told.splice(0), [{ rows: WITH_BOX, late: 0 }]);
});

test("the same holds inside tmux, where no program switches the screen", async (t) => {
  const stage = await open(t);
  stage.run("top");
  // What tmux itself sends then: it sets the region and puts the cursor back.
  stage.output(`${ESC}[1;1H${ESC}[1;${WITH_BOX}r${ESC}[2;1H`);
  await advance(t, 200);
  assert.equal(stage.terminal.rows, WITH_BOX, "the program has drawn nothing yet");
  stage.output(`${ESC}[H${ESC}[2JProcesses: 412 total${ESC}[1;1H`);
  await advance(t, 60);
  assert.deepEqual(stage.told.splice(0), [{ rows: WITHOUT_BOX, late: 0 }]);
  endCommand(stage);
  await advance(t, 1000);
  assert.deepEqual(stage.told.splice(0), [{ rows: WITH_BOX, late: 0 }]);
});

/** Print more lines than there are rows, and come back to the prompt. */
async function printLines(t: TestContext, stage: Stage): Promise<string[]> {
  const lines = Array.from({ length: 60 }, (_, i) => `kept ${i + 1}`);
  stage.output(`\r\n${lines.join("\r\n")}\r\n$ `);
  await advance(t, 100);
  return lines;
}

/** The lines of `printLines` that the terminal holds, the scrollback included. */
function keptLines({ terminal: { buffer } }: Stage, end = buffer.normal.length): string[] {
  const rows = Array.from({ length: end }, (_, y) => buffer.normal.getLine(y)?.translateToString(true) ?? "");
  return rows.filter((row) => row.startsWith("kept"));
}

test("inside tmux a program leaves no line in the scrollback twice", async (t) => {
  const stage = await open(t);
  stage.output(`${ESC}[?1h${ESC}=`); // tmux keeps these on
  const lines = await printLines(t, stage);

  // tmux has its own copy of all lines. For another size it draws the whole
  // screen again: that of the program, or the last lines for as many rows.
  const shell = [...lines, "$ vim notes.txt", "$ "];
  let running = true;
  const draw = (rows: number) =>
    stage.output(running ? screenful(rows) : `${ESC}[H${shell.slice(-rows).map((row) => `${row}${ESC}[K`).join("\r\n")}`);
  for (const settings of [0, 30, 300]) {
    running = true;
    const { rows } = stage.program(draw);
    stage.run("vim notes.txt");
    await advance(t, settings);
    draw(rows);
    await advance(t, 1000);
    assertWhole(stage, `${settings} ms between the start and the first drawing`);
    running = false;
    stage.mark("commandEnd");
    stage.mark("promptStart");
    draw(WITHOUT_BOX);
    stage.mark("commandStart");
    await advance(t, 1000);
    assert.equal(stage.terminal.rows, WITH_BOX, "the box is back");
    assert.deepEqual(keptLines(stage), lines, `${settings} ms between the start and the first drawing`);
    shell.splice(-1, 1, "$ vim notes.txt", "$ ");
  }
});

test("inside tmux the cursor stays in its line when the screen grows", async (t) => {
  const stage = await open(t);
  stage.output(`${ESC}[?1h${ESC}=`);
  await printLines(t, stage);
  stage.run("top");
  stage.output(`${ESC}[H${ESC}[2Jfirst line\r\nsecond line`);
  await advance(t, 60);
  assert.equal(stage.terminal.rows, WITHOUT_BOX);
  stage.output(" goes on"); // sent before tmux knew of the new size
  await advance(t, 5);
  const { active } = stage.terminal.buffer;
  assert.equal(active.getLine(active.baseY + active.cursorY)?.translateToString(true), "second line goes on");
});

test("without tmux such a program costs no line of the scrollback", async (t) => {
  const stage = await open(t);
  const lines = await printLines(t, stage);
  stage.program((next) => stage.output(screenful(next)));
  stage.run("less -X notes.txt");
  stage.output(`${ESC}[?1h${ESC}=`);
  await advance(t, 5);
  const scrolledOff = keptLines(stage, stage.terminal.buffer.normal.baseY);
  stage.output(screenful(WITH_BOX));
  await advance(t, 1000);
  assert.equal(stage.terminal.rows, WITHOUT_BOX);
  assert.deepEqual(keptLines(stage), scrolledOff);
  assert.deepEqual(scrolledOff, lines.slice(0, scrolledOff.length));
});

test("a command that only prints some lines and ends changes no size", async (t) => {
  const stage = await open(t);
  await printLines(t, stage);
  const printed = [
    "VIM - Vi IMproved 9.1\r\n",
    "a line of the long list\r\n".repeat(60),
    `${ESC}[2S${ESC}[${WITH_BOX - 2};1Htwo lines\r\nas tmux puts them there\r\n`,
  ];
  for (const lines of printed) {
    stage.run("vim --version");
    await advance(t, 20);
    stage.output(lines);
    await advance(t, 150); // the shell's own work before its prompt
    endCommand(stage);
    await advance(t, 1000);
    assert.equal(stage.terminal.rows, WITH_BOX);
    assert.deepEqual(stage.told, []);
  }
});

test("a program that prints below its command and stays gets its size soon", async (t) => {
  const stage = await open(t);
  stage.run("top");
  await advance(t, 900);
  for (let i = 0; i < 28; i++) {
    stage.output(`sample ${i}\r\n`);
    await advance(t, 10);
  }
  assert.equal(stage.terminal.rows, WITH_BOX, "it may be over soon");
  await advance(t, 30);
  assert.deepEqual(stage.told, [{ rows: WITHOUT_BOX, late: 0 }]);
});

test("a program hears of no size when the box goes and is back at once", async (t) => {
  const stage = await open(t);
  stage.run("./quick");
  stage.output(`${ESC}[?1000h`); // the mouse: the app takes the box away
  await advance(t, LAYOUT_MS + 30);
  assert.equal(stage.terminal.rows, WITHOUT_BOX, "nothing had to wait");
  endCommand(stage);
  await advance(t, 1000);
  assert.equal(stage.terminal.rows, WITH_BOX);
  assert.ok(stage.told.every(({ rows }) => rows === WITH_BOX), `told: ${JSON.stringify(stage.told)}`);
});

test("a program that draws without a pause does not keep the size for long", async (t) => {
  const stage = await open(t);
  stage.run("./animation");
  stage.output(`${ESC}[?1049h`);
  const frames = async (count: number) => {
    for (let i = 0; i < count; i++) {
      stage.output(`${ESC}[Hframe`);
      await advance(t, 10);
    }
  };
  await frames(25);
  assert.equal(stage.terminal.rows, WITH_BOX, "it may still be at its first drawing");
  await frames(15);
  assert.equal(stage.terminal.rows, WITHOUT_BOX);
});

test("a program that shows nothing does not keep the size for ever", async (t) => {
  const stage = await open(t);
  stage.run("top");
  await advance(t, 1900);
  assert.equal(stage.terminal.rows, WITH_BOX, "it may have read the size and still be starting");
  await advance(t, 200);
  assert.equal(stage.terminal.rows, WITHOUT_BOX);
});

test("switching the screen to and fro does not keep the size for ever", async (t) => {
  const stage = await open(t);
  stage.run("./flicker");
  const flicker = async (times: number) => {
    for (let i = 0; i < times; i++) {
      stage.output(i % 2 ? `${ESC}[?1049l` : `${ESC}[?1049h`);
      await advance(t, LAYOUT_MS + 5);
      stage.room(40); // the window is made smaller meanwhile
      await advance(t, 14);
    }
  };
  await flicker(50);
  assert.equal(stage.terminal.rows, WITH_BOX);
  await flicker(10);
  assert.equal(stage.terminal.rows, 40);
});

test("an agent that draws under the prompt gets its size before it starts", async (t) => {
  const stage = await open(t);
  stage.run("claude");
  await advance(t, LAYOUT_MS + 70);
  assert.equal(stage.terminal.rows, WITHOUT_BOX);
  assert.deepEqual(stage.told.map(({ rows }) => rows), [WITHOUT_BOX]);
});

test("the window may be resized while any other command runs", async (t) => {
  const stage = await open(t);
  stage.run("make");
  stage.output("building\r\n");
  await advance(t, 5);
  stage.room(30);
  assert.equal(stage.terminal.rows, 30);
  await advance(t, 59);
  assert.deepEqual(stage.told, [], "the sizes of a window that is being dragged are not all told");
  await advance(t, 1);
  assert.deepEqual(stage.told, [{ rows: 30, late: 60 }]);
});

test("tmux hears at once of a pane that was split, and of one that is dragged when it rests", async (t) => {
  const stage = await open(t);
  setSessionMultiplexed(stage.sessionId, true);
  // Until it has heard of it, every screen it draws is as high as before.
  stage.room(16);
  assert.deepEqual(stage.told, [{ rows: 16, late: 0 }]);
  await advance(t, 60);
  assert.ok(stage.told.splice(0).every(({ rows }) => rows === 16));
  for (let rows = 15; rows >= 10; rows--) {
    stage.room(rows);
    await advance(t, 16);
  }
  assert.deepEqual(stage.told, []);
  await advance(t, 60);
  assert.deepEqual(stage.told.splice(0), [{ rows: 10, late: 60 }]);
  stage.room(WITH_BOX);
  assert.deepEqual(stage.told, [], "screens that are lower than the terminal do no harm");
});

/** What tmux has of these lines in a window of that width, with `rows` rows on
 * its screen: the rows above it and those on it. A line that needs more rows
 * than before pushes the first ones up, also where the last ones are empty. */
function asTmux(lines: string[], cols: number, rows: number): { above: string[]; screen: string[] } {
  const all = lines.flatMap((line) => line.match(new RegExp(`.{1,${cols}}`, "g")) ?? [""]);
  const empty = Array.from({ length: rows - lines.length }, () => "");
  return { above: all.slice(0, all.length - lines.length), screen: [...all.slice(all.length - lines.length), ...empty] };
}

for (const [cols, rows] of [[58, WITH_BOX], [30, 20], [79, WITH_BOX]]) {
  test(`inside tmux a screen that is not full loses no row in a window of ${cols} columns`, async (t) => {
    const command = "$ for i in $(seq 1 100); do echo one more line of it; sleep 0.02; done";
    const lines = [command, "one more line of it", "one more line of it", ""];
    const stage = await open(t);
    setSessionMultiplexed(stage.sessionId, true);
    stage.output(`${ESC}[?1h${ESC}=${ESC}[H${ESC}[2J${lines.join("\r\n")}`);
    await advance(t, 100);
    const { normal } = stage.terminal.buffer;
    const read = (from: number, to: number): string[] =>
      Array.from({ length: to - from }, (_, i) => normal.getLine(from + i)?.translateToString(true) ?? "");
    stage.room(rows, cols);
    const { above, screen } = asTmux(lines, cols, rows);
    assert.deepEqual(read(0, normal.baseY), above);
    assert.equal(normal.baseY + normal.cursorY, above.length + screen.indexOf(""), "the cursor stays in its line");
    stage.output(`${ESC}[?25l${ESC}[H${screen.map((row) => `${row}${ESC}[K`).join("\r\n")}${ESC}[?25h`);
    await advance(t, 100);
    assert.deepEqual(read(0, normal.length), [...above, ...screen], "once tmux has drawn it");
  });
}

test("another width is not the box's doing and does not wait", async (t) => {
  const stage = await open(t);
  stage.run("./editor");
  stage.output(`${ESC}[?1049h`);
  await advance(t, 5);
  stage.room(40, 60);
  assert.deepEqual([stage.terminal.rows, stage.terminal.cols], [40, 60]);
});

test("a changed setting fits the terminal when the size may change", async (t) => {
  const stage = await open(t);
  stage.run("./editor");
  stage.output(`${ESC}[?1049h`);
  await advance(t, LAYOUT_MS + 5);
  applyTerminalPrefs();
  assert.equal(stage.terminal.rows, WITH_BOX);
  stage.output("drawn");
  await advance(t, 60);
  assert.equal(stage.terminal.rows, WITHOUT_BOX);
});

test("the first size of a session does not wait", async (t) => {
  mockClock(t);
  const stage = create(t);
  stage.output(`${ESC}[?1049h`);
  await advance(t, 5);
  assert.deepEqual(stage.told, []);
  fitTerminal(stage.sessionId);
  assert.deepEqual(stage.told, [{ rows: WITH_BOX, late: 0 }]);
});

test("nothing is released after the end", async (t) => {
  mockClock(t);
  const terminal = new Terminal({ allowProposedApi: true });
  const released = t.mock.fn();
  const hold = createSizeHold(terminal, released);
  hold.begin("givenBack");
  await advance(t, 60);
  assert.equal(released.mock.callCount(), 1);
  hold.begin("taken");
  hold.dispose();
  await advance(t, 3000);
  assert.equal(released.mock.callCount(), 1);
});
