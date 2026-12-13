// Where the rows of a terminal stand over the prompt box, and what is drawn
// with them: ../blockChrome.ts over a real terminal, with the page's part of it
// (../rowsStage.ts) written down.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { createBlockLayer } from "../blockChrome";
import { describeBlock } from "../blockModel";
import {
  getBlockChromeSnapshot,
  readWaitingPrompt,
  sessionFullScreen,
  setLineInBox,
  setUncoverLivePrompt,
  startedSince,
} from "../blocks";
import { takeRowsOut } from "../scrollbackRows";
import { FakeElement, Page, rowsAt } from "./blockPage";
import { RECORDING_KEY } from "./blockRecordingsShell";
import { openMarkedReplay } from "./blockReplay";

const ROW = 17;
const ROWS = 12;

const mark = (letter: string, rest = ""): string => `\x1b]133;${letter}${rest};k=${RECORDING_KEY}\x07`;
/** A prompt of one row, or of two with an empty row above them. */
const prompt = (status?: number, head = ""): string =>
  `${status === undefined ? "" : mark("D", `;${status}`)}${mark("A", ";v=2;sh=zsh")}${head}% ${mark("B")}`;
const run = (line: string, output = ""): string =>
  `${line}\r\n${mark("C", `;cmdline_url=${encodeURIComponent(line)}`)}${output}`;
const PLACE = "\x1b]7;file://rig/home/rig/proj\x07";

let sessions = 0;

async function open(t: TestContext, atBox = () => true) {
  const sessionId = `at-box-${++sessions}`;
  const replay = await openMarkedReplay({ cols: 60, rows: ROWS, key: RECORDING_KEY, steps: [] } as never, sessionId);
  const { terminal } = replay;
  const page = new Page().enter();
  const ground = new FakeElement(page, "div");
  let down = 0;
  let room = ROWS;
  const layerOf = () => createBlockLayer({
    root: page.host,
    terminal,
    snapshot: () => getBlockChromeSnapshot(sessionId),
    fullScreen: () => sessionFullScreen(sessionId),
    request: () => {},
    shown: () => true,
    sticky: () => true,
    atBox,
    measure: () => ({ ...rowsAt(ROWS, ROW), rootTop: 100 + down }),
    stage: {
      rowHeight: () => ROW,
      room: () => room,
      put: (to) => {
        down = to;
      },
      ground: ground as unknown as HTMLElement,
      dispose: () => {},
    },
  });
  let layer = layerOf();
  t.after(() => {
    layer.dispose();
    replay.close();
  });
  return {
    sessionId,
    terminal,
    page,
    ground,
    layer,
    /** Writes to the terminal and gives the rows the picture is moved by. */
    async say(text: string): Promise<number> {
      await replay.feed(text);
      layer.forget();
      layer.draw();
      return down / ROW;
    },
    /** The pane changes its place: what is drawn over its rows is made anew. */
    moved(): void {
      layer.dispose();
      layer = layerOf();
      layer.draw();
    },
    scroll(lines: number): number {
      terminal.scrollLines(lines);
      layer.draw();
      return down / ROW;
    },
    /** The window has room for so many rows, and the terminal has its old size. */
    grow(rows: number): number {
      room = rows;
      layer.draw();
      return down / ROW;
    },
  };
}

test("the last row that says something stands at the foot, and the prompt that waits is not shown", async (t) => {
  const { say, page, layer } = await open(t);
  assert.equal(await say(prompt()), ROWS - 1 / ROW, "nothing but the prompt: all is empty");
  // "% echo one", "one" and the prompt below them.
  assert.equal(await say(run("echo one", "one\r\n") + prompt(0)), ROWS - 2);
  assert.equal(page.host.style.getPropertyValue("--block-down"), `${(ROWS - 2) * ROW}px`);
  assert.equal(layer.endInView(), true);
  const blank = page.one(".tethra-block-overlay-blank");
  assert.deepEqual(blank.edges, [8 + 2 * ROW, 8 + 3 * ROW], "over the row of the prompt");
  // What is typed is in the box.
  assert.equal(await say("ls -l"), ROWS - 2);
});

test("while a command runs the rows only go up, and the next prompt is measured anew", async (t) => {
  const { say } = await open(t);
  await say(prompt());
  // The cursor's empty row is in use: the output comes there.
  assert.equal(await say(run("make")), ROWS - 2);
  assert.equal(await say("a\r\nb\r\nc"), ROWS - 4);
  // A program that draws its lines again, and fewer of them.
  assert.equal(await say("\x1b[2A\r\x1b[J"), ROWS - 4);
  assert.equal(await say(`a\r\n${prompt(0)}`), ROWS - 2);
});

