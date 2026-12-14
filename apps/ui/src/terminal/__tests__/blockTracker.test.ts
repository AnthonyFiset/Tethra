// Rules the block tracker keeps in every session, whatever its shell can
// prove: what is forgotten, what leaves no block, how long one is remembered,
// and what a lost mark may not turn into (../blocks.ts).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { setTerminalBlocksUi } from "../../lib/prefs";
import {
  debugBlockState,
  getBlockChromeSnapshot,
  getBlockChromeView,
  getBlockText,
  lastBlockCommand,
  noteUserInput,
  readActiveShellInputLine,
  rerunBlock,
  queueBlockPhase,
  sessionScreenApp,
  setBlockRerunHandler,
  shellWasLeft,
} from "../blocks";
import { chromeViewOf, headerMeta, planChrome } from "../blockModel";
import { deliverPlace, markAgentLaunched } from "../registry";
import { forgetPlace, setSessionHome } from "../sessionPlace";
import { outputs, replacedRows, rowText, seenBlocks, statusRails } from "./blockInspect";
import { RECORDING_KEY } from "./blockRecordingsShell";
import { openMarkedReplay, type MarkedReplay } from "./blockReplay";

let sessions = 0;

/** A session with nothing in it yet; `key: null` is one that cannot prove its marks. */
async function open(t: TestContext, key: string | null): Promise<MarkedReplay> {
  const replay = await openMarkedReplay(
    { shell: "zsh", cols: 80, rows: 24, key: RECORDING_KEY, steps: [] },
    `tracker-${++sessions}`,
    { key },
  );
  t.after(() => replay.close());
  return replay;
}

const mark = (body: string, key: string | null): string =>
  `\x1b]133;${body}${key ? `;k=${key}` : ""}\x07`;

/** A prompt, as the hooks announce it: the keyed ones say which hook drew it
 * and mark its end after its text, the first ones mark both ends before it. */
const prompt = (key: string | null): string =>
  key
    ? mark("A;v=2;sh=zsh", key) + "$ " + mark("B", key)
    : mark("A", key) + mark("B", key) + "$ ";

/** The start of a command typed at the prompt. */
const started = (key: string | null, command: string): string =>
  `${command}\r\n` + mark(key ? `C;cmdline_url=${encodeURIComponent(command)}` : "C", key);

/** A whole command: typed, run, ended, and the prompt after it. */
const ran = (key: string | null, command: string, output: string, exit: number): string =>
  started(key, command) + output + mark(`D;${exit}`, key) + prompt(key);

/** `clear`: home, erase the screen, erase the scrollback. */
const CLEAR = "\x1b[H\x1b[2J\x1b[3J";

const commands = (sessionId: string) =>
  (getBlockChromeSnapshot(sessionId)?.blocks ?? []).filter((b) => b.entry === "command");

for (const [line, left] of [
  ["exit", true],
  ["exit 3", true],
  ["logout", true],
  ["exit; echo no", false],
  ["source deploy.sh", false],
  ["exec bash", false],
] as const) {
  test(`a shell that ended with ${line}: ${left ? "the user left it" : "something in it ended it"}`, async (t) => {
    const replay = await open(t, RECORDING_KEY);
    await replay.feed(prompt(RECORDING_KEY));
    await replay.feed(ran(RECORDING_KEY, "false", "", 1));
    assert.equal(shellWasLeft(replay.sessionId), true, "Ctrl-D at the prompt");
    await replay.feed(started(RECORDING_KEY, line));
    assert.equal(shellWasLeft(replay.sessionId), left);
  });
}

test("a directory is shown with ~ in the home of the session's own account, and in no other", async (t) => {
  const replay = await open(t, RECORDING_KEY);
  t.after(() => forgetPlace(replay.sessionId));
  setSessionHome(replay.sessionId, ["/home/rig"]);
  for (const [path, shown] of [
    ["/home/rig/proj", "~/proj"],
    ["/home/other/proj", "/home/other/proj"],
  ] as const) {
    deliverPlace(replay.sessionId, { kind: "cwd", host: "rig", path, verified: true });
    await replay.feed(prompt(RECORDING_KEY));
    await replay.feed(ran(RECORDING_KEY, "true", "", 0));
    const { meta } = commands(replay.sessionId).at(-1)!;
    assert.deepEqual([meta.cwd, meta.shownCwd], [path, shown]);
    assert.equal(headerMeta(commands(replay.sessionId).at(-1)!, 0).cwd, shown);
  }
});

test("a mark that waits for the terminal says why a shell ended before it is applied", async (t) => {
  const replay = await open(t, RECORDING_KEY);
  assert.equal(shellWasLeft(replay.sessionId), false, "no prompt was seen");
  await replay.feed(prompt(RECORDING_KEY));
  const typed = (text: string): void =>
    queueBlockPhase(replay.sessionId, "outputStart", null, {
      command: { text, truncated: false, partial: false, late: false },
    });
  typed("source deploy.sh");
  assert.equal(shellWasLeft(replay.sessionId), false);
  typed("exit");
  assert.equal(shellWasLeft(replay.sessionId), true);
});

for (const [kind, key] of [
  ["that cannot prove its marks", null],
  ["with keyed marks", RECORDING_KEY],
] as const) {
  test(`erasing the scrollback forgets every finished block (session ${kind})`, async (t) => {
    const replay = await open(t, key);
    await replay.feed(prompt(key));
    await replay.feed(ran(key, "false", "", 1));
    await replay.feed(ran(key, "echo hi", "hi\r\n", 0));
    assert.deepEqual(seenBlocks(replay.sessionId).map((b) => b.exit), [1, 0]);
    assert.equal(statusRails(replay.sessionId).length, 2);

    await replay.feed(CLEAR);
    assert.deepEqual(seenBlocks(replay.sessionId), []);
    assert.deepEqual(statusRails(replay.sessionId), []);
    assert.equal(lastBlockCommand(replay.sessionId), undefined);

    // The shell is still at its prompt: the next command is a block again.
    await replay.feed(prompt(key));
    await replay.feed(ran(key, "true", "", 0));
    assert.deepEqual(seenBlocks(replay.sessionId).map((b) => b.exit), [0]);
  });

  test(`a command whose end was never reported is over, with a status nobody knows (session ${kind})`, async (t) => {
    const replay = await open(t, key);
    await replay.feed(prompt(key));
    // The end mark was lost: the next thing the shell says is a prompt.
    await replay.feed(started(key, "sleep 9") + prompt(key));
    // Here it is cut short by the start of another command, which ends as usual.
    await replay.feed(started(key, "true") + started(key, "false") + mark("D;1", key) + prompt(key));
    assert.deepEqual(
      commands(replay.sessionId).map((b) => [b.status, b.exitCode, b.running]),
      [
        ["unknown", null, false],
        ["unknown", null, false],
        ["failed", 1, false],
      ],
    );
  });
}

test("a command whose row a newer prompt has taken has no rows left", async (t) => {
  for (const key of [null, RECORDING_KEY]) {
    const replay = await open(t, key);
    const id = replay.sessionId;
    const rows = () => seenBlocks(id).map((b) => [b.exit, b.rows]);
    await replay.feed(prompt(key) + ran(key, "false", "", 1));
    assert.deepEqual(rows(), [[1, [0, 0]]]);
    // `clear` inside tmux: the rows below go, the first one is erased in place.
    const cleared = "\x1b[2;1H\x1b[J\x1b[H\x1b[K";
    await replay.feed(started(key, "clear") + cleared + mark("D;0", key) + prompt(key));
    assert.deepEqual(rows(), [[1, null], [0, null]]);
    await replay.feed(ran(key, "false", "", 1));
    assert.deepEqual(rows(), [[1, null], [0, null], [1, [0, 0]]]);
    assert.deepEqual(statusRails(id), [["failed", 0, 0]]);
    assert.equal(commands(id).length, 3);
  }
});

