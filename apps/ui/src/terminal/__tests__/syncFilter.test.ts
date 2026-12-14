// The synchronized-output filter (../syncFilter.ts) is a pure byte
// transformer: bytes in, bytes out, no terminal and no DOM. This file is also
// the example of a co-located unit test: it sits in a __tests__ folder beside
// the module it covers and imports it by relative path.
import assert from "node:assert/strict";
import { test } from "node:test";

import { SyncClearFilter } from "../syncFilter";
import { ReferenceFilter } from "./syncFilterReference";

const ESC = "\u001b";
const BEGIN = `${ESC}[?2026h`; // begin a synchronized update
const END = `${ESC}[?2026l`; // end it
const ED2 = `${ESC}[2J`; // erase the screen
const ED3 = `${ESC}[3J`; // erase the scrollback

const encoder = new TextEncoder();
const decoder = new TextDecoder();

/** Push each chunk into `filter` and return everything it let through. */
function pushAll(filter: SyncClearFilter, ...chunks: string[]): string {
  const out = chunks.map((chunk) => filter.push(encoder.encode(chunk)));
  return decoder.decode(Buffer.concat(out));
}

/** The same, through a filter that has seen nothing yet. */
function filtered(...chunks: string[]): string {
  return pushAll(new SyncClearFilter(), ...chunks);
}

test("outside a synchronized frame every byte passes through", () => {
  const streams = [
    "plain text\r\n",
    "café ✓ \u{1f600}",
    `${ESC}[31mred${ESC}[0m`,
    `${ESC}[H${ED2}${ED3}`,
    `${ESC}]0;window title\u0007`,
    `${ESC}]133;A${ESC}\\`,
    `${ESC}7${ESC}8`,
  ];
  for (const stream of streams) {
    assert.equal(filtered(stream), stream);
  }
});

test("inside a synchronized frame an erase of the scrollback is dropped", () => {
  assert.equal(
    filtered(`${BEGIN}${ED2}${ED3}${ESC}[Hframe${END}`),
    `${BEGIN}${ED2}${ESC}[Hframe${END}`,
  );
  // Once the frame has ended the same sequence passes again.
  assert.equal(filtered(`${BEGIN}${ED3}${END}${ED3}`), `${BEGIN}${END}${ED3}`);
});

test("nothing else in a frame is dropped", () => {
  const kept = [`${ESC}[J`, `${ESC}[0J`, `${ESC}[1J`, ED2, `${ESC}[?3J`, `${ESC}[3K`, `${ESC}[3m`, "3J"];
  for (const sequence of kept) {
    assert.equal(filtered(BEGIN + sequence + END), BEGIN + sequence + END);
  }
});

test("a frame is recognised when its mode is switched together with others", () => {
  assert.equal(
    filtered(`${ESC}[?25;2026h${ED3}${ESC}[?2026;25l${ED3}`),
    `${ESC}[?25;2026h${ESC}[?2026;25l${ED3}`,
  );
});

test("OSC and DCS strings are opaque, and sequences after them are still seen", () => {
  const title = `${ESC}]0;[3J\u0007`; // a window title that happens to read "[3J"
  const passthrough = `${ESC}Ptmux;payload${ESC}\\`;
  assert.equal(
    filtered(`${BEGIN}${title}${ED3}${passthrough}${ED3}${END}`),
    `${BEGIN}${title}${passthrough}${END}`,
  );
});

test("the result does not depend on where the stream is cut into chunks", () => {
  const stream =
    `one${ESC}[31m two${ESC}[0m\r\n${ED3}` +
    `${BEGIN}${ED2}${ED3}${ESC}]0;[3J\u0007${ED3}${ESC}Ptmux;payload${ESC}\\${ESC}[Hframe${END}` +
    `${ED3}tail`;
  const expected =
    `one${ESC}[31m two${ESC}[0m\r\n${ED3}` +
    `${BEGIN}${ED2}${ESC}]0;[3J\u0007${ESC}Ptmux;payload${ESC}\\${ESC}[Hframe${END}` +
    `${ED3}tail`;

  assert.equal(filtered(stream), expected);
  for (let cut = 1; cut < stream.length; cut++) {
    assert.equal(filtered(stream.slice(0, cut), stream.slice(cut)), expected, `cut after ${cut} bytes`);
  }
  assert.equal(filtered(...stream), expected, "one byte per chunk");
});

