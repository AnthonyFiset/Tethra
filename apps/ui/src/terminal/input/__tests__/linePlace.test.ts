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
    const seen = this.sees(read);
    const { text, whole } = seen;
    assert.deepEqual({ text, behind: seen.behind, whole }, { text: line, behind, whole: true });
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

test("a blank typed in front of the command is a part of the line", async (t) => {
  // It can keep the command out of the shell's history.
  const grid = await Grid.open(t, ONE_ROW);
  await grid.type(" ");
  grid.is(" ", "");
  await grid.type(" ");
  grid.is("  ", "");
  await grid.type("ls");
  grid.is("  ls", "ls");
  await grid.type("\b \b".repeat(4));
  grid.is("");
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
  assert.deepEqual(late.see("aa"), { text: "aa", behind: "", faint: 0, alike: false, whole: false, sure: false, gaps: [] });
  // Nor does it when more comes up below.
  late.keySent();
  await grid.write("\r\nquote> b");
  assert.deepEqual(late.see("b"), { text: "b", behind: "", faint: 0, alike: false, whole: false, sure: false, gaps: [] });
  // The next prompt is a new beginning.
  late.prompted();
  await grid.write(`\r\n${ONE_ROW}`);
  assert.deepEqual(late.see(""), { text: "", behind: "", faint: 0, alike: false, whole: true, sure: true, gaps: [] });
});

