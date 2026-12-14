import assert from "node:assert/strict";
import { test } from "node:test";

import { DISPLAY_MARK, displaySafe } from "../displaySafe";

const M = DISPLAY_MARK;

test("plain text passes through unchanged", () => {
  assert.equal(displaySafe("git status --short"), "git status --short");
  assert.equal(displaySafe(""), "");
  assert.equal(displaySafe("naïve café 日本語 한글"), "naïve café 日本語 한글");
});

test("line breaks and tabs become one space, also in runs", () => {
  assert.equal(displaySafe("echo a\nrm b"), "echo a rm b");
  assert.equal(displaySafe("a\r\nb"), "a b");
  assert.equal(displaySafe("a\t\tb"), "a b");
  assert.equal(displaySafe("a b c\u0085d"), "a b c d");
});

test("other control characters are removed: C0, DEL and C1", () => {
  assert.equal(displaySafe("a\u001b[31mred\u0007"), "a[31mred");
  assert.equal(displaySafe("a\u0000b\u007fc"), "abc");
  assert.equal(displaySafe("a\u009b31mb\u009dc"), "a31mbc");
});

test("every code point below U+00A0 is a space, itself, or gone", () => {
  for (let cp = 0; cp < 0xa0; cp++) {
    const got = displaySafe(`x${String.fromCodePoint(cp)}y`);
    const printable = cp >= 0x20 && cp < 0x7f;
    const breaks = (cp >= 0x09 && cp <= 0x0d) || cp === 0x85;
    const want = printable ? `x${String.fromCodePoint(cp)}y` : breaks ? "x y" : "xy";
    assert.equal(got, want, `U+${cp.toString(16).padStart(4, "0")}`);
  }
});

test("bidirectional controls are shown, never obeyed", () => {
  const controls = [
    0x061c, 0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068,
    0x2069,
  ];
  for (const cp of controls) {
    assert.equal(
      displaySafe(`ab${String.fromCodePoint(cp)}cd`),
      `ab${M}cd`,
      `U+${cp.toString(16)}`,
    );
  }
  // The classic disguise: the file looks like "evilexe.txt" when the override is obeyed.
  assert.equal(displaySafe("evil‮txt.exe"), `evil${M}txt.exe`);
});

test("zero-width and other format characters are shown", () => {
  for (const cp of [0x00ad, 0x200b, 0x2060, 0x2061, 0xfeff, 0xfff9, 0x180e]) {
    assert.equal(
      displaySafe(`r${String.fromCodePoint(cp)}m`),
      `r${M}m`,
      `U+${cp.toString(16)}`,
    );
  }
});

test("a joiner inside ASCII text is shown", () => {
  assert.equal(displaySafe("r‍m -rf"), `r${M}m -rf`);
  assert.equal(displaySafe("r‌m -rf"), `r${M}m -rf`);
  assert.equal(displaySafe("‍ls"), `${M}ls`);
  assert.equal(displaySafe("ls‍"), `ls${M}`);
});

test("a joiner that shapes text is kept", () => {
  const family = "\u{1f468}‍\u{1f469}‍\u{1f467}";
  assert.equal(displaySafe(family), family);
  const flagHeart = "\u{1f3f3}️‍\u{1f308}";
  assert.equal(displaySafe(flagHeart), flagHeart);
  const skinTone = "\u{1f469}\u{1f3fd}‍\u{1f4bb}";
  assert.equal(displaySafe(skinTone), skinTone);
  const persian = "می‌خواهم";
  assert.equal(displaySafe(persian), persian);
});

test("tag characters are kept inside a flag sequence only", () => {
  const england = "\u{1f3f4}\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}";
  assert.equal(displaySafe(england), england);
  assert.equal(displaySafe("a\u{e0041}b"), `a${M}b`);
  // After the sequence ends, a tag is hidden text again.
  assert.equal(displaySafe(`${england}\u{e0041}`), `${england}${M}`);
});

test("a lone surrogate is shown as the mark", () => {
  assert.equal(displaySafe("a\ud800b"), `a${M}b`);
  assert.equal(displaySafe("a\udc00b"), `a${M}b`);
});

test("variation selectors and private-use glyphs are kept", () => {
  assert.equal(displaySafe("❤️"), "❤️");
  assert.equal(displaySafe(" main"), " main");
});

test("the result is capped in code points and a cut ends in an ellipsis", () => {
  assert.equal(displaySafe("abcdef", 6), "abcdef");
  assert.equal(displaySafe("abcdefg", 6), "abcde…");
  assert.equal(displaySafe("\u{1f600}\u{1f600}\u{1f600}\u{1f600}", 3), "\u{1f600}\u{1f600}…");
  assert.equal(Array.from(displaySafe("x".repeat(1000))).length, 200);
  assert.equal(displaySafe("abc", 0), "…");
});

test("a cut does not end in half of a joined sequence", () => {
  const family = "\u{1f468}‍\u{1f469}‍\u{1f467}";
  // Five code points; a cap of three keeps the man, drops the dangling joiner.
  assert.equal(displaySafe(family, 3), "\u{1f468}…");
});

test("text that is removed does not count towards the cap", () => {
  assert.equal(displaySafe(`ab${"\u0007".repeat(50)}`, 2), "ab");
  assert.equal(displaySafe(`ab${"\u0007".repeat(50)}c`, 2), "a…");
  assert.equal(displaySafe("ab\n\n\n", 3), "ab ");
  assert.equal(displaySafe("ab\n\n\nc", 3), "ab…");
});

/**
 * How many characters `run` reads out of strings, counted on the three ways a
 * string hands over one character at a time.
 */
function charactersRead(run: () => void): number {
  const proto = String.prototype;
  const { codePointAt, charCodeAt } = proto;
  const iterator = proto[Symbol.iterator];
  let read = 0;
  proto.codePointAt = function (this: string, index: number) {
    read += 1;
    return codePointAt.call(this, index);
  };
  proto.charCodeAt = function (this: string, index: number) {
    read += 1;
    return charCodeAt.call(this, index);
  };
  proto[Symbol.iterator] = function* (this: string) {
    for (const ch of iterator.call(this)) {
      read += 1;
      yield ch;
    }
  } as typeof iterator;
  try {
    run();
  } finally {
    proto.codePointAt = codePointAt;
    proto.charCodeAt = charCodeAt;
    proto[Symbol.iterator] = iterator;
  }
  return read;
}

test("a text is read only as far as its cut, however long it is", () => {
  // A program can set a title of many megabytes. The label made from it must
  // cost what a short one costs.
  const long = "x".repeat(500_000);
  let shown = "";
  const read = charactersRead(() => {
    shown = displaySafe(long, 80);
  });
  assert.equal(shown, `${"x".repeat(79)}…`);
  assert.ok(read < 1_000, `${read} characters were read to show 80`);
});
