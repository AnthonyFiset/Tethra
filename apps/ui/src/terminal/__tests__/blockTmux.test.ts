// Sessions inside tmux, replayed from real captures. What the terminal
// outside tmux receives is tmux's own redraw of the pane, with the shell's
// marks passed through it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { getTerminalBlocksUi, setTerminalBlocksUi } from "../../lib/prefs";
import { chromeViewOf, drawingsOf, planChrome } from "../blockModel";
import {
  getBlockChromeSnapshot,
  getBlockChromeView,
  noteUserInput,
  rerunBlock,
  sessionFullScreen,
  setBlockRerunHandler,
  type BlockChromeEntry,
} from "../blocks";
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
