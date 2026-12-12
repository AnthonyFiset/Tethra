// Sessions inside tmux, replayed from real captures. What the terminal
// outside tmux receives is tmux's own redraw of the pane, with the shell's
// marks passed through it.

import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test, type TestContext } from "node:test";

import { getBlockChromeSnapshot, rerunBlock, setBlockRerunHandler } from "../blocks";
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
