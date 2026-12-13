// Bursts of output as a real tmux 3.7b passes them on, played into the real
// xterm.js through the real registry: the rows tmux left out are put back from
// what it has kept. `missingRowsRecordings.json` was written by a recorder, in a
// terminal of 40 columns by 12 rows: every byte the client of tmux got, as
// Latin-1, the changes of its size in between, and the answer of `capture-pane`
// at the end and before such a change, as the backend hands it over.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import type { KeptRowsDto } from "../../lib/generated/KeptRowsDto";
import { mockKeptRows } from "../../lib/ipc.mock";
import { noteClearAsked } from "../erasing";
import { type Filler, installMissingRows, noteCut, rowsMissing, rowsSettled, setSessionMux } from "../missingRows";
import { getNotices } from "../notices";
import { setSessionMultiplexed } from "../paste";
import { createTerminal, disposeTerminal, writeTerminal } from "../registry";
import { lendWidths } from "../unicode";
import { RECORDING_KEY } from "./blockRecordingsShell";
import { openMarkedReplay } from "./blockReplay";
import recorded from "./missingRowsRecordings.json";

interface Recording {
  steps: (string | number[] | KeptRowsDto)[];
  kept: KeptRowsDto;
}
const RECORDINGS = recorded as unknown as Record<string, Recording>;
const bytes = (text: string): Uint8Array => Uint8Array.from(text, (char) => char.charCodeAt(0));

const textOf = (terminal: Terminal): string[] => {
  const { normal } = terminal.buffer;
  const rows = Array.from({ length: normal.length }, (_, row) =>
    (normal.getLine(row)?.translateToString(true) ?? "").trimEnd(),
  );
  while (rows.at(-1) === "") rows.pop();
  return rows;
};
const parsed = (terminal: Terminal): Promise<void> =>
  new Promise((resolve) => terminal.write("", resolve));

let opened = 0;
function open(t: TestContext, mux: string | null, scrollback = 5000): { id: string; terminal: Terminal } {
  const id = `missing-${++opened}`;
  const { terminal } = createTerminal(id, { onInput: () => undefined, onResize: () => undefined });
  t.after(() => disposeTerminal(id));
  terminal.options.scrollback = scrollback;
  terminal.resize(40, 12);
  setSessionMultiplexed(id, true);
  setSessionMux(id, mux);
  return { id, terminal };
}

async function play(
  { id, terminal }: ReturnType<typeof open>,
  steps: Recording["steps"],
  size = 700,
): Promise<void> {
  for (const step of steps) {
    if (typeof step === "string") {
      const all = bytes(step);
      for (let at = 0; at < all.length; at += size) writeTerminal(id, all.subarray(at, at + size));
    } else if (Array.isArray(step)) {
      await parsed(terminal);
      terminal.resize(step[0], step[1]);
    } else {
      mockKeptRows(() => step);
      await rowsSettled(id);
    }
  }
  await parsed(terminal);
}

/** Every row tmux has kept, as this terminal draws it. */
async function keptRows(id: string, { cols, text }: KeptRowsDto): Promise<string[]> {
  const terminal = new Terminal({ cols, rows: 1, scrollback: 100_000, allowProposedApi: true });
  lendWidths(id, terminal);
  await new Promise<void>((resolve) => terminal.write(text, resolve));
  const rows = textOf(terminal);
  terminal.dispose();
  return rows;
}

