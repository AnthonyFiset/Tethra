// The mock backend reads shell marks with its own scanner, a port of the
// Rust parser the app uses. Both are held to one vector file, so neither can
// change what a mark means without the other: this is the mock's half, the
// Rust half is `the_vector_file_agrees` in
// crates/core/src/terminal/shell_marks.rs.
import assert from "node:assert/strict";
import { test } from "node:test";

import file from "../../../../../crates/core/tests/data/shell_marks_vectors.json";
import {
  MAX_DATA_EVENT,
  MAX_MARK_BODY,
  ShellMarkScanner,
  TEST_MARK_KEY,
  pumpOutput,
  splitMarks,
  type IndexedMark,
  type MarkEvent,
} from "../shellMarks";

interface Vector {
  name: string;
  /** Whether the session was opened with the file's key. */
  keyed: boolean;
  /** One character per byte. */
  bytes: string;
  /** The strings of the three kinds, as `number;payload`. */
  dispatch: string[];
  /** The lengths of the reads the stream arrives in, where that matters. */
  reads?: number[];
  /** What the pump emits, each after exactly `at` bytes have gone out. */
  events: { at: number; event: unknown }[];
}

const vectors: Vector[] = file.vectors;
const KEY: string = file.key;

const bytesOf = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0));
const latin1 = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");
const ascii = (text: string) => new TextEncoder().encode(text);