test("nothing is moved on the other screen, without the box, and where no mark is signed", async (t) => {
  const { say, layer } = await open(t);
  await say(prompt() + run("vim notes"));
  assert.equal(await say("\x1b[?1049h\x1b[2J~\r\n~"), 0);
  assert.equal(layer.endInView(), true, "it has no rows to go back to");
  assert.notEqual(await say(`\x1b[?1049l${prompt(0)}`), 0);

  const top = await open(t, () => false);
  assert.equal(await top.say(prompt() + run("echo one", "one\r\n") + prompt(0)), 0);

  const bare = await open(t);
  const unsigned = (text: string) => text.replaceAll(`;k=${RECORDING_KEY}`, "");
  assert.equal(await bare.say("Welcome\r\n"), 0, "before the first mark");
  assert.equal(await bare.say(unsigned(prompt() + run("echo one", "one\r\n") + prompt(0))), 0);
});

test("scrolling back fills the empty part first, and the end is in view until then", async (t) => {
  const { say, scroll, layer } = await open(t);
  const many = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\r\n");
  assert.equal(await say(prompt() + run("seq 30", `${many}\r\n`) + prompt(0)), 1, "the row of the prompt");
  // Ctrl+L: the rows above are there, and the screen is empty again.
  assert.equal(await say(`\x1b[H\x1b[2J${prompt()}${run("echo", "one\r\n")}${prompt(0)}`), ROWS - 2);
  assert.equal(scroll(-3), ROWS - 5);
  assert.equal(layer.endInView(), true);
  assert.equal(scroll(-(ROWS - 5)), 0);
  assert.equal(layer.endInView(), true);
  assert.equal(scroll(-1), 0);
  assert.equal(layer.endInView(), false);
  assert.equal(scroll(1000), ROWS - 2);
});

test("what a command of many lines pushes out of the screen comes back into view", async (t) => {
  const { say, scroll, layer, sessionId, terminal } = await open(t);
  const many = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\r\n");
  await say(prompt() + run("seq 30", `${many}\r\n`) + prompt(0));
  const seen = (): [number, string] => {
    const { baseY, viewportY } = terminal.buffer.active;
    return [baseY - viewportY, terminal.buffer.active.getLine(viewportY)!.translateToString(true)];
  };
  assert.deepEqual(seen(), [0, "line 19"]);
  const typed = async (count: number): Promise<void> => {
    const lines = Array.from({ length: count }, (_, i) => `echo ${i}`);
    setLineInBox(sessionId, lines.join("\n"), false);
    await say(lines.join("\r\n"));
  };
  await typed(8);
  // The shell's copy of it has pushed seven rows up, and is not to be seen.
  assert.deepEqual(seen(), [7, "line 19"]);
  assert.equal(layer.endInView(), true);
  // It is given up by the keys: the rows of the copy are empty.
  setLineInBox(sessionId, "", false);
  await say("\x1b[7A\r% \x1b[J");
  assert.deepEqual(seen(), [7, "line 19"]);
  // Whoever scrolls is left where he is.
  scroll(-2);
  await say("");
  assert.deepEqual(seen(), [9, "line 17"]);
  scroll(1000);
  assert.deepEqual(seen(), [7, "line 19"]);
  // With the next command the view is at the end again.
  setLineInBox(sessionId, null, false);
  await say(`${run("ls", "a\r\nb\r\n")}`);
  assert.equal(seen()[0], 0);
  await say(prompt(0));
  assert.equal(seen()[0], 0);
  // Ctrl+L: the screen is to be empty.
  await say(`\x1b[H\x1b[2J${prompt()}`);
  assert.equal(seen()[0], 0);
});

