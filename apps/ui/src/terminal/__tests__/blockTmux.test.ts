// Sessions inside tmux, replayed from real captures. What the terminal
// outside tmux receives is tmux's own redraw of the pane, with the shell's
// marks passed through it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import type { Terminal } from "@xterm/xterm";

import { mockKeptRows } from "../../lib/ipc.mock";
import { getTerminalBlocksUi, setTerminalBlocksUi } from "../../lib/prefs";
import { chromeViewOf, drawingsOf, planChrome } from "../blockModel";
import {
  getBlockChromeSnapshot,
  getBlockChromeView,
  getBlockText,
  noteNoOtherScreen,
  noteUserInput,
  rerunBlock,
  sessionFullScreen,
  setBlockRerunHandler,
  type BlockChromeEntry,
} from "../blocks";
import { rowsSettled, setSessionMux } from "../missingRows";
import { setSessionMultiplexed } from "../paste";
import { screenResized } from "../takenScreen";
import {
  cursorRow,
  outputs,
  replacedRows,
  rowText,
  screenText,
  seenBlocks,
  statusRails,
} from "./blockInspect";
import {
  TMUX_FIRST_HOOKS,
  TMUX_FIRST_HOOKS_BASH,
  TMUX_FIRST_HOOKS_TWO_LINES,
  TMUX_KEYED_HOOKS,
} from "./blockRecordingsTmux";
import {
  TMUX_ATTACHED,
  TMUX_ATTACHED_RUNNING,
  TMUX_JOB,
  TMUX_PAGER,
  TMUX_RESIZED,
  TMUX_WRAPPED,
} from "./blockRecordingsTmuxRepaint";
import {
  openMarkedReplay,
  type MarkedRecording,
  type MarkedReplay,
  type MarkedReplayOptions,
} from "./blockReplay";

/** All rows that the terminal has, down to the last one with text. */
function outputsOf(terminal: Terminal): string[] {
  const { normal } = terminal.buffer;
  const rows = Array.from({ length: normal.length }, (_, row) => rowText(terminal, row).trimEnd());
  while (rows.at(-1) === "") rows.pop();
  return rows;
}

let serial = 0;
async function replayed(
  t: TestContext,
  recording: MarkedRecording,
  options?: MarkedReplayOptions,
): Promise<MarkedReplay> {
  const replay = await openMarkedReplay(recording, `tmux-${++serial}`, options);
  t.after(() => replay.close());
  await replay.play();
  return replay;
}

// Both recordings ran the same five commands.
const SCREEN = [
  "rig@rig proj % false",
  "rig@rig proj % echo hi",
  "hi",
  "rig@rig proj % ls",
  "README.md       src",
  "rig@rig proj % printf 'a\\nb\\nc\\n'",
  "a",
  "b",
  "c",
  "rig@rig proj % sh -c 'exit 3'",
  "rig@rig proj %",
];
const RAILS = [
  ["failed", 0, 0],
  ["ok", 1, 2],
  ["ok", 3, 4],
  ["ok", 5, 8],
  ["failed", 9, 9],
];

const UNVERIFIED: Array<[string, MarkedReplayOptions]> = [
  ["opened with a key the hooks never send", {}],
  ["opened without a key", { key: null }],
];
for (const [how, options] of UNVERIFIED) {
  test(`inside tmux with the first hooks, ${how}: a status rail on each command's rows and nothing else`, async (t) => {
    const replay = await replayed(t, TMUX_FIRST_HOOKS, options);
    assert.deepEqual(screenText(replay.terminal).slice(0, SCREEN.length), SCREEN);
    assert.equal(cursorRow(replay.terminal), 10);
    assert.deepEqual(statusRails(replay.sessionId), RAILS);
    assert.deepEqual(replacedRows(replay.sessionId), []);
    assert.deepEqual(
      seenBlocks(replay.sessionId).map((b) => [b.label, b.exit]),
      [
        ["", 1],
        ["", 0],
        ["", 0],
        ["", 0],
        ["", 3],
      ],
    );
    // Nothing can be inserted from such a block.
    const inserted: string[] = [];
    setBlockRerunHandler(replay.sessionId, (command) => inserted.push(command));
    for (const block of getBlockChromeSnapshot(replay.sessionId)?.blocks ?? []) {
      assert.equal(rerunBlock(replay.sessionId, block.id), "refused");
    }
    assert.equal(inserted.length, 0);
  });
}

