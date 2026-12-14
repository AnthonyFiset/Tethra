// terminal/input/promptLine.ts: what the prompt box shows of the line being
// typed, which line it names a command by, and when it must do neither.
import assert from "node:assert/strict";
import { test } from "node:test";

import { outcomeOfKey, PromptLine, type AfterEnter } from "../promptLine";

const CTRL_A = "\x01";
const CTRL_C = "\x03";
const CTRL_E = "\x05";
const CTRL_G = "\x07";
const CTRL_K = "\x0b";
const CTRL_R = "\x12";
const CTRL_U = "\x15";
const CTRL_W = "\x17";
const UP = "\x1b[A";
const LEFT = "\x1b[D";
const RIGHT = "\x1b[C";
const DELETE = "\x1b[3~";
const WORD_LEFT = "\x1bb";
const WORD_RIGHT = "\x1bf";
const TAB = "\t";
const ESCAPE = "\x1b";
const LINE_BREAK = "\x16\n";

/** The terminal after an Enter that nothing has answered yet. */
const STILL: AfterEnter = {
  ran: false,
  prompted: false,
  wrote: false,
  rowsBelow: 0,
  column: 10,
  line: "",
};

/** The prompt box's line, with a clock of its own. */
class Box {
  now = 1000;
  readonly line = new PromptLine(() => this.now);
  /** The names given to the commands' blocks. */
  readonly names: string[] = [];
  private marks = true;

  constructor(shown: string | null = "", behind = "") {
    this.line.read(shown, behind);
  }

  /** A session whose shell reports neither prompts nor commands. */
  static withoutMarks(): Box {
    const box = new Box(null);
    box.marks = false;
    return box;
  }

  get text(): string {
    return this.line.shown.text;
  }

  /** Types the characters one by one. */
  type(text: string): this {
    for (const ch of text) this.line.type(ch);
    return this;
  }

  erase(times = 1): this {
    for (let i = 0; i < times; i++) this.line.erase();
    return this;
  }

  key(bytes: string): this {
    this.line.key(bytes);
    return this;
  }

  /** `whole`: the line is known in full, with nothing drawn below it. */
  enter(whole = true): this {
    const name = this.line.enter(this.marks, whole);
    if (name !== null) this.names.push(name);
    return this;
  }

  /** The terminal shows this behind the prompt, the cursor in front of `behind`. */
  shows(line: string | null, behind = "", times = 1): this {
    for (let i = 0; i < times; i++) this.line.read(line, behind);
    return this;
  }

  /** The same, with the last `faint` characters in the colour of a suggestion. */
  suggests(line: string, behind: string, faint: number): this {
    this.line.read(line, behind, true, faint);
    return this;
  }

  /** The terminal is looked at again, and nothing has come in since. */
  showsStill(line: string): this {
    this.line.read(line, "", false);
    return this;
  }

  wait(ms: number): this {
    this.now += ms;
    return this;
  }

  look(after: Partial<AfterEnter>): number | null {
    return this.line.look({ ...STILL, ...after });
  }

  /** The terminal looks like this for `ms`, and the line is asked when it wants to be. */
  stays(after: Partial<AfterEnter>, ms: number): this {
    const end = this.now + ms;
    for (;;) {
      const next = this.look(after);
      if (next === null || this.now + next > end) break;
      this.now += Math.max(1, next);
    }
    this.now = end;
    return this;
  }

  /** The command's start mark. Returns the name the status line gets. */
  starts(): string {
    const { name } = this.line;
    this.line.program(true);
    return name;
  }

  ends(): this {
    this.line.program(false);
    return this;
  }
}

// ---------------------------------------------------------- what is shown

test("typed characters are shown before the shell has echoed them", () => {
  const box = new Box().type("ls");
  assert.equal(box.text, "ls");
  assert.equal(box.shows("l").text, "ls");
  assert.equal(box.shows("ls").text, "ls");
  assert.equal(box.type(" -a").text, "ls -a");
  assert.equal(box.erase().text, "ls -");
});

test("a correction is shown at once, and its echo changes nothing", () => {
  const box = new Box().type("teh").erase(2).type("he ");
  assert.equal(box.text, "the ");
  for (const line of ["t", "te", "teh", "te", "t", "th", "the", "the "]) {
    assert.equal(box.shows(line).text, "the ", line);
  }
  // The echo can also arrive in one piece.
  assert.equal(new Box("sudo").erase(4).type("ls").shows("ls").text, "ls");
  assert.equal(new Box("a").erase(5).text, "");
});

test("what was typed and deleted again may come up late or not at all", () => {
  // The line looks as it did before, and the echo is still on its way.
  const late = new Box("ls").type("x").erase().shows("ls");
  for (const line of ["lsx", "ls"]) assert.equal(late.shows(line).text, "ls", line);
  // It came in one piece and is not waited for, so Enter names the line.
  const never = new Box("ls").type("x").erase().wait(300).shows("ls").wait(2000);
  assert.deepEqual(never.enter().names, ["ls"]);

  // A key that deletes a word can leave the line as it was, too.
  const word = new Box("cd ").type("pro").key(CTRL_W);
  assert.equal(word.shows("cd ").text, "cd pro");
  assert.equal(word.wait(300).text, "cd ");
  assert.equal(word.type("x").text, "cd x");
  // While nothing has come in at all, the echo is still on its way.
  assert.equal(word.key(CTRL_W).wait(1999).showsStill("cd ").text, "cd x");
  // Any part of the echo shows that the rest is still to come.
  const slow = new Box("cd ").type("pro").key(CTRL_W).shows("cd ").shows("cd p").wait(300);
  assert.equal(slow.text, "cd pro");
  assert.equal(slow.shows("cd pro").shows("cd ").text, "cd ");
});

