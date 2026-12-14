// A pane gets its tmux session back and keeps its terminal (../reconnect.ts):
// what is on the screen and in the scrollback afterwards, and on which rows
// the blocks have their headers. The terminals here are real, and none is on a
// page, like the one of a pane that nobody looks at while it reconnects.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { TerminalEvent } from "../../lib/generated/TerminalEvent";
import type { PaneStateDto } from "../../lib/ipc";
import { cursorRow, replacedRows, rowText, seenBlocks } from "../../terminal/__tests__/blockInspect";
import { type MarkedReplay, createMarkReader, openMarkedReplay } from "../../terminal/__tests__/blockReplay";
import { deliverBlockEvent } from "../../terminal/blockEvents";
import { chromeViewOf, drawingsOf } from "../../terminal/blockModel";
import { getBlockChromeView, noteUserInput, paneBusy, sessionFullScreen } from "../../terminal/blocks";
import { writeTerminal } from "../../terminal/registry";
import { type Reconnecting, reconnectInPlace } from "../reconnect";
import * as cut from "./cutRecordings";
import type { CutRecording } from "./cutRecordings";

const encoder = new TextEncoder();
const base64 = (text: string): string => Buffer.from(encoder.encode(text)).toString("base64");
const data = (text: string): TerminalEvent => ({ kind: "data", data: base64(text), dropped: false });

/** The events of some output, in pieces as a connection brings them. */
function eventsOf(output: string, key: string): TerminalEvent[] {
  const read = createMarkReader(key);
  const events: TerminalEvent[] = [];
  const push = (text: string): void => {
    for (let i = 0; i < text.length; i += 700) events.push(data(text.slice(i, i + 700)));
  };
  let from = 0;
  for (const mark of output.matchAll(/\x1b\]133;([A-D])((?:;[^\x07\x1b]*)?)(?:\x07|\x1b\\)/g)) {
    const to = mark.index + mark[0].length;
    push(output.slice(from, to));
    from = to;
    const said = read(mark[1], mark[2]);
    if (!said) continue;
    const { phase, exitCode, command, integration } = said;
    events.push({ kind: "block", phase, exit_code: exitCode, command, integration } as TerminalEvent);
  }
  push(output.slice(from));
  return events;
}

interface Back {
  replay: MarkedReplay;
  id: string;
  connection: Reconnecting;
  said: string[];
  /** How often it was said that the screen is another one. */
  changes: { count: number };
  /** Every row of the buffer, from the first one to the cursor's. */
  rows: () => string[];
  /** The text of the rows that have a header. */
  headed: () => string[];
  done: Promise<void>;
  parsed: () => Promise<void>;
}

interface Host {
  query?: () => Promise<PaneStateDto>;
  age?: number | null;
  isLive?: () => boolean;
  atBottom?: boolean;
}

let opened = 0;

/** Plays a recording up to the cut, and starts to reconnect. */
async function cutOff(recording: CutRecording, host: Host = {}): Promise<Back & { before: string[] }> {
  const id = `cut-${(opened += 1)}`;
  const replay = await openMarkedReplay({ ...recording, steps: [] }, id);
  const { terminal } = replay;
  for (const [keys, output] of recording.steps) {
    if (keys !== "") noteUserInput(id);
    await replay.feed(output);
  }
  const rows = (): string[] =>
    Array.from({ length: cursorRow(terminal) + 1 }, (_, row) => rowText(terminal, row));
  const before = rows();
  const size = recording.size ?? { cols: recording.cols, rows: recording.rows };
  terminal.resize(size.cols, size.rows);
  const said: string[] = [];
  const changes = { count: 0 };
  let settled = (): void => undefined;
  const done = new Promise<void>((resolve) => (settled = resolve));
  const pane: PaneStateDto = {
    state: recording.pane,
    command: "zsh",
    cwd: "/",
    cursor: [0, 0],
    size: [size.cols, size.rows],
    historySize: 0,
    sessionCreated: 0,
    sessionAge: host.age === undefined ? 3600 : host.age,
    bracketedPaste: true,
    shellMarks: true,
    elsewhere: [],
    client: null,
  };
  const connection = reconnectInPlace(id, {
    shellSince: Date.now() - 60_000,
    size,
    deliver: (event) => {
      if (event.kind === "data") writeTerminal(id, Buffer.from(event.data, "base64"));
      else if (event.kind === "block") deliverBlockEvent(id, event);
      else said.push(event.kind);
    },
    isLive: host.isLive ?? (() => true),
    atBottom: host.atBottom,
    query: host.query ?? (() => Promise.resolve(pane)),
    onMissed: () => said.push("missed"),
    onNewShell: (inView) => said.push(inView ? "new shell, in view" : "new shell"),
    onChanged: () => (changes.count += 1),
    onSettled: settled,
  });
  const parsed = async (): Promise<void> => {
    // What is sent once the old screen has made room comes in the same turn.
    await new Promise((resolve) => setTimeout(resolve, 0));
    await new Promise<void>((resolve) => terminal.write("", resolve));
  };
  const headed = (): string[] =>
    replacedRows(id)
      .filter(([kind]) => kind === "header")
      .map(([, row]) => rowText(terminal, row));
  return { replay, id, connection, said, changes, before, rows, headed, done, parsed };
}