for (const [name, { steps, kept }] of Object.entries(RECORDINGS)) {
  test(`a burst through tmux arrives whole: ${name}`, async (t) => {
    mockKeptRows(() => kept);
    const without = open(t, null);
    await play(without, steps);
    const all = await keptRows(without.id, kept);
    const holes = textOf(without.terminal);
    assert.notDeepEqual(holes.slice(-all.length), all.slice(-holes.length), "tmux has left rows out");

    for (const size of [1, 37, 700, 100_000]) {
      const session = open(t, "rig");
      await play(session, steps, size);
      const asked = mockKeptRows(() => kept);
      await rowsSettled(session.id);
      const rows = textOf(session.terminal);
      const same = (count: number): void =>
        assert.deepEqual(rows.slice(-count), all.slice(-count), name);
      if (name === "a screen that was cleared") {
        // tmux keeps what was on the screen then. Here it has gone with it.
        const start = rows.indexOf("row 1");
        assert.deepEqual(rows.slice(0, start), all.slice(0, start));
        const first = rows.slice(start, rows.lastIndexOf("$ cat short"));
        assert.deepEqual(first, all.slice(all.indexOf("row 1")).slice(0, first.length));
        assert.equal(first.at(-1), "row 289");
        same(302);
      } else if (name === "history that is full") {
        // What tmux has dropped, it cannot give back.
        same(all.length);
        assert.ok(rowsMissing(session.id, 0, 20));
        assert.equal(rowsMissing(session.id, rows.length - all.length, Infinity), false);
        continue;
      } else {
        same(Math.max(all.length, rows.length));
      }
      assert.equal(rowsMissing(session.id, 0, Infinity), false);
      assert.equal(asked.length, 1, "one question for all of them");
      assert.ok(asked[0].rows <= 5000);
    }
  });
}

/** Rows in colour, and a terminal that got only the first ones: tmux threw the
 * rest away because its client was too slow, and drew the screen anew. */
const thrownAway = (): { steps: string; kept: KeptRowsDto } => {
  const row = (i: number): string => `\x1b[36mline ${i} of them\x1b[39m`;
  const rows = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => row(from + i));
  const screen = rows(189, 200).join("\x1b[K\r\n").slice("\x1b[36m".length);
  return {
    steps: `${rows(0, 80).join("\r\n")}\x1b[?25l\x1b[36m\x1b[H${screen}\x1b[K\r\n$ \x1b[K\x1b[?25h`,
    kept: {
      cols: 40,
      rows: 12,
      above: 189,
      history: 189,
      whole: true,
      fullScreen: false,
      text: `${rows(0, 200).join("\r\n")}\r\n$ `,
    },
  };
};

test("rows that tmux threw away come back, also where the new screen begins in colour", async (t) => {
  const { steps, kept } = thrownAway();
  const session = open(t, "rig");
  mockKeptRows(() => kept);
  await play(session, [steps]);
  await rowsSettled(session.id);
  assert.deepEqual(textOf(session.terminal), await keptRows(session.id, kept));
  assert.equal(rowsMissing(session.id, 0, Infinity), false);
});

/** What tmux answers while these rows are all there is. */
const answering = (all: readonly string[]) => (_id: string, rows: number): KeptRowsDto => {
  const history = all.length - 12;
  const above = Math.min(rows, history);
  const text = all.slice(history - above).join("\r\n");
  return { cols: 40, rows: 12, above, history, whole: above === history, fullScreen: false, text };
};
/** What tmux sends of `all` from row `from` on when it passes on the first
 * ones up to row `to` and the last screen. */
const passedOn = (all: readonly string[], from: number, to: number): string => {
  const screen = all.slice(-12).map((row) => `${row}\x1b[K`);
  return `\r\n${all.slice(from, to).join("\r\n")}\r\n\x1b[12;1H${"\n".repeat(30)}\x1b[H${screen.join("\r\n")}`;
};

test("output that prints the same rows again and again is not taken for shorter than it was", async (t) => {
  const once = Array.from({ length: 1100 }, (_, i) => `row ${i}`);
  const all = ["$ cat it it it", ...once, ...once, ...once];
  const session = open(t, "rig");
  const asked = mockKeptRows(answering(all));
  await play(session, [all[0], passedOn(all, 1, 900)]);
  await rowsSettled(session.id);
  assert.deepEqual(textOf(session.terminal), all);
  assert.equal(rowsMissing(session.id, 0, Infinity), false);
  assert.deepEqual(asked.map(({ rows }) => rows), [1000, 5000]);
});

