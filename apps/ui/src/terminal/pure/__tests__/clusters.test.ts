// pure/clusters.ts: which code points make one character, and how many cells
// tmux gives it. The widths were measured by asking tmux 3.7b where its cursor
// stood after it had printed the text.
import assert from "node:assert/strict";
import { test } from "node:test";
import { Terminal } from "@xterm/xterm";

import { clusterRanges, tmuxProperties } from "../clusters";

/** The table of the app's terminals, as far as it is needed here. */
const ZERO = /[̀-ͯ⃣​-‏︀-️\u{e0000}-\u{e007f}]/u;
const WIDE = /[⌚぀-ヿ一-鿿가-힣✊✋]|(?![\u{1f3cb}\u{1f3f3}\u{1f441}\u{1f574}\u{1f575}\u{1f590}\u{1f5e8}\u{1f1e6}-\u{1f1ff}\u{1fa70}-\u{1faff}])[\u{1f300}-\u{1f9ff}]/u;
const tableWidth = (code: number): number => {
  const char = String.fromCodePoint(code);
  return ZERO.test(char) ? 0 : WIDE.test(char) ? 2 : 1;
};

function widthInTmux(text: string): number {
  let total = 0;
  let preceding = 0;
  for (const char of text) {
    const now = tmuxProperties(char.codePointAt(0) as number, preceding, tableWidth);
    total += (now >> 1) & 3;
    if (now & 1) total -= (preceding >> 1) & 3;
    preceding = now;
  }
  return total;
}

const Z = "‍";
const VS = "️";

const MEASURED: Array<[what: string, text: string, cells: number]> = [
  ["letters", "abc", 3],
  ["an accent of its own", "é", 1],
  ["Chinese", "日本", 4],
  ["a family of three", `👨${Z}👩${Z}👧`, 2],
  ["a family of four", `👨${Z}👩${Z}👧${Z}👦`, 2],
  ["a skin tone", "👍🏽", 2],
  ["a skin tone that tmux does not join", "✊🏽", 4],
  ["a second one", "🏃🏽", 4],
  ["two tones", "👍🏽🏽", 2],
  ["a tone after something without hands", "😀🏽", 4],
  ["a tone after a letter", "a🏽", 3],
  ["a person at work with a tone", `👩🏽${Z}💻`, 2],
  ["two people with tones", `🧑🏻${Z}🤝${Z}🧑🏿`, 2],
  ["a runner with a tone, who keeps it apart", `🏃🏽${Z}♂${VS}`, 4],
  ["a kiss of two people with tones, which is too long for one", `👩🏽${Z}❤${VS}${Z}💋${Z}👨🏽`, 4],
  ["the same without tones", `👩${Z}❤${VS}${Z}💋${Z}👨`, 2],
  ["a tone by itself, and a person it joins", `🏄🏻${Z}♂${VS}👩`, 4],
  ["such a person, who has a tone already", `🏄🏻${Z}♂${VS}👩🏻${Z}🚀`, 6],
  ["a tone that stands far behind its person", `👩${Z}🚀🏽`, 2],
  ["a tone behind a person who came second", `🚀${Z}👩🏽`, 4],
  ["more accents than there is room for", `👍${"\u0301".repeat(20)}x`, 3],
  ["a flag", "🇺🇸", 2],
  ["two flags", "🇺🇸🇫🇷", 4],
  ["a flag and a half", "🇺🇸🇫", 3],
  ["half a flag", "🇺", 1],
  ["a flag with an accent in it", "🇺́🇸", 2],
  ["the flag of England", "🏴\u{e0067}\u{e0062}\u{e0065}\u{e006e}\u{e0067}\u{e007f}", 2],
  ["the rainbow flag", `🏳${VS}${Z}🌈`, 2],
  ["the same without its selector", `🏳${Z}🌈`, 1],
  ["a heart as an emoji", `❤${VS}`, 2],
  ["a heart as text", "❤", 1],
  ["a keycap", `1${VS}⃣`, 2],
  ["a keycap without its selector", "1⃣", 1],
  ["a letter with the selector", `a${VS}`, 2],
  ["a selector for text", "⌚︎", 2],
  ["a tone behind a selector", `👍${VS}🏽`, 2],
  ["an emoji younger than the table", "🫡", 2],
  ["a hand that tmux widens", "✌", 2],
  ["a joiner between an emoji and a letter", `😀${Z}a`, 3],
  ["a joiner between letters", `a${Z}b`, 2],
  ["a joiner between a letter and Chinese", `a${Z}日`, 1],
  ["a joiner with nothing before it", `${Z}😀`, 2],
  ["a line of a box with a selector", `│${VS}│`, 3],
];

for (const [what, text, cells] of MEASURED) {
  test(`${what} has ${cells} in tmux`, () => assert.equal(widthInTmux(text), cells));
}

test("an emoji in the last column does not become wide", () => {
  const heart = tmuxProperties(0x2764, 0, tableWidth);
  assert.equal((tmuxProperties(0xfe0f, heart, tableWidth, () => false) >> 1) & 3, 1);
  assert.equal((tmuxProperties(0xfe0f, heart, tableWidth, () => true) >> 1) & 3, 2);
  // What is wide already stays it.
  const thumb = tmuxProperties(0x1f44d, 0, tableWidth);
  assert.equal((tmuxProperties(0xfe0f, thumb, tableWidth, () => false) >> 1) & 3, 2);
});

test("only characters held together by a joiner, a tone or two flag letters are ranges", () => {
  const family = `👨${Z}👩${Z}👧`;
  const text = `a ${family} b 👍🏽🇺🇸 😀 é 日 ❤${VS}`;
  assert.deepEqual(
    clusterRanges(text).map(([start, end]) => text.slice(start, end)),
    [family, "👍🏽", "🇺🇸"],
  );
  assert.deepEqual(clusterRanges("plain text │ 日本 😀"), []);
  // Half a flag is one code point, in one cell.
  assert.deepEqual(clusterRanges("x 🇺 y"), []);
});

test("the properties are in the form xterm reads", async (t) => {
  const terminal = new Terminal({ cols: 20, rows: 2, allowProposedApi: true });
  t.after(() => terminal.dispose());
  terminal.unicode.register({
    version: "test",
    wcwidth: (code) => tableWidth(code) as 0 | 1 | 2,
    charProperties: (code, preceding) => tmuxProperties(code, preceding, tableWidth),
  });
  terminal.unicode.activeVersion = "test";
  await new Promise<void>((done) => terminal.write(`👩🏽${Z}💻|`, done));
  const line = terminal.buffer.active.getLine(0);
  assert.equal(line?.getCell(0)?.getChars(), `👩🏽${Z}💻`);
  assert.equal(line?.getCell(0)?.getWidth(), 2);
  assert.equal(line?.getCell(2)?.getChars(), "|");
});
