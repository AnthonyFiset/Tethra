// pure/replyGate.ts: identity replies are held briefly, dropped when the
// command that asked has ended, and otherwise sent in one write; what the user
// types keeps its order and is never lost.
import assert from "node:assert/strict";
import { test } from "node:test";

import { ReplyGate } from "../replyGate";

const ESC = "\u001b";
const DA1 = `${ESC}[?1;2c`;
const DA2 = `${ESC}[>0;276;0c`;
const O10 = `${ESC}]10;rgb:e8e8/e8e8/e8e8${ESC}\\`;
const O11 = `${ESC}]11;rgb:0d0d/0d0d/0d0d${ESC}\\`;

/** A gate on a hand-driven clock, with the terminal's parse barrier under the test's control. */
function gateRig(holdMs = 40, integration = true) {
  const sent: Array<[string, string]> = [];
  let timers: Array<{ fn: () => void; at: number; id: number }> = [];
  let barriers: Array<() => void> = [];
  let now = 0;
  let id = 0;
  const gate = new ReplyGate(
    {
      send: (data, kind) => {
        sent.push([kind, data]);
      },
      setTimer: (fn, ms) => {
        const timer = { fn, at: now + ms, id: ++id };
        timers.push(timer);
        return timer.id;
      },
      clearTimer: (handle) => {
        timers = timers.filter((timer) => timer.id !== handle);
      },
      afterParsed: (cb) => {
        barriers.push(cb);
      },
      now: () => now,
    },
    holdMs,
  );
  if (integration) gate.noteIntegrationSeen();
  /** The terminal finished parsing everything it had been given. */
  const parsed = (): void => {
    const due = barriers;
    barriers = [];
    for (const cb of due) cb();
  };
  const advance = (ms: number, drain = true): void => {
    now += ms;
    const due = timers.filter((timer) => timer.at <= now);
    timers = timers.filter((timer) => timer.at > now);
    for (const timer of due) timer.fn();
    if (drain) parsed();
  };
  return { gate, sent, advance, parsed };
}

test("a program that stays alive gets all its replies, in order, in ONE write", () => {
  const { gate, sent, advance } = gateRig();
  gate.reply(DA1);
  gate.reply(DA2);
  gate.reply(O10);
  gate.reply(O11);
  assert.equal(sent.length, 0);
  advance(39);
  assert.equal(sent.length, 0);
  advance(1);
  assert.deepEqual(sent, [["reply", DA1 + DA2 + O10 + O11]]);
  assert.equal(gate.stats.delivered, 4);
});

test("a command end inside the hold drops the replies of a short-lived asker", () => {
  const { gate, sent, advance } = gateRig();
  gate.reply(DA1);
  gate.reply(DA2);
  gate.reply(O10);
  gate.reply(O11);
  advance(6);
  gate.noteCommandEnd();
  advance(100);
  assert.deepEqual(sent, []);
  assert.equal(gate.stats.dropped, 4);
});

test("a command end that is queued but not yet parsed when the timer fires still drops them", () => {
  const { gate, sent, advance, parsed } = gateRig();
  gate.reply(DA1);
  advance(40, false); // the timer fired; the terminal still has unparsed bytes
  assert.equal(sent.length, 0);
  gate.noteCommandEnd(); // the parser reaches the mark before the barrier callback
  parsed();
  assert.deepEqual(sent, []);
  assert.equal(gate.stats.dropped, 1);
});

test("a stale barrier never releases a newer set of replies early", () => {
  const { gate, sent, advance, parsed } = gateRig();
  gate.reply(DA1);
  advance(40, false); // barrier A is pending
  gate.noteCommandEnd(); // set A is dropped
  gate.reply(O11); // a new asker starts set B; timer B is running
  parsed(); // barrier A resolves: it must not flush set B
  assert.deepEqual(sent, []);
  advance(40);
  assert.deepEqual(sent, [["reply", O11]]);
});

test("a query asked after the command end is answered", () => {
  const { gate, sent, advance } = gateRig();
  gate.noteCommandEnd();
  gate.reply(O11);
  advance(40);
  assert.deepEqual(sent, [["reply", O11]]);
});

test("keys typed while replies are held keep their order; with nothing held they go at once", () => {
  const { gate, sent, advance } = gateRig();
  gate.user("a");
  assert.deepEqual(sent, [["user", "a"]]);
  gate.reply(DA1);
  gate.user("b");
  gate.reply(DA2);
  gate.user("c");
  assert.equal(sent.length, 1);
  assert.equal(gate.holding, true);
  advance(40);
  assert.deepEqual(sent.slice(1), [
    ["reply", DA1],
    ["user", "b"],
    ["reply", DA2],
    ["user", "c"],
  ]);
  assert.equal(gate.holding, false);
});

test("dropping replies never drops the user's keys, Enter included", () => {
  const { gate, sent } = gateRig();
  gate.reply(DA1);
  gate.user("x");
  gate.reply(DA2);
  gate.user("\r");
  gate.noteCommandEnd();
  assert.deepEqual(sent, [["user", "x\r"]]);
});

test("a session with no shell-integration marks is answered on the next tick", () => {
  const { gate, sent, advance } = gateRig(40, false);
  gate.reply(DA1);
  gate.reply(DA2);
  gate.reply(O10);
  gate.reply(O11);
  advance(0, false); // the next tick; no barrier is needed
  assert.deepEqual(sent, [["reply", DA1 + DA2 + O10 + O11]]);
  gate.user("k");
  assert.deepEqual(sent[1], ["user", "k"]);
});

test("an insert drops held and incoming replies until the command starts; keys typed meanwhile survive", () => {
  const { gate, sent, advance } = gateRig();
  gate.reply(DA1);
  gate.user("x"); // a held reply, and a key queued behind it
  gate.dropRepliesUntil(2500);
  assert.deepEqual(sent, [["user", "x"]]);
  advance(100);
  gate.reply(DA2); // inside the window: dropped, never sent
  advance(100);
  assert.equal(sent.length, 1);
  gate.noteCommandStart(); // the shell took the inserted line
  gate.reply(O11);
  advance(41);
  assert.deepEqual(sent[1], ["reply", O11]);
  assert.equal(gate.stats.dropped, 2);
});

test("lone control keys are never classified or delayed when nothing is held", () => {
  const { gate, sent } = gateRig();
  const keys = ["\r", "\t", "\u0003", ESC, "1;2c", ">c", "10;rgb:ffff/ffff/ffff"];
  for (const key of keys) gate.user(key);
  assert.equal(sent.length, 7);
  assert.ok(sent.every(([kind]) => kind === "user"));
});