test("the script that starts a project's agent leaves no block and hands the screen back when it ends", async (t) => {
  const replay = await open(t, null);
  const id = replay.sessionId;
  await replay.feed(prompt(null));
  // The app starts the agent by typing a script into this shell.
  markAgentLaunched(id);
  assert.equal(sessionScreenApp(id), true);
  // An earlier line of the script starts and ends like any command.
  await replay.feed(ran(null, "export PATH=/opt/bin:$PATH", "", 0));
  assert.equal(seenBlocks(id).length, 1);
  // The compound that wipes the screen and runs the agent until it exits.
  await replay.feed(started(null, "if cd proj; then clear; agent; fi") + CLEAR + "agent is working\r\n");
  // The wipe took the earlier line's block with it; the compound is running.
  assert.deepEqual(commands(id).map((b) => b.status), ["running"]);
  assert.equal(sessionScreenApp(id), true);

  await replay.feed(mark("D;0", null) + prompt(null));
  assert.deepEqual(seenBlocks(id), []);
  assert.deepEqual(statusRails(id), []);
  assert.equal(sessionScreenApp(id), false);

  // From here on the shell is the user's: a command is a block as usual.
  await replay.feed(ran(null, "ls", "a\r\n", 0));
  assert.deepEqual(seenBlocks(id).map((b) => [b.entry, b.exit]), [["command", 0]]);
});

const KEY = RECORDING_KEY;
const NUMBERED = /^\$ echo (\d+)$/;

/** The commands whose typed line is in the terminal, and the rows of those. */
function typedRows(replay: MarkedReplay): Map<string, number> {
  const found = new Map<string, number>();
  for (let row = 0; row < replay.terminal.buffer.normal.length; row++) {
    const text = rowText(replay.terminal, row);
    if (NUMBERED.test(text)) found.set(text.slice(2), row);
  }
  return found;
}

/** Runs `echo <from>` up to `echo <to - 1>`, each with two lines of output. */
async function runNumbered(replay: MarkedReplay, from: number, to: number): Promise<void> {
  for (let i = from; i < to; i += 100) {
    let all = "";
    for (let n = i; n < Math.min(i + 100, to); n++) all += ran(KEY, `echo ${n}`, `${n}\r\n-\r\n`, 0);
    await replay.feed(all);
  }
}

/** Every header on `replay`'s rows, at every place it can be scrolled to. */
function headersAnywhere(replay: MarkedReplay): Map<string, number> {
  const { terminal, sessionId } = replay;
  const found: Array<[string, number]> = [];
  const at = chromeViewOf(terminal, false);
  const tops = [at.screenStart];
  for (let top = 0; top < at.screenStart; top += terminal.rows) tops.push(top);
  for (const top of tops) {
    const last = top + terminal.rows - 1;
    const view = { ...at, viewportStart: top, viewportEnd: last };
    const blocks = getBlockChromeView(sessionId, top, last);
    assert.ok(blocks);
    for (const { blockId, cover } of planChrome(view, blocks)) {
      const block = blocks.blocks.find((b) => b.id === blockId);
      if (cover?.kind === "header" && block) found.push([block.commandText, cover.firstRow]);
    }
  }
  return new Map(found.sort((one, other) => one[1] - other[1]));
}

test("a command keeps its header as long as its row is there, however many there are", async (t) => {
  const replay = await open(t, KEY);
  const { terminal, sessionId } = replay;
  terminal.options.scrollback = 10_000;
  await replay.feed(prompt(KEY));
  await runNumbered(replay, 0, 2000);
  assert.equal(typedRows(replay).size, 2000);
  assert.deepEqual(headersAnywhere(replay), typedRows(replay));
  // One marker follows all rows above the screen. Three for each command made
  // every line that a full scrollback drops cost 6,000 steps.
  assert.ok(terminal.markers.length < 60, `${terminal.markers.length} markers`);
  // What is drawn is told from the few blocks that are on the screen.
  for (const top of [0, 3000, terminal.buffer.active.baseY]) {
    const drawn = getBlockChromeView(sessionId, top, top + terminal.rows - 1)?.blocks.length ?? 0;
    assert.ok(drawn > 5 && drawn < 16, `${drawn} blocks for the rows from ${top}`);
  }

  // The scrollback is full and drops its first rows, and with them the headers
  // that stood there. No other one goes.
  await runNumbered(replay, 2000, 3800);
  const typed = typedRows(replay);
  assert.ok(typed.size > 3300 && typed.size < 3800, `${typed.size} of 3,800 are left`);
  assert.deepEqual(headersAnywhere(replay), typed);
  const held = seenBlocks(sessionId).length;
  assert.ok(held - typed.size <= 1, "nothing is kept for rows that are gone");
});

test("what follows the rows forgets those that have left the scrollback", async (t) => {
  const replay = await open(t, KEY);
  replay.terminal.options.scrollback = 100;
  await replay.feed(prompt(KEY));
  await runNumbered(replay, 0, 1000);
  const { followed } = debugBlockState(replay.sessionId) as { followed: number };
  assert.ok(followed < 1000, `${followed} rows are followed in a scrollback of 100`);
});

test("another size of the window leaves every header on its row, in a full scrollback too", async (t) => {
  const replay = await open(t, KEY);
  const { terminal } = replay;
  terminal.options.scrollback = 1000;
  await replay.feed(prompt(KEY));
  const long = "0123456789".repeat(11);
  for (let i = 0; i < 500; i++) await replay.feed(ran(KEY, `echo ${i}`, `${long.slice(i % 90)}\r\n-\r\n`, 0));
  for (const [cols, rows] of [[80, 40], [80, 12], [60, 12], [43, 30], [120, 24], [50, 8], [80, 24]]) {
    terminal.resize(cols, rows);
    const typed = typedRows(replay);
    assert.ok(typed.size > 100, `${typed.size} are left at ${cols} columns`);
    assert.deepEqual(headersAnywhere(replay), typed, `${cols} columns, ${rows} rows`);
  }
  await replay.feed(ran(KEY, "echo 999", "", 0));
  assert.deepEqual(headersAnywhere(replay), typedRows(replay));
});

test("the size may change while a full-screen program runs: the headers behind it stay on their rows", async (t) => {
  for (const sizes of [
    [[50, 24]],
    [[50, 24], [70, 30]],
    [[70, 24], [60, 20], [44, 20], [90, 30], [66, 24]],
  ]) {
    const replay = await open(t, KEY);
    const { terminal, sessionId } = replay;
    // Full at the end, and not full.
    for (const scrollback of [2000, 300]) {
      terminal.options.scrollback = scrollback;
      terminal.resize(80, 24);
      await replay.feed(prompt(KEY));
      const line = "0123456789".repeat(14);
      for (let i = 0; i < 150; i++) {
        await replay.feed(ran(KEY, `echo ${i}`, `${line.slice(0, i % 140)}\r\n-\r\n`, 0));
      }
      // The program's first bytes come together with the end of the line.
      await replay.feed(started(KEY, "vim") + "\x1b[?1049h\x1b[2J\x1b[H~");
      for (const [cols, rows] of sizes) {
        terminal.resize(cols, rows);
        // A frame is asked for, and the program draws.
        getBlockChromeView(sessionId, 0, rows - 1);
        await replay.feed("\x1b[2J\x1b[H~");
      }
      await replay.feed("\x1b[?1049l");
      const at = `${JSON.stringify(sizes)}, scrollback ${scrollback}`;
      const typed = typedRows(replay);
      assert.ok(typed.size > 40, `${at}: ${typed.size} are left`);
      const drawn = headersAnywhere(replay);
      for (const [command, row] of typed) assert.equal(drawn.get(command), row, `${at}: ${command}`);
      await replay.feed(mark("D;0", KEY) + "\x1b[3J\x1b[H\x1b[2J");
    }
  }
});