test("a deletion that does not happen is taken back", () => {
  // The user's shell has another use for the key.
  const box = new Box("ls -a").key(CTRL_U);
  assert.equal(box.wait(1999).showsStill("ls -a").text, "");
  assert.equal(box.wait(1).showsStill("ls -a").text, "ls -a");
  // Typed text stays in view for as long as the way to the host may take.
  assert.equal(new Box("ls").type(" -a").wait(9999).showsStill("ls").text, "ls -a");
  assert.equal(new Box("ls").type(" -a").wait(10_000).showsStill("ls").text, "ls");
  const near = new Box("").type("l").wait(20).shows("l").type("s");
  assert.equal(near.wait(1999).showsStill("l").text, "ls");
  assert.equal(near.wait(1).showsStill("l").text, "l");
  // But not when something comes of it that has none of it.
  assert.equal(new Box("ls").type(" -a").wait(1999).shows("ls").text, "ls -a");
  assert.equal(new Box("ls").type(" -a").wait(2000).shows("ls").text, "ls");
  // Where the shell is known to be quick, it takes less to tell.
  const quick = new Box("").type("ls").wait(20).shows("ls").key(CTRL_U);
  assert.equal(quick.wait(499).showsStill("ls").text, "");
  assert.equal(quick.wait(1).showsStill("ls").text, "ls");
  const slow = new Box("").type("ls").wait(400).shows("ls").key(CTRL_U);
  assert.equal(slow.wait(1599).showsStill("ls").text, "");
  assert.equal(slow.wait(1).showsStill("ls").text, "ls");
});

test("Backspace waits for the shell where one key may delete more or less than a character", () => {
  // An accent of its own, a skin tone, a flag.
  for (const line of ["e\u0301", "👍🏽", "🇸🇪"]) {
    const box = new Box(line).erase();
    assert.equal(box.text, line);
    assert.deepEqual(box.enter().names, []);
  }
  assert.equal(new Box("é").erase().text, "");
  assert.equal(new Box("a👍").erase().text, "a");
});

test("a guess is let go when the terminal has contradicted it for a moment", () => {
  // A redraw that is half done shows the row without its end, or the cursor
  // somewhere else.
  const box = new Box().type("update").shows("apt");
  assert.equal(box.text, "update");
  assert.equal(box.line.doubted, true);
  assert.equal(box.wait(40).shows("upd").text, "update");
  assert.equal(box.line.doubted, false);
  assert.equal(box.shows("apt").wait(49).shows("ap").text, "update");
  assert.equal(box.wait(1).shows("apt").text, "apt");
});

test("echoed characters are never shown twice", () => {
  const box = new Box("sudo apt ").type("update");
  for (const line of ["sudo apt ", "sudo apt up", "sudo a", "sudo apt upda", "sudo apt update"]) {
    assert.equal(box.shows(line).text, "sudo apt update", line);
  }
});

test("typed text stays in view when another key follows before its echo", () => {
  for (const key of [TAB, UP, CTRL_W, WORD_LEFT, LINE_BREAK]) {
    const box = new Box("cd ").type("pro").key(key);
    for (const line of ["cd ", "cd p", "cd pr", "cd pro"]) {
      assert.equal(box.shows(line).text, "cd pro", `${JSON.stringify(key)} ${line}`);
    }
    // The answer to the key, and the same when it comes together with the echo.
    assert.equal(box.shows("make test").text, "make test");
    assert.equal(new Box("cd ").type("pro").key(key).shows("make test").text, "make test");
    // Text that never comes was not typed into the line.
    assert.equal(new Box("cd ").type("pro").key(key).wait(2000).text, "cd ");
    assert.equal(new Box("cd ").type("pro").key(key).wait(2000).key(LEFT).text, "cd ");
  }
});

test("deleting the whole line is shown at once", () => {
  const box = new Box("ls").type(" -a").key(CTRL_U);
  assert.equal(box.text, "");
  assert.equal(box.line.empty, true);
  assert.equal(box.type("pwd").text, "pwd");
  for (const line of ["ls ", "ls -a", "", "p", "pwd"]) {
    assert.equal(box.shows(line).text, "pwd", line);
  }
  assert.deepEqual(box.enter().names, ["pwd"]);
  // From inside the line, shells delete one part of it or all.
  assert.equal(new Box("a b", "b").key(CTRL_U).text, "a b");
});

test("nothing is guessed behind a key that is still on its way", () => {
  const box = new Box("cd pro").key(TAB).type("s");
  assert.equal(box.text, "cd pro");
  assert.equal(box.shows("cd projects/").text, "cd projects/");
  assert.equal(box.shows("cd projects/s").text, "cd projects/s");
  // Both are answered: typing is shown at once again.
  assert.equal(box.type("r").text, "cd projects/sr");
  // So it is when the key had nothing to change.
  assert.equal(new Box("ls").key(TAB).wait(300).type("x").text, "lsx");
});

test("typing and deleting inside the line is shown at once", () => {
  const box = new Box("echo one two").key(WORD_LEFT).shows("echo one two", "two").type("X");
  assert.deepEqual(box.line.shown, { text: "echo one Xtwo", caret: 10 });
  // The shell draws what follows first and then goes back.
  assert.equal(box.shows("echo one Xtwo").text, "echo one Xtwo");
  box.shows("echo one Xtwo", "two").erase().erase();
  assert.deepEqual(box.line.shown, { text: "echo onetwo", caret: 8 });
  box.key(DELETE);
  assert.deepEqual(box.line.shown, { text: "echo onewo", caret: 8 });
  box.shows("echo one two", "two").shows("echo onetwo", "two").shows("echo onewo", "wo");
  assert.equal(box.line.settled, true);
  // Until the word is passed, nobody knows where the next character goes.
  assert.equal(box.key(WORD_LEFT).type("-").text, "echo onewo");
});

test("the arrows move the cursor at once, over one character at a time", () => {
  const box = new Box("a漢b").key(LEFT).key(LEFT).key("\x1bOD");
  assert.deepEqual(box.line.shown, { text: "a漢b", caret: 0 });
  // There is nowhere further to go.
  assert.deepEqual(box.key(LEFT).key(RIGHT).line.shown, { text: "a漢b", caret: 1 });
  box.shows("a漢b", "b").shows("a漢b", "漢b").shows("a漢b", "a漢b").shows("a漢b", "漢b");
  assert.equal(box.line.settled, true);
  assert.equal(box.key(CTRL_E).line.shown.caret, 3);
  // At the end of the line the shell may have something to put there.
  assert.equal(box.shows("a漢b").key(RIGHT).line.known, false);
  // Shells do not agree on how many keys a skin tone takes.
  const tone = new Box("👍🏽").key(LEFT);
  assert.deepEqual([tone.line.known, tone.line.shown.caret], [false, 4]);
  assert.equal(tone.shows("👍🏽", "👍🏽").line.shown.caret, 0);
});

