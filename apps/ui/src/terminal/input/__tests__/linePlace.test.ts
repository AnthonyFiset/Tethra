// terminal/input/linePlace.ts on the real terminal: where the shell's line is
// on the grid, and what it reads in full.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import { LinePlace, type SeenLine } from "../linePlace";

const COLS = 20;
const ONE_ROW = "dev:~% ";
const TWO_ROWS = "~ on main\r\n❯ ";
/** A line that takes three rows behind ONE_ROW. */
const LONG = `echo ${"a".repeat(30)}`;
/** When a row is full, both shells write a blank and go back. zsh clears the row too. */
const ZSH_WRAP = " \r\x1b[K";
const BASH_WRAP = " \r";
/** zsh marks output that has no line end, and fills the rest of its row. */
const FILL = `\x1b[7m%\x1b[27m${" ".repeat(COLS - 1)}\r \r\x1b[J`;

/** A terminal, and what the prompt box makes of the line on it. */
class Grid {
  readonly place: LinePlace;

  private constructor(readonly terminal: Terminal) {
    this.place = new LinePlace(terminal);
  }

  static blank(t: TestContext, cols = COLS): Grid {
    const grid = new Grid(new Terminal({ cols, rows: 8, allowProposedApi: true }));
    t.after(() => grid.terminal.dispose());
    return grid;
  }

  /** A grid on which the shell has reported a prompt and then drawn it. */
  static async open(t: TestContext, prompt: string): Promise<Grid> {
    const grid = Grid.blank(t);
    await grid.write("done\r\n");
    grid.place.prompted();
    grid.sees("");
    await grid.write(prompt);
    grid.is("");
    return grid;
  }

  write(output: string): Promise<void> {
    return new Promise((done) => this.terminal.write(output, done));
  }

  /** Characters or Backspaces, and what the shell writes for them. */
  type(echo: string): Promise<void> {
    this.place.typed();
    return this.write(echo);
  }

  /** Any other key, and what the shell writes for it. */
  key(output: string): Promise<void> {
    this.place.keySent();
    return this.write(output);
  }

  /** `read`: what can be read on the cursor's row behind the prompt. */
  sees(read: string | null): SeenLine {
    return this.place.see(read);
  }

  /** The line is known in full, and is this. */
  is(line: string, read = line, behind = ""): void {
    assert.deepEqual(this.sees(read), { text: line, behind, whole: true });
  }

  /** Only this much of it is known. */
  isPart(read: string): void {
    const { text, whole } = this.sees(read);
    assert.deepEqual({ text, whole }, { text: read, whole: false });
  }
}

test("the line is what follows the prompt, of one row or of two", async (t) => {
  for (const prompt of [ONE_ROW, TWO_ROWS]) {
    const grid = await Grid.open(t, prompt);
    await grid.type("cd ");
    grid.is("cd ");
    await grid.type("src");
    grid.is("cd src");
    await grid.key("\b\b");
    grid.is("cd src", "cd src", "rc");
    // Null: the line cannot be told from the rest of the screen.
    assert.equal(grid.sees(null).text, null);
    assert.equal(grid.sees(null).whole, false);
  }
});

test("the prompt is what stood there before anything was typed", async (t) => {
  // Nothing ends this one, so what is read of the row goes wrong at times: it
  // has the prompt in it, or it stops at a character that could end a prompt.
  const grid = await Grid.open(t, "λ ");
  await grid.type("l");
  grid.is("l", "λ l");
  await grid.type("s $");
  grid.is("ls $", "");
  await grid.type("HO");
  grid.is("ls $HO", "HO");
  // One that changes while the line stands is known by what is read again.
  const mode = await Grid.open(t, "[I] % ");
  await mode.type("ls");
  mode.is("ls");
  await mode.key("\r[N] % ls\b");
  mode.is("ls", "ls", "s");
  // The last of it can arrive together with what is typed first.
  const late = await Grid.open(t, "dev:~%");
  await late.type(" l");
  late.is("l");
});

test("the prompt of the command before is known when it comes again", async (t) => {
  const grid = await Grid.open(t, "λ ");
  await grid.type("ls");
  grid.is("ls", "λ ls");
  grid.place.keySent();
  grid.place.prompted();
  // Typed ahead: echoed below the command, then behind the prompt.
  await grid.write("\r\ncd");
  grid.isPart("cd");
  await grid.write(`${FILL}λ cd`);
  grid.is("cd", "λ cd");

  // Nothing tells where this one ends before something is typed behind it.
  const path = Grid.blank(t);
  path.place.prompted();
  await path.write("me ~ ");
  path.isPart("me ~ ");
  await path.type("l");
  path.is("l");
  path.place.keySent();
  path.place.prompted();
  await path.write("\r\nme ~ ");
  path.is("", "me ~ ");
  // In another directory it is another one.
  path.place.keySent();
  path.place.prompted();
  await path.write("\r\nme ~/src ");
  path.isPart("me ~/src ");
});

