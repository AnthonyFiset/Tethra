// The poll of detached sessions (../watchPoll.ts): whom it asks and when, and
// which answers are news.
import assert from "node:assert/strict";
import { test } from "node:test";

import type { SessionWatchDto } from "../../lib/generated/SessionWatchDto";
import { WATCH_INTERVAL_MS, WatchPoll, type WatchedSession } from "../watchPoll";

interface Question {
  hostId: string;
  muxSessions: string[];
  answer: (...waiting: string[]) => Promise<void>;
  fail: () => Promise<void>;
}

/** Let everything that waits for a settled promise run. */
async function settle(): Promise<void> {
  for (let turn = 0; turn < 10; turn++) await Promise.resolve();
}

function watch(muxSession: string, alert: string): SessionWatchDto {
  return { muxSession, alert, watchSupported: true, message: null };
}

/** A poll whose hosts answer by hand, with a clock that is set by hand. */
function polling(...sessions: WatchedSession[]) {
  const state = { sessions, now: 1_000 };
  const questions: Question[] = [];
  const reports: string[] = [];
  const poll = new WatchPoll({
    sessions: () => state.sessions,
    report: (hostId, watches) => {
      for (const { muxSession, alert } of watches) {
        reports.push(`${hostId}/${muxSession} ${alert}`);
      }
    },
    now: () => state.now,
    ask: (hostId, muxSessions) =>
      new Promise((resolve, reject) => {
        questions.push({
          hostId,
          muxSessions,
          answer: (...waiting) => {
            resolve(
              muxSessions.map((name) => watch(name, waiting.includes(name) ? "waiting" : "none")),
            );
            return settle();
          },
          fail: () => {
            reject(new Error("remote command timed out"));
            return settle();
          },
        });
      }),
  });
  return {
    state,
    poll,
    /** The questions asked since the last call. */
    asked: () => questions.splice(0),
    askedAbout: () =>
      questions.splice(0).map(({ hostId, muxSessions }) => `${hostId}: ${muxSessions.join(" ")}`),
    /** What was passed on since the last call. */
    news: () => reports.splice(0),
    /** The timer fires, a little late or a little early as timers do. */
    tick: (lateBy = 0) => {
      state.now += WATCH_INTERVAL_MS + lateBy;
      poll.round();
    },
  };
}

const on = (hostId: string, muxSession: string, attached = false): WatchedSession => ({
  hostId,
  muxSession,
  attached,
});

test("a host that does not answer holds up no other, and is not asked twice at a time", async () => {
  const { poll, asked, askedAbout, tick, news } = polling(on("slow", "a"), on("quick", "b"));
  poll.round();
  const [slow, quick] = asked();
  assert.equal(slow.hostId, "slow");
  await quick.answer("b");
  assert.deepEqual(news(), ["quick/b waiting"]);

  for (let round = 0; round < 10; round++) {
    tick(round % 2 === 0 ? -10 : 10);
    const [again, ...others] = asked();
    assert.deepEqual([again.hostId, others.length], ["quick", 0]);
    await again.answer();
  }
  await slow.answer();
  tick();
  assert.deepEqual(askedAbout(), ["slow: a", "quick: b"]);
});

test("a host is asked in one question about all its detached sessions, every five seconds", async () => {
  const { state, poll, asked, askedAbout, tick } = polling(
    on("h", "a"),
    on("h", "b"),
    on("h", "c", true),
  );
  poll.round();
  // The attached one is asked about once, so that its host takes notes.
  const [first] = asked();
  assert.deepEqual(first.muxSessions, ["a", "b", "c"]);
  await first.answer();
  // Called more often than that, as it is when a session starts or ends.
  state.now += 2_000;
  poll.round();
  assert.deepEqual(askedAbout(), []);
  state.now += 3_000;
  poll.round();
  const [second] = asked();
  assert.deepEqual(second.muxSessions, ["a", "b"]);
  // The pace does not depend on how long the answer takes.
  state.now += 2_000;
  await second.answer();
  tick(-2_000);
  assert.deepEqual(askedAbout(), ["h: a b"]);
});

