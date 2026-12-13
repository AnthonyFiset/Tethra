// Find (../find.ts) and what is copied (../selectedText.ts) where headers stand
// over the rows that commands were typed on.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { createFind, type Rows, type TerminalFind } from "../find";
import { selectedText } from "../selectedText";
import { coveredRows } from "../shownRows";
import { searchDecorations } from "../theme";
import { RECORDING_KEY } from "./blockRecordingsShell";
import { openMarkedReplay, type MarkedReplay } from "./blockReplay";
import { giveSelection, selectTo } from "./selectionStandIn";

const mark = (body: string): string => `\u001b]133;${body};k=${RECORDING_KEY}\u0007`;
const PROMPT = `${mark("A;v=2;sh=zsh")}rig@rig ~/proj needle % ${mark("B")}`;
const starts = (command: string): string =>
  `${command.replace(/\n/g, "\r\n")}\r\n${mark(`C;cmdline_url=${encodeURIComponent(command)}`)}`;
const ran = (command: string, output: string): string => `${starts(command)}${output}${mark("D;0")}${PROMPT}`;

let sessions = 0;

async function open(t: TestContext, rows = 12): Promise<MarkedReplay & { id: string }> {
  const id = `find-${++sessions}`;
  const replay = await openMarkedReplay({ shell: "zsh", cols: 60, rows, key: RECORDING_KEY, steps: [] }, id, {
    key: RECORDING_KEY,
  });
  t.after(() => replay.close());
  giveSelection(replay.terminal);
  return Object.assign(replay, { id });
}

function finder(t: TestContext, { id, terminal }: MarkedReplay & { id: string }, rows?: () => Rows | null) {
  const said: [number, number][] = [];
  const find: TerminalFind = createFind({
    terminal,
    covered: (first, last) => coveredRows(id, terminal, first, last),
    colours: searchDecorations,
    rows,
    found: (at, count) => said.push([at, count]),
    marked: () => undefined,
  });
  t.after(() => find.dispose());
  const place = (): [number, number] | null => {
    const at = terminal.getSelectionPosition();
    return at ? [at.start.y, at.start.x] : null;
  };
  return { find, place, last: () => said.at(-1) };
}

test("find starts at the last match that is on screen and goes up from there", async (t) => {
  const session = await open(t);
  await session.feed(PROMPT + ran("first", "row\r\n".repeat(30)) + ran("echo row", "row\r\n"));
  const { find, place, last } = finder(t, session);
  assert.equal(find.look("ro", false), true);
  assert.deepEqual(last(), [31, 32]);
  assert.equal(find.look("row", false), true);
  // The output of the last command, then the command in its header, where it is
  // seen: behind the sign and the space that a header begins with.
  assert.deepEqual(place(), [32, 0]);
  find.step("row", false, -1);
  assert.deepEqual(place(), [31, 7]);
  assert.deepEqual(find.marksIn(31, 31).map(({ at }) => at), [true]);
  find.step("row", false, -1);
  assert.deepEqual(place(), [30, 0]);
  // Round the end, and back.
  find.step("row", false, 1);
  find.step("row", false, 1);
  find.step("row", false, 1);
  assert.deepEqual([place(), last()], [[1, 0], [0, 32]]);
  find.step("row", false, -1);
  assert.deepEqual(last(), [31, 32]);
  // From what is on screen, not from the end of everything.
  find.clear();
  session.terminal.scrollToTop();
  assert.equal(find.look("row", false), true);
  assert.deepEqual(place(), [11, 0]);
});

test("a step marks the match it leaves and the one it goes to, and no other anew", async (t) => {
  const session = await open(t);
  const { terminal } = session;
  // Without a page there is nothing to draw a mark on.
  let made = 0;
  const there = new Set<number>();
  terminal.registerDecoration = () => {
    const mark = ++made;
    there.add(mark);
    return { onDispose: () => undefined, onRender: () => undefined, dispose: () => void there.delete(mark) } as never;
  };
  await session.feed(`${"-".repeat(60)}\r\n`.repeat(11));
  const { find, last } = finder(t, session);
  find.look("-", false);
  assert.deepEqual([last(), made, there.size], [[659, 660], 660, 660]);
  find.step("-", false, -1);
  assert.deepEqual([last(), made, there.size], [[658, 660], 662, 660]);
  find.clear();
  assert.equal(there.size, 0);
});

test("the prompt under a header is not found, and each line of a command is", async (t) => {
  const session = await open(t);
  await session.feed(PROMPT + ran("echo a", "needle\r\n") + ran("for i in a\ndo echo needle\ndone", "x\r\n"));
  const { find, last } = finder(t, session);
  find.look("needle", false);
  // The output and the second line of the loop, besides the prompt that waits,
  // whose rows are covered too.
  assert.deepEqual(last(), [1, 2]);
  const [{ match }] = find.marksIn(0, 11);
  assert.deepEqual(match, { row: 3, col: 10, cells: 6, covered: true });
  assert.equal(find.look("proj", false), false);
  assert.equal(find.look("NEEDLE", true), false);
});

test("what is looked for in some rows only is found in those, also when they change", async (t) => {
  const session = await open(t);
  await session.feed(PROMPT + ran("echo a", "needle\r\n") + ran("echo needle", "needle needle\r\n"));
  let rows: Rows | null = { from: 2, to: 3 };
  const { find, last } = finder(t, session, () => rows);
  find.look("needle", false);
  assert.deepEqual(last(), [2, 3]);
  rows = null;
  find.clear();
  assert.equal(find.look("needle", false), false);
});

test("what is copied is what is seen: commands without their prompt, and the output", async (t) => {
  const session = await open(t, 20);
  const { terminal, id } = session;
  const loop = "for i in a\ndo echo $i\ndone";
  await session.feed(PROMPT + ran("echo one", "one\r\n") + ran(loop, "a\r\n") + ran("true", ""));
  selectTo(terminal, [0, 0], [60, 6]);
  assert.equal(selectedText(id, terminal), `echo one\none\n${loop}\na\ntrue`);
  // From within the first header to within the last one.
  selectTo(terminal, [7, 0], [4, 2]);
  assert.equal(selectedText(id, terminal), "one\none\nfo");
  // A part of one header, and what is behind the command in it.
  selectTo(terminal, [2, 0], [6, 0]);
  assert.equal(selectedText(id, terminal), "echo");
  selectTo(terminal, [20, 0], [40, 0]);
  assert.equal(selectedText(id, terminal), "");
  // No header: the terminal's own text.
  selectTo(terminal, [0, 1], [2, 1]);
  assert.equal(selectedText(id, terminal), "on");
});
