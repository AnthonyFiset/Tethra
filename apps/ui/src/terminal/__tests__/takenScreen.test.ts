// A pager in a tab that runs in tmux. tmux draws its pages over the screen, and
// they go up into the scrollback like output; tmux itself has none of them. A
// small stand-in for tmux sends what it sends and answers what it answers.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import type { KeptRowsDto } from "../../lib/generated/KeptRowsDto";
import { mockKeptRows } from "../../lib/ipc.mock";
import { sessionFullScreen, subscribeBlockChanges } from "../blocks";
import { noteCut, rowsMissing, rowsSettled, setSessionMux } from "../missingRows";
import { setSessionMultiplexed } from "../paste";
import { createTerminal, disposeTerminal, writeTerminal } from "../registry";
import { hasOtherScreen, noteDrawnAnew, screenResized, screenTaken } from "../takenScreen";
import { mockClock } from "./ptySession";

const COLS = 40;
let opened = 0;

class Tmux {
  readonly id = `taken-${++opened}`;
  readonly terminal: Terminal;
  readonly asked: ReturnType<typeof mockKeptRows>;
  readonly askedAt: number[] = [];
  /** The command that runs, as the blocks know it. */
  by = { running: false };
  rows: string[] = ["$ "];
  height = 12;
  /** What the program has on the other screen. */
  page: string[] | null = null;
  /** Its name says that it takes the screen. */
  named = false;
  /** How many rows were above the screen when it took that. */
  private history = 0;
  /** So many more rows come from lines that are too long for the window. */
  wrapped = 0;
  /** The host does not answer. */
  silent = false;
  /** The first row of the screen when it was cleared last. */
  private top = 0;
  /** The rows that were on it. tmux has kept them, and this terminal has not. */
  private readonly gone = new Set<number>();

  constructor(t: TestContext, scrollback = 5000) {
    const { terminal } = createTerminal(this.id, { onInput: () => undefined, onResize: () => undefined });
    t.after(() => disposeTerminal(this.id));
    terminal.options.scrollback = scrollback;
    terminal.resize(COLS, this.height);
    this.terminal = terminal;
    setSessionMultiplexed(this.id, true);
    setSessionMux(this.id, "rig");
    this.asked = mockKeptRows((id, rows) => (id === this.id && !this.silent ? this.answer(rows) : null));
    this.send("$ ");
  }

  private send(text: string): void {
    writeTerminal(this.id, new TextEncoder().encode(text));
  }
  parsed(): Promise<void> {
    return new Promise((resolve) => this.terminal.write("", resolve));
  }
  private above(): number {
    return Math.max(this.top, this.rows.length - this.height);
  }
  private screen(): string[] {
    const rows = this.page ?? this.rows.slice(this.above());
    return [...rows, ...Array<string>(this.height - rows.length).fill("")];
  }
  answer(asked: number): KeptRowsDto {
    this.askedAt.push(Date.now());
    const history = (this.page ? this.history : this.above()) + this.wrapped;
    const above = Math.min(history, asked);
    const rows = [...this.rows.slice(Math.max(0, history - above), history), ...this.screen()];
    return {
      cols: this.terminal.cols, rows: this.height, above, history,
      whole: above === history, fullScreen: this.page !== null, text: rows.join("\r\n"),
    };
  }

