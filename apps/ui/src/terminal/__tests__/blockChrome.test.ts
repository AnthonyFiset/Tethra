// The overlay of one terminal (../blockChrome.ts), over sessions recorded from
// real shells and played into a real terminal. The page is a stand-in that
// counts every write (./blockPage.ts).
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { createBlockLayer, measureRows, wordAt, type BlockLayer } from "../blockChrome";
import { requestBlockMenu, setBlockMenuListener, type BlockMenuRequest } from "../blockMenuBridge";
import { formatBlockTime } from "../blockModel";
import { chosenBlocks, getBlockChromeSnapshot, sessionFullScreen, setBlockSessionContext } from "../blocks";
import { getNotices } from "../notices";
import { cursorRow, replacedRows, rowText, statusRails } from "./blockInspect";
import { FakeElement, Page, rowsAt, sameElement } from "./blockPage";
import { giveSelection, selectTo } from "./selectionStandIn";
import { RECORDING_KEY, SHELL_RECORDINGS } from "./blockRecordingsShell";
import {
  openMarkedReplay,
  type MarkedRecording,
  type MarkedReplay,
  type MarkedReplayOptions,
} from "./blockReplay";

const ROW = 17;
const TOP = 8;

let sessions = 0;

interface Open {
  /** Whether the header of a long command stays in view. */
  prefs: { sticky: boolean };
  page: Page;
  replay: MarkedReplay;
  layer: BlockLayer;
  /** Whether the overlay asked for a frame since the last time. */
  asked(): boolean;
  /** Output came: what the overlay module does with it. */
  changed(): void;
  seen: { shown: boolean };
  /** What a click in the rows could be meant for instead. */
  other: { link: boolean; program: boolean };
}

async function open(
  t: TestContext,
  recording: string | MarkedRecording = "z24_failed_then_ok",
  options?: MarkedReplayOptions,
  /** What the terminal is in the page. */
  element?: unknown,
): Promise<Open> {
  const sessionId = `chrome-${++sessions}`;
  const from = typeof recording === "string" ? SHELL_RECORDINGS[recording] : recording;
  const replay = await openMarkedReplay(from, sessionId, options);
  const page = new Page().enter();
  let asks = 0;
  const seen = { shown: true };
  const prefs = { sticky: true };
  const other = { link: false, program: false };
  const layer = createBlockLayer({
    root: page.host,
    terminal: element
      ? (Object.create(replay.terminal, { element: { value: element } }) as typeof replay.terminal)
      : replay.terminal,
    snapshot: () => getBlockChromeSnapshot(sessionId),
    fullScreen: () => sessionFullScreen(sessionId),
    request: () => {
      asks += 1;
    },
    shown: () => seen.shown,
    sticky: () => prefs.sticky,
    linkAtPointer: () => other.link,
    programDraws: () => other.program,
    measure: () => rowsAt(replay.terminal.rows, ROW, TOP),
  });
  t.after(() => {
    layer.dispose();
    replay.close();
  });
  return {
    prefs,
    page,
    replay,
    layer,
    asked: () => asks !== (asks = 0),
    changed: () => {
      layer.forget();
      layer.draw();
    },
    seen,
    other,
  };
}

/** First and last screen row an element is over. */
function rowsOf(el: FakeElement): [number, number] {
  const [top, bottom] = el.edges;
  return [(top - TOP) / ROW, (bottom - TOP) / ROW - 1];
}

/** Everything a person would see, in order. */
function picture(page: Page): string[] {
  const lines: string[] = [];
  const walk = (el: FakeElement): void => {
    const what = el.getAttribute("class") ?? "";
    if (el.children.length === 0 || what.includes("group") || what.includes("rail")) {
      lines.push(`${what} ${rowsOf(el).join("-")} ${el.getAttribute("aria-label") ?? ""} ${el.textContent}`);
    }
    for (const child of el.children) walk(child);
  };
  for (const child of page.root.children) walk(child);
  return lines;
}

const mark = (letter: string, rest = ""): string => `\x1b]133;${letter}${rest};k=${RECORDING_KEY}\x07`;
const prompt = (status?: number): string =>
  `${status === undefined ? "" : mark("D", `;${status}`)}${mark("A", ";v=2;sh=zsh")}rig@rig proj % ${mark("B")}`;
const run = (line: string, output = ""): string =>
  `${line}\r\n${mark("C", `;cmdline_url=${encodeURIComponent(line)}`)}${output}`;

/** Covers stand over the rows the plan replaces and over no other, each row
 * under one element. */
function checkCovers(page: Page, replay: MarkedReplay, at: string): void {
  const top = replay.terminal.buffer.active.viewportY;
  const screen = replay.terminal.rows;
  const covers = page.all(".tethra-block-chrome-group").concat(page.all(".tethra-block-overlay-blank"));
  const planned = replacedRows(replay.sessionId)
    .map(([, first, last]) => [Math.max(0, first - top), Math.min(screen - 1, last - top)])
    .filter(([first, last]) => last >= first);
  const drawn = covers.map(rowsOf).sort((a, b) => a[0] - b[0]);
  assert.deepEqual(drawn, planned, at);
  const rails = statusRails(replay.sessionId).filter(([, , last]) => last >= top).length;
  assert.equal(page.all(".tethra-block-rail").length, rails, at);
}

test("the rows' edges are whole device pixels from the overlay's own corner", (t) => {
  Object.defineProperty(globalThis, "devicePixelRatio", { value: 2, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, "devicePixelRatio"));
  const box = (top: number, height: number) => ({
    getBoundingClientRect: () => ({ top, bottom: top + height, left: 238, width: 1000, height }),
  });
  /** A terminal with its rows below each other, as laid out by a browser. */
  const measured = (rootTop: number, firstTop: number, rowHeight: number, cell = rowHeight) => {
    const rows = {
      childElementCount: 40,
      firstElementChild: box(firstTop, rowHeight),
      lastElementChild: box(firstTop + 39 * rowHeight, rowHeight),
    };
    const screen = box(firstTop, 40 * cell);
    const terminal = {
      rows: 40,
      element: { querySelector: (selector: string) => (selector === ".xterm-rows" ? rows : screen) },
    } as unknown as Parameters<typeof measureRows>[1];
    return measureRows(box(rootTop, 800) as unknown as HTMLElement, terminal)!.edges;
  };
  // A tab bar of an odd height puts the overlay and the rows between two
  // pixels, both at the same part of one.
  assert.deepEqual(measured(68.390625, 76.390625, 17).slice(0, 3), [8, 25, 42]);
  for (const [rootTop, firstTop, rowHeight] of [
    [68.984375, 76.984375, 17],
    [69.2, 77.45, 15.328125],
    [12.75, 20.1, 21.640625],
  ]) {
    const edges = measured(rootTop, firstTop, rowHeight);
    for (const [row, edge] of edges.entries()) {
      assert.equal(edge * 2, Math.round(edge * 2), `row ${row}`);
      const drawn = Math.round(rootTop * 2) + edge * 2;
      assert.equal(drawn, Math.round((firstTop + row * rowHeight) * 2), `row ${row}`);
    }
  }
  // The rows are where the browser laid them out, not where the renderer's own
  // number adds up to: over a screen the difference is seen.
  assert.equal(measured(0, 8, 17, 17.2)[40], 8 + 40 * 17);
});