test("inside tmux with keyed hooks: a header on each prompt row, labelled by the shell, and the same rails", async (t) => {
  const replay = await replayed(t, TMUX_KEYED_HOOKS);
  assert.deepEqual(screenText(replay.terminal).slice(0, SCREEN.length), SCREEN);
  assert.deepEqual(
    seenBlocks(replay.sessionId).map((b) => [b.label, b.source, b.rows, b.exit]),
    [
      ["false", "shell", [0, 0], 1],
      ["echo hi", "shell", [1, 1], 0],
      ["ls", "shell", [3, 3], 0],
      ["printf 'a\\nb\\nc\\n'", "shell", [5, 5], 0],
      ["sh -c 'exit 3'", "shell", [9, 9], 3],
    ],
  );
  assert.deepEqual(replacedRows(replay.sessionId), [
    ["header", 0, 0],
    ["header", 1, 1],
    ["header", 3, 3],
    ["header", 5, 5],
    ["header", 9, 9],
    ["live", 10, 10],
  ]);
  assert.deepEqual(statusRails(replay.sessionId), RAILS);
  // The branch report came through tmux with the key after its name.
  const branches = getBlockChromeSnapshot(replay.sessionId)?.blocks.map((b) => b.meta.gitBranch);
  assert.deepEqual(branches, ["main", "main", "main", "main", "main", "main"]);
});

/** Each finished command: the row of its typed line, its status, its output. */
const finished = (sessionId: string) => {
  const printed = outputs(sessionId);
  return (getBlockChromeSnapshot(sessionId)?.blocks ?? [])
    .filter((b) => b.entry === "command")
    .map((b, i) => [b.commandLine, b.exitCode, printed[i]]);
};

test("inside tmux with the first hooks: a command keeps its status where its start arrived ahead of its line", async (t) => {
  const replay = await replayed(t, TMUX_FIRST_HOOKS_BASH, { key: null });
  assert.deepEqual(screenText(replay.terminal), [
    "rig@box:~/proj$ false",
    "rig@box:~/proj$ echo hi",
    "hi",
    "rig@box:~/proj$ true",
    "rig@box:~/proj$ sh -c 'exit 3'",
    "rig@box:~/proj$ ls -p",
    "README.md       src/",
    "rig@box:~/proj$ false",
    "rig@box:~/proj$ echo done",
    "done",
    "rig@box:~/proj$ false",
    "rig@box:~/proj$",
  ]);
  assert.deepEqual(statusRails(replay.sessionId), [
    ["failed", 0, 0],
    ["ok", 1, 2],
    ["ok", 3, 3],
    ["failed", 4, 4],
    ["ok", 5, 6],
    ["failed", 7, 7],
    ["ok", 8, 9],
    ["failed", 10, 10],
  ]);
  assert.deepEqual(finished(replay.sessionId), [
    [0, 1, ""],
    [1, 0, "hi"],
    [3, 0, ""],
    [4, 3, ""],
    [5, 0, "README.md       src/"],
    [7, 1, ""],
    [8, 0, "done"],
    [10, 1, ""],
  ]);
  assert.deepEqual(replacedRows(replay.sessionId), []);
});

test("inside tmux with a prompt of two lines: a command's output starts below its typed line", async (t) => {
  const replay = await replayed(t, TMUX_FIRST_HOOKS_TWO_LINES, { key: null });
  assert.deepEqual(screenText(replay.terminal), [
    "~/proj on main",
    "$ false",
    "~/proj on main",
    "$ echo hi",
    "hi",
    "~/proj on main",
    "$ true",
    "~/proj on main",
    "$ sh -c 'exit 3'",
    "~/proj on main",
    "$ ls -p",
    "README.md       src/",
    "~/proj on main",
    "$",
  ]);
  assert.deepEqual(finished(replay.sessionId), [
    [1, 1, ""],
    [3, 0, "hi"],
    [6, 0, ""],
    [8, 3, ""],
    [10, 0, "README.md       src/"],
  ]);
  assert.deepEqual(statusRails(replay.sessionId), [
    ["failed", 0, 1],
    ["ok", 2, 4],
    ["ok", 5, 6],
    ["failed", 7, 8],
    ["ok", 9, 11],
  ]);
});

