// The shell marks are read twice: by the scanner that turns them into events,
// and by xterm.js, which parses the same bytes for display. The shared vector
// file lists, for every byte stream in it, the OSC 133, 7 and 7701 strings a
// terminal hands to its handlers. This runs the real xterm.js parser on every
// stream, so the file cannot drift away from the terminal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Terminal } from "@xterm/xterm";

import file from "../../../../../crates/core/tests/data/shell_marks_vectors.json";

interface Vector {
  name: string;
  /** One character per byte. */
  bytes: string;
  /** The strings of the three kinds, as `number;payload`. */
  dispatch: string[];
  /** What xterm.js hands over, where that is not `dispatch`. */
  xterm?: string[];
}

const vectors: Vector[] = file.vectors;

/** What xterm.js hands to handlers for the three OSC numbers, in order. */
async function handedOver(bytes: Uint8Array): Promise<string[]> {
  const terminal = new Terminal({ cols: 80, rows: 10, allowProposedApi: true });
  try {
    const seen: string[] = [];
    for (const number of [133, 7, 7701]) {
      terminal.parser.registerOscHandler(number, (payload) => {
        seen.push(`${number};${payload}`);
        return true;
      });
    }
    await new Promise<void>((resolve) => terminal.write(bytes, resolve));
    return seen;
  } finally {
    terminal.dispose();
  }
}

test("xterm.js hands its handlers the strings the vector file lists", async () => {
  assert.ok(vectors.length > 90, `${vectors.length} vectors`);
  for (const vector of vectors) {
    const bytes = Uint8Array.from(vector.bytes, (character) => character.charCodeAt(0));
    assert.ok(
      bytes.every((byte, index) => byte === vector.bytes.charCodeAt(index)),
      `${vector.name}: one character per byte`,
    );
    assert.deepEqual(await handedOver(bytes), vector.xterm ?? vector.dispatch, vector.name);
  }
});

test("the vector file only lists a different xterm.js result where it says why", () => {
  // Three reasons are allowed: bytes that are not UTF-8, a number with
  // nothing after it, and a byte-order mark. All are visible in the bytes.
  for (const vector of vectors) {
    if (!vector.xterm) continue;
    const notUtf8 = (() => {
      try {
        new TextDecoder("utf-8", { fatal: true }).decode(
          Uint8Array.from(vector.bytes, (character) => character.charCodeAt(0)),
        );
        return false;
      } catch {
        return true;
      }
    })();
    const numberAlone = /\u001b\](?:133|7|7701)(?:\u0007|\u001b|Â\u009c)/.test(vector.bytes);
    const byteOrderMark = vector.bytes.includes("\u00ef\u00bb\u00bf");
    assert.ok(notUtf8 || numberAlone || byteOrderMark, vector.name);
  }
});
