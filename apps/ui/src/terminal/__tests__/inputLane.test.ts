// inputLane.ts: the one ordered path for what the xterm side of a session
// writes to its PTY. The sink is handed in, so these tests record what the
// lane sends without a terminal or a backend.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";

import type { sendTerminalInput } from "../../lib/ipc";
import {
  bindUserInputListener,
  createInputLane,
  getInputLane,
  isTerminalReport,
  sendBody,
  type InputLane,
  type LaneSink,
} from "../inputLane";

const ESC = "\u001b";
const DA1 = `${ESC}[?1;2c`;

/** "forced" is a body marked as the app's own; "unmarked" would be dropped. */
type Write = ["user" | "forced" | "unmarked", number[]];

const encoder = new TextEncoder();
const bytesOf = (text: string): number[] => [...encoder.encode(text)];

let created = 0;

interface Rig {
  sessionId: string;
  lane: InputLane;
  writes: Write[];
  /** Settle the promise of the oldest forced write that is still pending. */
  finishForced(error?: Error): void;
}

function rig(t: TestContext, sessionId = `lane-${++created}`): Rig {
  const writes: Write[] = [];
  const pending: Array<{ resolve(): void; reject(error: Error): void }> = [];
  const sink: LaneSink = {
    user: (bytes) => {
      writes.push(["user", [...bytes]]);
    },
    send: (to, bytes, options) => {
      assert.equal(to, sessionId);
      writes.push([options?.force ? "forced" : "unmarked", [...bytes]]);
      return new Promise<void>((resolve, reject) => pending.push({ resolve, reject }));
    },
  };
  const lane = createInputLane(sessionId, sink);
  t.after(() => lane.dispose());
  return {
    sessionId,
    lane,
    writes,
    finishForced: (error) => {
      const next = pending.shift();
      assert.ok(next, "a forced write is pending");
      if (error) next.reject(error);
      else next.resolve();
    },
  };
}

test("keys, raw bytes and replies leave at once, in call order, through the user route", (t) => {
  const { lane, writes } = rig(t);
  lane.user("l");
  lane.userBytes(new Uint8Array([0x15]));
  lane.reply(DA1);
  lane.user("\r");
  assert.deepEqual(writes, [
    ["user", bytesOf("l")],
    ["user", [0x15]],
    ["user", bytesOf(DA1)],
    ["user", bytesOf("\r")],
  ]);
});

test("text is sent as UTF-8 and raw bytes are sent untouched", (t) => {
  const { lane, writes } = rig(t);
  lane.user("é€😀");
  lane.userBytes(new Uint8Array([0x1b, 0x5b, 0x4d, 0xff, 0x80, 0x00]));
  assert.deepEqual(writes, [
    ["user", [0xc3, 0xa9, 0xe2, 0x82, 0xac, 0xf0, 0x9f, 0x98, 0x80]],
    ["user", [0x1b, 0x5b, 0x4d, 0xff, 0x80, 0x00]],
  ]);
});

test("an empty write is not sent", (t) => {
  const { lane, writes } = rig(t);
  lane.user("");
  lane.userBytes(new Uint8Array());
  lane.reply("");
  assert.deepEqual(writes, []);
});

test("a payload takes the forced route and settles when that write settles", async (t) => {
  const { lane, writes, finishForced } = rig(t);
  let settled: "no" | "resolved" | "rejected" = "no";
  const first = lane.payload(encoder.encode("echo hi")).then(
    () => (settled = "resolved"),
    () => (settled = "rejected"),
  );
  assert.deepEqual(writes, [["forced", bytesOf("echo hi")]], "sent at once");
  await Promise.resolve();
  assert.equal(settled, "no", "not before the write itself has finished");
  finishForced();
  await first;
  assert.equal(settled, "resolved");

  const second = lane.payload(encoder.encode("x"));
  finishForced(new Error("the PTY is gone"));
  await assert.rejects(second, /the PTY is gone/);
});

