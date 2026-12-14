// The mock backend reads shell marks with its own scanner, a port of the
// Rust parser the app uses. Both are held to one vector file, so neither can
// change what a mark means without the other: this is the mock's half, the
// Rust half is `the_vector_file_agrees` in
// crates/core/src/terminal/shell_marks.rs.
import assert from "node:assert/strict";
import { test } from "node:test";

import {
  KEY,
  LONGEST_BODY,
  bytesOf,
  cut,
  handedOn,
  keyedBody,
  latin1,
  placed,
  same,
  signed,
  slices,
  vectors,
} from "./markVectors";
import {
  KeyCutter,
  MAX_DATA_EVENT,
  MAX_MARK_BODY,
  ShellMarkScanner,
  TEST_MARK_KEY,
  pumpOutput,
  splitMarks,
  type IndexedMark,
  type MarkEvent,
} from "../shellMarks";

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
/** A mark as a hook with the key writes it. */
const mark = (body: string) => osc(keyedBody(body));

function scannerFor(keyed: boolean): ShellMarkScanner {
  const scanner = new ShellMarkScanner(keyed ? KEY : null);
  scanner.strings = [];
  return scanner;
}

/**
 * Runs the chunks through `splitMarks`. Returns the bytes handed on, one
 * character per byte, and each mark's event with the number of bytes handed
 * on before it. Without a key the bytes are views of the chunks.
 */
function observe(scanner: ShellMarkScanner, chunks: Uint8Array[]) {
  let data = "";
  const marks: IndexedMark[] = [];
  for (const chunk of chunks) {
    let cursor = 0;
    for (const piece of splitMarks(chunk, scanner)) {
      if (piece.kind === "mark") {
        marks.push({ at: data.length, event: piece.event });
        continue;
      }
      assert.ok(piece.bytes.length > 0, "no empty data segment");
      data += latin1(piece.bytes);
      if (scanner.cutter) continue;
      assert.ok(piece.bytes.buffer === chunk.buffer, "data is a view of the chunk");
      assert.equal(piece.bytes.byteOffset, chunk.byteOffset + cursor, "data segments are contiguous");
      cursor += piece.bytes.length;
    }
    assert.equal(cursor, scanner.cutter ? 0 : chunk.length, "the whole chunk is handed on");
  }
  if (scanner.cutter) data += latin1(scanner.cutter.release());
  return { data, marks };
}

const bytewise = (bytes: Uint8Array) => slices(bytes, 1);

const events = (marks: IndexedMark[]) => marks.map(({ event }) => event);

const promptStart: MarkEvent = {
  kind: "block",
  phase: "promptStart",
  exit_code: null,
  command: null,
  integration: null,
};
const commandStart: MarkEvent = { ...promptStart, phase: "commandStart" };
/** The end of a prompt whose mark has the key. */
const provenEnd: MarkEvent = {
  ...commandStart,
  integration: { version: 2, shell: "", bracketed_paste: null },
};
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
    same(latin1(bytes), vector.bytes, `${vector.name}: one character per byte`);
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
      same(data, handedOn(vector.bytes, vector.keyed), `${where}: the bytes handed on`);
      same(marks, placed(vector), `${where}: events`);
      same(scanner.strings, vector.dispatch, `${where}: strings`);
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
      same(data, handedOn(vector.bytes, vector.keyed), `${where}: the bytes handed on`);
      same(marks, placed(vector), `${where}: events`);
      same(scanner.strings, vector.dispatch, `${where}: strings`);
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
  assert.deepEqual(events(scanner.push(mark("133;B"))), [provenEnd]);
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

test("a keyed branch mark with a directory is two events at one place", () => {
  const scanner = new ShellMarkScanner(KEY);
  const bytes = mark("133;G;main;cwd=file://h/p");
  const branch: MarkEvent = { kind: "branch", name: "main", detached: false, verified: true };
  assert.deepEqual(splitMarks(bytes, scanner), [
    { kind: "data", bytes: bytesOf(handedOn(latin1(bytes), true)) },
    { kind: "mark", event: { kind: "cwd", host: "h", path: "/p", verified: true } },
    { kind: "mark", event: branch },
  ]);
  // The session is verified now. An OSC 7 gives nothing any more, neither at
  // once nor with the keyed branch mark right after it.
  assert.deepEqual(scanner.push(osc("7;file://h/q")), []);
  assert.deepEqual(events(scanner.push(mark("133;G;main;cwd="))), [branch]);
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
      same(observe(scanner, [chunk]).data, latin1(chunk), `round ${round}`);
    }
  }
});