test("where no prompt can be told, the line is what can be read", async (t) => {
  for (const wrap of [ZSH_WRAP, BASH_WRAP]) {
    const grid = Grid.blank(t);
    grid.place.prompted();
    await grid.write("box: ");
    // It may be the prompt, or text that was typed ahead of it.
    grid.isPart("box: ");
    await grid.type("ls");
    grid.is("box: ls");
    // Of a line that wraps only the last row can be, and that is not all.
    await grid.type(`${" a".repeat(6)}b${wrap}`);
    // In bash the empty row is known to belong to the one above.
    if (wrap === BASH_WRAP) grid.isPart("");
    else grid.sees("");
    await grid.type("c");
    grid.isPart("c");
  }
});

test("the prompt may still be arriving when the shell has reported it", async (t) => {
  const grid = await Grid.open(t, TWO_ROWS);
  grid.place.prompted();
  await grid.write("\r\n~ on main\r\n");
  grid.sees("");
  // Its last row comes with the first character of the line.
  await grid.type("❯ l");
  grid.is("l");
  await grid.type("s");
  grid.is("ls");
});

test("what was typed ahead of the prompt is not the line yet", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  grid.place.prompted();
  // The terminal echoes it where the output ended, and the shell takes it over.
  await grid.write("\r\nls");
  grid.isPart("ls");
  await grid.write(`\r\n${ONE_ROW}ls`);
  grid.is("ls");
  await grid.type(" -a");
  grid.is("ls -a");

  // zsh draws its prompt below what has been echoed.
  for (const prompt of [ONE_ROW, "dev:~/src% "]) {
    grid.place.prompted();
    await grid.write("\r\nls");
    grid.isPart("ls");
    await grid.write(`${FILL}${prompt}ls`);
    grid.is("ls");
    await grid.type(" -b");
    grid.is("ls -b");
  }
});

test("a line that wraps is known in full, in zsh as in bash", async (t) => {
  for (const wrap of [ZSH_WRAP, BASH_WRAP]) {
    for (const prompt of [ONE_ROW, TWO_ROWS]) {
      const grid = await Grid.open(t, prompt);
      const room = COLS - (prompt === ONE_ROW ? ONE_ROW.length : 2);
      const rows = [LONG.slice(0, room), LONG.slice(room, room + COLS), LONG.slice(room + COLS)];
      await grid.type(rows[0].slice(0, -1));
      grid.is(rows[0].slice(0, -1));
      await grid.type(rows[0].slice(-1) + wrap);
      grid.is(rows[0], "");
      if (rows[2]) {
        await grid.type(rows[1] + wrap);
        grid.is(rows[0] + rows[1], "");
      }
      await grid.type(rows[2] || rows[1]);
      grid.is(LONG, rows[2] || rows[1]);
    }
  }
});

test("a long line that came up all at once is known by its prompt", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  await grid.key(LONG);
  grid.is(LONG, "aa");
  // Its first row is above, and nothing tells which one that is.
  const late = new LinePlace(grid.terminal);
  assert.deepEqual(late.see("aa"), { text: "aa", behind: "", whole: false });
  // Nor does it when more comes up below.
  late.keySent();
  await grid.write("\r\nquote> b");
  assert.deepEqual(late.see("b"), { text: "b", behind: "", whole: false });
  // The next prompt is a new beginning.
  late.prompted();
  await grid.write(`\r\n${ONE_ROW}`);
  assert.deepEqual(late.see(""), { text: "", behind: "", whole: true });
});

test("a row that begins like a short prompt is not taken for one", async (t) => {
  for (const wrap of [ZSH_WRAP, BASH_WRAP]) {
    const grid = await Grid.open(t, "> ");
    // Typed faster than the box looks: it sees the line when it has wrapped.
    await grid.type(`echo ${"a".repeat(13)}${wrap}> x`);
    grid.isPart("x");
  }
});

test("a row that a key has brought up is not the line's", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  // A picker below the prompt, with a prompt of its own.
  await grid.key("\r\n  one\r\n  two\r\n> ");
  grid.isPart("");
  await grid.type("tw");
  grid.isPart("tw");
  // It takes itself off the screen and puts its choice on the line.
  await grid.key(`\r\x1b[K\x1b[A\x1b[K\x1b[A\x1b[K\x1b[A\x1b[${ONE_ROW.length + 1}Gcat two`);
  grid.is("cat two");
});

