// When the app looks at the connections of its terminals (../connectionNudge.ts).
// A dead one has to be found within seconds of a wake-up, a change of network
// or a return to the window, and otherwise nobody is to be asked anything.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { SessionProbe } from "../../lib/ipc";
import * as mock from "../../lib/ipc.mock";
import { AWAY_MS, startConnectionNudge } from "../connectionNudge";

interface Question {
  sessionId: string;
  answer: (answer: SessionProbe) => Promise<void>;
  fail: () => Promise<void>;
}

/** Let everything that waits for a settled promise run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

/** Time goes by while the computer is awake. */
function pass(t: TestContext, ms: number): void {
  // A single large step would look like a sleep: every timer in it would find
  // the clock at its end.
  for (; ms > 1_000; ms -= 1_000) t.mock.timers.tick(1_000);
  t.mock.timers.tick(ms);
}

/** The computer sleeps: the clock goes on, and timers do not. */
function sleep(t: TestContext, ms: number): void {
  t.mock.timers.setTime(Date.now() + ms);
}

/** A window with these terminals, whose questions are answered by hand. */
function app(t: TestContext, ...terminals: string[]) {
  t.mock.timers.enable({ apis: ["setTimeout", "setInterval", "Date"], now: 1_000_000 });
  const window = new EventTarget();
  const state = { terminals, online: true };
  const questions: Question[] = [];
  const stop = startConnectionNudge(window, {
    sessions: () => state.terminals,
    isOnline: () => state.online,
    probe: (sessionId) =>
      new Promise((resolve, reject) => {
        questions.push({
          sessionId,
          answer: (answer) => {
            resolve(answer);
            return settle();
          },
          fail: () => {
            reject(new Error("E_LOCKED: vault is locked"));
            return settle();
          },
        });
      }),
  });
  t.after(stop);
  return {
    state,
    stop,
    hears: (type: string) => window.dispatchEvent(new Event(type)),
    /** The questions asked since the last call. */
    asked: () => questions.splice(0),
    askedAbout: () => questions.splice(0).map((question) => question.sessionId),
  };
}

test("every terminal is looked at when the network is back", (t) => {
  const { hears, askedAbout } = app(t, "a", "b");
  assert.deepEqual(askedAbout(), []);
  hears("online");
  assert.deepEqual(askedAbout(), ["a", "b"]);
});

test("every terminal is looked at within seconds of a wake-up", (t) => {
  const { askedAbout } = app(t, "a", "b");
  pass(t, 60 * 60_000);
  assert.deepEqual(askedAbout(), []);
  sleep(t, 60 * 60_000);
  pass(t, 5_000);
  assert.deepEqual(askedAbout(), ["a", "b"]);
});

test("a timer that comes late is not a sleep, and a nap is one", (t) => {
  const { askedAbout } = app(t, "a");
  for (let round = 0; round < 20; round++) {
    sleep(t, 14_000);
    pass(t, 5_000);
  }
  assert.deepEqual(askedAbout(), []);
  sleep(t, 20_000);
  pass(t, 5_000);
  assert.deepEqual(askedAbout(), ["a"]);
});

test("a return to the window counts only after a while", async (t) => {
  const { hears, asked, askedAbout } = app(t, "a");
  hears("focus");
  hears("blur");
  pass(t, AWAY_MS - 1);
  hears("focus");
  assert.deepEqual(askedAbout(), []);

  hears("blur");
  pass(t, AWAY_MS);
  hears("focus");
  const [question] = asked();
  await question.answer("alive");
  // It was one return, however often the window says that it has the focus.
  hears("focus");
  assert.deepEqual(askedAbout(), []);
});

test("a terminal is asked about once at a time", async (t) => {
  const { hears, asked, askedAbout } = app(t, "a", "b");
  hears("online");
  const [a, b] = asked();
  hears("online");
  assert.deepEqual(askedAbout(), []);

  await a.answer("alive");
  hears("online");
  assert.deepEqual(askedAbout(), ["a"]);
  await b.answer("alive");
});

test("a host that cannot be reached yet is asked again, and not for ever", async (t) => {
  const { hears, asked } = app(t, "a");
  hears("online");
  const askedAt: number[] = [];
  for (let second = 0; second <= 600; second++) {
    for (const question of asked()) {
      askedAt.push(second);
      await question.answer("unknown");
    }
    pass(t, 1_000);
  }
  // A minute is what the connection itself needs to notice.
  assert.deepEqual(askedAt, [0, 5, 15, 35, 65]);
});

test("an answer that settles it is the last word", async (t) => {
  for (const answer of ["alive", "ended", undefined] as const) {
    await t.test(String(answer), async (t) => {
      const { hears, asked, askedAbout } = app(t, "a");
      hears("online");
      const [question] = asked();
      // The vault is locked, for instance.
      if (answer === undefined) await question.fail();
      else await question.answer(answer);
      pass(t, 10 * 60_000);
      assert.deepEqual(askedAbout(), []);
      hears("online");
      assert.deepEqual(askedAbout(), ["a"]);
    });
  }
});

test("a new reason to look begins the pauses anew", async (t) => {
  const { hears, asked, askedAbout } = app(t, "a");
  hears("online");
  await asked()[0].answer("unknown");
  pass(t, 5_000);
  await asked()[0].answer("unknown");
  pass(t, 1_000);
  hears("online");
  await asked()[0].answer("unknown");
  pass(t, 5_000);
  await asked()[0].answer("alive");
  // The question that had been due after the second pause is not asked as well.
  pass(t, 5_000);
  assert.deepEqual(askedAbout(), []);
});

test("nobody is asked while there is no network, and everybody once there is", async (t) => {
  const { state, hears, asked, askedAbout } = app(t, "a");
  hears("online");
  await asked()[0].answer("unknown");
  state.online = false;
  pass(t, 10 * 60_000);
  sleep(t, 60 * 60_000);
  pass(t, 5_000);
  assert.deepEqual(askedAbout(), []);
  state.online = true;
  hears("online");
  assert.deepEqual(askedAbout(), ["a"]);
});

test("a terminal that has gone is not asked about", async (t) => {
  const { state, hears, asked, askedAbout } = app(t, "a", "b");
  hears("online");
  for (const question of asked()) await question.answer("unknown");
  state.terminals = ["b", "c"];
  pass(t, 5_000);
  assert.deepEqual(askedAbout(), ["b"]);
});

test("nothing is asked once it has been stopped", async (t) => {
  const { hears, stop, asked, askedAbout } = app(t, "a", "b");
  hears("online");
  const [a, b] = asked();
  await a.answer("unknown");
  hears("blur");
  stop();
  await b.answer("unknown");
  sleep(t, 60 * 60_000);
  pass(t, 60_000);
  for (const type of ["online", "focus"]) hears(type);
  assert.deepEqual(askedAbout(), []);
});

test("the app is asked, unless it is told otherwise", (t) => {
  const window = new EventTarget();
  t.after(startConnectionNudge(window, { sessions: () => ["terminal-1"] }));
  window.dispatchEvent(new Event("online"));
  assert.deepEqual(mock.mockProbedSessions(), ["terminal-1"]);
});
