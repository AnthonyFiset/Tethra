// The shared vector file for shell marks, and what the tests that run on it
// have in common. The Rust parser is held to the same file
// (crates/core/src/terminal/shell_marks.rs, `the_vector_file_agrees`).
import assert from "node:assert/strict";
import { isDeepStrictEqual } from "node:util";

import file from "../../../../../crates/core/tests/data/shell_marks_vectors.json";

export interface Vector {
  name: string;
  /** Whether the session was opened with the file's key. */
  keyed: boolean;
  /** A session's output from its start, one character per byte. */
  bytes: string;
  /** The strings of the three kinds that ended properly, as `number;payload`. */
  dispatch: string[];
  /** The lengths of the reads the stream arrives in, where that matters. */
  reads?: number[];
  /** What the pump emits, each after exactly `at` bytes have gone out. */
  events: { at: number; event: unknown }[];
}

export const vectors: Vector[] = file.vectors;

/**
 * Makes a test file hand its whole report to the test runner before it exits.
 *
 * A test file is made to exit as soon as its tests are done
 * (`node --test-force-exit`). Its report goes to the runner through a pipe
 * that holds 64 KiB, and what the pipe has not taken by then is dropped. A
 * file with several failed tests reports more than that, and a runner left
 * with a report that stops in the middle never returns: the run hangs where
 * it should fail. With blocking writes, nothing is left to drop.
 */
function reportWhole(): void {
  const stdout = process.stdout as unknown as { _handle?: { setBlocking?: (blocking: boolean) => unknown } };
  stdout._handle?.setBlocking?.(true);
}
reportWhole();

/** The key of the keyed sessions of the file. */
export const KEY: string = file.key;

/** The most bytes of a string after its number that are read. */
export const LONGEST_BODY: number = file.longest_body;

export const bytesOf = (text: string) => Uint8Array.from(text, (character) => character.charCodeAt(0));

/** One character per byte. */
export const latin1 = (bytes: Uint8Array) => Array.from(bytes, (byte) => String.fromCharCode(byte)).join("");

/** Cuts `bytes` into reads of the given lengths. */
export function cut(bytes: Uint8Array, lengths: number[]): Uint8Array[] {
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
export function slices(bytes: Uint8Array, size: number): Uint8Array[] {
  const reads: Uint8Array[] = [];
  for (let start = 0; start < bytes.length; start += size) reads.push(bytes.subarray(start, start + size));
  return reads;
}

/** A value in a few hundred characters at most. */
function brief(value: unknown): string {
  const text = JSON.stringify(value) ?? String(value);
  return text.length > 240 ? `${text.slice(0, 240)}… (${text.length} characters)` : text;
}

/** Where two values differ, in a few hundred characters at most. */
export function difference(actual: unknown, expected: unknown): string | null {
  if (isDeepStrictEqual(actual, expected)) return null;
  if (typeof actual === "string" && typeof expected === "string") {
    let at = 0;
    while (at < actual.length && actual[at] === expected[at]) at += 1;
    const from = Math.max(0, at - 16);
    return (
      `character ${at} (of ${actual.length}, expected ${expected.length}): ` +
      `${JSON.stringify(actual.slice(from, at + 32))}, expected ${JSON.stringify(expected.slice(from, at + 32))}`
    );
  }
  if (Array.isArray(actual) && Array.isArray(expected)) {
    const length = Math.max(actual.length, expected.length);
    for (let index = 0; index < length; index += 1) {
      if (isDeepStrictEqual(actual[index], expected[index])) continue;
      return (
        `item ${index} (of ${actual.length}, expected ${expected.length}) is ` +
        `${brief(actual[index])}, expected ${brief(expected[index])}`
      );
    }
  }
  return `${brief(actual)}, expected ${brief(expected)}`;
}

/**
 * Fails unless the two values are deeply equal, with a message that names the
 * first difference. The streams and results of the vector file run to many
 * kilobytes: a failed `assert.deepEqual` prints both in full, which buries
 * the one place that matters.
 */
export function same(actual: unknown, expected: unknown, where: string): void {
  const found = difference(actual, expected);
  if (found !== null) assert.fail(`${where}: ${found}`);
}