test("blanks at the end of the line are kept, though the terminal does not show them", () => {
  const box = new Box("cd ").key(LEFT).shows("cd");
  assert.deepEqual(box.line.shown, { text: "cd ", caret: 2 });
  box.key(CTRL_E).shows("cd ");
  assert.deepEqual(box.line.shown, { text: "cd ", caret: 3 });
  // Cut off behind the cursor, they look the same, and are gone all the same.
  box.key(LEFT).shows("cd").key(CTRL_K).wait(300).shows("cd");
  assert.deepEqual([box.line.shown, box.line.settled], [{ text: "cd", caret: 2 }, true]);
});

test("a key that does something else in this shell is not guessed again", () => {
  const box = new Box("ls");
  const typesIt = (line: string) => {
    box.key(CTRL_A);
    const { caret } = box.line.shown;
    box.shows(line).wait(60).shows(line);
    assert.deepEqual(box.line.shown, { text: line, caret: line.length });
    return caret;
  };
  // Once can be a redraw that took its time.
  assert.equal(typesIt("ls^A"), 0);
  assert.equal(typesIt("ls^A^A"), 0);
  assert.equal(typesIt("ls^A^A^A"), 6);
  const deaf = new Box("ls").key(CTRL_A).wait(2000).showsStill("ls");
  assert.equal(deaf.line.shown.caret, 2);
  deaf.key(CTRL_A).wait(2000).showsStill("ls");
  assert.equal(deaf.key(CTRL_A).line.shown.caret, 2);
  // A key that did what it does for others is taken at its word again.
  const slow = new Box("ls").key(CTRL_A).wait(2000).showsStill("ls");
  slow.key(CTRL_A).shows("ls", "ls").key(CTRL_E).shows("ls");
  assert.equal(slow.key(CTRL_A).wait(2000).showsStill("ls").key(CTRL_A).line.shown.caret, 0);
});

test("what the shell suggests is no part of the line", () => {
  const box = new Box("git");
  // By its colour, or because it came up behind a cursor at the end of the line.
  box.suggests("git status", " status", 7);
  assert.deepEqual([box.text, box.line.suggestion], ["git", " status"]);
  box.shows("git stash", " stash");
  assert.deepEqual([box.text, box.line.suggestion], ["git", " stash"]);
  // Typing goes on at once, along the suggestion and past it.
  box.type(" st");
  assert.deepEqual([box.text, box.line.suggestion], ["git st", "ash"]);
  box.type("r");
  assert.deepEqual([box.text, box.line.suggestion], ["git str", ""]);
  box.shows("git str");
  assert.deepEqual(box.enter().names, ["git str"]);

  // It is still none when the cursor leaves the end of the line.
  const inside = new Box("git").suggests("git status", " status", 7).key(LEFT);
  inside.suggests("git status", "t status", 7);
  assert.deepEqual([inside.line.shown, inside.line.suggestion], [{ text: "git", caret: 2 }, " status"]);
  // Taking it over makes it the line's.
  const taken = new Box("git").suggests("git status", " status", 7).key(RIGHT).shows("git status");
  assert.deepEqual([taken.text, taken.line.suggestion], ["git status", ""]);
  // So is one that a deletion has brought up.
  const back = new Box("git status").key(CTRL_W).suggests("git status", "status", 6);
  assert.deepEqual([back.text, back.line.suggestion], ["git ", "status"]);
});

test("what a shell puts behind the cursor is the line's when it looks like the line", () => {
  // Some put the closing bracket there when the opening one is typed.
  const pair = new Box("echo ").type("(");
  pair.line.read("echo ()", ")", true, 0, true);
  assert.deepEqual([pair.line.shown, pair.line.suggestion], [{ text: "echo ()", caret: 6 }, ""]);
  pair.type("a").shows("echo (a)", ")");
  assert.deepEqual([pair.line.shown, pair.line.settled], [{ text: "echo (a)", caret: 7 }, true]);
  assert.deepEqual(pair.enter().names, ["echo (a)"]);

  // Control+L: the prompt comes first, then the line with the cursor in it.
  const clear = new Box("echo one").key(LEFT).shows("echo one", "e").key("\x0c").shows("");
  clear.line.read("echo one", "e", true, 0, true);
  assert.deepEqual([clear.line.shown, clear.line.settled], [{ text: "echo one", caret: 7 }, true]);
  assert.deepEqual(clear.enter().names, ["echo one"]);

  // A deleted character that is still on the screen is none of it.
  const slow = new Box("echo").erase();
  slow.line.read("echo", "o", true, 0, true);
  assert.deepEqual(slow.shows("ech").enter().names, ["ech"]);
});

test("a comment stays in the line when something in front of it is deleted", () => {
  const box = new Box("ls one # all").key(CTRL_A).suggests("ls one # all", "ls one # all", 5);
  box.key(WORD_RIGHT).suggests("ls one # all", " one # all", 5);
  box.key(WORD_RIGHT).suggests("ls one # all", " # all", 5);
  box.key(CTRL_W).suggests("ls  # all", " # all", 5);
  assert.deepEqual([box.line.shown, box.line.suggestion], [{ text: "ls  # all", caret: 3 }, ""]);
  assert.deepEqual(box.enter().names, ["ls  # all"]);
  // A new suggestion is none, whatever the line ends with.
  const other = new Box("git s").suggests("git status", "tatus", 5).key(LEFT).suggests("git status", "status", 5);
  other.key(CTRL_W).suggests("ss", "ss", 1);
  assert.deepEqual([other.line.shown, other.line.suggestion], [{ text: "s", caret: 0 }, "s"]);
});