test("while the lane is held, keys and replies queue behind the payloads and leave in order on release", (t) => {
  const { lane, writes } = rig(t);
  const release = lane.beginExclusive();
  lane.user("a");
  void lane.payload(encoder.encode("P1"));
  lane.userBytes(new Uint8Array([0x03]));
  lane.reply(DA1);
  void lane.payload(encoder.encode("P2"));
  assert.deepEqual(writes, [
    ["forced", bytesOf("P1")],
    ["forced", bytesOf("P2")],
  ]);

  release();
  assert.deepEqual(writes.slice(2), [
    ["user", bytesOf("a")],
    ["user", [0x03]],
    ["user", bytesOf(DA1)],
  ]);

  release(); // a second call changes nothing
  lane.user("b");
  assert.deepEqual(writes.slice(5), [["user", bytesOf("b")]]);
});

test("what is typed in the prompt box waits for a paste, between the keys around it", async (t) => {
  const { lane, writes, finishForced } = rig(t);
  const release = lane.beginExclusive();
  lane.user("a");
  let settled = false;
  const typed = lane.typed(encoder.encode("b")).then(() => (settled = true));
  lane.user("c");
  void lane.payload(encoder.encode("P1"));
  assert.deepEqual(writes, [["forced", bytesOf("P1")]], "only the paste is sent");
  finishForced();

  release();
  assert.deepEqual(writes.slice(1), [
    ["user", bytesOf("a")],
    ["forced", bytesOf("b")],
    ["user", bytesOf("c")],
  ]);
  await Promise.resolve();
  assert.equal(settled, false, "not before the write itself has finished");
  finishForced();
  await typed;

  const late = lane.typed(encoder.encode("d"));
  assert.deepEqual(writes.slice(4), [["forced", bytesOf("d")]], "nothing to wait for: at once");
  finishForced(new Error("the PTY is gone"));
  await assert.rejects(late, /the PTY is gone/);
});

test("the lane stays held until every holder has released it", (t) => {
  const { lane, writes } = rig(t);
  const first = lane.beginExclusive();
  const second = lane.beginExclusive();
  lane.user("a");
  first();
  first();
  lane.user("b");
  assert.deepEqual(writes, [], "the second holder still holds it");
  second();
  assert.deepEqual(writes, [
    ["user", bytesOf("a")],
    ["user", bytesOf("b")],
  ]);
});

test("whenIdle resolves: the lane holds no reply back", async (t) => {
  const { lane } = rig(t);
  const state = await Promise.race([
    lane.whenIdle().then(() => "idle"),
    new Promise<string>((resolve) => setTimeout(() => resolve("still waiting"), 50)),
  ]);
  assert.equal(state, "idle");
});

test("replies are dropped until the deadline an insert sets; keys never are", (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: 10_000 });
  const { lane, writes } = rig(t);
  lane.dropRepliesUntil(12_500);
  lane.dropRepliesUntil(11_000); // an earlier deadline does not shorten the window
  lane.reply(DA1);
  lane.user("x");
  t.mock.timers.setTime(12_499);
  lane.reply(DA1);
  assert.deepEqual(writes, [["user", bytesOf("x")]]);

  t.mock.timers.setTime(12_500);
  lane.reply(DA1);
  assert.deepEqual(writes.slice(1), [["user", bytesOf(DA1)]]);
});

test("what waits for a paste when its session goes is dropped, and its sender is told", async (t) => {
  const { lane, writes } = rig(t);
  const release = lane.beginExclusive();
  const typed = lane.typed(encoder.encode("x"));
  lane.dispose();
  await typed;
  release();
  await lane.typed(encoder.encode("y"));
  assert.deepEqual(writes, []);
});

test("a session's lane is found by its id until it is disposed", (t) => {
  const { sessionId, lane, writes } = rig(t);
  assert.equal(getInputLane(sessionId), lane);
  assert.equal(getInputLane("no-such-session"), undefined);

  const release = lane.beginExclusive();
  lane.user("queued");
  lane.dispose();
  assert.equal(getInputLane(sessionId), undefined);
  release();
  lane.user("late");
  lane.userBytes(new Uint8Array([0x0d]));
  lane.reply(DA1);
  assert.deepEqual(writes, [], "a disposed lane sends no keys, queued or new");
});

test("a new lane for the same session replaces the old one", (t) => {
  const old = rig(t, "lane-replaced");
  const next = rig(t, "lane-replaced");
  assert.equal(getInputLane("lane-replaced"), next.lane);
  old.lane.user("a");
  next.lane.user("b");
  assert.deepEqual(old.writes, []);
  assert.deepEqual(next.writes, [["user", bytesOf("b")]]);

  old.lane.dispose(); // disposing the old one again must not unregister the new one
  assert.equal(getInputLane("lane-replaced"), next.lane);
});