test("nor where the same rows were there before", async (t) => {
  const once = Array.from({ length: 600 }, (_, i) => `row ${i}`);
  const first = ["$ cat it; sleep 1; cat it it", ...once, ""];
  const all = [...first.slice(0, -1), ...once, ...once, "$ "];
  const session = open(t, "rig");
  mockKeptRows(answering(first));
  await play(session, [first[0], passedOn(first, 1, 100)]);
  await rowsSettled(session.id);
  assert.deepEqual(textOf(session.terminal), first.slice(0, -1));
  await new Promise((resolve) => setTimeout(resolve, 320));
  mockKeptRows(answering(all));
  await play(session, [passedOn(all, 601, 660).slice(2)]);
  await rowsSettled(session.id);
  const rows = textOf(session.terminal);
  assert.equal(rows.length, all.length);
  assert.deepEqual(rows, all.map((row) => row.trimEnd()));
});

test("a terminal without tmux asks nothing, and is written to as before", async (t) => {
  const asked = mockKeptRows(() => RECORDINGS["short rows"].kept);
  const session = open(t, null);
  await play(session, RECORDINGS["short rows"].steps);
  await rowsSettled(session.id);
  assert.equal(asked.length, 0);
  assert.equal(rowsMissing(session.id, 0, Infinity), false);
});

test("output that comes line by line asks nothing", async (t) => {
  const asked = mockKeptRows(() => null);
  const session = open(t, "rig");
  for (let i = 0; i < 400; i++) writeTerminal(session.id, bytes(`line ${i}\x1b[K\r\n`));
  await rowsSettled(session.id);
  assert.equal(asked.length, 0);
});

test("nothing is put in, and the app says so, when tmux shows something else or nobody answers", async (t) => {
  const { steps, kept } = RECORDINGS["short rows"];
  const others: Record<string, KeptRowsDto | null> = {
    "no session": null,
    "another width": { ...kept, cols: 39 },
    "another height": { ...kept, rows: 13 },
    "a row too few": { ...kept, above: kept.above + 1 },
    "another screen": { ...kept, text: kept.text.replace("row 295", "row 2!5") },
    "rows that are not those": { ...kept, text: kept.text.replace(/row \d\r/g, "other\r").replace(/row 1?\d\d\r/g, "other\r") },
  };
  for (const [name, answer] of Object.entries(others)) {
    const asked = mockKeptRows(() => answer);
    const session = open(t, "rig");
    await play(session, steps);
    const before = textOf(session.terminal);
    for (let i = 0; i < 5; i++) await rowsSettled(session.id, 60);
    if (name !== "rows that are not those") assert.deepEqual(textOf(session.terminal), before, name);
    assert.ok(rowsMissing(session.id, 0, Infinity), name);
    assert.ok(asked.length >= 1 && asked.length <= 3, `${name}: ${asked.length} questions`);
    assert.ok(getNotices(session.id).some(({ key }) => key === "rowsMissing"), name);
  }
});

test("rows that tmux never had one above the other are left alone", async (t) => {
  const { steps, kept } = RECORDINGS["short rows"];
  mockKeptRows(() => kept);
  const session = open(t, "rig");
  const [all] = steps as string[];
  const half = all.lastIndexOf("\x1b[H");
  writeTerminal(session.id, bytes(all.slice(0, half)));
  noteCut(session.id);
  writeTerminal(session.id, bytes(all.slice(half)));
  await rowsSettled(session.id, 100);
  await parsed(session.terminal);
  const rows = textOf(session.terminal);
  assert.ok(rows.length < 200, `${rows.length} rows`);
  assert.ok(rowsMissing(session.id, 0, Infinity));
});

test("where the connection was lost the app does not say that output came too fast", async (t) => {
  const { steps, kept } = thrownAway();
  mockKeptRows(() => kept);
  const session = open(t, "rig");
  const anew = steps.indexOf("\x1b[?25l");
  writeTerminal(session.id, bytes(steps.slice(0, anew)));
  noteCut(session.id);
  writeTerminal(session.id, bytes(steps.slice(anew)));
  await rowsSettled(session.id);
  // The line of the app that stands there says why.
  assert.ok(rowsMissing(session.id, 0, Infinity));
  assert.deepEqual(getNotices(session.id), []);
});