test("a key that only moved the cursor has not made a suggestion of what it passed", () => {
  // Backspace among the commands of vi.
  const box = new Box("echo").erase().shows("echo", "o");
  assert.deepEqual([box.line.shown, box.line.suggestion], [{ text: "echo", caret: 3 }, ""]);
  // Deleted, and suggested right away.
  const gone = new Box("echo").erase().suggests("echo", "o", 1);
  assert.deepEqual([gone.line.shown, gone.line.suggestion], [{ text: "ech", caret: 3 }, "o"]);
});

test("text of the user's own can have the colour of a suggestion", () => {
  const box = new Box("ls # all").key(CTRL_A).suggests("ls # all", "ls # all", 5);
  assert.deepEqual([box.text, box.line.suggestion], ["ls # all", ""]);
  box.key(WORD_RIGHT).suggests("ls # all", " # all", 5);
  assert.equal(box.line.shown.caret, 2);
  // By words, in the shell's own steps.
  const words = new Box("ls # all").key(WORD_LEFT).key(WORD_LEFT).suggests("ls # all", "ls # all", 5);
  assert.equal(words.text, "ls # all");
});

test("without marks nothing typed is shown, not even for a moment", () => {
  const box = Box.withoutMarks();
  for (const ch of "hunter2") {
    assert.equal(box.type(ch).text, "");
    assert.equal(box.shows(null).text, "");
  }
});

test("a line that never shows up is found unreadable", () => {
  const box = new Box();
  for (let i = 0; i < 3; i++) {
    assert.equal(box.line.unreadable, false);
    box.type("ab").shows("");
  }
  assert.equal(box.line.unreadable, true);

  // An empty line is no proof when it is empty for a reason.
  const deleted = new Box();
  const cut = new Box();
  const searched = new Box().key(CTRL_R);
  // Nor is it when only the last character has not come up yet: something
  // else may have been written meanwhile.
  const behind = new Box();
  for (let i = 0; i < 9; i++) {
    deleted.type("ab").erase(4).shows("");
    cut.type("ab").key(CTRL_W).shows("");
    searched.type("zz").shows("");
    behind.type("a").shows("");
  }
  for (const box of [deleted, cut, searched, behind]) assert.equal(box.line.unreadable, false);
});

test("an echo that is slow to come is not one that stays away", () => {
  const box = new Box();
  for (const word of ["ech", "o o", "ne ", "two", " th", "ree"]) box.type(word).showsStill("");
  assert.equal(box.line.unreadable, false);
  assert.equal(box.text, "echo one two three");
  assert.equal(box.shows("e").shows("echo one two three").text, "echo one two three");
  // A look in between at which nothing was new does not start the count again.
  const silent = new Box();
  for (let i = 0; i < 3; i++) silent.type("a").showsStill("").type("b").shows("");
  assert.equal(silent.line.unreadable, true);
});

test("a line that comes into view after all is read again", () => {
  const unreadable = (): Box => {
    const box = new Box().type("ab").shows("").type("cd").shows("").type("ef").shows("");
    assert.equal(box.line.unreadable, true);
    // The shell's own prompt is in view now, and the box holds nothing.
    assert.equal(box.text, "");
    assert.equal(box.type("gh").text, "");
    assert.equal(box.shows("").line.unreadable, true);
    return box;
  };
  const late = unreadable().shows("abcdefgh");
  assert.equal(late.line.unreadable, false);
  assert.equal(late.text, "abcdefgh");
  assert.equal(late.type("i").text, "abcdefghi");
  // The next command's line is a new chance.
  const next = unreadable().enter();
  next.starts();
  assert.equal(next.ends().shows("").line.unreadable, false);
  assert.equal(next.type("l").text, "l");
});

// ------------------------------------------------------- history search

test("during a history search only the shell's line is shown", () => {
  // zsh: the line shows the match.
  const zsh = new Box().key(CTRL_R);
  zsh.type("f").shows("echo fixed", "fixed");
  assert.equal(zsh.type("i").text, "echo fixed");
  assert.equal(zsh.type("x").shows("echo fixed", "fixed").text, "echo fixed");
  assert.equal(zsh.erase().text, "echo fixed");
  // bash: the line is the search.
  const bash = new Box().key(CTRL_R).shows("(reverse-i-search)`': ");
  assert.equal(bash.type("f").text, "(reverse-i-search)`': ");
});

test("a search goes on through its own keys and ends with any other", () => {
  for (const key of [CTRL_R, "\x13", "\x17", "\x16", "\x0c", "\b", "\x19", "\x1b\x7f"]) {
    const box = new Box().key(CTRL_R).key(key).wait(300).type("x");
    assert.equal(box.text, "", JSON.stringify(key));
  }
  for (const key of [CTRL_G, "\x1b[C", UP, "\x05", TAB, CTRL_C]) {
    const box = new Box("ls").key(CTRL_R).key(key).wait(300).type("x");
    assert.equal(box.text, "lsx", JSON.stringify(key));
  }
});

test("after a bare Escape nothing is guessed until the next prompt", () => {
  // In vi mode the letters after it are commands.
  const box = new Box("echo a").key(ESCAPE).wait(5000).type("i");
  assert.equal(box.text, "echo a");
  box.enter();
  box.starts();
  box.ends().shows("");
  assert.equal(box.type("l").text, "l");
  // Enter on an empty line brings a new prompt as well, and so does Control+C.
  assert.equal(new Box("").key(ESCAPE).enter().type("l").text, "l");
  assert.equal(new Box("").key(ESCAPE).key(CTRL_C).type("l").text, "l");
});

// --------------------------------------------------- naming the command

test("the line is the command's name as soon as Enter is pressed", () => {
  assert.deepEqual(new Box().type("ls -la").enter().names, ["ls -la"]);
  assert.deepEqual(new Box("ls -la").enter().names, ["ls -la"]);
  assert.deepEqual(new Box().type("ls").shows("l").type(" /").enter().names, ["ls /"]);
  assert.deepEqual(new Box("lsx").erase().enter().names, ["ls"]);
  assert.deepEqual(new Box("").enter().names, []);
  assert.deepEqual(new Box("").type("  ").enter().names, []);
});