test("with the blocks turned off few markers are kept, and turned on again they are on their rows", async (t) => {
  const replay = await open(t, KEY);
  setTerminalBlocksUi(false);
  t.after(() => setTerminalBlocksUi(true));
  await replay.feed(prompt(KEY));
  await runNumbered(replay, 0, 200);
  assert.ok(replay.terminal.markers.length < 60, `${replay.terminal.markers.length} markers`);
  setTerminalBlocksUi(true);
  await runNumbered(replay, 200, 202);
  assert.equal(typedRows(replay).size, 202);
  assert.deepEqual(headersAnywhere(replay), typedRows(replay));
});

test("rows that a program deletes take their blocks along, and those above keep their headers", async (t) => {
  const replay = await open(t, KEY);
  await replay.feed(prompt(KEY));
  await runNumbered(replay, 0, 40);
  // Commands go from the top of the screen, and the rest is scrolled away
  // before the next one ends.
  await replay.feed(started(KEY, "echo 999") + "\x1b[H\x1b[8M\x1b[24;1H" + "line\r\n".repeat(60));
  await replay.feed(mark("D;0", KEY) + prompt(KEY));
  await runNumbered(replay, 40, 80);
  const typed = typedRows(replay);
  assert.ok(typed.size < 81 && typed.size > 76, `${typed.size} are left`);
  assert.deepEqual(headersAnywhere(replay), typed);
  assert.ok(replay.terminal.markers.length < 60, `${replay.terminal.markers.length} markers`);
  // Wherever it is scrolled to, the few blocks asked for draw what all would.
  const all = getBlockChromeSnapshot(replay.sessionId);
  const at = chromeViewOf(replay.terminal, false);
  for (let top = 0; top <= at.screenStart; top++) {
    const view = { ...at, viewportStart: top, viewportEnd: top + 23 };
    const some = getBlockChromeView(replay.sessionId, top, top + 23);
    assert.ok(all && some);
    assert.deepEqual(planChrome(view, some), planChrome(view, all), `from row ${top}`);
  }
});

test("rows that a taller window takes back from the scrollback can be erased", async (t) => {
  const replay = await open(t, KEY);
  await replay.feed(prompt(KEY));
  await runNumbered(replay, 0, 40);
  replay.terminal.resize(80, 60);
  assert.equal(typedRows(replay).size, 40);
  assert.deepEqual(headersAnywhere(replay), typedRows(replay));
  // Ctrl+L: the rows on the screen are gone, and so are their blocks.
  await replay.feed("\x1b[H\x1b[2J$ " + mark("B", KEY));
  const left = typedRows(replay);
  assert.ok(left.size > 10 && left.size < 30, `${left.size} are above the screen`);
  assert.deepEqual(headersAnywhere(replay), left);
  const withRows = seenBlocks(replay.sessionId).filter((b) => b.rows);
  assert.equal(withRows.length, left.size);
});

test("prompts left without a command are kept as long as their rows are", async (t) => {
  const replay = await open(t, KEY);
  await replay.feed(prompt(KEY) + ran(KEY, "echo 1", "", 0));
  for (let i = 0; i < 300; i++) await replay.feed("\r\n" + prompt(KEY));
  const after = seenBlocks(replay.sessionId);
  assert.equal(after.filter((b) => b.entry === "promptOnly").length, 300);
  assert.equal(after[0].label, "echo 1");
});

test("what empties the terminal takes the blocks with it, and the next ones start afresh", async (t) => {
  const erased = async (replay: MarkedReplay) => replay.feed(CLEAR + "$ " + mark("B", KEY));
  const reset = async (replay: MarkedReplay) => replay.feed("\x1bc" + "$ " + mark("B", KEY));
  const cleared = async (replay: MarkedReplay) => replay.terminal.clear();
  for (const empty of [erased, reset, cleared]) {
    const replay = await open(t, KEY);
    await replay.feed(prompt(KEY));
    await runNumbered(replay, 0, 100);
    await empty(replay);
    assert.deepEqual(typedRows(replay).size, 0);
    assert.deepEqual(headersAnywhere(replay).size, 0, empty.name);
    assert.deepEqual(seenBlocks(replay.sessionId).filter((b) => b.rows), [], empty.name);
    // Who erases the scrollback wants it forgotten. Otherwise the last command
    // can be run again all the same.
    assert.equal(lastBlockCommand(replay.sessionId), empty === erased ? undefined : "echo 99");
    await runNumbered(replay, 100, 200);
    assert.deepEqual(headersAnywhere(replay), typedRows(replay), empty.name);
    assert.ok(typedRows(replay).size >= 99, empty.name);
    assert.ok(seenBlocks(replay.sessionId).length <= 101, `${empty.name}: what is gone is not kept`);
  }
});

test("a prompt starts where the shell says, however tall the prompts before it were", async (t) => {
  const K = RECORDING_KEY;
  const drawn = (shell: string, lines: string): string =>
    mark(`A;v=2;sh=${shell}`, K) + lines + mark("B", K);
  const enter = "\r\n" + mark("C;cmdline_url=true", K) + mark("D;0", K);
  /** The first row of the prompt, the row of it that is replaced, the last. */
  const live = (id: string) => {
    const block = getBlockChromeSnapshot(id)?.blocks.at(-1);
    const [kind, first, last] = replacedRows(id).at(-1) ?? [];
    return block?.entry === "live" && kind === "live" ? [block.promptLine, first, last] : null;
  };

  for (const shell of ["zsh", "bash"]) {
    const replay = await open(t, K);
    await replay.feed(drawn(shell, "$ "));
    assert.deepEqual(live(replay.sessionId), [0, 0, 0]);
    await replay.feed("true" + enter + drawn(shell, "$ "));
    assert.deepEqual(live(replay.sessionId), [1, 1, 1]);
    // Another theme. A prompt that waits with more above it than the ones before
    // had may have a message there: what there is can be seen, and only the line
    // the command is typed on is replaced. The block starts with all of it.
    await replay.feed("true" + enter + drawn(shell, "\r\n~/proj\r\n$ "));
    assert.deepEqual(live(replay.sessionId), [4, 4, 4]);
    await replay.feed("true" + enter + drawn(shell, "~/proj\r\n$ "));
    assert.deepEqual(live(replay.sessionId), [5, 5, 6], "it stood there the last time");
    await replay.feed("true" + enter + drawn(shell, "$ "));
    assert.deepEqual(live(replay.sessionId), [7, 7, 7]);
    const typed = seenBlocks(replay.sessionId).map((block) => block.rows);
    assert.deepEqual(typed, [[0, 0], [1, 1], [2, 4], [5, 6]]);
    assert.deepEqual(outputs(replay.sessionId), ["", "", "", ""]);
  }

  // More rows than a prompt is believed to take: only its last line is sure.
  const tall = await open(t, K);
  await tall.feed(drawn("zsh", "x\r\n".repeat(9) + "$ "));
  assert.deepEqual(live(tall.sessionId), [9, 9, 9]);
  // Nor does it say how tall the next one is.
  const notices = await open(t, K);
  await notices.feed(drawn("bash", "x\r\n".repeat(9) + "$ "));
  await notices.feed("true" + enter + drawn("bash", "~/proj\r\n$ "));
  assert.deepEqual(live(notices.sessionId), [10, 10, 11]);

  // Drawn again on a cleared screen, in one line this time: what scrolled out
  // above the screen is not a part of it.
  const cleared = await open(t, K);
  await cleared.feed(drawn("zsh", "~/proj\r\n$ ") + "true\r\n" + mark("C;cmdline_url=true", K));
  await cleared.feed("a line\r\n".repeat(40) + mark("D;0", K) + drawn("zsh", "~/proj\r\n$ "));
  const top = cleared.terminal.buffer.normal.baseY;
  assert.ok(top > 0);
  await cleared.feed("\x1b[H\x1b[2J$ " + mark("B", K));
  assert.deepEqual(live(cleared.sessionId), [top, top, top]);
});

