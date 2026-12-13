// The question where a prompt ends that was there before its tab
// (../blockAsk.ts), and what the blocks make of the answer (../blocks.ts).
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import { test, type TestContext } from "node:test";

import type { PaneStateDto } from "../../lib/ipc";
import { mockSetPaneState, muxPaneState } from "../../lib/ipc.mock";
import { ANSWER_LIMIT_MS, askForPromptEnd, isAsked, noteAnswer, type Size } from "../blockAsk";
import { deliverBlockEvent, type BlockEvent } from "../blockEvents";
import {
  getBlockChromeSnapshot,
  noteUserInput,
  readActiveShellInputLine,
  seedPromptState,
  shellWasLeft,
} from "../blocks";
import { endLostCommand } from "../lostMarks";
import { outputs, replacedRows } from "./blockInspect";
import { RECORDING_KEY as K } from "./blockRecordingsShell";
import { openMarkedReplay, type MarkedReplay } from "./blockReplay";

const PANE = { state: "prompt", shellMarks: true, size: [80, 24] } as unknown as PaneStateDto;

let sessions = 0;
const settled = async (): Promise<void> => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};

function asking(t: TestContext, pane: PaneStateDto | Error, more: { wanted?: () => boolean } = {}) {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const sessionId = `ask-${++sessions}`;
  const sizes: string[] = [];
  const now: { size: Size | null } = { size: { cols: 80, rows: 24 } };
  const done = askForPromptEnd(sessionId, {
    wanted: more.wanted ?? (() => true),
    size: () => now.size,
    query: () => (pane instanceof Error ? Promise.reject(pane) : Promise.resolve(pane)),
    resize: (_id, cols, rows) => {
      sizes.push(`${cols}x${rows}`);
      return Promise.resolve();
    },
  });
  const tick = async (ms: number): Promise<void> => {
    await settled();
    t.mock.timers.tick(ms);
    await settled();
  };
  return { sessionId, sizes, now, done, tick };
}

test("the size goes down by a row, and comes back when the shell has answered", async (t) => {
  const { sessionId, sizes, done, tick } = asking(t, PANE);
  await settled();
  assert.deepEqual(sizes, ["80x23"]);
  noteAnswer(sessionId);
  await tick(0);
  assert.deepEqual(sizes, ["80x23"], "tmux would not notice a size that is there for a moment only");
  await tick(30);
  assert.deepEqual(sizes, ["80x23", "80x24"]);
  assert.equal(isAsked(sessionId), true, "the prompt is drawn once more");
  await tick(ANSWER_LIMIT_MS);
  await done;
  assert.equal(isAsked(sessionId), false);
});

test("the size comes back without an answer, and is the one the window has by then", async (t) => {
  const { sizes, now, tick } = asking(t, PANE);
  await settled();
  now.size = { cols: 100, rows: 40 };
  await tick(30);
  await tick(ANSWER_LIMIT_MS);
  assert.deepEqual(sizes, ["80x23", "100x40"]);
});

for (const [why, pane] of [
  ["a program runs", { ...PANE, state: "running" }],
  ["a full-screen program runs", { ...PANE, state: "tui" }],
  ["the host cannot say", { ...PANE, state: "unknown" }],
  ["the shell has no hooks", { ...PANE, shellMarks: false }],
  ["another terminal decides on the size", { ...PANE, size: [100, 30] }],
  ["the host cannot be asked", new Error("no connection")],
] as [string, PaneStateDto | Error][]) {
  test(`the size stays as it is where ${why}`, async (t) => {
    const { sizes, done, tick } = asking(t, pane);
    await tick(ANSWER_LIMIT_MS);
    await done;
    assert.deepEqual(sizes, []);
  });
}

test("a pane whose prompt is known by the time the host answers is left alone", async (t) => {
  const { sizes, done } = asking(t, PANE, { wanted: () => false });
  await done;
  assert.deepEqual(sizes, []);
});

test("the code that asks has no way to write to a PTY", () => {
  const source = readFileSync(path.join("apps", "ui", "src", "terminal", "blockAsk.ts"), "utf8");
  assert.deepEqual(source.match(/^import .*$/gm), [
    'import { muxPaneState, resizeTerminal, type PaneStateDto } from "../lib/ipc";',
  ]);
});

const mark = (body: string, key: string | null = K): string => `\x1b]133;${body}${key ? `;k=${key}` : ""}\x07`;
const ran = (command: string): string => mark(`C;cmdline_url=${encodeURIComponent(command)}`);
const ended = mark("D;0") + mark("A;v=2;sh=zsh") + "~/proj\r\n> " + mark("B");