test("blank rows that only this terminal has above its screen are no output that is missing", async (t) => {
  // The window loses rows while the cursor is on the last one, before tmux has
  // drawn anything. Then it draws the screen for each thing it is set to.
  const session = open(t, "rig");
  const { id, terminal } = session;
  const drawn = `\x1b[?25l\x1b[H$ \x1b[K${"\r\n\x1b[K".repeat(9)}\x1b[1;3H\x1b[?25h`;
  // Before its prompt zsh writes a row of blanks, for output without a line end.
  await play(session, [`\x1b[1;1H${" ".repeat(40)}\x1b[12;1H`, [40, 10], drawn.repeat(20)]);
  assert.equal(terminal.buffer.normal.baseY, 2);
  // zsh clears the screen for each new size, and tmux keeps that prompt.
  const text = `\r\n$ \r\n$ ${"\r\n".repeat(9)}`;
  mockKeptRows(() => ({ cols: 40, rows: 10, above: 2, history: 2, whole: true, fullScreen: false, text }));
  for (let times = 0; times < 4; times++) await rowsSettled(id);
  assert.equal(rowsMissing(id, 0, Infinity), false);
  assert.deepEqual(getNotices(id), []);
});

test("nothing is missing below the line of a lost connection where tmux draws its screen once more", async (t) => {
  const line = (i: number): string => `line ${i} of the output`;
  const lines = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => line(from + i));
  const screen = (from: number): string =>
    `\x1b[?25l\x1b[H${lines(from, from + 11).join("\x1b[K\r\n")}\x1b[K\r\n\x1b[K\x1b[?25h`;
  const session = open(t, "rig");
  const { id, terminal } = session;
  const say = (text: string): void => writeTerminal(id, bytes(text));
  for (const row of lines(0, 80)) say(`${row}\r\n`);
  // What the app does when the tab is connected again, and then tmux.
  say(`\x1b[12;1H${"\n".repeat(12)}\x1b[1;1H`);
  noteCut(id);
  say("Reconnected. Output may be missing here.\x1b[K\x1b[12;1H\n\x1b[1;1H");
  noteCut(id);
  say(`\x1b[H\x1b[2J${screen(100)}`);
  for (const row of lines(111, 200)) say(`${row}\r\n`);
  // Its client has not told it what terminal it is: after a while it draws all anew.
  say(screen(189));
  say(`${line(200)}\r\n`);
  const text = `${lines(0, 201).join("\r\n")}\r\n`;
  mockKeptRows(() => ({ cols: 40, rows: 12, above: 190, history: 190, whole: true, fullScreen: false, text }));
  await rowsSettled(id);
  await parsed(terminal);
  const rows = textOf(terminal);
  const cut = rows.findIndex((row) => row.startsWith("Reconnected"));
  assert.deepEqual(rows.slice(cut + 1), lines(100, 201));
  assert.equal(rowsMissing(id, cut + 1, Infinity), false);
  assert.deepEqual(getNotices(id), []);
});

test("after a connection that missed nothing, rows are still found that are older than it", async (t) => {
  const line = (i: number): string => `line ${i} of the output`;
  const lines = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => line(from + i));
  const screen = (from: number): string =>
    `\x1b[?25l\x1b[H${lines(from, from + 11).join("\x1b[K\r\n")}\x1b[K\r\n\x1b[K\x1b[?25h`;
  const session = open(t, "rig");
  const { id, terminal } = session;
  const say = (text: string): void => writeTerminal(id, bytes(text));
  const kept = (count: number): KeptRowsDto => ({
    cols: 40,
    rows: 12,
    above: count - 11,
    history: count - 11,
    whole: true,
    fullScreen: false,
    text: `${lines(0, count).join("\r\n")}\r\n`,
  });
  // A lot at once: tmux throws some of it away and draws its screen.
  for (const row of lines(0, 80)) say(`${row}\r\n`);
  say(screen(189));
  mockKeptRows(() => kept(200));
  await rowsSettled(id);
  assert.deepEqual(textOf(terminal), lines(0, 200));
  // Another client, which clears the screen before it draws the same one.
  say(`\x1b[1;1H\x1b[H\x1b[2J${screen(189)}`);
  for (const row of lines(200, 280)) say(`${row}\r\n`);
  say(screen(389));
  mockKeptRows(() => kept(400));
  await rowsSettled(id);
  assert.deepEqual(textOf(terminal), lines(0, 400));
  assert.equal(rowsMissing(id, 0, Infinity), false);
});

