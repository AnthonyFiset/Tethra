// What a control-mode pane hands the terminal, replayed into xterm and the
// block model. These are the eight faults of tmux drawing the screen: the
// bytes below are what the program wrote, which is what `%output` carries.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import { outputs, seenBlocks } from "./blockInspect";
import { openMarkedReplay, type MarkedRecording } from "./blockReplay";
import { RECORDING_KEY } from "./blockRecordingsShell";
import { noteControlSession, withControlClient } from "../controlMode";
import { createTerminal, disposeTerminal, writeTerminal } from "../registry";
import { setSessionMultiplexed } from "../paste";
import { setMultiplexedWidths } from "../unicode";

const encoder = new TextEncoder();

function open(t: TestContext, cols = 80, rows = 24): { id: string; terminal: Terminal } {
  const id = `cc-${Math.random().toString(16).slice(2)}`;
  const { terminal } = createTerminal(id, { onInput: () => undefined, onResize: () => undefined });
  terminal.resize(cols, rows);
  noteControlSession(id);
  t.after(() => disposeTerminal(id));
  return { id, terminal };
}

const write = (id: string, terminal: Terminal, data: string): Promise<void> =>
  new Promise((done) => {
    writeTerminal(id, encoder.encode(data));
    terminal.write("", done);
  });

/** Every row of the normal buffer, including scrollback, trimmed. */
function rowsOf(terminal: Terminal): string[] {
  const buffer = terminal.buffer.normal;
  const rows: string[] = [];
  for (let i = 0; i < buffer.length; i++) {
    rows.push(buffer.getLine(i)?.translateToString(true) ?? "");
  }
  return rows;
}

function columnOf(terminal: Terminal, char: string): number {
  const line = terminal.buffer.active.getLine(terminal.buffer.active.baseY);
  for (let x = 0; x < terminal.cols; x++) if (line?.getCell(x)?.getChars() === char) return x;
  return -1;
}

test("a burst of rows is all there", async (t) => {
  const { id, terminal } = open(t, 40, 10);
  const lines = Array.from({ length: 3000 }, (_, i) => `row ${i + 1}`);
  await write(id, terminal, `${lines.join("\r\n")}\r\n`);
  const text = rowsOf(terminal).join("\n");
  assert.ok(text.includes("row 1"));
  assert.ok(text.includes("row 3000"));
  assert.equal(text.split("row ").length - 1, 3000);
});

test("rows printed before a clear stay in the scrollback", async (t) => {
  const { id, terminal } = open(t, 40, 8);
  const lines = Array.from({ length: 20 }, (_, i) => `kept ${i + 1}`);
  await write(id, terminal, `${lines.join("\r\n")}\r\n\x1b[H\x1b[2J`);
  const text = rowsOf(terminal).join("\n");
  // The rows that had scrolled off are in the terminal's own scrollback.
  // The ones still on the screen are what clear erases.
  assert.ok(text.includes("kept 1"), text);
  assert.equal(text.includes("kept 20"), false);
});

test("a scroll region below the first row keeps its lines", async (t) => {
  const { id, terminal } = open(t, 40, 24);
  let data = "\x1b[8;20r";
  for (let i = 1; i <= 30; i++) data += `region ${i}\r\n`;
  await write(id, terminal, data);
  // xterm keeps a scroll region's newest rows on its screen. The bytes of
  // every row are the Rust replay; here the screen must not be blank.
  const text = rowsOf(terminal).join("\n");
  assert.ok(text.includes("region 30"), text);
  assert.ok(text.includes("region 24"), text);
});

test("a wide line in an odd number of columns stays one line", async (t) => {
  const { id, terminal } = open(t, 9, 6);
  await write(id, terminal, "字字字字字|");
  const first = terminal.buffer.active.getLine(terminal.buffer.active.baseY);
  const second = terminal.buffer.active.getLine(terminal.buffer.active.baseY + 1);
  assert.equal(first?.isWrapped, false);
  assert.equal(second?.isWrapped, true);
  const joined = `${first?.translateToString(true) ?? ""}${second?.translateToString(true) ?? ""}`;
  assert.equal(joined, "字字字字字|");
});

test("Indic scripts stand in the same column as a session without tmux", async (t) => {
  const samples = ["नमस्ते", "নমস্কার", "வணக்கம்", "നമസ്കാരം", "မင်္ဂလာပါ", "ជំរាបសួរ"];
  for (const sample of samples) {
    const direct = open(t, 40, 4);
    await write(direct.id, direct.terminal, `${sample}|`);
    const via = open(t, 40, 4);
    setSessionMultiplexed(via.id, true);
    setMultiplexedWidths(via.id, true);
    noteControlSession(via.id);
    await write(via.id, via.terminal, `${sample}|`);
    assert.equal(columnOf(via.terminal, "|"), columnOf(direct.terminal, "|"), sample);
    assert.ok(columnOf(direct.terminal, "|") > 0, sample);
  }
});