test("the view is at the end again however a command of many lines was left", async (t) => {
  const { say, moved, sessionId, terminal } = await open(t);
  const many = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\r\n");
  const back = (): number => terminal.buffer.active.baseY - terminal.buffer.active.viewportY;
  const typed = async (): Promise<void> => {
    const lines = Array.from({ length: 8 }, (_, i) => `echo ${i}`);
    setLineInBox(sessionId, lines.join("\n"), false);
    await say(lines.join("\r\n"));
    assert.equal(back(), 7);
  };
  /** Ctrl+C: the next prompt is there before anything is drawn. */
  const givenUp = async (): Promise<void> => {
    setLineInBox(sessionId, "", false);
    await say(`^C\r\n${prompt()}`);
    assert.equal(back(), 0);
  };
  await say(prompt() + run("seq 30", `${many}\r\n`) + prompt(0));
  await typed();
  moved();
  assert.equal(back(), 7, "the pane was split");
  await givenUp();
  // The scrollback is full: the rows above move up with each new one.
  terminal.options.scrollback = terminal.buffer.active.baseY;
  await typed();
  await givenUp();
  // Ctrl+L in tmux: the rows go up, and the prompt with them to the top.
  await say(`${"\n".repeat(ROWS - 1)}\x1b[1;3H`);
  assert.equal(back(), 0);
  // Also with the command in the box.
  await say(`\x1b[${ROWS};1H\r\n${prompt()}`);
  await typed();
  await say(`${"\n".repeat(ROWS - 8)}\x1b[8;7H`);
  assert.equal(back(), 0);
  // And with an empty row in front of the prompt.
  setLineInBox(sessionId, "", false);
  await say(`\x1b[${ROWS};1H\r\n${prompt(undefined, "\r\n")}`);
  await say(`${"\n".repeat(ROWS - 2)}\x1b[2;3H`);
  assert.equal(back(), 0);
});

test("what Ctrl+L has sent up stays there when the pages of a program are taken away", async (t) => {
  const { say, terminal } = await open(t);
  const lines = (count: number): string => Array.from({ length: count }, (_, i) => `line ${i}\r\n`).join("");
  const { active } = terminal.buffer;
  const back = (): number => active.baseY - active.viewportY;
  await say(prompt() + run("seq 30", lines(30)) + prompt(0));
  await say(`${"\n".repeat(ROWS - 1)}\x1b[1;3H`);
  assert.equal(back(), 0);
  const first = active.baseY;
  // tmux gives the screen back, and then what it says of its rows arrives.
  await say(run("less notes", `${lines(40)}\x1b[${ROWS};1H${"\n".repeat(ROWS)}\x1b[H% less notes\r\n`) + prompt(0));
  assert.equal(back(), 0);
  takeRowsOut(terminal, first, active.baseY);
  await say("");
  assert.deepEqual([active.baseY, back()], [first, 0]);
});

test("the header of a long command stands on the rows that are scrolled back to", async (t) => {
  const { say, scroll, layer, page } = await open(t);
  const header = () => {
    const strip = page.all(".tethra-block-sticky")[0];
    return strip && { edges: strip.edges, text: strip.querySelectorAll(".tethra-block-header-cmd-text")[0]?.textContent };
  };
  const notices = () => page.host.parentElement?.style.getPropertyValue("--block-pinned-h");
  /** The command whose buttons are there with the pointer that far above the rows. */
  const pointed = (above: number) => {
    const to = Number.parseFloat(page.host.style.getPropertyValue("--block-down"));
    page.fire(page.surface, "pointermove", { clientY: 100 + to + 8 - above });
    layer.draw();
    const at = page.all(".tethra-block-tools")[0]?.closest("[data-block-id]");
    return at?.querySelectorAll(".tethra-block-header-cmd-text")[0]?.textContent;
  };
  const many = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\r\n");
  await say(prompt() + run("seq 30", `${many}\r\n`) + prompt(0));
  assert.deepEqual(header(), { edges: [-ROW, 8], text: "seq 30" }, "at the top: the rows are one further down");
  assert.equal(notices(), `${8 + ROW}px`);
  await say(`\x1b[H\x1b[2J${prompt()}${run("echo", "one\r\n")}${prompt(0)}`);
  assert.equal(header(), undefined);
  assert.equal(scroll(-3), ROWS - 5);
  assert.deepEqual(header(), { edges: [-ROW, 8], text: "seq 30" }, "right above them, with nothing over it");
  assert.equal(notices(), "0px", "there is room above it");
  assert.equal(pointed(3), "seq 30");
  assert.equal(pointed(ROW + 7), "seq 30");
  assert.equal(pointed(ROW + 9), undefined, "nothing is there");
  assert.equal(scroll(6 - ROWS), 1);
  assert.deepEqual(header()?.edges, [-ROW, 8], "at the top of the window");
  assert.equal(notices(), `${8 + ROW}px`);
  assert.equal(scroll(-1), 0);
  assert.deepEqual(header()?.edges, [0, 8 + ROW], "over the first row");
  // A box that has grown takes the place of rows, and the header goes with them.
  scroll(1000);
  scroll(-3);
  layer.place(ROW);
  assert.equal(scroll(0), ROWS - 6);
  assert.deepEqual(header()?.edges, [-ROW, 8]);
});