test("inside a frame, an erase of the scrollback cut in two by a chunk boundary is still dropped", () => {
  const filter = new SyncClearFilter();
  // The start of a sequence cannot be let through before it is known what it is.
  assert.equal(pushAll(filter, `${BEGIN}abc${ESC}[`), `${BEGIN}abc`);
  assert.equal(pushAll(filter, "3Jdef"), "def");
});

test("consumeStuckModes reports a frame or an alternate screen left open, once", () => {
  const filter = new SyncClearFilter();
  pushAll(filter, `${BEGIN}${ESC}[?1049h`);
  assert.deepEqual(filter.consumeStuckModes(), { wasInSync: true, wasInAlt: true });
  assert.deepEqual(filter.consumeStuckModes(), { wasInSync: false, wasInAlt: false });
  // The filter no longer treats what follows as part of the frame.
  assert.equal(pushAll(filter, ED3), ED3);
});

test("reset forgets a half-received sequence and an open frame", () => {
  const filter = new SyncClearFilter();
  pushAll(filter, `${BEGIN}${ESC}[`);
  filter.reset();
  assert.equal(pushAll(filter, "3J"), "3J", "plain text, not the end of the old sequence");
  assert.equal(pushAll(filter, ED3), ED3, "and not inside a frame");
});

test("a sequence with more parameters than the filter keeps passes through as it was sent", () => {
  // Attributes and three full colors, as a program that styles underlines sends them.
  const colors = [38, 48, 58].map((which) => `${which};2;255;255;255`).join(";");
  for (const parameters of [`0;1;3;4;7;9;53;${colors}`, "1;".repeat(64), "1;".repeat(200)]) {
    const text = `${ESC}[${parameters}mtext${ESC}[0m`;
    assert.equal(filtered(text), text);
    assert.equal(filtered(...text), text, "one byte at a time");
  }
});

test("any output, in any pieces, gives the bytes and the modes of the plain byte-by-byte filter", () => {
  // Sequences that matter, sequences that look like them, and broken ones.
  const pieces = [
    "\x1b[?2026h", "\x1b[?2026l", "\x1b[3J", "\x1b[2J", "\x1b[J", "\x1b[?1049h", "\x1b[?1049l",
    "\x1b[?47;2026h", "\x1b[31m", "\x1b[38;2;10;20;30m", "\x1b]0;title\x07", "\x1b]8;;http://x\x1b\\",
    "\x1bPtmux;\x1b\x1b[3J\x1b\\", "\x1b[", "\x1b", "\x1b\x1b[3J", "\x1b[1\x1b[3J",
    `\x1b[${"1;".repeat(40)}m`, "\x1b(B", "\x1b7", "plain text ", "\r\n", "ünï😀 ", "\x07",
    "\x1b]52;c;", "\x1b\\", "\x1b[?3J", "\x1b[3;1J", "\x1b[ 3J", "\x9b3J",
  ];
  let seed = 12345;
  const below = (n: number): number => {
    seed = (seed * 1103515245 + 12345) & 0x7fffffff;
    return seed % n;
  };
  for (let stream = 0; stream < 5000; stream += 1) {
    const text = Array.from({ length: 5 + below(60) }, () => pieces[below(pieces.length)]).join("");
    const bytes = new TextEncoder().encode(text);
    if (below(4) === 0) for (let k = 0; k < 6; k += 1) bytes[below(bytes.length)] = below(256);
    const filter = new SyncClearFilter();
    const reference = new ReferenceFilter();
    for (let at = 0; at < bytes.length; ) {
      const piece = bytes.subarray(at, (at += 1 + below(below(3) === 0 ? 3 : 40)));
      assert.equal(hex(filter.push(piece)), hex(reference.push(piece)), JSON.stringify(text));
      if (below(25) === 0) assert.deepEqual(filter.consumeStuckModes(), reference.consumeStuckModes());
    }
    assert.deepEqual(filter.consumeStuckModes(), reference.consumeStuckModes(), JSON.stringify(text));
  }
});

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}
