// Sessions inside tmux, replayed from real captures. What the terminal
// outside tmux receives is tmux's own redraw of the pane, with the shell's
// marks passed through it.

import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { getBlockChromeSnapshot, rerunBlock, setBlockRerunHandler } from "../blocks";
import { cursorRow, replacedRows, screenText, seenBlocks, statusRails } from "./blockInspect";
import { TMUX_FIRST_HOOKS, TMUX_KEYED_HOOKS } from "./blockRecordingsTmux";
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
      assert.equal(rerunBlock(replay.sessionId, block.id), false);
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
