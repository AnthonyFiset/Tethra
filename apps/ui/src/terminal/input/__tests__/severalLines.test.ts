// terminal/input/sessionLine.ts with a shell that says what its line is while
// that has several lines: what the box shows, and what becomes of the line.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";
import type { PromptState } from "../../promptState";
import { narrowed, parseAnswer } from "../completion";
import { lineEnd, lineStart } from "../lineModel";
import { SessionLine, type LineAction } from "../sessionLine";
import { isTold, parseCan, parseLine } from "../shellLine";

const PROMPT = "% ";
const UP = "\x1b[A";
const DOWN = "\x1b[B";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const BACKSPACE = "\x7f";
const BREAK = "\x16\n";
const CAN = parseCan("I;v=1;s=zsh;sv=5.9;c=1;esc=0;two=0;l=1");

const tick = (): Promise<void> => new Promise((done) => setTimeout(done));

/** zsh's line editor, with the keys that the box sends. */
class Zsh {
  text: string[] = [];
  caret = 0;
  readonly ran: string[] = [];
  history: string[] = [];
  private back = 0;
  private column: number | null = null;
  private due: (string | [number, number, number, number])[] = [];
  private tells = false;
  private number = 0;
  private again = false;
  /** Its line can be changed on demand. */
  edits = true;

  get line(): string {
    return this.text.join("");
  }

