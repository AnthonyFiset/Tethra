// pure/sizeText.ts: sizes and counts as the terminal's messages write them.
import assert from "node:assert/strict";
import { test } from "node:test";

import { characterCount, countText, sizeText, utf8Length } from "../sizeText";

const KIB = 1024;
const MIB = 1024 * 1024;

test("a size is written in the largest unit that keeps it above one, with one decimal at most", () => {
  assert.equal(sizeText(0), "0 bytes");
  assert.equal(sizeText(1), "1 byte");
  assert.equal(sizeText(1023), "1,023 bytes");
  assert.equal(sizeText(KIB), "1 KB");
  assert.equal(sizeText(1536), "1.5 KB");
  assert.equal(sizeText(MIB), "1 MB");
  assert.equal(sizeText(2 * MIB + 1), "2 MB");
  assert.equal(sizeText(Math.round(2.3 * MIB)), "2.3 MB");
  assert.equal(sizeText(10 * MIB), "10 MB");
  assert.equal(sizeText(64 * MIB), "64 MB");
  assert.equal(sizeText(1024 * MIB), "1 GB");
  assert.equal(sizeText(5000 * 1024 * MIB), "5000 GB");
});

test("a size just under a unit is written as that unit, not as 1024 of the one below", () => {
  assert.equal(sizeText(MIB - 40), "1 MB");
  assert.equal(sizeText(1024 * MIB - 40), "1 GB");
  assert.equal(sizeText(1023 * KIB), "1023 KB");
});

test("a size that is not a size is written as nothing", () => {
  assert.equal(sizeText(-5), "0 bytes");
  assert.equal(sizeText(Number.NaN), "0 bytes");
  assert.equal(sizeText(Number.POSITIVE_INFINITY), "0 bytes");
});

test("a count carries its noun, singular for one, and groups its thousands", () => {
  assert.equal(countText(0, "line"), "0 lines");
  assert.equal(countText(1, "line"), "1 line");
  assert.equal(countText(14, "line"), "14 lines");
  assert.equal(countText(999, "character"), "999 characters");
  assert.equal(countText(1204, "character"), "1,204 characters");
  assert.equal(countText(1234567, "character"), "1,234,567 characters");
});

test("characters are counted as a reader counts them, not as UTF-16 units", () => {
  assert.equal(characterCount(""), 0);
  assert.equal(characterCount("abc"), 3);
  assert.equal(characterCount("héllo wörld"), 11);
  assert.equal(characterCount("😀"), 1);
  assert.equal(characterCount("a😀b"), 3);
  // Half a pair is still something on the clipboard.
  assert.equal(characterCount("\ud83d"), 1);
  assert.equal(characterCount("\ud83d😀"), 2);
  assert.equal(characterCount("\ude00\ud83d"), 2);
});

test("the UTF-8 size of a text is counted without making the bytes", () => {
  const encoder = new TextEncoder();
  for (const text of [
    "",
    "plain ascii",
    "h\u00e9llo w\u00f6rld",
    "\u20ac 12,50",
    "\ud83d\ude00",
    "a\ud83d\ude00b",
    "\u07ff\u0800\uffff",
    // Half a pair is written as the replacement character, three bytes.
    "\ud83d",
    "\ude00",
    "x\ud83dy\ude00z",
    "\ud83d\ud83d\ude00",
  ]) {
    assert.equal(utf8Length(text), encoder.encode(text).length, JSON.stringify(text));
  }
});
