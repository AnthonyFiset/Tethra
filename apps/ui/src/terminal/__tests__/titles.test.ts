// titles.ts: the title of a running program, on its way to the app's chrome.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import { createTerminal, disposeTerminal, scheduleFlushBlockPhases, writeTerminal } from "../registry";
import { getProgramTitle, setTitleShown, subscribeProgramTitle } from "../titles";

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