test("a hole below a lost connection is closed too where tmux has kept a lot", async (t) => {
  const line = (i: number): string => `line ${i} of the output`;
  const lines = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => line(from + i));
  const screen = (from: number): string =>
    `\x1b[?25l\x1b[H${lines(from, from + 11).join("\x1b[K\r\n")}\x1b[K\r\n\x1b[K\x1b[?25h`;
  const session = open(t, "rig");
  const { id, terminal } = session;
  const say = (text: string): void => writeTerminal(id, bytes(text));
  say(`${lines(0, 3000).join("\r\n")}\r\n`);
  say(`\x1b[12;1H${"\n".repeat(12)}\x1b[1;1H`);
  noteCut(id);
  say("Reconnected. Output may be missing here.\x1b[K\x1b[12;1H\n\x1b[1;1H");
  noteCut(id);
  say(`\x1b[H\x1b[2J${screen(3010)}`);
  // tmux throws some of this away, and draws its screen.
  for (const row of lines(3021, 3080)) say(`${row}\r\n`);
  say(screen(3189));
  const asked: number[] = [];
  mockKeptRows((_, rows) => {
    asked.push(rows);
    const above = Math.min(rows, 3189);
    const text = `${lines(3189 - above, 3200).join("\r\n")}\r\n`;
    return { cols: 40, rows: 12, above, history: 3189, whole: above === 3189, fullScreen: false, text };
  });
  await rowsSettled(id);
  await parsed(terminal);
  const rows = textOf(terminal);
  const cut = rows.findIndex((row) => row.startsWith("Reconnected"));
  assert.deepEqual(rows.slice(cut + 1), lines(3010, 3200));
  assert.deepEqual(asked, [1000, 5000]);
  assert.equal(rowsMissing(id, cut + 1, Infinity), false);
  assert.deepEqual(getNotices(id), []);
});

for (const program of [false, true]) {
  const title = "a hole is found below a lost connection, also after Ctrl+L";
  test(`${title}${program ? " and a program that had the whole window" : ""}`, async (t) => {
    const mark = (body: string): string => `\x1b]133;${body};k=${RECORDING_KEY}\x07`;
    const prompt = "rig@rig ~ % ";
    const shown = `${mark("A;v=2;sh=zsh")}${prompt}${mark("B")}`;
    const line = (i: number): string => `line ${i} of the output`;
    const lines = (from: number, to: number): string[] => Array.from({ length: to - from }, (_, i) => line(from + i));
    const id = `missing-${++opened}`;
    const session = await openMarkedReplay({ shell: "zsh", cols: 40, rows: 12, key: RECORDING_KEY, steps: [] }, id);
    t.after(() => session.close());
    setSessionMultiplexed(id, true);
    setSessionMux(id, "rig");
    const { terminal, feed } = session;
    const tmux = [...lines(0, 60), prompt.trimEnd()];
    await feed(`${lines(0, 50).join("\r\n")}\r\n`);
    // What the app does when the tab is connected again, and then tmux.
    await feed(`\x1b[12;1H${"\n".repeat(12)}\x1b[1;1H`);
    noteCut(id);
    await feed("Output may be missing here.\x1b[K\x1b[12;1H\n\x1b[1;1H");
    noteCut(id);
    await feed(`\x1b[H\x1b[2J${lines(50, 60).join("\r\n")}\r\n${shown}`);
    // As tmux draws it. It keeps the prompt that was cleared, and this terminal does not.
    for (let times = 0; times < 2; times++) {
      noteClearAsked(id);
      await feed(`\x1b[2;1H\x1b[J\x1b[H\x1b[K${shown}`);
    }
    // It is higher for as long as the prompt box is hidden, and as wide.
    if (program) for (const rows of [15, 12]) terminal.resize(40, rows);
    tmux.push(prompt.trimEnd(), `${prompt}print`, ...lines(100, 300));
    // Output of which tmux passes rows over, and draws the last ones.
    await feed(`print\r\n${mark("C;cmdline_url=print")}${lines(100, 180).join("\r\n")}\r\n`);
    const last = `${lines(289, 300).join("\x1b[K\r\n")}\x1b[K\r\n\x1b[K`;
    writeTerminal(id, bytes(`\x1b[?25l\x1b[H${last}\x1b[?25h`));
    const text = `${tmux.join("\r\n")}\r\n`;
    mockKeptRows(() => ({ cols: 40, rows: 12, above: tmux.length - 11, history: tmux.length - 11, whole: true, fullScreen: false, text }));
    await rowsSettled(id);
    await parsed(terminal);
    const rows = textOf(terminal);
    assert.deepEqual(rows.slice(rows.indexOf(line(100))), lines(100, 300));
    assert.equal(rowsMissing(id, rows.indexOf(line(100)), Infinity), false);
    assert.deepEqual(getNotices(id), []);
  });
}