  /** The shell runs a command that prints, and prompts again. */
  async run(command: string, ...output: string[]): Promise<void> {
    this.rows[this.rows.length - 1] += command;
    this.rows.push(...output, "$ ");
    this.send(`${command}\r\n${[...output, "$ "].join("\r\n")}`);
    await this.parsed();
  }
  /** Ctrl+L: what is on the screen goes up into the history of tmux. */
  async clear(): Promise<void> {
    for (let row = this.above(); row < this.rows.length; row++) this.gone.add(row);
    this.top = this.rows.length;
    this.rows.push("$ ");
    this.send("\x1b[2;1H\x1b[J\x1b[H\x1b[K$ ");
    await this.parsed();
  }
  /** Draws all of the screen, as tmux does when a program changes it. */
  async redraw(forSize = false): Promise<void> {
    await this.parsed();
    const { by, named } = this;
    if (by.running) noteDrawnAnew(this.id, this.terminal, { by, named, forSize });
    const last = this.page ? this.height : Math.min(this.rows.length - this.above(), this.height);
    this.send(`\x1b[?25l\x1b[H${this.screen().map((row) => `${row}\x1b[K`).join("\r\n")}\x1b[?25h\x1b[${last};3H`);
    await this.parsed();
  }
  /** A command starts a program that takes the other screen. */
  async open(command: string, page = this.pageFrom(0)): Promise<void> {
    this.rows[this.rows.length - 1] += command;
    this.rows.push("");
    this.send(`${command}\r\n`);
    this.by = { running: true };
    await this.take(page);
  }
  /** The command that runs has the other screen. */
  async take(page = this.pageFrom(0)): Promise<void> {
    this.history = this.above();
    this.page = page;
    await this.redraw();
  }
  pageFrom(first: number): string[] {
    return Array.from({ length: this.height }, (_, i) => `page ${first + i}`);
  }
  /** It goes on by so many rows, one line feed for each. */
  async turn(count: number): Promise<void> {
    const first = Number(this.page![0].slice(5)) + count;
    const next = this.pageFrom(first).slice(-Math.min(count, this.height));
    this.page = this.pageFrom(first);
    const skipped = "\n".repeat(count - next.length);
    this.send(`\x1b[${this.height};1H${skipped}${next.map((row) => `\n\r${row}\x1b[K`).join("")}`);
    await this.parsed();
  }
  /** It gives the screen back; its command prints that much more. */
  async close(...output: string[]): Promise<void> {
    this.page = null;
    this.rows.splice(-1, 1, ...output, "$ ");
    await this.redraw();
  }
  async end(): Promise<void> {
    this.by.running = false;
    this.send("\x1b[?25h");
    await this.parsed();
  }
  /** Another connection: the screen goes up with a line of the app's own below
   * it, and tmux draws what it has. */
  async reconnect(): Promise<void> {
    this.send(`\x1b[${this.height};1H${"\n".repeat(this.height)}`);
    noteCut(this.id);
    this.send(`\x1b[1;1HReconnected. Output may be missing here.\x1b[K\x1b[${this.height};1H\n\x1b[1;1H`);
    noteCut(this.id);
    await this.redraw();
  }
  resize(cols: number, rows: number): void {
    this.height = rows;
    this.terminal.resize(cols, rows);
    screenResized(this.id, this.terminal);
  }

  shown(): string[] {
    const { normal } = this.terminal.buffer;
    const rows = Array.from({ length: normal.length }, (_, row) =>
      normal.getLine(row)!.translateToString(true).trimEnd(),
    );
    while (rows.at(-1) === "") rows.pop();
    return rows;
  }
  expected(): string[] {
    return this.rows.filter((_, row) => !this.gone.has(row)).map((row) => row.trimEnd());
  }
  hasPages(): boolean {
    return this.shown().some((row) => row.startsWith("page"));
  }
}

const numbered = (name: string, count: number): string[] => Array.from({ length: count }, (_, i) => `${name} ${i}`);
const pause = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

test("what a pager has drawn goes once it is over, for the rows that were on the screen", async (t) => {
  const tmux = new Tmux(t);
  await tmux.run("seq", ...numbered("row", 60));
  await tmux.run("ls", "one", "two");
  const before = tmux.shown();
  assert.equal(hasOtherScreen(tmux.id), false);

  await tmux.open("git log");
  assert.equal(hasOtherScreen(tmux.id), false, "the host has not said so");
  await pause(200);
  assert.deepEqual(tmux.asked.map(({ rows }) => rows), [1], "a screen, and no more than that");
  assert.equal(hasOtherScreen(tmux.id), true);
  await tmux.turn(12);
  await tmux.turn(40);
  await tmux.turn(1);
  assert.ok(tmux.hasPages());

  await tmux.close();
  await tmux.end();
  assert.equal(hasOtherScreen(tmux.id), false);
  const screen = tmux.shown().slice(-12);
  await rowsSettled(tmux.id);
  assert.deepEqual(tmux.shown(), tmux.expected());
  assert.deepEqual(tmux.shown().slice(0, before.length - 1), before.slice(0, -1));
  assert.deepEqual(tmux.shown().slice(-12), screen, "the screen stays as it is");
  assert.equal(tmux.asked.length, 2);
  assert.equal(screenTaken(tmux.id), null);
  await pause(1300);
  assert.equal(tmux.asked.length, 2, "and nobody asks again");
});

test("nothing of it waits for a question: it is asked when the screen is calm", async (t) => {
  const tmux = new Tmux(t);
  await tmux.run("seq", ...numbered("row", 30));
  await tmux.open("man ls");
  await pause(200);
  await tmux.turn(30);
  await tmux.close();
  await tmux.end();
  await pause(1500);
  assert.deepEqual(tmux.shown(), tmux.expected());
});

test("so it is where the app's box goes meanwhile, and the screen has more rows", async (t) => {
  const tmux = new Tmux(t);
  await tmux.run("seq", ...numbered("row", 60));
  await tmux.open("less f");
  tmux.resize(COLS, 15);
  await tmux.redraw(true);
  await pause(200);
  await tmux.turn(25);
  await tmux.close();
  await tmux.end();
  tmux.resize(COLS, 12);
  await tmux.redraw(true);
  await rowsSettled(tmux.id);
  assert.deepEqual(tmux.shown(), tmux.expected());

  // And where it stays taller.
  await tmux.open("less f");
  await pause(1100);
  await tmux.turn(25);
  tmux.resize(COLS, 20);
  await tmux.close();
  await tmux.end();
  await rowsSettled(tmux.id);
  assert.deepEqual(tmux.shown(), tmux.expected());
});

test("a command that goes on after its editor has the rows right before it ends", async (t) => {
  const tmux = new Tmux(t);
  await tmux.run("seq", ...numbered("row", 60));
  await tmux.open("git commit");
  await pause(200);
  await tmux.turn(18);
  await tmux.close(...numbered("wrote", 30));
  // The host is asked again only a second after the last time.
  await pause(1600);
  assert.equal(tmux.by.running, true);
  assert.deepEqual(tmux.shown(), tmux.expected());
  assert.equal(screenTaken(tmux.id), null);
});

test("an editor that another command has opened has all of the window, until it gives it back", async (t) => {
  const tmux = new Tmux(t);
  await tmux.run("seq", ...numbered("row", 60));
  const told: boolean[] = [];
  t.after(subscribeBlockChanges(tmux.id, () => told.push(sessionFullScreen(tmux.id))));
  await tmux.open("git commit");
  assert.equal(sessionFullScreen(tmux.id), false, "that could be output as well");
  await pause(200);
  assert.equal(told.at(-1), true, "the host has said it, and the window hears of it");

  // The prompt box has gone, and tmux draws the screen for more rows.
  tmux.resize(COLS, 15);
  await tmux.redraw(true);
  assert.equal(sessionFullScreen(tmux.id), true, "the size does not change with every doubt");
  assert.equal(hasOtherScreen(tmux.id), false, "but no key is sent for it while there is one");
  await pause(1200);
  assert.equal(hasOtherScreen(tmux.id), true);

  // The editor is over and the command goes on.
  await tmux.close("wrote it");
  assert.equal(sessionFullScreen(tmux.id), true);
  await pause(2400);
  assert.equal(told.at(-1), false);
  assert.equal(tmux.by.running, true);
  assert.deepEqual(tmux.shown(), tmux.expected());

  // The end of a command is the end of its program.
  await tmux.end();
  await tmux.open("crontab -e");
  await pause(4200);
  assert.equal(sessionFullScreen(tmux.id), true);
  await tmux.close();
  await tmux.end();
  assert.equal(sessionFullScreen(tmux.id), false);
});

test("so it is a few commands after Ctrl+L, where tmux has rows that were taken away here", async (t) => {
  const tmux = new Tmux(t);
  await tmux.run("seq", ...numbered("row", 60));
  await tmux.clear();
  await tmux.run("echo one", "one");
  await tmux.clear();
  await tmux.run("echo two", "two");
  for (const command of ["less f", "vi f"]) {
    await tmux.open(command);
    await pause(1100);
    await tmux.turn(30);
    await tmux.close();
    await tmux.end();
    await rowsSettled(tmux.id);
    assert.deepEqual(tmux.shown(), tmux.expected(), command);
  }
});

test("two programs, one after the other, leave nothing of either", async (t) => {
  const tmux = new Tmux(t);
  await tmux.run("seq", ...numbered("row", 60));
  await tmux.open("less a");
  await pause(200);
  await tmux.turn(20);
  await tmux.close();
  await tmux.end();
  await tmux.open("less b");
  await tmux.turn(30);
  await tmux.close();
  await tmux.end();
  await rowsSettled(tmux.id);
  assert.deepEqual(tmux.shown(), tmux.expected());
});

test("what tmux draws for another reason changes nothing, and is asked about less and less", async (t) => {
  mockClock(t);
  const tmux = new Tmux(t);
  let over = false;
  const play = async (): Promise<void> => {
    await tmux.run("seq", ...numbered("row", 40));
    tmux.by = { running: true };
    const before = tmux.shown();
    for (let at = 0; at < 600; at++) {
      await tmux.redraw();
      await pause(100);
    }
    await tmux.end();
    await rowsSettled(tmux.id);
    assert.deepEqual(tmux.shown(), before);
    assert.equal(hasOtherScreen(tmux.id), false);
  };
  const played = play().finally(() => (over = true));
  while (!over) {
    t.mock.timers.tick(5);
    await new Promise((resolve) => setImmediate(resolve));
  }
  await played;
  const pauses = tmux.askedAt.slice(1).map((at, i) => at - tmux.askedAt[i]);
  assert.ok(pauses.length >= 5 && pauses[0] >= 1000, `${pauses}`);
  for (let i = 1; i < 5; i++) assert.ok(pauses[i] > 1.7 * pauses[i - 1], `${pauses}`);
});

test("the rows in view stay while those below them go", async (t) => {
  const tmux = new Tmux(t);
  await tmux.run("seq", ...numbered("row", 60));
  await tmux.open("less f");
  await pause(200);
  await tmux.turn(40);
  await tmux.close();
  await tmux.end();
  tmux.terminal.scrollToLine(20);
  await rowsSettled(tmux.id);
  assert.deepEqual(tmux.shown(), tmux.expected());
  assert.equal(tmux.terminal.buffer.active.viewportY, 20);
});

/** Selects the row with `text`. xterm has no selection outside a page: this
 * keeps one as it does, in cells of the rows. Returns what is selected. */
function select(tmux: Tmux, text: string): () => string {
  const { terminal } = tmux;
  const row = tmux.shown().indexOf(text);
  let ends: { selectionStart: [number, number]; selectionEnd: [number, number] } | null = {
    selectionStart: [0, row],
    selectionEnd: [text.length, row],
  };
  const service = { get _model() { return ends ?? {}; } };
  Object.assign((terminal as unknown as { _core: object })._core, { _selectionService: service });
  const at = ([x, y]: [number, number]) => ({ x, y });
  terminal.getSelectionPosition = () => ends ? { start: at(ends.selectionStart), end: at(ends.selectionEnd) } : undefined;
  terminal.clearSelection = () => void (ends = null);
  return () => {
    if (!ends) return "";
    const [[from, y], [to]] = [ends.selectionStart, ends.selectionEnd];
    return terminal.buffer.normal.getLine(y)?.translateToString(false, from, to) ?? "";
  };
}

test("a selection goes with the pages that it is in, and stays on the rows that stay", async (t) => {
  for (const [text, stays] of [["page 5", false], ["row 20", true], ["row 59", true]] as const) {
    const tmux = new Tmux(t);
    await tmux.run("seq", ...numbered("row", 60));
    await tmux.open("less f");
    await pause(200);
    await tmux.turn(40);
    await tmux.close();
    await tmux.end();
    const selected = select(tmux, text);
    assert.equal(selected(), text);
    await rowsSettled(tmux.id);
    assert.deepEqual(tmux.shown(), tmux.expected());
    assert.equal(selected(), stays ? text : "", text);
  }
});

test("pages that went by too fast are not missing when the program is over", async (t) => {
  for (const silent of [false, true]) {
    const tmux = new Tmux(t);
    await tmux.run("seq", ...numbered("row", 60));
    await tmux.open("less f");
    await pause(200);
    await tmux.turn(40);
    assert.equal(rowsMissing(tmux.id, 0, Infinity), true);
    if (silent) {
      // Nobody answers, until they are not asked for any more.
      tmux.silent = true;
      for (let i = 0; i < 4; i++) await rowsSettled(tmux.id);
      tmux.silent = false;
    }
    await tmux.close();
    await tmux.end();
    await rowsSettled(tmux.id);
    assert.deepEqual(tmux.shown(), tmux.expected());
    assert.equal(rowsMissing(tmux.id, 0, Infinity), false, silent ? "given up before" : "asked for");
  }
});

test("what is drawn before the host was asked goes only where its program is known for taking the screen", async (t) => {
  for (const named of [false, true]) {
    const tmux = new Tmux(t);
    tmux.named = named;
    await tmux.run("seq", ...numbered("row", 60));
    await tmux.open("some-tool");
    await tmux.turn(20);
    await tmux.close();
    await tmux.end();
    const shown = tmux.shown();
    await rowsSettled(tmux.id);
    // Without a name it can be what the command had to say.
    assert.deepEqual(tmux.shown(), named ? tmux.expected() : shown);
    assert.equal(tmux.asked.length, named ? 1 : 0);
  }
});

/** Rows that say nothing about the place they are in. */
const alike = Array.from({ length: 60 }, (_, i) => `y ${i % 3}`);

test("where the rows above are alike their number tells the place, also in a window that has grown", async (t) => {
  for (const grown of [0, 3]) {
    const tmux = new Tmux(t);
    await tmux.run("yes", ...alike);
    await tmux.open("less f");
    await pause(200);
    if (grown) {
      tmux.resize(COLS, 12 + grown);
      await tmux.redraw(true);
    }
    await tmux.turn(25);
    await tmux.close();
    await tmux.end();
    await rowsSettled(tmux.id);
    assert.deepEqual(tmux.shown(), tmux.expected(), `${grown} rows more`);
  }
});

test("but not a number that another program of the command was counted with", async (t) => {
  const tmux = new Tmux(t);
  await tmux.run("yes", ...alike);
  await tmux.open("git rebase -i");
  await tmux.turn(20);
  // It prints, and opens the editor once more before the host was asked.
  await tmux.close("y 0", "y 1", "y 2");
  await tmux.take();
  await pause(200);
  await tmux.close();
  await tmux.end();
  const shown = tmux.shown();
  await rowsSettled(tmux.id);
  assert.deepEqual(tmux.shown(), shown);
});

test("nor one that was counted at another width", async (t) => {
  const tmux = new Tmux(t);
  await tmux.run("seq", ...numbered("row", 60));
  await tmux.open("less f");
  // Lines that are too long for the narrow window are two rows there.
  tmux.resize(30, 12);
  tmux.wrapped = 30;
  await tmux.redraw(true);
  await pause(200);
  assert.deepEqual(tmux.asked.length, 1);
  tmux.resize(COLS, 12);
  tmux.wrapped = 0;
  await tmux.redraw(true);
  await tmux.turn(20);
  await tmux.close();
  await tmux.end();
  await rowsSettled(tmux.id);
  assert.deepEqual(tmux.shown(), tmux.expected());
});

test("more pages than the scrollback holds: tmux gives all that there is room for", async (t) => {
  const tmux = new Tmux(t, 50);
  await tmux.run("seq", ...numbered("row", 100));
  await tmux.open("less f");
  await pause(200);
  for (let i = 0; i < 12; i++) await tmux.turn(10);
  await tmux.close();
  await tmux.end();
  await rowsSettled(tmux.id);
  assert.deepEqual(tmux.shown(), tmux.expected().slice(-62));
});

test("the pages go as well where the connection was lost before the pager came", async (t) => {
  for (const since of [0, 2, 30]) {
    const tmux = new Tmux(t);
    await tmux.run("seq", ...numbered("row", 60));
    await tmux.reconnect();
    if (since > 0) await tmux.run("seq", ...numbered("new", since));
    const before = tmux.shown();
    const cut = before.findIndex((row) => row.startsWith("Reconnected"));
    assert.ok(cut > 0);
    await tmux.open("less f");
    await pause(200);
    await tmux.turn(40);
    await tmux.close();
    await tmux.end();
    assert.ok(tmux.hasPages());
    await rowsSettled(tmux.id);
    assert.equal(tmux.hasPages(), false, `${since} rows since`);
    assert.deepEqual(tmux.shown().slice(0, before.length - 1), before.slice(0, -1));
    assert.deepEqual(tmux.shown().slice(cut + 1), tmux.expected().slice(-tmux.shown().length + cut + 1));
  }
});

test("where it cannot be told what was there, all stays as it is", async (t) => {
  const tmux = new Tmux(t);
  await tmux.run("seq", ...numbered("row", 60));
  await tmux.open("less f");
  await pause(200);
  await tmux.turn(20);
  // The connection was lost: a line of the app's own comes between.
  noteCut(tmux.id);
  await tmux.redraw();
  await tmux.turn(20);
  await tmux.close();
  await tmux.end();
  const cut = tmux.shown();
  await rowsSettled(tmux.id);
  assert.deepEqual(tmux.shown(), cut);
  assert.equal(screenTaken(tmux.id), null);

  // The host does not answer any more.
  const silent = new Tmux(t);
  await silent.run("seq", ...numbered("row", 60));
  await silent.open("less f");
  await pause(200);
  await silent.turn(20);
  await silent.close();
  await silent.end();
  silent.silent = true;
  const shown = silent.shown();
  await rowsSettled(silent.id);
  await pause(3500);
  assert.deepEqual(silent.shown(), shown);
  assert.equal(silent.asked.length, 4, "it is asked three times, and not for ever");
  assert.equal(rowsMissing(silent.id, 0, Infinity), false);
});
