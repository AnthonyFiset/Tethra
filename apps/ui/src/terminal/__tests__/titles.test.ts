// titles.ts: the title of a running program, on its way to the app's chrome.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { launchLine } from "../../projects/launch";
import { createTerminal, disposeTerminal, scheduleFlushBlockPhases, writeTerminal } from "../registry";
import { getProgramTitle, setTitleShown, subscribeProgramTitle } from "../titles";
import { RECORDING_KEY } from "./blockRecordingsShell";
import { openMarkedReplay } from "./blockReplay";

let opened = 0;

function bench(t: TestContext): {
  id: string;
  shown: string[];
  title(text: string): void;
  mark(phase: "promptStart" | "outputStart" | "commandEnd"): void;
  wait(ms: number): Promise<void>;
} {
  const id = `titles-${++opened}`;
  createTerminal(id, { onInput: () => undefined, onResize: () => undefined });
  t.after(() => disposeTerminal(id));
  const shown: string[] = [];
  t.after(subscribeProgramTitle(id, () => shown.push(getProgramTitle(id))));
  return {
    id,
    shown,
    title: (text) => writeTerminal(id, new TextEncoder().encode(`\u001b]2;${text}\u0007`)),
    mark: (phase) => scheduleFlushBlockPhases(id, { phase }),
    wait: (ms) => new Promise((done) => setTimeout(done, ms)),
  };
}

test("the title of a program is shown until the next prompt", async (t) => {
  const { id, shown, title, mark, wait } = bench(t);
  mark("promptStart");
  title("user@host: ~/work");
  await wait(450);
  assert.equal(getProgramTitle(id), "", "what the shell says at its prompt is no program's title");
  mark("outputStart");
  title("notes.md - editor");
  await wait(450);
  assert.equal(getProgramTitle(id), "notes.md - editor");
  mark("commandEnd");
  await wait(20);
  assert.equal(getProgramTitle(id), "");
  await wait(450);
  assert.deepEqual(shown, ["notes.md - editor", ""]);
});

test("a spinner in the title is a few changes a second, and the last one counts", async (t) => {
  const { id, shown, title, mark, wait } = bench(t);
  mark("outputStart");
  for (let i = 0; i < 50; i++) {
    title(`${i} working`);
    await wait(20);
  }
  await wait(450);
  assert.ok(shown.length >= 2 && shown.length <= 4, `${shown.length} changes in a second`);
  assert.equal(getProgramTitle(id), "49 working");
});

test("a command that is over at once shows no title", async (t) => {
  const { shown, title, mark, wait } = bench(t);
  for (let i = 0; i < 5; i++) {
    mark("outputStart");
    title(`ls ${i}`);
    mark("commandEnd");
    await wait(5);
  }
  await wait(450);
  assert.deepEqual(shown, []);
});

test("a session that is not on show changes nothing, except that its program has ended", async (t) => {
  const { id, shown, title, mark, wait } = bench(t);
  mark("outputStart");
  title("one");
  await wait(450);
  setTitleShown(id, false);
  title("two");
  await wait(450);
  assert.deepEqual(shown, ["one"]);
  setTitleShown(id, true);
  await wait(450);
  assert.deepEqual(shown, ["one", "two"]);
  setTitleShown(id, false);
  mark("commandEnd");
  await wait(20);
  assert.deepEqual(shown, ["one", "two", ""]);
});

test("a title is drawn as text that hides nothing, and is cut", async (t) => {
  const { id, title, mark, wait } = bench(t);
  mark("outputStart");
  title(`  ok ‮gnp.exe ​${"x".repeat(5000)}`);
  await wait(450);
  const shown = getProgramTitle(id);
  assert.ok(shown.startsWith("ok �gnp.exe �xxx"), shown.slice(0, 30));
  // The blanks at the front counted as well.
  assert.ok([...shown].length <= 256 && shown.endsWith("…"));
});

test("a terminal that has gone has no title", async (t) => {
  const { id, title, mark, wait } = bench(t);
  mark("outputStart");
  title("one");
  await wait(450);
  disposeTerminal(id);
  assert.equal(getProgramTitle(id), "");
});

for (const [kind, key] of [
  ["that signs its marks", RECORDING_KEY],
  ["that does not", null],
] as const) {
  test(`a program without a title has the name of its command, from a shell ${kind}`, async (t) => {
    const replay = await openMarkedReplay(
      { shell: "zsh", cols: 80, rows: 24, key: RECORDING_KEY, steps: [] },
      `titles-command-${key ? "signed" : "plain"}`,
      { key },
    );
    t.after(() => replay.close());
    const { sessionId } = replay;
    const mark = (body: string): string => `\x1b]133;${body}${key ? `;k=${key}` : ""}\x07`;
    const prompt = `${mark("A;v=2;sh=zsh")}$ ${mark("B")}`;
    const wait = (ms: number): Promise<void> => new Promise((done) => setTimeout(done, ms));
    // The replay feeds the blocks; the prompt state has its own event.
    const feed = async (bytes: string, phase: "promptStart" | "outputStart"): Promise<void> => {
      await replay.feed(bytes);
      scheduleFlushBlockPhases(sessionId, { phase });
      await wait(20);
    };

    await feed(prompt, "promptStart");
    const command = encodeURIComponent("make -j8\necho over");
    await feed(`make -j8\r\n${mark(`C;cmdline_url=${command}`)}`, "outputStart");
    await wait(600);
    assert.equal(getProgramTitle(sessionId), "", "most commands are over by now");
    await wait(950);
    assert.equal(getProgramTitle(sessionId), key ? "make -j8" : "");
    // The program's own title comes first, for as long as it has one.
    await replay.feed("\x1b]2;linking\x07");
    await wait(450);
    assert.equal(getProgramTitle(sessionId), "linking");
    await replay.feed("\x1b]2;\x07");
    await wait(450);
    assert.equal(getProgramTitle(sessionId), key ? "make -j8" : "");
    await feed(`${mark("D;0")}${prompt}`, "promptStart");
    assert.equal(getProgramTitle(sessionId), "");
  });
}

test("the line with which the app starts an agent is no title", async (t) => {
  const key = RECORDING_KEY;
  const replay = await openMarkedReplay({ shell: "zsh", cols: 80, rows: 24, key, steps: [] }, "titles-launch", { key });
  t.after(() => replay.close());
  const { sessionId } = replay;
  const mark = (body: string): string => `\x1b]133;${body};k=${key}\x07`;
  const line = launchLine({ path: "/private/tmp/tethra-launch.x1Yz9Q", shell: "zsh" }).trim();
  await replay.feed(`${mark("A;v=2;sh=zsh")}$ ${mark("B")}`);
  scheduleFlushBlockPhases(sessionId, { phase: "promptStart" });
  await replay.feed(`${line}\r\n${mark(`C;cmdline_url=${encodeURIComponent(line)}`)}`);
  scheduleFlushBlockPhases(sessionId, { phase: "outputStart" });
  await new Promise((done) => setTimeout(done, 1700));
  assert.equal(getProgramTitle(sessionId), "");
  writeTerminal(sessionId, new TextEncoder().encode("\u001b]2;agent: ready\u0007"));
  await new Promise((done) => setTimeout(done, 450));
  assert.equal(getProgramTitle(sessionId), "agent: ready");
});