test("the rows in view stay", async (t) => {
  const { steps, kept } = RECORDINGS["two bursts"];
  mockKeptRows(() => kept);
  const session = open(t, "rig");
  await play(session, steps);
  const { terminal } = session;
  const { active } = terminal.buffer;
  const row = textOf(terminal).lastIndexOf("row 300");
  terminal.scrollToLine(row - 3);
  const view = (): string[] => textOf(terminal).slice(active.viewportY, active.viewportY + 4);
  const before = view();
  const length = active.length;
  await rowsSettled(session.id);
  assert.ok(active.length > length + 100);
  assert.deepEqual(view(), before);
});

test("a full terminal drops its oldest rows for those that are put in, and markers stay on theirs", async (t) => {
  const { steps, kept } = RECORDINGS["two bursts"];
  mockKeptRows(() => kept);
  const session = open(t, "rig", 200);
  await play(session, steps);
  const { terminal } = session;
  const { active } = terminal.buffer;
  const markers = [1, 5, 11, 12].map((up) => {
    const marker = terminal.registerMarker(-up);
    return { marker, text: textOf(terminal)[marker.line] };
  });
  await rowsSettled(session.id);
  const all = await keptRows(session.id, kept);
  assert.equal(active.length, 212);
  assert.deepEqual(textOf(terminal), all.slice(-textOf(terminal).length));
  for (const { marker, text } of markers) {
    // One of them is the row that had come only in part.
    assert.ok(marker.isDisposed || textOf(terminal)[marker.line].startsWith(text));
  }
  assert.ok(!markers[0].marker.isDisposed);
  writeTerminal(session.id, bytes("\r\nmore\r\nand more"));
  await parsed(terminal);
  assert.deepEqual(textOf(terminal).slice(-3), [all.at(-1), "more", "and more"]);
  assert.equal(active.length, 212);
});

test("what comes from the host while the answer is on its way stays below the rows that are put in", async (t) => {
  const { steps, kept } = RECORDINGS["short rows"];
  let late: (() => void) | undefined;
  const session = open(t, "rig");
  mockKeptRows(() => {
    late?.();
    return kept;
  });
  await play(session, steps);
  late = () => {
    writeTerminal(session.id, bytes("ls\r\nfile\r\n$ "));
    late = undefined;
  };
  // The screen is another one by then: that answer is of no use.
  await rowsSettled(session.id, 60);
  assert.ok(rowsMissing(session.id, 0, Infinity));
  const next = kept.text.replace(/\$ $|\$$/, "$ ls\r\nfile\r\n$ ");
  mockKeptRows(() => ({ ...kept, above: kept.above + 2, text: next }));
  await rowsSettled(session.id);
  assert.deepEqual(textOf(session.terminal), await keptRows(session.id, { ...kept, text: next }));
});