/** A tab on a session whose prompt of two rows has `typed` behind it. */
async function attached(t: TestContext, typed: string, seeded = true): Promise<MarkedReplay> {
  const replay = await openMarkedReplay(
    { shell: "zsh", cols: 80, rows: 24, key: K, steps: [] },
    `found-${++sessions}`,
    { key: K },
  );
  t.after(() => replay.close());
  await replay.feed(`$ old\r\nrun 1\r\n~/proj\r\n> ${typed}`);
  if (seeded) seedPromptState(replay.sessionId, { state: "prompt" });
  return replay;
}
/** zsh draws its prompt again: from its first row on, with the one mark. */
const again = (typed: string): string => `\r\x1b[A\x1b[J~/proj\r\n> ${mark("B")}${typed}`;

test("the prompt a tab finds gives the box its line and the first command its header", async (t) => {
  const replay = await attached(t, "echo half");
  assert.equal(readActiveShellInputLine(replay.sessionId), null);
  await replay.feed(again("echo half"));
  assert.equal(readActiveShellInputLine(replay.sessionId), "echo half");
  assert.deepEqual(replacedRows(replay.sessionId), [["live", 3, 3]], "the mark has the key; only the row it is on is known");

  await replay.feed(` of it\r\n${ran("echo half of it")}half of it\r\n${ended}`);
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 3, 3], ["live", 5, 6]]);
  assert.deepEqual(outputs(replay.sessionId), ["half of it"]);
});

test("a mark that stands elsewhere, or nowhere, replaces no row", async (t) => {
  // A program in the background printed it, below the prompt.
  const forged = await attached(t, "echo one");
  await forged.feed(`\r\nfake> ${mark("B", null)}\x1b[A\r\x1b[10C\r\n\r\n${ran("echo one")}one\r\n${ended}`);
  assert.deepEqual(replacedRows(forged.sessionId).filter(([kind]) => kind === "header"), []);
  // bash sends it from an empty row, where it draws the end of a long line only.
  const empty = await attached(t, "echo one");
  await empty.feed(`\r\n${mark("B")}\x1b[A\x1b[10C`);
  assert.equal(getBlockChromeSnapshot(empty.sessionId)?.blocks.length ?? 0, 0);
});

for (const [what, drawn] of [
  // tmux draws its screen for the new width, then zsh its prompt.
  ["the window changes its size", `\x1b[H\x1b[Jrun 1\r\n~/proj\r\n> echo half${again("echo half")}`],
  ["the screen is cleared", `\x1b[H\x1b[J~/proj\r\n> ${mark("B")}echo half`],
  ["a job in the background ends", `\r\x1b[A\x1b[J[1]  + done  sleep 9\r\n~/proj\r\n> ${mark("B")}echo half`],
]) {
  test(`a prompt that was found is found again when ${what}`, async (t) => {
    const replay = await attached(t, "echo half");
    await replay.feed(again("echo half"));
    assert.equal(isAsked(replay.sessionId), false);
    noteUserInput(replay.sessionId);
    if (what.includes("size")) replay.terminal.resize(60, 24);
    await replay.feed(drawn);
    assert.equal(readActiveShellInputLine(replay.sessionId), "echo half");
    await replay.feed(` of it\r\n${ran("echo half of it")}half of it\r\n${ended}`);
    assert.deepEqual(replacedRows(replay.sessionId).map(([kind]) => kind), ["header", "live"]);
    assert.deepEqual(outputs(replay.sessionId), ["half of it"]);
  });
}