async function reconnected(recording: CutRecording, host: Host = {}): Promise<Back & { before: string[]; now: string[] }> {
  const back = await cutOff(recording, host);
  for (const event of eventsOf(recording.drawn, recording.key)) back.connection.take(event);
  await back.done;
  await back.parsed();
  return { ...back, now: back.rows() };
}

/** Goes on with the recording, as somebody who types does. */
async function goOn({ id, replay }: Back, recording: CutRecording): Promise<void> {
  for (const [keys, output] of recording.after) {
    if (keys !== "") noteUserInput(id);
    await replay.feed(output);
  }
}

/** Every block that has rows has them on its own command. */
function assertOnTheirRows({ id, replay }: Back): void {
  const placed = seenBlocks(id).filter((block) => block.rows !== null && block.label !== "");
  assert.ok(placed.length > 0, "there are blocks");
  for (const { rows, label } of placed) {
    const row = Number(String(rows).split(",")[0]);
    const text = rowText(replay.terminal, row);
    if (text.endsWith(`% ${label}`)) continue;
    // Not known by its row any more: it may be there, but it gets no header.
    assert.ok(!replacedRows(id).some(([, from]) => from === row), `${label} on "${text}"`);
  }
}

const DIVIDER = /^Reconnected .+\. Output may be missing here\.$/;
const run = (from: number, to: number): string[] => {
  const rows: string[] = [];
  for (let i = from; i <= to; i++) rows.push("rig@rig proj % n", `run ${i}`);
  return rows;
};

test("a screen that did not move stays as it is, with the line that was being typed", async () => {
  const back = await reconnected(cut.TYPED);
  assert.deepEqual(back.now, back.before);
  assert.deepEqual(back.said, []);
  assert.deepEqual(back.headed(), Array(5).fill("rig@rig proj % n"));
  await goOn(back, cut.TYPED);
  assertOnTheirRows(back);
  assert.deepEqual(back.headed().slice(-2), ["rig@rig proj % echo half", "rig@rig proj % n"]);
  back.replay.close();
});

test("a screen that has moved by three lines goes on with them, and nothing is said", async () => {
  const back = await reconnected(cut.BY3);
  assert.deepEqual(back.now, [
    ...run(1, 6),
    "rig@rig proj % late3",
    "begun",
    "late 1",
    "late 2",
    "late 3",
    "rig@rig proj %",
  ]);
  assert.deepEqual(back.said, []);
  assertOnTheirRows(back);
  assert.equal(back.headed().at(-1), "rig@rig proj % late3");
  // The host has said that the command is over.
  assert.deepEqual(paneBusy(back.id), { state: "idle" });
  await goOn(back, cut.BY3);
  assertOnTheirRows(back);
  assert.equal(back.headed().at(-1), "rig@rig proj % n", "and the next command has its header");
  back.replay.close();
});

