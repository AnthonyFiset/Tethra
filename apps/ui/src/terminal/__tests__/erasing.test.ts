// What becomes of rows, commands and a selection when the screen is erased
// (../erasing.ts), and of the last command when the session ends.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { endWithSession, getBlockChromeSnapshot } from "../blocks";
import { noteClearAsked, watchErasing } from "../erasing";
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
  const id = `erasing-${++sessions}`;
  const replay = await openMarkedReplay({ shell: "zsh", cols: 60, rows, key: RECORDING_KEY, steps: [] }, id, {
    key: RECORDING_KEY,
  });
  t.after(() => replay.close());
  giveSelection(replay.terminal);
  return Object.assign(replay, { id });
}

test("Ctrl+L at the prompt keeps the rows above it, and nothing else that erases does", async (t) => {
  const clear = `\u001b[H\u001b[2J${PROMPT}`;
  const after = async (asks: boolean, before: string, erase = clear): Promise<string[]> => {
    const session = await open(t);
    const erasing = watchErasing(session.id, session.terminal);
    t.after(() => erasing.dispose());
    await session.feed(before);
    if (asks) noteClearAsked(session.id);
    await session.feed(erase);
    const { active } = session.terminal.buffer;
    assert.equal(active.getLine(active.baseY)?.translateToString(true).trim() !== "", true);
    return Array.from({ length: active.baseY }, (_, row) => active.getLine(row)!.translateToString(true));
  };
  const ended = PROMPT + ran("echo one", "one\r\n");
  const kept = ["rig@rig ~/proj needle % echo one", "one"];
  assert.deepEqual(await after(true, ended), kept);
  assert.deepEqual(await after(true, ended, `\u001b[H\u001b[J${PROMPT}`), kept);
  // As tmux writes it.
  assert.deepEqual(await after(true, ended, `\u001b[2;1H\u001b[J\u001b[H\u001b[K${PROMPT}`), kept);
  assert.deepEqual(await after(false, ended), []);
  // It went to a program, which draws its screen anew.
  assert.deepEqual(await after(true, PROMPT + starts("top") + "one\r\n"), []);
});

test("the blocks keep their headers when Ctrl+L sends them to the scrollback", async (t) => {
  const session = await open(t);
  const erasing = watchErasing(session.id, session.terminal);
  t.after(() => erasing.dispose());
  await session.feed(PROMPT + ran("echo one", "one\r\n"));
  noteClearAsked(session.id);
  await session.feed(`\u001b[H\u001b[2J${PROMPT}`);
  session.terminal.scrollToTop();
  const header = getBlockChromeSnapshot(session.id)?.blocks.find(({ commandText }) => commandText === "echo one");
  assert.deepEqual([header?.promptLine, header?.endLine, header?.coverable], [0, 1, true]);
});

test("a selection goes with its rows, and stays when they are drawn again", async (t) => {
  const session = await open(t);
  const { terminal } = session;
  const erasing = watchErasing(session.id, terminal);
  t.after(() => erasing.dispose());
  await session.feed("one\r\ntwo\r\n");
  selectTo(terminal, [0, 0], [3, 1]);
  await session.feed("\u001b[H\u001b[2Jone\r\ntwo\r\n");
  assert.equal(terminal.hasSelection(), true);
  await session.feed("three\u001b[K\u001b[3;1H\u001b[J");
  assert.equal(terminal.hasSelection(), true, "none of its rows");
  await session.feed("\u001b[H\u001b[J");
  assert.equal(terminal.hasSelection(), false);
});

test("a command ends with its session, and nobody knows how", async (t) => {
  const session = await open(t);
  await session.feed(PROMPT + ran("true", "") + starts("sleep 100"));
  const blocks = () => getBlockChromeSnapshot(session.id)!.blocks.map(({ running, exitCode }) => [running, exitCode ?? null]);
  assert.deepEqual(blocks().at(-1), [true, null]);
  endWithSession(session.id, session.terminal);
  assert.deepEqual(blocks(), [[false, 0], [false, null]]);
});

test("a long command keeps its header when tmux draws the end of its output anew", async (t) => {
  // As the first command there is, and after others.
  for (const before of ["", ran("seq 20", "row\r\n".repeat(20))]) {
    const session = await open(t);
    session.terminal.options.scrollback = 40;
    const numbers = Array.from({ length: 100 }, (_, at) => `${at + 1}`);
    await session.feed(PROMPT + before + ran("seq 100", `${numbers.join("\r\n")}\r\n`));
    // The screen is erased and drawn once more: no row of the command has its mark.
    await session.feed(`\u001b[H\u001b[J${numbers.slice(-11).join("\r\n")}\r\nrig@rig ~/proj needle % `);
    const last = getBlockChromeSnapshot(session.id)!.blocks.find(({ commandText }) => commandText === "seq 100");
    assert.deepEqual([last?.startGone, last?.endLine], [true, 50]);
  }
});

test("headers stay while tmux draws the screen again and again for a program that hides the cursor", async (t) => {
  const session = await open(t);
  const { id } = session;
  const drawn = ["rig@rig ~/proj needle % echo one", "one", "rig@rig ~/proj needle % agent", "thinking"];
  const frame = (word: string): string =>
    `\u001b[H${[...drawn, word].map((row) => `${row}\u001b[K`).join("\r\n")}${"\r\n\u001b[K".repeat(7)}`;
  const rows = () => getBlockChromeSnapshot(id)!.blocks.map(({ promptLine }) => promptLine);
  // It sets the margins before it draws.
  await session.feed(`${PROMPT}${ran("echo one", "one\r\n")}${starts("agent")}\u001b[1;1H\u001b[1;12r\u001b[4;1Hthinking\r\n\u001b[?25l`);
  for (const word of ["1", "2", "3"]) {
    await session.feed(frame(word));
    assert.deepEqual(rows(), [0, 2], `${word}: while it draws`);
    await session.feed("\u001b[5;3H");
    assert.deepEqual(rows(), [0, 2], word);
  }
});