test("every replaced row is under one element and no other row is under any, step by step", async (t) => {
  for (const name of Object.keys(SHELL_RECORDINGS)) {
    const { page, replay, changed, layer } = await open(t, name);
    while (replay.left() > 0) {
      await replay.play(1);
      changed();
      checkCovers(page, replay, name);
      // Scrolled up: what is above the screen or below it is not drawn.
      replay.terminal.scrollLines(-3);
      layer.draw();
      checkCovers(page, replay, `${name}, scrolled`);
      replay.terminal.scrollToBottom();
    }
  }
});

test("output writes only to what it changes", async (t) => {
  const { page, replay, changed } = await open(t);
  await replay.play();
  changed();
  assert.equal(page.all(".tethra-block-rail").length, 3);
  page.take();

  // Drawn again, typed at, written to without a mark: nothing to write.
  changed();
  for (const key of "echo hi") {
    await replay.feed(key);
    changed();
  }
  assert.deepEqual(page.take(), []);

  // A command starts, prints and ends. The elements of the commands before it
  // stay what they are; the rows did not move, so they are not touched.
  const before = page.all(".tethra-block-item").slice(0, 3);
  await replay.feed(run("echo hi").slice("echo hi".length));
  changed();
  await replay.feed(`hi\r\n${prompt(0)}`);
  changed();
  assert.deepEqual(page.all(".tethra-block-item").slice(0, 3), before);
  assert.ok(page.take().length > 0);
  assert.equal(page.all(".tethra-block-rail").length, 4);

  // The screen scrolls: the same elements are moved, and nothing else is
  // written to those that stay in view.
  await replay.feed(run("seq 40", Array.from({ length: 40 }, (_, i) => `${i}\r\n`).join("")));
  await replay.feed(prompt(0));
  changed();
  replay.terminal.scrollLines(-10);
  changed();
  const stay = page.all(".tethra-block-item");
  page.take();
  replay.terminal.scrollLines(1);
  changed();
  assert.deepEqual(page.all(".tethra-block-item"), stay);
  const kinds = new Set(page.take());
  assert.deepEqual([...kinds].filter((kind) => !kind.startsWith("style ")), []);
});

test("rows are read once while they stay the same, however often they are drawn", async (t) => {
  const { replay, layer } = await open(t);
  await replay.play();
  await replay.feed(run("seq 60", Array.from({ length: 60 }, (_, i) => `${i}\r\n`).join("")) + prompt(0));
  const read = t.mock.method(replay.terminal.buffer.normal, "getLine");
  layer.forget();
  layer.draw();
  assert.ok(read.mock.callCount() > 0);

  const reads = (): number => {
    const count = read.mock.callCount();
    read.mock.resetCalls();
    return count;
  };
  reads();
  for (let i = 0; i < 5; i++) layer.draw();
  assert.equal(reads(), 0);
  // Up over rows that hold no prompt, and back.
  for (const lines of [-5, -5, 5, 5]) {
    replay.terminal.scrollLines(lines);
    layer.draw();
  }
  assert.equal(reads(), 0);
});

test("the terminal's own clear, which nobody reports, is seen when the overlay is drawn next", async (t) => {
  // The prompt names the directory: after `cd` it reads otherwise than the
  // first row did.
  const { page, replay, changed, layer } = await open(t, "z01_tabdir");
  await replay.play();
  changed();
  assert.ok(cursorRow(replay.terminal) > 0);
  assert.notEqual(rowText(replay.terminal, 0).slice(0, 14), rowText(replay.terminal, cursorRow(replay.terminal)).slice(0, 14));
  replay.terminal.clear();
  layer.draw();
  assert.deepEqual(page.all(".tethra-block-overlay-blank").map(rowsOf), [[0, 0]]);
});

test("a session that cannot be seen is left alone, and is right when it is shown", async (t) => {
  const { page, replay, changed, seen } = await open(t);
  await replay.play();
  changed();
  page.take();

  seen.shown = false;
  const lines = Array.from({ length: 100 }, (_, i) => `${i}\r\n`).join("");
  await replay.feed(run("seq 5000"));
  for (let i = 0; i < 50; i++) {
    await replay.feed(lines);
    changed();
  }
  await replay.feed(prompt(0));
  for (let i = 0; i < 40; i++) {
    await replay.feed(run(`echo ${i}`, `${i}\r\n`) + prompt(i % 3));
    changed();
  }
  assert.deepEqual(page.take(), []);

  seen.shown = true;
  changed();
  checkCovers(page, replay, "shown again");
  const shown = picture(page);
  // What a new overlay would draw from nothing.
  const fresh = new Page().enter();
  const layer = createBlockLayer({
    root: fresh.host,
    terminal: replay.terminal,
    snapshot: () => getBlockChromeSnapshot(replay.sessionId),
    fullScreen: () => sessionFullScreen(replay.sessionId),
    request: () => undefined,
    shown: () => true,
    measure: () => rowsAt(replay.terminal.rows, ROW, TOP),
  });
  layer.draw();
  assert.deepEqual(shown, picture(fresh));
  layer.dispose();
});

test("the overlay is empty for as long as a full-screen program owns the session", async (t) => {
  for (const [line, enters, leaves] of [
    ["vim notes.txt", "\x1b[?1049h\x1b[H", "\x1b[?1049l"],
    // Without the alternate screen, as inside tmux: it draws over the rows.
    ["htop", "\x1b[H", "\r\n"],
  ]) {
    const { page, replay, changed } = await open(t);
    await replay.play();
    changed();
    assert.ok(page.root.childElementCount > 0);
    await replay.feed(run(line, enters));
    changed();
    assert.equal(page.root.childElementCount, 0, line);
    page.take();
    for (let row = 1; row < 20; row++) {
      await replay.feed(`\x1b[${row};1Hrow ${row}`);
      changed();
    }
    assert.equal(page.root.childElementCount, 0, line);
    assert.deepEqual(page.take(), [], line);
    await replay.feed(leaves + prompt(0));
    changed();
    checkCovers(page, replay, `after ${line}`);
    assert.ok(page.root.childElementCount > 0, line);
  }
});