test("a line the box does not know for certain names nothing", () => {
  // A key is on its way to the shell, or its answer on the way back.
  assert.deepEqual(new Box("ls").key(TAB).enter().names, []);
  assert.deepEqual(new Box("").key(UP).enter().names, []);
  assert.deepEqual(new Box("").key(UP).key(UP).shows("make test").enter().names, []);
  assert.deepEqual(new Box("a b", "b").type("X").enter().names, []);
  // It has been answered, with another line or with another place for the cursor.
  assert.deepEqual(new Box("ls").key(TAB).shows("ls notes").enter().names, ["ls notes"]);
  assert.deepEqual(new Box("").key(UP).shows("make test").enter().names, ["make test"]);
  assert.deepEqual(new Box("a b").key(WORD_LEFT).shows("a b", "b").enter().names, ["a b"]);
  // The echo of what was typed before the key is not the answer to it.
  const late = new Box("cd ").type("pro").key(TAB).shows("cd pr").shows("cd pro");
  assert.deepEqual(late.enter().names, []);
  // A key that changes nothing is not waited for forever.
  assert.deepEqual(new Box("ls").key(WORD_LEFT).wait(1999).enter().names, []);
  assert.deepEqual(new Box("ls").key(WORD_LEFT).wait(2000).enter().names, ["ls"]);
  // Where the cursor stands is nothing to the name, but what is cut off is.
  assert.deepEqual(new Box("ls -a").key(LEFT).key(LEFT).enter().names, ["ls -a"]);
  assert.deepEqual(new Box("ls -a").key(LEFT).key(CTRL_K).enter().names, []);
  // The terminal shows something else, or shows nothing of what was typed.
  assert.deepEqual(new Box("ls").type(" -a").shows("cat").enter().names, []);
  assert.deepEqual(new Box("").type("hunter2").wait(2000).shows("").enter().names, []);
});

test("a key that changed nothing is done with once the shell shows what a later one did", () => {
  const box = new Box("cd ").key(TAB).shows("cd ").wait(400).type("src").enter();
  assert.deepEqual(box.names, []);
  const shown = new Box("cd ").key(TAB).shows("cd ").wait(400).type("src").shows("cd s").enter();
  assert.deepEqual(shown.names, ["cd src"]);
});

test("a line of which only a part is in view names nothing", () => {
  // It wraps or has several rows, or a menu is drawn below it.
  assert.deepEqual(new Box("cd projects/").enter(false).names, []);
});

test("what stands behind the cursor is the user's only if the cursor was moved", () => {
  // A suggestion, or a prompt on the right.
  const typed = new Box().type("l").shows("ls -la /srv", "s -la /srv");
  assert.deepEqual(typed.enter().names, ["l"]);
  assert.equal(new Box("        12:30", "        12:30").line.empty, true);
  assert.equal(new Box("ls      12:30", "      12:30").line.empty, false);
  const moved = new Box("ls -la").key(CTRL_A).shows("ls -la", "ls -la");
  assert.deepEqual(moved.enter().names, ["ls -la"]);
  // On an empty line a key has nowhere to move it.
  const empty = new Box().key(ESCAPE).key(LEFT).type("l").shows("l       main", "       main");
  assert.deepEqual(empty.enter().names, ["l"]);
});

test("a cursor that goes into a line it stood at the end of leaves the line as it is", () => {
  const box = new Box();
  box.type("ls -la").shows("ls -la");
  box.key(LEFT).key(LEFT).shows("ls -la", "la");
  // tmux draws the row again, and is seen before it puts the cursor back.
  box.wait(3000).shows("ls -la").shows("ls -la", "la");
  assert.deepEqual(box.line.shown, { text: "ls -la", caret: 4 });
  assert.deepEqual(box.enter().names, ["ls -la"]);

  // The same without any key: the shell moves its cursor when it wants to.
  const other = new Box();
  other.type("cp a b").shows("cp a b").wait(3000).shows("cp a b", " a b");
  assert.deepEqual(other.enter().names, ["cp a b"]);

  // And with a suggestion behind it all.
  const third = new Box("ls").key(WORD_LEFT).type("a");
  third.suggests("ls -la", "ls -la", 4).suggests("als -la", " -la", 4).suggests("als -la", "ls -la", 4);
  assert.deepEqual(third.line.shown, { text: "als", caret: 1 });
  assert.deepEqual(third.enter().names, ["als"]);
});

test("a line that is drawn again piece by piece is the same line, with the cursor inside it", () => {
  for (const piece of ["", "ls -l", "a /srv", "ls -la /srv"]) {
    const box = new Box();
    box.type("ls -la /srv").shows("ls -la /srv");
    box.key(WORD_LEFT).shows("ls -la /srv", "/srv").wait(3000);
    box.shows(piece).wait(1000).shows("ls -la /srv", "/srv");
    assert.deepEqual([box.line.shown, box.line.reachable], [{ text: "ls -la /srv", caret: 7 }, true], piece);
    assert.deepEqual(box.enter().names, ["ls -la /srv"], piece);
  }
  // What a key has deleted is not the line any more, when the shell suggests it.
  const box = new Box("ls -la").key(CTRL_U).shows("").wait(3000).type("l");
  box.shows("ls -la", "s -la");
  assert.deepEqual([box.text, box.line.suggestion], ["l", "s -la"]);
  // Nor is a line of the prompt before.
  const next = new Box("ls -la").enter().shows("ls -la");
  next.starts();
  next.ends().shows("").wait(3000).shows("ls -la", "ls -la");
  assert.equal(next.line.empty, true);
});

test("a search names nothing: its line is not the command", () => {
  const bash = new Box().key(CTRL_R).type("fix").shows("(reverse-i-search)`fix': echo fixed", "echo fixed");
  assert.deepEqual(bash.wait(5000).enter().names, []);
  const zsh = new Box().key(CTRL_R).type("ech").shows("echo fixed", "echo fixed");
  assert.deepEqual(zsh.wait(5000).enter().names, []);
});