test("under a header that stays there is no empty row, and nothing moves when the command ends", async (t) => {
  const { say, scroll, layer } = await open(t);
  const many = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\r\n");
  // The shell leaves an empty row above its prompt.
  const next = `\r\n${prompt(0)}`;
  await say(prompt());
  assert.equal(await say(run("seq 30", `${many}\r\n`)), 0);
  // Two rows more are on the screen. The last line of the output was on the
  // row above the last one, and is two rows further up now.
  assert.equal(await say(next), 1);
  // The box is taller by a row: it takes the one that is free above it.
  layer.place(ROW);
  assert.equal(scroll(0), 1);
  layer.place(2 * ROW);
  assert.equal(scroll(0), 0);
  layer.place(0);
  // Back to where the command begins, and its own header is in view.
  assert.equal(scroll(-1), 1);
  assert.equal(scroll(-1), 0);
  assert.equal(scroll(1000), 1);
  // An output that has room stands at the box, below what is empty.
  assert.equal(await say(`\x1b[H\x1b[2J${prompt()}${run("echo", "one\r\n")}${next}`), ROWS - 2);
});

test("under a header that stays the rows wait at the box for a window that has grown", async (t) => {
  const { say, grow, page } = await open(t);
  const many = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\r\n");
  await say(prompt() + run("seq 30", `${many}\r\n`));
  const part = 7 / ROW;
  assert.equal(grow(ROWS + 3 + part), 3 + part, "the box of a running command is gone");
  assert.equal(await say(prompt(0)), 4 + part);
  assert.deepEqual(page.one(".tethra-block-sticky").edges, [-ROW, 8], "it stands on them");
  // Where a part of a row is left over, the header is at the top all the same.
  assert.equal(grow(ROWS + part), 1);
});

test("the rows go up to such a header only where it is above the output on a full screen", async (t) => {
  const many = Array.from({ length: 30 }, (_, i) => `line ${i}`).join("\r\n");
  const { say } = await open(t);
  // It takes the lower rows away and leaves the cursor there.
  await say(prompt() + run("seq 30; tput cup 5 0; tput ed", `${many}\r\n\x1b[6;1H\x1b[J`));
  assert.equal(await say(prompt(0)), ROWS - 5);

  // Its last rows are scrolled into view, above a screen that another command fills.
  const other = await open(t);
  const few = Array.from({ length: ROWS - 7 }, (_, i) => `row ${i}`).join("\r\n");
  await other.say(prompt() + run("seq 30", `${many}\r\n`) + prompt(0));
  await other.say(run("seq 5", `${few}\r\n`) + prompt(0));
  for (let i = 0; i < 4; i++) await other.say(`\r\n${prompt()}`);
  assert.equal(await other.say(`\r\n${prompt()}`), 6, "six prompts in which nothing ran");
  assert.equal(other.scroll(-2), 4);
});

test("a prompt of several rows is hidden whole, and comes back over a command that ran", async (t) => {
  const { say, page, sessionId } = await open(t);
  const head = "\r\n~/proj on main (kube: web)\r\n";
  assert.equal(await say(PLACE + prompt(undefined, head)), ROWS - 1 / ROW);
  assert.deepEqual(page.one(".tethra-block-overlay-blank").edges, [8, 8 + 3 * ROW]);
  assert.deepEqual(readWaitingPrompt(sessionId)?.map((line) => line.trim()), ["", "~/proj on main (kube: web)", "%"]);

  // The empty row, its head, its line and the output: four rows.
  assert.equal(await say(run("ls", "file\r\n") + prompt(0, head)), ROWS - 4);
  const header = page.one(".tethra-block-chrome-group");
  assert.deepEqual(header.edges, [8 + 2 * ROW, 8 + 3 * ROW], "its head stays readable");
  // The prompt above says where it ran; a screen reader is told all the same.
  assert.doesNotMatch(header.textContent, /proj/);
  const block = getBlockChromeSnapshot(sessionId)!.blocks[0];
  assert.match(describeBlock(block, 1), /proj/);

  assert.equal(readWaitingPrompt(sessionId)?.length, 3);
  await say(run("sleep 5"));
  assert.equal(readWaitingPrompt(sessionId), null, "a command runs");
});