test("a command that fails is said, also where it was over before it was ever drawn", async (t) => {
  const { page, replay, changed } = await open(t);
  const said = (): string => page.one(".tethra-block-spoken").textContent;
  const after = async (bytes: string): Promise<string> => {
    await replay.feed(bytes);
    changed();
    return said();
  };
  // What was there when the tab came is no news.
  assert.equal(await after(prompt() + run("false") + prompt(1)), "");
  assert.equal(await after(run("make") + prompt(2)), "make. Failed with exit status 2");
  assert.equal(await after(run("make") + prompt(2)), "make. Failed with exit status 2\u00a0", "once more");
  assert.equal(await after(run("make") + prompt(2)), "make. Failed with exit status 2", "and again");
  // One that is drawn while it runs.
  assert.equal(await after(run("make all")), "");
  assert.equal(await after(prompt(1)), "make all. Failed with exit status 1");
  assert.equal(await after(run("true") + prompt(0)), "make all. Failed with exit status 1", "that one went well");
});

test("a button keeps the focus while output arrives and its block moves", async (t) => {
  const { page, replay, changed } = await open(t);
  await replay.play();
  changed();
  const rail = page.all(".tethra-block-rail")[1];
  rail.focus();
  for (let i = 0; i < 3; i++) {
    await replay.feed(run(`echo ${i}`, `${i}\r\n`) + prompt(i));
    changed();
    sameElement(page.activeElement, rail);
  }
  // So does one in the toolbar, which stays with its block.
  const more = page.one('[data-tool="more"]');
  more.focus();
  page.fire(page.surface, "pointermove", { clientY: 100 + TOP });
  await replay.feed(run("echo last", "last\r\n") + prompt(0));
  changed();
  sameElement(page.activeElement, more);
  sameElement(page.one(".tethra-block-tools").closest("[data-block-id]"), rail.parentElement!.children[1]);
});

/** The block a test finds the toolbar on: its command, "" for the live prompt. */
function toolbarOn(page: Page): string | null {
  const [tools] = page.all(".tethra-block-tools");
  if (!tools) return null;
  const header = tools.closest("[data-block-id]");
  return header?.querySelectorAll(".tethra-block-header-cmd-text")[0]?.textContent ?? "";
}

test("the line stands in the middle of an empty row, and each half of the row is the block beside it", async (t) => {
  const { page, replay, changed, layer } = await open(t);
  const tall = `\r\n${mark("A", ";v=2;sh=zsh")}~/proj on main\r\n> ${mark("B")}`;
  await replay.feed(`\x1b[H\x1b[2J\x1b[3J${tall}`);
  await replay.feed(run("seq 2", "1\r\n2\r\n") + mark("D", ";0") + tall);
  await replay.feed(run("true") + mark("D", ";0") + tall);
  changed();
  const top = replay.terminal.buffer.active.viewportY;
  const row = (text: string): number => {
    for (let y = 0; y < replay.terminal.rows; y++) if (rowText(replay.terminal, top + y) === text) return y;
    throw new Error(`no row ${text}`);
  };
  const item = page.all(".tethra-block-item").find((el) => el.textContent.includes("true")) as FakeElement;
  // The header is on the row of the command; the line is above the prompt's
  // first row, in the middle of the empty one.
  const command = row("> true");
  assert.equal(rowText(replay.terminal, top + command - 2), "");
  assert.deepEqual(rowsOf(item.querySelectorAll(".tethra-block-chrome-group")[0]), [command, command]);
  const line = Number.parseFloat(item.style.getPropertyValue("--block-line-top"));
  assert.equal(line, Math.round(-1.5 * ROW));

  const at = (clientY: number): string | null => {
    page.fire(page.surface, "pointermove", { clientY: 100 + TOP + clientY });
    layer.draw();
    return toolbarOn(page);
  };
  const empty = (command - 2) * ROW;
  assert.equal(at(empty + 3), "seq 2");
  assert.equal(at(empty + ROW - 3), "true");
  // The rows of the prompt belong to the command typed at it.
  assert.equal(at(empty + ROW + 3), "true");

  // What is chosen reaches from line to line: the frames of two meet.
  const px = (el: FakeElement, name: string): number => Number.parseFloat(el.style.getPropertyValue(name));
  const [first, second] = page.all(".tethra-block-option") as FakeElement[];
  assert.equal(px(first, "top") + px(first, "height"), px(second, "top"));
  assert.equal(px(second, "top") - px(first, "top"), Math.round(5 * ROW));
});

test("the rail of a command ends above the line of the next one, also where its output ends on an empty row", async (t) => {
  const { page, replay, changed } = await open(t);
  const ask = `${mark("A", ";v=2;sh=zsh")}$ ${mark("B")}`;
  await replay.feed(`\x1b[H\x1b[2J\x1b[3J${ask}${run("seq 1", "1\r\n\r\n")}${mark("D", ";0")}${ask}`);
  changed();
  const px = (el: FakeElement, name: string): number => Number.parseFloat(el.style.getPropertyValue(name));
  const top = (el: FakeElement): number => Number.parseFloat(/translateY\((.*)px\)/.exec(el.style.getPropertyValue("transform"))![1]);
  const [one, live] = page.all(".tethra-block-item") as FakeElement[];
  const line = top(live) + px(live, "--block-line-top");
  assert.equal(line - top(one), Math.round(2.5 * ROW));
  const rail = one.querySelectorAll(".tethra-block-rail")[0];
  const end = top(one) + px(rail, "top") + px(rail, "height");
  assert.ok(end < line && end > line - ROW / 2, `${end} of ${line}`);
});