test("a search that Enter only answers names nothing, and the line it found does", () => {
  // bash asks for the text of the search on Option+P, on the line itself.
  for (const key of ["\x1bp", "\x1bn"]) {
    const bash = new Box("ec").key(key).shows(":").type("one").shows(":one").wait(5000).enter();
    assert.deepEqual(bash.names, []);
    bash.stays({ wrote: true, line: "echo one" }, 151).shows("echo one").enter();
    assert.deepEqual(bash.names, ["echo one"]);
    assert.equal(bash.starts(), "echo one");
  }
  // In vi mode a slash or a question mark behind Escape asks for it.
  for (const asked of ["/one", "?one"]) {
    const vi = new Box("ec").key(ESCAPE).type(asked).shows(asked).wait(5000).enter();
    assert.deepEqual(vi.names, []);
    vi.stays({ wrote: true, line: "echo one" }, 151).shows("echo one").enter();
    assert.deepEqual(vi.names, ["echo one"]);
  }
  // Without Escape it is a path.
  assert.deepEqual(new Box("/bin/ls").enter().names, ["/bin/ls"]);
});

test("one prompt gives one name, however many lines the command has", () => {
  const box = new Box().type("for i in 1 2; do").enter();
  box.stays({ wrote: true, rowsBelow: 1, column: 5 }, 150).shows("");
  assert.equal(box.type("echo $i").text, "echo $i");
  box.enter().stays({ wrote: true, rowsBelow: 1, column: 5 }, 150).shows("");
  // An empty line in between is part of the command too.
  box.enter().stays({ wrote: true, rowsBelow: 1, column: 5 }, 150).shows("");
  box.type("done").enter();
  assert.deepEqual(box.names, ["for i in 1 2; do"]);
  assert.equal(box.starts(), "for i in 1 2; do");
  box.ends().shows("").type("echo after").enter();
  assert.deepEqual(box.names, ["for i in 1 2; do", "echo after"]);
});

test("a further line of a command never names it", () => {
  // The first line was not certain when it was sent.
  const box = new Box("for i in on").key(TAB).enter();
  box.stays({ wrote: true, rowsBelow: 1, column: 5 }, 150).shows("").type("echo $i").enter();
  assert.deepEqual(box.names, []);
  assert.equal(box.starts(), "");
});

test("Control+C gives the line up as soon as the shell has", () => {
  const box = new Box("ls").key(CTRL_C).type("p");
  assert.equal(box.text, "ls");
  assert.equal(box.shows("").shows("p").text, "p");
  // An Enter that overtakes the answer names nothing.
  assert.deepEqual(new Box("ls").key(CTRL_C).enter().names, []);
});

test("Control+C gives the line up, and the next one has a name of its own", () => {
  const box = new Box().type("for i in 1 2; do").enter();
  box.stays({ wrote: true, rowsBelow: 1, column: 5 }, 150).shows("");
  box.key(CTRL_C).shows("").type("ls").enter();
  assert.deepEqual(box.names, ["for i in 1 2; do", "ls"]);
  assert.equal(box.starts(), "ls");
});

test("the running command takes the name once", () => {
  const box = new Box().type("sleep 5").enter();
  assert.equal(box.starts(), "sleep 5");
  assert.equal(box.line.name, "");
  // Started by something else than an Enter in the box.
  box.ends().shows("ls");
  assert.equal(box.starts(), "");
});

test("a command that did not run leaves its name to no other", () => {
  // The shell would not run the line.
  const refused = new Box("echo )").enter().stays({ wrote: true, prompted: true }, 101);
  assert.equal(refused.starts(), "");
  // It only expanded the line.
  const kept = new Box("sudo !!").enter().stays({ wrote: true, line: "sudo apt update" }, 151);
  assert.equal(kept.starts(), "");
  // One whose start is very late has its name.
  const late = new Box("sleep 1").enter().stays({ line: "sleep 1" }, 2001);
  assert.equal(late.line.waiting, false);
  assert.equal(late.starts(), "sleep 1");
});

// ------------------------------------------------------------ after Enter

test("what is typed after Enter is not shown and names nothing, a password above all", () => {
  const box = new Box("read -s x").type("; cat").enter();
  box.type("hunter2").erase().key(TAB).key(CTRL_C);
  assert.equal(box.line.waiting, true);
  assert.equal(box.text, "read -s x; cat");
  // What was typed before the Enter is still being echoed.
  for (const line of ["read -s x;", "read -s x; c", "read -s x; ca", "read -s x; cat"]) {
    box.stays({ wrote: true, line }, 400);
    assert.equal(box.line.waiting, true, line);
    assert.equal(box.text, "read -s x; cat", line);
  }
  box.type("hunter2").enter();
  assert.deepEqual(box.names, ["read -s x; cat"]);
  assert.equal(box.starts(), "read -s x; cat");
  assert.equal(box.text, "");
  assert.equal(box.ends().text, "");
  assert.equal(box.shows("").text, "");
});

test("a program that has started leaves nothing behind in the box", () => {
  const box = new Box("vim").type(" x");
  box.starts();
  assert.equal(box.text, "");
  box.type("secret").shows("secret");
  assert.equal(box.text, "");
  box.enter();
  assert.deepEqual(box.names, []);
  assert.equal(box.ends().text, "");
});

test("a report that changes nothing leaves the line alone", () => {
  // The tracker reports every change to a block, not only starts and ends.
  const box = new Box("ls").type(" -a");
  box.line.program(false);
  assert.equal(box.text, "ls -a");
  box.enter();
  box.line.program(false);
  assert.equal(box.line.waiting, true);
  assert.deepEqual(box.names, ["ls -a"]);
  assert.equal(box.starts(), "ls -a");
});