test("more than a screen: the old one stays, one line says so, and the new one follows", async () => {
  const back = await reconnected(cut.MUCH);
  const { before, now } = back;
  assert.deepEqual(now.slice(0, 14), before.slice(0, 14));
  assert.match(now[14], DIVIDER);
  assert.deepEqual(
    now.slice(15),
    [...Array.from({ length: 13 }, (_, i) => `line ${48 + i}`), "rig@rig proj %"],
  );
  assert.deepEqual(back.said, ["missed"]);
  assert.deepEqual(paneBusy(back.id), { state: "idle" });
  await goOn(back, cut.MUCH);
  assertOnTheirRows(back);
  assert.equal(seenBlocks(back.id).filter(({ rows }) => rows !== null).length, 9, "no block is lost");
  back.replay.close();
});

test("output that comes while the old screen is still compared is neither lost nor overtaken", async () => {
  let answer = (_: PaneStateDto): void => undefined;
  let asked = (): void => undefined;
  const asking = new Promise<void>((resolve) => (asked = resolve));
  const { STREAM } = cut;
  const back = await cutOff(STREAM, {
    query: () => {
      asked();
      return new Promise((resolve) => (answer = resolve));
    },
  });
  const events = eventsOf(STREAM.drawn, STREAM.key);
  const first = Math.ceil(events.length / 3);
  for (const event of events.slice(0, first)) back.connection.take(event);
  await asking;
  assert.deepEqual(back.rows(), back.before, "nothing is drawn yet");
  for (const event of events.slice(first, 2 * first)) back.connection.take(event);
  answer({ state: "running", shellMarks: true, command: "zsh", sessionAge: 3600 } as PaneStateDto);
  await back.done;
  for (const event of events.slice(2 * first)) back.connection.take(event);
  await back.parsed();

  const now = back.rows();
  const at = now.findIndex((row) => DIVIDER.test(row));
  assert.ok(at > 0);
  const numbers = (rows: string[]): number[] =>
    rows.flatMap((row) => (/^line \d+$/.test(row) ? [Number(row.slice(5))] : []));
  const old = numbers(now.slice(0, at));
  assert.deepEqual(old, Array.from({ length: old.length }, (_, i) => i + 1));
  const fresh = numbers(now.slice(at));
  assert.ok(fresh[0] > old.length);
  assert.deepEqual(fresh, Array.from({ length: fresh.length }, (_, i) => fresh[0] + i));
  assert.equal(fresh.at(-1), 260);
  assertOnTheirRows(back);
  back.replay.close();
});

test("the header of a command that still runs stays at the top after its output was divided", async () => {
  // The output that came while nobody looked has left the screen, and the line
  // that says so too. What is in view is the command's, as before.
  const back = await cutOff(cut.STREAM, {
    query: () => Promise.resolve({ state: "running", shellMarks: true, command: "zsh", sessionAge: 3600 } as PaneStateDto),
  });
  const pinned = (): string | undefined => {
    const view = chromeViewOf(back.replay.terminal, sessionFullScreen(back.id));
    const snapshot = getBlockChromeView(back.id, view.viewportStart, view.viewportEnd);
    return snapshot ? drawingsOf(view, snapshot, 8, true).find(({ sticky }) => sticky)?.block.commandText : undefined;
  };
  const [drawing] = eventsOf(cut.STREAM.drawn, cut.STREAM.key).filter(({ kind }) => kind === "data");
  // tmux's drawing in two pieces, in the middle of the way to the first row.
  const bytes = Buffer.from(drawing.kind === "data" ? drawing.data : "", "base64").toString("latin1");
  const apart = bytes.indexOf("\u001b[H\u001b[2J") + 2;
  assert.ok(apart > 1);
  for (const piece of [bytes.slice(0, apart), bytes.slice(apart)]) back.connection.take(data(piece));
  await back.done;
  const print = async (): Promise<void> => {
    for (let i = 0; i < 40; i++) back.connection.take(data(`more ${i}\r\n`));
    await back.parsed();
  };
  await print();
  assert.equal(back.rows().filter((row) => DIVIDER.test(row)).length, 1);
  assert.equal(pinned(), "stream");
  // Once the terminal has told it what it is, tmux draws all of it again: it
  // sets the scroll region, hides the cursor and starts at the first row.
  const again = back.rows().slice(-14).map((row) => `${row}\u001b[K`).join("\r\n");
  for (const way of ["\u001b[H", "\u001b[1;1H"]) {
    back.connection.take(data(`\u001b[1;14r\u001b[14;1H\u001b[?25l${way}${again}\u001b[?25h`));
    await print();
    assert.equal(pinned(), "stream", JSON.stringify(way));
  }
  // A command that draws from the first row on is not covered, as ever.
  back.connection.take(data("\u001b[H"));
  await print();
  assert.equal(pinned(), undefined);
  back.replay.close();
});

