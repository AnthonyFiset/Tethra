// The mock backend stands in for the app's output pump: what the replay hook
// `__tethraFeedB64` is fed must come out as the pump sends it. The bytes are
// handed on, marks included and the key left out, and each mark's event comes after
// every byte up to the end of the mark and before any byte after it. The
// shared vector file says what those events are, so a replay in the mock UI
// cannot pass on a grammar the app does not have.
import assert from "node:assert/strict";
import { test } from "node:test";

import * as mock from "../ipc.mock";
import { KEY, bytesOf, cut, difference, handedOn, latin1, placed, same, slices, vectors } from "./markVectors";

const hooks = window as unknown as {
  __tethraSkipFixture?: boolean;
  __tethraFeedB64: (b64: string) => boolean;
  __tethraLastSession: () => string;
  __tethraFeedStats?: Record<string, number>;
};

interface Replay {
  sessionId: string;
  /** Every byte that came out in data events, in order. */
  output: string;
  /** Every other event, with the number of bytes that had come out before it. */
  events: { at: number; event: mock.TerminalEvent }[];
}

/** Opens a new session and feeds it the reads through the replay hook. */
async function replay(reads: Uint8Array[]): Promise<Replay> {
  hooks.__tethraSkipFixture = true;
  const { sessionId } = await mock.openTerminal("no-such-host", 80, 24);
  const seen: Replay = { sessionId, output: "", events: [] };
  const unlisten = await mock.onTerminalEvent((id, event) => {
    if (id !== sessionId) return;
    if (event.kind === "data") {
      assert.equal(event.dropped, false);
      const data = atob(event.data);
      assert.ok(data.length > 0, "no empty data event");
      seen.output += data;
    } else {
      seen.events.push({ at: seen.output.length, event });
    }
  });
  try {
    for (const read of reads) {
      assert.equal(hooks.__tethraFeedB64(btoa(latin1(read))), true);
    }
  } finally {
    unlisten();
  }
  return seen;
}

test("the replay hook refuses to feed before a session is open", () => {
  // Must stay the first test of this file: no session has been opened yet.
  assert.equal(hooks.__tethraLastSession(), "");
  assert.equal(hooks.__tethraFeedB64(btoa("early")), false);
});

test("the replay hook feeds the session that was opened last", async () => {
  const first = await replay([bytesOf("one")]);
  const second = await replay([bytesOf("two")]);
  assert.notEqual(first.sessionId, second.sessionId);
  assert.equal(hooks.__tethraLastSession(), second.sessionId);
  assert.equal(first.output, "one");
  assert.equal(second.output, "two");
});

test("the mock backend emits what the vector file says, however the stream is fed", async () => {
  // Every session of the mock backend has the file's key. A session that
  // was opened without a key is the same thing as long as its output never
  // holds the key, which is the case for all but a few of the file's
  // streams.
  const applicable = vectors.filter((vector) => vector.keyed || !vector.bytes.includes(KEY));
  assert.ok(applicable.length > 110, `${applicable.length} of ${vectors.length} vectors`);
  assert.ok(applicable.filter((vector) => !vector.keyed).length > 60);

  const failures: string[] = [];
  let events = 0;
  for (const vector of applicable) {
    const bytes = bytesOf(vector.bytes);
    const ways: [string, Uint8Array[]][] = [
      ["whole", [bytes]],
      ["byte by byte", slices(bytes, 1)],
      ["in reads of 7", slices(bytes, 7)],
      ["in reads of 64", slices(bytes, 64)],
      ["in reads of 1024", slices(bytes, 1024)],
    ];
    if (vector.reads) ways.push(["in its own reads", cut(bytes, vector.reads)]);
    for (const [way, reads] of ways) {
      const seen = await replay(reads);
      const reason =
        (seen.output === handedOn(vector.bytes, vector.keyed, reads) ? null : "the output is not what is to be handed on") ??
        difference(seen.events, placed(vector, reads));
      if (reason !== null) {
        failures.push(`${vector.name}, ${way}: ${reason}`);
        break;
      }
      events += seen.events.length;
    }
  }
  assert.equal(
    failures.length,
    0,
    `${failures.length} of ${applicable.length} vectors disagree. The first: ${failures.slice(0, 3).join(" | ")}`,
  );
  assert.ok(events > 1000, `${events} events`);
});