test("a prompt that starts with the line end of the output before it starts on the next row", async (t) => {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  const ask = mark("A;v=2;sh=bash", K) + "\r\n~/proj\r\n$ " + mark("B", K);
  await replay.feed(ask + started(K, "printf abc") + "abc" + mark("D;0", K) + ask);
  await replay.feed(ran(K, "false", "", 1) + ask);
  assert.deepEqual(outputs(replay.sessionId), ["abc", ""]);
  assert.deepEqual(statusRails(replay.sessionId), [["ok", 1, 3], ["failed", 4, 5]]);
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 2, 2], ["header", 5, 5], ["live", 7, 8]]);
});

test("a prompt does not start above the end of the command before it, wherever its mark came to stand", async (t) => {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  // The view was opened while a command ran. The mark of the next prompt
  // arrives with the cursor at the top of the screen; the prompt is drawn
  // where the output ended.
  await replay.feed("an older line\r\n" + started(K, "echo hi") + "hi\r\n" + mark("D;0", K));
  await replay.feed("\x1b[H" + mark("A;v=2;sh=zsh", K) + "\x1b[4;1H$ " + mark("B", K));
  assert.deepEqual(replacedRows(replay.sessionId), [["live", 3, 3]]);
});

test("what the shell prints above a prompt is not under the next command's status (session that cannot prove its marks)", async (t) => {
  const replay = await open(t, null);
  const id = replay.sessionId;
  const ask = (above: string) => mark("A", null) + mark("B", null) + above + "~/proj\r\n$ ";
  await replay.feed(ask(""));
  await replay.feed(started(null, "sleep 1 &") + mark("D;0", null) + ask("[1]+  Done   sleep 1\r\n"));
  await replay.feed(started(null, "false") + mark("D;1", null) + ask(""));
  // Both lines of each prompt, and not the line above the second one.
  assert.deepEqual(statusRails(id), [["ok", 0, 1], ["failed", 3, 4]]);
});

test("what the shell prints above a prompt is never a part of the output before it", async (t) => {
  // Enter on an empty line: the last command ended further up.
  const first = await open(t, null);
  await first.feed(prompt(null));
  await first.feed(ran(null, "echo hi", "hi\r\n", 0));
  await first.feed("\r\n" + mark("A", null) + mark("B", null) + "x\r\n".repeat(12) + "$ ");
  await first.feed(ran(null, "false", "", 1));
  assert.deepEqual(outputs(first.sessionId), ["hi", ""]);
  assert.deepEqual(statusRails(first.sessionId), [["ok", 0, 1], ["failed", 15, 15]]);

  // The marks of a version 2 hook come in their place, also in the middle of
  // a line: what follows them is not output.
  const K = RECORDING_KEY;
  const keyed = await open(t, K);
  const ask = mark("A;v=2;sh=bash", K);
  await keyed.feed(ask + "$ " + mark("B", K));
  await keyed.feed(started(K, "printf abc") + "abc" + mark("D;0", K) + ask);
  await keyed.feed("\r\n[1]+  Done   sleep 1\r\n$ " + mark("B", K));
  assert.deepEqual(outputs(keyed.sessionId), ["abc"]);
  assert.deepEqual(replacedRows(keyed.sessionId), [["header", 0, 0], ["live", 3, 3]]);
});

/** `seq 1 40`: the rows that arrive before its end mark, and those behind. */
const burst = (late: number, inLine = 0): [string, string] => {
  const rows = Array.from({ length: 40 }, (_, i) => `row ${i + 1}\r\n`);
  const all = rows.join("");
  const at = rows.slice(0, 40 - late).join("").length + inLine;
  return [all.slice(0, at), all.slice(at)];
};
const ALL_ROWS = Array.from({ length: 40 }, (_, i) => `row ${i + 1}`);

// Inside tmux a mark can arrive before the text that tmux read with it.
for (const [how, late, inLine, kept] of [
  ["more rows than a prompt takes", 24, 0, 40],
  ["the rest of a line and two rows", 3, 4, 40],
  ["whole rows, as few as a prompt takes", 3, 0, 37],
] as const) {
  test(`output that arrives behind its own end is never under the next command's status: ${how}`, async (t) => {
    const [before, behind] = burst(late, inLine);
    // In one piece, and a row or two at a time.
    for (const pieces of [[behind], behind.match(/[^]{1,14}/g) ?? []]) {
      const replay = await open(t, null);
      const id = replay.sessionId;
      await replay.feed(prompt(null));
      await replay.feed(started(null, "seq 1 40") + before);
      await replay.feed(mark("D;0", null) + mark("A", null) + mark("B", null) + pieces[0]);
      for (const piece of pieces.slice(1)) await replay.feed(piece);
      await replay.feed("$ ");
      await replay.feed(started(null, "false") + mark("D;1", null) + prompt(null));
      // It is the rest of the output where it cannot be anything else; a few
      // whole rows can be what the shell prints above a prompt.
      assert.deepEqual(outputs(id), [ALL_ROWS.slice(0, kept).join("\n"), ""]);
      assert.deepEqual(commands(id).map((b) => b.endLine), [kept, 41]);
      assert.deepEqual(statusRails(id), [["ok", 0, kept], ["failed", 41, 41]]);
    }
  });
}

test("a line typed ahead of the prompt does not bring the output before it under its status", async (t) => {
  const replay = await open(t, null);
  const [before, behind] = burst(24);
  await replay.feed(prompt(null) + started(null, "seq 1 40") + before);
  // The prompt and the line come in one piece: the prompt was never seen alone.
  await replay.feed(mark("D;0", null) + mark("A", null) + mark("B", null) + behind + "$ " + started(null, "false"));
  await replay.feed(mark("D;1", null) + prompt(null));
  assert.deepEqual(statusRails(replay.sessionId), [["ok", 0, 40], ["failed", 41, 41]]);
});