test("inside tmux, where the marks of a burst came in the middle of it: the next status is on its own rows", async (t) => {
  // One of the captures the app's QA page plays: the first hooks in bash, in
  // a tmux on a Linux host. The end of `find … | head -200` and the next
  // prompt are announced 24 rows before the output ends.
  const bytes = Buffer.from(readFileSync("apps/ui/public/qa-torture.b64", "utf8"), "base64");
  const replay = await replayed(
    t,
    { shell: "bash", cols: 120, rows: 30, key: "", steps: [["", bytes.toString("utf8")]] },
    { key: null },
  );
  const end = cursorRow(replay.terminal);
  assert.match(rowText(replay.terminal, end - 2), /\$ echo done-\$\(\(90\+9\)\)$/);
  assert.equal(rowText(replay.terminal, end - 1), "done-99");
  assert.deepEqual(statusRails(replay.sessionId), [["ok", end - 2, end - 1]]);
  assert.deepEqual(finished(replay.sessionId).at(-1), [end - 2, 0, "done-99"]);
  assert.deepEqual(replacedRows(replay.sessionId), []);
});

/** The pieces a stream can arrive in: cut after every `size` bytes, and never
 * inside a mark, which the app hands over whole. */
function pieces(stream: string, size: number): string[] {
  const whole = /\x1b\][^\x07]*\x07|[^\x1b]|\x1b/g;
  const out: string[] = [];
  let piece = "";
  for (const [part] of stream.matchAll(whole)) {
    piece += part;
    if (piece.length >= size) {
      out.push(piece);
      piece = "";
    }
  }
  return piece === "" ? out : [...out, piece];
}

/**
 * Replays `recording` in pieces and looks, after every one of them, at every
 * header there is, on the screen and above it. After each step there is one for
 * every run whose rows are in the terminal. The first run in the recording is
 * number `first`; `marked` is the first whose prompt is in there, too. With
 * `off` the blocks are turned off while a step comes and on again after it.
 */