test("a further row of the command is not the line", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  await grid.type("echo 'a");
  grid.is("echo 'a");
  await grid.key("\r\nquote> ");
  grid.isPart("");
  await grid.type("b'");
  grid.isPart("b'");
  // The same when the Enter was sent before the line came into view.
  const fast = await Grid.open(t, ONE_ROW);
  await fast.key("echo 'a\r\nquote> ");
  fast.isPart("");
});

test("the screen was cleared and the line drawn again at the top", async (t) => {
  for (const prompt of [ONE_ROW, TWO_ROWS]) {
    const empty = await Grid.open(t, prompt);
    await empty.key(`\x1b[H\x1b[2J${prompt}`);
    empty.is("");
    await empty.type("ls");
    empty.is("ls");

    const begun = await Grid.open(t, prompt);
    await begun.type("make te");
    begun.is("make te");
    await begun.key(`\x1b[H\x1b[2J${prompt}make te`);
    begun.is("make te");
    await begun.type("st");
    begun.is("make test");
  }
});

test("the app wiped the terminal and left the line's row", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  await grid.type("ls");
  grid.is("ls");
  grid.terminal.clear();
  grid.is("ls");
  await grid.type(" -a");
  grid.is("ls -a");
});

test("a message was printed, and the line drawn again below it", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  await grid.type("make te");
  grid.is("make te");
  await grid.write(`\r\n[1] done\r\n${ONE_ROW}make te`);
  grid.is("make te");
  // A prompt of one character proves nothing: a picker's may look the same.
  const short = await Grid.open(t, "> ");
  await short.key("\r\n  one\r\n> tw");
  short.isPart("tw");
});

test("a narrower terminal leaves a part of the old line above the one that is drawn again", async (t) => {
  // zsh goes up by the rows the line took before, clears from there on and
  // draws it. By then the terminal has broken the first row in two.
  for (const [prompt, known] of [["dev@box:~% ", true], ["                  $ ", false]] as const) {
    const grid = Grid.blank(t, 40);
    const rows = (line: string, cols: number): number => Math.ceil((prompt + line).length / cols);
    const line = `echo ${"a".repeat(44)}`;
    const room = 40 - prompt.length;
    grid.place.prompted();
    await grid.write(prompt);
    grid.is("");
    await grid.type(`${line.slice(0, room)} \r\x1b[K${line.slice(room)}`);
    grid.is(line, line.slice(room));
    let before = rows(line, 40);
    for (const cols of [21, 13]) {
      grid.terminal.resize(cols, 8);
      await grid.write(`${"\x1b[A".repeat(before - 1)}\r\r\x1b[J${prompt}${line}\x1b[K`);
      before = rows(line, cols);
      const last = (prompt + line).slice((before - 1) * cols);
      if (known) grid.is(line, last);
      // With a single character in it, the prompt is not told from the line.
      else grid.isPart(last);
    }
    await grid.type("b");
    if (known) grid.is(`${line}b`, "ab");
  }
});

test("the next prompt begins somewhere else", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  await grid.type("cd src");
  grid.is("cd src");
  grid.place.prompted();
  await grid.write("\r\ndev:~/src% ");
  grid.is("");
  await grid.type("ls");
  grid.is("ls");

  // The report can arrive while the old line is still the last thing in view.
  const early = await Grid.open(t, TWO_ROWS);
  await early.type("ls");
  early.is("ls");
  early.place.prompted();
  early.is("ls");
  await early.write("\r\n~ on main\r\n❯ ");
  early.is("");
});

test("a prompt at the right edge leaves the line empty", async (t) => {
  const grid = Grid.blank(t);
  const RIGHT = "        main";
  const BACK = `\x1b[${ONE_ROW.length + 1}G`;
  grid.place.prompted();
  // The shell draws it and goes back to the line. That may come in two parts.
  await grid.write(`${ONE_ROW}\x1b[16Gmain`);
  grid.sees("main");
  await grid.write(BACK);
  grid.is("", "main");

  await grid.type("l");
  grid.is(`l${RIGHT.slice(1)}`, `l${RIGHT.slice(1)}`, RIGHT.slice(1));
  await grid.type("\b \b");
  grid.is("", "main");
  // A key that does nothing there changes nothing here.
  await grid.key("");
  grid.is("", "main");
  // A key can also put text behind the cursor, and that is the line.
  await grid.key(`ls${BACK}`);
  grid.is(`ls${RIGHT.slice(2)}`, `ls${RIGHT.slice(2)}`, `ls${RIGHT.slice(2)}`);
});

test("the cursor at the start of the line leaves the line as it is", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  await grid.type("ls");
  grid.is("ls");
  await grid.key("\b\b");
  grid.is("ls", "ls", "ls");
});
