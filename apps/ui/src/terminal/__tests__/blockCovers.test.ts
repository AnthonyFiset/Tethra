// Which rows the blocks overlay hides (../blockModel.ts), checked on a real
// recorded session: the bytes go through the real terminal and the real block
// tracker, and the plan is read where the overlay reads it. Drawing the plan
// is the overlay's job and is checked in a browser engine, not here.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { coverGridOf, planRowCovers } from "../blockModel";
import { getBlockChromeSnapshot } from "../blocks";
import { NESTED_SHELL_SESSION } from "./blockRecordingNestedShell";
import { openReplay, type Replay } from "./blockReplay";

// The prompt as the terminal holds it, with the space the shell prints after it.
const PROMPT = "rig@rig proj % ";
const NESTED_SHELL = "PS1='root@web1:~# ' bash --norc --noprofile -i";

interface HiddenRow {
  row: number;
  /** What the terminal holds on the row. */
  text: string;
  /**
   * The command named by the header drawn over it ("" for the live prompt);
   * null when the row is hidden without a header.
   */
  header: string | null;
  /** The shell said a prompt starts on this row. */
  marked: boolean;
}

let sessions = 0;

interface Session {
  replay: Replay;
  /** Play the recording on, up to and including the line that typed `typed`. */
  playThrough(typed: string): Promise<void>;
}

async function open(t: TestContext): Promise<Session> {
  const replay = await openReplay(NESTED_SHELL_SESSION, `covers-${++sessions}`);
  t.after(() => replay.close());
  const { lines } = NESTED_SHELL_SESSION;
  let next = 0;
  return {
    replay,
    async playThrough(typed) {
      const last = lines.findIndex((l, i) => i >= next && l.typed === typed);
      assert.notEqual(last, -1, `no line ${JSON.stringify(typed)} left to play`);
      while (next <= last) await replay.play(lines[next++]);
    },
  };
}

/** The rows the overlay would hide right now, top to bottom. */
function hiddenRows(replay: Replay): HiddenRow[] {
  const snapshot = getBlockChromeSnapshot(replay.sessionId);
  assert.ok(snapshot, "the session has a block tracker");
  const grid = coverGridOf(replay.terminal);
  const marked = new Set(replay.markedPromptRows());
  return planRowCovers(grid, snapshot)
    .map((cover) => ({
      row: cover.row,
      text: grid.rowText(cover.row),
      header:
        snapshot.blocks.find((b) => b.id === cover.blockId)?.commandText ?? null,
      marked: marked.has(cover.row),
    }))
    .sort((a, b) => a.row - b.row);
}

/** [row text, header label] of every hidden row the shell marked as a prompt. */
function headersOnPromptRows(replay: Replay): [string, string | null][] {
  return hiddenRows(replay)
    .filter((hidden) => hidden.marked)
    .map((hidden) => [hidden.text, hidden.header]);
}

test("every prompt row the shell marked is under its own header, while a program runs and at a prompt", async (t) => {
  const { replay, playThrough } = await open(t);
  const finished: [string, string][] = [
    [`${PROMPT}echo before`, "echo before"],
    [`${PROMPT}cat notes.txt`, "cat notes.txt"],
    [`${PROMPT}dirs`, "dirs"],
  ];

  await playThrough("dirs\r");
  assert.deepEqual(headersOnPromptRows(replay), [...finished, [PROMPT, ""]]);
  assert.equal(replay.markedPromptRows().length, 4);

  // The nested shell is running: its command line keeps its header, and no
  // new prompt row was marked.
  await playThrough("ls\r");
  assert.deepEqual(headersOnPromptRows(replay), [
    ...finished,
    [`${PROMPT}${NESTED_SHELL}`, NESTED_SHELL],
  ]);
  assert.equal(replay.markedPromptRows().length, 4);

  await playThrough("exit\r");
  assert.deepEqual(headersOnPromptRows(replay), [
    ...finished,
    [`${PROMPT}${NESTED_SHELL}`, NESTED_SHELL],
    [PROMPT, ""],
  ]);
  assert.equal(replay.markedPromptRows().length, 5);
});

test("text typed at the prompt stays under the live prompt's header", async (t) => {
  const { replay, playThrough } = await open(t);
  // The last line types the first command again and does not run it.
  await playThrough("echo before");

  const cursorRow = coverGridOf(replay.terminal).cursorRow;
  const onCursorRow = hiddenRows(replay).filter((h) => h.row === cursorRow);
  assert.deepEqual(
    onCursorRow.map((h) => [h.text, h.header]),
    [[`${PROMPT}echo before`, ""]],
  );
});

test(
  "a row that only looks like a prompt is never hidden",
  { todo: "rows shaped like a prompt are still painted blank" },
  async (t) => {
    const { replay } = await open(t);
    const hiddenWithoutAMark: string[] = [];
    for (const line of NESTED_SHELL_SESSION.lines) {
      await replay.play(line);
      for (const hidden of hiddenRows(replay)) {
        if (!hidden.marked && !hiddenWithoutAMark.includes(hidden.text)) {
          hiddenWithoutAMark.push(hidden.text);
        }
      }
    }

    // The look-alike rows are on screen, so the check below is not empty.
    const grid = coverGridOf(replay.terminal);
    const screen: string[] = [];
    for (let row = grid.viewportStart; row <= grid.viewportEnd; row++) {
      screen.push(grid.rowText(row));
    }
    for (const text of [
      "root@web1:~# apt update",
      "deploy@web1:/srv/app$ git pull",
      "user@host:~$ ls",
      "~/proj",
      "root@web1:~# echo step one",
      "root@web1:~# ls",
      "root@web1:~# id -un >/dev/null",
      "root@web1:~# exit",
    ]) {
      assert.ok(screen.includes(text), `the screen shows ${JSON.stringify(text)}`);
    }

    assert.deepEqual(hiddenWithoutAMark, []);
  },
);