test("prompts left empty above the one that waits are free as well", async (t) => {
  const { say } = await open(t);
  await say(prompt() + run("echo one", "one\r\n") + prompt(0));
  assert.equal(await say(`\r\n${prompt()}`), ROWS - 2);
  assert.equal(await say(`\r\n${prompt()}`), ROWS - 2);
});

test("what was printed above one that was left empty stays", async (t) => {
  // Between the two, by a program in the background.
  const { say } = await open(t);
  await say(prompt() + run("echo one", "one\r\n") + prompt(0));
  assert.equal(await say(`\r\nwatch out\r\n${prompt()}`), ROWS - 4);
  // Above the first of them, by the shell.
  const other = await open(t);
  await other.say(prompt() + run("echo one", "one\r\n") + prompt(0, "You have mail.\r\n"));
  assert.equal(await other.say(`\r\n${prompt()}`), ROWS - 3);
});

/** The rows of the waiting prompt and its line that are hidden, from the first to behind the last. */
const hidden = (page: Page): number[][] =>
  [...page.host.querySelectorAll(".tethra-block-overlay-blank")].map((el) => (el as unknown as FakeElement).edges.map((at) => (at - 8) / ROW));

test("a line over several rows is hidden whole, wherever in it the cursor is", async (t) => {
  const { say, page } = await open(t);
  await say(prompt() + run("echo one", "one\r\n") + prompt(0));
  assert.equal(await say("w".repeat(150)), ROWS - 2);
  assert.deepEqual(hidden(page), [[2, 5]]);
  for (const key of ["\x1b[A", "\x1b[A\r\x1b[2C"]) {
    assert.equal(await say(key), ROWS - 2);
    assert.deepEqual(hidden(page), [[2, 5]]);
  }
});

test("a line of several lines is hidden as far as the box has it", async (t) => {
  const { say, page, sessionId, terminal } = await open(t);
  await say(prompt() + run("echo one", "one\r\n") + prompt(0));
  const at = () => [hidden(page), terminal.buffer.active.cursorY];
  // The shell says its line first, and then draws it. A tab is drawn as blanks.
  setLineInBox(sessionId, "if true; then\n\techo two\nfi", false);
  assert.equal(await say(""), ROWS - 2);
  assert.deepEqual(at(), [[[2, 3]], 2]);
  assert.equal(await say("if true; then\r\n        echo two\r\nfi"), ROWS - 2);
  assert.deepEqual(at(), [[[2, 5]], 4]);
  assert.equal(await say("\x1b[2A"), ROWS - 2);
  assert.deepEqual(at(), [[[2, 5]], 2]);
  // Until the change is drawn, the rows show the line as it was.
  setLineInBox(sessionId, "if true; then\n\techo two three\nfi\n\n", false);
  assert.equal(await say(""), ROWS - 2);
  assert.deepEqual(at(), [[[2, 5]], 2]);
  assert.equal(await say("\x1b[B\r\x1b[16C three\r\n\r\n\r\n"), ROWS - 2);
  assert.deepEqual(at(), [[[2, 7]], 6]);
  // What is on the rows is no longer in the box: they can be seen, down to the cursor.
  setLineInBox(sessionId, "echo else", false);
  setLineInBox(sessionId, null, false);
  assert.equal(await say(""), ROWS - 7);
  assert.deepEqual(at(), [[], 6]);
  // The next prompt knows nothing of that line.
  assert.equal(await say(`\r\n${prompt()}`), ROWS - 5);
  assert.deepEqual(at(), [[[7, 8]], 7]);
});

test("the first lines of a command that were sent stay, and what is typed now is in the box", async (t) => {
  const { say, page, sessionId } = await open(t);
  await say(prompt() + run("echo one", "one\r\n") + prompt(0));
  // "% cat <<END" and "first" are in no box any more.
  await say("cat <<END\r\nheredoc> first\r\nheredoc> sec");
  setLineInBox(sessionId, null, true);
  assert.equal(await say(""), ROWS - 4);
  assert.deepEqual(hidden(page), [[4, 5]]);
  await say("w".repeat(60));
  assert.deepEqual(hidden(page), [[4, 6]]);
  // Where the box cannot tell the line, the terminal shows it.
  setUncoverLivePrompt(sessionId, true);
  assert.equal(await say(""), ROWS - 6);
  assert.deepEqual(hidden(page), []);
});

