// The block model on sessions whose marks are verified (../blocks.ts): real
// zsh and bash sessions recorded with the version 2 hooks go through the real
// terminal and the real tracker, mark by mark, the way the app delivers them.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import {
  debugBlockState,
  getBlockChromeSnapshot,
  lastBlockCommand,
  noteSubmittedCommand,
  paneBusy,
  readActiveShellInputLine,
  rerunBlock,
  seedPromptState,
  sessionHasRunningCommand,
  sessionRunsScreenCommand,
  sessionScreenApp,
  sessionWantsRawInput,
  setBlockRerunHandler,
} from "../blocks";
import {
  cursorRow,
  replacedRows,
  rowText,
  screenText,
  seenBlocks,
  statusRails,
  type SeenBlock,
} from "./blockInspect";
import { PASTED_LINES } from "./blockRecordingsOutput";
import { RECORDING_KEY, SHELL_RECORDINGS } from "./blockRecordingsShell";
import {
  openMarkedReplay,
  type MarkedRecording,
  type MarkedReplay,
  type MarkedReplayOptions,
  type RecordedStep,
} from "./blockReplay";

let sessions = 0;

async function open(
  t: TestContext,
  name: string,
  options?: MarkedReplayOptions,
): Promise<MarkedReplay> {
  const replay = await openMarkedReplay(SHELL_RECORDINGS[name], `shell-${++sessions}`, options);
  t.after(() => replay.close());
  return replay;
}

const ran = (
  label: string,
  rows: [number, number] | null,
  exit: number | null,
  source = "shell",
): SeenBlock => ({ entry: "command", label, source, rows, exit });
/** A prompt that was left without running anything. */
const left = (label: string, rows: [number, number]): SeenBlock => ({
  entry: "promptOnly",
  label,
  source: label === "" ? "none" : "screen",
  rows,
  exit: null,
});

const LONG = `echo ${Array.from({ length: 24 }, (_, i) => `word${String(i).padStart(2, "0")}`).join(" ")}`;
const NESTED_SHELL = "PS1='root@web1:~# ' bash --norc --noprofile -i";