test("one toolbar: it comes to the block the pointer is over, on any of its rows", async (t) => {
  const { page, replay, changed, layer, asked } = await open(t);
  await replay.play();
  changed();
  assert.equal(toolbarOn(page), null);
  const move = (row: number, over: Record<string, unknown> = {}): void => {
    page.fire(page.surface, "pointermove", { clientY: 100 + TOP + row * ROW + 3, ...over });
  };
  // The recording ran `false`, `false; true` and `ls`; row 3 is the prompt.
  const commands = page.all(".tethra-block-header-cmd-text").map((el) => el.textContent);
  asked();
  for (const row of [0, 1, 2]) {
    move(row);
    assert.equal(asked(), true);
    layer.draw();
    assert.equal(toolbarOn(page), commands[row]);
    // Another pixel of the same row asks for nothing.
    move(row, { clientX: 300 });
    assert.equal(asked(), false);
  }
  // The live prompt offers nothing here, and outside the terminal nothing is.
  move(3);
  layer.draw();
  assert.equal(toolbarOn(page), null);
  move(1);
  layer.draw();
  page.fire(page.surface, "pointerleave");
  layer.draw();
  assert.equal(toolbarOn(page), null);

  // Output rows belong to the command above them, until the next one starts.
  await replay.feed(run("seq 3", "1\r\n2\r\n3\r\n") + prompt(0));
  changed();
  const first = cursorRow(replay.terminal) - 4;
  assert.equal(rowText(replay.terminal, first + 3), "3");
  move(first + 3);
  layer.draw();
  assert.equal(toolbarOn(page), "seq 3");
  // While text is being selected nothing pops up.
  move(0, { buttons: 1 });
  layer.draw();
  assert.equal(toolbarOn(page), "seq 3");
});

test("the toolbar follows the keyboard from block to block, and what came last counts", async (t) => {
  const { page, replay, changed, layer } = await open(t);
  await replay.play();
  changed();
  const commands = page.all(".tethra-block-header-cmd-text").map((el) => el.textContent);
  const rails = page.all(".tethra-block-rail");
  rails[0].focus();
  // At once: the next Tab looks for it.
  assert.equal(toolbarOn(page), commands[0]);
  const order = page.all("button[data-button]").map((button) => button.getAttribute("data-button"));
  assert.deepEqual(order.slice(0, 6), [
    rails[0].getAttribute("data-button"),
    "tool copyCommand",
    "tool copyOutput",
    "tool rerun",
    "tool more",
    rails[1].getAttribute("data-button"),
  ]);
  rails[1].focus();
  assert.equal(toolbarOn(page), commands[1]);
  // The pointer goes to another block, then the keyboard again.
  page.fire(page.surface, "pointermove", { clientY: 100 + TOP + 2 * ROW });
  layer.draw();
  assert.equal(toolbarOn(page), commands[2]);
  rails[0].focus();
  assert.equal(toolbarOn(page), commands[0]);
  // Focus that a press of the pointer left behind asks for nothing.
  page.fire(page.surface, "pointerleave");
  page.focusVisible = false;
  layer.draw();
  assert.equal(toolbarOn(page), null);
});

test("a line that was typed and left is within reach of the keyboard", async (t) => {
  const { page, replay, changed } = await open(t, "z09_empty_ctrlc");
  await replay.play();
  changed();
  const [rail] = page.all(".tethra-block-rail");
  assert.equal(rail.getAttribute("aria-label"), "Not run. Block actions");
  assert.ok(rail.matches(".is-none"));
  rail.focus();
  assert.equal(toolbarOn(page), "half typed");
  assert.deepEqual(
    page.one(".tethra-block-tools").children.map((button) => button.getAttribute("aria-label")),
    ["Copy command", "More"],
  );
});

/** What is written at the ends of rows: [row, what it says], top to bottom. */
const rowEnds = (page: Page): [number, string[]][] =>
  page.all(".tethra-block-row-end").map((end) => {
    const [first, last] = rowsOf(end);
    assert.equal(first, last);
    return [first, end.children.filter((el) => !el.matches(".tethra-block-tools")).map((el) => el.textContent)];
  });

test("where a command's rows stay, the end of its own row says how it ended and has its buttons", async (t) => {
  let clock = Date.UTC(2026, 0, 5, 12, 0);
  const tick = { by: 0 };
  // The shell of this session proves nothing: no row may be replaced, and
  // which command ran is not known.
  const { page, replay, changed, layer } = await open(t, "z24_failed_then_ok", {
    key: null,
    clock: () => (clock += tick.by),
  });
  await replay.play();
  changed();
  const at = formatBlockTime(clock);
  assert.deepEqual(page.all(".tethra-block-chrome-group"), []);
  assert.deepEqual(rowEnds(page), [[0, ["exit 1", at]], [1, [at]], [2, ["exit 3", at]]]);

  const toolbar = (): [number, (string | null)[]] | null => {
    const [tools] = page.all(".tethra-block-tools");
    return tools ? [rowsOf(tools)[0], tools.children.map((el) => el.getAttribute("data-tool"))] : null;
  };
  assert.equal(toolbar(), null);
  page.fire(page.surface, "pointermove", { clientY: 100 + TOP + ROW });
  layer.draw();
  assert.deepEqual(toolbar(), [1, ["copyOutput", "more"]]);
  page.all(".tethra-block-rail")[2].focus();
  assert.deepEqual(toolbar(), [2, ["copyOutput", "more"]]);
  page.focus(null);

  // One that took its time says so, on the row it was typed on and not below
  // it; and nothing while it runs.
  tick.by = 4000;
  await replay.feed("seq 3\r\n\x1b]133;C\x07");
  changed();
  assert.equal(rowEnds(page).length, 3);
  page.fire(page.surface, "pointermove", { clientY: 100 + TOP + 3 * ROW });
  layer.draw();
  assert.equal(toolbar(), null);
  await replay.feed("1\r\n2\r\n3\r\n\x1b]133;D;0\x07\x1b]133;A\x07rig@rig proj % \x1b]133;B\x07");
  changed();
  assert.equal(rowText(replay.terminal, 3), "rig@rig proj % seq 3");
  assert.deepEqual(rowEnds(page).at(-1), [3, ["4s", formatBlockTime(clock - 4000)]]);
  // Its output rows are its own: the pointer there finds the same buttons.
  page.fire(page.surface, "pointermove", { clientY: 100 + TOP + 5 * ROW });
  layer.draw();
  assert.deepEqual(toolbar(), [3, ["copyOutput", "more"]]);
});