async function checkHeaders(
  t: TestContext,
  recording: MarkedRecording,
  size: number,
  first: number,
  marked: number,
  off = false,
): Promise<void> {
  const { steps, ...rest } = recording;
  const replay = await openMarkedReplay({ ...rest, steps: [] }, `tmux-${++serial}`);
  t.after(() => replay.close());
  const { terminal, sessionId } = replay;
  // The blocks are numbered in the order the commands were run.
  const numbers = new Map<string, number>();
  const look = (where: string): number[] => {
    const all = getBlockChromeSnapshot(sessionId)?.blocks ?? [];
    for (const { id, entry, commandText } of all) {
      if (entry !== "command" || numbers.has(id) || !["n", "m", "w"].includes(commandText)) continue;
      numbers.set(id, first + numbers.size);
    }
    const held: number[] = [];
    if (!getTerminalBlocksUi()) return held;
    const at = chromeViewOf(terminal, false);
    const tops = [at.screenStart];
    for (let top = 0; top < at.screenStart; top += terminal.rows) tops.push(top);
    const seen = new Set<string>();
    for (const top of tops) {
      const last = top + terminal.rows - 1;
      const blocks = getBlockChromeView(sessionId, top, last);
      if (!blocks) continue;
      for (const { blockId, cover } of planChrome({ ...at, viewportStart: top, viewportEnd: last }, blocks)) {
        const block: BlockChromeEntry | undefined = blocks.blocks.find((b) => b.id === blockId);
        if (cover?.kind === "live") {
          // The row of a run, which tmux passes with the cursor, reads like
          // the prompt as well.
          const typed = rowText(terminal, cover.lastRow).slice("rig@rig proj %".length).trim();
          const below = rowText(terminal, cover.lastRow + 1);
          assert.ok(typed === "" || !/^run \d+$/.test(below), `${where}: the prompt on row ${cover.lastRow}`);
        }
        if (cover?.kind !== "header" || !block || seen.has(blockId)) continue;
        seen.add(blockId);
        assert.equal(rowText(terminal, cover.firstRow), `rig@rig proj % ${block.commandText}`, where);
        const number = numbers.get(blockId);
        if (number === undefined) continue;
        // The output may not have arrived, or be painted over. It is never
        // that of another run.
        const below = rowText(terminal, cover.lastRow + 1);
        if (/^run \d+$/.test(below)) assert.equal(below, `run ${number}`, where);
        if (below === `run ${number}`) held.push(number);
      }
    }
    return held.sort((one, other) => one - other);
  };
  const there = (): number[] => {
    const found = new Set<number>();
    for (let row = 1; row < terminal.buffer.normal.length; row++) {
      const number = Number(/^run (\d+)$/.exec(rowText(terminal, row))?.[1] ?? 0);
      if (number >= marked && /^rig@rig proj % [nmw]$/.test(rowText(terminal, row - 1))) found.add(number);
    }
    return [...found].sort((one, other) => one - other);
  };
  for (const [i, [keys, output, to]] of steps.entries()) {
    if (off) setTerminalBlocksUi(false);
    if (typeof to === "object") {
      terminal.resize(to.cols, to.rows);
      look(`step ${i}, resized`);
    }
    if (keys !== "" && to !== "program") noteUserInput(sessionId);
    let sent = 0;
    for (const piece of pieces(output, size)) {
      await replay.feed(piece);
      sent += piece.length;
      look(`step ${i}, ${sent} of ${output.length} characters`);
    }
    setTerminalBlocksUi(true);
    assert.deepEqual(look(`step ${i}`), there(), `step ${i}, pieces of ${size}`);
  }
  assert.ok(there().length > 2);
}

test("after tmux has drawn its screen again a header is on the row of its own command, or gone", async (t) => {
  for (const size of [1e6, 400, 61, 7]) await checkHeaders(t, TMUX_RESIZED, size, 1, 1);
});

test("a command that ran before a reconnect never gets the header of a later one", async (t) => {
  for (const size of [1e6, 400, 61, 7]) {
    await checkHeaders(t, TMUX_ATTACHED, size, 10, 11);
    await checkHeaders(t, TMUX_ATTACHED_RUNNING, size, 17, 18);
  }
});

test("a job that ends at the prompt moves the prompt and nothing above it", async (t) => {
  for (const size of [1e6, 400, 61, 7, 1]) await checkHeaders(t, TMUX_JOB, size, 1, 1);
});

test("blocks that are turned on after tmux has drawn its screen again are on their rows", async (t) => {
  t.after(() => setTerminalBlocksUi(true));
  for (const [recording, first, marked] of [
    [TMUX_RESIZED, 1, 1],
    [TMUX_ATTACHED, 10, 11],
    [TMUX_ATTACHED_RUNNING, 17, 18],
    [TMUX_JOB, 1, 1],
  ] as const) {
    await checkHeaders(t, recording, 1e6, first, marked, true);
  }
});

test("where the stream is cut changes no header", async (t) => {
  const { steps, ...rest } = TMUX_WRAPPED;
  const after = async (size: number): Promise<unknown[]> => {
    const replay = await openMarkedReplay({ ...rest, steps: [] }, `tmux-${++serial}`);
    t.after(() => replay.close());
    const seen: unknown[] = [];
    for (const [keys, output, to] of steps) {
      if (typeof to === "object") replay.terminal.resize(to.cols, to.rows);
      if (keys !== "") noteUserInput(replay.sessionId);
      for (const piece of pieces(output, size)) await replay.feed(piece);
      seen.push([keys, replacedRows(replay.sessionId), seenBlocks(replay.sessionId)]);
    }
    return seen;
  };
  const whole = await after(1e6);
  for (const size of [61, 7, 1]) assert.deepEqual(await after(size), whole, `pieces of ${size}`);
});

