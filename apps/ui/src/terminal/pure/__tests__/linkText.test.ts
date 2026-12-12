// pure/linkText.ts: which runs of text are web addresses, which link targets
// may be opened, and where a found address sits in the cells of a real
// xterm.js buffer.
import assert from "node:assert/strict";
import { test, type TestContext } from "node:test";
import { Terminal } from "@xterm/xterm";

import {
  MAX_URL_LENGTH,
  classifyTarget,
  findLinks,
  otherHostShown,
  provideLinksFor,
  readLogicalLine,
  trimUrl,
  type LinkVerdict,
  type WebTarget,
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

/** The verdict on a target that has to be one Tethra opens. */
function opened(target: string): WebTarget {
  const verdict = classifyTarget(target);
  assert.equal(verdict.kind, "open", target);
  return verdict as WebTarget;
}

/** Why a target is only copied. */
function refusal(target: string): string {
  const verdict: LinkVerdict = classifyTarget(target);
  assert.equal(verdict.kind, "copyOnly", target);
  return verdict.kind === "copyOnly" ? verdict.reason : "";
}

test("only http and https targets may be opened; anything else is copy-only", () => {
  assert.equal(opened("https://example.com").host, "example.com");
  assert.deepEqual(classifyTarget("file://host/etc/passwd"), {
    kind: "copyOnly",
    reason: "file",
    text: "file://host/etc/passwd",
  });
  for (const target of ["javascript:alert(1)", "vscode://file/x", "ssh://host", "mailto:a@b.test"]) {
    assert.equal(refusal(target), "scheme", target);
  }
  for (const target of ["not a url", "", "http://", "https://a.test:99999/"]) {
    assert.equal(refusal(target), "invalid", target);
  }
});

test("what is opened is the address as the URL parser writes it, never the text it was given", () => {
  const cases: Array<[string, string]> = [
    ["HTTPS://EXAMPLE.COM/UP", "https://example.com/UP"],
    [" https://example.com/a b ", "https://example.com/a%20b"],
    ["https:\\\\other.test\\x", "https://other.test/x"],
    ["https://a.test/\u202egnp.exe", "https://a.test/%E2%80%AEgnp.exe"],
    ["https://example.com/\"|calc", "https://example.com/%22|calc"],
    ["https://example.com/a&calc.exe", "https://example.com/a&calc.exe"],
  ];
  for (const [target, url] of cases) {
    assert.equal(opened(target).url, url);
    assert.match(opened(target).url, /^[\x21-\x7e]+$/, "visible ASCII and no space");
  }
});

test("the host is the one that is contacted, whatever stands before it or how it is spelled", () => {
  const disguised = opened(
    "https://accounts.google.com-signin-v2-identifier-flowName-GlifWebSignIn@evil.example/accounts.google.com/signin/v2/identifier",
  );
  assert.equal(disguised.host, "evil.example");
  assert.equal(disguised.user, "accounts.google.com-signin-v2-identifier-flowName-GlifWebSignIn");
  assert.equal(disguised.password, false);

  // A Cyrillic letter among Latin ones shows in the encoded form only.
  assert.equal(opened("https://ex\u0430mple.com/").host, "xn--exmple-4nf.com");
  assert.equal(opened("https://%65vil.example/").host, "evil.example");
  assert.equal(opened("http://2130706433/").host, "127.0.0.1");
  assert.equal(opened("http://[2001:db8::1]:8080/p").host, "[2001:db8::1]");
});

test("a user name or a password in an address is noticed", () => {
  const facts = (target: string) => {
    const { user, password } = opened(target);
    return { user, password };
  };
  assert.deepEqual(facts("https://example.com/"), { user: "", password: false });
  assert.deepEqual(facts("https://@example.com/"), { user: "", password: false });
  assert.deepEqual(facts("https://anna@example.com/"), { user: "anna", password: false });
  assert.deepEqual(facts("https://anna:s3cret@example.com/"), { user: "anna", password: true });
  assert.deepEqual(facts("https://:s3cret@example.com/"), { user: "", password: true });
});

test("an address past the length limit is copied, not opened, also when only its encoded form is too long", () => {
  const base = "https://example.com/";
  const longest = base + "a".repeat(MAX_URL_LENGTH - base.length);
  assert.equal(opened(longest).url, longest);
  assert.equal(refusal(`${longest}a`), "tooLong");
  // Each of these letters becomes six characters.
  assert.equal(refusal(base + "\u00e9".repeat(MAX_URL_LENGTH / 4)), "tooLong");
  assert.deepEqual(findLinks(base + "\u00e9".repeat(MAX_URL_LENGTH / 4)), []);
});

test("a host no name can have is no host: what is shown of it is always all of it", () => {
  const name = (length: number) => `${"a".repeat(length - 5)}.test`;
  assert.equal(opened(`https://${name(255)}/`).host.length, 255);
  assert.equal(refusal(`https://${name(256)}/`), "invalid");
  assert.deepEqual(findLinks(`https://${name(256)}/`), []);
});

test("a hyperlink whose text shows an address with another host is noticed", async (t) => {
  const terminal = createTerminal(t, 40, 8);
  await write(
    terminal,
    [
      "see https://example.com/login now", // row 1, the address in columns 5 to 29
      "docs at www.example.com/x today", // row 2, columns 9 to 25
      "read README.md or main.rs first", // row 3
      "https://good.test https://other.test/y", // row 4, columns 1 to 17 and 19 to 38
    ].join("\r\n"),
  );
  const cells = (y: number, from: number, to: number) => ({
    start: { x: from, y },
    end: { x: to, y },
  });

  assert.equal(otherHostShown(terminal, cells(1, 5, 29), "evil.example"), "example.com");
  assert.equal(otherHostShown(terminal, cells(1, 5, 29), "example.com"), undefined);
  assert.equal(otherHostShown(terminal, cells(1, 5, 29), "www.example.com"), undefined, "the same site");
  assert.equal(otherHostShown(terminal, cells(1, 25, 33), "evil.example"), "example.com", "a part of it");
  assert.equal(otherHostShown(terminal, cells(1, 31, 33), "evil.example"), undefined, "only beside it");
  assert.equal(otherHostShown(terminal, cells(1, 1, 3), "evil.example"), undefined, "only beside it");

  assert.equal(otherHostShown(terminal, cells(2, 9, 25), "evil.example"), "www.example.com");
  assert.equal(otherHostShown(terminal, cells(2, 9, 25), "example.com"), undefined);
  assert.equal(otherHostShown(terminal, cells(3, 1, 31), "evil.example"), undefined, "file names");

  assert.equal(otherHostShown(terminal, cells(4, 1, 38), "good.test"), "other.test", "any of several");
  assert.equal(otherHostShown(terminal, cells(4, 1, 17), "good.test"), undefined);
});

test("what looks like a second address inside an address is a part of its path", async (t) => {
  const terminal = createTerminal(t, 80, 4);
  const address = "https://example.com/(www.other.test)";
  await write(terminal, address);
  const whole = { start: { x: 1, y: 1 }, end: { x: address.length, y: 1 } };
  assert.equal(otherHostShown(terminal, whole, "example.com"), undefined);
  assert.equal(otherHostShown(terminal, whole, "other.test"), "example.com");
});

test("a wrapped address is compared whole, from the row the hyperlink was found on", async (t) => {
  const terminal = createTerminal(t, 20, 6);
  // Row 1 holds "see https://example." and row 2 "com/a/long/path here".
  await write(terminal, "see https://example.com/a/long/path here");
  const secondRow = { start: { x: 1, y: 2 }, end: { x: 15, y: 2 } };
  assert.equal(otherHostShown(terminal, secondRow, "example.com"), undefined);
  assert.equal(otherHostShown(terminal, secondRow, "other.test"), "example.com");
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

test("closing signs of Chinese and Japanese text do not become part of an address", () => {
  for (const [text, want] of [
    ["（https://example.com）", "https://example.com"],
    ["「https://example.com/x」", "https://example.com/x"],
    ["『【https://example.com/x】』。", "https://example.com/x"],
    ["https://example.com/x、", "https://example.com/x"],
    ["https://example.com/x！", "https://example.com/x"],
    ["https://example.com/x？", "https://example.com/x"],
    ["https://example.com/x：", "https://example.com/x"],
    ["https://example.com/wiki/日本（東京）", "https://example.com/wiki/日本（東京）"],
  ]) {
    assert.deepEqual(
      findLinks(text).map((link) => link.url),
      [want],
      text,
    );
  }
});

test("a row full of closing brackets costs no more than other text", () => {
  // Each bracket was counted anew for every one before it: seconds, in which
  // the window stood still, for a pointer that crossed such a line.
  const brackets = `see https://x.test/a${")]".repeat(20_000)}`;
  const started = performance.now();
  assert.deepEqual(
    findLinks(brackets).map((link) => link.url),
    ["https://x.test/a"],
  );
  const took = performance.now() - started;
  assert.ok(took < 200, `${took.toFixed(0)} ms`);
});

test("a wide character that did not fit into a row leaves no gap in an address", async (t) => {
  const terminal = createTerminal(t, 20, 6);
  // 19 columns are taken: the first wide character goes to the next row.
  await write(terminal, "https://a.test/wiki日本語 end");

  assert.equal(terminal.buffer.active.getLine(1)?.isWrapped, true);
  for (const row of [1, 2]) {
    const link = provideLinksFor(terminal, row, ignore)?.[0];
    assert.equal(link?.text, "https://a.test/wiki日本語", `asked about row ${row}`);
    assert.deepEqual(link?.range, { start: { x: 1, y: 1 }, end: { x: 6, y: 2 } });
  }
});

test("a long address in a narrow terminal is found whole or not at all", async (t) => {
  const terminal = createTerminal(t, 20, 10);
  const address = `https://a.test/${"x".repeat(3000)}/end`;
  await write(terminal, `${address}\r\n`);
  const rows = Math.ceil(address.length / 20);
  for (const row of [1, 75, rows]) {
    assert.equal(provideLinksFor(terminal, row, ignore)?.[0].text, address, `row ${row}`);
  }

  // Longer than what is opened: no piece of it is offered either.
  const tooLong = createTerminal(t, 20, 10);
  await write(tooLong, `https://a.test/${"x".repeat(20_000)}`);
  for (const row of [1, 100]) assert.equal(provideLinksFor(tooLong, row, ignore), undefined);
});