test("what is written at the end of a row never reaches over its text", async (t) => {
  let seen = 0;
  for (const name of Object.keys(SHELL_RECORDINGS)) {
    const { page, replay, changed } = await open(t, name, { key: null });
    while (replay.left() > 0) {
      await replay.play(1);
      page.fire(page.surface, "pointermove", { clientY: 100 + TOP + cursorRow(replay.terminal) * ROW - 1 });
      changed();
      const { cols, buffer } = replay.terminal;
      for (const end of page.all(".tethra-block-row-end")) {
        const row = rowsOf(end)[0] + buffer.active.viewportY;
        const cells = Math.floor(Number.parseFloat(end.style.getPropertyValue("max-width")) / (1000 / cols));
        assert.ok(cells > 0);
        const under = buffer.normal.getLine(row)!.translateToString(false, cols - cells);
        assert.equal(under.trim(), "", `${name}, row ${row}`);
        seen += 1;
      }
    }
  }
  assert.ok(seen > 200, `${seen} row ends`);
});

test("a button acts on the block it was pressed for, whatever moves under it meanwhile", async (t) => {
  const copied: string[] = [];
  Object.defineProperty(navigator, "clipboard", {
    value: { writeText: async (text: string) => void copied.push(text) },
    configurable: true,
  });
  const { page, replay, changed, asked } = await open(t);
  await replay.play();
  for (let i = 0; i < 20; i++) await replay.feed(run(`echo ${i}`, `${i}\r\n`) + prompt(0));
  changed();
  const row = cursorRow(replay.terminal) - replay.terminal.buffer.active.viewportY - 1;
  const over = { clientY: 100 + TOP + row * ROW };
  page.fire(page.surface, "pointermove", over);
  changed();
  assert.equal(toolbarOn(page), "echo 19");
  const copy = page.one('[data-tool="copyCommand"]');
  page.fire(copy, "pointerdown", { ...over, buttons: 1 });

  // Another command's rows come under the pointer before the button is let go.
  await replay.feed(run("echo newer", "newer\r\n") + prompt(0));
  changed();
  assert.equal(toolbarOn(page), "echo 19");
  page.fire(copy, "pointerup", over);
  page.fire(copy, "click", { ...over, detail: 1 });
  assert.deepEqual(copied, ["echo 19"]);
  // Now it is the pointer's again.
  assert.equal(asked(), true);
  changed();
  assert.equal(toolbarOn(page), "echo newer");

  // An action that is blocked says why and does nothing.
  await replay.feed(run("sleep 9"));
  changed();
  const rerun = page.one('[data-tool="rerun"]');
  assert.equal(rerun.getAttribute("aria-disabled"), "true");
  assert.equal(rerun.getAttribute("title"), "Re-run. The shell is not at a prompt.");
  page.fire(rerun, "click", { detail: 1 });
  const output = page.one('[data-tool="copyOutput"]');
  assert.equal(output.getAttribute("title"), "Copy output so far. This command has printed nothing yet.");
  const said = getNotices(replay.sessionId);
  page.fire(output, "click", { detail: 1 });
  assert.equal(copied.length, 1);
  assert.equal(getNotices(replay.sessionId), said);
});

test("a rail opens its block's menu, and the toolbar stays with the block until it is closed", async (t) => {
  const requests: BlockMenuRequest[] = [];
  setBlockMenuListener((request) => {
    if (request) requests.push(request);
  });
  t.after(() => setBlockMenuListener(null));
  const { page, replay, changed, layer, asked } = await open(t);
  await replay.play();
  changed();
  const rails = page.all(".tethra-block-rail");
  const commands = page.all(".tethra-block-header-cmd-text").map((el) => el.textContent);

  const press = page.fire(rails[0], "pointerdown", { clientX: 5, clientY: 111 });
  assert.equal(press.prevented, true);
  assert.deepEqual([requests[0].anchorX, requests[0].anchorY, requests[0].align], [11, 111, "start"]);
  assert.equal(requests[0].block.commandText, commands[0]);
  assert.equal(requests[0].returnFocus, undefined, "the pointer opened it");
  page.fire(rails[0], "click", { detail: 1 });
  assert.equal(requests.length, 1, "the click that ends the press opens nothing again");
  layer.draw();
  assert.equal(toolbarOn(page), commands[0]);
  // On its way to the menu the pointer passes other blocks.
  page.fire(page.surface, "pointermove", { clientY: 100 + TOP + 2 * ROW });
  layer.draw();
  assert.equal(toolbarOn(page), commands[0]);

  // Another block's menu takes its place: the first one's end is not its end.
  page.fire(rails[1], "pointerdown", { clientX: 5, clientY: 130 });
  layer.draw();
  assert.equal(toolbarOn(page), commands[1]);

  // The keyboard opens it from the button that has the focus and gets it back.
  rails[2].focus();
  page.fire(rails[2], "click");
  assert.equal(requests.length, 3);
  page.focus(null);
  requests[2].returnFocus?.();
  sameElement(page.activeElement, rails[2]);
  asked();
  requests[2].onClosed?.();
  assert.equal(asked(), true);
  page.focus(null);
  layer.draw();
  assert.equal(toolbarOn(page), commands[2], "the pointer is still there");
});

test("the menu of one block ends when another one opens, and when nothing shows menus any more", () => {
  const ended: string[] = [];
  const shown: (string | undefined)[] = [];
  const ask = (name: string) =>
    requestBlockMenu({ onClosed: () => ended.push(name), anchorX: 0 } as unknown as BlockMenuRequest);
  assert.equal(ask("nobody listens"), false);
  setBlockMenuListener((request) => shown.push(request ? "open" : "gone"));
  assert.equal(ask("first"), true);
  assert.deepEqual(ended, []);
  assert.equal(ask("second"), true);
  assert.deepEqual(ended, ["first"]);
  setBlockMenuListener(null);
  assert.deepEqual(ended, ["first", "second"]);
  assert.deepEqual(shown, ["open", "open"]);
});

test("every line of a command is listed where the pointer meets its header", async (t) => {
  const { page, replay, changed } = await open(t, "z04_multiline");
  await replay.play();
  changed();
  const [loop, ls] = page.all(".tethra-block-chrome-group");
  assert.equal(loop.getAttribute("title"), "for i in 1 2 3; do\necho $i\ndone");
  assert.equal(ls.getAttribute("title"), null, "the header shows all of it");
  // The header's own parts let the pointer through (styles.css): a title on
  // one of them would never be seen.
  for (const part of page.all("span")) assert.equal(part.getAttribute("title"), null);
});