// The lines of a paste are echoed right behind the prompt they waited for.
for (const [how, ps] of [["one line", "$ "], ["two lines", "~/proj\r\n$ "]] as const) {
  test(`a command of many lines that was typed ahead begins at its prompt of ${how}`, async (t) => {
    const replay = await open(t, null);
    const id = replay.sessionId;
    replay.terminal.resize(80, 50);
    const ask = mark("A", null) + mark("B", null) + ps;
    const end = mark("D;0", null) + ask;
    await replay.feed(ask);
    // Line by line.
    await replay.feed(started(null, "true") + end + "for i in 1 2; do\r\n> ");
    await replay.feed("echo $i\r\n> ");
    await replay.feed(started(null, "done") + "1\r\n2\r\n");
    // In one piece, and more lines than a prompt takes.
    const lines = "> line\r\n".repeat(12);
    await replay.feed(end + "cat <<E\r\n" + lines + started(null, "> E") + "line\r\n".repeat(12) + end);
    const h = ps.split("\n").length;
    assert.deepEqual(statusRails(id), [["ok", 0, h - 1], ["ok", h, 2 * h + 3], ["ok", 2 * h + 4, 3 * h + 28]]);
    assert.deepEqual(outputs(id), ["", "1\n2", "line\n".repeat(12).trimEnd()]);
  });
}

test("a command of many lines begins at its prompt whose sign is not a known one", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const replay = await open(t, null);
  const id = replay.sessionId;
  replay.terminal.resize(80, 50);
  const ask = mark("A", null) + mark("B", null) + "λ ";
  const end = mark("D;0", null) + ask;
  await replay.feed(ask);
  // Typed ahead, no more lines than a prompt can take.
  const loop = "for i in 1 2; do\r\n> echo $i\r\n" + started(null, "> done") + "1\r\n2\r\n";
  await replay.feed(started(null, "true") + end + loop + end);
  // Pasted when the prompt has been there for a while.
  t.mock.timers.tick(1_000);
  await replay.feed("cat <<E\r\n" + "> line\r\n".repeat(12) + started(null, "> E") + "line\r\n".repeat(12) + end);
  assert.deepEqual(statusRails(id), [["ok", 0, 0], ["ok", 1, 5], ["ok", 6, 31]]);
});

test("an end of prompt that arrives at the start of a row is looked at again", async (t) => {
  const K = RECORDING_KEY;
  const ask = mark("A;v=2;sh=zsh", K);
  const type = (replay: MarkedReplay, text: string): Promise<void> => {
    noteUserInput(replay.sessionId);
    return replay.feed(text);
  };
  const live = (id: string) => replacedRows(id).filter(([what]) => what === "live");

  // It came behind the last rows of a burst and ahead of the prompt.
  for (const [late, inLine, kept] of [[24, 0, 40], [3, 4, 40], [3, 0, 37]]) {
    const [before, behind] = burst(late, inLine);
    const replay = await open(t, K);
    await replay.feed(ask + "$ " + mark("B", K));
    await type(replay, started(K, "seq 1 40") + before);
    await replay.feed(mark("D;0", K) + ask + behind);
    await replay.feed(mark("B", K) + "$ ");
    assert.deepEqual(live(replay.sessionId), [["live", 41, 41]]);
    await type(replay, "false");
    assert.equal(readActiveShellInputLine(replay.sessionId), "false");
    await type(replay, "\r\n" + mark("C;cmdline_url=false", K) + mark("D;1", K) + ask + "$ " + mark("B", K));
    assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 41, 41], ["live", 42, 42]]);
    assert.deepEqual(statusRails(replay.sessionId), [["ok", 0, kept], ["failed", 41, 41]]);
    assert.deepEqual(outputs(replay.sessionId), [ALL_ROWS.slice(0, kept).join("\n"), ""]);
  }

  // A prompt that ends with a line break: the mark stands where it belongs.
  const below = await open(t, K);
  await below.feed(ask + "~/proj\r\n" + mark("B", K));
  await type(below, "ls");
  assert.deepEqual(live(below.sessionId), [["live", 0, 1]]);
  assert.equal(readActiveShellInputLine(below.sessionId), "ls");
  for (const text of ["~/proj", "~/proj *"]) {
    await below.feed(`\x1b[H\x1b[2J${text}\r\n` + mark("B", K) + "ls");
    assert.deepEqual(live(below.sessionId), [["live", 0, 1]]);
    assert.equal(readActiveShellInputLine(below.sessionId), "ls");
  }

  // Typed ahead: nothing tells where the prompt ends and the line starts.
  const ahead = await open(t, K);
  await ahead.feed(ask + "$ " + mark("B", K));
  await type(ahead, started(K, "sleep 1"));
  await type(ahead, "");
  await ahead.feed(mark("D;0", K) + ask + "a notice\r\n");
  await ahead.feed(mark("B", K) + "$ ls");
  assert.deepEqual(live(ahead.sessionId), []);
});

test("where the end of a prompt is announced ahead of it, what is printed at the prompt later is not a part of it", async (t) => {
  const K = RECORDING_KEY;
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const replay = await open(t, K);
  const id = replay.sessionId;
  const ask = mark("A;v=2;sh=zsh", K) + mark("B", K) + "$ ";
  await replay.feed(ask);
  noteUserInput(id);
  await replay.feed(started(K, "( sleep 1; printf 'loading ' ) &") + mark("D;0", K) + ask);
  t.mock.timers.tick(1_000);
  await replay.feed("loading ");
  // The row is replaced by the box, so the box has to show it.
  assert.deepEqual(replacedRows(id).at(-1), ["live", 1, 1]);
  assert.equal(readActiveShellInputLine(id), "loading ");
});

test("where the end of a prompt is announced ahead of it, a prompt drawn again hides nothing of what is typed", async (t) => {
  const K = RECORDING_KEY;
  const end = mark("B", K);
  const ask = mark("A;v=2;sh=zsh", K) + end + "$ ";
  const replay = await open(t, K);
  const id = replay.sessionId;
  const type = (text: string): Promise<void> => {
    noteUserInput(id);
    return replay.feed(text);
  };
  await replay.feed(ask);
  await type(started(K, "true") + mark("D;0", K) + ask);
  await type("echo hi");
  assert.deepEqual(replacedRows(id), [["header", 0, 0], ["live", 1, 1]]);

  // In its place: the mark stands behind the line typed so far.
  await replay.feed(end + "\r\x1b[K$ echo hi");
  assert.deepEqual(replacedRows(id), [["header", 0, 0], ["live", 1, 1]]);
  assert.equal(readActiveShellInputLine(id), "echo hi");
  await type(" you");
  assert.equal(readActiveShellInputLine(id), "echo hi you");

  // On a cleared screen: the mark stands where the prompt was.
  await replay.feed(end + "\x1b[H\x1b[2J$ echo hi you");
  assert.deepEqual(replacedRows(id), [["live", 0, 0]]);
  assert.equal(readActiveShellInputLine(id), "echo hi you");

  // With another text: the row is not the prompt that is known, so it stays.
  await replay.feed(end + "\r\x1b[K[N] $ echo hi you");
  assert.deepEqual(replacedRows(id), []);
  await type("\r\n" + mark("C;cmdline_url=echo%20hi%20you", K) + "hi you\r\n" + mark("D;0", K) + ask);
  assert.deepEqual(replacedRows(id), [["header", 0, 0], ["live", 2, 2]]);

  // Behind output that did not end its line: that row always stays, and the
  // box reads the line from where the prompt ends.
  await type(started(K, "printf abc") + "abc" + mark("D;0", K) + ask);
  await type("ls");
  await replay.feed(end + "\x1b[4G\x1b[K$ ls");
  assert.deepEqual(replacedRows(id), [["header", 0, 0], ["header", 2, 2]]);
  assert.equal(readActiveShellInputLine(id), "ls");
});

