// unicode.ts in the app's own terminal: the widths follow the session.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import type { Terminal } from "@xterm/xterm";

import { resetPref, setPref } from "../../lib/prefs";
import { getBlockChromeSnapshot, getBlockText } from "../blocks";
import { setSessionMultiplexed } from "../paste";
import { createTerminal, disposeTerminal, writeTerminal } from "../registry";
import { widthsOpened } from "../unicode";
import { RECORDING_KEY } from "./blockRecordingsShell";
import { openMarkedReplay } from "./blockReplay";
import { DRAWN_AGAIN, PRINTED, SCREEN } from "./tmuxWidthRecording";

const FAMILY = "👨\u200d👩\u200d👧";
const THUMB = "👍🏽";
const FLAG = "🇺🇸";
const HEART = "❤\ufe0f";

let opened = 0;

function open(t: TestContext, { tmux = false, cols = 40, rows = 40 } = {}): {
  id: string;
  terminal: Terminal;
} {
  const id = `unicode-${++opened}`;
  const { terminal } = createTerminal(id, { onInput: () => undefined, onResize: () => undefined });
  terminal.resize(cols, rows);
  if (tmux) setSessionMultiplexed(id, true);
  t.after(() => disposeTerminal(id));
  return { id, terminal };
}

const write = (terminal: Terminal, data: string | Uint8Array): Promise<void> =>
  new Promise((done) => terminal.write(data, done));

/** The column of `char` in a row of the screen. */
function column(terminal: Terminal, row: number, char = "|"): number {
  const { active } = terminal.buffer;
  const line = active.getLine(active.baseY + row);
  for (let x = 0; x < terminal.cols; x++) if (line?.getCell(x)?.getChars() === char) return x;
  return -1;
}

const text = (terminal: Terminal, row: number): string =>
  terminal.buffer.active.getLine(terminal.buffer.active.baseY + row)?.translateToString(true) ?? "";

/** The rows whose bar is not in the column tmux wrote at their end. */
function strayed(terminal: Terminal): string[] {
  const out: string[] = [];
  for (let row = 0; row < 22; row++) {
    const told = /(\d+)\s*$/.exec(SCREEN.split("\n")[row]);
    assert.ok(told, `row ${row} has no number`);
    const found = column(terminal, row);
    if (found + 1 !== Number(told[1])) out.push(`${text(terminal, row)} bar ${found}`);
  }
  return out;
}

const ROWS = SCREEN.split("\n").map((row) => row.trimEnd());
/**
 * Two rows end in an emoji that became wide in the last column. tmux writes
 * its first code point there, and nothing when it draws the screen afresh.
 */
const LIVE = ROWS.map((row) => row.replace(/^(\.{39})([^.])[^.]*$/u, "$1$2"));
const AFRESH = ROWS.map((row) => row.replace(/^(\.{39})[^.]+$/, "$1"));

const rows = (terminal: Terminal): string[] =>
  ROWS.map((_, row) => text(terminal, row).trimEnd());

for (const [name, bytes, screen] of [
  ["as it was printed", PRINTED, LIVE],
  ["as tmux draws it afresh", DRAWN_AGAIN, AFRESH],
] as const) {
  test(`a screen of emoji from tmux, ${name}, is the screen tmux has`, async (t) => {
    const { terminal } = open(t, { tmux: true });
    await write(terminal, bytes);
    assert.deepEqual(strayed(terminal), []);
    assert.deepEqual(rows(terminal), screen);
  });
}

test("where tmux cuts its output changes nothing", async (t) => {
  const bytes = new TextEncoder().encode(DRAWN_AGAIN);
  const { id, terminal } = open(t, { tmux: true });
  for (const byte of bytes) writeTerminal(id, Uint8Array.of(byte));
  await write(terminal, "");
  assert.deepEqual(strayed(terminal), []);
  assert.deepEqual(rows(terminal), AFRESH);
});

test("a direct session counts code points, as zsh and bash do", async (t) => {
  const { terminal } = open(t);
  await write(terminal, [FAMILY, THUMB, FLAG, HEART].map((s) => `A${s}|`).join("\r\n"));
  // Measured: zsh 5.9 and the C library of macOS count 6 and 4 here.
  assert.deepEqual([0, 1, 2, 3].map((row) => column(terminal, row)), [7, 5, 3, 2]);
});