test("the wheel over a header, a rail or a button is the terminal's", async (t) => {
  class Wheel {
    constructor(
      readonly type: string,
      readonly from: { deltaY: number },
    ) {}
  }
  Object.defineProperty(globalThis, "WheelEvent", { value: Wheel, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, "WheelEvent"));
  const got: [string, number][] = [];
  let handled = true;
  const screen = {
    dispatchEvent(event: Wheel) {
      got.push([event.type, event.from.deltaY]);
      return !handled;
    },
  };
  const { page, replay, changed, layer } = await open(t, "z24_failed_then_ok", undefined, {
    querySelector: (selector: string) => (selector === ".xterm-screen" ? { ...screen, style: {} } : null),
  });
  await replay.play();
  changed();
  page.fire(page.surface, "pointermove", { clientY: 100 + TOP });
  layer.draw();
  for (const selector of [".tethra-block-chrome-group", ".tethra-block-rail", '[data-tool="copyCommand"]']) {
    const { prevented } = page.fire(page.all(selector)[0], "wheel", { deltaY: -40 });
    assert.deepEqual(got.splice(0), [["wheel", -40]], selector);
    assert.equal(prevented, true);
  }
  // Nowhere left to scroll to: what is around the terminal may have it.
  handled = false;
  assert.equal(page.fire(page.all(".tethra-block-rail")[0], "wheel", { deltaY: -40 }).prevented, false);
});

test("a press on a header begins a selection, but is none for a program that has the mouse", async (t) => {
  class Press {
    constructor(readonly type: string) {}
  }
  Object.defineProperty(globalThis, "MouseEvent", { value: Press, configurable: true });
  t.after(() => Reflect.deleteProperty(globalThis, "MouseEvent"));
  const pressed: string[] = [];
  const screen = { style: {}, dispatchEvent: ({ type }: Press) => void pressed.push(type) };
  const { page, replay, changed } = await open(t, "z24_failed_then_ok", undefined, {
    querySelector: (selector: string) => (selector === ".xterm-screen" ? screen : null),
  });
  giveSelection(replay.terminal);
  await replay.play();
  changed();
  const press = () => page.fire(page.all(".tethra-block-chrome-group")[0], "mousedown", { detail: 1 });
  press();
  assert.deepEqual(pressed, ["mousedown"]);
  await replay.feed("\u001b[?1000h\u001b[?1006h");
  press();
  assert.deepEqual(pressed, ["mousedown"]);
});

test("an agent's session always offers its menu on its newest command, and says when the agent waits", async (t) => {
  const { page, replay, changed } = await open(t);
  const asked: string[] = [];
  setBlockSessionContext(replay.sessionId, {
    isAgentSession: true,
    onJumpToAgent: () => asked.push("jump"),
    onReview: () => asked.push("review"),
    waiting: true,
    waitingMessage: "Allow \u202egit push?",
  });
  await replay.play();
  changed();
  assert.equal(toolbarOn(page), "sh -c 'exit 3'");
  assert.ok(page.one(".tethra-block-tools").matches(".is-resting"));
  assert.deepEqual(page.one(".tethra-block-tools").children.map((el) => el.getAttribute("data-tool")), ["copyCommand", "copyOutput", "rerun", "more"]);

  const banner = page.one(".tethra-block-waiting");
  assert.equal(banner.children[1].textContent, "Program message: Allow �git push?");
  const under = TOP + (cursorRow(replay.terminal) + 1) * ROW;
  assert.equal(banner.style.getPropertyValue("top"), `${under + 4}px`);
  page.fire(page.one(".tethra-block-review-btn"), "click", { detail: 1 });
  assert.deepEqual(asked, ["review"]);
  // It is the same element while the session goes on, and gone with the wait.
  await replay.feed(run("echo x", "x\r\n") + prompt(0));
  changed();
  assert.equal(page.one(".tethra-block-waiting"), banner);
  setBlockSessionContext(replay.sessionId, { waiting: false });
  changed();
  assert.equal(page.all(".tethra-block-waiting").length, 0);
});

test("a layer that is taken away leaves nothing behind", async (t) => {
  const { page, replay, changed, layer } = await open(t);
  await replay.play();
  changed();
  assert.ok(page.root.heard > 0 && page.surface.heard > 0 && page.window.heard > 0);
  layer.dispose();
  assert.deepEqual([page.root.heard, page.surface.heard, page.window.heard], [0, 0, 0]);
  assert.equal(page.root.childElementCount, 0);
});

const numbered = (from: number, to: number): string =>
  Array.from({ length: to - from + 1 }, (_, i) => `line ${from + i}\r\n`).join("");

/** A terminal of ten rows in which `seq 40` ran, between two short commands. */
async function openLong(t: TestContext): Promise<Open & { start: number }> {
  const opened = await open(t);
  const { replay } = opened;
  await replay.play(1);
  replay.terminal.resize(100, 10);
  await replay.feed(run("pwd", "/proj\r\n") + prompt(0) + run("seq 40", numbered(1, 40)) + prompt(3));
  for (let i = 0; i < 12; i++) await replay.feed(run("true") + prompt(0));
  const seq = getBlockChromeSnapshot(replay.sessionId)?.blocks.find((b) => b.commandText === "seq 40");
  assert.ok(seq);
  return { ...opened, start: seq.promptLine };
}

/** What the header at the top of the screen says, if there is one. */
function atTop(page: Page): string | null {
  const strips = page.all(".tethra-block-sticky");
  assert.ok(strips.length <= 1);
  return strips[0]?.querySelectorAll(".tethra-block-header-cmd-text")[0]?.textContent ?? null;
}

test("the header of a long command stays at the top while its start is above the screen", async (t) => {
  const { page, replay, layer, prefs, start } = await openLong(t);
  const { terminal } = replay;
  const top = (row: number): string | null => {
    terminal.scrollToLine(row);
    layer.draw();
    const said = atTop(page);
    // It stands on the first row and on no other, and its own header is gone.
    if (said !== null) {
      const [from, to] = page.one(".tethra-block-sticky").edges;
      assert.deepEqual([from, to], [0, TOP + ROW]);
      const commands = page.all(".tethra-block-header-cmd-text").map((el) => el.textContent);
      assert.equal(commands.filter((text) => text === said).length, 1);
      // What is under it can be read one step up: there is a row to go to.
      assert.ok(terminal.buffer.active.viewportY > 0);
    }
    const below = page.host.parentElement?.style.getPropertyValue("--block-pinned-h");
    assert.equal(below, said === null ? "0px" : `${TOP + ROW}px`, "where the notices begin");
    return said;
  };
  assert.equal(top(start - 1), null);
  assert.equal(top(start), null, "its own header is the first row");
  assert.equal(top(start + 1), "seq 40");
  assert.equal(top(start + 20), "seq 40");
  assert.equal(page.one(".tethra-block-sticky").getAttribute("data-state"), "failed");
  assert.match(page.one(".tethra-block-sticky").textContent, /\u2715.*seq 40.*exit 3/);
  assert.equal(top(start + 39), "seq 40", "two rows of its output are left");
  assert.equal(top(start + 40), null, "one is left: under the header there would be none");

  prefs.sticky = false;
  assert.equal(top(start + 20), null, "switched off");
  assert.equal(page.all(".tethra-block-rail").length, 1);
  prefs.sticky = true;
});