test("the header of a long command does not stay over a program that draws the screen", async (t) => {
  for (const size of [1e6, 61, 7]) {
    const { steps, ...rest } = TMUX_PAGER;
    const replay = await openMarkedReplay({ ...rest, steps: [] }, `tmux-${++serial}`);
    t.after(() => replay.close());
    const { terminal, sessionId } = replay;
    let overOutput = 0;
    const stays = (): boolean => {
      const view = chromeViewOf(terminal, sessionFullScreen(sessionId));
      const blocks = getBlockChromeView(sessionId, view.viewportStart, view.viewportEnd);
      if (!blocks) return false;
      const held = drawingsOf(view, blocks, 8, true).find((drawing) => drawing.sticky);
      const top = rowText(terminal, view.viewportStart);
      if (held?.block.running) {
        assert.match(top, /^\d*$/, `pieces of ${size}: it is over ${JSON.stringify(top)}`);
        overOutput += 1;
      }
      return held !== undefined;
    };
    for (const [keys, output] of steps) {
      if (keys !== "") noteUserInput(sessionId);
      for (const piece of pieces(output, size)) {
        await replay.feed(piece);
        stays();
      }
    }
    if (size < 1e6) assert.ok(overOutput > 0, "while its output goes on it stays");
    // The pager is gone, and the first row is the command's own.
    assert.ok(stays());
  }
});