test("a place is not given up because output comes faster than the answers", async (t) => {
  const { steps, kept } = RECORDINGS["short rows"];
  const session = open(t, "rig");
  let now = kept;
  let ticks = 0;
  const asked = mockKeptRows(() => {
    const answer = now;
    // A program goes on while the answer is on its way.
    if (++ticks <= 5) {
      writeTerminal(session.id, bytes(`tick ${ticks}\r\n`));
      now = { ...now, above: now.above + 1, history: now.history + 1, text: `${now.text}tick ${ticks}\r\n` };
    }
    return answer;
  });
  await play(session, steps);
  for (let i = 0; i < 5; i++) await rowsSettled(session.id, 60);
  assert.ok(rowsMissing(session.id, 0, Infinity));
  assert.deepEqual(getNotices(session.id), []);
  await rowsSettled(session.id);
  assert.equal(asked.length, 6);
  assert.deepEqual(textOf(session.terminal), await keptRows(session.id, now));
  assert.equal(rowsMissing(session.id, 0, Infinity), false);
});

test("the pauses get longer while the answers come too late", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 1_000_000 });
  const { steps, kept } = RECORDINGS["short rows"];
  const session = open(t, "rig");
  const asked: number[] = [];
  const turn = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));
  mockKeptRows(() => {
    asked.push(Date.now());
    writeTerminal(session.id, bytes(`tick ${asked.length}\r\n`));
    return kept;
  });
  for (const step of steps) writeTerminal(session.id, bytes(step as string));
  for (let i = 0; i < 8000; i++) {
    t.mock.timers.tick(10);
    await turn();
  }
  const pauses = asked.slice(1).map((at, i) => at - asked[i]);
  assert.ok(pauses.length >= 3, `${pauses}`);
  for (let i = 1; i < 3; i++) assert.ok(pauses[i] > 1.5 * pauses[i - 1], `${pauses}`);
});

test("where nobody answered, the host is asked once more with later output", async (t) => {
  const { steps, kept } = RECORDINGS["short rows"];
  t.mock.timers.enable({ apis: ["Date"], now: 1_000_000 });
  const session = open(t, "rig");
  await play(session, steps);
  t.mock.timers.tick(1000);
  const refused = mockKeptRows(() => {
    throw new Error("the vault is locked");
  });
  for (let i = 0; i < 5; i++) await rowsSettled(session.id, 60);
  assert.equal(refused.length, 3);
  assert.equal(getNotices(session.id).filter(({ key }) => key === "rowsMissing").length, 1);
  const asked = mockKeptRows(() => kept);
  await rowsSettled(session.id, 60);
  assert.equal(asked.length, 0, "not at once");
  t.mock.timers.tick(5000);
  await rowsSettled(session.id);
  assert.equal(asked.length, 1);
  assert.deepEqual(textOf(session.terminal), await keptRows(session.id, kept));
});

test("no terminal is made of a size that only the host says", async (t) => {
  const { steps, kept } = RECORDINGS["short rows"];
  const session = open(t, "rig");
  mockKeptRows(() => ({ ...kept, cols: 200_000 }));
  await play(session, steps);
  const before = process.memoryUsage().arrayBuffers;
  let most = 0;
  const look = setInterval(() => (most = Math.max(most, process.memoryUsage().arrayBuffers - before)), 1);
  await rowsSettled(session.id, 200);
  clearInterval(look);
  assert.ok(most < 100e6, `${Math.round(most / 1e6)} MB`);
});

