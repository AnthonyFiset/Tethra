// terminal/input/cursorRows.ts, read from the real terminal: where the shell's
// line stands, and what is around it.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import {
  cursorLine as fullCursorLine,
  edgePrompt,
  lastRowStarting,
  mayGoOn,
  nothingBelow,
  rowsBelow,
  textBeforeCursor,
} from "../cursorRows";

async function open(t: TestContext, output: string, cols = 20, rows = 8): Promise<Terminal> {
  const terminal = new Terminal({ cols, rows, allowProposedApi: true });
  t.after(() => terminal.dispose());
  await write(terminal, output);
  return terminal;
}

function write(terminal: Terminal, output: string): Promise<void> {
  return new Promise((done) => terminal.write(output, done));
}

/** Without how much of it is faint, which has a test of its own. */
function cursorLine(...args: Parameters<typeof fullCursorLine>) {
  const line = fullCursorLine(...args);
  return line && { rows: line.rows, text: line.text, behind: line.behind };
}
const cursorRow = (terminal: Terminal): number =>
  terminal.buffer.active.baseY + terminal.buffer.active.cursorY;

/**
 * Types `text` behind a prompt the way the shell draws it. Both write a blank
 * and go back when a row is full. zsh also clears the row it is on then, and
 * that takes xterm's mark for a wrapped row off.
 */
const SHELLS = { zsh: " \r\x1b[K", bash: " \r" };
function drawn(shell: keyof typeof SHELLS, text: string, cols = 20): string {
  let out = "";
  for (let at = 0; at < text.length; at += cols) {
    const row = text.slice(at, at + cols);
    out += row + (row.length === cols ? SHELLS[shell] : "");
  }
  return out;
}

test("cursorLine is the text of the line, and the part of it behind the cursor", async (t) => {
  const terminal = await open(t, "done\r\n% echo one two");
  assert.deepEqual(cursorLine(terminal, 1), { rows: 1, text: "% echo one two", behind: "" });
  await write(terminal, "\b\b\b");
  assert.deepEqual(cursorLine(terminal, 1), { rows: 1, text: "% echo one two", behind: "two" });
  assert.equal((cursorLine(terminal, cursorRow(terminal))?.behind ?? ""), "two");
  // Blanks count as far as the cursor: "cd " is not "cd".
  await write(terminal, "\r\x1b[K% cd ");
  assert.deepEqual(cursorLine(terminal, 1), { rows: 1, text: "% cd ", behind: "" });
  // A prompt at the right edge, up to the last column or short of it.
  for (const right of ["12:30", " 12:30"]) {
    await write(terminal, `\x1b[s\x1b[${21 - right.length}G${right}\x1b[u`);
    assert.equal(cursorLine(terminal, 1)?.rows, 1);
    assert.equal((cursorLine(terminal, cursorRow(terminal))?.behind ?? "").trim(), "12:30");
  }
});

test("the rows a line wraps onto belong to it, in zsh as in bash", async (t) => {
  const line = `% echo ${"a".repeat(45)}`;
  for (const shell of ["zsh", "bash"] as const) {
    const terminal = await open(t, `done\r\n${drawn(shell, line)}`);
    assert.deepEqual(cursorLine(terminal, 1), { rows: 3, text: line, behind: "" }, shell);
    // Up to the second of its three rows.
    await write(terminal, "\x1b[A");
    const behind = line.slice(20 + terminal.buffer.active.cursorX);
    assert.deepEqual(cursorLine(terminal, 1), { rows: 3, text: line, behind }, shell);
    assert.equal((cursorLine(terminal, cursorRow(terminal))?.behind ?? ""), behind);
    // A row that is exactly full: the cursor is on the next one, which is empty.
    const full = await open(t, drawn(shell, line.slice(0, 40)));
    assert.deepEqual(cursorLine(full, 0), { rows: 3, text: line.slice(0, 40), behind: "" }, shell);
  }
});

test("a line that began elsewhere is another line", async (t) => {
  const terminal = await open(t, "% echo 'a\r\n> b'");
  assert.equal(cursorLine(terminal, 0), null);
  assert.equal(cursorLine(terminal, 1)?.text, "> b'");
  assert.equal((cursorLine(terminal, cursorRow(terminal))?.behind ?? ""), "");
  // Above the row in question, or long gone from the buffer.
  assert.equal(cursorLine(terminal, 5), null);
  assert.equal(cursorLine(terminal, -1), null);
  // A row of output that fills the width does not run into the prompt below.
  const output = await open(t, `${"x".repeat(20)}\r\n% ls`);
  assert.equal(cursorLine(output, 1)?.text, "% ls");
});