test("a body the app sends is marked as its own, so it is written while typing is held off", async () => {
  // What lib/ipc.ts does while an insert is in flight; the mock backend the
  // other tests run against takes every write.
  const written: string[] = [];
  const holdingOff: typeof sendTerminalInput = (sessionId, bytes, options) => {
    if (options?.force) written.push(`${sessionId}: ${new TextDecoder().decode(bytes)}`);
    return Promise.resolve();
  };
  await sendBody("body-1", encoder.encode("echo hi"), holdingOff);
  assert.deepEqual(written, ["body-1: echo hi"]);
});

test("what the user types, pastes or inserts is reported before it is sent", async (t) => {
  const { sessionId, lane, writes, finishForced } = rig(t);
  const seen: Array<[string, number]> = [];
  bindUserInputListener((id) => seen.push([id, writes.length]));
  t.after(() => bindUserInputListener(() => undefined));

  lane.user("l");
  lane.userBytes(new Uint8Array([0x15]));
  const body = lane.payload(encoder.encode("pasted"));
  finishForced();
  await body;
  assert.deepEqual(seen, [[sessionId, 0], [sessionId, 1], [sessionId, 2]]);

  const boxed = lane.typed(encoder.encode("k"));
  finishForced();
  await boxed;
  assert.deepEqual(seen[3], [sessionId, 3]);
});

test("Ctrl+L is told from everything else that is typed", async (t) => {
  const { lane, finishForced } = rig(t);
  const clears: boolean[] = [];
  bindUserInputListener((_, clear) => clears.push(clear));
  t.after(() => bindUserInputListener(() => undefined));
  lane.user("\f");
  lane.user("l");
  lane.userBytes(new Uint8Array([0x0c]));
  const boxed = lane.typed(new Uint8Array([0x0c]));
  finishForced();
  await boxed;
  assert.deepEqual([clears.slice(0, 3), clears.at(-1)], [[true, false, true], true]);
});

test("what the terminal says by itself is sent but is not reported as typing", (t) => {
  const { lane, writes } = rig(t);
  let reported = 0;
  bindUserInputListener(() => (reported += 1));
  t.after(() => bindUserInputListener(() => undefined));
  const own = [
    `${ESC}[24;80R`, // where the cursor is
    `${ESC}[0n`,
    `${ESC}[8;40;120t`,
    `${ESC}[?2026;2$y`,
    `${ESC}[I`,
    `${ESC}[O`,
    `${ESC}[<0;10;5M`,
    `${ESC}[<0;10;5m`,
    `${ESC}P1$r0m${ESC}\\`,
    `${ESC}]10;rgb:ffff/ffff/ffff${ESC}\\`,
    `${ESC}[<35;1;1M${ESC}[<35;2;1M`,
  ];
  for (const data of own) lane.user(data);
  lane.reply(DA1);
  assert.equal(reported, 0);
  assert.equal(writes.length, own.length + 1);
});

test("keys are typing, also the ones that look much like a report", () => {
  for (const key of ["a", "\r", "\t", "\u0003", ESC, `${ESC}[A`, `${ESC}OP`, `${ESC}[3~`, `${ESC}[200~`, `${ESC}b`, "1;2c", "[I", `${ESC}[I x`]) {
    assert.equal(isTerminalReport(key), false, JSON.stringify(key));
  }
});

test("it is known whether an Escape still hangs", (t) => {
  const { lane } = rig(t);
  assert.equal(lane.escapeHangs(), null);
  for (const [sent, hangs] of [
    [ESC, true],
    ["a", false],
    [`${ESC}[D`, false],
    [`${ESC}${ESC}`, false],
    [`ab${ESC}`, true],
  ] as const) {
    lane.user(sent);
    assert.equal(lane.escapeHangs() !== null, hangs, JSON.stringify(sent));
  }
  // What the terminal itself says is no key.
  lane.user(DA1);
  assert.notEqual(lane.escapeHangs(), null);
  lane.escapeTaken();
  assert.equal(lane.escapeHangs(), null);
  void lane.typed(encoder.encode(ESC));
  assert.notEqual(lane.escapeHangs(), null);
});