test("the cap is the longest body that is read", () => {
  // Both parsers are held to the file's number: a stream this long has no
  // place in the file itself.
  assert.equal(MAX_MARK_BODY, LONGEST_BODY);

  // The body is everything after the number: here `;D;` and a filler.
  const stream = (body: number) => ascii(`\x1b]133;D;${"x".repeat(body - ";D;".length)}\x07`);
  assert.deepEqual(events(new ShellMarkScanner().push(stream(MAX_MARK_BODY))), [commandEnd(null)]);
  assert.deepEqual(new ShellMarkScanner().push(stream(MAX_MARK_BODY + 1)), []);

  // One byte more than the cap is too long, whatever follows it.
  // Around an enclosed text stand three keys and a number.
  const around = keyedBody("133;C;").length - "133;C;".length;
  const over = "x".repeat(MAX_MARK_BODY - ";C;cmdline_url=".length - around + 1);
  same(new ShellMarkScanner(KEY).push(mark(`133;C;cmdline_url=${over}`)), [], "one byte too long");
  const fits = "x".repeat(MAX_MARK_BODY - ";C;cmdline_url=".length - around);
  const [longest] = new ShellMarkScanner(KEY).push(mark(`133;C;cmdline_url=${fits}`));
  same(longest?.event.kind === "block" && longest.event.command?.text, fits, "the longest command that fits");

  // The same for a directory. One byte too long and the mark gives nothing at
  // all, and does not verify the session either.
  const fixed = ";G;main;cwd=file://h/".length + around;
  const directory = (body: number) => mark(`133;G;main;cwd=file://h/${"p".repeat(body - fixed)}`);
  const [cwd] = new ShellMarkScanner(KEY).push(directory(MAX_MARK_BODY));
  same(
    cwd?.event.kind === "cwd" && cwd.event.path,
    `/${"p".repeat(MAX_MARK_BODY - fixed)}`,
    "the longest directory that fits",
  );
  const scanner = new ShellMarkScanner(KEY);
  same(scanner.push(directory(MAX_MARK_BODY + 1)), [], "a directory one byte too long");
  assert.equal(scanner.verified, false);
});

test("hostile input is bounded", () => {
  // An endless mark: nothing comes out, and the session is not verified by a
  // key at the end of what was too long to read.
  const endless = new ShellMarkScanner(KEY);
  endless.push(ascii("\x1b]133;C;cmdline_url="));
  const filler = ascii("x".repeat(64 * 1024));
  for (let round = 0; round < 64; round += 1) assert.deepEqual(endless.push(filler), []);
  same(endless.push(ascii(`;k=${KEY}\x07`)), [], "the end of an endless mark");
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
  assert.ok(sent?.event.kind === "block" && sent.event.command);
  assert.equal(sent.event.command.truncated, true);
  assert.equal(Array.from(sent.event.command.text).length, 8192);

  // An endless OSC number costs nothing either.
  const zeros = new ShellMarkScanner();
  zeros.push(ascii("\x1b]"));
  for (let round = 0; round < 16; round += 1) assert.deepEqual(zeros.push(ascii("0".repeat(64 * 1024))), []);
  assert.deepEqual(events(zeros.push(ascii("133;A\x07"))), [promptStart]);
});

test("pumpOutput sends the bytes without the key and each mark's event in its place", () => {
  let total = 0;
  for (const vector of vectors) {
    const bytes = bytesOf(vector.bytes);
    const chunkings: Uint8Array[][] = [[bytes], bytewise(bytes)];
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
      same(output, handedOn(vector.bytes, vector.keyed, chunks), `${vector.name}: the bytes sent`);
      same(seen, placed(vector, chunks), `${vector.name}: events`);
      total += seen.length;
    }
  }
  assert.ok(total > 500, `${total} events`);
});