test("a command that ended while the connection was gone keeps its header when the shell is asked", async (t) => {
  const recording = { shell: "zsh" as const, cols: 80, rows: 12, key: K, steps: [] };
  const replay = await openMarkedReplay(recording, `found-${++sessions}`, { key: K });
  t.after(() => replay.close());
  const { sessionId } = replay;
  const prompt = `${mark("A;v=2;sh=zsh")}> ${mark("B")}`;
  const numbers = Array.from({ length: 20 }, (_, n) => `number ${n + 1}`);
  await replay.feed(`${prompt}seq 20\r\n${ran("seq 20")}${numbers.join("\r\n")}\r\n${mark("D;0")}${prompt}`);
  await replay.feed(`sleep 9; echo late\r\n${ran("sleep 9; echo late")}`);

  // The connection is back, and the prompt of now is on the screen of tmux.
  const screen = [...numbers.slice(-9), "> sleep 9; echo late", "late", "> "];
  const place = (rows: number): string => `\x1b[1;1H\x1b[1;${rows}r\x1b[${rows};3H`;
  const drawing = (rows: string[]): string =>
    `\x1b[?25l\x1b[H${rows.map((row) => `${row}\x1b[K`).join("\r\n")}\x1b[?12l\x1b[?25h`;
  const pane = { ...PANE, size: [80, 12], cursor: [2, 11] } as unknown as PaneStateDto;
  mockSetPaneState(sessionId, pane);
  t.after(() => mockSetPaneState(sessionId, null));
  await replay.feed(`\x1b[12;1f\n\x1b[1;1f${place(12)}${drawing(screen)}`);
  await endLostCommand(sessionId, () => true, muxPaneState);
  seedPromptState(sessionId, { state: "prompt" });
  await replay.feed("");
  assert.equal(isAsked(sessionId), true);
  // One row less, the answer of the shell, and one row more again. tmux sends the
  // cursor to its place first, and the last row has the prompt of before there.
  for (const rows of [11, 12]) {
    await replay.feed(place(rows));
    await replay.feed(drawing(screen.slice(-rows)));
    await replay.feed(`\r\x1b[K> ${mark("B")}`);
  }
  assert.deepEqual(outputs(sessionId), [numbers.join("\n"), "late"]);
  const row = screen.length - 3 + replay.terminal.buffer.normal.baseY;
  assert.deepEqual(replacedRows(sessionId).slice(-2), [["header", row, row], ["live", row + 2, row + 2]]);
});

test("a new prompt of an old hook is not taken for the one that is asked for", async (t) => {
  for (const before of ["", "no line end"]) {
    const replay = await attached(t, "ls");
    mockSetPaneState(replay.sessionId, PANE);
    t.after(() => mockSetPaneState(replay.sessionId, null));
    seedPromptState(replay.sessionId, { state: "prompt" });
    await replay.feed("");
    assert.equal(isAsked(replay.sessionId), true);
    // It sends both marks ahead of its prompt, and has no key.
    const old = mark("D;0", null) + mark("A", null) + mark("B", null);
    await replay.feed(`\r\n${mark("C", null)}${before}${old}`);
    await replay.feed(`${before && "\r\n"}$ `);
    assert.equal(shellWasLeft(replay.sessionId), true, "it waits for a command, and ^D ends it");
    assert.notEqual(readActiveShellInputLine(replay.sessionId), "$ ");
  }
});

test("a shell that is older than its page is at a prompt when it signs the end of one", async (t) => {
  // A local tab: there is no host to ask. Its size has changed, so zsh has
  // drawn its prompt again, and without the start that a new one has.
  const replay = await attached(t, "echo half", false);
  await replay.feed(again("echo half"));
  assert.equal(readActiveShellInputLine(replay.sessionId), "echo half");
  assert.deepEqual(replacedRows(replay.sessionId), [["live", 3, 3]]);

  const unsigned = await attached(t, "ls", false);
  await unsigned.feed(`\r\x1b[A\x1b[J~/proj\r\n> ${mark("B", null)}ls`);
  assert.equal(readActiveShellInputLine(unsigned.sessionId), null, "any program can print that");
});

test("without the key in its report the first command has no header", async (t) => {
  const replay = await attached(t, "ls");
  await replay.feed(`\r\x1b[A\x1b[J~/proj\r\n> ${mark("B", null)}ls`);
  assert.equal(readActiveShellInputLine(replay.sessionId), "ls");
  assert.deepEqual(replacedRows(replay.sessionId), [], "nothing has proved the mark");
  await replay.feed(`\r\n${mark("C", null)}a\r\n`);
  assert.deepEqual(replacedRows(replay.sessionId), []);
});

test("the box shows what was typed: all rows of a long line, and nothing of a right prompt", async (t) => {
  const long = `echo ${"abcdefghij".repeat(9)}`;
  const wrapped = await attached(t, long);
  await wrapped.feed(`\r\x1b[2A\x1b[J~/proj\r\n> ${mark("B")}${long}`);
  assert.equal(readActiveShellInputLine(wrapped.sessionId), long);
  assert.deepEqual(replacedRows(wrapped.sessionId), [["live", 3, 4]]);

  const clock = `${" ".repeat(70)}[14:11]\x1b[77D`;
  const right = await attached(t, clock);
  await right.feed(again(clock));
  assert.equal(readActiveShellInputLine(right.sessionId), "");
});

test("a prompt that came while the tab was away is asked for once the command before it is over", async (t) => {
  const replay = await openMarkedReplay(
    { shell: "zsh", cols: 80, rows: 24, key: K, steps: [] },
    `found-${++sessions}`,
    { key: K },
  );
  t.after(() => replay.close());
  mockSetPaneState(replay.sessionId, PANE);
  t.after(() => mockSetPaneState(replay.sessionId, null));
  await replay.feed(`${mark("A;v=2;sh=zsh")}$ ${mark("B")}sleep 9\r\n${ran("sleep 9")}`);
  // What says that it has ended is still on its way when the host answers.
  const say = (phase: BlockEvent["phase"]): void =>
    deliverBlockEvent(replay.sessionId, { kind: "block", phase, exit_code: null, command: null, integration: null });
  say("commandEnd");
  say("promptStart");
  replay.terminal.write("$ ");
  say("commandStart");
  seedPromptState(replay.sessionId, { state: "prompt" });
  await replay.feed("");
  assert.equal(isAsked(replay.sessionId), true);
  await replay.feed(`\r\x1b[J$ ${mark("B")}`);
  await replay.feed(`ls\r\n${ran("ls")}a\r\n${ended}`);
  assert.deepEqual(outputs(replay.sessionId), ["", "a"]);
  assert.deepEqual(replacedRows(replay.sessionId), [["header", 0, 0], ["header", 1, 1], ["live", 3, 4]]);
});