test("a line of several lines that was given up is one entry with all of them", async (t) => {
  const { say, page, sessionId } = await open(t);
  await say(prompt() + run("echo one", "one\r\n") + prompt(0));
  setLineInBox(sessionId, "if true; then\n\techo two\nfi", false);
  await say("if true; then\r\n        echo two\r\nfi");
  setLineInBox(sessionId, null, false);
  // Four rows are used: the first command, its output, and those three.
  assert.equal(await say(`\r\n${prompt(130)}`), ROWS - 5);
  assert.deepEqual(hidden(page), [[5, 6]]);
  const given = getBlockChromeSnapshot(sessionId)?.blocks[1];
  assert.equal(given?.entry, "promptOnly");
  assert.equal(given.commandText, "if true; then\n\techo two\nfi");
  assert.deepEqual([given.promptLine, given.commandLine, given.endLine], [2, 4, 4]);
});

test("of a line that was given up before it was drawn, the entry has what can be seen", async (t) => {
  const { say, page, sessionId } = await open(t);
  await say(prompt() + run("echo one", "one\r\n") + prompt(0));
  for (const [line, seen] of [["if true; then\n\techo two\nfi", "if true; then"], ["echo two\n", "echo two"]]) {
    setLineInBox(sessionId, line, false);
    await say(seen);
    setLineInBox(sessionId, null, false);
    await say(`\r\n${prompt(130)}`);
    const [given] = getBlockChromeSnapshot(sessionId)!.blocks.slice(-2);
    assert.equal(given.commandText, seen);
    assert.equal(given.endLine, given.promptLine);
  }
  assert.deepEqual(hidden(page), [[4, 5]]);
});

test("what the shell lists below its line stays in view", async (t) => {
  const { say, page } = await open(t);
  await say(prompt() + run("echo one", "one\r\n") + prompt(0));
  assert.equal(await say("ls /usr/li\r\nlib/      libexec/\x1b[A\r\x1b[12C"), ROWS - 4);
  assert.deepEqual(hidden(page), [[2, 3]]);
  // It takes the list away with the next letter.
  assert.equal(await say("\x1b[Jb"), ROWS - 2);
});

test("a line the shell printed above its prompt is not taken for the prompt", async (t) => {
  const { say, page, sessionId } = await open(t);
  await say(prompt() + run("true") + prompt(0) + run("true") + prompt(0));
  const free = await say(run("true") + prompt(0, "You have mail.\r\n"));
  assert.equal(free, ROWS - 4, "three commands and the notice");
  assert.deepEqual(page.one(".tethra-block-overlay-blank").edges, [8 + 4 * ROW, 8 + 5 * ROW]);
  assert.deepEqual(readWaitingPrompt(sessionId)?.map((line) => line.trim()), ["%"]);
});

test("a failed command has a ground under its rows; one that was stopped, and one with selected text, has none", async (t) => {
  const { say, ground, terminal, layer } = await open(t);
  await say(prompt() + run("ls nowhere", "no such file\r\n") + prompt(1));
  await say(run("sleep 9", "^C\r\n") + prompt(130));
  await say(run("echo one", "one\r\n") + prompt(0));
  const tints = () => ground.querySelectorAll(".tethra-block-failed").map((el) => el.edges);
  assert.deepEqual(tints(), [[8, 8 + 2 * ROW]], "both rows of the first, and no other");
  let selected: unknown = { start: { x: 2, y: 1 }, end: { x: 6, y: 1 } };
  Object.defineProperty(terminal, "getSelectionPosition", { value: () => selected });
  layer.draw();
  assert.deepEqual(tints(), [], "the selection is easier to see without it");
  selected = undefined;
  layer.draw();
  assert.equal(tints().length, 1);
});

test("the commands that were started since are counted", async (t) => {
  const { say, sessionId } = await open(t);
  await say(prompt() + run("a") + prompt(0));
  const { newest } = startedSince(sessionId);
  assert.equal(startedSince(sessionId, newest).commands, 0);
  await say(run("b") + prompt(0) + `\r\n${prompt()}`);
  assert.equal(startedSince(sessionId, newest).commands, 1, "a prompt left empty is none");
  await say(run("c"));
  assert.equal(startedSince(sessionId, newest).commands, 2, "one that runs counts");
});