test("nothing waits for a later feed", async () => {
  // Every character somebody types is on the screen at once, the start of a
  // key too.
  for (const typed of ["echo a;", "x;k", `;k=${KEY.slice(0, 7)}`]) {
    assert.equal((await replay([bytesOf(typed)])).output, typed);
  }
});

test("nothing the mock backend sends carries the key", async () => {
  let events = 0;
  for (const vector of vectors.filter((vector) => vector.keyed)) {
    const seen = await replay([bytesOf(vector.bytes)]);
    assert.ok(!seen.output.includes(`;k=${KEY}`), vector.name);
    for (const { event } of seen.events) {
      assert.ok(!JSON.stringify(event).includes(KEY), `${vector.name}: ${JSON.stringify(event)}`);
      events += 1;
    }
  }
  assert.ok(events > 100, `${events} events`);
});

test("a stream of the shipped hooks gives the block events it always gave", async () => {
  // What a session recorded before marks had keys looks like: the mock
  // session never sees its key, so every mark gets the legacy treatment.
  const stream =
    "\x1b]133;D;0\x07\x1b]133;A\x07\x1b]133;B\x07user@host:~$ ls\r\n" +
    "\x1b]133;C\x07a  b\r\n\x1b]133;D;2\x07\x1b]133;A\x07\x1b]133;B\x07user@host:~$ ";
  const before = { ...(hooks.__tethraFeedStats ?? {}) };
  const seen = await replay(slices(bytesOf(stream), 5));
  same(seen.output, stream, "the output");
  const block = (phase: string, exit_code: number | null = null) => ({
    kind: "block",
    phase,
    exit_code,
    command: null,
    integration: null,
  });
  assert.deepEqual(
    seen.events.map(({ event }) => event),
    [
      block("commandEnd", 0),
      block("promptStart"),
      block("commandStart"),
      block("outputStart"),
      block("commandEnd", 2),
      block("promptStart"),
      block("commandStart"),
    ],
  );
  // The hook keeps count of the block events it sent, by phase.
  const stats = hooks.__tethraFeedStats ?? {};
  const counted = (phase: string) => (stats[phase] ?? 0) - (before[phase] ?? 0);
  assert.deepEqual(
    ["promptStart", "commandStart", "outputStart", "commandEnd"].map(counted),
    [2, 2, 1, 2],
  );
});

test("a session keeps its own place in its own stream", async () => {
  // A mark that is still open in one session is not finished by the output
  // of another.
  hooks.__tethraSkipFixture = true;
  const seen: Record<string, string[]> = {};
  const unlisten = await mock.onTerminalEvent((id, event) => {
    if (event.kind === "block") (seen[id] ??= []).push(event.phase);
  });
  try {
    const first = (await mock.openTerminal("no-such-host", 80, 24)).sessionId;
    hooks.__tethraFeedB64(btoa("\x1b]133;"));
    const second = (await mock.openTerminal("no-such-host", 80, 24)).sessionId;
    hooks.__tethraFeedB64(btoa("A\x07"));
    assert.deepEqual(seen[first], undefined);
    assert.deepEqual(seen[second], undefined);
    hooks.__tethraFeedB64(btoa("\x1b]133;B\x07"));
    assert.deepEqual(seen[second], ["commandStart"]);
  } finally {
    unlisten();
  }
});

test("the replay hooks belong to the copy of the backend that opened the last session", async () => {
  // A page can hold more than one copy of the mock backend, and each copy
  // sets the hooks when it loads. Another copy that loaded later stands in
  // here as two hooks that know of no session.
  const taken = { feed: hooks.__tethraFeedB64, last: hooks.__tethraLastSession };
  hooks.__tethraFeedB64 = () => false;
  hooks.__tethraLastSession = () => "";
  try {
    const stream = "\x1b]133;A\x07$ ";
    const seen = await replay([bytesOf(stream)]);
    assert.equal(hooks.__tethraLastSession(), seen.sessionId);
    same(seen.output, stream, "the output");
    assert.deepEqual(
      seen.events.map(({ event }) => (event.kind === "block" ? event.phase : event.kind)),
      ["promptStart"],
    );
  } finally {
    // Only matters when the hooks were not taken back: leave the file's
    // other tests what they had.
    if (hooks.__tethraLastSession() === "") {
      hooks.__tethraFeedB64 = taken.feed;
      hooks.__tethraLastSession = taken.last;
    }
  }
});
