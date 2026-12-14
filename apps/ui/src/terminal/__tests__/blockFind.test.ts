// Find in the rows of the chosen blocks (../blockFind.ts) on a real
// terminal.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { chosenPlace, chosenRows } from "../blockFind";
import { chooseBlock, endChoice, getBlockChromeSnapshot, subscribeBlockChanges } from "../blocks";
import { RECORDING_KEY } from "./blockRecordingsShell";
import { openMarkedReplay, type MarkedReplay } from "./blockReplay";

const K = RECORDING_KEY;
const mark = (body: string): string => `\u001b]133;${body};k=${K}\u0007`;
const PROMPT = `${mark("A;v=2;sh=zsh")}$ ${mark("B")}`;
const ran = (command: string, output: string): string =>
  `${command}\r\n${mark(`C;cmdline_url=${encodeURIComponent(command)}`)}${output}${mark("D;0")}${PROMPT}`;

/** Three commands: rows 0 and 1, 2 to 5, and 6 and 7. */
async function session(t: TestContext, id: string): Promise<MarkedReplay> {
  const replay = await openMarkedReplay({ shell: "zsh", cols: 40, rows: 12, key: K, steps: [] }, id, { key: K });
  t.after(() => replay.close());
  await replay.feed(
    PROMPT +
      ran("first", "a needle\r\n") +
      ran("second", "needle one\r\nno\r\nneedle two, needle\r\n") +
      ran("third", "needle\r\n"),
  );
  return replay;
}
const idOf = (id: string, at: number): string => getBlockChromeSnapshot(id)!.blocks[at].id;

test("find is limited to the rows of the chosen blocks", async (t) => {
  const id = "find-rows";
  await session(t, id);
  assert.equal(chosenRows(id), null, "nothing is chosen");
  assert.ok(chooseBlock(id, idOf(id, 1)));
  assert.deepEqual(chosenRows(id), { from: 2, to: 5 });
  // Where the blocks are is asked once for all that is done in one go.
  await Promise.resolve();
  assert.ok(chooseBlock(id, idOf(id, 2), true));
  assert.deepEqual(chosenRows(id), { from: 2, to: 7 });
});

test("the find bar hears of every choice, and names what it is limited to", async (t) => {
  const id = "find-place";
  await session(t, id);
  const heard: (string | null)[] = [];
  t.after(subscribeBlockChanges(id, () => heard.push(chosenPlace(id)?.label ?? null)));
  chooseBlock(id, idOf(id, 1));
  chooseBlock(id, idOf(id, 0), true);
  endChoice(id);
  assert.deepEqual(heard, ["second", "2 blocks", null]);
});