  take(bytes: string): void {
    this.due.push(...(bytes.match(/\x1b\[200~.*?\x1b\[201~|\x1b\[3~|\x1b\[.|\x16.|\x1b.|./gsu) ?? []));
  }

  edit(edit: [number, number, number, number]): boolean {
    if (this.edits) this.due.push(edit);
    return this.edits;
  }

  get idle(): boolean {
    return this.due.length === 0 && !this.again;
  }

  /** Reads up to `most` of what has arrived. Returns its report and what it draws. */
  read(most: number): { report: string | null; draws: string } {
    // zsh can draw the line once more without having read a key.
    const read = this.again ? [] : this.due.splice(0, most);
    for (const one of read) this.press(one);
    const several = isTold(this.line);
    const body = `L;${this.caret};0;${this.line
      .replaceAll("\\", "\\\\")
      .replaceAll(";", "\\x3b")
      .replaceAll("\n", "\\x0a")
      .replaceAll("\t", "\\x09")};;${this.number}`;
    // When it was asked it always answers.
    const asked = read.some((one) => typeof one !== "string");
    const drawn = read.length > 0 || this.again;
    const report = asked || (drawn && (several || this.tells)) ? body : null;
    this.again = asked;
    this.tells = several;
    const front = this.text.slice(0, this.caret).join("");
    // tmux and zsh do not agree on how wide a sign of several characters is.
    const shows = `${PROMPT}${front}\x1b7${this.line.slice(front.length)}\x1b8`.replace(/[👍🏽🇨🇦\u200d\ufe0f]/gu, "");
    return { report, draws: `\r\x1b[2J\x1b[H${shows.replaceAll("\n", "\r\n")}` };
  }

  private press(key: string | [number, number, number, number]): void {
    if (typeof key !== "string") {
      const [start, end, length, number] = key;
      this.number = number;
      if (length === this.text.length) {
        this.text.splice(start, end - start);
        this.caret = start;
      }
      return;
    }
    const { text } = this;
    const at = this.text.slice(0, this.caret).join("").length;
    const start = [...this.line.slice(0, lineStart(this.line, at))].length;
    const end = [...this.line.slice(0, lineEnd(this.line, at))].length;
    const vertical = key === UP || key === DOWN;
    if (!vertical) this.column = null;
    else this.column ??= this.caret - start;
    if (key === LEFT) this.caret = Math.max(0, this.caret - 1);
    else if (key === RIGHT) this.caret = Math.min(text.length, this.caret + 1);
    else if (key === BACKSPACE && this.caret > 0) text.splice(--this.caret, 1);
    else if (key === "\x1b[3~") text.splice(this.caret, 1);
    else if (key === "\x01") this.caret = this.caret === start ? this.before(start) : start;
    else if (key === "\x05") {
      this.caret = this.caret === end && end < text.length ? this.after(end) : end;
    } else if (key === "\x0b") text.splice(this.caret, this.caret === end ? 1 : end - this.caret);
    else if (key === UP && start > 0) {
      const above = this.before(start);
      this.caret = Math.min(start - 1, above + (this.column ?? 0));
    } else if (key === DOWN && end < text.length) {
      this.caret = Math.min(this.after(end), end + 1 + (this.column ?? 0));
    } else if (vertical) this.recall(key === UP ? 1 : -1);
    else if (key === BREAK) this.put("\n");
    else if (key === "\r") {
      this.ran.push(this.line);
      this.set("");
    } else if (key.startsWith("\x1b[200~")) this.put(key.slice(6, -6));
    else if (!/^[\x00-\x1f\x7f]/.test(key)) this.put(key);
  }

  /** Where the line above the one at `start` begins, and the one below `end` ends. */
  private before(start: number): number {
    return start === 0 ? 0 : this.text.lastIndexOf("\n", start - 2) + 1;
  }

  private after(end: number): number {
    const next = this.text.indexOf("\n", end + 1);
    return next < 0 ? this.text.length : next;
  }

  private recall(by: number): void {
    const next = this.back + by;
    if (next < 0 || next > this.history.length) return;
    this.back = next;
    this.set(next === 0 ? "" : this.history[this.history.length - next]);
  }

  set(line: string): void {
    this.text = [...line];
    this.caret = this.text.length;
  }

  private put(text: string): void {
    this.text.splice(this.caret, 0, ...text);
    this.caret += [...text].length;
  }
}

class Box {
  readonly zsh = new Zsh();
  readonly line: SessionLine;
  readonly gaveUp: boolean[] = [];
  uncovered = false;
  offers = false;
  asked = 0;
  /** What there was to choose from, each time. */
  readonly choices: (string[] | undefined)[] = [];
  now = 1000;

  private constructor(readonly terminal: Terminal) {
    const reported: PromptState = {
      phase: "prompt",
      commandEpoch: 0,
      integrationSeen: true,
      shellBracketedPaste: true,
    };
    this.line = new SessionLine(
      {
        terminal: () => terminal,
        readLine: () => {
          const { active } = terminal.buffer;
          const row = active.getLine(active.baseY + active.cursorY)?.translateToString(true) ?? "";
          return row.padEnd(active.cursorX).replace(PROMPT, "");
        },
        reported: () => reported,
        runs: () => false,
        send: (bytes) => this.zsh.take(bytes),
        offers: () => this.offers,
        complete: () => {
          this.asked += 1;
          return Promise.resolve(true);
        },
        can: () => CAN,
        edit: (...edit) => Promise.resolve(this.zsh.edit(edit)),
        recall: () => Promise.resolve(false),
        escapeHangs: () => false,
        escapeTaken: () => undefined,
        choices: (answer) => {
          this.choices.push(narrowed(answer, this.line.view)?.map(({ candidate }) => candidate.shown));
        },
        paste: (text, _, prepare) => {
          void Promise.resolve(prepare?.()).then(
            () => this.zsh.take(`\x1b[200~${text}\x1b[201~`),
            () => undefined,
          );
        },
        named: () => undefined,
        suggests: () => false,
        uncover: (uncovered) => {
          this.uncovered = uncovered;
        },
        runLocal: () => undefined,
        gaveUp: (unsent) => this.gaveUp.push(unsent),
        changed: () => undefined,
      },
      () => this.now,
    );
    terminal.onWriteParsed(() => this.line.wrote());
  }

  static async open(t: TestContext, line = ""): Promise<Box> {
    const box = new Box(new Terminal({ cols: 80, rows: 30, allowProposedApi: true }));
    t.after(() => {
      box.line.dispose();
      box.terminal.dispose();
    });
    await box.hears();
    box.wait(0);
    if (line === "") return box;
    box.zsh.history = [line];
    box.key(UP);
    await box.hears();
    return box;
  }

  /** The shell reads so many keys, and the box is told what comes of them. */
  async hears(most = Number.POSITIVE_INFINITY): Promise<this> {
    await tick();
    const { report, draws } = this.zsh.read(most);
    if (report !== null) this.line.tells(parseLine(report));
    await new Promise<void>((done) => this.terminal.write(draws, done));
    await tick();
    return this;
  }

  async settle(): Promise<this> {
    const inside = this.line as unknown as { waiting: unknown[] };
    const busy = () => !this.zsh.idle || inside.waiting.length > 0;
    for (let i = 0; i < 8 || (busy() && i < 60); i += 1) {
      await this.hears();
      this.wait(120);
    }
    return this;
  }

  wait(ms: number): this {
    this.now += ms;
    this.line.refresh();
    return this;
  }

  key(...keys: string[]): this {
    for (const bytes of keys) this.line.perform({ kind: "send", bytes });
    return this;
  }

  type(text: string): this {
    for (const ch of text) this.line.perform(ch === "\n" ? { kind: "send", bytes: BREAK } : { kind: "text", text: ch });
    return this;
  }

  do(action: LineAction): this {
    this.line.perform(action);
    return this;
  }

  shows(text: string, caret: number): void {
    const { view } = this.line;
    assert.deepEqual([view.text, view.caret, this.uncovered], [text, caret, false]);
  }

  has(text: string, caret: number): void {
    this.shows(text, caret);
    const before = this.zsh.text.slice(0, this.zsh.caret).join("").length;
    assert.deepEqual([this.zsh.line, before], [text, caret]);
  }
}

test("a command of several lines is written and changed in the box, at once and on a slow way", async (t) => {
  for (const slow of [false, true]) {
    const box = await Box.open(t);
    const then = async (): Promise<void> => void (slow || (await box.settle()));
    box.type("for x in 1 2; do\n  echo $x\ndone");
    box.shows("for x in 1 2; do\n  echo $x\ndone", 31);
    await then();
    box.key(UP);
    box.shows("for x in 1 2; do\n  echo $x\ndone", 21);
    await then();
    box.type("-n ").key(LEFT, BACKSPACE);
    await then();
    box.shows("for x in 1 2; do\n  ec-ho $x\ndone".replace("ec-ho", "ec- ho"), 22);
    await box.settle();
    assert.equal(box.zsh.line, box.line.view.text);
    assert.deepEqual(box.gaveUp, []);
  }
});

test("the ends of a line are those of the one that the cursor is in", async (t) => {
  const box = await Box.open(t, "one\ntwo\nthree");
  await box.settle();
  box.has("one\ntwo\nthree", 13);
  box.key(LEFT, RIGHT, UP);
  box.shows("one\ntwo\nthree", 7);
  box.do({ kind: "goTo", end: "start", bytes: "\x01" }).shows("one\ntwo\nthree", 4);
  (await box.settle()).has("one\ntwo\nthree", 4);
  // There is none further than that, whatever zsh makes of the key.
  box.do({ kind: "goTo", end: "start", bytes: "\x01" });
  (await box.settle()).has("one\ntwo\nthree", 4);
  box.do({ kind: "goTo", end: "end", bytes: null });
  (await box.settle()).has("one\ntwo\nthree", 7);
  box.do({ kind: "deleteTo", end: "start", bytes: "\x15" });
  (await box.settle()).has("one\n\nthree", 4);
  // And then the line end in front of it.
  box.do({ kind: "deleteTo", end: "start", bytes: "\x15" });
  (await box.settle()).has("one\nthree", 3);
  box.do({ kind: "deleteTo", end: "end", bytes: "\x0b" });
  (await box.settle()).has("onethree", 3);
});

test("the end of a line is looked for behind what only the shell knows the outcome of", async (t) => {
  const box = await Box.open(t, "one\ntwo\nthree");
  await box.settle();
  // The first Up has no column yet that it is known to keep to.
  box.key(LEFT, UP).do({ kind: "goTo", end: "start", bytes: null }).type("a");
  (await box.settle()).has("one\natwo\nthree", 5);
  box.do({ kind: "goTo", end: "end", bytes: null }).type("b");
  (await box.settle()).has("one\natwob\nthree", 9);
  // A click in between still has its place.
  box.key(UP).do({ kind: "goTo", end: "start", bytes: null });
  box.line.moveTo(8);
  (await box.type("c").settle()).has("one\natwocb\nthree", 9);
  box.key(BACKSPACE, RIGHT);
  (await box.settle()).has("one\natwob\nthree", 9);
  // Also in a text that is not shown yet as it will be.
  box.line.moveTo(0);
  box.key("\x1bb").do({ kind: "goTo", end: "start", bytes: null }).type("1");
  assert.equal(box.line.view.text, "one\natwob\nthree");
  box.line.moveTo(8);
  box.type("2");
  (await box.settle()).has("1one\natwo2b\nthree", 10);
  box.key(BACKSPACE).line.moveTo(1);
  box.key(BACKSPACE).line.moveTo(8);
  (await box.settle()).has("one\natwob\nthree", 8);
  // And a part that was selected there.
  box.line.moveTo(0);
  box.key("\x1bb").do({ kind: "goTo", end: "start", bytes: null }).type("1");
  assert.equal(box.line.insertText({ start: 4, end: 6 }, "X", "api"), true);
  (await box.type("Y").settle()).has("1one\nXYwob\nthree", 7);
  box.line.insertText({ start: 5, end: 7 }, "at", "api");
  box.line.insertText({ start: 0, end: 1 }, "", "api");
  (await box.settle()).has("one\natwob\nthree", 0);
  box.line.moveTo(9);
  await box.settle();
  box.line.insertText({ start: 9, end: 9 }, "\n1\n2", "shortcut");
  box.do({ kind: "goTo", end: "start", bytes: null }).type("c");
  box.do({ kind: "deleteTo", end: "end", bytes: null });
  (await box.settle()).has("one\natwob\n1\nc\nthree", 13);
  assert.deepEqual(box.gaveUp, []);
});

test("all the keys for a second line can come before the shell has read one", async (t) => {
  const box = await Box.open(t);
  box.type("one\ntw").key(UP).do({ kind: "goTo", end: "end", bytes: null }).type("!");
  box.key(DOWN).do({ kind: "goTo", end: "end", bytes: null }).type("o");
  box.line.moveTo(0);
  (await box.type("#").settle()).has("#one!\ntwo", 1);
  assert.deepEqual(box.gaveUp, []);
});

test("what the shell tells of keys before a change is no answer to that", async (t) => {
  const box = await Box.open(t, "one\ntwo");
  await box.settle();
  box.line.moveTo(5);
  await box.hears(1);
  box.line.moveTo(2);
  await box.hears(1);
  box.type("X");
  box.line.moveTo(1);
  (await box.type("Y").settle()).has("oYnXe\ntwo", 2);
});

test("the arrows go through the lines first and then through the history", async (t) => {
  const box = await Box.open(t);
  box.zsh.history = ["ls", "if a\nb long\nfi"];
  box.key(UP);
  (await box.settle()).has("if a\nb long\nfi", 14);
  // The first arrow was pressed on an empty line, so it is the first column.
  box.key(UP);
  (await box.settle()).has("if a\nb long\nfi", 5);
  box.key(RIGHT, RIGHT, RIGHT, UP);
  box.shows("if a\nb long\nfi", 3);
  (await box.settle()).has("if a\nb long\nfi", 3);
  box.key(UP);
  (await box.settle()).has("ls", 2);
  box.key(DOWN);
  (await box.settle()).has("if a\nb long\nfi", 14);
});

test("a part of several lines gives way to a text, and to a paste", async (t) => {
  const box = await Box.open(t, "one\ntwo\nthree");
  await box.settle();
  assert.equal(box.line.insertText({ start: 2, end: 9 }, "X", "api"), true);
  box.shows("onXhree", 3);
  (await box.settle()).has("onXhree", 3);
  assert.equal(box.line.insertText({ start: 1, end: 3 }, "a\n\tb;c", "shortcut"), true);
  (await box.settle()).has("oa\n\tb;chree", 7);
  // What is typed while the paste is on its way comes behind it.
  box.line.insertText({ start: 0, end: 2 }, "2\n1", "shortcut");
  box.type("!");
  (await box.settle()).has("2\n1!\n\tb;chree", 4);
  assert.deepEqual(box.gaveUp, []);
});

test("where the shell cannot be asked, the keys make the change", async (t) => {
  const box = await Box.open(t, "a 漢\nb👍c\nd");
  box.zsh.edits = false;
  await box.settle();
  assert.equal(box.line.insertText({ start: 2, end: 5 }, "xy", "api"), true);
  await box.settle();
  (await box.settle()).has("a xy👍c\nd", 4);
});

test("a line that comes to be a single one is never seen as an older one", async (t) => {
  const box = await Box.open(t, "echo a\n");
  await box.settle();
  box.key(BACKSPACE);
  box.shows("echo a", 6);
  box.type("b");
  box.shows("echo ab", 7);
  (await box.settle()).has("echo ab", 7);
  box.type("\nc");
  (await box.settle()).has("echo ab\nc", 9);
  box.do({ kind: "submit", bytes: "\r" });
  await box.settle();
  assert.deepEqual(box.zsh.ran, ["echo ab\nc"]);
  assert.equal(box.line.view.text, "");
});

test("a sign of several characters is one for every key, and the box has what will run", async (t) => {
  for (const sign of ["👍🏽", "🇨🇦", "👩\u200d👩\u200d👧", "❤\ufe0f"]) {
    const { length } = sign;
    const cases: [string[], string, number][] = [
      [[BACKSPACE], "echo ab cd", 7],
      [[BACKSPACE, BACKSPACE, "Z"], "echo aZ cd", 7],
      [[LEFT, "x"], `echo abx${sign} cd`, 8],
      [[LEFT, BACKSPACE], `echo a${sign} cd`, 6],
      [[LEFT, RIGHT, "y"], `echo ab${sign}y cd`, 8 + length],
      [[LEFT, "\x1b[3~", "z"], "echo abz cd", 8],
    ];
    for (const [keys, text, caret] of cases) {
      for (const slow of [false, true]) {
        const box = await Box.open(t);
        box.type(`echo ab${sign} cd`).key(LEFT, LEFT, LEFT);
        await box.settle();
        for (const key of keys) {
          if (/^[a-z]$/i.test(key)) box.type(key);
          else box.key(key);
          if (slow) await box.settle();
        }
        await box.settle();
        box.has(text, caret);
        assert.deepEqual(box.gaveUp, []);
      }
    }
  }
});

test("Tab in a command of several lines opens the list, as in one line", async (t) => {
  const box = await Box.open(t, "echo a\ngit c");
  await box.settle();
  box.offers = true;
  box.key("\t");
  await tick();
  assert.equal(box.asked, 1);
  // What the candidates have in common is on the line before the shell tells it.
  box.zsh.set("echo a\ngit ch");
  box.line.answered(parseAnswer("C;2;11;13;13;echo a\\x0agit ch;checkout;;;;cherry;;;"));
  assert.deepEqual(box.choices, [["checkout", "cherry"]]);
  box.shows("echo a\ngit ch", 13);
  assert.ok(box.zsh.idle, "no Tab goes to the shell");
  await box.settle();
  box.has("echo a\ngit ch", 13);
});

test("a line that the shell does not tell is shown by the shell", async (t) => {
  const box = await Box.open(t, "one\ntwo");
  await box.settle();
  box.line.tells("unshown");
  assert.equal(box.uncovered, true);
  box.line.tells(parseLine("L;3;0;a\\x0ab;;0"));
  box.shows("a\nb", 3);
});

/** The same sequence for the same seed. */
function dice(seed: number): (below: number) => number {
  let state = seed;
  return (below) => {
    state = (Math.imul(state, 1103515245) + 12345) >>> 0;
    return Math.floor((state / 2 ** 32) * below);
  };
}

test("whatever is done to ten lines, the shell has what the box shows", async (t) => {
  const start = `greet() {\n  local name="$1"\n\tif [ -z "$name" ]; then\n    echo "who; 漢字?"\n  fi\n\n  for x in 1 2; do\n    echo "$x 👍 $name"\n  done\n}`;
  const pieces = ["x", "ab c", "漢", "👍", ";", "\\", "\n", '"', "é"];
  for (let seed = 1; seed <= 12; seed += 1) {
    const roll = dice(seed);
    const box = await Box.open(t, start);
    await box.settle();
    const done: string[] = [];
    let late = false;
    for (let i = 0; i < 40; i += 1) {
      const { text, caret } = box.line.view;
      // Behind a key that only the shell knows the use of, the box is late.
      const inside = box.line as unknown as { ahead: { certain: boolean }; line: { known: boolean } };
      const current = inside.ahead.certain && inside.line.known;
      late ||= !current;
      const places = [0, ...[...text].map(((sum) => (ch: string) => (sum += ch.length))(0))];
      const any = () => places[roll(places.length)];
      let wanted: [string, number] | null = null;
      const replace = (from: number, to: number, by: string): void => {
        if (box.line.insertText({ start: from, end: to }, by, "api")) {
          wanted = [text.slice(0, from) + by + text.slice(to), from + by.length];
        }
      };
      const kind = roll(9);
      if (kind === 0) {
        const to = any();
        if (box.line.moveTo(to)) wanted = [text, to];
      } else if (kind === 1) {
        const [from, to] = [any(), any()].sort((a, b) => a - b);
        replace(from, to, ["", "Z", "漢"][roll(3)]);
      } else if (kind === 2) box.key([UP, DOWN, LEFT, RIGHT][roll(4)]);
      else if (kind === 3) box.key(BACKSPACE);
      else if (kind === 4) {
        const end = roll(2) ? "start" : "end";
        box.do({ kind: roll(2) ? "goTo" : "deleteTo", end, bytes: null });
      } else {
        const piece = pieces[roll(pieces.length)];
        box.type(piece);
        wanted = [text.slice(0, caret) + piece + text.slice(caret), caret + piece.length];
      }
      done.push(`${kind}`);
      // A slow way: some keys are answered, or none, or all of them.
      if (current && wanted !== null && roll(3) === 0) {
        await box.settle();
        const [line, to] = wanted as [string, number];
        assert.deepEqual([box.line.view.text, box.line.view.caret], [line, to], `${seed}: ${done}`);
      } else for (let n = roll(3); n > 0; n -= 1) await box.hears(1 + roll(3));
      box.wait(roll(60));
    }
    await box.settle();
    // Keys that undo each other can be read at once. Then nothing tells of them.
    box.wait(2100);
    await box.settle();
    const before = box.zsh.text.slice(0, box.zsh.caret).join("").length;
    const { text, caret } = box.line.view;
    assert.deepEqual([text, caret, box.uncovered], [box.zsh.line, before, false], `${seed}: ${done}`);
    // A change to a line that has become another one is not made.
    if (!late) assert.deepEqual(box.gaveUp, [], `${seed}: ${done}`);
  }
});