test("a host is left alone while all its sessions are attached", async () => {
  const { state, poll, asked, askedAbout, tick } = polling(on("h", "a", true), on("h", "b", true));
  poll.round();
  await asked()[0].answer();
  for (let round = 0; round < 100; round++) tick();
  assert.deepEqual(askedAbout(), []);

  // Once one is detached its host is asked at once.
  state.now += 100;
  state.sessions = [on("h", "a", true), on("h", "b")];
  poll.round();
  assert.deepEqual(askedAbout(), ["h: b"]);
});

test("a session that two devices have recorded is one session", async () => {
  const { state, poll, asked, askedAbout, tick, news } = polling(on("h", "a", true), on("h", "a"));
  poll.round();
  const [question] = asked();
  assert.deepEqual(question.muxSessions, ["a"]);
  await question.answer("a");
  for (let round = 0; round < 10; round++) tick();
  assert.deepEqual(askedAbout(), [], "a terminal shows it");
  assert.deepEqual(news(), []);

  state.sessions = [on("h", "a"), on("h", "a")];
  poll.round();
  assert.deepEqual(askedAbout(), ["h: a"]);
});

test("a host that fails is asked less and less often, until it answers", async () => {
  const { state, poll, asked } = polling(on("h", "a"));
  poll.round();
  const askedAt: number[] = [0];
  let [question] = asked();
  await question.fail();
  const start = state.now;
  while (askedAt.length < 8) {
    state.now += 1_000;
    poll.round();
    const next = asked()[0];
    if (!next) continue;
    askedAt.push((state.now - start) / 1_000);
    question = next;
    if (askedAt.length === 6) await question.answer();
    else await question.fail();
  }
  assert.deepEqual(askedAt, [0, 10, 40, 100, 160, 220, 225, 235]);
});

test("what rang while a session was attached is not news once it is detached", async () => {
  // Its tab is closed at any time after the last round that saw it open.
  for (const later of [10, 4_900]) {
    const { state, poll, asked, news, tick } = polling(on("h", "a", true));
    poll.round();
    await asked()[0].answer("a");
    tick();
    assert.deepEqual(news(), [], "it is attached");

    state.now += later;
    state.sessions = [on("h", "a")];
    poll.round();
    await asked()[0].answer("a");
    assert.deepEqual(news(), [], "the user has seen that");

    // This has rung since.
    tick();
    await asked()[0].answer("a");
    assert.deepEqual(news(), ["h/a waiting"]);
  }
});

test("what a host tells after it was out of reach is news", async () => {
  const { state, poll, asked, news, tick } = polling(on("h", "a", true));
  poll.round();
  await asked()[0].answer();
  tick();
  // The connection is lost, and with it the terminal.
  state.sessions = [on("h", "a")];
  poll.round();
  await asked()[0].fail();
  state.now += 10_000;
  poll.round();
  await asked()[0].answer("a");
  assert.deepEqual(news(), ["h/a waiting"]);
});

test("an answer about a session that has been attached meanwhile is not passed on", async () => {
  const { state, poll, asked, news } = polling(on("h", "a"), on("h", "b"));
  poll.round();
  const [question] = asked();
  state.sessions = [on("h", "a", true), on("h", "b")];
  await question.answer("a", "b");
  assert.deepEqual(news(), ["h/b waiting"]);
});

test("a new session is asked about even if it is attached, and a lost one is forgotten", async () => {
  const { state, poll, asked, askedAbout, tick, news } = polling(on("h", "a", true));
  poll.round();
  await asked()[0].fail();
  tick(5_000);
  const [again] = asked();
  assert.deepEqual(again.muxSessions, ["a"], "the host has not answered about it yet");
  await again.answer();
  state.sessions = [on("h", "a", true), on("h", "b", true)];
  tick();
  const [question] = asked();
  assert.deepEqual(question.muxSessions, ["b"]);

  state.sessions = [];
  tick();
  await question.answer("b");
  state.sessions = [on("h", "a", true)];
  poll.round();
  assert.deepEqual(askedAbout(), ["h: a"]);
  assert.deepEqual(news(), []);
});

test("nothing is passed on once it has been stopped", async () => {
  const { poll, asked, news } = polling(on("h", "a"), on("i", "b"));
  poll.round();
  const [first, second] = asked();
  poll.stop();
  await first.answer("a");
  await second.fail();
  assert.deepEqual(news(), []);
});