test("a program that is started right after a reconnect has the screen to itself", async () => {
  // tmux draws it in the very way in which it draws a screen once more, and
  // the name of this one does not say that it takes the screen.
  const back = await reconnected(cut.TUIBEFORE);
  const [, start = ""] = cut.TUIBEFORE.steps.find(([, output]) => output.includes("cmdline_url=less")) ?? [];
  assert.match(start, /\u001b\[1;14r\u001b\[14;1H\u001b\[\?25l\u001b\[H/);
  const { key, after } = cut.TUIBEFORE;
  for (const [keys, output] of [...after, ["show", start.replaceAll("less", "show")]]) {
    if (keys !== "") noteUserInput(back.id);
    for (const event of eventsOf(output, key)) back.connection.take(event);
    await back.parsed();
  }
  assert.match(rowText(back.replay.terminal, back.replay.terminal.buffer.active.baseY), /^num /);
  const view = chromeViewOf(back.replay.terminal, sessionFullScreen(back.id));
  const snapshot = getBlockChromeView(back.id, view.viewportStart, view.viewportEnd);
  const drawn = snapshot ? drawingsOf(view, snapshot, 8, true).map(({ block }) => block.commandText) : [];
  assert.ok(!drawn.includes("show nums"), "no header lies over its first row");
  back.replay.close();
});

test("a window of another size", async () => {
  const narrow = await reconnected(cut.NARROW);
  assert.deepEqual(narrow.said, []);
  const text = narrow.now.join("\n");
  for (let i = 1; i <= 8; i++) assert.equal(text.split(`run ${i}\n`).length, 2, `run ${i}`);
  assert.equal(text.replace(/\n/g, "").split("ab".repeat(50)).length, 2, "the long line is there once");
  await goOn(narrow, cut.NARROW);
  assertOnTheirRows(narrow);
  narrow.replay.close();

  const lower = await reconnected(cut.LOWERMORE);
  assert.deepEqual(lower.now.slice(0, 17), [
    ...run(1, 6),
    "rig@rig proj % late3",
    "begun",
    "late 1",
    "late 2",
    "late 3",
  ]);
  assert.deepEqual(lower.said, []);
  assert.deepEqual(paneBusy(lower.id), { state: "idle" });
  await goOn(lower, cut.LOWERMORE);
  assertOnTheirRows(lower);
  lower.replay.close();
});

test("a command that somebody else runs gets no header, and takes none away", async () => {
  const other = await reconnected(cut.OTHER);
  assert.deepEqual(other.now.slice(0, 13), [...run(1, 6), "rig@rig proj % print one; print two"]);
  assert.deepEqual(other.said, []);
  await goOn(other, cut.OTHER);
  assertOnTheirRows(other);
  assert.equal(seenBlocks(other.id).filter(({ label, rows }) => label === "n" && rows).length, 7);
  other.replay.close();

  const running = await reconnected(cut.OTHERRUN);
  assert.equal(paneBusy(running.id).state, "running");
  await goOn(running, cut.OTHERRUN);
  assertOnTheirRows(running);
  running.replay.close();
});

test("whoever waits for the user is known by a screen that has not changed", async () => {
  const changed = async (recording: CutRecording, host: Host = {}): Promise<number> => {
    const back = await reconnected(recording, host);
    back.replay.close();
    return back.changes.count;
  };
  assert.equal(await changed(cut.TYPED), 0);
  assert.equal(await changed(cut.TUI), 0);
  assert.equal(await changed(cut.BY3), 1);
  assert.equal(await changed(cut.TUIBEFORE), 1);
  assert.equal(await changed(cut.TYPED, { age: 1 }), 1, "another shell may look the same");
  const gone = await cutOff(cut.TYPED);
  gone.connection.take({ kind: "closed", end: { kind: "lost" } });
  assert.equal(gone.changes.count, 0, "the next connection will tell");
  gone.replay.close();
});

test("a lock in the middle of a reconnect leaves the old screen as it is", async () => {
  const back = await cutOff(cut.BY3);
  for (const event of eventsOf(cut.BY3.drawn, cut.BY3.key)) back.connection.take(event);
  back.connection.take({ kind: "closed", end: { kind: "closed" } });
  await back.done;
  await back.parsed();
  assert.deepEqual(back.rows(), back.before);
  assert.deepEqual(back.said, ["closed"]);
  back.replay.close();
});

test("a full-screen program before and after draws its screen, and nothing is said", async () => {
  const back = await reconnected(cut.TUI);
  assert.deepEqual(back.now, back.before);
  assert.deepEqual(back.said, []);
  await goOn(back, cut.TUI);
  assertOnTheirRows(back);
  assert.equal(back.headed().at(-1), "rig@rig proj % n");
  back.replay.close();
});

test("a full-screen program before only: the shell's screen comes back with its headers", async () => {
  const back = await reconnected(cut.TUIBEFORE);
  assert.match(back.now[0], DIVIDER);
  assert.deepEqual(back.now.slice(1), [...run(1, 6), "rig@rig proj % less nums", "rig@rig proj %"]);
  assert.ok(!back.now.some((row) => row.startsWith("num ")), "its picture is gone");
  assert.deepEqual(back.headed(), [...Array(6).fill("rig@rig proj % n"), "rig@rig proj % less nums"]);
  assert.deepEqual(paneBusy(back.id), { state: "idle" });
  await goOn(back, cut.TUIBEFORE);
  assertOnTheirRows(back);
  back.replay.close();
});

test("what an agent has written stays, also when it has ended meanwhile", async () => {
  // The same command under the name of an agent, which draws below the prompt.
  const agent = JSON.parse(JSON.stringify(cut.MUCH).replaceAll("late60", "claude")) as CutRecording;
  const back = await reconnected(agent);
  assert.equal(back.before[12], "rig@rig proj % claude");
  assert.deepEqual(back.now.slice(0, 14), back.before.slice(0, 14));
  assert.match(back.now[14], DIVIDER);
  assert.deepEqual(paneBusy(back.id), { state: "idle" });
  await goOn(back, agent);
  assertOnTheirRows(back);
  back.replay.close();
});

test("a frame that was cut off takes no row and no header with it", async () => {
  for (const recording of [cut.BY3, cut.TYPED]) {
    const whole = await reconnected(recording);
    const back = await cutOff(recording);
    writeTerminal(back.id, encoder.encode("\x1b[?2026h"));
    for (const event of eventsOf(recording.drawn, recording.key)) back.connection.take(event);
    await back.done;
    await back.parsed();
    assert.deepEqual(back.rows(), whole.now);
    assert.deepEqual(back.headed(), whole.headed());
    whole.replay.close();
    back.replay.close();
  }
});

test("a full-screen program after only: the shell's screen is above it", async () => {
  const back = await reconnected(cut.TUIAFTER);
  assert.deepEqual(back.now.slice(0, 14), back.before.slice(0, 14));
  assert.match(back.now[14], DIVIDER);
  assert.equal(back.now[15], "num 1");
  assert.deepEqual(back.said, ["missed"]);
  await goOn(back, cut.TUIAFTER);
  assertOnTheirRows(back);
  back.replay.close();
});

test("a new shell says so in one line and begins its blocks anew", async () => {
  const back = await reconnected(cut.GONE, { age: 1 });
  assert.deepEqual(back.now.slice(0, back.before.length), back.before);
  assert.equal(back.now[back.before.length], "The session was gone. This is a new shell.");
  assert.deepEqual(back.now.slice(back.before.length + 1), ["rig@rig proj %"]);
  assert.deepEqual(back.said, ["new shell"]);
  await goOn(back, cut.GONE);
  assertOnTheirRows(back);
  assert.deepEqual(back.headed(), ["rig@rig proj % n", "rig@rig proj % n"]);
  back.replay.close();
});

/** A login shell without tmux: zsh begins to write where the cursor is. */
const plainStart = (key: string, first = ""): string =>
  `${first}\u001b[1m\u001b[7m%\u001b[27m\u001b[1m\u001b[0m${" ".repeat(59)}\r \r` +
  `\u001b]133;A;v=2;sh=zsh;k=${key}\u0007\r\u001b[0m\u001b[27m\u001b[24m\u001b[Jrig@rig ~ % ` +
  `\u001b]133;B;k=${key}\u0007\u001b[K\u001b[?2004h`;

test("without tmux the old screen stays, and the new shell begins below it", async () => {
  const { key } = cut.GONE;
  const plain = { ...cut.GONE, pane: "noTmux" as const, drawn: plainStart(key, "Last login: today\r\n") };
  const back = await reconnected(plain);
  const kept = back.before.length;
  assert.deepEqual(back.now.slice(0, kept), back.before);
  assert.equal(back.now[kept], "This is a new shell: the host has no tmux.");
  assert.deepEqual(back.now.slice(kept + 1), ["Last login: today", "rig@rig ~ %"]);
  assert.deepEqual(back.said, ["new shell, in view"]);
  // As much of it as fits, with the prompt on the last row at most.
  const { terminal } = back.replay;
  const { baseY, cursorY } = terminal.buffer.normal;
  assert.equal(baseY, Math.max(0, kept + 3 - terminal.rows), "no more has left the screen than had to");
  assert.equal(baseY + cursorY, kept + 2);
  // The command of before is over, and the next one has a block of its own.
  const entered =
    `n\r\n\u001b]133;C;cmdline_url=n;k=${key}\u0007run 1\r\n` +
    `\u001b]133;D;0;k=${key}\u0007${plainStart(key)}`;
  for (const event of eventsOf(entered, key)) back.connection.take(event);
  await back.parsed();
  assert.equal(paneBusy(back.id).state, "idle");
  assert.equal(back.headed().at(-1), "rig@rig ~ % n");
  back.replay.close();
});

test("a new shell that empties the screen itself gets one, and the old one is above it", async () => {
  const drawn = plainStart(cut.GONE.key, "\u001b[H\u001b[2J");
  const back = await reconnected({ ...cut.GONE, pane: "noTmux", drawn });
  assert.deepEqual(back.now.slice(0, back.before.length), back.before);
  assert.equal(back.now[back.before.length], "The session was gone. This is a new shell.");
  assert.deepEqual(back.now.slice(back.before.length + 1), ["rig@rig ~ %"]);
  assert.deepEqual(back.said, ["new shell"]);
  back.replay.close();
});

test("a host that does not say how old the session is has not started another one", async () => {
  const back = await reconnected(cut.TYPED, { age: null });
  assert.deepEqual(back.said, []);
  assert.deepEqual(back.now, back.before);
  back.replay.close();
});

test("a host that does not answer holds the new screen up no longer than its limit", async () => {
  const since = Date.now();
  const back = await reconnected(cut.BY3, { query: () => new Promise(() => undefined) });
  assert.ok(Date.now() - since < 3000);
  assert.deepEqual(back.now.slice(-4), ["late 1", "late 2", "late 3", "rig@rig proj %"]);
  assert.deepEqual(back.now.slice(0, 12), run(1, 6));
  await goOn(back, cut.BY3);
  assertOnTheirRows(back);
  back.replay.close();

  const refused = await reconnected(cut.BY3, { query: () => Promise.reject(new Error("no")) });
  assert.deepEqual(refused.now.slice(0, 12), run(1, 6));
  refused.replay.close();
});

test("a connection that is lost again before the screen is there leaves the old one alone", async () => {
  const back = await cutOff(cut.MUCH);
  for (const event of eventsOf(cut.MUCH.drawn, cut.MUCH.key)) back.connection.take(event);
  back.connection.take({ kind: "closed", end: { kind: "lost" } } as TerminalEvent);
  await back.done;
  await back.parsed();
  assert.deepEqual(back.said, ["closed"]);
  assert.deepEqual(back.rows(), back.before);
  back.replay.close();
});

test("a screen that is drawn right before the shell ends does not take the place of the old one", async () => {
  // Before the host was asked, and while it does not answer.
  for (const wait of [0, 250]) {
    const back = await cutOff(cut.MUCH, { query: () => new Promise(() => undefined) });
    for (const event of eventsOf(cut.MUCH.drawn, cut.MUCH.key)) back.connection.take(event);
    await new Promise((resolve) => setTimeout(resolve, wait));
    const end = { kind: "exited", status: 0, signal: null, mux_alive: null };
    back.connection.take({ kind: "closed", end } as TerminalEvent);
    await back.done;
    await back.parsed();
    const now = back.rows();
    assert.deepEqual(now.slice(0, 14), back.before.slice(0, 14));
    assert.match(now[14], DIVIDER);
    assert.ok(now.includes("line 60"));
    assert.deepEqual(back.said, ["closed"], "nobody is left to ask for what is missing");
    back.replay.close();
  }
});

test("a shell that ends at once is heard out", async () => {
  const back = await cutOff(cut.TYPED);
  back.connection.take(data("\r\nno server running\r\n"));
  const end = { kind: "exited", status: 1, signal: null, mux_alive: null };
  back.connection.take({ kind: "closed", end } as TerminalEvent);
  await back.parsed();
  assert.deepEqual(back.said, ["closed"]);
  assert.ok(back.rows().includes("no server running"));
  back.replay.close();
});

test("after a lock or a closed pane nothing of the new connection is shown", async () => {
  for (const when of ["while the host is asked", "while the screens are compared"]) {
    let asked = (): void => undefined;
    let answer = (_: PaneStateDto): void => undefined;
    const asking = new Promise<void>((resolve) => (asked = resolve));
    const back = await cutOff(cut.MUCH, {
      query: () => {
        asked();
        return new Promise((resolve) => (answer = resolve));
      },
    });
    for (const event of eventsOf(cut.MUCH.drawn, cut.MUCH.key)) back.connection.take(event);
    await asking;
    const said = { state: "prompt", shellMarks: true, command: "", sessionAge: 99 } as PaneStateDto;
    if (when === "while the screens are compared") {
      answer(said);
      for (let i = 0; i < 20; i++) await Promise.resolve();
    }
    back.connection.cancel();
    // It is closed a moment later, and tmux goes on until then.
    back.connection.take(data("\x1b[H\x1b[2Jdrawn after the lock"));
    back.connection.take({ kind: "block", phase: "promptStart", exit_code: null, command: null, integration: null });
    back.connection.take({ kind: "closed", end: { kind: "closed" } });
    answer(said);
    await new Promise((resolve) => setTimeout(resolve, 30));
    await back.parsed();
    assert.deepEqual(back.rows(), back.before, when);
    assert.deepEqual(back.said, ["closed"], when);
    back.replay.close();
  }
});

test("a view that has slipped behind the lock screen shows the newest rows again", async () => {
  for (const atBottom of [true, false]) {
    const back = await cutOff(cut.MUCH, { atBottom });
    const { terminal } = back.replay;
    const { active } = terminal.buffer;
    terminal.scrollLines(-1);
    assert.equal(active.baseY - active.viewportY, 1);
    for (const event of eventsOf(cut.MUCH.drawn, cut.MUCH.key)) back.connection.take(event);
    await back.done;
    await back.parsed();
    // Who has scrolled up to read is not disturbed.
    assert.equal(active.viewportY === active.baseY, atBottom);
    back.replay.close();
  }
});

test("a pane that gets another size meanwhile waits for the screen of that size", async () => {
  const back = await cutOff({ ...cut.NARROW, size: undefined });
  const { terminal } = back.replay;
  // What tmux drew for the old size is of no use any more.
  back.connection.take(data("\x1b[H\x1b[2Jdrawn for the old size"));
  const { size } = cut.NARROW;
  assert.ok(size);
  terminal.resize(size.cols, size.rows);
  back.connection.resized(size);
  for (const event of eventsOf(cut.NARROW.drawn.replace("\x1b[H\x1b[2J", ""), cut.NARROW.key)) {
    back.connection.take(event);
  }
  await back.done;
  await back.parsed();
  const text = back.rows().join("\n");
  assert.ok(!text.includes("drawn for the old size"));
  for (let i = 1; i <= 8; i++) assert.equal(text.split(`run ${i}\n`).length, 2, `run ${i}`);
  await goOn(back, cut.NARROW);
  assertOnTheirRows(back);
  back.replay.close();
});