test("one press goes back to the start, and the keyboard goes on from there", async (t) => {
  const { page, replay, layer, start } = await openLong(t);
  const scroll = (row: number): void => {
    replay.terminal.scrollToLine(row);
    layer.draw();
  };
  scroll(start + 12);
  const button = page.one(".tethra-block-sticky-start");
  assert.equal(button.getAttribute("title"), "Back to the start of seq 40");
  assert.match(button.getAttribute("aria-label") ?? "", /^Back to the start of seq 40\. Failed with exit status 3/);
  button.click();
  assert.equal(replay.terminal.buffer.active.viewportY, start);
  assert.equal(atTop(page), null);
  sameElement(page.activeElement, page.body);

  scroll(start + 12);
  page.focus(page.one(".tethra-block-sticky-start"));
  page.one(".tethra-block-sticky-start").click();
  assert.equal(replay.terminal.buffer.active.viewportY, start);
  const list = page.one(".tethra-block-list");
  sameElement(page.activeElement, list);
  const current = page.one(".tethra-block-option.is-current");
  assert.equal(list.getAttribute("aria-activedescendant"), current.getAttribute("id"));
  assert.match(current.getAttribute("aria-label") ?? "", /^seq 40, failed with exit status 3, /);
});

test("the block at the top has its buttons in the header that stays there", async (t) => {
  const { page, replay, layer, start, asked } = await openLong(t);
  replay.terminal.scrollToLine(start + 12);
  layer.draw();
  asked();
  page.fire(page.surface, "pointermove", { clientY: 100 + TOP + 5 * ROW + 3 });
  assert.ok(asked());
  layer.draw();
  const tools = page.one(".tethra-block-tools");
  assert.ok(page.one(".tethra-block-sticky").contains(tools));
  assert.deepEqual(
    tools.children.map((el) => el.getAttribute("data-tool")),
    ["copyCommand", "copyOutput", "rerun", "more"],
  );
});

test("while a command runs its header stays only where no program can be drawing", async (t) => {
  const { page, replay, layer, changed } = await open(t);
  await replay.play(1);
  replay.terminal.resize(100, 10);
  const at = (): string | null => {
    changed();
    return atTop(page);
  };
  const start = cursorRow(replay.terminal);
  await replay.feed(run("make", numbered(1, 12)));
  // Its start left the screen a moment ago. A program that uses all of the
  // screen does the same when it starts, and the first row is its own.
  assert.equal(replay.terminal.buffer.active.viewportY, start + 4);
  assert.equal(at(), null);
  // Up in the scrollback nothing is drawn any more.
  replay.terminal.scrollLines(-2);
  assert.equal(at(), "make");
  replay.terminal.scrollToBottom();
  await replay.feed(numbered(13, 17));
  assert.equal(at(), null);
  await replay.feed("line 18\r\n");
  assert.equal(at(), "make", "a whole screen of output is above the screen");

  // A full-screen program has every row.
  await replay.feed("\x1b[?1049h");
  assert.equal(at(), null);
  assert.equal(page.root.children.length, 0);
  await replay.feed("\x1b[?1049l");
  assert.equal(at(), "make");
  layer.clear();
});

test("no header stays where there is none: the shell proved nothing, or the rows are gone", async (t) => {
  const unsigned = await open(t, undefined, { key: null });
  await unsigned.replay.play(1);
  unsigned.replay.terminal.resize(100, 10);
  await unsigned.replay.feed(run("seq 40", numbered(1, 40)) + prompt(0));
  unsigned.replay.terminal.scrollLines(-10);
  unsigned.changed();
  assert.equal(atTop(unsigned.page), null);
  assert.equal(unsigned.page.all(".tethra-block-rail").length, 1);

});

test("a long command keeps its header when its first rows have left the scrollback", async (t) => {
  const trimmed = await open(t);
  await trimmed.replay.play(1);
  trimmed.replay.terminal.resize(100, 10);
  trimmed.replay.terminal.options.scrollback = 20;
  await trimmed.replay.feed(run("seq 60", numbered(1, 60)) + prompt(0));
  for (const row of [0, 5, 20]) {
    trimmed.replay.terminal.scrollToLine(row);
    trimmed.changed();
    assert.equal(atTop(trimmed.page), "seq 60", String(row));
  }
  const back = trimmed.page.all("button").map((button) => button.getAttribute("aria-label") ?? "");
  assert.ok(back.includes("To the first line that is left of seq 60. Succeeded"), back.join());
});

test("the time in a running command's header goes on while nothing is printed", async (t) => {
  const { page, replay, changed, layer, asked, seen } = await open(t);
  await replay.play(1);
  await replay.feed(run("sleep 60"));
  const startedAt = getBlockChromeSnapshot(replay.sessionId)?.blocks.at(-1)?.meta.startedAt;
  assert.ok(startedAt);
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: startedAt });
  changed();
  const time = (): string => page.all(".tethra-block-header-took")[0]?.textContent ?? "no header";
  assert.equal(time(), "", "nothing before the first second is over");
  asked();
  const times: string[] = [];
  for (let second = 0; second < 3; second++) {
    t.mock.timers.tick(980);
    assert.equal(asked(), false);
    t.mock.timers.tick(25);
    assert.equal(asked(), true);
    page.take();
    layer.draw();
    times.push(time());
    // The text and the rail's name for it, and nothing else on the page.
    assert.deepEqual([...new Set(page.take())].sort(), ["aria-label", "text", "title"]);
  }
  assert.deepEqual(times, ["1s", "2s", "3s"]);

  // Nobody sees a session behind another one: its clock stands still.
  seen.shown = false;
  layer.draw();
  t.mock.timers.tick(5000);
  assert.equal(asked(), false);
  seen.shown = true;
  layer.draw();
  assert.equal(time(), "8s");

  // A command that ended has no clock, and neither has a prompt.
  t.mock.timers.reset();
  await replay.feed(prompt(0));
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: startedAt + 9000 });
  changed();
  asked();
  t.mock.timers.tick(5000);
  assert.equal(asked(), false);
});

