// The text of a block (`getBlockText` in ../blocks.ts): a command, its output
// or both, read from the terminal when it is asked for.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { getBlockChromeSnapshot, getBlockText, type BlockText } from "../blocks";
import { cursorRow, outputs, rowText, screenText } from "./blockInspect";
import {
  LONG_FILE,
  LONG_FILE_PLAIN,
  OUTPUT_BASH,
  OUTPUT_TMUX,
  OUTPUT_ZSH,
} from "./blockRecordingsOutput";
import { RECORDING_KEY, SHELL_RECORDINGS } from "./blockRecordingsShell";
import { openMarkedReplay, type MarkedRecording, type MarkedReplay } from "./blockReplay";

let sessions = 0;

async function open(
  t: TestContext,
  recording: MarkedRecording,
  key: string | null = RECORDING_KEY,
): Promise<MarkedReplay> {
  const replay = await openMarkedReplay(recording, `text-${++sessions}`, { key });
  t.after(() => replay.close());
  return replay;
}

const mark = (body: string): string => `\x1b]133;${body};k=${RECORDING_KEY}\x07`;
const ASK = mark("A;v=2;sh=zsh") + "$ " + mark("B");

/** A session at its first prompt. */
async function atPrompt(t: TestContext, key: string | null = RECORDING_KEY): Promise<MarkedReplay> {
  const replay = await open(t, { shell: "zsh", cols: 80, rows: 24, key: RECORDING_KEY, steps: [] }, key);
  await replay.feed(ASK);
  return replay;
}

/** A command typed at the prompt, and what it prints while it runs. */
const runs = (command: string, output: string): string =>
  `${command.replaceAll("\n", "\r\n")}\r\n${mark(`C;cmdline_url=${encodeURIComponent(command)}`)}${output}`;