test("clear and a command on one line keep the output and the status", async (t) => {
  const K = `;k=${RECORDING_KEY}\x07`;
  const recording: MarkedRecording = {
    shell: "bash",
    cols: 80,
    rows: 24,
    key: RECORDING_KEY,
    steps: [
      ["", `\x1b]133;A;v=2;sh=bash${K}ready$ \x1b]133;B${K}`],
      ["clear; printf 'hello\\n'\r", `\r\n\x1b[H\x1b[2J\x1b]133;C;cmdline_url=clear%3B%20printf%20'hello'\\n${K}hello\r\n\x1b]133;D;0${K}\x1b]133;A;v=2;sh=bash${K}ready$ \x1b]133;B${K}`],
    ],
  };
  const replay = await openMarkedReplay(recording, "cc-clear");
  noteControlSession(replay.sessionId);
  t.after(() => replay.close());
  await replay.play();
  const blocks = seenBlocks(replay.sessionId);
  assert.match(blocks.at(-1)?.label ?? "", /^clear; printf /);
  assert.equal(blocks.at(-1)?.exit, 0);
  assert.equal(outputs(replay.sessionId).at(-1), "hello");
});

test("a command end after a flood still has its exit status", async (t) => {
  const K = `;k=${RECORDING_KEY}\x07`;
  const body = Array.from({ length: 400 }, (_, i) => `row ${i + 1}`).join("\r\n");
  const recording: MarkedRecording = {
    shell: "bash",
    cols: 80,
    rows: 24,
    key: RECORDING_KEY,
    steps: [
      ["", `\x1b]133;A;v=2;sh=bash${K}ready$ \x1b]133;B${K}`],
      ["seq 400\r", `\r\n\x1b]133;C;cmdline_url=seq%20400${K}${body}\r\n\x1b]133;D;0${K}\x1b]133;A;v=2;sh=bash${K}ready$ \x1b]133;B${K}`],
    ],
  };
  const replay = await openMarkedReplay(recording, "cc-flood");
  noteControlSession(replay.sessionId);
  t.after(() => replay.close());
  await replay.play();
  assert.equal(seenBlocks(replay.sessionId).at(-1)?.exit, 0);
  assert.ok(outputs(replay.sessionId).at(-1)?.includes("row 400"));
});

test("a resize while rows arrive does not drop one", async (t) => {
  const { id, terminal } = open(t, 40, 12);
  const first = Array.from({ length: 1500 }, (_, i) => `row ${i + 1}`);
  await write(id, terminal, `${first.join("\r\n")}\r\n`);
  terminal.resize(81, 40);
  const second = Array.from({ length: 1500 }, (_, i) => `more ${i + 1}`);
  await write(id, terminal, `${second.join("\r\n")}\r\n`);
  const text = rowsOf(terminal).join("\n");
  assert.ok(text.includes("row 1"));
  assert.ok(text.includes("row 1500"));
  assert.ok(text.includes("more 1"));
  assert.ok(text.includes("more 1500"));
});

test("a program that takes the screen and gives it back leaves the rows", async (t) => {
  const { id, terminal } = open(t, 40, 12);
  await write(id, terminal, "kept\r\n\x1b[?1049hPAGE\x1b[?1049l");
  assert.equal(terminal.buffer.active.type, "normal");
  const text = rowsOf(terminal).join("\n");
  assert.ok(text.includes("kept"), text);
  assert.equal(text.includes("PAGE"), false);
});

test("a pager's pages stay off the scrollback when the connection ends", async (t) => {
  const { id, terminal } = open(t, 40, 12);
  await write(id, terminal, "kept\r\n\x1b[?1049hPAGE one\r\nPAGE two");
  assert.equal(terminal.buffer.active.type, "alternate");
  const primary = rowsOf(terminal).join("\n");
  assert.ok(primary.includes("kept"));
  assert.equal(primary.includes("PAGE"), false);
});

test("scrollback from an attach is in the terminal before the new output", async (t) => {
  const { id, terminal } = open(t, 40, 8);
  const past = Array.from({ length: 40 }, (_, i) => `past ${i + 1}`);
  // What capture-pane -e -p -S - hands the terminal, then the next live line.
  await write(id, terminal, `${past.join("\r\n")}\r\nready> `);
  const text = rowsOf(terminal).join("\n");
  assert.ok(text.includes("past 1"), text);
  assert.ok(text.includes("past 40"), text);
  assert.ok(text.includes("ready>"), text);
});

test("rows held across a pause are on screen, not a blank continue", async (t) => {
  const { id, terminal } = open(t, 40, 8);
  await write(id, terminal, "shown\r\n");
  // The model resets, then draws the capture, and only then tells tmux to continue.
  await write(id, terminal, "\x1bcheld one\r\nheld two\r\n");
  const text = rowsOf(terminal).join("\n");
  assert.ok(text.includes("held one"), text);
  assert.ok(text.includes("held two"), text);
  assert.equal(text.trim().length > 0, true);
});

test("the project script's client is control mode once, and only that line", () => {
  const script = "tmux -L tethra -u -f \"$_tc\" new-session -A -s x\ntmux -L tethra source-file x\n";
  const once = withControlClient(script);
  assert.match(once, /tmux -L tethra -u -CC -f /);
  assert.equal(once.includes("tmux -L tethra -u -f "), false);
  assert.match(once, /tmux -L tethra source-file/);
  assert.equal(withControlClient(once), once);
});