function concat(...parts: Uint8Array[]): Uint8Array {
  const out = new Uint8Array(parts.reduce((length, part) => length + part.length, 0));
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

/** An OSC string ended by BEL. */
const osc = (body: string) => ascii(`\x1b]${body}\x07`);
/** An OSC string that ends with the key. */
const mark = (body: string) => osc(`${body};k=${KEY}`);

function scannerFor(keyed: boolean): ShellMarkScanner {
  const scanner = new ShellMarkScanner(keyed ? KEY : null);
  scanner.strings = [];
  return scanner;
}

/**
 * Runs the chunks through `splitMarks`. Returns the bytes handed on and each
 * mark's event with the number of bytes handed on before it.
 */
function observe(scanner: ShellMarkScanner, chunks: Uint8Array[]) {
  const data: number[] = [];
  const marks: IndexedMark[] = [];
  for (const chunk of chunks) {
    let cursor = 0;
    for (const piece of splitMarks(chunk, scanner)) {
      if (piece.kind === "mark") {
        marks.push({ at: data.length, event: piece.event });
        continue;
      }
      assert.equal(piece.bytes.buffer, chunk.buffer, "data is a view of the chunk");
      assert.equal(piece.bytes.byteOffset, chunk.byteOffset + cursor, "data segments are contiguous");
      assert.ok(piece.bytes.length > 0, "no empty data segment");
      data.push(...piece.bytes);
      cursor += piece.bytes.length;
    }
    assert.equal(cursor, chunk.length, "the whole chunk is handed on");
  }
  return { data: Uint8Array.from(data), marks };
}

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

const bytewise = (bytes: Uint8Array) => Array.from(bytes, (_, index) => bytes.subarray(index, index + 1));

const events = (marks: IndexedMark[]) => marks.map(({ event }) => event);

const promptStart: MarkEvent = {
  kind: "block",
  phase: "promptStart",
  exit_code: null,
  command: null,
  integration: null,
};
const commandStart: MarkEvent = { ...promptStart, phase: "commandStart" };
const commandEnd = (exit_code: number | null): MarkEvent => ({
  ...promptStart,
  phase: "commandEnd",
  exit_code,
});

test("the mock backend's key is the key of the vector file", () => {
  assert.equal(TEST_MARK_KEY, KEY);
});

test("the scanner agrees with the vector file the Rust parser is held to", () => {
  assert.ok(vectors.length > 100, `${vectors.length} vectors`);
  let withReads = 0;
  let keyed = 0;
  for (const vector of vectors) {
    const bytes = bytesOf(vector.bytes);
    assert.equal(latin1(bytes), vector.bytes, `${vector.name}: one character per byte`);
    const half = Math.floor(bytes.length / 2);
    const chunkings = [[bytes], bytewise(bytes), [bytes.subarray(0, half), bytes.subarray(half)]];
    if (vector.reads) {
      chunkings.push(cut(bytes, vector.reads));
      withReads += 1;
    }
    keyed += Number(vector.keyed);
    for (const chunks of chunkings) {
      const scanner = scannerFor(vector.keyed);
      const { data, marks } = observe(scanner, chunks);
      const where = `${vector.name}, in ${chunks.length} reads`;
      assert.deepEqual(data, bytes, where);
      assert.deepEqual(marks, vector.events, where);
      assert.deepEqual(scanner.strings, vector.dispatch, where);
    }
  }
  assert.ok(withReads >= 8, `${withReads} vectors with reads`);
  assert.ok(keyed >= 40 && vectors.length - keyed >= 60, `${keyed} keyed vectors`);
});

test("no result depends on where a read ends", () => {
  // Every stream of the file, cut in two at every place.
  let runs = 0;
  for (const vector of vectors) {
    const bytes = bytesOf(vector.bytes);
    // The longest streams are long runs of one filler byte: cutting them at
    // each of their first and last bytes covers every different place.
    const places = Array.from({ length: bytes.length + 1 }, (_, place) => place).filter(
      (place) => place <= 600 || place >= bytes.length - 600,
    );
    for (const place of places) {
      const scanner = scannerFor(vector.keyed);
      const { data, marks } = observe(scanner, [bytes.subarray(0, place), bytes.subarray(place)]);
      const where = `${vector.name}, cut at ${place}`;
      assert.equal(data.length, bytes.length, where);
      assert.deepEqual(marks, vector.events, where);
      assert.deepEqual(scanner.strings, vector.dispatch, where);
      runs += 1;
    }
  }
  assert.ok(runs > 10_000, `${runs} runs`);
});

test("a key is 32 lower-case hex digits or the scanner refuses it", () => {
  for (const key of [
    "",
    KEY.slice(1),
    `${KEY}0`,
    KEY.toUpperCase(),
    KEY.replace("0", "g"),
    `${KEY.slice(1)}\n`,
    ` ${KEY.slice(1)}`,
  ]) {
    assert.throws(() => new ShellMarkScanner(key), RangeError, JSON.stringify(key));
  }
  assert.equal(new ShellMarkScanner(KEY).verified, false);
  assert.equal(new ShellMarkScanner().verified, false);
});

test("the first keyed mark verifies the session, and nothing else does", () => {
  const scanner = new ShellMarkScanner(KEY);
  assert.deepEqual(events(scanner.push(osc("133;A"))), [promptStart]);
  assert.equal(scanner.verified, false);
  assert.deepEqual(events(scanner.push(osc(`133;A;k=${"f".repeat(32)}`))), [promptStart]);
  assert.equal(scanner.verified, false);
  assert.deepEqual(events(scanner.push(mark("133;B"))), [commandStart]);
  assert.equal(scanner.verified, true);
  // From here on a mark without the key produces nothing.
  assert.deepEqual(scanner.push(osc("133;A")), []);
  assert.deepEqual(scanner.push(osc("133;D;0")), []);
  assert.deepEqual(events(scanner.push(mark("133;D;3"))), [commandEnd(3)]);

  // A session without a key never verifies, whatever its output holds: the
  // key field is one more parameter that the legacy treatment does not read.
  const keyless = new ShellMarkScanner();
  assert.deepEqual(events(keyless.push(mark("133;A;v=2;sh=zsh"))), [promptStart]);
  assert.deepEqual(events(keyless.push(mark("133;D;3"))), [commandEnd(3)]);
  assert.deepEqual(keyless.push(mark("7701;2;ab;")), []);
  assert.equal(keyless.verified, false);
  assert.deepEqual(events(keyless.push(osc("133;A"))), [promptStart]);
});

test("splitMarks cuts after each mark and covers the chunk", () => {
  const bytes = ascii("line\r\n\x1b]133;A\x07zp% \x1b]133;B\x07typed");
  const scanner = new ShellMarkScanner();
  const shown = (chunk: Uint8Array) =>
    splitMarks(chunk, scanner).map((piece) => (piece.kind === "data" ? latin1(piece.bytes) : piece.event));
  assert.deepEqual(shown(bytes), [
    "line\r\n\x1b]133;A\x07",
    promptStart,
    "zp% \x1b]133;B\x07",
    commandStart,
    "typed",
  ]);
  // Marks that end at the same byte as a chunk, a mark that ends in the
  // next chunk, a chunk without marks, an empty chunk.
  assert.deepEqual(shown(ascii("\x1b]133;D;0\x07\x1b]133;A\x07")), [
    "\x1b]133;D;0\x07",
    commandEnd(0),
    "\x1b]133;A\x07",
    promptStart,
  ]);
  assert.deepEqual(shown(ascii("\x1b]133;B")), ["\x1b]133;B"]);
  assert.deepEqual(shown(ascii("\x07x")), ["\x07", commandStart, "x"]);
  assert.deepEqual(shown(ascii("plain")), ["plain"]);
  assert.deepEqual(shown(new Uint8Array(0)), []);
  // A bare ESC ends the string: the mark comes after the ESC and before the
  // byte that follows it, also when that byte is in the next chunk.
  assert.deepEqual(shown(ascii("\x1b]133;A\x1b[31mX")), ["\x1b]133;A\x1b", promptStart, "[31mX"]);
  assert.deepEqual(shown(ascii("\x1b]133;A\x1b")), ["\x1b]133;A\x1b"]);
  assert.deepEqual(shown(ascii("[31mX")), [promptStart, "[31mX"]);
});

test("a working directory that waited comes before the next byte", () => {
  const scanner = new ShellMarkScanner(KEY);
  scanner.push(mark("133;B"));
  assert.deepEqual(scanner.push(osc("7;file://h/p")), []);
  assert.deepEqual(splitMarks(ascii("x"), scanner), [
    { kind: "mark", event: { kind: "cwd", host: "h", path: "/p", verified: false } },
    { kind: "data", bytes: ascii("x") },
  ]);
  // Followed at once by a keyed branch mark, it is verified.
  assert.deepEqual(scanner.push(osc("7;file://h/q")), []);
  assert.deepEqual(events(scanner.push(mark("133;G;main"))), [
    { kind: "cwd", host: "h", path: "/q", verified: true },
    { kind: "branch", name: "main", detached: false, verified: true },
  ]);
});

test("without a scanner, splitMarks reads the output of a new mock session", () => {
  const stream = concat(osc("133;A"), mark("133;A;v=2;sh=zsh"), osc("133;A"));
  const marks = (pieces: ReturnType<typeof splitMarks>) =>
    pieces.flatMap((piece) => (piece.kind === "mark" ? [piece.event] : []));
  const verified = { ...promptStart, integration: { version: 2, shell: "zsh", bracketed_paste: null } };
  // The second mark carries the mock backend's key.
  assert.deepEqual(marks(splitMarks(stream)), [promptStart, verified]);
  // Each call starts a new session: nothing is remembered.
  assert.deepEqual(marks(splitMarks(osc("133;A"))), [promptStart]);
  assert.deepEqual(marks(splitMarks(stream, new ShellMarkScanner())), [promptStart, promptStart, promptStart]);
  assert.deepEqual(
    pumpOutput(stream).filter((event) => event.kind !== "data"),
    [promptStart, verified],
  );
});

/** A small deterministic generator (xorshift64). */
class Rng {
  private state: bigint;
  constructor(seed: bigint) {
    this.state = seed;
  }
  next(): bigint {
    const mask = (1n << 64n) - 1n;
    this.state ^= (this.state << 13n) & mask;
    this.state ^= this.state >> 7n;
    this.state ^= (this.state << 17n) & mask;
    return this.state;
  }
  below(n: number): number {
    return Number(this.next() % BigInt(n));
  }
}

test("splitMarks covers the chunk whatever offsets a scanner reports", () => {
  // What is displayed must not depend on the scanner being right, so the cut
  // is held to offsets no scanner should report: going back, repeated, and
  // past the end of the chunk.
  const rng = new Rng(0x0123_4567_89ab_cdefn);
  for (let round = 0; round < 2000; round += 1) {
    const chunk = Uint8Array.from({ length: rng.below(40) }, (_, index) => index);
    const reported: IndexedMark[] = Array.from({ length: rng.below(8) }, (_, n) => ({
      at: rng.below(2 * chunk.length + 3),
      event: commandEnd(n),
    }));
    let cursor = 0;
    const seen: MarkEvent[] = [];
    for (const piece of splitMarks(chunk, { push: () => reported })) {
      if (piece.kind === "mark") {
        seen.push(piece.event);
        continue;
      }
      assert.equal(piece.bytes.byteOffset, cursor, `round ${round}: contiguous`);
      assert.ok(piece.bytes.length > 0, `round ${round}: not empty`);
      cursor += piece.bytes.length;
    }
    assert.equal(cursor, chunk.length, `round ${round}: the whole chunk`);
    assert.deepEqual(seen, events(reported), `round ${round}: every mark, in order`);
  }
});

test("pure noise is handed on unchanged", () => {
  const rng = new Rng(0x9e37_79b9_7f4a_7c15n);
  for (const keyed of [false, true]) {
    const scanner = scannerFor(keyed);
    for (let round = 0; round < 2000; round += 1) {
      const chunk = Uint8Array.from({ length: rng.below(200) }, () => Number(rng.next() & 0xffn));
      assert.deepEqual(observe(scanner, [chunk]).data, chunk);
    }
  }
});

test("the cap is the longest body that is read", () => {
  // The body is everything after the number: here `;D;` and a filler.
  const stream = (body: number) => ascii(`\x1b]133;D;${"x".repeat(body - ";D;".length)}\x07`);
  assert.deepEqual(events(new ShellMarkScanner().push(stream(MAX_MARK_BODY))), [commandEnd(null)]);
  assert.deepEqual(new ShellMarkScanner().push(stream(MAX_MARK_BODY + 1)), []);

  // One byte more than the cap is too long, whatever follows it.
  const over = "x".repeat(MAX_MARK_BODY - ";C;cmdline_url=".length + 1);
  assert.deepEqual(new ShellMarkScanner(KEY).push(mark(`133;C;cmdline_url=${over}`)), []);
  const fits = "x".repeat(MAX_MARK_BODY - ";C;cmdline_url=".length - `;k=${KEY}`.length);
  const [longest] = new ShellMarkScanner(KEY).push(mark(`133;C;cmdline_url=${fits}`));
  assert.equal(longest.event.kind === "block" && longest.event.command?.text, fits);
});

test("hostile input is bounded", () => {
  // An endless mark: nothing comes out, and the session is not verified by a
  // key at the end of what was too long to read.
  const endless = new ShellMarkScanner(KEY);
  endless.push(ascii("\x1b]133;C;cmdline_url="));
  const filler = ascii("x".repeat(64 * 1024));
  for (let round = 0; round < 64; round += 1) assert.deepEqual(endless.push(filler), []);
  assert.deepEqual(endless.push(ascii(`;k=${KEY}\x07`)), []);
  assert.equal(endless.verified, false);
  assert.deepEqual(events(endless.push(osc("133;A"))), [promptStart]);

  // A huge string of another kind (clipboard, image) hides no mark and does
  // not swallow the one after it.
  const other = new ShellMarkScanner();
  other.push(ascii("\x1b]52;c;"));
  for (let round = 0; round < 16; round += 1) assert.deepEqual(other.push(filler), []);
  assert.deepEqual(events(other.push(ascii("\x07\x1b]133;B\x07"))), [commandStart]);

  // The longest command a hook sends (8192 four-byte characters, every byte
  // encoded) fits.
  const big = "%F0%9F%98%80".repeat(8192);
  const [sent] = new ShellMarkScanner(KEY).push(mark(`133;C;cmdline_url=${big};t=1`));
  assert.ok(sent.event.kind === "block" && sent.event.command);
  assert.equal(sent.event.command.truncated, true);
  assert.equal(Array.from(sent.event.command.text).length, 8192);

  // An endless OSC number costs nothing either.
  const zeros = new ShellMarkScanner();
  zeros.push(ascii("\x1b]"));
  for (let round = 0; round < 16; round += 1) assert.deepEqual(zeros.push(ascii("0".repeat(64 * 1024))), []);
  assert.deepEqual(events(zeros.push(ascii("133;A\x07"))), [promptStart]);
});

test("pumpOutput sends the bytes unchanged and each mark's event in its place", () => {
  let total = 0;
  for (const vector of vectors) {
    const bytes = bytesOf(vector.bytes);
    const chunkings = [[bytes], bytewise(bytes)];
    if (vector.reads) chunkings.push(cut(bytes, vector.reads));
    for (const chunks of chunkings) {
      const scanner = scannerFor(vector.keyed);
      let output = "";
      const seen: { at: number; event: unknown }[] = [];
      for (const chunk of chunks) {
        for (const event of pumpOutput(chunk, scanner)) {
          if (event.kind === "data") {
            assert.equal(event.dropped, false);
            assert.ok(event.data.length > 0, "no empty data event");
            output += atob(event.data);
          } else {
            seen.push({ at: output.length, event });
          }
        }
      }
      assert.equal(output, vector.bytes, vector.name);
      assert.deepEqual(seen, vector.events, vector.name);
      total += seen.length;
    }
  }
  assert.ok(total > 500, `${total} events`);
});

test("pumpOutput puts at most 64 KiB into one data event", () => {
  assert.equal(MAX_DATA_EVENT, 64 * 1024);
  const before = new Uint8Array(2 * MAX_DATA_EVENT + 10).fill(0x61);
  const after = new Uint8Array(MAX_DATA_EVENT + 1).fill(0x62);
  const prompt = osc("133;A");
  const shape = pumpOutput(concat(before, prompt, after), new ShellMarkScanner()).map((event) =>
    event.kind === "data" ? atob(event.data).length : event,
  );
  assert.deepEqual(shape, [
    MAX_DATA_EVENT,
    MAX_DATA_EVENT,
    10 + prompt.length,
    promptStart,
    MAX_DATA_EVENT,
    1,
  ]);
  // Bytes of every value survive the trip through base64.
  const every = Uint8Array.from({ length: 3 * 256 + 1 }, (_, index) => index % 256);
  const [only, ...rest] = pumpOutput(every, new ShellMarkScanner());
  assert.deepEqual(rest, []);
  assert.ok(only.kind === "data");
  assert.deepEqual(bytesOf(atob(only.data)), every);
});