test("what may be the start of the key waits, and no more of it than seven digits is ever sent", () => {
  const send = (scanner: ShellMarkScanner, text: string) =>
    pumpOutput(ascii(text), scanner).map((event) => (event.kind === "data" ? atob(event.data) : event));
  // Somebody types a semicolon: it is on the screen at once.
  const scanner = new ShellMarkScanner(KEY);
  assert.deepEqual(send(scanner, "echo a;"), ["echo a", ";"]);
  assert.deepEqual(send(scanner, "k"), ["k"]);
  assert.deepEqual(send(scanner, "=0"), ["=0"]);
  assert.deepEqual(send(scanner, "x"), ["x"]);
  // A mark in two reads.
  const prompt = `\x1b]133;A;k=${KEY}\x07`;
  for (let at = 1; at < prompt.length; at += 1) {
    const cutIn = new ShellMarkScanner(KEY);
    const sent = [...send(cutIn, prompt.slice(0, at)), ...send(cutIn, prompt.slice(at))];
    assert.deepEqual(sent.pop(), promptStart);
    const shown = sent.join("");
    assert.ok(shown.startsWith("\x1b]133;A") && shown.endsWith("\x07"), shown);
    assert.ok(shown.length <= "\x1b]133;A;k=\x07".length + 7, shown);
    assert.ok(!/[0-9a-f]{8}/.test(shown), shown);
    // Whole reads but no wait in between: nothing of it is sent.
    const cutter = new KeyCutter(KEY);
    const pieces = [ascii(prompt.slice(0, at)), ascii(prompt.slice(at))].flatMap((read) => cutter.push(read));
    assert.equal(pieces.map(latin1).join(""), "\x1b]133;A\x07");
  }
  // Bytes of another program in the middle of the key: at least one half goes.
  for (let at = 0; at <= KEY.length; at += 1) {
    const broken = `;k=${KEY.slice(0, at)}\x07${KEY.slice(at)}`;
    const shown = send(new ShellMarkScanner(KEY), broken).join("");
    assert.ok(!shown.includes(KEY.slice(0, 16)) && !shown.includes(KEY.slice(16)), shown);
    assert.ok(shown.length <= ";k=\x07".length + 16, shown);
  }
  // Eight digits and then something else: they were not the key.
  const other = new ShellMarkScanner(KEY);
  assert.deepEqual(send(other, `;k=${KEY.slice(0, 8)}`), []);
  assert.deepEqual(send(other, "!"), [`;k=${KEY.slice(0, 8)}!`]);
});

test("no event holds the key or one half of it", () => {
  const halves = [KEY.slice(0, 16), KEY.slice(16)];
  for (const body of [
    `133;C;cmdline_url=echo ${KEY}`,
    `133;G;main;cwd=file://h/${halves[0]}`,
    `133;G;${halves[1]};cwd=file://h/p`,
    `133;A;v=2;sh=${halves[0]}`,
    `7701;2;${halves[1]}`,
    `7701;${keyedBody("133;G;main;cwd=file://h/p")}`,
  ]) {
    for (const sent of [keyedBody(body), signed(body)]) {
      const told = JSON.stringify(new ShellMarkScanner(KEY).push(osc(sent)));
      assert.ok(!halves.some((half) => told.includes(half)), told);
    }
  }
});

test("pumpOutput puts at most 64 KiB into one data event", () => {
  assert.equal(MAX_DATA_EVENT, 64 * 1024);
  const before = new Uint8Array(2 * MAX_DATA_EVENT + 10).fill(0x61);
  const after = new Uint8Array(MAX_DATA_EVENT + 1).fill(0x62);
  const prompt = osc("133;A");
  const shapeOf = (chunk: Uint8Array) =>
    pumpOutput(chunk, new ShellMarkScanner()).map((event) =>
      event.kind === "data" ? atob(event.data).length : event,
    );
  assert.deepEqual(shapeOf(concat(before, prompt, after)), [
    MAX_DATA_EVENT,
    MAX_DATA_EVENT,
    10 + prompt.length,
    promptStart,
    MAX_DATA_EVENT,
    1,
  ]);
  // A chunk that fills its events exactly is not followed by an empty one.
  assert.deepEqual(shapeOf(before.subarray(0, 2 * MAX_DATA_EVENT)), [MAX_DATA_EVENT, MAX_DATA_EVENT]);
  // Bytes of every value survive the trip through base64.
  const every = Uint8Array.from({ length: 3 * 256 + 1 }, (_, index) => index % 256);
  const [only, ...rest] = pumpOutput(every, new ShellMarkScanner());
  assert.deepEqual(rest, []);
  assert.ok(only.kind === "data");
  same(atob(only.data), latin1(every), "bytes of every value");
});