test("a character that is two columns wide leaves no blank where the line wraps", async (t) => {
  // It did not fit into the last column of the first row.
  const terminal = await open(t, "% echo aaaaaaaaaaaa漢字");
  assert.equal(cursorLine(terminal, 0)?.rows, 2);
  assert.equal(cursorLine(terminal, 0)?.text, "% echo aaaaaaaaaaaa漢字");
  // Nor does one that did fit, and a blank that was typed there stays.
  for (const wrap of ["", SHELLS.bash, SHELLS.zsh]) {
    const fits = await open(t, `% echo aaaaaaaaaaa漢${wrap}字`);
    const line = { rows: 2, text: "% echo aaaaaaaaaaa漢字", behind: "" };
    assert.deepEqual(cursorLine(fits, 0), line);
  }
  const typed = await open(t, "% echo aaaaaaaaaaaa b");
  assert.equal(cursorLine(typed, 0)?.text, "% echo aaaaaaaaaaaa b");
  // Both shells fill that column with a blank, zsh with one in reverse video.
  for (const output of ["\x1b[7m \x1b[27m漢\x1b[K字", " \x1b[K漢\r漢字"]) {
    const filled = await open(t, `% echo aaaaaaaaaaaa${output}`);
    assert.equal(cursorLine(filled, 0)?.text, "% echo aaaaaaaaaaaa漢字");
  }
  // zsh takes the mark of a wrapped row off when the blank is the line's own.
  const own = await open(t, "% echo aaaaaaaaaaaa  \r\x1b[K漢字");
  assert.equal(cursorLine(own, 0)?.text, "% echo aaaaaaaaaaaa 漢字");
});

test("a prompt that reaches the last column does not join the rows", async (t) => {
  const edges = [{ text: "src", columns: 3 }, { text: "main", columns: 4 }];
  // The command printed nothing, and the next prompt stands right below.
  const terminal = await open(t, "% cd src        main\r\n% ");
  assert.equal(cursorLine(terminal, 0, edges), null);
  assert.equal(lastRowStarting(terminal, "% cd", edges), null);
  assert.equal(mayGoOn(terminal, 0, edges), false);
  assert.equal(rowsBelow(terminal, 0, edges), 1);
  // A menu below the line, with the cursor back on it.
  await write(terminal, "\x1b[2J\x1b[H% ls            main\r\nnotes src\x1b[A\x1b[5G");
  assert.deepEqual(cursorLine(terminal, 0, edges), { rows: 1, text: "% ls", behind: "" });
  assert.equal(nothingBelow(terminal, edges), false);
  // A row that is full of the line itself goes on as ever.
  assert.equal(cursorLine(terminal, 0)?.rows, 2);
  for (const line of ["% git checkout  mail", "% git checkoutdomain"]) {
    const full = await open(t, drawn("zsh", `${line}x`));
    assert.equal(cursorLine(full, 0, edges)?.text, `${line}x`);
    assert.equal(lastRowStarting(full, "% git", edges), 0);
    assert.equal(mayGoOn(full, 0, edges), true);
    assert.equal(rowsBelow(full, 0, edges), 0);
  }
});

test("edgePrompt is what is set off from the cursor on its row", async (t) => {
  const terminal = await open(t, "% \x1b[14Gmain 日\x1b[3G");
  const found = { text: "main 日", columns: 7 };
  assert.deepEqual(edgePrompt(terminal, 2), found);
  assert.deepEqual(edgePrompt(terminal, 11), found);
  assert.equal(edgePrompt(terminal, 12), null);
  // It stands as far from the edge when the terminal has another width.
  terminal.resize(26, 8);
  await write(terminal, "\r\x1b[K% ls\x1b[20Gmain 日\x1b[5G");
  assert.deepEqual(cursorLine(terminal, 0, [found]), { rows: 1, text: "% ls", behind: "" });
  // Nothing is there, and nothing but what was typed.
  await write(terminal, "\r\x1b[K% ls");
  assert.equal(edgePrompt(terminal, 0), null);
  await write(terminal, "\b\b");
  assert.equal(edgePrompt(terminal, 1), null);
  // Too far from the edge for a terminal that is this narrow.
  terminal.resize(6, 8);
  await write(terminal, "\x1b[2J\x1b[H% ls\b\b");
  assert.equal(cursorLine(terminal, 0, [found])?.text, "% ls");
});

test("a line that goes on and on is not followed to its end", async (t) => {
  const terminal = await open(t, "x".repeat(20 * 70));
  assert.equal(cursorLine(terminal, 0), null);
});