test("a command whose start mark is late is taken to run, under its name", () => {
  const box = new Box("sleep 1").enter();
  assert.equal(box.look({}), 250);
  assert.equal(box.stays({}, 249).line.presumed, "");
  box.wait(1);
  assert.equal(box.line.presumed, "sleep 1");
  assert.equal(box.look({}), 1750);
  box.stays({}, 1000);
  assert.equal(box.line.waiting, true);
  assert.equal(box.line.presumed, "sleep 1");
  assert.equal(box.starts(), "sleep 1");
  assert.equal(box.line.presumed, "");
  // Nor is there one while the terminal looks as if the line had not run.
  const second = new Box("echo 'a").enter().stays({}, 200);
  second.stays({ wrote: true, rowsBelow: 1, column: 7 }, 60);
  assert.equal(second.line.waiting, true);
  assert.equal(second.line.presumed, "");
  // A line that is not certain is not called a running command.
  assert.equal(new Box("cd pro").key(TAB).enter().stays({}, 1000).line.presumed, "");
  // Nor is a further line of a command, which seldom is the last one.
  const loop = new Box("for i in 1 2; do").enter();
  loop.stays({ wrote: true, rowsBelow: 1, column: 5 }, 150).shows("").type("echo $i").enter();
  assert.equal(loop.stays({}, 1000).line.presumed, "");
  assert.equal(loop.text, "echo $i");
});

test("a command that was over at once has run", () => {
  // The panel sees the marks of its start and its end together.
  const box = new Box("true").enter();
  assert.equal(box.look({ ran: true, prompted: true, wrote: true, rowsBelow: 1 }), null);
  assert.equal(box.line.waiting, false);
  assert.equal(box.shows("").type("l").text, "l");
});

test("the next line of a command is typed like the first", () => {
  const box = new Box("echo 'a").enter();
  // The line break alone proves nothing: the command's start mark follows it.
  box.stays({ wrote: true, rowsBelow: 1, column: 0 }, 500);
  assert.equal(box.line.waiting, true);
  box.stays({ wrote: true, rowsBelow: 1, column: 7 }, 99);
  assert.equal(box.line.waiting, true);
  box.stays({ wrote: true, rowsBelow: 1, column: 8 }, 2);
  assert.equal(box.line.waiting, false);
  assert.equal(box.shows("").type("b'").text, "b'");
});

test("a line the shell will not run brings a new prompt", () => {
  const box = new Box("echo )").enter();
  box.stays({ wrote: true, prompted: true, rowsBelow: 2 }, 101);
  assert.equal(box.line.waiting, false);
  box.shows("").type("echo ok").enter();
  assert.deepEqual(box.names, ["echo )", "echo ok"]);
});

test("a prompt that is drawn again before its command starts is not a new one", () => {
  const box = new Box("make").enter();
  box.stays({ wrote: true, prompted: true }, 40);
  assert.equal(box.line.waiting, true);
  assert.equal(box.type("x").text, "make");
  assert.equal(box.starts(), "make");
});

test("an Enter that a menu took leaves the line where it is", () => {
  const box = new Box("cd pro").key(TAB).shows("cd projects/").key(TAB).shows("cd prose/");
  // The menu is drawn below the line.
  box.enter(false);
  assert.equal(box.text, "cd prose/");
  box.stays({ wrote: true, line: "cd prose/" }, 149);
  assert.equal(box.line.waiting, true);
  box.stays({ wrote: true, line: "cd prose/" }, 2);
  assert.equal(box.line.waiting, false);
  assert.equal(box.text, "cd prose/");
  assert.equal(box.shows("cd prose/").text, "cd prose/");
  // The Enter that runs it names it.
  box.type("x").shows("cd prose/x").enter();
  assert.deepEqual(box.names, ["cd prose/x"]);
});

test("an Enter after which the shell has rewritten the line did not run it", () => {
  const box = new Box("sudo !!").enter();
  box.stays({ wrote: true, line: "sudo apt update" }, 151);
  assert.equal(box.line.waiting, false);
  assert.equal(box.text, "sudo apt update");
  // A program could have the keyboard after all, so nothing is guessed.
  assert.equal(box.shows("sudo apt update").type("x").text, "sudo apt update");
  box.shows("sudo apt updatex").erase().shows("sudo apt update").enter();
  assert.equal(box.starts(), "sudo apt update");
});

test("a picker that ends above its own row has put its choice on the line", () => {
  const box = new Box().key("\x14").type("upd").shows("> upd").enter(false);
  box.stays({ wrote: true, rowsBelow: -3, line: "sudo apt update" }, 151);
  assert.equal(box.line.waiting, false);
  assert.equal(box.text, "sudo apt update");
});

test("an Enter that nothing answers gives the line back", () => {
  const box = new Box("ls").enter().type("hunter2").erase();
  box.stays({ line: "ls" }, 1999);
  assert.equal(box.line.waiting, true);
  box.stays({ line: "ls" }, 2);
  assert.equal(box.line.waiting, false);
  // What was typed meanwhile is not shown now either.
  assert.equal(box.text, "ls");
  assert.equal(box.shows("ls").type("x").text, "ls");
});

test("a shell whose marks have stopped is not waited for again", () => {
  const box = new Box("ls");
  for (let i = 0; i < 2; i++) box.enter().stays({ line: "ls" }, 2001).shows("ls");
  box.shows("").type("hunter2");
  assert.equal(box.text, "");
  box.enter();
  assert.equal(box.line.waiting, false);
  assert.deepEqual(box.names, ["ls"]);
  // A program that takes over the screen can be seen without any mark.
  box.starts();
  box.ends().shows("ls").enter();
  assert.equal(box.line.waiting, false);
  // The marks are back.
  box.line.marked();
  box.starts();
  box.ends().shows("").type("pwd").enter();
  assert.equal(box.line.waiting, true);
  assert.deepEqual(box.names, ["ls", "ls", "pwd"]);

  // Any answer in between starts the count again.
  const some = new Box("ls").enter().stays({ line: "ls" }, 2001).shows("ls");
  some.enter().stays({ wrote: true, line: "ls" }, 151).shows("ls");
  some.enter().stays({ line: "ls" }, 2001).shows("ls");
  assert.equal(some.enter().line.waiting, true);
});

