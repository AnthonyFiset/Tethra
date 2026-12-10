// The mock backend stands in for the app's output pump: what the replay hook
// `__tethraFeedB64` is fed must come out as the pump sends it. The bytes are
// handed on unchanged, marks included, and each mark's event comes after
// every byte up to the end of the mark and before any byte after it. The
// shared vector file says what those events are, so a replay in the mock UI
// cannot pass on a grammar the app does not have.
import assert from "node:assert/strict";
import { test } from "node:test";

import file from "../../../../../crates/core/tests/data/shell_marks_vectors.json";
import * as mock from "../ipc.mock";

interface Vector {
  name: string;
  /** Whether the session was opened with the file's key. */
  keyed: boolean;
  /** One character per byte. */
  bytes: string;
  /** The lengths of the reads the stream arrives in, where that matters. */
  reads?: number[];
  /** What the pump emits, each after exactly `at` bytes have gone out. */
  events: { at: number; event: unknown }[];
}

const vectors: Vector[] = file.vectors;
const KEY: string = file.key;

const hooks = window as unknown as {
  __tethraSkipFixture?: boolean;
  __tethraFeedB64: (b64: string) => boolean;
  __tethraLastSession: () => string;
  __tethraFeedStats?: Record<string, number>;
};

const bytesOf = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0));
const textOf = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");

/** Cuts `bytes` into reads of the given lengths. */
function cut(bytes: Uint8Array, lengths: number[]): Uint8Array[] {
  const reads: Uint8Array[] = [];
  let start = 0;
  for (const length of lengths) {
    reads.push(bytes.subarray(start, start + length));
    start += length;
  }
  assert.equal(start, bytes.length, "the reads cover the stream");
  return reads;
}

/** `bytes` in reads of `size` bytes. */
function slices(bytes: Uint8Array, size: number): Uint8Array[] {
  const reads: Uint8Array[] = [];
  for (let start = 0; start < bytes.length; start += size) reads.push(bytes.subarray(start, start + size));
  return reads;
}

interface Replay {
  sessionId: string;
  /** Every byte that came out in data events, in order. */
  output: string;
  /** Every other event, with the number of bytes that had come out before it. */
  events: { at: number; event: mock.TerminalEvent }[];
  /** The most bytes that had been fed and not yet handed on when a feed returned. */
  heldBack: number;
}

/** Opens a new session and feeds it the reads through the replay hook. */
async function replay(reads: Uint8Array[]): Promise<Replay> {
  hooks.__tethraSkipFixture = true;
  const { sessionId } = await mock.openTerminal("no-such-host", 80, 24);
  const seen: Replay = { sessionId, output: "", events: [], heldBack: 0 };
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
    let fed = 0;
    for (const read of reads) {
      assert.equal(hooks.__tethraFeedB64(btoa(textOf(read))), true);
      fed += read.length;
      seen.heldBack = Math.max(seen.heldBack, fed - seen.output.length);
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
      try {
        assert.equal(seen.output, vector.bytes, "the output is handed on unchanged");
        assert.equal(seen.heldBack, 0, "no byte waits for a later feed");
        assert.deepEqual(seen.events, vector.events);
      } catch (error) {
        const reason = error instanceof Error ? error.message.split("\n")[0] : String(error);
        failures.push(`${vector.name}, ${way}: ${reason}`);
        break;
      }
      events += seen.events.length;
    }
  }
  assert.deepEqual(failures, [], `${failures.length} of ${applicable.length} vectors disagree`);
  assert.ok(events > 1000, `${events} events`);
});

test("no event of the mock backend carries the key", async () => {
  let events = 0;
  for (const vector of vectors.filter((vector) => vector.keyed)) {
    const seen = await replay([bytesOf(vector.bytes)]);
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
  assert.equal(seen.output, stream);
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
