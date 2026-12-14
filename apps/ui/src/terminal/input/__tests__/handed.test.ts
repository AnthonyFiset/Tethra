// terminal/input/handed.ts: what a question to the shell has to wait for, and
// what it must not wait for.

import assert from "node:assert/strict";
import { test } from "node:test";
import { Handed } from "../handed";

const tick = (): Promise<void> => new Promise((done) => setTimeout(done));

/** Something that settles when it is told to. */
function due(): { promise: Promise<void>; done: () => void; fails: () => void } {
  let done = (): void => undefined;
  let fails = (): void => undefined;
  const promise = new Promise<void>((resolve, reject) => {
    done = resolve;
    fails = () => reject(new Error("no"));
  });
  return { promise, done, fails };
}

/** Whether the session has everything, as far as `handed` says. */
async function has(handed: Handed): Promise<boolean> {
  let all = false;
  void handed.arrived().then(() => (all = true));
  await tick();
  return all;
}

test("everything that was sent has to arrive, also when some of it does not", async () => {
  const handed = new Handed();
  assert.equal(await has(handed), true);
  const [first, second] = [due(), due()];
  handed.add(first.promise);
  handed.add(second.promise);
  second.done();
  assert.equal(await has(handed), false);
  first.fails();
  assert.equal(await has(handed), true);
});

test("a paste that goes at once has to arrive too", async () => {
  const handed = new Handed();
  const written = due();
  handed.paste(() => written.promise);
  assert.deepEqual([handed.holdsPaste, await has(handed)], [false, false]);
  written.done();
  assert.equal(await has(handed), true);
});

test("nobody waits for a paste whose turn has not come", async () => {
  const handed = new Handed();
  const [turn, written] = [due(), due()];
  handed.paste(
    async (prepare) => {
      await prepare?.();
      await written.promise;
    },
    () => turn.promise,
  );
  assert.deepEqual([handed.holdsPaste, await has(handed)], [true, true]);
  turn.done();
  await tick();
  assert.deepEqual([handed.holdsPaste, await has(handed)], [false, false], "now it is being written");
  written.done();
  assert.equal(await has(handed), true);
});

test("a paste that is refused, or has no place to go to, holds nothing", async () => {
  const handed = new Handed();
  handed.paste(() => Promise.resolve("rejected"), () => Promise.resolve());
  await tick();
  assert.deepEqual([handed.holdsPaste, await has(handed)], [false, true]);
  const turn = due();
  handed.paste((prepare) => (prepare as () => Promise<void>)(), () => turn.promise);
  assert.equal(handed.holdsPaste, true);
  turn.fails();
  await tick();
  assert.deepEqual([handed.holdsPaste, await has(handed)], [false, true]);
});