test("a command start that arrives on the typed row, or before the line is there, leaves that row to the prompt", async (t) => {
  const K = RECORDING_KEY;
  const ask = mark("A;v=2;sh=zsh", K) + "~/proj\r\n$ " + mark("B", K);
  const start = mark("C;cmdline_url=echo%20hi", K);
  const rest = "hi\r\n" + mark("D;0", K) + ask;
  for (const [how, line] of [
    ["where the shell sends it", "echo hi\r\n" + start + rest],
    ["behind the line", "echo hi" + start + "\r\n" + rest],
    ["in the middle of the line", "ech" + start + "o hi\r\n" + rest],
    ["ahead of the line", start + "echo hi\r\n" + rest],
  ]) {
    const replay = await open(t, K);
    await replay.feed(ask + line);
    assert.equal(commands(replay.sessionId)[0].commandText, "echo hi", how);
    assert.deepEqual(outputs(replay.sessionId), ["hi"], how);
    assert.deepEqual(replacedRows(replay.sessionId), [["header", 1, 1], ["live", 3, 4]], how);
    assert.deepEqual(statusRails(replay.sessionId), [["ok", 0, 2]], how);

    // On the last row of the window there is no row below the line yet.
    const full = await open(t, K);
    await full.feed("x\r\n".repeat(22) + ask + line);
    assert.deepEqual(outputs(full.sessionId), ["hi"], `${how}, on the last row`);
    assert.deepEqual(statusRails(full.sessionId), [["ok", 22, 24]], `${how}, on the last row`);
  }
});

test("a command whose start came ahead of its line takes the line as it is on screen (session that cannot prove its marks)", async (t) => {
  const start = mark("C", null);
  const end = (exit: number) => mark(`D;${exit}`, null) + prompt(null);

  // The line goes on in a second row.
  const narrow = await open(t, null);
  narrow.terminal.resize(20, 24);
  await narrow.feed(prompt(null));
  await narrow.feed(start + "echo one two three four\r\none two three four\r\n" + end(0));
  assert.deepEqual(statusRails(narrow.sessionId), [["ok", 0, 2]]);
  assert.deepEqual(outputs(narrow.sessionId), ["one two three four"]);

  // All of its marks came ahead of it, and those of the next prompt too.
  const quick = await open(t, null);
  await quick.feed(prompt(null));
  await quick.feed(start + mark("D;1", null) + mark("A", null) + mark("B", null) + "false\r\n$ ");
  await quick.feed(ran(null, "true", "", 0));
  assert.deepEqual(statusRails(quick.sessionId), [["failed", 0, 0], ["ok", 1, 1]]);

  // The program wrote over the line before all of it was there.
  const over = await open(t, null);
  await over.feed(prompt(null));
  await over.feed(start + "\x1b[H\x1b[Kworking\r\n" + end(0));
  assert.deepEqual(commands(over.sessionId).map((b) => b.status), ["ok"]);
  assert.deepEqual(statusRails(over.sessionId), []);
});

test("a report that comes behind an unfinished line of output leaves that line to the output", async (t) => {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  const ask = mark("A;v=2;sh=bash", K) + "$ " + mark("B", K);
  await replay.feed(ask);
  // bash keeps a line that starts with a space out of its history and reports
  // the last command of it when all of them have run.
  const report = mark("C;late=1;p=1;cmdline_url=printf%20abc", K);
  await replay.feed(" echo a; printf abc\r\na\r\nabc" + report + mark("D;0", K) + ask);
  assert.deepEqual(commands(replay.sessionId).map((b) => b.incomplete), [true]);
  assert.deepEqual(outputs(replay.sessionId), ["abc"]);
  assert.deepEqual(statusRails(replay.sessionId), [["ok", 0, 1]]);
  assert.deepEqual(replacedRows(replay.sessionId), []);
});

test("an end of prompt that is announced again moves nothing in a session that cannot prove its marks", async (t) => {
  const replay = await open(t, null);
  const id = replay.sessionId;
  const ask = mark("A;v=2;sh=bash", null) + "$ " + mark("B", null);
  await replay.feed(ask + "ls s");
  // A list of completions, and the prompt with its mark again below it.
  await replay.feed("\r\nsend  src\r\n$ " + mark("B", null) + "ls s");
  await replay.feed(`rc\r\n${mark("C", null)}a.txt\r\n${mark("D;0", null)}${ask}`);
  const entries = getBlockChromeSnapshot(id)?.blocks ?? [];
  assert.deepEqual(entries.map((b) => [b.entry, b.promptLine]), [["command", 0], ["live", 4]]);
  assert.deepEqual(statusRails(id), [["ok", 0, 3]]);
});

test("the development hooks read every finished command with its rows and its exit status", async (t) => {
  const replay = await open(t, RECORDING_KEY);
  const finished = () => debugBlockState(replay.sessionId).finishedDetail;
  await replay.feed(prompt(RECORDING_KEY) + started(RECORDING_KEY, "seq 1 2") + "1\r\n2\r\n");
  assert.deepEqual(finished(), []);
  await replay.feed(mark("D;0", RECORDING_KEY) + prompt(RECORDING_KEY) + ran(RECORDING_KEY, "false", "", 1));
  assert.deepEqual(finished(), [
    { cmd: "seq 1 2", promptLine: 0, endLine: 3, exit: 0 },
    { cmd: "false", promptLine: 3, endLine: 4, exit: 1 },
  ]);
});

test("a command that starts with no prompt before it is believed only with the shell's report", async (t) => {
  // The view was opened while the shell was at its prompt already.
  const legacy = await open(t, null);
  await legacy.feed(started(null, "vim x"));
  assert.deepEqual(commands(legacy.sessionId).map((b) => [b.verified, b.commandText, b.status]), [[false, "", "running"]]);
  const keyed = await open(t, RECORDING_KEY);
  await keyed.feed(started(RECORDING_KEY, "vim x"));
  assert.deepEqual(commands(keyed.sessionId).map((b) => [b.verified, b.commandText, b.status]), [[true, "vim x", "running"]]);
  // Its prompt was not seen: no row is replaced.
  for (const { sessionId } of [legacy, keyed]) assert.deepEqual(replacedRows(sessionId), []);
});

test("a command is inserted only at a prompt the shell opened as version 2 or later", async (t) => {
  const key = RECORDING_KEY;
  const replay = await open(t, key);
  const id = replay.sessionId;
  const inserted: string[] = [];
  setBlockRerunHandler(id, (command) => inserted.push(command));
  await replay.feed(prompt(key));
  await replay.feed(ran(key, "echo hi", "hi\r\n", 0));
  const first = commands(id)[0];
  assert.equal(first.commandText, "echo hi");
  assert.equal(first.rerunBlocked, null);
  assert.equal(lastBlockCommand(id), "echo hi");

  // The next prompt carries the key but an older version: what is run at it
  // is not labelled or replaced, and nothing is inserted while it is open.
  const olderPrompt = mark("A;v=1;sh=zsh", key) + "$ " + mark("B", key);
  await replay.feed(started(key, "echo there") + "there\r\n" + mark("D;0", key) + olderPrompt);
  await replay.feed(started(key, "echo more") + "more\r\n" + mark("D;0", key) + olderPrompt);
  const [one, two, three] = commands(id);
  assert.deepEqual(
    [one, two, three].map((b) => [b.verified, b.commandText]),
    [
      [true, "echo hi"],
      [true, "echo there"],
      [false, ""],
    ],
  );
  assert.deepEqual(replacedRows(id).map(([what]) => what), ["header", "header"]);
  assert.equal(one.rerunBlocked, "The shell is not at a prompt.");
  assert.equal(rerunBlock(id, one.id), "refused");
  assert.equal(lastBlockCommand(id), undefined);
  assert.deepEqual(inserted, []);
});