// For every recording: the blocks after the whole session, and the rows the
// overlay replaces then (a header per command, a blank where a prompt was left
// empty, the live prompt).
const EXPECTED: Record<string, { blocks: SeenBlock[]; replaced: Array<[string, number, number]> }> = {
  // `cd sr`, Tab, Enter: the shell ran `cd src`.
  z01_tabdir: {
    blocks: [ran("cd src", [0, 0], 0), ran("echo there", [1, 1], 0)],
    replaced: [["header", 0, 0], ["header", 1, 1], ["live", 3, 3]],
  },
  // A command line longer than the terminal is wide: zle breaks it itself.
  z02_wrapped: {
    blocks: [ran(LONG, [0, 1], 0), ran("echo after", [4, 4], 0)],
    replaced: [["header", 0, 1], ["header", 4, 4], ["live", 6, 6]],
  },
  // A loop typed on three lines, with zsh's continuation prompts.
  z04_multiline: {
    blocks: [ran("for i in 1 2 3; do\necho $i\ndone", [0, 2], 0), ran("ls", [6, 6], 0)],
    replaced: [["header", 0, 2], ["header", 6, 6], ["live", 8, 8]],
  },
  // hist_verify: `!!` and Enter only puts `echo hi` on a new prompt.
  z06_histverify: {
    blocks: [ran("echo hi", [0, 0], 0), left("!!", [2, 2]), ran("echo hi", [3, 3], 0), ran("echo there", [5, 5], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["header", 3, 3], ["header", 5, 5], ["live", 7, 7]],
  },
  // `!!` runs at once; zsh echoes the expansion on the row below.
  z07_bangbang: {
    blocks: [ran("echo hi", [0, 0], 0), ran("echo hi", [2, 3], 0, "shellRelocated"), ran("echo there", [5, 5], 0)],
    replaced: [["header", 0, 0], ["header", 2, 3], ["header", 5, 5], ["live", 7, 7]],
  },
  // Enter on an empty prompt, then Ctrl+C on a half-typed line.
  z09_empty_ctrlc: {
    blocks: [left("", [0, 0]), left("half typed", [1, 1]), ran("echo ok", [2, 2], 0)],
    replaced: [["blank", 0, 0], ["header", 1, 1], ["header", 2, 2], ["live", 4, 4]],
  },
  // Output that does not end its last line.
  z10_partial: {
    blocks: [ran("printf foo", [0, 0], 0), ran("echo next", [2, 2], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["live", 4, 4]],
  },
  // A right prompt on the command's row.
  z12_rprompt: {
    blocks: [ran("echo rp", [0, 0], 0), ran("echo there", [2, 2], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["live", 4, 4]],
  },
  // A prompt of two rows.
  z13_twoline: {
    blocks: [ran("echo two-line", [0, 1], 0), ran("false", [3, 4], 1)],
    replaced: [["header", 0, 1], ["header", 3, 4], ["live", 5, 6]],
  },
  // Ctrl+L while typing: the screen is cleared and the prompt drawn again on
  // the first row. The rows `echo before` ran on were erased.
  z14_ctrl_l: {
    blocks: [ran("echo before", null, 0), ran("echo partial", [0, 0], 0)],
    replaced: [["header", 0, 0], ["live", 2, 2]],
  },
  // An alias, and a line that starts with a space.
  z15_alias_space: {
    blocks: [ran("ll", [0, 0], 0), ran(" echo secret", [2, 2], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["live", 4, 4]],
  },
  // The window is resized while a line is being typed.
  z18_resize: {
    blocks: [ran("echo one", [0, 0], 0), ran("echo partial", [2, 2], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["live", 4, 4]],
  },
  // A transient prompt: two rows while typing, redrawn as one when accepted.
  z19_transient: {
    blocks: [ran("echo transient", [0, 0], 0), ran("false", [2, 2], 1)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["live", 3, 4]],
  },
  // Spelling correction: `gti` was typed, zsh asked and ran `git`. The rows
  // show `gti status -sb`, and that is what the header that replaces them says.
  z20_correct: {
    blocks: [ran("gti status -sb", [0, 0], 0, "screen"), ran("echo done", [5, 5], 0)],
    replaced: [["header", 0, 0], ["header", 5, 5], ["live", 7, 7]],
  },
  // A here-document: three typed rows.
  z22_heredoc: {
    blocks: [ran("cat <<EOF\nbody 50%; x\nEOF", [0, 2], 0), ran("echo after", [4, 4], 0)],
    replaced: [["header", 0, 2], ["header", 4, 4], ["live", 6, 6]],
  },
  z24_failed_then_ok: {
    blocks: [ran("false", [0, 0], 1), ran("true", [1, 1], 0), ran("sh -c 'exit 3'", [2, 2], 3)],
    replaced: [["header", 0, 0], ["header", 1, 1], ["header", 2, 2], ["live", 3, 3]],
  },
  // A job in the background prints into the line being typed: the rows hold
  // both, and stay.
  z29_background: {
    blocks: [ran("( sleep 0.6; echo copied one; echo copied two ) &!", [0, 0], 0), ran("true", [1, 3], 0), ran("echo after", [4, 4], 0)],
    replaced: [["header", 0, 0], ["header", 4, 4], ["live", 6, 6]],
  },
  // zsh says that mail arrived between the start of its prompt and the prompt.
  z30_mail: {
    blocks: [ran("sleep 1.2; echo x >> ~/mbox", [0, 0], 0), ran("true", [2, 2], 0), ran("echo done", [3, 3], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["header", 3, 3], ["live", 5, 5]],
  },
  // A right prompt beside a loop, an empty prompt and a line left by Ctrl+C.
  z31_rprompt: {
    blocks: [ran("for i in 1 2; do\necho $i\ndone", [0, 2], 0), left("", [5, 5]), left("half typed", [6, 6]), ran("true", [7, 7], 0)],
    replaced: [["header", 0, 2], ["blank", 5, 5], ["header", 6, 6], ["header", 7, 7], ["live", 8, 8]],
  },
  // A job in the background prints at a prompt nothing was typed at, then zsh
  // says it is done and draws the prompt again below. That prompt is no entry.
  z34_printed: {
    blocks: [ran("( sleep 0.5; echo copied one; echo copied two ) &", [0, 0], 0), ran("true", [6, 6], 0)],
    replaced: [["header", 0, 0], ["header", 6, 6], ["live", 7, 7]],
  },
  // A right prompt that ends in a space stops two cells before the margin.
  z35_rightspace: {
    blocks: [ran("echo one", [0, 0], 0), left("", [2, 2]), left("ls", [3, 3]), ran("false", [4, 4], 1)],
    replaced: [["header", 0, 0], ["blank", 2, 2], ["header", 3, 3], ["header", 4, 4], ["live", 5, 5]],
  },
  // bash runs nothing for a comment line.
  b01_comment: {
    blocks: [left("# hello", [0, 0]), ran("echo after", [1, 1], 0)],
    replaced: [["header", 0, 0], ["header", 1, 1], ["live", 3, 3]],
  },
  // bash 3.2 reports a line that only runs a subshell after it ran.
  b02_subshell: {
    blocks: [ran("( cd /tmp; echo sub )", [0, 0], 0), ran("false", [2, 2], 1), ran("echo after", [3, 3], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["header", 3, 3], ["live", 5, 5]],
  },
  // bash reports a loop typed on three lines as one line.
  b04_multiline: {
    blocks: [ran("for i in 1 2 3; do echo $i; done", [0, 2], 0), ran("ls", [6, 6], 0)],
    replaced: [["header", 0, 2], ["header", 6, 6], ["live", 8, 8]],
  },
  // bash draws its prompt right after output that did not end its line: the
  // second prompt starts in the middle of row 1, which is never replaced.
  b05_partial: {
    blocks: [ran("printf foo", [0, 0], 0), ran("echo next", [1, 1], 0)],
    replaced: [["header", 0, 0], ["live", 3, 3]],
  },
  // HISTCONTROL=ignoreboth: a repeated line, then a line bash did not save
  // (it starts with a space) and reports only in part.
  b07_histcontrol: {
    blocks: [ran("echo a", [0, 0], 0), ran("echo a", [2, 2], 0), ran("echo spaced", [4, 4], 0), ran("echo b", [6, 6], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["header", 4, 4], ["header", 6, 6], ["live", 8, 8]],
  },
  b08_bangbang: {
    blocks: [ran("echo hi", [0, 0], 0), ran("echo hi", [2, 3], 0, "shellRelocated"), ran("echo there", [5, 5], 0)],
    replaced: [["header", 0, 0], ["header", 2, 3], ["header", 5, 5], ["live", 7, 7]],
  },
  // Ctrl+C on a running command: exit status 130.
  b10_ctrlc: {
    blocks: [ran("sleep 5", [0, 0], 130), ran("echo ok", [2, 2], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["live", 4, 4]],
  },
  // bash 3.2 does not keep a here-document's body: it reports the first line
  // and says the report is partial. The two rows it leaves out stay.
  b12_heredoc: {
    blocks: [ran("cat <<EOF", [0, 0], 0), ran("echo after", [4, 4], 0)],
    replaced: [["header", 0, 0], ["header", 4, 4], ["live", 6, 6]],
  },
  // histverify: readline shows the expansion on a fresh prompt below.
  b13_histverify: {
    blocks: [ran("echo hi", [0, 0], 0), left("!!", [2, 2]), ran("echo hi", [3, 3], 0), ran("echo there", [5, 5], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["header", 3, 3], ["header", 5, 5], ["live", 7, 7]],
  },
  // The same in bash, which also says above its next prompt that the job is
  // done.
  b14_background: {
    blocks: [ran("( sleep 0.5; echo copied one; echo copied two ) &", [0, 0], 0), ran("true", [2, 4], 0), ran("echo after", [6, 6], 0)],
    replaced: [["header", 0, 0], ["header", 6, 6], ["live", 8, 8]],
  },
  // Three rows joined by a backslash at the end of each.
  b15_backslash: {
    blocks: [ran("echo run   --name x   image", [0, 2], 0), ran("true", [4, 4], 0)],
    replaced: [["header", 0, 2], ["header", 4, 4], ["live", 5, 5]],
  },
  // HISTCONTROL=ignoreboth again: of a line that starts with a space bash
  // reports the first command. Rows that show more than that stay.
  b16_space: {
    blocks: [ran("echo a", [0, 0], 0), ran("echo a", [3, 3], 0), ran("echo c", [5, 5], 0), ran("true", [7, 7], 0)],
    replaced: [["header", 5, 5], ["header", 7, 7], ["live", 8, 8]],
  },
  // What the user's own PROMPT_COMMAND prints, and a job that is done.
  b17_notices: {
    blocks: [ran("sleep 0.2 &", [0, 0], 0), ran("cd src", [2, 2], 0), ran("ls", [6, 6], 0), ran("true", [8, 8], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["header", 6, 6], ["header", 8, 8], ["live", 9, 9]],
  },
  // The same above a prompt that reads differently every time.
  b18_clockjobs: {
    blocks: [ran("sleep 0.2 &", [0, 0], 0), ran("sleep 0.5 &", [2, 2], 0), ran("echo a", [5, 5], 0), ran("echo b", [8, 8], 0), ran("true", [10, 10], 0)],
    replaced: [["header", 0, 0], ["header", 2, 2], ["header", 5, 5], ["header", 8, 8], ["header", 10, 10], ["live", 11, 11]],
  },
};

for (const [name, expected] of Object.entries(EXPECTED)) {
  test(`${name}: every block has the shell's own command, on its own rows`, async (t) => {
    const replay = await open(t, name);
    await replay.play();
    assert.deepEqual(seenBlocks(replay.sessionId), expected.blocks);
    assert.deepEqual(replacedRows(replay.sessionId), expected.replaced);
  });
}

test("where the screen shows other text than the shell ran, that is counted", async (t) => {
  const corrected = await open(t, "z20_correct");
  await corrected.play();
  assert.equal(debugBlockState(corrected.sessionId).disagreements, 1);

  const plain = await open(t, "z01_tabdir");
  await plain.play();
  assert.equal(debugBlockState(plain.sessionId).disagreements, 0);
});

test("a command's output is its rows as text: wraps joined, no end-of-line mark, cut where it ended", async (t) => {
  const output = async (name: string): Promise<string[]> => {
    const replay = await open(t, name);
    await replay.play();
    return (getBlockChromeSnapshot(replay.sessionId)?.blocks ?? [])
      .filter((b) => b.entry === "command")
      .map((b) => b.outputText);
  };
  // 163 characters of output on a terminal 100 wide: one line, not two.
  assert.deepEqual(await output("z02_wrapped"), [LONG.slice(5), "after"]);
  assert.deepEqual(await output("z04_multiline"), ["1\n2\n3", "README.md       src"]);
  // zsh marks the unfinished line with an inverse `%`; it is not output.
  assert.deepEqual(await output("z10_partial"), ["foo", "next"]);
  // bash starts its prompt right after `foo`, on the same row.
  assert.deepEqual(await output("b05_partial"), ["foo", "next"]);
  // Reported late: `sub` was printed before the command start arrived.
  assert.deepEqual(await output("b02_subshell"), ["sub", "", "after"]);
  assert.deepEqual(await output("z22_heredoc"), ["body 50%; x", "after"]);
});

test("a block's times are when its marks arrived", async (t) => {
  let now = 1_000_000;
  const replay = await open(t, "b02_subshell", { clock: () => (now += 500) });
  await replay.play();
  const blocks = getBlockChromeSnapshot(replay.sessionId)?.blocks.filter((b) => b.entry === "command");
  assert.ok(blocks);
  // Reported after it ran: when it started is not known.
  assert.equal(blocks[0].meta.startedAt, null);
  for (const block of blocks.slice(1)) {
    assert.ok(block.meta.startedAt !== null && block.meta.endedAt !== undefined);
    assert.equal(block.meta.endedAt - block.meta.startedAt, 500);
  }
});

test("the box mirrors the line the shell holds, read from the end of the prompt", async (t) => {
  const replay = await open(t, "z01_tabdir");
  await replay.play(1);
  assert.equal(readActiveShellInputLine(replay.sessionId), "");
  await replay.playThrough(" ");
  // The space after `cd` is input.
  assert.equal(readActiveShellInputLine(replay.sessionId), "cd ");
  await replay.playThrough("\t");
  // Tab completed the directory.
  assert.equal(readActiveShellInputLine(replay.sessionId), "cd src/");

  // A prompt of two rows: the line starts after the second row's glyph.
  const twoRows = await open(t, "z13_twoline");
  await twoRows.playThrough("echo two-line");
  assert.equal(rowText(twoRows.terminal, cursorRow(twoRows.terminal)), "❯ echo two-line");
  assert.equal(readActiveShellInputLine(twoRows.sessionId), "echo two-line");

  // What zsh draws at the right margin was not typed.
  const right = await open(t, "z31_rprompt");
  await right.play(1);
  assert.ok(rowText(right.terminal, 0).endsWith("[right]"));
  assert.equal(readActiveShellInputLine(right.sessionId), "");
  await right.playThrough("half typed");
  assert.ok(rowText(right.terminal, cursorRow(right.terminal)).endsWith("[right]"));
  assert.equal(readActiveShellInputLine(right.sessionId), "half typed");

  // It can be another one at each prompt (a clock).
  const { steps, ...rest } = SHELL_RECORDINGS.z31_rprompt;
  const later = steps.map(([keys, received], i) => [keys, i === 0 ? received : received.replaceAll("[right]", "[12:01]")] as RecordedStep);
  const clock = await openMarkedReplay({ ...rest, steps: later }, `shell-${++sessions}`);
  t.after(() => clock.close());
  await clock.playThrough("half typed");
  assert.ok(rowText(clock.terminal, cursorRow(clock.terminal)).endsWith("[12:01]"));
  assert.equal(readActiveShellInputLine(clock.sessionId), "half typed");

  // Typed while the command before it ran, the first key a space: the line is
  // on the row before anything could be read there without it.
  const ahead = await open(t, "z36_ahead");
  await ahead.playThrough(" ls");
  await ahead.play(1);
  assert.match(rowText(ahead.terminal, cursorRow(ahead.terminal)), /^rig@rig proj %  ls {20,}\[right\]$/);
  assert.equal(readActiveShellInputLine(ahead.sessionId), " ls");
  await ahead.playThrough(" -p");
  assert.equal(readActiveShellInputLine(ahead.sessionId), " ls -p");

  // A typed line that ends in the right prompt's own words, where it stood.
  const same = await open(t, "z37_rightsame");
  await same.play(1);
  assert.equal(rowText(same.terminal, 0), "rig@rig proj %".padEnd(35) + "main");
  await same.playThrough("echo 12345678901234 main");
  assert.equal(rowText(same.terminal, 0), "rig@rig proj % echo 12345678901234 main");
  assert.equal(readActiveShellInputLine(same.sessionId), "echo 12345678901234 main");
});

test("while a command of several lines is typed, the lines before the cursor's stay on screen", async (t) => {
  const replay = await open(t, "z04_multiline");
  await replay.playThrough("for i in 1 2 3; do");
  assert.deepEqual(replacedRows(replay.sessionId), [["live", 0, 0]]);
  await replay.playThrough("echo $i");
  assert.deepEqual(screenText(replay.terminal).slice(0, 3), [
    "rig@rig proj % for i in 1 2 3; do",
    "for> echo $i",
    "",
  ]);
  // The box shows the line the cursor is on, and only that one.
  assert.equal(readActiveShellInputLine(replay.sessionId), "echo $i");
  assert.deepEqual(replacedRows(replay.sessionId), []);
  // One line that takes two rows is in the box as a whole.
  const wrapped = await open(t, "z02_wrapped");
  await wrapped.playThrough(LONG);
  assert.equal(readActiveShellInputLine(wrapped.sessionId), LONG);
  assert.deepEqual(replacedRows(wrapped.sessionId), [["live", 0, 1]]);
});

test("a typed line is one line where it breaks at a space or after a wide character", async (t) => {
  // zsh starts the next row itself and clears the mark the terminal keeps
  // for a wrapped row; what is left to go by is the last cell.
  const margin = await open(t, "z27_margin");
  await margin.playThrough("echo one two three fours five");
  assert.deepEqual(screenText(margin.terminal).slice(0, 2), ["rig@rig proj % echo one two three fours", "five"]);
  assert.equal(margin.terminal.buffer.normal.getLine(1)?.isWrapped, false);
  assert.equal(readActiveShellInputLine(margin.sessionId), "echo one two three fours five");
  assert.deepEqual(replacedRows(margin.sessionId), [["live", 0, 1]]);

  const day = "\u65e5";
  const wide = await open(t, "z28_wide");
  await wide.playThrough(`echo ${day.repeat(9)}`);
  assert.deepEqual(screenText(wide.terminal).slice(0, 2), [`> echo ${day.repeat(7)}`, day.repeat(2)]);
  assert.equal(readActiveShellInputLine(wide.sessionId), `echo ${day.repeat(9)}`);
  assert.deepEqual(replacedRows(wide.sessionId), [["live", 0, 1]]);
  // One cell was left, too few for the next character: zsh filled it.
  const filled = await open(t, "z32_widepad");
  await filled.playThrough(`echo ${day.repeat(9)}`);
  assert.deepEqual(screenText(filled.terminal).slice(0, 2), [`> echo ${day.repeat(6)}`, day.repeat(3)]);
  assert.equal(readActiveShellInputLine(filled.sessionId), `echo ${day.repeat(9)}`);
});

test("the box has the whole typed line wherever the cursor is in it", async (t) => {
  const replay = await open(t, "z33_wraphome");
  await replay.playThrough("\x01");
  assert.equal(cursorRow(replay.terminal), 0);
  assert.deepEqual(screenText(replay.terminal).slice(0, 2), ["rig@rig proj % echo one two three four f", "ive six seven"]);
  assert.equal(readActiveShellInputLine(replay.sessionId), "echo one two three four five six seven");
  await replay.playThrough("x");
  assert.equal(readActiveShellInputLine(replay.sessionId), "xecho one two three four five six seven");
});

test("while bash searches its history the box shows the search, not a piece of it", async (t) => {
  const replay = await open(t, "b19_search");
  await replay.playThrough("al");
  const shown = "(reverse-i-search)`al': echo alpha";
  assert.equal(rowText(replay.terminal, cursorRow(replay.terminal)), shown);
  assert.equal(readActiveShellInputLine(replay.sessionId), shown);
  // The prompt is gone from its row: the row itself stays on screen.
  assert.deepEqual(replacedRows(replay.sessionId).filter(([kind]) => kind === "live"), []);
  await replay.play();
  assert.deepEqual(seenBlocks(replay.sessionId).at(-1), ran("echo alpha", [4, 4], 0));
});

test("a prompt whose end was read from the cursor is replaced only where the app says what the user types", async (t) => {
  // Without that report the cursor may have moved because something was
  // typed: where the line starts is a guess, and the box cannot show it.
  const replay = await openMarkedReplay(outrunning(SHELL_RECORDINGS.z02_wrapped), `shell-${++sessions}`, {
    reportsInput: false,
  });
  t.after(() => replay.close());
  await replay.play(1);
  assert.equal((debugBlockState(replay.sessionId).live as Record<string, unknown>).bQuality, "sampled");
  assert.deepEqual(replacedRows(replay.sessionId), []);
  await replay.playThrough(LONG);
  assert.notEqual(readActiveShellInputLine(replay.sessionId), LONG);
  assert.deepEqual(replacedRows(replay.sessionId), []);
});

test("while a command runs nothing is drawn below its own header", async (t) => {
  const replay = await open(t, "z04_multiline");
  // Everything up to the Enter that runs the loop, then that Enter's bytes
  // up to what the hook writes when the command has ended (it resets the
  // terminal's modes, then sends the end mark).
  await replay.playThrough("done");
  const [, received] = SHELL_RECORDINGS.z04_multiline.steps[SHELL_RECORDINGS.z04_multiline.steps.length - replay.left()];
  const end = received.lastIndexOf("\x1b[0m\x1b[?25h", received.indexOf("\x1b]133;D"));
  assert.ok(end > 0);
  await replay.feed(received.slice(0, end));

  assert.equal(sessionHasRunningCommand(replay.sessionId), true);
  assert.deepEqual(screenText(replay.terminal).slice(0, 6), [
    "rig@rig proj % for i in 1 2 3; do",
    "for> echo $i",
    "for> done",
    "1",
    "2",
    "3",
  ]);
  // The header on the three typed rows, its rail beside them, and nothing
  // else: no live prompt, nothing on the output rows.
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 2]]);
  assert.deepEqual(statusRails(replay.sessionId), [["running", 0, 2]]);
});

test("the row the cursor is on belongs to the live prompt only", async (t) => {
  for (const name of Object.keys(EXPECTED)) {
    const replay = await open(t, name);
    while (replay.left() > 0) {
      await replay.play(1);
      const cursor = cursorRow(replay.terminal);
      for (const [what, first, last] of replacedRows(replay.sessionId)) {
        if (what === "live") continue;
        assert.ok(cursor < first || cursor > last, `${name}: a ${what} over rows ${first}-${last} hides the cursor row ${cursor}`);
      }
      for (const [, first, last] of statusRails(replay.sessionId)) {
        if (sessionHasRunningCommand(replay.sessionId)) continue;
        assert.ok(cursor < first || cursor > last, `${name}: a rail on rows ${first}-${last} runs along the cursor row ${cursor}`);
      }
    }
  }
});

test("a line that was typed and left has a rail of its own, a prompt that was left empty has none", async (t) => {
  // Without the rail no key would reach what can be done with the line.
  for (const [name, rails] of [
    ["z09_empty_ctrlc", [["none", 1, 1], ["ok", 2, 3]]],
    ["z06_histverify", [["ok", 0, 1], ["none", 2, 2], ["ok", 3, 4], ["ok", 5, 6]]],
  ] as const) {
    const replay = await open(t, name);
    await replay.play();
    assert.deepEqual(statusRails(replay.sessionId), rails, name);
  }
});

test("Ctrl+L: the prompt is found again where it was redrawn, and cleared rows lose their header", async (t) => {
  const replay = await open(t, "z14_ctrl_l");
  await replay.playThrough("\x0c");
  assert.deepEqual(screenText(replay.terminal).slice(0, 2), ["rig@rig proj % echo par", ""]);
  // `echo before` ran on row 0. That row now holds the live prompt.
  assert.deepEqual(replacedRows(replay.sessionId), [["live", 0, 0]]);
  assert.deepEqual(statusRails(replay.sessionId), []);
  assert.equal(readActiveShellInputLine(replay.sessionId), "echo par");
});

// Rows a program or the shell itself printed, by how they begin: at no moment
// of these sessions may an element stand in their place.
const READABLE: Record<string, string[]> = {
  // zsh asks before it runs the line, below the row that was typed.
  z20_correct: ["zsh: correct 'gti' to 'git' [nyae]?"],
  // The window is made wider while a prompt that took two rows is open: the
  // prompt takes one row now, right below the same output.
  z25_widen: ["first line", "last line"],
  // A job in the background prints at the prompt, before a command is typed
  // there (bash) and in the middle of one (zsh).
  b14_background: ["rig@box:~/proj$ copied one", "copied two", "[1]+  Done"],
  z29_background: ["rig@rig proj % trcopied one", "copied two"],
  z34_printed: ["rig@rig proj % copied one", "copied two", "[1]  + done"],
  // What the shell left out of its report.
  b12_heredoc: ["> body", "> EOF"],
  b16_space: ["rig@box:~/proj$  echo a; echo b", "rig@box:~/proj$  echo a | cat"],
  // What the shell prints between the start of its prompt and the prompt.
  z30_mail: ["You have mail in the box"],
  b17_notices: ["direnv: loading ~/proj/src/.envrc", "[1]+  Done", "(wd now: ~/proj/src)"],
  b18_clockjobs: ["[1]   Done", "[2]+  Done"],
};

for (const [name, printed] of Object.entries(READABLE)) {
  test(`${name}: what was printed stays readable from the first key to the last`, async (t) => {
    const replay = await open(t, name);
    const shown = new Set<string>();
    while (replay.left() > 0) {
      await replay.play(1);
      const replaced = replacedRows(replay.sessionId);
      for (let row = 0; row < replay.terminal.buffer.normal.length; row++) {
        const text = rowText(replay.terminal, row);
        const start = printed.find((begin) => text.startsWith(begin));
        if (start === undefined) continue;
        shown.add(start);
        const over = replaced.find(([, first, last]) => first <= row && row <= last);
        assert.equal(over, undefined, `row ${row}, ${JSON.stringify(text)}, is replaced`);
      }
    }
    // Every one of them was on screen, so the check above is not empty.
    assert.deepEqual([...shown].sort(), [...printed].sort());
  });
}

test("a prompt whose own text changes while a line is typed at it is still the live prompt", async (t) => {
  // zsh in vi mode with the mode on the prompt's first row: Escape draws the
  // prompt again, in place, with another word in it.
  const replay = await open(t, "z26_vimode");
  await replay.playThrough("\x1b");
  assert.deepEqual(screenText(replay.terminal).slice(4, 6), ["[NORMAL] proj", "% echo x"]);
  assert.deepEqual(replacedRows(replay.sessionId).at(-1), ["live", 4, 5]);
  assert.equal(readActiveShellInputLine(replay.sessionId), "echo x");
  await replay.play();
  assert.deepEqual(seenBlocks(replay.sessionId).at(-1), ran("echo xy", [4, 5], 0));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 1], ["header", 4, 5], ["live", 7, 8]]);
});

test("a command run again shows the status of that run, on that run's rows", async (t) => {
  const replay = await open(t, "z21_rerun");
  // A scrollback too short to keep the first run.
  replay.terminal.options.scrollback = 10;
  await replay.playThrough("\r");
  await replay.playThrough("\r");
  await replay.playThrough("\r");
  await replay.playThrough("\r");
  // The second `ls nosuch`; it succeeds. The first one failed and its rows
  // are gone.
  await replay.playThrough("\r");
  const rows = screenText(replay.terminal);
  const top = replay.terminal.buffer.active.viewportY;
  const second = top + rows.indexOf("rig@rig proj % ls nosuch");
  assert.ok(second >= top, "the second run is on screen");

  const blocks = getBlockChromeSnapshot(replay.sessionId)?.blocks ?? [];
  const runs = blocks.filter((b) => b.commandText === "ls nosuch");
  assert.deepEqual(runs.map((b) => [b.status, b.promptLine >= 0]), [["failed", false], ["ok", true]]);
  assert.deepEqual(
    replacedRows(replay.sessionId).filter(([, first]) => first === second),
    [["header", second, second]],
  );
  assert.deepEqual(
    statusRails(replay.sessionId).filter(([, first]) => first === second),
    [["ok", second, second + 1]],
  );
});

test("rows typed in a shell that sends no marks are never replaced", async (t) => {
  const replay = await open(t, "z21_rerun");
  const notReplaced = new Set<string>();
  while (replay.left() > 0) {
    await replay.play(1);
    const covered = new Set<number>();
    for (const [, first, last] of replacedRows(replay.sessionId)) {
      for (let row = first; row <= last; row++) covered.add(row);
    }
    const top = replay.terminal.buffer.active.viewportY;
    screenText(replay.terminal).forEach((text, i) => {
      if (!text.startsWith("root@web1:~# ")) return;
      assert.ok(!covered.has(top + i), `${JSON.stringify(text)} is replaced`);
      notReplaced.add(text);
    });
  }
  // The nested shell's rows were on screen, so the check above is not empty.
  // The outer shell also ran `ls`, on a row that is above the screen by now.
  assert.deepEqual([...notReplaced].sort(), ["root@web1:~# exit", "root@web1:~# ls"]);
  const nested = getBlockChromeSnapshot(replay.sessionId)?.blocks.find((b) => b.commandText === NESTED_SHELL);
  assert.equal(nested?.status, "ok");
});

test("`clear` leaves no header behind", async (t) => {
  const replay = await open(t, "z23_clear");
  await replay.play();
  assert.deepEqual(screenText(replay.terminal).slice(0, 2), ["rig@rig proj % echo tw", ""]);
  assert.deepEqual(replacedRows(replay.sessionId), [["live", 0, 0]]);
  assert.deepEqual(statusRails(replay.sessionId), []);
  assert.equal(readActiveShellInputLine(replay.sessionId), "echo tw");
});

test("the terminal's own clear keeps the live prompt", async (t) => {
  const replay = await open(t, "z24_failed_then_ok");
  await replay.play();
  // What the prompt box's /clear does. No byte follows it.
  replay.terminal.clear();
  assert.deepEqual(screenText(replay.terminal).slice(0, 2), ["rig@rig proj %", ""]);
  assert.deepEqual(replacedRows(replay.sessionId), [["live", 0, 0]]);
  assert.equal(readActiveShellInputLine(replay.sessionId), "");
});

test("after the terminal's own clear a line that reads like the prompt is not taken for it", async (t) => {
  const replay = await openMarkedReplay(PASTED_LINES, `shell-${++sessions}`);
  t.after(() => replay.close());
  await replay.play();
  const { terminal } = replay;
  const second = "rig@rig proj % echo two";
  // Two lines were pasted; the second one begins as the prompt does.
  assert.deepEqual(screenText(terminal).slice(2, 4), ["rig@rig proj % echo one", second]);
  assert.equal(cursorRow(terminal), 3);

  // Only the cursor's row is left. The prompt was on the row above it.
  terminal.clear();
  assert.deepEqual(screenText(terminal).slice(0, 2), [second, ""]);
  assert.deepEqual(replacedRows(replay.sessionId), []);
  // The next prompt is drawn again where the shell says it is.
  await replay.feed(`\r\n\x1b]133;C;cmdline_url=echo one%0Aecho two;k=${RECORDING_KEY}\x07one\r\ntwo\r\n`);
  await replay.feed(`\x1b]133;D;0;k=${RECORDING_KEY}\x07\x1b]133;A;v=2;sh=zsh;k=${RECORDING_KEY}\x07`);
  await replay.feed(`rig@rig proj % \x1b]133;B;k=${RECORDING_KEY}\x07`);
  assert.deepEqual(replacedRows(replay.sessionId), [["live", 3, 3]]);
});

test("a screen that is drawn anew as it was keeps the live prompt, and no other row becomes it", async (t) => {
  const replay = await open(t, "z13_twoline");
  await replay.play();
  const { terminal } = replay;
  const cursor = cursorRow(terminal);
  assert.deepEqual(replacedRows(replay.sessionId).at(-1), ["live", cursor - 1, cursor]);
  // tmux does this: it erases the screen and prints its rows. The shell is
  // not asked, so it marks nothing again.
  const rows = screenText(terminal).slice(0, cursor + 1);
  const anew = (lines: string[]) => replay.feed(`\x1b[H\x1b[2J${lines.join("\r\n")} `);
  await anew(rows);
  assert.deepEqual(screenText(terminal).slice(0, cursor + 1), rows);
  assert.deepEqual(replacedRows(replay.sessionId), [["live", cursor - 1, cursor]]);

  // Drawn anew with another row below the prompt: the prompt is not where it
  // was, and the row that reads like it one row higher is left alone.
  await anew([...rows, "a menu"]);
  assert.deepEqual(replacedRows(replay.sessionId), []);
});

/** What tmux does to the end-of-prompt mark: it reaches the terminal before
 * the prompt text it belongs to. */
function outrunning(recording: MarkedRecording): MarkedRecording {
  const early = (stream: string): string =>
    stream.replace(/(\r\x1b\[0m\x1b\[27m\x1b\[24m\x1b\[Jrig@rig \w+ % )(\x1b\]133;B[^\x07]*\x07)/g, "$2$1");
  const moved = {
    ...recording,
    steps: recording.steps.map(([keys, received, to]) => [keys, early(received), to] as RecordedStep),
  };
  assert.notDeepEqual(moved.steps[0], recording.steps[0]);
  return moved;
}

test("the end of a prompt that arrives before the prompt text is read from where the cursor comes to rest", async (t) => {
  const replay = await openMarkedReplay(outrunning(SHELL_RECORDINGS.z01_tabdir), `shell-${++sessions}`);
  t.after(() => replay.close());

  await replay.play(1);
  assert.deepEqual((debugBlockState(replay.sessionId).live as Record<string, unknown>).bQuality, "sampled");
  await replay.playThrough("\t");
  assert.equal(readActiveShellInputLine(replay.sessionId), "cd src/");
  await replay.play();
  assert.deepEqual(seenBlocks(replay.sessionId), EXPECTED.z01_tabdir.blocks);
  assert.deepEqual(replacedRows(replay.sessionId), EXPECTED.z01_tabdir.replaced);
});

test("a line typed ahead is never read as the end of a prompt whose mark arrived early", async (t) => {
  // The cursor comes to rest behind what was typed while the command ran.
  const replay = await openMarkedReplay(outrunning(SHELL_RECORDINGS.z36_ahead), `shell-${++sessions}`);
  t.after(() => replay.close());
  await replay.playThrough(" ls");
  await replay.play(1);
  assert.match(rowText(replay.terminal, cursorRow(replay.terminal)), /^rig@rig proj %  ls /);
  // The box cannot say what is on the row: the row stays.
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0]]);
  assert.match(readActiveShellInputLine(replay.sessionId) ?? "", /\bls\b/);
  await replay.play();
  assert.deepEqual(seenBlocks(replay.sessionId), [
    ran("sleep 0.8", [0, 0], 0),
    ran(" ls -p", [2, 2], 0),
    ran("true", [4, 4], 0),
  ]);
  // Nothing was typed ahead of the prompts after it.
  assert.deepEqual(replacedRows(replay.sessionId).at(-1), ["live", 5, 5]);
});

test("Re-run inserts a command only where the shell is at a prompt and would not take a line break as Enter", async (t) => {
  const inserted: string[] = [];
  const run = async (name: string, paste: boolean | null) => {
    const replay = await open(t, name, {
      amend: (event) =>
        event.integration ? { ...event, integration: { ...event.integration, bracketed_paste: paste } } : event,
    });
    setBlockRerunHandler(replay.sessionId, (command) => inserted.push(command));
    await replay.play();
    return replay;
  };
  const idOf = (sessionId: string, label: string): string => {
    const block = getBlockChromeSnapshot(sessionId)?.blocks.find((b) => b.commandText === label);
    assert.ok(block, `a block labelled ${JSON.stringify(label)}`);
    return block.id;
  };
  const LOOP = "for i in 1 2 3; do\necho $i\ndone";

  // The recorded hooks do not say whether bracketed paste is on.
  const unknown = await run("z04_multiline", null);
  assert.equal(rerunBlock(unknown.sessionId, idOf(unknown.sessionId, "ls")), true);
  assert.equal(rerunBlock(unknown.sessionId, idOf(unknown.sessionId, LOOP)), false);
  assert.deepEqual(inserted, ["ls"]);
  assert.equal(lastBlockCommand(unknown.sessionId), "ls");

  const off = await run("z04_multiline", false);
  assert.equal(rerunBlock(off.sessionId, idOf(off.sessionId, LOOP)), false);

  const on = await run("z04_multiline", true);
  assert.equal(rerunBlock(on.sessionId, idOf(on.sessionId, LOOP)), true);
  assert.deepEqual(inserted, ["ls", LOOP]);

  // A partial report is never inserted.
  const partial = await run("b12_heredoc", true);
  assert.equal(rerunBlock(partial.sessionId, idOf(partial.sessionId, "cat <<EOF")), false);
  // Nor is anything while a command runs.
  const busy = await open(t, "z24_failed_then_ok");
  setBlockRerunHandler(busy.sessionId, (command) => inserted.push(command));
  await busy.playThrough("\r");
  const id = idOf(busy.sessionId, "false");
  assert.equal(rerunBlock(busy.sessionId, id), true);
  await busy.feed(`\x1b]133;C;cmdline_url=sleep 9;k=${RECORDING_KEY}\x07`);
  assert.equal(rerunBlock(busy.sessionId, id), false);
  assert.equal(lastBlockCommand(busy.sessionId), undefined);
  assert.deepEqual(inserted, ["ls", LOOP, "false"]);
});

test("while a shell on another machine runs the commands before it keep their headers", async (t) => {
  for (const line of ["ssh web1", "sudo -E /usr/bin/mosh web1", "ssh -p 2222 deploy@web1"]) {
    const replay = await open(t, "z24_failed_then_ok");
    await replay.play();
    const cursor = cursorRow(replay.terminal);
    const before = replacedRows(replay.sessionId).slice(0, -1);
    assert.equal(before.length, 3);
    await replay.feed(`${line}\r\n\x1b]133;C;cmdline_url=${encodeURIComponent(line)};k=${RECORDING_KEY}\x07`);
    await replay.feed("Last login: Mon\r\nroot@web1:~# ");

    // Its own header stands on the row it was typed on; what the other
    // machine shows is readable.
    assert.deepEqual(replacedRows(replay.sessionId), [...before, ["header", cursor, cursor]], line);
    assert.deepEqual(statusRails(replay.sessionId).at(-1), ["running", cursor, cursor], line);
    // The keys are that shell's.
    assert.equal(sessionWantsRawInput(replay.sessionId), true, line);

    // A full-screen program over there takes the whole screen.
    await replay.feed("\x1b[?1049h\x1b[H~ notes.txt");
    assert.deepEqual(replacedRows(replay.sessionId), [], line);
    assert.equal(sessionWantsRawInput(replay.sessionId), true, line);
    await replay.feed("\x1b[?1049l");
    assert.equal(replacedRows(replay.sessionId).length, 4, line);
  }
  // A full-screen program here hides them all, and reads every key too.
  const replay = await open(t, "z24_failed_then_ok");
  await replay.play();
  assert.equal(sessionWantsRawInput(replay.sessionId), false);
  await replay.feed(`vim x\r\n\x1b]133;C;cmdline_url=vim x;k=${RECORDING_KEY}\x07`);
  assert.deepEqual(replacedRows(replay.sessionId), []);
  assert.equal(sessionWantsRawInput(replay.sessionId), true);
  // So does nothing else that merely runs.
  const plain = await open(t, "z24_failed_then_ok");
  await plain.play();
  await plain.feed(`sleep 9\r\n\x1b]133;C;cmdline_url=sleep 9;k=${RECORDING_KEY}\x07`);
  assert.equal(sessionWantsRawInput(plain.sessionId), false);
});

test("what the app knew of a pane before its first mark is replaced by that mark", async (t) => {
  const replay = await open(t, "z24_failed_then_ok");
  // Nothing is known yet.
  assert.deepEqual(paneBusy(replay.sessionId), { state: "unknown" });
  assert.equal(sessionHasRunningCommand(replay.sessionId), false);

  // The app attached to a pane in which vim runs.
  seedPromptState(replay.sessionId, { state: "running", command: "vim notes.txt" });
  assert.equal(sessionHasRunningCommand(replay.sessionId), true);
  assert.equal(sessionScreenApp(replay.sessionId), true);
  assert.deepEqual(paneBusy(replay.sessionId), { state: "running", command: "vim notes.txt" });
  // No block is drawn for it.
  assert.deepEqual(seenBlocks(replay.sessionId), []);
  assert.deepEqual(replacedRows(replay.sessionId), []);

  seedPromptState(replay.sessionId, { state: "prompt" });
  assert.deepEqual(paneBusy(replay.sessionId), { state: "idle" });
  assert.equal(sessionHasRunningCommand(replay.sessionId), false);

  // The shell speaks: from here on only its marks count.
  seedPromptState(replay.sessionId, { state: "tui" });
  await replay.play(1);
  assert.deepEqual(paneBusy(replay.sessionId), { state: "idle" });
  assert.equal(sessionScreenApp(replay.sessionId), false);
  seedPromptState(replay.sessionId, { state: "running", command: "vim notes.txt" });
  assert.deepEqual(paneBusy(replay.sessionId), { state: "idle" });

  // A running command is named only by what the shell itself reported.
  await replay.playThrough("\r");
  await replay.feed(`\r\n\x1b]133;C;cmdline_url=sleep 9;k=${RECORDING_KEY}\x07`);
  assert.deepEqual(paneBusy(replay.sessionId), { state: "running", command: "sleep 9" });
});

test("in a session that cannot prove its marks a running command is not named", async (t) => {
  const replay = await open(t, "z24_failed_then_ok", { key: null });
  await replay.play(1);
  // The box submitted a line; a later edit of the same submission replaces it.
  noteSubmittedCommand(replay.sessionId, "ls");
  noteSubmittedCommand(replay.sessionId, "vim notes.txt", { replaceLast: true });
  await replay.feed("vim notes.txt\r\n\x1b]133;C\x07");
  assert.equal(sessionHasRunningCommand(replay.sessionId), true);
  // Known well enough to tell that a full-screen program runs, said to no one.
  assert.equal(sessionRunsScreenCommand(replay.sessionId), true);
  assert.deepEqual(paneBusy(replay.sessionId), { state: "tui" });
});