test("an output longer than any that is measured has its end again after an editor", async (t) => {
  const K = TMUX_PAGER.key;
  const mark = (body: string): string => `\x1b]133;${body};k=${K}\x07`;
  const prompt = `${mark("A;v=2;sh=zsh")}> ${mark("B")}`;
  const runs = (command: string): string => `${command}\r\n${mark(`C;cmdline_url=${encodeURIComponent(command)}`)}`;
  const drawing = (rows: string[]): string => `\x1b[1;1H\x1b[1;12r\x1b[?25l\x1b[H\x1b[J${rows.map((row) => `${row}\x1b[K`).join("\r\n")}\x1b[?25h`;
  const numbers = Array.from({ length: 2100 }, (_, i) => `number ${i + 1}`);
  for (const cleared of [false, true]) {
    const replay = await openMarkedReplay({ shell: "zsh", cols: 80, rows: 12, key: K, steps: [] }, `tmux-${++serial}`, { key: K });
    t.after(() => replay.close());
    const { sessionId } = replay;
    await replay.feed(`${prompt}${runs("seq 2100")}${numbers.join("\r\n")}\r\n${mark("D;0")}${prompt}`);
    // ^L at the prompt: the last rows of the output are gone for good.
    if (cleared) await replay.feed(drawing([`${mark("A;v=2;sh=zsh")}> ${mark("B")}`]));
    await replay.feed(`${runs("echo last")}last\r\n${mark("D;0")}${prompt}${runs("vim x")}`);
    await replay.feed(drawing(Array(12).fill("~")));
    const above = cleared ? [] : numbers.slice(-7);
    await replay.feed(drawing([...above, "> echo last", "last", "> vim x", ""]));
    await replay.feed(`\r${mark("D;0")}${prompt}`);
    const [seq, echo] = getBlockChromeSnapshot(sessionId)!.blocks;
    assert.equal(getBlockText(sessionId, echo.id, "output")?.text, "last");
    const output = getBlockText(sessionId, seq.id, "output");
    assert.equal(output?.output?.endGone, cleared, cleared ? "they are gone" : "they are there again");
    assert.equal(output?.text.split("\n").at(-1), cleared ? "number 2089" : "number 2100");
  }
});

/** A command that prints for a long time: its 24 rows, and not the pager after them. */
async function printing(t: TestContext): Promise<MarkedReplay & { held(): string | null }> {
  const { steps, ...rest } = TMUX_PAGER;
  const replay = await openMarkedReplay({ ...rest, steps: [] }, `tmux-${++serial}`);
  t.after(() => replay.close());
  const { terminal, sessionId } = replay;
  for (const [keys, output] of steps.slice(0, 5)) {
    if (keys !== "") noteUserInput(sessionId);
    const pager = output.indexOf("\x1b[9S\x1b[H");
    await replay.feed(pager > 0 ? output.slice(0, pager) : output);
  }
  assert.equal(rowText(terminal, cursorRow(terminal) - 1), "24");
  return {
    ...replay,
    held() {
      const view = chromeViewOf(terminal, sessionFullScreen(sessionId));
      const blocks = getBlockChromeView(sessionId, view.viewportStart, view.viewportEnd);
      const drawn = blocks ? drawingsOf(view, blocks, 8, true).find((drawing) => drawing.sticky) : null;
      return drawn?.block.running ? drawn.block.commandText : null;
    },
  };
}

/** What tmux sends to draw these rows as the whole screen, and the cursor below them. */
const drawn = (rows: readonly string[], height: number): string =>
  `\x1b[?25l\x1b[H${Array.from({ length: height }, (_, at) => `${rows[at] ?? ""}\x1b[K`).join("\r\n")}` +
  `\x1b[?12l\x1b[?25h\x1b[${rows.length + 1};1H`;

const printed = (terminal: Terminal): string[] => screenText(terminal).slice(0, terminal.buffer.active.cursorY);

const COMMAND = "slow; git log";

test("a long command keeps its header when tmux draws the same screen again", async (t) => {
  const { terminal, feed, held } = await printing(t);
  assert.equal(held(), COMMAND);
  await feed(drawn(printed(terminal), terminal.rows));
  assert.equal(held(), COMMAND, "the same rows");
  // Two more lines came in between, and it draws them with the others.
  await feed(drawn([...printed(terminal).slice(2), "25", "26"], terminal.rows));
  assert.equal(held(), COMMAND, "further up by what was printed since");
  // In pieces: until the last one nobody can tell.
  const bytes = drawn(printed(terminal), terminal.rows);
  for (const piece of pieces(bytes, 7)) await feed(piece);
  assert.equal(held(), COMMAND, "in pieces");
});

test("what tmux draws for a window of another size does not take a running command's header away", async (t) => {
  const { terminal, feed, held } = await printing(t);
  const before = printed(terminal);
  terminal.resize(terminal.cols, terminal.rows + 2);
  // The pane has two rows of its history in view again.
  await feed(drawn(["14", "15", ...before], terminal.rows));
  await feed("27\r\n28\r\n29\r\n30\r\n31\r\n32\r\n33\r\n");
  assert.equal(held(), COMMAND);
});

test("a program that takes the screen gets its first row, and output that goes on has the header again", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const clock = t.mock.timers;
  const { terminal, sessionId, feed, held } = await printing(t);
  const pager = ["commit 1", "Author: rig", "", "    change", "", "commit 2", "Author: rig", "", "    change"];
  await feed(drawn(pager, terminal.rows));
  assert.equal(held(), null, "a pager");
  // It writes the rest of its first screen, and then goes on with every key.
  await feed("\r\ncommit 3\r\nAuthor: rig\r\n");
  assert.equal(held(), null, "its first screen");
  clock.tick(5000);
  for (let page = 0; page < 3; page++) {
    noteUserInput(sessionId);
    await feed("\r\nmore\r\nand more\r\n");
    clock.tick(2000);
    await feed("\x1b[K:");
  }
  assert.equal(held(), null, "rows that went up with a key");
  // tmux draws the pager's own screen again, for another client.
  await feed(drawn(printed(terminal), terminal.rows));
  await feed(drawn(printed(terminal), terminal.rows));
  assert.equal(held(), null, "those are no rows of the command");

  // After a burst tmux shows the end of it: rows nobody has seen before.
  await feed(drawn(["901", "902", "903", "904", "905", "906", "907", "908", "909"], terminal.rows));
  assert.equal(held(), null);
  noteUserInput(sessionId);
  await feed("\r\n910\r\n");
  clock.tick(1500);
  await feed("911\r\n");
  assert.equal(held(), null, "what comes next may still be drawing");
  await feed("912\r\n");
  assert.equal(held(), COMMAND, "rows go up, and not for a key");
});

test("after a pager a header is where its command was, also where a row of the output reads like it", async (t) => {
  const KEY = TMUX_PAGER.key;
  let height = 12;
  // Behind every mark that it passes on tmux sets the margins.
  const mark = (letter: string, rest = ""): string =>
    `\x1b]133;${letter}${rest};k=${KEY}\x07\x1b7\x1b[1;${height}r\x1b8`;
  const prompt = (status = ""): string => `${status}${mark("A", ";v=2;sh=zsh")}% ${mark("B")}`;
  const run = (line: string, output: string): string =>
    `${line}\r\n${mark("C", `;cmdline_url=${encodeURIComponent(line)}`)}${output}`;
  const DONE = mark("D", ";0");
  for (const grown of [0, 3]) {
    height = 12;
    const replay = await openMarkedReplay({ cols: 40, rows: height, key: KEY, steps: [] } as never, `tmux-${++serial}`);
    t.after(() => replay.close());
    const { terminal, sessionId, feed } = replay;
    setSessionMultiplexed(sessionId, true);
    setSessionMux(sessionId, "rig");
    const before = Array.from({ length: 30 }, (_, i) => `line ${i}`);
    // The notes hold the very row that they were asked for with.
    const notes = ["% cat notes", "to read them:", "% cat notes"];
    const rows = ["% seq 30", ...before, ...notes, ...notes, ...notes, "% true", "% less f", ""];
    await feed(prompt());
    await feed(run("seq 30", `${before.join("\r\n")}\r\n`) + prompt(DONE));
    for (let i = 0; i < 3; i++) await feed(run("cat notes", `${notes.slice(1).join("\r\n")}\r\n`) + prompt(DONE));
    await feed(run("true", "") + prompt(DONE) + run("less f", ""));
    const lines = (): [string, number][] =>
      (getBlockChromeSnapshot(sessionId)?.blocks ?? [])
        .filter(({ entry }) => entry === "command")
        .map(({ commandText, promptLine }) => [commandText, promptLine]);
    const stood: [string, number][] = [
      ["seq 30", 0],
      ["cat notes", 31],
      ["cat notes", 34],
      ["cat notes", 37],
      ["true", 40],
      ["less f", 41],
    ];
    assert.deepEqual(lines(), stood);

    // What tmux has, with a program on the other screen or without.
    let page: string[] | null = null;
    const screen = (): string[] => page ?? rows.slice(-height);
    const answers = mockKeptRows((id) => {
      if (id !== sessionId) return null;
      // It takes rows of its history into view when the window grows.
      const above = rows.length - height;
      const text = [...rows.slice(0, above), ...screen()].join("\r\n");
      return { cols: 40, rows: height, above, history: above, whole: true, fullScreen: page !== null, text };
    });
    const pages = (): string[] => Array.from({ length: height }, (_, i) => `page ${i}`);
    page = pages();
    await feed(drawn(page, height));
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(answers.length, 1);
    // The box goes, so the window has more rows, and tmux draws all of them.
    height += grown;
    terminal.resize(40, height);
    screenResized(sessionId, terminal);
    page = pages();
    await feed(drawn(page, height));
    await feed(`\x1b[${height};1H\r\nnext page\r\nand the last`);
    page = null;
    rows.splice(-1, 1, "% ");
    const last = rows.slice(-height);
    await feed(`${drawn(last.slice(0, -1), height)}${prompt(DONE)}`);
    await rowsSettled(sessionId);
    assert.deepEqual(outputsOf(terminal), rows.map((row) => row.trimEnd()), `${grown} rows more`);
    assert.deepEqual(lines(), stood, `${grown} rows more`);
  }
});

test("more than a screen of output at once is told from a pager by what the host says", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.now() });
  const clock = t.mock.timers;
  const { sessionId, feed, held } = await printing(t);
  const burst = (from: number): string =>
    `\x1b[9S\x1b[H${Array.from({ length: 9 }, (_, i) => `${from + i}\x1b[K`).join("\r\n")}\r\n\x1b[K`;
  await feed(burst(101));
  assert.equal(held(), null, "it can be the first page of a pager");
  clock.tick(10);
  const asked = Date.now();
  noteNoOtherScreen(sessionId, asked);
  assert.equal(held(), COMMAND);
  // An answer about what was there before the next one says nothing about that.
  clock.tick(10);
  await feed(burst(201));
  noteNoOtherScreen(sessionId, asked);
  assert.equal(held(), null);
});