test("the text of the host does nothing but stand there", async (t) => {
  const { steps, kept } = RECORDINGS["short rows"];
  // The backend lets none of it through. If it did:
  const evil = "\x1b]52;c;aGk=\x07\x1b]0;title\x07\x1b[6n\x1b[c\x1b]8;;http://127.0.0.1/\x07";
  mockKeptRows(() => ({ ...kept, text: evil + kept.text }));
  const id = `missing-${++opened}`;
  const sent: string[] = [];
  const { terminal } = createTerminal(id, {
    onInput: (data) => sent.push(new TextDecoder().decode(data)),
    onResize: () => undefined,
  });
  t.after(() => disposeTerminal(id));
  const titles: string[] = [];
  terminal.onTitleChange((title) => titles.push(title));
  terminal.resize(40, 12);
  setSessionMultiplexed(id, true);
  setSessionMux(id, "rig");
  await play({ id, terminal }, steps);
  const answered = sent.length;
  const titled = titles.length;
  await rowsSettled(id);
  assert.ok(textOf(terminal).includes("row 200"));
  assert.equal(sent.length, answered);
  assert.equal(titles.length, titled);
});

test("a terminal that is closed while the answer is on its way is left alone", async (t) => {
  const { steps, kept } = RECORDINGS["short rows"];
  const session = open(t, "rig");
  mockKeptRows(() => {
    disposeTerminal(session.id);
    return kept;
  });
  await play(session, steps);
  await rowsSettled(session.id);
  assert.equal(rowsMissing(session.id, 0, Infinity), false);
});

test("another width waits for the rows, but not for long", async (t) => {
  const { steps, kept } = RECORDINGS["short rows"];
  const terminal = new Terminal({ cols: 40, rows: 12, scrollback: 5000, allowProposedApi: true });
  t.after(() => terminal.dispose());
  let answers = true;
  const open = (): Filler => {
    const filler = installMissingRows({
      sessionId: `width-${++opened}`,
      terminal,
      flow: { write: (data, _received, onParsed) => terminal.write(data, onParsed), after: (then) => terminal.write("", then) },
      hasScreen: () => false,
      onFilled: () => undefined,
      onMissing: () => undefined,
      ask: () => Promise.resolve(answers ? kept : null),
    });
    filler.setMux("rig");
    return filler;
  };
  const filler = open();
  t.after(() => filler.dispose());
  assert.equal(filler.holdsWidth(() => undefined), false, "nothing is missing");
  for (const again of [false, true]) {
    answers = !again;
    for (const step of steps) filler.write(bytes(step as string), 0);
    await parsed(terminal);
    const begun = Date.now();
    await new Promise<void>((resolve) => assert.ok(filler.holdsWidth(resolve)));
    assert.ok(Date.now() - begun < 900, "it does not wait for an answer that does not come");
    assert.equal(filler.missingIn(0, Infinity), again);
    // Nor for what comes right after that.
    for (const step of steps) filler.write(bytes(step as string), 0);
    await parsed(terminal);
    assert.equal(filler.holdsWidth(() => undefined), false);
    await filler.settled(2000);
    await new Promise((resolve) => setTimeout(resolve, 2100));
  }
});

test("the host says whether a program has the other screen, and when it was asked", async (t) => {
  const { steps, kept } = RECORDINGS["short rows"];
  const terminal = new Terminal({ cols: 40, rows: 12, scrollback: 5000, allowProposedApi: true });
  t.after(() => terminal.dispose());
  let answer: KeptRowsDto | null = { ...kept, fullScreen: true };
  const told: number[] = [];
  const filler = installMissingRows({
    sessionId: `other-screen-${++opened}`,
    terminal,
    flow: { write: (data, _received, onParsed) => terminal.write(data, onParsed), after: (then) => terminal.write("", then) },
    hasScreen: () => false,
    onFilled: () => undefined,
    onMissing: () => undefined,
    onNoOtherScreen: (at) => told.push(at),
    ask: () => Promise.resolve(answer),
  });
  t.after(() => filler.dispose());
  filler.setMux("rig");
  for (const [says, times] of [[answer, 0], [null, 0], [kept, 1]] as const) {
    answer = says;
    const begun = Date.now();
    for (const step of steps) filler.write(bytes(step as string), 0);
    await parsed(terminal);
    await filler.settled(2000);
    assert.equal(told.length, times, JSON.stringify(says?.fullScreen ?? null));
    if (times > 0) assert.ok(told[0] > begun && told[0] <= Date.now());
    await new Promise((resolve) => setTimeout(resolve, 600));
  }
});