test("a menu, a picker or a further row of the command stands below the line", async (t) => {
  const terminal = await open(t, "done\r\n% ls");
  assert.equal(nothingBelow(terminal), true);
  // A menu, with the cursor back on the line.
  await write(terminal, "\r\n\x1b[7m one \x1b[m two\x1b[A\x1b[5G");
  assert.equal(nothingBelow(terminal), false);
  await write(terminal, "\x1b[J");
  assert.equal(nothingBelow(terminal), true);
  // The rows a line wraps onto are its own.
  for (const shell of ["zsh", "bash"] as const) {
    await write(terminal, `\x1b[2J\x1b[H${drawn(shell, `% ${"a".repeat(25)}`)}\x1b[A`);
    assert.equal(nothingBelow(terminal), true, shell);
    await write(terminal, "\x1b[B\r\n> x\x1b[2A");
    assert.equal(nothingBelow(terminal), false, shell);
  }
});

test("rowsBelow counts line breaks, not the rows a long line takes", async (t) => {
  for (const shell of ["zsh", "bash"] as const) {
    const terminal = await open(t, `${drawn(shell, `% ${"a".repeat(25)}`)}\x1b[A`);
    const row = cursorRow(terminal);
    assert.equal(rowsBelow(terminal, row), 0, shell);
    await write(terminal, "\x1b[B");
    assert.equal(rowsBelow(terminal, row), 0, shell);
    await write(terminal, "\r\n> ");
    assert.equal(rowsBelow(terminal, row), 1, shell);
    await write(terminal, "\x1b[3A");
    assert.equal(rowsBelow(terminal, row + 2), -2, shell);
  }
});

test("rowsBelow holds while the screen scrolls", async (t) => {
  const terminal = await open(t, "1\r\n2\r\n3\r\n% ls", 20, 4);
  const marker = terminal.registerMarker(0);
  await write(terminal, "\r\n");
  assert.equal(rowsBelow(terminal, marker.line), 1);
  await write(terminal, "> ");
  assert.equal(rowsBelow(terminal, marker.line), 1);
  assert.equal(terminal.buffer.active.baseY, 1);
});

test("text right behind the cursor is told from what only looks like more of the line", async (t) => {
  const cases: [string, boolean][] = [
    ["% echo ()\b", true],
    ["% echo \x1b[33m''\x1b[0m\b", true],
    ["% 漢字\x1b[2D", true],
    // Another colour, set off from the cursor, or nothing there.
    ["% git\x1b[34mk\x1b[0m\b", false],
    ["% git\x1b[1mk\x1b[0m\b", false],
    ["% git    12:09\x1b[9D", false],
    ["% git", false],
  ];
  for (const [output, alike] of cases) {
    const terminal = new Terminal({ cols: 20, rows: 6, allowProposedApi: true });
    t.after(() => terminal.dispose());
    await new Promise<void>((done) => terminal.write(output, done));
    assert.equal(fullCursorLine(terminal, 0)?.alike, alike, JSON.stringify(output));
  }
});

test("what is drawn fainter at the end of the line is measured", async (t) => {
  const cases: [string, number, number][] = [
    // The output, the row the line begins on, how much is faint.
    ["% git\x1b[90m status\x1b[0m\x1b[7D", 0, 7],
    ["% git\x1b[2m status\x1b[0m\x1b[7D", 0, 7],
    ["% git\x1b[38;5;240m status\x1b[0m\x1b[7D", 0, 7],
    // The cursor is inside the line, or within the faint text.
    ["% git\x1b[90m status\x1b[0m\x1b[9D", 0, 7],
    ["% git\x1b[90m status\x1b[0m\x1b[3D", 0, 0],
    ["% git status\x1b[7D", 0, 0],
    ["% git \x1b[31mstatus\x1b[0m\x1b[7D", 0, 0],
    // Over the edge of the row, with a wide character that did not fit.
    ["% git\x1b[90m status --short\x1b[0m\x1b[A\r\x1b[5C", 0, 15],
    ["% echo aaaa\x1b[90m漢漢漢漢漢漢\x1b[0m\x1b[A\r\x1b[11C", 0, 6],
  ];
  for (const [output, from, faint] of cases) {
    const terminal = new Terminal({ cols: 20, rows: 6, allowProposedApi: true });
    t.after(() => terminal.dispose());
    await new Promise<void>((done) => terminal.write(output, done));
    assert.equal(fullCursorLine(terminal, from)?.faint, faint, JSON.stringify(output));
  }
});