/** What tmux sends when it draws all rows: it hides the cursor, writes them
 * from the first cell on, and puts the cursor on the last one. */
const allRows = (rows: string[], height: number, col: number): string =>
  `\x1b[1;1H\x1b[1;${height}r\x1b[?25l\x1b[H${rows.map((row) => `${row}\x1b[K`).join("\r\n")}\x1b[J\x1b[?25h\x1b[${rows.length};${col}H`;

test("a prompt drawn again after the rows moved is no prompt that was left", async (t) => {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  await replay.feed(prompt(K) + ran(K, "one", "run 1\r\n", 0) + ran(K, "two", "run 2\r\n", 0));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 2, 2], ["live", 4, 4]]);
  // A taller window: tmux has two more rows above, and bash, told of the new
  // size, sends the marks of its prompt once more.
  replay.terminal.resize(80, 30);
  const rows = ["$ zero", "run 0", "$ one", "run 1", "$ two", "run 2", "$ "];
  await replay.feed(`${allRows(rows, 30, 3)}\r\x1b[K${prompt(K)}`);
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 2, 2], ["header", 4, 4], ["live", 6, 6]]);
  assert.deepEqual(getBlockChromeSnapshot(replay.sessionId)?.blocks.map((b) => b.entry), ["command", "command", "live"]);
  // One that was left with nothing typed at it still counts.
  await replay.feed(`\r\n${prompt(K)}\x1b[1;1H\x1b[1;30r\x1b[8;3H`);
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 2, 2], ["header", 4, 4], ["blank", 6, 6], ["live", 7, 7]]);
});

test("after a change of the window a command of several lines hides no header while it is typed", async (t) => {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  await replay.feed(prompt(K) + ran(K, "one", "run 1\r\n", 0) + ran(K, "two", "run 2\r\n", 0));
  const placed = [["header", 0, 0], ["header", 2, 2]];
  const margins = (row: number, col: number): string => `\x1b[1;1H\x1b[1;24r\x1b[${row};${col}H`;
  replay.terminal.resize(70, 24);
  await replay.feed(allRows(["$ one", "run 1", "$ two", "run 2", "$ "], 24, 3));
  assert.deepEqual(replacedRows(replay.sessionId), [...placed, ["live", 4, 4]]);
  // Before a key is pressed the shell may still draw its prompt elsewhere,
  // and rows the prompt cannot be told by say nothing about the others.
  await replay.feed(`\r\n${margins(6, 1)}`);
  assert.deepEqual(replacedRows(replay.sessionId), []);
  await replay.feed(margins(5, 3));
  assert.deepEqual(replacedRows(replay.sessionId), [...placed, ["live", 4, 4]]);

  noteUserInput(replay.sessionId);
  await replay.feed("echo 'a");
  noteUserInput(replay.sessionId);
  await replay.feed(`\r\n${margins(6, 1)}> `);
  assert.deepEqual(replacedRows(replay.sessionId).slice(0, 2), placed);
  noteUserInput(replay.sessionId);
  await replay.feed("b'");
  assert.deepEqual(replacedRows(replay.sessionId).slice(0, 2), placed);
});

/** A session whose prompt takes two rows at 60 columns and one at 100, as it
 * is after the window got wider: tmux draws the rows as they are joined, and
 * zsh draws its prompt again, starting one row higher. `gap` is the empty row
 * above a prompt, and `rows` what tmux shows above the live one. */
async function widened(t: TestContext, gap: string, rows: string[], output = "run 2"): Promise<MarkedReplay> {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  const own = `~/proj ${"=".repeat(70)} $ `;
  const tall = mark("A;v=2;sh=zsh", K) + own + mark("B", K);
  const typed = (command: string, output: string): string => started(K, command) + output + mark("D;0", K) + gap + tall;
  replay.terminal.resize(60, 24);
  await replay.feed(tall + typed("one", "run 1\r\n") + typed("two", `${output}\r\n`));
  replay.terminal.resize(100, 24);
  const drawn = [...rows.map((row) => row.replace("$", own.trimEnd())), own];
  await replay.feed(
    `${allRows(drawn, 24, 81)}\x1b[${drawn.length - 1};1H\x1b[J${own}${mark("B", K)}\x1b[1;1H\x1b[1;24r\x1b[${drawn.length - 1};81H`,
  );
  return replay;
}

test("a prompt that takes fewer rows in a wider window hides no header above it", async (t) => {
  const replay = await widened(t, "\r\n", ["$ one", "run 1", "", "$ two", "run 2", ""]);
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 3, 3], ["live", 5, 5]]);
  const [, two] = getBlockChromeSnapshot(replay.sessionId)!.blocks;
  const copied = getBlockText(replay.sessionId, two.id, "output");
  assert.deepEqual([copied?.text, copied?.output?.endGone], ["run 2", false]);
});

test("where a prompt was drawn over the end of an output, the copy says that it is gone", async (t) => {
  const replay = await widened(t, "", ["$ one", "run 1", "$ two", "run 2"]);
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 2, 2], ["live", 3, 3]]);
  const [one, two] = getBlockChromeSnapshot(replay.sessionId)!.blocks;
  assert.equal(getBlockText(replay.sessionId, one.id, "output")?.text, "run 1");
  assert.equal(getBlockText(replay.sessionId, two.id, "output"), null);

  const more = await widened(t, "", ["$ one", "run 1", "$ two", "run 2", "more"], "run 2\r\nmore");
  assert.deepEqual(replacedRows(more.sessionId), [["header", 0, 0], ["header", 2, 2], ["live", 4, 4]]);
  const copied = getBlockText(more.sessionId, getBlockChromeSnapshot(more.sessionId)!.blocks[1].id, "output");
  assert.deepEqual([copied?.text, copied?.output?.endGone], ["run 2", true]);
});

test("a block is not looked for nearer to the prompt where that leaves a doubt", async (t) => {
  // Another command above it than the one that was there: that one has no
  // header. What it reads itself, down to the prompt, leaves no doubt.
  const other = await widened(t, "\r\n", ["$ six", "run 1", "", "$ two", "run 2", ""]);
  assert.deepEqual(replacedRows(other.sessionId), [["header", 3, 3], ["live", 5, 5]]);
  // Two rows that read like it.
  const twice = await widened(t, "\r\n", ["$ one", "run 1", "", "$ one", "run 1", "$ two", "$ two", ""]);
  assert.deepEqual(replacedRows(twice.sessionId), [["live", 7, 7]]);
});

test("only the line a command was typed on is replaced, however the rows of its prompt lie", async (t) => {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  const head = `~/proj ${"=".repeat(50)} main`;
  const tall = mark("A;v=2;sh=zsh", K) + `${head}\r\n> ` + mark("B", K);
  const typed = (command: string, output: string): string => started(K, command) + output + mark("D;0", K) + "\r\n" + tall;
  await replay.feed(tall + typed("one", "run 1\r\n") + typed("two", "run 2\r\n"));
  const places = () => {
    const { blocks } = getBlockChromeSnapshot(replay.sessionId)!;
    return blocks.map((b) => [b.promptLine, b.headLines]);
  };
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 1, 1], ["header", 5, 5], ["live", 8, 9]]);
  assert.deepEqual(places(), [[0, 1], [4, 1], [8, 1]]);
  // Each first line of a prompt takes two rows now.
  replay.terminal.resize(40, 24);
  await replay.feed("");
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 2, 2], ["header", 7, 7], ["live", 10, 12]]);
  assert.deepEqual(places(), [[0, 1], [5, 1], [10, 1]]);
  replay.terminal.resize(90, 24);
  await replay.feed("");
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 1, 1], ["header", 5, 5], ["live", 8, 9]]);

  // And where tmux draws them, with a row of another command above.
  const row = (line: string): string[] => [head, `> ${line}`];
  await replay.feed(allRows(["run 0", "", ...row("one"), "run 1", "", ...row("two"), "run 2", "", ...row("")], 24, 3));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 3, 3], ["header", 7, 7], ["live", 10, 11]]);

  // What is copied is what was typed and what came of it.
  const id = getBlockChromeSnapshot(replay.sessionId)!.blocks[0].id;
  const copied = getBlockText(replay.sessionId, id, "both");
  assert.equal(copied?.text, "one\n\nrun 1");
});