/** It ends and the shell asks again. */
const ends = (exit = 0): string => mark(`D;${exit}`) + ASK;
const lines = (from: number, to: number): string[] =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}`);
const printed = (text: string[]): string => text.map((line) => `${line}\r\n`).join("");

/** The text of the nth command of the session. */
function textOf(
  { sessionId }: MarkedReplay,
  what: "command" | "output" | "both",
  at = 0,
): BlockText | null {
  const command = getBlockChromeSnapshot(sessionId)?.blocks.filter((b) => b.entry === "command")[at];
  assert.ok(command);
  return getBlockText(sessionId, command.id, what);
}

/** Whether there is output to copy, as the buttons of each command are told. */
const offered = ({ sessionId }: MarkedReplay): string[] =>
  (getBlockChromeSnapshot(sessionId)?.blocks ?? [])
    .filter((b) => b.entry === "command")
    .map((b) => b.output);

const ALL = { soFar: false, startGone: false, endGone: false, gaps: false };

test("what a command printed is copied as the lines it printed, at any width of the window", async (t) => {
  const numbers = Array.from({ length: 300 }, (_, i) => `${i + 1}`).join("\n");
  for (const recording of [OUTPUT_ZSH, OUTPUT_BASH]) {
    const replay = await open(t, recording);
    await replay.play();
    const expected = [LONG_FILE.join("\n"), numbers, "one\nno end"];
    assert.deepEqual(outputs(replay.sessionId), expected);
    for (const cols of [60, 37, 120, 250, 80]) {
      replay.terminal.resize(cols, 24);
      assert.deepEqual(outputs(replay.sessionId), expected, `${recording.shell}, ${cols} columns`);
    }
  }
  const tmux = await open(t, OUTPUT_TMUX);
  await tmux.play();
  assert.deepEqual(outputs(tmux.sessionId), [LONG_FILE_PLAIN.join("\n"), "foo"]);
});

test("a last line that was not ended is copied whole, and without the prompt behind it, at any width", async (t) => {
  const long = "0123456789".repeat(20);
  const EOL_MARK = "\x1b[1m\x1b[7m%\x1b[27m\x1b[1m\x1b[0m" + " ".repeat(79) + "\r \r";
  for (const [shell, beforeEnd, beforePrompt] of [
    // bash asks on the same row, zsh marks the line and asks below it.
    ["bash", "", ""],
    ["zsh", EOL_MARK, "\r\x1b[J"],
  ]) {
    const replay = await atPrompt(t);
    const ask = mark("A;v=2;sh=" + shell) + beforePrompt + "$ " + mark("B");
    await replay.feed(runs("curl x", long + beforeEnd) + mark("D;0") + ask);
    await replay.feed(runs("load", "done 100%" + beforeEnd) + mark("D;0") + ask);
    await replay.feed(runs("ls", "file\r\n") + ends());
    assert.deepEqual(outputs(replay.sessionId), [long, "done 100%", "file"], shell);
    for (const cols of [60, 120, 250, 33, 80]) {
      replay.terminal.resize(cols, 24);
      assert.equal(textOf(replay, "output")?.text, long, `${shell}, ${cols} columns`);
    }
  }
});

test("the output of a running command can be copied as far as it is", async (t) => {
  const replay = await atPrompt(t);
  await replay.feed(runs("make", ""));
  assert.deepEqual(offered(replay), ["none"]);
  await replay.feed("on");
  assert.deepEqual(offered(replay), ["some"]);
  await replay.feed("e\r\n\r\ntw");
  assert.deepEqual(offered(replay), ["some"]);
  const soFar = { text: "one\n\ntw", command: null, output: { ...ALL, lines: 3, soFar: true } };
  assert.deepEqual(textOf(replay, "output"), soFar);
  // zsh's sign for an unfinished line is drawn when a command has ended. Here
  // it is the command's own.
  await replay.feed("o \x1b[1;7m%\x1b[0m");
  assert.equal(textOf(replay, "output")?.text, "one\n\ntwo %");
  await replay.feed("\r\n" + ends());
  assert.deepEqual(textOf(replay, "output")?.output, { ...ALL, lines: 3 });
});

test("no line is left out of a long output", async (t) => {
  const replay = await atPrompt(t);
  replay.terminal.options.scrollback = 100_000;
  await replay.feed(runs("seq 30000", printed(lines(1, 30_000))) + ends());
  const copied = textOf(replay, "output");
  assert.equal(copied?.text, lines(1, 30_000).join("\n"));
  assert.deepEqual(copied?.output, { ...ALL, lines: 30_000 });
});

test("what is left of an output is copied once its first lines have left the scrollback", async (t) => {
  const replay = await atPrompt(t);
  replay.terminal.options.scrollback = 1000;
  await replay.feed(runs("true", "") + ends());
  await replay.feed(runs("seq 1200", printed(lines(1, 1200))));
  // While it runs, and after it ended.
  for (const soFar of [true, false]) {
    if (!soFar) await replay.feed(ends());
    const first = Number(rowText(replay.terminal, 0).replace("line ", ""));
    assert.ok(first > 150, `the first row is ${rowText(replay.terminal, 0)}`);
    const copied = textOf(replay, "output", soFar ? 1 : 0);
    assert.equal(copied?.text, lines(first, 1200).join("\n"));
    assert.deepEqual(copied?.output, { lines: 1201 - first, soFar, startGone: true, endGone: false, gaps: false });
  }
  // `true` has no row left and went when this one ended.
  assert.deepEqual(offered(replay), ["some"]);

  // More commands push all of it out. The next one keeps its own lines.
  await replay.feed(runs("seq 1500", printed(lines(5001, 6500))) + ends());
  assert.deepEqual(offered(replay), ["some"]);
  const next = textOf(replay, "output");
  assert.equal(next?.text.split("\n").at(-1), "line 6500");
  assert.ok(next?.text.startsWith(rowText(replay.terminal, 0)));
});

test("clearing the screen leaves what stood above it", async (t) => {
  const replay = await atPrompt(t);
  await replay.feed(runs("seq 40", printed(lines(1, 40))) + ends());
  await replay.feed(runs("echo hi", "hi\r\n") + ends());
  const above = replay.terminal.buffer.active.baseY;
  // Ctrl+L: zsh clears the screen and draws its prompt again.
  await replay.feed("\x1b[H\x1b[2J$ ");
  assert.equal(cursorRow(replay.terminal), above);
  const left = { ...ALL, lines: above - 1, endGone: true };
  assert.deepEqual(textOf(replay, "output"), {
    text: lines(1, above - 1).join("\n"),
    command: null,
    output: left,
  });
  assert.equal(textOf(replay, "output", 1), null);
  assert.deepEqual(offered(replay), ["some", "unreadable"]);

  // What runs next is not taken for the rest of it.
  await replay.feed(runs("seq 3", printed(lines(1, 3))) + ends());
  assert.deepEqual(textOf(replay, "output")?.output, left);
  assert.equal(textOf(replay, "output", 1)?.text, "line 1\nline 2\nline 3");
  assert.deepEqual(offered(replay), ["some", "some"], "what was cleared has no rows and no entry");
});

test("a program that clears the screen leaves what it printed since", async (t) => {
  // On the first screen, where the command's own row goes too, and where that
  // row has just left the top of the screen.
  for (const rows of [3, 23]) {
    const replay = await atPrompt(t);
    await replay.feed(runs("demo", printed(lines(1, rows)) + "\x1b[H\x1b[2Jfresh\r\n"));
    assert.equal(textOf(replay, "output")?.text, "fresh", `${rows} rows, running`);
    await replay.feed(ends());
    assert.deepEqual(textOf(replay, "output"), {
      text: "fresh",
      command: null,
      output: { ...ALL, lines: 1 },
    });
  }
});

test("a line longer than the scrollback is copied up to its end, and nothing is said to be cleared", async (t) => {
  const row = "0123456789".repeat(8);
  // The last row of the line is full, or it is not.
  for (const rest of ["", "the end"]) {
    const replay = await atPrompt(t);
    replay.terminal.options.scrollback = 100;
    await replay.feed(runs("cat min.json", row.repeat(250) + rest) + ends());
    await replay.feed(runs("ls", "a\r\nb\r\n") + ends());
    const copied = textOf(replay, "output");
    assert.equal(copied?.text.slice(-(row + rest).length), row + rest);
    assert.deepEqual(copied?.output, { ...ALL, lines: 1, startGone: true });
  }
});

test("what stood in the terminal before a command is never taken for its output", async (t) => {
  // Lines of an earlier session, then a command that clears the screen. The
  // scrollback has room for more, or it is full.
  for (const scrollback of [1000, 40]) {
    for (const key of [RECORDING_KEY, null]) {
      const recording: MarkedRecording = { shell: "zsh", cols: 80, rows: 24, key: RECORDING_KEY, steps: [] };
      const replay = await open(t, recording, key);
      replay.terminal.options.scrollback = scrollback;
      await replay.feed(printed(lines(1, 100)) + ASK);
      await replay.feed(runs("clear; ls", "\x1b[H\x1b[2Jfile\r\n"));
      assert.equal(textOf(replay, "output"), null);
      await replay.feed(ends());
      assert.equal(textOf(replay, "output"), null);
      assert.deepEqual(offered(replay), ["unreadable"]);

      // Cleared after it ended: Ctrl+L.
      await replay.feed(runs("ls", "file\r\n") + ends());
      assert.equal(textOf(replay, "output", 1)?.text, "file");
      await replay.feed("\x1b[H\x1b[2J$ ");
      assert.equal(textOf(replay, "output", 1), null);
    }
  }
});

test("a command that ended in place leaves three markers", async (t) => {
  const replay = await atPrompt(t);
  await replay.feed(printed(lines(1, 30)) + ASK);
  const markers = (): number => replay.terminal.markers.length;
  await replay.feed(runs("ls", "file\r\n") + ends());
  const before = markers();
  for (let i = 0; i < 10; i++) await replay.feed(runs("ls", "file\r\n") + ends());
  assert.equal(markers() - before, 30);
});

test("a command whose output was cleared away has none to copy", async (t) => {
  const replay = await atPrompt(t);
  await replay.feed(runs("seq 23", printed(lines(1, 23))) + ends());
  assert.deepEqual(offered(replay), ["some"]);
  await replay.feed("\x1b[H\x1b[2J$ ");
  assert.equal(rowText(replay.terminal, 0), "$ seq 23");
  assert.deepEqual(offered(replay), ["unreadable"]);
  assert.equal(textOf(replay, "output"), null);
  assert.equal(textOf(replay, "both"), null);
  assert.equal(textOf(replay, "command")?.text, "seq 23");
});

test("a command that printed only blank lines printed nothing, one that ended with many did", async (t) => {
  const replay = await atPrompt(t);
  await replay.feed(runs("echo", "\r\n") + ends());
  await replay.feed(runs("report", "text\r\n" + "\r\n".repeat(400)) + ends());
  assert.deepEqual(offered(replay), ["none", "some"]);
  assert.deepEqual(outputs(replay.sessionId), ["", "text"]);
});

test("a command is copied as the shell reported it, and a block with a blank line before its output", async (t) => {
  const loop = "for i in 1 2; do\n\techo $i\ndone";
  const replay = await atPrompt(t);
  await replay.feed(runs(loop, "1\r\n2\r\n") + ends());
  await replay.feed(runs("true", "") + ends());
  assert.deepEqual(textOf(replay, "command"), { text: loop, command: "whole", output: null });
  assert.deepEqual(textOf(replay, "both"), {
    text: `${loop}\n\n1\n2`,
    command: "whole",
    output: { ...ALL, lines: 2 },
  });
  // It printed nothing: the command alone.
  assert.equal(textOf(replay, "both", 1)?.text, "true");

  // The shell reported a part of a command that was too long.
  const partial = await open(t, SHELL_RECORDINGS.b12_heredoc);
  await partial.play();
  assert.deepEqual(textOf(partial, "command"), { text: "cat <<EOF", command: "part", output: null });
});

test("in a session that cannot prove its marks only the output can be copied", async (t) => {
  const replay = await open(t, SHELL_RECORDINGS.z04_multiline, null);
  await replay.play();
  assert.equal(textOf(replay, "command"), null);
  assert.equal(textOf(replay, "both"), null);
  assert.deepEqual(outputs(replay.sessionId), ["1\n2\n3", "README.md       src"]);
});

test("nothing is read where a command's own rows no longer read as they did", async (t) => {
  const replay = await atPrompt(t);
  await replay.feed(runs("ls", "file\r\n") + ends());
  assert.equal(textOf(replay, "output")?.text, "file");
  // Another program drew on the row of the typed line.
  await replay.feed("\x1b7\x1b[1;1Hsomething else\x1b8");
  assert.equal(screenText(replay.terminal)[0], "something else");
  assert.equal(textOf(replay, "output"), null);
  assert.equal(textOf(replay, "both"), null);
  assert.equal(textOf(replay, "command")?.text, "ls");
});

test("a block that is not there, and a prompt that ran nothing, have no text", async (t) => {
  const replay = await atPrompt(t);
  assert.equal(getBlockText(replay.sessionId, "block-99", "output"), null);
  assert.equal(getBlockText("no-such-session", "block-1", "command"), null);
  await replay.feed("typed and left\r\n" + ASK);
  const left = getBlockChromeSnapshot(replay.sessionId)?.blocks.find((b) => b.entry === "promptOnly");
  assert.ok(left);
  assert.equal(getBlockText(replay.sessionId, left.id, "command")?.text, "typed and left");
  assert.equal(getBlockText(replay.sessionId, left.id, "output"), null);
});