test("a line that wraps right where a suggestion begins", async (t) => {
  for (const wrap of [ZSH_WRAP, BASH_WRAP]) {
    const grid = await Grid.open(t, ONE_ROW);
    // Pasted, so all of it is there at the next look. What the shell suggests
    // begins with a blank, like a prompt at the right edge.
    const line = `echo ${"a".repeat(8)}`;
    await grid.type(`${line}${wrap} -n\b\b\b`);
    grid.is(`${line} -n`, " -n", " -n");
    // Where no prompt can be told, this is not all of the line.
    const odd = Grid.blank(t);
    odd.place.prompted();
    await odd.write("box: ");
    odd.isPart("box: ");
    await odd.type(`echo ${"a".repeat(10)}${wrap} -n\b\b\b`);
    odd.isPart(" -n");
  }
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

test("a line break put into a line that was wrapped", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  await grid.type(`echo one twot${BASH_WRAP}hree`);
  grid.is("echo one twothree", "hree");
  await grid.key("\x1b[A\x1b[17G");
  grid.is("echo one twothree", "echo one twot", "twothree");
  // bash writes blanks up to the edge, and the rest of the line behind them.
  // That is a row that wraps, like any other: nothing tells of the break.
  await grid.key("    twothree\r");
  assert.equal(grid.sees("twothree").whole, false);
  // Blanks inside a row are just blanks.
  await grid.key("\x1b[A\x1b[8G\x1b[J");
  await grid.type("echo    one t");
  grid.is("echo    one t");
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

test("the row above is full, and the prompt begins on its own", async (t) => {
  for (const ahead of ["", "ls"]) {
    const grid = Grid.blank(t);
    grid.place.prompted();
    await grid.write(`${"x".repeat(COLS)}\r\n${ONE_ROW}${ahead}`);
    // Text that was typed ahead may have begun up there.
    if (ahead) grid.isPart(ahead);
    else grid.is("");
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

test("a prompt at the right edge is not part of the line", async (t) => {
  const grid = Grid.blank(t);
  const RIGHT = "        main";
  const BACK = `\x1b[${ONE_ROW.length + 1}G`;
  grid.place.prompted();
  // The shell draws it and goes back to the line. That may come in two parts.
  await grid.write(`${ONE_ROW}\x1b[16Gmain`);
  grid.sees("main");
  await grid.write(BACK);
  grid.is("", "main");

  // What is read of the row has it, or has not: the block tracker can know better.
  await grid.type("l");
  grid.is("l", `l${RIGHT.slice(1)}`);
  grid.is("l");
  await grid.type("\b \b");
  grid.is("", "main");
  // A key that does nothing there changes nothing here.
  await grid.key("");
  grid.is("", "main");
  // A key can also put text behind the cursor, and that is the line.
  await grid.key(`ls${BACK}`);
  grid.is("ls", `ls${RIGHT.slice(2)}`, "ls");
  // The blank before the cursor was typed, the ones behind it were not.
  await grid.key("\x1b[2C");
  await grid.type(" ");
  grid.is("ls ", `ls${RIGHT.slice(2)}`);
  // The shell leaves it there while a blank is left between the two.
  await grid.type("-all");
  grid.is("ls -all", "ls -all main");
  await grid.key(BACK);
  grid.is("ls -all", "ls -all main", "ls -all");
  // It takes it away when the line gets there.
  await grid.key(`ls -all\x1b[K`);
  await grid.type("x");
  grid.is("ls -allx");

  // It stays at the edge when the terminal changes its width.
  grid.place.prompted();
  await grid.write(`\r\n${ONE_ROW}\x1b[16Gmain${BACK}`);
  grid.is("", "main");
  grid.terminal.resize(30, 8);
  await grid.write(`\r\x1b[J${ONE_ROW}\x1b[26Gmain${BACK}`);
  await grid.type("ls");
  grid.is("ls", `ls${" ".repeat(16)}main`);
  // And this is a command that ends in the same word.
  await grid.type(" main");
  grid.is("ls main", "ls main           main");
});

test("the same words as at the right edge can be typed", async (t) => {
  const grid = Grid.blank(t);
  const right = `\x1b[16Gmain\x1b[${ONE_ROW.length + 1}G`;
  const again = `\x1b[${ONE_ROW.length + 1}G\x1b[K`;
  grid.place.prompted();
  // Typed ahead of it.
  await grid.write(`${ONE_ROW}${right}main`);
  grid.is("main");
  grid.is("main", "main    main");
  await grid.key(`${again}${right}`);
  grid.is("", "main");
  // They stand where the prompt stood, with the cursor behind or on them.
  await grid.type("git add \x1b[Kmain");
  grid.is("git add main");
  await grid.key("\x1b[4D");
  grid.is("git add main", "git add main", "main");
  // They are the end of a word there.
  await grid.key(`${again}ls -a domain\x1b[6D`);
  grid.is("ls -a domain", "ls -a domain", "domain");
  // They stand somewhere else.
  await grid.key(`${again}ls main\x1b[7D`);
  grid.is("ls main", "ls main", "ls main");
});

test("what is set off from the cursor is the line's once a key was sent", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  await grid.type("a   b");
  grid.is("a   b");
  await grid.key("\x1b[4D");
  grid.is("a   b", "a   b", "   b");
  // So is the blank that keeps a command out of the history.
  await grid.key("\r\x1b[K");
  await grid.type(`${ONE_ROW} ls`);
  grid.is(" ls");
  await grid.key("\b\b\b");
  grid.is(" ls", " ls", " ls");
});

test("a prompt at the right edge that takes the last column too", async (t) => {
  const grid = Grid.blank(t);
  const prompt = (left: string): string => `${left}\x1b[17Gmain\x1b[${left.length + 1}G`;
  grid.place.prompted();
  await grid.write(prompt(ONE_ROW));
  grid.is("", "main");
  await grid.type("ls");
  grid.is("ls", "ls       main");
  assert.equal(grid.place.nothingBelow(), true);
  // A menu below the line.
  await grid.key(`\r\nnotes  src\x1b[A\x1b[${ONE_ROW.length + 3}G`);
  grid.is("ls", "ls       main");
  assert.equal(grid.place.nothingBelow(), false);
  await grid.key(`\r\x1b[J${prompt(ONE_ROW)}cd src`);
  grid.is("cd src", "cd src   main");
  const row = grid.terminal.buffer.active.baseY + grid.terminal.buffer.active.cursorY;
  // The command prints nothing, and the next prompt stands right below.
  grid.place.keySent();
  await grid.write("\r\n");
  assert.equal(grid.place.rowsBelow(row), 1);
  grid.place.prompted();
  await grid.write(prompt("dev:~/src% "));
  grid.is("", "main");
  await grid.type("ls");
  grid.is("ls", "ls   main");
});

test("a prompt at the right edge that comes up behind what was typed ahead", async (t) => {
  const grid = Grid.blank(t);
  for (const clock of ["12:01", "12:02"]) {
    // It is another one each time, and the line is never seen without text.
    grid.place.prompted();
    await grid.write(`\r\n${ONE_ROW}ls\x1b[15G${clock}\x1b[${ONE_ROW.length + 3}G`);
    grid.is("ls", `ls     ${clock}`);
    await grid.type(" ");
    grid.is("ls ", `ls     ${clock}`);
    await grid.key("\b");
    grid.is("ls", `ls     ${clock}`);
  }
  // A key that was sent ahead as well has moved the cursor. Nothing is hidden
  // of the line then: words in it can be set off from the cursor too.
  grid.place.prompted();
  await grid.write(`\r\n${ONE_ROW}ls -a\x1b[15G12:03\x1b[${ONE_ROW.length + 3}G`);
  grid.is("ls -a  12:03", "ls -a  12:03", " -a  12:03");
});

test("a prompt at the right edge that is right behind an empty line", async (t) => {
  const grid = Grid.blank(t);
  const right = ` main 12:00\x1b[${ONE_ROW.length + 1}G`;
  grid.place.prompted();
  await grid.write(ONE_ROW + right);
  grid.is("", "main 12:00");
  // The shell takes it away for the first character.
  await grid.type("l\x1b[K");
  grid.is("l");
  await grid.type(`\b\x1b[K${right}`);
  grid.is("", "main 12:00");
});

test("the prompts at the right edge of two lines, in the last column", async (t) => {
  const grid = Grid.blank(t, 30);
  const prompt = (left: string, right: string): string =>
    `${left}\x1b[${31 - right.length}G${right}\x1b[${left.length + 1}G`;
  grid.place.prompted();
  await grid.write(prompt(ONE_ROW, "12:01"));
  grid.is("", "12:01");
  // Each command leaves another one above the next prompt, which is another
  // one too. Text can have been typed ahead of it.
  const steps = [
    ["cd src", "dev:~/src% ", ""],
    ["cd a", "dev:/a% ", "ls"],
    ["cd /", "dev:/% ", ""],
  ];
  for (const [at, [command, left, ahead]] of steps.entries()) {
    await grid.type(command);
    grid.is(command, `${command} `);
    grid.place.keySent();
    grid.place.prompted();
    const clock = `12:0${at + 2}`;
    await grid.write(`\r\n${prompt(left + ahead, clock)}`);
    const read = ahead ? ahead + clock.padStart(30 - left.length - ahead.length) : clock;
    grid.is(ahead, read);
    grid.place.prompted();
    grid.is(ahead, read);
    await grid.key(`\r\x1b[K${prompt(left, clock)}`);
    grid.is("", clock);
  }
  // A box that is new does not know the one above.
  const late = new LinePlace(grid.terminal);
  await grid.write(`\r\n${prompt(ONE_ROW, "12:09")}`);
  assert.deepEqual(late.see("12:09"), { text: "", behind: "", faint: 0, alike: false, whole: true, sure: true, gaps: [] });
  late.typed();
  await grid.write("ls");
  const read = `ls${"12:09".padStart(21)}`;
  assert.deepEqual(late.see(read), { text: "ls", behind: "", faint: 0, alike: false, whole: true, sure: true, gaps: [] });
  // Text that was typed ahead may have begun up there.
  const ahead = new LinePlace(grid.terminal);
  assert.deepEqual(ahead.see(read), {
    text: read,
    behind: read.slice(2),
    faint: 0,
    alike: false,
    gaps: [],
    whole: false,
    sure: false,
  });
});

test("a prompt at the right edge where the other one cannot be told", async (t) => {
  const grid = Grid.blank(t);
  const typed = (clock: string): string => `box: ls        ${clock}`;
  for (const clock of ["12:01", "12:02", "12:03"]) {
    grid.place.prompted();
    await grid.write(`\r\nbox: \x1b[16G${clock}\x1b[6G`);
    grid.isPart(`box:           ${clock}`);
    grid.place.prompted();
    grid.isPart(`box:           ${clock}`);
    await grid.type("ls");
    // What was read is shown, and the cursor does not stand at the end of that.
    // The row above has one in its last column too, and does not go on here.
    grid.is(typed(clock), typed(clock), `        ${clock}`);
    grid.place.keySent();
  }
  // Once somebody can tell, it is the line alone.
  grid.place.prompted();
  await grid.write("\r\nbox: \x1b[16G12:04\x1b[6G");
  grid.isPart("box:           12:04");
  await grid.type("ls");
  grid.is("ls");
});

test("the next prompt begins like the one before", async (t) => {
  const grid = await Grid.open(t, "> ");
  await grid.type("sub");
  grid.is("sub");
  grid.place.keySent();
  grid.place.prompted();
  await grid.write("\r\n> sub> ");
  grid.is("");
  await grid.type("ls");
  grid.is("ls");
});

test("the cursor at the start of the line leaves the line as it is", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  await grid.type("ls");
  grid.is("ls");
  await grid.key("\b\b");
  grid.is("ls", "ls", "ls");
});

test("the line is only certain behind the prompt that it began at", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  assert.equal(grid.place.touched, false);
  await grid.type("echo hi");
  assert.equal(grid.place.touched, true);
  assert.equal(grid.sees("echo hi").sure, true);
  // bash puts its search in the place of the prompt, and takes it back.
  await grid.key("\r\x1b[K(i-search)`e': echo hi\b\b");
  const searched = grid.sees("(i-search)`e': echo hi");
  assert.deepEqual([searched.text, searched.behind, searched.sure], ["(i-search)`e': echo hi", "hi", false]);
  await grid.key(`\r\x1b[K\x1b[A\r\x1b[J${ONE_ROW}echo hi`);
  assert.equal(grid.sees("echo hi").sure, true);
});

test("what the shell only suggests is measured behind the line", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  await grid.type("git\x1b[90m st\x1b[0m\b\b\b");
  const { text, behind, faint } = grid.sees("git st");
  assert.deepEqual([text, behind, faint], ["git st", " st", 3]);
});

test("a further line of a command has its own prompt", async (t) => {
  const grid = await Grid.open(t, ONE_ROW);
  await grid.type("echo 'a");
  await grid.key("\r\nquote> ");
  assert.equal(grid.sees("").whole, false);
  // Nobody reports it: the box has found out that the command goes on there.
  grid.place.prompted();
  grid.is("");
  await grid.type("b > c");
  // What looks like the end of a prompt was typed.
  grid.is("b > c", "c");
  await grid.key("\b");
  grid.is("b > c", "c", "c");
});