test("a prompt that is drawn again in a short form on Enter has the header on the first line of its command", async (t) => {
  const K = RECORDING_KEY;
  for (const [start, short] of [["", 0], ["\r\n", 0], ["\r\n", 1]] as const) {
    const replay = await open(t, K);
    const tall = mark("A;v=2;sh=zsh", K) + `${start}~/proj main\r\n> ` + mark("B", K);
    const up = start === "" ? 1 : 2;
    // zsh goes up to the first row of the prompt and draws all of it again.
    const again = (lines: string): string => `\x1b[${up + 1}A\r\x1b[J${"\r\n".repeat(short)}$ ${lines}\r\n`;
    const command = "for x in a b; do\necho $x; done";
    const lines = "for x in a b; do\r\nfor> echo $x; done";
    await replay.feed(tall + lines + again(lines) + mark(`C;cmdline_url=${encodeURIComponent(command)}`, K));
    await replay.feed(`a\r\nb\r\n${mark("D;0", K)}\r\n${tall}`);
    const live = short + 5 + up;
    assert.deepEqual(replacedRows(replay.sessionId), [["header", short, short + 1], ["live", live - up, live]]);
    assert.deepEqual(outputs(replay.sessionId), ["a\nb"]);
  }
});

/** "one" with a command that takes two rows at 60 columns, and "two". */
const LONG = `one ${"abcdefghij".repeat(7)}`;

async function narrowed(t: TestContext): Promise<MarkedReplay> {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  replay.terminal.resize(100, 24);
  await replay.feed(prompt(K) + ran(K, LONG, "run 1\r\n", 0) + ran(K, "two", "run 2\r\n", 0));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 2, 2], ["live", 4, 4]]);
  // tmux has the first row of the command above its screen now.
  replay.terminal.resize(60, 24);
  await replay.feed(allRows([`$ ${LONG}`.slice(60), "run 1", "$ two", "run 2", "$ "], 24, 3));
  return replay;
}

test("a command whose first row tmux has above its screen keeps its header, and has all of it when the row is back", async (t) => {
  const replay = await narrowed(t);
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 2, 2], ["live", 4, 4]]);
  replay.terminal.resize(100, 24);
  await replay.feed(allRows([`$ ${LONG}`, "run 1", "$ two", "run 2", "$ "], 24, 3));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 2, 2], ["live", 4, 4]]);
  const [one] = getBlockChromeSnapshot(replay.sessionId)!.blocks;
  const text = (part: "command" | "output") => getBlockText(replay.sessionId, one.id, part)?.text;
  assert.deepEqual([text("command"), text("output")], [LONG, "run 1"]);
});

test("a command tmux took above its screen with all its rows has its header again when they are back", async (t) => {
  const replay = await narrowed(t);
  replay.terminal.resize(50, 24);
  await replay.feed(allRows(["$ two", "run 2", "$ "], 24, 3));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["live", 2, 2]]);
  replay.terminal.resize(100, 24);
  await replay.feed(allRows([`$ ${LONG}`, "run 1", "$ two", "run 2", "$ "], 24, 3));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 2, 2], ["live", 4, 4]]);
});

test("rows that are not the end of the command that was there have no header", async (t) => {
  const replay = await narrowed(t);
  replay.terminal.resize(50, 24);
  await replay.feed(allRows(["something else", "run 1", "$ two", "run 2", "$ "], 24, 3));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 2, 2], ["live", 4, 4]]);
  // The same end of a command, with another output below it.
  await replay.feed(allRows([`$ ${LONG}`.slice(50), "run 7", "$ two", "run 2", "$ "], 24, 3));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 2, 2], ["live", 4, 4]]);
});

test("a row tmux draws below a full one begins a line of its own", async (t) => {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  const full = "x".repeat(80);
  await replay.feed(prompt(K) + ran(K, "one", `${full}run 1\r\n`, 0));
  const wrapped = (row: number) => replay.terminal.buffer.active.getLine(row)?.isWrapped;
  assert.equal(wrapped(2), true);
  replay.terminal.resize(80, 23);
  await replay.feed(`\x1b[1;1H\x1b[1;23r\x1b[?25l\x1b[H$ one\x1b[K\r\n${full}\x1b[3;1Hrun 1\x1b[K\r\n$ \x1b[J\x1b[?25h\x1b[4;3H`);
  assert.equal(wrapped(2), false);
});

test("a cursor that tmux sends ahead of its rows finds no prompt on those of another command", async (t) => {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  replay.terminal.resize(100, 24);
  await replay.feed(prompt(K) + ran(K, "zero", "run 0\r\n", 0) + ran(K, LONG, "run 1\r\n", 0) + ran(K, "two", "run 2\r\n", 0));
  replay.terminal.resize(60, 24);
  // The rows are still the terminal's own, with one more for the long command:
  // where the prompt will be stands "$ two".
  const drawn = allRows([...`$ ${LONG}`.match(/.{1,60}/g)!, "run 1", "$ two", "run 2", "$ "], 24, 3);
  const ahead = "\x1b[1;1H\x1b[1;24r\x1b[6;3H";
  await replay.feed(ahead);
  await replay.feed(drawn);
  const rows = replacedRows(replay.sessionId);
  assert.deepEqual(rows, [["header", 0, 1], ["header", 3, 3], ["live", 5, 5]]);
  replay.terminal.resize(100, 24);
  await replay.feed("\x1b[1;1H\x1b[1;24r\x1b[7;3H");
  await replay.feed(allRows(["$ zero", "run 0", `$ ${LONG}`, "run 1", "$ two", "run 2", "$ "], 24, 3));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 2, 2], ["header", 4, 4], ["live", 6, 6]]);
});

test("an output that reads like a command gets no header when tmux joins the rows below it", async (t) => {
  const K = RECORDING_KEY;
  const replay = await open(t, K);
  const wide = "y".repeat(80);
  await replay.feed(prompt(K) + ran(K, "cat log", "$ cat log\r\n\r\n", 0) + ran(K, "cat log", `${wide}\r\nrun 2\r\n`, 0));
  const drawn = (cols: number): string[] =>
    ["$ cat log", "$ cat log", "", "$ cat log", ...wide.match(new RegExp(`.{1,${cols}}`, "g"))!, "run 2", "$ "];
  replay.terminal.resize(30, 24);
  await replay.feed(allRows(drawn(30), 24, 3));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 3, 3], ["live", 8, 8]]);
  // As many lines above the prompt as the second one was stands the output now.
  replay.terminal.resize(100, 24);
  await replay.feed(allRows(drawn(100), 24, 3));
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 3, 3], ["live", 6, 6]]);
});