test("the preference asks for the widths of tmux in every session, at once", async (t) => {
  t.after(() => resetPref("unicodeWidths"));
  const { terminal } = open(t);
  await write(terminal, `A${FAMILY}|\r\n`);
  setPref("unicodeWidths", "clusters");
  await write(terminal, `A${FAMILY}|\r\n`);
  setPref("unicodeWidths", "legacy");
  await write(terminal, `A${FAMILY}|`);
  assert.deepEqual([0, 1, 2].map((row) => column(terminal, row)), [7, 3, 7]);
});

test("the alternate screen is never the app's tmux: code points are counted", async (t) => {
  const { terminal } = open(t, { tmux: true });
  await write(terminal, `\u001b[?1049h\u001b[HA${THUMB}|`);
  assert.equal(column(terminal, 0), 5);
  await write(terminal, `\u001b[?1049l\u001b[HA${THUMB}|`);
  assert.equal(column(terminal, 0), 3);
});

test("an emoji that becomes wide in the last column of the last row scrolls nothing", async (t) => {
  for (const emoji of [HEART, FLAG]) {
    const { terminal } = open(t, { tmux: true, cols: 10, rows: 3 });
    await write(terminal, `first\u001b[3;10H${emoji}`);
    assert.equal(text(terminal, 0), "first");
    assert.equal(terminal.buffer.active.baseY, 0);
    assert.equal(terminal.buffer.active.getLine(2)?.getCell(9)?.getChars(), emoji);
  }
});

test("another width of the terminal keeps an emoji whole, and gives the row back", async (t) => {
  const { terminal } = open(t, { tmux: true, cols: 20, rows: 6 });
  const row = `one ${FAMILY} two ${THUMB} three`;
  await write(terminal, `${row}\r\n$ `);
  // Each of these widths puts the edge at another place, inside an emoji too.
  for (const cols of [13, 12, 11, 6, 5, 4]) {
    terminal.resize(cols, 6);
    const { active } = terminal.buffer;
    let whole = "";
    for (let y = 0; y < active.length; y++) {
      const line = active.getLine(y);
      if (y > 0 && !line?.isWrapped) break;
      for (let x = 0; x < cols; x++) whole += line?.getCell(x)?.getChars() ?? "";
    }
    assert.equal(whole, row.replaceAll(" ", " "), `${cols} columns`);
  }
  terminal.resize(20, 6);
  assert.equal(text(terminal, 0), row);
});

test("xterm is given a joiner once, when the terminal is open and has shown an emoji that needs it", async (t) => {
  for (const first of ["opened", "printed"] as const) {
    const { id, terminal } = open(t);
    let joiners = 0;
    terminal.registerCharacterJoiner = () => (joiners += 1);
    const printed = (): Promise<void> => write(terminal, `${THUMB} ${FAMILY} ${FLAG}`);
    await write(terminal, "plain text │ 日本 😀 ❤\ufe0f \u2014\r\n");
    if (first === "opened") widthsOpened(id);
    else await printed();
    assert.equal(joiners, 0, `${first} first`);
    if (first === "opened") await printed();
    else widthsOpened(id);
    assert.equal(joiners, 1, `${first} first`);
    await printed();
    assert.equal(joiners, 1, `${first} first`);
  }
});

for (const tmux of [false, true]) {
  test(`the text a block copies has its emoji whole, ${tmux ? "in" : "outside"} tmux`, async (t) => {
    const mark = (body: string): string => `\u001b]133;${body};k=${RECORDING_KEY}\u0007`;
    const ask = mark("A;v=2;sh=zsh") + "$ " + mark("B");
    const replay = await openMarkedReplay(
      { shell: "zsh", cols: 20, rows: 24, key: RECORDING_KEY, steps: [] },
      `unicode-block-${tmux}`,
      { key: RECORDING_KEY },
    );
    t.after(() => replay.close());
    setSessionMultiplexed(replay.sessionId, tmux);
    // The second line is longer than a row, with an emoji where it wraps.
    const output = [`${FAMILY} a family`, `0123456789012345678${THUMB}${FLAG} and on`, `${HEART} done`];
    await replay.feed(
      `${ask}list\r\n${mark("C;cmdline_url=list")}${output.join("\r\n")}\r\n${mark("D;0")}${ask}`,
    );
    const block = getBlockChromeSnapshot(replay.sessionId)?.blocks.find((b) => b.entry === "command");
    assert.ok(block);
    assert.equal(getBlockText(replay.sessionId, block.id, "output")?.text, output.join("\n"));
  });
}
