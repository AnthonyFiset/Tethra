// pure/linkText.ts: which runs of text are web addresses, which link targets
// may be opened, and where a found address sits in the cells of a real
// xterm.js buffer.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import {
  classifyTarget,
  findLinks,
  provideLinksFor,
  readLogicalLine,
  trimUrl,
} from "../linkText";

/** A terminal that exists only as a parser and a buffer, disposed with the test. */
function createTerminal(t: TestContext, cols: number, rows: number): Terminal {
  const terminal = new Terminal({ cols, rows, allowProposedApi: true });
  t.after(() => terminal.dispose());
  return terminal;
}

/** Resolves once xterm has parsed `data` into the buffer. */
function write(terminal: Terminal, data: string): Promise<void> {
  return new Promise((resolve) => terminal.write(data, resolve));
}

const ignore = { activate: () => undefined };

test("address detection: punctuation, brackets, IPv6, markdown, box borders", () => {
  const cases: Array<[string, string[]]> = [
    ["see https://example.com/docs.", ["https://example.com/docs"]],
    ["(https://example.com/a_(b))", ["https://example.com/a_(b)"]],
    ["[link](https://example.com/x?y=1&z=2)", ["https://example.com/x?y=1&z=2"]],
    ["<https://example.com/a>", ["https://example.com/a"]],
    ["http://[2001:db8::1]:8080/p, next", ["http://[2001:db8::1]:8080/p"]],
    ["http://[::1]", ["http://[::1]"]],
    ["two: http://a.test/x, https://b.test/y; done", ["http://a.test/x", "https://b.test/y"]],
    ['"https://example.com/q"', ["https://example.com/q"]],
    ["│ https://example.com/box│", ["https://example.com/box"]],
    ["https://example.com/a#frag!", ["https://example.com/a#frag"]],
    ["https://en.wikipedia.org/wiki/Foo_(bar)", ["https://en.wikipedia.org/wiki/Foo_(bar)"]],
    ["no link: http:// and https://", []],
    ["ftp://x.test/a file:///etc/passwd javascript:alert(1)", []],
    ["HTTPS://EXAMPLE.COM/UP", ["HTTPS://EXAMPLE.COM/UP"]],
    ["curl -s https://api.test/v1/items?cursor=abc", ["https://api.test/v1/items?cursor=abc"]],
  ];
  for (const [text, want] of cases) {
    assert.deepEqual(
      findLinks(text).map((link) => link.url),
      want,
      text,
    );
  }
  assert.equal(trimUrl("https://x.test/a)))"), "https://x.test/a");
});

test("only http and https targets may be opened; anything else is copy-only", () => {
  assert.equal(classifyTarget("https://example.com").kind, "open");
  assert.deepEqual(classifyTarget("file://host/etc/passwd"), {
    kind: "copyOnly",
    reason: "file",
    text: "file://host/etc/passwd",
  });
  assert.equal((classifyTarget("javascript:alert(1)") as { reason: string }).reason, "scheme");
  assert.equal((classifyTarget("vscode://file/x") as { reason: string }).reason, "scheme");
  assert.equal((classifyTarget("not a url") as { reason: string }).reason, "invalid");
});

test("an address that wraps over two rows is one link, found from either row", async (t) => {
  const terminal = createTerminal(t, 20, 6);
  // Row 1 holds "see https://example." and row 2 "com/a/long/path here".
  await write(terminal, "see https://example.com/a/long/path here\r\nnext line");

  assert.equal(readLogicalLine(terminal, 1)?.text, "see https://example.com/a/long/path here");
  for (const row of [1, 2]) {
    const links = provideLinksFor(terminal, row, ignore);
    assert.equal(links?.length, 1, `asked about row ${row}`);
    assert.equal(links?.[0].text, "https://example.com/a/long/path");
    assert.deepEqual(links?.[0].range, { start: { x: 5, y: 1 }, end: { x: 15, y: 2 } });
  }
  assert.equal(provideLinksFor(terminal, 3, ignore), undefined, "the next line has no link");
});

test("a row of a wrapped line that the address does not reach offers no link", async (t) => {
  const terminal = createTerminal(t, 20, 6);
  // 20 columns of padding, then the address on the second row only.
  await write(terminal, `${"x".repeat(19)} https://a.test/b`);

  assert.equal(provideLinksFor(terminal, 1, ignore), undefined);
  assert.deepEqual(provideLinksFor(terminal, 2, ignore)?.[0].range, {
    start: { x: 1, y: 2 },
    end: { x: 16, y: 2 },
  });
});

test("wide characters before an address move its columns, not its text", async (t) => {
  const terminal = createTerminal(t, 40, 4);
  await write(terminal, "日本 https://a.test/x");

  // The second cell of a wide character adds nothing to the text; the empty
  // cells to the end of the row read as spaces.
  assert.equal(readLogicalLine(terminal, 0)?.text.trimEnd(), "日本 https://a.test/x");
  const links = provideLinksFor(terminal, 1, ignore);
  assert.equal(links?.[0].text, "https://a.test/x");
  // Two characters, each two cells wide, and a space come first.
  assert.deepEqual(links?.[0].range, { start: { x: 6, y: 1 }, end: { x: 21, y: 1 } });
});

test("activating a link hands the address to the callback", async (t) => {
  const terminal = createTerminal(t, 40, 4);
  await write(terminal, "open https://a.test/x now");

  const opened: string[] = [];
  const links = provideLinksFor(terminal, 1, { activate: (_event, url) => opened.push(url) });
  links?.[0].activate({} as MouseEvent, links[0].text);
  assert.deepEqual(opened, ["https://a.test/x"]);
});
