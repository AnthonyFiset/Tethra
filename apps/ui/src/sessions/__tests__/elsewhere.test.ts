import assert from "node:assert/strict";
import { test } from "node:test";

import type { PaneStateDto } from "../../lib/ipc.mock";
import { dismissNotice, getNotices, installNotices } from "../../terminal/notices";
import { ELSEWHERE_KEY, Elsewhere, LOOK_AGAIN_MS } from "../elsewhere";

const SESSION = "0190aaaa-0000-7000-8000-000000000001";

const said = (elsewhere: [number, number][], state: PaneStateDto["state"] = "prompt") =>
  ({ state, elsewhere }) as PaneStateDto;

const settle = async (): Promise<void> => {
  for (let i = 0; i < 5; i++) await Promise.resolve();
};

test("one line says it, ends the others when asked, and goes when they do", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  installNotices({ sessionId: SESSION, onDispose: (it) => t.after(() => it.dispose()) });
  let there: PaneStateDto | Error = said([[100, 30]]);
  let view = true;
  let live = true;
  const calls: string[] = [];
  let refuses = false;
  const elsewhere = new Elsewhere({
    inView: () => view,
    isLive: () => live,
    ask: () => {
      calls.push("ask");
      return there instanceof Error ? Promise.reject(there) : Promise.resolve(there);
    },
    endOthers: () => {
      calls.push("end");
      return refuses ? Promise.reject(new Error("no")) : Promise.resolve();
    },
  });
  const lines = () => getNotices(SESSION).map(({ text, action }) => [text, action?.label]);
  const later = async (): Promise<void> => {
    t.mock.timers.tick(LOOK_AGAIN_MS);
    await settle();
  };

  elsewhere.heard(SESSION, said([]));
  assert.deepEqual(lines(), [], "nobody else, or one of the same size");
  elsewhere.heard(SESSION, said([[100, 30]]));
  const line = [
    "Also open in a window of 100 × 30. Some output may not reach the scrollback.",
    "Use it only here",
  ];
  assert.deepEqual(lines(), [line]);

  view = false;
  await later();
  assert.deepEqual(calls, [], "nobody sees it, so nobody asks");
  view = true;
  for (const answer of [new Error("slow"), said([], "unknown")]) {
    there = answer;
    await later();
    assert.deepEqual(lines(), [line], "no answer takes nothing back");
  }
  there = said([[100, 30], [80, 24]]);
  await later();
  assert.match(lines()[0][0] ?? "", /^Also open in 2 windows of other sizes\./);
  there = said([]);
  await later();
  assert.deepEqual(lines(), []);
  const asked = calls.length;
  await later();
  assert.equal(calls.length, asked, "and then nobody is asked any more");

  elsewhere.heard(SESSION, said([[100, 30]]));
  refuses = true;
  getNotices(SESSION)[0].action?.run();
  await settle();
  assert.equal(lines().length, 2, "it says that it did not work");
  refuses = false;
  getNotices(SESSION)[0].action?.run();
  await settle();
  assert.equal(calls.at(-1), "end");
  assert.ok(!lines().some(([text]) => text?.startsWith("Also open")));

  elsewhere.heard(SESSION, said([[100, 30]]));
  live = false;
  await later();
  assert.ok(!lines().some(([text]) => text?.startsWith("Also open")), "its connection is gone");
});

test("a line that the user has put away stays away while nothing is new", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout", "Date"], now: 0 });
  installNotices({ sessionId: SESSION, onDispose: (it) => t.after(() => it.dispose()) });
  let there = said([[100, 30]]);
  let asked = 0;
  const elsewhere = new Elsewhere({
    inView: () => true,
    isLive: () => true,
    ask: () => {
      asked += 1;
      return Promise.resolve(there);
    },
    endOthers: () => Promise.reject(new Error("no")),
  });
  const lines = () => getNotices(SESSION).filter(({ key }) => key === ELSEWHERE_KEY);
  elsewhere.heard(SESSION, there);
  dismissNotice(SESSION, ELSEWHERE_KEY);
  for (let i = 0; i < 4; i++) {
    t.mock.timers.tick(LOOK_AGAIN_MS);
    await settle();
  }
  assert.deepEqual([lines().length, asked], [0, 0]);
  elsewhere.heard(SESSION, there);
  assert.equal(lines().length, 0, "the host was asked for another reason, and says the same");
  there = said([[80, 24]]);
  elsewhere.heard(SESSION, there);
  assert.equal(lines().length, 1, "this is another window");

  // The row goes with the click on its button, before anybody has answered.
  const { action } = lines()[0];
  dismissNotice(SESSION, ELSEWHERE_KEY);
  action?.run();
  await settle();
  assert.equal(lines().length, 1, "it did not work, and can be tried again");

  dismissNotice(SESSION, ELSEWHERE_KEY);
  elsewhere.heard(SESSION, said([]));
  elsewhere.heard(SESSION, there);
  assert.equal(lines().length, 1, "they were gone, and one has come back");
  elsewhere.stop();
});