test("a line stands between blocks, and a failed one has another sign, not just another colour", async (t) => {
  const { page, replay, changed } = await open(t);
  await replay.play();
  changed();
  const items = page.all(".tethra-block-item");
  const look = items.map((item) => [
    item.querySelectorAll(".tethra-block-header-cmd-text")[0]?.textContent ?? "",
    item.matches(".is-divided"),
    item.querySelectorAll(".tethra-block-header-prompt")[0]?.textContent ?? "",
    item.querySelectorAll(".tethra-block-status-tag")[0]?.textContent ?? "",
  ]);
  assert.deepEqual(look, [
    // Nothing is above the first row of the screen.
    ["false", false, "✕", "exit 1"],
    ["true", true, "❯", ""],
    ["sh -c 'exit 3'", true, "✕", "exit 3"],
    // The prompt being typed at: the box shows it.
    ["", false, "", ""],
  ]);
});

test("each row of a command is drawn by itself, and what is selected in it is marked", async (t) => {
  const { page, replay, changed } = await open(t);
  const loop = "for i in a\ndo echo '\u2588\u2557'\ndone";
  await replay.play();
  giveSelection(replay.terminal);
  const first = cursorRow(replay.terminal);
  const typed = loop.replace(/\n/g, "\r\n");
  await replay.feed(`${typed}\r\n${mark("C", `;cmdline_url=${encodeURIComponent(loop)}`)}x\r\n${prompt(0)}`);
  selectTo(replay.terminal, [4, first], [5, first + 2]);
  changed();
  const groups = page.all(".tethra-block-chrome-group");
  const header = groups.find((group) => group.querySelectorAll(".tethra-block-header-cmd-row").length > 0)!;
  assert.ok(header, groups.map((group) => group.textContent).join(" | "));
  assert.deepEqual(
    header.querySelectorAll(".tethra-block-header-cmd-row").map((row) => row.textContent),
    ["for i in a\n", "do echo '\u2588\u2557'\n", "done"],
  );
  const marks = header.querySelectorAll(".is-selected").map(({ style }) =>
    ["--row", "--from", "--cells"].map((name) => Number(style.getPropertyValue(name))));
  const { cols } = replay.terminal;
  assert.deepEqual(marks, [[0, 4, cols - 4], [1, 0, cols], [2, 0, 5]]);
});

test("a word is what the terminal takes for one", () => {
  const text = "cat (src/a.ts) next\nline";
  const word = (at: number): string => {
    const { from, to } = wordAt(text, at, " ()");
    return text.slice(from, to);
  };
  assert.deepEqual([0, 4, 8, 15, 18, 20].map(word), ["cat", "(", "src/a.ts", "next", "next", "line"]);
});

/** A shell with three commands, whose rows can be clicked and selected. */
async function openRows(t: TestContext) {
  const opened = await open(t);
  const { page, replay, changed } = opened;
  const { terminal, sessionId } = replay;
  giveSelection(terminal);
  await replay.play();
  for (const one of ["alpha beta", "gamma"]) await replay.feed(run(`echo ${one}`, `${one}\r\n`) + prompt(0));
  changed();
  const screen = new FakeElement(page, "div");
  screen.setAttribute("class", "xterm-screen");
  page.surface.appendChild(screen);
  const rowOf = (text: string): number => {
    const { active } = terminal.buffer;
    for (let row = 0; row < terminal.rows; row++) if (rowText(terminal, active.viewportY + row) === text) return row;
    throw new Error(`no row reads ${text}`);
  };
  const click = (text: string, how: Record<string, unknown> = {}, moved = 0): void => {
    const clientY = 100 + TOP + (rowOf(text) + 0.5) * ROW;
    page.fire(screen, "pointerdown", { clientX: 60, clientY });
    page.fire(screen, "click", { clientX: 60 + moved, clientY, detail: 1, ...how });
    changed();
  };
  const commands = () =>
    (chosenBlocks(sessionId)?.ids ?? []).map(
      (id) => getBlockChromeSnapshot(sessionId)!.blocks.find((block) => block.id === id)!.commandText,
    );
  return { ...opened, click, commands };
}

test("a click on the output of a command chooses it, and a second one lets it go", async (t) => {
  const { click, commands } = await openRows(t);
  click("alpha beta");
  assert.deepEqual(commands(), ["echo alpha beta"]);
  click("gamma");
  assert.deepEqual(commands(), ["echo gamma"]);
  click("gamma");
  assert.deepEqual(commands(), []);
});

test("a click in the rows that is meant for something else chooses nothing", async (t) => {
  const { click, commands, other, replay, changed } = await openRows(t);
  click("gamma", { detail: 2 });
  click("gamma", { metaKey: true });
  click("gamma", {}, 12);
  other.link = true;
  click("gamma");
  assert.deepEqual(commands(), []);
  other.link = false;
  other.program = true;
  click("gamma");
  assert.deepEqual(commands(), []);
  other.program = false;
  selectTo(replay.terminal, [0, 1], [3, 1]);
  click("gamma");
  replay.terminal.clearSelection();
  assert.deepEqual(commands(), []);
  // What a command that runs shows, and the rows above it while it has the mouse.
  await replay.feed(`${run("cat")}typed\r\n`);
  changed();
  click("typed");
  assert.deepEqual(commands(), []);
  await replay.feed("\u001b[?1000h");
  click("gamma");
  assert.deepEqual(commands(), []);
  await replay.feed("\u001b[?1000l");
  changed();
  click("gamma");
  assert.deepEqual(commands(), ["echo gamma"]);
});

test("a double click in a header selects the word there, and beside the command nothing", async (t) => {
  const { page, replay } = await openRows(t);
  const { terminal } = replay;
  const header = page.all(".tethra-block-chrome-group").find((el) => el.textContent.includes("alpha"))!;
  const top = rowsOf(header)[0];
  const press = (col: number, detail: number) => {
    // `rowsAt` has rows of 1000 pixels that begin 14 to the right.
    const clientX = 14 + ((col + 0.5) * 1000) / terminal.cols;
    page.fire(header, "mousedown", { clientX, clientY: 100 + TOP + (top + 0.5) * ROW, detail });
    const at = terminal.getSelectionPosition();
    terminal.clearSelection();
    return at && [at.start.x, at.end.x];
  };
  // "echo alpha beta" begins in the third column.
  assert.deepEqual(press(9, 2), [7, 12]);
  assert.deepEqual(press(9, 3), [2, 17]);
  assert.equal(press(40, 2), undefined);
});