test("without marks an Enter is a key like any other", () => {
  const box = Box.withoutMarks().type("sudo ls").enter();
  assert.equal(box.line.waiting, false);
  box.type("hunter2").enter();
  assert.deepEqual(box.names, []);
  // Where the line can be read all the same, nobody says who has the
  // keyboard after it, so what is typed then is not shown.
  const readable = Box.withoutMarks().shows("sudo ls").enter();
  assert.equal(readable.line.waiting, false);
  assert.equal(readable.shows("Password:").wait(5000).type("hunter2").text, "Password:");
  // The line is gone before its echo was seen.
  const gone = Box.withoutMarks().shows("").type("ls").enter().shows("");
  assert.equal(gone.wait(300).text, "");
});

test("an Enter on an empty line is waited for only if the line may have filled meanwhile", () => {
  assert.equal(new Box("").enter().line.waiting, false);
  assert.equal(new Box("").erase(3).key(LEFT).enter().line.waiting, false);
  assert.equal(new Box("").key(UP).enter().line.waiting, true);
});

// -------------------------------------------------- where a command begins

test("a slash begins one of the app's commands only on an empty line", () => {
  const starts = (box: Box): boolean => box.line.empty;
  assert.equal(starts(new Box("")), true);
  assert.equal(starts(new Box("ls ")), false);
  assert.equal(starts(new Box("").type("l")), false);
  assert.equal(starts(new Box("").type("l").erase()), true);
  // Keys that leave an empty line empty.
  assert.equal(starts(new Box("").erase()), true);
  for (const key of [ESCAPE, LEFT, CTRL_A, CTRL_U, CTRL_C]) {
    assert.equal(starts(new Box("").key(key)), true, JSON.stringify(key));
  }
  // A line from the history is on its way.
  assert.equal(starts(new Box("").key(UP)), false);
  // A list came up for the Tab, and the line stayed as it was.
  const listed = new Box("cd ").key(TAB).shows("cd ").wait(400).key(CTRL_U);
  assert.equal(starts(listed), false);
  assert.equal(starts(listed.shows("")), true);
  // The pattern of a search, the keys of a command that is starting, and a
  // further line of a command are no place for one.
  assert.equal(starts(new Box("").key(CTRL_R).wait(5000)), false);
  assert.equal(starts(new Box("less notes").enter()), false);
  assert.equal(starts(new Box("").type("ls").enter()), false);
  const second = new Box("ls \\").enter();
  second.stays({ wrote: true, rowsBelow: 1, column: 2 }, 150);
  assert.equal(starts(second.shows("")), false);
});

test("where the line cannot be read, it is empty until something was sent", () => {
  const box = Box.withoutMarks();
  assert.equal(box.line.empty, true);
  assert.equal(box.type("ls ").shows(null).line.empty, false);
  assert.equal(box.enter().shows(null).line.empty, true);
  assert.equal(box.key(UP).line.empty, false);
  assert.equal(box.key(CTRL_C).line.empty, true);
  assert.equal(box.key(LEFT).line.empty, true);
});

test("what the next key does is known while the line is, and only then", () => {
  const box = new Box("echo one");
  assert.deepEqual([box.line.known, box.line.settled, box.line.shown.caret], [true, true, 8]);
  box.type("x");
  assert.deepEqual([box.line.known, box.line.settled, box.line.shown.caret], [true, false, 9]);
  box.shows("echo onex").key(WORD_LEFT);
  assert.equal(box.line.known, false);
  box.shows("echo onex", "onex");
  assert.deepEqual([box.line.settled, box.line.shown.caret], [true, 5]);
  // A search, and a letter that may be a command.
  box.key(CTRL_R).shows("(reverse-i-search)`': ").wait(400);
  assert.equal(box.line.known, false);
  assert.equal(new Box("echo one").key(ESCAPE).wait(400).line.known, false);
  // The cursor is shown where the terminal has it all the same.
  const vi = new Box("echo one").key(ESCAPE).shows("echo one", "e");
  assert.equal(vi.line.shown.caret, 7);
  assert.equal(new Box(null).line.known, false);
  assert.equal(new Box("echo one").enter().line.known, false);
});

test("what the shell says of its line holds until the terminal shows it, and no key is waited for", () => {
  const box = new Box("git ch");
  box.line.key(TAB);
  assert.equal(box.line.certain, false);
  box.line.told({ text: "git che", caret: 7 });
  assert.equal(box.text, "git che");
  // The terminal was behind: it comes to show the same, or says otherwise.
  box.line.read("git che", "");
  assert.deepEqual([box.text, box.line.certain], ["git che", true]);
  box.line.key(TAB);
  box.line.told({ text: "git che", caret: 7 });
  assert.equal(box.line.certain, true, "it is what the terminal shows already");
});

test("in several lines the keys do what they do in zsh", () => {
  const text = "ab\nlonger\nc";
  const at = (caret: number) => ({ text, caret });
  const to = (bytes: string, caret: number, sense = {}) =>
    outcomeOfKey(bytes, at(caret), sense)?.caret ?? null;
  assert.deepEqual([to("\x01", 6), to("\x01", 3), to("\x01", 1)], [3, null, 0]);
  assert.deepEqual([to("\x05", 4), to("\x05", 9), to("\x05", 11)], [9, null, null]);
  assert.equal(outcomeOfKey("\x0b", at(5))?.text, "ab\nlo\nc");
  assert.equal(outcomeOfKey("\x0b", at(9)), null);
  assert.equal(outcomeOfKey("\x15", at(11)), null);
  assert.deepEqual([to("\x1b[D", 3), to("\x1b[C", 2)], [2, 3]);
  // In vi mode they stay on their line.
  assert.deepEqual([to("\x1b[D", 3, { vi: true }), to("\x1b[C", 2, { vi: true })], [3, 2]);
  assert.deepEqual([to("\x1b[A", 8), to("\x1b[A", 8, { column: 5 })], [null, 2]);
  assert.deepEqual([to("\x1bOB", 1, { column: 1 }), to("\x1b[B", 4, { column: 5 })], [4, 11]);
  assert.deepEqual([to("\x1b[A", 1, { column: 1 }), to("\x1b[B", 10, { column: 0 })], [null, null]);
  assert.equal(outcomeOfKey("\x16\n", at(2), { breaks: true })?.text, "ab\n\nlonger\nc");
  assert.equal(outcomeOfKey("\x16\n", at(2)), null);
});
